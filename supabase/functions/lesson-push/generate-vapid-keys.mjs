import { webcrypto } from "node:crypto";

const subtle = webcrypto.subtle;
const keyPair = await subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"],
);

const publicKey = await subtle.exportKey("jwk", keyPair.publicKey);
const privateKey = await subtle.exportKey("jwk", keyPair.privateKey);
const rawPublicKey = new Uint8Array(
  await subtle.exportKey("raw", keyPair.publicKey),
);
const vapidPublicKey = Buffer.from(rawPublicKey).toString("base64url");
const exportedKeys = JSON.stringify({ publicKey, privateKey });

console.log("VAPID_KEYS_JSON=" + exportedKeys);
console.log("VAPID_PUBLIC_KEY=" + vapidPublicKey);
