import fs from 'node:fs/promises';
import path from 'node:path';
import { isAlias, isMap, isScalar, isSeq, parseDocument, type Pair } from 'yaml';
import {
  normName,
  scalar,
  type AnalyzerReference,
  type AnalyzerResource,
  type LocatedValue,
} from './shared.js';
import type { ParsedSource } from './types.js';
import { yamlPairLineRange } from './fixes.js';

type ScriptSource = { file: ParsedSource; code: string };

export function buildWidgetFilesByScreen(
  resources: AnalyzerResource[],
  references: AnalyzerReference[]
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const widgets = new Map<string, AnalyzerResource[]>();
  for (const resource of resources) {
    if (resource.kind !== 'widgets') continue;
    const name = normName(resource.name.split('/').pop() ?? resource.name);
    widgets.set(name, [...(widgets.get(name) ?? []), resource]);
  }
  for (const screen of resources.filter((resource) => resource.kind === 'screens')) {
    const reachable = new Set<string>();
    const queue = [screen.file.path];
    const visited = new Set<string>();
    for (let index = 0; index < queue.length; index++) {
      const owner = queue[index]!;
      if (visited.has(owner)) continue;
      visited.add(owner);
      for (const reference of references) {
        if (reference.kind !== 'widgets' || reference.file.path !== owner) continue;
        const name = normName(reference.name.split('/').pop() ?? reference.name);
        // Screen-local widgets shadow shared widget files.
        const local = screen.file.document?.get(reference.name, true);
        if (isMap(local) && local.has('body')) continue;
        for (const widget of widgets.get(name) ?? []) {
          reachable.add(widget.file.path);
          queue.push(widget.file.path);
        }
      }
    }
    result.set(screen.file.path, reachable);
  }
  return result;
}

function apiPair(content: string, name: string) {
  const doc = parseDocument(content);
  if (doc.errors.length || !isMap(doc.contents)) return;
  const api = doc.get('API', true);
  if (!isMap(api) || api.flow) return;
  const pair = (api.items as Pair[]).find((item) => normName(scalar(item.key) ?? '') === name);
  return { doc, api, pair };
}

function reindent(raw: string, from: number, to: number): string | undefined {
  const lines = raw.split('\n');
  if (lines.some((line) => line.trim() && !line.startsWith(' '.repeat(from)))) return;
  return lines.map((line) => (line.trim() ? ' '.repeat(to) + line.slice(from) : line)).join('\n');
}

function includeLeadingComments(content: string, start: number, indent: number): number {
  let result = start;
  while (result > 0) {
    const end = result - 1;
    const previous = content.lastIndexOf('\n', end - 1) + 1;
    const line = content.slice(previous, end).replace(/\r$/, '');
    if (!line.startsWith(' '.repeat(indent) + '#')) break;
    result = previous;
  }
  return result;
}

function hasYamlReferences(node: unknown): boolean {
  if (isAlias(node)) return true;
  if (node && typeof node === 'object' && 'anchor' in node && node.anchor) return true;
  if (isMap(node))
    return (node.items as Pair[]).some(
      (pair) => hasYamlReferences(pair.key) || hasYamlReferences(pair.value)
    );
  if (isSeq(node)) return node.items.some(hasYamlReferences);
  return false;
}

// Check the definition in the destination's scope. Screen inputs and screen-only
// imports are deliberately not assumed to have the same value in a widget.
async function hasPortableBindings(
  definition: unknown,
  widget: ParsedSource,
  files: ParsedSource[]
): Promise<boolean> {
  if (!isMap(definition)) return false;
  const globals = new Set([
    'ensemble',
    'env',
    'response',
    'event',
    'apiSecureStorage',
    'console',
    'device',
    'inputs',
    'api',
    'app',
    'auth',
    'FieldValue',
  ]);
  const inputs = definition.get('inputs', true);
  if (isSeq(inputs))
    for (const item of inputs.items) {
      const name = scalar(item);
      if (name) globals.add(name);
    }
  if (isMap(inputs))
    for (const item of inputs.items as Pair[]) {
      const name = scalar(item.key);
      if (name) globals.add(name);
    }
  const imports = widget.document?.get('Import', true);
  const importItems = isSeq(imports) ? imports.items : imports ? [imports] : [];
  const { Linter } = await import('eslint');
  const linter = new Linter();
  const options = {
    languageOptions: {
      ecmaVersion: 'latest' as const,
      sourceType: 'script' as const,
      parserOptions: { ecmaFeatures: { globalReturn: true } },
    },
    rules: {},
  };
  for (const item of importItems) {
    const name = scalar(item);
    if (!name) return false;
    const basename = path.basename(name.replace(/\.js$/i, '')).toLowerCase();
    const scripts = files.filter(
      (file) =>
        file.kind === 'javascript' && path.basename(file.path, '.js').toLowerCase() === basename
    );
    if (scripts.length !== 1) continue;
    const messages = linter.verify(scripts[0]!.content, {
      ...options,
      languageOptions: {
        ...options.languageOptions,
        parserOptions: { ecmaFeatures: { globalReturn: false } },
      },
    });
    const scope = linter.getSourceCode()?.scopeManager?.globalScope;
    if (!scope || messages.some((message) => message.fatal)) return false;
    for (const variable of scope.variables) if (variable.defs.length) globals.add(variable.name);
  }
  const widgetGlobal = widget.document?.get('Global', true);
  if (isScalar(widgetGlobal) && typeof widgetGlobal.value === 'string') {
    const messages = linter.verify(widgetGlobal.value, {
      ...options,
      languageOptions: {
        ...options.languageOptions,
        parserOptions: { ecmaFeatures: { globalReturn: false } },
      },
    });
    const scope = linter.getSourceCode()?.scopeManager?.globalScope;
    if (!scope || messages.some((message) => message.fatal)) return false;
    for (const variable of scope.variables) if (variable.defs.length) globals.add(variable.name);
  }
  const scripts: string[] = [];
  let unsupported = false;
  function visit(node: unknown, key = '', parent = ''): void {
    if (isMap(node)) {
      for (const pair of node.items as Pair[]) visit(pair.value, scalar(pair.key) ?? '', key);
    } else if (isSeq(node)) {
      for (const item of node.items) visit(item, key, parent);
    } else if (isScalar(node) && typeof node.value === 'string') {
      const value = node.value;
      const expressions = [...value.matchAll(/\$\{([^{}]+)\}/g)];
      if ((value.match(/\$\{/g) ?? []).length !== expressions.length) unsupported = true;
      for (const expression of expressions) scripts.push('void (' + expression[1] + ');');
      if (
        ['onresponse', 'onerror', 'onrequest'].includes(key.toLowerCase()) ||
        (key.toLowerCase() === 'body' && parent.toLowerCase() === 'executecode')
      )
        scripts.push(value);
    }
  }
  visit(definition);
  if (unsupported) return false;
  for (const code of scripts) {
    const messages = linter.verify(code, options);
    const source = linter.getSourceCode();
    if (!source?.scopeManager?.globalScope || messages.some((message) => message.fatal))
      return false;
    // ESLint's scope manager leaves standard built-ins unresolved without a
    // globals configuration. Ask no-undef to resolve the standard environment.
    const diagnostics = linter.verify(code, {
      ...options,
      languageOptions: {
        ...options.languageOptions,
        globals: Object.fromEntries([...globals].map((g) => [g, 'readonly'])),
      },
      rules: { 'no-undef': 'error' },
    });
    if (diagnostics.length) return false;
  }
  return true;
}

export async function moveWidgetOwnedApis(
  files: ParsedSource[],
  resources: AnalyzerResource[],
  references: AnalyzerReference[],
  values: LocatedValue[],
  scriptSources: ScriptSource[],
  widgetFilesByScreen: Map<string, Set<string>>,
  fix: boolean,
  onCandidate: (file: ParsedSource, name: string, widget: ParsedSource, offset: number) => boolean
): Promise<number> {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const screens = resources.filter((resource) => resource.kind === 'screens');
  const widgets = resources.filter((resource) => resource.kind === 'widgets');
  const planned: Array<{ screen: ParsedSource; widget: ParsedSource; name: string }> = [];
  for (const screen of screens) {
    const reachable = widgetFilesByScreen.get(screen.file.path) ?? new Set<string>();
    const api = screen.file.document?.get('API', true);
    if (!isMap(api) || api.flow) continue;
    for (const pair of api.items as Pair[]) {
      const name = normName(scalar(pair.key) ?? '');
      if (!name || !isMap(pair.value)) continue;
      // A call in the screen, another widget, or a script prevents relocation.
      const calls = references.filter((ref) => ref.kind === 'apis' && normName(ref.name) === name);
      if (calls.some((ref) => ref.file.kind === 'javascript')) continue;
      const owners = new Set(
        calls
          .filter((ref) => reachable.has(ref.file.path) || ref.file.path === screen.file.path)
          .map((ref) => ref.file.path)
      );
      if (owners.size !== 1) continue;
      const widgetPath = [...owners][0]!;
      if (!reachable.has(widgetPath) || !widgets.some((widget) => widget.file.path === widgetPath))
        continue;
      const widget = byPath.get(widgetPath)!;
      // A shared widget could resolve a different API on another screen.
      if (
        screens.some(
          (other) => other !== screen && widgetFilesByScreen.get(other.file.path)?.has(widgetPath)
        )
      )
        continue;
      const widgetApi = widget.document?.get('API', true);
      if (
        widgetApi &&
        (!isMap(widgetApi) ||
          widgetApi.flow ||
          (widgetApi.items as Pair[]).some((item) => normName(scalar(item.key) ?? '') === name))
      )
        continue;
      // Dynamic dispatch can conceal another caller.
      const scope = new Set([screen.file.path, ...reachable]);
      const imports = new Set<string>();
      for (const owner of files.filter((file) => scope.has(file.path))) {
        const raw = (owner.value as Record<string, unknown> | undefined)?.Import;
        for (const item of Array.isArray(raw) ? raw : raw ? [raw] : [])
          if (typeof item === 'string')
            imports.add(path.basename(item.replace(/\.js$/i, '')).toLowerCase());
      }
      for (const file of files)
        if (
          file.kind === 'javascript' &&
          imports.has(path.basename(file.path, '.js').toLowerCase())
        )
          scope.add(file.path);
      if (
        values.some(
          (value) =>
            scope.has(value.file.path) &&
            value.key?.toLowerCase() === 'name' &&
            value.path.some((part) => part.toLowerCase() === 'invokeapi') &&
            typeof value.value === 'string' &&
            value.value.includes('${')
        )
      )
        continue;
      const dynamicCall = /\binvokeAPI\s*\(\s*(?!\s*['"])/;
      if (
        scriptSources.some(
          (source) => scope.has(source.file.path) && dynamicCall.test(source.code)
        ) ||
        files.some(
          (file) =>
            file.kind === 'javascript' && scope.has(file.path) && dynamicCall.test(file.content)
        )
      )
        continue;
      // Reading the result from another owner also requires the screen definition.
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const read = new RegExp('(?<![A-Za-z0-9_$])' + escaped + '(?![A-Za-z0-9_$])', 'i');
      if (
        scriptSources.some(
          (source) =>
            scope.has(source.file.path) && source.file.path !== widgetPath && read.test(source.code)
        )
      )
        continue;
      if (!(await hasPortableBindings(pair.value, widget, files))) continue;
      if (
        !isScalar(pair.key) ||
        !pair.key.range ||
        !onCandidate(screen.file, scalar(pair.key)!, widget, pair.key.range[0])
      )
        continue;
      planned.push({ screen: screen.file, widget, name });
    }
  }
  if (!fix) return 0;
  const contents = new Map<ParsedSource, string>();
  let movedCount = 0;
  for (const move of planned) {
    const screenText = contents.get(move.screen) ?? move.screen.content;
    const widgetText = contents.get(move.widget) ?? move.widget.content;
    // Anchors and aliases can refer to nodes outside the moved definition.
    if (/^\.\.\.\s*$/m.test(widgetText)) continue;
    const source = apiPair(screenText, move.name);
    const target = apiPair(widgetText, move.name);
    if (
      !source?.pair ||
      target?.pair ||
      !isMap(source.pair.value) ||
      hasYamlReferences(source.pair.key) ||
      hasYamlReferences(source.pair.value)
    )
      continue;
    const range = yamlPairLineRange(screenText, source.pair);
    const keyRange = isScalar(source.pair.key) ? source.pair.key.range : undefined;
    if (!range || !keyRange) continue;
    const indent = keyRange[0] - range.start;
    const start = includeLeadingComments(screenText, range.start, indent);
    const raw = screenText.slice(start, range.end);
    let insertion: number;
    let targetIndent: number;
    if (target) {
      const last = target.api.items[target.api.items.length - 1] as Pair | undefined;
      const lastRange = last && yamlPairLineRange(widgetText, last);
      if (!lastRange || !isScalar(last?.key) || !last.key.range) continue;
      insertion = lastRange.end;
      targetIndent = last.key.range[0] - lastRange.start;
    } else {
      if (widgetText.match(/^API\s*:/m)) continue;
      insertion = widgetText.length;
      targetIndent = 2;
    }
    const moved = reindent(raw, indent, targetIndent);
    if (!moved) continue;
    const prefix = insertion && widgetText[insertion - 1] !== '\n' ? '\n' : '';
    const addition = prefix + (target ? '' : 'API:\n') + moved + (moved.endsWith('\n') ? '' : '\n');
    let newWidget = widgetText.slice(0, insertion) + addition + widgetText.slice(insertion);
    const sourceRange =
      source.api.items.length === 1
        ? isMap(source.doc.contents) &&
          (source.doc.contents.items as Pair[]).find((p) => scalar(p.key)?.toLowerCase() === 'api')
        : source.pair;
    const removal = sourceRange && yamlPairLineRange(screenText, sourceRange);
    if (!removal) continue;
    const newScreen =
      screenText.slice(0, source.api.items.length === 1 ? removal.start : start) +
      screenText.slice(removal.end);
    const parsedScreen = parseDocument(newScreen);
    const parsedWidget = parseDocument(newWidget);
    const movedPair = apiPair(newWidget, move.name)?.pair;
    if (
      parsedScreen.errors.length ||
      parsedWidget.errors.length ||
      !movedPair ||
      !isMap(movedPair.value) ||
      JSON.stringify(source.pair.value.toJSON()) !== JSON.stringify(movedPair.value?.toJSON())
    )
      continue;
    contents.set(move.screen, newScreen);
    contents.set(move.widget, newWidget);
    movedCount++;
  }
  // Do not overwrite files changed by another fix or process.
  for (const [file] of contents)
    if ((await fs.readFile(file.absolutePath, 'utf8')) !== file.content) return 0;
  for (const [file, content] of contents) await fs.writeFile(file.absolutePath, content, 'utf8');
  return movedCount;
}
