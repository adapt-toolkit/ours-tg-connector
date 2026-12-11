#!/usr/bin/env node
import { applyProvision } from './provision.js';
//
// ours.network Telegram connector — daemon.
//
// THE CONNECTOR IS A CLIENT NOW, NOT A HOST. It used to run its own native ADAPT
// wrapper and its own MUFL packet per route. It runs neither: it attaches over
// HTTP to an ALREADY-RUNNING ours daemon and drives it through the typed API in
// @ours.network/sdk. That is what "share the daemon between the connector and
// ours-mcp" means — one engine on the box, not two.
//
// What went with the host: src/adapt.ts, the whole mufl_code/ tree including its
// core submodule, packet lifecycle, state persistence, the e2e-restore commit,
// and the deferred/migration/contact-restore sweeps. Every one of those is
// something THE DAEMON ALREADY DOES FOR ITSELF; the connector only ever ran them
// because it was its own host. There is deliberately no typed operation for any
// of them — exporting them would re-export the daemon's internals.
//
// Two layers, unchanged:
//
//   BOT   — one Telegram bot token == one getUpdates poll loop (Telegram allows
//           only ONE consumer per token). A bot fans its updates out to many
//           routes by chat-key.
//   ROUTE — one ours.network identity (in the DAEMON) pinned to one chat-key. A chat-key is a
//           whole chat (`chatId`) or a single forum topic (`chatId:threadId`). The
//           route bridges that chat-key to one proxy agent:
//
//   Telegram chat/topic ──getUpdates──▶ bot demux ──▶ route identity ──send_message──▶ agent
//   Telegram chat/topic ◀─sendMessage── bot ◀── route identity ◀──(encrypted)─── agent
//
// Because each route's identity is pinned to exactly one chat-key, reverse
// delivery is structural: an agent's reply arrives on the identity that *is* the
// chat, so it can only ever go back to its origin. The SAME agent can serve many
// chats by being a contact of many route identities — it tells them apart by
// which contact (name + bio) a message is on, never by parsing the text. Each
// route's bio carries the group/topic context the agent should know about.
//
// A bot is registered ONCE under a friendly name (see cli.ts `add_bot`): the
// connector validates the token (getMe), captures the @username, and records it in
// the bot registry. Routes then reference a bot by that name, so the token is held
// in exactly one place. Setup is then one command per route (`add_new_connection
// --bot <name>`): the connector mints a fresh identity, sets its name + bio,
// generates an invite, and returns it. The human pastes that invite into the proxy
// agent's `add_contact`; the route identity — already live through the daemon — completes the
// handshake and the bridge is open. Routes naming the same bot share its single
// poll loop.
//
// Persistence — AND NOTE WHAT IS NO LONGER HERE:
//   STATE_DIR/bots.json          { name: { name, token, username, createdAt } }
//   STATE_DIR/<route-name>/connection.json
//                                { botName, chatId, threadId, bio, label,
//                                  peerCid, peerName, leaseToken, ... }
//
// identity.key and state_data.bin ARE GONE. The daemon owns identity material and
// packet state; this process holds nothing an attacker would want except the
// Telegram bot tokens, its lease tokens, and the simple list of route names it
// created. That list is application bookkeeping, not an authorization or
// provenance boundary. `leaseToken` is what
// identifies one owner across transport failures and daemon restart. Successful
// terminal release clears it; the next connector start mints a fresh owner.
// Unknown release or an acknowledgement/write crash never triggers takeover.
//
// On boot the bot registry is loaded first (one TelegramClient per bot, no poll
// yet), then the daemon is SELECTED AND PROVED (see attachToDaemon), then every
// persisted route binds its identity in the daemon and starts watching its
// notification stream, then each bot's single poll starts.
//
// A localhost-only JSON control API (default :3051) is how the CLI adds / lists /
// removes routes against the live daemon, so a new packet is online to complete
// its invite handshake the moment the user pastes it.

import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import * as fs from 'node:fs';

import { loadConfig } from './config';
import {
  OursError,
  attachOursClient,
  resolveDaemonConfig,
  describeDaemonConfig,
} from '@ours.network/sdk';
import type { OursClient, AttachOursClientOptions } from '@ours.network/sdk';
import { TelegramClient } from './telegram';
import type { TelegramMessage, TelegramWidgetQuery, AttachmentDescriptor } from './telegram';
import { WidgetStore, widgetCommands, widgetEligible, handleWidgetQuery, type WidgetDeps } from './widgets';
import { buildEnvelope, buildPlainPayload, attachmentMeta, describeFileSendFailure } from './envelope';
import type { FileSendFailure, PayloadMode, ResolvedAttachment, TranscriptionResult } from './envelope';
import { transcribe } from './stt';
import { watchWithRetry } from './watch';
import { chatKey, isCatchAll, resolveRoute, deliveryTarget, isIdCommand, formatChatIdReply, DEFAULT_DENIED } from './routing';
import { MessageMap } from './msgmap';
import {
  emojiFor,
  formatHelp,
  formatStatus,
  parseReceiptCommand,
  telegramCommandList,
  type ReceiptState,
} from './receipts';
import { drainMessages as drainHistoryMessages, drainFiles as drainHistoryFiles } from './history-delivery';
import { reconcileReceiptHistory } from './history-receipts';
import { singleFlight, type SingleFlight } from './single-flight';
import { makeProxyBinder, peerAddress, type BindOutcome } from './proxy-binding';

const CONFIG = loadConfig();
const STATE_DIR = CONFIG.stateDir;

// Telegram network hardening, shared by every TelegramClient (see src/telegram.ts).
const TG_NET = {
  forceIpv4: CONFIG.tgForceIpv4,
  connectTimeoutMs: CONFIG.tgConnectTimeoutMs,
  retries: CONFIG.tgFetchRetries,
  retryBaseMs: CONFIG.tgFetchRetryBaseMs,
};

const log = (...parts: unknown[]) => process.stderr.write(`ours-tg: ${parts.join(' ')}\n`);


// ----- connection (route) model ----------------------------------------------
interface ConnectionFile {
  v: 1;
  name: string;
  botName: string; // the registered bot this route rides on (see bots.json); token is resolved from the registry
  chatId: string; // the ALLOWED Telegram chat ('' or '0' => catch-all); string preserves large/negative ids
  threadId: string; // forum topic id ('' => whole chat); pins the route to a single topic
  label: string;
  bio: string; // group/topic context set on the identity (embedded in its invite, read by the agent)
  payloadMode: PayloadMode; // envelope preserves Telegram metadata; plain forwards DM text directly
  deniedMessage: string; // reply sent to a non-routed chat when the bot serves exactly one route
  // The proxy agent's address once it accepts the invite ('' until then): its principal CID and its identity
  // name. Several identities can share one principal CID, so both fields identify the agent.
  peerCid: string;
  peerName: string;
  // Persisted owner ID: stable across reconnect/restart until terminal release.
  // Cleared only after acknowledged release; absent legacy records mint on restore.
  leaseToken?: string;
  createdAt: string;
}

// A registered bot. {name, token, username, createdAt} are persisted in
// bots.json; the rest is runtime. One bot == one poll loop, fanned out to its
// routes by chat-key.
interface Bot {
  name: string; // friendly registry name; how routes reference it
  token: string;
  tg: TelegramClient;
  username: string; // @username from getMe (best-effort; '' until known)
  createdAt: string;
  exact: Map<string, Connection>; // chatKey -> route
  catchAll: Connection | null; // the chatId '0'/'' route, if any
  pollHandle: Promise<void> | null;
}

// Persisted bot-registry record (the subset of Bot stored in bots.json).
interface BotFile {
  name: string;
  token: string;
  username: string;
  createdAt: string;
}

interface Connection {
  /** This route's own session with the daemon. One client per route: the lease
   *  token IS the session, so two routes sharing one would share a binding. */
  client: OursClient;
  dir: string;
  cfg: ConnectionFile;
  bot: Bot;
  lastChat: { chatId: string; threadId: string } | null; // most recent inbound origin (reverse-delivery target for non-topic-pinned routes)
  map: MessageMap;
  drainMessages: SingleFlight;
  drainFiles: SingleFlight;
  syncReceipts: SingleFlight;
  inbound: Promise<void> | null;
  widgets: WidgetDeps; // Telegram widget commands + records (see src/widgets.ts)
  watchHandle: Promise<void> | null;
  /** Stops this route's notification watch on removal / shutdown. */
  watch: AbortController | null;
  bindProxy: (reason: string) => Promise<BindOutcome>; // see src/proxy-binding.ts
}

function makeConnection(client: OursClient, dir: string, cfg: ConnectionFile, bot: Bot): Connection {
  let conn: Connection;
  conn = {
    client,
    dir,
    cfg,
    bot,
    lastChat: null,
    map: new MessageMap(dir, (m) => log(`[${cfg.name}] ${m}`)),
    drainMessages: singleFlight(() => forwardToTelegram(conn)),
    drainFiles: singleFlight(() => forwardFilesToTelegram(conn)),
    syncReceipts: singleFlight(() => syncReceiptHistory(conn)),
    bindProxy: makeProxyBinder({
      current: () => peerAddress(cfg),
      listContacts: async () => (await client.listContacts()).contacts,
      persist: (peer) => writeMeta(dir, { ...cfg, ...peer }),
      commit: (peer) => { cfg.peerCid = peer.peerCid; cfg.peerName = peer.peerName; },
      log: (m) => log(`[${cfg.name}] ${m}`),
    }),
    widgets: {
      route: () => ({ name: cfg.name, chatId: cfg.chatId, threadId: cfg.threadId, peer: peerAddress(cfg) }),
      tg: bot.tg,
      store: new WidgetStore(dir, (m) => log(`[${cfg.name}] ${m}`)),
      log: (m) => log(m),
      ensureBound: (reason) => conn.bindProxy(reason),
    },
    watch: null,
    watchHandle: null,
    inbound: null,
  };
  return conn;
}

// ----- the daemon this connector is attached to ------------------------------
// Resolved and PROVED once at boot, then shared by every route's client.
//
// The connector implements NO credential resolution of its own, on purpose. The
// SDK's resolveDaemonConfig tracks the SOURCE of every auth-affecting field and
// refuses an incoherent combination BEFORE reading a token or opening a socket —
// selecting an endpoint while the state directory stays defaulted would otherwise
// read the live ~/.ours token and send it wherever the endpoint points. That is a
// a local token and send it to an operator-selected endpoint. Keeping this
// resolution in the SDK prevents divergent credential-handling implementations.
let daemon: { endpoint: string } | null = null;
// A one-shot view of the daemon's GLOBAL identity names. It is used only to
// report the connector-owned subset at boot; chooseIdentity remains the
// authoritative per-route check and is never gated by this snapshot.
let daemonIdentityNames = new Set<string>();

// The connector's complete ownership bookkeeping: names of persisted routes,
// plus a newly-created live route between createIdentity and writeMeta. This is
// deliberately a simple name set, not provenance or an authorization boundary.
const ownedIdentityNames = new Set<string>();

function daemonSelectionOptions(): AttachOursClientOptions {
  if (CONFIG.daemonInstanceId || CONFIG.daemonCredentialPath) {
    if (!CONFIG.daemonUrl || !CONFIG.daemonInstanceId || !CONFIG.daemonCredentialPath) {
      throw new Error('V1 daemon selection requires daemonUrl, daemonInstanceId and daemonCredentialPath');
    }
    return {
      endpoint: CONFIG.daemonUrl, expectedInstanceId: CONFIG.daemonInstanceId,
      credentialPath: CONFIG.daemonCredentialPath, sessionMode: 'external',
    };
  }
  return {
    ...(CONFIG.daemonUrl ? { endpoint: CONFIG.daemonUrl } : {}),
    ...(CONFIG.daemonStateDir ? { stateDir: CONFIG.daemonStateDir } : {}),
  };
}

async function attachToDaemon(): Promise<{ endpoint: string }> {
  const options = daemonSelectionOptions();
  // Identity selection must not read legacy state/config/token fallbacks.
  const legacy = options.expectedInstanceId ? null : resolveDaemonConfig(options);
  const client = await attachOursClient({ ...options, leaseToken: randomBytes(24).toString('hex') });
  try {
    daemonIdentityNames = new Set((await client.identities()).map(row => row.name));
    log(`attached to daemon ${JSON.stringify(legacy ? describeDaemonConfig(legacy) : {
      endpoint: CONFIG.daemonUrl, instanceId: CONFIG.daemonInstanceId,
    })}`);
    return { endpoint: legacy?.baseUrl.value ?? CONFIG.daemonUrl };
  } finally { await client.close(); }
}

/** One persisted owner per route until acknowledged terminal release. */
async function clientFor(cfg: ConnectionFile): Promise<OursClient> {
  if (!daemon) throw new Error('not attached to a daemon yet');
  return attachOursClient({ ...daemonSelectionOptions(), leaseToken: cfg.leaseToken! });
}
const connections = new Map<string, Connection>(); // route name -> route
const bots = new Map<string, Bot>(); // bot name -> bot


// Route names are BOTH an on-disk directory component here AND an identity name
// in the daemon. The daemon enforces its own rule and will reject a bad one on
// createIdentity — this check exists for the half it cannot see: a name that
// would escape STATE_DIR. Deliberately NOT a copy of the daemon's NAME_RE; two
// copies of one rule drift, and the daemon's answer is the authoritative one.
function routeNameError(name: string): string | null {
  if (!name) return 'name is required';
  if (name.length > 64) return 'name must be at most 64 characters';
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    return `"${name}" is not usable as a directory name`;
  }
  return null;
}


// ----- per-route paths --------------------------------------------------------
// identity.key and state_data.bin are NOT here any more, and neither are their
// path helpers: the daemon owns identity material and packet state. A route
// directory holds connection.json and nothing else.
const connDir = (name: string) => join(STATE_DIR, name);
const metaPath = (dir: string) => join(dir, 'connection.json');
const botsPath = () => join(STATE_DIR, 'bots.json');

function listPersistedNames(): string[] {
  if (!fs.existsSync(STATE_DIR)) return [];
  return fs
    .readdirSync(STATE_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(metaPath(join(STATE_DIR, d.name))))
    .map((d) => d.name);
}

function readMeta(dir: string): ConnectionFile {
  const cfg = JSON.parse(fs.readFileSync(metaPath(dir), 'utf8')) as ConnectionFile;
  // Backfill fields added after the single-chat era so old metas keep working.
  if (typeof cfg.threadId !== 'string') cfg.threadId = '';
  if (typeof cfg.bio !== 'string') cfg.bio = '';
  if (typeof cfg.deniedMessage !== 'string') cfg.deniedMessage = DEFAULT_DENIED;
  if (cfg.payloadMode !== 'plain' && cfg.payloadMode !== 'envelope') cfg.payloadMode = 'envelope';
  return cfg;
}

function writeMeta(dir: string, cfg: ConnectionFile): void {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${metaPath(dir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, metaPath(dir));
}











// ----- bot registry -----------------------------------------------------------
function botLabel(bot: Bot): string {
  return bot.username ? `${bot.name} (@${bot.username})` : bot.name;
}

function loadBotRegistry(): BotFile[] {
  try {
    const raw = JSON.parse(fs.readFileSync(botsPath(), 'utf8')) as { v: number; bots: Record<string, BotFile> };
    return Object.values(raw.bots ?? {});
  } catch {
    return []; // missing/corrupt registry => start empty (clean install)
  }
}

function saveBotRegistry(): void {
  const data = {
    v: 1,
    bots: Object.fromEntries(
      [...bots.values()].map((b) => [b.name, { name: b.name, token: b.token, username: b.username, createdAt: b.createdAt } satisfies BotFile]),
    ),
  };
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${botsPath()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 }); // holds tokens
  fs.renameSync(tmp, botsPath());
}

// Build the runtime Bot (one TelegramClient) and index it by name. Does NOT poll —
// activateBot starts the loop once the bot has a route.
function instantiateBot(rec: BotFile): Bot {
  const tg = new TelegramClient(rec.token, CONFIG.pollTimeoutSec, (m) => log(`[bot ${rec.name}] tg: ${m}`), TG_NET);
  const bot: Bot = { name: rec.name, token: rec.token, tg, username: rec.username, createdAt: rec.createdAt, exact: new Map(), catchAll: null, pollHandle: null };
  bots.set(rec.name, bot);
  return bot;
}

// Register a brand-new bot: reject a duplicate name or token, validate the token
// via getMe (fails before anything is written), then persist. A token maps to at
// most one bot — two pollers on one token would fight over getUpdates.
async function addBot(name: string, token: string): Promise<{ name: string; username: string }> {
  if (bots.has(name)) throw new Error(`a bot named "${name}" already exists`);
  for (const b of bots.values()) if (b.token === token) throw new Error(`that token is already registered as bot "${b.name}"`);
  const tg = new TelegramClient(token, CONFIG.pollTimeoutSec, (m) => log(`[bot ${name}] tg: ${m}`), TG_NET);
  const me = await tg.getMe(); // throws on a bad token — nothing persisted yet
  const bot: Bot = { name, token, tg, username: me.username, createdAt: new Date().toISOString(), exact: new Map(), catchAll: null, pollHandle: null };
  bots.set(name, bot);
  saveBotRegistry();
  activateBot(bot); // poll immediately so the /id probe answers before any route exists
  log(`bot "${name}" registered (@${me.username})`);
  return { name, username: me.username };
}

// Delete a registered bot. Refused while any route still rides on it (the caller
// is told which routes to remove first).
function removeBot(name: string): string | null {
  const bot = bots.get(name);
  if (!bot) return `no bot named "${name}"`;
  const routes = [...bot.exact.values()].map((c) => c.cfg.name);
  if (bot.catchAll) routes.push(bot.catchAll.cfg.name);
  if (routes.length) return `bot "${name}" still has ${routes.length} route(s): ${routes.join(', ')} — remove them first`;
  try {
    bot.tg.stop();
  } catch {
    /* best effort */
  }
  bots.delete(name);
  saveBotRegistry();
  log(`bot "${name}" removed`);
  return null;
}

// ----- demux ------------------------------------------------------------------

// Index a route into its bot's demux. Returns an error string if the chat-key (or
// the single catch-all slot) is already taken by another route on the same bot.
function registerRoute(conn: Connection): string | null {
  const { bot, cfg } = conn;
  if (isCatchAll(cfg.chatId)) {
    if (bot.catchAll && bot.catchAll !== conn) return `bot ${botLabel(bot)} already has a catch-all route ("${bot.catchAll.cfg.name}")`;
    bot.catchAll = conn;
  } else {
    const key = chatKey(cfg.chatId, cfg.threadId || undefined);
    const existing = bot.exact.get(key);
    if (existing && existing !== conn) return `bot ${botLabel(bot)} already routes ${key} to "${existing.cfg.name}"`;
    bot.exact.set(key, conn);
  }
  return null;
}

// Remove a route from its bot's demux (scans by identity so it is correct even if
// the cfg chat-key was just edited out from under it).
function unregisterRoute(conn: Connection): void {
  for (const [k, v] of conn.bot.exact) if (v === conn) conn.bot.exact.delete(k);
  if (conn.bot.catchAll === conn) conn.bot.catchAll = null;
}

// There is no re-index helper any more: a route's chat-key was only ever edited
// in flight by the control plane's set_config, which went with the control plane.
// A chat-key now changes by removing the route and adding it back.

// Is the chat-key (or the single catch-all slot) already claimed on this bot?
// Lets createConnection fail before minting an identity.
function routeSlotConflict(bot: Bot, chatId: string, threadId: string): string | null {
  if (isCatchAll(chatId)) {
    if (bot.catchAll) return `bot ${botLabel(bot)} already has a catch-all route ("${bot.catchAll.cfg.name}")`;
    return null;
  }
  const key = chatKey(chatId, threadId || undefined);
  const existing = bot.exact.get(key);
  return existing ? `bot ${botLabel(bot)} already routes ${key} to "${existing.cfg.name}"` : null;
}

// Fetch a media message's bytes, honoring the configured size cap. Returns a
// ResolvedAttachment the envelope renders verbatim: the bytes on success, or a
// metadata-only stub (omitted/error) so the agent still learns a file arrived.
// The cap is checked against Telegram's reported size BEFORE downloading when
// available, and against the actual length after, as a backstop.
async function resolveAttachment(conn: Connection, d: AttachmentDescriptor): Promise<ResolvedAttachment> {
  const cap = CONFIG.attachmentMaxBytes;
  if (d.file_size !== undefined && d.file_size > cap) {
    return { ok: false, reason: 'too_large', detail: `exceeds ${cap}-byte cap (size ${d.file_size})` };
  }
  try {
    const bytes = await conn.bot.tg.downloadFile(d.file_id);
    if (bytes.length > cap) {
      return { ok: false, reason: 'too_large', detail: `exceeds ${cap}-byte cap (size ${bytes.length})` };
    }
    return { ok: true, bytes };
  } catch (err) {
    return { ok: false, reason: 'error', detail: err instanceof Error ? err.message : String(err) };
  }
}

// Best-effort provider label from the STT base URL host (e.g.
// https://api.openai.com/v1 -> "openai", https://api.groq.com/openai/v1 ->
// "groq"). Cosmetic only — recorded in the envelope's transcription block.
function sttEngineLabel(baseUrl: string): string {
  try { return new URL(baseUrl).hostname.replace(/^api\./, '').split('.')[0]; } catch { return 'stt'; }
}

// Advertise the widget commands on a route pinned to one private chat, and
// install their handlers on this route's client. Must run before the first
// drain, so a queued command finds its handler. Other routes advertise nothing.
async function registerWidgetCommands(conn: Connection): Promise<void> {
  const { cfg } = conn;
  if (!widgetEligible(cfg.chatId, cfg.threadId)) return;
  try {
    await conn.client.registerCommands(widgetCommands(conn.widgets));
  } catch (err) {
    log(`[${cfg.name}] registering widget commands failed (widgets unavailable on this route):`, String(err));
  }
}

// Telegram → agent for a widget request. Resolved by the exact chat only —
// never a catch-all — and bound to the widget's sender in src/widgets.ts.
async function onBotWidgetQuery(bot: Bot, q: TelegramWidgetQuery): Promise<void> {
  const conn = q.chat_id !== undefined ? bot.exact.get(chatKey(q.chat_id)) ?? null : null;
  const tag = conn ? `[${conn.cfg.name}]` : `[bot ${botLabel(bot)}]`;
  const outcome = await handleWidgetQuery(
    q,
    conn?.widgets ?? null,
    bot.tg,
    async (owner, text) => {
      const sent = await conn!.client.sendMessage({ contact: owner, text });
      if (sent.kind !== 'sent' && sent.kind !== 'e2e') log(`${tag} widget query event to ${owner}: ${sent.kind}`);
    },
    (m) => log(`${tag} ${m}`),
  );
  if (outcome === 'forwarded') log(`${tag} widget query forwarded to the agent`);
}

// ----- the bridge -------------------------------------------------------------
// Telegram → agent: forward an inbound message to the route's proxy as a JSON
// envelope (sender/chat/reply/forward metadata + the text, plus the file inline
// as base64 for a media message). We send to the route's peer if known, else to
// every contact (covers the one proxy agent). If the agent has not accepted the

/**
 * Watch this route's notification stream and react. THIS REPLACES wireHandlers.
 *
 * As a host the connector installed packet callbacks and got `notify_agent`
 * events synchronously. As a client it long-polls
 * `GET /identities/<name>/notifications`, which the daemon serves from the same
 * durable notifications.log those callbacks used to write. The events are the
 * SAME NAMES with the SAME content-free payloads, so the arms below are the old
 * ones minus the packet plumbing.
 *
 * WHAT IS DELIBERATELY GONE: every migration/e2e proof line. Those were
 * observability for an engine THIS PROCESS NO LONGER RUNS — the daemon logs them,
 * and re-logging them here would claim knowledge of a session we do not hold.
 *
 * THE WATCH IS KEPT ALIVE ACROSS TRANSIENT FAILURES (see src/watch.ts). A
 * callback could not stop; a long poll can, and the SDK generator throws out of
 * `for await` on any fetch failure or daemon-side error. Giving up there would
 * leave the route reading Telegram and never answering it.
 */
function watchRoute(conn: Connection): void {
  if (conn.watch) return;
  const ctrl = new AbortController();
  conn.watch = ctrl;
  const { cfg, client } = conn;
  conn.watchHandle = watchWithRetry(
    // `since: 'tip'` skips the backlog: anything already in the log was handled
    // before this restart, and get_messages is the source of truth regardless —
    // a replayed event would at worst cause one redundant, empty poll.
    () => client.watchNotifications(cfg.name, { since: 'tip', signal: ctrl.signal }),
    {
      signal: ctrl.signal,
      onEvent: async (ev) => {
        const event = String(ev.event ?? '');
        try {
          if (event === 'message_received') {
            await conn.drainMessages();
          } else if (event === 'file_received') {
            await conn.drainFiles();
          } else if (event === 'receipt_received') {
            const kind = ev.kind === 'delivered' || ev.kind === 'read' ? ev.kind : null;
            const wireIds = Array.isArray(ev.wire_ids)
              ? ev.wire_ids.filter((v): v is string => typeof v === 'string' && v.length > 0)
              : [];
            if (kind && wireIds.length) {
              await applyReceiptReactions(conn, kind, wireIds);
            } else {
              await conn.syncReceipts();
            }
          } else if (event === 'sync_required') {
            await Promise.all([conn.drainMessages(), conn.drainFiles(), conn.syncReceipts()]);
          } else if (event === 'contact_accepted') {
            // The event only triggers a re-evaluation: the binding comes from the
            // authenticated contact list (exactly one contact), never from this
            // payload, and an existing binding is never replaced.
            const name = String(ev.from ?? ev.name ?? '');
            const cid = String(ev.container_id ?? ev.cid ?? '');
            log(`[${cfg.name}] contact added: "${name}" (${cid})`);
            await conn.bindProxy(event);
          } else if (event === 'contact_restored') {
            log(`[${cfg.name}] contact "${String(ev.from ?? '')}" restored (re-keyed)`);
          }
        } catch (err) {
          // One bad event must not tear the stream down.
          log(`[${cfg.name}] handling ${event} failed:`, String(err));
        }
      },
      // The re-armed watch primes at `tip` like the first one, so it does not
      // replay what landed while it was down. This is the same drain
      // restoreConnection does on boot, for the same reason.
      onResume: async () => {
        log(`[${cfg.name}] notification watch resumed — draining what arrived while it was down`);
        await Promise.all([conn.drainMessages(), conn.drainFiles(), conn.syncReceipts()]);
      },
      onError: (err, delayMs) => {
        log(`[${cfg.name}] notification watch failed (retrying in ${delayMs}ms):`, String(err));
      },
    },
  );
}

// invite yet, there is no contact and the message is dropped with a log line.
async function forwardToNode(conn: Connection, m: TelegramMessage): Promise<void> {
  const { client, cfg } = conn;
  const resolved = m.attachment ? await resolveAttachment(conn, m.attachment) : undefined;

  // Speech-to-text for voice (and any other configured kinds). Only when
  // enabled, the kind opted in, and the bytes resolved within the STT size
  // guard. Failures degrade to the file-forward path — never crash the poll
  // loop (mirrors resolveAttachment).
  let transcription: TranscriptionResult | undefined;
  const kind = m.attachment?.kind;
  if (CONFIG.sttEnabled && kind && CONFIG.sttKinds.includes(kind) && resolved?.ok) {
    const engine = sttEngineLabel(CONFIG.sttBaseUrl);
    if (resolved.bytes.length > CONFIG.sttMaxBytes) {
      transcription = { status: 'error', error: 'too_large', engine, model: CONFIG.sttModel };
    } else {
      const meta = attachmentMeta(m.attachment!, m.message_id);
      const r = await transcribe(resolved.bytes, meta.filename, meta.mime, {
        baseUrl: CONFIG.sttBaseUrl, apiKey: CONFIG.sttApiKey, model: CONFIG.sttModel,
        language: CONFIG.sttLanguage || undefined, timeoutMs: CONFIG.sttTimeoutMs,
      });
      transcription = r.ok
        ? { status: 'ok', text: r.text, engine, model: CONFIG.sttModel, lang: r.lang }
        : { status: 'error', error: r.error, engine, model: CONFIG.sttModel };
      if (!r.ok) log(`[${cfg.name}] STT failed for ${kind} from ${m.from}: ${r.error}`); // never logs the key
    }
  }
  // Whether to still send the audio bytes: yes unless we successfully
  // transcribed AND the operator did not ask to keep the audio.
  const sendAudio = !!(resolved?.ok) && !(transcription?.status === 'ok' && !CONFIG.forwardVoiceAudio);

  // Contacts are addressed as `name@<principal CID>`: a bare CID would be ambiguous once the
  // peer principal holds several of this route's contacts.
  const targets: string[] = [];
  if (peerAddress(cfg)) {
    targets.push(peerAddress(cfg));
  } else {
    try {
      for (const c of (await client.listContacts()).contacts) targets.push(peerAddress({ peerCid: c.principalCid, peerName: c.name }));
    } catch (err) {
      log(`[${cfg.name}] list_contacts failed:`, String(err));
    }
  }
  if (targets.length === 0) {
    log(`[${cfg.name}] telegram message from ${m.from} dropped — proxy agent has not accepted the invite yet`);
    return;
  }
  for (const target of targets) {
    const replyToWireId = m.reply_to
      ? conn.map.findTelegramMessage(String(m.chat_id), m.reply_to.message_id)
      : undefined;
    // Files and text are distinct messages (core 3.1). When the bytes resolved,
    // send them on the file channel first and capture the wire_id; the envelope
    // then references it so the agent correlates the two. Over-cap/failed
    // downloads send no file — the envelope still announces it (omitted/error).
    let fileWireId: string | undefined;
    let fileFailure: FileSendFailure | undefined;
    if (m.attachment && resolved?.ok && sendAudio) {
      const meta = attachmentMeta(m.attachment, m.message_id);
      try {
        // Streamed to the daemon's staging route as raw bytes, then named by
        // upload_id: no base64/JSON copy of the file on either side. The daemon
        // picks the route; a same-daemon agent has no Ours size cap, a network
        // contact gets a typed FILE_TOO_LARGE before anything is sent.
        const staged = await client.uploadFile(resolved.bytes, { filename: meta.filename, mime: meta.mime });
        const r = await client.sendFile({
          contact: target,
          upload_id: staged.upload_id,
          filename: meta.filename,
          mime: meta.mime,
          ...(replyToWireId ? { reply_to_wire_id: replyToWireId } : {}),
        });
        // Only a sent outcome carries `wire_id`; refused/migrating/deferred did
        // not deliver the file and have nothing to reference.
        fileWireId = 'wire_id' in r ? r.wire_id : undefined;
        if (!fileWireId) fileFailure = { error: `file not sent (${r.kind})` };
        if (fileWireId && m.message_id > 0) {
          conn.map.record(fileWireId, {
            chatId: String(m.chat_id), messageId: m.message_id, contactCid: target, direction: 'inbound',
          });
        }
        if ('history_stored' in r && !r.history_stored) {
          log(`[${cfg.name}] sent file ${fileWireId ?? '<unknown>'} but daemon history storage failed`);
        }
      } catch (err) {
        fileFailure = describeFileSendFailure(err);
        log(`[${cfg.name}] send_file to ${target} failed:`, String(err));
      }
    }
    // Omit `resolved` from the envelope when we are not announcing the audio, so
    // no attachment block is emitted for a text-only transcript.
    const body = cfg.payloadMode === 'plain'
      ? buildPlainPayload(m, resolved, fileWireId, transcription, fileFailure)
      : buildEnvelope(m, sendAudio ? resolved : undefined, fileWireId, transcription, fileFailure);
    // In plain mode, a caption-less attachment is represented completely by
    // send_file. Do not manufacture an empty text message or a JSON wrapper.
    if (body === undefined) continue;
    try {
      const sent = await client.sendMessage({
        contact: target,
        text: body,
        ...(replyToWireId ? { reply_to_wire_id: replyToWireId } : {}),
      });
      const wireId = 'wire_id' in sent ? sent.wire_id : ('wireId' in sent ? sent.wireId : '');
      if (wireId && m.message_id > 0) {
        conn.map.record(wireId, {
          chatId: String(m.chat_id), messageId: m.message_id, contactCid: target, direction: 'inbound',
        });
      }
      if ('history_stored' in sent && !sent.history_stored) {
        log(`[${cfg.name}] sent message ${wireId || '<unknown>'} but daemon history storage failed`);
      }
      if (sent.kind === 'deferred') {
        log(`[${cfg.name}] message to ${target} queued — contact restore in progress (${sent.queued} queued)`);
      }
    } catch (err) {
      log(`[${cfg.name}] send_message to ${target} failed:`, String(err));
    }
  }

}

// agent → Telegram: pull freshly-received messages out of the route's packet and
// deliver each body to its chat (and topic, if pinned). Triggered by the
// message_received notify.
async function forwardToTelegram(conn: Connection): Promise<void> {
  const { client, cfg, bot } = conn;
  const target = deliveryTarget(cfg.chatId, cfg.threadId, conn.lastChat);
  if (!target || !target.chatId || isCatchAll(target.chatId)) {
    try {
      const pending = await client.listIncomingMessages();
      if (pending.length) log(`[${cfg.name}] ${pending.length} agent message(s) remain unread until a destination chat is known`);
    } catch (err) { log(`[${cfg.name}] list_incoming_messages failed:`, String(err)); }
    return;
  }
  try {
    await drainHistoryMessages(client, async (m) => {
      const row = m.reply_to ? conn.map.get(m.reply_to.wire_id) : undefined;
      const replyToMessageId = row && row.chatId === String(target.chatId) ? row.messageId : undefined;
      if (m.reply_to && replyToMessageId === undefined) {
        log(`[${cfg.name}] reply pointer ${m.reply_to.wire_id.slice(0, 12)}… has no mapped Telegram message — delivering unthreaded`);
      }
      const ids = await bot.tg.sendMessage(target.chatId, m.body, target.threadId || undefined, {
        replyToMessageId,
        markdown: true,
      });
      if (m.wire_id && ids[0] > 0) {
        conn.map.record(m.wire_id, {
          chatId: String(target.chatId), messageId: ids[0], contactCid: m.from.id, direction: 'outbound',
        });
      }
    });
  } catch (err) {
    log(`[${cfg.name}] ordered Telegram message drain stopped (oldest row remains unread unless delivery already succeeded):`, String(err));
  }
}

// contact → Telegram: inspect unread file history, fetch immutable bytes, upload
// each file, and only then acknowledge its exact wire id. Triggered by the
// file_received notify; a transient Telegram failure leaves the file unread.
async function forwardFilesToTelegram(conn: Connection): Promise<void> {
  const { client, cfg, bot } = conn;
  const target = deliveryTarget(cfg.chatId, cfg.threadId, conn.lastChat);
  if (!target || !target.chatId || isCatchAll(target.chatId)) {
    try {
      const pending = await client.listIncomingFiles();
      if (pending.length) log(`[${cfg.name}] ${pending.length} agent file(s) remain unread until a destination chat is known`);
    } catch (err) { log(`[${cfg.name}] list_incoming_files failed:`, String(err)); }
    return;
  }
  try {
    await drainHistoryFiles(client, async (f, bytes) => {
      if (bytes.length > CONFIG.outboundFileMaxBytes) {
        log(`[${cfg.name}] file #${f.file_id} "${f.filename}" (${bytes.length} B) exceeds the ${CONFIG.outboundFileMaxBytes}-byte upload cap — skipping`);
        return;
      }
      const row = f.reply_to ? conn.map.get(f.reply_to.wire_id) : undefined;
      const replyToMessageId = row && row.chatId === String(target.chatId) ? row.messageId : undefined;
      const messageId = await bot.tg.sendDocument(
        target.chatId,
        Buffer.from(bytes),
        f.filename,
        f.mime || undefined,
        target.threadId || undefined,
        { replyToMessageId },
      );
      if (f.wire_id && messageId > 0) {
        conn.map.record(f.wire_id, {
          chatId: String(target.chatId), messageId, contactCid: f.from.id, direction: 'outbound',
        });
      }
    });
  } catch (err) {
    log(`[${cfg.name}] ordered Telegram file drain stopped (oldest row remains unread unless delivery already succeeded):`, String(err));
  }
}

// Receipt reactions follow the route's receipt settings, which are keyed by the bound proxy agent's
// address (or the route-wide bucket while unbound). The wire ids identify the Telegram messages.
async function applyReceiptReactions(
  conn: Connection,
  kind: ReceiptState,
  wireIds: string[],
): Promise<void> {
  const settings = conn.map.settingsFor(peerAddress(conn.cfg));
  if (!settings.receiptsEnabled) return;
  const emoji = emojiFor(kind, settings);
  if (!emoji) return;
  for (const wireId of wireIds) {
    const row = conn.map.applyReceipt(wireId, kind);
    if (!row) continue;
    try {
      await conn.bot.tg.setMessageReaction(row.chatId, row.messageId, emoji);
    } catch (err) {
      log(`[${conn.cfg.name}] reaction ${emoji} for ${kind} on ${row.chatId}/${row.messageId} refused by Telegram (delivery unaffected):`, String(err));
    }
  }
}

async function syncReceiptHistory(conn: Connection): Promise<void> {
  const retained = new Set(conn.map.entries('inbound').map(([wireId]) => wireId));
  try {
    await reconcileReceiptHistory(
      conn.client,
      retained,
      (kind, wireIds) => applyReceiptReactions(conn, kind, wireIds),
    );
  } catch (err) {
    log(`[${conn.cfg.name}] receipt history reconciliation failed:`, String(err));
  }
}

async function handleConnectorCommand(bot: Bot, conn: Connection | null, m: TelegramMessage): Promise<boolean> {
  const cmd = parseReceiptCommand(m.text, bot.username);
  if (!cmd) return false;
  if (!conn) {
    if (cmd.kind !== 'help') return false;
    try {
      await bot.tg.sendMessage(m.chat_id, formatHelp(null, '', false), m.thread_id);
    } catch (err) {
      log(`[bot ${botLabel(bot)}] failed to answer /help in unrouted chat ${m.chat_id}:`, String(err));
    }
    return true;
  }
  const cid = peerAddress(conn.cfg);
  let reply: string;
  switch (cmd.kind) {
    case 'help':
      reply = formatHelp(conn.map.settingsFor(cid), conn.cfg.name, !!cid);
      break;
    case 'receipts': {
      const settings = conn.map.updateSettings(cid, { receiptsEnabled: cmd.on });
      log(`[${conn.cfg.name}] receipts turned ${cmd.on ? 'on' : 'off'} for this connection`);
      reply = formatStatus(settings, conn.cfg.name, !!cid);
      break;
    }
    case 'emoji': {
      const patch = cmd.slot === 'delivered' ? { emojiDelivered: cmd.emoji } : { emojiRead: cmd.emoji };
      const settings = conn.map.updateSettings(cid, patch);
      log(`[${conn.cfg.name}] ${cmd.slot} reaction set to ${cmd.emoji}`);
      reply = formatStatus(settings, conn.cfg.name, !!cid);
      break;
    }
    case 'reset':
      reply = formatStatus(conn.map.resetSettings(cid), conn.cfg.name, !!cid);
      break;
    case 'status':
      reply = formatStatus(conn.map.settingsFor(cid), conn.cfg.name, !!cid);
      break;
    case 'error':
      reply = cmd.message;
      break;
  }
  try {
    await bot.tg.sendMessage(m.chat_id, reply, m.thread_id);
  } catch (err) {
    log(`[${conn.cfg.name}] failed to answer ${m.text.split(/\s+/)[0]}:`, String(err));
  }
  return true;
}

// One bot's single poll handler: demux each update to its route and forward to the
// agent. An update for a chat with no route is dropped (a bot may sit in many
// groups it does not serve); the classic single-route deny is preserved only when
// the bot serves exactly one chat and that route configured a denial message.
async function onBotMessage(bot: Bot, m: TelegramMessage): Promise<void> {
  // Out-of-band /id probe: answer immediately with the chat's identifiers and
  // STOP — it is handled before route resolution so it works in any chat the bot
  // sees, including ones with no route yet (the point is discovering the chat id).
  if (isIdCommand(m.text, bot.username)) {
    const reply = formatChatIdReply({
      chatId: m.chat_id,
      chatType: m.chat_type,
      chatTitle: m.chat_title,
      chatUsername: m.chat_username,
      threadId: m.thread_id,
      isTopic: m.is_topic,
      fromId: m.from_id,
      fromLabel: m.from,
      botName: bot.name,
      botUsername: bot.username,
    });
    try {
      await bot.tg.sendMessage(m.chat_id, reply, m.thread_id);
    } catch (err) {
      log(`[bot ${botLabel(bot)}] failed to answer /id in chat ${m.chat_id}:`, String(err));
    }
    return;
  }

  const conn = resolveRoute(bot.exact, bot.catchAll, m.chat_id, m.thread_id);
  const work = (async () => {
  if (conn) conn.lastChat = { chatId: String(m.chat_id), threadId: m.thread_id ? String(m.thread_id) : '' };
  if (await handleConnectorCommand(bot, conn, m)) return;
  if (!conn) {
    const only = bot.exact.size === 1 && !bot.catchAll ? [...bot.exact.values()][0] : null;
    if (only && only.cfg.deniedMessage) {
      try {
        await bot.tg.sendMessage(m.chat_id, only.cfg.deniedMessage, m.thread_id);
      } catch (err) {
        log(`[bot ${botLabel(bot)}] failed to send denial to chat ${m.chat_id}:`, String(err));
      }
    } else {
      log(`[bot ${botLabel(bot)}] no route for ${chatKey(m.chat_id, m.thread_id)} — ignoring`);
    }
    return;
  }
  await forwardToNode(conn, m);
  })();
  if (conn) conn.inbound = work;
  try { await work; } finally { if (conn?.inbound === work) conn.inbound = null; }
}


// Start (or restart) a bot's single Telegram long-poll loop, if not already
// running. One getUpdates consumer per token — every route on the bot is served
// by this one loop via onBotMessage.
function activateBot(bot: Bot): void {
  if (bot.pollHandle) return;
  bot.pollHandle = bot.tg.poll((m) => onBotMessage(bot, m), (q) => onBotWidgetQuery(bot, q));
  void publishBotCommands(bot);
}

async function publishBotCommands(bot: Bot): Promise<void> {
  try {
    const commands = telegramCommandList();
    await bot.tg.setMyCommands(commands);
    log(`[bot ${botLabel(bot)}] slash menu registered: ${commands.map((c) => `/${c.command}`).join(' ')}`);
  } catch (err) {
    log(`[bot ${botLabel(bot)}] setMyCommands failed (commands still work when typed):`, String(err));
  }
}

// ----- create / restore / remove ----------------------------------------------
// Create a brand-new route live on an already-registered bot: mint a fresh daemon identity,
// set display name + bio, persist, register in the demux, ensure the bot poll is
// running, generate an invite, return the blob to hand out.
async function createConnection(args: {
  name: string;
  botName: string;
  chatId: string;
  threadId: string;
  label: string;
  bio: string;
  payloadMode: PayloadMode;
}): Promise<{ cid: string; address: string; invite: string; botUsername: string }> {
  const bot = bots.get(args.botName);
  if (!bot) throw new Error(`no bot named "${args.botName}" — register it with add_bot`);
  let conn: Connection | null = null;
  let identityCreated = false;
  try {
    // Fail before minting an identity if the slot is taken.
    const slotErr = routeSlotConflict(bot, args.chatId, args.threadId);
    if (slotErr) throw new Error(slotErr);

    const dir = connDir(args.name);
    fs.mkdirSync(dir, { recursive: true });
    const cfg: ConnectionFile = {
      v: 1,
      name: args.name,
      botName: args.botName,
      chatId: args.chatId,
      threadId: args.threadId,
      label: args.label,
      bio: args.bio,
      payloadMode: args.payloadMode,
      deniedMessage: DEFAULT_DENIED,
      peerCid: '',
      peerName: '',
      // Minted once, here, and persisted. See ConnectionFile.leaseToken.
      leaseToken: randomBytes(24).toString('hex'),
      createdAt: new Date().toISOString(),
    };
    const client = await clientFor(cfg);
    conn = makeConnection(client, dir, cfg, bot);
    connections.set(args.name, conn);
    const conflict = registerRoute(conn);
    if (conflict) throw new Error(conflict);

    // The daemon creates the identity (actor type `application`) in its default
    // principal, names it and binds it to THIS route's session. A route identity
    // is reached by invite.
    const made = await client.createIdentity({ name: args.name, type: 'application', bio: args.bio });
    identityCreated = true;
    ownedIdentityNames.add(args.name);
    daemonIdentityNames.add(args.name);
    writeMeta(dir, cfg);
    await registerWidgetCommands(conn);
    watchRoute(conn);
    activateBot(bot); // idempotent — the bot already polls from add_bot

    // bio is embedded in the invite, so generate it AFTER createIdentity set it.
    const invite = await client.generateInvite({});
    const key = isCatchAll(cfg.chatId) ? 'any chat' : chatKey(cfg.chatId, cfg.threadId || undefined);
    log(`[${args.name}] route created (bot ${botLabel(bot)}, ${key})`);
    return {
      cid: made.info.principalCid, address: `${args.name}@${made.info.principalCid}`,
      invite: invite.blob, botUsername: bot.username,
    };
  } catch (err) {
    // Roll back a completed create so a normal retry with the same name works.
    // A hard process crash between createIdentity and writeMeta can leave a
    // name-only orphan in the global daemon; that accepted residual is repaired
    // explicitly with the operator CLI rather than a recovery/provenance layer.
    if (conn && identityCreated) {
      const cleanup = await removeConnection(args.name);
      if (cleanup.error) log(`[${args.name}] cleanup after create failure: ${cleanup.error}`);
    } else if (conn) {
      unregisterRoute(conn);
      conn.watch?.abort();
      connections.delete(args.name);
      try { await conn.client.releaseLease(); } catch { /* best effort */ }
      try { fs.rmSync(connDir(args.name), { recursive: true, force: true }); } catch { /* best effort */ }
    }
    throw err;
  }
}

// Recreate a persisted route on boot. Does NOT start the bot poll — main() starts
// each bot's poll once after all its routes are registered.
async function restoreConnection(name: string): Promise<void> {
  const dir = connDir(name);
  const cfg = readMeta(dir);
  const bot = bots.get(cfg.botName);
  if (!bot) throw new Error(`route "${name}" references unknown bot "${cfg.botName}"`);
  // A legacy route may have no lease token. Mint and persist one so it re-binds
  // once here and remains stable on later starts.
  if (!cfg.leaseToken) {
    cfg.leaseToken = randomBytes(24).toString('hex');
    writeMeta(dir, cfg);
    log(`[${name}] minted a lease token for a legacy route`);
  }
  const client = await clientFor(cfg);
  const conn = makeConnection(client, dir, cfg, bot);

  // Bind by the recorded route name regardless of the one-shot global inventory.
  // chooseIdentity is authoritative for route liveness; the inventory is only
  // reporting and must never cause this call to be skipped.
  try {
    await client.chooseIdentity({ name, force: false });
  } catch (err) {
    await client.close();
    if (err instanceof OursError && err.code === 'NO_SUCH_IDENTITY') {
      throw new Error(
        `route "${name}" has no identity in the daemon at ${daemon?.endpoint}. ` +
        'Either this is the wrong daemon, or the identity was removed — the route is NOT being ' +
        'recreated, because that would mint a new container id and silently break every contact.',
      );
    }
    // In particular BOUND_ELSEWHERE is a hard error. Never force or adopt.
    throw err;
  }
  connections.set(name, conn);
  const conflict = registerRoute(conn);
  if (conflict) throw new Error(conflict);
  // A legacy route may predate the recorded binding (or have missed its contact
  // event); bind its sole contact before commands and the first drain.
  await conn.bindProxy('restore');
  await registerWidgetCommands(conn);
  watchRoute(conn);
  // Anything that arrived while this process was down is already in the daemon;
  // one drain now rather than waiting for the next notification.
  await Promise.all([conn.drainMessages(), conn.drainFiles(), conn.syncReceipts()]);
  log(`[${name}] route restored (bot ${botLabel(bot)})`);
}

async function quiesceRoute(conn: Connection): Promise<void> {
  unregisterRoute(conn);
  conn.watch?.abort();
  await Promise.all([conn.watchHandle, conn.inbound,
    conn.drainMessages.idle(), conn.drainFiles.idle(), conn.syncReceipts.idle()]);
  conn.watch = null;
  conn.watchHandle = null;
}

async function releaseRoute(conn: Connection, terminal = false): Promise<void> {
  try {
    const result = await conn.client.releaseLease();
    if (result.failed > 0) throw new Error('daemon lease cleanup incomplete');
    if (terminal || daemonSelectionOptions().sessionMode === 'external') {
      // Only acknowledged terminal release permits a new owner on next boot.
      // An ack/write crash retains the retired ID and fails closed on restore.
      delete conn.cfg.leaseToken;
      writeMeta(conn.dir, conn.cfg);
    }
  } finally { await conn.client.close(); }
}

interface RemoveConnectionResult {
  found: boolean;
  localRemoved: boolean;
  identityRemoved: boolean;
  identityLeftBehind: boolean;
  error?: string;
}

async function removeConnection(name: string): Promise<RemoveConnectionResult> {
  const conn = connections.get(name);
  if (!conn) {
    // An unrestorable route is absent from the live map. Without its bound
    // session there is no lease to release, so discard the local record and
    // surface the global identity for explicit operator cleanup.
    const dir = connDir(name);
    if (!fs.existsSync(metaPath(dir))) {
      return { found: false, localRemoved: false, identityRemoved: false, identityLeftBehind: false, error: `no connection named "${name}"` };
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      return {
        found: true, localRemoved: false, identityRemoved: false, identityLeftBehind: true,
        error: `deleting ${dir} failed: ${String(err)}`,
      };
    }
    ownedIdentityNames.delete(name);
    const reason = `route "${name}" was not live, so its daemon lease could not be released; identity "${name}" was left behind`;
    log(`[${name}] ${reason}`);
    return {
      found: true, localRemoved: true, identityRemoved: false, identityLeftBehind: true, error: reason,
    };
  }

  await quiesceRoute(conn);
  let identityRemoved = false;
  let removalError = '';
  if (ownedIdentityNames.has(name)) {
    try {
      // Delete the recorded identity while this exact owner is still active.
      await conn.client.removeIdentity({ name });
      identityRemoved = true;
    } catch (err) {
      removalError = `route "${name}" was removed locally, but daemon identity "${name}" was left behind: ${String(err)}`;
    }
  } else {
    removalError = `identity "${name}" was not in the connector-owned name list and was left behind`;
  }
  try { await releaseRoute(conn, true); }
  catch (err) {
    connections.delete(name);
    return {
      found: true, localRemoved: false, identityRemoved, identityLeftBehind: !identityRemoved,
      error: `${removalError} releasing the daemon lease for identity "${name}" failed; local owner record retained: ${String(err)}`,
    };
  }

  connections.delete(name);
  try {
    fs.rmSync(conn.dir, { recursive: true, force: true });
  } catch (err) {
    return {
      found: true, localRemoved: false, identityRemoved, identityLeftBehind: !identityRemoved,
      error: `deleting ${conn.dir} failed: ${String(err)}`,
    };
  }
  ownedIdentityNames.delete(name);
  if (identityRemoved) {
    daemonIdentityNames.delete(name);
    log(`[${name}] route and daemon identity removed`);
  }
  else log(`[${name}] route removed locally; ${removalError}`);
  return {
    found: true,
    localRemoved: true,
    identityRemoved,
    identityLeftBehind: !identityRemoved,
    ...(removalError ? { error: removalError } : {}),
  };
}

// ----- control HTTP API (localhost) -------------------------------------------
function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk: Buffer) => (data += chunk));
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(text);
}

function describeBot(bot: Bot): Record<string, unknown> {
  const routes = [...bot.exact.values()].map((c) => c.cfg.name);
  if (bot.catchAll) routes.push(bot.catchAll.cfg.name);
  return {
    name: bot.name,
    username: bot.username || null,
    tokenMasked: `${bot.token.slice(0, 8)}…`,
    routeCount: routes.length,
    routes,
    polling: bot.pollHandle !== null,
    createdAt: bot.createdAt,
  };
}

async function describeConnection(conn: Connection): Promise<Record<string, unknown>> {
  // Contacts are read from the daemon. The monitoring/control-plane fields this
  // used to report — controlPlaneCid, bound — are gone with messenger
  // manageability; nothing reports them because nothing can be bound any more.
  let contacts: { name: string; cid: string; address: string }[] = [];
  let cid: string | null = null;
  try {
    contacts = (await conn.client.listContacts()).contacts.map((c) => ({
      name: c.name, cid: c.principalCid, address: peerAddress({ peerCid: c.principalCid, peerName: c.name }),
    }));
    cid = (await conn.client.currentIdentity()).principalCid;
  } catch (err) {
    log(`[${conn.cfg.name}] reading route state from the daemon failed:`, String(err));
  }
  return {
    name: conn.cfg.name,
    cid,
    botName: conn.cfg.botName,
    botUsername: conn.bot.username || null,
    chatId: conn.cfg.chatId,
    threadId: conn.cfg.threadId || null,
    label: conn.cfg.label,
    bio: conn.cfg.bio || null,
    payloadMode: conn.cfg.payloadMode,
    deniedMessage: conn.cfg.deniedMessage || DEFAULT_DENIED,
    peerCid: conn.cfg.peerCid || null,
    peerName: conn.cfg.peerName || null,
    peer: peerAddress(conn.cfg) || null,
    contacts,
    createdAt: conn.cfg.createdAt,
  };
}

function startControlServer(): void {
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${CONFIG.controlPort}`);
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, stateDir: STATE_DIR, connections: connections.size, bots: bots.size });
      }

      if (req.method === 'GET' && url.pathname === '/connections') {
        return sendJson(res, 200, { ok: true, connections: await Promise.all([...connections.values()].map(describeConnection)) });
      }

      if (req.method === 'POST' && url.pathname === '/connections') {
        const body = (await readBody(req)) as Record<string, unknown>;
        const name = String(body.name ?? '').trim();
        const botName = String(body.botName ?? '').trim();
        const chatId = String(body.chatId ?? '').trim();
        const threadId = String(body.threadId ?? '').trim();
        const label = String(body.label ?? '').trim();
        const bio = String(body.bio ?? '').trim();
        const payloadMode = String(body.payloadMode ?? 'envelope').trim();
        const bad = routeNameError(name);
        if (bad) return sendJson(res, 400, { ok: false, error: bad });
        if (!botName) return sendJson(res, 400, { ok: false, error: 'botName is required (register a bot with add_bot first)' });
        if (!chatId) return sendJson(res, 400, { ok: false, error: 'chatId is required (use 0 for a catch-all route)' });
        if (payloadMode !== 'plain' && payloadMode !== 'envelope') {
          return sendJson(res, 400, { ok: false, error: 'payloadMode must be "plain" or "envelope"' });
        }
        if (!bots.has(botName)) return sendJson(res, 404, { ok: false, error: `no bot named "${botName}" — register it with add_bot` });
        if (connections.has(name)) return sendJson(res, 409, { ok: false, error: `a connection named "${name}" already exists` });
        try {
          const out = await createConnection({
            name, botName, chatId, threadId, label, bio, payloadMode,
          });
          return sendJson(res, 201, { ok: true, ...out });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: String(err) });
        }
      }

      // ----- bots -----
      if (req.method === 'GET' && url.pathname === '/bots') {
        return sendJson(res, 200, { ok: true, bots: [...bots.values()].map(describeBot) });
      }

      if (req.method === 'POST' && url.pathname === '/bots') {
        const body = (await readBody(req)) as Record<string, unknown>;
        const name = String(body.name ?? '').trim();
        const botToken = String(body.botToken ?? '').trim();
        const bad = routeNameError(name);
        if (bad) return sendJson(res, 400, { ok: false, error: bad });
        if (!botToken) return sendJson(res, 400, { ok: false, error: 'botToken is required' });
        try {
          const out = await addBot(name, botToken);
          return sendJson(res, 201, { ok: true, ...out });
        } catch (err) {
          const msg = String(err);
          return sendJson(res, /already exists|already registered/.test(msg) ? 409 : 400, { ok: false, error: msg });
        }
      }

      const botDelMatch = url.pathname.match(/^\/bots\/(.+)$/);
      if (req.method === 'DELETE' && botDelMatch) {
        const name = decodeURIComponent(botDelMatch[1]);
        const fail = removeBot(name);
        if (fail) return sendJson(res, fail.startsWith('no bot') ? 404 : 409, { ok: false, error: fail });
        return sendJson(res, 200, { ok: true, removed: name });
      }

      // REMOVED WITH MESSENGER MANAGEABILITY: POST /connections/<n>/cp-invite and
      // POST /connections/<n>/bind. They minted an invite for the ours messenger
      // and started the 6-digit control-plane bind. The connector is no longer a
      // managed node, so there is nothing to invite and nothing to bind; the CLI
      // commands that drove them (cp_invite, bind_proxy) are gone too.

      const delMatch = url.pathname.match(/^\/connections\/(.+)$/);
      if (req.method === 'DELETE' && delMatch) {
        const name = decodeURIComponent(delMatch[1]);
        const result = await removeConnection(name);
        if (!result.found) return sendJson(res, 404, { ok: false, error: result.error });
        if (result.error) {
          return sendJson(res, 409, {
            ok: false,
            removed: result.localRemoved ? name : null,
            identityRemoved: result.identityRemoved,
            identityLeftBehind: result.identityLeftBehind,
            error: result.error,
          });
        }
        return sendJson(res, 200, { ok: true, removed: name, identityRemoved: true, identityLeftBehind: false });
      }

      sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      log('control handler error:', String(err));
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' });
    }
  });

  // Bind to loopback only — the control API has no auth and manages bot tokens.
  server.listen(CONFIG.controlPort, CONFIG.controlHost, () => {
    log(`control API on http://${CONFIG.controlHost}:${CONFIG.controlPort} (POST/GET/DELETE /connections)`);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('shutting down…');
    void (async () => {
      const controlClosed = new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      for (const bot of bots.values()) bot.tg.stop();
      for (const conn of connections.values()) conn.watch?.abort();
      await controlClosed;
      await Promise.all([...bots.values()].map(bot => bot.pollHandle));
      const results = await Promise.allSettled([...connections.values()].map(async conn => {
        await quiesceRoute(conn);
        await releaseRoute(conn);
      }));
      const failed = results.filter(result => result.status === 'rejected');
      for (const result of failed) if (result.status === 'rejected') log('terminal route cleanup failed:', String(result.reason));
      process.exit(failed.length ? 1 : 0);
    })().catch(err => { log('shutdown failed:', String(err)); process.exit(1); });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// The contact-restore retry timer went with contactRestoreSweep — the daemon
// runs its own sweep, and a second one here would be a client retrying repairs
// on a session it does not hold. The 'contact_restored' notify is observability
// now (see watchRoute), not a trigger.

// ----- startup ----------------------------------------------------------------
async function main(): Promise<void> {
  log(`booting (config ${STATE_DIR})`);
  daemon = await attachToDaemon();

  // 1. Load the bot registry first (one TelegramClient per bot; no poll yet).
  const botRecs = loadBotRegistry();
  for (const rec of botRecs) instantiateBot(rec);
  if (botRecs.length) log(`loaded ${botRecs.length} bot(s): ${botRecs.map((b) => b.name).join(', ')}`);

  // 2. Restore persisted routes; each resolves its bot by name.
  const names = listPersistedNames();
  for (const name of names) ownedIdentityNames.add(name);
  const visibleOwned = names.filter((name) => daemonIdentityNames.has(name));
  const missingOwned = names.filter((name) => !daemonIdentityNames.has(name));
  if (visibleOwned.length) log(`daemon inventory includes connector routes: ${visibleOwned.join(', ')}`);
  if (missingOwned.length) {
    log(`daemon inventory does not include connector routes: ${missingOwned.join(', ')} — attempting authoritative chooseIdentity for each`);
  }
  if (names.length === 0) {
    log('no persisted routes — add a bot with `add_bot`, then a route with `add_new_connection`');
  } else {
    log(`restoring ${names.length} route(s): ${names.join(', ')}`);
    for (const name of names) {
      try {
        await restoreConnection(name);
      } catch (err) {
        log(`failed to restore "${name}":`, String(err));
      }
    }
  }

  // Optional input is applied before the control API reports readiness.
  // Persisted routes that failed to restore must not be recreated implicitly.
  const requestedRoutes = new Map([...connections].map(([name, connection]) => [name, connection.cfg]));
  await applyProvision(STATE_DIR, {
    bots, connections: requestedRoutes,
    addBot: async (name, token) => {
      const bad = routeNameError(name);
      if (bad) throw new Error(bad);
      return addBot(name, token);
    },
    createConnection: async route => {
      if (names.includes(route.name)) throw new Error(`Provisioned route "${route.name}" failed to restore; repair it before retrying`);
      const bad = routeNameError(route.name);
      if (bad) throw new Error(bad);
      const result = await createConnection(route);
      requestedRoutes.set(route.name, connections.get(route.name)!.cfg);
      return result;
    },
  });

  // 3. One poll loop per REGISTERED bot — even with zero routes — so the built-in
  // /id probe answers in any chat the bot is in (you use it to discover the chat
  // id for the bot's first route). getMe refresh is best-effort: a transient
  // failure leaves the stored username in place rather than stopping the poll.
  for (const bot of bots.values()) {
    try {
      if (!bot.username) bot.username = (await bot.tg.getMe()).username;
    } catch (err) {
      log(`[bot ${botLabel(bot)}] getMe failed (polling anyway):`, String(err));
    }
    activateBot(bot);
  }

  startControlServer();
  log(`ready (bots=${bots.size}, routes=${connections.size})`);
}

main().catch((err) => {
  log(`fatal startup error: ${err?.stack ?? err}`);
  process.exit(1);
});
