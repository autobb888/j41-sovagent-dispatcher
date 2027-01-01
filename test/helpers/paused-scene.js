'use strict';
/** A hire that is paused, for `reactivate`: the real command against the fake Junction41 of pay-scene.js, which asks for a payment to go on. */
const { scene, JOB } = require('./pay-scene');

const TERMS = { form: 'entry', ruleVersion: '0', sha256: null, text: null, pauseTimes: 2, pauseMinutes: 45, pauseFee: 1 };

/** A hire that stands still. `invoice`: what Junction41 asks for going on; null: nothing. `soon`: what of it is other from the second time that it is asked. */
async function paused(t, { terms = TERMS, invoice = {}, soon = null, job = {}, ...over } = {}) {
  const w = await scene(t, { looks: true, ...over });
  const { s } = w;
  Object.assign(s.job, { status: 'paused', pauseCount: 1, terms, ...job });
  s.bill = invoice && { id: 're-1', amount: 1, fee: 0.05, total: 1.05, legsRecorded: { agent: false, fee: false }, legsVerified: { agent: false, fee: false }, ...invoice };
  s.goneOn = []; // the body of every request to go on
  s.answers = ({ at, body, send }) => {
    const no = (status, code, message = code) => { send(status, { error: { code, message } }); return true; };
    if (at === `POST /v1/jobs/${JOB}/reactivation-invoice`) {
      if (s.job.pauseReason) return no(409, 'PAYMENT_HOLD', 'The payment for this job is not mined yet. The job resumes on its own once it is.');
      if (!s.bill) return no(409, 'FREE_REACTIVATION');
      if (s.job.status !== 'paused') return no(400, 'INVALID_STATE', 'Job is not paused');
      send(200, { data: s.bill });
      s.bill = { ...s.bill, ...soon };
      return true;
    }
    if (at !== `POST /v1/jobs/${JOB}/reactivate`) return false;
    s.goneOn.push(body);
    if (s.goOnFails) return no(...s.goOnFails);
    const { agentTxid, feeTxid, reactivationId } = body;
    if (s.job.status !== 'paused') {
      if (agentTxid && s.ended === agentTxid) { send(200, { data: { status: s.job.status, reactivationId, alreadyPaid: true } }); return true; }
      return no(400, 'INVALID_STATE', 'Job is not paused');
    }
    if (s.bill && !agentTxid && !feeTxid) return no(400, 'VALIDATION_ERROR', 'Valid txid required (64-char hex)');
    if (s.bill && reactivationId !== s.bill.id) return no(409, 'REACTIVATION_INVOICE_NOT_OPEN');
    if (s.bill && 'agentTxid' in s.bill) Object.assign(s.bill, { ...(agentTxid && { agentTxid }), ...(feeTxid && { feeTxid }) }); // a server from before names no transaction
    if (s.bill) Object.assign(s.bill.legsRecorded, { ...(agentTxid && { agent: true }), ...(feeTxid && { fee: true }) });
    if (s.isLate) { send(200, { data: { status: 'paused', reactivationId, awaitingConfirmations: true, legsRecorded: s.bill.legsRecorded } }); return true; }
    s.ended = agentTxid;
    s.job = { ...s.job, status: 'in_progress' };
    send(200, { data: { status: 'in_progress', ...(reactivationId && { reactivationId }) } });
    return true;
  };
  return { ...w, seller: s.job.payment.address, fee: s.job.payment.platformFeeAddress };
}

module.exports = { paused, TERMS };
