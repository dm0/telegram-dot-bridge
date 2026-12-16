export interface Principal { sub: string; expiresAt: number; grantId?: string }
export interface Subscription {
  id: string; epoch: string; owner: string; chatId: string; url: string; secret: string;
  previousSecret?: string; rotateUntil?: number; expiresAt: number;
  verifiedUntil: number; active: boolean;
  grantId?: string; routeKey?: string;
}
export interface Reply {
  state: 'sending' | 'sent' | 'unknown'; hash: string; startedAt: number;
  messageId?: number; text?: string; finishedAt?: number;
}
export interface FamilyGroup {
  chatId: string; userIds: string[]; botUsername: string; botId: string;
}
export interface RouteContext {
  timeline: string; routeKey: string;
  threadId?: number;
  reference?: { message_id: number; user_id: string; text?: string; quote?: string };
}
export interface Message {
  eventId: string; updateId: number; messageId: number; chatId: string;
  userId: string; text: string; timestamp: string; createdAt: number;
  subscriptionId: string; epoch: string; owner: string;
  delivery: 'pending' | 'delivered' | 'stopped' | 'exhausted';
  attempts: number; leaseUntil?: number; leaseToken?: string; reply?: Reply;
  replies?: (Reply & { id: string })[];
  // Keep the Firestore field used for scoped history and its existing index.
  family?: RouteContext;
}
export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  // The callback may run multiple times. It must not perform external effects.
  // Returning undefined as value leaves the document unchanged.
  change<T, R>(key: string, fn: (value: T | undefined) => { value: T | undefined; result: R }): Promise<R>;
  familyHistory?(from: string, before: string, limit: number): Promise<Message[]>;
}
export interface CallbackResponse { status: number; body: string }
export interface Dependencies {
  store: Store;
  authenticate(token: string): Promise<Principal>;
  checkSubscription(subscription: Subscription): Promise<boolean>;
  // The event consumer must distinguish running, paused and deleted tasks.
  // Subscription expiry and webhook challenge success are not sufficient.
  confirmBackgroundSubscription?(subscription: Subscription): Promise<boolean>;
  mountOAuth?(app: import('express').Express): void;
  authenticateTask(token: string): Promise<void>;
  postCallback(url: string, body: string, headers: Record<string, string>, signal?: AbortSignal): Promise<CallbackResponse>;
  enqueue(eventId: string): Promise<'queued' | 'queue_already_exists'>;
  sendTelegram(chatId: string, messageId: number, text: string, threadId?: number): Promise<number>;
  sendSubscribedTelegram?(chatId: string, text: string, threadId?: number): Promise<number>;
  answerGuestProbe?(queryId: string): Promise<void>;
  sendGroupProbe?(chatId: string, messageId: number, threadId?: number): Promise<void>;
  isPrivateFamilyChat?(chatId: string, threadId: number | null): Promise<boolean>;
  privateTopicsEnabled(): Promise<boolean>;
  verifyGroup?(chatId: string): Promise<Pick<FamilyGroup, 'botId' | 'botUsername'> | undefined>;
  getGroupTitle?(chatId: string): Promise<string | undefined>;
  answerAdminCallback?(queryId: string): Promise<void>;
  sendAdmin?(messageId: number, text: string, threadId?: number, markup?: Record<string, unknown>): Promise<void>;
  now(): number;
}
export interface Config {
  publicUrl: string; adminUserId: string; allowedSubject: string;
  telegramSecret: string; identityProject: string; identityApiKey: string;
  oauthClients: OAuthClient[];
  callbackHosts: string[]; origins: string[];
  telegramBotId: string;
  guestDiagnostics?: { mode: 'guest' | 'compare'; botUsername: string };
}
export interface OAuthClient { id: string; name: string; redirectUris: string[] }
export class Fault extends Error {
  constructor(public code: number, message: string, public reason?: string) { super(message); }
}
