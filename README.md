# HuGR Break

Break is a TypeScript library and CLI that tests how file-writing code recovers after real I/O faults. In the example below, the application returns normally after committing a seven-byte partial write. Break starts recovery in a fresh process and reports the failed checkpoint-integrity check.

## Try the release candidate

Use **Linux x64**, **Node.js 24.22.3 or 26.14.0**, and an **ext-family filesystem (0xef53)**. The evidence directory must be on that filesystem. In a container, put the project on an ext-backed volume, since the default container filesystem is often OverlayFS.

```sh
mkdir break-demo && cd break-demo
npm init -y
npm install --save-dev --save-exact hugr_break@0.1.0-rc.1
curl -fsSLo break.config.mjs https://raw.githubusercontent.com/gustavomhss/hugr-break-oss/main/examples/short-write.mjs
./node_modules/.bin/hugr-break run --config ./break.config.mjs --campaign-dir ./evidence
```

Expect **exit 1**, `COMPLETED / FAIL`, and a `VIOLATED (VALID)` case. The example deliberately ignores `bytesWritten`; the engine confirms the partial write and records the failed `checkpoint-integrity` check under `evidence/cases/`. Use a fresh evidence directory for each run.

The CLI provides `plan`, `run`, and `replay`. The SDK also exports `defineScenario`. Break observes serial operations through an explicit filesystem port. See the [user guide](docs/user-guide.md) for replay and the [runtime contract](docs/runtime.md) for coverage and limits.

<details>
<summary>TypeScript version of the checkpoint scenario</summary>

Save this version as `break.config.ts`.

<!-- quickstart:scenario:start -->
```typescript
import { defineScenario, type FsPort } from 'hugr_break';

const initial = JSON.stringify({ revision: 1, value: 'before' });
const updated = JSON.stringify({ revision: 2, value: 'after' });
const encode = (value: string) => new TextEncoder().encode(value);

async function writeAll(fs: FsPort, path: string, value: string) {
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
    include: ['break.config.ts', 'package.json'],
    oracleFiles: ['break.config.ts'],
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
```
<!-- quickstart:scenario:end -->

</details>

## Development

Run the [GitHub Actions checks](https://github.com/gustavomhss/hugr-break-oss/actions) on the supported Linux and Node matrix. The packed consumer test uses `strace`.

```sh
npm ci --ignore-scripts
npm run test:ci
npm run test:consumer
npm run test:quickstart
```

[MIT license](LICENSE) · [npm package](https://www.npmjs.com/package/hugr_break/v/0.1.0-rc.1)
