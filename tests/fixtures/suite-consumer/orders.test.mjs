import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { saveOrder, saveOtherFile } from './orders.mjs';

beforeEach(async () => {
  await writeFile('order.tmp', 'fixture setup');
  await writeFile('order.json', 'previous order');
});

describe('Checkout', () => {
  test('can read a saved order', async () => {
    assert.equal(await readFile('order.json', 'utf8'), 'previous order');
  });
  for (const name of ['save an order', 'save a retry']) {
    test(name, async t => {
      await saveOtherFile();
      try {
        await saveOrder('new order');
        assert.equal(await readFile('order.json', 'utf8'), 'new order');
        t.diagnostic('saved normally');
      } catch (error) {
        assert.ok(['EIO', 'ENOSPC'].includes(error.code), String(error));
        assert.equal(await readFile('order.json', 'utf8'), 'previous order');
        // A second attempt exercises the exact same target after the first fault.
        await saveOrder('retried order');
        assert.equal(await readFile('order.json', 'utf8'), 'retried order');
        t.diagnostic(`${error.code}: previous order preserved`);
      }
    });
  }
});

test('back office saves the same file', async t => {
  await saveOrder('back office order');
  assert.equal(await readFile('order.json', 'utf8'), 'back office order');
  t.diagnostic('back office saved normally');
});

test('Checkout > unrelated literal name', async t => {
  await saveOrder('unrelated test');
  assert.equal(await readFile('order.json', 'utf8'), 'unrelated test');
  t.diagnostic('literal test name saved normally');
});

test('parent checkout', async t => {
  t.beforeEach(async () => { await writeFile('order.tmp', 'child context setup'); });
  beforeEach(async () => { await writeFile('order.tmp', 'child imported setup'); });
  await t.test('child checkout', async () => {
    await saveOrder('child order');
    assert.equal(await readFile('order.json', 'utf8'), 'child order');
  });
  try {
    await saveOrder('parent order');
  } catch (error) {
    assert.equal(error.code, 'ENOSPC');
    assert.equal(await readFile('order.json', 'utf8'), 'child order');
    t.diagnostic('parent caught the fault in its own body');
  }
});

describe('Shared name', () => {
  test('group member', async t => {
    await saveOrder('group version');
    assert.equal(await readFile('order.json', 'utf8'), 'group version');
    t.diagnostic('shared group ran normally');
  });
});
test('Shared name', async () => { await saveOrder('single test version'); });
test('Duplicate name', () => {});
test('Duplicate name', () => {});
