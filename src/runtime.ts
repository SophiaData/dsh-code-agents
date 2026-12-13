import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, PreparedAdapterCall, ResolvedRetryPolicy, StreamChunk } from '@deepseek-ai/dsh-llm'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { JsonLineProcess, type RpcInbound } from './wire.ts'

export type Backend = 'codex' | 'agy'
export const PROVIDER_IDS = ['codex', 'agy'] as const
export const PRESET_IDS = ['codex', 'agy'] as const

const NO_RETRY: ResolvedRetryPolicy = Object.freeze({ mode: 'normal', maxRetries: 0, retryableCodes: Object.freeze([]), initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 })

interface SessionState {
  backend: Backend
  cwd: string
  session: BackendSession
  queue: Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!isRecord(value)) return undefined
  if (typeof value.text === 'string') return value.text
  if (typeof value.delta === 'string') return value.delta
  if (isRecord(value.content) && typeof value.content.text === 'string') return value.content.text
  if (Array.isArray(value.content)) return value.content.map(textOf).filter((x): x is string => x !== undefined).join('') || undefined
  return undefined
}
function newestPrompt(messages: GenerateOptions['messages']): string {
  const message = [...messages].reverse().find(item => item.role === 'user')
  if (message === undefined) throw new Error('code-agents: no direct user prompt')
  return message.content.filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text').map(block => block.text).join('\n').trim()
}
function asString(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined }

function runtimeArgs(backend: Backend): string[] {
  return backend === 'codex' ? ['app-server'] : ['--input-format', 'stream-json', '--output-format', 'stream-json']
}

class BackendSession {
  readonly #backend: Backend
  readonly #cwd: string
  readonly #process: JsonLineProcess
  #threadId?: string
  #turnId: string | undefined
  #sessionId?: string
  #started = false
  #nextTextBlock = 0
  #completion: { resolve: () => void; reject: (error: Error) => void } | undefined
  #terminalOutcome: { failed: boolean } | undefined
  #agyInit: unknown

  constructor(ctx: Context, backend: Backend, cwd: string, executable: string, onExit: () => void) {
    this.#backend = backend
    this.#cwd = cwd
    this.#process = new JsonLineProcess(ctx.subprocess, [executable, ...runtimeArgs(backend)], cwd)
    this.#process.onInbound(message => {
      if (message.method === 'agy/event' && isRecord(message.params) && message.params.event === 'init') this.#agyInit = message.params
    })
    this.#process.onExit(() => { this.#completion?.reject(new Error('code-agents process exited')); onExit() })
  }

  async start(): Promise<void> {
    if (this.#started) return
    await this.#process.start()
    if (this.#backend === 'codex') {
      await this.#process.request('initialize', {
        clientInfo: { name: 'dsh-code-agents', title: 'DeepSeek Harness Code Agents', version: '0.1.0' },
        capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: false },
      })
      this.#process.notify('initialized', {})
    } else {
      const init = await this.#waitForAgyInit()
      if (!isRecord(init) || typeof init.conversation_id !== 'string') throw new Error('agy init returned no conversation id')
      this.#sessionId = init.conversation_id
    }
    this.#started = true
  }

  async #waitForAgyInit(): Promise<unknown> {
    if (this.#agyInit !== undefined) return this.#agyInit
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error('agy init timed out')) }, 20_000)
      timer.unref?.()
      const off = this.#process.onInbound(message => {
        if (message.method !== 'agy/event' || !isRecord(message.params) || message.params.event !== 'init') return
        clearTimeout(timer); off(); resolve(message.params)
      })
    })
  }

  async *prompt(prompt: string, signal: AbortSignal | undefined): AsyncGenerator<StreamChunk> {
    await this.start()
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
    const chunks: string[] = []
    const unsubscribe = this.#process.onInbound(message => this.#handleInbound(message, chunks))
    const abort = () => { void this.#interrupt() }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (this.#backend === 'codex') {
        if (this.#threadId === undefined) {
          const created = await this.#process.request('thread/start', { cwd: this.#cwd })
          this.#threadId = this.#extractId(created, 'thread')
        }
        this.#terminalOutcome = undefined
        let complete!: () => void
        const completion = new Promise<void>((resolve, reject) => { complete = resolve; this.#completion = { resolve, reject } })
        completion.catch(() => undefined)
        const response = await this.#process.request('turn/start', { threadId: this.#threadId, input: [{ type: 'text', text: prompt }] })
        this.#turnId = this.#extractId(response, 'turn')
        if (signal?.aborted) { await this.#interrupt(); throw signal.reason instanceof Error ? signal.reason : new Error('aborted') }
        const terminal = this.#takeTerminalOutcome()
        if (terminal?.failed) throw new Error('code-agents turn failed')
        if (terminal !== undefined) complete()
        const fromResponse = textOf(response)
        if (fromResponse !== undefined) chunks.push(fromResponse)
        await this.#raceSignal(completion, signal)
        this.#completion = undefined
      } else if (this.#backend === 'agy') {
        const completion = this.#agyCompletion(chunks)
        this.#process.send({ event: 'user', message: { content: prompt } })
        await this.#raceSignal(completion, signal)
      } else {
        if (this.#sessionId === undefined) {
          const created = await this.#requestWithAbort('session/new', { cwd: this.#cwd, mcpServers: [] }, signal)
          this.#sessionId = this.#extractId(created, 'session')
        }
        const response = await this.#requestWithAbort('session/prompt', { sessionId: this.#sessionId, prompt: [{ type: 'text', text: prompt }] }, signal)
        const fromResponse = textOf(response)
        if (fromResponse !== undefined) chunks.push(fromResponse)
      }
      const text = chunks.join('')
      if (text.length > 0) {
        const index = this.#nextTextBlock++
        yield { type: 'block-start', index, blockType: 'text' }
        yield { type: 'text-delta', index, text }
        yield { type: 'block-end', index, block: { type: 'text', text } }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      signal?.removeEventListener('abort', abort)
      this.#completion = undefined
      this.#terminalOutcome = undefined
      this.#turnId = undefined
      unsubscribe()
    }
  }

  #takeTerminalOutcome(): { failed: boolean } | undefined {
    const value = this.#terminalOutcome
    this.#terminalOutcome = undefined
    return value
  }

  async close(): Promise<void> {
    this.#completion?.reject(new Error('code-agents session closed'))
    await this.#process.close()
  }

  async #interrupt(): Promise<void> {
    try {
      if (this.#backend === 'codex' && this.#threadId !== undefined && this.#turnId !== undefined) {
        await this.#process.request('turn/interrupt', { threadId: this.#threadId, turnId: this.#turnId }, 5_000)
      } else if (this.#backend === 'agy') {
        await this.#process.close()
      }
    } catch { /* cancellation is best effort; the owning signal remains authoritative */ }
  }

  async #requestWithAbort(method: string, params: unknown, signal: AbortSignal | undefined): Promise<unknown> {
    return this.#raceSignal(this.#process.request(method, params), signal)
  }

  async #raceSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) return promise
    if (signal.aborted) { void promise.catch(() => undefined); await this.#interrupt(); throw signal.reason instanceof Error ? signal.reason : new Error('aborted') }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => { void this.#interrupt(); reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')) }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(value => { signal.removeEventListener('abort', onAbort); resolve(value) }, error => { signal.removeEventListener('abort', onAbort); reject(error) })
    })
  }

  #agyCompletion(chunks: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const off = this.#process.onInbound(message => {
        if (message.method !== 'agy/event' || !isRecord(message.params)) return
        const event = message.params
        if (event.event === 'step_update' && isRecord(event.step_update)) {
          const step = event.step_update
          const kind = asString(step.step_type)
          const text = asString(step.text_delta)
          if (kind === 'agent_response' && text !== undefined) chunks.push(text)
        }
        if (event.event !== 'result' || !isRecord(event.result)) return
        off()
        if (event.result.status === 'SUCCESS') resolve()
        else reject(new Error(typeof event.result.error === 'string' ? event.result.error : 'agy turn failed'))
      })
    })
  }

  #handleInbound(message: RpcInbound, chunks: string[]): void {
    if (message.method === 'turn/completed' || message.method === 'turn/failed') {
      const failed = message.method === 'turn/failed' || (isRecord(message.params) && isRecord(message.params.turn) && message.params.turn.status === 'failed')
      this.#terminalOutcome = { failed }
      if (failed) this.#completion?.reject(new Error('code-agents turn failed'))
      else this.#completion?.resolve()
      return
    }
    if (message.method === 'session/update') {
      const params = isRecord(message.params) ? message.params : {}
      const update = isRecord(params.update) ? params.update : params
      const kind = asString(update.sessionUpdate)
      if (kind === 'agent_message_chunk') {
        const text = textOf(update.content)
        if (text !== undefined) chunks.push(text)
      }
      return
    }
    if (message.id !== undefined) {
      if (message.method === 'session/request_permission') {
        this.#process.respond(message.id, { outcome: { outcome: 'cancelled' } })
        return
      }
      if (message.method === 'item/commandExecution/requestApproval' || message.method === 'item/fileChange/requestApproval') {
        this.#process.respond(message.id, { decision: 'decline' })
        return
      }
      this.#process.respondError(message.id, -32601, `Unsupported upstream request: ${message.method}`)
      return
    }
    if (message.method.includes('agentMessage') || message.method.includes('agent_message') || message.method === 'item/agentMessage/delta') {
      const text = textOf(message.params)
      if (text !== undefined) chunks.push(text)
    }
  }

  #extractId(value: unknown, key: string): string {
    if (!isRecord(value)) throw new Error(`code-agents: ${key} creation returned no id`)
    const candidate = value[key]
    if (isRecord(candidate) && typeof candidate.id === 'string') return candidate.id
    if (typeof value[`${key}Id`] === 'string') return value[`${key}Id`] as string
    if (typeof value.id === 'string') return value.id
    if (typeof value.sessionId === 'string') return value.sessionId
    throw new Error(`code-agents: ${key} creation returned no id`)
  }
}

export class CodeAgentsAdapter extends LlmAdapter {
  readonly #ctx: Context
  readonly #executables: Partial<Record<Backend, string>>
  readonly #agents = new Map<string, SessionState>()
  constructor(ctx: Context, executables: Partial<Record<Backend, string>>) { super(); this.#ctx = ctx; this.#executables = executables }

  providerInfo(provider: string): LlmProviderInfo { return { id: provider, name: provider === 'codex' ? 'Codex CLI' : 'Antigravity CLI' } }
  providerRetryPolicy(): ResolvedRetryPolicy { return NO_RETRY }
  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return [{ provider, id: 'default', name: provider === 'codex' ? 'Codex default' : 'Antigravity default', inputModalities: ['text'] }]
  }
  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model || 'default', name: this.providerInfo(provider).name, inputModalities: ['text'] }
  }
  async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    return { model: await this.resolveModel(provider, model), stream: options => this.stream(options) }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const backend = options.provider as Backend
    if (!PROVIDER_IDS.includes(backend)) throw new Error(`code-agents: unsupported provider ${options.provider}`)
    const agent = this.#ctx.agents.currentInitiator() ?? (options.sessionId === undefined ? undefined : this.#ctx.agents.get(options.sessionId))
    if (agent === undefined) throw new Error('code-agents: model request has no owning agent')
    const cwd = this.#cwd(agent)
    const key = String(agent.id)
    let state = this.#agents.get(key)
    if (state === undefined || state.backend !== backend || state.cwd !== cwd) {
      if (state !== undefined) await state.session.close().catch(() => undefined)
      const executable = this.#executables[backend]
      if (executable === undefined) throw new Error(`code-agents: ${backend} CLI is not available`)
      let session!: BackendSession
      session = new BackendSession(this.#ctx, backend, cwd, executable, () => { if (this.#agents.get(key)?.session === session) this.#agents.delete(key) })
      state = { backend, cwd, session, queue: Promise.resolve() }
      this.#agents.set(key, state)
    }
    const session = state.session
    let release!: () => void
    const previous = state.queue
    state.queue = new Promise(resolve => { release = resolve })
    await previous
    try { yield* session.prompt(newestPrompt(options.messages), options.signal) } finally { release() }
  }

  async disposeAgent(agentId: string): Promise<void> {
    const state = this.#agents.get(agentId)
    if (state === undefined) return
    this.#agents.delete(agentId)
    await state.session.close().catch(() => undefined)
  }

  async close(): Promise<void> {
    for (const state of this.#agents.values()) await state.session.close().catch(() => undefined)
    this.#agents.clear()
  }

  #cwd(agent: Agent): string {
    const value = (agent as Agent & { session?: { header?: { cwd?: string } } }).session?.header?.cwd
    return typeof value === 'string' && value.length > 0 ? value : process.cwd()
  }
}
