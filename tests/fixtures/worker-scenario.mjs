import { appendFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exit as namedExit } from 'node:process';

const mode = process.env.BREAK_WORKER_MODE ?? 'normal';
if (mode === 'import-environment') {
  for (const name of ['NODE_OPTIONS', 'NODE_PATH', 'TSX_TSCONFIG_PATH']) {
    if (process.env[name] !== undefined) throw new Error(`Ambient ${name} reached the worker`);
  }
  if (process.env.NODE_V8_COVERAGE !== '') throw new Error('Coverage propagation was not explicitly disabled');
}
globalThis.__breakWorkerImportMarker = process.pid;
// Deliberate adversarial import observation, not a production-eligible scenario.
if (process.env.BREAK_WORKER_MARKER) appendFileSync(process.env.BREAK_WORKER_MARKER, `${process.pid}\n`);
if (mode === 'import-spin') for (;;) { /* Parent must remain responsive. */ }
if (mode === 'import-pending') await new Promise(() => {});
if (mode === 'import-error') throw new Error('RAW_WORKER_PRIVATE_SENTINEL');

async function writeJson(fs, path, value) {
  const file = await fs.open(path, 'w');
  const bytes = Buffer.from(JSON.stringify(value));
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const result = await file.write(bytes, { offset, length: bytes.length - offset, position: null });
      if (result.bytesWritten <= 0) throw new Error('No progress');
      offset += result.bytesWritten;
    }
  } finally { await file.close(); }
}

function fakeWire(changes) {
  const boot = JSON.parse(process.argv[2]);
  process.send({
    protocolVersion: boot.protocolVersion, campaignId: boot.campaignId, caseId: boot.caseId,
    phase: boot.phase, workerNonce: boot.workerNonce, seq: 3, type: 'EVENT',
    data: { kind: 'operation', record: {} }, ...changes,
  });
}

const scenario = {
  id: 'worker-fixture', version: '1.0.0',
  inputs: {
    projectRoot: dirname(fileURLToPath(import.meta.url)), include: ['worker-scenario.mjs'],
    oracleFiles: ['worker-scenario.mjs'], lockfiles: ['worker-scenario.mjs'],
    envKeys: ['BREAK_WORKER_MODE', 'BREAK_WORKER_MARKER'],
  },
  eligibility: { serialInstrumentedIo: true, noExternalWriters: true, noScenarioSubprocesses: true, scopedIoAcknowledged: true },
  outcomePolicy: { allowReturn: true, allowedErrorCodes: ['ENOSPC'] },
  faultProfiles: [
    { id: 'write-enospc', kind: 'before-error', operation: 'write', code: 'ENOSPC' },
    { id: 'write-short', kind: 'short-write', operation: 'write', prefixBytes: 7 },
  ],
  async setup({ fs }) {
    if (mode === 'setup-spin') for (;;) {}
    if (mode === 'setup-invalid') return undefined;
    if (mode === 'setup-large') return 'S'.repeat(32_768);
    await fs.mkdir('state', { recursive: true });
    await writeJson(fs, 'state/value.json', { before: true });
    return { initial: 'before' };
  },
  async run({ fs, signal }) {
    if (mode === 'run-spin') for (;;) {}
    if (mode === 'run-pending') await new Promise(() => {});
    if (mode === 'run-timer') { setInterval(() => {}, 1_000); return; }
    if (mode === 'run-signal') { await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })); return; }
    if (mode === 'run-ignore-term') {
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1_000);
      await fs.readFile('term-ready');
      await new Promise(() => {});
      return;
    }
    if (mode === 'run-value') return { forbidden: 'RUN_MEMORY_MUST_NOT_CROSS' };
    if (mode === 'run-error') throw Object.assign(new Error('RAW_WORKER_PRIVATE_SENTINEL'), { code: 'ENOSPC' });
    if (mode === 'run-exit') { process.exit(0); return; }
    if (mode === 'run-named-exit-caught') { try { namedExit(0); } catch {} return; }
    if (mode === 'run-exit-late') { setImmediate(() => process.exit(0)); return; }
    if (mode === 'run-beforeexit-exit') {
      process.once('beforeExit', () => setTimeout(() => { try { namedExit(0); } catch {} }, 0));
      return;
    }
    if (mode === 'run-late') { setImmediate(() => { void fs.open('late.txt', 'w').catch(() => {}); }); return; }
    if (mode === 'run-beforeexit-io') {
      process.once('beforeExit', () => { void fs.open('late.txt', 'w').catch(() => {}); });
      return;
    }
    if (mode === 'run-leak') { await fs.open('leaked.txt', 'w'); return; }
    if (mode === 'run-pending-io') { void fs.readFile('missing.txt').catch(() => {}); return; }
    if (mode === 'run-unhandled') { void Promise.reject(new Error('RAW_WORKER_PRIVATE_SENTINEL')); return; }
    if (mode === 'run-disconnect') {
      const handle = await fs.open('disconnect-effect', 'w');
      const bytes = Buffer.from('preserved');
      try {
        let offset = 0;
        while (offset < bytes.length) {
          const result = await handle.write(bytes, { offset, length: bytes.length - offset, position: null });
          if (result.bytesWritten <= 0) throw new Error('No progress before disconnect');
          offset += result.bytesWritten;
        }
      } finally { await handle.close(); }
      // These operations have already obtained their journal ACK. Terminate
      // only the transport, before the worker can publish a terminal result.
      process.disconnect();
      return;
    }
    if (mode === 'run-malformed') { process.send({ invalid: true }); return; }
    if (mode === 'run-duplicate') { fakeWire({ seq: 2 }); return; }
    if (mode === 'run-wrong-nonce') { fakeWire({ workerNonce: 'not-this-worker' }); return; }
    if (mode === 'run-wrong-phase') { fakeWire({ phase: 'setup' }); return; }
    if (mode === 'run-output') { process.stdout.write('O'.repeat(4_096)); return; }
    if (mode === 'run-output-small') { process.stdout.write('captured output'); process.stderr.write('captured error stream'); return; }
    if (mode === 'run-workspace-overflow') {
      const handle = await fs.open('quota-target', 'w');
      try { await handle.write(Buffer.from('x'), { offset: 0, length: 1, position: Number.MAX_SAFE_INTEGER - 1 }); }
      finally { await handle.close(); }
      return;
    }
    if (mode === 'run-wire-large') { fakeWire({ data: { kind: 'raw-error', message: 'L'.repeat(32_768) } }); return; }
    globalThis.__breakRunVolatile = 'in-memory-only';
    await writeJson(fs, 'state/value.json', { after: true });
  },
  async recover({ fs }) {
    if (mode === 'recover-spin') for (;;) {}
    if (mode === 'recover-invalid') return { invalid: () => true };
    if (mode === 'recover-error') throw new Error('RAW_WORKER_PRIVATE_SENTINEL');
    return {
      value: JSON.parse(Buffer.from(await fs.readFile('state/value.json')).toString('utf8')),
      volatile: globalThis.__breakRunVolatile ?? null,
      pid: process.pid,
    };
  },
  checks: [
    {
      id: 'integrity',
      async check({ fs, observation, seedData }) {
        if (mode === 'check-spin') for (;;) {}
        if (mode === 'check-false') return false;
        if (mode === 'check-error') throw new Error('RAW_WORKER_PRIVATE_SENTINEL');
        if (mode === 'check-write') { await fs.open('forbidden.txt', 'w'); return; }
        const persisted = JSON.parse(Buffer.from(await fs.readFile('state/value.json')).toString('utf8'));
        return persisted.after === true && observation.volatile === null && observation.pid !== process.pid
          && seedData.initial === 'before' && typeof fs.open === 'undefined';
      },
    },
    { id: 'second', check() { return true; } },
  ],
};

export const alternative = { ...scenario, id: 'worker-alternative' };
export default scenario;
