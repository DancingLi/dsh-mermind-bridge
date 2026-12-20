const NAME = 'dsh-mermind-bridge'
// pnpm may save an HTTPS origin as a GitHub shortcut or SSH URL.
const SOURCE = /^(?:(?:git\+)?https:\/\/github\.com\/|(?:git\+)?ssh:\/\/git@github\.com[/:]|git@github\.com:|github:)DancingLi\/dsh-mermind-bridge(?:\.git)?#([a-f0-9]{40})$/i
const STABLE = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/
const TAGS = 'https://api.github.com/repos/DancingLi/dsh-mermind-bridge/tags?per_page=100'

function compare(a, b) {
  const from = a.split('.').map(Number)
  const to = b.split('.').map(Number)
  return from[0] - to[0] || from[1] - to[1] || from[2] - to[2]
}

export async function checkForUpdates({ manager, version, busy, signal, request = fetch }) {
  if (!manager?.updateBundle || !STABLE.test(version) || busy() || signal?.aborted) return 'skipped'
  const installed = async () => (await manager.listBundles()).find(b => b.name === NAME)
  const current = await installed()
  if (current?.update !== 'git' || !current.enabled || current.version !== version || !SOURCE.test(current.source)) return 'skipped'
  const response = await request(TAGS, {
    redirect: 'error', headers: { accept: 'application/vnd.github+json', 'user-agent': NAME },
    signal: AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]),
  })
  if (!response.ok) return 'unavailable'
  const tags = await response.json()
  if (!Array.isArray(tags)) return 'unavailable'
  const target = tags.filter(t => typeof t?.name === 'string' && t.name.startsWith('v') && STABLE.test(t.name.slice(1))
    && typeof t.commit?.sha === 'string' && /^[a-f0-9]{40}$/.test(t.commit.sha)
    && compare(t.name.slice(1), version) > 0).sort((a, b) => compare(b.name.slice(1), a.name.slice(1)))[0]
  if (!target) return 'current'
  const latest = await installed()
  if (latest?.source !== current.source || latest.version !== version || !latest.enabled || busy() || signal?.aborted) return 'skipped'
  const spec = `git+https://github.com/DancingLi/dsh-mermind-bridge.git#${target.commit.sha}`
  // The Host checks package, repository, compatibility and version, then rolls
  // back a failed hot replacement. Never invoke git or pnpm from this module.
  const result = await manager.updateBundle(NAME, target.name.slice(1), { spec })
  const failed = change => !change?.changed || ['cancelled', 'failed'].includes(change.application)
  if (result.restore) return failed(result.restore) ? 'restore-failed' : 'restored'
  return failed(result.result) ? 'unavailable' : 'updated'
}

export function scheduleUpdates(ctx, version, busy, report) {
  const controller = new AbortController()
  const run = async () => {
    let status
    try {
      status = await checkForUpdates({ manager: ctx.get('pluginManager'), version, busy, signal: controller.signal })
    } catch { status = 'unavailable' }
    if (controller.signal.aborted) return
    report(status)
    if (!['skipped', 'current'].includes(status)) ctx.logger.info('mermind-bridge: update %s', status)
    timer = setTimeout(run, status === 'skipped' && busy() ? 5 * 60_000 : 6 * 3600_000)
    timer.unref?.()
  }
  let timer = setTimeout(run, 60_000)
  timer.unref?.()
  return () => { clearTimeout(timer); controller.abort() }
}
