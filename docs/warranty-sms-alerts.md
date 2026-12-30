# Warranty ticket text alerts

Warranty submissions are identified by the form's `predicted_answer_key: "warranty"`
or the legacy `WARRANTY REVIEW REQUEST` heading. Normal help questions do not send
warranty texts.

## Warranty-only service

The production routing rules in vercel.json send the public site and old booking
links to warranty.html. New booking, offer, reminder, follow-up, and review APIs
are paused before they reach their original handlers. Staff access, manager
history and billing remain available. A customer must submit the original job
number and email. No database lookup happens on page load. The help endpoint
accepts warranty reviews only. Submissions never schedule or charge for a visit.

To reopen, revert the warranty-only change on the production branch while
retaining the earlier server configuration cleanup. Before restoring the old
schedules, check old slots, outstanding offers, reminder and review queues and
follow-up eligibility so old messages do not go out unexpectedly. Verify current
pricing, coverage, available days, customer contact details and phone greeting.
Test on a preview first and recheck the public site and schedules after release.
No database restoration or historical replay is needed.

## Delivery

The database trigger queues an alert in `public.warranty_sms_alerts` in the same
transaction that creates the warranty ticket. The submission handler then awaits
an immediate delivery attempt. A notification error never changes a successfully
saved ticket into a failed customer submission.

The owner text contains the job reference, customer name, callback phone, a short
issue description, and `https://www.dryerdudes.com/admin.html`.

Existing configuration is reused:

- `NEW_BOOKING_ALERT_PHONE`: owner destination; never accepted from a customer.
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`: existing sender.
- `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`: existing server database access.
- `CRON_SECRET`: production-only secret authenticating the maintenance worker.

The only scheduled database check runs daily at noon in America/Los_Angeles.
Vercel calls GET /api/send-warranty-alerts at 19:00 and 20:00 UTC, and the
non-noon invocation exits before database or messaging work. An idle run makes
one database read. An immediate text is still attempted for each new submission.
Temporary failures become eligible after five and then fifteen minutes, but
retries and carrier checks wait for the next daily run. Three send attempts
are allowed. Interrupted leases become eligible for recovery after ten minutes. Conditional
database updates prevent concurrent runs from routinely sending the same alert.
Each invocation processes up to five sends/status checks, stopping before another
item once its 45-second work budget has elapsed. Individual outbound requests
have an eight-second timeout.

Accepted messages retain their Twilio message SID. The worker checks carrier
status and records `delivered` only when Twilio reports it. A temporary status
lookup failure never causes an accepted message to be sent again. Permanent
failures and exhausted retries remain visible in the outbox as `failed` with a
sanitized error code. Historical tickets are not automatically replayed.

If Twilio accepts a text but the database cannot record its SID, recovery from
the resulting ambiguous lease may send a duplicate. This is bounded delivery
with retries, not an exactly-once guarantee. Some carriers may leave a message
in `sent` without returning a final delivery receipt; those messages remain
queued for status checks.

## Deployment order

1. Apply `supabase/migrations/20261202180347_warranty_sms_alerts.sql` to the Dryer
   Dudes project. It creates only the new private outbox and warranty insert
   trigger; it does not backfill existing tickets.
2. Configure a generated production `CRON_SECRET` in Vercel. Never put the value
   in source, URLs, screenshots, or logs. Vercel sends its value in a Bearer header.
3. Deploy the application to `dryerdudes-site`, production branch `restor`.

The unbooked follow-up schedule is disabled during warranty-only service.

## Maintenance checks

The warranty worker rejects missing or incorrect `Authorization: Bearer ...`.
Both maintenance actions require that same server secret:

- `POST /api/send-warranty-alerts` with `{"action":"test"}` sends one clearly
  labeled test text to the configured owner number, without a customer ticket.
- `POST /api/send-warranty-alerts` with `{"action":"test-status","sid":"SM..."}`
  reads delivery status for a valid Twilio message SID. It does not send a text.

No endpoint parameter can override the owner phone or message text. Provider
responses expose only the message SID, status, and numeric error code.

To inspect failures, use authorized database access to select `help_request_id`,
`status`, `attempts`, `provider_status`, `last_error_code`, and `updated_at` from
`warranty_sms_alerts`. After correcting a permanent configuration problem, an
operator can deliberately reset the affected row's status and attempt count;
do not reset accepted messages unless their delivery failure is confirmed.

## Verification

Run `node --test tests/*.test.*`. The warranty tests cover authenticated ticket
submission, fixed recipient, failed inserts, rejection of ordinary questions, preserved
customer success after notification failure, protected maintenance access,
concurrent claims, retries and limits, stale leases, provider delivery checks,
and persistence failures after an accepted send.

The live migration was checked for queue creation, ordinary-question exclusion,
atomic claims, RLS, and denied client access in a rollback-only transaction before
application. Its advisor notice about having RLS with no client policies is
intentional: only the server service role can access the outbox.
