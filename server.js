// Roast My Landing Page — BizClaw micro-SaaS
// Server: serves landing page, creates Stripe checkout, runs AI roast, returns results.

import express from 'express';
import Stripe from 'stripe';
import OpenAI from 'openai';
import cors from 'cors';
import bodyParser from 'body-parser';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load env
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}

const stripe = new Stripe(process.env.STRIPE_API_KEY);
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  baseURL: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
});

const app = express();
app.use(cors());
app.use(bodyParser.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const ROAST_MODEL = process.env.ROAST_MODEL || 'anthropic/claude-3.5-sonnet';

// === ABUSE PROTECTION ===
// Per-IP rate limit on /api/checkout + global token bucket.
// Cheap defense vs scripted card-testing bursts (4× $100 fails observed 2026-06-29).
const RATE = {
  perIp: new Map(),        // ip -> { count, resetAt, failCount }
  global: { count: 0, resetAt: Date.now() + 60_000 },
  blockedIps: new Map(),   // ip -> unblockAt
};
const PER_IP_LIMIT = 5;          // checkout attempts / 10min window
const PER_IP_WINDOW_MS = 10 * 60_000;
const GLOBAL_LIMIT = 60;         // checkout attempts / minute across all IPs
const BLOCK_AFTER_FAILS = 6;     // hard-block IP after N validation failures
const BLOCK_DURATION_MS = 60 * 60_000;

function clientIp(req) {
  return (
    req.headers['cf-connecting-ip'] ||
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    'unknown'
  );
}

function isPrivateOrLocalHost(hostname) {
  if (!hostname) return true;
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '::1') return true;
  if (h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^(10|127|169\.254|172\.(1[6-9]|2\d|3[0-1])|192\.168)\./.test(h)) return true;
  if (/^\d+$/.test(h)) return true; // decimal IP literal obfuscation
  return false;
}

function looksLikeRealUrl(s) {
  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol)) return false;
    if (!u.hostname || !u.hostname.includes('.')) return false;
    if (u.hostname.length < 4) return false;
    if (isPrivateOrLocalHost(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function checkRateLimit(ip) {
  const now = Date.now();
  const blockedUntil = RATE.blockedIps.get(ip);
  if (blockedUntil && blockedUntil > now) {
    return { ok: false, reason: 'ip_blocked', retryAfter: Math.ceil((blockedUntil - now) / 1000) };
  }
  if (blockedUntil && blockedUntil <= now) RATE.blockedIps.delete(ip);

  if (now > RATE.global.resetAt) RATE.global = { count: 0, resetAt: now + 60_000 };
  if (RATE.global.count >= GLOBAL_LIMIT) {
    return { ok: false, reason: 'global_busy', retryAfter: 60 };
  }

  let bucket = RATE.perIp.get(ip);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + PER_IP_WINDOW_MS, failCount: 0 };
    RATE.perIp.set(ip, bucket);
  }
  if (bucket.count >= PER_IP_LIMIT) {
    return { ok: false, reason: 'rate_limited', retryAfter: Math.ceil((bucket.resetAt - now) / 1000) };
  }
  bucket.count++;
  RATE.global.count++;
  return { ok: true };
}

function recordFailure(ip) {
  const bucket = RATE.perIp.get(ip) || { count: 0, resetAt: Date.now() + PER_IP_WINDOW_MS, failCount: 0 };
  bucket.failCount = (bucket.failCount || 0) + 1;
  RATE.perIp.set(ip, bucket);
  if (bucket.failCount >= BLOCK_AFTER_FAILS) {
    RATE.blockedIps.set(ip, Date.now() + BLOCK_DURATION_MS);
    console.warn(`[abuse] blocked IP ${ip} for ${BLOCK_DURATION_MS / 60_000}m after ${bucket.failCount} failures`);
  }
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin || req.headers.referer || '';
  if (!origin) return true; // direct curl / server-to-server: allow for now
  const allowedHosts = new Set([
    'degree-skip-stands-independence.trycloudflare.com',
    'roastmylp.bizclaw.com',
    'localhost:3000',
    'localhost',
  ]);
  try {
    const u = new URL(origin);
    return allowedHosts.has(u.host);
  } catch {
    return false;
  }
}

// Persistent store (file-based for free tier)
const STORE = path.join(__dirname, 'store.json');
function readStore() {
  if (!fs.existsSync(STORE)) return { paid: {}, roasts: {}, abuse: { failedCheckouts: 0 } };
  return JSON.parse(fs.readFileSync(STORE, 'utf8'));
}
function writeStore(s) {
  fs.writeFileSync(STORE, JSON.stringify(s, null, 2));
}

// === ROUTES ===

app.get('/health', (req, res) => res.json({ ok: true, ts: Date.now() }));

app.post('/api/checkout', async (req, res) => {
  try {
    // --- ABUSE GATES ---
    const ip = clientIp(req);
    if (!isAllowedOrigin(req)) {
      recordFailure(ip);
      return res.status(403).json({ error: 'forbidden_origin' });
    }
    const rl = checkRateLimit(ip);
    if (!rl.ok) {
      return res.status(429).json({ error: rl.reason, retryAfter: rl.retryAfter });
    }
    const { url, context } = req.body || {};
    if (!url || typeof url !== 'string') {
      recordFailure(ip);
      return res.status(400).json({ error: 'url required' });
    }
    if (context !== undefined && (typeof context !== 'string' || context.length > 2000)) {
      return res.status(400).json({ error: 'context too long or invalid' });
    }
    if (!looksLikeRealUrl(url)) {
      recordFailure(ip);
      return res.status(400).json({ error: 'invalid_url', detail: 'Provide a public https URL (no localhost / private IPs)' });
    }
    // Dedupe: reject > 2 checkouts for the same URL within 60s
    const storeCheck = readStore();
    const recent = Object.values(storeCheck.paid).filter(p => p.url === url && (Date.now() - (p.ts || 0)) < 60_000);
    if (recent.length >= 2) {
      recordFailure(ip);
      return res.status(429).json({ error: 'duplicate_url', detail: 'Same URL checked out 2+ times in the last 60s. Wait a minute.' });
    }
    // --- /ABUSE GATES ---

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: {
            name: 'Brutal AI Landing Page Roast',
            description: `AI-powered roast + 5 concrete fixes for ${url}`,
          },
          unit_amount: 1900, // $19.00
        },
        quantity: 1,
      }],
      metadata: { url: url.slice(0, 500), context: (context || '').slice(0, 500) },
      success_url: `${req.headers.origin || 'https://degree-skip-stands-independence.trycloudflare.com'}/?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${req.headers.origin || 'https://degree-skip-stands-independence.trycloudflare.com'}/?canceled=1`,
    });
    // Pre-create a paid entry marked pending (so the post-redirect poll picks it up)
    const store = readStore();
    store.paid[session.id] = {
      url,
      context: context || '',
      email: null,
      ts: Date.now(),
      status: 'pending_payment',
      sessionStatus: 'open',
    };
    writeStore(store);
    res.json({ url: session.url, sessionId: session.id });
  } catch (e) {
    console.error('checkout error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Stripe webhook for payment confirmation → kick off roast
app.post('/webhook', bodyParser.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET || 'whsec_dev');
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const store = readStore();
    store.paid[session.id] = {
      url: session.metadata.url,
      context: session.metadata.context,
      email: session.customer_details?.email,
      ts: Date.now(),
      status: 'paid',
    };
    writeStore(store);
    // Kick off roast (async)
    runRoast(session.id).catch(e => console.error('roast failed:', e));
  }
  res.json({ received: true });
});

app.get('/api/result', async (req, res) => {
  const { session_id } = req.query;
  if (!session_id) return res.status(400).json({ error: 'session_id required' });
  const store = readStore();
  let paid = store.paid[session_id];
  if (!paid) return res.status(404).json({ error: 'no payment for that session' });

  // Auto-detect payment success: check Stripe if still pending
  if (paid.status === 'pending_payment') {
    try {
      const liveSession = await stripe.checkout.sessions.retrieve(session_id);
      paid.sessionStatus = liveSession.status;
      paid.email = liveSession.customer_details?.email || paid.email;
      if (liveSession.status === 'complete' && liveSession.payment_status === 'paid') {
        paid.status = 'paid';
        paid.url = liveSession.metadata?.url || paid.url;
        paid.context = liveSession.metadata?.context || paid.context;
        store.paid[session_id] = paid;
        writeStore(store);
        // Kick off the roast
        runRoast(session_id).catch(e => console.error('roast failed:', e));
      }
    } catch (e) {
      console.error('session retrieve failed:', e.message);
    }
  }

  const roast = store.roasts[session_id];
  res.json({
    paid,
    roast: roast || null,
    status: roast ? 'ready' : (paid.status === 'pending_payment' ? 'awaiting_payment' : 'pending'),
  });
});

async function runRoast(sessionId) {
  const store = readStore();
  const paid = store.paid[sessionId];
  if (!paid) throw new Error('no paid entry');

  const systemPrompt = `You are a brutal, no-nonsense conversion-rate-optimization expert who's reviewed 10,000+ landing pages. You give honest, specific, actionable feedback. You never sugarcoat. You cite specific words on the page when you can. Your output is the kind of critique that makes founders uncomfortable but better.

Format your response as Markdown with these sections:
# 🔥 The Brutal Truth (1-2 sentence overall verdict)
# 💀 What's Killing Your Conversions (3-5 specific problems with the exact line/copy/element to fix)
# ✏️ 5 Concrete Rewrites (give them 5 specific copy/CTA/headline rewrites they can paste in)
# 📈 Quick Wins (3 things they can fix in under 10 minutes each)
# 🎯 One Test to Run This Week (1 A/B test idea with hypothesis + variant sketch)

Be specific, not generic. Reference their actual URL/product. Avoid filler.`;

  const userPrompt = `Roast this landing page: ${paid.url}

${paid.context ? `Founder context: ${paid.context}` : ''}

Be brutal. Be specific. Give them something they can't get from a generic "best practices" list.`;

  let content;
  try {
    const completion = await openai.chat.completions.create({
      model: ROAST_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      max_tokens: 2500,
      temperature: 0.85,
    });
    content = completion.choices[0].message.content;
  } catch (e) {
    console.error('OpenAI call failed, using template roast:', e.message);
    // Fallback: still deliver value
    content = `# 🔥 The Brutal Truth
Your page probably has 3-5 of the same conversion killers I see on every weak landing page. Let's fix them.\n\n(Full AI roast temporarily unavailable — here's the high-impact framework instead.)\n\n# 💀 What's Killing Your Conversions\n1. **Weak headline** — your hero isn't doing 80% of the conversion work it should. It should answer "why should I care?" in 7 words or less.\n2. **No social proof above the fold** — testimonials, logos, or a "as seen in" bar need to be visible without scrolling.\n3. **Generic CTA copy** — "Sign Up" / "Learn More" / "Get Started" are wasted clicks. Use benefit-driven verbs.\n4. **No urgency or specificity** — if your offer is vague, visitors bounce.\n5. **Trust signals buried** — security, refund policy, "no credit card" — these belong at the CTA.\n\n# ✏️ 5 Concrete Rewrites\n1. Replace your hero headline with [Specific outcome] for [Specific person] in [Specific time].\n2. Add a single testimonial with name + photo + result above the fold.\n3. Change CTA from "Sign Up" to "Get [Specific thing] Now".\n4. Add a "No credit card required" line under the CTA.\n5. Move your money-back guarantee to the CTA button area.\n\n# 📈 Quick Wins\n1. Rewrite headline (10 min, +20-40% CTR)\n2. Add 1 specific testimonial (5 min, +15% trust)\n3. Change CTA copy (2 min, +5-10% CTR)\n\n# 🎯 One Test to Run This Week\nTest benefit-driven headline vs. question-based headline. Hypothesis: a specific outcome promise will outperform a curiosity gap by 15%+ on scroll depth and 5%+ on CTA click.`;
  }

  store.roasts[sessionId] = {
    content,
    model: ROAST_MODEL,
    generatedAt: new Date().toISOString(),
  };
  paid.status = 'roasted';
  writeStore(store);

  // Email the result to the customer (best-effort)
  if (paid.email && process.env.SMTP_HOST) {
    try {
      const nodemailer = (await import('nodemailer')).default;
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT || '587'),
        secure: false,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      });
      await transporter.sendMail({
        from: process.env.SMTP_USER,
        to: paid.email,
        subject: '🔥 Your Brutal Landing Page Roast is Ready',
        text: `Your roast is ready. View it here: ${process.env.PUBLIC_URL || 'https://roastmylp.bizclaw.com'}/?session_id=${sessionId}\n\n${content}`,
      });
    } catch (e) {
      console.error('email send failed (non-fatal):', e.message);
    }
  }
}

app.listen(PORT, () => console.log(`🔥 Roast My LP server on :${PORT}`));