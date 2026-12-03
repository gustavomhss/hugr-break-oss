import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { extname, isAbsolute, resolve } from 'node:path';
import { Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { assertJson, BreakError, canonical, digest, errorInfo, reasonOf } from './core.js';
import { validateLimits, validateScenario } from './config.js';
import type { PhaseExecution, PhaseOptions, PhasePayload, PhaseRequest, ScenarioDescriptor, WireEnvelope } from './internal.js';
import type { JsonValue, Phase } from './types.js';

const VERSION = '1.0.0' as const;
const PHASES: readonly Phase[] = ['load', 'setup', 'run', 'recover', 'check'];
const ENVELOPE_KEYS = ['protocolVersion', 'campaignId', 'caseId', 'phase', 'workerNonce', 'seq', 'type', 'data'];
const REQUEST_KEYS = ['campaignId', 'caseId', 'phase', 'scenario', 'root', 'limits', 'expectedDescriptorDigest', 'seedData', 'observation', 'runOutcome', 'checkId', 'target', 'captureRawErrors'];
const REASON = /^[A-Z][A-Z0-9_]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_TIMER = 2_147_483_647;
type OverflowDiagnostic = { observedExact?: string; observedCapped?: boolean };

/** Private bootstrap/control messages are JSON only, with their own sequence. */
export interface WorkerBootstrap {
  protocolVersion: '1.0.0'; campaignId: string; caseId: string; phase: Phase;
  workerNonce: string; maxMessageBytes: number;
}
export interface WorkerControl {
  protocolVersion: '1.0.0'; campaignId: string; caseId: string; phase: Phase;
  workerNonce: string; seq: number; type: 'REQUEST' | 'ACK' | 'CANCEL';
  data: Record<string, JsonValue>;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fields(value: unknown, allowed: readonly string[], required = allowed): value is Record<string, unknown> {
  return record(value) && Object.keys(value).every((key) => allowed.includes(key))
    && required.every((key) => Object.hasOwn(value, key));
}

function reasons(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && REASON.test(item))
    && new Set(value).size === value.length;
}

function metadata(value: unknown): boolean {
  return fields(value, ['name', 'code'], ['name']) && typeof value.name === 'string'
    && value.name.length > 0 && value.name.length <= 64
    && canonical(errorInfo(value)) === canonical(value);
}

function outcome(value: unknown): boolean {
  if (!record(value)) return false;
  return value.kind === 'returned'
    ? fields(value, ['kind'])
    : value.kind === 'threw' && fields(value, ['kind', 'error']) && metadata(value.error);
}

function safeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Reuse the pure scenario validator with internal stubs, never project code. */
function descriptor(value: unknown): ScenarioDescriptor {
  if (!record(value) || !Array.isArray(value.checks) || value.checks.some((id) => typeof id !== 'string')) {
    throw new BreakError('IPC_ERROR');
  }
  const checked = validateScenario({
    ...value,
    checks: value.checks.map((id) => ({ id, check: () => true })),
    setup: async () => null,
    run: async () => undefined,
    recover: async () => null,
  });
  if (canonical(checked) !== canonical(value)) throw new BreakError('IPC_ERROR');
  return checked;
}

function resultPayload(data: Record<string, unknown>, request: PhaseRequest, loadedDigest?: string): PhasePayload | undefined {
  if (!fields(data, ['ok', 'reasonCodes', 'payload'], ['ok', 'reasonCodes'])
    || typeof data.ok !== 'boolean' || !reasons(data.reasonCodes)) throw new BreakError('IPC_ERROR');
  if (data.ok && data.reasonCodes.length !== 0) throw new BreakError('IPC_ERROR');
  if (!Object.hasOwn(data, 'payload')) {
    if (data.ok) throw new BreakError('IPC_ERROR');
    return undefined;
  }
  const payload = data.payload;
  const allowed: Record<Phase, string[]> = {
    load: ['descriptor', 'fsState'], setup: ['seedData', 'fsState'],
    run: ['runOutcome', 'fsState'], recover: ['observation', 'fsState'], check: ['check', 'fsState'],
  };
  if (!fields(payload, allowed[request.phase], [])) throw new BreakError('IPC_ERROR');
  if (Object.hasOwn(payload, 'fsState')) {
    const state = payload.fsState;
    if (!fields(state, ['activeOperations', 'openHandles', 'reasonCodes', 'confirmedFaults'])
      || !safeCount(state.activeOperations) || !safeCount(state.openHandles)
      || !safeCount(state.confirmedFaults) || !reasons(state.reasonCodes)) throw new BreakError('IPC_ERROR');
    if (data.ok && (state.activeOperations !== 0 || state.openHandles !== 0
      || state.reasonCodes.length > 0 || state.confirmedFaults > 1)) throw new BreakError('IPC_ERROR');
    if (request.phase !== 'run' && state.confirmedFaults !== 0) throw new BreakError('IPC_ERROR');
  } else if (data.ok && request.phase !== 'load') throw new BreakError('IPC_ERROR');
  if (Object.hasOwn(payload, 'descriptor')) {
    const checked = descriptor(payload.descriptor);
    if (digest('descriptor', checked) !== loadedDigest) throw new BreakError('IPC_ERROR');
  }
  if (Object.hasOwn(payload, 'runOutcome') && !outcome(payload.runOutcome)) throw new BreakError('IPC_ERROR');
  if (Object.hasOwn(payload, 'check')) {
    const check = payload.check;
    if (!fields(check, ['id', 'status', 'error'], ['id', 'status']) || check.id !== request.checkId
      || !['PASSED', 'FAILED', 'NOT_RUN'].includes(String(check.status))
      || (Object.hasOwn(check, 'error') && !metadata(check.error))
      || (data.ok && check.status === 'NOT_RUN')) throw new BreakError('IPC_ERROR');
  }
  const required: Record<Phase, string> = {
    load: 'descriptor', setup: 'seedData', run: 'runOutcome', recover: 'observation', check: 'check',
  };
  if (data.ok && !Object.hasOwn(payload, required[request.phase])) throw new BreakError('IPC_ERROR');
  return payload as PhasePayload;
}

function noChild(reason: string, started: number, diagnostic?: NonNullable<PhaseExecution['diagnostics']>[number]): PhaseExecution {
  return {
    ok: false, reasonCodes: [reason], events: [],
    exit: { code: null, signal: null, confirmed: true, natural: false },
    diagnostics: [diagnostic ?? { reason }], duration: { operationalMs: performance.now() - started, stopMs: 0 },
  };
}

/**
 * Inherit the same application environment in every fresh worker, except ambient
 * Node/tsx hooks. Declared envKeys are fingerprinted by the engine; undeclared
 * environment remains outside the replay guarantee. This is not a sandbox.
 */
function workerEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  for (const name of ['NODE_OPTIONS', 'NODE_PATH', 'TSX_TSCONFIG_PATH']) delete environment[name];
  // Node deliberately re-adds ambient coverage when options.env lacks this key.
  // An explicit empty value is its documented opt-out and does not mutate the host.
  environment.NODE_V8_COVERAGE = '';
  return environment;
}

/** A fresh process, one bounded phase, and no scenario import in the SDK host. */
export async function runPhase(options: PhaseOptions): Promise<PhaseExecution> {
  const started = performance.now();
  const startedWall = Date.now();
  if (options.signal?.aborted) return noChild('CANCELLED', started);
  let request: PhaseRequest;
  let bootstrap: WorkerBootstrap;
  let execArgv: string[];
  let preflightBudget: NonNullable<PhaseExecution['diagnostics']>[number] | undefined;
  try {
    assertJson(options.request);
    request = JSON.parse(canonical(options.request)) as PhaseRequest;
    request.limits = validateLimits(request.limits);
    if (!fields(request, REQUEST_KEYS, ['campaignId', 'caseId', 'phase', 'scenario', 'root', 'limits'])
      || !PHASES.includes(request.phase) || typeof request.campaignId !== 'string' || !request.campaignId || request.campaignId.length > 128
      || typeof request.caseId !== 'string' || !request.caseId || request.caseId.length > 128
      || !fields(request.scenario, ['modulePath', 'exportName'], ['modulePath'])
      || typeof request.scenario.modulePath !== 'string' || !request.scenario.modulePath
      || typeof request.root !== 'string' || !isAbsolute(request.root)
      || !Number.isFinite(options.deadline) || options.deadline <= 0
      || (request.target !== undefined && request.phase !== 'run')
      || (request.captureRawErrors !== undefined && typeof request.captureRawErrors !== 'boolean')) {
      throw new BreakError('CONFIG_INVALID');
    }
    request.scenario.modulePath = resolve(request.scenario.modulePath);
    const extension = extname(request.scenario.modulePath);
    if (!['.js', '.mjs', '.ts'].includes(extension)) throw new BreakError('UNSUPPORTED_CAPABILITY');
    if (request.scenario.exportName !== undefined && (typeof request.scenario.exportName !== 'string' || !request.scenario.exportName)) {
      throw new BreakError('CONFIG_INVALID');
    }
    if (request.phase !== 'load' && (typeof request.expectedDescriptorDigest !== 'string' || !SHA256.test(request.expectedDescriptorDigest))) {
      throw new BreakError('CONFIG_INVALID');
    }
    if (['run', 'recover', 'check'].includes(request.phase) && !Object.hasOwn(request, 'seedData')) throw new BreakError('CONFIG_INVALID');
    if (['recover', 'check'].includes(request.phase) && !outcome(request.runOutcome)) throw new BreakError('CONFIG_INVALID');
    if (request.phase === 'check' && (!Object.hasOwn(request, 'observation') || typeof request.checkId !== 'string')) throw new BreakError('CONFIG_INVALID');
    bootstrap = {
      protocolVersion: VERSION, campaignId: request.campaignId, caseId: request.caseId,
      phase: request.phase, workerNonce: randomUUID(), maxMessageBytes: request.limits.maxMessageBytes,
    };
    const preview: WorkerControl = {
      protocolVersion: VERSION, campaignId: bootstrap.campaignId, caseId: bootstrap.caseId,
      phase: bootstrap.phase, workerNonce: bootstrap.workerNonce, seq: 2, type: 'REQUEST',
      data: { request: request as unknown as JsonValue },
    };
    const previewBytes = Buffer.byteLength(canonical(preview));
    if (previewBytes > request.limits.maxMessageBytes) {
      preflightBudget = { reason: 'BUDGET_EXCEEDED', dimension: 'maxMessageBytes', limit: request.limits.maxMessageBytes, observed: previewBytes };
      throw new BreakError('BUDGET_EXCEEDED');
    }
    execArgv = ['--unhandled-rejections=strict'];
    if (extension === '.ts') execArgv.push('--import', import.meta.resolve('tsx'));
  } catch (error) {
    return noChild(reasonOf(error), started, preflightBudget);
  }
  if (options.signal?.aborted) return noChild('CANCELLED', started);
  const operationalDeadline = Math.min(options.deadline, startedWall + request.limits.maxPhaseMs);
  if (operationalDeadline <= Date.now()) return noChild('PHASE_TIMEOUT', started);

  return await new Promise<PhaseExecution>((resolvePhase) => {
    const causes = new Set<string>();
    const diagnostics: NonNullable<PhaseExecution['diagnostics']> = [];
    const events: WireEnvelope[] = [];
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let child: ChildProcess | undefined;
    let done = false;
    let closed = false;
    let closeCode: number | null = null;
    let closeSignal: string | null = null;
    let stopAt: number | undefined;
    let messageSequence = 0;
    let controlSequence = 0;
    let eventCount = 0;
    let traceBytes = 0;
    let outputBytes = 0;
    let ready = false;
    let requestSent = false;
    let loadedDigest: string | undefined;
    let terminalSeen = false;
    let terminalAckSent = false;
    let terminalAcked = false;
    let terminalOk = false;
    let payload: PhasePayload | undefined;
    let queue = Promise.resolve();
    let phaseTimer: ReturnType<typeof setTimeout> | undefined;
    let importTimer: ReturnType<typeof setTimeout> | undefined;
    const stopTimers: ReturnType<typeof setTimeout>[] = [];
    let releaseStop!: () => void;
    const stopped = new Promise<void>((resolveStop) => { releaseStop = resolveStop; });

    function add(reason: string, dimension?: string, limit?: number, observed?: number, overflow?: OverflowDiagnostic): void {
      const safe = REASON.test(reason) ? reason : 'HARNESS_ERROR';
      causes.add(safe);
      const item: NonNullable<PhaseExecution['diagnostics']>[number] = { reason: safe };
      if (dimension !== undefined) item.dimension = dimension;
      if (limit !== undefined) item.limit = limit;
      if (observed !== undefined) item.observed = observed;
      if (overflow?.observedExact !== undefined) item.observedExact = overflow.observedExact;
      if (overflow?.observedCapped !== undefined) item.observedCapped = overflow.observedCapped;
      if (!diagnostics.some((entry) => canonical(entry) === canonical(item))) diagnostics.push(item);
    }

    function clearTimers(): void {
      if (phaseTimer !== undefined) clearTimeout(phaseTimer);
      if (importTimer !== undefined) clearTimeout(importTimer);
      for (const timer of stopTimers) clearTimeout(timer);
    }

    function finish(confirmed: boolean): void {
      if (done) return;
      done = true;
      clearTimers();
      options.signal?.removeEventListener('abort', abort);
      const ended = performance.now();
      const natural = confirmed && terminalAcked && closeSignal === null && stopAt === undefined;
      if (!terminalSeen && causes.size === 0) add('HARNESS_ERROR');
      if ((!terminalAcked || closeCode !== 0 || closeSignal !== null) && causes.size === 0) add('HARNESS_ERROR');
      const result: PhaseExecution = {
        ok: terminalOk && natural && closeCode === 0 && causes.size === 0,
        reasonCodes: [...causes], events,
        exit: { code: closeCode, signal: closeSignal, confirmed, natural },
        diagnostics,
        duration: { operationalMs: Math.max(0, (stopAt ?? ended) - started), stopMs: stopAt === undefined ? 0 : Math.max(0, ended - stopAt) },
      };
      if (payload !== undefined) result.payload = payload;
      if (options.captureOutput) result.output = { stdout: Buffer.concat(output.stdout).toString('utf8'), stderr: Buffer.concat(output.stderr).toString('utf8') };
      // An unconfirmed child remains owned by this ChildProcess. Keep draining its
      // pipes and its error listener, but do not keep the SDK host alive forever.
      if (!confirmed && child) {
        child.unref();
        child.channel?.unref();
        if (child.stdout instanceof Socket) child.stdout.unref();
        if (child.stderr instanceof Socket) child.stderr.unref();
      }
      resolvePhase(result);
    }

    function control(type: WorkerControl['type'], data: Record<string, JsonValue>): Promise<void> {
      return new Promise<void>((resolveSend, rejectSend) => {
        if (!child?.connected) { rejectSend(new BreakError('IPC_ERROR')); return; }
        const envelope: WorkerControl = {
          protocolVersion: VERSION, campaignId: bootstrap.campaignId, caseId: bootstrap.caseId,
          phase: bootstrap.phase, workerNonce: bootstrap.workerNonce, seq: ++controlSequence, type, data,
        };
        try {
          assertJson(envelope, request.limits.maxMessageBytes);
          child.send(envelope, (error) => { if (error) rejectSend(new BreakError('IPC_ERROR')); else resolveSend(); });
        } catch (error) { rejectSend(error); }
      });
    }

    function signalOwned(signal: NodeJS.Signals): void {
      if (!child || closed || done) return;
      try { child.kill(signal); } catch { add('HARNESS_ERROR'); }
    }

    function stop(reason: string, dimension?: string, limit?: number, observed?: number, overflow?: OverflowDiagnostic): void {
      if (done) return;
      add(reason, dimension, limit, observed, overflow);
      if (stopAt !== undefined) return;
      stopAt = performance.now();
      if (phaseTimer !== undefined) clearTimeout(phaseTimer);
      if (importTimer !== undefined) clearTimeout(importTimer);
      releaseStop();
      void control('CANCEL', { reason }).catch(() => { /* Termination is confirmed independently of IPC. */ });
      stopTimers.push(setTimeout(() => signalOwned('SIGTERM'), 500));
      stopTimers.push(setTimeout(() => signalOwned('SIGKILL'), 1_000));
      stopTimers.push(setTimeout(() => {
        if (!closed) { add('STOP_UNCONFIRMED'); finish(false); }
        else void queue.then(() => finish(true));
      }, 2_000));
    }

    function abort(): void { stop('CANCELLED'); }

    function deadline(kind: 'phase' | 'import', at: number): void {
      const callback = (): void => {
        if (done || (kind === 'import' && loadedDigest !== undefined)) return;
        const observedWall = Date.now();
        const remaining = at - observedWall;
        if (remaining > 0) { deadline(kind, at); return; }
        const declared = kind === 'import' ? request.limits.maxImportMs : request.limits.maxPhaseMs;
        const effective = Math.max(0, at - startedWall);
        const dimension = effective < declared ? (kind === 'import' ? 'effectiveImportMs' : 'campaignRemainingMs')
          : (kind === 'import' ? 'maxImportMs' : 'maxPhaseMs');
        // The diagnostic uses the same clock sample that expired the deadline.
        // Monotonic process/stop durations are recorded separately in finish().
        stop(kind === 'import' ? 'IMPORT_TIMEOUT' : 'PHASE_TIMEOUT', dimension, effective, Math.max(0, observedWall - startedWall));
      };
      const timer = setTimeout(callback, Math.min(MAX_TIMER, Math.max(1, at - Date.now())));
      if (kind === 'phase') phaseTimer = timer; else importTimer = timer;
    }

    function drain(stream: 'stdout' | 'stderr', chunk: Buffer | string): void {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      const previous = outputBytes;
      outputBytes = Math.min(Number.MAX_SAFE_INTEGER, outputBytes + bytes.byteLength);
      if (options.captureOutput && previous < request.limits.maxOutputBytesPerWorker) {
        output[stream].push(Buffer.from(bytes.subarray(0, request.limits.maxOutputBytesPerWorker - previous)));
      }
      if (!done && outputBytes > request.limits.maxOutputBytesPerWorker) {
        stop('BUDGET_EXCEEDED', 'maxOutputBytesPerWorker', request.limits.maxOutputBytesPerWorker, outputBytes);
      }
    }

    function validate(raw: unknown, handle: unknown): WireEnvelope {
      if (handle !== undefined && handle !== null) {
        // Refuse native handles; close the received duplicate, never another PID.
        try {
          const received = handle as { destroy?: () => void; close?: () => void };
          if (typeof received.destroy === 'function') received.destroy(); else received.close?.();
        } catch { /* Invalid transport is already fatal. */ }
        throw new BreakError('IPC_ERROR');
      }
      assertJson(raw);
      const size = Buffer.byteLength(canonical(raw));
      if (size > request.limits.maxMessageBytes) {
        stop('BUDGET_EXCEEDED', 'maxMessageBytes', request.limits.maxMessageBytes, size);
        throw new BreakError('BUDGET_EXCEEDED');
      }
      if (!fields(raw, ENVELOPE_KEYS) || raw.protocolVersion !== VERSION
        || raw.campaignId !== bootstrap.campaignId || raw.caseId !== bootstrap.caseId
        || raw.phase !== bootstrap.phase || raw.workerNonce !== bootstrap.workerNonce
        || !safeCount(raw.seq) || raw.seq !== messageSequence + 1 || !record(raw.data)
        || !['READY', 'EVENT', 'FAULT_INTENT', 'FAULT_APPLIED', 'PHASE_RESULT'].includes(String(raw.type))) {
        throw new BreakError('IPC_ERROR');
      }
      messageSequence = raw.seq;
      eventCount++;
      traceBytes += size;
      if (eventCount > request.limits.maxEventsPerTrial) {
        stop('BUDGET_EXCEEDED', 'maxEventsPerTrial', request.limits.maxEventsPerTrial, eventCount);
        throw new BreakError('BUDGET_EXCEEDED');
      }
      if (traceBytes > request.limits.maxTraceBytesPerTrial) {
        stop('BUDGET_EXCEEDED', 'maxTraceBytesPerTrial', request.limits.maxTraceBytesPerTrial, traceBytes);
        throw new BreakError('BUDGET_EXCEEDED');
      }
      const envelope = raw as unknown as WireEnvelope;
      if (terminalSeen) {
        if (envelope.type === 'EVENT' && envelope.data.kind === 'violation' && typeof envelope.data.reason === 'string') add(envelope.data.reason);
        throw new BreakError('IPC_ERROR');
      }
      if (envelope.type === 'READY') {
        if (ready || !fields(envelope.data, ['pid']) || envelope.data.pid !== child?.pid) throw new BreakError('IPC_ERROR');
        ready = true;
      } else {
        if (!ready || !requestSent) throw new BreakError('IPC_ERROR');
        if (envelope.type === 'EVENT') {
          const kind = envelope.data.kind;
          if (kind === 'loaded') {
            if (loadedDigest !== undefined || !fields(envelope.data, ['kind', 'descriptorDigest'])
              || typeof envelope.data.descriptorDigest !== 'string' || !SHA256.test(envelope.data.descriptorDigest)) throw new BreakError('IPC_ERROR');
            loadedDigest = envelope.data.descriptorDigest;
            if (request.expectedDescriptorDigest !== undefined && loadedDigest !== request.expectedDescriptorDigest) throw new BreakError('INPUT_DRIFT');
            if (importTimer !== undefined) clearTimeout(importTimer);
          } else if (kind === 'operation') {
            if (loadedDigest === undefined || request.phase === 'load' || !record(envelope.data.record)) throw new BreakError('IPC_ERROR');
          } else if (kind === 'violation') {
            if (typeof envelope.data.reason !== 'string' || !REASON.test(envelope.data.reason)) throw new BreakError('IPC_ERROR');
          } else if (kind === 'raw-error') {
            if (!request.captureRawErrors) throw new BreakError('IPC_ERROR');
          } else if (kind !== 'budget') throw new BreakError('IPC_ERROR');
        } else if (envelope.type === 'PHASE_RESULT') {
          payload = resultPayload(envelope.data, request, loadedDigest);
          terminalSeen = true;
          terminalOk = envelope.data.ok === true;
          if (terminalOk && loadedDigest === undefined) throw new BreakError('IPC_ERROR');
          for (const reason of envelope.data.reasonCodes as string[]) add(reason);
          if (importTimer !== undefined) clearTimeout(importTimer);
        } else if (loadedDigest === undefined || request.phase !== 'run' || request.target === undefined) {
          throw new BreakError('IPC_ERROR');
        }
      }
      return envelope;
    }

    async function accept(envelope: WireEnvelope): Promise<void> {
      if (stopAt !== undefined || done) return;
      if (options.onEvent) {
        try {
          const outcome = await Promise.race([
            Promise.resolve().then(() => options.onEvent!(envelope)).then(() => 'accepted' as const),
            stopped.then(() => 'stopped' as const),
          ]);
          if (outcome === 'stopped') return;
        } catch (error) {
          const reason = reasonOf(error);
          if (error instanceof BreakError && (reason === 'BUDGET_EXCEEDED' || reason === 'CANCELLED')) {
            // The recorder also enforces campaign quotas/cancellation. Preserve
            // these operational causes instead of upgrading them to exit 4.
            stop(reason);
          } else {
            add(reason);
            stop('RECORDER_ERROR');
          }
          return;
        }
      }
      if (stopAt !== undefined || done) return;
      events.push(envelope);
      if (envelope.type === 'PHASE_RESULT') terminalAckSent = true;
      await control('ACK', { ackSeq: envelope.seq });
      if (envelope.type === 'PHASE_RESULT') terminalAcked = true;
      if (envelope.type === 'READY') {
        if (stopAt !== undefined || done) return;
        requestSent = true;
        await control('REQUEST', { request: request as unknown as JsonValue });
      }
      if (envelope.type === 'EVENT' && envelope.data.kind === 'violation') stop(String(envelope.data.reason));
      if (envelope.type === 'EVENT' && envelope.data.kind === 'budget') {
        stop('BUDGET_EXCEEDED', typeof envelope.data.dimension === 'string' ? envelope.data.dimension : undefined,
          typeof envelope.data.limit === 'number' ? envelope.data.limit : undefined,
          typeof envelope.data.observed === 'number' ? envelope.data.observed : undefined, {
            ...(typeof envelope.data.observedExact === 'string' ? { observedExact: envelope.data.observedExact } : {}),
            ...(typeof envelope.data.observedCapped === 'boolean' ? { observedCapped: envelope.data.observedCapped } : {}),
          });
      }
    }

    try {
      // Resolves to the packaged worker both from src/ in tests and dist/ in npm.
      child = fork(new URL('../dist/worker.js', import.meta.url), [canonical(bootstrap)], {
        execArgv, env: workerEnvironment(), stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'json',
      });
    } catch (error) {
      add(reasonOf(error));
      finish(true);
      return;
    }
    child.stdout?.on('data', (chunk: Buffer) => drain('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => drain('stderr', chunk));
    child.on('error', () => { if (!done) stop('HARNESS_ERROR'); });
    child.on('message', (raw: unknown, handle: unknown) => {
      if (done) return;
      let envelope: WireEnvelope;
      try { envelope = validate(raw, handle); }
      catch (error) { stop(reasonOf(error) === 'CONFIG_INVALID' ? 'IPC_ERROR' : reasonOf(error)); return; }
      queue = queue.then(() => accept(envelope)).catch((error: unknown) => { stop(reasonOf(error)); });
    });
    child.on('disconnect', () => {
      if (!done && stopAt === undefined && (!terminalSeen || !terminalAckSent)) stop('IPC_ERROR');
    });
    child.on('close', (code, signal) => {
      closed = true;
      closeCode = code;
      closeSignal = signal;
      void queue.then(() => finish(true));
    });
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    deadline('phase', operationalDeadline);
    deadline('import', Math.min(operationalDeadline, startedWall + request.limits.maxImportMs));
  });
}
