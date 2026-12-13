/**
 * Shape-preserving redaction: values of known PII parameters are replaced by
 * a descriptor so checks (e.g. PL-2 "is it sha256?") still work, but the
 * value itself is never stored.
 */
const PII_KEYS = /^(ud\[(em|ph|fn|ln|db|ge|ct|st|zp|country|external_id)\]|em|ph|email|e-mail|phone|user_email|user_phone|fn|ln|external_id)$/i;

export function describeValue(value: string): string {
  if (/^[a-f0-9]{64}$/i.test(value)) return "<sha256>";
  const kind = value.includes("@") ? "email" : /^\+?[\d\s().-]{7,}$/.test(value) ? "phone" : "text";
  return `<redacted:${kind}:len=${value.length}>`;
}

function redactParams(params: URLSearchParams): boolean {
  let changed = false;
  for (const [key, value] of [...params]) {
    if (PII_KEYS.test(key) && value) {
      params.set(key, describeValue(value));
      changed = true;
    }
  }
  return changed;
}

export function redactUrl(raw: string, maxLength = 2000): string {
  let out = raw;
  try {
    const url = new URL(raw);
    if (redactParams(url.searchParams)) out = url.toString();
  } catch {
    // leave unparseable URLs as-is
  }
  return out.length > maxLength ? `${out.slice(0, maxLength)}…` : out;
}

/** Redacts form-encoded bodies (GA4/Meta beacons); other bodies are truncated only. */
export function redactBody(body: string | undefined, maxLength = 2000): string | undefined {
  if (!body) return undefined;
  let out = body;
  if (/^[^{[]/.test(body) && body.includes("=")) {
    out = body
      .split("\n")
      .map((line) => {
        const params = new URLSearchParams(line);
        return redactParams(params) ? params.toString() : line;
      })
      .join("\n");
  }
  return out.length > maxLength ? `${out.slice(0, maxLength)}…` : out;
}
