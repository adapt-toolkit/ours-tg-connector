#!/usr/bin/env node
// End-to-end voice-note speech-to-text coverage for the daemon-attached connector.
// The test starts a daemon through the released operator CLI, connects two public
// SDK clients, and asserts the message envelope and file observed by the receiver.
// Telegram download and the STT provider call are stubbed, so no bot or provider
// key is required. The local forwardVoice helper mirrors connector.ts's
// STT/send-audio decision because connector.ts starts main() when imported.
//
// Run: node_modules/.bin/tsx tests/voice.test.mjs  (it imports .ts sources directly)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildEnvelope, attachmentMeta, VOICE_MESSAGE_MIME } from '../src/envelope.ts';
import { transcribe } from '../src/stt.ts';
import { freePort, startExternalDaemon } from './external-daemon.mjs';

const DAEMON_STATE = mkdtempSync(join(tmpdir(), 'tg-voice-daemon-'));
const PORT = await freePort();
const { attachOursClient } = await import('@ours.network/sdk');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function assert(cond, msg) {
  if (cond) console.log(`  ✓ ${msg}`);
  else { console.log(`  ✗ ${msg}`); failures++; }
}
const log = (...p) => { if (process.env.VERBOSE) process.stderr.write(`[host] ${p.join(' ')}\n`); };

// Cosmetic label helper — a verbatim copy of connector.ts sttEngineLabel.
function sttEngineLabel(baseUrl) {
  try { return new URL(baseUrl).hostname.replace(/^api\./, '').split('.')[0]; } catch { return 'stt'; }
}

// Faithful mirror of connector.ts forwardToNode's STT + send decision, for one
// target. Uses the REAL transcribe()/buildEnvelope(); returns whether a file was
// sent so the test can cross-check against the Agent's file inbox.
async function forwardVoice(client, targetCid, m, resolved, CONFIG) {
  let transcription;
  const kind = m.attachment?.kind;
  if (CONFIG.sttEnabled && kind && CONFIG.sttKinds.includes(kind) && resolved?.ok) {
    const engine = sttEngineLabel(CONFIG.sttBaseUrl);
    if (resolved.bytes.length > CONFIG.sttMaxBytes) {
      transcription = { status: 'error', error: 'too_large', engine, model: CONFIG.sttModel };
    } else {
      const meta = attachmentMeta(m.attachment, m.message_id);
      globalThis.__connectorStt?.(true);
      let r;
      try {
        r = await transcribe(resolved.bytes, meta.filename, meta.mime, {
          baseUrl: CONFIG.sttBaseUrl, apiKey: CONFIG.sttApiKey, model: CONFIG.sttModel,
          language: CONFIG.sttLanguage || undefined, timeoutMs: CONFIG.sttTimeoutMs,
        });
      } finally {
        globalThis.__connectorStt?.(false);
      }
      transcription = r.ok
        ? { status: 'ok', text: r.text, engine, model: CONFIG.sttModel, lang: r.lang }
        : { status: 'error', error: r.error, engine, model: CONFIG.sttModel };
    }
  }
  const sendAudio = !!(resolved?.ok) && !(transcription?.status === 'ok' && !CONFIG.forwardVoiceAudio);
  let fileWireId;
  if (m.attachment && resolved?.ok && sendAudio) {
    const meta = attachmentMeta(m.attachment, m.message_id);
    // data_base64, not a path — the bytes came off Telegram and are in memory.
    const r = await client.sendFile({
      contact: targetCid,
      data_base64: Buffer.from(resolved.bytes).toString('base64'),
      filename: meta.filename,
      mime: meta.mime,
    });
    fileWireId = 'wireId' in r ? r.wireId : undefined;
  }
  const body = buildEnvelope(m, sendAudio ? resolved : undefined, fileWireId, transcription);
  await client.sendMessage({ contact: targetCid, text: body });
  return { sentFile: !!fileWireId };
}

async function main() {
  console.log('=== ours-tg-connector voice STT e2e (daemon-attached) ===\n');
  const handle = await startExternalDaemon({ stateDir: DAEMON_STATE, port: PORT });
  const URL_ = handle.url;
  // Two sessions in ONE daemon: the route ("Connector") and the proxy agent.
  // Different lease tokens, because the token IS the session.
  const connector = await attachOursClient({
    endpoint: URL_, stateDir: DAEMON_STATE, leaseToken: 'voice-connector-tok',
  });
  const agent = await attachOursClient({
    endpoint: URL_, stateDir: DAEMON_STATE, leaseToken: 'voice-agent-tok',
  });
  await connector.createIdentity({ name: 'Connector', type: 'application', bio: '' });
  // The agent reaches the connector by invite, so it lives in another principal.
  await agent.createPrincipal({ handle: 'voice-agent' });
  await agent.createIdentity({ name: 'Agent', type: 'agent', bio: '', principal: 'voice-agent' });

  // Become contacts (connector invites, agent redeems) — connector can then send
  // to the agent by name, exactly like a route → proxy agent.
  // A client addresses a contact by NAME, not by container id — the daemon
  // resolves it. `agent.cid` no longer exists here: there is no packet object.
  const AGENT_NAME = 'Agent';
  const inv = await connector.generateInvite({});
  await agent.addContact({ invite: inv.blob });
  console.log('  waiting for handshake + accept round trip…');
  for (let i = 0; i < 600; i++) {
    if ((await agent.listContacts()).contacts.length > 0) break;
    await sleep(200);
  }

  // Drain the agent's message + file inboxes and return what arrived for the last send.
  // THE BYTES ARE NOT IN THE RESULT ANY MORE, and the difference is a trap worth
  // naming: the old renderFiles() returned `bytes` as a Buffer of CONTENT; the
  // typed getFiles() returns `bytes` as the byte COUNT and writes the content into
  // the daemon-owned identity folder, where GET /files/<wire_id> serves it back.
  // Same field name, different meaning — `.bytes.equals(opus)` failed with
  // "Cannot read properties of undefined" rather than a type error, because a
  // string has no .equals.
  const contentOf = async (row) => Buffer.from(await agent.fetchFile(row.wire_id));

  // A fetch spy that counts ONLY the CONNECTOR's own STT call.
  //
  // TWO THINGS BROKE THE OLD BLANKET SPY, and the second one is a finding rather
  // than a test problem.
  //
  // 1. OursClient talks to the daemon over fetch, so a wholesale stub intercepts
  //    daemon traffic too. (In practice OursClient captures globalThis.fetch at
  //    CONSTRUCTION, so it escaped — but that is luck, not design, and a spy that
  //    depends on it is a spy waiting to invert.)
  //
  // 2. THE DAEMON RUNS ITS OWN SPEECH-TO-TEXT. When the agent's getFiles() pulls
  //    a received voice note, the SDK transcribes it daemon-side through its own
  //    openai-compatible provider — the stack says so:
  //        at Object.O [as openai-compatible] (@ours.network/sdk/dist/…)
  //    It hits the SAME provider URL as the connector's src/stt.ts, so a
  //    URL-matching spy cannot tell the two apart and "the provider was never
  //    called" fails against a connector that correctly did not call it.
  //
  //    THE CONSEQUENCE IS BIGGER THAN THIS TEST AND IS REPORTED SEPARATELY: the
  //    connector's `sttEnabled: false` no longer means "this audio is not sent to
  //    an STT provider". It means "the CONNECTOR does not send it"; the daemon
  //    may still, on the receiving side, under its own configuration. That is a
  //    privacy-relevant boundary between connector and daemon configuration and
  //    is not something to hide by loosening an assertion.
  //
  // So the spy is scoped by ORIGIN, not by URL: `connectorSttInFlight` is set
  // only around the connector's own transcribe() call.
  let connectorSttInFlight = false;
  globalThis.__connectorStt = (on) => { connectorSttInFlight = on; };
  const sttSpy = (respond) => {
    let called = false;
    const real = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      if (connectorSttInFlight && url.startsWith(baseCfg.sttBaseUrl)) {
        called = true;
        return respond();
      }
      return real(input, init);
    };
    return { was: () => called, restore: () => { globalThis.fetch = real; } };
  };

  async function drainAgent() {
    await sleep(2500); // let delivery settle
    const msgs = (await agent.getMessages()).messages;
    const files = (await agent.getFiles()).files;
    const env = msgs.length === 1 ? JSON.parse(msgs[0].text) : null;
    return { count: msgs.length, env, files };
  }

  // A caption-less Telegram voice note (m.text === '') with resolved Opus bytes.
  const voiceMsg = (id = 700) => ({
    update_id: id, message_id: id, chat_id: 555, chat_type: 'private', is_topic: false,
    from: 'Alice', from_id: 555, text: '', date: 1750602602,
    attachment: { kind: 'voice', file_id: `vf-${id}`, mime_type: 'audio/ogg', file_size: 2048 },
  });
  // Placeholder bytes with the expected container/codec signatures; no real
  // Telegram media or user content is used by this test.
  const opus = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('OpusHead'), Buffer.alloc(640)]);
  const resolvedOk = { ok: true, bytes: opus };

  const realFetch = globalThis.fetch;
  // Base config uses the documented defaults; each scenario overrides as needed.
  const baseCfg = {
    sttEnabled: false, sttApiKey: 'sk-dummy-test', sttBaseUrl: 'https://api.groq.com/openai/v1',
    sttModel: 'whisper-large-v3-turbo', sttLanguage: '', sttKinds: ['voice'],
    sttMaxBytes: 5 * 1024 * 1024, sttTimeoutMs: 5000, forwardVoiceAudio: false,
  };

  try {
    // Successful transcript reaches the agent as text; audio is omitted by default.
    console.log('\n-- transcribe, text-only (forwardVoiceAudio:false) --');
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ text: 'ship it friday', language: 'en' }) });
    let r = await forwardVoice(connector, AGENT_NAME, voiceMsg(701), resolvedOk, { ...baseCfg, sttEnabled: true });
    let a = await drainAgent();
    assert(a.env && a.env.text === 'ship it friday', 'agent envelope text equals the spoken phrase');
    assert(a.env && a.env.transcription?.status === 'ok' && a.env.transcription.engine === 'groq' && a.env.transcription.model === 'whisper-large-v3-turbo', 'transcription block is ok with engine + model');
    assert(!r.sentFile && a.files.length === 0, 'default text-only mode sends no file');
    assert(a.env && a.env.attachment === undefined, 'default text-only envelope has no attachment block');

    // forwardVoiceAudio:true sends both the file and attachment + transcription metadata.
    console.log('\n-- forwardVoiceAudio:true --');
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ text: 'hello there' }) });
    r = await forwardVoice(connector, AGENT_NAME, voiceMsg(702), resolvedOk, { ...baseCfg, sttEnabled: true, forwardVoiceAudio: true });
    a = await drainAgent();
    assert(a.env && a.env.text === 'hello there', 'text remains folded in forward mode');
    assert(r.sentFile && a.files.length === 1 && (await contentOf(a.files[0])).equals(opus), 'audio is also delivered via send_file with bytes intact');
    assert(a.env && a.env.attachment && a.env.attachment.wire_id && a.env.attachment.transport === 'send_file', 'envelope carries the attachment block with a wire_id');
    assert(a.files[0].filename === 'voice_702.ogg' && a.env.attachment.filename === a.files[0].filename,
      'send_file and envelope share the safe .ogg filename');
    assert(a.files[0].mime === VOICE_MESSAGE_MIME && a.env.attachment.mime === a.files[0].mime,
      'send_file and envelope share the exact ours-mcp voice MIME');
    assert(a.env && a.env.transcription?.status === 'ok', 'transcription block is also present');

    // Provider failure degrades gracefully to .ogg forwarding with status:error.
    console.log('\n-- STT failure (HTTP 401) degrades to file forward --');
    globalThis.fetch = async () => ({ ok: false, status: 401, text: async () => 'invalid api key' });
    r = await forwardVoice(connector, AGENT_NAME, voiceMsg(703), resolvedOk, { ...baseCfg, sttEnabled: true, sttApiKey: 'sk-bad' });
    a = await drainAgent();
    assert(r.sentFile && a.files.length === 1, '.ogg is still delivered on STT failure');
    assert(a.env && a.env.transcription?.status === 'error' && /401/.test(a.env.transcription.error), 'transcription.status:error captures the provider failure');
    assert(a.env && a.env.text === '', 'text stays empty when no transcript is available');
    assert(a.env && a.env.attachment && a.env.attachment.wire_id, 'attachment block announces the forwarded audio');
    assert(a.files[0].mime === VOICE_MESSAGE_MIME && a.env.attachment.mime === VOICE_MESSAGE_MIME,
      'STT failure fallback remains recognizable as a voice message');

    // Enabled STT with no local/provider key is another graceful fallback: the
    // STT client short-circuits and the original bytes remain available.
    console.log('\n-- no local STT credential degrades to file forward --');
    const spyNoKey = sttSpy(() => ({ ok: true, status: 200, json: async () => ({ text: 'must not run' }) }));
    r = await forwardVoice(connector, AGENT_NAME, voiceMsg(706), resolvedOk,
      { ...baseCfg, sttEnabled: true, sttApiKey: '' });
    a = await drainAgent();
    spyNoKey.restore();
    assert(!spyNoKey.was(), 'missing local STT credential never calls the provider');
    assert(a.env?.transcription?.status === 'error' && /no STT api key/i.test(a.env.transcription.error),
      'missing local STT credential is reported without a secret');
    assert(r.sentFile && (await contentOf(a.files[0])).equals(opus) && a.files[0].mime === VOICE_MESSAGE_MIME,
      'missing local STT credential forwards unchanged marked OGG/Opus bytes');

    // Size guard: bytes over sttMaxBytes skip STT and forward the .ogg.
    console.log('\n-- size guard (over sttMaxBytes) --');
    const spySize = sttSpy(() => ({ ok: true, status: 200, json: async () => ({ text: 'should not run' }) }));
    r = await forwardVoice(connector, AGENT_NAME, voiceMsg(704), resolvedOk, { ...baseCfg, sttEnabled: true, sttMaxBytes: 100 });
    a = await drainAgent();
    spySize.restore();
    assert(!spySize.was(), 'STT endpoint is not called when over the size guard');
    assert(a.env && a.env.transcription?.status === 'error' && a.env.transcription.error === 'too_large', 'size guard reports transcription.status:error error:too_large');
    assert(r.sentFile && a.files.length === 1, '.ogg is forwarded despite skipped STT');
    assert(a.files[0].mime === VOICE_MESSAGE_MIME && a.env.attachment.mime === VOICE_MESSAGE_MIME,
      'oversized-for-STT fallback carries the exact voice MIME');

    // sttEnabled:false yields a file + empty text + attachment, with no transcription.
    console.log('\n-- sttEnabled:false ⇒ marked file fallback --');
    const spyOff = sttSpy(() => ({ ok: true, status: 200, json: async () => ({ text: 'x' }) }));
    r = await forwardVoice(connector, AGENT_NAME, voiceMsg(705), resolvedOk, { ...baseCfg, sttEnabled: false });
    a = await drainAgent();
    spyOff.restore();
    assert(!spyOff.was(), 'no STT call is made when disabled');
    assert(a.env && a.env.text === '' && a.env.transcription === undefined, 'disabled STT yields text:"" and no transcription field');
    assert(r.sentFile && a.files.length === 1 && a.env.attachment && a.env.attachment.wire_id,
      '.ogg is forwarded with a correlated attachment block');
    assert((await contentOf(a.files[0])).equals(opus) && a.files[0].mime === VOICE_MESSAGE_MIME,
      'disabled STT forwards unchanged bytes with the exact voice MIME');
    assert(a.env.attachment.mime === a.files[0].mime && a.env.attachment.filename === a.files[0].filename,
      'disabled-STT file and envelope metadata correlate exactly');

    // Semantic kind is the source of truth. A normal audio attachment can also
    // be OGG, but must not opt into ours-mcp voice-message handling.
    console.log('\n-- ordinary non-voice OGG stays ordinary audio --');
    const ordinaryOgg = {
      ...voiceMsg(707), text: 'music clip',
      attachment: {
        kind: 'audio', file_id: 'audio-707', file_name: 'recording.ogg',
        mime_type: 'audio/ogg', file_size: opus.length,
      },
    };
    r = await forwardVoice(connector, AGENT_NAME, ordinaryOgg, resolvedOk,
      { ...baseCfg, sttEnabled: false });
    a = await drainAgent();
    assert(r.sentFile && a.files[0].mime === 'audio/ogg' && a.files[0].filename === 'recording.ogg',
      'ordinary OGG send_file metadata remains unmarked');
    assert(a.env.attachment.kind === 'audio' && a.env.attachment.mime === 'audio/ogg',
      'ordinary OGG envelope metadata remains non-voice');

    // Voice metadata is never trusted for the filename or base MIME: Telegram's
    // semantic `voice` field is enough to select the fixed OGG/Opus contract.
    console.log('\n-- malformed voice metadata is normalized safely --');
    const malformedVoice = {
      ...voiceMsg(708),
      attachment: {
        kind: 'voice', file_id: 'voice-708', file_name: '../../escape.bin',
        mime_type: 'application/octet-stream', file_size: opus.length,
      },
    };
    r = await forwardVoice(connector, AGENT_NAME, malformedVoice, resolvedOk,
      { ...baseCfg, sttEnabled: false });
    a = await drainAgent();
    assert(r.sentFile && a.files[0].filename === 'voice_708.ogg' && a.files[0].mime === VOICE_MESSAGE_MIME,
      'malformed semantic voice gets a safe .ogg filename and exact MIME');
    assert(a.env.attachment.filename === a.files[0].filename && a.env.attachment.mime === a.files[0].mime,
      'normalized malformed metadata agrees across file and envelope channels');
  } finally {
    globalThis.fetch = realFetch;
    await handle.close();
    rmSync(DAEMON_STATE, { recursive: true, force: true });
  }

  console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
