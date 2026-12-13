import { getToolApproval, useAgentChat } from "@cloudflare/ai-chat/react";
import { useAgent } from "agents/react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Streamdown } from "streamdown";
import { siteKey } from "../shared/site";

const DEFAULT_SITE = "demo";

function readSiteFromUrl(): string {
  return siteKey(new URLSearchParams(location.search).get("site") ?? "") ?? DEFAULT_SITE;
}

export default function App() {
  const [site, setSite] = useState(readSiteFromUrl);
  const [draftSite, setDraftSite] = useState(site);

  function switchSite(e: FormEvent) {
    e.preventDefault();
    const key = siteKey(draftSite);
    if (!key) return;
    history.replaceState(null, "", `?site=${encodeURIComponent(key)}`);
    setSite(key);
  }

  return (
    <div className="mx-auto flex h-full max-w-3xl flex-col px-4">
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
            className="w-56 rounded-md border border-stone-300 bg-white px-2 py-1 text-sm dark:border-stone-700 dark:bg-stone-900"
          />
          <button className="rounded-md bg-orange-600 px-3 py-1 text-sm font-medium text-white hover:bg-orange-700">
            Open
          </button>
        </form>
      </header>
      {/* Remount per site so each SiteAgent instance gets its own connection. */}
      <Chat key={site} site={site} />
    </div>
  );
}

function Chat({ site }: { site: string }) {
  const agent = useAgent({ agent: "SiteAgent", name: site });
  const { messages, sendMessage, clearHistory, addToolApprovalResponse, status, stop } =
    useAgentChat({ agent });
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
    sendMessage({ text });
    setInput("");
  }

  return (
    <>
      <main className="flex-1 space-y-4 overflow-y-auto py-4">
        {messages.length === 0 && (
          <div className="rounded-lg border border-dashed border-stone-300 p-6 text-sm text-stone-500 dark:border-stone-700">
            Connected to <code className="font-mono">{site}</code>. Ask what Tag Health checks, or
            (from M1) ask it to audit this site.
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
                      <pre className="mt-2 overflow-x-auto text-xs">
                        {JSON.stringify(part.input, null, 2)}
                      </pre>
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
                      <pre className="mt-2 overflow-x-auto text-xs">
                        {JSON.stringify(part.output, null, 2)}
                      </pre>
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
          placeholder="Ask about this site's tags…"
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
    </>
  );
}
