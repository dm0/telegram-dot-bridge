import { Firestore } from '@google-cloud/firestore';
import { CloudTasksClient } from '@google-cloud/tasks';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import { OAuth2Client } from 'google-auth-library';
import { callbackTransport, hash, oauthVerifier } from './security.js';
import type { Config, Dependencies, Store } from './model.js';

export const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing setting ${name}`);
  return value;
};
function httpsUrl(name: string) {
  const value = required(name);
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Invalid HTTPS configuration');
  return value;
}
export function readConfig(): Config {
  const publicUrl = httpsUrl('PUBLIC_URL').replace(/\/$/, '');
  const allowedUser = required('ALLOWED_TELEGRAM_USER_ID');
  const allowedChat = required('ALLOWED_TELEGRAM_CHAT_ID');
  const telegramSecret = required('TELEGRAM_WEBHOOK_SECRET');
  const callbackHosts = required('CALLBACK_ALLOWED_HOSTS').split(',').map(x => x.trim());
  if (![allowedUser, allowedChat].every(id => /^[1-9][0-9]*$/.test(id)) ||
      !/^[A-Za-z0-9_-]{32,256}$/.test(telegramSecret) ||
      !callbackHosts.length || callbackHosts.some(host => !/^[a-z0-9.-]+$/.test(host) || !host.includes('.') || host.includes('..'))) throw new Error('Invalid allowlist or webhook secret');
  return {
    publicUrl, allowedUser, allowedChat, telegramSecret, callbackHosts,
    allowedSubject: required('ALLOWED_OAUTH_SUB'), oauthIssuer: httpsUrl('OAUTH_ISSUER'),
    oauthJwks: httpsUrl('OAUTH_JWKS_URI'),
    origins: (process.env.MCP_ALLOWED_ORIGINS ?? 'https://chatgpt.com').split(','),
  };
}

export class FirestoreStore implements Store {
  constructor(private db: Firestore, private collection: string) {}
  async get<T>(key: string): Promise<T | undefined> {
    const snapshot = await this.db.collection(this.collection).doc(key).get();
    return snapshot.exists ? snapshot.data() as T : undefined;
  }
  async change<T, R>(key: string, fn: (value: T | undefined) => { value: T; result: R }): Promise<R> {
    const reference = this.db.collection(this.collection).doc(key);
    return this.db.runTransaction(async transaction => {
      const snapshot = await transaction.get(reference);
      const { value, result } = fn(snapshot.exists ? snapshot.data() as T : undefined);
      transaction.set(reference, JSON.parse(JSON.stringify(value)));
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
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) throw new Error('Invalid Telegram token configuration');
  const collection = process.env.STATE_COLLECTION ?? 'telegram_dot_bridge';
  if (!/^[a-zA-Z0-9_-]+$/.test(collection)) throw new Error('Invalid collection');
  const db = new Firestore({ projectId: project, databaseId: process.env.FIRESTORE_DATABASE ?? '(default)' });
  const tasks = new CloudTasksClient();
  const kms = new KeyManagementServiceClient();
  const auth = new OAuth2Client();
  const queue = tasks.queuePath(project, region, queueId);
  return {
    store: new FirestoreStore(db, collection),
    sealer: {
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
    },
    authenticate: oauthVerifier(config),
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
