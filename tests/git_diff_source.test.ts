import { describe, expect, it, vi, beforeEach } from 'vitest';
import { getExecOutput } from '@actions/exec';
import { ExecDiffSource } from '../src/git/git_diff_source.js';
import { ActionError, ActionErrorCode } from '../src/domain/errors.js';

vi.mock('@actions/exec', () => ({ getExecOutput: vi.fn() }));

const mockedExec = vi.mocked(getExecOutput);
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

describe('ExecDiffSource', () => {
  beforeEach(() => {
    mockedExec.mockReset();
  });

  it('runs git diff with the expected arguments and returns stdout', async () => {
    const diff = 'diff --git a/x b/x\n+added\n';
    mockedExec.mockResolvedValue({ exitCode: 0, stdout: diff, stderr: '' });

    const result = await new ExecDiffSource().getDiff(BASE, HEAD);

    expect(result).toBe(diff);
    expect(mockedExec).toHaveBeenCalledWith(
      'git',
      ['diff', '--unified=3', '--no-color', '--no-ext-diff', BASE, HEAD],
      expect.objectContaining({ silent: true, ignoreReturnCode: true }),
    );
  });

  it('classifies "bad object" stderr as GIT_SHALLOW_CLONE with fetch-depth hint', async () => {
    mockedExec.mockResolvedValue({ exitCode: 128, stdout: '', stderr: `fatal: bad object ${BASE}` });

    const promise = new ExecDiffSource().getDiff(BASE, HEAD);
    await expect(promise).rejects.toBeInstanceOf(ActionError);
    await expect(promise).rejects.toMatchObject({ code: ActionErrorCode.GIT_SHALLOW_CLONE });
    await expect(promise).rejects.toThrow(/fetch-depth: 0/);
  });

  it('classifies "unknown revision" stderr as GIT_SHALLOW_CLONE', async () => {
    mockedExec.mockResolvedValue({ exitCode: 128, stdout: '', stderr: 'fatal: ambiguous argument: unknown revision' });

    await expect(new ExecDiffSource().getDiff(BASE, HEAD)).rejects.toMatchObject({
      code: ActionErrorCode.GIT_SHALLOW_CLONE,
    });
  });

  it('throws a generic classified error on non-zero exit without leaking stderr or stdout', async () => {
    const secretDiff = 'SECRET_SOURCE_LINE';
    mockedExec.mockResolvedValue({ exitCode: 1, stdout: secretDiff, stderr: 'fatal: something else' });

    const promise = new ExecDiffSource().getDiff(BASE, HEAD);
    await expect(promise).rejects.toMatchObject({ code: ActionErrorCode.VALIDATION });
    const error = await promise.catch((e: unknown) => e);
    expect((error as Error).message).not.toContain(secretDiff);
    expect((error as Error).message).not.toContain('something else');
    expect((error as Error).message).toContain('exit code 1');
  });

  it('rejects option-like or empty SHAs before executing git', async () => {
    await expect(new ExecDiffSource().getDiff('--output=/tmp/x', HEAD)).rejects.toMatchObject({
      code: ActionErrorCode.MISSING_SHAS,
    });
    await expect(new ExecDiffSource().getDiff(BASE, '   ')).rejects.toMatchObject({
      code: ActionErrorCode.MISSING_SHAS,
    });
    expect(mockedExec).not.toHaveBeenCalled();
  });
});
