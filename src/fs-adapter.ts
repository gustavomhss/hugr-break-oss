import { lstatSync, readdirSync, fstatSync, type BigIntStats } from 'node:fs';
import { lstat, readdir, open, readFile, rename, unlink, mkdir, type FileHandle } from 'node:fs/promises';
import { posix, resolve } from 'node:path';
import { BreakError, canonical, errorInfo, reasonOf, sha256 } from './core.js';
import type { AdapterEvent, EventSink, FaultTarget, FsState, OperationPoint, OperationRecord } from './internal.js';
import type { FaultProfile, FsHandle, FsObserver, JsonValue, Limits, OpenFlags, Phase, SetupFsPort, WriteOptions, WriteResult } from './types.js';

export interface FsAdapterOptions {
  root: string;
  phase: Phase;
  limits: Limits;
  sink: EventSink;
  target?: FaultTarget;
}

interface PathRef { logical: string; key: string; absolute: string; }
interface Inode {
  key: string;
  size: bigint;
  names: Set<string>;
  handles: Set<ManagedHandle>;
}
interface NodeEntry { kind: 'file' | 'directory'; inode?: Inode; }
interface ManagedHandle {
  native: FileHandle;
  logicalId: string;
  path: string;
  inode?: Inode;
  cursorBound: number;
  cursorExact: boolean;
  closed: boolean;
}

const FLAGS = new Set<OpenFlags>(['r', 'r+', 'w', 'wx']);
const BEFORE_CODES: Record<string, readonly string[]> = {
  open: ['EACCES', 'EMFILE', 'ENOSPC'], write: ['ENOSPC', 'EIO'],
  sync: ['EIO'], rename: ['EACCES', 'EIO'], unlink: ['EACCES', 'EIO'],
};

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/** Only the descriptor is public; native handles remain in a per-adapter WeakMap. */
export function createFsAdapter(options: FsAdapterOptions): {
  fs: SetupFsPort;
  observer: FsObserver;
  seal(): FsState;
  state(): FsState;
  dispose(): Promise<void>;
} {
  const { phase, sink } = options;
  const limits = { ...options.limits };
  if (typeof options.root !== 'string' || options.root.length === 0 || options.root.includes('\0')) {
    throw new BreakError('CONFIG_INVALID', 'A managed root is required.');
  }
  if (!['load', 'setup', 'run', 'recover', 'check'].includes(phase) || typeof sink !== 'function') {
    throw new BreakError('CONFIG_INVALID', 'Invalid filesystem adapter context.');
  }
  if (!Number.isSafeInteger(limits.maxWorkspaceBytes) || limits.maxWorkspaceBytes <= 0) {
    throw new BreakError('CONFIG_INVALID', 'maxWorkspaceBytes must be a positive safe integer.');
  }
  const root = resolve(options.root);
  const target = options.target === undefined ? undefined : JSON.parse(canonical(options.target)) as FaultTarget;
  if (target !== undefined) validateTarget(target);

  const reasons = new Set<string>();
  const owned = new WeakMap<object, ManagedHandle>();
  const handles = new Set<ManagedHandle>();
  const inodes = new Map<string, Inode>();
  let nodes = new Map<string, NodeEntry>();
  const pending = new Set<Promise<unknown>>();
  let initialized = false;
  let active = 0;
  let sealed = false;
  let sealedCounts: { activeOperations: number; openHandles: number } | undefined;
  let disposal: Promise<void> | undefined;
  let halted: string | undefined;
  let pointIndex = 0;
  let handleIndex = 0;
  let totalBytes = 0n;
  let armed = phase === 'run' && target !== undefined;
  let confirmedFaults = 0;

  function sinkReason(error: unknown): string {
    return error instanceof BreakError ? reasonOf(error) : 'RECORDER_ERROR';
  }

  // Invoke the sink synchronously: notices enter the worker's ordered queue before an await.
  function notice(event: AdapterEvent): void {
    try {
      void Promise.resolve(sink(event)).catch(error => {
        const failed = sinkReason(error);
        reasons.add(failed);
        halted = failed;
      });
    } catch (error) {
      const failed = sinkReason(error);
      reasons.add(failed);
      halted = failed;
    }
  }

  // A caught port rejection must still make late violations sticky in the worker.
  function violation(reason: string): void {
    if (reasons.has(reason)) return;
    reasons.add(reason);
    notice({ type: 'EVENT', data: { kind: 'violation', reason } });
  }

  function fail(reason: string, message: string): never {
    violation(reason);
    if (reason === 'BUDGET_EXCEEDED' || reason === 'HARNESS_ERROR' || reason === 'RECORDER_ERROR') halted = reason;
    throw new BreakError(reason, message);
  }

  function live(): void {
    if (sealed) fail('LEAKED_RESOURCE', 'The phase filesystem port has been revoked.');
  }

  function permissions(mode: unknown): number {
    if (!Number.isSafeInteger(mode) || (mode as number) < 0 || (mode as number) > 0o7777) {
      fail('UNSUPPORTED_CAPABILITY', 'Mode must contain only permission bits.');
    }
    return mode as number;
  }

  function pathRef(path: unknown): PathRef {
    if (typeof path !== 'string' || path.length === 0 || path.includes('\0') || path.includes('\\') || posix.isAbsolute(path)) {
      fail('UNSUPPORTED_CAPABILITY', 'Only nonempty relative POSIX paths are supported.');
    }
    if (path.split('/').some(segment => segment === '.' || segment === '..')) {
      fail('UNSUPPORTED_CAPABILITY', 'Dot path segments are outside the filesystem surface.');
    }
    // Repeated separators have no semantic effect; preserve a trailing slash for native errors.
    const logical = posix.normalize(path);
    const key = logical.endsWith('/') ? logical.slice(0, -1) : logical;
    return { logical, key, absolute: `${root.endsWith('/') ? root : root + '/'}${logical}` };
  }

  function supportedStat(stat: BigIntStats): void {
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()) || (stat.isFile() && stat.nlink > 1n)) {
      fail('UNSUPPORTED_CAPABILITY', 'Links and nonregular entries are outside the filesystem surface.');
    }
  }

  const inodeKey = (stat: BigIntStats): string => `${stat.dev}:${stat.ino}`;

  function fileFor(stat: BigIntStats): Inode {
    const key = inodeKey(stat);
    let file = inodes.get(key);
    if (file === undefined) {
      file = { key, size: 0n, names: new Set(), handles: new Set() };
      inodes.set(key, file);
    }
    totalBytes += stat.size - file.size;
    file.size = stat.size;
    return file;
  }

  function releaseUnreferenced(file: Inode): void {
    if (file.names.size === 0 && file.handles.size === 0) {
      totalBytes -= file.size;
      inodes.delete(file.key);
    }
  }

  function removeName(path: string): void {
    const node = nodes.get(path);
    if (node?.inode !== undefined) {
      node.inode.names.delete(path);
      releaseUnreferenced(node.inode);
    }
    nodes.delete(path);
  }

  function workspaceBytes(): number {
    if (totalBytes < 0n || totalBytes > BigInt(Number.MAX_SAFE_INTEGER)) {
      budgetExceeded(totalBytes, 'Workspace accounting is outside the safe numeric range.');
    }
    return Number(totalBytes);
  }

  function budgetExceeded(observed: bigint, message: string): never {
    if (!reasons.has('BUDGET_EXCEEDED')) {
      const safe = observed >= BigInt(Number.MIN_SAFE_INTEGER) && observed <= BigInt(Number.MAX_SAFE_INTEGER);
      const data: Record<string, JsonValue> = {
        kind: 'budget', dimension: 'maxWorkspaceBytes', limit: limits.maxWorkspaceBytes,
        observed: safe ? Number(observed) : observed < 0n ? Number.MIN_SAFE_INTEGER : Number.MAX_SAFE_INTEGER,
      };
      if (!safe) { data.observedExact = observed.toString(); data.observedCapped = true; }
      // The supervisor stops at the first violation. Queue the diagnostic first, then
      // mark the violation synchronously, so catching the rejection cannot erase it.
      notice({ type: 'EVENT', data });
    }
    fail('BUDGET_EXCEEDED', message);
  }

  function budget(projected: bigint = totalBytes): void {
    // Setup is trusted and measured by the fixture barrier, as specified in SPEC-10.
    if (phase !== 'setup' && projected > BigInt(limits.maxWorkspaceBytes)) {
      budgetExceeded(projected, `maxWorkspaceBytes: projected ${projected}, limit ${limits.maxWorkspaceBytes}.`);
    }
  }

  async function scan(): Promise<void> {
    const rootStat = await lstat(root, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) fail('UNSUPPORTED_CAPABILITY', 'The managed root must be a directory.');
    const next = new Map<string, NodeEntry>();
    for (const file of inodes.values()) file.names.clear();
    const directories = [''];
    while (directories.length > 0) {
      const parent = directories.pop()!;
      const names = (await readdir(parent === '' ? root : `${root}/${parent}`)).sort();
      for (const name of names) {
        const path = parent === '' ? name : `${parent}/${name}`;
        const stat = await lstat(`${root}/${path}`, { bigint: true });
        supportedStat(stat);
        if (stat.isDirectory()) {
          next.set(path, { kind: 'directory' });
          directories.push(path);
        } else {
          const file = fileFor(stat);
          file.names.add(path);
          next.set(path, { kind: 'file', inode: file });
        }
      }
    }
    nodes = next;
    for (const file of inodes.values()) releaseUnreferenced(file);
    budget();
    initialized = true;
  }

  async function initialize(): Promise<void> {
    if (!initialized) await scan();
  }

  async function guardPath(path: PathRef): Promise<void> {
    const parts = path.key.split('/');
    for (let index = 0; index < parts.length; index++) {
      let stat: BigIntStats;
      try {
        stat = await lstat(`${root}/${parts.slice(0, index + 1).join('/')}`, { bigint: true });
      } catch (error) {
        // Missing components are left to the original native operation (ENOENT/ENOTDIR).
        if (errorInfo(error).code === 'ENOENT' || errorInfo(error).code === 'ENOTDIR') return;
        throw error;
      }
      supportedStat(stat);
      if (!stat.isDirectory() && index < parts.length - 1) return;
    }
  }

  function ensureWritable(): void {
    if (phase === 'check' || phase === 'load') fail('UNSUPPORTED_CAPABILITY', 'This phase has no writable filesystem port.');
  }

  function getHandle(receiver: unknown): ManagedHandle {
    const managed = receiver !== null && typeof receiver === 'object' ? owned.get(receiver) : undefined;
    if (managed === undefined || managed.closed) fail('UNSUPPORTED_CAPABILITY', 'Handle is foreign or already closed.');
    return managed;
  }

  async function handleStat(managed: ManagedHandle): Promise<BigIntStats> {
    const stat = await managed.native.stat({ bigint: true });
    supportedStat(stat);
    if (stat.isFile()) {
      const file = fileFor(stat);
      if (managed.inode !== file) fail('HARNESS_ERROR', 'Managed handle identity changed.');
    }
    return stat;
  }

  async function emit(event: AdapterEvent): Promise<void> {
    try { await sink(event); }
    catch (error) { fail(sinkReason(error), 'Evidence sink did not acknowledge the event.'); }
  }

  function drift(): void {
    armed = false;
    violation('TRACE_DRIFT');
  }

  function selectFault(point: OperationPoint): FaultProfile | undefined {
    if (!armed || target === undefined) return undefined;
    const expected = point.index < target.point.index ? target.prefix[point.index - 1]?.point : target.point;
    if (point.index > target.point.index || expected === undefined || canonical(expected) !== canonical(point)) {
      drift();
      return undefined;
    }
    if (point.index === target.point.index) {
      armed = false; // Consume the sole token before any await, including a failed intent ACK.
      return target.profile;
    }
    return undefined;
  }

  function synthetic(point: OperationPoint, code: string): Error & { code: string; syscall: string; path: string; dest?: string } {
    return Object.assign(new Error(`${code}: injected ${point.operation} failure at ${point.path}`), {
      code, syscall: point.operation === 'sync' ? 'fsync' : point.operation, path: point.path,
      ...(point.destination === undefined ? {} : { dest: point.destination }),
    });
  }

  const json = (value: unknown): JsonValue => value as JsonValue;

  async function intent(point: OperationPoint, profile: FaultProfile, effect: JsonValue): Promise<void> {
    await emit({ type: 'FAULT_INTENT', data: { point: json(point), profile: json(profile), effect } });
    live();
  }

  async function applied(point: OperationPoint, profile: FaultProfile, effect: JsonValue, nativeOutcome: JsonValue): Promise<void> {
    await emit({ type: 'FAULT_APPLIED', data: { point: json(point), profile: json(profile), effect, nativeOutcome } });
    confirmedFaults++;
  }

  async function trace<T>(
    point: OperationPoint,
    action: (profile: FaultProfile | undefined, observed: (effect: JsonValue) => void) => Promise<T>,
    result: (value: T) => OperationRecord['result'],
  ): Promise<T> {
    live();
    const profile = selectFault(point);
    let value: T | undefined;
    let thrown = false;
    let failure: unknown;
    let effect: JsonValue | undefined;
    let outcome: OperationRecord['result'];
    try {
      if (profile?.kind === 'before-error') {
        budget();
        await intent(point, profile, { kind: 'before-error', nativeDelegated: false });
        await applied(point, profile, { kind: 'before-error', nativeDelegated: false }, { kind: 'not-called' });
        throw synthetic(point, profile.code);
      }
      value = await action(profile, observation => { effect = observation; });
      outcome = result(value);
    } catch (error) {
      thrown = true;
      failure = error;
      outcome = { kind: 'threw', error: errorInfo(error) };
    }
    const record: OperationRecord = { point, result: outcome };
    if (armed && target !== undefined && point.index < target.point.index &&
        canonical(record) !== canonical(target.prefix[point.index - 1])) drift();
    await emit({ type: 'EVENT', data: {
      kind: 'operation', record: json(record), workspaceBytes: workspaceBytes(),
      ...(effect === undefined ? {} : { effect }),
    } });
    if (thrown) throw failure;
    return value as T;
  }

  function operate<T>(closing: boolean, action: () => Promise<T>): Promise<T> {
    try {
      live();
      if (active !== 0) fail('UNSUPPORTED_CONCURRENCY', 'An instrumented operation is already pending.');
      if (halted !== undefined && !closing) throw new BreakError(halted, 'The phase was halted.');
      if (phase === 'load') fail('UNSUPPORTED_CAPABILITY', 'Load does not expose filesystem operations.');
    } catch (error) { return Promise.reject(error); }
    active++;
    const promise = (async () => {
      try { await initialize(); live(); return await action(); }
      finally { active--; }
    })();
    pending.add(promise);
    void promise.then(() => { pending.delete(promise); }, () => { pending.delete(promise); });
    return promise;
  }

  function writeOptions(buffer: unknown, options: unknown): { buffer: Uint8Array; options: WriteOptions } {
    if (!(buffer instanceof Uint8Array) || !plainObject(options) ||
        Object.keys(options).some(key => !['offset', 'length', 'position'].includes(key))) {
      fail('UNSUPPORTED_CAPABILITY', 'write requires bytes and explicit offset, length and position.');
    }
    const { offset, length, position } = options;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || (offset as number) < 0 || (length as number) < 0 ||
        (offset as number) + (length as number) > buffer.byteLength ||
        (position !== null && (!Number.isSafeInteger(position) || (position as number) < 0)) ||
        (position !== null && !Number.isSafeInteger((position as number) + (length as number)))) {
      fail('UNSUPPORTED_CAPABILITY', 'write bounds are outside the supported byte range.');
    }
    return { buffer, options: { offset: offset as number, length: length as number, position: position as number | null } };
  }

  function publicHandle(managed: ManagedHandle): FsHandle {
    const handle: FsHandle = {
      logicalId: managed.logicalId,
      write(this: FsHandle, buffer: Uint8Array, options: WriteOptions): Promise<WriteResult> {
        const receiver: unknown = this;
        return operate(false, async () => {
          ensureWritable();
          const entry = getHandle(receiver);
          const request = writeOptions(buffer, options);
          const { offset, length, position } = request.options;
          const point: OperationPoint = {
            index: ++pointIndex, operation: 'write', path: entry.path, logicalId: entry.logicalId,
            offset, length, position, dataDigest: sha256(request.buffer.subarray(offset, offset + length)),
          };
          return trace(point, async (profile, observed) => {
            const partial = profile?.kind === 'short-write' || profile?.kind === 'partial-write-error' ? profile : undefined;
            const count = partial === undefined ? length : partial.prefixBytes ?? Math.floor(length / 2);
            const end = length === 0 ? 0n : BigInt(position ?? entry.cursorBound) + BigInt(count);
            if (end > BigInt(Number.MAX_SAFE_INTEGER)) budgetExceeded(end, 'Projected file position is outside the safe range.');
            const size = entry.inode?.size ?? 0n;
            budget(totalBytes + (end > size ? end - size : 0n));
            if (partial !== undefined) await intent(point, partial, { kind: partial.kind, requestedBytes: length, prefixBytes: count });
            live();
            let native: WriteResult;
            try {
              native = await entry.native.write(request.buffer, offset, count, position);
            } catch (error) {
              if (position === null) {
                entry.cursorBound += count; // A rejected write exposes no exact cursor movement.
                entry.cursorExact = false;
              }
              try { await handleStat(entry); } catch { violation('HARNESS_ERROR'); halted = 'HARNESS_ERROR'; }
              if (partial !== undefined) {
                observed({ kind: partial.kind, expectedBytes: count, nativeOutcome: { kind: 'threw', error: json(errorInfo(error)) }, confirmed: false });
                fail('HARNESS_ERROR', 'Native prefix write failed; the planned fault was not confirmed.');
              }
              throw error;
            }
            if (!Number.isSafeInteger(native.bytesWritten) || native.bytesWritten < 0 || native.bytesWritten > count) {
              fail('HARNESS_ERROR', 'Native write returned an impossible byte count.');
            }
            if (position === null && !entry.cursorExact) {
              // Slow exception path only: reconcile size when an earlier rejected write hid its cursor movement.
              entry.cursorBound += native.bytesWritten;
              try { await handleStat(entry); }
              catch {
                observed({ nativeOutcome: { kind: 'returned', bytesWritten: native.bytesWritten }, confirmed: false });
                fail('HARNESS_ERROR', 'Native write completed but its file accounting could not be confirmed.');
              }
            } else {
              // All admitted writes use non-append handles. With no external writers, native bytesWritten
              // determines logical growth exactly; shared handles point to the same inode ledger entry.
              if (native.bytesWritten > 0) {
                if (entry.inode === undefined) fail('HARNESS_ERROR', 'A nonregular handle reported written bytes.');
                const actualEnd = BigInt(position ?? entry.cursorBound) + BigInt(native.bytesWritten);
                if (actualEnd > entry.inode.size) {
                  totalBytes += actualEnd - entry.inode.size;
                  entry.inode.size = actualEnd;
                }
              }
              if (position === null) entry.cursorBound += native.bytesWritten;
            }
            budget();
            if (partial !== undefined) {
              const effect = { kind: partial.kind, requestedBytes: length, prefixBytes: count, bytesWritten: native.bytesWritten, dataDigest: point.dataDigest!, nativeDelegated: true };
              if (native.bytesWritten !== count) {
                observed({ ...effect, confirmed: false });
                fail('HARNESS_ERROR', 'Native prefix count differed from the planned effect.');
              }
              await applied(point, partial, effect, { kind: 'returned', bytesWritten: native.bytesWritten });
              if (partial.kind === 'partial-write-error') throw synthetic(point, partial.code);
            }
            return { bytesWritten: native.bytesWritten, buffer: request.buffer };
          }, value => ({ kind: 'returned', bytesWritten: value.bytesWritten }));
        });
      },
      sync(this: FsHandle): Promise<void> {
        const receiver: unknown = this;
        return operate(false, async () => {
          ensureWritable();
          const entry = getHandle(receiver);
          await handleStat(entry);
          const point: OperationPoint = { index: ++pointIndex, operation: 'sync', path: entry.path, logicalId: entry.logicalId };
          return trace(point, async () => { live(); await entry.native.sync(); }, () => ({ kind: 'returned' }));
        });
      },
      close(this: FsHandle): Promise<void> {
        const receiver: unknown = this;
        return operate(true, async () => {
          const entry = getHandle(receiver);
          const point: OperationPoint = { index: ++pointIndex, operation: 'close', path: entry.path, logicalId: entry.logicalId };
          return trace(point, async () => {
            live();
            await entry.native.close();
            entry.closed = true;
            handles.delete(entry);
            if (entry.inode !== undefined) { entry.inode.handles.delete(entry); releaseUnreferenced(entry.inode); }
          }, () => ({ kind: 'returned' }));
        });
      },
    };
    owned.set(handle, managed);
    return Object.freeze(handle);
  }

  const fs: SetupFsPort = Object.freeze({
    open(path: string, flags: OpenFlags, mode = 0o666): Promise<FsHandle> {
      return operate(false, async () => {
        ensureWritable();
        const ref = pathRef(path);
        if (!FLAGS.has(flags)) fail('UNSUPPORTED_CAPABILITY', 'Unsupported open flags.');
        const permission = permissions(mode);
        await guardPath(ref);
        const point: OperationPoint = { index: ++pointIndex, operation: 'open', path: ref.logical, flags, mode: permission };
        return trace(point, async (_profile, observed) => {
          const previous = nodes.get(ref.key)?.inode;
          budget(flags === 'w' && previous !== undefined ? totalBytes - previous.size : totalBytes);
          live();
          const native = await open(ref.absolute, flags, permission);
          const managed: ManagedHandle = { native, logicalId: `h${++handleIndex}`, path: ref.logical, cursorBound: 0, cursorExact: true, closed: false };
          handles.add(managed);
          let stat: BigIntStats;
          try { stat = await native.stat({ bigint: true }); supportedStat(stat); }
          catch (error) {
            observed({ nativeOutcome: { kind: 'returned' }, inspectionError: json(errorInfo(error)), confirmed: false });
            try { await native.close(); managed.closed = true; handles.delete(managed); }
            catch { violation('HARNESS_ERROR'); } // Retain ownership so dispose can retry the native close.
            if (error instanceof BreakError) throw error;
            fail('HARNESS_ERROR', 'Native open completed but its handle could not be inspected.');
          }
          if (stat.isFile()) {
            const file = fileFor(stat);
            if (nodes.get(ref.key)?.inode !== file) removeName(ref.key);
            file.names.add(ref.key);
            file.handles.add(managed);
            managed.inode = file;
            nodes.set(ref.key, { kind: 'file', inode: file });
          } else nodes.set(ref.key, { kind: 'directory' });
          budget();
          return publicHandle(managed);
        }, handle => ({ kind: 'returned', logicalId: handle.logicalId }));
      });
    },
    readFile(path: string): Promise<Uint8Array> {
      return operate(false, async () => {
        const ref = pathRef(path);
        await guardPath(ref);
        const point: OperationPoint = { index: ++pointIndex, operation: 'readFile', path: ref.logical };
        return trace(point, async () => { live(); return readFile(ref.absolute); }, bytes => ({ kind: 'returned', dataDigest: sha256(bytes) }));
      });
    },
    rename(source: string, destination: string): Promise<void> {
      return operate(false, async () => {
        ensureWritable();
        const from = pathRef(source), to = pathRef(destination);
        await guardPath(from);
        await guardPath(to);
        const point: OperationPoint = { index: ++pointIndex, operation: 'rename', path: from.logical, destination: to.logical };
        return trace(point, async () => {
          live();
          await rename(from.absolute, to.absolute);
          if (from.key !== to.key) {
            const moved = [...nodes.entries()].filter(([path]) => path === from.key || path.startsWith(from.key + '/'));
            removeName(to.key);
            // Keep source inode references while changing names; an unlinked destination may remain open.
            for (const [path, node] of moved) {
              const next = to.key + path.slice(from.key.length);
              nodes.delete(path);
              node.inode?.names.delete(path);
              node.inode?.names.add(next);
              nodes.set(next, node);
            }
          }
          budget();
        }, () => ({ kind: 'returned' }));
      });
    },
    unlink(path: string): Promise<void> {
      return operate(false, async () => {
        ensureWritable();
        const ref = pathRef(path);
        await guardPath(ref);
        const point: OperationPoint = { index: ++pointIndex, operation: 'unlink', path: ref.logical };
        return trace(point, async () => { live(); await unlink(ref.absolute); removeName(ref.key); }, () => ({ kind: 'returned' }));
      });
    },
    mkdir(path: string, mkdirOptions: { recursive?: boolean; mode?: number } = {}): Promise<void> {
      return operate(false, async () => {
        if (phase !== 'setup') fail('UNSUPPORTED_CAPABILITY', 'mkdir is available only while preparing the fixture.');
        const ref = pathRef(path);
        if (!plainObject(mkdirOptions) || Object.keys(mkdirOptions).some(key => !['recursive', 'mode'].includes(key)) ||
            (mkdirOptions.recursive !== undefined && typeof mkdirOptions.recursive !== 'boolean')) {
          fail('UNSUPPORTED_CAPABILITY', 'Unsupported mkdir options.');
        }
        const mode = permissions(mkdirOptions.mode ?? 0o777);
        await guardPath(ref);
        live();
        await mkdir(ref.absolute, { recursive: mkdirOptions.recursive ?? false, mode });
        await scan();
      });
    },
  });

  function state(): FsState {
    return {
      activeOperations: Math.max(active, sealedCounts?.activeOperations ?? 0),
      openHandles: Math.max(handles.size, sealedCounts?.openHandles ?? 0),
      reasonCodes: [...reasons], confirmedFaults,
    };
  }

  function recountAtBarrier(): void {
    const seen = new Set<string>();
    let bytes = 0n;
    const rootStat = lstatSync(root, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) fail('UNSUPPORTED_CAPABILITY', 'Managed root changed.');
    const directories = [root];
    while (directories.length > 0) {
      const parent = directories.pop()!;
      for (const name of readdirSync(parent)) {
        const path = `${parent}/${name}`;
        const stat = lstatSync(path, { bigint: true });
        supportedStat(stat);
        if (stat.isDirectory()) directories.push(path);
        else if (!seen.has(inodeKey(stat))) { seen.add(inodeKey(stat)); bytes += stat.size; }
      }
    }
    // Unnamed files are still allocated while any managed fd references the inode.
    for (const handle of handles) {
      if (handle.closed || handle.native.fd < 0) continue;
      const stat = fstatSync(handle.native.fd, { bigint: true });
      supportedStat(stat);
      if (stat.isFile() && !seen.has(inodeKey(stat))) { seen.add(inodeKey(stat)); bytes += stat.size; }
    }
    budget(bytes);
  }

  function seal(): FsState {
    if (!sealed) {
      sealed = true; // Revocation is the first action, before scanning or any asynchronous cleanup.
      sealedCounts = { activeOperations: active, openHandles: handles.size };
      if (active !== 0 || handles.size !== 0) violation('LEAKED_RESOURCE');
      if (active === 0) {
        try { recountAtBarrier(); }
        catch (error) { violation(error instanceof BreakError ? reasonOf(error) : 'HARNESS_ERROR'); }
      }
    }
    return state();
  }

  function dispose(): Promise<void> {
    if (disposal !== undefined) return disposal;
    seal();
    disposal = (async () => {
      await Promise.allSettled([...pending]);
      for (const handle of [...handles]) {
        try {
          await handle.native.close();
          handle.closed = true;
          handles.delete(handle);
          if (handle.inode !== undefined) { handle.inode.handles.delete(handle); releaseUnreferenced(handle.inode); }
        } catch { violation('HARNESS_ERROR'); }
      }
    })();
    return disposal;
  }

  return { fs, observer: Object.freeze({ readFile: fs.readFile }), seal, state, dispose };
}

function validateTarget(target: FaultTarget): void {
  const bad = (message: string): never => { throw new BreakError('CONFIG_INVALID', message); };
  if (!plainObject(target) || !plainObject(target.point) || !plainObject(target.profile) || !Array.isArray(target.prefix) ||
      !Number.isSafeInteger(target.point.index) || target.point.index <= 0 || target.prefix.length !== target.point.index - 1) {
    bad('Fault target requires the exact preceding operation prefix.');
  }
  for (let index = 0; index < target.prefix.length; index++) {
    const record = target.prefix[index];
    if (!plainObject(record) || !plainObject(record.point) || !plainObject(record.result) || record.point.index !== index + 1) {
      bad('Fault prefix indices must be contiguous and start at one.');
    }
  }
  const { profile, point } = target;
  if (typeof profile.id !== 'string' || profile.id.length === 0 || profile.operation !== point.operation ||
      (profile.target?.path !== undefined && profile.target.path !== point.path)) bad('Fault profile does not describe its target.');
  if (profile.kind === 'before-error') {
    if (!BEFORE_CODES[profile.operation]?.includes(profile.code) ||
        (profile.operation === 'open' && profile.code === 'ENOSPC' && point.flags !== 'w' && point.flags !== 'wx')) {
      bad('Unsupported before-error operation/code combination.');
    }
  } else if (profile.kind === 'short-write' || profile.kind === 'partial-write-error') {
    const length = point.length;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 2) {
      return bad('A prefix-write target requires an integer request length of at least two.');
    }
    if (point.operation !== 'write' || (profile.kind === 'partial-write-error' && profile.code !== 'ENOSPC')) {
      return bad('Invalid prefix-write target.');
    }
    const prefix = profile.prefixBytes ?? Math.floor(length / 2);
    if (!Number.isSafeInteger(prefix) || prefix < 1 || prefix >= length) bad('Prefix must be at least one byte and shorter than the request.');
  } else bad('Unknown fault kind.');
}
