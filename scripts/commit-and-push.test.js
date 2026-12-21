const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runPublisher(cwd, script) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, 'east'], {
      cwd,
      env: { ...process.env, GITHUB_REF_NAME: 'main' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`Publisher exited ${code}\n${stdout}\n${stderr}`));
      }
    });
  });
}

test('concurrent publishers rebase and preserve separate server files', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albion-publish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const remote = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  const final = path.join(root, 'final');
  const script = path.join(__dirname, 'commit-and-push.js');

  git(root, ['init', '--bare', '--initial-branch=main', remote]);
  git(root, ['clone', remote, seed]);
  git(seed, ['config', 'user.name', 'test']);
  git(seed, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(seed, 'README'), 'seed');
  fs.copyFileSync(path.join(__dirname, '..', '.gitignore'), path.join(seed, '.gitignore'));
  git(seed, ['add', 'README', '.gitignore']);
  git(seed, ['commit', '-m', 'seed']);
  git(seed, ['push', 'origin', 'main']);
  git(root, ['clone', remote, first]);
  git(root, ['clone', remote, second]);

  fs.mkdirSync(path.join(first, 'albion prices/daily/east'), { recursive: true });
  fs.mkdirSync(path.join(second, 'albion prices/daily/east'), { recursive: true });
  fs.writeFileSync(path.join(first, 'albion prices/daily/east/first.json'), 'first');
  fs.writeFileSync(path.join(second, 'albion prices/daily/east/second.json'), 'second');
  fs.writeFileSync(
    path.join(first, 'albion prices/daily/east/.first.json.123.456.tmp'),
    '{"partial":',
  );

  await Promise.all([
    runPublisher(first, script),
    runPublisher(second, script),
  ]);

  git(root, ['clone', remote, final]);
  assert.equal(
    fs.readFileSync(path.join(final, 'albion prices/daily/east/first.json'), 'utf8'),
    'first',
  );
  assert.equal(
    fs.readFileSync(path.join(final, 'albion prices/daily/east/second.json'), 'utf8'),
    'second',
  );
  assert.equal(
    fs.existsSync(path.join(
      final,
      'albion prices/daily/east/.first.json.123.456.tmp',
    )),
    false,
  );
  const commits = git(final, ['log', '--format=%s']);
  assert.match(commits, /\[east\] data:/);
});

test('publisher succeeds without creating an archive directory', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albion-publish-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const remote = path.join(root, 'remote.git');
  const checkout = path.join(root, 'checkout');
  const script = path.join(__dirname, 'commit-and-push.js');

  git(root, ['init', '--bare', '--initial-branch=main', remote]);
  git(root, ['clone', remote, checkout]);
  git(checkout, ['config', 'user.name', 'test']);
  git(checkout, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(checkout, 'README'), 'seed');
  fs.copyFileSync(path.join(__dirname, '..', '.gitignore'), path.join(checkout, '.gitignore'));
  git(checkout, ['add', 'README', '.gitignore']);
  git(checkout, ['commit', '-m', 'seed']);
  git(checkout, ['push', 'origin', 'main']);

  fs.mkdirSync(path.join(checkout, 'albion prices/daily/east'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'albion prices/daily/east/item.json'), 'item');
  await runPublisher(checkout, script);

  assert.equal(
    fs.existsSync(path.join(checkout, 'albion prices/archive/east')),
    false,
  );
});
