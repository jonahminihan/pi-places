// Local demo only. Never expose this unauthenticated receiver on a public interface.
import { createServer } from 'node:http';

export function receiver(onEvent) {
  const seen = new Set(); // Demo only: production receivers need durable deduplication.
  return createServer(async (req, res) => {
    const key = req.headers['idempotency-key'];
    if (req.method !== 'POST' || req.url !== '/events' || !key) return res.writeHead(400).end();
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1_000_000) return res.writeHead(413).end();
      }
      const event = JSON.parse(body);
      if (!seen.has(key)) {
        onEvent({ key, id: event.id, type: event.type, ticket: event.task.key });
        seen.add(key);
      }
      res.writeHead(204).end();
    } catch { res.writeHead(400).end(); }
  });
}

if (import.meta.main) {
  receiver(summary => console.log(JSON.stringify(summary))).listen(8787, '127.0.0.1', () => {
    console.log('Listening on http://127.0.0.1:8787/events · Ctrl+C to stop');
  });
}
