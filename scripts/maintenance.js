#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('./file-utils');

const VALID_SERVERS = new Set(['west', 'eu', 'east']);
const DATE_DIRECTORY = /^\d{4}-\d{2}-\d{2}$/;

function requireServers(servers) {
  const unique = [...new Set(servers)];
  if (unique.length === 0) {
    throw new Error('At least one server is required: west, eu, or east');
  }
  for (const server of unique) {
    if (!VALID_SERVERS.has(server)) {
      throw new Error(`Unknown server "${server}". Expected west, eu, or east`);
    }
  }
  return unique;
}

function requireTimestamp(timestamp) {
  const date = timestamp ? new Date(timestamp) : new Date();
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid maintenance timestamp: ${timestamp}`);
  }
  return date;
}

function mergeHistoryArrays(existing, incoming) {
  const merged = existing.map((entry) => ({
    ...entry,
    data: Array.isArray(entry.data) ? [...entry.data] : entry.data,
  }));
  const byCityQuality = new Map(
    merged.map((entry) => [
      `${entry.location || entry.city || ''}|${entry.quality}`,
      entry,
    ]),
  );

  for (const entry of incoming) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.data)) {
      throw new Error('Unsupported history entry format during archive merge');
    }
    const key = `${entry.location || entry.city || ''}|${entry.quality}`;
    let target = byCityQuality.get(key);
    if (!target) {
      target = { ...entry, data: [] };
      merged.push(target);
      byCityQuality.set(key, target);
    }
    const timestamps = new Set(target.data.map((point) => point.timestamp));
    for (const point of entry.data) {
      if (!timestamps.has(point.timestamp)) {
        target.data.push(point);
        timestamps.add(point.timestamp);
      }
    }
  }

  return merged;
}

function mergeUniqueTimestampArrays(existing, incoming) {
  const merged = [...existing];
  const timestamps = new Set(existing.map((entry) => entry.timestamp));
  for (const entry of incoming) {
    if (!entry || typeof entry !== 'object' || !entry.timestamp) {
      throw new Error('Unsupported timestamped entry format during archive merge');
    }
    if (!timestamps.has(entry.timestamp)) {
      merged.push(entry);
      timestamps.add(entry.timestamp);
    }
  }
  return merged;
}

function mergeJsonDocuments(existing, incoming) {
  if (Array.isArray(existing) && Array.isArray(incoming)) {
    const historyShapes = [...existing, ...incoming]
      .every((entry) => entry
        && typeof entry === 'object'
        && Array.isArray(entry.data)
        && entry.quality !== undefined);
    return historyShapes
      ? mergeHistoryArrays(existing, incoming)
      : mergeUniqueTimestampArrays(existing, incoming);
  }

  if (existing
    && incoming
    && typeof existing === 'object'
    && typeof incoming === 'object'
    && Array.isArray(existing.runs)
    && Array.isArray(incoming.runs)) {
    const runs = mergeUniqueTimestampArrays(existing.runs, incoming.runs);
    return {
      ...existing,
      lastUpdate: [existing.lastUpdate, incoming.lastUpdate]
        .filter(Boolean)
        .sort()
        .at(-1),
      runs: runs.slice(-200),
    };
  }

  throw new Error('Cannot merge incompatible archive JSON documents');
}

function mergeServerDirectories(source, destination) {
  const operations = [];
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);

    if (!fs.existsSync(destinationPath)) {
      operations.push({ type: 'rename', sourcePath, destinationPath });
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      throw new Error(`Cannot merge existing archive entry: ${destinationPath}`);
    }

    const existing = JSON.parse(fs.readFileSync(destinationPath, 'utf8'));
    const incoming = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
    operations.push({
      type: 'write',
      sourcePath,
      destinationPath,
      value: mergeJsonDocuments(existing, incoming),
    });
  }

  for (const operation of operations) {
    if (operation.type === 'rename') {
      fs.renameSync(operation.sourcePath, operation.destinationPath);
    } else {
      writeJsonAtomicSync(operation.destinationPath, operation.value, { pretty: true });
      fs.unlinkSync(operation.sourcePath);
    }
  }
  fs.rmSync(source, { recursive: true });
}

function rotateServer(dataRoot, server, date) {
  const dailyRoot = path.join(dataRoot, 'daily');
  const source = path.join(dailyRoot, server);
  const dateName = date.toISOString().slice(0, 10);
  const archiveRoot = path.join(dataRoot, 'archive', server);
  const destination = path.join(archiveRoot, dateName);

  fs.mkdirSync(dailyRoot, { recursive: true });
  if (!fs.existsSync(source)) {
    fs.mkdirSync(source, { recursive: true });
    return { server, status: 'empty', destination };
  }

  const sourceEntries = fs.readdirSync(source);
  if (sourceEntries.length === 0) {
    return { server, status: 'empty', destination };
  }

  fs.mkdirSync(archiveRoot, { recursive: true });
  if (fs.existsSync(destination)) {
    mergeServerDirectories(source, destination);
    fs.mkdirSync(source, { recursive: true });
    return {
      server,
      status: 'merged',
      entries: sourceEntries.length,
      destination,
    };
  }

  fs.renameSync(source, destination);
  fs.mkdirSync(source, { recursive: true });
  return { server, status: 'rotated', entries: sourceEntries.length, destination };
}

function previousMonthRetention(date) {
  const firstOfCurrentMonth = new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    1,
  ));
  const lastPreviousDay = new Date(firstOfCurrentMonth.getTime() - 86_400_000);
  const keepFrom = new Date(Date.UTC(
    lastPreviousDay.getUTCFullYear(),
    lastPreviousDay.getUTCMonth(),
    lastPreviousDay.getUTCDate() - 2,
  ));

  return {
    monthPrefix: lastPreviousDay.toISOString().slice(0, 7),
    keepFrom: keepFrom.toISOString().slice(0, 10),
  };
}

function pruneServer(dataRoot, server, date) {
  const archiveRoot = path.join(dataRoot, 'archive', server);
  if (!fs.existsSync(archiveRoot)) {
    return { server, removed: [] };
  }

  const { monthPrefix, keepFrom } = previousMonthRetention(date);
  const removed = [];
  for (const entry of fs.readdirSync(archiveRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()
      || !DATE_DIRECTORY.test(entry.name)
      || !entry.name.startsWith(`${monthPrefix}-`)
      || entry.name >= keepFrom) {
      continue;
    }

    const target = path.join(archiveRoot, entry.name);
    fs.rmSync(target, { recursive: true });
    removed.push(entry.name);
  }

  removed.sort();
  return { server, removed, keptFrom: keepFrom };
}

function performMaintenance({ dataRoot, servers, timestamp }) {
  const date = requireTimestamp(timestamp);
  const validatedServers = requireServers(servers);
  const rotations = validatedServers.map((server) => rotateServer(dataRoot, server, date));
  const pruned = date.getUTCDate() === 3
    ? validatedServers.map((server) => pruneServer(dataRoot, server, date))
    : [];

  return { rotations, pruned, date: date.toISOString() };
}

if (require.main === module) {
  try {
    const dataRoot = process.env.ALBION_DATA_ROOT
      ? path.resolve(process.env.ALBION_DATA_ROOT)
      : path.join(__dirname, '..', 'albion prices');
    const result = performMaintenance({
      dataRoot,
      servers: process.argv.slice(2),
      timestamp: process.env.MAINTENANCE_TIMESTAMP,
    });

    for (const rotation of result.rotations) {
      if (rotation.status === 'rotated') {
        console.log(
          `[${rotation.server}] Moved ${rotation.entries} item(s) to ${rotation.destination}`,
        );
      } else if (rotation.status === 'merged') {
        console.log(
          `[${rotation.server}] Merged ${rotation.entries} item(s) into ${rotation.destination}`,
        );
      } else {
        console.log(`[${rotation.server}] No daily data to rotate`);
      }
    }
    for (const prune of result.pruned) {
      console.log(
        `[${prune.server}] Monthly prune removed ${prune.removed.length} day(s); `
        + `kept the archive from ${prune.keptFrom} onward`,
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  mergeJsonDocuments,
  performMaintenance,
  previousMonthRetention,
  pruneServer,
  rotateServer,
};
