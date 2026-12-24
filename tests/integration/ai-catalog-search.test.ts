import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { freshDb, signUp } from '../helpers'
import { foods } from '@/db/schema'
import { searchMealCatalog } from '@/modules/ai/catalog-search'
import { upsertFoods } from '@/modules/foods/service'
import type { NormalizedFood } from '@/modules/sources/types'

let h: Awaited<ReturnType<typeof freshDb>>
let user: Awaited<ReturnType<typeof signUp>>
let other: Awaited<ReturnType<typeof signUp>>

const food = (sourceId: string, name: string): NormalizedFood => ({
  source: 'usda', sourceId, name, brand: null, category: null, barcode: null, barcodeAliases: [], basisUnit: 'g',
  nutrients: { energy: 150 }, nutrientFlags: {}, density: null, servings: [], defaultServingId: null, packageQuantity: null, packageUnit: null,
  ingredientsText: null, imageUrl: null, imageLicense: null, license: 'CC0-1.0', attribution: 'USDA', sourceUrl: null, language: 'en',
  qualityFlags: [], sourceUpdatedAt: null,
})

beforeAll(async () => {
  h = await freshDb()
  user = await signUp('catalog')
  other = await signUp('otherCatalog')
  const added = await upsertFoods(h.db, [
    food('pork', 'Pork, ground, cooked'),
    food('pepper', 'Peppers, sweet, green, raw'),
    food('chicken', 'Chicken breast, grilled'),
    food('rice', 'Rice, white, cooked'),
    food('rice-raw', 'Rice, white, dry'),
    food('rice-flour', 'Flour, rice, white'),
    food('fried-rice', 'Chinese fried rice'),
    food('grapefruit', 'Grapefruit juice, white'),
    food('broccoli', 'Broccoli, raw'),
    food('own', 'My secret turnip'),
    food('other', 'Other secret turnip'),
  ])
  for (const [sourceId, owner] of [['own', user.id], ['other', other.id]]) {
    const entry = added.find((f) => f.sourceId === sourceId)!
    await h.db.update(foods).set({ status: 'pending', createdBy: owner }).where(eq(foods.id, entry.id))
  }
})
afterAll(() => h.close())

const search = (q: string, userId = user.id) => searchMealCatalog(h.db, userId, q, new AbortController().signal)

describe('meal agent catalogue search', () => {
  it('offers a real catalogue hit first, rather than arbitrary examples', async () => {
    const { matches, examples } = await search('grilled chicken breast')
    expect(matches[0]?.name).toBe('Chicken breast, grilled')
    expect(examples).toEqual([])
  })

  it('broadens a missing dish to its relevant ingredients; cooking words alone are not enough', async () => {
    const { matches, examples } = await search('green pepper stir-fried with ground pork')
    expect(matches.map((f) => f.name)).toContain('Pork, ground, cooked')
    expect(matches.map((f) => f.name)).toContain('Peppers, sweet, green, raw')
    expect(matches.map((f) => f.name)).not.toContain('Chinese fried rice')
    expect(examples).toEqual([])
  })

  it('finds a modest spelling variation instead of learning from an unrelated row', async () => {
    const { matches } = await search('brocoli')
    expect(matches.map((f) => f.name)).toContain('Broccoli, raw')
  })

  it('does not offer dry staples or a shared colour as a cooked rice match', async () => {
    const { matches } = await search('cooked white rice')
    expect(matches.map((f) => f.name)).toContain('Rice, white, cooked')
    expect(matches.map((f) => f.name)).not.toContain('Rice, white, dry')
    expect(matches.map((f) => f.name)).not.toContain('Flour, rice, white')
    expect(matches.map((f) => f.name)).not.toContain('Grapefruit juice, white')
  })

  it('returns separate bounded, unique examples when nothing matches', async () => {
    const { matches, examples } = await search('unknownquuxxyz')
    expect(matches).toEqual([])
    expect(examples.length).toBeGreaterThan(0)
    expect(examples.length).toBeLessThanOrEqual(3)
    expect(new Set(examples.map((f) => f.id)).size).toBe(examples.length)
    expect(examples.every((f) => f.status === 'active' || f.createdBy === user.id)).toBe(true)
  })

  it('respects catalogue visibility for both users and does not return another user’s pending contribution', async () => {
    const mine = await search('secret turnip')
    expect(mine.matches.map((f) => f.name)).toContain('My secret turnip')
    expect(mine.matches.map((f) => f.name)).not.toContain('Other secret turnip')
    const theirs = await search('secret turnip', other.id)
    expect(theirs.matches.map((f) => f.name)).toContain('Other secret turnip')
    expect(theirs.matches.map((f) => f.name)).not.toContain('My secret turnip')
  })

  it('stops immediately for an aborted analysis', async () => {
    const ctl = new AbortController()
    ctl.abort()
    await expect(searchMealCatalog(h.db, user.id, 'pork', ctl.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})
