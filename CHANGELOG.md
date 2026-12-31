# Changelog

All notable changes to this project are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Re-evaluation and `CHANGES_REQUESTED` unlock cycle: `pull_request` (`opened`, `synchronize`,
  `reopened`, `review_requested`) triggers with a bot-only `review_requested` loop guard; the
  action also guards `pull_request_review_thread` payloads for marker-bearing threads.
- `POST /v1/analyses/pr?forceReanalyze=true` for re-request and thread events; GraphQL
  `existingThreads[]` now carries `status` (`RESOLVED`/`UNRESOLVED`) and the sanitized latest
  `developerReply` (up to 4000 chars).
- Optional `existingThreads[].startLine` (positive 1-based integer, camelCase) is sent to
  `POST /v1/analyses/pr` when the existing thread line is available and unambiguous, so the API
  can disambiguate threads sharing the same `ruleId` and `filePath` and reuse fingerprints stably;
  threads without a reliable line keep the previous payload.
- `min-severity-to-block`, `auto-approve-when-clean`, `unlock-mode` and `bot-login` inputs; when
  no blocking findings remain and the bot has an active `CHANGES_REQUESTED` review, the action
  submits an `APPROVE` review (including when non-blocking `LOW` findings are still published) or
  dismisses the previous bot review and records the unlock in the summary.
- Blocking policy now prefers the Web API threshold (`policy.minSeverityToBlock` /
  `minSeverityToBlock`, or a blocking count) and unifies review decision, exit code and unlock over
  that single threshold; informational findings below it are still published while
  `CHANGES_REQUESTED` is cleared by `unlock-mode: approved`/`dismiss`. Removed static defaults from
  `fail-on`/`min-severity-to-block` in `action.yml`; explicit local inputs combine as the strictest
  threshold, with `high` only as the final fallback.
- When GitHub rejects an `APPROVE` review with `422` (approval restriction), the GitHub adapter
  publishes the fallback `COMMENT` review first and only then dismisses every active bot
  `CHANGES_REQUESTED` review when the orchestrator explicitly authorized unlock via
  `PublishOptions.unlockAuthorized`; unauthorized runs keep the blocking review intact, and `403`
  remains a plain forbidden degradation with no state change.
- Hardened guards: `review_requested`, thread markers and blocking-review discovery require the
  configured `bot-login` (matching reviewer/comment/review author), skipped events no longer
  emit `APPROVED` outputs, and automatic unlock is withheld while an unresolved thread carries a
  developer reply (thread resolution acts as human confirmation). Thread comments are classified
  by normalized author login (`[bot]` suffix removed), so human replies that quote
  `<!-- rca-finding: ... -->` remain developer replies and cannot spoof bot-authored threads.
- Optional `language` input (`auto` or BCP-47, max 16 chars, aligned with the API), plus PR/MR title and description
  propagation in the analysis payload (`pr_title` and `pr_description`, redacted and capped at
  4000 characters).
- Automatic root-manifest collection in `relatedContext[]` (no new input): when related context is
  enabled, root manifests (`pyproject.toml`, `requirements*.txt`, `Pipfile`, `setup.py`,
  `package.json`, `pom.xml`, `build.gradle`, `build.gradle.kts`, `composer.json`, `go.mod`) are sent
  so the engine can detect stacks, ordered after related code and before the root `README.md`.
  Lockfiles, sensitive files and `exclude-paths`/`.redalertignore` matches are excluded, and only the
  repository root is scanned. Manifests use a small reserve (at most `min(20% of the effective
  character budget, 20,000)` characters and `min(candidates, max(1, floor(20% of the effective item
  limit)))` items, 15,000 characters per item) so code keeps at least 80% of the budget. Manifest
  content is redacted and HTTP(S) URL userinfo is masked as `https://***@host` before truncation;
  only aggregate counters are logged. The analysis engine that evaluates manifest content must be
  deployed before this release, and the payload stays backward compatible (no API or input changes).

### Fixed

- Align `max-diff-chars` and `max-context-chars` ceilings with the API (`200000` and `100000`) and
  raise `max-context-items` to the API hard cap of `100` (default `100000` chars and `100` items)
  so related-context limits raised in the backoffice take effect on the next run.
- GitHub publication now renders the full summary and metrics inside the main review body and
  updates the previous bot review in place instead of posting a separate issue comment.
- `post-clean-review: true` now publishes the single clean review it promises; when disabled,
  a clean run creates no review or summary comment on GitHub.
- Align `POST /v1/analyses/pr` with the API contract: uppercase `provider`, `commitSha` instead of
  `headSha`/`baseSha`, `relatedContext[].filePath/content`, and
  `existingThreads[].filePath/ruleId/status`.
- Persist the finding `ruleId` in the hidden marker and carry it into `existingThreads[]`; legacy
  comments without it send `UNKNOWN`, which satisfies the API contract and does not affect
  fingerprint-based matching.
- Read the current `GET /v1/analyses/{analysisUuid}` response (`items[]`, `findings` counters,
  `resultAvailable`, `PROCESSING`) and map `OPEN`/`SUPPRESSED`/`ACKNOWLEDGED` to actionable
  findings; fail explicitly when a completed analysis no longer has a detailed result.

## [1.0.0]

First public release of the Red Alert Bot CI/CD Action for GitHub Marketplace.

### Added

- Action scaffold (`node20` runtime, `dist/index.js` bundle) with diff collection, filtering,
  and prioritized truncation within configurable character budgets (phase 01).
- Unified diff filter, Red Alert Bot HTTP client (`POST /v1/analyses/pr` with polling), and
  `.redalertignore` support (phase 01).
- Thread memory and idempotent review publishing: findings are fingerprinted, duplicates are
  skipped, and out-of-hunk findings fall back to the summary comment (phase 02).
- Call-graph slicer that builds `relatedContext` for Java, Python, TypeScript/JavaScript, and Go
  within the context budget, and blocks sensitive files (phase 03).
- GitLab CI adapter for merge requests, with the reusable `templates/gitlab-ci.yml` template,
  `provider`, `gitlab-token`, `gitlab-url`, and `gitlab-auth` inputs (phase 04).
- BYOK (bring your own LLM) configuration, validated all-or-none (phase 04).
- Public documentation for GitHub Marketplace: README, SECURITY, CONTRIBUTING, and CHANGELOG
  (phase 04).

### Changed

- `github-token` is optional at the action interface; it is required by configuration validation
  only when the detected provider is `github` (phase 04).
