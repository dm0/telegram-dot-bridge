import express from 'express';
import { parse as parseCookie } from 'cookie';
import { readFileSync } from 'node:fs';
import { equal } from '../security.js';
import type { Config, Principal, Store, Subscription } from '../model.js';
import { GoogleSignInError, type Identity } from './google.js';
import { clientResolver } from './clients.js';
import { digest, LOGIN_LIFETIME, OAuthStore, type Authorization, type Flow } from './store.js';

const COOKIE = '__Host-telegram-dot-oauth';
const cookieOptions = { secure: true, httpOnly: true, sameSite: 'lax' as const, path: '/' };
const escape = (text: string) => text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const cookie = (req: express.Request) => parseCookie(req.headers.cookie ?? '')[COOKIE];
const pkceVerifier = /^[A-Za-z0-9._~-]{43,128}$/;
const pkceChallenge = /^[A-Za-z0-9_-]{43}$/;
const consentStyles = readFileSync(new URL(import.meta.resolve('@picocss/pico/css/pico.min.css')), 'utf8') +
  '\nmain.container { max-width: 42rem; padding-block-start: clamp(1.25rem, 8vh, 4rem); }\n';

export function oauthServer(config: Config, dependencies: { store: Store; now(): number; identity: Identity; fetchClient?: typeof fetch }) {
  const { identity } = dependencies;
  const store = new OAuthStore(dependencies.store, dependencies.now);
  const clients = clientResolver(config.oauthClients, dependencies.fetchClient);
  const resource = `${config.publicUrl}/mcp`;
  const browserOrigin = new URL(config.publicUrl).origin;
  const currentBinding = (flow: Flow) => flow.uid === config.allowedSubject && flow.authorization.issuer === config.publicUrl &&
    flow.authorization.resource === resource && flow.authorization.scope === 'telegram:reply';
  async function activeFlow(flow: Flow | undefined) {
    return !!flow && currentBinding(flow) && await identity.active(flow.uid!, flow.authenticatedAt!);
  }
  const redirect = (res: express.Response, authorization: Authorization, result: Record<string, string>) => {
    const url = new URL(authorization.redirectUri);
    for (const [key, value] of Object.entries(result)) url.searchParams.set(key, value);
    if (authorization.state !== null) url.searchParams.set('state', authorization.state);
    url.searchParams.set('iss', config.publicUrl);
    res.redirect(303, url.href);
  };
  return {
    async authenticate(token: string): Promise<Principal> {
      const principal = await store.access(token, currentBinding);
      if (!principal) throw new Error('Invalid OAuth access token');
      return principal;
    },
    async checkSubscription(subscription: Subscription) {
      if (!subscription.grantId) return false;
      const grant = await store.read(subscription.grantId);
      return !!grant && grant.phase === 'grant' && !grant.revoked && currentBinding(grant);
    },
    mount(app: express.Express) {
      const router = express.Router();
      router.use((_req, res, next) => {
        res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
          'X-Content-Type-Options': 'nosniff' }); next();
      });
      router.use(['/token', '/oauth/consent'], (req, res, next) => {
        const raw = (req as typeof req & { rawBody?: Buffer }).rawBody;
        if ((raw && raw.length > 8192) || Number(req.headers['content-length'] ?? 0) > 8192) { res.sendStatus(413); return; }
        next();
      });
      router.get('/.well-known/oauth-authorization-server', (_req, res) => {
        res.set('Access-Control-Allow-Origin', '*').json({
          issuer: config.publicUrl, authorization_endpoint: `${config.publicUrl}/authorize`, token_endpoint: `${config.publicUrl}/token`,
          client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
          response_types_supported: ['code'], response_modes_supported: ['query'],
          grant_types_supported: ['authorization_code', 'refresh_token'], scopes_supported: ['telegram:reply'],
          code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
        });
      });
      router.get('/authorize', async (req, res) => {
        const query = req.query;
        const client = await clients(query.client_id);
        if (!client || typeof query.redirect_uri !== 'string' || !client.redirectUris.includes(query.redirect_uri)) { res.status(400).json({ error: 'invalid_request' }); return; }
        const authorization: Authorization = {
          clientId: client.id, redirectUri: query.redirect_uri, issuer: config.publicUrl, resource,
          state: typeof query.state === 'string' ? query.state : null, scope: 'telegram:reply',
          challenge: typeof query.code_challenge === 'string' ? query.code_challenge : '',
        };
        const reject = (error: string) => redirect(res, authorization, { error });
        if ((query.state !== undefined && typeof query.state !== 'string') || (authorization.state?.length ?? 0) > 2048) { authorization.state = null; reject('invalid_request'); return; }
        if (query.response_type !== 'code') { reject('unsupported_response_type'); return; }
        if (query.resource !== resource) { reject('invalid_target'); return; }
        if (query.scope !== undefined && query.scope !== 'telegram:reply') { reject('invalid_scope'); return; }
        if (query.code_challenge_method !== 'S256' || !pkceChallenge.test(authorization.challenge)) { reject('invalid_request'); return; }
        try {
          const google = await identity.start();
          const token = await store.create(authorization, google);
          res.cookie(COOKIE, token, { ...cookieOptions, maxAge: LOGIN_LIFETIME }).redirect(303, google.url);
        } catch { reject('server_error'); }
      });
      router.get('/oauth/google/callback', async (req, res) => {
        const flow = await store.takeLogin(cookie(req), req.query.state);
        if (!flow) { res.status(400).send('Sign-in expired. Start again from ChatGPT.'); return; }
        const reject = (reason: string, upstreamStatus?: number, upstreamCode?: string) => {
          console.warn(JSON.stringify({ code: 'BRIDGE_GOOGLE_CALLBACK_REJECTED', reason, upstreamStatus, upstreamCode }));
          res.clearCookie(COOKIE, cookieOptions);
          redirect(res, flow.flow.authorization, { error: 'access_denied' });
        };
        let failure = 'client_lookup_failed';
        try {
          const client = await clients(flow.flow.authorization.clientId);
          if (!client?.redirectUris.includes(flow.flow.authorization.redirectUri)) { reject('client_redirect_mismatch'); return; }
          if (req.query.error !== undefined) { reject('google_returned_error'); return; }
          if (typeof req.query.code !== 'string' || !req.query.code) { reject('google_code_missing'); return; }
          failure = 'identity_check_failed';
          const identityResult = await identity.complete(req.originalUrl.slice(req.originalUrl.indexOf('?')), flow.sessionId);
          if (identityResult.uid !== config.allowedSubject) { reject('identity_uid_mismatch'); return; }
          failure = 'consent_write_failed';
          await store.consent(flow.id, identityResult);
          res.redirect(303, `${config.publicUrl}/oauth/consent`);
        } catch (error) {
          if (error instanceof GoogleSignInError) reject(error.reason, error.upstreamStatus, error.upstreamCode);
          else reject(failure);
        }
      });
      router.get('/oauth/consent/consent.css', (_req, res) => res.type('css').send(consentStyles));
      router.get('/oauth/consent', async (req, res) => {
        const read = await store.browser(cookie(req), 'consent');
        if (!read || read.flow.uid !== config.allowedSubject) { res.sendStatus(400); return; }
        const client = await clients(read.flow.authorization.clientId);
        if (!client?.redirectUris.includes(read.flow.authorization.redirectUri)) { res.sendStatus(400); return; }
        const callbackOrigin = new URL(read.flow.authorization.redirectUri).origin;
        if (!/^https:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d+)?$/.test(callbackOrigin)) { res.sendStatus(400); return; }
        const csrf = digest(`consent:${cookie(req)}`);
        // A no-referrer document submits the form with a null Origin in browsers.
        // Chromium also checks form-action on the redirect after form submission.
        res.set('Referrer-Policy', 'same-origin');
        res.set('Content-Security-Policy', `default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${callbackOrigin}`);
        res.type('html').send(`<!doctype html>
<html lang="ru">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <link rel="stylesheet" href="/oauth/consent/consent.css">
    <title>Подключение Telegram к ${escape(client.name)}</title>
  </head>
  <body>
    <main class="container">
      <article aria-labelledby="consent-title">
        <h1 id="consent-title">Подключить Telegram к ${escape(client.name)}?</h1>
        <p>Плагин получит доступ к личному чату с твоим Telegram-ботом. После 30 дней без использования нужно будет войти снова.</p>
        <ul>
          <li>Читать сообщения, которые ты отправляешь боту.</li>
          <li>Отправлять один ответ на каждое сообщение, в том числе в фоне.</li>
          ${config.familyGroups?.length ? '<li>Обрабатывать адресованные боту сообщения в настроенных закрытых семейных группах и отвечать в исходной теме.</li>' : ''}
        </ul>
        <form method="post" action="/oauth/consent">
          <input type="hidden" name="csrf" value="${csrf}">
          <div class="grid">
            <button type="submit" name="decision" value="allow">Разрешить</button>
            <button type="submit" name="decision" value="deny" class="secondary outline">Отмена</button>
          </div>
        </form>
      </article>
    </main>
  </body>
</html>`);
      });
      const form = express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 12 });
      router.post('/oauth/consent', form, async (req, res) => {
        const token = cookie(req);
        if (req.get('origin') !== browserOrigin || !req.is('application/x-www-form-urlencoded') || !token ||
            typeof req.body?.csrf !== 'string' || !equal(req.body.csrf, digest(`consent:${token}`))) { res.sendStatus(403); return; }
        const read = await store.browser(token, 'consent');
        if (!read || !['allow', 'deny'].includes(req.body.decision)) { res.sendStatus(400); return; }
        const client = await clients(read.flow.authorization.clientId);
        if (!client?.redirectUris.includes(read.flow.authorization.redirectUri) || !await activeFlow(read.flow)) { res.sendStatus(403); return; }
        const outcome = await store.finish(token, req.body.decision === 'allow');
        if (!outcome) { res.sendStatus(400); return; }
        res.clearCookie(COOKIE, cookieOptions);
        redirect(res, outcome.authorization, outcome.code ? { code: outcome.code } : { error: 'access_denied' });
      });
      router.options('/token', (_req, res) => res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' }).sendStatus(204));
      router.post('/token', form, async (req, res) => {
        res.set('Access-Control-Allow-Origin', '*');
        if (!req.is('application/x-www-form-urlencoded') || !req.body || typeof req.body !== 'object') { res.status(400).json({ error: 'invalid_request' }); return; }
        const body = req.body;
        const client = await clients(body.client_id);
        if (!client || req.headers.authorization || body.client_secret !== undefined || body.client_assertion !== undefined || body.client_assertion_type !== undefined) { res.status(401).json({ error: 'invalid_client' }); return; }
        if (body.resource !== undefined && body.resource !== resource) { res.status(400).json({ error: 'invalid_target' }); return; }
        const binding = { clientId: client.id, issuer: config.publicUrl, resource };
        let tokens;
        if (body.grant_type === 'authorization_code') {
          if (body.resource !== resource || typeof body.code !== 'string' || typeof body.code_verifier !== 'string' || !pkceVerifier.test(body.code_verifier) ||
              typeof body.redirect_uri !== 'string' || !client.redirectUris.includes(body.redirect_uri)) { res.status(400).json({ error: 'invalid_request' }); return; }
          const flow = await store.codeFlow(body.code);
          if (flow?.phase === 'code' && await activeFlow(flow)) tokens = await store.exchange(body.code, body.code_verifier, { ...binding, redirectUri: body.redirect_uri });
        } else if (body.grant_type === 'refresh_token') {
          if (typeof body.refresh_token !== 'string' || (body.scope !== undefined && body.scope !== 'telegram:reply')) { res.status(400).json({ error: 'invalid_request' }); return; }
          const flow = await store.refreshFlow(body.refresh_token);
          if (flow?.phase === 'grant' && await activeFlow(flow)) tokens = await store.rotate(body.refresh_token, binding);
        } else { res.status(400).json({ error: 'unsupported_grant_type' }); return; }
        if (!tokens) { res.status(400).json({ error: 'invalid_grant' }); return; }
        res.json(tokens);
      });
      // Only OAuth routes are mounted; do not shadow MCP, Telegram or task routes.
      app.use(router);
    },
  };
}
