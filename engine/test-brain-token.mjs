/* test-brain-token.mjs — the brain token goes only to loopback or a configured host.
   Run: node test-brain-token.mjs  (throwaway config and token; never reads your real ones) */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert';
import { pathToFileURL } from 'node:url';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brain-token-')));
try {
  fs.copyFileSync(path.join(import.meta.dirname, 'config.mjs'), path.join(tmp, 'config.mjs'));
  fs.writeFileSync(path.join(tmp, 'neurolink.config.json'), JSON.stringify({ vault: tmp, home: tmp, brainTokenHosts: ['brain.test'] }));
  fs.writeFileSync(path.join(tmp, 'token'), 'abc123\n');
  process.env.BRAIN_TOKEN_FILE = path.join(tmp, 'token');
  const { brainHeaders } = await import(pathToFileURL(path.join(tmp, 'config.mjs')));

  assert.deepStrictEqual(brainHeaders('http://127.0.0.1:8920/health'), { 'x-brain-token': 'abc123' }, 'loopback gets it');
  assert.deepStrictEqual(brainHeaders('http://localhost:8920/search?q=x'), { 'x-brain-token': 'abc123' }, 'localhost gets it');
  assert.deepStrictEqual(brainHeaders('http://brain.test:8930/health'), { 'x-brain-token': 'abc123' }, 'a listed host gets it');
  assert.deepStrictEqual(brainHeaders('http://other.example/health'), {}, 'an unlisted host does not');
  assert.deepStrictEqual(brainHeaders('not a url'), {}, 'a bad URL does not');
  process.env.BRAIN_TOKEN_FILE = path.join(tmp, 'missing');
  assert.deepStrictEqual(brainHeaders('http://127.0.0.1:8920/health'), {}, 'no token file, no header');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log('✓ brain token goes only to loopback or a listed host');
