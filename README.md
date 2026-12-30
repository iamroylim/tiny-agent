<div align="center">

# Tiny Agent

**A lightweight, durable, and inspectable TypeScript Agent Runtime.**

Control/Worker decoupling · PostgreSQL lease &amp; fencing tokens · Immutable S3/OSS checkpoints · Layered sandboxing · Deterministic context budgeting · Full-stack observability

[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17%20%2F%20PGlite-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

English | [简体中文](README.zh-CN.md)

</div>

---

Tiny Agent is a compact, production-oriented AI agent runtime built on Node.js 24 and TypeScript. Instead of hiding state inside an ephemeral HTTP loop, it separates a stateless **Control Plane** from horizontally scalable **Worker** processes—delivering crash-resilient execution, human-in-the-loop approvals, Git-like session undo, isolated tool execution, and step-level observability in a clean, readable codebase.

## Architecture

<p align="center">
  <img src="docs/figures/architecture-overview.svg" alt="Tiny Agent Control, State Hub, and Execution Architecture" width="100%" />
</p>

- **Zero Direct RPC between Control and Workers** — Control and Worker processes share no direct network calls. All coordination converges on PostgreSQL, heavy state offloads to S3/OSS, and Redis serves purely as an optional low-latency acceleration bus.
- **PostgreSQL as Single Source of Truth (SSOT)** — Manages the run state machine, `Idempotency-Key` deduplication, single-active-run session locks, `FOR UPDATE SKIP LOCKED` claiming with partial indexes, monotonic `epoch` fencing tokens, budgets, events, and traces.
- **Immutable Object Checkpoints (S3 / Aliyun OSS / Local FS)** — Every step commits a gzipped run + workspace snapshot under a unique random key with strict no-overwrite guards (`IfNoneMatch: *` / `x-oss-forbid-overwrite: true`). Payloads over 32 KiB offload automatically; orphan objects are garbage-collected safely.
- **Degradable Redis Fast Path** — Pub/Sub drives sub-second worker wakeups, real-time cancellation, and cross-process token delta streaming without persisting tokens to PostgreSQL. If Redis goes down, workers and SSE transparently fall back to PostgreSQL polling.

### Durable Execution &amp; Crash Recovery

<p align="center">
  <img src="docs/figures/worker-lifecycle.svg" alt="Worker Scheduling, Checkpoint Handoff, and Zombie Worker Fencing" width="100%" />
</p>

1. **Out-of-Transaction I/O**: Model requests, sandbox calls, and object uploads never hold open SQL transactions.
2. **Pre-Debited Step Budget &amp; Fencing (`epoch`)**: Every claim increments `epoch` and acquires a renewable lease (15s TTL / 5s heartbeat). Before committing a snapshot pointer, `owned()` verifies `(id, epoch, status='running', lease_until > clock_timestamp())` inside a short row-locked transaction—blocking stale zombie workers from overwriting newer progress.
3. **Zero-Idle HITL Approvals**: When a mutating tool requires approval, the worker persists `run.pending`, sets `status='waiting'`, and releases its lease immediately. After approval, any available worker resumes the exact pending tool call from the verified snapshot.
4. **Graceful Shutdown &amp; Concurrent Slots**: Workers support configurable multi-slot concurrency (`TINY_WORKER_CONCURRENCY`), jittered fallback polling, lease-headroom guards before object uploads, and immediate lease requeue on `SIGINT`/`SIGTERM`.

---

## Core Capabilities

| Capability | Implementation Highlights | Source |
| :--- | :--- | :--- |
| **Resumable Runtime Loop** | Checkpoint recovery (`pending`), hard step budgets, identical-call circuit breaker, and no-new-evidence stall detection | [src/core/runtime.ts](src/core/runtime.ts) |
| **Deterministic Context Engine** | Exact token budgeting (`o200k_base` / `cl100k_base` / `utf8`), 4-tier degradation (references → retrieval → micro-compaction → cached summary) | [src/core/context.ts](src/core/context.ts) |
| **Model Gateway &amp; Routing** | Unified Ollama &amp; OpenAI-compatible streaming, strict tool-call JSON validation, explicit `429`/`503` route fallback with automatic budget narrowing | [src/llm/gateway.ts](src/llm/gateway.ts) · [src/llm/router.ts](src/llm/router.ts) |
| **Layered Sandboxing** | On-demand clean-env `envd` worker bound to `(runId, epoch, sandboxId)`, MCP stdio + QuickJS WASM JS verifier, opt-in macOS Seatbelt &amp; Linux Firecracker | [src/sandbox/binding.ts](src/sandbox/binding.ts) · [src/sandbox/envd.ts](src/sandbox/envd.ts) · [src/sandbox/index.ts](src/sandbox/index.ts) |
| **Git-like Session Versioning** | Recursive parent-chain lineage, atomic head advancement on publish, non-destructive `undo` that preserves auditable branches | [src/control/sessions.ts](src/control/sessions.ts) · [src/infra/db.ts](src/infra/db.ts) |
| **Hybrid Memory &amp; Project Guidance** | Approval-gated knowledge retrieval, keyword + cosine/pgvector long-term memory, untrusted `AGENTS.md` / `MEMORY.md` / `SKILL.md` injection isolation | [src/domains/memory/long-memory.ts](src/domains/memory/long-memory.ts) · [src/domains/project/guidance.ts](src/domains/project/guidance.ts) |
| **Full-Stack Observability &amp; Evals** | Live dataflow inspector (Messages / Worker / Sandbox / PG / Redis / OSS / Window), Three.js step-level debugger, trace waterfalls, and YAML eval matrices | [src/observability/trace.ts](src/observability/trace.ts) · [src/observability/debug.ts](src/observability/debug.ts) · [src/observability/evals.ts](src/observability/evals.ts) |

---

## Project Structure

```text
tiny-agent/
├── src/
│   ├── entrypoints/      # Process entrypoints: unified server (lab/control/worker) & CLI
│   ├── core/             # Pure agent kernel: runLoop, context budgeting, tools, orchestration
│   ├── llm/              # Model gateway, OpenAI/Ollama stream decoders, fallback router
│   ├── sandbox/          # Disposable envd process, epoch binding, MCP/QuickJS, Seatbelt/Firecracker
│   ├── infra/            # PostgreSQL schema & lease primitives, S3/OSS snapshots, Redis bus, bootstrap
│   ├── control/          # Stateless HTTP/SSE control plane, sessions, runtime settings, studio API
│   ├── worker/           # Multi-slot concurrent worker pool, heartbeat & graceful requeue
│   ├── observability/    # Trace spans, live flow inspector, 3D step debugger, promptfoo evals
│   └── domains/          # Modular workspaces: project files/guidance, memory/knowledge, personal calendar
├── web/                  # Workbench UI (HTML pages, styles/, scripts/)
├── test/                 # 160+ unit & integration tests mirrored by layer (core/llm/sandbox/cloud/domains)
├── eval/                 # Deterministic behavioral evaluations & YAML assertion suite
├── infra/                # Compose helpers, S3 readiness checks, Firecracker guest & systemd units
├── scripts/              # Cluster verification, acceptance checks & reproducible fault experiments
├── skills/               # Built-in agent skills
└── docs/                 # Architecture guides, ADRs, figures & operational references
```

---

## Quick Start

Requires **Node.js 24+**.

### 1. Local Embedded Mode (Zero External Dependencies)

Runs Control, Worker, embedded PGlite, local object directory, and `envd` in a single command:

```sh
npm ci --ignore-scripts

# Pull a tool-capable local model via Ollama (default: qwen3:4b-instruct)
ollama pull qwen3:4b-instruct
npm run lab
```

Open `http://127.0.0.1:4317` for the workbench, live flow inspector (`/#flow`), traces (`/#traces`), evals (`/#eval`), and 3D step debugger (`/#debug`).

Optional environment flags:
- `TINY_MODEL=openai:<model-id>` — connect to an OpenAI-compatible endpoint (`OPENAI_BASE_URL`, default `http://127.0.0.1:1234`; for cloud HTTPS providers set `TINY_LLM_ALLOW_HOSTS=api.openai.com` and `OPENAI_API_KEY`)
- `TINY_MODEL=route:<name>` with `TINY_ROUTES` — configure ordered fallback routes with per-candidate cooldown circuit breaking, `Retry-After` handling, and reasoning/thinking block options (`reasoningEffort`, `think`, `interleavedThinking`, `thinkTagMode`; see [ADR 0005](docs/decisions/0005-model-gateway.md))
- `TINY_LLM_TTFT_MS` / `TINY_LLM_IDLE_MS` / `TINY_LLM_TIMEOUT_MS` — configure split first-byte (default `30000`), stream-idle (`15000`), and total (`300000`) model timeouts
- `TINY_MODEL=offline` — run without a live LLM using deterministic offline fixtures
- `TINY_LAB_REDIS=redis-server` — attach an ephemeral local Redis instance over Unix socket

### 2. Multi-Process Cloud Cluster (Docker Compose)

Spins up PostgreSQL 17, SeaweedFS (S3), Redis 7.4, a stateless Control node, and 2 concurrent Worker replicas:

```sh
npm run cloud                 # Start cluster on 127.0.0.1:4317
npm run cloud -- status       # Inspect containers
npm run cloud -- redis-off    # Verify seamless Redis degradation
npm run cloud -- redis-on     # Restore fast-path pub/sub
npm run cloud -- down         # Tear down cluster (volumes preserved)
```

For standalone multi-process deployment without Compose:

```sh
# Control plane
TINY_PG_URL=... TINY_S3_URL=... TINY_BUCKET=... TINY_S3_ID=... TINY_S3_SECRET=... npm run control

# Worker replicas (TINY_OBJECTS=oss also supports Aliyun OSS; TINY_WORKER_CONCURRENCY defaults to 4)
TINY_PG_URL=... TINY_S3_URL=... TINY_BUCKET=... TINY_S3_ID=... TINY_S3_SECRET=... TINY_WORKER_CONCURRENCY=8 npm run worker
```

### 3. Local CLI

```sh
npm run demo                                                  # Self-contained offline tool-loop verification
npm start -- run ./example "$MODEL" "Fix sum.js and verify"   # Run against a local directory with TTY approval
npm start -- resume ./example "$RUN_ID"                       # Resume an interrupted run
npm start -- trace ./example "$RUN_ID"                        # Print metadata-only trace
```

---

## Verification &amp; Fault Injection

```sh
npm run check                        # Typecheck, browser JS syntax checks, 160+ tests & evals
npm run cloud:check                  # Full Docker Compose cluster acceptance (failover + Redis outage)
npm run agent:check                  # End-to-end live local model acceptance (edit, verify, undo)
npm run experiment                   # List 20 targeted fault & invariant tests
npm run experiment -- zombie-worker  # Verify epoch fencing rejects stale worker commits
npm run experiment -- handoff        # Verify cross-worker approval handoff
npm run experiment -- object-failure # Verify atomic pointer safety on storage failures
```

---

## Documentation

- **Architecture &amp; Technical Design**: [Technical Plan](docs/technical-plan.md) · [Cloud Runtime &amp; API Reference](docs/cloud.md) · [Cloud Storage Integration](docs/cloud-integration.md) · [Context Engineering](docs/context-engineering.md) · [Live Flow Observability](docs/live-flow.md)
- **Subsystems**: [Runtime Loop &amp; Policies](docs/runtime.md) · [Sandbox Providers](docs/sandbox-providers.md) · [Orchestration &amp; Subagents](docs/orchestration.md) · [Long-Term Memory](docs/long-memory.md) · [Project Workspaces](docs/project.md)
- **Architecture Decision Records (ADRs)**: [Memory](docs/decisions/0001-memory.md) · [Sandbox](docs/decisions/0002-sandbox.md) · [Session Workspace](docs/decisions/0003-session-workspace.md) · [Sandbox Lifecycle](docs/decisions/0004-sandbox-lifecycle.md) · [Model Gateway](docs/decisions/0005-model-gateway.md)

---

## Security &amp; Deployment Scope

- Designed as a single-tenant / self-hosted runtime without built-in multi-tenant authentication; bind to loopback or place behind a private gateway rather than exposing directly to the public internet.
- Project files, `AGENTS.md`, `MEMORY.md`, skills, and retrieved documents are injected strictly as untrusted data and can never grant tool permissions or bypass user approvals.
- Workspace imports enforce strict path validation (rejecting hidden paths, symlinks, hardlinks, credentials) and UTF-8 size quotas (up to 200 files, 256 KiB per file, 2 MiB total).

## License

Released under the [MIT License](LICENSE) by [@iamroylim](https://github.com/iamroylim).
