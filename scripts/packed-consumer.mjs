import { mkdtemp, mkdir, readFile, writeFile, copyFile, readdir } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const exec = promisify(execFile);
await mkdir('artifacts', { recursive: true });
const receipt = { schemaVersion: '1.0.0', status: 'NOT_RUN', node: process.version,
  candidateSha: process.env.BREAK_CANDIDATE_SHA ?? process.env.GITHUB_SHA ?? null, networkAudit: { method: 'Linux strace -ff network syscalls',
    scope: 'Installed SDK/CLI and all descendant phase workers, after npm installation', entries: [] } };
const traceDirectory = resolve('artifacts/packed-network');
await mkdir(traceDirectory, { recursive: true });

try {
  const packed = JSON.parse((await exec('npm', ['pack', '--json', '--pack-destination', 'artifacts'], { maxBuffer: 4_194_304 })).stdout)[0];
  const tarball = resolve('artifacts', packed.filename);
  for (const required of ['dist/index.js', 'dist/index.d.ts', 'dist/worker.js', 'contracts/case-report.schema.json']) {
    assert.ok(packed.files.some(file => file.path === required), required);
  }
  assert.ok(packed.files.every(file => !file.path.startsWith('docs/baseline') && !file.path.startsWith('tests/')));
  receipt.tarball = packed.filename;
  receipt.sha256 = createHash('sha256').update(await readFile(tarball)).digest('hex');
  receipt.files = packed.files.map(file => file.path);
  const consumer = await mkdtemp(join(tmpdir(), 'break-independent-consumer-'));
  receipt.consumerDirectory = consumer;
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'break-consumer', private: true, type: 'module' }));
  const sourcePackage = JSON.parse(await readFile('package.json', 'utf8'));
  await exec('npm', ['install', '--ignore-scripts', '--save-exact', '--no-audit', '--no-fund', tarball,
    `typescript@${sourcePackage.devDependencies.typescript}`, `@types/node@${sourcePackage.devDependencies['@types/node']}`],
    { cwd: consumer, maxBuffer: 4_194_304, timeout: 180_000 });
  const suiteCli = join(consumer, 'node_modules/hugr_break/dist/cli.js');
  await exec(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=1', 'tests/test-suite.test.ts', 'tests/test-ui.test.ts'], {
    env: { ...process.env, BREAK_SUITE_CLI: suiteCli }, maxBuffer: 4_194_304, timeout: 180_000,
  });
  receipt.installedTestSuite = true;
  await copyFile(join(consumer,'package.json'),'artifacts/consumer-package.json');
  await copyFile(join(consumer,'package-lock.json'),'artifacts/consumer-package-lock.json');
  receipt.consumerLockfileSha256=createHash('sha256').update(await readFile(join(consumer,'package-lock.json'))).digest('hex');

  // All consumer inputs are created before identity collection. Runtime output
  // and syscall traces live outside this source inventory.
  let support = await readFile('examples/checkpoint-support.mjs', 'utf8');
  support = support.replace("'../dist/index.js'", "'hugr_break'").replace("projectRoot: '..'", "projectRoot: '.'")
    .replace("include: ['examples/*.mjs']", "include: ['*.mjs']").replace("['examples/checkpoint-support.mjs']", "['checkpoint-support.mjs']");
  await writeFile(join(consumer, 'checkpoint-support.mjs'), support);
  await copyFile('examples/reference-c.mjs', join(consumer, 'reference-c.mjs'));
  await writeFile(join(consumer, 'break.config.ts'), `import {defineScenario, type Scenario} from 'hugr_break';
// @ts-expect-error The independently copied JavaScript example has no declarations.
import scenario from './reference-c.mjs';
const typed: Scenario = scenario;
export default defineScenario(typed);
`);
  await writeFile(join(consumer, 'consumer-types.ts'), `import {plan, run, replay, type ScenarioRef, type FsPort, type CommandResult} from 'hugr_break';
const scenario: ScenarioRef = {modulePath:'./break.config.ts'};
const result: Promise<CommandResult> = run({scenario, signal:new AbortController().signal});
void result; void plan({scenario}); void replay({scenario,caseId:'sample',artifactDir:'./evidence'});
async function write(fs: FsPort): Promise<void> {
 const handle = await fs.open('state','wx',0o600);
 const data = new Uint8Array([1,2]);
 const written = await handle.write(data,{offset:0,length:2,position:0});
 const count: number = written.bytesWritten; void count; await handle.close();
 // @ts-expect-error Append mode is outside the v0 contract.
 await fs.open('state','a');
}
void write;
`);
  await writeFile(join(consumer, 'consumer.mjs'), `import assert from 'node:assert/strict';
import {plan,run,replay} from 'hugr_break';
import {dirname} from 'node:path';
const scenario={modulePath:new URL('./reference-c.mjs',import.meta.url).pathname};
const planned=await plan({scenario}); assert.equal(planned.recommendedExitCode,0,JSON.stringify(planned));
const result=await run({scenario}); assert.equal(result.recommendedExitCode,0,JSON.stringify(result));
const reproduced=await replay({scenario,caseId:result.cases[0].id,artifactDir:dirname(result.artifactManifest)});
assert.equal(reproduced.recommendedExitCode,0,JSON.stringify(reproduced));
const ts=await run({scenario:{modulePath:new URL('./break.config.ts',import.meta.url).pathname}});
assert.equal(ts.recommendedExitCode,0,JSON.stringify(ts));
console.log(JSON.stringify({plan:planned,run:result,replay:reproduced,typescript:ts}));
`);
  await writeFile(join(consumer, 'network-negative.mjs'), `import {createConnection} from 'node:net';
const socket=createConnection({host:'127.0.0.1',port:9});
socket.on('error',()=>{});socket.on('connect',()=>socket.destroy());socket.setTimeout(1000,()=>socket.destroy());
`);
  const cancelMarker = join(traceDirectory, 'cancel-ready');
  await writeFile(join(consumer, 'cancel.config.mjs'), `import {defineScenario} from 'hugr_break';
import scenario from './reference-c.mjs';import {writeFile} from 'node:fs/promises';
const selected=process.env.BREAK_CANCEL_PHASE;
async function hold(phase){if(selected===phase){await writeFile(${JSON.stringify(cancelMarker)}+'-'+phase,'ready');await new Promise(()=>{});}}
await hold('load');
export default defineScenario({...scenario,
 async setup(context){await hold('setup');return scenario.setup(context);},
 async run(context){await hold('run');await scenario.run(context);},
 async recover(context){await hold('recover');return scenario.recover(context);},
 checks:scenario.checks.map(check=>({...check,async check(context){await hold('check');return check.check(context);}}))});
`);
  await exec(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--module', 'NodeNext',
    '--moduleResolution', 'NodeNext', '--target', 'ES2023', '--types', 'node', 'consumer-types.ts', 'break.config.ts'],
    { cwd: consumer, maxBuffer: 4_194_304, timeout: 60_000 });
  receipt.publicDeclarationsCompile = true;

  async function audited(label, args, negative = false) {
    const prefix = join(traceDirectory, label);
    const result = await exec('strace', ['-ff', '-qq', '-e', 'trace=network', '-s', '256', '-o', prefix, process.execPath, ...args],
      { cwd: consumer, maxBuffer: 8_388_608, timeout: 600_000 });
    const files = (await readdir(traceDirectory)).filter(name => name.startsWith(label + '.')).sort();
    assert.ok(files.length > 0, 'Network observer produced no trace files');
    const attempts = [];
    for (const file of files) {
      const lines = (await readFile(join(traceDirectory, file), 'utf8')).split('\n');
      for (const line of lines) if (/(?:socket|connect|sendto|sendmsg|sendmmsg)\(.*\bAF_INET6?\b/.test(line)) attempts.push({file,line});
    }
    receipt.networkAudit.entries.push({ label, descendantTraceFiles: files.length, internetSocketAttempts: attempts.length,
      negativeControl: negative, samples: attempts.slice(0, 8) });
    if (negative) assert.ok(attempts.length > 0, 'Network observer missed the deliberate loopback connection');
    else assert.equal(attempts.length, 0, `Unexpected network attempt: ${JSON.stringify(attempts.slice(0, 3))}`);
    return result;
  }
  await audited('negative-control', ['network-negative.mjs'], true);
  const sdk = JSON.parse((await audited('sdk', ['consumer.mjs'])).stdout);
  const cliPath = 'node_modules/hugr_break/dist/cli.js';
  const cliPlan = JSON.parse((await audited('cli-plan', [cliPath, 'plan', '--config', './reference-c.mjs', '--json'])).stdout);
  const cliRun = JSON.parse((await audited('cli-run', [cliPath, 'run', '--config', './reference-c.mjs', '--json'])).stdout);
  const cliReplay = JSON.parse((await audited('cli-replay', [cliPath, 'replay', sdk.run.cases[0].id, '--from', dirname(sdk.run.artifactManifest),
    '--config', './reference-c.mjs', '--json'])).stdout);
  const cliTsPlan = JSON.parse((await audited('cli-ts-plan', [cliPath, 'plan', '--config', './break.config.ts', '--json'])).stdout);
  const normalized = value => { const {artifactManifest, ...rest} = value; return rest; };
  assert.deepEqual(normalized(cliPlan), normalized(sdk.plan));
  assert.deepEqual(normalized(cliRun), normalized(sdk.run));
  assert.deepEqual(normalized(cliReplay), normalized(sdk.replay));
  assert.equal(cliTsPlan.recommendedExitCode, 0);

  // Exercise the actual CLI's SIGINT ownership after a worker enters its hook.
  receipt.cliCancellation = [];
  for(const phase of ['load','setup','run','recover','check']) {
  const child = spawn(process.execPath, [cliPath, phase === 'load' ? 'plan' : 'run', '--config', './cancel.config.mjs', '--json'],
    {cwd: consumer, env:{...process.env,BREAK_CANCEL_PHASE:phase}, stdio: ['ignore', 'pipe', 'pipe']});
  let stdout = '', stderr = '', closed = false;
  child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  const completion = new Promise((resolveExit, reject) => {child.once('error', reject);child.once('close',(code,signal)=>{closed=true;resolveExit({code,signal});});});
  try {
    const deadline = Date.now() + 20_000;
    let ready = false;
    while (!ready && Date.now() < deadline && !closed) {
      try {ready = await readFile(cancelMarker+'-'+phase,'utf8') === 'ready';} catch {}
      if (!ready) await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
    assert.ok(ready, 'CLI worker did not reach the cancellation fixture');
    child.kill('SIGINT');
    let timer;
    const exit = await Promise.race([completion, new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('CLI failed to stop')),10_000);})]).finally(()=>clearTimeout(timer));
    assert.deepEqual(exit,{code:130,signal:null});
    const cancelled = JSON.parse(stdout);
    assert.equal(cancelled.recommendedExitCode,130);assert.equal(cancelled.commandStatus,'CANCELLED');
    assert.equal(JSON.parse(stderr).commandStatus,'CANCELLED');
    receipt.cliCancellation.push({phase,status:'PASS', exitCode:130, signal:null, afterPhaseStarted:true});
  } finally {if(!closed)child.kill('SIGKILL');}
  }
  receipt.sdkRun = sdk.run.campaign;
  receipt.sdkReplay = sdk.replay.campaign;
  receipt.typescriptRun = sdk.typescript.campaign;
  receipt.dependencyInstalledOutsideRepository = true;
  receipt.cliSdkPlanRunReplayParity = true;
  receipt.networkAudit.status = 'PASS';
  receipt.status = 'PASS';
} catch (error) {
  receipt.status = 'FAIL';
  receipt.error = {name:error?.name ?? 'Error',message:String(error?.message ?? error).slice(0,6000)};
  if(typeof error?.stdout === 'string')receipt.commandStdout=error.stdout.slice(-12000);
  if(typeof error?.stderr === 'string')receipt.commandStderr=error.stderr.slice(-12000);
  process.exitCode=1;
} finally {
  await writeFile('artifacts/packed-consumer.json', JSON.stringify(receipt,null,2)+'\n');
}
console.log(`Packed independent consumer ${receipt.status}`);
