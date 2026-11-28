# cf-pc

[![npm version](https://img.shields.io/npm/v/cf-pc.svg)](https://www.npmjs.com/package/cf-pc)
[![CI](https://github.com/fynks/cf-pc/actions/workflows/ci.yml/badge.svg)](https://github.com/fynks/cf-pc/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/cf-pc.svg)](LICENSE)

Prune old Cloudflare Pages deployments without deleting the one serving production. Keeps the newest N deployments, respects rollbacks by reading `canonical_deployment`, and makes `--dry-run` the safe first step.

## Quickstart

```bash
npm i -g cf-pc
export CF_API_TOKEN=...   # Cloudflare token with Pages:Edit
export CF_ACCOUNT_ID=...  # your Cloudflare account ID

cf-pc -p my-project --dry-run
cf-pc -p my-project -k 5 --keep-production
```

## Install

```bash
npm i -g cf-pc
```

or, with Bun:

```bash
bun add -g cf-pc
```

The published `cf-pc` command is plain JavaScript and requires Node 26 or newer. Node 26 is also the runtime for the TypeScript source and the tests. Bun is only needed to build from source.

## Credentials

`cf-pc` needs two environment variables:

- `CF_API_TOKEN` - a Cloudflare API token with **Pages: Edit** permission. Get it from the Cloudflare dashboard → My Profile → API Tokens → Create Token.
- `CF_ACCOUNT_ID` - your Cloudflare Account ID. Get it from the Cloudflare dashboard → right sidebar on any domain/account page.

Set them in fish:

```fish
set -x CF_API_TOKEN your_token_here
set -x CF_ACCOUNT_ID your_account_id_here
```

To persist across sessions, add these to `~/.config/fish/config.fish`.

## Usage

```bash
# Preview what would be deleted
cf-pc -p awesome-android-root --dry-run

# Delete, keeping the 10 newest, with 5 parallel jobs
cf-pc -p awesome-android-root -k 10 -j 5

# Keep every production deployment, delete only old previews
cf-pc -p awesome-android-root -k 5 --keep-production

# Print the installed version
cf-pc --version

# Show help
cf-pc --help
```

The project name is always required.

## Flags

| Flag | Description |
|------|-------------|
| `-p, --project <name>` | Pages project name (required) |
| `-k, --keep <count>` | deployments to keep (default `5`; `0` deletes all but the live production deployment) |
| `-j, --jobs <count>` | concurrent deletions (default `5`) |
| `--dry-run` | list what would be deleted without deleting |
| `--keep-production` | never delete production deployments |
| `--version` | print the version |
| `-h, --help` | show help |

`--keep` still counts all deployments, including production ones. `--keep-production` protects every production deployment in addition to the newest N.

## Safety

- The live production deployment is always kept. It is read from the project's `canonical_deployment`, so a rollback is respected.
- Run `--dry-run` first.
- Old production deployments are still deleted unless `--keep-production` is passed.
- A 404 on delete means the deployment is already gone and is not a failure.
- A project metadata read failure aborts before deleting anything.

## Output

- TTY output has colors and a spinner.
- Piped output is plain and has no carriage returns.
- `NO_COLOR` disables color; `FORCE_COLOR=1` forces color.
- Exit codes: 0 success or nothing to delete, 1 usage, API, or partial failure.

## Advanced

- `CF_PC_API_BASE` overrides the API origin for tests or a proxy.
- `CF_PC_DEBUG=1` prints stack traces and retry notices.

## Behavior notes

- The newest N deployments are kept, plus the live production deployment, which is never deleted even if it falls outside the newest N.
- Deletion uses `force=true`, so it also removes preview deployments with active aliases (e.g. branch URLs pointing at them).
- The script paginates through all deployments before deciding what to delete, so it works regardless of how many exist.

## Troubleshooting

- `Missing CF_API_TOKEN or CF_ACCOUNT_ID env vars.` - set both variables in the current shell session.
- `Unauthorized (401)` - the token is invalid or expired. Check `CF_API_TOKEN`, then create a token with Pages:Edit permission.
- `Forbidden (403)` - the token lacks Pages:Edit permission or the Account ID is wrong.
- `Not found (404)` on list - check that `-p` matches the project name in the Cloudflare dashboard exactly. On delete, a 404 is reported as already gone and does not fail the run.
- `Rate limited (429)` - the tool retries up to three times with backoff and honors `Retry-After`. If it persists, wait and retry.
- `Could not reach the Cloudflare API.` - check your network or proxy, then retry. The tool retries transient network errors before reporting this.
- `Could not read project metadata: ...` - the live production deployment could not be determined, so nothing was deleted. Check credentials and the project name.

## Publishing (maintainer)

Pushing a `v*` tag runs `.github/workflows/publish.yml`, which publishes to npm with GitHub Actions OIDC trusted publishing. No npm token or local 2FA is needed.

For a release: bump `version` in `package.json`, add the matching changelog entry, commit, then tag and push:

```bash
npm pack --dry-run                 # confirm the tarball contents
git tag -a v0.2.1 -m "cf-pc 0.2.1"
git push origin v0.2.1
```

The workflow verifies the tag matches `package.json`, then runs the typecheck, tests, dist build, and publish.
