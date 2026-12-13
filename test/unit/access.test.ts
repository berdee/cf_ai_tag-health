import { describe, expect, it } from "vitest";
import { auditPermission, callerFromHeaders, configPermission, webhookPermission } from "../../src/shared/access";
import { HOUR_MS, rollingWindow } from "../../src/shared/rate-limit";

const anon = { kind: "user" as const, principal: "anon" as const, client: "c1" };
const token = { kind: "user" as const, principal: "token" as const, client: "c1" };

describe("access policy", () => {
  it("anonymous visitors may audit only the demo shop", () => {
    expect(auditPermission(anon, true).ok).toBe(true);
    expect(auditPermission(anon, false).ok).toBe(false);
  });

  it("the access token unlocks other sites; system audits are always allowed", () => {
    expect(auditPermission(token, false).ok).toBe(true);
    expect(auditPermission({ kind: "system" }, false).ok).toBe(true);
  });

  it("settings and webhooks need the token", () => {
    expect(configPermission(anon).ok).toBe(false);
    expect(configPermission(token).ok).toBe(true);
    expect(webhookPermission(anon).ok).toBe(false);
    expect(webhookPermission(token).ok).toBe(true);
  });

  it("anything but the exact trusted header value is anonymous", () => {
    expect(callerFromHeaders(new Headers({ "x-th-principal": "TOKEN" }))).toMatchObject({ principal: "anon" });
    expect(callerFromHeaders(new Headers({ "x-th-principal": "token", "x-th-client": "abc" }))).toEqual({
      kind: "user",
      principal: "token",
      client: "abc"
    });
  });
});

describe("per-IP rolling hourly limit", () => {
  const now = 10 * HOUR_MS;
  it("allows up to the limit within an hour", () => {
    expect(rollingWindow([now - 1000, now - 2000], now, 3)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(rollingWindow([now - 1000, now - 2000, now - 3000], now, 3).allowed).toBe(false);
  });

  it("audits older than an hour no longer count", () => {
    expect(rollingWindow([now - HOUR_MS - 1, now - HOUR_MS, now - 1000], now, 2).allowed).toBe(true);
  });

  it("says when the oldest counted audit ages out", () => {
    const r = rollingWindow([now - 10 * 60_000, now - 50 * 60_000], now, 2);
    expect(r).toEqual({ allowed: false, retryAfterSeconds: 10 * 60 });
  });
});
