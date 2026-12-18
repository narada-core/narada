// Exercise the production session driver without connecting to Main or publishing replies.
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { participantSessions } from '../extensions/participant-sessions.ts';

export async function sessions(runtime, model, run) {
  const driver = participantSessions(tmpdir(), async () => runtime);
  async function send({ actor = 'A', tools = [], allowed = () => true, ...input }, signal = new AbortController().signal, observe = () => {}) {
    const reply = await driver.run({ actor, model, tools,
      systemPrompt: 'You are Luna [A]. Answer the question in each JSON message. Return only the answer. Your reply is not published.',
      content: JSON.stringify(input), options: { signal }, check: () => signal.throwIfAborted(),
      channel: 'question' in input ? 'private' : 'public',
      allowed, meter: { options: {}, record: (_, message) => observe(message) },
    });
    if (reply.stopReason !== 'stop') throw Error(`Incomplete response: ${reply.stopReason}`);
    return reply.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
  }
  try { return await run(send, driver); } finally { driver.close(); }
}

export async function probe(runtime, model, withEvidence = false) {
  // Advertise a stable read schema without granting the live probe filesystem access.
  const tools = withEvidence ? [{ name: 'read', label: 'Read', description: 'Read a synthetic test file only.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async execute() { throw Error('No files in the synthetic probe'); },
  }] : [];
  const code = randomUUID().slice(0, 8);
  const questions = [
    `Remember this test code: ${code}. Reply OK.`,
    `This is synthetic measurement data: ${Array.from({ length: 650 }, (_, i) => `item-${i}`).join(' ')}. Reply OK.`,
    'What was the test code in the first message? Return the code only.',
    'Repeat the test code only.',
  ];
  return sessions(runtime, model, async send => {
    const results = [];
    for (const [i, text] of questions.entries()) {
      const start = performance.now();
      let usage;
      const messages = [{ author: 'O', text }];
      const extra = withEvidence && i === 1 ? { toolResults: { 1: 'synthetic output' } } : {};
      if (extra.toolResults) messages.push({ author: 'T', text: 'synthetic preview' });
      const answer = await send({ messages, tools, ...extra }, AbortSignal.timeout(45000),
        message => { usage = message.usage; });
      const { input, cacheRead, output } = usage;
      results.push({ turn: i + 1, ms: Math.round(performance.now() - start), input, cacheRead, output,
        recall: i < 2 ? null : answer === code });
    }
    return results;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--live') throw Error('Use --live for four billable synthetic requests.');
  const runtime = await ModelRuntime.create();
  const model = runtime.getModel('openai-codex', 'gpt-6-luna');
  if (!model) throw Error('Luna not available');
  try { console.table(await probe(runtime, model, true)); }
  finally { await runtime.settleCredentialWrites(); }
}
