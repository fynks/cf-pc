# Keyring Credentials Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let `cf-pc` store its Cloudflare credentials once in the desktop keyring and read them on later runs, without putting the token in shell history.

**Architecture:** Shell out to `secret-tool` from `node:child_process` so the package keeps zero runtime dependencies and a single-file dist. Credential resolution stays at module startup: env vars first, then keyring. A new `auth` subcommand writes or clears two Secret Service items.

**Tech Stack:** Node 26 ESM, TypeScript (strict), `node:util` `parseArgs`, `node:child_process` `spawnSync`, `node:fs` `readFileSync`/`readSync`, `secret-tool` (libsecret), Bun for tests/build.

**Spec:** `docs/superpowers/specs/2026-12-06-keyring-credentials-design.md`

## Global Constraints

- Node `>=26`; package is `"type": "module"` and the dist is one file built by `bun build ./cf-pages-cleanup.ts --target=node --outfile=dist/cf-pc.js`.
- Zero runtime dependencies; no native modules.
- Keyring items: service `cf-pc`, keys `api-token` and `account-id`; labels `cf-pc Cloudflare API token` and `cf-pc Cloudflare account ID`.
- Resolution order per value: non-empty env var, then keyring. `CF_PC_NO_KEYRING=1` disables the keyring step.
- Secrets never go in argv, stdout/stderr, or `--help`; the token is not echoed while typed.
- Linux Secret Service only; macOS/Windows keychains are out of scope.
- Preserve exit codes: `0` success, `1` usage/API failure. Reuse `UserError`/`ApiError` and the existing error style.

## Review Focus

- `secret-tool` missing or not executable → one-line error with an install hint, never a stack trace.
- KWallet locked or a lookup exits nonzero → treated as "not stored", not a crash; env vars still work.
- Only one env var set → token and account resolve independently, mixing env and keyring.
- Non-interactive `auth` → two stdin lines work; empty input fails fast without hanging.
- Secret exposure → stored token never appears in output, and `auth` never takes it as an argument.
- `CF_PC_NO_KEYRING=1` → `secret-tool` is never spawned for lookup.

---

### Task 1: Keyring lookup and credential precedence

**Files:**
- Modify: `cf-pages-cleanup.ts` (imports; helpers after the error classes; credential block at ~242; help env lines; top comment)
- Modify: `test/helpers.ts` (default `CF_PC_NO_KEYRING`, request headers, `createFakeKeyring`)
- Modify: `test/cli.test.ts` (deterministic env, new missing-credentials copy)
- Modify: `test/dist.test.ts` (deterministic env)
- Modify: `package.json` (`test` script includes the new file)
- Create: `test/keyring.test.ts`

**Interfaces:**
- Consumes: existing `UserError`, `red`, `process.exit(1)` control flow.
- Produces:
  - `type KeyringKey = "api-token" | "account-id"`
  - `const KEYRING_SERVICE = "cf-pc"`
  - `const SECRET_TOOL = process.env.CF_PC_SECRET_TOOL ?? "secret-tool"`
  - `const SECRET_TOOL_HINT = "Install secret-tool (libsecret-tools on Debian/Arch, libsecret on Fedora), or set CF_API_TOKEN and CF_ACCOUNT_ID."`
  - `function keyringLookup(key: KeyringKey): string | undefined`
  - `function reportError(err: unknown): void`

- [ ] **Step 1: Add the fake keyring and request headers to `test/helpers.ts`**

Add `mkdirSync`, `chmodSync`, `mkdtempSync`, `readFileSync`, `rmSync`, `writeFileSync` to the `node:fs` import, `tmpdir` from `node:os`, `join` from `node:path`, and `IncomingHttpHeaders` to the `node:http` type import.

Change `MockApi.requests` to `{ method: string; url: string; headers: IncomingHttpHeaders }[]` and push `headers: req.headers` in the server handler.

Add `CF_PC_NO_KEYRING: "1"` to the default env object in `runCli`.

Append:

```ts
export type FakeKeyring = {
  stateDir: string;
  env: Record<string, string>;
  read(key: "api-token" | "account-id"): string | undefined;
  write(key: "api-token" | "account-id", value: string): void;
  close(): void;
};

export function createFakeKeyring(): FakeKeyring {
  const root = mkdtempSync(join(tmpdir(), "cf-pc-keyring-"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const script = join(root, "secret-tool");
  writeFileSync(script, `#!/bin/sh
set -eu
[ $# -gt 0 ] || exit 0
cmd=$1
for last; do :; done
file="$CF_PC_TEST_KEYRING_DIR/$last"
case "$cmd" in
  store) cat > "$file" ;;
  lookup) [ -f "$file" ] && cat "$file" || exit 1 ;;
  clear) rm -f "$file" ;;
esac
`);
  chmodSync(script, 0o755);
  const file = (key: "api-token" | "account-id") => join(stateDir, key);
  return {
    stateDir,
    env: {
      CF_PC_SECRET_TOOL: script,
      CF_PC_TEST_KEYRING_DIR: stateDir,
      CF_PC_NO_KEYRING: "",
    },
    read(key) {
      try { return readFileSync(file(key), "utf8"); } catch { return undefined; }
    },
    write(key, value) { writeFileSync(file(key), value); },
    close() { rmSync(root, { recursive: true, force: true }); },
  };
}
```

- [ ] **Step 2: Write the failing lookup tests in `test/keyring.test.ts`**

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeKeyring, json, runCli, startMockApi } from "./helpers.ts";

function startDemoApi() {
  return startMockApi((req, res) => {
    if (req.method === "GET" && /\/pages\/projects\/[^/]+$/.test(req.url ?? "")) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.includes("/deployments")) {
      json(res, 200, { success: true, result: [] });
      return;
    }
    json(res, 404, { success: false, errors: [{ message: "not found" }] });
  });
}

test("uses keyring credentials when env vars are unset", async () => {
  const keyring = createFakeKeyring();
  keyring.write("api-token", "keyring-token");
  keyring.write("account-id", "keyring-account");
  const api = await startDemoApi();
  try {
    const result = await runCli(["-p", "demo", "--dry-run"], {
      ...keyring.env,
      CF_API_TOKEN: "",
      CF_ACCOUNT_ID: "",
      CF_PC_API_BASE: api.baseUrl,
    });
    assert.equal(result.code, 0, result.stderr);
    const request = api.requests.find((r) => r.url === "/accounts/keyring-account/pages/projects/demo");
    assert.ok(request, "project request used the keyring account");
    assert.equal(request.headers.authorization, "Bearer keyring-token");
  } finally {
    await api.close();
    keyring.close();
  }
});

test("env vars take precedence over keyring values", async () => {
  const keyring = createFakeKeyring();
  keyring.write("api-token", "keyring-token");
  keyring.write("account-id", "keyring-account");
  const api = await startDemoApi();
  try {
    const result = await runCli(["-p", "demo", "--dry-run"], {
      ...keyring.env,
      CF_API_TOKEN: "env-token",
      CF_ACCOUNT_ID: "env-account",
      CF_PC_API_BASE: api.baseUrl,
    });
    assert.equal(result.code, 0, result.stderr);
    const request = api.requests.find((r) => r.url === "/accounts/env-account/pages/projects/demo");
    assert.ok(request);
    assert.equal(request.headers.authorization, "Bearer env-token");
  } finally {
    await api.close();
    keyring.close();
  }
});

test("resolves token and account independently", async () => {
  const keyring = createFakeKeyring();
  keyring.write("account-id", "keyring-account");
  const api = await startDemoApi();
  try {
    const result = await runCli(["-p", "demo", "--dry-run"], {
      ...keyring.env,
      CF_API_TOKEN: "env-token",
      CF_ACCOUNT_ID: "",
      CF_PC_API_BASE: api.baseUrl,
    });
    assert.equal(result.code, 0, result.stderr);
    const request = api.requests.find((r) => r.url === "/accounts/keyring-account/pages/projects/demo");
    assert.ok(request);
    assert.equal(request.headers.authorization, "Bearer env-token");
  } finally {
    await api.close();
    keyring.close();
  }
});

test("CF_PC_NO_KEYRING=1 skips keyring lookup", async () => {
  const keyring = createFakeKeyring();
  keyring.write("api-token", "keyring-token");
  keyring.write("account-id", "keyring-account");
  try {
    const result = await runCli(["-p", "demo"], {
      ...keyring.env,
      CF_API_TOKEN: "",
      CF_ACCOUNT_ID: "",
      CF_PC_NO_KEYRING: "1",
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Missing Cloudflare credentials/);
  } finally {
    keyring.close();
  }
});

test("missing secret-tool reports an install hint", async () => {
  const keyring = createFakeKeyring();
  try {
    const result = await runCli(["-p", "demo"], {
      ...keyring.env,
      CF_API_TOKEN: "",
      CF_ACCOUNT_ID: "",
      CF_PC_SECRET_TOOL: `${keyring.stateDir}/missing-secret-tool`,
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /secret-tool was not found/);
    assert.match(result.stderr, /libsecret/);
  } finally {
    keyring.close();
  }
});

test("a failed keyring lookup is treated as missing, not a crash", async () => {
  const keyring = createFakeKeyring();
  try {
    const result = await runCli(["-p", "demo"], {
      ...keyring.env,
      CF_API_TOKEN: "",
      CF_ACCOUNT_ID: "",
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Missing Cloudflare credentials/);
    assert.doesNotMatch(result.stderr, /at .*\.ts:\d+/);
  } finally {
    keyring.close();
  }
});
```

- [ ] **Step 3: Run the new tests and confirm they fail**

Run: `bun test test/keyring.test.ts`
Expected: FAIL — the CLI still reads only env vars, so keyring-backed runs exit 1 with `Missing Cloudflare credentials`.

- [ ] **Step 4: Implement lookup and resolution in `cf-pages-cleanup.ts`**

Add `import { spawnSync } from "node:child_process";`. Put the constants and helpers after the `UserError`/`ApiError` classes:

```ts
type KeyringKey = "api-token" | "account-id";
const KEYRING_SERVICE = "cf-pc";
const SECRET_TOOL = process.env.CF_PC_SECRET_TOOL ?? "secret-tool";
const SECRET_TOOL_HINT =
  "Install secret-tool (libsecret-tools on Debian/Arch, libsecret on Fedora), or set CF_API_TOKEN and CF_ACCOUNT_ID.";

function keyringLookup(key: KeyringKey): string | undefined {
  if (process.env.CF_PC_NO_KEYRING === "1") return undefined;
  const result = spawnSync(SECRET_TOOL, ["lookup", "service", KEYRING_SERVICE, "key", key], { encoding: "utf8" });
  if (result.error) {
    if ((result.error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new UserError("secret-tool was not found.", SECRET_TOOL_HINT);
    }
    throw new UserError(`Could not query the keyring: ${result.error.message}`, SECRET_TOOL_HINT);
  }
  if (result.status !== 0) return undefined;
  const value = result.stdout.trim();
  return value ? value : undefined;
}

function reportError(err: unknown): void {
  const error = err instanceof Error ? err : new Error(String(err));
  const hint = err instanceof UserError || err instanceof ApiError ? err.hint : undefined;
  console.error(red(`✘ ${error.message}`));
  if (hint) console.error(`  ${hint}`);
  if (process.env.CF_PC_DEBUG === "1") console.error(error.stack);
}
```

Replace the credential block at lines ~242-248 with:

```ts
const envToken = process.env.CF_API_TOKEN?.trim().replace(/^Bearer\s+/i, "");
const envAccountId = process.env.CF_ACCOUNT_ID?.trim();

let token: string | undefined;
let accountId: string | undefined;
try {
  token = envToken || keyringLookup("api-token");
  accountId = envAccountId || keyringLookup("account-id");
} catch (err) {
  reportError(err);
  process.exit(1);
}

if (!token || !accountId) {
  console.error("Missing Cloudflare credentials.");
  console.error("Set CF_API_TOKEN and CF_ACCOUNT_ID, or run `cf-pc auth` to store them in your keyring.");
  process.exit(1);
}
```

Replace the `main().catch` body with `reportError(err); process.exitCode = 1;`.

Update the top comment to `// Credentials: CF_API_TOKEN and CF_ACCOUNT_ID env vars, or the desktop keyring.`

Add to `--help` under Environment:

```ts
console.log("  CF_PC_NO_KEYRING=1 disable keyring credential lookup");
console.log("  CF_PC_SECRET_TOOL  path to the secret-tool executable (advanced)");
```

- [ ] **Step 5: Make the existing suites deterministic**

In `test/cli.test.ts` and `test/dist.test.ts`, add `CF_PC_NO_KEYRING: "1"` to the `env` object. In `test/cli.test.ts`, change the two `/Missing CF_API_TOKEN or CF_ACCOUNT_ID/` assertions to `/Missing Cloudflare credentials/`, and add to the help test:

```ts
assert.match(result.stdout, /CF_PC_NO_KEYRING/);
```

Update `package.json`:

```json
"test": "bun test test/cli.test.ts test/api.test.ts test/keyring.test.ts"
```

- [ ] **Step 6: Run the tests and typecheck**

Run: `bun test test/keyring.test.ts test/cli.test.ts test/api.test.ts`
Expected: PASS.

Run: `bun run check`
Expected: no type errors.

- [ ] **Step 7: Commit**

```bash
git add cf-pages-cleanup.ts test/helpers.ts test/keyring.test.ts test/cli.test.ts test/dist.test.ts package.json
git commit -m "feat: read Cloudflare credentials from the desktop keyring"
```

---

### Task 2: `cf-pc auth` subcommand

**Files:**
- Modify: `cf-pages-cleanup.ts` (parseArgs, `auth` dispatch, store/clear helpers, prompt, help, usage)
- Modify: `test/keyring.test.ts` (auth tests)
- Modify: `test/cli.test.ts` (help and unknown-command assertions)

**Interfaces:**
- Consumes: `KeyringKey`, `KEYRING_SERVICE`, `SECRET_TOOL`, `SECRET_TOOL_HINT`, `keyringLookup`, `reportError` from Task 1.
- Produces:
  - `const KEYRING_LABELS: Record<KeyringKey, string>`
  - `function keyringStore(key: KeyringKey, value: string): boolean`
  - `function keyringClear(key: KeyringKey): boolean`
  - `function promptVisible(question: string): string`
  - `function runAuth(clear: boolean): void`
  - `parseCli()` now also returns `clear: boolean` and `positionals: string[]`.

- [ ] **Step 1: Write the failing auth tests**

Append to `test/keyring.test.ts`:

```ts
test("auth stores both values from stdin", async () => {
  const keyring = createFakeKeyring();
  try {
    const result = await runCli(["auth"], keyring.env, "acct-123\ntoken-456\n");
    assert.equal(result.code, 0, result.stderr);
    assert.equal(keyring.read("account-id"), "acct-123");
    assert.equal(keyring.read("api-token"), "token-456");
    assert.doesNotMatch(result.stdout, /token-456/);
    assert.doesNotMatch(result.stderr, /token-456/);
  } finally {
    keyring.close();
  }
});

test("auth --clear removes stored values", async () => {
  const keyring = createFakeKeyring();
  keyring.write("api-token", "token");
  keyring.write("account-id", "account");
  try {
    const result = await runCli(["auth", "--clear"], keyring.env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(keyring.read("api-token"), undefined);
    assert.equal(keyring.read("account-id"), undefined);
  } finally {
    keyring.close();
  }
});

test("auth without input fails fast", async () => {
  const keyring = createFakeKeyring();
  try {
    const result = await runCli(["auth"], keyring.env, "");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /account ID and API token/);
  } finally {
    keyring.close();
  }
});

test("unknown command is a usage error", async () => {
  const result = await runCli(["frobnicate"], { CF_PC_NO_KEYRING: "1" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Unknown command: frobnicate/);
});
```

Add an `input` parameter to `runCli` in `test/helpers.ts`:

```ts
export function runCli(args: string[], env: Record<string, string> = {}, input?: string): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [CLI, ...args], {
      env: { ...process.env, CF_API_TOKEN: "test-token", CF_ACCOUNT_ID: "test-account", NO_COLOR: "", FORCE_COLOR: "", CF_PC_NO_KEYRING: "1", ...env },
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (input !== undefined) child.stdin.end(input);
    // ...existing stdout/stderr/close handling unchanged
  });
}
```

- [ ] **Step 2: Run the new tests and confirm they fail**

Run: `bun test test/keyring.test.ts`
Expected: FAIL — `Unknown command: auth`; `runCli` has no third parameter.

- [ ] **Step 3: Implement `auth` in `cf-pages-cleanup.ts`**

Add `import { readFileSync, readSync } from "node:fs";` next to the `node:child_process` import.

Add near the Task 1 keyring helpers:

```ts
const KEYRING_LABELS: Record<KeyringKey, string> = {
  "api-token": "cf-pc Cloudflare API token",
  "account-id": "cf-pc Cloudflare account ID",
};

function keyringStore(key: KeyringKey, value: string): boolean {
  const result = spawnSync(SECRET_TOOL, ["store", `--label=${KEYRING_LABELS[key]}`, "service", KEYRING_SERVICE, "key", key], {
    input: value,
    stdio: ["pipe", "ignore", "inherit"],
  });
  return result.status === 0;
}

function keyringClear(key: KeyringKey): boolean {
  const result = spawnSync(SECRET_TOOL, ["clear", "service", KEYRING_SERVICE, "key", key], { stdio: "ignore" });
  return result.status === 0;
}

function promptVisible(question: string): string {
  process.stdout.write(question);
  const bytes: Buffer[] = [];
  const byte = Buffer.alloc(1);
  while (true) {
    let read: number;
    try { read = readSync(0, byte, 0, 1, null); } catch { break; }
    if (read === 0 || byte[0] === 0x0a) break;
    if (byte[0] === 0x0d) continue;
    bytes.push(Buffer.from(byte));
  }
  return Buffer.concat(bytes).toString("utf8");
}

function runAuth(clear: boolean): void {
  const probe = spawnSync(SECRET_TOOL, [], { stdio: "ignore" });
  if (probe.error && (probe.error as NodeJS.ErrnoException).code === "ENOENT") {
    throw new UserError("secret-tool was not found.", SECRET_TOOL_HINT);
  }

  if (clear) {
    const removedToken = keyringClear("api-token");
    const removedAccount = keyringClear("account-id");
    console.log(removedToken || removedAccount ? "Removed cf-pc credentials from the keyring." : "No cf-pc credentials found in the keyring.");
    return;
  }

  if (process.stdin.isTTY) {
    const accountId = promptVisible("Cloudflare account ID: ").trim();
    if (!accountId) throw new UserError("Account ID cannot be empty.");
    if (!keyringStore("account-id", accountId)) throw new UserError("Could not store the account ID in the keyring.");
    process.stdout.write("Cloudflare API token (input hidden): ");
    const result = spawnSync(SECRET_TOOL, ["store", `--label=${KEYRING_LABELS["api-token"]}`, "service", KEYRING_SERVICE, "key", "api-token"], { stdio: "inherit" });
    if (result.status !== 0) throw new UserError("Could not store the API token in the keyring.");
    console.log("Stored cf-pc credentials in the keyring.");
    return;
  }

  const lines = readFileSync(0, "utf8").split(/\r?\n/);
  const accountId = (lines[0] ?? "").trim();
  const token = (lines[1] ?? "").trim();
  if (!accountId || !token) {
    throw new UserError("cf-pc auth needs an account ID and API token, one per line, when stdin is not a TTY.");
  }
  if (!keyringStore("account-id", accountId)) throw new UserError("Could not store the account ID in the keyring.");
  if (!keyringStore("api-token", token)) throw new UserError("Could not store the API token in the keyring.");
  console.log("Stored cf-pc credentials in the keyring.");
}
```

In `parseCli`, call `parseArgs` once into `parsed`, add `allowPositionals: true` and `clear: { type: "boolean", default: false }`, then return `{ ...parsed.values, positionals: parsed.positionals }`.

After the `args.version` block, dispatch:

```ts
const [command, ...rest] = args.positionals;
if (command !== undefined) {
  if (command === "auth") {
    if (rest.length > 0) {
      console.error(`Unknown argument for auth: ${rest[0]}`);
      console.error(USAGE);
      process.exit(1);
    }
    try {
      runAuth(args.clear);
    } catch (err) {
      reportError(err);
      process.exit(1);
    }
    process.exit(0);
  }
  console.error(`Unknown command: ${command}`);
  console.error(USAGE);
  process.exit(1);
}
if (args.clear) {
  console.error("--clear is only valid with `cf-pc auth`.");
  console.error(USAGE);
  process.exit(1);
}
```

Update `USAGE` to add the second line:

```ts
const USAGE = "Usage: cf-pc -p <project> [-k keep] [-j jobs] [--keep-production] [--dry-run] [-h] [--version]\n       cf-pc auth [--clear]";
```

- [ ] **Step 4: Add the auth help text**

In the `--help` block, before `--version`:

```ts
console.log("  cf-pc auth             store Cloudflare credentials in the keyring");
console.log("  cf-pc auth --clear     remove stored credentials");
```

Add `console.log("  cf-pc auth");` to the Examples block.

In `test/cli.test.ts`, add `assert.match(result.stdout, /cf-pc auth/);` to the help test.

- [ ] **Step 5: Run the tests and typecheck**

Run: `bun test test/keyring.test.ts test/cli.test.ts test/api.test.ts`
Expected: PASS.

Run: `bun run check`
Expected: no type errors.

Manual check with the fake keyring:

```bash
printf 'acct\ntoken\n' | CF_PC_SECRET_TOOL=/path/to/fake/secret-tool CF_PC_TEST_KEYRING_DIR=/tmp/kr node cf-pages-cleanup.ts auth
```

Expected: prints `Stored cf-pc credentials in the keyring.` and writes both files under `/tmp/kr`.

- [ ] **Step 6: Commit**

```bash
git add cf-pages-cleanup.ts test/keyring.test.ts test/helpers.ts
git commit -m "feat: add cf-pc auth for keyring credentials"
```

---

### Task 3: Documentation

**Files:**
- Modify: `README.md`
- Modify: `CHANGELOG.md`
- Modify: `docs/superpowers/specs/2026-12-06-keyring-credentials-design.md` (status: implemented)

**Interfaces:**
- Consumes: the command and env vars from Tasks 1-2.
- Produces: user-facing instructions only.

- [ ] **Step 1: Rewrite the README Credentials section**

Replace the `set -x` fish block and the `config.fish` sentence with:

```markdown
Store the credentials once in your desktop keyring:

```bash
cf-pc auth
```

On Linux this uses the Secret Service API through `secret-tool` (`libsecret-tools` on Debian/Arch, `libsecret` on Fedora) and works with KDE Wallet. It prompts for your account ID and token; the token is not echoed and is never written to shell history.

For CI or one-off runs, set the environment variables instead:

```bash
export CF_API_TOKEN=...
export CF_ACCOUNT_ID=...
```

Environment variables take precedence over the keyring. In fish, `read -sx CF_API_TOKEN` prompts without writing the value to history.
```

- [ ] **Step 2: Update Advanced and Troubleshooting**

Add to Advanced:

```markdown
- `CF_PC_NO_KEYRING=1` disables keyring credential lookup.
- `CF_PC_SECRET_TOOL` overrides the `secret-tool` executable path.
```

Replace the first Troubleshooting bullet with:

```markdown
- `Missing Cloudflare credentials.` - run `cf-pc auth`, or set both `CF_API_TOKEN` and `CF_ACCOUNT_ID`.
```

Add:

```markdown
- `secret-tool was not found.` - install `libsecret-tools` (Debian/Arch) or `libsecret` (Fedora), or use the environment variables instead.
```

- [ ] **Step 3: Add the CHANGELOG entry**

Under the header, before `## [0.2.1]`:

```markdown
## [Unreleased]

### Added

- `cf-pc auth` stores the Cloudflare API token and account ID in the desktop keyring through `secret-tool`; `cf-pc auth --clear` removes them.
- Keyring credentials are used when `CF_API_TOKEN` / `CF_ACCOUNT_ID` are unset. Environment variables still take precedence.
- `CF_PC_NO_KEYRING=1` disables keyring lookup and `CF_PC_SECRET_TOOL` overrides the `secret-tool` path.

### Changed

- The README Credentials section recommends `cf-pc auth` instead of `set -x`, so tokens no longer land in fish history.
```

- [ ] **Step 4: Mark the spec implemented**

Change `Status: proposed` to `Status: implemented` in `docs/superpowers/specs/2026-12-06-keyring-credentials-design.md`.

- [ ] **Step 5: Verify docs and the full suite**

Run: `grep -n "set -x" README.md`
Expected: no matches (exit 1).

Run: `grep -n "cf-pc auth" README.md`
Expected: matches in Credentials and Troubleshooting.

Run: `bun test test/cli.test.ts test/api.test.ts test/keyring.test.ts && bun run check`
Expected: PASS, no type errors.

- [ ] **Step 6: Commit**

```bash
git add README.md CHANGELOG.md docs/superpowers/specs/2026-12-06-keyring-credentials-design.md
git commit -m "docs: document keyring-backed credentials"
```
