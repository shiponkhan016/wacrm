/**
 * WhatsApp Embedded Signup (Meta) — shared parsing + server exchange.
 *
 * Flow (client never sees IDs/tokens to copy):
 *   1. Browser loads the Facebook JS SDK and calls FB.login with the
 *      Facebook Login for Business `config_id` (WhatsApp Embedded
 *      Signup variation). The client only logs in with Facebook and
 *      picks/creates their business, WABA and number in Meta's popup.
 *   2. Meta returns two things to the page:
 *        - a short-lived authorization `code` via the FB.login callback
 *        - a `WA_EMBEDDED_SIGNUP` postMessage with the chosen asset IDs
 *   3. The page posts { code, waba_id, phone_number_id } to our server,
 *      which exchanges the code for a Business Integration System User
 *      (BISU) token, subscribes this app to the WABA, registers the
 *      number, and stores everything encrypted against the client's
 *      Scanlyra account (tenant). See
 *      src/app/api/whatsapp/embedded-signup/route.ts.
 *
 * Session-info versions: v3 sends `waba_id`; v5 sends
 * `messaging_account_ids` (same IDs). We accept both so a config
 * upgrade on Meta's side does not break onboarding.
 */

import { metaApiBase } from './meta-version'

export interface EmbeddedSignupSession {
  wabaId: string
  phoneNumberId: string | null
  businessId: string | null
  /** FINISH | FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING | ... */
  event: string
}

export type EmbeddedSignupMessage =
  | { kind: 'finish'; session: EmbeddedSignupSession }
  | { kind: 'cancel'; step: string | null }
  | { kind: 'error'; errorCode: string | null; sessionId: string | null }
  | { kind: 'ignore' }

const META_ID_RE = /^\d+$/

function asMetaId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value)
  return typeof value === 'string' && META_ID_RE.test(value) ? value : null
}

/** Origins Meta posts WA_EMBEDDED_SIGNUP messages from. */
export function isMetaMessageOrigin(origin: string): boolean {
  try {
    const { protocol, hostname } = new URL(origin)
    return (
      protocol === 'https:' &&
      (hostname === 'facebook.com' || hostname.endsWith('.facebook.com'))
    )
  } catch {
    return false
  }
}

/**
 * Parse one `message` event payload from Meta's popup. Returns
 * `{ kind: 'ignore' }` for anything that is not a WA_EMBEDDED_SIGNUP
 * event, so the listener can stay mounted safely.
 */
export function parseEmbeddedSignupMessage(raw: unknown): EmbeddedSignupMessage {
  let payload: unknown = raw
  if (typeof raw === 'string') {
    try {
      payload = JSON.parse(raw)
    } catch {
      return { kind: 'ignore' }
    }
  }
  if (!payload || typeof payload !== 'object') return { kind: 'ignore' }
  const p = payload as Record<string, unknown>
  if (p.type !== 'WA_EMBEDDED_SIGNUP') return { kind: 'ignore' }

  const event = typeof p.event === 'string' ? p.event : ''
  const data =
    p.data && typeof p.data === 'object'
      ? (p.data as Record<string, unknown>)
      : {}

  if (event === 'CANCEL') {
    return {
      kind: 'cancel',
      step: typeof data.current_step === 'string' ? data.current_step : null,
    }
  }
  if (event === 'ERROR') {
    return {
      kind: 'error',
      errorCode:
        data.error_code != null ? String(data.error_code) : null,
      sessionId:
        typeof data.session_id === 'string' ? data.session_id : null,
    }
  }
  if (event.startsWith('FINISH')) {
    // v3: waba_id. v5: messaging_account_ids (array, same IDs).
    let wabaId = asMetaId(data.waba_id)
    if (!wabaId && Array.isArray(data.messaging_account_ids)) {
      for (const candidate of data.messaging_account_ids) {
        wabaId = asMetaId(candidate)
        if (wabaId) break
      }
    }
    if (!wabaId) return { kind: 'ignore' }
    return {
      kind: 'finish',
      session: {
        wabaId,
        phoneNumberId: asMetaId(data.phone_number_id),
        businessId: asMetaId(data.business_id),
        event,
      },
    }
  }
  return { kind: 'ignore' }
}

/** Options object for FB.login — kept here so it is unit-testable. */
export function embeddedSignupLoginOptions(configId: string) {
  return {
    config_id: configId,
    response_type: 'code',
    override_default_response_type: true,
    extras: {
      setup: {},
      // v3 session info (waba_id + phone_number_id postMessage).
      // The parser also accepts the v5 shape if Meta upgrades us.
      sessionInfoVersion: '3',
    },
  }
}

export interface ExchangeCodeArgs {
  code: string
  appId: string
  appSecret: string
  /** Injectable for tests. */
  fetchFn?: typeof fetch
}

/**
 * Exchange the short-lived Embedded Signup code for the client's
 * Business Integration System User access token. Server-side only —
 * the app secret must never reach the browser. The code expires in
 * minutes, so call this immediately on receipt.
 */
export async function exchangeEmbeddedSignupCode(
  args: ExchangeCodeArgs,
): Promise<string> {
  const fetchFn = args.fetchFn ?? fetch
  const url = new URL(`${metaApiBase()}/oauth/access_token`)
  url.searchParams.set('client_id', args.appId)
  url.searchParams.set('client_secret', args.appSecret)
  url.searchParams.set('code', args.code)

  const response = await fetchFn(url.toString(), { method: 'GET' })
  const body = (await response.json().catch(() => null)) as {
    access_token?: string
    error?: { message?: string; code?: number; fbtrace_id?: string }
  } | null

  if (!response.ok || !body?.access_token) {
    const detail = body?.error?.message ?? `Meta API error: ${response.status}`
    const err = new Error(`Embedded Signup code exchange failed: ${detail}`)
    ;(err as Error & { metaCode?: number | null }).metaCode =
      body?.error?.code ?? null
    throw err
  }
  return body.access_token
}

/**
 * The single Meta app secret to use for code exchange. META_APP_SECRET
 * may hold a comma-separated list for multi-app webhook verification
 * (docs/multi-waba.md); Embedded Signup is bound to ONE app
 * (META_APP_ID), whose secret must be listed first.
 */
export function primaryMetaAppSecret(
  raw: string | undefined = process.env.META_APP_SECRET,
): string | null {
  if (!raw) return null
  const first = raw.split(',')[0]?.trim()
  return first ? first : null
}
