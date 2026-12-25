// Server configuration from environment variables. Every variable is documented in .env.example.
import { z } from 'zod'

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())))

const schema = z.object({
  APP_URL: z.string().default('http://localhost:3000'),
  /** WebAuthn relying party for passkeys; defaults to the host in APP_URL. Set it to the shared
   * parent domain to use the same passkeys as openGym on a sibling subdomain. */
  RP_ID: z.string().optional(),
  SESSION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  REGISTRATION_OPEN: bool(true),
  /** false = no sign-in at all: whoever can reach the server is its one user. Only for a server
   * that nothing but you can reach (home network, VPN). */
  LOGIN_REQUIRED: bool(true),
  COOKIE_SECURE: z.enum(['auto', 'true', 'false']).default('auto'),
  TRUST_PROXY: bool(false),

  /** Shown on /privacy: who runs this server and how to reach them. */
  PRIVACY_OPERATOR: z.string().optional(),
  PRIVACY_CONTACT: z.string().optional(),
  /** e.g. "30 days"; how long the operator keeps backups after an account is deleted */
  PRIVACY_BACKUP_RETENTION: z.string().optional(),

  /** openGym server to suggest when linking body weight; otherwise guessed from APP_URL (gym.<domain>). */
  OPENGYM_URL: z.string().optional(),
  /** Browser origins allowed to call the integration routes (summary, pairing redeem), comma
   * separated, e.g. the openGym web app. Defaults to the origin of OPENGYM_URL. Never "*". */
  INTEGRATION_ORIGINS: z.string().optional(),

  OFF_ENABLED: bool(true),
  OFF_BASE_URL: z.string().default('https://world.openfoodfacts.org'),
  OFF_USER_AGENT: z.string().default('openNutrition/0.1 (self-hosted; https://github.com/DuarteSantos8/openNutrition)'),
  OFF_TIMEOUT_MS: z.coerce.number().int().min(500).default(6000),

  USDA_ENABLED: bool(false),
  USDA_API_KEY: z.string().optional(),
  USDA_BASE_URL: z.string().default('https://api.nal.usda.gov/fdc/v1'),

  DSLD_ENABLED: bool(true),
  DSLD_BASE_URL: z.string().default('https://api.ods.od.nih.gov/dsld/v9'),

  /** Optional commercial barcode provider slot (see src/modules/sources/commercial.ts). */
  COMMERCIAL_BARCODE_PROVIDER: z.string().optional(),
  COMMERCIAL_BARCODE_API_KEY: z.string().optional(),

  AI_PROVIDER: z.enum(['none', 'ollama', 'openai-compatible', 'anthropic', 'mock']).default('none'),
  /** Claude through Anthropic's API: a key from console.anthropic.com (not a Claude.ai login) */
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().optional(),
  /** Claude Code on this server (scripts/claude-code-bridge.mjs): its address and shared secret.
   * Whose photos go there is chosen in the app, by the admin, for their own account only. */
  CLAUDE_CODE_BRIDGE_URL: z.string().optional(),
  CLAUDE_CODE_BRIDGE_SECRET: z.string().optional(),
  OLLAMA_BASE_URL: z.string().default('http://localhost:11434'),
  OLLAMA_MODEL: z.string().default('gemma3:4b'),
  OPENAI_COMPAT_BASE_URL: z.string().optional(),
  OPENAI_COMPAT_API_KEY: z.string().optional(),
  OPENAI_COMPAT_MODEL: z.string().optional(),
  AI_AGENT_MAX_ROUNDS: z.coerce.number().int().min(2).default(10),
  AI_AGENT_DEBUG: bool(false),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).default(120000),
  /** how long the upload waits for the answer before the page switches to polling */
  AI_INLINE_WAIT_MS: z.coerce.number().int().min(0).default(20000),
  AI_IS_THIRD_PARTY: bool(false),

  UPLOAD_DIR: z.string().default('./uploads'),
  MAX_UPLOAD_MB: z.coerce.number().min(1).max(50).default(10),
})

export type Config = z.infer<typeof schema>

let cached: Config | null = null
export function config(): Config {
  if (!cached) cached = schema.parse(process.env)
  return cached
}
/** Tests change env between cases. */
export function resetConfig() {
  cached = null
}

/** Sign-in is on unless the operator turned it off for a private single-user server. */
export const loginRequired = () => config().LOGIN_REQUIRED

export function cookieSecure(): boolean {
  const c = config()
  if (c.COOKIE_SECURE === 'true') return true
  if (c.COOKIE_SECURE === 'false') return false
  return c.APP_URL.startsWith('https://')
}
