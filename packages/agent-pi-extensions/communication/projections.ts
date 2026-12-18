import type { Event } from './events.js';
import { applyContext, type ContextPolicy } from './context.js';
import type { DeliveryRules } from './delivery.js';

type Room = {
  rules: DeliveryRules;
  contexts: Map<string, ContextPolicy>;
  title: string;
  parent?: string;
  members: Set<string>;
  observers: Set<string>;
  deliveries: Map<string, Set<string>>;
  publications: string[];
};

export function project(events: Iterable<Event>) {
  const participants = new Set<string>();
  const rooms = new Map<string, Room>();
  const messages = new Map<string, { author: string; text: string }>();
  const publications = new Map<string, { room: string; message: string }>();
  for (const e of events) {
    switch (e.type) {
      case 'participant.registered': participants.add(e.participant); break;
      case 'conversation.created':
        rooms.set(e.room, { contexts: new Map(), rules: new Map(), title: e.title, members: new Set(), observers: new Set(), deliveries: new Map(), publications: [] });
        break;
      case 'conversation.linked': rooms.get(e.room)!.parent = e.parent; break;
      case 'member.added': {
        const room = rooms.get(e.room)!;
        room.members.add(e.participant);
        room.deliveries.set(e.participant, new Set());
        break;
      }
      case 'member.removed': {
        const room = rooms.get(e.room)!;
        room.members.delete(e.participant);
        // A new membership must not restore access from an earlier one.
        room.deliveries.delete(e.participant);
        break;
      }
      case 'observation.granted': rooms.get(e.room)!.observers.add(e.participant); break;
      case 'observation.revoked': rooms.get(e.room)!.observers.delete(e.participant); break;
      case 'message.authored': messages.set(e.message, { author: e.author, text: e.text }); break;
      case 'message.published':
        publications.set(e.publication, { room: e.room, message: e.message });
        rooms.get(e.room)!.publications.push(e.publication);
        break;
      case 'context.changed': applyContext(rooms.get(e.room)!.contexts, e.actor, e.edit); break;
      case 'delivery.changed': {
        const rules = rooms.get(e.room)!.rules;
        const row = rules.get(e.author) ?? new Map();
        if (e.action === 'reset') row.delete(e.recipient);
        else row.set(e.recipient, e.action);
        if (row.size) rules.set(e.author, row);
        else rules.delete(e.author);
        break;
      }
      case 'message.delivered': {
        const { room } = publications.get(e.publication)!;
        rooms.get(room)!.deliveries.get(e.recipient)!.add(e.publication);
        break;
      }
    }
  }
  return { participants, rooms, messages, publications };
}

export type State = ReturnType<typeof project>;
export type Access = 'member' | 'observer';

export function requireRoom(state: State, actor: string, id: string, access: Access = 'member') {
  const room = state.rooms.get(id);
  const allowed = access === 'observer' ? room?.observers : room?.members;
  if (!room || !allowed?.has(actor)) throw Error('Conversation unavailable');
  return room;
}

export function list(state: State, actor: string, access: Access) {
  const visible = (room: Room) => (access === 'observer' ? room.observers : room.members).has(actor);
  return [...state.rooms].filter(([, room]) => visible(room)).map(([id, room]) => ({
    id, title: room.title, access, members: [...room.members],
    ...(room.parent && visible(state.rooms.get(room.parent)!) ? { parent: room.parent } : {}),
  }));
}

export function transcript(state: State, actor: string, id: string, access: Access) {
  const room = requireRoom(state, actor, id, access);
  const ids = access === 'observer' ? room.publications : room.deliveries.get(actor)!;
  return Array.from(ids, publication => {
    const { message } = state.publications.get(publication)!;
    return { access, room: id, publication, message, ...state.messages.get(message)! };
  });
}
