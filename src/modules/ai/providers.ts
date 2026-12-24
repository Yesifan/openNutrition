// Vision providers. openNutrition works without any of them; AI_PROVIDER=none disables the
// photo workflow and the app falls back to manual entry.
//
//  - ollama:            local/self-hosted Ollama with a vision model (default, free)
//  - openai-compatible: any /chat/completions endpoint that accepts image_url parts
//                       (vLLM, LM Studio, llama.cpp server, or a hosted API you choose)
//  - anthropic:         Claude through Anthropic's API, with an API key from console.anthropic.com
//                       (never a Claude.ai subscription login: Anthropic does not allow those in
//                       other apps)
//  - mock:              deterministic answer for tests and demos; never use in production

import Anthropic from '@anthropic-ai/sdk'
import { jsonSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/json-schema'
import { config } from '@/server/config'
import { analysisJsonSchema, promptFor } from './schema'

export interface VisionProvider {
  id: string
  model: string
  /** Images leave the user's server. The UI must say so and ask for consent. */
  thirdParty: boolean
  /**
   * a meal photo by default; `task` asks something else of the same model: a nutrition label on
   * a photo, or (kind 'text', with an empty image) a question that needs no picture at all
   */
  analyze(jpegBase64: string, signal: AbortSignal, locale?: string, task?: VisionTask): Promise<unknown>
  /** Optional native chat-completions tool loop; only the server meal-photo service uses it. */
  completeMeal?(messages: unknown[], tools: object[], signal: AbortSignal): Promise<Record<string, unknown>>
  ping(signal: AbortSignal): Promise<boolean>
  /** Like ping, but says what is wrong (a bad key, no credit, an unknown model). */
  diagnose?(signal: AbortSignal): Promise<AiErrorKind | null>
}

export interface VisionTask {
  kind: 'label' | 'text'
  prompt: string
  schema: object
}

/**
 * Why an analysis failed, in words the app can translate (error.ai.* in the language files):
 * unavailable (not reachable), timeout, bad_response (an answer nobody can use), auth (the key is
 * wrong or was revoked), billing (no credit left), rate_limit, overloaded (the provider is busy or
 * down), too_large (the photo), refused (the model declined), model (no such model for this key).
 */
export type AiErrorKind = 'unavailable' | 'timeout' | 'bad_response' | 'auth' | 'billing' | 'rate_limit' | 'overloaded' | 'too_large' | 'refused' | 'model'

export const AI_ERROR_STATUS: Record<AiErrorKind, number> = { unavailable: 503, timeout: 504, bad_response: 502, auth: 502, billing: 502, rate_limit: 503, overloaded: 503, too_large: 413, refused: 422, model: 502 }

export class AiProviderError extends Error {
  constructor(
    public kind: AiErrorKind,
    message: string,
  ) {
    super(message)
  }
}

async function send(url: string, body: unknown, signal: AbortSignal, headers: Record<string, string> = {}) {
  let res: Response
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal })
  } catch (e) {
    if (signal.aborted) throw new AiProviderError('timeout', 'The AI provider did not answer in time')
    throw new AiProviderError('unavailable', `The AI provider is unreachable (${(e as Error).message})`)
  }
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 200)
    throw new AiProviderError(res.status === 404 ? 'unavailable' : 'bad_response', `The AI provider answered HTTP ${res.status} ${text}`)
  }
  return res
}

async function post(url: string, body: unknown, signal: AbortSignal, headers: Record<string, string> = {}) {
  return (await send(url, body, signal, headers)).json() as Promise<Record<string, unknown>>
}

/** Where photos go. From the environment, or set by the admin in the app (which then wins). */
export interface AiConfig {
  provider: 'none' | 'ollama' | 'openai-compatible' | 'anthropic' | 'mock'
  ollamaBaseUrl: string
  ollamaModel: string
  baseUrl: string
  apiKey: string
  model: string
  /** Claude: its own key and model, so a key for another service is never sent to Anthropic */
  anthropicApiKey: string
  anthropicModel: string
  /**
   * Claude Code on this server (scripts/claude-code-bridge.mjs), signed in with one person's own
   * Claude plan. Only that person's photos go there: `claudeCodeUserId`, the admin who switched
   * it on, and `claudeCodeUserIds`, the other accounts on this server that admin says are their
   * own. Everyone else on the server gets `provider`. Anthropic's terms do not allow one plan to
   * serve other people.
   */
  claudeCodeUrl: string
  claudeCodeSecret: string
  claudeCodeUserId: string
  claudeCodeUserIds: string[]
  /** images leave this server; users must agree first */
  thirdParty: boolean
}

export const ANTHROPIC_DEFAULT_MODEL = 'claude-opus-5-5'

export function envAiConfig(): AiConfig {
  const c = config()
  return {
    provider: c.AI_PROVIDER,
    ollamaBaseUrl: c.OLLAMA_BASE_URL,
    ollamaModel: c.OLLAMA_MODEL,
    baseUrl: c.OPENAI_COMPAT_BASE_URL ?? '',
    apiKey: c.OPENAI_COMPAT_API_KEY ?? '',
    model: c.OPENAI_COMPAT_MODEL ?? '',
    anthropicApiKey: c.ANTHROPIC_API_KEY ?? '',
    anthropicModel: c.ANTHROPIC_MODEL || ANTHROPIC_DEFAULT_MODEL,
    // from the environment the bridge has no owner yet: the admin switches it on in the app
    claudeCodeUrl: c.CLAUDE_CODE_BRIDGE_URL ?? '',
    claudeCodeSecret: c.CLAUDE_CODE_BRIDGE_SECRET ?? '',
    claudeCodeUserId: '',
    claudeCodeUserIds: [],
    thirdParty: c.AI_PROVIDER === 'openai-compatible' || c.AI_PROVIDER === 'anthropic' ? true : c.AI_IS_THIRD_PARTY,
  }
}

function ollama(c: AiConfig): VisionProvider {
  const base = c.ollamaBaseUrl.replace(/\/$/, '')
  return {
    id: 'ollama',
    model: c.ollamaModel,
    thirdParty: c.thirdParty,
    async analyze(img, signal, locale = 'en', task) {
      // Streamed: a vision model on a small CPU can need several minutes, and a single
      // unstreamed answer would run into Node's 5-minute wait for response headers.
      const res = await send(
        `${base}/api/chat`,
        { model: c.ollamaModel, stream: true, format: task?.schema ?? analysisJsonSchema, options: { temperature: 0, num_ctx: 4096 }, messages: [{ role: 'user', content: task?.prompt ?? promptFor(locale), ...(img ? { images: [img] } : {}) }] },
        signal,
      )
      let out = ''
      let buf = ''
      const take = (line: string) => {
        if (!line.trim()) return
        let j: { message?: { content?: string }; error?: string }
        try {
          j = JSON.parse(line)
        } catch {
          throw new AiProviderError('bad_response', 'Ollama sent something that is not JSON')
        }
        if (j.error) throw new AiProviderError('bad_response', `Ollama: ${j.error}`.slice(0, 200))
        out += j.message?.content ?? ''
      }
      const dec = new TextDecoder()
      try {
        for await (const chunk of res.body ?? []) {
          buf += dec.decode(chunk, { stream: true })
          let i
          while ((i = buf.indexOf('\n')) >= 0) {
            take(buf.slice(0, i))
            buf = buf.slice(i + 1)
          }
        }
      } catch (e) {
        if (e instanceof AiProviderError) throw e
        if (signal.aborted) throw new AiProviderError('timeout', 'The AI provider did not answer in time')
        throw new AiProviderError('unavailable', `The connection to Ollama broke off (${(e as Error).message})`)
      }
      take(buf)
      if (!out) throw new AiProviderError('bad_response', 'Ollama returned no message')
      return out
    },
    async ping(signal) {
      try {
        const res = await fetch(`${base}/api/tags`, { signal })
        if (!res.ok) return false
        const data = (await res.json()) as { models?: { name: string; model?: string }[] }
        const want = c.ollamaModel.includes(':') ? c.ollamaModel : `${c.ollamaModel}:latest`
        return !!data.models?.some((m) => m.name === want || m.model === want || m.name === c.ollamaModel)
      } catch {
        return false
      }
    },
  }
}

function authHeaders(c: AiConfig): Record<string, string> {
  if (!c.apiKey) return {}
  // Anthropic's OpenAI-compatible endpoint takes the bearer token; its model list wants x-api-key
  return /anthropic\.com/.test(c.baseUrl) ? { authorization: `Bearer ${c.apiKey}`, 'x-api-key': c.apiKey, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${c.apiKey}` }
}

function openaiCompatible(c: AiConfig): VisionProvider {
  const base = c.baseUrl.replace(/\/$/, '')
  const headers = authHeaders(c)
  return {
    id: 'openai-compatible',
    model: c.model,
    thirdParty: c.thirdParty,
    async analyze(img, signal, locale = 'en', task) {
      if (!base || !c.model) throw new AiProviderError('unavailable', 'The provider address and model must be set')
      const r = await post(
        `${base}/chat/completions`,
        {
          model: c.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: [{ type: 'text', text: (task?.prompt ?? promptFor(locale)) + '\n\nJSON schema:\n' + JSON.stringify(task?.schema ?? analysisJsonSchema) }, ...(img ? [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${img}` } }] : [])] }],
        },
        signal,
        headers,
      )
      const choice = (r.choices as { message?: { content?: string } }[] | undefined)?.[0]
      if (!choice?.message?.content) throw new AiProviderError('bad_response', 'The provider returned no message')
      return choice.message.content
    },
    async completeMeal(messages, tools, signal) {
      if (!base || !c.model) throw new AiProviderError('unavailable', 'The provider address and model must be set')
      // Do not require structured output in tool-call turns: some compatible APIs support
      // native tools but reject response_format combined with tools. The final JSON is
      // validated by the server-side agent instead.
      return post(`${base}/chat/completions`, {
        model: c.model,
        temperature: 0,
        messages,
        ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
      }, signal, headers)
    },
    async ping(signal) {
      if (!base) return false
      try {
        const res = await fetch(`${base}/models`, { headers, signal })
        return res.ok
      } catch {
        return false
      }
    },
  }
}

/** What went wrong with a call to Anthropic, as one of our kinds. Most specific class first. */
export function anthropicError(e: unknown, signal?: AbortSignal): AiProviderError {
  if (e instanceof AiProviderError) return e
  if (e instanceof Anthropic.APIUserAbortError || signal?.aborted) return new AiProviderError('timeout', 'Claude did not answer in time')
  if (e instanceof Anthropic.APIConnectionTimeoutError) return new AiProviderError('timeout', 'Claude did not answer in time')
  if (e instanceof Anthropic.APIConnectionError) return new AiProviderError('unavailable', 'Anthropic could not be reached')
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return new AiProviderError('auth', 'Anthropic did not accept the API key')
  if (e instanceof Anthropic.NotFoundError) return new AiProviderError('model', 'Anthropic does not know this model for this key')
  if (e instanceof Anthropic.RateLimitError) return new AiProviderError('rate_limit', 'Anthropic is limiting requests for this key right now')
  if (e instanceof Anthropic.APIError) {
    if (e.status === 402) return new AiProviderError('billing', 'The Anthropic account has no credit left')
    if (e.status === 413) return new AiProviderError('too_large', 'The photo is too large for Claude')
    if (e.type === 'timeout_error') return new AiProviderError('timeout', 'Claude did not answer in time')
    if (e.type === 'overloaded_error' || (e.status ?? 0) >= 500) return new AiProviderError('overloaded', 'Anthropic is busy right now')
    return new AiProviderError('bad_response', `Anthropic refused the request (HTTP ${e.status ?? '?'})`)
  }
  // not from the network (the SDK wraps those): an answer that could not be read, cut off or not JSON
  return new AiProviderError('bad_response', 'Claude returned an answer that could not be read')
}

/**
 * Claude with an API key. The answer is constrained to the JSON schema (structured outputs), so
 * what comes back is the shape the app asked for or an error, never prose around it.
 */
function anthropic(c: AiConfig): VisionProvider {
  const model = c.anthropicModel || ANTHROPIC_DEFAULT_MODEL
  // dangerouslyAllowBrowser: the on-phone build runs this in the app's own web view, with the key
  // the person typed in on that phone. On a server the option changes nothing.
  const client = () => new Anthropic({ apiKey: c.anthropicApiKey, maxRetries: 2, dangerouslyAllowBrowser: true })
  return {
    id: 'anthropic',
    model,
    thirdParty: true,
    async analyze(img, signal, locale = 'en', task) {
      if (!c.anthropicApiKey) throw new AiProviderError('auth', 'No Anthropic API key is set')
      try {
        const res = await client().messages.parse(
          {
            model,
            max_tokens: 16000,
            // naming what is on a plate is a short job: a quick answer matters more than long thought
            output_config: { effort: 'low', format: jsonSchemaOutputFormat((task?.schema ?? analysisJsonSchema) as Parameters<typeof jsonSchemaOutputFormat>[0]) },
            messages: [
              {
                role: 'user',
                content: [
                  ...(img ? [{ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/jpeg' as const, data: img } }] : []),
                  { type: 'text' as const, text: task?.prompt ?? promptFor(locale) },
                ],
              },
            ],
          },
          { signal },
        )
        if (res.stop_reason === 'refusal') throw new AiProviderError('refused', img ? 'Claude declined to look at this photo' : 'Claude declined to answer this')
        if (res.stop_reason === 'max_tokens') throw new AiProviderError('bad_response', 'Claude ran out of room before it finished')
        if (res.parsed_output != null) return res.parsed_output
        const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
        if (!text) throw new AiProviderError('bad_response', 'Claude returned no answer')
        return text
      } catch (e) {
        throw anthropicError(e, signal)
      }
    },
    async diagnose(signal) {
      if (!c.anthropicApiKey) return 'auth'
      try {
        // asks nothing of the model and costs nothing: is the key good, and does it see this model?
        await client().models.retrieve(model, {}, { signal })
        return null
      } catch (e) {
        return anthropicError(e, signal).kind
      }
    },
    async ping(signal) {
      return (await this.diagnose!(signal)) === null
    },
  }
}

const KINDS: AiErrorKind[] = ['unavailable', 'timeout', 'bad_response', 'auth', 'billing', 'rate_limit', 'overloaded', 'too_large', 'refused', 'model']

/** A model that writes more than the app's limits allow is trimmed, not rejected. */
function fit(v: unknown): unknown {
  const cut = (x: unknown, n: number) => (typeof x === 'string' && x.length > n ? x.slice(0, n - 1).trimEnd() + '…' : x)
  if (!v || typeof v !== 'object') return v
  const a = v as { foods?: unknown; uncertainties?: unknown }
  if (!Array.isArray(a.foods)) return v
  return {
    ...a,
    foods: a.foods.slice(0, 12).map((f) => {
      const x = f as Record<string, unknown>
      return { ...x, name: cut(x.name, 120), label: cut(x.label, 120), searchTerms: Array.isArray(x.searchTerms) ? x.searchTerms.slice(0, 5).map((t) => cut(t, 80)) : x.searchTerms, portionDescription: cut(x.portionDescription, 160), notes: cut(x.notes, 300) }
    }),
    uncertainties: Array.isArray(a.uncertainties) ? a.uncertainties.slice(0, 10).map((u) => cut(u, 300)) : a.uncertainties,
  }
}

/**
 * Claude Code on this server, through the bridge beside it (scripts/claude-code-bridge.mjs). The
 * bridge runs Anthropic's own `claude` program, signed in by the person who runs the server; this
 * app never sees that login. Used for that one person only (providerFor).
 */
export function claudeCode(c: AiConfig): VisionProvider {
  const base = c.claudeCodeUrl.replace(/\/+$/, '')
  const headers = { authorization: `Bearer ${c.claudeCodeSecret}`, 'content-type': 'application/json' }
  const fail = (data: unknown, status: number) => {
    const d = data as { error?: string; message?: string } | null
    const kind = KINDS.includes(d?.error as AiErrorKind) ? (d!.error as AiErrorKind) : status === 401 ? 'auth' : 'bad_response'
    // a wrong secret is this server's setting, not the person's Claude login
    return new AiProviderError(kind, status === 401 ? 'The Claude Code bridge did not accept the secret' : (d?.message ?? 'Claude Code could not analyse the photo'))
  }
  return {
    id: 'claude-code',
    model: 'Claude Code',
    thirdParty: true,
    async analyze(img, signal, locale = 'en', task) {
      let res: Response
      try {
        res = await fetch(`${base}/analyze`, { method: 'POST', headers, signal, body: JSON.stringify({ image: img, prompt: task?.prompt ?? promptFor(locale), schema: task?.schema ?? analysisJsonSchema }) })
      } catch {
        if (signal.aborted) throw new AiProviderError('timeout', 'Claude Code did not answer in time')
        throw new AiProviderError('unavailable', 'The Claude Code bridge on this server is not running')
      }
      const data = (await res.json().catch(() => null)) as { output?: unknown } | null
      if (!res.ok || !data || data.output == null) throw fail(data, res.status)
      return task ? data.output : fit(data.output)
    },
    async diagnose(signal) {
      try {
        const res = await fetch(`${base}/health`, { headers, signal })
        if (res.status === 401) return 'auth'
        const d = (await res.json().catch(() => null)) as { ok?: boolean } | null
        return res.ok && d?.ok ? null : 'unavailable'
      } catch {
        return 'unavailable'
      }
    },
    async ping(signal) {
      return (await this.diagnose!(signal)) === null
    },
  }
}

/**
 * The provider for this person: Claude Code when they are the one who signed it in on this
 * server, or one of the accounts that person ticked as their own; otherwise the server's provider.
 */
export function providerFor(c: AiConfig, userId: string): VisionProvider | null {
  if (userId && usesClaudeCode(c, userId)) return claudeCode(c)
  return visionProvider(c)
}

/** Without an owner the list counts for nothing: it is that person's list of their accounts. */
export function usesClaudeCode(c: AiConfig, userId: string): boolean {
  if (!c.claudeCodeUrl || !c.claudeCodeSecret || !c.claudeCodeUserId) return false
  return c.claudeCodeUserId === userId || (c.claudeCodeUserIds ?? []).includes(userId)
}

/** A fixed answer for tests and demos. Says it is a mock in its uncertainties. */
function mock(): VisionProvider {
  return {
    id: 'mock',
    model: 'mock-vision',
    thirdParty: false,
    async analyze(_img, _signal, _locale, task) {
      if (task?.kind === 'text')
        return {
          isFood: true,
          foods: [
            { name: 'rolled oats', label: 'Oats', searchTerms: ['oats rolled'], estimatedGrams: 60, energy: 228, protein: 8, carbohydrate: 40, fat: 4, confidence: 'high' },
            { name: 'dragon fruit smoothie bowl', label: 'Smoothie bowl', searchTerms: [], estimatedGrams: 350, energy: 310, protein: 6, carbohydrate: 58, fat: 5, confidence: 'low' },
          ],
        }
      if (task?.kind === 'label')
        return { isLabel: true, productName: 'Protein bar', brand: 'Mock', per: '100g', servingSize: 45, energyKcal: 380, energyKj: null, fat: 12, saturatedFat: 5, carbohydrate: 32, sugars: 4, fibre: 9, protein: 33, salt: 0.5, sodium: null }
      return {
        isFood: true,
        foods: [
          { name: 'rolled oats', searchTerms: ['oats rolled', 'oatmeal'], estimatedGrams: 60, portionDescription: 'a bowl of oats', confidence: 'high', notes: null },
          { name: 'banana', searchTerms: ['bananas raw'], estimatedGrams: 110, portionDescription: 'one medium banana, sliced', confidence: 'medium', notes: null },
        ],
        uncertainties: ['Mock provider: this answer is canned and does not look at the photo.', 'Milk or water in the oats cannot be seen.'],
      }
    },
    async ping() {
      return true
    },
  }
}

export function visionProvider(c: AiConfig = envAiConfig()): VisionProvider | null {
  switch (c.provider) {
    case 'ollama':
      return ollama(c)
    case 'openai-compatible':
      return openaiCompatible(c)
    case 'anthropic':
      return anthropic(c)
    case 'mock':
      return mock()
    default:
      return null
  }
}
