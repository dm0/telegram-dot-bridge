import { createHash, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import https from 'node:https';
import ipaddr from 'ipaddr.js';
import type { CallbackResponse } from './model.js';

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
export function callbackUrl(raw: string, hosts: string[]): URL {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
      (url.port && url.port !== '443') || !hosts.includes(url.hostname) ||
      ipaddr.isValid(url.hostname.replace(/^\[|\]$/g, ''))) throw new Error('Invalid callback destination');
  return url;
}
export function publicAddress(address: string): boolean {
  try { return ipaddr.process(address).range() === 'unicast'; } catch { return false; }
}
export function callbackTransport(hosts: string[]) {
  return async (raw: string, body: string, headers: Record<string, string>, signal?: AbortSignal): Promise<CallbackResponse> => {
    const url = callbackUrl(raw, hosts);
    if (Buffer.byteLength(body) > 256 * 1024) throw new Error('Event too large');
    return new Promise((resolve, reject) => {
      const request = https.request(url, {
        method: 'POST', headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        agent: false, ...{ autoSelectFamily: false }, signal: signal ?? AbortSignal.timeout(10_000),
        // Validate every resolution and pin the resulting address for this connection.
        // Keep the original URL hostname for Host, SNI and certificate verification.
        lookup(hostname, _options, done) {
          lookup(hostname, { all: true, verbatim: true }).then(addresses => {
            if (!addresses.length || addresses.some(a => !publicAddress(a.address))) {
              done(new Error('Non-public callback address'), '', 4); return;
            }
            const address = addresses[0]!;
            done(null, address.address, address.family);
          }).catch(error => done(error, '', 4));
        },
      }, response => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          data += chunk;
          if (Buffer.byteLength(data) > 32 * 1024) request.destroy(new Error('Callback response too large'));
        });
        response.on('error', reject);
        response.on('end', () => resolve({ status: response.statusCode ?? 500, body: data }));
      });
      request.on('error', reject);
      request.end(body);
    });
  };
}
