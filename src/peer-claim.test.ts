import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { Store } from "./store";

// Store.peerClaim — the GET /peers/agents/:id answer (2026-12-22 recycle grace).
let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "peer-claim-"));
  store = new Store(join(dir, "wire.db"));
  store.upsertAgent({ id: "fondant", display_name: "fondant", pubkey: "pk", permanent: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const db = () => (store as any).db;

describe("Store.peerClaim", () => {
  test("connected session → live", () => {
    store.createSession("fondant");
    expect(store.peerClaim("fondant")).toBe("live");
  });

  test("stale session, last heartbeat 20 s ago → grace", () => {
    const s = store.createSession("fondant");
    db().prepare("UPDATE agent_sessions SET status = 'stale', last_heartbeat = ? WHERE id = ?").run(Date.now() - 20_000, s.id);
    expect(store.peerClaim("fondant")).toBe("grace");
  });

  test("session rows purged, last_session_end_at 30 s ago → grace", () => {
    db().prepare("UPDATE agents SET last_session_end_at = ? WHERE id = 'fondant'").run(Date.now() - 30_000);
    expect(store.peerClaim("fondant")).toBe("grace");
  });

  test("never had a session (bare row, fournil 2026-06-30) → null", () => {
    expect(store.peerClaim("fondant")).toBeNull();
  });

  test("ended 61 s ago → null", () => {
    const now = Date.now();
    const s = store.createSession("fondant");
    store.disconnectSession(s.id);
    db().prepare("UPDATE agent_sessions SET disconnected_at = ? WHERE id = ?").run(now - 61_000, s.id);
    db().prepare("UPDATE agents SET last_session_end_at = ? WHERE id = 'fondant'").run(now - 61_000);
    expect(store.peerClaim("fondant", now)).toBeNull();
  });

  test("reaped permanent agent, ended 5 s ago → null", () => {
    const s = store.createSession("fondant");
    store.disconnectSession(s.id);
    db().prepare("UPDATE agents SET reaped_at = ? WHERE id = 'fondant'").run(Date.now());
    expect(store.peerClaim("fondant")).toBeNull();
  });

  test("ephemeral agent, ended 5 s ago → null", () => {
    store.upsertAgent({ id: "lane", display_name: "lane", pubkey: "pk2", permanent: false });
    const s = store.createSession("lane");
    store.disconnectSession(s.id);
    expect(store.peerClaim("lane")).toBeNull();
  });

  test("unknown id → null", () => {
    expect(store.peerClaim("nobody")).toBeNull();
  });
});
