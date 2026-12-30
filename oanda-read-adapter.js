"use strict";

const { sanitizeMarketSnapshot, stableHash } = require("../ai-core/core/validation");

function number(value, field, { positive = false, nonNegative = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || (positive && n <= 0) || (nonNegative && n < 0)) {
    throw new Error(`invalid_oanda_${field}`);
  }
  return n;
}

function firstPrice(levels, field) {
  if (!Array.isArray(levels) || !levels.length) throw new Error(`oanda_${field}_unavailable`);
  return number(levels[0].price, field, { positive: true });
}

function timeframeMs(timeframe) {
  const match = /^(S|M|H|D|W)(\d+)$/.exec(String(timeframe || ""));
  if (!match) throw new Error("unsupported_oanda_timeframe");
  const unit = { S: 1000, M: 60_000, H: 3_600_000, D: 86_400_000, W: 604_800_000 }[match[1]];
  return unit * Number(match[2]);
}

function assertFreshTimestamp(value, field, nowMs, maxAgeMs, maxFutureSkewMs = 5_000) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error(`oanda_${field}_timestamp_unavailable`);
  const age = nowMs - timestamp;
  if (age > maxAgeMs || age < -maxFutureSkewMs) throw new Error(`oanda_${field}_stale_or_future`);
  return timestamp;
}

function normalizeOandaMarket({ price, candles, timeframe, source = "oanda-live", observedAt = new Date().toISOString(), maxQuoteAgeMs = 15_000, nowMs = Date.parse(observedAt) }) {
  if (!price || typeof price.instrument !== "string") throw new Error("oanda_price_instrument_required");
  if (!Array.isArray(candles) || candles.length < 16) throw new Error("oanda_candles_insufficient");
  if (price.status && price.status !== "tradeable") throw new Error("oanda_instrument_not_tradeable");
  assertFreshTimestamp(price.time, "quote", nowMs, maxQuoteAgeMs);
  const complete = candles.filter(c => c && c.complete === true && c.mid);
  if (complete.length < 16) throw new Error("oanda_complete_candles_insufficient");
  const intervalMs = timeframeMs(timeframe);
  const latestCandle = complete[complete.length - 1];
  const latestCandleTime = assertFreshTimestamp(latestCandle.time, "candle", nowMs, intervalMs * 2 + maxQuoteAgeMs);
  if (latestCandleTime > nowMs + 5_000) throw new Error("oanda_candle_from_future");
  const bid = firstPrice(price.bids, "bid");
  const ask = firstPrice(price.asks, "ask");
  if (ask < bid) throw new Error("oanda_crossed_market_quote");
  // 15 closes are needed to calculate 14 true ranges without losing the
  // previous-close component of the first range.
  const ranges = complete.slice(-15).map(c => {
    const high = number(c.mid.h, "candle_high", { positive: true });
    const low = number(c.mid.l, "candle_low", { positive: true });
    const close = number(c.mid.c, "candle_close", { positive: true });
    if (high < low || close < low || close > high) throw new Error("invalid_oanda_candle_ohlc");
    return { high, low, close };
  });
  const tr = ranges.slice(1).map((c, i) => Math.max(c.high - c.low, Math.abs(c.high - ranges[i].close), Math.abs(c.low - ranges[i].close)));
  const atr = tr.reduce((sum, v) => sum + v, 0) / tr.length;
  const momentum = ranges[ranges.length - 1].close - ranges[0].close;
  return sanitizeMarketSnapshot({
    observedAt, source, symbol: price.instrument, timeframe,
    bid, ask, spread: ask - bid, atr, momentum,
    trend: momentum > 0 ? "up" : momentum < 0 ? "down" : "flat",
    session: "unknown",
  });
}

function normalizeOandaAccountState({ account, trades, observedAt = new Date().toISOString() }) {
  if (!account || !Array.isArray(trades)) throw new Error("oanda_account_state_unavailable");
  const balance = number(account.balance, "account_balance", { positive: true });
  const marginUsed = number(account.marginUsed, "account_margin_used", { nonNegative: true });
  // OANDA AccountSummary exposes NAV and marginAvailable. Preserve them only
  // when supplied; never infer equity from balance or available margin.
  const equity = account.NAV == null ? null : number(account.NAV, "account_nav", { positive: true });
  const marginAvailable = account.marginAvailable == null ? null : number(account.marginAvailable, "account_margin_available", { nonNegative: true });
  const currency = typeof account.currency === "string" && account.currency.trim() ? account.currency.toUpperCase() : null;
  if (!currency) throw new Error("oanda_account_currency_unavailable");
  const positions = trades.map(t => {
    const signedUnits = number(t.currentUnits, "trade_units");
    if (signedUnits === 0) throw new Error("oanda_zero_unit_open_trade");
    const openTimestamp = Date.parse(t.openTime || "");
    if (!Number.isFinite(openTimestamp) || openTimestamp > Date.parse(observedAt) + 5_000) throw new Error("oanda_trade_open_time_invalid");
    return {
      tradeId: String(t.id), symbol: t.instrument,
      side: signedUnits > 0 ? "BUY" : "SELL", units: Math.abs(signedUnits),
      openPrice: t.price == null ? null : number(t.price, "trade_open_price", { positive: true }),
      unrealizedPnl: number(t.unrealizedPL ?? 0, "trade_unrealized_pl"),
      stopLoss: t.stopLossOrder?.price == null ? null : number(t.stopLossOrder.price, "trade_stop_loss", { positive: true }),
      takeProfit: t.takeProfitOrder?.price == null ? null : number(t.takeProfitOrder.price, "trade_take_profit", { positive: true }),
      openTime: t.openTime,
      minutesOpen: Math.max(0, (Date.parse(observedAt) - openTimestamp) / 60_000),
    };
  });
  const canonical = { accountId: String(account.id || ""), balance, marginUsed, currency, positions, ...(equity == null ? {} : { equity }), ...(marginAvailable == null ? {} : { marginAvailable }) };
  if (!canonical.accountId) throw new Error("oanda_account_id_unavailable");
  return { ...canonical, observedAt, accountStateVersion: stableHash(canonical) };
}


function createOandaReadClient({ http, baseUrl, accountId, headers, timeoutMs = 10_000 }) {
  if (!http || typeof http.get !== "function") throw new TypeError("oanda_http_get_required");
  if (typeof baseUrl !== "string" || !/^https:\/\//.test(baseUrl)) throw new Error("oanda_https_base_url_required");
  if (typeof accountId !== "string" || !accountId.trim()) throw new Error("oanda_account_id_required");
  if (!headers || typeof headers !== "object") throw new Error("oanda_headers_required");
  const root = baseUrl.replace(/\/$/, "");
  const account = `${root}/v3/accounts/${encodeURIComponent(accountId)}`;
  async function get(path, params) {
    const response = await http.get(path, { headers, params, timeout: timeoutMs });
    if (!response || response.status < 200 || response.status >= 300 || !response.data) throw new Error("oanda_read_response_invalid");
    return response.data;
  }
  return {
    async getPrice(symbol) {
      const data = await get(`${account}/pricing`, { instruments: symbol });
      const price = data.prices?.find(item => item.instrument === symbol);
      if (!price) throw new Error("oanda_price_missing_for_instrument");
      return price;
    },
    async getCandles(symbol, timeframe, count = 100) {
      const data = await get(`${root}/v3/instruments/${encodeURIComponent(symbol)}/candles`, { granularity: timeframe, count, price: "M" });
      if (!Array.isArray(data.candles)) throw new Error("oanda_candles_payload_invalid");
      return data.candles;
    },
    async getAccount() {
      const data = await get(`${account}/summary`);
      if (!data.account) throw new Error("oanda_account_summary_missing");
      return data.account;
    },
    async getOpenTrades() {
      const data = await get(`${account}/openTrades`);
      if (!Array.isArray(data.trades)) throw new Error("oanda_open_trades_payload_invalid");
      return data.trades;
    },
    async getInstrumentSpecifications(symbols) {
      if (!Array.isArray(symbols) || !symbols.length || symbols.some(s => typeof s !== "string" || !/^[A-Z]{3}_[A-Z]{3}$/.test(s))) {
        throw new Error("oanda_instrument_symbols_invalid");
      }
      const data = await get(`${account}/instruments`, { instruments: symbols.join(",") });
      if (!Array.isArray(data.instruments)) throw new Error("oanda_instrument_metadata_payload_invalid");
      const byName = new Map(data.instruments.map(item => [item.name, item]));
      return symbols.map(symbol => {
        const item = byName.get(symbol);
        if (!item || item.type !== "CURRENCY" || item.name !== symbol) throw new Error(`oanda_instrument_metadata_missing:${symbol}`);
        const displayPrecision = Number(item.displayPrecision);
        const tradeUnitsPrecision = Number(item.tradeUnitsPrecision);
        const pipLocation = Number(item.pipLocation);
        const minimumTradeSize = number(item.minimumTradeSize, "minimum_trade_size", { positive: true });
        if (!Number.isInteger(displayPrecision) || displayPrecision < 0 || displayPrecision > 10 ||
            !Number.isInteger(tradeUnitsPrecision) || tradeUnitsPrecision < 0 || tradeUnitsPrecision > 10 ||
            !Number.isInteger(pipLocation) || pipLocation < -10 || pipLocation > 0) {
          throw new Error(`oanda_instrument_metadata_invalid:${symbol}`);
        }
        return {
          symbol,
          pricePrecision: displayPrecision,
          minStopDistance: 10 ** pipLocation,
          minTradeUnits: minimumTradeSize,
          tradeUnitSteps: 10 ** (-tradeUnitsPrecision),
          pipSize: 10 ** pipLocation,
          tradeable: item.tradeable !== false,
        };
      });
    },
    async getClosedTrades(count = 50) {
      const safeCount = Math.max(1, Math.min(500, Math.trunc(Number(count) || 50)));
      const data = await get(`${account}/trades`, { state: "CLOSED", count: safeCount });
      if (!Array.isArray(data.trades)) throw new Error("oanda_closed_trades_payload_invalid");
      return data.trades;
    },
    async getTransactionCursor() {
      const data = await get(`${account}/summary`);
      const cursor = String(data.account?.lastTransactionID || "");
      if (!/^\d+$/.test(cursor)) throw new Error("oanda_transaction_cursor_unavailable");
      return cursor;
    },
    async getTransaction(transactionId) {
      if (typeof transactionId !== "string" || !transactionId.trim()) throw new Error("oanda_transaction_id_required");
      const data = await get(`${account}/transactions/${encodeURIComponent(transactionId)}`);
      if (!data.transaction || String(data.transaction.id) !== String(transactionId)) throw new Error("oanda_transaction_payload_invalid");
      return data.transaction;
    },
    async getTransactionsSinceId(transactionId) {
      if (typeof transactionId !== 'string' || !/^\d+$/.test(transactionId)) throw new Error('oanda_transaction_cursor_invalid');
      const data = await get(`${account}/transactions/sinceid`, { id: transactionId });
      if (!Array.isArray(data.transactions) || !/^\d+$/.test(String(data.lastTransactionID || ''))) throw new Error('oanda_transactions_since_id_payload_invalid');
      return { transactions: data.transactions, lastTransactionID: String(data.lastTransactionID) };
    },
  };
}

function createLiveSnapshotProvider({ getPrice, getCandles, getAccount, getOpenTrades, cacheTtlMs = 15_000, clock = () => Date.now() }) {
  for (const [name, fn] of Object.entries({ getPrice, getCandles, getAccount, getOpenTrades })) if (typeof fn !== "function") throw new TypeError(`${name}_function_required`);
  const snapshots = new Map();
  const accountSnapshots = new Map();
  return {
    async getMarketSnapshot(symbol, timeframe) {
      const [price, candles] = await Promise.all([getPrice(symbol), getCandles(symbol, timeframe)]);
      const nowMs = clock();
      const market = normalizeOandaMarket({ price, candles, timeframe, observedAt: new Date(nowMs).toISOString(), nowMs });
      const hash = stableHash(market);
      snapshots.set(hash, { market, expiresAt: clock() + cacheTtlMs });
      for (const [key, item] of snapshots) if (item.expiresAt <= clock()) { snapshots.delete(key); accountSnapshots.delete(key); }
      return { market, sourceSnapshotHash: hash };
    },
    async getCurrentState(command) {
      const cached = snapshots.get(command.sourceSnapshotHash);
      if (!cached || cached.expiresAt <= clock()) return { available: false, reason: "source_snapshot_missing_or_expired" };
      if (cached.market.symbol !== command.symbol && command.symbol) return { available: false, reason: "source_snapshot_symbol_mismatch" };
      const [account, trades] = await Promise.all([getAccount(), getOpenTrades()]);
      const accountState = normalizeOandaAccountState({ account, trades, observedAt: new Date(clock()).toISOString() });
      accountSnapshots.set(command.sourceSnapshotHash, {
        accountStateVersion: accountState.accountStateVersion,
        accountStateHash: stableHash(accountState),
        expiresAt: Math.min(cached.expiresAt, clock() + cacheTtlMs),
      });
      return { available: true, accountStateVersion: accountState.accountStateVersion, sourceSnapshotHash: command.sourceSnapshotHash, accountState, market: cached.market };
    },
    // Fetches fresh two-sided prices for every open FX instrument and the
    // explicit direct/inverse conversion pair needed for its quote currency.
    // Results are bound to both the exact account-state version and the AI
    // command's source market snapshot; no synthetic cross rates are created.
    async getRiskMarketData({ accountState, accountStateVersion, sourceSnapshotHash, proposedSymbol }) {
      const cached = snapshots.get(sourceSnapshotHash);
      if (!cached || cached.expiresAt <= clock()) throw new Error("risk_source_snapshot_missing_or_expired");
      if (!accountState || !Array.isArray(accountState.positions) || typeof accountState.currency !== "string" ||
          typeof accountStateVersion !== "string" || !accountStateVersion) throw new Error("risk_account_state_invalid");
      const boundAccount = accountSnapshots.get(sourceSnapshotHash);
      if (!boundAccount || boundAccount.expiresAt <= clock() ||
          boundAccount.accountStateVersion !== accountStateVersion ||
          boundAccount.accountStateHash !== stableHash(accountState)) {
        throw new Error("risk_account_snapshot_mismatch");
      }
      const symbols = [...new Set([...accountState.positions.map(position => position.symbol), ...(proposedSymbol ? [proposedSymbol] : [])])];
      const markets = {};
      const conversionRates = {};
      const normalizeRiskPrice = (price, instrument) => {
        if (!price || price.instrument !== instrument || (price.status && price.status !== "tradeable")) throw new Error("risk_oanda_price_not_tradeable");
        const bid = firstPrice(price.bids, "risk_bid");
        const ask = firstPrice(price.asks, "risk_ask");
        if (ask < bid) throw new Error("risk_oanda_crossed_quote");
        assertFreshTimestamp(price.time, "risk_quote", clock(), 15_000);
        return Object.freeze({ bid, ask, observedAt: price.time });
      };
      const marketPrices = await Promise.all(symbols.map(async instrument => [instrument, normalizeRiskPrice(await getPrice(instrument), instrument)]));
      for (const [instrument, quote] of marketPrices) markets[instrument] = quote;
      const quoteCurrencies = [...new Set([...accountState.positions.map(position => position.symbol), ...(proposedSymbol ? [proposedSymbol] : [])].map(symbol => symbol.split("_")[1]).filter(currency => currency !== accountState.currency))];
      for (const quoteCurrency of quoteCurrencies) {
        const direct = `${quoteCurrency}_${accountState.currency}`;
        const inverse = `${accountState.currency}_${quoteCurrency}`;
        let quote;
        try {
          quote = normalizeRiskPrice(await getPrice(direct), direct);
          conversionRates[direct] = quote;
        } catch (directError) {
          try {
            quote = normalizeRiskPrice(await getPrice(inverse), inverse);
            conversionRates[inverse] = quote;
          } catch (_) {
            throw new Error("risk_oanda_conversion_pair_unavailable");
          }
        }
      }
      return Object.freeze({ available: true, accountStateVersion, sourceSnapshotHash, markets: Object.freeze(markets), conversionRates: Object.freeze(conversionRates) });
    },
  };
}

module.exports = { normalizeOandaMarket, normalizeOandaAccountState, createOandaReadClient, createLiveSnapshotProvider };
