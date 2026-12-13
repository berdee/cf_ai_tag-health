import { DurableObject } from "cloudflare:workers";
import { FIXES, FLAG_NAMES, FLAGS, type FlagName, type Flags, allFlags } from "./flags";
import { checkoutPage, homePage, productPage } from "./pages";
import { GATEWAY_TAG_JS, SHOP_TAGS_JS, ZARAZ_JS } from "./tags";

interface Env {
  FIXTURE_STATE: DurableObjectNamespace<FixtureState>;
  FIXTURE_ADMIN_TOKEN?: string;
}

/** Holds the bug flags. One instance ("default") for the whole fixture. */
export class FixtureState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL)");
    });
  }

  getFlags(): Flags {
    // Default mode is "broken": a flag with no row is on.
    const flags = allFlags(true);
    for (const row of this.ctx.storage.sql.exec<{ name: string; enabled: number }>("SELECT name, enabled FROM flags")) {
      if (row.name in flags) flags[row.name as FlagName] = row.enabled === 1;
    }
    return flags;
  }

  setFlags(changes: Partial<Flags>): Flags {
    for (const [name, enabled] of Object.entries(changes)) {
      if (!FLAG_NAMES.includes(name as FlagName)) continue;
      this.ctx.storage.sql.exec(
        "INSERT INTO flags (name, enabled) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled",
        name,
        enabled ? 1 : 0
      );
    }
    return this.getFlags();
  }
}

const html = (body: string) =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
const js = (body: string) =>
  new Response(body, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } });

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  return crypto.subtle.timingSafeEqual(ab, bb);
}

function authorized(request: Request, env: Env): boolean {
  const token = env.FIXTURE_ADMIN_TOKEN;
  const header = request.headers.get("authorization") ?? "";
  return !!token && timingSafeEqual(header, `Bearer ${token}`);
}

async function handleAdmin(request: Request, env: Env, url: URL, state: DurableObjectStub<FixtureState>) {
  if (url.pathname === "/__admin/state" && request.method === "GET") {
    return Response.json({ flags: await state.getFlags(), descriptions: FLAGS, fixes: Object.keys(FIXES) });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!authorized(request, env)) return new Response("Unauthorized", { status: 401 });

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  if (url.pathname === "/__admin/reset") {
    const mode = body.mode ?? "broken";
    if (mode !== "broken" && mode !== "clean") return new Response("mode must be broken|clean", { status: 400 });
    return Response.json({ mode, flags: await state.setFlags(allFlags(mode === "broken")) });
  }
  if (url.pathname === "/__admin/fix") {
    const flag = FIXES[String(body.fix)];
    if (!flag) return new Response(`unknown fix; supported: ${Object.keys(FIXES).join(", ")}`, { status: 400 });
    return Response.json({ fix: body.fix, flags: await state.setFlags({ [flag]: false }) });
  }
  if (url.pathname === "/__admin/flags") {
    const changes = Object.fromEntries(
      Object.entries(body).filter(([k, v]) => FLAG_NAMES.includes(k as FlagName) && typeof v === "boolean")
    ) as Partial<Flags>;
    return Response.json({ flags: await state.setFlags(changes) });
  }
  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const state = env.FIXTURE_STATE.getByName("default");

    if (url.pathname.startsWith("/__admin/")) return handleAdmin(request, env, url, state);

    const flags = await state.getFlags();
    switch (url.pathname) {
      case "/":
        return html(homePage(flags));
      case "/product":
        return html(productPage(flags));
      case "/checkout":
        return html(checkoutPage(flags));
      case "/assets/shop-tags.js":
        return js(SHOP_TAGS_JS);

      // Zaraz-style custom init path. Real Zaraz defaults to /cdn-cgi/zaraz/i.js,
      // but /cdn-cgi/* is reserved by Cloudflare's edge, so the fixture uses a
      // custom path (Zaraz supports one). See README "ZR-1 and /cdn-cgi".
      case "/zr/i.js":
        return flags.zaraz_404 ? new Response("Not found", { status: 404 }) : js(ZARAZ_JS);
      // Probe: if this header shows up in production, the Worker can serve /cdn-cgi/*.
      case "/cdn-cgi/zaraz/i.js":
        return new Response("// served by the fixture Worker\n", {
          headers: { "content-type": "text/javascript", "x-fixture-probe": "worker" }
        });

      // Google tag gateway simulation.
      case "/gtag-gw/gtag/js":
        return flags.gw_wrong_content
          ? html("<!doctype html><title>Not the Google tag</title><p>Origin error page</p>")
          : js(GATEWAY_TAG_JS);
      case "/gtag-gw/healthy":
        return flags.gw_health_redirect
          ? Response.redirect(new URL("/gtag-gw/healthy/", url).toString(), 301)
          : new Response("ok", { headers: { "content-type": "text/plain" } });
      case "/gtag-gw/healthy/":
        return new Response("Not found", { status: 404 });

      case "/robots.txt":
        return new Response("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain" } });
      default:
        return new Response("Not found", { status: 404 });
    }
  }
} satisfies ExportedHandler<Env>;
