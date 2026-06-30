#!/usr/bin/env node
/**
 * One-off backfill for calls that were missed while the HubSpot token was dead.
 *
 * Reuses the exact same service functions as the live poller (src/app.js) so the
 * transcripts produced here are identical to the steady-state pipeline. Runs as a
 * standalone process with bounded concurrency and is safe to re-run: any call that
 * already has a transcript is skipped (idempotent).
 *
 * Usage:
 *   node src/backfill.js                         # process everything since the gap start
 *   node src/backfill.js --max=1                 # smoke test: process only the first call
 *   node src/backfill.js --since=2026-06-19T12:00:00.000Z --concurrency=4
 *   node src/backfill.js --dry-run               # list + classify only, no writes
 */
require('dotenv').config();

const {
  getCallDetails,
  isAllowedCallOutcome,
  updateCallTranscript,
  listRecentUntranscribedCalls,
  TRANSCRIPT_PROPERTY
} = require('./services/hubspotService');
const { transcribeAudio } = require('./services/deepgramService');
const { mapSpeakersToRoles } = require('./services/openaiService');

function getArg(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const SINCE_ISO = getArg('since', '2026-06-19T12:00:00.000Z');
const LIST_LIMIT = Number.parseInt(getArg('list-limit', '5000'), 10);
const MAX = Number.parseInt(getArg('max', '0'), 10); // 0 = no cap
const CONCURRENCY = Number.parseInt(getArg('concurrency', '4'), 10);
const DRY_RUN = process.argv.includes('--dry-run');

const since = new Date(SINCE_ISO);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listWithRetry(opts, retries = 4) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await listRecentUntranscribedCalls(opts);
    } catch (err) {
      if (attempt > retries) throw err;
      const status = err.response?.status;
      const wait = Math.min(30000, 2000 * attempt);
      console.warn(`[backfill] Listing attempt ${attempt} failed (${status || err.message}). Retrying in ${wait / 1000}s...`);
      await sleep(wait);
    }
  }
}

async function processOne(call) {
  const callId = call.id;
  // Single fetch, no waiting for a recording URL: backlog calls already have one.
  const properties = await getCallDetails(callId, 1, 0);
  const recordingUrl = properties?.hs_call_recording_url;
  const outcomeId = properties?.hs_call_disposition;
  const existing = properties?.[TRANSCRIPT_PROPERTY];

  if (!isAllowedCallOutcome(outcomeId)) return { callId, status: 'skipped', reason: 'ineligible-outcome' };
  if (existing && String(existing).trim() !== '') return { callId, status: 'skipped', reason: 'already-transcribed' };
  if (!recordingUrl) return { callId, status: 'skipped', reason: 'no-recording-url' };
  if (DRY_RUN) return { callId, status: 'skipped', reason: 'dry-run' };

  const raw = await transcribeAudio(recordingUrl);
  if (!raw || raw.trim() === '') return { callId, status: 'failed', reason: 'empty-transcript' };

  const formatted = await mapSpeakersToRoles(raw);
  await updateCallTranscript(callId, formatted);
  return { callId, status: 'ok' };
}

async function run() {
  if (Number.isNaN(since.getTime())) {
    throw new Error(`Invalid --since value: ${SINCE_ISO}`);
  }

  console.log(`[backfill] Listing eligible untranscribed calls since ${since.toISOString()} ...`);
  let calls = await listWithRetry({ since, limit: LIST_LIMIT });
  console.log(`[backfill] Found ${calls.length} untranscribed eligible call(s).`);

  if (MAX > 0 && calls.length > MAX) {
    calls = calls.slice(0, MAX);
    console.log(`[backfill] --max=${MAX} -> processing only the first ${calls.length}.`);
  }
  if (DRY_RUN) console.log('[backfill] DRY RUN — classify only, no transcription or writes.');

  const total = calls.length;
  const counts = { ok: 0, skipped: 0, failed: 0 };
  const failures = [];
  let idx = 0;
  let done = 0;

  async function worker() {
    for (;;) {
      const myIdx = idx++;
      if (myIdx >= total) return;
      const call = calls[myIdx];
      try {
        const res = await processOne(call);
        counts[res.status] = (counts[res.status] || 0) + 1;
        if (res.status === 'failed') failures.push({ callId: res.callId, reason: res.reason });
      } catch (err) {
        counts.failed += 1;
        const status = err.response?.status;
        const msg = err.response?.data?.message || err.message;
        failures.push({ callId: call.id, reason: `${status || ''} ${msg}`.trim() });
        console.error(`[backfill] FAILED call ${call.id}: ${status || ''} ${msg}`);
      } finally {
        done += 1;
        if (done % 10 === 0 || done === total) {
          console.log(`[backfill] ${done}/${total} processed — ok=${counts.ok} skipped=${counts.skipped} failed=${counts.failed}`);
        }
      }
    }
  }

  const workerCount = Math.max(1, Math.min(CONCURRENCY, total || 1));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  console.log('\n[backfill] ===== SUMMARY =====');
  console.log(`[backfill] total=${total} ok=${counts.ok} skipped=${counts.skipped} failed=${counts.failed}`);
  if (failures.length) {
    console.log(`[backfill] ${failures.length} failure(s):`);
    for (const f of failures.slice(0, 50)) console.log(`  - ${f.callId}: ${f.reason}`);
    if (failures.length > 50) console.log(`  ... and ${failures.length - 50} more`);
  }
  console.log('[backfill] Done.');
}

run().catch((err) => {
  console.error('[backfill] Fatal error:', err.response?.data || err.message);
  process.exit(2);
});
