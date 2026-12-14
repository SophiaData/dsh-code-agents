import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-user-approval'
import { CodeAgentsAdapter, providerFor, PROVIDER_IDS } from './runtime.ts'
import { registerUsageRoute } from './usage.ts'

export const name = 'llm-code-agents'
export const inject = ['llm', 'agents', 'subprocess', 'agentPresets', 'approval', 'webServer']

export interface Config {
  codexPath?: string
  agyPath?: string
}

export const Config: z<Config> = z.object({
  codexPath: z.string().default(''),
  agyPath: z.string().default(''),
})

export async function apply(ctx: Context, config: Config): Promise<void> {
  const [codex, agy] = await Promise.all([
    config.codexPath ? Promise.resolve(config.codexPath) : ctx.subprocess.resolveExecutable('codex').catch(() => undefined),
    config.agyPath ? Promise.resolve(config.agyPath) : ctx.subprocess.resolveExecutable('agy').catch(() => undefined),
  ])
  const available = [codex === undefined ? undefined : providerFor('codex'), agy === undefined ? undefined : providerFor('agy')].filter((value): value is typeof PROVIDER_IDS[number] => value !== undefined)
  if (available.length === 0) throw new Error('dsh-code-agents: neither codex nor agy CLI is available')
  const adapter = new CodeAgentsAdapter(ctx, {
    ...(codex === undefined ? {} : { codex }),
    ...(agy === undefined ? {} : { agy }),
  })
  const dispose = ctx.llm.registerAdapter(available, adapter)
  await registerUsageRoute(ctx, {
    ...(codex === undefined ? {} : { codex }),
    ...(agy === undefined ? {} : { agy }),
  })
  ctx.on('agent/disposed', async ({ agent }) => { await adapter.disposeAgent(agent.id as string) })
  ctx.effect(() => async () => { dispose(); await adapter.close() }, 'dsh-code-agents: runtime')
}
