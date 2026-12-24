import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { providerFor, visionProvider, type AiConfig, type MealContext, type VisionProvider, type VisionTask } from '@/modules/ai/providers'
import { parseAnalysis } from '@/modules/ai/schema'
import type { Food } from '@/modules/foods/service'

const cfg: AiConfig = {
  provider: 'openai-compatible', baseUrl: 'https://vision.invalid/v1/', apiKey: 'test-key', model: 'vision-test',
  ollamaBaseUrl: '', ollamaModel: '', anthropicApiKey: '', anthropicModel: '',
  claudeCodeUrl: '', claudeCodeSecret: '', claudeCodeUserId: '', claudeCodeUserIds: [], thirdParty: true,
}

function food(id: string, name: string): Food {
  return {
    id, name, source: 'user', sourceId: id, brand: null, category: null, barcode: null, basisUnit: 'g',
    nutrients: { energy: 130, protein: 3, carbohydrate: 28, fat: 0.3 }, nutrientFlags: {}, density: null,
    servings: [], defaultServingId: null, packageQuantity: null, packageUnit: null, ingredientsText: null,
    imageUrl: null, imageLicense: null, license: 'CC0', attribution: '', sourceUrl: null, language: 'en',
    completeness: 1, names: {}, scores: {}, qualityFlags: [], status: 'active', createdBy: null, reviewNote: null,
    duplicateOf: null, searchText: name.toLowerCase(), importRunId: null, importedAt: new Date(0),
    sourceUpdatedAt: null, createdAt: new Date(0), updatedAt: new Date(0),
  }
}
const rice = food('a0000000-0000-4000-8000-000000000001', 'rice')
const pork = food('a0000000-0000-4000-8000-000000000002', 'pork')
function answer(name: string, id?: string) {
  return {
    isFood: true,
    foods: [{ name, label: name, searchTerms: [], estimatedGrams: 100, portionDescription: null, confidence: 'high', notes: null, ...(id === undefined ? {} : { foodId: id }) }],
    uncertainties: [],
  }
}
function tool(query: string) {
  return {
    choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant', content: null, tool_calls: [{ id: 'call_' + query, type: 'function', function: { name: 'searchFoods', arguments: JSON.stringify({ query }) } }],
    } }],
  }
}
function final(content: string) {
  return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] }
}

type RequestBody = {
  model?: string; response_format?: { type: string }; tool_choice?: string; tools?: object[];
  messages: { role: string; content: unknown; tool_call_id?: string }[];
}
function stubFetch(respond: (body: RequestBody) => object | Promise<object>) {
  const requests: { url: string; body: RequestBody; headers: Headers; signal?: AbortSignal | null }[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as RequestBody
    requests.push({ url: String(input), body, headers: new Headers(init?.headers), signal: init?.signal })
    return new Response(JSON.stringify(await respond(body)), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  return requests
}
function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

afterEach(() => vi.unstubAllGlobals())

describe('request-local meal agent provider context', () => {
  it('retains the original analyze method type and task discriminant', () => {
    expectTypeOf<VisionTask['kind']>().toEqualTypeOf<'label' | 'text'>()
    expectTypeOf<VisionProvider['analyze']>().toEqualTypeOf<(jpegBase64: string, signal: AbortSignal, locale?: string, task?: VisionTask) => Promise<unknown>>()
  })
  it('uses native tools only for contextual meal analysis but returns original JSON without foodId', async () => {
    const signal = new AbortController().signal
    const requests = stubFetch((body) => body.messages.some((m) => m.role === 'tool')
      ? final(JSON.stringify(answer('rice', rice.id))) : tool('rice'))
    const searchFoods = vi.fn(async (_query: string, _signal: AbortSignal) => ({ matches: [rice], examples: [] }))
    const onSelected = vi.fn<(selected: Map<string, Food>) => void>()
    const provider = visionProvider(cfg, { searchFoods, onSelected })!
    const raw = await provider.analyze('QUJD', signal, 'en')
    expect(typeof raw).toBe('string')
    expect(parseAnalysis(raw)).toEqual(answer('rice'))
    expect(searchFoods).toHaveBeenCalledExactlyOnceWith('rice', signal)
    expect(onSelected).toHaveBeenCalledTimes(1)
    expect(onSelected.mock.calls[0][0].get('rice')).toEqual(rice)
    expect(requests).toHaveLength(2)
    expect(requests[0]).toMatchObject({ url: 'https://vision.invalid/v1/chat/completions', signal })
    expect(requests[0].headers.get('authorization')).toBe('Bearer test-key')
    expect(requests[0].body).toMatchObject({ model: 'vision-test', tool_choice: 'auto', tools: [{ type: 'function', function: { name: 'searchFoods' } }] })
    expect(requests[0].body).not.toHaveProperty('response_format')
    expect(JSON.stringify(requests[0].body.messages)).toContain('data:image/jpeg;base64,QUJD')
    const reply = requests[1].body.messages.find((m) => m.role === 'tool')
    expect(reply?.tool_call_id).toBe('call_rice')
    expect(JSON.stringify(reply?.content)).toContain(rice.id)
    expect(provider).not.toHaveProperty('completeMeal')
  })

  it('keeps simultaneous requests isolated with separate catalog and selected callbacks', async () => {
    const requests = stubFetch((body) => {
      const query = JSON.stringify(body.messages[0]).includes('data:image/jpeg;base64,QUJD') ? 'rice' : 'pork'
      const row = query === 'rice' ? rice : pork
      return body.messages.some((m) => m.role === 'tool') ? final(JSON.stringify(answer(query, row.id))) : tool(query)
    })
    const enteredRice = gate(), enteredPork = gate(), releaseRice = gate(), releasePork = gate()
    const searchRice = vi.fn(async (_query: string, _signal: AbortSignal) => {
      enteredRice.release()
      await releaseRice.promise
      return { matches: [rice], examples: [] }
    })
    const searchPork = vi.fn(async (_query: string, _signal: AbortSignal) => {
      enteredPork.release()
      await releasePork.promise
      return { matches: [pork], examples: [] }
    })
    const selectedRice = vi.fn<(selected: Map<string, Food>) => void>()
    const selectedPork = vi.fn<(selected: Map<string, Food>) => void>()
    const signalRice = new AbortController().signal, signalPork = new AbortController().signal
    const a = providerFor(cfg, 'user-a', { searchFoods: searchRice, onSelected: selectedRice })!
    const b = providerFor(cfg, 'user-b', { searchFoods: searchPork, onSelected: selectedPork })!
    const aPromise = a.analyze('QUJD', signalRice)
    const bPromise = b.analyze('REVG', signalPork)
    try {
      await Promise.all([enteredRice.promise, enteredPork.promise])
      releasePork.release()
      expect(parseAnalysis(await bPromise)).toEqual(answer('pork'))
      expect(selectedPork).toHaveBeenCalledTimes(1)
      expect(selectedRice).not.toHaveBeenCalled()
      releaseRice.release()
      expect(parseAnalysis(await aPromise)).toEqual(answer('rice'))
      expect(selectedRice).toHaveBeenCalledTimes(1)
      expect(searchRice).toHaveBeenCalledExactlyOnceWith('rice', signalRice)
      expect(searchPork).toHaveBeenCalledExactlyOnceWith('pork', signalPork)
      expect([...selectedRice.mock.calls[0][0].values()].map((x) => x.id)).toEqual([rice.id])
      expect([...selectedPork.mock.calls[0][0].values()].map((x) => x.id)).toEqual([pork.id])
      expect(requests).toHaveLength(4)
    } finally {
      releaseRice.release()
      releasePork.release()
    }
  })

  it('keeps no-context meal analysis on the legacy JSON request and response', async () => {
    const original = JSON.stringify(answer('rice'))
    const requests = stubFetch(() => final(original))
    const provider = visionProvider(cfg)!
    expect(await provider.analyze('QUJD', new AbortController().signal, 'en')).toBe(original)
    expect(requests).toHaveLength(1)
    expect(requests[0].body).toMatchObject({ response_format: { type: 'json_object' }, model: 'vision-test' })
    expect(requests[0].body).not.toHaveProperty('tools')
    expect(requests[0].body).not.toHaveProperty('tool_choice')
    expect(JSON.stringify(requests[0].body.messages)).toContain('data:image/jpeg;base64,QUJD')
    expect(provider).not.toHaveProperty('completeMeal')
  })

  it.each(['label', 'text'] as const)('keeps explicit %s jobs on the old non-agent path even with context', async (kind) => {
    const original = JSON.stringify({ value: 42 })
    const requests = stubFetch(() => final(original))
    const context: MealContext = {
      searchFoods: vi.fn(async () => ({ matches: [rice], examples: [] })),
      onSelected: vi.fn(),
    }
    const task: VisionTask = { kind, prompt: 'explicit task instructions', schema: { type: 'object', properties: { value: { type: 'number' } } } }
    const provider = visionProvider(cfg, context)!
    expect(await provider.analyze(kind === 'label' ? 'QUJD' : '', new AbortController().signal, 'en', task)).toBe(original)
    expect(requests).toHaveLength(1)
    const body = requests[0].body
    expect(body.response_format).toEqual({ type: 'json_object' })
    expect(body).not.toHaveProperty('tools')
    expect(body).not.toHaveProperty('tool_choice')
    expect(JSON.stringify(body.messages)).toContain(task.prompt)
    const hasImage = JSON.stringify(body.messages).includes('data:image/jpeg;base64,QUJD')
    expect(hasImage).toBe(kind === 'label')
    expect(context.searchFoods).not.toHaveBeenCalled()
    expect(context.onSelected).not.toHaveBeenCalled()
  })
})
