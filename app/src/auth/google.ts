// Identity Toolkit CODE_FLOW follows dm0/aqualyze server/auth/google.js.
import type { Config } from '../model.js';

export interface Identity {
  start(): Promise<{ url: string; sessionId: string; state: string }>;
  complete(query: string, sessionId: string): Promise<{ uid: string; authenticatedAt: number }>;
  active(uid: string, authenticatedAt: number): Promise<boolean>;
}
interface AdminAuth {
  verifyIdToken(token: string, checkRevoked: boolean): Promise<{
    uid: string; email_verified?: boolean; auth_time?: number;
    firebase?: { sign_in_provider?: string; tenant?: string };
  }>;
  getUser(uid: string): Promise<{ disabled: boolean; tokensValidAfterTime?: string }>;
}

const toolkitErrors = [
  'INVALID_IDP_RESPONSE', 'INVALID_SESSION_INFO', 'SESSION_EXPIRED',
  'USER_NOT_FOUND', 'USER_DISABLED', 'FEDERATED_USER_ID_ALREADY_LINKED',
  'EMAIL_EXISTS', 'OPERATION_NOT_ALLOWED', 'UNAUTHORIZED_DOMAIN',
];

export class GoogleSignInError extends Error {
  constructor(readonly reason: string, readonly upstreamStatus?: number, readonly upstreamCode?: string) {
    super(reason);
  }
}

export function googleIdentity(config: Config, admin: AdminAuth, fetchJson: typeof fetch = fetch): Identity {
  const callback = `${config.publicUrl}/oauth/google/callback`;
  async function toolkit(action: string, body: unknown) {
    const url = new URL(`https://identitytoolkit.googleapis.com/v1/accounts:${action}`);
    url.searchParams.set('key', config.identityApiKey);
    const response = await fetchJson(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => undefined) as { error?: { message?: unknown } } | undefined;
      const message = body?.error?.message;
      const code = typeof message === 'string' ? message.split(/[:\s]/, 1)[0] : undefined;
      throw new GoogleSignInError('identity_toolkit_rejected', response.status, toolkitErrors.find(known => known === code));
    }
    return response.json() as Promise<Record<string, unknown>>;
  }
  return {
    async start() {
      const { authUri, sessionId } = await toolkit('createAuthUri', {
        providerId: 'google.com', continueUri: callback, authFlowType: 'CODE_FLOW',
      });
      if (typeof authUri !== 'string' || typeof sessionId !== 'string' || !sessionId) throw new Error('Invalid Identity Platform response');
      const url = new URL(authUri);
      const state = url.searchParams.get('state');
      if (url.origin !== 'https://accounts.google.com' || url.username || url.password || !state) throw new Error('Invalid Google authorization destination');
      return { url: url.href, state, sessionId };
    },
    async complete(query, sessionId) {
      const { idToken } = await toolkit('signInWithIdp', { requestUri: callback + query, sessionId, returnSecureToken: true, autoCreate: false });
      if (typeof idToken !== 'string') throw new GoogleSignInError('identity_token_missing');
      const claims = await admin.verifyIdToken(idToken, true).catch((error: unknown) => {
        const code = (error as { code?: string } | null)?.code;
        throw new GoogleSignInError(code === 'auth/insufficient-permission' ? 'identity_permission_denied' : 'identity_token_verification_failed');
      });
      if (claims.firebase?.sign_in_provider !== 'google.com' || claims.firebase.tenant) throw new GoogleSignInError('identity_provider_or_tenant_mismatch');
      if (claims.email_verified !== true) throw new GoogleSignInError('identity_email_not_verified');
      if (claims.uid !== config.allowedSubject) throw new GoogleSignInError('identity_uid_mismatch');
      if (!Number.isSafeInteger(claims.auth_time)) throw new GoogleSignInError('identity_auth_time_missing');
      return { uid: claims.uid, authenticatedAt: claims.auth_time! * 1000 };
    },
    async active(uid, authenticatedAt) {
      if (uid !== config.allowedSubject) return false;
      const user = await admin.getUser(uid);
      return !user.disabled && (!user.tokensValidAfterTime || Date.parse(user.tokensValidAfterTime) <= authenticatedAt);
    },
  };
}
