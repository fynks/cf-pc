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
    assert.match(result.stdout, /Live production: cccccccc \(kept — canonical metadata\)/);
    assert.equal(api.deletedIds.length, 0);
  } finally {
    await api.close();
  }
});

test("--keep-production protects every production deployment", async () => {
  const production = [
    deployment("cccccccc-1111", "production", "2026-11-20T10:00:00Z"),
    deployment("bbbbbbbb-1111", "production", "2026-11-26T10:00:00Z"),
  ];
  const previews = [
    deployment("aaaaaaaa-1111", "preview", "2026-11-27T10:00:00Z"),
    deployment("dddddddd-1111", "preview", "2026-11-24T10:00:00Z"),
  ];
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: [...previews, ...production] });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0", "--keep-production"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.equal(api.deletedIds.filter((id) => id.includes("cccccccc") || id.includes("bbbbbbbb")).length, 0);
    assert.equal(api.deletedIds.filter((id) => id.includes("aaaaaaaa") || id.includes("dddddddd")).length, 2);
  } finally {
    await api.close();
  }
});

test("--dry-run --keep-production reports that production is kept", async () => {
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
          deployment("bbbbbbbb-1111", "production", "2026-11-26T10:00:00Z"),
        ],
      });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0", "--dry-run", "--keep-production"], {
      CF_PC_API_BASE: api.baseUrl,
    });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /keep production/);
    assert.match(result.stdout, /All production deployments are kept\./);
    assert.doesNotMatch(result.stdout, /\x1b\[|\r/);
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
    assert.match(result.stdout, /Live production: bbbbbbbb \(kept — fallback: newest successful production\)/);
    assert.deepEqual(api.deletedIds, ["cccccccc-1111"]);
  } finally {
    await api.close();
  }
});

test("labels the newest production as a fallback when no successful build exists", async () => {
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
    assert.match(result.stdout, /Live production: bbbbbbbb \(kept — fallback: newest production\)/);
    assert.doesNotMatch(result.stdout, /no successful production deployment/i);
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

test("retries a 500 list response and succeeds", async () => {
  const items = [deployment("aaaaaaaa-1111", "preview", "2026-11-27T10:00:00Z")];
  let listCalls = 0;
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      listCalls++;
      if (listCalls === 1) json(res, 500, { success: false, errors: [{ message: "temporary" }] });
      else json(res, 200, { success: true, result: items });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0", "--dry-run"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.equal(listCalls, 2);
    assert.match(result.stdout, /Found 1 deployment/);
    assert.equal(api.deletedIds.length, 0);
  } finally {
    await api.close();
  }
});

test("retries a 429 delete that has Retry-After: 0", async () => {
  const items = [deployment("aaaaaaaa-1111", "preview", "2026-11-27T10:00:00Z")];
  let deleteCalls = 0;
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: items });
      return;
    }
    deleteCalls++;
    if (deleteCalls === 1) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
      res.end(JSON.stringify({ success: false, errors: [{ message: "slow down" }] }));
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.equal(deleteCalls, 2);
    assert.match(result.stdout, /1 deleted/);
    assert.deepEqual(api.deletedIds, ["aaaaaaaa-1111", "aaaaaaaa-1111"]);
  } finally {
    await api.close();
  }
});

test("a network reset is retried without aborting the other deletes", async () => {
  const ids = ["aaaaaaaa-1111", "bbbbbbbb-1111", "cccccccc-1111"];
  const items = ids.map((id, i) => deployment(id, "preview", `2026-11-2${7 - i}T10:00:00Z`));
  let resetAttempts = 0;
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: items });
      return;
    }
    if (req.url?.includes("bbbbbbbb")) {
      resetAttempts++;
      req.socket.destroy();
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /2 deleted/);
    assert.match(result.stdout, /1 failed/);
    assert.equal(resetAttempts, 3);
    for (const id of ids) assert.ok(api.deletedIds.includes(id), `${id} was not attempted`);
  } finally {
    await api.close();
  }
});

test("retries a response body that fails while being read", async () => {
  const items = [deployment("aaaaaaaa-1111", "preview", "2026-11-27T10:00:00Z")];
  let deleteCalls = 0;
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: items });
      return;
    }
    deleteCalls++;
    if (deleteCalls === 1) {
      res.writeHead(200, { "content-type": "application/json", "content-length": "80" });
      res.write('{"success":true');
      setImmediate(() => req.socket.destroy());
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.equal(deleteCalls, 2);
    assert.match(result.stdout, /1 deleted/);
    assert.doesNotMatch(result.stderr, /TypeError|terminated|at .*cf-pages-cleanup/);
  } finally {
    await api.close();
  }
});

test("reports a malformed deployment list without a stack", async () => {
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /unexpected response/i);
    assert.doesNotMatch(result.stderr, /SyntaxError|at .*cf-pages-cleanup/);
    assert.equal(api.deletedIds.length, 0);
  } finally {
    await api.close();
  }
});

test("lists deployments across two pages without duplicates", async () => {
  const all = Array.from({ length: 30 }, (_, i) =>
    deployment(`id${String(i).padStart(6, "0")}-aaaa`, "preview", new Date(Date.UTC(2026, 10, 27, 0, 0, i)).toISOString()),
  );
  let listCalls = 0;
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      listCalls++;
      const page = Number(new URL(req.url, "http://localhost").searchParams.get("page") ?? "1");
      json(res, 200, { success: true, result: page === 1 ? all.slice(0, 25) : all.slice(25) });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0", "--dry-run"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.equal(listCalls, 2);
    assert.match(result.stdout, /Found 30 deployments/);
    const rows = result.stdout.split("\n").filter((line) => line.startsWith("delete"));
    assert.equal(rows.length, 30);
    assert.equal(new Set(rows).size, rows.length);
    assert.equal(new Set(api.deletedIds).size, api.deletedIds.length);
  } finally {
    await api.close();
  }
});

test("surfaces the API error detail when a 200 response has success false", async () => {
  let projectCalls = 0;
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      projectCalls++;
      json(res, 200, { success: false, errors: [{ message: "token lacks pages edit" }] });
      return;
    }
    json(res, 200, {
      success: true,
      result: [deployment("aaaaaaaa-1111", "preview", "2026-11-27T10:00:00Z")],
    });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /token lacks pages edit/);
    assert.doesNotMatch(result.stderr, /SyntaxError|at .*cf-pages-cleanup/);
    assert.equal(projectCalls, 1);
    assert.equal(api.deletedIds.length, 0);
  } finally {
    await api.close();
  }
});

test("stops when pagination does not advance", async () => {
  const same = Array.from({ length: 25 }, (_, i) =>
    deployment(`id${String(i).padStart(6, "0")}-aaaa`, "preview", new Date(Date.UTC(2026, 10, 27, 0, 0, i)).toISOString()),
  );
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: same });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /pagination/i);
    assert.doesNotMatch(result.stderr, /SyntaxError|at .*cf-pages-cleanup/);
    assert.equal(api.deletedIds.length, 0);
  } finally {
    await api.close();
  }
});

test("dry run table header aligns with the deployment rows", async () => {
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: [deployment("abcdef12-1111", "preview", "2026-11-27T10:00:00Z")] });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0", "--dry-run"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    const lines = result.stdout.split("\n");
    const header = lines.find((line) => line.startsWith("ACTION"));
    const row = lines.find((line) => line.includes("abcdef12"));
    assert.ok(header);
    assert.ok(row);
    assert.equal(header.indexOf("ID"), row.indexOf("abcdef12"));
    assert.equal(header.indexOf("DATE"), row.indexOf("2026-11-27"));
    assert.equal(header.indexOf("ENV"), row.indexOf("preview"));
    assert.equal(header.indexOf("URL"), row.indexOf("https://"));
  } finally {
    await api.close();
  }
});

test("uses singular and environment counts in the deployment summary", async () => {
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: [deployment("abcdef12-1111", "preview", "2026-11-27T10:00:00Z")] });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "--dry-run"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /^cf-pc \d+\.\d+\.\d+/m);
    assert.match(result.stdout, /Found 1 deployment\b/);
    assert.doesNotMatch(result.stdout, /Found 1 deployments/);
    assert.match(result.stdout, /Found 1 deployment \(1 preview, 0 production\)/);
    assert.match(result.stdout, /✔ Nothing to delete \(1 kept\)\./);
  } finally {
    await api.close();
  }
});

test("renders an invalid deployment date as placeholders", async () => {
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: [deployment("abcdef12-1111", "preview", "not-a-date")] });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0", "--dry-run"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /\?/);
    assert.doesNotMatch(result.stdout, /NaN/);
    assert.match(result.stdout, /Dry run: 1 would be deleted, 0 kept\./);
    assert.match(result.stdout, /Run without --dry-run to delete\./);
    const row = result.stdout.split("\n").find((line) => line.includes("abcdef12"));
    assert.match(row ?? "", /\s-\s+\?\s/);
  } finally {
    await api.close();
  }
});

test("piped output has no ANSI escapes, carriage returns, or false progress", async () => {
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
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.doesNotMatch(result.stdout, /\x1b\[/);
    assert.doesNotMatch(result.stdout, /\r/);
    assert.doesNotMatch(result.stdout, /Deleting 0\//);
    assert.match(result.stdout, /2 deleted/);
  } finally {
    await api.close();
  }
});

test("summary uses a green check when every delete succeeds", async () => {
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
    json(res, 200, { success: true, result: null });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /2 deleted/);
    assert.match(result.stdout, /^✔ /m);
  } finally {
    await api.close();
  }
});

test("summary uses a yellow bang when some deletes fail", async () => {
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
    assert.match(result.stdout, /2 deleted, 1 failed/);
    assert.match(result.stdout, /^! /m);
  } finally {
    await api.close();
  }
});

test("summary uses a red cross when every delete fails", async () => {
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
    json(res, 400, { success: false, errors: [{ message: "bad request" }] });
  });
  try {
    const result = await runCli(["-p", "demo", "-k", "0"], { CF_PC_API_BASE: api.baseUrl });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /0 deleted, 2 failed/);
    assert.match(result.stdout, /^✘ /m);
  } finally {
    await api.close();
  }
});

test("FORCE_COLOR enables color in piped output and wins over NO_COLOR", async () => {
  const api = await startMockApi((req, res) => {
    if (req.method === "GET" && req.url === projectUrl) {
      json(res, 200, { success: true, result: { name: "demo", canonical_deployment: null } });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith(`${projectUrl}/deployments`)) {
      json(res, 200, { success: true, result: [deployment("aaaaaaaa-1111", "preview", "2026-11-27T10:00:00Z")] });
      return;
    }
    json(res, 200, { success: true, result: null });
  });
  try {
    const forced = await runCli(["-p", "demo", "--dry-run"], { CF_PC_API_BASE: api.baseUrl, FORCE_COLOR: "1" });
    assert.equal(forced.code, 0);
    assert.match(forced.stdout, /\x1b\[/);

    const bothSet = await runCli(["-p", "demo", "--dry-run"], {
      CF_PC_API_BASE: api.baseUrl,
      FORCE_COLOR: "1",
      NO_COLOR: "1",
    });
    assert.equal(bothSet.code, 0);
    assert.match(bothSet.stdout, /\x1b\[/);
  } finally {
    await api.close();
  }
});
