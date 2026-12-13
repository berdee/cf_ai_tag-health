import { getToolApproval, useAgentChat } from "@cloudflare/ai-chat/react";
import { useAgent } from "agents/react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Streamdown } from "streamdown";
import type { FindingView, SiteAgent, SiteState } from "../agent/site-agent";
import { siteKey } from "../shared/site";

const AUDIT_COMMAND = /^\s*\/?audit\s+(\S+)/i;

const SEVERITY_STYLE: Record<string, string> = {
  critical: "bg-red-700 text-white",
  high: "bg-orange-600 text-white",
  medium: "bg-amber-400 text-stone-900",
  low: "bg-sky-500 text-white",
  info: "bg-stone-400 text-white"
};

function readSiteFromUrl(): string | null {
  return siteKey(new URLSearchParams(location.search).get("site") ?? "");
}

export default function App() {
  const [site, setSite] = useState<string | null>(readSiteFromUrl);
  const [draftSite, setDraftSite] = useState(site ?? "");
  // A chat message typed on another site's page ("audit <other-url>") that
  // should be sent once the target site's agent is connected.
  const [pending, setPending] = useState<string | null>(null);

  useEffect(() => {
    if (site) return;
    fetch("/api/config")
      .then((r) => r.json() as Promise<{ fixtureHost: string | null }>)
      .then((cfg) => {
        const fallback = cfg.fixtureHost ?? "demo";
        setSite(fallback);
        setDraftSite(fallback);
      })
      .catch(() => setSite("demo"));
  }, [site]);

  function openSite(key: string, message?: string) {
    history.replaceState(null, "", `?site=${encodeURIComponent(key)}`);
    setDraftSite(key);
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
          <h1 className="text-lg font-semibold">Tag Health Agent</h1>
          <p className="text-xs text-stone-500">
            Is your measurement actually working? Checks are deterministic; the AI only explains.
          </p>
        </div>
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
      </header>
      {/* Remount per site so each SiteAgent instance gets its own connection. */}
      {site && (
        <Workspace
          key={site}
          site={site}
          pending={pending}
          onPendingSent={() => setPending(null)}
          onOtherSite={openSite}
        />
      )}
    </div>
  );
}

function Workspace({
  site,
  pending,
  onPendingSent,
  onOtherSite
}: {
  site: string;
  pending: string | null;
  onPendingSent: () => void;
  onOtherSite: (site: string, message: string) => void;
}) {
  const [state, setState] = useState<SiteState | undefined>();
  const agent = useAgent<SiteAgent, SiteState>({ agent: "SiteAgent", name: site, onStateUpdate: setState });
  const chat = useAgentChat({ agent });
  const [auditError, setAuditError] = useState<string | null>(null);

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

  async function runAudit() {
    setAuditError(null);
    const result = await agent.call("startAudit", []);
    if (!result.ok) setAuditError(result.error);
  }

  const running = state?.audit?.status === "running";

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
      <Chat site={site} chat={chat} onOtherSite={onOtherSite} />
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
            {running ? "Auditing…" : "Audit"}
          </button>
        </div>
        {auditError && <p className="rounded-md bg-red-50 p-2 text-xs text-red-800 dark:bg-red-950/40 dark:text-red-200">{auditError}</p>}
        <AuditStatus state={state} />
        {state?.findings.map((f) => <FindingCard key={f.key} finding={f} />)}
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
  if (!audit) return <p className="text-xs text-stone-500">No audits yet. Press Audit or type "audit &lt;url&gt;".</p>;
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
    <p className="text-xs text-stone-500">
      Last audit {when} via {audit.trigger} · checks {s?.checksRun.join(", ") || "none"}
      {s?.checksSkipped.length ? ` · skipped ${s.checksSkipped.map((c) => c.id).join(", ")}` : ""}
    </p>
  );
}

function FindingCard({ finding: f }: { finding: FindingView }) {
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
  onOtherSite
}: {
  site: string;
  chat: ReturnType<typeof useAgentChat>;
  onOtherSite: (site: string, message: string) => void;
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
            Connected to <code className="font-mono">{site}</code>. Type <code>audit {site}</code> or press Audit,
            then ask about the findings.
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
      <form onSubmit={submit} className="flex gap-2 border-t border-stone-200 py-4 dark:border-stone-800">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={`audit ${site} — or ask about the findings`}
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
          className="rounded-md border border-stone-300 px-3 text-sm dark:border-stone-700"
        >
          Clear
        </button>
      </form>
    </section>
  );
}
