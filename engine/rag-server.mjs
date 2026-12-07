#!/usr/bin/env node
/* ============================================================
   rag-server.mjs — the brain's backend.
   - loads rag-index.json into memory (packed Float32 matrix)
   - embeds queries on-device (MiniLM)
   - GET /search?q=&k=  → hybrid (semantic + keyword) + wikilink graph-expand
   - POST /chat         → RAG → context + prompt for the caller's model (or a pluggable responder CLI with mode:'answer')
   - serves the cockpit at /  (so chat fetches are same-origin)

   Run:  node rag-server.mjs      then open http://localhost:8920
   ============================================================ */
import { execFile } from 'node:child_process';
import { pipeline } from '@huggingface/transformers';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanVaultGraph } from './vault-graph.mjs';
import { LiveIndex } from './live-index.mjs';
import { createSharedBudget, jevRerank } from './jev-rerank.mjs';
import { CONFIG } from './config.mjs';

// live graph for the HD brain — scanned on demand, cached briefly (opens are rare)
let _graphCache = null, _graphAt = 0;
function liveGraph() {
  if (_graphCache && Date.now() - _graphAt < 15000) return _graphCache;
  _graphCache = scanVaultGraph(); _graphAt = Date.now();
  return _graphCache;
}

const DIR = import.meta.dirname;
const PORT = 8920;
// Jev rerank (query + passage text only) runs only for explicit ?rerank=jev calls from 127.0.0.1;
// nothing calls it automatically.
const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
// Empty jevBudget config: the budget object still exists but reserve() returns null, so every Jev call
// falls back before a request is sent. The daily call cap is enforced by the ledger script (see README).
const JEV_LEDGER = Object.freeze({ ...CONFIG.jevBudget });
// TYPESAFE_API_KEY from the environment, else an `export TYPESAFE_API_KEY=...` line in ~/.zshrc (read, never
// evaluated). The key is never logged or returned.
function typesafeKey() {
  if (process.env.TYPESAFE_API_KEY) return process.env.TYPESAFE_API_KEY;
  try {
    const m = fs.readFileSync(path.join(os.homedir(), '.zshrc'), 'utf8')
      .match(/^export TYPESAFE_API_KEY=(["']?)([A-Za-z0-9_.-]+)\1\s*$/m);
    return m ? m[2] : '';
  } catch { return ''; }
}
async function jevRequest(payload, { signal }) {
  const key = typesafeKey();
  if (!key) throw new Error('no-key');
  const res = await fetch(JEV_ENDPOINT, {
    method: 'POST', signal, redirect: 'error', body: JSON.stringify(payload),
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`http-${res.status}`);
  return await res.json();
}
const localDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// Built per request: the ledger campaign rolls over at local midnight, so at most 20 Jev calls a day.
// No key → no transport → the adapter falls back before reserving any budget.
function jevRerankOptions() {
  return {
    enabled: true,
    approvedOutboundFields: ['query', 'passage_text'],
    timeoutMs: 1500,
    request: typesafeKey() ? jevRequest : undefined,
    budget: createSharedBudget({ ...JEV_LEDGER, campaignId: `neurolink-${localDay(new Date())}` }),
  };
}
const MODEL = 'Xenova/all-MiniLM-L6-v2';
const STOP = new Set('the a an of to in on for and or is are was were be been it this that with as at by from i you he she they we my your our me him her them his their its can could would should do does did how what who why when where which'.split(' '));

console.log('loading index…');
const liveIndex=new LiveIndex({out:path.join(DIR,'rag-index.json'),vault:CONFIG.vault,model:MODEL,
  refresh:()=>new Promise((resolve,reject)=>execFile(process.execPath,[path.join(DIR,'rag-index.mjs')],{cwd:DIR,timeout:20*60*1000,maxBuffer:2*1024*1024},err=>err?reject(err):resolve()))});
await liveIndex.load();
console.log(`✓ ${liveIndex.health().chunks} chunks · dim ${liveIndex.health().dim} · model ${MODEL}`);
liveIndex.start();

console.log('loading embedder…');
const embed = await pipeline('feature-extraction', MODEL);
async function embedQuery(q) {
  const out = await embed([q], { pooling: 'mean', normalize: true });
  return out.data; // Float32Array(DIM), normalized
}

async function retrieve(q, k, includeSelf = false, lessons = false) {
  const searchIndex=liveIndex.search;
  if (!lessons) {
    const direct = searchIndex.exact(q, k, { includeSelf });
    if (direct !== null) return direct;
  }
  return searchIndex.search(await embedQuery(q), terms(q), k, { query: q, includeSelf, lessons });
}
function terms(q) { return [...new Set(q.toLowerCase().match(/[a-z0-9]{2,}/g) || [])].filter(t => !STOP.has(t)); }

// ---- optional answer step: any CLI that prints its answer to stdout ----
// Same convention the neurons use (`$NEUROLINK_CLAUDE_CMD -p "<prompt>"`), so this
// can be claude, llm-hermes.sh, llm-luna.sh, or any local model wrapper. Nothing
// here requires Claude: with no responder configured, /chat returns the context
// and the CALLER's own model answers.
// NEUROLINK_CLAUDE_CMD unset → 'claude'. Set it to 'none' (or an empty value) to
// disable the server-side answerer entirely, so /chat is always caller-side.
const RAW_RESPONDER = (process.env.NEUROLINK_CLAUDE_CMD ?? 'claude').trim();
const RESPONDER_DISABLED = RAW_RESPONDER === '' || RAW_RESPONDER.toLowerCase() === 'none';
// A relative script path is resolved once, so the health probe (server cwd) and the
// responder (cwd /tmp) refer to the same file. Bare names still resolve via PATH.
const RESPONDER_CMD = RESPONDER_DISABLED ? '' : (/[\/\\]/.test(RAW_RESPONDER) ? path.resolve(RAW_RESPONDER) : RAW_RESPONDER);
// Model family for the claude CLI (resolves to the latest of that family, e.g. Sonnet 5.5).
// Ignored for non-claude wrappers (llm-hermes.sh etc.) so their `-p <prompt>` contract holds.
const RESPONDER_MODEL = (process.env.NEUROLINK_CLAUDE_MODEL || '').trim() || 'sonnet';
const RESPONDER_TIMEOUT = 120000;
const isClaudeCli = () => /(^|[\/\\])claude(\.exe|\.cmd|\.bat)?$/i.test(RESPONDER_CMD);
// Real executability check: a directory or a plain file named `claude` does not count.
function isExecutable(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch { return false; }
}
// Checked per request (a few stats) so installing or removing the CLI shows up without a restart.
function responderAvailable() {
  if (!RESPONDER_CMD) return false;
  if (RESPONDER_CMD.includes('/') || RESPONDER_CMD.includes('\\')) return isExecutable(RESPONDER_CMD);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  return (process.env.PATH || '').split(path.delimiter).filter(Boolean)
    .some(d => exts.some(x => isExecutable(path.join(d, RESPONDER_CMD + x))));
}

function callResponder(prompt) {
  return new Promise((resolve, reject) => {
    const args = isClaudeCli() ? ['--model', RESPONDER_MODEL, '-p', prompt] : ['-p', prompt];
    execFile(RESPONDER_CMD, args, { encoding: 'utf8', maxBuffer: 1 << 24, cwd: '/tmp', timeout: RESPONDER_TIMEOUT, killSignal: 'SIGKILL' }, (err, stdout) => {
      if (err) reject(err); else resolve(stdout);
    });
  });
}

// Context and prompt come back with every /chat response, so a caller can answer
// with whatever model it is already running instead of paying for one here.
function buildContext(hits) {
  return hits.map((h, n) => `[${n + 1}] ${h.title}${h.heading ? ' › ' + h.heading : ''} (${h.file})\nEvidence: ${h.evidence_tier}; ${h.guidance_status}; ${h.content_status}. ${h.evidence_notice}\n${h.snippet}`).join('\n\n');
}
function buildPrompt(question, hits) {
  return `You are ${CONFIG.ownerName}'s second brain. Answer ONLY from the provided context from their Obsidian vault. Cite sources as [n]. If the context doesn't cover it, say so plainly. Rejected and pending evidence is never active guidance; receipts and historical sources do not prove current state. Respect each source evidence label and say when current state needs verification. Be concise and direct.\n\nQuestion: ${question}\n\nContext from the vault:\n${buildContext(hits)}`;
}

// ---- http ----
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css' };
function serveFile(res, file) {
  try {
    const buf = fs.readFileSync(path.join(DIR, file));
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'text/plain' });
    res.end(buf);
  } catch { res.writeHead(404); res.end('not found'); }
}
function json(res, obj, code = 200) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// Listen on this machine plus any extra addresses from config listenHosts (e.g. a Tailscale IP for a
// second computer) — never on the open local network: /chat can spawn the configured responder (2026-10-21).
const HOSTS = ['127.0.0.1', ...CONFIG.listenHosts];
const SAME_HOSTS = new Set([...HOSTS, 'localhost'].map(h => `${h}:${PORT}`.toLowerCase()));
const SAME_ORIGINS = new Set([...SAME_HOSTS].map(h => `http://${h}`));

// A browser page from another site must not read vault text, run Claude, or trigger Jev here
// (no CORS headers are sent, and cross-site browser requests are refused outright). The brain's
// own pages are same-origin; hooks, a second computer and other scripts send neither header.
// Link clicks to the brain page stay allowed: the linking page cannot read it.
// The Host check stops DNS rebinding: a hostile domain re-pointed at this machine looks same-origin
// to the browser, but its requests still carry that domain as Host.
function foreign(req, page) {
  const o = req.headers.origin, site = req.headers['sec-fetch-site'];
  return !SAME_HOSTS.has((req.headers.host || '').toLowerCase()) || (o && !SAME_ORIGINS.has(o)) || (site && site !== 'same-origin' && site !== 'none' && !(page && req.headers['sec-fetch-mode'] === 'navigate'));
}

async function handle(req, res) {
  // Every response: no framing (clickjacking), no MIME sniffing, no cross-site <script>/<img> reads.
  res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  const u = new URL(req.url, `http://localhost:${PORT}`);
  if (foreign(req, u.pathname === '/' || u.pathname === '/brain.html')) return json(res, { error: 'forbidden origin' }, 403);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  if (u.pathname === '/' || u.pathname === '/brain.html') return serveFile(res, 'brain.html');
  // vault-data.js is not served: plain-http addresses (e.g. Tailscale) send no Sec-Fetch-*, so another
  // site's <script src> could read the whole graph. brain.html reads /graph live and tolerates its 404.
  if (u.pathname === '/graph') { try { return json(res, liveGraph()); } catch (e) { return json(res, { error: String(e) }, 500); } }
  if (u.pathname === '/health') { const up = responderAvailable(); return json(res, { ok: true, ...liveIndex.health(), model: MODEL, claude: up, responder: RESPONDER_CMD || null, responder_model: up && isClaudeCli() ? RESPONDER_MODEL : null }); }
  if (u.pathname === '/health/full') {
    try {
      const raw = fs.readFileSync(path.join(DIR, 'health-status.json'), 'utf8');
      const st = JSON.parse(raw);
      if (st.ts && (Date.now() - st.ts) > 6 * 3600 * 1000) return json(res, { error: 'health monitor stale', lastRun: st.ts, age_hours: Math.round((Date.now() - st.ts) / 3600000) });
      return json(res, st);
    } catch { return json(res, { error: 'health monitor not running or no status file' }, 503); }
  }

  if (u.pathname === '/search') {
    // Paid Jev reranks only for callers on the 127.0.0.1 listener (local hooks). Browsers always
    // send Sec-Fetch-* to 127.0.0.1, so foreign() already refuses other sites there; over plain-http
    // listenHosts they send none, and another site's <img> would look like a script. The socket can't be faked.
    // Checked before q so a refused request never reaches retrieval or Jev.
    const rerank = (u.searchParams.get('rerank') || '') === 'jev';
    if (rerank && req.socket.localAddress !== '127.0.0.1') return json(res, { error: 'rerank=jev is only served on 127.0.0.1' }, 403);
    const q = (u.searchParams.get('q') || '').trim();
    const kParam = u.searchParams.get('k');
    const kRaw = kParam === null || kParam.trim() === '' ? 16 : Number(kParam);
    const k = Number.isFinite(kRaw) ? Math.min(20, Math.max(1, Math.floor(kRaw))) : 16;
    if (!q) return json(res, { error: 'missing q' }, 400);
    // self-read guard is ON by default; ?includeSelf=1 opts a caller back in
    const includeSelf = /^(1|true|yes)$/i.test(u.searchParams.get('includeSelf') || '');
    // ?lane=lessons: only past failures, lessons, rejections, reviews, checkpoints and handoffs
    const lessons = (u.searchParams.get('lane') || '') === 'lessons';
    const t0 = Date.now();
    let hits;try{hits=await retrieve(q,k,includeSelf,lessons);}catch(e){return json(res,{error:String(e)},503);}
    // ?rerank=jev → Jev scores the top 8 passages and reorders them (fail-open; 20 calls/day ledger).
    let jev;
    if (rerank) {
      try { ({ hits, jev } = await jevRerank(q, hits, jevRerankOptions())); } catch (e) {
        jev = { used: false, reason: 'adapter-error' };
        console.error('[jev-rerank] adapter threw:', String(e?.message || e).slice(0, 120)); // never the query
      }
      // One line per Jev attempt so ledger calls can be traced to a caller; never the query or passage text.
      const ua = String(req.headers['user-agent'] || '-').replace(/[^\x20-\x7e]/g, '?').slice(0, 60);
      console.log(`[jev-rerank] ${new Date().toISOString()} used=${jev.used} reason=${jev.reason || '-'} confident=${jev.confident ?? '-'}/${jev.scored ?? '-'} ua=${ua}`);
    }
    // One line per /search so "did the agent pull the vault" is measurable.
    // Never the query text or the top note's path (both are personal metadata) —
    // region only; same rule as the Jev line.
    const rua = String(req.headers['user-agent'] || '-').replace(/[^\x20-\x7e]/g, '?').slice(0, 40);
    console.log(`[search] ${new Date().toISOString()} ms=${Date.now() - t0} k=${k} hits=${hits.length} region=${hits[0]?.region || '-'} ua=${rua}`);
    return json(res, { q, ms: Date.now() - t0, selfReadGuard: !includeSelf, ...(lessons ? { lane: 'lessons' } : {}), ...(jev ? { jev } : {}), hits });
  }

  if (u.pathname === '/chat' && req.method === 'POST') {
    let raw = ''; for await (const c of req) raw += c;
    let body = {}; try { body = JSON.parse(raw || '{}'); } catch {}
    if (!body || typeof body !== 'object') body = {};
    const q = typeof body.q === 'string' ? body.q.trim() : '';
    if (!q) return json(res, { error: 'missing q' }, 400);
    // mode: 'context' (the default) never spawns a model — the caller answers with
    // whatever model it is already running. mode: 'answer' asks the configured
    // responder CLI to answer, for callers with no model of their own (the cockpit).
    const wantAnswer = typeof body.mode === 'string' && body.mode.toLowerCase() === 'answer';
    const hits = await retrieve(q, 16);  // self-read guard: brain never reasons over its own past output
    const prompt = buildPrompt(q, hits);
    if (!wantAnswer || !RESPONDER_CMD) return json(res, { mode: 'context', q, prompt, hits, responder: RESPONDER_CMD || null });
    try { const answer = await callResponder(prompt); return json(res, { mode: 'answer', q, answer, prompt, hits, responder: RESPONDER_CMD }); }
    catch (e) { return json(res, { mode: 'context', q, prompt, hits, responder: RESPONDER_CMD, error: String(e) }); }
  }

  res.writeHead(404); res.end('not found');
}

const servers = [];
let stopping = false;
function listenOn(host) {
  // Any throw in handle (e.g. new URL on a request for '//') must answer, not become an
  // unhandled rejection that exits the process — any web page could send that request.
  const server = http.createServer((req, res) => handle(req, res).catch(e => { console.error('handler error', req.method, String(req.url || '').split('?')[0], e); if (!res.headersSent) json(res, { error: 'server error' }, 500); else res.destroy(); }));
  // Tailscale may not be up yet at boot; keep retrying without taking down localhost.
  server.once('error', e => { console.log(`listen ${host}:${PORT} failed (${e.code}); retrying in 60s`); if (!stopping) setTimeout(() => listenOn(host), 60000).unref(); });
  server.listen(PORT, host, () => { servers.push(server); console.log(`🧠 Neurolink brain server  →  http://${host}:${PORT}`); });
}
HOSTS.forEach(listenOn);
console.log(`   /search?q=…   /chat (POST)   /health`);
console.log(`   chat responder: ${RESPONDER_CMD ? `${RESPONDER_CMD}${isClaudeCli() ? ` (model: ${RESPONDER_MODEL})` : ''}` : 'none (caller-side models answer)'}\n`);

// Supported future shutdowns stop accepting work and let in-flight requests
// and the current index subprocess finish instead of forcing a restart.
process.once('SIGTERM',()=>{stopping=true;liveIndex.stop();servers.forEach(s=>s.close());});
