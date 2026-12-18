import type { ContextEdit } from './context.js';
import type { DeliveryAction } from './delivery.js';

export type ParticipationEvent =
  | { type: 'participant.registered'; participant: string }
  | { type: 'member.added' | 'member.removed'; room: string; participant: string }
  | { type: 'observation.granted' | 'observation.revoked'; room: string; participant: string };

export type CommunicationEvent =
  | { type: 'delivery.changed'; room: string; author: string; recipient: string; action: DeliveryAction }
  | { type: 'conversation.created'; room: string; title: string }
  | { type: 'conversation.linked'; room: string; parent: string }
  | { type: 'message.authored'; message: string; author: string; text: string }
  | { type: 'message.published'; publication: string; message: string; room: string }
  | { type: 'message.delivered'; publication: string; recipient: string };

export type Event = CommunicationEvent | ParticipationEvent
  | { type: 'context.changed'; room: string; actor: string; edit: ContextEdit };

// A batch is the atomic write and retry boundary. Only the host can read it.
export type Batch = {
  actor: string;
  operation: string;
  request: string;
  events: Event[];
  result: string;
};
