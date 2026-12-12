import { resolve } from 'node:path';
import test from 'node:test';
import { startPi } from './rex.mjs';

test('Pi discovers all active Places tools and five skills from the local package', async t => {
  const pi = startPi(t, { extension: resolve('.'), probe: resolve('tests/e2e/probe.ts') });
  await pi.waitFor('Places loaded', s => s.includes('◆ No project'));
  pi.resize(140, 40);
  pi.send('/probe-places');
  pi.key('enter');
  await pi.waitFor('Places registrations', s => s.includes('Tools: 11') && s.includes('Skills: 5') &&
    s.includes('places_task_move') && s.includes('places_claim') && s.includes('places-work') && s.includes('places-review'));
});
