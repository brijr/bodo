/**
 * Web Push, so a question reaches a phone while Bodo is closed. Implements
 * RFC 8291 (encryption) and RFC 8292 (VAPID) on WebCrypto; only the phone can
 * read a message, not the push service that carries it. The iPhone app gets the
 * same, scrambled the same way, from Apple.
 */
import { alertAnswers, alertText, type AlertAnswers } from "../shared/alert";
import type { NeedsYouItem } from "../shared/types";
import { type AppleKey, ApplePush, MAX_PAYLOAD, PRODUCTION, refusesKey, SANDBOX, signedToken } from "./apple";
import type { BoardDb, PushSubscriptionKeys } from "./db";

export interface PushOptions {
  /** Which push services to send to (default: the browsers' own). */
  allow?: (endpoint: URL) => boolean;
  /** Contact sent to push services, as a mailto: or https: URL. */
  contact?: string;
  /** Lets this board reach the iPhone app. */
  apple?: AppleKey;
  /** Apple's servers, for phones with a released app and for those with one straight from Xcode. */
  appleServers?: [string, string];
  /** How long to wait for more answers before the app is told that questions have closed. */
  tidyMs?: number;
}

export interface PushMessage {
  title: string;
  body: string;
  /** The Needs You item to open. */
  item?: string;
  /** How many questions wait, for the number on the app's icon. */
  count?: number;
}

/** What waits, short enough for a notification: how many, and the tag of each. */
export interface Waiting {
  count: number;
  open: string[];
}

/** What the iPhone app gets. Without words it only brings the number and the notifications up to date. */
interface AppMessage extends Partial<PushMessage>, Partial<Waiting> {
  tag?: string;
  answers?: AlertAnswers | null;
}

interface Heard {
  status: number;
  /** What was wrong, in the push service's own words. */
  detail: string;
  /** Nothing sent there will ever arrive. */
  gone: boolean;
}

// Says nothing about whose board this is
const DEFAULT_CONTACT = "mailto:push@example.com";
const TTL_SECONDS = 4 * 3600;
const VAPID_KEY = "vapid";
const TIDY_MS = 5_000;
/** An iPhone app is known by what Apple calls its phone. */
const APP = "apple:";
const APP_ENDPOINT = /^apple:[0-9a-f]{64,200}$/;
const BUNDLE_ID = /^[A-Za-z0-9.-]{1,155}$/;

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

/** What a question is called where there is no room for its ID. */
const tagOf = (id: string) => new Bun.CryptoHasher("sha256").update(id).digest("base64url").slice(0, 12);

export const waitingNow = (items: NeedsYouItem[]): Waiting => ({
  count: items.length,
  open: items.map((i) => tagOf(i.id)),
});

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
  private apple: ApplePush | null;
  private appleServers: [string, string];
  private tidyMs: number;
  private tidying: ReturnType<typeof setTimeout> | undefined;
  private waiting: Waiting = { count: 0, open: [] };

  constructor(
    private db: BoardDb,
    opts: PushOptions = {}
  ) {
    this.allow = opts.allow ?? ((u) => u.protocol === "https:" && u.port === "" && isPushService(u));
    this.contact = opts.contact ?? process.env.BODO_PUSH_CONTACT ?? DEFAULT_CONTACT;
    this.apple = opts.apple ? new ApplePush(opts.apple) : null;
    this.appleServers = opts.appleServers ?? [PRODUCTION, SANDBOX];
    this.tidyMs = opts.tidyMs ?? TIDY_MS;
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

  /** Whether the iPhone app can get anything from here. */
  get reachesApp(): boolean {
    return this.apple !== null;
  }

  /**
   * Returns why the subscription can't be used, or null when it was saved. `device` is the machine it
   * came from, if the tailnet knows it.
   */
  subscribe(input: unknown, device: string | null = null): string | null {
    const { endpoint, keys, showQuestion, topic } = (input ?? {}) as {
      endpoint?: unknown;
      keys?: Record<string, unknown>;
      showQuestion?: unknown;
      topic?: unknown;
    };
    const app = typeof endpoint === "string" && APP_ENDPOINT.test(endpoint);
    if (app && !this.apple) return "This Bodo has no key from Apple yet. Its README says how to give it one.";
    if (app && (typeof topic !== "string" || !BUNDLE_ID.test(topic))) return "`topic` must be the app's bundle ID.";
    if (!app && (typeof endpoint !== "string" || endpoint.length > 2048 || !this.allowed(endpoint))) {
      return "`endpoint` must be a browser push service.";
    }
    const { p256dh, auth } = keys ?? {};
    if (typeof p256dh !== "string" || typeof auth !== "string") return "`keys` is required.";
    const point = unb64url(p256dh);
    if (point.length !== 65 || point[0] !== 4 || unb64url(auth).length !== 16) return "`keys` is invalid.";
    this.db.savePushSubscription({
      endpoint: endpoint as string,
      p256dh,
      auth,
      device,
      ...(app && { topic: topic as string }),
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

  /** `waiting` is every question that waits, this one included. */
  async alert(item: NeedsYouItem, waiting: NeedsYouItem[]): Promise<void> {
    const { count, open } = waitingNow(waiting);
    const subs = this.db.listPushSubscriptions();
    const words = (sub: PushSubscriptionKeys) => ({ ...alertText(item, sub.showQuestion), item: item.id, count });
    // This says it too
    clearTimeout(this.tidying);

    const inApp = new Map<string | null | undefined, Promise<string | null>>();
    for (const sub of subs.filter(isApp)) {
      const answers = alertAnswers(item, sub.showQuestion);
      inApp.set(sub.device ?? sub.endpoint, this.send(sub, { ...words(sub), tag: tagOf(item.id), open, answers }, item.id));
    }
    const inBrowsers = subs.map(async (sub) => {
      // A phone with the app has the web app too, maybe, and must not buzz twice
      if (isApp(sub) || (sub.device && inApp.has(sub.device) && (await inApp.get(sub.device)) === null)) return;
      await this.send(sub, words(sub), item.id);
    });
    await Promise.all([...inApp.values(), ...inBrowsers]);
  }

  /** Call with what waits whenever that may have changed: the app takes away what was answered elsewhere. */
  changed(items: NeedsYouItem[]): void {
    const { open: before } = this.waiting;
    this.waiting = waitingNow(items);
    const open = new Set(this.waiting.open);
    if (!this.apple || before.every((tag) => open.has(tag)) || !this.db.listPushSubscriptions().some(isApp)) return;
    clearTimeout(this.tidying);
    this.tidying = setTimeout(() => {
      for (const sub of this.db.listPushSubscriptions().filter(isApp)) void this.send(sub, this.waiting);
    }, this.tidyMs);
    this.tidying.unref?.();
  }

  stop(): void {
    clearTimeout(this.tidying);
  }

  private allowed(endpoint: string): boolean {
    try {
      return this.allow(new URL(endpoint));
    } catch {
      return false;
    }
  }

  /** Returns why it didn't go out, or null when it did. */
  private async send(
    sub: PushSubscriptionKeys,
    message: PushMessage | AppMessage,
    alertKey: string | null = null
  ): Promise<string | null> {
    const app = isApp(sub);
    const endpointHost = app ? new URL(PRODUCTION).hostname : URL.canParse(sub.endpoint) ? new URL(sub.endpoint).hostname : "invalid";
    const log = (status: number | null, error: string | null) =>
      this.db.logPush({ alertKey, endpointHost, status, ok: error === null, error: error?.slice(0, 500) ?? null });
    if (!app && !this.allowed(sub.endpoint)) {
      log(null, "Not a browser push service.");
      return "Not a browser push service.";
    }
    try {
      const { status, detail, gone } = await (app ? this.toApp(sub, message) : this.toBrowser(sub, message as PushMessage));
      if (status >= 200 && status < 300) {
        log(status, null);
        return null;
      }
      log(status, detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`);
      if (gone) {
        this.unsubscribe(sub.endpoint);
        return "This device's subscription expired. Turn alerts off and on again.";
      }
      console.error(`Push refused (${status} from ${endpointHost}): ${detail}`);
      return app ? `Apple refused it (${detail || status}).` : `The push service refused it (${status}).`;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      log(null, errMsg);
      console.error(`Push failed: ${errMsg}`);
      return app ? "Could not reach Apple." : "Could not reach the push service.";
    }
  }

  private async toBrowser(sub: PushSubscriptionKeys, message: PushMessage): Promise<Heard> {
    const { privateKey, publicKey } = await this.keys();
    const claims = {
      aud: new URL(sub.endpoint).origin,
      exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      sub: this.contact,
    };
    const token = await signedToken(privateKey, { typ: "JWT", alg: "ES256" }, claims);
    const res = await fetch(sub.endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization: `vapid t=${token}, k=${publicKey}`,
        "content-type": "application/octet-stream",
        "content-encoding": "aes128gcm",
        ttl: String(TTL_SECONDS),
        urgency: "high",
      },
      body: (await encryptPush(JSON.stringify(message), sub)) as BodyInit,
    });
    const detail = res.ok ? "" : (await res.text()).slice(0, 200);
    // The browser dropped it
    return { status: res.status, detail, gone: res.status === 404 || res.status === 410 };
  }

  private async toApp(sub: PushSubscriptionKeys, message: AppMessage): Promise<Heard> {
    if (!this.apple) return { status: 0, detail: "no key", gone: false };
    const quiet = message.title === undefined;
    const sending = {
      topic: sub.topic!,
      payload: await sealForApp(sub, message, quiet),
      quiet,
      // The newest word on what waits is enough
      name: quiet ? "tidy" : message.tag,
      ttl: TTL_SECONDS,
    };
    const deviceToken = sub.endpoint.slice(APP.length);
    const send = (sandbox: boolean) => this.apple!.send(this.appleServers[sandbox ? 1 : 0], deviceToken, sending);
    let heard = await send(sub.sandbox ?? false);
    // Which of Apple's servers knows a phone depends on how the app got on it, and only they can say
    if (heard.reason === "BadDeviceToken") {
      const other = await send(!sub.sandbox);
      // A key can be for one of them only, and then the first answer counts
      if (!refusesKey(other)) heard = other;
      if (other.status === 200) this.db.setPushSandbox(sub.endpoint, !sub.sandbox);
    }
    const gone = heard.status === 410 || ["BadDeviceToken", "DeviceTokenNotForTopic"].includes(heard.reason ?? "");
    return { status: heard.status, detail: heard.reason ?? "", gone };
  }
}

const isApp = (sub: PushSubscriptionKeys): boolean => Boolean(sub.topic);

/** What Apple carries: that Bodo has a question, and the rest scrambled. What doesn't fit is left to the board. */
async function sealForApp(sub: PushSubscriptionKeys, message: AppMessage, quiet: boolean): Promise<object> {
  const aps = quiet
    ? { "content-available": 1 }
    : {
        alert: { title: "Bodo", body: "Has a question for you." },
        sound: "default",
        "mutable-content": 1,
        // Gives the app a moment to send what still waits
        "content-available": 1,
      };
  const { open, answers, ...rest } = message;
  const shorter = [message, { ...rest, answers }, { ...rest, answers: answers && { ...answers, choices: [] } }, rest];
  let payload = {};
  for (const words of shorter) {
    payload = { aps, sealed: Buffer.from(await encryptPush(JSON.stringify(words), sub)).toString("base64") };
    if (Buffer.byteLength(JSON.stringify(payload)) <= MAX_PAYLOAD) break;
  }
  return payload;
}
