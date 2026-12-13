import type { Context } from '@deepseek-ai/cordis'
import { apply as applyRoute } from './route.ts'

export const name = 'agy-agent-route'
export const inject = ['agents', 'agentPresets']
export function apply(ctx: Context): void { applyRoute(ctx, {}) }
