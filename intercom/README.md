<!--
SPDX-License-Identifier: AGPL-3.0-only
SPDX-FileCopyrightText: 2026 openEduSuite Contributors
-->

# intercom-service

> Betriebs- und Integrationsdokumentation (Englisch ist die Konvention für
> Codedsokumentation — diese Datei ist primär für Operator\*innen gedacht).

The **intercom service** (openEDU fork of Univention's intercom-service) is the
OIDC-authenticated reverse proxy / Backend-for-Frontend (BFF) of the openEduSuite
platform. It centralises browser-facing integration between the IdP and the
integrated applications: a user logs in once via OpenID Connect and the service
exchanges the session for per-application bearer tokens it attaches to proxied
requests.

## Purpose & position in the openEduSuite architecture

- **OIDC Relying Party (RP):** authenticates the user against the configured
  IdP (Keycloak) with an authorization-code flow (`openid offline_access`
  scopes) and keeps a Redis-backed session.
- **Reverse proxy / BFF:** each mounted path proxies to an upstream application
  and injects the OIDC token-exchange bearer token for that application:
  - **SOGo** groupware (CalDAV, CardDAV, mail) — `/sogo`
  - **ILIAS** LMS (REST API, file upload/download, B1 SSO bridge) — `/ilias`
  - **OpenCloud** (primary file service) — `/oc`, plus the generic
    `CLOUD_BACKEND`-switchable WebDAV proxy `/cloud/webdav`
  - **Nextcloud** (legacy compatibility) — `/fs` and `/nextcloud`
  - **Matrix** (Nordeck bot / bot bridge) — `/nob`
  - **XWiki** knowledge base — `/wiki`
- **Silent login helper:** `/silent` gives embedding applications (portal,
  clients) a non-interactive way to (re-)establish an intercom session inside
  an iframe and reports the result via `window.postMessage`.
- Integration apps that are not switched on answer `404` with a clear message
  instead of proxying (see the shared proxy base in `routes/base.js`).

The intercom service is often referred to in the deployment docs as the
ICS ("Intercom Service") and is the successor of the Univention
intercom-service deployed with openDesk CE. For its place in the platform
(component integration, silent-login flow, central navigation) see
[`docs/architecture.md`](../docs/architecture.md) and upstream's
[Intercom Service documentation](https://docs.software-univention.de/intercom-service/latest/index.html).

## Route map

All routes are mounted in `app.js`; each file under `routes/*.js` maps to one
entry below (helpers such as `routes/base.js` and `routes/ilias-remote-user.js`
do not mount a route). "Auth" describes the middleware stack in front of the
route from `app.js`.

| File | Method + path | Auth stance | Purpose |
|---|---|---|---|
| `backchannelLogout.js` | `POST /backchannel-logout` | **public**; the `logout_token` is itself verified (JWT signature + issuer + `maxTokenAge` via `INTERCOM_LOGOUT_TOKEN_MAX_AGE`), with in-process replay protection on the `jti` | Deletes the user's Redis session on IdP-initiated logout |
| `silent.js` | `GET /silent` | `attemptSilentLogin()` + access-token verify; no `requiresAuth` — answers even without a session | Reports whether a session exists to the embedding page via `postMessage` (`intercom-silent`, never `*` target) |
| `uuid.js` | `GET /uuid` | `requiresAuth` + ID-token verify | Returns the user-unique claim (`USER_UNIQUE_MAPPER`) |
| `navigation.js` | `GET /navigation.json` | `requiresAuth` + access- & ID-token verify | Proxies the portal's central-navigation JSON (Basic auth with `USERNAME_CLAIM` + `PORTAL_API_KEY`) |
| `nob.js` | `* /nob` (+ `POST /nob/ai/summarize` when `AI_SUMMARY_ENABLED`) | `requiresAuth` + CSRF validate + access-token verify + Matrix-token refresh | Proxies the Nordeck bot / Matrix UserInfo service; optional opt-in LiteLLM thread summary |
| `fs.js` | `* /fs` | `requiresAuth` + CSRF + access-token verify + Nextcloud-token refresh | Legacy Nextcloud file proxy |
| `nc.js` | `* /nextcloud` | `requiresAuth` + CSRF + access-token verify + Nextcloud-token refresh | Nextcloud file proxy (openEDU) |
| `oc.js` | `* /oc` | `requiresAuth` + CSRF + access-token verify + OpenCloud-token refresh | OpenCloud primary file proxy |
| `webdav.js` | `* /cloud/webdav` | `requiresAuth` + CSRF + access-token verify + cloud-token refresh | Generic WebDAV proxy; path rewrite follows `CLOUD_BACKEND` (`opencloud` \| `nextcloud`) |
| `wiki.js` | `* /wiki` | `requiresAuth` + XWiki-token refresh | XWiki proxy |
| `sogo.js` | `* /sogo` | `requiresAuth` + CSRF + access-token verify + SOGo-token refresh | SOGo groupware proxy (CalDAV / CardDAV / mail) |
| `ilias.js` | `* /ilias` | `requiresAuth` + CSRF + access- & ID-token verify + ILIAS-token refresh | ILIAS proxy; sets `X-Remote-User` + `X-OpenDesk-Proxy-Secret` (B1 SSO bridge) |
| — (`app.js`) | `GET /` | **public** | Liveness/CORS test ("Hello") |
| — (`app.js`) | `GET /health` | **public** | Health check for probes and the image `HEALTHCHECK` |
| — (`app.js`) | `GET /metrics` | **public**, mounted before auth | Prometheus metrics (`intercom_*`) for the monitoring stack |

## Environment matrix

Configuration is read in `config/config.js` (plus `INTERCOM_LOGOUT_TOKEN_MAX_AGE`
in `routes/backchannelLogout.js`). The app loads `.env.prod` via `dotenv` on
startup; `PORT` defaults to `0` (ephemeral) unless set.

| Variable | Default | Required when | Purpose |
|---|---|---|---|
| `ISSUER_BASE_URL` | derived from `KEYCLOAK_URL` + `REALM_NAME` | always (or both parts) | IdP issuer URL |
| `KEYCLOAK_URL` / `REALM_NAME` | — | when `ISSUER_BASE_URL` is unset | Derive the issuer base URL |
| `CLIENT_ID` / `CLIENT_SECRET` | — | always | OIDC client credentials |
| `SECRET` | — | always (≥ 8 chars) | Session-secret for `express-openid-connect` |
| `BASE_URL` | — | always | Public base URL of this service |
| `ORIGIN_REGEX` | — | deployment | CORS allow-list regex for the browser origins |
| `LOG_LEVEL` | `info` | — | Winston log level |
| `PORT` | `0` | runtime | Listen port (image exposes/uses `8008`) |
| `ENABLE_SESSION_COOKIE` | `false` | — | Make the session cookie transient |
| `SESSION_ROLLING_DURATION` | `86400` | — | Session rolling-duration seconds |
| `USER_UNIQUE_MAPPER` | `entryuuid` | — | ID-token claim that uniquely identifies the user (used by `/uuid`, Matrix, ...) |
| `USERNAME_CLAIM` | `openedusuite_username` | — | ID-token claim used for the portal Basic auth |
| `PROXY` | `false` | — | Proxy-mode flag passed to the auth middleware |
| `REDIS_HOST` | `redis-intercom` | always | Redis host for the session store |
| `REDIS_PORT` | `6379` | — | Redis port |
| `REDIS_USER` / `REDIS_PASSWORD` | `default` / — | — | Redis credentials |
| `REDIS_SSL` / `REDIS_MTLS` | `false` | — | TLS / mutual-TLS for Redis (cert via `NODE_EXTRA_CA_CERTS`) |
| `INTERCOM_LOGOUT_TOKEN_MAX_AGE` | `10 seconds` | — | **new (this round):** max age of an accepted backchannel `logout_token` (jose `maxTokenAge`); reduces the replay window far after `iat` |
| `XWIKI_ENABLED` / `XWIKI_URL` / `XWIKI_AUDIENCE` | `false` / — / — | when XWiki enabled | XWiki token-exchange target |
| `SOGO_ENABLED` / `SOGO_URL` / `SOGO_AUDIENCE` | `false` / — / `openedusuite-sogo` | when SOGo enabled | SOGo token-exchange target |
| `ILIAS_ENABLED` / `ILIAS_URL` / `ILIAS_AUDIENCE` | `false` / — / `openedusuite-ilias` | when ILIAS enabled | ILIAS token-exchange target |
| `ILIAS_REMOTE_USER_CLAIM` | `email` | — | ID-token claim sent as `X-Remote-User` (B1 SSO) |
| `ILIAS_PROXY_SECRET` | `""` (header not sent) | when ILIAS SSO bridge used | Shared secret sent as `X-OpenDesk-Proxy-Secret` |
| `OC_ENABLED` / `OC_URL` / `OC_AUDIENCE` | `false` / — / `openedusuite-opencloud` | when OpenCloud enabled | OpenCloud token-exchange target |
| `NC_ENABLED` / `NC_URL` / `NC_AUDIENCE` | `false` / — / — | when Nextcloud enabled | Nextcloud token-exchange target |
| `CLOUD_ENABLED` / `CLOUD_URL` / `CLOUD_AUDIENCE` | `false` / — / `openedusuite-opencloud` | when generic cloud enabled | Generic cloud (WebDAV) token-exchange target |
| `CLOUD_BACKEND` | `opencloud` | — | `opencloud` \| `nextcloud`; selects the WebDAV path rewrite |
| `MATRIX_ENABLED` / `MATRIX_URL` / `MATRIX_AS_SECRET` | `false` / — / — | when Matrix enabled | Matrix bot / Nordeck backend + appservice secret |
| `NORDECK_URL` | — | when `/nob` used | Nordeck bot target URL |
| `PORTAL_URL` / `PORTAL_API_KEY` | — / — | when portal navigation used | Portal navigation backend + Basic-auth secret |
| `AI_SUMMARY_ENABLED` | `false` | — | Opt-in `POST /nob/ai/summarize` (see `docs/services-intercom-ai.md`) |
| `AI_ROOMS` | human-lane defaults | — | Comma/space list of rooms allowed to ask for summaries |
| `AI_TRIGGER` / `AI_MESSAGE_LIMIT` | `!ai` / `50` | — | Summary trigger word / max messages fed to the model |
| `AI_SUMMARY_GUARD` | `""` (off) | — | **new (round 2):** opt-in safety guardrail for AI summaries — when set (truthy, usually the moderation alias `qwen3guard`) the finished summary is screened through the LiteLLM moderation model before it is returned; `Unsafe`/injection verdicts are skipped (`guard_unsafe`), guard errors fail open (see `docs/services-intercom-ai.md`) |
| `LITELLM_URL` / `LITELLM_KEY` / `LITELLM_MODEL` | — / — / `qwen3-30b` | when `AI_SUMMARY_ENABLED` | LiteLLM AI-gateway endpoint & credentials (`key` only ever from the `litellm` secret) |
| `INTERCOM_RATE_LIMIT_WINDOW_MS` | `60000` | — | **new (round 2):** fixed-window length (ms) for the per-IP rate limiter on auth-sensitive routes |
| `INTERCOM_RATE_LIMIT_MAX` | `100` | — | **new (round 2):** requests per IP per window on rate-limited routes (`0` disables the limiter) |
| `DOTENV_PATH` | `./.env.prod` | — | **new (round 2):** path of the env file loaded via `dotenv` on startup |

### Config validation behaviour

`config.validateConfig()` runs on startup in `app.js`, **before** any route or
utility module (with their import-time side effects — Redis connection, IdP
JWKS lookup) is loaded. A mis-configured deployment therefore refuses to start
with a named list of problems instead of fataling deep inside
`express-openid-connect` or serving a half-configured proxy:

- **Core settings** (`ISSUER_BASE_URL`/`KEYCLOAK_URL`+`REALM_NAME`, `CLIENT_ID`,
  `CLIENT_SECRET`, `SECRET` ≥ 8 chars, `BASE_URL`) are always required.
- **Integration blocks** (XWiki, Nextcloud, OpenCloud, Cloud, SOGo, ILIAS,
  Matrix, LiteLLM AI summary) are only required while their `*_ENABLED` switch
  is `true` — a deployment that does not run Matrix is not forced to configure it.
- Diagnostics only ever contain the **names** of settings (env var + config
  path), never their values, so the result is safe to log. Invalid
  configurations log each problem via winston and `process.exit(1)`.

## Security hardening (round 2)

Round 2 added three env-driven controls plus always-on hardening security
headers. All defaults are inert, so existing deployments stay unchanged
unless they opt in.

| Env / header | Default | Behaviour |
|---|---|---|
| `AI_SUMMARY_GUARD` | off (`""`) | Opt-in safety guardrail: when truthy, the finished AI summary is screened through the LiteLLM moderation model alias (fleet default `qwen3guard`) on **the same** gateway before it is returned; an `Unsafe`/injection verdict turns into `{ skipped: true, reason: "guard_unsafe" }` so no unsafe text reaches the room. Guard errors **fail open** (summary returned unchanged, reason code logged). See `docs/services-intercom-ai.md` for the full verdict matrix. |
| `INTERCOM_RATE_LIMIT_WINDOW_MS` | `60000` | Fixed-window rate limiter, keyed per client IP, shared by the auth-sensitive routes `POST /backchannel-logout`, `/silent`, `/uuid` and `POST /nob/ai/summarize`. Runs **before** the auth middlewares so unauthenticated floods are rejected cheaply with `429` + `Retry-After` (+ `RateLimit-*` headers). In-process `Map` store — per replica counters, so horizontal scaling needs a shared store (caveat noted in `middlewares/rateLimit.js`). |
| `INTERCOM_RATE_LIMIT_MAX` | `100` | Requests per IP per window on the rate-limited routes; `0` disables the limiter (local development). `/health` and `/metrics` deliberately stay **unlimited** for probes and Prometheus scrapes. |
| `DOTENV_PATH` | `./.env.prod` | Path of the env file `dotenv` loads on startup (`app.js`), overridable per environment. |
| Security headers | always on | `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `Referrer-Policy: strict-origin-when-cross-origin` — mounted before auth/cors/csrf so redirects, error pages and the public endpoints (`/`, `/health`, `/metrics`) are covered too (`middlewares/securityHeaders.js`). |

### Live wiring (openedusuite deploy manifest)

The ConfigMap `k8s/openedusuite/cm-intercom-service.yaml` wires
`AI_SUMMARY_GUARD=qwen3guard`, `INTERCOM_RATE_LIMIT_MAX=100` and
`INTERCOM_RATE_LIMIT_WINDOW_MS=60000` for the production deployment.

## Testing

The jest suite is the build gate: the **Dockerfile test stage** runs it inside
the image build (`yarnpkg jest --config jest.config.js --ci --forceExit` after
a `--frozen-lockfile` install from `yarn.lock`), and the `final` image cannot
build from a tree whose tests failed. The suite covers config validation,
every route (`__tests__/routes.test.js`, `simple-routes.test.js`,
`backchannel-logout.test.js`, `silent.test.js`, ...), token renewal and the
AI-summary helpers.

Run locally (from this directory):

```sh
cd intercom
npm install --no-audit --no-fund --loglevel=error   # CI uses yarn.lock, but
                                                    # npm resolving package.json
                                                    # is fine for the jest gate
npx jest --config jest.config.js --ci --forceExit   # ~112 tests, must pass
```

Notes:

- `jest.config.js` roots `<rootDir>/__tests__`, `testMatch` `**/*.test.js`,
  `setupFiles` `__tests__/setup.js`.
- Every new source/test file carries the AGPL-3.0-only REUSE header
  (`SPDX-FileCopyrightText: 2026 openEduSuite Contributors`).

## Operational notes

- **Graceful shutdown (this round):** `app.js` handles `SIGTERM`/`SIGINT`;
  "draining in-flight requests" stops accepting, closes the server, best-effort
  quits the Redis client and exits `0`. A second signal — or falling past the
  10 s drain window — force-exits `1`. K8s rolling restarts therefore no longer
  drop in-flight requests abruptly.
- **`/metrics` auth stance:** kept **public** and mounted before the auth
  middleware so the Prometheus/Grafana stack can scrape it without a user
  session (mirrors the open `/health`). Network policy / ingress-level
  restrictions (private-source-only) handle exposure — see `docs/observability.md`.
- **Redis session store:** sessions live in Redis (default host `redis-intercom`);
  connections may use TLS/mTLS. Backchannel logout deletes the session keys
  directly from the store.
- **Replica scaling caveat:** backchannel-logout replay protection is currently
  an in-process `Map`, acceptable for a single replica; a shared store (Redis)
  must back it before horizontal scaling (see `routes/backchannelLogout.js`).
