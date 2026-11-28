# cf-pc hardening design

Date: 2026-11-28
Status: proposed
Plan: `docs/superpowers/plans/2026-11-28-cf-pc-hardening.md`

## Intent

Make `cf-pc` safe to run against real Cloudflare Pages projects. The tool must
never delete the deployment that is actually serving production, must finish a
cleanup when one delete fails, and must tell the truth in terminal and CI
output. Add one small feature, `--keep-production`, so a user can clean up
previews without touching any production deployment.

This is a personal CLI, not a product. Keep the single-file shape, zero runtime
dependencies, and the small npm tarball.

## What exists today

`cf-pages-cleanup.ts` is a 300-line TypeScript CLI. It lists all deployments
with pagination, sorts newest first, keeps the newest N plus the newest
production deployment, and deletes the rest with `force=true` and 5 workers.
`package.json` builds `dist/cf-pc.js` with Bun before packing. Tests cover
argument parsing and a dist smoke test. There are no runtime dependencies.

## Findings

### F1 (critical, safety): the protected deployment is the newest production, not the live one

`cf-pages-cleanup.ts:257` selects `deployments.find(d => d.environment ===
"production")` after sorting newest first. That is the newest production
deployment, not necessarily the one serving production.

Cloudflare keeps a `canonical_deployment` on the project. A rollback moves
`canonical_deployment` to the target deployment without creating a new
deployment. This was measured on 2026-11-07 and recorded in
`craft-agent/cloudflare-tools` issue #9; the public API schema also exposes
`canonical_deployment` on `pages_project`. After a rollback, the live
deployment can be older than the newest production deployment. The current code
would delete the live deployment and keep a non-serving newer one. `force=true`
makes that worse.

A skipped or failed production build can also be the newest production
deployment. The live deployment should be a successful, non-skipped production
deployment.

### F2 (high): a 404 on delete is reported as a failure

`deleteDeployment` at `cf-pages-cleanup.ts:200` treats every non-2xx as an
error. A deployment already deleted by another run returns 404. The run exits 1
and prints a failure even though the desired state is reached. This makes
concurrent or repeated runs noisy and breaks CI.

### F3 (high): one network error aborts the whole batch

`deleteAll` at `cf-pages-cleanup.ts:206` has no per-deployment try/catch.
`deleteDeployment` calls `fetch` without a timeout. If one request rejects
(socket reset, DNS, timeout), the rejection escapes `worker`, `Promise.all`
rejects, `main` throws, and the process exits with a stack trace. Other workers
may have deleted some deployments, but no summary is printed.

Reproduced with a mock server that destroys the socket:

```
Deleting 0/2
[TypeError: fetch failed] {
  [cause]: SocketError: other side closed
  ...
}
```

### F4 (high): non-JSON error responses produce a stack trace and lose the friendly message

`listAll` at `cf-pages-cleanup.ts:184` calls `res.json()` before checking the
status. A 401 or 502 with an HTML body throws `SyntaxError: Unexpected token
'<'`. The intended 401 message at `cf-pages-cleanup.ts:186` is never reached.

Reproduced with a 401 HTML response:

```
✘ Fetch failed
SyntaxError: Unexpected token '<', "<html><bod"... is not valid JSON
    at JSON.parse (<anonymous>)
    ...
```

### F5 (medium): no timeout or retry

Every request can hang indefinitely. Cloudflare returns 429 and transient 5xx
responses. A cleanup of hundreds of deployments should retry idempotent
requests with backoff, honor `Retry-After`, and fail with a clear message after
a bounded number of attempts.

### F6 (medium): piped output lies about progress

`spinner` at `cf-pages-cleanup.ts:71` prints the initial text once when stdout
is not a TTY and ignores updates. `deleteAll` passes `Deleting 0/${total}` as
the initial text and calls `stop()` with no final text. CI logs show
`Deleting 0/1` and then a summary. Reproduced.

### F7 (medium): the dry-run table header is misaligned

`TABLE_HEADER` at `cf-pages-cleanup.ts:49` starts at column 0, but every row is
prefixed by a 7-character action tag at `cf-pages-cleanup.ts:275`. The header
does not line up with the columns and has no action column.

Reproduced:

```
ID        DATE        AGE   ENV        URL
keep   aaaaaaaa  2026-11-27  18h   preview    https://aaa.demo.pages.dev
delete cccccccc  2026-11-25  2d    preview    https://ccc.demo.pages.dev
```

### F8 (medium): the success icon is printed when deletions fail

`main` at `cf-pages-cleanup.ts:293` always prints a green check. A run with 0
deleted and 2 failed still says `✔ 0 deleted, 2 failed`. The icon should
reflect the outcome.

### F9 (medium): NO_COLOR semantics and spinner coupling

`COLORS` at `cf-pages-cleanup.ts:11` uses `!process.env.NO_COLOR`, so
`NO_COLOR=""` enables colors even though the variable is present. The spinner
also depends on `COLORS`, so `NO_COLOR=1` in a TTY disables progress animation
as well as color. Spinner visibility should depend on TTY; color should depend
on the color policy.

### F10 (low): pluralization, branding, and help drift

`Found ${n} deployments` is wrong for 1. The banner says `cf-pages-cleanup`
while the command is `cf-pc`. Help text lacks examples and environment
variable notes. The README's 403 and 404 troubleshooting promises messages the
code does not produce.

### F11 (low): pagination can duplicate or loop

`listAll` trusts `data.result` and breaks only on a short page. It does not
deduplicate IDs or guard against an API that ignores `page`. A malformed
response (`result: null`) throws a TypeError.

### F12 (low): input hygiene and body handling

`CF_API_TOKEN` and `CF_ACCOUNT_ID` are not trimmed. Account and project names
are interpolated into URLs without `encodeURIComponent`. Successful DELETE
responses are not consumed, which can prevent connection reuse. `humanAge`
returns `NaNmo` for invalid dates and negative ages for future timestamps.

## Goals

- The deployment serving production is never deleted, including after a
  rollback.
- A 404 delete counts as already gone. A single failed delete does not abort
  the rest.
- Requests have a timeout, retry transient failures, and produce one-line
  errors.
- Piped output is plain, honest, and aligned. TTY output keeps the spinner.
- One new flag, `--keep-production`, protects every production deployment.
- Tests cover API behavior, not only argument parsing.
- No new runtime dependencies. The published tarball stays small.

## Non-goals

- A TUI, table library, spinner library, or color library.
- JSON output, interactive confirmation, `--older-than`, or other new flags.
  `--keep-production` is the only feature in this pass.
- Windows-specific work.
- Changing the default cleanup scope: old production deployments are still
  deleted unless `--keep-production` is passed.
- Deleting the live production deployment, ever.
- Reworking the single-file layout into modules.

## Decisions

### D1: live production source

Fetch project metadata with
`GET /accounts/{account_id}/pages/projects/{project_name}` and use
`canonical_deployment` as the live production deployment.

Selection order:

1. `project.canonical_deployment` when it has an `id` and is not skipped.
2. Newest deployment with `environment === "production"`, `is_skipped !==
   true`, and `latest_stage?.status === "success"`.
3. Newest production deployment, even if skipped or failed, with a warning.
4. None. Print a warning that nothing is protected.

If the project request fails, abort before any DELETE. Do not silently fall
back to the old heuristic: the safety guarantee depends on knowing the live
deployment. A token with Pages:Edit can read the project. If the project
response has no `canonical_deployment`, use the fallback order and say so.

### D2: delete outcomes

`deleteDeployment` returns one of:

- `deleted`: 2xx.
- `already-gone`: 404. Count it separately; do not fail the run.
- `failed`: any other status or a network error after retries.

`deleteAll` catches every outcome per deployment, so one failure cannot abort
the batch. Exit 1 only when at least one `failed` remains.

### D3: HTTP policy

- Timeout: 30 seconds per attempt.
- Attempts: 3 total (2 retries).
- Retry on 408, 425, 429, 500, 502, 503, 504, and network or timeout errors.
- Backoff: 250 ms, then 500 ms. Honor `Retry-After` when present, capped at 10
  seconds.
- Do not retry 400, 401, 403, or 404. A 404 on DELETE is `already-gone`.
- Read the response body as text, then parse JSON. Map the status before
  parsing so an HTML 401 still says `Unauthorized`.
- Send `User-Agent: cf-pc/<version>`, `Accept: application/json`, and
  `Authorization: Bearer <token>`.
- Trim `CF_API_TOKEN` and `CF_ACCOUNT_ID`. Strip a leading `Bearer ` from the
  token if present.
- `CF_PC_API_BASE` overrides the API origin for tests and advanced use.
  Default: `https://api.cloudflare.com/client/v4`. Normalize trailing slashes.
- `CF_PC_DEBUG=1` prints stack traces and retry notices. Without it, expected
  errors print one line plus an optional hint.

### D4: output

Banner: `cf-pc <version>  ·  project <name>  ·  keep <n>  ·  jobs <n>  ·
<live|dry run>`, plus `·  keep production` when the flag is set.

Table columns: `ACTION` (6), `ID` (8), `DATE` (10), `AGE` (4), `ENV` (10),
`URL`. Header and rows use the same padding. `ID` uses `short_id` when present,
otherwise the first 8 characters of `id`.

Tags: `keep` dim, `delete` yellow. A separate line names the live production
deployment and whether it came from canonical metadata or the fallback.

Non-TTY: no spinner frames, no `\r`, no `Deleting 0/N`. Print `Fetching
deployments…`, then the summary. TTY: spinner frames and a final progress line.

Summary:

- Success: green `✔ 3 deleted in 0.8s`.
- Partial: yellow `! 2 deleted, 1 failed in 0.9s`.
- Total failure: red `✘ 0 deleted, 2 failed in 0.9s`.
- Already gone, when non-zero: `, 1 already gone`.
- Dry run: `Dry run: 2 would be deleted, 3 kept.` plus a dim `Run without
  --dry-run to delete.`
- Nothing to delete: green `✔ Nothing to delete (5 kept).`

Errors: `✘ <message>` to stderr, optional `  <hint>`. No stack unless
`CF_PC_DEBUG=1`.

Color policy:

- `IS_TTY = process.stdout.isTTY === true`.
- `NO_COLOR` disables color when present, including an empty value.
- `FORCE_COLOR` with a value other than `0` or `false` enables color even when
  piped. If both are set, `FORCE_COLOR` wins.
- Spinner uses `IS_TTY`, not the color policy.

Pluralization helper: `1 deployment`, `2 deployments`, `1 failure`, `2
failures`.

### D5: `--keep-production`

Boolean flag, default off. When on, every deployment with `environment ===
"production"` is added to the keep set and removed from the delete list.
`--keep` still counts all deployments, as it does today. Document that
interaction with an example.

The flag is the only new feature in this pass. It is useful because most
cleanup runs want to prune previews, and deleting old production deployments is
the riskier half of the current behavior.

## Approaches considered

### Live production protection

- **A. Keep the current newest-production heuristic.** Smallest change, but
  fails after a rollback and can protect a skipped or failed build. Rejected.
- **B. Protect every production deployment by default.** Safe, but stops
  pruning old production deployments and changes the tool's documented
  behavior. Rejected as the default; offered as `--keep-production`.
- **C. Read `canonical_deployment` from the project, with a
  successful-production fallback.** One extra GET, directly models the live
  deployment, and survives rollback. Chosen.
- **D. Protect `latest_deployment` from the project.** It is the newest
  deployment overall, not necessarily production or live. Rejected.

### Output

- **A. Keep the current hand-written table and fix the alignment.** No
  dependencies, small diff. Chosen.
- **B. Add a table or spinner library.** Better edge cases, but adds runtime
  weight to a 9 KB tarball and a zero-dependency tool. Rejected.
- **C. Add a full TUI.** Far beyond the tool's scope. Rejected.

### Tests

- **A. Refactor the CLI into importable modules and unit test each function.**
  Better isolation, but a larger structural change and more files than the tool
  needs. Rejected for this pass.
- **B. Add an API base override and drive the real CLI against a local mock
  server.** Tests the actual process, output, and exit codes. Chosen.

## Constraints

- Keep `cf-pages-cleanup.ts` as the single source file. Tests may add
  `test/helpers.ts` and `test/api.test.ts`.
- Zero runtime dependencies. Dev dependencies are allowed only for an optional
  typecheck.
- Node 26.13.1 runs the TypeScript source for tests. Bun 1.4.5 builds
  `dist/cf-pc.js`.
- Node 26+ is a deliberate baseline. Keep `engines.node` at `>=26`, keep the
  README requirement at Node 26+, and do not add compatibility fallbacks for
  older Node versions.
- Prefer modern Node 26 APIs and syntax when they simplify the code: global
  `fetch`, `AbortSignal.timeout`, `node:util` `parseArgs`, top-level await, and
  `performance.now()`.
- Only erasable TypeScript syntax: no enums, namespaces, parameter properties,
  or decorators. Node type stripping must keep working.
- `dist/` stays untracked. `prepack` rebuilds it.
- The npm tarball stays `dist/cf-pc.js`, `README.md`, `package.json`, and the
  auto-included `LICENSE`.
- Piped output must contain no ANSI escapes and no carriage returns.
- Do not change the default deletion scope except for the live-production fix
  and `--keep-production`.
- Do not print the token or request headers.

## Risks

- The project GET adds a required API call. A token that can list and delete
  deployments but cannot read the project will now abort. That is the safe
  failure mode; document it.
- Retries add latency to genuine failures (about 750 ms worst case with 3
  attempts). Keep the attempts bounded.
- Output changes can break scripts that parse human output. There is no
  machine-readable output today; keep the format stable after this pass.
- `canonical_deployment` behavior after rollback is based on the API schema
  plus a measured third-party report. The mock test locks the intended
  behavior; verify with a real rollback on a scratch project if possible.

## Acceptance criteria

- A mock test proves an older canonical production deployment is kept while a
  newer non-live production deployment is deleted.
- A mock test proves a project metadata failure aborts with no DELETE requests.
- A mock test proves 404 on DELETE exits 0 and reports `already gone`.
- A mock test proves one failed delete does not stop the others and exits 1.
- A mock test proves an HTML 401 produces a one-line error with no stack.
- A mock test proves a 500 then 200 is retried successfully.
- A mock test proves a network reset is retried and then reported without
  aborting other deletes.
- A mock test proves 30 deployments across two pages are listed once each.
- Output tests prove the header aligns, singular and plural are correct, piped
  output has no ANSI or carriage returns, and the summary icon matches the
  outcome.
- A mock test proves `--keep-production` sends no DELETE for any production
  deployment.
- `npm test`, `npm run test:dist`, and `npm pack --dry-run` pass.
- `README.md` and `--help` describe the new behavior and the Node requirement
  accurately.
