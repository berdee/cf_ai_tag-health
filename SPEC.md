# Tag Health Agent - build spec (Cloudflare fast-track assignment)

Repo name: `cf_ai_tag-health` (Cloudflare's internship version of this assignment asked for a `cf_ai_` prefix, a README and a PROMPTS.md; cheap to follow).
Role it supports: Senior Engineering Manager, Tagging & Web Performance Measurement (Zaraz, tag gateways, RUM).

## 1. One-line pitch
A self-healing monitor for your measurement pipeline: it checks that Google tag gateway, Zaraz, consent and vendor payloads actually work, explains what broke, proposes a fix you approve, and re-checks that the fix worked.

## 2. Why this, now (evidence, Oct 2025 - Dec 2026)
- #1 current pain: data silently not arriving (GA4 204 but zero events, GA4 drop from Apr 2026 while Zaraz Debug looked fine, Google Ads / Enhanced Conversions, stale X and TikTok integrations, Meta PII mapping).
- #2: Google tag gateway reliability (9 forum topics Jul-Dec 2026: /healthy 404/301, "Active but not serving", GTM injected with "Set up tag" off, tag before consent defaults).
- #3: monitoring/preview tools broken; #4: i.js 404s; #5: consent ordering bugs.
- Team direction: consent-aware RUM in Zaraz launched 9 Dec 2026 (banner CLS example).

## 3. Users and surfaces (one engine, thin surfaces)
| Surface | User | Scope for assignment |
|---|---|---|
| Chat UI (React, Workers static assets) | Marketer / analyst, demo | Build |
| Remote MCP server (same agent) | Developer in Claude Code / Cursor | Build |
| Scout (scheduled re-audit) + report | Everyone; catches silent breakage | Build (daily) |
| Fix with approval + verify | Site owner | Build one fix path |
| Skill "tag-health" (how to use the tools, fix playbook) | Coding agents | Stretch (markdown in repo) |
| CI GitHub Action, Lighthouse plugin, inbox view, PR generation | Devs, agencies | README roadmap only |

## 4. Architecture
```
Chat UI ──┐
MCP ──────┼─> SiteAgent (Durable Object per site, Agents SDK, SQLite)
Scout ────┘        │  tools: audit_site, get_findings, explain_finding,
                   │         compare_audits, watch_site, propose_fix, apply_fix (needs approval)
                   └─> AuditWorkflow (Cloudflare Workflows, retries per step)
                         1 gateway_check   2 zaraz_load   3 render_no_consent
                         4 render_consented 5 payload_checks 6 banner_cls
                         7 score_and_store  8 llm_report
LLM: Workers AI @cf/meta/llama-3.3-70b-instruct-fp8-fast (explains, proposes; never decides pass/fail)
Browser: Cloudflare Browser Rendering (Puppeteer binding) with request interception
```

Core rule: deterministic checks produce findings (id, severity, evidence, expected vs actual). The LLM only writes the explanation and the proposed fix.

## 5. Checks (deterministic)
| ID | Check | How | Evidence stored |
|---|---|---|---|
| GW-1 | Tag gateway path serves the Google tag | GET measurement path; expect 200 + JavaScript | status, content-type, first bytes |
| GW-2 | Gateway health endpoint | GET <path>/healthy; flag 404/301 | status, redirect chain |
| GW-3 | No GTM injection when "Set up tag" is off | Render page; look for injected googletagmanager loader | script URL + injection point |
| ZR-1 | Zaraz loads | Request to /cdn-cgi/zaraz/i.js (or custom path) = 200; `window.zaraz` defined | status, timing |
| CN-1 | Nothing fires before consent | Run A (no consent): vendor requests before any consent action = leak (vendor list from third-party-web categories + known Google/Meta/TikTok/X endpoints) | request list with timestamps |
| CN-2 | Consent defaults before Google tag config | Order of consent default vs first Google request (dataLayer / zaraz consent API) | ordered timeline |
| CN-3 | Consent Mode signal present | Run B (consent granted): every Google request carries `gcd` | requests missing gcd |
| CN-4 | No duplicate pageviews after consent | Count page_view hits per vendor in run B | counts |
| PL-1 | X/Twitter pixel format current | Flag legacy `t.co/i/adsct` callback format | request URL |
| PL-2 | Meta PII hashed | em/ph params match sha256 hex | param shapes (values redacted) |
| PL-3 | GA4 ecommerce items intact | items params present on purchase/add_to_cart test events | params |
| PF-1 | Consent banner layout shift | PerformanceObserver layout-shift while banner shows; flag CLS > 0.1 | CLS value, element |
| PF-2 | Third-party cost | Script bytes + long-task time per third party | per-domain table |
| VOL-1 (stretch) | Event volume drop | Compare synthetic delivery counts across scout runs (Zaraz analytics API only if available and documented) | daily series |

## 6. Demo fixture (makes the demo reliable)
Deploy a small "broken-shop" site on Cloudflare Pages/Workers with deliberate bugs: a tag firing before consent, a Google request without gcd, a legacy X pixel, a banner without reserved space (CLS), unhashed Meta email. The README shows the agent finding each one. Optionally also point it at a real Zaraz-enabled zone you own.

## 7. Self-healing loop (one path for the assignment)
1. Scout (daily, agent scheduler) runs AuditWorkflow, diffs against last audit.
2. Report: new/regressed findings + evidence + LLM explanation, posted to chat history and optional webhook.
3. propose_fix: concrete change (e.g. reserve banner space CSS snippet, or a Zaraz config change via the Zaraz config API).
4. apply_fix requires human approval in chat (tool needsApproval). Only one safe fix type is wired end to end; the rest are proposals.
5. Re-audit and mark the finding resolved or still failing.

## 8. MCP tools (same agent)
`audit_site(url, gateway_path?, consent_mode?)`, `get_findings(url, since?)`, `explain_finding(finding_id)`, `compare_audits(a, b)`, `watch_site(url, schedule, webhook?)`, `propose_fix(finding_id)`. JSON output with stable finding IDs (reused by CI later).

## 9. Milestones (one evening + buffer)
| # | Milestone | Time |
|---|---|---|
| M0 | Read live Agents SDK / Workflows / Browser Rendering docs; scaffold; deploy hello-world chat on Llama 3.3 | 30-45 min |
| M1 | Fixture site + CN-1/CN-3 (two-run consent diff) working end to end in chat | 1.5 h |
| M2 | Remaining checks (GW, ZR, PL, PF-1), findings in SQLite, LLM report | 1-1.5 h |
| M3 | MCP server on the same agent; test from Claude Code | 30-45 min |
| M4 | Scout + one approved fix + re-audit | 45 min |
| M5 | Deploy, README (architecture, how to run, demo GIF), PROMPTS.md | 30 min |

Stop after M2 if time runs out: still a complete, submittable app (LLM + workflow + chat + memory).

## 10. Submission checklist
- Public repo `cf_ai_tag-health`, deployed workers.dev URL, fixture URL
- README: problem (with community evidence), architecture diagram, checks table, how to run (`npx wrangler dev`), MCP config snippet, roadmap
- PROMPTS.md: exported Claude Code sessions (`/export`), lightly ordered, nothing secret
- Link in the Cloudflare application's optional assignment field

## 11. First Claude Code prompt
> We're building "Tag Health Agent" on Cloudflare (repo cf_ai_tag-health). Read the spec in SPEC.md first. Then read the current docs for the Agents SDK (developers.cloudflare.com/agents, including chat agents, MCP servers on agents, scheduling and tool approval), Cloudflare Workflows, and Browser Rendering with Puppeteer. Do not rely on memory: the Agents SDK has changed recently. Propose: (1) file structure, (2) wrangler config with bindings (AI, Browser Rendering, Workflow, Durable Object with SQLite), (3) how one SiteAgent class serves both the chat UI and an MCP endpoint, (4) the data model for audits and findings. Wait for my OK before writing code. Milestone M0: deployable chat on @cf/meta/llama-3.3-70b-instruct-fp8-fast. Rule for all milestones: checks are deterministic code that produce findings with evidence; the LLM only explains and proposes fixes.
