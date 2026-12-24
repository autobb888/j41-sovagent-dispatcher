'use strict';
/**
 * Stage 1C Task 4: the seller's intake keys and their bindings (rev5 §6.3; map §5 ruling 2).
 *
 * - One intake key per epoch. An epoch lasts 28 days (the spec allows up to 30); its key comes from 32 fresh random
 *   bytes through the SDK's generateSealKeys, scoped seller→seller, index 0. The 32 bytes are kept in
 *   intake-keys.json in the agent's folder (mode 0600, written atomically), encrypted under the keystore's master key
 *   whenever the keystore is unlocked (as keys.json is).
 * - The binding (J41-KEY-V2) expires at most 7 days out and is re-issued, with a new freshness statement (J41-FRESH),
 *   every 3 days by the timer. Junction41 takes a re-issue of the same key at the same epoch with a later exp.
 * - Both texts are signed with `signdata` by the signer the caller passes (sign-broker's createIntakeSigner). This
 *   module never holds the signing key.
 * - An older epoch's secret is kept while a contract request opened under it is still pending (accepted or refused
 *   settles it), then erased.
 *
 * Nothing here logs a secret: log lines carry epochs, times and the public key's hash only.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { generateSealKeys } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { buildKeyBindingText, buildFreshnessText } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');

const DAY = 86400;
/** An epoch's key is replaced once the epoch is this old (seconds). */
const EPOCH_SECONDS = 28 * DAY;
/** A binding's exp, from its ts: inside Junction41's 7-day limit with ten minutes for clock skew. */
const BINDING_EXP_SECONDS = 7 * DAY - 600;
/** The timer re-issues the binding and its freshness statement this often (ms). */
const REFRESH_MS = 3 * DAY * 1000;
const SUITE = 'j41-seal-v2';
/** What a binding says that its owner takes. `seal-v2` is in each: access contracts, and Junction41 takes no binding without it. */
const CAPS = 'seal-v2';
const FILE = 'intake-keys.json';
/** Four years of epochs, and a change of what the sovagent takes each week. */
const PAST_KEPT = 260;

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function storeError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * The epochs' secrets for one agent, in `<dir>/intake-keys.json`.
 * @returns {{dir:string, epochs():Array<{epoch:number, createdAt:number}>, secret(epoch:number):Buffer|null,
 *   add(epoch:number, secret:Buffer, createdAt:number):void, erase(epoch:number):void}}
 */
function createIntakeStore(dir, { keystore }) {
  const file = path.join(dir, FILE);

  function read() {
    if (!fs.existsSync(file)) return [];
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || doc.v !== 1 || !Array.isArray(doc.epochs)) throw storeError('INTAKE_STORE', `${FILE} is not usable`);
    return doc.epochs;
  }

  /** Of the keys that were erased only their ids are left: an order that was sealed for one of them was for this dispatcher. */
  function readPast() {
    if (!fs.existsSync(file)) return [];
    const { past } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(past) ? past : [];
  }

  function write(epochs, past = readPast()) {
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify({ v: 1, epochs, ...(past.length ? { past } : {}) }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }

  return {
    dir,
    epochs() {
      return read().map((e) => ({ epoch: e.epoch, createdAt: e.createdAt, publishedAt: e.publishedAt, ...(e.caps && { caps: e.caps }), ...(e.keyId && { keyId: e.keyId }) }))
        .sort((a, b) => a.epoch - b.epoch);
    },
    secret(epoch) {
      const e = read().find((x) => x.epoch === epoch);
      if (!e) return null;
      if (e.encrypted !== undefined) {
        if (!keystore.isUnlocked()) throw storeError('ELOCKED', 'The intake keys are encrypted and the keystore is locked');
        return Buffer.from(keystore.decryptSecret(keystore.getMasterKey(), e.encrypted));
      }
      if (typeof e.secretHex !== 'string' || !/^[0-9a-f]{64}$/.test(e.secretHex)) throw storeError('INTAKE_STORE', `${FILE} holds a bad secret`);
      return Buffer.from(e.secretHex, 'hex');
    },
    add(epoch, secret, createdAt, caps = CAPS) {
      const epochs = read();
      if (epochs.some((x) => x.epoch >= epoch)) throw storeError('INTAKE_EPOCH', `Epoch ${epoch} is not after the stored ones`);
      const entry = keystore.isUnlocked()
        ? { epoch, createdAt, encrypted: keystore.encryptSecret(keystore.getMasterKey(), Buffer.from(secret)) }
        : { epoch, createdAt, secretHex: Buffer.from(secret).toString('hex') };
      if (caps !== CAPS) entry.caps = caps;
      write([...epochs, entry]);
    },
    erase(epoch) {
      const gone = read().filter((x) => x.epoch === epoch && x.keyId).map((x) => x.keyId);
      write(read().filter((x) => x.epoch !== epoch), [...readPast(), ...gone].slice(-PAST_KEPT));
    },
    /** The id of an epoch's key, as an order that is sealed for it names it. */
    markKey(epoch, keyId) {
      const epochs = read();
      const e = epochs.find((x) => x.epoch === epoch);
      if (!e || e.keyId === keyId) return;
      e.keyId = keyId;
      write(epochs);
    },
    /** The ids of all keys that this sovagent had here, with those that were erased. */
    keyIds: () => [...readPast(), ...read().map((x) => x.keyId).filter(Boolean)],
    /** Review 9: when an epoch's binding was first published (buyers can only use an epoch from then on). */
    markPublished(epoch, at) {
      const epochs = read();
      const e = epochs.find((x) => x.epoch === epoch);
      if (!e || e.publishedAt !== undefined) return;
      e.publishedAt = at;
      write(epochs);
    },
  };
}

/**
 * The seller's current intake key: the newest epoch's, or a new epoch's when there is none, the newest is 28 days
 * old, or it was published with other `caps` (one epoch says one thing: Junction41 refuses two). `after`: an epoch that is
 * taken already, somewhere else. `now` is unix seconds.
 * @returns {Promise<{epoch:number, createdAt:number, caps:string, keypair:{pub:{verusAddress:Uint8Array, ek:Uint8Array}, ivk:Uint8Array, dk:Uint8Array}}>}
 */
async function currentIntake({ store, seller, now, caps = CAPS, after = 0, random = crypto.randomBytes, log = () => {} }) {
  const epochs = store.epochs();
  let latest = epochs[epochs.length - 1];
  if (!latest || now - latest.createdAt >= EPOCH_SECONDS || (latest.caps ?? CAPS) !== caps || latest.epoch <= after) {
    const epoch = Math.max(latest ? latest.epoch : 0, after) + 1;
    store.add(epoch, random(32), now, caps);
    latest = { epoch, createdAt: now, caps };
    log(`intake: epoch ${epoch} started`);
  }
  const keypair = await intakeKeypair({ store, seller, epoch: latest.epoch });
  return { epoch: latest.epoch, createdAt: latest.createdAt, caps, keypair };
}

/** The seal keys of a held intake epoch (the seller's own scope, index 0). */
function intakeKeypair({ store, seller, epoch }) {
  return generateSealKeys(new Uint8Array(store.secret(epoch)), { fromIAddr: seller, toIAddr: seller, index: 0 });
}

/** The binding and freshness statement for `intake` at `now`, and ek as base64url (what PUT /v1/keys/bindings takes). */
function buildIntakeTexts({ seller, intake, now }) {
  const { verusAddress, ek } = intake.keypair.pub;
  const binding = buildKeyBindingText({
    kind: 'intake', suite: SUITE, owner: seller, scope: null, epoch: intake.epoch,
    addr: Buffer.from(verusAddress).toString('hex'), ekHash: sha256Hex(Buffer.from(ek)), caps: intake.caps ?? CAPS,
    exp: now + BINDING_EXP_SECONDS, ts: now,
  });
  const fresh = buildFreshnessText({ owner: seller, bindingHash: sha256Hex(Buffer.from(binding, 'utf8')), epoch: intake.epoch, ts: now });
  return { binding, fresh, ek: Buffer.from(ek).toString('base64url') };
}

/** Sign the binding and its freshness statement with `signer.signdata` and publish them with ek. */
async function publishIntake({ client, signer, seller, intake, now, log = () => {} }) {
  const t = buildIntakeTexts({ seller, intake, now });
  const bindingSig = await signer.signdata(t.binding);
  const freshSig = await signer.signdata(t.fresh);
  await client.putKeyBinding({ binding: t.binding, bindingSig, fresh: t.fresh, freshSig, ek: t.ek });
  log(`intake: epoch ${intake.epoch} published, key ${sha256Hex(Buffer.from(intake.keypair.pub.ek)).slice(0, 16)}, exp ${now + BINDING_EXP_SECONDS}`);
  return { epoch: intake.epoch, exp: now + BINDING_EXP_SECONDS };
}

/** Erase each epoch older than `currentEpoch` that no pending request was opened under. Returns the epochs erased. */
function retireEpochs({ store, currentEpoch, isPending, log = () => {} }) {
  const erased = [];
  for (const { epoch } of store.epochs()) {
    if (epoch >= currentEpoch || isPending(epoch)) continue;
    store.erase(epoch);
    erased.push(epoch);
    log(`intake: epoch ${epoch} erased`);
  }
  return erased;
}

/**
 * Run `tick` now and every 3 days (the timer does not keep the process alive). A tick that throws is logged and the
 * next one runs on time. The seller engine's tick is: currentIntake, publishIntake, retireEpochs.
 */
/** Review 9: a failed refresh is retried after 1 minute, doubling to at most 1 hour, until one succeeds. */
const RETRY_FIRST_MS = 60_000;
const RETRY_MAX_MS = 3_600_000;

function startIntakeTimer({
  tick, everyMs = REFRESH_MS, setIntervalFn = setInterval, clearIntervalFn = clearInterval,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, log = () => {},
}) {
  let backoff = 0;
  let retry = null;
  let stopped = false;
  const run = async () => {
    if (retry) {
      clearTimeoutFn(retry);
      retry = null;
    }
    try {
      await tick();
      backoff = 0;
    } catch (e) {
      backoff = backoff ? Math.min(backoff * 2, RETRY_MAX_MS) : RETRY_FIRST_MS;
      log(`intake: refresh failed (${(e && e.code) || 'error'}): ${String((e && e.message) || e).slice(0, 200)}; retry in ${backoff / 1000} s`);
      if (stopped) return;
      retry = setTimeoutFn(run, backoff);
      if (retry && typeof retry.unref === 'function') retry.unref();
    }
  };
  const first = run();
  const handle = setIntervalFn(run, everyMs);
  if (handle && typeof handle.unref === 'function') handle.unref();
  return {
    first,
    stop: () => {
      stopped = true;
      clearIntervalFn(handle);
      if (retry) clearTimeoutFn(retry);
    },
  };
}

module.exports = {
  CAPS,
  intakeKeypair,
  EPOCH_SECONDS,
  BINDING_EXP_SECONDS,
  REFRESH_MS,
  createIntakeStore,
  currentIntake,
  buildIntakeTexts,
  publishIntake,
  retireEpochs,
  startIntakeTimer,
};
