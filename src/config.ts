import { types as utilTypes } from 'node:util';
import { assertJson, BreakError } from './core.js';
import type { ScenarioDescriptor } from './internal.js';
import type { FaultProfile, Inputs, Limits, Scenario } from './types.js';

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  maxImportMs: 5_000,
  maxPhaseMs: 30_000,
  maxCampaignMs: 300_000,
  maxCases: 128,
  maxPoints: 128,
  maxFixtureBytes: 33_554_432,
  maxFixtureEntries: 4_096,
  maxWorkspaceBytes: 67_108_864,
  maxEventsPerTrial: 50_000,
  maxTraceBytesPerTrial: 16_777_216,
  maxOutputBytesPerWorker: 1_048_576,
  maxMessageBytes: 1_048_576,
  maxArtifactBytesPerCampaign: 268_435_456,
});

function invalid(message: string): never { throw new BreakError('CONFIG_INVALID', message); }

function record(value: unknown, label: string, allowed: readonly string[], required = allowed): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
    invalid(`${label} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(`${label} must be a plain object`);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) invalid(`${label} has an unknown field`);
    const property = descriptors[key]!;
    if (!property.enumerable || !('value' in property)) invalid(`${label} requires enumerable data fields`);
    result[key] = property.value;
  }
  for (const key of required) if (!Object.hasOwn(result, key)) invalid(`${label}.${key} is required`);
  return result;
}

function array(value: unknown, label: string, minimum = 0): unknown[] {
  if (!Array.isArray(value) || utilTypes.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    invalid(`${label} must be an array`);
  }
  if (value.length < minimum || Reflect.ownKeys(value).length !== value.length + 1) invalid(`${label} must be dense and nonempty`);
  const result: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const property = Object.getOwnPropertyDescriptor(value, String(i));
    if (!property || !property.enumerable || !('value' in property)) invalid(`${label} requires data elements`);
    result.push(property.value);
  }
  return result;
}

function string(value: unknown, label: string, maximum = 4_096): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum) invalid(`${label} must be a bounded nonempty string`);
  assertJson(value);
  return value;
}

function identifier(value: unknown, label: string): string {
  const result = string(value, label, 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:+-]*$/.test(result)) invalid(`${label} must be a stable identifier`);
  return result;
}

function strings(value: unknown, label: string, minimum = 0, validate: (value: unknown, label: string) => string = string): string[] {
  const result = array(value, label, minimum).map((item) => validate(item, label));
  if (new Set(result).size !== result.length) invalid(`${label} contains duplicates`);
  return result;
}

/** POSIX-relative literal paths or the small, explicit v0 glob language. */
function inputPath(value: unknown, label: string, pattern: boolean): string {
  const result = string(value, label);
  if (/^[A-Za-z]:/.test(result) || result.startsWith('/') || /[\\\u0000-\u001f\u007f]/.test(result)) invalid(`${label} must be a scoped relative path`);
  const segments = result.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) invalid(`${label} contains an unsafe segment`);
  if (/[\[\]{}()!]/.test(result)) invalid(`${label} uses unsupported pattern syntax`);
  if (!pattern && /[*?]/.test(result)) invalid(`${label} must be a literal path`);
  if (pattern && segments.some((segment) => segment.includes('**') && segment !== '**')) invalid(`${label} requires ** as a whole segment`);
  return result;
}

/** Shared with the identity collector; this function performs no filesystem I/O. */
export function validateInputs(value: unknown): Inputs {
  const item = record(value, 'inputs', ['projectRoot', 'include', 'exclude', 'oracleFiles', 'lockfiles', 'envKeys'], ['projectRoot', 'include', 'oracleFiles', 'lockfiles']);
  const projectRoot = string(item.projectRoot, 'inputs.projectRoot');
  if (/[\\\u0000-\u001f\u007f]/.test(projectRoot) || /^[A-Za-z]:/.test(projectRoot)) invalid('inputs.projectRoot must be a filesystem path');
  const result: Inputs = {
    projectRoot,
    include: strings(item.include, 'inputs.include', 1, (v, label) => inputPath(v, label, true)),
    oracleFiles: strings(item.oracleFiles, 'inputs.oracleFiles', 1, (v, label) => inputPath(v, label, false)),
    lockfiles: strings(item.lockfiles, 'inputs.lockfiles', 1, (v, label) => inputPath(v, label, false)),
  };
  if (Object.hasOwn(item, 'exclude')) result.exclude = strings(item.exclude, 'inputs.exclude', 0, (v, label) => inputPath(v, label, true));
  if (Object.hasOwn(item, 'envKeys')) {
    result.envKeys = strings(item.envKeys, 'inputs.envKeys', 0, (v, label) => {
      const key = string(v, label, 128);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) invalid(`${label} contains an invalid name`);
      return key;
    });
  }
  return result;
}

export function validateLimits(partial?: Partial<Limits>, base: Limits = DEFAULT_LIMITS): Limits {
  const keys = Object.keys(DEFAULT_LIMITS) as (keyof Limits)[];
  const defaults = record(base, 'limits base', keys);
  const overrides = partial === undefined ? {} : record(partial, 'limits', keys, []);
  const result = {} as Limits;
  for (const key of keys) {
    const value = Object.hasOwn(overrides, key) ? overrides[key] : defaults[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) invalid(`limits.${key} must be a positive safe integer`);
    // Validate the base even when an override would otherwise hide its bad value.
    if (typeof defaults[key] !== 'number' || !Number.isSafeInteger(defaults[key]) || (defaults[key] as number) <= 0) invalid(`limits base.${key} is invalid`);
    result[key] = value;
  }
  return result;
}

const BEFORE_ERROR_CODES: Record<string, readonly string[]> = {
  open: ['EACCES', 'EMFILE', 'ENOSPC'],
  write: ['ENOSPC', 'EIO'],
  sync: ['EIO'],
  rename: ['EACCES', 'EIO'],
  unlink: ['EACCES', 'EIO'],
};

export function validateFaultProfile(value: unknown, defaultId?: string): FaultProfile {
  const fields = ['id', 'kind', 'operation', 'code', 'prefixBytes', 'target'];
  const required = defaultId === undefined ? ['id', 'kind', 'operation'] : ['kind', 'operation'];
  const item = record(value, 'fault profile', fields, required);
  const id = identifier(Object.hasOwn(item, 'id') ? item.id : defaultId, 'fault profile.id');
  let target: { path: string } | undefined;
  if (Object.hasOwn(item, 'target')) {
    const filter = record(item.target, 'fault profile.target', ['path'], []);
    target = Object.hasOwn(filter, 'path') ? { path: inputPath(filter.path, 'target.path', false) } : undefined;
  }
  const targetPart = target === undefined ? {} : { target };
  if (item.kind === 'before-error') {
    if (Object.hasOwn(item, 'prefixBytes')) invalid('before-error cannot declare prefixBytes');
    if (typeof item.operation !== 'string' || !Object.hasOwn(BEFORE_ERROR_CODES, item.operation)
      || typeof item.code !== 'string' || !BEFORE_ERROR_CODES[item.operation]!.includes(item.code)) {
      invalid('Unsupported before-error operation/code pair');
    }
    // ENOSPC on open is further restricted to w/wx by baseline point eligibility.
    return { id, kind: 'before-error', operation: item.operation, code: item.code, ...targetPart } as FaultProfile;
  }
  if (item.kind !== 'short-write' && item.kind !== 'partial-write-error') invalid('Unknown fault profile kind');
  if (item.operation !== 'write') invalid('Prefix faults require write');
  if (item.kind === 'short-write' && Object.hasOwn(item, 'code')) invalid('short-write cannot declare code');
  if (item.kind === 'partial-write-error' && item.code !== 'ENOSPC') invalid('partial-write-error requires ENOSPC');
  let prefix: { prefixBytes: number } | Record<string, never> = {};
  if (Object.hasOwn(item, 'prefixBytes')) {
    if (typeof item.prefixBytes !== 'number' || !Number.isSafeInteger(item.prefixBytes) || item.prefixBytes < 1) invalid('prefixBytes must be a positive safe integer');
    prefix = { prefixBytes: item.prefixBytes };
  }
  return item.kind === 'short-write'
    ? { id, kind: 'short-write', operation: 'write', ...prefix, ...targetPart }
    : { id, kind: 'partial-write-error', operation: 'write', code: 'ENOSPC', ...prefix, ...targetPart };
}

/** Validate an executable scenario inside its worker and return only JSON data. */
export function validateScenario(value: unknown): ScenarioDescriptor {
  const fields = ['id', 'version', 'inputs', 'eligibility', 'setup', 'run', 'recover', 'checks', 'outcomePolicy', 'faultProfiles', 'limits'];
  const item = record(value, 'scenario', fields, fields.filter((key) => key !== 'limits'));
  for (const key of ['setup', 'run', 'recover']) {
    if (typeof item[key] !== 'function' || utilTypes.isProxy(item[key])) invalid(`scenario.${key} must be a function`);
  }
  const eligibilityFields = ['serialInstrumentedIo', 'noExternalWriters', 'noScenarioSubprocesses', 'scopedIoAcknowledged'];
  const eligibility = record(item.eligibility, 'eligibility', eligibilityFields);
  if (eligibilityFields.some((key) => eligibility[key] !== true)) invalid('All eligibility declarations must be true');
  const checks = array(item.checks, 'checks', 1).map((entry) => {
    const check = record(entry, 'check', ['id', 'check']);
    if (typeof check.check !== 'function' || utilTypes.isProxy(check.check)) invalid('check.check must be a function');
    return identifier(check.id, 'check.id');
  });
  if (new Set(checks).size !== checks.length || checks.includes('run-outcome')) invalid('Check IDs must be unique and cannot use reserved run-outcome');
  const policy = record(item.outcomePolicy, 'outcomePolicy', ['allowReturn', 'allowedErrorCodes']);
  if (typeof policy.allowReturn !== 'boolean') invalid('allowReturn must be boolean');
  const codes = strings(policy.allowedErrorCodes, 'allowedErrorCodes', 0, (v, label) => {
    const code = string(v, label, 64);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(code)) invalid(`${label} requires bounded code identifiers`);
    return code;
  });
  const profiles = array(item.faultProfiles, 'faultProfiles', 1).map((profile) => validateFaultProfile(profile));
  if (new Set(profiles.map((profile) => profile.id)).size !== profiles.length) invalid('Fault profile IDs must be unique');
  const descriptor: ScenarioDescriptor = {
    id: identifier(item.id, 'scenario.id'),
    version: identifier(item.version, 'scenario.version'),
    inputs: validateInputs(item.inputs),
    eligibility: { serialInstrumentedIo: true, noExternalWriters: true, noScenarioSubprocesses: true, scopedIoAcknowledged: true },
    checks,
    outcomePolicy: { allowReturn: policy.allowReturn, allowedErrorCodes: codes },
    faultProfiles: profiles,
    limits: validateLimits(Object.hasOwn(item, 'limits') ? item.limits as Partial<Limits> : undefined),
  };
  assertJson(descriptor, descriptor.limits.maxMessageBytes);
  return descriptor;
}

/** Pure definition helper; closures remain local to the importing phase worker. */
export function defineScenario<T extends Scenario>(definition: T): T {
  validateScenario(definition);
  return definition;
}
