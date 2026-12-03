# Resend reservation mail

Admin: https://hana-course-production.hana-reservation-payment.workers.dev/admin

Use existing ADMIN_TOKEN locally. Choose three templates and click test. Fixed recipient: hanasscent@gmail.com. Each template can be attempted once per UTC day. Accepted means provider accepted, not delivered. Unconfirmed attempts must be reconciled in Resend before another test. Logs use existing admin_audit; no D1 migration. No secrets or message bodies in logs. Production manual send endpoint is disabled until RESERVATION_MAIL_ENABLED=true, verified RESERVATION_MAIL_VENUES JSON keyed by course ID, and a working same-origin RESERVATION_RSVP_URL are configured. RSVP must authenticate recipients independently. No automatic customer emails or historical backfill are enabled. No change to OTP flow or payment logic.
