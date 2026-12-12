import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function rex(...args) {
  return execFileSync('rex', ['--autostart=false', ...args], {
    encoding: 'utf8', timeout: 15000, windowsHide: true,
  });
}

// Start the installed Pi CLI directly, never an interactive shell or a user's pane.
export function startPi(t, { extension, theme, probe, sharedHome, sessionFile, workspace } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'places-rex-'));
  const home = sharedHome ?? join(root, 'places');
  let session;
  function stop() {
    if (!session) return;
    rex('kill', session);
    session = undefined;
  }
  t.after(() => {
    stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 8 });
  });
  const launcher = process.env.PLACES_PI_LAUNCHER ?? join(homedir(), '.pi', 'agent', 'bin', 'pi-launcher.js');
  const created = JSON.parse(rex('new', '--json', '--shell=none', '--cwd', workspace ?? root,
    '--env', `PLACES_HOME=${home}`, '--', process.execPath, launcher,
    '--agent-dir', join(root, 'pi'), '--offline', ...(sessionFile ? ['--session', sessionFile] : ['--no-session']), probe ? '--no-builtin-tools' : '--no-tools', '--no-mcp',
    '--no-extensions', '--no-skills', '--no-themes', '--no-context-files', '--no-prompt-templates',
    ...(theme ? ['--use-theme', theme] : []), ...(extension ? ['-e', extension] : []), ...(probe ? ['-e', probe] : [])));
  session = created.session_id;
  const block = created.initial_windows[0].block_ids[0];
  if (!session || !block) throw new Error('Missing Rex test session or block ID');
  const target = ['-s', session, '-b', block];
  const call = (method, args = {}) => JSON.parse(rex('block', 'call', ...target, method, JSON.stringify(args)));
  const screen = () => call('format', { area: { from: { tag: 'active', x: 0, y: 0 } }, trim: true }).content;
  return {
    home,
    stop,
    screen,
    send: text => rex('send', ...target, '--', text),
    key: (...keys) => rex('send-key', ...target, ...keys),
    resize: (columns, rows) => call('resize', { columns, rows }),
    size: () => call('size'),
    async waitFor(description, matches, timeout = 12000) {
      const deadline = Date.now() + timeout;
      let frame;
      do {
        frame = screen();
        if (matches(frame)) return frame;
        await delay(100);
      } while (Date.now() < deadline);
      throw new Error(`Timed out waiting for ${description}. Last live screen:\n${frame}`);
    },
  };
}
