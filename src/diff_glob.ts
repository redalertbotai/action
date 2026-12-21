/**
 * Glob helper that adapts `picomatch` to the path predicate consumed by the pure domain filter.
 * Lives outside `src/domain/` so the domain module never imports `picomatch` directly.
 */
import picomatch from 'picomatch';

/** Pure path predicate: returns `true` when a repository-relative path matches the configured globs. */
export type PathPredicate = (path: string) => boolean;

/**
 * Compiles user glob patterns (`exclude-paths` and `.redalertignore` entries) into a predicate.
 *
 * Patterns without a slash match against the basename as well (`*.log` matches `a/b/c.log`).
 * Negated patterns (`!...`) are ignored: they cannot re-include files, and the sensitive-file
 * blocklist is enforced separately in the domain regardless of these patterns.
 */
export function createGlobMatcher(patterns: readonly string[]): PathPredicate {
  const positive = patterns.map((pattern) => pattern.trim()).filter((p) => p.length > 0 && !p.startsWith('!'));
  if (positive.length === 0) {
    return () => false;
  }
  // `matchBase` only applies to patterns without a slash (basename matching). Patterns with
  // a slash (e.g. `docs/**`) must match against the full relative path, otherwise `matchBase`
  // makes picomatch treat them as basenames and they never match nested paths.
  const matchers = positive.map((pattern) =>
    picomatch(pattern, { dot: true, matchBase: !pattern.includes('/') }),
  );
  return (path: string) => matchers.some((isMatch) => isMatch(path));
}
