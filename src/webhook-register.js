'use strict';
/**
 * Register an agent's J41 webhook, or bring the one already registered for
 * its URL back in line (2.38.0).
 *
 * The dispatcher verifies every delivery with the secret in
 * agents/<id>/webhook-config.json. J41 used to drop the secret a client sent
 * and generate its own, so a hook registered before that backend fix holds a
 * different secret and every delivery to it fails the signature check (401).
 * The same bug also auto-disabled those hooks after 10 failures. So when the
 * hook for this URL already exists, its secret is PATCHed to the local one
 * and it is re-enabled (`active: true` also resets its failure count).
 *
 * A failed PATCH is a loud warning, never a throw. Webhook delivery is
 * best-effort; poll still runs and stays the source of truth, so a hook the
 * PATCH could not fix only means this agent runs on poll alone.
 *
 * The backend answers `secretSource: 'client'` when it applied the secret
 * sent. A backend older than that fix answers without it, having dropped the
 * secret: that is a warning too (every delivery would be answered 401), not
 * "registered" or "synced".
 *
 * Running in webhook mode keeps this agent's hook enabled: every start
 * re-enables it, even if its owner disabled it. To stop deliveries, run the
 * dispatcher in poll mode (no --webhook-url) or stop it.
 */

function tooOld(warn, label, url, verb) {
  warn(
    `  WARNING ${label}: J41 ${verb} webhook ${url} but did not confirm it uses this dispatcher's secret: ` +
    'the backend is older than the client-secret fix. Every delivery will be answered 401 until J41 is upgraded; ' +
    'this agent runs on poll alone meanwhile.',
  );
}

/**
 * @param {object} client  SDK client: listWebhooks, registerWebhook, updateWebhook.
 * @param {object} opts
 * @param {string} opts.url     the agent's webhook URL
 * @param {string} opts.secret  the local secret (64 lowercase hex)
 * @param {string} [opts.label] the agent id, for log lines
 * @param {(msg: string) => void} [opts.warn]
 * @returns {Promise<{action: 'registered'|'synced'|'sync-failed'|'backend-too-old', id?: string, error?: string}>}
 *   Rejects only if listing or registering fails (the caller logs and skips).
 */
async function syncAgentWebhook(client, { url, secret, label = '', warn = (m) => console.warn(m) }) {
  const list = await client.listWebhooks();
  const found = (Array.isArray(list) ? list : []).find((w) => w && w.url === url);
  if (!found) {
    const created = await client.registerWebhook(url, ['*'], secret);
    if (!created || created.secretSource !== 'client') {
      tooOld(warn, label, url, 'registered');
      return { action: 'backend-too-old', id: created && created.id };
    }
    return { action: 'registered' };
  }
  const id = found.id || found.webhookId;
  let res;
  try {
    if (!id) throw new Error('the listed webhook has no id');
    res = await client.updateWebhook(id, { secret, active: true });
  } catch (e) {
    const error = (e && e.message) || String(e);
    warn(
      `  WARNING ${label}: webhook ${url} exists but its secret could not be synced or the hook re-enabled (${error}). ` +
      'J41 may sign deliveries with a secret this dispatcher does not hold (every delivery answered 401), ' +
      'or keep the hook disabled. Webhook mode is degraded to poll for this agent until the next start.',
    );
    return { action: 'sync-failed', id, error };
  }
  if (!res || res.secretSource !== 'client') {
    tooOld(warn, label, url, 'updated');
    return { action: 'backend-too-old', id };
  }
  return { action: 'synced', id };
}

module.exports = { syncAgentWebhook };
