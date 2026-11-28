// Hardened second-stage adapter for Neurolink's existing retrieval results.
// No credential lookup or built-in network transport: the caller must inject a
// reviewed transport and explicitly approve the text fields it may transmit.
import { spawnSync } from 'node:child_process';

const INPUT_USD_PER_MILLION = 0.042;
const MAX_ESTIMATED_INPUT_TOKENS = 5000;
const MAX_CALL_COST_USD = MAX_ESTIMATED_INPUT_TOKENS * INPUT_USD_PER_MILLION / 1_000_000;
const REQUIRED_FIELDS = new Set(['query', 'passage_text']);
const ALLOWED_FIELDS = new Set(['query', 'passage_text']);
const CRITERIA = [
  'Unrelated',
  'Same topic, does not contain the answer',
  'Contains part of the answer',
  'Directly contains the answer',
];

export function createSharedBudget({ databasePath, campaignId, ledgerScriptPath, pythonExecutable = 'python3' } = {}) {
  function run(command, value, input = '') {
    if (![databasePath, campaignId, ledgerScriptPath].every((v) => typeof v === 'string' && v.length > 0)) return null;
    const args = [ledgerScriptPath, command, databasePath, campaignId];
    if (command !== 'status') args.push(String(value));
    const child = spawnSync(pythonExecutable, args, {
      encoding: 'utf8', timeout: 1000, maxBuffer: 4096, input,
    });
    if (child.error || child.status !== 0 || typeof child.stdout !== 'string') return null;
    try { return JSON.parse(child.stdout); } catch { return null; }
  }
  return {
    databasePath,
    campaignId,
    reserve({ estimatedInputTokens }) {
      if (!Number.isInteger(estimatedInputTokens) || estimatedInputTokens < 0
          || estimatedInputTokens > MAX_ESTIMATED_INPUT_TOKENS) return null;
      const result = run('reserve', estimatedInputTokens);
      return result?.ok === true && Number.isInteger(result.call_no) ? result.call_no : null;
    },
    settle(callNo, actualInputTokens) {
      if (!Number.isInteger(callNo)) return false;
      const input = Number.isInteger(actualInputTokens) && actualInputTokens >= 0 ? String(actualInputTokens) : '';
      const result = run('settle', callNo, input);
      return result?.ok === true;
    },
    snapshot() { return run('status', '-'); },
  };
}

function baseline(hits, reason) {
  return { hits, jev: { used: false, reason } };
}

function makePayload(query, hits, approvedOutboundFields) {
  if (!Array.isArray(approvedOutboundFields)) return null;
  const approved = new Set(approvedOutboundFields);
  if ([...approved].some((field) => !ALLOWED_FIELDS.has(field))) return null;
  if ([...REQUIRED_FIELDS].some((field) => !approved.has(field))) return null;
  if (typeof query !== 'string' || !query.trim()) return null;
  if (!Array.isArray(hits) || hits.length < 1) return null;
  const selected = hits.slice(0, 8);
  const question = query.trim().slice(0, 512);
  const passages = {};
  const questions = {};
  for (let i = 0; i < selected.length; i++) {
    const text = String(selected[i]?.source_context || selected[i]?.snippet || '').slice(0, 256);
    if (!text.trim()) return null;
    const id = `c${i}`;
    passages[id] = text;
    questions[id] = {
      type: 'score',
      instructions: `How well does \`passages.${id}\` answer \`question\`?`,
      criteria: CRITERIA,
    };
  }
  return {
    model: 'jev-latest',
    state: { question, passages },
    questions,
  };
}

// A malformed answer for any passage rejects the whole response. A well-formed answer below
// minConfidence only marks that passage uncertain (null): live Jev routinely returns a few of
// those, and rejecting everything for one of them meant the rerank never applied.
function parseScores(response, count, minConfidence) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const answer = response?.answers?.[`c${i}`];
    if (answer?.type !== 'score' || !Number.isFinite(answer.score) || answer.score < 0 || answer.score > 3) return null;
    if (!Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1) return null;
    out.push(answer.confidence >= minConfidence ? answer.score : null);
  }
  return out.some((score) => score !== null) ? out : null;
}

// Uncertain passages keep their place; confident ones are sorted by score into the slots
// confident passages held (ties keep base order). Returns a permutation of 0..n-1.
function confidentOrder(scores) {
  const order = scores.map((_, i) => i);
  const slots = order.filter((i) => scores[i] !== null);
  const ranked = [...slots].sort((a, b) => scores[b] - scores[a] || a - b);
  slots.forEach((slot, j) => { order[slot] = ranked[j]; });
  return order;
}

/**
 * Reorder at most the first 8 candidates returned by Neurolink retrieval.
 *
 * `approvedOutboundFields` must explicitly include both `query` and
 * `passage_text`; omitted, extra, or malformed approval fails closed. Query is
 * capped at 512 chars and each passage at 256 chars. Candidate IDs are ephemeral
 * ordinals. Titles, paths, tags, note IDs, and all other fields are never sent.
 * The original hits array and untouched tail are preserved on every fallback.
 */
export async function jevRerank(query, hits, options = {}) {
  if (!options.enabled) return baseline(hits, 'disabled');
  if (options.approvedOutboundFields === undefined) return baseline(hits, 'outbound-data-not-approved');
  const selected = Array.isArray(hits) ? hits.slice(0, 8) : [];
  const payload = makePayload(query, selected, options.approvedOutboundFields);
  if (!payload) return baseline(hits, 'outbound-policy-or-candidate-validation');
  if (typeof options.request !== 'function') return baseline(hits, 'no-injected-authorized-transport');

  // One token per UTF-8 byte is intentionally conservative for the pre-call budget gate.
  const estimatedInputTokens = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  const estimatedCostUsd = estimatedInputTokens * INPUT_USD_PER_MILLION / 1_000_000;
  if (estimatedInputTokens > MAX_ESTIMATED_INPUT_TOKENS || estimatedCostUsd > MAX_CALL_COST_USD) {
    return baseline(hits, 'per-call-cost-cap');
  }
  if (typeof options.budget?.reserve !== 'function') {
    return baseline(hits, 'missing-or-exhausted-budget');
  }
  let reservation;
  try { reservation = options.budget.reserve({ estimatedInputTokens, estimatedCostUsd }); } catch {}
  if (!Number.isInteger(reservation)) return baseline(hits, 'missing-or-exhausted-budget');

  const timeoutMs = Number.isInteger(options.timeoutMs)
    ? Math.max(50, Math.min(options.timeoutMs, 1500)) : 900;
  const minConfidence = Number.isFinite(options.minConfidence) ? options.minConfidence : 0.8;
  const controller = new AbortController();
  let timer;
  const startedAt = Date.now();
  try {
    // Exactly one request; no retry path.
    const requestPromise = Promise.resolve(options.request(payload, {
      signal: controller.signal, timeoutMs, estimatedInputTokens, estimatedCostUsd,
    }));
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('timeout'));
      }, timeoutMs);
    });
    const response = await Promise.race([requestPromise, timeoutPromise]);
    const usage = response?.usage?.input_tokens;
    let usageSettled = false;
    try { usageSettled = options.budget.settle(reservation, usage) === true; } catch {}
    if (!usageSettled) return baseline(hits, 'usage-unconfirmed');
    const scores = parseScores(response, selected.length, minConfidence);
    if (!scores) return baseline(hits, 'uncertain-or-invalid-response');
    const order = confidentOrder(scores);
    const reordered = [...hits];
    const ranked = order.map((i) => ({
      ...selected[i], jev_score: scores[i], base_rank: i + 1,
    }));
    reordered.splice(0, selected.length, ...ranked);
    const confident = scores.filter((score) => score !== null).length;
    return {
      hits: reordered,
      jev: { used: true, model: response.model, ms: Date.now() - startedAt, confident, scored: scores.length,
        estimatedInputTokens, estimatedCostUsd },
    };
  } catch (error) {
    try { options.budget.settle(reservation, null); } catch {}
    return baseline(hits, error?.message === 'timeout' ? 'timeout' : 'request-failed');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const __test = { makePayload, parseScores, confidentOrder };
