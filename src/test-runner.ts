import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateFaultProfile } from './config.js';
import type { FaultProfile } from './types.js';

export interface TestFault {
  tests: string[][];
  file?: string;
  kinds?: SuiteEntry['kinds'];
  fault: Extract<FaultProfile, { kind: 'before-error' }>;
}

export interface TestFaultHit {
  test: string;
  file: string;
  selectors: number[];
  path: string;
}

export interface SuiteEntry {
  names: string[];
  file: string;
  kind: 'suite' | 'test';
  kinds: Array<'suite' | 'test'>;
}

export type SuiteRecord = { type: 'entry'; entry: SuiteEntry } | { type: 'hit'; hit: TestFaultHit }
  | { type: 'attempt' };

function readSelection(value: unknown): Pick<TestFault, 'tests' | 'file' | 'kinds'> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['file', 'names', 'kinds'].includes(key))) {
    throw new Error('Expected a saved test selection.');
  }
  const { file, names, kinds } = value as { file?: unknown; names?: unknown; kinds?: unknown };
  if (typeof file !== 'string' || !file.trim() || !Array.isArray(names) || !names.length ||
      names.some(name => typeof name !== 'string' || !name.length) ||
      !Array.isArray(kinds) || kinds.length !== names.length ||
      kinds.some(kind => kind !== 'suite' && kind !== 'test')) {
    throw new Error('The saved test selection needs a file, names and matching test or suite kinds.');
  }
  return { file: resolve(file), tests: [names], kinds };
}

async function readConfig(path: string): Promise<TestFault> {
  const value: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['tests', 'file', 'fault', 'selection'].includes(key))) {
    throw new Error('Expected a fault file with tests or a saved selection.');
  }
  const { tests, file, fault: rawFault, selection } =
    value as { tests?: unknown; file?: unknown; fault?: unknown; selection?: unknown };
  const fault = validateFaultProfile(rawFault, 'test-fault');
  if (fault.kind !== 'before-error' || !['write', 'rename'].includes(fault.operation)) {
    throw new Error('Test suites support before-error on writeFile (write) and rename.');
  }
  if (selection !== undefined) {
    if (tests !== undefined || file !== undefined) throw new Error('Use either tests or a saved selection.');
    return { ...readSelection(selection), fault };
  }
  if (!Array.isArray(tests) || tests.length === 0 ||
      tests.some(test => typeof test !== 'string' || test.split(' > ').some(name => !name || name.trim() !== name))) {
    throw new Error('Set tests to an array of test or group names.');
  }
  if (file !== undefined && (typeof file !== 'string' || file.trim().length === 0)) {
    throw new Error('Set file to a test file path.');
  }
  if (!fault.target?.path) throw new Error('Set fault.target.path to the exact fixture path.');
  return { tests: tests.map((name: string) => name.split(' > ')),
    ...(typeof file === 'string' ? { file: resolve(file) } : {}), fault };
}

function runCommand(
  command: string[], env: NodeJS.ProcessEnv, onOutput?: (text: string) => void, signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) return Promise.resolve(130);
  return new Promise((finish, reject) => {
    const group = process.platform !== 'win32';
    const child = spawn(command[0]!, command.slice(1), {
      stdio: onOutput ? ['ignore', 'pipe', 'pipe'] : 'inherit', env, detached: group,
    });
    if (onOutput) {
      for (const stream of [child.stdout, child.stderr]) stream?.setEncoding('utf8').on('data', onOutput);
    }
    let interrupted: NodeJS.Signals | undefined;
    const relay = (signal: NodeJS.Signals) => {
      interrupted ??= signal;
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') process.stderr.write(`Break: ${String(error)}\n`);
      }
    };
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      relay('SIGINT');
      escalation = setTimeout(() => relay('SIGKILL'), 1500).unref();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    process.on('SIGINT', relay);
    process.on('SIGTERM', relay);
    const clean = () => {
      if (escalation) clearTimeout(escalation);
      signal?.removeEventListener('abort', cancel);
      process.removeListener('SIGINT', relay);
      process.removeListener('SIGTERM', relay);
    };
    child.once('error', error => { clean(); reject(error); });
    child.once('close', (code, childSignal) => {
      // The suite can exit while a fixture service still belongs to its process group.
      if (group && signal?.aborted) relay('SIGKILL');
      clean();
      const termination = interrupted ?? childSignal;
      finish(termination ? 128 + constants.signals[termination] : (code ?? 4));
    });
  });
}

export async function runTestSuite(args: string[]): Promise<number> {
  const usage = 'Usage: hugr-break test [--fault ./break.fault.json] [-- npm test]\n';
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(usage);
    return 0;
  }
  const separator = args.indexOf('--');
  const options = separator === -1 ? args : args.slice(0, separator);
  const command = separator === -1 ? ['npm', 'test'] : args.slice(separator + 1);
  if (!command[0] || (options.length !== 0 &&
      (options.length !== 2 || options[0] !== '--fault' || !options[1]))) {
    process.stderr.write(usage);
    return 2;
  }

  let config: TestFault;
  try {
    config = await readConfig(options[1] ?? 'break.fault.json');
  } catch (error) {
    process.stderr.write(`Break: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  try {
    const { code, hits, missed } = await runSuite(command, config);
    for (const hit of hits) {
      process.stderr.write(`Break: applied ${config.fault.code} on ${config.fault.operation} to ${JSON.stringify(config.fault.target?.path ?? hit.path)} in ${JSON.stringify(hit.test)} (${hit.file}).\n`);
    }
    if (missed.length) process.stderr.write(
      `Break: fault was never applied for ${missed.map(name => JSON.stringify(name)).join(', ')}. Check the selected tests and fixture path ${JSON.stringify(config.fault.target?.path)}.\n`);
    return code || (missed.length ? 3 : 0);
  } catch (error) {
    process.stderr.write(`Break: ${error instanceof Error ? error.message : String(error)}\n`);
    return 4;
  }
}

export async function runSuite(
  command: string[], config?: TestFault, onOutput?: (text: string) => void, signal?: AbortSignal,
) {
  const directory = await mkdtemp(join(tmpdir(), 'break-test-'));
  try {
    const preload = new URL('./test-preload.js', import.meta.url).href;
    const nodeOptions = [process.env.NODE_OPTIONS, `--import=${preload}`].filter(Boolean).join(' ');
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: nodeOptions,
      HUGR_BREAK_TEST_FAULT: JSON.stringify({ config, directory, root: process.cwd() }) };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const code = await runCommand(command, env, onOutput, signal);
    const hits: TestFaultHit[] = [];
    const entries = new Map<string, SuiteEntry & { duplicate: boolean }>();
    let attempts = 0;
    const applied = new Set<number>();
    for (const name of signal?.aborted ? [] : await readdir(directory)) {
      const record = JSON.parse(await readFile(join(directory, name), 'utf8')) as SuiteRecord;
      if (record.type === 'hit') {
        hits.push(record.hit);
        for (const selector of record.hit.selectors) applied.add(selector);
      } else if (record.type === 'entry') {
        const { entry } = record;
        const key = JSON.stringify([entry.file, entry.kinds, entry.names]);
        entries.set(key, { ...entry, duplicate: entries.has(key) });
      } else {
        attempts++;
      }
    }
    const missed = config?.tests.filter((_, index) => !applied.has(index)).map(names => names.join(' > ')) ?? [];
    return { code, hits, entries: [...entries.values()], missed, attempts };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
