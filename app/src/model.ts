export interface Principal { sub: string; expiresAt: number }
export interface Subscription {
  id: string; epoch: string; owner: string; chatId: string; url: string; secret: string;
  previousSecret?: string; rotateUntil?: number; expiresAt: number;
  verifiedUntil: number; active: boolean;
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
  change<T, R>(key: string, fn: (value: T | undefined) => { value: T; result: R }): Promise<R>;
}
export interface Sealer {
  seal(value: string, context: string): Promise<string>;
  open(value: string, context: string): Promise<string>;
}
export interface CallbackResponse { status: number; body: string }
export interface Dependencies {
  store: Store; sealer: Sealer;
  authenticate(token: string): Promise<Principal>;
  authenticateTask(token: string): Promise<void>;
  postCallback(url: string, body: string, headers: Record<string, string>): Promise<CallbackResponse>;
  enqueue(eventId: string): Promise<void>;
  sendTelegram(chatId: string, messageId: number, text: string): Promise<number>;
  now(): number;
}
export interface Config {
  publicUrl: string; allowedUser: string; allowedChat: string; allowedSubject: string;
  telegramSecret: string; oauthIssuer: string; oauthJwks: string;
  callbackHosts: string[]; origins: string[];
}
export class Fault extends Error {
  constructor(public code: number, message: string, public reason?: string) { super(message); }
}
