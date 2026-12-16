import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Firestore } from '@google-cloud/firestore';
import { reserveBackgroundDelivery } from '../src/background-delivery.js';
import { FirestoreStore } from '../src/gcp.js';
import { OAuthStore, digest, type Flow } from '../src/auth/store.js';
import { observeRoute, recentRoutes, RECENT_ROUTES_KEY, RECENT_ROUTE_TTL } from '../src/recent-routes.js';
import type { Message } from '../src/model.js';

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
test('real Firestore transactions consume code and rotate refresh exactly once across store instances', { skip: !emulator, timeout: 60_000 }, async () => {
  // Never run this integration test against a real project or a remote emulator.
  assert.match(emulator!, /^(127\.0\.0\.1|localhost):[0-9]+$/);
  const projectId = 'demo-telegram-dot-bridge';
  const collection = 'oauth_test_' + randomUUID().replaceAll('-', '');
  const db = new Firestore({ projectId });
  const secondDb = new Firestore({ projectId });
  try {
    const first = new OAuthStore(new FirestoreStore(db, collection), Date.now);
    const second = new OAuthStore(new FirestoreStore(secondDb, collection), Date.now);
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
    const matchesGrant = (flow: Flow) => flow.authorization.resource === binding.resource;
    assert.equal((await second.access(tokens.access_token, matchesGrant))?.sub, 'owner');
    const rotations = await Promise.all([
      first.rotate(tokens.refresh_token, binding), second.rotate(tokens.refresh_token, binding),
    ]);
    assert.equal(rotations.filter(Boolean).length, 1);
    // The losing concurrent use is an authenticated replay and revokes the family.
    assert.equal(await first.access(tokens.access_token, matchesGrant), undefined);
    const refreshed = rotations.find(Boolean)!;
    assert.equal(await second.access(refreshed.access_token, matchesGrant), undefined);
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

test('Firestore group and private topic context is scoped and has TTL timestamps', { skip: !emulator, timeout: 60_000 }, async () => {
  assert.match(emulator!, /^(127\.0\.0\.1|localhost):[0-9]+$/);
  const db = new Firestore({ projectId: 'demo-telegram-dot-bridge' });
  const collection = 'family_test_' + randomUUID().replaceAll('-', '');
  const store = new FirestoreStore(db, collection);
  const now = Date.now();
  try {
    for (const [id, timeline] of [['1', 'a:001'], ['2', 'a:002'], ['3', 'b:003'], ['4', 'a:004'], ['5', 'c:005'], ['6', 'c:006']] as const) {
      const eventId = `tg_${id}`;
      const privateTopic = timeline.startsWith('c:');
      const message: Message = {
        eventId, updateId: Number(id), messageId: Number(id), timestamp: new Date(now).toISOString(),
        chatId: privateTopic ? '123' : '-1001234', userId: '123', owner: 'owner', text: 'test message',
        createdAt: now, subscriptionId: 'sub', epoch: 'epoch', delivery: 'pending', attempts: 1,
        family: { timeline, routeKey: privateTopic ? 'private:123:71' : 'regular:-1001234:71', threadId: 71 },
      };
      await store.change<Message, void>(`event:${eventId}`, () => ({ value: message, result: undefined }));
    }
    assert.deepEqual((await store.familyHistory('a:000', 'a:004', 2)).map(message => message.eventId), ['tg_2', 'tg_1']);
    assert.deepEqual((await store.familyHistory('c:000', 'c:006', 2)).map(message => message.eventId), ['tg_5']);
    for (const id of ['1', '5']) {
      const snapshot = await db.collection(collection).doc(`event:tg_${id}`).get();
      assert.equal(snapshot.data()!.deleteAfter.toMillis(), now + 86_400_000);
    }
  } finally {
    const docs = await db.collection(collection).get();
    await Promise.all(docs.docs.map(doc => doc.ref.delete()));
    await db.terminate();
  }
});

test('recent routes retain the newest observation across Firestore transactions and set deleteAfter', { skip: !emulator, timeout: 60_000 }, async () => {
  assert.match(emulator!, /^(127\.0\.0\.1|localhost):[0-9]+$/);
  const db = new Firestore({ projectId: 'demo-telegram-dot-bridge' });
  const collection = 'recent_routes_test_' + randomUUID().replaceAll('-', '');
  const store = new FirestoreStore(db, collection);
  const doc = db.collection(collection).doc(RECENT_ROUTES_KEY);
  const owner = { owner: 'owner', userId: '123', botId: '456' };
  const now = Date.now();
  const route = {
    chatId: '123', routeKey: 'private:123:71', threadId: 71, chatType: 'private' as const,
    observedAt: now, sentAt: now, messageId: 42, label: 'Main',
  };
  try {
    await Promise.all([
      observeRoute(store, owner, route),
      observeRoute(store, owner, { ...route, messageId: 41, observedAt: now + 500, label: 'Older' }),
    ]);
    const snapshot = await doc.get();
    assert.equal(snapshot.data()!.deleteAfter.toMillis(), now + RECENT_ROUTE_TTL);
    assert.deepEqual(await recentRoutes(store, owner, now + 500), [route]);
    assert.deepEqual(await recentRoutes(store, owner, now + RECENT_ROUTE_TTL), []);
    assert.deepEqual(await recentRoutes(store, { ...owner, owner: 'different' }, now + 500), []);
  } finally {
    await doc.delete();
    await db.terminate();
  }
});

test('plain private reply receipts are inside the expiring event and writes do not extend deleteAfter', { skip: !emulator, timeout: 60_000 }, async () => {
  assert.match(emulator!, /^(127\.0\.0\.1|localhost):[0-9]+$/);
  const db = new Firestore({ projectId: 'demo-telegram-dot-bridge' });
  const collection = 'reply_ttl_test_' + randomUUID().replaceAll('-', '');
  const store = new FirestoreStore(db, collection);
  const doc = db.collection(collection).doc('event:tg_100');
  const now = Date.now();
  try {
    await store.change<Message, void>(doc.id, () => ({
      value: {
        eventId: 'tg_100', updateId: 100, messageId: 100, chatId: '123', userId: '123', text: 'test',
        timestamp: new Date(now).toISOString(), createdAt: now, subscriptionId: 'sub', epoch: 'epoch',
        owner: 'owner', delivery: 'delivered', attempts: 1,
      }, result: undefined,
    }));
    const first = (await doc.get()).data()!;
    assert.equal(first.deleteAfter.toMillis(), now + 86_400_000);
    await store.change<Message, void>(doc.id, current => ({
      value: { ...current!, replies: [{ id: 'final', state: 'sent', hash: 'hash', startedAt: now + 600_000, messageId: 101 }] },
      result: undefined,
    }));
    const [only] = (await db.collection(collection).get()).docs;
    assert.equal(only?.id, doc.id);
    assert.equal(only?.data().replies[0].messageId, 101);
    assert.equal(only?.data().deleteAfter.toMillis(), first.deleteAfter.toMillis());
    assert.equal((await db.collection(collection).get()).size, 1);
  } finally {
    await doc.delete();
    await db.terminate();
  }
});

test('background reservation is atomic in Firestore and its TTL keeps the daily bucket past the last valid retry', { skip: !emulator, timeout: 60_000 }, async () => {
  assert.match(emulator!, /^(127\.0\.0\.1|localhost):[0-9]+$/);
  const db = new Firestore({ projectId: 'demo-telegram-dot-bridge' });
  const collection = 'background_ttl_test_' + randomUUID().replaceAll('-', '');
  const store = new FirestoreStore(db, collection);
  const now = Date.parse('2026-12-16T23:59:59Z');
  const id = '2026-12-16T23:59:59Z/synthetic';
  try {
    const reserve = () => reserveBackgroundDelivery(store, 'owner', 'private:123:71', id, 'mock report', () => now);
    const results = await Promise.all([reserve(), reserve()]);
    assert.equal(results.filter(result => result.claimed).length, 1);
    const doc = (await db.collection(collection).get()).docs[0]!.data();
    assert.equal(doc.deleteAfter.toMillis(), Date.parse('2026-12-18T00:00:00Z'));
    assert.equal(doc.deliveries.length, 1);
    assert.doesNotMatch(JSON.stringify(doc), /mock report/);
  } finally {
    const docs = await db.collection(collection).get();
    await Promise.all(docs.docs.map(doc => doc.ref.delete()));
    await db.terminate();
  }
});
