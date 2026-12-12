import { claimNext } from '../src/claims.ts';
import { openStore } from '../src/database.ts';
import { updateTask, VersionConflict } from '../src/tickets.ts';

const [, , home, key, rawId] = process.argv;
if (!home || !process.send) throw new Error('Expected a forked test worker with isolated data');
const store = await openStore(home);
const origin = { actor: String(process.pid), source: 'test' };
process.once('message', () => {
  try {
    const lease = claimNext(store, key, origin);
    let edited = false;
    try {
      updateTask(store, Number(rawId), 1, { name: origin.actor }, origin);
      edited = true;
    } catch (error) {
      if (!(error instanceof VersionConflict)) throw error;
    }
    process.send!({ claimed: !!lease, edited });
  } finally { store.db.close(); }
});
process.send('ready');
