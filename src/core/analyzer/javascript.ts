import path from 'node:path';
import type { AnalysisLocation, AnalysisSeverity, AnalyzerConfig, ParsedSource } from './types.js';
import { applyRuleConfig, offsetAtLine, pos, ruleThreshold } from './shared.js';

type EmbeddedJavaScript = {
  file: ParsedSource;
  code: string;
  offset: number;
  context: string;
};
type CloneSource = { file: ParsedSource; offset: number; kind: 'yaml' | 'javascript' };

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
      let common: Map<string, 'readonly' | 'writable'> | undefined;
      for (const owner of owners) {
        const context = new Map(globalDeclarationsByFile.get(owner.path) ?? []);
        for (const imported of yamlImports.get(owner.path) ?? []) {
          if (scriptFilesByName.get(imported)?.path === file.path) continue;
          for (const [name, mode] of declarations.get(imported) ?? [])
            if (!context.has(name) || mode === 'readonly') context.set(name, mode);
        }
        if (!common) common = context;
        else
          for (const name of common.keys())
            if (!context.has(name)) common.delete(name);
            else if (context.get(name) === 'readonly') common.set(name, 'readonly');
      }
      for (const [name, mode] of common ?? []) globals.set(name, mode);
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
      if (Array.isArray(inputs))
        for (const input of inputs)
          if (typeof input === 'string') globals.set(input, 'readonly');
          else if (inputs && typeof inputs === 'object')
            for (const input of Object.keys(inputs)) globals.set(input, 'readonly');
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
    applyRuleConfig('javascript/undefined', 'warning', config) !== undefined;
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
        const firstSourceLine = pos(sourceMapping.source.file, sourceMapping.source.offset).line;
        startOffset =
          relativeLine === 0
            ? sourceMapping.source.offset + column - 1
            : offsetAtLine(
                sourceMapping.source.file.content,
                firstSourceLine + relativeLine,
                column
              );
      }
      const severity: AnalysisSeverity =
        message.ruleId === null || message.ruleId === 'no-dupe-keys' ? 'error' : 'warning';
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
  const [{ Detector, MemoryStore }, { Tokenizer }] = await Promise.all([
    import('@jscpd/core'),
    import('@jscpd/tokenizer'),
  ]);
  const detector = new Detector(new Tokenizer(), new MemoryStore(), [], { minLines, minTokens });
  const sourceById = new Map<
    string,
    { file: ParsedSource; offset: number; kind: 'yaml' | 'javascript' }
  >();
  for (const file of javascriptFiles) {
    if (file.content.split(/\r?\n/).length < minLines) continue;
    sourceById.set(file.path, { file, offset: 0, kind: 'javascript' });
    const clones = await detector.detect(file.path, file.content, 'javascript');
    for (const clone of clones) reportClone(clone, sourceById, add, 'javascript');
  }
  let embeddedIndex = 0;
  for (const source of embeddedJavaScript) {
    const id = `${source.file.path}#embedded-${embeddedIndex++}`;
    sourceById.set(id, { file: source.file, offset: source.offset, kind: 'javascript' });
    const clones = await detector.detect(id, source.code, 'javascript');
    for (const clone of clones) reportClone(clone, sourceById, add, 'javascript');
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
  const aSource = sourceById.get(a.sourceId);
  const bSource = sourceById.get(b.sourceId);
  const start = (source: typeof aSource, line: number, column?: number) => {
    if (!source) return { file: a.sourceId, line, column: column ?? 1 };
    const offset =
      source.offset +
      source.file.content
        .split(/\r?\n/)
        .slice(0, Math.max(0, line - 1))
        .reduce((sum, text) => sum + text.length + 1, 0) +
      (column ?? 1) -
      1;
    const location = pos(source.file, offset);
    return { ...location, file: source.file.path };
  };
  const primary = start(aSource, a.start.line, a.start.column);
  const related = start(bSource, b.start.line, b.start.column);
  add(
    format === 'yaml' ? 'yaml/duplicate-block' : 'javascript/duplicate',
    'info',
    `Duplicate ${format === 'yaml' ? 'YAML block' : 'JavaScript'} (${a.range[1] - a.range[0] + 1} lines).`,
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
