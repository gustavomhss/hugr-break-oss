import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

test('the local window discovers an ordinary suite and runs the fault dropped on a group or test', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'break-ui-consumer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL('./fixtures/suite-consumer', import.meta.url), directory, { recursive: true });
  const cli = process.env.BREAK_SUITE_CLI ?? resolve('dist/cli.js');
  const env = { ...process.env, PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) };
  const child = spawn(process.execPath, [cli, 'ui', '--no-open'], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  t.after(async () => { child.kill('SIGTERM'); await closed; });
  const lines = createInterface({ input: child.stdout });
  t.after(() => lines.close());
  const [line] = await Promise.race([
    once(lines, 'line'),
    closed.then((): never => { throw new Error('The local Break window exited before startup.'); }),
  ]);
  const address = new URL(String(line).replace('HuGR Break · ', ''));
  assert.equal(address.hostname, '127.0.0.1');

  const denied = await fetch(address.origin + '/');
  assert.equal(denied.status, 404);

  const page = await fetch(address);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.match(await page.text(), /Load tests/);

  function post(route: string, value: unknown, origin = address.origin, action = randomUUID()) {
    return fetch(new URL(route, address), { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Break-Action': action }, body: JSON.stringify(value) });
  }

  assert.equal((await post('discover', {}, 'https://example.net')).status, 403);
  assert.equal((await post('run', { test: 0, preset: 'disk' })).status, 409);

  const found = await post('discover', {});
  assert.equal(found.status, 200);
  const discovery = await found.json();
  assert.equal(discovery.code, 0, discovery.output);
  const { revision } = discovery;
  const entries = discovery.entries as Array<{ names: string[]; kind: string; id: number; duplicate: boolean }>;
  assert.ok(entries.some(entry => entry.names[0] === 'Checkout > unrelated literal name'));
  assert.ok(entries.some(entry => entry.names.join(' / ') === 'parent checkout / child checkout'));
  const group = entries.find(entry => entry.kind === 'suite' && entry.names.join() === 'Checkout');
  const leaf = entries.find(entry => entry.names.join(' / ') === 'Checkout / save an order');
  assert.ok(group);
  assert.ok(leaf);

  const duplicate = entries.find(entry => entry.names.join() === 'Duplicate name');
  assert.ok(duplicate?.duplicate);
  assert.equal((await post('run', { test: duplicate.id, preset: 'disk', revision })).status, 400);
  assert.equal((await post('run', { test: group.id, preset: 'disk', revision: revision - 1 })).status, 409);

  const dropped = await post('run', { test: group.id, preset: 'disk', revision });
  assert.equal(dropped.status, 200);
  const disk = await dropped.json();
  assert.equal(disk.code, 1, disk.output);
  assert.equal(disk.missed, false);
  assert.equal(disk.attempted, 3);
  assert.deepEqual(disk.hits.map((hit: { test: string }) => hit.test).sort(),
    ['Checkout > save a retry', 'Checkout > save an order']);
  assert.ok(disk.hits.every((hit: { path: string }) => hit.path === 'other.json'));
  assert.match(disk.output, /back office saved normally/);

  const response = await post('run', { test: leaf.id, preset: 'rename', revision, target: 'order.tmp' });
  assert.equal(response.status, 200);
  const rename = await response.json();
  assert.equal(rename.code, 0, rename.output);
  assert.equal(rename.missed, false);
  assert.deepEqual(rename.hits, [{ test: 'Checkout > save an order', path: 'order.tmp' }]);
  assert.match(rename.output, /EIO: previous order preserved/);
  assert.match(rename.output, /back office saved normally/);

  const namedTest = entries.find(entry => entry.names.join() === 'Shared name' && entry.kind === 'test');
  assert.ok(namedTest);
  const namedGroup = entries.find(entry => entry.names.join() === 'Shared name' && entry.kind === 'suite');
  const member = entries.find(entry => entry.names.join(' > ') === 'Shared name > group member');
  assert.ok(namedGroup && member && namedGroup.id < member.id && member.id < namedTest.id);
  const sameName = await post('run', { test: namedTest.id, preset: 'disk', revision });
  assert.equal(sameName.status, 200);
  const single = await sameName.json();
  assert.equal(single.code, 1, single.output);
  assert.deepEqual(single.hits, [{ test: 'Shared name', path: 'order.tmp' }]);
  assert.match(single.output, /shared group ran normally/);

  assert.equal((await post('rule', { test: leaf.id, preset: 'rename', revision, target: '../order.tmp' })).status, 400);
  const exported = await post('rule', { test: leaf.id, preset: 'rename', revision, target: './order.tmp' });
  assert.equal(exported.status, 200);
  const rule = await exported.json();
  assert.deepEqual(rule.selection, { file: 'orders.test.mjs', names: ['Checkout', 'save an order'], kinds: ['suite', 'test'] });
  assert.deepEqual(rule.fault.target, { path: 'order.tmp' });
  await writeFile(join(directory, 'break.fault.json'), JSON.stringify(rule));
  const replay = spawn(process.execPath, [cli, 'test'], { cwd: directory, env });
  let replayOutput = '';
  for (const stream of [replay.stdout, replay.stderr]) {
    stream.setEncoding('utf8').on('data', text => { replayOutput += text; });
  }
  const [replayCode] = await once(replay, 'close');
  assert.equal(replayCode, 0, replayOutput);
  assert.equal([...replayOutput.matchAll(/Break: applied/g)].length, 1);
  assert.match(replayOutput, /Checkout > save an order/);

  await writeFile(join(directory, 'package.json'), JSON.stringify({ scripts: { test: 'node stall.mjs' } }));
  await writeFile(join(directory, 'sidecar.cjs'), `
    const { renameSync, writeFileSync } = require('node:fs');
    process.on('SIGINT', () => {});
    let count = 0;
    const beat = () => {
      writeFileSync('heartbeat.tmp', process.pid + ':' + count++);
      renameSync('heartbeat.tmp', 'heartbeat');
    };
    beat();
    setInterval(beat, 40);
  `);
  await writeFile(join(directory, 'stall.mjs'), `
    import { spawn } from 'node:child_process';
    import { existsSync } from 'node:fs';
    spawn(process.execPath, ['sidecar.cjs'], { stdio: 'ignore' }).unref();
    while (!existsSync('heartbeat')) await new Promise(resolve => setTimeout(resolve, 20));
    console.log('live-cancellation-marker');
    setInterval(() => {}, 1000);
  `);
  const action = randomUUID();
  const progressFor = (id: string) => fetch(new URL('progress', address), { headers: { 'X-Break-Action': id } });
  const pending = post('discover', {}, undefined, action);
  try {
    const until = Date.now() + 15_000;
    let observed = false;
    while (Date.now() < until) {
      const progress = await (await progressFor(action)).json();
      if (progress.running && progress.output.includes('live-cancellation-marker')) {
        observed = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(observed, true, 'running output never reached the local window');
    assert.equal((await post('cancel', {}, 'https://example.net', action)).status, 403);
    assert.deepEqual(await (await post('cancel', {})).json(), { stopping: false });
    assert.deepEqual(await (await progressFor(randomUUID())).json(), { output: '', running: false });
  } finally {
    assert.deepEqual(await (await post('cancel', {}, undefined, action)).json(), { stopping: true });
  }
  const cancelled = await (await pending).json();
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.code, 130);
  assert.match(cancelled.output, /live-cancellation-marker/);
  assert.equal(cancelled.revision, revision, 'a cancelled reload replaced the previous discovery');
  assert.equal((await (await progressFor(action)).json()).running, false);
  const heartbeat = join(directory, 'heartbeat');
  const stoppedAt = await readFile(heartbeat, 'utf8');
  await new Promise(resolve => setTimeout(resolve, 220));
  const latest = await readFile(heartbeat, 'utf8');
  const sidecar = latest.match(/^([1-9]\d*):\d+$/);
  if (latest !== stoppedAt && sidecar) process.kill(Number(sidecar[1]), 'SIGKILL');
  assert.equal(latest, stoppedAt, 'a cancelled suite left its fixture service running');
});
