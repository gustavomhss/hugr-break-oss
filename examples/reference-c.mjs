import { checkpointScenario } from './checkpoint-support.mjs';
export default checkpointScenario('reference-c-atomic-checkpoint', 'correct', [
  { id: 'open-denied', kind: 'before-error', operation: 'open', code: 'EACCES', target: { path: 'checkpoint.tmp' } },
  { id: 'write-full', kind: 'before-error', operation: 'write', code: 'ENOSPC', target: { path: 'checkpoint.tmp' } },
  { id: 'short-write', kind: 'short-write', operation: 'write', target: { path: 'checkpoint.tmp' } },
  { id: 'partial-write', kind: 'partial-write-error', operation: 'write', code: 'ENOSPC', target: { path: 'checkpoint.tmp' } },
  { id: 'sync-error', kind: 'before-error', operation: 'sync', code: 'EIO', target: { path: 'checkpoint.tmp' } },
  { id: 'rename-error', kind: 'before-error', operation: 'rename', code: 'EIO', target: { path: 'checkpoint.tmp' } },
]);
