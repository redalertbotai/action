# Contributing

Thank you for helping improve Red Alert Bot CI/CD Action.

## Development setup

Requirements: Node.js 20 and npm.

```bash
npm ci
```

## Quality gate

Every change must pass the same gate that CI runs:

```bash
npm run typecheck && npm run lint && npm test && npm run build
git diff --exit-code dist/
```

- `npm test` runs fully offline. Tests must not call the Red Alert Bot API, the GitHub API,
  GitLab, or any LLM endpoint; use mocked `fetch`, clocks, and diff sources.
- `dist/index.js` is the committed bundle that GitHub Actions and the GitLab template execute.
  Whenever `src/` changes, run `npm run build` and commit the updated `dist/`.

## Code conventions

- TypeScript in strict mode, targeting Node 20 with ESM.
- Keep domain logic (`src/domain/`) pure: no `@actions/*` imports, no network or file I/O.
- Source and test files use `snake_case.ts`; types and classes use `PascalCase`; functions and
  variables use `camelCase`; `action.yml` inputs use `kebab-case`.
- Code, comments, runtime error messages, and public documentation are written in English.
- Never log raw diffs, related code context, `Authorization` headers, or any secret input.
  Secrets must be registered with `core.setSecret()` and pass through the redactor.

## Pull requests

1. Create a branch from `main`.
2. Keep changes focused; update tests for any behavior change.
3. Make sure the quality gate passes locally.
4. Describe the motivation and the validation you ran in the pull request.

## Releases (maintainers)

Releases are produced by `.github/workflows/release.yml`. It runs only through `workflow_dispatch`
(with a `dry_run` option) or on a push of a `v*.*.*` tag. It never runs on pushes to `main`.
Moving the floating `v1` tag happens only for a stable tag and outside `dry_run`.

Tag protection is enforced with a GitHub Ruleset that blocks tag mutation. The release workflow
must be able to create `v*` tags, so the Ruleset must grant a bypass for the `github-actions[bot]`
actor on `v*` tags only. Verify this bypass before running a release; without it the release job
fails when it creates the tag.

Do not create tags, releases, or published packages manually outside this workflow.

## Reporting security issues

Do not open public issues for vulnerabilities. Follow [SECURITY.md](./SECURITY.md).
