import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import type { BigIntStats } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, open, rename, unlink, rm, stat, symlink, link, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createFsAdapter } from '../src/fs-adapter.js';
import { DEFAULT_LIMITS } from '../src/config.js';
import { errorInfo, sha256 } from '../src/core.js';
import type { AdapterEvent, EventSink, FaultTarget, OperationRecord } from '../src/internal.js';
import type { FaultProfile, Limits, OpenFlags, Phase, SetupFsPort, WriteOptions, WriteResult } from '../src/types.js';

type Seed = Record<string, string | Uint8Array>;
type Adapter = ReturnType<typeof createFsAdapter>;
const bytes = Buffer.from('0123456789abcdefghijklmnopqrstuv');
const full: WriteOptions = { offset: 0, length: 32, position: null };

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function records(events: AdapterEvent[]): OperationRecord[] {
  return events.filter(event => event.type === 'EVENT' && event.data.kind === 'operation')
    .map(event => event.data.record as unknown as OperationRecord);
}

function confirmed(events: AdapterEvent[]): AdapterEvent[] {
  return events.filter(event => event.type === 'FAULT_APPLIED');
}

function workspace(events: AdapterEvent[]): number {
  const event = events.filter(event => event.type === 'EVENT' && event.data.kind === 'operation').at(-1);
  assert.equal(typeof event?.data.workspaceBytes, 'number');
  return event!.data.workspaceBytes as number;
}

async function make(t: TestContext, seed: Seed = {}, options: {
  phase?: Phase; target?: FaultTarget; limits?: Partial<Limits>; sink?: EventSink;
} = {}) {
  const base = await mkdtemp(join(tmpdir(), 'break-adapter-'));
  const root = join(base, 'root');
  await mkdir(root);
  for (const [path, content] of Object.entries(seed)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const events: AdapterEvent[] = [];
  const adapter = createFsAdapter({
    root, phase: options.phase ?? 'run', limits: { ...DEFAULT_LIMITS, ...options.limits },
    ...(options.target === undefined ? {} : { target: options.target }),
    sink: async event => {
      events.push(structuredClone(event));
      await options.sink?.(event);
    },
  });
  t.after(async () => { await adapter.dispose(); await rm(base, { recursive: true, force: true }); });
  return { ...adapter, root, base, events };
}

async function writing(fs: SetupFsPort, payload = bytes, options = full): Promise<void> {
  const handle = await fs.open('target', 'r+');
  try { await handle.write(payload, options); }
  finally { await handle.close(); }
}

async function plan(t: TestContext, seed: Seed, action: (fs: SetupFsPort) => Promise<void>, profile: FaultProfile): Promise<FaultTarget> {
  const baseline = await make(t, seed);
  await action(baseline.fs);
  assert.deepEqual(baseline.seal().reasonCodes, []);
  const trace = records(baseline.events);
  const point = trace.find(record => record.point.operation === profile.operation)?.point;
  assert.ok(point, 'baseline contains the requested operation');
  return { point, profile, prefix: trace.slice(0, point.index - 1) };
}

test('AT-009: nofault surface agrees with native bytes, offsets, cursor, errors and handle results', async t => {
  const port = await make(t, { original: Buffer.alloc(24, 46) });
  const direct = join(port.base, 'direct');
  await mkdir(direct);
  await writeFile(join(direct, 'original'), Buffer.alloc(24, 46));
  const p = await port.fs.open('original', 'r+');
  const n = await open(join(direct, 'original'), 'r+');
  const buffer = Buffer.from('!abcdefgh?');
  try {
    for (const request of [
      { offset: 1, length: 3, position: null },
      { offset: 4, length: 2, position: 12 },
      { offset: 6, length: 2, position: null },
      { offset: buffer.length, length: 0, position: 30 },
    ]) {
      const actual = await p.write(buffer, request);
      const expected = await n.write(buffer, request.offset, request.length, request.position);
      assert.equal(actual.bytesWritten, expected.bytesWritten);
      assert.equal(actual.buffer, buffer);
    }
    await p.sync();
    await n.sync();
  } finally { await p.close(); await n.close(); }
  assert.deepEqual(await port.fs.readFile('original'), await readFile(join(direct, 'original')));
  await port.fs.rename('original', 'renamed');
  await rename(join(direct, 'original'), join(direct, 'renamed'));
  assert.deepEqual(await readFile(join(port.root, 'renamed')), await readFile(join(direct, 'renamed')));
  for (const flags of ['r', 'r+', 'wx'] as OpenFlags[]) {
    const path = flags === 'wx' ? 'renamed' : 'missing';
    let a: unknown, b: unknown;
    try { await port.fs.open(path, flags); } catch (error) { a = error; }
    try { await open(join(direct, path), flags); } catch (error) { b = error; }
    assert.deepEqual(errorInfo(a), errorInfo(b));
  }
  await port.fs.unlink('renamed');
  await unlink(join(direct, 'renamed'));
  await assert.rejects(port.fs.readFile('renamed'), { code: 'ENOENT' });
  assert.equal(workspace(port.events), 0);
  assert.deepEqual(port.seal(), { activeOperations: 0, openHandles: 0, reasonCodes: [], confirmedFaults: 0 });
  const trace = records(port.events);
  assert.equal(trace[0]!.point.mode, 0o666);
  assert.equal(trace[0]!.point.logicalId, undefined);
  assert.deepEqual(trace[0]!.result, { kind: 'returned', logicalId: 'h1' });
  assert.deepEqual(trace.map(record => record.point.index), trace.map((_, i) => i + 1));
});

test('AT-010: before-error matrix leaves the corresponding native effect absent', async t => {
  const cases: { operation: 'open' | 'write' | 'sync' | 'rename' | 'unlink'; code: 'EACCES' | 'EMFILE' | 'ENOSPC' | 'EIO'; flags?: OpenFlags }[] = [
    { operation: 'open', code: 'EACCES', flags: 'r' },
    { operation: 'open', code: 'EACCES', flags: 'r+' },
    { operation: 'open', code: 'EACCES', flags: 'w' },
    { operation: 'open', code: 'EACCES', flags: 'wx' },
    { operation: 'open', code: 'EMFILE', flags: 'r' },
    { operation: 'open', code: 'EMFILE', flags: 'r+' },
    { operation: 'open', code: 'EMFILE', flags: 'w' },
    { operation: 'open', code: 'EMFILE', flags: 'wx' },
    { operation: 'open', code: 'ENOSPC', flags: 'w' },
    { operation: 'open', code: 'ENOSPC', flags: 'wx' },
    { operation: 'write', code: 'ENOSPC' }, { operation: 'write', code: 'EIO' },
    { operation: 'sync', code: 'EIO' },
    { operation: 'rename', code: 'EACCES' }, { operation: 'rename', code: 'EIO' },
    { operation: 'unlink', code: 'EACCES' }, { operation: 'unlink', code: 'EIO' },
  ];
  for (const item of cases) await t.test(`${item.operation}/${item.code}/${item.flags ?? ''}`, async sub => {
    const seed: Seed = item.flags === 'wx' ? {} : { target: 'old-checkpoint' };
    const action = async (fs: SetupFsPort): Promise<void> => {
      if (item.operation === 'open') { const h = await fs.open('target', item.flags!); await h.close(); }
      else if (item.operation === 'rename') await fs.rename('target', 'destination');
      else if (item.operation === 'unlink') await fs.unlink('target');
      else {
        const h = await fs.open('target', 'r+');
        try {
          if (item.operation === 'sync') await h.sync();
          else await h.write(bytes, full);
        } finally { await h.close(); }
      }
    };
    const profile: FaultProfile = { id: 'matrix', kind: 'before-error', operation: item.operation, code: item.code };
    const target = await plan(sub, seed, action, profile);
    const trial = await make(sub, seed, { target });
    await assert.rejects(action(trial.fs), error => {
      const value = error as NodeJS.ErrnoException;
      assert.equal(value.code, item.code);
      assert.equal(value.syscall, item.operation === 'sync' ? 'fsync' : item.operation);
      assert.equal(value.path, 'target');
      return true;
    });
    if (item.flags === 'wx') await assert.rejects(stat(join(trial.root, 'target')), { code: 'ENOENT' });
    else assert.equal((await readFile(join(trial.root, 'target'))).toString(), 'old-checkpoint');
    await assert.rejects(stat(join(trial.root, 'destination')), { code: 'ENOENT' });
    assert.equal(confirmed(trial.events).length, 1);
    assert.deepEqual(confirmed(trial.events)[0]!.data.nativeOutcome, { kind: 'not-called' });
    assert.equal(trial.seal().confirmedFaults, 1);
    assert.deepEqual(trial.state().reasonCodes, []);
  });
});

test('AT-010: before-error sync does not call the native sync method', async t => {
  const seed = { target: 'checkpoint' };
  const action = async (fs: SetupFsPort) => {
    const handle = await fs.open('target', 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
  };
  const target = await plan(t, seed, action, { id: 'sync-proof', kind: 'before-error', operation: 'sync', code: 'EIO' });
  const trial = await make(t, seed, { target });
  const control = await make(t, seed);
  const probe = await open(join(trial.root, 'target'), 'r+');
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  const original = prototype.sync;
  await probe.close();
  let calls = 0;
  const monitor = t.mock.method(prototype, 'sync', async function (this: FileHandle) {
    calls++;
    return original.call(this);
  });
  try {
    await assert.rejects(action(trial.fs), { code: 'EIO' });
    assert.equal(calls, 0);
    await action(control.fs);
    assert.equal(calls, 1, 'positive control delegates to the real native method');
  } finally { monitor.mock.restore(); }
});

test('AT-011: short-write performs exactly seven requested bytes and preserves buffer identity', async t => {
  const seed = { target: Buffer.alloc(32, 46) };
  const payload = Buffer.concat([Buffer.from('prefix!'), bytes, Buffer.from('!suffix')]);
  const request = { offset: 7, length: 32, position: null };
  const target = await plan(t, seed, fs => writing(fs, payload, request), { id: 'short', kind: 'short-write', operation: 'write', prefixBytes: 7 });
  const trial = await make(t, seed, { target });
  const handle = await trial.fs.open('target', 'r+');
  const result = await handle.write(payload, request);
  assert.equal(result.bytesWritten, 7);
  assert.equal(result.buffer, payload);
  assert.deepEqual(await readFile(join(trial.root, 'target')), Buffer.concat([bytes.subarray(0, 7), Buffer.alloc(25, 46)]));
  // A retry is ordinary I/O and advances from the actual native cursor, not the requested length.
  await handle.write(payload, { offset: 14, length: 25, position: null });
  await handle.close();
  assert.deepEqual(await readFile(join(trial.root, 'target')), bytes);
  assert.equal(confirmed(trial.events).length, 1);
  const applied = confirmed(trial.events)[0]!;
  assert.deepEqual(applied.data.nativeOutcome, { kind: 'returned', bytesWritten: 7 });
  assert.equal((applied.data.point as Record<string, unknown>).dataDigest, sha256(bytes));
  assert.deepEqual(trial.seal().reasonCodes, []);
});

test('AT-012: partial-write-error leaves the real prefix; before-error leaves the original state', async t => {
  const seed = { target: Buffer.alloc(32, 46) };
  const partial = await plan(t, seed, writing, { id: 'partial', kind: 'partial-write-error', operation: 'write', code: 'ENOSPC', prefixBytes: 7 });
  const trial = await make(t, seed, { target: partial });
  await assert.rejects(writing(trial.fs), { code: 'ENOSPC', syscall: 'write', path: 'target' });
  assert.deepEqual(await readFile(join(trial.root, 'target')), Buffer.concat([bytes.subarray(0, 7), Buffer.alloc(25, 46)]));
  const before = { ...partial, profile: { id: 'before', kind: 'before-error', operation: 'write', code: 'ENOSPC' } as FaultProfile };
  const untouched = await make(t, seed, { target: before });
  await assert.rejects(writing(untouched.fs), { code: 'ENOSPC' });
  assert.deepEqual(await readFile(join(untouched.root, 'target')), Buffer.alloc(32, 46));
  assert.equal(trial.seal().confirmedFaults, 1);
  assert.equal(untouched.seal().confirmedFaults, 1);
});

test('AT-011: explicit positions do not move the native cursor after a short write', async t => {
  const seed = { target: Buffer.alloc(40, 46) };
  const request = { offset: 0, length: 32, position: 8 };
  const target = await plan(t, seed, fs => writing(fs, bytes, request), { id: 'position', kind: 'short-write', operation: 'write', prefixBytes: 7 });
  const trial = await make(t, seed, { target });
  const h = await trial.fs.open('target', 'r+');
  await h.write(bytes, request);
  await h.write(Buffer.from('XY'), { offset: 0, length: 2, position: null });
  await h.close();
  const expected = Buffer.alloc(40, 46);
  expected.write('XY');
  bytes.copy(expected, 8, 0, 7);
  assert.deepEqual(await readFile(join(trial.root, 'target')), expected);
});

test('AT-013: request drift disarms rather than retargeting a later write', async t => {
  const seed = { target: Buffer.alloc(32, 46), other: Buffer.alloc(32, 46) };
  const target = await plan(t, seed, writing, { id: 'short', kind: 'short-write', operation: 'write', prefixBytes: 7 });
  for (const change of ['path', 'data', 'length', 'position', 'mode', 'order']) await t.test(change, async sub => {
    const trial = await make(sub, seed, { target });
    if (change === 'order') await trial.fs.readFile('target');
    const h = await trial.fs.open(change === 'path' ? 'other' : 'target', 'r+', change === 'mode' ? 0o600 : 0o666);
    const payload = change === 'data' ? Buffer.alloc(32, 65) : bytes;
    await h.write(payload, { offset: 0, length: change === 'length' ? 31 : 32, position: change === 'position' ? 1 : null });
    await h.write(bytes, full);
    await h.close();
    assert.equal(confirmed(trial.events).length, 0);
    assert.ok(trial.seal().reasonCodes.includes('TRACE_DRIFT'));
  });
});

test('AT-013: pretarget result drift and logical handle drift prevent confirmation', async t => {
  const seed = { seed: 'old', target: Buffer.alloc(32, 46) };
  const action = async (fs: SetupFsPort) => { await fs.readFile('seed'); await writing(fs); };
  const target = await plan(t, seed, action, { id: 'prefix', kind: 'short-write', operation: 'write', prefixBytes: 7 });
  const trial = await make(t, { ...seed, seed: 'new' }, { target });
  await action(trial.fs);
  assert.equal(confirmed(trial.events).length, 0);
  assert.ok(trial.seal().reasonCodes.includes('TRACE_DRIFT'));
  const wrongHandle = structuredClone(target);
  wrongHandle.point.logicalId = 'h2';
  const second = await make(t, seed, { target: wrongHandle });
  await action(second.fs);
  assert.equal(confirmed(second.events).length, 0);
  assert.ok(second.seal().reasonCodes.includes('TRACE_DRIFT'));
});

test('AT-013: only the requested byte slice participates in matching', async t => {
  const seed = { target: Buffer.alloc(32, 46) };
  const original = Buffer.concat([Buffer.from('aaa'), bytes]);
  const request = { offset: 3, length: 32, position: null };
  const target = await plan(t, seed, fs => writing(fs, original, request), { id: 'slice', kind: 'short-write', operation: 'write', prefixBytes: 7 });
  const trial = await make(t, seed, { target });
  const changedOutside = Buffer.concat([Buffer.from('zzz'), bytes]);
  await writing(trial.fs, changedOutside, request);
  assert.equal(trial.seal().confirmedFaults, 1);
  assert.deepEqual(trial.state().reasonCodes, []);
});

test('AT-014: setup and recovery never arm a supplied fault target', async t => {
  const seed = { target: Buffer.alloc(32, 46) };
  const target = await plan(t, seed, writing, { id: 'short', kind: 'short-write', operation: 'write', prefixBytes: 7 });
  for (const phase of ['setup', 'recover'] as const) {
    const trial = await make(t, seed, { phase, target });
    await writing(trial.fs);
    assert.deepEqual(await readFile(join(trial.root, 'target')), bytes);
    assert.equal(trial.seal().confirmedFaults, 0);
    assert.equal(trial.events.some(event => event.type === 'FAULT_INTENT'), false);
  }
  const missed = await make(t, seed, { target });
  assert.deepEqual(missed.seal().reasonCodes, []); // The engine classifies clean nonexercise from count zero.
  assert.equal(missed.state().confirmedFaults, 0);
});

test('AT-014: intent ACK precedes native effect and applied ACK precedes delivery', { timeout: 10_000 }, async t => {
  const seed = { target: Buffer.alloc(32, 46) };
  const target = await plan(t, seed, writing, { id: 'ack', kind: 'short-write', operation: 'write', prefixBytes: 7 });
  const intentSeen = deferred(), allowIntent = deferred(), appliedSeen = deferred(), allowApplied = deferred();
  const trial = await make(t, seed, { target, sink: async event => {
    if (event.type === 'FAULT_INTENT') { intentSeen.resolve(); await allowIntent.promise; }
    if (event.type === 'FAULT_APPLIED') { appliedSeen.resolve(); await allowApplied.promise; }
  } });
  const h = await trial.fs.open('target', 'r+');
  let delivered = false;
  const result = h.write(bytes, full).then(value => { delivered = true; return value; });
  await intentSeen.promise;
  assert.deepEqual(await readFile(join(trial.root, 'target')), Buffer.alloc(32, 46));
  assert.equal(delivered, false);
  allowIntent.resolve();
  await appliedSeen.promise;
  assert.deepEqual(await readFile(join(trial.root, 'target')), Buffer.concat([bytes.subarray(0, 7), Buffer.alloc(25, 46)]));
  assert.equal(delivered, false);
  assert.equal(trial.state().confirmedFaults, 0);
  allowApplied.resolve();
  assert.equal((await result).bytesWritten, 7);
  await h.close();
  assert.equal(trial.seal().confirmedFaults, 1);
});

test('AT-014: a rejected evidence ACK never confirms an effect', async t => {
  const seed = { target: Buffer.alloc(32, 46) };
  const target = await plan(t, seed, writing, { id: 'ack-failure', kind: 'short-write', operation: 'write', prefixBytes: 7 });
  for (const failure of ['FAULT_INTENT', 'FAULT_APPLIED'] as const) await t.test(failure, async sub => {
    const trial = await make(sub, seed, { target, sink: async event => { if (event.type === failure) throw new Error('recorder unavailable'); } });
    await assert.rejects(writing(trial.fs), { code: 'RECORDER_ERROR' });
    assert.equal(trial.state().confirmedFaults, 0);
    assert.ok(trial.state().reasonCodes.includes('RECORDER_ERROR'));
    const expected = failure === 'FAULT_INTENT' ? Buffer.alloc(32, 46) : Buffer.concat([bytes.subarray(0, 7), Buffer.alloc(25, 46)]);
    assert.deepEqual(await readFile(join(trial.root, 'target')), expected);
  });
});

test('AT-011: an unexpectedly short backend result is observed but never confirmed', async t => {
  const seed = { target: Buffer.alloc(32, 46) };
  const target = await plan(t, seed, writing, { id: 'backend-short', kind: 'short-write', operation: 'write', prefixBytes: 7 });
  const trial = await make(t, seed, { target });
  const probe = await open(join(trial.root, 'target'), 'r+');
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  const original: (this: FileHandle, buffer: Uint8Array, offset: number, length: number, position: number | null) => Promise<WriteResult> = prototype.write;
  await probe.close();
  // This negative control delegates real I/O with one fewer byte; it is a backend test double.
  const mock = t.mock.method(prototype, 'write', async function (this: FileHandle, buffer: Uint8Array, offset: number, length: number, position: number | null) {
    return original.call(this, buffer, offset, length - 1, position);
  });
  try { await assert.rejects(writing(trial.fs), { code: 'HARNESS_ERROR' }); }
  finally { mock.mock.restore(); }
  assert.deepEqual(await readFile(join(trial.root, 'target')), Buffer.concat([bytes.subarray(0, 6), Buffer.alloc(26, 46)]));
  assert.equal(confirmed(trial.events).length, 0);
  assert.equal(trial.state().confirmedFaults, 0);
  const observed = trial.events.find(event => event.type === 'EVENT' && event.data.effect !== undefined);
  assert.equal((observed?.data.effect as Record<string, unknown>).bytesWritten, 6);
  assert.ok(trial.seal().reasonCodes.includes('HARNESS_ERROR'));
});

test('AT-012: a real EBADF during a planned prefix is not relabeled as injected ENOSPC', async t => {
  const seed = { target: Buffer.alloc(32, 46) };
  const baseline = await make(t, seed);
  const h = await baseline.fs.open('target', 'r');
  await assert.rejects(h.write(bytes, full), { code: 'EBADF' });
  await h.close();
  const trace = records(baseline.events);
  const point = trace.find(item => item.point.operation === 'write')!.point;
  const target: FaultTarget = { point, prefix: trace.slice(0, point.index - 1), profile: { id: 'real-error', kind: 'partial-write-error', operation: 'write', code: 'ENOSPC', prefixBytes: 7 } };
  const trial = await make(t, seed, { target });
  const readOnly = await trial.fs.open('target', 'r');
  await assert.rejects(readOnly.write(bytes, full), { code: 'HARNESS_ERROR' });
  await readOnly.close();
  assert.deepEqual(await readFile(join(trial.root, 'target')), Buffer.alloc(32, 46));
  assert.equal(confirmed(trial.events).length, 0);
  const observed = trial.events.find(event => event.data.effect !== undefined && event.type === 'EVENT');
  const effect = observed?.data.effect as { nativeOutcome: { error: { code: string } } };
  assert.equal(effect.nativeOutcome.error.code, 'EBADF');
});

test('AT-008: concurrent calls are refused without silently serializing their effects', async t => {
  const trial = await make(t, { target: '----' });
  const h = await trial.fs.open('target', 'r+');
  const first = h.write(Buffer.from('A'), { offset: 0, length: 1, position: 0 });
  const second = h.write(Buffer.from('B'), { offset: 0, length: 1, position: 1 });
  await assert.rejects(second, { code: 'UNSUPPORTED_CONCURRENCY' });
  await first;
  await h.close();
  assert.equal((await readFile(join(trial.root, 'target'))).toString(), 'A---');
  assert.ok(trial.seal().reasonCodes.includes('UNSUPPORTED_CONCURRENCY'));
  assert.equal(records(trial.events).filter(record => record.point.operation === 'write').length, 1);
});

test('AT-009/021: real prefix then native rejection keeps subsequent unknown-cursor accounting exact', async t => {
  const trial = await make(t, { target: '' }, { limits: { maxWorkspaceBytes: 8 } });
  const probe = await open(join(trial.root, 'target'), 'r+');
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  const original: (this: FileHandle, buffer: Uint8Array, offset: number, length: number, position: number | null) => Promise<WriteResult> = prototype.write;
  await probe.close();
  let rejectOnce = true;
  // Backend test double, not a claimed naturally reproduced kernel failure:
  // delegate real two-byte I/O, then hide its exact cursor movement behind EIO.
  const mock = t.mock.method(prototype, 'write', async function (this: FileHandle, buffer: Uint8Array, offset: number, length: number, position: number | null) {
    if (rejectOnce) {
      rejectOnce = false;
      assert.equal(length, 4);
      assert.equal(position, null);
      assert.equal((await original.call(this, buffer, offset, 2, position)).bytesWritten, 2);
      throw Object.assign(new Error('Backend double rejected after a real prefix'), { code: 'EIO' });
    }
    return original.call(this, buffer, offset, length, position);
  });
  const handle = await trial.fs.open('target', 'r+');
  try {
    await assert.rejects(handle.write(Buffer.from('abcd'), { offset: 0, length: 4, position: null }), { code: 'EIO' });
    assert.equal(workspace(trial.events), 2);
    assert.equal((await readFile(join(trial.root, 'target'))).toString(), 'ab');
    await handle.write(Buffer.from('XY'), { offset: 0, length: 2, position: null });
    assert.equal(workspace(trial.events), 4);
    assert.equal((await readFile(join(trial.root, 'target'))).toString(), 'abXY');
    await handle.write(Buffer.from('Z'), { offset: 0, length: 1, position: 1 });
    assert.equal(workspace(trial.events), 4);
    await handle.write(Buffer.from('!'), { offset: 0, length: 1, position: null });
    assert.equal(workspace(trial.events), 5);
    assert.equal((await readFile(join(trial.root, 'target'))).toString(), 'aZXY!');
  } finally { mock.mock.restore(); await handle.close(); }
  assert.equal(confirmed(trial.events).length, 0);
  assert.equal(trial.state().confirmedFaults, 0);
  assert.deepEqual(trial.seal().reasonCodes, []);
});

test('AT-019: seal revokes synchronously; caught late calls cannot change files or clear invalidity', async t => {
  let notified = false;
  const trial = await make(t, { target: 'old' }, { sink: event => {
    if (event.type === 'EVENT' && event.data.kind === 'violation') notified = true;
    return Promise.resolve();
  } });
  const h = await trial.fs.open('target', 'r+');
  await h.close();
  assert.deepEqual(trial.seal().reasonCodes, []);
  const attempted = trial.fs.unlink('target');
  assert.equal(notified, true, 'violation is signaled before returning the rejected promise');
  await assert.rejects(attempted, { code: 'LEAKED_RESOURCE' });
  await new Promise<void>(resolve => setImmediate(resolve));
  await assert.rejects(h.write(bytes, full), { code: 'LEAKED_RESOURCE' });
  assert.equal((await readFile(join(trial.root, 'target'))).toString(), 'old');
  assert.ok(trial.state().reasonCodes.includes('LEAKED_RESOURCE'));
});

test('AT-019: pending work at seal cannot resume a native effect after an intent ACK', { timeout: 10_000 }, async t => {
  const seed = { target: Buffer.alloc(32, 46) };
  const target = await plan(t, seed, writing, { id: 'late-ack', kind: 'short-write', operation: 'write', prefixBytes: 7 });
  const seen = deferred(), release = deferred();
  const trial = await make(t, seed, { target, sink: async event => {
    if (event.type === 'FAULT_INTENT') { seen.resolve(); await release.promise; }
  } });
  const h = await trial.fs.open('target', 'r+');
  const write = h.write(bytes, full);
  const rejected = assert.rejects(write, { code: 'LEAKED_RESOURCE' });
  await seen.promise;
  const sealed = trial.seal();
  assert.equal(sealed.activeOperations, 1);
  assert.equal(sealed.openHandles, 1);
  release.resolve();
  await rejected;
  await trial.dispose();
  assert.deepEqual(await readFile(join(trial.root, 'target')), Buffer.alloc(32, 46));
  assert.equal(trial.state().activeOperations, 1, 'cleanup preserves the invalid boundary observation');
  assert.equal(trial.state().openHandles, 1);
  assert.equal(confirmed(trial.events).length, 0);
});

test('AT-018: opaque handle methods reject foreign, copied and already closed receivers', async t => {
  const a = await make(t, { target: 'aaa' });
  const b = await make(t, { target: 'bbb' });
  const ah = await a.fs.open('target', 'r+'), bh = await b.fs.open('target', 'r+');
  assert.deepEqual(Object.keys(ah).sort(), ['close', 'logicalId', 'sync', 'write']);
  assert.equal(Object.isFrozen(ah), true);
  await assert.rejects(ah.write.call(bh, bytes, full), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(ah.write.call({ ...ah }, bytes, full), { code: 'UNSUPPORTED_CAPABILITY' });
  await ah.close();
  await assert.rejects(ah.close(), { code: 'UNSUPPORTED_CAPABILITY' });
  await bh.close();
  assert.equal((await readFile(join(a.root, 'target'))).toString(), 'aaa');
  assert.equal((await readFile(join(b.root, 'target'))).toString(), 'bbb');
});

test('AT-018: traversal, links, special files and rename destinations cannot touch an external sentinel', async t => {
  for (const attack of ['absolute', 'dotdot', 'dot', 'backslash', 'nul', 'symlink', 'hardlink', 'fifo', 'rename-parent']) {
    await t.test(attack, async sub => {
      const trial = await make(sub, { target: 'inside' });
      const external = join(trial.base, 'outside');
      await writeFile(external, 'EXTERNAL-SENTINEL');
      let path = 'target';
      if (attack === 'absolute') path = external;
      if (attack === 'dotdot') path = '../outside';
      if (attack === 'dot') path = './target';
      if (attack === 'backslash') path = '..\\outside';
      if (attack === 'nul') path = 'target\0';
      if (attack === 'symlink') { path = 'linked'; await symlink(external, join(trial.root, path)); }
      if (attack === 'hardlink') { path = 'linked'; await link(external, join(trial.root, path)); }
      if (attack === 'fifo') { path = 'pipe'; execFileSync('mkfifo', [join(trial.root, path)]); }
      if (attack === 'rename-parent') {
        await symlink(trial.base, join(trial.root, 'external-dir'));
        await assert.rejects(trial.fs.rename('target', 'external-dir/outside'), { code: 'UNSUPPORTED_CAPABILITY' });
      } else await assert.rejects(trial.fs.open(path, 'w'), { code: 'UNSUPPORTED_CAPABILITY' });
      assert.equal((await readFile(external)).toString(), 'EXTERNAL-SENTINEL');
      assert.equal((await readFile(join(trial.root, 'target'))).toString(), 'inside');
    });
  }
});

test('AT-018: ordinary directory nlink is allowed and setup alone exposes mkdir', async t => {
  const fixture = await make(t, {}, { phase: 'setup' });
  await fixture.fs.mkdir('a/b', { recursive: true });
  await fixture.fs.mkdir('a/c');
  const h = await fixture.fs.open('a//b/file', 'wx', 0o600);
  await h.write(Buffer.from('ok'), { offset: 0, length: 2, position: null });
  await h.close();
  assert.equal((await fixture.observer.readFile('a/b/file')).toString(), 'ok');
  assert.deepEqual(fixture.seal().reasonCodes, []);
  const run = await make(t);
  await assert.rejects(run.fs.mkdir('forbidden'), { code: 'UNSUPPORTED_CAPABILITY' });
  const check = await make(t, { target: 'readable' }, { phase: 'check' });
  assert.deepEqual(Object.keys(check.observer), ['readFile']);
  assert.equal((await check.observer.readFile('target')).toString(), 'readable');
  await assert.rejects(check.fs.open('target', 'w'), { code: 'UNSUPPORTED_CAPABILITY' });
});

test('AT-009: unsupported flags and write overloads are refused before mutation', async t => {
  const trial = await make(t, { target: 'old' });
  await assert.rejects(trial.fs.open('target', 'a' as OpenFlags), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(trial.fs.open('target', 'w', 0o100000), { code: 'UNSUPPORTED_CAPABILITY' });
  const h = await trial.fs.open('target', 'r+');
  for (const request of [
    { offset: -1, length: 1, position: null }, { offset: 0, length: 33, position: null },
    { offset: 0, length: 1, position: -1 }, { offset: 0, length: 1, position: 0.5 },
  ]) await assert.rejects(h.write(bytes, request), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(h.write('text' as unknown as Uint8Array, { offset: 0, length: 4, position: null }), { code: 'UNSUPPORTED_CAPABILITY' });
  await h.close();
  assert.equal((await readFile(join(trial.root, 'target'))).toString(), 'old');
});

test('AT-021: projected sparse writes are bounded before I/O and zero-byte writes do not grow a file', async t => {
  const trial = await make(t, { target: 'abcd' }, { limits: { maxWorkspaceBytes: 8 } });
  const h = await trial.fs.open('target', 'r+');
  await h.write(Buffer.alloc(0), { offset: 0, length: 0, position: 1_000 });
  await assert.rejects(h.write(Buffer.from('x'), { offset: 0, length: 1, position: 8 }), { code: 'BUDGET_EXCEEDED' });
  const budgetIndex = trial.events.findIndex(event => event.type === 'EVENT' && event.data.kind === 'budget');
  const violationIndex = trial.events.findIndex(event => event.type === 'EVENT' && event.data.kind === 'violation' && event.data.reason === 'BUDGET_EXCEEDED');
  assert.deepEqual(trial.events[budgetIndex]?.data, { kind: 'budget', dimension: 'maxWorkspaceBytes', limit: 8, observed: 9 });
  assert.ok(budgetIndex >= 0 && budgetIndex < violationIndex, 'diagnostic is queued before the stopping violation');
  await h.close();
  assert.equal((await stat(join(trial.root, 'target'))).size, 4);
  assert.ok(trial.seal().reasonCodes.includes('BUDGET_EXCEEDED'));
});

test('AT-021: open-unlinked bytes remain charged until the last managed handle closes', async t => {
  const trial = await make(t, { target: '12345678' }, { limits: { maxWorkspaceBytes: 10 } });
  const a = await trial.fs.open('target', 'r+'), b = await trial.fs.open('target', 'r+');
  await trial.fs.unlink('target');
  assert.equal(workspace(trial.events), 8);
  await a.close();
  assert.equal(workspace(trial.events), 8);
  const fresh = await trial.fs.open('fresh', 'w');
  await assert.rejects(fresh.write(Buffer.from('xyz'), { offset: 0, length: 3, position: null }), { code: 'BUDGET_EXCEEDED' });
  assert.equal((await stat(join(trial.root, 'fresh'))).size, 0);
  await b.close();
  assert.equal(workspace(trial.events), 0);
  await fresh.close();
  assert.ok(trial.seal().reasonCodes.includes('BUDGET_EXCEEDED'));
});

test('AT-021: an oversized metadata observation retains exact decimal bytes without unsafe JSON numbers', async t => {
  const trial = await make(t, { target: '' }, { limits: { maxWorkspaceBytes: 8 } });
  const probe = await open(join(trial.root, 'target'), 'r+');
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  const original: (this: FileHandle, options: { bigint: true }) => Promise<BigIntStats> = prototype.stat;
  await probe.close();
  const observed = BigInt(Number.MAX_SAFE_INTEGER) + 2n;
  // Metadata-only backend double: no claim that a huge real file was allocated.
  const mock = t.mock.method(prototype, 'stat', async function (this: FileHandle, options: { bigint: true }) {
    const value = await original.call(this, options);
    value.size = observed;
    return value;
  });
  try { await assert.rejects(trial.fs.open('target', 'r+'), { code: 'BUDGET_EXCEEDED' }); }
  finally { mock.mock.restore(); }
  const event = trial.events.find(value => value.type === 'EVENT' && value.data.kind === 'budget');
  assert.deepEqual(event?.data, {
    kind: 'budget', dimension: 'maxWorkspaceBytes', limit: 8,
    observed: Number.MAX_SAFE_INTEGER, observedExact: observed.toString(), observedCapped: true,
  });
  assert.doesNotThrow(() => JSON.stringify(event));
  assert.equal((await stat(join(trial.root, 'target'))).size, 0);
  assert.ok(trial.state().reasonCodes.includes('BUDGET_EXCEEDED'));
});

test('AT-021: rename replacement keeps the overwritten open inode in workspace accounting', async t => {
  const trial = await make(t, { old: '12345678', source: 'abc' }, { limits: { maxWorkspaceBytes: 12 } });
  const old = await trial.fs.open('old', 'r+');
  await trial.fs.rename('source', 'old');
  assert.equal(workspace(trial.events), 11);
  assert.equal((await readFile(join(trial.root, 'old'))).toString(), 'abc');
  const fresh = await trial.fs.open('fresh', 'w');
  await assert.rejects(fresh.write(Buffer.from('XY'), { offset: 0, length: 2, position: null }), { code: 'BUDGET_EXCEEDED' });
  await old.close();
  assert.equal(workspace(trial.events), 3);
  await fresh.close();
});

test('AT-021: truncation updates all handles to the same inode without double-counting', async t => {
  const trial = await make(t, { target: '12345678' }, { limits: { maxWorkspaceBytes: 8 } });
  const first = await trial.fs.open('target', 'r+');
  const truncating = await trial.fs.open('target', 'w');
  assert.equal(workspace(trial.events), 0);
  await truncating.write(Buffer.from('abcdefgh'), { offset: 0, length: 8, position: null });
  assert.equal(workspace(trial.events), 8);
  await first.close();
  assert.equal(workspace(trial.events), 8);
  await truncating.close();
  assert.deepEqual(trial.seal().reasonCodes, []);
});

test('AT-021: cached growth uses the existing handle cursor after another handle truncates its inode', async t => {
  const trial = await make(t, { target: '12345678' }, { limits: { maxWorkspaceBytes: 8 } });
  const first = await trial.fs.open('target', 'r+');
  await first.write(Buffer.from('AB'), { offset: 0, length: 2, position: null });
  const truncating = await trial.fs.open('target', 'w');
  assert.equal(workspace(trial.events), 0);
  await first.write(Buffer.from('xyz'), { offset: 0, length: 3, position: null });
  assert.equal(workspace(trial.events), 5);
  await truncating.write(Buffer.from('q'), { offset: 0, length: 1, position: 7 });
  assert.equal(workspace(trial.events), 8);
  await first.write(Buffer.from('!'), { offset: 0, length: 1, position: null });
  assert.equal(workspace(trial.events), 8);
  await first.close();
  await truncating.close();
  assert.deepEqual(await readFile(join(trial.root, 'target')), Buffer.from([0, 0, 120, 121, 122, 33, 0, 113]));
  assert.deepEqual(trial.seal().reasonCodes, []);
});

test('AT-011/021: quota accounting uses the actual prefix length rather than the requested growth', async t => {
  const seed = { target: Buffer.alloc(0) };
  for (const kind of ['short-write', 'partial-write-error'] as const) await t.test(kind, async sub => {
    const profile: FaultProfile = kind === 'short-write'
      ? { id: 'growth', kind, operation: 'write', prefixBytes: 7 }
      : { id: 'growth', kind, operation: 'write', prefixBytes: 7, code: 'ENOSPC' };
    const target = await plan(sub, seed, writing, profile);
    const trial = await make(sub, seed, { target, limits: { maxWorkspaceBytes: 32 } });
    const handle = await trial.fs.open('target', 'r+');
    if (kind === 'partial-write-error') await assert.rejects(handle.write(bytes, full), { code: 'ENOSPC' });
    else assert.equal((await handle.write(bytes, full)).bytesWritten, 7);
    assert.equal(workspace(trial.events), 7);
    assert.equal((await stat(join(trial.root, 'target'))).size, 7);
    await handle.write(bytes, { offset: 7, length: 25, position: null });
    assert.equal(workspace(trial.events), 32);
    await handle.close();
    assert.deepEqual(await readFile(join(trial.root, 'target')), bytes);
    assert.deepEqual(trial.seal().reasonCodes, []);
  });
});

test('AT-021: a clean handle boundary still refuses observed over-budget state at recount', async t => {
  const trial = await make(t, { target: '' }, { limits: { maxWorkspaceBytes: 8 } });
  const handle = await trial.fs.open('target', 'r+');
  await handle.write(Buffer.from('12345678'), { offset: 0, length: 8, position: null });
  await handle.close();
  assert.equal(workspace(trial.events), 8);
  // Direct I/O is outside kernel enforcement, but an oversized final state must not become green.
  await writeFile(join(trial.root, 'target'), '123456789');
  const boundary = trial.seal();
  assert.equal(boundary.activeOperations, 0);
  assert.equal(boundary.openHandles, 0);
  assert.ok(boundary.reasonCodes.includes('BUDGET_EXCEEDED'));
  const budgetIndex = trial.events.findIndex(event => event.type === 'EVENT' && event.data.kind === 'budget');
  const violationIndex = trial.events.findIndex(event => event.type === 'EVENT' && event.data.kind === 'violation' && event.data.reason === 'BUDGET_EXCEEDED');
  assert.deepEqual(trial.events[budgetIndex]?.data, { kind: 'budget', dimension: 'maxWorkspaceBytes', limit: 8, observed: 9 });
  assert.ok(budgetIndex >= 0 && budgetIndex < violationIndex);
});

test('AT-019/021: seal recounts the namespace and dispose cannot erase leaked-handle evidence', async t => {
  const trial = await make(t, { target: 'old' }, { limits: { maxWorkspaceBytes: 8 } });
  const h = await trial.fs.open('target', 'r+');
  // An observed out-of-port mutation is caught at the barrier; this is not kernel containment.
  await writeFile(join(trial.root, 'bypass'), '123456789');
  const boundary = trial.seal();
  assert.equal(boundary.openHandles, 1);
  assert.ok(boundary.reasonCodes.includes('LEAKED_RESOURCE'));
  assert.ok(boundary.reasonCodes.includes('BUDGET_EXCEEDED'));
  await trial.dispose();
  assert.equal(trial.state().openHandles, 1);
  assert.ok(trial.state().reasonCodes.includes('BUDGET_EXCEEDED'));
  await assert.rejects(h.close(), { code: 'LEAKED_RESOURCE' });
});

test('AT-011/013: invalid target combinations are refused without native effects', async t => {
  const trial = await make(t, { target: 'old' });
  const base: FaultTarget = {
    point: { index: 1, operation: 'write', path: 'target', logicalId: 'h1', offset: 0, length: 32, position: null, dataDigest: sha256(bytes) },
    prefix: [], profile: { id: 'invalid', kind: 'short-write', operation: 'write', prefixBytes: 0 },
  };
  for (const prefixBytes of [0, 32, 33, 1.5]) {
    const target = { ...base, profile: { ...base.profile, prefixBytes } } as FaultTarget;
    assert.throws(() => createFsAdapter({ root: trial.root, phase: 'run', limits: { ...DEFAULT_LIMITS }, sink: async () => {}, target }), { code: 'CONFIG_INVALID' });
  }
  const oneByte = { ...base, point: { ...base.point, length: 1 }, profile: { id: 'one', kind: 'short-write', operation: 'write', prefixBytes: 1 } } as FaultTarget;
  assert.throws(() => createFsAdapter({ root: trial.root, phase: 'run', limits: { ...DEFAULT_LIMITS }, sink: async () => {}, target: oneByte }), { code: 'CONFIG_INVALID' });
  const readonlyEnospc: FaultTarget = { point: { index: 1, operation: 'open', path: 'target', flags: 'r', mode: 0o666 }, prefix: [], profile: { id: 'bad-code', kind: 'before-error', operation: 'open', code: 'ENOSPC' } };
  assert.throws(() => createFsAdapter({ root: trial.root, phase: 'run', limits: { ...DEFAULT_LIMITS }, sink: async () => {}, target: readonlyEnospc }), { code: 'CONFIG_INVALID' });
  assert.equal((await readFile(join(trial.root, 'target'))).toString(), 'old');
});
