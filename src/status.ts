/** A status can only go to the exact private Assistant pairing selected in Settings. */
export async function sendStatus(body: Record<string, unknown>, route: {
  revision: string;
  chatType?: string;
  target?: { kind: string; id: string };
  connectedBy?: { verified: boolean };
  send(text: string): Promise<number[]>;
} | undefined) {
  if (!route || route.revision !== body.expectedRevision || route.chatType !== 'private'
    || !route.connectedBy?.verified || route.target?.kind !== 'agent' || route.target.id !== 'Assistant')
    return 'assistant_disconnected';
  if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000) return 'invalid_status';
  try {
    const ids = await route.send(body.text);
    // A missing Telegram receipt does not establish whether the chat received the message.
    if (!Array.isArray(ids) || !ids.length || !ids.every(id => Number.isSafeInteger(id) && id > 0))
      return 'telegram_delivery_unknown';
  }
  catch { return 'telegram_delivery_failed'; }
  return null;
}
