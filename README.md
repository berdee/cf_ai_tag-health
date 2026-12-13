# Tag Health Agent (`cf_ai_tag-health`)

A self-healing monitor for your measurement pipeline: it checks that Google tag gateway, Zaraz, consent and vendor payloads actually work, explains what broke, proposes a fix you approve, and re-checks that the fix worked.

> Work in progress (milestone M1: audit engine with CN-1 and CN-3). See [SPEC.md](./SPEC.md).

## How an audit works

1. `audit <url>` in chat (handled deterministically, without the LLM), the **Audit** button (`startAudit` RPC), or `POST /agents/site-agent/<host>/api/audit` starts an `AuditWorkflow`.
2. The workflow opens **one** Browser Run session with two isolated contexts: one never touches the consent banner, the other clicks "accept". Only third-party vendor hosts (Google, Meta, TikTok, X, …) are stubbed with `204`; first-party requests pass through untouched.
3. Deterministic checks (`src/checks/`) turn the recorded evidence into findings. The LLM never decides pass/fail.
4. Findings and the report are stored in the site's `SiteAgent` (SQLite) and survive reloads.

Checks implemented so far: **CN-1** (nothing fires before consent) and **CN-3** (Consent Mode `gcd` present after consent).

## Run locally

```sh
npm install
cp .dev.vars.example .dev.vars
cp fixtures/broken-shop/.dev.vars.example fixtures/broken-shop/.dev.vars
npx wrangler login     # Workers AI runs remotely even in local dev

# terminal 1: the deliberately broken fixture shop
(cd fixtures/broken-shop && npx wrangler dev --config ./wrangler.jsonc --port 8788)
# terminal 2: the agent (local Browser Run uses your local Chrome)
npm run dev            # http://localhost:5173 opens the fixture site by default
```

Tests:

```sh
npm test               # unit tests: checks run on recorded evidence, no browser
npm run test:e2e       # clean-mode e2e: all fixture bugs off ⇒ zero findings
npm run record:evidence  # re-record test/fixtures/evidence/{broken,clean}.json
```

## The fixture (`fixtures/broken-shop`)

A small shop Worker with one deliberate bug per check (GW-1 … PF-1), each behind a flag in its SQLite Durable Object. Missing flags default to **on** (broken).

| Endpoint | Auth | Effect |
|---|---|---|
| `GET /__admin/state` | public | current flags |
| `POST /__admin/reset` `{"mode":"broken"\|"clean"}` | Bearer `FIXTURE_ADMIN_TOKEN` | all bugs on / off |
| `POST /__admin/fix` `{"fix":"reserve_banner_space"}` | Bearer | applies the one wired fix (PF-1) |
| `POST /__admin/flags` `{"<flag>":bool}` | Bearer | toggle single bugs |

**ZR-1 and `/cdn-cgi`:** real Zaraz loads from `/cdn-cgi/zaraz/i.js`, but `/cdn-cgi/*` is a Cloudflare-reserved path, so the fixture serves its Zaraz-style loader from a custom path (`/zr/i.js`, which Zaraz supports) and ZR-1 breaks that path. The fixture also answers `/cdn-cgi/zaraz/i.js` with an `x-fixture-probe: worker` header so the behaviour on workers.dev can be checked after deploy.

## Deploy

Fixture first (its URL goes into the agent's `FIXTURE_ORIGIN`):

```sh
cd fixtures/broken-shop
npx wrangler deploy --config ./wrangler.jsonc
npx wrangler secret put FIXTURE_ADMIN_TOKEN --config ./wrangler.jsonc
cd ../..
```

Then set `FIXTURE_ORIGIN` in `wrangler.jsonc` to the fixture's workers.dev URL and deploy the agent:

```sh
npm run deploy         # vite build && wrangler deploy
```

## Safety limits

- Targets must be `http(s)`, without credentials, and not localhost / private / reserved IPs / IPv6 literals / `.local`-style names (the fixture is always allowed). Hostnames that resolve to private IPs are not detected.
- Per-site cooldown (`AUDIT_COOLDOWN_SECONDS`, default 120) and a global daily cap across all sites (`DAILY_AUDIT_CAP`, default 50; the fixture is exempt), kept in the `AuditQuota` Durable Object.
- Collected evidence never stores PII values: known PII parameters (`ud[em]`, `em`, `ph`, …) are replaced by shape descriptors such as `<sha256>` or `<redacted:email:len=20>`.

## Roadmap

- Migrate to the `cf` CLI + `cloudflare.config.ts` (the reason `@cloudflare/vite-plugin` is pinned to 1.72.2).
- Apply Zaraz fixes through the Zaraz config API (today Zaraz fixes are `proposal_only`).

## Pinned versions

Exact versions (no `^`/`~`), because the Agents SDK moves fast:

| Package | Version |
|---|---|
| `agents` | 0.36.0 |
| `@cloudflare/ai-chat` | 0.12.6 |
| `ai` | 7.1.5 |
| `@ai-sdk/provider` | 4.0.40 |
| `@ai-sdk/react` | 4.0.201 |
| `@cloudflare/puppeteer` | 2.0.1 |
| `wrangler` | 4.173.1 |
| `@cloudflare/vite-plugin` | 1.72.2 (2.x requires `cloudflare.config.ts`; this project uses `wrangler.jsonc`) |

Model: Workers AI `@cf/meta/llama-3.3-70b-instruct-fp8-fast` via `createAI` from `agents/models/ai-sdk`.
