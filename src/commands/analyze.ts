import picocolors from 'picocolors';
import { analyzeProject } from '../core/analyzer/analyze.js';
import type { AnalyzeOptions, AnalysisFinding } from '../core/analyzer/types.js';
import { withSpinner } from '../lib/spinner.js';

function renderHuman(
  findings: AnalysisFinding[],
  errors: number,
  warnings: number,
  info: number
): string {
  if (findings.length === 0) return `${picocolors.green('No new findings.')}`;
  const lines = findings.map((finding) => {
    const severity =
      finding.severity === 'error'
        ? picocolors.red('error')
        : finding.severity === 'warning'
          ? picocolors.yellow('warning')
          : picocolors.cyan('info');
    const position = `${finding.file}:${finding.line}${finding.column ? `:${finding.column}` : ''}`;
    const related =
      finding.relatedLocations
        ?.map(
          (location) =>
            `\n  related: ${location.file}:${location.line}${location.column ? `:${location.column}` : ''}`
        )
        .join('') ?? '';
    return `${position} ${severity} ${finding.ruleId}: ${finding.message}${related}`;
  });
  lines.push('', `${errors} errors, ${warnings} warnings, ${info} informational findings`);
  return lines.join('\n');
}

export async function analyzeCommand(options: AnalyzeOptions): Promise<void> {
  try {
    // Keep JSON output machine-readable; don't emit human progress in JSON mode.
    const result =
      options.format !== 'json'
        ? await withSpinner(
            options.fix ? 'Analyzing project and applying fixes...' : 'Analyzing project...',
            () => analyzeProject(options),
            { showProgressWhenNotInteractive: true }
          )
        : await analyzeProject(options);
    const { report, exitCode, fixesApplied, fixPlan } = result;
    if (fixesApplied) {
      if (fixesApplied.widgetApisMoved)
        process.stderr.write(
          `ensemble analyze: moved ${fixesApplied.widgetApisMoved} widget-owned API definitions.\n`
        );
      if (fixesApplied.sharedGlobalParametersRemoved)
        process.stderr.write(
          `ensemble analyze: removed redundant ensemble parameters from ${fixesApplied.sharedGlobalParametersRemoved} shared handlers.\n`
        );
      if (fixesApplied.sharedFunctionsRenamed)
        process.stderr.write(
          `ensemble analyze: renamed ${fixesApplied.sharedFunctionsRenamed} shared functions.\n`
        );
      if (fixesApplied.sharedFunctionsExtracted)
        process.stderr.write(
          `ensemble analyze: extracted ${fixesApplied.sharedFunctionsExtracted} shared functions.\n`
        );
      if (fixesApplied.unusedJavaScriptFunctionsRemoved)
        process.stderr.write(
          `ensemble analyze: removed ${fixesApplied.unusedJavaScriptFunctionsRemoved} unused JavaScript functions.\n`
        );
      if (fixesApplied.simpleJavaScriptFixes)
        process.stderr.write(
          `ensemble analyze: corrected ${fixesApplied.simpleJavaScriptFixes} redundant JavaScript declarations or binding terminators.\n`
        );
      if (fixesApplied.unusedInputsRemoved)
        process.stderr.write(
          `ensemble analyze: removed ${fixesApplied.unusedInputsRemoved} unused API input declaration or call argument${fixesApplied.unusedInputsRemoved === 1 ? '' : 's'}.\n`
        );
      if (fixesApplied.invalidInputsRemoved)
        process.stderr.write(
          `ensemble analyze: removed ${fixesApplied.invalidInputsRemoved} unsupported widget or action input argument${fixesApplied.invalidInputsRemoved === 1 ? '' : 's'}.\n`
        );
      if (fixesApplied.invalidJavaScriptEscapesRemoved)
        process.stderr.write(
          `ensemble analyze: corrected ${fixesApplied.invalidJavaScriptEscapesRemoved} invalid JavaScript escape${fixesApplied.invalidJavaScriptEscapesRemoved === 1 ? '' : 's'}.\n`
        );
      if (fixesApplied.unusedApisRemoved)
        process.stderr.write(
          `ensemble analyze: removed ${fixesApplied.unusedApisRemoved} unused API definition${fixesApplied.unusedApisRemoved === 1 ? '' : 's'}.\n`
        );
      if (fixesApplied.localWidgetsRemoved)
        process.stderr.write(
          `ensemble analyze: removed ${fixesApplied.localWidgetsRemoved} unused local widget${fixesApplied.localWidgetsRemoved === 1 ? '' : 's'}.\n`
        );
      if (fixesApplied.localActionsRemoved)
        process.stderr.write(
          `ensemble analyze: removed ${fixesApplied.localActionsRemoved} unused local action${fixesApplied.localActionsRemoved === 1 ? '' : 's'}.\n`
        );
      if (fixesApplied.unusedAssetsRemoved)
        process.stderr.write(
          `ensemble analyze: removed ${fixesApplied.unusedAssetsRemoved} unused asset${fixesApplied.unusedAssetsRemoved === 1 ? '' : 's'}.\n`
        );
      if (fixesApplied.count)
        process.stderr.write(
          fixesApplied.usedBingFallback
            ? `ensemble analyze: Google Translate was unavailable; Bing Translator fallback was used. Added ${fixesApplied.count} machine translations; review them before shipping.\n`
            : `ensemble analyze: added ${fixesApplied.count} machine translations; review them before shipping.\n`
        );
      if (fixesApplied.translationFailures)
        process.stderr.write(
          `ensemble analyze: skipped ${fixesApplied.translationFailures} automatic translation${fixesApplied.translationFailures === 1 ? '' : 's'} after a provider failure; the missing-translation findings remain in the report.\n`
        );
      if (fixesApplied.unusedTranslationKeysRemoved)
        process.stderr.write(
          `ensemble analyze: removed ${fixesApplied.unusedTranslationKeysRemoved} unused translation keys from locale files.\n`
        );
      if (fixesApplied.unusedWidgetsRemoved)
        process.stderr.write(
          `ensemble analyze: removed ${fixesApplied.unusedWidgetsRemoved} unused widget file${fixesApplied.unusedWidgetsRemoved === 1 ? '' : 's'}.\n`
        );
      if (fixesApplied.unusedScreensRemoved)
        process.stderr.write(
          `ensemble analyze: removed ${fixesApplied.unusedScreensRemoved} unused screen file${fixesApplied.unusedScreensRemoved === 1 ? '' : 's'}.\n`
        );
    }
    if (fixPlan?.length) {
      process.stderr.write(
        'ensemble analyze: possible root fixes (review dynamic references before removing files):\n'
      );
      for (const item of fixPlan) {
        process.stderr.write(
          `  ${item.file}: consider removing this statically unused file to clear ${item.coveredFindingCount} related finding(s)${item.coveredRuleIds.length ? ` [${item.coveredRuleIds.join(', ')}]` : ''}.\n`
        );
      }
    }
    if (options.format === 'json') {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        `${renderHuman(report.findings, report.summary.errors, report.summary.warnings, report.summary.info)}\n`
      );
    }
    process.exitCode = exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`ensemble analyze: ${message}\n`);
    process.exitCode = 2;
  }
}
