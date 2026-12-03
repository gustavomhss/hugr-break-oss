import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { validateCaseReport } from '../src/recorder.js';
import { aggregateCampaignResult } from '../src/engine.js';
import type { CaseReport } from '../src/model.js';

// Deliberately illustrative schema fixtures, never physical injection evidence.
async function fixtures(): Promise<Record<string, CaseReport>> {
  const example = JSON.parse(await readFile('tests/fixtures/report-examples.json','utf8'));
  const violated = structuredClone(example.accepted_shapes[0]) as CaseReport;
  const resisted = structuredClone(violated); resisted.caseStatus='RESISTED'; resisted.reasonCodes=[];
  resisted.checks.forEach(check=>check.status='PASSED');
  const incomplete = structuredClone(violated);
  incomplete.caseStatus='INCONCLUSIVE'; incomplete.validity='INCONCLUSIVE'; incomplete.reasonCodes=['CANCELLED'];
  incomplete.appOutcome={kind:'not_completed',code:null,allowed:null};
  incomplete.injection={...incomplete.injection,state:'UNCERTAIN',confirmedCount:0,effectDigest:null};
  incomplete.checks.forEach(check=>{check.status='NOT_RUN';check.observationDigest=null;});
  incomplete.lifecycle={status:'INCOMPLETE',workersTerminated:true,activeOperations:0,openHandles:0};
  incomplete.evidence={complete:false,manifestDigest:null}; incomplete.recoveredStateDigest=null;
  const infrastructure=structuredClone(incomplete);infrastructure.reasonCodes=['RECORDER_ERROR'];
  const missed=structuredClone(incomplete);missed.caseStatus='NOT_EXERCISED';missed.validity='INVALID';missed.reasonCodes=['FAULT_NOT_REACHED'];
  missed.injection.state='NOT_REACHED';missed.appOutcome={kind:'returned',code:null,allowed:true};
  missed.lifecycle.status='CLEAN';missed.evidence={complete:true,manifestDigest:'a'.repeat(64)};
  missed.recoveredStateDigest='a'.repeat(64);
  missed.checks.forEach(check=>{check.status='PASSED';check.observationDigest='a'.repeat(64);});
  return {resisted,violated,missed,incomplete,infrastructure};
}

test('AT-022 every required report field is rejected when absent across all outcome shapes', async () => {
  const reports=await fixtures();
  const schema=JSON.parse(await readFile('contracts/case-report.schema.json','utf8'));
  type Shape={required?:string[];properties?:Record<string,Shape>;items?:Shape};
  function requiredPaths(value:unknown,shape:Shape,prefix:(string|number)[]=[]):(string|number)[][] {
    if(Array.isArray(value)) return value.flatMap((item,index)=>requiredPaths(item,shape.items??{},[...prefix,index]));
    if(value===null||typeof value!=='object')return [];
    return [...(shape.required??[]).map(key=>[...prefix,key]),
      ...Object.entries(value).flatMap(([key,item])=>requiredPaths(item,shape.properties?.[key]??{},[...prefix,key]))];
  }
  let rejected=0;
  for(const [name,report] of Object.entries(reports)) {
    validateCaseReport(report,['checkpoint-integrity']);
    for(const path of requiredPaths(report,schema)) {
      const mutant=structuredClone(report) as unknown as Record<string|number,any>;
      let parent=mutant;for(const key of path.slice(0,-1))parent=parent[key];delete parent[path.at(-1)!];
      assert.throws(()=>validateCaseReport(mutant,['checkpoint-integrity']),{reason:'CORRUPT_ARTIFACT'},`${name}:${path.join('.')}`);rejected++;
    }
  }
  assert.ok(rejected>200,'The control must remove nested fields as well as top-level ones');
});

test('AT-026 campaign aggregation preserves violations alongside every incomplete combination', async () => {
  const f=await fixtures();
  const rows:[string,CaseReport[],number,string[],number,string][]=[
    ['resisted',[f.resisted],1,[],0,'PASS'],['violated',[f.violated],1,[],1,'FAIL'],
    ['mixed-valid',[f.resisted,f.violated],2,[],1,'FAIL'],
    ['infrastructure',[f.infrastructure],1,[],4,'INCONCLUSIVE'],
    ['missed',[f.missed],1,[],3,'INCONCLUSIVE'],['zero',[],0,[],3,'INCONCLUSIVE'],
    ['missing',[f.resisted],2,[],3,'INCONCLUSIVE'],['budget',[f.resisted],1,['BUDGET_EXCEEDED'],3,'INCONCLUSIVE'],
    ['violation-plus-infrastructure',[f.violated,f.infrastructure],2,[],4,'INCONCLUSIVE'],
    ['violation-plus-missed',[f.violated,f.missed],2,[],3,'INCONCLUSIVE'],
    ['violation-plus-budget',[f.violated],2,['BUDGET_EXCEEDED'],3,'INCONCLUSIVE'],
    ['cancelled',[f.violated,f.incomplete],2,[],130,'INCONCLUSIVE'],
  ];
  for(const [name,reports,required,reasons,code,verdict] of rows) {
    const result=JSON.parse(JSON.stringify(aggregateCampaignResult('run',reports,required,reasons)));
    assert.equal(result.recommendedExitCode,code,name);assert.equal(result.campaign.verdict,verdict,name);
    assert.deepEqual(result.cases.map((item:CaseReport)=>item.caseStatus),reports.map(item=>item.caseStatus),name);
  }
});
