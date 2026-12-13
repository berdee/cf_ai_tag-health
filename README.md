# Tag Health Agent (`cf_ai_tag-health`)

A self-healing monitor for your measurement pipeline: it checks that Google tag gateway, Zaraz, consent and vendor payloads actually work, explains what broke, proposes a fix you approve, and re-checks that the fix worked.

> Work in progress (milestone M0: chat scaffold). See [SPEC.md](./SPEC.md).

## Run locally

```sh
npm install
npx wrangler login     # Workers AI runs remotely even in local dev
npm run dev            # http://localhost:5173
node scripts/smoke-chat.mjs http://localhost:5173 demo "What do you check?"
```

Deploy: `npm run deploy` (builds with Vite, then `wrangler deploy`).

## Pinned versions

Exact versions (no `^`/`~`), because the Agents SDK moves fast:

| Package | Version |
|---|---|
| `agents` | 0.36.0 |
| `@cloudflare/ai-chat` | 0.12.6 |
| `ai` | 7.1.5 |
| `@ai-sdk/provider` | 4.0.40 |
| `@ai-sdk/react` | 4.0.201 |
| `wrangler` | 4.173.1 |
| `@cloudflare/vite-plugin` | 1.72.2 (2.x requires `cloudflare.config.ts`; this project uses `wrangler.jsonc`) |

Model: Workers AI `@cf/meta/llama-3.3-70b-instruct-fp8-fast` via `createAI` from `agents/models/ai-sdk`.
