import { describe, expect, it, vi } from 'vitest'
import { MealCatalogError, runMealAgent } from '@/modules/ai/agent'
import type { Food } from '@/modules/foods/service'

const riceId = 'a0000000-0000-4000-8000-000000000001'
const porkId = 'a0000000-0000-4000-8000-000000000002'
const unknownId = 'a0000000-0000-4000-8000-000000000004'

function food(id: string, name: string, source: Food['source'] = 'usda', over: Partial<Food> = {}): Food {
  return {
    id, name, source, sourceId: id, brand: null, category: null, barcode: null, basisUnit: 'g',
    nutrients: { energy: 130, protein: 3, carbohydrate: 28, fat: 0.3 }, nutrientFlags: {}, density: null,
    servings: [{ id: 'cup', label: '1 cup', quantity: 150, unit: 'g' }], defaultServingId: 'cup',
    packageQuantity: null, packageUnit: null, ingredientsText: null, imageUrl: null, imageLicense: null,
    license: 'CC0', attribution: '', sourceUrl: null, language: 'en', completeness: 1, names: {}, scores: {},
    qualityFlags: [], status: 'active', createdBy: null, reviewNote: null, duplicateOf: null, searchText: name.toLowerCase(),
    importRunId: null, importedAt: new Date(0), sourceUpdatedAt: null, createdAt: new Date(0), updatedAt: new Date(0),
    ...over,
  }
}

const rice = food(riceId, 'Rice, cooked')
const pork = food(porkId, 'Pork, ground, cooked', 'user', {
  createdBy: 'private-owner-id',
  reviewNote: 'private-review-note',
  searchText: 'private-search-vector',
  ingredientsText: 'not-needed-ingredients',
})

function candidate(name: string, foodId: string | null) {
  return { name, label: name, searchTerms: [], estimatedGrams: 120, portionDescription: null, confidence: 'high', notes: null, foodId }
}

function unidentified(name = 'unknown dish', foodId: string | null = null) {
  return { ...candidate(name, foodId), confidence: 'low' }
}

function toolCall(query: string, id = 'call_1') {
  return { id, type: 'function', function: { name: 'searchFoods', arguments: JSON.stringify({ query }) } }
}
function calls(...tool_calls: object[]) {
  return { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls } }] }
}
function done(...foods: object[]) {
  return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ isFood: true, foods, uncertainties: [] }) } }] }
}
function completeWith(...responses: Record<string, unknown>[]) {
  const pending = [...responses]
  return vi.fn(async (_messages: unknown[], _tools: object[], _signal: AbortSignal) => {
    if (!pending.length) throw new Error('Unexpected extra model request')
    return pending.shift()!
  })
}

function searchWith(matches: Food[] = [rice]) {
  return vi.fn(async (_query: string, _signal: AbortSignal) => ({ matches }))
}
function toolMessages(messages: unknown[]) {
  return (messages as { role?: string; tool_call_id?: string; content?: unknown }[]).filter((m) => m.role === 'tool')
}
function hasSelection(result: Awaited<ReturnType<typeof runMealAgent>>, id: string) {
  return [...result.selected.values()].some((f) => f.id === id)
}

describe('meal photo catalog agent', () => {
  it('exposes only searchFoods, and returns the exact catalog row selected in the final answer', async () => {
    const signal = new AbortController().signal
    const complete = completeWith(calls(toolCall('cooked rice')), done(candidate('cooked rice', riceId)))
    const search = searchWith()
    const result = await runMealAgent(complete, search, 'QUJD', 'zh-Hans', signal)

    expect(complete).toHaveBeenCalledTimes(2)
    expect(search).toHaveBeenCalledExactlyOnceWith('cooked rice', signal)
    const [messages, tools, sentSignal] = complete.mock.calls[0]
    expect(sentSignal).toBe(signal)
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({ type: 'function', function: { name: 'searchFoods' } })
    expect(JSON.stringify(messages)).toContain('data:image/jpeg;base64,QUJD')
    expect(JSON.stringify(messages)).toContain('Simplified Chinese')
    expect(result.analysis.foods).toHaveLength(1)
    expect(result.analysis.foods[0]).toMatchObject({ name: 'cooked rice', estimatedGrams: 120 })
    expect(result.analysis.foods[0]).not.toHaveProperty('foodId')
    expect(result.selected.get('cooked rice')).toEqual(rice)
  })

  it('searches again when the dish name has no useful match and supplies actual catalog fields, not invented nutrition', async () => {
    const complete = completeWith(
      calls(toolCall('pepper pork stir fry', 'dish')),
      calls(toolCall('ground pork cooked', 'ingredient'), toolCall('rice cooked', 'staple')),
      done(candidate('ground pork cooked', porkId), candidate('rice cooked', riceId)),
    )
    const search = vi.fn(async (query: string, _signal: AbortSignal) => {
      if (query === 'pepper pork stir fry') return { matches: [] }
      if (query === 'ground pork cooked') return { matches: [pork] }
      return { matches: [rice] }
    })
    const result = await runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal)
    expect(search.mock.calls.map(([query]) => query)).toEqual(['pepper pork stir fry', 'ground pork cooked', 'rice cooked'])
    const messages = toolMessages(complete.mock.calls[2][0])
    expect(messages.map((m) => m.tool_call_id)).toEqual(['dish', 'ingredient', 'staple'])
    const content = JSON.stringify(messages)
    expect(content).toContain(porkId)
    expect(content).toContain('Pork, ground, cooked')
    expect(content).toContain('servings')
    for (const secret of ['private-owner-id', 'private-review-note', 'private-search-vector', 'not-needed-ingredients']) {
      expect(content).not.toContain(secret)
    }
    expect(hasSelection(result, porkId)).toBe(true)
    expect(hasSelection(result, riceId)).toBe(true)
    expect(result.analysis.foods).toHaveLength(2)
  })

  it('replays native reasoning content and tool call IDs unchanged before the next turn', async () => {
    const assistant = {
      role: 'assistant',
      content: null,
      reasoning_content: '  Search the cooked rice first.\nPreserve this content.  ',
      tool_calls: [toolCall('rice', 'call_rice'), toolCall('pork', 'call_pork')],
    }
    const complete = completeWith(
      { choices: [{ finish_reason: 'tool_calls', message: assistant }] },
      done(candidate('rice', riceId)),
    )
    await runMealAgent(complete, searchWith(), 'QUJD', 'en', new AbortController().signal)
    const [messages] = complete.mock.calls[1]
    expect(messages[1]).toEqual(assistant)
    expect(toolMessages(messages).map((m) => m.tool_call_id)).toEqual(['call_rice', 'call_pork'])
  })

  it('reports an unexpected catalog rejection as MealCatalogError without changing abort timeouts', async () => {
    const underlying = new Error('catalog read failed')
    const complete = completeWith(calls(toolCall('rice')), done(candidate('rice', riceId)))
    const search = vi.fn(async () => { throw underlying })
    const run = runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal)
    await expect(run).rejects.toBeInstanceOf(MealCatalogError)
    await expect(run).rejects.toHaveProperty('cause', underlying)
    expect(complete).toHaveBeenCalledTimes(1)

    const abort = new AbortController()
    const cancelled = completeWith(calls(toolCall('rice')), done(candidate('rice', riceId)))
    const cancelledSearch = vi.fn(async () => {
      abort.abort()
      throw underlying
    })
    await expect(runMealAgent(cancelled, cancelledSearch, 'QUJD', 'en', abort.signal)).rejects.toMatchObject({ kind: 'timeout' })
    expect(cancelled).toHaveBeenCalledTimes(1)
  })

  it('returns no example hints and corrects invalid or unreturned IDs without tools', async () => {
    const complete = completeWith(calls(toolCall('unknown dish')), done(
      candidate('unknown dish', unknownId), candidate('invalid format', 'not-a-uuid'),
    ), done(candidate('unknown dish', null), candidate('invalid format', null)))
    const result = await runMealAgent(complete, searchWith([]), 'QUJD', 'en', new AbortController().signal)
    expect(JSON.parse(String(toolMessages(complete.mock.calls[1][0])[0].content))).toEqual({ matches: [] })
    expect(complete.mock.calls[2][1]).toEqual([])
    expect(JSON.stringify(complete.mock.calls[2][0].at(-1))).toContain('foods[0].foodId')
    expect(result.selected.size).toBe(0)
    expect(result.analysis.foods).toHaveLength(2)
  })

  it('asks for a search when the model first skips an identifiable food, then accepts a genuine catalog hit', async () => {
    const complete = completeWith(
      done(candidate('cooked rice', null)),
      calls(toolCall('rice', 'retry-search')),
      done(candidate('cooked rice', riceId)),
    )
    const search = searchWith()
    const result = await runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal)
    expect(complete).toHaveBeenCalledTimes(3)
    expect(search).toHaveBeenCalledTimes(1)
    expect(search.mock.calls[0][0]).toBe('rice')
    expect(hasSelection(result, riceId)).toBe(true)
  })

  it.each([
    candidate('cooked rice', null),
    { ...candidate('cooked rice', null), confidence: 'medium' },
    { ...unidentified('possibly rice'), searchTerms: ['rice'] },
  ])('rejects repeated missing searches for an identifiable food: %j', async (guess) => {
    const complete = vi.fn(async () => done(guess))
    const search = searchWith()
    await expect(runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal)).rejects.toMatchObject({ kind: 'bad_response' })
    expect(complete).toHaveBeenCalledTimes(13)
    expect(search).not.toHaveBeenCalled()
  })

  it('accepts no match after a real search even when it finds zero hits', async () => {
    const complete = completeWith(calls(toolCall('unavailable rice')), done(candidate('unavailable rice', null)))
    const search = searchWith([])
    const result = await runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal)
    expect(complete).toHaveBeenCalledTimes(2)
    expect(search).toHaveBeenCalledTimes(1)
    expect(result.selected.size).toBe(0)
  })

  it('accepts a non-food image or honest low-confidence abstention without searching', async () => {
    const noFood = { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ isFood: false, foods: [], uncertainties: [] }) } }] }
    for (const response of [noFood, done(unidentified())]) {
      const complete = completeWith(response)
      const search = searchWith()
      const result = await runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal)
      expect(result.selected.size).toBe(0)
      expect(search).not.toHaveBeenCalled()
      expect(complete).toHaveBeenCalledTimes(1)
    }
  })

  it.each([
    '{',
    JSON.stringify({ query: '' }),
    JSON.stringify({ query: 123 }),
    JSON.stringify({ query: 'rice', extra: 'not in schema' }),
  ])('does not execute malformed search arguments: %s', async (argumentsText) => {
    const malformed = { id: 'bad', type: 'function', function: { name: 'searchFoods', arguments: argumentsText } }
    const complete = completeWith(calls(malformed), done(unidentified()))
    const search = searchWith()
    const result = await runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal)
    expect(result.selected.size).toBe(0)
    expect(search).not.toHaveBeenCalled()
    expect(JSON.parse(String(toolMessages(complete.mock.calls[1][0])[0].content))).toMatchObject({ error: expect.any(String) })
  })

  it('does not execute an unknown tool name', async () => {
    const unknown = { id: 'bad', type: 'function', function: { name: 'getFood', arguments: JSON.stringify({ query: 'rice' }) } }
    const complete = completeWith(calls(unknown), done(unidentified()))
    const search = searchWith()
    const result = await runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal)
    expect(result.selected.size).toBe(0)
    expect(search).not.toHaveBeenCalled()
    expect(JSON.parse(String(toolMessages(complete.mock.calls[1][0])[0].content))).toMatchObject({ error: expect.any(String) })
  })

  it('rejects malformed final JSON, an invalid completion shape, and contradictory final answers', async () => {
    for (const response of [
      { choices: [{ message: { content: '{' } }] },
      { choices: [] },
      { choices: [{ message: { content: JSON.stringify({ isFood: false, foods: [candidate('rice', null)], uncertainties: [] }) } }] },
      done({ ...candidate('rice', null), estimatedGrams: -1 }),
      done({ ...candidate('rice', null), calories: 100 }),
    ]) {
      const complete = vi.fn(async () => response)
      const search = searchWith()
      await expect(runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal)).rejects.toBeDefined()
      expect(search).not.toHaveBeenCalled()
      expect(complete.mock.calls.length).toBeLessThanOrEqual(4)
    }
  })

  it('allows a correction when the final JSON is malformed', async () => {
    const complete = completeWith(
      calls(toolCall('rice')),
      { choices: [{ message: { content: '{' } }] },
      done(candidate('rice', riceId)),
    )
    const search = searchWith()
    const result = await runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal)
    expect(complete).toHaveBeenCalledTimes(3)
    expect(search).toHaveBeenCalledTimes(1)
    expect(hasSelection(result, riceId)).toBe(true)
  })

  it('does not re-query the same search with whitespace/case differences', async () => {
    const complete = completeWith(
      calls(toolCall('cooked rice', 'first')),
      calls(toolCall('  COOKED  RICE  ', 'again')),
      done(candidate('cooked rice', riceId)),
    )
    const search = searchWith()
    const result = await runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal)
    expect(search).toHaveBeenCalledTimes(1)
    expect(hasSelection(result, riceId)).toBe(true)
  })

  it('keeps transient round reminders out of history and reserves the final no-tool round', async () => {
    const complete = completeWith(calls(toolCall('rice', 'first')), calls(toolCall('pork', 'second')), done(candidate('rice', riceId)))
    await runMealAgent(complete, searchWith(), 'QUJD', 'en', new AbortController().signal, { maxRounds: 3 })
    expect(complete.mock.calls.map(([, tools]) => tools.length)).toEqual([1, 1, 0])
    for (let i = 0; i < 3; i++) {
      const messages = complete.mock.calls[i][0]
      expect(JSON.stringify(messages.at(-1))).toContain(`Current round: ${i + 1}/3`)
      expect(JSON.stringify(messages.slice(0, -1))).not.toContain('Current round:')
      if (i) expect(messages.slice(0, -3)).toEqual(complete.mock.calls[i - 1][0].slice(0, -1))
    }
    expect(JSON.stringify(complete.mock.calls[2][0].at(-1))).toContain('must return the final JSON')
  })

  it('supports more than 18 tool calls, deduplicates concurrent queries, and preserves their IDs', async () => {
    const batch = Array.from({ length: 24 }, (_, i) => toolCall(i < 2 ? 'rice' : 'food ' + i, 'call_' + i))
    let concurrent = 0, peak = 0
    const search = vi.fn(async () => {
      peak = Math.max(peak, ++concurrent)
      await new Promise(resolve => setTimeout(resolve, 1))
      concurrent--
      return { matches: [rice] }
    })
    const complete = completeWith(calls(...batch), done(candidate('rice', riceId)))
    await runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal)
    expect(search).toHaveBeenCalledTimes(23)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(4)
    expect(toolMessages(complete.mock.calls[1][0]).map(m => m.tool_call_id)).toEqual(batch.map(c => c.id))
  })

  it('allows three extra corrections independent of the analysis budget, including ignored final tool restrictions', async () => {
    const complete = completeWith(
      calls(toolCall('rice', 'initial')),
      calls(toolCall('ignored', 'forbidden')),
      { choices: [{ message: { content: '{' } }] },
      done(candidate('rice', unknownId)),
      done(candidate('rice', riceId)),
    )
    const search = searchWith()
    const result = await runMealAgent(complete, search, 'QUJD', 'en', new AbortController().signal, { maxRounds: 2 })
    expect(hasSelection(result, riceId)).toBe(true)
    expect(complete.mock.calls.map(([, tools]) => tools.length)).toEqual([1, 0, 0, 0, 0])
    expect(search).toHaveBeenCalledTimes(1)
    for (const [messages] of complete.mock.calls.slice(2)) {
      expect(JSON.stringify(messages.slice(0, -1))).not.toContain('Final result correction')
      expect(JSON.stringify(messages.slice(0, -1))).not.toContain('forbidden')
    }
    expect(JSON.stringify(complete.mock.calls[4][0].at(-1))).toContain('foods[0].foodId')
  })

  it('includes menu, similar food, and ingredient-combination instructions in the stable prompt', async () => {
    const complete = completeWith(calls(toolCall('ground pork'), toolCall('green pepper', 'pepper')), done(candidate('ground pork', porkId)))
    await runMealAgent(complete, searchWith([pork]), 'QUJD', 'en', new AbortController().signal)
    const base = JSON.stringify(complete.mock.calls[0][0][0])
    expect(base).toContain('menu, order receipt')
    expect(base).toContain('nutritionally reasonable similar')
    expect(base).toContain('cooking oil')
  })

  it('does not call the model when already cancelled', async () => {
    const abort = new AbortController()
    abort.abort()
    const complete = completeWith(done(candidate('rice', null)))
    const search = searchWith()
    await expect(runMealAgent(complete, search, 'QUJD', 'en', abort.signal)).rejects.toMatchObject({ kind: 'timeout' })
    expect(complete).not.toHaveBeenCalled()
    expect(search).not.toHaveBeenCalled()
  })

  it('does not make another model request when cancelled during search', async () => {
    const abort = new AbortController()
    const complete = completeWith(calls(toolCall('rice')), done(candidate('rice', riceId)))
    const search = vi.fn(async (_query: string, signal: AbortSignal) => {
      expect(signal).toBe(abort.signal)
      abort.abort()
      return { matches: [rice] }
    })
    await expect(runMealAgent(complete, search, 'QUJD', 'en', abort.signal)).rejects.toMatchObject({ kind: 'timeout' })
    expect(search).toHaveBeenCalledTimes(1)
    expect(complete).toHaveBeenCalledTimes(1)
  })
})
