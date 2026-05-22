require('dotenv').config();

const axios = require('axios');
const { formatTranscriptPlainText } = require('./services/openaiService');
const {
  ALLOWED_CALL_OUTCOMES,
  TRANSCRIPT_PROPERTY
} = require('./services/hubspotService');

const HUBSPOT_ACCESS_TOKEN = process.env.HUBSPOT_ACCESS_TOKEN;
const LOOKBACK_MINUTES = Number.parseInt(process.env.CLEANUP_LOOKBACK_MINUTES || '1440', 10);
const MAX_UPDATES = Number.parseInt(process.env.CLEANUP_MAX_UPDATES || '200', 10);
const PAGE_SIZE = 100;

const hubspotClient = axios.create({
  baseURL: 'https://api.hubapi.com',
  timeout: 30000,
  headers: {
    Authorization: `Bearer ${HUBSPOT_ACCESS_TOKEN}`,
    'Content-Type': 'application/json',
    Accept: 'application/json'
  }
});

async function main() {
  if (!HUBSPOT_ACCESS_TOKEN) {
    throw new Error('HUBSPOT_ACCESS_TOKEN is not configured in environment variables.');
  }

  const since = new Date(Date.now() - LOOKBACK_MINUTES * 60 * 1000);
  const updated = [];
  let scanned = 0;
  let after;

  do {
    const response = await hubspotClient.post('/crm/v3/objects/calls/search', {
      limit: PAGE_SIZE,
      after,
      sorts: [
        {
          propertyName: 'hs_createdate',
          direction: 'DESCENDING'
        }
      ],
      properties: [
        'hs_createdate',
        'hs_call_title',
        'hs_call_disposition',
        TRANSCRIPT_PROPERTY
      ],
      filterGroups: [
        {
          filters: [
            {
              propertyName: 'hs_createdate',
              operator: 'GTE',
              value: since.toISOString()
            },
            {
              propertyName: 'hs_call_disposition',
              operator: 'IN',
              values: Object.keys(ALLOWED_CALL_OUTCOMES)
            },
            {
              propertyName: TRANSCRIPT_PROPERTY,
              operator: 'HAS_PROPERTY'
            }
          ]
        }
      ]
    });

    for (const call of response.data.results || []) {
      scanned += 1;
      const transcript = call.properties?.[TRANSCRIPT_PROPERTY] || '';

      if (!/<[^>]+>/.test(transcript)) {
        continue;
      }

      const cleanedTranscript = formatTranscriptPlainText(transcript);
      if (!cleanedTranscript || cleanedTranscript === transcript) {
        continue;
      }

      await hubspotClient.patch(`/crm/v3/objects/calls/${call.id}`, {
        properties: {
          [TRANSCRIPT_PROPERTY]: cleanedTranscript
        }
      });

      updated.push({
        id: call.id,
        title: call.properties?.hs_call_title || null,
        beforeChars: transcript.length,
        afterChars: cleanedTranscript.length
      });

      console.log(`[Cleanup] Updated call ${call.id}: ${transcript.length} -> ${cleanedTranscript.length} chars`);

      if (updated.length >= MAX_UPDATES) {
        console.log(JSON.stringify({ scanned, updatedCount: updated.length, updated }, null, 2));
        return;
      }
    }

    after = response.data.paging?.next?.after;
  } while (after);

  console.log(JSON.stringify({ scanned, updatedCount: updated.length, updated }, null, 2));
}

main().catch((error) => {
  console.error('[Cleanup] Failed:', error.response?.data || error.message);
  process.exit(1);
});
