# Break user guide

Break evaluates recovery and integrity after a fault at an explicitly instrumented filesystem operation. This guide uses the public release candidate.

## 1. Install a candidate in a clean consumer

The supported candidate matrix is Linux x64, exact Node patches **24.22.3** and **26.14.0**, and the Linux ext-family filesystem identifier **`0xef53`**. Preflight rejects other versions/backends. Kernel release, Node version, adapter/engine identity and filesystem type are recorded; strict replay also compares the exact recorded environment. The [runtime contract](runtime.md) explains the scope.

Install the exact release candidate in a fresh consumer project:

```sh
mkdir break-demo
cd break-demo
npm init -y
npm pkg set type=module
npm install --ignore-scripts --save-exact hugr_break@0.1.0-rc.1
```

The generated `package-lock.json` is part of the declared input identity. The installed CLI is `./node_modules/.bin/hugr-break`. TypeScript scenario loading uses the pinned loader included with Break; the scenario module stays outside the SDK host process.

## 2. Create the scenario

Save the following unchanged as `break.config.ts`. This is a deliberately defective checkpoint writer: it writes a temporary file once and renames it without checking how many bytes were written. Its no-fault baselines should succeed. The short-write case should expose corrupted checkpoint content.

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

The `fs` parameter is the seam: pass it to the persistence code that performs the relevant operations. Calling `node:fs` directly bypasses this observation boundary. There is no global monkeypatch of the application's filesystem API.

`setup` runs on a new private root and returns JSON seed data. `run` returns no value; a nonvoid return is a contract error, so RUN cannot smuggle memory into recovery. `recover` runs in a fresh process on the same changed root and returns a bounded JSON observation. Each named check runs in another fresh process with that observation, the initial seed data, the structured run outcome and a read-only observer.

In this example, the application returns normally despite committing only seven bytes. The oracle demands the full updated checkpoint, so the case is expected to be `VALID / VIOLATED`. The implementation's defect is independent of whether the test process throws an exception.

## 3. Plan, discover and run with the CLI

```sh
mkdir -p evidence
./node_modules/.bin/hugr-break plan --config ./break.config.ts --campaign-dir ./evidence/static-plan --json > evidence/static-plan.json
./node_modules/.bin/hugr-break plan --config ./break.config.ts --discover --campaign-dir ./evidence/discovery --json > evidence/discovery.json
./node_modules/.bin/hugr-break run --config ./break.config.ts --plan ./evidence/discovery/plan.json --campaign-dir ./evidence/run --json > evidence/run.json
```

`plan` imports the descriptor in a supervised worker and invokes no workload hook. Exit 0 means a valid static plan. `--discover` executes two complete baselines, verifies stable initial state and operation trace, and expands the required fault cases. `run --plan` repeats discovery and checks the saved identity; it does not trust an old plan blindly.

The third command intentionally exits **1** for this example. An automation script should assert the expected violation instead of interpreting any nonzero result as evidence of a recovered application bug. The SDK gate below performs that assertion.

A supplied campaign directory must not already exist. Choose a new directory for another invocation. Captured result JSON is outside the campaign directory, and the declared source glob excludes `evidence/`, so writing results does not alter the declared implementation inputs.

### Read all result dimensions

| Dimension | Meaning |
| --- | --- |
| `caseStatus: RESISTED` | A valid exercised fault completed with an allowed application outcome and all checks passing |
| `caseStatus: VIOLATED` | A valid exercised fault completed, but an outcome or named check failed |
| `caseStatus: NOT_EXERCISED` | Lifecycle completed without reaching the planned fault; the case is invalid |
| `caseStatus: INCONCLUSIVE` | Lifecycle, matching, budgets or evidence prevented a valid determination |
| `validity` | Whether the experiment supports its case verdict: `VALID`, `INVALID` or `INCONCLUSIVE` |
| Campaign status | `COMPLETED`, `INCOMPLETE`, `CANCELLED` or `INVALID` |
| Campaign verdict | `PASS`, `FAIL` or `INCONCLUSIVE` |

A campaign passes only when its nonempty required set is complete and every case resisted. A verified application violation alongside a later infrastructure failure remains visible, while the overall campaign is incomplete.

| Exit code | Meaning |
| --- | --- |
| `0` | Completed resilient run/replay; for `plan`, successful planning only |
| `1` | Completed run/replay with at least one verified violation |
| `2` | Invalid configuration or unsupported/incompatible preflight |
| `3` | Incomplete execution, matching failure, timeout, budget or noncomparable result |
| `4` | Internal, IPC, recorder, corrupt-evidence or cleanup failure |
| `130` | Cancellation |

The CLI prints one final JSON object to stdout with `--json`; failure diagnostics may also appear on stderr. The SDK returns the same `recommendedExitCode` and never calls process.exit or installs host signal handlers.

## SDK and an external example gate

Save this complete block as `guide-sdk.mjs`, then run `node guide-sdk.mjs`. It uses only public exports and serialized artifacts. Its own process succeeds only when the intended fault-induced violation and strict replay are proven. Turning the oracle into an empty function would make a check return undefined (a passing assertion style), but this external gate would reject that result because it requires the named check to fail.

<!-- quickstart:sdk:start -->
```javascript
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { plan, run, replay } from 'hugr_break';

const scenario = { modulePath: resolve('break.config.ts') };
const planned = await plan({ scenario });
assert.equal(planned.recommendedExitCode, 0, JSON.stringify(planned));
assert.equal(planned.plan.kind, 'STATIC');

async function requireRealViolation(result) {
  assert.equal(result.recommendedExitCode, 1, JSON.stringify(result));
  assert.equal(result.commandStatus, 'FAILED');
  assert.deepEqual(result.campaign, {
    status: 'COMPLETED', verdict: 'FAIL', requiredCases: 1, completedCases: 1,
  });
  assert.equal(result.cases.length, 1);
  const selected = result.cases[0];
  assert.equal(selected.caseStatus, 'VIOLATED');
  assert.equal(selected.validity, 'VALID');
  const report = JSON.parse(await readFile(
    join(dirname(result.artifactManifest), 'cases', selected.id, 'report.json'), 'utf8',
  ));
  assert.equal(report.caseStatus, 'VIOLATED');
  assert.equal(report.validity, 'VALID');
  assert.equal(report.injection.profileId, 'short-write');
  assert.equal(report.injection.kind, 'short-write');
  assert.equal(report.injection.state, 'CONFIRMED');
  assert.equal(report.injection.confirmedCount, 1);
  assert.deepEqual(report.appOutcome, { kind: 'returned', code: null, allowed: true });
  assert.deepEqual(report.checks.map(({ id, status }) => ({ id, status })), [
    { id: 'checkpoint-integrity', status: 'FAILED' },
  ]);
  assert.deepEqual(report.lifecycle, {
    status: 'CLEAN', workersTerminated: true, activeOperations: 0, openHandles: 0,
  });
  assert.equal(report.evidence.complete, true);
  assert.match(report.recoveredStateDigest, /^[a-f0-9]{64}$/);
  return report;
}

const result = await run({ scenario });
const original = await requireRealViolation(result);
const reproduced = await replay({
  scenario, caseId: original.caseId, artifactDir: dirname(result.artifactManifest),
});
const replayed = await requireRealViolation(reproduced);
assert.equal(replayed.replayComparison, 'MATCH');
console.log(JSON.stringify({ plan: planned, run: result, replay: reproduced }));
```
<!-- quickstart:sdk:end -->

The guide gate also fails if the fault is removed, unmatched, unconfirmed, or replaced by a lifecycle/infrastructure failure. A vacuous oracle is not meaningful evidence merely because a library correctly executes it. In CI, `scripts/quickstart.mjs` follows the packed-consumer gate, reuses its exact tarball and extracts these marked blocks literally into a new consumer. It runs the CLI blocks, the SDK gate and independent no-fault/empty-check controls, recording `artifacts/quickstart.json` and preserved transcripts/artifacts. It parses each control before execution so a syntax error cannot count as a successful negative test. A prepared script is not proof that the CI step ran.

## 4. Strict replay and regression retesting

### Replay the same experiment

The CLI can replay the case captured above:

```sh
CASE_ID=$(node -p "JSON.parse(require('node:fs').readFileSync('evidence/run.json', 'utf8')).cases[0].id")
./node_modules/.bin/hugr-break replay "$CASE_ID" --from ./evidence/run --config ./break.config.ts --campaign-dir ./evidence/replay --json > evidence/replay.json
```

The reproduced defect still exits 1. `replayComparison: MATCH` means the selected case reproduced its recorded outcome/check/state evidence; it does not turn a violation into success. Replay requires an original valid case, intact artifacts, matching declared inputs, oracle/fixture/target identity and environment. It reconstructs the initial fixture, re-applies the fault and runs recovery again. It does not restore the old recovered files and call that a reproduction.

### Retest changed implementation code

Regression mode is a new run linked to a prior valid violation:

```javascript
const result = await run({
  scenario: { modulePath: '/absolute/path/to/fixed-scenario.ts' },
  regressionOf: { caseId: 'case-id-from-the-original-result', artifactDir: '/absolute/path/to/original-campaign' },
});
```

The equivalent CLI is:

```sh
./node_modules/.bin/hugr-break run --config ./fixed-scenario.ts --regression-of "$CASE_ID" --from ./evidence/run --campaign-dir ./evidence/fixed --json
```

A comparable retest keeps the initial fixture, oracle/check contract and corresponding target/physical fault stable. A removed target, changed oracle or changed fixture cannot close the old case. The code may change, but a new fault must actually be injected and checked.

The single-file quickstart declares that whole file as its oracle for simplicity. Editing its implementation also changes that oracle identity. For long-lived regression tests, put checks in a separate declared `oracleFiles` module and implementation code in separately included files before capturing the original case. Do not delete oracle files from the identity to force comparability.

### Source archive reference examples

The source archive includes three explicit reference scenarios, sharing `examples/checkpoint-support.mjs`:

| Module | Behavior | Intended fault result |
| --- | --- | --- |
| `examples/reference-a.mjs` | Overwrites the final checkpoint directly | Partial error exposes a valid integrity violation |
| `examples/reference-b.mjs` | Uses a temporary file but ignores short writes | Short write exposes a valid integrity violation |
| `examples/reference-c.mjs` | Loops over written bytes, syncs, closes and renames | Six supported fault cases resist within the model |

After the source build in the supported Linux CI job, the CLI can run them with `node dist/cli.js run --config examples/reference-a.mjs --json` and the corresponding B/C paths. A and B are negative controls; their intended exit is 1. C's intended exit is 0. The packed-consumer gate adapts the shared example's import to the installed public package. These source-archive examples are separate from the npm tarball; the complete consumer scenario above is included in the package documentation.

## 5. Declare identity and supported operations

`inputs.projectRoot` resolves relative to the scenario module's directory. Paths in `include`, `exclude`, `oracleFiles` and `lockfiles` are relative to that root. Supported glob syntax is deterministic POSIX `*`, `?`, and a whole-segment `**`. Paths cannot escape the root, use backslashes or dot segments, or traverse symlinks/hardlinked regular files. Hidden files are not silently ignored.

The module itself, at least one oracle file and at least one lockfile are mandatory identity inputs. An exclusion that hides a mandatory path is invalid. Name additional relevant source/data files and environment keys explicitly; Break does not discover hidden dependencies. Environment records retain declared names, presence and digests, not raw values. Absent and empty values differ.

| Port surface | Supported form |
| --- | --- |
| `open(path, flags, mode?)` | Relative path; `r`, `r+`, `w`, `wx`; optional integer mode |
| Handle `write` | Uint8Array/Buffer plus explicit `offset`, `length`, `position`; position may be null for the native cursor |
| Handle `sync`, `close` | Awaited operations on this phase's opaque handle |
| `readFile(path)` | Returns bytes |
| `rename(source, destination)`, `unlink(path)` | Relative scoped paths |
| Setup `mkdir(path, options?)` | Setup-only directory creation |
| Check observer | `readFile` only |

Instrumented operations must be serial and all handles must close before the hook settles. Overlap, leaked handles or late calls invalidate the experiment. A caught rejection cannot clear the sticky violation. Read streams, append, callbacks, other backends and application-owned subprocesses are outside v0.

### Fault matrix

| Kind / operation | Allowed effect |
| --- | --- |
| Before-error `open` | EACCES, EMFILE; ENOSPC only for `w`/`wx` |
| Before-error `write` | ENOSPC, EIO |
| Before-error `sync` | EIO |
| Before-error `rename` / `unlink` | EACCES, EIO |
| `short-write` | One real native prefix write; returns its confirmed short byte count |
| `partial-write-error` | One real native prefix write, then ENOSPC |

For a request of N bytes, prefix length must satisfy 1 ≤ n < N; the default is floor(N/2). Requests shorter than two bytes are ineligible. `readFile` and `close` have no fault profiles. Only RUN in a selected trial is armed; setup, baselines, recovery and checks are pass-through. A consumer's own retries proceed without another injected fault after the single token has been consumed.

## 6. Budgets, cancellation and artifacts

| Limit | Default |
| --- | ---: |
| Import / phase / campaign | 5,000 / 30,000 / 300,000 ms |
| Required cases / distinct target points | 128 / 128 |
| Initial fixture bytes / entries | 32 MiB / 4,096 |
| Active workspace bytes | 64 MiB |
| Events / journal bytes per trial | 50,000 / 16 MiB |
| Worker output / IPC message | 1 MiB / 1 MiB |
| Campaign artifact bytes | 256 MiB, including a 64 KiB diagnostic reserve |

Set positive safe-integer overrides through `scenario.limits` or SDK `options.limits`. Caller overrides take precedence. The first import has the caller/default limits before the descriptor can be read. There are no CLI limit flags in v0; set them in the scenario for CLI use. Limits do not silently shrink the required case set.

Pass an AbortSignal to the SDK:

```javascript
const controller = new AbortController();
const resultPromise = run({ scenario, signal: controller.signal });
// The owning application calls controller.abort() when cancellation is needed.
const result = await resultPromise;
```

A pre-aborted signal prevents import. Cancellation stops new phases, preserves existing evidence and uses a bounded stop sequence for the owned worker. The CLI maps SIGINT/SIGTERM to that signal. Publication uses a staged manifest and a single commit: cancellation before commit prevents a success receipt; a cancellation arriving after commit belongs to an already completed operation. See the [runtime contract](runtime.md).

### Capture and retention

Use SDK `capture: { output: true, rawErrors: true, snapshots: true }` or the matching independent CLI switches `--capture-output`, `--capture-errors` and `--capture-snapshots`. These captures can contain file contents, paths, stack traces or application output. They are not anonymized. Output is drained and counted even when it is discarded.

The campaign manifest references plan, environment/input identities, journals, phase receipts, fixture/recovered manifests, case evidence and reports. Case reports retain `caseStatus`, `validity`, reasons, structured application outcome, confirmed injection, named checks, lifecycle, scope and state digests. The shipped JSON Schema describes CaseReport. Default observations are recorded as digests rather than persisted raw JSON.

Clean resistant workspaces may be removed after evidence is sealed. Violated or inconclusive workspaces are retained. Cleanup requires owned roots and confirmed worker termination; no garbage collection of older campaigns is automatic. If storage/recording fails, inspect the structured result and any diagnostic receipt; an unavailable durable receipt is not invented.

There is no partial-campaign resume operation in v0. Start a new run, or replay an original valid case from its intact campaign artifacts. Retained state helps investigation; it does not authorize recovering an unconfirmed or still-running worker's workspace. Source development uses the archive checks below.

## Source archive checks

The source archive supplies the TypeScript engine, core tests, fixtures, examples and verification scripts. Extract it into a fresh directory outside the original checkout. Execute source qualification only in Linux x64 GitHub Actions, using both exact Node versions **24.22.3** and **26.14.0** and an ext-family filesystem **`0xef53`**. The CI runner must provide **`strace`** for the packed consumer's required network observer and negative control. Dependency installation needs access to the public npm registry.

Run these commands from the extracted source root in each matrix job:

```sh
npm ci --ignore-scripts
npm run test:ci
npm run test:consumer
npm run test:quickstart
```

The first gate builds, typechecks and runs the exported core tests. The consumer gate packs that build, installs it into an unrelated directory, checks public declarations and SDK/CLI parity, and exercises replay, cancellation and network-observation controls. The quickstart gate consumes the same recorded tarball and executes this guide's literal scenario, CLI and SDK blocks with the removed-fault and empty-check controls. Preserve the entire `artifacts/` directory, including hidden files, together with the source/export identity and package digest. For the published package, follow the npm install in section 1.

## Qualification and distribution boundary

This document describes intended behavior and acceptance checks. Only actual Linux CI results tied to the exact source/export inventory, tarball digest and runtime environment establish qualification of a distribution candidate. A successful install or a prepared verification script alone does not establish that result.

Changing source, documentation, package metadata or a dependency lock creates a new candidate. Record its actual package digest and relevant CI results; an earlier artifact's acceptance cannot be transferred by retaining the same version string. Keep the complete evidence, including hidden snapshots, with the reviewed distribution.

See the [MIT license](../LICENSE) and the [runtime contract](runtime.md).
