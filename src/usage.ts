import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { JsonLineProcess } from './wire.ts'
import { runProbe } from './probe.ts'

function parseJsonTail(text: string): unknown {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try { return JSON.parse(lines[index]!) as unknown } catch { /* keep looking */ }
  }
  throw new Error('code-agents: usage command returned no JSON')
}

export async function readAgyUsage(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string, cwd: string): Promise<unknown> {
  const result = await runProbe(runtime, [executable, 'usage', '--json'], cwd)
  return parseJsonTail(result.stdout)
}

export async function readCodexUsage(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string, cwd: string): Promise<unknown> {
  const process = new JsonLineProcess(runtime, [executable, 'app-server'], cwd)
  try {
    await process.start()
    await process.request('initialize', {
      clientInfo: { name: 'dsh-code-agents', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    })
    process.notify('initialized', {})
    return await process.request('account/rateLimits/read', {})
  } finally {
    await process.close().catch(() => undefined)
  }
}

export function trustedLocalRequest(req: { socket: { remoteAddress?: string | undefined }; headers: Record<string, string | string[] | undefined> }): boolean {
  const remote = req.socket.remoteAddress
  if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') return false
  const host = req.headers.host
  if (typeof host !== 'string') return false
  return /^(?:127\.0\.0\.1|localhost|\[?::1\]?)(?::\d+)?$/i.test(host)
}

export async function registerUsageRoute(ctx: Context, executables: Partial<Record<'codex' | 'agy', string>>): Promise<void> {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-code-agents/usage',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!trustedLocalRequest(req)) { res.writeHead(403); res.end(); return }
      const result: Record<string, unknown> = {}
      try {
        if (executables.agy !== undefined) result.agy = await readAgyUsage(ctx.subprocess, executables.agy, process.cwd())
      } catch (error) { result.agy = { error: error instanceof Error ? error.message : String(error) } }
      try {
        if (executables.codex !== undefined) result.codex = await readCodexUsage(ctx.subprocess, executables.codex, process.cwd())
      } catch (error) { result.codex = { error: error instanceof Error ? error.message : String(error) } }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      res.end(JSON.stringify({ fetchedAt: Date.now(), ...result }))
    },
  }), 'dsh-code-agents: usage route')
}
