import { isMap, isScalar, isSeq, type Node, type Pair } from 'yaml';
import type { AnalysisLocation, AnalysisSeverity, AnalyzerConfig, ParsedSource } from './types.js';

export type LocatedValue = {
  value: unknown;
  file: ParsedSource;
  loc: AnalysisLocation;
  offset?: number;
  key?: string;
  path: string[];
};

export type AnalyzerResource = {
  kind: string;
  name: string;
  file: ParsedSource;
  loc: AnalysisLocation;
};
export type AnalyzerReference = {
  kind: string;
  name: string;
  file: ParsedSource;
  loc: AnalysisLocation;
  token: string;
};

export function scalar(node: unknown): string | undefined {
  if (!isScalar(node) || typeof node.value !== 'string') return undefined;
  return node.value;
}

export function nodeLocation(
  source: ParsedSource,
  node: Node | null | undefined
): AnalysisLocation {
  if (!node?.range) return { file: source.path, line: 1, column: 1 };
  return pos(source, node.range[0]);
}

export function nodeAtPath(root: unknown, segments: string[]): Node | undefined {
  let current = root;
  for (const segment of segments) {
    if (isMap(current)) {
      const pair = (current.items as Pair[]).find(
        (item) => scalar(item.key)?.toLowerCase() === segment.toLowerCase()
      );
      current = pair?.value;
    } else if (isSeq(current)) current = current.items[Number(segment)];
    else return undefined;
  }
  return current && typeof current === 'object' ? (current as Node) : undefined;
}

export function pos(source: ParsedSource, offset: number): AnalysisLocation {
  const location = source.lineCounter?.linePos(Math.max(0, offset));
  return { file: source.path, line: location?.line ?? 1, column: location?.col ?? 1 };
}

export function offsetAtLine(content: string, targetLine: number, column: number): number {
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

// Map a line in a decoded YAML script back to its original source line.
export function embeddedSourceOffset(
  file: ParsedSource,
  code: string,
  offset: number,
  line: number,
  column: number
): number {
  if (line === 1) return offset + Math.max(0, column - 1);
  const firstLine = pos(file, offset).line;
  const lines = file.content.split('\n');
  const raw = lines[firstLine + line - 2]?.replace(/\r$/, '') ?? '';
  const decoded = code.split(/\r?\n/)[line - 1] ?? '';
  const start = raw.indexOf(decoded);
  if (start < 0) return offsetAtLine(file.content, firstLine + line - 1, column);
  return (
    offsetAtLine(file.content, firstLine + line - 1, 1) -
    (raw.match(/^[ \t]*/)?.[0].length ?? 0) +
    start +
    Math.max(0, column - 1)
  );
}

export function applyRuleConfig(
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

export function ruleThreshold(config: AnalyzerConfig, ruleId: string, fallback: number): number {
  const value = config.rules?.[ruleId];
  return value && typeof value === 'object' && typeof value.threshold === 'number'
    ? value.threshold
    : fallback;
}

export function nodeOffset(node: unknown): number | undefined {
  return node &&
    typeof node === 'object' &&
    'range' in node &&
    Array.isArray((node as { range?: unknown }).range)
    ? ((node as { range: number[] }).range[0] ?? 0)
    : undefined;
}

export function toPlain(node: unknown): unknown {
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

export function normName(name: string): string {
  return name
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\.(yaml|yml|js)$/i, '')
    .toLowerCase();
}

export function walkNodes(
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
      walkNodes(item.value, file, visit, [...pathParts, key], key.toLowerCase());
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
