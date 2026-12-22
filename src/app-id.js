'use strict';
/**
 * What this program says of itself with every request to Junction41 (`X-J41-Client`): its name and its version, nothing else.
 * Junction41 tells the sellers whose version can't answer orders for datasets, and lists none of theirs until they update.
 */
const { version } = require('../package.json');

module.exports = { APP: Object.freeze({ name: 'dispatcher', version }) };
