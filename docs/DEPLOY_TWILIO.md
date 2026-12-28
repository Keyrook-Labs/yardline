# Deploy Yardline and connect Twilio

## Environment variables

| Variable | Purpose |
| --- | --- |
| `PUBLIC_BASE_URL` | Public HTTPS origin, no trailing slash. Used for callback URLs, signature checks and CORS |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` | Live SMS and outbound calls; the token also enables signature checks. Number in E.164 |
| `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_TWIML_APP_SID` | Voice SDK tokens (see the WebRTC section) |
| `SUPERVISOR_TRANSFER_NUMBER` | E.164 number for warm handoff |
| `ENFORCE_TWILIO_SIGNATURE` | `auto` (default), `true` or `false`. Use `true` in production |
| `OUTBOUND_CALL_ENABLED` | `false` by default |
| `OUTBOUND_API_KEY`, `OUTBOUND_RATE_LIMIT_PER_HOUR` | Outbound protection; limit defaults to 3 |
| `CONSOLE_API_KEY` | Protects console and state APIs (see Console access) |
| `LLM_PROVIDER` | `auto`, `openai`, `anthropic`, `gemini` or `mock` |
| `OPENAI_API_KEY`, `OPENAI_MODEL` | Default model `gpt-4o-mini` |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | Code default `claude-haiku-4-5`. `.env.example` lists an older model, so set this explicitly |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Default model `gemini-2.5-flash` |
| `YARDLINE_DB_PATH` | SQLite file. `/data/yardline.sqlite` in the container |
| `PORT` | Container listen port, default 8080 |

Keep secrets in the platform's secret store. `.dockerignore` excludes `.env`.

## Option A: Fly.io

Edit `app` in `fly.toml`, then:

```sh
fly apps create <app>
fly volumes create yardline_data --region ord --size 1 --app <app>
fly secrets set --app <app> \
  PUBLIC_BASE_URL=https://<app>.fly.dev \
  TWILIO_ACCOUNT_SID=... TWILIO_AUTH_TOKEN=... TWILIO_PHONE_NUMBER=+1... \
  SUPERVISOR_TRANSFER_NUMBER=+1... OPENAI_API_KEY=...
fly deploy --ha=false
```

`--ha=false` creates a single machine. Do not scale past one: call state is in memory.

## Option B: Render

Create a Blueprint from the repository. `render.yaml` defines a Docker service with a 1 GB disk at `/data`. The disk needs a paid instance type. Fill in the prompted secrets, and set `PUBLIC_BASE_URL` to the service URL.

## Option C: Docker

```sh
docker build -t yardline .
docker run --env-file .env -p 8080:8080 -v yardline-data:/data yardline
```

The container path for the database must stay under `/data`; remove `YARDLINE_DB_PATH` from `.env` or set it to `/data/yardline.sqlite`. Twilio needs a public HTTPS/WSS endpoint, so put a TLS proxy or tunnel in front and set `PUBLIC_BASE_URL` to its origin.

The container starts as root only to set ownership of `/data`, then runs the server as uid 10001.

## Verify

```sh
curl https://<host>/api/health
```

Expect `"status":"ok"`, `"twilioConfigured":true`, `"smsEnabled":true` and your `llmProvider`. These flags show that variables are present, not that Twilio accepts them.

## Phone number (PSTN)

1. In the Twilio Console, complete ConversationRelay onboarding and accept the Predictive and Generative AI/ML Features Addendum ([docs](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay)).
2. Buy or select a number with Voice and SMS.
3. Under **A call comes in**, set an HTTP `POST` webhook: `https://<host>/twiml/voice?sessionId=YL-DEMO01`.
4. Call the number.

`sessionId` links phone calls to a web console. To watch them, open `https://<host>`, run this in the browser's developer console, and reload:

```js
localStorage.setItem('yardline.sessionId', 'YL-DEMO01')
```

Use 6–64 letters, digits, `_` or `-`. The console replaces shorter IDs, including `demo`.

The signature covers the full URL, so `PUBLIC_BASE_URL` must match the host in the webhook exactly.

## SMS

SMS is sent when the three `TWILIO_*` core variables are set and the caller has an E.164 number. Otherwise it is logged as `simulated_sms`. US long-code senders need [A2P 10DLC registration](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc); check your number's status before a demo. Trial accounts can reach only verified numbers.

## Warm handoff

Set `SUPERVISOR_TRANSFER_NUMBER` to a phone other than the caller's. Without it, the summary is read to the caller.

## WebRTC (Voice SDK)

1. Create an API key and a TwiML App whose Voice URL is `POST https://<host>/twiml/voice`.
2. Set `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_TWIML_APP_SID` and `CONSOLE_API_KEY`.
3. Request a token:

```sh
curl -H "X-Console-Api-Key: $CONSOLE_API_KEY" "https://<host>/api/twilio/token"
```

Pass it to `new Device(token)` from `@twilio/voice-sdk`, then `device.connect({ params: { sessionId: 'YL-DEMO01' } })`.

**Known limitation:** the bundled console's **Twilio** button does not work yet. The server issues tokens only when `CONSOLE_API_KEY` is set, and the web app does not send that key. Use a custom SDK client, or use the PSTN number.

## Outbound calls

Set `OUTBOUND_CALL_ENABLED=true` and a strong `OUTBOUND_API_KEY`.

```sh
curl -X POST https://<host>/api/call/outbound \
  -H "X-Outbound-Api-Key: $OUTBOUND_API_KEY" -H 'Content-Type: application/json' \
  -d '{"to":"+1XXXXXXXXXX","sessionId":"YL-DEMO01"}'
```

Call only people who have agreed to receive the call. Behind a platform proxy, the per-IP limit sees the proxy's address, so it acts as a shared limit.

## Console access

The bundled console cannot send `CONSOLE_API_KEY`. You have two choices:

| Setting | Effect |
| --- | --- |
| Unset (demo) | The console works. Anyone who knows a session ID can read its state and reset it |
| Set | State APIs and the console socket are protected. The bundled console stops updating |

Every PSTN call without a `sessionId` is also visible under `demo`. Use the unset option only with the synthetic demo fleet, and pick a hard-to-guess session ID.

## Simulator in production

The browser simulator connects to `/ws/relay` without a Twilio signature, so a deployment that enforces signatures rejects it. Run the simulator locally (see the README). Do not disable signatures on a public deployment to use it.
