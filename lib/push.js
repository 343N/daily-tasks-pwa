// Minimal Web Push sender built on node:crypto: VAPID authentication
// (RFC 8292) and aes128gcm payload encryption (RFC 8291 / RFC 8188).

import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const toB64url = (buf) => Buffer.from(buf).toString('base64url');
const fromB64url = (str) => Buffer.from(str, 'base64url');

// Push services of the major browsers. Subscriptions pointing anywhere else
// are refused so the server can't be used to send requests to arbitrary URLs.
const PUSH_SERVICE_HOSTS = [
  'fcm.googleapis.com', // Chrome, Android, Samsung Internet
  'push.services.mozilla.com', // Firefox
  'push.apple.com', // Safari, iOS
  'notify.windows.com', // Edge
];

/** Loads the server's VAPID key pair, generating one on first run. */
export async function loadVapidKeys(dataDir) {
  const file = path.join(dataDir, 'vapid.json');
  let jwk;
  try {
    jwk = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    jwk = privateKey.export({ format: 'jwk' });
    await fs.writeFile(file, JSON.stringify(jwk), { mode: 0o600 });
  }
  return {
    privateKey: crypto.createPrivateKey({ key: jwk, format: 'jwk' }),
    // Uncompressed P-256 point, the form browsers expect as applicationServerKey.
    publicKey: toB64url(Buffer.concat([Buffer.from([4]), fromB64url(jwk.x), fromB64url(jwk.y)])),
  };
}

/** Returns a clean { endpoint, keys } object, or null if the input isn't a valid subscription. */
export function validateSubscription(input, { allowAnyHost = false } = {}) {
  if (!input || typeof input !== 'object') return null;
  const { endpoint, keys } = input;
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return null;

  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (allowAnyHost) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  } else if (
    url.protocol !== 'https:' ||
    !PUSH_SERVICE_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
  ) {
    return null;
  }

  if (typeof keys?.p256dh !== 'string' || typeof keys?.auth !== 'string') return null;
  const p256dh = fromB64url(keys.p256dh);
  const auth = fromB64url(keys.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) return null;
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** Encrypts a payload for one subscription (RFC 8291, single aes128gcm record). */
export function encryptPayload(plaintext, { p256dh, auth }) {
  const receiverPublic = fromB64url(p256dh);
  const authSecret = fromB64url(auth);

  const ecdh = crypto.createECDH('prime256v1');
  const senderPublic = ecdh.generateKeys();
  const sharedSecret = ecdh.computeSecret(receiverPublic);

  const hkdf = (ikm, salt, info, length) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), receiverPublic, senderPublic]);
  const ikm = hkdf(sharedSecret, authSecret, keyInfo, 32);
  const salt = crypto.randomBytes(16);
  const contentKey = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);

  const cipher = crypto.createCipheriv('aes-128-gcm', contentKey, nonce);
  const record = Buffer.concat([
    cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), // 0x02 = last record
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  // Header: salt (16) | record size (4) | key id length (1) | key id (sender public key)
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = senderPublic.length;
  return Buffer.concat([header, senderPublic, record]);
}

function vapidAuthorization(endpoint, vapid, subject) {
  const header = toB64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = toB64url(
    JSON.stringify({
      aud: new URL(endpoint).origin,
      exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
      sub: subject,
    }),
  );
  const unsigned = `${header}.${claims}`;
  const signature = crypto.sign('sha256', Buffer.from(unsigned), { key: vapid.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${toB64url(signature)}, k=${vapid.publicKey}`;
}

/**
 * Sends one push message. Resolves to { ok, status, gone, detail }; `gone`
 * means the subscription no longer exists and should be forgotten.
 */
export async function sendPush(subscription, payload, { vapid, subject, ttl = 3600, urgency = 'high', topic }) {
  const headers = {
    TTL: String(ttl),
    Urgency: urgency,
    'Content-Type': 'application/octet-stream',
    'Content-Encoding': 'aes128gcm',
    Authorization: vapidAuthorization(subscription.endpoint, vapid, subject),
  };
  if (topic) headers.Topic = topic;

  const res = await fetch(subscription.endpoint, {
    method: 'POST',
    headers,
    body: encryptPayload(JSON.stringify(payload), subscription.keys),
    signal: AbortSignal.timeout(15000),
  });
  const ok = res.status >= 200 && res.status < 300;
  const detail = ok ? '' : (await res.text().catch(() => '')).slice(0, 300);
  return { ok, status: res.status, gone: res.status === 404 || res.status === 410, detail };
}
