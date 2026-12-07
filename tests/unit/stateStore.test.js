'use strict';

require('../helpers/env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { StateStore } = require('../../tracker/stateStore');
const { tmpDir } = require('../helpers/harness');

test('missing state file seeds from the factory', () => {
  const dir = tmpDir('p2p-store-');
  const store = new StateStore(path.join(dir, 'state.json'));
  const state = store.load(() => ({ hello: 'world' }));
  assert.deepEqual(state, { hello: 'world' });
});

test('save writes an atomic, parseable JSON file with no temp leftovers', async () => {
  const dir = tmpDir('p2p-store-');
  const file = path.join(dir, 'nested', 'state.json');
  const store = new StateStore(file);
  store.load(() => ({ counter: 0 }));
  store.state.counter = 7;
  await store.save();
  await store.flush();

  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.counter, 7);
  const leftovers = fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('serialized write queue never loses an update', async () => {
  const dir = tmpDir('p2p-store-');
  const file = path.join(dir, 'state.json');
  const store = new StateStore(file);
  store.load(() => ({ counter: 0, history: [] }));

  const writes = [];
  for (let i = 0; i < 25; i += 1) {
    store.state.counter += 1;
    store.state.history.push(i);
    writes.push(store.save());
  }
  await Promise.all(writes);
  await store.flush();

  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.counter, 25);
  assert.equal(parsed.history.length, 25);
  assert.equal(store.writes, 25);
  assert.equal(store.lastError, null);
});

test('pick() keeps runtime-only fields out of the persisted file', async () => {
  const dir = tmpDir('p2p-store-');
  const file = path.join(dir, 'state.json');
  const store = new StateStore(file, {
    pick: (state) => ({ version: state.version, counters: state.counters }),
  });
  store.load(() => ({ version: 4, counters: { a: 1 }, packets: [1, 2, 3], logs: ['x'] }));
  await store.save();
  await store.flush();

  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(parsed).sort(), ['counters', 'version']);
  assert.equal(parsed.packets, undefined);
});

test('corrupt state file falls back to the factory instead of crashing', () => {
  const dir = tmpDir('p2p-store-');
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{ this is not json');
  const store = new StateStore(file);
  const state = store.load(() => ({ recovered: true }));
  assert.deepEqual(state, { recovered: true });
});
