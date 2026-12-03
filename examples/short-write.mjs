import { defineScenario } from 'hugr_break';

const initial = JSON.stringify({ revision: 1, value: 'before' });
const updated = JSON.stringify({ revision: 2, value: 'after' });
const encode = (value) => new TextEncoder().encode(value);

async function writeAll(fs, path, value) {
  const file = await fs.open(path, 'w', 0o600);
  const bytes = encode(value);
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const result = await file.write(bytes, {
        offset, length: bytes.length - offset, position: offset,
      });
      if (result.bytesWritten <= 0) throw new Error('No write progress');
      offset += result.bytesWritten;
    }
  } finally {
    await file.close();
  }
}

export default defineScenario({
  id: 'guide-short-write',
  version: '1',
  inputs: {
    projectRoot: '.',
    include: ['break.config.mjs', 'package.json'],
    oracleFiles: ['break.config.mjs'],
    lockfiles: ['package-lock.json'],
  },
  eligibility: {
    serialInstrumentedIo: true,
    noExternalWriters: true,
    noScenarioSubprocesses: true,
    scopedIoAcknowledged: true,
  },
  async setup({ fs }) {
    await writeAll(fs, 'checkpoint.json', initial);
    return null;
  },
  async run({ fs }) {
    const file = await fs.open('checkpoint.tmp', 'w', 0o600);
    const bytes = encode(updated);
    try {
      // Deliberate defect: one write can return fewer bytes than requested.
      // This code ignores bytesWritten and commits the incomplete file.
      await file.write(bytes, { offset: 0, length: bytes.length, position: 0 });
    } finally {
      await file.close();
    }
    await fs.rename('checkpoint.tmp', 'checkpoint.json');
  },
  async recover({ fs }) {
    return { text: new TextDecoder().decode(await fs.readFile('checkpoint.json')) };
  },
  checks: [{
    id: 'checkpoint-integrity',
    check({ observation }) {
      return observation !== null && typeof observation === 'object'
        && !Array.isArray(observation) && observation.text === updated;
    },
  }],
  outcomePolicy: { allowReturn: true, allowedErrorCodes: [] },
  faultProfiles: [{
    id: 'short-write', kind: 'short-write', operation: 'write',
    prefixBytes: 7, target: { path: 'checkpoint.tmp' },
  }],
});
