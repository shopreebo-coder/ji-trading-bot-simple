# FOREX ENGINE PRO — Broker Ownership Integration Report

Date: 2026-12-18

## Required architecture

AI Core is the single decision authority. Live is the only OANDA-connected module and the only owner of broker credentials, HTTP transport, market/account reads, transaction history reads, and order execution. AI Core receives a narrow broker port created by Live; it does not construct OANDA HTTP clients or adapters and does not receive the OANDA API key.

## Changes in this candidate

- Added `live/oanda-broker-gateway.js` as the single Live-owned OANDA boundary.
- Moved the execution adapter and read adapter under `live/`.
- Changed the central AI runtime to consume the injected `brokerPort`; it no longer constructs OANDA read or execution adapters or receives the OANDA API key / HTTP client.
- Changed the execution host to execute through the Live-owned broker port.
- Removed the duplicate OANDA execution adapter from `ai-core/execution` and redirected its adapter tests to the Live adapter.
- Removed OANDA network-client construction from the AI Core snapshot-provider module; read-client construction now lives in Live.
- Disabled legacy `placeTrade`, `closeTrade`, and `manageTrades` entry points. The legacy `strategy()` already fails closed. The main loop runs only `aiCore.runCycle()`.
- Added ownership tests proving AI Core has no OANDA HTTP client or API key and that the Live gateway performs broker reads/execution.

## Verification

- AI Core + integration + execution tests: 248/248 PASS.
- `node --check` on all JavaScript files: PASS.
- Live broker gateway mock test: PASS.
- No real OANDA orders were sent.

## Not yet certified

- OANDA Practice end-to-end test with the actual Railway environment.
- PostgreSQL migration and recovery verification against a staging database matching Railway.
- Deployment to GitHub branch / Railway. The production environment remains unchanged.
- Live trading activation is not included.

## Operational boundary

Live owns the OANDA API key and the only broker gateway. AI Core creates decisions and commands; the Live execution boundary validates and executes them, then returns broker receipts. On AI Core failure, no new entries are sent through a legacy strategy.
