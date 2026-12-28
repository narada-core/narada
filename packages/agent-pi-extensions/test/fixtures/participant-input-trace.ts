import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Local production probe only. Never record arbitrary terminal or prompt data.
export default function trace(pi: ExtensionAPI) {
  const target = 'fourth-native-input';
  const path = process.env.PARTICIPANT_PROBE_TRACE!;
  const record = (event: string) => appendFileSync(path, `${JSON.stringify({ pid: process.pid, event, at: Date.now() })}\n`);
  pi.on('session_start', (_, ctx) => {
    ctx.ui.onTerminalInput(data => {
      if (ctx.ui.getEditorText() !== target) return;
      record(data === '\r' ? 'editor:CR' : data === '\x1b[13u' ? 'editor:CSI-Enter' : 'editor:other');
    });
  });
  pi.on('input', e => { if (e.text === target) record('input'); });
  pi.on('before_agent_start', e => { if (e.prompt === target) record('before_agent_start'); });
}
