// Retrieval policy checks: learning output visible by default, the brain's own reflections hidden,
// and the lessons lane (?lane=lessons). Run: node test-retrieval-policy.mjs
import assert from 'node:assert/strict';
import { evidenceFor, mayRetrieve, isLesson } from './retrieval-policy.mjs';
import { createSearchIndex } from './retrieval-search.mjs';

const keep = [
  ['_brain/patterns/x.md', 'latest routing pattern', { includeSelf: true }],
  ['_claude/learning/rejected/foo.md', 'why was the retry change rejected', {}],
  ['_claude/learning/review/x.md', 'pending learning review items', {}],
  ['_claude/learning/review/x.md', 'what is in learning review', {}],
  ['_claude/learning/trace-proposals/x.md', 'show trace proposals', {}],
  ['_claude/learning/candidates/x.md', 'retry ideas', {}],
  ['_claude/learning/promoted/x.md', 'promoted lessons about review loops', {}],
  ['notes/_archives/x.md', 'old notes', {}],
  ['ideas/Capture Plan.md', 'current capture plan', {}],
];
const drop = [
  ['_brain/patterns/x.md', 'generated reflection on routing', {}],
  ['_brain/patterns/x.md', 'read _brain/patterns/x.md', { literal: true }],
  ['_claude/learning/rejected/foo.md', 'how should the router handle retries', {}],
  ['_claude/learning/promoted/x.md', 'latest promoted lessons', {}],
  ['notes/_raw/messages/x.md', 'latest order', {}],
  ['_inbox/proposals/x.md', 'router retries', {}],
];
for (const [f, q, o] of keep) assert.ok(mayRetrieve(f, q, o), `should keep ${f} for "${q}"`);
for (const [f, q, o] of drop) assert.ok(!mayRetrieve(f, q, o), `should drop ${f} for "${q}"`);
assert.equal(evidenceFor('_claude/learning/candidates/x.md').evidence_tier, 'generated_output');
assert.equal(evidenceFor('_inbox/proposals/x.md').evidence_tier, 'pending_intake');

// Lessons lane: only lesson-like paths; rejected and pending material allowed there.
for (const [f, want] of [
  ['_claude/learning/rejected/foo.md', true], ['_claude/lessons/LESSONS.md', true],
  ['_claude/updates/2026-10-30-failure-lane-checkpoint-note.md', true], ['_claude/updates/2026-11-01-gateway-failure.md', true],
  ['_inbox/2026-11-02-deploy-rollback.md', true], ['_inbox/proposals/x.md', false],
  ['projects/Pricing.md', false], ['_brain/patterns/fail.md', false], ['notes/_raw/math-lesson.md', false],
  ['_claude/updates/2026-11-01-debug-broker-failover.md', false],
]) assert.equal(mayRetrieve(f, 'invoice retry fix', { lessons: true }), want, `lessons lane ${f}`);
assert.ok(mayRetrieve('_claude/lessons/old-backups/x.md', 'latest retry fix', { lessons: true }), 'lessons skip the current-context filter');
assert.ok(isLesson('\\_claude\\lessons\\LESSONS.md') && !isLesson('projects/lessons-plan.md'));

// Search: the lessons lane skips the literal-path lookup and filters ranked hits.
const meta = [
  { file: 'projects/Pricing.md', title: 'Pricing', heading: '', text: 'retry pricing', links: [] },
  { file: '_claude/lessons/LESSONS.md', title: 'Lessons', heading: '', text: 'retry lesson', links: [] },
];
const idx = createSearchIndex({ meta, matrix: new Float32Array([1, 0, 1, 0]), dim: 2 });
const lane = idx.search(new Float32Array([1, 0]), ['retry'], 5, { query: 'projects/Pricing.md retry', lessons: true });
assert.deepEqual(lane.map(h => h.file), ['_claude/lessons/LESSONS.md']);
const normal = idx.search(new Float32Array([1, 0]), ['retry'], 5, { query: 'projects/Pricing.md retry' });
assert.equal(normal[0].retrieval_mode.startsWith('literal_note'), true);
console.log('retrieval policy: ok');
