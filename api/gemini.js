/**
 * Vercel serverless function: keeps the Gemini API key on the server AND makes sure only people who have a credit
 * can use it.
 *
 * Request body: { model, body, kind, ticket }
 *   kind 'judge' (default): needs `ticket` from /api/credits {action:'spend'} (one credit = one analysis).
 *                           A ticket allows at most MAX_OK_CALLS successful answers.
 *   kind 'stt'            : voice -> text while writing a case; free, but needs an account with at least
 *                           one analysis credit (the microphone is hidden otherwise) and a daily cap.
 * Header: Authorization: Bearer <account key>
 *
 * Set on Vercel (Settings → Environment Variables):
 *   GEMINI_API_KEY       your Gemini key — no VITE_ prefix, so it never reaches the browser
 *   FALLBACK_API_KEY     (optional) backup AI (Groq / xAI Grok) used when Gemini cannot answer: see _lib/fallback.js
 *   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN (required)  see _lib/redis.js
 *   ALLOWED_ORIGINS      (optional)  comma-separated extra origins, e.g. https://localhost (Android app)
 *   GEMINI_ALLOWED_MODELS(optional)  comma-separated model allow-list
 *   STT_PER_DAY          (optional)  voice transcriptions per account per day (default 60)
 */
import { cmd } from './_lib/redis.js';
import { guard, body as readBody, today } from './_lib/http.js';
import { authUser, creditsKey } from './_lib/auth.js';
import { fallbackConfigured, shouldFallback, runFallback } from './_lib/fallback.js';

// Keep this allow-list aligned with src/lib/llmConfig.js.
const ALLOWED_MODELS = (process.env.GEMINI_ALLOWED_MODELS || 'gemini-4-hydrogen,gemini-3.8-flash,gemini-3.5-flash-lite')
  .split(',').map((s) => s.trim()).filter(Boolean);

const MAX_TICKET_ATTEMPTS = 8;
const TICKET_TTL_SECONDS = 900;
const STT_PER_DAY = Number(process.env.STT_PER_DAY || 60);

// Avoid spending the whole Vercel function window waiting on a stalled primary provider.
const GEMINI_TIMEOUT_MS = 18_000;
// Gemini 4 thinks before it answers, so it gets longer (still inside the 60 s limit in vercel.json).
const THINKING_TIMEOUT_MS = 40_000;

export default async function handler(req, res) {
  if (guard(req, res)) return;

  const env = process.env;
  const key = env.GEMINI_API_KEY;
  if (!key && !fallbackConfigured(env)) return res.status(500).json({ error: 'GEMINI_API_KEY is not set on the server' });

  try {
    const user = await authUser(req);
    if (!user) return res.status(401).json({ error: 'INVALID_ACCOUNT' });

    const { model, body, kind, ticket } = readBody(req);
    if (!ALLOWED_MODELS.includes(model)) return res.status(400).json({ error: 'Model not allowed' });
    if (!body || typeof body !== 'object' || !Array.isArray(body.contents)) {
      return res.status(400).json({ error: 'Invalid request body' });
    }

    let ticketKey = null;
    if (kind === 'stt') {
      // Voice-to-text is available only while the account has at least one analysis credit.
      // Enforce this server-side too, so hiding the microphone is not the only protection.
      const balance = Number(await cmd('GET', creditsKey(user.uid))) || 0;
      if (balance <= 0) return res.status(402).json({ error: 'NO_CREDITS' });
      const k = `stt:${user.uid}:${today()}`;
      const n = await cmd('INCR', k);
      if (n === 1) await cmd('EXPIRE', k, 172800);
      if (n > STT_PER_DAY) return res.status(429).json({ error: 'DAILY_LIMIT' });
    } else {
      if (!/^[a-f0-9]{32}$/.test(String(ticket || ''))) return res.status(402).json({ error: 'NO_TICKET' });
      if ((await cmd('GET', `t:${ticket}`)) !== user.uid) return res.status(402).json({ error: 'INVALID_TICKET' });
      if ((Number(await cmd('GET', `tc:${ticket}`)) || 0) > 0) return res.status(409).json({ error: 'TICKET_USED' });
      ticketKey = `ta:${ticket}`;
      const attempts = Number(await cmd('INCR', ticketKey));
      if (attempts === 1) await cmd('EXPIRE', ticketKey, TICKET_TTL_SECONDS);
      if (attempts > MAX_TICKET_ATTEMPTS) return res.status(409).json({ error: 'TICKET_ATTEMPTS_EXCEEDED' });
    }

    // 1) Gemini (unless the backup is set as primary)
    let out = null;
    if (key && env.AI_PRIMARY !== 'fallback') {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), /^gemini-4-/.test(model) ? THINKING_TIMEOUT_MS : GEMINI_TIMEOUT_MS);
        try {
          const upstream = await fetch(
            `${env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com'}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
              body: JSON.stringify(body),
              signal: controller.signal,
            }
          );
          // Keep the timeout active while reading the response body too.
          out = { status: upstream.status, text: await upstream.text() };
        } finally {
          clearTimeout(timer);
        }
      } catch (e) {
        console.warn('gemini unreachable:', e.message);
      }
    }
    // 2) backup provider when Gemini could not answer (quota, key, region, outage)
    if ((!out || (out.status >= 300 && shouldFallback(out.status, out.text))) && fallbackConfigured(env)) {
      try {
        const alt = await runFallback(env, body);
        if (alt) out = alt;
      } catch (e) {
        console.warn('fallback failed:', e.message);
      }
    }
    if (!out) return res.status(502).json({ error: 'Could not reach the AI' });

    res.setHeader('Content-Type', 'application/json');
    return res.status(out.status).send(out.text);
  } catch (e) {
    console.error('gemini proxy error:', e);
    return res.status(502).json({ error: 'Could not reach Gemini' });
  }
}
