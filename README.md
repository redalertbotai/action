# Red Alert Bot — GitHub Action

AI-powered code review for pull requests. The action collects the pull request diff and a
slice of related code context, submits an asynchronous analysis to
[Red Alert Bot](https://api.redalertbot.ai), and publishes idempotent findings.

- **Stateless client:** no persistence; runs entirely inside the GitHub Actions runner.
- **Fork-safe by default:** designed for the `pull_request` event with least-privilege tokens.
- **Offline-tested:** the bundled `dist/index.js` never performs analysis calls during tests.

## Quick start

```yaml
name: Red Alert Bot review
on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          # Required: Red Alert Bot diffs base..head, so full history must be present.
          fetch-depth: 0
      - uses: redalertbotai/red-alert-bot-action@v1
        with:
          saas-api-key: ${{ secrets.RED_ALERT_BOT_API_KEY }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `saas-api-key` | yes | — | Red Alert Bot SaaS API key. Stored as a secret; never logged. |
| `github-token` | yes | — | Token used to read PR context and publish reviews. Use `${{ secrets.GITHUB_TOKEN }}`. |
| `fail-on` | no | `high` | Lowest severity that fails the step: `critical`, `high`, `medium`, `low`, `none`. `none` never fails. |
| `api-url` | no | `https://api.redalertbot.ai` | API base URL. HTTPS required unless `localhost`/`127.0.0.1`. |
| `max-diff-chars` | no | `400000` | Max characters of filtered diff sent to the API. |
| `max-context-chars` | no | `100000` | Max characters of related code context sent to the API. |
| `max-total-chars` | no | `''` | Optional combined cap for filtered diff plus related context. Defaults to `max-diff-chars` + `max-context-chars`. |
| `exclude-paths` | no | `''` | Comma-separated glob patterns excluded from analysis. |
| `llm-base-url` | no | `''` | Optional BYOK base URL (all-or-none with the two below). |
| `llm-api-key` | no | `''` | Optional BYOK API key. Never logged. |
| `llm-model` | no | `''` | Optional BYOK model identifier. |

`max-diff-chars` + `max-context-chars` must not exceed **2,000,000** characters combined (runner memory sanity guard). The action validates payloads against the configured budget; the API enforces the runtime ceiling (`413`/`422`).

## Outputs

| Output | Description |
| --- | --- |
| `analysis-uuid` | UUID of the created analysis. |
| `findings-count` | Number of findings reported. |
| `highest-severity` | `CRITICAL`, `HIGH`, `MEDIUM`, `LOW` or `NONE`. |
| `review-decision` | `APPROVED` or `CHANGES_REQUESTED`. |

## BYOK (bring your own LLM)

Supply a custom LLM provider instead of the managed model. All three inputs are required
together — a partial configuration fails fast without hitting the network:

```yaml
      - uses: redalertbotai/red-alert-bot-action@v1
        with:
          saas-api-key: ${{ secrets.RED_ALERT_BOT_API_KEY }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
          llm-base-url: https://my-llm.example.com
          llm-api-key: ${{ secrets.LLM_API_KEY }}
          llm-model: my-model-name
```

## Event choice: `pull_request` vs `pull_request_target`

Use **`pull_request`**. It runs with a read-only token by default and does not expose
repository secrets to forked pull requests, which is the safe default for a public repo.

Use **`pull_request_target`** only when you explicitly need write access from forks
(for example, to comment on PRs opened from forks). This event runs in the context of the
base branch with **privileged secrets**; never check out and execute untrusted fork code in
that job. Treat it as an advanced, opt-in configuration.

## Security

See [SECURITY.md](./SECURITY.md) for the secret-handling policy, the sensitive-file
blocklist, and how to report vulnerabilities.

## License

See [LICENSE](./LICENSE).
