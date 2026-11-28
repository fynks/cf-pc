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
