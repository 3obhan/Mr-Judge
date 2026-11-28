/**
 * Zibal payment gateway
 *   { action: 'create', callbackUrl } -> { trackId, payUrl }
 *   { action: 'verify', trackId }     -> { credits, granted, refNumber }
 */
import { createHmac } from 'node:crypto';
import { cmd } from './_lib/redis.js';
import { guard, body, originAllowed, PACK_CREDITS, PACK_PRICE_TOMAN } from './_lib/http.js';
import { authUser, creditsKey, grantPurchase } from './_lib/auth.js';
import { gatewayFetch } from './_lib/gatewayFetch.js';

const merchant = () => process.env.ZIBAL_MERCHANT || '';
const amountRial = () => PACK_PRICE_TOMAN * 10;
const apiBase = () => process.env.ZIBAL_API_BASE || 'https://gateway.zibal.ir';

const safeUrl = (req, value) => {
  try {
    const url = new URL(value);
    return originAllowed(req, url.origin) ? value : null;
  } catch {
    return null;
  }
};

async function zibal(path, payload) {
  const url = `${apiBase()}/v1/${path}`;
  const bodyText = JSON.stringify({ merchant: merchant(), ...payload });
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  // Through our own relay (relay/payment-relay.mjs): sign the call so the relay knows it is ours.
  // The relay verifies HMAC(secret, "<unix seconds>.<path>.<body>") and strips the /zibal prefix.
  const secret = process.env.ZIBAL_RELAY_SECRET || '';
  if (secret) {
    const ts = String(Math.floor(Date.now() / 1000));
    headers['x-relay-ts'] = ts;
    headers['x-relay-sig'] = createHmac('sha256', secret).update(`${ts}.${new URL(url).pathname}.${bodyText}`).digest('hex');
  }
  // gatewayFetch reads FIXIE_URL at call time and sends the call through the static-IP proxy
  // when it is set (plain fetch otherwise). Do not use undici's ProxyAgent here: a dispatcher
  // from the npm undici copy does not work with the runtime's built-in fetch, and the request
  // never reaches the proxy.
  const response = await gatewayFetch(url, {
    method: 'POST',
    headers,
    body: bodyText,
  });
  return response.json().catch(() => ({}));
}

export default async function handler(req, res) {
  if (guard(req, res)) return;
  try {
    const user = await authUser(req);
    if (!user) return res.status(401).json({ error: 'INVALID_ACCOUNT' });
    if (!merchant()) return res.status(503).json({ error: 'ZIBAL_NOT_CONFIGURED' });

    const { action, trackId } = body(req);

    if (action === 'create') {
      const callbackUrl = safeUrl(req, body(req).callbackUrl);
      if (!callbackUrl) return res.status(400).json({ error: 'Bad callback URL' });

      const data = await zibal('request', {
        amount: amountRial(),
        callbackUrl,
        description: `Mr Judge - ${PACK_CREDITS} dispute analyses`,
        orderId: user.uid,
      });

      if (data.result !== 100 || !data.trackId) {
        console.error('zibal request failed:', data);
        return res.status(502).json({ error: 'ZIBAL_CREATE_FAILED', zibalCode: data.result });
      }

      await cmd('SET', `zb:${data.trackId}`, user.uid, 'EX', 86400);
      return res.status(200).json({
        trackId: data.trackId,
        payUrl: `https://gateway.zibal.ir/start/${data.trackId}`,
      });
    }

    if (action === 'verify') {
      // trackId is numeric; keep the regex as a single escaped digit class.
      if (!trackId || !/^\d{1,30}$/.test(String(trackId))) {
        return res.status(400).json({ error: 'Bad trackId' });
      }
      if ((await cmd('GET', `zb:${trackId}`)) !== user.uid) {
        return res.status(404).json({ error: 'UNKNOWN_PAYMENT' });
      }

      const paymentKey = `pay:zb:${trackId}`;
      if ((await cmd('SET', paymentKey, '1', 'NX')) !== 'OK') {
        return res.status(200).json({
          credits: Number(await cmd('GET', creditsKey(user.uid))) || 0,
          granted: false,
        });
      }

      try {
        const data = await zibal('verify', { trackId: Number(trackId) });
        // The gateway echoes the orderId from the create call (our account uid): refuse if it is
        // not this account's order, even though zb:<trackId> already binds the trackId to the user.
        if (![100, 201].includes(data.result) || (data.amount && Number(data.amount) !== amountRial()) || (data.orderId && data.orderId !== user.uid)) {
          throw Object.assign(new Error('Payment not verified'), { code: 'NOT_PAID', zibalCode: data.result });
        }
        const credits = await grantPurchase(user.uid, PACK_CREDITS);
        return res.status(200).json({ credits, granted: true, refNumber: data.refNumber ?? null });
      } catch (error) {
        await cmd('DEL', paymentKey);
        if (error.code === 'NOT_PAID') {
          return res.status(402).json({ error: 'NOT_PAID', zibalCode: error.zibalCode });
        }
        throw error;
      }
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (error) {
    console.error('zibal error:', error);
    return res.status(500).json({ error: 'SERVER_ERROR' });
  }
}
