require('dotenv').config();
const express = require('express');
const {
  describeCallOutcome,
  getCallDetails,
  isAllowedCallOutcome,
  listRecentUntranscribedCalls,
  updateCallTranscript,
  TRANSCRIPT_PROPERTY
} = require('./services/hubspotService');
const { transcribeAudio } = require('./services/deepgramService');
const { mapSpeakersToRoles } = require('./services/openaiService');
const { writeTranscriptionLog } = require('./services/logService');
const path = require('path');
const pollState = require('./services/pollStateService');

const app = express();
const PORT = process.env.PORT || 3000;
const MAX_CONCURRENT_PIPELINES = Number.parseInt(process.env.MAX_CONCURRENT_PIPELINES || '2', 10);
const CALL_DEDUPE_TTL_MS = Number.parseInt(process.env.CALL_DEDUPE_TTL_MS || '900000', 10);
const POLLING_ENABLED = process.env.POLLING_ENABLED === 'true';
const POLLING_INTERVAL_MS = Number.parseInt(process.env.POLLING_INTERVAL_MS || '60000', 10);
const POLLING_LOOKBACK_MINUTES = Number.parseInt(process.env.POLLING_LOOKBACK_MINUTES || '240', 10);
const POLLING_MAX_CALLS_PER_TICK = Number.parseInt(process.env.POLLING_MAX_CALLS_PER_TICK || '10', 10);
const POLL_STATE_FILE = process.env.POLL_STATE_FILE || path.join(__dirname, '..', 'poll-state.json');

app.use(express.json({ limit: '1mb' }));

const queuedCallIds = new Set();
const activeCallIds = new Set();
const recentlyCompletedCallIds = new Map();
const pipelineQueue = [];
let activePipelineCount = 0;
let pollingInProgress = false;
let lastPollingStartedAt = null;
let lastPollingCompletedAt = null;
let lastPollingError = null;
let pollWatermark = pollState.loadWatermark(POLL_STATE_FILE);

app.disable('x-powered-by');

// Basic health check endpoint
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', timestamp: new Date() });
});

app.get('/status', (req, res) => {
  res.status(200).json({
    status: 'ok',
    timestamp: new Date(),
    queue: {
      queued: pipelineQueue.length,
      active: activePipelineCount
    },
    polling: {
      enabled: POLLING_ENABLED,
      inProgress: pollingInProgress,
      intervalMs: POLLING_INTERVAL_MS,
      lookbackMinutes: POLLING_LOOKBACK_MINUTES,
      maxCallsPerTick: POLLING_MAX_CALLS_PER_TICK,
      lastStartedAt: lastPollingStartedAt,
      lastCompletedAt: lastPollingCompletedAt,
      lastError: lastPollingError,
      watermark: pollWatermark ? pollWatermark.toISOString() : null
    }
  });
});

app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    console.warn('[Server] Rejected malformed JSON payload.');
    return res.status(400).send('Invalid JSON payload.');
  }

  return next(err);
});

function enqueueCallProcessing(callId) {
  pruneCompletedCallCache();

  if (activeCallIds.has(callId) || queuedCallIds.has(callId) || recentlyCompletedCallIds.has(callId)) {
    console.log(`[Queue] Skipping duplicate queued/recent Call ID: ${callId}`);
    return;
  }

  queuedCallIds.add(callId);
  pipelineQueue.push(callId);
  console.log(`[Queue] Queued transcription pipeline for Call ID: ${callId}`);
  processPipelineQueue();
}

function processPipelineQueue() {
  while (activePipelineCount < MAX_CONCURRENT_PIPELINES && pipelineQueue.length > 0) {
    const callId = pipelineQueue.shift();
    queuedCallIds.delete(callId);
    activeCallIds.add(callId);
    activePipelineCount += 1;

    processCallTranscriptPipeline(callId)
      .then((completed) => {
        if (completed) {
          recentlyCompletedCallIds.set(callId, Date.now());
        }
      })
      .catch(err => {
        console.error(`[Queue] Background pipeline failed for Call ID ${callId}:`, err.message);
      })
      .finally(() => {
        activeCallIds.delete(callId);
        activePipelineCount -= 1;
        processPipelineQueue();
      });
  }
}

function pruneCompletedCallCache() {
  const cutoff = Date.now() - CALL_DEDUPE_TTL_MS;
  for (const [callId, completedAt] of recentlyCompletedCallIds.entries()) {
    if (completedAt < cutoff) {
      recentlyCompletedCallIds.delete(callId);
    }
  }
}

/**
 * Complete background processing pipeline for a Call ID:
 * 1. Fetch Call details (with retry polling for recording URL)
 * 2. Transcribe via Deepgram Nova-2 with Speaker Diarization
 * 3. Map Speaker IDs to Spyne SDR / Receptionist / Customer Roles via OpenAI GPT-4o-mini
 * 4. Write final formatted plain-text transcript back to HubSpot
 * 
 * @param {string} callId HubSpot Call ID
 */
async function processCallTranscriptPipeline(callId) {
  const pipelineStart = Date.now();
  console.log(`\n=== Starting Transcription Pipeline for Call ID: ${callId} ===`);

  // 1. Fetch Call Details from HubSpot
  const callDetails = await getCallDetails(callId);
  const recordingUrl = callDetails?.hs_call_recording_url;
  const callOutcomeId = callDetails?.hs_call_disposition;
  const existingTranscript = callDetails?.[TRANSCRIPT_PROPERTY];

  if (!isAllowedCallOutcome(callOutcomeId)) {
    console.log(`[Pipeline] Skipping Call ID ${callId}: outcome is not eligible (${callOutcomeId || 'empty'}).`);
    return true;
  }

  console.log(`[Pipeline] Eligible outcome: ${describeCallOutcome(callOutcomeId)}.`);

  if (existingTranscript && String(existingTranscript).trim() !== '') {
    console.log(`[Pipeline] Skipping Call ID ${callId}: ${TRANSCRIPT_PROPERTY} already has content.`);
    return true;
  }

  if (!recordingUrl) {
    console.warn(`[Pipeline] Aborting: No hs_call_recording_url found for Call ID ${callId} after retries.`);
    return false;
  }

  console.log(`[Pipeline] Found Recording URL. Proceeding to STT transcription...`);

  // 2. Transcribe Audio via Deepgram
  const rawDiarizedTranscript = await transcribeAudio(recordingUrl);

  if (!rawDiarizedTranscript || rawDiarizedTranscript.trim() === '') {
    console.warn(`[Pipeline] Aborting: Deepgram returned an empty transcript for Call ID ${callId}`);
    return false;
  }

  console.log(`[Pipeline] Raw Diarized Transcript obtained from Deepgram. Starting Speaker mapping...`);

  // 3. Map Speaker IDs to Roles via OpenAI
  const finalFormattedTranscript = await mapSpeakersToRoles(rawDiarizedTranscript);

  console.log(`[Pipeline] Plain-text transcript generated. Length: ${finalFormattedTranscript.length} chars.`);

  // 4. Update HubSpot Call Object with the final Transcript
  await updateCallTranscript(callId, finalFormattedTranscript);

  const processingDurationMs = Date.now() - pipelineStart;

  // 5. Write local log of the successful transcription & writeback
  writeTranscriptionLog({
    callId,
    recordingUrlHost: new URL(recordingUrl).hostname,
    rawTranscript: rawDiarizedTranscript,
    formattedTranscript: finalFormattedTranscript,
    callMetadata: {
      outcome: describeCallOutcome(callOutcomeId),
      outcomeId: callOutcomeId || null,
      title: callDetails?.hs_call_title || null,
      createdAt: callDetails?.hs_createdate || null
    },
    processingDurationMs
  });

  console.log(`=== Successfully Completed Pipeline for Call ID: ${callId} (${processingDurationMs}ms) ===\n`);
  return true;
}

async function pollRecentHubSpotCalls() {
  if (pollingInProgress) {
    console.log('[Polling] Previous poll is still running. Skipping this tick.');
    return;
  }

  pollingInProgress = true;
  lastPollingStartedAt = new Date().toISOString();
  lastPollingError = null;

  const now = new Date();
  const lookbackMs = POLLING_LOOKBACK_MINUTES * 60 * 1000;
  const since = pollState.computeSince({ watermark: pollWatermark, now, lookbackMs });
  const recovering = Boolean(pollWatermark && pollWatermark.getTime() < now.getTime() - lookbackMs);

  try {
    console.log(`[Polling] Searching HubSpot calls since ${since.toISOString()}${recovering ? ' (recovering gap via watermark)' : ''}...`);
    const calls = await listRecentUntranscribedCalls({
      since,
      limit: POLLING_MAX_CALLS_PER_TICK
    });

    console.log(`[Polling] Found ${calls.length} recent call(s) needing transcripts.`);

    for (const call of calls) {
      enqueueCallProcessing(call.id);
    }

    // Advance + persist the watermark only after a SUCCESSFUL search. A failed poll
    // (auth/network outage) leaves it untouched, so the gap auto-recovers on the next success.
    pollWatermark = pollState.computeNextWatermark({
      prevWatermark: pollWatermark,
      calls,
      limit: POLLING_MAX_CALLS_PER_TICK,
      now
    });
    pollState.saveWatermark(POLL_STATE_FILE, pollWatermark);

    lastPollingCompletedAt = new Date().toISOString();
  } catch (error) {
    lastPollingError = error.message;
    console.error('[Polling] Failed to search/process recent HubSpot calls:', error.response?.data || error.message);
  } finally {
    pollingInProgress = false;
  }
}

// Start Server
app.listen(PORT, () => {
  console.log(`[Server] SDR Call Transcription Poller is running on port ${PORT}`);
  console.log(`[Server] Health Check: http://localhost:${PORT}/health`);
  console.log(`[Server] Status: http://localhost:${PORT}/status`);

  if (POLLING_ENABLED) {
    console.log(`[Polling] Enabled. Interval=${POLLING_INTERVAL_MS}ms, lookback=${POLLING_LOOKBACK_MINUTES} minutes.`);
    console.log(`[Polling] Watermark: ${pollWatermark ? pollWatermark.toISOString() : '(none — lookback only)'} (state: ${POLL_STATE_FILE}).`);
    pollRecentHubSpotCalls();
    setInterval(pollRecentHubSpotCalls, POLLING_INTERVAL_MS);
  } else {
    console.log('[Polling] Disabled. Set POLLING_ENABLED=true to enable HubSpot polling.');
  }
});
