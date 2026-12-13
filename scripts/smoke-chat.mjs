// Smoke test: send one chat message to a SiteAgent over WebSocket and print the
// streamed reply. Usage: node scripts/smoke-chat.mjs [baseUrl] [site] [text]
const base = process.argv[2] ?? "http://localhost:5173";
const site = process.argv[3] ?? "demo";
const text = process.argv[4] ?? "In one sentence: what do you check?";

const wsUrl = `${base.replace(/^http/, "ws")}/agents/site-agent/${encodeURIComponent(site)}`;
const ws = new WebSocket(wsUrl);
const requestId = crypto.randomUUID();
let reply = "";

const timer = setTimeout(() => {
  console.error("Timed out after 60s");
  process.exit(1);
}, 60_000);

ws.addEventListener("open", () => {
  ws.send(
    JSON.stringify({
      type: "cf_agent_use_chat_request",
      id: requestId,
      init: {
        method: "POST",
        body: JSON.stringify({
          trigger: "submit-message",
          messages: [{ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] }]
        })
      }
    })
  );
});

ws.addEventListener("message", (event) => {
  const msg = JSON.parse(event.data);
  if (msg.type !== "cf_agent_use_chat_response" || msg.id !== requestId) return;
  if (msg.error) {
    console.error("Agent error:", msg.body);
    process.exit(1);
  }
  if (msg.body) {
    try {
      const chunk = JSON.parse(msg.body);
      if (chunk.type === "text-delta") reply += chunk.delta;
    } catch {
      // non-JSON keepalive
    }
  }
  if (msg.done) {
    clearTimeout(timer);
    console.log(reply.trim() || "(empty reply)");
    ws.close();
    process.exit(reply.trim() ? 0 : 1);
  }
});

ws.addEventListener("error", (e) => {
  console.error("WebSocket error", e.message ?? e);
  process.exit(1);
});
