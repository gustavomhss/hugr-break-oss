import { checkpointScenario } from './checkpoint-support.mjs';
export default checkpointScenario('reference-a-overwrite', 'overwrite', [
  { id: 'partial-write', kind: 'partial-write-error', operation: 'write', code: 'ENOSPC', target: { path: 'checkpoint.json' } },
]);
