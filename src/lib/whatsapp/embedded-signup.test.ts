import { describe, expect, it, vi } from 'vitest'
import {
  embeddedSignupLoginOptions,
  exchangeEmbeddedSignupCode,
  isMetaMessageOrigin,
  parseEmbeddedSignupMessage,
  primaryMetaAppSecret,
} from './embedded-signup'

describe('parseEmbeddedSignupMessage', () => {
  it('parses a v3 FINISH event (waba_id)', () => {
    const msg = parseEmbeddedSignupMessage(
      JSON.stringify({
        type: 'WA_EMBEDDED_SIGNUP',
        event: 'FINISH',
        data: {
          phone_number_id: '1500089256524294',
          waba_id: '1568638948646188',
          business_id: '1700954638353275',
        },
      }),
    )
    expect(msg).toEqual({
      kind: 'finish',
      session: {
        wabaId: '1568638948646188',
        phoneNumberId: '1500089256524294',
        businessId: '1700954638353275',
        event: 'FINISH',
      },
    })
  })

  it('parses a v5 FINISH event (messaging_account_ids)', () => {
    const msg = parseEmbeddedSignupMessage({
      type: 'WA_EMBEDDED_SIGNUP',
      event: 'FINISH',
      data: {
        phone_number_id: '123',
        messaging_account_ids: ['456'],
      },
    })
    expect(msg.kind).toBe('finish')
    if (msg.kind === 'finish') {
      expect(msg.session.wabaId).toBe('456')
      expect(msg.session.phoneNumberId).toBe('123')
    }
  })

  it('parses coexistence finish, cancel and error', () => {
    expect(
      parseEmbeddedSignupMessage({
        type: 'WA_EMBEDDED_SIGNUP',
        event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
        data: { waba_id: '9', phone_number_id: '8' },
      }).kind,
    ).toBe('finish')
    expect(
      parseEmbeddedSignupMessage({
        type: 'WA_EMBEDDED_SIGNUP',
        event: 'CANCEL',
        data: { current_step: 'PHONE_NUMBER_SETUP' },
      }),
    ).toEqual({ kind: 'cancel', step: 'PHONE_NUMBER_SETUP' })
    expect(
      parseEmbeddedSignupMessage({
        type: 'WA_EMBEDDED_SIGNUP',
        event: 'ERROR',
        data: { error_code: 123, session_id: 'abc' },
      }),
    ).toEqual({ kind: 'error', errorCode: '123', sessionId: 'abc' })
  })

  it('ignores unrelated or malformed messages', () => {
    expect(parseEmbeddedSignupMessage('not json').kind).toBe('ignore')
    expect(parseEmbeddedSignupMessage({ type: 'OTHER' }).kind).toBe('ignore')
    expect(
      parseEmbeddedSignupMessage({
        type: 'WA_EMBEDDED_SIGNUP',
        event: 'FINISH',
        data: { waba_id: 'not-digits' },
      }).kind,
    ).toBe('ignore')
  })
})

describe('isMetaMessageOrigin', () => {
  it('accepts facebook.com subdomains over https only', () => {
    expect(isMetaMessageOrigin('https://www.facebook.com')).toBe(true)
    expect(isMetaMessageOrigin('https://facebook.com')).toBe(true)
    expect(isMetaMessageOrigin('http://www.facebook.com')).toBe(false)
    expect(isMetaMessageOrigin('https://evilfacebook.com')).toBe(false)
    expect(isMetaMessageOrigin('https://facebook.com.evil.example')).toBe(false)
  })
})

describe('embeddedSignupLoginOptions', () => {
  it('requests a code with session info', () => {
    const opts = embeddedSignupLoginOptions('cfg-1')
    expect(opts.config_id).toBe('cfg-1')
    expect(opts.response_type).toBe('code')
    expect(opts.override_default_response_type).toBe(true)
    expect(opts.extras.sessionInfoVersion).toBe('3')
  })
})

describe('exchangeEmbeddedSignupCode', () => {
  it('exchanges the code server-side and returns the BISU token', async () => {
    const fetchFn = vi.fn(async (url: string) => {
      expect(url).toContain('/oauth/access_token')
      expect(url).toContain('client_id=app-1')
      expect(url).toContain('code=code-1')
      return new Response(JSON.stringify({ access_token: 'bisu-token' }), {
        status: 200,
      })
    })
    await expect(
      exchangeEmbeddedSignupCode({
        code: 'code-1',
        appId: 'app-1',
        appSecret: 'secret',
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    ).resolves.toBe('bisu-token')
  })

  it('throws with Meta detail on failure', async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: { message: 'code expired', code: 100 } }),
          { status: 400 },
        ),
    )
    await expect(
      exchangeEmbeddedSignupCode({
        code: 'old',
        appId: 'app-1',
        appSecret: 'secret',
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/code expired/)
  })
})

describe('primaryMetaAppSecret', () => {
  it('takes the first secret from a comma list', () => {
    expect(primaryMetaAppSecret(' first , second ')).toBe('first')
    expect(primaryMetaAppSecret('')).toBeNull()
    expect(primaryMetaAppSecret(' , ')).toBeNull()
  })
})
