import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/db'
import { searchMealCatalog } from '@/modules/ai/catalog-search'
import { searchFoods, type Food } from '@/modules/foods/service'

vi.mock('@/modules/foods/service', () => ({ searchFoods: vi.fn() }))

const db = {} as Db
const search = vi.mocked(searchFoods)
const empty = { items: [], hasMore: false }

beforeEach(() => search.mockReset())

describe('catalogue agent bounds', () => {
  it('returns no match or example for a genuinely empty catalogue with bounded searches', async () => {
    search.mockResolvedValue(empty)
    const result = await searchMealCatalog(db, 'user', 'pork red pepper onion garlic ginger bean mushroom', new AbortController().signal)
    expect(result).toEqual({ matches: [], examples: [] })
    expect(search.mock.calls.length).toBeLessThanOrEqual(6)
    expect(search.mock.calls.every(([, userId, options]) => userId === 'user' && options.page === 1 && options.pageSize <= 20)).toBe(true)
  })

  it('aborts an in-flight search promptly and never starts another search afterward', async () => {
    let finish!: (value: { items: Food[]; hasMore: boolean }) => void
    search.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const ctrl = new AbortController()
    const pending = searchMealCatalog(db, 'user', 'pork with pepper', ctrl.signal)
    ctrl.abort()
    // The read itself has not resolved; the caller is nevertheless released.
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    finish(empty)
    await Promise.resolve()
    expect(search).toHaveBeenCalledTimes(1)
  })
})
