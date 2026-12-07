import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

export async function acquireLock(filename = process.env.DSH_PLUGIN_SYNC_LOCK || path.join(os.tmpdir(), 'dsh-plugin-sync-' + (process.getuid?.() ?? 'user') + '.lock')) {
  let handle
  try { handle = await fs.open(filename, 'wx') } catch (error) {
    if (error.code === 'EEXIST') {
      let details = ''
      try { details = (await fs.readFile(filename, 'utf8')).trim() } catch {}
      throw new Error('another apply is running (lock: ' + filename + (details ? ', ' + details : '') + ')')
    }
    throw error
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))
    let released = false
    return async () => {
      if (released) return
      released = true
      try { await handle.close() } finally { await fs.unlink(filename) }
    }
  } catch (error) { await handle.close(); await fs.unlink(filename).catch(() => {}); throw error }
}
