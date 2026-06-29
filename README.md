# Roast My Landing Page — BizClaw
Brutal AI-powered landing page critique. $19. Stripe Checkout. 60-second delivery.

## Stack
- Node.js + Express
- Stripe Checkout (live)
- OpenRouter → Claude 3.5 Sonnet
- File-based persistence (free tier)

## Local dev
```
cd revenue/roastmylp
npm install
node server.js  # http://localhost:3000
```

## Deploy
- Static landing page: Surge or GitHub Pages
- API: Cloudflared tunnel (free, no auth) or Render Blueprint (production)

## Endpoints
- `POST /api/checkout` — body `{url, context}` → returns Stripe checkout URL
- `GET /api/result?session_id=...` — returns paid status + roast content
- `POST /webhook` — Stripe payment_intent webhook (kicks off roast)

## Environment
- `STRIPE_API_KEY` — Stripe restricted key (live)
- `OPENROUTER_API_KEY` — for AI roast generation
- `STRIPE_WEBHOOK_SECRET` — for production webhook verification
- `SMTP_*` — optional, for emailing results

## Price
$19 one-time. Stripe Checkout creates $19.00 line item on the fly.