# PromptForge Secure Deployment

The browser must not receive Gemini or Groq keys. Run `server.js` with keys in the server environment and proxy nginx to it. The current runtime defaults are `gemini-2.5-flash` and `openai/gpt-oss-120b`.

1. Create `/home/clyde/prompt-tool/.env` from `.env.example` and set:

```bash
HOST=127.0.0.1
PORT=3000
GEMINI_API_KEY=...
GROQ_API_KEY=...
```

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

## Proxy notes

- `proxy_read_timeout` in the nginx template is 60s, deliberately above the app's 45s upstream timeout. Lowering it below 45s makes nginx return 504 before a long generation finishes.
- `client_max_body_size` is 64k while the app caps bodies at 48 KB and answers 413 itself.
- Rate-limit buckets use the first `X-Forwarded-For` hop only when the TCP peer is loopback. If nginx runs on another host, set that expectation in the nginx config or the app falls back to the socket address (all clients share one bucket).
- `npm start` loads `.env` directly, so nothing extra is needed for local runs; the systemd unit also passes `EnvironmentFile`, and real environment variables take precedence over the file.
