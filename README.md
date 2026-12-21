# Harbor on Railway

Single-container JP/KR/US/TW residential-exit service (Mihomo + Caddy,
supervised by `app.js`). No secrets in the repo: UUID and feed token are
generated fresh at every start and printed to the deploy logs.

## Deploy (GitHub repo route, recommended)

1. Push this folder (`Dockerfile` + `app.js`) to a GitHub repo.
2. railway.com → New Project → Deploy from GitHub repo → pick the repo.
   Railway detects the Dockerfile and builds it. No variables needed.
3. Service → Settings → Networking → Generate Domain. Railway injects
   `PORT` and `RAILWAY_PUBLIC_DOMAIN` automatically.
4. Open the service Deploy Logs and copy the `SUBSCRIPTION_URL=...` line.
   Import that URL into Shadowrocket as a subscription.

Notes:
- Every restart/redeploy generates a new UUID + feed token, so the
  subscription URL changes; re-copy it from the logs after a redeploy.
- Keep the subscription URL private; it is the only credential.
- Free-plan sleep is based on outbound traffic; the built-in health
  checks (60s) and pool refresh (45min) generate continuous outbound
  traffic, which should keep the service awake. Verify after the trial.
