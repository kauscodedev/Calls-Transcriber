const OpenAI = require('openai');

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const OPENAI_TIMEOUT_MS = Number.parseInt(process.env.OPENAI_TIMEOUT_MS || '60000', 10);

let openai;
if (OPENAI_API_KEY) {
  openai = new OpenAI({
    apiKey: OPENAI_API_KEY,
    timeout: OPENAI_TIMEOUT_MS
  });
}

function sanitizeTranscriptHtml(html) {
  return html
    .replace(/^```(?:html)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(['"]).*?\1/gi, '')
    .replace(/\s+(href|src)\s*=\s*(['"])\s*(?:javascript|data):.*?\2/gi, '')
    .replace(/<(?!\/?(?:p|b|strong|i|em|hr|br)\b)[^>]*>/gi, '')
    .replace(/<(strong)\b[^>]*>/gi, '<b>')
    .replace(/<\/strong>/gi, '</b>')
    .replace(/<(em)\b[^>]*>/gi, '<i>')
    .replace(/<\/em>/gi, '</i>')
    .replace(/<(p|b|i|hr|br)\b[^>]*>/gi, '<$1>')
    .trim();
}

/**
 * Intelligent speaker role mapping using OpenAI GPT-4o-mini.
 * Identifies SDR, Receptionist, and Customer based on dialogue semantics and
 * returns a beautifully formatted, CRM-ready HTML transcript.
 * 
 * @param {string} rawTranscript Raw diarized transcript (e.g. "Speaker 0: Hello...")
 * @returns {Promise<string>} Beautifully formatted CRM-ready HTML transcript
 */
async function mapSpeakersToRoles(rawTranscript) {
  if (!openai) {
    throw new Error('OPENAI_API_KEY is not configured in environment variables.');
  }

  console.log('[OpenAI Service] Analyzing transcript and mapping speakers to roles...');

  const systemPrompt = `You are a high-performance CRM transcription processing agent. 
Analyze the provided outbound call transcript between an SDR (Sales Development Representative) from "Spyne" and an automotive dealership in the US.

CONTEXT & ROLES DEFINITION:
1. **SDR (Sales Development Representative)**: An agent representing "Spyne". The SDR initiates the call, pitches Spyne's automotive solutions, and asks to speak with decision-makers like the General Manager (GM) or Sales Manager.
   * Spyne Products: AI Voice Bots (to handle after-hour sales and service calls) and Merchandising Solutions (AI-driven inventory image/video tools).
2. **Receptionist**: The dealership staff member who answers the incoming phone call first, greets the caller (e.g., "Thanks for calling Honda, how can I help you?"), asks who is calling, and routes or transfers the call to a manager.
3. **Customer**: The dealership decision maker who receives the transfer or answers a direct call. Titles include: General Manager (GM), General Sales Manager (GSM), Sales Manager, BDC Manager, Service Manager, or Owner. They discuss Spyne's products, ask questions, object to the pitch, or show interest.

OBJECTIVE:
1. Read the first few turns of the conversation to identify which speaker ID (Speaker 0, Speaker 1, Speaker 2, etc.) corresponds to which role: SDR, Receptionist, or Customer.
2. If there are only 2 speakers (e.g., direct dial, no receptionist answered, or direct transfer), map them to "SDR" and "Customer".
3. Replace the generic "Speaker X" labels with their identified role names: "SDR", "Receptionist", or "Customer".
4. Format the final output as a clean, highly readable HTML transcript suitable for a HubSpot custom rich-text property.
5. Do NOT include any introductory or concluding conversational text from yourself. Only output the processed HTML transcript.

FORMATTING REQUIREMENTS:
- Surround speaker names with bold HTML tags and use clear paragraph structure:
  <p><b>SDR</b>: Hi, is the General Manager available?</p>
  <p><b>Receptionist</b>: Let me check for you. One moment...</p>
  <p><b>Customer</b>: This is Bob, the General Manager. What can I do for you?</p>
- Include a subtle speaker legend at the very top in small italics:
  <p><i>Speaker Mapping: Speaker 0 = SDR | Speaker 1 = Receptionist | Speaker 2 = Customer</i></p>
  <hr>
- Keep spelling, grammar, and sentences intact as transcribed, but format them beautifully.`;

  try {
    const response = await openai.chat.completions.create({
      model: OPENAI_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Please map the speakers and format this transcript:\n\n${rawTranscript}` }
      ],
      temperature: 0.1 // Low temperature for deterministic speaker classification and parsing
    });

    const formattedTranscript = response.choices?.[0]?.message?.content;
    if (!formattedTranscript) {
      throw new Error('Empty response received from OpenAI API.');
    }

    console.log('[OpenAI Service] Speaker mapping and formatting completed successfully.');
    return sanitizeTranscriptHtml(formattedTranscript);
  } catch (error) {
    console.error('[OpenAI Service] Error mapping speakers via OpenAI:', error.message);
    throw error;
  }
}

module.exports = {
  mapSpeakersToRoles,
  sanitizeTranscriptHtml
};
