import test from 'node:test'
import assert from 'node:assert/strict'
import { checkForUpdates } from '../src/update.js'

const official = 'git+https://github.com/DancingLi/dsh-mermind-bridge.git#'
const version = '0.4.0'
const sha = 'a'.repeat(40)
const current = { name: 'dsh-mermind-bridge', source: official + sha, enabled: true, update: 'git', version }
function setup(changes = {}) {
  const calls = []
  const options = {
    version, busy: () => false,
    manager: {
      listBundles: async () => [{ ...current, ...changes }],
      updateBundle: async (...args) => { calls.push(args); return { result: { changed: true, application: 'applied' } } },
    },
    request: async (url, init) => {
      assert.equal(new URL(url).hostname, 'api.github.com')
      assert.equal(init.redirect, 'error')
      return { ok: true, json: async () => ['v0.4.1', 'v0.12.1', 'v0.5.0', 'v9.0.0-rc.2', 'v0.11.0', 'v1.2.3'].map((name, i) =>
        ({ name, commit: { sha: i === 5 ? 'short' : String(i).repeat(40) } })) }
    },
  }
  return { calls, options }
}

test('only a higher stable release from the pinned repository can be installed', async () => {
  const { calls, options } = setup()
  assert.equal(await checkForUpdates(options), 'updated')
  assert.deepEqual(calls, [['dsh-mermind-bridge', '0.12.1', { spec: official + '1'.repeat(40) }]])
})

test('recognizes normalized GitHub pins and always requests the HTTPS origin', async () => {
  for (const origin of ['github:DancingLi/dsh-mermind-bridge', 'git+ssh://git@github.com/DancingLi/dsh-mermind-bridge.git']) {
    const { calls, options } = setup({ source: `${origin}#${sha}` })
    assert.equal(await checkForUpdates(options), 'updated')
    assert.equal(calls[0][2].spec, official + '1'.repeat(40))
  }
})

test('no network on local links, forks, branches, disabled or busy hosts', async () => {
  for (const change of [{ update: undefined }, { source: 'file:../local' }, { source: official + 'main' },
    { source: official.replace('DancingLi', 'other') + sha }, { enabled: false }, { version: '1.0.0-rc' }]) {
    const { calls, options } = setup(change)
    options.request = () => assert.fail('unexpected network request')
    assert.equal(await checkForUpdates(options), 'skipped')
    assert.equal(calls.length, 0)
  }
  let first = true
  const { calls, options } = setup()
  options.busy = () => { const busy = !first; first = false; return busy }
  assert.equal(await checkForUpdates(options), 'skipped')
  assert.equal(calls.length, 0)
})

test('no downgrade or bad response, and restore is reported as such', async () => {
  const { calls, options } = setup()
  const request = options.request
  options.request = async () => ({ ok: false })
  assert.equal(await checkForUpdates(options), 'unavailable')
  options.request = async () => ({ ok: true, json: async () => [{ name: 'v0.3.1', commit: { sha } }] })
  assert.equal(await checkForUpdates(options), 'current')
  assert.equal(calls.length, 0)
  options.request = request
  options.manager.updateBundle = async () => ({ result: { application: 'failed' }, restore: { changed: true, application: 'applied' } })
  assert.equal(await checkForUpdates(options), 'restored')
  options.manager.updateBundle = async () => ({ result: { changed: false }, restore: { application: 'failed' } })
  assert.equal(await checkForUpdates(options), 'restore-failed')
  options.manager.updateBundle = async () => ({ result: { changed: true, application: 'cancelled' } })
  assert.equal(await checkForUpdates(options), 'unavailable')
})
