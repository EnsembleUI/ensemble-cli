import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  LineCounter,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  stringify,
  type Document,
  type Node,
  type Pair,
} from 'yaml';
import { isIgnoredAssetFileName } from '../assetIgnore.js';
import type {
  AnalysisFinding,
  AnalysisLocation,
  AnalysisReport,
  AnalysisSeverity,
  AnalyzerConfig,
  AnalyzeOptions,
  AnalyzeResult,
  ParsedSource,
  SourceFile,
} from './types.js';

const SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.dart_tool',
  'build',
  'dist',
  'vendor',
  'Pods',
  'DerivedData',
  '.idea',
  '.vscode',
  'coverage',
]);
const STATIC_REFERENCE_KEYS = new Map<string, string>([
  ['screen', 'screens'],
  ['startscreen', 'screens'],
  ['navigate', 'screens'],
  ['navigation', 'screens'],
  ['navigatemodalscreen', 'screens'],
  ['widget', 'widgets'],
  ['loadingwidget', 'widgets'],
  ['action', 'actions'],
  ['script', 'scripts'],
  ['translation', 'translations'],
  ['asset', 'assets'],
  ['image', 'assets'],
  ['source', 'assets'],
]);
const JS_KEYS = new Set([
  'javascript',
  'runjavascript',
  'executescript',
  'global',
  'onload',
  'onresponse',
]);
const UNUSED_RULE_BY_RESOURCE_KIND: Record<string, string> = {
  screens: 'screen/unused',
  widgets: 'widget/unused',
  actions: 'action/unused',
  scripts: 'script/unused',
  apis: 'api/unused',
};

type Suppression = { rule: string; line?: number; file?: boolean; reason?: string };
type Resource = { kind: string; name: string; file: ParsedSource; loc: AnalysisLocation };
type Ref = { kind: string; name: string; file: ParsedSource; loc: AnalysisLocation; token: string };
type LocatedValue = {
  value: unknown;
  file: ParsedSource;
  loc: AnalysisLocation;
  offset?: number;
  key?: string;
  path: string[];
};

function pos(source: ParsedSource, offset: number): AnalysisLocation {
  const location = source.lineCounter?.linePos(Math.max(0, offset));
  return { file: source.path, line: location?.line ?? 1, column: location?.col ?? 1 };
}

function nodeLocation(source: ParsedSource, node: Node | null | undefined): AnalysisLocation {
  if (!node?.range) return { file: source.path, line: 1, column: 1 };
  return pos(source, node.range[0]);
}

function nodeOffset(node: unknown): number | undefined {
  return node &&
    typeof node === 'object' &&
    'range' in node &&
    Array.isArray((node as { range?: unknown }).range)
    ? ((node as { range: number[] }).range[0] ?? 0)
    : undefined;
}

function offsetAtLine(content: string, targetLine: number, column: number): number {
  let offset = 0;
  for (let line = 1; line < targetLine; line++) {
    const newline = content.indexOf('\n', offset);
    if (newline < 0) return content.length;
    offset = newline + 1;
  }
  const lineEnd = content.indexOf('\n', offset);
  const rawLine = content.slice(offset, lineEnd < 0 ? content.length : lineEnd);
  const indentation = rawLine.match(/^[ \t]*/)?.[0].length ?? 0;
  return offset + indentation + Math.max(0, column - 1);
}

function scalarContentOffset(file: ParsedSource, value: string, nodeStart: number): number {
  const exact = file.content.indexOf(value, nodeStart);
  if (exact >= 0) return exact;
  const lineStart = file.content.lastIndexOf('\n', nodeStart) + 1;
  const lineEnd = file.content.indexOf('\n', nodeStart);
  const rawLine = file.content.slice(lineStart, lineEnd < 0 ? file.content.length : lineEnd);
  if (/[|>]\s*[+-]?\s*(?:#.*)?$/.test(rawLine)) {
    const nextLineStart = lineEnd < 0 ? nodeStart : lineEnd + 1;
    const nextLineEnd = file.content.indexOf('\n', nextLineStart);
    const nextLine = file.content.slice(
      nextLineStart,
      nextLineEnd < 0 ? file.content.length : nextLineEnd
    );
    return nextLineStart + nextLine.match(/^\s*/)![0].length;
  }
  return nodeStart;
}

function functionBody(code: string, name: string): string | undefined {
  const declaration = new RegExp(
    `\\bfunction\\s+${name.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\s*\\([^)]*\\)\\s*\\{`
  );
  const match = declaration.exec(code);
  if (!match) return undefined;

  const open = code.indexOf('{', match.index + match[0].length - 1);
  let depth = 1;
  let quote = '';
  let lineComment = false;
  let blockComment = false;
  for (let index = open + 1; index < code.length; index++) {
    const char = code[index]!;
    const next = code[index + 1];
    if (lineComment) {
      if (char === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        index++;
      }
      continue;
    }
    if (quote) {
      if (char === '\\') index++;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '/' && next === '/') {
      lineComment = true;
      index++;
    } else if (char === '/' && next === '*') {
      blockComment = true;
      index++;
    } else if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return code.slice(open + 1, index);
  }
  return undefined;
}

function literalScreenReturns(code: string, functionName: string): string[] {
  const body = functionBody(code, functionName);
  if (!body) return [];
  const names: string[] = [];
  const literalReturn = /\breturn\s*(["'])([^"'\r\n]+)\1\s*;?/g;
  let match: RegExpExecArray | null;
  while ((match = literalReturn.exec(body))) names.push(match[2]!);
  return names;
}

function toPlain(node: unknown): unknown {
  if (isScalar(node)) return node.value;
  if (isSeq(node)) return node.items.map(toPlain);
  if (isMap(node)) {
    const object: Record<string, unknown> = {};
    for (const item of node.items as Pair[]) {
      if (isScalar(item.key) && typeof item.key.value === 'string') {
        object[item.key.value] = toPlain(item.value);
      }
    }
    return object;
  }
  return node;
}

function mapValue(node: unknown, key: string): unknown {
  if (!isMap(node)) return undefined;
  const pair = (node.items as Pair[]).find(
    (item) => scalar(item.key)?.toLowerCase() === key.toLowerCase()
  );
  return pair?.value;
}

function parseInputDeclaration(node: unknown): {
  required: Set<string>;
  types: Map<string, string>;
  known: Set<string>;
} {
  // A list declares available inputs; it does not say that every input is mandatory.
  if (isSeq(node))
    return {
      required: new Set(),
      types: new Map(),
      known: new Set(node.items.map(scalar).filter((value): value is string => !!value)),
    };
  if (isMap(node)) {
    const required = new Set<string>();
    const types = new Map<string, string>();
    const known = new Set<string>();
    for (const pair of node.items as Pair[]) {
      const name = scalar(pair.key);
      if (!name) continue;
      known.add(name);
      const declaration = toPlain(pair.value);
      const data =
        declaration && typeof declaration === 'object'
          ? (declaration as Record<string, unknown>)
          : {};
      if (data.required === true) required.add(name);
      if (typeof data.type === 'string') types.set(name, data.type.toLowerCase());
      else if (typeof declaration === 'string') types.set(name, declaration.toLowerCase());
    }
    return { required, types, known };
  }
  return { required: new Set(), types: new Map(), known: new Set() };
}

function parseInputDeclarationFromPlain(value: unknown): {
  required: Set<string>;
  types: Map<string, string>;
  known: Set<string>;
} {
  if (Array.isArray(value))
    return {
      required: new Set(),
      types: new Map(),
      known: new Set(value.filter((entry): entry is string => typeof entry === 'string')),
    };
  if (value && typeof value === 'object') {
    const required = new Set<string>();
    const types = new Map<string, string>();
    const known = new Set<string>();
    for (const [name, declaration] of Object.entries(value as Record<string, unknown>)) {
      known.add(name);
      const data =
        declaration && typeof declaration === 'object'
          ? (declaration as Record<string, unknown>)
          : {};
      if (data.required === true) required.add(name);
      if (typeof data.type === 'string') types.set(name, data.type.toLowerCase());
      else if (typeof declaration === 'string') types.set(name, declaration.toLowerCase());
    }
    return { required, types, known };
  }
  return { required: new Set(), types: new Map(), known: new Set() };
}

function validateInputs(
  actual: unknown,
  declaration: {
    required: Set<string>;
    types: Map<string, string>;
    known: Set<string>;
    file?: ParsedSource;
    loc?: AnalysisLocation;
  },
  kind: string,
  file: ParsedSource,
  loc: AnalysisLocation,
  add: (
    id: string,
    severity: AnalysisSeverity,
    message: string,
    loc: AnalysisLocation,
    context?: string,
    related?: AnalysisLocation[]
  ) => void,
  anchor = '',
  inputLocations = new Map<string, AnalysisLocation>()
): void {
  const values =
    actual && typeof actual === 'object' && !Array.isArray(actual)
      ? (actual as Record<string, unknown>)
      : {};
  const expected = declaration.known;
  for (const input of declaration.required)
    if (!(input in values)) {
      add(
        'input/invalid',
        'error',
        `Missing required ${kind} input "${input}".`,
        loc,
        `${file.path}:${kind}:${anchor}:${input}:missing`
      );
    }
  for (const input of Object.keys(values))
    if (!expected.has(input)) {
      add(
        'input/invalid',
        'error',
        `Unknown ${kind} input "${input}".`,
        inputLocations.get(input) ?? loc,
        `${file.path}:${kind}:${anchor}:${input}:unknown`
      );
    }
  for (const [input, expectedType] of declaration.types) {
    if (!(input in values) || /\$\{|\$[A-Za-z_]/.test(String(values[input]))) continue;
    const value = values[input];
    const actualType = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
    const aliases: Record<string, string> = {
      int: 'number',
      integer: 'number',
      double: 'number',
      bool: 'boolean',
      map: 'object',
      list: 'array',
    };
    const normalized = aliases[expectedType] ?? expectedType;
    if (
      ['string', 'number', 'boolean', 'object', 'array'].includes(normalized) &&
      actualType !== normalized
    ) {
      add(
        'input/invalid',
        'error',
        `Input "${input}" expects ${normalized} but received ${actualType}.`,
        inputLocations.get(input) ?? loc,
        `${file.path}:${kind}:${anchor}:${input}:${normalized}:${actualType}`
      );
    }
  }
}

function widgetBodyUsesInput(
  values: LocatedValue[],
  file: ParsedSource,
  bodyPath: string[],
  input: string
): boolean {
  const escaped = input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const binding = new RegExp(`^\\s*${escaped}(?=$|[\\s.?!\\[)=,+-])`);
  const identifier = new RegExp(`(^|[^\\w$])${escaped}($|[^\\w$])`);
  return values.some((value) => {
    if (value.file !== file || value.path.length < bodyPath.length) return false;
    if (!bodyPath.every((part, index) => value.path[index]?.toLowerCase() === part.toLowerCase()))
      return false;
    if (typeof value.value !== 'string') return false;
    if ([...value.value.matchAll(/\$\{([^{}]+)\}/g)].some((match) => binding.test(match[1]!)))
      return true;
    return (
      value.key?.toLowerCase() === 'body' &&
      value.path[value.path.length - 2]?.toLowerCase() === 'executecode' &&
      identifier.test(value.value)
    );
  });
}

function collectTranslationKeys(resources: Resource[]): Set<string> {
  const keys = new Set<string>();
  for (const resource of resources)
    if (resource.kind === 'translations') {
      const visit = (value: unknown, prefix = '') => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return;
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
          const full = prefix ? `${prefix}.${key}` : key;
          if (child && typeof child === 'object' && !Array.isArray(child)) visit(child, full);
          else keys.add(normName(full));
        }
      };
      visit(resource.file.value);
    }
  return keys;
}

function translationKeyExistsOrHasSuffix(key: string, knownKeys: Set<string>): boolean {
  const normalized = normName(key);
  return (
    knownKeys.has(normalized) ||
    [...knownKeys].some((knownKey) => knownKey.startsWith(`${normalized}_`))
  );
}

function nodeAtPath(root: unknown, segments: string[]): Node | undefined {
  let current = root;
  for (const segment of segments) {
    if (isMap(current)) current = mapValue(current, segment);
    else if (isSeq(current)) current = current.items[Number(segment)];
    else return undefined;
  }
  return current && typeof current === 'object' ? (current as Node) : undefined;
}

function mappingKeyLocations(
  file: ParsedSource,
  pathParts: string[]
): Map<string, AnalysisLocation> {
  const locations = new Map<string, AnalysisLocation>();
  const mapping = nodeAtPath(file.document?.contents, pathParts);
  if (!isMap(mapping)) return locations;
  for (const pair of mapping.items as Pair[]) {
    const key = scalar(pair.key);
    if (key && pair.key && typeof pair.key === 'object')
      locations.set(key, nodeLocation(file, pair.key as Node));
  }
  return locations;
}

async function discoverSources(root: string): Promise<SourceFile[]> {
  const sources: SourceFile[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === 'tests') continue;
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      const relative = path.relative(root, full).split(path.sep).join('/');
      const top = relative.split('/')[0];
      const isConfig =
        ['ensemble.config.json', '.manifest.json'].includes(entry.name) ||
        (ext === '.json' && top === 'config');
      const isYaml =
        ['.yaml', '.yml'].includes(ext) &&
        (['screens', 'widgets', 'actions', 'scripts', 'translations', 'config', 'apis'].includes(
          top
        ) ||
          ['theme.yaml', 'theme.yml', 'ensemble-config.yaml'].includes(entry.name));
      const isJavaScript = ext === '.js' && top === 'scripts';
      if (!isConfig && !isYaml && !isJavaScript) continue;
      // Dart/Flutter package metadata is not an Ensemble app definition.
      if (entry.name === 'pubspec.yaml' || entry.name === 'analysis_options.yaml') continue;
      const content = await fs.readFile(full, 'utf8');
      sources.push({
        path: relative,
        absolutePath: full,
        content,
        kind: isConfig ? 'json' : isJavaScript ? 'javascript' : 'yaml',
      });
    }
  }
  await walk(root);
  return sources.sort((a, b) => a.path.localeCompare(b.path));
}

async function discoverAssets(root: string): Promise<string[]> {
  const output: string[] = [];
  const assetsRoot = path.join(root, 'assets');
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || isIgnoredAssetFileName(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile())
        output.push(path.relative(assetsRoot, full).split(path.sep).join('/'));
    }
  }
  await walk(assetsRoot);
  return output.sort();
}

async function parseSources(
  sources: SourceFile[],
  add: (id: string, severity: AnalysisSeverity, message: string, loc: AnalysisLocation) => void
): Promise<ParsedSource[]> {
  const parsed: ParsedSource[] = [];
  for (const source of sources) {
    const result: ParsedSource = { ...source };
    if (source.kind === 'yaml') {
      const lineCounter = new LineCounter();
      const document = parseDocument(source.content, {
        lineCounter,
        uniqueKeys: true,
        keepSourceTokens: true,
        prettyErrors: false,
      });
      result.document = document;
      result.lineCounter = lineCounter;
      result.value = document.contents ? toPlain(document.contents) : undefined;
      if (document.errors.length > 0) {
        result.parseFailed = true;
        for (const error of document.errors) {
          const offset = error.pos?.[0] ?? 0;
          add(
            'yaml/syntax',
            'error',
            error.code === 'DUPLICATE_KEY' ? 'Duplicate YAML mapping key.' : 'Invalid YAML syntax.',
            pos(result, offset)
          );
        }
      }
      for (const warning of document.warnings) {
        if (warning.code === 'DUPLICATE_KEY')
          add(
            'yaml/syntax',
            'error',
            'Duplicate YAML mapping key.',
            pos(result, warning.pos?.[0] ?? 0)
          );
      }
    } else {
      // JavaScript lint reports offsets for standalone scripts too. Keep the
      // same offset-to-line mapping available for every source type so those
      // diagnostics don't all fall back to 1:1.
      const lineCounter = new LineCounter();
      lineCounter.addNewLine(0);
      for (let offset = 0; (offset = source.content.indexOf('\n', offset)) >= 0;)
        lineCounter.addNewLine(++offset);
      result.lineCounter = lineCounter;
    }
    if (source.kind === 'json') {
      try {
        result.value = JSON.parse(source.content) as unknown;
      } catch {
        result.parseFailed = true;
        add('config/syntax', 'error', 'Invalid JSON configuration.', {
          file: source.path,
          line: 1,
          column: 1,
        });
      }
    }
    parsed.push(result);
  }
  return parsed;
}

function scalar(node: unknown): string | undefined {
  if (!isScalar(node) || typeof node.value !== 'string') return undefined;
  return node.value;
}

function nameFromPath(file: ParsedSource): { kind: string; name: string } | undefined {
  const parts = file.path.split('/');
  const dir = parts[0];
  const kinds: Record<string, string> = {
    screens: 'screens',
    widgets: 'widgets',
    actions: 'actions',
    scripts: 'scripts',
    translations: 'translations',
    apis: 'apis',
  };
  if (dir && kinds[dir]) {
    const base = parts
      .slice(1)
      .join('/')
      .replace(/\.(yaml|yml|js)$/i, '');
    return { kind: kinds[dir], name: base };
  }
  if (/^theme\.ya?ml$/i.test(file.path)) return { kind: 'theme', name: 'theme' };
  return undefined;
}

function normName(name: string): string {
  return name
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\.(yaml|yml|js)$/i, '')
    .toLowerCase();
}

function canonicalAssetName(name: string): string {
  return path
    .basename(name.split(/[?#]/, 1)[0] ?? name)
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function configuredAppHomes(config: unknown): string[] {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return [];
  const value = config as Record<string, unknown>;
  const homes = new Set<string>();
  if (typeof value.appHome === 'string') homes.add(value.appHome);
  const apps = value.apps;
  if (apps && typeof apps === 'object' && !Array.isArray(apps))
    for (const app of Object.values(apps as Record<string, unknown>))
      if (app && typeof app === 'object' && !Array.isArray(app)) {
        const home = (app as Record<string, unknown>).appHome;
        if (typeof home === 'string') homes.add(home);
      }
  return [...homes];
}

function walkNodes(
  node: unknown,
  file: ParsedSource,
  visit: (value: LocatedValue) => void,
  pathParts: string[] = [],
  parentKey?: string
): void {
  if (isMap(node)) {
    if (parentKey)
      visit({
        value: toPlain(node),
        file,
        loc: nodeLocation(file, node as Node),
        offset: nodeOffset(node),
        key: parentKey,
        path: pathParts,
      });
    for (const item of node.items as Pair[]) {
      const key = scalar(item.key) ?? (isScalar(item.key) ? String(item.key.value ?? '') : '');
      const itemPath = [...pathParts, key];
      walkNodes(item.value, file, visit, itemPath, key.toLowerCase());
    }
  } else if (isSeq(node)) {
    if (parentKey)
      visit({
        value: toPlain(node),
        file,
        loc: nodeLocation(file, node as Node),
        offset: nodeOffset(node),
        key: parentKey,
        path: pathParts,
      });
    node.items.forEach((item, index) =>
      walkNodes(item, file, visit, [...pathParts, String(index)], parentKey)
    );
  } else if (isScalar(node) && parentKey) {
    visit({
      value: node.value,
      file,
      loc: nodeLocation(file, node as Node),
      offset: nodeOffset(node),
      key: parentKey,
      path: pathParts,
    });
  }
}

function suppressionsFor(file: ParsedSource): Suppression[] {
  const out: Suppression[] = [];
  const lines = file.content.split(/\r?\n/);
  const pattern =
    /ensemble-analyze-(disable-file|disable-next-line|disable)\s+([\w/*-]+)(?:\s+--\s*(.*))?/i;
  lines.forEach((line, index) => {
    const match = line.match(pattern);
    if (!match) return;
    out.push({
      rule: match[2],
      line:
        match[1] === 'disable-next-line'
          ? index + 2
          : match[1] === 'disable'
            ? index + 1
            : undefined,
      file: match[1] === 'disable-file',
      reason: match[3]?.trim(),
    });
  });
  return out;
}

function applyRuleConfig(
  id: string,
  fallback: AnalysisSeverity,
  config: AnalyzerConfig
): AnalysisSeverity | undefined {
  const value = config.rules?.[id];
  if (value === false || (typeof value === 'object' && value.enabled === false)) return undefined;
  if (value === true || value === undefined) return fallback;
  if (typeof value === 'string') return value;
  if (value.severity) return value.severity;
  return fallback;
}

function validateConfig(config: AnalyzerConfig): void {
  const severities = new Set<AnalysisSeverity>(['error', 'warning', 'info']);
  for (const [rule, value] of Object.entries(config.rules ?? {})) {
    if (typeof value === 'string' && !severities.has(value as AnalysisSeverity))
      throw new Error(`Invalid severity for rule "${rule}".`);
    if (value && typeof value === 'object') {
      if (value.severity && !severities.has(value.severity))
        throw new Error(`Invalid severity for rule "${rule}".`);
      if (value.enabled !== undefined && typeof value.enabled !== 'boolean')
        throw new Error(`Rule "${rule}" enabled must be boolean.`);
      if (
        value.threshold !== undefined &&
        (!Number.isFinite(value.threshold) || value.threshold < 1)
      )
        throw new Error(`Rule "${rule}" threshold must be a positive number.`);
    }
  }
  for (const [key, value] of Object.entries(config.thresholds ?? {}))
    if (!Number.isFinite(value) || value < 1)
      throw new Error(`Threshold "${key}" must be a positive number.`);
}

function semanticAnchor(file: ParsedSource, valuePath: string[]): string {
  for (let end = valuePath.length - 1; end >= 0; end--) {
    let node: unknown = file.value;
    for (const segment of valuePath.slice(0, end)) {
      if (Array.isArray(node)) node = node[Number(segment)];
      else if (node && typeof node === 'object') node = (node as Record<string, unknown>)[segment];
      else {
        node = undefined;
        break;
      }
    }
    if (node && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      const id = record.testId ?? record.id;
      if (typeof id === 'string' && id.length > 0) return `id:${id}`;
    }
  }
  return valuePath
    .filter((segment) => !/^\d+$/.test(segment))
    .join('.')
    .toLowerCase();
}

function ruleThreshold(config: AnalyzerConfig, ruleId: string, fallback: number): number {
  const value = config.rules?.[ruleId];
  return value && typeof value === 'object' && typeof value.threshold === 'number'
    ? value.threshold
    : fallback;
}

function stableFingerprint(ruleId: string, file: string, context: string): string {
  return crypto
    .createHash('sha256')
    .update(`${ruleId}\0${file.toLowerCase()}\0${context}`)
    .digest('hex');
}

export async function analyzeProject(options: AnalyzeOptions): Promise<AnalyzeResult> {
  const root = path.resolve(options.project ?? process.cwd());
  const configPath = path.resolve(root, options.config ?? '.ensemble-analyze.json');
  let config: AnalyzerConfig = {};
  try {
    const raw = await fs.readFile(configPath, 'utf8');
    config = JSON.parse(raw) as AnalyzerConfig;
    if (
      !config ||
      typeof config !== 'object' ||
      (config.rules !== undefined &&
        (typeof config.rules !== 'object' || Array.isArray(config.rules)))
    )
      throw new Error('Expected an object with optional rules and thresholds fields.');
    validateConfig(config);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error(
        `Invalid analyzer config ${path.relative(root, configPath)}: ${error instanceof Error ? error.message : String(error)}`
      );
  }

  const rawSources = await discoverSources(root);
  const assets = await discoverAssets(root);
  const findings: AnalysisFinding[] = [];
  const deletedWidgetFiles = new Set<string>();
  const deletedScreenFiles = new Set<string>();
  const add = (
    ruleId: string,
    fallback: AnalysisSeverity,
    message: string,
    loc: AnalysisLocation,
    context = message,
    relatedLocations?: AnalysisLocation[]
  ) => {
    const severity = applyRuleConfig(ruleId, fallback, config);
    if (!severity) return;
    findings.push({
      ruleId,
      severity,
      message,
      ...loc,
      ...(relatedLocations?.length ? { relatedLocations } : {}),
      fingerprint: stableFingerprint(ruleId, loc.file, `${severity}:${context}`),
    });
  };
  const files = await parseSources(rawSources, add);
  const resources: Resource[] = [];
  const references: Ref[] = [];
  const inlineSvgNames = new Set<string>();
  for (const file of files) {
    if (file.kind !== 'javascript') continue;
    const inlineSvgProperty = /(['"])([^'"\r\n]+)\1\s*:\s*(['"])\s*<svg\b/g;
    let match: RegExpExecArray | null;
    while ((match = inlineSvgProperty.exec(file.content)))
      inlineSvgNames.add(canonicalAssetName(match[2]!));
    const envAsset = /\benv\.([A-Za-z_$][\w$]*)/g;
    while ((match = envAsset.exec(file.content))) {
      const alias = match[1]!.replace(/_(?:svg|png|jpe?g|gif|webp|json)$/i, '');
      const asset = assets.find(
        (candidate) => canonicalAssetName(candidate) === canonicalAssetName(alias)
      );
      if (asset)
        references.push({
          kind: 'assets',
          name: asset,
          file,
          loc: pos(file, match.index),
          token: 'environment-asset',
        });
    }
  }
  // App/package configuration can reference local assets outside YAML or JS
  // (for example, launcher icons). Count explicit asset filenames there too.
  const collectStrings = (value: unknown, visit: (text: string) => void): void => {
    if (typeof value === 'string') visit(value);
    else if (Array.isArray(value)) for (const child of value) collectStrings(child, visit);
    else if (value && typeof value === 'object')
      for (const child of Object.values(value as Record<string, unknown>))
        collectStrings(child, visit);
  };
  for (const file of files) {
    if (file.kind !== 'json' || !file.path.toLowerCase().includes('config/')) continue;
    collectStrings(file.value, (text) => {
      const candidate = text.split(/[?#]/, 1)[0] ?? text;
      if (!/\.(?:svg|png|jpe?g|gif|webp|json)$/i.test(candidate)) return;
      const asset = assets.find(
        (entry) => canonicalAssetName(entry) === canonicalAssetName(candidate)
      );
      if (asset)
        references.push({
          kind: 'assets',
          name: asset,
          file,
          loc: { file: file.path, line: 1, column: 1 },
          token: 'configured-asset',
        });
    });
  }
  for (const file of files) {
    if (file.kind !== 'javascript') continue;
    const translationPattern = /(?:^|[^A-Za-z0-9_])r@([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)/g;
    let match: RegExpExecArray | null;
    while ((match = translationPattern.exec(file.content))) {
      const suffix = file.content.slice(translationPattern.lastIndex);
      if (suffix.startsWith('.') || suffix.startsWith('${')) continue;
      references.push({
        kind: 'translation-key',
        name: match[1]!,
        file,
        loc: pos(file, match.index + match[0].indexOf('r@')),
        token: 'translation',
      });
    }
  }
  for (const file of files) {
    const apiPattern = /\b(?:ensemble\s*\.\s*)?invokeAPI\s*\(\s*(['"])([^'"]+)\1/g;
    let match: RegExpExecArray | null;
    while ((match = apiPattern.exec(file.content))) {
      const nameOffset = match.index + match[0].lastIndexOf(match[2]!);
      references.push({
        kind: 'apis',
        name: match[2]!.trim(),
        file,
        loc: pos(file, nameOffset),
        token: 'invokeAPI-code',
      });
    }
    const screenNavigationPattern =
      /\b(?:ensemble\s*\.\s*)?navigate(?:Modal)?Screen\s*\(\s*\{[^{}]{0,1000}?["']?name["']?\s*:\s*(['"])([^'"]+)\1/g;
    while ((match = screenNavigationPattern.exec(file.content))) {
      references.push({
        kind: 'screens',
        name: match[2]!.trim(),
        file,
        loc: pos(file, match.index + match[0].lastIndexOf(match[2]!)),
        token: 'navigateScreen-code',
      });
    }
    // Action descriptors can be stored in arbitrary objects; recognize the
    // framework action type itself instead of relying on an `action` key.
    const actionPattern = /\{([^{}]*)\}/g;
    for (let action: RegExpExecArray | null; (action = actionPattern.exec(file.content));) {
      const type = action[1]!.match(/\btype\s*:\s*(['"])navigate(?:Modal)?Screen\1/);
      const target = action[1]!.match(/\b(?:target|name)\s*:\s*(['"])([^'"]+)\1/);
      if (!type || !target) continue;
      const targetOffset = action.index + action[0].indexOf(target[2]!);
      references.push({
        kind: 'screens',
        name: target[2]!.trim(),
        file,
        loc: pos(file, targetOffset),
        token: 'navigation-config',
      });
    }
  }
  const values: LocatedValue[] = [];
  const idsByFile = new Map<string, Map<string, AnalysisLocation>>();
  const widgetIdsByFile = new Map<string, Set<string>>();
  const scriptSources: { file: ParsedSource; code: string; offset: number; context: string }[] = [];
  const apiDeclarations = new Map<
    string,
    { file: ParsedSource; schema: unknown; loc: AnalysisLocation }
  >();
  const apiDefinitionList: {
    name: string;
    displayName: string;
    file: ParsedSource;
    loc: AnalysisLocation;
  }[] = [];
  const actionInputs = new Map<
    string,
    {
      required: Set<string>;
      types: Map<string, string>;
      known: Set<string>;
      file: ParsedSource;
      loc: AnalysisLocation;
    }
  >();
  const widgetInputs = new Map<
    string,
    {
      required: Set<string>;
      types: Map<string, string>;
      known: Set<string>;
      file: ParsedSource;
      loc: AnalysisLocation;
      bodyPath: string[];
    }
  >();
  const localWidgetInputs = new Map<
    string,
    {
      required: Set<string>;
      types: Map<string, string>;
      known: Set<string>;
      file: ParsedSource;
      loc: AnalysisLocation;
      bodyPath: string[];
    }
  >();
  const localWidgetsByFile = new Map<string, Set<string>>();
  const localActionsByFile = new Map<string, Set<string>>();
  const localActionInputs = new Map<
    string,
    {
      required: Set<string>;
      types: Map<string, string>;
      known: Set<string>;
      file: ParsedSource;
      loc: AnalysisLocation;
    }
  >();

  for (const file of files) {
    if (file.kind !== 'yaml' || !file.document?.contents || file.parseFailed) continue;
    const resourceName = nameFromPath(file);
    if (resourceName)
      resources.push({ ...resourceName, file, loc: nodeLocation(file, file.document.contents) });
    const rootMap = file.document.contents;
    if (isMap(rootMap)) {
      if (resourceName?.kind === 'screens') {
        const inlineActions = mapValue(rootMap, 'Action');
        if (isMap(inlineActions))
          for (const entry of inlineActions.items as Pair[]) {
            const actionName = scalar(entry.key);
            if (!actionName) continue;
            const normalized = normName(actionName);
            const names = localActionsByFile.get(file.path) ?? new Set<string>();
            names.add(normalized);
            localActionsByFile.set(file.path, names);
            const inputs = isMap(entry.value) ? mapValue(entry.value, 'inputs') : undefined;
            if (inputs)
              localActionInputs.set(`${file.path}:${normalized}`, {
                ...parseInputDeclaration(inputs),
                file,
                loc: nodeLocation(file, inputs as Node),
              });
          }

        // Screens can define reusable widgets locally at the document root.
        // Their inputs shadow same-named widgets from the shared widgets folder
        // when validating calls from this screen.
        for (const entry of rootMap.items as Pair[]) {
          const widgetName = scalar(entry.key);
          if (
            !widgetName ||
            ['view', 'api', 'action'].includes(normName(widgetName)) ||
            !isMap(entry.value)
          )
            continue;
          const localBody = mapValue(entry.value, 'body');
          if (!localBody) continue;
          const normalizedWidgetName = normName(widgetName);
          const localWidgets = localWidgetsByFile.get(file.path) ?? new Set<string>();
          localWidgets.add(normalizedWidgetName);
          localWidgetsByFile.set(file.path, localWidgets);
          const localInputs = mapValue(entry.value, 'inputs');
          if (localInputs)
            localWidgetInputs.set(`${file.path}:${normalizedWidgetName}`, {
              ...parseInputDeclaration(localInputs),
              file,
              loc: nodeLocation(file, localInputs as Node),
              bodyPath: [widgetName, 'body'],
            });
        }
      }
      const apiNode = mapValue(rootMap, 'API');
      if (isMap(apiNode))
        for (const entry of apiNode.items as Pair[]) {
          const apiName = scalar(entry.key);
          if (apiName) {
            const definition = {
              name: normName(apiName),
              displayName: apiName,
              file,
              schema: toPlain(entry.value),
              loc: nodeLocation(file, entry.key as Node),
            };
            apiDeclarations.set(definition.name, definition);
            apiDefinitionList.push({
              name: definition.name,
              displayName: apiName,
              file,
              loc: definition.loc,
            });
          }
        }
      const section =
        resourceName?.kind === 'widgets'
          ? 'Widget'
          : resourceName?.kind === 'actions'
            ? 'Action'
            : undefined;
      const definitionNode = section ? mapValue(rootMap, section) : undefined;
      const inputNode = isMap(definitionNode) ? mapValue(definitionNode, 'inputs') : undefined;
      if (inputNode) {
        const declaration = parseInputDeclaration(inputNode);
        const name = normName(resourceName!.name.split('/').pop()!);
        if (resourceName!.kind === 'widgets')
          widgetInputs.set(name, {
            ...declaration,
            file,
            loc: nodeLocation(file, inputNode as Node),
            bodyPath: ['Widget', 'body'],
          });
        else
          actionInputs.set(name, {
            ...declaration,
            file,
            loc: nodeLocation(file, inputNode as Node),
          });
      }
    }
    walkNodes(file.document.contents, file, (located) => {
      values.push(located);
      const key = located.key?.toLowerCase();
      const value = located.value;
      if (
        key &&
        STATIC_REFERENCE_KEYS.has(key) &&
        !(
          located.path.some((part) => part.toLowerCase() === 'inputs') &&
          ['action', 'source'].includes(key)
        ) &&
        typeof value === 'string' &&
        !/[${}]/.test(value)
      ) {
        references.push({
          kind: STATIC_REFERENCE_KEYS.get(key)!,
          name: value,
          file,
          loc: located.loc,
          token: key,
        });
      }
      // showDialog accepts a widget name in its `body` field. Treat that
      // structural form as a widget reference rather than a generic body value.
      const bodyParent = located.path[located.path.length - 2]?.toLowerCase();
      if (
        key === 'body' &&
        ['showdialog', 'showbottomsheet'].includes(bodyParent ?? '') &&
        typeof value === 'string' &&
        !/[${}]/.test(value)
      ) {
        references.push({
          kind: 'widgets',
          name: value,
          file,
          loc: located.loc,
          token: `${bodyParent}.body`,
        });
      }
      if (key === 'name' && typeof value === 'string' && !/[${}]/.test(value)) {
        const parent = located.path[located.path.length - 2]?.toLowerCase();
        if (parent === 'executeaction')
          references.push({
            kind: 'actions',
            name: value,
            file,
            loc: located.loc,
            token: 'executeAction',
          });
        if (parent === 'invokeapi')
          references.push({
            kind: 'apis',
            name: value,
            file,
            loc: located.loc,
            token: 'invokeAPI',
          });
        if (parent === 'navigatescreen' || parent === 'navigatemodalscreen')
          references.push({
            kind: 'screens',
            name: value,
            file,
            loc: located.loc,
            token: 'navigateScreen',
          });
      }
      if (typeof value === 'string') {
        const translationPattern = /(?:^|[^A-Za-z0-9_])r@([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)/g;
        let translationMatch: RegExpExecArray | null;
        while ((translationMatch = translationPattern.exec(value))) {
          const suffix = value.slice(translationPattern.lastIndex);
          if (suffix.startsWith('.') || suffix.startsWith('${')) continue;
          references.push({
            kind: 'translation-key',
            name: translationMatch[1],
            file,
            loc: located.loc,
            token: 'translation',
          });
        }
      }
      if (key === 'id' || key === 'testid') {
        if (typeof value !== 'string' || value.trim() === '' || /[${}]/.test(value)) return;
        if (!['screens', 'widgets'].includes(nameFromPath(file)?.kind ?? '')) return;
        if (
          located.path.some((part) =>
            /^(?:parameters|starttimer|stoptimer|canceltimer|timer)$/i.test(part)
          )
        )
          return;
        const perFile = idsByFile.get(file.path) ?? new Map<string, AnalysisLocation>();
        const repeatIndex = located.path.findIndex((part) =>
          /^(repeat|forEach|items|itemtemplate|item-template)$/i.test(part)
        );
        const conditionIndex = located.path.findIndex(
          (part) => part.toLowerCase() === 'conditions'
        );
        const repeatScope =
          repeatIndex >= 0
            ? `repeat:${located.path.slice(0, repeatIndex + 1).join('/')}`
            : 'normal';
        const scope =
          conditionIndex >= 0
            ? `${repeatScope}:condition:${located.path.slice(0, conditionIndex + 2).join('/')}`
            : repeatScope;
        const mapKey = `${scope}:${key}:${value}`;
        const previous = perFile.get(mapKey);
        if (previous)
          add(
            'resource/duplicate-id',
            'error',
            `Duplicate ${key} "${value}" in this definition scope.`,
            located.loc,
            `${file.path}:${mapKey}`,
            [previous]
          );
        else perFile.set(mapKey, located.loc);
        idsByFile.set(file.path, perFile);
        if (key === 'id' || key === 'testid') {
          const set = widgetIdsByFile.get(file.path) ?? new Set<string>();
          set.add(value);
          widgetIdsByFile.set(file.path, set);
        }
      }
      const valueParent = located.path[located.path.length - 2]?.toLowerCase();
      if (
        key &&
        (JS_KEYS.has(key) || (key === 'body' && valueParent === 'executecode')) &&
        typeof value === 'string' &&
        value.trim()
      ) {
        const offset = scalarContentOffset(file, value, located.offset ?? 0);
        scriptSources.push({ file, code: value, offset, context: key });
      }
      if (typeof value === 'string') {
        const expression = /\$\{([^{}]+)\}/g;
        let match: RegExpExecArray | null;
        while ((match = expression.exec(value))) {
          const valueOffset = scalarContentOffset(file, value, located.offset ?? 0);
          const jsOffset = valueOffset + match.index + 2;
          scriptSources.push({
            file,
            code: match[1],
            offset: Math.max(0, jsOffset),
            context: 'binding',
          });
        }
      }
    });
  }

  // A navigateScreen name can be a binding that calls a helper returning
  // screen names. Resolve literal return values from helpers in the same file
  // so those destinations are counted as statically reachable.
  for (const located of values) {
    if (
      located.key?.toLowerCase() !== 'name' ||
      !['navigatescreen', 'navigatemodalscreen'].includes(
        located.path[located.path.length - 2]?.toLowerCase() ?? ''
      ) ||
      typeof located.value !== 'string'
    )
      continue;
    const calls = /\$\{\s*([A-Za-z_$][\w$]*)\s*\(/g;
    let call: RegExpExecArray | null;
    while ((call = calls.exec(located.value))) {
      for (const source of scriptSources) {
        if (source.file.path !== located.file.path) continue;
        for (const name of literalScreenReturns(source.code, call[1]!))
          references.push({
            kind: 'screens',
            name,
            file: located.file,
            loc: located.loc,
            token: 'navigateScreen-binding-function',
          });
      }
    }
  }

  // Build a small screen-input reachability graph. A value is considered a
  // screen reference only after an input is used as a navigateScreen name
  // (directly or after being forwarded through intermediate screens).
  const screenInputs = new Map<string, Set<string>>();
  const navigationNameVariables = new Map<string, Set<string>>();
  const getProperty = (object: unknown, key: string): unknown => {
    if (!object || typeof object !== 'object' || Array.isArray(object)) return undefined;
    const entry = Object.entries(object as Record<string, unknown>).find(
      ([name]) => name.toLowerCase() === key.toLowerCase()
    );
    return entry?.[1];
  };
  for (const file of files) {
    if (nameFromPath(file)?.kind !== 'screens') continue;
    const declared = new Set<string>();
    for (const value of values)
      if (
        value.file.path === file.path &&
        value.key?.toLowerCase() === 'inputs' &&
        value.path.length === 2 &&
        value.path[0]?.toLowerCase() === 'view'
      ) {
        if (Array.isArray(value.value)) {
          for (const input of value.value) if (typeof input === 'string') declared.add(input);
        } else if (value.value && typeof value.value === 'object') {
          for (const input of Object.keys(value.value as Record<string, unknown>))
            declared.add(input);
        }
      }
    screenInputs.set(file.path, declared);

    const sinks = new Set<string>();
    for (const source of scriptSources) {
      if (source.file.path !== file.path) continue;
      const calls =
        /\bnavigate(?:Modal)?Screen\s*\(\s*\{[^{}]{0,1200}?["']?name["']?\s*:\s*([A-Za-z_$][\w$]*)/g;
      let call: RegExpExecArray | null;
      while ((call = calls.exec(source.code))) sinks.add(call[1]!);
    }
    for (const value of values) {
      if (
        value.file.path !== file.path ||
        value.key?.toLowerCase() !== 'name' ||
        !['navigatescreen', 'navigatemodalscreen'].includes(
          value.path[value.path.length - 2]?.toLowerCase() ?? ''
        ) ||
        typeof value.value !== 'string'
      )
        continue;
      const binding = value.value.match(/^\$\{\s*([A-Za-z_$][\w$]*)\s*\}$/);
      if (binding) sinks.add(binding[1]!);
    }

    // Follow simple local aliases so `var destination = screenInput` still
    // connects the input to the navigation sink.
    let changed = true;
    while (changed) {
      changed = false;
      for (const source of scriptSources) {
        if (source.file.path !== file.path) continue;
        for (const sink of [...sinks]) {
          const aliases = new RegExp(
            `\\b(?:var|let|const)?\\s*([A-Za-z_$][\\w$]*)\\s*=\\s*${sink}\\b|\\b${sink}\\s*=\\s*([A-Za-z_$][\\w$]*)\\b`,
            'g'
          );
          let alias: RegExpExecArray | null;
          while ((alias = aliases.exec(source.code))) {
            const name = alias[1] ?? alias[2];
            if (name && !sinks.has(name)) {
              sinks.add(name);
              changed = true;
            }
          }
        }
      }
    }
    const inputSinks = new Set([...sinks].filter((name) => declared.has(name)));
    navigationNameVariables.set(file.path, inputSinks);
  }

  const screenResourcesByName = new Map<string, Resource>();
  for (const resource of resources)
    if (resource.kind === 'screens')
      screenResourcesByName.set(
        normName(resource.name.split('/').pop() ?? resource.name),
        resource
      );
  const routes = values
    .filter(
      (value) =>
        ['navigatescreen', 'navigatemodalscreen'].includes(value.key?.toLowerCase() ?? '') &&
        value.value &&
        typeof value.value === 'object' &&
        !Array.isArray(value.value)
    )
    .map((value) => ({
      value,
      targetName: getProperty(value.value, 'name'),
      inputs: getProperty(value.value, 'inputs'),
    }));
  const recordedFlowReferences = new Set<string>();
  let graphChanged = true;
  while (graphChanged) {
    graphChanged = false;
    for (const route of routes) {
      if (typeof route.targetName !== 'string' || /[${}]/.test(route.targetName)) continue;
      const target = screenResourcesByName.get(
        normName(route.targetName.split('/').pop() ?? route.targetName)
      );
      if (!target) continue;
      const consumedInputs = navigationNameVariables.get(target.file.path);
      if (!consumedInputs?.size || !route.inputs || typeof route.inputs !== 'object') continue;
      for (const [inputName, inputValue] of Object.entries(
        route.inputs as Record<string, unknown>
      )) {
        if (!consumedInputs.has(inputName) || typeof inputValue !== 'string') continue;
        const sourceInputs = screenInputs.get(route.value.file.path);
        const forwarded = inputValue.match(/^\$\{\s*([A-Za-z_$][\w$]*)\s*\}$/);
        if (forwarded && sourceInputs?.has(forwarded[1]!)) {
          const sourceSinks =
            navigationNameVariables.get(route.value.file.path) ?? new Set<string>();
          if (!sourceSinks.has(forwarded[1]!)) {
            sourceSinks.add(forwarded[1]!);
            navigationNameVariables.set(route.value.file.path, sourceSinks);
            graphChanged = true;
          }
        } else if (!/[${}]/.test(inputValue)) {
          const key = `${route.value.file.path}:${normName(inputValue)}`;
          if (recordedFlowReferences.has(key)) continue;
          recordedFlowReferences.add(key);
          references.push({
            kind: 'screens',
            name: inputValue,
            file: route.value.file,
            loc: route.value.loc,
            token: 'navigateScreen-input-flow',
          });
        }
      }
    }
  }

  // Follow values staged in shared runtime storage and later read into a
  // navigateScreen name. Keep the analysis generic: storage key and property
  // names are discovered from the assignment and the navigation expression.
  for (const file of files) {
    const sources = scriptSources.filter((source) => source.file.path === file.path);
    if (!sources.length) continue;
    const code = sources.map((source) => source.code).join('\n');
    const stringsByVariable = new Map<string, Set<string>>();
    const variableAssignment = /\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+);/g;
    let assignment: RegExpExecArray | null;
    while ((assignment = variableAssignment.exec(code))) {
      const literals = new Set<string>();
      const literal = /(["'])([^"'\r\n]+)\1/g;
      let match: RegExpExecArray | null;
      while ((match = literal.exec(assignment[2]!))) literals.add(match[2]!);
      if (literals.size) stringsByVariable.set(assignment[1]!, literals);
    }

    const stringsByStorageKey = new Map<string, Set<string>>();
    const storageWrite =
      /ensemble\s*\.\s*storage\s*\.\s*([A-Za-z_$][\w$]*)\s*=\s*\{([\s\S]*?)^\s*\};/gm;
    let write: RegExpExecArray | null;
    while ((write = storageWrite.exec(code))) {
      const nameValue = write[2]!.match(/["']?name["']?\s*:\s*([A-Za-z_$][\w$]*)/);
      const strings = nameValue && stringsByVariable.get(nameValue[1]!);
      if (strings) stringsByStorageKey.set(write[1]!, new Set(strings));
    }

    const variableByStorageKey = new Map<string, string>();
    const storageRead =
      /\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*ensemble\s*\.\s*storage\s*\.\s*([A-Za-z_$][\w$]*)\b/g;
    let read: RegExpExecArray | null;
    while ((read = storageRead.exec(code))) variableByStorageKey.set(read[1]!, read[2]!);

    const navigationName =
      /\bnavigate(?:Modal)?Screen\s*\(\s*\{[^{}]{0,1500}?["']?name["']?\s*:\s*([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)/g;
    let navigation: RegExpExecArray | null;
    while ((navigation = navigationName.exec(code))) {
      const storageKey = variableByStorageKey.get(navigation[1]!);
      const names = storageKey && stringsByStorageKey.get(storageKey);
      if (!names) continue;
      for (const name of names)
        references.push({
          kind: 'screens',
          name,
          file,
          loc: pos(file, sources[0]!.offset + navigation.index),
          token: 'navigateScreen-storage-flow',
        });
    }
  }

  const knownPropertiesByFile = new Map<string, Set<string>>();
  for (const value of values)
    if (value.key) {
      const properties = knownPropertiesByFile.get(value.file.path) ?? new Set<string>();
      properties.add(value.key.toLowerCase());
      knownPropertiesByFile.set(value.file.path, properties);
    }
  for (const value of values)
    if (typeof value.value === 'string') {
      const statePattern = /\$\{\s*([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)/g;
      let stateMatch: RegExpExecArray | null;
      while ((stateMatch = statePattern.exec(value.value))) {
        const ids = widgetIdsByFile.get(value.file.path) ?? new Set<string>();
        if (!ids.has(stateMatch[1])) continue;
        const knownProperties = new Set(knownPropertiesByFile.get(value.file.path) ?? []);
        for (const property of [
          'value',
          'text',
          'label',
          'enabled',
          'visible',
          'checked',
          'selectedindex',
          'hasfocus',
          'state',
          'controller',
          'index',
        ])
          knownProperties.add(property);
        if (!knownProperties.has(stateMatch[2].toLowerCase()))
          add(
            'binding/widget-state',
            'error',
            `Widget state "${stateMatch[1]}.${stateMatch[2]}" is not statically known.`,
            { ...value.loc, column: (value.loc.column ?? 1) + stateMatch.index + 2 },
            `${value.file.path}:widget-state:${stateMatch[1]}:${stateMatch[2]}`
          );
      }
      let searchFrom = 0;
      while (true) {
        const bindingOpen = value.value.indexOf('${', searchFrom);
        if (bindingOpen < 0) break;
        const bindingClose = value.value.indexOf('}', bindingOpen + 2);
        if (bindingClose < 0) {
          add(
            'binding/syntax',
            'error',
            'Binding expression is missing a closing brace.',
            { ...value.loc, column: (value.loc.column ?? 1) + bindingOpen },
            `${value.file.path}:binding-unclosed:${semanticAnchor(value.file, value.path)}`
          );
          break;
        }
        searchFrom = bindingClose + 1;
      }
    }

  const resourceMap = new Map<string, Resource[]>();
  for (const resource of resources) {
    const key = `${resource.kind}:${normName(resource.name.split('/').pop() ?? resource.name)}`;
    const previous = resourceMap.get(key) ?? [];
    if (previous.length)
      add(
        'resource/duplicate-name',
        'error',
        `Duplicate ${resource.kind.slice(0, -1)} definition "${resource.name}".`,
        resource.loc,
        key,
        [previous[0].loc]
      );
    previous.push(resource);
    resourceMap.set(key, previous);
  }

  // Custom widget tags are resource references in Ensemble definitions.
  for (const located of values) {
    if (!located.key || typeof located.value !== 'object' || !located.value) continue;
    const widgetKey = normName(located.key);
    const isLocalWidget = localWidgetsByFile.get(located.file.path)?.has(widgetKey) ?? false;
    const localDeclaration = localWidgetInputs.get(`${located.file.path}:${widgetKey}`);
    // A root-level local widget declaration is a definition, not a widget call.
    if (isLocalWidget && located.path.length === 1) continue;
    const declaration = isLocalWidget ? localDeclaration : widgetInputs.get(widgetKey);
    if (!declaration) continue;
    if (!isLocalWidget)
      references.push({
        kind: 'widgets',
        name: located.key,
        file: located.file,
        loc: located.loc,
        token: 'widget-tag',
      });
    const args = (located.value as Record<string, unknown>).inputs;
    const callDeclaration = { ...declaration, known: new Set(declaration.known) };
    if (args && typeof args === 'object' && !Array.isArray(args))
      for (const input of Object.keys(args as Record<string, unknown>))
        if (
          !callDeclaration.known.has(input) &&
          widgetBodyUsesInput(values, declaration.file, declaration.bodyPath, input)
        )
          callDeclaration.known.add(input);
    validateInputs(
      args,
      callDeclaration,
      'widget',
      located.file,
      located.loc,
      add,
      semanticAnchor(located.file, located.path),
      mappingKeyLocations(located.file, [...located.path, 'inputs'])
    );
  }
  for (const located of values) {
    if (
      !['executeAction', 'invokeAPI'].includes(located.key ?? '') ||
      !located.value ||
      typeof located.value !== 'object' ||
      Array.isArray(located.value)
    )
      continue;
    const call = located.value as Record<string, unknown>;
    const name = typeof call.name === 'string' ? normName(call.name) : undefined;
    if (!name) continue;
    if (located.key === 'executeAction') {
      const declaration =
        localActionInputs.get(`${located.file.path}:${name}`) ?? actionInputs.get(name);
      if (declaration)
        validateInputs(
          call.inputs,
          declaration,
          'action',
          located.file,
          located.loc,
          add,
          semanticAnchor(located.file, located.path),
          mappingKeyLocations(located.file, [...located.path, 'inputs'])
        );
    } else {
      const declaration = apiDeclarations.get(name);
      if (declaration) {
        const api = declaration.schema as Record<string, unknown>;
        const inputDecl = api.inputs;
        if (inputDecl)
          validateInputs(
            call.inputs,
            parseInputDeclarationFromPlain(inputDecl),
            'API',
            located.file,
            located.loc,
            add,
            semanticAnchor(located.file, located.path),
            mappingKeyLocations(located.file, [...located.path, 'inputs'])
          );
      }
    }
  }

  for (const declaration of apiDefinitionList) {
    const root = declaration.file.value as Record<string, unknown> | undefined;
    const rawImports = root?.Import;
    const importedScripts = new Set(
      (Array.isArray(rawImports) ? rawImports : rawImports ? [rawImports] : [])
        .filter((item): item is string => typeof item === 'string')
        .map((item) =>
          item.replace(/\\/g, '/').replace(/\.js$/i, '').split('/').pop()!.toLowerCase()
        )
    );
    const invoked = references.some(
      (ref) =>
        ref.kind === 'apis' &&
        normName(ref.name) === declaration.name &&
        (ref.file.path === declaration.file.path ||
          (ref.file.kind === 'javascript' &&
            importedScripts.has(path.basename(ref.file.path).replace(/\.js$/i, '').toLowerCase())))
    );
    // A variable API name is a deliberate dispatch point. The concrete API is
    // selected at runtime (often from screen inputs), so claiming each API in
    // this definition is unused would be unsound without following that dataflow.
    const dynamicInvocation = values.some(
      (value) =>
        value.file.path === declaration.file.path &&
        value.key?.toLowerCase() === 'name' &&
        value.path.some((part) => part.toLowerCase() === 'invokeapi') &&
        typeof value.value === 'string' &&
        /\$\{/.test(value.value)
    );
    if (!invoked && !dynamicInvocation)
      add(
        'api/unused',
        'info',
        `API "${declaration.displayName}" has no statically detected invocation in this definition or its imported scripts.`,
        declaration.loc,
        `api:${declaration.file.path}:${declaration.name}`
      );
  }

  const resourceByName = new Map<string, Resource[]>();
  for (const resource of resources) {
    const key = `${resource.kind}:${normName(resource.name.split('/').pop() ?? resource.name)}`;
    const bucket = resourceByName.get(key) ?? [];
    bucket.push(resource);
    resourceByName.set(key, bucket);
  }
  const used = new Set<string>();
  const projectConfig = files.find((file) => file.path === 'ensemble.config.json')?.value as
    Record<string, unknown> | undefined;
  for (const configuredHome of configuredAppHomes(projectConfig)) {
    const home = resourceByName.get(`screens:${normName(configuredHome)}`)?.[0];
    if (home) used.add(`screens:${normName(home.name)}`);
  }
  const translationKeys = collectTranslationKeys(resources);
  for (const ref of references) {
    if (ref.kind === 'widgets' && localWidgetsByFile.get(ref.file.path)?.has(normName(ref.name)))
      continue;
    if (ref.kind === 'translation-key') {
      if (translationKeys.size > 0 && !translationKeyExistsOrHasSuffix(ref.name, translationKeys))
        add(
          'reference/missing',
          'error',
          `Translation key "${ref.name}" was not found in configured locales.`,
          ref.loc,
          `${ref.file.path}:translation:${normName(ref.name)}`
        );
      continue;
    }
    if (ref.kind === 'apis' && apiDeclarations.has(normName(ref.name))) continue;
    if (ref.kind === 'actions' && localActionsByFile.get(ref.file.path)?.has(normName(ref.name)))
      continue;
    if (ref.kind === 'assets') {
      const assetName = ref.name.replace(/^assets\//i, '').replace(/^\//, '');
      if (/^(?:https?:|data:|cdn:)/i.test(assetName) || /\$\{/.test(assetName)) continue;
      if (
        !assets.some(
          (asset) =>
            normName(asset) === normName(assetName) ||
            path.basename(asset).toLowerCase() === path.basename(assetName).toLowerCase() ||
            canonicalAssetName(asset) === canonicalAssetName(assetName)
        ) &&
        !inlineSvgNames.has(canonicalAssetName(assetName))
      ) {
        const explicitPath =
          /^assets\//i.test(ref.name) ||
          assetName.includes('/') ||
          /\.[a-z0-9]{2,6}$/i.test(assetName);
        add(
          'reference/missing',
          explicitPath ? 'error' : 'warning',
          `Referenced asset "${ref.name}" was not found under assets/.`,
          ref.loc,
          `${ref.file.path}:asset:${normName(assetName)}`
        );
      }
      continue;
    }
    const candidate = normName(ref.name);
    const basename = candidate.split('/').pop() ?? candidate;
    const target =
      resourceByName.get(`${ref.kind}:${candidate}`) ??
      resourceByName.get(`${ref.kind}:${basename}`);
    if (!target && ref.kind !== 'assets') {
      const severity: AnalysisSeverity = ref.kind === 'screens' ? 'error' : 'warning';
      add(
        'reference/missing',
        severity,
        `Referenced ${ref.kind.slice(0, -1)} "${ref.name}" was not found in local definitions.`,
        ref.loc,
        `${ref.file.path}:${ref.token}:${candidate}`
      );
      continue;
    }
    if (target) used.add(`${target[0].kind}:${normName(target[0].name)}`);
  }

  for (const value of values)
    if (value.key?.toLowerCase() === 'import') {
      const imported = Array.isArray(value.value) ? value.value : [value.value];
      for (const name of imported)
        if (typeof name === 'string') {
          const target = resourceByName.get(`scripts:${normName(name)}`);
          if (target) used.add(`scripts:${normName(target[0].name)}`);
        }
    }

  const referencedAssets = new Set(
    references.filter((ref) => ref.kind === 'assets').map((ref) => canonicalAssetName(ref.name))
  );
  for (const asset of assets)
    if (!referencedAssets.has(canonicalAssetName(asset))) {
      add(
        'asset/unused',
        'info',
        `Asset "${asset}" has no statically detected references.`,
        { file: `assets/${asset}`, line: 1, column: 1 },
        `asset:${normName(asset)}`
      );
    }

  let unusedWidgetsRemoved = 0;
  if (options.fix && applyRuleConfig('widget/unused', 'info', config)) {
    const unusedWidgets = resources.filter(
      (resource) =>
        resource.kind === 'widgets' && !used.has(`${resource.kind}:${normName(resource.name)}`)
    );
    for (const widget of unusedWidgets) {
      await fs.unlink(widget.file.absolutePath);
      deletedWidgetFiles.add(widget.file.path);
      unusedWidgetsRemoved++;
    }
    if (deletedWidgetFiles.size) {
      for (let index = resources.length - 1; index >= 0; index--)
        if (deletedWidgetFiles.has(resources[index]!.file.path)) resources.splice(index, 1);
      for (let index = files.length - 1; index >= 0; index--)
        if (deletedWidgetFiles.has(files[index]!.path)) files.splice(index, 1);
      for (let index = values.length - 1; index >= 0; index--)
        if (deletedWidgetFiles.has(values[index]!.file.path)) values.splice(index, 1);
      for (let index = references.length - 1; index >= 0; index--)
        if (deletedWidgetFiles.has(references[index]!.file.path)) references.splice(index, 1);
      for (let index = scriptSources.length - 1; index >= 0; index--)
        if (deletedWidgetFiles.has(scriptSources[index]!.file.path)) scriptSources.splice(index, 1);
      for (const file of deletedWidgetFiles) widgetIdsByFile.delete(file);
    }
  }

  let unusedScreensRemoved = 0;
  if (options.fix && applyRuleConfig('screen/unused', 'info', config)) {
    const unusedScreens = resources.filter(
      (resource) =>
        resource.kind === 'screens' &&
        !used.has(`${resource.kind}:${normName(resource.name)}`) &&
        !suppressionsFor(resource.file).some(
          (suppression) =>
            (suppression.rule === '*' || suppression.rule === 'screen/unused') &&
            (suppression.file || suppression.line === resource.loc.line)
        )
    );
    for (const screen of unusedScreens) {
      await fs.unlink(screen.file.absolutePath);
      deletedScreenFiles.add(screen.file.path);
      unusedScreensRemoved++;
    }
    if (deletedScreenFiles.size) {
      for (let index = resources.length - 1; index >= 0; index--)
        if (deletedScreenFiles.has(resources[index]!.file.path)) resources.splice(index, 1);
      for (let index = files.length - 1; index >= 0; index--)
        if (deletedScreenFiles.has(files[index]!.path)) files.splice(index, 1);
      for (let index = values.length - 1; index >= 0; index--)
        if (deletedScreenFiles.has(values[index]!.file.path)) values.splice(index, 1);
      for (let index = references.length - 1; index >= 0; index--)
        if (deletedScreenFiles.has(references[index]!.file.path)) references.splice(index, 1);
      for (let index = scriptSources.length - 1; index >= 0; index--)
        if (deletedScreenFiles.has(scriptSources[index]!.file.path)) scriptSources.splice(index, 1);
    }
  }

  for (const resource of resources) {
    if (
      ['screens', 'widgets', 'actions', 'scripts', 'apis'].includes(resource.kind) &&
      !used.has(`${resource.kind}:${normName(resource.name)}`)
    ) {
      const kindName = resource.kind === 'apis' ? 'API' : resource.kind.slice(0, -1);
      add(
        UNUSED_RULE_BY_RESOURCE_KIND[resource.kind],
        'info',
        `${kindName} "${resource.name}" has no statically detected references.`,
        resource.loc,
        `${resource.kind}:${normName(resource.name)}`
      );
    }
    const bytes = Buffer.byteLength(resource.file.content, 'utf8');
    const threshold = ruleThreshold(
      config,
      'definition/size',
      config.thresholds?.oversizedDefinitionBytes ?? 65_536
    );
    if (bytes > threshold)
      add(
        'definition/size',
        'info',
        `Definition is ${bytes} bytes (configured threshold: ${threshold}).`,
        resource.loc,
        `${resource.kind}:${normName(resource.name)}:size`
      );
  }

  checkStructure(files, values, resources, references, add);
  await checkJavaScript(files, scriptSources, add, config);
  await checkDuplication(files, scriptSources, add, config);
  await checkSecrets(files, add);

  const invalidJavaScriptEscapeFix = options.fix
    ? await fixInvalidJavaScriptNotEscapes(root, files, findings)
    : { count: 0, findings: new Set<string>() };
  if (invalidJavaScriptEscapeFix.count) {
    values.splice(0, values.length);
    for (const file of files)
      if (file.document?.contents)
        walkNodes(file.document.contents, file, (value) => values.push(value));
  }

  const unusedInputFix = options.fix
    ? await removeUnusedInputs(root, values, findings)
    : { count: 0, findings: new Set<string>() };
  if (unusedInputFix.count) {
    values.splice(0, values.length);
    for (const file of files)
      if (file.document?.contents)
        walkNodes(file.document.contents, file, (value) => values.push(value));
  }
  const invalidInputFix = options.fix
    ? await removeInvalidInputArguments(root, values, findings)
    : { count: 0, findings: new Set<string>() };
  let fixesApplied: AnalyzeResult['fixesApplied'];
  let fixedTranslationKeys = new Set<string>();
  let removedTranslationKeys = new Set<string>();
  if (options.fix) {
    const fixed = await fixMissingTranslations(
      root,
      files,
      resources,
      references,
      unusedWidgetsRemoved
    );
    fixedTranslationKeys = fixed.keys;
    removedTranslationKeys = fixed.removedKeys;
    if (
      fixed.count ||
      fixed.removedKeys.size ||
      invalidJavaScriptEscapeFix.count ||
      unusedWidgetsRemoved ||
      unusedScreensRemoved ||
      unusedInputFix.count ||
      invalidInputFix.count
    ) {
      fixesApplied = {
        count: fixed.count,
        ...(unusedInputFix.count ? { unusedInputsRemoved: unusedInputFix.count } : {}),
        ...(invalidInputFix.count ? { invalidInputsRemoved: invalidInputFix.count } : {}),
        ...(invalidJavaScriptEscapeFix.count
          ? { invalidJavaScriptEscapesRemoved: invalidJavaScriptEscapeFix.count }
          : {}),
        ...(unusedWidgetsRemoved ? { unusedWidgetsRemoved } : {}),
        ...(unusedScreensRemoved ? { unusedScreensRemoved } : {}),
        ...(fixed.removedKeys.size ? { unusedTranslationKeysRemoved: fixed.removedKeys.size } : {}),
        ...(fixed.usedBingFallback ? { usedBingFallback: true } : {}),
      };
    }
  }

  const suppressions = new Map(files.map((file) => [file.path, suppressionsFor(file)]));
  const filtered = findings.filter((finding) => {
    if (deletedWidgetFiles.has(finding.file)) return false;
    if (deletedScreenFiles.has(finding.file)) return false;
    if (unusedInputFix.findings.has(finding.fingerprint)) return false;
    if (invalidInputFix.findings.has(finding.fingerprint)) return false;
    if (invalidJavaScriptEscapeFix.findings.has(finding.fingerprint)) return false;
    if (finding.ruleId === 'translation/unused') {
      const match = finding.message.match(/^Translation key "([^"]+)"/);
      if (match && removedTranslationKeys.has(normName(match[1]))) return false;
    }
    if (finding.ruleId === 'translation/missing') {
      const match = finding.message.match(/^Locale "([^"]+)" is missing key "([^"]+)"/);
      if (match && fixedTranslationKeys.has(`${match[1].toLowerCase()}:${match[2]}`)) return false;
    }
    const rules = suppressions.get(finding.file) ?? [];
    return !rules.some(
      (suppression) =>
        (suppression.rule === '*' || suppression.rule === finding.ruleId) &&
        (suppression.file || suppression.line === finding.line)
    );
  });
  const baseline = options.baseline
    ? await readBaseline(path.resolve(root, options.baseline))
    : undefined;
  const current = baseline
    ? filtered.filter((finding) => !baseline.has(finding.fingerprint))
    : filtered;
  current.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      (a.column ?? 0) - (b.column ?? 0) ||
      a.ruleId.localeCompare(b.ruleId) ||
      a.fingerprint.localeCompare(b.fingerprint)
  );
  const unusedResourceRuleIds = new Set([
    'widget/unused',
    'screen/unused',
    'script/unused',
    'action/unused',
  ]);
  const fixPlan = options.fix
    ? current
        .filter((finding) => unusedResourceRuleIds.has(finding.ruleId))
        .map((rootFinding) => {
          const covered = current.filter(
            (finding) =>
              finding.file === rootFinding.file && finding.fingerprint !== rootFinding.fingerprint
          );
          return {
            action: 'consider-removing-unused-file' as const,
            file: rootFinding.file,
            coveredFindingCount: covered.length,
            coveredRuleIds: [...new Set(covered.map((finding) => finding.ruleId))].sort(),
          };
        })
        .filter((item) => item.coveredFindingCount > 0)
    : undefined;
  if (options.writeBaseline)
    await writeBaseline(path.resolve(root, options.writeBaseline), filtered);

  const report: AnalysisReport = {
    version: 1,
    project: '.',
    summary: {
      errors: current.filter((finding) => finding.severity === 'error').length,
      warnings: current.filter((finding) => finding.severity === 'warning').length,
      info: current.filter((finding) => finding.severity === 'info').length,
    },
    findings: current,
  };
  return {
    report,
    exitCode: report.summary.errors ? 1 : 0,
    ...(fixesApplied ? { fixesApplied } : {}),
    ...(fixPlan?.length ? { fixPlan } : {}),
  };
}

type TranslationProvider = 'google' | 'bing';
type TranslationFixItem = {
  locale: string;
  key: string;
  sourceLocale: string;
  resource: Resource;
  provider: TranslationProvider;
};
type TranslationAddition = { children: Map<string, TranslationAddition>; value?: string };

function addTranslationToTree(root: TranslationAddition, segments: string[], value: string): void {
  let current = root;
  for (const segment of segments) {
    let child = current.children.get(segment);
    if (!child) {
      child = { children: new Map() };
      current.children.set(segment, child);
    }
    current = child;
  }
  current.value = value;
}

function translationTreeValue(node: TranslationAddition): unknown {
  if (node.value !== undefined) return node.value;
  return Object.fromEntries(
    [...node.children].map(([key, child]) => [key, translationTreeValue(child)])
  );
}

function insertYamlTranslations(
  document: Document,
  source: string,
  additions: TranslationAddition
): string {
  const edits: { start: number; end: number; text: string }[] = [];

  const collect = (prefix: string[], tree: TranslationAddition): void => {
    const parent = prefix.length ? document.getIn(prefix, true) : document.contents;
    if (!isMap(parent)) return;

    const grouped = new Map<string, unknown>();
    for (const [key, child] of tree.children) {
      const childPath = [...prefix, key];
      const existing = document.getIn(childPath, true);
      if (existing === undefined) grouped.set(key, translationTreeValue(child));
      else if (isMap(existing) && child.value === undefined) collect(childPath, child);
    }
    if (!grouped.size) return;

    const blockValue = parent.flow
      ? { ...(toPlain(parent) as Record<string, unknown>), ...Object.fromEntries(grouped) }
      : Object.fromEntries(grouped);
    const block = stringify(blockValue, { lineWidth: 0 }).trimEnd();
    const range = parent.range;
    if (!range) return;
    if (parent.flow) {
      const lineStart = source.lastIndexOf('\n', Math.max(0, range[0] - 1)) + 1;
      const lineIndent = source.slice(lineStart, range[0]).match(/^[ \t]*/)?.[0].length ?? 0;
      const indent = prefix.length ? lineIndent + 2 : lineIndent;
      const replacement = `${prefix.length ? '\n' : ''}${block
        .split('\n')
        .map((line) => `${' '.repeat(indent)}${line}`)
        .join('\n')}`;
      edits.push({ start: range[0], end: range[1], text: replacement });
      return;
    }

    const firstPair = parent.items[0] as Pair | undefined;
    const firstKeyOffset: number | undefined = firstPair?.key
      ? nodeOffset(firstPair.key)
      : undefined;
    const lineStart =
      firstKeyOffset === undefined ? range[0] : source.lastIndexOf('\n', firstKeyOffset - 1) + 1;
    const indent =
      source.slice(lineStart, firstKeyOffset ?? range[0]).match(/^[ \t]*/)?.[0].length ?? 0;
    const insertion = `${range[1] > 0 && source[range[1] - 1] !== '\n' ? '\n' : ''}${block
      .split('\n')
      .map((line) => `${' '.repeat(indent)}${line}`)
      .join('\n')}\n`;
    edits.push({ start: range[1], end: range[1], text: insertion });
  };

  collect([], additions);
  let output = source;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    output = `${output.slice(0, edit.start)}${edit.text}${output.slice(edit.end)}`;
  return output;
}

function removeUnusedYamlTranslations(
  document: Document,
  source: string,
  unusedKeys: Set<string>
): { content: string; removedKeys: Set<string> } {
  const edits: { start: number; end: number }[] = [];
  const removedKeys = new Set<string>();
  const leaves = (node: unknown, prefix: string, output: string[] = []): string[] => {
    if (isMap(node)) {
      for (const pair of node.items as Pair[]) {
        const key = scalar(pair.key);
        if (key) leaves(pair.value, prefix ? `${prefix}.${key}` : key, output);
      }
    } else output.push(prefix);
    return output;
  };
  const lineRange = (pair: Pair): { start: number; end: number } | undefined => {
    const keyRange =
      pair.key && typeof pair.key === 'object' ? (pair.key as Node).range : undefined;
    if (!keyRange) return undefined;
    const start = source.lastIndexOf('\n', Math.max(0, keyRange[0] - 1)) + 1;
    const valueRange =
      pair.value && typeof pair.value === 'object' ? (pair.value as Node).range : undefined;
    const valueEnd = valueRange?.[1] ?? keyRange[1];
    // Block scalar and collection ranges can end at the start of the next
    // sibling line (including its indentation). In that case, using the next
    // newline would also delete the sibling's key and leave its value orphaned.
    const valueLineStart = source.lastIndexOf('\n', Math.max(0, valueEnd - 1)) + 1;
    const endsAtLineStart = /^[\t ]*$/.test(source.slice(valueLineStart, valueEnd));
    if (endsAtLineStart) return { start, end: valueEnd };
    const newline = source.indexOf('\n', valueEnd);
    return { start, end: newline < 0 ? source.length : newline + 1 };
  };
  const visit = (node: unknown, prefix = ''): void => {
    if (!isMap(node) || node.flow) return;
    for (const pair of node.items as Pair[]) {
      const key = scalar(pair.key);
      if (!key) continue;
      const full = prefix ? `${prefix}.${key}` : key;
      if (isMap(pair.value)) {
        const childKeys = leaves(pair.value, full);
        if (childKeys.length && childKeys.every((child) => unusedKeys.has(normName(child)))) {
          const range = lineRange(pair);
          if (range) {
            edits.push(range);
            childKeys.forEach((child) => removedKeys.add(normName(child)));
          }
        } else visit(pair.value, full);
      } else if (unusedKeys.has(normName(full))) {
        const range = lineRange(pair);
        if (range) {
          edits.push(range);
          removedKeys.add(normName(full));
        }
      }
    }
  };
  visit(document.contents);
  let content = source;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    content = content.slice(0, edit.start) + content.slice(edit.end);
  return { content, removedKeys };
}

async function removeUnusedInputs(
  root: string,
  values: LocatedValue[],
  findings: AnalysisFinding[]
): Promise<{ count: number; findings: Set<string> }> {
  const unusedLinesByFile = new Map<string, Set<number>>();
  const findingsByLocation = new Map<string, string>();
  for (const finding of findings) {
    if (finding.ruleId !== 'input/unused') continue;
    const lines = unusedLinesByFile.get(finding.file) ?? new Set<number>();
    lines.add(finding.line);
    unusedLinesByFile.set(finding.file, lines);
    findingsByLocation.set(`${finding.file}:${finding.line}`, finding.fingerprint);
  }

  const editsByFile = new Map<string, { start: number; end: number }[]>();
  const removedFindingFingerprints = new Set<string>();
  let removedCount = 0;
  for (const declaration of values) {
    if (declaration.key?.toLowerCase() !== 'inputs' || !Array.isArray(declaration.value)) continue;
    const unusedLines = unusedLinesByFile.get(declaration.file.path);
    const inputNode = nodeAtPath(declaration.file.document?.contents, declaration.path);
    if (!unusedLines?.size || !isSeq(inputNode) || inputNode.flow) continue;

    const unusedItems = inputNode.items.filter((item) => {
      const location = nodeLocation(declaration.file, item as Node);
      return unusedLines.has(location.line) && typeof scalar(item) === 'string';
    });
    if (!unusedItems.length) continue;

    const edits = editsByFile.get(declaration.file.path) ?? [];
    if (unusedItems.length === inputNode.items.length) {
      const parentPath = declaration.path.slice(0, -1);
      const parent = nodeAtPath(declaration.file.document?.contents, parentPath);
      const inputKey = declaration.path[declaration.path.length - 1]?.toLowerCase();
      if (!isMap(parent) || !inputKey) continue;
      const pair = (parent.items as Pair[]).find(
        (entry) => scalar(entry.key)?.toLowerCase() === inputKey
      );
      const keyRange = pair?.key && typeof pair.key === 'object' ? (pair.key as Node).range : null;
      if (!pair || !keyRange) continue;
      const source = declaration.file.content;
      const start = source.lastIndexOf('\n', Math.max(0, keyRange[0] - 1)) + 1;
      const valueRange =
        pair.value && typeof pair.value === 'object' ? (pair.value as Node).range : null;
      const valueEnd = valueRange?.[1] ?? keyRange[1];
      const valueLineStart = source.lastIndexOf('\n', Math.max(0, valueEnd - 1)) + 1;
      const endsAtLineStart = /^[\t ]*$/.test(source.slice(valueLineStart, valueEnd));
      const newline = source.indexOf('\n', valueEnd);
      const end = endsAtLineStart ? valueEnd : newline < 0 ? source.length : newline + 1;
      edits.push({ start, end });
      for (const item of unusedItems) {
        const location = nodeLocation(declaration.file, item as Node);
        const fingerprint = findingsByLocation.get(`${location.file}:${location.line}`);
        if (fingerprint) removedFindingFingerprints.add(fingerprint);
        removedCount++;
      }
    } else {
      for (const item of unusedItems) {
        const node = item as Node;
        if (!node.range) continue;
        const source = declaration.file.content;
        const start = source.lastIndexOf('\n', Math.max(0, node.range[0] - 1)) + 1;
        const newline = source.indexOf('\n', node.range[1]);
        edits.push({ start, end: newline < 0 ? source.length : newline + 1 });
        const location = nodeLocation(declaration.file, node);
        const fingerprint = findingsByLocation.get(`${location.file}:${location.line}`);
        if (fingerprint) removedFindingFingerprints.add(fingerprint);
        removedCount++;
      }
    }
    editsByFile.set(declaration.file.path, edits);
  }

  for (const [filePath, edits] of editsByFile) {
    const file = values.find((value) => value.file.path === filePath)?.file;
    if (!file || !file.document || !edits.length) continue;
    let content = file.content;
    for (const edit of edits.sort((a, b) => b.start - a.start))
      content = content.slice(0, edit.start) + content.slice(edit.end);
    await fs.writeFile(path.resolve(root, file.path), content, 'utf8');
    const lineCounter = new LineCounter();
    file.content = content;
    file.document = parseDocument(content, {
      lineCounter,
      uniqueKeys: true,
      keepSourceTokens: true,
      prettyErrors: false,
    });
    file.lineCounter = lineCounter;
    file.value = file.document.contents ? toPlain(file.document.contents) : undefined;
  }
  return { count: removedCount, findings: removedFindingFingerprints };
}

async function removeInvalidInputArguments(
  root: string,
  values: LocatedValue[],
  findings: AnalysisFinding[]
): Promise<{ count: number; findings: Set<string> }> {
  const invalidByFile = new Map<string, Map<number, AnalysisFinding[]>>();
  for (const finding of findings) {
    if (!/^Unknown (?:widget|action) input "/.test(finding.message)) continue;
    const lines = invalidByFile.get(finding.file) ?? new Map<number, AnalysisFinding[]>();
    const lineFindings = lines.get(finding.line) ?? [];
    lineFindings.push(finding);
    lines.set(finding.line, lineFindings);
    invalidByFile.set(finding.file, lines);
  }

  const editsByFile = new Map<string, { start: number; end: number }[]>();
  const removedFindings = new Set<string>();
  let count = 0;
  for (const inputValue of values) {
    if (inputValue.key?.toLowerCase() !== 'inputs') continue;
    const lines = invalidByFile.get(inputValue.file.path);
    const inputMap = nodeAtPath(inputValue.file.document?.contents, inputValue.path);
    if (!lines?.size || !isMap(inputMap) || inputMap.flow) continue;

    const pairs = inputMap.items as Pair[];
    const invalidPairs = pairs.filter((pair) => {
      if (!pair.key || typeof pair.key !== 'object') return false;
      return lines.has(nodeLocation(inputValue.file, pair.key as Node).line);
    });
    if (!invalidPairs.length) continue;

    const edits = editsByFile.get(inputValue.file.path) ?? [];
    const addPairFindings = (pair: Pair) => {
      if (!pair.key || typeof pair.key !== 'object') return;
      const line = nodeLocation(inputValue.file, pair.key as Node).line;
      for (const finding of lines.get(line) ?? []) {
        removedFindings.add(finding.fingerprint);
        count++;
      }
    };
    const source = inputValue.file.content;
    const pairRange = (pair: Pair): { start: number; end: number } | undefined => {
      const keyRange = pair.key && typeof pair.key === 'object' ? (pair.key as Node).range : null;
      if (!keyRange) return undefined;
      const start = source.lastIndexOf('\n', Math.max(0, keyRange[0] - 1)) + 1;
      const valueRange =
        pair.value && typeof pair.value === 'object' ? (pair.value as Node).range : null;
      const valueEnd = valueRange?.[1] ?? keyRange[1];
      const valueLineStart = source.lastIndexOf('\n', Math.max(0, valueEnd - 1)) + 1;
      if (/^[\t ]*$/.test(source.slice(valueLineStart, valueEnd))) return { start, end: valueEnd };
      const newline = source.indexOf('\n', valueEnd);
      return { start, end: newline < 0 ? source.length : newline + 1 };
    };

    if (invalidPairs.length === pairs.length) {
      const parent = nodeAtPath(inputValue.file.document?.contents, inputValue.path.slice(0, -1));
      if (!isMap(parent)) continue;
      const inputsPair = (parent.items as Pair[]).find(
        (pair) => scalar(pair.key)?.toLowerCase() === 'inputs'
      );
      const range = inputsPair && pairRange(inputsPair);
      if (!range) continue;
      edits.push(range);
      invalidPairs.forEach(addPairFindings);
    } else {
      for (const pair of invalidPairs) {
        const range = pairRange(pair);
        if (!range) continue;
        edits.push(range);
        addPairFindings(pair);
      }
    }
    editsByFile.set(inputValue.file.path, edits);
  }

  for (const [filePath, edits] of editsByFile) {
    const file = values.find((value) => value.file.path === filePath)?.file;
    if (!file?.document) continue;
    let content = file.content;
    for (const edit of edits.sort((a, b) => b.start - a.start))
      content = content.slice(0, edit.start) + content.slice(edit.end);
    await fs.writeFile(path.resolve(root, file.path), content, 'utf8');
    const lineCounter = new LineCounter();
    file.content = content;
    file.document = parseDocument(content, {
      lineCounter,
      uniqueKeys: true,
      keepSourceTokens: true,
      prettyErrors: false,
    });
    file.lineCounter = lineCounter;
    file.value = file.document.contents ? toPlain(file.document.contents) : undefined;
  }
  return { count, findings: removedFindings };
}

function sourceOffsetAtLocation(source: string, line: number, column: number): number {
  let offset = 0;
  for (let currentLine = 1; currentLine < line; currentLine++) {
    const newline = source.indexOf('\n', offset);
    if (newline < 0) return source.length;
    offset = newline + 1;
  }
  return Math.min(source.length, offset + Math.max(0, column - 1));
}

async function fixInvalidJavaScriptNotEscapes(
  root: string,
  files: ParsedSource[],
  findings: AnalysisFinding[]
): Promise<{ count: number; findings: Set<string> }> {
  const editsByFile = new Map<string, { start: number; end: number; fingerprint: string }[]>();
  for (const finding of findings) {
    if (
      finding.ruleId !== 'javascript/syntax' ||
      !finding.message.includes('Expecting Unicode escape sequence \\uXXXX')
    )
      continue;
    const file = files.find((item) => item.path === finding.file);
    if (!file) continue;
    const operatorOffset = sourceOffsetAtLocation(file.content, finding.line, finding.column ?? 1);
    // ESLint points at the `!`; only repair the exact invalid `\\!` token.
    // This avoids changing quoted text, regular expressions, or other escapes.
    if (file.content[operatorOffset] !== '!' || file.content[operatorOffset - 1] !== '\\') continue;
    const edits = editsByFile.get(file.path) ?? [];
    edits.push({
      start: operatorOffset - 1,
      end: operatorOffset,
      fingerprint: finding.fingerprint,
    });
    editsByFile.set(file.path, edits);
  }

  const removedFindings = new Set<string>();
  let count = 0;
  for (const [filePath, edits] of editsByFile) {
    const file = files.find((item) => item.path === filePath);
    if (!file) continue;
    let content = file.content;
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      content = `${content.slice(0, edit.start)}${content.slice(edit.end)}`;
      removedFindings.add(edit.fingerprint);
      count++;
    }
    await fs.writeFile(path.resolve(root, file.path), content, 'utf8');
    file.content = content;
    if (file.kind === 'yaml') {
      const lineCounter = new LineCounter();
      file.document = parseDocument(content, {
        lineCounter,
        uniqueKeys: true,
        keepSourceTokens: true,
        prettyErrors: false,
      });
      file.lineCounter = lineCounter;
      file.value = file.document.contents ? toPlain(file.document.contents) : undefined;
    }
  }
  return { count, findings: removedFindings };
}

type DynamicTranslationReferences = { prefixes: Set<string>; unknown: boolean };

function dynamicTranslationReferences(
  files: ParsedSource[],
  knownKeys: Set<string>
): DynamicTranslationReferences {
  const prefixes = new Set<string>();
  let unknown = false;
  for (const file of files) {
    const content = file.content;
    // A translation literal may be a stem that the application completes at
    // runtime (for example `r@feature.title` + `_mobile`). Preserve existing
    // locale variants and don't report the stem itself as a missing key.
    const translationLiterals = /\br@([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)/gi;
    for (let match: RegExpExecArray | null; (match = translationLiterals.exec(content));) {
      const stem = normName(match[1]!);
      if ([...knownKeys].some((key) => key.startsWith(`${stem}_`))) prefixes.add(`${stem}_`);
    }
    const interpolated = /\br@([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.?)\$\{/gi;
    for (let match: RegExpExecArray | null; (match = interpolated.exec(content));)
      prefixes.add(normName(match[1]!));

    const namespacePrefixes = [
      ...content.matchAll(/['"]([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\.['"]\s*\+/g),
    ].map((match) => `${normName(match[1]!)}.`);
    const concatenations = /\br@\s*(['"])([^'"]*)\1\s*\+/gi;
    for (let match: RegExpExecArray | null; (match = concatenations.exec(content));) {
      const literal = normName(match[2]!.trim());
      if (literal && knownKeys.has(literal)) continue;
      if (match[2]!.trim().endsWith('.')) {
        prefixes.add(`${literal}.`);
        continue;
      }
      if (literal) {
        const matchingPrefix = namespacePrefixes.find((prefix) =>
          [...knownKeys].some((key) => key.startsWith(prefix))
        );
        if (matchingPrefix) prefixes.add(matchingPrefix);
        else unknown = true;
        continue;
      }
      if (namespacePrefixes.length) namespacePrefixes.forEach((prefix) => prefixes.add(prefix));
      else unknown = true;
    }

    // JavaScript may concatenate after either a bare marker (`"r@" + key`)
    // or a partial key (`'r@feature.' + suffix`). The static reference scan
    // cannot resolve those results, so preserve the literal prefix when there
    // is one, or infer scope from a namespace assembled elsewhere in the file.
    const splitTranslation = /(['"])[^'"]*r@([A-Za-z0-9_.-]*)\1\s*\+/g;
    for (let match: RegExpExecArray | null; (match = splitTranslation.exec(content));) {
      const literalPrefix = normName(match[2]!.trim());
      if (literalPrefix) prefixes.add(literalPrefix);
      else if (namespacePrefixes.length)
        namespacePrefixes.forEach((prefix) => prefixes.add(prefix));
      else unknown = true;
    }
  }
  return { prefixes, unknown };
}

function isTranslationKeyUsed(
  key: string,
  staticallyUsed: Set<string>,
  dynamic: DynamicTranslationReferences
): boolean {
  const normalized = normName(key);
  return (
    staticallyUsed.has(normalized) ||
    dynamic.unknown ||
    [...dynamic.prefixes].some((prefix) => normalized.startsWith(prefix))
  );
}

function isFrameworkTranslationKey(key: string): boolean {
  const normalized = normName(key);
  return normalized === 'ensemble' || normalized.startsWith('ensemble.');
}

async function translateChunkWithBing(
  items: { key: string; text: string }[],
  sourceLocale: string,
  locale: string,
  proxyAgents?: unknown
): Promise<string[]> {
  const bingModule = await import('bing-translate-api');
  const output = new Array<string>(items.length);
  const concurrency = Math.min(4, items.length);
  let nextIndex = 0;
  let failure: Error | undefined;
  const worker = async () => {
    while (failure === undefined) {
      const index = nextIndex++;
      const item = items[index];
      if (!item) return;
      if (item.text.length > 1000) {
        failure = new Error(
          `key "${item.key}" is ${item.text.length} characters; Bing Translator supports at most 1000 characters per request`
        );
        return;
      }
      try {
        const result = await bingModule.translate(
          item.text,
          sourceLocale,
          locale,
          false,
          false,
          undefined,
          proxyAgents as Parameters<typeof bingModule.translate>[6]
        );
        if (!result || typeof result.translation !== 'string' || !result.translation.trim())
          throw new Error(`Bing Translator returned no text for key "${item.key}".`);
        output[index] = result.translation;
      } catch (error) {
        failure = new Error(
          `key "${item.key}": ${error instanceof Error ? error.message : String(error)}`
        );
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (failure) throw failure;
  return output;
}

function flattenTranslations(
  value: unknown,
  prefix = '',
  output = new Map<string, unknown>()
): Map<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return output;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (child && typeof child === 'object' && !Array.isArray(child))
      flattenTranslations(child, full, output);
    else output.set(full, child);
  }
  return output;
}

async function fixMissingTranslations(
  root: string,
  files: ParsedSource[],
  resources: Resource[],
  references: Ref[],
  unusedWidgetsRemoved = 0
): Promise<{
  count: number;
  keys: Set<string>;
  items: TranslationFixItem[];
  removedKeys: Set<string>;
  usedBingFallback: boolean;
}> {
  const manifest = files.find((file) => file.path === '.manifest.json')?.value as
    Record<string, unknown> | undefined;
  const languages = Array.isArray(manifest?.languages)
    ? manifest.languages.filter((value): value is string => typeof value === 'string')
    : [];
  const translations = resources.filter((resource) => resource.kind === 'translations');
  const usedTranslationKeys = new Set(
    references
      .filter((reference) => reference.kind === 'translation-key')
      .map((reference) => normName(reference.name))
  );
  const allTranslationKeys = new Set(
    translations.flatMap((resource) =>
      [...flattenTranslations(resource.file.value).keys()].map((key) => normName(key))
    )
  );
  // The `ensemble.*` namespace is consumed by the framework runtime, outside
  // the app source tree analyzed here. Keep those keys even without app-level
  // `r@` references.
  for (const key of allTranslationKeys)
    if (isFrameworkTranslationKey(key)) usedTranslationKeys.add(key);
  const dynamicReferences = dynamicTranslationReferences(files, allTranslationKeys);
  const unusedKeys = new Set(
    [...allTranslationKeys].filter(
      (key) => !isTranslationKeyUsed(key, usedTranslationKeys, dynamicReferences)
    )
  );
  const removedKeys = new Set<string>();
  for (const resource of translations) {
    if (!resource.file.document || resource.file.parseFailed || !unusedKeys.size) continue;
    const result = removeUnusedYamlTranslations(
      resource.file.document,
      resource.file.content,
      unusedKeys
    );
    if (result.content === resource.file.content) continue;
    await fs.writeFile(path.resolve(root, resource.file.path), result.content, 'utf8');
    resource.file.content = result.content;
    const lineCounter = new LineCounter();
    resource.file.document = parseDocument(result.content, {
      lineCounter,
      uniqueKeys: true,
      keepSourceTokens: true,
      prettyErrors: false,
    });
    resource.file.lineCounter = lineCounter;
    resource.file.value = resource.file.document.contents
      ? toPlain(resource.file.document.contents)
      : undefined;
    result.removedKeys.forEach((key) => removedKeys.add(key));
  }
  for (const key of removedKeys)
    if (
      translations.some((resource) =>
        [...flattenTranslations(resource.file.value).keys()].some(
          (existing) => normName(existing) === key
        )
      )
    )
      removedKeys.delete(key);
  if (languages.length < 2 || translations.length < 2)
    return { count: 0, keys: new Set(), items: [], removedKeys, usedBingFallback: false };
  const locales = new Map<string, Map<string, unknown>>();
  for (const resource of translations) {
    const locale = resource.name
      .split('/')
      .pop()!
      .replace(/\.[^.]+$/, '')
      .toLowerCase();
    locales.set(locale, flattenTranslations(resource.file.value));
  }
  const configuredDefault =
    typeof manifest?.defaultLanguage === 'string'
      ? manifest.defaultLanguage.toLowerCase()
      : undefined;
  const sourceLocale =
    configuredDefault && locales.has(configuredDefault)
      ? configuredDefault
      : [...locales.entries()].sort((a, b) => b[1].size - a[1].size)[0]?.[0];
  if (!sourceLocale)
    return { count: 0, keys: new Set(), items: [], removedKeys, usedBingFallback: false };
  const source = locales.get(sourceLocale)!;
  const todo: { locale: string; key: string; text: string; resource: Resource }[] = [];
  for (const [locale, entries] of locales) {
    if (locale === sourceLocale) continue;
    const resource = translations.find(
      (item) =>
        item.name
          .split('/')
          .pop()!
          .replace(/\.[^.]+$/, '')
          .toLowerCase() === locale
    );
    if (!resource?.file.document) continue;
    for (const [key, text] of source)
      if (
        !entries.has(key) &&
        isTranslationKeyUsed(key, usedTranslationKeys, dynamicReferences) &&
        typeof text === 'string'
      )
        todo.push({ locale, key, text, resource });
  }
  if (!todo.length)
    return { count: 0, keys: new Set(), items: [], removedKeys, usedBingFallback: false };
  const translated = new Map<string, { text: string; provider: TranslationProvider }>();
  const proxyUrl =
    process.env.HTTPS_PROXY?.trim() ||
    process.env.https_proxy?.trim() ||
    process.env.ALL_PROXY?.trim() ||
    process.env.all_proxy?.trim() ||
    process.env.HTTP_PROXY?.trim() ||
    process.env.http_proxy?.trim();
  const googleProxyDispatcher = proxyUrl
    ? new (await import('undici')).ProxyAgent(proxyUrl)
    : undefined;
  const bingProxyAgent = proxyUrl
    ? new (await import('https-proxy-agent')).HttpsProxyAgent(proxyUrl)
    : undefined;
  const translateModule = await import('google-translate-api-x');
  const translate = translateModule.default as unknown as (
    texts: string[],
    options: {
      from: string;
      to: string;
      forceBatch: true;
      rejectOnPartialFail: true;
    }
  ) => Promise<Array<{ text: string }>>;
  const byLocale = new Map<string, typeof todo>();
  for (const item of todo) byLocale.set(item.locale, [...(byLocale.get(item.locale) ?? []), item]);
  let googleAvailable = true;
  let googleFailure = '';
  let usedBingFallback = false;
  for (const [locale, items] of byLocale) {
    for (let index = 0; index < items.length; index += 50) {
      const chunk = items.slice(index, index + 50);
      if (googleAvailable) {
        try {
          const responses = await translate(
            chunk.map((item) => item.text),
            {
              from: sourceLocale,
              to: locale,
              forceBatch: true,
              rejectOnPartialFail: true,
              ...(googleProxyDispatcher
                ? { requestOptions: { dispatcher: googleProxyDispatcher } }
                : {}),
            }
          );
          responses.forEach((response, responseIndex) => {
            if (typeof response?.text !== 'string' || response.text.length === 0)
              throw new Error(`Google Translate returned no translation for locale "${locale}".`);
            translated.set(`${locale}:${chunk[responseIndex]!.key}`, {
              text: response.text,
              provider: 'google',
            });
          });
          continue;
        } catch (error) {
          googleAvailable = false;
          googleFailure = error instanceof Error ? error.message : String(error);
        }
      }

      try {
        const responses = await translateChunkWithBing(
          chunk,
          sourceLocale,
          locale,
          bingProxyAgent ? { https: bingProxyAgent } : undefined
        );
        responses.forEach((response, responseIndex) => {
          translated.set(`${locale}:${chunk[responseIndex]!.key}`, {
            text: response,
            provider: 'bing',
          });
        });
        usedBingFallback = true;
      } catch (error) {
        const bingFailure = error instanceof Error ? error.message : String(error);
        await Promise.all([
          googleProxyDispatcher?.close(),
          bingProxyAgent ? Promise.resolve(bingProxyAgent.destroy()) : undefined,
        ]);
        throw new Error(
          `Google Translate failed${googleFailure ? ` (${googleFailure})` : ''}; Bing Translator fallback failed for locale "${locale}" (${chunk.length} key${chunk.length === 1 ? '' : 's'}): ${bingFailure}. Check internet access and firewall settings. If your network requires a proxy, set HTTPS_PROXY (or HTTP_PROXY) to its URL, then retry. No new translations were written.${removedKeys.size ? ` ${removedKeys.size} unused key${removedKeys.size === 1 ? '' : 's'} were removed before the request.` : ''}${unusedWidgetsRemoved ? ` ${unusedWidgetsRemoved} unused widget file${unusedWidgetsRemoved === 1 ? '' : 's'} were removed before the request.` : ''}`
        );
      }
    }
  }
  await Promise.all([
    googleProxyDispatcher?.close(),
    bingProxyAgent ? Promise.resolve(bingProxyAgent.destroy()) : undefined,
  ]);
  const written = new Map<Resource, TranslationFixItem[]>();
  const additions = new Map<Resource, TranslationAddition>();
  for (const item of todo) {
    const document = item.resource.file.document!;
    const translation = translated.get(`${item.locale}:${item.key}`);
    if (!translation) continue;
    const segments = item.key.split('.');
    let safe = true;
    for (let index = 1; index < segments.length; index++) {
      const parent = document.getIn(segments.slice(0, index), true);
      if (
        parent !== undefined &&
        (!parent || typeof parent !== 'object' || Array.isArray(parent) || isScalar(parent))
      ) {
        safe = false;
        break;
      }
    }
    if (!safe) continue;
    let tree = additions.get(item.resource);
    if (!tree) {
      tree = { children: new Map() };
      additions.set(item.resource, tree);
    }
    addTranslationToTree(tree, segments, translation.text);
    written.set(item.resource, [
      ...(written.get(item.resource) ?? []),
      {
        locale: item.locale,
        key: item.key,
        sourceLocale,
        resource: item.resource,
        provider: translation.provider,
      },
    ]);
  }
  for (const resource of written.keys()) {
    const tree = additions.get(resource);
    if (!tree) continue;
    const updated = insertYamlTranslations(resource.file.document!, resource.file.content, tree);
    await fs.writeFile(path.resolve(root, resource.file.path), updated, 'utf8');
  }
  const items = [...written.values()].flat();
  return {
    count: items.length,
    keys: new Set(items.map((item) => `${item.locale}:${item.key}`)),
    items,
    removedKeys,
    usedBingFallback,
  };
}

async function readBaseline(file: string): Promise<Set<string>> {
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8')) as {
      version?: number;
      fingerprints?: string[];
    };
    if (
      data.version !== 1 ||
      !Array.isArray(data.fingerprints) ||
      data.fingerprints.some((value) => typeof value !== 'string')
    )
      throw new Error('Baseline must have version 1 and a fingerprints array.');
    return new Set(data.fingerprints);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(`Baseline file not found: ${file}`);
    throw new Error(
      `Invalid baseline ${file}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

async function writeBaseline(file: string, findings: AnalysisFinding[]): Promise<void> {
  const fingerprints = [...new Set(findings.map((finding) => finding.fingerprint))].sort();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify({ version: 1, fingerprints }, null, 2)}\n`, 'utf8');
}

function checkStructure(
  files: ParsedSource[],
  values: LocatedValue[],
  resources: Resource[],
  references: Ref[],
  add: (
    id: string,
    severity: AnalysisSeverity,
    message: string,
    loc: AnalysisLocation,
    context?: string,
    related?: AnalysisLocation[]
  ) => void
): void {
  const manifest = files.find((file) => file.path === '.manifest.json')?.value as
    Record<string, unknown> | undefined;
  const declaredLanguages = Array.isArray(manifest?.languages)
    ? manifest.languages.filter((value): value is string => typeof value === 'string')
    : [];
  const translations = resources.filter((resource) => resource.kind === 'translations');
  const usedTranslationKeys = new Set(
    references
      .filter((reference) => reference.kind === 'translation-key')
      .map((reference) => normName(reference.name))
  );
  for (const resource of translations)
    for (const key of flattenTranslations(resource.file.value).keys())
      if (isFrameworkTranslationKey(key)) usedTranslationKeys.add(normName(key));
  const translationLocations = new Map<
    string,
    { key: string; resource: Resource; loc: AnalysisLocation }[]
  >();
  for (const resource of translations) {
    const visitKeys = (node: Node | null | undefined, prefix = ''): void => {
      if (!isMap(node)) return;
      for (const pair of node.items as Pair[]) {
        const key = scalar(pair.key);
        if (!key) continue;
        const full = prefix ? `${prefix}.${key}` : key;
        if (isMap(pair.value) || isSeq(pair.value)) visitKeys(pair.value as Node, full);
        else {
          const bucket = translationLocations.get(normName(full)) ?? [];
          bucket.push({ key: full, resource, loc: nodeLocation(resource.file, pair.key as Node) });
          translationLocations.set(normName(full), bucket);
        }
      }
    };
    visitKeys(resource.file.document?.contents);
  }
  const dynamicReferences = dynamicTranslationReferences(
    files,
    new Set(translationLocations.keys())
  );
  const defaultLocale =
    typeof manifest?.defaultLanguage === 'string' ? manifest.defaultLanguage.toLowerCase() : '';
  for (const [normalizedKey, locations] of translationLocations) {
    if (isTranslationKeyUsed(normalizedKey, usedTranslationKeys, dynamicReferences)) continue;
    const primary =
      locations.find(
        ({ resource }) =>
          resource.name
            .split('/')
            .pop()!
            .replace(/\.[^.]+$/, '')
            .toLowerCase() === defaultLocale
      ) ?? locations[0];
    if (!primary) continue;
    add(
      'translation/unused',
      'info',
      `Translation key "${primary.key}" has no statically detected app references.`,
      primary.loc,
      normalizedKey,
      locations.filter((location) => location !== primary).map((location) => location.loc)
    );
  }
  if (declaredLanguages.length > 1 && translations.length > 1) {
    const byLanguage = new Map<string, Set<string>>();
    for (const resource of translations) {
      const data = resource.file.value;
      if (data && typeof data === 'object') {
        const keys = new Set<string>();
        const visit = (value: unknown, prefix = '') => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return;
          for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
            const full = prefix ? `${prefix}.${key}` : key;
            if (child && typeof child === 'object' && !Array.isArray(child)) visit(child, full);
            else keys.add(full);
          }
        };
        visit(data);
        byLanguage.set(resource.name.split('/').pop()!.toLowerCase(), keys);
      }
    }
    const configuredDefault = files.find((file) => file.path === '.manifest.json')?.value as
      Record<string, unknown> | undefined;
    const defaultLocale =
      typeof configuredDefault?.defaultLanguage === 'string'
        ? configuredDefault.defaultLanguage.toLowerCase()
        : undefined;
    const canonical =
      (defaultLocale && byLanguage.get(defaultLocale)) ??
      [...byLanguage.entries()].sort((a, b) => b[1].size - a[1].size)[0]?.[1];
    if (canonical) {
      for (const [locale, keys] of byLanguage)
        for (const key of canonical)
          if (usedTranslationKeys.has(normName(key)) && !keys.has(key)) {
            const resource = translations.find(
              (item) => item.name.split('/').pop()!.toLowerCase() === locale
            )!;
            add(
              'translation/missing',
              'warning',
              `Locale "${locale}" is missing key "${key}"; the runtime falls back to the default locale.`,
              resource.loc,
              `${locale}:${key}`
            );
          }
    }
  }

  for (const resource of translations) {
    const document = resource.file.document;
    if (!document?.contents) continue;
    const locale = resource.name
      .split('/')
      .pop()!
      .replace(/\.[^.]+$/, '');
    for (const markerLine of (document.commentBefore ?? '').split('\n')) {
      const marker = markerLine.replace(/^\s*#?\s*/, '');
      const match = marker.match(
        /^ensemble-analyze-translation-review:(google-translate-api-x|mymemory|placeholder):(.+)$/
      );
      if (!match) continue;
      const detail =
        match[1] === 'google-translate-api-x'
          ? 'was machine translated with Google Translate'
          : match[1] === 'mymemory'
            ? 'was machine translated with MyMemory'
            : 'is an untranslated placeholder';
      add(
        'translation/review',
        'warning',
        `Locale "${locale}" key "${match[2]}" ${detail}; review it and remove the analyzer marker.`,
        resource.loc,
        `${locale}:${match[2]}:review:${marker}`
      );
    }
    const visit = (node: Node | null | undefined, prefix = '') => {
      if (isMap(node))
        for (const pair of node.items as Pair[]) {
          const key = scalar(pair.key);
          if (!key) continue;
          const full = prefix ? `${prefix}.${key}` : key;
          if (isMap(pair.value) || isSeq(pair.value)) visit(pair.value, full);
        }
      else if (isSeq(node))
        for (const child of node.items) if (isMap(child) || isSeq(child)) visit(child, prefix);
    };
    visit(document.contents);
  }

  // The CLI does not bundle authoritative runtime deprecation metadata yet.

  // Known, unambiguous recursion graph from widget declarations and calls.
  const widgets = resources.filter((resource) => resource.kind === 'widgets');
  const graph = new Map<string, Set<string>>();
  for (const widget of widgets) {
    const outgoing = new Set<string>();
    for (const ref of references)
      if (ref.file === widget.file && ref.kind === 'widgets') {
        const target = widgets.find(
          (entry) => normName(entry.name.split('/').pop()!) === normName(ref.name)
        );
        if (target) outgoing.add(target.name);
      }
    graph.set(widget.name, outgoing);
  }
  const active = new Set<string>();
  const done = new Set<string>();
  const visit = (name: string, stack: string[]) => {
    if (active.has(name)) {
      const widget = widgets.find((item) => item.name === name);
      if (widget)
        add(
          'reference/cycle',
          'warning',
          `Potential recursive widget dependency: ${[...stack, name].join(' → ')}.`,
          widget.loc,
          [...stack, name].sort().join(':')
        );
      return;
    }
    if (done.has(name)) return;
    active.add(name);
    for (const next of graph.get(name) ?? []) visit(next, [...stack, name]);
    active.delete(name);
    done.add(name);
  };
  for (const name of graph.keys()) visit(name, []);

  for (const value of values) {
    const key = value.key?.toLowerCase() ?? '';
    const expression = typeof value.value === 'string' ? value.value : '';
    if (expression.includes('${') && /\$\{[^}]+\$\{/.test(expression)) {
      add(
        'binding/syntax',
        'error',
        'Binding expression contains an unclosed or nested expression.',
        value.loc,
        `${value.file.path}:${key}:${expression.replace(/\s+/g, ' ').slice(0, 40)}`
      );
    }
    if (
      /^(api|invokeapi)$/i.test(key) &&
      value.path.some((part) => /^(for|while|repeat|loop)$/i.test(part))
    ) {
      add(
        'performance/unbounded',
        'warning',
        'API invocation appears inside a loop.',
        value.loc,
        `${value.file.path}:${value.path.join('.')}`
      );
    }
    if (key === 'inputs' && Array.isArray(value.value)) {
      const definition = resources.find(
        (item) => ['widgets', 'actions'].includes(item.kind) && item.file === value.file
      );
      if (definition) {
        const usedInputs = new Set<string>();
        const declaredInputs = value.value.filter(
          (input): input is string => typeof input === 'string'
        );
        const declaredInputKeys = new Set(declaredInputs.map((input) => input.toLowerCase()));
        const inputLocations = new Map<string, AnalysisLocation>();
        const inputNode = nodeAtPath(value.file.document?.contents, value.path);
        if (isSeq(inputNode))
          for (const item of inputNode.items) {
            const input = scalar(item);
            if (input && item && typeof item === 'object')
              inputLocations.set(input, nodeLocation(value.file, item as Node));
          }
        for (const item of values)
          if (item.file === value.file) {
            // Forwarding an input to a nested widget/action is also a real use.
            if (
              item.key &&
              declaredInputKeys.has(item.key.toLowerCase()) &&
              item.path.some((part) => part.toLowerCase() === 'body')
            ) {
              const declaredInput = declaredInputs.find(
                (input) => input.toLowerCase() === item.key!.toLowerCase()
              );
              if (declaredInput) usedInputs.add(declaredInput);
            }
            if (typeof item.value !== 'string') continue;
            const re = /\$\{([^{}]+)\}/g;
            let match: RegExpExecArray | null;
            while ((match = re.exec(item.value))) {
              // Ignore quoted text so a coincidental string literal does not count as a reference.
              const expression = match[1].replace(/(['"`])(?:\\.|(?!\1)[^\\])*?\1/g, ' ');
              for (const input of declaredInputs)
                if (
                  new RegExp(
                    `(^|[^\\w$])${input.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}($|[^\\w$])`
                  ).test(expression)
                )
                  usedInputs.add(input);
            }
            // Inputs are also available as local names in executeCode bodies, where
            // references do not use YAML's ${...} binding syntax.
            if (
              item.key?.toLowerCase() === 'body' &&
              item.path[item.path.length - 2]?.toLowerCase() === 'executecode'
            ) {
              for (const input of declaredInputs)
                if (
                  new RegExp(
                    `(^|[^\\w$])${input.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}($|[^\\w$])`
                  ).test(item.value)
                )
                  usedInputs.add(input);
            }
          }
        for (const input of value.value)
          if (typeof input === 'string' && !usedInputs.has(input)) {
            add(
              'input/unused',
              'info',
              `Declared ${definition.kind.slice(0, -1)} input "${input}" is not statically referenced.`,
              inputLocations.get(input) ?? value.loc,
              `${definition.name}:${input}`
            );
          }
      }
    }
  }
}

async function checkJavaScript(
  files: ParsedSource[],
  embedded: { file: ParsedSource; code: string; offset: number; context: string }[],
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

async function checkDuplication(
  files: ParsedSource[],
  embedded: { file: ParsedSource; code: string; offset: number; context: string }[],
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
  sourceById: Map<string, { file: ParsedSource; offset: number; kind: 'yaml' | 'javascript' }>,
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

async function checkSecrets(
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
