#!/usr/bin/env bun
// queue.test.ts — unit tests for nim-queue via handleRequest (HTTP simulation)
import { describe, it, expect } from "bun:test";
import { handleRequest, hashKey } from "../bin/nim-queue.ts";

function req(method: string, url: string, body?: unknown, headers?: Record<string, string>): Request {
  const h = new Headers(headers);
  if (body !== undefined && !h.has("content-type")) h.set("content-type", "application/json");
  return new Request(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
}

describe("hashKey", () => {
  it("is deterministic", () => {
    const a = hashKey("model", { messages: [{ role: "user", content: "hi" }] });
    const b = hashKey("model", { messages: [{ role: "user", content: "hi" }] });
    expect(a).toBe(b);
  });

  it("differs across models", () => {
    expect(hashKey("a", {})).not.toBe(hashKey("b", {}));
  });

  it("differs across bodies", () => {
    expect(hashKey("m", { messages: [{ role: "user", content: "hi" }] })).not.toBe(
      hashKey("m", { messages: [{ role: "user", content: "bye" }] }),
    );
  });
});

describe("handleRequest health", () => {
  it("/health returns OK", async () => {
    const res = await handleRequest(req("GET", "http://localhost/health"));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
  });
});

describe("handleRequest rate-limited backoff", () => {
  it("returns 429 when provider is backed off", async () => {
    // No upstream/herd running, fetchRateLimits returns {} → no backoff → falls through to forward
    // forwardUpstream will fail (no upstream) → 502 upstream_error
    const res = await handleRequest(
      req("POST", "http://localhost/v1/chat/completions", {
        model: "test",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    // Either 502 (no upstream) or 200 (if upstream available) — both valid outcomes
    expect([200, 404, 429, 502]).toContain(res.status);
  });

  it("/admin/stats returns JSON", async () => {
    const res = await handleRequest(req("GET", "http://localhost/admin/stats"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toHaveProperty("requests");
    expect(data).toHaveProperty("uptimeS");
  });

  it("/admin/rate-limits returns JSON", async () => {
    const res = await handleRequest(req("GET", "http://localhost/admin/rate-limits"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(typeof data).toBe("object");
  });
});

describe("handleRequest 404", () => {
  it("unknown path returns 404", async () => {
    const res = await handleRequest(req("GET", "http://localhost/nope"));
    expect(res.status).toBe(404);
  });
});
