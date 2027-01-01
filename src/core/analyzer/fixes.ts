import fs from 'node:fs/promises';
import path from 'node:path';
import { LineCounter, isMap, isSeq, parseDocument, type Node, type Pair } from 'yaml';
import type { AnalysisFinding, ParsedSource } from './types.js';
import {
  nodeAtPath,
  nodeLocation,
  normName,
  scalar,
  toPlain,
  walkNodes,
  type LocatedValue,
} from './shared.js';

function yamlPairLineRange(source: string, pair: Pair): { start: number; end: number } | undefined {
  const keyRange = pair.key && typeof pair.key === 'object' ? (pair.key as Node).range : undefined;
  if (!keyRange) return undefined;
  const start = source.lastIndexOf('\n', Math.max(0, keyRange[0] - 1)) + 1;
  const valueRange =
    pair.value && typeof pair.value === 'object' ? (pair.value as Node).range : undefined;
  const valueEnd = valueRange?.[1] ?? keyRange[1];
  const valueLineStart = source.lastIndexOf('\n', Math.max(0, valueEnd - 1)) + 1;
  if (/^[\t ]*$/.test(source.slice(valueLineStart, valueEnd))) return { start, end: valueEnd };
  const newline = source.indexOf('\n', valueEnd);
  return { start, end: newline < 0 ? source.length : newline + 1 };
}

export async function removeYamlMapEntries(
  root: string,
  file: ParsedSource,
  parentPath: string[],
  names: Set<string>,
  removeEmptyParent = false
): Promise<{ count: number; removedLines: Array<{ start: number; end: number }> }> {
  const parent = nodeAtPath(file.document?.contents, parentPath);
  if (!isMap(parent) || parent.flow) return { count: 0, removedLines: [] };
  const pairs = parent.items as Pair[];
  const matches = pairs.filter((pair) => {
    const key = scalar(pair.key);
    return key !== undefined && names.has(normName(key));
  });
  if (!matches.length) return { count: 0, removedLines: [] };

  const source = file.content;
  let ranges = matches
    .map((pair) => yamlPairLineRange(source, pair))
    .filter((range): range is { start: number; end: number } => !!range);
  if (ranges.length !== matches.length) return { count: 0, removedLines: [] };
  if (removeEmptyParent && matches.length === pairs.length && parentPath.length > 0) {
    const grandparent = nodeAtPath(file.document?.contents, parentPath.slice(0, -1));
    if (isMap(grandparent) && !grandparent.flow) {
      const parentKey = parentPath[parentPath.length - 1]!.toLowerCase();
      const parentPair = (grandparent.items as Pair[]).find(
        (pair) => scalar(pair.key)?.toLowerCase() === parentKey
      );
      const range = parentPair && yamlPairLineRange(source, parentPair);
      if (!range) return { count: 0, removedLines: [] };
      ranges = [range];
    }
  }

  let content = source;
  for (const range of ranges.sort((a, b) => b.start - a.start))
    content = content.slice(0, range.start) + content.slice(range.end);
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
  return {
    count: matches.length,
    removedLines: ranges.map((range) => ({
      start: source.slice(0, range.start).split('\n').length,
      end: source.slice(0, range.end).split('\n').length,
    })),
  };
}

export async function removeYamlSequenceItems(
  root: string,
  file: ParsedSource,
  sequencePath: string[],
  names: Set<string>
): Promise<number> {
  const sequence = nodeAtPath(file.document?.contents, sequencePath);
  if (!isSeq(sequence) || sequence.flow) return 0;
  const matches = sequence.items.filter((item) => {
    const name = scalar(item);
    return name !== undefined && names.has(normName(name));
  });
  if (!matches.length) return 0;
  const source = file.content;
  const ranges = matches.map((item) => {
    const itemRange = (item as Node).range;
    if (!itemRange) return undefined;
    const start = source.lastIndexOf('\n', Math.max(0, itemRange[0] - 1)) + 1;
    const newline = source.indexOf('\n', itemRange[1]);
    return { start, end: newline < 0 ? source.length : newline + 1 };
  });
  if (ranges.some((range) => !range)) return 0;
  let content = source;
  for (const range of ranges as Array<{ start: number; end: number }>)
    content = content.slice(0, range.start) + content.slice(range.end);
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
  return matches.length;
}

export async function removeUnusedInputs(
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

  const apiUnusedInputs = new Map<string, Set<string>>();
  const removedFindingFingerprints = new Set<string>();
  let removedCount = 0;
  for (const declaration of values) {
    if (
      declaration.key?.toLowerCase() !== 'inputs' ||
      declaration.path[0]?.toLowerCase() !== 'api' ||
      declaration.path.length !== 3
    )
      continue;
    const apiName = normName(declaration.path[1]!);
    const unusedLines = unusedLinesByFile.get(declaration.file.path);
    if (!unusedLines?.size) continue;
    const inputNode = nodeAtPath(declaration.file.document?.contents, declaration.path);
    const unusedNames = new Set<string>();
    if (isMap(inputNode) && !inputNode.flow) {
      for (const pair of inputNode.items as Pair[]) {
        const name = scalar(pair.key);
        if (!name || !pair.key || typeof pair.key !== 'object') continue;
        const location = nodeLocation(declaration.file, pair.key as Node);
        if (!unusedLines.has(location.line)) continue;
        const finding = findingsByLocation.get(`${location.file}:${location.line}`);
        if (finding) removedFindingFingerprints.add(finding);
        unusedNames.add(normName(name));
      }
      if (unusedNames.size) {
        const removal = await removeYamlMapEntries(
          root,
          declaration.file,
          declaration.path,
          unusedNames
        );
        if (removal.count) {
          removedCount += removal.count;
          if (unusedNames.size === inputNode.items.length)
            await removeYamlMapEntries(
              root,
              declaration.file,
              declaration.path.slice(0, -1),
              new Set(['inputs'])
            );
          apiUnusedInputs.set(
            apiName,
            new Set([...(apiUnusedInputs.get(apiName) ?? []), ...unusedNames])
          );
        }
      }
    } else if (isSeq(inputNode) && !inputNode.flow) {
      for (const item of inputNode.items) {
        const name = scalar(item);
        if (!name || !item || typeof item !== 'object') continue;
        const location = nodeLocation(declaration.file, item as Node);
        if (!unusedLines.has(location.line)) continue;
        const finding = findingsByLocation.get(`${location.file}:${location.line}`);
        if (finding) removedFindingFingerprints.add(finding);
        unusedNames.add(normName(name));
      }
      if (unusedNames.size) {
        const count = await removeYamlSequenceItems(
          root,
          declaration.file,
          declaration.path,
          unusedNames
        );
        if (count) {
          removedCount += count;
          if (unusedNames.size === inputNode.items.length)
            await removeYamlMapEntries(
              root,
              declaration.file,
              declaration.path.slice(0, -1),
              new Set(['inputs'])
            );
          apiUnusedInputs.set(
            apiName,
            new Set([...(apiUnusedInputs.get(apiName) ?? []), ...unusedNames])
          );
        }
      }
    }
  }

  if (apiUnusedInputs.size) {
    const callSites = [...values].filter((value) => value.key?.toLowerCase() === 'invokeapi');
    for (const callSite of callSites) {
      const call = callSite.value as Record<string, unknown> | undefined;
      if (!call || typeof call.name !== 'string') continue;
      const unused = apiUnusedInputs.get(normName(call.name));
      if (!unused?.size) continue;
      const callInputsPath = [...callSite.path, 'inputs'];
      const callInputs = nodeAtPath(callSite.file.document?.contents, callInputsPath);
      let count = 0;
      if (isMap(callInputs))
        count = (await removeYamlMapEntries(root, callSite.file, callInputsPath, unused)).count;
      else if (isSeq(callInputs))
        count = await removeYamlSequenceItems(root, callSite.file, callInputsPath, unused);
      removedCount += count;
      if (
        count > 0 &&
        ((isMap(callInputs) && count === callInputs.items.length) ||
          (isSeq(callInputs) && count === callInputs.items.length))
      )
        await removeYamlMapEntries(root, callSite.file, callSite.path, new Set(['inputs']));
    }
    const refreshedFiles = [
      ...new Map(values.map((value) => [value.file.path, value.file])).values(),
    ];
    values.splice(0, values.length);
    for (const file of refreshedFiles)
      if (file.document?.contents)
        walkNodes(file.document.contents, file, (value) => values.push(value));
  }

  const editsByFile = new Map<string, { start: number; end: number }[]>();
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

export async function removeInvalidInputArguments(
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

export async function fixInvalidJavaScriptNotEscapes(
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
