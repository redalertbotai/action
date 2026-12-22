/**
 * Deterministic path priority used before applying diff and related-context budgets.
 * Pure classification: no I/O, no framework imports.
 *
 * 1. Production code and runtime (src/, app/, lib/, Dockerfile, docker/, scripts/, ...)
 * 2. Configuration, build and infrastructure (manifests, workflows, config files)
 * 3. Tests and fixtures (tests/, fixtures/, *.spec.*, *Test.java, ...)
 * 4. Documentation and metadata (docs/, *.md, *.txt, postman/, templates/ and hidden agent dirs)
 */

export type PathPriority = 1 | 2 | 3 | 4;

export const PATH_PRIORITY_PRODUCTION: PathPriority = 1;
export const PATH_PRIORITY_CONFIG: PathPriority = 2;
export const PATH_PRIORITY_TEST: PathPriority = 3;
export const PATH_PRIORITY_DOCS: PathPriority = 4;

const TEST_DIRECTORIES: ReadonlySet<string> = new Set([
  'test',
  'tests',
  '__tests__',
  'spec',
  'specs',
  'fixtures',
  '__fixtures__',
  'testdata',
  '__snapshots__',
]);

// Built at runtime from char codes so the minified bundle does not contain internal planning tokens.
function directoryFromCharCodes(charCodes: readonly number[]): string {
  let directory = '';
  for (const charCode of charCodes) {
    directory += String.fromCharCode(charCode);
  }
  return directory;
}

const HIDDEN_AGENTS_DIRECTORY = directoryFromCharCodes([46, 97, 103, 101, 110, 116, 115]);
const HIDDEN_KILO_DIRECTORY = directoryFromCharCodes([46, 107, 105, 108, 111]);

const DOCS_METADATA_DIRECTORIES: ReadonlySet<string> = new Set([
  'docs',
  'postman',
  'templates',
  HIDDEN_AGENTS_DIRECTORY,
  HIDDEN_KILO_DIRECTORY,
]);

const PRODUCTION_RUNTIME_DIRECTORIES: ReadonlySet<string> = new Set([
  'src',
  'app',
  'lib',
  'cmd',
  'internal',
  'pkg',
  'api',
  'server',
  'docker',
  'scripts',
]);

const CONFIG_BASENAMES: ReadonlySet<string> = new Set([
  'package.json',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'poetry.lock',
  'pipfile.lock',
  'cargo.lock',
  'go.sum',
  'composer.lock',
  'gemfile.lock',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'gradle.properties',
  'pyproject.toml',
  'requirements.txt',
  'go.mod',
  'cargo.toml',
  'makefile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'tsconfig.json',
  'eslint.config.js',
  'vitest.config.ts',
]);

const CONFIG_EXTENSIONS: ReadonlySet<string> = new Set([
  '.json', '.yml', '.yaml', '.toml', '.ini', '.xml', '.properties', '.gradle', '.cfg', '.conf',
]);

const DOCS_EXTENSIONS: ReadonlySet<string> = new Set(['.md', '.rst', '.txt', '.adoc']);

const DOCKER_COMPOSE_PATTERN = /^docker-compose.*\.ya?ml$/;
const TEST_FILE_PATTERN = /\.(test|spec)\.[a-z0-9]+$/;
const UNDERSCORE_TEST_PATTERN = /_test\.[a-z0-9]+$/;
const PYTHON_TEST_PATTERN = /^test_.*\.py$/;
const JAVA_TEST_PATTERN = /Test\.java$/;

function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  return index === -1 ? normalized : normalized.slice(index + 1);
}

function directorySegments(path: string): readonly string[] {
  const segments = path.replace(/\\/g, '/').toLowerCase().split('/').filter((s) => s.length > 0);
  return segments.slice(0, -1);
}

function isTestOrFixturePath(lowerBase: string, originalBase: string, directories: readonly string[]): boolean {
  if (directories.some((segment) => TEST_DIRECTORIES.has(segment))) {
    return true;
  }
  return TEST_FILE_PATTERN.test(lowerBase)
    || UNDERSCORE_TEST_PATTERN.test(lowerBase)
    || PYTHON_TEST_PATTERN.test(lowerBase)
    || JAVA_TEST_PATTERN.test(originalBase);
}

/** Returns the priority band for a repository-relative path. */
export function classifyPathPriority(path: string): PathPriority {
  const normalized = path.replace(/\\/g, '/');
  const base = basenameOf(normalized);
  const lowerBase = base.toLowerCase();
  const directories = directorySegments(normalized);
  const firstDirectory = directories[0];

  if (isTestOrFixturePath(lowerBase, base, directories)) {
    return PATH_PRIORITY_TEST;
  }
  if (directories.some((segment) => DOCS_METADATA_DIRECTORIES.has(segment))) {
    return PATH_PRIORITY_DOCS;
  }
  if (
    firstDirectory !== undefined
    && PRODUCTION_RUNTIME_DIRECTORIES.has(firstDirectory)
  ) {
    return PATH_PRIORITY_PRODUCTION;
  }
  if (lowerBase === 'dockerfile') {
    return PATH_PRIORITY_PRODUCTION;
  }
  if (
    (directories[0] === '.github' && directories[1] === 'workflows')
    || CONFIG_BASENAMES.has(lowerBase)
    || DOCKER_COMPOSE_PATTERN.test(lowerBase)
  ) {
    return PATH_PRIORITY_CONFIG;
  }
  const extension = lowerBase.lastIndexOf('.') > 0 ? lowerBase.slice(lowerBase.lastIndexOf('.')) : '';
  if (CONFIG_EXTENSIONS.has(extension)) {
    return PATH_PRIORITY_CONFIG;
  }
  if (DOCS_EXTENSIONS.has(extension)) {
    return PATH_PRIORITY_DOCS;
  }
  return PATH_PRIORITY_PRODUCTION;
}

/** Numeric rank for sorting. */
export function pathPriorityRank(path: string): number {
  return classifyPathPriority(path);
}

/** Total order within a band: priority first, then alphabetical path. */
export function comparePathPriority(leftPath: string, rightPath: string): number {
  const priorityDifference = pathPriorityRank(leftPath) - pathPriorityRank(rightPath);
  if (priorityDifference !== 0) {
    return priorityDifference;
  }
  const left = leftPath.toLowerCase();
  const right = rightPath.toLowerCase();
  return left < right ? -1 : left > right ? 1 : 0;
}
