import test from 'node:test';
import assert from 'node:assert/strict';
import { assertJson, BreakError } from '../src/core.js';
import { DEFAULT_LIMITS, defineScenario, validateInputs, validateLimits, validateScenario } from '../src/config.js';
import type { FaultProfile, Inputs, Limits, Scenario } from '../src/types.js';

function scenario(): Scenario {
  return {
    id: 'checkpoint', version: '0.1.0',
    inputs: { projectRoot: '.', include: ['src/**/*.ts'], oracleFiles: ['scenario.ts'], lockfiles: ['package-lock.json'] },
    eligibility: { serialInstrumentedIo: true, noExternalWriters: true, noScenarioSubprocesses: true, scopedIoAcknowledged: true },
    setup: async () => null, run: async () => {}, recover: async () => null,
    checks: [{ id: 'checkpoint-integrity', check: () => true }],
    outcomePolicy: { allowReturn: true, allowedErrorCodes: ['ENOSPC', 'EIO'] },
    faultProfiles: [{ id: 'partial', kind: 'partial-write-error', operation: 'write', code: 'ENOSPC' }],
  };
}
const invalid = (error: unknown): boolean => error instanceof BreakError && error.reason === 'CONFIG_INVALID';

test('definition is pure, preserves identity and produces a functions-free descriptor', () => {
  let invoked = 0;
  const value = scenario();
  value.setup = async () => { invoked++; return null; };
  value.run = async () => { invoked++; };
  value.recover = async () => { invoked++; return null; };
  value.checks = [{ id: 'integrity', check: () => { invoked++; return true; } }];
  assert.equal(defineScenario(value), value);
  const descriptor = validateScenario(value);
  assertJson(descriptor);
  assert.deepEqual(descriptor.checks, ['integrity']);
  assert.deepEqual(descriptor.limits, DEFAULT_LIMITS);
  assert.equal(Object.hasOwn(descriptor, 'run'), false);
  assert.equal(invoked, 0);
  descriptor.inputs.include.push('different.ts');
  assert.deepEqual(value.inputs.include, ['src/**/*.ts']);
});

test('unknown fields are rejected at every configuration level', () => {
  const mutations: ((value: Scenario) => unknown)[] = [
    (value) => ({ ...value, schemaVersion: '99' }),
    (value) => ({ ...value, inputs: { ...value.inputs, discover: true } }),
    (value) => ({ ...value, eligibility: { ...value.eligibility, sandbox: true } }),
    (value) => ({ ...value, outcomePolicy: { ...value.outcomePolicy, ignoreAll: true } }),
    (value) => ({ ...value, limits: { maxCases: 1, future: 1 } }),
    (value) => ({ ...value, checks: [{ ...value.checks[0], other: 1 }] }),
    (value) => ({ ...value, faultProfiles: [{ ...value.faultProfiles[0], phase: 'recover' }] }),
    (value) => ({ ...value, faultProfiles: [{ ...value.faultProfiles[0], target: { flags: 'w' } }] }),
  ];
  for (const change of mutations) assert.throws(() => validateScenario(change(scenario())), invalid);
});

test('missing hooks, duplicate IDs, empty checks and declined eligibility are invalid', () => {
  const value = scenario();
  for (const variant of [
    { ...value, setup: undefined }, { ...value, run: 'intent text' }, { ...value, checks: [] },
    { ...value, checks: [...value.checks, ...value.checks] },
    { ...value, checks: [{ id: 'run-outcome', check: () => true }] },
    { ...value, faultProfiles: [] }, { ...value, faultProfiles: [...value.faultProfiles, ...value.faultProfiles] },
    { ...value, eligibility: { ...value.eligibility, noExternalWriters: false } },
    { ...value, outcomePolicy: { allowReturn: true, allowedErrorCodes: ['EIO', 'EIO'] } },
  ]) assert.throws(() => validateScenario(variant), invalid);
});

test('configuration validation never evaluates accessor fields', () => {
  let invoked = 0;
  const value = scenario();
  Object.defineProperty(value, 'run', { enumerable: true, get() { invoked++; return async () => {}; } });
  assert.throws(() => validateScenario(value), invalid);
  assert.equal(invoked, 0);
});

test('all before-error combinations match the closed operation/errno matrix', () => {
  const allowed: Record<string, string[]> = { open: ['EACCES', 'EMFILE', 'ENOSPC'], write: ['ENOSPC', 'EIO'], sync: ['EIO'], rename: ['EACCES', 'EIO'], unlink: ['EACCES', 'EIO'] };
  for (const operation of ['open', 'write', 'sync', 'rename', 'unlink', 'readFile', 'close', 'writeFile']) {
    for (const code of ['EACCES', 'EMFILE', 'ENOSPC', 'EIO', 'EINTR']) {
      const value = { ...scenario(), faultProfiles: [{ id: 'fault', kind: 'before-error', operation, code }] };
      if (allowed[operation]?.includes(code)) assert.doesNotThrow(() => validateScenario(value));
      else assert.throws(() => validateScenario(value), invalid);
    }
  }
});

test('prefix profile validation rejects invalid bytes, codes and operations', () => {
  for (const kind of ['short-write', 'partial-write-error']) {
    const valid = { id: 'prefix', kind, operation: 'write', ...(kind === 'partial-write-error' ? { code: 'ENOSPC' } : {}) };
    assert.doesNotThrow(() => validateScenario({ ...scenario(), faultProfiles: [{ ...valid, prefixBytes: 7 }] }));
    for (const prefixBytes of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => validateScenario({ ...scenario(), faultProfiles: [{ ...valid, prefixBytes }] }), invalid);
    }
    assert.throws(() => validateScenario({ ...scenario(), faultProfiles: [{ ...valid, operation: 'sync' }] }), invalid);
    assert.throws(() => validateScenario({ ...scenario(), faultProfiles: [{ ...valid, code: 'EIO' }] }), invalid);
  }
  const before: FaultProfile = { id: 'open', kind: 'before-error', operation: 'open', code: 'ENOSPC' };
  assert.throws(() => validateScenario({ ...scenario(), faultProfiles: [{ ...before, prefixBytes: 1 }] }), invalid);
});

test('limits validate defaults and overrides without mutation or unknown keys', () => {
  const result = validateLimits({ maxCases: 3 });
  assert.equal(result.maxCases, 3);
  assert.equal(DEFAULT_LIMITS.maxCases, 128);
  assert.equal(Object.isFrozen(DEFAULT_LIMITS), true);
  for (const value of [0, -1, 1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '2']) {
    assert.throws(() => validateLimits({ maxCases: value } as Partial<Limits>), invalid);
  }
  assert.throws(() => validateLimits({ future: 1 } as Partial<Limits>), invalid);
  assert.throws(() => validateLimits({ maxCases: 2 }, { ...DEFAULT_LIMITS, maxCases: 0 }), invalid);
  assert.throws(() => validateScenario({ ...scenario(), limits: { maxMessageBytes: 10 } }),
    (error: unknown) => error instanceof BreakError && error.reason === 'BUDGET_EXCEEDED');
});

test('input declarations require explicit oracle/lockfile and a deterministic scoped glob language', () => {
  const inputs = scenario().inputs;
  assert.doesNotThrow(() => validateInputs({ ...inputs, projectRoot: '..', include: ['**/*.ts', 'src/?ile.*'] }));
  for (const pattern of ['', '/absolute', '../outside', 'src/../file', './file', 'a//b', 'a\\b', 'a\0b', 'src/{a,b}.ts', 'src/[ab].ts', 'a**b', '!secret', 'C:/secret']) {
    assert.throws(() => validateInputs({ ...inputs, include: [pattern] }), invalid);
  }
  for (const field of ['include', 'oracleFiles', 'lockfiles'] as const) {
    assert.throws(() => validateInputs({ ...inputs, [field]: [] }), invalid);
  }
  assert.throws(() => validateInputs({ ...inputs, oracleFiles: ['**/*.ts'] }), invalid);
  assert.throws(() => validateInputs({ ...inputs, envKeys: ['KEY', 'KEY'] }), invalid);
  assert.throws(() => validateInputs({ ...inputs, envKeys: ['SECRET=VALUE'] }), invalid);
  assert.throws(() => validateInputs({ ...inputs, include: new Array(1) } as Inputs), invalid);
});
