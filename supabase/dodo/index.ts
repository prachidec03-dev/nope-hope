// Supabase Edge Function: dodo
// Starts a Dodo Payments checkout for the ₹99 report, and confirms the payment afterwards.
// Secrets (Supabase → Edge Functions → Secrets):
//   DODO_API_KEY      Dodo dashboard → Developer → API Keys
//   DODO_PRODUCT_ID   the ₹99 "Full CV report" product (starts with pdt_)
//   DODO_ENV          "test" while testing, "live" when you go live
import { createClient } from 'npm:@supabase/supabase-js@2';

const SITE = 'https://nopeandhope.com';
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);

  const KEY = Deno.env.get('DODO_API_KEY');
  const PRODUCT = Deno.env.get('DODO_PRODUCT_ID');
  if (!KEY || !PRODUCT) return json({ error: 'payments not set up' }, 500);
  const base = Deno.env.get('DODO_ENV') === 'live' ? 'https://live.dodopayments.com' : 'https://test.dodopayments.com';
  const dodoHeaders = { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' };

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const { data: { user } } = await admin.auth.getUser(token);
  if (!user) return json({ error: 'sign in first' }, 401);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: 'bad request' }, 400); }

  if (body.action === 'order') {
    const r = await fetch(base + '/checkouts', {
      method: 'POST',
      headers: dodoHeaders,
      body: JSON.stringify({
        product_cart: [{ product_id: PRODUCT, quantity: 1 }],
        customer: { email: user.email, name: (user.user_metadata?.name as string) || (user.email || '').split('@')[0] },
        billing_address: { country: 'IN' },
        metadata: { user_id: user.id, product: 'full_cv_report' },
        return_url: SITE + '/?pay=return',
      }),
    });
    const out = await r.json();
    if (!r.ok || !out.checkout_url) {
      console.error('Dodo checkout failed', r.status, JSON.stringify(out));
      return json({ error: 'could not start payment' }, 502);
    }
    return json({ checkout_url: out.checkout_url, session_id: out.session_id });
  }

  if (body.action === 'verify') {
    const pid = body.payment_id;
    if (typeof pid !== 'string' || !/^pay_[A-Za-z0-9]{6,64}$/.test(pid)) return json({ error: 'bad request' }, 400);
    const r = await fetch(base + '/payments/' + pid, { headers: dodoHeaders });
    const p = await r.json();
    if (!r.ok) { console.error('Dodo get payment failed', r.status, JSON.stringify(p)); return json({ error: 'could not check payment' }, 502); }
    if (p.status !== 'succeeded') return json({ ok: false, status: p.status });
    const forUs = p.metadata?.user_id === user.id && p.metadata?.product === 'full_cv_report'
      && (p.product_cart || []).some((i: { product_id: string }) => i.product_id === PRODUCT);
    if (!forUs) return json({ error: 'payment mismatch' }, 400);
    const { error } = await admin.from('purchases').upsert(
      { payment_id: pid, order_id: pid, user_id: user.id, amount: p.total_amount ?? 0, product: 'full_cv_report' },
      { onConflict: 'payment_id', ignoreDuplicates: true },
    );
    if (error) return json({ error: 'could not save payment' }, 500);
    return json({ ok: true });
  }

  return json({ error: 'unknown action' }, 400);
});
