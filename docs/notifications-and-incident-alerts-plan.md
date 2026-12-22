# Inquiry Notifications and Incident Alerts — Implementation Plan

## Scope and safety boundary

This work is isolated to the `feat/inquiry-notifications-incident-alerts` development branch. It must not be merged or deployed until the tests and staging acceptance checks below pass. The public website and Lovable Control Center must continue to use the existing Render API and the existing Firestore project as the single source of truth.

## Confirmed gaps

- The public inquiry route durably saves an inquiry and returns HTTP 201, but the inspected route has no administrator notification dispatch.
- The current health endpoint verifies Firestore readiness and production frontend artifact presence. It does not verify email delivery or Cloudinary availability.
- Login and public-request rate limits are in process memory, so they are not shared across multiple instances and reset on restart.
- Cloudinary upload credentials and the intended staging Firebase target still require runtime verification; secret values must never be copied into source control or chat.

## Implementation progress

- [x] Added a Firestore `notificationOutbox` document to the same strict-mode transaction that creates each inquiry. The outbox item uses a stable document ID derived from the inquiry ID and starts in `pending_configuration`.
- [ ] Provider dispatch, bounded retries, admin delivery visibility, diagnostics, and incident-state handling are not implemented yet.
- [ ] Email delivery remains intentionally inactive until the administrator recipient and verified sender are created and configured directly in Render staging.
- [ ] No Render settings, secrets, production services, deployments, or merges have been changed.

## Required design

### Inquiry notification delivery

1. Create a Firestore outbox record in the same transaction that creates the inquiry, so a saved inquiry cannot be separated from its notification work item.
2. Give each outbox item a stable idempotency key derived from the inquiry ID. Never create a second notification for a retry.
3. Dispatch only after the Firestore transaction commits.
4. Use the Resend HTTP API from the server. Never expose the API key to browser code.
5. Read the destination from an explicit `ADMIN_NOTIFICATION_EMAIL` setting, with a deliberate verified fallback to the business contact email only if approved.
6. Record attempts, last error (sanitized), provider message ID, sent timestamp, and next retry time. Do not include secrets in logs.
7. Retry transient failures with bounded exponential backoff. Permanent validation/configuration failures remain visible as failed and must be manually recoverable.
8. A notification failure must not turn a successfully saved inquiry into an apparent failed submission; the visitor should still receive the inquiry reference.

### Incident monitoring

1. Extend internal diagnostics to separately report Firestore, Cloudinary configuration, email configuration, and frontend readiness.
2. Keep public health output minimal; never expose project IDs, cloud names, email addresses, secret presence details, stack traces, or provider responses publicly.
3. Add an authenticated admin-only diagnostics endpoint for detailed subsystem status.
4. Record incident state transitions (degraded, recovered) with deduplication so repeated health checks do not flood administrators.
5. Deliver incident alerts through the same server-side email provider, with independent failure logging. Monitoring must not recursively create alerts about its own failed alert delivery.
6. Do not claim uptime monitoring while the app itself is down. A separate external monitor or Render-native alert is needed for full service-outage detection.

### Control Center integration

- The Control Center consumes authenticated Render API endpoints.
- It must not create a second database, duplicate inquiry records, or independently own admin authentication.
- Show subsystem state, last checked time, active incidents, and notification delivery status only from the Render API.

## Configuration required in the hosting secret store

- `RESEND_API_KEY` — server-side provider credential.
- `RESEND_FROM_EMAIL` — sender address verified with Resend.
- `ADMIN_NOTIFICATION_EMAIL` — intended administrator recipient.
- Existing Cloudinary credentials: `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`.

Do not put values in GitHub, client-side environment variables, screenshots, or chat. Configure staging credentials directly in Render. Production credentials are a separate change and require explicit approval.

## Acceptance tests before staging approval

- Inquiry write and outbox creation are atomic.
- Firestore unavailable: inquiry returns 503 and no success response is shown.
- Email provider unavailable after a successful save: visitor still receives the reference; outbox remains retryable.
- Replaying a job does not send duplicate messages.
- Transient provider failure retries within configured bounds.
- Permanent provider failure is visible to admins without exposing secrets.
- Admin diagnostics require a valid admin session.
- Public health does not reveal internal configuration.
- Incident transitions alert once, then alert once on recovery.
- Cloudinary missing/unavailable is reported as a subsystem issue without breaking inquiry submission.
- Existing finance, auth, data-integrity, and production preflight tests continue to pass.

## Rollout sequence

1. Implement and test the Firestore outbox and provider adapter on this branch.
2. Add admin-only diagnostics and deduplicated incident state.
3. Run typecheck, production preflight, existing test scripts, and new notification/monitoring tests.
4. Review the diff and open a draft PR.
5. Configure staging-only secrets directly in Render and run controlled tests.
6. Obtain approval before merge or deployment. Production rollout and production secrets are out of scope until separately approved.
