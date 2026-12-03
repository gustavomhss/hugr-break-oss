import { createHash } from 'node:crypto';
import { types as utilTypes } from 'node:util';
import type { JsonValue } from './types.js';

/** A structured engine cause. Free-form messages are never part of errorInfo. */
export class BreakError extends Error {
  readonly reason: string;
  readonly code: string;

  constructor(reason: string, message?: string) {
    const safeReason = /^[A-Z][A-Z0-9_]{0,63}$/.test(reason) ? reason : 'HARNESS_ERROR';
    super(message ?? safeReason);
    this.name = 'BreakError';
    this.reason = safeReason;
    this.code = safeReason;
  }
}

export interface BudgetDiagnostic { reason: string; dimension: string; limit: number; observed: number; caseId?: string; observedExact?: string; observedCapped?: boolean; }

/** Numeric operational metadata; free-form error text remains private by default. */
export class BudgetError extends BreakError {
  readonly diagnostic: BudgetDiagnostic;
  constructor(dimension: string, limit: number, observed: number | bigint, reason = 'BUDGET_EXCEEDED') {
    super(reason);
    const exact = typeof observed === 'bigint' ? observed : Number.isSafeInteger(observed) ? BigInt(observed) : undefined;
    const capped = exact === undefined || exact > BigInt(Number.MAX_SAFE_INTEGER) || exact < BigInt(Number.MIN_SAFE_INTEGER);
    this.diagnostic = {reason, dimension, limit,
      observed: capped ? (observed < 0 ? Number.MIN_SAFE_INTEGER : Number.MAX_SAFE_INTEGER) : Number(exact),
      ...(capped ? {observedCapped:true, ...(exact !== undefined ? {observedExact:exact.toString()} : {})} : {})};
  }
}

function dataProperty(value: unknown, key: string): unknown {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return undefined;
  let current: object | null = value as object;
  // Do not execute getters or Proxy traps while reporting an exception.
  for (let depth = 0; current !== null && depth < 8; depth++) {
    if (utilTypes.isProxy(current)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) return 'value' in descriptor ? descriptor.value : undefined;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return undefined;
}

export function reasonOf(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    let current: object | null = error;
    for (let depth = 0; current !== null && depth < 8; depth++) {
      if (utilTypes.isProxy(current)) break;
      if (current === BreakError.prototype) {
        const reason = dataProperty(error, 'reason');
        if (typeof reason === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(reason)) return reason;
        break;
      }
      current = Object.getPrototypeOf(current) as object | null;
    }
  }
  return 'HARNESS_ERROR';
}

const ERROR_NAMES = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError',
  'URIError', 'AggregateError', 'AbortError', 'BreakError',
]);

/** Bounded protocol metadata: no arbitrary name, message, stack, path or cause. */
export function errorInfo(error: unknown): { name: string; code?: string } {
  const candidateName = dataProperty(error, 'name');
  const name = typeof candidateName === 'string' && ERROR_NAMES.has(candidateName) ? candidateName : 'Error';
  const code = dataProperty(error, 'code');
  return typeof code === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(code)
    ? { name, code }
    : { name };
}

function invalidJson(detail: string): never {
  throw new BreakError('CONFIG_INVALID', `Unsupported JSON value: ${detail}`);
}

function unicode(value: string): void {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) invalidJson('unpaired high surrogate');
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      invalidJson('unpaired low surrogate');
    }
  }
}

type JsonFrame =
  | { kind: 'value'; value: unknown }
  | { kind: 'token'; text: string }
  | { kind: 'close'; value: object; text: string };

/**
 * RFC 8785/JCS over Break's JSON subset. Unsafe integers are deliberately refused
 * by the identity contract even though JCS alone permits their IEEE-754 values.
 * Iterative traversal avoids a call-stack limit on otherwise valid JSON.
 */
function serialize(value: unknown, maxBytes?: number): string {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)) {
    throw new BreakError('CONFIG_INVALID', 'maxBytes must be a positive safe integer');
  }
  const parts: string[] = [];
  let bytes = 0;
  const append = (text: string): void => {
    bytes += Buffer.byteLength(text, 'utf8');
    if (maxBytes !== undefined && bytes > maxBytes) {
      throw new BreakError('BUDGET_EXCEEDED', `JSON bytes exceed ${maxBytes}`);
    }
    parts.push(text);
  };
  const ancestors = new Set<object>();
  const stack: JsonFrame[] = [{ kind: 'value', value }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'token') { append(frame.text); continue; }
    if (frame.kind === 'close') {
      append(frame.text);
      ancestors.delete(frame.value);
      continue;
    }
    const current = frame.value;
    if (current === null) { append('null'); continue; }
    if (typeof current === 'boolean') { append(current ? 'true' : 'false'); continue; }
    if (typeof current === 'string') {
      unicode(current);
      append(JSON.stringify(current));
      continue;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) invalidJson('non-finite number');
      if (Number.isInteger(current) && !Number.isSafeInteger(current)) invalidJson('unsafe integer');
      append(JSON.stringify(current));
      continue;
    }
    if (typeof current !== 'object') invalidJson(typeof current);
    if (utilTypes.isProxy(current)) invalidJson('Proxy');
    if (ancestors.has(current)) invalidJson('cycle');
    const array = Array.isArray(current);
    const prototype = Object.getPrototypeOf(current);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      invalidJson('non-plain instance');
    }
    const keys = Reflect.ownKeys(current);
    if (keys.some((key) => typeof key !== 'string')) invalidJson('symbol property');
    const properties = Object.getOwnPropertyDescriptors(current);
    for (const key of keys as string[]) {
      const property = properties[key]!;
      if (!('value' in property)) invalidJson('accessor property');
      if (!(array && key === 'length') && !property.enumerable) invalidJson('non-enumerable property');
      unicode(key);
    }
    ancestors.add(current);
    if (array) {
      const length = current.length;
      if (keys.length !== length + 1) invalidJson('sparse array or extra array property');
      // Check every index explicitly; equal key counts alone do not rule out holes.
      for (let i = 0; i < length; i++) {
        if (!Object.hasOwn(properties, String(i))) invalidJson('sparse array');
      }
      append('[');
      stack.push({ kind: 'close', value: current, text: ']' });
      for (let i = length - 1; i >= 0; i--) {
        stack.push({ kind: 'value', value: properties[String(i)]!.value });
        if (i > 0) stack.push({ kind: 'token', text: ',' });
      }
    } else {
      // Write members directly. Rebuilding an object would reorder integer keys.
      const sorted = (keys as string[]).sort(); // UTF-16 code-unit order, not localeCompare.
      append('{');
      stack.push({ kind: 'close', value: current, text: '}' });
      for (let i = sorted.length - 1; i >= 0; i--) {
        const key = sorted[i]!;
        stack.push({ kind: 'value', value: properties[key]!.value });
        stack.push({ kind: 'token', text: `${JSON.stringify(key)}:` });
        if (i > 0) stack.push({ kind: 'token', text: ',' });
      }
    }
  }
  return parts.join('');
}

export function canonical(value: unknown): string {
  return serialize(value);
}

export function assertJson(value: unknown, maxBytes?: number): asserts value is JsonValue {
  serialize(value, maxBytes);
}

export function sha256(bytes: Uint8Array | string): string {
  if (typeof bytes !== 'string' && !(bytes instanceof Uint8Array)) {
    throw new BreakError('CONFIG_INVALID', 'sha256 requires bytes or a UTF-8 string');
  }
  return createHash('sha256').update(bytes).digest('hex');
}

export function digest(domain: string, value: unknown): string {
  if (typeof domain !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(domain)) {
    throw new BreakError('CONFIG_INVALID', 'Invalid digest domain');
  }
  return sha256(canonical({ schemaVersion: '1.0.0', domain, value }));
}
