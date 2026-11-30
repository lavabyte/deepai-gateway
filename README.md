# DeepAI Gateway

A small, self-hosted gateway for DeepAI Code with an OpenAI-compatible API, an
Anthropic-compatible API, and a web dashboard for usage statistics, model
discovery and API-key management.

The rewrite targets production use on a 1 GB RAM / small-disk VPS. It has one
runtime dependency (`undici`), no build step, no external database, and no
client SDK. The dashboard keeps the existing visual design and ships in
English, Polish, German, Spanish and Hindi, with a language and currency
picker.

## What it does

- `GET /v1/models` and `GET /v1/models/:id` in OpenAI shape.
- `POST /v1/chat/completions`, streaming or buffered, with tools, images,
  reasoning effort, stop sequences and usage accounting.
- `POST /v1/messages` in Anthropic shape, including `system`, tools,
  `tool_choice`, `stop_sequences` and Anthropic SSE events.
- `GET /v1/models` also answers Anthropic shape when the request carries an
  `anthropic-version` header.
- DeepAI callback sign-in for the dashboard. DeepAI handles Google and Apple
  authentication, so the gateway stores no passwords and needs no OAuth client.
- Per-user dashboard: request/token/latency statistics, model catalogue and
  API keys with expiry, request/token quotas and model restrictions.
- Five dashboard languages and a display-currency picker. Conversion uses the
  daily Frankfurter/ECB rates in the browser; figures stay in USD when no rate
  is available.
- Keys are shown once. Only a SHA-256 digest is stored.
- SQLite in WAL mode with prepared statements and bounded memory use.

Not included on purpose: billing, credit purchases, conversations, embeddings,
audio, batches, an admin console, or a client SDK. The dashboard shows an
optional reference estimate from bundled public model prices; it is not a
DeepAI invoice.

## Requirements

- Node.js **24 or newer** and npm. `node:sqlite` is used directly.
- A DeepAI account with DeepAI Code access. Google and Apple accounts work
  through DeepAI's own login page. Signing in stores that account's upstream
  key so the gateway can call DeepAI on its behalf.
- No pre-issued upstream key is required. `DEEPAI_API_KEYS` remains available
  for an operator-owned key pool, but the normal setup is to sign in once.
- TLS in production. The API keys travel in HTTP headers.

A single small process is enough. The database is a local file; there is no
Redis, Postgres, Docker requirement or reverse-proxy dependency.

## Install

```bash
git clone https://github.com/lavabyte/deepai-gateway.git deepai-gateway
cd deepai-gateway
cp .env.example .env
# edit .env: set PUBLIC_URL
# optional: DEEPAI_API_KEYS=...                  (operator-owned upstream keys)
# optional: AUTH_ALLOWED_EMAILS=you@example.com   (restrict sign-in)
npm install --omit=dev
npm start
```

`npm start` loads `.env` automatically and listens on `PORT` (default `8787`).
Open `PUBLIC_URL` in a browser, sign in, create a key, and call the API.

`npm run dev` adds Node's file watcher. `npm test` starts a stub upstream and
runs the integration suite on an ephemeral port. The lockfile is not committed;
`npm install` resolves the dependency range and writes it locally.

### Upgrading

The database schema is migrated in place. Version 3 adds the stored DeepAI
account fields (`upstream_key`, plan, credits balance and refresh time) to the
existing users table without deleting users, sessions or gateway API keys.

A v1 database is rebuilt once into the current users table. Old Google and
Apple identities and sessions survive that rebuild, but the new DeepAI sign-in
creates a separate account keyed by the DeepAI name. Export or rotate any keys
you still need before upgrading; old dashboard keys are no longer shown.

Sign-in accepts every eligible DeepAI account when no allowlist is configured,
matching the original dashboard. Add `AUTH_ALLOWED_EMAILS` or
`AUTH_ALLOWED_DOMAINS` to restrict it.

## Configuration

Every setting is optional. Sign-in is open to every eligible DeepAI account
unless an allowlist is configured, and the first sign-in supplies the upstream
key. Set `DEEPAI_API_KEYS` only when the deployment should also hold its own
service-wide keys.
See [`.env.example`](.env.example) for the complete list. The important ones:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PUBLIC_URL` | `http://127.0.0.1:8787` | Exact public origin. Cookies and links use it. |
| `HOST` / `PORT` | `0.0.0.0` / `8787` | Listener. Use `127.0.0.1` behind a reverse proxy. |
| `DEEPAI_API_KEYS` | empty | Optional comma/space/newline separated operator keys. Account keys from sign-in are used first per user. |
| `DEEPAI_ORIGIN` | `https://api.deepai.org` | Compatible upstream. Leave default for DeepAI. |
| `AUTH_ALLOWED_EMAILS` | empty | Exact DeepAI account names allowed to sign in. |
| `AUTH_ALLOWED_DOMAINS` | empty | Domains allowed to sign in, without `@`. |
| `TRUST_PROXY` | `0` | Trust proxy headers for the client address and forwarded host. |
| `MAX_KEYS` | `5` | Keys per user. Expired keys still count until deleted. |
| `RATE_LIMIT_PER_MIN` | `0` | Optional per-key request limiter; `0` disables it. |
| `MAX_CONCURRENT` | `16` | Upstream completion concurrency per process. |
| `USAGE_RETENTION_DAYS` | `90` | Usage rows older than this are pruned. |
| `USAGE_MAX_ROWS` | `250000` | Hard cap on usage rows; oldest are pruned first. `0` disables it. |

Access rules:

1. With no allowlist, every eligible DeepAI account may sign in.
2. With an allowlist set, the DeepAI account name must match
   `AUTH_ALLOWED_EMAILS`, or its domain must match `AUTH_ALLOWED_DOMAINS`.
3. The exchange must return a usable DeepAI account. DeepAI's
   `social_login_required` refusal blocks the account; a temporary refusal from
   the account probe does not, because the key may still work and the
   dashboard shows the probe result.

Changing the allowlist does not delete existing accounts, but every session
and API call re-checks it immediately.

## Dashboard sign-in

The dashboard uses the same loopback callback flow as the DeepAI desktop app.
There are no OAuth client IDs or secrets to configure, because DeepAI itself
offers Google and Apple sign-in. The sign-in card includes the short tutorial
video from the original dashboard.

1. Open the dashboard and click **Open DeepAI sign-in**. A new tab goes to
   DeepAI.
2. Authenticate with the Google or Apple account you use for DeepAI Code.
   DeepAI redirects to `http://127.0.0.1:<port>/callback?code=...&state=...`.
3. When the dashboard itself is opened at that exact loopback origin
   (`http://127.0.0.1:<port>`) from the same source address, the callback
   signs it in automatically. Otherwise, copy the full callback address from
   the address bar and paste it into the dashboard. This is always required
   behind a proxy, and when the dashboard is opened as `localhost`, which is
   a different cookie host.

Each callback is one-shot and expires after five minutes. The gateway keeps at
most 64 pending flows in memory, at most eight per source address, and evicts
the oldest when full. The exchanged DeepAI key is stored in the local SQLite
file so the gateway can call DeepAI for that account, exactly as the original
dashboard did. It is never sent to the browser, logged or returned by the API.
The database file and its WAL/SHM sidecars are created with mode `0600`; use
full-disk encryption and a dedicated Unix user on a shared host. **Forget
account** deletes the stored key, the account, its gateway keys and its
sessions. Prefer `DEEPAI_API_KEYS` when no long-lived account key may touch
disk, at the cost of a single shared upstream identity.

The callback port is the gateway's listening port when it is between 1024 and
65535. Privileged or out-of-range ports fall back to `8787`, so keep that port
reachable when you bind to a privileged port. A direct callback over plain
HTTP is only appropriate on a trusted local host; use TLS in production.

## Sign-in security

- Storing an upstream account key is deliberate: it restores the original
  callback sign-in and lets each signed-in account use its own DeepAI quota.
  Treat the SQLite file as a secret.
- Sign-in is open by default so the original flow keeps working. On a public
  host, set `AUTH_ALLOWED_EMAILS` or `AUTH_ALLOWED_DOMAINS`; otherwise anyone
  with an eligible DeepAI account can obtain gateway keys.
- Gateway API keys are stored only as SHA-256 digests and are shown once.
- Dashboard sessions are HttpOnly, SameSite=Lax cookies and are separate from
  the DeepAI key. Logging out or forgetting the account revokes them.
- The gateway never accepts DeepAI passwords or OAuth client secrets.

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
    "model": "deepseek-v4.1-flash",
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
    "model": "deepseek-v4.1-flash",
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

Set `PUBLIC_URL` to the exact browser origin, including `https://`. With a
Cloudflare Tunnel or another proxy, a mismatched `PUBLIC_URL` is the usual
cause of a `Cross-origin request refused` error. The gateway also accepts an
`Origin` whose host matches the request host when `PUBLIC_URL` is still a
loopback address, and accepts `X-Forwarded-Host` when `TRUST_PROXY=1`.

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

The database contains account identities, session digests, gateway key
digests, usage history, and the DeepAI upstream key needed to call DeepAI. It
does not contain plaintext gateway API keys. A copy of the database can spend
the signed-in DeepAI account's credits, so protect it as a secret; the file is
created owner-only (`0600`).

## Security notes

- API key secrets and session tokens are stored as SHA-256 digests. A database
  leak does not directly hand over usable credentials.
- Dashboard mutations require a same-origin JSON request; logout and the
  pasted callback are same-origin too. Session cookies are `HttpOnly`,
  `SameSite=Lax`, and `Secure` when TLS is configured.
- DeepAI sign-in uses a 256-bit random state, a five-minute one-shot callback
  and a bounded in-memory flow table. A direct callback must also present the
  `HttpOnly` cookie set when the flow started and come from the same source
  address. The pasted callback is intentionally portable, so only paste an
  address you created yourself; it signs you into the account that generated
  it. The exchanged upstream key is stored in the owner-only SQLite file and
  is used for that account's API calls and as the catalogue read key.
- The account allowlist compares the DeepAI account name (usually an e-mail),
  lowercasing ASCII only so Unicode lookalikes do not match. It is an access
  filter, not independent proof that the account owns the domain; prefer exact
  names for strict deployments.
- Only DeepAI's explicit `social_login_required` refusal blocks sign-in. A
  temporary failure while reading the allowance does not: the key is stored,
  the dashboard shows the probe issue, and **Refresh balance** retries.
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
  auth/                  DeepAI callback sign-in, sessions
  http/                  router, body limits, responses, origin checks
  upstream/              DeepAI lane identity, transport, catalog, SSE client
  api/                   OpenAI, Anthropic and dashboard JSON routes
  web/models-page.js     server-rendered public model catalogue
public/                  dashboard assets and en/pl/de/es/hi locales
test/                    integration suite with a stub upstream
```

## Troubleshooting

- **`not_configured` / 503**: neither the signed-in account nor
  `DEEPAI_API_KEYS` supplied an upstream key.
- **`catalog_not_ready` / 503**: no DeepAI key is stored yet. Sign in once;
  the catalogue read starts immediately after the callback.
- **`catalog_signin_required` / 503**: this browser has a session from an older
  build that did not store the upstream key. Open Models and use **Open DeepAI
  sign-in** again; the existing session is updated in place.
- **`catalog_unavailable` / 503**: the upstream refused the stored key, is
  unreachable, or returned an empty catalogue. Sign in again; after a good
  read the last catalogue is cached in SQLite and is served to signed-out
  visitors too. Check `LOG_LEVEL=debug`.
- **Sign-in redirects with `?auth_error=...`**: `expired` means the
  callback was already used or older than five minutes; `invalid_callback`
  means the pasted address is incomplete; `exchange_failed` means DeepAI
  refused the code; `social_login_required` means the DeepAI account has no
  Google or Apple login; `not_allowed` means the allowlist rejected it.
- **401 from the API**: the key is wrong, expired, deleted, or its owner is no
  longer allowed by the current allowlist.
- **429 `quota_exceeded`**: the key reached its request/token limit for its
  window. **429 `rate_limit_exceeded`** is the optional per-minute limiter.
- **503 `gateway_busy`**: raise `MAX_CONCURRENT` only after checking memory.

## License

MIT. See the repository for the original project attribution.
