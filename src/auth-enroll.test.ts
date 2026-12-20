import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash, generateKeyPairSync, randomBytes, sign } from "crypto";
import pino from "pino";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { Store } from "./store";
import { Router } from "./router";
import { MessageEmitter } from "./emitter";
import { HeartbeatScheduler } from "./heartbeat";
import { createServer } from "./server";
import { getRpId, normalizeHost } from "./auth";

// A software authenticator: enough of WebAuthn (packed "none" attestation,
// ES256) for the server's real @simplewebauthn verification to run.
function makeAuthenticator() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const credId = randomBytes(16);
  const cose = new Map<number, unknown>([
    [1, 2], [3, -7], [-1, 1],
    [-2, new Uint8Array(Buffer.from(jwk.x, "base64url"))],
    [-3, new Uint8Array(Buffer.from(jwk.y, "base64url"))],
  ]);
  let counter = 0;
  const b64 = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
  const rpHash = (rpId: string) => createHash("sha256").update(rpId).digest();
  const cnt = () => { const c = Buffer.alloc(4); c.writeUInt32BE(++counter); return c; };

  return {
    id: b64(credId),
    create(options: any, origin: string) {
      const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin }));
      const coseBytes = Buffer.from(isoCBOR.encode(cose as any));
      const len = Buffer.alloc(2); len.writeUInt16BE(credId.length);
      const authData = Buffer.concat([rpHash(options.rp.id), Buffer.from([0x45]), cnt(), Buffer.alloc(16), len, credId, coseBytes]);
      const attestationObject = isoCBOR.encode(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", new Uint8Array(authData)]]) as any);
      return { id: b64(credId), rawId: b64(credId), type: "public-key", response: { clientDataJSON: b64(clientDataJSON), attestationObject: b64(attestationObject) } };
    },
    get(options: any, origin: string) {
      const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin }));
      const authData = Buffer.concat([rpHash(options.rpId), Buffer.from([0x05]), cnt()]);
      const sig = sign("sha256", Buffer.concat([authData, createHash("sha256").update(clientDataJSON).digest()]), privateKey);
      return { id: b64(credId), rawId: b64(credId), type: "public-key", response: { clientDataJSON: b64(clientDataJSON), authenticatorData: b64(authData), signature: b64(sig) } };
    },
  };
}

const log = pino({ level: "silent" });
const ENV_KEYS = ["WIRE_RP_ID", "WIRE_ORIGIN", "WIRE_DASHBOARD_TOKEN"] as const;
let saved: Record<string, string | undefined>;
let tmpDir: string;
let store: Store;
let server: ReturnType<typeof createServer>;
let baseUrl: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.WIRE_RP_ID = "patisserie.ngrok.io,garthwaite.app";
  process.env.WIRE_ORIGIN = "https://patisserie.ngrok.io,https://terrapin.garthwaite.app";
  delete process.env.WIRE_DASHBOARD_TOKEN;
  tmpDir = mkdtempSync(join(tmpdir(), "wire-enroll-"));
  store = new Store(join(tmpDir, "wire.db"));
  const emitter = new MessageEmitter();
  const router = new Router(store, emitter, log);
  server = createServer({ port: 0, store, router, emitter, log, heartbeats: new HeartbeatScheduler(store, router, log) });
  baseUrl = `http://localhost:${server.port}`;
});

afterEach(() => {
  server.stop(true);
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

function post(path: string, body: unknown, host: string, cookie?: string) {
  const headers: Record<string, string> = { "content-type": "application/json", "x-forwarded-host": host };
  if (cookie) headers.cookie = cookie;
  return fetch(`${baseUrl}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}
const sessionCookie = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0];

/** Claim the instance at patisserie.ngrok.io; returns the owner's session cookie. */
async function claimOwner(auth: ReturnType<typeof makeAuthenticator>) {
  const opts = await (await post("/auth/register/options", { display_name: "Tim" }, "patisserie.ngrok.io")).json();
  expect(opts.rp.id).toBe("patisserie.ngrok.io");
  const res = await post("/auth/register/verify", { ...auth.create(opts, "https://patisserie.ngrok.io"), display_name: "Tim" }, "patisserie.ngrok.io");
  expect(res.status).toBe(200);
  return sessionCookie(res);
}

describe("getRpId — RP ID follows the request host", () => {
  test("exact, subdomain, port, case, unknown", () => {
    process.env.WIRE_RP_ID = "patisserie.ngrok.io,garthwaite.app";
    expect(getRpId("patisserie.ngrok.io")).toBe("patisserie.ngrok.io");
    expect(getRpId("Terrapin.Garthwaite.App:443")).toBe("garthwaite.app");
    expect(getRpId("evilgarthwaite.app")).toBe("patisserie.ngrok.io"); // not a subdomain: fallback
    expect(getRpId(null)).toBe("patisserie.ngrok.io");
  });
  test("longest matching entry wins", () => {
    process.env.WIRE_RP_ID = "garthwaite.app,terrapin.garthwaite.app";
    expect(getRpId("terrapin.garthwaite.app")).toBe("terrapin.garthwaite.app");
    expect(getRpId("patisserie.garthwaite.app")).toBe("garthwaite.app");
  });
  test("normalizeHost takes the first forwarded value", () => {
    expect(normalizeHost("a.example:8443, b.example")).toBe("a.example");
  });
});

describe("passkey enrollment for another address", () => {
  test("owner mints a link; a new passkey on terrapin.garthwaite.app signs in there", async () => {
    const original = makeAuthenticator();
    const cookie = await claimOwner(original);

    const login = await (await post("/auth/login/options", {}, "terrapin.garthwaite.app")).json();
    expect(login.rpId).toBe("garthwaite.app");

    const mint = await post("/auth/enroll/create", {}, "patisserie.ngrok.io", cookie);
    expect(mint.status).toBe(200);
    const { code, links } = await mint.json() as { code: string; links: string[] };
    expect(links).toEqual([`https://terrapin.garthwaite.app/?enroll=${code}`]);

    const second = makeAuthenticator();
    const eopts = await (await post("/auth/enroll/options", { code }, "terrapin.garthwaite.app")).json();
    expect(eopts.rp.id).toBe("garthwaite.app");
    const enrolled = await post("/auth/enroll/verify", { code, ...second.create(eopts, "https://terrapin.garthwaite.app") }, "terrapin.garthwaite.app");
    expect(enrolled.status).toBe(200);
    expect(sessionCookie(enrolled)).toContain("wire_session=");

    const owner = store.getOwnerId()!;
    expect(store.getCredentialsByOperator(owner).map((c) => c.credential_id).sort()).toEqual([original.id, second.id].sort());

    // The new passkey signs in at terrapin.garthwaite.app through the real verifier.
    const lopts = await (await post("/auth/login/options", {}, "terrapin.garthwaite.app")).json();
    const ok = await post("/auth/login/verify", second.get(lopts, "https://terrapin.garthwaite.app"), "terrapin.garthwaite.app");
    expect(ok.status).toBe(200);

    // The code is one-time.
    const again = await post("/auth/enroll/options", { code }, "terrapin.garthwaite.app");
    expect(again.status).toBe(403);
  });

  test("minting needs operator auth", async () => {
    await claimOwner(makeAuthenticator());
    const res = await post("/auth/enroll/create", {}, "patisserie.ngrok.io");
    expect(res.status).toBe(401);
  });

  test("unknown, wrong-label and expired codes are refused", async () => {
    const cookie = await claimOwner(makeAuthenticator());
    const owner = store.getOwnerId()!;
    expect((await post("/auth/enroll/options", { code: "nope" }, "terrapin.garthwaite.app")).status).toBe(403);
    store.createInvite("plain-invite", owner, "operator-invite");
    expect((await post("/auth/enroll/options", { code: "plain-invite" }, "terrapin.garthwaite.app")).status).toBe(403);
    const { code } = await (await post("/auth/enroll/create", {}, "patisserie.ngrok.io", cookie)).json() as { code: string };
    (store as any).db.prepare("UPDATE invites SET created_at = ? WHERE code = ?").run(Date.now() - 11 * 60_000, code);
    expect((await post("/auth/enroll/options", { code }, "terrapin.garthwaite.app")).status).toBe(403);
  });

  test("an origin outside WIRE_ORIGIN cannot enroll even under an allowed RP ID", async () => {
    const cookie = await claimOwner(makeAuthenticator());
    const { code } = await (await post("/auth/enroll/create", {}, "patisserie.ngrok.io", cookie)).json() as { code: string };
    const eopts = await (await post("/auth/enroll/options", { code }, "rpg.garthwaite.app")).json();
    expect(eopts.rp.id).toBe("garthwaite.app");
    const res = await post("/auth/enroll/verify", { code, ...makeAuthenticator().create(eopts, "https://rpg.garthwaite.app") }, "rpg.garthwaite.app");
    expect(res.status).toBe(400);
    expect(store.getCredentialsByOperator(store.getOwnerId()!)).toHaveLength(1);
    // A failed attempt does not burn the code.
    expect(store.getInvite(code)!.used_by).toBeNull();
  });
});
