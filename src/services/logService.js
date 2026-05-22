const fs = require('fs');
const path = require('path');

// Logs directory lives at project root: /Call Transcriber/logs/
const LOGS_DIR = path.resolve(__dirname, '../../logs');
const STORE_TRANSCRIPTION_LOGS = process.env.STORE_TRANSCRIPTION_LOGS === 'true';
const INCLUDE_TRANSCRIPT_IN_LOGS = process.env.INCLUDE_TRANSCRIPT_IN_LOGS === 'true';

/**
 * Ensure the logs directory exists. Creates it recursively if missing.
 */
function ensureLogsDir() {
  if (!fs.existsSync(LOGS_DIR)) {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    console.log(`[Log Service] Created logs directory at ${LOGS_DIR}`);
  }
}

/**
 * Write a structured log file for a successfully completed transcription pipeline.
 *
 * Each log is saved as a JSON file named:
 *   call_<callId>_<ISO-timestamp>.json
 *
 * Contents include:
 *  - callId, recordingUrl, timestamps
 *  - rawDiarizedTranscript (from Deepgram)
 *  - formattedTranscript (after OpenAI speaker mapping)
 *  - callMetadata (title, creation date, etc.)
 *  - processingDurationMs
 *
 * @param {Object} opts
 * @param {string} opts.callId            HubSpot Call Object ID
 * @param {string} opts.recordingUrl      The audio URL that was transcribed
 * @param {string} opts.rawTranscript     Raw diarized transcript from Deepgram
 * @param {string} opts.formattedTranscript  Final plain-text transcript after speaker mapping
 * @param {Object} opts.callMetadata      Additional call properties from HubSpot (title, date, etc.)
 * @param {number} opts.processingDurationMs  Wall-clock time the pipeline took in ms
 */
function writeTranscriptionLog({
  callId,
  recordingUrlHost,
  rawTranscript,
  formattedTranscript,
  callMetadata,
  processingDurationMs
}) {
  if (!STORE_TRANSCRIPTION_LOGS) {
    return;
  }

  ensureLogsDir();

  const now = new Date();
  const timestamp = now.toISOString().replace(/[:.]/g, '-'); // filesystem-safe
  const filename = `call_${callId}_${timestamp}.json`;
  const filepath = path.join(LOGS_DIR, filename);

  const logEntry = {
    callId,
    recordingUrlHost,
    callMetadata: callMetadata || {},
    pipeline: {
      startedAt: new Date(now.getTime() - (processingDurationMs || 0)).toISOString(),
      completedAt: now.toISOString(),
      processingDurationMs: processingDurationMs || null
    },
    transcription: {
      rawCharCount: rawTranscript ? rawTranscript.length : 0,
      formattedCharCount: formattedTranscript ? formattedTranscript.length : 0
    }
  };

  if (INCLUDE_TRANSCRIPT_IN_LOGS) {
    logEntry.transcription.rawDiarizedTranscript = rawTranscript;
    logEntry.transcription.formattedTranscript = formattedTranscript;
  }

  try {
    fs.writeFileSync(filepath, JSON.stringify(logEntry, null, 2), 'utf-8');
    console.log(`[Log Service] Transcription log saved: ${filepath}`);
  } catch (err) {
    // Logging should never crash the pipeline — warn and move on
    console.error(`[Log Service] Failed to write log for Call ID ${callId}:`, err.message);
  }
}

module.exports = {
  writeTranscriptionLog,
  LOGS_DIR
};
