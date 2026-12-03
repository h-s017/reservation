-- Explicit opt-in captured as part of course order, separate from payment data.
-- The presence of this row is NOT itself a newsletter subscription.
CREATE TABLE order_newsletter_consents (
  order_id TEXT PRIMARY KEY REFERENCES orders(id),
  consent_version TEXT NOT NULL DEFAULT 'course-booking-v1',
  consent_at INTEGER NOT NULL CHECK(consent_at>0),
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','synced')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  locked_at INTEGER,
  synced_at INTEGER,
  last_error TEXT
);
CREATE INDEX order_newsletter_consents_retry ON order_newsletter_consents(state,next_retry_at);
