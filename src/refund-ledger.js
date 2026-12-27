'use strict';
/**
 * Where the refund approval queue and the paid keys live, and one read of both.
 *
 * cli.js writes these files; control.js and held-hires.js only read them. The paths are
 * here so the readers and the writer cannot drift apart.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const DISPATCHER_DIR = path.join(os.homedir(), '.j41', 'dispatcher');
const PENDING_REFUNDS_PATH = path.join(DISPATCHER_DIR, 'pending-refunds.json');
const REFUNDED_JOBS_PATH = path.join(DISPATCHER_DIR, 'refunded-jobs.json');

/**
 * `{ entries, refunded }`: the approval queue (object by key) and the set of keys a refund
 * was sent for. Null when either file is there and is not what it must be. A missing file
 * is empty. Callers that guard money treat null as "refuse".
 */
function readRefundLedger(pendingPath = PENDING_REFUNDS_PATH, refundedPath = REFUNDED_JOBS_PATH) {
  const read = (file, empty) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : empty);
  try {
    const entries = read(pendingPath, {});
    const paid = read(refundedPath, []);
    if (!entries || typeof entries !== 'object' || Array.isArray(entries) || !Array.isArray(paid)) return null;
    return { entries, refunded: new Set(paid) };
  } catch {
    return null;
  }
}

/**
 * Where one refund key stands in the queue:
 *   unknown           the ledger could not be read
 *   unfiled           not in the queue yet
 *   pending_approval  waiting for the owner's approve
 *   approved          approved, and the send has not gone out
 *   sent              a refund transaction went out (or the entry reads refunded)
 *   needs_review      this dispatcher cannot send it
 *   rejected          the owner rejected it
 *   owner_pays        of a sovagent that is run here for somebody: its owner pays it (hosting/refunds.js)
 *   unrecognised      filed, in a status this dispatcher does not know (the files ARE readable)
 */
function refundKeyState(ledger, key) {
  if (!ledger) return 'unknown';
  const filed = ledger.entries && ledger.entries[key];
  if ((ledger.refunded && ledger.refunded.has(key)) || (filed && (filed.status === 'refunded' || filed.refundTxid))) return 'sent';
  if (!filed) return 'unfiled';
  if (['pending_approval', 'approved', 'needs_review', 'rejected', 'owner_pays'].includes(filed.status)) return filed.status;
  return 'unrecognised';
}

module.exports = { DISPATCHER_DIR, PENDING_REFUNDS_PATH, REFUNDED_JOBS_PATH, readRefundLedger, refundKeyState };
