import fs from 'node:fs/promises';
import path from 'node:path';
import {
  LineCounter,
  isMap,
  isScalar,
  parseDocument,
  stringify,
  type Document,
  type Node,
  type Pair,
} from 'yaml';
import type { ParsedSource } from './types.js';
import { nodeOffset, normName, toPlain } from './shared.js';

type TranslationResource = { kind: string; name: string; file: ParsedSource };
type TranslationReference = { kind: string; name: string };

function scalar(node: unknown): string | undefined {
  if (!isScalar(node) || typeof node.value !== 'string') return undefined;
  return node.value;
}

type TranslationProvider = 'google' | 'bing';
type TranslationFixItem = {
  locale: string;
  key: string;
  sourceLocale: string;
  resource: TranslationResource;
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

type DynamicTranslationReferences = { prefixes: Set<string>; unknown: boolean };

export function dynamicTranslationReferences(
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

export function isTranslationKeyUsed(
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

export function isFrameworkTranslationKey(key: string): boolean {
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

export function flattenTranslations(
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

export async function fixMissingTranslations(
  root: string,
  files: ParsedSource[],
  resources: TranslationResource[],
  references: TranslationReference[],
  allowAutomaticTranslation = true
): Promise<{
  count: number;
  keys: Set<string>;
  items: TranslationFixItem[];
  removedKeys: Set<string>;
  usedBingFallback: boolean;
  translationFailures?: number;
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
  if (!allowAutomaticTranslation)
    return { count: 0, keys: new Set(), items: [], removedKeys, usedBingFallback: false };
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
  const todo: { locale: string; key: string; text: string; resource: TranslationResource }[] = [];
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
  let googleProxyDispatcher: InstanceType<typeof import('undici').ProxyAgent> | undefined;
  let bingProxyAgent: InstanceType<typeof import('https-proxy-agent').HttpsProxyAgent> | undefined;
  if (proxyUrl) {
    try {
      const [{ ProxyAgent }, { HttpsProxyAgent }] = await Promise.all([
        import('undici'),
        import('https-proxy-agent'),
      ]);
      googleProxyDispatcher = new ProxyAgent(proxyUrl);
      bingProxyAgent = new HttpsProxyAgent(proxyUrl);
    } catch {
      // A bad proxy configuration should skip translation, not abort analysis.
    }
  }
  type GoogleTranslate = (
    texts: string[],
    options: {
      from: string;
      to: string;
      forceBatch: true;
      rejectOnPartialFail: true;
    }
  ) => Promise<Array<{ text: string }>>;
  let translate: GoogleTranslate | undefined;
  try {
    const translateModule = await import('google-translate-api-x');
    translate = translateModule.default as unknown as GoogleTranslate;
  } catch {
    // Google Translate is optional at runtime; Bing remains available as fallback.
  }
  const byLocale = new Map<string, typeof todo>();
  for (const item of todo) byLocale.set(item.locale, [...(byLocale.get(item.locale) ?? []), item]);
  let googleAvailable = Boolean(translate);
  let usedBingFallback = false;
  let translationFailures = 0;
  for (const [locale, items] of byLocale) {
    for (let index = 0; index < items.length; index += 50) {
      const chunk = items.slice(index, index + 50);
      if (googleAvailable) {
        try {
          const responses = await translate!(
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
          if (
            responses.length !== chunk.length ||
            responses.some((response) => typeof response?.text !== 'string' || !response.text)
          )
            throw new Error(
              `Google Translate returned an incomplete batch for locale "${locale}".`
            );
          responses.forEach((response, responseIndex) => {
            translated.set(`${locale}:${chunk[responseIndex]!.key}`, {
              text: response.text,
              provider: 'google',
            });
          });
          continue;
        } catch {
          googleAvailable = false;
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
      } catch {
        translationFailures += chunk.length;
      }
    }
  }
  await Promise.allSettled([
    (async () => googleProxyDispatcher?.close())(),
    (async () => bingProxyAgent?.destroy())(),
  ]);
  const written = new Map<TranslationResource, TranslationFixItem[]>();
  const additions = new Map<TranslationResource, TranslationAddition>();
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
    ...(translationFailures ? { translationFailures } : {}),
  };
}
