import { createAgentSession, createExtensionRuntime, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { Choice, Completion } from './participant-files.js';
import type { Meter } from './participant-usage.js';

type Reply = Awaited<ReturnType<Completion>>;
export type Channel = 'public' | 'private' | 'retry';
type Request = {
  actor: string; model: Choice; systemPrompt: string; content: string; channel: Channel;
  options: NonNullable<Parameters<Completion>[2]>; meter: Meter; threshold?: number;
  tools: ToolDefinition[]; check(): void; allowed(name: string): boolean; accept?(reply: Reply): boolean;
};
type Memory = Exclude<Channel, 'retry'>;
export type Sessions = {
  run(request: Request): Promise<Reply>; reset(actor: string): void; close(): void;
  compact(actor: string, channel: Memory, meter: Meter, signal: AbortSignal, threshold: number): Promise<string>;
};

function configureThreshold(session: AgentSession, model: Choice, percent: number) {
  if (!model.contextWindow) return;
  const limit = Math.ceil(model.contextWindow * percent / 100);
  // Pi checks tokens > window - reserve. Keep a smaller recent tail for low thresholds.
  session.settingsManager.applyOverrides({ compaction: {
    reserveTokens: model.contextWindow - limit + 1,
    keepRecentTokens: Math.min(20000, Math.floor(limit / 2)),
  } });
}

function isolatedResources(prompt: string) {
  const runtime = createExtensionRuntime();
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime }),
    getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => prompt, getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
    extendResources() {}, async reload() {},
  };
}

type Binding = { execute?: (name: string, ...args: Parameters<ToolDefinition['execute']>) => ReturnType<ToolDefinition['execute']> };

// Register schemas once, but never retain the first turn's permissions, budget or signal.
function bindTools(tools: ToolDefinition[], binding: Binding): ToolDefinition[] {
  return tools.map(({ execute: _, ...definition }) => ({ ...definition,
    async execute(...args) {
      if (!binding.execute) throw Error('No active participant request');
      return binding.execute(definition.name, ...args);
    },
  }));
}

// Each participant has independent public and private histories. Retries retain neither.
export function participantSessions(cwd: string, createRuntime = () => ModelRuntime.create()): Sessions {
  let runtime: Promise<ModelRuntime> | undefined;
  type Entry = { restoring?: boolean; model: Choice; manager: SessionManager; key: string; session?: AgentSession; binding: Binding; evidence: string[] };
  const publicSessions = new Map<string, Entry>();
  const privateSessions = new Map<string, Entry>();
  const active = new Map<AgentSession, string>();
  const versions = new Map<string, number>();
  let closed = false;
  function reset(actor: string) {
    for (const sessions of [publicSessions, privateSessions]) {
      const old = sessions.get(actor);
      sessions.delete(actor);
      if (old?.session && !active.has(old.session)) old.session.dispose();
    }
    versions.set(actor, (versions.get(actor) ?? 0) + 1);
    for (const [session, owner] of active) if (actor === owner) void session.abort();
  }
  return {
    reset,
    close() {
      closed = true;
      for (const actor of new Set([...publicSessions.keys(), ...privateSessions.keys(), ...active.values()])) reset(actor);
    },
    async compact(actor, channel, meter, signal, threshold) {
      const history = channel === 'public' ? publicSessions : privateSessions;
      const entry = history.get(actor);
      if (!entry) return 'no history';
      // Native compact() aborts an active turn. Never interrupt a participant request.
      if (entry.restoring || (entry.session && active.has(entry.session))) return 'busy';
      let session = entry.session;
      const abort = () => session?.abortCompaction();
      try {
        // After a failed turn only the selected branch survives. Restore it without
        // tools for this operation; the next prompt supplies its own configuration.
        if (!session) {
          entry.restoring = true;
          session = (await createAgentSession({ cwd, model: entry.model, modelRuntime: await runtime!,
            sessionManager: entry.manager, resourceLoader: isolatedResources(''), noTools: 'builtin', tools: [],
            settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
          })).session;
        }
        if (signal.aborted || history.get(actor) !== entry) return 'cancelled';
        active.set(session, actor);
        configureThreshold(session, entry.model, threshold);
        signal.addEventListener('abort', abort, { once: true });
        const result = await session.compact();
        if (history.get(actor) !== entry) return 'cancelled';
        if (result.usage) meter.compaction?.(entry.model, result.usage);
        return 'compacted';
      } catch (error) {
        // Provider errors can contain private text. Return only fixed status labels.
        if (error instanceof Error && error.message === 'Already compacted') return 'already compacted';
        if (error instanceof Error && error.message.startsWith('Nothing to compact')) return 'too short';
        return 'compaction failed';
      } finally {
        signal.removeEventListener('abort', abort);
        entry.restoring = false;
        if (session) {
          active.delete(session);
          if (history.get(actor)?.session !== session) session.dispose();
        }
      }
    },
    async run({ actor, model, systemPrompt, content, channel, options, meter, tools, check, allowed, accept, threshold = 90 }) {
      const history = channel === 'public' ? publicSessions : channel === 'private' ? privateSessions : undefined;
      const version = versions.get(actor);
      const valid = () => {
        if (closed || versions.get(actor) !== version) throw Error('Participant session ended');
        check();
      };
      valid();
      const effort = 'reasoningEffort' in options ? options.reasoningEffort : undefined;
      const thinkingLevel = effort === 'low' || effort === 'medium' || effort === 'high' ? effort : undefined;
      const key = JSON.stringify([systemPrompt, tools.map(t => [t.name, t.description, t.parameters]), thinkingLevel]);
      const evidence: string[] = tools.map(t => t.name).filter(n => n === 'read' || n === 'shared_results');
      let entry = history?.get(actor);
      if (entry?.restoring || (entry?.session && active.has(entry.session))) throw Error('Participant is busy');
      if (entry && entry.key !== key) {
        entry.session?.dispose();
        entry.session = undefined;
        // Never carry data across removal of an evidence capability.
        if (entry.evidence.some(n => !evidence.includes(n))) {
          history?.delete(actor);
          entry = undefined;
        }
      }
      // Pi restores the branch itself when the prompt, tools or thinking level change.
      const manager = entry?.manager ?? SessionManager.inMemory(cwd);
      const binding: Binding = entry?.binding ?? {};
      let session = entry?.session;
      let last: Reply | undefined, failed = true, continuation = false, compacting = false;
      if (!session) {
        const modelRuntime = await (runtime ??= createRuntime());
        valid();
        const created = await createAgentSession({ cwd, model, modelRuntime,
          sessionManager: manager, resourceLoader: isolatedResources(systemPrompt),
          settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
          noTools: 'builtin', tools: tools.map(t => t.name),
          customTools: bindTools(tools, binding),
          thinkingLevel,
        });
        session = created.session;
        try {
          valid();
          const names = session.getActiveToolNames();
          if (names.length !== tools.length || names.some(n => !tools.some(t => t.name === n))) throw Error('Unexpected tool set');
        } catch (error) { session.dispose(); throw error; }
        history?.set(actor, { model, manager, key, session, binding, evidence });
      }
      configureThreshold(session, model, threshold);
      const checkpoint = manager.getLeafId();
      active.set(session, actor);
      binding.execute = (name, ...args) => {
        valid();
        const tool = tools.find(t => t.name === name);
        if (!tool || !last || singleCall(last) !== name || !allowed(name)) throw Error('Invalid tool request');
        return tool.execute(...args);
      };
      const abort = () => void session.abort();
      const stream = session.agent.streamFunction;
      const unsubscribe = session.subscribe(event => {
        if (event.type === 'compaction_start') compacting = true;
        if (event.type === 'compaction_end') {
          compacting = false;
          if (event.result?.usage) meter.compaction?.(model, event.result.usage);
          if (event.reason === 'overflow' && event.result && event.willRetry && !event.aborted) continuation = true;
        }
        if (event.type === 'tool_execution_end' && last && !event.isError &&
            (event.toolName === 'read' || event.toolName === 'shared_results') && singleCall(last) === event.toolName) {
          continuation = true;
          session.setActiveToolsByName(tools.map(t => t.name).filter(allowed));
        }
        if (event.type !== 'message_end' || event.message.role !== 'assistant') return;
        last = event.message;
        meter.record(model, last);
      });
      options.signal?.addEventListener('abort', abort, { once: true });
      try {
        session.setActiveToolsByName(tools.map(t => t.name).filter(allowed));
        // Preserve Pi's session id and abort signal. Never reuse the public id for temporary work.
        session.agent.streamFunction = (selected, context, settings) => {
          valid();
          // Pi runs summaries through the same stream. Keep its own ID, no-cache policy,
          // token budget and signal. A summary never authorizes a normal continuation.
          if (compacting) return stream(selected, context, settings);
          if (last && !continuation) throw Error('Unexpected continuation');
          continuation = false;
          const cacheRetention = meter.options.cacheRetention ?? options.cacheRetention;
          return stream(selected, context, { ...settings, cacheRetention, maxTokens: options.maxTokens,
            onPayload: meter.options.onPayload ?? settings?.onPayload });
        };
        await session.prompt(content, { expandPromptTemplates: false });
        valid();
        if (!last) throw Error('Missing participant response');
        failed = (last.stopReason !== 'stop' && last.stopReason !== 'toolUse') || (accept ? !accept(last) : false);
        return last;
      } finally {
        options.signal?.removeEventListener('abort', abort);
        binding.execute = undefined;
        unsubscribe();
        session.agent.streamFunction = stream;
        active.delete(session);
        const owned = history?.get(actor);
        if (failed && owned?.session === session) {
          // Discard the incomplete turn, not the preceding conversation. Never restore
          // a session removed by permission revocation, disconnect or reset.
          owned.session = undefined;
          if (checkpoint === null) manager.resetLeaf();
          else manager.branch(checkpoint);
        }
        if (owned?.session !== session) session.dispose();
      }
    },
  };
}

function singleCall(reply: Reply) {
  const visible = reply.content.filter(b => b.type !== 'thinking' && !(b.type === 'text' && !b.text.trim()));
  return visible.length === 1 && visible[0].type === 'toolCall' ? visible[0].name : undefined;
}
