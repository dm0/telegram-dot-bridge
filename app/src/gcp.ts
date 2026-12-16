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
  constructor(readonly setting: string, readonly reason: 'missing' | 'invalid' | 'metadata_unavailable') {
    super(`Runtime setting ${setting} is ${reason}`);
  }
}

function configured(name: string) {
  const value = process.env[name];
  return value?.trim() ? value : undefined;
}

function required(name: string) {
  const value = configured(name);
  if (value === undefined) throw new RuntimeConfigurationError(name, 'missing');
  return value;
}

async function cloudRunMetadata(setting: string, path: string, format: RegExp): Promise<string> {
  if (!process.env.K_SERVICE) throw new RuntimeConfigurationError(setting, 'missing');
  try {
    const response = await fetch(`http://metadata.google.internal/computeMetadata/v1/${path}`, {
      headers: { 'Metadata-Flavor': 'Google' }, redirect: 'error', signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok || response.headers.get('Metadata-Flavor') !== 'Google') throw new Error();
    const value = (await response.text()).trim();
    if (format.test(value)) return value;
  } catch {
    // Keep metadata and network details out of diagnostics.
  }
  throw new RuntimeConfigurationError(setting, 'metadata_unavailable');
}

function publicOrigin(origin: string) {
  const value = origin.replace(/\/$/, '');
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
interface RuntimeConfig extends Config {
  project: string;
  region: string;
  queueId: string;
  taskCaller: string;
  kmsKey: string;
  botToken: string;
  collection: string;
  database: string;
}

export async function readConfig(): Promise<RuntimeConfig> {
  let regionMetadata: Promise<string> | undefined;
  const cloudRunRegion = (setting: string) => regionMetadata ??= cloudRunMetadata(
    setting, 'instance/region', /^projects\/\d+\/regions\/[a-z]+(?:-[a-z]+)+\d+$/,
  ).then(value => value.slice(value.lastIndexOf('/') + 1));
  let origin = configured('PUBLIC_URL');
  if (origin === undefined) {
    const service = process.env.K_SERVICE;
    if (!service) throw new RuntimeConfigurationError('PUBLIC_URL', 'missing');
    const [projectNumber, region] = await Promise.all([
      cloudRunMetadata('PUBLIC_URL', 'project/numeric-project-id', /^[1-9]\d*$/),
      cloudRunRegion('PUBLIC_URL'),
    ]);
    const hostname = `${service}-${projectNumber}`;
    if (hostname.length > 63) throw new RuntimeConfigurationError('PUBLIC_URL', 'missing');
    origin = `https://${hostname}.${region}.run.app`;
  }
  const publicUrl = publicOrigin(origin);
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
  const allowedSubject = required('ALLOWED_IDENTITY_UID');
  const identityApiKey = required('IDENTITY_PLATFORM_API_KEY');
  const botToken = required('TELEGRAM_BOT_TOKEN');
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) throw new RuntimeConfigurationError('TELEGRAM_BOT_TOKEN', 'invalid');
  const collection = process.env.STATE_COLLECTION ?? 'telegram_dot_bridge';
  if (!/^[a-zA-Z0-9_-]+$/.test(collection)) throw new RuntimeConfigurationError('STATE_COLLECTION', 'invalid');
  const [project, region] = await Promise.all([
    configured('GCP_PROJECT_ID') ?? cloudRunMetadata('GCP_PROJECT_ID', 'project/project-id', /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
    configured('TASKS_LOCATION') ?? cloudRunRegion('TASKS_LOCATION'),
  ]);
  return {
    publicUrl, allowedUser, allowedChat, telegramSecret, callbackHosts,
    allowedSubject, identityApiKey, botToken, collection, project, region,
    identityProject: configured('IDENTITY_PLATFORM_PROJECT_ID') ?? project,
    queueId: configured('TASKS_QUEUE') ?? 'bridge-delivery',
    taskCaller: configured('TASK_CALLER_SERVICE_ACCOUNT') ?? `bridge-task-caller@${project}.iam.gserviceaccount.com`,
    kmsKey: configured('SUBSCRIPTION_KMS_KEY') ?? `projects/${project}/locations/${region}/keyRings/bridge/cryptoKeys/subscriptions`,
    database: process.env.FIRESTORE_DATABASE ?? '(default)',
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

export function productionDependencies(config: RuntimeConfig): Dependencies {
  const { project, region, queueId, taskCaller, kmsKey, botToken, collection, database } = config;
  const db = new Firestore({ projectId: project, databaseId: database });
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
