/** Notifications for the iPhone app, sent straight to Apple with the key of whoever signed the app. */
import http2 from "node:http2";

export interface AppleKey {
  /** What is in the .p8 file. */
  key: string;
  keyId: string;
  team: string;
}

export interface AppleMessage {
  /** The app's bundle ID. */
  topic: string;
  payload: unknown;
  /** Wakes the app and shows nothing. Apple lets only a few of these through in an hour. */
  quiet?: boolean;
  /** A later one with the same name takes the place of this one. */
  name?: string;
  /** Seconds Apple keeps it for a phone that is off. */
  ttl: number;
}

export interface AppleAnswer {
  status: number;
  /** Apple's word for what was wrong, such as BadDeviceToken. */
  reason: string | null;
}

/**
 * Apple won't take the key on this server, which says nothing about the phone. Its 403s are all about the key,
 * and several of them fit one that is only for its other server. A signature that is too old is no such sign.
 */
export const refusesKey = ({ status, reason }: AppleAnswer): boolean =>
  (status === 403 && reason !== "ExpiredProviderToken") || reason === "TopicDisallowed";

export const PRODUCTION = "https://api.push.apple.com";
export const SANDBOX = "https://api.sandbox.push.apple.com";
/** What Apple accepts for one notification. */
export const MAX_PAYLOAD = 4096;
/** Apple refuses a signature older than an hour, and too many new ones. */
const SIGNATURE_MS = 45 * 60_000;
const WAIT_MS = 10_000;

const b64url = (data: ArrayBuffer | string) => Buffer.from(data as string).toString("base64url");

/** A signed statement, as both Apple and the browsers' push services ask for. */
export async function signedToken(privateKey: CryptoKey, header: object, claims: object): Promise<string> {
  const unsigned = [header, claims].map((part) => b64url(JSON.stringify(part))).join(".");
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, Buffer.from(unsigned));
  return `${unsigned}.${b64url(signature)}`;
}

export class ApplePush {
  private signed: { at: number; token: Promise<string> } | null = null;

  constructor(private key: AppleKey) {}

  private token(): Promise<string> {
    if (!this.signed || Date.now() - this.signed.at > SIGNATURE_MS) this.signed = { at: Date.now(), token: this.sign() };
    return this.signed.token;
  }

  private async sign(): Promise<string> {
    const { key, keyId, team } = this.key;
    const der = Buffer.from(key.replace(/-----[^-]+-----|\s/g, ""), "base64");
    const ecdsa = { name: "ECDSA", namedCurve: "P-256" };
    const privateKey = await crypto.subtle.importKey("pkcs8", der, ecdsa, false, ["sign"]);
    return signedToken(privateKey, { alg: "ES256", kid: keyId }, { iss: team, iat: Math.floor(Date.now() / 1000) });
  }

  async send(server: string, deviceToken: string, message: AppleMessage): Promise<AppleAnswer> {
    const answer = await this.post(server, deviceToken, message);
    if (answer.reason !== "ExpiredProviderToken") return answer;
    // The Mac's clock was changed
    this.signed = null;
    return this.post(server, deviceToken, message);
  }

  /** Apple only speaks HTTP/2, which `fetch` doesn't. Questions are rare enough for a connection each. */
  private async post(
    server: string,
    deviceToken: string,
    { topic, payload, quiet, name, ttl }: AppleMessage
  ): Promise<AppleAnswer> {
    const authorization = `bearer ${await this.token()}`;
    const session = http2.connect(server);
    try {
      return await new Promise<AppleAnswer>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Apple didn't answer.")), WAIT_MS);
        const fail = (err: Error) => {
          clearTimeout(timer);
          reject(err);
        };
        session.on("error", fail);
        const req = session.request({
          ":method": "POST",
          ":path": `/3/device/${deviceToken}`,
          authorization,
          "apns-topic": topic,
          "apns-push-type": quiet ? "background" : "alert",
          "apns-priority": quiet ? "5" : "10",
          "apns-expiration": String(Math.floor(Date.now() / 1000) + ttl),
          ...(name && { "apns-collapse-id": name }),
        });
        let status = 0;
        let body = "";
        req.setEncoding("utf8");
        req.on("response", (headers) => (status = Number(headers[":status"])));
        req.on("data", (chunk: string) => (body += chunk));
        req.on("error", fail);
        req.on("end", () => {
          clearTimeout(timer);
          let reason: string | null = null;
          try {
            reason = (JSON.parse(body) as { reason?: string }).reason ?? null;
          } catch {
            // It says nothing when all is well
          }
          if (status) resolve({ status, reason });
          else reject(new Error("Apple closed the connection."));
        });
        req.end(JSON.stringify(payload));
      });
    } finally {
      session.destroy();
    }
  }
}
