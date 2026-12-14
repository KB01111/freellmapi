# Deploying FreeLLMAPI as an OmniRoute add-on

Architecture: **OmniRoute (paid / OAuth / local models) → this FreeLLMAPI add-on (free-tier
models only) → free providers.** The free-tier model catalog is hosted on Cloudflare Pages,
signed with Ed25519, republished every 6h by GitHub Actions; the add-on server polls it on
boot, twice daily, and on demand ("Sync now") and only applies signature-verified catalogs.

> Note: GitHub Models is excluded — that provider was removed upstream and is not in the catalog.

## Step 0 — Placeholders to rename (`freellmapi-catalog`)

The Pages project/name `freellmapi-catalog` is a placeholder. If you fork under a different
name, change it in all three places:

1. `server/src/services/catalog-sync.ts` — `DEFAULT_BASE_URL` (currently `https://freellmapi-catalog.pages.dev`).
2. The catalog workflow (`.github/workflows/…catalog…`) — wrangler `--project-name`.
3. `.env.addon` — `CATALOG_BASE_URL=https://<project>.pages.dev`.

## Step 1 — Signing keys (already generated; rotation only if lost)

A generated Ed25519 **public** key is already pinned in `catalog-sync.ts`, and the matching
**private** key lives only on the maintainer machine at `catalog/signing-private.pem`
(gitignored). Nothing to do unless you must rotate:

```bash
node catalog/scripts/init-keys.mjs   # writes a fresh keypair
```

Then commit the new public key (pinned default and/or `CATALOG_PUBKEY` in `.env.addon`, see
below) and update the GitHub secret in step 2. **Never commit the private key** — verify with
`git status` that `catalog/signing-private.pem` is untracked before any commit.

## Step 2 — GitHub Secrets (repo Settings → Secrets and variables → Actions)

| Secret | Required | Purpose |
|---|---|---|
| `CATALOG_SIGNING_PRIVATE_KEY` | Yes | Ed25519 private key that signs each catalog |
| `CLOUDFLARE_API_TOKEN` | Yes | Pages deploy (fed to wrangler-action as `apiToken`) |
| `CLOUDFLARE_ACCOUNT_ID` | Yes | Cloudflare account (fed to wrangler-action as `accountId`) |
| `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `CEREBRAS_API_KEY`, `NVIDIA_API_KEY`, `GEMINI_API_KEY`, `MISTRAL_API_KEY`, `COHERE_API_KEY`, `HF_TOKEN` | Optional | Discovery only: live model/quota discovery for the catalog build. Unset = catalog uses its bundled/static data — the add-on still works. These are **not** the keys the add-on calls providers with (step 6). |

## Step 3 — Cloudflare Pages project (once)

```bash
npx wrangler pages project create freellmapi-catalog
```

Get the token/account ID from dash.cloudflare.com → My Profile → API Tokens (create a token
with **Account · Cloudflare Pages · Edit** for the account) and the account ID from the
Workers & Pages overview. Put both in the secrets from step 2.

## Step 4 — Publish the first catalog

Actions tab → **Update free-tier catalog** → **Run workflow**. Confirm the deploy job goes
green, then sanity-check the result:

```bash
curl -si https://freellmapi-catalog.pages.dev/v1/latest | head -20
```

Expect a JSON body and an `x-catalog-signature` response header (base64 Ed25519 over the
body) — that header is how the server verifies the catalog against its pinned public key.

## Step 5 — Start the add-on container

For a fresh install, use the commands below. If you already have a deployment,
follow the migration instructions before starting the add-on.

```bash
cp .env.addon.example .env.addon   # then fill CHANGE_ME values (ENCRYPTION_KEY at minimum)
docker network create omniroute-net   # only if OmniRoute didn't create it
docker compose -f docker-compose.omniroute.yml up -d --build
docker compose -f docker-compose.omniroute.yml logs -f freellmapi
curl http://127.0.0.1:3010/api/ping
```

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:4fd5ecd5f6508f4df40269ffcc96c2c0a8f6c4977c7b2d7213f86618e9db99e2 -->

**Migrating an existing deployment:** Find the actual volume name mounted at
`/app/server/data` on the old container:

```bash
docker inspect OLD_CONTAINER --format '{{range .Mounts}}{{if eq .Destination "/app/server/data"}}{{.Name}}{{end}}{{end}}'
```

Replace `OLD_CONTAINER` with the old container name. Stop that container before
starting the add-on, back up the volume, and keep the **original `ENCRYPTION_KEY`**
in `.env.addon` so the stored provider keys remain readable. Set the volume name
in the shell that runs Compose (or in Compose's project `.env` used for variable
interpolation):

```bash
export FREELLMAPI_DATA_VOLUME=myproject_freellmapi-data  # use the name from docker inspect
docker volume inspect "$FREELLMAPI_DATA_VOLUME"
docker compose -f docker-compose.omniroute.yml up -d --build
```

Use this setting for subsequent Compose commands. The service's `.env.addon`
file supplies container variables and does not supply Compose interpolation.
Fresh installs use the default volume name `freellmapi-data`.

Notes:

- The 5–8s `PROVIDER_TIMEOUT_<PLATFORM>` settings in `.env.addon` bound the
  wait for headers on streaming requests. The first body read's budget is
  `max(PROVIDER_TIMEOUT_<PLATFORM>, PROVIDER_STREAM_STALL_TIMEOUT_MS)`, so
  with the template's 8000ms stall watchdog the silent-upstream window is
  at most 8s per attempt (the stall watchdog still aborts mid-stream
  silence after the first byte). Raise the stall timeout toward 30000+
  only if long reasoning pauses get cut, accepting slower failover.
  Recreate (not restart — `docker compose restart` does not reload
  `.env.addon`/`env_file`, which is baked in at container create) after
  changing these settings, preserving the data volume:
  `FREELLMAPI_DATA_VOLUME=<your-volume> docker compose -f docker-compose.omniroute.yml up -d --force-recreate freellmapi`
  (or run the same command in the shell where `FREELLMAPI_DATA_VOLUME` is
  already exported, omitting the prefix).
- Catalog sync needs **outbound HTTPS** from the container; an air-gapped host will quietly
  keep the bundled catalog. Legacy declarative `license` entries are ignored.
- Host port 3010 is loopback-only; the container still listens on 3001.



<!-- /coderabbit-ai-generated:v1 -->

## Step 6 — First login, provider keys, catalog sync

1. Open `http://127.0.0.1:3010` and create the first dashboard account. (No admin env vars
   exist. If it asks for a one-time setup code, `docker compose logs` prints it at startup
   while no account exists.)
2. Add your **free-tier provider API keys in the dashboard** (Settings/keys pages). They are
   stored encrypted in the data volume — separate from the step-2 discovery keys.
3. Open the **Catalog Status page (`/premium`)** → **Sync now** (the "check for updates"
   button). Verify a model count > 0, a current catalog version, and no `lastError`.

## Step 7 — Fallback chains: `free-coding`, `free-fast`, `free-reasoning`

Dashboard → **Profiles** (chain manager on the fallback page) → create exactly these three
profiles (names are ≤20 chars, letters/digits/hyphen — all three comply), then populate each
**only with enabled free-tier models from the synced catalog list** picked in the UI:

- `free-coding` — coding class, e.g. Qwen3-Coder / GPT-OSS / DeepSeek-Coder style models.
- `free-fast` — fast class, e.g. Llama / Gemma / Flash-Lite style models
  (e.g. `groq/llama-3.3-70b-versatile` shape: platform + model id as listed in the catalog).
- `free-reasoning` — reasoning class, e.g. DeepSeek-R1 / Qwen3-Thinking / Magistral style
  models (e.g. OpenRouter `…:free` ids as listed in the catalog).

Exact model ids change as the catalog syncs — always pick from the synced, enabled models in
the UI, never from memory. Order within a profile is the failover priority.

## Step 8 — Wire OmniRoute to the add-on

Verified in `server/src/services/router.ts` (`resolveRoutingChain`): a **bare** profile name
does not select that profile (it falls back to the active chain), and `auto:<name>` first
checks the global-sort aliases (`auto:smart`, `auto:fast`, …) then the named profile
(case-insensitive). `free-coding` / `free-fast` / `free-reasoning` are not global aliases, so
the exact upstream model strings to register in OmniRoute are:

- `auto:free-coding`
- `auto:free-fast`
- `auto:free-reasoning`

In OmniRoute, add a custom **OpenAI-compatible** provider:

- **Base URL:** `http://freellmapi:3001/v1` (service name resolves on the shared
  `omniroute-net` network — no host port involved).
- **API key:** a FreeLLMAPI dashboard key created for OmniRoute (Settings → API keys).
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:49937f1b9e226b3d1723a79f45634c6f4f376e9139b036a738236f3a448bd781 -->

- **Timeout:** Start at 150000 ms for a three-attempt chain using the
  template's configured providers. Budget each streaming attempt for the
  header wait plus the first read (`max(chat timeout, stall timeout)` when
  both are nonzero), and leave time for the successful response. With the
  template (chat timeouts 5–8s, stall 8000ms), the silent-upstream window
  is at most 8s per attempt — up to ~16s per attempt to a first-byte
  timeout (late headers plus the floored first read) — so the outer
  OmniRoute timeout just needs to cover the attempts in the chain plus
  the successful response. Increase the outer timeout for longer chains,
  providers with higher timeouts, or longer responses. Exception: this
  150000 ms budget does not cover a chain containing Cloudflare's
  `@cf/zai-org/glm-4.7-flash`, whose 200s per-wait floor applies twice on a
  streaming attempt: once to the header wait and again to the first body
  read (the first-byte grace reuses the same per-model timeout). A GLM
  attempt can therefore sit ~400s before its first token while staying
  within its per-wait limits — a 210s OmniRoute deadline aborts it
  mid-flight. If the chain includes that model, set OmniRoute's deadline
  above the sum of per-attempt streaming budgets (up to ~400s per GLM
  attempt: 200s headers + 200s first byte) plus the successful response
  time.

<!-- /coderabbit-ai-generated:v1 -->
- **Retries:** 0–1 (retries belong to the add-on's chains, not OmniRoute re-rolls).
- **Circuit breaker:** relaxed thresholds — free tiers 429/rate-limit often; let the add-on
  sort it out rather than OmniRoute parking the whole provider.
- **Models:** register *only* the three aliases above, with display names `free-coding`,
  `free-fast`, `free-reasoning`. Don't register individual free models here — OmniRoute should
  treat the add-on as three logical models and let the chains do the failover.

## Step 9 — Verify end to end

```bash
# Models list (should contain auto:free-coding / auto:free-fast / auto:free-reasoning)
curl http://127.0.0.1:3010/v1/models -H "Authorization: Bearer $FREELLMAPI_KEY"

# Chat completion through the fast chain (small prompt)
curl http://127.0.0.1:3010/v1/chat/completions \
  -H "Authorization: Bearer $FREELLMAPI_KEY" -H "Content-Type: application/json" \
  -d '{"model":"auto:free-fast","messages":[{"role":"user","content":"Reply with OK"}],"max_tokens":16}'
```

(in PowerShell, assign the key to `$env:FREELLMAPI_KEY` and reference `$env:FREELLMAPI_KEY`.) Then send the
same request via OmniRoute using model `free-fast` to prove the full path.

### Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Catalog sync signature errors in `/premium` or logs | Public-key mismatch after rotation: `CATALOG_PUBKEY` in `.env.addon` must be the single-line `\n`-escaped PEM matching `CATALOG_SIGNING_PRIVATE_KEY`, or unset it to use the pinned default. Missing `x-catalog-signature` header means you're not hitting the signed catalog URL. |
| Empty models / chains refuse ("no enabled models") | No provider keys added in the dashboard (step 6.2), models not enabled, or the profile chains are empty. GH discovery keys (step 2) do not enable models. |
| Catalog deploy job fails in Actions | Missing/incorrect `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` / `CATALOG_SIGNING_PRIVATE_KEY` secrets, or Pages token lacks the Pages edit permission. |
| Requests time out on a provider | Raise that platform's `PROVIDER_TIMEOUT_<PLATFORM>` in `.env.addon` (e.g. NVIDIA long-prompt prefill) and recreate the container (restart does not reload `.env.addon` — see the recreate command in step 5); if streams die mid-answer from silence after the first byte, raise `PROVIDER_STREAM_STALL_TIMEOUT_MS` — toward 30000+ only if long reasoning pauses get cut, accepting slower failover, since the first-read budget is `max(chat timeout, stall timeout)`. |
| OmniRoute can't reach `http://freellmapi:3001` | Both containers must be on external network `omniroute-net`; check `docker network inspect omniroute-net`. |
