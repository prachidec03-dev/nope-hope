// Supabase Edge Function: dodo-webhook
// Backup: Dodo calls this after every successful payment, so a purchase is recorded even if the
// buyer closes the tab before coming back to the site.
// Turn OFF "Verify JWT" for this function (Dodo can't sign in). It checks Dodo's signature instead.
// Secrets: DODO_WEBHOOK_SECRET (from the webhook you create in Dodo, starts with whsec_), DODO_PRODUCT_ID
import { createClient } from 'npm:@supabase/supabase-js@2';

function b64ToBytes(b64: string) { const s = atob(b64); return Uint8Array.from(s, (c) => c.charCodeAt(0)); }
async function sign(secret: string, msg: string) {
  const raw = secret.startsWith('whsec_') ? b64ToBytes(secret.slice(6)) : new TextEncoder().encode(secret);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}
function sameText(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('method', { status: 405 });
  const secret = Deno.env.get('DODO_WEBHOOK_SECRET');
  const PRODUCT = Deno.env.get('DODO_PRODUCT_ID');
  if (!secret || !PRODUCT) return new Response('not set up', { status: 500 });

  const raw = await req.text();
  const id = req.headers.get('webhook-id') || '';
  const ts = req.headers.get('webhook-timestamp') || '';
  const sigHeader = req.headers.get('webhook-signature') || '';
  if (!id || !ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return new Response('stale', { status: 401 });
  const expected = await sign(secret, `${id}.${ts}.${raw}`);
  const ok = sigHeader.split(' ').some((part) => { const [v, s] = part.split(','); return v === 'v1' && !!s && sameText(s, expected); });
  if (!ok) return new Response('bad signature', { status: 401 });

  let ev;
  try { ev = JSON.parse(raw); } catch { return new Response('bad body', { status: 400 }); }
  if (ev.type !== 'payment.succeeded') return new Response('ignored', { status: 200 });

  const p = ev.data || {};
  const uid = p.metadata?.user_id;
  const isReport = p.metadata?.product === 'full_cv_report' && (p.product_cart || []).some((i: { product_id: string }) => i.product_id === PRODUCT);
  if (!uid || !p.payment_id || !isReport) return new Response('ignored', { status: 200 });

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const { error } = await admin.from('purchases').upsert(
    { payment_id: p.payment_id, order_id: p.payment_id, user_id: uid, amount: p.total_amount ?? 0, product: 'full_cv_report' },
    { onConflict: 'payment_id', ignoreDuplicates: true },
  );
  if (error) return new Response('save failed', { status: 500 }); // Dodo retries on errors
  return new Response('ok', { status: 200 });
});
