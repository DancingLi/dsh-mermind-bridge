import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  fileStem, foldEvent, initialState, parseState, pickDisplayedPage, renderMarkdown,
} from '../src/core.js'

let seq = 0
const ev = (type, data) => ({ type, data, seq: seq++, time: 1_700_000_000_000 + seq })
const userMsg = (rpcId, kind = 'user') => ev('user/message', {
  id: `m-${seq}`, role: 'user', content: [{ type: 'text', text: 'mindmap\n  root((x))' }], source: { kind, rpcId },
})
const reply = (turn, text, extra = []) => ev('assistant/message', {
  turn, step: 0, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text }, ...extra] }, stream: [],
})
const fold = events => events.reduce(foldEvent, initialState())

test('tracks only turns opened by a mermind prompt', () => {
  const state = fold([
    ev('turn/start', { turn: 0 }), userMsg('plain-uuid'), reply(0, 'typed reply'), ev('turn/end', { turn: 0, reason: { kind: 'completed' } }),
    ev('turn/start', { turn: 1 }), userMsg('mermind-a'), reply(1, 'step one'), reply(1, 'final answer'),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ])
  assert.equal(state.turns.length, 1)
  assert.deepEqual(state.turns[0].texts, ['step one', 'final answer'])
  assert.equal(state.turns[0].status, 'completed')
  assert.equal(state.open, null)
  assert.equal(parseState(state), state)
})

test('returns the same reference for unrelated events', () => {
  const state = fold([ev('turn/start', { turn: 0 }), userMsg('mermind-a')])
  assert.equal(foldEvent(state, ev('tool/call', { turn: 0, step: 0, callId: 'c', name: 'x', arguments: '{}' })), state)
  assert.equal(foldEvent(state, reply(7, 'other turn')), state)
  assert.equal(foldEvent(state, reply(0, '   ')), state)
})

test('ignores re-surfaced and retry messages, follows titles and failures', () => {
  const state = fold([
    ev('session/title', { title: 'First', messageSeqs: [], source: { kind: 'fallback' } }),
    ev('turn/start', { turn: 3 }), userMsg('mermind-a'), userMsg('mermind-b'),
    ev('turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
    ev('turn/start', { turn: 4 }), userMsg('mermind-a'), userMsg('mermind-c', 'retry'),
    ev('session/title', { title: 'Renamed', messageSeqs: [], source: { kind: 'user' } }),
  ])
  assert.equal(state.title, 'Renamed')
  assert.equal(state.turns.length, 1)
  assert.equal(state.turns[0].status, 'aborted')
})

test('renders final or all text with triple separators and status notes', () => {
  const state = fold([
    ev('turn/start', { turn: 0 }), userMsg('mermind-a'), reply(0, 'A1'), reply(0, 'A2'),
    ev('turn/end', { turn: 0, reason: { kind: 'completed' } }),
    ev('turn/start', { turn: 1 }), userMsg('mermind-b'), reply(1, 'B1'),
    ev('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'x' } } }),
    ev('turn/start', { turn: 2 }), userMsg('mermind-c'),
  ])
  assert.equal(renderMarkdown(state), 'A2\n\n---\n---\n---\n\nB1\n\n> ⚠️ Fehler bei der Antwort\n\n---\n---\n---\n\n> ⏳ DSH erstellt die Antwort …\n')
  assert.match(renderMarkdown(state, { content: 'all', showProgress: false }), /^A1\n\nA2\n\n---/)
  assert.equal(renderMarkdown(initialState()), '')
})

test('separator stays a thematic break, never a setext heading', () => {
  const state = fold([
    ev('turn/start', { turn: 0 }), userMsg('mermind-a'), reply(0, 'line'), ev('turn/end', { turn: 0, reason: { kind: 'completed' } }),
    ev('turn/start', { turn: 1 }), userMsg('mermind-b'), reply(1, 'next'), ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ])
  const lines = renderMarkdown(state).split('\n')
  const first = lines.indexOf('---')
  assert.equal(lines[first - 1], '', 'a blank line must precede the first rule')
})

test('file stems are portable', () => {
  assert.equal(fileStem('a/b:c*?"<>|', 'session-1'), 'a_b_c______')
  assert.equal(fileStem('  trailing dots... ', 'session-1'), 'trailing dots')
  assert.equal(fileStem('CON', 'session-1'), 'CON_')
  assert.equal(fileStem(null, 'session-1234567890'), 'Ohne Titel-12345678')
  assert.equal(fileStem('x'.repeat(300), 's').length, 120)
})

test('the most recently activated live page wins', () => {
  const now = 1_000_000
  const pages = [
    { sessionId: 'session-a', activeAt: 10, lastSeen: now, gone: false },
    { sessionId: 'session-b', activeAt: 50, lastSeen: now - 10_000_000, gone: false },
    { sessionId: 'session-c', activeAt: 40, lastSeen: now, gone: false },
    { sessionId: null, activeAt: 99, lastSeen: now, gone: false },
  ]
  assert.equal(pickDisplayedPage(pages, now, 60_000).sessionId, 'session-c')
  assert.equal(pickDisplayedPage(pages.slice(1, 2), now, 60_000).sessionId, 'session-b')
  assert.equal(pickDisplayedPage([], now, 60_000), undefined)
})
