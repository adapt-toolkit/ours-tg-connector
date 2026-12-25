import type { MessageMap } from './msgmap';
import type { TelegramMessage } from './telegram';

interface Binding {
  name: string;
  botName: string;
  chatId: string;
  chatType?: string;
  threadId: string;
  payloadMode: string;
  target?: { kind: string; id: string };
  connectedBy?: { id: string; verified: boolean };
  revision: string;
  peer: string;
}
export interface Evidence {
  date: number;
  bot: string;
  route: string;
  revision: string;
  updateId: number;
  edited: boolean;
}

function paired(route: Binding) {
  return (
    route.chatType === 'private' &&
    /^[1-9]\d*$/.test(route.chatId) &&
    !route.threadId &&
    route.payloadMode === 'envelope' &&
    route.target?.kind === 'agent' &&
    route.target.id === 'Assistant' &&
    route.connectedBy?.verified === true &&
    route.connectedBy.id === route.chatId &&
    !!route.peer &&
    !!route.revision
  );
}

/** Store only transport facts. Fleet must independently verify its current Owner channel. */
export function sourceEvidence(route: Binding, m: TelegramMessage): Evidence | undefined {
  if (
    !Number.isSafeInteger(m.date) ||
    m.date <= 0 ||
    !paired(route) ||
    m.chat_type !== 'private' ||
    m.thread_id ||
    m.forwarded_from ||
    String(m.from_id) !== route.chatId ||
    String(m.chat_id) !== route.chatId ||
    !Number.isSafeInteger(m.message_id) ||
    m.message_id <= 0 ||
    !Number.isSafeInteger(m.update_id) ||
    m.update_id < 0
  )
    return;
  return {
    date: m.date,
    route: route.name,
    bot: route.botName,
    revision: route.revision,
    updateId: m.update_id,
    edited: m.edited === true,
  };
}

export function validEvidence(value: unknown): value is Evidence {
  if (!value || typeof value !== 'object') return false;
  const e = value as Evidence;
  return (
    Number.isSafeInteger(e.date) &&
    e.date > 0 &&
    typeof e.bot === 'string' &&
    typeof e.route === 'string' &&
    typeof e.revision === 'string' &&
    typeof e.edited === 'boolean' &&
    Number.isSafeInteger(e.updateId) &&
    e.updateId >= 0
  );
}

export function verifiedSource(route: Binding, map: MessageMap, wire: string) {
  if (!paired(route) || !wire || !/^[a-f0-9]{64}$/i.test(wire)) return;
  const row = map.get(wire);
  if (
    !row ||
    row.direction !== 'inbound' ||
    row.chatId !== route.chatId ||
    row.contactCid !== route.peer
  )
    return;
  const e = row.evidence;
  if (
    !validEvidence(e) ||
    e.revision !== route.revision ||
    e.route !== route.name ||
    e.bot !== route.botName
  )
    return;
  return {
    date: e.date,
    route: e.route,
    bot: e.bot,
    revision: e.revision,
    chatId: row.chatId,
    messageId: row.messageId,
    updateId: e.updateId,
    edited: e.edited,
    peer: route.peer,
  };
}
