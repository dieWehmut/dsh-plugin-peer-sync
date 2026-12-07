import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'

export function quote(value) { return "'" + String(value).replaceAll("'", "'\\''") + "'" }

export class CommandError extends Error {
  constructor(message, result) { super(message); this.name = 'CommandError'; this.result = result }
}

export function runCommand(command, args, options = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, { env: options.env || process.env, cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''; let stderr = ''; let settled = false; let timedOut = false; let graceTimer
    const finish = (code, signal, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(graceTimer)
      resolve({ code, signal, stdout, stderr, ...(error ? { error } : {}) })
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      graceTimer = setTimeout(() => child.kill('SIGKILL'), options.killTimeout ?? 2000)
    }, options.timeout || 120000)
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 1000000) stdout = stdout.slice(-1000000) })
    child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 200000) stderr = stderr.slice(-200000) })
    child.on('error', error => {
      if (error.code === 'ENOENT' || error.code === 'EACCES') finish(null, null, error.message)
    })
    child.on('close', (code, signal) => finish(timedOut ? null : code, signal, timedOut ? 'command timed out after ' + options.timeout + 'ms' : undefined))
  })
}

export function commandExecutable(command, env = process.env) {
  if (command.includes('/')) return command
  for (const directory of (env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, command)
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate } catch {}
  }
  return command
}

export class Executor {
  constructor(options = {}) {
    this.timeout = options.timeout || 120000
    this.sshOptions = options.sshOptions || ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes']
    this.environment = options.env || process.env
  }
  async run(node, command, args, options = {}) {
    const inherited = { ...this.environment, ...options.env }
    const dshHome = node.dshHome || (node.ssh === 'local' ? (inherited.DSH_HOME || path.join(inherited.HOME || '', '.dsh')) : '$HOME/.dsh')
    const home = node.home || inherited.HOME
    const env = { ...inherited, ...(home ? { HOME: home } : {}), DSH_HOME: dshHome, ...(node.env ? { ...node.env } : {}) }
    const executable = commandExecutable(command, env)
    if (node.ssh === 'local') return runCommand(executable, args, { ...options, env, timeout: options.timeout || this.timeout })
    const remoteEnv = { PATH: env.PATH, DSH_HOME: dshHome }
    const assignments = Object.entries(remoteEnv).filter(([, value]) => typeof value === 'string' && value).map(([key, value]) => key + '=' + quote(value)).join(' ')
    const remote = (assignments ? assignments + ' ' : '') + [command, ...args].map(quote).join(' ')
    const ssh = this.environment.DSH_PLUGIN_SYNC_SSH || '/usr/bin/ssh'
    return runCommand(ssh, [...this.sshOptions, '--', node.ssh, remote], { env: this.environment, timeout: options.timeout || this.timeout })
  }
  async json(node, command, args, options) {
    const result = await this.run(node, command, args, options)
    if (result.code !== 0) throw new CommandError(command + ' ' + args[0] + ' failed' + (result.error ? ': ' + result.error : ': ' + (result.stderr.trim() || 'exit ' + result.code)), result)
    try { return JSON.parse(result.stdout) } catch { throw new CommandError(command + ' ' + args[0] + ' returned invalid JSON', result) }
  }
}
