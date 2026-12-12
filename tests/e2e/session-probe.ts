import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Test-only session lifecycle controls. Never submit a prompt or summarize a branch.
export default function probe(pi: ExtensionAPI) {
  const generation = randomUUID().slice(0, 8);
  pi.on('session_start', (_event, ctx) => {
    const file = ctx.sessionManager.getSessionFile()!;
    ctx.ui.setStatus('session-test', `fixture:${basename(file, '.jsonl')}:${generation}`);
  });
  pi.registerCommand('fixture-switch', {
    description: 'Switch between the two local fixture files',
    async handler(args, ctx) {
      if (args !== 'first' && args !== 'alternate') throw new Error('Unknown fixture');
      await ctx.switchSession(join(dirname(ctx.sessionManager.getSessionFile()!), `${args}.jsonl`));
    },
  });
  pi.registerCommand('fixture-branch', {
    description: 'Navigate to a specific selection entry in this fixture',
    async handler(args, ctx) {
      const entries = ctx.sessionManager.getEntries().filter(e => e.type === 'custom' && e.customType === 'places:selection');
      const target = entries[Number(args)];
      if (!target) throw new Error('Selection entry not found');
      await ctx.navigateTree(target.id, { summarize: false });
    },
  });
}
