import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { isMap, isSeq, type Node, type Pair } from 'yaml';
import { fixMissingTranslations } from './translations.js';
import { buildWidgetFilesByScreen, moveWidgetOwnedApis } from './apiOwnership.js';
import {
  extractSharedCode,
  removeRedundantGlobalParameters,
  renameLegacySharedFunctions,
} from './sharedCode.js';
import {
  applyRuleConfig,
  nodeAtPath,
  nodeLocation,
  normName,
  pos,
  ruleThreshold,
  scalar,
  toPlain,
  walkNodes,
  type LocatedValue,
  type AnalyzerResource as Resource,
  type AnalyzerReference as Ref,
} from './shared.js';
import {
  checkDuplication,
  checkJavaScript,
  checkSecrets,
  findUnusedJavaScriptFunctions,
} from './javascript.js';
import {
  checkStructure,
  collectTranslationKeys,
  translationKeyExistsOrHasSuffix,
} from './structure.js';
import {
  parseInputDeclaration,
  parseInputDeclarationFromPlain,
  validateInputs,
  widgetBodyUsesInput,
} from './inputs.js';
import {
  canonicalAssetName,
  configuredAppHomes,
  discoverAssets,
  discoverSources,
  nameFromPath,
  parseSources,
} from './sources.js';
import {
  fixInvalidJavaScriptNotEscapes,
  fixSimpleJavaScriptDeclarations,
  removeUnusedJavaScriptFunctions,
  removeYamlMapEntries,
  removeInvalidInputArguments,
  removeUnusedInputs,
} from './fixes.js';
import type {
  AnalysisFinding,
  AnalysisLocation,
  AnalysisReport,
  AnalysisSeverity,
  AnalyzerConfig,
  AnalyzeOptions,
  AnalyzeResult,
  ParsedSource,
} from './types.js';

const STATIC_REFERENCE_KEYS = new Map<string, string>([
  ['screen', 'screens'],
  ['startscreen', 'screens'],
  ['navigate', 'screens'],
  ['navigation', 'screens'],
  ['navigatemodalscreen', 'screens'],
  ['widget', 'widgets'],
  ['loadingwidget', 'widgets'],
  ['titlewidget', 'widgets'],
  // Carousel uses these properties to name custom local or shared indicator widgets.
  ['indicatorwidget', 'widgets'],
  ['selectedindicatorwidget', 'widgets'],
  ['action', 'actions'],
  ['script', 'scripts'],
  ['translation', 'translations'],
  ['asset', 'assets'],
  ['image', 'assets'],
  ['source', 'assets'],
]);

// Image sources may contain SVG markup directly instead of an asset path.
function isInlineSvg(value: string): boolean {
  return /^\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE\s+svg\b[^>]*>\s*)?<svg(?=[\s/>])/i.test(
    value
  );
}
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
type LocalDefinition = {
  kind: 'widget' | 'action';
  name: string;
  displayName: string;
  file: ParsedSource;
  parentPath: string[];
  loc: AnalysisLocation;
};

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

function mapValue(node: unknown, key: string): unknown {
  if (!isMap(node)) return undefined;
  const pair = (node.items as Pair[]).find(
    (item) => scalar(item.key)?.toLowerCase() === key.toLowerCase()
  );
  return pair?.value;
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

function stableFingerprint(ruleId: string, file: string, context: string): string {
  return crypto
    .createHash('sha256')
    .update(`${ruleId}\0${file.toLowerCase()}\0${context}`)
    .digest('hex');
}

async function analyzeProjectPass(
  options: AnalyzeOptions,
  attemptTranslations = true,
  processSharedCode = true,
  processApiOwnership = true
): Promise<AnalyzeResult> {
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
  if (options.fix && processSharedCode) {
    const renamed = applyRuleConfig('javascript/duplicate', 'info', config)
      ? await renameLegacySharedFunctions(root, files)
      : 0;
    if (renamed) {
      const result = await analyzeProjectPass(options, attemptTranslations, true);
      return {
        ...result,
        fixesApplied: { count: 0, ...result.fixesApplied, sharedFunctionsRenamed: renamed },
      };
    }
    const removedParameters = applyRuleConfig('javascript/duplicate', 'info', config)
      ? await removeRedundantGlobalParameters(root, files)
      : 0;
    if (removedParameters) {
      const result = await analyzeProjectPass(options, attemptTranslations, true);
      return {
        ...result,
        fixesApplied: {
          count: 0,
          ...result.fixesApplied,
          sharedGlobalParametersRemoved: removedParameters,
        },
      };
    }
    const extracted = await extractSharedCode(root, files, config);
    if (extracted) {
      const result = await analyzeProjectPass(options, attemptTranslations, false);
      return {
        ...result,
        fixesApplied: { count: 0, ...result.fixesApplied, sharedFunctionsExtracted: extracted },
      };
    }
  }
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
    const actionCallPattern = /\b(?:ensemble\s*\.\s*)?executeAction\s*\(\s*(['"])([^'"]+)\1/g;
    while ((match = actionCallPattern.exec(file.content))) {
      references.push({
        kind: 'actions',
        name: match[2]!.trim(),
        file,
        loc: pos(file, match.index + match[0].lastIndexOf(match[2]!)),
        token: 'executeAction-code',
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
  const localDefinitions: LocalDefinition[] = [];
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
    // Locale entries are text data and do not contain executable widget or action tags.
    if (resourceName?.kind === 'translations') continue;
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
            localDefinitions.push({
              kind: 'action',
              name: normalized,
              displayName: actionName,
              file,
              parentPath: ['Action'],
              loc: nodeLocation(file, entry.key as Node),
            });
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
          localDefinitions.push({
            kind: 'widget',
            name: normalizedWidgetName,
            displayName: widgetName,
            file,
            parentPath: [],
            loc: nodeLocation(file, entry.key as Node),
          });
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
      // "action" is also a data field in analytics and API payloads. Only
      // interpret a scalar as an action reference in a conditional action.
      const conditionalAction =
        key === 'action' &&
        located.path[located.path.length - 3]?.toLowerCase() === 'conditions' &&
        located.path.some((part) => part.toLowerCase() === 'executeconditionalaction');
      if (
        key &&
        STATIC_REFERENCE_KEYS.has(key) &&
        (key !== 'action' || conditionalAction) &&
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
        ['showdialog', 'showbottomsheet', 'showbottommodal', 'showmodal', 'showtoast'].includes(
          bodyParent ?? ''
        ) &&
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

  // Screen names can be passed through app helpers (for example, stored until
  // re-authentication and later supplied to navigateScreen). Treat exact
  // literals naming declared screens as indirect navigation edges. Ignore a
  // screen's own source so self references do not make it a root.
  const screenNames = new Map<string, Resource>();
  for (const screen of resources)
    if (screen.kind === 'screens') screenNames.set(normName(screen.name.split('/').pop()!), screen);
  for (const source of scriptSources) {
    const stringLiteral = /(['"])([^'"\r\n]+)\1/g;
    let literal: RegExpExecArray | null;
    while ((literal = stringLiteral.exec(source.code))) {
      const target = screenNames.get(normName(literal[2]!.trim()));
      if (!target || target.file.path === source.file.path) continue;
      references.push({
        kind: 'screens',
        name: target.name.split('/').pop()!,
        file: source.file,
        loc: pos(source.file, source.offset + literal.index + 1),
        token: 'screen-name-literal',
      });
    }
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

  // JavaScript dialog descriptors can contain widget tags in an object.
  // Preserve their local or shared definitions just as for YAML widget tags.
  for (const source of scriptSources) {
    if (source.context === 'binding') continue;
    const widgetDescriptor = /\bwidget\s*:\s*\{\s*["']?([A-Za-z_$][\w$]*)["']?\s*:/g;
    let match: RegExpExecArray | null;
    while ((match = widgetDescriptor.exec(source.code))) {
      const name = match[1]!;
      if (
        !localWidgetsByFile.get(source.file.path)?.has(normName(name)) &&
        !widgetInputs.has(normName(name)) &&
        !resources.some(
          (resource) => resource.kind === 'widgets' && normName(resource.name) === normName(name)
        )
      )
        continue;
      references.push({
        kind: 'widgets',
        name,
        file: source.file,
        loc: pos(source.file, source.offset + match.index),
        token: 'javascript-widget-descriptor',
      });
    }
  }

  // Custom widget tags are resource references in Ensemble definitions.
  for (const located of values) {
    if (!located.key) continue;
    if (located.key.toLowerCase() === 'children' && typeof located.value === 'string') {
      const childName = normName(located.value);
      const isLocalChild = localWidgetsByFile.get(located.file.path)?.has(childName) ?? false;
      const isGlobalChild = resources.some(
        (resource) =>
          resource.kind === 'widgets' &&
          normName(resource.name.split('/').pop() ?? resource.name) === childName
      );
      if (isLocalChild || isGlobalChild)
        references.push({
          kind: 'widgets',
          name: located.value,
          file: located.file,
          loc: located.loc,
          token: 'widget-child-scalar',
        });
      continue;
    }
    const widgetKey = normName(located.key);
    const isLocalWidget = localWidgetsByFile.get(located.file.path)?.has(widgetKey) ?? false;
    const localDeclaration = localWidgetInputs.get(`${located.file.path}:${widgetKey}`);
    // A root-level local widget declaration is a definition, not a widget call.
    if (isLocalWidget && located.path.length === 1) continue;
    const declaration = isLocalWidget ? localDeclaration : widgetInputs.get(widgetKey);
    if (isLocalWidget) {
      references.push({
        kind: 'widgets',
        name: located.key,
        file: located.file,
        loc: located.loc,
        token: 'local-widget-tag',
      });
    } else if (
      declaration ||
      resources.some(
        (resource) =>
          resource.kind === 'widgets' &&
          normName(resource.name.split('/').pop() ?? resource.name) === widgetKey
      )
    ) {
      references.push({
        kind: 'widgets',
        name: located.key,
        file: located.file,
        loc: located.loc,
        token: 'widget-tag',
      });
    }
    // A component can be declared as a null-valued tag (for example,
    // `widget: { ModemInfo: }`) when it has no inputs. It is still a use.
    if (!declaration || !located.value || typeof located.value !== 'object') continue;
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

  const resourceByName = new Map<string, Resource[]>();
  for (const resource of resources) {
    const key = `${resource.kind}:${normName(resource.name.split('/').pop() ?? resource.name)}`;
    const bucket = resourceByName.get(key) ?? [];
    bucket.push(resource);
    resourceByName.set(key, bucket);
  }
  const used = new Set<string>();
  // Root screens can be opened by the host application without an in-app route.
  const manifest = files.find((file) => file.path === '.manifest.json')?.value as
    Record<string, unknown> | undefined;
  if (Array.isArray(manifest?.screens))
    for (const entry of manifest.screens)
      if (
        entry &&
        typeof entry === 'object' &&
        entry.isRoot === true &&
        typeof entry.name === 'string'
      ) {
        const screen = resourceByName.get(`screens:${normName(entry.name)}`)?.[0];
        if (screen) used.add(`screens:${normName(screen.name)}`);
      }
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
      if (isInlineSvg(ref.name)) continue;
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
      const severity: AnalysisSeverity =
        ref.kind === 'screens' || ref.kind === 'apis' ? 'error' : 'warning';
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

  const widgetFilesByScreen = buildWidgetFilesByScreen(resources, references);
  if (processApiOwnership && applyRuleConfig('api/ownership', 'info', config)) {
    const moved = await moveWidgetOwnedApis(
      files,
      resources,
      references,
      values,
      scriptSources,
      widgetFilesByScreen,
      !!options.fix,
      (file, name, widget, offset) => {
        const location = pos(file, offset);
        if (
          suppressionsFor(file).some(
            (rule) =>
              (rule.rule === '*' || rule.rule === 'api/ownership') &&
              (rule.file || rule.line === location.line)
          )
        )
          return false;
        add(
          'api/ownership',
          'info',
          `API "${name}" is used only by widget "${widget.path}" and can be moved there.`,
          location,
          `api-ownership:${file.path}:${name}`
        );
        return true;
      }
    );
    if (moved) {
      const result = await analyzeProjectPass(options, attemptTranslations, false, false);
      return {
        ...result,
        fixesApplied: { count: 0, ...result.fixesApplied, widgetApisMoved: moved },
      };
    }
  }

  let unusedWidgetsRemoved = 0;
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
  }

  const removeDeletedSources = (deleted: Set<string>): void => {
    for (let index = resources.length - 1; index >= 0; index--)
      if (deleted.has(resources[index]!.file.path)) resources.splice(index, 1);
    for (let index = files.length - 1; index >= 0; index--)
      if (deleted.has(files[index]!.path)) files.splice(index, 1);
    for (let index = values.length - 1; index >= 0; index--)
      if (deleted.has(values[index]!.file.path)) values.splice(index, 1);
    for (let index = references.length - 1; index >= 0; index--)
      if (deleted.has(references[index]!.file.path)) references.splice(index, 1);
    for (let index = scriptSources.length - 1; index >= 0; index--)
      if (deleted.has(scriptSources[index]!.file.path)) scriptSources.splice(index, 1);
    for (const file of deleted) widgetIdsByFile.delete(file);
  };
  removeDeletedSources(deletedScreenFiles);

  const dynamicActionDispatchFiles = new Set<string>();
  for (const source of scriptSources)
    if (/\b(?:ensemble\s*\.\s*)?executeAction\s*\(\s*(?!['"])/.test(source.code))
      dynamicActionDispatchFiles.add(source.file.path);
  for (const value of values)
    if (
      value.key?.toLowerCase() === 'name' &&
      value.path.some((part) => part.toLowerCase() === 'executeaction') &&
      typeof value.value === 'string' &&
      /\$\{/.test(value.value)
    )
      dynamicActionDispatchFiles.add(value.file.path);

  const deletedLocalRanges = new Map<string, Array<{ start: number; end: number }>>();
  const localUnusedByParent = new Map<
    string,
    { file: ParsedSource; parentPath: string[]; names: Set<string>; kind: 'widget' | 'action' }
  >();
  for (const definition of localDefinitions) {
    if (deletedScreenFiles.has(definition.file.path)) continue;
    const usedLocally = references.some(
      (reference) =>
        reference.kind === (definition.kind === 'widget' ? 'widgets' : 'actions') &&
        reference.file.path === definition.file.path &&
        normName(reference.name) === definition.name
    );
    const dynamicUse =
      definition.kind === 'action' && dynamicActionDispatchFiles.has(definition.file.path);
    if (usedLocally || dynamicUse) continue;
    const ruleId = `${definition.kind}/local-unused`;
    add(
      ruleId,
      'info',
      `Local ${definition.kind} "${definition.displayName}" has no statically detected references in this screen.`,
      definition.loc,
      `local-${definition.kind}:${definition.file.path}:${definition.name}`
    );
    if (options.fix && applyRuleConfig(ruleId, 'info', config)) {
      const groupKey = `${definition.file.path}:${definition.parentPath.join('/')}`;
      const group = localUnusedByParent.get(groupKey) ?? {
        file: definition.file,
        parentPath: definition.parentPath,
        names: new Set<string>(),
        kind: definition.kind,
      };
      group.names.add(definition.name);
      localUnusedByParent.set(groupKey, group);
    }
  }

  let localWidgetsRemoved = 0;
  let localActionsRemoved = 0;
  if (localUnusedByParent.size) {
    for (const group of localUnusedByParent.values()) {
      const removed = await removeYamlMapEntries(
        root,
        group.file,
        group.parentPath,
        group.names,
        group.kind === 'action'
      );
      if (group.kind === 'widget') localWidgetsRemoved += removed.count;
      else localActionsRemoved += removed.count;
      if (removed.count) {
        deletedLocalRanges.set(group.file.path, [
          ...(deletedLocalRanges.get(group.file.path) ?? []),
          ...removed.removedLines,
        ]);
        for (let index = references.length - 1; index >= 0; index--) {
          const reference = references[index]!;
          if (
            reference.file.path === group.file.path &&
            removed.removedLines.some(
              (range) => reference.loc.line >= range.start && reference.loc.line <= range.end
            )
          )
            references.splice(index, 1);
        }
      }
    }
    values.splice(0, values.length);
    for (const file of files)
      if (file.document?.contents)
        walkNodes(file.document.contents, file, (value) => values.push(value));
  }

  const initiallyUsedScreens = new Set([...used].filter((key) => key.startsWith('screens:')));
  const rebuildUsedResources = (): void => {
    used.clear();
    for (const screen of initiallyUsedScreens) used.add(screen);
    for (const configuredHome of configuredAppHomes(projectConfig)) {
      const home = resources.find(
        (resource) =>
          resource.kind === 'screens' && normName(resource.name) === normName(configuredHome)
      );
      if (home) used.add(`screens:${normName(home.name)}`);
    }
    for (const ref of references) {
      if (ref.kind === 'translation-key' || ref.kind === 'assets' || ref.kind === 'apis') continue;
      if (ref.kind === 'widgets' && localWidgetsByFile.get(ref.file.path)?.has(normName(ref.name)))
        continue;
      if (ref.kind === 'actions' && localActionsByFile.get(ref.file.path)?.has(normName(ref.name)))
        continue;
      const candidate = normName(ref.name);
      const basename = candidate.split('/').pop() ?? candidate;
      const target = resources.find(
        (resource) =>
          resource.kind === ref.kind &&
          [
            normName(resource.name),
            normName(resource.name.split('/').pop() ?? resource.name),
          ].includes(candidate) &&
          [
            normName(resource.name),
            normName(resource.name.split('/').pop() ?? resource.name),
          ].includes(basename)
      );
      if (target) used.add(`${target.kind}:${normName(target.name)}`);
    }
    for (const value of values)
      if (value.key?.toLowerCase() === 'import') {
        const imported = Array.isArray(value.value) ? value.value : [value.value];
        for (const name of imported)
          if (typeof name === 'string') {
            const target = resources.find(
              (resource) =>
                resource.kind === 'scripts' && normName(resource.name) === normName(name)
            );
            if (target) used.add(`scripts:${normName(target.name)}`);
          }
      }
  };
  rebuildUsedResources();

  if (options.fix && applyRuleConfig('widget/unused', 'info', config)) {
    let removedWidgetThisPass = true;
    while (removedWidgetThisPass) {
      removedWidgetThisPass = false;
      const unusedWidgets = resources.filter(
        (resource) =>
          resource.kind === 'widgets' && !used.has(`${resource.kind}:${normName(resource.name)}`)
      );
      for (const widget of unusedWidgets) {
        await fs.unlink(widget.file.absolutePath);
        deletedWidgetFiles.add(widget.file.path);
        unusedWidgetsRemoved++;
        removedWidgetThisPass = true;
      }
      if (removedWidgetThisPass) {
        removeDeletedSources(deletedWidgetFiles);
        rebuildUsedResources();
      }
    }
  }

  const removedApiFindings = new Set<string>();
  const deletedApiRanges = new Map<string, Array<{ start: number; end: number }>>();
  const unusedApiDefinitions: typeof apiDefinitionList = [];
  // Widgets can execute against a screen's API context. A widget may be
  // supplied dynamically or by a host, so an incomplete render graph is not
  // sufficient evidence that a same-named screen API is safe to delete.
  const widgetPaths = new Set(
    resources
      .filter((resource) => resource.kind === 'widgets')
      .map((resource) => resource.file.path)
  );
  const widgetApiNames = new Set(
    references
      .filter((reference) => reference.kind === 'apis' && widgetPaths.has(reference.file.path))
      .map((reference) => normName(reference.name))
  );
  for (const declaration of apiDefinitionList) {
    if (deletedScreenFiles.has(declaration.file.path)) continue;
    if (widgetApiNames.has(declaration.name)) continue;
    const reachableWidgets = widgetFilesByScreen.get(declaration.file.path) ?? new Set<string>();
    const importedScripts = new Set<string>();
    const owners = new Set([declaration.file.path, ...reachableWidgets]);
    for (const owner of files) {
      if (!owners.has(owner.path)) continue;
      const rawImports = (owner.value as Record<string, unknown> | undefined)?.Import;
      for (const item of Array.isArray(rawImports) ? rawImports : rawImports ? [rawImports] : [])
        if (typeof item === 'string')
          importedScripts.add(
            item.replace(/\\/g, '/').replace(/\.js$/i, '').split('/').pop()!.toLowerCase()
          );
    }
    const invoked = references.some(
      (reference) =>
        reference.kind === 'apis' &&
        normName(reference.name) === declaration.name &&
        (reference.file.path === declaration.file.path ||
          reachableWidgets.has(reference.file.path) ||
          (reference.file.kind === 'javascript' &&
            importedScripts.has(
              path.basename(reference.file.path).replace(/\.js$/i, '').toLowerCase()
            )))
    );
    const dynamicInvocation =
      values.some(
        (value) =>
          value.file.path === declaration.file.path &&
          value.key?.toLowerCase() === 'name' &&
          value.path.some((part) => part.toLowerCase() === 'invokeapi') &&
          typeof value.value === 'string' &&
          /\$\{/.test(value.value)
      ) ||
      files.some(
        (file) =>
          file.kind === 'javascript' &&
          importedScripts.has(path.basename(file.path).replace(/\.js$/i, '').toLowerCase()) &&
          /\binvokeAPI\s*\(\s*(?![\s'"])/.test(file.content)
      ) ||
      scriptSources.some(
        (source) =>
          (owners.has(source.file.path) ||
            (source.file.kind === 'javascript' &&
              importedScripts.has(
                path.basename(source.file.path).replace(/\.js$/i, '').toLowerCase()
              ))) &&
          /\binvokeAPI\s*\(\s*(?![\s'"])/.test(source.code)
      );
    if (invoked || dynamicInvocation) continue;
    add(
      'api/unused',
      'info',
      `API "${declaration.displayName}" has no statically detected invocation in this definition or its imported scripts.`,
      declaration.loc,
      `api:${declaration.file.path}:${declaration.name}`
    );
    if (options.fix && applyRuleConfig('api/unused', 'info', config)) {
      unusedApiDefinitions.push(declaration);
    }
  }
  let unusedApisRemoved = 0;
  if (unusedApiDefinitions.length) {
    const grouped = new Map<string, { file: ParsedSource; names: Set<string> }>();
    for (const definition of unusedApiDefinitions) {
      const group = grouped.get(definition.file.path) ?? {
        file: definition.file,
        names: new Set<string>(),
      };
      group.names.add(definition.name);
      grouped.set(definition.file.path, group);
    }
    for (const group of grouped.values()) {
      const removed = await removeYamlMapEntries(root, group.file, ['API'], group.names, true);
      unusedApisRemoved += removed.count;
      if (removed.count) {
        deletedApiRanges.set(group.file.path, removed.removedLines);
        for (const definition of unusedApiDefinitions)
          if (
            definition.file.path === group.file.path &&
            group.names.has(definition.name) &&
            removed.removedLines.some(
              (range) => definition.loc.line >= range.start && definition.loc.line <= range.end
            )
          ) {
            const finding = findings.find(
              (item) =>
                item.ruleId === 'api/unused' &&
                item.file === definition.file.path &&
                item.line === definition.loc.line
            );
            if (finding) removedApiFindings.add(finding.fingerprint);
          }
        for (let index = references.length - 1; index >= 0; index--) {
          const reference = references[index]!;
          if (
            reference.file.path === group.file.path &&
            removed.removedLines.some(
              (range) => reference.loc.line >= range.start && reference.loc.line <= range.end
            )
          )
            references.splice(index, 1);
        }
      }
    }
    values.splice(0, values.length);
    for (const file of files)
      if (file.document?.contents)
        walkNodes(file.document.contents, file, (value) => values.push(value));
  }

  const hasDynamicAssetReferences = (): boolean => {
    if (
      values.some(
        (value) =>
          ['asset', 'image', 'source'].includes(value.key?.toLowerCase() ?? '') &&
          typeof value.value === 'string' &&
          /\$\{|\$[A-Za-z_$][\w$]*|\benv\s*\[/.test(value.value)
      )
    )
      return true;
    return scriptSources.some((source) => /\b(?:env|assets)\s*\[/.test(source.code));
  };
  const dynamicAssets = hasDynamicAssetReferences();
  const referencedAssets = new Set(
    references
      .filter((reference) => reference.kind === 'assets')
      .map((ref) => canonicalAssetName(ref.name))
  );
  let unusedAssetsRemoved = 0;
  const deletedAssetFindingPaths = new Set<string>();
  for (const asset of assets) {
    if (dynamicAssets || referencedAssets.has(canonicalAssetName(asset))) continue;
    const assetFindingPath = `assets/${asset}`;
    add(
      'asset/unused',
      'info',
      `Asset "${asset}" has no statically detected references.`,
      { file: assetFindingPath, line: 1, column: 1 },
      `asset:${normName(asset)}`
    );
    if (options.fix && applyRuleConfig('asset/unused', 'info', config)) {
      await fs.unlink(path.resolve(root, assetFindingPath));
      unusedAssetsRemoved++;
      deletedAssetFindingPaths.add(assetFindingPath);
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
    if (resource.kind !== 'translations' && bytes > threshold)
      add(
        'definition/size',
        'warning',
        `Definition is ${bytes} bytes (configured threshold: ${threshold}).`,
        resource.loc,
        `${resource.kind}:${normName(resource.name)}:size`
      );
  }

  checkStructure(files, values, resources, references, add);
  for (const declaration of values) {
    if (
      declaration.key?.toLowerCase() !== 'inputs' ||
      declaration.path[0]?.toLowerCase() !== 'api' ||
      declaration.path.length !== 3
    )
      continue;
    const apiName = declaration.path[1]!;
    const inputNode = nodeAtPath(declaration.file.document?.contents, declaration.path);
    const inputNames = isSeq(inputNode)
      ? inputNode.items
          .map((item) => ({ name: scalar(item), node: item }))
          .filter((item): item is { name: string; node: Node } => !!item.name)
      : isMap(inputNode)
        ? (inputNode.items as Pair[])
            .map((pair) => ({ name: scalar(pair.key), node: pair.key }))
            .filter((item): item is { name: string; node: Node } => !!item.name)
        : [];
    for (const input of inputNames) {
      const escaped = input.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const identifier = new RegExp(`(^|[^\\w$])${escaped}($|[^\\w$])`);
      const isUsed = values.some((value) => {
        if (
          value.file !== declaration.file ||
          value.path[0]?.toLowerCase() !== 'api' ||
          value.path[1]?.toLowerCase() !== apiName.toLowerCase() ||
          value.path.some((part) => part.toLowerCase() === 'inputs') ||
          typeof value.value !== 'string'
        )
          return false;
        // Inputs can be referenced anywhere inside a binding expression, such
        // as `${retry === true || retryFromStorage}`. API inputs are also
        // runtime locals in callback scripts such as onResponse and onError.
        const expressionUsesInput = [...value.value.matchAll(/\$\{([^{}]+)\}/g)].some((match) =>
          identifier.test(match[1]!)
        );
        if (expressionUsesInput) return true;
        return (
          (value.key?.toLowerCase().startsWith('on') ||
            (value.key?.toLowerCase() === 'body' &&
              value.path[value.path.length - 2]?.toLowerCase() === 'executecode')) &&
          identifier.test(value.value)
        );
      });
      if (!isUsed)
        add(
          'input/unused',
          'info',
          `Declared API input "${input.name}" is not statically referenced.`,
          nodeLocation(declaration.file, input.node),
          `api-input:${declaration.file.path}:${normName(apiName)}:${input.name}`
        );
    }
  }
  const sourceSnapshots = new Map(files.map((file) => [file.path, file.content]));
  const unusedJavaScriptFunctions = applyRuleConfig('javascript/unused-function', 'info', config)
    ? await findUnusedJavaScriptFunctions(files)
    : [];
  for (const candidate of unusedJavaScriptFunctions)
    add(
      'javascript/unused-function',
      'info',
      `Top-level function "${candidate.name}" has no statically detected references.`,
      candidate.location,
      `unused-function:${candidate.file.path}:${candidate.name}`
    );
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
  const simpleJavaScriptFix = options.fix
    ? await fixSimpleJavaScriptDeclarations(root, files, scriptSources, sourceSnapshots, config)
    : { count: 0 };
  const unusedJavaScriptFunctionsRemoved = options.fix
    ? await removeUnusedJavaScriptFunctions(
        root,
        unusedJavaScriptFunctions.filter(
          (candidate) =>
            !suppressionsFor(candidate.file).some(
              (rule) =>
                (rule.rule === '*' || rule.rule === 'javascript/unused-function') &&
                (rule.file || rule.line === candidate.location.line)
            )
        )
      )
    : 0;
  let fixesApplied: AnalyzeResult['fixesApplied'];
  let fixedTranslationKeys = new Set<string>();
  let removedTranslationKeys = new Set<string>();
  if (options.fix) {
    const fixed = await fixMissingTranslations(
      root,
      files,
      resources,
      references,
      attemptTranslations
    );
    fixedTranslationKeys = fixed.keys;
    removedTranslationKeys = fixed.removedKeys;
    if (
      fixed.count ||
      fixed.removedKeys.size ||
      fixed.translationFailures ||
      invalidJavaScriptEscapeFix.count ||
      unusedWidgetsRemoved ||
      unusedScreensRemoved ||
      unusedApisRemoved ||
      localWidgetsRemoved ||
      localActionsRemoved ||
      unusedAssetsRemoved ||
      unusedInputFix.count ||
      invalidInputFix.count ||
      unusedJavaScriptFunctionsRemoved ||
      simpleJavaScriptFix.count
    ) {
      fixesApplied = {
        count: fixed.count,
        ...(simpleJavaScriptFix.count ? { simpleJavaScriptFixes: simpleJavaScriptFix.count } : {}),
        ...(unusedJavaScriptFunctionsRemoved ? { unusedJavaScriptFunctionsRemoved } : {}),
        ...(unusedInputFix.count ? { unusedInputsRemoved: unusedInputFix.count } : {}),
        ...(invalidInputFix.count ? { invalidInputsRemoved: invalidInputFix.count } : {}),
        ...(invalidJavaScriptEscapeFix.count
          ? { invalidJavaScriptEscapesRemoved: invalidJavaScriptEscapeFix.count }
          : {}),
        ...(unusedWidgetsRemoved ? { unusedWidgetsRemoved } : {}),
        ...(unusedScreensRemoved ? { unusedScreensRemoved } : {}),
        ...(unusedApisRemoved ? { unusedApisRemoved } : {}),
        ...(localWidgetsRemoved ? { localWidgetsRemoved } : {}),
        ...(localActionsRemoved ? { localActionsRemoved } : {}),
        ...(unusedAssetsRemoved ? { unusedAssetsRemoved } : {}),
        ...(fixed.removedKeys.size ? { unusedTranslationKeysRemoved: fixed.removedKeys.size } : {}),
        ...(fixed.usedBingFallback ? { usedBingFallback: true } : {}),
        ...(fixed.translationFailures ? { translationFailures: fixed.translationFailures } : {}),
      };
    }
  }

  const suppressions = new Map(files.map((file) => [file.path, suppressionsFor(file)]));
  const filtered = findings.filter((finding) => {
    if (deletedWidgetFiles.has(finding.file)) return false;
    if (deletedScreenFiles.has(finding.file)) return false;
    if (deletedAssetFindingPaths.has(finding.file)) return false;
    if (removedApiFindings.has(finding.fingerprint)) return false;
    if (
      deletedApiRanges
        .get(finding.file)
        ?.some((range) => finding.line >= range.start && finding.line <= range.end)
    )
      return false;
    if (
      deletedLocalRanges
        .get(finding.file)
        ?.some((range) => finding.line >= range.start && finding.line <= range.end)
    )
      return false;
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

export async function analyzeProject(options: AnalyzeOptions): Promise<AnalyzeResult> {
  let result = await analyzeProjectPass(options);
  if (!options.fix) return result;

  const total: NonNullable<AnalyzeResult['fixesApplied']> = { count: 0 };
  const addFixes = (fixes: AnalyzeResult['fixesApplied']) => {
    if (!fixes) return;
    for (const [key, value] of Object.entries(fixes)) {
      if (key === 'usedBingFallback') {
        if (value) total.usedBingFallback = true;
      } else if (typeof value === 'number') {
        const fields = total as Record<string, number | boolean | undefined>;
        fields[key] = ((fields[key] as number | undefined) ?? 0) + value;
      }
    }
  };
  const changedFiles = (fixes: AnalyzeResult['fixesApplied']): boolean =>
    !!fixes &&
    Object.entries(fixes).some(
      ([key, value]) => key !== 'translationFailures' && typeof value === 'number' && value > 0
    );

  addFixes(result.fixesApplied);
  // Deleting an unreachable screen/widget can reveal more dead definitions.
  // Reanalyze until a pass makes no file changes, but only call translation
  // providers on the first pass.
  for (let pass = 0; pass < 128 && changedFiles(result.fixesApplied); pass++) {
    result = await analyzeProjectPass(options, false);
    addFixes(result.fixesApplied);
  }

  const hasFixes = Object.entries(total).some(([key, value]) =>
    key === 'usedBingFallback' ? value === true : typeof value === 'number' && value > 0
  );
  return {
    ...result,
    ...(hasFixes ? { fixesApplied: total } : {}),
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
