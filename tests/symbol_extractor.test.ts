import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractSymbols } from '../src/context/symbol_extractor';

function loadFixture(name: string): string {
  return readFileSync(resolve(process.cwd(), 'tests/fixtures/context', name), 'utf8');
}

function namesOf(symbols: readonly { readonly name: string }[]): string[] {
  return symbols.map((symbol) => symbol.name);
}

describe('extractSymbols: TypeScript / JavaScript', () => {
  const result = extractSymbols('src/user_service.ts', loadFixture('sample.ts.txt'));

  it('detects top-level declarations (functions, classes, interfaces, types, enums, const/let arrows)', () => {
    const names = namesOf(result.definedSymbols);
    expect(names).toEqual(
      expect.arrayContaining(['UserRecord', 'UserId', 'UserRole', 'UserService', 'buildReport', 'computeTotal', 'sharedState']),
    );
  });

  it('detects class methods declared with an indented signature', () => {
    const names = namesOf(result.definedSymbols);
    expect(names).toEqual(expect.arrayContaining(['findUser', 'validateInput']));
  });

  it('never reports ignored keywords such as `if` or `constructor` as definitions', () => {
    const names = namesOf(result.definedSymbols);
    expect(names).not.toContain('if');
    expect(names).not.toContain('constructor');
  });

  it('ignores declarations inside line comments', () => {
    expect(namesOf(result.definedSymbols)).not.toContain('commentedOut');
  });

  it('records 1-based line numbers for declarations', () => {
    const buildReport = result.definedSymbols.find((symbol) => symbol.name === 'buildReport');
    expect(buildReport?.line).toBe(
      loadFixture('sample.ts.txt').split('\n').findIndex((line) => line.includes('function buildReport')) + 1,
    );
  });

  it('exposes relative-import bindings as referenced symbols and skips package imports', () => {
    expect(result.referencedSymbols).toEqual(expect.arrayContaining(['helperFn', 'Config', 'logger', 'formatOutput']));
    expect(result.referencedSymbols).not.toContain('axios');
    expect(result.referencedSymbols).not.toContain('parseOptions');
  });

  it('records call-like occurrences as referenced symbols', () => {
    expect(result.referencedSymbols).toEqual(expect.arrayContaining(['info', 'reduce']));
  });

  it('does not mark TypeScript declarations as handlers', () => {
    expect(result.definedSymbols.some((symbol) => symbol.handler === true)).toBe(false);
  });
});

describe('extractSymbols: Python', () => {
  const result = extractSymbols('app/accounts.py', loadFixture('sample.py'));

  it('detects classes, sync functions and async methods', () => {
    const names = namesOf(result.definedSymbols);
    expect(names).toEqual(expect.arrayContaining(['AccountManager', 'fetch_account', 'build_account_record']));
  });

  it('ignores commented-out definitions', () => {
    expect(namesOf(result.definedSymbols)).not.toContain('commented_out');
  });

  it('records calls as referenced symbols', () => {
    expect(result.referencedSymbols).toEqual(expect.arrayContaining(['normalize_value', 'build_account_record']));
  });
});

describe('extractSymbols: Java (Spring handlers)', () => {
  const result = extractSymbols('src/main/java/OrderController.java', loadFixture('Controller.java'));

  it('detects the class and its methods', () => {
    const names = namesOf(result.definedSymbols);
    expect(names).toEqual(expect.arrayContaining(['OrderController', 'getOrder', 'createOrder', 'internalHelper']));
  });

  it('marks methods annotated with Spring mapping annotations as handlers', () => {
    const getOrder = result.definedSymbols.find((symbol) => symbol.name === 'getOrder');
    const createOrder = result.definedSymbols.find((symbol) => symbol.name === 'createOrder');
    expect(getOrder?.handler).toBe(true);
    expect(createOrder?.handler).toBe(true);
  });

  it('does not mark non-annotated methods as handlers', () => {
    const internalHelper = result.definedSymbols.find((symbol) => symbol.name === 'internalHelper');
    expect(internalHelper).toBeDefined();
    expect(internalHelper?.handler).toBeUndefined();
  });

  it('records method calls as referenced symbols', () => {
    expect(result.referencedSymbols).toEqual(expect.arrayContaining(['findOrder', 'saveOrder', 'validateOrder']));
  });
});

describe('extractSymbols: Kotlin', () => {
  const result = extractSymbols('src/main/kotlin/handlers.kt', loadFixture('handlers.kt'));

  it('detects classes and fun declarations', () => {
    const names = namesOf(result.definedSymbols);
    expect(names).toEqual(expect.arrayContaining(['PaymentHandler', 'processPayment', 'chargeCustomer']));
  });

  it('records calls as referenced symbols', () => {
    expect(result.referencedSymbols).toEqual(expect.arrayContaining(['chargeCustomer', 'charge']));
  });
});

describe('extractSymbols: Go', () => {
  const result = extractSymbols('server/server.go', loadFixture('server.go'));

  it('detects types, plain functions and receiver methods', () => {
    const names = namesOf(result.definedSymbols);
    expect(names).toEqual(expect.arrayContaining(['RequestRouter', 'NewRouter', 'HandleRequest', 'lookupRoute']));
  });

  it('records calls (including package-qualified ones) as referenced symbols', () => {
    expect(result.referencedSymbols).toEqual(expect.arrayContaining(['lookupRoute', 'Println']));
  });
});

describe('extractSymbols: general rules', () => {
  it('returns an empty result for unsupported extensions', () => {
    expect(extractSymbols('docs/readme.md', 'function helloWorld() {}')).toEqual({
      definedSymbols: [],
      referencedSymbols: [],
    });
  });

  it('treats extensions case-insensitively', () => {
    const result = extractSymbols('src/Upper.TS', 'export function computeValue() {}');
    expect(namesOf(result.definedSymbols)).toEqual(['computeValue']);
  });

  it('deduplicates declarations by name, keeping the first occurrence', () => {
    const content = ['function duplicateName() {', '}', 'function duplicateName() {', '}'].join('\n');
    const result = extractSymbols('src/dup.ts', content);
    expect(result.definedSymbols).toEqual([{ name: 'duplicateName', line: 1 }]);
  });

  it('drops names shorter than four characters', () => {
    const result = extractSymbols('src/short.ts', 'const abc = 1;\nconst longer = 2;\nfunction ab() {}');
    expect(namesOf(result.definedSymbols)).toEqual(['longer']);
  });

  it('ignores control-flow keywords that look like calls', () => {
    const result = extractSymbols('src/flow.ts', 'while (running) {\n  doWork();\n}');
    expect(result.referencedSymbols).not.toContain('while');
    expect(result.referencedSymbols).toContain('doWork');
  });

  it('handles CRLF line endings', () => {
    const result = extractSymbols('src/crlf.ts', 'function alphaTask() {\r\n}\r\n');
    expect(result.definedSymbols).toEqual([{ name: 'alphaTask', line: 1 }]);
  });

  it('does not reference package imports that are not relative', () => {
    const result = extractSymbols('src/react_view.ts', "import { useState } from 'react';");
    expect(result.referencedSymbols).not.toContain('useState');
  });
});
