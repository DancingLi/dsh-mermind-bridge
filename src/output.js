import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileStem, renderMarkdown, shortId } from './core.js'

export function expandHome(dir) {
  const raw = dir.trim()
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2))
  return isAbsolute(raw) ? raw : resolve(homedir(), raw)
}

const digest = text => createHash('sha256').update(text).digest('hex')
const validStem = stem => typeof stem === 'string' && stem.length > 0 && !/[\\/:\0]/.test(stem)

async function replaceFile(target, text) {
  const temp = `${target}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, text, { flag: 'wx', mode: 0o600 })
    await rename(temp, target)
  } finally {
    await unlink(temp).catch(() => {})
  }
}

async function stillOwned(path, hash) {
  if (!hash) return false
  try { return digest(await readFile(path)) === hash } catch { return false }
}

export class OutputWriter {
  constructor({ settings, indexFile, logger }) {
    this.settings = settings
    this.indexFile = indexFile
    this.logger = logger
    this.records = {}
    this.receipts = new Map()
    this.pending = new Map()
    this.writing = new Map()
    this.chain = Promise.resolve()
    if (!existsSync(indexFile)) return
    try {
      const index = JSON.parse(readFileSync(indexFile, 'utf8'))
      // V1 contained no directory or proof of ownership. Reclaim a legacy file
      // only when its bytes match the reconstructed conversation exactly.
      this.legacy = index.version === 1 ? index.files : undefined
      if (index.version === 2 && index.records && typeof index.records === 'object') this.records = index.records
    } catch { logger?.warn?.('mermind-bridge: unreadable output index') }
  }

  get dir() { return this.settings().outputDir }

  record(id, dir) {
    const record = this.records[id]
    return record?.dir === dir && validStem(record.stem) ? record : undefined
  }

  pathFor(id, title) {
    const dir = this.dir
    return join(dir, `${this.record(id, dir)?.stem ?? fileStem(title, id)}.md`)
  }

  receipt(id, state) {
    const receipt = this.receipts.get(id)
    if (!receipt || receipt.render !== JSON.stringify(this.settings().render) || receipt.turns !== state.turns || receipt.title !== state.title || receipt.dir !== this.dir) return undefined
    return receipt
  }

  // A cold result query may have no in-memory receipt. Verify both the index
  // and the file without creating, moving or rewriting anything on a read.
  async verify(id, state) {
    if (this.pending.has(id) || this.writing.has(id)) return undefined
    const { outputDir, render } = this.settings()
    const record = this.record(id, outputDir)
    if (!record || record.hash !== digest(renderMarkdown(state, render))) return { ok: false }
    const outputFile = join(outputDir, `${record.stem}.md`)
    return await stillOwned(outputFile, record.hash) ? { ok: true, outputFile } : { ok: false }
  }

  schedule(id, readState) {
    if (this.disposed) return
    clearTimeout(this.pending.get(id)?.timer)
    const timer = setTimeout(() => { void this.flush(id, readState) }, 300)
    this.pending.set(id, { timer, readState })
  }

  // A single queue owns both filename allocation and the shared index. Capture
  // the immutable projection now, while its owning context is still available.
  flush(id, readState) {
    clearTimeout(this.pending.get(id)?.timer)
    this.pending.delete(id)
    const state = readState()
    if (!state?.turns.length) return Promise.resolve()
    const settings = this.settings()
    const receipt = { dir: settings.outputDir, title: state.title, turns: state.turns, render: JSON.stringify(settings.render) }
    this.writing.set(id, (this.writing.get(id) ?? 0) + 1)
    this.chain = this.chain.then(async () => {
      try {
        const outputFile = await this.write(id, state, settings)
        this.receipts.set(id, { ...receipt, ok: true, outputFile })
      } catch (error) {
        this.receipts.set(id, { ...receipt, ok: false })
        this.logger?.warn?.('mermind-bridge: output failed for %s (%s)', id, error?.code ?? 'unknown')
      } finally {
        const remaining = this.writing.get(id) - 1
        if (remaining) this.writing.set(id, remaining)
        else this.writing.delete(id)
      }
      return this.receipts.get(id)
    })
    return this.chain
  }

  async write(id, state, { outputDir: dir, render }) {
    const content = renderMarkdown(state, render)
    const hash = digest(content)
    await mkdir(dir, { recursive: true })
    const base = fileStem(state.title, id)
    const previous = this.record(id, dir)
    const old = previous && join(dir, `${previous.stem}.md`)
    const owned = old && await stillOwned(old, previous.hash)
    const taken = new Set(Object.entries(this.records).filter(([key, r]) => key !== id && r?.dir === dir && validStem(r.stem))
      .map(([, r]) => r.stem.toLowerCase()))
    let stem, target
    for (let n = 0; ; n++) {
      stem = n === 0 ? base : `${base} (${shortId(id)}${n === 1 ? '' : `-${n}`})`
      if (taken.has(stem.toLowerCase())) continue
      target = join(dir, `${stem}.md`)
      if (owned && old === target) {
        if (previous.hash !== hash) await replaceFile(target, content)
        break
      }
      if (this.legacy?.[id] === stem && await stillOwned(target, hash)) break
      try {
        await writeFile(target, content, { flag: 'wx', mode: 0o600 })
        break
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    this.records[id] = { dir, stem, hash }
    const files = Object.fromEntries(Object.entries(this.records).map(([key, r]) => [key, r.stem]))
    await mkdir(dirname(this.indexFile), { recursive: true })
    await replaceFile(this.indexFile, JSON.stringify({ version: 2, files, records: this.records }, null, 2) + '\n')
    if (owned && old !== target && await stillOwned(old, previous.hash)) await unlink(old)
    return target
  }

  async dispose() {
    this.disposed = true
    for (const [id, item] of this.pending) void this.flush(id, item.readState)
    await this.chain
  }
}
