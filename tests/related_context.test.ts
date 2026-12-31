import { describe, expect, it } from 'vitest';
import {
  MAX_RELATED_CONTEXT_FILE_PATH_CHARS,
  MAX_RELATED_CONTEXT_ITEM_CHARS,
  MAX_RELATED_CONTEXT_ITEMS,
  MAX_RELATED_CONTEXT_SYMBOL_CHARS,
  MAX_RELATED_CONTEXT_TOTAL_CHARS,
  serializedRelatedContextChars,
  toAnalysisRelatedContext,
  toAnalysisRelatedContextItem,
} from '../src/domain/related_context';
import type { RelatedContextItem } from '../src/domain/models';

function relatedItem(overrides: Partial<RelatedContextItem> = {}): RelatedContextItem {
  return {
    file: 'src/service/user.ts',
    startLine: 10,
    endLine: 24,
    symbol: 'findUser',
    relation: 'definition',
    snippet: 'export function findUser(id: string) {}',
    ...overrides,
  };
}

describe('related_context constants', () => {
  it('exposes the documented caps', () => {
    expect(MAX_RELATED_CONTEXT_ITEMS).toBe(100);
    expect(MAX_RELATED_CONTEXT_TOTAL_CHARS).toBe(100_000);
    expect(MAX_RELATED_CONTEXT_ITEM_CHARS).toBe(15_000);
    expect(MAX_RELATED_CONTEXT_FILE_PATH_CHARS).toBe(500);
    expect(MAX_RELATED_CONTEXT_SYMBOL_CHARS).toBe(256);
  });
});

describe('toAnalysisRelatedContextItem', () => {
  it('projects a full item to the wire shape', () => {
    expect(toAnalysisRelatedContextItem(relatedItem())).toEqual({
      filePath: 'src/service/user.ts',
      symbol: 'findUser',
      startLine: 10,
      content: 'export function findUser(id: string) {}',
    });
  });

  it('omits symbol and startLine when empty or zero', () => {
    const mapped = toAnalysisRelatedContextItem(relatedItem({ symbol: '  ', startLine: 0 }));
    expect(mapped).toEqual({
      filePath: 'src/service/user.ts',
      content: 'export function findUser(id: string) {}',
    });
    expect(mapped).not.toHaveProperty('symbol');
    expect(mapped).not.toHaveProperty('startLine');
  });

  it('trims the path and symbol', () => {
    const mapped = toAnalysisRelatedContextItem(
      relatedItem({ file: '  src/a.ts  ', symbol: '  foo  ' }),
    );
    expect(mapped?.filePath).toBe('src/a.ts');
    expect(mapped?.symbol).toBe('foo');
  });

  it('caps the path and symbol lengths', () => {
    const mapped = toAnalysisRelatedContextItem(
      relatedItem({ file: 'x'.repeat(1_000), symbol: 'y'.repeat(1_000) }),
    );
    expect(mapped?.filePath).toHaveLength(MAX_RELATED_CONTEXT_FILE_PATH_CHARS);
    expect(mapped?.symbol).toHaveLength(MAX_RELATED_CONTEXT_SYMBOL_CHARS);
  });

  it('caps content at the default item cap', () => {
    const mapped = toAnalysisRelatedContextItem(relatedItem({ snippet: 'x'.repeat(20_000) }));
    expect(mapped?.content).toHaveLength(MAX_RELATED_CONTEXT_ITEM_CHARS);
  });

  it('honors a custom item cap', () => {
    const mapped = toAnalysisRelatedContextItem(relatedItem({ snippet: 'x'.repeat(100) }), 40);
    expect(mapped?.content).toHaveLength(40);
  });

  it('returns null for empty path or blank content', () => {
    expect(toAnalysisRelatedContextItem(relatedItem({ file: '   ' }))).toBeNull();
    expect(toAnalysisRelatedContextItem(relatedItem({ snippet: '   \n\t ' }))).toBeNull();
  });

  it('keeps manifest items without symbol/startLine', () => {
    const mapped = toAnalysisRelatedContextItem(
      relatedItem({ file: 'pyproject.toml', symbol: '', startLine: 0, snippet: 'fastapi' }),
    );
    expect(mapped).toEqual({ filePath: 'pyproject.toml', content: 'fastapi' });
  });
});

describe('toAnalysisRelatedContext', () => {
  it('returns an empty array for empty input', () => {
    expect(toAnalysisRelatedContext([])).toEqual([]);
  });

  it('caps the item count at the default maximum', () => {
    const items = Array.from({ length: 105 }, (_, index) => relatedItem({ file: `F${String(index)}.ts` }));
    expect(toAnalysisRelatedContext(items)).toHaveLength(MAX_RELATED_CONTEXT_ITEMS);
  });

  it('caps the combined content chars at the default total', () => {
    const items = Array.from({ length: 11 }, (_, index) =>
      relatedItem({ file: `F${String(index)}.ts`, snippet: 'x'.repeat(10_000) }),
    );
    expect(toAnalysisRelatedContext(items)).toHaveLength(10);
  });

  it('honors explicit limits', () => {
    const items = Array.from({ length: 5 }, (_, index) =>
      relatedItem({ file: `F${String(index)}.ts`, snippet: 'x'.repeat(100) }),
    );
    expect(toAnalysisRelatedContext(items, { maxItems: 2, maxTotalChars: 100_000 })).toHaveLength(2);
    expect(toAnalysisRelatedContext(items, { maxItems: 10, maxTotalChars: 250 })).toHaveLength(2);
  });

  it('skips invalid items without consuming the item cap', () => {
    const items = [
      relatedItem({ file: '' }),
      relatedItem({ file: 'ok.ts', snippet: '   ' }),
      relatedItem({ file: 'good.ts' }),
    ];
    const mapped = toAnalysisRelatedContext(items, { maxItems: 1, maxTotalChars: 100_000 });
    expect(mapped).toHaveLength(1);
    expect(mapped[0]?.filePath).toBe('good.ts');
  });
});

describe('serializedRelatedContextChars', () => {
  it('returns 0 for an empty list', () => {
    expect(serializedRelatedContextChars([])).toBe(0);
  });

  it('returns 0 when every item is dropped', () => {
    expect(serializedRelatedContextChars([relatedItem({ file: '  ' })])).toBe(0);
  });

  it('equals JSON.stringify of the wire items, including the envelope', () => {
    const items = [relatedItem(), relatedItem({ file: 'pyproject.toml', symbol: '', startLine: 0, snippet: 'fastapi' })];
    const wire = toAnalysisRelatedContext(items);
    expect(serializedRelatedContextChars(items)).toBe(JSON.stringify(wire).length);
    expect(serializedRelatedContextChars(items)).toBeGreaterThan(
      wire.reduce((sum, item) => sum + item.content.length, 0),
    );
  });

  it('measures the single-item envelope', () => {
    const item = relatedItem({ snippet: 'abc' });
    const wire = toAnalysisRelatedContext([item]);
    expect(serializedRelatedContextChars([item])).toBe(JSON.stringify(wire).length);
    expect(serializedRelatedContextChars([item])).toBe(JSON.stringify([{ filePath: 'src/service/user.ts', symbol: 'findUser', startLine: 10, content: 'abc' }]).length);
  });

  it('applies the default 15k item cap when measuring', () => {
    const item = relatedItem({ snippet: 'x'.repeat(20_000) });
    const expected = JSON.stringify(toAnalysisRelatedContext([item])).length;
    expect(serializedRelatedContextChars([item])).toBe(expected);
  });
});
