# Code Monster REST API

Code Monster can run as a small HTTP service so any agent (Devin, Manus, a CI job,
a custom script) can get code-review findings **without installing anything and
without owning a DeepSeek key**. The agent sends code, the API returns findings.

The API wraps the exact same pipeline as the `monster review` CLI: local
gatekeeper (tsc/biome/cargo-clippy in a sandbox), context packing, parallel
specialists, and the Judge (severity >= 7 is reportable, >= 8 is auto-fix
grade — the API returns the severity number exactly as the Judge produced it).

- **Base URL**: `http://<host>:3105` (default port; configurable via
  `MONSTER_API_PORT`)
- **Auth**: `Authorization: Bearer <MONSTER_API_KEY>` — one API key for all
  clients, issued by the operator (stored server-side only)

## Endpoints

### `GET /healthz`

No auth. Liveness probe.

```bash
curl -s http://localhost:3105/healthz
# {"ok":true}
```

### `POST /review`

Runs the review pipeline and returns findings. Requires the Bearer key.

Request body (JSON) — exactly one of `files` or `diff`:

```json
{
  "files": [
    { "path": "src/calc.ts", "content": "export const ratio = (a: number, b: number) => a / b\n" }
  ]
}
```

or a unified diff that creates/modifies files (must apply cleanly to an empty
tree):

```json
{
  "diff": "diff --git a/lib.ts b/lib.ts\nnew file mode 100644\n--- /dev/null\n+++ b/lib.ts\n@@ -0,0 +1 @@\n+export const x = 1\n"
}
```

Limits: at most 200 files, 4 MB request body. File paths must be relative and
may not contain `..`, absolute paths, or `.git/` internals.

For requests containing TypeScript files but no `tsconfig.json`, the server
synthesizes a minimal `noEmit` tsconfig so the gatekeeper can type-check the
submission (a client-provided `tsconfig.json` always wins). Requests whose code
does not compile/lint cleanly are not sent to the model: they come back as
`status: "gatekeeper-blocked"` with the tool failures in
`gatekeeper.failureSummary` — the pipeline's fail-fast design, which saves
tokens and tells the agent exactly what to fix.

Example:

```bash
curl -s -X POST http://localhost:3105/review \
  -H "Authorization: Bearer $MONSTER_API_KEY" \
  -H "content-type: application/json" \
  -d '{"files":[{"path":"src/calc.ts","content":"export const ratio = (a: number, b: number) => a / b\n"}]}'
```

Response (HTTP 200 — the review itself ran; see `status`):

```json
{
  "status": "completed",
  "findings": [
    {
      "path": "src/calc.ts",
      "line": 1,
      "severity": 8,
      "message": "ratio divides by b without guarding against zero",
      "suggestion": "Throw or return an error when b is 0"
    }
  ],
  "criticalCount": 1,
  "suppressedCount": 0,
  "durationMs": 42131
}
```

- `findings` — Judge-approved findings, sorted by severity (desc). `severity`
  is the raw 1–10 scale: >= 7 reportable, >= 8 auto-fix grade (same thresholds
  as the CLI).
- `status` — `completed` (normal), `gatekeeper-blocked` (local gates failed;
  `gatekeeper.failureSummary` explains why, no model tokens were spent), or
  `incomplete` (a specialist failed; `specialistErrors` names them).
- Reviews are LLM-backed: a request normally takes tens of seconds, sometimes
  minutes. Do not set aggressive client timeouts.

### Error codes

| Code | Meaning |
| ---- | ------- |
| 400   | Invalid JSON, neither/both of `files`/`diff`, invalid file path, diff does not apply |
| 401   | Missing or invalid `Authorization: Bearer` key |
| 404   | Unknown path |
| 405   | Method not allowed on a known path |
| 413   | Request body exceeds the size limit |
| 500   | Internal error (details are server-side logs only) |
| 503   | Server busy (too many concurrent reviews); honor `retry-after` and retry |

## Operator setup (server side)

The service keeps all model credentials server-side. The client only ever
sends the Monster API key plus code.

1. Generate a client key: `openssl rand -hex 32` and store it (mode 600) in a
   file containing `MONSTER_API_KEY_SERVER=<key>` plus the provider credentials
   (`MONSTER_API_KEY`, `MONSTER_BASE_URL`, optional `MONSTER_MODEL_*`).
2. Build (`npm run build`) and run `node dist/monster/api-server.js` with those
   env vars (a systemd unit works well: `EnvironmentFile=` + `Restart=on-failure`).
3. Env vars: `MONSTER_API_KEY_SERVER` (required, refuses to boot without it),
   `MONSTER_API_HOST` (default `127.0.0.1`), `MONSTER_API_PORT` (default 3105).

Bind the service to localhost and put it behind your reverse proxy of choice to
expose it publicly.

## Intended flow for agents

1. Agent writes or edits code.
2. Agent calls `POST /review` with the changed files (or diff) + API key.
3. Agent fixes the reported findings, re-runs the review until clean.
4. Agent pushes the result; a second-opinion reviewer (e.g. CodeRabbit) reviews
   the PR as usual.
