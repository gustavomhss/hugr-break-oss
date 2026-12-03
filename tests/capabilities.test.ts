import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NODE_FS_CAPABILITIES, assertCapabilities } from '../src/capabilities.js';
import { BreakError } from '../src/core.js';

const refused = (error: unknown): boolean => error instanceof BreakError && error.reason === 'UNSUPPORTED_CAPABILITY';

function fixture(): Record<string, any> {
  return structuredClone(NODE_FS_CAPABILITIES);
}

test('AT-038: conforming fixture handshake accepts the fixed contract without a plugin registry', () => {
  assert.doesNotThrow(() => assertCapabilities(NODE_FS_CAPABILITIES));
  const copy = fixture();
  // Object member order has no meaning in the manifest; all fields still participate.
  const reordered = Object.fromEntries(Object.entries(copy).reverse());
  assert.doesNotThrow(() => assertCapabilities(reordered));
  assert.deepEqual(NODE_FS_CAPABILITIES.environment.nodeVersions, ['v24.22.3', 'v26.14.0']);
  assert.deepEqual(NODE_FS_CAPABILITIES.environment.filesystemTypes, [0xef53]);
  assert.equal(NODE_FS_CAPABILITIES.environment.qualification, 'candidate-specific-ci');
});

test('AT-038: unknown adapter, protocol/schema major, field or capability cannot negotiate silently', () => {
  const mutations: ((value: Record<string, any>) => void)[] = [
    value => { value.id = 'network'; },
    value => { value.version = '2.0.0'; },
    value => { value.protocolVersion = '2.0.0'; },
    value => { value.schemaVersion = '2.0.0'; },
    value => { value.schemaVersion = '1.1.0'; },
    value => { value.unknown = true; },
    value => { value.operations.write.atomic = true; },
    value => { value.operations.append = { result: 'void' }; },
    value => { value.phases.cleanup = ['unlink']; },
    value => { value.phases.injection.push('recover'); },
    value => { value.faultProfiles['before-error'].codes.readFile = ['EIO']; },
    value => { value.faultProfiles['short-write'].effect = 'pretend-short-count-after-full-write'; },
    value => { value.events.confirmation = 'intent-is-enough'; },
    value => { value.stateReader.version = '2.0.0'; },
    value => { value.environment.nodeVersions.push('v26.15.0'); },
    value => { value.environment.filesystemTypes.push(0x794c7630); },
    value => { delete value.fingerprints; },
  ];
  for (const mutate of mutations) {
    const value = fixture();
    mutate(value);
    assert.throws(() => assertCapabilities(value), refused);
  }
});

test('AT-038: malformed manifest data and accessors are refused without executing user code', () => {
  let calls = 0;
  const getter = Object.defineProperty(fixture(), 'id', { enumerable: true, get() { calls++; return 'node-fs'; } });
  const proxy = new Proxy(fixture(), { ownKeys() { calls++; return []; } });
  for (const value of [null, [], undefined, { ...fixture(), version: NaN }, getter, proxy]) {
    assert.throws(() => assertCapabilities(value), refused);
  }
  assert.equal(calls, 0);
});

test('AT-038: manifest fields are immutable and do not claim runtime qualification', () => {
  assert.equal(Object.isFrozen(NODE_FS_CAPABILITIES), true);
  assert.equal(Object.isFrozen(NODE_FS_CAPABILITIES.faultProfiles['before-error'].codes.open), true);
  assert.equal(Object.isFrozen(NODE_FS_CAPABILITIES.stateReader), true);
  assert.deepEqual(NODE_FS_CAPABILITIES.phases.check, ['readFile']);
  assert.deepEqual(NODE_FS_CAPABILITIES.phases.injection, ['run']);
  assert.equal(JSON.stringify(NODE_FS_CAPABILITIES).includes('PASS'), false);
});
