// One-off probe: do Coinbase Card purchases show up in the Coinbase App API?
//
// POST /functions/v1/coinbase-probe  with header `x-probe-secret: <Vault secret "coinbase_probe">`
// Returns every account with activity and its transactions from the last `days` (default 60):
// type counts plus the latest rows (date, type, status, amount, description, details).
//
// Secrets (Supabase → Edge Functions → Secrets), from a Coinbase Developer Platform "Secret API key"
// with only the View permission:
//   COINBASE_KEY_NAME     the key name/ID, e.g. organizations/…/apiKeys/…  (or the bare key ID)
//   COINBASE_KEY_SECRET   the private key: an EC PEM (ECDSA) or a base64 string (Ed25519)

import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { Buffer } from 'node:buffer';
import { createPrivateKey, randomBytes, sign } from 'node:crypto';

const env = (k: string) => Deno.env.get(k) ?? '';
const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const b64url = (b: Buffer) => b.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

function loadKey() {
  const raw = env('COINBASE_KEY_SECRET').replace(/\\n/g, '\n').trim();
  if (raw.includes('BEGIN')) return { key: createPrivateKey(raw), alg: 'ES256' as const };
  // Ed25519 secret: base64 of 64 bytes (32-byte seed + public key). Wrap the seed as PKCS#8.
  const seed = Buffer.from(raw, 'base64').subarray(0, 32);
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  return { key: createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }), alg: 'EdDSA' as const };
}

function jwtFor(method: string, path: string) {
  const { key, alg } = loadKey();
  const kid = env('COINBASE_KEY_NAME');
  const now = Math.floor(Date.now() / 1000);
  const header = { alg, kid, typ: 'JWT', nonce: randomBytes(16).toString('hex') };
  const payload = { iss: 'cdp', sub: kid, nbf: now, exp: now + 120, uri: `${method} api.coinbase.com${path}` };
  const input = `${b64url(Buffer.from(JSON.stringify(header)))}.${b64url(Buffer.from(JSON.stringify(payload)))}`;
  const sig = alg === 'ES256'
    ? sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' })
    : sign(null, Buffer.from(input), key);
  return `${input}.${b64url(sig)}`;
}

async function cb<T>(pathWithQuery: string): Promise<T> {
  const path = pathWithQuery.split('?')[0];
  const res = await fetch(`https://api.coinbase.com${pathWithQuery}`, {
    headers: { Authorization: `Bearer ${jwtFor('GET', path)}`, 'CB-VERSION': '2024-01-01' },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Coinbase ${path} failed (${res.status}): ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

type Page<T> = { data: T[]; pagination?: { next_uri?: string | null } };
type Account = { id: string; name: string; type: string; currency: { code: string } | string; balance: { amount: string; currency: string } };
type Tx = {
  id: string; type: string; status: string; created_at: string; description?: string | null;
  amount: { amount: string; currency: string }; native_amount?: { amount: string; currency: string };
  details?: { title?: string; subtitle?: string; header?: string; health?: string } | null;
  resource_path?: string;
};

async function all<T>(first: string, max = 1000): Promise<T[]> {
  const out: T[] = [];
  let next: string | null | undefined = first;
  while (next && out.length < max) {
    const page: Page<T> = await cb<Page<T>>(next);
    out.push(...page.data);
    next = page.pagination?.next_uri;
  }
  return out;
}

Deno.serve(async (req) => {
  try {
    const { data: secret, error } = await db.rpc('coinbase_probe_secret');
    if (error) throw error;
    if (typeof secret !== 'string' || secret.length < 24 || req.headers.get('x-probe-secret') !== secret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!env('COINBASE_KEY_NAME') || !env('COINBASE_KEY_SECRET')) return json({ error: 'Coinbase key secrets are not set yet' }, 400);

    const days = Number((await req.json().catch(() => ({}))).days ?? 60);
    const since = new Date(Date.now() - days * 86400_000).toISOString();
    const accounts = await all<Account>('/v2/accounts?limit=100');
    const result = [];
    const typeCounts: Record<string, number> = {};
    for (const a of accounts) {
      const txs = (await all<Tx>(`/v2/accounts/${a.id}/transactions?limit=100&order=desc`, 300)).filter((t) => t.created_at >= since);
      if (!txs.length && Number(a.balance.amount) === 0) continue;
      for (const t of txs) typeCounts[t.type] = (typeCounts[t.type] ?? 0) + 1;
      result.push({
        account: a.name, type: a.type, currency: typeof a.currency === 'string' ? a.currency : a.currency.code,
        balance: a.balance, count: txs.length,
        latest: txs.slice(0, 40).map((t) => ({
          date: t.created_at.slice(0, 10), type: t.type, status: t.status,
          amount: `${t.amount.amount} ${t.amount.currency}`,
          native: t.native_amount ? `${t.native_amount.amount} ${t.native_amount.currency}` : null,
          description: t.description ?? null, title: t.details?.title ?? null, subtitle: t.details?.subtitle ?? null,
          header: t.details?.header ?? null,
        })),
      });
    }
    return json({ since: since.slice(0, 10), accounts: accounts.length, typeCounts, withActivity: result });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
