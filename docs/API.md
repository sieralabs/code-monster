# Code Monster REST API

Code Monster can run as a small HTTP service so an agent (Devin, Manus, a CI job,
a custom script) can get code-review findings without installing the reviewer or
owning a provider key. The agent sends code, and the API returns findings.

The API wraps the same pipeline as the `monster review` CLI: local gatekeeper
(`tsc`/Biome/cargo-clippy in a sandbox), context packing, parallel specialists,
and the Judge. Severity is returned exactly as produced by the Judge.

- **Local base URL**: `http://localhost:3105` (default port; configurable via
  `MONSTER_API_PORT`)
- **Public base URL**: an **HTTPS** URL provided by your reverse proxy
- **Authentication**: `Authorization: Bearer <CLIENT_API_KEY>`

The API server compares the Bearer value with its server-side
`MONSTER_API_KEY_SERVER`. A client key is not a provider credential: never send
`MONSTER_API_KEY` (the provider key) to this API.

## Endpoints

### `GET /healthz`

No auth. Liveness probe.

```bash
curl -s http://localhost:3105/healthz
# {"ok":true}
```

Use HTTPS when calling through a public reverse proxy; the HTTP example above is
for a service bound to localhost only.

### `POST /review`

Runs the review pipeline and returns findings. Requires the Bearer client key.

Request body (JSON) — exactly one of `files` or `diff`:

```json
{
  "files": [
    { "path": "src/calc.ts", "content": "export const ratio = (a: number, b: number) => a / b\n" }
  ]
}
```

Or a unified diff that creates or modifies files (the diff must apply cleanly to
an empty tree):

```json
{
  "diff": "diff --git a/lib.ts b/lib.ts\nnew file mode 100644\n--- /dev/null\n+++ b/lib.ts\n@@ -0,0 +1 @@\n+export const x = 1\n"
}
```

### Request limits and validation

These limits are enforced by the server:

- The HTTP request body is capped at **4 MiB**. A request over this transport
  limit returns **HTTP 413**.
- A `files` request contains at least one and at most **200 files**.
- The aggregate UTF-8 size of all `files[].content` values is capped at **2 MiB**.
  Exceeding this cap returns **HTTP 400**.
- A `diff` request is capped at **2 MiB** of UTF-8 diff text. Exceeding this cap
  returns **HTTP 400**.
- File paths must be relative, must not contain `..`, `.`, empty segments, or
  `.git` path segments, and must not be absolute, contain control characters, or
  exceed 512 characters.
- `files` and `diff` are mutually exclusive; omitting both or sending both
  returns **HTTP 400**.

For requests containing TypeScript files but no `tsconfig.json`, the server
synthesizes a minimal `noEmit` tsconfig so the gatekeeper can type-check the
submission. A client-provided `tsconfig.json` wins. Requests whose code does not
compile or lint cleanly are not sent to the model: they return
`status: "gatekeeper-blocked"` with the tool failures in
`gatekeeper.failureSummary`.

Example (local HTTP only):

```bash
export CLIENT_API_KEY='the-same-value-as-MONSTER_API_KEY_SERVER'
curl -sS -X POST http://localhost:3105/review \
  -H "Authorization: Bearer $CLIENT_API_KEY" \
  -H "content-type: application/json" \
  -d '{"files":[{"path":"src/calc.ts","content":"export const ratio = (a: number, b: number) => a / b\n"}]}'
```

For a public deployment, replace the URL with the reverse proxy's HTTPS URL,
for example `https://review.example.com/review`. Do not expose the upstream
HTTP listener directly to the public network.

Response (HTTP 200 — the review itself ran; inspect `status`):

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

- `findings` — Judge-approved findings, sorted by severity (descending).
  `severity` is the raw 1–10 scale: >= 7 is reportable and >= 8 is the
  auto-fix grade used by the CLI.
- `status` — `completed` (normal), `gatekeeper-blocked` (a local gate failed;
  `gatekeeper.failureSummary` explains why and no model tokens were spent), or
  `incomplete` (a specialist failed; `specialistErrors` names the failed
  specialists).
- Reviews are LLM-backed: a request normally takes tens of seconds, sometimes
  minutes. Do not set aggressive client timeouts.

### Error codes

| Code | Meaning |
| ---- | ------- |
| 400 | Invalid JSON, neither/both of `files`/`diff`, invalid file path, diff does not apply, more than 200 files, file content over 2 MiB aggregate, or diff text over 2 MiB |
| 401 | Missing or invalid `Authorization: Bearer` client key |
| 404 | Unknown path |
| 405 | Method not allowed on a known path |
| 413 | HTTP request body exceeds 4 MiB |
| 500 | Internal error (details are server-side logs only) |
| 503 | Server busy (too many concurrent reviews); honor `retry-after` and retry |

## Operator setup (server side)

The service keeps provider credentials server-side. Clients receive only a
separate client key and send that key plus code.

1. Use Node.js **22.19.0 or newer**, then install the locked project
   dependencies from the repository:

   ```bash
   npm install
   ```

   `npm install` installs the repository's pinned development tools, including
   TypeScript (`tsc`). The current repository does **not** declare Biome as a
   dependency. For TypeScript reviews, the gatekeeper invokes `biome lint .`,
   so the `biome` executable must be installed separately and available on the
   server's `PATH`; otherwise the review is gatekeeper-blocked. Do not assume
   the repository's `oxlint`/`oxfmt` tools substitute for Biome.

2. Build the generated server entrypoint:

   ```bash
   npm run build
   ```

3. Generate a strong random client key and store an environment file readable
   only by the service account (for example, mode 600). The client-facing key
   and server-side key must be the same value, but provider credentials remain
   server-only:

   ```bash
   CLIENT_API_KEY="$(openssl rand -hex 32)"
   # Put this same value in MONSTER_API_KEY_SERVER for the server.
   # Keep MONSTER_API_KEY, MONSTER_BASE_URL, and optional MONSTER_MODEL_* only
   # in this server-side environment; never give them to API clients.
   ```

   Required and optional server variables:

   - `MONSTER_API_KEY_SERVER` — required; the server refuses to start without
     it. This is the value clients use as `CLIENT_API_KEY`.
   - `MONSTER_API_KEY` — provider credential, server-side only.
   - `MONSTER_BASE_URL` and optional `MONSTER_MODEL_*` — provider configuration,
     server-side only.
   - `MONSTER_API_HOST` — default `127.0.0.1`; keep the upstream bound to
     localhost when a reverse proxy provides public access.
   - `MONSTER_API_PORT` — default `3105`.

4. Start the actual API entrypoint produced by the build:

   ```bash
   node dist/monster/api-server.js
   ```

   A systemd unit can use an `EnvironmentFile=` and
   `Restart=on-failure`. The package's `npm start` command starts
   `dist/server.mjs`, which is a different entrypoint; use the command above
   for this REST API.

5. For public access, terminate TLS at a reverse proxy and proxy only to the
   localhost listener. Require HTTPS/TLS for all public client traffic; do not
   publish the upstream HTTP listener or tell clients to use public `http://`.

### Linux sandbox prerequisites

The review pipeline's verification sandbox is supported only when the host is
Linux and all of the following are available to the unprivileged service user:

- `/usr/bin/unshare`
- `/usr/sbin/capsh`
- `/usr/sbin/ip`
- unprivileged Linux user namespaces
- permission to create the required overlay filesystem mounts inside the user
  and mount namespaces

The server probes these conditions before using the sandbox. A file's local
verification can therefore fail closed as `gatekeeper-blocked` when the
requirements are unavailable; UI inspection may be skipped when sandbox support
is unavailable. This documentation does not promise that the API enables user
namespaces, grants mount privileges, or provides a fallback isolation mechanism.
Configure the host/container first and verify the probe under the same
unprivileged account that runs the service.

## Intended flow for agents

1. The agent writes or edits code.
2. The agent calls `POST /review` with the changed files (or diff) and
   `CLIENT_API_KEY`.
3. The agent fixes the reported findings and reruns the review until clean.
4. The agent pushes the result; a second-opinion reviewer (for example,
   CodeRabbit) reviews the PR as usual.
