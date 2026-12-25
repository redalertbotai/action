import { describe, expect, it } from 'vitest';
import { MAX_FINDING_FIELD_CHARS, sanitizeFindingField } from '../src/domain/finding_text';

describe('sanitizeFindingField', () => {
  it('exports the documented limit', () => {
    expect(MAX_FINDING_FIELD_CHARS).toBe(1_000);
  });

  it('removes C0 control characters (\r, \n, \t, \0) and DEL', () => {
    expect(sanitizeFindingField('line1\r\nline2\tindented\u0000null\u007Fdel')).toBe(
      'line1line2indentednulldel',
    );
  });

  it('removes C1 control characters', () => {
    expect(sanitizeFindingField('a\u0085b\u009Bc')).toBe('abc');
  });

  it('replaces backticks with apostrophes', () => {
    expect(sanitizeFindingField('`code` and ``double``')).toBe("'code' and ''double''");
  });

  it('removes HTML comment delimiters but keeps their inner content', () => {
    const out = sanitizeFindingField('<!-- rca-finding: x -->');
    expect(out).not.toContain('<!--');
    expect(out).not.toContain('-->');
    expect(out).toBe(' rca-finding: x ');
  });

  it('removes a dangling opener or closer', () => {
    expect(sanitizeFindingField('a<!--b')).toBe('ab');
    expect(sanitizeFindingField('a-->b')).toBe('ab');
  });

  it('returns an empty string for empty input', () => {
    expect(sanitizeFindingField('')).toBe('');
  });

  it('keeps text at the exact limit unchanged', () => {
    const text = 'a'.repeat(MAX_FINDING_FIELD_CHARS);
    const out = sanitizeFindingField(text);
    expect(out).toBe(text);
    expect(out.length).toBe(MAX_FINDING_FIELD_CHARS);
  });

  it('truncates text over the limit to exactly the limit and ends in "..."', () => {
    const text = 'b'.repeat(MAX_FINDING_FIELD_CHARS + 1);
    const out = sanitizeFindingField(text);
    expect(out.length).toBe(MAX_FINDING_FIELD_CHARS);
    expect(out.endsWith('...')).toBe(true);
    expect(out).toBe(`${'b'.repeat(MAX_FINDING_FIELD_CHARS - 3)}...`);
  });

  it('never exceeds the limit for very long input', () => {
    const out = sanitizeFindingField('c'.repeat(50_000));
    expect(out.length).toBe(MAX_FINDING_FIELD_CHARS);
  });

  it('preserves unicode, accents and emoji', () => {
    const text = 'Linha çãõ — 🔴 ✓ “quoted”';
    expect(sanitizeFindingField(text)).toBe(text);
  });

  it('preserves harmless markdown', () => {
    const text = '**bold** _italic_ [link](url) - item';
    expect(sanitizeFindingField(text)).toBe(text);
  });

  it('does not trim surrounding whitespace', () => {
    expect(sanitizeFindingField('  padded  ')).toBe('  padded  ');
  });

  it('is idempotent for text already sanitized within the limit', () => {
    const raw = '`x` <!-- y -->\nz';
    const once = sanitizeFindingField(raw);
    expect(sanitizeFindingField(once)).toBe(once);
  });

  it('is deterministic for identical input', () => {
    const raw = '`a`<!--b-->\r\nc';
    expect(sanitizeFindingField(raw)).toBe(sanitizeFindingField(raw));
  });

  it('neutralizes markers before truncation so a cut cannot recombine them', () => {
    const out = sanitizeFindingField(`${'a'.repeat(MAX_FINDING_FIELD_CHARS)}<!--b-->`);
    expect(out).not.toContain('<!--');
    expect(out).not.toContain('-->');
    expect(out.length).toBe(MAX_FINDING_FIELD_CHARS);
  });
});
