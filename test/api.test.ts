import { test } from "node:test";
import assert from "node:assert/strict";
import { deployment, json, runCli, startMockApi } from "./helpers.ts";

const projectUrl = "/accounts/test-account/pages/projects/demo";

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
    const canonicalRow = lines.find((line) => /^keep/.test(line) && line.includes("cccccccc"));
    const newerRow = lines.find((line) => /^delete/.test(line) && line.includes("bbbbbbbb"));
    assert.match(canonicalRow ?? "", /^keep/);
    assert.match(newerRow ?? "", /^delete/);
    assert.equal(api.deletedIds.length, 0);
  } finally {
    await api.close();
  }
});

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

test("falls back to the newest successful production deployment", async () => {
  const successful = deployment("bbbbbbbb-1111", "production", "2026-11-26T10:00:00Z");
  const failed = deployment("cccccccc-1111", "production", "2026-11-20T10:00:00Z", {
    latest_stage: { status: "failure" },
  });
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: [successful, failed] });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Live production: bbbbbbbb \(kept\)/);
    assert.deepEqual(api.deletedIds, ["cccccccc-1111"]);
  } finally {
    await api.close();
  }
});

test("warns when protecting the newest production without a successful build", async () => {
  const skipped = deployment("bbbbbbbb-1111", "production", "2026-11-26T10:00:00Z", {
    is_skipped: true,
    latest_stage: { status: "skipped" },
  });
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: [skipped] });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Live production: bbbbbbbb \(kept\)/);
    assert.match(result.stdout, /no successful production deployment/i);
    assert.deepEqual(api.deletedIds, []);
  } finally {
    await api.close();
  }
});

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

test("one failed delete does not stop the others", async () => {
  const items = [
    deployment("aaaaaaaa-1111", "preview", "2026-11-27T10:00:00Z"),
    deployment("bbbbbbbb-1111", "preview", "2026-11-26T10:00:00Z"),
    deployment("cccccccc-1111", "preview", "2026-11-25T10:00:00Z"),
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
      json(res, 400, { success: false, errors: [{ message: "bad request" }] });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 1);
    assert.equal(api.deletedIds.length, 3);
    assert.match(result.stdout, /2 deleted/);
    assert.match(result.stdout, /1 failed/);
    assert.match(result.stderr, /aaaaaaaa/);
  } finally {
    await api.close();
  }
});
