import type { AppOutcome, CaseStatus, Validity, FaultProfile, CommandResult } from './types.js';
import type { ScenarioDescriptor, InputIdentity, FixtureManifest, FaultTarget, OperationRecord } from './internal.js';
import type { BudgetDiagnostic } from './core.js';

export interface EnvironmentIdentity {
  engineVersion: string; engineDigest: string; adapterId: string; adapterVersion: string;
  loaderVersion: string; nodeVersion: string; platform: string; arch: string; osRelease: string; filesystemType: number;
}
export interface PlannedCase {
  id: string; target: FaultTarget; targetFingerprint: string; prefixDigest: string;
}
export interface SavedPlan {
  schemaVersion: '1.0.0'; descriptorDigest: string; environment: EnvironmentIdentity;
  scenario: { modulePath: string; exportName: string }; inputs: InputIdentity; checksDigest: string;
  fixture: FixtureManifest; trace: OperationRecord[]; cases: PlannedCase[];
  notApplicable: { profileId: string; pointIndex: number; reason: string }[];
  digest: string;
}
export interface Scope {
  adapterId: string; adapterVersion: string; platform: string; nodeVersion: string; operations: string[]; exclusions: string[];
}
export interface CaseReport {
  schemaVersion: '1.0.0'; caseId: string; caseStatus: CaseStatus; validity: Validity; reasonCodes: string[];
  identity: { scenarioId: string; scenarioVersion: string; planDigest: string; fixtureDigest: string;
    inputsDigest: string; checksDigest: string; targetFingerprint: string };
  appOutcome: { kind: 'returned' | 'threw' | 'not_completed'; code: string | null; allowed: boolean | null };
  injection: { profileId: string; kind: FaultProfile['kind']; phase: 'run';
    state: 'CONFIRMED' | 'NOT_REACHED' | 'UNCERTAIN' | 'NOT_STARTED'; confirmedCount: number; effectDigest: string | null };
  checks: { id: string; status: 'PASSED' | 'FAILED' | 'NOT_RUN'; observationDigest: string | null }[];
  lifecycle: { status: 'CLEAN' | 'INCOMPLETE' | 'INVALID'; workersTerminated: boolean; activeOperations: number; openHandles: number };
  evidence: { complete: boolean; manifestDigest: string | null }; scope: Scope;
  replayComparison: 'NOT_REQUESTED' | 'MATCH' | 'DIVERGED' | 'NOT_COMPARABLE';
  regressionComparison: 'NOT_REQUESTED' | 'COMPARABLE' | 'NOT_COMPARABLE'; recoveredStateDigest: string | null;
}
export interface ArtifactRef { path: string; sha256: string; size: number; }
export interface EvidenceManifest {
  schemaVersion: '1.0.0'; kind: 'case-evidence'; caseId: string; complete: boolean;
  files: ArtifactRef[]; digest: string;
}
export interface CampaignManifest {
  schemaVersion: '1.0.0'; kind: 'campaign'; campaignId: string; complete: boolean;
  descriptor: ScenarioDescriptor | null; environment: EnvironmentIdentity | null;
  inputs: InputIdentity | null; planDigest: string | null; result: CommandResult;
  diagnostics?: BudgetDiagnostic[];
  files: ArtifactRef[]; digest: string;
}
