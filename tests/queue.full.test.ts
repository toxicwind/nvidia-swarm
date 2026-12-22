#!/usr/bin/env bun
// queue.full.test.ts — full branch coverage for nim-queue via mocked fetch
import { describe, it, expect, afterEach } from "bun:test";
import { handleRequest } from "../bin/nim-queue.ts";

const origFetch = globalThis.fetch;

function mockFetch(handler: (req: Request) => Promise<Response> | Response) {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = typeof input === "string" ? new Request(input, init) : (input as Request);
    return handler(req);
  };
}

afterEach(() => {
  globalThis.fetch = origFetch;
});

function postChat(body: unknown, headers?: Record<string, string>) {
  const h = new Headers(headers);
  if (!h.has("content-type")) h.set("content-type", "application/json");
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: h,
    body: JSON.stringify(body),
  });
}

describe("nim-queue full branch coverage", () => {
  it("passthrough GET /v1/models", async () => {
    mockFetch(async () => Response.json({ data: [] }));
    const res = await handleRequest(new Request("http://localhost/v1/models"));
    expect(res.status).toBe(200);
  });

  it("streaming forward passes body through", async () => {
    mockFetch(async () =>
      new Response("data: {\"done\":true}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    );
    const res = await handleRequest(
      postChat({
        model: "test",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    );
    expect(res.status).toBe(200);
  });

  it("429 path sets x-nim-queue-429 header", async () => {
    mockFetch(async (req) => {
      const u = new URL(req.url);
      if (u.pathname === "/admin/rate-limits") {
        return Response.json({ providers: {} });
      }
      if (u.pathname === "/get") {
        return Response.json({ hit: false });
      }
      return new Response(JSON.stringify({ error: "x" }), {
        status: 429,
        headers: { "retry-after": "5" },
      });
    });
    const res = await handleRequest(postChat({
      model: "test",
      messages: [{ role: "user", content: "hi" }],
    }));
    expect(res.status).toBe(429);
    expect(res.headers.get("x-nim-queue-429")).toBe("true");
  });

  it("backoff path returns 429 with retry-after", async () => {
    mockFetch(async (req) => {
      const u = new URL(req.url);
      if (u.pathname === "/admin/rate-limits") {
        return Response.json({
          providers: { nvidia: { backoff_ms: 60000, can_request: false } },
        });
      }
      return new Response("nope", { status: 404 });
    });
    const res = await handleRequest(postChat({
      model: "test",
      messages: [{ role: "user", content: "hi" }],
    }, { "x-nim-provider": "nvidia" }));
    expect(res.status).toBe(429);
  });

  it("upstream error → 502 upstream_error", async () => {
    mockFetch(async () => {
      throw new TypeError("network down");
    });
    const res = await handleRequest(postChat({
      model: "test",
      messages: [{ role: "user", content: "hi" }],
    }));
    expect(res.status).toBe(502);
    const data = await res.json();
    expect(data.error).toBe("upstream_error");
  });

  it("unknown path returns 404", async () => {
    mockFetch(async () => new Response("nope", { status: 404 }));
    const res = await handleRequest(new Request("http://localhost/random"));
    expect(res.status).toBe(404);
  });

  it("cache store called on 200 non-streaming", async () => {
    let stored = false;
    mockFetch(async (req) => {
      const u = new URL(req.url);
      if (u.pathname === "/admin/rate-limits") {
        return Response.json({ providers: {} });
      }
      if (u.pathname === "/get") {
        return Response.json({ hit: false });
      }
      if (u.pathname === "/store") {
        stored = true;
        return new Response("ok", { status: 200 });
      }
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    });
    const res = await handleRequest(postChat({
      model: "test",
      messages: [{ role: "user", content: "hi" }],
    }));
    expect(res.status).toBe(200);
    expect(stored).toBe(true);
  });
});
