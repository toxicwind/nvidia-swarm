# nvidia-swarm

Consolidated Bun-only NVIDIA NIM swarm product. Owns the pens's NIM serving surface:

| Service | File | Port | Role |
|---------|------|------|------|
| **nim-queue** | `bin/nim-queue.ts` | 25189 | Central hub: rate-limit + cache, inflight dedup, 429 backoff |
| **nvidia-nim** | `bin/nvidia-nim.ts` | — | Classification layer: `limit | gone | bad | ok` verdicts |
| **nim-validation-middleware** | `bin/nim-validation-middleware.ts` | 25191 | Zod request validation before forwarding |
| **nim-kimi-sidecar** | `src/nim-kimi-sidecar.ts` | 25163 | Python-origin Kimi-K3 cold-aware sidecar (ported to Bun) |
| **nim-sweep-all** | `bin/nim-sweep-all.sh` | — | Live 200-model roster sweep |
| **nim-key-test** | `bin/nim-key-test.sh` | — | Key inventory + direct NIM endpoint test |

## Layout

```
nvidia-swarm/
├── bin/            runnable swarm services + ops scripts
│   ├── nim-queue.ts          :25189 central rate-limit/cache hub
│   ├── nvidia-nim.ts         classification layer (limit/gone/bad/ok)
│   ├── nim-validation-middleware.ts :25191 Zod validation
│   ├── nim-sweep-all.sh      model roster sweep
│   └── nim-key-test.sh       key inventory test
├── src/            library modules
│   └── nim-kimi-sidecar.ts :25163 Kimi-K3 cold-aware sidecar
├── tests/          bun test coverage
├── docs/           swarm runbooks
├── package.json
├── bunfig.toml
└── README.md
```

## Run

```
# central hub (rate-limit + cache + 429 backoff)
bun run queue            # :25189

# validation middleware (Zod)
bun run validate         # :25191

# Kimi-K3 sidecar (cold-aware)
bun run sidecar          # :25163

# ops
bun run sweep            # model roster sweep
bun run keys             # key inventory test
```

## Ports (SSOT)

`NIM_QUEUE=25189`, `NIM_VALIDATION=25191`, `NIM_KIMI_SIDECAR=25163`. Upstream default `herd :25100/v1`.

## Migration

Consolidated from:
- `barn/src/services/nim-queue.ts` → `bin/nim-queue.ts`
- `barn/src/services/nim-validation-middleware.ts` → `bin/nim-validation-middleware.ts`
- `pens/products/pens-ops/bin/nvidia-nim.ts` → `bin/nvidia-nim.ts`
- `pens/products/pens-ops/bin/nim-sweep-all.sh` → `bin/nim-sweep-all.sh`
- `pens/products/pens-ops/bin/nim-key-test.sh` → `bin/nim-key-test.sh`
- `pens/products/pens-ops/nim-kimi-sidecar.py` → `src/nim-kimi-sidecar.ts` (Bun port)
