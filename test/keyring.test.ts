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
