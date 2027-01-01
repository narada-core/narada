import { calculateContextTokens, createAgentSession, createExtensionRuntime, ModelRuntime, SessionManager, SettingsManager, shouldCompact,
  type AgentSession, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { Choice, Completion } from './participant-files.js';
import type { Meter } from './participant-usage.js';
import type { TransportTrace } from './participant-diagnostics.js';
import { compactionFailure, type ReportFailure } from './participant-compaction.js';
import { effective } from './participant-settings.js';
import type { PublicFact } from './participant-memory.js';
import type { StartActivity } from '../communication/scheduler.js';

export type PublicRecall = { facts: PublicFact[]; tooLarge(): void };

type Reply = Awaited<ReturnType<Completion>>;
export type Channel = 'public' | 'private' | 'retry';
type Request = {
  actor: string; model: Choice; systemPrompt: string; content: string; channel: Channel; recall?: PublicRecall;
  options: NonNullable<Parameters<Completion>[2]>; meter: Meter; threshold?: number; routing?: boolean;
  startActivity?: StartActivity; deferCompaction?(reason: 'threshold' | 'overflow'): void;
  tools: ToolDefinition[]; check(): void; allowed(name: string): boolean; accept?(reply: Reply): boolean;
};
// Text and reasoning events carry the cumulative block. A repeated snapshot
// is not progress. Tool argument fragments do not always have a parsed block.
function streamProgress(advance: () => void) {
  const lengths = new Map<number, number>();
  const fragments = new WeakSet<object>();
  return (event: { delta: string; contentIndex: number; partial: { content: readonly unknown[] } }) => {
    if (!event.delta || fragments.has(event)) return;
    fragments.add(event);
    const block = event.partial.content[event.contentIndex] as { text?: string; thinking?: string } | undefined;
    const length = (block?.text ?? block?.thinking)?.length;
    if (length !== undefined) {
      if (length <= (lengths.get(event.contentIndex) ?? 0)) return;
      lengths.set(event.contentIndex, length);
    }
    advance();
  };
}

type Memory = Exclude<Channel, 'retry'>;
export type Sessions = {
  publicContextPercent?(actor: string): number | undefined;
  run(request: Request): Promise<Reply>; reset(actor: string, scope?: 'public' | 'all'): void; close(): void;
  compact(actor: string, channel: Memory, meter: Meter, signal: AbortSignal, threshold: number, minimum?: number, advance?: () => void, report?: ReportFailure, trace?: TransportTrace): Promise<string>;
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

// Only accepted public turns can register facts. Pi keeps the original branch
// even when a generated summary no longer contains the original user rows.
function compactedInputs(manager: SessionManager, facts: Map<string, PublicFact[]>, window: number, warn: () => void) {
  const branch = manager.getBranch();
  const summary = [...branch].reverse().find(entry => entry.type === 'compaction');
  if (!summary) return;
  const cut = branch.findIndex(entry => entry.id === summary.firstKeptEntryId);
  if (cut <= 0) return;
  const past = branch.slice(0, cut).flatMap(entry => facts.get(entry.id) ?? []);
  if (!past.length) return;
  const content = JSON.stringify({ earlierPublicInputs: past.map(f => f.text), earlierPublicAuthors: past.map(f => f.author) });
  // Do not undo compaction by reinserting an unbounded transcript.
  if (Buffer.byteLength(content) > window / 4) { warn(); return; }
  return content;
}

type Binding = { facts?: Map<string, PublicFact[]>; execute?: (name: string, ...args: Parameters<ToolDefinition['execute']>) => ReturnType<ToolDefinition['execute']> };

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
  const active = new Map<AgentSession, { actor: string; channel: Channel }>();
  const releasing = new WeakMap<AgentSession, Promise<void>>();
  const publicVersions = new Map<string, number>();
  const privateVersions = new Map<string, number>();
  let closed = false;
  function reset(actor: string, scope: 'public' | 'all' = 'all') {
    for (const sessions of [publicSessions, privateSessions]) {
      if (scope === 'public' && sessions === privateSessions) continue;
      const versions = sessions === privateSessions ? privateVersions : publicVersions;
      versions.set(actor, (versions.get(actor) ?? 0) + 1);
      const old = sessions.get(actor);
      sessions.delete(actor);
      if (old?.session && !active.has(old.session)) old.session.dispose();
    }
    for (const [session, owner] of active) {
      if (actor === owner.actor && (scope === 'all' || owner.channel !== 'private')) void session.abort();
    }
  }
  return {
    reset,
    publicContextPercent(actor) { return publicSessions.get(actor)?.session?.getContextUsage()?.percent ?? undefined; },
    close() {
      closed = true;
      for (const actor of new Set([...publicSessions.keys(), ...privateSessions.keys(), ...Array.from(active.values(), owner => owner.actor)])) reset(actor);
    },
    async compact(actor, channel, meter, signal, threshold, minimum, advance, report, trace) {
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
        if (minimum !== undefined && (session.getContextUsage()?.percent ?? 0) < minimum) return 'below minimum';
        active.set(session, { actor, channel });
        configureThreshold(session, entry.model, threshold);
        signal.addEventListener('abort', abort, { once: true });
        const stream = session.agent.streamFunction;
        if (advance) session.agent.streamFunction = async (...args) => {
          // Separate history and turn-prefix requests. Symbols survive SDK option spreads,
          // but never enter JSON request bodies. Unpatched adapters ignore the observer.
          if (trace) {
            try { args[2] = Object.assign({}, args[2], { [Symbol.for('narada.compaction.transport.v1')]: trace() }); }
            catch { /* A diagnostic failure must not prevent the summary request. */ }
          }
          const events = await stream(...args);
          const update = streamProgress(advance);
          for await (const event of events) if ('delta' in event) update(event);
          return events;
        };
        const result = await session.compact().finally(() => { session!.agent.streamFunction = stream; });
        if (signal.aborted || history.get(actor) !== entry) return 'cancelled';
        if (result.usage) meter.compaction?.(entry.model, result.usage);
        return 'compacted';
      } catch (error) {
        // Provider errors can contain private text. Return only fixed status labels.
        if (error instanceof Error && error.message === 'Already compacted') return 'already compacted';
        if (error instanceof Error && error.message.startsWith('Nothing to compact')) return 'too short';
        report?.(compactionFailure(error));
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
    async run({ actor, model, systemPrompt, content, channel, options, meter, tools, check, allowed, accept, routing, recall, startActivity, deferCompaction, threshold = effective({}).compactThreshold }) {
      const history = channel === 'public' ? publicSessions : channel === 'private' ? privateSessions : undefined;
      // Format retries are public work, even though they use temporary sessions.
      const versions = channel === 'private' ? privateVersions : publicVersions;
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
      // An aborted provider may still be rolling its branch back. A retry must
      // not read that branch or overwrite the previous request's tool binding.
      const cleanup = entry?.session && releasing.get(entry.session);
      if (cleanup) {
        await cleanup;
        valid();
        entry = history?.get(actor);
      }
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
      const publicRecall = routing && channel === 'public' ? recall : undefined;
      let warned = false;
      active.set(session, { actor, channel });
      binding.execute = (name, ...args) => {
        valid();
        const tool = tools.find(t => t.name === name);
        if (!tool || !last || singleCall(last) !== name || !allowed(name)) throw Error('Invalid tool request');
        return tool.execute(...args);
      };
      let released: (() => void) | undefined;
      const abort = () => {
        releasing.set(session, new Promise(resolve => { released = resolve; }));
        void session.abort();
      };
      const stream = session.agent.streamFunction;
      // Pi persists the final assistant message before agent_end, then checks
      // for automatic compaction before prompt() returns. Branching after
      // prompt() would discard a summary that Pi just saved on this branch.
      // Only the public router can accept a truncated proposal. Keep the same
      // sanitized turn boundary as for a complete post, never a partial tool call.
      const routable = (reply: Reply) => reply.stopReason === 'stop' || reply.stopReason === 'toolUse' ||
        (reply.stopReason === 'length' && routing && channel === 'public' && !!accept);
      let routed: Reply | undefined;
      let thresholdDue = false, suspended = false, overflow = false;
      let progress = startActivity?.('response');
      let updateProgress: ReturnType<typeof streamProgress> | undefined;
      const unsubscribe = session.subscribe(event => {
        if (options.signal?.aborted) {
          // Account for an interrupted call without routing it or updating progress.
          if (event.type === 'message_end' && event.message.role === 'assistant' && event.message.stopReason === 'aborted') {
            meter.record(model, event.message, options.maxTokens);
          }
          return;
        }
        if (event.type === 'message_start' && event.message.role === 'assistant' && progress) {
          updateProgress = streamProgress(progress);
        }
        if (event.type === 'message_update' && !compacting) {
          const update = event.assistantMessageEvent;
          if ('delta' in update) updateProgress?.(update);
        }
        if (event.type === 'agent_end' && routing && channel === 'public' && last && last !== routed &&
            routable(last)) {
          const final = manager.getBranch().reverse().find(entry => entry.type === 'message' && entry.message.role === 'assistant');
          if (!final?.parentId) return;
          manager.branch(final.parentId);
          const { api, provider, model: modelId, timestamp, usage } = last;
          // Keep the original response for the router and meter only. The
          // context estimate excludes the discarded proposal and its tool ID.
          manager.appendMessage({ role: 'assistant', api, provider, model: modelId, timestamp,
            content: [{ type: 'text', text: 'Turn complete.' }], stopReason: 'stop',
            usage: { ...usage, output: 0, totalTokens: usage.input + usage.cacheRead + usage.cacheWrite } });
          session.agent.state.messages = manager.buildSessionContext().messages;
          routed = last;
          // Pi checks the threshold after agent_end, before prompt() settles.
          // Only the public router can schedule a separate summary.
          if (deferCompaction && session.autoCompactionEnabled) {
            const tokens = calculateContextTokens(usage) || session.getContextUsage()?.tokens || 0;
            thresholdDue = shouldCompact(tokens, model.contextWindow, session.settingsManager.getCompactionSettings(model));
            session.setAutoCompactionEnabled(false);
            suspended = true;
          }
        }
        if (event.type === 'compaction_start' && !compacting) {
          // Stop before Pi can issue its own retry. Restore the checkpoint in
          // finally so the interrupted user message is not summarized and resent.
          if (channel === 'public' && deferCompaction && event.reason === 'overflow' && last?.stopReason === 'error') {
            overflow = true;
            session.abortCompaction();
            return;
          }
          compacting = true;
          if (!options.signal?.aborted) progress = startActivity?.('compaction');
        }
        if (event.type === 'compaction_end') {
          compacting = false;
          if (event.result?.usage) meter.compaction?.(model, event.result.usage);
          const retry = event.reason === 'overflow' && event.result && event.willRetry && !event.aborted;
          if (retry) continuation = true;
          // A threshold check before the first model call also suspends the
          // response timer. Resume it before observing the next stream.
          if (retry || (!last && !event.aborted)) progress = startActivity?.('response');
        }
        if (event.type === 'tool_execution_end' && last && !event.isError &&
            (event.toolName === 'read' || event.toolName === 'shared_results') && singleCall(last) === event.toolName) {
          continuation = true;
          progress?.('tool');
          session.setActiveToolsByName(tools.map(t => t.name).filter(allowed));
        }
        if (event.type !== 'message_end' || event.message.role !== 'assistant') return;
        last = event.message;
        if (last.stopReason !== 'error' && last.stopReason !== 'aborted') progress?.('result');
        meter.record(model, last, options.maxTokens);
      });
      options.signal?.addEventListener('abort', abort, { once: true });
      try {
        session.setActiveToolsByName(tools.map(t => t.name).filter(allowed));
        // Preserve Pi's session id and abort signal. Never reuse the public id for temporary work.
        session.agent.streamFunction = (selected, context, settings) => {
          valid();
          // Pi runs summaries through the same stream. Keep its own ID, no-cache policy,
          // token budget and signal. A summary never authorizes a normal continuation.
          if (compacting) {
            const summary = stream(selected, context, settings);
            const advance = progress;
            if (!advance) return summary;
            // Pi requests only result() for summaries. Drain the otherwise unused
            // delta queue without reading, retaining or logging the summary text.
            const update = streamProgress(advance);
            return Promise.resolve(summary).then(async events => {
              for await (const event of events) {
                if ('delta' in event) update(event);
              }
              return events;
            });
          }
          if (last && !continuation) throw Error('Unexpected continuation');
          continuation = false;
          // Add a request-only history row. Never persist it in Pi, summarize it
          // again, or infer which entries were removed from the summary text.
          if (publicRecall && binding.facts) {
            const past = compactedInputs(manager, binding.facts, model.contextWindow, () => {
              if (!warned) publicRecall.tooLarge();
              warned = true;
            });
            if (past) context = { ...context, messages: [{ role: 'user', content: past, timestamp: 0 }, ...context.messages] };
          }
          const cacheRetention = meter.options.cacheRetention ?? options.cacheRetention;
          return stream(selected, context, { ...settings, cacheRetention, maxTokens: options.maxTokens,
            onPayload: meter.options.onPayload ?? settings?.onPayload,
            onResponse: meter.options.onResponse ? (response, resolved) => {
              meter.options.onResponse?.(response, resolved);
              return settings?.onResponse?.(response, resolved);
            } : settings?.onResponse });
        };
        await session.prompt(content, { expandPromptTemplates: false });
        valid();
        if (!last) throw Error('Missing participant response');
        const accepted = routable(last) && (!accept || accept(last));
        if (accepted && routing && channel === 'public' && routed !== last) throw Error('Missing public turn boundary');
        if (accepted && publicRecall?.facts.length) {
          const branch = manager.getBranch();
          const input = branch.reverse().find(entry => entry.type === 'message' && entry.message.role === 'user');
          if (input) (binding.facts ??= new Map()).set(input.id, publicRecall.facts);
        }
        failed = !accepted;
        if (overflow) deferCompaction?.('overflow');
        else if (accepted && thresholdDue) deferCompaction?.('threshold');
        return last;
      } finally {
        options.signal?.removeEventListener('abort', abort);
        if (suspended) session.setAutoCompactionEnabled(true);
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
        releasing.delete(session);
        released?.();
        if (owned?.session !== session) session.dispose();
      }
    },
  };
}

function singleCall(reply: Reply) {
  if (reply.stopReason === 'length') return;
  const visible = reply.content.filter(b => b.type !== 'thinking' && !(b.type === 'text' && !b.text.trim()));
  return visible.length === 1 && visible[0].type === 'toolCall' ? visible[0].name : undefined;
}
