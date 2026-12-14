// Runs the real Worker and a real (local, in-memory) D1 database through wrangler. Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { unstable_dev } from 'wrangler';

const KEY = 'test-owner-key';
const own = { Authorization: `Bearer ${KEY}` };
let worker;

// Smallest valid files of each type (only the header bytes are checked by the API)
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const WEBP = Uint8Array.from([...'RIFF'].map(c => c.charCodeAt(0)).concat([0, 0, 0, 0], [...'WEBP'].map(c => c.charCodeAt(0)), [1, 2]));

const stateWith = (note, imageIds = []) => ({
  settings: { startDate: '2026-01-01' }, adjustments: {},
  entries: [{ date: '2026-12-01', type: 'annual', hours: 8, note, evidence: imageIds.length ? { source: 'Slack', images: imageIds.map(id => ({ id, caption: '' })) } : null }]
});
const putState = (baseRev, state, headers = own) =>
  worker.fetch('/api/state', { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ baseRev, state }) });
const getState = async () => (await worker.fetch('/api/state')).json();
const putImage = (id, type, bytes, headers = own) =>
  worker.fetch(`/api/img/${id}`, { method: 'PUT', headers: { ...headers, 'content-type': type }, body: bytes });

before(async () => {
  worker = await unstable_dev('src/worker.js', {
    config: 'wrangler.jsonc', local: true, persist: false, vars: { EDIT_KEY: KEY },
    experimental: { disableExperimentalWarning: true, testMode: true, disableDevRegistry: true }
  });
});
after(async () => { await worker.stop(); });

test('anyone can read; an empty site has revision 0 and no state', async () => {
  const body = await getState();
  assert.deepEqual(body, { rev: 0, state: null });
});

test('writing without the key, or with a wrong key, is refused and changes nothing', async () => {
  assert.equal((await putState(0, stateWith('nope'), {})).status, 401);
  assert.equal((await putState(0, stateWith('nope'), { Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await getState()).state, null);
  assert.equal((await worker.fetch('/api/auth')).status, 401);
  assert.equal((await worker.fetch('/api/auth', { headers: own })).status, 204);
});

test('the owner can save, and a visitor without the key then sees the saved data', async () => {
  const res = await putState(0, stateWith('first'));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { rev: 1 });
  const seen = await getState();
  assert.equal(seen.rev, 1);
  assert.equal(seen.state.entries[0].note, 'first');
});

test('a stale page cannot overwrite newer data (revision check)', async () => {
  assert.equal((await putState(1, stateWith('second'))).status, 200);
  const stale = await putState(1, stateWith('from a stale page'));
  assert.equal(stale.status, 409);
  const seen = await getState();
  assert.equal(seen.rev, 2);
  assert.equal(seen.state.entries[0].note, 'second');
});

test('malformed or wrongly shaped saves are rejected', async () => {
  const bad = await worker.fetch('/api/state', { method: 'PUT', headers: own, body: 'not json' });
  assert.equal(bad.status, 400);
  assert.equal((await putState(2, { entries: 'nope', settings: {} })).status, 400);
  assert.equal((await putState(-1, stateWith('x'))).status, 400);
  assert.equal((await getState()).rev, 2);
});

test('screenshots: owner uploads, everyone can view the same bytes with the right type', async () => {
  assert.equal((await putImage('img-abc123', 'image/png', PNG, {})).status, 401);
  assert.equal((await putImage('img-abc123', 'image/png', PNG)).status, 200);
  const res = await worker.fetch('/api/img/img-abc123');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), PNG);
  assert.equal((await putImage('img-webp1', 'image/webp', WEBP)).status, 200);
});

test('screenshots: wrong type, fake content, empty and oversized files are refused', async () => {
  assert.equal((await putImage('img-bad001', 'text/html', PNG)).status, 415);
  assert.equal((await putImage('img-bad002', 'image/png', Uint8Array.from([1, 2, 3, 4, 5]))).status, 400);
  assert.equal((await putImage('img-bad003', 'image/png', new Uint8Array(0))).status, 400);
  const big = new Uint8Array(1_500_000); big.set(PNG);
  assert.equal((await putImage('img-bad004', 'image/png', big)).status, 413);
  assert.equal((await worker.fetch('/api/img/not-a-valid-id')).status, 400);
  assert.equal((await worker.fetch('/api/img/img-missing1')).status, 404);
});

test('saving removes screenshots that no entry uses any more, and keeps the ones that are used', async () => {
  const { rev } = await getState();
  assert.equal((await putState(rev, stateWith('keeps one', ['img-abc123']))).status, 200);
  assert.equal((await worker.fetch('/api/img/img-abc123')).status, 200);
  assert.equal((await worker.fetch('/api/img/img-webp1')).status, 404);
  const next = (await getState()).rev;
  assert.equal((await putState(next, stateWith('none'))).status, 200);
  assert.equal((await worker.fetch('/api/img/img-abc123')).status, 404);
});

test('unknown API paths and wrong methods do not do anything', async () => {
  assert.equal((await worker.fetch('/api/nothing')).status, 404);
  assert.equal((await worker.fetch('/api/state', { method: 'DELETE', headers: own })).status, 405);
});
