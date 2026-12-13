import { routeAgentRequest } from "agents";
import { siteKey } from "./shared/site";

export { AuditQuota } from "./agent/quota";
export { SiteAgent } from "./agent/site-agent";
export { AuditWorkflow } from "./workflow/audit-workflow";

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/config") {
      return Response.json({ fixtureOrigin: env.FIXTURE_ORIGIN, fixtureHost: siteKey(env.FIXTURE_ORIGIN ?? "") });
    }
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
