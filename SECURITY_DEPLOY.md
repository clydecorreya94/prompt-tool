# PromptForge Secure Deployment

The browser must not receive Gemini or Groq keys. Run `server.js` with keys in the server environment and proxy nginx to it. The current runtime defaults are `gemini-3.8-flash` and `openai/gpt-oss-120b`; override them with `GEMINI_MODEL` / `GROQ_MODEL` when providers retire a version.

1. Create `/home/clyde/prompt-tool/.env` from `.env.example` and set:

```bash
HOST=127.0.0.1
PORT=3000
GEMINI_API_KEY=...
GROQ_API_KEY=...
ACCESS_CODE=choose-a-long-code
DAILY_TOKEN_BUDGET=250000
```

`ACCESS_CODE` is the access gate. Without it the proxy serves anyone who can reach the URL, so set it before exposing the app beyond localhost. `DAILY_TOKEN_BUDGET` is the global per-UTC-day token cap (`0` disables it); it applies whether or not the gate is on. Sessions are signed cookies with a 30-day lifetime, so use a long, random code — it is the only thing protecting your provider quota. Rotate it to sign everyone out.

2. Install the systemd unit:

```bash
sudo cp /home/clyde/prompt-tool/deploy/promptforge.service /etc/systemd/system/promptforge.service
sudo systemctl daemon-reload
sudo systemctl enable --now promptforge
```

3. Replace the nginx site with the proxy config:

```bash
sudo cp /home/clyde/prompt-tool/deploy/nginx-promptforge.conf /etc/nginx/sites-available/promptforge
sudo nginx -t
sudo systemctl reload nginx
sudo systemctl restart promptforge
```

4. Verify:

```bash
curl -I http://127.0.0.1:8081/
curl -sS http://127.0.0.1:8081/api/ai
npm run check:all
```

Expected `/api/ai` response for GET is `METHOD_NOT_ALLOWED` or `NOT_FOUND`; the endpoint should no longer expose provider keys or browser-call vendor APIs directly. Also verify the local source tree before deploy or push with `git status --short --ignored`.

## Access and spend notes

- The gate protects `/api/ai` only. `/` stays public so the browser can show the unlock screen.
- Unlock attempts are limited to 10 per 10 minutes per client; the general limit is 30 requests per minute per client.
- The daily ledger is written to `data/usage.json` by the service user. The bundled unit already grants write access to the app directory; if you relocate the app, keep `data/` writable (or point `USAGE_FILE` at a writable path).
- A restart reloads today's spend from the ledger, so restarting does not reset the budget.
- Set `SESSION_SECRET` if you want session cookies to survive changing `ACCESS_CODE`.

## Proxy notes

- `proxy_read_timeout` in the nginx template is 60s, deliberately above the app's 45s upstream timeout. Lowering it below 45s makes nginx return 504 before a long generation finishes.
- `client_max_body_size` is 64k while the app caps bodies at 48 KB and answers 413 itself.
- Rate-limit buckets use the first `X-Forwarded-For` hop only when the TCP peer is loopback. If nginx runs on another host, set that expectation in the nginx config or the app falls back to the socket address (all clients share one bucket).
- `npm start` loads `.env` directly, so nothing extra is needed for local runs; the systemd unit also passes `EnvironmentFile`, and real environment variables take precedence over the file.
