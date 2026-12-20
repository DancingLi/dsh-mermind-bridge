/**
 * Pure logic shared by the Host half: the session-log fold that finds turns
 * started from Mermind, the Markdown rendering of their output, and the
 * output file naming. Nothing here touches the filesystem or DSH services.
 */

/** Prefix of every prompt request id this bridge submits; the log echoes it as `source.rpcId`. */
export const REQUEST_PREFIX = 'mermind-'

/** Longest assistant text kept per message; the projection state is checkpointed to disk. */
export const MAX_TEXT_CHARS = 200_000

const TURN_STATUSES = new Set([
  'running', 'completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked',
])

/** @returns the fold state for an empty log. */
export function initialState() {
  return { title: null, open: null, turns: [], inbox: {}, removed: [] }
}

/**
 * Validate a persisted projection state before it seeds a fold.
 * @param {unknown} value - checkpointed state.
 * @returns the same value when its shape is valid.
 */
export function parseState(value) {
  const fail = (why) => { throw new TypeError(`mermind-bridge state: ${why}`) }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('not an object')
  if (value.title !== null && typeof value.title !== 'string') fail('title')
  if (value.open !== null && !Number.isSafeInteger(value.open)) fail('open')
  if (!value.inbox || typeof value.inbox !== 'object' || !Object.values(value.inbox).every(items =>
    Array.isArray(items) && items.every(id => id === null || typeof id === 'string'))) fail('inbox')
  if (!Array.isArray(value.removed) || !value.removed.every(id => typeof id === 'string')) fail('removed')
  if (!Array.isArray(value.turns)) fail('turns')
  for (const turn of value.turns) {
    if (turn === null || typeof turn !== 'object') fail('turn entry')
    if (!Number.isSafeInteger(turn.turn)) fail('turn number')
    if (typeof turn.rpcId !== 'string') fail('turn rpcId')
    if (turn.related !== undefined && (!Array.isArray(turn.related) || !turn.related.every(id => typeof id === 'string'))) fail('related')
    if (typeof turn.startedAt !== 'number') fail('turn startedAt')
    if (!TURN_STATUSES.has(turn.status)) fail('turn status')
    if (!Array.isArray(turn.texts) || turn.texts.some(text => typeof text !== 'string')) fail('turn texts')
  }
  return value
}

/**
 * @param {unknown} source - `user/message` source.
 * @returns the bridge request id carried by the source, or undefined.
 */
export function bridgeRequestId(source) {
  return source !== null && typeof source === 'object' && source.kind === 'user'
    && typeof source.rpcId === 'string' && source.rpcId.startsWith(REQUEST_PREFIX)
    ? source.rpcId
    : undefined
}

/**
 * @param {unknown} content - assistant message content blocks.
 * @returns the joined visible text, without reasoning or tool calls.
 */
export function assistantText(content) {
  if (!Array.isArray(content)) return ''
  const text = content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
    .trim()
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n\n…` : text
}

/** Replace the last turn entry, keeping every other reference. */
function withLastTurn(state, turn) {
  const turns = state.turns.slice(0, -1)
  turns.push(turn)
  return { ...state, turns }
}

/**
 * Pure fold over one committed session event. Returns the same reference for
 * every event that does not change the bridge's view of the session.
 * @param state - state covering all prior events.
 * @param event - next committed `SessionEvent`.
 * @returns the next state.
 */
export function foldEvent(state, event) {
  const data = event?.data
  switch (event?.type) {
    case 'session/end-seed':
      // A fork must not claim its parent's requests or mirror the parent's replies.
      return data?.inherited === true ? initialState() : state
    case 'session/title':
      return typeof data?.title === 'string' && data.title !== state.title ? { ...state, title: data.title } : state
    case 'turn/start':
      return Number.isSafeInteger(data?.turn) && data.turn !== state.open ? { ...state, open: data.turn } : state
    case 'agent/inbox/spliced': {
      // Keep positions for unrelated prompts too. Never retain their contents.
      const inbox = { ...state.inbox }
      const queue = [...(inbox[data.target] ?? [])]
      const inserted = data.inserted.map(message => bridgeRequestId(message.source) ?? null)
      const removed = queue.splice(data.start, data.removedCount ?? 0, ...inserted)
      inbox[data.target] = queue
      const canceled = data.outcome === 'canceled' ? removed.filter(id => id && !inserted.includes(id)) : []
      return { ...state, inbox, removed: [...state.removed, ...canceled] }
    }
    case 'user/message': {
      const rpcId = bridgeRequestId(data?.source)
      if (rpcId === undefined || state.open === null) return state
      const last = state.turns.at(-1)
      // One turn can claim several queued prompts; compaction can re-surface an old one.
      if (findTurn(state, rpcId)) return state
      if (last?.turn === state.open) return withLastTurn(state, { ...last, related: [...(last.related ?? []), rpcId] })
      return {
        ...state,
        turns: [...state.turns, { turn: state.open, rpcId, startedAt: event.time, status: 'running', texts: [] }],
      }
    }
    case 'assistant/message': {
      const last = state.turns.at(-1)
      if (last === undefined || last.turn !== data?.turn) return state
      const text = assistantText(data?.message?.content)
      return text === '' ? state : withLastTurn(state, { ...last, texts: [...last.texts, text] })
    }
    case 'turn/end': {
      const closing = Number.isSafeInteger(data?.turn) ? data.turn : state.open
      const next = state.open === closing ? { ...state, open: null } : state
      const last = next.turns.at(-1)
      if (last === undefined || last.turn !== closing || last.status !== 'running') return next
      const kind = TURN_STATUSES.has(data?.reason?.kind) && data.reason.kind !== 'running' ? data.reason.kind : 'error'
      return withLastTurn(next, { ...last, status: kind })
    }
    default:
      return state
  }
}

export function findTurn(state, requestId) {
  return state.turns.find(turn => turn.rpcId === requestId || turn.related?.includes(requestId))
}

const STATUS_NOTES = {
  aborted: 'Abgebrochen',
  blocked: 'Blockiert',
  error: 'Fehler bei der Antwort',
  'max-tokens': 'Ausgabelimit erreicht',
  interrupted: 'Von DSH unterbrochen',
  forked: 'Bei der Verzweigung beendet',
}

/**
 * Render the output of every Mermind turn as one Markdown document.
 * @param state - fold state.
 * @param options - `content` ('final' | 'all'), `separator`, `showProgress`.
 * @returns the document text, or '' when no Mermind turn exists.
 */
export function renderMarkdown(state, { content = 'final', separator = '---\n---\n---', showProgress = true } = {}) {
  const sections = state.turns.map((turn) => {
    const texts = turn.texts.filter(text => text !== '')
    const body = content === 'all' ? texts.join('\n\n') : (texts.at(-1) ?? '')
    const notes = []
    if (turn.status === 'running') {
      if (showProgress) notes.push('> ⏳ DSH erstellt die Antwort …')
    } else if (turn.status !== 'completed') {
      notes.push(`> ⚠️ ${STATUS_NOTES[turn.status] ?? 'Unvollständig'}`)
    }
    return [body, ...notes].filter(part => part !== '').join('\n\n')
  })
  if (sections.length === 0) return ''
  return `${sections.join(`\n\n${separator.trim()}\n\n`)}\n`
}

const RESERVED_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)$/i
const MAX_NAME_CHARS = 120

/**
 * Turn a session title into a portable file name stem (Windows rules are the strictest).
 * @param {string | null} title - session title.
 * @param {string} sessionId - fallback identity when the title is missing.
 * @returns a non-empty file name stem without extension.
 */
export function fileStem(title, sessionId) {
  let stem = (title ?? '')
    // oxlint-disable-next-line no-control-regex -- control characters are invalid in Windows file names.
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  if (stem.length > MAX_NAME_CHARS) stem = stem.slice(0, MAX_NAME_CHARS).trim()
  if (stem === '' || /^[._ ]+$/.test(stem)) stem = `Ohne Titel-${shortId(sessionId)}`
  if (RESERVED_NAMES.test(stem)) stem = `${stem}_`
  return stem
}

/** @returns the first eight characters of the session id's UUID part. */
export function shortId(sessionId) {
  return String(sessionId).replace(/^session-/, '').slice(0, 8)
}

/**
 * Pick the page whose session counts as "currently displayed": the most
 * recently activated page among live ones, else the most recent of all.
 * @param pages - iterable of `{ sessionId, activeAt, lastSeen, gone }`.
 * @param now - current time in ms.
 * @param staleMs - a page without a report for this long counts as closed.
 * @returns the chosen page record, or undefined.
 */
export function pickDisplayedPage(pages, now, staleMs) {
  let live
  let any
  for (const page of pages) {
    if (typeof page.sessionId !== 'string') continue
    if (any === undefined || page.activeAt > any.activeAt) any = page
    if (!page.gone && now - page.lastSeen <= staleMs && (live === undefined || page.activeAt > live.activeAt)) live = page
  }
  return live ?? any
}
