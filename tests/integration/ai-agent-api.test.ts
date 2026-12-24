import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { eq } from 'drizzle-orm'
import { foods } from '@/db/schema'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { call, freshDb, signUp } from '../helpers'
import { POST as analyze } from '@/app/api/v1/ai/analyze/route'
import { GET as status } from '@/app/api/v1/ai/status/route'
import { DELETE as discard, GET as getAnalysis } from '@/app/api/v1/ai/analyses/[id]/route'
import { POST as confirm } from '@/app/api/v1/ai/analyses/[id]/confirm/route'
import { GET as day } from '@/app/api/v1/diary/[date]/route'
import { PATCH as patchMe } from '@/app/api/v1/me/route'
import { getFood, upsertFoods } from '@/modules/foods/service'
import { searchMealCatalog } from '@/modules/ai/catalog-search'
import { visionProvider } from '@/modules/ai/providers'
import type { NormalizedFood } from '@/modules/sources/types'
import { resetConfig } from '@/server/config'
import { resetRateLimits } from '@/server/ratelimit'

vi.mock('@/modules/ai/catalog-search', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/modules/ai/catalog-search')>()
  return { ...original, searchMealCatalog: vi.fn(original.searchMealCatalog) }
})

let h: Awaited<ReturnType<typeof freshDb>>
let alice: Awaited<ReturnType<typeof signUp>>
let bob: Awaited<ReturnType<typeof signUp>>
let jpeg: Buffer
let tofuId: string
let bananaId: string
let uploadDir: string

const food = (o: Partial<NormalizedFood>): NormalizedFood => ({
  source: 'usda', sourceId: '1', name: 'X', brand: null, category: null, barcode: null, barcodeAliases: [], basisUnit: 'g',
  nutrients: {}, nutrientFlags: {}, density: null, servings: [], defaultServingId: null, packageQuantity: null, packageUnit: null,
  ingredientsText: null, imageUrl: null, imageLicense: null, license: 'CC0-1.0', attribution: 'USDA', sourceUrl: null, language: 'en',
  qualityFlags: [], sourceUpdatedAt: null, ...o,
})

const setWait = (ms: string) => {
  vi.stubEnv('AI_INLINE_WAIT_MS', ms)
  resetConfig()
}
const form = (image = jpeg) => {
  const f = new FormData()
  f.append('photo', new File([new Uint8Array(image)], 'meal.jpg', { type: 'image/jpeg' }))
  return f
}

const endpoint = '/api/v1/ai/analyze'
const analysisPath = (id: string) => '/api/v1/ai/analyses/' + id
const submit = (cookie = alice.cookie, image = jpeg) => call(analyze, 'POST', endpoint, { cookie, body: form(image) })
const fetchAnalysis = (id: string, cookie = alice.cookie) =>
  call(getAnalysis, 'GET', analysisPath(id), { cookie, params: { id } })

async function until(id: string, want: string) {
  for (let i = 0; i < 100; i++) {
    const r = await fetchAnalysis(id)
    expect(r.status).toBe(200)
    if (r.json.analysis.status === want) return r.json.analysis
    if (r.json.analysis.status !== 'pending') throw new Error('analysis unexpectedly became ' + r.json.analysis.status)
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('analysis never became ' + want)
}

const choice = (message: object, finishReason: 'tool_calls' | 'stop') =>
  new Response(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finishReason }] }))

const askSearch = (query = 'tofu') => choice({
  content: null,
  tool_calls: [{ id: 'call-tofu', type: 'function', function: { name: 'searchFoods', arguments: JSON.stringify({ query }) } }],
}, 'tool_calls')

const candidate = (name: string, foodId: string | null) => ({
  name, label: name, searchTerms: [], estimatedGrams: 160, portionDescription: 'one plate', confidence: 'medium', notes: null, foodId,
})

const finalAnswer = (foods: ReturnType<typeof candidate>[]) =>
  choice({ content: JSON.stringify({ isFood: true, foods, uncertainties: [] }) }, 'stop')

function mockModel(foods: ReturnType<typeof candidate>[]) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (!init?.body) return new Response(JSON.stringify({ data: [{ id: 'synthetic-vision' }] }))
    const body = JSON.parse(String(init.body))
    const result = body.messages.find((message: { role: string }) => message.role === 'tool')
    if (!result) {
      expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(['searchFoods'])
      expect(JSON.stringify(body.messages)).toContain('data:image/jpeg;base64,')
      return askSearch()
    }
    expect(result.tool_call_id).toBe('call-tofu')
    const payload = JSON.parse(result.content)
    expect(payload.matches.map((match: { id: string }) => match.id)).toContain(tofuId)
    expect(payload.matches.map((match: { id: string }) => match.id)).not.toContain(bananaId)
    return finalAnswer(foods)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeAll(async () => {
  h = await freshDb()
  alice = await signUp('alice-agent')
  bob = await signUp('bob-agent')
  const [tofu, banana] = await upsertFoods(h.db, [
    food({ sourceId: 'tofu', name: 'Tofu, prepared', basisUnit: 'serving', nutrients: { energy: 150, protein: 12, fat: 8, carbohydrate: 4 },
      servings: [{ id: 'bowl', label: '1 bowl', quantity: 1, unit: 'serving' }], defaultServingId: 'bowl' }),
    food({ sourceId: 'banana', name: 'Bananas, raw', nutrients: { energy: 97 } }),
  ])
  tofuId = tofu.id
  bananaId = banana.id
  jpeg = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#c4b58e' } }).jpeg().toBuffer()
})
afterAll(() => h.close())
beforeEach(async () => {
  resetRateLimits()
  uploadDir = mkdtempSync(path.join(tmpdir(), 'on-agent-up-'))
  vi.stubEnv('AI_PROVIDER', 'openai-compatible')
  vi.stubEnv('OPENAI_COMPAT_BASE_URL', 'https://provider.example.test/v1')
  vi.stubEnv('OPENAI_COMPAT_MODEL', 'synthetic-vision')
  vi.stubEnv('OPENAI_COMPAT_API_KEY', '')
  vi.stubEnv('UPLOAD_DIR', uploadDir)
  setWait('20000')
  const optedIn = await call(patchMe, 'PATCH', '/api/v1/me', { cookie: alice.cookie, body: { settings: { aiPhotoConsent: true } } })
  expect(optedIn.status).toBe(200)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  resetConfig()
  rmSync(uploadDir, { recursive: true, force: true })
})

describe('meal photo agent API compatibility', () => {
  it('keeps the existing structured single-request provider path for label and text tasks', async () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      expect(body.response_format).toEqual({ type: 'json_object' })
      expect(body).not.toHaveProperty('tools')
      expect(body).not.toHaveProperty('tool_choice')
      expect(body.messages).toHaveLength(1)
      expect(body.messages[0].content[0].text).toContain(JSON.stringify(schema))
      return choice({ content: '{"ok":true}' }, 'stop')
    })
    vi.stubGlobal('fetch', fetchMock)
    const provider = visionProvider()!
    const signal = AbortSignal.timeout(1000)
    expect(await provider.analyze(jpeg.toString('base64'), signal, 'en', { kind: 'label', prompt: 'Read label', schema })).toBe('{"ok":true}')
    expect(await provider.analyze('', signal, 'en', { kind: 'text', prompt: 'Describe a meal', schema })).toBe('{"ok":true}')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const label = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    const text = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
    expect(label.messages[0].content[0].text).toContain('Read label')
    expect(label.messages[0].content[1].type).toBe('image_url')
    expect(text.messages[0].content[0].text).toContain('Describe a meal')
    expect(text.messages[0].content).toHaveLength(1)
  })

  it('retains consent, 201 analysis DTO, match preselection and serving-only confirmation (never diary before confirm)', async () => {
    const fetchMock = mockModel([candidate('tofu', tofuId), candidate('unknown garnish', bananaId), candidate('unknown dressing', crypto.randomUUID()), candidate('unidentified food', null)])
    const s = await call(status, 'GET', '/api/v1/ai/status', { cookie: bob.cookie })
    expect(s.status).toBe(200)
    expect(s.json).toMatchObject({ enabled: true, available: true, provider: 'openai-compatible', model: 'synthetic-vision', thirdParty: true, consentRequired: true })
    fetchMock.mockClear()
    const denied = await submit(bob.cookie)
    expect(denied.status).toBe(412)
    expect(denied.json.error.code).toBe('consent_required')
    expect(fetchMock).not.toHaveBeenCalled()

    const r = await submit()
    expect(r.status).toBe(201)
    expect(Object.keys(r.json)).toEqual(['analysis'])
    const a = r.json.analysis
    expect(a).toMatchObject({ status: 'done', hasPhoto: false, provider: 'openai-compatible', model: 'synthetic-vision', error: null, errorCode: null })
    expect(a).not.toHaveProperty('userId')
    expect(a).not.toHaveProperty('imagePath')
    expect(Object.keys(a.result).sort()).toEqual(['candidates', 'isFood', 'uncertainties'])
    expect(a.result.candidates).toHaveLength(4)
    const [selected, unreturned, nonexistent, abstained] = a.result.candidates
    expect(Object.keys(selected).sort()).toEqual(['confidence', 'estimatedGrams', 'label', 'matches', 'name', 'notes', 'portionDescription', 'searchTerms'])
    expect(selected.estimatedGrams).toBe(160)
    expect(selected.matches).toHaveLength(1)
    expect(Object.keys(selected.matches[0]).sort()).toEqual(['basisUnit', 'brand', 'completeness', 'defaultServingId', 'id', 'name', 'nutrients', 'servings', 'source'])
    expect(selected.matches[0]).toMatchObject({
      id: tofuId, name: 'Tofu, prepared', brand: null, source: 'usda', basisUnit: 'serving',
      nutrients: { energy: 150, protein: 12, fat: 8, carbohydrate: 4 },
      servings: [{ id: 'bowl', label: '1 bowl', quantity: 1, unit: 'serving' }], defaultServingId: 'bowl',
    })
    expect(unreturned.matches).toEqual([])
    expect(nonexistent.matches).toEqual([])
    expect(abstained.matches).toEqual([])
    expect(await fetchAnalysis(a.id, bob.cookie)).toMatchObject({ status: 404 })
    expect((await fetchAnalysis(a.id)).json.analysis.result).toEqual(a.result)
    const date = '2026-11-03'
    expect((await call(day, 'GET', '/api/v1/diary/' + date, { cookie: alice.cookie, params: { date } })).json.totals.food.count).toBe(0)

    // Exactly the payload the existing photo page creates for a serving-only match:
    // matches[0] is preselected, amount starts at 1 (not the estimated 160 g), unit is serving.
    const body = { date, mealSlot: 'lunch', items: [{ foodId: selected.matches[0].id, amount: 1, unit: 'serving' }] }
    const c = await call(confirm, 'POST', analysisPath(a.id) + '/confirm', { cookie: alice.cookie, params: { id: a.id }, body })
    expect(c.status).toBe(201)
    expect(c.json.entries).toHaveLength(1)
    expect(c.json.entries[0]).toMatchObject({ amount: 1, unit: 'serving', sourceKind: 'ai_photo', estimated: true, nutrients: { energy: 150 } })
    expect((await fetchAnalysis(a.id)).json.analysis.status).toBe('confirmed')
    expect((await call(confirm, 'POST', analysisPath(a.id) + '/confirm', { cookie: alice.cookie, params: { id: a.id }, body })).status).toBe(409)
  })

  it.each(['hidden', 'updated'] as const)('revalidates a selected catalog record whose state became %s after lookup', async (change) => {
    const [fixture] = await upsertFoods(h.db, [food({ sourceId: 'buckwheat-race-' + change, name: 'Buckwheat, cooked', nutrients: { energy: 92 } })])
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      const result = body.messages.find((message: { role: string }) => message.role === 'tool')
      if (!result) return askSearch('buckwheat cooked')
      expect(JSON.parse(result.content).matches).toContainEqual(expect.objectContaining({ id: fixture.id, nutrients: expect.objectContaining({ energy: 92 }) }))
      // The agent saw a valid match, but another operation changes the catalog before final selection.
      if (change === 'hidden') await h.db.update(foods).set({ status: 'pending', createdBy: bob.id }).where(eq(foods.id, fixture.id))
      else await h.db.update(foods).set({ nutrients: { energy: 116 } }).where(eq(foods.id, fixture.id))
      return finalAnswer([candidate('buckwheat', fixture.id)])
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const r = await submit()
      expect(r.status).toBe(201)
      expect(r.json.analysis.status).toBe('done')
      const matched = r.json.analysis.result.candidates[0].matches
      if (change === 'hidden') expect(matched).toEqual([])
      else expect(matched).toEqual([expect.objectContaining({ id: fixture.id, nutrients: { energy: 116 } })])
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      await h.db.delete(foods).where(eq(foods.id, fixture.id))
    }
  })

  it('isolates concurrent photo agents and their selected IDs to each user’s visible catalogue', async () => {
    const [first, second] = await upsertFoods(h.db, [
      food({ sourceId: 'private-quinoa-first', name: 'Quinoa, cooked, private Alice', nutrients: { energy: 120 } }),
      food({ sourceId: 'private-quinoa-second', name: 'Quinoa, cooked, private Bob', nutrients: { energy: 180 } }),
    ])
    const alternateJpeg = await sharp({ create: { width: 320, height: 160, channels: 3, background: '#4783a7' } }).jpeg().toBuffer()
    let arrived = 0
    try {
      await h.db.update(foods).set({ status: 'pending', createdBy: alice.id }).where(eq(foods.id, first.id))
      await h.db.update(foods).set({ status: 'pending', createdBy: bob.id }).where(eq(foods.id, second.id))
      expect((await call(patchMe, 'PATCH', '/api/v1/me', { cookie: bob.cookie, body: { settings: { aiPhotoConsent: true } } })).status).toBe(200)

      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        // Distinct synthetic image dimensions identify the original request even when the
        // two independently running agents issue exactly the same catalog query.
        const imageUrl = body.messages[0].content.find((part: { type: string }) => part.type === 'image_url').image_url.url
        const meta = await sharp(Buffer.from(imageUrl.split(',')[1], 'base64')).metadata()
        expect([160, 240]).toContain(meta.height)
        const [own, other] = meta.height === 240 ? [first, second] : [second, first]
        const result = body.messages.find((message: { role: string }) => message.role === 'tool')
        if (!result) return askSearch('quinoa cooked')
        // Both agents must reach final selection before either can finish.
        arrived++
        await vi.waitFor(() => expect(arrived).toBe(2), { timeout: 5000 })
        const ids = JSON.parse(result.content).matches.map((match: { id: string }) => match.id)
        expect(ids).toContain(own.id)
        expect(ids).not.toContain(other.id)
        return finalAnswer([candidate('quinoa', own.id), candidate('unknown accompaniment', other.id)])
      })
      vi.stubGlobal('fetch', fetchMock)
      const [a, b] = await Promise.all([submit(alice.cookie), submit(bob.cookie, alternateJpeg)])
      expect(a.status).toBe(201)
      expect(b.status).toBe(201)
      expect(arrived).toBe(2)
      expect(fetchMock).toHaveBeenCalledTimes(4)
      expect(a.json.analysis.result.candidates[0].matches).toEqual([expect.objectContaining({ id: first.id })])
      expect(b.json.analysis.result.candidates[0].matches).toEqual([expect.objectContaining({ id: second.id })])
      expect(a.json.analysis.result.candidates[1].matches).toEqual([])
      expect(b.json.analysis.result.candidates[1].matches).toEqual([])
      expect((await fetchAnalysis(a.json.analysis.id, bob.cookie)).status).toBe(404)
      expect((await fetchAnalysis(b.json.analysis.id, alice.cookie)).status).toBe(404)
    } finally {
      await call(patchMe, 'PATCH', '/api/v1/me', { cookie: bob.cookie, body: { settings: { aiPhotoConsent: false } } })
      await h.db.delete(foods).where(eq(foods.id, first.id))
      await h.db.delete(foods).where(eq(foods.id, second.id))
    }
  })

  it('answers 202 if catalogue lookup is still running, and the same analysis completes on the existing poll route', async () => {
    setWait('10')
    const realTofu = await getFood(h.db, alice.id, tofuId)
    let release!: () => void
    const hold = new Promise<void>((resolve) => { release = resolve })
    const lookup = vi.mocked(searchMealCatalog)
    lookup.mockImplementationOnce(async () => {
      await hold
      return { matches: [realTofu], examples: [] }
    })
    mockModel([candidate('tofu', tofuId)])
    try {
      const r = await submit()
      expect(r.status).toBe(202)
      const a = r.json.analysis
      expect(a.status).toBe('pending')
      expect((await fetchAnalysis(a.id)).json.analysis.status).toBe('pending')
      release()
      const done = await until(a.id, 'done')
      expect(done.result.candidates[0].matches[0].id).toBe(tofuId)
    } finally {
      release()
    }
  })

  it('cancels after HTTP 202 while the search tool is executing and never resumes the model or resurrects the analysis', async () => {
    setWait('10')
    let started!: (signal: AbortSignal) => void
    const active = new Promise<AbortSignal>((resolve) => { started = resolve })
    let settled!: () => void
    const finished = new Promise<void>((resolve) => { settled = resolve })
    vi.mocked(searchMealCatalog).mockImplementationOnce(async (_db, _userId, _query, signal) => {
      started(signal)
      try {
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason)
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      } finally {
        settled()
      }
      return { matches: [], examples: [] }
    })
    const fetchMock = mockModel([candidate('tofu', tofuId)])
    const r = await submit()
    expect(r.status).toBe(202)
    const id = r.json.analysis.id
    const signal = await active
    expect(signal.aborted).toBe(false)
    const d = await call(discard, 'DELETE', analysisPath(id), { cookie: alice.cookie, params: { id } })
    expect(d.status).toBe(200)
    expect(d.json).toEqual({ ok: true })
    expect(signal.aborted).toBe(true)
    await finished
    // Give the background job a chance to finish its conditional update.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((await fetchAnalysis(id)).json.analysis.status).toBe('discarded')
  })
})
