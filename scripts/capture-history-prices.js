const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');
const { writeJsonAtomicSync } = require('./file-utils');

const SERVER_URL = process.env.SERVER_URL;
const SERVER_NAME = process.env.SERVER_NAME;
const DATA_ROOT = process.env.ALBION_DATA_ROOT
  ? path.resolve(process.env.ALBION_DATA_ROOT)
  : path.join(__dirname, '..', 'albion prices');

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const captureDeadlineMs = Date.now()
  + parsePositiveInt(process.env.CAPTURE_TIME_BUDGET_SECONDS, 900) * 1000;

function remainingCaptureTimeMs() {
  return captureDeadlineMs - Date.now();
}

function isRetryableError(error) {
  if (!error) return false;
  const message = String(error.message || error).toLowerCase();
  const code = error.code ? String(error.code).toLowerCase() : '';
  const httpStatus = Number(error.httpStatus);

  return Boolean(error.throttled)
    || httpStatus === 408
    || (Number.isInteger(httpStatus) && httpStatus >= 500)
    || message.includes('throttl')
    || message.includes('timeout')
    || message.includes('econnreset')
    || message.includes('econnaborted')
    || message.includes('socket hang up')
    || message.includes('temporar')
    || message.includes('network')
    || message.includes('parse error')
    || message.includes('unexpected end of')
    || message.includes('unexpected eof')
    || code === 'econnreset'
    || code === 'econnaborted'
    || code === 'econnrefused'
    || code === 'enotfound'
    || code === 'eai_again'
    || code === 'enetunreach'
    || code === 'ehostunreach'
    || code === 'etimedout'
    || code === 'timedout';
}

if (!SERVER_URL || !SERVER_NAME) {
  console.error('Missing SERVER_URL or SERVER_NAME env vars');
  process.exit(1);
}

function fetchHistory(itemIds) {
  return new Promise((resolve, reject) => {
    const remainingMs = remainingCaptureTimeMs();
    if (remainingMs <= 0) {
      return reject(new Error('Capture time budget exhausted'));
    }

    const url = `${SERVER_URL}/api/v2/stats/history/${itemIds.join(',')}.json?time_scale=1`;
    let deadlineTimer;
    const fail = (error) => {
      clearTimeout(deadlineTimer);
      reject(error);
    };
    const succeed = (rows) => {
      clearTimeout(deadlineTimer);
      resolve(rows);
    };
    const req = https.get(url, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
      const rawChunks = [];
      res.on('data', (c) => rawChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        const buf = Buffer.concat(rawChunks);
        const decode = (b) => {
          if (remainingCaptureTimeMs() <= 0) {
            return fail(new Error('Capture time budget exhausted'));
          }
          const text = b.toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300 || text.startsWith('Throttled')) {
            const err = new Error(`HTTP ${res.statusCode} response`);
            err.httpStatus = res.statusCode;
            err.throttled = res.statusCode === 429 || text.startsWith('Throttled');
            return fail(err);
          }
          try {
            const rows = JSON.parse(text);
            if (!Array.isArray(rows)) {
              throw new Error('history response is not an array');
            }
            const requestedItems = new Set(itemIds);
            for (const row of rows) {
              if (!row
                || typeof row !== 'object'
                || !requestedItems.has(row.item_id)
                || typeof (row.location || row.city) !== 'string'
                || !Number.isInteger(row.quality)
                || !Array.isArray(row.data)
                || row.data.some((point) => !point
                  || typeof point !== 'object'
                  || typeof point.timestamp !== 'string'
                  || !Number.isFinite(point.avg_price)
                  || !Number.isFinite(point.item_count))) {
                throw new Error('history response contains an invalid item row');
              }
            }
            if (remainingCaptureTimeMs() <= 0) {
              return fail(new Error('Capture time budget exhausted'));
            }
            succeed(rows);
          } catch (e) {
            fail(new Error(`Parse error: ${e.message}`));
          }
        };
        if (res.headers['content-encoding'] === 'gzip') {
          zlib.gunzip(buf, (err, d) => err ? fail(err) : decode(d));
        } else {
          decode(buf);
        }
      });
      res.on('error', fail);
    });
    req.setTimeout(Math.min(30000, remainingMs), () => req.destroy(new Error('Request timeout')));
    deadlineTimer = setTimeout(
      () => req.destroy(new Error('Capture time budget exhausted')),
      Math.max(1, remainingMs),
    );
    req.on('error', fail);
  });
}

function getRetrySettings() {
  return {
    maxRetries: parsePositiveInt(process.env.MAX_RETRIES, 3),
    maxSplitDepth: parsePositiveInt(process.env.MAX_SPLIT_DEPTH, 4),
    minSplitSize: parsePositiveInt(process.env.MIN_SPLIT_SIZE, 16),
    baseDelayMs: parsePositiveInt(process.env.RETRY_BASE_DELAY_MS, 1500),
    maxDelayMs: parsePositiveInt(process.env.RETRY_MAX_DELAY_MS, 8000),
  };
}

async function fetchWithRetry(itemIds, maxRetriesOverride) {
  const retrySettings = getRetrySettings();
  const maxRetries = Number.isInteger(maxRetriesOverride)
    ? maxRetriesOverride
    : retrySettings.maxRetries;
  let attempt = 0;
  let lastError;

  while (attempt <= maxRetries) {
    if (remainingCaptureTimeMs() <= 0) {
      throw new Error('Capture time budget exhausted');
    }

    try {
      return await fetchHistory(itemIds);
    } catch (e) {
      lastError = e;
      if (!isRetryableError(e) || attempt >= maxRetries) {
        throw e;
      }

      attempt++;
      const backoffMs = Math.min(retrySettings.baseDelayMs * (2 ** (attempt - 1)), retrySettings.maxDelayMs);
      const remainingMs = remainingCaptureTimeMs();
      if (remainingMs <= backoffMs) {
        throw new Error('Capture time budget exhausted before the next retry');
      }
      console.warn(`  ⏳ Retryable request failure (attempt ${attempt}/${maxRetries}) — retrying in ${backoffMs}ms...`);
      await delay(backoffMs);
    }
  }

  throw lastError;
}

function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }

function splitChunk(itemIds) {
  if (itemIds.length <= 1) return [itemIds];
  const midpoint = Math.ceil(itemIds.length / 2);
  return [itemIds.slice(0, midpoint), itemIds.slice(midpoint)];
}

async function fetchChunkWithFallback(itemIds, depth = 0) {
  const retrySettings = getRetrySettings();

  try {
    return await fetchWithRetry(itemIds);
  } catch (error) {
    if (!isRetryableError(error)
      || itemIds.length <= retrySettings.minSplitSize
      || depth >= retrySettings.maxSplitDepth) {
      throw error;
    }

    const halves = splitChunk(itemIds);
    const recovered = [];
    const failures = [];
    for (const half of halves) {
      try {
        const rows = await fetchChunkWithFallback(half, depth + 1);
        recovered.push(...(Array.isArray(rows) ? rows : []));
      } catch (failure) {
        recovered.push(...(failure.recoveredRows || []));
        failures.push(failure);
      }
    }

    if (failures.length > 0) {
      const failure = new Error(
        `${failures.length}/${halves.length} split chunk(s) failed at depth ${depth}: `
        + failures.map((failure) => failure?.message || String(failure)).join('; '),
      );
      failure.recoveredRows = recovered;
      throw failure;
    }

    return recovered;
  }
}

// Builds chunks keeping item list under the 4096-char URL limit
function buildChunks(itemIds, baseUrl) {
  const maxItemsLen = 4096 - baseUrl.length - '.json?time_scale=1'.length;
  const chunks = [];
  let current = [];
  let currentLen = 0;
  for (const id of itemIds) {
    const addLen = current.length === 0 ? id.length : id.length + 1;
    if (currentLen + addLen > maxItemsLen && current.length > 0) {
      chunks.push(current);
      current = [id];
      currentLen = id.length;
    } else {
      current.push(id);
      currentLen += addLen;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function main() {
  const startTime = Date.now();
  const runTimestamp = new Date().toISOString();
  console.log(`[${SERVER_NAME}] Starting history capture at ${runTimestamp}`);

  const itemsPath = path.join(__dirname, '..', 'lib', 'albion_data', 'items.json');
  if (!fs.existsSync(itemsPath)) {
    console.error('items.json not found:', itemsPath);
    process.exit(1);
  }

  const catalog = JSON.parse(fs.readFileSync(itemsPath, 'utf8'));
  if (!Array.isArray(catalog)) {
    throw new Error('items.json must contain an array');
  }
  const itemIds = [...new Set(
    catalog.map((item) => item && item.UniqueName).filter(Boolean),
  )];
  if (itemIds.length === 0) {
    throw new Error('items.json does not contain any item identifiers');
  }
  console.log(`Loaded ${itemIds.length} items`);

  const outDir = path.join(DATA_ROOT, 'daily', SERVER_NAME);
  fs.mkdirSync(outDir, { recursive: true });

  let writtenCount = 0;
  const changeEntries = [];
  let genuineErrors = 0;

  const historyBase = `${SERVER_URL}/api/v2/stats/history/`;
  const chunks = buildChunks(itemIds, historyBase);
  const totalChunks = chunks.length;
  const concurrency = parsePositiveInt(process.env.CONCURRENCY, 5);

  for (let i = 0; i < chunks.length; i += concurrency) {
    if (remainingCaptureTimeMs() <= 0) {
      genuineErrors += chunks.length - i;
      console.error(`Capture time budget exhausted with ${chunks.length - i} chunk(s) remaining`);
      break;
    }

    const batch = chunks.slice(i, i + concurrency);
    const batchResults = await Promise.allSettled(batch.map((chunk) => fetchChunkWithFallback(chunk)));

    for (let j = 0; j < batchResults.length; j++) {
      const result = batchResults[j];
      const chunkNum = i + j + 1;
      let rows;
      if (result.status === 'rejected') {
        console.error(`[${chunkNum}/${totalChunks}] Genuine error: ${result.reason.message}`);
        genuineErrors++;
        rows = result.reason.recoveredRows || [];
      } else {
        rows = result.value || [];
      }

      const grouped = {};
      for (const row of rows) {
        if (!grouped[row.item_id]) {
          grouped[row.item_id] = [];
        }
        grouped[row.item_id].push(row);
      }

      for (const [itemId, itemRows] of Object.entries(grouped)) {
        const filePath = path.join(outDir, `${itemId}.json`);
        let existing = [];
        if (fs.existsSync(filePath)) {
          try {
            existing = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          } catch (error) {
            throw new Error(`Cannot parse existing history file ${filePath}: ${error.message}`);
          }
        }
        if (!Array.isArray(existing)) {
          throw new Error(`Existing history file is not an array: ${filePath}`);
        }

        const entryMap = new Map(existing.map((entry) => [
          `${entry.location || entry.city || ''}|${entry.quality}`,
          entry,
        ]));
        let addedPoints = 0;
        for (const row of itemRows) {
          const location = row.location || row.city;
          const key = `${location}|${row.quality}`;
          let cityEntry = entryMap.get(key);
          if (!cityEntry) {
            cityEntry = {
              city: location,
              location,
              quality: row.quality,
              data: [],
            };
            existing.push(cityEntry);
            entryMap.set(key, cityEntry);
          }
          const existingTs = new Set(cityEntry.data.map((d) => d.timestamp));
          for (const dp of (row.data || [])) {
            if (!existingTs.has(dp.timestamp)) {
              cityEntry.data.push(dp);
              existingTs.add(dp.timestamp);
              addedPoints++;
            }
          }
        }

        if (addedPoints > 0) {
          writeJsonAtomicSync(filePath, existing);
          writtenCount++;
          changeEntries.push({ itemId, newPoints: addedPoints });
        }
      }
    }

    console.log(`[${Math.min(i + concurrency, totalChunks)}/${totalChunks}] Done`);
  }

  const changeLogPath = path.join(outDir, 'CHANGELOG.json');
  let log = { lastUpdate: runTimestamp, runs: [] };
  if (fs.existsSync(changeLogPath)) {
    try {
      log = JSON.parse(fs.readFileSync(changeLogPath, 'utf8'));
    } catch (error) {
      throw new Error(`Cannot parse history changelog ${changeLogPath}: ${error.message}`);
    }
  }
  if (!Array.isArray(log.runs)) log.runs = [];
  log.lastUpdate = runTimestamp;
  log.runs.push({ timestamp: runTimestamp, itemsWritten: writtenCount, changes: changeEntries });
  if (log.runs.length > 200) log.runs = log.runs.slice(-200);
  writeJsonAtomicSync(changeLogPath, log, { pretty: true });

  if (genuineErrors > 0) {
    console.error(`Capture incomplete. Written ${writtenCount} items, but ${genuineErrors} chunk(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log(`Done. Written ${writtenCount} items — ${((Date.now() - startTime) / 1000).toFixed(1)}s`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
