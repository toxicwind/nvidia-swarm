#!/usr/bin/env bun
// drift.test.ts — tests for detectDrift / selfHeal / /admin/drift / /admin/self-heal
import { describe, it, expect } from "bun:test";
import { handleRequest, detectDrift, selfHeal } from "../bin/nim-queue.ts";

function req(method: string, url: string): Request {
  return new Request(url, { method });
}

describe("detectDrift / selfHeal (no drift — config matches runtime)", () => {
  it("detectDrift returns not-drifted when bunfig matches runtime", () => {
    const d = detectDrift();
    expect(d.drifted).toBe(false);
    expect(d.details).toEqual([]);
  });

  it("selfHeal returns healed when no drift", () => {
    const h = selfHeal();
    expect(h.healed).toBe(true);
    expect(h.actions).toEqual(["no drift detected"]);
  });
});

describe("detectDrift drift paths (simulated via overrides)", () => {
  it("detects port drift", () => {
    const d = detectDrift({ "env.NIM_QUEUE_PORT": "99999" });
    expect(d.drifted).toBe(true);
    expect(d.details.some((x) => x.includes("port"))).toBe(true);
  });

  it("detects upstream drift", () => {
    const d = detectDrift({ "env.NIM_QUEUE_UPSTREAM": "http://127.0.0.1:9999/v1" });
    expect(d.drifted).toBe(true);
    expect(d.details.some((x) => x.includes("upstream"))).toBe(true);
  });

  it("detects max_backoff_ms drift", () => {
    const d = detectDrift({ "env.NIM_QUEUE_MAX_BACKOFF_MS": "999999" });
    expect(d.drifted).toBe(true);
    expect(d.details.some((x) => x.includes("max_backoff_ms"))).toBe(true);
  });

  it("detects all-three-keys drift simultaneously", () => {
    const d = detectDrift({
      "env.NIM_QUEUE_PORT": "99999",
      "env.NIM_QUEUE_UPSTREAM": "http://127.0.0.1:9999/v1",
      "env.NIM_QUEUE_MAX_BACKOFF_MS": "999999",
    });
    expect(d.drifted).toBe(true);
    expect(d.details.length).toBe(3);
  });
});

describe("selfHeal drift paths", () => {
  it("returns healed:false with actions when drift detected", () => {
    const h = selfHeal({ "env.NIM_QUEUE_PORT": "99999" });
    expect(h.healed).toBe(false);
    expect(h.actions.length).toBeGreaterThan(1);
    expect(h.actions.some((x) => x.includes("restart required"))).toBe(true);
  });
});

describe("/admin/drift endpoint", () => {
  it("returns 200 with drifted:false when no drift", async () => {
    const res = await handleRequest(req("GET", "http://localhost/admin/drift"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.drifted).toBe(false);
    expect(data.details).toEqual([]);
  });
});

describe("/admin/self-heal endpoint", () => {
  it("returns 200 with healed:true when no drift", async () => {
    const res = await handleRequest(
      req("POST", "http://localhost/admin/self-heal"),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.healed).toBe(true);
    expect(data.actions).toEqual(["no drift detected"]);
  });
});
