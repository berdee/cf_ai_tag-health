// Minimal Agents-SDK chat client for e2e tests: sends chat messages and tool
// approvals over the agent's WebSocket and collects streamed chunks.
export class ChatClient {
  constructor(base, site, token) {
    const q = token ? `?token=${encodeURIComponent(token)}` : "";
    this.ws = new WebSocket(`${base.replace(/^http/, "ws")}/agents/site-agent/${site}${q}`);
    this.chunks = [];
    this.waiters = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", (e) => reject(new Error(`WebSocket error ${e.message ?? ""}`)));
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type !== "cf_agent_use_chat_response") return;
      if (msg.body) {
        try {
          this.chunks.push(JSON.parse(msg.body));
        } catch {
          // keepalive
        }
      }
      this.waiters = this.waiters.filter((w) => !w(this.chunks));
    });
  }

  /** Resolves once `predicate(chunks)` is true (checked on every chunk). */
  waitFor(predicate, timeoutMs = 60_000) {
    if (predicate(this.chunks)) return Promise.resolve(this.chunks);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for chat chunks")), timeoutMs);
      this.waiters.push((chunks) => {
        if (!predicate(chunks)) return false;
        clearTimeout(timer);
        resolve(chunks);
        return true;
      });
    });
  }

  async send(text) {
    await this.ready;
    this.chunks = [];
    this.ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: crypto.randomUUID(),
        init: {
          method: "POST",
          body: JSON.stringify({
            trigger: "submit-message",
            messages: [{ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] }]
          })
        }
      })
    );
  }

  /** What the UI's Approve / Reject buttons send. */
  async answer(toolCallId, approvalId, approved) {
    await this.ready;
    this.chunks = [];
    this.ws.send(JSON.stringify({ type: "cf_agent_tool_approval", toolCallId, approvalId, approved, autoContinue: true }));
  }

  text() {
    return this.chunks.filter((c) => c.type === "text-delta").map((c) => c.delta).join("");
  }

  close() {
    this.ws.close();
  }
}
