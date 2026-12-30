# Integration plan — approval required at each production boundary

1. Review this isolated package and run its tests.
2. Add read-only adapters for the existing Live telemetry events and open-position snapshots. Do not change `index.js` execution paths.
3. Mount the authenticated router on a private/internal interface only; add request signing, rate limits, replay protection, and health monitoring.
4. Verify PostgreSQL persistence and restart recovery using a separate test database.
5. Observe-only deployment: record market snapshots, position states, model recommendations and timestamps; no execution adapter.
6. Evaluate predictions against actual filled trades, separately tracking hypothetical excursions and realized P/L after spread, slippage and fees.
7. Any future execution adapter requires a separate design, threat model, explicit approval, and a fresh implementation review. Human approval must be bound to an immutable action payload and expire on material market/state changes.

No step in this plan is automatically performed by the current patch.

## Host integration adapter (v1.4)

`integrations/host-adapter.js` now provides a single composition point for the existing FOREX ENGINE PRO host:

- `createForexAICoreHost({ db, projectRoot, policy })` uses the host's existing read-only `db.all()` interface to read allowlisted `events` rows and creates the central agent with a filesystem project reader.
- The filesystem reader is restricted to the explicit `PROJECT_AREAS` allowlist, rejects symlinks/non-regular files, resolves paths under the supplied project root, and retains per-file/total read limits from `project-reader.js`.
- `mountForexAICore(app, aiCore)` mounts the authenticated router only when `AI_CORE_ENABLED=on`. Default is disabled.
- Mount prefix defaults to `/api/ai-core`. The API still requires `AI_CORE_INTERNAL_TOKEN` and uses bearer-token authentication.

Illustrative host-side wiring (not applied to production `telemetry/server.js`):

```js
const { db } = require('./index');
const { createForexAICoreHost, mountForexAICore } = require('../ai-core/integrations/host-adapter');

if (process.env.AI_CORE_ENABLED === 'on') {
  const aiCore = await createForexAICoreHost({
    db,
    projectRoot: require('path').join(__dirname, '..'),
    policy: {},
  });
  mountForexAICore(app, aiCore);
}
```

The host's actual Express app initialization and startup ordering must be checked before applying this wiring. The example is an integration contract, not an instruction to paste it blindly. First deployment should use OANDA practice mode, a private token, and observe-only permissions. Do not expose the AI CORE routes publicly without authentication. No AI CORE output is connected to order placement or Live entry/exit/risk logic.
