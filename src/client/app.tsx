import { getToolApproval, useAgentChat } from "@cloudflare/ai-chat/react";
import { useAgent } from "agents/react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Streamdown } from "streamdown";
import type { FindingView, SiteAgent, SiteState } from "../agent/site-agent";
import type { SiteConfig } from "../shared/evidence";
import { APPLY_FIX_TOOL, applyFixLine } from "../shared/approval";
import { explanationSourceLabel } from "../shared/model-label";
import { demoThreadFor, isHomeName, newHomeName, siteKey } from "../shared/site";
import type { AiStatus } from "../agent/quota";

const AUDIT_COMMAND = /^\s*\/?audit\s+(\S+)/i;

const SEVERITY_STYLE: Record<string, string> = {
  critical: "bg-red-700 text-white",
  high: "bg-orange-600 text-white",
  medium: "bg-amber-400 text-stone-900",
  low: "bg-sky-500 text-white",
  info: "bg-stone-400 text-white"
};

const TOKEN_KEY = "tag-health-token";

function readToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

const HOME_KEY = "tag-health-home";

/** This browser's own home chat instance (random id, kept in localStorage). */
function readHomeName(): string {
  try {
    const saved = localStorage.getItem(HOME_KEY);
    if (saved && isHomeName(saved)) return saved;
    const name = newHomeName();
    localStorage.setItem(HOME_KEY, name);
    return name;
  } catch {
    return newHomeName();
  }
}

async function wsTicket(token: string): Promise<Record<string, string>> {
  const res = await fetch("/api/ticket", { method: "POST", headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) return {};
  return { ticket: ((await res.json()) as { ticket: string }).ticket };
}

function readSiteFromUrl(): string | null {
  return siteKey(new URLSearchParams(location.search).get("site") ?? "");
}

export default function App() {
  // The app root is a site-less home chat; "?site=<host>" opens that site's agent.
  const [home] = useState(readHomeName);
  const [site, setSite] = useState<string>(() => readSiteFromUrl() ?? home);
  const [draftSite, setDraftSite] = useState(isHomeName(site) ? "" : site);
  // A chat message typed on another site's page ("audit <other-url>") that
  // should be sent once the target site's agent is connected.
  const [pending, setPending] = useState<string | null>(null);
  const [fixture, setFixture] = useState<{ fixtureOrigin: string; fixtureHost: string } | null>(null);
  const [token, setToken] = useState(readToken);
  const [principal, setPrincipal] = useState<"token" | "anon" | null>(null);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);

  function refreshAiStatus() {
    fetch("/api/ai-status")
      .then((r) => r.json() as Promise<AiStatus>)
      .then(setAiStatus)
      .catch(() => {});
  }

  useEffect(() => {
    refreshAiStatus();
    const timer = setInterval(refreshAiStatus, 60_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    fetch("/api/whoami", token ? { headers: { authorization: `Bearer ${token}` } } : undefined)
      .then((r) => r.json() as Promise<{ principal: "token" | "anon" }>)
      .then((w) => setPrincipal(w.principal))
      .catch(() => setPrincipal(null));
  }, [token]);

  useEffect(() => {
    fetch("/api/config")
      .then((r) => r.json() as Promise<{ fixtureOrigin: string; fixtureHost: string | null }>)
      .then((cfg) => cfg.fixtureHost && setFixture({ fixtureOrigin: cfg.fixtureOrigin, fixtureHost: cfg.fixtureHost }))
      .catch(() => {});
  }, []);

  function openSite(key: string, message?: string) {
    history.replaceState(null, "", isHomeName(key) ? location.pathname : `?site=${encodeURIComponent(key)}`);
    setDraftSite(isHomeName(key) ? "" : key);
    setPending(message ?? null);
    setSite(key);
  }

  function switchSite(e: FormEvent) {
    e.preventDefault();
    const key = siteKey(draftSite);
    if (key) openSite(key);
  }

  return (
    <div className="mx-auto flex h-full max-w-6xl flex-col px-4">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-200 py-4 dark:border-stone-800">
        <div>
          <h1 className="text-lg font-semibold">
            <button onClick={() => openSite(home)} className="hover:text-orange-700">
              Tag Health Agent
            </button>
          </h1>
          <p className="text-xs text-stone-500">
            Is your measurement actually working? Checks are deterministic; the AI only explains.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <AccessToken token={token} principal={principal} onChange={setToken} />
          <form onSubmit={switchSite} className="flex gap-2">
            <input
              value={draftSite}
              onChange={(e) => setDraftSite(e.target.value)}
              placeholder="shop.example.com"
              aria-label="Site"
              className="w-64 rounded-md border border-stone-300 bg-white px-2 py-1 text-sm dark:border-stone-700 dark:bg-stone-900"
            />
            <button className="rounded-md border border-stone-300 px-3 py-1 text-sm dark:border-stone-700">Open</button>
          </form>
        </div>
      </header>
      {aiStatus?.paused && (
        <p role="status" className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          AI explanations are paused until 00:00 UTC (free tier); all checks and fixes still work.
          {aiStatus.reason === "chat" ? " Suggested questions still answer from saved answers." : ""}
        </p>
      )}
      {/* Private by default: other sites need the token (the server refuses the connection too). */}
      {!isHomeName(site) && site !== fixture?.fixtureHost && principal === "anon" ? (
        <Locked site={site} onDemo={fixture ? () => openSite(fixture.fixtureHost) : undefined} />
      ) : (
      /* Remount per site (and token) so each SiteAgent connection carries the right identity. */
      <Workspace
        key={`${site}|${token}`}
        site={site}
        home={home}
        token={token}
        onTurnDone={refreshAiStatus}
        fixture={fixture}
        pending={pending}
        onPendingSent={() => setPending(null)}
        onOtherSite={openSite}
      />
      )}
    </div>
  );
}

/** Optional access token: needed to audit sites other than the demo shop. Sent as ?token= on the WebSocket. */
function AccessToken({
  token,
  principal,
  onChange
}: {
  token: string;
  principal: "token" | "anon" | null;
  onChange: (token: string) => void;
}) {
  const [draft, setDraft] = useState(token);
  const status = principal === null ? null : principal === "token" ? "✓ token" : token ? "✗ invalid token" : "demo shop only";

  function save(e: FormEvent) {
    e.preventDefault();
    try {
      if (draft) localStorage.setItem(TOKEN_KEY, draft);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {
      // storage blocked: the token still applies to this tab
    }
    onChange(draft);
  }

  return (
    <form onSubmit={save} className="flex items-center gap-2 text-xs">
      <input
        type="password"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder="Access token (optional)"
        aria-label="Access token"
        className="w-44 rounded-md border border-stone-300 bg-white px-2 py-1 dark:border-stone-700 dark:bg-stone-900"
      />
      <button className="rounded-md border border-stone-300 px-2 py-1 dark:border-stone-700">Use</button>
      {status && <span className="text-stone-500">{status}</span>}
    </form>
  );
}

function Locked({ site, onDemo }: { site: string; onDemo?: () => void }) {
  return (
    <div className="mx-auto mt-12 max-w-md space-y-3 rounded-lg border border-stone-200 p-6 text-sm dark:border-stone-800">
      <h2 className="font-semibold">{site} is private</h2>
      <p className="text-stone-600 dark:text-stone-400">
        A site's findings and chat history are only visible with the access token. Enter it under <em>Access token</em> at
        the top of the page.
      </p>
      {onDemo && (
        <button onClick={onDemo} className="rounded-md bg-orange-600 px-3 py-1.5 font-medium text-white hover:bg-orange-700">
          Open the demo shop instead
        </button>
      )}
    </div>
  );
}

type SiteConnection = ReturnType<typeof useAgent<SiteAgent, SiteState>>;

function connectionOptions(token: string) {
  // The token itself never goes in the WebSocket URL (URLs are logged): a short-lived ticket does.
  return { query: token ? () => wsTicket(token) : undefined, queryDeps: [token], cacheTtl: 4 * 60_000 };
}

type ChatPaneProps = {
  site: string;
  suggestions: string[];
  pending: string | null;
  onPendingSent: () => void;
  onOtherSite: (site: string, message?: string) => void;
  /** Lets the Findings panel send "fix <id>" to whichever agent runs the chat. */
  sendRef: { current: ((text: string) => void) | null };
  onTurnDone: () => void;
};

/** The demo shop's chat runs in this browser's own thread agent; findings still come from the demo shop. */
function ThreadChat({ name, token, ...props }: ChatPaneProps & { name: string; token: string }) {
  const agent = useAgent<SiteAgent, SiteState>({ agent: "SiteAgent", name, ...connectionOptions(token) });
  return <ChatPane agent={agent} {...props} />;
}

function ChatPane({ agent, pending, onPendingSent, sendRef, onTurnDone, ...props }: ChatPaneProps & { agent: SiteConnection }) {
  const chat = useAgentChat({ agent });
  sendRef.current = (text) => chat.sendMessage({ text });

  useEffect(() => {
    if (!pending) return;
    let cancelled = false;
    agent.ready.then(() => {
      if (cancelled) return;
      chat.sendMessage({ text: pending });
      onPendingSent();
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending]);

  // A finished turn may have used the last of today's AI budget: refresh the banner.
  const wasBusy = useRef(false);
  useEffect(() => {
    const busy = chat.status === "submitted" || chat.status === "streaming";
    if (wasBusy.current && !busy) onTurnDone();
    wasBusy.current = busy;
  }, [chat.status, onTurnDone]);

  return <Chat chat={chat} {...props} />;
}

function Workspace({
  site,
  home,
  token,
  fixture,
  pending,
  onPendingSent,
  onOtherSite,
  onTurnDone
}: {
  site: string;
  home: string;
  token: string;
  onTurnDone: () => void;
  fixture: { fixtureOrigin: string; fixtureHost: string } | null;
  pending: string | null;
  onPendingSent: () => void;
  onOtherSite: (site: string, message?: string) => void;
}) {
  const [state, setState] = useState<SiteState | undefined>();
  const agent = useAgent<SiteAgent, SiteState>({
    agent: "SiteAgent",
    name: site,
    ...connectionOptions(token),
    onStateUpdate: setState
  });
  const [auditError, setAuditError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const sendRef = useRef<((text: string) => void) | null>(null);
  const paneProps: ChatPaneProps = {
    site,
    suggestions: state?.suggestions ?? [],
    pending,
    onPendingSent,
    onOtherSite,
    sendRef,
    onTurnDone
  };
  const chatPane =
    site === fixture?.fixtureHost ? (
      <ThreadChat name={demoThreadFor(home)} token={token} {...paneProps} />
    ) : (
      <ChatPane agent={agent} {...paneProps} />
    );

  async function runAudit() {
    setAuditError(null);
    const result = await agent.call("startAudit", []);
    if (!result.ok) setAuditError(result.error);
  }

  async function toggleWatch(on: boolean) {
    setAuditError(null);
    const result = await agent.call("setWatch", [on ? "daily" : "off"]);
    if (!result.ok) setAuditError(result.error);
    else setNotice(on ? `Daily scout on; next run ${result.nextRun ? new Date(result.nextRun).toLocaleString() : "tomorrow"}.` : "Daily scout off.");
  }

  async function runScoutNow() {
    setAuditError(null);
    const result = await agent.call("runScoutNow", []);
    if (!result.ok) setAuditError(result.error);
  }

  async function resetDemo() {
    setAuditError(null);
    const result = await agent.call("resetDemo", []);
    if (!result.ok) setAuditError(result.error ?? "Reset failed");
    else setNotice("Demo shop reset: every bug is back. Press Re-run audit to see them.");
  }

  const running = state?.audit?.status === "running";

  if (isHomeName(site)) {
    return (
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        {chatPane}
        <aside className="space-y-3 py-4 text-sm lg:border-l lg:border-stone-200 lg:pl-4 dark:lg:border-stone-800">
          <h2 className="font-semibold">Audit a site</h2>
          <p className="text-stone-600 dark:text-stone-400">
            Type <code>audit https://your-shop.com</code> in the chat, or open a site above. Each site gets its own agent
            with its own history and findings.
          </p>
          {fixture && (
            <button
              onClick={() => onOtherSite(fixture.fixtureHost)}
              className="w-full rounded-md bg-orange-600 px-3 py-2 font-medium text-white hover:bg-orange-700"
            >
              Try the demo shop (deliberately broken)
            </button>
          )}
          {fixture && (
            <p className="text-xs text-stone-500">Opens its latest saved audit straight away; no new audit is started.</p>
          )}
        </aside>
      </div>
    );
  }

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
      {chatPane}
      <aside className="min-h-0 space-y-3 overflow-y-auto border-stone-200 py-4 lg:border-l lg:pl-4 dark:border-stone-800">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">Findings</h2>
            <p className="truncate text-xs text-stone-500">{state?.siteUrl ?? site}</p>
          </div>
          <button
            onClick={runAudit}
            disabled={running}
            className="rounded-md bg-orange-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-orange-700 disabled:opacity-50"
          >
            {running ? "Auditing…" : state?.audit ? "Re-run audit" : "Run first audit"}
          </button>
        </div>
        {auditError && <p className="rounded-md bg-red-50 p-2 text-xs text-red-800 dark:bg-red-950/40 dark:text-red-200">{auditError}</p>}
        {notice && <p className="rounded-md bg-stone-100 p-2 text-xs text-stone-700 dark:bg-stone-900 dark:text-stone-300">{notice}</p>}
        <AuditStatus state={state} />
        {state?.isFixture && state.demoRefresh && (
          <p className="text-xs text-stone-500">
            Demo shop: the saved audit is shown without running anything; it is reset and re-audited automatically every
            day (next {new Date(state.demoRefresh).toLocaleString()}).
          </p>
        )}
        {state && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={state.watch.schedule === "daily"} onChange={(e) => toggleWatch(e.target.checked)} />
              Daily scout (06:00 UTC)
            </label>
            <button onClick={runScoutNow} disabled={running} className="underline disabled:opacity-50">
              Run scout now
            </button>
            {state.isFixture && (
              <button onClick={resetDemo} className="underline">
                Reset demo
              </button>
            )}
          </div>
        )}
        {state && <SiteSettings config={state.config} onSave={(patch) => agent.call("configureSite", [patch])} />}
        {state?.findings.map((f) => (
          <FindingCard key={f.key} finding={f} model={state.model} onProposeFix={() => sendRef.current?.(`fix ${f.key}`)} />
        ))}
        {state?.audit?.status === "complete" && state.findings.length === 0 && (
          <p className="rounded-md bg-emerald-50 p-3 text-sm text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200">
            ✅ No open findings.
          </p>
        )}
      </aside>
    </div>
  );
}

function AuditStatus({ state }: { state: SiteState | undefined }) {
  const audit = state?.audit;
  if (!audit) return <p className="text-xs text-stone-500">No audits yet. Press Run first audit or type "audit &lt;url&gt;".</p>;
  const when = new Date(audit.finishedAt ?? audit.startedAt).toLocaleString();
  if (audit.status === "running") {
    const pct = Math.round((audit.progress?.percent ?? 0) * 100);
    return (
      <div className="space-y-1 text-xs text-stone-500">
        <p>
          Running <code>{audit.id}</code> · {audit.progress?.step ?? "starting"}
        </p>
        <div className="h-1.5 rounded bg-stone-200 dark:bg-stone-800">
          <div className="h-1.5 rounded bg-orange-500 transition-all" style={{ width: `${Math.max(pct, 5)}%` }} />
        </div>
      </div>
    );
  }
  if (audit.status === "errored") {
    return <p className="text-xs text-red-700 dark:text-red-300">Audit {audit.id} failed: {audit.error}</p>;
  }
  const s = audit.summary;
  return (
    <div className="space-y-1 text-xs text-stone-500">
      <p>
        Last audit {when} via {audit.trigger} · checks run: {s?.checksRun.join(", ") || "none"}
      </p>
      {s?.checksSkipped.length ? (
        <details>
          <summary className="cursor-pointer">Not checked: {s.checksSkipped.map((c) => c.id).join(", ")}</summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {s.checksSkipped.map((c) => (
              <li key={c.id}>
                <span className="font-mono">{c.id}</span>: {c.reason}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

function SiteSettings({
  config,
  onSave
}: {
  config: SiteConfig;
  onSave: (patch: Partial<SiteConfig>) => Promise<{ ok: boolean; error?: string }>;
}) {
  const [draft, setDraft] = useState(config);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => setDraft(config), [config]);
  const input = "w-full rounded border border-stone-300 bg-white px-2 py-1 dark:border-stone-700 dark:bg-stone-900";

  async function save(e: FormEvent) {
    e.preventDefault();
    const result = await onSave(draft);
    setMsg(result.ok ? "Saved. Applies to the next audit." : (result.error ?? "Invalid settings"));
  }

  return (
    <details className="rounded-lg border border-stone-200 p-3 text-xs dark:border-stone-800">
      <summary className="cursor-pointer font-semibold">Site settings (which checks apply; changing them needs the token)</summary>
      <form onSubmit={save} className="mt-2 space-y-2">
        <label className="block">
          Tag gateway path (GW-1…3; empty = no gateway)
          <input className={input} value={draft.gatewayPath ?? ""} placeholder="/metrics"
            onChange={(e) => setDraft({ ...draft, gatewayPath: e.target.value || null })} />
        </label>
        <label className="block">
          Gateway &ldquo;Set up tag&rdquo; (GW-3)
          <select className={input} value={String(draft.gatewaySetUpTag)}
            onChange={(e) => setDraft({ ...draft, gatewaySetUpTag: e.target.value === "null" ? null : e.target.value === "true" })}>
            <option value="null">unknown (skip GW-3)</option>
            <option value="false">off</option>
            <option value="true">on</option>
          </select>
        </label>
        <label className="block">
          Zaraz (ZR-1)
          <select className={input} value={draft.zaraz}
            onChange={(e) => setDraft({ ...draft, zaraz: e.target.value as SiteConfig["zaraz"] })}>
            <option value="auto">auto-detect</option>
            <option value="on">on</option>
            <option value="off">off</option>
          </select>
        </label>
        <label className="block">
          Zaraz script path
          <input className={input} value={draft.zarazPath} onChange={(e) => setDraft({ ...draft, zarazPath: e.target.value })} />
        </label>
        <label className="block">
          Consent Mode (CN-1)
          <select className={input} value={draft.consentMode}
            onChange={(e) => setDraft({ ...draft, consentMode: e.target.value as SiteConfig["consentMode"] })}>
            <option value="advanced">advanced (cookieless Google pings allowed before consent)</option>
            <option value="basic">basic (nothing Google before consent)</option>
          </select>
        </label>
        <label className="block">
          Ecommerce test page (PL-3; fires purchase after consent)
          <input className={input} value={draft.ecommercePath ?? ""} placeholder="/checkout?test=purchase"
            onChange={(e) => setDraft({ ...draft, ecommercePath: e.target.value || null })} />
        </label>
        <div className="flex items-center gap-2">
          <button className="rounded bg-stone-800 px-3 py-1 text-white dark:bg-stone-200 dark:text-stone-900">Save</button>
          {msg && <span className="text-stone-500">{msg}</span>}
        </div>
      </form>
    </details>
  );
}

function FindingCard({ finding: f, model, onProposeFix }: { finding: FindingView; model: string; onProposeFix: () => void }) {
  return (
    <details className="rounded-lg border border-stone-200 p-3 text-sm dark:border-stone-800">
      <summary className="cursor-pointer list-none">
        <div className="flex items-start gap-2">
          <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${SEVERITY_STYLE[f.severity]}`}>
            {f.severity}
          </span>
          <div className="min-w-0">
            <p className="font-mono text-xs text-stone-500">
              {f.id}
              {f.subject ? ` · ${f.subject}` : ""}
            </p>
            <p className="font-medium">{f.title}</p>
          </div>
        </div>
      </summary>
      {f.explanation && (
        <div className="mt-2 space-y-1 text-xs">
          <Streamdown>{f.explanation}</Streamdown>
          <p className="text-[10px] text-stone-500">
            <span
              className={`mr-1 rounded px-1 py-0.5 font-semibold ${f.explanationSource === "llm" ? "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-200" : "bg-stone-200 text-stone-700 dark:bg-stone-800 dark:text-stone-300"}`}
            >
              {explanationSourceLabel(f.explanationSource ?? "template", model)}
            </span>
            pass/fail from the deterministic check
          </p>
        </div>
      )}
      <button onClick={onProposeFix} className="mt-2 rounded border border-stone-300 px-2 py-0.5 text-xs dark:border-stone-700">
        Propose fix
      </button>
      <dl className="mt-2 space-y-1 text-xs">
        <dt className="font-semibold">Expected</dt>
        <dd>{f.expected}</dd>
        <dt className="font-semibold">Actual</dt>
        <dd>{f.actual}</dd>
        <dt className="font-semibold">Evidence</dt>
        <dd>
          <pre className="max-h-72 overflow-auto rounded bg-stone-100 p-2 text-[11px] dark:bg-stone-900">
            {JSON.stringify(f.evidence, null, 2)}
          </pre>
        </dd>
      </dl>
    </details>
  );
}

function Chat({
  site,
  chat,
  suggestions,
  onOtherSite
}: {
  site: string;
  chat: ReturnType<typeof useAgentChat>;
  suggestions: string[];
  onOtherSite: (site: string, message?: string) => void;
}) {
  const { messages, sendMessage, clearHistory, addToolApprovalResponse, status, stop } = chat;
  const [input, setInput] = useState("");
  const bottomRef = useRef<HTMLDivElement>(null);
  const busy = status === "submitted" || status === "streaming";

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || busy) return;
    setInput("");
    // Each site has its own agent: "audit <url>" for another host switches to it first.
    const target = text.match(AUDIT_COMMAND)?.[1];
    const targetHost = target ? siteKey(/^[a-z]+:\/\//i.test(target) ? target : `https://${target}`) : null;
    if (targetHost && targetHost !== site) {
      onOtherSite(targetHost, text);
      return;
    }
    sendMessage({ text });
  }

  return (
    <section className="flex min-h-0 flex-col">
      <main className="flex-1 space-y-4 overflow-y-auto py-4">
        {messages.length === 0 && (
          <div className="rounded-lg border border-dashed border-stone-300 p-6 text-sm text-stone-500 dark:border-stone-700">
            {isHomeName(site) ? (
              <>
                Is your measurement actually working? Type <code>audit https://your-site.com</code> to check tag
                gateway, Zaraz, consent and vendor payloads, or ask what Tag Health checks.
              </>
            ) : (
              <>
                Connected to <code className="font-mono">{site}</code>. Type <code>audit {site}</code> or press Audit,
                then ask about the findings.
              </>
            )}
          </div>
        )}
        {messages.map((msg) => (
          <div key={msg.id} className={msg.role === "user" ? "flex justify-end" : ""}>
            <div
              className={
                msg.role === "user"
                  ? "max-w-[85%] rounded-2xl bg-orange-600 px-4 py-2 text-sm text-white"
                  : "w-full space-y-2 text-sm"
              }
            >
              {msg.parts.map((part, i) => {
                if (part.type === "text") {
                  return msg.role === "user" ? (
                    <p key={i} className="whitespace-pre-wrap">
                      {part.text}
                    </p>
                  ) : (
                    <Streamdown key={i}>{part.text}</Streamdown>
                  );
                }
                if (!("toolCallId" in part)) return null;
                const toolName = part.type.startsWith("tool-") ? part.type.slice(5) : "tool";
                if (part.state === "approval-requested") {
                  const approval = getToolApproval(part);
                  if (!approval) return null;
                  return (
                    <div
                      key={part.toolCallId}
                      className="rounded-lg border border-amber-400 bg-amber-50 p-3 dark:bg-amber-950/40"
                    >
                      <p className="font-medium">Approve {toolName}?</p>
                      <pre className="mt-2 overflow-x-auto text-xs">{JSON.stringify(part.input, null, 2)}</pre>
                      <div className="mt-2 flex gap-2">
                        <button
                          className="rounded bg-emerald-600 px-3 py-1 text-white"
                          onClick={() => addToolApprovalResponse({ id: approval.id, approved: true })}
                        >
                          Approve
                        </button>
                        <button
                          className="rounded bg-stone-500 px-3 py-1 text-white"
                          onClick={() => addToolApprovalResponse({ id: approval.id, approved: false })}
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  );
                }
                if (toolName === APPLY_FIX_TOOL) {
                  const line = applyFixLine(part);
                  return line ? (
                    <p key={part.toolCallId} className="rounded-md bg-stone-100 px-3 py-2 text-xs dark:bg-stone-900">
                      <span className="font-mono">apply_fix</span> · {line}
                    </p>
                  ) : null;
                }
                return (
                  <details key={part.toolCallId} className="rounded-md bg-stone-100 px-3 py-2 dark:bg-stone-900">
                    <summary className="cursor-pointer font-mono text-xs">
                      {toolName} · {part.state}
                    </summary>
                    {"output" in part && part.output !== undefined && (
                      <pre className="mt-2 overflow-x-auto text-xs">{JSON.stringify(part.output, null, 2)}</pre>
                    )}
                  </details>
                );
              })}
            </div>
          </div>
        ))}
        <div ref={bottomRef} />
      </main>
      {suggestions.length > 0 && (
        <div className="flex flex-wrap gap-2 border-t border-stone-200 pt-3 dark:border-stone-800" aria-label="Suggested questions">
          {suggestions.map((q) => (
            <button
              key={q}
              type="button"
              disabled={busy}
              onClick={() => sendMessage({ text: q })}
              className="rounded-full border border-orange-300 px-3 py-1 text-xs text-orange-800 hover:bg-orange-50 disabled:opacity-50 dark:border-orange-800 dark:text-orange-200 dark:hover:bg-orange-950/40"
            >
              {q}
            </button>
          ))}
        </div>
      )}
      <form onSubmit={submit} className="flex gap-2 border-t border-stone-200 py-4 dark:border-stone-800">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={isHomeName(site) ? "audit https://your-site.com — or ask a question" : `audit ${site} — or ask about the findings`}
          className="flex-1 rounded-md border border-stone-300 bg-white px-3 py-2 text-sm dark:border-stone-700 dark:bg-stone-900"
        />
        {busy ? (
          <button type="button" onClick={stop} className="rounded-md bg-stone-600 px-4 text-sm text-white">
            Stop
          </button>
        ) : (
          <button className="rounded-md bg-orange-600 px-4 text-sm font-medium text-white">Send</button>
        )}
        <button
          type="button"
          onClick={clearHistory}
          title="Clears this chat's history (the demo shop's chat is per browser)"
          className="rounded-md border border-stone-300 px-3 text-sm dark:border-stone-700"
        >
          Clear chat
        </button>
      </form>
    </section>
  );
}
