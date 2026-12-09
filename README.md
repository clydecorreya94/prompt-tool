# PromptForge

PromptForge is a small prompt-engineering web app that turns a rough idea into optimized prompts for Claude, ChatGPT, and Gemini.

The app asks clarifying questions, generates model-specific master prompts, and supports refining all generated prompts together. The current implementation uses Gemini or Groq on the server to synthesize those prompt variants. The generated outputs are prompt templates for Claude, ChatGPT, and Gemini, not direct first-party API calls to Anthropic or OpenAI.

## Project Structure

```text
.
├── promptforge.html              # Frontend UI and browser logic
├── server.js                     # Dependency-free Node proxy/static server
├── package.json                  # npm scripts
├── .env.example                  # Environment variable template
├── SECURITY_DEPLOY.md            # Secure deployment notes
└── deploy/
    ├── nginx-promptforge.conf    # nginx reverse-proxy template
    └── promptforge.service       # systemd service template
```

## Security Model

Provider API keys must not be exposed to the browser.

The browser calls the same-origin endpoint:

```text
POST /api/ai
```

Set `"stream": true` in the request body to receive server-sent events instead of one JSON response: `data: {"delta":"..."}` chunks, a final `data: {"done":true,"provider":"...","model":"..."}`, or `data: {"error":"CODE"}` if the upstream call fails mid-stream. Both providers are streamed server-side, so the browser never sees vendor-specific event formats.

`server.js` then calls Gemini or Groq from the server using environment variables:

```text
GEMINI_API_KEY
GROQ_API_KEY
```

The proxy also applies:

- an optional access gate (`ACCESS_CODE`) with signed HttpOnly session cookies
- a global daily token budget (`DAILY_TOKEN_BUDGET`) persisted across restarts
- request size limits (48 KB body cap, answered with a JSON 413)
- request timeout handling (45 s upstream budget)
- simple per-IP rate limiting, keyed off `X-Forwarded-For`/`X-Real-IP` when the peer is loopback (the nginx setup) and off the socket address otherwise
- same-origin validation using `Origin`, `Host`, and `X-Forwarded-Host`
- security headers including CSP, `X-Frame-Options`, `nosniff`, and `Referrer-Policy`

## Access gate and daily budget

Both controls are off by default so local development stays open.

Set `ACCESS_CODE` on the server to require it:

```bash
ACCESS_CODE=choose-a-long-code
```

When set, `/api/ai` returns `401 UNAUTHORIZED` without a valid session. The UI shows an unlock screen that posts the code to `POST /api/unlock`; the server answers with an `HttpOnly`, `SameSite=Strict` cookie signed with HMAC-SHA256 (valid 30 days, `Secure` when the request arrives over HTTPS). Unlock attempts are limited to 10 per 10 minutes per client. `POST /api/lock` clears the cookie, and `GET /api/session` reports whether a code is required and whether the caller is authenticated.

`DAILY_TOKEN_BUDGET` caps total provider tokens per UTC day across all clients (default `250000`, `0` disables it). Each request reserves its `maxTokens` before calling the provider and reconciles against the provider-reported usage afterwards, so concurrent requests cannot overshoot the cap. Once exhausted, `/api/ai` returns `429 DAILY_BUDGET_EXHAUSTED` with `Retry-After` until 00:00 UTC. The ledger lives in `data/usage.json` (gitignored, override with `USAGE_FILE`); if the file cannot be written, the in-memory ledger still enforces the cap for the process lifetime.

Session cookies are signed with a secret derived from `ACCESS_CODE`, so changing the code signs everyone out. Set `SESSION_SECRET` to decouple the two.

## Local Setup

Requires Node.js 18 or newer.

```bash
cd /home/clyde/prompt-tool
cp .env.example .env
```

Edit `.env`:

```bash
HOST=127.0.0.1
PORT=3000
GEMINI_API_KEY=your_gemini_key
GROQ_API_KEY=your_groq_key
# Optional model overrides
# GEMINI_MODEL=gemini-3.8-flash
# GROQ_MODEL=openai/gpt-oss-120b
# Optional: require an access code and cap daily token spend
# ACCESS_CODE=choose-a-long-code
# DAILY_TOKEN_BUDGET=250000
```

Start the app:

```bash
npm start
```

`server.js` loads `.env` itself (dependency-free), and real environment variables still win, so `PORT=4000 npm start` or systemd's `EnvironmentFile` override the file.

Open:

```text
http://127.0.0.1:3000/
```

## Runtime defaults

Current server-side defaults:

- Gemini: `gemini-3.8-flash`
- Groq: `openai/gpt-oss-120b`

Pin a different model without editing code with `GEMINI_MODEL` or `GROQ_MODEL`; both are read at request time, so `.env` overrides work. The synthesized model ID is returned to the browser with each response and shown in the output badge.

Prompt strategy defaults (kept in `MODEL_PLAYBOOK` in `promptforge.html`):

- Claude Opus 5.5 / Sonnet 5.5: consistent XML sections, examples in `<example>`, explicit success criteria, adaptive-thinking guidance
- ChatGPT GPT-6.2 Astra / Sol: concise outcome-first structure, stated reversible assumptions, reasoning-effort guidance (medium default), output contract and validation checklist
- Gemini 3.8 Flash: direct wording, one consistent delimiter style, context-first ordering for long inputs, explicit verbosity and grounding rules

These models generate the Claude/ChatGPT/Gemini prompt variants shown in the UI. They are not direct Anthropic or OpenAI API integrations.

Each model card has its own **Regenerate** button: it streams a fresh prompt for that model only and shows a line-level diff against the current prompt before you accept or keep the existing one. Generation is streamed, so partial output is visible while the model works.

The output can be copied per model, exported as one `.txt` bundle, or exported as structured `.json` (idea, answers, runtime model, prompts, and insights) for downstream tooling.

## Checks

Run the local validation checks:

```bash
npm run check:all
```

This runs:

- `npm run check` for the Node proxy syntax
- `npm run check:frontend` for the inline browser script parse check
- `npm test` for the `node:test` suite in `test/`

The frontend is a single HTML file, so there is no build step. `npm test` covers server-side validation, origin/IP handling, rate-limit bucketing, the 413 body limit over real HTTP, and the frontend JSON extraction/truncation helpers.

## Deployment

See [SECURITY_DEPLOY.md](./SECURITY_DEPLOY.md) for the nginx and systemd deployment steps.

The included deployment templates assume:

- Node server runs on `127.0.0.1:3000`
- nginx serves the public/local app on port `8081`
- `/api/` is reverse-proxied to the Node server

## GitHub Safety

Do not commit `.env`.

`.gitignore` excludes `.env`, `.env.*`, logs, and `node_modules/`, while keeping `.env.example` safe to commit.

Before pushing, verify:

```bash
git status --short --ignored
```

Expected:

```text
!! .env
```

If `.env` appears as staged or untracked with `?? .env`, stop and fix `.gitignore` before pushing.

## Pre-Push Checklist

Before pushing to GitHub:

- run `npm run check:all`
- verify `git status --short --ignored` still shows `!! .env`
- confirm no real API keys were copied into tracked files
- review the diff for prompt wording changes, since behavior is prompt-driven
