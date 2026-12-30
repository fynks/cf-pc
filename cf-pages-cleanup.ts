#!/usr/bin/env node
// Deletes all Cloudflare Pages deployments for a project except the N most recent.
// Credentials: CF_API_TOKEN and CF_ACCOUNT_ID env vars, or the desktop keyring.

import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { parseArgs, styleText } from "node:util";
import pkg from "./package.json" with { type: "json" };

const DEFAULT_JOBS = 5;
const USAGE =
  "Usage: cf-pc -p <project> [-k keep] [-j jobs] [--keep-production] [--dry-run] [-h] [--version]\n       cf-pc auth [--clear]";

const IS_TTY = process.stdout.isTTY === true;
const NO_COLOR = "NO_COLOR" in process.env;
const FORCE_COLOR = process.env.FORCE_COLOR;
const COLORS =
  FORCE_COLOR !== undefined && FORCE_COLOR !== ""
    ? FORCE_COLOR !== "0" && FORCE_COLOR !== "false"
    : IS_TTY && !NO_COLOR;

// styleText detects color support itself; gating on COLORS preserves this
// CLI's NO_COLOR/FORCE_COLOR semantics (including empty-string values).
const bold = (t: string) => (COLORS ? styleText("bold", t) : t);
const dim = (t: string) => (COLORS ? styleText("dim", t) : t);
const red = (t: string) => (COLORS ? styleText("red", t) : t);
const green = (t: string) => (COLORS ? styleText("green", t) : t);
const yellow = (t: string) => (COLORS ? styleText("yellow", t) : t);
const cyan = (t: string) => (COLORS ? styleText("cyan", t) : t);

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function plural(count: number, one: string, many?: string): string {
  return count === 1 ? one : (many ?? `${one}s`);
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "-" : date.toISOString().slice(0, 10);
}

function humanAge(iso: string, now: number): string {
  const elapsed = now - new Date(iso).getTime();
  if (!Number.isFinite(elapsed)) return "?";
  const minutes = Math.max(0, Math.floor(elapsed / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 525_600) return `${Math.floor(minutes / 1440)}d`;
  return `${Math.floor(minutes / 525_600)}y`;
}

type Deployment = {
  id: string;
  short_id?: string;
  created_on: string;
  environment: string;
  url: string;
  is_skipped?: boolean;
  latest_stage?: { status: string };
};

type Project = {
  name?: string;
  canonical_deployment?: Deployment | null;
};

type LiveProduction =
  { deployment: Deployment; reason: "canonical" | "newest-successful" | "newest-production" } | { reason: "none" };

type LiveSource = Exclude<LiveProduction["reason"], "none">;

function liveProductionSource(reason: LiveSource): string {
  switch (reason) {
    case "canonical":
      return "canonical metadata";
    case "newest-successful":
      return "fallback: newest successful production";
    case "newest-production":
      return "fallback: newest production";
  }
}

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
  const tag = pad(action, COLUMNS.action);
  return [
    action === "keep" ? dim(tag) : yellow(tag),
    pad(d.short_id ?? d.id.slice(0, 8), COLUMNS.id),
    pad(formatDate(d.created_on), COLUMNS.date),
    pad(humanAge(d.created_on, now), COLUMNS.age),
    pad(d.environment, COLUMNS.env),
    d.url,
  ].join(GAP);
}

function countByEnvironment(deployments: Deployment[]): { preview: number; production: number } {
  let preview = 0;
  let production = 0;
  for (const d of deployments) {
    if (d.environment === "preview") preview++;
    else if (d.environment === "production") production++;
  }
  return { preview, production };
}

const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 250;
const REQUEST_TIMEOUT_MS = 30_000;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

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

class UserError extends Error {
  hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    this.name = "UserError";
    this.hint = hint;
  }
}

type KeyringKey = "api-token" | "account-id";
const KEYRING_SERVICE = "cf-pc";
const SECRET_TOOL = process.env.CF_PC_SECRET_TOOL ?? "secret-tool";
const SECRET_TOOL_HINT =
  "Install secret-tool (libsecret-tools on Debian/Arch, libsecret on Fedora), or set CF_API_TOKEN and CF_ACCOUNT_ID.";
const KEYRING_LABELS: Record<KeyringKey, string> = {
  "api-token": "cf-pc Cloudflare API token",
  "account-id": "cf-pc Cloudflare account ID",
};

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

function keyringStore(key: KeyringKey, value: string): boolean {
  const result = spawnSync(
    SECRET_TOOL,
    ["store", `--label=${KEYRING_LABELS[key]}`, "service", KEYRING_SERVICE, "key", key],
    {
      input: value,
      stdio: ["pipe", "ignore", "inherit"],
    },
  );
  return result.status === 0;
}

function keyringClear(key: KeyringKey): boolean {
  const result = spawnSync(SECRET_TOOL, ["clear", "service", KEYRING_SERVICE, "key", key], { stdio: "ignore" });
  return result.status === 0;
}

function promptVisible(question: string): string {
  process.stdout.write(question);
  const fd = openSync("/dev/tty", "r");
  try {
    const bytes: Buffer[] = [];
    const byte = Buffer.alloc(1);
    while (true) {
      const read = readSync(fd, byte, 0, 1, null);
      if (read === 0 || byte[0] === 0x0a) break;
      if (byte[0] === 0x0d) continue;
      bytes.push(Buffer.from(byte));
    }
    return Buffer.concat(bytes).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function runAuth(clear: boolean): void {
  const probe = spawnSync(SECRET_TOOL, [], { stdio: "ignore" });
  if (probe.error && (probe.error as NodeJS.ErrnoException).code === "ENOENT") {
    throw new UserError("secret-tool was not found.", SECRET_TOOL_HINT);
  }

  if (clear) {
    const removedToken = keyringClear("api-token");
    const removedAccount = keyringClear("account-id");
    console.log(
      removedToken || removedAccount
        ? "Removed cf-pc credentials from the keyring."
        : "No cf-pc credentials found in the keyring.",
    );
    return;
  }

  if (process.stdin.isTTY) {
    const accountId = promptVisible("Cloudflare account ID: ").trim();
    if (!accountId) throw new UserError("Account ID cannot be empty.");
    if (!keyringStore("account-id", accountId)) throw new UserError("Could not store the account ID in the keyring.");
    process.stdout.write("Cloudflare API token (input hidden): ");
    const result = spawnSync(
      SECRET_TOOL,
      ["store", `--label=${KEYRING_LABELS["api-token"]}`, "service", KEYRING_SERVICE, "key", "api-token"],
      { stdio: "inherit" },
    );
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

function reportError(err: unknown): void {
  const error = err instanceof Error ? err : new Error(String(err));
  const hint = err instanceof UserError || err instanceof ApiError ? err.hint : undefined;
  console.error(red(`✘ ${error.message}`));
  if (hint) console.error(`  ${hint}`);
  if (process.env.CF_PC_DEBUG === "1") console.error(error.stack);
}

type Spinner = { update(text: string): void; stop(finalText?: string): void };

function spinner(initialText: string): Spinner {
  if (!IS_TTY) {
    console.log(initialText);
    return {
      update: () => {},
      stop: (final) => {
        if (final !== undefined) console.log(final);
      },
    };
  }
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  let text = initialText;
  const draw = () => process.stdout.write(`\r\x1b[2K${cyan(frames[i++ % frames.length])} ${text}`);
  draw();
  const timer = setInterval(draw, 80);
  timer.unref();
  return {
    update(next) {
      text = next;
    },
    stop(final) {
      clearInterval(timer);
      process.stdout.write(`\r\x1b[2K${final ?? text}\n`);
    },
  };
}

function parseCli() {
  try {
    const parsed = parseArgs({
      allowPositionals: true,
      options: {
        project: { type: "string", short: "p" },
        keep: { type: "string", short: "k", default: "5" },
        jobs: { type: "string", short: "j", default: String(DEFAULT_JOBS) },
        "dry-run": { type: "boolean", default: false },
        "keep-production": { type: "boolean", default: false },
        clear: { type: "boolean", default: false },
        version: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    return { ...parsed.values, positionals: parsed.positionals };
  } catch (err) {
    console.error(`Invalid arguments: ${(err as Error).message}`);
    console.error(USAGE);
    process.exit(1);
  }
}

const args = parseCli();

if (args.help) {
  console.log(USAGE);
  console.log("  -p, --project <name>   Pages project name (required)");
  console.log("  -k, --keep <count>     deployments to keep (default 5)");
  console.log("  -j, --jobs <count>     concurrent deletions (default 5)");
  console.log("      --dry-run          list what would be deleted");
  console.log("      --keep-production  never delete production deployments");
  console.log("      --version          print the version");
  console.log("  -h, --help             show this help");
  console.log("      cf-pc auth         store Cloudflare credentials in the keyring");
  console.log("      cf-pc auth --clear remove stored credentials");
  console.log("");
  console.log("Examples:");
  console.log("  cf-pc auth");
  console.log("  cf-pc -p my-project --dry-run");
  console.log("  cf-pc -p my-project -k 10");
  console.log("  cf-pc -p my-project -k 5 --keep-production");
  console.log("");
  console.log("Environment:");
  console.log("  CF_API_TOKEN       Cloudflare API token with Pages:Edit");
  console.log("  CF_ACCOUNT_ID      Cloudflare account ID");
  console.log("  NO_COLOR           disable color when set");
  console.log("  FORCE_COLOR        force color when set to a value other than 0");
  console.log("  CF_PC_API_BASE     override the API origin (advanced)");
  console.log("  CF_PC_NO_KEYRING=1 disable keyring credential lookup");
  console.log("  CF_PC_SECRET_TOOL  path to the secret-tool executable (advanced)");
  console.log("  CF_PC_DEBUG=1      print stack traces and retry notices");
  process.exit(0);
}

if (args.version) {
  console.log(pkg.version);
  process.exit(0);
}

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

const PROJECT = (args.project ?? "").trim();
if (!PROJECT) {
  console.error("Missing required option: -p, --project <name>");
  console.error(USAGE);
  process.exit(1);
}

const keepArg = args.keep ?? "5";
if (!/^\d+$/.test(keepArg)) {
  console.error("Keep must be a non-negative integer.");
  process.exit(1);
}
const KEEP = Number(keepArg);

const JOBS = Number(args.jobs ?? DEFAULT_JOBS);
const DRY_RUN = args["dry-run"] ?? false;
const KEEP_PRODUCTION = args["keep-production"] ?? false;

if (!Number.isInteger(JOBS) || JOBS < 1) {
  console.error("Jobs must be a positive integer.");
  process.exit(1);
}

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

const API_BASE = (process.env.CF_PC_API_BASE ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
const PROJECT_URL = `${API_BASE}/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(PROJECT)}`;
const DEPLOYMENTS_URL = `${PROJECT_URL}/deployments`;

const baseHeaders = {
  Authorization: `Bearer ${token}`,
  Accept: "application/json",
  "User-Agent": `cf-pc/${pkg.version}`,
};

function cleanText(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function apiErrorDetail(body: string): string {
  try {
    const data = JSON.parse(body) as { errors?: { message?: string }[] } | null;
    if (data === null || typeof data !== "object") return "";
    return (data.errors ?? [])
      .map((error) => (typeof error?.message === "string" ? error.message : ""))
      .filter(Boolean)
      .join("; ");
  } catch {
    return "";
  }
}

function describeHttpError(status: number, statusText: string, body: string): { message: string; hint?: string } {
  const detail = cleanText(apiErrorDetail(body) || statusText);
  const suffix = detail && detail.toLowerCase() !== statusText.toLowerCase() ? `: ${detail}` : "";
  let message: string;
  let hint: string | undefined;
  if (status === 401) {
    message = `Unauthorized (401)${suffix || ": the API token is invalid or expired"}`;
    hint = "Check CF_API_TOKEN, then create a token with Pages:Edit permission.";
  } else if (status === 403) {
    message = `Forbidden (403)${suffix || ": access denied"}`;
    hint = "Check that CF_API_TOKEN has Pages:Edit permission for this account.";
  } else if (status === 404) {
    message = `Not found (404)${suffix}`;
  } else if (status === 429) {
    message = `Rate limited (429)${suffix || ": too many requests"}`;
    hint = "Wait a moment, then retry.";
  } else if (status >= 500) {
    message = `Cloudflare error (${status})${suffix || ": server error"}`;
    hint = "Retry in a moment; if it persists, check Cloudflare status.";
  } else {
    message = `Request failed (${status})${suffix}`;
  }
  return { message: cleanText(message), hint: hint ? cleanText(hint) : undefined };
}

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

async function apiRequest<T>(url: string, init: RequestInit = {}): Promise<T> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        ...init,
        headers: { ...baseHeaders, ...init.headers },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      text = await response.text();
    } catch {
      if (attempt < MAX_ATTEMPTS) {
        if (process.env.CF_PC_DEBUG === "1") console.error(dim("Retrying after a network error..."));
        await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
        continue;
      }
      throw new ApiError("Could not reach the Cloudflare API.", "Check your network or proxy, then retry.");
    }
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

async function getProject(): Promise<Project> {
  let data: Project;
  try {
    data = await apiRequest<Project>(PROJECT_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const apiHint = error instanceof ApiError && error.hint ? `${error.hint} ` : "";
    throw new UserError(
      `Could not read project metadata: ${message}`,
      `${apiHint}The live production deployment cannot be determined, so nothing was deleted.`,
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

async function listAll(onProgress?: (count: number) => void): Promise<Deployment[]> {
  const seen = new Map<string, Deployment>();
  let page = 1;
  while (true) {
    const result = await apiRequest<Deployment[]>(`${DEPLOYMENTS_URL}?page=${page}&per_page=25`);
    if (!Array.isArray(result)) {
      throw new UserError("Cloudflare returned an unexpected response: the deployment list is not an array.");
    }
    let added = 0;
    for (const deployment of result) {
      // getOrInsert returns the passed deployment only when it was newly inserted.
      if (
        deployment &&
        typeof deployment.id === "string" &&
        seen.getOrInsert(deployment.id, deployment) === deployment
      ) {
        added++;
      }
    }
    onProgress?.(seen.size);
    if (result.length > 0 && added === 0) {
      throw new UserError("Pagination did not advance: Cloudflare returned the same deployments again.");
    }
    if (result.length < 25) break;
    page++;
  }
  return [...seen.values()];
}

type DeleteOutcome = { status: "deleted" } | { status: "already-gone" } | { status: "failed"; error: string };

async function deleteDeployment(id: string): Promise<DeleteOutcome> {
  try {
    await apiRequest<unknown>(`${DEPLOYMENTS_URL}/${encodeURIComponent(id)}?force=true`, { method: "DELETE" });
    return { status: "deleted" };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return { status: "already-gone" };
    const message = error instanceof Error ? error.message : String(error);
    return { status: "failed", error: message };
  }
}

async function deleteAll(
  deployments: Deployment[],
): Promise<{ deleted: number; alreadyGone: number; failures: { id: string; error: string }[] }> {
  const total = deployments.length;
  const failures: { id: string; error: string }[] = [];
  let index = 0;
  let deleted = 0;
  let alreadyGone = 0;
  const progress = spinner(`Deleting ${total} ${plural(total, "deployment")}…`);

  async function worker() {
    while (index < total) {
      const d = deployments[index++];
      let outcome: DeleteOutcome;
      try {
        outcome = await deleteDeployment(d.id);
      } catch (error) {
        outcome = { status: "failed", error: error instanceof Error ? error.message : String(error) };
      }
      if (outcome.status === "deleted") deleted++;
      else if (outcome.status === "already-gone") alreadyGone++;
      else failures.push({ id: d.id, error: outcome.error });
      progress.update(`Deleting ${deleted + alreadyGone + failures.length}/${total}`);
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(JOBS, total) }, worker));
  } finally {
    progress.stop();
  }
  return { deleted, alreadyGone, failures };
}

async function main() {
  const started = performance.now();

  const mode = DRY_RUN ? yellow("dry run") : green("live");
  const keepProduction = KEEP_PRODUCTION ? "  ·  keep production" : "";
  console.log(
    bold(`cf-pc ${pkg.version}`) +
      dim(`  ·  project ${PROJECT}  ·  keep last ${KEEP}  ·  jobs ${JOBS}  ·  ${mode}${keepProduction}`),
  );

  const fetching = spinner("Fetching deployments…");
  let project: Project;
  let deployments: Deployment[];
  try {
    [project, deployments] = await Promise.all([
      getProject(),
      listAll((n) => fetching.update(`Fetching deployments… ${n} found`)),
    ]);
  } finally {
    fetching.stop();
  }
  const counts = countByEnvironment(deployments);
  console.log(
    `Found ${deployments.length} ${plural(deployments.length, "deployment")} (${counts.preview} preview, ${counts.production} production)`,
  );

  // API returns newest first; sort explicitly to be safe.
  deployments.sort((a, b) => new Date(b.created_on).getTime() - new Date(a.created_on).getTime());

  const keepIds = new Set(deployments.slice(0, KEEP).map((d) => d.id));
  // Never delete the deployment actually serving production, even when a
  // rollback has made it older than the newest production deployment.
  const live = selectLiveProduction(project, deployments);
  if (live.reason !== "none") keepIds.add(live.deployment.id);
  if (KEEP_PRODUCTION) {
    for (const d of deployments) {
      if (d.environment === "production") keepIds.add(d.id);
    }
  }

  if (live.reason !== "none") {
    const id = live.deployment.short_id ?? live.deployment.id.slice(0, 8);
    console.log(`Live production: ${id} (kept — ${liveProductionSource(live.reason)})`);
  } else {
    console.log(yellow("No live production deployment found; nothing is protected."));
  }
  if (KEEP_PRODUCTION) console.log("All production deployments are kept.");

  const now = Date.now();
  const toDelete = deployments.filter((d) => !keepIds.has(d.id));

  console.log(
    `Keeping ${bold(String(deployments.length - toDelete.length))}, deleting ${bold(String(toDelete.length))}`,
  );

  if (toDelete.length === 0) {
    console.log(green(`✔ Nothing to delete (${deployments.length} kept).`));
    return;
  }

  if (DRY_RUN) {
    console.log(dim(tableHeader()));
    for (const d of deployments) {
      const action = keepIds.has(d.id) ? "keep" : "delete";
      console.log(formatRow(d, action, now));
    }
    console.log(`Dry run: ${toDelete.length} would be deleted, ${deployments.length - toDelete.length} kept.`);
    console.log(dim("Run without --dry-run to delete."));
    return;
  }

  const { deleted, alreadyGone, failures } = await deleteAll(toDelete);

  if (failures.length) {
    console.error(red(`✘ ${failures.length} failed:`));
    for (const f of failures) console.error("  " + red(`${pad(f.id.slice(0, 8), 8)}  ${f.error}`));
  }

  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  const parts = [`${deleted} deleted`];
  if (alreadyGone) parts.push(`${alreadyGone} already gone`);
  if (failures.length) parts.push(`${failures.length} failed`);
  const icon = failures.length === 0 ? green("✔") : deleted + alreadyGone === 0 ? red("✘") : yellow("!");
  console.log(`${icon} ${parts.join(", ")} in ${dim(`${seconds}s`)}`);
  if (failures.length) process.exitCode = 1;
}

main().catch((err: unknown) => {
  reportError(err);
  process.exitCode = 1;
});
