import { MarketAdapter } from './market.js'
import { createPlan, executePlan } from './planner.js'
import { makeReport } from './report.js'
import { acquireLock } from './lock.js'
import { errorMessage } from './errors.js'

export async function synchronize(config, { executor, adapter } = {}) {
  const market = adapter || new MarketAdapter(executor)
  if (!market) throw new Error('an executor or adapter is required')
  const inspect = () => Promise.all(config.nodes.map(async node => {
    try {
      return { node, snapshot: await market.inspect(node) }
    } catch (error) {
      return { node, snapshot: { node: node.name, status: 'failed', error: errorMessage(error), profiles: {}, releases: {} } }
    }
  }))
  const initialPlan = createPlan(config, await inspect())
  if (!config.apply) return makeReport(config, initialPlan, 'check')
  if (!initialPlan.changes || initialPlan.conflicts.length) return makeReport(config, initialPlan, 'apply')
  let release
  try {
    release = await acquireLock(config.lockFile)
  } catch (error) {
    const failures = [...initialPlan.failures, { node: config.lockFile, status: 'failed', error: errorMessage(error) }]
    return makeReport(config, { ...initialPlan, failures }, 'apply')
  }
  try {
    const freshSnapshots = await inspect()
    const lockedPlan = createPlan(config, freshSnapshots)
    if (!lockedPlan.conflicts.length) await executePlan(config, lockedPlan, freshSnapshots, market)
    return makeReport(config, lockedPlan, 'apply')
  } finally {
    await release()
  }
}

export { normalizeConfig, loadConfig, mergeCliOptions } from './config.js'
export { Executor } from './executor.js'
export { MarketAdapter } from './market.js'
export { createPlan, executePlan } from './planner.js'
export { makeReport, textReport, exitCode } from './report.js'
