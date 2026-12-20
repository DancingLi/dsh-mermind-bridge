import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { foldEvent, initialState, parseState } from '../src/core.js'

const user = rpcId => ({ source: { kind: 'user', rpcId } })
const message = (text, turn = 1) => ({ turn, message: { content: [
  { type: 'reasoning', text: 'private' }, { type: 'text', text }, { type: 'tool-call', text: 'ignored' },
] } })

test('HTTP protocol, guarded admission, cold results, navigation, retry and cancellation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mermind-routes-'))
  const old = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = process.env.USERPROFILE = dir
  const { apply, BRIDGE_FILE } = await import('../src/host.js')
  assert.equal(resolve(BRIDGE_FILE), join(dir, '.mermind-dsh', 'bridge.json'))
  const routes = new Map(), cleanups = [], events = [], prompts = new Map()
  const session = { id: 'session-A' }
  const newId = 'session-C'
  let state = initialState(), onEvent, live = true, workspace
  const config = { outputDir: join(dir, 'blocked') }
  await writeFile(config.outputDir, 'handwritten')
  const registry = { list: () => [{ id: 'ws', sessionIds: [session.id, 'session-B'] }], archivedSessionIds: ['session-archived'] }
  const add = (type, data) => {
    const event = { type, data, time: Date.now() }
    events.push(event)
    state = parseState(foldEvent(state, event))
    onEvent(session)
  }
  const controller = {
    async create(args) { workspace = args.workspaceId; return { sessionId: newId } },
    async prompt(args) {
      assert.equal(args.mode, 'queue')
      if (args.sessionId === 'session-cold-child') {
        throw Object.assign(new Error('child'), { code: 'session/agent-busy', data: { reason: 'use subagent delivery for this child session' } })
      }
      if (!prompts.has(args.requestId)) {
        prompts.set(args.requestId, args)
        add('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [user(args.requestId)] })
      }
    },
  }
  const services = { sessionController: controller, workspaceRegistry: registry, sessionQuery: {
    readTitle: async () => ({ title: 'Test' }), readSession: async () => ({ events }),
  } }
  const server = createServer((req, res) => {
    const route = routes.get(req.url)
    route.handler(req, res, req.headers['x-test-peer'] === 'yes' ? {} : undefined)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn?.()
    server.closeAllConnections()
    server.close()
    for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v
    if (dir.startsWith(join(tmpdir(), 'mermind-routes-'))) await rm(dir, { recursive: true, force: true })
  })
  await apply({
    get: name => services[name], logger: { info() {}, warn() {} },
    sessions: { list: () => [session], get: id => live && id === session.id ? session : undefined },
    sessionProjections: { register: async options => { assert.equal(options.stateVersion, 2); return { stateOf: () => state } } },
    on: (_, fn) => { onEvent = fn }, effect: fn => cleanups.push(fn()),
    webServer: { getOrigin: () => origin, register: route => { routes.set(route.path, route) } },
  }, config)
  const page = { pageId: 'page-A', sessionId: session.id, reason: 'session' }
  let token = ''
  const call = async (route, body, peer = false) => {
    const result = await fetch(`${origin}/plugin/mermind-bridge/${route}`, {
      method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'x-test-peer': peer ? 'yes' : 'no' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
    })
    return result.json()
  }
  assert.equal((await call('presence', page)).code, 'forbidden')
  assert.equal((await call('presence', page, true)).ok, true)
  assert.equal((await call('status')).code, 'unauthorized')
  token = JSON.parse(await readFile(BRIDGE_FILE, 'utf8')).token
  const status = await call('status')
  assert.equal(status.version, 2)
  assert.equal(status.canCreate, true)
  assert.equal((await call('create', page)).sessionId, newId)
  assert.equal(workspace, 'ws')
  assert.equal((await call('create', { sessionId: 'session-B' })).code, 'target-changed')
  const queued = { expectedSessionId: session.id, text: 'Test', clientRequestId: randomUUID() }
  await call('presence', { ...page, sessionId: 'session-B' }, true)
  assert.equal((await call('send', queued)).code, 'target-changed')
  assert.equal((await call('send', { text: 'x', sessionId: 'session-archived' })).code, 'no-session')
  session.header = { origin: 'subagent' }
  assert.equal((await call('send', { text: 'x', sessionId: session.id })).code, 'subagent')
  delete session.header
  assert.equal((await call('send', { text: 'x', sessionId: 'session-cold-child' })).code, 'subagent')
  assert.equal(prompts.size, 0)
  const pinned = { text: queued.text, sessionId: session.id, clientRequestId: queued.clientRequestId }
  const result = await call('send', pinned)
  assert.equal((await call('send', pinned)).requestId, result.requestId)
  assert.equal(prompts.size, 1)
  const query = { sessionId: session.id, requestId: result.requestId }
  const poll = () => call('result', query)
  assert.equal((await poll()).phase, 'queued')
  add('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  add('turn/start', { turn: 1 })
  add('user/message', user(result.requestId))
  const second = `mermind-${randomUUID()}`
  add('user/message', user(second))
  assert.equal((await poll()).phase, 'generating')
  add('assistant/message', message('Nur Antwort'))
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal((await poll()).phase, 'completed')
  const failure = await call('result', { ...query, retryWrite: true })
  assert.equal(failure.phase, 'write-failed')
  assert.equal(failure.reply, 'Nur Antwort')
  config.outputDir = join(dir, 'out')
  const stored = await call('result', { ...query, retryWrite: true })
  assert.equal(stored.phase, 'written')
  assert.equal((await readFile(stored.outputFile, 'utf8')).trim(), 'Nur Antwort')
  assert.equal(prompts.size, 1)
  assert.equal((await call('result', { ...query, requestId: second })).reply, 'Nur Antwort')
  live = false
  assert.equal((await poll()).phase, 'written')
  await writeFile(stored.outputFile, 'manuell')
  assert.equal((await poll()).phase, 'write-failed')
  assert.equal(await readFile(stored.outputFile, 'utf8'), 'manuell')
  const savedAgain = await call('result', { ...query, retryWrite: true })
  assert.notEqual(savedAgain.outputFile, stored.outputFile)
  assert.equal(savedAgain.phase, 'written')
  assert.equal(await readFile(stored.outputFile, 'utf8'), 'manuell')
  assert.equal(prompts.size, 1)
  const readSession = services.sessionQuery.readSession
  services.sessionQuery.readSession = async () => ({ events, inheritedEventCount: events.length })
  assert.equal((await poll()).code, 'unknown-request')
  services.sessionQuery.readSession = readSession
  assert.deepEqual(foldEvent(state, { type: 'session/end-seed', data: { inherited: true } }), initialState())
  live = true
  const removed = `mermind-${randomUUID()}`
  add('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [user('other'), user(removed)] })
  add('agent/inbox/spliced', { target: 'next-turn', start: 1, removedCount: 1, outcome: 'canceled', inserted: [] })
  assert.equal((await call('result', { ...query, requestId: removed })).phase, 'canceled')
  for (const [turn, kind, phase] of [[2, 'aborted', 'canceled'], [3, 'error', 'failed']]) {
    const requestId = `mermind-${randomUUID()}`
    add('turn/start', { turn }); add('user/message', user(requestId)); add('turn/end', { turn, reason: { kind } })
    assert.equal((await call('result', { ...query, requestId })).phase, phase)
  }
  live = false
  assert.equal((await poll()).reply, 'Nur Antwort')
  assert.equal((await call('result', { ...query, requestId: `mermind-${randomUUID()}` })).code, 'unknown-request')
  assert.equal((await call('navigation', page)).code, 'forbidden')
  const nav = call('navigation', page, true)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal((await call('open', page)).ok, true)
  assert.equal((await nav).sessionId, session.id)
  await call('presence', { ...page, reason: 'gone' }, true)
  assert.equal((await call('send', queued)).code, 'no-session')
})
