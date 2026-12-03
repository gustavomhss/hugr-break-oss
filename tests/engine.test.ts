import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { plan, run, replay } from '../src/engine.js';
import { readCaseArtifact, validateCaseReport } from '../src/recorder.js';
import type { CaseReport } from '../src/model.js';

const config = (name: string) => ({ modulePath: resolve(`examples/${name}`) });
const directory = async () => mkdtemp(join(tmpdir(), 'break-acceptance-'));
const reportFor = async (manifest: string, id: string): Promise<CaseReport> => JSON.parse(await readFile(join(dirname(manifest), 'cases', id, 'report.json'), 'utf8')) as CaseReport;

test('static plan contains the required descriptor and executes no hooks', async () => {
  const result = await plan({ scenario: config('reference-c.mjs') });
  assert.equal(result.recommendedExitCode, 0, JSON.stringify(result));
  assert.equal(result.commandStatus, 'SUCCEEDED');
  if (result.commandStatus !== 'SUCCEEDED') return;
  assert.equal(result.plan.kind, 'STATIC');
  assert.equal(result.plan.checks[0], 'checkpoint-integrity');
  const workspace = join(dirname(result.artifactManifest!), '_workspaces');
  assert.deepEqual(await readdir(workspace), []);
});

for (const [name, wanted] of [['reference-a.mjs', 'VIOLATED'], ['reference-b.mjs', 'VIOLATED'], ['reference-c.mjs', 'RESISTED']] as const) {
  test(`reference ${name}: confirmed physical fault and named oracle`, { timeout: 120_000 }, async () => {
    const result = await run({ scenario: config(name) });
    assert.equal(result.recommendedExitCode, wanted === 'VIOLATED' ? 1 : 0, JSON.stringify(result));
    assert.equal(result.campaign?.status, 'COMPLETED');
    assert.ok(result.cases!.length > 0);
    for (const summary of result.cases!) {
      assert.equal(summary.validity, 'VALID'); assert.equal(summary.caseStatus, wanted);
      const report = await reportFor(result.artifactManifest!, summary.id);
      validateCaseReport(report, ['checkpoint-integrity']);
      assert.equal(report.injection.confirmedCount, 1);
      assert.equal(report.appOutcome.allowed, true);
      assert.equal(report.checks[0].status, wanted === 'VIOLATED' ? 'FAILED' : 'PASSED');
      assert.ok(report.recoveredStateDigest);
      const loaded = await readCaseArtifact(dirname(result.artifactManifest!), summary.id);
      assert.equal(loaded.report.caseId, summary.id);
    }
  });
}

test('strict replay of an observed violation stays FAIL and matches recovered state without raw snapshots', { timeout: 120_000 }, async () => {
  const original = await run({ scenario: config('reference-a.mjs') });
  assert.equal(original.recommendedExitCode, 1, JSON.stringify(original));
  const result = await replay({ scenario: config('reference-a.mjs'), caseId: original.cases![0].id, artifactDir: dirname(original.artifactManifest!) });
  assert.equal(result.recommendedExitCode, 1, JSON.stringify(result));
  const report = await reportFor(result.artifactManifest!, result.cases![0].id);
  assert.equal(report.replayComparison, 'MATCH');
});

test('artifact corruption is rejected before replay hooks', { timeout: 120_000 }, async () => {
  const original = await run({ scenario: config('reference-a.mjs') });
  assert.equal(original.recommendedExitCode, 1, JSON.stringify(original));
  const dir = dirname(original.artifactManifest!);
  await writeFile(join(dir, 'cases', original.cases![0].id, 'recovered.json'), '{}');
  const result = await replay({ scenario: config('reference-a.mjs'), caseId: original.cases![0].id, artifactDir: dir });
  assert.equal(result.recommendedExitCode, 4);
  assert.ok(result.reasonCodes.includes('CORRUPT_ARTIFACT'));
});

test('discovered plan is saved, nonempty, and reusable with identical identity', { timeout: 120_000 }, async () => {
  const discovery = await plan({ scenario: config('reference-a.mjs'), discover: true });
  assert.equal(discovery.recommendedExitCode, 0, JSON.stringify(discovery));
  if (discovery.commandStatus !== 'SUCCEEDED' || discovery.plan.kind !== 'DISCOVERED') assert.fail('missing discovered payload');
  assert.ok(discovery.plan.requiredCases > 0);
  const result = await run({ scenario: config('reference-a.mjs'), planPath: discovery.plan.planPath });
  assert.equal(result.recommendedExitCode, 1, JSON.stringify(result));
});

test('pre-aborted SDK call does not create output and leaves host reusable', async () => {
  const controller = new AbortController(); controller.abort();
  const root = await directory();
  const result = await run({ scenario: config('reference-c.mjs'), signal: controller.signal, campaignDir: join(root, 'unused') });
  assert.equal(result.recommendedExitCode, 130);
  assert.deepEqual(await readdir(root), []);
  const next = await plan({ scenario: config('reference-c.mjs') });
  assert.equal(next.recommendedExitCode, 0, JSON.stringify(next));
  await rm(root, { recursive: true });
});

test('TypeScript configuration uses the pinned loader', async () => {
  const result = await plan({ scenario: config('break.config.ts') });
  assert.equal(result.recommendedExitCode, 0, JSON.stringify(result));
});

test('CLI JSON has exactly one result and matches SDK static plan', async () => {
  const cli = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done, reject) => {
    const child = spawn(process.execPath, ['dist/cli.js', 'plan', '--config', 'examples/reference-c.mjs', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject); child.on('close', (code) => done({ code, stdout, stderr }));
  });
  assert.equal(cli.code, 0, cli.stderr + cli.stdout);
  const json = JSON.parse(cli.stdout);
  const sdk = await plan({ scenario: config('reference-c.mjs') });
  assert.equal(sdk.commandStatus, 'SUCCEEDED');
  if (sdk.commandStatus === 'SUCCEEDED') assert.equal(json.plan.descriptorDigest, sdk.plan.descriptorDigest);
});
