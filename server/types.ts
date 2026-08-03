export const checkTypes = ['dns4', 'curl4', 'ping4'] as const;
export type CheckType = (typeof checkTypes)[number];

export interface CheckResult {
  checkType: CheckType;
  success: boolean;
  latencyMs: number | null;
  detail: string;
  checkedAt: string;
  trace?: ErrorTrace;
}

export interface ErrorTrace {
  command: string;
  target: string;
  durationMs: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  systemError: string;
  pathDiagnostic?: PathDiagnostic;
}

export interface PathDiagnostic {
  label: string;
  command: string;
  durationMs: number;
  exitCode: number | null;
  output: string;
  systemError: string;
  skippedUntil?: string;
}

export interface Measurement extends CheckResult {
  id: number;
  errorLogId?: number;
}

export interface ErrorLog {
  id: number;
  checkType: CheckType;
  message: string;
  occurredAt: string;
  trace: ErrorTrace;
}
