import fs from 'node:fs/promises'
import path from 'node:path'
import { CommandError } from '../src/executor.js'

export class FixtureExecutor {
  constructor(fixture) {
    this.fixture = fixture
  }

  async run(node, command, args) {
    const data = JSON.parse(await fs.readFile(this.fixture.fixtureFile, 'utf8'))
    const name = node.env.FIXTURE_NODE
    const operation = args[0]
    const profile = args.includes('--profile') ? args[args.indexOf('--profile') + 1] : undefined
    const mutation = command === 'dsh'
    const record = { command: mutation ? 'dsh' : 'market', node: name, ...(mutation ? { action: args.at(-2), profile, name: args.at(-1) } : { operation, profile }) }
    await fs.appendFile(this.fixture.log, JSON.stringify(record) + '\n')
    if (data.fail?.includes(name)) return { code: 42, stdout: '', stderr: 'simulated node failure: ' + name, error: 'simulated node failure: ' + name }
    if (mutation) {
      const action = args.at(-2)
      const argument = args.at(-1)
      const at = argument.lastIndexOf('@')
      const plugin = action === 'add' ? argument.slice(0, at) : argument
      const spec = action === 'add' ? argument.slice(at + 1) : undefined
      record.name = plugin
      record.spec = spec

      const current = data.nodes[name]?.profiles[profile]
      if (!current || !plugin) return { code: 4, stdout: '', stderr: 'profile or package not found' }
      if (action === 'add') {
        current.list[plugin] = spec
        current.current[plugin] = /^(?:link|file|workspace):/.test(spec) ? spec : spec.replace(/^[~^]/, '')
        if (current.releases[plugin]) current.releases[plugin] = { ...current.releases[plugin], spec, version: spec }
      } else {
        delete current.list[plugin]
        delete current.current[plugin]
      }
      await fs.writeFile(this.fixture.fixtureFile, JSON.stringify(data, null, 2))
      return { code: 0, stdout: '', stderr: '' }
    }
    if (operation === 'plugins.list' && !profile) return { code: 0, stdout: JSON.stringify({ profiles: Object.keys(data.nodes[name]?.profiles || {}) }), stderr: '' }
    const current = data.nodes[name]?.profiles[profile]
    if (!current) return { code: 3, stdout: '', stderr: 'profile not found', error: 'profile not found' }
    const result = operation === 'plugins.list' ? current.list : operation === 'plugins.current' ? current.current : operation === 'plugins.release' ? current.releases : undefined
    if (result === undefined) return { code: 4, stdout: '', stderr: 'bad operation', error: 'bad operation' }
    return { code: 0, stdout: JSON.stringify(result), stderr: '' }
  }

  async json(node, command, args) {
    const result = await this.run(node, command, args)
    if (result.code !== 0) throw new CommandError(command + ' ' + args[0] + ' failed: ' + (result.error || result.stderr || 'exit ' + result.code), result)
    try { return JSON.parse(result.stdout) } catch { throw new CommandError(command + ' ' + args[0] + ' returned invalid JSON', result) }
  }
}

export async function runCli(fixture, args = []) {
  const previous = new Map(Object.keys(fixture.env).map(key => [key, process.env[key]]))
  const previousConfig = fs.readFile(path.join(fixture.root, 'config.json'), 'utf8')
  for (const [key, value] of Object.entries(fixture.env)) process.env[key] = value
  let stdout = ''
  let stderr = ''
  try {
    const data = JSON.parse(await previousConfig)
    data.lockFile = path.join(fixture.root, 'apply.lock')
    await fs.writeFile(path.join(fixture.root, 'config.json'), JSON.stringify(data, null, 2))
    const { main } = await import('../bin/dsh-plugin-peer-sync.js')
    const code = await main(['--config', path.join(fixture.root, 'config.json'), ...args], {
      stdout: { write(chunk) { stdout += chunk } },
      stderr: { write(chunk) { stderr += chunk } },
      executor: new FixtureExecutor(fixture)
    })
    return { code, stdout, stderr }
  } finally {
    await fs.writeFile(path.join(fixture.root, 'config.json'), await previousConfig)
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}
