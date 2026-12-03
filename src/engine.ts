import { lstat, readFile, readdir, statfs } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { release } from 'node:os';
import { BreakError, BudgetError, canonical, digest, reasonOf, sha256, type BudgetDiagnostic } from './core.js';
import { DEFAULT_LIMITS, validateLimits } from './config.js';
import { NODE_FS_CAPABILITIES, assertCapabilities } from './capabilities.js';
import { collectInputIdentity } from './identity.js';
import { runPhase } from './supervisor.js';
import { fixtureManifest, noLinks, WorkspaceOwner } from './workspace.js';
import { readCaseArtifact, readJsonArtifact, Recorder, validateCaseReport, validatePlan } from './recorder.js';
import type { AppOutcome, CommandOptions, CommandResult, ExecutionResult, JsonValue, Limits, PlanResult, ScenarioRef, Phase } from './types.js';
import type { CheckResult, FaultTarget, FixtureManifest, InputIdentity, OperationRecord, PhaseExecution, PhaseRequest, ScenarioDescriptor, WireEnvelope } from './internal.js';
import type { CaseReport, EnvironmentIdentity, PlannedCase, SavedPlan, Scope } from './model.js';

const EXCLUSIONS = ['direct filesystem calls outside the injected port', 'concurrent instrumented I/O',
  'scenario subprocesses and worker threads', 'external writers', 'power loss and storage durability',
  'network and database faults', 'branches visible only after injection'];
const OPERATIONS = ['open', 'readFile', 'write', 'sync', 'close', 'rename', 'unlink'];
const NODE_PATCHES = new Set<string>(NODE_FS_CAPABILITIES.environment.nodeVersions);
// Linux ext-family statfs magic observed on the qualification runners.
// Other backends need an explicit qualification extension before fault trials.
const FILESYSTEM_TYPES = new Set<number>(NODE_FS_CAPABILITIES.environment.filesystemTypes);
const INTERNAL = new Set(['HARNESS_ERROR', 'IPC_ERROR', 'RECORDER_ERROR', 'CORRUPT_ARTIFACT', 'CLEANUP_FAILED']);
const INVALID = new Set(['TRACE_DRIFT', 'UNSUPPORTED_CAPABILITY', 'UNSUPPORTED_CONCURRENCY', 'LEAKED_RESOURCE', 'CONFIG_INVALID', 'INPUT_DRIFT', 'FIXTURE_DRIFT']);
const unique = (values: string[]): string[] => [...new Set(values)];
type Options = CommandOptions & { discover?: boolean; planPath?: string; regressionOf?: { caseId: string; artifactDir: string }; caseId?: string; artifactDir?: string };
type Original = Awaited<ReturnType<typeof readCaseArtifact>>;

interface Context {
  options: Options; ref: ScenarioRef; owner: WorkspaceOwner; recorder: Recorder; limits: Limits;
  started: number; deadline: number; descriptor: ScenarioDescriptor; descriptorDigest: string;
  inputs: InputIdentity; environment: EnvironmentIdentity; checksDigest: string; workload: boolean;
  diagnostics: BudgetDiagnostic[];
}
interface Trial {
  id: string; root: string; seedData: JsonValue; fixture?: FixtureManifest; recovered?: FixtureManifest;
  observation?: JsonValue; outcome?: AppOutcome; checks: CheckResult[]; phases: PhaseExecution[];
  reasons: string[]; trace: OperationRecord[]; runEvents: WireEnvelope[]; clean: boolean;
}

function scope(environment: EnvironmentIdentity): Scope {
  return { adapterId: environment.adapterId, adapterVersion: environment.adapterVersion,
    platform: `${environment.platform}-${environment.arch}`, nodeVersion: environment.nodeVersion,
    operations: OPERATIONS, exclusions: EXCLUSIONS };
}

async function environmentIdentity(directory: string): Promise<EnvironmentIdentity> {
  const packageRoot = fileURLToPath(new URL('../', import.meta.url));
  const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')) as { version: string; dependencies: { tsx: string } };
  const source = dirname(fileURLToPath(import.meta.url));
  const names = (await readdir(source)).filter((name) => name.endsWith('.js') || name.endsWith('.ts') && !name.endsWith('.d.ts')).sort();
  const files = [];
  for (const name of names) files.push({ path: name, sha256: sha256(await readFile(join(source, name))) });
  const fs = await statfs(directory);
  return { engineVersion: pkg.version, engineDigest: digest('engine', files), adapterId: NODE_FS_CAPABILITIES.id, adapterVersion: NODE_FS_CAPABILITIES.version,
    loaderVersion: pkg.dependencies.tsx, nodeVersion: process.version, platform: process.platform,
    arch: process.arch, osRelease: release(), filesystemType: fs.type };
}

function alive(context: Context): void {
  if (context.options.signal?.aborted) throw new BreakError('CANCELLED');
  if (Date.now() >= context.deadline) throw new BudgetError('maxCampaignMs', context.limits.maxCampaignMs, Date.now() - context.started);
}

async function unchanged(context: Context): Promise<void> {
  const current = await collectInputIdentity(context.descriptor.inputs, context.ref, { signal: context.options.signal, deadline: context.deadline });
  if (current.inputDigest !== context.inputs.inputDigest || current.oracleDigest !== context.inputs.oracleDigest) throw new BreakError('INPUT_DRIFT');
}

async function executePhase(context: Context, trial: Trial, phase: Phase, extra: Partial<PhaseRequest> = {}): Promise<PhaseExecution> {
  alive(context);
  await unchanged(context);
  const capacity = context.recorder.workspaceCapacity(trial.id);
  if (capacity < 1) throw new BreakError('BUDGET_EXCEEDED');
  const limits = { ...context.limits, maxWorkspaceBytes: capacity };
  await context.owner.setTerminated(trial.id, false);
  const result = await runPhase({
    request: { campaignId: context.owner.campaignId, caseId: trial.id, phase, scenario: context.ref,
      root: trial.root, limits, expectedDescriptorDigest: context.descriptorDigest,
      seedData: trial.seedData, captureRawErrors: context.options.capture?.rawErrors === true, ...extra },
    signal: context.options.signal, deadline: context.deadline, captureOutput: context.options.capture?.output === true,
    onEvent: async (event) => {
      if (event.type === 'EVENT' && typeof event.data.workspaceBytes === 'number') context.recorder.setWorkspaceBytes(trial.id, event.data.workspaceBytes);
      await context.recorder.append(trial.id, event);
    },
  });
  trial.phases.push(result);
  trial.reasons.push(...result.reasonCodes);
  await context.owner.setTerminated(trial.id, result.exit.confirmed);
  if (result.output && context.options.capture?.output) {
    await context.recorder.writeJson(`cases/${trial.id}/output-${trial.phases.length}.json`, result.output);
  }
  await unchanged(context);
  return result;
}

async function snapshots(context: Context, trial: Trial, manifest: FixtureManifest, label: string): Promise<void> {
  if (!context.options.capture?.snapshots) return;
  for (const entry of manifest.entries) {
    if (entry.type !== 'file') continue;
    await noLinks(join(trial.root, entry.path));
    const bytes = await readFile(join(trial.root, entry.path));
    if (sha256(bytes) !== entry.sha256) throw new BreakError('FIXTURE_DRIFT');
    await context.recorder.writeBytes(`cases/${trial.id}/snapshots/${label}/${entry.path}`, bytes);
  }
}

async function runTrial(context: Context, id: string, target?: FaultTarget, fixture?: FixtureManifest): Promise<Trial> {
  context.workload = true;
  // Baseline identity gives a lower bound for the next independent workspace.
  // Refuse admission before creating a root or invoking setup when it cannot fit.
  if (fixture) context.recorder.assertWorkspaceFits(fixture.totalBytes);
  const root = await context.owner.createRoot(id);
  const trial: Trial = { id, root, seedData: null, checks: context.descriptor.checks.map((checkId) => ({ id: checkId, status: 'NOT_RUN' })),
    phases: [], reasons: [], trace: [], runEvents: [], clean: false };
  try {
    const setup = await executePhase(context, trial, 'setup');
    if (!setup.ok || setup.payload?.seedData === undefined) return trial;
    trial.seedData = setup.payload.seedData;
    trial.fixture = await fixtureManifest(root, trial.seedData, context.limits, true);
    context.recorder.setWorkspaceBytes(id, trial.fixture.totalBytes);
    await context.recorder.writeJson(`cases/${id}/fixture.json`, trial.fixture);
    if (fixture && fixture.digest !== trial.fixture.digest) throw new BreakError('FIXTURE_DRIFT');
    await snapshots(context, trial, trial.fixture, 'initial');
    if (target) await context.recorder.writeJson(`cases/${id}/target.json`, target);
    const run = await executePhase(context, trial, 'run', target ? { target } : {});
    trial.runEvents = run.events;
    trial.trace = run.events.filter((event) => event.type === 'EVENT' && event.data.kind === 'operation')
      .map((event) => event.data.record as unknown as OperationRecord);
    trial.outcome = run.payload?.runOutcome;
    if (!run.ok || !trial.outcome) return trial;
    const afterRun = await fixtureManifest(root, trial.seedData, context.limits);
    context.recorder.setWorkspaceBytes(id, afterRun.totalBytes);
    // No copy/restore/retry occurs here. Recovery sees exactly the mutated root.
    const recovery = await executePhase(context, trial, 'recover', { runOutcome: trial.outcome });
    if (!recovery.ok || recovery.payload?.observation === undefined) { trial.reasons.push('RECOVERY_FAILED'); return trial; }
    trial.observation = recovery.payload.observation;
    trial.recovered = await fixtureManifest(root, trial.seedData, context.limits);
    context.recorder.setWorkspaceBytes(id, trial.recovered.totalBytes);
    await context.recorder.writeJson(`cases/${id}/recovered.json`, trial.recovered);
    await snapshots(context, trial, trial.recovered, 'recovered');
    for (let index = 0; index < trial.checks.length; index++) {
      const check = await executePhase(context, trial, 'check', { checkId: trial.checks[index].id,
        observation: trial.observation, runOutcome: trial.outcome });
      if (!check.ok || !check.payload?.check) return trial;
      if (check.payload.check.id !== trial.checks[index].id) throw new BreakError('IPC_ERROR');
      trial.checks[index] = check.payload.check;
      const state = await fixtureManifest(root, trial.seedData, context.limits);
      if (state.digest !== trial.recovered.digest) throw new BreakError('UNSUPPORTED_CAPABILITY', 'A check modified recovered state');
    }
    trial.clean = trial.phases.every((phase) => phase.ok && phase.exit.confirmed && phase.exit.natural && phase.exit.code === 0) && trial.reasons.length === 0;
  } catch (error) {
    trial.reasons.push(reasonOf(error));
    if (error instanceof BudgetError) context.diagnostics.push({...error.diagnostic, caseId:id});
  }
  finally {
    trial.reasons = unique(trial.reasons);
    try {
      await context.recorder.writeJson(`cases/${id}/phases.json`, trial.phases.map((phase) => ({ ok: phase.ok, reasonCodes: phase.reasonCodes,
        phase: phase.events[0]?.phase ?? null, workerNonce: phase.events[0]?.workerNonce ?? null, eventCount: phase.events.length,
        exit: phase.exit, ...(phase.duration ? { duration: phase.duration } : {}), ...(phase.diagnostics ? { diagnostics: phase.diagnostics } : {}) })));
      await context.recorder.finalizeJournal(id);
    } catch (error) { trial.reasons = unique([...trial.reasons, reasonOf(error)]); trial.clean = false; }
  }
  return trial;
}

function baselinePassed(trial: Trial): boolean {
  return trial.clean && trial.outcome?.kind === 'returned' && trial.checks.every((check) => check.status === 'PASSED') && !!trial.fixture;
}

async function cleanup(context: Context, trial: Trial): Promise<void> {
  await context.owner.cleanup(trial.id);
  context.recorder.releaseWorkspace(trial.id);
}

async function discover(context: Context): Promise<SavedPlan> {
  const first = await runTrial(context, 'baseline-1');
  await context.recorder.sealCase(first.id, first.clean);
  if (!baselinePassed(first)) throw new BreakError(first.reasons[0] ?? 'BASELINE_FAILED');
  await cleanup(context, first);
  const second = await runTrial(context, 'baseline-2', undefined, first.fixture);
  await context.recorder.sealCase(second.id, second.clean);
  if (!baselinePassed(second)) throw new BreakError(second.reasons[0] === 'FIXTURE_DRIFT' ? 'BASELINE_UNSTABLE' : second.reasons[0] ?? 'BASELINE_FAILED');
  if (canonical(first.trace) !== canonical(second.trace) || first.fixture!.digest !== second.fixture!.digest) throw new BreakError('BASELINE_UNSTABLE');
  await cleanup(context, second);
  const cases: PlannedCase[] = [];
  const notApplicable: SavedPlan['notApplicable'] = [];
  const counts = new Map(context.descriptor.faultProfiles.map((profile) => [profile.id, 0]));
  const points = new Set<number>();
  for (const record of first.trace) {
    const point = record.point;
    for (const profile of [...context.descriptor.faultProfiles].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
      if (point.operation !== profile.operation || profile.target?.path !== undefined && profile.target.path !== point.path) continue;
      const n = point.length ?? 0;
      if (profile.kind !== 'before-error' && (n < 2 || (profile.prefixBytes ?? Math.floor(n / 2)) >= n)) {
        notApplicable.push({ profileId: profile.id, pointIndex: point.index, reason: 'REQUEST_TOO_SMALL' }); continue;
      }
      if (profile.kind === 'before-error' && profile.operation === 'open' && profile.code === 'ENOSPC' && point.flags !== 'w' && point.flags !== 'wx') {
        notApplicable.push({ profileId: profile.id, pointIndex: point.index, reason: 'OPEN_FLAGS_INELIGIBLE' }); continue;
      }
      points.add(point.index);
      if (points.size > context.limits.maxPoints) throw new BudgetError('maxPoints', context.limits.maxPoints, points.size, 'PLAN_LIMIT');
      if (cases.length + 1 > context.limits.maxCases) throw new BudgetError('maxCases', context.limits.maxCases, cases.length + 1, 'PLAN_LIMIT');
      counts.set(profile.id, counts.get(profile.id)! + 1);
      const target = { point, profile, prefix: first.trace.slice(0, point.index - 1) };
      cases.push({ id: `case-${digest('case-id', { point, profile }).slice(0, 24)}`, target,
        targetFingerprint: digest('target', point), prefixDigest: digest('prefix', target.prefix) });
    }
  }
  await context.recorder.writeJson('discovery.json', { requiredProfiles: [...counts].map(([id, targets]) => ({ id, targets })), notApplicable });
  if (cases.length === 0 || [...counts.values()].some((count) => count === 0)) throw new BreakError('NO_ELIGIBLE_POINTS');
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new BreakError('HARNESS_ERROR');
  const projectRoot = resolve(dirname(context.ref.modulePath), context.descriptor.inputs.projectRoot);
  const value = { schemaVersion: '1.0.0' as const, descriptorDigest: context.descriptorDigest, environment: context.environment,
    scenario: { modulePath: relative(projectRoot, context.ref.modulePath).split(sep).join('/'), exportName: context.ref.exportName ?? 'default' },
    inputs: context.inputs, checksDigest: context.checksDigest, fixture: first.fixture!, trace: first.trace, cases, notApplicable };
  const plan: SavedPlan = { ...value, digest: digest('plan', value) };
  validatePlan(plan);
  await context.recorder.writeJson('plan.json', plan);
  return plan;
}

function allowed(context: Context, outcome: AppOutcome): boolean {
  return outcome.kind === 'returned' ? context.descriptor.outcomePolicy.allowReturn
    : typeof outcome.error.code === 'string' && context.descriptor.outcomePolicy.allowedErrorCodes.includes(outcome.error.code);
}

async function reportCase(context: Context, plan: SavedPlan, item: PlannedCase, trial: Trial): Promise<CaseReport> {
  const applied = trial.runEvents.filter((event) => event.type === 'FAULT_APPLIED');
  const intent = trial.runEvents.filter((event) => event.type === 'FAULT_INTENT');
  const reasons = [...trial.reasons];
  const allPhases = trial.phases.flatMap((phase) => phase.events);
  if (allPhases.some((event) => (event.type === 'FAULT_APPLIED' || event.type === 'FAULT_INTENT') && event.phase !== 'run') || applied.length > 1 || intent.length > 1) reasons.push('HARNESS_ERROR');
  const lifecycleClean = trial.clean && reasons.length === 0 && trial.recovered !== undefined;
  const manifest = await context.recorder.sealCase(item.id, lifecycleClean && !context.recorder.failed);
  const eligible = lifecycleClean && applied.length === 1 && intent.length === 1 && trial.outcome !== undefined;
  const outcomeAllowed = trial.outcome ? allowed(context, trial.outcome) : null;
  const badChecks = trial.checks.some((check) => check.status === 'FAILED');
  let caseStatus: CaseReport['caseStatus'] = 'INCONCLUSIVE';
  let validity: CaseReport['validity'] = reasons.some((reason) => INVALID.has(reason)) ? 'INVALID' : 'INCONCLUSIVE';
  if (eligible) {
    validity = 'VALID';
    caseStatus = outcomeAllowed && !badChecks ? 'RESISTED' : 'VIOLATED';
    if (!outcomeAllowed) reasons.push('APP_OUTCOME_REJECTED');
    if (badChecks) reasons.push('CHECK_FAILED');
  } else if (lifecycleClean && applied.length === 0 && intent.length === 0) {
    validity = 'INVALID'; caseStatus = 'NOT_EXERCISED'; reasons.push('FAULT_NOT_REACHED');
  }
  const observationDigest = trial.observation === undefined ? null : digest('observation', trial.observation);
  const report: CaseReport = {
    schemaVersion: '1.0.0', caseId: item.id, caseStatus, validity, reasonCodes: unique(reasons),
    identity: { scenarioId: context.descriptor.id, scenarioVersion: context.descriptor.version, planDigest: plan.digest,
      fixtureDigest: trial.fixture?.digest ?? plan.fixture.digest, inputsDigest: context.inputs.inputDigest,
      checksDigest: context.checksDigest, targetFingerprint: item.targetFingerprint },
    appOutcome: { kind: trial.outcome?.kind ?? 'not_completed', code: trial.outcome?.kind === 'threw' ? trial.outcome.error.code ?? null : null, allowed: outcomeAllowed },
    injection: { profileId: item.target.profile.id, kind: item.target.profile.kind, phase: 'run', confirmedCount: applied.length,
      state: applied.length === 1 ? 'CONFIRMED' : intent.length ? 'UNCERTAIN' : lifecycleClean ? 'NOT_REACHED' : 'NOT_STARTED',
      effectDigest: applied.length === 1 ? digest('fault-effect', applied[0].data) : null },
    checks: trial.checks.map((check) => ({ id: check.id, status: check.status, observationDigest: check.status === 'NOT_RUN' ? null : observationDigest })),
    lifecycle: { status: lifecycleClean ? 'CLEAN' : validity === 'INVALID' ? 'INVALID' : 'INCOMPLETE',
      workersTerminated: trial.phases.every((phase) => phase.exit.confirmed),
      activeOperations: trial.phases.reduce((sum, phase) => sum + (phase.payload?.fsState?.activeOperations ?? 0), 0),
      openHandles: trial.phases.reduce((sum, phase) => sum + (phase.payload?.fsState?.openHandles ?? 0), 0) },
    evidence: { complete: manifest.complete, manifestDigest: manifest.digest }, scope: scope(context.environment),
    replayComparison: 'NOT_REQUESTED', regressionComparison: 'NOT_REQUESTED', recoveredStateDigest: trial.recovered?.digest ?? null,
  };
  validateCaseReport(report, context.descriptor.checks);
  await context.recorder.writeJson(`cases/${item.id}/report.json`, report);
  return report;
}

function exitCode(reasons: string[], preflight: boolean): 2 | 3 | 4 | 130 {
  if (reasons.includes('CANCELLED')) return 130;
  if (reasons.some((reason) => INTERNAL.has(reason))) return 4;
  const incompatible = ['CONFIG_INVALID', 'UNSUPPORTED_CAPABILITY', 'UNSUPPORTED_ENVIRONMENT', 'INPUT_DRIFT', 'REPLAY_INCOMPATIBLE', 'REGRESSION_NOT_COMPARABLE'];
  return preflight && reasons.some((reason) => incompatible.includes(reason)) ? 2 : 3;
}

export function aggregateCampaignResult(command: 'run' | 'replay', reports: CaseReport[], required: number, reasons: string[], preflight = false): ExecutionResult {
  const causes = unique([...reasons, ...reports.flatMap((report) => report.reasonCodes)]);
  const complete = required > 0 && reports.length === required && reports.every((report) => report.validity === 'VALID') &&
    !causes.some((reason) => reason !== 'CHECK_FAILED' && reason !== 'APP_OUTCOME_REJECTED');
  const failed = reports.some((report) => report.caseStatus === 'VIOLATED');
  const cancelled = causes.includes('CANCELLED');
  const code = complete ? failed ? 1 : 0 : exitCode(causes, preflight);
  return { schemaVersion: '1.0.0', command, commandStatus: cancelled ? 'CANCELLED' : complete && !failed ? 'SUCCEEDED' : 'FAILED',
    recommendedExitCode: code, reasonCodes: causes,
    campaign: { status: cancelled ? 'CANCELLED' : complete ? 'COMPLETED' : code === 2 ? 'INVALID' : 'INCOMPLETE',
      verdict: complete ? failed ? 'FAIL' : 'PASS' : 'INCONCLUSIVE', requiredCases: required,
      completedCases: reports.filter((report) => report.validity === 'VALID').length },
    cases: reports.map((report) => ({ id: report.caseId, caseStatus: report.caseStatus, validity: report.validity, reasonCodes: report.reasonCodes })) };
}

async function execute(command: 'plan' | 'run' | 'replay', options: Options): Promise<CommandResult> {
  const started = Date.now();
  let context: Context | undefined;
  let owner: WorkspaceOwner | undefined;
  let recorder: Recorder | undefined;
  let plan: SavedPlan | undefined;
  let original: Original | undefined;
  const reports: CaseReport[] = [];
  const reasons: string[] = [];
  const diagnostics: BudgetDiagnostic[] = [];
  let result: CommandResult;
  let required = 0;
  try {
    if (!options || typeof options !== 'object' || !options.scenario || typeof options.scenario.modulePath !== 'string' ||
        !options.scenario.modulePath || (options.scenario.exportName !== undefined && typeof options.scenario.exportName !== 'string')) throw new BreakError('CONFIG_INVALID');
    if (options.signal?.aborted) throw new BreakError('CANCELLED');
    assertCapabilities(NODE_FS_CAPABILITIES);
    if (process.platform !== 'linux' || process.arch !== 'x64' || !NODE_PATCHES.has(process.version)) throw new BreakError('UNSUPPORTED_ENVIRONMENT');
    let limits = validateLimits(options.limits);
    if (options.capture && Object.entries(options.capture).some(([key, value]) => !['output', 'rawErrors', 'snapshots'].includes(key) || typeof value !== 'boolean')) throw new BreakError('CONFIG_INVALID');
    const ref: ScenarioRef = { modulePath: resolve(options.scenario.modulePath), ...(options.scenario.exportName ? { exportName: options.scenario.exportName } : {}) };
    if (!['.ts', '.js', '.mjs'].includes(extname(ref.modulePath))) throw new BreakError('UNSUPPORTED_CAPABILITY');
    try {
      await noLinks(ref.modulePath);
      if (!(await lstat(ref.modulePath)).isFile()) throw new BreakError('CONFIG_INVALID');
    } catch (error) { if (error instanceof BreakError) throw error; throw new BreakError('CONFIG_INVALID'); }
    const moduleBefore = sha256(await readFile(ref.modulePath));
    if (command === 'replay' || options.regressionOf) {
      const source = command === 'replay' ? { caseId: options.caseId!, artifactDir: options.artifactDir! } : options.regressionOf!;
      if (typeof source.caseId !== 'string' || typeof source.artifactDir !== 'string') throw new BreakError('CONFIG_INVALID');
      original = await readCaseArtifact(resolve(source.artifactDir), source.caseId, limits.maxArtifactBytesPerCampaign);
      if (options.regressionOf && original.report.caseStatus !== 'VIOLATED') throw new BreakError('REGRESSION_NOT_COMPARABLE');
    }
    owner = await WorkspaceOwner.create(options.campaignDir);
    recorder = new Recorder(owner.directory, limits);
    if (!FILESYSTEM_TYPES.has((await statfs(owner.directory)).type)) throw new BreakError('UNSUPPORTED_ENVIRONMENT');
    const load = await runPhase({ request: { campaignId: owner.campaignId, caseId: 'preflight', phase: 'load', scenario: ref,
      root: join(owner.directory, '_workspaces'), limits, captureRawErrors: options.capture?.rawErrors === true },
      signal: options.signal, deadline: started + limits.maxCampaignMs, captureOutput: options.capture?.output === true,
      onEvent: (event) => recorder!.append('preflight', event) });
    for (const diagnostic of load.diagnostics ?? []) {
      if (diagnostic.dimension !== undefined && diagnostic.limit !== undefined && diagnostic.observed !== undefined) diagnostics.push({
        ...diagnostic, dimension:diagnostic.dimension, limit:diagnostic.limit, observed:diagnostic.observed, caseId:'preflight'});
    }
    await recorder.writeJson('cases/preflight/phases.json', [{phase:'load', ok:load.ok, reasonCodes:load.reasonCodes,
      exit:load.exit, diagnostics:load.diagnostics??[], duration:load.duration??null}]);
    if (load.output && options.capture?.output) await recorder.writeJson('cases/preflight/output.json', load.output);
    await recorder.finalizeJournal('preflight');
    if (!load.ok || !load.payload?.descriptor) throw new BreakError(load.reasonCodes[0] ?? 'HARNESS_ERROR');
    if (sha256(await readFile(ref.modulePath)) !== moduleBefore) throw new BreakError('INPUT_DRIFT');
    const descriptor = load.payload.descriptor;
    limits = validateLimits(options.limits, descriptor.limits);
    recorder.limits = limits;
    const inputs = await collectInputIdentity(descriptor.inputs, ref, { signal: options.signal, deadline: started + limits.maxCampaignMs });
    const environment = await environmentIdentity(owner.directory);
    if (!FILESYSTEM_TYPES.has(environment.filesystemType)) throw new BreakError('UNSUPPORTED_ENVIRONMENT');
    context = { options, ref, owner, recorder, limits, started, deadline: started + limits.maxCampaignMs, descriptor,
      descriptorDigest: digest('descriptor', descriptor), inputs, environment,
      checksDigest: digest('checks', { oracleDigest: inputs.oracleDigest, checks: descriptor.checks, outcomePolicy: descriptor.outcomePolicy }), workload: false, diagnostics };
    alive(context);
    await recorder.writeJson('inputs.json', inputs);
    await recorder.writeJson('environment.json', environment);
    if (command === 'plan' && !options.discover) {
      result = { schemaVersion: '1.0.0', command: 'plan', commandStatus: 'SUCCEEDED', recommendedExitCode: 0, reasonCodes: [],
        plan: { kind: 'STATIC', scenarioId: descriptor.id, scenarioVersion: descriptor.version, descriptorDigest: context.descriptorDigest,
          profiles: descriptor.faultProfiles, checks: descriptor.checks, scope: scope(environment) } };
    } else {
      if (command === 'replay') {
        if (!original || canonical(original.plan.environment) !== canonical(environment) || original.plan.inputs.inputDigest !== inputs.inputDigest ||
            original.plan.checksDigest !== context.checksDigest || original.plan.descriptorDigest !== context.descriptorDigest ||
            original.plan.scenario.exportName !== (ref.exportName ?? 'default')) throw new BreakError('REPLAY_INCOMPATIBLE');
        plan = original.plan;
        await recorder.writeJson('plan.json', plan);
      } else {
        plan = await discover(context);
        if (options.planPath) {
          const savedPath = resolve(options.planPath);
          const saved = await readJsonArtifact<SavedPlan>(dirname(savedPath), basename(savedPath), limits.maxArtifactBytesPerCampaign);
          validatePlan(saved);
          if (saved.digest !== plan.digest) throw new BreakError('INPUT_DRIFT');
        }
      }
      if (command === 'plan') {
        result = { schemaVersion: '1.0.0', command: 'plan', commandStatus: 'SUCCEEDED', recommendedExitCode: 0, reasonCodes: [],
          plan: { kind: 'DISCOVERED', scenarioId: descriptor.id, scenarioVersion: descriptor.version, descriptorDigest: context.descriptorDigest,
            profiles: descriptor.faultProfiles, checks: descriptor.checks, scope: scope(environment), planPath: join(owner.directory, 'plan.json'),
            planDigest: plan.digest, requiredCases: plan.cases.length } };
      } else {
        const selected = command === 'replay' ? [original!.plannedCase] : plan.cases;
        required = selected.length;
        let regressionCase: PlannedCase | undefined;
        if (options.regressionOf) {
          const matches = selected.filter((item) => item.targetFingerprint === original!.plannedCase.targetFingerprint &&
            canonical(item.target.profile) === canonical(original!.plannedCase.target.profile));
          if (matches.length !== 1 || plan.fixture.digest !== original!.plan.fixture.digest || plan.checksDigest !== original!.plan.checksDigest) {
            throw new BreakError('REGRESSION_NOT_COMPARABLE');
          }
          regressionCase = matches[0];
        }
        for (const item of selected) {
          alive(context);
          const trial = await runTrial(context, item.id, item.target, plan.fixture);
          const report = await reportCase(context, plan, item, trial);
          reports.push(report);
          if (command === 'replay') {
            const old = original!.report;
            const match = report.validity === 'VALID' && report.recoveredStateDigest !== null && report.recoveredStateDigest === old.recoveredStateDigest &&
              report.appOutcome.kind === old.appOutcome.kind && report.appOutcome.code === old.appOutcome.code &&
              canonical(report.checks.map(({ id, status }) => ({ id, status }))) === canonical(old.checks.map(({ id, status }) => ({ id, status })));
            report.replayComparison = match ? 'MATCH' : 'DIVERGED';
            if (!match) report.reasonCodes = unique([...report.reasonCodes, 'REPLAY_RESULT_DIVERGED']);
          }
          if (regressionCase?.id === item.id) {
            const comparable = report.validity === 'VALID' && report.injection.effectDigest === original!.report.injection.effectDigest;
            report.regressionComparison = comparable ? 'COMPARABLE' : 'NOT_COMPARABLE';
            if (!comparable) report.reasonCodes = unique([...report.reasonCodes, 'REGRESSION_NOT_COMPARABLE']);
          }
          await recorder.writeJson(`cases/${item.id}/report.json`, report);
          if (report.caseStatus === 'RESISTED' && !report.reasonCodes.length) await cleanup(context, trial);
          if (!trial.clean || trial.reasons.some((reason) => INTERNAL.has(reason) || ['CANCELLED', 'BUDGET_EXCEEDED', 'STOP_UNCONFIRMED'].includes(reason))) break;
        }
        result = aggregateCampaignResult(command, reports, required, reasons);
      }
    }
  } catch (error) {
    reasons.push(reasonOf(error));
    if (options?.regressionOf && reasonOf(error) === 'NO_ELIGIBLE_POINTS') reasons.push('REGRESSION_NOT_COMPARABLE');
    if (error instanceof BudgetError) diagnostics.push(error.diagnostic);
    if (options?.signal?.aborted) reasons.push('CANCELLED');
    if (command === 'plan') {
      const codes = unique(reasons);
      result = { schemaVersion: '1.0.0', command: 'plan', commandStatus: codes.includes('CANCELLED') ? 'CANCELLED' : 'FAILED',
        recommendedExitCode: exitCode(codes, !context?.workload), reasonCodes: codes };
    } else result = aggregateCampaignResult(command, reports, required, reasons, !context?.workload);
  }
  function observeTermination(current: CommandResult): CommandResult {
    const late = options?.signal?.aborted ? ['CANCELLED'] : [];
    if (context && Date.now() >= context.deadline) {
      late.push('BUDGET_EXCEEDED');
      if (!diagnostics.some(item => item.dimension === 'maxCampaignMs')) diagnostics.push({reason:'BUDGET_EXCEEDED',
        dimension:'maxCampaignMs', limit:context.limits.maxCampaignMs, observed:Date.now()-started});
    }
    const causes = unique([...current.reasonCodes, ...late]);
    if (canonical(causes) === canonical(current.reasonCodes)) return current;
    if (command === 'plan') return { schemaVersion: '1.0.0', command, commandStatus: causes.includes('CANCELLED') ? 'CANCELLED' : 'FAILED',
      recommendedExitCode: exitCode(causes, false), reasonCodes: causes };
    return aggregateCampaignResult(command, reports, required, causes);
  }
  result = observeTermination(result);
  if (owner && recorder) {
    try {
      // The recorder stages metadata and samples this synchronous snapshot
      // immediately before its single publishing rename. Cancellation after
      // that commit point belongs to an already completed operation.
      await recorder.finish(() => {
        result = observeTermination(result);
        result.artifactManifest = join(owner.directory, 'manifest.json');
        return { schemaVersion: '1.0.0', kind: 'campaign', campaignId: owner.campaignId,
          complete: result.command === 'plan' ? result.commandStatus === 'SUCCEEDED' : result.campaign?.status === 'COMPLETED',
          descriptor: context?.descriptor ?? null, environment: context?.environment ?? null, inputs: context?.inputs ?? null,
          planDigest: plan?.digest ?? null, diagnostics: [...diagnostics, ...recorder.diagnostics], result };
      });
    } catch (error) {
      const causes = unique([...observeTermination(result).reasonCodes, reasonOf(error)]);
      delete result.artifactManifest;
      if (command === 'plan') result = { schemaVersion: '1.0.0', command, commandStatus: causes.includes('CANCELLED') ? 'CANCELLED' : 'FAILED', recommendedExitCode: exitCode(causes, false), reasonCodes: causes };
      else result = aggregateCampaignResult(command, reports, required, causes);
      try { await recorder.writeJson('diagnostic.json', {...result, diagnostics:[...diagnostics,...recorder.diagnostics]}, true); } catch { /* No durable receipt can be promised here. */ }
    }
  }
  return result;
}

export async function plan(options: CommandOptions & { discover?: boolean }): Promise<PlanResult> {
  return await execute('plan', options) as PlanResult;
}
export async function run(options: CommandOptions & { planPath?: string; regressionOf?: { caseId: string; artifactDir: string } }): Promise<ExecutionResult> {
  return await execute('run', options) as ExecutionResult;
}
export async function replay(options: CommandOptions & { caseId: string; artifactDir: string }): Promise<ExecutionResult> {
  return await execute('replay', options) as ExecutionResult;
}
