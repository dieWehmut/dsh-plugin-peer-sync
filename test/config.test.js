import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { normalizeConfig, loadConfig } from '../src/config.js'
import { parseArgs } from '../bin/dsh-plugin-peer-sync.js'

test('nodes accepts any count >= 2 without a topology-specific source', () => {
  const config = normalizeConfig({ nodes: [{ name: 'a', ssh: 'a' }, { name: 'b', ssh: 'b' }, { name: 'c', ssh: 'c' }, { name: 'd', ssh: 'd' }] })
  assert.equal(config.nodes.length, 4)
  assert.equal(config.marketOrder.join(','), 'a,b,c,d')
})

test('legacy remote and peer work, without a network default', () => {
  for (const input of [{ remote: 'example.test' }, {}]) {
    const config = normalizeConfig(input, { peer: 'example.test', profiles: ['web'] })
    assert.equal(config.nodes[0].ssh, 'local')
    assert.equal(config.nodes[0].role, 'source')
    assert.equal(config.nodes[1].ssh, 'example.test')
    assert.equal(config.legacy, true)
    assert.equal(config.uninstall, 'keep')
  }
  assert.throws(() => normalizeConfig({}), /provide nodes/)
})

test('legacy peer file is isolated under DSH_HOME', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-peer-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  await fs.mkdir(path.join(home, 'state', 'dsh-plugin-sync'), { recursive: true })
  await fs.writeFile(path.join(home, 'state', 'dsh-plugin-sync', 'peer'), 'legacy.example.test\n')
  const cwd = process.cwd()
  process.chdir(home)
  try {
    const config = await loadConfig(undefined, { localDshHome: home })
    assert.equal(config.nodes[1].ssh, 'legacy.example.test')
  } finally { process.chdir(cwd) }
})

test('invalid config and unsafe arguments are rejected before execution', () => {
  assert.throws(() => normalizeConfig({ nodes: [{ name: 'x', ssh: 'x' }] }), /target/)
  assert.throws(() => normalizeConfig({ nodes: [{ name: 'a', ssh: 'a', profiles: ['../bad'] }, { name: 'b', ssh: 'b' }] }), /invalid profile/)
  assert.throws(() => normalizeConfig({ nodes: [{ name: 'a', ssh: 'a' }, { name: 'a', ssh: 'b' }] }), /unique/)
  assert.throws(() => normalizeConfig({ nodes: [{ name: 'a', ssh: 'a' }, { name: 'b', ssh: 'b' }], uninstall: 'all' }), /uninstall/)
  assert.throws(() => parseArgs(['--unknown']), /unknown option/)
  assert.throws(() => parseArgs(['--uninstall', 'all']), /keep or extra/)
  assert.deepEqual(parseArgs([]).apply, false)
})
