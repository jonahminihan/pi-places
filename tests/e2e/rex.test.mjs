import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startPi } from './rex.mjs';

test('Places package creates a project and ticket in an isolated database', async t => {
  const pi = startPi(t, { extension: resolve('.') });
  await pi.waitFor('Places footer', frame => frame.includes('◆ No project'));
  for (const [command, expected] of [
    ['/places list', 'No projects yet'],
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

test('Places pages, directory-free creation, status editing and selection persist across reopening', async t => {
  const pi = startPi(t, { extension: resolve('.') });
  const see = text => pi.waitFor(text, frame => frame.includes(text));
  await see('◆ No project');
  pi.send('/places');
  await see('/places');
  pi.key('enter');
  const panel = await see('No projects yet');
  assert.match(panel, /^╭─+╮\n(?:│.*│\n)+╰─+╯$/m);
  assert.match(panel, /^.*%.*◆ No project  \S+.*$/m);
  assert.equal(panel.match(/◆ No project/g)?.length, 1);
  pi.key('n');
  await see('New project');
  pi.resize(140, 40);
  await see(`Directory (optional): ${dirname(pi.home)}`);
  pi.send('RX');
  pi.key('tab');
  pi.send('Rex demo');
  await see('Rex demo');
  pi.key('tab', 'ctrl+u', 'ctrl+s');
  await see('[Board]');
  pi.key('tab');
  await see('RX · Rex demo');
  await see('No directory');
  pi.key('tab');
  await see('project.created');
  pi.key('tab');
  await see('Project details & directory');
  pi.key('down', 'down', 'down', 'enter');
  await see('Edit status · backlog');
  pi.key('ctrl+u');
  pi.send('Ideas');
  pi.key('ctrl+s');
  await see('Settings saved');
  pi.key('tab');
  await see('[Board]');
  await see('Ideas');
  pi.resize(48, 20);
  await pi.waitFor('narrow layout', frame => /^╭─{46}╮$/m.test(frame) && /^╰─{46}╯$/m.test(frame) && frame.includes('Ideas'));
  pi.key('escape');
  await pi.waitFor('project footer', frame => /^.*%.*◆ Rex demo  \S+.*$/m.test(frame) && !frame.includes('[Board]'));
  pi.send('/places');
  pi.key('enter');
  await see('[Board]');
  assert.equal(JSON.parse(readFileSync(join(pi.home, 'projects', '1', 'config.json'), 'utf8')).statuses[0].label, 'Ideas');
  pi.key('escape');
});

test('Light theme: project editing, discard protection, search, scope switching and archive', async t => {
  const pi = startPi(t, { extension: resolve('.'), theme: 'light' });
  const see = text => pi.waitFor(text, frame => frame.includes(text));
  await see('◆ No project');
  pi.send('/places project new UI Sample');
  pi.key('enter');
  await see('Created UI: Sample');
  pi.send('/places projects');
  pi.key('enter');
  await see('UI · Sample');
  pi.key('enter');
  await see('[Board]');
  pi.key('tab', 'e');
  const edit = await see('Edit UI');
  assert.match(edit, /Directory \(optional\): +│/);
  pi.send(' ignored');
  pi.key('escape');
  await see('Discard changes?');
  pi.key('y');
  await see('UI · Sample');
  pi.key('e', 'ctrl+u');
  pi.send('Renamed');
  pi.key('ctrl+s');
  await see('UI · Renamed');
  await see('◆ Renamed');
  pi.key('f');
  pi.send('missing');
  pi.key('enter');
  await see('No matches');
  pi.key('escape');
  await see('UI · Renamed');
  pi.key('tab', 'tab', 'g');
  await see('Global defaults');
  pi.key('shift+tab', 'shift+tab', 'a');
  await see('Archive Renamed?');
  pi.key('y');
  await see('Project archived');
  await see('◆ No project');
  pi.key('escape');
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
