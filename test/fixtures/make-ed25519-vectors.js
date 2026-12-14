'use strict';
/**
 * Owner round (1F): Ed25519 edge cases for the contract signature checks. Both sides verify with
 * @noble/curves 1.9.7, strict (zip215: false): the dispatcher in src/contract-ed25519.js (checkpoints) and through the
 * SDK's verifyFrank (receipt frames), the backend in src/contracts/ed25519.ts. Each vector carries the verdict that
 * check gives (`strict`) and, for the record, what Node's OpenSSL Ed25519 gives (`openssl`, the backend's check before
 * this round): where the two differ, the two sides would have disagreed about the same signature.
 * Run: node test/fixtures/make-ed25519-vectors.js > test/fixtures/contract-ed25519-vectors.json
 * (then copy the file to the backend's test/fixtures and update the sha256 its test pins).
 */
const crypto = require('node:crypto');
const { ed25519 } = require('@noble/curves/ed25519');

const Point = ed25519.Point || ed25519.ExtendedPoint;
const L = ed25519.CURVE.n;
const P = 2n ** 255n - 19n;
const hex = (b) => Buffer.from(b).toString('hex');
const le32 = (n) => { const b = Buffer.alloc(32); let x = n; for (let i = 0; i < 32; i++) { b[i] = Number(x & 0xffn); x >>= 8n; } return b; };
const fromLe = (b) => { let n = 0n; for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]); return n; };
const H = (...parts) => fromLe(crypto.createHash('sha512').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest()) % L;

const seed = Buffer.alloc(32, 7);
const msg = Buffer.from('J41-CONTRACT-CHECKPOINT|v:1|edge', 'utf8');
const ext = ed25519.utils.getExtendedPublicKey(seed);
const a = ext.scalar;
const A = Buffer.from(ext.pointBytes);
const IDENTITY = le32(1n); // y = 1, x = 0
const ZERO = le32(0n);
// A point of order 8 (Bernstein et al.'s torsion list): its fourth multiple is not the identity.
const T8 = Buffer.from('c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a', 'hex');
const t8 = Point.fromHex(T8);
if (!t8.isSmallOrder() || t8.multiply(4n).equals(Point.ZERO)) throw new Error('T8 is not of order 8');

const cases = [];
const add = (name, why, pub, sig) => cases.push({ name, why, pub: hex(pub), msg: hex(msg), sig: hex(sig) });

const good = Buffer.from(ed25519.sign(msg, seed));
add('valid', 'an ordinary signature', A, good);
add('s_plus_l', 'S replaced by S + L (not reduced below the group order)', A,
  Buffer.concat([good.subarray(0, 32), le32(fromLe(good.subarray(32)) + L)]));
add('identity_key', 'the public key is the identity point; R the identity, S = 0', IDENTITY, Buffer.concat([IDENTITY, ZERO]));
add('order8_key', 'the public key is a point of order 8; R the identity, S = 0', T8, Buffer.concat([IDENTITY, ZERO]));
add('noncanonical_identity_key', 'the identity point encoded with y = p + 1; R the identity, S = 0', le32(P + 1n), Buffer.concat([IDENTITY, ZERO]));
{
  // R the identity encoded with y = p + 1, S = k·a: the equation holds for the point R decodes to.
  const Rn = le32(P + 1n);
  const k = H(IDENTITY, A, msg);
  add('noncanonical_r', 'R the identity encoded with y = p + 1, S = k·a', A, Buffer.concat([Rn, le32((k * a) % L)]));
}
{
  // R the identity, canonical: S = k·a satisfies [S]B = R + [k]A exactly.
  const k = H(IDENTITY, A, msg);
  add('identity_r', 'R the identity (canonical), S = k·a', A, Buffer.concat([IDENTITY, le32((k * a) % L)]));
}
{
  // A mixed-order key A' = A + T8, signed with a's nonce: the cofactored equation holds, the cofactorless one does
  // not unless k is a multiple of 8. The nonce is searched until k mod 8 != 0.
  const Am = Buffer.from(Point.fromHex(A).add(t8).toRawBytes ? Point.fromHex(A).add(t8).toRawBytes() : Point.fromHex(A).add(t8).toBytes());
  for (let i = 0; ; i++) {
    const r = H(Buffer.from(`nonce-${i}`)) || 1n;
    const R = Buffer.from(Point.BASE.multiply(r).toRawBytes ? Point.BASE.multiply(r).toRawBytes() : Point.BASE.multiply(r).toBytes());
    const k = H(R, Am, msg);
    if (k % 8n === 0n) continue;
    add('mixed_order_key', 'the key A + T8 (T8 of order 8), S = r + k·a: only the cofactored equation holds', Am,
      Buffer.concat([R, le32((r + k * a) % L)]));
    break;
  }
}
add('wrong_message', 'a valid signature over another message', A, Buffer.from(ed25519.sign(Buffer.from('other'), seed)));

const spki = (pub) => crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(pub, 'hex')]), format: 'der', type: 'spki' });
for (const c of cases) {
  c.strict = ed25519.verify(Buffer.from(c.sig, 'hex'), Buffer.from(c.msg, 'hex'), Buffer.from(c.pub, 'hex'), { zip215: false });
  let o;
  try { o = crypto.verify(null, Buffer.from(c.msg, 'hex'), spki(c.pub), Buffer.from(c.sig, 'hex')); } catch { o = false; }
  c.openssl = o;
  c.permissive = ed25519.verify(Buffer.from(c.sig, 'hex'), Buffer.from(c.msg, 'hex'), Buffer.from(c.pub, 'hex'));
}
process.stdout.write(`${JSON.stringify(cases, null, 1)}\n`);
