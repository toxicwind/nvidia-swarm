#!/usr/bin/env bun
// nvidia-swarm.live.ts — tau live integration test for nvidia-swarm
// Run as: NIM_LIVE=1 bun nvidia-swarm.live.ts
//
// Spins up real nim-queue (:25189) and nim-validation (:25191) services,
// verifies health/stats/validate endpoints, and runs end-to-end
// queue→validation→upstream. Uses tau builder/judge pattern: each check
// is a "builder" that produces evidence, and a "judge" asserts the
// evidence meets the acceptance criteria.
//
// Requires services to be running OR starts them via serve.sh.
// Gated by NIM_LIVE=1 — skipped in normal `bun test`.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const NIM_LIVE = process.env.NIM_LIVE === "1";
const QUEUE_URL = "http://127.0.0.1:25189";
const VALIDATE_URL = "http://127.0.0.1:25191";
const SWARM_ROOT = resolve(
  process.env.pens_ROOT || resolve(process.env.HOME!, "pens"),
  "products",
  "nvidia-swarm",
);

// ── tau builder/judge pattern ──
// Each builder returns {ok, evidence}. Each judge asserts evidence.
function buildHealthCheck(name: string, url: string) {
  return async (): Promise<{ ok: boolean; evidence: unknown }> => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const body = await res.text();
      return {
        ok: res.status === 200,
        evidence: { name, status: res.status, body },
      };
    } catch (e: any) {
      return { ok: false, evidence: { name, error: String(e) } };
    }
  };
}

function judge(ok: boolean, evidence: unknown, label: string) {
  if (!ok) {
    console.error(`  ✗ JUDGE FAIL: ${label}`);
    console.error(`     evidence: ${JSON.stringify(evidence)}`);
    process.exit(1);
  }
  console.log(`  ✓ ${label}`);
}

async function waitFor(url: string, ms = 15000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.status === 200) return true;
    } catch {
      /* not ready yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

let queueProc: any = null;
let validateProc: any = null;

async function startServices() {
  console.log("  → starting nvidia-swarm services via serve.sh...");
  queueProc = spawn("bun", ["bin/nim-queue.ts"], {
    cwd: SWARM_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NIM_QUEUE_PORT: "25189" },
  });
  validateProc = spawn("bun", ["bin/nim-validation-middleware.ts"], {
    cwd: SWARM_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NIM_VALIDATION_PORT: "25191" },
  });

  queueProc.stdout?.on("data", (d: Buffer) => process.stdout.write(d));
  validateProc.stdout?.on("data", (d: Buffer) => process.stdout.write(d));

  const qReady = await waitFor(`${QUEUE_URL}/health`);
  const vReady = await waitFor(`${VALIDATE_URL}/health`);
  return qReady && vReady;
}

async function stopServices() {
  if (queueProc) queueProc.kill();
  if (validateProc) validateProc.kill();
}

describe.skipIf(!NIM_LIVE)("nvidia-swarm live integration (tau builder/judge)", () => {
  it("starts services and both are healthy", async () => {
    const ready = await startServices();
    judge(ready, { queue: QUEUE_URL, validate: VALIDATE_URL }, "services healthy");

    const qHealth = await buildHealthCheck("queue", `${QUEUE_URL}/health`)();
    judge(qHealth.ok, qHealth.evidence, "queue /health OK");

    const vHealth = await buildHealthCheck("validate", `${VALIDATE_URL}/health`)();
    judge(vHealth.ok, vHealth.evidence, "validation /health OK");

    await stopServices();
  });

  it("queue /admin/stats returns valid JSON", async () => {
    await startServices();
    try {
      const res = await fetch(`${QUEUE_URL}/admin/stats`, {
        signal: AbortSignal.timeout(5000),
      });
      judge(res.status === 200, { status: res.status }, "queue /admin/stats 200");
      const data = await res.json();
      judge(typeof data === "object", data, "queue stats is object");
      judge(
        "requests" in data && "uptimeS" in data,
        data,
        "queue stats has requests+uptimeS",
      );
    } finally {
      await stopServices();
    }
  });

  it("validation /v1/validate accepts valid request", async () => {
    await startServices();
    try {
      const res = await fetch(`${VALIDATE_URL}/v1/validate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "meta/llama-3.1-8b-instruct",
          messages: [{ role: "user", content: "hi" }],
        }),
        signal: AbortSignal.timeout(5000),
      });
      judge(res.status === 200, { status: res.status }, "validate accepts valid");
      const data = await res.json();
      judge(data.valid === true, data, "validate returns valid:true");
    } finally {
      await stopServices();
    }
  });

  it("validation /v1/chat/completions 422 on invalid", async () => {
    await startServices();
    try {
      const res = await fetch(`${VALIDATE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [] }),
        signal: AbortSignal.timeout(5000),
      });
      judge(res.status === 422, { status: res.status }, "validate rejects invalid");
    } finally {
      await stopServices();
    }
  });

  it("end-to-end: queue forwards to upstream (or 502 if no upstream)", async () => {
    await startServices();
    try {
      const res = await fetch(`${QUEUE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "test",
          messages: [{ role: "user", content: "hi" }],
        }),
        signal: AbortSignal.timeout(10000),
      });
      // 200 if upstream reachable, 502 if not — both are valid outcomes
      judge([200, 429, 502].includes(res.status), { status: res.status }, "queue forwards (200/429/502)");
    } finally {
      await stopServices();
    }
  });
});

// ── Standalone run (not via bun test) ──
if (import.meta.main && NIM_LIVE) {
  console.log("=== nvidia-swarm Live Integration ===\n");
  const ready = await startServices();
  if (!ready) {
    console.error("  ✗ services did not become ready");
    process.exit(1);
  }
  let failures = 0;
  const checks = [
    ["queue /health", `${QUEUE_URL}/health`],
    ["validate /health", `${VALIDATE_URL}/health`],
  ];
  for (const [label, url] of checks) {
    const r = await buildHealthCheck(label, url)();
    judge(r.ok, r.evidence, label);
    if (!r.ok) failures++;
  }
  await stopServices();
  if (failures > 0) {
    console.error(`\n  ✗ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\n=== nvidia-swarm: All live checks passed ===\n");
}
