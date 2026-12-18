# NINETIES SHOTS — Backend deployment checklist

This application is designed to use Firestore as its production system of record. Do not deploy with local JSON fallback as the production database.

## Required runtime

- Node.js 22.
- Build with `npm ci --include=dev` followed by `npm run build`.
- Start with `npm start` (runs `node server-dist/server.cjs`).
- Set `NODE_ENV=production`.
- Use the hosting platform's assigned `PORT`; do not hardcode a public port.

## Required production secrets and configuration

| Variable | Purpose |
| --- | --- |
| `FIREBASE_PROJECT_ID` | Exact Firebase project ID for the production Firestore database. |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Service-account JSON stored as a hosting secret; its `project_id` must match `FIREBASE_PROJECT_ID`. |
| `CLOUDINARY_CLOUD_NAME` | Cloudinary account name for portfolio media. |
| `CLOUDINARY_API_KEY` | Cloudinary API key. |
| `CLOUDINARY_API_SECRET` | Cloudinary API secret; never commit it. |
| `CLOUDINARY_PORTFOLIO_FOLDER` | Environment-specific portfolio folder. Defaults to `nineties-shots/portfolio`; staging must use `nineties-shots-staging/portfolio`. |
| `CORS_ORIGINS` | Comma-separated exact browser origins allowed to call the API, e.g. the production Netlify site origin. Do not use `*`. |
| `TRUST_PROXY_HOPS` | Number of trusted reverse-proxy hops. Use the value confirmed for the hosting topology; Render commonly sits behind one trusted proxy. |

Optional configuration:

- `FIRESTORE_DATABASE_ID`: set only when using a named Firestore database; omit for `(default)`.
- `ADMIN_USERNAME`: administrator username; defaults to `admin`.
- `ADMIN_INITIAL_PASSWORD`: minimum 8 characters; used only when the first administrator is provisioned.
- `ADMIN_RESET_PASSWORD`: optional startup recovery secret. A SHA-256 fingerprint is recorded in the private `systemConfig/adminPasswordReset` document so the same secret is not re-applied on every restart. Use a new secret value for a new reset.
- `ADMIN_NEW_PASSWORD`: used by the manual `reset-admin` script when no command-line password is supplied.

Never put real secrets in this file, source control, client-side `VITE_*` variables, or build logs.

## Production safeguards

- Keep the service at one instance until login, inquiry, and analytics rate limiting are moved from process memory to a shared store. All current counters are process-local and do not coordinate across horizontally scaled instances. Public inquiry submissions are limited to 5 per IP per 15 minutes; analytics events are limited to 60 per IP per minute.
- Do not set `DISABLE_FIRESTORE_FOR_TESTS` or `FORCE_PRODUCTION_STORAGE_GUARD_TEST` in production.
- Do not rely on `DB_FILE_PATH` or local JSON as a production persistence fallback.
- Configure the exact frontend origin(s) in `CORS_ORIGINS`; browser preflight requests from unlisted origins are rejected.
- Confirm the service account has the required Firestore access in the intended project and database.
- Confirm Cloudinary credentials and the environment-specific `CLOUDINARY_PORTFOLIO_FOLDER` before enabling portfolio uploads. Staging must not use the production folder.
- Cloudinary deletion accepts only HTTPS image URLs in the configured cloud and exact portfolio folder; transformed or out-of-folder URLs are refused.
- Use `GET /api/health` as the hosting health-check path.
- Run `npm run check:prod` after building and before deployment.

## Launch gate

A passing CI/preflight run verifies code and isolated startup behavior. It does not verify live Firebase IAM, live Cloudinary credentials, the final frontend origin, production secrets, or the deployed service. Those must be checked in the hosting provider before launch. No production deployment is authorized by this checklist.
