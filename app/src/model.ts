export interface Principal { sub: string; expiresAt: number; grantId?: string }
export interface Subscription {
  id: string; epoch: string; owner: string; chatId: string; url: string; secret: string;
  previousSecret?: string; rotateUntil?: number; expiresAt: number;
  verifiedUntil: number; active: boolean;
  grantId?: string;
}
export interface Reply {
  state: 'sending' | 'sent' | 'unknown'; hash: string; startedAt: number;
  messageId?: number;
}
export interface Message {
  eventId: string; updateId: number; messageId: number; chatId: string;
  userId: string; text: string; timestamp: string; createdAt: number;
  subscriptionId: string; epoch: string; owner: string;
  delivery: 'pending' | 'delivered' | 'stopped' | 'exhausted';
  attempts: number; leaseUntil?: number; leaseToken?: string; reply?: Reply;
}
export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  // The callback may run multiple times. It must not perform external effects.
  // Returning undefined as value leaves the document unchanged.
  change<T, R>(key: string, fn: (value: T | undefined) => { value: T | undefined; result: R }): Promise<R>;
}
export interface Sealer {
  seal(value: string, context: string): Promise<string>;
  open(value: string, context: string): Promise<string>;
}
export interface CallbackResponse { status: number; body: string }
export interface Dependencies {
  store: Store; sealer: Sealer;
  authenticate(token: string): Promise<Principal>;
  checkSubscription(subscription: Subscription): Promise<boolean>;
  mountOAuth?(app: import('express').Express): void;
  authenticateTask(token: string): Promise<void>;
  postCallback(url: string, body: string, headers: Record<string, string>): Promise<CallbackResponse>;
  enqueue(eventId: string): Promise<void>;
  sendTelegram(chatId: string, messageId: number, text: string): Promise<number>;
  now(): number;
}
export interface Config {
  publicUrl: string; allowedUser: string; allowedChat: string; allowedSubject: string;
  telegramSecret: string; identityProject: string; identityApiKey: string;
  oauthClients: OAuthClient[];
  callbackHosts: string[]; origins: string[];
}
export interface OAuthClient { id: string; name: string; redirectUris: string[] }
export class Fault extends Error {
  constructor(public code: number, message: string, public reason?: string) { super(message); }
}
