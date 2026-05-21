const crypto = require('crypto');

const CLIENT_SECRET = process.env.HUBSPOT_CLIENT_SECRET;
const SKIP_SIGNATURE_VERIFICATION = process.env.HUBSPOT_SKIP_SIGNATURE_VERIFICATION === 'true';
const MAX_SIGNATURE_AGE_MS = Number.parseInt(process.env.HUBSPOT_SIGNATURE_MAX_AGE_MS || '300000', 10);
const PUBLIC_WEBHOOK_BASE_URL = process.env.PUBLIC_WEBHOOK_BASE_URL;

const DECODE_REPLACEMENTS = {
  '%3A': ':',
  '%2F': '/',
  '%3F': '?',
  '%40': '@',
  '%21': '!',
  '%24': '$',
  '%27': "'",
  '%28': '(',
  '%29': ')',
  '%2A': '*',
  '%2C': ',',
  '%3B': ';'
};

function verifyHubSpotRequest(req) {
  if (SKIP_SIGNATURE_VERIFICATION) {
    return { valid: true, reason: 'signature verification skipped by configuration' };
  }

  if (!CLIENT_SECRET) {
    return { valid: false, reason: 'HUBSPOT_CLIENT_SECRET is not configured' };
  }

  const version = req.headers['x-hubspot-signature-version'];
  const v3Signature = req.headers['x-hubspot-signature-v3'];

  if (v3Signature) {
    return verifyV3Signature(req, v3Signature);
  }

  const legacySignature = req.headers['x-hubspot-signature'];
  if (!legacySignature) {
    return { valid: false, reason: 'HubSpot signature header is missing' };
  }

  if (version === 'v2') {
    return verifyV2Signature(req, legacySignature);
  }

  return verifyV1Signature(req, legacySignature);
}

function verifyV3Signature(req, signature) {
  const timestamp = req.headers['x-hubspot-request-timestamp'];
  const timestampMs = Number.parseInt(timestamp, 10);

  if (!Number.isFinite(timestampMs)) {
    return { valid: false, reason: 'HubSpot timestamp is missing or invalid' };
  }

  if (Math.abs(Date.now() - timestampMs) > MAX_SIGNATURE_AGE_MS) {
    return { valid: false, reason: 'HubSpot timestamp is outside the allowed window' };
  }

  const source = `${req.method}${getRequestUri(req)}${req.rawBody || ''}${timestamp}`;
  const expected = crypto.createHmac('sha256', CLIENT_SECRET).update(source, 'utf8').digest('base64');

  return {
    valid: timingSafeEqual(expected, signature),
    reason: 'v3 signature mismatch'
  };
}

function verifyV2Signature(req, signature) {
  const source = `${CLIENT_SECRET}${req.method}${getRequestUri(req)}${req.rawBody || ''}`;
  const expected = crypto.createHash('sha256').update(source, 'utf8').digest('hex');

  return {
    valid: timingSafeEqual(expected, signature),
    reason: 'v2 signature mismatch'
  };
}

function verifyV1Signature(req, signature) {
  const source = `${CLIENT_SECRET}${req.rawBody || ''}`;
  const expected = crypto.createHash('sha256').update(source, 'utf8').digest('hex');

  return {
    valid: timingSafeEqual(expected, signature),
    reason: 'v1 signature mismatch'
  };
}

function getRequestUri(req) {
  if (PUBLIC_WEBHOOK_BASE_URL) {
    return decodeHubSpotUri(new URL(req.originalUrl, PUBLIC_WEBHOOK_BASE_URL).toString());
  }

  const forwardedProto = getFirstHeaderValue(req.headers['x-forwarded-proto']);
  const forwardedHost = getFirstHeaderValue(req.headers['x-forwarded-host']);
  const protocol = forwardedProto || req.protocol;
  const host = forwardedHost || req.get('host');

  return decodeHubSpotUri(`${protocol}://${host}${req.originalUrl}`);
}

function decodeHubSpotUri(uri) {
  return Object.entries(DECODE_REPLACEMENTS).reduce(
    (decoded, [encoded, replacement]) => decoded.replace(new RegExp(encoded, 'gi'), replacement),
    uri
  );
}

function getFirstHeaderValue(value) {
  if (!value) {
    return null;
  }
  return String(value).split(',')[0].trim();
}

function timingSafeEqual(expected, actual) {
  const expectedBuffer = Buffer.from(String(expected));
  const actualBuffer = Buffer.from(String(actual || ''));

  if (expectedBuffer.length !== actualBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

module.exports = {
  verifyHubSpotRequest,
  decodeHubSpotUri,
  getRequestUri
};
