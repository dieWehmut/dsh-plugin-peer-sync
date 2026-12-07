import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { normalizeConfig, synchronize } from '../src/index.js'
import { normalizeEntries } from '../src/market.js'
import { main } from '../bin/dsh-plugin-peer-sync.js'
import { Executor, runCommand } from '../src/executor.js'
import { acquireLock } from '../src/lock.js'
import { fixture } from './helpers.js'

function snapshot(node, list, current = list, releases = {}) {
  return { node, status: 'ok', profiles: { web: { list: normalizeEntries(list), current: normalizeEntries(current) } }, releases }
}

function config(overrides = {}) {
  return normalizeConfig({ nodes: [
    { name: 'alpha', ssh: 'alpha.invalid' },
    { name: 'beta', ssh: 'beta.invalid' },
    { name: 'gamma', ssh: 'gamma.invalid' }
  ], ...overrides })
}

function adapter(snapshots, failures = new Map()) {
  const mutations = []
  return {
    mutations,
    async inspect(node) {
      const value = snapshots.get(node.name)
      if (!value || value.status !== 'ok') return { node: node.name, status: 'failed', error: value?.error || 'unavailable', profiles: {}, releases: {} }
      return structuredClone(value)
    },
    async mutate(node, action, profile, name, spec) {
      mutations.push({ node: node.name, action, profile, name, spec })
      if (failures.has(node.name + '/' + name)) return { node: node.name, action: action === 'add' ? 'install' : 'remove', profile, name, spec, status: 'failed', error: failures.get(node.name + '/' + name) }
      return { node: node.name, action: action === 'add' ? 'install' : 'remove', profile, name, spec, status: 'applied' }
    }
  }
}

function stream() {
  let value = ''
  return { write(chunk) { value += chunk }, text() { return value } }
}

test('three nodes plan peer installs without changing sources or adding writes in check mode', async () => {
  const snapshots = new Map([
    ['alpha', snapshot('alpha', { alpha: '1.0.0' })],
    ['beta', snapshot('beta', { beta: '^2.0.0' })],
    ['gamma', snapshot('gamma', {})]
  ])
  const fake = adapter(snapshots)
  const report = await synchronize(config(), { adapter: fake })
  assert.equal(report.summary.planned, 4)
  assert.equal(report.summary.applied, 0)
  assert.equal(fake.mutations.length, 0)
  assert.equal(report.nodes.find(node => node.node === 'alpha').results.some(item => item.name === 'beta'), true)
  assert.equal(report.nodes.find(node => node.node === 'beta').results.some(item => item.name === 'alpha'), true)
})

test('source conflicts isolate only the affected dependency and never write it', async () => {
  const snapshots = new Map([
    ['alpha', snapshot('alpha', { shared: '1.0.0' })],
    ['beta', snapshot('beta', { shared: '2.0.0' })],
    ['gamma', snapshot('gamma', {})]
  ])
  const fake = adapter(snapshots)
  const output = stream()
  const errors = stream()
  const testConfig = config()
  const code = await main(['--apply', '--json'], {
    adapter: fake, stdout: output, stderr: errors, loadConfig: async () => testConfig,
    executor: {}
  })
  assert.equal(code, 2)
  assert.equal(fake.mutations.some(item => item.name === 'shared'), false)
  assert.equal(fake.mutations.length, 0)
  assert.equal(JSON.parse(output.text()).summary.conflicts, 1)
})

test('inspection rejection becomes a node failure and other nodes still get a settled report', async () => {
  const fake = adapter(new Map([
    ['alpha', snapshot('alpha', { alpha: '1.0.0' })],
    ['beta', snapshot('beta', {})],
    ['gamma', snapshot('gamma', {})]
  ]))
  const inspect = fake.inspect
  fake.inspect = async node => {
    if (node.name === 'gamma') throw new Error('inspection rejected')
    return inspect(node)
  }
  const report = await synchronize(config(), { adapter: fake })
  assert.equal(report.nodes.length, 3)
  assert.equal(report.nodes.find(node => node.node === 'gamma').status, 'failed')
  assert.match(report.nodes.find(node => node.node === 'gamma').error, /inspection rejected/)
  assert.equal(report.summary.failed, 1)
})

test('a rejected mutation is reported, independent work continues, and the lock is released', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-plugin-peer-sync-rejected-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const lockFile = path.join(root, 'sync.lock')
  const snapshots = new Map([
    ['alpha', snapshot('alpha', { first: '1.0.0', second: '2.0.0' })],
    ['beta', snapshot('beta', {})],
    ['gamma', snapshot('gamma', {})]
  ])
  const fake = adapter(snapshots)
  const mutate = fake.mutate
  fake.mutate = async (node, action, profile, name, spec) => {
    if (node.name === 'beta' && name === 'first') throw new Error('mutation rejected')
    return mutate(node, action, profile, name, spec)
  }
  const report = await synchronize({ ...config({ lockFile }), apply: true }, { adapter: fake })
  assert.equal(report.summary.failed, 1)
  assert.equal(report.summary.applied, 3)
  assert.equal(report.nodes.find(node => node.node === 'beta').status, 'partial')
  const failed = report.nodes.find(node => node.node === 'beta').results.find(item => item.status === 'failed')
  assert.match(failed.error, /mutation rejected/)
  assert.equal(fake.mutations.length, 3)
  await assert.rejects(fs.access(lockFile), { code: 'ENOENT' })
  await synchronize({ ...config({ lockFile }), apply: true }, { adapter: fake })
})

test('SSH destinations cannot inject options and remote values are shell quoted', async t => {
  assert.throws(() => normalizeConfig({ nodes: [
    { name: 'a', ssh: '-oProxyCommand=touch /tmp/unsafe' },
    { name: 'b', ssh: 'safe.invalid' }
  ] }), /safe ssh destination/)

  const f = await fixture(t)
  const ssh = path.join(f.bin, 'ssh')
  await fs.writeFile(ssh, `#!${process.execPath}
import fs from 'node:fs'
fs.appendFileSync(process.env.SSH_LOG, JSON.stringify(process.argv.slice(2)) + String.fromCharCode(10))
`, { mode: 0o755 })
  const executor = new Executor({ env: { ...process.env, DSH_PLUGIN_SYNC_SSH: ssh, PATH: f.bin, SSH_LOG: f.log } })
  const node = normalizeConfig({ nodes: [
    { name: 'a', ssh: 'user@safe.invalid', dshHome: "/tmp/a'b" },
    { name: 'b', ssh: 'safe.invalid' }
  ] }).nodes[0]
  const result = await executor.run(node, 'dshmarket', ['plugins.list', '--json'])
  assert.equal(result.code, 0, result.error + ': ' + result.stderr)
  const args = JSON.parse((await fs.readFile(f.log, 'utf8')).trim())
  assert.deepEqual(args.slice(0, 8), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes', '--', 'user@safe.invalid'])
  assert.equal(args[8], "PATH='" + f.bin + "' DSH_HOME='/tmp/a'\\''b' 'dshmarket' 'plugins.list' '--json'")
})

test('commands time out only after the child closes', async () => {
  const started = Date.now()
  const result = await runCommand(process.execPath, ['-e', `
process.stdout.write('ready')
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 30))
setInterval(() => {}, 1000)
`], { timeout: 200 })
  assert.equal(result.code, null)
  assert.equal(result.stdout, 'ready')
  assert.equal(result.error, 'command timed out after 200ms')
  assert.ok(Date.now() - started >= 225)
})

test('commands that ignore SIGTERM are killed after the grace period', async () => {
  const result = await runCommand(process.execPath, ['-e', `
process.on('SIGTERM', () => {})
setInterval(() => {}, 1000)
`], { timeout: 200, killTimeout: 20 })
  assert.equal(result.signal, 'SIGKILL')
  assert.equal(result.error, 'command timed out after 200ms')
})

test('a failed node is isolated, mutation failures are retained, and the lock is released', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-plugin-peer-sync-lock-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const lockFile = path.join(root, 'sync.lock')
  process.env.DSH_PLUGIN_SYNC_LOCK = lockFile
  t.after(() => { delete process.env.DSH_PLUGIN_SYNC_LOCK })
  const snapshots = new Map([
    ['alpha', snapshot('alpha', { alpha: '1.0.0' })],
    ['beta', snapshot('beta', {})],
    ['gamma', { status: 'failed', error: 'offline' }]
  ])
  const fake = adapter(snapshots, new Map([['beta/alpha', 'install failed']]))
  const first = await synchronize({ ...config(), apply: true }, { adapter: fake })
  assert.equal(first.summary.failed, 2)
  assert.equal(first.nodes.find(node => node.node === 'beta').status, 'partial')
  assert.equal(fake.mutations.length, 1)
  assert.equal(await fs.access(lockFile).then(() => true, () => false), false)
  fake.mutations.length = 0
  await synchronize({ ...config(), apply: true }, { adapter: fake })
  assert.equal(fake.mutations.length, 1)
})

test('apply without planned changes does not contend for the lock', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-plugin-peer-sync-conflict-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const lockFile = path.join(root, 'sync.lock')
  process.env.DSH_PLUGIN_SYNC_LOCK = lockFile
  t.after(() => { delete process.env.DSH_PLUGIN_SYNC_LOCK })
  await fs.writeFile(lockFile, 'held')
  const fake = adapter(new Map([
    ['alpha', snapshot('alpha', { shared: '1.0.0' })],
    ['beta', snapshot('beta', { shared: '2.0.0' })],
    ['gamma', snapshot('gamma', {})]
  ]))
  const report = await synchronize({ ...config(), apply: true, lockFile }, { adapter: fake })
  assert.equal(report.summary.conflicts, 1)
  assert.equal(fake.mutations.length, 0)
})

test('explicit upgrade, removal, and local dependency policies are deterministic', async () => {
  const snapshots = new Map([
    ['alpha', snapshot('alpha', { shared: '^1.0.0', local: 'link:/work/plugin' }, { shared: '1.0.0', local: 'link:/work/plugin' }, { shared: { spec: '^2.0.0', version: '2.0.0' } })],
    ['beta', snapshot('beta', {}, { extra: '1.0.0' })],
    ['gamma', snapshot('gamma', {})]
  ])
  const fake = adapter(snapshots)
  const report = await synchronize({ ...config({ allowUpgrade: true, uninstall: 'extra' }), apply: true }, { adapter: fake })
  assert.equal(fake.mutations.some(item => item.name === 'local'), false)
  assert.equal(fake.mutations.some(item => item.action === 'remove' && item.name === 'extra'), true)
  assert.equal(fake.mutations.filter(item => item.name === 'shared').every(item => item.spec === '^2.0.0'), true)
  assert.equal(report.summary.applied > 0, true)
})

test('legacy peer CLI and pending check exit code stay compatible', async () => {
  const fake = adapter(new Map([
    ['local', snapshot('local', { plugin: '1.0.0' })],
    ['remote', snapshot('remote', {})]
  ]))
  const output = stream()
  const errors = stream()
  const code = await main(['--peer', 'peer.invalid', '--profile', 'web', '--json'], {
    adapter: fake, stdout: output, stderr: errors, executor: {},
    loadConfig: async (_filename, options) => normalizeConfig({}, options)
  })
  const report = JSON.parse(output.text())
  assert.equal(code, 1)
  assert.equal(report.readOnly, true)
  assert.equal(report.nodes.length, 1)
  assert.equal(fake.mutations.length, 0)
})

test('lock contention fails before writes and releases normally', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-plugin-peer-sync-contention-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const filename = path.join(root, 'apply.lock')
  const release = await acquireLock(filename)
  await assert.rejects(acquireLock(filename), /another apply/)
  await release()
  const next = await acquireLock(filename)
  await next()
})

test('command failures and invalid JSON retain diagnostics', async () => {
  const failed = new Executor({ env: {} })
  failed.run = async () => ({ code: 7, stderr: 'protocol unavailable', stdout: '' })
  await assert.rejects(failed.json({ name: 'node', ssh: 'local' }, 'dshmarket', ['plugins.list']), /protocol unavailable/)
  const malformed = new Executor({ env: {} })
  malformed.run = async () => ({ code: 0, stderr: '', stdout: 'not-json' })
  await assert.rejects(malformed.json({ name: 'node', ssh: 'local' }, 'dshmarket', ['plugins.list']), /invalid JSON/)
})

test('CLI profile selection, check precedence, and invalid values are safe', async () => {
  const fake = adapter(new Map([
    ['local', snapshot('local', {})],
    ['remote', snapshot('remote', {})]
  ]))
  let captured
  const output = stream()
  const errors = stream()
  const code = await main(['--apply', '--check', '--profile', 'web,admin', '--json'], {
    adapter: fake, stdout: output, stderr: errors, executor: {},
    loadConfig: async (_filename, options) => { captured = options; return normalizeConfig({}, { ...options, peer: 'peer.invalid' }) }
  })
  assert.equal(code, 0)
  assert.deepEqual(captured.profiles, ['web', 'admin'])
  assert.equal(fake.mutations.length, 0)
  const invalid = stream()
  assert.equal(await main(['--timeout', 'bad'], { stdout: stream(), stderr: invalid }), 2)
  assert.match(invalid.text(), /--timeout/)
})
