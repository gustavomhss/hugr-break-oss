import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BreakError } from '../src/core.js';
import { collectInputIdentity } from '../src/identity.js';
import type { Inputs, ScenarioRef } from '../src/types.js';

const ENV_KEY = 'BREAK_IDENTITY_TEST_DECLARED_8D9A2';
const UNDECLARED_KEY = 'BREAK_IDENTITY_TEST_HIDDEN_8D9A2';
const isConfig = (error: unknown): boolean => error instanceof BreakError && error.reason === 'CONFIG_INVALID';

async function fixture(t: TestContext): Promise<{ root: string; inputs: Inputs; scenario: ScenarioRef }> {
  const root = await mkdtemp(path.join(tmpdir(), 'break-input-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'scenarios/case.mjs': 'throw new Error("IDENTITY_MUST_NOT_IMPORT_PROJECT");',
    'oracles/check.mjs': 'export const check = value => value === 1;',
    'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
    'src/app.ts': 'export const application = 1;',
    'src/nested/store.ts': 'export const store = 1;',
    'src/ignored/file.ts': 'ignored input',
    'src/not-selected.js': 'not selected',
    'fixtures/seed.json': '{"value":1}',
    'hidden.txt': 'UNDECLARED_FILE_SENTINEL',
  };
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(root, ...name.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  return {
    root,
    inputs: {
      projectRoot: '..', include: ['src/**/*.ts', 'fixtures/*.json'], exclude: ['src/ignored/**'],
      oracleFiles: ['oracles/check.mjs'], lockfiles: ['package-lock.json'],
    },
    scenario: { modulePath: path.join(root, 'scenarios/case.mjs') },
  };
}

test('collects only declared files plus required scenario/oracle/lockfile without imports', async (t) => {
  const { root, inputs, scenario } = await fixture(t);
  const identity = await collectInputIdentity(inputs, scenario);
  assert.deepEqual(identity.files.map((file) => file.path), [
    'fixtures/seed.json', 'oracles/check.mjs', 'package-lock.json', 'scenarios/case.mjs', 'src/app.ts', 'src/nested/store.ts',
  ]);
  assert.equal(JSON.stringify(identity).includes(root), false);
  assert.equal(JSON.stringify(identity).includes('UNDECLARED_FILE_SENTINEL'), false);
  assert.equal(JSON.stringify(identity).includes('IDENTITY_MUST_NOT_IMPORT_PROJECT'), false);
  assert.ok(identity.files.every((file) => /^[a-f0-9]{64}$/.test(file.sha256)));
});

test('identity is invariant to relocation, declaration order and volatile file timestamps', async (t) => {
  const first = await fixture(t);
  const second = await fixture(t);
  const one = await collectInputIdentity(first.inputs, first.scenario);
  await utimes(path.join(second.root, 'src/app.ts'), new Date(1_000), new Date(1_000));
  const two = await collectInputIdentity({ ...second.inputs, include: [...second.inputs.include].reverse() }, second.scenario);
  assert.deepEqual(two, one);
  const named = await collectInputIdentity(first.inputs, { ...first.scenario, exportName: 'namedScenario' });
  assert.notEqual(named.inputDigest, one.inputDigest);
  assert.equal(named.oracleDigest, one.oracleDigest);
});

test('implementation content changes input identity while independent oracle remains stable', async (t) => {
  const f = await fixture(t);
  const before = await collectInputIdentity(f.inputs, f.scenario);
  await writeFile(path.join(f.root, 'src/app.ts'), 'export const application = 2;');
  const after = await collectInputIdentity(f.inputs, f.scenario);
  assert.notEqual(after.inputDigest, before.inputDigest);
  assert.equal(after.oracleDigest, before.oracleDigest);
  assert.notEqual(after.files.find((file) => file.path === 'src/app.ts')!.sha256,
    before.files.find((file) => file.path === 'src/app.ts')!.sha256);
});

test('oracle and lockfile mutations change oracle identity as well as input identity', async (t) => {
  for (const file of ['oracles/check.mjs', 'package-lock.json']) {
    const f = await fixture(t);
    const before = await collectInputIdentity(f.inputs, f.scenario);
    await writeFile(path.join(f.root, file), 'changed declared contents');
    const after = await collectInputIdentity(f.inputs, f.scenario);
    assert.notEqual(after.inputDigest, before.inputDigest);
    assert.notEqual(after.oracleDigest, before.oracleDigest);
  }
});

test('selection detects added/deleted declared files and ignores excluded or hidden contents', async (t) => {
  const f = await fixture(t);
  const before = await collectInputIdentity(f.inputs, f.scenario);
  await writeFile(path.join(f.root, 'src/ignored/file.ts'), 'changed excluded contents');
  await writeFile(path.join(f.root, 'hidden.txt'), 'changed hidden contents');
  assert.deepEqual(await collectInputIdentity(f.inputs, f.scenario), before);
  await writeFile(path.join(f.root, 'src/added.ts'), 'new declared file');
  const added = await collectInputIdentity(f.inputs, f.scenario);
  assert.notEqual(added.inputDigest, before.inputDigest);
  await rm(path.join(f.root, 'src/added.ts'));
  assert.deepEqual(await collectInputIdentity(f.inputs, f.scenario), before);
});

test('environment records only declared name, presence and digest; absent differs from empty', async (t) => {
  const old = process.env[ENV_KEY];
  const hiddenOld = process.env[UNDECLARED_KEY];
  t.after(() => {
    if (old === undefined) delete process.env[ENV_KEY]; else process.env[ENV_KEY] = old;
    if (hiddenOld === undefined) delete process.env[UNDECLARED_KEY]; else process.env[UNDECLARED_KEY] = hiddenOld;
  });
  const f = await fixture(t);
  const inputs = { ...f.inputs, envKeys: [ENV_KEY] };
  delete process.env[ENV_KEY];
  const absent = await collectInputIdentity(inputs, f.scenario);
  process.env[ENV_KEY] = '';
  const empty = await collectInputIdentity(inputs, f.scenario);
  process.env[ENV_KEY] = 'DECLARED_VALUE_SECRET_SENTINEL';
  process.env[UNDECLARED_KEY] = 'HIDDEN_VALUE_SECRET_SENTINEL';
  const present = await collectInputIdentity(inputs, f.scenario);
  assert.equal(absent.env[0]!.present, false);
  assert.equal(empty.env[0]!.present, true);
  assert.notEqual(absent.env[0]!.digest, empty.env[0]!.digest);
  assert.notEqual(empty.inputDigest, present.inputDigest);
  assert.notEqual(empty.oracleDigest, present.oracleDigest);
  assert.deepEqual(Object.keys(present.env[0]!).sort(), ['digest', 'name', 'present']);
  assert.equal(JSON.stringify(present).includes('SECRET_SENTINEL'), false);
  assert.equal(JSON.stringify(present).includes(UNDECLARED_KEY), false);
});

test('required files cannot be excluded directly, by glob, or by an excluded ancestor', async (t) => {
  const f = await fixture(t);
  for (const exclusion of ['scenarios/case.mjs', 'scenarios/**', 'oracles', '**/check.mjs', 'package-lock.*']) {
    await assert.rejects(collectInputIdentity({ ...f.inputs, exclude: [exclusion] }, f.scenario), isConfig);
  }
  await rm(path.join(f.root, 'package-lock.json'));
  await assert.rejects(collectInputIdentity(f.inputs, f.scenario), isConfig);
});

test('scenario must remain inside the resolved project root and references are strict', async (t) => {
  const f = await fixture(t);
  await assert.rejects(collectInputIdentity({ ...f.inputs, projectRoot: '../src' }, f.scenario), isConfig);
  await assert.rejects(collectInputIdentity(f.inputs, { ...f.scenario, exportName: '' }), isConfig);
  await assert.rejects(collectInputIdentity(f.inputs, { ...f.scenario, extra: true } as ScenarioRef), isConfig);
});

test('symlink inputs, linked directories and hardlinked files are refused', async (t) => {
  for (const kind of ['file-symlink', 'directory-symlink', 'hardlink']) {
    const f = await fixture(t);
    const outside = await mkdtemp(path.join(tmpdir(), 'break-outside-input-'));
    t.after(() => rm(outside, { recursive: true, force: true }));
    const target = path.join(outside, 'canary.ts');
    await writeFile(target, 'EXTERNAL_CANARY');
    if (kind === 'file-symlink') await symlink(target, path.join(f.root, 'src/linked.ts'));
    if (kind === 'directory-symlink') await symlink(outside, path.join(f.root, 'src/linked'));
    if (kind === 'hardlink') await link(target, path.join(f.root, 'src/linked.ts'));
    await assert.rejects(collectInputIdentity(f.inputs, f.scenario), isConfig);
    assert.equal(await readFile(target, 'utf8'), 'EXTERNAL_CANARY');
  }
});

test('a symlink project root is refused, while an explicitly excluded link is not followed', async (t) => {
  const f = await fixture(t);
  const aliases = await mkdtemp(path.join(tmpdir(), 'break-input-alias-'));
  t.after(() => rm(aliases, { recursive: true, force: true }));
  await symlink(f.root, path.join(aliases, 'project'));
  await assert.rejects(collectInputIdentity(f.inputs, { modulePath: path.join(aliases, 'project/scenarios/case.mjs') }), isConfig);
  const before = await collectInputIdentity(f.inputs, f.scenario);
  await symlink('/does-not-exist', path.join(f.root, 'src/ignored/linked.ts'));
  assert.deepEqual(await collectInputIdentity(f.inputs, f.scenario), before);
});

test('glob ** handles zero segments and ? matches one Unicode code point', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'src/😀.ts'), 'unicode file');
  const result = await collectInputIdentity({ ...f.inputs, include: ['src/**/?.ts'] }, f.scenario);
  assert.ok(result.files.some((file) => file.path === 'src/😀.ts'));
  assert.equal(result.files.some((file) => file.path === 'src/app.ts'), false);
});

test('unsafe or non-UTF-8 selected path names are rejected', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'src/bad\\name.ts'), 'bad path');
  await assert.rejects(collectInputIdentity(f.inputs, f.scenario), isConfig);
  await rm(path.join(f.root, 'src/bad\\name.ts'));
  const invalidName = Buffer.concat([Buffer.from(path.join(f.root, 'src/')), Buffer.from([0xff]), Buffer.from('.ts')]);
  await writeFile(invalidName, 'invalid UTF-8');
  await assert.rejects(collectInputIdentity(f.inputs, f.scenario), isConfig);
});

test('pre-abort and expired deadlines stop before touching an unavailable root', async () => {
  const controller = new AbortController();
  controller.abort();
  const inputs: Inputs = { projectRoot: '.', include: ['*.mjs'], oracleFiles: ['missing.mjs'], lockfiles: ['package-lock.json'] };
  const scenario = { modulePath: '/does-not-exist-break-input/missing.mjs' };
  await assert.rejects(collectInputIdentity(inputs, scenario, { signal: controller.signal }),
    (error: unknown) => error instanceof BreakError && error.reason === 'CANCELLED');
  await assert.rejects(collectInputIdentity(inputs, scenario, { deadline: 0 }),
    (error: unknown) => error instanceof BreakError && error.reason === 'BUDGET_EXCEEDED');
});

test('abort during an awaited collection stops it and a later collection remains usable', async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  const pending = collectInputIdentity(f.inputs, f.scenario, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (error: unknown) => error instanceof BreakError && error.reason === 'CANCELLED');
  assert.ok((await collectInputIdentity(f.inputs, f.scenario)).files.length > 0);
});
