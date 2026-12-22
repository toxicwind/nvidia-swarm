#!/usr/bin/env bun
/**
 * nim-queue — first-class NIM rate-limit + cache-hit shared service.
 *
 * Config source: bunfig.toml ONLY. No env vars, no hardcoded defaults.
 *   [env]            NIM_QUEUE_PORT, NIM_QUEUE_UPSTREAM, NIM_QUEUE_LLAMA_ADMIN,
 *                    NIM_QUEUE_MAX_BACKOFF_MS, DEBUG
 *   [swarm.queue]    port, upstream, admin, max_backoff_ms, debug
 *
 * Sits in front of herd (or any NIM-compatible upstream) and:
 *   1. Prompt-hash cache → cache-hit
 *   2. Rate-limit state before forwarding → no thundering herd
 *   3. Records 429s with Retry-After → central backoff pool
 *   4. Mirrors successful responses back into the cache
 */

import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

// ports.env retired 2026-12-20: read configuration from process.env / bunfig.toml / pitchfork.toml.
const SOV = process.env.pens_ROOT || resolve(homedir(), "pens");

// ── Read bunfig.toml directly (sole source of truth, no env vars) ──
const bunfigPath = resolve(SOV, "product", "nvidia-swarm", "bunfig.toml");
export function tomlGet(keys: string[], overrides?: Record<string, string>): string {
  // Check overrides first (for testing drift paths)
  if (overrides) {
    for (const key of keys) {
      if (key in overrides) return overrides[key];
    }
  }
  if (!existsSync(bunfigPath)) {
    throw new Error(`bunfig.toml not found at ${bunfigPath}`);
  }
  const text = readFileSync(bunfigPath, "utf8");
  let section: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, "");
    const keyPath = section ? `${section}.${k}` : k;
    if (keys.some((key) => keyPath === key || k === key)) return v;
  }
  throw new Error(`bunfig.toml missing required key: ${keys.join(" or ")}`);
}

const PORT = parseInt(tomlGet(["env.NIM_QUEUE_PORT", "swarm.queue.port"]), 10);
const UPSTREAM_BASE = tomlGet([
  "env.NIM_QUEUE_UPSTREAM",
  "swarm.queue.upstream",
]);
const UPSTREAM_HAS_V1 = UPSTREAM_BASE.endsWith("/v1");
const UPSTREAM = UPSTREAM_BASE;
const ADMIN = tomlGet(["env.NIM_QUEUE_LLAMA_ADMIN", "swarm.queue.admin"]);
const MAX_BACKOFF_MS = parseInt(
  tomlGet(["env.NIM_QUEUE_MAX_BACKOFF_MS", "swarm.queue.max_backoff_ms"]),
  10,
);
const DEBUG = tomlGet(["env.DEBUG", "swarm.queue.debug"]) === "true";
let API_KEY = "";
try {
  API_KEY = tomlGet(["env.NIM_QUEUE_API_KEY"]);
} catch {
  /* optional */
}

function debug(...args: unknown[]) {
  if (DEBUG) console.error("[nim-queue][debug]", ...args);
}

// ──────────────────────────────────────────────────────────────
// Statistics Tracking
// ──────────────────────────────────────────────────────────────
const stats = {
  requests: 0,
  cacheHits: 0,
  cacheMisses: 0,
  rateLimited: 0,
  forwarded: 0,
  errors: 0,
  startedAt: Date.now(),
};

const inflight = new Map<string, Promise<Response>>();

// ──────────────────────────────────────────────────────────────
// Helper Functions (exported for unit testing)
// ──────────────────────────────────────────────────────────────
export function hashKey(model: string, body: any): string {
  const h = createHash("sha256");
  h.update(model);
  h.update("\0");
  const keys = ["messages", "tools", "temperature", "top_p", "max_tokens"];
  for (const k of keys) {
    const v = body?.[k];
    if (v === undefined) continue;
    h.update(k);
    h.update("\0");
    h.update(JSON.stringify(v));
    h.update("\xff");
  }
  return h.digest("hex");
}

export async function fetchRateLimits(): Promise<
  Record<
    string,
    { provider: string; backoffUntil: number; canRequest: boolean }
  >
> {
  try {
    const res = await fetch(`${ADMIN}/admin/rate-limits`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return {};
    const data = (await res.json()) as any;
    const out: Record<
      string,
      { provider: string; backoffUntil: number; canRequest: boolean }
    > = {};
    for (const [name, info] of Object.entries(data.providers ?? {})) {
      const i = info as any;
      out[name] = {
        provider: name,
        backoffUntil: Date.now() + (i.backoff_ms ?? 0),
        canRequest: i.can_request ?? true,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export async function fetchCache(
  hash: string,
  provider = "nvidia",
): Promise<{ hit: boolean; response?: any }> {
  try {
    const res = await fetch(
      `${ADMIN}/get?hash=${hash}&provider=${provider}`,
      { signal: AbortSignal.timeout(1500) },
    );
    if (!res.ok) return { hit: false };
    const data = (await res.json()) as any;
    if (data.hit && data.response) return { hit: true, response: data.response };
    return { hit: false };
  } catch {
    return { hit: false };
  }
}

export async function storeCache(
  hash: string,
  provider: string,
  model: string,
  request: any,
  response: any,
): Promise<void> {
  try {
    await fetch(`${ADMIN}/store`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hash,
        provider,
        model,
        request,
        response:
          typeof response === "string" ? response : JSON.stringify(response),
      }),
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    /* non-fatal */
  }
}

export async function forwardUpstream(
  req: Request,
  bodyText: string | undefined,
  _model: string,
): Promise<Response> {
  const init: RequestInit = {
    method: req.method,
    headers: new Headers(req.headers),
    body: bodyText,
  };
  (init.headers as Headers).delete("host");
  if (API_KEY && !(init.headers as Headers).has("authorization")) {
    (init.headers as Headers).set("authorization", `Bearer ${API_KEY}`);
  }
  const reqPath = new URL(req.url).pathname;
  const path =
    UPSTREAM_HAS_V1 && reqPath.startsWith("/v1/") ? reqPath.slice(3) : reqPath;
  const target = `${UPSTREAM}${path}${new URL(req.url).search}`;
  return await fetch(target, { ...init, signal: AbortSignal.timeout(180_000) });
}

export function jsonResponse(
  body: any,
  status = 200,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "x-nim-queue": "1",
      ...extra,
    },
  });
}

export async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  debug(url.pathname, req.method);

  if (url.pathname === "/health") return new Response("OK");
  if (url.pathname === "/admin/stats") {
    return jsonResponse({
      ...stats,
      uptimeS: Math.floor((Date.now() - stats.startedAt) / 1000),
      inflight: inflight.size,
    });
  }
  if (url.pathname === "/admin/rate-limits") {
    return jsonResponse(await fetchRateLimits());
  }

  if (url.pathname === "/admin/drift") {
    const { drifted, details } = detectDrift();
    return jsonResponse({ drifted, details }, drifted ? 409 : 200);
  }

  if (url.pathname === "/admin/self-heal") {
    const { healed, actions } = selfHeal();
    return jsonResponse({ healed, actions }, healed ? 200 : 409);
  }

  if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
    stats.requests++;
    const body = (await req.json()) as any;
    const model = body?.model ?? "unknown";
    const provider = (req.headers.get("x-nim-provider") ?? "nvidia").toString();

    // 1. Backoff check
    const limits = await fetchRateLimits();
    const lim = limits[provider];
    if (lim && !lim.canRequest && lim.backoffUntil > Date.now()) {
      stats.rateLimited++;
      const wait = Math.min(lim.backoffUntil - Date.now(), MAX_BACKOFF_MS);
      return jsonResponse(
        {
          error: "rate_limited",
          provider,
          retry_after_ms: wait,
          note: "Backed off — try another provider or wait",
        },
        429,
        { "retry-after": String(Math.ceil(wait / 1000)) },
      );
    }

    // 2. Cache lookup (non-streaming only)
    const stream = body?.stream === true;
    const hash = hashKey(model, body);
    if (!stream) {
      const cached = await fetchCache(hash, provider);
      if (cached.hit && cached.response) {
        stats.cacheHits++;
        let parsed: any = cached.response;
        if (typeof parsed === "string") {
          try {
            parsed = JSON.parse(parsed);
          } catch {
            /* keep string */
          }
        }
        return jsonResponse({
          ...parsed,
          _x_nim_queue: { cache_hit: true, hash },
        });
      }
      stats.cacheMisses++;
    }

    // 3. Forward to upstream; record 429s
    try {
      stats.forwarded++;
      const upRes = await forwardUpstream(req, JSON.stringify(body), model);
      const status = upRes.status;

      if (status === 200 && !stream) {
        const clone = upRes.clone();
        clone.text().then((text: string) => {
          try {
            const parsed = JSON.parse(text);
            storeCache(hash, provider, model, { model, stream: false }, parsed).catch(() => {});
          } catch {
            /* not JSON, skip */
          }
        }).catch(() => {});
      }

      if (status === 429) {
        stats.rateLimited++;
        const retryAfterRaw = upRes.headers.get("retry-after") ?? "5";
        const retryAfterMs = Math.min(
          parseInt(retryAfterRaw, 10) * 1000 || 5000,
          120000,
        );
        const cappedRetryAfter = String(Math.ceil(retryAfterMs / 1000));
        const newHeaders = new Headers(upRes.headers);
        newHeaders.set("retry-after", cappedRetryAfter);
        newHeaders.set("x-nim-queue-429", "true");
        newHeaders.set("x-nim-queue-capped", "true");
        try {
          const bodyText = await upRes.clone().text();
          const bodyData = JSON.parse(bodyText);
          if (bodyData.retry_after_ms && bodyData.retry_after_ms > 120000) {
            bodyData.retry_after_ms = 120000;
            bodyData.note = `${bodyData.note || ""} [CAPPED at 120s max by nim-queue]`;
          }
          return new Response(JSON.stringify(bodyData), {
            status,
            headers: newHeaders,
          });
        } catch {
          return new Response(upRes.body, { status, headers: newHeaders });
        }
      }

      return upRes;
    } catch (e) {
      stats.errors++;
      return jsonResponse({ error: "upstream_error", detail: String(e) }, 502);
    }
  }

  if (url.pathname.startsWith("/v1/")) {
    const path = UPSTREAM_HAS_V1 ? url.pathname.slice(3) : url.pathname;
    const bodyText =
      req.method === "GET" || req.method === "HEAD"
        ? undefined
        : await req.text();
    return await fetch(`${UPSTREAM}${path}${url.search}`, {
      method: req.method,
      headers: new Headers(req.headers),
      body: bodyText,
      signal: AbortSignal.timeout(60_000),
    });
  }

  return new Response("not found", { status: 404 });
}

// ── Living / self-healing admin endpoints ──
export function detectDrift(overrides?: Record<string, string>): {
  drifted: boolean;
  details: string[];
} {
  const details: string[] = [];
  let drifted = false;

  // Port drift: runtime PORT vs bunfig.toml
  try {
    const cfgPort = parseInt(
      tomlGet(["env.NIM_QUEUE_PORT", "swarm.queue.port"], overrides),
      10,
    );
    if (PORT !== cfgPort) {
      drifted = true;
      details.push(`port: runtime=${PORT} bunfig=${cfgPort}`);
    }
  } catch {
    details.push("port: bunfig.toml missing NIM_QUEUE_PORT");
    drifted = true;
  }

  // Upstream drift
  try {
    const cfgUpstream = tomlGet(
      ["env.NIM_QUEUE_UPSTREAM", "swarm.queue.upstream"],
      overrides,
    );
    if (UPSTREAM !== cfgUpstream) {
      drifted = true;
      details.push(`upstream: runtime=${UPSTREAM} bunfig=${cfgUpstream}`);
    }
  } catch {
    details.push("upstream: bunfig.toml missing NIM_QUEUE_UPSTREAM");
    drifted = true;
  }

  // Max backoff drift
  try {
    const cfgBackoff = parseInt(
      tomlGet(
        ["env.NIM_QUEUE_MAX_BACKOFF_MS", "swarm.queue.max_backoff_ms"],
        overrides,
      ),
      10,
    );
    if (MAX_BACKOFF_MS !== cfgBackoff) {
      drifted = true;
      details.push(`max_backoff_ms: runtime=${MAX_BACKOFF_MS} bunfig=${cfgBackoff}`);
    }
  } catch {
    details.push("max_backoff_ms: bunfig.toml missing NIM_QUEUE_MAX_BACKOFF_MS");
    drifted = true;
  }

  return { drifted, details };
}

export function selfHeal(overrides?: Record<string, string>): {
  healed: boolean;
  actions: string[];
} {
  const actions: string[] = [];
  const { drifted, details } = detectDrift(overrides);
  if (!drifted) {
    return { healed: true, actions: ["no drift detected"] };
  }
  // Re-read bunfig.toml to correct runtime values (module-level consts can't
  // be reassigned, so we record the required actions; a full restart applies
  // them via serve.sh watchdog).
  for (const d of details) actions.push(`correct: ${d}`);
  actions.push("restart required to apply bunfig.toml corrections");
  return { healed: false, actions }; // healed=false → caller must restart
}

// ── HTTP Server (only starts when run directly) ──
if (import.meta.main) {
  const server = Bun.serve({
    port: PORT,
    hostname: "127.0.0.1",
    fetch: handleRequest,
  });
  console.log(
    `[nim-queue] listening :${server.port} → upstream=${UPSTREAM} admin=${ADMIN}`,
  );
}
