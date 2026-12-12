import assert from 'node:assert/strict';
import test from 'node:test';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startPi } from './rex.mjs';

test('Places package creates a project and ticket in an isolated database', async t => {
  const pi = startPi(t, { extension: resolve('.') });
  await pi.waitFor('Places footer', frame => frame.includes('◆ Places'));
  for (const [command, expected] of [
    ['/places', 'No projects yet'],
    ['/places project new RX Rex demo', 'Created RX: Rex demo'],
    ['/places task new RX Test ticket', 'Created RX-1: Test ticket'],
    ['/places tasks RX', 'RX-1 [backlog] Test ticket'],
  ]) {
    pi.send(command);
    await pi.waitFor(command, frame => frame.includes(command));
    pi.key('enter');
    await pi.waitFor(expected, frame => frame.includes(expected));
  }
  const db = new DatabaseSync(join(pi.home, 'places.db'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT name FROM tasks').get().name, 'Test ticket');
    assert.deepEqual(db.prepare('SELECT type FROM events ORDER BY id').all().map(e => e.type),
      ['places:project.created', 'places:task.created']);
  } finally {
    db.close();
  }
});

test('Pi in Rex: command input, navigation, live resize and dismissal', async t => {
  const pi = startPi(t);
  const editor = frame => frame.includes('places-rex-') && frame.includes('─'.repeat(60));
  await pi.waitFor('Pi editor', editor);
  pi.resize(120, 40);
  await pi.waitFor('wide editor', frame => frame.includes('─'.repeat(120)));
  pi.send('/settings');
  await pi.waitFor('typed command', frame => frame.includes('/settings'));
  pi.key('enter');
  await pi.waitFor('settings', frame => /→ Auto-compact/.test(frame));
  pi.key('down');
  const selected = frame => /→ Show images/.test(frame);
  await pi.waitFor('selection change', selected);
  pi.resize(80, 24);
  await pi.waitFor('reflow without losing selection', frame =>
    selected(frame) && /^─{80}$/m.test(frame) && !frame.includes('─'.repeat(81)));
  const { columns, rows } = pi.size();
  assert.deepEqual([columns, rows], [80, 24]);
  pi.key('escape');
  await pi.waitFor('return to editor', frame => editor(frame) && !frame.includes('Show images'));
});
