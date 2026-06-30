const fs = require('fs');

/**
 * Persistent polling watermark.
 *
 * The watermark records how far forward (by hs_createdate) the poller has reliably
 * enqueued calls. It is persisted to disk and only advanced after a SUCCESSFUL poll,
 * so any outage (dead token, crash, machine asleep) is recovered automatically: on the
 * next successful poll the search window reaches back to the watermark instead of just
 * the fixed lookback, draining the gap. No manual backfill required.
 */

function isValidDate(d) {
  return d instanceof Date && !Number.isNaN(d.getTime());
}

/**
 * Compute the `since` timestamp for the next HubSpot search.
 *
 * Returns min(watermark, now - lookback): the window is NEVER narrower than the normal
 * lookback (so late-arriving recordings on recent calls keep being re-scanned), and
 * extends further back only when the watermark is older than the lookback (gap recovery).
 *
 * @param {{watermark: Date|null, now: Date, lookbackMs: number}} opts
 * @returns {Date}
 */
function computeSince({ watermark, now, lookbackMs }) {
  const lookbackFloor = now.getTime() - lookbackMs;
  const base = isValidDate(watermark)
    ? Math.min(watermark.getTime(), lookbackFloor)
    : lookbackFloor;
  return new Date(base);
}

/**
 * Compute the next watermark after a successful poll.
 *
 * - Fewer results than the per-tick cap => the window is drained => advance to `now`.
 * - Exactly the cap => more backlog remains => advance only to the newest call we just
 *   enqueued, so the next poll resumes the drain from there without skipping anything.
 * - Always monotonic: never moves backward past the previous watermark.
 *
 * @param {{prevWatermark: Date|null, calls: Array<{createdAt: string}>, limit: number, now: Date}} opts
 * @returns {Date}
 */
function computeNextWatermark({ prevWatermark, calls, limit, now }) {
  const prevMs = isValidDate(prevWatermark) ? prevWatermark.getTime() : 0;

  let candidateMs;
  if (!calls || calls.length < limit) {
    candidateMs = now.getTime();
  } else {
    candidateMs = calls.reduce((max, call) => {
      const t = new Date(call.createdAt).getTime();
      return Number.isNaN(t) ? max : Math.max(max, t);
    }, 0) || now.getTime();
  }

  return new Date(Math.max(prevMs, candidateMs));
}

/**
 * Read the persisted watermark. Returns null if the file is missing or unreadable,
 * so the poller falls back to lookback-only behavior on a fresh install.
 *
 * @param {string} filePath
 * @returns {Date|null}
 */
function loadWatermark(filePath) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const parsed = new Date(data.watermark);
    return isValidDate(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

/**
 * Persist the watermark atomically (write to a temp file, then rename) so a crash
 * mid-write can never corrupt the state file.
 *
 * @param {string} filePath
 * @param {Date} date
 */
function saveWatermark(filePath, date) {
  const tmp = `${filePath}.tmp`;
  const payload = JSON.stringify(
    { watermark: date.toISOString(), updatedAt: new Date().toISOString() },
    null,
    2
  );
  fs.writeFileSync(tmp, payload);
  fs.renameSync(tmp, filePath);
}

module.exports = {
  computeSince,
  computeNextWatermark,
  loadWatermark,
  saveWatermark
};
