/** A status can only go to the exact private Assistant pairing selected in Settings. */
export async function sendStatus(body: Record<string, unknown>, route: {
  revision: string;
  chatType?: string;
  target?: { kind: string; id: string };
  connectedBy?: { verified: boolean };
  send(text: string): Promise<unknown>;
} | undefined) {
  if (!route || route.revision !== body.expectedRevision || route.chatType !== 'private'
    || !route.connectedBy?.verified || route.target?.kind !== 'agent' || route.target.id !== 'Assistant')
    return 'assistant_disconnected';
  if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000) return 'invalid_status';
  try { await route.send(body.text); }
  catch { return 'telegram_delivery_failed'; }
  return null;
}
