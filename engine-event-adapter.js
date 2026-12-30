'use strict';
const { buildTradeLifecycles } = require('../intelligence/trade-lifecycle');

// Accepts already-retrieved event rows. This adapter intentionally performs no network
// calls and never writes to the FOREX ENGINE PRO database.
function createLifecycleSnapshot({ eventRows = [] } = {}) {
  if (!Array.isArray(eventRows)) throw new TypeError('eventRows_must_be_array');
  return buildTradeLifecycles(eventRows);
}
module.exports = { createLifecycleSnapshot };
