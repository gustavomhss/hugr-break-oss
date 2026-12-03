import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = join(root, 'artifacts');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const writeJson = async (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n');
const receipt = {
  schemaVersion: '1.0.0', status: 'NOT_RUN', node: process.version,
  candidateSha: process.env.BREAK_CANDIDATE_SHA ?? process.env.GITHUB_SHA ?? null,
  checklist: {
    literalSources: false, cleanPackedInstall: false, cliStaticPlan: false,
    cliDiscovery: false, cliViolation: false, cliReplay: false,
    sdkViolationAndReplay: false, controlWithoutFault: false, controlEmptyCheck: false,
  },
  transcripts: [],
};
let consumer;
let originalScenario;
let sdkSource;
await mkdir(artifacts, { recursive: true });

function extract(source, name, language) {
  const start = `<!-- quickstart:${name}:start -->`;
  const end = `<!-- quickstart:${name}:end -->`;
  assert.equal(source.split(start).length, 2, `one ${name} start marker required`);
  assert.equal(source.split(end).length, 2, `one ${name} end marker required`);
  const section = source.slice(source.indexOf(start) + start.length, source.indexOf(end));
  const opening = '\n```' + language + '\n';
  const closing = '```\n';
  assert.ok(section.startsWith(opening) && section.endsWith(closing), `literal ${name} fence format`);
  return section.slice(opening.length, -closing.length);
}

async function command(label, executable, args, { expectedExit = 0, temporary = label } = {}) {
  const spool = join(consumer, 'sdk-campaigns', temporary);
  await mkdir(spool, { recursive: true });
  let result;
  try {
    const value = await exec(executable, args, {
      cwd: consumer, env: { ...process.env, TMPDIR: spool },
      maxBuffer: 16_777_216, timeout: 600_000,
    });
    result = { exitCode: 0, signal: null, killed: false, stdout: value.stdout, stderr: value.stderr };
  } catch (error) {
    result = { exitCode: typeof error.code === 'number' ? error.code : null,
      signal: error.signal ?? null, killed: error.killed === true,
      stdout: error.stdout ?? '', stderr: error.stderr ?? '',
      error: { code: error.code ?? null, message: String(error.message).slice(0, 4000) } };
  }
  receipt.transcripts.push({ label, executable, args, ...result });
  assert.equal(result.killed, false, `${label}: command timeout is not a valid negative control`);
  assert.equal(result.signal, null, `${label}: signal termination is not a valid negative control`);
  assert.equal(result.exitCode, expectedExit, `${label}: ${result.stderr}\n${result.stdout}`);
  return result;
}

async function caseReport(result) {
  assert.equal(result.cases.length, 1);
  return json(join(dirname(result.artifactManifest), 'cases', result.cases[0].id, 'report.json'));
}

async function requireViolation(result, replay = false) {
  assert.equal(result.recommendedExitCode, 1, JSON.stringify(result));
  assert.deepEqual(result.campaign, { status: 'COMPLETED', verdict: 'FAIL', requiredCases: 1, completedCases: 1 });
  const report = await caseReport(result);
  assert.equal(report.validity, 'VALID');
  assert.equal(report.caseStatus, 'VIOLATED');
  assert.deepEqual(report.appOutcome, { kind: 'returned', code: null, allowed: true });
  assert.equal(report.injection.profileId, 'short-write');
  assert.equal(report.injection.kind, 'short-write');
  assert.equal(report.injection.state, 'CONFIRMED');
  assert.equal(report.injection.confirmedCount, 1);
  assert.deepEqual(report.checks.map(({ id, status }) => ({ id, status })), [{ id: 'checkpoint-integrity', status: 'FAILED' }]);
  assert.deepEqual(report.lifecycle, { status: 'CLEAN', workersTerminated: true, activeOperations: 0, openHandles: 0 });
  assert.equal(report.evidence.complete, true);
  assert.match(report.recoveredStateDigest, /^[a-f0-9]{64}$/);
  if (replay) assert.equal(report.replayComparison, 'MATCH');
  return report;
}

async function parseScenario(source, label) {
  // Parse the actual mutated TypeScript and the stripped module without running
  // either. A SyntaxError is a failed control setup, never a successful negative.
  const syntax = stripTypeScriptTypes(source, { mode: 'strip' });
  const path = join(consumer, `${label}.syntax.mjs`);
  await writeFile(path, syntax);
  await command(`${label}-syntax`, process.execPath, ['--check', path]);
}

try {
  const guide = await readFile(join(root, 'docs/user-guide.md'), 'utf8');
  const readme = await readFile(join(root, 'README.md'), 'utf8');
  originalScenario = extract(guide, 'scenario', 'typescript');
  sdkSource = extract(guide, 'sdk', 'javascript');
  assert.equal(extract(readme, 'scenario', 'typescript'), originalScenario, 'README and guide scenarios must agree');
  const shells = [...guide.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1]);
  const selected = needle => {
    const matches = shells.filter(block => block.includes(needle));
    assert.equal(matches.length, 1, `one literal CLI block required: ${needle}`);
    return matches[0];
  };
  const cliBlock = selected('--campaign-dir ./evidence/static-plan');
  const replayBlock = selected('--campaign-dir ./evidence/replay');
  receipt.sources = {
    guideSha256: hash(guide), readmeSha256: hash(readme), scriptSha256: hash(await readFile(fileURLToPath(import.meta.url))),
    scenarioSha256: hash(originalScenario), sdkSha256: hash(sdkSource),
    cliBlockSha256: hash(cliBlock), replayBlockSha256: hash(replayBlock),
  };
  receipt.checklist.literalSources = true;

  const packed = await json(join(artifacts, 'packed-consumer.json'));
  assert.equal(packed.status, 'PASS');
  if (receipt.candidateSha !== null) assert.equal(packed.candidateSha, receipt.candidateSha);
  assert.equal(basename(packed.tarball), packed.tarball);
  const tarball = join(artifacts, packed.tarball);
  const packageBytes = await readFile(tarball);
  assert.equal(hash(packageBytes), packed.sha256);
  receipt.tarball = { filename: packed.tarball, sha256: packed.sha256 };
  consumer = await mkdtemp(join(tmpdir(), 'break-literal-guide-consumer-'));
  receipt.consumerDirectory = consumer;
  await writeJson(join(consumer, 'package.json'), { name: 'break-literal-guide-consumer', private: true, type: 'module' });
  await command('install-exact-tarball', 'npm', ['install', '--ignore-scripts', '--save-exact', '--no-audit', '--no-fund', tarball]);
  await writeFile(join(consumer, 'break.config.ts'), originalScenario);
  await writeFile(join(consumer, 'guide-sdk.mjs'), sdkSource);
  receipt.consumerLockfileSha256 = hash(await readFile(join(consumer, 'package-lock.json')));
  receipt.checklist.cleanPackedInstall = true;
  await parseScenario(originalScenario, 'original');
  await command('sdk-source-syntax', process.execPath, ['--check', 'guide-sdk.mjs']);

  await command('literal-cli-plan-discover-run', 'bash', ['-e', '-c', cliBlock], { expectedExit: 1 });
  const planned = await json(join(consumer, 'evidence/static-plan.json'));
  assert.equal(planned.recommendedExitCode, 0);
  assert.equal(planned.plan.kind, 'STATIC');
  assert.deepEqual(planned.plan.checks, ['checkpoint-integrity']);
  assert.equal(planned.plan.profiles.length, 1);
  receipt.checklist.cliStaticPlan = true;
  const discovered = await json(join(consumer, 'evidence/discovery.json'));
  assert.equal(discovered.recommendedExitCode, 0);
  assert.equal(discovered.plan.kind, 'DISCOVERED');
  assert.equal(discovered.plan.requiredCases, 1);
  for (const id of ['baseline-1', 'baseline-2']) {
    const directory = join(consumer, 'evidence/discovery/cases', id);
    assert.equal((await json(join(directory, 'evidence.json'))).complete, true);
    const phases = await json(join(directory, 'phases.json'));
    assert.deepEqual(phases.map(phase => phase.phase), ['setup', 'run', 'recover', 'check']);
    assert.ok(phases.every(phase => phase.ok && phase.exit.confirmed && phase.exit.natural && phase.exit.code === 0));
  }
  receipt.checklist.cliDiscovery = true;
  const cliRun = await json(join(consumer, 'evidence/run.json'));
  const original = await requireViolation(cliRun);
  receipt.checklist.cliViolation = true;
  await command('literal-cli-replay', 'bash', ['-e', '-c', replayBlock], { expectedExit: 1 });
  const cliReplay = await json(join(consumer, 'evidence/replay.json'));
  const reproduced = await requireViolation(cliReplay, true);
  assert.equal(reproduced.caseId, original.caseId);
  receipt.checklist.cliReplay = true;

  const sdkProcess = await command('literal-sdk-gate', process.execPath, ['guide-sdk.mjs']);
  const sdk = JSON.parse(sdkProcess.stdout);
  assert.deepEqual(sdk.plan.plan, planned.plan);
  await requireViolation(sdk.run);
  await requireViolation(sdk.replay, true);
  receipt.checklist.sdkViolationAndReplay = true;
  receipt.original = { cli: { plan: planned, discovery: discovered, run: cliRun, replay: cliReplay }, sdk };

  const faultPattern = /  faultProfiles: \[\{\n[\s\S]*?\n  \}\],/g;
  const checkPattern = /    check\(\{ observation \}\) \{\n[\s\S]*?\n    \},/g;
  assert.equal([...originalScenario.matchAll(faultPattern)].length, 1);
  assert.equal([...originalScenario.matchAll(checkPattern)].length, 1);
  const variants = [
    { id: 'without-fault', source: originalScenario.replace(faultPattern, '  faultProfiles: [],'), exit: 2 },
    { id: 'empty-check', source: originalScenario.replace(checkPattern, '    check() {},'), exit: 0 },
  ];
  receipt.controls = [];
  for (const variant of variants) {
    try {
      await parseScenario(variant.source, variant.id);
      await writeFile(join(consumer, 'break.config.ts'), variant.source);
      assert.equal(hash(await readFile(join(consumer, 'guide-sdk.mjs'))), receipt.sources.sdkSha256);
      const actual = await command(`${variant.id}-public-cli`, './node_modules/.bin/hugr-break', [
        'run', '--config', './break.config.ts', '--campaign-dir', `./evidence/${variant.id}`, '--json',
      ], { expectedExit: variant.exit });
      const result = JSON.parse(actual.stdout);
      if (variant.id === 'without-fault') {
        assert.equal(result.recommendedExitCode, 2);
        assert.ok(result.reasonCodes.includes('CONFIG_INVALID'));
        assert.equal(result.cases.length, 0);
      } else {
        assert.equal(result.recommendedExitCode, 0);
        assert.deepEqual(result.campaign, { status: 'COMPLETED', verdict: 'PASS', requiredCases: 1, completedCases: 1 });
        const report = await caseReport(result);
        assert.equal(report.validity, 'VALID');
        assert.equal(report.caseStatus, 'RESISTED');
        assert.equal(report.injection.confirmedCount, 1);
        assert.deepEqual(report.checks.map(({ id, status }) => ({ id, status })), [{ id: 'checkpoint-integrity', status: 'PASSED' }]);
      }
      const declined = await command(`${variant.id}-unchanged-sdk-gate`, process.execPath, ['guide-sdk.mjs'], { expectedExit: 1 });
      assert.match(declined.stderr, /AssertionError/);
      assert.doesNotMatch(declined.stderr, /SyntaxError|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION/);
      assert.equal(hash(await readFile(join(consumer, 'guide-sdk.mjs'))), receipt.sources.sdkSha256);
      receipt.controls.push({ id: variant.id, sourceSha256: hash(variant.source), syntaxValid: true,
        publicResult: result, externalGateRejectedByAssertion: true, sdkGateUnchanged: true });
      receipt.checklist[variant.id === 'without-fault' ? 'controlWithoutFault' : 'controlEmptyCheck'] = true;
    } finally {
      await writeFile(join(consumer, 'break.config.ts'), originalScenario);
    }
  }
  assert.ok(Object.values(receipt.checklist).every(value => value === true));
  assert.equal(hash(await readFile(join(consumer, 'break.config.ts'))), receipt.sources.scenarioSha256);
  receipt.status = 'PASS';
} catch (error) {
  receipt.status = 'FAIL';
  receipt.error = { name: error?.name ?? 'Error', message: String(error?.message ?? error).slice(0, 8000) };
  process.exitCode = 1;
} finally {
  if (consumer) {
    try {
      if (originalScenario !== undefined) await writeFile(join(consumer, 'break.config.ts'), originalScenario);
      const destination = await mkdtemp(join(artifacts, 'quickstart-evidence-'));
      const available = new Set(await readdir(consumer));
      for (const name of ['package.json', 'package-lock.json', 'break.config.ts', 'guide-sdk.mjs', 'evidence', 'sdk-campaigns']) {
        if (available.has(name)) await cp(join(consumer, name), join(destination, name), { recursive: true });
      }
      await cp(join(root, 'docs/user-guide.md'), join(destination, 'user-guide.md'));
      await cp(join(root, 'README.md'), join(destination, 'README.md'));
      await writeJson(join(destination, 'transcripts.json'), receipt.transcripts);
      receipt.evidenceDirectory = relative(root, destination).split('\\').join('/');
    } catch (error) {
      receipt.status = 'FAIL';
      receipt.evidenceCopyError = String(error?.message ?? error).slice(0, 4000);
      process.exitCode = 1;
    }
  }
  await writeJson(join(artifacts, 'quickstart.json'), receipt);
}
process.stdout.write(`Literal quickstart ${receipt.status}; artifacts/quickstart.json\n`);
