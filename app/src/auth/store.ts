import { createHmac, randomBytes } from 'node:crypto';
import { equal, hash } from '../security.js';
import type { Principal, Store } from '../model.js';

export const random = () => randomBytes(32).toString('base64url');
export const digest = (value: string) => Buffer.from(hash(value), 'hex').toString('base64url');
export const LOGIN_LIFETIME = 600_000;
const ACCESS_LIFETIME = 600_000;
const GRANT_IDLE_TIMEOUT = 30 * 86_400_000;
export interface Authorization {
  clientId: string; redirectUri: string; state: string | null; issuer: string;
  resource: string; scope: 'telegram:reply'; challenge: string;
}
export interface Flow {
  phase: 'login' | 'verifying' | 'consent' | 'code' | 'grant' | 'denied';
  authorization: Authorization; expiresAt: number; browserHash: string;
  googleState: string; googleSession: string; uid?: string; authenticatedAt?: number;
  codeHash?: string; seed?: string; generation?: number; revoked?: boolean;
  access?: { hash: string; expiresAt: number }[];
}
export interface Tokens { access_token: string; refresh_token: string; token_type: 'Bearer'; scope: string; expires_in: number }
const idPattern = '[A-Za-z0-9_-]{43}';
const browserPattern = new RegExp(`^(${idPattern})\.(${idPattern})$`);
const codePattern = new RegExp(`^code\.(${idPattern})\.(${idPattern})$`);
const accessPattern = new RegExp(`^at\.(${idPattern})\.(${idPattern})$`);
const refreshPattern = new RegExp(`^rt\.(${idPattern})\.([0-9]{1,10})\.(${idPattern})$`);
const key = (id: string) => `oauth:${hash(id)}`;

// Each flow and its entire grant/token family live in ONE Firestore document.
// A single transaction consumes a code or rotates refresh; no multi-document
// commit window can create a second grant.
export class OAuthStore {
  constructor(private store: Store, private now: () => number) {}
  private live(flow: Flow | undefined): flow is Flow { return !!flow && flow.expiresAt > this.now(); }
  async read(id: string) { const flow = await this.store.get<Flow>(key(id)); return this.live(flow) ? flow : undefined; }
  async browser(cookie: string | undefined, phase: Flow['phase']) {
    const match = cookie && browserPattern.exec(cookie);
    if (!match) return undefined;
    const flow = await this.read(match[1]!);
    if (!flow || flow.phase !== phase || !equal(flow.browserHash, hash(cookie!))) return undefined;
    return { id: match[1]!, flow };
  }
  async create(authorization: Authorization, google: { state: string; sessionId: string }) {
    const id = random(); const cookie = `${id}.${random()}`;
    await this.store.change<Flow, void>(key(id), previous => {
      if (previous) throw new Error('Unexpected flow collision');
      return { value: { phase: 'login', authorization, browserHash: hash(cookie), googleState: google.state, googleSession: google.sessionId, expiresAt: this.now() + LOGIN_LIFETIME }, result: undefined };
    });
    return cookie;
  }
  async takeLogin(cookie: string | undefined, state: unknown) {
    const read = await this.browser(cookie, 'login');
    if (!read || typeof state !== 'string') return undefined;
    const flow = await this.store.change<Flow, Flow | undefined>(key(read.id), current => {
      if (!this.live(current) || current.phase !== 'login' || !equal(current.browserHash, hash(cookie!)) || !equal(current.googleState, state)) return { value: current!, result: undefined };
      return { value: { ...current, phase: 'verifying' }, result: current };
    });
    if (!flow) return undefined;
    return { id: read.id, flow, sessionId: flow.googleSession };
  }
  async consent(id: string, identity: { uid: string; authenticatedAt: number }) {
    await this.store.change<Flow, void>(key(id), flow => {
      if (!this.live(flow) || flow.phase !== 'verifying') throw new Error('Login expired');
      return { value: { ...flow, phase: 'consent', ...identity, googleSession: '', googleState: '' }, result: undefined };
    });
  }
  async finish(cookie: string, allowed: boolean) {
    const read = await this.browser(cookie, 'consent');
    if (!read) return undefined;
    const code = `code.${read.id}.${random()}`;
    return this.store.change<Flow, { authorization: Authorization; code?: string } | undefined>(key(read.id), flow => {
      if (!this.live(flow) || flow.phase !== 'consent' || !equal(flow.browserHash, hash(cookie))) return { value: flow!, result: undefined };
      return { value: { ...flow, phase: allowed ? 'code' : 'denied', browserHash: '', codeHash: allowed ? hash(code) : '', expiresAt: this.now() + 120_000 }, result: { authorization: flow.authorization, ...(allowed ? { code } : {}) } };
    });
  }
  async codeFlow(code: string) { const match = codePattern.exec(code); return match ? this.read(match[1]!) : undefined; }
  private refresh(id: string, generation: number, seed: string) {
    return `rt.${id}.${generation}.${createHmac('sha256', seed).update(`${id}.${generation}`).digest('base64url')}`;
  }
  private tokens(id: string, flow: Flow, seed: string): { flow: Flow; tokens: Tokens } | undefined {
    const access = (flow.access ?? []).filter(entry => entry.expiresAt > this.now());
    // Bound a grant document even if the client rotates more often than needed.
    if (access.length >= 32) return undefined;
    const token = `at.${id}.${random()}`;
    const expiresAt = Math.min(this.now() + ACCESS_LIFETIME, flow.expiresAt);
    access.push({ hash: hash(token), expiresAt });
    return { flow: { ...flow, access }, tokens: { access_token: token, refresh_token: this.refresh(id, flow.generation!, seed), token_type: 'Bearer', scope: flow.authorization.scope, expires_in: Math.floor((expiresAt - this.now()) / 1000) } };
  }
  async exchange(code: string, verifier: string, binding: { clientId: string; redirectUri: string; issuer: string; resource: string }) {
    const match = codePattern.exec(code); if (!match) return undefined;
    const id = match[1]!;
    const seed = random();
    return this.store.change<Flow, Tokens | undefined>(key(id), flow => {
      if (!this.live(flow) || flow.phase !== 'code' || !flow.uid || flow.authenticatedAt === undefined || !equal(flow.codeHash ?? '', hash(code)) ||
          !equal(flow.authorization.challenge, digest(verifier)) ||
          Object.entries(binding).some(([field, value]) => flow.authorization[field as keyof Authorization] !== value)) return { value: flow!, result: undefined };
      const result = this.tokens(id, { ...flow, phase: 'grant', codeHash: '', seed, generation: 0, revoked: false, expiresAt: this.now() + GRANT_IDLE_TIMEOUT }, seed)!;
      return { value: result.flow, result: result.tokens };
    });
  }
  async refreshFlow(token: string) { const match = refreshPattern.exec(token); return match ? this.read(match[1]!) : undefined; }
  async rotate(token: string, binding: { clientId: string; issuer: string; resource: string }) {
    const match = refreshPattern.exec(token); if (!match) return undefined;
    const id = match[1]!; const generation = Number(match[2]);
    const previous = await this.read(id);
    if (!previous?.seed || previous.phase !== 'grant') return undefined;
    const seed = previous.seed;
    // Authenticate even old generations before treating a request as replay.
    if (!equal(this.refresh(id, generation, seed), token)) return undefined;
    return this.store.change<Flow, Tokens | undefined>(key(id), flow => {
      if (!this.live(flow) || flow.phase !== 'grant' || flow.revoked ||
          Object.entries(binding).some(([field, value]) => flow.authorization[field as keyof Authorization] !== value)) return { value: flow!, result: undefined };
      if (generation < flow.generation!) return { value: { ...flow, revoked: true }, result: undefined };
      if (generation !== flow.generation) return { value: flow, result: undefined };
      const expiresAt = Math.max(flow.expiresAt, this.now() + GRANT_IDLE_TIMEOUT);
      const result = this.tokens(id, { ...flow, generation: generation + 1, expiresAt }, seed);
      return { value: result?.flow ?? flow, result: result?.tokens };
    });
  }
  async access(token: string, matchesGrant: (flow: Flow) => boolean): Promise<Principal | undefined> {
    const match = accessPattern.exec(token); if (!match) return undefined;
    const id = match[1]!;
    const tokenHash = hash(token);
    return this.store.change<Flow, Principal | undefined>(key(id), flow => {
      const now = this.now();
      if (!flow || flow.expiresAt <= now || flow.phase !== 'grant' || flow.revoked || !flow.uid || !matchesGrant(flow)) {
        return { value: undefined, result: undefined };
      }
      const access = flow.access?.find(entry => entry.expiresAt > now && equal(entry.hash, tokenHash));
      if (!access) return { value: undefined, result: undefined };
      const expiresAt = Math.max(flow.expiresAt, now + GRANT_IDLE_TIMEOUT);
      return {
        value: expiresAt > flow.expiresAt ? { ...flow, expiresAt } : undefined,
        result: { sub: flow.uid, grantId: id, expiresAt: Math.min(access.expiresAt, expiresAt) },
      };
    });
  }
}
