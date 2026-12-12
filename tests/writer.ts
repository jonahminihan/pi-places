import { openStore } from '../src/database.ts';
import { createProject, createTask } from '../src/core.ts';

const home = process.argv[2];
if (!home || !process.send) throw new Error('Expected forked writer with explicit test home');
const origin = { source: 'test', actor: String(process.pid) };
process.once('message', async () => {
  const store = await openStore(home);
  try {
    try {
      createProject(store, { key: 'PL', name: 'Places' }, origin);
    } catch (error) {
      if (!(error instanceof Error && /UNIQUE constraint failed: projects\.(name|key)/.test(error.message))) throw error;
    }
    for (let i = 0; i < 25; i++) createTask(store, 'PL', { name: `${process.pid}-${i}` }, origin);
  } finally {
    store.db.close();
  }
});
process.send('ready');
