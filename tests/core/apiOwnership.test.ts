import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { analyzeProject } from '../../src/core/analyzer/analyze.js';

const roots: string[] = [];
async function write(root: string, name: string, content: string) {
  const file = path.join(root, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}
async function project() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ensemble-api-ownership-'));
  roots.push(root);
  await write(
    root,
    '.ensemble-analyze.json',
    JSON.stringify({
      rules: { 'screen/unused': false, 'widget/unused': false, 'api/unused': false },
    })
  );
  return root;
}
const defaultApi =
  '  fetchData:\n    url: ${env.API_URL}\n    method: GET\n    onResponse: |\n      ensemble.storage.result = response.body;\n';
function screen(widgets: string[], extra = '', api = defaultApi) {
  return (
    'View:\n  body:\n    Column:\n      children:\n' +
    widgets.map((name) => '        - ' + name + ': {}').join('\n') +
    '\n' +
    extra +
    'API:\n' +
    api
  );
}
function widget(api = 'fetchData') {
  return (
    'Widget:\n  body:\n    Button:\n      onTap:\n        invokeAPI:\n          name: ' + api + '\n'
  );
}
async function read(root: string, file: string) {
  return parse(await fs.readFile(path.join(root, file), 'utf8'));
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('API ownership', () => {
  it('preserves comments and moves multiple definitions into the same widget', async () => {
    const root = await project();
    await write(
      root,
      'screens/Home.yaml',
      screen(
        ['Tile'],
        '',
        '  # Fetch data for the tile\n' +
          defaultApi +
          '  # Save data for the tile\n  saveData:\n    url: https://example.test/save\n'
      )
    );
    await write(
      root,
      'widgets/Tile.yaml',
      widget() + '    Button2:\n      onTap:\n        invokeAPI:\n          name: saveData\n'
    );
    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied?.widgetApisMoved).toBe(2);
    const text = await fs.readFile(path.join(root, 'widgets/Tile.yaml'), 'utf8');
    expect(text).toContain('# Fetch data for the tile');
    expect(text).toContain('# Save data for the tile');
    expect(Object.keys(parse(text).API)).toEqual(['fetchData', 'saveData']);
  });

  it('moves definitions using helpers imported by the destination widget', async () => {
    const root = await project();
    await write(root, 'scripts/Helpers.js', 'function formatResult(value) { return value; }\n');
    await write(
      root,
      'screens/Home.yaml',
      screen(['Tile'], '', defaultApi.replace('response.body;', 'formatResult(response.body);'))
    );
    await write(root, 'widgets/Tile.yaml', 'Import:\n  - Helpers\n' + widget());
    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied?.widgetApisMoved).toBe(1);
  });

  it('moves a single widget-owned definition and preserves existing APIs', async () => {
    const root = await project();
    await write(root, 'screens/Home.yaml', screen(['Tile']));
    await write(
      root,
      'widgets/Tile.yaml',
      widget() + 'API:\n  other:\n    url: https://example.test/other\n'
    );
    const report = await analyzeProject({ project: root });
    expect(report.report.findings.some((f) => f.ruleId === 'api/ownership')).toBe(true);
    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied?.widgetApisMoved).toBe(1);
    expect((await read(root, 'screens/Home.yaml')).API).toBeUndefined();
    const api = (await read(root, 'widgets/Tile.yaml')).API;
    expect(api.fetchData.url).toBe('${env.API_URL}');
    expect(api.fetchData.onResponse).toContain('ensemble.storage.result = response.body;');
    expect(api.other).toBeDefined();
    expect(
      (await analyzeProject({ project: root, fix: true })).fixesApplied?.widgetApisMoved
    ).toBeUndefined();
  });

  it.each([
    'screen',
    'two widgets',
    'shared widget',
    'dynamic',
    'screen input',
    'result read',
  ] as const)('keeps the screen definition for %s', async (kind) => {
    const root = await project();
    let extra = '';
    let api: string | undefined;
    const widgets = kind === 'two widgets' ? ['Tile', 'OtherTile'] : ['Tile'];
    if (kind === 'screen') extra = '  onLoad:\n    invokeAPI:\n      name: fetchData\n';
    if (kind === 'dynamic') extra = '  onLoad:\n    invokeAPI:\n      name: ${selectedApi}\n';
    if (kind === 'result read')
      extra = '  onLoad:\n    executeCode:\n      body: |\n        console.log(fetchData.body);\n';
    if (kind === 'screen input') api = '  fetchData:\n    url: ${apiUrl}\n    method: GET\n';
    await write(root, 'screens/Home.yaml', screen(widgets, extra, api));
    await write(root, 'widgets/Tile.yaml', widget());
    if (kind === 'two widgets') await write(root, 'widgets/OtherTile.yaml', widget());
    if (kind === 'shared widget')
      await write(
        root,
        'screens/Second.yaml',
        screen(['Tile'], '', '  other:\n    url: https://example.test\n')
      );
    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied?.widgetApisMoved ?? 0).toBe(0);
    expect((await read(root, 'screens/Home.yaml')).API.fetchData).toBeDefined();
  });
});
