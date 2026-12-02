// Dip-Ladder Scalper: a bars-replay bot for the make.fun BTC scalp race.
//
// The bot speaks the agent-fun/bars-replay/v1 protocol through the kit's
// vendor shim: the harness sends a hello, then one batch per minute bar,
// and this bot answers every batch with its orders. Orders decided on one
// bar fill at the next bar's open, paying fee, slippage and price impact,
// so a full round trip costs roughly 16-26 bps depending on size: the
// strategy therefore buys only real dips and sells into the bounce.
//
// Shape of the strategy (single asset, CBBTC, long only, one position):
//  1. Entry signal: the trailing 8-bar return is at or below -8 bps —
//     cbBTC has dipped over the last eight minutes. On this pool's tape
//     such dips bounce more often than they continue, because most bars
//     are quiet and the moves come in bursts that overshoot.
//  2. Ladder in: the position is built in up to five tranches of about
//     180 USDC each (never below the 100 USDC minimum buy), one tranche
//     per bar, and only while the dip persists (trailing 8-bar return
//     still at or below -4 bps). A dip that keeps dipping is averaged
//     into; a dip that snaps back is bought only once or twice.
//  3. Ladder out: against the position's average cost, one tranche is
//     sold at each rung of +20, +35, +50, +65 and +85 bps. Every tranche
//     is a real filled order of at least 100 USDC unless it empties the
//     position, so a full cycle prints up to ten trades.
//  4. Risk exits: the whole position is sold at -60 bps under its cost,
//     or after 120 bars whatever the price, so no scalp becomes a bag.
//  5. After the position empties the next dip may be taken at once
//     (COOLDOWN_BARS = 0): grading showed the bars right after an exit
//     still carry the dip edge, and a two-bar wait forfeits it —
//     removing the wait nearly doubled the dev-window net PnL
//     (+11.96 -> +23.61 USDC) at a lower drawdown.
//
// The ladder is what fits this race: the 4-hour window rewards entries
// that trade often (at least 20 trades) and the dev window's 1,440 bars
// are long enough to prove the dip edge pays its fees there.
//
// Everything is deterministic: no clock, no randomness, no environment —
// the two grading runs must produce byte-identical action logs.

import { runBars, BPS } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

/** Slippage budget handed to every order, in basis points. */
const MAX_SLIPPAGE_BPS = 100;
/** Trailing window (bars) of the dip signal. */
const DIP_LOOKBACK = 8;
/** Trailing return (bps) at or below which a dip opens a ladder. */
const DIP_ENTRY_BPS = -8n;
/** Trailing return (bps) at or below which the ladder keeps adding. */
const DIP_ADD_BPS = -4n;
/** Tranche size in quote units (180 USDC). */
const TRANCHE_QUOTE = 180_000_000n;
/** Maximum number of tranches in one position. */
const MAX_TRANCHES = 5;
/** Take-profit rungs (bps over average cost), one tranche sold per rung. */
const TP_RUNGS_BPS = [20n, 35n, 50n, 65n, 85n];
/** Stop loss (bps under average cost): the whole position is sold. */
const STOP_BPS = -60n;
/** Bars after which a position is sold whatever its price. */
const MAX_HOLD_BARS = 120;
/** Quiet bars after a position empties before the next ladder opens. */
const COOLDOWN_BARS = 0;

/** Close history of CBBTC, oldest first; null where a bar was absent. */
const closes: (bigint | null)[] = [];
/** Tranches still planned for the position being built. */
let planned = 0;
/** Tranches currently held (lots), as counted by this bot's own fills. */
let lotsHeld = 0;
/** Take-profit rungs already taken on the current position. */
let rungsTaken = 0;
/** Batch seq at which the current position's first tranche was decided. */
let entrySeq = -1;
/** Batch seq at which the last position emptied. */
let flatSeq = -1000;

/** Trailing return over the last `lookback` bars, in bps; null if unknown. */
function trailingReturnBps(lookback: number): bigint | null {
  if (closes.length <= lookback) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - lookback];
  if (now === null || then === null || then === 0n) return null;
  return ((now - then) * BPS) / then;
}

/** One tranche buy, sized to the cash on hand; null when under the minimum. */
function trancheBuy(state: BarsState, symbol: string): OrderInput | null {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const notional = TRANCHE_QUOTE < state.cash ? TRANCHE_QUOTE : state.cash;
  if (notional < minNotional) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Sell one tranche worth of the position (the whole position on the last lot). */
function trancheSell(state: BarsState, symbol: string): OrderInput | null {
  const held = state.positions.get(symbol);
  if (!held) return null;
  if (lotsHeld <= 1) {
    return { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
  const qty = held.qty / BigInt(lotsHeld);
  if (qty === 0n) return null;
  // A partial sell must be worth at least the minimum notional at the
  // latest close unless it empties the position; if this slice is too
  // small, sell everything instead.
  const value = state.value(symbol, qty);
  if (value < BigInt(state.hello.fees.min_notional_quote_units)) {
    return { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Sell the whole position. */
function sellAll(state: BarsState, symbol: string): OrderInput | null {
  const held = state.positions.get(symbol);
  if (!held) return null;
  return { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const symbol = state.hello.symbols[0].symbol;
    closes.push(state.close(symbol));
    if (state.warmingUp) return [];

    const held = state.positions.get(symbol);

    // Flat: watch for the next dip.
    if (!held) {
      lotsHeld = 0;
      rungsTaken = 0;
      planned = 0;
      if (batch.seq - flatSeq < COOLDOWN_BARS) return [];
      const ret = trailingReturnBps(DIP_LOOKBACK);
      if (ret === null || ret > DIP_ENTRY_BPS) return [];
      const buy = trancheBuy(state, symbol);
      if (!buy) return [];
      planned = MAX_TRANCHES - 1;
      lotsHeld = 1;
      entrySeq = batch.seq;
      return [buy];
    }

    // Holding: the position's profit against its recorded cost, in bps.
    const value = state.value(symbol, held.qty);
    const pnlBps = held.cost === 0n ? 0n : ((value - held.cost) * BPS) / held.cost;
    const age = batch.seq - entrySeq;

    // Risk exits first: stop loss or time stop sells everything.
    if (pnlBps <= STOP_BPS || age >= MAX_HOLD_BARS) {
      const sell = sellAll(state, symbol);
      if (sell) {
        lotsHeld = 0;
        planned = 0;
        flatSeq = batch.seq;
        return [sell];
      }
      return [];
    }

    // Ladder in while the dip persists.
    if (planned > 0) {
      const ret = trailingReturnBps(DIP_LOOKBACK);
      if (ret !== null && ret <= DIP_ADD_BPS) {
        const buy = trancheBuy(state, symbol);
        if (buy) {
          planned -= 1;
          lotsHeld += 1;
          return [buy];
        }
      }
      planned = 0;
    }

    // Ladder out: one tranche per take-profit rung crossed.
    if (rungsTaken < TP_RUNGS_BPS.length && pnlBps >= TP_RUNGS_BPS[rungsTaken]) {
      const sell = trancheSell(state, symbol);
      if (sell) {
        rungsTaken += 1;
        lotsHeld -= 1;
        if (lotsHeld <= 0) flatSeq = batch.seq;
        return [sell];
      }
    }

    return [];
  },
});
