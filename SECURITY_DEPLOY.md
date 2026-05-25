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
