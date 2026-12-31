# Red Alert Bot — CI/CD Action

[![License](https://img.shields.io/badge/license-see%20LICENSE-blue)](./LICENSE)
[![Marketplace](https://img.shields.io/badge/GitHub%20Marketplace-Red%20Alert%20Bot-red)](https://github.com/marketplace)

AI-powered code review for pull requests (GitHub) and merge requests (GitLab). The action
collects the diff and a slice of related code context, submits an asynchronous analysis to
[Red Alert Bot](https://api.redalertbot.ai), and publishes idempotent inline findings.

- **Stateless client:** no persistence; the action runs entirely inside your CI/CD runner.
- **Idempotent reviews:** findings are fingerprinted, so re-runs do not duplicate comments. On
  GitHub, the summary and metrics live in the bot review body, which is updated in place on
  re-runs instead of creating a second issue comment.
- **Least privilege:** designed for the `pull_request` event with minimal token scopes.
- **Bring your own LLM (BYOK):** optionally route analysis to your own model endpoint.

## GitHub quick start

```yaml
name: Red Alert Bot review
on:
  pull_request:
    types: [opened, synchronize, reopened, review_requested]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    if: >
      github.event.action != 'review_requested' ||
      (vars.REDALERT_BOT_LOGIN != '' && github.event.requested_reviewer.login == vars.REDALERT_BOT_LOGIN)
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          # Required: the diff is computed between base and head, so full history must be present.
          fetch-depth: 0
      - uses: redalertbotai/action@v1
        with:
          saas-api-key: ${{ secrets.RED_ALERT_BOT_API_KEY }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
          bot-login: ${{ vars.REDALERT_BOT_LOGIN }}
```

The workflow guard avoids loops: `review_requested` runs only when the requested reviewer matches
`bot-login` (configure it in repository variables as `REDALERT_BOT_LOGIN`), and forces a fresh backend attempt (`POST /v1/analyses/pr?forceReanalyze=true`) even
for an already analyzed commit, sending `existingThreads[]` with `status`
(`RESOLVED`/`UNRESOLVED`), the latest `developerReply`, and the optional `startLine` whenever the
thread line is available and unambiguous (used to disambiguate threads with the same `ruleId` and
`filePath` and to reuse fingerprints stably; omitted for root comments carrying multiple findings
or when no reliable positive line is known) so the engine can re-evaluate resolved or contested
threads. The action also guards `pull_request_review_thread` payloads (only threads
written by the configured bot and carrying the hidden `<!-- rca-finding: ... -->` marker are
processed); GitHub Actions does not
expose that webhook as a native workflow trigger, so wire it through `repository_dispatch` or an
external webhook bridge if you need thread-resolved reruns.

When the polling result has zero open findings at or above `min-severity-to-block` and the bot has
an active `CHANGES_REQUESTED` review and the planned review decision is not `REQUEST_CHANGES`, the
action unlocks the PR (unless an unresolved thread still carries a developer reply, which requires
the thread to be resolved first): it submits an `APPROVE` review when
`auto-approve-when-clean` is `true`, otherwise it dismisses the previous bot review. The summary
records that findings were resolved or contested and the blocking review was removed. Set
`bot-login` when the app login must be matched explicitly.

When `auto-resolve` is enabled, an open thread is resolved only when its fingerprint is no longer
reported and no active finding still targets the same file and line (or the same file and rule).
If the provider's native thread resolution fails (or the thread id is unavailable in a
REST-fallback read), the action leaves the thread open and logs a safe warning instead of posting a
`Resolved in commit ...` reply.

## GitLab CI

The action ships a reusable GitLab CI template that runs the pinned `dist/index.js` bundle, so
consumers need neither Node dependencies nor a build step. Include it in your `.gitlab-ci.yml`:

```yaml
include:
  - remote: 'https://raw.githubusercontent.com/redalertbotai/action/v1/templates/gitlab-ci.yml'

redalert-review:
  extends: .redalert
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
```

Define these CI/CD variables in your project (mark them **Masked**):

| Variable | Required | Maps to | Description |
| --- | --- | --- | --- |
| `REDALERT_API_KEY` | yes | `saas-api-key` | Red Alert Bot SaaS API key. |
| `GITLAB_TOKEN` | no | `gitlab-token` | Project or Group Access Token. Falls back to `CI_JOB_TOKEN` when unset. |
| `REDALERT_FAIL_ON` | no | `fail-on` | Defaults to `high`. |
| `REDALERT_LANGUAGE` | no | `language` | Defaults to `auto`; accepts BCP-47 tags such as `pt-BR`. |
| `REDALERT_LLM_BASE_URL` / `REDALERT_LLM_API_KEY` / `REDALERT_LLM_MODEL` | no | BYOK | All three are required together. |

The template references tokens only inside its `variables:` block, so they are not echoed in
job logs. Using `CI_JOB_TOKEN` requires `gitlab-auth: job-token` (GitLab 16.0+); the default
`private-token` mode expects a Project or Group Access Token. The template sets `GIT_DEPTH: "0"`
so the merge request base commit is available.

## Review format

Inline comments and out-of-diff (file-level) findings use a stable shape. When the analysis returns
an `impact` for a finding, it is rendered as an `Impact: ...` line in the inline comment after the
description and before the recommendation, and as a bullet in the out-of-diff section of the review
body and summary. When `impact` is absent or empty, no `Impact:` line is added and the comment is
unchanged. Finding text fields (title, description, recommendation and impact) are sanitized: control
characters are stripped, backticks are neutralized, hidden HTML comment markers are removed, and
long values are truncated to 1,000 characters.

When the polling response includes an `analysisCoverage` block, the Pull Request comment gains a
concise `### Analysis coverage` section focused on developer-facing information:

- `Stacks:` friendly stack labels derived from `stackIds` (for example `Go`, `Java (Spring)`).
- `Security vectors evaluated:` readable labels for the detected `surfaceCategories` (for example
  `Secrets & Logging`, `Outbound HTTP / SSRF`, `Command Execution`).
- `Dependencies:` objective SCA notes: `No dependency manifests modified in this PR` when SCA was
  skipped or no manifests changed; `Dependency advisory check temporarily unavailable` when SCA is
  degraded; `Dependency advisory check is disabled` when disabled; and, when SCA ran and some
  ecosystems are not covered, one note per uncovered ecosystem. For example:
  `Dependency manifest detected (go); automated SCA advisory lookup is not yet available for this
  ecosystem`. Fully covered PRs show no dependency note.

Internal engine and parser telemetry (`queries`, `chunks`, `checklists`, `enabled`/`degraded` flags,
diagnostics counters, covered/observed ecosystem lists and generic coverage warnings) is not
published in the PR comment. Paths, symbols, code content, advisory names and secrets are never
included. The full `analysisCoverage` block and publication metrics are written to the Actions
debug log (`analysis coverage: ...`, `publication metrics: ...`, shown only when step debug logging
is enabled) for technical diagnosis, and the job summary keeps the detailed coverage
diagnostics. The PR comment section is omitted when there is nothing actionable to show.

## Degraded publication (thread read unavailable)

Before publishing, the action reads the existing review threads so it can deduplicate comments and
resolve or unlock based on the real thread state. If that read fails, the action retries once, but
only for transient failures (no HTTP status, `408`, `429` or `5xx`); authentication/permission
(`401`/`403`) and not-found (`404`) failures are never retried.

When the thread state remains unavailable, the action runs in **degraded mode**:

- it does **not** post inline comments and does **not** resolve threads, dismiss reviews or approve;
- it still updates the summary through the idempotent `<!-- rca-summary -->` path (the review body on
  GitHub when a bot review already exists, otherwise the job step summary; the GitLab note on
  GitLab), with the warning
  `[THREAD_READ_UNAVAILABLE] Existing review threads could not be read; inline comments and thread
  resolution were skipped.`;
- the Pull Request comment shows `Threads read | unavailable` (the internal `Publication degraded`
  flag stays in the job summary and Actions logs);
- the exit code and `fail-on` behavior are unchanged and still derive from the analysis findings.

A successful read, including an empty list, keeps the normal flow.

## Terminal analysis errors

When the polling result is `FAILED`, a known, allowlisted `errorCode` is mapped to a fixed,
actionable message (the raw API `message` and response body are never echoed or logged):

| `errorCode` | Action error | What to do |
| --- | --- | --- |
| `MCP_RESPONSE_TRUNCATED` | `ANALYSIS_RESPONSE_TRUNCATED` | The analysis response was truncated. Reduce the diff/context scope and try again. |
| `MCP_TIMEOUT`, `JOB_TIMEOUT` | `ANALYSIS_FAILED` | The analysis timed out. Reduce the diff/context scope and try again. |
| `MCP_UNAVAILABLE`, `MCP_INVALID_RESPONSE`, `MCP_REJECTED` | `ANALYSIS_FAILED` | The analysis service was unavailable, returned an invalid response, or rejected the request; try again or review the inputs. |
| `JOB_LOST`, `JOB_INTERRUPTED`, `INTERNAL_ERROR` | `ANALYSIS_FAILED` | The analysis job was lost/interrupted or failed internally; try again. |

`LLM_OVERRIDE_REJECTED` keeps its existing specific error. An unknown or absent `errorCode` keeps the
generic terminal-status error. These changes add no new inputs, outputs or environment variables.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `saas-api-key` | yes | — | Red Alert Bot SaaS API key. Stored as a secret; never logged. |
| `provider` | no | `''` | Git provider: `auto`, `github` or `gitlab`. Empty or `auto` detects the runner (`GITLAB_CI=true` selects `gitlab`). |
| `language` | no | `auto` | Analysis language: `auto` or a BCP-47 tag such as `pt-BR`, `en` or `es` (max 16 chars). |
| `github-token` | when provider is `github` | — | Token used to read PR context and publish reviews. Use `${{ secrets.GITHUB_TOKEN }}`. |
| `gitlab-token` | when provider is `gitlab` | — | GitLab token (Project or Group Access Token, or `CI_JOB_TOKEN` with `job-token`). Never logged. |
| `gitlab-url` | no | `''` | GitLab API v4 base URL. HTTPS required unless `localhost`/`127.0.0.1`. Empty uses `CI_API_V4_URL`, then `https://gitlab.com/api/v4`. |
| `gitlab-auth` | no | `private-token` | GitLab auth mode: `private-token` (PRIVATE-TOKEN header) or `job-token` (JOB-TOKEN header, GitLab 16.0+). |
| `fail-on` | no | `high` | Fallback blocking severity when the API returns no policy and `min-severity-to-block` is not set: `critical`, `high`, `medium`, `low`, `none`. If both local inputs are set, the strictest wins. |
| `api-url` | no | `https://api.redalertbot.ai` | API base URL. HTTPS required unless `localhost`/`127.0.0.1`. |
| `max-diff-chars` | no | `200000` | Max characters of filtered diff sent to the API. |
| `max-context-chars` | no | `100000` | Max characters of related code context sent to the API (`0` to `100000`). |
| `max-context-items` | no | `100` | Max related-context snippets sent to the API (`0` to `100`). |
| `max-total-chars` | no | `''` | Optional combined cap for filtered diff plus related context. Defaults to `max-diff-chars` + `max-context-chars`. |
| `include-readme` | no | `true` | Append the root `README.md` as the last related-context snippet when item and character budgets allow (`true` or `false`). Root manifests are collected separately and are not affected by this input. |
| `exclude-paths` | no | `''` | Comma-separated glob patterns excluded from analysis. |
| `llm-base-url` | no | `''` | Optional BYOK base URL (all-or-none with the two below). |
| `llm-api-key` | no | `''` | Optional BYOK API key. Never logged. |
| `llm-model` | no | `''` | Optional BYOK model identifier. |
| `max-inline-comments` | no | `25` | Maximum inline review comments published per run (positive integer). |
| `auto-resolve` | no | `true` | Automatically resolve findings no longer reported by the analysis (`true` or `false`); threads with a replacement active finding at the same file and line/rule are kept open. |
| `post-clean-review` | no | `false` | Post a single clean review when the analysis reports no findings (`true` or `false`). |
| `min-severity-to-block` | no | `high` | Optional override for the minimum blocking severity: `critical`, `high`, `medium`, `low` or `none`. The API Web policy is primary unless a local explicit override is stricter; with neither local input set the default is `high`. |
| `auto-approve-when-clean` | no | `false` | Backward-compatible boolean alias for `unlock-mode` (`true` -> `approved`, `false` -> `dismiss`). |
| `unlock-mode` | no | derived | How to clear an active `CHANGES_REQUESTED` review when no blocking findings remain: `approved` or `dismiss`. Empty derives from `auto-approve-when-clean`. |
| `bot-login` | no | `''` | Bot/app login required for the `review_requested` guard, thread-marker trust, and `CHANGES_REQUESTED` unlock/dismiss; when empty those guards fail closed. |

`max-diff-chars` defaults to **200,000**, and `max-context-chars`/`max-context-items` default to
the API maximums (**100,000** characters and **100** snippets). The dynamic API limits clamp these
inputs, so the API defaults (`200,000`/`60,000`/`30`) still apply unless the backoffice raises them.
Raising the defaults to the maximum lets backoffice changes take effect on the next run without
changing the workflow inputs; the API remains the source of truth and rejects larger payloads with
`413`/`422`. The runner still rejects a combined diff + context budget above **2,000,000** characters.

## Dynamic ingress limits

Before collecting the diff and related context, the action calls
`GET ${api-url}/v1/analysis/ingress-limits` with `Authorization: Bearer <saas-api-key>` and a
short timeout. The returned values are **absolute ceilings** over the configured inputs:

- `effectiveDiff = min(max-diff-chars, maxDiffChars)`
- `effectiveContextChars = min(max-context-chars, maxRelatedContextChars)`
- `effectiveContextItems = min(max-context-items, maxRelatedContextItems)`
- the combined diff + context budget is also capped by `maxPayloadChars` minus a safe margin for
  the JSON envelope (`pr_title`, `pr_description`, metadata and request structure).

Server values can reduce the payload, never increase it beyond the configured inputs. Changes made
in the backoffice take effect on the next run without a new release. If the endpoint is unavailable
(`404` on an older API, `5xx`, network error or timeout), the action only logs an operational
warning and continues with the configured defaults. If the analysis `POST` still returns
`413 Payload Too Large`, the action re-queries the limits once, re-applies the cuts to the diff and
context, and retries the `POST` one single time.

## Rate limits and transient API failures

The calls to `GET /v1/analysis/ingress-limits`, `POST /v1/analyses/pr` and the polling
`GET /v1/analyses/{uuid}` share a bounded retry policy for transient responses, aligned with the
Red Alert Bot CLI:

- **`429` with `PR_ANALYSIS_QUOTA_EXCEEDED_EXCEPTION`** is definitive (workspace monthly or trial
  quota exhausted). The action fails immediately with `QUOTA_EXCEEDED` and a clear workspace-quota
  message, without retrying or sleeping.
- **`429` with `TENANT_RATE_LIMIT_EXCEEDED_EXCEPTION` or a generic `429`** is transient. The action
  waits `max(Retry-After, retryAfterSeconds)` plus a small jitter (250ms–1s) and retries; when no
  hint is present it falls back to 1s plus jitter.
- **`503`** (`PR_ANALYSIS_QUEUE_FULL_EXCEPTION` or `ANALYSIS_INGEST_PAUSED_EXCEPTION` during deploy
  drain) is transient and respects `Retry-After`; without a hint it waits 2s plus jitter and
  retries.
- **Guardrails:** at most 4 attempts per API operation (1 initial + up to 3 retries; polling also
  uses its transient retry budget and the 305s analysis deadline), at most 120s requested wait per
  retry and 180s cumulative wait. A server hint above 120s fails fast without sleeping, so CI
  runners are never left hanging. Each retry logs a safe warning with attempt number, wait in
  seconds, HTTP status, allowlisted error code and `traceId` when present — never the API key,
  diff, payload or raw response body.
- Ingress-limits discovery stays best-effort: transient retries are exhausted or other failures
  occur, the action warns and continues with configured limits; quota exhaustion remains terminal.

## Root manifests in related context

Whenever related context is enabled (`max-context-chars > 0`, `max-context-items > 0` and the
effective budget is greater than zero), the action automatically adds a small, deterministic slice of
root package manifests to `relatedContext[]`. This happens regardless of `include-readme`, of whether
a manifest is part of the diff, or of whether the diff yields any related symbols. There is no
`include-manifests` input: setting `max-context-chars=0` or `max-context-items=0` disables all
related context, and `exclude-paths` / `.redalertignore` can exclude a specific manifest.

- **Candidates** (repository root only): `pyproject.toml`, `requirements*.txt` (for example
  `requirements.txt`, `requirements-dev.txt`), `Pipfile`, `setup.py`, `package.json`, `pom.xml`,
  `build.gradle`, `build.gradle.kts`, `composer.json` and `go.mod`.
- **Exclusions:** lockfiles (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `poetry.lock`,
  `Pipfile.lock`, `Cargo.lock`, `go.sum`, `composer.lock`, `Gemfile.lock` and equivalents are never
  collected), the sensitive-file blocklist, and any path excluded by `exclude-paths` or
  `.redalertignore`. Manifests that exist only in subdirectories are not collected in this phase, so
  monorepos whose root has no manifest may not expose a stack signal. `requirements*.txt` is matched
  only at the root.
- **Order and README:** related code comes first, then manifests sorted by path, then the root
  `README.md` when `include-readme` is `true`. `include-readme` still controls only the README; the
  README is never treated as a manifest.
- **Limits:** each item is capped at **15,000** characters. Manifests are packed into a small reserve
  computed from the effective budget (after `GET /v1/analysis/ingress-limits`, `max-total-chars` and
  `max-diff-chars` clamps): up to `min(floor(20% of the effective character budget), 20,000)`
  characters, measured with `JSON.stringify(relatedContext).length`, and up to
  `min(candidates, max(1, floor(20% of the effective item limit)))` items. For example, `100k`
  characters / `100` items reserves at most `20k` characters / `10` items, and `60k` / `30` reserves
  at most `12k` / `6`. The reserve is a ceiling, not a fixed allocation: typical manifests are small
  and only the bytes actually used are reserved, so the remaining budget stays available for code and
  the README.
- **Security:** manifest content passes through the action's redactor (known secrets become `***`),
  and userinfo in HTTP(S) URLs is masked as `https://***@host` before redaction and truncation (SSH
  remotes such as `git@host:org/repo` and scoped registry paths such as `https://host/@scope/pkg` are
  left untouched). Manifest content, paths and snippets are never logged; only aggregate counters
  (for example `manifest context: N snippets, X chars`) are emitted. Unknown credentials outside HTTP(S)
  URL userinfo are out of scope for this masking.

The action only collects and transports manifests: stack evaluation of `relatedContext[]` happens in
the Red Alert Bot analysis engine, not in the action. Rollout order matters: the analysis engine that
evaluates manifest content must be deployed before this Action release, so that manifests actually
inform stack detection. The payload stays backward compatible (the same `relatedContext[]` shape,
with no new fields, inputs or outputs), so older engines simply ignore the extra items and no API
change is required.

## Root README in related context

When `include-readme` is `true` (default), the action appends the root `README.md` (matched
case-insensitively) as the last related-context item if a slot and at least 500 characters of
context budget remain. It is skipped when the path is excluded by `exclude-paths`,
`.redalertignore` or the sensitive-file blocklist, or when it is already included as a changed or
related file. Before sending, HTML comments and top badge/image lines are removed, excessive blank
lines are normalized, and the text is truncated to at most 3,500 characters (or the remaining
budget) on a clean line boundary.

## Outputs

| Output | Description |
| --- | --- |
| `analysis-uuid` | UUID of the created analysis. |
| `findings-count` | Number of findings reported. |
| `highest-severity` | `CRITICAL`, `HIGH`, `MEDIUM`, `LOW` or `NONE`. |
| `review-decision` | `APPROVED`, `CHANGES_REQUESTED`, or `COMMENTED`. |

## Excluding files: `.redalertignore`

Place a `.redalertignore` file at the repository root to exclude paths (glob patterns, one per
line; blank lines and lines starting with `#` are ignored). Combine it with the `exclude-paths`
input when needed. Sensitive files are excluded unconditionally, regardless of these settings:
`.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, and `id_ed25519*`.

## BYOK (bring your own LLM)

Supply a custom LLM provider instead of the managed model. All three inputs are required
together — a partial configuration fails fast without hitting the network:

```yaml
      - uses: redalertbotai/action@v1
        with:
          saas-api-key: ${{ secrets.RED_ALERT_BOT_API_KEY }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
          llm-base-url: https://my-llm.example.com
          llm-api-key: ${{ secrets.LLM_API_KEY }}
          llm-model: my-model-name
```

Your LLM credentials are sent only to the configured analysis request, are never written to
disk, and are never logged.

## Data handling (Zero Retention)

The action is stateless: it writes no analysis data, diffs, or credentials to disk, and it does
not store context between runs. Only the minimum payload needed for the analysis (filtered diff
and related context, after sensitive-file exclusion) leaves the runner over HTTPS. Refer to the
Red Alert Bot service terms for backend retention policies.

## Event choice: `pull_request` vs `pull_request_target`

Use **`pull_request`**. It runs with a read-only token by default and does not expose
repository secrets to forked pull requests, which is the safe default for a public repository.

Use **`pull_request_target`** only when you explicitly need write access from forks. This event
runs in the context of the base branch with **privileged secrets**; never check out and execute
untrusted fork code in that job. Treat it as an advanced, opt-in configuration.

## Security

See [SECURITY.md](./SECURITY.md) for the secret-handling policy, the sensitive-file blocklist,
and how to report vulnerabilities. Report security issues privately to
**security@redalertbot.ai**.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the development setup and the release gate.
Release history is in [CHANGELOG.md](./CHANGELOG.md).

## License

See [LICENSE](./LICENSE).
