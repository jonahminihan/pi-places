// Local demo. Run through Places with an absolute path to this file.
import { appendFileSync } from 'node:fs';
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const event = JSON.parse(input);
appendFileSync('demo-events.jsonl', JSON.stringify({
  key: process.env.PLACES_IDEMPOTENCY_KEY, task: event.task.key, type: event.type,
}) + '\n');
