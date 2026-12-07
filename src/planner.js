// Planner: derive the desired plugin set for every target from the source views.
//
// Safety contract (S-01, S-07, S-08):
//   * A source whose inspection failed is never treated as "the source does not have it".
//     When any source is not ok the plan is marked preflight-blocked, no removal is ever
//     produced, and every already-installed entry that the incomplete source view could not
//     confirm becomes status:'unknown' with reason 'source-incomplete'.
//   * apply refuses to execute a plan that contains unknown entries (see executePlan).

function sourceEntries(snapshots, profile) {
  const result = new Map()
  for (const snapshot of snapshots) {
    const listed = snapshot.snapshot.profiles[profile]?.list
    for (const [name, entry] of snapshot.snapshot.profiles[profile]?.current || []) {
      if (!listed?.has(name)) continue
      if (!result.has(name)) result.set(name, [])
      result.get(name).push({ node: snapshot.node.name, ...entry, declared: listed.get(name)?.spec })
    }
  }
  return result
}

function releaseFor(name, config, snapshots) {
  for (const nodeName of config.marketOrder) {
    const snapshot = snapshots.find(item => item.node.name === nodeName && item.snapshot.status === 'ok')
    if (snapshot?.snapshot.releases[name]?.spec) return snapshot.snapshot.releases[name]
  }
}

function parseVersion(spec) {
  const match = /^([~^]?)(\d+)\.(\d+)\.(\d+)$/.exec(spec || '')
  if (!match) return null
  return { range: match[1], floor: match.slice(2).map(Number) }
}

function compareVersions(left, right) {
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1
  }
  return 0
}

function satisfies(spec, version) {
  const parsed = parseVersion(spec)
  if (!parsed) return false
  const comparison = compareVersions(version, parsed.floor)
  if (parsed.range === '^') return version[0] === parsed.floor[0] && comparison >= 0
  if (parsed.range === '~') return version[0] === parsed.floor[0] && version[1] === parsed.floor[1] && comparison >= 0
  return comparison === 0
}

function specsCompatible(eligible, preferred) {
  if (new Set(eligible.map(item => item.declared)).size === 1) return true
  const preferredVersion = parseVersion(preferred.declared)
  return eligible.every(item => {
    if (item.declared === preferred.declared) return true
    const version = parseVersion(item.declared)
    if (!version || !preferredVersion) return false
    return satisfies(preferred.declared, version.floor) || compareVersions(version.floor, preferredVersion.floor) <= 0
  })
}

// Conflict key: a profile/plugin level invariant (source-spec) is recorded once globally;
// target specific conflicts keep node + installed/wanted so they never collapse together.
function conflictKey(conflict) {
  const base = [conflict.profile, conflict.name, conflict.type].join('|')
  if (conflict.type === 'source-spec') return 'global|' + base
  return [base, conflict.node || '', conflict.installed || '', conflict.wanted || ''].join('|')
}

function addConflict(conflicts, results, conflict) {
  const key = conflictKey(conflict)
  if (!conflicts.some(item => conflictKey(item) === key)) conflicts.push(conflict)
  results.push({ ...conflict, action: conflict.action || 'update', status: 'conflict' })
}

export function createPlan(config, snapshots) {
  const conflicts = []; const nodeResults = []; const failures = []
  const healthy = snapshots.filter(item => item.snapshot.status === 'ok')
  for (const item of snapshots) {
    if (item.snapshot.status !== 'ok') {
      const failure = { node: item.node.name, status: 'failed', error: item.snapshot.error }
      nodeResults.push(failure); failures.push(failure)
    }
  }
  // Fail-closed gate: an unreachable source makes the whole source view incomplete.
  // Removals are impossible to justify from a partial view, so they are never planned.
  const unreachableSources = snapshots.filter(item => item.node.role !== 'target' && item.snapshot.status !== 'ok')
  const incompleteSources = unreachableSources.length > 0
  const sources = healthy.filter(item => item.node.role !== 'target')
  const targets = healthy.filter(item => item.node.role !== 'source')
  const profiles = [...new Set(healthy.flatMap(item => Object.keys(item.snapshot.profiles)))].sort()
  for (const profile of profiles) {
    for (const source of sources) {
      if (source.snapshot.profiles[profile] || !source.node.profiles?.includes(profile)) continue
      const failure = { node: source.node.name, status: 'failed', error: 'missing source profile ' + profile + '; set profiles explicitly or create it first' }
      nodeResults.push(failure); failures.push(failure)
    }
    for (const target of targets) {
      if (!target.node.profiles || target.node.profiles.includes(profile)) continue
      const failure = { node: target.node.name, status: 'failed', error: 'profile ' + profile + ' was not inspected; add it to profiles or narrow the profile selection' }
      nodeResults.push(failure); failures.push(failure)
    }
  }
  for (const target of targets) {
    const results = []
    for (const profile of profiles) {
      const current = target.snapshot.profiles[profile]?.current
      if (!current) {
        const error = 'profile not present: ' + profile + '; never created automatically'
        if (target.node.profiles?.length) {
          const failed = { node: target.node.name, status: 'failed', error }
          nodeResults.push(failed); failures.push(failed)
        } else results.push({ profile, name: '*', action: 'inspect', status: 'skipped', reason: error })
        continue
      }
      const wanted = sourceEntries(sources, profile)
      const releaseNames = healthy.flatMap(item => Object.keys(item.snapshot.releases))
      const primary = config.marketOrder.flatMap(nodeName => sources.filter(item => item.node.name === nodeName))[0]
      const primaryNames = new Set([...sourceEntries(primary ? [primary] : [], profile).keys()])
      for (const name of new Set([...wanted.keys(), ...releaseNames])) {
        if (config.uninstall === 'extra' && !primaryNames.has(name) && !releaseNames.includes(name)) continue
        const candidates = wanted.get(name) || []
        const eligible = candidates.filter(item => !item.local)
        const release = releaseFor(name, config, healthy)
        if (!eligible.length) {
          if (release) results.push({ profile, name, action: 'install', spec: release.spec, release: release.version, status: 'planned' })
          else results.push({ profile, name, action: 'install', status: 'skipped', reason: 'local-only dependency' })
          continue
        }
        const installed = current.get(name)
        const declared = target.snapshot.profiles[profile]?.list.get(name)
        if (installed?.local) {
          results.push({ profile, name, action: 'update', status: 'skipped', spec: installed.spec, reason: 'local dependency' })
          continue
        }
        const preferred = config.marketOrder.flatMap(nodeName => eligible.filter(item => item.node === nodeName && /^[~^]/.test(item.declared || '')))[0] || config.marketOrder.flatMap(nodeName => eligible.filter(item => item.node === nodeName))[0] || eligible[0]
        const spec = config.allowUpgrade && release?.spec ? release.spec : preferred.declared
        if (installed && config.allowUpgrade && !release && installed.spec !== spec && declared?.spec !== spec) {
          addConflict(conflicts, results, { node: target.node.name, profile, name, type: 'dependency-spec', action: 'update', installed: installed.spec, wanted: spec })
          continue
        }
        if (!specsCompatible(eligible, preferred)) {
          addConflict(conflicts, results, { profile, name, type: 'source-spec', action: 'install', specs: eligible.map(item => ({ node: item.node, spec: item.declared })) })
          continue
        }
        if (installed && (installed.spec === spec || declared?.spec === spec)) {
          results.push({ profile, name, action: 'update', status: 'unchanged', spec })
          continue
        }
        results.push({ profile, name, action: 'install', spec, release: release?.version, status: 'planned' })
      }
      if (config.uninstall === 'extra') {
        const removable = new Map([...current, ...(target.snapshot.profiles[profile]?.list || new Map())])
        for (const [name, installed] of removable) {
          if (primaryNames.has(name) || installed.local) continue
          const index = results.findIndex(item => item.name === name)
          if (index >= 0) continue
          if (incompleteSources) {
            // The unreachable source may well own this entry. Never plan a removal from a
            // partial view; mark it unknown so apply refuses the plan and exits non-zero.
            results.push({ profile, name, action: 'remove', spec: installed.spec, status: 'unknown', reason: 'source-incomplete' })
            continue
          }
          results.push({ profile, name, action: 'remove', spec: installed.spec, status: 'planned' })
        }
      }
    }
    nodeResults.push({ node: target.node.name, status: 'ok', results })
  }
  const actions = [...new Set(nodeResults.map(item => item.node))].map(name => {
    const rows = nodeResults.filter(item => item.node === name)
    const failed = rows.find(item => item.status === 'failed')
    if (failed) return { ...failed, results: rows.flatMap(item => item.results || []) }
    return rows.find(item => item.results) || rows[0]
  })
  const items = actions.flatMap(node => node.results || [])
  const unknowns = items.filter(item => item.status === 'unknown').length
  return {
    actions,
    conflicts,
    failures,
    preflightBlocked: incompleteSources,
    unknowns,
    changes: items.filter(item => item.status === 'planned').length
  }
}

// Execute only a plan that was computed inside the lock and contains no unknown entry.
// A plan with unknown entries is refused with zero mutations (S-01).
export async function executePlan(config, plan, snapshots, adapter) {
  if (plan.conflicts.length > 0) {
    const error = new Error('refusing to apply: ' + plan.conflicts.length + ' conflict(s) must be resolved first')
    error.code = 'PLAN_CONFLICT'
    throw error
  }
  if (plan.unknowns > 0) {
    const error = new Error('refusing to apply: ' + plan.unknowns + ' entry(ies) have unknown source state (source-incomplete); re-run when every source is reachable')
    error.code = 'PLAN_UNKNOWN'
    throw error
  }
  if (!plan.changes) return plan
  const byName = new Map(snapshots.map(item => [item.node.name, item.node]))
  for (const nodeResult of plan.actions) {
    for (const item of nodeResult.results || []) {
      if (item.status !== 'planned') continue
      try {
        const mutation = await adapter.mutate(byName.get(nodeResult.node), item.action === 'remove' ? 'remove' : 'add', item.profile, item.name, item.spec)
        Object.assign(item, mutation, { action: item.action })
      } catch (error) {
        Object.assign(item, { status: 'failed', error: error instanceof Error ? error.message : String(error) })
      }
    }
    if ((nodeResult.results || []).some(item => item.status === 'failed')) nodeResult.status = 'partial'
  }
  return plan
}
