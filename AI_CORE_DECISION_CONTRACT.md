# AI CORE decision contract — Stage 3 foundation

This document describes the strict model-output and command boundary currently implemented. It does not authorize live execution or constitute a production cutover.

## Decision actions

- `NO_TRADE`: no qualified entry; no broker request.
- `HOLD`: maintain the current state; no broker request.
- `OPEN_POSITION`: requires `side` (`BUY`/`SELL`), positive `units`, positive absolute `stopLoss` and `takeProfit`, and positive `riskPercent`.
- `CLOSE_POSITION`: closes the identified current position; the position identity is supplied by the trusted Live snapshot, not invented by the model.
- `PARTIAL_CLOSE`: requires positive `closeUnits` and a matching current position.
- `REDUCE_RISK`: requires positive `closeUnits` and a matching current position; maps to a partial reduction at the execution boundary.
- `MOVE_STOP_LOSS`: requires positive absolute `stopLoss` and a matching current position.
- `MOVE_TAKE_PROFIT`: requires positive absolute `takeProfit` and a matching current position.

## Strictness rules

- Unknown model fields and unknown execution-command envelope fields are rejected; malformed JSON is rejected; no repair or inference is performed. The model decision schema and the execution command schema are separate contracts, with an explicit conversion boundary between them.
- Parameters that do not apply to the selected action are rejected.
- Position-management decisions must refer to a current position for the same symbol as the market snapshot.
- Risk percentage is accepted only for a new entry and is checked against the configured policy. `riskPercent` is expressed in percentage points: `1.0` means 1% of equity. The legacy `RISK_PERCENT` environment value is a fraction (`0.01` means 1%) and is converted to percentage points once when the Live policy is built.
- `HOLD` and `NO_TRADE` are recorded as no-op outcomes and do not call the broker adapter.
- The resulting decision remains `executable: false`; this stage does not enable AI CORE live authority.
- Live's technical safety layer remains veto-only and does not rewrite strategic intent.

## Still required before Stage 3 can be called complete

1. Add full account-level risk inputs and enforce daily loss, drawdown, exposure, margin, and instrument-specific limits using verified account state.
2. Validate stop/target direction against the current bid/ask and position side, including minimum distance and instrument precision.
3. Add explicit policy for replacing an existing SL/TP and monotonic stop protection (never loosen risk unless explicitly authorized by policy).
4. Validate partial-close units against current position units and broker minimum/step constraints.
5. Add schema versioning/compatibility tests for model and command contracts.
6. Keep `executable: false` until the complete policy and end-to-end Practice validation are approved.

## Stage 3 implementation update — risk and price vetoes

The command envelope now carries `riskPercent` for `OPEN` only. It is mandatory for a new entry and rejected on non-entry actions. The decision-to-command converter forwards the model's declared risk percentage without calculating or repairing it.

`execution/trade-safety-validator.js` adds a veto-only validation boundary for:

- verified account facts: equity, available margin, daily loss, drawdown, gross exposure, and open-position count;
- explicit policy limits for each account metric and maximum proposed risk;
- current bid/ask, instrument price precision, minimum stop distance, and BUY/SELL SL/TP direction;
- current position identity and symbol;
- partial-close minimum, step, and remaining-position constraints;
- monotonic stop-loss protection, preventing a stop from being loosened unless policy explicitly disables tightening-only behavior.

The validator fails closed when required account facts or policy limits are missing. It is a separate safety callback for the dispatcher; it does not alter commands. It has not been enabled against the production Live loop. Instrument precision, minimum distance, unit minimums, and account limits must be populated from verified broker metadata and an explicitly approved policy before Practice execution.

Remaining Stage 3 work: connect the validator to the Practice host with a trusted state/policy provider, validate account-level exposure calculations and margin semantics against OANDA Practice snapshots, and add version compatibility tests for the complete model/command schema.

## Stage 3 implementation update — FX account-currency risk calculation

`execution/forex-risk-calculator.js` now provides a standalone, fail-closed calculator for standard FX pairs. It converts stop-distance loss from the instrument quote currency into the account currency using either an explicit direct bid or inverse ask. Conversion quotes require valid bid/ask values and a fresh timestamp; no stale quote, synthetic cross, or inferred rate is accepted. Unsupported/non-FX instruments are rejected.

The calculator is unit-tested for identity conversion, direct and inverse conversion, cross-currency risk, stale/missing/invalid rates, and invalid instruments/stops. It is not yet wired into the execution host or production Live. Before it can be used for an execution veto, the Practice host must supply fresh conversion quotes and verified instrument metadata, and the validator must compare the calculated account-currency risk with the AI-declared risk and approved policy.

### Snapshot-to-validator alignment

The Live execution host accepts the OANDA snapshot-provider envelope and maps its nested `accountState` into the validator's canonical account/position fields. It carries the exact cached market snapshot alongside the account snapshot. OANDA `NAV` and `marginAvailable` are used only when explicitly present; balance is not treated as equity. Open-position count comes from the normalized open-trade list. Daily loss, drawdown, and gross exposure are not synthesized and remain mandatory fail-closed inputs for OPEN until a trusted provider supplies them against the same account-state version.

### Trusted account-risk metric binding

The opt-in Live execution host now accepts an optional `getRiskMetrics` dependency for OPEN validation. When supplied, the provider must return `available: true`, the exact `accountStateVersion` from the current OANDA account snapshot, a fresh `observedAt` timestamp, and finite `dailyLossPercent`, `drawdownPercent`, and `grossExposurePercent` values. The host rejects stale or differently bound metrics and never merges them into another account snapshot. If the provider is absent, throws, or returns invalid/unbound data, the existing validator continues to fail closed because the required account metrics remain unknown.

This is an integration boundary, not yet a completed metric calculator or durable baseline implementation. The provider must still be implemented from verified OANDA account/position data and durable day-start/high-water baselines. Gross exposure must use fresh conversion quotes for every open instrument. No actual Practice account has been queried to validate those semantics.

## Contract version and snapshot-bound risk metrics (2026-12-08)

- Execution commands now accept only `apiVersion: "1.0"`; unknown versions are rejected before dispatch. This prevents a structurally different model output from being interpreted as the current command schema.
- Account risk metrics must match both `accountStateVersion` and `sourceSnapshotHash` from the exact state used for the command. Matching only the account version is insufficient because the decision also depends on a specific market snapshot.
- `dailyLossPercent`, `drawdownPercent`, and `grossExposurePercent` must each be finite, non-negative numbers. Missing, negative, non-finite, stale, or cross-snapshot values veto OPEN.
- This validates the provider contract; it does not yet implement the durable calculation/provider for those metrics. OPEN remains blocked unless a trusted provider supplies them.

### Durable equity baselines and gross FX exposure calculator

`execution/account-risk-metrics.js` adds two locally tested primitives:

- `DurableEquityBaselineStore` persists an explicitly supplied UTC-day starting equity and an account-level high-water equity. It computes daily loss from the verified day-start baseline and drawdown from the persistent account high-water mark. It deliberately refuses to initialize a missing day baseline from an arbitrary mid-day observation.
- `calculateGrossExposurePercent` sums absolute FX position notionals in account currency. Each open position requires a fresh bid/ask market quote and a fresh direct/inverse quote-to-account conversion observation. It does not net long and short positions and does not infer cross rates.

These are calculation/storage primitives, not yet a complete production provider. The caller must obtain a verified day-start equity baseline at the UTC day boundary, retrieve complete current open positions, fetch fresh market and conversion quotes for every open instrument, and bind the resulting metrics to the exact account and market snapshot. Until this orchestration is implemented and validated against OANDA Practice, OPEN must remain fail-closed. No daily baseline is guessed after a restart or mid-day startup.

## Independent execution-side risk reconciliation

For `OPEN`, the isolated Live Execution host requires `getRiskMetrics()` to return `proposedTradeRiskPercent`, calculated independently from the proposed units, current executable-side quote (ASK for BUY, BID for SELL), Stop Loss, current account equity/currency, and a fresh explicit conversion quote where needed. The host compares this value with the AI CORE command's declared `riskPercent`; the default allowed absolute difference is 0.02 percentage points. Missing or mismatched calculated risk vetoes the command. The calculator uses the current quote as an estimated entry price, so actual fill slippage, gaps, commissions and financing can change realized loss. This reconciliation is local/mock-tested and is not wired into production Live.


## Execution command envelope strictness (2026-12-08)

The execution command validator now rejects every envelope key outside its explicit allowlist (`apiVersion`, message/decision/correlation identifiers, timestamps, snapshot/account versions, action, reason code, and the supported symbol/position/side/size/risk/protection fields). Unknown keys are not silently discarded. This prevents an upstream model or adapter from attaching unrecognized execution semantics that the current executor would otherwise ignore. The model-output schema remains separately validated before conversion into the execution envelope.

## Stage 3 final local validation update (2026-12-08)

The OANDA snapshot-to-risk composition forwards explicit account-snapshot and quote freshness limits into the account-risk metrics provider. The opt-in Practice host consumes these metrics for OPEN through its trusted callback and vetoes absent, stale, invalid, or snapshot-mismatched results. The model-output schema now exports version `1.0`; compatibility tests verify the model-to-command conversion, the separate execution command API version `1.0`, and fail-closed rejection of unsupported versions and unknown fields.

Local mocked integration and contract tests pass. This is not a substitute for a real OANDA Practice validation: actual NAV/margin semantics, live conversion quotes, broker metadata constraints and complete order lifecycle have not been checked against a Practice account. Stage 3 therefore remains open pending separately approved Practice validation. `executable` remains false.

## Mandatory central Live authority — 2026-12-18

The production Live loop now composes `createCentralLiveRuntime` as a mandatory
startup dependency. The loop calls only `aiCore.runCycle()`; legacy `strategy()` and
`manageTrades()` are not invoked and are not a fallback. The central service is the
only source of `OPEN`, `CLOSE`, `MODIFY_SL`, and `MODIFY_TP` commands. The Live-owned
execution host checks account snapshot version, market snapshot hash, command TTL,
account-risk metrics, exposure, daily loss/drawdown limits, trade-count limits, and
instrument-specific execution constraints before calling OANDA.

OPEN commands require a verified exact UTC midnight NAV baseline in
`ai_core_verified_day_start_baselines`. The runtime does not infer this value from a
midday NAV. Full CLOSE commands write a durable close intent before broker submission,
then require the exact OANDA fill/trade identity and commit the close event once. If
any of these checks or persistence steps fail, the command is blocked or left UNKNOWN
for recovery; no legacy strategy is activated. Partial close commands are vetoed until
partial-close intent recovery is implemented.
