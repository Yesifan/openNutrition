// Meal-photo analysis workflow:
//   photo -> provider -> strict schema -> catalogue matches -> editable confirmation -> diary.
// Nothing reaches the diary without the user confirming. Quantities are estimates and every
// entry created from a photo is flagged as estimated. Nutrients come from the catalogue.

import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { and, eq, isNotNull, lt } from 'drizzle-orm'
import { z } from 'zod'
import type { Db } from '@/db'
import { aiAnalyses } from '@/db/schema'
import { config } from '@/server/config'
import { HttpError, notFound } from '@/server/http'
import type { User } from '@/server/session'
import { addEntry, entryDto } from '../diary/service'
import { foodDto, getFood, searchFoods, type Food } from '../foods/service'
import { processMealPhoto } from './image'
import { MealCatalogError, withAbort } from './agent'
import { AI_ERROR_STATUS, AiProviderError, providerFor } from './providers'
import { loadAiConfig } from './settings'
import { parseAnalysis, type AiAnalysis, type AiCandidate } from './schema'

export type Analysis = typeof aiAnalyses.$inferSelect

export interface CandidateWithMatches extends AiCandidate {
  matches: ReturnType<typeof matchDto>[]
}

function matchDto(f: ReturnType<typeof foodDto>) {
  return {
    id: f.id,
    name: f.name,
    brand: f.brand,
    source: f.source,
    basisUnit: f.basisUnit,
    nutrients: f.nutrients,
    servings: f.servings,
    defaultServingId: f.defaultServingId,
    completeness: f.completeness,
  }
}

function photoDir(userId: string) {
  return path.join(config().UPLOAD_DIR, 'meal-photos', userId)
}

let pingCache: { at: number; ok: boolean; key: string } | null = null

export async function aiStatus(db: Db, user: User) {
  const p = providerFor((await loadAiConfig(db)).cfg, user.id)
  if (!p) return { enabled: false, available: false, provider: 'none', model: null, thirdParty: false, consentRequired: false, canConfigure: user.role === 'admin' }
  const key = p.id + p.model
  if (!pingCache || pingCache.key !== key || Date.now() - pingCache.at > 30_000) pingCache = { at: Date.now(), ok: await p.ping(AbortSignal.timeout(2500)), key }
  return {
    enabled: true,
    available: pingCache.ok,
    provider: p.id,
    model: p.model,
    thirdParty: p.thirdParty,
    consentRequired: p.thirdParty && !user.settings.aiPhotoConsent,
    canConfigure: user.role === 'admin',
    photoRetentionDays: user.settings.photoRetentionDays,
  }
}

const FILLER = new Set(['and', 'with', 'the', 'raw', 'fresh', 'cooked', 'food', 'dish', 'small', 'large', 'piece', 'slice', 'plain', 'mixed'])
/** Word stems of a food name, so "carrots" still finds "Carrots, raw" and "Karotten" stays apart. */
function stems(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 3 && !FILLER.has(w))
    .map((w) => w.slice(0, Math.max(4, w.length - 2)))
}

/** Words that describe a food but never name one: sharing only these ("white") is no match. */
const MODIFIERS = new Set(
  'white brown black green yellow golden dark light whole grain long short cooked boiled steamed fried stir grilled roasted baked braised stewed poached sauteed sliced chopped diced ground dried dry uncooked frozen canned sweet unsweetened lean boneless skinless organic'
    .split(' ')
    .flatMap(stems),
)
const COOKED = /\b(cooked|boiled|steamed|fried|stir|grilled|roasted|baked|braised|stewed|poached|sauteed|prepared)\b/
const DRY = /\b(raw|dry|dried|uncooked)\b/
/** Ready to eat without cooking: a canned staple is soaked, not dry. */
const READY = /\b(canned|drained|jarred)\b/
/** Foods eaten cooked whose dry form weighs about a third as much: dry rice for cooked rice triples the calories. */
const STAPLES = new Set(['rice', 'pasta', 'spaghetti', 'macaroni', 'noodle', 'noodles', 'quinoa', 'couscous', 'bulgur', 'barley', 'millet', 'lentil', 'lentils', 'chickpea', 'chickpeas', 'oatmeal', 'porridge'])

const plainWords = (s: string) =>
  s
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^a-z]+/)
    .filter(Boolean)

/**
 * Find catalogue candidates for one AI guess: the name first, then its search terms. A result
 * must share a real word with what the model saw; the fuzzy search alone would otherwise offer
 * tomato purée for "pizza" when the catalogue has no pizza. A colour or a cooking word is not
 * enough ("white" would offer white grapefruit juice for white rice). A staple on a plate is
 * cooked, so its dry entry and its flour are left out unless the model says it is dry; for
 * other foods the entry in the same state (cooked or raw) as the guess comes first.
 */
export async function matchCandidate(db: Db, userId: string, c: Pick<AiCandidate, 'name' | 'searchTerms'> & { label?: string | null }): Promise<Food[]> {
  const guess = [c.name, ...c.searchTerms]
  const all = [...new Set(guess.flatMap(stems))]
  const heads = all.filter((st) => !MODIFIERS.has(st))
  const want = heads.length ? heads : all
  // the name decides the state and the staple: search terms are other names, and "raw white rice"
  // or "oatmeal" among them must not make cooked rice dry or rolled oats porridge
  const named = plainWords(c.name)
  const saysDry = DRY.test(named.join(' '))
  const saysCooked = !saysDry && COOKED.test(named.join(' '))
  const staple = !saysDry && named.some((w) => STAPLES.has(w))
  const related = (f: Food) => {
    const words = plainWords(f.name + ' ' + (f.brand ?? ''))
    if (!want.some((st) => words.some((w) => w.startsWith(st)))) return false
    // a staple needs a cooked or canned entry: "white rice, long grain, unenriched" is dry without saying so
    return !staple || COOKED.test(words.join(' ')) || READY.test(words.join(' '))
  }
  // your own foods first (#69): the 2% tvorog you saved beats a catalogue entry with a similar
  // name. They are often named in your own language, so the everyday name (label) is searched too,
  // and its best hit counts without the English head-word check.
  const own = new Map<string, Food>()
  const label = c.label?.trim()
  for (const q of [...new Set([label, ...guess].filter((x): x is string => !!x))].slice(0, 4)) {
    const r = await searchFoods(db, userId, { q, page: 1, pageSize: 6, sort: 'relevance', complete: false, mine: true, source: undefined, hasBarcode: undefined })
    const hits = q === label && label !== c.name ? r.items.slice(0, 1) : r.items.filter(related)
    for (const f of hits) own.set(f.id, f)
    if (own.size) break
  }
  const seen = new Map<string, Food>()
  for (const q of guess.slice(0, 4)) {
    const r = await searchFoods(db, userId, { q, page: 1, pageSize: 6, sort: 'relevance', complete: false, mine: false, source: undefined, hasBarcode: undefined })
    for (const f of r.items) if (!seen.has(f.id) && related(f)) seen.set(f.id, f)
    if (seen.size >= 5) break
  }
  // 0: same state as the guess, 1: unknown, 2: the opposite state. The sort keeps search order within a rank.
  const rank = (f: Food) => {
    const name = plainWords(f.name).join(' ')
    const cooked = COOKED.test(name)
    const raw = DRY.test(name)
    if (saysCooked) return cooked ? 0 : raw ? 2 : 1
    if (saysDry) return raw ? 0 : cooked ? 2 : 1
    return 1
  }
  return [...own.values(), ...[...seen.values()].filter((f) => !own.has(f.id)).sort((a, b) => rank(a) - rank(b))].slice(0, 5)
}

export async function purgeExpiredPhotos(db: Db) {
  const expired = await db
    .select({ id: aiAnalyses.id, imagePath: aiAnalyses.imagePath })
    .from(aiAnalyses)
    .where(and(isNotNull(aiAnalyses.imagePath), lt(aiAnalyses.imageExpiresAt, new Date())))
  for (const e of expired) {
    if (e.imagePath) await rm(e.imagePath, { force: true })
    await db.update(aiAnalyses).set({ imagePath: null, imageExpiresAt: null }).where(eq(aiAnalyses.id, e.id))
  }
  return expired.length
}

/** Local models on a small CPU are slow; give them at least this long. */
const LOCAL_MIN_TIMEOUT_MS = 600_000

/** Analyses still waiting for the provider, so discarding one also stops the model. */
const running = new Map<string, AbortController>()

export function timeoutFor(providerId: string) {
  return providerId === 'ollama' ? Math.max(config().AI_TIMEOUT_MS, LOCAL_MIN_TIMEOUT_MS) : config().AI_TIMEOUT_MS
}

/** Models (small local ones especially) sometimes repeat an item; keep the first of each. */
function dedupe(foods: AiCandidate[]): AiCandidate[] {
  const seen = new Set<string>()
  return foods.filter((f) => {
    const k = f.name.toLowerCase().replace(/\s+/g, ' ').trim()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/**
 * Start an analysis. It runs as a job: when the provider answers within a few seconds the
 * finished analysis comes back directly; a slow (local) model answers later and the client
 * polls `GET /api/v1/ai/analyses/{id}`, which shows status "pending" until then.
 */
export async function analyzeMealPhoto(db: Db, user: User, file: Buffer, opts: { wait?: number; onLate?: (a: Analysis) => void } = {}) {
  // Context belongs to this analysis alone. Neither the provider nor the tool has a global
  // database/user context, and other analyze() callers still get their original behavior.
  const id = crypto.randomUUID()
  let agentSelection: Map<string, Food> | undefined
  const provider = providerFor((await loadAiConfig(db)).cfg, user.id, {
    searchFoods: async (query) => {
      // The agent owns cancellation; the DB driver cannot interrupt an individual read.
      const result = await searchFoods(db, user.id, {
        q: query, page: 1, pageSize: 8, sort: 'relevance', complete: false, mine: false, source: undefined, hasBarcode: undefined,
      }, user.locale)
      return { matches: result.items }
    },
    options: {
      maxRounds: config().AI_AGENT_MAX_ROUNDS,
      debug: config().AI_AGENT_DEBUG ? (event) => console.debug('meal agent:', { analysisId: id, ...event }) : undefined,
    },
    onSelected: (result) => { agentSelection = result },
  })
  if (!provider) throw new HttpError(503, 'ai_disabled', 'Photo analysis is not set up on this server. Add the foods manually.')
  if (provider.thirdParty && !user.settings.aiPhotoConsent)
    throw new HttpError(412, 'consent_required', 'This server sends photos to an external AI provider. Confirm in Settings before using photo analysis.')
  await purgeExpiredPhotos(db).catch(() => {})

  const jpeg = await processMealPhoto(file, config().MAX_UPLOAD_MB * 1048576)
  const cancel = new AbortController()
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(timeoutFor(provider.id))])
  const retention = user.settings.photoRetentionDays
  let imagePath: string | null = null
  if (retention > 0) {
    await mkdir(photoDir(user.id), { recursive: true })
    imagePath = path.join(photoDir(user.id), `${id}.jpg`)
    await writeFile(imagePath, jpeg, { mode: 0o600 })
  }
  const [pending] = await db
    .insert(aiAnalyses)
    .values({ id, userId: user.id, provider: provider.id, model: provider.model, status: 'pending', imagePath, imageExpiresAt: imagePath ? new Date(Date.now() + retention * 86_400_000) : null })
    .returning()

  running.set(id, cancel)
  const job = (async () => {
    let parsed: AiAnalysis
    let selected: Map<string, Food> | undefined
    const matchFailure = async (e: unknown) => {
      // The catalogue failed us, not the model: still a finished, failed analysis, not a stuck one.
      const [row] = await db.update(aiAnalyses).set({ status: 'failed', error: 'Could not look up the foods' }).where(and(eq(aiAnalyses.id, id), eq(aiAnalyses.status, 'pending'))).returning()
      console.error('photo matching:', (e as Error).message)
      return { row, error: new HttpError(500, 'internal', 'Something went wrong', { analysisId: id }) }
    }
    try {
      parsed = parseAnalysis(await provider.analyze(jpeg.toString('base64'), signal, user.locale))
      if (agentSelection) {
        selected = new Map()
        // Recheck visibility and current metadata before building the existing match DTO.
        // A selected catalog record may have been removed or moderated during the model turn.
        for (const [name, food] of agentSelection) {
          try {
            selected.set(name, await withAbort(() => getFood(db, user.id, food.id), signal))
          } catch (e) {
            if (e instanceof HttpError && e.status === 404) continue
            if (e instanceof AiProviderError) throw e
            throw new MealCatalogError(e)
          }
        }
      }
    } catch (e) {
      if (e instanceof MealCatalogError) return matchFailure(e)
      const message = e instanceof AiProviderError ? e.message : (e as Error).message
      const code = e instanceof AiProviderError ? `ai_${e.kind}` : 'ai_bad_response'
      // the code goes in front of the stored text, so a later poll can still say what happened
      const [row] = await db.update(aiAnalyses).set({ status: 'failed', error: `[${code}] ${message}`.slice(0, 500) }).where(and(eq(aiAnalyses.id, id), eq(aiAnalyses.status, 'pending'))).returning()
      const status = e instanceof AiProviderError ? AI_ERROR_STATUS[e.kind] : 502
      return { row, error: new HttpError(status, code, message + '. You can still add the foods manually.', { analysisId: id }) }
    }
    const candidates: CandidateWithMatches[] = []
    try {
      for (const c of dedupe(parsed.foods)) {
        // The old clients preselect matches[0]. For an agent answer, only its validated catalog
        // selection is offered; an abstention or unknown ID must never trigger a fuzzy guess.
        const chosen = selected?.get(c.name)
        const matches = selected ? (chosen ? [chosen] : []) : await matchCandidate(db, user.id, c)
        candidates.push({ ...c, matches: matches.map(f => matchDto(foodDto(f))) })
      }
    } catch (e) {
      return matchFailure(e)
    }
    const result = { isFood: parsed.isFood, uncertainties: parsed.uncertainties, candidates }
    // a user who discarded it while it was running keeps it discarded
    const [row] = await db.update(aiAnalyses).set({ status: 'done', result }).where(and(eq(aiAnalyses.id, id), eq(aiAnalyses.status, 'pending'))).returning()
    return { row: row ?? pending, error: null }
  })().finally(() => running.delete(id))

  let timer: ReturnType<typeof setTimeout> | undefined
  const settled = await Promise.race([job, new Promise<null>((r) => (timer = setTimeout(() => r(null), opts.wait ?? config().AI_INLINE_WAIT_MS)))])
  clearTimeout(timer)
  if (!settled) {
    // no "done" or "failed" push for an analysis the user cancelled
    job.then((j) => j.row && !cancel.signal.aborted && opts.onLate?.(j.row)).catch(() => {})
    return { analysis: analysisDto(pending), done: false }
  }
  if (settled.error) throw settled.error
  return { analysis: analysisDto(settled.row), done: true }
}

export function analysisDto(a: Analysis) {
  const { userId: _u, imagePath, error, ...rest } = a
  // a failed analysis stores "[ai_auth] text": the code for the app's own words, the text for logs
  const m = /^\[(ai_[a-z_]+)\] (.*)$/s.exec(error ?? '')
  return { ...rest, error: m ? m[2] : error, errorCode: m ? m[1] : null, hasPhoto: !!imagePath }
}

export async function getAnalysis(db: Db, userId: string, id: string): Promise<Analysis> {
  if (!z.uuid().safeParse(id).success) throw notFound('analysis')
  const [a] = await db.select().from(aiAnalyses).where(and(eq(aiAnalyses.id, id), eq(aiAnalyses.userId, userId))).limit(1)
  if (!a) throw notFound('analysis')
  if (a.status === 'pending' && Date.now() - a.createdAt.getTime() > timeoutFor(a.provider) + 60_000) {
    const [row] = await db.update(aiAnalyses).set({ status: 'failed', error: 'The analysis was interrupted. Try the photo again.' }).where(and(eq(aiAnalyses.id, a.id), eq(aiAnalyses.status, 'pending'))).returning()
    return row ?? (await db.select().from(aiAnalyses).where(eq(aiAnalyses.id, a.id)))[0]
  }
  return a
}

export const confirmSchema = z.object({
  date: z.iso.date(),
  mealSlot: z.string().min(1).max(32),
  items: z
    .array(
      z.union([
        z.object({ foodId: z.uuid(), amount: z.number().positive().max(10000), unit: z.string().min(1).max(40) }),
        // a food the catalogue does not have: the user types the nutrients
        z.object({ custom: z.object({ name: z.string().trim().min(1).max(200), nutrients: z.record(z.string(), z.number().min(0).max(100000)) }) }),
      ]),
    )
    .min(1)
    .max(20),
})

/** The user-reviewed result becomes diary entries, flagged as estimated. */
export async function confirmAnalysis(db: Db, user: User, id: string, input: z.infer<typeof confirmSchema>) {
  const a = await getAnalysis(db, user.id, id)
  if (a.status !== 'done') throw new HttpError(409, 'not_confirmable', a.status === 'confirmed' ? 'This analysis was already saved' : 'This analysis cannot be saved')
  const entries = []
  for (const item of input.items) {
    const e =
      'foodId' in item
        ? await addEntry(db, user, { date: input.date, mealSlot: input.mealSlot, foodId: item.foodId, amount: item.amount, unit: item.unit, sourceKind: 'ai_photo', estimated: true, aiAnalysisId: a.id })
        : await addEntry(db, user, { date: input.date, mealSlot: input.mealSlot, custom: item.custom, amount: 1, unit: 'serving', sourceKind: 'ai_photo', estimated: true, aiAnalysisId: a.id })
    entries.push(entryDto(e))
  }
  await db.update(aiAnalyses).set({ status: 'confirmed', confirmedAt: new Date() }).where(eq(aiAnalyses.id, a.id))
  return entries
}

export async function discardAnalysis(db: Db, userId: string, id: string) {
  const a = await getAnalysis(db, userId, id)
  running.get(a.id)?.abort()
  if (a.imagePath) await rm(a.imagePath, { force: true })
  await db.update(aiAnalyses).set({ status: a.status === 'confirmed' ? 'confirmed' : 'discarded', imagePath: null, imageExpiresAt: null }).where(eq(aiAnalyses.id, a.id))
}
