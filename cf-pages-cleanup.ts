#!/usr/bin/env node
// Deletes all Cloudflare Pages deployments for a project except the N most recent.
// Requires: CF_API_TOKEN, CF_ACCOUNT_ID env vars.

import { parseArgs } from "node:util";
import pkg from "./package.json" with { type: "json" };

const DEFAULT_JOBS = 5;
const USAGE = "Usage: cf-pc -p <project> [-k keep] [-j jobs] [-h] [--dry-run] [--version]";

const COLORS = process.stdout.isTTY === true && !process.env.NO_COLOR;

function wrap(code: number, text: string): string {
  return COLORS ? `\x1b[${code}m${text}\x1b[0m` : text;
}

const bold = (t: string) => wrap(1, t);
const dim = (t: string) => wrap(2, t);
const red = (t: string) => wrap(31, t);
const green = (t: string) => wrap(32, t);
const yellow = (t: string) => wrap(33, t);
const cyan = (t: string) => wrap(36, t);

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function humanAge(iso: string, now: number): string {
  const minutes = Math.floor((now - new Date(iso).getTime()) / 60_000);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 43200) return `${Math.floor(minutes / 1440)}d`;
  return `${Math.floor(minutes / 43200)}mo`;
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

type LiveProduction = {
  deployment?: Deployment;
  reason: "canonical" | "newest-successful" | "newest-production" | "none";
};

type ApiResponse<T> = {
  success: boolean;
  result: T;
  errors?: { message?: string }[];
};

const TABLE_HEADER = pad("ID", 8) + "  " + pad("DATE", 10) + "  " + pad("AGE", 4) + "  " + pad("ENV", 11) + "URL";
const TAG_WIDTH = 7;

function formatDeployment(d: Deployment, now: number): string {
  return (
    pad(d.id.slice(0, 8), 8) +
    "  " +
    pad(d.created_on.slice(0, 10), 10) +
    "  " +
    pad(humanAge(d.created_on, now), 4) +
    "  " +
    pad(d.environment, 11) +
    d.url
  );
}

function apiError(errors: ApiResponse<unknown>["errors"]): string {
  return errors?.map((e) => e.message).filter(Boolean).join("; ") || "unknown error";
}

class UserError extends Error {
  hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    this.name = "UserError";
    this.hint = hint;
  }
}

type Spinner = { update(text: string): void; stop(finalText?: string): void };

function spinner(initialText: string): Spinner {
  if (!COLORS) {
    console.log(initialText);
    return { update: () => {}, stop: (final) => final && console.log(final) };
  }
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  let text = initialText;
  const draw = () => process.stdout.write(`\r\x1b[2K${cyan(frames[i++ % frames.length])} ${text}`);
  draw();
  const timer = setInterval(draw, 80);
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
    return parseArgs({
      options: {
        project: { type: "string", short: "p" },
        keep: { type: "string", short: "k", default: "5" },
        jobs: { type: "string", short: "j", default: String(DEFAULT_JOBS) },
        "dry-run": { type: "boolean", default: false },
        version: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }).values;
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
  console.log("      --version          print the version");
  console.log("  -h, --help             show this help");
  process.exit(0);
}

if (args.version) {
  console.log(pkg.version);
  process.exit(0);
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

if (!Number.isInteger(JOBS) || JOBS < 1) {
  console.error("Jobs must be a positive integer.");
  process.exit(1);
}

const token = process.env.CF_API_TOKEN;
const accountId = process.env.CF_ACCOUNT_ID;

if (!token || !accountId) {
  console.error("Missing CF_API_TOKEN or CF_ACCOUNT_ID env vars.");
  process.exit(1);
}

const API_BASE = (process.env.CF_PC_API_BASE ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
const PROJECT_URL = `${API_BASE}/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(PROJECT)}`;
const DEPLOYMENTS_URL = `${PROJECT_URL}/deployments`;

const headers = {
  Authorization: `Bearer ${token}`,
};

function formatHttpError(res: Awaited<ReturnType<typeof fetch>>, text: string): string {
  let detail = res.statusText;
  try {
    const data = JSON.parse(text) as ApiResponse<unknown>;
    const msg = apiError(data.errors);
    if (msg !== "unknown error") detail = msg;
  } catch {
    // keep status text
  }
  if (detail.length > 100) detail = detail.slice(0, 97) + "...";
  return `${res.status} ${detail}`;
}

// Temporary wrapper; Task 4 replaces it with retries, timeouts, and ApiError.
async function apiRequest<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers });
  const text = await res.text();
  if (!res.ok) throw new UserError(formatHttpError(res, text));
  let data: ApiResponse<T>;
  try {
    data = JSON.parse(text) as ApiResponse<T>;
  } catch {
    throw new UserError("Cloudflare returned an unexpected response.");
  }
  if (data === null || typeof data !== "object") {
    throw new UserError("Cloudflare returned an unexpected response.");
  }
  return data.result;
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

async function listAll(onProgress?: (count: number) => void): Promise<Deployment[]> {
  const all: Deployment[] = [];
  let page = 1;
  while (true) {
    const res = await fetch(`${DEPLOYMENTS_URL}?page=${page}&per_page=25`, { headers });
    const data: ApiResponse<Deployment[]> = await res.json();
    if (res.status === 401) {
      throw new Error("Unauthorized (401): the API token is invalid or expired. Create a new token with Pages:Edit permission.");
    }
    if (!res.ok || !data.success) {
      throw new Error(`List failed: ${res.status} ${apiError(data.errors)}`);
    }
    all.push(...data.result);
    onProgress?.(all.length);
    if (data.result.length < 25) break;
    page++;
  }
  return all;
}

type DeleteOutcome =
  | { status: "deleted" }
  | { status: "already-gone" }
  | { status: "failed"; error: string };

async function deleteDeployment(id: string): Promise<DeleteOutcome> {
  const res = await fetch(`${DEPLOYMENTS_URL}/${id}?force=true`, { method: "DELETE", headers });
  const text = await res.text();
  if (res.status === 404) return { status: "already-gone" };
  if (res.ok) return { status: "deleted" };
  return { status: "failed", error: formatHttpError(res, text) };
}

async function deleteAll(
  deployments: Deployment[],
): Promise<{ deleted: number; alreadyGone: number; failures: { id: string; error: string }[] }> {
  const total = deployments.length;
  const failures: { id: string; error: string }[] = [];
  let index = 0;
  let deleted = 0;
  let alreadyGone = 0;
  const progress = spinner(`Deleting ${deleted}/${total}`);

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

  await Promise.all(Array.from({ length: Math.min(JOBS, total) }, worker));
  progress.stop();
  return { deleted, alreadyGone, failures };
}

async function main() {
  const started = performance.now();

  const mode = DRY_RUN ? yellow("dry run") : green("live");
  console.log(
    bold("cf-pages-cleanup") +
      dim(`  ·  project ${PROJECT}  ·  keep last ${KEEP}  ·  jobs ${JOBS}  ·  ${mode}`)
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
  console.log(`Found ${bold(String(deployments.length))} deployments`);

  // API returns newest first; sort explicitly to be safe.
  deployments.sort(
    (a, b) => new Date(b.created_on).getTime() - new Date(a.created_on).getTime()
  );

  const keepIds = new Set(deployments.slice(0, KEEP).map((d) => d.id));
  // Never delete the deployment actually serving production, even when a
  // rollback has made it older than the newest production deployment.
  const live = selectLiveProduction(project, deployments);
  if (live.deployment) keepIds.add(live.deployment.id);

  if (live.deployment) {
    const id = live.deployment.short_id ?? live.deployment.id.slice(0, 8);
    console.log(`Live production: ${id} (kept)`);
    if (live.reason === "newest-production") {
      console.log(
        yellow("Warning: no successful production deployment was found; protecting the newest production deployment."),
      );
    }
  } else {
    console.log(yellow("No live production deployment found; nothing is protected."));
  }

  const now = Date.now();
  const toDelete = deployments.filter((d) => !keepIds.has(d.id));

  console.log(`Keeping ${bold(String(deployments.length - toDelete.length))}, deleting ${bold(String(toDelete.length))}`);

  if (toDelete.length === 0) {
    console.log(green("Nothing to delete: already within the keep limit."));
    return;
  }

  if (DRY_RUN) {
    console.log(dim(TABLE_HEADER));
    for (const d of deployments) {
      const row = formatDeployment(d, now);
      const tag = keepIds.has(d.id) ? dim(pad("keep", TAG_WIDTH)) : yellow(pad("delete", TAG_WIDTH));
      console.log(tag + (keepIds.has(d.id) ? dim(row) : row));
    }
    console.log(`Dry run: nothing deleted.`);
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
  console.log(`${green("✔")} ${parts.join(", ")} in ${dim(`${seconds}s`)}`);
  if (failures.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
