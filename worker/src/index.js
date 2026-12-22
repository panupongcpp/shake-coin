// Shogi Combo Rush backend — Cloudflare Worker + D1 (scores, sessions) + KV (legacy reward codes)
// Endpoints:
//   POST /api/start        {deviceId}                       -> {sid}
//   POST /api/finish       {sid, name, hits, misses, bestCombo, deviceId} -> {points, rank, best, speed} (or {ended:true} after the campaign)
//   GET  /api/leaderboard                                    -> {top: [...]}
//   GET  /api/verify?code=SC-XXXX-YYYY                       -> {valid, redeemed, coins, name}
//   POST /api/redeem       {code}  header: x-admin-key       -> {ok}
//
// Keep these in sync with the values in index.html.
const MAX_POINTS = 100000;      // no score cap; the real ceiling is maxPointsFor(hits)
// No coins per round: prizes are given by final leaderboard rank (see PRIZES in index.html).
// After the campaign ends the leaderboard is frozen (Bangkok time).
const CAMPAIGN_END = Date.parse('2027-01-10T23:59:59+07:00');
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

// Round sessions live in D1 (KV's free tier allows only 1,000 writes/day; each round needs a write + delete).
async function start(req, env) {
  const body = await req.json().catch(() => ({}));
  const sid = randomId(12), now = Date.now();
  await env.DB.prepare('INSERT INTO sessions (sid, dev, t) VALUES (?1, ?2, ?3)').bind(sid, cleanId(body.deviceId), now).run();
  // Housekeeping: now and then, drop sessions older than 10 minutes (never finished).
  if (Math.random() < 0.05) await env.DB.prepare('DELETE FROM sessions WHERE t < ?1').bind(now - 600000).run();
  return json({ sid });
}

async function finish(req, env) {
  const b = await req.json().catch(() => ({}));
  const sid = cleanId(b.sid);
  // Atomic single use: the row is deleted and returned in one statement, so a sid can't be finished twice.
  const sess = sid ? await env.DB.prepare('DELETE FROM sessions WHERE sid = ?1 RETURNING dev, t').bind(sid).first() : null;
  if (!sess) return json({ error: 'invalid_or_used_session' }, 400);

  const elapsed = (Date.now() - sess.t) / 1000;
  const hits = num(b.hits, 1000), misses = num(b.misses, 1000), bestCombo = num(b.bestCombo, hits);
  const points = num(b.points, MAX_POINTS);
  const plausible =
    elapsed <= ROUND_SECONDS + GRACE_SECONDS &&
    hits + misses <= (elapsed + 1) * MAX_HITS_PER_SEC &&
    bestCombo <= hits &&
    points <= maxPointsFor(hits);
  if (!plausible) return json({ error: 'rejected', reason: 'implausible_result' }, 422);
  if (Date.now() > CAMPAIGN_END) return json({ points, ended: true });

  const name = cleanName(b.name);
  const dev = sess.dev || cleanId(b.deviceId);
  const speed = Math.round((hits / Math.max(1, elapsed)) * 100) / 100;

  // Leaderboard (D1): one row per player holding their best score. The upsert is a single atomic
  // statement, so simultaneous finishes can't overwrite each other (the old KV read-modify-write could).
  const key = dev || ('anon:' + name);
  await env.DB.prepare(
    `INSERT INTO scores (k, name, points, hits, best_combo, t) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(k) DO UPDATE SET
       name       = excluded.name,
       hits       = CASE WHEN excluded.points > scores.points THEN excluded.hits       ELSE scores.hits END,
       best_combo = CASE WHEN excluded.points > scores.points THEN excluded.best_combo ELSE scores.best_combo END,
       t          = CASE WHEN excluded.points > scores.points THEN excluded.t          ELSE scores.t END,
       points     = MAX(scores.points, excluded.points)`
  ).bind(key, name, points, hits, bestCombo, Date.now()).run();
  const me = await myRank(env, key);

  return json({ points, rank: me && me.rank, best: me ? me.points : points, speed });
}

// Ranking: higher points first; on a tie, whoever reached that score first (earlier t) ranks higher.
// Returns {rank (null when outside the Top LB_SIZE), name, points} or null if the player never played.
async function myRank(env, key) {
  const row = await env.DB.prepare('SELECT name, points, t FROM scores WHERE k = ?1').bind(key).first();
  if (!row) return null;
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM scores WHERE points > ?1 OR (points = ?1 AND t < ?2)')
    .bind(row.points, row.t).first();
  return { rank: n + 1 <= LB_SIZE ? n + 1 : null, name: row.name, points: row.points };
}

async function leaderboard(url, env) {
  const { results } = await env.DB.prepare('SELECT name, points FROM scores ORDER BY points DESC, t ASC LIMIT ?1').bind(LB_SIZE).all();
  const dev = cleanId(url.searchParams.get('dev'));
  const me = dev ? await myRank(env, dev) : null;
  return json({ top: results, me, size: LB_SIZE });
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
