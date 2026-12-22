#!/usr/bin/env bun
// live.test.ts — live integration tests for nvidia-swarm, gated by NIM_LIVE=1
import { describe, it, expect } from "bun:test";

const NIM_LIVE = process.env.NIM_LIVE === "1";
const QUEUE_URL = "http://127.0.0.1:25189";
const VALIDATE_URL = "http://127.0.0.1:25191";

describe.skipIf(!NIM_LIVE)("nvidia-swarm live integration", () => {
  it("nim-queue /health returns OK", async () => {
    const res = await fetch(`${QUEUE_URL}/health`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
  });

  it("nim-queue /admin/stats returns valid JSON", async () => {
    const res = await fetch(`${QUEUE_URL}/admin/stats`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toHaveProperty("requests");
    expect(data).toHaveProperty("uptimeS");
  });

  it("nim-validation /health returns OK", async () => {
    const res = await fetch(`${VALIDATE_URL}/health`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
  });

  it("nim-validation /v1/validate accepts valid request", async () => {
    const res = await fetch(`${VALIDATE_URL}/v1/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "meta/llama-3.1-8b-instruct",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.valid).toBe(true);
  });

  it("nim-validation /v1/validate rejects missing model", async () => {
    const res = await fetch(`${VALIDATE_URL}/v1/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.valid).toBe(false);
  });

  it("nim-validation /v1/chat/completions 422 on invalid", async () => {
    const res = await fetch(`${VALIDATE_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(res.status).toBe(422);
  });
});
