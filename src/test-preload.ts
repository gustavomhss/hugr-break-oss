import { AsyncLocalStorage, createHook, executionAsyncId } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { tracingChannel } from 'node:diagnostics_channel';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import * as nodeTest from 'node:test';
import { fileURLToPath } from 'node:url';
import type { TestFault, TestFaultHit } from './test-runner.js';

interface Trace {
  name: string;
  file?: string;
  nesting: number;
  type: 'suite' | 'test';
}

interface TestScope {
  trace: Trace;
  ancestors: Trace[];
  selectors: number[];
  finished: boolean;
  context: ReturnType<typeof nodeTest.getTestContext>;
  applied: boolean;
}

function filePath(value: unknown): string | undefined {
  if (typeof value === 'string') return resolve(value);
  if (Buffer.isBuffer(value)) {
    const path = value.toString();
    if (Buffer.from(path).equals(value)) return resolve(path);
  }
  if (value instanceof URL && value.protocol === 'file:') {
    try { return resolve(fileURLToPath(value)); } catch { return undefined; }
  }
  return undefined;
}

function install({ config, directory, root }: { config: TestFault; directory: string; root: string }): void {
  const scopes = new AsyncLocalStorage<TestScope>();
  const channel = tracingChannel<TestScope, Trace>('node.test');
  const fault = config.fault;
  const target = resolve(root, fault.target.path);
  const selectors = config.tests.map(test => test.split(' > '));
  const testResources = new Set<number>();
  const hookResources = new Set<number>();

  // A hook can inherit its parent's test context. Keep the hook and its async
  // operations out of the fault scope even when the owner test is selected.
  createHook({
    init(id, type, triggerId, resource) {
      if (type === 'Test') {
        testResources.add(id);
        if (resource.constructor.name === 'TestHook') hookResources.add(id);
      } else if (hookResources.has(triggerId) || hookResources.has(executionAsyncId())) {
        hookResources.add(id);
      }
    },
    destroy(id) {
      testResources.delete(id);
      hookResources.delete(id);
    },
  }).enable();

  channel.start.bindStore(scopes, trace => {
    const parent = scopes.getStore();
    const nested = parent && parent.trace.file === trace.file && parent.trace.nesting < trace.nesting;
    const ancestors = nested ? [...parent.ancestors, trace] : [trace];
    const matches: number[] = [];
    if (trace.type === 'test' && testResources.has(executionAsyncId()) &&
        trace.file !== undefined && trace.name !== '<root>' &&
        (config.file === undefined || trace.file === config.file)) {
      selectors.forEach((selector, index) => {
        const isTestOrGroup = selector.length === ancestors.length || ancestors[selector.length - 1]?.type === 'suite';
        if (isTestOrGroup && selector.every((name, segment) => ancestors[segment]?.name === name)) matches.push(index);
      });
    }
    const context = nodeTest.getTestContext();
    return { trace, ancestors, selectors: matches, finished: false, context, applied: false };
  });
  channel.end.subscribe(trace => {
    const scope = scopes.getStore();
    if (scope && scope.trace === trace) scope.finished = true;
  });

  function failIfSelected(path: unknown, syscall: string, dest?: unknown): void {
    const scope = scopes.getStore();
    if (!scope?.selectors.length || scope.finished || scope.applied || hookResources.has(executionAsyncId()) ||
        !scope.context || scope.context !== nodeTest.getTestContext() || filePath(path) !== target) return;
    const destination = dest === undefined ? undefined : filePath(dest);
    if (syscall === 'rename' && destination === undefined) return;
    const error = Object.assign(new Error(`${fault.code}: injected ${syscall} failure at ${target}`), {
      code: fault.code, syscall, path: target, ...(destination === undefined ? {} : { dest: destination }),
    });
    const hit: TestFaultHit = { test: scope.ancestors.map(ancestor => ancestor.name).join(' > '),
      file: scope.trace.file!, selectors: scope.selectors };
    writeFileSync(join(directory, `${randomUUID()}.json`), JSON.stringify(hit), { flag: 'wx' });
    scope.applied = true;
    throw error;
  }

  if (fault.operation === 'write') {
    const writeFile = fs.writeFile;
    fs.writeFile = async (...args: Parameters<typeof writeFile>) => {
      failIfSelected(args[0], 'write');
      return writeFile(...args);
    };
  } else {
    const rename = fs.rename;
    fs.rename = async (...args: Parameters<typeof rename>) => {
      failIfSelected(args[0], 'rename', args[1]);
      return rename(...args);
    };
  }
  syncBuiltinESMExports();
}

const command = process.env.HUGR_BREAK_TEST_FAULT;
if (command) {
  if (typeof nodeTest.getTestContext !== 'function') {
    throw new Error('Break test requires Node.js 24.19+ on the 24 line or 26.1+ on the 26 line.');
  }
  install(JSON.parse(command) as Parameters<typeof install>[0]);
}
