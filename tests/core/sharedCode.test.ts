import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { extractSharedCode } from '../../src/core/analyzer/sharedCode.js';
import { discoverSources, parseSources } from '../../src/core/analyzer/sources.js';
import { analyzeProject } from '../../src/core/analyzer/analyze.js';

const roots: string[] = [];
async function project(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ensemble-shared-response-'));
  roots.push(root);
  await fs.mkdir(path.join(root, 'screens'));
  await fs.mkdir(path.join(root, 'scripts'));
  await fs.writeFile(path.join(root, 'ensemble.config.json'), '{"appHome":["Home","Other"]}');
  await fs.writeFile(
    path.join(root, 'scripts/Helpers.js'),
    'function calculate(value) { return value * 2; }\n'
  );
  return root;
}
const body = [
  'var total = 0;',
  'if (response.body != null) {',
  '  total = calculate(response.body.value);',
  '}',
  'response.body.total = total;',
  'response.body.ready = total > 0;',
  'response.body.label = response.body.ready ? "ready" : "empty";',
  'response.body.count = total + 1;',
].join('\n');
async function screen(root: string, name: string, code: string, extra = '') {
  const source =
    'Import:\n  - Helpers\nView: {}\nAPI:\n  fetchData:\n    url: https://example.com\n    onResponse: |-\n' +
    code
      .split('\n')
      .map((line) => '      ' + line)
      .join('\n') +
    '\n' +
    extra;
  await fs.writeFile(path.join(root, 'screens', name + '.yaml'), source);
}
async function extract(root: string, config = {}) {
  const files = await parseSources(await discoverSources(root), () => {});
  return extractSharedCode(root, files, config);
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('shared API responses', () => {
  it('prefers a related script already imported by every caller', async () => {
    const root = await project();
    const soccer = 'function normalizeSoccerTeams(teams) { return teams; }\n';
    await fs.writeFile(path.join(root, 'scripts/Soccer.js'), soccer);
    for (const name of ['Home', 'Other']) {
      await screen(root, name, body);
      const file = path.join(root, 'screens', name + '.yaml');
      await fs.writeFile(
        file,
        (await fs.readFile(file, 'utf8'))
          .replace('  - Helpers', '  - Helpers\n  - Soccer')
          .replace('  fetchData:', '  getSoccerTeams:')
      );
    }
    expect(await extract(root)).toBe(1);
    const script = await fs.readFile(path.join(root, 'scripts/Soccer.js'), 'utf8');
    expect(script).toContain('function handleGetSoccerTeamsResponse(calculate, response)');
    await expect(fs.access(path.join(root, 'scripts/SharedLogic.js'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const yaml = parse(await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8'));
    expect(yaml.Import).toEqual(['Helpers', 'Soccer']);
    const original = { body: { value: 3 } };
    const modified = { body: { value: 3 } };
    const helpers = 'function calculate(value) { return value * 2; }\n';
    vm.runInNewContext(helpers + body, { response: original });
    vm.runInNewContext(helpers + script + '\n' + yaml.API.getSoccerTeams.onResponse, {
      response: modified,
    });
    expect(modified).toEqual(original);
    expect(await extract(root)).toBe(0);
  });

  it('falls back when a related script is not imported by all callers', async () => {
    const root = await project();
    const soccer = 'function normalizeSoccerTeams(teams) { return teams; }\n';
    await fs.writeFile(path.join(root, 'scripts/Soccer.js'), soccer);
    for (const name of ['Home', 'Other']) {
      await screen(root, name, body);
      const file = path.join(root, 'screens', name + '.yaml');
      let source = (await fs.readFile(file, 'utf8')).replace('  fetchData:', '  getSoccerTeams:');
      if (name === 'Home') source = source.replace('  - Helpers', '  - Helpers\n  - Soccer');
      await fs.writeFile(file, source);
    }
    expect(await extract(root)).toBe(1);
    expect(await fs.readFile(path.join(root, 'scripts/Soccer.js'), 'utf8')).toBe(soccer);
    expect(await fs.readFile(path.join(root, 'scripts/SharedLogic.js'), 'utf8')).toContain(
      'handleGetSoccerTeamsResponse'
    );
  });

  it('does not append to strict scripts or overwrite a user-owned fallback', async () => {
    const root = await project();
    const soccer = '"use strict";\nfunction normalizeSoccerTeams(teams) { return teams; }\n';
    await fs.writeFile(path.join(root, 'scripts/Soccer.js'), soccer);
    await fs.writeFile(path.join(root, 'scripts/SharedLogic.js'), '// user owned\n');
    for (const name of ['Home', 'Other']) {
      await screen(root, name, body);
      const file = path.join(root, 'screens', name + '.yaml');
      await fs.writeFile(
        file,
        (await fs.readFile(file, 'utf8'))
          .replace('  - Helpers', '  - Helpers\n  - Soccer')
          .replace('  fetchData:', '  getSoccerTeams:')
      );
    }
    expect(await extract(root)).toBe(0);
    expect(await fs.readFile(path.join(root, 'scripts/Soccer.js'), 'utf8')).toBe(soccer);
    expect(await fs.readFile(path.join(root, 'scripts/SharedLogic.js'), 'utf8')).toBe(
      '// user owned\n'
    );
  });

  it('extracts equivalent handlers with explicit dependencies and preserves results', async () => {
    const root = await project();
    await screen(root, 'Home', body);
    await screen(root, 'Other', body);
    expect(await extract(root)).toBe(1);
    const script = await fs.readFile(path.join(root, 'scripts/SharedLogic.js'), 'utf8');
    expect(script).toContain('function handleFetchDataResponse(');
    for (const name of ['Home', 'Other']) {
      const yaml = parse(await fs.readFile(path.join(root, 'screens', name + '.yaml'), 'utf8'));
      expect(yaml.Import).toContain('SharedLogic');
      const call = yaml.API.fetchData.onResponse as string;
      expect(call).toContain('handleFetchDataResponse(');
      const original = { body: { value: 3 } };
      const modified = { body: { value: 3 } };
      const helpers = 'function calculate(value) { return value * 2; }\n';
      vm.runInNewContext(helpers + body, { response: original });
      vm.runInNewContext(helpers + script + '\n' + call, { response: modified });
      expect(modified).toEqual(original);
    }
    expect(await extract(root)).toBe(0);
  });

  it('uses a file context suffix when different handlers share an API name', async () => {
    const root = await project();
    await screen(root, 'Home', body);
    await screen(root, 'Other', body);
    const otherBody = body.replace('"ready"', '"available"');
    await screen(root, 'First', otherBody);
    await screen(root, 'Second', otherBody);
    expect(await extract(root)).toBe(2);
    const script = await fs.readFile(path.join(root, 'scripts/SharedLogic.js'), 'utf8');
    expect(script).toContain('function handleFetchDataResponse(');
    expect(script).toContain('function handleFetchDataResponseFor');
    expect(await extract(root)).toBe(0);
  });

  it('uses the runtime ensemble global without passing it to extracted handlers', async () => {
    const root = await project();
    const code = body + '\nensemble.storage.ready = response.body.ready;';
    await screen(root, 'Home', code);
    await screen(root, 'Other', code);
    expect(await extract(root)).toBe(1);
    const script = await fs.readFile(path.join(root, 'scripts/SharedLogic.js'), 'utf8');
    expect(script).toContain('function handleFetchDataResponse(calculate, response)');
    const yaml = parse(await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8'));
    expect(yaml.API.fetchData.onResponse).toContain('handleFetchDataResponse(calculate, response)');
    const ensemble = { storage: { ready: false } };
    vm.runInNewContext(
      'function calculate(value) { return value * 2; }\n' +
        script +
        '\n' +
        yaml.API.fetchData.onResponse,
      { ensemble, response: { body: { value: 3 } } }
    );
    expect(ensemble.storage.ready).toBe(true);
  });

  it('removes ensemble parameters from existing generated handlers and callers', async () => {
    const root = await project();
    await fs.writeFile(
      path.join(root, '.ensemble-analyze.json'),
      JSON.stringify({
        rules: { 'screen/unused': false },
      })
    );
    await fs.writeFile(
      path.join(root, 'scripts/SharedLogic.js'),
      '// Shared logic generated by ensemble analyze.\n\nfunction handleFetchDataResponse(ensemble, response) { ensemble.storage.value = response; }\n'
    );
    await screen(root, 'Home', 'handleFetchDataResponse(ensemble, response);');
    const file = path.join(root, 'screens/Home.yaml');
    await fs.writeFile(
      file,
      (await fs.readFile(file, 'utf8'))
        .replace('  - Helpers', '  - Helpers\n  - SharedLogic')
        .replace('View: {}', 'View:\n  onLoad:\n    invokeAPI:\n      name: fetchData')
    );
    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied?.sharedGlobalParametersRemoved).toBe(1);
    expect(await fs.readFile(path.join(root, 'scripts/SharedLogic.js'), 'utf8')).toContain(
      'function handleFetchDataResponse(response)'
    );
    expect(await fs.readFile(file, 'utf8')).toContain('handleFetchDataResponse(response);');
  });

  it('renames previously generated handlers and all callers during fix', async () => {
    const root = await project();
    await fs.writeFile(
      path.join(root, '.ensemble-analyze.json'),
      JSON.stringify({ rules: { 'screen/unused': false } })
    );
    const oldName = 'ensembleSharedResponse_3eeb4767660ced42';
    await fs.writeFile(
      path.join(root, 'scripts/SharedLogic.js'),
      '// Shared logic generated by ensemble analyze.\n\nfunction ' +
        oldName +
        '(response) {\n  response.ok = true;\n}\n'
    );
    await screen(root, 'Home', oldName + '(response);');
    await screen(root, 'Other', oldName + '(response);');
    for (const name of ['Home', 'Other']) {
      const file = path.join(root, 'screens', name + '.yaml');
      const content = await fs.readFile(file, 'utf8');
      await fs.writeFile(
        file,
        content
          .replace('  - Helpers', '  - Helpers\n  - SharedLogic')
          .replace('View: {}', 'View:\n  onLoad:\n    invokeAPI:\n      name: fetchData')
      );
    }
    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied?.sharedFunctionsRenamed).toBe(1);
    for (const file of ['scripts/SharedLogic.js', 'screens/Home.yaml', 'screens/Other.yaml']) {
      const content = await fs.readFile(path.join(root, file), 'utf8');
      expect(content).toContain('handleFetchDataResponse(');
      expect(content).not.toContain(oldName);
    }
    expect(
      (await analyzeProject({ project: root, fix: true })).fixesApplied?.sharedFunctionsRenamed
    ).toBeUndefined();
  });

  it('skips unknown dependencies, dynamic scope, differing comments and escaped locals', async () => {
    const root = await project();
    for (const [a, b, extra] of [
      [body.replace('calculate(', 'unknown('), body.replace('calculate(', 'unknown('), ''],
      [
        body.replace('calculate(', 'this.calculate('),
        body.replace('calculate(', 'this.calculate('),
        '',
      ],
      ['// first\n' + body, '// second\n' + body, ''],
      [body, body, '    onError: |-\n      console.log(total);\n'],
    ]) {
      await screen(root, 'Home', a!, extra);
      await screen(root, 'Other', b!, extra);
      expect(await extract(root)).toBe(0);
    }
  });

  it('respects disabled rules and existing script files', async () => {
    const root = await project();
    await screen(root, 'Home', body);
    await screen(root, 'Other', body);
    expect(await extract(root, { rules: { 'javascript/duplicate': false } })).toBe(0);
    await fs.writeFile(path.join(root, 'scripts/SharedLogic.js'), '// existing user code\n');
    expect(await extract(root)).toBe(0);
    expect(await fs.readFile(path.join(root, 'scripts/SharedLogic.js'), 'utf8')).toBe(
      '// existing user code\n'
    );
  });

  it('runs through fix mode and is idempotent', async () => {
    const root = await project();
    await screen(root, 'Home', body);
    await screen(root, 'Other', body);
    const readOnly = await analyzeProject({ project: root });
    expect(readOnly.fixesApplied).toBeUndefined();
    await expect(fs.access(path.join(root, 'scripts/SharedLogic.js'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied?.sharedFunctionsExtracted).toBe(1);
    const again = await analyzeProject({ project: root, fix: true });
    expect(again.fixesApplied?.sharedFunctionsExtracted).toBeUndefined();
  });
});
