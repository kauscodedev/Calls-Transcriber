# Call Transcriber

Small Node/Express webhook service that receives HubSpot call events, fetches the call recording URL, transcribes the audio with Deepgram, maps speaker roles with OpenAI, and writes the formatted transcript back to HubSpot.

## Requirements

Create a `.env` file with:

```bash
PORT=3000
HUBSPOT_ACCESS_TOKEN=your_hubspot_private_app_token
DEEPGRAM_API_KEY=your_deepgram_api_key
OPENAI_API_KEY=your_openai_api_key
HUBSPOT_CLIENT_SECRET=your_hubspot_app_client_secret
HUBSPOT_TRANSCRIPT_PROPERTY=transcript
PUBLIC_WEBHOOK_BASE_URL=https://your-deployed-service.example.com
```

`HUBSPOT_TRANSCRIPT_PROPERTY` defaults to `transcript` if it is not set.
`PUBLIC_WEBHOOK_BASE_URL` is optional, but useful when a proxy changes the request host or protocol before the app verifies HubSpot's webhook signature.

## Local Development

Install dependencies:

```bash
npm ci
```

Start the webhook server:

```bash
npm start
```

The service exposes:

- Health check: `GET http://localhost:3000/health`
- HubSpot webhook: `POST http://localhost:3000/webhooks/hubspot`

## Local Background Runner

Local background runtime uses macOS `launchd`, not PM2:

```bash
launchctl print gui/$(id -u)/com.kaustubh.call-transcriber
```

Restart the local worker after changing `.env` or code:

```bash
launchctl kickstart -k gui/$(id -u)/com.kaustubh.call-transcriber
```

Local launchd is only a backup/development runner. Production webhook delivery should use Render.

## Production on Render

Deploy this repository as a Render web service:

- Runtime: Node
- Branch: `main`
- Build command: `npm ci`
- Start command: `npm start`
- Instance: Starter or higher, so the service does not sleep between HubSpot webhooks

Set these Render environment variables:

```bash
HUBSPOT_ACCESS_TOKEN=...
DEEPGRAM_API_KEY=...
OPENAI_API_KEY=...
HUBSPOT_CLIENT_SECRET=...
HUBSPOT_TRANSCRIPT_PROPERTY=transcript
STORE_TRANSCRIPTION_LOGS=false
NODE_ENV=production
```

Do not set `HUBSPOT_SKIP_SIGNATURE_VERIFICATION` in Render.

After deployment, configure the HubSpot webhook URL as:

```bash
https://YOUR-RENDER-SERVICE.onrender.com/webhooks/hubspot
```

## Automation Flow

1. HubSpot sends a call creation webhook to `/webhooks/hubspot`.
2. The service verifies the HubSpot request signature before accepting the event.
3. The service queues the call ID for background processing and acknowledges HubSpot immediately.
4. The worker fetches `hs_call_recording_url` from HubSpot and waits for it to appear if needed.
5. Deepgram transcribes the HTTPS recording URL with phone-call diarization.
6. OpenAI maps diarized speaker IDs into `SDR`, `Receptionist`, and `Customer` labels.
7. The sanitized transcript is written back to the HubSpot call property configured by `HUBSPOT_TRANSCRIPT_PROPERTY`.

Duplicate webhook deliveries are skipped while a call is queued, in progress, recently completed, or already has a transcript in HubSpot.

## Security Notes

Webhook signature verification is enabled by default and requires `HUBSPOT_CLIENT_SECRET`. For local development only, set `HUBSPOT_SKIP_SIGNATURE_VERIFICATION=true` if you need to post unsigned test payloads.

Transcript logs are disabled by default. Set `STORE_TRANSCRIPTION_LOGS=true` to store local metadata logs, and set `INCLUDE_TRANSCRIPT_IN_LOGS=true` only if you intentionally want raw and formatted transcript text written to disk.

## Testing Notes

Run the standalone mock flow:

```bash
npm run test:mock
```

Running the mock test with a HubSpot call ID is a dry-run by default:

```bash
node src/testMockCall.js <HubSpotCallID>
```

Add `--write` only when you intentionally want to update HubSpot:

```bash
node src/testMockCall.js <HubSpotCallID> --write
```
