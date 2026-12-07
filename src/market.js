import { CommandError } from './executor.js'

const LOCAL = /^(?:link|file|workspace):/

function profileList(value) {
  if (Array.isArray(value)) return value
  if (Array.isArray(value?.profiles)) return value.profiles
  if (value?.profiles && typeof value.profiles === 'object') return Object.keys(value.profiles)
  return []
}

function entries(value) {
  const source = value?.plugins ?? value?.dependencies ?? value
  if (Array.isArray(source)) return source.flatMap(item => {
    if (typeof item === 'string') {
      const at = item.lastIndexOf('@'); return at > 0 ? [{ name: item.slice(0, at), spec: item.slice(at + 1) }] : [{ name: item, spec: '*' }]
    }
    return item && typeof item.name === 'string' ? [{ ...item, spec: item.spec ?? item.version ?? '*' }] : []
  })
  if (!source || typeof source !== 'object') return []
  return Object.entries(source).flatMap(([name, item]) => {
    if (name === 'profiles' || name === 'version') return []
    if (typeof item === 'string') return [{ name, spec: item }]
    if (item && typeof item === 'object') return [{ name, spec: item.spec ?? item.version ?? '*', ...item }]
    return []
  })
}

function normalizeEntries(value) {
  const map = new Map()
  for (const entry of entries(value)) {
    if (!entry.name || entry.name === 'dsh-market' || entry.name === 'dshmarket') continue
    const old = map.get(entry.name)
    if (old && old.spec !== entry.spec) throw new Error('conflicting specs for ' + entry.name + ' in one profile: ' + old.spec + ' vs ' + entry.spec)
    map.set(entry.name, { ...old, ...entry, local: LOCAL.test(entry.spec) })
  }
  return map
}

export class MarketAdapter {
  constructor(executor) { this.executor = executor }
  async call(node, operation, profile) {
    const args = ['plugins.' + operation, '--json']
    if (profile) args.push('--profile', profile)
    return this.executor.json(node, node.marketCommand || 'dshmarket', args)
  }
  async inspect(node) {
    try {
      const profiles = node.profiles || profileList(await this.call(node, 'list'))
      if (!profiles.length && node.profiles) throw new Error('no profiles discovered; set profiles explicitly')
      const result = { node: node.name, status: 'ok', profiles: {}, releases: {} }
      for (const profile of profiles) {
        const [listed, current, release] = await Promise.all([
          this.call(node, 'list', profile), this.call(node, 'current', profile), this.call(node, 'release', profile)
        ])
        result.profiles[profile] = { list: normalizeEntries(listed), current: normalizeEntries(current) }
        const source = release?.plugins && typeof release.plugins === 'object' ? release.plugins : release
        if (source && typeof source === 'object' && !Array.isArray(source)) {
          for (const [name, item] of Object.entries(source)) {
            if (result.releases[name]) continue
            if (item && typeof item === 'object' && !Array.isArray(item)) result.releases[name] = { node: node.name, name, ...item }
            else if (typeof item === 'string') result.releases[name] = { node: node.name, name, spec: item }
          }
        }
      }
      return result
    } catch (error) {
      return { node: node.name, status: 'failed', error: error.message, code: error instanceof CommandError ? error.result?.code : undefined, profiles: {}, releases: {} }
    }
  }
  async mutate(node, action, profile, name, spec) {
    const args = ['plugin', '--profile', profile, action, action === 'add' ? name + '@' + spec : name]
    const result = await this.executor.run(node, node.dshCommand || 'dsh', args, { timeout: 900000 })
    return { node: node.name, profile, name, spec, action: action === 'add' ? 'install' : 'remove', status: result.code === 0 ? 'applied' : 'failed', ...(result.code === 0 ? {} : { error: result.error || result.stderr.trim() || 'exit ' + result.code }) }
  }
}

export { normalizeEntries }
