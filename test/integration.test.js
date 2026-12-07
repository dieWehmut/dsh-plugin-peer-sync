import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fixture, setup, baseFixture, readFixture, readLog } from './helpers.js'
import { runCli } from './helpers-runtime.js'

function run(f, args = []) {
  return runCli(f, args)
}

function copy(value = baseFixture) { return structuredClone(value) }
async function prepare(t, data = copy(), modify) {
  const f = await setup(await fixture(t), data)
  modify?.(f.config)
  await fs.writeFile(path.join(f.root, 'config.json'), JSON.stringify(f.config, null, 2))
  return f
}

function entries(report, node) { return report.nodes.find(item => item.node === node)?.results || [] }
function assertCode(result, expected) { assert.equal(result.code, expected, result.stderr || result.stdout) }

test('check is default, has zero writes, and returns legacy pending code 1', async t => {
  const f = await prepare(t)
  const before = await fs.readFile(f.fixtureFile, 'utf8')
  const result = await run(f, ['--json'])
  assertCode(result, 1)
  assert.equal(result.stderr, '')
  const report = JSON.parse(result.stdout)
  assert.equal(report.mode, 'check'); assert.equal(report.readOnly, true)
  assert.equal(report.summary.planned, 4)
  assert.equal(report.summary.applied, 0)
  assert.equal(await fs.readFile(f.fixtureFile, 'utf8'), before)
  assert.equal((await readLog(f)).filter(call => call.command === 'dsh').length, 0)
  assert.equal(entries(report, 'gamma').find(item => item.name === 'alpha').spec, '1.0.0')
})

test('apply installs additively on every healthy target and check becomes clean', async t => {
  const f = await prepare(t)
  const result = await run(f, ['--apply', '--json'])
  assertCode(result, 0)
  const report = JSON.parse(result.stdout)
  assert.equal(report.summary.applied, 4)
  const after = await readFixture(f)
  assert.equal(after.nodes.beta.profiles.web.list.alpha, '1.0.0')
  assert.equal(after.nodes.gamma.profiles.web.list.alpha, '1.0.0')
  assert.equal(after.nodes.gamma.profiles.web.list.shared, '^2.0.0')
  assert.equal(after.nodes.beta.profiles.web.current.alpha, '1.0.0')
  assert.equal((await run(f, ['--json'])).code, 0)
})

test('version drift is a visible conflict and never silently overwritten', async t => {
  const data = copy()
  data.nodes.alpha.profiles.web.list.shared = '3.0.0'
  const f = await prepare(t, data)
  const before = await fs.readFile(f.fixtureFile, 'utf8')
  const result = await run(f, ['--apply', '--allow-upgrade', '--json'])
  assertCode(result, 2)
  const report = JSON.parse(result.stdout)
  const conflict = entries(report, 'beta').find(item => item.name === 'shared')
  assert.equal(conflict.status, 'conflict'); assert.equal(conflict.type, 'dependency-spec')
  assert.equal(conflict.installed, '1.0.0'); assert.equal(conflict.wanted, '3.0.0')
  assert.equal(await fs.readFile(f.fixtureFile, 'utf8'), before)
  assert.equal((await readLog(f)).some(call => call.command === 'dsh' && call.name === 'shared'), false)
  assert.equal((await readFixture(f)).nodes.gamma.profiles.web.list.alpha, undefined)
})

test('default keeps extras; explicit uninstall extra removes only extras', async t => {
  const data = copy()
  data.nodes.gamma.profiles.web.list.extra = '5.0.0'
  data.nodes.gamma.profiles.web.current.extra = '5.0.0'
  const f = await prepare(t, data, config => { config.uninstall = 'extra' })
  const check = JSON.parse((await run(f, ['--json'])).stdout)
  const removal = entries(check, 'gamma').find(item => item.name === 'extra')
  assert.equal(removal.action, 'remove'); assert.equal(removal.status, 'planned')
  assert.equal((await readLog(f)).some(call => call.command === 'dsh'), false)
  assert.equal((await readFixture(f)).nodes.gamma.profiles.web.list.extra, '5.0.0')
  const apply = await run(f, ['--apply', '--json'])
  assert.equal(apply.code, 0)
  assert.equal(JSON.parse(apply.stdout).summary.applied, 5)
  assert.equal((await readFixture(f)).nodes.gamma.profiles.web.list.extra, undefined)
  assert.equal((await readLog(f)).some(call => call.action === 'remove' && call.name === 'extra'), true)

  const keep = await prepare(t, data)
  await run(keep, ['--apply', '--json'])
  assert.equal((await readFixture(keep)).nodes.gamma.profiles.web.list.extra, '5.0.0')
  assert.equal((await readLog(keep)).some(call => call.action === 'remove'), false)
})

test('conflicting source specs stop only that dependency and retain both nodes', async t => {
  const data = copy()
  data.nodes.beta.profiles.web.list.shared = '9.0.0'
  data.nodes.beta.profiles.web.current.shared = '9.0.0'
  const f = await prepare(t, data)
  const before = await fs.readFile(f.fixtureFile, 'utf8')
  const result = await run(f, ['--apply', '--json'])
  assertCode(result, 2)
  const report = JSON.parse(result.stdout)
  assert.ok(report.conflicts.some(conflict => conflict.type === 'source-spec' && conflict.name === 'shared' && conflict.specs.length === 2))
  assert.equal(await fs.readFile(f.fixtureFile, 'utf8'), before)
  assert.equal((await readLog(f)).some(call => call.command === 'dsh'), false)
})

test('one failed node is isolated: other targets proceed and code is 2', async t => {
  const data = copy()
  data.fail = ['beta']
  const f = await prepare(t, data)
  const result = await run(f, ['--apply', '--json'])
  assertCode(result, 2)
  const report = JSON.parse(result.stdout)
  assert.match(report.nodes.find(node => node.node === 'beta').error, /simulated node failure/)
  assert.equal(report.nodes.find(node => node.node === 'gamma').status, 'ok')
  assert.equal(report.summary.applied, 2)
  assert.equal((await readFixture(f)).nodes.gamma.profiles.web.list.alpha, '1.0.0')
  assert.equal((await readLog(f)).some(call => call.command === 'dsh' && call.node === 'beta'), false)
})

test('marketOrder is honored for release metadata and install', async t => {
  const data = copy()
  for (const name of ['alpha', 'beta', 'gamma']) {
    data.nodes[name].profiles.web.releases['market-order-test'] = { spec: name + '.example', version: name + '-release' }
  }
  const f = await prepare(t, data, config => { config.nodes[0].marketOrder = ['gamma', 'beta', 'alpha'] })
  const result = await run(f, ['--apply', '--json'])
  assertCode(result, 0)
  const planned = entries(JSON.parse(result.stdout), 'beta').find(item => item.name === 'market-order-test')
  assert.equal(planned.spec, 'gamma.example'); assert.equal(planned.release, 'gamma-release')
  assert.equal((await readFixture(f)).nodes.beta.profiles.web.list['market-order-test'], 'gamma.example')
})

test('local link/file/workspace dependencies and missing profiles are never mutated', async t => {
  const data = copy()
  data.nodes.alpha.profiles.web.list.local = 'link:/example/plugin'
  data.nodes.alpha.profiles.web.current.local = 'link:/example/plugin'
  data.nodes.alpha.profiles.web.list.local2 = 'workspace:*'
  data.nodes.gamma.profiles.web.current.local = 'file:/example/plugin'
  delete data.nodes.gamma.profiles.web
  const f = await prepare(t, data, config => { config.uninstall = 'extra' })
  const result = await run(f, ['--apply', '--json'])
  assertCode(result, 0)
  const report = JSON.parse(result.stdout)
  assert.ok(entries(report, 'gamma').every(item => item.status === 'skipped'))
  assert.ok(entries(report, 'beta').filter(item => item.name.startsWith('local')).every(item => item.status === 'skipped'))
  assert.equal((await readLog(f)).some(call => call.command === 'dsh' && call.name.startsWith('local')), false)
})

test('text report is readable and --check wins if it follows --apply', async t => {
  const f = await prepare(t)
  const result = await run(f, ['--apply', '--check'])
  assertCode(result, 1)
  assert.match(result.stdout, /read-only/)
  assert.match(result.stdout, /No changes were made/)
  assert.equal((await readLog(f)).some(call => call.command === 'dsh'), false)
})
