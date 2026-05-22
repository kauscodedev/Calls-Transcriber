const OpenAI = require('openai');

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const OPENAI_TIMEOUT_MS = Number.parseInt(process.env.OPENAI_TIMEOUT_MS || '60000', 10);
const VALID_ROLES = new Set(['SDR', 'Receptionist', 'Customer']);

let openai;
if (OPENAI_API_KEY) {
  openai = new OpenAI({
    apiKey: OPENAI_API_KEY,
    timeout: OPENAI_TIMEOUT_MS
  });
}

function formatTranscriptPlainText(transcript) {
  return transcript
    .replace(/^```(?:html)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(['"]).*?\1/gi, '')
    .replace(/\s+(href|src)\s*=\s*(['"])\s*(?:javascript|data):.*?\2/gi, '')
    .replace(/<\s*hr\s*\/?>/gi, '\n')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*\/p\s*>/gi, '\n')
    .replace(/<\s*p\b[^>]*>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => !/^speaker mapping\s*:/i.test(line))
    .join('\n')
    .trim();
}

function parseDiarizedTranscript(rawTranscript) {
  return String(rawTranscript || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      const match = line.match(/^Speaker\s+([A-Za-z0-9_-]+)\s*:\s*(.+)$/i);
      if (!match) {
        return {
          speakerId: 'unknown',
          text: line,
          originalLine: line,
          index
        };
      }

      return {
        speakerId: `Speaker ${match[1]}`,
        text: match[2].trim(),
        originalLine: line,
        index
      };
    });
}

function uniqueSpeakerIds(turns) {
  return [...new Set(turns.map((turn) => turn.speakerId).filter((speakerId) => speakerId !== 'unknown'))];
}

function countMatches(text, patterns) {
  const normalizedText = text.toLowerCase();
  return patterns.reduce((score, pattern) => score + (pattern.test(normalizedText) ? 1 : 0), 0);
}

const SDR_PATTERNS = [
  /\b(spyne|spine)\b/,
  /\bcalling from\b/,
  /\bi(?:'m| am) (?:calling|reaching out) (?:from|with)\b/,
  /\bmy name is\b/,
  /\blooking to speak\b/,
  /\bspeak (?:with|to)\b.*\b(general manager|gm|sales manager|gsm|owner|service manager|bdc)\b/,
  /\b(general manager|gm|sales manager|gsm|owner|service manager|bdc manager)\b/,
  /\bwebsite leads?\b/,
  /\bafter[- ]?hours?\b/,
  /\bvoice ai\b/,
  /\bai voice\b/,
  /\bvoice bots?\b/,
  /\bautomate\b/,
  /\bdealerships? like yours\b/,
  /\bwe (?:help|launched|built|offer|work with)\b/,
  /\bnew product\b/,
  /\bdemo\b/,
  /\bbook(?:ing)? (?:appointments?|sales appointments?)\b/,
  /\bcrm\b/
];

const RECEPTIONIST_PATTERNS = [
  /\b(thank you|thanks) for calling\b/,
  /\bhow (?:can|may) i (?:help|direct|assist)\b/,
  /\bwho(?:'s| is) calling\b/,
  /\bwho can i say is calling\b/,
  /\bone moment\b/,
  /\bhold (?:on|please)\b/,
  /\blet me (?:check|see|transfer|try)\b/,
  /\btransfer(?:ring)? you\b/,
  /\bfront desk\b/,
  /\breception\b/,
  /\bplease listen carefully\b/,
  /\bpress \d\b/,
  /\bmain menu\b/,
  /\bextension\b/
];

const CUSTOMER_PATTERNS = [
  /\bnot interested\b/,
  /\bno thank you\b/,
  /\bno thanks\b/,
  /\bwhat is this regarding\b/,
  /\bwhat(?:'s| is) this about\b/,
  /\bfrom where\b/,
  /\bwho is this\b/,
  /\bwhere are you calling from\b/,
  /\bwrong (?:person|number|department)\b/,
  /\bcall (?:me|us) back\b/,
  /\bsend (?:me|us) (?:an )?email\b/,
  /\bhow much\b/,
  /\bcost\b/,
  /\bpricing\b/,
  /\bwe already\b/,
  /\bour (?:bdc|team|crm|system)\b/,
  /\bi(?:'m| am) (?:the )?(?:general manager|gm|sales manager|owner|service manager|bdc manager)\b/
];

function scoreSpeakerTurns(turns) {
  const scoresBySpeaker = {};

  for (const turn of turns) {
    if (turn.speakerId === 'unknown') {
      continue;
    }

    if (!scoresBySpeaker[turn.speakerId]) {
      scoresBySpeaker[turn.speakerId] = {
        sdr: 0,
        receptionist: 0,
        customer: 0,
        turns: 0,
        firstTurnIndex: turn.index,
        sample: turn.text
      };
    }

    const score = scoresBySpeaker[turn.speakerId];
    score.turns += 1;
    score.sdr += countMatches(turn.text, SDR_PATTERNS);
    score.receptionist += countMatches(turn.text, RECEPTIONIST_PATTERNS);
    score.customer += countMatches(turn.text, CUSTOMER_PATTERNS);
  }

  return scoresBySpeaker;
}

function normalizeRole(role) {
  const normalized = String(role || '').trim().toLowerCase();

  if (normalized.includes('sdr') || normalized.includes('sales development') || normalized.includes('rep')) {
    return 'SDR';
  }
  if (normalized.includes('reception') || normalized.includes('gatekeeper') || normalized.includes('ivr') || normalized.includes('operator')) {
    return 'Receptionist';
  }
  if (normalized.includes('customer') || normalized.includes('prospect') || normalized.includes('manager') || normalized.includes('decision')) {
    return 'Customer';
  }

  return null;
}

function extractSpeakerMapping(content) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    const jsonMatch = String(content || '').match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('OpenAI did not return a JSON speaker mapping.');
    }
    parsed = JSON.parse(jsonMatch[0]);
  }

  const rawMapping = parsed.mapping || parsed.speaker_mapping || parsed.speakers || parsed;
  const normalizedMapping = {};

  for (const [key, value] of Object.entries(rawMapping || {})) {
    const speakerMatch = String(key).match(/speaker[_\s-]*(\w+)/i);
    if (!speakerMatch) {
      continue;
    }

    const role = typeof value === 'string' ? value : value?.role;
    const normalizedRole = normalizeRole(role);
    if (normalizedRole) {
      normalizedMapping[`Speaker ${speakerMatch[1]}`] = normalizedRole;
    }
  }

  return normalizedMapping;
}

function chooseRoleFromScores(score, fallbackRole = 'Customer') {
  if (!score) {
    return fallbackRole;
  }

  if (score.receptionist >= 2 && score.receptionist >= score.customer && score.receptionist >= score.sdr) {
    return 'Receptionist';
  }

  if (score.sdr >= 2 && score.sdr >= score.customer + 1 && score.sdr >= score.receptionist + 1) {
    return 'SDR';
  }

  if (score.customer >= 1 && score.customer >= score.receptionist && score.customer >= score.sdr) {
    return 'Customer';
  }

  return VALID_ROLES.has(fallbackRole) ? fallbackRole : 'Customer';
}

function repairSpeakerMapping(mapping, turns) {
  const speakerIds = uniqueSpeakerIds(turns);
  const scoresBySpeaker = scoreSpeakerTurns(turns);
  const repaired = {};

  for (const speakerId of speakerIds) {
    repaired[speakerId] = normalizeRole(mapping[speakerId]) || chooseRoleFromScores(scoresBySpeaker[speakerId], 'Customer');
  }

  const obviousSdrCandidates = speakerIds
    .map((speakerId) => ({ speakerId, score: scoresBySpeaker[speakerId] || {} }))
    .filter(({ score }) => score.sdr >= 2 && score.sdr >= (score.receptionist || 0) + 1)
    .sort((a, b) => {
      const aScore = (a.score.sdr || 0) - (a.score.customer || 0) - (a.score.receptionist || 0);
      const bScore = (b.score.sdr || 0) - (b.score.customer || 0) - (b.score.receptionist || 0);
      return bScore - aScore;
    });

  if (obviousSdrCandidates.length > 0) {
    repaired[obviousSdrCandidates[0].speakerId] = 'SDR';
  }

  const mappedSdrIds = speakerIds.filter((speakerId) => repaired[speakerId] === 'SDR');
  const bestSdrId = obviousSdrCandidates[0]?.speakerId || mappedSdrIds[0];

  for (const speakerId of speakerIds) {
    const score = scoresBySpeaker[speakerId] || {};

    if (speakerId === bestSdrId) {
      repaired[speakerId] = 'SDR';
      continue;
    }

    const looksLikeReceptionist = score.receptionist >= 2 && score.receptionist >= score.customer && score.receptionist >= score.sdr;
    const looksLikeCustomer = score.customer >= 1 && score.customer >= score.receptionist && score.customer >= score.sdr;
    const incorrectlyMarkedSdr = repaired[speakerId] === 'SDR' && score.sdr < 2;

    if (looksLikeReceptionist || incorrectlyMarkedSdr) {
      repaired[speakerId] = looksLikeReceptionist ? 'Receptionist' : chooseRoleFromScores(score, 'Customer');
    } else if (looksLikeCustomer) {
      repaired[speakerId] = 'Customer';
    }
  }

  if (speakerIds.length === 2 && bestSdrId) {
    for (const speakerId of speakerIds) {
      if (speakerId !== bestSdrId && repaired[speakerId] === 'Receptionist' && (scoresBySpeaker[speakerId]?.receptionist || 0) < 2) {
        repaired[speakerId] = 'Customer';
      }
    }
  }

  return repaired;
}

function roleForTurn(mappedRole, text) {
  const sdrScore = countMatches(text, SDR_PATTERNS);
  const receptionistScore = countMatches(text, RECEPTIONIST_PATTERNS);
  const customerScore = countMatches(text, CUSTOMER_PATTERNS);

  if (sdrScore >= 2 && sdrScore >= receptionistScore + 1 && sdrScore >= customerScore) {
    return 'SDR';
  }

  if (receptionistScore >= 2 && receptionistScore >= sdrScore && receptionistScore >= customerScore) {
    return 'Receptionist';
  }

  if (mappedRole === 'SDR' && customerScore >= 2 && sdrScore === 0) {
    return 'Customer';
  }

  return VALID_ROLES.has(mappedRole) ? mappedRole : 'Customer';
}

function formatTranscriptFromMapping(rawTranscript, mapping) {
  const turns = parseDiarizedTranscript(rawTranscript);

  if (turns.length === 0) {
    return '';
  }

  const formattedLines = turns.map((turn) => {
    if (turn.speakerId === 'unknown') {
      return turn.text;
    }

    const mappedRole = mapping[turn.speakerId] || 'Customer';
    const role = roleForTurn(mappedRole, turn.text);
    return `${role}: ${turn.text}`;
  });

  return formatTranscriptPlainText(formattedLines.join('\n'));
}

/**
 * Intelligent speaker role mapping using OpenAI GPT-4o-mini.
 * Identifies SDR, Receptionist, and Customer with a strict JSON mapping first,
 * then formats the transcript deterministically from the original diarized turns.
 * 
 * @param {string} rawTranscript Raw diarized transcript (e.g. "Speaker 0: Hello...")
 * @returns {Promise<string>} Plain-text CRM-ready transcript
 */
async function mapSpeakersToRoles(rawTranscript) {
  if (!openai) {
    throw new Error('OPENAI_API_KEY is not configured in environment variables.');
  }

  console.log('[OpenAI Service] Analyzing transcript and mapping speaker IDs to roles...');

  const turns = parseDiarizedTranscript(rawTranscript);
  const speakerIds = uniqueSpeakerIds(turns);

  if (speakerIds.length === 0) {
    console.warn('[OpenAI Service] No speaker IDs found. Returning sanitized transcript without role mapping.');
    return formatTranscriptPlainText(rawTranscript);
  }

  const systemPrompt = `You are a high-performance CRM speaker-mapping agent.
Analyze the provided outbound call transcript between an SDR (Sales Development Representative) from "Spyne" and an automotive dealership in the US.

CONTEXT & ROLES DEFINITION:
1. **SDR (Sales Development Representative)**: An agent representing "Spyne". The SDR initiates the call, pitches Spyne's automotive solutions, and asks to speak with decision-makers like the General Manager (GM) or Sales Manager.
   * Spyne Products: AI Voice Bots (to handle after-hour sales and service calls) and Merchandising Solutions (AI-driven inventory image/video tools).
2. **Receptionist**: The dealership staff member who answers the incoming phone call first, greets the caller (e.g., "Thanks for calling Honda, how can I help you?"), asks who is calling, and routes or transfers the call to a manager.
3. **Customer**: The dealership decision maker who receives the transfer or answers a direct call. Titles include: General Manager (GM), General Sales Manager (GSM), Sales Manager, BDC Manager, Service Manager, or Owner. They discuss Spyne's products, ask questions, object to the pitch, or show interest.

OBJECTIVE:
Return ONLY a JSON object that maps every observed speaker ID to one role: "SDR", "Receptionist", or "Customer".
Do not rewrite the transcript.
Do not include explanations, markdown, code fences, or a speaker mapping header.

CRITICAL OUTBOUND-CALL RULES:
- In most outbound calls, the first human speaker is the receiver, receptionist, gatekeeper, IVR, or customer. Do not label the first speaker as SDR unless they clearly pitch Spyne or say they are calling from Spyne.
- The speaker saying they are calling from Spyne/Spine, asking for the GM/GSM/Sales Manager/Owner, pitching voice AI, after-hours calls, website leads, demos, BDC coverage, or dealership automation is the SDR.
- The speaker saying "thank you for calling", "how may I direct your call", "who's calling", "one moment", or transferring/routing the call is Receptionist.
- The speaker asking "what is this regarding", objecting, asking about price, saying not interested, or discussing their dealership's process is Customer.
- A customer would not pitch Spyne's product to the SDR. If a speaker pitches Spyne, map that speaker to SDR even if another clue is ambiguous.

JSON shape:
{
  "mapping": {
    "Speaker 0": "Receptionist",
    "Speaker 1": "SDR",
    "Speaker 2": "Customer"
  }
}`;

  try {
    const response = await openai.chat.completions.create({
      model: OPENAI_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Observed speaker IDs: ${speakerIds.join(', ')}\n\nMap the speakers in this transcript:\n\n${rawTranscript}` }
      ],
      response_format: { type: 'json_object' },
      temperature: 0
    });

    const mappingContent = response.choices?.[0]?.message?.content;
    if (!mappingContent) {
      throw new Error('Empty response received from OpenAI API.');
    }

    const modelMapping = extractSpeakerMapping(mappingContent);
    const repairedMapping = repairSpeakerMapping(modelMapping, turns);
    const formattedTranscript = formatTranscriptFromMapping(rawTranscript, repairedMapping);

    console.log('[OpenAI Service] Speaker mapping and deterministic formatting completed successfully.');
    return formattedTranscript;
  } catch (error) {
    console.error('[OpenAI Service] Error mapping speakers via OpenAI:', error.message);
    throw error;
  }
}

module.exports = {
  extractSpeakerMapping,
  formatTranscriptPlainText,
  formatTranscriptFromMapping,
  mapSpeakersToRoles,
  parseDiarizedTranscript,
  repairSpeakerMapping,
  sanitizeTranscriptHtml: formatTranscriptPlainText
};
