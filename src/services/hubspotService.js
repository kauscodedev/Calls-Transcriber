const axios = require('axios');

const HUBSPOT_ACCESS_TOKEN = process.env.HUBSPOT_ACCESS_TOKEN;
const TRANSCRIPT_PROPERTY = process.env.HUBSPOT_TRANSCRIPT_PROPERTY || 'transcript';
const HUBSPOT_TIMEOUT_MS = Number.parseInt(process.env.HUBSPOT_TIMEOUT_MS || '30000', 10);
const RECORDING_MAX_RETRIES = Number.parseInt(process.env.HUBSPOT_RECORDING_MAX_RETRIES || '12', 10);
const RECORDING_RETRY_DELAY_MS = Number.parseInt(process.env.HUBSPOT_RECORDING_RETRY_DELAY_MS || '10000', 10);
const SEARCH_PAGE_SIZE = 100;

const hubspotClient = axios.create({
  baseURL: 'https://api.hubapi.com',
  timeout: HUBSPOT_TIMEOUT_MS,
  headers: {
    Accept: 'application/json'
  }
});

function assertSafePropertyName(propertyName) {
  if (!/^[a-zA-Z0-9_]+$/.test(propertyName)) {
    throw new Error(`Invalid HubSpot property name configured: ${propertyName}`);
  }
}

function assertSafeCallId(callId) {
  if (!/^\d+$/.test(String(callId))) {
    throw new Error(`Invalid HubSpot call ID: ${callId}`);
  }
}

/**
 * Fetch call object details from HubSpot.
 * Includes a polling retry mechanism in case the recording URL is not populated yet.
 * 
 * @param {string} callId HubSpot Call Object ID
 * @param {number} maxRetries Number of retries to wait for the recording URL
 * @param {number} delayMs Delay between retries in milliseconds
 * @returns {Promise<Object>} Call properties including hs_call_recording_url
 */
async function getCallDetails(callId, maxRetries = RECORDING_MAX_RETRIES, delayMs = RECORDING_RETRY_DELAY_MS) {
  if (!HUBSPOT_ACCESS_TOKEN) {
    throw new Error('HUBSPOT_ACCESS_TOKEN is not configured in environment variables.');
  }

  assertSafeCallId(callId);
  assertSafePropertyName(TRANSCRIPT_PROPERTY);
  const propertiesToFetch = [
    'hs_call_recording_url',
    'hs_call_title',
    'hs_call_body',
    'hs_createdate',
    TRANSCRIPT_PROPERTY
  ].join(',');

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    console.log(`[HubSpot Service] Fetching call ${callId} details (Attempt ${attempt}/${maxRetries})...`);

    try {
      const response = await hubspotClient.get(`/crm/v3/objects/calls/${callId}`, {
        params: {
          properties: propertiesToFetch
        },
        headers: {
          Authorization: `Bearer ${HUBSPOT_ACCESS_TOKEN}`
        }
      });

      const properties = response.data.properties;
      const recordingUrl = properties.hs_call_recording_url;

      if (recordingUrl) {
        console.log(`[HubSpot Service] Successfully retrieved recording URL for call ${callId}.`);
        return properties;
      }

      if (attempt < maxRetries) {
        console.log(`[HubSpot Service] Call ${callId} has no recording URL yet. Waiting ${delayMs / 1000}s to retry...`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      } else {
        console.warn(`[HubSpot Service] Warning: Call ${callId} has no recording URL after ${maxRetries} attempts.`);
        return properties;
      }
    } catch (error) {
      console.error(`[HubSpot Service] Error fetching call ${callId} details (Attempt ${attempt}):`, error.response?.data || error.message);

      if (attempt === maxRetries) {
        throw error;
      }
      console.log(`[HubSpot Service] Waiting ${delayMs / 1000}s before retrying due to fetch error...`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * Update the 'transcript' property of a call object in HubSpot.
 * 
 * @param {string} callId HubSpot Call Object ID
 * @param {string} transcript Labeled and formatted transcript text
 * @returns {Promise<Object>} The updated call object properties
 */
async function updateCallTranscript(callId, transcript) {
  if (!HUBSPOT_ACCESS_TOKEN) {
    throw new Error('HUBSPOT_ACCESS_TOKEN is not configured in environment variables.');
  }

  assertSafeCallId(callId);
  assertSafePropertyName(TRANSCRIPT_PROPERTY);

  console.log(`[HubSpot Service] Writing transcript back to call ${callId}...`);

  try {
    const response = await hubspotClient.patch(`/crm/v3/objects/calls/${callId}`, {
      properties: {
        [TRANSCRIPT_PROPERTY]: transcript
      }
    }, {
      headers: {
        Authorization: `Bearer ${HUBSPOT_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      }
    });

    console.log(`[HubSpot Service] Successfully updated transcript property for call ${callId}`);
    return response.data.properties;
  } catch (error) {
    console.error(`[HubSpot Service] Error updating transcript for call ${callId}:`, error.response?.data || error.message);
    throw error;
  }
}

/**
 * Search recent HubSpot calls that have recordings but do not have a transcript yet.
 *
 * @param {Object} opts
 * @param {Date} opts.since Only include calls created at or after this timestamp.
 * @param {number} opts.limit Maximum number of calls to return.
 * @returns {Promise<Array<{id: string, createdAt: string, title: string|null}>>}
 */
async function listRecentUntranscribedCalls({ since, limit = 10 }) {
  if (!HUBSPOT_ACCESS_TOKEN) {
    throw new Error('HUBSPOT_ACCESS_TOKEN is not configured in environment variables.');
  }

  if (!(since instanceof Date) || Number.isNaN(since.getTime())) {
    throw new Error('A valid since Date is required to search recent calls.');
  }

  assertSafePropertyName(TRANSCRIPT_PROPERTY);

  const calls = [];
  let after;

  do {
    const response = await hubspotClient.post('/crm/v3/objects/calls/search', {
      limit: Math.min(SEARCH_PAGE_SIZE, Math.max(limit - calls.length, 1)),
      after,
      sorts: [
        {
          propertyName: 'hs_createdate',
          direction: 'ASCENDING'
        }
      ],
      properties: [
        'hs_createdate',
        'hs_call_title',
        'hs_call_recording_url',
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
              propertyName: 'hs_call_recording_url',
              operator: 'HAS_PROPERTY'
            }
          ]
        }
      ]
    }, {
      headers: {
        Authorization: `Bearer ${HUBSPOT_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      }
    });

    for (const result of response.data.results || []) {
      const properties = result.properties || {};
      const transcript = properties[TRANSCRIPT_PROPERTY];

      if (transcript && String(transcript).trim() !== '') {
        continue;
      }

      calls.push({
        id: result.id,
        createdAt: properties.hs_createdate,
        title: properties.hs_call_title || null
      });

      if (calls.length >= limit) {
        break;
      }
    }

    after = response.data.paging?.next?.after;
  } while (after && calls.length < limit);

  return calls;
}

module.exports = {
  getCallDetails,
  updateCallTranscript,
  listRecentUntranscribedCalls,
  TRANSCRIPT_PROPERTY
};
