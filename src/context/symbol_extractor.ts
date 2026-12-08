/**
 * Lexical (regex-based) symbol extractor used by the call-graph slicer.
 * Pure: receives file content as a string and performs no I/O, no HTTP, no `@actions/*`.
 * Heuristics are intentionally conservative so that irrelevant symbols do not exhaust the context budget.
 */

export interface DefinedSymbol {
  readonly name: string;
  /** 1-based line of the declaration. */
  readonly line: number;
  /** Present (and `true`) when the declaration is annotated as an HTTP endpoint handler (e.g. Spring `@GetMapping`). */
  readonly handler?: true;
}

export interface SymbolExtraction {
  /** Declarations in source order, deduplicated by name (first declaration wins). */
  readonly definedSymbols: readonly DefinedSymbol[];
  /** Calls, instantiations and relative-import bindings in first-occurrence order, deduplicated. */
  readonly referencedSymbols: readonly string[];
}

type Language = 'ts' | 'python' | 'jvm' | 'go';

const MIN_SYMBOL_LENGTH = 4;

const IGNORED_NAMES: ReadonlySet<string> = new Set([
  'if', 'for', 'while', 'return', 'switch', 'catch', 'constructor', 'main', 'else', 'try',
  // Language keywords that look like calls (e.g. `function(`, `typeof(`, `await(`).
  'function', 'typeof', 'await', 'super', 'this', 'import', 'require', 'async', 'elif', 'func', 'with', 'when',
  'synchronized',
]);

const LANGUAGE_BY_EXTENSION: ReadonlyMap<string, Language> = new Map<string, Language>([
  ['.ts', 'ts'], ['.tsx', 'ts'], ['.js', 'ts'], ['.jsx', 'ts'], ['.mjs', 'ts'], ['.cjs', 'ts'],
  ['.py', 'python'],
  ['.java', 'jvm'], ['.kt', 'jvm'],
  ['.go', 'go'],
]);

const IDENT = '[A-Za-z_$][\\w$]*';

const TS_DEFINITION_PATTERNS: readonly RegExp[] = [
  new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?function\\b\\s*\\*?\\s*(${IDENT})`),
  new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?class\\s+(${IDENT})`),
  new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:const|let|var)\\s+(${IDENT})`),
  new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:const\\s+)?(?:interface|enum)\\s+(${IDENT})`),
  new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?type\\s+(${IDENT})\\s*(?:<[^>]*>\\s*)?=`),
];
/** Class/object methods declared with an indented signature ending in `{` on the same line. */
const TS_METHOD_PATTERN = new RegExp(
  `^\\s+(?:(?:public|private|protected|static|async|readonly|override|abstract|get|set)\\s+)*\\*?\\s*(${IDENT})\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?::\\s*[^{;=]+)?\\{\\s*$`,
);
const TS_IMPORT_PATTERN = /^\s*import\s+(?:type\s+)?([^'"]+?)\s+from\s+['"](\.{1,2}\/[^'"]*)['"]/;

const PYTHON_DEFINITION_PATTERNS: readonly RegExp[] = [
  new RegExp(`^\\s*(?:async\\s+)?def\\s+(${IDENT})\\s*\\(`),
  new RegExp(`^\\s*class\\s+(${IDENT})`),
];

const JVM_TYPE_PATTERN = new RegExp(
  `^\\s*(?:(?:public|private|protected|internal|abstract|final|static|open|sealed|data)\\s+)*(?:enum\\s+class|class|interface|enum)\\s+(${IDENT})`,
);
/** Java methods: at least one modifier is required to avoid matching plain call statements. */
const JAVA_METHOD_PATTERN = new RegExp(
  `^\\s*(?:@\\w+(?:\\([^)]*\\))?\\s*)*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default)\\s+)+(?:<[^>]+>\\s+)?[\\w$<>\\[\\],?.\\s]+?\\s+(${IDENT})\\s*\\(`,
);
const KOTLIN_FUN_PATTERN = new RegExp(
  `^\\s*(?:(?:public|private|protected|internal|override|suspend|inline|open|final|abstract|operator)\\s+)*fun\\s+(?:<[^>]+>\\s+)?(?:${IDENT}\\.)?(${IDENT})\\s*\\(`,
);
const JVM_HANDLER_ANNOTATION = /^\s*@(?:GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping)\b/;

const GO_DEFINITION_PATTERNS: readonly RegExp[] = [
  new RegExp(`^func\\s+(${IDENT})\\s*(?:\\[[^\\]]*\\]\\s*)?\\(`),
  new RegExp(`^func\\s+\\([^)]*\\)\\s*(${IDENT})\\s*(?:\\[[^\\]]*\\]\\s*)?\\(`),
  new RegExp(`^type\\s+(${IDENT})\\s`),
];

/** Call-like occurrences: identifiers directly followed by `(`, including member calls (`obj.method(`). */
const CALL_PATTERN = new RegExp(`(?<![\\w$])(${IDENT})\\s*\\(`, 'g');

interface FileState {
  readonly defined: Map<string, DefinedSymbol>;
  readonly referenced: Set<string>;
  pendingHandler: boolean;
}

function isUsableName(name: string): boolean {
  return name.length >= MIN_SYMBOL_LENGTH && !IGNORED_NAMES.has(name);
}

function addDefinition(state: FileState, name: string, line: number, handler: boolean): void {
  if (!isUsableName(name) || state.defined.has(name)) {
    return;
  }
  state.defined.set(name, handler ? { name, line, handler: true } : { name, line });
}

function addReference(state: FileState, name: string): void {
  if (isUsableName(name)) {
    state.referenced.add(name);
  }
}

function languageOf(relativePath: string): Language | undefined {
  const slash = relativePath.lastIndexOf('/');
  const base = relativePath.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    return undefined;
  }
  return LANGUAGE_BY_EXTENSION.get(base.slice(dot).toLowerCase());
}

function firstCapture(line: string, patterns: readonly RegExp[]): string | undefined {
  for (const pattern of patterns) {
    const match = pattern.exec(line);
    if (match?.[1]) {
      return match[1];
    }
  }
  return undefined;
}

/** Parses the binding names of an ES import clause: default, `* as ns`, and `{ a, b as c }`. */
function parseImportBindings(clause: string): string[] {
  const bindings: string[] = [];
  const braced = /\{([^}]*)\}/.exec(clause);
  if (braced?.[1]) {
    for (const part of braced[1].split(',')) {
      const trimmed = part.trim().replace(/^type\s+/, '');
      const local = trimmed.includes(' as ') ? trimmed.slice(trimmed.lastIndexOf(' as ') + 4).trim() : trimmed;
      if (new RegExp(`^${IDENT}$`).test(local)) {
        bindings.push(local);
      }
    }
  }
  const namespace = /\*\s*as\s+([A-Za-z_$][\w$]*)/.exec(clause);
  if (namespace?.[1]) {
    bindings.push(namespace[1]);
  }
  const defaultPart = clause.replace(/\{[^}]*\}/, '').replace(/\*\s*as\s+[\w$]+/, '');
  for (const part of defaultPart.split(',')) {
    const trimmed = part.trim();
    if (new RegExp(`^${IDENT}$`).test(trimmed)) {
      bindings.push(trimmed);
    }
  }
  return bindings;
}

function isCommentLine(trimmed: string, language: Language): boolean {
  if (language === 'python') {
    return trimmed.startsWith('#');
  }
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
}

function processLine(state: FileState, language: Language, rawLine: string, lineNumber: number): void {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) {
    return;
  }

  if (language === 'jvm' && JVM_HANDLER_ANNOTATION.test(rawLine)) {
    state.pendingHandler = true;
    return;
  }

  if (isCommentLine(trimmed, language)) {
    return;
  }

  const definedOnLine = new Set<string>();

  if (language === 'ts') {
    const importMatch = TS_IMPORT_PATTERN.exec(rawLine);
    if (importMatch?.[1]) {
      for (const binding of parseImportBindings(importMatch[1])) {
        addReference(state, binding);
      }
      return;
    }
    const name = firstCapture(rawLine, TS_DEFINITION_PATTERNS) ?? TS_METHOD_PATTERN.exec(rawLine)?.[1];
    if (name) {
      definedOnLine.add(name);
      addDefinition(state, name, lineNumber, false);
    }
  } else if (language === 'python') {
    const name = firstCapture(rawLine, PYTHON_DEFINITION_PATTERNS);
    if (name) {
      definedOnLine.add(name);
      addDefinition(state, name, lineNumber, false);
    }
  } else if (language === 'jvm') {
    const typeName = JVM_TYPE_PATTERN.exec(rawLine)?.[1];
    const methodName = JAVA_METHOD_PATTERN.exec(rawLine)?.[1] ?? KOTLIN_FUN_PATTERN.exec(rawLine)?.[1];
    if (typeName) {
      definedOnLine.add(typeName);
      addDefinition(state, typeName, lineNumber, false);
    }
    if (methodName) {
      definedOnLine.add(methodName);
      addDefinition(state, methodName, lineNumber, state.pendingHandler);
    }
  } else {
    const name = firstCapture(rawLine, GO_DEFINITION_PATTERNS);
    if (name) {
      definedOnLine.add(name);
      addDefinition(state, name, lineNumber, false);
    }
  }

  if (language === 'jvm' && trimmed.length > 0 && !trimmed.startsWith('@')) {
    state.pendingHandler = false;
  }

  for (const match of rawLine.matchAll(CALL_PATTERN)) {
    const name = match[1];
    if (name && !definedOnLine.has(name)) {
      addReference(state, name);
    }
  }
}

/**
 * Extracts declarations and references from one source file.
 * The language is selected from the file extension; unsupported extensions yield an empty result.
 */
export function extractSymbols(relativePath: string, content: string): SymbolExtraction {
  const language = languageOf(relativePath);
  if (language === undefined) {
    return { definedSymbols: [], referencedSymbols: [] };
  }

  const state: FileState = { defined: new Map(), referenced: new Set(), pendingHandler: false };
  const lines = content.split(/\r?\n/);
  lines.forEach((line, index) => {
    processLine(state, language, line, index + 1);
  });

  return {
    definedSymbols: [...state.defined.values()],
    referencedSymbols: [...state.referenced],
  };
}
