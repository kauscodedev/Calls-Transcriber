const axios = require('axios');

const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY;
const DEEPGRAM_MODEL = process.env.DEEPGRAM_MODEL || 'nova-3';
// keyterm prompting is only supported by nova-3 models; boosts recognition of domain terms
const DEEPGRAM_KEYTERMS = (process.env.DEEPGRAM_KEYTERMS || '')
  .split(',')
  .map((term) => term.trim())
  .filter(Boolean);
const DEEPGRAM_TIMEOUT_MS = Number.parseInt(process.env.DEEPGRAM_TIMEOUT_MS || '120000', 10);
const DEEPGRAM_MAX_RETRIES = Number.parseInt(process.env.DEEPGRAM_MAX_RETRIES || '3', 10);
const DEEPGRAM_RETRY_DELAY_MS = Number.parseInt(process.env.DEEPGRAM_RETRY_DELAY_MS || '5000', 10);

const deepgramClient = axios.create({
  baseURL: 'https://api.deepgram.com',
  timeout: DEEPGRAM_TIMEOUT_MS,
  maxBodyLength: 1024 * 1024,
  maxContentLength: 10 * 1024 * 1024
});

function validateRecordingUrl(audioUrl) {
  let parsedUrl;
  try {
    parsedUrl = new URL(audioUrl);
  } catch (error) {
    throw new Error('Recording URL is invalid.');
  }

  if (parsedUrl.protocol !== 'https:') {
    throw new Error('Recording URL must use HTTPS.');
  }

  return parsedUrl.toString();
}

/**
 * Transcribe a public audio recording URL using Deepgram STT with speaker diarization.
 * 
 * @param {string} audioUrl Publicly accessible call recording URL
 * @returns {Promise<string>} Structured raw transcript with Speaker IDs (e.g. "Speaker 0: ...")
 */
async function transcribeAudio(audioUrl) {
  if (!DEEPGRAM_API_KEY) {
    throw new Error('DEEPGRAM_API_KEY is not configured in environment variables.');
  }

  const validatedAudioUrl = validateRecordingUrl(audioUrl);
  console.log('[Deepgram Service] Sending recording URL to Deepgram for transcription.');

  for (let attempt = 1; attempt <= DEEPGRAM_MAX_RETRIES; attempt++) {
    try {
      return await transcribeAudioOnce(validatedAudioUrl);
    } catch (error) {
      const shouldRetry = isRetryableDeepgramError(error) && attempt < DEEPGRAM_MAX_RETRIES;

      if (!shouldRetry) {
        console.error('[Deepgram Service] Error transcribing audio via Deepgram:', error.response?.data || error.message);
        throw error;
      }

      console.warn(`[Deepgram Service] Transcription attempt ${attempt}/${DEEPGRAM_MAX_RETRIES} failed: ${error.message}. Retrying in ${DEEPGRAM_RETRY_DELAY_MS / 1000}s...`);
      await new Promise((resolve) => setTimeout(resolve, DEEPGRAM_RETRY_DELAY_MS));
    }
  }
}

function buildTranscriptionParams() {
  const params = new URLSearchParams({
    model: DEEPGRAM_MODEL,
    diarize: 'true',      // Enable speaker detection
    smart_format: 'true', // Automatically punctuate, capitalize, format numbers
    paragraphs: 'true'    // Pre-group transcript into paragraphs by speaker
  });

  // keyterm must be a repeated query param and is rejected by non-nova-3 models
  if (DEEPGRAM_MODEL.startsWith('nova-3')) {
    for (const term of DEEPGRAM_KEYTERMS) {
      params.append('keyterm', term);
    }
  }

  return params;
}

async function transcribeAudioOnce(validatedAudioUrl) {
  try {
    const response = await deepgramClient.post(
      '/v1/listen',
      { url: validatedAudioUrl },
      {
        params: buildTranscriptionParams(),
        headers: {
          Authorization: `Token ${DEEPGRAM_API_KEY}`,
          'Content-Type': 'application/json'
        }
      }
    );

    const alternative = response.data?.results?.channels?.[0]?.alternatives?.[0];
    if (!alternative) {
      throw new Error('No transcription alternatives returned from Deepgram API.');
    }

    // 1. Primary parser: Paragraph-level speaker diarization
    const paragraphData = alternative.paragraphs;
    if (paragraphData && paragraphData.paragraphs && paragraphData.paragraphs.length > 0) {
      console.log('[Deepgram Service] Parsing transcript using paragraph-level diarization...');
      const transcriptLines = paragraphData.paragraphs.map(p => {
        const text = p.sentences.map(s => s.text).join(' ').trim();
        return `Speaker ${p.speaker}: ${text}`;
      });
      return transcriptLines.join('\n');
    }

    // 2. Fallback parser: Word-level diarization grouping
    const words = alternative.words;
    if (words && words.length > 0) {
      console.log('[Deepgram Service] Fallback: Parsing transcript using word-level speaker grouping...');
      const transcriptLines = [];
      let currentSpeaker = words[0].speaker;
      let currentSegmentWords = [words[0].word];

      for (let i = 1; i < words.length; i++) {
        const wordObj = words[i];
        if (wordObj.speaker === currentSpeaker) {
          currentSegmentWords.push(wordObj.word);
        } else {
          // Reconstruct the text block
          const text = currentSegmentWords.join(' ').trim();
          transcriptLines.push(`Speaker ${currentSpeaker}: ${text}`);
          // Reset for new speaker
          currentSpeaker = wordObj.speaker;
          currentSegmentWords = [wordObj.word];
        }
      }
      // Add the final speaker block
      const lastText = currentSegmentWords.join(' ').trim();
      transcriptLines.push(`Speaker ${currentSpeaker}: ${lastText}`);

      return transcriptLines.join('\n');
    }

    // 3. Fallback: Return raw un-diarized text if diarization was empty
    console.warn('[Deepgram Service] Warning: Diarization failed or returned no speaker data. Falling back to plain text.');
    return alternative.transcript || 'Audio empty or no transcription could be generated.';

  } catch (error) {
    throw error;
  }
}

function isRetryableDeepgramError(error) {
  if (!error.response) {
    return true;
  }

  const status = error.response.status;
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

module.exports = {
  transcribeAudio,
  isRetryableDeepgramError,
  validateRecordingUrl
};
