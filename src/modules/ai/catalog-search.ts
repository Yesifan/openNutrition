// Read-only catalogue lookup for the meal-photo agent. Results are suggestions, not automatic
// matches. Examples are deliberately separate: they can teach the model how our catalogue names
// foods, but must never be selected as a match unless a subsequent useful search finds them.
import type { Db } from '@/db'
import { searchFoods, type Food } from '../foods/service'
import { searchKey } from '../foods/text'

const MAX_MATCHES = 8
const MAX_BROAD_QUERIES = 3
const EXAMPLE_POOL = 20
const MAX_EXAMPLES = 3
const NON_FOOD_WORDS = new Set(
  ('a an the and with of in on style dish meal food small large medium piece slice mixed plain '
    + 'raw fresh cooked boiled steamed fried stir grilled roasted baked braised stewed poached sauteed prepared '
    + 'white brown black green yellow golden dark light whole grain long short sliced chopped diced ground '
    + 'dry dried uncooked frozen canned sweet unsweetened lean boneless skinless organic').split(' '),
)
const COOKED = /\b(cooked|boiled|steamed|fried|stir|grilled|roasted|baked|braised|stewed|poached|sauteed|prepared)\b/
const DRY = /\b(raw|dry|dried|uncooked)\b/
const READY = /\b(canned|drained|jarred)\b/
const STAPLES = new Set(['rice', 'pasta', 'spaghetti', 'macaroni', 'noodle', 'quinoa', 'couscous', 'bulgur', 'barley', 'millet', 'lentil', 'chickpea', 'oatmeal', 'porridge'])

const words = (s: string) => searchKey(s).split(/[ .,%+]+/).filter(Boolean)
// Common English plural variants; avoid stem-prefix matches such as "ham" in "champagne".
function singular(s: string) {
  if (s.length > 4 && s.endsWith('ies')) return s.slice(0, -3) + 'y'
  if (s.length > 4 && s.endsWith('oes')) return s.slice(0, -2)
  if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss') && !s.endsWith('us')) return s.slice(0, -1)
  return s
}
function meaningful(q: string) {
  return [...new Set(words(q).filter((w) => w.length > 1 && !NON_FOOD_WORDS.has(w)).map(singular))]
}

// A single typo in a longer word is a useful near match, but matching at edit distance 1 for
// three-letter foods like "ham" or "yam" would be much too permissive.
function similarWord(a: string, b: string): boolean {
  if (a === b) return true
  if (!/^[a-z]{5,}$/.test(a) || !/^[a-z]{5,}$/.test(b) || Math.abs(a.length - b.length) > 1) return false
  if (a.length > b.length) return similarWord(b, a)
  let i = 0
  let j = 0
  let edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++
      j++
    } else {
      if (++edits > 1) return false
      // Adjacent transposition.
      if (a.length === b.length && a[i] === b[j + 1] && a[i + 1] === b[j]) {
        i += 2
        j += 2
      } else {
        j++
        if (a.length === b.length) i++
      }
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1
}

function relatedTerms(terms: string[], text: string, allowTypos: boolean) {
  const ts = words(text).map(singular)
  return terms.filter((term) => ts.some((t) => allowTypos ? similarWord(term, t) : term === t))
}

/** Stop waiting promptly when the analysis is discarded. The DB driver cannot cancel an
 * individual search, so its read may finish later, but no further search is started. */
async function abortable<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let onAbort: () => void
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const result = await Promise.race([start(), cancelled])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', onAbort!)
  }
}

/** One search call: bounded catalogue queries, meaningful matches, and (only if none)
 * a small random sample from a normal catalogue browse page, not ORDER BY random() over
 * the entire catalogue. The user's own contributions obey the same visibility as food search. */
export async function searchMealCatalog(db: Db, userId: string, query: string, signal: AbortSignal): Promise<{ matches: Food[]; examples: Food[] }> {
  const q = query.trim().slice(0, 120)
  const terms = meaningful(q)
  const lookup = (q: string, pageSize: number, mine = false) =>
    abortable(signal, () => searchFoods(db, userId, { q, page: 1, pageSize, sort: 'relevance', complete: false, mine, source: undefined, hasBarcode: undefined }))

  const found = new Map<string, Food>()
  const dryQuery = DRY.test(searchKey(q))
  const cookedQuery = !dryQuery && COOKED.test(searchKey(q))
  const suitable = (food: Food) => {
    if (dryQuery || !cookedQuery) return true
    // Cooked staples have very different weight/energy from dry ones. A dry rice or rice flour
    // is not a useful close match for explicitly cooked rice. Non-staple ingredients may still
    // be useful suggestions (e.g. raw broccoli for stir-fried vegetables).
    const staples = terms.filter((t) => STAPLES.has(t))
    if (!relatedTerms(staples, food.name, false).length) return true
    const name = searchKey(food.name)
    return (COOKED.test(name) || READY.test(name)) && !DRY.test(name)
  }
  const collect = (items: Food[]) => {
    for (const food of items) {
      if (relatedTerms(terms, food.searchText, true).length && suitable(food)) found.set(food.id, food)
    }
  }
  const score = (food: Food) => relatedTerms(terms, food.searchText, true).length
  if (terms.length) {
    // Own foods may use different naming conventions, and otherwise be lost in a large
    // public result set. Both searches enforce exactly the same user visibility.
    collect((await lookup(q, 10, true)).items)
    collect((await lookup(q, 10)).items)
    if (![...found.values()].some((f) => relatedTerms(terms, f.searchText, false).length === terms.length)) {
      // A dish name often doesn't exist. Broaden to its useful ingredients, not its colours
      // or cooking words. The agent can intelligently try other terms on the next turn.
      for (const term of terms.slice(0, MAX_BROAD_QUERIES)) {
        if (term === searchKey(q)) continue
        collect((await lookup(term, MAX_MATCHES)).items)
      }
    }
  }
  const ranked = [...found.values()].sort((a, b) =>
    score(b) - score(a)
    || relatedTerms(terms, b.searchText, false).length - relatedTerms(terms, a.searchText, false).length
    || relatedTerms(terms, b.name, false).length - relatedTerms(terms, a.name, false).length
    || relatedTerms(words(q).map(singular), b.name, false).length - relatedTerms(words(q).map(singular), a.name, false).length
    || Number(b.createdBy === userId) - Number(a.createdBy === userId)
    || Number(cookedQuery && COOKED.test(searchKey(b.name))) - Number(cookedQuery && COOKED.test(searchKey(a.name))),
  )
  if (ranked.length) {
    // Keep representatives for distinct ingredients in a partial query (e.g. both pepper and
    // pork for "stir fried pepper and pork"), instead of crowding out one ingredient entirely.
    const picked = new Map<string, Food>()
    for (const food of ranked.filter((f) => score(f) === terms.length).slice(0, MAX_MATCHES)) picked.set(food.id, food)
    for (const term of terms.slice(0, MAX_BROAD_QUERIES)) {
      const best = ranked.find((f) => relatedTerms([term], f.searchText, true).length)
      if (best && picked.size < MAX_MATCHES) picked.set(best.id, best)
    }
    for (const food of ranked) {
      if (picked.size === MAX_MATCHES) break
      picked.set(food.id, food)
    }
    return { matches: [...picked.values()], examples: [] }
  }

  // The examples only show catalogue wording. A truly empty catalogue returns no examples.
  const pool = [...(await lookup('', EXAMPLE_POOL)).items]
  const examples: Food[] = []
  while (pool.length && examples.length < MAX_EXAMPLES) {
    examples.push(...pool.splice(Math.floor(Math.random() * pool.length), 1))
  }
  return { matches: [], examples }
}
