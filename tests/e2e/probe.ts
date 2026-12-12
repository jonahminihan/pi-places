import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Loaded only by the isolated discovery test. Inspect without submitting a prompt.
export default function probe(pi: ExtensionAPI) {
  pi.registerCommand('probe-places', {
    description: 'Inspect Places registrations in this test session',
    async handler(_args, ctx) {
      const tools = pi.getActiveTools().filter(name => name.startsWith('places_')).sort();
      const skills = pi.getCommands().filter(c => c.source === 'skill' && c.name.includes('places')).map(c => c.name).sort();
      ctx.ui.notify(`Tools: ${tools.length}\n${tools.join(' ')}\nSkills: ${skills.length}\n${skills.join(' ')}`, 'info');
    },
  });
}
