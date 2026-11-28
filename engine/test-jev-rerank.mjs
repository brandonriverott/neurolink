/* test-jev-rerank.mjs — the Jev rerank adapter fails closed: only approved fields leave, and with no
   transport, no budget or an unconfigured ledger it never sends a request.
   Run: node test-jev-rerank.mjs  (no network, no config) */
import assert from 'node:assert';
import { createSharedBudget, jevRerank, __test } from './jev-rerank.mjs';

const hits = [
  { snippet: 'first passage', path: 'secret/a.md', title: 'A' },
  { snippet: 'second passage', path: 'secret/b.md', title: 'B' },
];
const fields = ['query', 'passage_text'];
let calls = 0;
const request = async () => { calls++; return {}; };
const okBudget = { reserve: () => 1, settle: () => true };

// payload carries only the question and passage text: no paths, titles or other fields
const payload = __test.makePayload('q', hits, fields);
assert.deepStrictEqual(Object.keys(payload.state), ['question', 'passages']);
assert.ok(!JSON.stringify(payload).includes('secret/'), 'paths never leave');
assert.strictEqual(__test.makePayload('q', hits, [...fields, 'path']), null, 'an extra field is refused');
assert.strictEqual(__test.makePayload('q', hits, ['query']), null, 'a missing required field is refused');

const reason = async opts => (await jevRerank('q', hits, { enabled: true, approvedOutboundFields: fields, ...opts })).jev.reason;
assert.strictEqual(await reason({ budget: okBudget }), 'no-injected-authorized-transport');
assert.strictEqual(await reason({ request }), 'missing-or-exhausted-budget');
assert.strictEqual(await reason({ request, budget: createSharedBudget({}) }), 'missing-or-exhausted-budget');
assert.strictEqual(await reason({ request, budget: okBudget, approvedOutboundFields: undefined }), 'outbound-data-not-approved');
assert.strictEqual(calls, 0, 'no request was sent on any fail-closed path');

// an unconfigured ledger refuses every reservation
assert.strictEqual(createSharedBudget({}).reserve({ estimatedInputTokens: 10 }), null);
assert.strictEqual(createSharedBudget({}).settle(1, 10), false);
console.log('✓ jev-rerank sends only approved fields and never calls out without transport and budget');
