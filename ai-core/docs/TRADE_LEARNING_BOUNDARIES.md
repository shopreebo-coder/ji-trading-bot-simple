# Trade Learning Boundaries

## What the learning report does
- Uses persisted FOREX ENGINE PRO `trade_close` events only.
- Uses the realized close result (`profitPips`) as the financial outcome.
- Groups observations by symbol, session and side so unlike samples are not blended.
- Excludes synthetic closes by default.
- Marks groups below the configured minimum sample as insufficient.

## What it does not do
- It does not infer causality from observational correlations.
- It does not claim a durable edge or predict future profitability.
- It does not use MFE, MAE, exit efficiency, or hypothetical/counterfactual outcomes as realized P/L.
- It does not optimize parameters, change strategy logic, or affect Live execution.

## Evidence handling
The default minimum pattern sample is 20 closed trades per group. This is a review threshold, not a statistical guarantee. Results should be checked for data completeness, regime changes, costs, spread, slippage and selection effects before any human-approved experiment is considered. No production change follows automatically from this report.
