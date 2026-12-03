import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { plan, run, replay } from '../src/engine.js';
import { Recorder, readCaseArtifact } from '../src/recorder.js';
import { DEFAULT_LIMITS } from '../src/config.js';
import { BreakError, BudgetError, canonical, digest, sha256 } from '../src/core.js';
import { WorkspaceOwner, fixtureManifest } from '../src/workspace.js';
import type { CaseReport, CampaignManifest, EvidenceManifest } from '../src/model.js';
import type { FaultProfile, JsonValue } from '../src/types.js';

const publicModule = pathToFileURL(resolve('dist/index.js')).href;
const ordinaryRun = `const h = await fs.open('state', 'w', 0o600); try { const b = new TextEncoder().encode('after'); await h.write(b, {offset:0,length:b.length,position:0}); } finally { await h.close(); }`;
interface FixtureOptions { run?: string; setup?: string; recover?: string; oracle?: string; profiles?: FaultProfile[]; preamble?: string; }
async function scenario(options: FixtureOptions = {}): Promise<{ root: string; modulePath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'break-adversarial-project-'));
  await writeFile(join(root, 'package.json'), '{"type":"module","private":true}');
  await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
  const oracle = options.oracle ?? `export const checks=[{id:'integrity',check:({observation})=>['before','after'].includes(observation.text)}];`;
  await writeFile(join(root, 'oracle.mjs'), oracle);
  const setup = options.setup ?? `const h = await fs.open('state','wx',0o600); try { const b=new TextEncoder().encode('before'); await h.write(b,{offset:0,length:b.length,position:0}); } finally { await h.close(); } return {initial:true};`;
  const recover = options.recover ?? `return {text:new TextDecoder().decode(await fs.readFile('state'))};`;
  const profiles = options.profiles ?? [{id:'write-fails',kind:'before-error',operation:'write',code:'ENOSPC',target:{path:'state'}}];
  await writeFile(join(root, 'scenario.mjs'), `import {defineScenario} from ${JSON.stringify(publicModule)};
import {checks} from './oracle.mjs';
${options.preamble ?? ''}
export default defineScenario({id:'adversarial-project',version:'1',
 inputs:{projectRoot:'.',include:['*.mjs'],oracleFiles:['oracle.mjs'],lockfiles:['package-lock.json']},
 eligibility:{serialInstrumentedIo:true,noExternalWriters:true,noScenarioSubprocesses:true,scopedIoAcknowledged:true},
 async setup({fs,signal}){${setup}},async run({fs,seedData,signal}){${options.run ?? ordinaryRun}},
 async recover({fs,runOutcome,seedData,signal}){${recover}},checks,
 outcomePolicy:{allowReturn:true,allowedErrorCodes:['ENOSPC','EIO','EACCES','EMFILE']},faultProfiles:${JSON.stringify(profiles)}});
`);
  return { root, modulePath: join(root, 'scenario.mjs') };
}
async function readReport(manifestPath: string, id: string): Promise<CaseReport> {
  return JSON.parse(await readFile(join(dirname(manifestPath), 'cases', id, 'report.json'), 'utf8')) as CaseReport;
}
function negativeGate(report: CaseReport): void {
  assert.equal(report.validity, 'VALID'); assert.equal(report.caseStatus, 'VIOLATED');
  assert.equal(report.injection.confirmedCount, 1); assert.equal(report.appOutcome.allowed, true);
  assert.equal(report.lifecycle.status, 'CLEAN');
  assert.equal(report.checks.find((check) => check.id === 'integrity')?.status, 'FAILED');
}

test('AT-005 fixture topology, empty directories, mode and byte changes alter identity', async () => {
  const owner = await WorkspaceOwner.create(); const first = await owner.createRoot('first'); const second = await owner.createRoot('second');
  const { mkdir, chmod } = await import('node:fs/promises');
  for (const root of [first, second]) { await mkdir(join(root, 'empty'), { mode: 0o700 }); await writeFile(join(root, 'state'), 'same', { mode: 0o600 }); }
  const a = await fixtureManifest(first, { seed: 1 }, { ...DEFAULT_LIMITS }, true);
  assert.equal((await fixtureManifest(second, { seed: 1 }, { ...DEFAULT_LIMITS }, true)).digest, a.digest);
  await chmod(join(second, 'empty'), 0o755);
  assert.notEqual((await fixtureManifest(second, { seed: 1 }, { ...DEFAULT_LIMITS }, true)).digest, a.digest);
  await chmod(join(second, 'empty'), 0o700); await writeFile(join(second, 'state'), 'diff');
  assert.notEqual((await fixtureManifest(second, { seed: 1 }, { ...DEFAULT_LIMITS }, true)).digest, a.digest);
  await writeFile(join(second, 'state'), 'same'); await rm(join(second, 'empty'), { recursive: true });
  assert.notEqual((await fixtureManifest(second, { seed: 1 }, { ...DEFAULT_LIMITS }, true)).digest, a.digest);
});

test('AT-006 nondeterministic setup blocks faults instead of weakening fixture identity', {timeout:60_000}, async () => {
  const f = await scenario({ setup:`const h=await fs.open('state','wx',0o600);try{const value=JSON.parse(process.argv[2]).caseId;const b=new TextEncoder().encode(value);await h.write(b,{offset:0,length:b.length,position:0});}finally{await h.close();}return null;`, oracle:`export const checks=[{id:'integrity',check:()=>true}];` });
  const result=await run({scenario:{modulePath:f.modulePath}});
  assert.equal(result.recommendedExitCode,3,JSON.stringify(result)); assert.ok(result.reasonCodes.includes('BASELINE_UNSTABLE'));
  assert.equal(result.cases?.length,0);
});

test('AT-006 baseline throw, false check, trace drift and pending handles prevent every fault trial', {timeout:120_000}, async () => {
  for(const variant of ['throw','false-check','trace-drift','leak']) {
    const options:FixtureOptions=variant==='throw'?{run:`throw Object.assign(new Error('baseline'),{code:'EIO'});`}
      :variant==='false-check'?{oracle:`export const checks=[{id:'integrity',check:()=>false}];`}
      :variant==='leak'?{run:`await fs.open('state','r');`}
      :{run:`${ordinaryRun}if(JSON.parse(process.argv[2]).caseId==='baseline-2')await fs.readFile('state');`};
    const f=await scenario(options);const result=await run({scenario:{modulePath:f.modulePath}});
    assert.equal(result.recommendedExitCode,3,`${variant}:${JSON.stringify(result)}`);assert.equal(result.cases?.length,0);
    const cases=join(dirname(result.artifactManifest!),'cases');
    for(const id of await readdir(cases)) {
      assert.ok(!id.startsWith('case-'));
      const journal=await readFile(join(cases,id,'journal.ndjson'),'utf8');assert.ok(!journal.includes('FAULT_APPLIED'),variant);
    }
  }
});

test('AT-027 static payload is complete without hooks and discovery carries two clean baselines', {timeout:90_000}, async () => {
  const outside=await mkdtemp(join(tmpdir(),'break-plan-sentinel-')),marker=join(outside,'setup-ran');
  const f=await scenario({preamble:`import {writeFile} from 'node:fs/promises';`,setup:`await writeFile(${JSON.stringify(marker)},'ran');const h=await fs.open('state','wx');try{const b=new TextEncoder().encode('before');await h.write(b,{offset:0,length:b.length,position:0});}finally{await h.close();}return null;`});
  const result=await plan({scenario:{modulePath:f.modulePath}});
  if(result.commandStatus!=='SUCCEEDED')assert.fail(JSON.stringify(result));
  assert.deepEqual(result.plan.profiles,[{id:'write-fails',kind:'before-error',operation:'write',code:'ENOSPC',target:{path:'state'}}]);
  assert.equal(result.plan.scenarioId,'adversarial-project');assert.equal(result.plan.scenarioVersion,'1');
  assert.match(result.plan.descriptorDigest,/^[a-f0-9]{64}$/);assert.deepEqual(result.plan.checks,['integrity']);assert.equal(result.plan.kind,'STATIC');
  assert.equal(result.plan.scope.adapterId,'node-fs');assert.equal(result.plan.scope.platform,'linux-x64');assert.equal(result.plan.scope.nodeVersion,process.version);
  assert.ok(result.plan.scope.exclusions.length>0);await assert.rejects(readFile(marker),{code:'ENOENT'});
  const discovered=await plan({scenario:{modulePath:f.modulePath},discover:true});
  if(discovered.commandStatus!=='SUCCEEDED'||discovered.plan.kind!=='DISCOVERED')assert.fail(JSON.stringify(discovered));
  assert.ok(discovered.plan.requiredCases>0);assert.match(discovered.plan.planDigest,/^[a-f0-9]{64}$/);
  const saved=JSON.parse(await readFile(discovered.plan.planPath,'utf8'));assert.equal(saved.digest,discovered.plan.planDigest);
  for(const id of ['baseline-1','baseline-2']) {
    const base=join(dirname(discovered.artifactManifest!),'cases',id);
    const evidence=JSON.parse(await readFile(join(base,'evidence.json'),'utf8'));assert.equal(evidence.complete,true);
    const phases=JSON.parse(await readFile(join(base,'phases.json'),'utf8'));
    assert.deepEqual(phases.map((item:{phase:string})=>item.phase),['setup','run','recover','check']);
    assert.ok(phases.every((item:{ok:boolean;exit:{natural:boolean;confirmed:boolean;code:number}})=>item.ok&&item.exit.natural&&item.exit.confirmed&&item.exit.code===0));
  }
});

test('AT-007 profiles with no eligible target and plan limits cannot silently shrink the required set', {timeout:90_000}, async () => {
  const absent=await scenario({profiles:[{id:'absent',kind:'before-error',operation:'unlink',code:'EIO'}]});
  const noTarget=await plan({scenario:{modulePath:absent.modulePath},discover:true});
  assert.equal(noTarget.recommendedExitCode,3,JSON.stringify(noTarget)); assert.ok(noTarget.reasonCodes.includes('NO_ELIGIBLE_POINTS'));
  const many=await scenario({profiles:[{id:'one',kind:'before-error',operation:'write',code:'EIO'},{id:'two',kind:'short-write',operation:'write'}]});
  const limited=await run({scenario:{modulePath:many.modulePath},limits:{maxCases:1}});
  assert.equal(limited.recommendedExitCode,3,JSON.stringify(limited)); assert.ok(limited.reasonCodes.includes('PLAN_LIMIT'));
});

test('AT-007 ordered discovery is stable; point limits and one-byte writes never yield empty PASS', {timeout:120_000}, async () => {
  const f=await scenario({run:`{${ordinaryRun}}{${ordinaryRun}}`,profiles:[{id:'before',kind:'before-error',operation:'write',code:'EIO'}, {id:'short',kind:'short-write',operation:'write'}]});
  const first=await plan({scenario:{modulePath:f.modulePath},discover:true}),second=await plan({scenario:{modulePath:f.modulePath},discover:true});
  if(first.commandStatus!=='SUCCEEDED'||second.commandStatus!=='SUCCEEDED'||first.plan.kind!=='DISCOVERED'||second.plan.kind!=='DISCOVERED')assert.fail(JSON.stringify({first,second}));
  assert.equal(first.plan.requiredCases,4);assert.equal(first.plan.planDigest,second.plan.planDigest);
  assert.deepEqual(JSON.parse(await readFile(first.plan.planPath,'utf8')).cases,JSON.parse(await readFile(second.plan.planPath,'utf8')).cases);
  const limited=await run({scenario:{modulePath:f.modulePath},limits:{maxPoints:1}});
  assert.equal(limited.recommendedExitCode,3);assert.ok(limited.reasonCodes.includes('PLAN_LIMIT'));
  const tiny=await scenario({run:`const h=await fs.open('state','w');try{await h.write(new Uint8Array([1]),{offset:0,length:1,position:0});}finally{await h.close();}`,oracle:`export const checks=[{id:'integrity',check:()=>true}];`,profiles:[{id:'short',kind:'short-write',operation:'write'}]});
  const empty=await run({scenario:{modulePath:tiny.modulePath}});
  assert.equal(empty.recommendedExitCode,3);assert.ok(empty.reasonCodes.includes('NO_ELIGIBLE_POINTS'));
  const discovery=JSON.parse(await readFile(join(dirname(empty.artifactManifest!),'discovery.json'),'utf8'));
  assert.equal(discovery.notApplicable[0].reason,'REQUEST_TOO_SMALL');
});

test('AT-005 every initial fixture drift blocks trial RUN and preserves baseline evidence', {timeout:180_000}, async () => {
  for(const variant of ['byte','file-mode','directory-mode','topology','entry-type']) {
    const outside=await mkdtemp(join(tmpdir(),'break-fixture-drift-')),marker=join(outside,'trial-run');
    const setup=`const changed=JSON.parse(process.argv[2]).caseId.startsWith('case-');
      const h=await fs.open('state','wx',changed&&'${variant}'==='file-mode'?0o640:0o600);
      try{const b=new TextEncoder().encode(changed&&'${variant}'==='byte'?'before!':'before');await h.write(b,{offset:0,length:b.length,position:0});}finally{await h.close();}
      if(changed&&'${variant}'==='entry-type'){const h=await fs.open('empty','wx',0o600);await h.close();}
      else if(!(changed&&'${variant}'==='topology'))await fs.mkdir('empty',{mode:changed&&'${variant}'==='directory-mode'?0o755:0o700});return null;`;
    const f=await scenario({preamble:`import {writeFile} from 'node:fs/promises';`,setup,
      run:`if(JSON.parse(process.argv[2]).caseId.startsWith('case-'))await writeFile(${JSON.stringify(marker)},'ran');${ordinaryRun}`});
    const result=await run({scenario:{modulePath:f.modulePath}});
    assert.equal(result.recommendedExitCode,3,`${variant}:${JSON.stringify(result)}`);assert.ok(result.reasonCodes.includes('FIXTURE_DRIFT'));
    assert.equal(result.cases?.[0].validity,'INVALID');await assert.rejects(readFile(marker),{code:'ENOENT'});
    const report=await readReport(result.artifactManifest!,result.cases![0].id);assert.equal(report.injection.confirmedCount,0);
    const baseline=JSON.parse(await readFile(join(dirname(result.artifactManifest!),'cases/baseline-1/evidence.json'),'utf8'));
    assert.equal(baseline.complete,true);
  }
});

test('AT-021 fixture and recorder quotas preserve numeric diagnostics and operational exit three', async (t) => {
  const f=await scenario({setup:`for(const name of ['a','b']){const h=await fs.open(name,'wx');await h.close();}return null;`});
  const result=await run({scenario:{modulePath:f.modulePath},limits:{maxFixtureEntries:1}});
  assert.equal(result.recommendedExitCode,3,JSON.stringify(result));
  const manifest=JSON.parse(await readFile(result.artifactManifest!,'utf8'));
  assert.ok(manifest.diagnostics.some((item:{dimension:string;limit:number;observed:number})=>item.dimension==='maxFixtureEntries'&&item.limit===1&&item.observed===2));
  const append=Recorder.prototype.append;
  t.mock.method(Recorder.prototype,'append',async function(this:Recorder,id:string,event:Parameters<Recorder['append']>[1]){
    if(event.type==='FAULT_APPLIED')throw new BreakError('BUDGET_EXCEEDED');return append.call(this,id,event);
  });
  const ordinary=await scenario();const budget=await run({scenario:{modulePath:ordinary.modulePath}});
  assert.equal(budget.recommendedExitCode,3,JSON.stringify(budget));assert.ok(!budget.reasonCodes.includes('RECORDER_ERROR'));
});

test('AT-026 real violation survives a later recorder failure in the campaign result', {timeout:120_000}, async (t) => {
  const f=await scenario({profiles:[{id:'first',kind:'before-error',operation:'write',code:'EIO'},{id:'second',kind:'short-write',operation:'write'}]});
  const append=Recorder.prototype.append;let effects=0;
  t.mock.method(Recorder.prototype,'append',async function(this:Recorder,id:string,event:Parameters<Recorder['append']>[1]){
    if(event.type==='FAULT_APPLIED'&&++effects===2)throw new BreakError('RECORDER_ERROR');return append.call(this,id,event);
  });
  const result=await run({scenario:{modulePath:f.modulePath}});
  assert.equal(result.recommendedExitCode,4,JSON.stringify(result));assert.equal(result.campaign?.verdict,'INCONCLUSIVE');
  assert.deepEqual(result.cases?.map(item=>[item.caseStatus,item.validity]),[['VIOLATED','VALID'],['INCONCLUSIVE','INCONCLUSIVE']]);
  assert.equal((await readCaseArtifact(dirname(result.artifactManifest!),result.cases![0].id)).report.caseStatus,'VIOLATED');
});

test('AT-015 checks continue after false and exception; unexpected outcome preserves recovery results', {timeout:90_000}, async () => {
  const f=await scenario({oracle:`export const checks=[{id:'false-on-fault',check:({runOutcome})=>runOutcome.kind==='returned'}, {id:'throws-on-fault',check:({runOutcome})=>{if(runOutcome.kind==='threw')throw new Error('expected oracle exception');return true;}}, {id:'still-runs',check:()=>true}];`});
  const result=await run({scenario:{modulePath:f.modulePath}});assert.equal(result.recommendedExitCode,1,JSON.stringify(result));
  const report=await readReport(result.artifactManifest!,result.cases![0].id);
  assert.deepEqual(report.checks.map((check)=>check.status),['FAILED','FAILED','PASSED']);
  assert.equal(report.validity,'VALID');assert.ok(report.recoveredStateDigest);
  const unexpected=await scenario({run:`try{${ordinaryRun}}catch(error){throw Object.assign(new Error('unexpected'),{code:'UNEXPECTED'});}`,oracle:`export const checks=[{id:'integrity',check:()=>true}];`});
  const second=await run({scenario:{modulePath:unexpected.modulePath}});assert.equal(second.recommendedExitCode,1,JSON.stringify(second));
  const rejected=await readReport(second.artifactManifest!,second.cases![0].id);
  assert.equal(rejected.appOutcome.allowed,false);assert.equal(rejected.checks[0].status,'PASSED');assert.ok(rejected.recoveredStateDigest);
});

test('AT-015 a hung trial check retains every expected check in an inconclusive public report', {timeout:30_000}, async () => {
  const f=await scenario({oracle:`export const checks=[{id:'hang-on-fault',async check({runOutcome}){if(runOutcome.kind==='threw')await new Promise(()=>{});return true;}},{id:'still-listed',check:()=>true}];`});
  const result=await run({scenario:{modulePath:f.modulePath},limits:{maxPhaseMs:500,maxCampaignMs:20_000}});
  assert.equal(result.recommendedExitCode,3,JSON.stringify(result));assert.ok(result.reasonCodes.includes('PHASE_TIMEOUT'));
  const report=await readReport(result.artifactManifest!,result.cases![0].id);
  assert.equal(report.caseStatus,'INCONCLUSIVE');assert.equal(report.validity,'INCONCLUSIVE');
  assert.deepEqual(report.checks.map(({id,status})=>({id,status})),[{id:'hang-on-fault',status:'NOT_RUN'},{id:'still-listed',status:'NOT_RUN'}]);
  assert.equal(report.lifecycle.workersTerminated,true);assert.ok(report.recoveredStateDigest);
});

test('AT-016 returned, allowed and unexpected outcomes remain independent of intact or corrupt state', {timeout:180_000}, async () => {
  for(const outcome of ['returned','allowed','unexpected'])for(const state of ['intact','corrupt']) {
    const f=await scenario({run:`try{${ordinaryRun}}catch(error){
      const h=await fs.open('state','w');try{const b=new TextEncoder().encode('${state==='intact'?'after':'corrupt'}');await h.write(b,{offset:0,length:b.length,position:0});}finally{await h.close();}
      ${outcome==='returned'?'return;':`throw Object.assign(new Error('app outcome'),{code:'${outcome==='allowed'?'EIO':'UNEXPECTED'}'});`}}`});
    const result=await run({scenario:{modulePath:f.modulePath}});const valid=outcome!=='unexpected'&&state==='intact';
    assert.equal(result.recommendedExitCode,valid?0:1,`${outcome}/${state}:${JSON.stringify(result)}`);
    const report=await readReport(result.artifactManifest!,result.cases![0].id);
    assert.equal(report.validity,'VALID');assert.equal(report.caseStatus,valid?'RESISTED':'VIOLATED');
    assert.equal(report.appOutcome.kind,outcome==='returned'?'returned':'threw');assert.equal(report.appOutcome.allowed,outcome!=='unexpected');
    assert.equal(report.checks[0].status,state==='intact'?'PASSED':'FAILED');assert.equal(report.injection.confirmedCount,1);
    assert.equal(report.lifecycle.status,'CLEAN');assert.equal(report.evidence.complete,true);assert.ok(report.recoveredStateDigest);
  }
});

test('AT-020 public SDK cancels in every phase without later hooks or host handler changes', {timeout:120_000}, async () => {
  const handlers=[process.listenerCount('SIGINT'),process.listenerCount('SIGTERM')];
  for(const selected of ['load','setup','run','recover','check']) {
    const outside=await mkdtemp(join(tmpdir(),'break-public-cancel-')),marker=join(outside,'phases');
    const mark=`async function mark(phase){await appendFile(${JSON.stringify(marker)},phase+'\\n');if(phase==='${selected}')await new Promise(()=>{});}`;
    const f=await scenario({preamble:`import {appendFile} from 'node:fs/promises';${mark}if(JSON.parse(process.argv[2]).phase==='load')await mark('load');`,
      setup:`await mark('setup');const h=await fs.open('state','wx');try{const b=new TextEncoder().encode('before');await h.write(b,{offset:0,length:b.length,position:0});}finally{await h.close();}return null;`,
      run:`await mark('run');${ordinaryRun}`,recover:`await mark('recover');return {text:new TextDecoder().decode(await fs.readFile('state'))};`,
      oracle:`import {appendFile} from 'node:fs/promises';${mark}export const checks=[{id:'integrity',async check(){await mark('check');return true;}}];`});
    const controller=new AbortController();let finished=false;
    const promise=run({scenario:{modulePath:f.modulePath},signal:controller.signal}).finally(()=>finished=true);
    const deadline=Date.now()+15_000;let entered=false;
    while(Date.now()<deadline&&!finished&&!entered){try{entered=(await readFile(marker,'utf8')).split('\n').includes(selected);}catch{}if(!entered)await new Promise(resolveWait=>setTimeout(resolveWait,20));}
    controller.abort();const result=await promise;
    assert.equal(entered,true,selected);assert.equal(result.recommendedExitCode,130,JSON.stringify(result));assert.equal(result.commandStatus,'CANCELLED');
    const phases=(await readFile(marker,'utf8')).trim().split('\n');assert.equal(phases.at(-1),selected);
    assert.equal(JSON.parse(await readFile(result.artifactManifest!,'utf8')).complete,false);
  }
  assert.deepEqual([process.listenerCount('SIGINT'),process.listenerCount('SIGTERM')],handlers);
  assert.equal((await plan({scenario:{modulePath:resolve('examples/reference-c.mjs')}})).recommendedExitCode,0);
});

test('AT-021 fixture byte excess, cumulative retained workspaces and exact overflow remain bounded', {timeout:180_000}, async () => {
  const ordinary=await scenario();const excess=await run({scenario:{modulePath:ordinary.modulePath},limits:{maxFixtureBytes:4}});
  assert.equal(excess.recommendedExitCode,3);const manifest=JSON.parse(await readFile(excess.artifactManifest!,'utf8'));
  assert.ok(manifest.diagnostics.some((item:{dimension:string;limit:number;observed:number})=>item.dimension==='maxFixtureBytes'&&item.limit===4&&item.observed===6));
  const within=await run({scenario:{modulePath:ordinary.modulePath},limits:{maxFixtureBytes:6}});assert.equal(within.recommendedExitCode,1);
  const setup=`for(const [name,b] of [['retained',new Uint8Array(400_000)],['state',new TextEncoder().encode('before')]]){const h=await fs.open(name,'wx',0o600);try{await h.write(b,{offset:0,length:b.length,position:0});}finally{await h.close();}}return null;`;
  const f=await scenario({setup,profiles:['a','b','c','d'].map(id=>({id,kind:'before-error',operation:'write',code:'EIO'}))});
  const limited=await run({scenario:{modulePath:f.modulePath},limits:{maxArtifactBytesPerCampaign:1_048_576}});
  assert.equal(limited.recommendedExitCode,3,JSON.stringify(limited));assert.ok(limited.reasonCodes.includes('BUDGET_EXCEEDED'));
  assert.equal(limited.campaign?.requiredCases,4);assert.equal(limited.cases?.length,2);assert.ok(limited.cases?.every(item=>item.validity==='VALID'&&item.caseStatus==='VIOLATED'));
  const ownership=JSON.parse(await readFile(join(dirname(limited.artifactManifest!),'ownership.json'),'utf8'));
  assert.equal(ownership.roots.filter((item:{id:string})=>item.id.startsWith('case-')).length,2,'quota must prevent admitting another setup');
  const enough=await run({scenario:{modulePath:f.modulePath},limits:{maxArtifactBytesPerCampaign:2_097_152}});
  assert.equal(enough.recommendedExitCode,1,JSON.stringify(enough));assert.equal(enough.cases?.length,4);
  // Synthetic counter overflow: the serialization control does not allocate petabytes.
  const owner=await WorkspaceOwner.create(),recorder=new Recorder(owner.directory,{...DEFAULT_LIMITS,maxArtifactBytesPerCampaign:Number.MAX_SAFE_INTEGER});
  recorder.setWorkspaceBytes('first',Number.MAX_SAFE_INTEGER-65_536);
  assert.throws(()=>recorder.setWorkspaceBytes('second',65_537),BudgetError);
  const diagnostic=recorder.diagnostics.at(-1)!;
  assert.equal(diagnostic.observedExact,'9007199254740992');assert.equal(diagnostic.observedCapped,true);
  const fresh=new Recorder((await WorkspaceOwner.create()).directory,{...DEFAULT_LIMITS});
  await fresh.writeJson('overflow.json',diagnostic,true);assert.deepEqual(JSON.parse(await readFile(join(fresh.directory,'overflow.json'),'utf8')),diagnostic);
});

test('AT-021 preflight import timeout preserves its numeric diagnostics', {timeout:20_000}, async () => {
  const f=await scenario({preamble:`await new Promise(()=>{});`});
  const result=await plan({scenario:{modulePath:f.modulePath},limits:{maxImportMs:300}});
  assert.equal(result.recommendedExitCode,3,JSON.stringify(result));assert.ok(result.reasonCodes.includes('IMPORT_TIMEOUT'));
  const phases=JSON.parse(await readFile(join(dirname(result.artifactManifest!),'cases/preflight/phases.json'),'utf8'));
  assert.ok(phases[0].diagnostics.some((item:{reason:string;limit:number;observed:number})=>item.reason==='IMPORT_TIMEOUT'&&item.limit>0&&item.observed>=item.limit));
});

test('AT-017 nonvoid RUN prevents public-engine recovery and never becomes an application violation', async () => {
  const parent=await mkdtemp(join(tmpdir(),'break-nonvoid-negative-')),marker=join(parent,'recovery-ran');
  const f=await scenario({preamble:`import {writeFile} from 'node:fs/promises';`,run:`return {accidental:'payload'};`,
    recover:`await writeFile(${JSON.stringify(marker)},'ran');return {text:'before'};`});
  const result=await run({scenario:{modulePath:f.modulePath}});
  assert.notEqual(result.recommendedExitCode,0,JSON.stringify(result));
  assert.notEqual(result.recommendedExitCode,1,JSON.stringify(result));
  assert.equal(result.cases?.length,0);assert.ok(result.reasonCodes.includes('CONFIG_INVALID'));
  await assert.rejects(readFile(marker),{code:'ENOENT'});
});

test('AT-020 abort before final commit changes both returned result and persisted manifest', async (t) => {
  const controller=new AbortController();const original=Recorder.prototype.finish;
  t.mock.method(Recorder.prototype,'finish',async function(this:Recorder,snapshot:Parameters<Recorder['finish']>[0]) {
    let reads=0;
    return original.call(this,()=>{if(++reads===2)controller.abort();return snapshot();});
  });
  const result=await plan({scenario:{modulePath:resolve('examples/reference-c.mjs')},signal:controller.signal});
  assert.equal(result.recommendedExitCode,130,JSON.stringify(result));
  const persisted=JSON.parse(await readFile(result.artifactManifest!,'utf8'));
  assert.equal(persisted.result.recommendedExitCode,130);assert.equal(persisted.complete,false);
});

test('AT-021 deadline during staging cannot leave a persisted PASS', async (t) => {
  const original=Recorder.prototype.finish;const now=Date.now;
  t.mock.method(Recorder.prototype,'finish',async function(this:Recorder,snapshot:Parameters<Recorder['finish']>[0]) {
    let reads=0;
    return original.call(this,()=>{if(++reads===2)t.mock.method(Date,'now',()=>now()+1_000_000);return snapshot();});
  });
  const result=await plan({scenario:{modulePath:resolve('examples/reference-c.mjs')}});
  assert.equal(result.recommendedExitCode,3,JSON.stringify(result));
  assert.ok(result.reasonCodes.includes('BUDGET_EXCEEDED'));
  const persisted=JSON.parse(await readFile(result.artifactManifest!,'utf8'));
  assert.equal(persisted.result.recommendedExitCode,3);assert.equal(persisted.complete,false);
});

test('AT-020 cancelled staging followed by recorder failure never leaves a successful manifest', async (t) => {
  const controller=new AbortController(),original=Recorder.prototype.finish;
  const parent=await mkdtemp(join(tmpdir(),'break-finalization-negative-')),directory=join(parent,'campaign');
  t.mock.method(Recorder.prototype,'finish',async function(this:Recorder,snapshot:Parameters<Recorder['finish']>[0]) {
    let reads=0;
    return original.call(this,()=>{
      if(++reads===2)controller.abort();
      if(reads===3)throw new BreakError('RECORDER_ERROR');
      return snapshot();
    });
  });
  const result=await plan({scenario:{modulePath:resolve('examples/reference-c.mjs')},campaignDir:directory,signal:controller.signal});
  assert.equal(result.recommendedExitCode,130,JSON.stringify(result));assert.equal(result.artifactManifest,undefined);
  assert.ok(result.reasonCodes.includes('RECORDER_ERROR'));
  await assert.rejects(readFile(join(directory,'manifest.json')), {code:'ENOENT'});
  const diagnostic=JSON.parse(await readFile(join(directory,'diagnostic.json'),'utf8'));
  assert.equal(diagnostic.recommendedExitCode,130);
});

test('AT-020 cancellation after the publishing commit cannot change the completed result', async (t) => {
  const controller=new AbortController(),original=Recorder.prototype.finish;
  t.mock.method(Recorder.prototype,'finish',async function(this:Recorder,snapshot:Parameters<Recorder['finish']>[0]) {
    const manifest=await original.call(this,snapshot);controller.abort();return manifest;
  });
  const result=await plan({scenario:{modulePath:resolve('examples/reference-c.mjs')},signal:controller.signal});
  assert.equal(result.recommendedExitCode,0,JSON.stringify(result));
  assert.deepEqual(JSON.parse(await readFile(result.artifactManifest!,'utf8')).result,result);
});

test('AT-030 unsupported Node patch and filesystem reject before module code or hooks', async (t) => {
  const markerRoot=await mkdtemp(join(tmpdir(),'break-environment-negative-')),marker=join(markerRoot,'module-ran');
  const f=await scenario({preamble:`import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'ran');`});
  const descriptor=Object.getOwnPropertyDescriptor(process,'version')!;
  Object.defineProperty(process,'version',{...descriptor,value:'v24.0.0'});
  try {
    const result=await run({scenario:{modulePath:f.modulePath}});
    assert.equal(result.recommendedExitCode,2);assert.deepEqual(result.reasonCodes,['UNSUPPORTED_ENVIRONMENT']);
    assert.equal(result.cases?.length,0);await assert.rejects(readFile(marker),{code:'ENOENT'});
  } finally {Object.defineProperty(process,'version',descriptor);}
  const original=fsPromises.statfs;
  t.mock.method(fsPromises,'statfs',async(path:Parameters<typeof fsPromises.statfs>[0])=>({...await original(path),type:0x794c7630}));
  syncBuiltinESMExports();
  try {
    const result=await run({scenario:{modulePath:f.modulePath}});
    assert.equal(result.recommendedExitCode,2);assert.deepEqual(result.reasonCodes,['UNSUPPORTED_ENVIRONMENT']);
    assert.equal(result.cases?.length,0);await assert.rejects(readFile(marker),{code:'ENOENT'});
  } finally {t.mock.restoreAll();syncBuiltinESMExports();}
});

test('AT-031 opt-in captures top-level output even for a failing LOAD; default omits it', async () => {
  const token='break-explicit-top-level-capture';
  const f=await scenario({preamble:`console.log('${token}');throw new Error('import failure');`});
  const result=await plan({scenario:{modulePath:f.modulePath},capture:{output:true}});
  assert.notEqual(result.recommendedExitCode,0);
  const output=await readFile(join(dirname(result.artifactManifest!),'cases/preflight/output.json'),'utf8');
  assert.ok(output.includes(token));
  const normal=await plan({scenario:{modulePath:f.modulePath}});
  await assert.rejects(readFile(join(dirname(normal.artifactManifest!),'cases/preflight/output.json')),{code:'ENOENT'});
});

test('AT-021 atomic replacement reserves the full temporary while preserving existing evidence', async () => {
  const owner=await WorkspaceOwner.create();const recorder=new Recorder(owner.directory,{...DEFAULT_LIMITS,maxArtifactBytesPerCampaign:1_048_576});
  const bytes=new Uint8Array(600_000).fill(7);await recorder.writeBytes('large.bin',bytes);
  await assert.rejects(recorder.writeBytes('large.bin',bytes),/BUDGET_EXCEEDED/);
  assert.equal(sha256(await readFile(join(owner.directory,'large.bin'))),sha256(bytes));
  assert.deepEqual((await readdir(owner.directory)).filter((name)=>name.endsWith('.tmp')),[]);
});

async function reseal(directory:string,caseId:string):Promise<void>{
  const evidencePath=`cases/${caseId}/evidence.json`,reportPath=`cases/${caseId}/report.json`;
  const evidence=JSON.parse(await readFile(join(directory,evidencePath),'utf8')) as EvidenceManifest;
  for(const ref of evidence.files){const bytes=await readFile(join(directory,ref.path));ref.size=bytes.length;ref.sha256=sha256(bytes);}
  const {digest:_,...evidenceBody}=evidence;evidence.digest=digest('case-evidence',evidenceBody);
  await writeFile(join(directory,evidencePath),canonical(evidence));
  const report=JSON.parse(await readFile(join(directory,reportPath),'utf8')) as CaseReport;report.evidence.manifestDigest=evidence.digest;
  await writeFile(join(directory,reportPath),canonical(report));
  const manifest=JSON.parse(await readFile(join(directory,'manifest.json'),'utf8')) as CampaignManifest;
  for(const ref of manifest.files){const bytes=await readFile(join(directory,ref.path));ref.size=bytes.length;ref.sha256=sha256(bytes);}
  const {digest:__,...body}=manifest;manifest.digest=digest('campaign',body);
  await writeFile(join(directory,'manifest.json'),canonical(manifest));
}

test('AT-023 reader rejects rehashed contradictory worker/check receipts', {timeout:180_000}, async (t) => {
  const result=await run({scenario:{modulePath:resolve('examples/reference-a.mjs')},capture:{snapshots:true}});assert.equal(result.recommendedExitCode,1,JSON.stringify(result));
  const source=dirname(result.artifactManifest!),caseId=result.cases![0].id;
  for(const variant of ['exit','check','missing-phases','reordered','interleaved','intent-only','duplicate-applied','truncated','journal-tamper','blob-tamper','incomplete-publication','escape']){
    const directory=await mkdtemp(join(tmpdir(),'break-reader-negative-'));await cp(source,directory,{recursive:true});
    let recompute=true;
    if(variant==='exit'){
      const path=join(directory,'cases',caseId,'phases.json');const phases=JSON.parse(await readFile(path,'utf8'));phases[1].exit.natural=false;await writeFile(path,canonical(phases));
    } else if(variant==='check'){
      const path=join(directory,'cases',caseId,'journal.ndjson');const events=(await readFile(path,'utf8')).trim().split('\n').map((line)=>JSON.parse(line));
      events.find((event)=>event.phase==='check'&&event.type==='PHASE_RESULT').data.check.status='PASSED';
      await writeFile(path,events.map((event)=>canonical(event)).join('\n')+'\n');
    } else if(variant==='reordered'||variant==='interleaved'){
      const path=join(directory,'cases',caseId,'journal.ndjson');const events=(await readFile(path,'utf8')).trim().split('\n').map((line)=>JSON.parse(line));
      const nonces=[...new Set(events.map((event)=>event.workerNonce))];
      const blocks=nonces.map((nonce)=>events.filter((event)=>event.workerNonce===nonce));
      const changed=variant==='reordered'?[...blocks[1],...blocks[0],...blocks.slice(2).flat()]
        :[blocks[0][0],blocks[1][0],...blocks[0].slice(1),...blocks[1].slice(1),...blocks.slice(2).flat()];
      await writeFile(path,changed.map((event)=>canonical(event)).join('\n')+'\n');
    } else if(['intent-only','duplicate-applied','truncated','journal-tamper'].includes(variant)) {
      const path=join(directory,'cases',caseId,'journal.ndjson');const raw=await readFile(path,'utf8');
      if(variant==='truncated')await writeFile(path,raw.slice(0,-40));
      else if(variant==='journal-tamper'){await writeFile(path,raw.replace('"protocolVersion":"1.0.0"','"protocolVersion":"0.0.0"'));recompute=false;}
      else {
        const events=raw.trim().split('\n').map(line=>JSON.parse(line));const index=events.findIndex(event=>event.type==='FAULT_APPLIED');
        assert.ok(index>=0);if(variant==='intent-only')events.splice(index,1);else events.splice(index,0,structuredClone(events[index]));
        const counts=new Map<string,number>();for(const event of events){event.seq=(counts.get(event.workerNonce)??0)+1;counts.set(event.workerNonce,event.seq);}
        await writeFile(path,events.map(event=>canonical(event)).join('\n')+'\n');
        const phasePath=join(directory,'cases',caseId,'phases.json'),phases=JSON.parse(await readFile(phasePath,'utf8'));
        phases.forEach((phase:{workerNonce:string;eventCount:number})=>phase.eventCount=counts.get(phase.workerNonce)!);await writeFile(phasePath,canonical(phases));
      }
    } else if(variant==='blob-tamper') {
      const evidence=JSON.parse(await readFile(join(directory,'cases',caseId,'evidence.json'),'utf8'));
      const ref=evidence.files.find((file:{path:string})=>file.path.includes('/snapshots/'));
      assert.ok(ref);await writeFile(join(directory,ref.path),'tampered');recompute=false;
    } else if(variant==='incomplete-publication') {
      await rm(join(directory,'manifest.json'));recompute=false;
    } else if(variant==='escape') {
      const outside=await mkdtemp(join(tmpdir(),'break-artifact-canary-')),canary=join(outside,'canary');await writeFile(canary,'canary');
      const manifest=JSON.parse(await readFile(join(directory,'manifest.json'),'utf8'));
      manifest.files.push({path:'../'+outside.split('/').at(-1)+'/canary',size:6,sha256:sha256('canary')});
      const {digest:_,...body}=manifest;manifest.digest=digest('campaign',body);await writeFile(join(directory,'manifest.json'),canonical(manifest));
      const originalRead=fsPromises.readFile;let canaryReads=0;
      t.mock.method(fsPromises,'readFile',async(...args:any[])=>{if(resolve(String(args[0]))===canary)canaryReads++;return (originalRead as Function)(...args);});syncBuiltinESMExports();
      try{await assert.rejects(readCaseArtifact(directory,caseId),/CORRUPT_ARTIFACT/);assert.equal(canaryReads,0);}
      finally{t.mock.restoreAll();syncBuiltinESMExports();}
      continue;
    } else {
      const path=join(directory,'cases',caseId,'evidence.json');const evidence=JSON.parse(await readFile(path,'utf8'));
      evidence.files=evidence.files.filter((file:{path:string})=>!file.path.endsWith('/phases.json'));await writeFile(path,canonical(evidence));
    }
    if(recompute)await reseal(directory,caseId);
    await assert.rejects(readCaseArtifact(directory,caseId),/CORRUPT_ARTIFACT/,variant);
  }
});

test('AT-024 recovered state drift after fault cannot match replay even when checks/outcome agree', {timeout:120_000}, async () => {
  const f=await scenario({oracle:`export const checks=[{id:'integrity',check:()=>true}];`,recover:`if(runOutcome.kind==='threw'){const h=await fs.open('recovery-marker','w',0o600);try{const b=new TextEncoder().encode(String(process.pid));await h.write(b,{offset:0,length:b.length,position:0});}finally{await h.close();}}return {ok:true};`});
  const original=await run({scenario:{modulePath:f.modulePath}});assert.equal(original.recommendedExitCode,0,JSON.stringify(original));
  const result=await replay({scenario:{modulePath:f.modulePath},caseId:original.cases![0].id,artifactDir:dirname(original.artifactManifest!)});
  assert.equal(result.recommendedExitCode,3,JSON.stringify(result));assert.ok(result.reasonCodes.includes('REPLAY_RESULT_DIVERGED'));
  assert.equal((await readReport(result.artifactManifest!,result.cases![0].id)).replayComparison,'DIVERGED');
});

test('AT-024 strict replay refuses source, profile, environment and prefix drift without retargeting', {timeout:180_000}, async () => {
  const f=await scenario();const first=await run({scenario:{modulePath:f.modulePath}});
  assert.equal(first.recommendedExitCode,1,JSON.stringify(first));
  const source=dirname(first.artifactManifest!),caseId=first.cases![0].id;
  const originalSource=await readFile(f.modulePath,'utf8');
  for(const kind of ['source','profile']) {
    await writeFile(f.modulePath,kind==='source'?originalSource+'\n// source change\n':originalSource.replace('write-fails','changed-profile'));
    const changed=await replay({scenario:{modulePath:f.modulePath},caseId,artifactDir:source});
    assert.equal(changed.recommendedExitCode,2,kind);assert.equal(changed.cases?.length,0);
    await writeFile(f.modulePath,originalSource);
  }
  for(const field of ['engineVersion','engineDigest','adapterId','adapterVersion','loaderVersion','nodeVersion','osRelease','filesystemType']) {
    const directory=await mkdtemp(join(tmpdir(),'break-environment-replay-'));await cp(source,directory,{recursive:true});
    const saved=JSON.parse(await readFile(join(directory,'plan.json'),'utf8'));
    saved.environment[field]=field==='filesystemType'?123:field==='engineDigest'?'0'.repeat(64):'incompatible-version';
    const {digest:_,...body}=saved;saved.digest=digest('plan',body);await writeFile(join(directory,'plan.json'),canonical(saved));
    const path=join(directory,'cases',caseId,'report.json'),report=JSON.parse(await readFile(path,'utf8'));
    report.identity.planDigest=saved.digest;await writeFile(path,canonical(report));
    const manifest=JSON.parse(await readFile(join(directory,'manifest.json'),'utf8'));
    manifest.planDigest=saved.digest;manifest.environment=saved.environment;await writeFile(join(directory,'manifest.json'),canonical(manifest));
    await reseal(directory,caseId);
    const changed=await replay({scenario:{modulePath:f.modulePath},caseId,artifactDir:directory});
    assert.equal(changed.recommendedExitCode,2,`${field}:${JSON.stringify(changed)}`);assert.equal(changed.cases?.length,0);
  }
  const directory=await mkdtemp(join(tmpdir(),'break-prefix-replay-'));await cp(source,directory,{recursive:true});
  const saved=JSON.parse(await readFile(join(directory,'plan.json'),'utf8'));
  saved.cases[0].target.prefix=[];saved.cases[0].prefixDigest=digest('prefix',[]);
  const {digest:_,...body}=saved;saved.digest=digest('plan',body);await writeFile(join(directory,'plan.json'),canonical(saved));
  await reseal(directory,caseId);
  const prefix=await replay({scenario:{modulePath:f.modulePath},caseId,artifactDir:directory});
  assert.equal(prefix.recommendedExitCode,4);assert.ok(prefix.reasonCodes.includes('CORRUPT_ARTIFACT'));
});

test('AT-024 changed replay fixture is refused before the selected fault can run', {timeout:90_000}, async () => {
  const previous=process.env.BREAK_REPLAY_FIXTURE;delete process.env.BREAK_REPLAY_FIXTURE;
  try {
    const f=await scenario({setup:`const h=await fs.open('state','wx',0o600);try{const b=new TextEncoder().encode(process.env.BREAK_REPLAY_FIXTURE??'before');await h.write(b,{offset:0,length:b.length,position:0});}finally{await h.close();}return null;`});
    const first=await run({scenario:{modulePath:f.modulePath}});assert.equal(first.recommendedExitCode,1,JSON.stringify(first));
    process.env.BREAK_REPLAY_FIXTURE='changed-initial-state';
    const changed=await replay({scenario:{modulePath:f.modulePath},caseId:first.cases![0].id,artifactDir:dirname(first.artifactManifest!)});
    assert.equal(changed.recommendedExitCode,3,JSON.stringify(changed));assert.ok(changed.reasonCodes.includes('FIXTURE_DRIFT'));
    assert.equal((await readReport(changed.artifactManifest!,changed.cases![0].id)).injection.confirmedCount,0);
  }finally{if(previous===undefined)delete process.env.BREAK_REPLAY_FIXTURE;else process.env.BREAK_REPLAY_FIXTURE=previous;}
});

test('AT-025 comparable fix re-injects the same fault; oracle/target changes cannot close the case', {timeout:180_000}, async () => {
  const f=await scenario({preamble:`import {save} from './implementation.mjs';`,run:`await save(fs);`,profiles:[{id:'short',kind:'short-write',operation:'write',target:{path:'state'}}]});
  const implementation=join(f.root,'implementation.mjs');
  await writeFile(implementation,`export async function save(fs){${ordinaryRun}}`);
  const original=await run({scenario:{modulePath:f.modulePath}});assert.equal(original.recommendedExitCode,1,JSON.stringify(original));
  const provenance={caseId:original.cases![0].id,artifactDir:dirname(original.artifactManifest!)};
  await writeFile(implementation,`export async function save(fs){const h=await fs.open('state','w',0o600);try{const b=new TextEncoder().encode('after');let offset=0;while(offset<b.length){const r=await h.write(b,{offset,length:b.length-offset,position:offset});offset+=r.bytesWritten;}}finally{await h.close();}}`);
  const fixed=await run({scenario:{modulePath:f.modulePath},regressionOf:provenance});assert.equal(fixed.recommendedExitCode,0,JSON.stringify(fixed));
  assert.equal((await readReport(fixed.artifactManifest!,fixed.cases![0].id)).regressionComparison,'COMPARABLE');
  const strict=await replay({scenario:{modulePath:f.modulePath},...provenance});assert.equal(strict.recommendedExitCode,2,JSON.stringify(strict));
  const good=await readFile(implementation,'utf8'),moduleSource=await readFile(f.modulePath,'utf8');
  for(const variant of ['remove','substitute','fixture']) {
    if(variant==='remove')await writeFile(implementation,'export async function save(fs){}');
    if(variant==='substitute')await writeFile(implementation,`export async function save(fs){${ordinaryRun.replace("'after'","'before'")}}`);
    if(variant==='fixture')await writeFile(f.modulePath,moduleSource.replace(".encode('before')",".encode('different-seed')"));
    const changed=await run({scenario:{modulePath:f.modulePath},regressionOf:provenance});
    assert.equal(changed.recommendedExitCode,3,`${variant}:${JSON.stringify(changed)}`);
    assert.ok(changed.reasonCodes.includes('REGRESSION_NOT_COMPARABLE'),variant);assert.equal(changed.cases?.length,0);
    await writeFile(implementation,good);await writeFile(f.modulePath,moduleSource);
  }
  await writeFile(join(f.root,'oracle.mjs'),`export const checks=[{id:'integrity',check:()=>true}];`);
  const changed=await run({scenario:{modulePath:f.modulePath},regressionOf:provenance});assert.equal(changed.recommendedExitCode,3,JSON.stringify(changed));
  assert.ok(changed.reasonCodes.includes('REGRESSION_NOT_COMPARABLE'));
});

test('AT-031 raw stdout/error/environment sentinels are absent by default and explicit captures are visible', {timeout:120_000}, async () => {
  const sentinel='break-private-sentinel-919bdc';
  const f=await scenario({run:`console.log(process.env.BREAK_PRIVATE_SENTINEL);try{${ordinaryRun}}catch(error){throw Object.assign(new Error(process.env.BREAK_PRIVATE_SENTINEL),{code:error.code});}`,oracle:`export const checks=[{id:'integrity',check:()=>true}];`});
  const before=process.env.BREAK_PRIVATE_SENTINEL;process.env.BREAK_PRIVATE_SENTINEL=sentinel;
  try {
    for(const capture of [false,true]){
      const result=await run({scenario:{modulePath:f.modulePath},capture:{output:capture,rawErrors:capture}});assert.equal(result.recommendedExitCode,0,JSON.stringify(result));
      async function textFiles(directory:string):Promise<string>{let out='';for(const entry of await readdir(directory,{withFileTypes:true})){if(entry.name==='_workspaces')continue;const path=join(directory,entry.name);out+=entry.isDirectory()?await textFiles(path):await readFile(path,'utf8');}return out;}
      assert.equal((await textFiles(dirname(result.artifactManifest!))).includes(sentinel),capture);
    }
  } finally {if(before===undefined)delete process.env.BREAK_PRIVATE_SENTINEL;else process.env.BREAK_PRIVATE_SENTINEL=before;}
});

test('AT-032 false-green controls reject an always-true oracle and a harness failure as bug evidence', {timeout:120_000}, async (t) => {
  const valid=await scenario();const broken=await run({scenario:{modulePath:valid.modulePath}});assert.equal(broken.recommendedExitCode,1,JSON.stringify(broken));
  negativeGate(await readReport(broken.artifactManifest!,broken.cases![0].id));
  const vacuous=await scenario({oracle:`export const checks=[{id:'integrity',check:()=>true}];`});
  const green=await run({scenario:{modulePath:vacuous.modulePath}});assert.equal(green.recommendedExitCode,0,JSON.stringify(green));
  const report=await readReport(green.artifactManifest!,green.cases![0].id);assert.throws(()=>negativeGate(report));
  const append=Recorder.prototype.append;
  t.mock.method(Recorder.prototype,'append',async function(this:Recorder,id:string,event:Parameters<Recorder['append']>[1]){
    if(event.type==='FAULT_APPLIED')throw new BreakError('RECORDER_ERROR');
    return append.call(this,id,event);
  });
  const physical=await scenario({profiles:[{id:'partial',kind:'partial-write-error',operation:'write',code:'ENOSPC',target:{path:'state'}}]});
  const damagedHarness=await run({scenario:{modulePath:physical.modulePath}});
  assert.equal(damagedHarness.recommendedExitCode,4,JSON.stringify(damagedHarness));
  const invalid=await readReport(damagedHarness.artifactManifest!,damagedHarness.cases![0].id);
  assert.notEqual(invalid.validity,'VALID');assert.throws(()=>negativeGate(invalid));
});

test('AT-036 cleanup requires owned confirmed roots and preserves external canaries', async () => {
  const owner=await WorkspaceOwner.create();const root=await owner.createRoot('owned');await writeFile(join(root,'kept'),'data');
  await owner.setTerminated('owned',false);await assert.rejects(owner.cleanup('owned'),/STOP_UNCONFIRMED/);assert.equal(await readFile(join(root,'kept'),'utf8'),'data');
  await assert.rejects(owner.cleanup('unknown'),/STOP_UNCONFIRMED/);
  const outside=await mkdtemp(join(tmpdir(),'break-outside-canary-'));await writeFile(join(outside,'canary'),'untouched');
  const {symlink}=await import('node:fs/promises');await symlink(outside,join(root,'escape'));await owner.setTerminated('owned',true);
  await assert.rejects(owner.cleanup('owned'),/CLEANUP_FAILED/);assert.equal(await readFile(join(outside,'canary'),'utf8'),'untouched');
});

test('AT-036 campaign cleanup preserves prior failures and cleanup errors prevent completion', {timeout:120_000}, async (t) => {
  const broken=await scenario();const previous=await run({scenario:{modulePath:broken.modulePath}});assert.equal(previous.recommendedExitCode,1);
  const previousRoot=dirname(previous.artifactManifest!),before=sha256(await readFile(previous.artifactManifest!));
  const priorOwnership=JSON.parse(await readFile(join(previousRoot,'ownership.json'),'utf8'));
  const prior=priorOwnership.roots.find((entry:{id:string})=>entry.id===previous.cases![0].id);assert.equal(prior.retained,true);
  assert.equal((await readFile(join(previousRoot,prior.path,'state'))).length,0);
  const invalid=await run({scenario:{modulePath:broken.modulePath},campaignDir:previousRoot});assert.equal(invalid.recommendedExitCode,2);
  const resistant=await scenario({oracle:`export const checks=[{id:'integrity',check:()=>true}];`});
  const clean=await run({scenario:{modulePath:resistant.modulePath}});assert.equal(clean.recommendedExitCode,0);
  const cleanRoot=dirname(clean.artifactManifest!),ownership=JSON.parse(await readFile(join(cleanRoot,'ownership.json'),'utf8'));
  assert.ok(ownership.roots.every((entry:{retained:boolean})=>entry.retained===false));
  assert.deepEqual(await readdir(join(cleanRoot,'_workspaces')),[]);
  const original=WorkspaceOwner.prototype.cleanup;
  t.mock.method(WorkspaceOwner.prototype,'cleanup',async function(this:WorkspaceOwner,id:string){if(id.startsWith('case-'))throw new BreakError('CLEANUP_FAILED');return original.call(this,id);});
  const failed=await run({scenario:{modulePath:resistant.modulePath}});
  assert.equal(failed.recommendedExitCode,4,JSON.stringify(failed));assert.equal(failed.campaign?.status,'INCOMPLETE');assert.equal(failed.campaign?.verdict,'INCONCLUSIVE');
  assert.ok(failed.reasonCodes.includes('CLEANUP_FAILED'));
  const kept=JSON.parse(await readFile(join(dirname(failed.artifactManifest!),'ownership.json'),'utf8'));
  assert.equal(kept.roots.find((entry:{id:string})=>entry.id===failed.cases![0].id).retained,true);
  assert.equal(sha256(await readFile(previous.artifactManifest!)),before);assert.equal((await readFile(join(previousRoot,prior.path,'state'))).length,0);
});

test('AT-037 total bypass produces no eligible faults; mixed bypass remains explicitly scoped', {timeout:120_000}, async () => {
  const total=await scenario({run:``,oracle:`export const checks=[{id:'integrity',check:()=>true}];`});
  const empty=await run({scenario:{modulePath:total.modulePath}});assert.equal(empty.recommendedExitCode,3,JSON.stringify(empty));assert.ok(empty.reasonCodes.includes('NO_ELIGIBLE_POINTS'));
  const mixed=await scenario({preamble:`import {writeFile} from 'node:fs/promises';`,run:`await writeFile(new URL('./outside-port.txt',import.meta.url),'unobserved');${ordinaryRun}`,oracle:`export const checks=[{id:'integrity',check:()=>true}];`});
  const result=await run({scenario:{modulePath:mixed.modulePath}});assert.equal(result.recommendedExitCode,0,JSON.stringify(result));
  const report=await readReport(result.artifactManifest!,result.cases![0].id);
  assert.ok(report.scope.exclusions.some((item)=>item.includes('outside the injected port')));
  assert.equal(await readFile(join(mixed.root,'outside-port.txt'),'utf8'),'unobserved');
});
