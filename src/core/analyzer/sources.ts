import fs from 'node:fs/promises';
import path from 'node:path';
import { LineCounter, parseDocument } from 'yaml';
import { isIgnoredAssetFileName } from '../assetIgnore.js';
import { pos, toPlain } from './shared.js';
import type { AnalysisLocation, AnalysisSeverity, ParsedSource, SourceFile } from './types.js';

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

export async function discoverSources(root: string): Promise<SourceFile[]> {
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

export async function discoverAssets(root: string): Promise<string[]> {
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

export async function parseSources(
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

export function nameFromPath(file: ParsedSource): { kind: string; name: string } | undefined {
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

export function canonicalAssetName(name: string): string {
  return path
    .basename(name.split(/[?#]/, 1)[0] ?? name)
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

export function configuredAppHomes(config: unknown): string[] {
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
