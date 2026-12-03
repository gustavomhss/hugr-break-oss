import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { assertJson, BreakError, canonical, digest, errorInfo } from './core.js';
import { validateInputs } from './config.js';
import type { InputIdentity } from './internal.js';
import type { Inputs, ScenarioRef } from './types.js';

type Pattern = readonly string[];

export interface InputCollectionOptions {
  signal?: AbortSignal;
  /** Absolute epoch-millisecond campaign deadline, not an additional duration. */
  deadline?: number;
}

type Guard = () => void;

// Segment wildcard matching has no regex backtracking or locale dependence.
function segmentMatches(value: string, pattern: string): boolean {
  const text = [...value];
  const tokens = [...pattern];
  let previous = new Array<boolean>(text.length + 1).fill(false);
  previous[0] = true;
  for (const token of tokens) {
    const next = new Array<boolean>(text.length + 1).fill(false);
    if (token === '*') next[0] = previous[0]!;
    for (let i = 1; i <= text.length; i++) {
      next[i] = token === '*'
        ? previous[i]! || next[i - 1]!
        : previous[i - 1]! && (token === '?' || token === text[i - 1]);
    }
    previous = next;
  }
  return previous[text.length]!;
}

/** NFA states after consuming a path; ** consumes zero or more whole segments. */
function patternStates(relative: string, pattern: Pattern): Set<number> {
  const close = (states: Set<number>): Set<number> => {
    for (let i = 0; i < pattern.length; i++) {
      if (states.has(i) && pattern[i] === '**') states.add(i + 1);
    }
    return states;
  };
  let states = close(new Set([0]));
  for (const segment of relative === '' ? [] : relative.split('/')) {
    const next = new Set<number>();
    for (const state of states) {
      const token = pattern[state];
      if (token === '**') next.add(state);
      else if (token !== undefined && segmentMatches(segment, token)) next.add(state + 1);
    }
    states = close(next);
    if (states.size === 0) break;
  }
  return states;
}

function matches(relative: string, pattern: Pattern): boolean {
  return patternStates(relative, pattern).has(pattern.length);
}

function couldContain(relative: string, pattern: Pattern): boolean {
  return [...patternStates(relative, pattern)].some((state) => state < pattern.length);
}

function safeName(value: string): void {
  if (value === '' || value === '.' || value === '..' || /[\\/\u0000-\u001f\u007f]/.test(value)) {
    throw new BreakError('CONFIG_INVALID', 'Unsafe declared input entry name');
  }
  assertJson(value);
}

function regular(stats: BigIntStats): void {
  if (!stats.isFile() || stats.nlink !== 1n) {
    throw new BreakError('CONFIG_INVALID', 'Declared inputs must be regular files without hardlinks');
  }
  if (stats.size < 0n || stats.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BreakError('CONFIG_INVALID', 'Declared input size is not a safe integer');
  }
}

function sameStat(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink
    && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Check all existing ancestors. This is scoped safety, not a hostile-writer sandbox. */
async function directoryChain(directory: string, guard: Guard): Promise<void> {
  guard();
  const absolute = path.resolve(directory);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  const rootStat = await lstat(current, { bigint: true });
  guard();
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new BreakError('CONFIG_INVALID', 'Unsafe project root');
  for (const component of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const stat = await lstat(current, { bigint: true });
    guard();
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new BreakError('CONFIG_INVALID', 'Input ancestor must be a real directory');
  }
}

function excluded(relative: string, patterns: readonly Pattern[]): boolean {
  const components = relative.split('/');
  for (let i = 1; i <= components.length; i++) {
    const prefix = components.slice(0, i).join('/');
    if (patterns.some((pattern) => matches(prefix, pattern))) return true;
  }
  return false;
}

async function inventory(
  root: string, include: readonly Pattern[], exclude: readonly Pattern[], required: ReadonlySet<string>,
  guard: Guard,
): Promise<Map<string, BigIntStats>> {
  const files = new Map<string, BigIntStats>();
  const directories = [''];
  while (directories.length > 0) {
    guard();
    const relative = directories.pop()!;
    const absolute = relative === '' ? root : path.join(root, ...relative.split('/'));
    await directoryChain(absolute, guard);
    guard();
    const before = await lstat(absolute, { bigint: true });
    guard();
    const encodedNames = await readdir(absolute, { encoding: 'buffer' });
    guard();
    const names = encodedNames.map((bytes) => {
      const name = bytes.toString('utf8');
      if (!Buffer.from(name, 'utf8').equals(bytes)) throw new BreakError('CONFIG_INVALID', 'Input paths must use valid UTF-8');
      return name;
    }).sort();
    for (const name of names) {
      guard();
      const child = relative === '' ? name : `${relative}/${name}`;
      if (excluded(child, exclude)) continue;
      const wantedFile = required.has(child) || include.some((pattern) => matches(child, pattern));
      const wantedTree = [...required].some((entry) => entry.startsWith(`${child}/`))
        || include.some((pattern) => couldContain(child, pattern));
      if (!wantedFile && !wantedTree) continue;
      safeName(name);
      const stat = await lstat(path.join(absolute, name), { bigint: true });
      guard();
      if (stat.isSymbolicLink()) throw new BreakError('CONFIG_INVALID', 'Symlinks cannot be declared inputs');
      if (stat.isDirectory()) {
        if (required.has(child)) throw new BreakError('CONFIG_INVALID', 'Required input is a directory');
        if (wantedTree) directories.push(child);
      } else if (stat.isFile()) {
        if (wantedFile) { regular(stat); files.set(child, stat); }
      } else {
        throw new BreakError('CONFIG_INVALID', 'Special entries cannot be declared inputs');
      }
    }
    const after = await lstat(absolute, { bigint: true });
    guard();
    // An excluded sibling may change without changing a declared input. Compare
    // directory identity, then let the second selected inventory catch membership drift.
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode) {
      throw new BreakError('INPUT_DRIFT', 'Directory changed during input collection');
    }
  }
  for (const entry of required) {
    if (!files.has(entry)) throw new BreakError('CONFIG_INVALID', 'Required declared input is missing');
  }
  return files;
}

async function hashFile(root: string, relative: string, observed: BigIntStats, guard: Guard): Promise<string> {
  guard();
  const absolute = path.join(root, ...relative.split('/'));
  await directoryChain(path.dirname(absolute), guard);
  guard();
  const before = await lstat(absolute, { bigint: true });
  guard();
  regular(before);
  if (!sameStat(observed, before)) throw new BreakError('INPUT_DRIFT', 'Input changed before hashing');
  // O_NONBLOCK prevents a regular-file-to-FIFO race from blocking open indefinitely.
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let completed = false;
  try {
    // Enter finally ownership before checking abort after open, so no handle leaks.
    guard();
    const opened = await handle.stat({ bigint: true });
    guard();
    regular(opened);
    if (!sameStat(before, opened)) throw new BreakError('INPUT_DRIFT', 'Input changed while opening');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(65_536);
    let position = 0;
    const expectedBytes = Number(opened.size);
    while (position < expectedBytes) {
      guard();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, expectedBytes - position), position);
      guard();
      if (bytesRead === 0) throw new BreakError('INPUT_DRIFT', 'Input shortened while hashing');
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    guard();
    const pathAfter = await lstat(absolute, { bigint: true });
    guard();
    regular(after);
    regular(pathAfter);
    if (!sameStat(opened, after) || !sameStat(opened, pathAfter)) throw new BreakError('INPUT_DRIFT', 'Input changed while hashing');
    const result = hash.digest('hex');
    completed = true;
    return result;
  } finally {
    await handle.close();
    // Preserve an existing read/identity failure; do not replace it with a later timeout.
    if (completed) guard();
  }
}

function environment(keys: readonly string[]): InputIdentity['env'] {
  return [...keys].sort().map((name) => {
    const value = process.env[name];
    const present = value !== undefined;
    return { name, present, digest: digest('input-env', { name, present, value: value ?? null }) };
  });
}

/**
 * Collect one stable snapshot of explicitly declared inputs, without importing code.
 * The caller must collect/compare again before and after every supervised phase.
 */
export async function collectInputIdentity(inputs: Inputs, scenario: ScenarioRef, options: InputCollectionOptions = {}): Promise<InputIdentity> {
  if (options.deadline !== undefined && (!Number.isSafeInteger(options.deadline) || options.deadline < 0)) {
    throw new BreakError('CONFIG_INVALID', 'Input deadline must be an absolute safe millisecond value');
  }
  const guard = (): void => {
    if (options.signal?.aborted) throw new BreakError('CANCELLED');
    if (options.deadline !== undefined && Date.now() >= options.deadline) throw new BreakError('BUDGET_EXCEEDED');
  };
  guard();
  const declaration = validateInputs(inputs);
  assertJson(scenario);
  if (typeof scenario !== 'object' || scenario === null || Array.isArray(scenario)
    || Object.keys(scenario).some((key) => key !== 'modulePath' && key !== 'exportName')
    || typeof scenario.modulePath !== 'string' || scenario.modulePath.length === 0
    || /[\\\u0000-\u001f\u007f]/.test(scenario.modulePath)
    || (scenario.exportName !== undefined && (typeof scenario.exportName !== 'string'
      || !/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(scenario.exportName)))) {
    throw new BreakError('CONFIG_INVALID', 'Invalid scenario reference');
  }
  const modulePath = path.resolve(scenario.modulePath);
  const root = path.resolve(path.dirname(modulePath), declaration.projectRoot);
  const moduleRelative = path.relative(root, modulePath).split(path.sep).join('/');
  if (moduleRelative === '' || moduleRelative === '..' || moduleRelative.startsWith('../') || path.isAbsolute(moduleRelative)) {
    throw new BreakError('CONFIG_INVALID', 'Scenario module must be inside projectRoot');
  }
  for (const component of moduleRelative.split('/')) safeName(component);
  const required = new Set([moduleRelative, ...declaration.oracleFiles, ...declaration.lockfiles]);
  const include = declaration.include.map((pattern) => pattern.split('/'));
  const exclude = (declaration.exclude ?? []).map((pattern) => pattern.split('/'));
  for (const entry of required) {
    if (excluded(entry, exclude)) throw new BreakError('CONFIG_INVALID', 'Required input cannot be excluded');
  }
  const env = environment(declaration.envKeys ?? []);
  try {
    await directoryChain(root, guard);
    guard();
    const observed = await inventory(root, include, exclude, required, guard);
    guard();
    const files: InputIdentity['files'] = [];
    for (const relative of [...observed.keys()].sort()) {
      const stat = observed.get(relative)!;
      const sha256 = await hashFile(root, relative, stat, guard);
      guard();
      files.push({ path: relative, size: Number(stat.size), sha256 });
    }
    // Detect additions, removals and changes to an earlier file while later files were read.
    const after = await inventory(root, include, exclude, required, guard);
    guard();
    if (after.size !== observed.size || [...observed].some(([name, stat]) => !after.has(name) || !sameStat(stat, after.get(name)!))) {
      throw new BreakError('INPUT_DRIFT', 'Input inventory changed during collection');
    }
    if (canonical(env) !== canonical(environment(declaration.envKeys ?? []))) throw new BreakError('INPUT_DRIFT', 'Declared environment changed during collection');
    const normalizedDeclaration = {
      include: [...declaration.include].sort(), exclude: [...(declaration.exclude ?? [])].sort(),
      oracleFiles: [...declaration.oracleFiles].sort(), lockfiles: [...declaration.lockfiles].sort(),
      envKeys: [...(declaration.envKeys ?? [])].sort(),
    };
    const oraclePaths = new Set([...declaration.oracleFiles, ...declaration.lockfiles]);
    const result = {
      inputDigest: digest('input-identity', {
        scenario: { modulePath: moduleRelative, exportName: scenario.exportName ?? 'default' },
        declaration: normalizedDeclaration, files, env,
      }),
      oracleDigest: digest('oracle-input-identity', { files: files.filter((file) => oraclePaths.has(file.path)), env }),
      files,
      env,
    };
    guard();
    return result;
  } catch (error) {
    if (error instanceof BreakError) throw error;
    const code = errorInfo(error).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
      throw new BreakError('CONFIG_INVALID', 'A declared input or its ancestor is unavailable');
    }
    throw new BreakError('HARNESS_ERROR', 'Could not collect declared input identity');
  }
}
