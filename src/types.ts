/**
 * Break v0.1 public types, based on the approved API contract.
 * Runtime validation adds finiteness, safe bounds, JSON canonicalization and capability checks.
 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type Phase = 'load' | 'setup' | 'run' | 'recover' | 'check';
export type Operation = 'open' | 'readFile' | 'write' | 'sync' | 'close' | 'rename' | 'unlink';
export type FaultOperation = 'open' | 'write' | 'sync' | 'rename' | 'unlink';
export type ErrorCode = 'EACCES' | 'EMFILE' | 'ENOSPC' | 'EIO';
export type OpenFlags = 'r' | 'r+' | 'w' | 'wx';

export interface WriteOptions { offset: number; length: number; position: number | null; }
export interface WriteResult { bytesWritten: number; buffer: Uint8Array; }
export interface FsHandle {
  readonly logicalId: string;
  write(buffer: Uint8Array, options: WriteOptions): Promise<WriteResult>;
  sync(): Promise<void>;
  close(): Promise<void>;
}
export interface FsObserver { readFile(path: string): Promise<Uint8Array>; }
export interface FsPort extends FsObserver {
  open(path: string, flags: OpenFlags, mode?: number): Promise<FsHandle>;
  rename(source: string, destination: string): Promise<void>;
  unlink(path: string): Promise<void>;
}
export interface SetupFsPort extends FsPort {
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
}
export interface OutcomePolicy { allowReturn: boolean; allowedErrorCodes: string[]; }
export type AppOutcome =
  | { kind: 'returned' }
  | { kind: 'threw'; error: { name: string; code?: string } };
export interface Eligibility {
  serialInstrumentedIo: true;
  noExternalWriters: true;
  noScenarioSubprocesses: true;
  scopedIoAcknowledged: true;
}
export interface Inputs {
  projectRoot: string;
  include: string[];
  exclude?: string[];
  oracleFiles: string[];
  lockfiles: string[];
  envKeys?: string[];
}
export interface Limits {
  maxImportMs: number;
  maxPhaseMs: number;
  maxCampaignMs: number;
  maxCases: number;
  maxPoints: number;
  maxFixtureBytes: number;
  maxFixtureEntries: number;
  maxWorkspaceBytes: number;
  maxEventsPerTrial: number;
  maxTraceBytesPerTrial: number;
  maxOutputBytesPerWorker: number;
  maxMessageBytes: number;
  maxArtifactBytesPerCampaign: number;
}
export interface TargetFilter { path?: string; }
export type FaultProfile =
  | { id: string; kind: 'before-error'; operation: FaultOperation; code: ErrorCode; target?: TargetFilter }
  | { id: string; kind: 'short-write'; operation: 'write'; prefixBytes?: number; target?: TargetFilter }
  | { id: string; kind: 'partial-write-error'; operation: 'write'; code: 'ENOSPC'; prefixBytes?: number; target?: TargetFilter };
export interface SetupContext { fs: SetupFsPort; signal: AbortSignal; }
export interface RunContext { fs: FsPort; seedData: JsonValue; signal: AbortSignal; }
export interface RecoveryContext extends RunContext { runOutcome: AppOutcome; }
export interface CheckContext {
  fs: FsObserver;
  observation: JsonValue;
  runOutcome: AppOutcome;
  seedData: JsonValue;
  signal: AbortSignal;
}
export interface Check { id: string; check(context: CheckContext): Promise<void | boolean> | void | boolean; }
export interface Scenario {
  id: string;
  version: string;
  inputs: Inputs;
  eligibility: Eligibility;
  setup(context: SetupContext): Promise<JsonValue>;
  run(context: RunContext): Promise<void>;
  recover(context: RecoveryContext): Promise<JsonValue>;
  checks: Check[];
  outcomePolicy: OutcomePolicy;
  faultProfiles: FaultProfile[];
  limits?: Partial<Limits>;
}
export interface ScenarioRef { modulePath: string; exportName?: string; }
export interface CommandOptions {
  scenario: ScenarioRef;
  campaignDir?: string;
  signal?: AbortSignal;
  limits?: Partial<Limits>;
  capture?: { output?: boolean; rawErrors?: boolean; snapshots?: boolean };
}
export type CaseStatus = 'RESISTED' | 'VIOLATED' | 'NOT_EXERCISED' | 'INCONCLUSIVE';
export type Validity = 'VALID' | 'INVALID' | 'INCONCLUSIVE';
export interface CaseSummary {
  id: string;
  caseStatus: CaseStatus;
  validity: Validity;
  reasonCodes: string[];
}
export interface CampaignSummary {
  status: 'COMPLETED' | 'INCOMPLETE' | 'CANCELLED' | 'INVALID';
  verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
  requiredCases: number;
  completedCases: number;
}
export interface ResultBase {
  schemaVersion: '1.0.0';
  reasonCodes: string[];
  artifactManifest?: string;
}
export interface PlanDescriptor {
  scenarioId: string;
  scenarioVersion: string;
  descriptorDigest: string;
  profiles: FaultProfile[];
  checks: string[];
  scope: { adapterId: string; platform: string; nodeVersion: string; exclusions: string[] };
}
export type PlanOutput = PlanDescriptor & (
  | { kind: 'STATIC' }
  | { kind: 'DISCOVERED'; planPath: string; planDigest: string; requiredCases: number }
);
export type PlanResult = ResultBase & (
  | { command: 'plan'; commandStatus: 'SUCCEEDED'; recommendedExitCode: 0; plan: PlanOutput }
  | { command: 'plan'; commandStatus: 'FAILED' | 'CANCELLED'; recommendedExitCode: 2 | 3 | 4 | 130; plan?: never }
);
export interface ExecutionResult extends ResultBase {
  command: 'run' | 'replay';
  commandStatus: 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  recommendedExitCode: 0 | 1 | 2 | 3 | 4 | 130;
  campaign?: CampaignSummary;
  cases?: CaseSummary[];
}
export type CommandResult = PlanResult | ExecutionResult;
