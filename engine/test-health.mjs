/* test-health.mjs — health.mjs must run its checks when started through a symlinked folder, not exit silently.
   Run: node test-health.mjs
   Uses a throwaway copy with its own config and home, so it never touches your real brain files. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'health-')));
const env = {
  ...process.env, NEUROLINK_HOME: tmp, NEUROLINK_VAULT: tmp, NEUROLINK_REFLECT_QUEUE: path.join(tmp, 'q'),
  NEUROLINK_RAG_URL: 'http://127.0.0.1:9', NEUROLINK_LAUNCHCTL_CMD: 'false', NEUROLINK_LAUNCHD_DIR: tmp,
  NEUROLINK_LOG: path.join(tmp, 'neuron-log.jsonl'), NEUROLINK_SELFTEST_LOG: path.join(tmp, 'selftest-log.jsonl'),
};
delete env.NEUROLINK_INDEX_FILE;  // a caller's override would bypass the config under test
const run = script => execFileSync(process.execPath, [script], { env, encoding: 'utf8' });

try {
  const real = path.join(tmp, 'engine');
  fs.mkdirSync(real);
  for (const f of ['health.mjs', 'config.mjs']) fs.copyFileSync(path.join(import.meta.dirname, f), path.join(real, f));
  fs.writeFileSync(path.join(real, 'neurolink.config.json'), JSON.stringify({ vault: tmp, home: tmp, logDir: tmp }));
  fs.symlinkSync(real, path.join(tmp, 'link'));
  fs.writeFileSync(path.join(tmp, 'importer.mjs'), "import './link/health.mjs';\n");

  assert.match(run(path.join(real, 'health.mjs')), /brain health/, 'direct run prints the report');
  assert.match(run(path.join(tmp, 'link', 'health.mjs')), /brain health/, 'run through a symlink prints the report');
  assert.doesNotMatch(run(path.join(tmp, 'importer.mjs')), /brain health/, 'importing health.mjs does not run it');

  // indexFile in the config moves the freshness check off <home>/rag-index.json (none exists here)
  assert.match(run(path.join(real, 'health.mjs')), /no index file/, 'without indexFile the missing home index is reported');
  const live = path.join(tmp, 'live-index.json');
  fs.writeFileSync(live, '{}');
  fs.writeFileSync(path.join(real, 'neurolink.config.json'), JSON.stringify({ vault: tmp, home: tmp, logDir: tmp, indexFile: live }));
  assert.doesNotMatch(run(path.join(real, 'health.mjs')), /no index file/, 'indexFile is the file the freshness check reads');

  // a configured service that does not answer is a failed check and an alert
  fs.writeFileSync(path.join(real, 'neurolink.config.json'), JSON.stringify({ vault: tmp, home: tmp, logDir: tmp,
    serviceChecks: [{ name: 'test embed', url: 'http://127.0.0.1:9/health' }] }));
  const down = run(path.join(real, 'health.mjs'));
  assert.match(down, /❌ test embed reachable/, 'a down service shows as a failed check');
  assert.match(down, /test embed down/, 'a down service raises a flag');

  // a mistyped serviceChecks value is ignored instead of breaking config import
  fs.writeFileSync(path.join(real, 'neurolink.config.json'), JSON.stringify({ vault: tmp, home: tmp, logDir: tmp, serviceChecks: 'oops' }));
  assert.match(run(path.join(real, 'health.mjs')), /brain health/, 'a non-array serviceChecks still runs health');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log('✓ health.mjs runs directly and through a symlink, and not when imported');
