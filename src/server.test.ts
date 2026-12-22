import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import pino from "pino";
import { Store } from "./store";
import { Router } from "./router";
import { MessageEmitter } from "./emitter";
import { HeartbeatScheduler } from "./heartbeat";
import { createServer } from "./server";

const TOKEN = "test-dashboard-token";
const log = pino({ level: "silent" });

let tmpDir: string;
let store: Store;
let server: ReturnType<typeof createServer>;
let baseUrl: string;
let prevToken: string | undefined;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "wire-server-"));
  store = new Store(join(tmpDir, "wire.db"));
  store.upsertAgent({ id: "fondant", display_name: "fondant", pubkey: "pk-fondant", permanent: true });

  const emitter = new MessageEmitter();
  const router = new Router(store, emitter, log);
  const heartbeats = new HeartbeatScheduler(store, router, log);

  // Operator auth via dashboard token lets the test bypass JWT signing.
  prevToken = process.env.WIRE_DASHBOARD_TOKEN;
  process.env.WIRE_DASHBOARD_TOKEN = TOKEN;

  server = createServer({
    port: 0, store, router, emitter, log, heartbeats,
    serverPlugins: [
      { name: "plugin-svc", agentId: "plugin-svc", events: [] }, // no allowedPeers → fail closed
      { name: "crew-like", agentId: "crew-like", events: [], allowedPeers: ["laptop"] },
    ],
  });
  baseUrl = `http://localhost:${server.port}`;
});

afterEach(() => {
  server.stop(true);
  if (prevToken === undefined) delete process.env.WIRE_DASHBOARD_TOKEN;
  else process.env.WIRE_DASHBOARD_TOKEN = prevToken;
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

describe("Linear OAuth callbacks — durable no-secret redirects", () => {
  for (const persona of ["fondant", "brioche"] as const) {
    const displayName = persona[0].toUpperCase() + persona.slice(1);

    test(`${persona} is publicly reachable for Linear app configuration`, async () => {
      const res = await fetch(`${baseUrl}/oauth/${persona}/linear/callback`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(`${displayName} Linear OAuth callback is ready.`);
    });

    for (const param of ["code", "state", "error"] as const) {
      test(`${persona} fails closed without reflecting ${param}`, async () => {
        const secretValue = `${param}-must-not-be-reflected`;
        const res = await fetch(
          `${baseUrl}/oauth/${persona}/linear/callback?${param}=${secretValue}`,
        );
        const body = await res.text();
        expect(res.status).toBe(400);
        expect(body).not.toContain(secretValue);
        expect(body).toContain("client_credentials");
      });
    }
  }
});

function register(body: Record<string, unknown>) {
  return fetch(`${baseUrl}/agents/fondant/webhooks?token=${TOKEN}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("WebAuthn auth — assertion is actually verified (no credential-id bypass)", () => {
  function loginVerify(body: Record<string, unknown>) {
    return fetch(`${baseUrl}/auth/login/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("login with a malformed (incomplete) assertion is rejected 400", async () => {
    const res = await loginVerify({ id: "anything", response: { clientDataJSON: "x" } });
    expect(res.status).toBe(400);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  test("login with an unknown credential id is rejected 401", async () => {
    const res = await loginVerify({
      id: "no-such-cred",
      rawId: "no-such-cred",
      response: { clientDataJSON: "e30", authenticatorData: "AA", signature: "AA" },
      type: "public-key",
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  test("CRITICAL: a credential that EXISTS but presents a bogus assertion gets NO session", async () => {
    // This is the exact bypass that existed before: the old handler issued a
    // session whenever getCredential(id) returned a row, with no signature
    // check. Insert a real credential row, then present garbage — must fail.
    store.createOperator("op-1", "Owner", "owner", "tok-1");
    store.upsertCredential("cred-1", "op-1", Buffer.from([1, 2, 3, 4]), 0);

    const res = await loginVerify({
      id: "cred-1",
      rawId: "cred-1",
      response: {
        clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: "fake", origin: "https://evil.example" })).toString("base64url"),
        authenticatorData: Buffer.from([0, 0, 0]).toString("base64url"),
        signature: Buffer.from([9, 9, 9]).toString("base64url"),
      },
      type: "public-key",
    });

    expect([400, 401]).toContain(res.status); // rejected, not authenticated
    expect(res.headers.get("set-cookie")).toBeNull();
    const json = await res.json() as { authenticated?: boolean };
    expect(json.authenticated).toBeUndefined();
  });

  test("registration is closed once an owner exists (403)", async () => {
    store.createOperator("op-owner", "Owner", "owner", "tok-owner");
    store.upsertCredential("owner-cred", "op-owner", Buffer.from([1]), 0);
    const res = await fetch(`${baseUrl}/auth/register/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "x", rawId: "x", response: { attestationObject: "AA", clientDataJSON: "e30" }, type: "public-key" }),
    });
    expect(res.status).toBe(403);
  });
});

describe("GET /peers/agents/:id — claims DELIVERABILITY (live session), not mere registration", () => {
  // Regression: a peer that holds only an agent row (registered here but
  // connected on another broker, or a stale row) must NOT claim the agent,
  // or the sender's findPeerForAgent forwards to a broker where it's offline
  // and the message is silently stored, never delivered (2026-06-30 fournil
  // hijack of brioche/fondant/herald).
  test("registered agent with NO live session → 404", async () => {
    // "fondant" is upserted in beforeEach (agent row) but has no session.
    const res = await fetch(`${baseUrl}/peers/agents/fondant`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, id: "fondant" });
  });

  test("agent with a connected session → 200", async () => {
    store.createSession("fondant");
    const res = await fetch(`${baseUrl}/peers/agents/fondant`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id: "fondant", live: true });
  });

  test("unknown agent → 404", async () => {
    const res = await fetch(`${baseUrl}/peers/agents/nobody`);
    expect(res.status).toBe(404);
  });

  // 2026-12-22 recycle grace: EC2 dropped vacherin->fondant as
  // unicast_unknown_dest during fondant's ~10 s recycle gap on Terrapin.
  test("permanent agent, session ended 5 s ago (recycle gap) → 200 live:false", async () => {
    const sid = store.createSession("fondant").id;
    store.disconnectSession(sid);
    const res = await fetch(`${baseUrl}/peers/agents/fondant`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id: "fondant", live: false });
  });

  test("permanent agent, session ended 61 s ago (grace expired, stale row) → 404", async () => {
    const sid = store.createSession("fondant").id;
    store.disconnectSession(sid);
    const old = Date.now() - 61_000;
    (store as any).db.prepare("UPDATE agent_sessions SET disconnected_at = ? WHERE id = ?").run(old, sid);
    (store as any).db.prepare("UPDATE agents SET last_session_end_at = ? WHERE id = 'fondant'").run(old);
    const res = await fetch(`${baseUrl}/peers/agents/fondant`);
    expect(res.status).toBe(404);
  });

  test("ephemeral lane, session ended 5 s ago → 404 (no grace for lanes)", async () => {
    store.upsertAgent({ id: "eng-1-lane", display_name: "eng-1-lane", pubkey: "pk-lane", permanent: false });
    const sid = store.createSession("eng-1-lane").id;
    store.disconnectSession(sid);
    const res = await fetch(`${baseUrl}/peers/agents/eng-1-lane`);
    expect(res.status).toBe(404);
  });
});

describe("GET /agents/:id/peek — Wire self-report, not crews.db", () => {
  test("404 when the agent is not registered", async () => {
    const res = await fetch(`${baseUrl}/agents/nobody/peek?token=${TOKEN}`);
    expect(res.status).toBe(404);
    const body = await res.json() as { error: string };
    expect(body.error).toContain("not registered");
  });

  test("401 without operator auth", async () => {
    const res = await fetch(`${baseUrl}/agents/fondant/peek`);
    expect(res.status).toBe(401);
  });

  test("uses store self-report and injected peekScreen (never crews.db)", async () => {
    store.upsertAgent({
      id: "peekme",
      display_name: "peekme",
      pubkey: "pk-peekme",
      permanent: true,
      run_as_uid: "fondant",
      screen_name: "fondant",
    });
    server.stop(true);
    const emitter = new MessageEmitter();
    const router = new Router(store, emitter, log);
    const heartbeats = new HeartbeatScheduler(store, router, log);
    const seen: unknown[] = [];
    server = createServer({
      port: 0, store, router, emitter, log, heartbeats,
      peekScreen: (agent) => {
        seen.push(agent);
        return { ok: true, agent_id: agent.id, screen_name: agent.screen_name || agent.id, run_as_uid: agent.run_as_uid || agent.id, output: "SCREEN DUMP" };
      },
    });
    baseUrl = `http://localhost:${server.port}`;
    const res = await fetch(`${baseUrl}/agents/peekme/peek?token=${TOKEN}`);
    expect(res.status).toBe(200);
    const body = await res.json() as { output: string; run_as_uid: string; screen_name: string };
    expect(body.output).toBe("SCREEN DUMP");
    expect(body.run_as_uid).toBe("fondant");
    expect(body.screen_name).toBe("fondant");
    expect(seen).toEqual([{ id: "peekme", run_as_uid: "fondant", screen_name: "fondant", ssh_host: null }]);
  });
});

describe("POST /agents/:id/message — operator IPC", () => {
  test("401 without operator auth", async () => {
    const res = await fetch(`${baseUrl}/agents/fondant/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hi" }),
    });
    expect(res.status).toBe(401);
  });

  test("200 even with no SSE — store is the primary path; replay on reconnect", async () => {
    const res = await fetch(`${baseUrl}/agents/fondant/message?token=${TOKEN}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hi", text: "hi" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { seq: number; delivered_to: { status: string }[] };
    expect(typeof body.seq).toBe("number");
    expect(body.delivered_to[0]?.status).toBe("offline");
  });
});

describe("POST /agents/register — click-to-attach self-report fields", () => {
  function registerAgent(body: Record<string, unknown>) {
    return fetch(`${baseUrl}/agents/register?token=${TOKEN}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("threads ssh_host / run_as_uid / screen_name through to the store", async () => {
    const res = await registerAgent({
      id: "atty",
      display_name: "atty",
      pubkey: "pk-atty",
      ssh_host: "mini.local",
      run_as_uid: "agent-9",
      screen_name: "atty-screen",
    });
    expect(res.status).toBe(201);
    const a = store.getAgent("atty")!;
    expect(a.ssh_host).toBe("mini.local");
    expect(a.run_as_uid).toBe("agent-9");
    expect(a.screen_name).toBe("atty-screen");
  });

  test("omitting the fields still registers (backward-compat) and leaves them NULL", async () => {
    const res = await registerAgent({ id: "plain", display_name: "plain", pubkey: "pk-plain" });
    expect(res.status).toBe(201);
    const a = store.getAgent("plain")!;
    expect(a.ssh_host).toBeNull();
    expect(a.run_as_uid).toBeNull();
    expect(a.screen_name).toBeNull();
  });

  test("re-register without the fields does NOT null out previously-reported values", async () => {
    await registerAgent({
      id: "keep",
      display_name: "keep",
      pubkey: "pk-keep",
      ssh_host: "host-x",
      run_as_uid: "uid-x",
      screen_name: "screen-x",
    });
    // Sponsor re-registers omitting the self-report fields.
    const res = await registerAgent({ id: "keep", display_name: "keep", pubkey: "pk-keep" });
    expect(res.status).toBe(201);
    const a = store.getAgent("keep")!;
    expect(a.ssh_host).toBe("host-x");
    expect(a.run_as_uid).toBe("uid-x");
    expect(a.screen_name).toBe("screen-x");
  });
});

describe("POST /agents/:id/webhooks — idempotent registration", () => {
  test("first registration creates the webhook (registered:true)", async () => {
    const res = await register({ plugin: "slack", name: "mivid-studios", secrets: { signing_secret: "s1" } });
    expect(res.status).toBe(200);
    const json = await res.json() as { webhook_id: number; url: string; registered: boolean };
    expect(json.registered).toBe(true);
    expect(typeof json.webhook_id).toBe("number");
    expect(json.url).toBe("/webhooks/fondant/slack/mivid-studios");
  });

  test("re-registering same (agent,plugin,name) returns existing id, registered:false", async () => {
    const first = await register({ plugin: "slack", name: "mivid-studios", secrets: { signing_secret: "s1" } });
    const firstJson = await first.json() as { webhook_id: number; registered: boolean };

    const second = await register({ plugin: "slack", name: "mivid-studios", secrets: { signing_secret: "DIFFERENT" } });
    expect(second.status).toBe(200);
    const secondJson = await second.json() as { webhook_id: number; url: string; registered: boolean };

    expect(secondJson.registered).toBe(false);
    expect(secondJson.webhook_id).toBe(firstJson.webhook_id);

    // Idempotent: the row is left untouched — the differing secret is NOT applied.
    const stored = store.getWebhookByName("fondant", "slack", "mivid-studios");
    expect(stored).not.toBeNull();
    expect(stored!.secrets_map).toContain("s1");
    expect(stored!.secrets_map).not.toContain("DIFFERENT");

    // And only one row exists.
    expect(store.getWebhooksForAgent("fondant", "slack").length).toBe(1);
  });

  test("different name registers a distinct webhook (registered:true)", async () => {
    await register({ plugin: "slack", name: "mivid-studios", secrets: { signing_secret: "s1" } });
    const res = await register({ plugin: "slack", name: "fabricaland", secrets: { signing_secret: "s2" } });
    const json = await res.json() as { registered: boolean };
    expect(json.registered).toBe(true);
    expect(store.getWebhooksForAgent("fondant", "slack").length).toBe(2);
  });
});

describe("inbound webhook — ack_early (immediate-ACK + race-safe dedup)", () => {
  // A trivial always-pass validator returning {source, topic} exercises the
  // post-validator flow (responder → filter → dedup → route) without forging
  // Slack's HMAC or a JWT. Mirrors how slack-tools registers (validator +
  // dedup="payload.event_id" + ack_early), minus the real signature check.
  const passValidator = `return { source: "testws", topic: "webhook.slack" };`;

  function postEvent(name: string, eventId: string) {
    return fetch(`${baseUrl}/webhooks/fondant/slack/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event_id: eventId, type: "event_callback", event: { type: "message" } }),
    });
  }

  test("ACKs 200 {queued} and persists the message synchronously BEFORE the ACK", async () => {
    await register({ plugin: "slack", name: "early", validator: passValidator, dedup: "payload.event_id", ack_early: true });

    const res = await postEvent("early", "EV1");
    expect(res.status).toBe(200);
    const json = await res.json() as { seq: number; queued?: boolean; delivered_to?: unknown };
    expect(json.queued).toBe(true);
    expect(typeof json.seq).toBe("number");
    expect(json.delivered_to).toBeUndefined();

    // Race-safety: the row (with source_id) is committed before the ACK
    // returns, so a retry landing mid-fan-out is still caught by dedup.
    expect(store.getMessageBySourceId("EV1")).not.toBeNull();
  });

  test("a retry of the same event_id is dropped at the broker (duplicate), never re-fanned", async () => {
    await register({ plugin: "slack", name: "early", validator: passValidator, dedup: "payload.event_id", ack_early: true });

    const first = await postEvent("early", "EV2");
    expect((await first.json() as { queued?: boolean }).queued).toBe(true);

    const retry = await postEvent("early", "EV2");
    expect(retry.status).toBe(200);
    const json = await retry.json() as { duplicate?: boolean; delivered?: boolean };
    expect(json.duplicate).toBe(true);
    expect(json.delivered).toBe(false);

    // Exactly one row was ever stored for this event_id.
    const rows = store.getMessages(0, 1000).filter((m) => m.source_id === "EV2");
    expect(rows.length).toBe(1);
  });

  test("without ack_early, delivery stays synchronous (caller still gets delivered_to)", async () => {
    await register({ plugin: "slack", name: "sync", validator: passValidator, dedup: "payload.event_id" });

    const res = await postEvent("sync", "EV3");
    expect(res.status).toBe(200);
    const json = await res.json() as { seq: number; queued?: boolean; delivered_to?: unknown[] };
    expect(json.queued).toBeUndefined();
    expect(Array.isArray(json.delivered_to)).toBe(true);
  });
});

describe("plugin_settings mutation events — scoped to the namespace owner, not broadcast", () => {
  function rawDb() {
    return (store as unknown as {
      db: { prepare: (q: string) => { get: (...a: unknown[]) => unknown } };
    }).db;
  }

  function putSetting(namespace: string, key: string, value: unknown) {
    return fetch(`${baseUrl}/plugin_settings/${namespace}/${encodeURIComponent(key)}?token=${TOKEN}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value }),
    });
  }

  test("PUT routes the updated event dest=namespace; bystanders get no delivery", async () => {
    store.upsertAgent({ id: "vaultns", display_name: "vaultns", pubkey: "pk-v" });
    // beforeEach registered "fondant" — the bystander a broadcast would have reached.

    const res = await putSetting("vaultns", "wallet:0xabc", { name: "w" });
    expect(res.status).toBe(200);

    const msg = store.getMessages(0, 1000).filter((m) => m.topic === "plugin_settings.updated").pop();
    expect(msg?.dest).toBe("vaultns");

    const bystander = rawDb().prepare(
      "SELECT count(*) AS n FROM delivery_log dl JOIN messages m ON m.seq = dl.message_seq WHERE m.topic = 'plugin_settings.updated' AND dl.agent_id = 'fondant'",
    ).get() as { n: number };
    expect(bystander.n).toBe(0);
  });

  test("DELETE routes the deleted event dest=namespace", async () => {
    store.upsertAgent({ id: "vaultns", display_name: "vaultns", pubkey: "pk-v" });
    await putSetting("vaultns", "k", 1);

    const res = await fetch(`${baseUrl}/plugin_settings/vaultns/k?token=${TOKEN}`, { method: "DELETE" });
    expect(res.status).toBe(200);

    const msg = store.getMessages(0, 1000).filter((m) => m.topic === "plugin_settings.deleted").pop();
    expect(msg?.dest).toBe("vaultns");
  });

  test("ownerless namespace (operator-only) routes without error and floods nobody", async () => {
    // No agent registered with this id — delivery is a logged no-op, never a throw.
    const res = await putSetting("fv-throwaway", "k", { x: 1 });
    expect(res.status).toBe(200);

    const msg = store.getMessages(0, 1000).filter((m) => m.topic === "plugin_settings.updated").pop();
    expect(msg?.dest).toBe("fv-throwaway");

    const anyDelivery = rawDb().prepare(
      "SELECT count(*) AS n FROM delivery_log dl JOIN messages m ON m.seq = dl.message_seq WHERE m.topic = 'plugin_settings.updated' AND dl.result = 'ok'",
    ).get() as { n: number };
    expect(anyDelivery.n).toBe(0);
  });
});

describe("dashboard SSE: wallet directory events for the Wallets panel", () => {
  test("a wallet-vault row change reaches the stream as event plugin_settings; lane test vaults do not", async () => {
    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/dashboard/stream?token=${TOKEN}`, { signal: ac.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const put = (ns: string, key: string, value: unknown) => fetch(`${baseUrl}/plugin_settings/${ns}/${encodeURIComponent(key)}?token=${TOKEN}`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value }),
    });
    await reader.read().then((r) => { buf += dec.decode(r.value); }); // initial agent state
    expect((await put("wallet-vault-fv", "wallet:0xfff", { name: "lane-test" })).status).toBe(200);
    expect((await put("wallet-vault", "wallet:0xabc", { name: "w", access: { mode: "specific", agents: ["a"] } })).status).toBe(200);
    const deadline = Date.now() + 3000;
    while (!buf.includes("event: plugin_settings") && Date.now() < deadline) {
      const r = await Promise.race([reader.read(), new Promise<any>((ok) => setTimeout(() => ok({ value: undefined }), 500))]);
      if (r.value) buf += dec.decode(r.value);
    }
    ac.abort();
    const ev = buf.split("\n\n").filter((b) => b.startsWith("event: plugin_settings"));
    expect(ev.length).toBe(1);
    const data = JSON.parse(ev[0].split("\ndata: ")[1]);
    expect(data.topic).toBe("plugin_settings.updated");
    expect(data.payload.namespace).toBe("wallet-vault");
    expect(data.payload.key).toBe("wallet:0xabc");
    expect(data.payload.value.access.agents).toEqual(["a"]);
    expect(buf).not.toContain("lane-test");
  });
});

describe("POST /agents/register — only PERMANENT agents (personai) may sponsor a new ephemeral", () => {
  function b64url(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  async function sha256hex(s: string): Promise<string> {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  // Register `id` with a real Ed25519 pubkey; return its private key for signing.
  async function makeSponsor(id: string, permanent: boolean): Promise<CryptoKey> {
    const kp = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
    const xUrl = jwk.x as string;
    const pubB64 = xUrl.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (xUrl.length % 4)) % 4);
    store.upsertAgent({ id, display_name: id, pubkey: pubB64, permanent });
    return kp.privateKey;
  }
  async function signedRegister(privateKey: CryptoKey, iss: string, body: object) {
    const raw = JSON.stringify(body);
    const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: "EdDSA", typ: "JWT" })));
    const payload = b64url(new TextEncoder().encode(JSON.stringify({ iss, iat: Math.floor(Date.now() / 1000), body_hash: await sha256hex(raw) })));
    const signingInput = `${header}.${payload}`;
    const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(signingInput)));
    return fetch(`${baseUrl}/agents/register`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${signingInput}.${b64url(sig)}` },
      body: raw,
    });
  }

  test("an EPHEMERAL sponsor is rejected (403 sponsor_not_permanent)", async () => {
    const priv = await makeSponsor("eng-ephemeral", false);
    const res = await signedRegister(priv, "eng-ephemeral", { id: "spawnee", display_name: "spawnee", pubkey: "pk-spawnee" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe("sponsor_not_permanent");
  });

  test("a PERMANENT sponsor (personai) is accepted", async () => {
    const priv = await makeSponsor("director", true);
    const res = await signedRegister(priv, "director", { id: "spawnee2", display_name: "spawnee2", pubkey: "pk-spawnee2" });
    expect(res.ok).toBe(true);
  });

  test("reaped permanent + force_rotate + personai sponsor is accepted (biscotti class)", async () => {
    const priv = await makeSponsor("director", true);
    store.upsertAgent({ id: "biscotti", display_name: "Biscotti", pubkey: "pk-old", permanent: true });
    store.softReapAgent("biscotti");
    expect(store.getAgent("biscotti")?.reaped_at).not.toBeNull();
    const res = await signedRegister(priv, "director", {
      id: "biscotti",
      display_name: "Biscotti",
      pubkey: "pk-new",
      force_rotate: true,
    });
    expect(res.status).toBe(201);
    const row = store.getAgent("biscotti");
    expect(row?.pubkey).toBe("pk-new");
    expect(row?.reaped_at).toBeNull();
  });

  // ⛔ 2026-09-24: promotion to permanent is operator-only on EVERY path — before this, an ephemeral could
  // re-register ITSELF with permanent:true (own JWT, ephemeral-reregister branch) and then sponsor new agents.
  test("an ephemeral re-registering ITSELF with permanent:true is refused and stays ephemeral", async () => {
    const priv = await makeSponsor("lane-x", false);
    const pk = store.getAgent("lane-x")!.pubkey;
    const res = await signedRegister(priv, "lane-x", { id: "lane-x", display_name: "lane-x", pubkey: pk, permanent: true });
    expect(res.status).toBe(401); // same convention as the new-permanent branch: operator auth required
    expect(((await res.json()) as { error?: string }).error).toContain("operator");
    expect(store.getAgent("lane-x")?.permanent).toBeFalsy();
  });

  test("a PERMANENT sponsor cannot promote an existing ephemeral either (promotion is operator-only)", async () => {
    const priv = await makeSponsor("director", true);
    store.upsertAgent({ id: "lane-y", display_name: "lane-y", pubkey: "pk-y", permanent: false });
    const res = await signedRegister(priv, "director", { id: "lane-y", display_name: "lane-y", pubkey: "pk-y", permanent: true });
    expect(res.status).toBe(401); // same convention as the new-permanent branch: operator auth required
    expect(((await res.json()) as { error?: string }).error).toContain("operator");
    expect(store.getAgent("lane-y")?.permanent).toBeFalsy();
  });

  test("ACCEPT: an ephemeral re-registering itself WITHOUT permanent still works", async () => {
    const priv = await makeSponsor("lane-z", false);
    const pk = store.getAgent("lane-z")!.pubkey;
    const res = await signedRegister(priv, "lane-z", { id: "lane-z", display_name: "lane-z renamed", pubkey: pk });
    expect(res.status).toBe(201);
    expect(store.getAgent("lane-z")?.display_name).toBe("lane-z renamed");
  });

  test("ACCEPT: a permanent agent re-asserting permanent:true on itself is not a promotion", async () => {
    const priv = await makeSponsor("persona-p", true);
    const pk = store.getAgent("persona-p")!.pubkey;
    const res = await signedRegister(priv, "persona-p", { id: "persona-p", display_name: "persona-p", pubkey: pk, permanent: true });
    expect(res.status).toBe(201);
    expect(store.getAgent("persona-p")?.permanent).toBeTruthy();
  });

  test("reaped permanent + new pubkey without force_rotate is 409", async () => {
    const priv = await makeSponsor("director", true);
    store.upsertAgent({ id: "gaia", display_name: "Gaia", pubkey: "pk-old", permanent: true });
    store.softReapAgent("gaia");
    const res = await signedRegister(priv, "director", {
      id: "gaia",
      display_name: "Gaia",
      pubkey: "pk-new",
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code?: string }).code).toBe("agent_exists_pubkey_mismatch");
  });

  test("LIVE permanent + force_rotate + sponsor JWT is 403 issuer mismatch (palmier)", async () => {
    const priv = await makeSponsor("director", true);
    store.upsertAgent({ id: "vacherin", display_name: "Vacherin", pubkey: "pk-live", permanent: true });
    const res = await signedRegister(priv, "director", {
      id: "vacherin",
      display_name: "Vacherin",
      pubkey: "pk-rotated",
      force_rotate: true,
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: string }).error).toBe("JWT issuer does not match agent");
  });
});

describe("Change A — POST /peers/forward fails CLOSED for server-plugin dests (§3.4 v1)", () => {
  async function forward(envelope: Record<string, unknown>) {
    const { loadOrCreateServerIdentity } = await import("./identity");
    const { signForwardedEnvelope } = await import("./federation");
    const identity = await loadOrCreateServerIdentity(join(tmpDir, "peer.key"));
    store.createPeer({ name: "laptop", base_url: "https://laptop.local", pubkey: identity.pubkeyB64 });
    const { jwt, body } = await signForwardedEnvelope("laptop", identity, envelope as any);
    return fetch(`${baseUrl}/peers/forward`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` },
      body,
    });
  }

  test("forwarded message to a server-plugin identity is rejected 403 with a clear code", async () => {
    store.upsertAgent({ id: "plugin-svc", display_name: "plugin-svc", pubkey: "pk-plugin", permanent: true, kind: "integration" });
    const res = await forward({ source: "brioche", dest: "plugin-svc", topic: "ipc", payload: "{}" });
    expect(res.status).toBe(403);
    const json = await res.json() as { error: string };
    expect(json.error).toBe("cross-broker-server-plugin-not-enabled");
    // Nothing persisted — the message must not exist for later replay either.
    expect(store.getMessages(0).filter((m) => m.dest === "plugin-svc").length).toBe(0);
  });

  test("forwarded message to a NORMAL agent still routes (fail-closed gate is plugin-only)", async () => {
    const res = await forward({ source: "brioche", dest: "fondant", topic: "ipc", payload: "{}" });
    expect(res.status).toBe(200);
    const json = await res.json() as { seq: number };
    expect(json.seq).toBeGreaterThan(0);
  });
});

describe("Change A — JWT webhook ingress persists the VERIFIED sender pubkey", () => {
  function b64url(buf: ArrayBuffer | Uint8Array): string {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  test("POST /webhooks/:agent/:plugin with a real signed JWT → stored message carries source_pubkey", async () => {
    // Real Ed25519 keypair; register the sender with its RAW pubkey (base64,
    // same encoding verifyJwt feeds to atob()).
    const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
    const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
    const pubkeyB64 = btoa(String.fromCharCode(...rawPub));
    store.upsertAgent({ id: "brioche", display_name: "brioche", pubkey: pubkeyB64, permanent: true });

    const body = JSON.stringify({ from: "brioche", text: "hi" });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
    const bodyHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: "EdDSA", typ: "JWT" })));
    const payload = b64url(new TextEncoder().encode(JSON.stringify({ iss: "brioche", iat: Math.floor(Date.now() / 1000), body_hash: bodyHash })));
    const sig = await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(`${header}.${payload}`));
    const jwt = `${header}.${payload}.${b64url(sig)}`;

    const res = await fetch(`${baseUrl}/webhooks/fondant/ipc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` },
      body,
    });
    expect(res.status).toBe(200);

    const stored = store.getMessages(0).find((m) => m.dest === "fondant" && m.source === "brioche");
    expect(stored).toBeDefined();
    expect(stored!.source_pubkey).toBe(pubkeyB64);
  });

  test("operator send (no agent JWT) stores NO source_pubkey", async () => {
    const res = await fetch(`${baseUrl}/agents/fondant/message?token=${TOKEN}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hello" }),
    });
    expect(res.status).toBe(200);
    const stored = store.getMessages(0).find((m) => m.dest === "fondant" && m.topic === "ipc");
    expect(stored).toBeDefined();
    expect(stored!.source_pubkey).toBeNull();
  });
});

describe("Unknown unicast dest — 404, never a silent 200 (Baguette 813366)", () => {
  function b64url(buf: ArrayBuffer | Uint8Array): string {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  async function signedSend(dest: string) {
    const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
    const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
    store.upsertAgent({ id: "baguette", display_name: "baguette", pubkey: btoa(String.fromCharCode(...rawPub)), permanent: true });
    const body = JSON.stringify({ text: "order" });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
    const bodyHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: "EdDSA", typ: "JWT" })));
    const payload = b64url(new TextEncoder().encode(JSON.stringify({ iss: "baguette", iat: Math.floor(Date.now() / 1000), body_hash: bodyHash })));
    const sig = await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(`${header}.${payload}`));
    return fetch(`${baseUrl}/webhooks/${encodeURIComponent(dest)}/ipc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${header}.${payload}.${b64url(sig)}` },
      body,
    });
  }
  const storedFor = (dest: string) => store.getMessages(0).filter((m) => m.dest === dest);

  test("bare pod lane name -> 404 naming lane-<name> and bk.post; nothing stored", async () => {
    store.upsertAgent({ id: "lane-eng-1-x", display_name: "lane-eng-1-x", pubkey: "pk-lane", permanent: false });
    const res = await signedSend("eng-1-x");
    expect(res.status).toBe(404);
    const j = await res.json() as { error: string; detail: string };
    expect(j.error).toBe("unknown dest");
    expect(j.detail).toContain("'lane-eng-1-x'");
    expect(j.detail).toContain("bk.post");
    expect(storedFor("eng-1-x").length).toBe(0);
  });

  test("id nobody has -> 404 without the lane hint", async () => {
    const res = await signedSend("nobody-here");
    expect(res.status).toBe(404);
    const j = await res.json() as { detail: string };
    expect(j.detail).not.toContain("bk.post");
  });

  test("registered dest still -> 200 and stored", async () => {
    const res = await signedSend("fondant");
    expect(res.status).toBe(200);
    expect(storedFor("fondant").length).toBe(1);
  });

  test("name@machine dest stays federated -> 200", async () => {
    const res = await signedSend("crew-svc@chariot");
    expect(res.status).toBe(200);
  });
});

describe("Change A — allowedPeers opt-in: a listed peer's forwards DO reach the plugin", () => {
  test("forwarded message to a plugin whose allowedPeers includes the peer routes normally", async () => {
    const { loadOrCreateServerIdentity } = await import("./identity");
    const { signForwardedEnvelope } = await import("./federation");
    const identity = await loadOrCreateServerIdentity(join(tmpDir, "peer2.key"));
    store.createPeer({ name: "laptop", base_url: "https://laptop.local", pubkey: identity.pubkeyB64 });
    store.upsertAgent({ id: "crew-like", display_name: "crew-like", pubkey: "pk-crew", permanent: true, kind: "integration" });

    const { jwt, body } = await signForwardedEnvelope("laptop", identity, {
      source: "crew-svc@laptop", dest: "crew-like", topic: "rpc", payload: "{}",
    } as any);
    const res = await fetch(`${baseUrl}/peers/forward`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` },
      body,
    });
    expect(res.status).toBe(200);
    const stored = store.getMessages(0).find((m) => m.dest === "crew-like");
    expect(stored).toBeDefined();
    // Forwarded traffic NEVER carries a verified pubkey (original sender is
    // not re-verified at home until v1.1) — even when the peer is allow-listed.
    expect(stored!.source_pubkey).toBeNull();
  });

  test("a DIFFERENT (unlisted) peer forwarding to the same plugin is still rejected", async () => {
    const { loadOrCreateServerIdentity } = await import("./identity");
    const { signForwardedEnvelope } = await import("./federation");
    const identity = await loadOrCreateServerIdentity(join(tmpDir, "peer3.key"));
    store.createPeer({ name: "fournil", base_url: "https://fournil.local", pubkey: identity.pubkeyB64 });
    store.upsertAgent({ id: "crew-like", display_name: "crew-like", pubkey: "pk-crew", permanent: true, kind: "integration" });

    const { jwt, body } = await signForwardedEnvelope("fournil", identity, {
      source: "whoever", dest: "crew-like", topic: "rpc", payload: "{}",
    } as any);
    const res = await fetch(`${baseUrl}/peers/forward`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` },
      body,
    });
    expect(res.status).toBe(403);
    const json = await res.json() as { error: string };
    expect(json.error).toBe("cross-broker-server-plugin-not-enabled");
  });
});

describe("AGI-113 #3 — DELETE /agents/:id/webhooks/:webhookId distinguishes missing from mis-owned", () => {
  test("a webhook id that does not exist is 404 'webhook not found'", async () => {
    const res = await fetch(`${baseUrl}/agents/fondant/webhooks/999999?token=${TOKEN}`, { method: "DELETE" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "webhook not found" });
  });

  test("a webhook that exists but belongs to another agent is 409, naming the owner", async () => {
    store.upsertAgent({ id: "papassinos", display_name: "papassinos", pubkey: "pk-p", permanent: false });
    const id = store.createWebhook({ agentId: "papassinos", plugin: "github", name: "pr-1" });

    // Same authenticated operator, wrong agent in the path.
    const res = await fetch(`${baseUrl}/agents/fondant/webhooks/${id}?token=${TOKEN}`, { method: "DELETE" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "webhook owned by papassinos" });

    // And the mis-addressed DELETE must not have removed anything.
    expect(store.getWebhookById(id)).not.toBeNull();
  });

  test("the owning path still deletes", async () => {
    store.upsertAgent({ id: "papassinos", display_name: "papassinos", pubkey: "pk-p", permanent: false });
    const id = store.createWebhook({ agentId: "papassinos", plugin: "github", name: "pr-2" });
    const res = await fetch(`${baseUrl}/agents/papassinos/webhooks/${id}?token=${TOKEN}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: id });
    expect(store.getWebhookById(id)).toBeNull();
  });
});

describe("AGI-113 #2 — POST /agents/:id/webhooks records how to refresh a secret", () => {
  test("a secrets_refresh object is stored on the row", async () => {
    const res = await register({
      plugin: "github", name: "pr-refresh",
      secrets: { github_token: "ghs-at-registration" },
      secrets_refresh: { github_token: "gh-app-token" },
    });
    const { webhook_id } = await res.json() as { webhook_id: number };
    expect(store.getWebhookById(webhook_id)!.secrets_refresh).toBe(JSON.stringify({ github_token: "gh-app-token" }));
  });

  test("a non-object secrets_refresh is ignored, not stored", async () => {
    const res = await register({ plugin: "github", name: "pr-bad-refresh", secrets_refresh: "gh-app-token" });
    const { webhook_id } = await res.json() as { webhook_id: number };
    expect(store.getWebhookById(webhook_id)!.secrets_refresh).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// AGI-103 — an agent reads and rewrites its OWN webhook filters.
//
// Before this, changing a filter meant Tim hand-running sqlite against the
// 0700 gateway DB. These two routes are the whole self-service surface; the
// tests below are the contract the `wire` MCP plugin calls.
// ---------------------------------------------------------------------------

/** Sign a request the way a real agent's MCP plugin does (Ed25519 + body_hash). */
async function agentJwt(agentId: string, privateKey: CryptoKey, body: string): Promise<string> {
  const b64url = (buf: ArrayBuffer | Uint8Array) => {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const bodyHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: "EdDSA", typ: "JWT" })));
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ iss: agentId, iat: Math.floor(Date.now() / 1000), body_hash: bodyHash })));
  const sig = await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(sig)}`;
}

/** Register `id` on the test store with a real keypair and return the signer. */
async function agentWithKey(id: string): Promise<CryptoKey> {
  const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  store.upsertAgent({ id, display_name: id, pubkey: btoa(String.fromCharCode(...rawPub)), permanent: false });
  return kp.privateKey;
}

describe("AGI-103 — GET /agents/:id/webhooks lists the caller's OWN rows, without secrets", () => {
  test("an agent sees its own rows and NOTHING from another agent", async () => {
    const key = await agentWithKey("papassinos");
    store.upsertAgent({ id: "cannoli", display_name: "cannoli", pubkey: "pk-c", permanent: false });
    const mine = store.createWebhook({ agentId: "papassinos", plugin: "github", name: "pr-9", filter: `payload.action === "opened"` });
    store.createWebhook({ agentId: "cannoli", plugin: "slack", name: "firehose" });

    const res = await fetch(`${baseUrl}/agents/papassinos/webhooks`, {
      headers: { authorization: `Bearer ${await agentJwt("papassinos", key, "")}` },
    });
    expect(res.status).toBe(200);
    const json = await res.json() as { webhooks: Array<Record<string, unknown>> };
    expect(json.webhooks.map((w) => w.id)).toEqual([mine]);
    expect(json.webhooks[0].filter).toBe(`payload.action === "opened"`);
    expect(json.webhooks[0].plugin).toBe("github");
  });

  test("an agent may NOT list another agent's webhooks", async () => {
    const key = await agentWithKey("papassinos");
    store.upsertAgent({ id: "cannoli", display_name: "cannoli", pubkey: "pk-c", permanent: false });
    store.createWebhook({ agentId: "cannoli", plugin: "slack", name: "firehose" });

    const res = await fetch(`${baseUrl}/agents/cannoli/webhooks`, {
      headers: { authorization: `Bearer ${await agentJwt("papassinos", key, "")}` },
    });
    expect(res.status).toBe(403);
  });

  test("secrets never appear in the listing — no secrets_map, webhook_secret, validator or cleanup code", async () => {
    const res = await register({
      plugin: "github", name: "pr-secretive",
      webhook_secret: "shhh-hmac-secret",
      cleanup: `await fetch("https://api.github.com/x", { method: "DELETE" })`,
      meta: { repo: "agiterra/wire", github_token: "ghs-must-not-leak", nested: { slack_token: "xoxb-must-not-leak" } },
    });
    expect(res.status).toBe(200);

    const list = await fetch(`${baseUrl}/agents/fondant/webhooks?token=${TOKEN}`);
    const body = await list.text();
    expect(list.status).toBe(200);
    expect(body).not.toContain("shhh-hmac-secret");
    expect(body).not.toContain("ghs-must-not-leak");
    expect(body).not.toContain("xoxb-must-not-leak");
    expect(body).not.toContain("api.github.com");
    const json = JSON.parse(body) as { webhooks: Array<Record<string, any>> };
    const row = json.webhooks.find((w) => w.name === "pr-secretive")!;
    expect(row).toBeDefined();
    expect(row.secrets_map).toBeUndefined();
    expect(row.cleanup).toBeUndefined();
    expect(row.validator).toBeUndefined();
    expect(row.meta).toEqual({ repo: "agiterra/wire", nested: {} });
  });

  test("the operator may list any agent's webhooks", async () => {
    store.upsertAgent({ id: "cannoli", display_name: "cannoli", pubkey: "pk-c", permanent: false });
    const id = store.createWebhook({ agentId: "cannoli", plugin: "slack", name: "firehose" });
    const res = await fetch(`${baseUrl}/agents/cannoli/webhooks?token=${TOKEN}`);
    expect(res.status).toBe(200);
    const json = await res.json() as { webhooks: Array<{ id: number }> };
    expect(json.webhooks.map((w) => w.id)).toEqual([id]);
  });
});

describe("AGI-103 — PATCH /agents/:id/webhooks/:webhookId rewrites the filter", () => {
  test("an agent sets its own filter, and the change is audited", async () => {
    const captured: Array<Record<string, any>> = [];
    const capturingLog = pino({ level: "info" }, {
      write(line: string) { try { captured.push(JSON.parse(line)); } catch {} },
    } as any);
    const emitter2 = new MessageEmitter();
    const router2 = new Router(store, emitter2, capturingLog);
    const server2 = createServer({
      port: 0, store, router: router2, emitter: emitter2, log: capturingLog,
      heartbeats: new HeartbeatScheduler(store, router2, capturingLog),
    });
    try {
      const key = await agentWithKey("papassinos");
      const id = store.createWebhook({ agentId: "papassinos", plugin: "github", name: "pr-10", filter: "true" });
      const body = JSON.stringify({ filter: `payload.action === "opened"` });

      const res = await fetch(`http://localhost:${server2.port}/agents/papassinos/webhooks/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", authorization: `Bearer ${await agentJwt("papassinos", key, body)}` },
        body,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        webhook_id: id, filter: `payload.action === "opened"`, previous_filter: "true",
      });
      expect(store.getWebhookById(id)!.filter).toBe(`payload.action === "opened"`);

      const audit = captured.find((l) => l.event === "webhook_filter_changed");
      expect(audit).toBeDefined();
      expect(audit!.agent).toBe("papassinos");
      expect(audit!.webhook_id).toBe(id);
      expect(audit!.old_filter).toBe("true");
      expect(audit!.new_filter).toBe(`payload.action === "opened"`);
      expect(audit!.changed_by).toBe("papassinos");
    } finally {
      server2.stop(true);
    }
  });

  test("filter: null clears it — an unfiltered webhook receives everything", async () => {
    const key = await agentWithKey("papassinos");
    const id = store.createWebhook({ agentId: "papassinos", plugin: "github", name: "pr-11", filter: "false" });
    const body = JSON.stringify({ filter: null });
    const res = await fetch(`${baseUrl}/agents/papassinos/webhooks/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${await agentJwt("papassinos", key, body)}` },
      body,
    });
    expect(res.status).toBe(200);
    expect(store.getWebhookById(id)!.filter).toBeNull();
  });

  test("an unparseable filter is rejected 400 with the error text, and the stored filter is untouched", async () => {
    const key = await agentWithKey("papassinos");
    const id = store.createWebhook({ agentId: "papassinos", plugin: "github", name: "pr-12", filter: "true" });
    const body = JSON.stringify({ filter: `payload.action === (((` });
    const res = await fetch(`${baseUrl}/agents/papassinos/webhooks/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${await agentJwt("papassinos", key, body)}` },
      body,
    });
    expect(res.status).toBe(400);
    const json = await res.json() as { error: string };
    expect(json.error).toStartWith("invalid filter:");
    expect(json.error.length).toBeGreaterThan("invalid filter:".length + 1);
    expect(store.getWebhookById(id)!.filter).toBe("true");
  });

  test("a filter that THROWS on a sample envelope is rejected 400 (it would silently fail closed on every delivery)", async () => {
    const key = await agentWithKey("papassinos");
    const id = store.createWebhook({ agentId: "papassinos", plugin: "github", name: "pr-13", filter: "true" });
    const body = JSON.stringify({ filter: `payloadd.action === "opened"` }); // typo → ReferenceError
    const res = await fetch(`${baseUrl}/agents/papassinos/webhooks/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${await agentJwt("papassinos", key, body)}` },
      body,
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("payloadd");
    expect(store.getWebhookById(id)!.filter).toBe("true");
  });

  test("a realistic deep-property filter is NOT rejected (the sample envelope is permissive)", async () => {
    const key = await agentWithKey("papassinos");
    const id = store.createWebhook({ agentId: "papassinos", plugin: "github", name: "pr-14" });
    const expr = `payload.pull_request.number === 1355 && headers["x-github-event"] === "pull_request" && payload.labels.map(l => l.name).includes("bug")`;
    const body = JSON.stringify({ filter: expr });
    const res = await fetch(`${baseUrl}/agents/papassinos/webhooks/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${await agentJwt("papassinos", key, body)}` },
      body,
    });
    expect(res.status).toBe(200);
    expect(store.getWebhookById(id)!.filter).toBe(expr);
  });

  test("a webhook that belongs to another agent is 409, naming the owner (AGI-113 shape)", async () => {
    store.upsertAgent({ id: "cannoli", display_name: "cannoli", pubkey: "pk-c", permanent: false });
    const id = store.createWebhook({ agentId: "cannoli", plugin: "slack", name: "firehose", filter: "true" });

    // Same authenticated operator, wrong agent in the path.
    const res = await fetch(`${baseUrl}/agents/fondant/webhooks/${id}?token=${TOKEN}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ filter: "false" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "webhook owned by cannoli" });
    expect(store.getWebhookById(id)!.filter).toBe("true");
  });

  test("an agent may not PATCH under another agent's id even when the row is that agent's", async () => {
    const key = await agentWithKey("papassinos");
    store.upsertAgent({ id: "cannoli", display_name: "cannoli", pubkey: "pk-c", permanent: false });
    const id = store.createWebhook({ agentId: "cannoli", plugin: "slack", name: "firehose", filter: "true" });
    const body = JSON.stringify({ filter: "false" });
    const res = await fetch(`${baseUrl}/agents/cannoli/webhooks/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${await agentJwt("papassinos", key, body)}` },
      body,
    });
    expect(res.status).toBe(403);
    expect(store.getWebhookById(id)!.filter).toBe("true");
  });

  test("a webhook id that does not exist is 404 'webhook not found'", async () => {
    const res = await fetch(`${baseUrl}/agents/fondant/webhooks/999999?token=${TOKEN}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ filter: "true" }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "webhook not found" });
  });
});

describe("AGI-103 follow-up — DELETE /agents/:id/webhooks/:webhookId is bound to the caller's identity", () => {
  test("an agent may NOT delete another agent's webhook by naming the owner in the path (403, row intact)", async () => {
    const key = await agentWithKey("papassinos");
    store.upsertAgent({ id: "cannoli", display_name: "cannoli", pubkey: "pk-c", permanent: false });
    const id = store.createWebhook({ agentId: "cannoli", plugin: "slack", name: "firehose" });
    const res = await fetch(`${baseUrl}/agents/cannoli/webhooks/${id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${await agentJwt("papassinos", key, "")}` },
    });
    expect(res.status).toBe(403);
    expect(store.getWebhookById(id)).not.toBeNull();
  });

  test("the owner's own JWT still deletes its own row", async () => {
    const key = await agentWithKey("papassinos");
    const id = store.createWebhook({ agentId: "papassinos", plugin: "slack", name: "mine" });
    const res = await fetch(`${baseUrl}/agents/papassinos/webhooks/${id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${await agentJwt("papassinos", key, "")}` },
    });
    expect(res.status).toBe(200);
    expect(store.getWebhookById(id)).toBeNull();
  });
});

describe("inbound webhook — Linear deliveries are slimmed; filters still see the full body", () => {
  // The wiring, not just the pure function (a mutant that dropped `plugin === "linear" ? slimLinearPayload(...)` from the
  // route survived the unit tests). The filter REQUIRES descriptionData: if filters ran on the slimmed copy, nothing
  // would be stored at all.
  test("stored envelope has no descriptionData and an excerpted description; filter matched on the original", async () => {
    const reg = await register({ plugin: "linear", name: "issues", validator: `return { source: "linear", topic: "webhook.linear" };`,
      filter: `typeof payload.data.descriptionData === "string"` });
    expect(reg.status).toBeLessThan(300);
    const body = { action: "create", type: "Issue", data: { id: "u-1", identifier: "ENG-9", title: "t", state: { name: "Todo" },
      description: "D".repeat(1000), descriptionData: JSON.stringify({ type: "doc", content: [{ text: "x".repeat(5000) }] }) } };
    const res = await fetch(`${baseUrl}/webhooks/fondant/linear/issues`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(res.status).toBe(200);
    const msgs = store.getMessagesForAgent("fondant", 0, 10).filter((m) => m.topic === "webhook.linear");
    expect(msgs.length).toBe(1);
    const env = JSON.parse(msgs[0].payload) as { payload: { data: Record<string, unknown> } };
    expect(env.payload.data.descriptionData).toBeUndefined();
    expect(String(env.payload.data.description)).toContain("800 more chars trimmed by the Wire gateway — Linear get_issue ENG-9");
    expect(env.payload.data.identifier).toBe("ENG-9");
  });
});

describe("GET /agents/:id/sent — an agent's OWN outbox after a seq, metadata only", () => {
  const send = (source: string, dest: string, text: string) =>
    store.writeMessage({ source, dest, topic: "webhook.ipc", payload: JSON.stringify({ text }) });

  test("lists only the caller's messages after after_seq, filtered by dest, without payloads", async () => {
    const key = await agentWithKey("vacherin");
    const before = send("vacherin", "baguette", "old");
    const asker = send("baguette", "vacherin", "question");
    const reply = send("vacherin", "baguette", "secret-ruling-text");
    send("vacherin", "fondant", "other dest");
    send("brioche", "baguette", "not vacherin");

    const res = await fetch(`${baseUrl}/agents/vacherin/sent?after_seq=${asker.seq}&dest=baguette`, {
      headers: { authorization: `Bearer ${await agentJwt("vacherin", key, "")}` },
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("secret-ruling-text");
    const json = JSON.parse(body) as { count: number; messages: Array<{ seq: number; dest: string }> };
    expect(json.messages.map((m) => m.seq)).toEqual([reply.seq]);
    expect(json.messages.some((m) => m.seq === before.seq)).toBe(false);

    const all = await fetch(`${baseUrl}/agents/vacherin/sent?after_seq=${asker.seq}`, {
      headers: { authorization: `Bearer ${await agentJwt("vacherin", key, "")}` },
    });
    expect(((await all.json()) as { count: number }).count).toBe(2);
  });

  test("include=payload returns the caller's own message bodies, unwrapped; the default still hides them", async () => {
    const key = await agentWithKey("vacherin");
    const asker = send("baguette", "vacherin", "question");
    const reply = send("vacherin", "baguette", "Reply to 4242. PASS");
    const res = await fetch(`${baseUrl}/agents/vacherin/sent?after_seq=${asker.seq}&dest=baguette&include=payload`, {
      headers: { authorization: `Bearer ${await agentJwt("vacherin", key, "")}` },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { messages: Array<{ seq: number; payload: { text: string } }> };
    expect(json.messages.map((m) => m.seq)).toEqual([reply.seq]);
    expect(json.messages[0].payload).toEqual({ text: "Reply to 4242. PASS" });
    const plain = await fetch(`${baseUrl}/agents/vacherin/sent?after_seq=${asker.seq}&dest=baguette&include=other`, {
      headers: { authorization: `Bearer ${await agentJwt("vacherin", key, "")}` },
    });
    expect(await plain.text()).not.toContain("Reply to 4242");
  });

  test("an agent may NOT read another agent's outbox", async () => {
    const key = await agentWithKey("papassinos");
    await agentWithKey("vacherin");
    send("vacherin", "baguette", "x");
    const res = await fetch(`${baseUrl}/agents/vacherin/sent?after_seq=0`, {
      headers: { authorization: `Bearer ${await agentJwt("papassinos", key, "")}` },
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain("JWT issuer does not match agent");
  });

  test("no JWT is refused; a bad after_seq is a 400; the operator may read any outbox", async () => {
    await agentWithKey("vacherin");
    const m = send("vacherin", "baguette", "x");
    const anon = await fetch(`${baseUrl}/agents/vacherin/sent`);
    expect(anon.status).toBe(401);
    expect(((await anon.json()) as { error: string }).error).toContain("Bearer");
    const bad = await fetch(`${baseUrl}/agents/vacherin/sent?after_seq=-1&token=${TOKEN}`);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain("after_seq");
    const op = await fetch(`${baseUrl}/agents/vacherin/sent?after_seq=0&token=${TOKEN}`);
    expect(op.status).toBe(200);
    expect(((await op.json()) as { messages: Array<{ seq: number }> }).messages.map((x) => x.seq)).toEqual([m.seq]);
    const missing = await fetch(`${baseUrl}/agents/nobody/sent?token=${TOKEN}`);
    expect(missing.status).toBe(404);
  });
});
