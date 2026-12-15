'use strict';
/**
 * Public orchard response. A GET never returns rows. The dataset is delivered
 * on a paid job after the seller accepts. Query parameters do not unlock it.
 */

function publicOrchardCard() {
  return {
    hire: 'j41-dispatcher hire <buyer> pippinapples.agentplatform@ --amount <quoted price> --color <color> --kind <kind> --taste <taste> --q <text> --pay --yes',
    note: 'A GET without quote=1 returns this card and no rows. quote=1 counts the rows that match --color, --kind, --taste, and --q, and returns that count times the per-row price. It still returns no rows. A question with no rows is not a hire. hire --amount must be that price. The seller accepts, the buyer pays, and data-open returns the rows after the review window is set. Later pages are rows already paid for. complete ends the bearer.',
  };
}

/**
 * Stage 2A Task 7: the public card of one catalog dataset, at /j41/datasets/<i-address>/<datasetId>. What the published
 * catalog says of it (public already) and how to hire it by name; never a row.
 * @param {{seller:string, record:{datasetId, title, description, rows, fields, pricing, status}}} args
 */
function publicDatasetCard({ seller, record }) {
  const id = record.datasetId;
  const retired = record.status === 'retired';
  return {
    dataset: id,
    seller,
    title: record.title,
    description: record.description,
    rows: record.rows,
    fields: record.fields,
    pricing: record.pricing,
    status: record.status,
    hire: `j41-dispatcher hire <buyer> ${seller} --dataset ${id} --amount <quoted price> --where <field>:<op>:<value> --q <text> --pay --yes`,
    note: `${retired ? 'This dataset is retired: it is not for sale. ' : ''}A GET without quote=1 returns this card and no rows. `
      + 'quote=1&terms=<base64url of the canonical terms {"v":2,"dataset":…,"where":[…],"q":…}> counts the rows that match '
      + "and returns that count times this dataset's per-row price. It still returns no rows. --where takes a declared "
      + 'field, an op (eq, in, gte, lte, contains) and a value; --dataset names this dataset. The seller accepts, the '
      + 'buyer pays, and data-open returns the rows after the review window is set.',
  };
}

module.exports = { publicOrchardCard, publicDatasetCard };
