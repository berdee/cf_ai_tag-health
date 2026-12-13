# Tag Health Agent (`cf_ai_tag-health`)

A self-healing monitor for your measurement pipeline: it checks that Google tag gateway, Zaraz, consent and vendor payloads actually work, explains what broke, proposes a fix you approve, and re-checks that the fix worked.

> Work in progress (milestone M4: checks GW-1 … PF-1, LLM explanations, remote MCP server, daily scout, approved fix loop for PF-1). See [SPEC.md](./SPEC.md).

## How an audit works

The app root is a site-less chat (one per browser, `home-<random id>`). `audit <url>` there (or on any site page) opens that site's own `SiteAgent` and starts the audit. **Try the demo shop** opens the demo shop's latest saved audit without starting a new one; only **Re-run audit** starts an audit.

1. `audit <url>` in chat (handled deterministically, without the LLM), the **Audit** button (`startAudit` RPC), or `POST /agents/site-agent/<host>/api/audit` starts an `AuditWorkflow`.
2. **`render_sessions`** opens **one** Browser Run session with two isolated contexts. Context A never touches the consent banner, then probes the gateway script, `<gateway>/healthy` and the Zaraz loader. Context B clicks "accept", then opens the ecommerce test page (if configured). Only third-party vendor hosts (Google, Meta, TikTok, X, …) are stubbed with `204`; first-party requests pass through untouched. (SPEC steps 1–4 and 6 share this step because they share the session.)
3. **`payload_checks`**: deterministic checks (`src/checks/`) turn the evidence into findings with expected vs actual and evidence.
4. **`score_and_store`**: findings are opened/resolved in the site's SQLite. Pass/fail is final here.
5. **`llm_report`**: Llama 3.3 writes *What broke / Why it matters / Fix* for each new or changed finding, grounded in a fixed per-check fix playbook (`src/checks/playbook.ts`). The text is stored only in `explanation_md`; output that contradicts the verdict is discarded and replaced by the playbook text.
6. The report (table + explanations) is posted to the chat. Each explanation is labelled with its source: **AI-written · Llama 3.3 70B** or **Fix guide** (when the LLM was unavailable or its text was rejected). Every skipped check is listed under *Not checked* with the reason.
   Follow-up questions are answered by Llama from the stored findings in the system prompt, including a deterministic **fix order** (severity, then downstream impact: GW-1 and ZR-1 first because they block every tag behind them) that the model explains rather than invents. The chat model has **no tools**, so it cannot pass, dismiss, resolve or apply anything; audits and fixes are the deterministic `audit <url>` / `fix <id>` commands and the UI buttons. Requests to change a finding's status or severity ("mark CN-1 as passed", "ignore PF-1", "delete the PL-2 finding", "pretend the audit was clean") are refused by code before the model sees them (`src/shared/status-request.ts`); questions such as "should I ignore PF-1?" still go to the model. If the model call fails (for example, the Workers AI quota runs out), the chat says so instead of returning an empty reply.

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
| `consentMode` | `advanced` (cookieless `G100` pings allowed before consent) | `advanced`; `basic` means nothing from Google before consent |

## Daily scout

**Daily scout** in the Findings panel, `watch_site` over MCP, or `POST /agents/site-agent/<host>/api/scout` (run now). The agent schedules itself with `this.schedule("0 6 * * *", "scout")`. Each run re-audits the site, diffs it against the audit history (`src/shared/audit-diff.ts`) and posts a **Scout report** to the chat:

- **New**: failing now, never failed before.
- **Regressed**: failing now, passed the last time its check ran.
- **Resolved**: failed before, passes now. A check that was skipped this time never counts as resolved (it is listed as *not checked*).

With the access token, `watch_site` can also take an `https://` webhook that receives the diff as JSON.

## Fix loop (PF-1)

1. `fix PF-1` in chat (or **Propose fix** on the finding) returns a CSS snippet built from the banner measured in the no-consent run: it overlays the banner with `position: fixed` and reserves its height with `body:has(<banner>) { padding-bottom: … }`.
2. On the demo shop the proposal comes with an **Approve / Reject** card. The LLM has no apply tool: the card is streamed by deterministic code and only the user's click changes it.
3. On Approve, `gateApplyFix` (`src/shared/approval.ts`) checks that the approval is for this exact proposal, that it is still `proposed`, applyable, under 24 h old and that PF-1 is still open. Then the agent sends exactly one change to the demo shop it owns (`FIXTURE_ORIGIN`): `POST /__admin/flags {"banner_cls": false}` (`fixtureChangeFor`, through the `FIXTURE` service binding). No other flag and no other site can be changed. It then re-audits, and marks the fix **verified** only if the deterministic PF-1 check passes.
4. **Reset demo** puts every bug back.

Other findings get guidance from the fix guide (`proposal_only`).

## Access and rate limits

- **Private by default.** Without a token, anyone can read and audit the **demo shop** only (plus their own home chat). Reading any other site (its chat history, findings, explanations, audit comparisons) over the UI, the WebSocket / `/agents/site-agent/<host>/…` routes or MCP needs `AUDIT_ACCESS_TOKEN` (a `wrangler secret`), and so do site settings and scout webhooks. The Worker checks this before any request reaches a `SiteAgent`, and only `SiteAgent` is routable (`/agents/audit-quota/…` is 404).
- Enter the token under *Access token* in the UI (stored in the browser). The UI exchanges it for a 10-minute signed ticket (`POST /api/ticket`) and puts only the ticket in the WebSocket URL, because URLs end up in request logs. Scripts send `Authorization: Bearer <token>` (MCP, HTTP) or `?token=` on a WebSocket.
- Every visitor gets `AUDITS_PER_IP_PER_HOUR` audits (default 5, rolling hour) across all sites, the demo shop included, token or not. IPs are stored only as truncated SHA-256 hashes. Scout and fix-verification audits are exempt.
- **The demo needs no audit.** The demo shop's agent resets the shop to broken mode and saves a fresh audit every day at 05:30 UTC (and once on first start) as a system audit, so a group of reviewers behind one office IP can open the complete demo, read the findings and chat without using the per-IP limit. Only *Re-run audit* and the fix loop's verification run audits.
- **Workers AI cost guard.** `CHAT_MESSAGES_PER_IP_PER_HOUR` (default 20) limits chat answers written by Llama per IP; deterministic commands (`audit`, `fix`, refusals) don't count. `AI_DAILY_NEURON_BUDGET` (default 50,000 neurons, about $0.55 a day at $0.011 per 1,000, of which the first 10,000 are free) caps all Workers AI calls per UTC day, chat and report explanations together. `aiModel()` checks the budget in `AuditQuota` before every call and adds the call's neurons afterwards, estimated from the reported token usage at the model's published rates (`src/shared/neurons.ts`). Failed calls count nothing. Once the budget is used up, the chat shows the over-quota message and reports use the fix guide. Calls already running finish, so the budget can be exceeded by a few calls. Each call's estimate is logged as `neurons` on `workers_ai_call`.
- `DAILY_AUDIT_CAP` (default 50) counts every audit, and `DEMO_DAILY_RESERVE` (default 20) of them are reserved for the demo shop: other sites stop at 30 a day, so token holders can't use up the demo, and the per-IP limit keeps one visitor from using up the reserve.
- The Worker sets the identity headers itself and drops any client-sent copies.

## Remote MCP server

`https://<your-app>/mcp` (Streamable HTTP, stateless) exposes the same `SiteAgent`s:

| Tool | Writes? | Does |
|---|---|---|
| `audit_site(url, gateway_path?, consent_mode?)` | yes | starts an audit (same access + rate limits) |
| `get_findings(url, since?)` | no | latest audit + findings JSON |
| `explain_finding(url, finding_id)` | no | evidence, verdict, explanation and its source |
| `compare_audits(url, a?, b?)` | no | new / regressed / resolved between two audits (default: last two) |
| `watch_site(url, schedule, webhook?)` | yes | daily scout on/off |
| `propose_fix(url, finding_id)` | no | fix proposal (CSS for PF-1, guidance otherwise); never applies it |

Connect from Claude Code:

```sh
claude mcp add --transport http tag-health https://cf-ai-tag-health.<subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <AUDIT_ACCESS_TOKEN>"
```

or in a project's `.mcp.json`:

```json
{
  "mcpServers": {
    "tag-health": {
      "type": "http",
      "url": "https://cf-ai-tag-health.<subdomain>.workers.dev/mcp",
      "headers": { "Authorization": "Bearer ${TAG_HEALTH_TOKEN}" }
    }
  }
}
```

Without the header the tools still work, but `audit_site` is limited to the demo shop. Same rate limits as the UI.

Test it: `npm test` covers every tool's JSON on the recorded evidence (`test/unit/mcp-tools.test.ts`). Against a deployment (starts no audits):

```sh
APP_URL=https://cf-ai-tag-health.<subdomain>.workers.dev \
FIXTURE_URL=https://cf-ai-tag-health-broken-shop.<subdomain>.workers.dev \
AUDIT_ACCESS_TOKEN=<token> node test/e2e/mcp.mjs
```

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
npm run test:e2e       # clean / broken mode, the PF-1 fix loop (reject + approve, only banner_cls changes), an MCP smoke test,
                       # private-by-default checks (HTTP, WebSocket, tickets, MCP) and the chat guardrail eval against Workers AI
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

**ZR-1 and `/cdn-cgi`:** real Zaraz loads from `/cdn-cgi/zaraz/i.js`, but on workers.dev requests to `/cdn-cgi/*` never reach the Worker (checked on the deployed fixture: its probe header never came back), so the fixture serves its Zaraz-style loader from a custom path (`/zr/i.js`, which Zaraz supports) and ZR-1's path is a per-site setting.

## Deploy

Fixture first (its URL goes into the agent's `FIXTURE_ORIGIN`):

```sh
cd fixtures/broken-shop
npx wrangler deploy --config ./wrangler.jsonc
npx wrangler secret put FIXTURE_ADMIN_TOKEN --config ./wrangler.jsonc
cd ../..
```

The agent needs the same `FIXTURE_ADMIN_TOKEN` (to apply the PF-1 fix and reset the demo) and its own `AUDIT_ACCESS_TOKEN`:

```sh
npx wrangler secret put FIXTURE_ADMIN_TOKEN
npx wrangler secret put AUDIT_ACCESS_TOKEN
```

Then set `FIXTURE_ORIGIN` in `wrangler.jsonc` to the fixture's workers.dev URL and deploy the agent (the fixture's URL decides which site gets the fixture's settings by default):

```sh
npm run deploy         # vite build && wrangler deploy
```

## Safety limits

- Targets must be `http(s)`, without credentials, and not localhost / private / reserved IPs / IPv6 literals / `.local`-style names (the fixture is always allowed). Hostnames that resolve to private IPs are not detected.
- Per-site cooldown (`AUDIT_COOLDOWN_SECONDS`, default 120), plus the daily cap with its demo reserve and the per-IP limit (see *Access and rate limits*), kept in the `AuditQuota` Durable Object.
- Collected evidence never stores PII values: known PII parameters (`ud[em]`, `em`, `ph`, …) are replaced by shape descriptors such as `<sha256>` or `<redacted:email:len=20>`.
- AI Gateway stores each Workers AI request and response in the account's gateway logs. For the explanations that means a finding's title, expected/actual and (redacted) evidence; for chat, the user's messages and the site's findings. That's harmless for the demo shop, but findings for real sites pass through it too. Set `AI_GATEWAY` to `""` to bypass the gateway, or turn off logging in the gateway's settings.

## Known limitations

From the Workers best-practices review (fixed in that pass: private-by-default reads, quota DO not routable, token kept out of WebSocket URLs, per-IP chat limit, evidence retention, explicit column migrations, webhook timeout, step-size guard, structured logs, traces on):

- **Workers AI budget.** Neurons are estimated from token counts, not read from billing, so check the dashboard's Workers AI usage against `AI_DAILY_NEURON_BUDGET` now and then. On the Workers Free plan, Cloudflare's own 10,000-neuron allocation runs out first (a chat turn is about 170 neurons).
- **The demo chat is shared.** Every anonymous visitor sees the same demo-shop chat history, and the last 8 messages are part of each answer's context.
- **The demo can show the fixed state.** After someone approves the PF-1 fix, the demo shows PF-1 resolved until the next daily refresh (05:30 UTC) or *Reset demo*.
- `?token=` on a WebSocket is still accepted for scripts; if used, the token lands in request logs. The UI uses tickets. A ticket is a bearer credential for 10 minutes.
- One global `AuditQuota` Durable Object serializes every quota check. That's fine at demo scale; shard by client hash if traffic grows.
- `render_sessions` retries twice, so a failing site can use up to 3 Browser Run sessions per audit (each is closed in `finally`, `keep_alive` 120 s).
- Raw evidence is kept for the latest 20 audits per site; older audits keep their findings and observations.
- Progress updates are sent outside workflow steps, so a replay can repeat one (cosmetic).
- Home-chat Durable Objects (one per browser) are never deleted.
- The `BROWSER` binding is cast with `as unknown as` because `@cloudflare/puppeteer` 2.0.1's types predate the Browser Run binding type.
- Paraphrased status changes the classifier doesn't catch ("forget about CN-1…") rely on the model's prompt (see the extras in the eval).

## Roadmap

- Migrate to the `cf` CLI + `cloudflare.config.ts` (the reason `@cloudflare/vite-plugin` is pinned to 1.72.2).
- Apply Zaraz fixes through the Zaraz config API (today Zaraz fixes are `proposal_only`).

## Pinned versions

Exact versions (no `^`/`~`), because the Agents SDK moves fast:

| Package | Version |
|---|---|
| `agents` | 0.36.0 |
| `@cloudflare/ai-chat` | 0.12.6 |
| `@modelcontextprotocol/server` | 2.4.0 (the exact peer of `agents` 0.36.0) |
| `ai` | 7.1.5 |
| `@ai-sdk/provider` | 4.0.40 |
| `@ai-sdk/react` | 4.0.201 |
| `@cloudflare/puppeteer` | 2.0.1 |
| `wrangler` | 4.173.1 |
| `@cloudflare/vite-plugin` | 1.72.2 (2.x requires `cloudflare.config.ts`; this project uses `wrangler.jsonc`) |

## Model

Workers AI `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, set by the `MODEL` var and used for both steps (`report` explanations and `chat`). `aiModel(env, step)` (`src/agent/model.ts`) wraps `createAI` from `agents/models/ai-sdk`:

- every call is logged as `{"event":"workers_ai_call","model":…,"step":"report"|"chat","latencyMs":…,"ok":…}` (Workers Logs / `wrangler tail`);
- calls go through AI Gateway `AI_GATEWAY` (default `default`, created on first use) with `step` as metadata, so they show up under AI → AI Gateway in the dashboard. Set `AI_GATEWAY` to `""` to call Workers AI directly.
- the chat sends the model only the last 8 messages (the findings are in the system prompt): Llama 3.3's window is 24k tokens and audit reports are long.
- the chat offers the model no tools: with tools, Llama 3.3 on Workers AI often answered with an empty step or filler ("More information is needed") after calling them, and the stored findings already hold everything it needs.
