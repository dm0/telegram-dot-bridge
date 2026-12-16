import { Firestore } from '@google-cloud/firestore';
import { CloudTasksClient } from '@google-cloud/tasks';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import { OAuth2Client } from 'google-auth-library';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { callbackTransport, hash } from './security.js';
import { googleIdentity } from './auth/google.js';
import { oauthServer } from './auth/server.js';
import { registeredClients } from './auth/clients.js';
import type { Config, Dependencies, Store } from './model.js';

export class RuntimeConfigurationError extends Error {
  constructor(readonly setting: string, readonly reason: 'missing' | 'invalid') {
    super(`Runtime setting ${setting} is ${reason}`);
  }
}

function required(name: string) {
  const value = process.env[name];
  if (!value?.trim()) throw new RuntimeConfigurationError(name, 'missing');
  return value;
}

function publicOrigin() {
  const value = required('PUBLIC_URL').replace(/\/$/, '');
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.origin !== value) {
    throw new RuntimeConfigurationError('PUBLIC_URL', 'invalid');
  }
  return value;
}

function oauthClientsFromEnv() {
  try {
    return registeredClients(JSON.parse(process.env.MCP_OAUTH_CLIENTS ?? '[]'));
  } catch {
    throw new RuntimeConfigurationError('MCP_OAUTH_CLIENTS', 'invalid');
  }
}
export function readConfig(): Config {
  const publicUrl = publicOrigin();
  const allowedUser = required('ALLOWED_TELEGRAM_USER_ID');
  const allowedChat = required('ALLOWED_TELEGRAM_CHAT_ID');
  const telegramSecret = required('TELEGRAM_WEBHOOK_SECRET');
  const callbackAllowlist = process.env.CALLBACK_ALLOWED_HOSTS?.trim();
  const callbackHosts = callbackAllowlist ? callbackAllowlist.split(',').map(host => host.trim()) : [];
  if (!/^[1-9][0-9]*$/.test(allowedUser)) throw new RuntimeConfigurationError('ALLOWED_TELEGRAM_USER_ID', 'invalid');
  if (!/^[1-9][0-9]*$/.test(allowedChat)) throw new RuntimeConfigurationError('ALLOWED_TELEGRAM_CHAT_ID', 'invalid');
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(telegramSecret)) throw new RuntimeConfigurationError('TELEGRAM_WEBHOOK_SECRET', 'invalid');
  if (callbackHosts.some(host => !/^[a-z0-9.-]+$/.test(host) || !host.includes('.') || host.includes('..'))) {
    throw new RuntimeConfigurationError('CALLBACK_ALLOWED_HOSTS', 'invalid');
  }
  return {
    publicUrl, allowedUser, allowedChat, telegramSecret, callbackHosts,
    allowedSubject: required('ALLOWED_IDENTITY_UID'), identityProject: required('IDENTITY_PLATFORM_PROJECT_ID'),
    identityApiKey: required('IDENTITY_PLATFORM_API_KEY'),
    oauthClients: oauthClientsFromEnv(),
    origins: (process.env.MCP_ALLOWED_ORIGINS ?? 'https://chatgpt.com').split(','),
  };
}

export class FirestoreStore implements Store {
  constructor(private db: Firestore, private collection: string) {}
  async get<T>(key: string): Promise<T | undefined> {
    const snapshot = await this.db.collection(this.collection).doc(key).get();
    return snapshot.exists ? snapshot.data() as T : undefined;
  }
  async change<T, R>(key: string, fn: (value: T | undefined) => { value: T | undefined; result: R }): Promise<R> {
    const reference = this.db.collection(this.collection).doc(key);
    return this.db.runTransaction(async transaction => {
      const snapshot = await transaction.get(reference);
      const { value, result } = fn(snapshot.exists ? snapshot.data() as T : undefined);
      if (value !== undefined) {
        const data = JSON.parse(JSON.stringify(value));
        if (key.startsWith('oauth:')) data.deleteAfter = new Date(data.expiresAt);
        transaction.set(reference, data);
      }
      return result;
    });
  }
}

export function productionDependencies(config: Config): Dependencies {
  const project = required('GCP_PROJECT_ID');
  const region = required('TASKS_LOCATION');
  const queueId = required('TASKS_QUEUE');
  const taskCaller = required('TASK_CALLER_SERVICE_ACCOUNT');
  const kmsKey = required('SUBSCRIPTION_KMS_KEY');
  const botToken = required('TELEGRAM_BOT_TOKEN');
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) throw new RuntimeConfigurationError('TELEGRAM_BOT_TOKEN', 'invalid');
  const collection = process.env.STATE_COLLECTION ?? 'telegram_dot_bridge';
  if (!/^[a-zA-Z0-9_-]+$/.test(collection)) throw new RuntimeConfigurationError('STATE_COLLECTION', 'invalid');
  const db = new Firestore({ projectId: project, databaseId: process.env.FIRESTORE_DATABASE ?? '(default)' });
  const tasks = new CloudTasksClient();
  const kms = new KeyManagementServiceClient();
  const auth = new OAuth2Client();
  const queue = tasks.queuePath(project, region, queueId);
  const state = new FirestoreStore(db, collection);
  const sealer: Dependencies['sealer'] = {
    async seal(value, context) {
      const [response] = await kms.encrypt({ name: kmsKey, plaintext: Buffer.from(value), additionalAuthenticatedData: Buffer.from(context) });
      if (!response.ciphertext) throw new Error('Encryption failed');
      return Buffer.from(response.ciphertext as Uint8Array).toString('base64');
    },
    async open(value, context) {
      const [response] = await kms.decrypt({ name: kmsKey, ciphertext: Buffer.from(value, 'base64'), additionalAuthenticatedData: Buffer.from(context) });
      if (!response.plaintext) throw new Error('Decryption failed');
      return Buffer.from(response.plaintext as Uint8Array).toString();
    },
  };
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new RuntimeConfigurationError('FIREBASE_AUTH_EMULATOR_HOST', 'invalid');
  const firebase = getApps().find(app => app.name === 'bridge-identity') ?? initializeApp({ projectId: config.identityProject }, 'bridge-identity');
  const oauth = oauthServer(config, { store: state, sealer, now: Date.now, identity: googleIdentity(config, getAuth(firebase)) });
  return {
    store: state, sealer,
    authenticate: oauth.authenticate,
    checkSubscription: oauth.checkSubscription,
    mountOAuth: oauth.mount,
    async authenticateTask(token) {
      const ticket = await auth.verifyIdToken({ idToken: token, audience: config.publicUrl });
      const claims = ticket.getPayload();
      if (!claims || claims.email !== taskCaller || claims.email_verified !== true ||
          !['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) throw new Error('Invalid task identity');
    },
    postCallback: callbackTransport(config.callbackHosts),
    async enqueue(eventId) {
      try {
        await tasks.createTask({ parent: queue, task: {
          name: `${queue}/tasks/event-${hash(eventId)}`,
          dispatchDeadline: { seconds: 30 },
          httpRequest: {
            httpMethod: 'POST', url: `${config.publicUrl}/tasks/deliver`,
            headers: { 'Content-Type': 'application/json' },
            body: Buffer.from(JSON.stringify({ event_id: eventId })),
            oidcToken: { serviceAccountEmail: taskCaller, audience: config.publicUrl },
          },
        } });
      } catch (error) {
        if ((error as { code?: number }).code !== 6) throw error; // ALREADY_EXISTS is an ACK, not a second task.
      }
    },
    async sendTelegram(chatId, messageId, text) {
      if (chatId !== config.allowedChat) throw new Error('Chat not allowed');
      const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, reply_parameters: {
          message_id: messageId, allow_sending_without_reply: true,
        }, link_preview_options: { is_disabled: true } }),
      });
      if (!response.ok) throw new Error('Telegram delivery unconfirmed');
      const body = await response.json() as { ok?: boolean; result?: { message_id?: number } };
      if (body.ok !== true || !Number.isSafeInteger(body.result?.message_id)) throw new Error('Telegram delivery unconfirmed');
      return body.result!.message_id!;
    },
    now: Date.now,
  };
}
