import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function register(pi: ExtensionAPI, dir = getAgentDir()) {
  const file = join(dir, 'auto-response.json');
  function enabled() {
    try { return JSON.parse(readFileSync(file, 'utf8')).codexBlocked === true; }
    catch { return false; }
  }

  pi.registerCommand('auto-response', {
    description: 'Switch automatic responses on or off',
    async handler(_args, ctx) {
      const on = enabled();
      const row = `Codex request blocked    [${on ? 'On' : 'Off'}]`;
      if (await ctx.ui.select('Auto-response', [row]) !== row) return;
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify({ codexBlocked: !on }) + '\n', { mode: 0o600 });
      ctx.ui.notify(`Codex request blocked: ${on ? 'Off' : 'On'}`, 'info');
    },
  });

  // Pi can reach this boundary more than once before the same run settles.
  const retryLimit = 99;
  let retries = 0;
  pi.on('agent_settled', () => { retries = 0; });
  pi.on('session_start', () => { retries = 0; });
  pi.on('agent_before_settle', event => {
    if (retries >= retryLimit || event.outcome !== 'error' || event.continue || event.context.pendingMessages.length) return;
    const messages = event.context.contextMessages;
    const last = messages.at(-1);
    if (last?.role !== 'assistant' || last.provider !== 'openai-codex' || last.stopReason !== 'error' ||
        last.errorMessage !== 'Codex error: Request blocked.' || !enabled()) return;
    const prompt = [...messages].reverse().find(message => message.role === 'user');
    if (!prompt || prompt.role !== 'user') return;
    const suffix = `\n\nError: ${last.errorMessage}\nWTF`;
    const content = typeof prompt.content === 'string'
      ? prompt.content + suffix
      : prompt.content.map(part => ({ ...part }));
    if (typeof content !== 'string') {
      const end = content.at(-1);
      if (end?.type === 'text') end.text += suffix;
      else content.push({ type: 'text', text: suffix });
    }
    retries++;
    // Pi sends a custom message as literal user content. Keep this inside the run
    // so slash commands, participant routing and /repeat do not run a second time.
    return { entries: [{ type: 'custom_message', customType: 'auto-response', content, display: true }], continue: true };
  });
}
