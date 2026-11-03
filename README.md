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

`server.js` then calls Gemini or Groq from the server using environment variables:

```text
GEMINI_API_KEY
GROQ_API_KEY
```

The proxy also applies:

- request size limits (48 KB body cap, answered with a JSON 413)
- request timeout handling (45 s upstream budget)
- simple per-IP rate limiting, keyed off `X-Forwarded-For`/`X-Real-IP` when the peer is loopback (the nginx setup) and off the socket address otherwise
- same-origin validation using `Origin`, `Host`, and `X-Forwarded-Host`
- security headers including CSP, `X-Frame-Options`, `nosniff`, and `Referrer-Policy`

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

- Gemini: `gemini-2.5-flash`
- Groq: `openai/gpt-oss-120b`

Prompt strategy defaults:

- Claude: XML-delimited sections, explicit constraints, parseable output contract
- ChatGPT: GPT-5.5-style outcome-first structure, success criteria, reasoning-effort guidance
- Gemini: direct instructions, delimited context, explicit evidence controls

These models generate the Claude/ChatGPT/Gemini prompt variants shown in the UI. They are not direct Anthropic or OpenAI API integrations.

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
