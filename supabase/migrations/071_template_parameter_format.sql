-- 071: store Meta template parameter_format + raw components.
-- Send must match creation format (NAMED vs POSITIONAL) or Meta
-- rejects with #132012; raw components let sender/picker detect
-- unsupported kinds (carousel, OTP/flow buttons, location header).
ALTER TABLE message_templates
  ADD COLUMN IF NOT EXISTS parameter_format TEXT
    CHECK (parameter_format IN ('POSITIONAL', 'NAMED')),
  ADD COLUMN IF NOT EXISTS meta_components JSONB;
