import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { analyzeProject } from '../../src/core/analyzer/analyze.js';

const translateMock = vi.hoisted(() => vi.fn());
const bingTranslateMock = vi.hoisted(() => vi.fn());
vi.mock('google-translate-api-x', () => ({ default: translateMock }));
vi.mock('bing-translate-api', () => ({ translate: bingTranslateMock }));

const roots: string[] = [];

async function makeProject(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ensemble-analyze-'));
  roots.push(root);
  await fs.writeFile(path.join(root, 'ensemble.config.json'), '{"appHome":"Home"}\n', 'utf8');
  return root;
}

async function write(root: string, relativePath: string, content: string): Promise<void> {
  const filePath = path.join(root, relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
}

afterEach(async () => {
  translateMock.mockReset();
  bingTranslateMock.mockReset();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('analyzeProject', () => {
  it('assigns actionable default severities to missing APIs, undefined names and large definitions', async () => {
    const root = await makeProject();
    await write(
      root,
      '.ensemble-analyze.json',
      JSON.stringify({ thresholds: { oversizedDefinitionBytes: 10 } })
    );
    await write(root, 'screens/Home.yaml', 'View:\n  body: {}\n');
    await write(
      root,
      'scripts/Example.js',
      "ensemble.invokeAPI('missingApi', {});\nunknownName();\n"
    );
    const { report } = await analyzeProject({ project: root });
    expect(report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: 'reference/missing',
          severity: 'error',
          message: expect.stringContaining('missingApi'),
        }),
        expect.objectContaining({
          ruleId: 'javascript/undefined',
          severity: 'error',
          message: expect.stringContaining('unknownName'),
        }),
        expect.objectContaining({ ruleId: 'definition/size', severity: 'warning' }),
      ])
    );
  });

  it('removes invalid widget arguments but keeps arguments consumed by the widget body', async () => {
    const root = await makeProject();
    await write(
      root,
      'widgets/Header.yaml',
      `Widget:
  inputs: [title]
  body:
    Column:
      children:
        - Text:
            text: ${'${'}title}
        - Text:
            text: ${'${'}apiUrl}
`
    );
    await write(
      root,
      'widgets/Label.yaml',
      `Widget:
  inputs: [label]
  body:
    Text:
      text: ${'${'}label}
`
    );
    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Column:
      children:
        - Header:
            inputs:
              title: Status
              apiUrl: ${'${'}apiUrl}
              showBack: true
              previousPageName: ${'${'}PAGE_NAME}
        - Label:
            inputs:
              customProperty: unused
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied?.invalidInputsRemoved).toBe(3);
    expect(result.report.findings.some((finding) => finding.ruleId === 'input/invalid')).toBe(
      false
    );
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');
    expect(screen).toContain('apiUrl: ${apiUrl}');
    expect(screen).toContain('title: Status');
    expect(screen).not.toContain('showBack');
    expect(screen).not.toContain('previousPageName');
    expect(screen).not.toContain('customProperty');
    expect(screen).not.toContain('inputs:\n              customProperty');
  });

  it('recognizes runtime-suffixed translation stems and preserves their locale keys', async () => {
    const root = await makeProject();
    await write(
      root,
      'translations/en.yaml',
      `troubleshoot:
  scan_result_device_time_limit_title_mobile: Give your mobile more time
  scan_result_device_time_limit_title_device: Give your device more time
`
    );
    await write(
      root,
      'scripts/TroubleshootChecks.js',
      `var titleBase = 'r@troubleshoot.scan_result_device_time_limit_title';\nvar title = titleBase + '_mobile';\n`
    );

    const result = await analyzeProject({ project: root, fix: true });
    expect(
      result.report.findings.some(
        (finding) =>
          finding.ruleId === 'reference/missing' &&
          finding.message.includes('scan_result_device_time_limit_title')
      )
    ).toBe(false);
    const locale = await fs.readFile(path.join(root, 'translations/en.yaml'), 'utf8');
    expect(locale).toContain('scan_result_device_time_limit_title_mobile');
    expect(locale).toContain('scan_result_device_time_limit_title_device');
  });

  it('deletes unused widgets before cleaning keys referenced only by that widget', async () => {
    const root = await makeProject();
    await write(
      root,
      'widgets/LegacyWidget.yaml',
      `Widget:
  inputs: [title, unused]
  body:
    Text:
      text: r@labels.missing
      semantics:
        label: ${'${'}title}
`
    );
    await write(root, 'translations/en.yaml', 'labels:\n  known: Name\n');

    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied).toEqual({
      count: 0,
      unusedTranslationKeysRemoved: 1,
      unusedWidgetsRemoved: 1,
    });
    await expect(fs.access(path.join(root, 'widgets/LegacyWidget.yaml'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(
      result.report.findings.some((finding) => finding.file === 'widgets/LegacyWidget.yaml')
    ).toBe(false);
    expect(result.fixPlan).toBeUndefined();
  });

  it('deletes unreachable screen chains while preserving app homes and suppressed screens', async () => {
    const root = await makeProject();
    await write(root, 'screens/Home.yaml', 'View: {}\n');
    await write(root, 'screens/UsedScreen.yaml', 'View: {}\n');
    await write(root, 'screens/UnusedScreen.yaml', 'View: {}\n');
    await write(
      root,
      'screens/PreservedScreen.yaml',
      '# ensemble-analyze-disable-file screen/unused -- External entry point\nView: {}\n'
    );
    await write(
      root,
      'screens/Launcher.yaml',
      `View:
  body:
    Button:
      onTap:
        navigateScreen:
          name: UsedScreen
`
    );

    const result = await analyzeProject({ project: root, fix: true });

    expect(result.fixesApplied).toEqual({ count: 0, unusedScreensRemoved: 3 });
    await expect(fs.access(path.join(root, 'screens/Home.yaml'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(root, 'screens/UsedScreen.yaml'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fs.access(path.join(root, 'screens/PreservedScreen.yaml'))
    ).resolves.toBeUndefined();
    await expect(fs.access(path.join(root, 'screens/UnusedScreen.yaml'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.access(path.join(root, 'screens/Launcher.yaml'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(result.report.findings.some((finding) => finding.ruleId === 'screen/unused')).toBe(
      false
    );
  });

  it('cascades screen cleanup through destinations used only by deleted screens', async () => {
    const root = await makeProject();
    await write(root, 'ensemble.config.json', '{"appHome":"Home"}\n');
    await write(root, 'screens/Home.yaml', 'View: {}\n');
    await write(
      root,
      'screens/OrphanA.yaml',
      `View:
  body:
    Button:
      onTap:
        navigateScreen:
          name: OrphanB
`
    );
    await write(root, 'screens/OrphanB.yaml', 'View: {}\n');

    const result = await analyzeProject({ project: root, fix: true });

    expect(result.fixesApplied?.unusedScreensRemoved).toBe(2);
    await expect(fs.access(path.join(root, 'screens/Home.yaml'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(root, 'screens/OrphanA.yaml'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.access(path.join(root, 'screens/OrphanB.yaml'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('removes uninvoked API definitions without changing invoked APIs', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `API:
  fetchStatus:
    url: https://example.test/status
  orphanRequest:
    url: https://example.test/orphan
View:
  onLoad:
    invokeAPI:
      name: fetchStatus
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(result.fixesApplied?.unusedApisRemoved).toBe(1);
    expect(screen).toContain('fetchStatus:');
    expect(screen).not.toContain('orphanRequest:');
    expect(result.report.findings.some((finding) => finding.ruleId === 'api/unused')).toBe(false);
  });

  it('removes unused local widgets and actions while preserving definitions used by the screen', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `UnusedTile:
  body:
    Text:
      text: unused
UsedTile:
  body:
    Text:
      text: used
Action:
  UnusedAction:
    body: |
      console.log('unused');
  UsedAction:
    body: |
      console.log('used');
View:
  body:
    Column:
      children:
        - UsedTile: {}
        - Button:
            onTap:
              executeAction:
                name: UsedAction
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(result.fixesApplied?.localWidgetsRemoved).toBe(1);
    expect(result.fixesApplied?.localActionsRemoved).toBe(1);
    expect(screen).not.toContain('UnusedTile:');
    expect(screen).not.toContain('UnusedAction:');
    expect(screen).toContain('UsedTile:');
    expect(screen).toContain('UsedAction:');
    expect(result.report.findings.some((finding) => finding.ruleId.endsWith('/local-unused'))).toBe(
      false
    );
  });

  it('preserves local Carousel indicator widgets referenced by indicator properties', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `SelectedIndicator:
  body:
    Text:
      text: selected
UnselectedIndicator:
  body:
    Text:
      text: unselected
View:
  body:
    Carousel:
      styles:
        indicatorType: custom
        indicatorWidget: UnselectedIndicator
        selectedIndicatorWidget: SelectedIndicator
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(result.fixesApplied?.localWidgetsRemoved ?? 0).toBe(0);
    expect(screen).toContain('SelectedIndicator:');
    expect(screen).toContain('UnselectedIndicator:');
    expect(result.report.findings.some((finding) => finding.ruleId === 'widget/local-unused')).toBe(
      false
    );
  });

  it('moves a screen API invoked only by a nested widget without deleting it', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `API:
  createNewPrediction:
    url: https://example.test/prediction
View:
  body:
    Column:
      children:
        - PredictionTile: {}
`
    );
    await write(
      root,
      'widgets/PredictionTile.yaml',
      `Widget:
  body:
    Column:
      children:
        - PredictionButton: {}
`
    );
    await write(
      root,
      'widgets/PredictionButton.yaml',
      `Widget:
  body:
    Button:
      onTap:
        invokeAPI:
          name: createNewPrediction
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(result.fixesApplied?.unusedApisRemoved ?? 0).toBe(0);
    expect(result.fixesApplied?.widgetApisMoved).toBe(1);
    expect(screen).not.toContain('createNewPrediction:');
    expect(await fs.readFile(path.join(root, 'widgets/PredictionButton.yaml'), 'utf8')).toContain(
      'createNewPrediction:'
    );
    expect(
      result.report.findings.some(
        (finding) =>
          finding.ruleId === 'api/unused' && finding.message.includes('createNewPrediction')
      )
    ).toBe(false);
  });

  it('preserves screen APIs referenced by widgets even when the render graph is incomplete', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `API:
  postMatchPrediction:
    url: https://example.test/prediction
View:
  body:
    Button:
      onTap:
        navigateScreen:
          name: Other
`
    );
    await write(
      root,
      'screens/Other.yaml',
      `View:
  body:
    Column:
      children:
        - PredictionButton: {}
`
    );
    await write(
      root,
      'widgets/PredictionButton.yaml',
      `Widget:
  body:
    Button:
      onTap:
        invokeAPI:
          name: postMatchPrediction
`
    );
    const result = await analyzeProject({ project: root, fix: true });
    expect(await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8')).toContain(
      'postMatchPrediction:'
    );
    expect(
      result.report.findings.some(
        (finding) =>
          finding.ruleId === 'api/unused' && finding.message.includes('postMatchPrediction')
      )
    ).toBe(false);
  });

  it('counts null-valued widget tags as local widget uses and preserves their screen routes', async () => {
    const root = await makeProject();
    await write(root, 'screens/Destination.yaml', 'View: {}\n');
    await write(
      root,
      'screens/Home.yaml',
      `UsedTile:
  body:
    Button:
      onTap:
        navigateScreen:
          name: Destination
UnusedTile:
  body:
    Text:
      text: unused
View:
  body:
    Column:
      children:
        - LoadingContainer:
            widget:
              UsedTile:
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(screen).toContain('UsedTile:');
    expect(screen).not.toContain('UnusedTile:');
    await expect(fs.access(path.join(root, 'screens/Destination.yaml'))).resolves.toBeUndefined();
    expect(
      result.report.findings.some(
        (finding) => finding.ruleId === 'screen/unused' && finding.file.endsWith('Destination.yaml')
      )
    ).toBe(false);
  });

  it('preserves a local widget selected by a Conditional widget branch', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `LatestActivity:
  body:
    Column:
      children:
        - Text:
            text: latest activity
UnusedActivity:
  body:
    Text:
      text: unused
View:
  body:
    Conditional:
      conditions:
        - if: ${'${'}player != null}
          widget:
            LatestActivity:
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(screen).toContain('LatestActivity:');
    expect(screen).not.toContain('UnusedActivity:');
    expect(
      result.report.findings.some(
        (finding) =>
          finding.ruleId === 'widget/local-unused' && finding.message.includes('LatestActivity')
      )
    ).toBe(false);
  });

  it('counts scalar widget names in children lists as widget references', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `UsedTile:
  body:
    Text:
      text: used
View:
  body:
    Column:
      children:
        - UsedTile
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(result.fixesApplied?.localWidgetsRemoved).toBeUndefined();
    expect(screen).toContain('UsedTile:');
    expect(screen).toContain('- UsedTile');
  });

  it('preserves local widgets referenced as scalar children in nested screen layouts', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `PreviousButton:
  body:
    Image:
      source: previous.svg
NextButton:
  body:
    Image:
      source: next.svg
View:
  body:
    Carousel:
      item-template:
        template:
          Row:
            children:
              - Column:
                  children:
                    - PreviousButton
              - Column:
                  children:
                    - NextButton
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(result.fixesApplied?.localWidgetsRemoved ?? 0).toBe(0);
    expect(screen).toContain('PreviousButton:');
    expect(screen).toContain('NextButton:');
    expect(result.report.findings.some((finding) => finding.ruleId === 'widget/local-unused')).toBe(
      false
    );
  });

  it('removes unused API inputs from definitions and invokeAPI call sites', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `API:
  fetchStatus:
    inputs:
      unusedParameter: string
    url: https://example.test/status
View:
  onLoad:
    invokeAPI:
      name: fetchStatus
      inputs:
        unusedParameter: unused
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(result.fixesApplied?.unusedInputsRemoved).toBe(2);
    expect(screen).not.toContain('unusedParameter');
    expect(screen).not.toMatch(/\n\s+inputs:\s*\n/);
    expect(result.report.findings.some((finding) => finding.ruleId === 'input/unused')).toBe(false);
  });

  it('keeps API inputs referenced as identifiers in executeCode bodies', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `API:
  login:
    inputs:
      - apiUrl
      - isRetry
      - skipDeviceCredentialsSetup
    url: ${'${'}apiUrl}
    onError:
      executeConditionalAction:
        conditions:
          - if: ${'${'}isRetry === true || skipDeviceCredentialsSetup === true}
            action:
              executeCode:
                body: |
                  console.log("retry=" + isRetry + ", skip=" + skipDeviceCredentialsSetup);
View:
  onLoad:
    invokeAPI:
      name: login
      inputs:
        apiUrl: https://example.test/login
        isRetry: true
        skipDeviceCredentialsSetup: true
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(result.report.findings.some((finding) => finding.ruleId === 'input/unused')).toBe(false);
    expect(screen).toContain('isRetry');
    expect(screen).toContain('skipDeviceCredentialsSetup');
  });

  it('keeps API inputs referenced as identifiers in response callbacks', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `API:
  startPing:
    inputs: [hostname, order]
    url: https://example.test/ping
    onResponse: |
      response.body.hostname = hostname;
      response.body.order = order;
View:
  onLoad:
    invokeAPI:
      name: startPing
      inputs:
        hostname: example.test
        order: 1
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(result.report.findings.some((finding) => finding.ruleId === 'input/unused')).toBe(false);
    expect(screen).toContain('inputs: [hostname, order]');
    expect(screen).toContain('order: 1');
  });

  it('keeps API inputs used in response loops and forwarded to another API', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `API:
  getTeams:
    inputs:
      - teamIdToQuery
    url: https://example.test/teams
    onResponse: |-
      var selectedTeams = response.body.teams || [];
      for (var i = 0; i < selectedTeams.length; i++) {
        if (selectedTeams[i].id === teamIdToQuery) {
          ensemble.invokeAPI("getTeamMatches", {
            "teamId": teamIdToQuery
          });
          break;
        }
      }
View:
  onLoad:
    invokeAPI:
      name: getTeams
      inputs:
        teamIdToQuery: 42
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(result.report.findings.some((finding) => finding.ruleId === 'input/unused')).toBe(false);
    expect(screen).toContain('- teamIdToQuery');
    expect(screen).toContain('"teamId": teamIdToQuery');
    expect(screen).toContain('teamIdToQuery: 42');
  });

  it('removes unused assets while preserving referenced assets', async () => {
    const root = await makeProject();
    await write(root, 'assets/used.png', 'used');
    await write(root, 'assets/dead.svg', '<svg/>');
    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Image:
      source: used
`
    );

    const result = await analyzeProject({ project: root, fix: true });

    expect(result.fixesApplied?.unusedAssetsRemoved).toBe(1);
    await expect(fs.access(path.join(root, 'assets/used.png'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(root, 'assets/dead.svg'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('preserves assets when the app uses a dynamic asset expression', async () => {
    const root = await makeProject();
    await write(root, 'assets/hero.png', 'hero');
    await write(root, 'assets/footer.svg', '<svg/>');
    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Image:
      source: ${'${'}assetName}
`
    );

    const result = await analyzeProject({ project: root, fix: true });

    expect(result.fixesApplied?.unusedAssetsRemoved).toBeUndefined();
    await expect(fs.access(path.join(root, 'assets/hero.png'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(root, 'assets/footer.svg'))).resolves.toBeUndefined();
    expect(result.report.findings.some((finding) => finding.ruleId === 'asset/unused')).toBe(false);
  });

  it('cascades unused screen cleanup to its widgets, assets, and translations', async () => {
    const root = await makeProject();
    await write(root, '.manifest.json', JSON.stringify({ languages: ['en', 'nl'] }));
    await write(root, 'screens/Home.yaml', 'View: {}\n');
    await write(
      root,
      'screens/Orphan.yaml',
      `View:
  body:
    Column:
      children:
        - OrphanTile: {}
        - Image:
            source: orphan_art
        - Text:
            text: r@orphan.message
`
    );
    await write(
      root,
      'widgets/OrphanTile.yaml',
      'Widget:\n  body:\n    Text:\n      text: r@widget.only\n'
    );
    await write(root, 'assets/orphan-art.png', 'orphan');
    await write(
      root,
      'translations/en.yaml',
      'orphan:\n  message: Orphan\nwidget:\n  only: Widget\n'
    );
    await write(
      root,
      'translations/nl.yaml',
      'orphan:\n  message: Wees\nwidget:\n  only: Widget\n'
    );

    const result = await analyzeProject({ project: root, fix: true });

    expect(result.fixesApplied?.unusedScreensRemoved).toBe(1);
    expect(result.fixesApplied?.unusedWidgetsRemoved).toBe(1);
    expect(result.fixesApplied?.unusedAssetsRemoved).toBe(1);
    await expect(fs.access(path.join(root, 'screens/Orphan.yaml'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.access(path.join(root, 'widgets/OrphanTile.yaml'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.access(path.join(root, 'assets/orphan-art.png'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect((await fs.readFile(path.join(root, 'translations/en.yaml'), 'utf8')).trim()).toBe('');
    expect((await fs.readFile(path.join(root, 'translations/nl.yaml'), 'utf8')).trim()).toBe('');
  });

  it('preserves app homes configured per environment when deleting unused screens', async () => {
    const root = await makeProject();
    await write(
      root,
      'ensemble.config.json',
      JSON.stringify({
        default: 'dev',
        apps: {
          dev: { appHome: 'DevHome' },
          prod: { appHome: 'ProdHome' },
        },
      })
    );
    await write(root, 'screens/DevHome.yaml', 'View: {}\n');
    await write(root, 'screens/ProdHome.yaml', 'View: {}\n');
    await write(root, 'screens/Unused.yaml', 'View: {}\n');

    const result = await analyzeProject({ project: root, fix: true });

    expect(result.fixesApplied?.unusedScreensRemoved).toBe(1);
    await expect(fs.access(path.join(root, 'screens/DevHome.yaml'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(root, 'screens/ProdHome.yaml'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(root, 'screens/Unused.yaml'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('accepts inline SVG image sources while reporting missing asset files', async () => {
    const root = await makeProject();
    await write(root, 'screens/Home.yaml', 'View: {}\n');
    await write(
      root,
      'widgets/Arrow.yaml',
      `Widget:
  body:
    Column:
      children:
        - Image:
            source: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>'
        - Image:
            source: |
              <?xml version="1.0"?>
              <svg viewBox="0 0 10 10"><path d="M0 0"/></svg>
        - Image:
            source: assets/missing.svg
`
    );
    const { report } = await analyzeProject({ project: root });
    const missing = report.findings.filter((finding) => finding.ruleId === 'reference/missing');
    expect(missing).toHaveLength(1);
    expect(missing[0]?.message).toContain('assets/missing.svg');
  });

  it('resolves assets referenced through environment aliases and inline SVG registries', async () => {
    const root = await makeProject();
    await write(root, 'assets/play-tv.svg', '<svg/>\n');
    await write(root, 'assets/loading-dark.json', '{}\n');
    await write(root, 'assets/home-app-icon.png', 'icon');
    await write(root, 'assets/unused.svg', '<svg/>\n');
    await write(
      root,
      'config/appConfig.json',
      JSON.stringify({ appIcon: 'home_app_icon.png?token=test' })
    );
    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Column:
      children:
        - Image:
            source: play_tv
        - Image:
            source: network_on
`
    );
    await write(
      root,
      'scripts/Assets.js',
      `var animation = env.loading_dark_json;\nvar icons = { 'network_on': '<svg width="1"/>' };\n`
    );

    const result = await analyzeProject({ project: root });
    const missingAssets = result.report.findings.filter(
      (finding) => finding.ruleId === 'reference/missing' && finding.message.includes('asset')
    );
    const unusedAssets = result.report.findings
      .filter((finding) => finding.ruleId === 'asset/unused')
      .map((finding) => finding.message);

    expect(missingAssets).toHaveLength(0);
    expect(unusedAssets.some((message) => message.includes('play-tv.svg'))).toBe(false);
    expect(unusedAssets.some((message) => message.includes('loading-dark.json'))).toBe(false);
    expect(unusedAssets.some((message) => message.includes('home-app-icon.png'))).toBe(false);
    expect(unusedAssets.some((message) => message.includes('unused.svg'))).toBe(true);
  });

  it('treats analytics action values as data and still checks action references', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `View:
  onLoad:
    executeActionGroup:
      actions:
        - logEvent:
            name: favorites_updated
            parameters:
              action: added
        - logEvent:
            parameters:
              action: removed
        - executeAction:
            name: missingAction
`
    );
    const { report } = await analyzeProject({ project: root });
    const missing = report.findings.filter((finding) => finding.ruleId === 'reference/missing');
    expect(
      missing.some(
        (finding) => finding.message.includes('"added"') || finding.message.includes('"removed"')
      )
    ).toBe(false);
    expect(missing.some((finding) => finding.message.includes('"missingAction"'))).toBe(true);
  });

  it('does not interpret action or source values inside inputs as resource references', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Button:
      onTap:
        executeAction:
          name: reportFailure
          inputs:
            action: delete
            source: createWifiScanRoom
`
    );

    const result = await analyzeProject({ project: root });
    const falseReferences = result.report.findings.filter(
      (finding) =>
        finding.ruleId === 'reference/missing' &&
        (finding.message.includes('"delete"') || finding.message.includes('"createWifiScanRoom"'))
    );

    expect(falseReferences).toHaveLength(0);
  });

  it('uses mutable screen globals and imports when linting JavaScript', async () => {
    const root = await makeProject();
    await write(root, 'scripts/Helper.js', 'function helper() { return true; }\n');
    await write(root, 'scripts/Consumer.js', 'function consume() { return helper(); }\n');
    await write(
      root,
      'screens/Home.yaml',
      `Import: [Helper, Consumer]
Global: |
  var pageState = 0;
View:
  body:
    Button:
      onTap:
        executeCode:
          body: |
            pageState += 1;
`
    );

    const result = await analyzeProject({ project: root });

    expect(
      result.report.findings.some(
        (finding) =>
          finding.ruleId === 'javascript/undefined' && finding.message.includes("'helper'")
      )
    ).toBe(false);
    expect(
      result.report.findings.some(
        (finding) =>
          finding.ruleId === 'javascript/lint' &&
          finding.message.includes("'pageState' should not be modified")
      )
    ).toBe(false);
  });

  it('counts API calls made by JavaScript imported into the declaring definition', async () => {
    const root = await makeProject();
    await write(
      root,
      'scripts/ApiCaller.js',
      `function refresh() { ensemble.invokeAPI('loadProfile'); }\n`
    );
    await write(
      root,
      'screens/Home.yaml',
      `Import: [ApiCaller]
API:
  loadProfile:
    url: https://example.test/profile
    method: GET
View: {}
`
    );

    const result = await analyzeProject({ project: root });

    expect(
      result.report.findings.some(
        (finding) => finding.ruleId === 'api/unused' && finding.message.includes('loadProfile')
      )
    ).toBe(false);
  });

  it('does not call APIs unused when the definition dispatches through a dynamic API name', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Reset.yaml',
      `View:
  inputs: [apiName]
  body:
    Button:
      onTap:
        invokeAPI:
          name: \${apiName}
API:
  reboot:
    url: https://example.test/reboot
  factoryReset:
    url: https://example.test/factory-reset
`
    );

    const result = await analyzeProject({ project: root });

    expect(result.report.findings.some((finding) => finding.ruleId === 'api/unused')).toBe(false);
  });

  it('automatically translates missing locale keys without leaving a review warning', async () => {
    const root = await makeProject();
    await write(
      root,
      '.manifest.json',
      JSON.stringify({ languages: ['en', 'nl'], defaultLanguage: 'en' })
    );
    await write(
      root,
      'screens/Home.yaml',
      'View:\n  body:\n    Text:\n      text: r@account.greeting\n'
    );
    await write(root, 'translations/en.yaml', 'account:\n  greeting: Hello\n');
    await write(root, 'translations/nl.yaml', 'account: {}\n# keep this comment\n');
    translateMock.mockResolvedValue([{ text: 'Hallo' }]);

    const result = await analyzeProject({ project: root, fix: true });
    const translatedFile = await fs.readFile(path.join(root, 'translations/nl.yaml'), 'utf8');
    expect(result.fixesApplied).toEqual({ count: 1 });
    expect(translateMock).toHaveBeenCalledWith(['Hello'], {
      from: 'en',
      to: 'nl',
      forceBatch: true,
      rejectOnPartialFail: true,
    });
    expect(translatedFile).toContain('greeting: Hallo');
    expect(translatedFile).not.toContain('ensemble-analyze-translation-review');
    expect(translatedFile).toContain('# keep this comment\n');
    expect(result.report.findings.some((finding) => finding.ruleId === 'translation/missing')).toBe(
      false
    );
    expect(result.report.findings.some((finding) => finding.ruleId === 'translation/review')).toBe(
      false
    );

    const nextRun = await analyzeProject({ project: root });
    expect(nextRun.report.findings.some((finding) => finding.ruleId === 'translation/review')).toBe(
      false
    );
  });

  it('batches missing translations through Google Translate without writing review markers', async () => {
    const root = await makeProject();
    await write(
      root,
      '.manifest.json',
      JSON.stringify({ languages: ['en', 'nl'], defaultLanguage: 'en' })
    );
    await write(root, 'screens/Home.yaml', 'View:\n  body:\n    Text:\n      text: r@welcome\n');
    await write(root, 'translations/en.yaml', 'welcome: Welcome\n');
    await write(root, 'translations/nl.yaml', '{}\n');
    translateMock.mockResolvedValue([{ text: 'Welkom' }]);

    const result = await analyzeProject({ project: root, fix: true });
    const translatedFile = await fs.readFile(path.join(root, 'translations/nl.yaml'), 'utf8');
    expect(translateMock).toHaveBeenCalledWith(['Welcome'], {
      from: 'en',
      to: 'nl',
      forceBatch: true,
      rejectOnPartialFail: true,
    });
    expect(result.fixesApplied).toEqual({ count: 1 });
    expect(translatedFile).toContain('welcome: Welkom');
    expect(translatedFile).not.toContain('ensemble-analyze-translation-review');
  });

  it('falls back to Bing Translator when Google Translate rejects a batch', async () => {
    const root = await makeProject();
    await write(
      root,
      '.manifest.json',
      JSON.stringify({ languages: ['en', 'nl'], defaultLanguage: 'en' })
    );
    await write(root, 'screens/Home.yaml', 'View:\n  body:\n    Text:\n      text: r@welcome\n');
    await write(root, 'translations/en.yaml', 'welcome: Welcome\n');
    await write(root, 'translations/nl.yaml', '{}\n');
    translateMock.mockRejectedValue(new Error('translation unavailable'));
    bingTranslateMock.mockResolvedValue({ translation: 'Welkom' });

    const result = await analyzeProject({ project: root, fix: true });

    expect(bingTranslateMock.mock.calls[0]?.slice(0, 3)).toEqual(['Welcome', 'en', 'nl']);
    expect(result.fixesApplied).toEqual({ count: 1, usedBingFallback: true });
    expect(await fs.readFile(path.join(root, 'translations/nl.yaml'), 'utf8')).toContain(
      'welcome: Welkom'
    );
    expect(
      result.report.findings.some((finding) => finding.message.includes('Bing Translator'))
    ).toBe(false);
  });

  it('continues analysis when both translation providers fail', async () => {
    const root = await makeProject();
    await write(
      root,
      '.manifest.json',
      JSON.stringify({ languages: ['en', 'nl'], defaultLanguage: 'en' })
    );
    await write(root, 'screens/Home.yaml', 'View:\n  body:\n    Text:\n      text: r@welcome\n');
    await write(root, 'translations/en.yaml', 'welcome: Welcome\n');
    await write(root, 'translations/nl.yaml', '{}\n');
    translateMock.mockRejectedValue(new Error('Google temporarily unavailable'));
    bingTranslateMock.mockRejectedValue(new Error('Bing temporarily unavailable'));

    const result = await analyzeProject({ project: root, fix: true });

    expect(result.exitCode).not.toBe(2);
    expect(result.fixesApplied?.translationFailures).toBe(1);
    expect(result.report.findings.some((finding) => finding.ruleId === 'translation/missing')).toBe(
      true
    );
    expect(await fs.readFile(path.join(root, 'translations/nl.yaml'), 'utf8')).toBe('{}\n');
  });

  it('removes unused translation keys before considering locale gaps', async () => {
    const root = await makeProject();
    await write(
      root,
      '.manifest.json',
      JSON.stringify({ languages: ['en', 'nl'], defaultLanguage: 'en' })
    );
    await write(
      root,
      'screens/Home.yaml',
      'View:\n  body:\n    Column:\n      children:\n        - Text:\n            text: r@welcome\n        - Text:\n            text: r@device.keep\n'
    );
    await write(
      root,
      'scripts/NetworkHealth.js',
      'const title = "r@recommendations.ipv6_off_title";\n'
    );
    await write(
      root,
      'translations/en.yaml',
      'welcome: Welcome\ndevice:\n  keep: Keep\nrecommendations:\n  ipv6_off_title: IPv6 is off\n'
    );
    await write(
      root,
      'translations/nl.yaml',
      'welcome: Welkom\ndevice:\n  updating_priority: |-\n    First line\n\n    Last line\n  keep: Behouden\nrecommendations:\n  ipv6_off_title: IPv6 is uit\n'
    );

    const beforeFix = await analyzeProject({ project: root });
    expect(
      beforeFix.report.findings.some((finding) => finding.ruleId === 'translation/unused')
    ).toBe(true);

    const result = await analyzeProject({ project: root, fix: true });

    expect(translateMock).not.toHaveBeenCalled();
    expect(result.fixesApplied).toEqual({ count: 0, unusedTranslationKeysRemoved: 1 });
    expect(await fs.readFile(path.join(root, 'translations/en.yaml'), 'utf8')).toBe(
      'welcome: Welcome\ndevice:\n  keep: Keep\nrecommendations:\n  ipv6_off_title: IPv6 is off\n'
    );
    expect(await fs.readFile(path.join(root, 'translations/nl.yaml'), 'utf8')).toBe(
      'welcome: Welkom\ndevice:\n  keep: Behouden\nrecommendations:\n  ipv6_off_title: IPv6 is uit\n'
    );
    expect(result.report.findings.some((finding) => finding.ruleId === 'translation/unused')).toBe(
      false
    );
  });

  it('preserves framework-owned ensemble translations during unused-key cleanup', async () => {
    const root = await makeProject();
    await write(
      root,
      '.manifest.json',
      JSON.stringify({ languages: ['en', 'nl'], defaultLanguage: 'en' })
    );
    await write(root, 'screens/Home.yaml', 'View:\n  body:\n    Text:\n      text: r@welcome\n');
    const en = `welcome: Welcome
unused_app_key: Remove me
ensemble:
  input:
    required: This field is required
    validation:
      invalidEmailType: Invalid email address
`;
    const nl = `welcome: Welkom
unused_app_key: Verwijder mij
ensemble:
  input:
    required: Dit veld is verplicht
    validation:
      invalidEmailType: Ongeldig e-mailadres
`;
    await write(root, 'translations/en.yaml', en);
    await write(root, 'translations/nl.yaml', nl);

    const beforeFix = await analyzeProject({ project: root });
    expect(
      beforeFix.report.findings.some(
        (finding) =>
          finding.ruleId === 'translation/unused' &&
          finding.message.includes('ensemble.input.required')
      )
    ).toBe(false);

    const result = await analyzeProject({ project: root, fix: true });
    const fixedEn = await fs.readFile(path.join(root, 'translations/en.yaml'), 'utf8');
    const fixedNl = await fs.readFile(path.join(root, 'translations/nl.yaml'), 'utf8');
    expect(fixedEn).toContain('ensemble:\n  input:\n    required: This field is required');
    expect(fixedNl).toContain('ensemble:\n  input:\n    required: Dit veld is verplicht');
    expect(fixedEn).not.toContain('unused_app_key');
    expect(fixedNl).not.toContain('unused_app_key');
    expect(translateMock).not.toHaveBeenCalled();
    expect(result.report.findings.some((finding) => finding.ruleId === 'translation/unused')).toBe(
      false
    );
  });

  it('preserves translation keys when the app builds their names dynamically', async () => {
    const root = await makeProject();
    await write(
      root,
      '.manifest.json',
      JSON.stringify({ languages: ['en', 'nl'], defaultLanguage: 'en' })
    );
    await write(
      root,
      'screens/Home.yaml',
      'View:\n  body:\n    Text:\n      text: r@device.${priority}\n'
    );
    const locale = 'device:\n  updating_priority: Update priority\n';
    await write(root, 'translations/en.yaml', locale);
    await write(root, 'translations/nl.yaml', locale);

    const result = await analyzeProject({ project: root, fix: true });

    expect(translateMock).not.toHaveBeenCalled();
    expect(result.fixesApplied).toBeUndefined();
    expect(await fs.readFile(path.join(root, 'translations/en.yaml'), 'utf8')).toBe(locale);
    expect(await fs.readFile(path.join(root, 'translations/nl.yaml'), 'utf8')).toBe(locale);
  });

  it('reports duplicate YAML keys, scoped IDs, and definite broken action references', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Broken.yaml',
      `View:
  title: Original
  title: Duplicate
`
    );
    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Column:
      children:
        - Button:
            testId: submit
            label: First
            onTap:
              executeAction:
                name: MissingAction
        - Button:
            testId: submit
`
    );

    const { report, exitCode } = await analyzeProject({ project: root });
    expect(exitCode).toBe(1);
    expect(report.findings.map((finding) => finding.ruleId)).toEqual(
      expect.arrayContaining(['yaml/syntax', 'resource/duplicate-id', 'reference/missing'])
    );
    expect(report.findings.every((finding) => finding.fingerprint.length === 64)).toBe(true);
  });

  it('checks declared reusable widget inputs', async () => {
    const root = await makeProject();
    await write(
      root,
      'widgets/Notice.yaml',
      `Widget:
  inputs:
    title:
      required: true
      type: string
  body:
    Text:
      text: ${'$'}{title}
`
    );
    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Notice:
      inputs: {}
      testId: notice
`
    );
    const { report } = await analyzeProject({ project: root });
    expect(
      report.findings.some(
        (finding) => finding.ruleId === 'input/invalid' && finding.message.includes('title')
      )
    ).toBe(true);
  });

  it('points unknown widget input findings at the offending YAML key', async () => {
    const root = await makeProject();
    await write(
      root,
      'widgets/Notice.yaml',
      `Widget:
  inputs: [title]
  body:
    Text:
      text: ${'${'}title}
`
    );
    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Notice:
      inputs:
        title: Hello
        typo: value
`
    );

    const { report } = await analyzeProject({ project: root });
    const finding = report.findings.find(
      (item) => item.ruleId === 'input/invalid' && item.message.includes('typo')
    );
    expect(finding).toMatchObject({ file: 'screens/Home.yaml', line: 6, column: 9 });
  });

  it('points unused widget input findings at the matching declaration', async () => {
    const root = await makeProject();
    await write(
      root,
      'widgets/Notice.yaml',
      `Widget:
  inputs:
    - title
    - subtitle
  body:
    Text:
      text: ${'${'}title}
`
    );

    const { report } = await analyzeProject({ project: root });
    const finding = report.findings.find(
      (item) => item.ruleId === 'input/unused' && item.message.includes('subtitle')
    );
    expect(finding).toMatchObject({ file: 'widgets/Notice.yaml', line: 4, column: 7 });
  });

  it('counts inputs forwarded to nested resources as used', async () => {
    const root = await makeProject();
    await write(
      root,
      'widgets/Notice.yaml',
      `Widget:
  inputs: [title, previousPageName]
  body:
    Text:
      text: ${'${'}title}
    ChildWidget:
      inputs:
        previousPageName: ${'${'}title}
`
    );

    const { report } = await analyzeProject({ project: root });
    expect(
      report.findings.some(
        (finding) =>
          finding.ruleId === 'input/unused' && finding.message.includes('previousPageName')
      )
    ).toBe(false);
  });

  it('treats input lists as optional declarations and ignores dynamic resource references', async () => {
    const root = await makeProject();
    await write(
      root,
      'widgets/Notice.yaml',
      `Widget:\n  inputs: [title, color]\n  body:\n    Text:\n      text: ${'${'}title}\n`
    );
    await write(
      root,
      'screens/Home.yaml',
      `View:\n  body:\n    Notice:\n      inputs:\n        title: Hello\n      onTap:\n        navigateScreen: ${'${'}state.nextScreen}\n`
    );

    const { report } = await analyzeProject({ project: root });
    expect(report.findings.some((finding) => finding.ruleId === 'input/invalid')).toBe(false);
    expect(report.findings.some((finding) => finding.ruleId === 'reference/missing')).toBe(false);
  });

  it('understands widget input expressions and avoids false undefined warnings in runtime bindings', async () => {
    const root = await makeProject();
    await write(
      root,
      '.ensemble-analyze.json',
      JSON.stringify({ rules: { 'javascript/undefined': 'warning' } })
    );
    await write(
      root,
      'widgets/Radio.yaml',
      `Widget:
  inputs: [selected, previousPageName]
  body:
    Shape:
      styles:
        backgroundColor: "${'${'}selected ? 'white' : 'white'}"
      onTap:
        executeCode:
          body: |
            if (selected) { console.log('checked'); }
            console.log(previousPageName);
            UnknownRuntimeName();
`
    );

    const { report } = await analyzeProject({ project: root });
    expect(report.findings.some((finding) => finding.ruleId === 'input/unused')).toBe(false);
    expect(report.findings.some((finding) => finding.ruleId === 'javascript/undefined')).toBe(true);
    expect(
      report.findings.filter((finding) => finding.ruleId === 'javascript/undefined')
    ).toHaveLength(1);
  });

  it('handles inline actions and ignores service and timer IDs in duplicate widget checks', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Button:
      testId: save_button
      onTap:
        executeAction:
          name: save
    Conditional:
      conditions:
        - if: ${'$'}{true}
          widget:
            Button:
              testId: conditional_button
        - else:
          widget:
            Button:
              testId: conditional_button
Action:
  save:
    body:
      executeActionGroup:
        actions:
          - startTimer:
              id: refreshTimer
          - stopTimer:
              id: refreshTimer
API:
  fetch:
    body:
      parameters:
        id: default
`
    );
    const { report } = await analyzeProject({ project: root });
    expect(report.findings.some((finding) => finding.ruleId === 'reference/missing')).toBe(false);
    expect(report.findings.some((finding) => finding.ruleId === 'resource/duplicate-id')).toBe(
      false
    );
  });

  it('maps embedded JavaScript and binding syntax errors back to the YAML file', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `View:
  onLoad: |-
    const value = ;
  body:
    Text:
      text: ${'${'}account.}
`
    );

    const { report } = await analyzeProject({ project: root });
    const js = report.findings.find((finding) => finding.ruleId === 'javascript/syntax');
    const binding = report.findings.find((finding) => finding.ruleId === 'binding/syntax');
    expect(js?.file).toBe('screens/Home.yaml');
    expect(js?.line).toBe(3);
    expect(binding?.file).toBe('screens/Home.yaml');
    expect(binding?.line).toBe(6);
  });

  it('fixes only an invalid escaped not operator and preserves string and regex escapes', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `View:
  onLoad:
    executeCode:
      body: |
        if (\\!true) {}
        var literal = "\\\\!";
        var pattern = /\\!/;
`
    );

    const result = await analyzeProject({ project: root, fix: true });
    const fixed = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');

    expect(result.fixesApplied?.invalidJavaScriptEscapesRemoved).toBe(1);
    expect(result.report.findings.some((finding) => finding.ruleId === 'javascript/syntax')).toBe(
      false
    );
    expect(fixed).toContain('if (!true) {}');
    expect(fixed).toContain('var literal = "\\\\!";');
    expect(fixed).toContain('var pattern = /\\!/;');
  });

  it('maps standalone JavaScript lint findings to their actual source lines', async () => {
    const root = await makeProject();
    await write(
      root,
      'scripts/Analytics.js',
      `const ready = true;\nmissingOne();\nmissingTwo();\nconst values = { value: 1, value: 2 };\n`
    );

    const { report } = await analyzeProject({ project: root });
    const undefinedFindings = report.findings.filter(
      (finding) => finding.ruleId === 'javascript/undefined'
    );
    const duplicateKey = report.findings.find(
      (finding) => finding.ruleId === 'javascript/lint' && finding.message.includes('no-dupe-keys')
    );
    expect(undefinedFindings.map((finding) => finding.line).sort()).toEqual([2, 3]);
    expect(undefinedFindings.map((finding) => finding.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('missingOne'),
        expect.stringContaining('missingTwo'),
      ])
    );
    expect(duplicateKey).toMatchObject({ file: 'scripts/Analytics.js', line: 4 });
    expect(duplicateKey?.message).toContain('value');
  });

  it('maps no-redeclare findings to the redeclared variable in a YAML code block', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Button:
      onTap:
        executeCode:
          body: |
            var value = 1;
            var value = 2;
`
    );

    const { report } = await analyzeProject({ project: root });
    const finding = report.findings.find(
      (item) => item.ruleId === 'javascript/lint' && item.message.includes('already defined')
    );
    expect(finding).toMatchObject({ file: 'screens/Home.yaml', line: 8 });
  });

  it('recognizes app-level JavaScript globals when linting embedded scripts', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `Global: |-
  function appHelper() { return true; }
View:
  onLoad: |-
    appHelper();
`
    );

    const { report } = await analyzeProject({ project: root });
    expect(report.findings.some((finding) => finding.ruleId === 'javascript/undefined')).toBe(
      false
    );
  });

  it('recognizes API invocations from embedded JavaScript', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      `API:
  saveStatus:
    url: https://example.com/status
View:
  body:
    Column:
      onLoad:
        executeCode:
          body: |
            ensemble.invokeAPI('saveStatus', { enabled: true });
`
    );

    const { report } = await analyzeProject({ project: root });

    expect(report.findings.some((finding) => finding.ruleId === 'api/unused')).toBe(false);
  });

  it('recognizes screens navigated to from JavaScript and navigation config', async () => {
    const root = await makeProject();
    await write(root, 'screens/DetailsScreen.yaml', 'View: {}\n');
    await write(root, 'screens/ConfigNamedScreen.yaml', 'View: {}\n');
    await write(
      root,
      'scripts/AppHelpers.js',
      `ensemble.navigateScreen({
  "name": 'DetailsScreen',
});
`
    );
    await write(
      root,
      'scripts/RouteConfig.js',
      `var ROUTE_CONFIG = {
  details_screen: {
    action: { type: "navigateScreen", target: "DetailsScreen" }
  },
  config_named_screen: {
    action: { type: "navigateScreen", name: "ConfigNamedScreen" }
  }
};
`
    );

    const { report } = await analyzeProject({ project: root });

    expect(report.findings.some((finding) => finding.ruleId === 'screen/unused')).toBe(false);
  });

  it('counts modal navigation as a screen reference', async () => {
    const root = await makeProject();
    await write(root, 'screens/FeatureFlags.yaml', 'View: {}\n');
    await write(
      root,
      'screens/Settings.yaml',
      `View:
  body:
    Button:
      onTap:
        executeConditionalAction:
          conditions:
            - if: ${'${'}enabled}
              action:
                navigateModalScreen:
                  name: FeatureFlags
                  inputs:
                    previousPageName: ${'${'}PAGE_NAME}
`
    );

    const { report } = await analyzeProject({ project: root });

    expect(
      report.findings.some(
        (finding) =>
          finding.ruleId === 'screen/unused' && finding.file.endsWith('/FeatureFlags.yaml')
      )
    ).toBe(false);
  });

  it('recognizes screen names returned by a helper used in a navigateScreen binding', async () => {
    const root = await makeProject();
    await write(root, 'screens/ScreenA.yaml', 'View: {}\n');
    await write(root, 'screens/ScreenB.yaml', 'View: {}\n');
    await write(root, 'screens/ScreenUnused.yaml', 'View: {}\n');
    await write(
      root,
      'widgets/Router.yaml',
      `Global: |
  function resolveTarget() {
    if (condition) {
      return "ScreenA";
    }
    return "ScreenB";
  }
Widget:
  body:
    Button:
      onTap:
        executeCode:
          body: |
            doSomething();
          onComplete:
            navigateScreen:
              name: ${'${'}resolveTarget()}
`
    );

    const { report } = await analyzeProject({ project: root });

    const unusedScreens = report.findings
      .filter((finding) => finding.ruleId === 'screen/unused')
      .map((finding) => path.basename(finding.file, path.extname(finding.file)));
    expect(unusedScreens).toEqual(['ScreenUnused']);
  });

  it('keeps screens whose names are passed through helpers before navigation', async () => {
    const root = await makeProject();
    await write(root, 'screens/DeferredDestination.yaml', 'View: {}\n');
    await write(
      root,
      'screens/Launcher.yaml',
      `Global: |
  function deferNavigation(target) {
    ensemble.storage.pendingTarget = target;
  }
View:
  body:
    Button:
      onTap:
        executeCode:
          body: |
            deferNavigation("DeferredDestination");
`
    );

    const { report } = await analyzeProject({ project: root });

    expect(
      report.findings.some(
        (finding) =>
          finding.ruleId === 'screen/unused' && finding.file.endsWith('/DeferredDestination.yaml')
      )
    ).toBe(false);
  });

  it('traces generically named screen inputs through multiple screens to a navigation sink', async () => {
    const root = await makeProject();
    await write(root, 'screens/UpdateSuccess.yaml', 'View: {}\n');
    await write(
      root,
      'screens/FirmwareStart.yaml',
      `View:
  inputs: [successDestination]
  body:
    Button:
      onTap:
        navigateScreen:
          name: FirmwareUpgrading
          inputs:
            successDestination: ${'${'}successDestination}
`
    );
    await write(
      root,
      'screens/FirmwareUpgrading.yaml',
      `View:
  inputs: [successDestination]
  onLoad:
    executeCode:
      body: |
        ensemble.navigateScreen({ name: successDestination });
`
    );
    await write(
      root,
      'screens/SelectExtender.yaml',
      `View:
  body:
    Button:
      onTap:
        navigateScreen:
          name: FirmwareStart
          inputs:
            successDestination: UpdateSuccess
`
    );

    const { report } = await analyzeProject({ project: root });

    expect(
      report.findings.some(
        (finding) =>
          finding.ruleId === 'screen/unused' && finding.file.endsWith('/UpdateSuccess.yaml')
      )
    ).toBe(false);
  });

  it('traces conditional screen names through shared storage to navigateScreen', async () => {
    const root = await makeProject();
    await write(root, 'ensemble.config.json', '{"appHome":"ResetFailed"}\n');
    await write(root, 'screens/WiredRebooting.yaml', 'View: {}\n');
    await write(root, 'screens/WirelessRebooting.yaml', 'View: {}\n');
    await write(root, 'screens/UnusedScreen.yaml', 'View: {}\n');
    await write(
      root,
      'screens/ResetFailed.yaml',
      `Global: |
  function prepareResetRoute() {
    var destination = wired
      ? "WiredRebooting"
      : (wireless ? "WirelessRebooting" : "FallbackScreen");
    ensemble.storage.resetRoute = {
      "name": destination,
      "inputs": { "apiUrl": apiUrl }
    };
  }
View:
  onLoad:
    executeCode:
      body: |
        var route = ensemble.storage.resetRoute;
        if (route) {
          ensemble.navigateScreen({ "name": route.name });
        }
`
    );

    const { report } = await analyzeProject({ project: root });

    const unusedScreens = report.findings
      .filter((finding) => finding.ruleId === 'screen/unused')
      .map((finding) => path.basename(finding.file, path.extname(finding.file)));
    expect(unusedScreens).toEqual(['UnusedScreen']);
  });

  it('counts dialog and bottom-sheet bodies as widget references and uses typed unused rules', async () => {
    const root = await makeProject();
    await write(
      root,
      'widgets/UpdateDialog.yaml',
      `Widget:
  body:
    Text:
      text: Updating
`
    );
    await write(
      root,
      'widgets/ConfirmSheet.yaml',
      `Widget:
  body:
    Text:
      text: Power off
`
    );
    await write(root, 'widgets/Orphan.yaml', 'Widget: {}\n');
    await write(
      root,
      'actions/RefreshData.yaml',
      `Action:
  body:
    showDialog:
      body: UpdateDialog
    showBottomSheet:
      body: ConfirmSheet
`
    );
    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Button:
      onTap:
        showDialog:
          body: UpdateDialog
    OtherButton:
      onTap:
        showBottomSheet:
          body: ConfirmSheet
`
    );

    const { report } = await analyzeProject({ project: root });
    expect(
      report.findings.some(
        (finding) =>
          finding.ruleId === 'widget/unused' && /UpdateDialog|ConfirmSheet/.test(finding.message)
      )
    ).toBe(false);
    expect(
      report.findings.some(
        (finding) => finding.ruleId === 'widget/unused' && finding.message.includes('Orphan')
      )
    ).toBe(true);
    expect(report.findings.some((finding) => finding.ruleId === 'resource/unused')).toBe(false);
  });

  it('counts LoadingContainer.loadingWidget as a widget reference', async () => {
    const root = await makeProject();
    await write(
      root,
      'widgets/DevicesShimmerLoading.yaml',
      `Widget:
  body:
    Text:
      text: Loading
`
    );
    await write(
      root,
      'screens/Devices.yaml',
      `View:
  body:
    LoadingContainer:
      isLoading: ${'${'}devices.isLoading}
      loadingWidget: DevicesShimmerLoading
      widget:
        Text:
          text: Ready
`
    );

    const { report } = await analyzeProject({ project: root });
    expect(
      report.findings.some(
        (finding) =>
          finding.ruleId === 'widget/unused' && finding.message.includes('DevicesShimmerLoading')
      )
    ).toBe(false);
  });

  it('detects JavaScript duplication without running duplication checks on YAML blocks', async () => {
    const root = await makeProject();
    const duplicate = `function calculateSummary(items) {
  const total = items.reduce((sum, item) => sum + item.value, 0);
  const average = total / Math.max(items.length, 1);
  const minimum = Math.min(...items.map((item) => item.value));
  const maximum = Math.max(...items.map((item) => item.value));
  const count = items.length;
  const label = count > 0 ? 'ready' : 'empty';
  return { total, average, minimum, maximum, count, label };
}
`;
    await write(root, 'scripts/first.js', duplicate);
    await write(root, 'scripts/second.js', duplicate);

    const { report } = await analyzeProject({ project: root });
    expect(report.findings.some((finding) => finding.ruleId === 'javascript/duplicate')).toBe(true);
    expect(report.findings.some((finding) => finding.ruleId === 'yaml/duplicate-block')).toBe(
      false
    );
  });

  it('supports suppressions, stable baselines across line movement, and new findings', async () => {
    const root = await makeProject();
    await write(
      root,
      'actions/ShowMessage.yaml',
      `Action:
  inputs:
    - message
  body:
    showToast:
      message: ${'$'}{message}
`
    );
    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Button:
      testId: first
      onTap:
        executeAction:
          name: ShowMessage
          inputs: {}
`
    );
    const baseline = path.join(root, '.ensemble-analyze-baseline.json');
    await analyzeProject({ project: root, writeBaseline: baseline });
    const baselineText = await fs.readFile(baseline, 'utf8');
    expect(baselineText).not.toContain('message:');

    await write(
      root,
      'screens/Home.yaml',
      `# inserted comment
View:
  body:
    Button:
      testId: first
      onTap:
        executeAction:
          name: ShowMessage
          inputs: {}
`
    );
    const unchanged = await analyzeProject({ project: root, baseline: baseline });
    expect(unchanged.report.findings).toHaveLength(0);

    await write(
      root,
      'screens/Home.yaml',
      `View:
  body:
    Button:
      testId: first
      onTap:
        executeAction:
          # ensemble-analyze-disable-next-line reference/missing -- intentionally provided by host
          name: ExternalAction
          inputs: {}
`
    );
    const suppressed = await analyzeProject({ project: root });
    expect(
      suppressed.report.findings.some((finding) => finding.ruleId === 'reference/missing')
    ).toBe(false);
    expect(suppressed.report.findings.some((finding) => finding.ruleId === 'input/invalid')).toBe(
      false
    );
  });

  it('redacts detected credentials from every report field', async () => {
    const root = await makeProject();
    const credential = 'ghp_123456789012345678901234567890123456';
    await write(root, 'screens/Home.yaml', `View:\n  token: '${credential}'\n`);

    const { report } = await analyzeProject({ project: root });
    expect(report.findings.some((finding) => finding.ruleId === 'security/secret')).toBe(true);
    expect(JSON.stringify(report)).not.toContain(credential);
  });

  it('keeps JSON stdout pure and applies the documented CLI exit codes', async () => {
    const root = await makeProject();
    const cli = path.resolve('src/index.ts');
    const run = () =>
      spawnSync(
        process.execPath,
        ['--import', 'tsx', cli, 'analyze', '--project', root, '--format', 'json'],
        { encoding: 'utf8' }
      );

    const clean = run();
    expect(clean.status).toBe(0);
    expect(clean.stderr).toBe('');
    expect(JSON.parse(clean.stdout).summary.errors).toBe(0);

    await write(root, 'screens/Broken.yaml', 'View:\n  title: one\n  title: two\n');
    const findings = run();
    expect(findings.status).toBe(1);
    expect(() => JSON.parse(findings.stdout)).not.toThrow();
    expect(findings.stderr).toBe('');

    await write(root, '.ensemble-analyze.json', '{');
    const failed = run();
    expect(failed.status).toBe(2);
    expect(failed.stdout).toBe('');
    expect(failed.stderr).toContain('Invalid analyzer config');
  });

  it('treats invalid analyzer configuration and unreadable baselines as execution failures', async () => {
    const root = await makeProject();
    await write(root, '.ensemble-analyze.json', '{"rules":{"yaml/syntax":"fatal"}}');
    await expect(analyzeProject({ project: root })).rejects.toThrow('Invalid severity');
    await fs.rm(path.join(root, '.ensemble-analyze.json'));
    await expect(analyzeProject({ project: root, baseline: 'missing.json' })).rejects.toThrow(
      'Baseline file not found'
    );
  });
});

describe('safe JavaScript cleanup', () => {
  it('removes adjacent identical function declarations only within a standalone script', async () => {
    const root = await makeProject();
    const declaration = 'function calculate(value) {\n  return value + 1;\n}';
    await write(root, 'screens/Home.yaml', 'View: {}\n');
    await write(root, 'scripts/Example.js', declaration + '\n' + declaration + '\ncalculate(1);\n');
    await write(root, 'scripts/Other.js', declaration + '\ncalculate(2);\n');
    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied?.simpleJavaScriptFixes).toBe(1);
    expect(
      (await fs.readFile(path.join(root, 'scripts/Example.js'), 'utf8')).match(
        /function calculate/g
      )
    ).toHaveLength(1);
    expect(await fs.readFile(path.join(root, 'scripts/Other.js'), 'utf8')).toContain(declaration);
    expect(
      (await analyzeProject({ project: root, fix: true })).fixesApplied?.simpleJavaScriptFixes
    ).toBeUndefined();
  });

  it('does not remove different declarations with the same name', async () => {
    const root = await makeProject();
    await write(root, 'screens/Home.yaml', 'View: {}\n');
    await write(
      root,
      'scripts/Example.js',
      'function calculate() { return 1; }\nfunction calculate() { return 2; }\ncalculate();\n'
    );
    await analyzeProject({ project: root, fix: true });
    const code = await fs.readFile(path.join(root, 'scripts/Example.js'), 'utf8');
    expect(code).toContain('return 1');
    expect(code).toContain('return 2');
  });

  it('removes only unreferenced top-level script functions across the project', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      'Import: [Example]\nView:\n  onLoad:\n    executeCode:\n      body: |\n        usedFromYaml();\n'
    );
    await write(
      root,
      'scripts/Example.js',
      [
        'function unusedHelper() { return 1; }',
        'function usedFromYaml() { return 2; }',
        'function usedFromScript() { return 3; }',
        'function usedByName() { return 4; }',
        'function outer() { function nested() {} return nested; }',
      ].join('\n')
    );
    await write(
      root,
      'scripts/Other.js',
      'usedFromScript();\nconst callback = "usedByName";\nouter();\n'
    );
    const before = await analyzeProject({ project: root });
    expect(
      before.report.findings
        .filter((f) => f.ruleId === 'javascript/unused-function')
        .map((f) => f.message)
    ).toEqual(['Top-level function "unusedHelper" has no statically detected references.']);
    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied?.unusedJavaScriptFunctionsRemoved).toBe(1);
    const code = await fs.readFile(path.join(root, 'scripts/Example.js'), 'utf8');
    expect(code).not.toContain('unusedHelper');
    for (const name of ['usedFromYaml', 'usedFromScript', 'usedByName', 'nested'])
      expect(code).toContain(name);
    expect(
      (await analyzeProject({ project: root, fix: true })).fixesApplied
        ?.unusedJavaScriptFunctionsRemoved
    ).toBeUndefined();
  });

  it('preserves functions when dynamic global access or a suppression prevents proof of disuse', async () => {
    const root = await makeProject();
    await write(root, 'screens/Home.yaml', 'View: {}\n');
    await write(
      root,
      'scripts/Example.js',
      '// ensemble-analyze-disable-next-line javascript/unused-function\nfunction suppressed() {}\nfunction uncertain() {}\n'
    );
    await write(root, 'scripts/Other.js', 'const callback = globalThis[key];\n');
    await analyzeProject({ project: root, fix: true });
    expect(await fs.readFile(path.join(root, 'scripts/Example.js'), 'utf8')).toContain(
      'function uncertain'
    );
    await fs.rm(path.join(root, 'scripts/Other.js'));
    await analyzeProject({ project: root, fix: true });
    const code = await fs.readFile(path.join(root, 'scripts/Example.js'), 'utf8');
    expect(code).toContain('function suppressed');
    expect(code).not.toContain('function uncertain');
  });

  it('fixes redundant initialized var declarations and overwritten empty objects idempotently', async () => {
    const root = await makeProject();
    await write(root, 'screens/Home.yaml', 'View: {}\n');
    await write(
      root,
      'scripts/Example.js',
      'var count = 1;\nvar count = 2;\nvar a = 1, count = 3;\nfor (var count in data) {}\nvar data = { key: {}, key: { value: 1 } };\n'
    );
    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied?.simpleJavaScriptFixes).toBe(3);
    const code = await fs.readFile(path.join(root, 'scripts/Example.js'), 'utf8');
    expect(code).toContain('count = 2;');
    expect(code).toContain('var a = 1, count = 3;');
    expect(code).not.toContain('key: {},');
    const again = await analyzeProject({ project: root, fix: true });
    expect(again.fixesApplied?.simpleJavaScriptFixes).toBeUndefined();
  });

  it('removes a trailing binding terminator only when the expression parses', async () => {
    const root = await makeProject();
    await write(
      root,
      'screens/Home.yaml',
      'View:\n  body:\n    Text:\n      text: |-\n        ${\n          flag ? "yes" : "no";\n        }\n'
    );
    const result = await analyzeProject({ project: root, fix: true });
    expect(result.fixesApplied?.simpleJavaScriptFixes).toBe(1);
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');
    expect(screen).toContain('flag ? "yes" : "no"\n');
  });

  it('preserves runtime widget inputs and inputs referenced inside expressions', async () => {
    const root = await makeProject();
    await write(
      root,
      'widgets/Card.yaml',
      'Widget:\n  inputs: [unused]\n  body:\n    Text:\n      text: "${flag ? title : fallback}"\n'
    );
    await write(
      root,
      'screens/Home.yaml',
      'View:\n  body:\n    Card:\n      inputs:\n        title: hello\n        visible: true\n        testId: card\n'
    );
    const result = await analyzeProject({ project: root, fix: true });
    expect(result.report.findings.filter((f) => f.ruleId === 'input/invalid')).toHaveLength(0);
    const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');
    expect(screen).toContain('title: hello');
    expect(screen).toContain('visible: true');
    expect(screen).toContain('testId: card');
  });
});

it('preserves local widgets used by modals, headers and JavaScript dialogs', async () => {
  const root = await makeProject();
  await write(
    root,
    'screens/Home.yaml',
    `View:
  header:
    titleWidget: CustomHeader
  onLoad:
    showBottomModal:
      body: NameEdit
  body:
    Column:
      onTap:
        executeCode:
          body: |
            ensemble.showDialog({ widget: { WarningDialog: { inputs: {} } } });
CustomHeader:
  body: { Text: { text: Header } }
NameEdit:
  body: { Text: { text: Edit } }
WarningDialog:
  body: { Text: { text: Warning } }
`
  );
  await analyzeProject({ project: root, fix: true });
  const screen = await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8');
  expect(screen).toContain('CustomHeader:');
  expect(screen).toContain('NameEdit:');
  expect(screen).toContain('WarningDialog:');
});

it('preserves screen APIs invoked by scripts imported by nested widgets', async () => {
  const root = await makeProject();
  await write(
    root,
    'screens/Home.yaml',
    `View:
  body:
    Outer:
API:
  fetchData:
    url: https://example.com
`
  );
  await write(root, 'widgets/Outer.yaml', 'Widget:\n  body:\n    Inner: {}\n');
  await write(
    root,
    'widgets/Inner.yaml',
    'Import: [Data]\nWidget:\n  body:\n    Button:\n      label: Load\n'
  );
  await write(
    root,
    'scripts/Data.js',
    "function load() { ensemble.invokeAPI('fetchData', {}); }\n"
  );
  const result = await analyzeProject({ project: root, fix: true });
  expect(
    result.report.findings.some((f) => f.ruleId === 'api/unused' && f.message.includes('fetchData'))
  ).toBe(false);
  expect(await fs.readFile(path.join(root, 'screens/Home.yaml'), 'utf8')).toContain('fetchData:');
});

it('preserves screens declared as roots in the app manifest', async () => {
  const root = await makeProject();
  await write(
    root,
    '.manifest.json',
    JSON.stringify({ screens: [{ name: 'External', isRoot: true }] })
  );
  await write(root, 'screens/Home.yaml', 'View: {}\n');
  await write(root, 'screens/External.yaml', 'View: {}\n');
  const result = await analyzeProject({ project: root, fix: true });
  expect(
    result.report.findings.some((f) => f.ruleId === 'screen/unused' && f.file.includes('External'))
  ).toBe(false);
  expect(await fs.readFile(path.join(root, 'screens/External.yaml'), 'utf8')).toContain('View:');
});

it('does not interpret translation text as an action or widget reference', async () => {
  const root = await makeProject();
  await write(root, 'screens/Home.yaml', 'View: {}\n');
  await write(root, 'translations/en.yaml', 'common:\n  action: Action\n  image: Image\n');
  const result = await analyzeProject({ project: root });
  expect(result.report.findings.some((f) => f.ruleId === 'reference/missing')).toBe(false);
});
