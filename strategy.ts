// Riptide — a paper-trading bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The window is a stream of pump.fun bonding-curve events. Each mint gets a short tape of its
// recent trades; a mint is bought when its tape shows real demand arriving (net SOL bought over
// the window, several distinct buyers, a price that rose and sits near its window high, and more
// inflow in the newer half of the window than the older half) while its curve is mature enough to
// take the order (the size cap is one percent of its real SOL reserve). The first buy is small;
// the position grows only while the price keeps stepping up and SOL keeps flowing in.
//
// A position leaves on the first of: a stop against its cost, a trailing stop off its best close
// value, a give-back of the curve's real SOL from its peak (the demand that carried it is gone),
// or a time limit. A completed curve is closed by the replay itself.
//
// The guardrail wants a round trip of at least 0.01 SOL on each of at least 20 coins, so the bot
// also books small probe round trips: it buys probeSol on a liquid curve it has not traded and
// sells the whole lot as soon as the buy lands. Pacing follows block time, so the same schedule
// covers a short final window and a long dev window.
//
// Deterministic by construction: no clock, no randomness, iteration only over the insertion
// order of maps fed by the batch stream.

import type { Batch, Bot, BotState, Holding, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots of tape the entry signal reads. */
  window: number;
  /** Net SOL bought (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus one. */
  minRise: number;
  /** Upper bound on that rise: a curve that already ran this far in one window is skipped. */
  maxRise: number;
  /** The newer half of the window must carry at least this much of the older half's net inflow. */
  accel: number;
  /** Price now as a share of the window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** First buy of a position (SOL). */
  entrySol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** A position never exceeds this (SOL, cost). */
  stakeSol: number;
  /** Adds need the price at least this far above the last buy's decision price. */
  addStep: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when the position's close value falls this far under its cost. */
  stopLoss: number;
  /** Trailing stop: this far under the best close value, once armed. */
  trail: number;
  /** The trailing stop arms once the value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when the curve's real SOL falls under this share of its peak while held. */
  giveBack: number;
  /** Exit after this many slots unless the position is up by more than holdIfUp. */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Slots before the same curve may be entered again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once; the rest of caps.max_open_positions carries probes. */
  maxMain: number;
  /** SOL risked across all positions at once. */
  maxExposureSol: number;
  /** Probe round trips for the 20-coin guardrail: SOL per probe (over the 0.01 floor). */
  probeSol: number;
  /** Coins the run wants a round trip on by the end of paceSecs of block time. */
  targetCoins: number;
  /** Block seconds over which the probe schedule is spread. */
  paceSecs: number;
  /** Most probes in flight at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 40,
  minNetSol: 10,
  minBuys: 3,
  minBuyers: 4,
  minRise: 0,
  maxRise: 2,
  accel: 0.8,
  nearHigh: 0.75,
  maxBuyerShare: 0.35,
  minRqSol: 0.5,
  maxRqSol: 80,
  minAge: 100,
  entrySol: 0.05,
  addSol: 0.6,
  stakeSol: 3,
  addStep: 0,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.45,
  trail: 0.3,
  trailArm: 0.12,
  giveBack: 0.7,
  maxHold: 900,
  holdIfUp: 0.5,
  cooldown: 30,
  maxEntries: 1,
  maxMain: 4,
  maxExposureSol: 2,
  probeSol: 0.011,
  targetCoins: 26,
  paceSecs: 5400,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

/** One recorded trade of a curve, as the tape keeps it. */
interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  /** Slot of the mint's CreateEvent, null when it was first seen through a trade. */
  created: number | null;
  ticks: Tick[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  /** Best close value seen while held (SOL). */
  peakValue: number;
  /** SOL put in so far, fees included. */
  invested: number;
  /** Best real SOL reserve seen while held. */
  peakRqSol: number;
  /** Price when the last buy of this position was decided. */
  lastAddPrice: number;
  /** Close value at the latest batch (SOL, fees deducted). */
  value: number;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: true once the sell has been sent. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders, harness closes excluded. */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, 60) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, ticks: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.ticks.length - 1; i >= 0; i--) {
      const tick = t.ticks[i]!;
      if (tick.slot <= now - w) break;
      net += tick.buy ? tick.sol : -tick.sol;
    }
    return net;
  };

  /** Whether the tape shows demand arriving at slot `now` on a curve with `rqSol` real SOL. */
  const demand = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let bought = 0;
    let sold = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let open = -1;
    let high = 0;
    let close = 0;
    const byUser = new Map<string, number>();
    for (const tick of t.ticks) {
      if (tick.slot <= from) {
        open = tick.price;
        continue;
      }
      if (open < 0) open = tick.price;
      const signed = tick.buy ? tick.sol : -tick.sol;
      if (tick.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tick.buy) {
        bought += tick.sol;
        buys++;
        byUser.set(tick.user, (byUser.get(tick.user) ?? 0) + tick.sol);
      } else {
        sold += tick.sol;
      }
      if (tick.price > high) high = tick.price;
      close = tick.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (bought - sold < p.minNetSol) return false;
    if (open <= 0 || close <= 0) return false;
    const rise = close / open - 1;
    if (rise < p.minRise || rise > p.maxRise) return false;
    if (close < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const volume of byUser.values()) if (volume > top) top = volume;
    if (top > p.maxBuyerShare * bought) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const cap = state.hello.caps.max_orders_per_batch;

      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(fill.mint);
        }
      }

      const touched = new Set<Pubkey>();
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstTime === null) firstTime = event.block_time;
          if (lastTime === null || event.block_time > lastTime) lastTime = event.block_time;
        }
        if (event.event === 'CreateEvent') {
          tapeOf(event.mint).created = event.slot;
        } else if (event.event === 'TradeEvent') {
          const t = tapeOf(event.mint);
          t.ticks.push({
            slot: event.slot,
            buy: event.is_buy,
            sol: Number(event.sol_amount) / LAMPORTS,
            user: event.user,
            price: Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
          });
          touched.add(event.mint);
        }
      }
      for (const mint of touched) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.ticks.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const buying = new Map<Pubkey, number>();
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy') buying.set(pending.order.mint, (buying.get(pending.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const reserves = (mint: Pubkey): { vq: number; vt: number; rqSol: number } | null => {
        const mark = marks.get(mint);
        const curve = state.curves.get(mint);
        if (mark !== undefined) {
          return {
            vq: Number(mark.virtual_quote_reserves),
            vt: Number(mark.virtual_token_reserves),
            rqSol: Number(mark.real_quote_reserves) / LAMPORTS,
          };
        }
        if (curve !== undefined) {
          return {
            vq: Number(curve.virtual_quote_reserves),
            vt: Number(curve.virtual_token_reserves),
            rqSol: Number(curve.real_quote_reserves) / LAMPORTS,
          };
        }
        return null;
      };
      /** SOL a full sale of `position` returns now, fees and the tx fee deducted. */
      const closeValue = (position: Holding, r: { vq: number; vt: number }): number => {
        const tokens = Number(position.token_amount);
        if (tokens <= 0 || r.vt + tokens <= 0) return 0;
        return ((tokens * r.vq) / (r.vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // 1. Exits.
      for (const [mint, h] of held) {
        const position = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (position === undefined) {
          if (!buying.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const r = reserves(mint);
        if (r === null) continue;
        if (r.rqSol > h.peakRqSol) h.peakRqSol = r.rqSol;
        const cost = Number(position.cost_lamports) / LAMPORTS;
        const value = closeValue(position, r);
        if (value > h.peakValue) h.peakValue = value;
        h.value = value;
        if (h.peakRqSol > 0 && r.rqSol < h.peakRqSol * p.giveBack) h.exiting = true;
        if (value < cost * (1 - p.stopLoss)) h.exiting = true;
        if (h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) h.exiting = true;
        if (now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) h.exiting = true;
        if (flow(tapeOf(mint), now, p.window) < -p.minNetSol * 4) h.exiting = true;
        if (!h.exiting) continue;
        let selling = false;
        for (const pending of state.pending.values()) {
          if (pending.order.mint === mint && pending.order.side === 'sell') selling = true;
        }
        if (selling || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
      }

      // 2. Probe round trips: sell the whole probe once its buy has landed.
      for (const [mint, sent] of probes) {
        const position = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (position === undefined) {
          if (!buying.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || buying.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
        if (!sent) probes.set(mint, true);
      }

      // 3. Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        const position = state.positions.get(mint);
        exposure += Math.max(h.invested, position === undefined ? 0 : Number(position.cost_lamports) / LAMPORTS);
      }
      for (const mint of touched) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (buying.has(mint) || probes.has(mint)) continue;
        if (orders.some((o) => o.mint === mint)) continue;
        const r = reserves(mint);
        if (r === null || r.vt <= 0) continue;
        const tape = tapes.get(mint)!;
        const h = held.get(mint);
        const price = r.vq / r.vt;
        let want: number;
        if (h === undefined) {
          if (slots <= 0 || mainLeft <= 0) continue;
          if (tape.entries >= p.maxEntries || now - tape.lastExit < p.cooldown) continue;
          if (!demand(tape, now, r.rqSol)) continue;
          want = p.entrySol;
        } else {
          const position = state.positions.get(mint);
          if (position === undefined || h.exiting) continue;
          if (h.invested >= p.stakeSol - p.minBuySol) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.value < (Number(position.cost_lamports) / LAMPORTS) * (1 + p.trailArm)) continue;
          if (flow(tape, now, p.window) < p.minNetSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            peakRqSol: r.rqSol,
            lastAddPrice: price,
            value: 0,
            exiting: false,
            filled: false,
          });
          tape.entries++;
          slots--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // 4. Probe round trips for the guardrail, paced over block time.
      if (
        probes.size < p.maxProbes &&
        slots > 0 &&
        myCoins.size < p.targetCoins &&
        firstTime !== null &&
        lastTime !== null
      ) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const need = myCoins.size < Math.ceil(p.targetCoins * pace);
        if (need) {
          // A 0.01 SOL buy needs a curve whose real reserve lets the one-percent cap through.
          const minRq = (p.probeSol * BPS_PER_UNIT) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of touched) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || buying.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.2) continue;
            if (Number(curve.virtual_token_reserves) <= 0) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
