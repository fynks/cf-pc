import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../cf-pages-cleanup.ts", import.meta.url));

// The CLI is a Node 26 program. Tests normally run under `node --test`,
// where process.execPath is Node; under `bun test` it is Bun, so spawn Node
// explicitly to keep the tests exercising the real runtime either way.
export const NODE = (process.versions as Record<string, string | undefined>).bun ? "node" : process.execPath;

export type CliResult = { code: number | null; stdout: string; stderr: string };

export function runCli(args: string[], env: Record<string, string> = {}, input?: string): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [CLI, ...args], {
      env: {
        ...process.env,
        CF_API_TOKEN: "test-token",
        CF_ACCOUNT_ID: "test-account",
        CF_PC_NO_KEYRING: "1",
        NO_COLOR: "",
        FORCE_COLOR: "",
        ...env,
      },
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (input !== undefined) child.stdin?.end(input);
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI timed out: ${args.join(" ")}`));
    }, 10_000);
    const stdoutStream = child.stdout!;
    const stderrStream = child.stderr!;
    stdoutStream.setEncoding("utf8");
    stderrStream.setEncoding("utf8");
    stdoutStream.on("data", (chunk: string) => {
      stdout += chunk;
    });
    stderrStream.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

export type MockApi = {
  baseUrl: string;
  requests: { method: string; url: string; headers: IncomingHttpHeaders }[];
  deletedIds: string[];
  close(): Promise<void>;
};

export async function startMockApi(
  handler: (req: IncomingMessage, res: ServerResponse, api: MockApi) => void | Promise<void>,
): Promise<MockApi> {
  const requests: { method: string; url: string; headers: IncomingHttpHeaders }[] = [];
  const deletedIds: string[] = [];
  const server = createServer(async (req, res) => {
    requests.push({ method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers });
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
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
  return api;
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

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
  writeFileSync(
    script,
    `#!/bin/sh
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
`,
  );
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
      try {
        return readFileSync(file(key), "utf8");
      } catch {
        return undefined;
      }
    },
    write(key, value) {
      writeFileSync(file(key), value);
    },
    close() {
      rmSync(root, { recursive: true, force: true });
    },
  };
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
