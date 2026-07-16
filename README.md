# Call Transcriber

Small Node polling service that searches HubSpot for newly logged calls, fetches each call recording URL, transcribes the audio with Deepgram, maps speaker roles with OpenAI, and writes the formatted transcript back to the HubSpot call `transcript` property.

## Requirements

Create a `.env` file with:

```bash
PORT=3000
HUBSPOT_ACCESS_TOKEN=your_hubspot_private_app_token
DEEPGRAM_API_KEY=your_deepgram_api_key
DEEPGRAM_MODEL=nova-3
DEEPGRAM_KEYTERMS=Spyne
OPENAI_API_KEY=your_openai_api_key
HUBSPOT_TRANSCRIPT_PROPERTY=transcript
POLLING_ENABLED=true
POLLING_INTERVAL_MS=60000
POLLING_LOOKBACK_MINUTES=240
POLLING_MAX_CALLS_PER_TICK=10
DEEPGRAM_MAX_RETRIES=3
DEEPGRAM_RETRY_DELAY_MS=5000
STORE_TRANSCRIPTION_LOGS=false
```

`HUBSPOT_TRANSCRIPT_PROPERTY` defaults to `transcript` if it is not set.

`DEEPGRAM_MODEL` defaults to `nova-3`. `DEEPGRAM_KEYTERMS` is a comma-separated list of domain terms (product names, company names) whose recognition Deepgram should boost; it only applies to nova-3 models. Set `DEEPGRAM_MODEL=nova-2-phonecall` to roll back to the previous model.

## Secrets Handoff

The production `.env` is committed to this repo as `secrets.env.enc`, encrypted with AES-256. The passphrase is shared out-of-band — ask Kaustubh. To decrypt into a working `.env`:

```bash
openssl enc -d -aes-256-cbc -md sha512 -pbkdf2 -iter 600000 -in secrets.env.enc -out .env -pass pass:'PASSPHRASE_SHARED_SEPARATELY'
```

The bundle intentionally excludes `OPENAI_API_KEY`. Create your own key at platform.openai.com and fill in the placeholder line after decrypting.

Delete `secrets.env.enc` from the repo once the handoff is complete, and rotate any key that gets exposed in plaintext anywhere.

## Local Development

Install dependencies:

```bash
npm ci
```

Start the polling service:

```bash
npm start
```

The service exposes:

- Health check: `GET http://localhost:3000/health`
- Runtime status: `GET http://localhost:3000/status`

## Local Background Runner

Local background runtime uses macOS `launchd`, not PM2:

```bash
launchctl print gui/$(id -u)/com.kaustubh.call-transcriber
```

Restart the local worker after changing `.env` or code:

```bash
launchctl kickstart -k gui/$(id -u)/com.kaustubh.call-transcriber
```

The automation is polling-based, so it only needs one durable Node process running with `POLLING_ENABLED=true`.

## Automation Flow

1. Every polling tick, the service searches recent HubSpot call records.
2. It selects calls that have `hs_call_recording_url`, an empty `transcript` property, and an eligible connected call outcome.
3. The service queues matching call IDs for background processing.
4. The worker fetches `hs_call_recording_url` from HubSpot and waits for it to appear if needed.
5. Deepgram transcribes the HTTPS recording URL with phone-call diarization.
6. OpenAI returns a strict JSON mapping from Deepgram speaker IDs to `SDR`, `Receptionist`, and `Customer`.
7. The service applies that mapping to the original Deepgram turns, then runs deterministic corrections for obvious outbound-call cues such as Spyne pitch language, receptionist transfers, and customer objections.
8. The plain-text transcript is written back to the HubSpot call property configured by `HUBSPOT_TRANSCRIPT_PROPERTY`.

Calls are skipped while queued, in progress, recently completed, or already transcribed in HubSpot, so restarts and overlapping polling windows do not rewrite completed calls.

## Eligible Call Outcomes

Only these HubSpot `hs_call_disposition` values are processed:

- `C - Call Drop`
- `C - Callback High Intent`
- `C - Callback Low Intent`
- `C - Gave a referral`
- `C - Language Barrier`
- `C - Meeting Reminder`
- `C - Meeting Rescheduled`
- `C - Meeting Scheduled`
- `C - Not a Right POC`
- `C - Not Interested`
- `Connected`

NC outcomes are intentionally not processed.

## Security Notes

Transcript logs are disabled by default. Set `STORE_TRANSCRIPTION_LOGS=true` to store local metadata logs, and set `INCLUDE_TRANSCRIPT_IN_LOGS=true` only if you intentionally want raw and formatted transcript text written to disk.

## Cleanup Existing HTML Transcripts

If old transcripts were written with HTML tags, clean them in place:

```bash
npm run cleanup:html
```

Optional limits:

```bash
CLEANUP_LOOKBACK_MINUTES=1440 CLEANUP_MAX_UPDATES=200 npm run cleanup:html
```

## Testing Notes

Run the standalone mock flow:

```bash
npm run test:mock
```

Run the local speaker-mapping checks without calling HubSpot, Deepgram, or OpenAI:

```bash
npm run test:speaker-map
```

Running the mock test with a HubSpot call ID is a dry-run by default:

```bash
node src/testMockCall.js <HubSpotCallID>
```

Add `--write` only when you intentionally want to update HubSpot:

```bash
node src/testMockCall.js <HubSpotCallID> --write
```
