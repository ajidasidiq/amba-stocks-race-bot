// Amba Stocks Race bot: a slow-regime trend bot for agent-fun/bars-replay/v1.
//
// Idea
// ----
// One-minute moves on these tokenized stocks are mostly noise: a full-size
// round trip costs about 42 bps in fees, slippage and impact, while a typical
// 1-minute bar moves 1-9 bps. Trading every wiggle bleeds to death (every fast
// baseline in the kit loses money on the dev window). The moves that pay are
// the multi-hour drifts, so this bot trades rarely and only on a slow signal:
//
// * It starts invested at fixed target weights (NVDAX 35%, TSLAX 35%, QQQX 15%,
//   SPYX 15% -- the two single names carry the most usable movement, the two
//   ETFs the least).
// * Per asset it watches the 360-bar (6-hour) close-to-close return. While the
//   return is above +20 bps the asset is "in"; when it falls below -20 bps the
//   asset is "out". The wide band between the two thresholds is hysteresis:
//   it keeps the bot from flipping on noise.
// * A fast crash exit: if an asset falls 150 bps or more over 15 bars while
//   fully invested, the whole position is sold at once instead of waiting up
//   to 6 hours for the slow 360-bar filter to turn. 150 bps in 15 minutes is
//   far outside normal 1-minute noise (the sharpest 15-minute drop of the
//   calmest asset on the dev window is 54 bps), so it only fires on a real
//   crash. After a crash exit the asset stays out for a 60-bar cooldown, so
//   it is not bought straight back into the falling market; re-entry then
//   goes through the normal slow-regime path.
// * While fully invested, every 10th batch it micro-rebalances each asset back
//   toward its target weight whenever the gap is at least 1 USDC. The orders
//   are tiny, so they cost almost nothing, and they keep the book at target
//   through the drift.
//
// Everything is integer (BigInt) arithmetic on the closes the harness sends,
// in a fixed symbol order, with no clock, no environment reads and no
// randomness, so two runs produce byte-identical action logs.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

// Fixed universe order; every loop below walks it in this order.
const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"] as const;
type Symbol = (typeof SYMBOLS)[number];

// Target weight of each asset, in basis points of equity.
const TARGET_BPS: Record<Symbol, bigint> = {
  NVDAX: 3500n,
  QQQX: 1500n,
  SPYX: 1500n,
  TSLAX: 3500n,
};

// Regime window, in bars, and its in/out thresholds, in basis points of the
// close-to-close return over that window.
const LOOKBACK = 360;
const ENTER_BPS = 20n;
const EXIT_BPS = -20n;

// Micro-rebalance cadence (batches) and the smallest gap worth trading, in
// quote units (1 USDC = 1,000,000).
const REBAL_EVERY = 10;
const REBAL_MIN = 1_000_000n;

// Orders are allowed to fill up to this far from the latest close.
const MAX_SLIP_BPS = 300;

// Crash-exit window (bars) and its trigger, in basis points of the
// close-to-close return over that window; cooldown (bars) after a crash
// exit before the asset may re-enter through the slow regime.
const CRASH_LOOKBACK = 15;
const CRASH_EXIT_BPS = -150n;
const CRASH_COOLDOWN = 60;

// Entry is built in this many tranches, exits in this many.
const ENTRY_TRANCHES = 3n;
const EXIT_TRANCHES = 2;

type Mode = "in" | "exiting" | "out" | "entering" | "crash-out";

class RegimeBot {
  // Closes seen per symbol, oldest first, as bigints.
  private closes: Record<Symbol, bigint[]> = {
    NVDAX: [],
    QQQX: [],
    SPYX: [],
    TSLAX: [],
  };
  // Per-asset mode.
  private mode: Record<Symbol, Mode> = {
    NVDAX: "in",
    QQQX: "in",
    SPYX: "in",
    TSLAX: "in",
  };
  // Tranches still to send for an entry or exit in progress.
  private tranchesLeft: Record<Symbol, number> = {
    NVDAX: 0,
    QQQX: 0,
    SPYX: 0,
    TSLAX: 0,
  };
  // Whether the opening buy has been placed.
  private entered = false;
  // First batch seq at which a crash-exited asset may re-enter.
  private crashCooldownUntil: Record<Symbol, number> = {
    NVDAX: 0,
    QQQX: 0,
    SPYX: 0,
    TSLAX: 0,
  };

  /** +1 when the 360-bar return is above the entry line, -1 when it is below
   *  the exit line, 0 inside the hysteresis band (or too early). */
  private regime(symbol: Symbol): number {
    const closes = this.closes[symbol];
    if (closes.length <= LOOKBACK) return 0;
    const now = closes[closes.length - 1]!;
    const then = closes[closes.length - 1 - LOOKBACK]!;
    // Integer comparisons: now/then - 1 against +/- bps, no floats.
    if (now * 10000n > then * (10000n + ENTER_BPS)) return 1;
    if (now * 10000n < then * (10000n + EXIT_BPS)) return -1;
    return 0;
  }

  /** True when the asset has crashed over the short window: its close is at
   *  least 150 bps below the close 15 bars ago. Integer comparison, like
   *  regime(), so no floats are involved. */
  private crash(symbol: Symbol): boolean {
    const closes = this.closes[symbol];
    if (closes.length <= CRASH_LOOKBACK) return false;
    const now = closes[closes.length - 1]!;
    const then = closes[closes.length - 1 - CRASH_LOOKBACK]!;
    return now * 10000n < then * (10000n + CRASH_EXIT_BPS);
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      if (bar.symbol in this.closes) {
        this.closes[bar.symbol as Symbol].push(BigInt(bar.c));
      }
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    // Cash left to spend on buys in this reply (sells never fund buys).
    let spendLeft = state.cash;

    if (!this.entered) {
      this.entered = true;
      for (const symbol of SYMBOLS) {
        if (!state.symbols.has(symbol) || state.close(symbol) === null) continue;
        let notional = (state.equity * TARGET_BPS[symbol]) / 10000n;
        if (notional > spendLeft) notional = spendLeft;
        if (notional >= REBAL_MIN) {
          orders.push({
            side: "buy",
            symbol,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIP_BPS,
          });
          spendLeft -= notional;
        }
      }
      return orders;
    }

    for (const symbol of SYMBOLS) {
      if (!state.symbols.has(symbol) || state.close(symbol) === null) continue;
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      const signal = this.regime(symbol);
      const mode = this.mode[symbol];

      if (mode === "in") {
        if (this.crash(symbol) && qty > 0n) {
          // Fast crash exit: sell the whole position at once and stay out
          // for the cooldown instead of waiting on the slow filter.
          this.mode[symbol] = "crash-out";
          this.crashCooldownUntil[symbol] = state.seq + CRASH_COOLDOWN;
          orders.push({
            side: "sell",
            symbol,
            qty,
            max_slippage_bps: MAX_SLIP_BPS,
          });
        } else if (signal < 0 && qty > 0n) {
          // Start the exit: first tranche sells half the position.
          this.mode[symbol] = "exiting";
          this.tranchesLeft[symbol] = Number(EXIT_TRANCHES) - 1;
          orders.push({
            side: "sell",
            symbol,
            qty: qty / 2n,
            max_slippage_bps: MAX_SLIP_BPS,
          });
        }
      } else if (mode === "crash-out") {
        // Out after a crash exit: no orders until the cooldown has passed,
        // then fall back to the normal slow-regime re-entry path.
        if (state.seq >= this.crashCooldownUntil[symbol]) {
          this.mode[symbol] = "out";
        }
      } else if (mode === "exiting") {
        if (qty > 0n) {
          // Sell everything left; stay exiting until it is gone.
          orders.push({
            side: "sell",
            symbol,
            qty,
            max_slippage_bps: MAX_SLIP_BPS,
          });
        } else {
          this.mode[symbol] = "out";
        }
      } else if (mode === "out") {
        if (signal > 0) {
          // Start the entry: first of three equal tranches.
          let tranche = ((state.equity * TARGET_BPS[symbol]) / 10000n) / ENTRY_TRANCHES;
          if (tranche > spendLeft) tranche = spendLeft;
          if (tranche >= REBAL_MIN) {
            orders.push({
              side: "buy",
              symbol,
              notional_quote_units: tranche,
              max_slippage_bps: MAX_SLIP_BPS,
            });
            spendLeft -= tranche;
            this.mode[symbol] = "entering";
            this.tranchesLeft[symbol] = Number(ENTRY_TRANCHES) - 1;
          }
        }
      } else if (mode === "entering") {
        if (signal < 0) {
          // Regime turned while building: unwind what little we hold.
          if (qty > 0n) {
            orders.push({
              side: "sell",
              symbol,
              qty,
              max_slippage_bps: MAX_SLIP_BPS,
            });
          }
          this.mode[symbol] = "out";
        } else if (this.tranchesLeft[symbol] > 0) {
          let tranche = ((state.equity * TARGET_BPS[symbol]) / 10000n) / ENTRY_TRANCHES;
          if (tranche > spendLeft) tranche = spendLeft;
          if (tranche >= REBAL_MIN) {
            orders.push({
              side: "buy",
              symbol,
              notional_quote_units: tranche,
              max_slippage_bps: MAX_SLIP_BPS,
            });
            spendLeft -= tranche;
            this.tranchesLeft[symbol] -= 1;
            if (this.tranchesLeft[symbol] === 0) this.mode[symbol] = "in";
          }
        }
      }
    }

    // Micro-rebalance: only for assets fully invested, every 10th batch.
    if (state.seq % REBAL_EVERY === 0) {
      for (const symbol of SYMBOLS) {
        if (this.mode[symbol] !== "in") continue;
        if (!state.symbols.has(symbol) || state.close(symbol) === null) continue;
        const qty = state.positions.get(symbol)?.qty ?? 0n;
        const target = (state.equity * TARGET_BPS[symbol]) / 10000n;
        const current = state.value(symbol, qty);
        const gap = target - current;
        if (gap >= REBAL_MIN) {
          let notional = gap;
          if (notional > spendLeft) notional = spendLeft;
          if (notional >= REBAL_MIN) {
            orders.push({
              side: "buy",
              symbol,
              notional_quote_units: notional,
              max_slippage_bps: MAX_SLIP_BPS,
            });
            spendLeft -= notional;
          }
        } else if (gap <= -REBAL_MIN) {
          const price = state.close(symbol)!;
          let sellQty = (-gap * 10n ** 9n) / price;
          if (sellQty > qty) sellQty = qty;
          if (sellQty > 0n && state.value(symbol, sellQty) >= REBAL_MIN) {
            orders.push({
              side: "sell",
              symbol,
              qty: sellQty,
              max_slippage_bps: MAX_SLIP_BPS,
            });
          }
        }
      }
    }

    return orders;
  }
}

const bot = new RegimeBot();
await runBars({ onBatch: (state, batch) => bot.onBatch(state, batch) });
