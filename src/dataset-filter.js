'use strict';
/**
 * What names a dataset and what may stand in a condition on its rows. Whether a whole question fits a dataset, and which rows
 * fit it, is decided by the SDK's shared rules (@junction41/sovagent-sdk/sovdata).
 */

// 2B final fix wave (M3): `-` alone is refused: it is the contract text's "no dataset" (Dataset:-), so a dataset named
// it could be published but never contracted.
const DATASET_ID_RE = /^(?!-$)[a-z0-9-]{1,48}$/;
/** Who sells it. */
const I_ADDRESS_RE = /^i[1-9A-HJ-NP-Za-km-z]{25,40}$/;
const DEFAULT_DATASET_ID = 'default';
const QUESTION_OPS = Object.freeze(['eq', 'in', 'gte', 'lte', 'contains']);

module.exports = { DATASET_ID_RE, DEFAULT_DATASET_ID, I_ADDRESS_RE, QUESTION_OPS };
