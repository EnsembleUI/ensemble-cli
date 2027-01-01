import { isMap, isSeq, type Node, type Pair } from 'yaml';
import type { AnalysisLocation, AnalysisSeverity, ParsedSource } from './types.js';
import {
  nodeAtPath,
  nodeLocation,
  normName,
  scalar,
  type LocatedValue,
  type AnalyzerResource,
  type AnalyzerReference,
} from './shared.js';
import {
  dynamicTranslationReferences,
  flattenTranslations,
  isFrameworkTranslationKey,
  isTranslationKeyUsed,
} from './translations.js';
export function collectTranslationKeys(resources: AnalyzerResource[]): Set<string> {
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

export function translationKeyExistsOrHasSuffix(key: string, knownKeys: Set<string>): boolean {
  const normalized = normName(key);
  return (
    knownKeys.has(normalized) ||
    [...knownKeys].some((knownKey) => knownKey.startsWith(`${normalized}_`))
  );
}

export function checkStructure(
  files: ParsedSource[],
  values: LocatedValue[],
  resources: AnalyzerResource[],
  references: AnalyzerReference[],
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
    { key: string; resource: AnalyzerResource; loc: AnalysisLocation }[]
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
          if (
            !isFrameworkTranslationKey(key) &&
            usedTranslationKeys.has(normName(key)) &&
            !keys.has(key)
          ) {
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
