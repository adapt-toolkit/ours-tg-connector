// The inbound message envelope: the JSON body the connector forwards to the
// agent over ::a2a_messaging::send_message. It wraps the user's text with
// structured metadata (sender / chat / reply / forward) and, for a media
// message, a descriptor of the file under `attachment`.
//
// envelope v2 (core 3.1): the file BYTES no longer ride the `text` field as
// base64 — they travel on the file channel via ::a2a_messaging::send_file. The
// envelope's `attachment` block carries only metadata plus the file's `wire_id`
// (under `transport: 'send_file'`), so the agent correlates the separately-
// arriving file (its on_file_received) to this message. The `v` field versions
// the shape; v1 (base64 inline) is superseded.
//
// Pure: message (+ optionally the resolved attachment outcome + the send_file
// wire_id) → string. No network, no disk — so the JSON shaping is unit-tested in
// isolation. Absent optional fields are left `undefined`,
// which JSON.stringify drops, keeping the envelope compact.

import type { TelegramMessage, AttachmentDescriptor } from './telegram';

export const ENVELOPE_VERSION = 2;
export type PayloadMode = 'envelope' | 'plain';
// ours-mcp classifies voice messages by this exact MIME parameter. Telegram's
// semantic attachment kind is authoritative here: plain audio/ogg files must
// remain ordinary audio, while every forwarded `kind: voice` file carries the
// marker on both the file channel and the correlated envelope metadata.
export const VOICE_MESSAGE_MIME = 'audio/ogg; x-ours-kind=voice-message';

// The outcome of trying to fetch a media message's bytes. The connector
// produces this (network) and hands it to buildEnvelope (pure).
export type ResolvedAttachment =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: 'too_large' | 'error'; detail: string };

// The outcome of a speech-to-text attempt on a voice/audio attachment. The
// connector produces this (network, src/stt.ts) and hands it to buildEnvelope
// (pure). Additive to the v:2 envelope — absent when STT was not attempted.
export interface TranscriptionResult {
  status: 'ok' | 'error';
  text?: string;   // the transcript (present on ok)
  engine?: string; // best-effort provider label
  model?: string;
  lang?: string;   // only if the provider returned it
  error?: string;  // present on status:'error'
}

// How far we excerpt the replied-to message's text into reply_to.text.
const REPLY_EXCERPT_MAX = 200;

// Per-kind filename extension + mime, used when Telegram supplies neither
// (always for photos/voice/stickers; usually present for documents).
const KIND_DEFAULTS: Record<string, { ext: string; mime: string }> = {
  photo: { ext: 'jpg', mime: 'image/jpeg' },
  document: { ext: 'bin', mime: 'application/octet-stream' },
  video: { ext: 'mp4', mime: 'video/mp4' },
  audio: { ext: 'mp3', mime: 'audio/mpeg' },
  voice: { ext: 'ogg', mime: 'audio/ogg' },
  video_note: { ext: 'mp4', mime: 'video/mp4' },
  animation: { ext: 'mp4', mime: 'video/mp4' },
  sticker: { ext: 'webp', mime: 'image/webp' },
};

function isoDate(unixSec: number): string {
  return new Date(unixSec * 1000).toISOString();
}

function excerpt(text: string): string {
  return text.length <= REPLY_EXCERPT_MAX ? text : `${text.slice(0, REPLY_EXCERPT_MAX)}…`;
}

function buildReply(m: TelegramMessage): Record<string, unknown> | undefined {
  if (!m.reply_to) return undefined;
  const { message_id, text } = m.reply_to;
  return { message_id, text: text === undefined ? undefined : excerpt(text) };
}

// Synthesize the filename + mime for a media descriptor, identical to what
// connector.ts passes to send_file — so the envelope's attachment block and the
// file the agent receives agree. Telegram's own values win; otherwise per-kind
// defaults fill in (photos/voice/etc. never carry a name).
export function attachmentMeta(d: AttachmentDescriptor, messageId: number): { filename: string; mime: string } {
  if (d.kind === 'voice') {
    // Bot API voice notes are OGG/Opus and do not have an original filename.
    // Ignore malformed/untrusted extra filename or MIME fields on this semantic
    // kind so the receiver always gets a path-safe .ogg and the exact marker.
    const id = Number.isSafeInteger(messageId) && messageId >= 0 ? String(messageId) : 'unknown';
    return { filename: `voice_${id}.ogg`, mime: VOICE_MESSAGE_MIME };
  }
  const defaults = KIND_DEFAULTS[d.kind] ?? KIND_DEFAULTS.document;
  return {
    filename: d.file_name ?? `${d.kind}_${messageId}.${defaults.ext}`,
    mime: d.mime_type ?? defaults.mime,
  };
}

// Why the file channel did not deliver an attachment the connector DID obtain.
// `error` is what the agent reads; the typed fields are carried only for a
// refusal the daemon typed, so the agent can tell an Ours network size limit
// apart from a Telegram-side limit (`omitted`) or an ordinary failure.
export interface FileSendFailure {
  error: string;
  error_code?: 'FILE_TOO_LARGE';
  bytes?: number;
  envelope_bytes?: number;
  limit?: number;
}

/**
 * Map a send_file failure to what the agent is told. FILE_TOO_LARGE is the
 * daemon's NETWORK transfer budget (a same-daemon recipient has none), so it is
 * named as such, with the daemon's own figures — never collapsed into a generic
 * failure, and never presented as a Telegram or universal file-size limit.
 */
export function describeFileSendFailure(err: unknown): FileSendFailure {
  const e = err as { code?: unknown; details?: Record<string, unknown> } | null;
  if (e && e.code === 'FILE_TOO_LARGE' && e.details) {
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const bytes = num(e.details.bytes);
    const envelopeBytes = num(e.details.envelopeBytes);
    const limit = num(e.details.limit);
    return {
      error: `file not sent: too large for an Ours network transfer (${bytes ?? '?'} bytes; ` +
        `${envelopeBytes ?? '?'}-byte envelope over the ${limit ?? '?'}-byte network transfer limit)`,
      error_code: 'FILE_TOO_LARGE',
      ...(bytes !== undefined ? { bytes } : {}),
      ...(envelopeBytes !== undefined ? { envelope_bytes: envelopeBytes } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  }
  return { error: 'file transfer failed' };
}

function buildAttachment(
  m: TelegramMessage,
  resolved?: ResolvedAttachment,
  fileWireId?: string,
  fileFailure?: FileSendFailure,
): Record<string, unknown> | undefined {
  const d = m.attachment;
  if (!d) return undefined;
  const { filename, mime } = attachmentMeta(d, m.message_id);
  const base = { kind: d.kind, filename, mime, size: d.file_size };
  if (resolved?.ok) {
    if (!fileWireId) {
      // send_file failed (or never returned a usable id): keep the metadata but
      // do not claim a transport/correlation that the receiver cannot resolve.
      return { ...base, size: d.file_size ?? resolved.bytes.length, ...(fileFailure ?? { error: 'file transfer failed' }) };
    }
    // Bytes travel via send_file; the envelope only points at them by wire_id.
    return { ...base, size: d.file_size ?? resolved.bytes.length, transport: 'send_file', wire_id: fileWireId };
  }
  if (resolved && !resolved.ok) {
    return resolved.reason === 'too_large'
      ? { ...base, omitted: resolved.detail }
      : { ...base, error: resolved.detail };
  }
  // Descriptor present but nothing was resolved — should not happen, but never
  // claim bytes we do not have.
  return { ...base, error: 'attachment not resolved' };
}

// Build the JSON envelope for one inbound Telegram message. `resolved` is the
// attachment fetch outcome; `fileWireId` is the wire_id returned by send_file
// when the bytes were sent on the file channel (present only on a successful
// transfer). `transcription` is an optional STT result: on a successful
// transcription of a caption-less message (always true for voice notes) its
// text folds into the top-level `text`, so a bridged agent reads a spoken
// message as ordinary text with zero agent-side changes.
export function buildEnvelope(
  m: TelegramMessage,
  resolved?: ResolvedAttachment,
  fileWireId?: string,
  transcription?: TranscriptionResult,
  fileFailure?: FileSendFailure,
): string {
  const transcribed = transcription?.status === 'ok' && typeof transcription.text === 'string';
  // Voice notes have no caption (m.text === ''); only then does the transcript
  // become text — this protects a captioned audio file from being overwritten.
  const text = transcribed && m.text === '' ? (transcription!.text as string) : m.text;
  // Audio bytes are only announced when they were actually sent: the connector
  // omits `resolved` to deliver a text-only transcript (no attachment block).
  const attachment = resolved ? buildAttachment(m, resolved, fileWireId, fileFailure) : undefined;
  const envelope = {
    v: ENVELOPE_VERSION,
    source: 'telegram',
    update_id: m.update_id,
    edited: m.edited === true,
    message_id: m.message_id,
    date: isoDate(m.date),
    from: { id: m.from_id, name: m.from, username: m.from_username },
    chat: {
      id: m.chat_id,
      type: m.chat_type,
      title: m.chat_title,
      username: m.chat_username,
      thread_id: m.thread_id,
    },
    reply_to: buildReply(m),
    forwarded_from: m.forwarded_from,
    text,
    attachment,
    transcription: transcription ?? undefined,
  };
  return JSON.stringify(envelope);
}

// Plain routes are intended for one-to-one chats where the route identity is
// already the sender/chat boundary. Text is forwarded byte-for-byte, while
// attachments continue to use the core file channel. A caption-less attachment
// therefore needs no companion text message; in particular, a voice note is
// delivered only as its x-ours-kind=voice-message file so the receiving daemon
// can invoke its native transcription path.
export function buildPlainPayload(
  m: TelegramMessage,
  resolved?: ResolvedAttachment,
  fileWireId?: string,
  transcription?: TranscriptionResult,
  fileFailure?: FileSendFailure,
): string | undefined {
  const transcribed = transcription?.status === 'ok' && typeof transcription.text === 'string';
  const text = transcribed && m.text === '' ? (transcription!.text as string) : m.text;
  const lost = m.attachment && resolved?.ok && !fileWireId
    ? `[Telegram ${m.attachment.kind} unavailable: ${fileFailure?.error ?? 'file transfer failed'}]`
    : undefined;
  // A file send that was ATTEMPTED and failed is reported even under a caption:
  // otherwise the caption alone arrives and the agent never learns of the file.
  // (No failure means no attempt — e.g. a transcribed voice note whose audio is
  // deliberately not forwarded — and the text stands alone, as before.)
  if (text !== '') return lost && fileFailure ? `${text}\n${lost}` : text;
  if (m.attachment && resolved && !resolved.ok) {
    const status = resolved.reason === 'too_large' ? 'omitted' : 'unavailable';
    return `[Telegram ${m.attachment.kind} ${status}: ${resolved.detail}]`;
  }
  return lost;
}
