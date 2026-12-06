# cf-pc: keyring-backed credentials

Date: 2026-12-06
Status: implemented

## Intent

Typing `set -x CF_API_TOKEN ...` in fish writes the token to shell history, and
exporting it exposes it in the process environment. Store both Cloudflare
credentials once in the desktop keyring and let `cf-pc` read them on later runs.

Single Cloudflare account, KDE Plasma on Linux. KDE Wallet exposes the
freedesktop Secret Service API (`org.freedesktop.secrets`) since KDE Frameworks
5.97, so `libsecret`'s `secret-tool` works with it.

## Goals

- `cf-pc auth` stores the API token and account ID in the keyring once.
- Normal runs read the keyring when the env vars are absent.
- Existing env-var usage keeps working unchanged, including CI.
- The token never appears in shell history, argv, logs, or terminal echo.

## Non-goals

- Multiple Cloudflare accounts or per-project credentials.
- macOS Keychain or Windows Credential Manager support.
- Validating the token against the API before storing it.
- Encrypted dotfiles, `pass`, `age`, or interactive prompts on every run.

## Approaches considered

1. **Shell out to `secret-tool` (chosen).** Zero npm dependencies, dist stays a
   single plain-JS file, and KWallet is supported through the standard Secret
   Service API. Cost: `secret-tool` must be installed (`libsecret-tools`).
2. **Native keyring module** (`@napi-rs/keyring`, `keytar`). No external binary,
   but adds a native dependency and platform builds to a dependency-free
   package. Rejected as disproportionate.
3. **Direct D-Bus Secret Service client.** No external binary, but adds a
   dependency and a partial protocol implementation. Rejected as more fragile
   than shelling out.

## Design

### Command

- `cf-pc auth` — interactive setup.
- `cf-pc auth --clear` — remove both stored items.
- With a TTY on stdin, `auth` prompts for the account ID and token. Without a
  TTY, it reads the account ID and token as two lines from stdin, so setup can
  be scripted and tested without secrets in argv.
- Any other subcommand or extra positional is a usage error.
- `--help` documents `auth`.

### Storage

Two Secret Service items, so either value can be resolved independently:

| label                          | attributes                          |
| ------------------------------ | ----------------------------------- |
| `cf-pc Cloudflare API token`   | `service=cf-pc key=api-token`       |
| `cf-pc Cloudflare account ID`  | `service=cf-pc key=account-id`      |

`auth` prompts for the account ID (visible; it is not a secret), then runs
`secret-tool store` for the token with the terminal inherited so `secret-tool`
performs the hidden prompt. The account ID is written to `secret-tool store`
through stdin. Neither value is ever passed in argv.

### Resolution order

For each of token and account ID independently:

1. Non-empty env var (`CF_API_TOKEN`, with optional `Bearer ` stripped;
   `CF_ACCOUNT_ID`).
2. Keyring lookup via `secret-tool lookup service cf-pc key <key>`.
3. Missing → exit 1: `Missing Cloudflare credentials. Set CF_API_TOKEN and
   CF_ACCOUNT_ID, or run \`cf-pc auth\` to store them in your keyring.`

`CF_PC_NO_KEYRING=1` disables the keyring step. Tests and debugging use it; it
also lets the missing-credentials tests stay deterministic on machines with a
real keyring. `CF_PC_SECRET_TOOL` overrides the `secret-tool` executable path;
tests point it at a fake binary.

`secret-tool` is only invoked when the keyring step is reached. If the binary is
missing, exit 1 with an install hint (`libsecret-tools` / `libsecret`) and the
env-var alternative rather than a stack trace.

### Help and docs

- `--help` gains the `auth` subcommand and `CF_PC_NO_KEYRING`.
- README Credentials section recommends `cf-pc auth`; removes the `set -x`
  example; keeps env vars for CI and shows `read -sx` as the ephemeral shell
  alternative.
- CHANGELOG entry under an unreleased version.

### Tests

- A fake `secret-tool` executable on `PATH` (shell or Node script backed by a
  temp file) records stores, serves lookups, and handles clears.
- Cover: keyring fallback; env vars override keyring; mixed env/keyring; `auth`
  stores both values; `auth --clear` removes them; missing `secret-tool` error;
  `auth` without a TTY fails; existing suites run with `CF_PC_NO_KEYRING=1`.
- `bun test`, `bun run check`, and the dist smoke test still pass.

## Decisions made

- Command name `auth`; option 1 (`secret-tool`).
- Env vars take precedence over the keyring.
- Account ID is stored alongside the token even though it is not secret.
- No token validation before storing; a bad token still surfaces as a normal 401.
- New opt-out `CF_PC_NO_KEYRING=1` for tests and troubleshooting.
- `CF_PC_SECRET_TOOL` overrides the `secret-tool` binary, used by tests.
- Piped `auth` input (two lines: account ID, then token) is supported in
  addition to the interactive prompt.

## Risks

- `secret-tool` may be absent or KWallet may be locked; both produce actionable
  errors, and env vars still work.
- KWallet's Secret Service support depends on a recent KDE Frameworks; older
  systems fall back to env vars.
