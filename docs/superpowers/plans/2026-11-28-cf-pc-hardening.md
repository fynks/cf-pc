# cf-pc hardening implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `cf-pc` protect the deployment that is actually serving production, survive partial failures, and produce honest terminal output, with one new `--keep-production` flag.

**Architecture:** Keep the single-file CLI. Add a small `apiRequest` wrapper for timeout, retries, safe JSON parsing, and friendly errors. Fetch project metadata for `canonical_deployment`. Inject the API origin through `CF_PC_API_BASE` so the real CLI can be driven against a local mock server in tests. Add `test/helpers.ts` and `test/api.test.ts`.

**Tech Stack:** TypeScript run by Node 26 type stripping, Bun build, `node:test`, `node:http`, `node:child_process`.

**Spec:** `docs/superpowers/specs/2026-11-28-cf-pc-hardening-design.md`

## Global Constraints

- Node 26.13.1 runs the TypeScript source. Bun 1.4.5 builds `dist/cf-pc.js`.
- Target Node 26+ intentionally. Keep `engines.node` at `>=26` and the README requirement at Node 26+. Do not add polyfills or compatibility fallbacks for older Node versions.
- Use modern Node 26 APIs and syntax where they make the code simpler: global `fetch`, `AbortSignal.timeout`, `node:util` `parseArgs`, top-level await, and `performance.now()`. Keep TypeScript erasable so Node type stripping still works.
- Zero runtime dependencies. Do not add a table, spinner, color, or HTTP library.
- Only erasable TypeScript syntax: no enums, namespaces, parameter properties, or decorators. Node type stripping must keep working.
- Keep `cf-pages-cleanup.ts` as the single source file. Tests may add `test/helpers.ts` and `test/api.test.ts`.
- `dist/` stays untracked. `prepack` rebuilds it.
- The npm tarball stays `dist/cf-pc.js`, `README.md`, `package.json`, and the auto-included `LICENSE`.
- Piped output must contain no ANSI escapes and no carriage returns.
- Do not change the default deletion scope except for the live-production fix and `--keep-production`.
- Do not print the token, request headers, or full API responses.
- Keep the existing flags, defaults, and exit code 1 for failures. Add no flags except `--keep-production`.

## Review Focus

These are the inputs most likely to break a user, in order. Each one has a test in the task that owns the code.

1. A project whose live production deployment is older than the newest production deployment after a rollback. Expected: the canonical deployment is kept, the newer non-live production deployment may be deleted.
2. A deployment already deleted by another run, returning 404. Expected: counted as already gone, exit 0.
3. One delete failing with a network error while other deletes succeed. Expected: other deletes finish, the failure is reported, exit 1.
4. A non-JSON error response (HTML 401 or 502) or a malformed list result. Expected: one-line friendly error, no stack, no partial deletion.
5. Piped output in CI, including `NO_COLOR` and `FORCE_COLOR`. Expected: no ANSI or control characters, no misleading `Deleting 0/N`, and a summary icon that matches the outcome.

## File Structure

- Modify: `cf-pages-cleanup.ts` (all CLI and API behavior)
- Create: `test/helpers.ts` (spawn helper, mock API, fixtures)
- Create: `test/api.test.ts` (API and output integration tests)
- Modify: `test/cli.test.ts` (help text and argument tests)
- Modify: `test/dist.test.ts` only if the dist smoke tests need the new help text
- Modify: `README.md`
- Modify: `package.json`
- Create: `.github/workflows/ci.yml`
- Optional: `tsconfig.json` and dev dependencies for a typecheck

---

### Task 1: Add the API base seam and the mock-server test harness

**Files:**
- Modify: `cf-pages-cleanup.ts:160-164`
- Create: `test/helpers.ts`
- Create: `test/api.test.ts`
- Modify: `package.json:17` (test script)

**Interfaces:**
- Produces: `CF_PC_API_BASE` environment variable, default `https://api.cloudflare.com/client/v4`, trailing slashes removed.
- Produces: `PROJECT_URL` and `DEPLOYMENTS_URL` constants.
- Produces: `runCli(args: string[], env?: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }>`.
- Produces: `startMockApi(handler): Promise<{ baseUrl: string; requests: { method: string; url: string }[]; deletedIds: string[]; close(): Promise<void> }>`.
- Produces: `deployment(id, environment, createdOn, extra?)` and `json(res, status, body)` fixtures.

- [x] **Step 1: Write the failing test**

Create `test/helpers.ts` with the spawn helper, mock server, and fixtures:

```ts
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../cf-pages-cleanup.ts", import.meta.url));

export type CliResult = { code: number | null; stdout: string; stderr: string };

export function runCli(args: string[], env: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        CF_API_TOKEN: "test-token",
        CF_ACCOUNT_ID: "test-account",
        NO_COLOR: "",
        FORCE_COLOR: "",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI timed out: ${args.join(" ")}`));
    }, 10_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

export type MockApi = {
  baseUrl: string;
  requests: { method: string; url: string }[];
  deletedIds: string[];
  close(): Promise<void>;
};

export async function startMockApi(
  handler: (req: IncomingMessage, res: ServerResponse, api: MockApi) => void | Promise<void>,
): Promise<MockApi> {
  const requests: { method: string; url: string }[] = [];
  const deletedIds: string[] = [];
  const server = createServer(async (req, res) => {
    requests.push({ method: req.method ?? "GET", url: req.url ?? "/" });
    if (req.method === "DELETE") {
      const raw = (req.url ?? "").split("?")[0].split("/").pop() ?? "";
      deletedIds.push(decodeURIComponent(raw));
    }
    await handler(req, res, api);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("mock server has no port");
  const api: MockApi = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    deletedIds,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
  return api;
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export type DeploymentFixture = {
  id: string;
  short_id?: string;
  created_on: string;
  environment: "preview" | "production";
  url: string;
  is_skipped?: boolean;
  latest_stage?: { status: string };
};

export function deployment(
  id: string,
  environment: "preview" | "production",
  createdOn: string,
  extra: Partial<DeploymentFixture> = {},
): DeploymentFixture {
  return {
    id,
    short_id: id.slice(0, 8),
    created_on: createdOn,
    environment,
    url: `https://${id.slice(0, 8)}.demo.pages.dev`,
    is_skipped: false,
    latest_stage: { status: "success" },
    ...extra,
  };
}
```

Create `test/api.test.ts` with one test:

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { deployment, json, runCli, startMockApi } from "./helpers.ts";

test("dry run reads deployments from CF_PC_API_BASE", async () => {
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === "/accounts/test-account/pages/projects/demo") {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/accounts/test-account/pages/projects/demo/deployments")) {
      json(res, 200, { success: true, result: [deployment("aaaaaaaa-1111", "preview", "2026-11-27T10:00:00Z")] });
      return;
    }
    json(res, 404, { success: false, errors: [{ message: "not found" }] });
  });
  try {
    const result = await runCli(["-p", "demo", "--dry-run"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Found 1 deployment/);
    assert.ok(api.requests.some((request) => request.url.includes("/deployments")));
  } finally {
    await api.close();
  }
});
```

Update `package.json`:

```json
"test": "node --test test/cli.test.ts test/api.test.ts"
```

- [x] **Step 2: Run the test to verify it fails**

Run: `npm test`
Expected: FAIL. The CLI ignores `CF_PC_API_BASE`, calls the real API with a dummy token, and the mock sees zero requests.

- [x] **Step 3: Implement the API base seam**

Replace the hardcoded base at `cf-pages-cleanup.ts:160` with:

```ts
const API_BASE = (process.env.CF_PC_API_BASE ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
const PROJECT_URL = `${API_BASE}/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(PROJECT)}`;
const DEPLOYMENTS_URL = `${PROJECT_URL}/deployments`;
```

Replace the two `base` uses in `listAll` and `deleteDeployment` with `DEPLOYMENTS_URL`.

- [x] **Step 4: Run the test to verify it passes**

Run: `npm test`
Expected: PASS, 12 tests (11 existing plus the new one).

- [x] **Step 5: Commit**

```bash
git add cf-pages-cleanup.ts test/helpers.ts test/api.test.ts package.json
git commit -m "test: add mock API harness and configurable API base"
```

---

### Task 2: Protect the canonical live production deployment

**Files:**
- Modify: `cf-pages-cleanup.ts:250-262` and `main`
- Modify: `test/api.test.ts`

**Interfaces:**
- Produces: `class UserError extends Error { hint?: string }` with explicit fields, not parameter properties.
- Produces: `type Project = { name?: string; canonical_deployment?: Deployment | null }`.
- Produces: `type LiveProduction = { deployment?: Deployment; reason: "canonical" | "newest-successful" | "newest-production" | "none" }`.
- Produces: `async function getProject(): Promise<Project>`.
- Produces: `function selectLiveProduction(project: Project, deployments: Deployment[]): LiveProduction`.
- Produces: `Deployment` gains `short_id?: string`, `is_skipped?: boolean`, and `latest_stage?: { status: string }`.
- Consumes: a temporary `apiRequest<T>(url: string): Promise<T>` wrapper. Task 4 completes it with retries, timeouts, and `ApiError`.

- [x] **Step 1: Write the failing test for rollback safety**

Add to `test/api.test.ts`:

```ts
const projectUrl = "/accounts/test-account/pages/projects/demo";

test("keeps the canonical production deployment when a newer production exists", async () => {
  const canonical = deployment("cccccccc-1111", "production", "2026-11-20T10:00:00Z");
  const newerProduction = deployment("bbbbbbbb-1111", "production", "2026-11-26T10:00:00Z");
  const preview = deployment("aaaaaaaa-1111", "preview", "2026-11-27T10:00:00Z");
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: canonical } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: [preview, newerProduction, canonical] });
      return;
    }
    json(res, 404, { success: false, errors: [{ message: "not found" }] });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0", "--dry-run"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    const lines = result.stdout.split("\n");
    const canonicalRow = lines.find((line) => line.includes("cccccccc"));
    const newerRow = lines.find((line) => line.includes("bbbbbbbb"));
    assert.match(canonicalRow ?? "", /^keep/);
    assert.match(newerRow ?? "", /^delete/);
    assert.equal(api.deletedIds.length, 0);
  } finally {
    await api.close();
  }
});
```

Run: `npm test`
Expected: FAIL. The current code keeps `bbbbbbbb` (newest production) and marks `cccccccc` for deletion.

- [x] **Step 2: Implement project fetch and live production selection**

Add the `Project` and `LiveProduction` types. Add the error class and the project functions:

```ts
class UserError extends Error {
  hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    this.name = "UserError";
    this.hint = hint;
  }
}

async function getProject(): Promise<Project> {
  let data: Project;
  try {
    data = await apiRequest<Project>(PROJECT_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new UserError(
      `Could not read project metadata: ${message}`,
      "The live production deployment cannot be determined, so nothing was deleted.",
    );
  }
  if (data === null || typeof data !== "object") {
    throw new UserError("Cloudflare returned an unexpected project response.");
  }
  return data;
}

function selectLiveProduction(project: Project, deployments: Deployment[]): LiveProduction {
  const canonical = project.canonical_deployment;
  if (canonical?.id && canonical.is_skipped !== true) {
    return { deployment: canonical, reason: "canonical" };
  }
  const successful = deployments.find(
    (d) => d.environment === "production" && d.is_skipped !== true && d.latest_stage?.status === "success",
  );
  if (successful) return { deployment: successful, reason: "newest-successful" };
  const anyProduction = deployments.find((d) => d.environment === "production");
  if (anyProduction) return { deployment: anyProduction, reason: "newest-production" };
  return { reason: "none" };
}
```

For this task, `apiRequest` can be a temporary wrapper around `fetch` that reads the body as text, parses it as JSON, throws `UserError` on a non-2xx or a malformed body, and returns `data.result`. Task 4 replaces it with the full retry implementation.

In `main`, fetch the project and the list before deciding what to delete:

```ts
const [project, deployments] = await Promise.all([getProject(), listAll(...)]);
```

If `getProject` fails, let the error reach the top-level handler. Do not delete anything. Wrap the fetch in `try/finally` and stop the `fetching` spinner in the `finally` block so an error cannot leave the TTY spinner running.

After sorting, add the live deployment to `keepIds`:

```ts
const live = selectLiveProduction(project, deployments);
if (live.deployment) keepIds.add(live.deployment.id);
```

Print a line after `Found`:

```ts
if (live.deployment) {
  const id = live.deployment.short_id ?? live.deployment.id.slice(0, 8);
  console.log(`Live production: ${id} (kept)`);
} else {
  console.log(yellow("No live production deployment found; nothing is protected."));
}
```

When the reason is `newest-production`, print a warning that the newest production deployment is being protected because no successful production deployment was found.

- [x] **Step 3: Run the test to verify it passes**

Run: `npm test`
Expected: PASS. `cccccccc` is tagged `keep`, `bbbbbbbb` is tagged `delete`.

- [x] **Step 4: Add the project failure and no-production tests**

Add these tests to `test/api.test.ts`:

```ts
test("aborts before deleting when project metadata cannot be read", async () => {
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 500, { success: false, errors: [{ message: "boom" }] });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: [deployment("aaaaaaaa-1111", "preview", "2026-11-27T10:00:00Z")] });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /project/i);
    assert.equal(api.deletedIds.length, 0);
  } finally {
    await api.close();
  }
});

test("warns when no production deployment exists", async () => {
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, {
        success: true,
        result: [
          deployment("aaaaaaaa-1111", "preview", "2026-11-27T10:00:00Z"),
          deployment("bbbbbbbb-1111", "preview", "2026-11-26T10:00:00Z"),
        ],
      });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /No live production/i);
    assert.deepEqual([...api.deletedIds].sort(), ["aaaaaaaa-1111", "bbbbbbbb-1111"]);
  } finally {
    await api.close();
  }
});
```

Run: `npm test`
Expected: PASS.

- [x] **Step 5: Add the fallback test**

Add a test where `canonical_deployment` is null, one production deployment is successful, and an older production deployment failed. With `-k 0`, the successful one is kept and the failed one is deleted.

Run: `npm test`
Expected: PASS.

- [x] **Step 6: Commit**

```bash
git add cf-pages-cleanup.ts test/api.test.ts
git commit -m "fix: protect the canonical live production deployment"
```

---

### Task 3: Isolate delete failures and treat 404 as already gone

**Files:**
- Modify: `cf-pages-cleanup.ts:199-229`
- Modify: `test/api.test.ts`

**Interfaces:**
- Produces: `type DeleteOutcome = { status: "deleted" } | { status: "already-gone" } | { status: "failed"; error: string }`.
- Produces: `async function deleteDeployment(id: string): Promise<DeleteOutcome>`.
- Produces: `async function deleteAll(deployments: Deployment[]): Promise<{ deleted: number; alreadyGone: number; failures: { id: string; error: string }[] }>`.

- [x] **Step 1: Write the failing 404 test**

Add:

```ts
test("counts a 404 delete as already gone", async () => {
  const items = [
    deployment("aaaaaaaa-1111", "preview", "2026-11-27T10:00:00Z"),
    deployment("bbbbbbbb-1111", "preview", "2026-11-26T10:00:00Z"),
  ];
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: items });
      return;
    }
    if (req.method === "DELETE" && req.url?.includes("aaaaaaaa")) {
      json(res, 404, { success: false, errors: [{ message: "not found" }] });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /1 deleted/);
    assert.match(result.stdout, /1 already gone/);
  } finally {
    await api.close();
  }
});
```

Run: `npm test`
Expected: FAIL. The current code exits 1 and prints `1 failed`.

- [x] **Step 2: Implement outcomes**

Change `deleteDeployment` to return a `DeleteOutcome`. A 404 is `already-gone`; a 2xx is `deleted`; anything else is `failed` with the formatted error. Consume the success body with `await res.text()`.

Change `deleteAll` to catch per deployment:

```ts
const outcome = await deleteDeployment(d.id);
if (outcome.status === "deleted") deleted++;
else if (outcome.status === "already-gone") alreadyGone++;
else failures.push({ id: d.id, error: outcome.error });
```

Do not let a thrown error escape a worker. Wrap the `deleteDeployment` call in `try/catch` and record a `failed` outcome. This is the safety net for Task 4.

Update the summary in `main` so the counts are honest:

```ts
const parts = [`${deleted} deleted`];
if (alreadyGone) parts.push(`${alreadyGone} already gone`);
if (failures.length) parts.push(`${failures.length} failed`);
console.log(`${green("✔")} ${parts.join(", ")} in ${dim(`${seconds}s`)}`);
```

Keep the green check for now; Task 6 makes the icon reflect the outcome. Exit 1 only when `failures.length > 0`.

- [x] **Step 3: Run the 404 test**

Run: `npm test`
Expected: PASS.

- [x] **Step 4: Write the partial failure test**

Add a test with three deployments. One DELETE returns 400, the other two return 200. Assert:

```ts
assert.equal(result.code, 1);
assert.equal(api.deletedIds.length, 3);
assert.match(result.stdout, /2 deleted/);
assert.match(result.stdout, /1 failed/);
assert.match(result.stderr, /aaaaaaaa/);
```

Run: `npm test`
Expected: PASS after Step 2. The current code also continues on HTTP errors, so this test pins the behavior while the 404 test pins the fix.

- [x] **Step 5: Commit**

```bash
git add cf-pages-cleanup.ts test/api.test.ts
git commit -m "fix: isolate delete failures and count 404 as already gone"
```

---

### Task 4: Add timeouts, retries, safe JSON, and friendly errors

**Files:**
- Modify: `cf-pages-cleanup.ts` (`listAll`, `deleteDeployment`, new `apiRequest`, top-level error handler)
- Modify: `test/api.test.ts`

**Interfaces:**
- Produces: `class ApiError extends Error { status?: number; hint?: string }` with explicit fields, not parameter properties.
- Produces: `class UserError extends Error { hint?: string }` with explicit fields.
- Produces: `async function apiRequest<T>(url: string, init?: RequestInit): Promise<T>`.
- Produces: `function describeHttpError(status: number, statusText: string, body: string): { message: string; hint?: string }`.
- Produces: constants `MAX_ATTEMPTS = 3`, `RETRY_BASE_MS = 250`, `REQUEST_TIMEOUT_MS = 30_000`, `RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])`.

- [x] **Step 1: Write the failing HTML 401 test**

```ts
test("prints a friendly 401 for an HTML error body", async () => {
  const api = await startMockApi((req, res) => {
    res.writeHead(401, { "content-type": "text/html" });
    res.end("<html><body>Unauthorized</body></html>");
  });
  try {
    const result = await runCli(["-p", "demo"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Unauthorized/);
    assert.doesNotMatch(result.stderr, /SyntaxError|at .*cf-pages-cleanup/);
    assert.equal(api.deletedIds.length, 0);
  } finally {
    await api.close();
  }
});
```

Run: `npm test`
Expected: FAIL with the current `SyntaxError` stack.

- [x] **Step 2: Implement `apiRequest`**

Add the error class:

```ts
class ApiError extends Error {
  status?: number;
  hint?: string;
  constructor(message: string, hint?: string, status?: number) {
    super(message);
    this.name = "ApiError";
    this.hint = hint;
    this.status = status;
  }
}
```

Use this shape:

```ts
async function apiRequest<T>(url: string, init: RequestInit = {}): Promise<T> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        headers: { ...baseHeaders, ...init.headers },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      if (attempt < MAX_ATTEMPTS) {
        await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
        continue;
      }
      throw new ApiError(
        "Could not reach the Cloudflare API.",
        "Check your network or proxy, then retry.",
      );
    }
    const text = await response.text();
    if (response.ok) {
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        throw new ApiError(`Cloudflare returned an unexpected response (HTTP ${response.status}).`);
      }
      if (data === null || typeof data !== "object") {
        throw new ApiError(`Cloudflare returned an unexpected response (HTTP ${response.status}).`);
      }
      const envelope = data as { success?: boolean; result?: T; errors?: { message?: string }[] };
      if (envelope.success === false) {
        throw new ApiError(describeHttpError(response.status, response.statusText, text).message);
      }
      return envelope.result as T;
    }
    if (RETRYABLE_STATUS.has(response.status) && attempt < MAX_ATTEMPTS) {
      if (process.env.CF_PC_DEBUG === "1") {
        console.error(dim(`Retrying after HTTP ${response.status}...`));
      }
      await sleep(retryDelayMs(response, attempt));
      continue;
    }
    const described = describeHttpError(response.status, response.statusText, text);
    throw new ApiError(described.message, described.hint, response.status);
  }
  throw new ApiError("Request failed after retries.");
}
```

Add helpers:

```ts
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(response: Response, attempt: number): number {
  const header = response.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.min(seconds * 1000, 10_000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), 10_000);
  }
  return RETRY_BASE_MS * 2 ** (attempt - 1);
}
```

`describeHttpError` maps 401, 403, 404, 429, and 5xx to friendly messages and a hint. It should include the API error detail when present, strip control characters, and truncate to 200 characters.

In `deleteDeployment`, catch `ApiError` with `status === 404` and return `{ status: "already-gone" }`. For other errors, return `{ status: "failed", error: ... }`.

In `listAll`, call `apiRequest<Deployment[]>` and validate `Array.isArray(result)`. Throw a `UserError` if not. Track seen IDs in a `Map<string, Deployment>` and deduplicate by `id`. If a page returns items but adds no new IDs, throw a `UserError` that pagination did not advance; this prevents an infinite loop when the API ignores `page`.

Trim credentials and add headers:

```ts
const token = process.env.CF_API_TOKEN?.trim().replace(/^Bearer\s+/i, "");
const accountId = process.env.CF_ACCOUNT_ID?.trim();
const baseHeaders = {
  Authorization: `Bearer ${token}`,
  Accept: "application/json",
  "User-Agent": `cf-pc/${pkg.version}`,
};
```

Replace the top-level `main().catch` with a handler that prints `✘ ${message}` plus the optional hint, and prints the stack only when `CF_PC_DEBUG=1`. Set `process.exitCode = 1`. Remove the existing `fetching.stop(red("✘ Fetch failed"))` line in `main`; otherwise the error prints twice. Stop every active spinner in a `finally` block so a pending interval cannot keep the process alive after an error.

- [x] **Step 3: Run the HTML 401 test**

Run: `npm test`
Expected: PASS.

- [x] **Step 4: Add the retry, 429, network reset, and malformed result tests**

Add:

- A 500 then 200 list test. Assert the list handler was called twice and the run exits 0.
- A 429 with `Retry-After: 0` then 200 delete test. Assert two DELETE attempts and exit 0.
- A network reset test. The mock destroys the socket for one DELETE and returns 200 for the others. Assert exit 1, `2 deleted`, `1 failed`, and all three IDs appear in `deletedIds`.
- A malformed list test. The mock returns `{ success: true, result: null }`. Assert exit 1, `/unexpected response/i`, and no stack.
- A pagination test. The mock returns 25 deployments for page 1 and 5 for page 2. Assert `/Found 30 deployments/` and no duplicate IDs in `deletedIds` during a dry run.
- A pagination guard test. The mock ignores `page` and returns the same 25 deployments every time. Assert the CLI exits 1 with a pagination error instead of looping forever.

Run: `npm test`
Expected: PASS. The network reset test takes about 750 ms because of the retry backoff.

- [x] **Step 5: Commit**

```bash
git add cf-pages-cleanup.ts test/api.test.ts
git commit -m "fix: add request timeouts, retries, and safe error parsing"
```

---

### Task 5: Fix output primitives and the dry-run table

**Files:**
- Modify: `cf-pages-cleanup.ts:24-63`, `main`
- Modify: `test/api.test.ts`

**Interfaces:**
- Produces: `function plural(count: number, one: string, many?: string): string`.
- Produces: `function formatDate(iso: string): string`.
- Produces: `function humanAge(iso: string, now: number): string`.
- Produces: `function formatRow(d: Deployment, action: "keep" | "delete", now: number): string`.
- Produces: `function tableHeader(): string`.
- Produces: `function countByEnvironment(deployments: Deployment[]): { preview: number; production: number }`.

- [x] **Step 1: Write the failing table alignment test**

Add a test with one preview deployment and a null canonical. Run `--dry-run`. Assert:

```ts
const lines = result.stdout.split("\n");
const header = lines.find((line) => line.startsWith("ACTION"));
const row = lines.find((line) => line.includes("abcdef12"));
assert.ok(header);
assert.ok(row);
assert.equal(header.indexOf("ID"), row.indexOf("abcdef12"));
assert.equal(header.indexOf("DATE"), row.indexOf("2026-11-27"));
assert.equal(header.indexOf("ENV"), row.indexOf("preview"));
assert.equal(header.indexOf("URL"), row.indexOf("https://"));
```

Run: `npm test`
Expected: FAIL. The current header starts with `ID` and is 7 columns off.

- [x] **Step 2: Implement the shared row formatter**

Use these widths and gaps:

```ts
const COLUMNS = { action: 6, id: 8, date: 10, age: 4, env: 10 };
const GAP = "  ";

function tableHeader(): string {
  return [
    pad("ACTION", COLUMNS.action),
    pad("ID", COLUMNS.id),
    pad("DATE", COLUMNS.date),
    pad("AGE", COLUMNS.age),
    pad("ENV", COLUMNS.env),
    "URL",
  ].join(GAP);
}

function formatRow(d: Deployment, action: "keep" | "delete", now: number): string {
  return [
    pad(action, COLUMNS.action),
    pad(d.short_id ?? d.id.slice(0, 8), COLUMNS.id),
    pad(formatDate(d.created_on), COLUMNS.date),
    pad(humanAge(d.created_on, now), COLUMNS.age),
    pad(d.environment, COLUMNS.env),
    d.url,
  ].join(GAP);
}
```

Use the same `formatRow` for header and rows. Pad the raw tag, then wrap the padded text in color. Do not color the whole row if it changes the visible width; `pad` counts ANSI escapes as characters.

Fix `formatDate` to return `"-"` for an invalid date. Fix `humanAge` to return `"?"` for an invalid date, clamp negative values to 0, and use `y` after 365 days.

- [x] **Step 3: Fix the banner and summaries**

Banner: `cf-pc ${pkg.version}` instead of `cf-pages-cleanup`. Use `plural` for `Found ${n} ${plural(n, "deployment")}`. Add the environment counts:

```ts
const counts = countByEnvironment(deployments);
console.log(`Found ${deployments.length} ${plural(deployments.length, "deployment")} (${counts.preview} preview, ${counts.production} production)`);
```

Dry-run summary:

```ts
console.log(`Dry run: ${toDelete.length} would be deleted, ${deployments.length - toDelete.length} kept.`);
console.log(dim("Run without --dry-run to delete."));
```

When `toDelete.length === 0`, replace the current message with `✔ Nothing to delete (${deployments.length} kept).` and return before printing the table.

- [x] **Step 4: Run the alignment test and the pluralization test**

Add a test with one deployment. Assert `/Found 1 deployment\b/` and not `/Found 1 deployments/`. Run `npm test`. Expected: PASS.

- [x] **Step 5: Add the invalid date test**

Add a deployment with `created_on: "not-a-date"`. Assert the output contains `?` and does not contain `NaN`. Run `npm test`. Expected: PASS.

- [x] **Step 6: Commit**

```bash
git add cf-pages-cleanup.ts test/api.test.ts
git commit -m "fix: align the dry-run table and correct output grammar"
```

---

### Task 6: Separate TTY from color and fix piped progress and summary icons

**Files:**
- Modify: `cf-pages-cleanup.ts:11-22`, `spinner`, `deleteAll`, `main`
- Modify: `test/api.test.ts`

**Interfaces:**
- Produces: `const IS_TTY = process.stdout.isTTY === true`.
- Produces: `const COLORS = ...` with the policy from the spec.
- Produces: `type Spinner = { update(text: string): void; stop(finalText?: string): void }`.
- Produces: `function spinner(initialText: string): Spinner` that uses `IS_TTY`.
- Produces: summary icon logic: green `✔` on success, yellow `!` on partial failure, red `✘` when nothing was deleted or already gone.

- [x] **Step 1: Write the failing piped output test**

Add a test with two preview deployments, no canonical. Run live with `-k 0`. Assert:

```ts
assert.doesNotMatch(result.stdout, /\x1b\[/);
assert.doesNotMatch(result.stdout, /\r/);
assert.doesNotMatch(result.stdout, /Deleting 0\//);
assert.match(result.stdout, /2 deleted/);
```

Run: `npm test`
Expected: FAIL on `Deleting 0/2`.

- [x] **Step 2: Implement the color policy and non-TTY spinner**

```ts
const IS_TTY = process.stdout.isTTY === true;
const NO_COLOR = "NO_COLOR" in process.env;
const FORCE_COLOR = process.env.FORCE_COLOR;
const COLORS = FORCE_COLOR !== undefined && FORCE_COLOR !== ""
  ? FORCE_COLOR !== "0" && FORCE_COLOR !== "false"
  : IS_TTY && !NO_COLOR;
```

The spinner draws only when `IS_TTY`. When stdout is not a TTY, it prints the initial text once and `stop(finalText)` prints the final text only when one is provided. Change `deleteAll` to create the spinner with `Deleting ${total} ${plural(total, "deployment")}…` and call `stop()` with no final text, so CI does not see `Deleting 0/N`. Call `timer.unref()` on the interval so a spinner that is not stopped cannot keep the process alive.

- [x] **Step 3: Run the piped output test**

Run: `npm test`
Expected: PASS.

- [x] **Step 4: Add the summary icon tests**

Add three cases:

- Success: 2 deleted, 0 failed. Assert `/^✔ /m`.
- Partial: 2 deleted, 1 failed. Assert `/^! /m`.
- Total failure: 0 deleted, 2 failed. Assert `/^✘ /m`.

Use the same mock shapes as the earlier delete tests. Implement the summary in `main`:

```ts
const icon = failures.length === 0 ? green("✔") : deleted + alreadyGone === 0 ? red("✘") : yellow("!");
console.log(`${icon} ${parts.join(", ")} in ${dim(`${seconds}s`)}`);
```

Run `npm test`. Expected: PASS.

- [x] **Step 5: Add the FORCE_COLOR test**

Run a dry run with `FORCE_COLOR: "1"` and assert stdout contains `\x1b[`. Run a dry run with `FORCE_COLOR: "1"` and `NO_COLOR: "1"` and assert the same, because FORCE_COLOR wins. Run `npm test`. Expected: PASS.

- [x] **Step 6: Commit**

```bash
git add cf-pages-cleanup.ts test/api.test.ts
git commit -m "fix: keep the spinner on a TTY and make piped output honest"
```

---

### Task 7: Add `--keep-production`

**Files:**
- Modify: `cf-pages-cleanup.ts` (`parseCli`, help, banner, keep set)
- Modify: `test/api.test.ts`
- Modify: `test/cli.test.ts`

**Interfaces:**
- Produces: `keep-production` boolean argument, default `false`.
- Produces: `KEEP_PRODUCTION` constant.
- Produces: all production deployments added to `keepIds` when the flag is on.

- [x] **Step 1: Write the failing feature test**

Add a test with two production deployments and two preview deployments. Use `-k 0 --keep-production`. Assert:

```ts
assert.equal(result.code, 0);
assert.equal(api.deletedIds.filter((id) => id.includes("cccccccc") || id.includes("bbbbbbbb")).length, 0);
assert.equal(api.deletedIds.filter((id) => id.includes("aaaaaaaa") || id.includes("dddddddd")).length, 2);
```

Run: `npm test`
Expected: FAIL. The CLI rejects the unknown flag.

- [x] **Step 2: Implement the flag**

Add to `parseArgs`:

```ts
"keep-production": { type: "boolean", default: false },
```

Add `const KEEP_PRODUCTION = args["keep-production"] ?? false;`.

After `keepIds` is built, add:

```ts
if (KEEP_PRODUCTION) {
  for (const d of deployments) {
    if (d.environment === "production") keepIds.add(d.id);
  }
}
```

Add to the banner: `·  keep production` when the flag is on.

Add to help:

```
      --keep-production  never delete production deployments
```

Add to `USAGE`:

```
[-k keep] [-j jobs] [--keep-production] [--dry-run]
```

- [x] **Step 3: Run the feature test**

Run: `npm test`
Expected: PASS.

- [x] **Step 4: Add the help and dry-run tests**

In `test/cli.test.ts`, assert `--help` contains `--keep-production`. In `test/api.test.ts`, run `--dry-run --keep-production` and assert the banner contains `keep production` and the output contains `All production deployments are kept.` Add that line to `main` when the flag is on.

Run: `npm test`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add cf-pages-cleanup.ts test/api.test.ts test/cli.test.ts
git commit -m "feat: add --keep-production to protect every production deployment"
```

---

### Task 8: Update docs, packaging, and CI

**Files:**
- Modify: `cf-pages-cleanup.ts` (help text only)
- Modify: `README.md`
- Modify: `package.json`
- Create: `.github/workflows/ci.yml`
- Optional: `tsconfig.json`, dev dependencies, `typecheck` script

- [x] **Step 1: Update the built-in help**

Extend the help block in `cf-pages-cleanup.ts` so it matches the README. Keep it plain text with no ANSI escapes. Add:

```
Examples:
  cf-pc -p my-project --dry-run
  cf-pc -p my-project -k 10
  cf-pc -p my-project -k 5 --keep-production

Environment:
  CF_API_TOKEN       Cloudflare API token with Pages:Edit
  CF_ACCOUNT_ID      Cloudflare account ID
  NO_COLOR           disable color when set
  FORCE_COLOR        force color when set to a value other than 0
  CF_PC_API_BASE     override the API origin (advanced)
  CF_PC_DEBUG=1      print stack traces and retry notices
```

Add an assertion to `test/cli.test.ts` that `--help` contains `Examples:` and `CF_PC_API_BASE`.

- [x] **Step 2: Update `README.md`**

Keep the existing Node 26+ requirement; do not lower it. If the paragraph needs a wording cleanup, use:

> The published `cf-pc` command is plain JavaScript and requires Node 26 or newer. Node 26 is also the runtime for the TypeScript source and the tests. Bun is only needed to build from source.

Add `--keep-production` to the flags table and examples:

```bash
# Keep every production deployment, delete only old previews
cf-pc -p awesome-android-root -k 5 --keep-production
```

Add a Safety section:

- The live production deployment is always kept. It is read from the project's `canonical_deployment`, so a rollback is respected.
- Run `--dry-run` first.
- Old production deployments are still deleted unless `--keep-production` is passed.
- A 404 on delete means the deployment is already gone and is not a failure.
- A project metadata read failure aborts before deleting anything.

Add an Output section:

- TTY output has colors and a spinner.
- Piped output is plain and has no carriage returns.
- `NO_COLOR` disables color; `FORCE_COLOR=1` forces color.
- Exit codes: 0 success or nothing to delete, 1 usage, API, or partial failure.

Add Advanced section:

- `CF_PC_API_BASE` overrides the API origin for tests or a proxy.
- `CF_PC_DEBUG=1` prints stack traces and retry notices.

Update Troubleshooting for 401, 403, 404, 429, and network errors. Remove claims about messages the code does not produce.

- [x] **Step 3: Update `package.json`**

Set:

```json
"version": "0.2.0",
"description": "Delete old Cloudflare Pages deployments, keeping the newest N and the live production deployment",
"engines": { "node": ">=26" },
"scripts": {
  "test": "node --test test/cli.test.ts test/api.test.ts",
  "test:dist": "npm run build && node --test test/dist.test.ts",
  "prepack": "npm test && npm run test:dist"
}
```

Keep `files` unchanged. Do not add runtime dependencies.

If you add the optional typecheck, add `typescript` and `@types/node` as dev dependencies, add `"typecheck": "tsc --noEmit"`, and add a `tsconfig.json` with `strict`, `noEmit`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `allowImportingTsExtensions: true`, `resolveJsonModule: true`, and `types: ["node"]`.

- [x] **Step 4: Add CI**

Create `.github/workflows/ci.yml`:

```yaml
name: CI

on:
  push:
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 26
      - uses: oven-sh/setup-bun@v2
      - run: npm test
      - run: npm run test:dist
      - run: npm pack --dry-run
```

If you add dev dependencies, run `npm install` before `npm test`.

- [x] **Step 5: Run the full verification**

```bash
npm test
npm run test:dist
npm pack --dry-run
node cf-pages-cleanup.ts --help
node cf-pages-cleanup.ts --version
```

Expected:

- All tests pass.
- The tarball contains exactly `dist/cf-pc.js`, `README.md`, `package.json`, and `LICENSE`.
- `--help` lists `--keep-production` and examples.
- `--version` prints `0.2.0`.

- [x] **Step 6: Commit**

```bash
git add cf-pages-cleanup.ts README.md package.json .github/workflows/ci.yml
git commit -m "docs: document safety behavior, new flag, and CI"
```

If you added the optional typecheck, include `tsconfig.json`, `package-lock.json`, and the script in the same commit.

---

### Task 9: Final verification and handoff

- [x] **Step 1: Verify piped output has no control characters**

```bash
node cf-pages-cleanup.ts --help | cat -v
```

Expected: no `^[` sequences and no `^M`.

- [x] **Step 2: Verify color policy**

```bash
NO_COLOR=1 node cf-pages-cleanup.ts --help | cat -v
FORCE_COLOR=1 node cf-pages-cleanup.ts --help | cat -v
```

Expected: both are plain because help text is not colorized. The FORCE_COLOR behavior is asserted by the Task 6 test against a mock dry run. `--help` prints before any API call, so no credentials are needed.

- [x] **Step 3: Verify the mock-server behavior by hand**

Run the test suite with `npm test`. If you want a visual check, start the mock server from `test/helpers.ts` in a small script and run `cf-pc -p demo --dry-run` against it. Confirm:

- The `ACTION` header aligns with the rows.
- `Found 1 deployment` is singular.
- The live production line names the canonical deployment.
- A 404 delete shows `already gone`, not `failed`.
- A partial failure shows `!`, not `✔`.
- Piped output has no spinner frames.

- [ ] **Step 4: Verify the real dry run if credentials are available** — skipped: no live Cloudflare account verification performed.

```bash
cf-pc -p <a-real-project> --dry-run
```

Do not run a live delete against a real project as part of this plan. If you do, use a scratch project and confirm the live production deployment is kept.

- [x] **Step 5: Check the diff and tarball**

```bash
git status --short
git diff --stat
npm pack --dry-run
```

Expected: `dist/` is not staged, no unexpected files, and the tarball has four files.

- [x] **Step 6: Update the plan checkboxes and commit**

Mark every completed step. Commit any remaining documentation changes:

```bash
git add docs/superpowers/specs/2026-11-28-cf-pc-hardening-design.md docs/superpowers/plans/2026-11-28-cf-pc-hardening.md
git commit -m "docs: add cf-pc hardening design and implementation plan"
```

---

## Self-Review Notes

- Spec coverage: F1 to F12 each map to a task. F1 to Task 2, F2 to Task 3, F3 to Task 3 and Task 4, F4 and F5 and F11 to Task 4, F6 and F8 and F9 to Task 6, F7 and F10 to Task 5, F12 to Task 3, Task 4, and Task 5. The packaging and README drift is Task 8.
- Type consistency: `DeleteOutcome`, `Project`, `LiveProduction`, `ApiError`, and `UserError` are defined before the tasks that use them. `apiRequest` is introduced as a temporary wrapper in Task 2 and completed in Task 4; do not skip the final shape.
- No new runtime dependencies. The only new files are test helpers and CI.
- The one feature is `--keep-production`. Do not add JSON output or a confirmation prompt in this pass.
