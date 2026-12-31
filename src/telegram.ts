// Minimal Telegram Bot API client (fetch + a dedicated undici dispatcher).
//
// One TelegramClient per connection/bot. It long-polls getUpdates for inbound
// messages and sends outbound messages via sendMessage. Long polling (not
// webhooks) is used so the connector needs no public URL/TLS and works behind
// NAT — each bot keeps one outstanding getUpdates request open at a time.
//
// Networking hardening (the intermittent "fetch failed" bug):
// api.telegram.org publishes both an A (IPv4) and AAAA (IPv6) record. In some
// containers/VPSes IPv6 is *configured but unreachable*; getaddrinfo (RFC 6724)
// then returns the AAAA first, so undici's Happy Eyeballs races a dead IPv6
// attempt against the single IPv4 one and the whole fetch intermittently fails
// with `TypeError: fetch failed` (AggregateError ETIMEDOUT + ENETUNREACH). We
// pin every Telegram request to a dedicated undici Agent that forces IPv4
// (family:4 => only the A record is resolved), disables Happy Eyeballs, and
// fails a bad connect fast; transactional calls also retry transient errors.

import { Agent, type Dispatcher } from 'undici';

import {
  entitiesToMarkdown,
  isParseEntitiesError,
  toMarkdownV2,
  TELEGRAM_TEXT_LIMIT,
  type TelegramEntity,
} from './format';

const API_BASE = 'https://api.telegram.org';

// Init accepted by Node's global fetch plus undici's non-standard `dispatcher`
// (the @types/node fetch RequestInit already carries `dispatcher`, but we spell
// the type out so it is explicit and survives lib changes).
type FetchInit = RequestInit & { dispatcher?: Dispatcher };
export type FetchLike = (input: string, init?: FetchInit) => Promise<Response>;

// Tunables for the Telegram network path. Defaults are the robust path; the
// connector wires these from config.ts (env-overridable) — see loadConfig().
export interface TelegramNetOptions {
  forceIpv4: boolean;       // pin resolution to the IPv4 A record (default true)
  connectTimeoutMs: number; // fail a stalled connect fast instead of ~30s hang
  retries: number;          // extra attempts for transactional calls on transient errors
  retryBaseMs: number;      // base backoff; grows exponentially with jitter
}

export const DEFAULT_NET_OPTIONS: TelegramNetOptions = {
  forceIpv4: true,
  connectTimeoutMs: 10_000,
  retries: 3,
  retryBaseMs: 300,
};

// The undici `connect` options for the Telegram dispatcher. `family: 4` makes
// getaddrinfo return only the IPv4 A record so the unreachable IPv6 is never
// attempted; `autoSelectFamily: false` disables Happy Eyeballs entirely (belt +
// suspenders); `timeout` bounds the TCP/TLS connect. When forceIpv4 is off we
// leave family/Happy-Eyeballs at Node defaults and only bound the connect.
export function telegramConnectOptions(opts: TelegramNetOptions): Record<string, unknown> {
  if (opts.forceIpv4) {
    return { family: 4, autoSelectFamily: false, timeout: opts.connectTimeoutMs };
  }
  return { timeout: opts.connectTimeoutMs };
}

// A dedicated dispatcher for one Telegram client. Scoped (not a global
// dispatcher) so it can't affect the ADAPT SDK or STT calls. Keep-alive is
// short so a socket to a flaky path is recycled rather than reused half-open.
export function buildTelegramDispatcher(opts: TelegramNetOptions): Agent {
  return new Agent({
    connect: telegramConnectOptions(opts),
    connectTimeout: opts.connectTimeoutMs,
    keepAliveTimeout: 10_000,
    keepAliveMaxTimeout: 30_000,
    connections: 8,
  });
}

// undici/Node transport error codes worth retrying (connection-level, not HTTP).
const RETRIABLE_CODES = new Set([
  'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH',
  'EAI_AGAIN', 'EPIPE', 'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_DESTROYED',
]);

// Whether a thrown fetch error is a transient transport failure worth retrying.
// Node's global fetch wraps every transport failure as `TypeError: fetch failed`
// with the real error on `.cause`; undici's own fetch throws coded errors. HTTP
// status errors are never thrown by fetch (they come back as a Response), so a
// 4xx/5xx is *not* retried here — the caller decides. A caller-driven
// AbortError is never retried.
export function isRetriableFetchError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string; message?: string; cause?: { code?: string } };
  if (e.name === 'AbortError') return false;
  if (e.name === 'AggregateError') return true; // Happy Eyeballs all-attempts-failed
  if (e.name === 'TypeError' && /fetch failed/i.test(e.message ?? '')) return true;
  const code = e.code ?? e.cause?.code;
  return code !== undefined && RETRIABLE_CODES.has(code);
}

// Strip the bot token from a Telegram URL before it reaches a log line.
function sanitizeUrl(url: string): string {
  return url.replace(/\/bot[^/]+\//, '/bot***/');
}

// Call fetch with bounded retries + exponential backoff (jittered) on transient
// transport errors. Returns the Response for the caller to inspect status; only
// thrown network errors are retried, so an HTTP error is surfaced immediately.
export async function fetchWithRetry(
  fetchImpl: FetchLike,
  input: string,
  init: FetchInit,
  opts: Pick<TelegramNetOptions, 'retries' | 'retryBaseMs'>,
  log?: (msg: string) => void,
): Promise<Response> {
  let attempt = 0;
  for (;;) {
    try {
      return await fetchImpl(input, init);
    } catch (err) {
      if (attempt >= opts.retries || !isRetriableFetchError(err)) throw err;
      const delay = opts.retryBaseMs * 2 ** attempt + Math.floor(Math.random() * opts.retryBaseMs);
      attempt += 1;
      log?.(`${sanitizeUrl(input)} failed (${telegramErrorText((err as Error).message)}); retry ${attempt}/${opts.retries} in ${delay}ms`);
      await sleep(delay);
    }
  }
}

// One supported piece of Telegram media, distilled from the raw update into a
// transport-neutral descriptor (envelope.ts turns it into the `attachment`
// field; connector.ts downloads its bytes). `file_name`/`mime_type` are only
// what Telegram supplied — envelope.ts synthesizes the rest.
export type AttachmentKind =
  | 'photo' | 'document' | 'video' | 'audio' | 'voice' | 'video_note' | 'animation' | 'sticker';

export interface AttachmentDescriptor {
  kind: AttachmentKind;
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

// The message this one replies to (message_id + a snapshot of its text/caption,
// excerpted by envelope.ts), so an agent can see the thread of a group chat.
export interface ReplyRef {
  message_id: number;
  text?: string;
}

// Where a forwarded message originally came from. `user` carries a username;
// `hidden_user` is someone who hid their account (name only); `chat`/`channel`
// carry the source chat (channel forwards also carry the original message_id).
export interface ForwardOrigin {
  type: 'user' | 'hidden_user' | 'chat' | 'channel';
  name?: string;
  username?: string;
  message_id?: number;
}

export interface TelegramMessage {
  update_id: number;
  edited?: boolean;
  message_id: number; // per-chat Telegram message id (0 when absent — rare service messages)
  chat_id: number;
  chat_type?: string; // 'private' | 'group' | 'supergroup' | 'channel' — reported by the /id probe
  chat_username?: string; // public @username of the chat, when it has one
  thread_id?: number; // forum topic id (message_thread_id) when the chat is a forum and this is a topic message
  is_topic: boolean; // true if the message was posted inside a forum topic
  chat_title?: string; // group/channel title, used for auto-naming + bio context
  from: string; // best-effort human label of the sender
  from_id?: number; // numeric sender user id (reported by the /id probe)
  from_username?: string; // sender's public @username, when they have one
  text: string; // message text, or a media message's caption ('' when neither)
  date: number; // unix seconds
  reply_to?: ReplyRef; // the message this replies to, when any
  forwarded_from?: ForwardOrigin; // the original source, when forwarded
  attachment?: AttachmentDescriptor; // the media this message carries, when any
}

interface RawUser {
  id?: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface RawChat {
  id?: number;
  type?: string;
  title?: string;
  username?: string;
}

interface RawFile {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

interface RawForwardOrigin {
  type: string; // 'user' | 'hidden_user' | 'chat' | 'channel'
  sender_user?: RawUser;
  sender_user_name?: string;
  sender_chat?: RawChat;
  chat?: RawChat;
  message_id?: number;
}

interface RawMessage {
  message_id?: number;
  date: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  chat: { id: number; type?: string; title?: string; username?: string };
  from?: RawUser;
  text?: string;
  caption?: string;
  entities?: TelegramEntity[];
  caption_entities?: TelegramEntity[];
  reply_to_message?: {
    message_id: number;
    text?: string;
    caption?: string;
    entities?: TelegramEntity[];
    caption_entities?: TelegramEntity[];
  };
  // forward provenance — modern union (Bot API 7.0+) + legacy fields.
  forward_origin?: RawForwardOrigin;
  forward_from?: RawUser;
  forward_from_chat?: RawChat;
  forward_from_message_id?: number;
  forward_sender_name?: string;
  // media (at most one is meaningfully set; animation also shadows document).
  photo?: RawFile[];
  document?: RawFile;
  video?: RawFile;
  audio?: RawFile;
  voice?: RawFile;
  video_note?: RawFile;
  animation?: RawFile;
  sticker?: RawFile;
}

interface RawUpdate {
  update_id: number;
  message?: RawMessage;
  edited_message?: RawMessage;
  widget_query?: RawWidgetQuery;
}

// A Bot API 10.4 widget_query (https://core.telegram.org/bots/api#widgetquery).
// Only the fields the connector reads; `type` carries the query kind.
interface RawWidgetQuery {
  id?: string;
  from?: RawUser & { is_bot?: boolean };
  chat?: RawChat;
  message_id?: number;
  inline_message_id?: string;
  widget_id?: string;
  type?: { type?: string };
  data?: string;
}

// One inbound widget query, distilled. Telegram authenticates `from`, `chat` and
// `message_id`; `data` is whatever the widget's own code chose to send and is
// untrusted. `queryType` is 'data' for plain requests (wallet kinds are other values).
export interface TelegramWidgetQuery {
  update_id: number;
  id: string;
  from_id: number;
  from: string;
  chat_id?: number;
  chat_type?: string;
  message_id?: number;
  inline: boolean;
  shared: boolean;
  queryType: string;
  data: string;
}

// The outcome of a sendWidget call. `unknown` means the request may or may not
// have produced a message (transport failure, 5xx, unreadable reply): it is
// never retried, because a retry could post the widget twice.
export type WidgetSendOutcome =
  | { status: 'sent'; messageId: number }
  | { status: 'rejected'; code: number; description: string; retryAfter?: number }
  | { status: 'unknown'; description: string };

export type WidgetEditOutcome =
  | { status: 'updated'; changed: boolean }
  | { status: 'rejected'; code: number; description: string }
  | { status: 'unknown'; description: string };

// An error text that is safe to hand to an agent or a log: token-shaped text
// redacted, then cut at the first character outside a plain-description set,
// so a description that echoes the request (HTML, JSON state) is not repeated.
// Telegram's own texts ("Bad Request: INPUT_MEDIA_WIDGET_TOO_LARGE") survive.
export function telegramErrorText(s: unknown): string {
  const redacted = String(s)
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot***')
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{20,}/g, '***')
    .replace(/\s+/g, ' ');
  const safe = /^[A-Za-z0-9 _:.,()/*'-]*/.exec(redacted)![0].trimEnd();
  return (safe.length < redacted.length ? `${safe} […]` : safe).slice(0, 160);
}

export interface SendWidgetParams {
  chat_id: number | string;
  html: string;
  width?: number;
  height?: number;
  public_data?: string;
  chat_data?: string;
  caption?: string;
}

function userLabel(u?: RawUser): string | undefined {
  if (!u) return undefined;
  const name = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
  return name || u.username || (u.id !== undefined ? String(u.id) : undefined);
}

function senderLabel(m?: RawMessage): string {
  return userLabel(m?.from) ?? 'telegram';
}

function fileDesc(kind: AttachmentKind, f: RawFile): AttachmentDescriptor {
  return { kind, file_id: f.file_id, file_name: f.file_name, mime_type: f.mime_type, file_size: f.file_size };
}

// Distill the one piece of media a message carries into a descriptor (or
// undefined for a text-only message). Order matters: an animation (GIF) also
// arrives as a `document`, so it is checked first; `document` is the fallback.
// A photo arrives as an ascending-size array — the largest (last) is chosen.
export function pickAttachment(m: {
  photo?: RawFile[];
  document?: RawFile;
  video?: RawFile;
  audio?: RawFile;
  voice?: RawFile;
  video_note?: RawFile;
  animation?: RawFile;
  sticker?: RawFile;
}): AttachmentDescriptor | undefined {
  if (m.animation) return fileDesc('animation', m.animation);
  if (m.video) return fileDesc('video', m.video);
  if (m.video_note) return fileDesc('video_note', m.video_note);
  if (m.voice) return fileDesc('voice', m.voice);
  if (m.audio) return fileDesc('audio', m.audio);
  if (m.photo && m.photo.length) {
    const largest = m.photo[m.photo.length - 1];
    return { kind: 'photo', file_id: largest.file_id, file_size: largest.file_size };
  }
  if (m.sticker) return fileDesc('sticker', m.sticker);
  if (m.document) return fileDesc('document', m.document);
  return undefined;
}

// The message this one replies to, with the replied text/caption snapshot. The
// snapshot keeps its own formatting: the replied message carries its own
// entities, folded into Markdown exactly like the message body.
export function parseReply(m: {
  reply_to_message?: {
    message_id: number;
    text?: string;
    caption?: string;
    entities?: TelegramEntity[];
    caption_entities?: TelegramEntity[];
  };
}): ReplyRef | undefined {
  const r = m.reply_to_message;
  if (!r) return undefined;
  const body = r.text ?? r.caption;
  if (body === undefined) return { message_id: r.message_id };
  return { message_id: r.message_id, text: entitiesToMarkdown(body, r.entities ?? r.caption_entities) };
}

// The message text with its Telegram entities folded back into Markdown, so the
// agent reads bold/code/links/quotes instead of losing it.
export function messageMarkdown(m: {
  text?: string;
  caption?: string;
  entities?: TelegramEntity[];
  caption_entities?: TelegramEntity[];
}): string {
  const body = m.text ?? m.caption ?? '';
  if (body === '') return '';
  return entitiesToMarkdown(body, m.text !== undefined ? m.entities : m.caption_entities);
}

// The original source of a forwarded message. Prefers the modern
// `forward_origin` union and falls back to the legacy forward_* fields, so it
// works regardless of which the Bot API delivers.
export function parseForwardOrigin(m: {
  forward_origin?: RawForwardOrigin;
  forward_from?: RawUser;
  forward_from_chat?: RawChat;
  forward_from_message_id?: number;
  forward_sender_name?: string;
}): ForwardOrigin | undefined {
  const fo = m.forward_origin;
  if (fo) {
    if (fo.type === 'user') return { type: 'user', name: userLabel(fo.sender_user), username: fo.sender_user?.username };
    if (fo.type === 'hidden_user') return { type: 'hidden_user', name: fo.sender_user_name };
    if (fo.type === 'channel') return { type: 'channel', name: fo.chat?.title, username: fo.chat?.username, message_id: fo.message_id };
    if (fo.type === 'chat') return { type: 'chat', name: fo.sender_chat?.title, username: fo.sender_chat?.username };
    return undefined;
  }
  if (m.forward_from) return { type: 'user', name: userLabel(m.forward_from), username: m.forward_from.username };
  if (m.forward_from_chat) {
    const c = m.forward_from_chat;
    return { type: c.type === 'channel' ? 'channel' : 'chat', name: c.title, username: c.username, message_id: m.forward_from_message_id };
  }
  if (m.forward_sender_name) return { type: 'hidden_user', name: m.forward_sender_name };
  return undefined;
}

export class TelegramClient {
  private offset = 0;
  private aborter: AbortController | null = null;
  private stopped = false;
  private wakeOnStop: (() => void) | null = null;
  private readonly net: TelegramNetOptions;
  private readonly dispatcher: Agent;
  private readonly fetchImpl: FetchLike;

  /** The last getUpdates failure Telegram reported for this token (401/404: revoked or wrong); cleared on success. */
  private failure: { status: number; at: number } | null = null;

  constructor(
    private token: string,
    private readonly pollTimeoutSec: number,
    private readonly log: (msg: string) => void,
    net: Partial<TelegramNetOptions> = {},
    // Injectable for tests; defaults to Node's global fetch.
    fetchImpl: FetchLike = fetch as FetchLike,
  ) {
    this.net = { ...DEFAULT_NET_OPTIONS, ...net };
    this.dispatcher = buildTelegramDispatcher(this.net);
    this.fetchImpl = fetchImpl;
  }

  /** Whether this bot is receiving messages: false once Telegram rejects its token, until a poll succeeds again. */
  health(): { healthy: boolean; error?: string } {
    if (!this.failure) return { healthy: true };
    return { healthy: false, error: this.failure.status === 401 || this.failure.status === 404 ? 'token_rejected' : `http_${this.failure.status}` };
  }

  /**
   * Use a new token for the same bot (BotFather revoked or regenerated it). The running poll loop picks it up on its
   * next request: the in-flight long-poll is cut short. The update offset is kept (update ids belong to the bot).
   */
  replaceToken(token: string): void {
    this.token = token;
    this.failure = null;
    this.aborter?.abort();
  }

  private url(method: string): string {
    return `${API_BASE}/bot${this.token}/${method}`;
  }

  // Every Telegram fetch goes through here so it uses the IPv4-forced dispatcher.
  // Transactional calls set retry=true so a transient "fetch failed" is retried
  // rather than dropping a message; the getUpdates long-poll passes retry=false
  // (it runs its own backoff loop and owns the abort signal).
  private tgFetch(url: string, init: FetchInit = {}, retry = true): Promise<Response> {
    const withDispatcher: FetchInit = { ...init, dispatcher: this.dispatcher };
    if (!retry) return this.fetchImpl(url, withDispatcher);
    return fetchWithRetry(this.fetchImpl, url, withDispatcher, this.net, this.log);
  }

  // Validate the token and return the bot's @username (throws on a bad token).
  async getMe(): Promise<{ id: number; username: string }> {
    const resp = await this.tgFetch(this.url('getMe'));
    const body = (await resp.json()) as { ok: boolean; result?: { id: number; username: string }; description?: string };
    if (!body.ok || !body.result) {
      throw new Error(`getMe failed: ${body.description ?? `HTTP ${resp.status}`}`);
    }
    return { id: body.result.id, username: body.result.username };
  }

  // The bot's view of a chat (it must be a member): its type and title. Proves the bot can reach the chat, nothing
  // about who sent its id.
  async getChat(chatId: number | string): Promise<{ id: string; type: string; title: string }> {
    const resp = await this.tgFetch(this.url('getChat') + `?chat_id=${encodeURIComponent(String(chatId))}`);
    const body = (await resp.json()) as { ok: boolean; result?: { id: number; type: string; title?: string; first_name?: string; last_name?: string }; description?: string };
    if (!body.ok || !body.result) throw new Error(`getChat failed: ${body.description ?? `HTTP ${resp.status}`}`);
    const r = body.result;
    return { id: String(r.id), type: r.type, title: r.title ?? [r.first_name, r.last_name].filter(Boolean).join(' ') };
  }

  // Deliver text to a chat, optionally into a specific forum topic. Passing a
  // threadId routes the reply back into the same topic it came from; omitting it
  // posts to the chat's General/main thread. Returns every posted message id so
  // callers can map an ours wire id back to Telegram.
  async sendMessage(
    chatId: number | string,
    text: string,
    threadId?: number | string,
    opts: { replyToMessageId?: number; markdown?: boolean } = {},
  ): Promise<number[]> {
    const thread = threadId === undefined || threadId === '' ? undefined : Number(threadId);
    const pieces = opts.markdown ? splitForMarkdownV2(text) : chunkText(text, 4000);
    const ids: number[] = [];
    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i];
      const replyTo = i === 0 ? opts.replyToMessageId : undefined;
      if (opts.markdown) {
        try {
          ids.push(await this.postMessage(chatId, toMarkdownV2(piece), thread, replyTo, 'MarkdownV2'));
          continue;
        } catch (err) {
          if (!isParseEntitiesError(err)) throw err;
          this.log(`markdown rejected, resending as plain text: ${String(err)}`);
        }
      }
      ids.push(await this.postMessage(chatId, piece, thread, replyTo, undefined));
    }
    return ids;
  }

  private async postMessage(
    chatId: number | string,
    text: string,
    thread: number | undefined,
    replyToMessageId: number | undefined,
    parseMode: 'MarkdownV2' | undefined,
  ): Promise<number> {
    const resp = await this.tgFetch(this.url('sendMessage'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        ...(thread !== undefined ? { message_thread_id: thread } : {}),
        ...(parseMode ? { parse_mode: parseMode } : {}),
        ...(replyToMessageId !== undefined
          ? { reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: true } }
          : {}),
      }),
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`sendMessage failed (HTTP ${resp.status}): ${body}`);
    }
    const parsed = (await resp.json().catch(() => null)) as { result?: { message_id?: number } } | null;
    return parsed?.result?.message_id ?? 0;
  }

  // Send a static widget with queries allowed (Bot API 10.4 sendWidget). The
  // request is made exactly once — no transport retry — and the reply is
  // classified so the caller can tell "not sent" from "maybe sent".
  async sendWidget(p: SendWidgetParams): Promise<WidgetSendOutcome> {
    let resp: Response;
    try {
      resp = await this.tgFetch(this.url('sendWidget'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...p, allow_queries: true }),
      }, false);
    } catch (err) {
      return { status: 'unknown', description: telegramErrorText(`transport error: ${(err as Error)?.message ?? String(err)}`) };
    }
    const body = (await resp.json().catch(() => null)) as {
      ok?: boolean; result?: { message_id?: number }; error_code?: number; description?: string;
      parameters?: { retry_after?: number };
    } | null;
    if (resp.ok && body?.ok === true && Number.isSafeInteger(body.result?.message_id) && body.result!.message_id! > 0) {
      return { status: 'sent', messageId: body.result!.message_id! };
    }
    // A 4xx with Telegram's own error object is a definite refusal: nothing was posted.
    if (resp.status >= 400 && resp.status < 500 && body && body.ok === false) {
      return {
        status: 'rejected',
        code: body.error_code ?? resp.status,
        description: telegramErrorText(body.description ?? `HTTP ${resp.status}`),
        ...(body.parameters?.retry_after !== undefined ? { retryAfter: body.parameters.retry_after } : {}),
      };
    }
    return { status: 'unknown', description: telegramErrorText(`HTTP ${resp.status}${body?.description ? `: ${body.description}` : ''}`) };
  }

  // Answer a widget query (Bot API 10.4 answerWidgetQuery). Must happen within
  // 15 s of the tap; throws on any refusal (e.g. "query is too old").
  async answerWidgetQuery(queryId: string, data?: string): Promise<void> {
    const r = await this.callWidgetMethod('answerWidgetQuery', { widget_query_id: queryId, ...(data !== undefined ? { data } : {}) });
    if (r.status !== 'ok') throw new Error(`answerWidgetQuery ${r.status}: ${r.description}`);
  }

  // Replace a widget's chat and/or public state (Bot API 10.4
  // editMessageWidgetData). Setting state is idempotent, so transport errors
  // are retried; what is still ambiguous afterwards is reported as `unknown`.
  async editMessageWidgetData(
    chatId: number | string,
    messageId: number,
    state: { chat_data?: string; public_data?: string },
  ): Promise<WidgetEditOutcome> {
    const r = await this.callWidgetMethod('editMessageWidgetData', { chat_id: chatId, message_id: messageId, ...state });
    if (r.status === 'ok') return { status: 'updated', changed: true };
    if (r.status === 'rejected' && /message is not modified/i.test(r.description)) return { status: 'updated', changed: false };
    return r;
  }

  private async callWidgetMethod(method: string, payload: Record<string, unknown>): Promise<
    | { status: 'ok' }
    | { status: 'rejected'; code: number; description: string }
    | { status: 'unknown'; description: string }
  > {
    let resp: Response;
    try {
      resp = await this.tgFetch(this.url(method), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      return { status: 'unknown', description: telegramErrorText(`transport error: ${(err as Error)?.message ?? String(err)}`) };
    }
    const body = (await resp.json().catch(() => null)) as { ok?: boolean; result?: unknown; error_code?: number; description?: string } | null;
    // Both methods return exactly `true` on success; anything else is not proof.
    if (resp.ok && body?.ok === true && body.result === true) return { status: 'ok' };
    if (resp.status >= 400 && resp.status < 500 && body && body.ok === false) {
      return { status: 'rejected', code: body.error_code ?? resp.status, description: telegramErrorText(body.description ?? `HTTP ${resp.status}`) };
    }
    return { status: 'unknown', description: telegramErrorText(`HTTP ${resp.status}${body?.description ? `: ${body.description}` : ''}`) };
  }

  async setMyCommands(commands: { command: string; description: string }[]): Promise<void> {
    const resp = await this.tgFetch(this.url('setMyCommands'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commands }),
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`setMyCommands failed (HTTP ${resp.status}): ${body}`);
    }
    const parsed = (await resp.json().catch(() => null)) as { ok?: boolean; description?: string } | null;
    if (parsed && parsed.ok === false) {
      throw new Error(`setMyCommands failed: ${parsed.description ?? 'unknown error'}`);
    }
  }

  async setMessageReaction(chatId: number | string, messageId: number, emoji: string | null): Promise<void> {
    const resp = await this.tgFetch(this.url('setMessageReaction'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: messageId,
        reaction: emoji ? [{ type: 'emoji', emoji }] : [],
      }),
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`setMessageReaction failed (HTTP ${resp.status}): ${body}`);
    }
  }

  // Deliver a file to a chat as a document — preserves the original filename and
  // works for any media type; photos arrive uncompressed. Optionally sends into
  // a forum topic. Multipart/form-data, so
  // we let fetch set the Content-Type boundary (do not set it ourselves).
  async sendDocument(
    chatId: number | string,
    bytes: Buffer,
    filename: string,
    mime: string | undefined,
    threadId?: number | string,
    opts: { replyToMessageId?: number } = {},
  ): Promise<number> {
    const thread = threadId === undefined || threadId === '' ? undefined : Number(threadId);
    const form = new FormData();
    form.set('chat_id', String(chatId));
    if (thread !== undefined) form.set('message_thread_id', String(thread));
    if (opts.replyToMessageId !== undefined) {
      form.set('reply_parameters', JSON.stringify({
        message_id: opts.replyToMessageId,
        allow_sending_without_reply: true,
      }));
    }
    // Copy into a fresh Uint8Array: a Buffer is typed ArrayBufferLike (possibly
    // SharedArrayBuffer-backed) which is not a valid BlobPart; the copy is a plain
    // ArrayBuffer-backed view and preserves the bytes exactly.
    const blob = new Blob([new Uint8Array(bytes)], mime ? { type: mime } : {});
    form.set('document', blob, filename);
    const resp = await this.tgFetch(this.url('sendDocument'), { method: 'POST', body: form });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`sendDocument failed (HTTP ${resp.status}): ${body}`);
    }
    const parsed = (await resp.json().catch(() => null)) as { result?: { message_id?: number } } | null;
    return parsed?.result?.message_id ?? 0;
  }

  // Resolve a file_id to its temporary download path (and size, when Telegram
  // reports it). getFile is required before a media file can be fetched.
  async getFile(fileId: string): Promise<{ filePath: string; fileSize?: number }> {
    const resp = await this.tgFetch(this.url('getFile'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_id: fileId }),
    });
    const body = (await resp.json()) as { ok: boolean; result?: { file_path?: string; file_size?: number }; description?: string };
    if (!body.ok || !body.result?.file_path) {
      throw new Error(`getFile failed: ${body.description ?? `HTTP ${resp.status}`}`);
    }
    return { filePath: body.result.file_path, fileSize: body.result.file_size };
  }

  // Download a media file's bytes (getFile → fetch the file endpoint). Throws on
  // any API/transport error; the caller decides how to degrade. Telegram's own
  // bot-API download limit is 20 MB — the connector's configured cap is applied
  // by the caller, not here.
  async downloadFile(fileId: string): Promise<Buffer> {
    const { filePath } = await this.getFile(fileId);
    const resp = await this.tgFetch(`${API_BASE}/file/bot${this.token}/${filePath}`);
    if (!resp.ok) {
      throw new Error(`file download failed: HTTP ${resp.status}`);
    }
    return Buffer.from(await resp.arrayBuffer());
  }

  // Long-poll loop. Calls `onMessage` for every inbound text message (and
  // `onWidgetQuery`, when given, for every widget_query) until stop() is
  // called. Network errors are logged and retried with a short backoff so a
  // transient outage never kills the bridge.
  //
  // With a widget handler, messages are handled one at a time, in order, on a
  // queue the poll does not wait for, so a slow message (a download,
  // speech-to-text) does not hold back the widget queries fetched meanwhile,
  // which must be answered within Telegram's 15 s; queries run concurrently.
  // This is prompt, not guaranteed: see the 100-update window below.
  //
  // Telegram treats every update below the getUpdates `offset` as confirmed
  // and never sends it again, so the offset sent is never past the oldest
  // message that has not finished: an unfinished message is redelivered after
  // a stop or a crash, exactly as before. Updates that come back again in the
  // meantime are recognized by update_id and skipped; while a message is
  // still running, the poll paces itself (about once a second) instead of
  // spinning on those repeats. getUpdates returns at most 100 updates, so
  // while a message runs only the 99 after it are seen; a query further back
  // waits and may miss its deadline (it is then dropped, never forwarded).
  // stop() lets the running handlers finish and starts no queued message
  // (those stay unconfirmed).
  async poll(
    onMessage: (m: TelegramMessage) => Promise<void> | void,
    onWidgetQuery?: (q: TelegramWidgetQuery) => Promise<void> | void,
  ): Promise<void> {
    this.stopped = false;
    let messages: Promise<void> = Promise.resolve();
    const unfinished = new Set<number>(); // update_ids of queued or running messages
    const dispatched = new Set<number>(); // update_ids handed out at or above the confirmed offset
    const queries = new Set<Promise<void>>();
    const stopping = new Promise<void>((resolve) => { this.wakeOnStop = resolve; });
    while (!this.stopped) {
      this.aborter = new AbortController();
      const timer = setTimeout(() => this.aborter?.abort(), (this.pollTimeoutSec + 10) * 1000);
      const confirm = unfinished.size ? Math.min(...unfinished) : this.offset;
      for (const id of dispatched) if (id < confirm) dispatched.delete(id);
      try {
        const resp = await this.tgFetch(this.url('getUpdates'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            offset: confirm,
            timeout: this.pollTimeoutSec,
            allowed_updates: onWidgetQuery ? ['message', 'edited_message', 'widget_query'] : ['message', 'edited_message'],
          }),
          signal: this.aborter.signal,
        }, false);
        clearTimeout(timer);
        if (!resp.ok) {
          // Only a rejected token makes the bot unhealthy; other failures are transient.
          if (resp.status === 401 || resp.status === 404) this.failure = { status: resp.status, at: Date.now() };
          this.log(`getUpdates HTTP ${resp.status}; backing off`);
          await sleep(3000);
          continue;
        }
        this.failure = null;
        const body = (await resp.json()) as { ok: boolean; result?: RawUpdate[]; description?: string };
        if (!body.ok || !body.result) {
          this.log(`getUpdates not ok: ${body.description ?? 'unknown'}; backing off`);
          await sleep(3000);
          continue;
        }
        let fresh = 0;
        for (const u of body.result) {
          if (this.stopped) break;
          this.offset = Math.max(this.offset, u.update_id + 1);
          if (dispatched.has(u.update_id)) continue; // a repeat while an older message runs
          dispatched.add(u.update_id);
          fresh += 1;
          if (u.widget_query && onWidgetQuery) {
            const q = parseWidgetQuery(u.update_id, u.widget_query);
            if (!q) continue;
            let run!: Promise<void>;
            run = (async () => {
              await null; // let `run` be registered before the handler starts
              try {
                await onWidgetQuery(q);
              } catch (err) {
                this.log(`onWidgetQuery handler failed: ${String(err)}`);
              } finally {
                queries.delete(run);
              }
            })();
            queries.add(run);
            continue;
          }
          const m = u.message ?? u.edited_message;
          if (!m) continue;
          const attachment = pickAttachment(m);
          // Forward a message with text, a caption, OR media — drop only the
          // truly empty (service messages, edits we did not subscribe to).
          if (typeof m.text !== 'string' && typeof m.caption !== 'string' && !attachment) continue;
          const message: TelegramMessage = {
            update_id: u.update_id,
            ...(u.edited_message && !u.message ? { edited: true } : {}),
            message_id: m.message_id ?? 0,
            chat_id: m.chat.id,
            chat_type: m.chat.type,
            chat_username: m.chat.username,
            thread_id: m.is_topic_message ? m.message_thread_id : undefined,
            is_topic: m.is_topic_message === true,
            chat_title: m.chat.title,
            from: senderLabel(m),
            from_id: m.from?.id,
            from_username: m.from?.username,
            text: messageMarkdown(m),
            date: m.date,
            reply_to: parseReply(m),
            forwarded_from: parseForwardOrigin(m),
            attachment,
          };
          unfinished.add(u.update_id);
          messages = messages.then(async () => {
            if (this.stopped) return; // stays unconfirmed: Telegram redelivers it
            try {
              await onMessage(message);
            } catch (err) {
              this.log(`onMessage handler failed: ${String(err)}`);
            }
            unfinished.delete(message.update_id);
          });
        }
        // Without widget queries, keep the old pacing: one batch at a time.
        if (!onWidgetQuery) await messages;
        // Bounded: past MAX_QUEUED_MESSAGES unfinished messages or
        // MAX_INFLIGHT_QUERIES queries the poll waits before fetching more.
        // Wait only on work that is actually pending (a settled promise in the
        // race would spin without ever yielding to timers or I/O), or on stop().
        while (!this.stopped && (unfinished.size > MAX_QUEUED_MESSAGES || queries.size > MAX_INFLIGHT_QUERIES)) {
          const pending: Promise<unknown>[] = [stopping];
          if (unfinished.size > MAX_QUEUED_MESSAGES) pending.push(messages);
          if (queries.size > MAX_INFLIGHT_QUERIES) pending.push(...queries);
          await Promise.race(pending);
        }
        // Only repeats came back because a message is still running: pace.
        if (!this.stopped && fresh === 0 && unfinished.size > 0) {
          await Promise.race([messages, stopping, sleep(REPEAT_PACE_MS)]);
        }
      } catch (err) {
        clearTimeout(timer);
        if (this.stopped) break;
        // AbortError on our own timeout is expected when no updates arrive.
        const name = (err as { name?: string })?.name;
        if (name !== 'AbortError') {
          this.log(`getUpdates error: ${String(err)}; backing off`);
          await sleep(3000);
        }
      } finally {
        this.aborter = null;
      }
    }
    this.wakeOnStop = null;
    await messages;
    await Promise.all(queries);
    // A later poll() must not confirm what this one left unhandled.
    if (unfinished.size) this.offset = Math.min(...unfinished);
  }

  stop(): void {
    this.stopped = true;
    this.aborter?.abort();
    this.wakeOnStop?.();
  }
}

export function parseWidgetQuery(updateId: number, q: RawWidgetQuery): TelegramWidgetQuery | null {
  if (typeof q.id !== 'string' || !q.id || typeof q.from?.id !== 'number' || typeof q.data !== 'string') return null;
  return {
    update_id: updateId,
    id: q.id,
    from_id: q.from.id,
    from: userLabel(q.from) ?? 'telegram',
    chat_id: typeof q.chat?.id === 'number' ? q.chat.id : undefined,
    chat_type: q.chat?.type,
    message_id: typeof q.message_id === 'number' ? q.message_id : undefined,
    inline: typeof q.inline_message_id === 'string',
    shared: typeof q.widget_id === 'string',
    queryType: String(q.type?.type ?? ''),
    data: q.data,
  };
}

// A cut at UTF-16 index `i` that does not split a surrogate pair (an emoji or other astral character): moved one
// unit back when it would fall between the pair's halves.
function safeCut(text: string, i: number): number {
  if (i <= 0 || i >= text.length) return i;
  const hi = text.charCodeAt(i - 1), lo = text.charCodeAt(i);
  return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff && i > 1 ? i - 1 : i;
}

// Plain text in pieces of at most `size` UTF-16 units, never splitting a character; the pieces join back to `text`.
export function chunkText(text: string, size: number): string[] {
  if (text.length <= size) return [text];
  const out: string[] = [];
  for (let i = 0; i < text.length;) {
    const end = safeCut(text, Math.min(i + size, text.length));
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

// Split the Markdown source so each rendered MarkdownV2 piece fits Telegram.
// Keeping source pieces is what makes the plain-text fallback exact.
export function splitForMarkdownV2(text: string, limit = TELEGRAM_TEXT_LIMIT): string[] {
  if (toMarkdownV2(text).length <= limit) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > 0 && toMarkdownV2(rest).length > limit) {
    let lo = 1;
    let hi = rest.length;
    let fit = 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (toMarkdownV2(rest.slice(0, mid)).length <= limit) { fit = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    // A preferred cut keeps its newline or space at the end of the piece, so it must lie strictly before `fit`;
    // it is used only when that piece still fits once rendered.
    const nl = rest.lastIndexOf('\n', fit - 1);
    const sp = rest.lastIndexOf(' ', fit - 1);
    const preferred = nl > fit / 2 ? nl + 1 : sp > fit / 2 ? sp + 1 : 0;
    const cut = preferred && toMarkdownV2(rest.slice(0, preferred)).length <= limit ? preferred : safeCut(rest, fit);
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

// Backpressure for poll(): how far message handling may fall behind, and how
// many widget queries may be in flight, before the poll stops fetching.
const MAX_QUEUED_MESSAGES = 200;
const MAX_INFLIGHT_QUERIES = 64;
const REPEAT_PACE_MS = 1000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
