# FOREX ENGINE PRO — 3 GiB data-module budget

The configured budget is **3 GiB of logical data**, not RAM. The Railway PostgreSQL volume remains 5 GB; the application measures `pg_database_size(current_database())` for the 3 GiB data-module cap and reports Railway physical volume usage separately. SQLite measures the filesystem containing `DATA_DIR`.

At 80% (2.4 GiB), optional research and AI learning writes pause. At 90%, the status is critical. At 100%, non-critical writes remain blocked. If measurement is unavailable, the status is `UNKNOWN` and optional writes fail closed.

Critical execution safety records are not suppressed: decisions, approvals, durable broker command/close ledgers, confirmed trade open/close events, and required recovery writes remain available. Non-critical observations, agent-run traces, trade-experience learning ingestion, Shadow LAB projections and optional backups are paused. Knowledge artifacts already stored remain readable; the Knowledge Layer can continue consolidating available evidence.

No automatic deletion, truncation, vacuum-based retention, or backup rotation is performed by this budget. Historical records are preserved. The monitor exposes `GET /api/storage/budget` and the database statistics response.

This is a logical database-data cap, not a hard physical volume quota. PostgreSQL WAL, system catalogs and other cluster files contribute to Railway volume usage but are not included in `pg_database_size(current_database())`; monitor the Railway volume metric separately.
