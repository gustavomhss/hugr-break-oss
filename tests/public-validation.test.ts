import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test, type TestContext } from 'node:test';
import { run, type ExecutionResult, type ScenarioRef } from '../dist/index.js';

// The public SDK and every scenario import the emitted package entrypoint.
// CI builds dist/ before this file executes; no internal adapter/engine API is imported.
const entry = pathToFileURL(fileURLToPath(new URL('../dist/index.js', import.meta.url))).href;
const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const ordinaryRun = `const handle = await fs.open('victim', 'r+');
  try { const data = new TextEncoder().encode('new'); await handle.write(data, {offset:0,length:data.length,position:0}); }
  finally { await handle.close(); }`;

async function fixture(t: TestContext, options: { mutation?: string; runBody?: string; exportExpression?: string } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'break-public-validation-'));
  const project = join(base, 'project');
  const sentinel = join(base, 'setup-was-called');
  await mkdir(project);
  await writeFile(join(project, 'package.json'), '{"type":"module","private":true}\n');
  await writeFile(join(project, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
  await writeFile(join(project, 'oracle.mjs'), `export const checks=[{id:'intact',check:({observation})=>['old','new'].includes(observation.text)}];\n`);
  const modulePath = join(project, 'scenario.mjs');
  await writeFile(modulePath, `import { defineScenario } from ${JSON.stringify(entry)};
import { writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { checks } from './oracle.mjs';
const base = {
  id:'public-validation', version:'1',
  inputs:{projectRoot:'.',include:['*.mjs'],oracleFiles:['oracle.mjs'],lockfiles:['package-lock.json']},
  eligibility:{serialInstrumentedIo:true,noExternalWriters:true,noScenarioSubprocesses:true,scopedIoAcknowledged:true},
  async setup({fs}) {
    await writeFile(${JSON.stringify(sentinel)}, 'called');
    const handle=await fs.open('victim','wx',0o600);
    try { const data=new TextEncoder().encode('old'); await handle.write(data,{offset:0,length:data.length,position:0}); }
    finally { await handle.close(); }
    return null;
  },
  async run({fs}) { ${options.runBody ?? ordinaryRun} },
  async recover({fs}) {return {text:new TextDecoder().decode(await fs.readFile('victim'))};},
  checks, outcomePolicy:{allowReturn:true,allowedErrorCodes:['EIO']},
  faultProfiles:[{id:'write-error',kind:'before-error',operation:'write',code:'EIO',target:{path:'victim'}}],
};
${options.mutation ?? ''}
export default ${options.exportExpression ?? 'defineScenario(base)'};
`);
  let safeToClean = false;
  t.after(async () => {
    // Retain failed-control state instead of deleting a potentially uncertain worker root.
    if (safeToClean) await rm(base, { recursive: true, force: true });
    else t.diagnostic(`Validation fixture retained: ${base}`);
  });
  return { base, project, modulePath, sentinel, release: () => { safeToClean = true; } };
}

async function cli(project: string, modulePath: string, campaignDir: string, extra: string[] = []): Promise<{ result: ExecutionResult; exitCode: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cliPath, 'run', '--config', modulePath, '--campaign-dir', campaignDir, '--json', ...extra],
      { cwd: project, encoding: 'utf8', timeout: 45_000, maxBuffer: 2_097_152 }, (error, stdout, stderr) => {
        const exitCode = error === null ? 0 : typeof error.code === 'number' ? error.code : null;
        if (exitCode === null) { reject(error); return; }
        try {
          assert.equal(stdout.trim().split('\n').length, 1, 'CLI stdout contains exactly one result');
          const result = JSON.parse(stdout) as ExecutionResult;
          assert.equal(result.command, 'run');
          resolve({ result, exitCode, stderr });
        } catch (failure) { reject(failure); }
      });
  });
}

function rejected(result: ExecutionResult, reason: string, code: number): void {
  assert.equal(result.recommendedExitCode, code, JSON.stringify(result));
  assert.ok(result.reasonCodes.includes(reason), JSON.stringify(result));
  assert.equal(result.commandStatus, 'FAILED');
  assert.equal(result.cases?.length ?? 0, 0);
}

async function noFaultEvidence(directory: string): Promise<void> {
  let events = 0;
  async function visit(path: string): Promise<void> {
    for (const item of await readdir(path, { withFileTypes: true })) {
      if (item.isDirectory()) await visit(join(path, item.name));
      else if (item.name === 'journal.ndjson') {
        for (const line of (await readFile(join(path, item.name), 'utf8')).trim().split('\n').filter(Boolean)) {
          const event = JSON.parse(line);
          assert.notEqual(event.type, 'FAULT_INTENT');
          assert.notEqual(event.type, 'FAULT_APPLIED');
          events++;
        }
      }
    }
  }
  await visit(directory);
  assert.ok(events > 0, 'The negative control still has observed worker evidence');
}

test('AT-002/003: invalid configuration categories stop public SDK and CLI before setup', { timeout: 180_000 }, async t => {
  const variants = [
    ['missing setup', 'delete base.setup;'],
    ['nonfunction run', "base.run='intent text';"],
    ['empty checks', 'base.checks=[];'],
    ['duplicate checks', 'base.checks=[...base.checks,...base.checks];'],
    ['reserved check id', "base.checks=[{id:'run-outcome',check:()=>true}];"],
    ['empty profiles', 'base.faultProfiles=[];'],
    ['duplicate profile ids', 'base.faultProfiles=[...base.faultProfiles,...base.faultProfiles];'],
    ['unknown top field', 'base.futureOption=true;'],
    ['unknown nested field', 'base.inputs.implicitDiscovery=true;'],
    ['future schema', "base.schemaVersion='2.0.0';"],
    ['NaN budget', 'base.limits={maxCases:NaN};'],
    ['infinite budget', 'base.limits={maxCases:Infinity};'],
    ['zero budget', 'base.limits={maxCases:0};'],
    ['escaping input pattern', "base.inputs.include=['../escape'];"],
    ['missing explicit oracle', 'base.inputs.oracleFiles=[];'],
    ['illegal errno matrix', "base.faultProfiles=[{id:'illegal',kind:'before-error',operation:'readFile',code:'EIO'}];"],
    ['invalid prefix', "base.faultProfiles=[{id:'illegal',kind:'short-write',operation:'write',prefixBytes:0}];"],
    ['unknown fault capability', "base.faultProfiles=[{id:'future',kind:'power-loss',operation:'write'}];"],
    ['unknown backend field', "base.adapter='network';"],
    ['declined eligibility', 'base.eligibility.serialInstrumentedIo=false;'],
  ] as const;
  for (const [name, mutation] of variants) await t.test(name, async sub => {
    const f = await fixture(sub, { mutation });
    const sdk = await run({ scenario: { modulePath: f.modulePath }, campaignDir: join(f.base, 'sdk') });
    rejected(sdk, 'CONFIG_INVALID', 2);
    await assert.rejects(readFile(f.sentinel), { code: 'ENOENT' });
    const command = await cli(f.project, f.modulePath, join(f.base, 'cli'));
    rejected(command.result, 'CONFIG_INVALID', 2);
    assert.equal(command.exitCode, 2);
    assert.deepEqual(command.result.reasonCodes, sdk.reasonCodes);
    const diagnostics = command.stderr.split('\n').flatMap(line => {
      try { return [JSON.parse(line) as { kind?: string }]; } catch { return []; }
    });
    assert.ok(diagnostics.some(value => value.kind === 'diagnostic'));
    await assert.rejects(readFile(f.sentinel), { code: 'ENOENT' });
    await noFaultEvidence(join(f.base, 'sdk'));
    await noFaultEvidence(join(f.base, 'cli'));
    f.release();
  });
});

test('AT-002/003: loadable references and function exports are refused without invoking hooks', { timeout: 90_000 }, async t => {
  const f = await fixture(t);
  let invoked = 0;
  const functionReference = () => { invoked++; return { modulePath: f.modulePath }; };
  const invalidReferences: unknown[] = [functionReference, null, {}, { modulePath: f.modulePath, exportName: 42 }];
  for (const value of invalidReferences) {
    const result = await run({ scenario: value as ScenarioRef });
    rejected(result, 'CONFIG_INVALID', 2);
  }
  assert.equal(invoked, 0, 'A closure is not a loadable reference and is never invoked');
  for (const [name, modulePath, extra, reason] of [
    ['missing module', join(f.project, 'missing.mjs'), [], 'CONFIG_INVALID'],
    ['missing export', f.modulePath, ['--export', 'missing'], 'CONFIG_INVALID'],
  ] as const) {
    const result = await run({ scenario: { modulePath, ...(extra.length ? { exportName: 'missing' } : {}) }, campaignDir: join(f.base, `sdk-${name.replace(' ', '-')}`) });
    rejected(result, reason, 2);
    const command = await cli(f.project, modulePath, join(f.base, `cli-${name.replace(' ', '-')}`), [...extra]);
    rejected(command.result, reason, 2);
    assert.equal(command.exitCode, 2);
  }
  const functionExport = await fixture(t, { exportExpression: '() => base' });
  rejected(await run({ scenario: { modulePath: functionExport.modulePath }, campaignDir: join(functionExport.base, 'sdk') }), 'CONFIG_INVALID', 2);
  const command = await cli(functionExport.project, functionExport.modulePath, join(functionExport.base, 'cli'));
  rejected(command.result, 'CONFIG_INVALID', 2);
  assert.equal(command.exitCode, 2);
  await assert.rejects(readFile(f.sentinel), { code: 'ENOENT' });
  await assert.rejects(readFile(functionExport.sentinel), { code: 'ENOENT' });
  f.release(); functionExport.release();
});

test('AT-002/003: valid packaged-entry control reaches setup and resists the declared real fault', { timeout: 90_000 }, async t => {
  const f = await fixture(t);
  const sdk = await run({ scenario: { modulePath: f.modulePath }, campaignDir: join(f.base, 'sdk') });
  assert.equal(sdk.recommendedExitCode, 0, JSON.stringify(sdk));
  assert.equal(sdk.cases?.length, 1);
  assert.equal(sdk.cases[0]!.caseStatus, 'RESISTED');
  assert.equal(await readFile(f.sentinel, 'utf8'), 'called');
  await rm(f.sentinel);
  const command = await cli(f.project, f.modulePath, join(f.base, 'cli'));
  assert.equal(command.exitCode, 0, JSON.stringify(command.result));
  assert.equal(command.result.recommendedExitCode, 0);
  assert.equal(command.result.cases?.length, 1);
  assert.equal(command.result.cases?.[0]?.caseStatus, 'RESISTED');
  assert.equal(await readFile(f.sentinel, 'utf8'), 'called');
  f.release();
});

test('AT-004: stream payloads, callbacks and append are refused before native mutation through the public workload', { timeout: 120_000 }, async t => {
  const variants = [
    ['stream payload', `const h=await fs.open('victim','r+');try{await h.write(Readable.from(['changed']),{offset:0,length:7,position:0});}finally{await h.close().catch(()=>{});}`],
    ['open callback', `await fs.open('victim','w',()=>{throw new Error('callback must not run');});`],
    ['write callback overload', `const h=await fs.open('victim','r+');try{await h.write(new Uint8Array([88]),0,1,0,()=>{throw new Error('callback must not run');});}finally{await h.close().catch(()=>{});}`],
    ['append mode', `await fs.open('victim','a');`],
  ] as const;
  for (const [name, runBody] of variants) await t.test(name, async sub => {
    const f = await fixture(sub, { runBody });
    const sdkDirectory = join(f.base, 'sdk');
    const sdk = await run({ scenario: { modulePath: f.modulePath }, campaignDir: sdkDirectory });
    rejected(sdk, 'UNSUPPORTED_CAPABILITY', 3);
    assert.equal(await readFile(join(sdkDirectory, '_workspaces/baseline-1/victim'), 'utf8'), 'old');
    await noFaultEvidence(sdkDirectory);
    const cliDirectory = join(f.base, 'cli');
    const command = await cli(f.project, f.modulePath, cliDirectory);
    rejected(command.result, 'UNSUPPORTED_CAPABILITY', 3);
    assert.equal(command.exitCode, 3);
    assert.equal(await readFile(join(cliDirectory, '_workspaces/baseline-1/victim'), 'utf8'), 'old');
    await noFaultEvidence(cliDirectory);
    f.release();
  });
});

test('AT-004: stream factory methods are absent and cannot create an eligible fault surface', { timeout: 90_000 }, async t => {
  const f = await fixture(t, { runBody: `for(const name of ['createReadStream','createWriteStream','appendFile']) {
    if(name in fs)throw new Error('Unsupported factory exposed: '+name);
  }` });
  for (const mode of ['sdk', 'cli']) {
    const directory = join(f.base, mode);
    const result = mode === 'sdk'
      ? await run({ scenario: { modulePath: f.modulePath }, campaignDir: directory, capture: { snapshots: true } })
      : (await cli(f.project, f.modulePath, directory, ['--capture-snapshots'])).result;
    rejected(result, 'NO_ELIGIBLE_POINTS', 3);
    const baseline = join(directory, 'cases/baseline-1/snapshots');
    assert.equal(await readFile(join(baseline, 'initial/victim'), 'utf8'), 'old');
    assert.equal(await readFile(join(baseline, 'recovered/victim'), 'utf8'), 'old');
    await noFaultEvidence(directory);
  }
  f.release();
});
