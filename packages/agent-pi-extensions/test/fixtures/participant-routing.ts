// Phase 1 only. Load explicitly in the isolated terminal test, never at startup.
import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const members = {
  Main: ['operator', 'A', 'B'],
  'With B': ['operator', 'B'],
  Notes: ['operator'],
};
type Room = keyof typeof members;
type Message = { room: Room; text: string };

function fakeModel(id: string, trace: string) {
  return (input: Message[]) => {
    appendFileSync(trace, JSON.stringify({ id, input }) + '\n');
    return `${id} received ${input.length}`;
  };
}

export default function probe(pi: ExtensionAPI) {
  const trace = process.env.PARTICIPANT_PROBE_TRACE;
  if (!trace) return;
  const models = ['A', 'B'].map(id => ({ id, run: fakeModel(id, trace) }));
  const history: Message[] = [];
  pi.registerCommand('participants', {
    description: 'Test isolated participant routing',
    async handler(_args, ctx) {
      if (!ctx.hasUI) return;
      let status = 'Participant destinations';
      while (true) {
        const room = await ctx.ui.select(status, Object.keys(members)) as Room | undefined;
        if (!room) break;
        const text = await ctx.ui.input(`Participant destination: ${room}`);
        if (!text) continue;
        history.push({ room, text });
        const replies = models.filter(model => members[room].includes(model.id))
          .map(model => model.run(history.filter(message => message.room === room)));
        status = `${room}: ${replies.join(', ') || 'saved locally'}`;
      }
      ctx.ui.notify('Participant probe closed', 'info');
    },
  });
}
