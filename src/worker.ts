import { isAbsolute, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import { types as utilTypes } from 'node:util';
import { assertJson, BreakError, canonical, digest, errorInfo, reasonOf } from './core.js';
import { validateLimits, validateScenario } from './config.js';
import { createFsAdapter } from './fs-adapter.js';
import type { AdapterEvent, PhasePayload, PhaseRequest, WireEnvelope } from './internal.js';
import type { WorkerBootstrap, WorkerControl } from './supervisor.js';
import type { JsonValue, Scenario, SetupFsPort } from './types.js';

const VERSION = '1.0.0' as const;
const REASON = /^[A-Z][A-Z0-9_]{0,63}$/;
type Adapter = Awaited<ReturnType<typeof createFsAdapter>>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exact(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

function bootstrapFromArguments(): WorkerBootstrap {
  const parsed: unknown = JSON.parse(process.argv[2] ?? 'null');
  assertJson(parsed);
  if (!exact(parsed, ['protocolVersion', 'campaignId', 'caseId', 'phase', 'workerNonce', 'maxMessageBytes'])
    || parsed.protocolVersion !== VERSION || typeof parsed.campaignId !== 'string' || !parsed.campaignId
    || typeof parsed.caseId !== 'string' || !parsed.caseId || typeof parsed.workerNonce !== 'string' || !parsed.workerNonce
    || !['load', 'setup', 'run', 'recover', 'check'].includes(String(parsed.phase))
    || typeof parsed.maxMessageBytes !== 'number' || !Number.isSafeInteger(parsed.maxMessageBytes) || parsed.maxMessageBytes <= 0) {
    throw new BreakError('IPC_ERROR');
  }
  assertJson(parsed, parsed.maxMessageBytes);
  return parsed as unknown as WorkerBootstrap;
}

/** Raw error capture is explicit and must not invoke arbitrary accessors. */
function textProperty(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  let current: object | null = value;
  for (let depth = 0; current !== null && depth < 8; depth++) {
    if (utilTypes.isProxy(current)) return undefined;
    const property = Object.getOwnPropertyDescriptor(current, key);
    if (property) return 'value' in property && typeof property.value === 'string' ? property.value : undefined;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return undefined;
}

async function startWorker(): Promise<void> {
  if (typeof process.send !== 'function' || !process.connected) throw new BreakError('IPC_ERROR');
  const boot = bootstrapFromArguments();
  const signalController = new AbortController();
  const failures = new Set<string>();
  const budgetNotices: { dimension: string; limit: number; observed: number }[] = [];
  let request: PhaseRequest | undefined;
  let adapter: Adapter | undefined;
  let sequence = 0;
  let controlSequence = 0;
  let wireTail = Promise.resolve();
  let pendingAck: { seq: number; resolve: () => void; reject: (error: unknown) => void } | undefined;
  let hookSettled = false;
  let finalizing = false;
  let disconnectExpected = false;
  let terminalSent = false;
  let payload: PhasePayload = {};
  let resolveRequest!: (value: PhaseRequest) => void;
  let rejectRequest!: (error: unknown) => void;
  const requested = new Promise<PhaseRequest>((resolve, reject) => { resolveRequest = resolve; rejectRequest = reject; });
  // A disconnect may precede the READY ACK; retain rejection for the later await.
  void requested.catch(() => undefined);

  function fatal(reason: string): void {
    failures.add(REASON.test(reason) ? reason : 'HARNESS_ERROR');
    // Only this disposable worker changes exitCode. Never conceal live timers or
    // handles by forcing an exit; the supervisor owns bounded termination.
    process.exitCode = 1;
  }

  function envelope(type: WireEnvelope['type'], data: Record<string, JsonValue>, seq: number): WireEnvelope {
    return {
      protocolVersion: VERSION, campaignId: boot.campaignId, caseId: boot.caseId,
      phase: boot.phase, workerNonce: boot.workerNonce, seq, type, data,
    };
  }

  function emit(type: WireEnvelope['type'], data: Record<string, JsonValue>): Promise<void> {
    const message = envelope(type, data, sequence + 1);
    try {
      // Reserve the exact next sequence before enqueueing. Full-envelope limits
      // are checked before an invalid value can poison the transport queue.
      assertJson(message, boot.maxMessageBytes);
    } catch (error) {
      if (reasonOf(error) === 'BUDGET_EXCEEDED') {
        budgetNotices.push({ dimension: 'maxMessageBytes', limit: boot.maxMessageBytes,
          observed: Buffer.byteLength(canonical(message)) });
      }
      return Promise.reject(error);
    }
    sequence = message.seq;
    process.channel?.ref();
    const task = wireTail.then(async () => {
      if (!process.connected || signalController.signal.aborted) throw new BreakError('IPC_ERROR');
      await new Promise<void>((resolveAck, rejectAck) => {
        pendingAck = { seq: message.seq, resolve: resolveAck, reject: rejectAck };
        try {
          process.send!(message, (error: Error | null) => {
            if (error && pendingAck?.seq === message.seq) {
              const pending = pendingAck;
              pendingAck = undefined;
              pending.reject(new BreakError('IPC_ERROR'));
            }
          });
        } catch (error) {
          pendingAck = undefined;
          rejectAck(error);
        }
      });
    });
    wireTail = task;
    // The returned promise is awaited by its owner; this also protects fatal
    // best-effort notices from becoming unrelated unhandled rejections.
    void task.catch(() => undefined);
    return task.finally(() => {
      if (hookSettled && !finalizing && pendingAck === undefined) process.channel?.unref();
    });
  }

  function sink(event: AdapterEvent): Promise<void> {
    // This is intentionally synchronous before the promise/IPC path. A caught
    // late-call rejection must still make even a disconnected worker exit bad.
    if (event.type === 'EVENT' && event.data.kind === 'violation') {
      fatal(typeof event.data.reason === 'string' ? event.data.reason : 'HARNESS_ERROR');
    }
    return emit(event.type, event.data).catch((error: unknown) => {
      fatal(reasonOf(error) === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : 'RECORDER_ERROR');
      throw error;
    });
  }

  function disconnect(): void {
    disconnectExpected = true;
    if (process.connected) process.disconnect();
    process.removeListener('message', receive);
  }

  function failTransport(reason: string): void {
    fatal(reason);
    signalController.abort(new BreakError(reason));
    const pending = pendingAck;
    pendingAck = undefined;
    pending?.reject(new BreakError(reason));
    rejectRequest(new BreakError(reason));
  }

  function receive(raw: unknown, handle: unknown): void {
    try {
      if (handle !== undefined && handle !== null) throw new BreakError('IPC_ERROR');
      assertJson(raw, boot.maxMessageBytes);
      if (!exact(raw, ['protocolVersion', 'campaignId', 'caseId', 'phase', 'workerNonce', 'seq', 'type', 'data'])
        || raw.protocolVersion !== VERSION || raw.campaignId !== boot.campaignId || raw.caseId !== boot.caseId
        || raw.phase !== boot.phase || raw.workerNonce !== boot.workerNonce
        || typeof raw.seq !== 'number' || !Number.isSafeInteger(raw.seq) || raw.seq !== controlSequence + 1
        || !record(raw.data)) throw new BreakError('IPC_ERROR');
      controlSequence = raw.seq;
      const message = raw as unknown as WorkerControl;
      if (message.type === 'ACK') {
        if (!exact(message.data, ['ackSeq']) || message.data.ackSeq !== pendingAck?.seq) throw new BreakError('IPC_ERROR');
        const pending = pendingAck!;
        pendingAck = undefined;
        pending.resolve();
      } else if (message.type === 'CANCEL') {
        if (!exact(message.data, ['reason']) || typeof message.data.reason !== 'string' || !REASON.test(message.data.reason)) throw new BreakError('IPC_ERROR');
        failTransport(message.data.reason);
        // Revoke immediately even when a hook ignores its signal.
        adapter?.seal();
      } else if (message.type === 'REQUEST') {
        if (request !== undefined || !exact(message.data, ['request']) || !record(message.data.request)) throw new BreakError('IPC_ERROR');
        const candidate = message.data.request as unknown as PhaseRequest;
        const allowed = ['campaignId', 'caseId', 'phase', 'scenario', 'root', 'limits', 'expectedDescriptorDigest', 'seedData', 'observation', 'runOutcome', 'checkId', 'target', 'captureRawErrors'];
        if (Object.keys(candidate).some((key) => !allowed.includes(key))
          || candidate.campaignId !== boot.campaignId || candidate.caseId !== boot.caseId || candidate.phase !== boot.phase
          || !record(candidate.scenario) || typeof candidate.scenario.modulePath !== 'string'
          || !isAbsolute(candidate.scenario.modulePath) || !['.js', '.mjs', '.ts'].includes(extname(candidate.scenario.modulePath))
          || typeof candidate.root !== 'string' || !isAbsolute(candidate.root)
          || (candidate.target !== undefined && candidate.phase !== 'run')) throw new BreakError('IPC_ERROR');
        const limits = validateLimits(candidate.limits);
        if (limits.maxMessageBytes !== boot.maxMessageBytes || canonical(limits) !== canonical(candidate.limits)) throw new BreakError('IPC_ERROR');
        request = candidate;
        resolveRequest(candidate);
      } else throw new BreakError('IPC_ERROR');
    } catch (error) {
      failTransport(reasonOf(error) === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : 'IPC_ERROR');
      disconnect();
    }
  }

  async function rawError(error: unknown): Promise<void> {
    if (!request?.captureRawErrors) return;
    const details: Record<string, JsonValue> = { ...errorInfo(error) };
    const message = textProperty(error, 'message');
    const stack = textProperty(error, 'stack');
    if (message !== undefined) details.message = message;
    if (stack !== undefined) details.stack = stack;
    await emit('EVENT', { kind: 'raw-error', error: details });
  }

  function jsonCopy(value: unknown): JsonValue {
    const key = boot.phase === 'setup' ? 'seedData' : 'observation';
    const proposed: Record<string, unknown> = { ...payload, [key]: value };
    if (adapter) proposed.fsState = adapter.state();
    const observed = Buffer.byteLength(canonical(envelope('PHASE_RESULT', {
      ok: failures.size === 0, reasonCodes: [...failures], payload: proposed as JsonValue,
    }, sequence + 1)));
    if (observed > boot.maxMessageBytes) {
      budgetNotices.push({ dimension: 'maxMessageBytes', limit: boot.maxMessageBytes, observed });
      throw new BreakError('BUDGET_EXCEEDED');
    }
    return JSON.parse(canonical(value)) as JsonValue;
  }

  function snapshotState(): void {
    if (!adapter) return;
    const state = adapter.state();
    payload.fsState = {
      activeOperations: state.activeOperations, openHandles: state.openHandles,
      reasonCodes: [...state.reasonCodes], confirmedFaults: state.confirmedFaults,
    };
    for (const reason of state.reasonCodes) fatal(reason);
    if (state.activeOperations !== 0 || state.openHandles !== 0) fatal('LEAKED_RESOURCE');
    if (state.confirmedFaults > 1 || (boot.phase !== 'run' && state.confirmedFaults !== 0)) fatal('HARNESS_ERROR');
  }

  async function finishWorker(): Promise<void> {
    // beforeExit is reached only after the application's referenced work drains.
    // The unreferenced IPC listener alone does not manufacture quiescence.
    process.channel?.ref();
    snapshotState();
    if (process.exitCode !== undefined && Number(process.exitCode) !== 0 && failures.size === 0) fatal('HARNESS_ERROR');
    if (!signalController.signal.aborted && process.connected) {
      for (const budget of budgetNotices.splice(0)) await emit('EVENT', { kind: 'budget', ...budget });
      let data: Record<string, JsonValue> = {
        ok: failures.size === 0, reasonCodes: [...failures], payload: payload as unknown as JsonValue,
      };
      try {
        assertJson(envelope('PHASE_RESULT', data, sequence + 1), boot.maxMessageBytes);
      } catch (error) {
        const reason = reasonOf(error);
        fatal(reason);
        const observed = reason === 'BUDGET_EXCEEDED'
          ? Buffer.byteLength(canonical(envelope('PHASE_RESULT', data, sequence + 1))) : undefined;
        if (observed !== undefined) await emit('EVENT', { kind: 'budget', dimension: 'maxMessageBytes', limit: boot.maxMessageBytes, observed });
        // Retain safe resource metadata; never truncate an observation into a
        // success-shaped value or send a RUN return payload across the boundary.
        payload = payload.fsState === undefined ? {} : { fsState: payload.fsState };
        data = { ok: false, reasonCodes: [...failures], payload: payload as unknown as JsonValue };
      }
      terminalSent = true;
      await emit('PHASE_RESULT', data);
    }
    // Counts were captured before disposing owned adapter resources. Leaked
    // application handles remain a failed lifecycle even if disposal succeeds.
    if (adapter) await adapter.dispose();
    disconnect();
  }

  function monitorFatal(error: unknown): void {
    fatal('HARNESS_ERROR');
    void emit('EVENT', { kind: 'violation', reason: 'HARNESS_ERROR' }).catch(() => undefined);
    if (request?.captureRawErrors) void rawError(error).catch(() => undefined);
  }

  process.on('message', receive);
  process.on('disconnect', () => {
    if (!disconnectExpected) failTransport('IPC_ERROR');
  });
  // Monitoring does not suppress Node's default uncaught-exception behavior.
  process.on('uncaughtExceptionMonitor', monitorFatal);
  process.on('beforeExit', () => {
    if (!hookSettled || finalizing) return;
    finalizing = true;
    void finishWorker().catch((error: unknown) => {
      fatal(reasonOf(error));
      disconnect();
    });
  });
  process.on('exit', () => {
    // Recheck sticky state synchronously, including calls from late callbacks.
    snapshotState();
    if (!terminalSent || failures.size > 0) process.exitCode = 1;
  });

  // A scenario's explicit exit is infrastructure failure, even if called with
  // zero after PHASE_RESULT or caught by application code. This guard exists
  // only in the disposable worker; it never forces exit or touches the SDK host.
  // Trusted scenarios remain the model: private native escape hatches such as
  // process.reallyExit are not a hostile-code sandbox guarantee.
  process.exit = (): never => {
    fatal('HARNESS_ERROR');
    void emit('EVENT', { kind: 'violation', reason: 'HARNESS_ERROR' }).catch(() => undefined);
    throw new BreakError('HARNESS_ERROR', 'Explicit process exit is not a phase result');
  };
  syncBuiltinESMExports();

  await emit('READY', { pid: process.pid });
  const selected = await requested;
  let imported = false;
  try {
    const namespace: unknown = await import(pathToFileURL(selected.scenario.modulePath).href);
    if (!record(namespace)) throw new BreakError('CONFIG_INVALID');
    const scenarioValue = namespace[selected.scenario.exportName ?? 'default'];
    const description = validateScenario(scenarioValue);
    const descriptorDigest = digest('descriptor', description);
    if (selected.expectedDescriptorDigest !== undefined && descriptorDigest !== selected.expectedDescriptorDigest) throw new BreakError('INPUT_DRIFT');
    if (signalController.signal.aborted) throw new BreakError('CANCELLED');
    imported = true;
    await emit('EVENT', { kind: 'loaded', descriptorDigest });
    if (signalController.signal.aborted) throw new BreakError('CANCELLED');
    if (selected.phase === 'check' && !description.checks.includes(selected.checkId ?? '')) throw new BreakError('CONFIG_INVALID');
    if (selected.phase === 'load') {
      payload.descriptor = description;
    } else {
      const scenario = scenarioValue as Scenario;
      adapter = await createFsAdapter({
        root: selected.root, phase: selected.phase, limits: selected.limits, sink,
        ...(selected.target === undefined ? {} : { target: selected.target }),
      });
      let value: unknown;
      let thrown: unknown;
      let didThrow = false;
      try {
        if (signalController.signal.aborted) throw new BreakError('CANCELLED');
        if (selected.phase === 'setup') {
          value = await scenario.setup({ fs: adapter.fs as SetupFsPort, signal: signalController.signal });
        } else if (selected.phase === 'run') {
          value = await scenario.run({ fs: adapter.fs, seedData: selected.seedData!, signal: signalController.signal });
        } else if (selected.phase === 'recover') {
          value = await scenario.recover({ fs: adapter.fs, seedData: selected.seedData!, runOutcome: selected.runOutcome!, signal: signalController.signal });
        } else {
          const check = scenario.checks.find((entry) => entry.id === selected.checkId);
          if (!check) throw new BreakError('CONFIG_INVALID');
          value = await check.check({
            fs: adapter.observer, observation: selected.observation!, runOutcome: selected.runOutcome!,
            seedData: selected.seedData!, signal: signalController.signal,
          });
        }
      } catch (error) { didThrow = true; thrown = error; }
      finally {
        // No await, serialization, logging, or terminal IPC may precede this.
        adapter.seal();
      }
      if (didThrow) await rawError(thrown);
      if (selected.phase === 'run') {
        if (didThrow) payload.runOutcome = { kind: 'threw', error: errorInfo(thrown) };
        else if (value !== undefined) fatal('CONFIG_INVALID');
        else payload.runOutcome = { kind: 'returned' };
      } else if (selected.phase === 'check') {
        if (!didThrow && value !== undefined && typeof value !== 'boolean') fatal('CONFIG_INVALID');
        else payload.check = didThrow
          ? { id: selected.checkId!, status: 'FAILED', error: errorInfo(thrown) }
          : { id: selected.checkId!, status: value === false ? 'FAILED' : 'PASSED' };
      } else if (didThrow) {
        const reason = reasonOf(thrown);
        fatal(selected.phase === 'recover' ? 'RECOVERY_FAILED' : (reason === 'HARNESS_ERROR' ? 'CONFIG_INVALID' : reason));
      } else {
        try {
          const copy = jsonCopy(value);
          if (selected.phase === 'setup') payload.seedData = copy;
          else payload.observation = copy;
        } catch (error) {
          const reason = reasonOf(error);
          fatal(selected.phase === 'recover' ? 'RECOVERY_FAILED' : reason);
          if (reason === 'BUDGET_EXCEEDED') fatal(reason);
        }
      }
      snapshotState();
    }
  } catch (error) {
    const reason = reasonOf(error);
    fatal(!imported && reason === 'HARNESS_ERROR' ? 'CONFIG_INVALID' : reason);
    try { await rawError(error); } catch (captureError) { fatal(reasonOf(captureError)); }
  } finally {
    if (adapter) { adapter.seal(); snapshotState(); }
    hookSettled = true;
    // A timer, socket or other referenced application resource now delays
    // beforeExit and is bounded by the supervisor's original phase deadline.
    process.channel?.unref();
  }
}

void startWorker().catch(() => {
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
