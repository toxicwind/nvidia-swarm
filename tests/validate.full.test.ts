#!/usr/bin/env bun
// validate.full.test.ts — full branch coverage for nim-validation via mocked fetch
import { describe, it, expect, afterEach } from "bun:test";
import { handleRequest } from "../bin/nim-validation-middleware.ts";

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

function postChat(body: unknown) {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("nim-validation full branch coverage", () => {
  it("/health returns OK", async () => {
    mockFetch(async () => new Response("nope"));
    const res = await handleRequest(new Request("http://localhost/health"));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
  });

  it("/v1/validate accepts valid request", async () => {
    mockFetch(async () => new Response("nope"));
    const res = await handleRequest(
      new Request("http://localhost/v1/validate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "m",
          messages: [{ role: "user", content: "hi" }],
        }),
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.valid).toBe(true);
  });

  it("/v1/chat/completions forwards to upstream 200", async () => {
    mockFetch(async (req) => {
      const u = new URL(req.url);
      if (u.pathname === "/v1/chat/completions") {
        return Response.json({ choices: [{ message: { content: "ok" } }] });
      }
      return new Response("nope", { status: 404 });
    });
    const res = await handleRequest(postChat({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
    }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.choices?.[0]?.message?.content).toBe("ok");
  });

  it("/v1/chat/completions 422 on invalid", async () => {
    mockFetch(async () => new Response("nope"));
    const res = await handleRequest(postChat({ model: "m" })); // missing messages
    expect(res.status).toBe(422);
  });

  it("/v1/chat/completions upstream error → 500", async () => {
    mockFetch(async () => {
      throw new Error("upstream down");
    });
    const res = await handleRequest(postChat({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
    }));
    expect(res.status).toBe(500);
  });

  it("passthrough GET /v1/models", async () => {
    mockFetch(async () => Response.json({ data: [] }));
    const res = await handleRequest(new Request("http://localhost/v1/models"));
    expect(res.status).toBe(200);
  });

  it("unknown path returns 404", async () => {
    mockFetch(async () => new Response("nope", { status: 404 }));
    const res = await handleRequest(new Request("http://localhost/nope"));
    expect(res.status).toBe(404);
  });
});
