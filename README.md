# DeepAI Gateway

A small, self-hosted gateway for DeepAI Code with an OpenAI-compatible API, an
Anthropic-compatible API, and a web dashboard for usage statistics, model
discovery and API-key management.

The rewrite targets production use on a 1 GB RAM / small-disk VPS. It has one
runtime dependency (`undici`), no build step, no external database, and no
client SDK. The dashboard keeps the existing visual design and ships in English
and Polish.

## What it does

- `GET /v1/models` and `GET /v1/models/:id` in OpenAI shape.
- `POST /v1/chat/completions`, streaming or buffered, with tools, images,
  reasoning effort, stop sequences and usage accounting.
- `POST /v1/messages` in Anthropic shape, including `system`, tools,
  `tool_choice`, `stop_sequences` and Anthropic SSE events.
- `GET /v1/models` also answers Anthropic shape when the request carries an
  `anthropic-version` header.
- Google and Apple OIDC sign-in for the dashboard. No passwords are stored.
- Per-user dashboard: request/token/latency statistics, model catalogue and
  API keys with expiry, request/token quotas and model restrictions.
- Keys are shown once. Only a SHA-256 digest is stored.
- SQLite in WAL mode with prepared statements and bounded memory use.

Not included on purpose: billing, credits, conversations, embeddings, audio,
batches, an admin console, or a client SDK.

## Requirements

- Node.js **24 or newer** and npm. `node:sqlite` is used directly.
- A DeepAI Code account/API key for the upstream.
- A Google OAuth client and/or an Apple Services ID for dashboard sign-in.
- TLS in production. The API keys travel in HTTP headers.

A single small process is enough. The database is a local file; there is no
Redis, Postgres, Docker requirement or reverse-proxy dependency.

## Install

```bash
git clone https://github.com/lavabyte/deepai-gateway.git deepai-gateway
cd deepai-gateway
cp .env.example .env
# edit .env: set DEEPAI_API_KEYS, PUBLIC_URL and at least one OAuth provider
npm ci --omit=dev
npm start
```

`npm start` loads `.env` automatically and listens on `PORT` (default `8787`).
Open `PUBLIC_URL` in a browser, sign in, create a key, and call the API.

`npm run dev` adds Node's file watcher. `npm test` starts a stub upstream and
runs the integration suite on an ephemeral port.

## Configuration

Every setting is optional except `DEEPAI_API_KEYS` and one OAuth provider.
See [`.env.example`](.env.example) for the complete list. The important ones:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PUBLIC_URL` | `http://localhost:8787` | Exact public origin. OAuth redirects and cookies use it. |
| `HOST` / `PORT` | `0.0.0.0` / `8787` | Listener. Use `127.0.0.1` behind a reverse proxy. |
| `DEEPAI_API_KEYS` | empty | Comma/space/newline separated upstream keys. |
| `DEEPAI_ORIGIN` | `https://api.deepai.org` | Compatible upstream. Leave default for DeepAI. |
| `AUTH_ALLOWED_EMAILS` | empty | Exact addresses allowed to sign in. |
| `AUTH_ALLOWED_DOMAINS` | empty | Domains allowed to sign in, without `@`. |
| `AUTH_OPEN_SIGNUPS` | `0` | Allow any verified account **only** when both allowlists are empty. |
| `MAX_KEYS` | `5` | Keys per user. Expired keys still count until deleted. |
| `RATE_LIMIT_PER_MIN` | `0` | Optional per-key request limiter; `0` disables it. |
| `MAX_CONCURRENT` | `16` | Upstream completion concurrency per process. |
| `USAGE_RETENTION_DAYS` | `90` | Usage rows older than this are pruned. |
| `USAGE_MAX_ROWS` | `250000` | Hard cap on usage rows; oldest are pruned first. `0` disables it. |

Access rules:

1. The provider must return a verified e-mail.
2. The address must match `AUTH_ALLOWED_EMAILS`, or its domain must match
   `AUTH_ALLOWED_DOMAINS`.
3. If both lists are empty, sign-in is allowed only with
   `AUTH_OPEN_SIGNUPS=1`. Otherwise the dashboard is closed and only the API
   remains usable.

Changing the allowlist does not delete existing accounts, but every session
and API call re-checks it immediately.

## Google sign-in

1. In Google Cloud Console create an **OAuth 2.0 Client ID** of type *Web
   application*.
2. Add an authorized redirect URI: `<PUBLIC_URL>/auth/google/callback`.
3. Put the client ID and secret in `GOOGLE_CLIENT_ID` and
   `GOOGLE_CLIENT_SECRET`.

Google returns `email` and `email_verified`; unverified addresses are refused.

## Apple sign-in

1. In the Apple Developer portal create a **Services ID** for Sign in with
   Apple. Use that value as `APPLE_CLIENT_ID`.
2. Create a Sign in with Apple key (`.p8`), then set `APPLE_TEAM_ID`,
   `APPLE_KEY_ID` and either `APPLE_PRIVATE_KEY_FILE` or
   `APPLE_PRIVATE_KEY` (escape newlines as `\n`).
3. Configure the Services ID return URL as
   `<PUBLIC_URL>/auth/apple/callback`. Apple posts the callback with
   `response_mode=form_post`; the gateway handles that POST.
4. Verify the domain for the Services ID. Apple requires HTTPS for it.

Apple returns the e-mail only on the first authorization. The gateway stores
the address then and reuses it for that Apple subject on later sign-ins.

## API usage

Create a key in **API Keys**. The secret is displayed once. Replace
`$BASE_URL`, `$KEY` and the model id with real values (model ids come from
`/v1/models`).

### OpenAI-compatible

```bash
curl -sS "$BASE_URL/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepai-chat",
    "messages": [{"role": "user", "content": "Hello"}],
    "stream": false
  }'
```

```bash
curl -sS "$BASE_URL/v1/models" \
  -H "Authorization: Bearer $KEY"
```

### Anthropic-compatible

```bash
curl -sS "$BASE_URL/v1/messages" \
  -H "x-api-key: $KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepai-chat",
    "max_tokens": 256,
    "messages": [{"role": "user", "content": "Hello"}]
  }'
```

```bash
curl -sS "$BASE_URL/v1/models" \
  -H "x-api-key: $KEY" \
  -H "anthropic-version: 2023-06-01"
```

Add `"stream": true` to either message body for SSE. The dashboard's
**Connect a client** section contains the same examples with copy buttons.

Supported request fields are deliberately a practical subset: messages,
system prompts, tools/tool calls, images on the OpenAI surface, `temperature`,
`top_p`, max output tokens, stop sequences and reasoning effort. Anthropic
image/document blocks are rejected with `unsupported_content`.

## Production

Terminate TLS at a reverse proxy and keep the gateway on loopback:

```
HOST=127.0.0.1
PUBLIC_URL=https://gateway.example.com
TRUST_PROXY=1
```

Only enable `TRUST_PROXY` when the proxy overwrites `X-Forwarded-For`;
otherwise clients can forge their address for the login limiter. `COOKIE_SECURE`
defaults to true for an HTTPS `PUBLIC_URL`; set it explicitly if TLS ends
elsewhere.

A minimal nginx location:

```nginx
location / {
  proxy_pass http://127.0.0.1:8787;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_buffering off;          # streaming
  proxy_read_timeout 300s;
}
```

`proxy_buffering off` matters for SSE. The gateway also disables response
compression, so a proxy should not add it to API responses.

### Tuning for 1 GB RAM / small disk

- Keep `MAX_CONCURRENT` at `8`-`16`. Each completion holds a little parsing
  state, not a model.
- Keep `USAGE_MAX_ROWS` at `250000` or lower. The age window alone does not
  bound disk use under steady traffic; the row cap does. Pruning runs at boot
  and hourly. Lower `USAGE_RETENTION_DAYS` to `30` or `60` as well.
- `LOG_REQUESTS=0` and `LOG_LEVEL=warn` on very busy instances; logs are the
  cheapest thing to drop.
- The SQLite cache is fixed at 4 MiB and WAL is capped at 4 MiB. Keep the
  database on local disk. Do not put it on NFS.
- A 4 MB request limit is the default, and the body must arrive within 15
  seconds. Uploads use their own bounded slot pool, so a stalled body cannot
  hold a completion slot. Lower `REQUEST_BODY_LIMIT_MB` to `2` if clients
  never send images.
- Run one process per database file. Scaling out needs a shared database, which
  this build intentionally does not provide.

Example systemd unit:

```ini
[Unit]
Description=DeepAI Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/deepai-gateway
EnvironmentFile=/opt/deepai-gateway/.env
ExecStart=/usr/bin/node src/server.js
Restart=on-failure
RestartSec=3
User=deepai
Group=deepai
# Optional hard cap; leave headroom for Node and socket buffers.
MemoryMax=350M

[Install]
WantedBy=multi-user.target
```

### Data and backups

Everything lives in `DATABASE` (default `data/gateway.db`), plus `-wal` and
`-shm` sidecars. Back up with the service stopped, or use SQLite's online
backup:

```bash
sqlite3 data/gateway.db ".backup 'gateway-$(date +%F).db'"
```

The database contains account identities, session digests, key digests and
usage history. It does not contain plaintext API keys. Protect it as a secret;
the file is created owner-only (`0600`).

## Security notes

- API key secrets and session tokens are stored as SHA-256 digests. A database
  leak does not directly hand over usable credentials.
- Dashboard mutations require a same-origin JSON request; logout is same-origin
  too. Session cookies are `HttpOnly` and `SameSite=Lax`; OAuth state cookies
  use `SameSite=None; Secure` when the public URL is HTTPS.
- OAuth uses state, nonce and PKCE (Google), checks issuer/audience/expiry and
  verifies signatures against the provider's JWKS.
- Request bodies are size-limited and must arrive within 15 seconds; compressed
  bodies are refused, and upstream reads, streams and tool-call buffers are
  bounded. Upload slots are separate from completion slots.
- A key that disconnects before the upstream sends final usage is charged a
  conservative token estimate, so an aborted stream cannot reset a token quota.
  Model-restricted keys only see models they may call.
- Upstream DeepAI keys never leave the server and are never sent to the
  browser. The API exposes only gateway keys.
- Put the gateway behind TLS. Do not expose the dashboard or API over plain
  HTTP on an untrusted network.
- The public `/healthz` reports only database/upstream booleans, uptime and the
  model count.

## Layout

```
src/
  server.js              HTTP server, static shell, maintenance, shutdown
  config.js              environment parsing and access policy
  db.js                  SQLite schema, pragmas, pruning
  keys.js                key creation, hashing, limits
  openai.js              OpenAI <-> Responses mapping and wire shapes
  auth/                  Google/Apple OAuth, sessions
  http/                  router, body limits, responses, origin checks
  upstream/              DeepAI lane identity, transport, catalog, SSE client
  api/                   OpenAI, Anthropic and dashboard JSON routes
  web/models-page.js     server-rendered public model catalogue
public/                  dashboard assets and en/pl locales
test/                    integration suite with a stub upstream
```

## Troubleshooting

- **`not_configured` / 503**: `DEEPAI_API_KEYS` is empty.
- **`catalog_unavailable` / 503**: the upstream refused the key, is
  unreachable, or returned an empty catalogue. Check `LOG_LEVEL=debug`.
- **Sign-in redirects with `?auth_error=...`**: the reason is in the URL;
  `not_allowed` means the e-mail/domain allowlist rejected the account, and
  `email_unverified` means the provider did not verify the address.
- **401 from the API**: the key is wrong, expired, deleted, or its owner is no
  longer allowed by the current allowlist.
- **429 `quota_exceeded`**: the key reached its request/token limit for its
  window. **429 `rate_limit_exceeded`** is the optional per-minute limiter.
- **503 `gateway_busy`**: raise `MAX_CONCURRENT` only after checking memory.

## License

MIT. See the repository for the original project attribution.
