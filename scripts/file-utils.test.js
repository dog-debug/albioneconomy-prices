const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { writeJsonAtomicSync } = require('./file-utils');

test('atomic JSON replacement writes a complete document', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albion-json-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const target = path.join(root, 'data.json');
  fs.writeFileSync(target, '{"old":true}');

  writeJsonAtomicSync(target, { new: true, entries: [1, 2, 3] }, { pretty: true });

  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), {
    new: true,
    entries: [1, 2, 3],
  });
  assert.deepEqual(fs.readdirSync(root), ['data.json']);
});

test('serialization failure leaves the original JSON untouched', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albion-json-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const target = path.join(root, 'data.json');
  fs.writeFileSync(target, '{"old":true}');
  const circular = {};
  circular.self = circular;

  assert.throws(() => writeJsonAtomicSync(target, circular), /circular/i);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"old":true}');
  assert.deepEqual(fs.readdirSync(root), ['data.json']);
});
