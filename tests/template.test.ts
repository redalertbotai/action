import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Static GitLab CI template; validated as text (no YAML runtime behavior). */
const TEMPLATE_PATH = resolve(process.cwd(), 'templates/gitlab-ci.yml');
const template = readFileSync(TEMPLATE_PATH, 'utf8');
const lines = template.split(/\r?\n/);

const PINNED_INCLUDE =
  'https://raw.githubusercontent.com/redalertbotai/red-alert-bot-action/v1/templates/gitlab-ci.yml';

/** Returns the non-comment lines that belong to the block opened by `key:` at the given indent. */
function blockLines(key: string): string[] {
  const start = lines.findIndex((line) => line.trim() === `${key}:`);
  const header = lines[start];
  if (start === -1 || header === undefined) {
    return [];
  }
  const indent = header.length - header.trimStart().length;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) {
      continue;
    }
    const current = line.length - line.trimStart().length;
    if (current <= indent) {
      break;
    }
    body.push(line);
  }
  return body;
}

describe('templates/gitlab-ci.yml', () => {
  it('pins the remote include to the v1 tag', () => {
    expect(template).toContain(PINNED_INCLUDE);
    expect(PINNED_INCLUDE).toContain('/v1/templates/gitlab-ci.yml');
  });

  it('defines the hidden .redalert job on node:20-alpine', () => {
    expect(lines).toContain('.redalert:');
    expect(template).toContain('image: node:20-alpine');
  });

  it('maps the five INPUT_* variables and the provider from REDALERT_*/GITLAB_TOKEN', () => {
    const variables = blockLines('variables');
    expect(variables).toContain('    INPUT_SAAS-API-KEY: $REDALERT_API_KEY');
    expect(variables).toContain('    INPUT_GITLAB-TOKEN: ${GITLAB_TOKEN:-$CI_JOB_TOKEN}');
    expect(variables).toContain('    INPUT_LLM-BASE-URL: $REDALERT_LLM_BASE_URL');
    expect(variables).toContain('    INPUT_LLM-API-KEY: $REDALERT_LLM_API_KEY');
    expect(variables).toContain('    INPUT_LLM-MODEL: $REDALERT_LLM_MODEL');
    expect(variables).toContain('    INPUT_PROVIDER: gitlab');
  });

  it('maps REDALERT_FAIL_ON to INPUT_FAIL-ON', () => {
    expect(blockLines('variables')).toContain('    INPUT_FAIL-ON: $REDALERT_FAIL_ON');
  });

  it('maps REDALERT_LANGUAGE to INPUT_LANGUAGE with an auto default', () => {
    expect(blockLines('variables')).toContain(
      '    INPUT_LANGUAGE: ${REDALERT_LANGUAGE:-auto}',
    );
  });

  it('runs the bundled entrypoint from the cloned v1 action', () => {
    expect(blockLines('script')).toEqual(['    - node redalert-action/dist/index.js']);
    expect(blockLines('before_script')).toContain(
      '    - git clone --depth 1 --branch v1 https://github.com/redalertbotai/red-alert-bot-action.git redalert-action',
    );
  });

  it('never references the GitLab token inside script:', () => {
    const script = blockLines('script');
    for (const line of script) {
      expect(line).not.toMatch(/GITLAB[-_]TOKEN/);
      expect(line).not.toMatch(/CI_JOB_TOKEN/);
    }
  });
});
