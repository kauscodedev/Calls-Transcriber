require('dotenv').config();
const express = require('express');
const {
  getCallDetails,
  updateCallTranscript,
  TRANSCRIPT_PROPERTY
} = require('./services/hubspotService');
const { transcribeAudio } = require('./services/deepgramService');
const { mapSpeakersToRoles } = require('./services/openaiService');
const { writeTranscriptionLog } = require('./services/logService');
const { verifyHubSpotRequest } = require('./services/webhookSecurity');

const app = express();
const PORT = process.env.PORT || 3000;
const MAX_CONCURRENT_PIPELINES = Number.parseInt(process.env.MAX_CONCURRENT_PIPELINES || '2', 10);
const CALL_DEDUPE_TTL_MS = Number.parseInt(process.env.CALL_DEDUPE_TTL_MS || '900000', 10);

app.set('trust proxy', true);

// Capture the raw JSON body so HubSpot webhook signatures can be verified.
app.use(express.json({
  limit: '1mb',
  verify: (req, res, buf) => {
    req.rawBody = buf.toString('utf8');
  }
}));

const queuedCallIds = new Set();
const activeCallIds = new Set();
const recentlyCompletedCallIds = new Map();
const pipelineQueue = [];
let activePipelineCount = 0;

app.disable('x-powered-by');

// Basic health check endpoint
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', timestamp: new Date() });
});

/**
 * HubSpot Webhook POST endpoint.
 * Listen to CRM object call creation events.
 */
app.post('/webhooks/hubspot', (req, res) => {
  const signatureCheck = verifyHubSpotRequest(req);
  if (!signatureCheck.valid) {
    console.warn(`[Webhook Server] Rejected webhook: ${signatureCheck.reason}`);
    return res.status(401).send('Invalid webhook signature.');
  }

  const events = req.body;

  // HubSpot webhooks are typically sent as an array of events
  if (!Array.isArray(events)) {
    console.warn('[Webhook Server] Received payload is not an array.');
    return res.status(400).send('Invalid payload: Expected an array of events.');
  }

  console.log(`[Webhook Server] Received ${events.length} event(s) from HubSpot.`);

  // Acknowledge HubSpot instantly with 200 OK to prevent webhook timeouts (HubSpot enforces a 5s limit)
  res.status(200).send('Webhook acknowledged.');

  // Process events in the background asynchronously
  for (const event of events) {
    const { subscriptionType, objectId, changeFlag } = event;

    // Check if the event is a call creation or call engagement creation
    const isCallCreation =
      subscriptionType === 'crm.objects.calls.creation' ||
      subscriptionType === 'engagement.creation' || // legacy
      (subscriptionType === 'crm.objects.calls.associationChange' && changeFlag === 'NEW');

    if (isCallCreation && isValidHubSpotId(objectId)) {
      enqueueCallProcessing(String(objectId));
    } else if (isCallCreation) {
      console.warn(`[Webhook Server] Skipping call event with invalid Object ID: ${objectId}`);
    } else {
      console.log(`[Webhook Server] Skipping unrelated event: Type = ${subscriptionType}, Object ID = ${objectId}`);
    }
  }
});

app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    console.warn('[Webhook Server] Rejected malformed JSON payload.');
    return res.status(400).send('Invalid JSON payload.');
  }

  return next(err);
});

function enqueueCallProcessing(callId) {
  pruneCompletedCallCache();

  if (activeCallIds.has(callId) || queuedCallIds.has(callId) || recentlyCompletedCallIds.has(callId)) {
    console.log(`[Webhook Server] Skipping duplicate queued/recent Call ID: ${callId}`);
    return;
  }

  queuedCallIds.add(callId);
  pipelineQueue.push(callId);
  console.log(`[Webhook Server] Queued transcription pipeline for Call ID: ${callId}`);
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
        console.error(`[Webhook Server] Background pipeline failed for Call ID ${callId}:`, err.message);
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

function isValidHubSpotId(value) {
  return /^\d+$/.test(String(value));
}

/**
 * Complete background processing pipeline for a Call ID:
 * 1. Fetch Call details (with retry polling for recording URL)
 * 2. Transcribe via Deepgram Nova-2 with Speaker Diarization
 * 3. Map Speaker IDs to Spyne SDR / Receptionist / Customer Roles via OpenAI GPT-4o-mini
 * 4. Write final formatted HTML transcript back to HubSpot
 * 
 * @param {string} callId HubSpot Call ID
 */
async function processCallTranscriptPipeline(callId) {
  const pipelineStart = Date.now();
  console.log(`\n=== Starting Transcription Pipeline for Call ID: ${callId} ===`);

  // 1. Fetch Call Details from HubSpot
  const callDetails = await getCallDetails(callId);
  const recordingUrl = callDetails?.hs_call_recording_url;
  const existingTranscript = callDetails?.[TRANSCRIPT_PROPERTY];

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

  console.log(`[Pipeline] Beautifully formatted transcript generated. Length: ${finalFormattedTranscript.length} chars.`);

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
      title: callDetails?.hs_call_title || null,
      createdAt: callDetails?.hs_createdate || null
    },
    processingDurationMs
  });

  console.log(`=== Successfully Completed Pipeline for Call ID: ${callId} (${processingDurationMs}ms) ===\n`);
  return true;
}

// Start Server
app.listen(PORT, () => {
  console.log(`[Webhook Server] SDR Call Transcription Agent is running on port ${PORT}`);
  console.log(`[Webhook Server] Webhook Endpoint: http://localhost:${PORT}/webhooks/hubspot`);
  console.log(`[Webhook Server] Health Check: http://localhost:${PORT}/health`);
});
