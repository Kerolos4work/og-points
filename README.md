# OG Points

A small attendance dashboard with an append-only points ledger, per-event check-ins, audit history, CSV export, and personal **Apple Wallet** / **Google Wallet** loyalty passes.

- **Repository:** https://github.com/Kerolos4work/og-points
- **Project page:** https://kerolos4work.github.io/og-points/

The GitHub Pages site documents and showcases the project. The attendance dashboard itself is a Node.js server; GitHub Pages does not run its SQLite backend.

## Deploy the real app online

Use **[Deploy to Render](https://render.com/deploy?repo=https://github.com/Kerolos4work/og-points)**. The included `render.yaml` creates a free public web service with ephemeral SQLite storage, generates `ADMIN_TOKEN` and `WALLET_TOKEN_SECRET`, runs `npm install`, starts `npm start`, and checks `/api/health`.

After creating the service:

1. Copy your Render service’s public HTTPS URL, for example `https://og-points.onrender.com`.
2. In Render, set `PUBLIC_BASE_URL` to that exact origin with no trailing slash.
3. Retrieve `ADMIN_TOKEN` from Render’s environment settings; it is generated, not printed in this repository.
4. Keep `DATA_DIR=data`. Do not add secrets to Git or the GitHub Pages site.
5. For wallet passes, add Apple or Google credentials listed below. `PUBLIC_BASE_URL` must remain publicly reachable over HTTPS.
6. Redeploy after changing environment variables.

**Free web services have ephemeral storage**, so attendance data may disappear after restarts or redeploys. Render persistent disks and some production features require a paid plan. For persistent data, upgrade the service, attach a disk at `/var/data`, set `DATA_DIR=/var/data`, and keep `plan: free` changed to a paid plan in `render.yaml` or your Render settings. Use one instance with SQLite + persistent disk; do not run multiple writers against the same SQLite file. GitHub Pages remains available as a separate project page.

The app uses Node.js 22+, SQLite, and no frontend build step. It runs locally without wallet credentials; Apple and Google passes return explicit configuration errors until their provider credentials are supplied. The attendance ledger and dashboard do not depend on either wallet provider.

## Run locally

```sh
npm install
cp .env.example .env   # optional; fill in only what you need
npm run dev
```

Open `http://127.0.0.1:4173`.

Without `ADMIN_TOKEN`, only local requests are accepted. For any shared or production deployment, set a long random `ADMIN_TOKEN`, `PUBLIC_BASE_URL`, `DATA_DIR`, `WALLET_TOKEN_SECRET`, and provider credentials. Do not expose the server on a public interface while authentication is disabled.

The npm `start` / `dev` scripts load `.env` when it exists. `PORT` defaults to `4173`, `HOST` defaults to `127.0.0.1`, and `ORGANIZATION_NAME` defaults to `OG Points`.

## Use

1. Add attendees. Member numbers can be supplied or generated. QR check-in payloads are `OGPOINTS:MEMBER:<member-number>`. Each attendee also has a separate **Add my wallet card QR** and shareable link.
2. Add an event and choose how many integer points a check-in awards.
3. Check in attendees, correcting mistakes by cancelling a check-in (which adds a reversal; history is not erased).
4. Review each attendee's balance, attendance, point entries, and recent check-ins. Add positive or negative adjustments with a reason. A correction never rewrites an old point entry. Balances cannot go negative.
5. Export attendees or point history as CSV. Formula-leading cells are escaped.
6. Open an attendee and choose **Add to Apple Wallet** or **Add to Google Wallet**. The pass contains member number, current points, attendance count, a QR code, and program information. Wallet updates are sent after attendance or point changes when a provider is configured.
7. Share the attendee’s **Add my wallet card QR**. Scanning it opens a tokenized personal link where the end user chooses **Add to Apple Wallet** or **Add to Google Wallet**; no admin login is needed for that personal link. Once added, points update automatically after committed check-ins and corrections when provider synchronization is configured.
8. Choose **Sync wallets** on Wallet status, or `POST /api/wallet/sync`, to reconcile current database totals. A periodic worker retries pending provider updates.

A failed wallet sync does not roll back attendance or points. Provider status and sanitized errors are shown separately.

### Personal add-to-wallet links

Each attendee’s `/wallet/:id?token=...` link is protected by a per-person HMAC token, not by admin authentication. The QR code encodes that link. `GET /wallet/:id/apple?token=...` returns a signed `.pkpass`; `GET /wallet/:id/google?token=...` redirects to a generated Google Wallet save link. Invalid or missing tokens are rejected. The QR link does not contain `ADMIN_TOKEN`, wallet-provider credentials, or Apple PassKit update secrets. Wallet updates still require Apple or Google to be configured.

For QR codes to work from phones, `PUBLIC_BASE_URL` must be a publicly reachable HTTPS origin (not `127.0.0.1` or `localhost`). `GET /api/attendees/:id/qr` also returns `checkInPayload`, `checkInQr`, `walletUrl`, and `walletQr`. Passing `origin=https://your-public-origin` to that API controls the origin embedded in `walletUrl`; untrusted origins are rejected.

## Data

SQLite tables:

- `attendees`
- `events`
- `attendance`
- `point_entries` — append-only; `SUM(delta)` is authoritative
- `wallet_passes`
- `wallet_outbox`
- `apple_device_registrations`
- `audit_log`

`point_entries` uses unique idempotency keys. Check-in is protected by `UNIQUE(attendee_id, event_id)`. Concurrent retries cannot award attendance points twice. Check-in and point insertion commit in one SQLite transaction.

Back up the SQLite database and the wallet token encryption secret. The per-pass Apple authentication token is encrypted at rest. `data/.wallet-secret.key` is created locally if `WALLET_TOKEN_SECRET` is not set. Keep it private and backed up if Apple passes need to continue updating.

## Apple Wallet

Requirements:

1. Apple Developer Program membership.
2. Register a **Pass Type ID**, e.g. `pass.com.example.og-points`.
3. Create a Pass Type ID signing certificate; obtain the private key.
4. Obtain Apple’s current **WWDR** certificate.
5. Record your Apple **Team ID**.
6. Convert certificates to PEM if necessary. `passkit-generator` accepts PEM; check its certificate guide for conversion details.
7. Set `APPLE_TEAM_ID`, `APPLE_PASS_TYPE_IDENTIFIER`, `APPLE_PASS_SIGNING_CERT`, `APPLE_PASS_SIGNING_KEY`, `APPLE_PASS_SIGNING_KEY_PASSWORD`, and `APPLE_WWDR_CERT`. Each certificate/key variable can contain PEM text, a path, or `_BASE64` contents via `<NAME>_BASE64`.
8. Set `PUBLIC_BASE_URL` to a publicly reachable **HTTPS** origin. Apple update registration uses `<PUBLIC_BASE_URL>/api/wallet/apple`. If the base URL is not HTTPS, passes are generated without update web-service fields when certificates are available.

Pass style: `storeCard`. Required `icon.png` and optional `logo.png` ship in `public/wallet`. Replace them with branded square images. `icon.png` must not be blank in production. The generated pass has a stable serial number and per-attendee random authentication token, current points, member number, check-in count, QR barcode, back fields, and update fields when HTTPS + certificates are available.

Apple Wallet web-service routes implemented:

```text
POST   /api/wallet/apple/v1/devices/{deviceLibraryIdentifier}/registrations/{passTypeIdentifier}/{serialNumber}
DELETE /api/wallet/apple/v1/devices/{deviceLibraryIdentifier}/registrations/{passTypeIdentifier}/{serialNumber}
GET    /api/wallet/apple/v1/devices/{deviceLibraryIdentifier}/registrations/{passTypeIdentifier}?passesUpdatedSince=...
GET    /api/wallet/apple/v1/passes/{passTypeIdentifier}/{serialNumber}
POST   /api/wallet/apple/v1/log
```

Authorization on protected routes is `ApplePass <authenticationToken>`. The app sends an empty `{}` APNs payload to registered devices when APNs is configured. `APPLE_PUSH_CERT` / `APPLE_PUSH_KEY`, or `APPLE_PASS_SIGNING_CERT` / `APPLE_PASS_SIGNING_KEY`, are used for APNs TLS client authentication. Set `APPLE_PUSH_SANDBOX=1` for Apple’s sandbox APNs endpoint. Verify Apple’s certificate and APNs requirements before production.

Without Apple credentials, `GET /api/attendees/:id/wallet/apple` returns `503` with missing configuration names; no unsigned `.pkpass` is fabricated.

## Google Wallet

Requirements:

1. Create a **Google Wallet issuer** account.
2. Create a Google Cloud service account.
3. Grant it **Wallet Object Issuer** permission.
4. Create a service-account key; store its JSON securely.
5. Set `GOOGLE_WALLET_ISSUER_ID`.
6. Optionally set `GOOGLE_WALLET_CLASS_ID`; it must begin with `<issuerId>.`. The default is `<issuerId>.og_points_attendance`.
7. Set `GOOGLE_WALLET_SERVICE_ACCOUNT_JSON`, `GOOGLE_WALLET_SERVICE_ACCOUNT_JSON_BASE64`, or `GOOGLE_WALLET_SERVICE_ACCOUNT_JSON_PATH`. `GOOGLE_APPLICATION_CREDENTIALS` is also accepted as a path.
8. In production, make `<PUBLIC_BASE_URL>/wallet/logo.png` publicly reachable or set `GOOGLE_WALLET_PROGRAM_LOGO_URL`. Set `GOOGLE_WALLET_ORIGINS` to a comma-separated origin list. Complete Google testing and publishing-access steps as required; demo passes may show `[TEST ONLY]`.
9. Ensure `PUBLIC_BASE_URL` is correct for attendee links.

Pass style: **Loyalty**. One `LoyaltyClass` represents OG Points; one `LoyaltyObject` per attendee. `loyaltyPoints.label` is `Points`; `loyaltyPoints.balance.int` is the current integer balance. Member number, attendance count, QR check-in, links, and update fields are included. Stable IDs are retained in `wallet_passes`.

Google flow:

```text
OAuth service-account JWT (RS256)
  -> https://oauth2.googleapis.com/token
  -> https://walletobjects.googleapis.com/walletobjects/v1/...
```

The app creates/fetches the class, inserts or patches the attendee object, patches `loyaltyPoints`, `accountName`, `accountId`, `barcode`, and `textModulesData`, then returns a signed `Add to Google Wallet` URL:

```text
https://pay.google.com/gp/v/save/<signed-jwt>
```

The JWT uses `aud=google`, `iss=<service-account client_email>`, `iat`, `typ=savetowallet`, and `payload.loyaltyObjects[].id`. It is signed RS256 with the service-account private key.

Without Google credentials, `POST /api/attendees/:id/wallet/google` returns `503` with missing configuration names.

## API

All `/api` routes except health and Apple Wallet web-service callbacks require `Authorization: Bearer <ADMIN_TOKEN>` when `ADMIN_TOKEN` is set. Without `ADMIN_TOKEN`, only local requests are accepted. Errors are JSON `{ "error": "...", "code": "..." }`.

```text
GET    /api/health
GET    /api/auth/status
GET    /api/summary
GET    /api/wallet/status
POST   /api/wallet/sync
GET    /api/wallet/outbox

GET    /api/attendees?q=
POST   /api/attendees
GET    /api/attendees/:id
PATCH  /api/attendees/:id
GET    /api/attendees/:id/qr
POST   /api/attendees/:id/points
GET    /api/attendees/:id/wallet/apple
POST   /api/attendees/:id/wallet/google
POST   /api/attendees/:id/wallet/sync

GET    /api/events
POST   /api/events
GET    /api/events/:id
PATCH  /api/events/:id
GET    /api/events/:id/attendance

POST   /api/check-in
POST   /api/check-in/by-member
POST   /api/check-ins/:id/cancel

GET    /api/points
GET    /api/export/attendees
GET    /api/export/points
GET    /api/export/attendance
```

### Create attendee

```json
{ "name": "Ada Lovelace", "email": "ada@example.com", "memberNumber": "M-0001" }
```

### Create event

```json
{ "title": "Weekly meeting", "startsAt": "2026-12-11T18:00:00.000Z", "location": "Room 4", "pointsValue": 10 }
```

### Check in

```json
{ "attendeeId": "attendee-id", "eventId": "event-id", "source": "scanner" }
```

By member number:

```json
{ "memberNumber": "M-0001", "eventId": "event-id", "source": "scanner" }
```

`memberNumber` may be raw or `OGPOINTS:MEMBER:M-0001`. Optional `idempotencyKey` can protect retries. Repeated check-in returns `already_checked_in` without awarding points again. `checked_in` / `already_checked_in` responses include current balance.

### Add points

```json
{ "delta": 5, "reason": "Volunteer bonus" }
```

Negative `delta` values add an auditable correction and are rejected if they would make balance negative. `delta` must be a nonzero integer. Reversals created by check-in cancellation are separate `reversal` entries. Optional `eventId`, `createdBy`, `idempotencyKey`, and `type=adjustment` are accepted.

## Tests

```sh
npm test
npm run check
```

Tests cover check-in, duplicate prevention, concurrency, point adjustments, reversals, idempotency, cancellation, balances, event rosters, CSV escaping, Apple signed-pass generation + store-card JSON, Google Loyalty class/object + JWT signing, and unconfigured wallet reconciliation. Browser checks cover rendering, keyboard-accessible controls, console errors, cancellation, and accessibility; `npm audit` checks installed dependencies. Real Apple/Google device testing still requires valid provider credentials, a public HTTPS `PUBLIC_BASE_URL`, publishing requirements, and test devices.
