'use strict';
/** Junction41 as it is asked at the end of a rental (`lookAtEnd` in compute-supply.js): the hire is delivered, and `ask(lease)` says what was paid for more time. */
const saidPaid = (ask) => async (lease) => ({ status: 'delivered', paid: await ask(lease), isMoreOpen: false });

module.exports = { saidPaid };
