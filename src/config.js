import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { UsageError } from './errors.js'

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function strings(value, label) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.length || value.some(item => typeof item !== 'string' || !item)) {
    throw new UsageError(label + ' must be a non-empty array of strings')
  }
  if (new Set(value).size !== value.length) throw new UsageError(label + ' contains duplicates')
  return [...value]
}

function normalizeNode(value, index) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UsageError('nodes[' + index + '] must be an object')
  const { name, ssh, profiles, marketOrder, dshHome, home, env, marketCommand, dshCommand, nodeCommand, role } = value
  if (typeof name !== 'string' || !NAME.test(name)) throw new UsageError('nodes[' + index + '].name is invalid')
  if (typeof ssh !== 'string' || !ssh.trim() || ssh !== ssh.trim() || /[\s\0]/.test(ssh) || ssh.startsWith('-')) throw new UsageError('node ' + name + ' needs a safe ssh destination (or "local")')
  if (dshHome !== undefined && (typeof dshHome !== 'string' || !dshHome.startsWith('/') || /[\r\n\0]/.test(dshHome))) throw new UsageError('node ' + name + '.dshHome must be an absolute path')
  for (const [key, command] of Object.entries({ marketCommand, dshCommand, nodeCommand })) {
    if (command !== undefined && (typeof command !== 'string' || !command.trim() || /[\r\n\0]/.test(command))) throw new UsageError('node ' + name + '.' + key + ' is invalid')
  }
  const selected = strings(profiles, 'node ' + name + '.profiles')
  if (selected?.some(profile => !PROFILE.test(profile))) throw new UsageError('node ' + name + ' has an invalid profile name')
  if (role !== undefined && !['source', 'target', 'both'].includes(role)) throw new UsageError('node ' + name + '.role must be source, target or both')
  if (home !== undefined && (typeof home !== 'string' || !home.startsWith('/') || /[\r\n\0]/.test(home))) throw new UsageError('node ' + name + '.home must be an absolute path')
  if (env !== undefined && (!env || typeof env !== 'object' || Array.isArray(env) || Object.entries(env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || /[\r\n\0]/.test(value)))) throw new UsageError('node ' + name + '.env must be a safe string map')
  return { name, ssh: ssh.trim(), profiles: selected, home, env, marketOrder: strings(marketOrder, 'node ' + name + '.marketOrder'), dshHome,
    marketCommand, dshCommand, nodeCommand, role: role || 'both' }
}

export function normalizeConfig(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UsageError('configuration must be a JSON object')
  let nodes
  let legacy = false
  if (input.nodes !== undefined) {
    if (!Array.isArray(input.nodes) || !input.nodes.length) throw new UsageError('nodes must be a non-empty array')
    nodes = input.nodes.map(normalizeNode)
  } else if (input.remote !== undefined || options.peer) {
    legacy = true
    const remote = typeof input.remote === 'string' ? { ssh: input.remote } : (input.remote || {})
    if (!remote || typeof remote !== 'object' || Array.isArray(remote)) throw new UsageError('remote must be an SSH string or object')
    const peer = options.peer || remote.ssh || remote.peer
    const profiles = options.profiles || strings(input.profiles, 'profiles')
    nodes = [
      normalizeNode({ name: 'local', ssh: 'local', profiles, dshHome: options.localDshHome, role: 'source' }),
      normalizeNode({ ...remote, name: 'remote', ssh: peer, profiles, role: 'target' })
    ]
  } else {
    throw new UsageError('provide nodes, or legacy remote / --peer')
  }
  if (new Set(nodes.map(node => node.name)).size !== nodes.length) throw new UsageError('node names must be unique')
  if (!nodes.some(node => node.role !== 'target')) throw new UsageError('at least one source node is required')
  if (nodes.length < 2) throw new UsageError('at least two nodes (one source and one target) are required')
  if (!nodes.some(node => node.role !== 'source')) throw new UsageError('at least one target node is required')
  const uninstall = input.uninstall ?? 'keep'
  if (!['keep', 'extra'].includes(uninstall)) throw new UsageError('uninstall must be "keep" (default) or "extra"')
  if (input.lockFile !== undefined && (typeof input.lockFile !== 'string' || !input.lockFile.startsWith('/') || /[\r\n\0]/.test(input.lockFile))) throw new UsageError('lockFile must be an absolute path')
  if (input.allowUpgrade !== undefined && typeof input.allowUpgrade !== 'boolean') throw new UsageError('allowUpgrade must be boolean')
  const order = nodes.find(node => node.marketOrder)?.marketOrder || nodes.map(node => node.name)
  if (order.some(name => !nodes.some(node => node.name === name))) throw new UsageError('marketOrder contains an unknown node')
  return { nodes, marketOrder: order, allowUpgrade: input.allowUpgrade === true, uninstall, legacy, lockFile: input.lockFile }
}

export async function loadConfig(filename, options = {}) {
  let input = {}
  if (filename) {
    let text
    try { text = await fs.readFile(filename, 'utf8') } catch (error) { throw new UsageError('cannot read config ' + filename + ': ' + error.message) }
    try { input = JSON.parse(text) } catch (error) { throw new UsageError('invalid JSON in ' + filename + ': ' + error.message) }
  } else {
    const candidate = path.resolve('dsh-plugin-sync.json')
    try { input = JSON.parse(await fs.readFile(candidate, 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT') throw new UsageError('cannot load ' + candidate + ': ' + error.message)
    }
  }
  let peer = options.peer
  if (!filename && !input.nodes && !input.remote && !peer) {
    const home = options.localDshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    try { peer = (await fs.readFile(path.join(home, 'state', 'dsh-plugin-sync', 'peer'), 'utf8')).trim() } catch (error) {
      if (error.code !== 'ENOENT') throw new UsageError('cannot read legacy peer file: ' + error.message)
    }
  }
  return normalizeConfig(input, { ...options, peer })
}

export function mergeCliOptions(config, options) {
  const nodes = config.nodes.map(node => options.profiles ? { ...node, profiles: options.profiles } : node)
  return { ...config, nodes, allowUpgrade: config.allowUpgrade || options.allowUpgrade, uninstall: options.uninstall || config.uninstall }
}
