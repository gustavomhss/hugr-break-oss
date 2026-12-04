#!/usr/bin/env node
import { plan, run, replay } from './engine.js';
import { runTestSuite } from './test-runner.js';
import { runTestUi } from './test-ui.js';
import type { CommandOptions, CommandResult } from './types.js';

const HELP = `Break — filesystem fault injection and recovery checks

Usage:
  hugr-break ui
  hugr-break test [--fault ./break.fault.json] [-- npm test]
  hugr-break plan --config ./break.config.ts [--discover] [--json]
  hugr-break run --config ./break.config.ts [--plan plan.json] [--json]
  hugr-break replay <case-id> --from <artifact-dir> --config ./break.config.ts
  hugr-break run --regression-of <case-id> --from <artifact-dir> --config <module>

Options:
  --export <name>          Named scenario export (default: default)
  --campaign-dir <path>    New directory for evidence; must not already exist
  --capture-output        Persist bounded worker stdout/stderr
  --capture-errors        Persist bounded raw error details
  --capture-snapshots     Persist bounded file contents
  --json                  Exactly one final JSON object on stdout
  --help                  Show this help

plan executes the module's top-level code in a worker, validates its descriptor,
and does not run hooks. --discover explicitly runs two complete baselines.
Exit 0 from plan means a valid plan, not a resilience PASS.
run/replay: 0 PASS, 1 verified violations, 2 preflight incompatible,
3 incomplete, 4 infrastructure/corrupt evidence, 130 cancelled.
`;

function parse(args: string[]): { command: 'plan' | 'run' | 'replay'; flags: Map<string, string | boolean>; caseId?: string } {
  const command = args[0];
  if (!['plan', 'run', 'replay'].includes(command)) throw new Error('Expected plan, run or replay');
  const booleans = new Set(['json', 'discover', 'capture-output', 'capture-errors', 'capture-snapshots']);
  const values = new Set(['config', 'export', 'campaign-dir', 'plan', 'from', 'regression-of']);
  const flags = new Map<string, string | boolean>();
  let caseId: string | undefined;
  for (let index = 1; index < args.length; index++) {
    const token = args[index];
    if (!token.startsWith('--')) {
      if (command !== 'replay' || caseId) throw new Error('Unexpected argument');
      caseId = token; continue;
    }
    const key = token.slice(2);
    if (flags.has(key)) throw new Error('Duplicate option');
    if (booleans.has(key)) flags.set(key, true);
    else if (values.has(key)) {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error('Missing option value');
      flags.set(key, value);
    } else throw new Error('Unknown option');
  }
  if (!flags.get('config') || command === 'replay' && (!caseId || !flags.get('from')) ||
      flags.has('regression-of') && (command !== 'run' || !flags.has('from')) ||
      flags.has('discover') && command !== 'plan' || flags.has('plan') && command !== 'run' ||
      flags.has('from') && command !== 'replay' && !flags.has('regression-of')) throw new Error('Incompatible options');
  return { command: command as 'plan' | 'run' | 'replay', flags, ...(caseId ? { caseId } : {}) };
}

function human(result: CommandResult): string {
  if (result.command === 'plan' && result.commandStatus === 'SUCCEEDED') {
    const plan = result.plan;
    return `${plan.scenarioId}@${plan.scenarioVersion}: ${plan.kind} plan\n` +
      `Profiles: ${plan.profiles.map((profile) => profile.id).join(', ')}\nChecks: ${plan.checks.join(', ')}\n` +
      (plan.kind === 'DISCOVERED' ? `Required cases: ${plan.requiredCases}\nPlan: ${plan.planPath}\n` : 'No resilience trial has run.\n');
  }
  if (result.command !== 'plan' && result.campaign) {
    return `${result.campaign.status} / ${result.campaign.verdict}: ${result.campaign.completedCases}/${result.campaign.requiredCases} valid cases\n` +
      (result.cases ?? []).map((item) => `  ${item.id}: ${item.caseStatus} (${item.validity})`).join('\n') + '\n' +
      (result.reasonCodes.length ? `Reasons: ${result.reasonCodes.join(', ')}\n` : '') +
      (result.artifactManifest ? `Evidence: ${result.artifactManifest}\n` : '');
  }
  return `${result.commandStatus}: ${result.reasonCodes.join(', ')}\n`;
}

const args = process.argv.slice(2);
if (args[0] === 'ui') {
  process.exitCode = await runTestUi(args.slice(1));
} else if (args[0] === 'test') {
  process.exitCode = await runTestSuite(args.slice(1));
} else if (args.includes('--help') || args.length === 0) {
  process.stdout.write(HELP);
} else {
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
  let result: CommandResult;
  try {
    const parsed = parse(args);
    const string = (key: string): string | undefined => typeof parsed.flags.get(key) === 'string' ? parsed.flags.get(key) as string : undefined;
    const options: CommandOptions = {
      scenario: { modulePath: string('config')!, ...(string('export') ? { exportName: string('export') } : {}) },
      signal: controller.signal,
      ...(string('campaign-dir') ? { campaignDir: string('campaign-dir') } : {}),
      capture: { output: parsed.flags.has('capture-output'), rawErrors: parsed.flags.has('capture-errors'), snapshots: parsed.flags.has('capture-snapshots') },
    };
    if (parsed.command === 'plan') result = await plan({ ...options, discover: parsed.flags.has('discover') });
    else if (parsed.command === 'replay') result = await replay({ ...options, caseId: parsed.caseId!, artifactDir: string('from')! });
    else result = await run({ ...options, ...(string('plan') ? { planPath: string('plan') } : {}),
      ...(string('regression-of') ? { regressionOf: { caseId: string('regression-of')!, artifactDir: string('from')! } } : {}) });
  } catch (error) {
    const command = args[0] === 'plan' ? 'plan' : args[0] === 'replay' ? 'replay' : 'run';
    // Argument parsing errors are intentionally generic; no raw user payloads
    // or error messages are emitted by the default reporter.
    const invalid = error instanceof Error && ['Expected plan, run or replay', 'Unexpected argument', 'Duplicate option',
      'Missing option value', 'Unknown option', 'Incompatible options'].includes(error.message);
    result = { schemaVersion: '1.0.0', command, commandStatus: 'FAILED', recommendedExitCode: invalid ? 2 : 4,
      reasonCodes: [invalid ? 'CONFIG_INVALID' : 'HARNESS_ERROR'] } as CommandResult;
  } finally {
    process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
  }
  if (args.includes('--json')) process.stdout.write(JSON.stringify(result) + '\n');
  else process.stdout.write(human(result));
  if (result.recommendedExitCode !== 0) process.stderr.write(JSON.stringify({schemaVersion:'1.0.0', kind:'diagnostic', command:result.command,
    commandStatus:result.commandStatus, reasonCodes:result.reasonCodes, recommendedExitCode:result.recommendedExitCode})+'\n');
  process.exitCode = result.recommendedExitCode;
}
