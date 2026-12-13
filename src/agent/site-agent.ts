import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { createAI } from "agents/models/ai-sdk";
import { convertToModelMessages, pruneMessages, stepCountIs, streamText } from "ai";
import { SYSTEM_PROMPT } from "./prompts";

// One constant so the model can be swapped if Llama tool calling misbehaves.
export const CHAT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

/**
 * One SiteAgent instance per audited site, addressed by hostname
 * (`/agents/site-agent/<hostname>`). Chat history, audits and findings for
 * that site all live in this Durable Object's SQLite.
 */
export class SiteAgent extends AIChatAgent<Env> {
  maxPersistedMessages = 200;

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const ai = createAI({ binding: this.env.AI });

    const result = streamText({
      model: ai(CHAT_MODEL),
      system: SYSTEM_PROMPT(this.name),
      // Llama 3.3 has a 24k-token window: keep old tool payloads out of context.
      messages: pruneMessages({
        messages: await convertToModelMessages(this.messages),
        toolCalls: "before-last-2-messages"
      }),
      stopWhen: stepCountIs(5),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse();
  }
}
