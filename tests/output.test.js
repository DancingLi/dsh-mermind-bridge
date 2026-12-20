import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { OutputWriter } from '../src/output.js'
import { DEFAULT_OUTPUT_DIR, liveSettings, parseSendBody } from '../src/host.js'

const turn = (n, texts, status = 'completed') => ({ turn: n, rpcId: `mermind-${n}`, startedAt: n, status, texts })
const fixed = (dir, render = {}) => () => ({ outputDir: dir, render })

test('writes, renames on title change and avoids collisions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mermind-out-'))
  try {
    const writer = new OutputWriter({ settings: fixed(dir), indexFile: join(dir, 'index', 'files.json') })
    let a = { title: null, open: null, turns: [turn(0, ['hello'], 'running')] }
    await writer.flush('session-aaaaaaaa-1', () => a)
    assert.deepEqual(readdirSync(dir).filter(f => f.endsWith('.md')), ['Ohne Titel-aaaaaaaa.md'])

    a = { ...a, title: '项目: 计划', turns: [turn(0, ['hello'])] }
    await writer.flush('session-aaaaaaaa-1', () => a)
    assert.deepEqual(readdirSync(dir).filter(f => f.endsWith('.md')), ['项目_ 计划.md'])
    assert.equal(readFileSync(join(dir, '项目_ 计划.md'), 'utf8'), 'hello\n')

    const b = { title: '项目: 计划', open: null, turns: [turn(0, ['other'])] }
    await writer.flush('session-bbbbbbbb-2', () => b)
    assert.ok(existsSync(join(dir, '项目_ 计划 (bbbbbbbb).md')))
    assert.equal(readFileSync(join(dir, '项目_ 计划.md'), 'utf8'), 'hello\n')

    const index = JSON.parse(readFileSync(join(dir, 'index', 'files.json'), 'utf8'))
    assert.equal(index.files['session-aaaaaaaa-1'], '项目_ 计划')
    assert.ok(!readdirSync(dir).some(f => f.endsWith('.tmp')))
    await writer.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sessions without mermind turns write nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mermind-out-'))
  try {
    const writer = new OutputWriter({ settings: fixed(dir), indexFile: join(dir, 'files.json') })
    await writer.flush('session-x', () => ({ title: 'T', open: null, turns: [] }))
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a changed output folder takes effect on the next write', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mermind-out-'))
  try {
    let settings = { outputDir: join(root, 'a'), render: {} }
    const writer = new OutputWriter({ settings: () => settings, indexFile: join(root, 'files.json') })
    const state = { title: 'T', open: null, turns: [turn(0, ['x'])] }
    await writer.flush('session-1', () => state)
    settings = { outputDir: join(root, 'b'), render: { separator: '***' } }
    assert.equal(writer.dir, join(root, 'b'))
    await writer.flush('session-1', () => state)
    assert.ok(existsSync(join(root, 'a', 'T.md')), 'old files are left in place')
    assert.equal(readFileSync(join(root, 'b', 'T.md'), 'utf8'), 'x\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('live settings read volatile references and fill defaults', () => {
  const ref = value => ({ get: () => value })
  const outputDir = join(tmpdir(), 'Notes', 'DSH')
  const live = liveSettings({ outputDir: ref(outputDir), content: ref('all'), separator: ref('  '), showProgress: ref(false) })
  assert.deepEqual(live, { outputDir, render: { content: 'all', separator: '---\n---\n---', showProgress: false } })
  assert.ok(DEFAULT_OUTPUT_DIR && liveSettings({}).outputDir.endsWith('DSH_Output'))
})

test('send bodies are validated', () => {
  const ok = parseSendBody({ text: 'mindmap', images: [{ mediaType: 'image/png', data: 'iVBO\nRw0=', name: ' a.png ' }] })
  assert.deepEqual(ok.images, [{ type: 'image', mediaType: 'image/png', data: 'iVBORw0=', name: 'a.png' }])
  assert.throws(() => parseSendBody({ text: '  ' }), /nothing to send/)
  assert.throws(() => parseSendBody({ images: [{ mediaType: 'image/bmp', data: 'AA==' }] }), /unsupported type/)
  assert.throws(() => parseSendBody({ text: 'x', sessionId: 'nope' }), /sessionId/)
  assert.equal(parseSendBody({ images: [{ mediaType: 'image/jpeg', data: 'AA==' }] }).text, '')
})
