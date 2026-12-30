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

The published `cf-pc` command is plain JavaScript and requires Node 26 or newer. CI and local version files also track the latest Node 26.x (`.node-version` contains just `26`), and Node is the runtime for the TypeScript source and tests, which run on the built-in `node --test` runner. Bun 1.5.0 (see `.bun-version`) is only needed to build from source, type-check, lint, and format.

## Credentials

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
- `CF_PC_NO_KEYRING=1` disables keyring credential lookup.
- `CF_PC_SECRET_TOOL` overrides the `secret-tool` executable path.
- `CF_PC_DEBUG=1` prints stack traces and retry notices.

## Behavior notes

- The newest N deployments are kept, plus the live production deployment, which is never deleted even if it falls outside the newest N.
- Deletion uses `force=true`, so it also removes preview deployments with active aliases (e.g. branch URLs pointing at them).
- The script paginates through all deployments before deciding what to delete, so it works regardless of how many exist.

## Troubleshooting

- `Missing Cloudflare credentials.` - run `cf-pc auth`, or set both `CF_API_TOKEN` and `CF_ACCOUNT_ID`.
- `secret-tool was not found.` - install `libsecret-tools` (Debian/Arch) or `libsecret` (Fedora), or use the environment variables instead.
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

The workflow verifies the tag matches `package.json`, then runs the format check, lint, typecheck, tests, dist build, and publish.
