import { randomInt } from 'node:crypto'
import { NextResponse } from 'next/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import {
  listWabaPhoneNumbers,
  registerPhoneNumber,
  subscribeWabaToApp,
  verifyPhoneNumber,
} from '@/lib/whatsapp/meta-api'
import {
  exchangeEmbeddedSignupCode,
  primaryMetaAppSecret,
} from '@/lib/whatsapp/embedded-signup'
import {
  isNumericMetaId,
  phoneNumberBelongsToWaba,
} from '@/lib/whatsapp/waba-pairing'
import { encrypt } from '@/lib/whatsapp/encryption'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

// Service-role client: needed to spot a phone_number_id already claimed
// by another tenant (RLS hides other accounts' rows) and to write the
// config row (migration 067 revoked client INSERT/UPDATE).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createAdminClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
  }
  return _adminClient
}

/**
 * POST /api/whatsapp/embedded-signup
 *
 * Completes Meta WhatsApp Embedded Signup for the caller's account.
 * The client only logged in with Facebook in Meta's popup — they never
 * copy a Phone Number ID, WABA ID or token. The browser sends:
 *
 *   { code, waba_id, phone_number_id?, business_id?, event? }
 *
 * Server steps (all-or-nothing before the row is written, except
 * /register which mirrors POST /api/whatsapp/config's retryable save):
 *   1. Exchange `code` for the client's BISU token (app secret stays
 *      server-side; code expires in minutes).
 *   2. Resolve + verify the phone number under the granted WABA —
 *      IDs from the browser are never trusted on their own.
 *   3. Reject if another Scanlyra account already claimed the number
 *      (tenant isolation; webhook routes by phone_number_id).
 *   4. Subscribe this app to the WABA (webhooks) and register the
 *      number for inbound events (skipped for coexistence numbers).
 *   5. Store token (+ generated registration PIN) AES-256-GCM
 *      encrypted against account_id. RLS keeps tenants apart.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')

    const limit = checkRateLimit(
      `whatsapp-admin:${userId}`,
      RATE_LIMITS.whatsappAdmin,
    )
    if (!limit.success) return rateLimitResponse(limit)

    const appId = process.env.META_APP_ID?.trim()
    const appSecret = primaryMetaAppSecret()
    if (!appId || !appSecret) {
      return NextResponse.json(
        {
          error:
            'Embedded Signup is not configured on the server yet (META_APP_ID / META_APP_SECRET).',
          reason: 'not_configured',
        },
        { status: 503 },
      )
    }

    const body = await request.json().catch(() => null)
    const code = typeof body?.code === 'string' ? body.code : ''
    const wabaId = body?.waba_id
    let phoneNumberId = body?.phone_number_id
    const businessId = isNumericMetaId(body?.business_id)
      ? body.business_id
      : null
    const coexistence =
      body?.event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'

    if (!code || !isNumericMetaId(wabaId)) {
      return NextResponse.json(
        { error: 'Missing Embedded Signup code or WhatsApp account.' },
        { status: 400 },
      )
    }
    if (
      phoneNumberId != null &&
      phoneNumberId !== '' &&
      !isNumericMetaId(phoneNumberId)
    ) {
      return NextResponse.json(
        { error: 'Invalid phone number from Embedded Signup.' },
        { status: 400 },
      )
    }

    // 1. Code -> BISU token (immediately; it is short-lived).
    let accessToken: string
    try {
      accessToken = await exchangeEmbeddedSignupCode({
        code,
        appId,
        appSecret,
      })
    } catch (err) {
      console.error('[embedded-signup] code exchange failed:', err)
      return NextResponse.json(
        {
          error:
            'Meta could not complete the connection. Please try Connect again.',
          reason: 'code_exchange_failed',
        },
        { status: 502 },
      )
    }

    // 2. Prove the number lives under the granted WABA. If Meta's
    // session event carried no phone_number_id, accept only an
    // unambiguous single-number WABA.
    let wabaNumbers
    try {
      wabaNumbers = await listWabaPhoneNumbers({
        wabaId,
        accessToken,
      })
    } catch (err) {
      console.error('[embedded-signup] list WABA numbers failed:', err)
      return NextResponse.json(
        { error: 'Could not read the WhatsApp account Meta granted.' },
        { status: 502 },
      )
    }
    if (!phoneNumberId) {
      if (wabaNumbers.length !== 1) {
        return NextResponse.json(
          {
            error:
              'Meta did not say which number to connect. Please run Connect again and pick the number.',
            reason: 'phone_ambiguous',
          },
          { status: 400 },
        )
      }
      phoneNumberId = wabaNumbers[0].id
    }
    if (!phoneNumberBelongsToWaba(wabaNumbers, phoneNumberId)) {
      return NextResponse.json(
        { error: 'That number does not belong to the granted WhatsApp account.' },
        { status: 400 },
      )
    }

    let phoneInfo
    try {
      phoneInfo = await verifyPhoneNumber({ phoneNumberId, accessToken })
    } catch (err) {
      console.error('[embedded-signup] verify number failed:', err)
      return NextResponse.json(
        { error: 'Meta could not verify that WhatsApp number.' },
        { status: 502 },
      )
    }

    // 3. Tenant isolation: one number, one Scanlyra account.
    const { data: claimed, error: claimedError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('account_id')
      .eq('phone_number_id', phoneNumberId)
      .neq('account_id', accountId)
      .maybeSingle()
    if (claimedError) {
      console.error('[embedded-signup] claim check failed:', claimedError)
      return NextResponse.json(
        { error: 'Could not check number ownership. Please retry.' },
        { status: 500 },
      )
    }
    if (claimed) {
      return NextResponse.json(
        {
          error:
            'This WhatsApp number is already connected to another Scanlyra account.',
          reason: 'number_claimed',
        },
        { status: 409 },
      )
    }

    const { data: existing } = await supabase
      .from('whatsapp_config')
      .select('id, registered_at, phone_number_id, verify_token')
      .eq('account_id', accountId)
      .maybeSingle()

    // 4a. Subscribe this app to the WABA so webhooks flow to the one
    // app-level webhook URL. Failure = failed connect (nothing saved).
    let subscribedAppsAt: string | null = null
    try {
      await subscribeWabaToApp({ wabaId, accessToken })
      subscribedAppsAt = new Date().toISOString()
    } catch (err) {
      console.error('[embedded-signup] subscribe WABA failed:', err)
      return NextResponse.json(
        { error: 'Meta would not subscribe webhooks for this account.' },
        { status: 502 },
      )
    }

    // 4b. Register the number for inbound events. Coexistence numbers
    // (WhatsApp Business app) must NOT be registered. Otherwise we
    // set a fresh 6-digit two-step PIN (stored encrypted, like the
    // token) so the client is never asked for one. If the number
    // already has an unknown PIN, Meta rejects and we save the row
    // as disconnected with the error, mirroring the manual flow.
    const sameNumber =
      existing?.phone_number_id === phoneNumberId &&
      existing?.registered_at != null
    let registeredAt: string | null = sameNumber
      ? existing.registered_at
      : null
    let registrationError: string | null = null
    let registrationPin: string | null = null
    if (!coexistence && !sameNumber) {
      registrationPin = String(randomInt(0, 1_000_000)).padStart(6, '0')
      try {
        await registerPhoneNumber({
          phoneNumberId,
          accessToken,
          pin: registrationPin,
        })
        registeredAt = new Date().toISOString()
      } catch (err) {
        registrationError =
          err instanceof Error ? err.message : 'Registration failed'
        console.error('[embedded-signup] /register failed:', err)
      }
    }

    // 5. Persist encrypted, keyed by tenant (account_id).
    const now = new Date().toISOString()
    const baseRow = {
      phone_number_id: phoneNumberId,
      waba_id: wabaId,
      access_token: encrypt(accessToken),
      // Keep any existing per-account verify token; new Embedded
      // Signup rows rely on the app-level WHATSAPP_WEBHOOK_VERIFY_TOKEN.
      verify_token: existing?.verify_token ?? null,
      status: registrationError ? 'disconnected' : 'connected',
      connected_at: registrationError ? null : now,
      registered_at: registrationError ? null : registeredAt,
      subscribed_apps_at: subscribedAppsAt,
      last_registration_error: registrationError,
      connection_method: 'embedded_signup',
      meta_business_id: businessId,
      embedded_signup_at: now,
      registration_pin: registrationPin ? encrypt(registrationPin) : null,
      updated_at: now,
    }

    const write = existing
      ? supabaseAdmin()
          .from('whatsapp_config')
          .update(baseRow)
          .eq('account_id', accountId)
      : supabaseAdmin()
          .from('whatsapp_config')
          .insert({ account_id: accountId, user_id: userId, ...baseRow })
    const { error: writeError } = await write
    if (writeError) {
      console.error('[embedded-signup] save failed:', writeError)
      return NextResponse.json(
        { error: 'Connected with Meta but saving failed. Please retry.' },
        { status: 500 },
      )
    }

    return NextResponse.json({
      success: !registrationError,
      saved: true,
      registered: registeredAt != null,
      coexistence,
      registration_error: registrationError,
      phone_info: phoneInfo,
    })
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error)
    }
    console.error('Error in Embedded Signup POST:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 },
    )
  }
}
