import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

export const nodeBinary = process.env.DSH_TEST_NODE || '/opt/dsh/node/bin/node'
export const cli = fileURLToPath(new URL('../bin/dsh-plugin-peer-sync.js', import.meta.url))

export async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-plugin-peer-sync-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const bin = path.join(root, 'bin')
  const log = path.join(root, 'calls.jsonl')
  const fixtureFile = path.join(root, 'fixture.json')
  await fs.mkdir(home, { recursive: true })
  await fs.mkdir(bin)
  return { root, home, bin, log, fixtureFile }
}

export const baseFixture = {
  fail: [],
  nodes: {
    alpha: { profiles: { web: { list: { alpha: '1.0.0', shared: '^2.0.0' }, current: { alpha: '1.0.0', shared: '2.0.0' }, releases: {} } } },
    beta: { profiles: { web: { list: { shared: '1.0.0' }, current: { shared: '1.0.0' }, releases: {} } } },
    gamma: { profiles: { web: { list: {}, current: {}, releases: {} } } }
  }
}

export async function setup(f, value = baseFixture) {
  await fs.writeFile(f.fixtureFile, JSON.stringify(value, null, 2))
  const env = 'const FIXTURE=' + JSON.stringify(f.fixtureFile) + '\nconst LOG=' + JSON.stringify(f.log) + '\n'
  const market = '#!/usr/bin/env node\n' + env + `import fs from 'node:fs'
const node = process.env.FIXTURE_NODE
const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'))
const [operation, ...rest] = process.argv.slice(2)
const profileIndex = rest.indexOf('--profile')
const profile = profileIndex < 0 ? undefined : rest[profileIndex + 1]
fs.appendFileSync(LOG, JSON.stringify({ command: 'market', node, operation, profile }) + String.fromCharCode(10))
if (fixture.fail?.includes(node)) { console.error('simulated node failure: ' + node); process.exit(42) }
const current = fixture.nodes[node]?.profiles[profile]
if (operation === 'plugins.list' && !profile) { console.log(JSON.stringify({ profiles: Object.keys(fixture.nodes[node]?.profiles || {}) })); process.exit(0) }
if (!current) { console.error('profile not found'); process.exit(3) }
const result = operation === 'plugins.list' ? current.list : operation === 'plugins.current' ? current.current : operation === 'plugins.release' ? current.releases : undefined
if (result === undefined) { console.error('bad operation'); process.exit(4) }
console.log(JSON.stringify(result))
`
  const dsh = '#!/usr/bin/env node\n' + env + `import fs from 'node:fs'
const node = process.env.FIXTURE_NODE
const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'))
const args = process.argv.slice(2)
const action = args.at(-2)
const profile = args[args.indexOf('--profile') + 1]
const argument = args.at(-1)
const at = argument.lastIndexOf('@')
const name = action === 'add' ? argument.slice(0, at) : argument
const spec = action === 'add' ? argument.slice(at + 1) : undefined
fs.appendFileSync(LOG, JSON.stringify({ command: 'dsh', node, action, profile, name, spec }) + String.fromCharCode(10))
const current = fixture.nodes[node]?.profiles[profile]
if (!current || !name) { console.error('profile or package not found'); process.exit(4) }
if (action === 'add') {
  current.list[name] = spec
  if (spec.startsWith('link:') || spec.startsWith('file:') || spec.startsWith('workspace:')) current.current[name] = spec
  else current.current[name] = spec.replace(/^[~^]/, '')
} else if (action === 'remove') {
  delete current.list[name]
  delete current.current[name]
} else { console.error('bad action'); process.exit(4) }
fs.writeFileSync(FIXTURE, JSON.stringify(fixture, null, 2))
console.log('fake dsh: ' + action + ' ' + argument)
`
  await fs.writeFile(path.join(f.bin, 'dshmarket'), market, { mode: 0o755 })
  await fs.writeFile(path.join(f.bin, 'dsh'), dsh, { mode: 0o755 })
  for (const node of Object.keys(value.nodes)) await fs.mkdir(path.join(f.home, node, '.dsh'), { recursive: true })
  return {
    ...f,
    config: {
      nodes: Object.entries(value.nodes).map(([name, data], index) => ({
        name, ssh: 'local', env: { FIXTURE_NODE: name }, home: path.join(f.home, name), dshHome: path.join(f.home, name, '.dsh'),
        profiles: Object.keys(data.profiles).length ? Object.keys(data.profiles) : undefined,
        ...(index === 0 ? { marketOrder: Object.keys(value.nodes) } : {})
      }))
    },
    env: { ...process.env, HOME: f.home, PATH: f.bin + ':' + path.dirname(nodeBinary), DSH_HOME: path.join(f.home, 'isolated.dsh') }
  }
}

export async function readFixture(f) {
  return JSON.parse(await fs.readFile(f.fixtureFile, 'utf8'))
}

export async function readLog(f) {
  try {
    return (await fs.readFile(f.log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}
