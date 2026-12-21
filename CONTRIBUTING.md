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

Tag protection is enforced by the repository ruleset `Protect release tags` (id `30159715`):
it targets `refs/tags/v*`, excludes the floating `refs/tags/v1`, and blocks `update`,
`non_fast_forward` and `deletion` of release tags. Release tag creation remains allowed.

The built-in GitHub Actions integration cannot be used as a ruleset bypass actor; the Rulesets
API rejects it with `Actor GitHub Actions integration must be part of the ruleset source or owner
organization`. The workflow therefore does not rely on a bypass: it creates the stable tag when
missing and force-moves only `v1`, which is excluded from the ruleset. `vX.Y.Z` tags are
immutable once created.

If a release tag needs correction, an administrator must edit or temporarily disable the
ruleset; there is no bypass actor. For stable releases, do not create the tag manually: the
workflow creates `vX.Y.Z` when missing.

## Reporting security issues

Do not open public issues for vulnerabilities. Follow [SECURITY.md](./SECURITY.md).
