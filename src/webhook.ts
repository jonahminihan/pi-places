import { request as http } from 'node:http';
import { request as https } from 'node:https';
import type { PlacesEvent } from './events.ts';
import type { WebhookAction } from './rules.ts';

export function destination(value: unknown) {
  if (typeof value !== 'string' || !/^https?:\/\/[^\s?#\\]+$/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.username || url.password || !url.hostname || value.includes('@')) return;
    if (url.protocol !== 'https:' && !['127.0.0.1', '[::1]'].includes(url.hostname)) return;
    // Trust only unambiguous destinations; disallow normalization of hosts or paths.
    if (url.href !== value && url.href !== value + '/') return;
    return url;
  } catch { return; }
}

export function postWebhook(action: WebhookAction, event: PlacesEvent, key: string, stop: AbortSignal) {
  return new Promise<{ outcome: string; retryable: boolean }>(resolve => {
    const finish = (outcome: string, retryable = false) => resolve({ outcome, retryable });
    if (stop.aborted) return finish('canceled');
    const url = destination(action.url);
    if (!url) return finish('Invalid webhook destination');
    const body = Buffer.from(JSON.stringify(event));
    const headers: Record<string, string> = {
      'Content-Type': 'application/json', 'Content-Length': String(body.length), 'Idempotency-Key': key,
    };
    if (action.bearerEnv) {
      const token = process.env[action.bearerEnv];
      if (!token || !/^[!-~]+$/.test(token)) return finish('Missing or invalid webhook credential');
      headers.Authorization = `Bearer ${token}`;
    }
    const timeout = AbortSignal.timeout(action.timeoutMs ?? 10000);
    const signal = AbortSignal.any([stop, timeout]);
    try {
      // Direct, single request: never forward the body or credentials on a redirect.
      const send = url.protocol === 'https:' ? https : http;
      const req = send(url, { method: 'POST', headers, signal, agent: false, rejectUnauthorized: true }, res => {
        const code = res.statusCode ?? 0;
        if (code >= 200 && code < 300) finish('completed');
        else finish(`Webhook HTTP ${code}`, code === 408 || code === 429 || code >= 500);
        res.destroy(); // No response data or server-provided text in logs.
      });
      req.on('error', () => {
        if (stop.aborted) finish('canceled');
        else finish(timeout.aborted ? 'Webhook timed out' : 'Webhook transport failed', true);
      });
      req.end(body);
    } catch { finish('Webhook request failed'); }
  });
}
