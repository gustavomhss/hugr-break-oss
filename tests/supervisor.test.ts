import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { appendFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { BreakError, digest } from '../src/core.js';
import { DEFAULT_LIMITS } from '../src/config.js';
import { aggregateCampaignResult } from '../src/engine.js';
import { runPhase } from '../src/supervisor.js';
import type { OperationRecord, PhaseExecution, PhaseOptions, PhaseRequest, ScenarioDescriptor, WireEnvelope } from '../src/internal.js';
import type { Limits, Phase } from '../src/types.js';

// CI builds dist/ first. The host calls the source supervisor through tsx; every
// target still uses the emitted, separate dist/worker.js process.
const scenarioPath = fileURLToPath(new URL('./fixtures/worker-scenario.mjs', import.meta.url));
const typescriptPath = fileURLToPath(new URL('./fixtures/worker-typescript.ts', import.meta.url));
const roots: string[] = [];
const retainedRoots = new Set<string>();
const originalEnv = { ...process.env };
const originalExit = process.exit;

afterEach(async () => {
  for (const name of ['BREAK_WORKER_MODE', 'BREAK_WORKER_MARKER', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_V8_COVERAGE', 'TSX_TSCONFIG_PATH']) {
    if (originalEnv[name] === undefined) delete process.env[name]; else process.env[name] = originalEnv[name];
  }
  await Promise.all(roots.splice(0).filter((root) => !retainedRoots.has(root)).map((root) => rm(root, { recursive: true, force: true })));
  assert.equal(process.exit, originalExit, 'the worker exit guard never changes the SDK host');
});

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'break-supervisor-'));
  roots.push(directory);
  return directory;
}

function request(phase: Phase, directory: string, options: Partial<PhaseRequest> = {}): PhaseRequest {
  return {
    campaignId: 'supervisor-test', caseId: 'phase-test', phase,
    scenario: { modulePath: scenarioPath }, root: directory,
    limits: { ...DEFAULT_LIMITS, maxImportMs: 5_000, maxPhaseMs: 8_000 }, ...options,
  };
}

async function execute(value: PhaseRequest, options: Partial<Omit<PhaseOptions, 'request'>> = {}): Promise<PhaseExecution> {
  const result = await runPhase({ request: value, deadline: Date.now() + 15_000, ...options });
  if (!result.exit.confirmed) retainedRoots.add(value.root);
  return result;
}

async function load(directory: string): Promise<ScenarioDescriptor> {
  const result = await execute(request('load', directory));
  assert.equal(result.ok, true, JSON.stringify(result.reasonCodes));
  assert.ok(result.payload?.descriptor);
  return result.payload.descriptor;
}

function phaseRequest(phase: Phase, directory: string, description: ScenarioDescriptor, extra: Partial<PhaseRequest> = {}): PhaseRequest {
  return request(phase, directory, {
    expectedDescriptorDigest: digest('descriptor', description), seedData: { initial: 'before' },
    ...(['recover', 'check'].includes(phase) ? { runOutcome: { kind: 'returned' as const } } : {}),
    ...(phase === 'check' ? { observation: { value: { after: true }, volatile: null, pid: -1 }, checkId: 'second' } : {}),
    ...extra,
  });
}

function pid(result: PhaseExecution): number {
  const ready = result.events.find((event) => event.type === 'READY');
  assert.equal(typeof ready?.data.pid, 'number');
  return ready!.data.pid as number;
}

describe('supervised workers (runtime evidence is produced only when CI executes these tests)', { concurrency: 1 }, () => {
  it('loads native ESM, named exports and pinned-loader TypeScript without importing the scenario in the host', async () => {
    const directory = await root();
    const host = globalThis as typeof globalThis & { __breakWorkerImportMarker?: number };
    const before = host.__breakWorkerImportMarker;
    const mjs = await execute(request('load', directory));
    const named = await execute(request('load', directory, { scenario: { modulePath: scenarioPath, exportName: 'alternative' } }));
    const ts = await execute(request('load', directory, { scenario: { modulePath: typescriptPath } }));
    const jsPath = join(directory, 'native.js');
    await writeFile(join(directory, 'package.json'), '{"type":"module"}\n');
    await writeFile(jsPath, `export { default } from ${JSON.stringify(new URL('./fixtures/worker-scenario.mjs', import.meta.url).href)};\n`);
    const js = await execute(request('load', directory, { scenario: { modulePath: jsPath } }));
    for (const result of [mjs, named, ts, js]) {
      assert.equal(result.ok, true, JSON.stringify(result.reasonCodes));
      assert.equal(result.exit.confirmed, true);
      assert.equal(result.exit.natural, true);
    }
    assert.equal(named.payload?.descriptor?.id, 'worker-alternative');
    assert.equal(ts.payload?.descriptor?.id, 'worker-typescript');
    assert.equal(new Set([pid(mjs), pid(named), pid(ts), pid(js)]).size, 4);
    assert.equal(host.__breakWorkerImportMarker, before);
  });

  it('uses fresh processes and preserves run files while discarding run memory', async () => {
    const directory = await root();
    const description = await load(directory);
    const setup = await execute(phaseRequest('setup', directory, description));
    assert.equal(setup.ok, true, JSON.stringify(setup.reasonCodes));
    const run = await execute(phaseRequest('run', directory, description, { seedData: setup.payload!.seedData }));
    assert.equal(run.ok, true, JSON.stringify(run.reasonCodes));
    assert.deepEqual(run.payload?.runOutcome, { kind: 'returned' });
    const recover = await execute(phaseRequest('recover', directory, description, { seedData: setup.payload!.seedData, runOutcome: run.payload!.runOutcome }));
    assert.equal(recover.ok, true, JSON.stringify(recover.reasonCodes));
    assert.deepEqual((recover.payload!.observation as { value: unknown }).value, { after: true });
    assert.equal((recover.payload!.observation as { volatile: unknown }).volatile, null);
    const checks: PhaseExecution[] = [];
    for (const checkId of ['integrity', 'second']) checks.push(await execute(phaseRequest('check', directory, description, {
      seedData: setup.payload!.seedData, runOutcome: run.payload!.runOutcome,
      observation: recover.payload!.observation, checkId,
    })));
    for (const result of checks) { assert.equal(result.ok, true); assert.equal(result.payload?.check?.status, 'PASSED'); }
    assert.equal(new Set([setup, run, recover, ...checks].map(pid)).size, 5);
    assert.ok([setup, recover, ...checks].every((result) => result.payload?.fsState?.confirmedFaults === 0));
  });

  it('rejects nonvoid RUN without forwarding returned state', async () => {
    const directory = await root();
    const description = await load(directory);
    process.env.BREAK_WORKER_MODE = 'run-value';
    const result = await execute(phaseRequest('run', directory, description));
    assert.equal(result.ok, false);
    assert.ok(result.reasonCodes.includes('CONFIG_INVALID'));
    assert.equal(JSON.stringify(result).includes('RUN_MEMORY_MUST_NOT_CROSS'), false);
    assert.equal(result.payload?.runOutcome, undefined);
  });

  it('keeps an application throw eligible for recovery and includes only sanitized metadata by default', async () => {
    const directory = await root();
    const description = await load(directory);
    process.env.BREAK_WORKER_MODE = 'run-error';
    const result = await execute(phaseRequest('run', directory, description));
    assert.equal(result.ok, true, JSON.stringify(result.reasonCodes));
    assert.deepEqual(result.payload?.runOutcome, { kind: 'threw', error: { name: 'Error', code: 'ENOSPC' } });
    assert.equal(JSON.stringify(result).includes('RAW_WORKER_PRIVATE_SENTINEL'), false);
    assert.equal(result.output, undefined);
    const captured = await execute(phaseRequest('run', directory, description, { captureRawErrors: true }));
    assert.equal(captured.ok, true);
    assert.ok(captured.events.some((event) => event.data.kind === 'raw-error'));
    assert.equal(JSON.stringify(captured.events).includes('RAW_WORKER_PRIVATE_SENTINEL'), true);
  });

  it('rejects invalid recovery JSON and treats check false/throw as failed checks', async () => {
    const directory = await root();
    const description = await load(directory);
    process.env.BREAK_WORKER_MODE = 'recover-invalid';
    const recovered = await execute(phaseRequest('recover', directory, description));
    assert.equal(recovered.ok, false);
    assert.ok(recovered.reasonCodes.includes('RECOVERY_FAILED'));
    for (const mode of ['check-false', 'check-error', 'check-write']) {
      process.env.BREAK_WORKER_MODE = mode;
      const checked = await execute(phaseRequest('check', directory, description, { checkId: 'integrity' }));
      assert.equal(checked.ok, true, JSON.stringify(checked.reasonCodes));
      assert.equal(checked.payload?.check?.status, 'FAILED');
      assert.equal(JSON.stringify(checked).includes('RAW_WORKER_PRIVATE_SENTINEL'), false);
    }
    await assert.rejects(stat(join(directory, 'forbidden.txt')), { code: 'ENOENT' });
  });

  it('bounds import, every hook, pending promises, timers and leaked resources', async () => {
    const directory = await root();
    const description = await load(directory);
    const limits: Limits = { ...DEFAULT_LIMITS, maxImportMs: 1_000, maxPhaseMs: 1_300 };
    for (const [phase, mode, expected] of [
      ['load', 'import-spin', 'IMPORT_TIMEOUT'], ['load', 'import-pending', 'IMPORT_TIMEOUT'],
      ['setup', 'setup-spin', 'PHASE_TIMEOUT'], ['run', 'run-spin', 'PHASE_TIMEOUT'],
      ['run', 'run-pending', 'PHASE_TIMEOUT'], ['run', 'run-timer', 'PHASE_TIMEOUT'],
      ['recover', 'recover-spin', 'PHASE_TIMEOUT'], ['check', 'check-spin', 'PHASE_TIMEOUT'],
    ] as const) {
      process.env.BREAK_WORKER_MODE = mode;
      let hostTicks = 0;
      const ticking = setInterval(() => hostTicks++, 20);
      const begun = performance.now();
      const value = phase === 'load' ? request(phase, directory, { limits }) : phaseRequest(phase, directory, description, { limits, ...(phase === 'check' ? { checkId: 'integrity' } : {}) });
      const result = await execute(value);
      clearInterval(ticking);
      assert.equal(result.ok, false, mode);
      assert.ok(result.reasonCodes.includes(expected), `${mode}: ${result.reasonCodes.join(',')}`);
      const diagnostic = result.diagnostics?.find((item) => item.reason === expected && item.limit !== undefined);
      assert.ok(diagnostic && typeof diagnostic.limit === 'number' && typeof diagnostic.observed === 'number', mode);
      assert.ok(diagnostic.observed >= diagnostic.limit, `${mode}: ${JSON.stringify(diagnostic)}`);
      assert.equal(result.exit.confirmed, true, mode);
      assert.ok(hostTicks > 0, mode);
      assert.ok(performance.now() - begun < 6_000, mode);
      assert.ok(result.duration!.stopMs < 3_000, mode);
    }
    for (const mode of ['run-leak', 'run-pending-io']) {
      process.env.BREAK_WORKER_MODE = mode;
      const result = await execute(phaseRequest('run', directory, description));
      assert.equal(result.ok, false, mode);
      assert.ok(result.reasonCodes.includes('LEAKED_RESOURCE'), `${mode}: ${result.reasonCodes.join(',')}`);
    }
  });

  it('revokes the port before late callbacks, even when rejection is caught', async () => {
    const directory = await root();
    const description = await load(directory);
    for (const mode of ['run-late', 'run-beforeexit-io']) {
      process.env.BREAK_WORKER_MODE = mode;
      const result = await execute(phaseRequest('run', directory, description));
      assert.equal(result.ok, false, mode);
      assert.equal(result.exit.confirmed, true, mode);
      await assert.rejects(stat(join(directory, 'late.txt')), { code: 'ENOENT' });
    }
  });

  it('refuses explicit exit and unhandled rejection, including named exit after beforeExit', async () => {
    const directory = await root();
    const description = await load(directory);
    for (const mode of ['run-exit', 'run-named-exit-caught', 'run-exit-late', 'run-beforeexit-exit', 'run-unhandled']) {
      process.env.BREAK_WORKER_MODE = mode;
      const result = await execute(phaseRequest('run', directory, description));
      assert.equal(result.ok, false, mode);
      assert.equal(result.exit.confirmed, true, mode);
      assert.equal(JSON.stringify(result).includes('RAW_WORKER_PRIVATE_SENTINEL'), false);
    }
  });

  it('rejects malformed, duplicate and wrong-worker/phase envelopes', async () => {
    const directory = await root();
    const description = await load(directory);
    for (const mode of ['run-malformed', 'run-duplicate', 'run-wrong-nonce', 'run-wrong-phase']) {
      process.env.BREAK_WORKER_MODE = mode;
      const result = await execute(phaseRequest('run', directory, description));
      assert.equal(result.ok, false, mode);
      assert.ok(result.reasonCodes.includes('IPC_ERROR'), `${mode}: ${result.reasonCodes.join(',')}`);
    }
  });

  it('classifies an explicit IPC disconnect as infrastructure failure and retains acknowledged evidence and files', async () => {
    const directory = await root();
    const description = await load(directory);
    const journalDirectory = await root();
    const journalPath = join(journalDirectory, 'accepted.jsonl');
    process.env.BREAK_WORKER_MODE = 'run-disconnect';
    const result = await execute(phaseRequest('run', directory, description), {
      // The supervisor ACK follows this completed append. Keep the journal
      // outside the scenario root, as the production recorder does.
      onEvent: async (event) => { await appendFile(journalPath, `${JSON.stringify(event)}\n`); },
    });
    assert.equal(result.ok, false);
    assert.ok(result.reasonCodes.includes('IPC_ERROR'));
    assert.equal(result.exit.confirmed, true);
    assert.equal(result.exit.natural, false);
    assert.equal(result.payload, undefined);
    assert.equal(result.events.some((event) => event.type === 'PHASE_RESULT'), false);
    assert.equal(await readFile(join(directory, 'disconnect-effect'), 'utf8'), 'preserved');

    const persisted = (await readFile(journalPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as WireEnvelope);
    assert.deepEqual(persisted, result.events, 'accepted journal records survive the worker transport failure');
    assert.equal(persisted[0]?.type, 'READY');
    assert.ok(persisted.some((event) => event.type === 'EVENT' && event.data.kind === 'loaded'));
    assert.deepEqual(persisted.map((event) => event.seq), persisted.map((_, index) => index + 1));
    const operations = persisted.filter((event) => event.type === 'EVENT' && event.data.kind === 'operation')
      .map((event) => event.data.record as unknown as OperationRecord);
    assert.equal(operations[0]?.point.operation, 'open');
    assert.equal(operations.at(-1)?.point.operation, 'close');
    assert.ok(operations.every((entry) => entry.point.path === 'disconnect-effect' && entry.result.kind === 'returned'));
    assert.equal(operations.reduce((total, entry) => total +
      (entry.point.operation === 'write' && entry.result.kind === 'returned' ? entry.result.bytesWritten ?? 0 : 0), 0), 9);

    // Exercise the production campaign classifier with the real phase causes;
    // no synthetic valid case may turn a missing terminal result into PASS.
    const campaign = aggregateCampaignResult('run', [], 1, result.reasonCodes);
    assert.equal(campaign.recommendedExitCode, 4);
    assert.ok(campaign.campaign);
    assert.equal(campaign.campaign.status, 'INCOMPLETE');
    assert.equal(campaign.campaign.verdict, 'INCONCLUSIVE');
    assert.equal(campaign.campaign.completedCases, 0);
  });

  it('does not ACK rejected journal events or terminal results', async () => {
    const directory = await root();
    const description = await load(directory);
    for (const rejectType of ['EVENT', 'PHASE_RESULT']) {
      process.env.BREAK_WORKER_MODE = 'run-error';
      const result = await execute(phaseRequest('run', directory, description), {
        onEvent: async (event) => { if (event.type === rejectType) throw new Error('RECORDER_PRIVATE_SENTINEL'); },
      });
      assert.equal(result.ok, false);
      assert.ok(result.reasonCodes.includes('RECORDER_ERROR'));
      assert.equal(JSON.stringify(result).includes('RECORDER_PRIVATE_SENTINEL'), false);
    }
  });

  it('retains uncertainty when a real partial write cannot obtain the recorder ACK', async () => {
    const directory = await root();
    const description = await load(directory);
    assert.equal((await execute(phaseRequest('setup', directory, description))).ok, true);
    const baseline = await execute(phaseRequest('run', directory, description));
    assert.equal(baseline.ok, true);
    const records = baseline.events.filter((event) => event.data.kind === 'operation')
      .map((event) => event.data.record as unknown as OperationRecord);
    const write = records.find((entry) => entry.point.operation === 'write')!;
    assert.ok(write);
    const trialRoot = await root();
    assert.equal((await execute(phaseRequest('setup', trialRoot, description))).ok, true);
    let appliedWasOffered = false;
    const result = await execute(phaseRequest('run', trialRoot, description, {
      target: {
        point: write.point, profile: description.faultProfiles.find((profile) => profile.id === 'write-short')!,
        prefix: records.slice(0, write.point.index - 1),
      },
    }), {
      onEvent: async (event) => {
        if (event.type === 'FAULT_APPLIED') { appliedWasOffered = true; throw new Error('Recorder unavailable'); }
      },
    });
    assert.equal(appliedWasOffered, true);
    assert.equal(result.ok, false);
    assert.ok(result.reasonCodes.includes('RECORDER_ERROR'));
    assert.equal(result.events.some((event) => event.type === 'FAULT_APPLIED'), false);
    assert.equal(result.exit.confirmed, true);
    assert.deepEqual(await readFile(join(trialRoot, 'state/value.json')), Buffer.from(JSON.stringify({ after: true })).subarray(0, 7));
  });

  it('preserves quota and cancellation causes when the recorder declines a real partial effect', async () => {
    const directory = await root();
    const description = await load(directory);
    assert.equal((await execute(phaseRequest('setup', directory, description))).ok, true);
    const baseline = await execute(phaseRequest('run', directory, description));
    assert.equal(baseline.ok, true);
    const records = baseline.events.filter((event) => event.data.kind === 'operation')
      .map((event) => event.data.record as unknown as OperationRecord);
    const write = records.find((entry) => entry.point.operation === 'write')!;
    assert.ok(write);
    for (const reason of ['BUDGET_EXCEEDED', 'CANCELLED']) {
      const trialRoot = await root();
      assert.equal((await execute(phaseRequest('setup', trialRoot, description))).ok, true);
      let appliedWasOffered = false;
      const result = await execute(phaseRequest('run', trialRoot, description, {
        target: {
          point: write.point, profile: description.faultProfiles.find((profile) => profile.id === 'write-short')!,
          prefix: records.slice(0, write.point.index - 1),
        },
      }), {
        onEvent: async (event) => {
          if (event.type === 'FAULT_APPLIED') { appliedWasOffered = true; throw new BreakError(reason); }
        },
      });
      assert.equal(appliedWasOffered, true);
      assert.equal(result.ok, false);
      assert.deepEqual(result.reasonCodes, [reason]);
      assert.equal(result.events.some((event) => event.type === 'FAULT_APPLIED'), false);
      assert.equal(result.exit.confirmed, true);
      assert.deepEqual(await readFile(join(trialRoot, 'state/value.json')), Buffer.from(JSON.stringify({ after: true })).subarray(0, 7));
    }
  });

  it('bounds a journal callback that never settles', async () => {
    const directory = await root();
    const result = await execute(request('load', directory, { limits: { ...DEFAULT_LIMITS, maxImportMs: 800, maxPhaseMs: 1_000 } }), {
      onEvent: async () => await new Promise<void>(() => {}),
    });
    assert.equal(result.ok, false);
    assert.equal(result.exit.confirmed, true);
    assert.ok(result.reasonCodes.includes('IMPORT_TIMEOUT') || result.reasonCodes.includes('PHASE_TIMEOUT'));
  });

  it('records bounded output/message/event budgets and captures output only on request', async () => {
    const directory = await root();
    const description = await load(directory);
    process.env.BREAK_WORKER_MODE = 'run-output-small';
    const hidden = await execute(phaseRequest('run', directory, description));
    assert.equal(hidden.ok, true);
    assert.equal(hidden.output, undefined);
    const shown = await execute(phaseRequest('run', directory, description), { captureOutput: true });
    assert.deepEqual(shown.output, { stdout: 'captured output', stderr: 'captured error stream' });
    for (const [mode, limit, value] of [
      ['run-output', 'maxOutputBytesPerWorker', 1_024],
      ['run-wire-large', 'maxMessageBytes', 8_192],
      ['setup-large', 'maxMessageBytes', 8_192],
    ] as const) {
      process.env.BREAK_WORKER_MODE = mode;
      const result = await execute(phaseRequest(mode === 'setup-large' ? 'setup' : 'run', directory, description, {
        limits: { ...DEFAULT_LIMITS, [limit]: value },
      }));
      assert.equal(result.ok, false, mode);
      assert.ok(result.reasonCodes.includes('BUDGET_EXCEEDED'), `${mode}: ${result.reasonCodes.join(',')}`);
      assert.ok(result.diagnostics?.some((item) => item.dimension === limit && item.observed! > item.limit!), mode);
    }
    process.env.BREAK_WORKER_MODE = 'normal';
    for (const [limit, value] of [['maxEventsPerTrial', 2], ['maxTraceBytesPerTrial', 1]] as const) {
      const count = await execute(request('load', directory, { limits: { ...DEFAULT_LIMITS, [limit]: value } }));
      assert.equal(count.ok, false);
      assert.ok(count.diagnostics?.some((item) => item.dimension === limit));
    }
  });

  it('preserves exact decimal workspace diagnostics when the projected total exceeds safe integers', async () => {
    const directory = await root();
    const description = await load(directory);
    await writeFile(join(directory, 'quota-existing'), 'x');
    process.env.BREAK_WORKER_MODE = 'run-workspace-overflow';
    const result = await execute(phaseRequest('run', directory, description, {
      limits: { ...DEFAULT_LIMITS, maxWorkspaceBytes: Number.MAX_SAFE_INTEGER },
    }));
    assert.equal(result.ok, false);
    assert.equal(result.exit.confirmed, true);
    assert.ok(result.reasonCodes.includes('BUDGET_EXCEEDED'));
    const diagnostic = result.diagnostics?.find((item) => item.dimension === 'maxWorkspaceBytes');
    assert.deepEqual(diagnostic, {
      reason: 'BUDGET_EXCEEDED', dimension: 'maxWorkspaceBytes',
      limit: Number.MAX_SAFE_INTEGER, observed: Number.MAX_SAFE_INTEGER,
      observedExact: (BigInt(Number.MAX_SAFE_INTEGER) + 1n).toString(), observedCapped: true,
    });
    assert.equal((await stat(join(directory, 'quota-target'))).size, 0, 'projected excess is rejected before sparse native I/O');
  });

  it('escalates a SIGTERM-ignoring worker to SIGKILL and confirms bounded stop', { timeout: 15_000 }, async () => {
    const directory = await root();
    const description = await load(directory);
    await writeFile(join(directory, 'term-ready'), 'ready');
    process.env.BREAK_WORKER_MODE = 'run-ignore-term';
    const controller = new AbortController();
    let entered = false;
    const result = await execute(phaseRequest('run', directory, description), {
      signal: controller.signal,
      onEvent: async (event) => {
        if (event.type === 'EVENT' && event.data.kind === 'operation') {
          const record = event.data.record as unknown as OperationRecord;
          if (record.point.operation === 'readFile' && record.point.path === 'term-ready') {
            entered = true;
            controller.abort();
          }
        }
      },
    });
    assert.equal(entered, true, 'cancel only after the worker installed its SIGTERM handler');
    assert.equal(result.ok, false);
    assert.ok(result.reasonCodes.includes('CANCELLED'));
    assert.deepEqual(result.exit, { code: null, signal: 'SIGKILL', confirmed: true, natural: false });
    assert.ok(result.duration && result.duration.stopMs >= 900 && result.duration.stopMs < 2_500,
      `unexpected stop duration: ${JSON.stringify(result.duration)}`);
    assert.equal(await readFile(join(directory, 'term-ready'), 'utf8'), 'ready');
  });

  it('pre-abort prevents import and cancellation leaves the host reusable without signal handlers', async () => {
    const directory = await root();
    const marker = join(directory, 'imports.txt');
    process.env.BREAK_WORKER_MARKER = marker;
    const pre = new AbortController();
    pre.abort();
    const denied = await execute(request('load', directory), { signal: pre.signal });
    assert.deepEqual(denied.reasonCodes, ['CANCELLED']);
    assert.deepEqual(denied.events, []);
    await assert.rejects(stat(marker), { code: 'ENOENT' });
    const atReady = new AbortController();
    const beforeImport = await execute(request('load', directory), {
      signal: atReady.signal,
      onEvent: async (event) => { if (event.type === 'READY') atReady.abort(); },
    });
    assert.ok(beforeImport.reasonCodes.includes('CANCELLED'));
    await assert.rejects(stat(marker), { code: 'ENOENT' });
    delete process.env.BREAK_WORKER_MARKER;
    const description = await load(directory);
    const handlers = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
    for (const [phase, mode] of [
      ['load', 'import-spin'], ['setup', 'setup-spin'], ['run', 'run-signal'],
      ['recover', 'recover-spin'], ['check', 'check-spin'],
    ] as const) {
      process.env.BREAK_WORKER_MODE = mode;
      const controller = new AbortController();
      const value = phase === 'load' ? request(phase, directory)
        : phaseRequest(phase, directory, description, { ...(phase === 'check' ? { checkId: 'integrity' } : {}) });
      const cancelled = await execute(value, {
        signal: controller.signal,
        onEvent: async (event: WireEnvelope) => {
          if (phase === 'load' ? event.type === 'READY' : event.data.kind === 'loaded') setTimeout(() => controller.abort(), 20);
        },
      });
      assert.equal(cancelled.ok, false, mode);
      assert.ok(cancelled.reasonCodes.includes('CANCELLED'), mode);
      assert.equal(cancelled.exit.confirmed, true, mode);
    }
    assert.deepEqual([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')], handlers);
    process.env.BREAK_WORKER_MODE = 'normal';
    assert.equal((await execute(request('load', directory))).ok, true);
  });

  it('rejects descriptor drift before invoking hooks and removes ambient loader/coverage hooks in workers', async () => {
    const directory = await root();
    const description = await load(directory);
    const drift = await execute(phaseRequest('run', directory, description, { expectedDescriptorDigest: '0'.repeat(64) }));
    assert.equal(drift.ok, false);
    assert.ok(drift.reasonCodes.includes('INPUT_DRIFT'));
    const ambientHook = join(directory, 'ambient-hook.cjs');
    const preloadMarker = join(directory, 'preload-marker');
    const coverageControl = join(directory, 'coverage-positive-control');
    const forbiddenCoverage = join(directory, 'coverage-must-not-exist');
    await writeFile(ambientHook, `require('node:fs').writeFileSync(${JSON.stringify(preloadMarker)}, 'executed');\n`);
    process.env.NODE_OPTIONS = `--require ${ambientHook}`;
    process.env.NODE_PATH = '/a/nonexistent/node-path';
    process.env.NODE_V8_COVERAGE = forbiddenCoverage;
    process.env.TSX_TSCONFIG_PATH = '/a/nonexistent/tsconfig.json';

    // Positive control: prove the real preload and V8 coverage mechanisms work
    // on this CI runtime before requiring their absence from the Break worker.
    const controlPid = await new Promise<number>((resolveControl, rejectControl) => {
      execFile(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
        env: { ...process.env, NODE_V8_COVERAGE: coverageControl }, timeout: 10_000,
      }, (error, stdout) => { if (error) rejectControl(error); else resolveControl(Number(stdout)); });
    });
    assert.ok(Number.isSafeInteger(controlPid) && controlPid > 0);
    assert.equal(await readFile(preloadMarker, 'utf8'), 'executed');
    const coverageFiles = (await readdir(coverageControl)).filter((name) => name.startsWith(`coverage-${controlPid}-`) && name.endsWith('.json'));
    assert.ok(coverageFiles.length > 0, 'positive child must write a PID-attributable coverage file');
    const controlCoverage = JSON.parse(await readFile(join(coverageControl, coverageFiles[0]!), 'utf8')) as { result: { url: string }[] };
    assert.ok(controlCoverage.result.some((item) => item.url.includes('ambient-hook.cjs')));
    await rm(preloadMarker);

    process.env.BREAK_WORKER_MODE = 'import-environment';
    const loaded = await execute(request('load', directory, { scenario: { modulePath: typescriptPath } }));
    assert.equal(loaded.ok, true, JSON.stringify(loaded.reasonCodes));
    assert.notEqual(pid(loaded), controlPid);
    await assert.rejects(stat(preloadMarker), { code: 'ENOENT' });
    await assert.rejects(stat(forbiddenCoverage), { code: 'ENOENT' });
    assert.equal(process.env.NODE_V8_COVERAGE, forbiddenCoverage, 'the SDK must not clear host coverage settings');
    assert.equal(process.env.NODE_OPTIONS, `--require ${ambientHook}`, 'the SDK must not clear host preload settings');
  });
});
