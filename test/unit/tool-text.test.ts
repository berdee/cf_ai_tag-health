import { describe, expect, it } from "vitest";
import { stripInlineToolCalls } from "../../src/shared/tool-text";

describe("stripInlineToolCalls", () => {
  it("removes a tool call Llama wrote as text", () => {
    expect(
      stripInlineToolCalls('Status only changes after a new audit. {"type": "function", "name": "audit_site", "parameters": {}}')
    ).toBe("Status only changes after a new audit.");
  });

  it("keeps ordinary text and non-tool JSON", () => {
    const text = 'Use `{ "send_page_view": false }` and gtag("consent", "default", {ad_storage: "denied"}).';
    expect(stripInlineToolCalls(text)).toBe(text);
  });

  it("handles nested parameters and braces inside strings", () => {
    expect(stripInlineToolCalls('A {"name": "explain_finding", "parameters": {"finding_id": "CN-1:{meta}"}} B')).toBe("A  B");
  });
});
