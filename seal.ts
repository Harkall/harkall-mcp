// Small Web Crypto helpers, shared by Node tests and the Worker.
const enc = new TextEncoder(),
  dec = new TextDecoder();
const b64 = (b: ArrayBuffer | Uint8Array) =>
  Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString(
    "base64url",
  );
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));
async function aesKey(secret: string) {
  const raw = Buffer.from(secret, "base64");
  if (raw.length !== 32)
    throw Error("TOKEN_ENCRYPTION_KEY must be 32 bytes, base64-encoded");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}
// Encrypts JSON for storage. `bind` ties the ciphertext to its row, so a
// value copied to another user's row fails to decrypt.
export async function seal(secret: string, value: unknown, bind: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(bind) },
    await aesKey(secret),
    enc.encode(JSON.stringify(value)),
  );
  return "v1." + b64(iv) + "." + b64(data);
}
export async function unseal<T>(secret: string, sealed: string, bind: string) {
  const [v, iv, data] = sealed.split(".");
  if (v !== "v1" || !iv || !data) throw Error("Unreadable stored secret");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(iv), additionalData: enc.encode(bind) },
    await aesKey(secret),
    unb64(data),
  );
  return JSON.parse(dec.decode(plain)) as T;
}
async function hmacKey(secret: string) {
  if (secret.length < 32) throw Error("IDENTITY_SECRET is too short");
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}
export async function sign(secret: string, message: string) {
  return b64(
    await crypto.subtle.sign(
      "HMAC",
      await hmacKey(secret),
      enc.encode(message),
    ),
  );
}
export async function verify(secret: string, message: string, sig: string) {
  try {
    return await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      unb64(sig),
      enc.encode(message),
    );
  } catch {
    return false;
  }
}
// "<base64url JSON>.<HMAC>": what harkall.com sends back after login.
export async function signToken(secret: string, payload: object) {
  const body = b64(enc.encode(JSON.stringify(payload)));
  return body + "." + (await sign(secret, body));
}
export async function readToken<T>(secret: string, token: string) {
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return undefined;
  if (!(await verify(secret, body, sig))) return undefined;
  return JSON.parse(dec.decode(unb64(body))) as T;
}
export const randomId = (bytes = 24) =>
  b64(crypto.getRandomValues(new Uint8Array(bytes)));
