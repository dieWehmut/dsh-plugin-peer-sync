export function makeReport(config, plan, mode) {
  const items = plan.actions.flatMap(node => (node.results || []).map(item => ({ node: node.node, ...item })))
  const failed = plan.failures.length + items.filter(item => item.status === 'failed').length
  return {
    version: 1, mode, readOnly: mode === 'check', allowUpgrade: config.allowUpgrade, uninstall: config.uninstall,
    marketOrder: config.marketOrder, nodes: plan.actions, conflicts: plan.conflicts,
    summary: { planned: items.filter(item => item.status === 'planned').length, applied: items.filter(item => item.status === 'applied').length,
      unchanged: items.filter(item => item.status === 'unchanged').length, skipped: items.filter(item => item.status === 'skipped').length,
      conflicts: plan.conflicts.length, failed }
  }
}

export function textReport(report) {
  const lines = ['dsh-plugin-peer-sync ' + report.mode + ' (' + (report.readOnly ? 'read-only' : 'write enabled') + ')']
  for (const node of report.nodes) {
    lines.push('\n[' + node.node + '] ' + node.status + (node.error ? ': ' + node.error : ''))
    for (const item of node.results || []) lines.push('  ' + item.status.padEnd(9) + ' ' + item.profile + ' ' + item.name + ' ' + item.action + (item.spec ? ' ' + item.spec : '') + (item.reason ? ' — ' + item.reason : '') + (item.error ? ' — ' + item.error : ''))
  }
  const s = report.summary
  lines.push('\nSummary: ' + s.planned + ' planned, ' + s.applied + ' applied, ' + s.unchanged + ' unchanged, ' + s.skipped + ' skipped, ' + s.conflicts + ' conflicts, ' + s.failed + ' failed')
  if (report.readOnly) lines.push('No changes were made. Use --apply to execute planned actions.')
  return lines.join('\n')
}

export function exitCode(report) {
  if (report.summary.failed || report.summary.conflicts) return 2
  if (report.mode === 'check' && report.summary.planned) return 1
  return 0
}
