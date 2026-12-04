import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

test('Break runs an ordinary npm test suite and scopes faults to the selected tests', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'break-suite-consumer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL('./fixtures/suite-consumer', import.meta.url), directory, { recursive: true });
  const cli = process.env.BREAK_SUITE_CLI ?? resolve('dist/cli.js');
  const config = join(directory, 'break.fault.json');
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;

  function command(file: string, args: string[]) {
    const result = spawnSync(file, args, { cwd: directory, env, encoding: 'utf8', timeout: 90_000 });
    assert.ifError(result.error);
    return result;
  }
  async function wrap(tests: string[], operation = 'rename', path = 'order.tmp', suite: string[] = [], file?: string) {
    const code = operation === 'write' ? 'ENOSPC' : 'EIO';
    await writeFile(config, JSON.stringify({ tests, file,
      fault: { kind: 'before-error', operation, code, target: { path } } }));
    const args = suite.length ? ['--fault', config, '--', ...suite] : [];
    return command(process.execPath, [cli, 'test', ...args]);
  }

  const plain = command('npm', ['test']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.doesNotMatch(plain.stdout, /previous order preserved/);
  assert.match(plain.stdout, /back office saved normally/);

  const leaf = await wrap(['Checkout > save an order']);
  assert.equal(leaf.status, 0, leaf.stdout + leaf.stderr);
  assert.equal([...leaf.stderr.matchAll(/Break: applied/g)].length, 1);
  assert.match(leaf.stderr, /Checkout > save an order/);
  assert.doesNotMatch(leaf.stderr, /save a retry|back office/);
  assert.equal([...leaf.stdout.matchAll(/EIO: previous order preserved/g)].length, 1);
  assert.match(leaf.stdout, /back office saved normally/);

  const group = await wrap(['Checkout'], 'write');
  assert.equal(group.status, 0, group.stdout + group.stderr);
  assert.equal([...group.stderr.matchAll(/Break: applied/g)].length, 2);
  assert.match(group.stderr, /Checkout > save an order/);
  assert.match(group.stderr, /Checkout > save a retry/);
  assert.equal([...group.stdout.matchAll(/ENOSPC: previous order preserved/g)].length, 2);
  assert.match(group.stdout, /back office saved normally/);
  assert.match(group.stdout, /literal test name saved normally/);

  const parent = await wrap(['parent checkout'], 'write');
  assert.equal(parent.status, 0, parent.stdout + parent.stderr);
  assert.equal([...parent.stderr.matchAll(/Break: applied/g)].length, 1);
  assert.match(parent.stdout, /parent caught the fault in its own body/);
  assert.doesNotMatch(parent.stderr, /child checkout/);

  const partiallyMatched = await wrap(['Checkout > save an order', 'Missing test']);
  assert.equal(partiallyMatched.status, 3, partiallyMatched.stdout + partiallyMatched.stderr);
  assert.match(partiallyMatched.stderr, /Break: applied/);
  assert.match(partiallyMatched.stderr, /fault was never applied for "Missing test"/);

  const missingName = await wrap(['Missing test']);
  assert.equal(missingName.status, 3, missingName.stdout + missingName.stderr);
  assert.match(missingName.stderr, /fault was never applied/);
  const missingPath = await wrap(['Checkout'], 'rename', 'other.tmp');
  assert.equal(missingPath.status, 3, missingPath.stdout + missingPath.stderr);
  assert.match(missingPath.stderr, /fault was never applied/);
  const missingFile = await wrap(['Checkout'], 'rename', 'order.tmp', ['npm', 'test'], 'wrong.test.mjs');
  assert.equal(missingFile.status, 3, missingFile.stdout + missingFile.stderr);

  const invalid = await wrap(['Checkout'], 'sync');
  assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr);
  assert.doesNotMatch(invalid.stdout, /back office/);

  const failing = await wrap(['Checkout'], 'rename', 'order.tmp', [process.execPath, '-e', 'process.exit(7)']);
  assert.equal(failing.status, 7, failing.stdout + failing.stderr);
});
