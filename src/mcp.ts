import { McpServer } from "@modelcontextprotocol/server";
import { getAgentByName } from "agents";
import { createMcpHandler } from "agents/mcp/server";
import { type SiteApi, mcpTools } from "./mcp-tools";
import type { Caller } from "./shared/access";
import { siteKey } from "./shared/site";

/**
 * Remote MCP server (SPEC §8): the same SiteAgent as the chat, reached over
 * Durable Object RPC ("one engine, two transports"). Tools: src/mcp-tools.ts.
 */
function createServer(env: Env, caller: Caller) {
  const server = new McpServer({ name: "tag-health", version: "0.4.0" });
  async function agentFor(url: string): Promise<SiteApi> {
    const host = siteKey(url);
    if (!host) throw new Error(`Not a valid site: ${url}`);
    return getAgentByName(env.SiteAgent, host);
  }
  for (const t of mcpTools(agentFor, caller)) server.registerTool(t.name, t.config, t.handler);
  return server;
}

export function handleMcp(request: Request, env: Env, ctx: ExecutionContext, caller: Caller): Promise<Response> {
  return createMcpHandler(() => createServer(env, caller))(request, env, ctx);
}
