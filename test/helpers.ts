import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../cf-pages-cleanup.ts", import.meta.url));

// The CLI is a Node 26 program. Under `bun test`, process.execPath is Bun,
// so spawn Node explicitly to keep the tests exercising the real runtime.
export const NODE = (process.versions as Record<string, string | undefined>).bun ? "node" : process.execPath;

export type CliResult = { code: number | null; stdout: string; stderr: string };

export function runCli(args: string[], env: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [CLI, ...args], {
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
