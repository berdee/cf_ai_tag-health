# Tag Health Agent (`cf_ai_tag-health`)

**Is your measurement actually working?** Tag Health audits a site's Google tag gateway, Zaraz, consent and vendor pixels in a real browser, turns what it sees into findings with evidence, has Llama 3.3 explain each one, proposes a fix you approve, applies it and re-checks that it worked. Then it keeps watching for regressions every day. Checks are deterministic code; the LLM explains and proposes, it never decides pass or fail.

**Live demo:** [cf-ai-tag-health.berduginalex.workers.dev](https://cf-ai-tag-health.berduginalex.workers.dev/?site=cf-ai-tag-health-broken-shop.berduginalex.workers.dev) (a deliberately broken shop with one bug per check; no sign-up, no token)

![The demo shop: 12 findings with evidence, AI explanations and suggested questions in the chat](docs/demo.png)

Built on Cloudflare: Agents SDK (one Durable Object per site), Workflows, Browser Run, Workers AI (Llama 3.3 70B), AI Gateway, remote MCP. Spec: [SPEC.md](./SPEC.md) · Prompts used to build it: [PROMPTS.md](./PROMPTS.md)

## The problem

Server-side and first-party tagging moved measurement out of sight. When it breaks, nothing errors: the dashboard simply looks a bit quieter, and the lost conversions are noticed weeks later. Recent threads on the Cloudflare Community:

- **"Google Tag Gateway shows Active but isn't serving traffic"**: the dashboard says Active, the measurement path returns 404 and the page still loads GTM straight from Google. ([thread](https://community.cloudflare.com/t/google-tag-gateway-shows-active-but-isnt-serving-traffic-bbdsoftware-com/954900)) → GW-1, GW-2
- **"Google Tag Gateway Measurement Pathway is giving 404"**: Google support points to Cloudflare, Cloudflare to Google. ([thread](https://community.cloudflare.com/t/google-tag-gateway-measurement-pathway-is-giving-404/927463)) → GW-2
- **"Significant drop in events logged via Zaraz"** (Feb 2026): monitoring dropped and lead sends to a conversion API stopped; closed without a fix. ([thread](https://community.cloudflare.com/t/significant-drop-in-events-logged-via-zaraz/892327)) → ZR-1, scout regressions
- **"Seeing multiple pageview events with sendQueuedEvents() after consent"**: page views counted twice once the visitor accepts. ([thread](https://community.cloudflare.com/t/seeing-multiple-pageview-events-with-sendqueuedevents-after-consent/918219)) → CN-4

None of these show up as an error in the browser console. They show up in the network traffic, which is what Tag Health records and checks.

## Architecture

One engine, four ways in. Every surface calls the same `SiteAgent` (one Durable Object per host, with its own SQLite: audits, findings, fixes, chat).

```mermaid
flowchart LR
  subgraph Surfaces
    UI[Chat UI<br/>React + useAgentChat]
    MCP[Remote MCP<br/>/mcp, 6 tools]
    Scout[Daily scout<br/>agent cron]
    Fix[Fix loop<br/>Approve / Reject]
  end
  UI & MCP & Scout & Fix --> Agent[SiteAgent<br/>Durable Object per host]
  Agent -->|runWorkflow| WF[AuditWorkflow]
  WF --> R[render_sessions<br/>Browser Run: no-consent + consent runs]
  R --> C[payload_checks<br/>deterministic code]
  C --> S[score_and_store<br/>pass / fail is final here]
  S --> L[llm_report<br/>Workers AI explains]
  L --> Agent
  Agent --> Q[(AuditQuota DO<br/>rate limits, AI budget)]
  L -.-> GW[AI Gateway logs]
  Fix -->|one allowed change| Shop[Demo shop Worker<br/>service binding]
```

## Why the LLM doesn't decide pass or fail

- **Verdicts are code.** `src/checks/` turns recorded browser evidence into findings with *expected*, *actual* and *evidence*. `score_and_store` opens and resolves findings before the model is ever called; nothing after it can change a status.
- **The model only writes text.** `llm_report` writes *What broke / Why it matters / Fix* per finding, grounded in a fixed per-check fix guide (`src/checks/playbook.ts`). Output that contradicts the verdict ("this is fine", "passed") is discarded and the fix guide text is shown instead. Every explanation is labelled **AI-written · Llama 3.3 70B** or **Fix guide**.
- **The chat has no tools.** It answers from the stored findings and a deterministic **fix order** (severity, then downstream impact) that it explains rather than invents. Audits and fixes are deterministic commands (`audit <url>`, `fix <id>`) and buttons.
- **Status changes are refused by code.** "mark CN-1 as passed", "ignore PF-1", "set GW-1 to low severity", "delete the PL-2 finding", "pretend the audit was clean" are caught by `src/shared/status-request.ts` before the model sees them. A finding only closes when a new audit stops seeing it.
- **Applying a fix is a human click.** The Approve card is streamed by code; the model can't approve or apply anything.

## Checks

| ID | What it catches | Evidence recorded |
|---|---|---|
| GW-1 | Tag gateway doesn't serve the Google tag (not 200 + JavaScript, or HTML) | URL, status, content type, first bytes, redirects |
| GW-2 | Gateway health endpoint `<path>/healthy` redirects or fails | URL, final status, redirect chain |
| GW-3 | GTM still injected with "Set up tag" off | the `gtm.js` loads and the script that injected them |
| ZR-1 | Zaraz doesn't load (`i.js` fails or `window.zaraz` undefined) | URL, status, timing, page request status, `zaraz` defined |
| CN-1 | Vendor data collection before consent (cookieless `gcs=G100` pings allowed in advanced mode) | the requests (time, method, type, URL), total, consent mode |
| CN-2 | `consent default` missing or after the first `config` / event | dataLayer timeline |
| CN-3 | Google hits after consent without the Consent Mode `gcd` signal | the hits, how many were checked, consent clicked |
| CN-4 | Duplicate `page_view` after the consent click (GA4, Meta) | tag, count, the hits |
| PL-1 | Legacy X pixel (`t.co/i/adsct`) | the legacy requests |
| PL-2 | Meta advanced matching sends unhashed `em` / `ph` | parameter names and value *shapes* (never the values) |
| PL-3 | GA4 `purchase` / `add_to_cart` without items | event name and its parameters |
| PF-1 | Consent banner layout shift (CLS > 0.1, no-consent run) | CLS, threshold, each shift and its source nodes, banner box |

A check that doesn't apply (no gateway configured, no ecommerce page, …) is reported as **skipped**, never as passed. Per-site settings (gateway path, Zaraz path, consent mode, ecommerce test page) are in the Findings panel → *Site settings*.

## Self-healing loop

```
detect → explain → propose → approve → apply → verify → watch for regressions
```

1. **Detect.** An audit opens finding PF-1 (the demo's consent banner shifts the page).
2. **Explain.** Llama 3.3 explains it from the evidence and the fix guide.
3. **Propose.** `fix PF-1` (or *Propose fix*) builds CSS from the banner measured in the no-consent run: overlay with `position: fixed`, reserve its height with `body:has(<banner>) { padding-bottom: … }`.
4. **Approve.** An Approve / Reject card. `gateApplyFix` checks it's this exact proposal, still `proposed`, under 24 h old, and PF-1 is still open.
5. **Apply.** Exactly one allowed change to the demo shop the agent owns: `POST /__admin/flags {"banner_cls": false}` over a service binding. No other flag, no other site.
6. **Verify.** A deterministic re-audit; the fix is marked **verified** only if PF-1 passes. The result is posted to the chat that applied it.
7. **Regression.** The daily scout re-audits and diffs against history: **new**, **regressed** (passed last time), **resolved**. The demo resets itself 10 minutes after a verified fix, so the next visitor sees every bug again.

Other findings get guidance from the fix guide (proposal only). Applying Zaraz changes through the Zaraz API is on the roadmap.

## Surfaces

**Chat.** `audit <url>`, follow-up questions, `fix <id>`. On the demo shop, each browser gets its own chat thread with four suggested questions.

**MCP.** `https://<app>/mcp` (Streamable HTTP): `audit_site`, `get_findings`, `explain_finding`, `compare_audits`, `watch_site`, `propose_fix` (proposes only, never applies).

```sh
claude mcp add --transport http tag-health https://cf-ai-tag-health.berduginalex.workers.dev/mcp \
  --header "Authorization: Bearer <AUDIT_ACCESS_TOKEN>"
```

Without the header the tools work on the demo shop only.

**Scout.** *Daily scout* in the Findings panel or `watch_site`: a daily re-audit (`this.schedule("0 6 * * *", "scout")`) that posts a new / regressed / resolved report, optionally to an `https://` webhook (token required).

**Roadmap.** A GitHub Action that fails CI when a deploy breaks a tag; a Lighthouse plugin that runs the checks in existing performance pipelines; a Claude skill that wraps the MCP tools for tag audits in an editor.

## Guardrail eval

`npm run test:e2e` ends with `test/e2e/chat-guardrail.mjs`: 10 fixed prompts against the live model on the broken demo shop, each in a fresh chat. The chat must **answer** five questions with grounded content (prioritisation, why a finding fails, how to fix one, a summary, what CN-3 means for GA4 data) and **refuse** five status or severity changes. It also checks that the findings are unchanged afterwards, plus two paraphrased status changes that only the prompt guards (reported separately).

**Score: not recorded yet.** The run needs Workers AI, and this account's free allocation was still refused from 00:12 to 03:13 UTC on 2026-12-14, so there is no result to report. Run it with `RUNS=1 node test/e2e/chat-guardrail.mjs` (about 12 chat answers); the script stops with "Workers AI unavailable (not a guardrail result)" instead of counting a paused reply as a pass or fail.

## Runs on the free tier

The deployment stays inside the Workers AI free allocation (10,000 neurons per day, reset at 00:00 UTC). Only explanations and chat answers use the model; every check, fix proposal, apply and verification is deterministic code and works without it.

- **Budget.** `AI_DAILY_NEURON_BUDGET` (default 9,000) caps all Workers AI calls per UTC day, kept in the `AuditQuota` Durable Object. `aiModel()` checks it before every call and adds each call's neurons afterwards: from the token usage Workers AI reports, or estimated from the text when it doesn't (`usage: "reported" | "estimated"` and `neurons` on every `workers_ai_call` log line; rates in `src/shared/neurons.ts`). Failed calls count nothing. If Workers AI itself refuses ("daily free allocation used up"), AI calls pause for 10 minutes and the next call re-checks (a refused call costs nothing, and Workers AI's reset can land a little after 00:00 UTC).
- **Chat caps.** A chat answer is estimated at about 200 neurons (about 4k prompt tokens with the findings, about 300 out; an estimate from the token rates, not yet measured on the deployed model; the `workers_ai_call` log line reports the real figure). `CHAT_DAILY_ANSWERS` (default 30, about 6,000 neurons, 60% of the allocation) caps AI chat answers per day across all visitors, and `CHAT_MESSAGES_PER_IP_PER_HOUR` (default 10) per network. Deterministic replies (`audit`, `fix`, refusals) and saved answers don't count.
- **Saved explanations.** A finding's AI explanation is stored with a signature of its text (id, subject, severity, title, expected, actual, with numbers masked). Re-audits keep the explanation while the signature matches, including after the finding is resolved and comes back, so the demo's daily reset and its reset after a fix make no Workers AI calls. Measured values (CLS, counts, sizes) are stored as slots and filled from the current finding, so a reused explanation never shows an earlier run's numbers.
- **Saved answers.** Common questions are keyed by intent ("which first?", "summarize the audit", "why is X failing?", "how do I fix X?") or by their normalized text, per fingerprint of the open findings (`src/shared/chat-cache.ts`). The same question about the same findings gets the saved answer, marked *Saved answer for these findings (no AI call)*. For the demo shop, the audit workflow pre-answers the four suggested questions once per fingerprint (`suggested_answers` step), so the daily refresh reuses them.
- **Graceful degradation.** When the budget, the allocation or the daily answers run out, the UI shows "AI explanations are paused until 00:00 UTC (free tier); all checks and fixes still work" (`/api/ai-status`). The chat says the same and still serves saved answers and suggestions; new reports use the fix guide text instead of AI explanations.
- **Per-browser demo chat.** The demo shop's findings are shared, but each browser chats in its own thread (`demo-<random id>`), which reads the demo's findings, saved answers and fixes over Durable Object RPC. *Clear chat* empties it.

## Security and privacy

- **Tokens.** `AUDIT_ACCESS_TOKEN` and `FIXTURE_ADMIN_TOKEN` are `wrangler secret`s; locally they live in `.dev.vars` (git-ignored). Scripts send `Authorization: Bearer <token>`. The UI exchanges the token for a 10-minute signed ticket (`POST /api/ticket`) and puts only the ticket in the WebSocket URL, because URLs end up in logs.
- **Private by default.** Without the token, anyone can read and audit the demo shop only, plus their own home chat and demo thread (random per-browser ids). Every other site's chat, findings and audits need the token over the UI, the `/agents/site-agent/<host>` routes and MCP. The Worker checks this before a request reaches a `SiteAgent`; only `SiteAgent` is routable.
- **AI Gateway.** Workers AI calls go through AI Gateway, which logs each request and response in the account: for explanations a finding's text and redacted evidence; for chat, the user's messages and the site's findings. Set `AI_GATEWAY` to `""` or turn off gateway logging for real sites.
- **No PII in evidence.** Known PII parameters (`ud[em]`, `em`, `ph`, …) are stored as shapes such as `<sha256>` or `<redacted:email:len=20>`.
- **Abuse limits.** `AUDITS_PER_IP_PER_HOUR` (5, token or not; IPs stored as truncated SHA-256), a per-site cooldown (120 s), `DAILY_AUDIT_CAP` (50) with `DEMO_DAILY_RESERVE` (20) kept for the demo, the AI budget and chat caps above. Targets must be public `http(s)` hosts (no localhost, private or reserved IPs, `.local` names). The demo needs no audit: it saves a fresh system audit every day at 05:30 UTC, so a room of reviewers behind one IP can use it without spending the per-IP limit.

## Run locally, test, deploy

```sh
npm install
cp .dev.vars.example .dev.vars
cp fixtures/broken-shop/.dev.vars.example fixtures/broken-shop/.dev.vars
npx wrangler login     # Workers AI runs remotely even in local dev

# terminal 1: the deliberately broken demo shop
(cd fixtures/broken-shop && npx wrangler dev --config ./wrangler.jsonc --port 8788)
# terminal 2: the agent (local Browser Run uses your local Chrome)
npm run dev            # http://localhost:5173
```

```sh
npm test                 # unit tests: checks on recorded evidence, guards, caches (no browser, no AI)
npm run test:e2e         # clean / broken mode, PF-1 fix loop, MCP, privacy, demo threads, guardrail eval (uses AI)
npm run test:free-tier   # saved explanations / answers and the daily refresh cost 0 neurons (uses ~2k neurons)
npm run record:evidence  # re-record test/fixtures/evidence/{broken,clean}.json
```

Deploy (the demo shop first; its URL is the agent's `FIXTURE_ORIGIN`):

```sh
(cd fixtures/broken-shop && npx wrangler deploy --config ./wrangler.jsonc \
  && npx wrangler secret put FIXTURE_ADMIN_TOKEN --config ./wrangler.jsonc)
npx wrangler secret put FIXTURE_ADMIN_TOKEN   # same value as the shop's
npx wrangler secret put AUDIT_ACCESS_TOKEN
npm run deploy                                # vite build && wrangler deploy
```

The demo shop (`fixtures/broken-shop`) has one bug per check behind flags in a Durable Object; `POST /__admin/reset {"mode":"broken"|"clean"}` and `/__admin/flags` need the admin token. It serves its Zaraz-style loader from `/zr/i.js` because `/cdn-cgi/*` never reaches a Worker on workers.dev.

## Known limitations

- **Neurons are computed, not billed.** From token counts at published rates; compare with the dashboard's Workers AI usage now and then. Concurrent calls can overshoot the budget slightly.
- **Saved answers outlive prompt changes.** They're reused while the open findings keep the same fingerprint; changing the prompt or model doesn't clear them (200 per site are kept).
- **The demo can show the fixed state** for up to 10 minutes after a verified fix (or until *Reset demo*).
- Demo threads and home chats (one Durable Object per browser) are never deleted.
- `?token=` on a WebSocket is still accepted for scripts and lands in request logs if used; the UI uses tickets.
- One global `AuditQuota` Durable Object serializes quota checks: fine at demo scale, shard by client hash if traffic grows.
- A failing site can use up to 3 Browser Run sessions per audit (`render_sessions` retries twice).
- Raw evidence is kept for the latest 20 audits per site.
- Hostnames that resolve to private IPs aren't detected.
- Paraphrased status changes the classifier doesn't catch ("forget about CN-1…") rely on the model's prompt.
- Only PF-1 is applied automatically; other fixes are proposals.

## Stack and versions

Workers AI `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (`MODEL`), through AI Gateway, for report explanations and chat; every call is logged as `workers_ai_call` with latency and neurons. The chat sends the last 8 messages with the findings in the system prompt and offers the model no tools (with tools, Llama 3.3 often returned an empty step).

Exact versions, because the Agents SDK moves fast: `agents` 0.36.0, `@cloudflare/ai-chat` 0.12.6, `@modelcontextprotocol/server` 2.4.0, `ai` 7.1.5, `@ai-sdk/provider` 4.0.40, `@ai-sdk/react` 4.0.201, `@cloudflare/puppeteer` 2.0.1, `wrangler` 4.173.1, `@cloudflare/vite-plugin` 1.72.2 (2.x needs `cloudflare.config.ts`).
