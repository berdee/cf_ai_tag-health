# Tag Health Agent (`cf_ai_tag-health`)

A self-healing monitor for your measurement pipeline: it checks that Google tag gateway, Zaraz, consent and vendor payloads actually work, explains what broke, proposes a fix you approve, and re-checks that the fix worked.

> Work in progress (milestone M2: all checks GW-1 … PF-1 plus LLM explanations). See [SPEC.md](./SPEC.md).

## How an audit works

The app root is a site-less chat. `audit <url>` there (or on any site page) opens that site's own `SiteAgent` and starts the audit.

1. `audit <url>` in chat (handled deterministically, without the LLM), the **Audit** button (`startAudit` RPC), or `POST /agents/site-agent/<host>/api/audit` starts an `AuditWorkflow`.
2. **`render_sessions`** opens **one** Browser Run session with two isolated contexts. Context A never touches the consent banner, then probes the gateway script, `<gateway>/healthy` and the Zaraz loader. Context B clicks "accept", then opens the ecommerce test page (if configured). Only third-party vendor hosts (Google, Meta, TikTok, X, …) are stubbed with `204`; first-party requests pass through untouched. (SPEC steps 1–4 and 6 share this step because they share the session.)
3. **`payload_checks`**: deterministic checks (`src/checks/`) turn the evidence into findings with expected vs actual and evidence.
4. **`score_and_store`**: findings are opened/resolved in the site's SQLite. Pass/fail is final here.
5. **`llm_report`**: Llama 3.3 writes *What broke / Why it matters / Fix* for each new or changed finding, grounded in a fixed per-check fix playbook (`src/checks/playbook.ts`). The text is stored only in `explanation_md`; output that contradicts the verdict is discarded and replaced by the playbook text.
6. The report (table + explanations) is posted to the chat. Follow-up questions are answered with the stored findings in the system prompt; the chat's tools are read-only apart from starting a new audit, so the LLM cannot pass, dismiss or resolve a finding.

## Checks

| ID | Check | Fails when | Applies when |
|---|---|---|---|
| GW-1 | Tag gateway serves the Google tag | gateway script is not 200 + JavaScript (or body is HTML) | gateway path configured |
| GW-2 | Gateway health | `<path>/healthy` redirects or is not 200 | gateway path configured |
| GW-3 | No GTM injection with "Set up tag" off | a `gtm.js` loader is requested (evidence: injecting script) | gateway path configured, Set up tag = off |
| ZR-1 | Zaraz loads | Zaraz path not 200 or `window.zaraz` undefined | Zaraz on, or auto + page loads it |
| CN-1 | Nothing fires before consent | vendor data collection in the no-consent run (cookieless `gcs=G100` pings allowed) | always |
| CN-2 | Consent default before config | `consent default` missing or after the first `config`/event in the dataLayer | Google tag present |
| CN-3 | Consent Mode signal | Google measurement hits after consent without `gcd` | Google hits present |
| CN-4 | No duplicate page_view | >1 page_view per tag after the consent click (GA4, Meta) | page_view hits present |
| PL-1 | Current X pixel | legacy `t.co/i/adsct` | X pixel present |
| PL-2 | Meta PII hashed | `em`/`ph` not sha256 (checked on value *shapes*) | advanced matching present |
| PL-3 | GA4 items intact | `purchase`/`add_to_cart` without `prN` items | ecommerce events observed |
| PF-1 | Banner layout shift | CLS (largest session window) > 0.1 in the no-consent run | always |

A check that does not apply is reported as **skipped**, never as passed.

### Site settings

Each site has settings (Findings panel → *Site settings*, `configureSite` RPC, or `POST /agents/site-agent/<host>/api/config`):

| Setting | Default | Fixture |
|---|---|---|
| `gatewayPath` | none (GW checks skipped) | `/gtag-gw` |
| `gatewaySetUpTag` | unknown (GW-3 skipped) | `false` |
| `zaraz` | `auto` | `on` |
| `zarazPath` | `/cdn-cgi/zaraz/i.js` | `/zr/i.js` |
| `ecommercePath` | none | `/checkout?test=purchase` |

## Run locally

```sh
npm install
cp .dev.vars.example .dev.vars
cp fixtures/broken-shop/.dev.vars.example fixtures/broken-shop/.dev.vars
npx wrangler login     # Workers AI runs remotely even in local dev

# terminal 1: the deliberately broken fixture shop
(cd fixtures/broken-shop && npx wrangler dev --config ./wrangler.jsonc --port 8788)
# terminal 2: the agent (local Browser Run uses your local Chrome)
npm run dev            # http://localhost:5173 opens the home chat; "Try the demo shop" audits the fixture
```

Tests:

```sh
npm test               # unit tests: checks run on recorded evidence, no browser
npm run test:e2e       # clean mode: every check runs, zero findings; broken mode: exactly one finding per bug, all explained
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

Then set `FIXTURE_ORIGIN` in `wrangler.jsonc` to the fixture's workers.dev URL and deploy the agent (the fixture's URL decides which site gets the fixture's settings by default):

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
