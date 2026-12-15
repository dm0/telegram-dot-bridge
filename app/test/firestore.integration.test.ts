import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Firestore } from '@google-cloud/firestore';
import { FirestoreStore } from '../src/gcp.js';
import { OAuthStore, digest } from '../src/auth/store.js';
import type { Sealer } from '../src/model.js';

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
test('real Firestore transactions consume code and rotate refresh exactly once across store instances', { skip: !emulator, timeout: 60_000 }, async () => {
  // Never run this integration test against a real project or a remote emulator.
  assert.match(emulator!, /^(127\.0\.0\.1|localhost):[0-9]+$/);
  const projectId = 'demo-telegram-dot-bridge';
  const collection = 'oauth_test_' + randomUUID().replaceAll('-', '');
  const db = new Firestore({ projectId });
  const secondDb = new Firestore({ projectId });
  const sealer: Sealer = {
    async seal(value, context) { return Buffer.from(context + '\0' + value).toString('base64'); },
    async open(value, context) { const result = Buffer.from(value, 'base64').toString(); assert.ok(result.startsWith(context + '\0')); return result.slice(context.length + 1); },
  };
  try {
    const first = new OAuthStore(new FirestoreStore(db, collection), sealer, Date.now);
    const second = new OAuthStore(new FirestoreStore(secondDb, collection), sealer, Date.now);
    const verifier = 'x'.repeat(43);
    const binding = { clientId: 'public-client', redirectUri: 'https://chatgpt.com/callback', issuer: 'https://bridge.example', resource: 'https://bridge.example/mcp' };
    const cookie = await first.create({ ...binding, state: 'client-state', scope: 'telegram:reply', challenge: digest(verifier) }, { state: 'google-state', sessionId: 'test-session' });
    const login = await second.takeLogin(cookie, 'google-state');
    assert.ok(login);
    assert.equal(await first.takeLogin(cookie, 'google-state'), undefined);
    await second.consent(login.id, { uid: 'owner', authenticatedAt: Date.now() });
    const outcome = await first.finish(cookie, true); assert.ok(outcome?.code);
    const exchanges = await Promise.all([
      first.exchange(outcome.code, verifier, binding), second.exchange(outcome.code, verifier, binding),
    ]);
    assert.equal(exchanges.filter(Boolean).length, 1);
    const tokens = exchanges.find(Boolean)!;
    assert.equal((await second.access(tokens.access_token))?.sub, 'owner');
    const rotations = await Promise.all([
      first.rotate(tokens.refresh_token, binding), second.rotate(tokens.refresh_token, binding),
    ]);
    assert.equal(rotations.filter(Boolean).length, 1);
    // The losing concurrent use is an authenticated replay and revokes the family.
    assert.equal(await first.access(tokens.access_token), undefined);
    const refreshed = rotations.find(Boolean)!;
    assert.equal(await second.access(refreshed.access_token), undefined);
    const record = (await db.collection(collection).get()).docs[0]!.data();
    assert.equal(record.phase, 'grant'); assert.equal(record.revoked, true);
    assert.equal(typeof record.deleteAfter.toMillis(), 'number');
    const contents = JSON.stringify(record);
    assert.ok(!contents.includes(tokens.access_token)); assert.ok(!contents.includes(tokens.refresh_token));
  } finally {
    const docs = await db.collection(collection).get();
    await Promise.all(docs.docs.map(doc => doc.ref.delete()));
    await Promise.all([db.terminate(), secondDb.terminate()]);
  }
});
