/**
 * Web Push, so a question reaches a phone while Bodo is closed. Implements
 * RFC 8291 (encryption) and RFC 8292 (VAPID) on WebCrypto; only the phone can
 * read a message, not the push service that carries it.
 */
import { alertText } from "../shared/alert";
import type { NeedsYouItem } from "../shared/types";
import type { BoardDb, PushSubscriptionKeys } from "./db";

export interface PushOptions {
  /** Which push services to send to (default: the browsers' own). */
  allow?: (endpoint: URL) => boolean;
  /** Contact sent to push services, as a mailto: or https: URL. */
  contact?: string;
}

export interface PushMessage {
  title: string;
  body: string;
  /** The Needs You item to open. */
  item?: string;
  /** How many questions wait, for the number on the app's icon. */
  count?: number;
}

// Says nothing about whose board this is
const DEFAULT_CONTACT = "mailto:push@example.com";
const TTL_SECONDS = 4 * 3600;
const VAPID_KEY = "vapid";

const utf8 = new TextEncoder();
const b64url = (data: ArrayBuffer | Uint8Array) =>
  Buffer.from(data as Uint8Array).toString("base64url");
const unb64url = (text: string) => new Uint8Array(Buffer.from(text, "base64url"));
const concat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));

/** The server sends to these URLs, so they must be a browser's push service and nothing else. */
function isPushService({ hostname }: URL): boolean {
  return (
    hostname === "fcm.googleapis.com" ||
    hostname.endsWith(".push.apple.com") ||
    hostname.endsWith(".push.services.mozilla.com") ||
    hostname.endsWith(".notify.windows.com")
  );
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource };
  return new Uint8Array(await crypto.subtle.deriveBits(params, key, bytes * 8));
}

/** RFC 8291. `fixed` exists to check the result against the RFC's own example. */
export async function encryptPush(
  plaintext: string,
  sub: Pick<PushSubscriptionKeys, "p256dh" | "auth">,
  fixed?: { salt: Uint8Array; keys: CryptoKeyPair }
): Promise<Uint8Array> {
  const ecdh = { name: "ECDH", namedCurve: "P-256" };
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const keys =
    fixed?.keys ?? ((await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair);
  const serverPublic = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const clientPublic = unb64url(sub.p256dh);
  const clientKey = await crypto.subtle.importKey("raw", clientPublic, ecdh, false, []);
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: clientKey }, keys.privateKey, 256)
  );

  const keyInfo = concat(utf8.encode("WebPush: info\0"), clientPublic, serverPublic);
  const ikm = await hkdf(unb64url(sub.auth), shared, keyInfo, 32);
  const cek = await hkdf(salt, ikm, utf8.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, utf8.encode("Content-Encoding: nonce\0"), 12);

  const aes = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, ["encrypt"]);
  // 0x02 marks the last record
  const padded = concat(utf8.encode(plaintext), new Uint8Array([2]));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce as BufferSource }, aes, padded as BufferSource);

  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = serverPublic.length;
  return concat(header, serverPublic, new Uint8Array(sealed));
}

export class PushSender {
  private allow: (endpoint: URL) => boolean;
  private contact: string;
  private vapid: Promise<{ privateKey: CryptoKey; publicKey: string }> | null = null;

  constructor(
    private db: BoardDb,
    opts: PushOptions = {}
  ) {
    this.allow = opts.allow ?? ((u) => u.protocol === "https:" && u.port === "" && isPushService(u));
    this.contact = opts.contact ?? process.env.BODO_PUSH_CONTACT ?? DEFAULT_CONTACT;
  }

  /** Identifies this board to push services. Kept, because subscriptions are tied to it. */
  private keys() {
    return (this.vapid ??= (async () => {
      const ecdsa = { name: "ECDSA", namedCurve: "P-256" };
      let stored = this.db.getSetting(VAPID_KEY);
      if (!stored) {
        const pair = (await crypto.subtle.generateKey(ecdsa, true, ["sign", "verify"])) as CryptoKeyPair;
        stored = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
        this.db.setSetting(VAPID_KEY, stored);
      }
      const jwk = JSON.parse(stored) as JsonWebKey;
      const privateKey = await crypto.subtle.importKey("jwk", jwk, ecdsa, false, ["sign"]);
      const publicKey = b64url(concat(new Uint8Array([4]), unb64url(jwk.x!), unb64url(jwk.y!)));
      return { privateKey, publicKey };
    })());
  }

  async publicKey(): Promise<string> {
    return (await this.keys()).publicKey;
  }

  /** Returns why the subscription can't be used, or null when it was saved. */
  subscribe(input: unknown): string | null {
    const { endpoint, keys, showQuestion } = (input ?? {}) as {
      endpoint?: unknown;
      keys?: Record<string, unknown>;
      showQuestion?: unknown;
    };
    if (typeof endpoint !== "string" || endpoint.length > 2048 || !this.allowed(endpoint)) {
      return "`endpoint` must be a browser push service.";
    }
    const { p256dh, auth } = keys ?? {};
    if (typeof p256dh !== "string" || typeof auth !== "string") return "`keys` is required.";
    const point = unb64url(p256dh);
    if (point.length !== 65 || point[0] !== 4 || unb64url(auth).length !== 16) return "`keys` is invalid.";
    this.db.savePushSubscription({
      endpoint,
      p256dh,
      auth,
      ...(typeof showQuestion === "boolean" && { showQuestion }),
    });
    return null;
  }

  unsubscribe(endpoint: string): void {
    this.db.deletePushSubscription(endpoint);
  }

  /** Returns why the test didn't go out, or null when it did. */
  async test(endpoint: string): Promise<string | null> {
    const sub = this.db.listPushSubscriptions().find((s) => s.endpoint === endpoint);
    if (!sub) return "This device isn't subscribed. Turn alerts off and on again.";
    return this.send(sub, { title: "Bodo", body: "Alerts work on this device." }, "test");
  }

  /** `count` is every question that waits, this one included. */
  async alert(item: NeedsYouItem, count: number): Promise<void> {
    await Promise.all(
      this.db
        .listPushSubscriptions()
        .map((sub) => this.send(sub, { ...alertText(item, sub.showQuestion), item: item.id, count }, item.id))
    );
  }

  private allowed(endpoint: string): boolean {
    try {
      return this.allow(new URL(endpoint));
    } catch {
      return false;
    }
  }

  private async send(
    sub: PushSubscriptionKeys,
    message: PushMessage,
    alertKey: string | null = null
  ): Promise<string | null> {
    let endpointHost = "invalid";
    try {
      endpointHost = new URL(sub.endpoint).hostname;
    } catch {
      // Keep "invalid"
    }
    if (!this.allowed(sub.endpoint)) {
      this.db.logPush({
        alertKey,
        endpointHost,
        status: null,
        ok: false,
        error: "Not a browser push service.",
      });
      return "Not a browser push service.";
    }
    try {
      const { privateKey, publicKey } = await this.keys();
      const part = (data: unknown) => b64url(utf8.encode(JSON.stringify(data)));
      const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
        aud: new URL(sub.endpoint).origin,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600,
        sub: this.contact,
      })}`;
      const signature = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        privateKey,
        utf8.encode(unsigned)
      );
      const res = await fetch(sub.endpoint, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: `vapid t=${unsigned}.${b64url(signature)}, k=${publicKey}`,
          "content-type": "application/octet-stream",
          "content-encoding": "aes128gcm",
          ttl: String(TTL_SECONDS),
          urgency: "high",
        },
        body: (await encryptPush(JSON.stringify(message), sub)) as BodyInit,
      });
      if (res.ok) {
        this.db.logPush({
          alertKey,
          endpointHost,
          status: res.status,
          ok: true,
          error: null,
        });
        return null;
      }
      const detail = (await res.text()).slice(0, 200);
      const logError = detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`;
      this.db.logPush({
        alertKey,
        endpointHost,
        status: res.status,
        ok: false,
        error: logError,
      });
      // The browser dropped it, so nothing sent there will ever arrive
      if (res.status === 404 || res.status === 410) {
        this.unsubscribe(sub.endpoint);
        return "This device's subscription expired. Turn alerts off and on again.";
      }
      console.error(`Push refused (${res.status} from ${endpointHost}): ${detail}`);
      return `The push service refused it (${res.status}).`;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.db.logPush({
        alertKey,
        endpointHost,
        status: null,
        ok: false,
        error: errMsg.slice(0, 500),
      });
      console.error(`Push failed: ${errMsg}`);
      return "Could not reach the push service.";
    }
  }
}
