/**
 * Writes one Markdown file per session that received Mermind prompts. The file
 * is a pure rendering of the session log, so every write replaces the whole
 * document; a title change renames the session's existing file.
 */

import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileStem, renderMarkdown, shortId } from './core.js'

const DEBOUNCE_MS = 300

/**
 * Expand `~` and make a configured directory absolute.
 * @param {string} dir - configured directory.
 * @returns an absolute path.
 */
export function expandHome(dir) {
  const raw = dir.trim()
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2))
  return isAbsolute(raw) ? raw : resolve(homedir(), raw)
}

export class OutputWriter {
  /**
   * @param options.settings - returns the live `{ outputDir, render }`; read on every write.
   * @param options.indexFile - JSON file remembering which file belongs to which session.
   * @param options.logger - Cordis logger.
   */
  constructor({ settings, indexFile, logger }) {
    this.settings = settings
    this.indexFile = indexFile
    this.logger = logger
    /** @type {Record<string, string>} sessionId → file stem */
    this.files = this.loadIndex()
    /** @type {Map<string, string>} sessionId → last written content */
    this.written = new Map()
    /** @type {Map<string, ReturnType<typeof setTimeout>>} */
    this.timers = new Map()
    /** @type {Map<string, Promise<void>>} per-session write chain */
    this.chains = new Map()
    this.disposed = false
  }

  /** @returns the absolute output directory currently configured. */
  get dir() {
    return this.settings().outputDir
  }

  loadIndex() {
    if (!existsSync(this.indexFile)) return {}
    try {
      const parsed = JSON.parse(readFileSync(this.indexFile, 'utf8'))
      return parsed !== null && typeof parsed.files === 'object' && parsed.files !== null ? { ...parsed.files } : {}
    } catch (error) {
      // A corrupt index only costs collision tracking; the next write rebuilds it.
      this.logger?.warn?.('mermind-bridge: ignoring unreadable file index %s: %s', this.indexFile, String(error))
      return {}
    }
  }

  /**
   * The stem this session's file uses for a title, avoiding other sessions' files.
   * @param {string} sessionId - session identity.
   * @param {string | null} title - session title.
   * @returns a file stem unique among indexed sessions.
   */
  stemFor(sessionId, title) {
    const base = fileStem(title, sessionId)
    const taken = new Set(
      Object.entries(this.files).filter(([id]) => id !== sessionId).map(([, stem]) => stem.toLowerCase()),
    )
    return taken.has(base.toLowerCase()) ? `${base} (${shortId(sessionId)})` : base
  }

  /** @returns the absolute Markdown path for a session and title. */
  pathFor(sessionId, title) {
    return join(this.dir, `${this.stemFor(sessionId, title)}.md`)
  }

  /**
   * Debounce one session's write.
   * @param {string} sessionId - session identity.
   * @param {() => object | undefined} readState - returns the current fold state.
   */
  schedule(sessionId, readState) {
    if (this.disposed) return
    clearTimeout(this.timers.get(sessionId))
    this.timers.set(sessionId, setTimeout(() => {
      this.timers.delete(sessionId)
      void this.flush(sessionId, readState)
    }, DEBOUNCE_MS))
  }

  /**
   * Write one session's file now, serialized behind its previous write.
   * @returns a promise settling after the write.
   */
  flush(sessionId, readState) {
    const previous = this.chains.get(sessionId) ?? Promise.resolve()
    const next = previous.then(() => this.write(sessionId, readState())).catch((error) => {
      this.logger?.warn?.('mermind-bridge: writing output for %s failed: %s', sessionId, String(error?.stack ?? error))
    })
    this.chains.set(sessionId, next)
    return next
  }

  async write(sessionId, state) {
    if (this.disposed || state === undefined || state.turns.length === 0) return
    const { outputDir: dir, render } = this.settings()
    const content = renderMarkdown(state, render)
    const stem = this.stemFor(sessionId, state.title)
    const target = join(dir, `${stem}.md`)
    const previousStem = this.files[sessionId]
    await mkdir(dir, { recursive: true })
    if (previousStem !== undefined && previousStem !== stem) {
      const old = join(dir, `${previousStem}.md`)
      if (existsSync(old) && !existsSync(target)) await rename(old, target)
    }
    if (this.written.get(sessionId) !== content || !existsSync(target)) {
      await atomicWrite(target, content)
      this.written.set(sessionId, content)
    }
    if (previousStem !== stem) {
      this.files[sessionId] = stem
      await this.saveIndex()
    }
  }

  async saveIndex() {
    await mkdir(dirname(this.indexFile), { recursive: true })
    await atomicWrite(this.indexFile, `${JSON.stringify({ version: 1, files: this.files }, null, 2)}\n`)
  }

  /** Flush pending writes and stop accepting new ones. */
  async dispose() {
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    await Promise.all(this.chains.values())
  }
}

/**
 * Replace a file through a sibling temporary file so readers never see a torn
 * document. Editors on Windows can hold the target open; fall back to an
 * in-place write then.
 */
async function atomicWrite(target, content) {
  const temp = `${target}.${process.pid}.tmp`
  await writeFile(temp, content, 'utf8')
  try {
    await rename(temp, target)
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error
    await writeFile(target, content, 'utf8')
    await unlink(temp)
  }
}
