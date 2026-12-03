import type { AppOutcome, Check, FaultProfile, Inputs, Eligibility, Limits, OutcomePolicy, Phase, ScenarioRef, JsonValue, Operation } from './types.js';

/** Internal wire contracts; only JSON data crosses a phase boundary. */
export interface ScenarioDescriptor {
  id: string; version: string; inputs: Inputs; eligibility: Eligibility;
  checks: string[]; outcomePolicy: OutcomePolicy; faultProfiles: FaultProfile[]; limits: Limits;
}
export interface OperationPoint {
  index: number; operation: Operation; path: string; destination?: string; logicalId?: string;
  flags?: string; mode?: number; offset?: number; length?: number; position?: number | null; dataDigest?: string;
}
export interface OperationRecord {
  point: OperationPoint;
  result: { kind: 'returned'; bytesWritten?: number; dataDigest?: string; logicalId?: string } | { kind: 'threw'; error: { name: string; code?: string } };
}
export interface FaultTarget { point: OperationPoint; profile: FaultProfile; prefix: OperationRecord[]; }
export interface AdapterEvent { type: 'EVENT' | 'FAULT_INTENT' | 'FAULT_APPLIED'; data: Record<string, JsonValue>; }
export type EventSink = (event: AdapterEvent) => Promise<void>;
export interface FsState { activeOperations: number; openHandles: number; reasonCodes: string[]; confirmedFaults: number; }
export interface CheckResult { id: string; status: 'PASSED' | 'FAILED' | 'NOT_RUN'; error?: { name: string; code?: string }; }
export interface PhasePayload {
  descriptor?: ScenarioDescriptor; seedData?: JsonValue; observation?: JsonValue; runOutcome?: AppOutcome;
  check?: CheckResult; fsState?: FsState;
}
export interface PhaseRequest {
  campaignId: string; caseId: string; phase: Phase; scenario: ScenarioRef; root: string;
  limits: Limits; expectedDescriptorDigest?: string; seedData?: JsonValue; observation?: JsonValue;
  runOutcome?: AppOutcome; checkId?: string; target?: FaultTarget; captureRawErrors?: boolean;
}
export interface WireEnvelope {
  protocolVersion: '1.0.0'; campaignId: string; caseId: string; phase: Phase; workerNonce: string;
  seq: number; type: 'READY' | 'EVENT' | 'FAULT_INTENT' | 'FAULT_APPLIED' | 'PHASE_RESULT';
  data: Record<string, JsonValue>;
}
export interface PhaseExecution {
  ok: boolean; reasonCodes: string[]; payload?: PhasePayload; events: WireEnvelope[];
  exit: { code: number | null; signal: string | null; confirmed: boolean; natural: boolean };
  output?: { stdout: string; stderr: string };
  diagnostics?: { reason: string; dimension?: string; limit?: number; observed?: number; observedExact?: string; observedCapped?: boolean }[];
  duration?: { operationalMs: number; stopMs: number };
}
export interface PhaseOptions {
  request: PhaseRequest; signal?: AbortSignal; deadline: number; captureOutput?: boolean;
  onEvent?: (event: WireEnvelope) => Promise<void>;
}
export interface InputIdentity {
  inputDigest: string; oracleDigest: string;
  files: { path: string; sha256: string; size: number }[];
  env: { name: string; digest: string; present: boolean }[];
}
export interface FixtureEntry { path: string; type: 'file' | 'directory'; mode: number; size?: number; sha256?: string; }
export interface FixtureManifest { schemaVersion: '1.0.0'; entries: FixtureEntry[]; seedDataDigest: string; digest: string; totalBytes: number; }
