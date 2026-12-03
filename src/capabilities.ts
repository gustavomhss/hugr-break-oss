import { BreakError, canonical } from './core.js';

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

/** Internal, fixed v0 contract. This is not a registry or a claim of release qualification. */
export const NODE_FS_CAPABILITIES = freeze({
  id: 'node-fs',
  version: '0.1.0',
  protocolVersion: '1.0.0',
  schemaVersion: '1.0.0',
  environment: {
    platform: 'linux', arch: 'x64',
    nodeVersions: ['v24.22.3', 'v26.14.0'],
    filesystemTypes: [0xef53],
    qualification: 'candidate-specific-ci',
  },
  operations: {
    open: { flags: ['r', 'r+', 'w', 'wx'], mode: 'integer-permission-bits-0..4095', result: 'opaque-logical-handle' },
    readFile: { result: 'Uint8Array' },
    write: {
      payload: 'Uint8Array', offset: 'safe-nonnegative-integer', length: 'safe-nonnegative-integer-within-buffer',
      position: ['safe-nonnegative-integer', 'null-native-cursor'],
      result: ['native-bytesWritten', 'original-buffer-reference'],
    },
    sync: { nativeOperation: 'fsync', result: 'void' },
    close: { result: 'void', faultEligible: false },
    rename: { paths: ['source', 'destination'], result: 'void' },
    unlink: { result: 'void' },
    mkdir: { recursive: 'boolean', mode: 'integer-permission-bits-0..4095', result: 'void', operationEvent: false },
  },
  faultProfiles: {
    'before-error': {
      codes: {
        open: ['EACCES', 'EMFILE', 'ENOSPC'], write: ['ENOSPC', 'EIO'], sync: ['EIO'],
        rename: ['EACCES', 'EIO'], unlink: ['EACCES', 'EIO'],
      },
      openEnospcFlags: ['w', 'wx'],
      effect: 'selected-native-operation-not-called',
    },
    'short-write': {
      operations: ['write'], minimumRequestBytes: 2,
      prefix: 'explicit-integer-1..N-1-or-floor(N/2)',
      effect: 'one-native-prefix-write', result: 'actual-prefix-count',
    },
    'partial-write-error': {
      operations: ['write'], code: 'ENOSPC', minimumRequestBytes: 2,
      prefix: 'explicit-integer-1..N-1-or-floor(N/2)',
      effect: 'one-native-prefix-write-then-rejection',
    },
  },
  phases: {
    load: [],
    setup: ['open', 'readFile', 'write', 'sync', 'close', 'rename', 'unlink', 'mkdir'],
    run: ['open', 'readFile', 'write', 'sync', 'close', 'rename', 'unlink'],
    recover: ['open', 'readFile', 'write', 'sync', 'close', 'rename', 'unlink'],
    check: ['readFile'],
    injection: ['run'],
  },
  events: {
    encoding: 'JSON', types: ['EVENT', 'FAULT_INTENT', 'FAULT_APPLIED'],
    operationRecord: 'point-and-stable-result-v1', nativeError: 'bounded-name-and-code-only',
    confirmation: 'intent-ack-before-effect-and-applied-ack-before-delivery',
    workspaceBytes: 'outside-operation-fingerprint',
  },
  semantics: {
    asynchronous: true, concurrency: 'reject-overlap-sticky', faultsPerTrial: 1,
    handles: 'opaque-per-port-and-phase', paths: 'relative-posix-without-links-or-dot-segments',
    target: 'exact-request-and-completed-prefix-results',
    prefixConfirmation: 'native-count-must-equal-planned-prefix',
    phaseEnd: 'synchronous-revocation-and-sticky-late-io',
    workspace: 'logical-bytes-including-open-unlinked-inodes',
    recovery: 'fresh-worker-on-mutated-root-without-restore',
    exclusions: ['direct-bypass-io', 'hostile-code-isolation', 'power-loss-durability', 'network', 'database', 'process-faults'],
  },
  fingerprints: {
    structured: 'RFC8785/JCS-UTF8-SHA256', domainAndSchemaTagged: true,
    blobs: 'SHA256-exact-bytes',
  },
  stateReader: {
    id: 'workspace-manifest', version: '1.0.0', access: 'read-only',
    fields: ['relative-path', 'file-or-directory', 'mode', 'logical-size', 'file-sha256'],
    recoveredStateDigest: 'required-after-successful-recovery', rawContents: 'explicit-opt-in',
  },
} as const);

export type NodeFsCapabilities = typeof NODE_FS_CAPABILITIES;

const expected = canonical(NODE_FS_CAPABILITIES);

/**
 * Accept the one implemented wire contract, including a structurally equal fixture.
 * Unknown fields, capabilities and versions are refused rather than silently stripped.
 * Same-major changes are also refused until an explicit compatible contract is implemented.
 */
export function assertCapabilities(value: unknown): asserts value is NodeFsCapabilities {
  let encoded: string;
  try { encoded = canonical(value); }
  catch { throw new BreakError('UNSUPPORTED_CAPABILITY', 'Adapter capabilities must be a supported JSON manifest.'); }
  if (encoded !== expected) {
    throw new BreakError('UNSUPPORTED_CAPABILITY', 'Adapter capability, schema or protocol contract is not supported.');
  }
}
