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
const captureDeadlineMs = Date.now()
  + parsePositiveInt(process.env.CAPTURE_TIME_BUDGET_SECONDS, 900) * 1000;

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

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

function fetchGold() {
  return new Promise((resolve, reject) => {
    const remainingMs = remainingCaptureTimeMs();
    if (remainingMs <= 0) {
      return reject(new Error('Capture time budget exhausted'));
    }

    const url = `${SERVER_URL}/api/v2/stats/gold.json?count=1000`;
    let deadlineTimer;
    const fail = (error) => {
      clearTimeout(deadlineTimer);
      reject(error);
    };
    const succeed = (entries) => {
      clearTimeout(deadlineTimer);
      resolve(entries);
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
            const entries = JSON.parse(text);
            if (!Array.isArray(entries) || entries.length === 0) {
              throw new Error('gold response is not a non-empty array');
            }
            if (entries.some((entry) => !entry
              || typeof entry !== 'object'
              || typeof entry.timestamp !== 'string'
              || !Number.isFinite(entry.price))) {
              throw new Error('gold response contains an invalid entry');
            }
            if (remainingCaptureTimeMs() <= 0) {
              return fail(new Error('Capture time budget exhausted'));
            }
            succeed(entries);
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
    req.setTimeout(Math.min(10000, remainingMs), () => req.destroy(new Error('Request timeout')));
    deadlineTimer = setTimeout(
      () => req.destroy(new Error('Capture time budget exhausted')),
      Math.max(1, remainingMs),
    );
    req.on('error', fail);
  });
}

async function main() {
  const runTimestamp = new Date().toISOString();
  console.log(`[${SERVER_NAME}] Starting gold capture at ${runTimestamp}`);

  const outDir = path.join(DATA_ROOT, 'daily', SERVER_NAME);
  fs.mkdirSync(outDir, { recursive: true });

  let goldData;
  const maxRetries = parsePositiveInt(process.env.MAX_RETRIES, 8);
  let goldAttempt = 0;

  while (goldAttempt <= maxRetries) {
    if (remainingCaptureTimeMs() <= 0) {
      console.error('Failed to fetch gold: capture time budget exhausted');
      process.exit(1);
    }

    try {
      goldData = await fetchGold();
      break;
    } catch (e) {
      if (!isRetryableError(e) || goldAttempt >= maxRetries) {
        console.error('Failed to fetch gold:', e.message);
        process.exit(1);
      }

      goldAttempt++;
      const backoffMs = Math.min(6000 * goldAttempt, 30000);
      if (remainingCaptureTimeMs() <= backoffMs) {
        console.error('Failed to fetch gold: capture time budget exhausted before the next retry');
        process.exit(1);
      }
      console.warn(`Retryable fetch failure (attempt ${goldAttempt}/${maxRetries}) — retrying in ${backoffMs}ms...`);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }

  const goldPath = path.join(outDir, 'gold.json');
  let existing = [];
  if (fs.existsSync(goldPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(goldPath, 'utf8'));
    } catch (error) {
      throw new Error(`Cannot parse existing gold file ${goldPath}: ${error.message}`);
    }
  }
  if (!Array.isArray(existing)) {
    throw new Error(`Existing gold file is not an array: ${goldPath}`);
  }

  const existingTs = new Set(existing.map((e) => e.timestamp));
  const incoming = Array.isArray(goldData) ? goldData : [goldData];
  const newEntries = [];
  for (const entry of incoming) {
    if (entry && entry.timestamp && !existingTs.has(entry.timestamp)) {
      newEntries.push(entry);
      existingTs.add(entry.timestamp);
    }
  }
  existing.push(...newEntries);
  writeJsonAtomicSync(goldPath, existing, { pretty: true });
  console.log(`Added ${newEntries.length} new gold entries (${existing.length} total)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
