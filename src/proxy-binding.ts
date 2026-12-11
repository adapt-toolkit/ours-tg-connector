// Proxy-agent binding for a route (cfg.peerCid + cfg.peerName).
//
// The route's proxy agent is the one contact its identity has, recorded as its
// address: the peer principal CID plus the peer identity name. Several identities
// can share one principal CID, so the CID alone never identifies the agent. A
// route binds it once, from the authenticated daemon contact list, never from an
// event payload, a display name or command arguments:
//   - a configured non-empty binding is never changed;
//   - exactly one contact with a well-formed principal CID and name binds it;
//   - zero or several contacts, a malformed address, a list error or a write error
//     leave the route unbound (widget commands refuse; ordinary messages keep
//     their existing fallback), and the next trigger re-evaluates.
// The binding is written to disk before it becomes visible in memory, and
// evaluations are serialized per route, so a racing contact event can never
// replace the first durable binding.
//
// Triggers: route restore (covers legacy routes created before the binding was
// recorded, or whose contact event was missed) and every contact-added event.

export const CONTAINER_ID = /^[0-9A-F]{64}$/;

/** A remote address: the peer principal CID and the peer identity name. */
export interface PeerAddress { peerCid: string; peerName: string }
/** The fields of a daemon contact row the binder reads: the remote identity name and its principal CID. */
export interface ProxyContact { remote: string; principalCid: string }

/** `name@<principal CID>` for a bound peer, '' while unbound. */
export function peerAddress(peer: Partial<PeerAddress> | null | undefined): string {
  return peer && peer.peerCid && peer.peerName ? `${peer.peerName}@${peer.peerCid}` : '';
}

export interface ProxyBindingDeps {
  current(): string; // the in-memory binding as an address ('' when unbound)
  listContacts(): Promise<ProxyContact[]>;
  persist(peer: PeerAddress): void; // durable write of the route metadata with this binding; throws on failure
  commit(peer: PeerAddress): void; // expose the binding in memory (after persist succeeded)
  log(msg: string): void;
}

export type BindOutcome = 'bound' | 'kept' | 'none' | 'ambiguous' | 'invalid' | 'error';

export function makeProxyBinder(deps: ProxyBindingDeps): (reason: string) => Promise<BindOutcome> {
  let chain: Promise<unknown> = Promise.resolve();
  const evaluate = async (reason: string): Promise<BindOutcome> => {
    if (deps.current()) return 'kept';
    let contacts: ProxyContact[];
    try {
      contacts = await deps.listContacts();
    } catch (err) {
      deps.log(`proxy agent not bound (${reason}): listing contacts failed: ${String(err)}`);
      return 'error';
    }
    // A concurrent evaluation may have bound it while we waited.
    if (deps.current()) return 'kept';
    if (contacts.length === 0) return 'none';
    if (contacts.length > 1) {
      deps.log(`proxy agent not bound (${reason}): the route has ${contacts.length} contacts; widgets stay unavailable until exactly one remains`);
      return 'ambiguous';
    }
    const [only] = contacts;
    if (typeof only.principalCid !== 'string' || !CONTAINER_ID.test(only.principalCid)
      || typeof only.remote !== 'string' || !only.remote) {
      deps.log(`proxy agent not bound (${reason}): the only contact has a malformed address`);
      return 'invalid';
    }
    const peer: PeerAddress = { peerCid: only.principalCid, peerName: only.remote };
    try {
      deps.persist(peer);
    } catch (err) {
      deps.log(`proxy agent not bound (${reason}): saving the binding failed: ${String(err)}`);
      return 'error';
    }
    deps.commit(peer);
    deps.log(`proxy agent bound (${reason}): ${peerAddress(peer)}`);
    return 'bound';
  };
  return (reason) => {
    const run = chain.then(() => evaluate(reason));
    chain = run.catch(() => undefined);
    return run;
  };
}
