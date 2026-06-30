const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  computeSince,
  computeNextWatermark,
  loadWatermark,
  saveWatermark
} = require('./services/pollStateService');

const LOOKBACK_MS = 240 * 60 * 1000; // 4h, matches POLLING_LOOKBACK_MINUTES default
const NOW = new Date('2026-06-30T12:00:00.000Z');
const FLOOR_ISO = '2026-06-30T08:00:00.000Z'; // NOW - 4h

// ---- computeSince ----

function testSinceNoWatermarkUsesLookbackFloor() {
  const since = computeSince({ watermark: null, now: NOW, lookbackMs: LOOKBACK_MS });
  assert.strictEqual(since.toISOString(), FLOOR_ISO);
}

function testSinceRecentWatermarkNeverNarrowsBelowLookback() {
  // Watermark only 30 min old. Window must still extend the full 4h back,
  // so late-arriving recordings on recent calls keep getting re-scanned.
  const since = computeSince({
    watermark: new Date('2026-06-30T11:30:00.000Z'),
    now: NOW,
    lookbackMs: LOOKBACK_MS
  });
  assert.strictEqual(since.toISOString(), FLOOR_ISO);
}

function testSinceOldWatermarkExtendsWindowForGapRecovery() {
  // Watermark 5 days old (a real outage). Window must reach back to the watermark.
  const since = computeSince({
    watermark: new Date('2026-06-25T00:00:00.000Z'),
    now: NOW,
    lookbackMs: LOOKBACK_MS
  });
  assert.strictEqual(since.toISOString(), '2026-06-25T00:00:00.000Z');
}

// ---- computeNextWatermark ----

function testNextWatermarkDrainedAdvancesToNow() {
  // Fewer results than the per-tick cap => window exhausted => safe to jump to now.
  const next = computeNextWatermark({
    prevWatermark: new Date('2026-06-30T07:00:00.000Z'),
    calls: [{ createdAt: '2026-06-30T11:00:00.000Z' }],
    limit: 10,
    now: NOW
  });
  assert.strictEqual(next.toISOString(), NOW.toISOString());
}

function testNextWatermarkEmptyAdvancesToNow() {
  const next = computeNextWatermark({
    prevWatermark: new Date('2026-06-30T07:00:00.000Z'),
    calls: [],
    limit: 10,
    now: NOW
  });
  assert.strictEqual(next.toISOString(), NOW.toISOString());
}

function testNextWatermarkCappedAdvancesOnlyToNewestEnqueued() {
  // Hit the per-tick cap (3 == limit) => more backlog remains.
  // Must advance only to the newest enqueued call, NOT to now,
  // or the rest of the gap would be skipped forever.
  const next = computeNextWatermark({
    prevWatermark: new Date('2026-06-25T00:00:00.000Z'),
    calls: [
      { createdAt: '2026-06-25T01:00:00.000Z' },
      { createdAt: '2026-06-25T02:00:00.000Z' },
      { createdAt: '2026-06-25T03:00:00.000Z' }
    ],
    limit: 3,
    now: NOW
  });
  assert.strictEqual(next.toISOString(), '2026-06-25T03:00:00.000Z');
}

function testNextWatermarkIsMonotonicNeverGoesBackward() {
  // A capped batch whose calls are all older than the existing watermark
  // must never move the watermark backward.
  const next = computeNextWatermark({
    prevWatermark: new Date('2026-06-25T00:00:00.000Z'),
    calls: [
      { createdAt: '2026-06-20T01:00:00.000Z' },
      { createdAt: '2026-06-20T02:00:00.000Z' }
    ],
    limit: 2,
    now: NOW
  });
  assert.strictEqual(next.toISOString(), '2026-06-25T00:00:00.000Z');
}

// ---- persistence ----

function testSaveLoadRoundtrip() {
  const file = path.join(os.tmpdir(), 'poll-state-test-roundtrip.json');
  try { fs.unlinkSync(file); } catch (_) {}
  saveWatermark(file, NOW);
  const loaded = loadWatermark(file);
  assert.ok(loaded instanceof Date);
  assert.strictEqual(loaded.toISOString(), NOW.toISOString());
  fs.unlinkSync(file);
}

function testLoadMissingReturnsNull() {
  const file = path.join(os.tmpdir(), 'poll-state-test-does-not-exist.json');
  try { fs.unlinkSync(file); } catch (_) {}
  assert.strictEqual(loadWatermark(file), null);
}

function testLoadCorruptReturnsNull() {
  const file = path.join(os.tmpdir(), 'poll-state-test-corrupt.json');
  fs.writeFileSync(file, 'not json {{{');
  assert.strictEqual(loadWatermark(file), null);
  fs.unlinkSync(file);
}

const tests = [
  testSinceNoWatermarkUsesLookbackFloor,
  testSinceRecentWatermarkNeverNarrowsBelowLookback,
  testSinceOldWatermarkExtendsWindowForGapRecovery,
  testNextWatermarkDrainedAdvancesToNow,
  testNextWatermarkEmptyAdvancesToNow,
  testNextWatermarkCappedAdvancesOnlyToNewestEnqueued,
  testNextWatermarkIsMonotonicNeverGoesBackward,
  testSaveLoadRoundtrip,
  testLoadMissingReturnsNull,
  testLoadCorruptReturnsNull
];

let passed = 0;
for (const t of tests) {
  t();
  console.log(`  ok - ${t.name}`);
  passed += 1;
}
console.log(`\n${passed}/${tests.length} poll-state tests passed.`);
