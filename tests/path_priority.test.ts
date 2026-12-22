import { describe, expect, it } from 'vitest';
import {
  classifyPathPriority,
  comparePathPriority,
  PATH_PRIORITY_CONFIG,
  PATH_PRIORITY_DOCS,
  PATH_PRIORITY_PRODUCTION,
  PATH_PRIORITY_TEST,
} from '../src/domain/path_priority';

describe('classifyPathPriority', () => {
  it.each([
    'src/app.ts',
    'app/main.py',
    'lib/util.ts',
    'cmd/tool/main.go',
    'internal/svc/service.go',
    'pkg/client/client.go',
    'api/controller.ts',
    'server/index.js',
    'Dockerfile',
    'docker/entrypoint.sh',
    'scripts/deploy.sh',
    'assets/logo.png',
  ])('classifies production/runtime path %s as priority 1', (path) => {
    expect(classifyPathPriority(path)).toBe(PATH_PRIORITY_PRODUCTION);
  });

  it.each([
    'package.json',
    'pom.xml',
    'pyproject.toml',
    'go.mod',
    'Cargo.toml',
    'docker-compose.yml',
    'docker-compose.prod.yaml',
    '.github/workflows/ci.yml',
    'config/app.yaml',
    'tsconfig.json',
    'requirements.txt',
  ])('classifies config/build/infra path %s as priority 2', (path) => {
    expect(classifyPathPriority(path)).toBe(PATH_PRIORITY_CONFIG);
  });

  it.each([
    'tests/app.test.ts',
    'test/unit.py',
    '__tests__/component.js',
    'fixtures/data.json',
    'src/foo.spec.ts',
    'src/foo.test.ts',
    'pkg/x_test.go',
    'test_parser.py',
    'src/FooTest.java',
    'tests/fixtures/sample.json',
  ])('classifies test/fixture path %s as priority 3', (path) => {
    expect(classifyPathPriority(path)).toBe(PATH_PRIORITY_TEST);
  });

  it.each([
    'docs/guide.md',
    'README.md',
    'CHANGELOG.txt',
    'notes.md',
    'postman/collection.json',
    'templates/ci.yml',
    '.agents/AGENTS.md',
    '.kilo/config.json',
  ])('classifies docs/metadata path %s as priority 4', (path) => {
    expect(classifyPathPriority(path)).toBe(PATH_PRIORITY_DOCS);
  });

  it('orders priorities production < config < tests < docs and then alphabetically', () => {
    const paths = [
      'README.md',
      'tests/app.test.ts',
      'package.json',
      'src/zeta.ts',
      'src/alpha.ts',
    ];
    expect([...paths].sort(comparePathPriority)).toEqual([
      'src/alpha.ts',
      'src/zeta.ts',
      'package.json',
      'tests/app.test.ts',
      'README.md',
    ]);
  });
});
