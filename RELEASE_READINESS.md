# Final verification — 2026-12-23

The complete working-tree diff, including the three pre-existing untracked source/test files, is functionally acceptable after the Node runtime correction below. No unrelated changes or unnecessary new mechanisms requiring removal were found. Queue leases, bounded Lua operations, durable acknowledgments, duplicate suppression, data-error isolation, and cancellation address the Phase 2 requirements. No production service, credential, or production data was accessed or changed.

**Readiness:** the functional release candidate passes local verification. Unconditional production clearance is **not established**: existing dependency audit advisories include critical/high severity, with reachability NOT VERIFIED. Managed-service behavior and production fleet state are also NOT VERIFIED. Nothing was deployed or committed.

## Final-pass changes

- `server/Dockerfile`: both server stages now use `node:22-alpine`. The original Node 20 image produced `EBADENGINE` for locked `@langchain/openai@1.5.10` and `openai@7.8.0`, which require Node >=22. The corrected image built and ran on Node 22.24.0.
- `README.md`: backend runtime and local prerequisites corrected to Node 22 / 22.12+.
- `RELEASE_READINESS.md`: this report and deployment procedure.

No application source, dependencies, lockfiles, schema, or pre-existing implementation changes were edited in this pass. One verification-harness assertion initially read only Docker stdout; capturing stderr corrected the harness, and both shutdown scenarios then passed.

Ignored local evidence remains under `server/tmp/release-verification/`: `verify.cjs`, `shutdown.cjs`, `benchmark.cjs`, `api-benchmark.cjs`, `integration-results.json`, `real-worker-benchmark.json`, and `api-benchmark.json`. These contain synthetic fixtures, not credentials. They are outside the release diff.

## Verification results

Services were disposable, loopback-published containers: Redis 7.4.9, PostgreSQL 16.14, pgvector 0.8.5. Host tests used Node 22.18.0. The production schema was applied unchanged to separate disposable databases, with its generated full-text column, constraints, indexes, and `embedding vector(1536)`.

| Check | Actual result |
| --- | --- |
| Server `npm.cmd test` / TypeScript build | PASS, 21/21 tests |
| Client `npm.cmd test` | PASS, 5/5 tests |
| Client production build, lint, explicit `tsc -b` | PASS; existing bundle-size warning |
| Both production Compose `config --quiet` validations | PASS, using the production example environment |
| Server and client Docker builds | PASS; server rebuilt after runtime fix |
| API/container/Nginx smoke | `/health` 200; frontend 200; proxied unauthenticated stats 401 |
| Actual Redis Lua over TCP | PASS: FIFO movement/recovery, response byte bound, duplicate acknowledgment, dead-letter transfer, ownership loss, expiry |
| Installed Upstash SDK over local REST bridge to actual Redis | PASS: same Lua checks, UTF-8/base64 response handling, partial multi-chunk push failure retaining first 500 entries |
| Actual production pgvector schema | PASS: bulk update, 1536-dimensional persistence, two-project isolation, malformed/wrong-project/missing jobs quarantined, completed duplicate jobs skip provider work |
| Actual flush-process interruption | SIGKILL after DB commit and before embedding enqueue; processing records retained; premature restart blocked; natural 120s lease expiry; restart recovered exactly two unique rows |
| Actual embedding-process interruption | SIGKILL during local provider request; jobs retained; premature restart blocked; natural 120s lease expiry; restart completed both vectors and acknowledged both jobs |
| Actual Docker SIGTERM during DB insert | PASS: stopped schedules, drained insert after controlled lock release, exit 0 in about 2.9s; embedding job retained |
| Actual Docker drain deadline | PASS: held DB lock; process exited 1 after approximately 32s including container overhead; zero inserted rows and one retained processing record |
| Existing `load-test.js --isolated --verify` | PASS: old/new stats equality for 8 windows, empty results, NULL service, string counts, numeric precision, ISO timestamps; cursor/project isolation; auth revocation; ingestion contracts |
| Existing functional tests | PASS: server SSE completion/error/disconnect; client fragmented UTF-8, CRLF, reader cancellation; dashboard no overlapping polling and no stale updates |
| `git diff --check` | PASS |

The existing SQL fixture's output text says PostgreSQL 17 and uses TEXT embeddings. It actually ran here on PostgreSQL 16.14. Its statistics checks are separate from the production `vector(1536)` integration checks above. The local REST bridge validates the installed SDK and real Redis command semantics; it is not the hosted Upstash service. Local embedding HTTP responses were deterministic synthetic 1536-dimensional vectors, processed through the real embedding SDK in the integration test.

Old/new benchmark worker code ran sequentially. Interrupted child processes were confirmed exited before replacement processes started. The production fleet was not inspected.

## Final matched benchmarks

Baseline: `70d9c626dc24169261dcaa6e58a9e341f9c53cf8`; candidate: current working tree. Three runs per version, ordered old/new, new/old, old/new. All timed comparisons ran sequentially without concurrent builds or load tests.

Worker measurements reused the existing pipeline benchmark harness with actual Redis TCP and actual PostgreSQL/pgvector, identical 1,000 synthetic logs across two projects, and the same deterministic in-process embedding provider. Cycles were invoked directly, excluding scheduled polling delay. API measurements used the existing `scripts/load-test.js --isolated --local-sql [--revision 70d9c62]`: 20,000 synthetic rows, real bcrypt authentication, three warmups, two connections, 60 measured requests/run, offered rate 20 requests/s, loopback HTTP, `/stats?hours=48`.

| Measured metric | Baseline | Candidate |
| --- | ---: | ---: |
| Top-level Redis commands / 1,000 logs, ingestion through embedding | 5,016 | 92 |
| SQL statements / steady dashboard refresh, including auth | 15 | 12 |
| Worker SQL statements / 1,000 logs | 1,006 | 36 |
| API p50, median of three run percentiles | 129.32 ms | 106.23 ms |
| API p95, median of three run percentiles | 154.12 ms | 114.22 ms |
| Persist 1,000 logs, median | 3,144.20 ms | 96.11 ms |
| Persist and embed 1,000 logs, median elapsed from enqueue | 6,296.71 ms | 1,381.41 ms |
| Unique persisted / embedded rows, every worker run | 1,000 / 1,000 | 1,000 / 1,000 |
| Embedding batches, every worker run | 10 | 10 |
| API HTTP results, each version | 180/180 HTTP 200, no errors/timeouts | 180/180 HTTP 200, no errors/timeouts |

Raw API p95 run values: baseline `[154.1179, 139.6772, 192.7119]` ms; candidate `[139.3895, 113.0599, 114.2184]` ms. These support a lower local p95 in these comparisons, not a production p95 claim or a statistical confidence claim. The table reports medians of run percentiles, not a pooled percentile.

Derived from measured counts: 98.17% fewer top-level Redis commands, 20% fewer dashboard SQL statements, 96.42% fewer worker SQL statements. Lua-internal operations are excluded from top-level command counts; these are not hosted billing or REST-request counts. Redis command breakdown: baseline `RPUSH=2000,EVAL=4,SET=2,LMOVE=2000,LREM=1000,LPOP=10`; candidate `RPUSH=4,EXISTS=12,SET=12,EVAL=64`.

Unavailable measurements: hosted Upstash/Neon behavior and costs, real provider throughput/latency, production API p50/p95, and scheduled end-to-end 1,000-log latency. No production load test was run.

Resume-safe claim: reduced measured top-level Redis commands by 98% and dashboard SQL statements by 20% in isolated local comparisons, while verifying 1,000-log vector persistence and worker crash recovery.

## Remaining limitations

- Server image installation/pruning reported 10 production dependency advisories: 4 moderate, 5 high, 1 critical. Client build installation reported 22: 12 moderate, 8 high, 2 critical. These are audit reports, not demonstrated exploitation; reachability/remediation are NOT VERIFIED. Dependency changes were outside this pass.
- Live managed-service size limits, TLS/network conditions, Redis provider billing, external model quality/latency, live ML behavior, production schema state, backups, and absence of old workers on other hosts are NOT VERIFIED.
- Queue delivery is retryable and database writes are idempotent. Ambiguous downstream pushes can create duplicate embedding jobs; completed vectors are skipped. Exactly-once external provider calls are not guaranteed.
- Multi-chunk ingestion can leave earlier successful chunks queued when a later chunk fails. This behavior is tested and remains visible as an ingestion failure; no new cross-request idempotency guarantee is claimed.
- No new migration was introduced. The candidate requires the existing `vector(1536)` column and unique `(project_id, ingestion_id)` index. Fresh-schema compatibility passed; an upgrade against a production database was not performed.

## Exact deployment sequence — operator run only

Use the existing production Compose project name and protected `.env`; do not create a second project alongside the running stack. The commands below target AWS. For the alternate production stack, select `docker-compose.prod.yml` and omit `caddy` from the startup command.

1. Package the entire reviewed working tree in a release commit, including the pre-existing untracked source/test files. Record that release SHA and the current deployment image IDs for rollback. Confirm a usable existing database backup/snapshot. Address the release-gate decision on inherited audit advisories before production rollout.
2. Confirm environment names: `DATABASE_URL`, paired `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`, `PG_POOL_MAX` (default 5), `PG_CONNECTION_TIMEOUT_MS` (default 10000), `JWT_SECRET` (>=32 characters), `FRONTEND_URL`, `GEMINI_API_KEY`, `AICREDITS_BASE_URL`, and build-time `VITE_API_URL` (normally `/api/v1`). Compose supplies `PYTHON_ML_URL=http://python-ml:8000`. Production uses the REST Redis variables, not the local-only `REDIS_URL`. `EMBEDDING_MODEL` is not read by the embedding implementation; the configured model is `text-embedding-3-small`.
3. On every worker host/supervisor, identify all old worker processes. Pause incoming ingestion and let old workers finish. Read-only queue lengths for `log_buffer`, `log_processing`, and `embedding_queue` must be zero, and confirm accepted pre-cutoff logs have completed their vectors with no embedding request in flight. **An empty old embedding queue alone is insufficient:** old workers pop jobs before processing. If completion cannot be established, stop the rollout before terminating old workers.

Run from the release checkout, after setting the existing project name:

```bash
set -euo pipefail
: "${COMPOSE_PROJECT_NAME:?Set the existing production Compose project name}"
dc() { docker compose -p "$COMPOSE_PROJECT_NAME" --env-file .env -f docker-compose.aws.yml "$@"; }
dc config --quiet
dc build server worker client python-ml

# Ingestion is paused and the old pipeline has drained as described above.
dc stop -t 35 worker server
test -z "$(dc ps --status running -q worker)"
dc rm -f worker
# Stop/remove old workers under every other host/supervisor as well.
# Continue only after all old worker processes have been confirmed exited.
sleep 125

# Existing schema only; run after backup/schema preflight, with ingress stopped.
dc run --rm --no-deps migrate
dc up -d --no-deps python-ml
dc up -d --no-deps --wait --wait-timeout 120 server
dc up -d --no-deps client caddy
dc up -d --no-deps --scale worker=1 worker
test "$(dc ps --status running -q worker | wc -l | tr -d ' ')" = 1
dc ps
dc logs --tail=100 server worker
```

4. Verify the new image/release identity, API health, authenticated dashboard response, and one controlled project-scoped ingestion through vector persistence. Confirm queue recovery/drain and no old worker remains before resuming traffic. These production smoke checks have NOT been executed here. Do not clear queues, delete leases, or run the load-test script against managed production services.
5. If rollback is needed, pause ingress, stop/remove the new worker on every host and confirm exit before starting any old worker. Preserve all queues and database rows. Wait for lease expiry and use recorded old images with the same project/environment. The schema has no Phase 2 reversal migration. Old embedding workers retain their pre-existing pop-before-completion behavior.

The worker's 30s drain deadline is below both Compose files' 35s grace period. The 125s cutover wait exceeds the 120s lease TTL. The server image runs compiled JavaScript directly as PID 1, so Docker SIGTERM reaches the worker.

## Final Git state

Branch `main`; HEAD `70d9c626dc24169261dcaa6e58a9e341f9c53cf8` (`updated readme`). No new commit; index unchanged and nothing staged. Final status: 18 modified tracked files, four untracked files. All 16 original tracked modifications and all three original untracked files were preserved.

```text
 M README.md
 M client/package.json
 M client/src/pages/Dashboard.tsx
 M client/src/utils/api.ts
 M docker-compose.aws.yml
 M docker-compose.prod.yml
 M server/Dockerfile
 M server/package.json
 M server/scripts/load-test.js
 M server/src/redis/index.ts
 M server/src/routes/logs.ts
 M server/src/routes/search.ts
 M server/src/routes/stats.ts
 M server/src/services/llm.ts
 M server/src/workers/anomalyWorker.ts
 M server/src/workers/embeddingWorker.ts
 M server/src/workers/flushWorker.ts
 M server/src/workers/index.ts
?? RELEASE_READINESS.md
?? client/src/utils/api.test.ts
?? server/src/utils/logInput.ts
?? server/src/workers/pipeline.test.ts
```
