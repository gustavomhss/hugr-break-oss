import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateFaultProfile } from './config.js';
import type { FaultProfile } from './types.js';

export interface TestFault {
  tests: string[];
  file?: string;
  fault: Extract<FaultProfile, { kind: 'before-error' }> & { target: { path: string } };
}

export interface TestFaultHit {
  test: string;
  file: string;
  selectors: number[];
}

async function readConfig(path: string): Promise<TestFault> {
  const value: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['tests', 'file', 'fault'].includes(key))) {
    throw new Error('Expected a fault file with tests, fault and an optional file.');
  }
  const { tests, file, fault: rawFault } = value as { tests?: unknown; file?: unknown; fault?: unknown };
  if (!Array.isArray(tests) || tests.length === 0 ||
      tests.some(test => typeof test !== 'string' || test.split(' > ').some(name => !name || name.trim() !== name))) {
    throw new Error('Set tests to an array of test or group names.');
  }
  if (file !== undefined && (typeof file !== 'string' || file.trim().length === 0)) {
    throw new Error('Set file to a test file path.');
  }
  const fault = validateFaultProfile(rawFault, 'test-fault');
  if (fault.kind !== 'before-error' || !['write', 'rename'].includes(fault.operation)) {
    throw new Error('Test suites support before-error on writeFile (write) and rename.');
  }
  if (!fault.target?.path) throw new Error('Set fault.target.path to the exact fixture path.');
  return { tests, ...(typeof file === 'string' ? { file: resolve(file) } : {}),
    fault: { ...fault, target: { path: fault.target.path } } };
}

function runCommand(command: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((finish, reject) => {
    const group = process.platform !== 'win32';
    const child = spawn(command[0]!, command.slice(1), { stdio: 'inherit', env, detached: group });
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
    process.on('SIGINT', relay);
    process.on('SIGTERM', relay);
    const clean = () => {
      process.removeListener('SIGINT', relay);
      process.removeListener('SIGTERM', relay);
    };
    child.once('error', error => { clean(); reject(error); });
    child.once('close', (code, signal) => {
      clean();
      const termination = interrupted ?? signal;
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

  const directory = await mkdtemp(join(tmpdir(), 'break-test-'));
  try {
    const preload = new URL('./test-preload.js', import.meta.url).href;
    const nodeOptions = [process.env.NODE_OPTIONS, `--import=${preload}`].filter(Boolean).join(' ');
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: nodeOptions,
      HUGR_BREAK_TEST_FAULT: JSON.stringify({ config, directory, root: process.cwd() }) };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const result = await runCommand(command, env);
    const applied = new Set<number>();
    for (const name of await readdir(directory)) {
      const hit = JSON.parse(await readFile(join(directory, name), 'utf8')) as TestFaultHit;
      for (const selector of hit.selectors) applied.add(selector);
      process.stderr.write(`Break: applied ${config.fault.code} on ${config.fault.operation} to ${JSON.stringify(config.fault.target.path)} in ${JSON.stringify(hit.test)} (${hit.file}).\n`);
    }
    const missed = config.tests.filter((_, index) => !applied.has(index));
    if (missed.length) process.stderr.write(
      `Break: fault was never applied for ${missed.map(name => JSON.stringify(name)).join(', ')}. Check the selected tests and fixture path ${JSON.stringify(config.fault.target.path)}.\n`);
    return result || (missed.length ? 3 : 0);
  } catch (error) {
    process.stderr.write(`Break: ${error instanceof Error ? error.message : String(error)}\n`);
    return 4;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
