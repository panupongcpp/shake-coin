// Shogi Combo Rush backend — Cloudflare Worker + KV
// Endpoints:
//   POST /api/start        {deviceId}                       -> {sid}
//   POST /api/finish       {sid, name, hits, misses, bestCombo, deviceId} -> {coins, won, code?, rank, ...}
//   GET  /api/leaderboard                                    -> {top: [...]}
//   GET  /api/verify?code=SC-XXXX-YYYY                       -> {valid, redeemed, coins, name}
//   POST /api/redeem       {code}  header: x-admin-key       -> {ok}
//
// Keep these in sync with the values in index.html.
const MAX_COINS = 1.0;          // max coins a device can receive per day
const MAX_POINTS = 200;         // round ends at 200 pts
// Reward tiers by round score (highest first). Below the lowest tier = no reward.
const TIERS = [
  { id: 'diamond', min: 200, coin: 1.00 },
  { id: 'gold',    min: 150, coin: 0.75 },
  { id: 'silver',  min: 100, coin: 0.50 },
  { id: 'bronze',  min: 50,  coin: 0.25 },
];
const tierFor = p => TIERS.find(t => p >= t.min) || null;
const MULT_STEPS = [[30, 4], [20, 3], [10, 2], [0, 1]]; // combo >= n -> multiplier
// Upper bound on points for a given number of correct taps (all in one unbroken combo).
function maxPointsFor(hits) {
  let p = 0;
  for (let c = 1; c <= hits; c++) p += MULT_STEPS.find(s => c >= s[0])[1];
  return p;
}
const ROUND_SECONDS = 25;
const GRACE_SECONDS = 4;       // network / clock slack
const MAX_HITS_PER_SEC = 7;    // plausibility ceiling (humans tap ~4-6/s)
const LB_SIZE = 100;

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      let res;
      if (url.pathname === '/api/start' && req.method === 'POST') res = await start(req, env);
      else if (url.pathname === '/api/finish' && req.method === 'POST') res = await finish(req, env);
      else if (url.pathname === '/api/leaderboard' && req.method === 'GET') res = await leaderboard(url, env);
      else if (url.pathname === '/api/verify' && req.method === 'GET') res = await verify(url, env);
      else if (url.pathname === '/api/redeem' && req.method === 'POST') res = await redeem(req, env);
      else res = json({ error: 'not_found' }, 404);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    } catch (e) {
      const res = json({ error: 'server_error' }, 500);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    }
  },
};

function corsHeaders(req, env) {
  const allowed = (env.ALLOWED_ORIGIN || '*');
  const origin = req.headers.get('Origin') || '';
  const ok = allowed === '*' || origin === allowed;
  return {
    'Access-Control-Allow-Origin': ok ? (allowed === '*' ? '*' : origin) : allowed,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'content-type,x-admin-key',
    'Vary': 'Origin',
  };
}

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

function randomId(n) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return [...bytes].map(b => ALPHABET[b % ALPHABET.length]).join('');
}

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
  return [...sig].map(b => ALPHABET[b % ALPHABET.length]).join('');
}

const cleanId = s => String(s || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
const cleanName = s => String(s || 'Player').replace(/[<>&"'`]/g, '').trim().slice(0, 16) || 'Player';
const num = (x, max) => Math.max(0, Math.min(max, Math.floor(Number(x) || 0)));

async function start(req, env) {
  const body = await req.json().catch(() => ({}));
  const sid = randomId(12);
  await env.KV.put('s:' + sid, JSON.stringify({ t: Date.now(), dev: cleanId(body.deviceId) }), { expirationTtl: 600 });
  return json({ sid });
}

async function finish(req, env) {
  const b = await req.json().catch(() => ({}));
  const sid = cleanId(b.sid);
  const raw = await env.KV.get('s:' + sid);
  if (!raw) return json({ error: 'invalid_or_used_session' }, 400);
  await env.KV.delete('s:' + sid); // single use
  const sess = JSON.parse(raw);

  const elapsed = (Date.now() - sess.t) / 1000;
  const hits = num(b.hits, 1000), misses = num(b.misses, 1000), bestCombo = num(b.bestCombo, hits);
  const points = num(b.points, MAX_POINTS);
  const plausible =
    elapsed <= ROUND_SECONDS + GRACE_SECONDS &&
    hits + misses <= (elapsed + 1) * MAX_HITS_PER_SEC &&
    bestCombo <= hits &&
    points <= maxPointsFor(hits);
  if (!plausible) return json({ error: 'rejected', reason: 'implausible_result' }, 422);

  const tier = tierFor(points);
  const coins = tier ? tier.coin : 0;
  // Play time: trust the client's own timer (excludes network latency) but never more than the server saw or the round length.
  const clientSecs = Number(b.secs);
  const secs = Math.round(Math.min(ROUND_SECONDS, clientSecs > 0 && clientSecs <= elapsed + 0.5 ? clientSecs : elapsed) * 10) / 10;
  const won = points >= MAX_POINTS;
  const name = cleanName(b.name);
  const dev = sess.dev || cleanId(b.deviceId);
  const speed = Math.round((hits / Math.max(1, elapsed)) * 100) / 100;

  // reward code: tier reward, capped at MAX_COINS per device per day
  let code = null, rewardNote = null, rewardCoins = 0;
  if (coins > 0) {
    const day = new Date().toISOString().slice(0, 10);
    const devKey = dev ? `d:${dev}:${day}` : null;
    const given = devKey ? Number(await env.KV.get(devKey)) || 0 : 0;
    rewardCoins = Math.max(0, Math.round(Math.min(coins, MAX_COINS - given) * 100) / 100);
    if (rewardCoins <= 0) {
      rewardNote = 'daily_limit_reached';
    } else {
      const id = randomId(8);
      const sig = (await hmac(env.SECRET, id)).slice(0, 6);
      code = `SC-${id}-${sig}`;
      await env.KV.put('r:' + id, JSON.stringify({ name, coins: rewardCoins, t: Date.now(), redeemed: false }));
      if (devKey) await env.KV.put(devKey, String(Math.round((given + rewardCoins) * 100) / 100), { expirationTtl: 60 * 60 * 48 });
    }
  }

  // leaderboard: best run per player (device), top LB_SIZE only. Read-modify-write; fine for small events.
  const key = dev || ('anon:' + name);
  const entry = { k: key, name, points, secs, hits, bestCombo, t: Date.now() };
  const lb = await loadLb(env);
  const i = lb.findIndex(e => e.k === key);
  if (i >= 0) { lb[i].name = name; if (better(entry, lb[i])) lb[i] = entry; } else lb.push(entry);
  lb.sort(cmp);
  const top = lb.slice(0, LB_SIZE);
  await env.KV.put('lb', JSON.stringify(top));
  if (dev) {
    const prev = JSON.parse((await env.KV.get('b:' + dev)) || 'null');
    await env.KV.put('b:' + dev, JSON.stringify(prev && !better(entry, prev) ? { ...prev, name } : entry));
  }
  const rank = top.findIndex(e => e.k === key) + 1;

  return json({ points, tier: tier ? tier.id : null, coins, won, code, rewardCoins, rewardNote, rank: rank || null, speed });
}

// Loads the leaderboard; old entries (before best-per-player) are keyed by name and de-duplicated.
async function loadLb(env) {
  const out = [];
  for (const e of JSON.parse((await env.KV.get('lb')) || '[]')) {
    e.k = e.k || 'legacy:' + e.name;
    const j = out.findIndex(o => o.k === e.k);
    if (j < 0) out.push(e); else if (better(e, out[j])) out[j] = e;
  }
  return out.sort(cmp);
}

const better = (a, b) => a.points > b.points || (a.points === b.points && a.secs < b.secs);
const cmp = (a, z) => z.points - a.points || a.secs - z.secs || z.hits - a.hits;
const pub = e => ({ name: e.name, points: e.points, secs: e.secs });

async function leaderboard(url, env) {
  const lb = await loadLb(env);
  const dev = cleanId(url.searchParams.get('dev'));
  let me = null;
  if (dev) {
    const i = lb.findIndex(e => e.k === dev);
    if (i >= 0) me = { rank: i + 1, ...pub(lb[i]) };
    else {
      const b = JSON.parse((await env.KV.get('b:' + dev)) || 'null');
      if (b) me = { rank: null, ...pub(b) };
    }
  }
  return json({ top: lb.slice(0, LB_SIZE).map(pub), me, size: LB_SIZE });
}
async function checkCode(code, env) {
  const m = /^SC-([A-Z2-9]{8})-([A-Z2-9]{6})$/.exec(String(code || '').trim().toUpperCase());
  if (!m) return null;
  const [, id, sig] = m;
  if ((await hmac(env.SECRET, id)).slice(0, 6) !== sig) return null;
  const rec = JSON.parse((await env.KV.get('r:' + id)) || 'null');
  return rec ? { id, rec } : null;
}

async function verify(url, env) {
  const r = await checkCode(url.searchParams.get('code'), env);
  if (!r) return json({ valid: false });
  return json({ valid: true, redeemed: r.rec.redeemed, coins: r.rec.coins, name: r.rec.name });
}

async function redeem(req, env) {
  if (!env.ADMIN_KEY || req.headers.get('x-admin-key') !== env.ADMIN_KEY) return json({ error: 'forbidden' }, 403);
  const b = await req.json().catch(() => ({}));
  const r = await checkCode(b.code, env);
  if (!r) return json({ ok: false, error: 'invalid_code' }, 404);
  if (r.rec.redeemed) return json({ ok: false, error: 'already_redeemed' }, 409);
  r.rec.redeemed = true; r.rec.redeemedAt = Date.now();
  await env.KV.put('r:' + r.id, JSON.stringify(r.rec));
  return json({ ok: true, coins: r.rec.coins, name: r.rec.name });
}
