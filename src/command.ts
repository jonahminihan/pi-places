import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { PlacesEvent } from './events.ts';
import type { CommandAction } from './rules.ts';

// Only the reviewed argv is executable. Event data travels separately as JSON.
export function runCommand(home: string, action: CommandAction, event: PlacesEvent, key: string, stop: AbortSignal) {
  return new Promise<string>(resolve => {
    if (stop.aborted) return resolve('canceled');
    const env: NodeJS.ProcessEnv = { PLACES_IDEMPOTENCY_KEY: key, PLACES_EVENT_ID: String(event.id) };
    for (const name of ['SystemRoot', 'TEMP', 'TMP', 'TMPDIR']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    try {
      const child = spawn(action.executable, action.args, {
        cwd: join(home, 'hooks'), env, shell: false, windowsHide: true, stdio: ['pipe','ignore','ignore'],
      });
      let reason = '';
      const kill = (message: string) => {
        reason ||= message;
        try { child.kill('SIGKILL'); } catch { /* lease recovery handles interrupted delivery */ }
      };
      const cancel = () => kill('canceled');
      const timer = setTimeout(() => kill('Command timed out'), action.timeoutMs ?? 10000);
      stop.addEventListener('abort', cancel, { once: true });
      child.once('error', () => { reason ||= 'Command could not start'; });
      child.once('close', code => {
        clearTimeout(timer);
        stop.removeEventListener('abort', cancel);
        resolve(reason || (code === 0 ? 'completed' : `Command failed (exit ${code ?? 'signal'})`));
      });
      child.stdin.on('error', () => { reason ||= 'Command input failed'; });
      child.stdin.end(JSON.stringify(event) + '\n');
    } catch { resolve('Command could not start'); }
  });
}
