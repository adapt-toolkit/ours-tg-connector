// One-time pairing: connect a Telegram chat (or forum topic) to an agent or session without pasting ids.
//
//   App (authenticated, through Fleet) ──POST /pairings──▶ code (single use, expires)
//   Telegram: /start <code> (DM deep link) or /connect@Bot <code> (group) ──▶ OBSERVED (no route yet)
//   App shows bot / chat / topic / sender ──POST /pairings/<code>/confirm──▶ route created (or replaced)
//
// The Telegram message only records what was observed. It never creates a route, never forwards to the agent and
// never confers authority: the sender is recorded as "connected by", nothing more. The authenticated App
// confirmation is the only step that binds. A pasted `/id_json` result goes through the same confirmation and is
// marked unverified (it authenticates no one).
//
// Codes are 16 random base32 characters (80 bits), bound to one bot and one target, single use, and expire after ten
// minutes. Wrong codes are counted per chat: after a few in a short window that chat's codes are ignored for a while.

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';

export const PAIRING_TTL_MS = 10 * 60_000;
export const MAX_FAILED_ATTEMPTS = 5;
export const ATTEMPT_WINDOW_MS = 10 * 60_000;
const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'; // no 0/O, 1/I/L, U
export const PAIRING_CODE_RE = /^[A-Z2-9]{16}$/;

/** Where a paired chat will deliver: an Ours identity on this daemon (an agent or a native session's participant). */
export interface PairingTarget { kind: 'agent' | 'session'; id: string; peerCid: string; peerAgentId: string; label: string }
export interface ObservedChat {
  chatId: string; threadId: string; chatType: string; chatTitle: string;
  /** The Telegram user who sent the code: shown as "connected by", never an authority. */
  sender: { id: string; label: string };
  /** False for a pasted /id_json result: nothing about it was seen by this bot from that sender. */
  verified: boolean;
}
export type PairingState = 'pending' | 'observed' | 'connected' | 'cancelled' | 'expired';
export interface Pairing {
  code: string; botName: string; target: PairingTarget; state: PairingState;
  createdAt: number; expiresAt: number; observed?: ObservedChat; route?: string;
}

export function newPairingCode(random: (n: number) => Buffer = randomBytes): string {
  const bytes = random(16);
  return [...bytes].map(byte => ALPHABET[byte % ALPHABET.length]).join('');
}

/** The deep link and commands a person uses to send a code to the bot. */
export function pairingInstructions(code: string, botUsername: string): { deepLink: string; privateCommand: string; groupCommand: string } {
  return {
    deepLink: botUsername ? `https://t.me/${botUsername}?start=${code}` : '',
    privateCommand: `/start ${code}`,
    groupCommand: botUsername ? `/connect@${botUsername} ${code}` : `/connect ${code}`,
  };
}

/**
 * The code a message carries for THIS bot: `/connect <code>` or `/connect@<bot> <code>`, or `/start <code>` (what a
 * deep link sends in a private chat). Undefined for anything else, including a command addressed to another bot.
 */
export function pairingCodeIn(text: string, botUsername: string): string | undefined {
  const [command, argument, ...rest] = text.trim().split(/\s+/);
  if (rest.length || !argument) return undefined;
  const match = /^\/(connect|start)(?:@([A-Za-z0-9_]+))?$/i.exec(command ?? '');
  if (!match) return undefined;
  if (match[2] && botUsername && match[2].toLowerCase() !== botUsername.toLowerCase()) return undefined;
  const code = argument.toUpperCase();
  return PAIRING_CODE_RE.test(code) ? code : undefined;
}

/** The structured discovery reply (`/id_json`), versioned. Identifiers only; it proves nothing about its sender. */
export interface IdJson {
  v: 1; bot: { username: string };
  chat: { id: string; type: string; title: string };
  topic: { id: string } | null;
  sender: { id: string; label: string } | null;
}
const ID_JSON_RE = /^\/id_json(?:@([A-Za-z0-9_]+))?$/i;
export function isIdJsonCommand(text: string, botUsername: string): boolean {
  const match = ID_JSON_RE.exec(text.trim().split(/\s+/)[0] ?? '');
  if (!match) return false;
  return !match[1] || !botUsername || match[1].toLowerCase() === botUsername.toLowerCase();
}
export function parseIdJson(text: string): IdJson | undefined {
  let value: any;
  try { value = JSON.parse(text); } catch { return undefined; }
  const id = (x: unknown) => (typeof x === 'string' || typeof x === 'number') && /^-?\d{1,20}$/.test(String(x)) ? String(x) : undefined;
  if (value?.v !== 1 || typeof value.bot?.username !== 'string' || !id(value.chat?.id)) return undefined;
  return {
    v: 1, bot: { username: value.bot.username },
    chat: { id: id(value.chat.id)!, type: String(value.chat.type ?? ''), title: String(value.chat.title ?? '').slice(0, 200) },
    topic: value.topic && id(value.topic.id) ? { id: id(value.topic.id)! } : null,
    sender: value.sender && id(value.sender.id) ? { id: id(value.sender.id)!, label: String(value.sender.label ?? '').slice(0, 200) } : null,
  };
}

/** Pairings and per-chat failed attempts, persisted privately in the connector's state directory. */
export class PairingStore {
  private pairings = new Map<string, Pairing>();
  private confirming = new Set<Pairing>();
  private failures = new Map<string, number[]>();
  constructor(private readonly path: string, private readonly now: () => number = Date.now) {
    try {
      const saved = JSON.parse(fs.readFileSync(path, 'utf8')) as { pairings?: Pairing[] };
      for (const row of saved.pairings ?? []) if (row && PAIRING_CODE_RE.test(row.code)) this.pairings.set(row.code, row);
    } catch { /* none yet */ }
  }
  static at(stateDir: string, now?: () => number): PairingStore { return new PairingStore(join(stateDir, 'pairings.json'), now); }

  private save(): void {
    const tmp = `${this.path}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ pairings: [...this.pairings.values()] }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.path);
  }

  /** Expire what is due, and forget finished pairings a day after they ended. */
  private sweep(): void {
    const now = this.now();
    let changed = false;
    for (const row of this.pairings.values()) {
      if (this.confirming.has(row)) continue;
      if ((row.state === 'pending' || row.state === 'observed') && now >= row.expiresAt) { row.state = 'expired'; changed = true; }
      if (row.state !== 'pending' && row.state !== 'observed' && now - row.expiresAt > 24 * 3600_000) { this.pairings.delete(row.code); changed = true; }
    }
    if (changed) this.save();
  }

  create(botName: string, target: PairingTarget, code = newPairingCode()): Pairing {
    this.sweep();
    const now = this.now();
    const row: Pairing = { code, botName, target, state: 'pending', createdAt: now, expiresAt: now + PAIRING_TTL_MS };
    this.pairings.set(code, row);
    this.save();
    return row;
  }

  get(code: string): Pairing | undefined { this.sweep(); return this.pairings.get(code.toUpperCase()); }

  /** Whether this chat has sent too many wrong codes lately (its codes are then ignored). */
  private blocked(chat: string): boolean {
    const recent = (this.failures.get(chat) ?? []).filter(at => this.now() - at < ATTEMPT_WINDOW_MS);
    this.failures.set(chat, recent);
    return recent.length >= MAX_FAILED_ATTEMPTS;
  }

  /**
   * A code arrived in a chat: record what was observed for a matching pending pairing of this bot. Returns the reply
   * for the chat. Nothing is routed or authorized here.
   */
  observe(botName: string, code: string, chat: Omit<ObservedChat, 'verified'>): { ok: boolean; reply: string; pairing?: Pairing } {
    this.sweep();
    const key = `${botName}:${chat.chatId}`;
    if (this.blocked(key)) return { ok: false, reply: '' };
    const row = this.pairings.get(code);
    if (!row || row.botName !== botName || row.state !== 'pending') {
      this.failures.get(key)!.push(this.now());
      return { ok: false, reply: row?.state === 'expired' ? 'This code has expired. Start again in Ours.' : 'This code is not valid. Start again in Ours.' };
    }
    row.state = 'observed';
    row.observed = { ...chat, verified: true };
    this.save();
    return { ok: true, pairing: row, reply: `Almost done: open Ours and confirm connecting this chat to ${row.target.label}.` };
  }

  /** A pasted /id_json result: observed, but unverified; confirmed the same way. */
  observeManual(row: Pairing, chat: Omit<ObservedChat, 'verified'>): Pairing {
    if (row.state !== 'pending') throw new Error(`pairing is ${row.state}`);
    row.state = 'observed';
    row.observed = { ...chat, verified: false };
    this.save();
    return row;
  }

  /** Check expiry before the route write. Polling while the write runs cannot expire its result. */
  async confirm(row: Pairing, bind: () => Promise<string>): Promise<Pairing> {
    if (this.get(row.code) !== row || row.state !== 'observed' || this.confirming.has(row))
      throw new Error('pairing is no longer available');
    this.confirming.add(row);
    try {
      const route = await bind();
      return this.finish(row.code, 'connected', route);
    } finally {
      this.confirming.delete(row);
    }
  }

  finish(code: string, state: 'connected' | 'cancelled', route?: string): Pairing {
    const row = this.get(code);
    if (!row) throw new Error('no such pairing');
    if (state === 'connected' && row.state !== 'observed') throw new Error(`pairing is ${row.state}`);
    if (state === 'cancelled' && (this.confirming.has(row) || (row.state !== 'pending' && row.state !== 'observed'))) throw new Error(`pairing is ${row.state}`);
    row.state = state;
    if (route) row.route = route;
    this.save();
    return row;
  }
}
