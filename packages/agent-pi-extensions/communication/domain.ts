import type { ContextEdit } from './context.js';
import { createHash, randomUUID } from 'node:crypto';
import { recipients, selection, type DeliveryAction } from './delivery.js';
import type { Batch, Event } from './events.js';
import { list, project, requireRoom, transcript, type State } from './projections.js';

function nonempty(value: string) {
  if (typeof value !== 'string' || !value.trim()) throw Error('Expected nonempty text');
}

function publish(state: State, actor: string, room: string, message: string, selected?: string[], authored: Event[] = []) {
  const audience = recipients(requireRoom(state, actor, room), actor, selected);
  const publication = randomUUID();
  const events: Event[] = [...authored, { type: 'message.published', room, message, publication }];
  for (const recipient of audience) events.push({ type: 'message.delivered', publication, recipient });
  return { events, result: publication };
}

export interface Journal {
  history(): Batch[];
  transaction<T>(work: () => T): T;
  append(batch: Batch): void;
}

function memoryJournal(): Journal {
  const log: Batch[] = [];
  return {
    history: () => log,
    transaction: work => work(),
    append: batch => { log.push(batch); },
  };
}

// The host owns the log, identity binding and observation policy. Give each
// adapter only its bound participant operations, never the host object.
export function createWorkspace(operator: string, journal: Journal = memoryJournal()) {
  nonempty(operator);
  const read = (log = journal.history()) => project(log.flatMap(batch => batch.events));
  function commit(actor: string, operation: string, command: unknown[], decide: (state: State) => Pick<Batch, 'events' | 'result'>) {
    nonempty(operation);
    const request = createHash('sha256').update(JSON.stringify(command)).digest('hex');
    return journal.transaction(() => {
      const log = journal.history();
      const prior = log.find(batch => batch.actor === actor && batch.operation === operation);
      if (prior) {
        if (prior.request !== request) throw Error('Operation ID reused for a different request');
        return prior.result;
      }
      const { events, result } = decide(read(log));
      journal.append({ actor, operation, request, events, result });
      return result;
    });
  }

  function bind(actor: string) {
    if (!read().participants.has(actor)) throw Error('Unknown participant');
    return {
      list: () => list(read(), actor, 'member'),
      open: (room: string) => transcript(read(), actor, room, 'member'),
      create(operation: string, title: string, participants: string[], parent?: string) {
        return commit(actor, operation, ['create', title, participants, parent], state => {
          nonempty(title);
          if (parent !== undefined) requireRoom(state, actor, parent);
          const members = new Set(participants);
          if (!members.has(actor)) throw Error('Creator must be a member');
          const room = randomUUID();
          const events: Event[] = [{ type: 'conversation.created', room, title }];
          if (parent !== undefined) events.push({ type: 'conversation.linked', room, parent });
          for (const participant of members) {
            if (!state.participants.has(participant)) throw Error('Unknown participant');
            events.push({ type: 'member.added', room, participant });
          }
          return { events, result: room };
        });
      },
      invite(operation: string, room: string, participant: string) {
        return commit(actor, operation, ['invite', room, participant], state => {
          const { members } = requireRoom(state, actor, room);
          if (!state.participants.has(participant)) throw Error('Unknown participant');
          if (members.has(participant)) throw Error('Already a member');
          return { events: [{ type: 'member.added', room, participant }], result: room };
        });
      },
      leave(operation: string, room: string) {
        return commit(actor, operation, ['leave', room], state => {
          if (requireRoom(state, actor, room).members.size === 1) throw Error('Cannot remove last member');
          return { events: [{ type: 'member.removed', room, participant: actor }], result: room };
        });
      },
      send(operation: string, room: string, text: string, ids?: readonly string[]) {
        const selected = selection(ids);
        return commit(actor, operation, selected ? ['send', room, text, selected] : ['send', room, text], state => {
          nonempty(text);
          const message = randomUUID();
          return publish(state, actor, room, message, selected, [{ type: 'message.authored', message, author: actor, text }]);
        });
      },
      republish(operation: string, room: string, message: string, ids?: readonly string[]) {
        const selected = selection(ids);
        return commit(actor, operation, selected ? ['republish', room, message, selected] : ['republish', room, message], state => {
          if (state.messages.get(message)?.author !== actor) throw Error('Not the author');
          return publish(state, actor, room, message, selected);
        });
      },
    };
  }

  return {
    register(operation: string, participant: string) {
      return commit(operator, operation, ['register', participant], state => {
        nonempty(participant);
        if (state.participants.has(participant)) throw Error('Already registered');
        return { events: [{ type: 'participant.registered', participant }], result: participant };
      });
    },
    bind,
    setContext(operation: string, room: string, actor: string, edit: ContextEdit) {
      return commit(operator, operation, ['context', room, actor, edit], state => {
        if (!state.rooms.has(room)) throw Error('Conversation unavailable');
        if (actor === operator || !state.participants.has(actor)) throw Error('Unknown model');
        switch (edit.action) {
          case 'window':
            if (!Number.isSafeInteger(edit.size) || edit.size < 1) throw Error('Invalid context window');
            break;
          case 'exclude': case 'include':
            if (!state.participants.has(edit.author)) throw Error('Unknown author');
            break;
          case 'inherit': case 'reset': break;
          default: throw Error('Invalid context action');
        }
        return { events: [{ type: 'context.changed', room, actor, edit: structuredClone(edit) }], result: room };
      });
    },
    deliveryRules(room: string) {
      const target = read().rooms.get(room);
      if (!target) throw Error('Conversation unavailable');
      return [...target.rules].flatMap(([author, row]) => [...row].map(([recipient, action]) => ({
        author, recipient, action, active: target.members.has(author) && target.members.has(recipient),
      })));
    },
    setDelivery(operation: string, room: string, author: string, recipient: string, action: DeliveryAction) {
      if (action !== 'allow' && action !== 'deny' && action !== 'reset') throw Error('Invalid delivery action');
      return commit(operator, operation, ['delivery', room, author, recipient, action], state => {
        if (!state.rooms.has(room)) throw Error('Conversation unavailable');
        if (!state.participants.has(author) || !state.participants.has(recipient)) throw Error('Unknown participant');
        if (author === recipient) throw Error('Cannot change the author copy');
        return { events: [{ type: 'delivery.changed', room, author, recipient, action }], result: room };
      });
    },
    setObservation(operation: string, room: string, enabled: boolean) {
      return commit(operator, operation, ['observation', room, enabled], state => {
        if (!state.participants.has(operator) || !state.rooms.has(room)) throw Error('Conversation unavailable');
        const type = enabled ? 'observation.granted' : 'observation.revoked';
        return { events: [{ type, room, participant: operator }], result: room };
      });
    },
    observed: () => list(read(), operator, 'observer'),
    inspect: (room: string) => transcript(read(), operator, room, 'observer'),
    combined(memberRooms: string[], observedRooms: string[] = []) {
      const state = read();
      const rows = [
        ...memberRooms.flatMap(id => transcript(state, operator, id, 'member')),
        ...observedRooms.flatMap(id => transcript(state, operator, id, 'observer')),
      ];
      // Walk publication order, not the order in which the operator selected rooms.
      const selected = new Map(rows.map(row => [row.publication, row]));
      return [...state.publications.keys()].flatMap(id => selected.get(id) ?? []);
    },
    history: () => structuredClone(journal.history()),
  };
}
