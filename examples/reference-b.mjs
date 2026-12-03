import { checkpointScenario } from './checkpoint-support.mjs';
export default checkpointScenario('reference-b-ignores-short-write', 'ignore-short', [
  { id: 'short-write', kind: 'short-write', operation: 'write', target: { path: 'checkpoint.tmp' } },
]);
