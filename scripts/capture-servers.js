#!/usr/bin/env node
const { spawn } = require('child_process');
const path = require('path');

const SERVERS = Object.freeze({
  west: 'https://west.albion-online-data.com',
  eu: 'https://europe.albion-online-data.com',
  east: 'https://east.albion-online-data.com',
});

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseServers(argv) {
  const servers = [...new Set(argv)];
  if (servers.length === 0) {
    throw new Error('At least one server is required: west, eu, or east');
  }

  for (const server of servers) {
    if (!Object.hasOwn(SERVERS, server)) {
      throw new Error(`Unknown server "${server}". Expected west, eu, or east`);
    }
  }

  return servers;
}

function run(script, serverName) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, script)], {
      env: {
        ...process.env,
        SERVER_NAME: serverName,
        SERVER_URL: SERVERS[serverName],
        CONCURRENCY: String(parsePositiveInt(process.env.CONCURRENCY, 3)),
        MAX_RETRIES: String(parsePositiveInt(process.env.MAX_RETRIES, 4)),
      },
      stdio: 'inherit',
    });

    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(
        `${serverName} ${script} failed with ${signal ? `signal ${signal}` : `exit code ${code}`}`,
      ));
    });
  });
}

async function main() {
  const servers = parseServers(process.argv.slice(2));
  console.log(`Starting capture for: ${servers.join(', ')}`);

  const tasks = servers.flatMap((server) => [
    run('capture-history-prices.js', server),
    run('capture-gold.js', server),
  ]);
  const results = await Promise.allSettled(tasks);
  const failures = results.filter((result) => result.status === 'rejected');

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(failure.reason.message);
    }
    throw new Error(`${failures.length} capture operation(s) failed`);
  }

  console.log(`Capture complete for: ${servers.join(', ')}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
