# Shadow Switch PostgreSQL Persistence Fix — 2026-12-29

## Finding
The runtime settings table uses `module_id` as its primary key and has no `id` column. The PostgreSQL telemetry adapter automatically appends `RETURNING id` to INSERT statements unless a RETURNING clause is already present. The registry upsert did not specify RETURNING, so a PostgreSQL runtime toggle could fail even though the in-memory/mock persistence tests passed.

## Repair
The upsert in `telemetry/managers/RuntimeModuleRegistry.js` now ends with `RETURNING module_id`. This prevents the adapter from appending the invalid `RETURNING id` and returns a real key from the row.

## Tests
- RuntimeModuleRegistry unit tests: PASS
- RuntimeModuleRegistry persistence test: PASS
- Shadow master switch tests: PASS
- Shadow runtime tests: PASS
- Combined: 10 passed, 0 failed

## Not yet verified
- No live Railway PostgreSQL toggle was executed.
- No Railway restart was performed.
- No GitHub push or Railway deployment was performed.
- No OANDA request or order was made.

Production readiness remains unconfirmed until the PostgreSQL integration workflow and a separately approved Practice deployment/restart check pass.
