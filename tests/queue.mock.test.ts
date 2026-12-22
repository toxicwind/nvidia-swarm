#!/usr/bin/env bun
// queue.mock.test.ts — mock-based tests for nim-queue covering all branches
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { handleRequest, hashKey, detectDrift, selfHeal } from "../bin/nim-queue.ts";

// Save original fetch
const origFetch = globalThis.fetch;

// Helper to create a mock fetch response
function mockFetch(response: Response | ((req: Request) => Promise<Response> | Response)) {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = typeof input === "string" ? new Request(input, init) : (input as Request);
    if (typeof response === "function") return response(req);
    return response;
  };
}

function req(method: string, url: string, body?: unknown, headers?: Record<string, string>): Request {
  const h = new Headers(headers);
  if (body !== undefined && !h.has("content-type")) h.set("content-type", "application/json");
  return new Request(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
}

beforeEach(() => {
  // Reset stats module-level is hard; just restore fetch
  globalThis.fetch = origFetch;
});

afterEach(() => {
  globalThis.fetch = origFetch;
});

describe("handleRequest with mocked fetch", () => {
  it("/health returns OK without calling fetch", async () => {
    let called = false;
    mockFetch(async () => { called = true; return new Response("x"); });
    const res = await handleRequest(req("GET", "http://localhost/health"));
    expect(called).toBe(false);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
  });

  it("/admin/stats returns JSON without calling fetch", async () => {
    let called = false;
    mockFetch(async () => { called = true; return new Response("x"); });
    const res = await handleRequest(req("GET", "http://localhost/admin/stats"));
    expect(called).toBe(false);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toHaveProperty("requests");
  });

  it("backoff path: provider backed off → 429", async () => {
    mockFetch(async (r) => {
      const u = new URL(r.url);
      if (u.pathname === "/admin/rate-limits") {
        return Response.json({
          providers: {
            nvidia: { backoff_ms: 60000, can_request: false },
          },
        });
      }
      return new Response("nope", { status: 404 });
    });
    const res = await handleRequest(
      req("POST", "http://localhost/v1/chat/completions", {
        model: "test",
        messages: [{ role: "user", content: "hi" }],
      }),
      { "x-nim-provider": "nvidia" },
    );
    expect(res.status).toBe(429);
    const data = await res.json();
    expect(data.error).toBe("rate_limited");
  });

  it("cache-hit path: returns cached response", async () => {
    const cached = { choices: [{ message: { content: "cached reply" } }] };
    mockFetch(async (r) => {
      const u = new URL(r.url);
      if (u.pathname === "/admin/rate-limits") {
        return Response.json({ providers: {} });
      }
      if (u.pathname === "/get" && u.searchParams.get("hash")) {
        return Response.json({ hit: true, response: JSON.stringify(cached) });
      }
      return new Response("nope", { status: 404 });
    });
    const res = await handleRequest(
      req("POST", "http://localhost/v1/chat/completions", {
        model: "test",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data._x_nim_queue.cache_hit).toBe(true);
    expect(data.choices?.[0]?.message?.content).toBe("cached reply");
  });

  it("forward → 200: cache miss then upstream 200", async () => {
    let storeCalled = false;
    mockFetch(async (r) => {
      const u = new URL(r.url);
      if (u.pathname === "/admin/rate-limits") {
        return Response.json({ providers: {} });
      }
      if (u.pathname === "/get") {
        return Response.json({ hit: false });
      }
      if (u.pathname === "/store") {
        storeCalled = true;
        return new Response("ok", { status: 200 });
      }
      return Response.json({ choices: [{ message: { content: "live reply" } }] });
    });
    const res = await handleRequest(
      req("POST", "http://localhost/v1/chat/completions", {
        model: "test",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(res.status).toBe(200);
    expect(storeCalled).toBe(true);
  });

  it("forward → 429: echoes capped retry-after", async () => {
    mockFetch(async (r) => {
      const u = new URL(r.url);
      if (u.pathname === "/admin/rate-limits") {
        return Response.json({ providers: {} });
      }
      if (u.pathname === "/get") {
        return Response.json({ hit: false });
      }
      return new Response(
        JSON.stringify({ error: "too many", retry_after_ms: 500000 }),
        { status: 429, headers: { "retry-after": "500" } },
      );
    });
    const res = await handleRequest(
      req("POST", "http://localhost/v1/chat/completions", {
        model: "test",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("x-nim-queue-429")).toBe("true");
    const data = await res.json();
    expect(data.retry_after_ms).toBe(120000); // capped
  });

  it("forward → upstream error: 502", async () => {
    mockFetch(async () => {
      throw new Error("ECONNREFUSED");
    });
    const res = await handleRequest(
      req("POST", "http://localhost/v1/chat/completions", {
        model: "test",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(res.status).toBe(502);
    const data = await res.json();
    expect(data.error).toBe("upstream_error");
  });

  it("404 unknown path", async () => {
    const res = await handleRequest(req("GET", "http://localhost/nope"));
    expect(res.status).toBe(404);
  });
});

describe("hashKey edge cases", () => {
  it("undefined values are skipped", () => {
    const a = hashKey("m", { messages: [{ role: "user", content: "hi" }], temperature: undefined });
    const b = hashKey("m", { messages: [{ role: "user", content: "hi" }] });
    expect(a).toBe(b);
  });

  it("empty body", () => {
    expect(typeof hashKey("m", {})).toBe("string");
    expect(hashKey("m", {}).length).toBe(64);
  });
});

describe("handleRequest additional branches", () => {
  it("streaming path: cache miss + stream=true skips cache lookup", async () => {
    mockFetch(async (r) => {
      const u = new URL(r.url);
      if (u.pathname === "/admin/rate-limits") {
        return Response.json({ providers: {} });
      }
      return Response.json({ choices: [{ message: { content: "stream reply" } }] });
    });
    const res = await handleRequest(
      req("POST", "http://localhost/v1/chat/completions", {
        model: "test",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    );
    expect(res.status).toBe(200);
  });

  it("GET /v1/ passthrough", async () => {
    mockFetch(async () => Response.json({ data: [] }));
    const res = await handleRequest(req("GET", "http://localhost/v1/models"));
    expect(res.status).toBe(200);
  });

  it("jsonResponse with extra headers", async () => {
    mockFetch(async (r) => {
      const u = new URL(r.url);
      if (u.pathname === "/admin/rate-limits") {
        return Response.json({ providers: {} });
      }
      return new Response("ok", { status: 200 });
    });
    const res = await handleRequest(
      req("POST", "http://localhost/v1/chat/completions", {
        model: "test",
        messages: [{ role: "user", content: "hi" }],
      }),
      { "x-nim-provider": "nvidia" },
    );
    expect(res.status).toBe(200);
  });

  it("429 body parse error falls back to raw body", async () => {
    mockFetch(async (r) => {
      const u = new URL(r.url);
      if (u.pathname === "/admin/rate-limits") {
        return Response.json({ providers: {} });
      }
      if (u.pathname === "/get") {
        return Response.json({ hit: false });
      }
      return new Response("not json at all", {
        status: 429,
        headers: { "retry-after": "5" },
      });
    });
    const res = await handleRequest(
      req("POST", "http://localhost/v1/chat/completions", {
        model: "test",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("x-nim-queue-429")).toBe("true");
  });
});

describe("drift detection", () => {
  it("detects port drift via override", () => {
    const d = detectDrift({ "env.NIM_QUEUE_PORT": "99999" });
    expect(d.drifted).toBe(true);
    expect(d.details.some((x) => x.includes("port"))).toBe(true);
  });

  it("detects upstream drift via override", () => {
    const d = detectDrift({ "env.NIM_QUEUE_UPSTREAM": "http://127.0.0.1:9999/v1" });
    expect(d.drifted).toBe(true);
    expect(d.details.some((x) => x.includes("upstream"))).toBe(true);
  });

  it("detects max_backoff_ms drift via override", () => {
    const d = detectDrift({ "env.NIM_QUEUE_MAX_BACKOFF_MS": "999999" });
    expect(d.drifted).toBe(true);
    expect(d.details.some((x) => x.includes("max_backoff_ms"))).toBe(true);
  });

  it("detects missing key via override → catch branch", () => {
    const d = detectDrift({ "env.NIM_QUEUE_PORT": "__MISSING__" });
    expect(d.drifted).toBe(true);
    expect(d.details.length).toBeGreaterThan(0);
  });

  it("selfHeal returns healed:false with actions when drift detected", () => {
    const h = selfHeal({ "env.NIM_QUEUE_PORT": "99999" });
    expect(h.healed).toBe(false);
    expect(h.actions.length).toBeGreaterThan(1);
    expect(h.actions.some((x) => x.includes("restart required"))).toBe(true);
  });

  it("upstream GET /v1/models passthrough", async () => {
    mockFetch(async (req) => {
      const u = new URL(req.url);
      expect(u.pathname).toBe("/v1/models");
      return Response.json({ data: [] });
    });
    const res = await handleRequest(req("GET", "http://localhost/v1/models"));
    expect(res.status).toBe(200);
  });

  it("health and stats via handleRequest without fetch", async () => {
    mockFetch(async () => { throw new Error("should not be called"); });
    const h = await handleRequest(req("GET", "http://localhost/health"));
    expect(h.status).toBe(200);
    expect(await h.text()).toBe("OK");
    const s = await handleRequest(req("GET", "http://localhost/admin/stats"));
    expect(s.status).toBe(200);
    const data = await s.json();
    expect(data.requests).toBeDefined();
  });

  it("POST /v1/chat/completions with body text parsing (req.text)", async () => {
    mockFetch(async (r) => {
      const u = new URL(r.url);
      if (u.pathname === "/admin/rate-limits") {
        return Response.json({ providers: {} });
      }
      return new Response("ok", { status: 200 });
    });
    const res = await handleRequest(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(res.status).toBe(200);
  });

  it("streaming GET passthrough path", async () => {
    mockFetch(async () => Response.json({ models: [] }));
    const res = await handleRequest(
      req("GET", "http://localhost/v1/models", undefined, { accept: "application/json" }),
    );
    expect(res.status).toBe(200);
  });

  it("POST /v1/chat/completions with 200 upstream and stream=true skips cache", async () => {
    mockFetch(async (r) => {
      const u = new URL(r.url);
      if (u.pathname === "/admin/rate-limits") {
        return Response.json({ providers: {} });
      }
      return Response.json({ choices: [{ message: { content: "streamed" } }] });
    });
    const res = await handleRequest(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "hi" }], stream: true }),
      }),
    );
    expect(res.status).toBe(200);
  });
});

