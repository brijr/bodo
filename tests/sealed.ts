import { expect } from "bun:test";

export const b64 = (text: string) => new Uint8Array(Buffer.from(text, "base64url"));
export const text = (data: ArrayBuffer | Uint8Array) => Buffer.from(data as Uint8Array).toString("base64url");
export const ecdh = { name: "ECDH", namedCurve: "P-256" };

export async function keyPair(pub: string, priv: string): Promise<CryptoKeyPair> {
  const raw = b64(pub);
  const jwk = { kty: "EC", crv: "P-256", x: text(raw.slice(1, 33)), y: text(raw.slice(33)), d: priv };
  return {
    publicKey: await crypto.subtle.importKey("raw", raw, ecdh, true, []),
    privateKey: await crypto.subtle.importKey("jwk", jwk, ecdh, true, ["deriveBits"]),
  };
}

/** What a browser does on arrival, written from the RFC rather than from the sender. */
export async function decrypt(body: Uint8Array<ArrayBuffer>, keys: CryptoKeyPair, auth: Uint8Array<ArrayBuffer>): Promise<string> {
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
