# PromptForge

PromptForge is a small prompt-engineering web app that turns a rough idea into optimized prompts for Claude, ChatGPT, and Gemini.

The app asks clarifying questions, generates model-specific master prompts, and supports refining all generated prompts together.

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

- request size limits
- request timeout handling
- simple per-IP rate limiting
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

Open:

```text
http://127.0.0.1:3000/
```

## Checks

Run the proxy syntax check:

```bash
npm run check
```

The frontend is a single HTML file, so there is no build step.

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
