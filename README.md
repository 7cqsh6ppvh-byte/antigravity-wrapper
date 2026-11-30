# Antigravity Wrapper

An OpenAI-compatible API in front of Google Antigravity / Cloud Code Assist models,
backed by a **pool of Google accounts** that is load-balanced by time-normalized quota pace.

Point any OpenAI client at this service's `baseURL` and you get the Antigravity model
catalog without knowing anything about the `v1internal` protocol. Requests are spread
across the Google accounts you register, so the quota ceiling stops being per-account:
what you can spend is the sum of every account in the pool.

> [!WARNING]
> **Unofficial integration.** Not affiliated with, endorsed by, or supported by Google.
> It rides the Antigravity application's own first-party channel, which is **not a public
> API and carries no stability contract** — a backend change can break it without notice.
> Use it only with accounts and services you are authorised to access.

---

## Contents

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Running with Docker](#running-with-docker)
- [Authentication](#authentication)
- [Obtaining the OAuth client credentials](#obtaining-the-oauth-client-credentials)
- [Adding accounts](#adding-accounts)
- [Account lifecycle](#account-lifecycle)
- [Using it from an OpenAI client](#using-it-from-an-openai-client)
- [Models and reasoning effort](#models-and-reasoning-effort)
- [Tool calling](#tool-calling)
- [Web search grounding](#web-search-grounding)
- [Image generation](#image-generation)
- [Configuration](#configuration)
- [How load balancing works](#how-load-balancing-works)
- [Security and operations](#security-and-operations)
- [Limitations](#limitations)
- [Development](#development)
- [License](#license)

---

## Requirements

- Node.js **22.13 or later** (the storage layer uses the built-in `node:sqlite`), or Docker.
- At least one Google account holding a paid tier (the wrapper reports the tier it discovers).
- A browser, to complete the Google consent step. It may be on a different machine than
  the server — see [Adding accounts](#adding-accounts).
- An OAuth client id and secret for the Antigravity client — see
  [Obtaining the OAuth client credentials](#obtaining-the-oauth-client-credentials).

---

## Quick start

`docker-compose.yml` requires `API_KEY`, `ANTIGRAVITY_CLIENT_ID` and
`ANTIGRAVITY_CLIENT_SECRET`. It fails at startup without them, on purpose — a service
holding Google refresh tokens should not boot half-configured.

```bash
cp .env.example .env       # fill in the three values; .env is git-ignored
docker compose up --build
```

```bash
curl -s http://127.0.0.1:3000/health -H "Authorization: Bearer $API_KEY"
# → {"status":"ok"}
```

The chat route works as soon as the pool has an account in it:

```bash
curl -s http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-3.8-flash",
    "messages": [{"role": "user", "content": "Hello"}],
    "stream": false
  }'
```

With an empty pool it answers `404` (`model_not_found`) because no active account has
populated the model catalog yet — that is the expected state before you register an
account, not a misconfiguration.

> **`Authorization: Bearer <API_KEY>` is required on every route**, including `/health`
> and `/admin`. There is no unauthenticated surface, which is why the container's own
> healthcheck sends the header too.

---

## Running with Docker

A prebuilt image is published to the GitHub Container Registry on every push to `main`,
for both `amd64` and `arm64`:

```bash
docker pull ghcr.io/medeiroshudson/antigravity-wrapper:latest
```

Tags available: `latest`, the branch name (`main`), and `sha-<short>` for an exact commit
(`docker pull ghcr.io/medeiroshudson/antigravity-wrapper:sha-2b6eea7`). Pin the `sha-` form
when you want a build that cannot move under you.

### Run it

```bash
docker run -d --name antigravity-wrapper \
  -p 3000:3000 \
  -e API_KEY="$API_KEY" \
  -e ANTIGRAVITY_CLIENT_ID="$ANTIGRAVITY_CLIENT_ID" \
  -e ANTIGRAVITY_CLIENT_SECRET="$ANTIGRAVITY_CLIENT_SECRET" \
  -v antigravity-data:/app/data \
  ghcr.io/medeiroshudson/antigravity-wrapper:latest
```

`API_KEY` is what the container needs to **start**: without it the process exits with
`API_KEY must be configured`. The two `ANTIGRAVITY_*` values are needed to **add an
account**, not to boot — without them the service runs, `/health` answers `200`, and
`POST /admin/accounts/start` fails with `500` naming the missing client. Set all three
unless you have a reason not to.

The compose file in this repository makes all three mandatory up front, which is why
[Quick start](#quick-start) describes it as refusing to start.

```bash
curl -s http://127.0.0.1:3000/health -H "Authorization: Bearer $API_KEY"
# → {"status":"ok"}
```

### The account database must outlive the container

The pool of Google accounts lives in a SQLite file, and losing it means logging every
account in again. The `-v antigravity-data:/app/data` above is therefore not optional in
practice: without a volume, `docker rm` discards the pool.

Inside the container the file is `/app/data/antigravity.db`, owned by the unprivileged
`node` user the image runs as. Point `DB_PATH` elsewhere and the volume must follow.

### Variables worth setting on the container

The full list, with defaults and semantics, is in [Configuration](#configuration) — this is
the subset a container deployment normally touches:

| Variable | Container default | Why you would change it |
|---|---:|---|
| `API_KEY` | — | Required to start. The ingress credential, sent as `Bearer` |
| `ANTIGRAVITY_CLIENT_ID` | — | Required to add an account. OAuth client id |
| `ANTIGRAVITY_CLIENT_SECRET` | — | Required to add an account. OAuth client secret |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Bind address; the published port must match `PORT` |
| `DB_PATH` | `/app/data/antigravity.db` | Move the pool; pair it with a volume at the new path |
| `APP_LOCALE` | `en-US` | Language of the returned messages |
| `LOAD_BALANCE_STRATEGY` | `pace-deficit` | Account ranking strategy (`pace-deficit`, `quota-first`, `least-busy`, `round-robin`, `weighted-random`) |
| `MAX_FAILOVER_ATTEMPTS` | `3` | Ceiling on accounts tried per request |
| `QUOTA_REFRESH_TTL_MS` | `300000` | How often the pool's quota is re-read |

Everything else — the timeouts, the cooldowns, the quota TTLs — has a default that suits a
single-host deployment. Leave them alone until you have a reason.

### Compose instead

`docker-compose.yml` in the repository runs the same service from source, which is what
[Quick start](#quick-start) uses. It builds the image locally rather than pulling it, so
reach for it when you are changing the code rather than deploying it.

---

## Authentication

Two separate credentials are in play, and conflating them is the most common setup mistake.

| Credential | What it authenticates | Where it lives |
|---|---|---|
| `API_KEY` | **Callers → this wrapper.** Your own shared secret, protecting every route. | You choose it; `.env` |
| `ANTIGRAVITY_CLIENT_ID` / `_CLIENT_SECRET` | **This wrapper → Google**, for the OAuth login that registers accounts. | `.env`; see below |

`API_KEY` fails closed: absent, empty, or containing Bearer-invalid characters
(whitespace, comma) and the process refuses to start.

The login uses **OAuth 2.0 Authorization Code with PKCE (S256)**. It requests these scopes:

| Scope | Why the API needs it |
|---|---|
| `auth/aicode` | Access to the Cloud Code Assist / Antigravity model catalog and endpoints |
| `auth/cloud-platform` | General Cloud Code Assist API access |
| `auth/userinfo.email`, `auth/userinfo.profile` | Identify the signed-in account |
| `auth/cclog` | The logging/telemetry endpoints the API itself calls |
| `auth/experimentsandconfigs` | Server-side experiment and config flags for the API |

---

## Obtaining the OAuth client credentials

The consent URL needs a `client_id`, and the token exchange needs the matching secret.
**This repository ships neither** — the design decision is that a third party's
credential is not redistributed here, so each deployment obtains its own.

### Why you cannot simply register your own OAuth client

Three of the six scopes above — `aicode`, `cclog` and `experimentsandconfigs` — are
Google-internal. A client you register in Google Cloud Console will be rejected at the
consent screen for requesting them. This is a provider restriction, not a configuration
error, and no amount of console fiddling changes it.

Practical consequence: the working client is the one the Antigravity application itself
ships with, which is why it grants those scopes.

### Option A — extract it from an installed Antigravity app or Gemini CLI

If you already have one of those installed, the pair is embedded in the package, but
**where** depends on the platform — and on macOS the obvious search paths are all wrong.

#### macOS — Antigravity.app

The credentials are compiled into the **native language server binary** inside the app
bundle. They are *not* in the JavaScript bundle (`app.asar`), and *not* under
`~/Library/Application Support/Antigravity`, which holds Electron app data rather than
code.

```bash
grep -ao '[0-9]\{6,\}-[a-z0-9]\{10,\}\.apps\.googleusercontent\.com' \
  /Applications/Antigravity.app/Contents/Resources/bin/language_server | sort -u
```

Two details matter:

- **`-a` is required.** The target is a ~155 MB binary, and without `-a` grep treats it as
  binary and suppresses match output entirely — you get no error and no result.
- **Never `grep -r` across `~/Library/Application Support`.** That tree is enormous, and an
  unbounded recursive search there does not fail — it appears to hang, which reads as a
  broken command rather than a wrong target.

Expect **two** client ids: the app carries one for itself and one for another Google tool.
Only a matching id/secret pair works, and a mismatch fails at the token exchange with
`invalid_client`. Get the secrets with the same method:

```bash
grep -ao 'GOCSPX-[A-Za-z0-9_-]\{10,\}' \
  /Applications/Antigravity.app/Contents/Resources/bin/language_server | sort -u
```

#### Linux and npm-based installs

Search the install roots — typically `~/.npm`, `/usr/lib/node_modules`, or the application
bundle:

```bash
grep -roh '[0-9]\{6,\}-[a-z0-9]\{10,\}\.apps\.googleusercontent\.com' \
  ~/.npm /usr/lib/node_modules 2>/dev/null | sort -u
```

#### Sanity-check the pair

Before use, confirm both halves: the id ends in `.apps.googleusercontent.com` and the
secret starts with `GOCSPX-`. A pair that fails either check is the wrong literal.

### Option B — set your own values

`ANTIGRAVITY_CLIENT_ID` and `ANTIGRAVITY_CLIENT_SECRET` are plain environment variables.
If you obtain a working pair by any other route — including one issued to an app that is
permitted the internal scopes — set it there and the wrapper uses it.

> [!CAUTION]
> **Treat the secret as sensitive in your deployment, even though it is publicly known.**
> It is a shared third-party client: whoever holds it can initiate consent flows as that
> application. Keep it in `.env` (git-ignored) or your secret manager — never in a commit,
> an image layer, an issue, or a log. The `docker-compose.yml` intentionally requires the
> variable with no default, so a missing value stops the stack instead of embedding one.

---

## Adding accounts

Logging in takes **two HTTP calls** and needs no installed client on the operator's
machine, because the consent step happens in a browser that may be anywhere.

### 1. Start the login

```bash
curl -s -X POST http://127.0.0.1:3000/admin/accounts/start \
  -H "Authorization: Bearer $API_KEY"
```

No request body — the endpoint takes no parameters. It mints a PKCE verifier plus a
one-time `state`, stores the verifier against that state, and returns the consent URL:

```json
{
  "authUrl": "https://accounts.google.com/o/oauth2/v2/auth?client_id=…&code_challenge=…&state=…",
  "state": "4Gi6srHgBAxluADBMwUjGTSC7bsbuxu387SWWDhBH_M"
}
```

The `state` is drawn independently of the PKCE verifier, so a leaked callback URL cannot
reveal the verifier needed to mint tokens.

### 2. Consent in a browser

Open the `authUrl` **in any browser, on any machine**, and sign in with the account you
want in the pool. At the end the browser is redirected to
`http://localhost:51121/oauth-callback?code=…&state=…` and **fails to load — that is
expected and correct.**

That address is the transport for the authorization code, not a service you are running.
Nothing in this project listens on port 51121. **Copy the full URL out of the address
bar**; the `code` and `state` you need are in it.

> [!IMPORTANT]
> - **The `state` is single-use and expires after 5 minutes.** If it lapses, restart from
>   step 1 — the old URL is dead.
> - **Do not change the port.** `redirect_uri` must match a URI registered for the OAuth
>   client exactly, and this client has `http://localhost:51121/oauth-callback`
>   registered. Pointing it elsewhere fails the consent with `redirect_uri_mismatch`.
> - **Close any running Antigravity or Gemini CLI session first.** If either is listening
>   on 51121 it can consume your authorization code before you copy it, and the code is
>   single-use — the next step then fails with `invalid_grant` and cannot be retried.

### 3. Complete the login

Paste the whole callback URL as `callbackUrl` — the only field this endpoint accepts:

```bash
curl -s -X POST http://127.0.0.1:3000/admin/accounts/complete \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"callbackUrl": "http://localhost:51121/oauth-callback?code=4/0AX…&state=4Gi6sr…"}'
```

The wrapper checks the `state`, exchanges the code for tokens, discovers the account's
`projectId` and paid tier, reads the account's email (best-effort — a failure here does
not fail the login), and stores everything:

```json
{
  "account": {
    "id": "account-3f2a91bc77de0d14",
    "email": "hudson@gmail.com",
    "projectId": "aicode-consumers",
    "status": "active",
    "state": "active",
    "usable": true,
    "statusKind": null,
    "paidTier": { "id": "g1-pro-tier", "name": "Google AI Pro" },
    "cooldownUntil": null,
    "cooldownResetsIn": null,
    "cooldowns": [],
    "lastError": null,
    "enabled": true,
    "priority": 0,
    "createdAt": "2026-10-13T20:43:00Z",
    "lastUsedAt": null
  }
}
```

If Google requires a browser step before it assigns the project, the login answers
**`202 Accepted`** instead of `200` and the account waits for
`POST /admin/accounts/:id/onboard` — see
[Automatic onboarding and account verification](#automatic-onboarding-and-account-verification).

#### Effective state and its cause

`status` alone does not answer "is this account serving?": it is the pool machine
(`active` | `cooldown` | `invalid`) and never carries `enabled`, so an account parked by the
operator reads `status: "active", enabled: false`. Two derived fields close that gap:

| Field | Meaning |
|---|---|
| `state` | `active` \| `cooling` \| `invalid` \| `disabled` — derived from `status`, `enabled` and the cooldown. `invalid` outranks `disabled`, so an upstream refusal is never hidden by a parking decision. |
| `usable` | `state === "active"`. An administrative answer, not a quota one: a usable account can still be out of quota for one model family. |
| `statusKind` | Why, machine-readably: `tos_blocked` \| `validation_required` \| `onboarding_pending` \| `auth` \| `quota` \| `rate_limited` \| `operator_disabled`, or `null`. |

`statusKind` survives the action that follows it: disabling an account the upstream already
blocked keeps `tos_blocked` (and its `lastError` with the appeal link) instead of overwriting
it with `operator_disabled`, and re-enabling clears only an operator note. A quota park drops
its kind when its cooldown expires, keeping `lastError` as history.

`status: "cooldown"` is now a summary: the account is waiting on at least one active cooldown,
and `cooldownUntil` is the latest of them. `cooldowns` lists the waits themselves —
`{ "scope": "gemini-", "kind": "quota", "until": …, "resetsIn": …, "reason": … }` — so a
reader can tell a `3p-` wall from an account-wide block. See
[How load balancing works](#how-load-balancing-works).

`paidTier` is an object, `{ "id": …, "name": … }`, or `null` when the tier has not been
read yet. The **`id`** is the stable field to branch on — `g1-pro-tier` for Google AI Pro,
`free-tier` for an account without a paid subscription — and the **`name`** is display copy
the backend may reword at any time. Always read the id, never the name.

A `free-tier` account is not a broken one. It **serves requests normally**; what it lacks is
a **quota summary**, which the backend gates behind a subscription. Its summary request
answers `403 SUBSCRIPTION_REQUIRED`, so it reports no quota groups and is scheduled after the
accounts whose quota can be measured. It is never disabled for this. To place it
deliberately, raise its `priority` — that outranks quota in the selection order.

The tier is read at login and re-read on every quota refresh, so it stays current without a
new login.

The email is returned in clear text; when it could not be read, `id` is the only
label.

Adding more accounts is repeating these three steps, with the same Google account or a
different one. Each `start` mints an independent `state`, so logins can even run in
parallel. The account `id` is randomly drawn at `complete` time, not derived from the
email.

### Automatic onboarding and account verification

Google assigns companion projects (`cloudaicompanionProject`, typically `aicode-consumers`) only after an account has onboarded into the Cloud Code Assist ecosystem.

1. **Automatic Onboarding (`onboardUser`):**
   If an account has never run the Antigravity desktop IDE, Google responds to initial project discovery without a project ID. The wrapper detects this, identifies eligible tiers (`free-tier` or paid subscriptions), and calls `/v1internal:onboardUser` in the background. It polls the resulting operation until Google provisions the managed companion project. You do not need to install or run the Antigravity desktop application.

2. **Account Validation and Terms Acceptance (`VALIDATION_REQUIRED`):**
   When Google requires an account check (such as phone verification, terms acceptance, or robot check), the backend returns `ineligibleTiers` with reason code `VALIDATION_REQUIRED`. The tokens are valid — only the companion project is missing — so the wrapper **registers the account anyway**, marks it `invalid` with `statusKind: "validation_required"`, and answers **`202 Accepted`** with the continuation link and a `Location` header naming the endpoint that resumes the work:

   ```json
   {
     "account": {
       "id": "account-3f2a91bc77de0d14",
       "email": "user@gmail.com",
       "projectId": null,
       "status": "invalid",
       "state": "invalid",
       "usable": false,
       "statusKind": "validation_required"
     },
     "onboarding": {
       "status": "validation_required",
       "validationUrl": "https://accounts.google.com/signin/continue?flowName=GlifWebSignIn&authuser=user%40gmail.com&login_hint=user%40gmail.com",
       "reason": "Terms acceptance required"
     }
   }
   ```

   **To unblock the account:**
   - Open `onboarding.validationUrl` in your browser where that Google account is logged in. The URL includes `authuser` and `login_hint` to target the right profile.
   - Complete Google's prompt (accept terms or finish verification).
   - Call `POST /admin/accounts/<id>/onboard` to resume provisioning. **No new login is needed** — the tokens from the first one are still valid.

3. **Account blocked for a Terms of Service violation (`TOS_VIOLATION`):**
   Google suspends the account itself, and answers every generation request with `403 PERMISSION_DENIED`, `ErrorInfo.reason: "TOS_VIOLATION"` and an `appeal_url` in the metadata:

   ```json
   {
     "error": {
       "code": 403,
       "message": "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.",
       "status": "PERMISSION_DENIED",
       "details": [
         {
           "@type": "type.googleapis.com/google.rpc.ErrorInfo",
           "reason": "TOS_VIOLATION",
           "domain": "cloudcode-pa.googleapis.com",
           "metadata": { "appeal_url": "https://forms.gle/hGzM9MEUv2azZsrb9" }
         }
       ]
     }
   }
   ```

   This is an **account** verdict, not a request one. Measured on 2026-11-05: eight accounts of
   one pool answered it while two fresh accounts, in the same process, under the same client id
   and User-Agent, served `200` in the same minute. The wrapper therefore:

   - classifies it as `account_blocked`, which is **not** definitive — another account is the remedy;
   - stops probing the remaining endpoints for that request (the ban is not channel-specific);
   - marks the account `invalid` and records the appeal form in `lastError`, so it leaves the rotation instead of burning a failover slot on every later turn;
   - answers `403` with code `accounts_blocked` and the appeal link when **every** account of the pool is blocked, instead of blaming the requested model.

   **To unblock:** submit the appeal at the `appeal_url`, and once Google reinstates the account
   call `POST /admin/accounts/<id>/onboard` for it — a completed onboarding resets the status to
   `active` and puts the account back in the rotation, without a new login. If Google still
   refuses, the next generation answers `403` and the block is recorded again.

   The quota summary keeps working while the account is blocked (the block applies to
   generation only), so `/admin/accounts/quota` still reads a healthy-looking quota for an
   account that cannot serve a single request. `status` and `lastError` are the fields that
   tell the two apart.

### Resuming onboarding

`POST /admin/accounts/:id/onboard` continues onboarding for an account that is already
registered. It is idempotent and cheap to repeat: on an account that already has a project
it is a single re-read, and it never calls `onboardUser` for one that does.

```bash
curl -s -X POST http://127.0.0.1:3000/admin/accounts/account-3f2a91bc77de0d14/onboard \
  -H "Authorization: Bearer $API_KEY"
```

| Answer | `onboarding.status` | Meaning |
|---|---|---|
| `200` | `active` | Google assigned the companion project. `account.projectId` is set, `status` is `active`, the account is back in the rotation, prior runtime model denials are cleared, and the model catalog was seeded from it. |
| `200` | `validation_required` | Google still wants the browser step. The body carries `onboarding.validationUrl` and `onboarding.reason` (`null` when the backend sent none). Complete it and call again. |
| `502` | `failed` | No endpoint answered, or onboarding exhausted its polls — `onboarding.code` is `no_endpoint` or `no_project`. The account stays registered; retry later. |
| `404` | — | Unknown account id. |

`200` for `validation_required` is deliberate: the account is in a state you can act on, and
the call itself did not fail.

Provisioning state is never half-written. `projectId` is set only on success; until then the
account reads `status: "invalid"` with `statusKind` = `onboarding_pending` (Google assigned no
project) or `validation_required` (Google wants the browser step), which keeps it out of the
rotation and out of the refresh loop. `POST /admin/accounts/:id/refresh` answers `400` for
those accounts and names the endpoint to call instead.

### Error responses from this flow

| Response | Meaning |
|---|---|
| `500` + "ANTIGRAVITY_CLIENT_ID and ANTIGRAVITY_CLIENT_SECRET are required" | `ANTIGRAVITY_CLIENT_ID` / `_CLIENT_SECRET` missing from the process environment |
| `400` `callbackUrl is required` | Empty or absent body field |
| `400` `callbackUrl is not a valid URL` | Not parseable as a URL — usually a bare query string instead of the full URL |
| `400` `callbackUrl is missing code or state` | URL parsed, but one of the two query parameters is absent |
| `400` `state is unknown or expired; restart the login` | The `state` was already consumed, never existed, or passed its 5-minute TTL |
| `202` + `onboarding.validationUrl` | Google requires terms acceptance or verification. The account is registered but not provisioned: open the URL, complete it, then call `POST /admin/accounts/<id>/onboard`. |
| `400` `loadCodeAssist returned no projectId` | Onboarding ran but Google assigned no companion project. The account stays registered with `statusKind: "onboarding_pending"`; retry with `POST /admin/accounts/<id>/onboard`. |
| `400` `Account has no projectId yet…` (from `/refresh`) | The account has not finished onboarding. Provisioning owns it until it has a project; use `/onboard`. |

---

## Account lifecycle

Every route below requires `Authorization: Bearer $API_KEY`. Replace
`account-3f2a91bc77de0d14` with an id from the listing.

### List the pool

```bash
curl -s http://127.0.0.1:3000/admin/accounts -H "Authorization: Bearer $API_KEY"
```

```json
{
  "accounts": [
    {
      "id": "account-3f2a91bc77de0d14",
      "email": "hudson@gmail.com",
      "projectId": "aicode-consumers",
      "status": "active",
      "paidTier": { "id": "g1-pro-tier", "name": "Google AI Pro" },
      "cooldownUntil": null,
      "cooldownResetsIn": null,
      "lastError": null,
      "enabled": true,
      "priority": 0,
      "createdAt": "2026-10-13T20:43:00Z",
      "lastUsedAt": "2026-10-13T21:11:52Z"
    }
  ]
}
```

No token field is ever serialized on any account response — `refreshToken` and
`accessToken` exist only in the SQLite file.

### Inspect one account

```bash
curl -s http://127.0.0.1:3000/admin/accounts/account-3f2a91bc77de0d14 \
  -H "Authorization: Bearer $API_KEY"
```

Returns `{ "account": { … }, "groups": [ … ] }`, where each group is
`{ name, description, fetchedAt, buckets }` and each bucket is
`{ name, bucketId, window, remainingPercent, remainingFraction, windowElapsedPercent, pacingDeficit, resetAt, resetsIn, description }`.

`windowElapsedPercent` is the integer share of the bucket's window already elapsed, and
`pacingDeficit` is the window's elapsed fraction minus the consumed fraction (positive means
behind pace). Per bucket `pacingDeficit` is an input to the ranking, not the rank itself: the
selector scores an account by the **minimum deficit across the requested model's family
windows**, so one fresh window cannot hide a nearly spent sibling. Both fields are `null`
when `resetAt` or the window is unknown.

The group view is the backend's own: **Gemini Models** and **Claude and GPT models**, each
split into a weekly and a five-hour window. Within a group, models share both windows, and
quota is consumed in proportion to the cost of the tokens — so the same quota lasts longer
with shorter tasks or a more cost-effective model. The five-hour window smooths out
aggregate demand so capacity is distributed fairly across all users; the weekly window is
tied to your tier.

All dates are ISO 8601 in UTC. `resetAt` is the authoritative instant.

### Park an account without deleting it

Disabling keeps the tokens and history but removes the account from rotation:

```bash
curl -s -X PATCH http://127.0.0.1:3000/admin/accounts/account-3f2a91bc77de0d14 \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"enabled": false}'
```

### Pin a preferred account

Explicit `priority` outranks quota in the ordering, so this is how you make one account
be tried first:

```bash
curl -s -X PATCH http://127.0.0.1:3000/admin/accounts/account-3f2a91bc77de0d14 \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"priority": 10}'
```

Both fields are optional and independent; send one or both. An unknown id returns `404`.

Negative priorities work in reverse to keep an account in reserve. Setting `{"priority": -1}`
on an account that holds exclusive models keeps shared models on `priority: 0` accounts while
exclusive models still route directly to it regardless of pool size (`MAX_FAILOVER_ATTEMPTS`),
because accounts without access to the resolved model are filtered out before priority ranking.

### Refresh one account's quota

Forces a token refresh if needed, re-reads the catalog, clears any temporary runtime model
denials (`404` / `403 license`) for that account, and rewrites its quota snapshot (automatic
background refreshes keep active runtime denials in place until `MODELS_TTL_MS` expires):

```bash
curl -s -X POST http://127.0.0.1:3000/admin/accounts/account-3f2a91bc77de0d14/refresh \
  -H "Authorization: Bearer $API_KEY"
```

### Resume onboarding

Registers nothing new — it finishes provisioning for an account that already exists, and it
is the way back from `validation_required` and `onboarding_pending` without a new login:

```bash
curl -s -X POST http://127.0.0.1:3000/admin/accounts/account-3f2a91bc77de0d14/onboard \
  -H "Authorization: Bearer $API_KEY"
```

`200` with `onboarding.status: "active"` (project assigned, account back in rotation) or
`"validation_required"` (still wants the browser step; the body carries
`onboarding.validationUrl`); `502` with `"failed"` when no endpoint answered or the polls ran
out. The full contract is under
[Resuming onboarding](#resuming-onboarding) in the login walkthrough.

### Recheck an account the upstream refused

A blocked account is invisible to every automatic path: while `invalid` it is never
selected, the quota refresh keeps succeeding for it (measured during the 2026-11-05
incident: 945 refreshes per banned account), and `countTokens` does not cross the ToS gate
(it answers `200` for a blocked account while `generateContent` answers `403`). The only
cheap way to learn whether Google reinstated it is to ask for one token:

```bash
curl -s -X POST http://127.0.0.1:3000/admin/accounts/account-3f2a91bc77de0d14/recheck \
  -H "Authorization: Bearer $API_KEY"
```

```json
{
  "account": { "status": "active", "state": "active", "usable": true, "statusKind": null, "lastError": null },
  "probe": { "ok": true, "status": 200, "kind": null, "message": null, "appealUrl": null }
}
```

A served probe (`probe.ok: true`) clears the block (`status: active`, `statusKind: null`),
**re-enables the account**, and clears any temporary runtime model denials for it, because
a disabled account makes no request and therefore cannot have gained the block while parked:
the pair `disabled + tos_blocked` only comes from "the upstream blocked it, then I parked
it". A repeated refusal reapplies the block, with the appeal link in `lastError`, leaving
`enabled` and existing runtime model denials untouched. The probe never throws for an
upstream verdict — the verdict is the response.

### Inspect the whole pool's quota

```bash
curl -s http://127.0.0.1:3000/admin/accounts/quota -H "Authorization: Bearer $API_KEY"
```

```json
{
  "generatedAt": "2026-10-13T23:43:54Z",
  "accounts": [
    {
      "id": "account-492b954c1a93c92f",
      "email": "hmedeiros.tec@gmail.com",
      "projectId": "aicode-consumers",
      "status": "active",
      "paidTier": { "id": "g1-pro-tier", "name": "Google AI Pro" },
      "cooldownUntil": null,
      "cooldownResetsIn": null,
      "lastError": null,
      "enabled": true,
      "priority": 0,
      "createdAt": "2026-10-13T20:43:00Z",
      "lastUsedAt": "2026-10-13T21:11:52Z",
      "groups": [
        {
          "name": "Gemini Models",
          "description": "Models within this group: Gemini Flash, Gemini Pro",
          "fetchedAt": "2026-10-13T23:43:54Z",
          "buckets": [
            {
              "name": "Weekly Limit Remaining",
              "bucketId": "gemini-weekly",
              "window": "weekly",
              "remainingPercent": 99,
              "remainingFraction": 0.99093425,
              "windowElapsedPercent": 16,
              "pacingDeficit": 0.1516,
              "resetAt": "2026-10-19T20:43:54Z",
              "resetsIn": "5d 21h",
              "description": "You have used some of your weekly limit, it will fully refresh in 5 days, 21 hours."
            }
          ]
        }
      ],
      "quotaSummaryError": null
    }
  ]
}
```

The lean pool view (`GET /accounts/quota`) answers two separate questions per family:
`available` is measured usable capacity, while `availableAccounts` counts the accounts the
selector can route to right now — the two differ for a free-tier-only (unmeasured but
routable) pool, where `available` is false and `availableAccounts` is 1. A drained window
with future resets is neither: `available: false` and `availableAccounts: 0`.
`observedAt` is the oldest reading behind the aggregate, so staleness is explicit. Inside each
window, `remainingPercent` is the **pool mean** over the `measuredAccounts` reporting accounts,
`worstRemainingPercent` the **tightest account**, and `nextResetAt`/`resetsIn` when capacity
first replenishes. `remainingPercent` therefore differs from each account's own reading when
accounts are in different window phases; the detailed view carries the per-account numbers.
The mean assumes equal tier capacity (true for an all-Pro pool); mixed tiers would need
per-tier weights, which are not modeled.

Three things this payload cannot tell you on its own:

- **`resetsIn` is a snapshot, not a fact.** It is true only at the moment of the response;
  a client that stores the JSON and renders it later shows a stale value. Rely on `resetAt`,
  and use each group's `fetchedAt` for the age of the reading — `remainingFraction` and the
  bucket prose are as old as that timestamp.
- **The bucket and group order is the backend's**, weekly before five-hour and Gemini before
  Claude and GPT. Render the order you receive rather than assuming one.
- **`quotaSummaryError` says why there are no groups.** A `403 SUBSCRIPTION_REQUIRED` means
  the summary needs a paid subscription; the account itself still serves requests and stays
  in rotation, ordered after the accounts whose quota is measurable.

This is the data the selection order is built from, so it is the view to check when you
want to confirm the pool is actually being balanced by measured quota and window pace rather
than by round-robin.
A group appears only after a refresh has measured it, so a freshly added account shows
`groups: []` — with `quotaSummaryError` set when the backend refuses the summary, as it does
for a free-tier account — and is treated as *unknown* by the selector: sorted after the
measured accounts, not assumed full. Availability, quota groups and reset times are returned
by the service and differ per account.

### Date formats

One rule, two contracts:

- **The native surface — every `/admin/*` endpoint — returns ISO 8601 in UTC**, with a `Z`
  offset: `"2026-10-19T20:43:54Z"`. Cooldowns, `createdAt`, `lastUsedAt` and every quota
  `resetAt` follow it, and each carries its time remaining for reading at a glance —
  `resetsIn` on a quota bucket, `cooldownResetsIn` on a cooldown.
- **The OpenAI-compatible surface keeps the OpenAI contract.** `created` in
  `POST /v1/chat/completions` and its streaming chunks is a **Unix timestamp in seconds**,
  because that is what OpenAI specifies and what every OpenAI SDK parses
  (`new Date(created * 1000)`). It is not an inconsistency to be fixed — changing it would
  break the compatibility this surface exists to provide.

### Remove an account

Deletes the account, its quota rows, and its in-memory catalog and runtime model denials
(so any models exclusive to it leave `GET /v1/models` immediately):

```bash
curl -s -X DELETE http://127.0.0.1:3000/admin/accounts/account-3f2a91bc77de0d14 \
  -H "Authorization: Bearer $API_KEY"
```

```json
{ "removed": "account-3f2a91bc77de0d14" }
```

Removing the last account leaves `GET /v1/models` empty and chat requests answering `404`
(`model_not_found`) until another account is registered.

---

## Using it from an OpenAI client

The API speaks the OpenAI wire format, so existing clients work by changing the base URL
and the key. The SDK's `apiKey` carries **this wrapper's** `API_KEY`; upstream
authentication is the pool's business, so no extra header is needed.

### Python

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:3000/v1",
    api_key="your-wrapper-api-key",
)

response = client.chat.completions.create(
    model="gemini-3.8-flash",
    messages=[{"role": "user", "content": "Hello"}],
)
print(response.choices[0].message.content)
```

### Node

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:3000/v1",
  apiKey: process.env.API_KEY!,
});

const response = await client.chat.completions.create({
  model: "gemini-3.8-flash",
  messages: [{ role: "user", content: "Hello" }],
});

console.log(response.choices[0]?.message.content);
```

### Streaming

Real server-sent events. Every chunk carries `delta.role` on the first frame, and the
stream terminates with `data: [DONE]`:

```bash
curl -N -s http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini-3.8-flash","stream":true,"messages":[{"role":"user","content":"Count to three."}]}'
```

If a failure happens **after** the first byte has left, the error arrives as a
`data: {"error":{…}}` frame followed by an explicit `[DONE]`, so a client keyed on
`[DONE]` does not sit waiting on a truncated stream.

---

## Models and reasoning effort

Select a **public model id** and, optionally, a `reasoning_effort`. The wrapper resolves
the backend's runtime id and thinking budget itself, so the public ids survive the
backend renaming things underneath.

```bash
curl -s http://127.0.0.1:3000/v1/models -H "Authorization: Bearer $API_KEY"
```

```json
{
  "object": "list",
  "data": [
    {
      "id": "gemini-3.8-flash",
      "display_name": "Gemini 3.8 Flash",
      "object": "model",
      "owned_by": "antigravity",
      "context_length": 1048576,
      "max_model_len": 1048576,
      "max_output_tokens": 65536
    }
  ]
}
```

The list is the backend's own catalog, tracked per account and unioned across active
(`enabled && status !== "invalid"`) accounts: a model is advertised when any active account
reports it, and each id is one the backend can actually serve. Nothing is hardcoded, so a
model the backend newly offers becomes selectable without a release. Each non-empty catalog
refresh replaces that account's entries (an empty or failed refresh keeps its previous
entries, while an unrefreshed account stays in an `unknown` access state). Disabling,
invalidating, or deleting the sole account carrying a model removes it from `/v1/models`
immediately; re-enabling a disabled account restores its preserved catalog without waiting
for another upstream fetch.

Three fields come from the catalog rather than from us: `context_length` and `max_model_len`
from the model's input limit, `max_output_tokens` from its output cap. `display_name` is the
backend's label with its effort suffix removed. **It is a label, not a key**: the backend
gives several distinct models the same label, so two entries can share a `display_name` while
`id` stays unique. Key on `id`.

### Choosing how hard a model thinks

A model family exposes variants that differ only in how much reasoning they do — the same
`gemini-3.8-flash` exists as `-low`, `-medium` and `-high` upstream. `reasoning_effort`
selects between them: `off`/`minimal` take the lightest variant the family has, `low`,
`medium` and `high`/`xhigh` take the nearest to that level. Ties go **down**, and where a
family has nothing at or below the level you asked for, the nearest variant above it is used
rather than an error.

A family with a single variant resolves to it at every effort. That is why `claude-opus-4-6`
works even though the backend only lists it in its thinking form.

`reasoning_effort: "off"` also forces the thinking budget to zero, whatever the model's
default is.

An unrecognised `reasoning_effort` falls back to `off` rather than failing the request, so a
typo costs you thinking budget rather than an error.

`max_tokens` is clamped to the ceiling the backend accepts for the resolved model, so
asking for more than the model allows cannot produce a `400`.

### Per-account model access and runtime exclusions

Catalog visibility and request routing both check per-account access for the resolved
`runtimeModel`:

- **Variant pruning:** `GET /v1/models` hides a public model if every active account either
  lacks or has runtime-denied all of its variants. While at least one variant remains
  reachable on an active account, the public model stays listed with its variants intact;
  requesting an effort whose resolved `runtimeModel` is absent or denied across every active
  account returns `404` (`model_not_found`) instead of silently downgrading to another variant.
- **Capable routing first:** Requests only route to active accounts whose discovered catalog
  includes the resolved `runtimeModel` (`confirmed`) or whose catalog has not been read yet
  (`unknown`, ranked behind confirmed accounts), before `priority` and `MAX_FAILOVER_ATTEMPTS`
  apply. See [How load balancing works](#how-load-balancing-works).
- **Runtime `404` / `403 license` exclusions:** When the upstream rejects
  `(account, runtimeModel)` with `404` (`model_not_found`) or `403` (`license`), that pair
  is excluded for `MODELS_TTL_MS` (default 4 hours) without changing the account's `status`,
  `enabled` flag, or cooldowns. Request payload errors (`400`) never record an exclusion.
  Exclusions expire after `MODELS_TTL_MS` or are cleared early by
  `POST /admin/accounts/:id/refresh`, `POST /admin/accounts/:id/recheck` (when
  `probe.ok` is `true`), or `POST /admin/accounts/:id/onboard` (when onboarding finishes
  `active`).

---

## Tool calling

Tools use the OpenAI function shape. Set `tool_choice` to `"required"`, to
`{"type":"function","function":{"name":"…"}}`, or to `"none"`.

> **`tool_choice` is emulated, not native.** The backend accepts its own
> `functionCallingConfig.mode` field and then ignores it — `AUTO`, `NONE` and `ANY` were
> measured to behave identically, and `NONE` still called the tool. The wrapper therefore
> expresses your intent in the prompt. It also means `none` is a strong request, not a
> guarantee: a model that ignores the instruction can still emit a call.

```bash
curl -s http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-3.8-flash",
    "tool_choice": "required",
    "tools": [{
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "Current weather for a city",
        "parameters": {
          "type": "object",
          "properties": {"city": {"type": "string"}},
          "required": ["city"]
        }
      }
    }],
    "messages": [{"role": "user", "content": "What is the weather in Paris?"}]
  }'
```

The response carries `finish_reason: "tool_calls"` and a `tool_calls` array. Send the
result back on the next turn:

```bash
curl -s http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-3.8-flash",
    "tools": [{
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "Current weather for a city",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}
      }
    }],
    "messages": [
      {"role": "user", "content": "What is the weather in Paris?"},
      {"role": "assistant", "content": null, "tool_calls": [
        {"id": "call_1", "type": "function", "function": {"name": "get_weather", "arguments": "{\"city\":\"Paris\"}"}}
      ]},
      {"role": "tool", "tool_call_id": "call_1", "name": "get_weather", "content": "{\"temp_c\":18}"}
    ]
  }'
```

> [!IMPORTANT]
> **`thoughtSignature` handling is automatic.** Gemini tool calls come back with an extra
> `thoughtSignature` field on each tool call — the continuity token for the exchange, and
> the upstream rejects a history whose calls are unsigned. OpenAI-compatible clients drop
> the field when echoing the assistant turn back, so the wrapper remembers signatures by
> call id and re-attaches them itself. A call whose signature is unrecoverable — made
> before a server restart, or through the Claude/GPT bridge, which signs nothing — is
> downgraded to an equivalent text turn: the conversation keeps working at some fidelity
> cost. Echoing the assistant message back verbatim, signature included, still helps for
> calls the bank does not know (after a restart); the bank takes precedence over the echo
> otherwise.

Tool schemas are encoded per model family, because the backend requires different shapes:
Gemini receives full JSON Schema, while Claude and GPT-OSS receive the legacy
`parameters` field restricted to the allowed subset. The reason is failure mode — with the
legacy field an invalid schema is rejected outright, whereas the other path was measured
to accept the request and then silently not call the tool.

---

## Web search grounding

The wrapper supports **direct Google Search Grounding** within `POST /v1/chat/completions`. Upstream Google Antigravity autonomously evaluates whether real-time information is needed, queries Google Search servers internally in real time, and synthesizes an up-to-date answer accompanied by web citations — without requiring external scraping tools or third-party search API keys.

### Enabling search

Pass `web_search: true` or `web_search_options: {}` in the chat request body:

```bash
curl -s http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-3.5-flash-lite",
    "messages": [{"role": "user", "content": "Quem venceu o Prêmio Nobel de Literatura em 2024?"}],
    "web_search": true
  }'
```

To enable Google Search Grounding globally for all Gemini chat requests by default without client changes, set `ANTIGRAVITY_SEARCH_AUTO=true` in your environment.

### Citations and Grounding Metadata

1. **Markdown Citations Footer:** When web searches occur, the wrapper appends a deduplicated Markdown citations section (`### Fontes consultadas` or localized per `APP_LOCALE`) at the end of the text response, using official Google Vertex AI Search secure redirect links:
   ```markdown
   O Prêmio Nobel de Literatura de 2024 foi concedido à escritora sul-coreana Han Kang...

   ---
   ### Fontes consultadas
   - [nobelprize.org](https://vertexaisearch.cloud.google.com/grounding-api-redirect/...)
   - [globo.com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/...)
   ```
2. **Streaming Support:** In streaming mode (`stream: true`), text tokens stream in real time. When generation ends, the citations block is delivered as an extra text delta chunk before `finish_reason: "stop"`, followed by structured `grounding_metadata` attached to the final SSE chunk delta.
3. **Structured Metadata:** For programmatic consumers, `choices[0].message.grounding_metadata` (non-stream) and `choices[0].delta.grounding_metadata` (stream final chunk) contain:
   ```json
   {
     "webSearchQueries": ["Nobel de Literatura 2024 vencedor"],
     "sources": [
       { "title": "nobelprize.org", "url": "https://vertexaisearch.cloud.google.com/grounding-api-redirect/..." }
     ]
   }
   ```
4. **Coexistence with Function Calling:** Custom client tools (`tools: [...]`) and `web_search: true` coexist seamlessly. Upstream runs web grounding internally and emits `tool_calls` only for your custom declared functions.
5. **Model Support:** Search grounding is supported on Gemini models (`gemini-3.8-flash-*`, `gemini-3.5-flash-*`, `gemini-2.5-flash-*`, `gemini-3-flash`). If `web_search: true` is passed to Claude or GPT-OSS models, the request completes normally and a non-fatal diagnostic warning is emitted in the `warnings[]` array.

---

## Image generation

The wrapper implements the standard OpenAI image generation endpoint `POST /v1/images/generations`, backed by the private upstream `gemini-3.1-flash-image` model.

### Basic usage

```bash
curl -s http://127.0.0.1:3000/v1/images/generations \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "A futuristic cyberpunk city bathed in neon lights at dusk, cinematic 4k",
    "size": "1024x1024",
    "response_format": "b64_json"
  }'
```

```json
{
  "created": 1729285000,
  "data": [
    {
      "b64_json": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBD...",
      "revised_prompt": "A futuristic cyberpunk city bathed in neon lights at dusk, cinematic 4k"
    }
  ]
}
```

### Models and parameters

- **Model:** Accepts `gemini-3.1-flash-image` (default when `model` is omitted). Other model names return HTTP 400 because Google Antigravity only supports image synthesis on this dedicated model.
- **Aspect Ratio & Size:** Standard OpenAI `size` strings are translated automatically into upstream aspect ratios:
  - `"1024x1024"`, `"512x512"`, `"256x256"`, `"square"`, or omitted &rarr; `1:1`
  - `"1024x1792"`, `"720x1280"`, `"portrait"` &rarr; `9:16`
  - `"1792x1024"`, `"1280x720"`, `"landscape"` &rarr; `16:9`
  - Unrecognized sizes fall back to `1:1` with a non-fatal warning.
- **Multiple Images (`n`):** Accepts `n` between `1` and `4` (default `1`). Images are generated sequentially across eligible accounts in the pool.
- **Delivery Formats (`response_format`):**
  - `"b64_json"` (default): Returns base64 JPEG data directly in `data[].b64_json`.
  - `"url"`: Returns an RFC 2397 Data URI in `data[].url` (`data:image/jpeg;base64,...`), providing instant preview and download compatibility in web UIs without external S3/GCS hosting.
- **Account Pool & Failover:** Image generation participates in pool load balancing against the Gemini quota bucket (`gemini-5h` / `gemini-weekly`) and follows the same per-account model access and runtime exclusion rules for `gemini-3.1-flash-image`: only accounts whose catalog includes `gemini-3.1-flash-image` (or unrefreshed accounts, ranked behind confirmed ones) are selected, and upstream `404` / `403 license` rejections exclude `(account, "gemini-3.1-flash-image")` for `MODELS_TTL_MS` without changing account status or cooldowns. Automatic failover walks capable accounts on HTTP 429/5xx and per-account `404`/`403 license` rejections; a quota or throttle failure benches the `gemini-` family only, never the whole account, and a `429` with no reset hint belongs to the request so it fails over without cooling anything (see [Cooldowns are per (account, scope, kind)](#how-load-balancing-works)). When no candidate can serve the request without calling a capable upstream, the route answers `404` (`model_not_found`) if active accounts lack or denied `gemini-3.1-flash-image`, `429` (`rate_limit_error`) if capable accounts exist but are all cooling or out of quota, and `400` (`invalid_request_error`) if the active pool is empty.
- **Safety Handling:** When a prompt violates upstream content policies, the service immediately returns HTTP 400 `invalid_request_error` with `code: "content_policy_violation"` without burning pool quota or failing over to subsequent accounts.

### Using with the OpenAI Python SDK

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:3000/v1",
    api_key="your-wrapper-api-key",
)

response = client.images.generate(
    model="gemini-3.1-flash-image",
    prompt="A cozy cabin in a snowy pine forest at sunrise",
    size="1024x1024",
    response_format="b64_json",
)

image_base64 = response.data[0].b64_json
```

---

## Configuration

All configuration is environment variables. Names are listed in `.env.example`; no secret
is embedded in the code.

| Variable | Default | Description |
|---|---:|---|
| `API_KEY` | required | Ingress credential; `Bearer` on **every** route |
| `HOST` / `PORT` | `0.0.0.0` / `3000` | Bind address and port |
| `DB_PATH` | `./data/antigravity.db` | SQLite file (in the container: `/app/data/antigravity.db`) |
| `ANTIGRAVITY_CLIENT_ID` | — | OAuth client id (required) |
| `ANTIGRAVITY_CLIENT_SECRET` | — | OAuth client secret (required) |
| `ANTIGRAVITY_BASE_URL` | — | Override the upstream base; `https` only, host must be `*.googleapis.com` |
| `ANTIGRAVITY_USER_AGENT` | — | Override the whole request fingerprint (wins over the five parts below) |
| `ANTIGRAVITY_SUBCLIENT` | `cli` | Second segment of the fingerprint (the client passes `cli` or `hub`) |
| `ANTIGRAVITY_CLIENT_VERSION` | resolved at publish (`1.5.9`) | Client version the fingerprint claims |
| `ANTIGRAVITY_CLIENT_BUILD` | resolved at publish (`1021519450`) | Client `cl` (the language server's `--stamp` value) |
| `ANTIGRAVITY_AUTH_METHOD` | `consumer` | Last segment of the fingerprint |
| `COMPATIBILITY` | `on` | Compatibility rules for upstream refusals: `on` (apply, default), `log` (report only) or `off` |
| `ANTIGRAVITY_UA_PRODUCT` | `antigravity` | First segment of the fingerprint |
| `ANTIGRAVITY_SEARCH_AUTO` | `false` | Enable Google Search Grounding by default on all Gemini chat requests |
| `UPSTREAM_TIMEOUT_MS` | `120000` | Upstream request timeout |
| `STREAM_HEADER_TIMEOUT_MS` | `180000` | Deadline for the stream's response headers |
| `STREAM_STALL_TIMEOUT_MS` | `120000` | Deadline for silence mid-stream |
| `QUOTA_REFRESH_TTL_MS` | `300000` | Quota snapshot TTL |
| `MODELS_TTL_MS` | `14400000` | Model catalog refresh interval and per-account runtime model exclusion TTL (4 hours) |
| `COOLDOWN_TRANSIENT_MS` | `60000` | Default cooldown for a throttle the backend did not time |
| `COOLDOWN_QUOTA_MS` | `300000` | Default cooldown for a quota wall that named no reset time |
| `LOAD_BALANCE_STRATEGY` | `pace-deficit` | Account ranking strategy within each priority tier |
| `MAX_FAILOVER_ATTEMPTS` | `3` | Ceiling on accounts tried per request |
| `BODY_LIMIT_BYTES` | `33554432` | Max request body in bytes before a `413`; raise it for very large turns |
| `LOG_LEVEL` | `info` | Logger level. `info` shows one summary line per request; `debug` adds the per-attempt trace |
| `APP_LOCALE` | `en-US` | Locale for the messages the API returns; an unknown value falls back to `en-US` |

`ANTIGRAVITY_BASE_URL` is deliberately restrictive: it accepts only `https` URLs on a
Google APIs host. That guard exists so a poisoned value cannot be used to exfiltrate the
bearer token to an arbitrary server.

### Reading the logs

The service logs to stdout as JSON. Every line of one request carries the same Fastify
`reqId`, so a whole turn can be pulled out of the terminal with `jq`:

```bash
# everything that happened to one request
node dist/server.js 2>&1 | jq 'select(.reqId=="req-9")'

# every request that ended in an upstream rejection, with its cause
... | jq 'select(.msg=="upstream rejected") | {reqId, status, kind, endpoint}'

# the reason a 404/503 was returned, naming the model and the accounts tried
... | jq 'select(.msg=="all accounts failed" or .msg=="turn rejected")'
```

The lines worth knowing:

| Line | Level | What it tells you |
|---|---|---|
| `chat request` | debug | The model, stream flag, message and tool counts of an incoming turn |
| `model not in catalog` | warn | A `404` because the requested id is unknown to the pool's catalog |
| `turn candidates` | debug | The accounts the selector offered, in order, before the pool is tried |
| `account attempt` | debug | Each account the runner tries |
| `upstream attempt` / `upstream rejected` | debug / warn | Each endpoint call and the classified cause of a rejection |
| `account failure` | warn | Why one account was dropped — `kind`, upstream `status`, and the state change (`action`) |
| `turn rejected` | warn | Every account agreed on a definitive error (e.g. a model none of them has) |
| `all accounts failed` | warn | The pool exhausted; names the model and each account's failure kind |
| `chat completed` / `chat failed` | info / warn | The outcome of a turn — model, the account that served it, tokens, elapsed time |
| `request unauthorized` | warn | A `401` from a missing or wrong bearer |
| `request failed` | warn | A Fastify error it handled — most importantly the **`413`** for an oversized body |

Prompt and completion content is never logged, and upstream error detail is passed
through `redact()`, so tokens cannot reach a log line.

---

## How load balancing works

Account selection happens **before** the stream starts, as a pure function over a snapshot
of the pool. Eligibility and priority are orthogonal to the ranking strategy:

1. **Filter** — keep only accounts that have a `projectId`, are `enabled`, are not
   `invalid`, have positive, unknown, or expired-zero quota for the requested family, are not
   waiting on an active cooldown for `*` or the requested model family (see below), and are
   not `"denied"` for the resolved `runtimeModel` (absent from a discovered catalog or
   excluded by a runtime `404` / `403 license` rejection).
2. **Partition by catalog confirmation** — confirmed accounts (whose catalog includes the
   resolved `runtimeModel`) always precede unrefreshed accounts (`unknown`, whose catalog has
   not been read yet) before `priority` or any ranking strategy runs.
3. **Priority within each partition** — within each partition (`confirmed`, then `unknown`),
   explicit `priority` sorts highest-first ahead of any strategy score. This is how you promote
   an account whose quota cannot be measured, or reserve an account that holds exclusive models
   by setting `priority: -1`: shared models stay on `priority: 0` accounts while exclusive
   models still route directly to it regardless of pool size (`MAX_FAILOVER_ATTEMPTS`),
   because accounts lacking the resolved `runtimeModel` were already filtered out in step 1.
4. **Strategy within a priority** — `LOAD_BALANCE_STRATEGY` selects how eligible accounts
   inside each priority tier are ranked:
   - `pace-deficit` *(default)* — accounts with measured, positive quota and at least one
     normalizable window rank by **pace score**: the **minimum deficit across the requested
     model's group windows**, where a window's deficit is `elapsed fraction − consumed fraction`
     and the elapsed fraction comes from `resetAt`. The highest score comes first, meaning
     the account furthest behind its own window's linear pace. Scores within
     `PACING_TOLERANCE` (0.02) of the best form a band ordered by oldest `lastUsedAt`, then
     by `id`, so concurrent requests rotate instead of herding on one account. Below every
     scored account in the same priority, a positive-quota account with no normalizable
     window falls back to descending remaining quota, followed by unknown quota (free-tier
     or failed refresh) and expired zero quota.
   - `quota-first` — ranks positive-quota accounts by descending remaining quota, followed
     by unknown quota and expired zero quota (tie-broken by `lastUsedAt`, then `id`).
   - `least-busy` — ranks by fewest active in-flight requests (`acquireInFlight`), breaking
     ties by `paceScore` descending, then `lastUsedAt` and `id`.
   - `round-robin` — deterministic per-family cursor rotation (`gemini-`, `3p-`, `*`) over
     accounts sorted by `id`.
   - `weighted-random` — weighted sampling without replacement using remaining quota as
     weight (`0.1` fallback for unknown or expired-zero quota).
5. **Failover ceiling** — `MAX_FAILOVER_ATTEMPTS` (default `3`) caps how many surviving
   capable candidates are tried per request in both chat turns and image generation; excluded
   accounts do not consume attempts.

**Cooldowns are per (account, scope, kind).** A cooldown is not a flag on the account: it
is a row saying *which* family is waiting, *why*, and *until when*.

- **Scope** is `*` (the whole account) or a family bucket prefix: `gemini-` for the Gemini
  models, `3p-` for Claude and GPT. A drained `gemini-` family leaves `3p-` serving. A
  model whose family has no group (`*` is the only scope that applies) is benched only by
  an account-wide cooldown.
- **Kind** is the failure that produced it, and the policy is declarative:

  | kind | scope | threshold | default duration |
  |---|---|---|---|
  | `quota` | family | 1 | `COOLDOWN_QUOTA_MS` (5 min) |
  | `transient_rate_limit` | family | 1 | `COOLDOWN_TRANSIENT_MS` (60 s) |

  Every other kind produces no cooldown: a dead token, a verification demand, a TOS block
  and a definitive refusal are not waits.
- **Attribution.** A `429` that names a reset (`Resets in 30s`, a `RetryInfo.retryDelay`, a
  `quotaResetDelay`) is the account's: the backend timed *this* account's wait, so it is
  benched for the duration it gave. A `429` with no hint is the request's — the same body
  answers for every account, as measured on 2026-11-15 — and it changes nothing.
- **Success ends the wait.** A turn served by an account clears that family's cooldown, so
  an account that recovered early is back in rotation instead of waiting out the clock.

`status`, `cooldownUntil` and `statusKind` on the account are a **projection** of the
widest active cooldown; the table is the source of truth. `GET /admin/accounts` also lists
the rows themselves under `cooldowns`, each with its scope, kind, `until` and `resetsIn`.

**The single-eligible-account exception.** When no account can serve a family, the selector
admits the ones excluded *only* by an active throttle (never by a quota wall, denied model
access, or another disqualification) — a 30 s wait may already be over, and a lone candidate
is better than an exhausted pool. `orderFor` logs `cooldowns relaxed` at `debug` when it
happens.

**An unattributed `429` does neither, and is not retried on the same account.** Throttling
that carries no wall signal — pressure on the backend, not an exhausted quota — leaves the
account untouched: no cooldown, no second call. The request moves to the next account. If
that account answers with the *same* refusal, the verdict belongs to the request and not to
the pool: the runner stops there and answers `400` with code `upstream_refused_request`,
quoting the upstream, because an unchanged payload would fail identically. Measured
2026-11-15: one literal string inside a client's system instruction answered
`429 RESOURCE_EXHAUSTED` on every account, which the old retry-plus-failover turned into six
upstream calls and a `pool out of quota` the client then retried.

**Failover only before the first byte.** The selector returns the whole ordered list and
the transport walks it. While nothing has been written to the client, a recoverable
failure (`429`, `401` after a refresh attempt, `5xx`, timeout) simply moves to the next
account, and the failed account's state is updated so the next request skips it. When every
candidate is exhausted the answer depends on why they failed: if all of them hit a quota or
rate-limit wall, or every capable account is cooling (measured only across accounts not
excluded for that model), chat returns `400` (a retryable `5xx` kept the client re-issuing in
a loop); a mixed or server-side failure keeps `503`. Either way the body carries each
account's reason, with no token in the message.

A model absent from the active catalog union, or whose resolved `runtimeModel` is absent or
runtime-denied across every active account, is rejected immediately with `404`
(`model_not_found`) without touching upstream. When an upstream attempt returns `404`
(`model_not_found`) or `403` (`license`) — for example on an unrefreshed account — endpoint
fallback stops on that account, `(account, runtimeModel)` is excluded for `MODELS_TTL_MS`
(4 hours) without changing account status or cooldowns, and failover moves to the next
capable account. If every tried account answers with the same definitive error, that error
is returned rather than a pool failure, and subsequent requests skip the excluded accounts
(returning `404` `model_not_found` directly once none remain). Payload errors (`400`
`client_error`) never record an exclusion.

---

## Security and operations

### The account database holds long-lived credentials

The SQLite file at `DB_PATH` stores **real Google refresh tokens**. Treat it as sensitive
material:

- It is created with mode `0600`, and the WAL sidecars (`-wal`, `-shm`) are forced to the
  same mode — they hold token plaintext while the connection is open.
- Do not commit it, do not copy it into an image layer, do not share it.
- The compose file keeps it on a named volume (`antigravity-data`) so it lives outside the
  container filesystem and stays under the operator's control.

Backups of that file are backups of your Google credentials. Encrypt them accordingly and
delete them when you revoke an account.

### Protect `/admin`

`/admin` creates and deletes accounts holding Google refresh tokens, and it sits behind the
same single shared `Bearer` credential as everything else — no scoping, no second factor.
Exposed to the internet, one leaked key lets someone register accounts in your pool or
delete yours.

Publish only `/v1/*` if the deployment is reachable from outside. Reach `/admin` over a
private network, an allowlist of source addresses, or not at all.

### Token containment

Tokens are not serialized by any route — the admin surface has a single public-view mapper
with no bypass path, and error messages pass through a redactor that strips Google token
shapes. Accounts are identified to callers by id and email only.

### The request fingerprint

Requests carry the Antigravity CLI's `User-Agent`. This is **required, not cosmetic**: a
request without it is answered `403 "You do not have a valid license of this product."`
The backend licenses access by client identity, so the fingerprint is what makes the
signed-in account's entitlement apply. `ANTIGRAVITY_USER_AGENT` overrides it if you need
to pin a different one.

The value is built, not pinned, because both moving parts belong to the client. Captured
from the installed CLI on 2026-11-14:

```text
antigravity/cli/1.5.9 (aidev_client; os_type=darwin; arch=arm64; cl=1021519450; auth_method=consumer)
```

The shape is `<product>/<subclient>/<version> (aidev_client; os_type=…; arch=…; cl=…; auth_method=…)`.
`os_type` and `arch` come from the running process (the client is a Go binary and writes
`darwin`/`linux`/`windows` and `arm64`/`amd64`), so they follow the host instead of the
`linux`/`armd64` pair an older release hardcoded.

`version` and `cl` follow the client's release, which moves on its own: the CLI self-updated
1.4.6 → 1.5.3 inside one session (`cl` 1005129088 → 1016078699), and stood at 1.5.9 /
1021519450 five days later. Pinning them in code therefore goes stale silently, so the
publish workflow resolves both from public sources before building:

```text
GET  <updater>/manifests/linux_amd64.json   -> { version, url, sha512 }
GET  <url>                                  -> client tarball (one file: antigravity)
sha512 must match; `cl` is read from the binary
```

`scripts/client-identity.mjs` implements that, and the result reaches the image as
`ANTIGRAVITY_CLIENT_VERSION` / `_BUILD` build args (also recorded in the image labels). The
script refuses an empty extraction and refuses a `cl` that does not move forward, so a
manifest or binary-layout change fails the build instead of publishing a stale identity.
`ANTIGRAVITY_CLIENT_VERSION` / `_BUILD` in the environment still win, which is the emergency
override. The `cl` extraction is a heuristic validated against the two versions whose UA was
observed; the definitive check remains running the client once and reading the header.

### Compatibility rules

Some refusals are about the *shape* of the request, not about the account or the model.
Measured 2026-11-15, driving the service with opencode: a `systemInstruction` containing the
literal `tools.opencode.session_move` answered `429 RESOURCE_EXHAUSTED` on every account,
while the same text in the user role and 80k characters of neutral text answered `200`. The
upstream status is the throttling one, so the pool first read it as quota and burned three
accounts per request.

Measured 2026-11-18 on `gemini-4-hydrogen-sonar`: the sentence
`You are Codex, an agent based on GPT-5.` inside a **user message** answered the same
`429 RESOURCE_EXHAUSTED` on two accounts, with quota at 88%/92%, a 240k-token neutral prompt
and the same request without the sentence all answering `200`. The scanner inspects content,
not only the system instruction, so relocating the role cannot repair that case.

`src/lib/chat/compatibility.ts` holds the rules that bridge that: each one names the measured
literal, its scope (`systemInstruction` or `content`), the action, the evidence and the date
it was measured. Two actions exist:

- `relocate-system-to-first-user` — moves the system text, verbatim, into the first user turn
  (measured to be accepted);
- `mask-literal` — rewrites the matched literal in place with the rule's replacement. No
  zero-width trick: the upstream strips those characters before matching.

`COMPATIBILITY` selects the mode:

- `on` (default) — applies the first matching rule. The log records
  `compatibility rule applied` with the rule id and size, and the response carries a
  `warnings` entry (`field: "system_instruction"` for a relocation, `field: "content"` for a
  mask);
- `log` — reports `compatibility rule matched` and changes nothing; kept as a forensic tool;
- `off` — no rule is evaluated.

The default is `on` because the failure mode of a defeated or wrong rule is the same visible
refusal the request would get without any rule — there is no silent corruption to guard with
a measurement phase. When a request is refused *after* a rule applied, the refusal log carries
`compatRules`, so a defeated mask is attributable at debug time.

Adding a rule without a fresh measurement is how a fix becomes a different symptom.

### Conversation identity

The client does not mint a fresh identity per request. Captured from the CLI on the same
date, one conversation keeps one `cascade_id` and one `trajectory_id`, reuses the same
`sessionId`, and only advances the step:

```json
"labels": {
  "cascade_id": "1aaf4873-…", "root_cascade_id": "1aaf4873-…",
  "trajectory_id": "792c2922-…", "last_step_index": "0",
  "model_enum": "MODEL_PLACEHOLDER_M318",
  "request_id": "792c2922-…-0",
  "used_claude": "false", "used_claude_conservative": "false", "used_non_gemini_model": "false"
}
```

A second capture, of two consecutive turns (`agy -p …` then `agy -c -p …`), pins how the
three counters relate:

| | turn 1 | turn 2 |
|---|---|---|
| `labels.last_step_index` | `0` | `3` |
| `request_id` | `<trajectory>-0` | `<trajectory>-1` |
| `requestId` path segment | `…/1` | `…/4` |
| `last_execution_id` | absent | `91a5ced3-…` (a UUID) |

So the steps are **agent** steps, not turns: the second request starts after the first
turn's internal steps, while `request_id` counts requests and the URL carries
`last_step_index + 1`. `last_execution_id` names the previous request's execution and is a
fresh UUID, not a derived id.

The wrapper keys a conversation by its system instruction plus the first user message
(`src/lib/chat/identity.ts`), keeps the cascade, trajectory and session ids for that key,
and advances the step, the request counter and the execution id only after a turn finishes.
Because this gateway sees one API call per turn, its step advances by exactly one where the
client's advances by the number of internal agent steps; the shape (monotonic, URL =
`last_step_index + 1`, `request_id` on its own counter) is preserved, the absolute numbers
are smaller. `model_enum` comes from the catalog (`fetchAvailableModels` reports it per
model) instead of being guessed; when the catalog has no entry the label is omitted rather
than invented. The same key also pins the account: the account that served the previous turn
goes first, because one cascade arriving from several Google accounts is the one routing
shape a human cannot produce.

`thinkingConfig` follows the same rule: the client sends
`{"includeThoughts": true, "thinkingLevel": "HIGH"}` (levels `MINIMAL`/`LOW`/`MEDIUM`/`HIGH`,
protojson spelling), not a `thinkingBudget`. The level is derived from the variant's degree,
which was verified against the capture for `gemini-3.8-flash-high` → `HIGH`; a degree with no
verified mapping keeps the catalog's budget.

### Revoking access

To drop an account, `DELETE` it and revoke the grant at
[myaccount.google.com/permissions](https://myaccount.google.com/permissions). Deleting the
row alone leaves the refresh token valid at Google until the grant is revoked.

---

## Limitations

- **Failover is impossible mid-stream.** After the reply is hijacked and the first byte is
  written, the headers are on the wire and the account cannot change. If quota runs out
  during a generation, the failure becomes an error frame inside the stream followed by an
  explicit `[DONE]`.
- **The backend ignores `tool_choice`.** `none`, `required` and named-function modes are
  emulated by prompt instruction, not by a native mechanism — see
  [Tool calling](#tool-calling).
- **No stable contract.** This is an application's internal façade, not a public API.
  Backend changes can break it without notice, and model ids, quota grouping and reset
  behaviour are all server-reported and vary per account.
- **One pool, one provider.** Every account draws on the same backend, so there is no
  redundancy if the service itself is unavailable.
- **`content_filter` is reported for safety stops.** A reply blocked by safety or
  recitation policies returns that finish reason rather than a truncation.

Pairing with the running service's own requests, a good first check when something looks
wrong is the pool view — `GET /admin/accounts/quota` shows the quota the selector is
actually working from.

---

## Development

```bash
npm install
npm run dev        # watch mode
npm test           # vitest
npm run typecheck  # tsc --noEmit
npm run build      # emit dist/
```

The test suite never touches the network and never opens the real database, so a full run
leaves nothing behind. `docs/CURLS.md` holds ready-to-run requests for exercising the API
by hand.

---

## License

MIT. See [LICENSE](LICENSE).
