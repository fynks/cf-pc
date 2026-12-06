# Changelog

All notable changes to `cf-pc` are documented in this file.

## [0.2.2] - 2026-12-06

### Added

- `cf-pc auth` stores the Cloudflare API token and account ID in the desktop keyring through `secret-tool`; `cf-pc auth --clear` removes them.
- Keyring credentials are used when `CF_API_TOKEN` / `CF_ACCOUNT_ID` are unset. Environment variables still take precedence.
- `CF_PC_NO_KEYRING=1` disables keyring lookup and `CF_PC_SECRET_TOOL` overrides the `secret-tool` path.

### Changed

- The README Credentials section recommends `cf-pc auth` instead of `set -x`, so tokens no longer land in fish history.

## [0.2.1] - 2026-11-28

### Changed

- Added npm, CI, and license badges, a quickstart, and clearer positioning to the README.
- Expanded npm keywords and filled in the GitHub repository description, homepage, and topics.
- Documentation and metadata only; no CLI behavior changes.

## [0.2.0] - 2026-11-28

### Added

- `--keep-production` protects every production deployment from deletion.
- `CF_PC_API_BASE` overrides the API origin, used by the test harness and useful with a proxy.
- `CF_PC_DEBUG=1` prints stack traces and retry notices.
- Safety, Output, and Advanced sections in `README.md`, plus a GitHub Actions CI workflow.
- A mock HTTP server and integration tests that drive the real CLI and assert its output and exit codes.

### Changed

- `--help` now lists examples and environment variables.
- `prepack` runs both the test suite and the dist smoke tests before packing.
- The dry-run table is aligned, the banner uses the `cf-pc` name, and singular/plural output is correct.
- Spinner animation is shown only on a TTY; piped output is plain text with no carriage returns or ANSI escapes.
- Version is now 0.2.0. Node 26+ remains required.
- Tests run with `bun test` and the source is type-checked with `bun check`.

### Fixed

- The live production deployment is read from the project's `canonical_deployment`, so a rollback is respected. Output states whether it came from canonical metadata or a fallback.
- A project metadata read failure aborts before any DELETE request.
- A 404 on delete counts as "already gone" instead of failing the run.
- One failed or network-reset delete no longer aborts the remaining deletes; failures are reported and set exit code 1.
- Requests have a 30-second timeout, retry transient failures with `Retry-After` support, and print one-line friendly errors instead of stack traces for HTML or malformed responses.
- Paginated listings deduplicate deployment IDs and stop if the API ignores `page`.
- Invalid dates no longer produce `NaN` ages, and summary icons reflect the outcome (success, partial, or total failure).
