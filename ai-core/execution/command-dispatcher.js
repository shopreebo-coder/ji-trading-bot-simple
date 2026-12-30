"use strict";

const { validateCommand, CommandLedger } = require("./command-contract");

/**
 * Narrow command boundary between AI CORE and the broker adapter.
 * The dispatcher never creates or repairs a trading decision. It can only
 * reject a command whose source/account state is stale or unsafe.
 */
class CommandDispatcher {
  constructor({ getCurrentState, validateSafety, executeBrokerCommand, recordEvent, ledger = new CommandLedger(), clock = () => Date.now() }) {
    for (const [name, fn] of Object.entries({ getCurrentState, validateSafety, executeBrokerCommand, recordEvent })) {
      if (typeof fn !== "function") throw new TypeError(`${name}_function_required`);
    }
    this.getCurrentState = getCurrentState;
    this.validateSafety = validateSafety;
    this.executeBrokerCommand = executeBrokerCommand;
    this.recordEvent = recordEvent;
    this.ledger = ledger;
    this.clock = clock;
  }

  async dispatch(rawCommand) {
    const command = validateCommand(rawCommand, this.clock());
    const claim = await this.ledger.claim(command, this.clock());
    if (!claim.claimed) {
      return { accepted: false, duplicate: true, status: claim.status, messageId: command.messageId };
    }

    let submissionStarted = false;
    try {
      const state = await this.getCurrentState(command);
      if (!state || state.available !== true) throw new Error("current_account_state_unavailable");
      if (state.accountStateVersion !== command.accountStateVersion) throw new Error("stale_account_state");
      if (state.sourceSnapshotHash !== command.sourceSnapshotHash) throw new Error("stale_market_snapshot");
      if (this.clock() >= Date.parse(command.expiresAt)) throw new Error("command_expired_before_execution");

      const safety = await this.validateSafety(command, state);
      if (!safety || safety.allowed !== true) {
        const reason = safety?.reason || "safety_veto";
        await this.ledger.mark(command.messageId, "REJECTED");
        await this.recordEvent({ type: "COMMAND_REJECTED", command, reason });
        return { accepted: false, duplicate: false, status: "REJECTED", reason, messageId: command.messageId };
      }

      if (command.action === "NO_TRADE" || command.action === "HOLD") {
        await this.ledger.mark(command.messageId, "NO_ACTION");
        await this.recordEvent({ type: "COMMAND_NO_ACTION", command });
        return { accepted: true, duplicate: false, status: "NO_ACTION", messageId: command.messageId };
      }

      // Do not automatically retry broker calls: a timeout can mean the broker
      // accepted the order. Reconciliation must resolve UNKNOWN before retry.
      await this.ledger.mark(command.messageId, "SUBMITTING");
      submissionStarted = true;
      await this.recordEvent({ type: "COMMAND_SUBMITTING", command });
      let result;
      try {
        result = await this.executeBrokerCommand(command, state);
      } catch (error) {
        await this.ledger.mark(command.messageId, "UNKNOWN");
        await this.recordEvent({ type: "COMMAND_UNKNOWN", command, error: String(error?.message || error) });
        return { accepted: false, duplicate: false, status: "UNKNOWN", reason: "broker_result_requires_reconciliation", messageId: command.messageId };
      }
      const status = result?.status;
      if (!new Set(["FILLED", "PARTIALLY_FILLED", "REJECTED", "CANCELLED", "FAILED", "UNKNOWN", "SUBMITTED"]).has(status)) {
        await this.ledger.mark(command.messageId, "UNKNOWN");
        await this.recordEvent({ type: "COMMAND_UNKNOWN", command, error: "invalid_broker_result" });
        return { accepted: false, duplicate: false, status: "UNKNOWN", reason: "invalid_broker_result_requires_reconciliation", messageId: command.messageId };
      }
      await this.ledger.mark(command.messageId, status);
      await this.recordEvent({ type: "COMMAND_RESULT", command, result });
      return { accepted: status === "FILLED" || status === "PARTIALLY_FILLED" || status === "SUBMITTED", duplicate: false, status, result, messageId: command.messageId };
    } catch (error) {
      const reason = String(error?.message || error);
      // Once submission may have started, a local exception (including event
      // persistence failure) must never relabel the command REJECTED: the broker
      // may already have accepted it. Mark UNKNOWN and require reconciliation.
      if (submissionStarted) {
        try { await this.ledger.mark(command.messageId, "UNKNOWN"); } catch (_) {}
        try { await this.recordEvent({ type: "COMMAND_UNKNOWN", command, error: reason }); } catch (_) {}
        return { accepted: false, duplicate: false, status: "UNKNOWN", reason: "submission_may_have_reached_broker_reconciliation_required", messageId: command.messageId };
      }
      await this.ledger.mark(command.messageId, "REJECTED");
      try { await this.recordEvent({ type: "COMMAND_REJECTED", command, reason }); } catch (_) {}
      return { accepted: false, duplicate: false, status: "REJECTED", reason, messageId: command.messageId };
    }
  }
}

module.exports = { CommandDispatcher };
