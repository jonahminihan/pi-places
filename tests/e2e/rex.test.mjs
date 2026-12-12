import assert from 'node:assert/strict';
import test from 'node:test';
import { startPi } from './rex.mjs';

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
