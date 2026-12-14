// Clears the demo shop agent's own chat history (scout reports, fix results,
// eval runs). Visitors chat in per-browser threads, which "Clear chat" empties.
//   APP_URL=https://<app> FIXTURE_URL=https://<demo shop> node scripts/clear-demo-chat.mjs
import { APP, fixtureHost } from "./lib.mjs";

const url = `${APP}/agents/site-agent/${fixtureHost}`;
const ws = new WebSocket(url.replace(/^http/, "ws"));
await new Promise((resolve, reject) => {
  ws.addEventListener("open", resolve);
  ws.addEventListener("error", () => reject(new Error(`cannot connect to ${url}`)));
});
ws.send(JSON.stringify({ type: "cf_agent_chat_clear" }));
await new Promise((r) => setTimeout(r, 500));
ws.close();
const left = (await (await fetch(`${url}/get-messages`)).json()).length;
console.log(`demo shop chat (${fixtureHost}): ${left} messages left`);
process.exit(left === 0 ? 0 : 1);
