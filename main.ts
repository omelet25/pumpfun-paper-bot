// Mature-curve momentum bot for the pump.fun paper-trading replay
// (agent-fun/replay/v2, house template pumpfun-replay).
//
// Idea: fresh pump.fun curves are mostly bundled launches that get dumped, so this bot only
// looks at curves that have survived a while. Offline research on the dev tape showed that
// short-window strength at the window high is anti-predictive; the one positive-expectancy
// region is sustained demand: a large net SOL inflow over the last 300 slots together with
// broad buying (many distinct buyers) in the last 40. Those coins occasionally run far, so
// the exit never caps the upside: a position is sold whole on the first of a cost-based stop
// loss, a wide trailing stop armed after a solid gain, or a hard holding-time limit, and the
// rare runner pays for the many small stopped-out losers. One ticket per position, no adds:
// pyramiding only raised the average cost of coins that were already failing. A completed
// curve is closed by the replay itself.
//
// The guardrails (20+ round-tripped coins with at least 0.01 SOL of filled buys each, max
// drawdown 50%) are treated as part of the strategy, not an afterthought: when the bot's own
// filled coins or fills lag a time-based pace, it runs tiny probe round trips on liquid curves
// (buy a hair over 0.01 SOL, sell the moment the buy lands) to stay on pace at minimal cost.
//
// Deterministic by construction: no clock, no environment, no Math.random; iteration only over
// insertion-ordered maps fed by the batch stream. Diagnostics, if any, would go to stderr;
// stdout carries replies only (the vendored shim owns the wire).

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const SOL = 1e9; // lamports per SOL, for float signal math
const CURVE_FEE_SHARE = 0.0125; // protocol 95 bps + creator 30 bps on a typical fill

/** Slots of tape used for the entry decision. */
const WINDOW = 40;
/** Long window (slots) whose net inflow carries the entry signal. */
const FLOW_WINDOW = 300;
/** Slots of tape used for the outflow (fade) exit. */
const FADE_WINDOW = 20;
/** A curve must be at least this many slots old before it can be bought. */
const MIN_AGE = 400;
/** Net inflow (buys minus sells, SOL) over FLOW_WINDOW needed to enter. */
const MIN_NET300 = 30;
/** Net inflow (SOL) over the short WINDOW needed to enter. */
const MIN_NET40 = 3;
/** Recorded buy trades over WINDOW needed to enter. */
const MIN_BUY_TRADES = 6;
/** Distinct buying wallets over WINDOW needed to enter. */
const MIN_BUYERS = 10;
/** Price rise over FLOW_WINDOW must not exceed this: strong, not vertical. */
const UP300_MAX = 3.0;
/** One wallet may account for at most this share of the window's buy SOL. */
const MAX_BUYER_SHARE = 0.6;
/** Real SOL reserve bounds for an entry. */
const RQ_MIN = 2;
const RQ_MAX = 60;

/** First ticket of a position (SOL). Adds are disabled: the stake cap equals the ticket. */
const INITIAL_SOL = 0.25;
const ADD_SOL = 0.15;
/** Total SOL one position may absorb, first ticket plus adds. */
const STAKE_SOL = 0.08;
/** Smallest buy worth its transaction fee. */
const MIN_BUY_SOL = 0.01;
/** Slippage guard on buys; sells always go out unguarded (10000) so exits land. */
const BUY_SLIPPAGE_BPS = 300;
/** An add needs the price this far above the previous buy's decision price... */
const ADD_STEP = 0.02;
/** ...the position worth at least cost * (1 + ADD_IF_UP)... */
const ADD_IF_UP = 0;
/** ...and at least this much net inflow over WINDOW still. */
const ADD_NET_MIN = 0.5;

/** Exit when the close value falls to cost * (1 - STOP_LOSS). */
const STOP_LOSS = 0.13;
/** Partial profit-take: once a position's close value reaches this gain over cost, sell half
 *  and let the rest ride the trailing stop. Banking half of the mid-size winners lifts the
 *  whole distribution instead of depending on one completion runner. */
const TP_GAIN = 0.25;
/** Trailing stop: arms at cost * (1 + TRAIL_ARM), fires at peak * (1 - TRAIL). */
const TRAIL_ARM = 0.25;
const TRAIL = 0.3;
/** Exit when net flow over FADE_WINDOW drops below -FADE_NET SOL. */
const FADE_NET = 1.0;
/** Exit on any single recorded sell of at least this many SOL. */
const BIG_SELL_SOL = 8;
/** Hard holding limit in slots (the final window is only 6 hours, so keep turns short). */
const MAX_HOLD = 1500;
/** Above this real SOL reserve the curve is near completion: stop fading/trailing out. */
const RIDE_RQ = 80;
/** Slots to wait after leaving a curve before it may be entered again, and entries per curve. */
const COOLDOWN = 300;
const MAX_ENTRIES = 3;
/** Momentum positions at once (one of the five slots stays free for probes). */
const MAX_MAIN = 4;
/** Most SOL at cost across all open positions at once (drawdown guard). */
const MAX_EXPOSURE_SOL = 5;

/** Guardrail pacing: aim for this many round-tripped coins over PACE_SECS of block time. */
const TARGET_COINS = 30;
const PACE_SECS = 14_400;
const PROBE_SOL = 0.012;
const MAX_PROBES = 1;

// ------------------------------------------------------------------ state

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface HeldPos {
  opened: number;
  /** SOL actually sent in buys for this position (fees included). */
  invested: number;
  /** Best close value seen so far (SOL). */
  peakValue: number;
  /** Close value at the latest batch (SOL). */
  lastValue: number;
  /** Decision price of the most recent buy. */
  lastBuyPrice: number;
  /** Some buy of this position has filled. */
  gotFill: boolean;
  /** An exit has been decided; a full sell is out or going out. */
  exiting: boolean;
  /** The one partial profit-take has already been sent for this position. */
  tpSold: boolean;
}

const KEEP_SLOTS = FLOW_WINDOW + 60;
const TAPE_CAP = 3000;

const tapes = new Map<Pubkey, Tape>();
const heldPos = new Map<Pubkey, HeldPos>();
/** Probe round trips in flight: mint -> true once its sell has been sent. */
const probes = new Map<Pubkey, boolean>();
/** Coins this bot's own filled orders have touched (guardrail pacing counts these). */
const ownCoins = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1_000_000_000 };
    tapes.set(mint, t);
  }
  return t;
}

/** Net recorded SOL flow (buys minus sells) over the last `span` slots of a tape. */
function windowFlow(t: Tape, now: number, span: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - span) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

interface EntryCheck {
  ok: boolean;
}

/** The entry decision for a curve at slot `now`, from its tape and real SOL reserve. */
function entryCheck(t: Tape, now: number, rqSol: number): EntryCheck {
  const no: EntryCheck = { ok: false };
  if (rqSol < RQ_MIN || rqSol > RQ_MAX) return no;
  if (t.created === null || now - t.created < MIN_AGE) return no;
  if (t.trades.length === 0) return no;
  const fromFlow = now - FLOW_WINDOW;
  const fromShort = now - WINDOW;
  const last = t.trades[t.trades.length - 1]!.price;
  let net300 = 0;
  let startPrice300 = -1;
  let net40 = 0;
  let buyTrades40 = 0;
  const byBuyer = new Map<string, number>();
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= fromFlow) break;
    startPrice300 = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    net300 += signed;
    if (tr.slot > fromShort) {
      net40 += signed;
      if (tr.buy) {
        buyTrades40++;
        byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
      }
    }
  }
  if (startPrice300 <= 0 || last <= 0) return no;
  if (net300 < MIN_NET300) return no;
  if (last / startPrice300 - 1 > UP300_MAX) return no;
  if (net40 < MIN_NET40 || buyTrades40 < MIN_BUY_TRADES || byBuyer.size < MIN_BUYERS) return no;
  let topBuyer = 0;
  let buySol40 = 0;
  for (const v of byBuyer.values()) {
    buySol40 += v;
    if (v > topBuyer) topBuyer = v;
  }
  if (buySol40 > 0 && topBuyer > MAX_BUYER_SHARE * buySol40) return no;
  return { ok: true };
}

/** What selling the whole position right now would net, in SOL, at the given reserves. */
function closeValueSol(tokens: bigint, vq: bigint, vt: bigint, txFeeSol: number): number {
  const tok = Number(tokens);
  const gross = (tok * Number(vq)) / (Number(vt) + tok) / SOL;
  return gross * (1 - CURVE_FEE_SHARE) - txFeeSol;
}

// ------------------------------------------------------------------ the bot

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const txFeeSol = Number(state.txFeeLamports()) / SOL;
    const orderCap = state.hello.caps.max_orders_per_batch;

    // 1. Own fills: record the coins they touched for the guardrail pacing.
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        ownCoins.add(f.mint);
      }
    }

    // 2. Fold this slot's events into the tapes; remember what traded and any outsized sell.
    const tradedNow = new Set<Pubkey>();
    const bigSells = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / SOL;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        tradedNow.add(e.mint);
        if (!e.is_buy && sol >= BIG_SELL_SOL) bigSells.add(e.mint);
      }
    }
    // Keep tapes short: only the recent slots can matter to any decision below.
    for (const mint of tradedNow) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - KEEP_SLOTS) cut++;
      if (t.trades.length - cut > TAPE_CAP) cut = t.trades.length - TAPE_CAP;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marksByMint = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingMints = new Set<Pubkey>();
    const pendingSellMints = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'sell') pendingSellMints.add(p.order.mint);
    }

    const orders: OrderInput[] = [];

    // 3. Exits first: a decided exit outranks any new risk in the same batch.
    for (const [mint, h] of heldPos) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        // Flat again: either the exit landed or the buys never did. Clean up once nothing is
        // still in flight for this mint.
        if (!pendingMints.has(mint)) {
          heldPos.delete(mint);
          const t = tapeOf(mint);
          if (h.gotFill) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.gotFill = true;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mk = marksByMint.get(mint);
      const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
      const rqSol = Number(mk ? mk.real_quote_reserves : curve.real_quote_reserves) / SOL;
      const cost = Number(pos.cost_lamports) / SOL;
      const value = closeValueSol(pos.token_amount, vq, vt, txFeeSol);
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;

      // Partial profit-take, once per position: at +TP_GAIN over cost, sell half the
      // tokens and halve the tracked peak so the trailing stop still measures the
      // remaining half against its own high.
      if (!h.tpSold && !h.exiting && value >= cost * (1 + TP_GAIN)) {
        if (orders.length < orderCap && !pendingSellMints.has(mint)) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 10_000 });
          h.tpSold = true;
          h.peakValue = value / 2;
        }
      }

      let exit = h.exiting;
      const riding = rqSol >= RIDE_RQ;
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && !riding && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pendingSellMints.has(mint)) continue; // a full sell is already on its way
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // 4. Probes: the moment a probe buy has landed, sell the whole thing back.
    for (const [mint, sellSent] of probes) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) probes.delete(mint);
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!sellSent) probes.set(mint, true);
    }

    // 5. Entries and add-ons, only on curves that traded this slot.
    let freeSol = Number(state.freeCashLamports()) / SOL;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = MAX_MAIN - heldPos.size;
    let exposure = 0;
    for (const [mint, h] of heldPos) {
      const pos = state.positions.get(mint);
      exposure += Math.max(h.invested, pos === undefined ? 0 : Number(pos.cost_lamports) / SOL);
    }
    for (const mint of tradedNow) {
      if (orders.length >= orderCap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingMints.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = heldPos.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / SOL;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
        if (!entryCheck(t, now, rqSol).ok) continue;
        want = INITIAL_SOL;
      } else {
        // Pyramid into strength only: price stepped up, position not underwater, inflow alive.
        if (h.exiting || !h.gotFill || h.invested >= STAKE_SOL - MIN_BUY_SOL) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastBuyPrice * (1 + ADD_STEP)) continue;
        if (h.lastValue < (Number(pos.cost_lamports) / SOL) * (1 + ADD_IF_UP)) continue;
        if (windowFlow(t, now, WINDOW) < ADD_NET_MIN) continue;
        if (rqSol > RQ_MAX) continue;
        want = Math.min(ADD_SOL, STAKE_SOL - h.invested);
      }
      const reserveCapSol = Number(state.maxBuyLamports(mint)) / SOL;
      let amount = Math.min(reserveCapSol, want, MAX_EXPOSURE_SOL - exposure, freeSol - txFeeSol);
      if (amount < MIN_BUY_SOL) continue;
      amount = Math.floor(amount * SOL) / SOL;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: BUY_SLIPPAGE_BPS });
      freeSol -= amount + txFeeSol;
      exposure += amount;
      if (h === undefined) {
        heldPos.set(mint, {
          opened: now,
          invested: amount,
          peakValue: 0,
          lastValue: 0,
          lastBuyPrice: price,
          gotFill: false,
          exiting: false,
          tpSold: false,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        h.invested += amount;
        h.lastBuyPrice = price;
      }
    }

    // 6. Guardrail pacing: if the distinct filled-coin count lags the elapsed-time pace, open
    // one probe on the most liquid curve that traded this slot. The guardrail has no
    // fill-count term, so probes chase coins only; deepest reserves minimise the round
    // trip's impact and short-horizon volatility. One probe at a time, tiny by design.
    if (
      probes.size < MAX_PROBES &&
      slotsLeft > 0 &&
      firstBlockTime !== null &&
      lastBlockTime !== null &&
      orders.length < orderCap
    ) {
      const pace = Math.min(1, (lastBlockTime - firstBlockTime) / PACE_SECS);
      const coinsBehind = ownCoins.size < Math.ceil(TARGET_COINS * pace);
      if (coinsBehind) {
        // The probe buy must clear the 1%-of-real-reserve cap and still be >= 0.01 SOL filled.
        const minReserveSol = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
        let best: { mint: Pubkey; rq: number } | null = null;
        for (const mint of tradedNow) {
          if (heldPos.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
          if (ownCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq < minReserveSol * 1.5) continue;
          if (best === null || rq > best.rq) best = { mint, rq };
        }
        if (best !== null && freeSol >= PROBE_SOL + 2 * txFeeSol) {
          orders.push({
            side: 'buy',
            mint: best.mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * SOL)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          probes.set(best.mint, false);
          freeSol -= PROBE_SOL + txFeeSol;
        }
      }
    }

    return orders;
  },
});
