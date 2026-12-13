import type { StreamTextTransform, TextStreamPart, ToolSet } from "ai";

/** Index just past the brace that closes the object opening at `start`, or -1. */
function closingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

function isToolCallJson(raw: string): boolean {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    return !!obj && typeof obj === "object" && typeof obj.name === "string" && ("parameters" in obj || "arguments" in obj);
  } catch {
    return false;
  }
}

/**
 * Llama 3.3 on Workers AI sometimes writes a tool call as text
 * (`{"type": "function", "name": "audit_site", "parameters": {}}`) instead of
 * a structured call. Removes such blobs; other text (and other JSON) stays.
 */
export function stripInlineToolCalls(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) {
      out += text.slice(i);
      break;
    }
    const end = closingBrace(text, open);
    if (end < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, open);
    if (!isToolCallJson(text.slice(open, end))) out += text.slice(open, end);
    i = end;
  }
  return out === text ? text : out.replace(/[ \t]+\n/g, "\n").trimEnd();
}

/**
 * Streams text unchanged until a "{" appears, then holds the rest of that
 * text part and emits it with inline tool-call JSON removed at text-end.
 */
export function stripInlineToolCallsTransform<TOOLS extends ToolSet>(): StreamTextTransform<TOOLS> {
  return () => {
    const held = new Map<string, string>();
    return new TransformStream<TextStreamPart<TOOLS>, TextStreamPart<TOOLS>>({
      transform(chunk, controller) {
        if (chunk.type === "text-delta") {
          const pending = held.get(chunk.id);
          if (pending !== undefined) {
            held.set(chunk.id, pending + chunk.text);
            return;
          }
          const brace = chunk.text.indexOf("{");
          if (brace < 0) {
            controller.enqueue(chunk);
            return;
          }
          if (brace > 0) controller.enqueue({ ...chunk, text: chunk.text.slice(0, brace) });
          held.set(chunk.id, chunk.text.slice(brace));
          return;
        }
        if (chunk.type === "text-end" && held.has(chunk.id)) {
          const text = stripInlineToolCalls(held.get(chunk.id) ?? "");
          held.delete(chunk.id);
          if (text) controller.enqueue({ type: "text-delta", id: chunk.id, text });
        }
        controller.enqueue(chunk);
      }
    });
  };
}
