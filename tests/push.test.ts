import { expect, test } from "bun:test";
import { startBoardServer } from "../src/server";
import { encryptPush } from "../src/server/push";

const b64 = (text: string) => new Uint8Array(Buffer.from(text, "base64url"));
const text = (data: ArrayBuffer | Uint8Array) => Buffer.from(data as Uint8Array).toString("base64url");
const ecdh = { name: "ECDH", namedCurve: "P-256" };

async function keyPair(pub: string, priv: string): Promise<CryptoKeyPair> {
  const raw = b64(pub);
  const jwk = { kty: "EC", crv: "P-256", x: text(raw.slice(1, 33)), y: text(raw.slice(33)), d: priv };
  return {
    publicKey: await crypto.subtle.importKey("raw", raw, ecdh, true, []),
    privateKey: await crypto.subtle.importKey("jwk", jwk, ecdh, true, ["deriveBits"]),
  };
}

/** What a browser does on arrival, written from the RFC rather than from the sender. */
async function decrypt(body: Uint8Array<ArrayBuffer>, keys: CryptoKeyPair, auth: Uint8Array<ArrayBuffer>): Promise<string> {
  const salt = body.slice(0, 16);
  const serverPublic = body.slice(21, 86);
  const clientPublic = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const derive = async (salt: BufferSource, ikm: BufferSource, info: Uint8Array, n: number) => {
    const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    const params = { name: "HKDF", hash: "SHA-256", salt, info: new Uint8Array(info) };
    return crypto.subtle.deriveBits(params, key, n * 8);
  };
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: await crypto.subtle.importKey("raw", serverPublic, ecdh, false, []) },
    keys.privateKey,
    256
  );
  const ikm = await derive(auth, shared, Buffer.concat([Buffer.from("WebPush: info\0"), clientPublic, serverPublic]), 32);
  const cek = await derive(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const iv = await derive(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aes, body.slice(86)));
  expect(plain.at(-1)).toBe(2);
  return Buffer.from(plain.slice(0, -1)).toString();
}

test("push encryption matches the RFC 8291 example", async () => {
  const body = await encryptPush(
    "When I grow up, I want to be a watermelon",
    {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
    {
      salt: b64("DGv6ra1nlYgDCS1FRnbzlw"),
      keys: await keyPair(
        "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
        "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"
      ),
    }
  );
  expect(text(body)).toBe(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
  );
});

test("a question reaches subscribed devices, encrypted, with what each wants to show", async () => {
  const got: Array<{ headers: Headers; body: Uint8Array<ArrayBuffer> }> = [];
  let status = 201;
  const service = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      got.push({ headers: req.headers, body: new Uint8Array(await req.arrayBuffer()) });
      return new Response(null, { status });
    },
  });
  const origin = `http://127.0.0.1:${service.port}`;
  const running = startBoardServer({
    port: 0,
    dbPath: ":memory:",
    hubHost: "studio",
    push: { allow: (u) => u.origin === origin },
  });
  const base = `http://127.0.0.1:${running.server.port}`;
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const until = async (n: number) => {
    for (let i = 0; i < 100 && got.length < n; i++) await Bun.sleep(10);
    expect(got.length).toBe(n);
  };

  try {
    const keys = (await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const p256dh = text(await crypto.subtle.exportKey("raw", keys.publicKey));
    const sub = { endpoint: `${origin}/device`, keys: { p256dh, auth: text(auth) } };

    // Only a push service, only real keys
    const bad = async (body: unknown) => (await call("POST", "/api/push/subscription", body)).status;
    expect(await bad({ ...sub, endpoint: "http://127.0.0.1:1/x" })).toBe(400);
    expect(await bad({ ...sub, endpoint: "nonsense" })).toBe(400);
    expect(await bad({ ...sub, keys: { p256dh: "AAAA", auth: text(auth) } })).toBe(400);
    expect(await bad({ endpoint: sub.endpoint })).toBe(400);
    expect((await call("POST", "/api/push/test", { endpoint: sub.endpoint })).status).toBe(409);
    expect((await call("POST", "/api/push/subscription", sub)).status).toBe(201);
    expect((await call("POST", "/api/push/subscription", sub)).status).toBe(201);
    expect(running.db.listPushSubscriptions()).toHaveLength(1);

    // Working alerts nobody
    const post = { agent: "claude", host: "mbp", repo: "shop", message: "Ship the **secret** plan?", choices: ["Yes", "No"] };
    await call("POST", "/api/posts", { ...post, state: "working" });
    const asked = (await (
      await call("POST", "/api/posts", { ...post, state: "needs-you", topic: "Release" })
    ).json()) as { id: string };
    await until(1);

    const { headers, body } = got[0]!;
    expect(headers.get("content-encoding")).toBe("aes128gcm");
    expect(Number(headers.get("ttl"))).toBeGreaterThan(0);
    expect(Buffer.from(body).toString("latin1")).not.toContain("shop");
    expect(Buffer.from(body).toString("latin1")).not.toContain("secret");
    expect(JSON.parse(await decrypt(body, keys, auth))).toEqual({
      title: "shop: claude",
      body: "Ship the secret plan?\nYes / No",
      item: `post:${asked.id}`,
      count: 1,
    });

    // Signed by the key the browser subscribed with, and naming nobody
    const [, jwt, k] = headers.get("authorization")!.match(/^vapid t=(.+), k=(.+)$/)!;
    const { publicKey } = (await (await call("GET", "/api/push")).json()) as { publicKey: string };
    expect(k).toBe(publicKey);
    const [h, c, s] = jwt!.split(".");
    const ecdsa = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("raw", b64(k!), ecdsa, false, ["verify"]);
    expect(await crypto.subtle.verify(ecdsa, key, b64(s!), Buffer.from(`${h}.${c}`))).toBe(true);
    const claims = JSON.parse(Buffer.from(c!, "base64url").toString());
    expect(claims.aud).toBe(origin);
    expect(claims.sub).toBe("mailto:push@example.com");
    expect(claims.exp * 1000 - Date.now()).toBeLessThan(24 * 3_600_000);

    // Once per question
    await call("POST", "/api/posts", { ...post, state: "note" });
    expect((await call("POST", "/api/push/test", { endpoint: sub.endpoint })).status).toBe(200);
    await until(2);

    // A refusal is reported; a dead subscription is dropped
    status = 403;
    expect((await call("POST", "/api/push/test", { endpoint: sub.endpoint })).status).toBe(409);
    expect(running.db.listPushSubscriptions()).toHaveLength(1);
    status = 410;
    expect((await call("POST", "/api/push/test", { endpoint: sub.endpoint })).status).toBe(409);
    expect(running.db.listPushSubscriptions()).toHaveLength(0);

    // Every push attempt is logged newest-first in push_log
    const logs = running.db.listPushLogs();
    expect(logs).toHaveLength(4);
    expect(logs[0]).toMatchObject({
      alertKey: "test",
      endpointHost: "127.0.0.1",
      status: 410,
      ok: false,
    });
    expect(logs[0]!.error).toContain("410");
    expect(logs[1]).toMatchObject({
      alertKey: "test",
      endpointHost: "127.0.0.1",
      status: 403,
      ok: false,
    });
    expect(logs[1]!.error).toContain("403");
    expect(logs[2]).toMatchObject({
      alertKey: "test",
      endpointHost: "127.0.0.1",
      status: 201,
      ok: true,
      error: null,
    });
    expect(logs[3]).toMatchObject({
      alertKey: `post:${asked.id}`,
      endpointHost: "127.0.0.1",
      status: 201,
      ok: true,
      error: null,
    });

    await call("POST", "/api/push/subscription", sub);
    await call("DELETE", "/api/push/subscription", { endpoint: sub.endpoint });
    expect(running.db.listPushSubscriptions()).toHaveLength(0);

    // Oldest devices make room
    for (let i = 0; i < 22; i++) {
      running.db.savePushSubscription({ endpoint: `${origin}/${i}`, p256dh, auth: text(auth) });
    }
    const kept = running.db.listPushSubscriptions().map((x) => x.endpoint);
    expect(kept).toHaveLength(20);
    expect(kept).not.toContain(`${origin}/0`);
  } finally {
    running.stop();
    service.stop(true);
  }
});

test("each device chooses whether alerts show the question, and gets the number that wait", async () => {
  const got: Array<{ path: string; body: Uint8Array<ArrayBuffer> }> = [];
  const service = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      got.push({ path: new URL(req.url).pathname, body: new Uint8Array(await req.arrayBuffer()) });
      return new Response(null, { status: 201 });
    },
  });
  const origin = `http://127.0.0.1:${service.port}`;
  const running = startBoardServer({
    port: 0,
    dbPath: ":memory:",
    hubHost: "studio",
    push: { allow: (u) => u.origin === origin },
  });
  const post = (path: string, body: unknown) =>
    fetch(`http://127.0.0.1:${running.server.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const keys = (await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const p256dh = text(await crypto.subtle.exportKey("raw", keys.publicKey));
    const subscribe = (name: string, extra: object = {}) =>
      post("/api/push/subscription", { endpoint: `${origin}/${name}`, keys: { p256dh, auth: text(auth) }, ...extra });
    const ask = async (message: string) => {
      const before = got.length;
      const { id } = (await (
        await post("/api/posts", { agent: "claude", host: "mbp", repo: "shop", topic: message, message, state: "needs-you" })
      ).json()) as { id: string };
      for (let i = 0; i < 100 && got.length < before + 2; i++) await Bun.sleep(10);
      const sent = new Map<string, { title: string; body: string; count: number }>();
      for (const { path, body } of got.slice(before)) sent.set(path, JSON.parse(await decrypt(body, keys, auth)));
      return { id, sent };
    };

    await subscribe("phone");
    await subscribe("shared", { showQuestion: false });
    const first = await ask("First?");
    expect(first.sent.get("/phone")).toMatchObject({ title: "shop: claude", body: "First?", count: 1 });
    expect(first.sent.get("/shared")).toMatchObject({ title: "Bodo · Needs you", body: "shop · First?", count: 1 });

    // A page from before the switch existed subscribes again without a word about it
    await subscribe("shared");
    const second = await ask("Second?");
    expect(second.sent.get("/shared")).toMatchObject({ title: "Bodo · Needs you", count: 2 });

    // One answered elsewhere sends nothing by itself, and the next alert has it taken off
    const before = got.length;
    await post(`/api/posts/${first.id}/replies`, { author: "human", message: "Yes", resolve: true });
    await subscribe("shared", { showQuestion: true });
    const third = await ask("Third?");
    expect(got.length).toBe(before + 2);
    expect(third.sent.get("/shared")).toMatchObject({ title: "shop: claude", body: "Third?", count: 2 });
  } finally {
    running.stop();
    service.stop(true);
  }
});

test("a scoped board's question alerts like any other, and scoped boards can't subscribe", async () => {
  const got: Uint8Array<ArrayBuffer>[] = [];
  const service = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      got.push(new Uint8Array(await req.arrayBuffer()));
      return new Response(null, { status: 201 });
    },
  });
  const origin = `http://127.0.0.1:${service.port}`;
  const running = startBoardServer({
    port: 0,
    dbPath: ":memory:",
    hubHost: "studio",
    push: { allow: (u) => u.origin === origin },
    scopedListeners: [{ name: "team", port: 0, repos: ["shop"], hosts: ["mbp"] }],
  });
  try {
    const keys = (await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const p256dh = text(await crypto.subtle.exportKey("raw", keys.publicKey));
    const sub = { endpoint: `${origin}/phone`, keys: { p256dh, auth: text(auth) } };
    const scoped = `http://127.0.0.1:${running.scoped[0]!.server.port}`;
    const send = (base: string, path: string, body: unknown) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await send(scoped, "/api/push/subscription", sub)).status).toBe(403);
    expect(running.db.listPushSubscriptions()).toHaveLength(0);
    await send(`http://127.0.0.1:${running.server.port}`, "/api/push/subscription", sub);

    const asked = { agent: "helper", host: "mbp", repo: "shop", message: "Publish?", state: "needs-you" };
    expect((await send(scoped, "/api/posts", asked)).ok).toBe(true);
    for (let i = 0; i < 100 && got.length < 1; i++) await Bun.sleep(10);
    expect(JSON.parse(await decrypt(got[0]!, keys, auth))).toMatchObject({ title: "shop: helper", body: "Publish?" });
  } finally {
    running.stop();
    service.stop(true);
  }
});

test("only browser push services are accepted by default", async () => {
  const running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  const keys = (await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
  const p256dh = text(await crypto.subtle.exportKey("raw", keys.publicKey));
  const subscribe = (endpoint: string) =>
    running.hub.push!.subscribe({ endpoint, keys: { p256dh, auth: text(new Uint8Array(16)) } });
  try {
    for (const ok of ["https://fcm.googleapis.com/fcm/send/x", "https://web.push.apple.com/x", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-x.notify.windows.com/w/?token=x"]) {
      expect(subscribe(ok)).toBeNull();
    }
    for (const no of ["http://fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x", "https://fcm.googleapis.com.example.com/x", "https://evilpush.apple.com/x", "https://example.com/.push.apple.com", "https://user@example.com/x", "https://127.0.0.1/x", "file:///etc/passwd"]) {
      expect(subscribe(no)).not.toBeNull();
    }
  } finally {
    running.stop();
  }
});
