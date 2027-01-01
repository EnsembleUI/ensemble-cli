import path from 'node:path';
import type { AnalysisLocation, AnalysisSeverity, AnalyzerConfig, ParsedSource } from './types.js';
import { applyRuleConfig, embeddedSourceOffset, pos, ruleThreshold } from './shared.js';

export type UnusedJavaScriptFunction = {
  file: ParsedSource;
  name: string;
  start: number;
  end: number;
  location: AnalysisLocation;
};

// Standalone scripts share their functions with importing YAML and other scripts.
// Treat even textual references as usage, including strings and comments, to avoid
// deleting functions called through an indirect or dynamically constructed path.
export async function findUnusedJavaScriptFunctions(
  files: ParsedSource[]
): Promise<UnusedJavaScriptFunction[]> {
  // Dynamic evaluation or access to the global object can hide function names.
  // In that case we cannot establish that a global function is unused.
  const dynamicAccess =
    /\b(?:eval|Function)\s*\(|\b(?:globalThis|window|global|self|this)\s*\[|\b(?:globalThis|window|global)\s*[;,)\]]/;
  if (files.some((file) => dynamicAccess.test(file.content))) return [];

  const { Linter } = await import('eslint');
  const linter = new Linter();
  const candidates: UnusedJavaScriptFunction[] = [];
  for (const file of files) {
    if (file.kind !== 'javascript') continue;
    const messages = linter.verify(file.content, {
      languageOptions: { ecmaVersion: 'latest', sourceType: 'script' },
      rules: {},
    });
    const source = linter.getSourceCode();
    if (!source || messages.some((message) => message.fatal)) continue;
    // CommonJS exports and module-based APIs can be used outside the project.
    if (/\b(?:module\s*\.\s*exports|exports\s*(?:\.|\[)|require\s*\()/.test(file.content)) continue;
    for (const node of source.ast.body) {
      if (node.type !== 'FunctionDeclaration' || !node.id || !node.range || !node.id.range)
        continue;
      const [start, end] = node.range;
      const name = node.id.name;
      if (file.content.slice(node.id.range[0], node.id.range[1]) !== name) continue;
      // API dispatch in imported scripts is also treated as a runtime entry
      // point by API reachability analysis. Preserve that contract here.
      if (/\binvokeAPI\s*\(/.test(file.content.slice(start, end))) continue;
      candidates.push({ file, name, start, end, location: pos(file, node.id.range[0]) });
    }
  }
  const byName = new Map<string, UnusedJavaScriptFunction[]>();
  for (const candidate of candidates) {
    const entries = byName.get(candidate.name) ?? [];
    entries.push(candidate);
    byName.set(candidate.name, entries);
  }
  const used = new Set<string>();
  for (const file of files) {
    // Escaped identifiers can spell a function name without containing it literally.
    const decoded = file.content.replace(
      /\\u(?:\{([\da-fA-F]+)\}|([\da-fA-F]{4}))/g,
      (raw, a: string, b: string) => {
        const value = Number.parseInt(a ?? b, 16);
        return value <= 0x10ffff ? String.fromCodePoint(value) : raw;
      }
    );
    const identifiers = /[A-Za-z_$][\w$]*/g;
    let match: RegExpExecArray | null;
    while ((match = identifiers.exec(decoded))) {
      const entries = byName.get(match[0]);
      if (!entries || used.has(match[0])) continue;
      // If decoding changed offsets, retain the name conservatively.
      if (
        decoded !== file.content ||
        !entries.some(
          (entry) => entry.file === file && match!.index >= entry.start && match!.index < entry.end
        )
      )
        used.add(match[0]);
    }
  }
  return candidates.filter(
    (candidate) => !used.has(candidate.name) && byName.get(candidate.name)?.length === 1
  );
}

type EmbeddedJavaScript = {
  file: ParsedSource;
  code: string;
  offset: number;
  context: string;
};
type CloneSource = { file: ParsedSource; code: string; offset: number };

export async function checkJavaScript(
  files: ParsedSource[],
  embedded: EmbeddedJavaScript[],
  add: (
    id: string,
    severity: AnalysisSeverity,
    message: string,
    loc: AnalysisLocation,
    context?: string
  ) => void,
  config: AnalyzerConfig
): Promise<void> {
  const { Linter } = await import('eslint');
  const linter = new Linter();
  const baseGlobals = [
    'console',
    'Math',
    'Date',
    'JSON',
    'Promise',
    'Object',
    'Array',
    'String',
    'Number',
    'Boolean',
    'RegExp',
    'Error',
    'Map',
    'Set',
    'Intl',
    'URL',
    'URLSearchParams',
    'fetch',
    'window',
    'document',
    'navigator',
    'localStorage',
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
    'globalThis',
    'atob',
    'Ensemble',
    'api',
    'args',
    'response',
    'event',
    'env',
    'secrets',
    'ensemble',
    'app',
    'appInfo',
    'auth',
    'device',
    'widget',
    'inputs',
  ];
  const scriptFiles = files.filter((file) => file.kind === 'javascript');
  const collectDeclarations = (code: string): Map<string, 'readonly' | 'writable'> => {
    const declarations = new Map<string, 'readonly' | 'writable'>();
    const pattern = /\bfunction\s+([A-Za-z_$][\w$]*)|\b(const|let|var|class)\s+([A-Za-z_$][\w$]*)/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(code))) {
      const name = match[1] ?? match[3];
      if (!name) continue;
      const mode = match[2] === 'var' || match[2] === 'let' ? 'writable' : 'readonly';
      if (declarations.get(name) !== 'writable') declarations.set(name, mode);
    }
    return declarations;
  };
  const declarations = new Map(
    scriptFiles.map((file) => [
      path.basename(file.path).replace(/\.js$/i, '').toLowerCase(),
      collectDeclarations(file.content),
    ])
  );
  const globalDeclarationsByFile = new Map<string, Map<string, 'readonly' | 'writable'>>();
  for (const source of embedded.filter((item) => item.context === 'global')) {
    const declarations = globalDeclarationsByFile.get(source.file.path) ?? new Map();
    for (const [name, mode] of collectDeclarations(source.code))
      if (declarations.get(name) !== 'writable') declarations.set(name, mode);
    globalDeclarationsByFile.set(source.file.path, declarations);
  }
  const scriptFilesByName = new Map(
    scriptFiles.map((file) => [path.basename(file.path).replace(/\.js$/i, '').toLowerCase(), file])
  );
  const yamlImports = new Map<string, string[]>();
  const scriptOwners = new Map<string, ParsedSource[]>();
  for (const file of files) {
    if (file.kind !== 'yaml') continue;
    const root = file.value as Record<string, unknown> | undefined;
    const rawImports = root?.Import;
    const imports = (Array.isArray(rawImports) ? rawImports : rawImports ? [rawImports] : [])
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.replace(/\.js$/i, '').toLowerCase());
    yamlImports.set(file.path, imports);
    for (const imported of imports) {
      const script = scriptFilesByName.get(imported);
      if (!script) continue;
      const owners = scriptOwners.get(script.path) ?? [];
      owners.push(file);
      scriptOwners.set(script.path, owners);
    }
  }
  const globalsFor = (file: ParsedSource) => {
    const globals = new Map<string, 'readonly' | 'writable'>(
      baseGlobals.map((name) => [name, 'readonly'])
    );
    if (file.kind === 'yaml') {
      for (const [name, mode] of globalDeclarationsByFile.get(file.path) ?? [])
        globals.set(name, mode);
    } else {
      const owners = scriptOwners.get(file.path) ?? [];
      // A shared script can be loaded with different sets of imports. Only report
      // names absent from every known owner as definitely undefined.
      const available = new Map<string, 'readonly' | 'writable'>();
      for (const owner of owners) {
        const context = new Map(globalDeclarationsByFile.get(owner.path) ?? []);
        for (const imported of yamlImports.get(owner.path) ?? []) {
          if (scriptFilesByName.get(imported)?.path === file.path) continue;
          for (const [name, mode] of declarations.get(imported) ?? [])
            if (!context.has(name) || mode === 'readonly') context.set(name, mode);
        }
        for (const [name, mode] of context) {
          if (!available.has(name) || mode === 'writable') available.set(name, mode);
        }
      }
      for (const [name, mode] of available) globals.set(name, mode);
    }
    const root = file.value as Record<string, unknown> | undefined;
    const imports = root?.Import;
    for (const imported of Array.isArray(imports) ? imports : imports ? [imports] : [])
      if (typeof imported === 'string') {
        for (const [name, mode] of declarations.get(imported.replace(/\.js$/i, '').toLowerCase()) ??
          [])
          globals.set(name, mode);
      }
    for (const sectionName of ['Widget', 'Action', 'View']) {
      const section = root?.[sectionName];
      if (!section || typeof section !== 'object') continue;
      const inputs = (section as Record<string, unknown>).inputs;
      if (Array.isArray(inputs)) {
        for (const input of inputs) if (typeof input === 'string') globals.set(input, 'readonly');
      } else if (inputs && typeof inputs === 'object') {
        for (const input of Object.keys(inputs)) globals.set(input, 'readonly');
      }
    }
    return Object.fromEntries(globals);
  };
  const unusedVarsEnabled =
    Object.prototype.hasOwnProperty.call(config.rules ?? {}, 'javascript/unused') &&
    applyRuleConfig('javascript/unused', 'warning', config) !== undefined;
  // YAML snippets execute in Ensemble's runtime scope, whose injected helpers are not
  // fully described by project metadata. Keep no-undef for standalone JS, and make it
  // opt-in for YAML so runtime globals do not swamp actionable findings.
  const embeddedUndefinedEnabled =
    Object.prototype.hasOwnProperty.call(config.rules ?? {}, 'javascript/undefined') &&
    applyRuleConfig('javascript/undefined', 'error', config) !== undefined;
  type SourceMap = {
    source: (typeof embedded)[number];
    startLine: number;
    endLine: number;
    context: string;
  };
  const verify = (
    file: ParsedSource,
    code: string,
    offset: number,
    context: string,
    sourceMap?: SourceMap[]
  ) => {
    const messages = linter.verify(
      code,
      {
        languageOptions: {
          ecmaVersion: 'latest',
          sourceType: 'script',
          globals: globalsFor(file),
          parserOptions: { ecmaFeatures: { globalReturn: true } },
        },
        rules:
          context === 'binding'
            ? {}
            : {
                ...(file.kind === 'javascript' || embeddedUndefinedEnabled
                  ? { 'no-undef': 'warn' }
                  : {}),
                ...(unusedVarsEnabled
                  ? { 'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }] }
                  : {}),
                'no-redeclare': 'error',
                'no-dupe-keys': 'error',
                'no-unreachable': 'warn',
                'no-cond-assign': 'warn',
                'no-global-assign': 'error',
              },
      },
      { filename: file.kind === 'yaml' ? `${file.path}.js` : file.path }
    );
    for (const message of messages) {
      const sourceMapping = sourceMap?.find(
        (item) => message.line >= item.startLine && message.line <= item.endLine
      );
      const sourceFile = sourceMapping?.source.file ?? file;
      const diagnosticContext = sourceMapping?.context ?? context;
      let startOffset =
        offset +
        code
          .split(/\r?\n/)
          .slice(0, Math.max(0, message.line - 1))
          .reduce((n, line) => n + line.length + 1, 0) +
        Math.max(0, message.column - 1);
      if (sourceMapping) {
        const sourceLines = sourceMapping.source.code.split(/\r?\n/);
        const relativeLine = Math.min(
          message.line - sourceMapping.startLine,
          sourceLines.length - 1
        );
        const column =
          message.line - sourceMapping.startLine >= sourceLines.length
            ? sourceLines[relativeLine].length + 1
            : Math.max(1, message.column);
        startOffset = embeddedSourceOffset(
          sourceFile,
          sourceMapping.source.code,
          sourceMapping.source.offset,
          relativeLine + 1,
          column
        );
      }
      const severity: AnalysisSeverity =
        message.ruleId === null ||
        message.ruleId === 'no-dupe-keys' ||
        message.ruleId === 'no-undef'
          ? 'error'
          : 'warning';
      const safeMessage =
        message.ruleId === null
          ? `Invalid JavaScript syntax: ${message.message}`
          : `JavaScript lint rule "${message.ruleId}": ${message.message}`;
      const ruleId =
        message.ruleId === null
          ? diagnosticContext === 'binding'
            ? 'binding/syntax'
            : 'javascript/syntax'
          : message.ruleId === 'no-undef'
            ? 'javascript/undefined'
            : message.ruleId === 'no-unused-vars'
              ? 'javascript/unused'
              : 'javascript/lint';
      add(
        ruleId,
        severity,
        safeMessage,
        pos(sourceFile, startOffset),
        `${sourceFile.path}:${diagnosticContext}:${message.ruleId}:${message.messageId ?? 'syntax'}`
      );
    }
  };
  for (const file of files)
    if (file.kind === 'javascript') verify(file, file.content, 0, 'standalone');
  const batchByFileAndContext = (
    sources: (typeof embedded)[number][],
    mode: 'binding' | 'embedded'
  ) => {
    const grouped = new Map<string, (typeof embedded)[number][]>();
    for (const source of sources) {
      const batch = grouped.get(source.file.path) ?? [];
      batch.push(source);
      grouped.set(source.file.path, batch);
    }
    for (const group of grouped.values()) {
      let code = '';
      let nextLine = 1;
      const sourceMap: SourceMap[] = [];
      for (const source of group) {
        const prefix = mode === 'binding' ? 'void (\n' : 'void (function(){\n';
        const suffix = mode === 'binding' ? '\n);\n' : '\n});\n';
        code += `${prefix}${source.code}${suffix}`;
        const lineCount = source.code.split(/\r?\n/).length;
        sourceMap.push({
          source,
          startLine: nextLine + 1,
          endLine: nextLine + lineCount + 1,
          context: mode === 'binding' ? 'binding' : source.context,
        });
        nextLine += lineCount + 2;
      }
      verify(group[0].file, code, 0, mode, sourceMap);
    }
  };
  batchByFileAndContext(
    embedded.filter((source) => source.context !== 'binding'),
    'embedded'
  );
  batchByFileAndContext(
    embedded.filter((source) => source.context === 'binding'),
    'binding'
  );
}

export async function checkDuplication(
  files: ParsedSource[],
  embedded: EmbeddedJavaScript[],
  add: (
    id: string,
    severity: AnalysisSeverity,
    message: string,
    loc: AnalysisLocation,
    context?: string,
    related?: AnalysisLocation[]
  ) => void,
  config: AnalyzerConfig
): Promise<void> {
  const minLines = ruleThreshold(
    config,
    'javascript/duplicate',
    config.thresholds?.duplicateLines ?? 8
  );
  const minTokens = config.thresholds?.duplicateTokens ?? 50;
  const javascriptFiles = files.filter((file) => file.kind === 'javascript');
  const embeddedJavaScript = embedded.filter(
    (source) => source.context !== 'binding' && source.code.split(/\r?\n/).length >= minLines
  );
  if (javascriptFiles.length === 0 && embeddedJavaScript.length === 0) return;
  const [{ Detector, MemoryStore }, { Tokenizer, tokenize }] = await Promise.all([
    import('@jscpd/core'),
    import('@jscpd/tokenizer'),
  ]);
  const detector = new Detector(new Tokenizer(), new MemoryStore(), [], { minLines, minTokens });
  const sourceById = new Map<string, CloneSource>();
  const tokensById = new Map<string, ReturnType<typeof tokenize>>();
  const signature = (id: string, range: [number, number]): string | undefined => {
    const source = sourceById.get(id);
    if (!source) return undefined;
    const code = source.code.replace(/\r\n/g, '\n');
    let tokens = tokensById.get(id);
    if (!tokens) {
      tokens = tokenize(code, 'javascript');
      tokensById.set(id, tokens);
    }
    const significant = tokens.filter(
      (token) =>
        token.range[0] >= range[0] &&
        token.range[1] <= range[1] &&
        !['empty', 'new_line', 'comment', 'block-comment'].includes(token.type)
    );
    if (significant.length < minTokens) return undefined;
    return JSON.stringify(
      significant.map((token, index) => [
        token.type,
        token.value,
        index > 0 && code.slice(significant[index - 1]!.range[1], token.range[0]).includes('\n'),
      ])
    );
  };
  const reportVerified = (clone: import('@jscpd/core').IClone) => {
    const a = signature(clone.duplicationA.sourceId, clone.duplicationA.range);
    const b = signature(clone.duplicationB.sourceId, clone.duplicationB.range);
    if (a !== undefined && a === b) reportClone(clone, sourceById, add, 'javascript');
  };
  for (const file of javascriptFiles) {
    if (file.content.split(/\r?\n/).length < minLines) continue;
    sourceById.set(file.path, { file, code: file.content, offset: 0 });
    const clones = await detector.detect(file.path, file.content, 'javascript');
    for (const clone of clones) reportVerified(clone);
  }
  let embeddedIndex = 0;
  for (const source of embeddedJavaScript) {
    const id = `${source.file.path}#embedded-${embeddedIndex++}`;
    sourceById.set(id, { file: source.file, code: source.code, offset: source.offset });
    const clones = await detector.detect(id, source.code, 'javascript');
    for (const clone of clones) reportVerified(clone);
  }
}

function reportClone(
  clone: import('@jscpd/core').IClone,
  sourceById: Map<string, CloneSource>,
  add: (
    id: string,
    severity: AnalysisSeverity,
    message: string,
    loc: AnalysisLocation,
    context?: string,
    related?: AnalysisLocation[]
  ) => void,
  format: string
): void {
  const a = clone.duplicationA;
  const b = clone.duplicationB;
  // Token ranges are source offsets. Overlapping matches in the
  // same source do not represent two independent copies.
  if (a.sourceId === b.sourceId && a.range[0] <= b.range[1] && b.range[0] <= a.range[1]) return;
  const aSource = sourceById.get(a.sourceId);
  const bSource = sourceById.get(b.sourceId);
  const start = (source: typeof aSource, line: number, column?: number) => {
    if (!source) return { file: a.sourceId, line, column: column ?? 1 };
    const offset = embeddedSourceOffset(source.file, source.code, source.offset, line, column ?? 1);
    const location = pos(source.file, offset);
    return { ...location, file: source.file.path };
  };
  const primary = start(aSource, a.start.line, a.start.column);
  const related = start(bSource, b.start.line, b.start.column);
  add(
    format === 'yaml' ? 'yaml/duplicate-block' : 'javascript/duplicate',
    'info',
    `Duplicate ${format === 'yaml' ? 'YAML block' : 'JavaScript'} (${a.end.line - a.start.line + 1} lines).`,
    primary,
    [a.sourceId, b.sourceId, a.range[1] - a.range[0]].sort().join(':'),
    [related]
  );
}

export async function checkSecrets(
  files: ParsedSource[],
  add: (
    id: string,
    severity: AnalysisSeverity,
    message: string,
    loc: AnalysisLocation,
    context?: string
  ) => void
): Promise<void> {
  const [{ lintSource }, { presetRecommend, recommendedRules }] = await Promise.all([
    import('@secretlint/core'),
    import('@secretlint/core/builtin'),
  ]);
  const rules = recommendedRules.map((rule) => ({ id: rule.meta.id, disabled: false }));
  const config = {
    rules: [{ id: '@secretlint/secretlint-rule-preset-recommend', rule: presetRecommend, rules }],
  };
  for (const file of files) {
    if (file.kind === 'json') continue;
    const result = await lintSource({
      source: {
        content: file.content,
        contentBytes: Buffer.from(file.content),
        filePath: file.absolutePath,
        ext: file.kind === 'javascript' ? '.js' : '.yaml',
        contentType: 'text',
      },
      options: { config, maskSecrets: true, noPhysicFilePath: false },
    });
    for (const message of result.messages) {
      if (message.type !== 'message') continue;
      add(
        'security/secret',
        'warning',
        `Possible hardcoded credential detected (${message.ruleId}).`,
        { file: file.path, line: message.loc.start.line, column: message.loc.start.column + 1 },
        `${file.path}:${message.ruleId}:${message.messageId}`
      );
    }
  }
}
