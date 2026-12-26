import { describe, expect, it } from 'vitest';
import { buildReviewBody, planReview, type PlannerInput } from '../src/domain/review_planner';
import { MAX_FINDING_FIELD_CHARS, sanitizeFindingField } from '../src/domain/finding_text';
import type { DiffFile, ExistingThread, Finding } from '../src/domain/models';

function diffFile(path: string, validNewLines: readonly number[]): DiffFile {
  return {
    path,
    isBinary: false,
    isNew: false,
    isDeleted: false,
    isRenamed: false,
    hunks: [],
    validNewLines: new Set(validNewLines),
    tier: 'source',
    rawText: '',
  };
}

function finding(overrides: Partial<Finding> & { fingerprint: string }): Finding {
  return {
    severity: 'HIGH',
    file: 'src/app.ts',
    line: 10,
    title: 'SQL injection',
    active: true,
    ...overrides,
  };
}

function thread(overrides: Partial<ExistingThread> & { fingerprint: string }): ExistingThread {
  return {
    resolved: false,
    bodySummary: 'bot finding',
    file: 'src/app.ts',
    line: 10,
    ...overrides,
  };
}

function baseInput(overrides: Partial<PlannerInput> = {}): PlannerInput {
  return {
    findings: [],
    existingThreads: [],
    files: [diffFile('src/app.ts', [10, 11, 12])],
    maxInlineComments: 20,
    autoResolve: true,
    failOn: 'high',
    headSha: 'abc1234def5678',
    ...overrides,
  };
}

describe('planReview classification', () => {
  it('posts an inline comment for an active finding on a valid new line', () => {
    const plan = planReview(baseInput({ findings: [finding({ fingerprint: 'fp-1' })] }));

    expect(plan.inlineComments).toHaveLength(1);
    const [comment] = plan.inlineComments;
    expect(comment).toMatchObject({ path: 'src/app.ts', line: 10, side: 'RIGHT', fingerprint: 'fp-1' });
    expect(comment?.body).toContain('<!-- rca-finding: fp-1 -->');
    expect(plan.hasChanges).toBe(true);
  });

  it('skips an active finding that already has an open thread with the same fingerprint', () => {
    const plan = planReview(
      baseInput({
        findings: [finding({ fingerprint: 'fp-1' })],
        existingThreads: [thread({ fingerprint: 'fp-1' })],
      }),
    );

    expect(plan.inlineComments).toEqual([]);
    expect(plan.duplicatesSkipped).toEqual(['fp-1']);
    expect(plan.hasChanges).toBe(false);
  });

  it('re-posts a finding whose previous thread was already resolved', () => {
    const plan = planReview(
      baseInput({
        findings: [finding({ fingerprint: 'fp-1' })],
        existingThreads: [thread({ fingerprint: 'fp-1', resolved: true })],
      }),
    );

    expect(plan.inlineComments.map((c) => c.fingerprint)).toEqual(['fp-1']);
    expect(plan.duplicatesSkipped).toEqual([]);
  });

  it('routes a line outside validNewLines to outOfDiffFindings, never inline', () => {
    const outside = finding({ fingerprint: 'fp-out', line: 99 });
    const plan = planReview(baseInput({ findings: [outside] }));

    expect(plan.inlineComments).toEqual([]);
    expect(plan.outOfDiffFindings).toEqual([outside]);
    expect(plan.hasChanges).toBe(true);
  });

  it('routes a finding whose file is missing from the diff to outOfDiffFindings', () => {
    const missing = finding({ fingerprint: 'fp-missing', file: 'src/other.ts' });
    const plan = planReview(baseInput({ findings: [missing] }));

    expect(plan.inlineComments).toEqual([]);
    expect(plan.outOfDiffFindings).toEqual([missing]);
  });

  it('routes a finding without file or line to outOfDiffFindings', () => {
    const general: Finding = {
      fingerprint: 'fp-general',
      severity: 'HIGH',
      title: 'General finding',
      active: true,
    };
    const plan = planReview(baseInput({ findings: [general] }));

    expect(plan.outOfDiffFindings).toEqual([general]);
  });

  it('moves findings beyond maxInlineComments to overflowToSummary', () => {
    const plan = planReview(
      baseInput({
        findings: [
          finding({ fingerprint: 'fp-a', line: 10 }),
          finding({ fingerprint: 'fp-b', line: 11 }),
          finding({ fingerprint: 'fp-c', line: 12 }),
        ],
        maxInlineComments: 2,
      }),
    );

    expect(plan.inlineComments.map((c) => c.fingerprint)).toEqual(['fp-a', 'fp-b']);
    expect(plan.overflowToSummary).toEqual(['fp-c']);
    // TechSpec §3.2: overflow findings also go into the review body.
    expect(plan.outOfDiffFindings.map((f) => f.fingerprint)).toEqual(['fp-c']);
    expect(plan.hasChanges).toBe(true);
  });

  it('keeps the first occurrence when a fingerprint repeats in the analysis', () => {
    const plan = planReview(
      baseInput({
        findings: [finding({ fingerprint: 'fp-1', line: 10 }), finding({ fingerprint: 'fp-1', line: 11 })],
      }),
    );

    expect(plan.inlineComments).toHaveLength(1);
    expect(plan.inlineComments[0]?.line).toBe(10);
  });

  it('ignores inactive findings when posting inline comments', () => {
    const plan = planReview(baseInput({ findings: [finding({ fingerprint: 'fp-1', active: false })] }));

    expect(plan.inlineComments).toEqual([]);
    expect(plan.outOfDiffFindings).toEqual([]);
    expect(plan.hasChanges).toBe(false);
  });
});

describe('planReview auto-resolve', () => {
  it('resolves an open thread whose finding is no longer active when autoResolve is on', () => {
    const stale = thread({ fingerprint: 'fp-gone' });
    const plan = planReview(baseInput({ existingThreads: [stale], autoResolve: true }));

    expect(plan.toResolve).toEqual([stale]);
    expect(plan.hasChanges).toBe(true);
  });

  it('resolves an open thread whose finding is inactive when autoResolve is on', () => {
    const stale = thread({ fingerprint: 'fp-1' });
    const plan = planReview(
      baseInput({ findings: [finding({ fingerprint: 'fp-1', active: false })], existingThreads: [stale] }),
    );

    expect(plan.toResolve).toEqual([stale]);
  });

  it('keeps open threads untouched when autoResolve is off', () => {
    const plan = planReview(
      baseInput({ existingThreads: [thread({ fingerprint: 'fp-gone' })], autoResolve: false }),
    );

    expect(plan.toResolve).toEqual([]);
    expect(plan.hasChanges).toBe(false);
  });

  it('never resolves a thread that is already resolved', () => {
    const plan = planReview(
      baseInput({ existingThreads: [thread({ fingerprint: 'fp-gone', resolved: true })], autoResolve: true }),
    );

    expect(plan.toResolve).toEqual([]);
  });

  it('retains an open thread when an active finding still targets the same file and line', () => {
    const stale = thread({
      fingerprint: 'fp-old',
      file: 'src/app.ts',
      line: 10,
      ruleId: 'SEC-OTHER',
    });
    const replacement = finding({
      fingerprint: 'fp-new',
      file: 'src/app.ts',
      line: 10,
      ruleId: 'SEC-OTHER',
    });
    const plan = planReview(baseInput({ findings: [replacement], existingThreads: [stale] }));

    expect(plan.toResolve).toEqual([]);
    expect(plan.retainedThreads).toEqual([stale]);
    expect(plan.inlineComments.map((c) => c.fingerprint)).toEqual(['fp-new']);
  });

  it('retains an open thread when a replacement finding shares file and ruleId after a line move', () => {
    const stale = thread({
      fingerprint: 'fp-old',
      file: 'src/app.ts',
      line: 10,
      ruleId: 'SEC-OTHER',
    });
    const replacement = finding({
      fingerprint: 'fp-new',
      file: 'src/app.ts',
      line: 12,
      ruleId: 'SEC-OTHER',
    });
    const plan = planReview(baseInput({ findings: [replacement], existingThreads: [stale] }));

    expect(plan.toResolve).toEqual([]);
    expect(plan.retainedThreads).toEqual([stale]);
  });

  it('still resolves a thread when the only active finding targets another file', () => {
    const stale = thread({
      fingerprint: 'fp-old',
      file: 'src/app.ts',
      line: 10,
      ruleId: 'SEC-OTHER',
    });
    const other = finding({
      fingerprint: 'fp-new',
      file: 'src/other.ts',
      line: 10,
      ruleId: 'SEC-OTHER',
    });
    const plan = planReview(baseInput({ findings: [other], existingThreads: [stale] }));

    expect(plan.toResolve).toEqual([stale]);
    expect(plan.retainedThreads).toEqual([]);
  });
});

describe('planReview verdict', () => {
  it('requests changes when an active finding reaches the fail-on threshold', () => {
    const plan = planReview(
      baseInput({ findings: [finding({ fingerprint: 'fp-1', severity: 'HIGH' })], failOn: 'high' }),
    );

    expect(plan.decision).toBe('REQUEST_CHANGES');
  });

  it('comments when active findings exist but all sit below the threshold', () => {
    const plan = planReview(
      baseInput({ findings: [finding({ fingerprint: 'fp-1', severity: 'LOW' })], failOn: 'high' }),
    );

    expect(plan.decision).toBe('COMMENT');
  });

  it('approves when there are no active findings', () => {
    const plan = planReview(baseInput({ findings: [finding({ fingerprint: 'fp-1', active: false })] }));

    expect(plan.decision).toBe('APPROVE');
  });

  it('never requests changes when failOn is none, even for critical findings', () => {
    const plan = planReview(
      baseInput({ findings: [finding({ fingerprint: 'fp-1', severity: 'CRITICAL' })], failOn: 'none' }),
    );

    expect(plan.decision).toBe('COMMENT');
  });

  it('counts duplicates toward the verdict because they are still active', () => {
    const plan = planReview(
      baseInput({
        findings: [finding({ fingerprint: 'fp-1', severity: 'CRITICAL' })],
        existingThreads: [thread({ fingerprint: 'fp-1' })],
        failOn: 'critical',
      }),
    );

    expect(plan.inlineComments).toEqual([]);
    expect(plan.decision).toBe('REQUEST_CHANGES');
  });
});

describe('planReview idempotency', () => {
  it('reports hasChanges=false on an identical re-run with open threads and no new findings', () => {
    const input = baseInput({
      findings: [finding({ fingerprint: 'fp-1' })],
      existingThreads: [thread({ fingerprint: 'fp-1' })],
    });

    const plan = planReview(input);

    expect(plan.inlineComments).toEqual([]);
    expect(plan.toResolve).toEqual([]);
    expect(plan.hasChanges).toBe(false);
  });

  it('is deterministic: identical input yields an identical plan', () => {
    const input = baseInput({
      findings: [
        finding({ fingerprint: 'fp-a', line: 10 }),
        finding({ fingerprint: 'fp-b', line: 99 }),
        finding({ fingerprint: 'fp-c', line: 11 }),
      ],
      existingThreads: [thread({ fingerprint: 'fp-z' })],
    });

    expect(planReview(input)).toEqual(planReview(input));
  });

  it('does not mutate its input', () => {
    const findings = [finding({ fingerprint: 'fp-1' })];
    const threads = [thread({ fingerprint: 'fp-gone' })];
    const snapshot = JSON.stringify({ findings, threads });

    planReview(baseInput({ findings, existingThreads: threads }));

    expect(JSON.stringify({ findings, threads })).toBe(snapshot);
  });
});

describe('buildReviewBody', () => {
  it('includes each finding with its hidden fingerprint anchor', () => {
    const body = buildReviewBody([finding({ fingerprint: 'fp-out', line: 99, description: 'Attack vector' })]);

    expect(body).toContain('SQL injection');
    expect(body).toContain('Attack vector');
    expect(body).toContain('<!-- rca-finding: fp-out -->');
  });

  it('appends the analysis footer and strips unsafe characters from the uuid', () => {
    const body = buildReviewBody([finding({ fingerprint: 'fp-1' })], 'uuid-1234<script>');

    expect(body).toContain('_Analysis: uuid-1234script_');
  });

  it('stays below 60,000 characters even with very large findings', () => {
    const huge = 'x'.repeat(5_000);
    const findings = Array.from({ length: 500 }, (_, index) =>
      finding({ fingerprint: `fp-${index}`, description: huge, recommendation: huge }),
    );

    const body = buildReviewBody(findings, 'a'.repeat(500));

    expect(body.length).toBeLessThan(60_000);
    expect(body).toContain('additional finding(s) omitted');
  });

  it('is deterministic for identical input', () => {
    const findings = [finding({ fingerprint: 'fp-1' }), finding({ fingerprint: 'fp-2', line: 99 })];

    expect(buildReviewBody(findings, 'uuid-1')).toBe(buildReviewBody(findings, 'uuid-1'));
  });
});

describe('planReview overflow', () => {
  it('does not flag hasChanges when the only pending output is overflow to the summary', () => {
    const plan = planReview(
      baseInput({
        files: [diffFile('src/a.ts', [1])],
        findings: [finding({ fingerprint: 'fp-over', file: 'src/a.ts', line: 1 })],
        existingThreads: [],
        maxInlineComments: 0,
      }),
    );

    expect(plan.overflowToSummary).toEqual(['fp-over']);
    expect(plan.inlineComments).toEqual([]);
    expect(plan.outOfDiffFindings.map((f) => f.fingerprint)).toEqual(['fp-over']);
    expect(plan.hasChanges).toBe(false);
  });
});

/** Returns the single inline body planReview produces for `f`. */
function inlineBody(f: Finding): string {
  const plan = planReview(baseInput({ findings: [f] }));
  const [comment] = plan.inlineComments;
  if (comment === undefined) {
    throw new Error('expected an inline comment');
  }
  return comment.body;
}

describe('buildInlineBody impact', () => {
  it('renders Impact between the description and the recommendation', () => {
    const body = inlineBody(
      finding({
        fingerprint: 'fp-1',
        description: 'Unsanitized input reaches the query builder',
        impact: 'Remote attackers can read arbitrary rows',
        recommendation: 'Use parameterized queries',
      }),
    );

    expect(body).toBe(
      [
        '**[HIGH] SQL injection**',
        '',
        'Unsanitized input reaches the query builder',
        '',
        'Impact: Remote attackers can read arbitrary rows',
        '',
        'Recommendation: Use parameterized queries',
        '',
        '<!-- rca-finding: fp-1 -->',
      ].join('\n'),
    );
  });

  it('renders Impact with only a description present', () => {
    const body = inlineBody(
      finding({ fingerprint: 'fp-1', description: 'desc', impact: 'impact here' }),
    );

    expect(body).toContain('desc\n\nImpact: impact here\n\n<!-- rca-finding: fp-1 -->');
  });

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['whitespace', '   '],
  ])('renders a legacy-identical body when impact is %s', (_label, impact) => {
    const withoutImpact = inlineBody(
      finding({ fingerprint: 'fp-1', description: 'desc', recommendation: 'fix it' }),
    );
    const withImpact =
      impact === undefined
        ? inlineBody(finding({ fingerprint: 'fp-1', description: 'desc', recommendation: 'fix it' }))
        : inlineBody(
            finding({ fingerprint: 'fp-1', description: 'desc', recommendation: 'fix it', impact }),
          );

    expect(withImpact).toBe(withoutImpact);
    expect(withImpact).not.toContain('Impact:');
  });

  it('has no extra block when impact is absent and no description exists', () => {
    const body = inlineBody(finding({ fingerprint: 'fp-1' }));

    expect(body).toBe('**[HIGH] SQL injection**\n\n<!-- rca-finding: fp-1 -->');
  });

  it('truncates a long impact to MAX_FINDING_FIELD_CHARS with a trailing ellipsis', () => {
    const longImpact = 'i'.repeat(MAX_FINDING_FIELD_CHARS + 500);
    const body = inlineBody(finding({ fingerprint: 'fp-1', impact: longImpact }));

    const expected = sanitizeFindingField(longImpact);
    expect(expected.length).toBe(MAX_FINDING_FIELD_CHARS);
    expect(expected.endsWith('...')).toBe(true);
    expect(body).toContain(`Impact: ${expected}`);
  });

  it('neutralizes backticks, HTML comments and control chars in every field', () => {
    const dangerous = 'a`b<!--c-->d\u0007e';
    const body = inlineBody(
      finding({
        fingerprint: 'fp-1',
        title: dangerous,
        description: dangerous,
        impact: dangerous,
        recommendation: dangerous,
      }),
    );

    const safe = sanitizeFindingField(dangerous);
    expect(safe).toBe("a'bcde");
    expect(body).not.toContain('`');
    expect(body).not.toContain('<!--c-->');
    expect(body).not.toContain('\u0007');
    expect(body).toContain(`**[HIGH] ${safe}**`);
    expect(body).toContain(`\n\n${safe}\n\n`);
    expect(body).toContain(`Impact: ${safe}`);
    expect(body).toContain(`Recommendation: ${safe}`);
  });

  it('keeps the hidden fingerprint marker as the final line', () => {
    const body = inlineBody(
      finding({ fingerprint: 'fp-1', impact: 'x', ruleId: 'SEC-SQLI' }),
    );

    expect(body.split('\n').at(-1)).toBe('<!-- rca-finding: fp-1 ruleId=SEC-SQLI -->');
  });
});

describe('buildReviewBody impact', () => {
  it('appends Impact after the fingerprint marker when present', () => {
    const body = buildReviewBody([
      finding({
        fingerprint: 'fp-out',
        line: 99,
        description: 'desc',
        recommendation: 'fix',
        impact: 'data loss',
      }),
    ]);

    const block = [
      '- **[HIGH] SQL injection** (`src/app.ts:99`)',
      '  desc',
      '  Recommendation: fix',
      '  <!-- rca-finding: fp-out -->',
      '  Impact: data loss',
    ].join('\n');
    expect(body).toContain(block);
  });

  it('does not add an Impact line when impact is absent', () => {
    const body = buildReviewBody([
      finding({ fingerprint: 'fp-out', line: 99, description: 'desc', recommendation: 'fix' }),
    ]);

    expect(body).not.toContain('Impact:');
    const lastLine = body.split('\n').at(-1);
    expect(lastLine).toBe('  <!-- rca-finding: fp-out -->');
  });

  it.each(['', '   '])('does not add an Impact line for empty/whitespace impact (%j)', (impact) => {
    const body = buildReviewBody([
      finding({ fingerprint: 'fp-out', line: 99, description: 'desc', impact }),
    ]);

    expect(body).not.toContain('Impact:');
  });

  it('sanitizes and truncates Impact in the review body', () => {
    const dangerousImpact = `${'z'.repeat(MAX_FINDING_FIELD_CHARS + 10)}\`<!--x-->`;
    const body = buildReviewBody([finding({ fingerprint: 'fp-out', line: 99, impact: dangerousImpact })]);

    expect(body).toContain(`  Impact: ${sanitizeFindingField(dangerousImpact)}`);
    expect(body).not.toContain('<!--x-->');
  });

  it('preserves the analysis footer and budget while adding Impact', () => {
    const body = buildReviewBody(
      [finding({ fingerprint: 'fp-out', line: 99, impact: 'impact' })],
      'uuid-42',
    );

    expect(body).toContain('_Analysis: uuid-42_');
    expect(body).toContain('  Impact: impact');
  });
});

describe('planReview decision/dedupe unaffected by impact', () => {
  it('keeps decision, dedupe and resolve identical with or without impact', () => {
    const withImpact = planReview(
      baseInput({
        findings: [finding({ fingerprint: 'fp-1', severity: 'CRITICAL', impact: 'boom' })],
        existingThreads: [thread({ fingerprint: 'fp-gone' })],
        failOn: 'critical',
      }),
    );
    const withoutImpact = planReview(
      baseInput({
        findings: [finding({ fingerprint: 'fp-1', severity: 'CRITICAL' })],
        existingThreads: [thread({ fingerprint: 'fp-gone' })],
        failOn: 'critical',
      }),
    );

    expect(withImpact.decision).toBe(withoutImpact.decision);
    expect(withImpact.decision).toBe('REQUEST_CHANGES');
    expect(withImpact.duplicatesSkipped).toEqual(withoutImpact.duplicatesSkipped);
    expect(withImpact.toResolve.map((t) => t.fingerprint)).toEqual(
      withoutImpact.toResolve.map((t) => t.fingerprint),
    );
    expect(withImpact.hasChanges).toBe(withoutImpact.hasChanges);
  });
});
