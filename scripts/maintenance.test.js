const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { performMaintenance } = require('./maintenance');

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albion-maintenance-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  return root;
}

function write(root, relativePath, contents = relativePath) {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
  return target;
}

function entries(root, relativePath) {
  const target = path.join(root, relativePath);
  return fs.existsSync(target) ? fs.readdirSync(target).sort() : [];
}

test('east rotation cannot move or clear west or Europe data', (t) => {
  const root = temporaryRoot(t);
  for (const server of ['west', 'eu', 'east']) {
    write(root, `daily/${server}/sample.json`, server);
  }

  performMaintenance({
    dataRoot: root,
    servers: ['east'],
    timestamp: '2026-06-15T23:00:00Z',
  });

  assert.equal(entries(root, 'daily/east').length, 0);
  assert.ok(fs.existsSync(path.join(root, 'archive/east/2026-06-15/sample.json')));
  assert.equal(fs.readFileSync(path.join(root, 'daily/west/sample.json'), 'utf8'), 'west');
  assert.equal(fs.readFileSync(path.join(root, 'daily/eu/sample.json'), 'utf8'), 'eu');
});

test('west and Europe rotation leaves east data untouched', (t) => {
  const root = temporaryRoot(t);
  for (const server of ['west', 'eu', 'east']) {
    write(root, `daily/${server}/sample.json`, server);
  }

  performMaintenance({
    dataRoot: root,
    servers: ['west', 'eu'],
    timestamp: '2026-06-15T10:00:00Z',
  });

  assert.equal(entries(root, 'daily/west').length, 0);
  assert.equal(entries(root, 'daily/eu').length, 0);
  assert.ok(fs.existsSync(path.join(root, 'archive/west/2026-06-15/sample.json')));
  assert.ok(fs.existsSync(path.join(root, 'archive/eu/2026-06-15/sample.json')));
  assert.equal(fs.readFileSync(path.join(root, 'daily/east/sample.json'), 'utf8'), 'east');
});

test('day three keeps only the final three dates of the prior month for selected servers', (t) => {
  const root = temporaryRoot(t);
  for (const server of ['west', 'eu', 'east']) {
    for (const date of ['2026-03-01', '2026-03-28', '2026-03-29', '2026-03-30', '2026-03-31']) {
      write(root, `archive/${server}/${date}/sample.json`);
    }
  }

  performMaintenance({
    dataRoot: root,
    servers: ['west', 'eu'],
    timestamp: '2026-04-03T10:00:00Z',
  });

  for (const server of ['west', 'eu']) {
    assert.deepEqual(entries(root, `archive/${server}`), [
      '2026-03-29',
      '2026-03-30',
      '2026-03-31',
    ]);
  }
  assert.equal(entries(root, 'archive/east').length, 5);
});

test('monthly prune handles February and does not affect the current month', (t) => {
  const root = temporaryRoot(t);
  for (const date of [
    '2028-02-01',
    '2028-02-27',
    '2028-02-28',
    '2028-02-29',
    '2028-03-01',
  ]) {
    write(root, `archive/east/${date}/sample.json`);
  }

  performMaintenance({
    dataRoot: root,
    servers: ['east'],
    timestamp: '2028-03-03T23:00:00Z',
  });

  assert.deepEqual(entries(root, 'archive/east'), [
    '2028-02-27',
    '2028-02-28',
    '2028-02-29',
    '2028-03-01',
  ]);
});

test('rotation is harmless when a server has no new daily data', (t) => {
  const root = temporaryRoot(t);
  fs.mkdirSync(path.join(root, 'archive/east/2026-06-15'), { recursive: true });
  fs.mkdirSync(path.join(root, 'daily/east'), { recursive: true });

  assert.doesNotThrow(() => performMaintenance({
    dataRoot: root,
    servers: ['east'],
    timestamp: '2026-06-15T23:00:00Z',
  }));
});

test('repeated rotation merges new data into an existing date archive', (t) => {
  const root = temporaryRoot(t);
  write(root, 'daily/east/item.json', JSON.stringify([
    {
      location: 'Bridgewatch',
      quality: 1,
      data: [{ timestamp: '2026-06-15T12:00:00', item_count: 2 }],
    },
  ]));
  write(root, 'archive/east/2026-06-15/item.json', JSON.stringify([
    {
      location: 'Brecilien',
      quality: 1,
      data: [{ timestamp: '2026-06-15T11:00:00', item_count: 1 }],
    },
  ]));
  write(root, 'daily/east/gold.json', JSON.stringify([
    { timestamp: '2026-06-15T12:00:00', price: 21 },
  ]));
  write(root, 'archive/east/2026-06-15/gold.json', JSON.stringify([
    { timestamp: '2026-06-15T11:00:00', price: 20 },
  ]));

  const result = performMaintenance({
    dataRoot: root,
    servers: ['east'],
    timestamp: '2026-06-15T23:00:00Z',
  });

  assert.equal(result.rotations[0].status, 'merged');
  assert.equal(entries(root, 'daily/east').length, 0);
  const mergedHistory = JSON.parse(fs.readFileSync(
    path.join(root, 'archive/east/2026-06-15/item.json'),
    'utf8',
  ));
  assert.deepEqual(
    mergedHistory.map((entry) => entry.location).sort(),
    ['Brecilien', 'Bridgewatch'],
  );
  assert.equal(
    JSON.parse(fs.readFileSync(
      path.join(root, 'archive/east/2026-06-15/gold.json'),
      'utf8',
    )).length,
    2,
  );
});

test('unknown servers are rejected before any filesystem change', (t) => {
  const root = temporaryRoot(t);
  assert.throws(
    () => performMaintenance({
      dataRoot: root,
      servers: ['east', 'invalid'],
      timestamp: '2026-06-15T23:00:00Z',
    }),
    /Unknown server/,
  );
  assert.equal(fs.existsSync(path.join(root, 'daily')), false);
});
