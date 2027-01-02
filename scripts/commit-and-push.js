#!/usr/bin/env node
const { spawnSync } = require('child_process');
const fs = require('fs');

const VALID_SERVERS = new Set(['west', 'eu', 'east']);
const MAX_PUSH_ATTEMPTS = 5;

function runGit(args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
  });

  if (result.error) {
    throw result.error;
  }
  return result;
}

function requireGitSuccess(result, operation) {
  if (result.status !== 0) {
    throw new Error(`${operation} failed with exit code ${result.status}`);
  }
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function parseServers(argv) {
  const servers = [...new Set(argv)];
  if (servers.length === 0) {
    throw new Error('At least one server is required: west, eu, or east');
  }
  for (const server of servers) {
    if (!VALID_SERVERS.has(server)) {
      throw new Error(`Unknown server "${server}". Expected west, eu, or east`);
    }
  }
  return servers;
}

function branchName() {
  const configured = process.env.GITHUB_REF_NAME;
  if (configured) {
    return configured;
  }

  const result = runGit(['branch', '--show-current'], { capture: true });
  const branch = result.stdout.trim();
  if (result.status !== 0 || !branch) {
    throw new Error('Unable to determine the branch to push');
  }
  return branch;
}

async function main() {
  const servers = parseServers(process.argv.slice(2));
  const kind = process.env.COMMIT_KIND || 'data';
  const timestamp = new Date().toISOString();

  requireGitSuccess(
    runGit(['config', 'user.name', 'github-actions'], { capture: true }),
    'Setting Git user name',
  );
  requireGitSuccess(
    runGit(['config', 'user.email', 'github-actions@github.com'], { capture: true }),
    'Setting Git user email',
  );

  const paths = servers.flatMap((server) => [
    `albion prices/daily/${server}`,
    `albion prices/archive/${server}`,
  ]).filter((candidate) => fs.existsSync(candidate));
  if (paths.length === 0) {
    console.log('No data paths to publish');
    return;
  }
  const addResult = runGit(['add', '--all', '--', ...paths]);
  if (addResult.status !== 0) {
    throw new Error('Failed to stage Albion data');
  }

  const staged = runGit(['diff', '--cached', '--quiet'], { capture: true });
  if (staged.status === 0) {
    console.log('No data changes to publish');
    return;
  }
  if (staged.status !== 1) {
    throw new Error('Unable to inspect staged data changes');
  }

  const commit = runGit([
    'commit',
    '-m',
    `[${servers.join(',')}] ${kind}: ${timestamp}`,
  ]);
  if (commit.status !== 0) {
    throw new Error('Failed to commit Albion data');
  }

  const branch = branchName();
  for (let attempt = 1; attempt <= MAX_PUSH_ATTEMPTS; attempt++) {
    const push = runGit(['push', 'origin', `HEAD:${branch}`], { capture: true });
    if (push.status === 0) {
      process.stdout.write(push.stdout);
      console.log(`Published ${kind} data on attempt ${attempt}`);
      return;
    }

    process.stderr.write(push.stderr);
    if (attempt === MAX_PUSH_ATTEMPTS) {
      throw new Error(`Failed to push after ${MAX_PUSH_ATTEMPTS} attempts`);
    }

    const pushOutput = `${push.stdout}\n${push.stderr}`;
    if (/rejected|fetch first|not been integrated/i.test(pushOutput)) {
      const rebase = runGit(['pull', '--rebase', 'origin', branch], { capture: true });
      if (rebase.status !== 0) {
        process.stderr.write(rebase.stderr);
        const rebaseOutput = `${rebase.stdout}\n${rebase.stderr}`;
        runGit(['rebase', '--abort'], { capture: true });
        if (/conflict|could not apply/i.test(rebaseOutput)) {
          throw new Error('Remote data changed in the same path and could not be rebased');
        }
        throw new Error(`Unable to reconcile with origin/${branch}; no stale push was attempted`);
      } else {
        process.stdout.write(rebase.stdout);
      }
    }
    sleep(1000 * attempt);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
