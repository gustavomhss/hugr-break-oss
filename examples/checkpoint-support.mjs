import { defineScenario } from '../dist/index.js';

const initial = JSON.stringify({ revision: 1, value: 'previous' }) + '\n';
const updated = JSON.stringify({ revision: 2, value: 'updated-value' }) + '\n';
const bytes = (text) => new TextEncoder().encode(text);

export function checkpointScenario(id, strategy, faultProfiles) {
  return defineScenario({
    id,
    version: '1',
    inputs: {
      projectRoot: '..',
      include: ['examples/*.mjs'],
      oracleFiles: ['examples/checkpoint-support.mjs'],
      lockfiles: ['package-lock.json'],
    },
    eligibility: { serialInstrumentedIo: true, noExternalWriters: true, noScenarioSubprocesses: true, scopedIoAcknowledged: true },
    async setup({ fs }) {
      const handle = await fs.open('checkpoint.json', 'wx', 0o600);
      try {
        const buffer = bytes(initial);
        const result = await handle.write(buffer, { offset: 0, length: buffer.length, position: 0 });
        if (result.bytesWritten !== buffer.length) throw new Error('Fixture write was incomplete');
      } finally { await handle.close(); }
      return { initial: 1, expected: 2 };
    },
    async run({ fs }) {
      const path = strategy === 'overwrite' ? 'checkpoint.json' : 'checkpoint.tmp';
      const handle = await fs.open(path, 'w', 0o600);
      try {
        const buffer = bytes(updated);
        if (strategy === 'correct') {
          let offset = 0;
          while (offset < buffer.length) {
            const result = await handle.write(buffer, { offset, length: buffer.length - offset, position: offset });
            if (result.bytesWritten <= 0) throw Object.assign(new Error('No write progress'), { code: 'EIO' });
            offset += result.bytesWritten;
          }
        } else {
          // A deliberately ignores partial-error atomicity; B deliberately ignores bytesWritten.
          await handle.write(buffer, { offset: 0, length: buffer.length, position: 0 });
        }
        await handle.sync();
      } finally { await handle.close(); }
      if (strategy !== 'overwrite') await fs.rename('checkpoint.tmp', 'checkpoint.json');
    },
    async recover({ fs }) {
      try {
        const value = JSON.parse(new TextDecoder().decode(await fs.readFile('checkpoint.json')));
        return { kind: 'readable', value };
      } catch (error) {
        if (error instanceof SyntaxError || error?.code === 'ENOENT') return { kind: 'corrupt' };
        throw error;
      }
    },
    checks: [{
      id: 'checkpoint-integrity',
      check({ observation }) {
        if (observation.kind !== 'readable') return false;
        const value = observation.value;
        return value?.revision === 1 && value?.value === 'previous' || value?.revision === 2 && value?.value === 'updated-value';
      },
    }],
    outcomePolicy: { allowReturn: true, allowedErrorCodes: ['ENOSPC', 'EIO', 'EACCES', 'EMFILE'] },
    faultProfiles,
  });
}
