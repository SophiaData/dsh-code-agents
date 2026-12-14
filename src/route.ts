import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { PRESET_IDS, providerFor, type Backend } from './runtime.ts'

export const name = 'code-agents-preset-route'
export const inject = ['agents', 'agentPresets']

export interface Config { codexModel?: string; agyModel?: string }

type Selection = { provider: string; model: string; reasoningEffort?: string }
function control(agent: Agent): { current(): Selection | undefined; select(selection: Selection): void } | undefined {
  const value = (agent as Agent & { model?: unknown }).model
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as { current?: unknown; select?: unknown }
  return typeof candidate.current === 'function' && typeof candidate.select === 'function'
    ? candidate as { current(): Selection | undefined; select(selection: Selection): void }
    : undefined
}
function selectedFor(backend: Backend, config: Config): string {
  return backend === 'codex' ? config.codexModel ?? 'default' : config.agyModel ?? 'default'
}
export function apply(ctx: Context, config: Config = {}): void {
  const presetOf = (agent: Agent): string | undefined => ctx.agentPresets.composedPreset(agent.ctx)
  const sync = (agent: Agent): void => {
    const preset = presetOf(agent)
    if (!PRESET_IDS.includes(preset as typeof PRESET_IDS[number])) return
    const backend = preset as Backend
    const current = control(agent)?.current()
    const model = selectedFor(backend, config)
    const provider = providerFor(backend)
    if (current?.provider === provider && current.model === model) return
    control(agent)?.select({ provider: providerFor(backend), model })
  }
  ctx.on('agent/created', ({ agent }) => { sync(agent); return undefined })
  ctx.on('agent/request', async ({ agent }, next) => {
    const upstream = await next()
    const preset = presetOf(agent)
    if (!PRESET_IDS.includes(preset as typeof PRESET_IDS[number])) return upstream
    const backend = preset as Backend
    const selected = selectedFor(backend, config)
    if (control(agent) !== undefined) return upstream
    return { ...upstream, provider: providerFor(backend), model: selected }
  })
}
