import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Compare complete HTTP bodies in arrival order. Never send a recorded
// response after a mismatch, even if the provider tries to retry the call.
export function compareRequest(tape, index, request, label) {
  assert.ok(index < tape.length, `${label}: extra request ${index + 1}`);
  assert.deepEqual(request, tape[index].request, `${label}: request ${index + 1}`);
  return tape[index].payload;
}
export function compareResponse(recorded, actual, label) {
  assert.equal(actual, recorded, `${label}: changed response`);
}
export function compareCount(tape, count, label) {
  assert.equal(count, tape.length, `${label}: request count`);
}

// Decision D is a separate comparison. Derive the exact expected body from
// the typed run, never from the actual publication request. Keep the raw tape.
const approvedActions = new Map([
  ['origin-approved-publication-tool', ['publication A deny']],
  ['origin-approved-disconnect-tool', ['disconnect']],
  ['origin-approved-combined-tool', ['status', 'delivery show', 'context A show', 'publication A deny', 'disconnect']],
]);
export function approvedRequest(original, name) {
  const commands = approvedActions.get(name);
  assert.ok(commands, 'not a decision D scenario');
  const expected = structuredClone(original);
  const calls = expected.messages.flatMap(m => m.tool_calls ?? []);
  assert.deepEqual(calls.map(c => [c.id, c.function.name, JSON.parse(c.function.arguments)]),
    commands.map((command, i) => [`command${i}`, 'manage_participants', { command }]));
  const results = expected.messages.filter(m => m.role === 'tool');
  assert.deepEqual(results.map(m => m.tool_call_id), calls.map(c => c.id));
  for (const [i, command] of commands.entries()) {
    if (command === 'publication A deny') {
      assert.equal(results[i].content, 'Ask the operator to review pending drafts first.');
      results[i].content = 'Publication Luna [A]: deny';
    } else if (command === 'disconnect') {
      assert.equal(results[i].content, 'Ask the operator to review pending drafts before disconnecting.');
      results[i].content = 'Side participants disconnected.';
      assert.deepEqual(expected.tools.map(t => t.function.name), ['ls', 'read', 'manage_participants']);
      expected.tools.pop();
    }
  }
  return expected;
}

// Decision C changes only B's authorized view, never the Main tape. Build
// the expected history from the typed run and check every other field.
export function deniedPeerRequest(typed, text) {
  const expected = structuredClone(typed);
  assert.equal(expected.model, 'second');
  const users = expected.messages.filter(m => m.role === 'user');
  if (users.length > 1) {
    const block = users[1].content;
    const reply = { author: 'P', text: 'Main reply 2' };
    assert.deepEqual(block, [{ type: 'text', text: JSON.stringify({ actor: 'B',
      messages: [{ author: 'O', text }, reply], newOperatorIndexes: [0], newMainIndexes: [1] }) }]);
    block[0].text = JSON.stringify({ actor: 'B', messages: [reply], newOperatorIndexes: [], newMainIndexes: [0] });
  }
  return expected;
}

// Only the first tested public submission changes author. Never project Main.
export function attributedSideRequest(typed, text) {
  const expected = structuredClone(typed);
  for (const message of expected.messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    const block = message.content[0];
    if (!block?.text?.startsWith('{"actor":')) continue;
    const row = JSON.parse(block.text);
    const remembered = row.earlierPublicInputs?.indexOf(text) ?? -1;
    if (remembered >= 0) {
      assert.equal(row.earlierPublicAuthors[remembered], 'O');
      row.earlierPublicAuthors[remembered] = 'A';
      block.text = JSON.stringify(row);
      break;
    }
    if (row.messages[0]?.author !== 'O' || row.messages[0].text !== text) continue;
    assert.deepEqual(row.newOperatorIndexes, [0]);
    row.messages[0].author = 'A';
    row.newOperatorIndexes = [];
    block.text = JSON.stringify(row);
    break;
  }
  return expected;
}

export function comparison() {
  let replay, index, error, tape, scenario, sideGate, mainGate, firstSide;
  let text, submitted, sideIndex, sideTape, parallelGate, secondReady, cancelled, trace;
  const busy = () => scenario.endsWith('during-compact') || ['mid-turn', 'queued', 'review-queued'].includes(scenario);
  const automaticCompact = () => /-(threshold|overflow)-during-compact$/.test(scenario);
  const parallel = () => ['parallel', 'parallel-identical', 'parallel-denial'].includes(scenario);
  const origin = () => scenario.startsWith('origin-');
  const reviewed = () => origin() || scenario.startsWith('review-');
  const inspections = ['status', 'delivery show', 'context A show'];
  function managementCommands() {
    if (approvedActions.has(scenario)) return approvedActions.get(scenario);
    if (scenario === 'origin-inspect-tool') return inspections;
    if (scenario === 'origin-publication-tool') return ['publication A deny'];
    if (scenario === 'origin-disconnect-tool') return ['disconnect'];
    return [...inspections, 'publication A deny', 'disconnect'];
  }
  function begin(name, second) {
    scenario = name; replay = second; index = 0; error = undefined; firstSide = true;
    sideIndex = 0;
    text = name === 'quiet-address' ? 'Main, stay silent. @A respond' : name.endsWith('address') ? 'Luna, answer this.' : (name.endsWith('template') || name === 'review-template-during-compact') ? '/pair-template test' : 'Side  contribution 1';
    submitted = `  ${text}  `;
    if (!second) { tape = []; sideTape = []; }
    sideGate = Promise.withResolvers(); mainGate = Promise.withResolvers();
    parallelGate = Promise.withResolvers(); secondReady = cancelled = false;
  }
  async function serve(request, res) {
    const main = request.model === 'probe';
    const user = JSON.stringify(request.messages.at(-1)?.content);
    const hold = main && (busy() && index === (automaticCompact() ? 2 : 1) || scenario.endsWith('interrupted') && user.includes(text) || parallel() && index === 1);
    if (hold && (scenario.endsWith('interrupted') || scenario === 'review-cancel-during-compact')) res.once('close', () => { cancelled = !res.writableEnded; });
    if (parallel() && request.model === 'second' && !secondReady) {
      secondReady = true;
      await parallelGate.promise;
    }
    let payload;
    if (error) return res.destroy();
    if (main && origin() && index === 1) {
      try {
        assert.equal(request.messages.at(-1).role, 'user');
        assert.ok(JSON.stringify(request.messages.at(-1)).includes(text));
        const source = (await readFile(trace, 'utf8')).trim();
        assert.equal(source, replay ? 'extension' : 'interactive', 'one genuine submission');
        console.log(`TRACE ${scenario}: draft drained -> ${source} input -> Main request 2`);
      } catch (e) { error = e; return res.destroy(); }
    }
    if (main && replay) {
      try {
        if (scenario.endsWith('cycle') && index >= 2) {
          // Only the typed reference submitted the side text directly. The publication
          // run must instead replay the original operator input, with identical history.
          const expected = structuredClone(tape[index].request);
          expected.messages[tape[2].request.messages.length - 1] = tape[0].request.messages.at(-1);
          assert.deepEqual(request, expected, `${scenario}: replay only direct operator input`);
          payload = tape[index].payload;
        } else if (approvedActions.has(scenario) && (index === 2 || index === 3)) {
          assert.deepEqual(request, approvedRequest(tape[index].request, scenario), `${scenario}: Main request ${index + 1}`);
          console.log(`TRACE ${scenario}: Main request ${index + 1} differs only by authorized effects of ${managementCommands().join(', ')}`);
          payload = tape[index].payload;
        } else payload = compareRequest(tape, index, request, `${scenario}: Main`);
        index++;
      } catch (e) { error = e; return res.destroy(); }
    } else {
      const first = !main && firstSide;
      // The only changed response is the origin of the tested input. A real
      // silent action plus typed text replaces the real automatic publication.
      const publish = (first && (reviewed() || replay)) || (!main && (scenario === 'continuation' || parallel() || scenario === 'review-discard') && sideIndex === 1);
      if (first) {
        firstSide = false;
        if ((busy() && !reviewed()) || scenario === 'repeat' || parallel()) await sideGate.promise;
      }
      const commands = managementCommands();
      const status = main && scenario.endsWith('tool') && request.messages.at(-1).role === 'user' && user.includes(text);
      if (main) index++;
      const delta = status ? { role: 'assistant', content: null, tool_calls: commands.map((command, index) => ({ index, id: `command${index}`, type: 'function',
        function: { name: 'manage_participants', arguments: JSON.stringify({ command }) } })) }
        : main ? { role: 'assistant', content: `Main reply ${index}` } : {
        role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'publication', type: 'function',
          function: { name: publish ? 'publish' : scenario.endsWith('generated') && sideIndex === 2 ? 'invalid' : 'silent',
            arguments: JSON.stringify(publish ? { text: first || scenario === 'parallel-identical' ? submitted : 'Second contribution' } : {}) } }],
      };
      const tokens = main && index === 2 && scenario.endsWith('-threshold-during-compact') ? 120000 : 100;
      const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: 'pair', model: request.model, object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason }], ...(finish_reason && { usage: { prompt_tokens: tokens, completion_tokens: 10, total_tokens: tokens + 10 } }) })}\n\n`;
      payload = chunk(delta, null) + chunk({}, main && !status ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n';
      if (main && index === 2 && scenario.endsWith('-overflow-during-compact')) {
        payload = JSON.stringify({ error: { message: 'This model\'s maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens.', code: 'context_length_exceeded' } });
      }
      if (main) tape.push({ request, payload });
      else {
        if (replay) {
          try {
            const reference = sideTape[sideIndex];
            let recorded;
            if (scenario === 'origin-peer-denied' && reference?.request.model === 'second') {
              assert.deepEqual(request, deniedPeerRequest(reference.request, text), `${scenario}: side request ${sideIndex + 1}`);
              recorded = reference.payload;
            } else if (reference && !parallel()) {
              assert.deepEqual(request, attributedSideRequest(reference.request, text), `${scenario}: side request ${sideIndex + 1}`);
              recorded = reference.payload;
            } else recorded = compareRequest(sideTape, sideIndex, request, `${scenario}: side`);
            if (!first || reviewed()) {
              compareResponse(recorded, payload, `${scenario}: side ${sideIndex + 1}`);
              payload = recorded;
            }
          } catch (e) { error = e; return res.destroy(); }
        } else sideTape.push({ request, payload });
        sideIndex++;
      }
    }
    if (hold) await mainGate.promise;
    if (main && index === 2 && scenario.endsWith('-overflow-during-compact')) res.writeHead(400, { 'content-type': 'application/json' });
    else res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(payload);
  }
  async function run({ agent, root, start, stop, send, type, waitFor, requests }) {
    const snapshot = join(root, 'snapshot');
    begin('setup', false);
    await type('initial snapshot', 'Main reply 1');
    await type('/participants connect local/first', 'Connect side participants to native Pi?');
    await type('', 'Name for A (');
    await type('Luna', 'Luna [A]');
    await type('/participants management on', 'Main model management: on');
    await stop();
    await mkdir(join(agent, 'prompts'), { recursive: true });
    await writeFile(join(agent, 'prompts', 'pair-template.md'), 'Unexpected expansion $1');
    // Use the same Pi follow-up and dequeue bindings on both platforms.
    await writeFile(join(agent, 'keybindings.json'), JSON.stringify({ 'app.message.followUp': 'f6', 'app.message.dequeue': 'f7' }));
    await cp(agent, snapshot, { recursive: true });
    const folder = join(agent, 'sessions');
    const file = (await readdir(folder)).find(f => f.endsWith('.jsonl'));
    assert.ok(file, 'missing session snapshot');
    // Wait for the editor to display the command before pressing Enter. During
    // a redraw ConPTY can otherwise leave the drain command in the editor.
    async function drain(id) {
      const command = `/pair-drain ${id}`;
      send(command);
      await waitFor(command);
      await type('', `PAIR drained ${id}`);
    }
    let generation = 0;
    async function resume() {
      start('--session', join(folder, file));
      // The model name and the participant list can occur in restored history.
      // Confirm that the new process accepts commands before sending input.
      // A long restored branch scrolls the startup notice out of view.
      await waitFor('/128k (auto)');
      await drain(`ready-${++generation}`);
      await type('/participants status', 'Main model management: on. Luna [A]');
    }
    async function until(condition, label) {
      for (let i = 0; i < 300; i++) {
        if (error) throw error;
        if (condition()) return;
        await sleep(40);
      }
      throw Error(`${scenario}: ${label} (${requests.map(r => r.model)})`);
    }
    const cases = process.env.PI_PAIR_CASES?.split(',') ?? ['idle', 'mid-turn', 'queued', 'interrupted', 'resumed', 'compacted', 'tool', 'during-compact', 'continuation', 'address', 'quiet-address', 'template', 'repeat', 'parallel', 'parallel-identical', 'parallel-denial', 'cycle', 'branch', 'direct-address', 'generated'];
    if (!process.env.PI_PAIR_CASES) cases.push('review-idle', 'review-discard', 'review-delay', 'review-template', 'review-peer', 'review-address', 'review-tool', 'review-generated', 'review-cycle', 'review-resumed', 'review-branch', 'review-compacted', 'review-queued', 'review-interrupted', 'review-during-compact', 'review-mixed-during-compact', 'review-earlier-during-compact', 'review-duplicate-during-compact', 'review-duplicate-dequeue-during-compact', 'review-dequeue-during-compact', 'review-threshold-during-compact', 'review-overflow-during-compact', 'review-cancel-during-compact', 'review-follow-during-compact', 'review-follow-first-during-compact', 'review-template-during-compact',
      'origin-idle', 'origin-cycle', 'origin-resumed', 'origin-compacted', 'origin-reconnect-branch', 'origin-inspect-tool', 'origin-publication-tool', 'origin-disconnect-tool', 'origin-tool', 'origin-peer-denied', ...approvedActions.keys());
    const evidence = process.env.PI_PAIR_EVIDENCE;
    if (evidence) await mkdir(evidence, { recursive: true });
    for (const name of cases) {
      const recall = [];
      const duplicate = name === 'review-duplicate-during-compact' || name === 'review-duplicate-dequeue-during-compact';
      const dequeue = name.endsWith('-dequeue-during-compact');
      const output = evidence && await mkdtemp(join(evidence, 'pair-'));
      if (output) console.log(`TRACE ${name}: evidence=${output}`);
      for (const second of [false, true]) {
        begin(name, second);
        trace = join(root, 'inputs.jsonl');
        if (origin() || duplicate) await writeFile(trace, '');
        requests.length = 0;
        await rm(agent, { recursive: true, force: true, maxRetries: 5 });
        await cp(snapshot, agent, { recursive: true });
        try {
          await resume();
          if (parallel() || name === 'review-peer' || name === 'origin-peer-denied') {
            await type('/participants add local/second', 'Connect side participants to native Pi?');
            await type('', 'Name for B (');
            await type('Sol', 'Sol [B]');
          }
          if (parallel()) {
            await type('/participants session-settings', '→ Conversation');
            await type('', '→ Auto-reply limit per exchange: 1');
            send('\x1b[B');
            await waitFor('→ Participant execution');
            await type('', 'Current: sequential');
            send('\x1b[B\x1b[B');
            await waitFor('→ Parallel');
            await type('', 'Updated session settings.');
          }
          if (name === 'continuation' || name === 'direct-address') {
            await type('/participants auto-reply A on', 'paid Main turn');
            await type('', 'Main auto-reply to Luna [A]');
            await type('/participants session-settings', '→ Conversation');
            await type('', '→ Auto-reply limit per exchange: 1');
            await type('', 'Current: 1');
            send('\x1b[B');
            await waitFor('→ Edit');
            await type('', 'Auto-reply limit per exchange (1–99)');
            await type('2', 'Updated session settings.');
          }
          if (name === 'origin-peer-denied') {
            await type('/participants publication B deny', 'Publication Sol [B]: deny');
            await type('/participants delivery deny A B', 'Luna [A] -> Sol [B]: deny');
          }
          if (reviewed()) await type('/participants publication A approve', 'Publication Luna [A]: approve');
          send(name === 'repeat' ? '/repeat 2 source comparison\r' : 'source comparison\r');
          await until(() => !firstSide, 'participant request');
          if (reviewed()) {
            await waitFor('Draft awaiting review');
            await drain('draft');
          }
          if (busy()) {
            const prompt = name.endsWith('during-compact') && !automaticCompact() ? '/compact' : 'hold-this-turn';
            send(prompt);
            await waitFor(prompt);
            send('\r');
            await until(() => index === (automaticCompact() ? 3 : 2), 'held Main request');
            if (automaticCompact()) await waitFor(`PAIR compacting ${name.split('-')[1]}`);
            if (name === 'review-follow-first-during-compact') {
              send('queued follow-up');
              await waitFor('queued follow-up');
              send('\x1b[17~');
              await waitFor('Follow-up: queued follow-up');
            }
            if (name.endsWith('queued')) await type('earlier queued input', 'PAIR steering: earlier queued input');
            if (name === 'review-earlier-during-compact' || automaticCompact()) await type('earlier queued input', 'Steering: earlier queued input');
          }
          if (parallel()) await until(() => secondReady, 'two concurrent participant requests');
          if (name === 'parallel-denial') {
            // Both provider calls have started. Neither response has returned.
            await type('/participants publication B deny', 'Publication Sol [B]: deny');
          }
          sideGate.resolve();
          if (name === 'repeat') {
            await waitFor('PAIR repeat decision complete');
            assert.equal(index, 1);
            if (!second) send(`${submitted}\r`);
            send('\x1b[24~');
          }
          if (name === 'during-compact') {
            if (second) await waitFor(`Luna [A] (local/first): ${text}`);
            else { await waitFor('silent'); await type(submitted, `Steering: ${text}`); }
            mainGate.resolve();
          }
          if (origin() && !second) {
            // Do not discard, approve or otherwise alter the reference draft.
            // The only operation after draining it is a real editor submission.
            send(`${submitted}\r`);
          } else if (reviewed()) {
            // No submission proxy. Start from a real draft and use the production
            // review menu. Only one run ever publishes the proposal.
            if (name === 'review-delay') {
              await type('intervening question', 'Main reply 2');
              await drain('delay');
            }
            await type('/participants review A', '→ Keep pending');
            send('\x1b[B'.repeat(second ? 1 : 2));
            await waitFor(second ? '→ Publish' : '→ Discard');
            if (second) send('\r');
            else { await type('', 'Draft discarded.'); send(`${submitted}\r`); }
          } else if (!second && !['repeat', 'during-compact'].includes(name)) { await waitFor('silent'); send(`${submitted}\r`); }
          const limited = name === 'address' || name === 'quiet-address';
          const direct = limited || name === 'review-address' || name === 'direct-address';
          if (direct) {
            if (limited) await waitFor('Message not delivered to Luna');
            else await until(() => sideIndex === 2, 'direct side request');
            await drain('address');
            assert.equal(index, 1, 'a direct question must not start Main');
            if (limited) assert.equal(sideIndex, 1, 'blocked at the current call limit');
            else assert.ok(JSON.stringify(sideTape[1].request.messages.at(-1)).includes(text));
            await type('after address', 'Main reply 2');
          }
          if (reviewed() && name.endsWith('during-compact')) {
            if (second) await waitFor('Published by [A] Luna');
            await waitFor(`Steering: ${text}`);
            if (name === 'review-mixed-during-compact' || automaticCompact()) await type('later input', 'Steering: later input');
            if (name === 'review-cancel-during-compact') {
              send('\x1b');
              await until(() => cancelled, 'cancel summary request');
            }
            if (duplicate) {
              await type('duplicate boundary', 'Steering: duplicate boundary');
              await type(text, `Steering: ${text}`);
            }
            if (name === 'review-follow-during-compact' || dequeue) {
              const follow = duplicate ? text : 'queued follow-up';
              send(follow);
              await waitFor(follow);
              send('\x1b[17~');
              await waitFor(`Follow-up: ${follow}`);
              if (dequeue) {
                send('\x1b[18~');
                await waitFor('Restored 1 queued message');
                send('\x15'); // Clear the restored text without submitting it.
              }
            }
            mainGate.resolve();
          } else if (busy() && name !== 'during-compact') {
            await waitFor(`PAIR steering: ${text}`);
            mainGate.resolve();
          }
          if (!direct) await until(() => requests.some(r => r.model === 'probe' && JSON.stringify(r.messages).includes(text)), 'submitted text');
          if (parallel()) {
            parallelGate.resolve();
            if (name === 'parallel-denial') await waitFor('Sol [B] blocked');
            else await waitFor(`PAIR steering: ${name === 'parallel-identical' ? text : 'Second contribution'}`);
            mainGate.resolve();
            if (name !== 'parallel-denial') await until(() => index >= 3, 'second publication');
          }
          if (name.endsWith('interrupted')) {
            send('\x1b');
            await until(() => cancelled, 'provider cancellation');
            mainGate.resolve();
          } else {
            if (name.endsWith('tool')) {
              await until(() => requests.some(r => r.model === 'probe' && r.messages.at(-1).role === 'tool'), 'status result');
              const result = requests.find(r => r.model === 'probe' && r.messages.at(-1).role === 'tool').messages.filter(m => m.role === 'tool');
              const commands = managementCommands();
              assert.deepEqual(result.map(m => m.tool_call_id), commands.map((_, i) => `command${i}`));
              const patterns = new Map([
                ['status', /Public instructions/], ['delivery show', /Main delivery/], ['context A show', /Context Luna/],
                ['publication A deny', /Publication Luna \[A\]: deny/], ['disconnect', /Side participants disconnected/],
              ]);
              for (const [i, command] of commands.entries()) {
                // Do not prescribe a mutation result in the origin pairs. The
                // provider compares the actual continuation before it responds.
                if (!origin() || inspections.includes(command)) assert.match(JSON.stringify(result[i]), patterns.get(command));
              }
              assert.doesNotMatch(JSON.stringify(result), /last run:|published|\(draft\)/);
            }
            await waitFor(`Main reply ${index}`);
          }
          await drain('one');
          if (name.endsWith('generated')) {
            // Reproducible sequences, including identical consecutive inputs.
            let seed = Number(process.env.PI_PAIR_SEED ?? 42) >>> 0;
            console.log(`Generated sequence seed: ${seed}`);
            for (let i = 0; i < 8; i++) {
              if (i === 4) { await stop(); await resume(); }
              seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
              const next = [text, text, 'check  again', '/pair-template test', 'π history'][seed % 5];
              const before = index;
              await type(next, `Main reply ${before + 1}`);
              await drain(`step-${i}`);
              assert.equal(index, before + 1);
              assert.ok(JSON.stringify(tape[before].request.messages.at(-1)).includes(next));
            }
          }
          if (name.endsWith('cycle')) {
            const previous = index;
            send('/repeat-cycle 1 1 --yes\r');
            await until(() => index > previous, 'replay');
            await waitFor(`Main reply ${index}`);
            await drain('replay');
            assert.ok(JSON.stringify(tape[previous].request.messages.at(-1)).includes(text));
          }
          if (['continuation', 'parallel'].includes(name)) assert.ok(tape.some(r => JSON.stringify(r.request.messages).includes('Second contribution')));
          if (name === 'parallel-identical') {
            assert.equal(index, 3);
            const copies = tape[2].request.messages.filter(m => m.role === 'user' && JSON.stringify(m.content).includes(text));
            assert.equal(copies.length, 2, 'both identical submissions must reach Main exactly once');
          }
          if (name === 'parallel-denial') {
            assert.equal(index, 2);
            assert.equal(sideIndex, 2);
            assert.doesNotMatch(JSON.stringify(tape), /Second contribution/);
          }
          if (name === 'repeat') {
            assert.equal(index, 3);
            assert.ok(JSON.stringify(tape[1].request.messages.at(-1)).includes(text));
            assert.ok(JSON.stringify(tape[2].request.messages.at(-1)).includes('Iteration 2 of 2'));
          }
          if (name === 'review-discard') {
            // The first proposal is also typed in the reference run. Only the
            // second proposal is unique to review and must never reach a model.
            assert.equal(sideIndex, 2);
            await type('/participants review A', 'Second contribution');
            send('\x1b[B\x1b[B');
            await waitFor('→ Discard');
            await type('', 'Draft discarded.');
            await type('/participants review A', 'No pending draft');
          }
          if (name.endsWith('resumed')) { await stop(); await resume(); }
          if (name.endsWith('branch')) {
            const before = index;
            await type('/pair-branch', 'PAIR branch complete');
            assert.equal(index, before + 1);
            assert.ok(JSON.stringify(tape[before].request.messages).includes(text));
            if (name === 'origin-reconnect-branch') {
              // Navigation disconnects the roster. Reconnect through the real
              // consent flow; do not inject history or change the old draft.
              await type('/participants status', 'Main model management: off. Disconnected.');
              await type('/participants connect local/first', 'Connect side participants to native Pi?');
              await type('', 'Name for A (');
              await type('Luna', 'Connected to Main. Main model management: off.');
            }
          }
          if (name.endsWith('compacted')) {
            const before = index;
            send('/compact\r');
            await until(() => index > before, 'compaction provider call');
            await waitFor('PAIR compacted');
            assert.ok(tape.slice(before).some(({ request }) => JSON.stringify(request.messages).includes(text)), 'submitted text was not summarized');
          }
          const before = index, beforeSide = sideIndex;
          send('check history\r');
          await until(() => index > before, 'history check');
          await waitFor(`Main reply ${index}`);
          await drain('two');
          const approved = approvedActions.has(name);
          const disconnected = approved && second && managementCommands().includes('disconnect');
          if (approved) {
            assert.equal(index, 4);
            assert.equal(sideIndex, disconnected ? 1 : 3, 'only disconnect stops subsequent participant calls');
            if (disconnected) await type('/participants status', 'Main model management: off. Disconnected.');
            else if (second) await type('/participants status', '(local/first): deny;');
          }
          if (origin() && (!name.endsWith('tool') || name === 'origin-inspect-tool' || (approved && !disconnected)) && !name.endsWith('resumed')) {
            // Check draft state only after the last request. Never discard it.
            const pending = !second && name !== 'origin-reconnect-branch';
            await type('/participants review A', pending ? '→ Keep pending' : 'No pending draft');
            if (pending) send('\x1b');
          }
          if (error) throw error;
          if (disconnected) assert.equal(sideTape.length, 3, 'typed connection must remain active');
          else compareCount(sideTape, sideIndex, `${name}: side`);
          compareCount(tape, index, `${name}: Main`);
          assert.ok(tape.length >= 3);
          assert.match(JSON.stringify(tape.at(-1).request.messages.at(-1)), /check history/);
          if (name.endsWith('resumed')) assert.ok(JSON.stringify(tape.at(-1).request.messages).includes(text));
          const history = JSON.stringify(tape.at(-1).request.messages);
          if (limited) assert.ok(!history.includes(text), 'blocked question entered later Main history');
          if (['origin-idle', 'origin-compacted', 'origin-resumed', 'branch', 'idle'].includes(name)) {
            const copies = requests.filter(r => r.model !== 'probe').slice(beforeSide).map(r => JSON.stringify(r.messages).split(text).length - 1);
            console.log(`TRACE ${name}: later participant requests=${copies.length}, copies=${JSON.stringify(copies)}`);
            // A branch disconnects the participants. No request is not evidence of recall.
            if (name !== 'branch') recall.push(copies);
          }
          if (name === 'review-discard') {
            assert.equal(sideIndex, beforeSide + 1, 'missing participant request after discard');
            assert.doesNotMatch(JSON.stringify(requests), /Second contribution/);
          }
          if (name === 'origin-reconnect-branch') {
            const later = requests.filter(r => r.model !== 'probe').slice(beforeSide);
            assert.equal(later.length, 1, 'no isolated participant turn after reconnection');
            assert.equal(later[0].model, 'first');
            const body = JSON.stringify(later[0].messages);
            assert.equal(body.split('check history').length - 1, 1);
            assert.ok(!body.includes(text), 'old publication reached the new connection');
            assert.doesNotMatch(body, /source comparison|Main reply 3/);
            console.log(`TRACE ${name}: one new participant request with no old exchange`);
          }
          if (name === 'origin-peer-denied') {
            const peer = requests.filter(r => r.model === 'second');
            const copies = peer.map(r => JSON.stringify(r.messages).split(text).length - 1);
            console.log(`TRACE ${name}: B copies=${JSON.stringify(copies)}, Main requests=${index}`);
            assert.equal(peer.length, 3);
            // Compare both full runs before asserting delivery. A typed input
            // is allowed. Changing only the sender must enforce A -> B denial.
            if (second) assert.deepEqual(copies, [0, 0, 0], 'A proposal reached blocked B');
            else assert.deepEqual(copies, [0, 1, 1], 'permitted operator input missing or duplicated');
          }
          if (name.endsWith('queued') || name === 'review-earlier-during-compact') {
            assert.ok(history.includes('earlier queued input') && history.indexOf('earlier queued input') < history.indexOf(text));
          }
          if (name.endsWith('during-compact')) {
            const messages = tape.at(-1).request.messages;
            const users = messages.filter(m => m.role === 'user').map(m => JSON.stringify(m.content));
            const copies = users.flatMap((body, i) => body.includes(text) ? [i] : []);
            if (duplicate) {
              const sources = (await readFile(trace, 'utf8')).trim().split(/\r?\n/);
              console.log(`TRACE ${name}: ${second ? 'publication' : 'typed'} sources=${JSON.stringify(sources)}, user indices=${JSON.stringify(copies)}`);
              // Check the number of accepted submissions, not a particular Pi source label.
              assert.equal(sources.length, 2);
              assert.equal(copies.length, 2);
              assert.ok(users[copies[0] + 1].includes('duplicate boundary'));
              assert.equal(copies[1], copies[0] + 2);
            } else assert.equal(copies.length, 1, 'one submitted message');
            if (name === 'review-follow-during-compact' || name === 'review-follow-first-during-compact') {
              assert.equal(users.filter(body => body.includes('queued follow-up')).length, 1);
              const follow = users.findIndex(body => body.includes('queued follow-up'));
              console.log(`TRACE ${name}: Main requests=${index}, submitted=${copies[0]}, follow-up=${follow}`);
              if (name === 'review-follow-first-during-compact') assert.ok(follow < copies[0], 'submission overtook earlier follow-up');
              else if (second) assert.ok(follow > copies[0], 'follow-up overtook earlier submission');
            }
            if (name === 'review-dequeue-during-compact') assert.doesNotMatch(JSON.stringify(tape), /queued follow-up/);
            if (automaticCompact()) {
              assert.ok(history.includes('Main reply 3'), 'summary retained');
              assert.deepEqual(users.flatMap((body, i) => body.includes('earlier queued input') ? [i] : []), [copies[0] - 1]);
              assert.deepEqual(users.flatMap((body, i) => body.includes('later input') ? [i] : []), [copies[0] + 1]);
              if (name.includes('overflow')) assert.ok(tape.slice(3).some(({ request }) => request.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('hold-this-turn'))), 'original question retried');
            }
          }
          if (name === 'review-mixed-during-compact') assert.ok(history.includes(text) && history.indexOf(text) < history.indexOf('later input'));
          if (name.endsWith('compacted') || name.endsWith('branch')) assert.ok(JSON.stringify(tape.at(-1).request.messages).includes('Main reply 3'));
        } catch (e) { throw error ?? e; }
        finally {
          sideGate.resolve(); parallelGate.resolve(); mainGate.resolve();
          try { await stop(); }
          finally {
            // Preserve actual arrival order, including a rejected request not on the replay tape.
            if (output) await writeFile(join(output, second ? 'publication.json' : 'typed.json'),
              JSON.stringify({ name, requests }, null, 2));
          }
        }
      }
      // Run both senders before reporting a shared loss of context.
      if (recall.length) {
        assert.ok(recall.every(rows => rows.length > 0), `${name}: missing later participant request`);
        assert.deepEqual(recall, [[1], [1]], `${name}: expected one retained copy per sender`);
      }
      const result = approvedActions.has(name) ? 'decision D effects verified, not identical' : 'recorded responses replayed';
      console.log(`PASS: ${name}: ${tape.length} complete Main requests, ${result}`);
    }
  }
  return { serve, run, check() { if (error) throw error; } };
}
