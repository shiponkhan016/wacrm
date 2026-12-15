# Scanlyra WhatsApp CRM — Embedded Signup (client one-click connect)

Goal: a Scanlyra client connects their WhatsApp number by **logging in
with Facebook** and picking their business/number in Meta's popup.
They never see or copy a Phone Number ID, WABA ID, access token,
verify token or PIN. Scanlyra does all setup server-side.

## How it works (implemented)

```
Client (Settings → WhatsApp → "Connect with Facebook")
  └─ FB.login(config_id, response_type=code)         [Meta popup]
       ├─ callback  → short-lived `code`
       └─ postMessage WA_EMBEDDED_SIGNUP → waba_id, phone_number_id
  └─ POST /api/whatsapp/embedded-signup { code, waba_id, phone_number_id }
       1. requireRole('admin') + rate limit          [tenant = account_id]
       2. code → BISU token (META_APP_ID + META_APP_SECRET, server-only)
       3. verify number belongs to granted WABA (browser IDs untrusted)
       4. reject if another account claimed the number (409)
       5. POST /{waba}/subscribed_apps               [webhooks]
       6. POST /{phone}/register with generated PIN  [skip: coexistence]
       7. store token + PIN AES-256-GCM encrypted in whatsapp_config
Webhook: ONE app-level URL for all clients
  GET  /api/whatsapp/webhook  — WHATSAPP_WEBHOOK_VERIFY_TOKEN
  POST /api/whatsapp/webhook  — HMAC (META_APP_SECRET), routed to the
                                tenant by metadata.phone_number_id
```

Tenant isolation already in wacrm and relied on here: one
`whatsapp_config` per `account_id`, `UNIQUE(phone_number_id)`
(migration 013), RLS by account membership (017), client writes
revoked (067), config reads select explicit columns (no encrypted
token/PIN to the browser).

Files: `src/lib/whatsapp/embedded-signup.ts` (+ tests),
`src/app/api/whatsapp/embedded-signup/route.ts`,
`src/components/settings/whatsapp-embedded-signup.tsx`,
`supabase/migrations/070_embedded_signup.sql`, webhook GET fallback.
Manual ID/token form remains as advanced fallback.

## Meta app setup (one-time, Scanlyra — shipon taps, Muse guides)

App: **Scanlyra** (`1036287948844984`), business portfolio `scanlyra`.
Do NOT touch the Ponnopanda app/WABA.

1. **Facebook Login for Business → Configurations** → create from the
   **WhatsApp Embedded Signup** template. Permissions:
   `whatsapp_business_management`, `whatsapp_business_messaging`
   (+ `business_management` if the template asks). Token type:
   Business Integration System User. Copy the **Configuration ID**.
2. **Facebook Login for Business → Settings**: enable Client OAuth
   login + Web OAuth login; add the CRM domain
   (`wacrm-two-chi.vercel.app`, later `crm.scanlyra.com`) to
   **Allowed domains for the JavaScript SDK** and Valid OAuth
   Redirect URIs (`https://<domain>/`).
3. **App Settings → Basic**: privacy policy URL, terms URL, app icon,
   category — required before Live mode / review.
4. **WhatsApp → Configuration**: webhook URL
   `https://<domain>/api/whatsapp/webhook`, verify token =
   `WHATSAPP_WEBHOOK_VERIFY_TOKEN`, subscribe **`messages`**
   (also `message_template_status_update` if templates are used).
5. Env (Vercel): `META_APP_ID=1036287948844984`, `META_APP_SECRET`
   (already set), `NEXT_PUBLIC_META_APP_ID=1036287948844984`,
   `NEXT_PUBLIC_WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID=<from step 1>`,
   `WHATSAPP_WEBHOOK_VERIFY_TOKEN=<generate>`. Redeploy (NEXT_PUBLIC_*
   are build-time).
6. Apply migration `070_embedded_signup.sql` to Supabase
   `whatsapp-crm` **before** deploying this branch (Settings page
   selects the new columns).
7. Test with the Meta test number / a role user first (app in
   Development mode only allows app-role users), then go Live.

## Blockers before real clients can self-connect

| Blocker | Why | Owner |
|---|---|---|
| **Business verification** of the `scanlyra` portfolio | Meta requires a verified business for production WhatsApp onboarding / higher messaging limits | shipon (documents) |
| **App Review** for `whatsapp_business_management` + `whatsapp_business_messaging` (Advanced Access) | Without it, only users with a role on the app can complete Embedded Signup; arbitrary clients are blocked | shipon submits; needs screencast of the connect flow + privacy policy |
| **Tech Provider** onboarding (Meta partner program) | The supported path to onboard other businesses' WABAs at scale; may require the above + app Live mode | shipon |
| App **Live mode** | Dev mode = role users only, test numbers only | after review |
| Privacy policy + terms URLs on scanlyra.com | Required for review/Live | Muse drafts, shipon approves |
| Vercel **Hobby = non-commercial** | Selling CRM to clients needs Vercel Pro or Hostinger Node + `crm.scanlyra.com` | shipon decision |
| Client number rules | Number must not be active on WhatsApp consumer app (or use coexistence), display name approval, messaging limits start low and grow with quality/volume; Meta conversation pricing is billed to the client's WABA | per client |

Until App Review passes: onboard clients manually (existing form) or
add the client as an app role user for a supervised connect. The
code path is identical either way — only Meta's gate changes.

## Security notes

- BISU token + registration PIN encrypted at rest (AES-256-GCM,
  `ENCRYPTION_KEY`); never returned to any browser.
- Code exchange is server-to-server; app secret never client-side.
- postMessage accepted only from `*.facebook.com` over HTTPS, and
  IDs are re-verified against Meta with the granted token.
- Webhook POSTs HMAC-verified; routing by `phone_number_id` to the
  single owning account; unknown numbers are dropped.
- Disconnect = delete config row (existing Reset) + client can revoke
  in Meta Business Settings → Business Integrations.
