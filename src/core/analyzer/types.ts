export type AnalysisSeverity = 'error' | 'warning' | 'info';

export interface AnalysisLocation {
  file: string;
  line: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
}

export interface AnalysisFinding extends AnalysisLocation {
  ruleId: string;
  severity: AnalysisSeverity;
  message: string;
  relatedLocations?: AnalysisLocation[];
  fingerprint: string;
}

export interface AnalyzerConfig {
  rules?: Record<
    string,
    | boolean
    | AnalysisSeverity
    | { enabled?: boolean; severity?: AnalysisSeverity; threshold?: number }
  >;
  thresholds?: {
    oversizedDefinitionBytes?: number;
    duplicateLines?: number;
    duplicateTokens?: number;
  };
}

export interface AnalyzeOptions {
  project?: string;
  format?: 'human' | 'json';
  baseline?: string;
  writeBaseline?: string;
  config?: string;
  fix?: boolean;
}

export interface AnalysisReport {
  version: 1;
  project: string;
  summary: { errors: number; warnings: number; info: number };
  findings: AnalysisFinding[];
}

export interface AnalyzeResult {
  report: AnalysisReport;
  exitCode: 0 | 1;
  fixesApplied?: {
    count: number;
    simpleJavaScriptFixes?: number;
    sharedFunctionsExtracted?: number;
    sharedFunctionsRenamed?: number;
    sharedGlobalParametersRemoved?: number;
    widgetApisMoved?: number;
    unusedJavaScriptFunctionsRemoved?: number;
    unusedInputsRemoved?: number;
    invalidInputsRemoved?: number;
    invalidJavaScriptEscapesRemoved?: number;
    unusedApisRemoved?: number;
    localWidgetsRemoved?: number;
    localActionsRemoved?: number;
    unusedAssetsRemoved?: number;
    unusedTranslationKeysRemoved?: number;
    unusedWidgetsRemoved?: number;
    unusedScreensRemoved?: number;
    usedBingFallback?: boolean;
    translationFailures?: number;
  };
  fixPlan?: Array<{
    action: 'consider-removing-unused-file';
    file: string;
    coveredFindingCount: number;
    coveredRuleIds: string[];
  }>;
}

export interface SourceFile {
  path: string;
  absolutePath: string;
  content: string;
  kind: 'yaml' | 'javascript' | 'json';
}

export interface ParsedSource extends SourceFile {
  value?: unknown;
  document?: import('yaml').Document.Parsed;
  lineCounter?: import('yaml').LineCounter;
  parseFailed?: boolean;
}
