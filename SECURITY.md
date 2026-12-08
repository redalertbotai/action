# Security Policy

## Supported versions

Security fixes are applied to the latest `v1` release line of the GitHub Action.

## Reporting a vulnerability

Please **do not** open a public issue for security problems. Report privately to
**security@redalertbot.ai** with a description, reproduction steps, and affected version.
We aim to acknowledge reports within 3 business days and to publish a fix and advisory
once a remediation is available.

## Secret handling

The action processes credentials at runtime and never persists them:

- `saas-api-key`, `llm-api-key`, and `github-token` are registered with
  `@actions/core` `setSecret()` immediately at startup, so the runner masks them in logs.
- Every diagnostic message, error, and the job summary passes through a defensive redactor
  before being emitted. Raw `filteredDiff`, related code context, `Authorization` headers,
  and secret values are never logged.
- BYOK inputs (`llm-base-url`, `llm-api-key`, `llm-model`) are validated all-or-none and
  are never written to disk.

Handle these as repository secrets in your workflow:

```yaml
        with:
          saas-api-key: ${{ secrets.RED_ALERT_BOT_API_KEY }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

## Sensitive file exclusion

The diff collector and context slicer unconditionally skip these paths before any data
leaves the runner:

- `.env`, `.env.*`
- `*.pem`, `*.key`, `*.p12`, `*.pfx`
- `id_rsa*`, `id_ed25519*`
- `*.credentials`

Additional paths can be excluded with the `exclude-paths` input or a `.redalertignore`
file at the repository root.

## Transport security

API requests require HTTPS. Non-HTTPS `api-url` and `llm-base-url` values are rejected
unless they target `localhost` or `127.0.0.1` for local testing.

## Fork execution

The action recommends the `pull_request` event, which runs with a least-privilege,
read-only token for forked pull requests. When the token is read-only, review publishing
degrades gracefully (a warning is logged instead of an unhandled failure).
