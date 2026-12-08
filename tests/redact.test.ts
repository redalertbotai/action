import { describe, expect, it } from 'vitest';
import { ActionError, ActionErrorCode } from '../src/domain/errors';
import { Redactor, redactError } from '../src/reporting/redact';

const SAAS = 'saas-key-1234567890';
const LLM = 'llm-key-abcdefghij';
const GITHUB = 'ghp_token_0987654321';

describe('Redactor', () => {
  it('replaces a secret inside an error message with ***', () => {
    const redactor = new Redactor([SAAS]);
    const message = `request failed with key ${SAAS} for tenant`;
    expect(redactor.redact(message)).toBe('request failed with key *** for tenant');
  });

  it('masks every occurrence of multiple secrets', () => {
    const redactor = new Redactor([SAAS, LLM, GITHUB]);
    const input = `${SAAS} | ${LLM} | ${GITHUB} | again ${SAAS}`;
    expect(redactor.redact(input)).toBe('*** | *** | *** | again ***');
  });

  it('leaves text unchanged when the secret is absent', () => {
    const redactor = new Redactor([SAAS, LLM]);
    const input = 'nothing sensitive here';
    expect(redactor.redact(input)).toBe(input);
  });

  it('ignores empty and short secrets so unrelated text is not masked', () => {
    const redactor = new Redactor(['', 'abc']);
    const input = 'abc and more abc text';
    expect(redactor.redact(input)).toBe(input);
  });

  it('masks a longer secret fully when a shorter secret is a substring of it', () => {
    const redactor = new Redactor(['secret-value', 'secret-value-extended']);
    expect(redactor.redact('token=secret-value-extended')).toBe('token=***');
  });
});

describe('redactError', () => {
  it('masks secrets present in the error message and stack', () => {
    const redactor = new Redactor([SAAS]);
    const error = new ActionError(ActionErrorCode.AUTH_FORBIDDEN, `bad key ${SAAS}`);
    const rendered = redactError(error, redactor);
    expect(rendered).not.toContain(SAAS);
    expect(rendered).toContain('***');
  });

  it('masks secrets in a plain thrown string', () => {
    const redactor = new Redactor([GITHUB]);
    expect(redactError(`oops ${GITHUB}`, redactor)).toBe('oops ***');
  });

  it('never leaks a secret in the stack trace of an Error', () => {
    const redactor = new Redactor([LLM]);
    const error = new Error(`llm ${LLM} rejected`);
    const rendered = redactError(error, redactor);
    expect(rendered).not.toContain(LLM);
  });
});
