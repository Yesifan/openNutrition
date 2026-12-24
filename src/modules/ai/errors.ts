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
