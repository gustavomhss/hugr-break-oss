import test from 'node:test';
import assert from 'node:assert/strict';
import { assertJson, BreakError, canonical, digest, errorInfo, reasonOf, sha256 } from '../src/core.js';

const isReason = (reason: string) => (error: unknown): boolean => error instanceof BreakError && error.reason === reason;

test('JCS orders raw UTF-16 member names, including integer-looking keys', () => {
  const value = { '\u20ac': 'euro', '\r': 'control', '\ufb33': 'hebrew', '1': 'one', '\ud83d\ude00': 'emoji', '\u0080': 'c1', '\u00f6': 'latin' };
  assert.equal(canonical(value), '{"\\r":"control","1":"one","\u0080":"c1","ö":"latin","€":"euro","😀":"emoji","דּ":"hebrew"}');
  assert.equal(canonical({ 2: 'two', 10: 'ten' }), '{"10":"ten","2":"two"}');
});

test('JCS preserves array order and ECMAScript primitive serialization', () => {
  assert.equal(canonical({ z: [{ b: 2, a: 1 }, 3], a: [-0, 4.5, 0.002, 1e-27, true, null] }),
    '{"a":[0,4.5,0.002,1e-27,true,null],"z":[{"a":1,"b":2},3]}');
  assert.equal(canonical('\b\t\n\f\r\u000f"\\/'), '"\\b\\t\\n\\f\\r\\u000f\\"\\\\/"');
  assert.equal(canonical(Number.MAX_SAFE_INTEGER), '9007199254740991');
});

test('canonical refuses values outside the declared JSON subset', () => {
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  const sparse = new Array(1);
  const extraArray = Object.assign([1], { extra: true });
  const hidden = Object.defineProperty({}, 'secret', { value: 1 });
  const invalid: unknown[] = [
    NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, 1e30,
    undefined, 1n, Symbol('value'), () => 1, new Date(), new Uint8Array([1]),
    cyclic, sparse, extraArray, hidden, { value: undefined }, { [Symbol('key')]: 1 },
    '\ud800', '\udfff', { '\ud800': 'bad key' }, new (class Value { x = 1; })(),
  ];
  for (const value of invalid) assert.throws(() => canonical(value), isReason('CONFIG_INVALID'));
});

test('canonical never executes getters, toJSON or Proxy traps', () => {
  let executions = 0;
  const getter = Object.defineProperty({}, 'x', { enumerable: true, get() { executions++; return 1; } });
  const custom = { toJSON() { executions++; return 1; } };
  const proxy = new Proxy({}, { ownKeys() { executions++; return []; } });
  for (const value of [getter, custom, proxy]) assert.throws(() => canonical(value), isReason('CONFIG_INVALID'));
  assert.equal(executions, 0);
});

test('canonical accepts shared acyclic values, frozen objects and null prototypes', () => {
  const shared = Object.freeze({ b: 2, a: 1 });
  assert.equal(canonical([shared, shared]), '[{"a":1,"b":2},{"a":1,"b":2}]');
  const plain = Object.assign(Object.create(null), { b: 2, a: 1 });
  assert.equal(canonical(plain), '{"a":1,"b":2}');
  assert.equal(canonical(JSON.parse('{"__proto__":{"x":1}}')), '{"__proto__":{"x":1}}');
});

test('iterative canonicalization handles depth without recursive stack overflow', () => {
  let value: unknown = null;
  for (let i = 0; i < 2_000; i++) value = [value];
  assert.equal(canonical(value), '['.repeat(2_000) + 'null' + ']'.repeat(2_000));
});

test('JSON budget counts exact UTF-8 bytes and rejects invalid limits', () => {
  assert.doesNotThrow(() => assertJson('é', 4));
  assert.throws(() => assertJson('é', 3), isReason('BUDGET_EXCEEDED'));
  assert.doesNotThrow(() => assertJson({ x: 1 }, 7));
  assert.throws(() => assertJson({ x: 1 }, 6), isReason('BUDGET_EXCEEDED'));
  for (const limit of [0, -1, 1.5, NaN, Infinity]) assert.throws(() => assertJson(null, limit), isReason('CONFIG_INVALID'));
});

test('digests use versioned domains and exact UTF-8/blob bytes', () => {
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256(new Uint8Array([97, 98, 99])), sha256('abc'));
  assert.equal(digest('example', { b: 2, a: 1 }), digest('example', { a: 1, b: 2 }));
  assert.notEqual(digest('example', 1), digest('other', 1));
  assert.equal(digest('example', 1), sha256('{"domain":"example","schemaVersion":"1.0.0","value":1}'));
  assert.throws(() => digest('', 1), isReason('CONFIG_INVALID'));
});

test('error metadata omits free-form contents and does not invoke accessors', () => {
  const secret = 'PRIVATE_SENTINEL_DO_NOT_COPY';
  const error = Object.assign(new Error(secret), { name: secret, code: 'ENOSPC', path: secret });
  assert.deepEqual(errorInfo(error), { name: 'Error', code: 'ENOSPC' });
  assert.equal(JSON.stringify(errorInfo(error)).includes(secret), false);
  assert.deepEqual(errorInfo(new TypeError(secret)), { name: 'TypeError' });
  for (const code of ['', 'a'.repeat(65), 'space code', 'bad\ncode', secret + '/path']) {
    assert.deepEqual(errorInfo({ name: 'Error', code }), { name: 'Error' });
  }
  let calls = 0;
  const getter = Object.defineProperty({}, 'code', { get() { calls++; throw new Error(secret); } });
  const proxy = new Proxy({}, { getPrototypeOf() { calls++; throw new Error(secret); } });
  assert.deepEqual(errorInfo(getter), { name: 'Error' });
  assert.deepEqual(errorInfo(proxy), { name: 'Error' });
  assert.equal(reasonOf(Object.create(proxy)), 'HARNESS_ERROR');
  assert.equal(calls, 0);
});

test('only structured engine errors supply engine reasons', () => {
  assert.equal(reasonOf(new BreakError('INPUT_DRIFT', 'details')), 'INPUT_DRIFT');
  assert.equal(reasonOf(Object.assign(new Error('native'), { code: 'EIO' })), 'HARNESS_ERROR');
  assert.equal(reasonOf({ reason: 'INPUT_DRIFT' }), 'HARNESS_ERROR');
  assert.equal(reasonOf(new BreakError('invalid reason')), 'HARNESS_ERROR');
});
