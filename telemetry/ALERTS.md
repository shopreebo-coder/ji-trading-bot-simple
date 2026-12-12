# FOREX AI ALERT — ntfy integration

This module stores AI alerts in the existing telemetry `events` table and delivers them to an Android ntfy subscription. It does not call trading or broker APIs.

## Server configuration

Set these environment variables on the API service:

- `ALERT_INGEST_TOKEN`: a unique random secret with at least 32 characters. The caller sends it as `Authorization: Bearer <token>`.
- `NTFY_BASE_URL`: `https://ntfy.sh` (or another HTTPS ntfy server).
- `NTFY_TOPIC`: a private, unpredictable topic name containing 16–128 letters, numbers, underscores or hyphens. Use a newly generated value; do not reuse a public/example topic.
- `NTFY_TOKEN`: an ntfy publish token. Keep it only in server environment variables; never put it in the Android app or repository.

Do not put credentials or account identifiers in alert messages. Public ntfy infrastructure receives the notification text.

## Android setup

1. Install the official ntfy app on the Android phone.
2. Subscribe to the exact `NTFY_TOPIC` configured on the server.
3. Allow notifications for ntfy in Android settings and remove battery restrictions if Android delays background delivery.
4. Keep the topic and publish token private.

## API

Both endpoints require `Authorization: Bearer <ALERT_INGEST_TOKEN>`.

- `POST /api/alerts` — submit an alert. JSON fields: `type` (INFO, WARNING, CRITICAL, REPORT, RECOMMENDATION, APPROVAL), `source`, `title`, `description`; optional: `cause`, `consequences`, `recommendation`, `requiresApproval`.
- `GET /api/alerts?limit=50` — read retained alert history and the latest delivery result (maximum 100 records).

An APPROVAL alert is labelled as requiring user approval. This module never performs the action being described. Failed ntfy delivery is recorded; the alert itself remains in telemetry history. No automatic history deletion is implemented.

## Example request

```http
POST /api/alerts
Authorization: Bearer <ALERT_INGEST_TOKEN>
Content-Type: application/json

{
  "type": "WARNING",
  "source": "AI Core",
  "title": "Storage threshold reached",
  "description": "Optional telemetry writes have been paused.",
  "cause": "Storage usage crossed the warning threshold.",
  "recommendation": "Review storage usage before enabling optional writes."
}
```

## Scope and deployment

This is an API integration endpoint for the AI Core to call. It does not yet make existing trading modules emit alerts automatically; those producers must be connected explicitly after their event contracts are reviewed. Changes in this branch are not deployed to Railway.
