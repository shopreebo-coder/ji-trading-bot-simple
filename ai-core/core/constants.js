"use strict";
const ACTIONS = Object.freeze(["NO_TRADE", "HOLD", "OPEN_POSITION", "CLOSE_POSITION", "PARTIAL_CLOSE", "MOVE_STOP_LOSS", "MOVE_TAKE_PROFIT", "REDUCE_RISK"]);
const MODES = Object.freeze(["observe", "recommend", "approval_required"]);
module.exports = { ACTIONS, MODES };
