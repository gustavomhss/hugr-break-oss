import { appendFile, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { BreakError, BudgetError, canonical, digest, sha256, assertJson, type BudgetDiagnostic } from './core.js';
import { artifactPath, noLinks } from './workspace.js';
import type { Limits, JsonValue } from './types.js';
import type { WireEnvelope } from './internal.js';
import type { ArtifactRef, CampaignManifest, CaseReport, EvidenceManifest, SavedPlan } from './model.js';

const RESERVE = 65_536;
const schema = JSON.parse(await readFile(new URL('../contracts/case-report.schema.json', import.meta.url), 'utf8')) as object;
const validateReportSchema = new Ajv2020({ strict: false, allErrors: true }).compile<CaseReport>(schema);

export function validateCaseReport(value: unknown, checks?: string[]): asserts value is CaseReport {
  if (!validateReportSchema(value)) throw new BreakError('CORRUPT_ARTIFACT', 'CaseReport schema rejected');
  const ids = value.checks.map((check) => check.id);
  if (new Set(ids).size !== ids.length || (checks && canonical(ids) !== canonical(checks))) throw new BreakError('CORRUPT_ARTIFACT');
}

/** The writer is outside the scenario root. Awaiting append is the fault ACK barrier. */
export class Recorder {
  private files = new Map<string, ArtifactRef>();
  private journalCounts = new Map<string, { events: number; bytes: number }>();
  private workspaces = new Map<string, number>();
  private usedBytes = 0;
  private broken = false;
  private pendingJournals = new Set<string>();
  readonly diagnostics: BudgetDiagnostic[] = [];
  constructor(readonly directory: string, public limits: Limits) {}

  get failed(): boolean { return this.broken; }
  workspaceCapacity(id: string): number {
    const others = [...this.workspaces].reduce((sum, [name, bytes]) => sum + (name === id ? 0 : bytes), 0);
    return Math.max(0, Math.min(this.limits.maxWorkspaceBytes, this.limits.maxArtifactBytesPerCampaign - RESERVE - this.usedBytes - others));
  }
  setWorkspaceBytes(id: string, bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new BreakError('HARNESS_ERROR');
    this.workspaces.set(id, bytes);
    this.checkBudget(0);
  }
  assertWorkspaceFits(bytes: number): void { this.checkBudget(bytes); }
  releaseWorkspace(id: string): void { this.workspaces.delete(id); }
  private checkBudget(additional: number, diagnostic = false): void {
    const total = BigInt(this.usedBytes) + BigInt(additional) + [...this.workspaces.values()].reduce((a, b) => a + BigInt(b), 0n);
    const ceiling = this.limits.maxArtifactBytesPerCampaign - (diagnostic ? 0 : RESERVE);
    if (total > BigInt(ceiling)) this.budget('maxArtifactBytesPerCampaign', ceiling, total);
  }

  private budget(dimension: string, limit: number, observed: number | bigint): never {
    const error = new BudgetError(dimension, limit, observed);
    this.diagnostics.push(error.diagnostic);
    throw error;
  }

  private async target(path: string): Promise<string> {
    const full = await artifactPath(this.directory, path, true);
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    await noLinks(dirname(full));
    return full;
  }

  async writeBytes(path: string, bytes: Uint8Array, diagnostic = false): Promise<ArtifactRef> {
    return (await this.writeCandidate(path, bytes, diagnostic))!;
  }

  private async writeCandidate(path: string, bytes: Uint8Array, diagnostic: boolean, beforeCommit?: () => boolean): Promise<ArtifactRef | undefined> {
    const old = this.files.get(path)?.size ?? 0;
    // The old file and its atomic replacement coexist until rename. Reserve
    // the full new file, rather than only its final size delta.
    this.checkBudget(bytes.byteLength, diagnostic);
    this.usedBytes += bytes.byteLength;
    try {
      const full = await this.target(path);
      const temporary = `${full}.${randomUUID()}.tmp`;
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      if (beforeCommit && !beforeCommit()) {
        await unlink(temporary);
        this.usedBytes -= bytes.byteLength;
        return undefined;
      }
      // Dispatching this single rename is the publication linearization point.
      // There is no await between the final termination check and dispatch.
      await rename(temporary, full);
      const reference = { path, sha256: sha256(bytes), size: bytes.byteLength };
      this.usedBytes -= old;
      this.files.set(path, reference);
      return reference;
    } catch (error) {
      this.broken = true;
      if (error instanceof BreakError) throw error;
      throw new BreakError('RECORDER_ERROR');
    }
  }
  async writeJson(path: string, value: unknown, diagnostic = false): Promise<ArtifactRef> {
    return this.writeBytes(path, Buffer.from(canonical(value), 'utf8'), diagnostic);
  }

  async append(caseId: string, event: WireEnvelope): Promise<void> {
    const path = `cases/${caseId}/journal.ndjson`;
    // Seed data and recovery observations are transport data, not default captures.
    let data: Record<string, JsonValue> = event.data;
    if (event.type === 'PHASE_RESULT') {
      const payload = event.data.payload as Record<string, JsonValue> | undefined;
      data = { payloadDigest: digest('phase-result', event.data), ok: event.data.ok === true,
        reasonCodes: Array.isArray(event.data.reasonCodes) ? event.data.reasonCodes : [] };
      if (payload?.fsState) data.fsState = payload.fsState;
      if (payload?.runOutcome) data.runOutcome = payload.runOutcome;
      if (payload?.check) data.check = payload.check;
      if (payload && Object.hasOwn(payload, 'observation')) data.observationDigest = digest('observation', payload.observation);
      if (payload && Object.hasOwn(payload, 'seedData')) data.seedDataDigest = digest('seed-data', payload.seedData);
    }
    const line = canonical({ ...event, data }) + '\n';
    const bytes = Buffer.byteLength(line);
    const counts = this.journalCounts.get(caseId) ?? { events: 0, bytes: 0 };
    if (counts.events + 1 > this.limits.maxEventsPerTrial) this.budget('maxEventsPerTrial', this.limits.maxEventsPerTrial, counts.events + 1);
    if (counts.bytes + bytes > this.limits.maxTraceBytesPerTrial) this.budget('maxTraceBytesPerTrial', this.limits.maxTraceBytesPerTrial, counts.bytes + bytes);
    this.checkBudget(bytes);
    this.pendingJournals.add(caseId);
    this.files.set(path, { path, size: counts.bytes, sha256: '' });
    this.usedBytes += bytes;
    try {
      const full = await this.target(path);
      await appendFile(full, line, { mode: 0o600 });
      counts.events++; counts.bytes += bytes;
      this.journalCounts.set(caseId, counts);
      this.files.set(path, { path, size: counts.bytes, sha256: '' });
    } catch { this.broken = true; throw new BreakError('RECORDER_ERROR'); }
    finally { this.pendingJournals.delete(caseId); }
  }

  async finalizeJournal(caseId: string): Promise<void> {
    // A timed-out sink may still have a kernel write pending. Never seal bytes
    // that could change later; older complete case manifests stay independent.
    if (this.pendingJournals.has(caseId)) return;
    const path = `cases/${caseId}/journal.ndjson`;
    const reference = this.files.get(path);
    if (!reference) return;
    try {
      const bytes = await readFile(await artifactPath(this.directory, path));
      if (bytes.byteLength !== reference.size) throw new Error('journal size changed');
      reference.sha256 = sha256(bytes);
    } catch { this.broken = true; throw new BreakError('RECORDER_ERROR'); }
  }

  refs(prefix?: string): ArtifactRef[] {
    const refs = [...this.files.values()].filter((file) => (!prefix || file.path.startsWith(prefix)) && /^[a-f0-9]{64}$/.test(file.sha256));
    return refs.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }

  async sealCase(caseId: string, complete: boolean): Promise<EvidenceManifest> {
    await this.finalizeJournal(caseId);
    const path = `cases/${caseId}/evidence.json`;
    const files = this.refs(`cases/${caseId}/`).filter((file) => file.path !== path && !file.path.endsWith('/report.json'));
    const value = { schemaVersion: '1.0.0' as const, kind: 'case-evidence' as const, caseId, complete, files };
    const manifest = { ...value, digest: digest('case-evidence', value) };
    await this.writeJson(path, manifest);
    return manifest;
  }

  async finish(snapshot: () => Omit<CampaignManifest, 'files' | 'digest'>): Promise<CampaignManifest> {
    for (const id of this.journalCounts.keys()) await this.finalizeJournal(id);
    let value = snapshot();
    // Only CANCELLED and BUDGET_EXCEEDED can be added while staging. An
    // invalidated candidate is deleted before another is staged; no provisional
    // successful manifest is ever published or needs a compensating rewrite.
    for (let attempt = 0; attempt < 3; attempt++) {
      const body = { ...value, files: this.refs().filter((file) => file.path !== 'manifest.json') };
      const manifest = { ...body, digest: digest('campaign', body) };
      const encoded = canonical(value);
      const published = await this.writeCandidate('manifest.json', Buffer.from(canonical(manifest)), true, () => {
        value = snapshot();
        return canonical(value) === encoded;
      });
      if (published) return manifest;
    }
    throw new BreakError('HARNESS_ERROR', 'Final manifest did not stabilize');
  }
}

function sameDigest(domain: string, value: Record<string, unknown>): void {
  const { digest: expected, ...body } = value;
  if (typeof expected !== 'string' || digest(domain, body) !== expected) throw new BreakError('CORRUPT_ARTIFACT');
}

export async function readJsonArtifact<T>(directory: string, path: string, maxBytes = 268_435_456): Promise<T> {
  try {
    const full = await artifactPath(directory, path);
    const stat = await lstat(full);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('unsupported artifact');
    const bytes = await readFile(full);
    if (bytes.byteLength !== stat.size) throw new Error('artifact changed');
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    assertJson(value, maxBytes);
    return value as T;
  } catch { throw new BreakError('CORRUPT_ARTIFACT'); }
}

function validatePlanChecked(plan: SavedPlan): void {
  if (!plan || plan.schemaVersion !== '1.0.0' || !Array.isArray(plan.cases) || plan.cases.length === 0 ||
      !Array.isArray(plan.trace) || !plan.inputs || !plan.fixture || !plan.environment) throw new BreakError('CORRUPT_ARTIFACT');
  sameDigest('plan', plan as unknown as Record<string, unknown>);
  sameDigest('fixture', plan.fixture as unknown as Record<string, unknown>);
  const ids = new Set<string>();
  for (const item of plan.cases) {
    if (!item.id || ids.has(item.id) || !item.target?.point || !item.target.profile ||
        item.target.point.index < 1 || !Number.isSafeInteger(item.target.point.index) ||
        item.targetFingerprint !== digest('target', item.target.point) ||
        item.prefixDigest !== digest('prefix', item.target.prefix) ||
        canonical(item.target.prefix) !== canonical(plan.trace.slice(0, item.target.point.index - 1)) ||
        canonical(item.target.point) !== canonical(plan.trace[item.target.point.index - 1]?.point)) throw new BreakError('CORRUPT_ARTIFACT');
    ids.add(item.id);
  }
}

async function readCaseArtifactChecked(directory: string, caseId: string, maxBytes?: number): Promise<{
  manifest: CampaignManifest; plan: SavedPlan; report: CaseReport; plannedCase: SavedPlan['cases'][number];
}> {
  if (!/^[A-Za-z0-9_-]+$/.test(caseId)) throw new BreakError('CORRUPT_ARTIFACT');
  const manifest = await readJsonArtifact<CampaignManifest>(directory, 'manifest.json', maxBytes);
  if (manifest.schemaVersion !== '1.0.0') throw new BreakError('REPLAY_INCOMPATIBLE');
  if (manifest.kind !== 'campaign' || !Array.isArray(manifest.files) || !manifest.descriptor) throw new BreakError('CORRUPT_ARTIFACT');
  sameDigest('campaign', manifest as unknown as Record<string, unknown>);
  let size = 0;
  const seen = new Set<string>();
  for (const ref of manifest.files) {
    if (!ref || typeof ref.path !== 'string' || seen.has(ref.path) || !Number.isSafeInteger(ref.size) || ref.size < 0 ||
        !/^[a-f0-9]{64}$/.test(ref.sha256)) throw new BreakError('CORRUPT_ARTIFACT');
    seen.add(ref.path); size += ref.size;
    if (size > (maxBytes ?? 268_435_456)) throw new BreakError('CORRUPT_ARTIFACT');
    const path = await artifactPath(directory, ref.path);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size !== ref.size) throw new BreakError('CORRUPT_ARTIFACT');
    const bytes = await readFile(path);
    if (sha256(bytes) !== ref.sha256) throw new BreakError('CORRUPT_ARTIFACT');
  }
  const reportPath = `cases/${caseId}/report.json`;
  const evidencePath = `cases/${caseId}/evidence.json`;
  if (!seen.has('plan.json') || !seen.has(reportPath) || !seen.has(evidencePath)) throw new BreakError('CORRUPT_ARTIFACT');
  const plan = await readJsonArtifact<SavedPlan>(directory, 'plan.json', maxBytes);
  validatePlan(plan);
  const report = await readJsonArtifact<CaseReport>(directory, reportPath, maxBytes);
  validateCaseReport(report, manifest.descriptor.checks);
  const evidence = await readJsonArtifact<EvidenceManifest>(directory, evidencePath, maxBytes);
  sameDigest('case-evidence', evidence as unknown as Record<string, unknown>);
  const plannedCase = plan.cases.find((item) => item.id === caseId);
  if (!plannedCase || evidence.caseId !== caseId || report.caseId !== caseId ||
      report.identity.planDigest !== plan.digest || plan.digest !== manifest.planDigest ||
      report.identity.fixtureDigest !== plan.fixture.digest || report.identity.inputsDigest !== plan.inputs.inputDigest ||
      report.identity.checksDigest !== plan.checksDigest || report.identity.targetFingerprint !== plannedCase.targetFingerprint ||
      report.identity.scenarioId !== manifest.descriptor.id || report.identity.scenarioVersion !== manifest.descriptor.version ||
      report.injection.profileId !== plannedCase.target.profile.id || report.injection.kind !== plannedCase.target.profile.kind ||
      report.evidence.manifestDigest !== evidence.digest || !Array.isArray(evidence.files)) throw new BreakError('CORRUPT_ARTIFACT');
  for (const ref of evidence.files) {
    const parent = manifest.files.find((file) => file.path === ref.path);
    if (!parent || canonical(parent) !== canonical(ref) || ref.path === reportPath) throw new BreakError('CORRUPT_ARTIFACT');
  }
  if (report.validity !== 'VALID' || !report.evidence.complete || !evidence.complete ||
      !['RESISTED', 'VIOLATED'].includes(report.caseStatus) || report.recoveredStateDigest === null) throw new BreakError('REPLAY_INCOMPATIBLE');
  const journalPath = `cases/${caseId}/journal.ndjson`;
  if (!evidence.files.some((file) => file.path === journalPath)) throw new BreakError('CORRUPT_ARTIFACT');
  const journal = await readFile(await artifactPath(directory, journalPath), 'utf8');
  let events: WireEnvelope[];
  try { events = journal.trim().split('\n').map((line) => JSON.parse(line) as WireEnvelope); } catch { throw new BreakError('CORRUPT_ARTIFACT'); }
  const workers = new Map<string, { seq: number; terminal: boolean; phase: string; result?: WireEnvelope['data'] }>();
  const workerOrder: string[] = [];
  let currentWorker: string | undefined;
  const applied: WireEnvelope[] = [], intents: WireEnvelope[] = [];
  for (const event of events) {
    if (event.protocolVersion !== '1.0.0' || event.campaignId !== manifest.campaignId || event.caseId !== caseId ||
        !Number.isSafeInteger(event.seq) || typeof event.workerNonce !== 'string') throw new BreakError('CORRUPT_ARTIFACT');
    if (currentWorker !== event.workerNonce) {
      if (workers.has(event.workerNonce) || currentWorker && !workers.get(currentWorker)?.terminal) throw new BreakError('CORRUPT_ARTIFACT');
      currentWorker = event.workerNonce;
      workerOrder.push(currentWorker);
    }
    const worker = workers.get(event.workerNonce) ?? { seq: 0, terminal: false, phase: event.phase };
    if (worker.terminal || event.seq !== worker.seq + 1 || worker.phase !== event.phase || (worker.seq === 0 && event.type !== 'READY')) {
      throw new BreakError('CORRUPT_ARTIFACT');
    }
    worker.seq = event.seq;
    if (event.type === 'PHASE_RESULT') { worker.terminal = true; worker.result = event.data; }
    if (event.type === 'FAULT_INTENT') intents.push(event);
    if (event.type === 'FAULT_APPLIED') applied.push(event);
    workers.set(event.workerNonce, worker);
  }
  if ([...workers.values()].some((worker) => !worker.terminal) || applied.length !== 1 || intents.length !== 1 ||
      applied[0].phase !== 'run' || intents[0].phase !== 'run' || applied[0].workerNonce !== intents[0].workerNonce ||
      applied[0].seq <= intents[0].seq || digest('fault-effect', applied[0].data) !== report.injection.effectDigest) throw new BreakError('CORRUPT_ARTIFACT');
  // Hashes establish byte integrity. These cross-record checks establish that
  // the mandatory lifecycle and oracle receipts actually accompany VALID.
  const phasesPath = `cases/${caseId}/phases.json`;
  if (!evidence.files.some((file) => file.path === phasesPath)) throw new BreakError('CORRUPT_ARTIFACT');
  type PhaseReceipt = { phase: string; workerNonce: string; eventCount: number; ok: boolean; reasonCodes: string[];
    exit: { code: number | null; signal: string | null; confirmed: boolean; natural: boolean } };
  const phases = await readJsonArtifact<PhaseReceipt[]>(directory, phasesPath, maxBytes);
  const expectedPhases = ['setup', 'run', 'recover', ...manifest.descriptor.checks.map(() => 'check')];
  if (!Array.isArray(phases) || phases.length !== expectedPhases.length || workers.size !== phases.length ||
      new Set(phases.map((phase) => phase.workerNonce)).size !== phases.length) throw new BreakError('CORRUPT_ARTIFACT');
  for (let index = 0; index < phases.length; index++) {
    const phase = phases[index];
    const worker = workers.get(phase.workerNonce);
    const terminal = worker?.result;
    if (!worker || !terminal || phase.workerNonce !== workerOrder[index] || phase.phase !== expectedPhases[index] || worker.phase !== phase.phase ||
        phase.eventCount !== worker.seq || phase.ok !== true || !Array.isArray(phase.reasonCodes) || phase.reasonCodes.length ||
        phase.exit?.code !== 0 || phase.exit?.signal !== null || phase.exit?.confirmed !== true || phase.exit?.natural !== true ||
        terminal.ok !== true || !Array.isArray(terminal.reasonCodes) || terminal.reasonCodes.length) throw new BreakError('CORRUPT_ARTIFACT');
    const fs = terminal.fsState as Record<string, JsonValue> | undefined;
    if (!fs || fs.activeOperations !== 0 || fs.openHandles !== 0 || !Array.isArray(fs.reasonCodes) || fs.reasonCodes.length ||
        fs.confirmedFaults !== (phase.phase === 'run' ? 1 : 0)) throw new BreakError('CORRUPT_ARTIFACT');
    if (phase.phase === 'setup' && terminal.seedDataDigest !== plan.fixture.seedDataDigest) throw new BreakError('CORRUPT_ARTIFACT');
    if (phase.phase === 'run') {
      const outcome = terminal.runOutcome as Record<string, JsonValue> | undefined;
      const error = outcome?.error as Record<string, JsonValue> | undefined;
      const code = outcome?.kind === 'threw' ? error?.code ?? null : null;
      const permitted = outcome?.kind === 'returned' ? manifest.descriptor.outcomePolicy.allowReturn
        : typeof code === 'string' && manifest.descriptor.outcomePolicy.allowedErrorCodes.includes(code);
      if (!outcome || outcome.kind !== report.appOutcome.kind || code !== report.appOutcome.code || permitted !== report.appOutcome.allowed) throw new BreakError('CORRUPT_ARTIFACT');
    }
    if (phase.phase === 'recover' && report.checks.some((check) => check.observationDigest !== terminal.observationDigest)) throw new BreakError('CORRUPT_ARTIFACT');
    if (phase.phase === 'check') {
      const check = terminal.check as Record<string, JsonValue> | undefined;
      if (!check || check.id !== report.checks[index - 3].id || check.status !== report.checks[index - 3].status) throw new BreakError('CORRUPT_ARTIFACT');
    }
  }
  const expectedTarget = plannedCase.target;
  if (canonical(applied[0].data.point) !== canonical(expectedTarget.point) || canonical(intents[0].data.point) !== canonical(expectedTarget.point) ||
      canonical(applied[0].data.profile) !== canonical(expectedTarget.profile) || canonical(intents[0].data.profile) !== canonical(expectedTarget.profile)) throw new BreakError('CORRUPT_ARTIFACT');
  const effect = applied[0].data.effect as Record<string, JsonValue>;
  const native = applied[0].data.nativeOutcome as Record<string, JsonValue>;
  if (!effect || !native || effect.kind !== expectedTarget.profile.kind) throw new BreakError('CORRUPT_ARTIFACT');
  if (expectedTarget.profile.kind === 'before-error') {
    if (effect.nativeDelegated !== false || native.kind !== 'not-called') throw new BreakError('CORRUPT_ARTIFACT');
  } else {
    const requested = expectedTarget.point.length!;
    const count = expectedTarget.profile.prefixBytes ?? Math.floor(requested / 2);
    if (count < 1 || count >= requested || effect.nativeDelegated !== true || effect.requestedBytes !== requested ||
        effect.prefixBytes !== count || effect.bytesWritten !== count || effect.dataDigest !== expectedTarget.point.dataDigest ||
        native.kind !== 'returned' || native.bytesWritten !== count) throw new BreakError('CORRUPT_ARTIFACT');
  }
  const records = events.filter((event) => event.phase === 'run' && event.type === 'EVENT' && event.data.kind === 'operation')
    .map((event) => event.data.record as unknown as SavedPlan['trace'][number]);
  if (canonical(records.slice(0, expectedTarget.prefix.length)) !== canonical(expectedTarget.prefix) ||
      canonical(records[expectedTarget.point.index - 1]?.point) !== canonical(expectedTarget.point)) throw new BreakError('CORRUPT_ARTIFACT');
  const initialPath = `cases/${caseId}/fixture.json`;
  if (!evidence.files.some((file) => file.path === initialPath)) throw new BreakError('CORRUPT_ARTIFACT');
  const initial = await readJsonArtifact<Record<string, unknown>>(directory, initialPath, maxBytes);
  sameDigest('fixture', initial);
  if (initial.digest !== plan.fixture.digest) throw new BreakError('CORRUPT_ARTIFACT');
  const recoveredPath = `cases/${caseId}/recovered.json`;
  if (!evidence.files.some((file) => file.path === recoveredPath)) throw new BreakError('CORRUPT_ARTIFACT');
  const recovered = await readJsonArtifact<Record<string, unknown>>(directory, recoveredPath, maxBytes);
  sameDigest('fixture', recovered);
  if (recovered.digest !== report.recoveredStateDigest) throw new BreakError('CORRUPT_ARTIFACT');
  return { manifest, plan, report, plannedCase };
}

export function validatePlan(plan: SavedPlan): void {
  try { validatePlanChecked(plan); } catch { throw new BreakError('CORRUPT_ARTIFACT'); }
}

export async function readCaseArtifact(directory: string, caseId: string, maxBytes?: number): ReturnType<typeof readCaseArtifactChecked> {
  try { return await readCaseArtifactChecked(directory, caseId, maxBytes); }
  catch (error) {
    if (error instanceof BreakError && error.reason === 'REPLAY_INCOMPATIBLE') throw error;
    throw new BreakError('CORRUPT_ARTIFACT');
  }
}
