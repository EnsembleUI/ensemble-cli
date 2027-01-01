import { isMap, isSeq, type Pair } from 'yaml';
import type { AnalysisLocation, AnalysisSeverity, ParsedSource } from './types.js';
import { scalar, toPlain, type LocatedValue } from './shared.js';

type InputDeclaration = {
  required: Set<string>;
  types: Map<string, string>;
  known: Set<string>;
  file?: ParsedSource;
  loc?: AnalysisLocation;
};

export function parseInputDeclaration(node: unknown): InputDeclaration {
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

export function parseInputDeclarationFromPlain(value: unknown): InputDeclaration {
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

export function validateInputs(
  actual: unknown,
  declaration: InputDeclaration,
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
  // These widget properties are handled by the runtime for all widgets.
  const runtimeWidgetInputs = new Set(['visible', 'testId', 'id']);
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
    if (!expected.has(input) && !(kind === 'widget' && runtimeWidgetInputs.has(input))) {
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

export function widgetBodyUsesInput(
  values: LocatedValue[],
  file: ParsedSource,
  bodyPath: string[],
  input: string
): boolean {
  const escaped = input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const identifier = new RegExp(`(^|[^\\w$])${escaped}($|[^\\w$])`);
  return values.some((value) => {
    if (value.file !== file || value.path.length < bodyPath.length) return false;
    if (!bodyPath.every((part, index) => value.path[index]?.toLowerCase() === part.toLowerCase()))
      return false;
    if (typeof value.value !== 'string') return false;
    if ([...value.value.matchAll(/\$\{([^{}]+)\}/g)].some((match) => identifier.test(match[1]!)))
      return true;
    return (
      value.key?.toLowerCase() === 'body' &&
      value.path[value.path.length - 2]?.toLowerCase() === 'executecode' &&
      identifier.test(value.value)
    );
  });
}
