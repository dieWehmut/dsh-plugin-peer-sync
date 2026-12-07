#!/usr/bin/env node
import { Executor, exitCode, loadConfig, mergeCliOptions, synchronize, textReport } from '../src/index.js'
import { UsageError, errorMessage } from '../src/errors.js'

const HELP = `dsh-plugin-peer-sync 0.1.0 — synchronize DSH plugins between nodes

Usage:
  dsh-plugin-peer-sync --config <file> [--check] [--json]
  dsh-plugin-peer-sync --config <file> --apply [--allow-upgrade] [--uninstall extra]
  dsh-plugin-peer-sync [--peer <ssh-destination>] [--profile <name>] [--json]
  dsh-plugin-peer-sync --help

Options:
  -c, --config <file>       JSON configuration (default: ./dsh-plugin-sync.json)
      --check               Inspect and print a plan; never writes (default)
      --apply               Explicitly execute planned installs/removals
      --json                Print one machine-readable JSON report
      --profile <name>      Restrict profiles (repeatable, or comma-separated)
      --peer <destination>  Legacy single remote; source is local, never hardcoded
      --allow-upgrade       Allow explicit version-range changes, never silent
      --uninstall <policy>  keep (default) or extra; requires --apply to mutate
      --timeout <ms>        Read/SSH command timeout (default: 120000)
  -h, --help                Show this help
  -V, --version             Show version

Exit codes: 0 no pending action; 1 check has planned changes (legacy compatible);
2 usage, conflict, unreachable node or failed action. --apply may return 0 with
successful changes. JSON is stdout-only in --json mode; diagnostics use stderr.

No profile is created, no DSH host is restarted, and dry-run performs no writes.
`

export function parseArgs(argv) {
  const result = { apply: false, json: false, profiles: undefined, timeout: 120000 }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const take = () => { if (++i >= argv.length) throw new UsageError(arg + ' requires a value'); return argv[i] }
    if (arg === '--help' || arg === '-h') result.help = true
    else if (arg === '--version' || arg === '-V') result.version = true
    else if (arg === '--check') result.apply = false
    else if (arg === '--apply') result.apply = true
    else if (arg === '--json') result.json = true
    else if (arg === '--allow-upgrade') result.allowUpgrade = true
    else if (arg === '--config' || arg === '-c') result.config = take()
    else if (arg === '--peer') result.peer = take()
    else if (arg === '--profile') result.profiles = [...(result.profiles || []), ...take().split(',').filter(Boolean)]
    else if (arg === '--uninstall') result.uninstall = take()
    else if (arg === '--timeout') {
      result.timeout = Number(take())
      if (!Number.isSafeInteger(result.timeout) || result.timeout < 1000) throw new UsageError('--timeout must be an integer >= 1000')
    } else throw new UsageError('unknown option: ' + arg)
  }
  if (!['keep', 'extra', undefined].includes(result.uninstall)) throw new UsageError('--uninstall must be keep or extra')
  return result
}

export async function main(argv = process.argv.slice(2), dependencies = {}) {
  const output = dependencies.stdout || process.stdout
  const errors = dependencies.stderr || process.stderr
  try {
    const options = parseArgs(argv)
    if (options.help) { output.write(HELP); return 0 }
    if (options.version) { output.write('0.1.0\n'); return 0 }
    const peer = options.peer || process.env.DSH_PLUGIN_SYNC_PEER || process.env.DSH_PLUGIN_SYNC_REMOTE
    const load = dependencies.loadConfig || loadConfig
    const loaded = await load(options.config, { peer, profiles: options.profiles, localDshHome: process.env.DSH_HOME })
    const config = { ...mergeCliOptions(loaded, options), apply: options.apply }
    const executor = dependencies.executor || new Executor({ timeout: options.timeout, env: process.env })
    const run = dependencies.synchronize || synchronize
    const report = await run(config, { executor, adapter: dependencies.adapter })
    output.write(options.json ? JSON.stringify(report, null, 2) + '\n' : textReport(report) + '\n')
    return exitCode(report)
  } catch (error) {
    if (!(error instanceof UsageError)) errors.write('dsh-plugin-peer-sync: ' + errorMessage(error) + '\n')
    else errors.write('dsh-plugin-peer-sync: ' + error.message + '\n')
    return 2
  }
}

if (import.meta.url === new URL(process.argv[1], 'file:').href) {
  const code = await main()
  process.exitCode = code
}
