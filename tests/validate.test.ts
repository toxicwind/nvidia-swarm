#!/usr/bin/env bun
// validate.test.ts — unit tests for nim-validation-middleware via handleRequest (HTTP simulation)
import { describe, it, expect } from "bun:test";
import { handleRequest } from "../bin/nim-validation-middleware.ts";

function req(method: string, url: string, body?: unknown, headers?: Record<string, string>): Request {
  const h = new Headers(headers);
  if (body !== undefined && !h.has("content-type")) h.set("content-type", "application/json");
  return new Request(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
}

describe("handleRequest health", () => {
  it("/health returns OK", async () => {
    const res = await handleRequest(req("GET", "http://localhost/health"));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
  });
});

describe("handleRequest /v1/validate", () => {
  it("accepts a minimal valid request", async () => {
    const res = await handleRequest(
      req("POST", "http://localhost/v1/validate", {
        model: "meta/llama-3.1-8b-instruct",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.valid).toBe(true);
    expect(data.errors).toEqual([]);
  });

  it("rejects missing model", async () => {
    const res = await handleRequest(
      req("POST", "http://localhost/v1/validate", {
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.valid).toBe(false);
    expect(data.errors.length).toBeGreaterThan(0);
  });

  it("rejects empty messages array", async () => {
    const res = await handleRequest(
      req("POST", "http://localhost/v1/validate", {
        model: "m",
        messages: [],
      }),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.valid).toBe(false);
  });

  it("rejects invalid message role", async () => {
    const res = await handleRequest(
      req("POST", "http://localhost/v1/validate", {
        model: "m",
        messages: [{ role: "ceo", content: "hi" }],
      }),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.valid).toBe(false);
  });

  it("rejects temperature out of range", async () => {
    const res = await handleRequest(
      req("POST", "http://localhost/v1/validate", {
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        temperature: 5,
      }),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.valid).toBe(false);
  });

  it("accepts valid tools", async () => {
    const res = await handleRequest(
      req("POST", "http://localhost/v1/validate", {
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        tools: [
          {
            type: "function",
            function: {
              name: "get_weather",
              arguments: '{"city":"string"}',
              parameters: { type: "object", properties: { city: { type: "string" } } },
            },
          },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.valid).toBe(true);
  });

  it("rejects non-object body", async () => {
    const res = await handleRequest(
      req("POST", "http://localhost/v1/validate", "not an object"),
    );
    // req.json() parses string → validateChatRequest returns valid:false (200)
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.valid).toBe(false);
  });
});

describe("handleRequest /v1/chat/completions", () => {
  it("422 on invalid request (missing messages)", async () => {
    const res = await handleRequest(
      req("POST", "http://localhost/v1/chat/completions", { model: "m" }),
    );
    expect(res.status).toBe(422);
  });
});

describe("handleRequest 404", () => {
  it("unknown path returns 404", async () => {
    const res = await handleRequest(req("GET", "http://localhost/nope"));
    expect(res.status).toBe(404);
  });
});
