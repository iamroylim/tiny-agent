<div align="center">

# Tiny Agent

**A lightweight, durable, and inspectable TypeScript Agent Runtime.**

API Server / Worker decoupling · PostgreSQL leases &amp; `lease_version` fencing · Immutable S3/OSS checkpoints · Layered sandboxing &amp; isolated verification · Deterministic context &amp; run budgeting · Full-stack observability &amp; coding evals

[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17%20%2F%20PGlite-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

English | [简体中文](README.zh-CN.md)

</div>

---

Tiny Agent is a compact, production-oriented AI agent runtime built on Node.js 24 and TypeScript. Instead of hiding state inside an ephemeral HTTP loop, it separates a stateless **API Server** ([src/api/server.ts](src/api/server.ts), `createApiServer`) from horizontally scalable **Worker** processes ([src/worker/worker.ts](src/worker/worker.ts), `startWorker`) behind a single entrypoint ([src/entrypoints/start.ts](src/entrypoints/start.ts): `dev | api | worker`) and two environments only: **`dev`** (embedded PGlite + local objects) and **`prod`/`docker`** (PostgreSQL + S3/OSS + Redis). It delivers crash-resilient execution, human-in-the-loop approvals, Git-like session undo, isolated multi-file verification with autonomous self-correction, unified run budgeting, and step-level observability in a clean, readable codebase.

## Architecture

<p align="center">
  <img src="docs/figures/architecture-overview.svg" alt="Tiny Agent API Server, State Hub, and Execution Architecture" width="100%" />
</p>

- **Zero Direct RPC between API Server and Workers** — API Server and Worker processes share no direct network calls. All coordination converges on PostgreSQL, heavy state offloads to S3/OSS, and Redis serves purely as an optional low-latency acceleration bus.
- **PostgreSQL as Single Source of Truth (SSOT)** — 18 normalized tables (`runs`, `run_leases`, `model_calls`, `run_events`, `stored_objects`, `shared_note`, `sessions`, `project_prompts`, `knowledge_docs`, `memory_evidence`, `runtime_config`, `debug_frames`, `debug_controls`, `trace_spans`, `trace_scores`, `eval_batches`, `eval_results`, `child_runs`; defined in [src/infra/schema.sql](src/infra/schema.sql), [src/domains/memory/knowledge.ts](src/domains/memory/knowledge.ts), and [src/domains/memory/long-memory.ts](src/domains/memory/long-memory.ts)). Manages the run state machine, `Idempotency-Key` deduplication, single-active-run session locks, `FOR UPDATE SKIP LOCKED` claiming with partial indexes, monotonic `lease_version` fencing tokens, `lease_expires_at`, `steps_used`, `checkpoint_path`, budgets, events, traces, and persisted subagent outcomes.
- **Immutable Object Checkpoints (S3 / Aliyun OSS / Local FS)** — Every step commits a gzipped `Checkpoint = { loopState, files }` (a unified `files` workspace shared across project and demo modes) under a unique `checkpoints/<runId>/<leaseVersion>/<uuid>.json.gz` path with strict no-overwrite guards (`IfNoneMatch: *` / `x-oss-forbid-overwrite: true`). Model inputs over 32 KiB offload automatically to `model-inputs/<runId>/<leaseVersion>/<uuid>.json.gz`; orphan objects tracked in `stored_objects` are garbage-collected safely.
- **Degradable Redis Fast Path** — Pub/Sub ([src/infra/event-bus.ts](src/infra/event-bus.ts)) drives sub-second worker wakeups, real-time cancellation, and cross-process text and thinking delta streaming without persisting tokens to PostgreSQL. If Redis goes down, workers and SSE transparently fall back to PostgreSQL polling.

### Durable Execution &amp; Crash Recovery

<p align="center">
  <img src="docs/figures/worker-lifecycle.svg" alt="Worker Scheduling, Checkpoint Handoff, and Zombie Worker Fencing" width="100%" />
</p>

1. **Out-of-Transaction I/O**: Model requests, sandbox calls, and object uploads never hold open SQL transactions.
2. **Pre-Debited Step Budget &amp; Fencing (`lease_version`)**: Every claim increments `lease_version` and acquires a renewable lease (`lease_expires_at`, 15s TTL / 5s heartbeat). Before `commitCheckpoint()` switches `checkpoint_path` and `steps_used`, `withLease()` verifies `(id, lease_version, status='running', lease_expires_at > clock_timestamp())` inside a short row-locked transaction—blocking stale zombie workers from overwriting newer progress.
3. **Zero-Idle HITL Approvals**: When a mutating tool (`edit_file`, `write_file`, `delete_file`, `rename_file`, `run_shell`) or ask-gated tool requires approval, the worker persists `loopState.pendingToolCall` inside `Checkpoint`, sets `status='waiting'`, and releases its lease immediately. After approval, any available worker resumes the exact pending tool call from the verified checkpoint.
4. **Graceful Shutdown, Unified Budget &amp; Concurrent Slots**: Workers support configurable multi-slot concurrency (`TINY_WORKER_CONCURRENCY`), jittered fallback polling, lease-headroom guards before object uploads, unified `RunBudget` enforcement across parent and `child_runs` (`maxTotalCalls`, `maxTotalTokens`, `maxWallMs`), and immediate lease requeue on `SIGINT`/`SIGTERM`.

---

## Core Capabilities

| Capability | Implementation Highlights | Source |
| :--- | :--- | :--- |
| **Resumable Runtime Loop &amp; Self-Correction** | `runAgentLoop()` (`LoopState`) with `pendingToolCall` recovery, step &amp; unified `RunBudget` limits (`calls` / `tokens` / `wallMs`), identical-call breaker, stall detection, and `beforeFinish` autonomous self-correction (up to 2 repairs when independent project verification fails) | [src/core/runtime.ts](src/core/runtime.ts) · [src/core/budget.ts](src/core/budget.ts) · [src/domains/project/verify.ts](src/domains/project/verify.ts) |
| **Deterministic Context Engine** | Exact token budgeting (`o200k_base` / `cl100k_base` / `utf8`), `fitContextToBudget()` &amp; `buildModelInput()`, multi-tier degradation (project references → older reasoning → retrieval → micro-compaction → cached summary) | [src/core/context.ts](src/core/context.ts) |
| **Model Gateway &amp; Routing** | Unified Ollama &amp; OpenAI-compatible streaming, strict tool-call JSON validation, explicit `429`/`503` route fallback with automatic budget narrowing | [src/llm/gateway.ts](src/llm/gateway.ts) · [src/llm/router.ts](src/llm/router.ts) |
| **Layered Sandboxing &amp; Isolated Verification** | On-demand clean-env `tool-process` bound to `(runId, leaseVersion, sandboxId)` via `createLeaseSandbox`; MCP stdio + QuickJS WASM JS check (`js-check-client.ts`); isolated `run_project_check` (`test` / `typecheck` / `syntax`) via macOS Seatbelt or Linux Bubblewrap + Node `--permission`; opt-in Seatbelt, Bubblewrap &amp; Firecracker shell sandboxes | [src/sandbox/lease-sandbox.ts](src/sandbox/lease-sandbox.ts) · [src/sandbox/tool-process.ts](src/sandbox/tool-process.ts) · [src/sandbox/js-check-client.ts](src/sandbox/js-check-client.ts) · [src/sandbox/project-check.ts](src/sandbox/project-check.ts) · [src/sandbox/shell-sandbox.ts](src/sandbox/shell-sandbox.ts) |
| **Project Tools &amp; Subagent Orchestration** | Full workspace file lifecycle (`list_files`, `read_file`, `search_files`, `edit_file`, `write_file`, `delete_file`, `rename_file`, `diff_files`), versioned `update_plan`, and read-only `delegate_agents` persisted in PostgreSQL `child_runs` under shared `RunBudget` accounting | [src/domains/project/files.ts](src/domains/project/files.ts) · [src/core/subagents/subagents.ts](src/core/subagents/subagents.ts) · [src/core/subagents/schema.ts](src/core/subagents/schema.ts) |
| **Git-like Session Versioning** | Recursive parent-chain lineage, atomic session head advancement gated by verification (`published`), non-destructive `undo` preserving auditable branches | [src/infra/sessions.ts](src/infra/sessions.ts) · [src/infra/db.ts](src/infra/db.ts) |
| **Hybrid Memory &amp; Project Guidance** | Approval-gated knowledge retrieval, keyword + cosine/pgvector long-term memory (`knowledge_docs`, `memory_evidence`), untrusted `AGENTS.md` / `MEMORY.md` / `SKILL.md` injection isolation | [src/domains/memory/long-memory.ts](src/domains/memory/long-memory.ts) · [src/domains/project/guidance.ts](src/domains/project/guidance.ts) |
| **Full-Stack Observability &amp; Coding Evals** | Live dataflow inspector (`#flow`), Three.js step-level debugger (`#debug`), trace waterfalls (`#traces`), YAML eval matrices (`#eval`), and end-to-end multi-file coding evals (`npm run eval:agent` with immutable evaluator-owned fixtures, pass@1 / pass@k, self-correction &amp; false-claim gating) | [src/observability/trace.ts](src/observability/trace.ts) · [src/observability/debug.ts](src/observability/debug.ts) · [src/observability/evals.ts](src/observability/evals.ts) · [src/observability/agent-eval.ts](src/observability/agent-eval.ts) |

---

## Project Structure

```text
tiny-agent/
├── src/
│   ├── entrypoints/      # Process entrypoints: unified server (start.ts: dev | api | worker) & CLI (cli.ts)
│   ├── api/              # Stateless HTTP/SSE API server (server.ts, observe.ts)
│   ├── worker/           # Multi-slot concurrent worker pool, heartbeat, verification & graceful requeue (worker.ts)
│   ├── cli/              # Local CLI SQLite store (sqlite-store.ts) & workspace helpers (workspace.ts)
│   ├── core/             # Pure agent kernel: runAgentLoop, RunBudget, context engine, tools, subagents/
│   ├── llm/              # Model gateway, OpenAI/Ollama stream decoders, reasoning splitter, fallback router
│   ├── sandbox/          # lease-sandbox, tool-process, js-check-client/server, project-check, shell-sandbox, bwrap, seatbelt, firecracker
│   ├── infra/            # schema.sql (18 tables), db, transaction, bootstrap, object-store, oss, checkpoints, event-bus, sessions, settings
│   ├── observability/    # trace, debug, flow, inspection, context-preview, eval-suite, evals, agent-eval
│   └── domains/          # Modular domains: project/ (files, guidance, path, verify), memory/ (knowledge, long-memory), demo/ (verify-sum)
├── web/                  # Workbench UI (HTML pages, styles/, scripts/)
├── test/                 # Unit & integration tests mirrored by layer (core/llm/sandbox/cloud/domains)
├── eval/                 # Deterministic behavioral & real-task coding evals (repair.test.ts, coding-tasks.test.ts, suite.yaml)
├── infra/
│   ├── docker/           # Compose helpers, S3 readiness/object checks & Docker verification
│   └── sandbox/          # Firecracker guest, rootfs builder & systemd units
├── scripts/              # Docker/live-model checks, coding eval CLI (agent-eval.ts) & 20 fault experiments
├── skills/               # Built-in agent skills (fix-js/)
└── docs/                 # Architecture guides, beginner tutorials (docs/beginner/), ADRs & figures
```

---

## Quick Start

Requires **Node.js 24+**.

### 1. Local Dev Mode (`dev`, Zero External Dependencies)

Runs the API Server, Worker, embedded PGlite, local object directory (`TINY_DEV_DIR`), and `tool-process` in a single command:

```sh
npm ci --ignore-scripts

# Pull a tool-capable local model via Ollama (default: qwen3:4b-instruct)
ollama pull qwen3:4b-instruct
npm run dev
```

Open `http://127.0.0.1:4317` for the workbench (`#runs`), live flow inspector (`#flow`), traces (`#traces`), evals (`#eval`), 3D step debugger (`#debug`), and interactive beginner tutorials (`#learn`).

Optional environment flags:
- `TINY_DEV_DIR` — override the local PGlite + object storage directory (default `~/.local/state/tiny-agent/dev`)
- `TINY_DEV_REDIS=redis-server` — attach an ephemeral local Redis instance over Unix socket
- `TINY_MODEL=openai:<model-id>` — connect to an OpenAI-compatible endpoint (`OPENAI_BASE_URL`, default `http://127.0.0.1:1234`; for cloud HTTPS providers set `TINY_LLM_ALLOW_HOSTS=api.openai.com` and `OPENAI_API_KEY`)
- `TINY_MODEL=route:<name>` with `TINY_ROUTES` — configure ordered fallback routes with per-candidate cooldown circuit breaking, `Retry-After` handling, and reasoning/thinking block options (`reasoningEffort`, `think`, `interleavedThinking`, `thinkTagMode`; see [ADR 0005](docs/decisions/0005-model-gateway.md))
- `TINY_LLM_TTFT_MS` / `TINY_LLM_IDLE_MS` / `TINY_LLM_TIMEOUT_MS` — configure split first-byte (default `30000`), stream-idle (`15000`), and total (`300000`) model timeouts
- `TINY_MODEL=mock` — run without a live LLM using deterministic mock fixtures
- `TINY_SANDBOX_PROVIDER=seatbelt|bwrap|firecracker` — opt into isolated `run_shell` execution (`seatbelt` and `bwrap` support both single-file and multi-file project workspaces; `run_project_check` uses Seatbelt on macOS or Bubblewrap on Linux automatically)

### 2. Multi-Process Production / Docker Cluster (`prod` / `docker`)

Spins up PostgreSQL 17, SeaweedFS (S3), Redis 7.4, a stateless `api` node, and 2 concurrent `worker` replicas (with Bubblewrap isolation inside worker containers):

```sh
npm run docker                 # Start cluster on 127.0.0.1:4317 (override with TINY_DOCKER_PORT / TINY_DOCKER_SECRET)
npm run docker -- status       # Inspect containers
npm run docker -- redis-off    # Verify seamless Redis degradation
npm run docker -- redis-on     # Restore fast-path pub/sub
npm run docker -- down         # Tear down cluster (volumes preserved)
```

For standalone multi-process deployment without Compose (`TINY_MODEL` defaults to `mock` in `api`/`worker` roles unless configured):

```sh
# API Server
TINY_PG_URL=... TINY_S3_URL=... TINY_BUCKET=... TINY_S3_ID=... TINY_S3_SECRET=... npm run api

# Worker replicas (TINY_OBJECTS=oss also supports Aliyun OSS; TINY_WORKER_CONCURRENCY defaults to 4)
TINY_PG_URL=... TINY_S3_URL=... TINY_BUCKET=... TINY_S3_ID=... TINY_S3_SECRET=... TINY_WORKER_CONCURRENCY=8 npm run worker
```

### 3. Local CLI

```sh
npm run demo                                                  # Self-contained mock tool-loop verification
npm start -- run ./example "$MODEL" "Fix sum.js and verify"   # Run against a local directory with TTY approval
npm start -- resume ./example "$RUN_ID"                       # Resume an interrupted run
npm start -- trace ./example "$RUN_ID"                        # Print metadata-only trace
```

---

## Verification, Evals &amp; Fault Injection

```sh
npm run check                        # Typecheck, browser JS syntax checks, unit/integration tests & deterministic evals
npm run docker:check                 # Full Docker Compose cluster acceptance (failover + Redis outage)
npm run agent:check                  # End-to-end live local model acceptance (edit, verify, undo)
npm run eval:agent                   # Multi-file live coding agent evals (e.g. TINY_MODEL=qwen3:4b-instruct npm run eval:agent -- --trials=2)
npm run experiment                   # List 20 targeted fault & invariant tests
npm run experiment -- zombie-worker  # Verify lease_version fencing rejects stale worker commits
npm run experiment -- handoff        # Verify cross-worker approval handoff
npm run experiment -- object-failure # Verify atomic pointer safety on storage failures
```

---

## Documentation

- **Beginner Tutorials**: [Start Here (6 Lessons)](docs/beginner/README.md) · Also served live at `/#learn`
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
