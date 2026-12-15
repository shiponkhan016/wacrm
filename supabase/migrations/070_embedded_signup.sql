-- ============================================================
-- 070: WhatsApp Embedded Signup (Scanlyra client onboarding)
--
-- Clients connect their own WhatsApp number by logging in with
-- Facebook (Meta Embedded Signup) instead of pasting a Phone
-- Number ID / WABA ID / token. The server exchanges Meta's code
-- for a Business Integration System User token and stores it in
-- the existing whatsapp_config row (one per account/tenant,
-- UNIQUE(phone_number_id) from 013 keeps tenants isolated).
--
-- New columns are audit/ops metadata only; RLS and the
-- server-only write rule (067) are unchanged.
-- ============================================================

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS connection_method TEXT NOT NULL DEFAULT 'manual'
    CHECK (connection_method IN ('manual', 'embedded_signup')),
  ADD COLUMN IF NOT EXISTS meta_business_id TEXT,
  ADD COLUMN IF NOT EXISTS embedded_signup_at TIMESTAMPTZ,
  -- AES-256-GCM encrypted (same ENCRYPTION_KEY as access_token).
  -- The 6-digit two-step PIN we set during /register so the
  -- client never has to invent/remember one; needed to
  -- re-register the number later. Never returned to clients:
  -- config reads select explicit columns, and 067 already
  -- revoked client INSERT/UPDATE on this table.
  ADD COLUMN IF NOT EXISTS registration_pin TEXT;

CREATE INDEX IF NOT EXISTS whatsapp_config_waba_id_idx
  ON whatsapp_config (waba_id)
  WHERE waba_id IS NOT NULL;
