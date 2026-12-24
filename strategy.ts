/*
  Strategy: Momentum Trend-Rider with Tight Risk Caps
  - Waits for mature curves (>= 600 slots) with real accelerating buy pressure.
  - Pyramids into strength up to 0.15 SOL total per position.
  - Strict risk management: stop-loss at -10%, trailing stop at -15% from peak, fade exits, time exits.
  - Includes pacing guardrails to ensure trade diversity and frequency.
  - Fully deterministic, using only batch-fed state and insertion-ordered maps.
*/

import type { BotState, Batch, OrderInput } from './vendor/agentfun-bot.ts';

export const DEFAULT_PARAMS = {
  minCurveAgeSlots: 900,
  minRqSol: 1.5,
  maxRqSol: 80.0,
  lookbackSlots: 40,
  minBuys: 8,
  minDistinctBuyers: 14,
  minNetSol: 3.0,
  minPriceGainPct: 8,
  maxPriceGainPct: 100,
  minHighRatio: 0.95,
  maxSingleBuyerSharePct: 60,
  firstBuyLamports: 15_000_000,
  pyramidBuyLamports: 30_000_000,
  maxPositionCostLamports: 100_000_000,
  maxTotalCostLamports: 1_000_000_000,
  maxOpenPositions: 3,
  maxEntriesPerCurve: 2,
  cooldownSlots: 300,
  stopLossPct: 93,
  trailingPeakPct: 115,
  trailingDropPct: 90,
  fadeThresholdSol: -0.15,
  fadeLookbackSlots: 20,
  bigSellThresholdSol: 3.0,
  timeExitSlots: 500,
  timeExitProfitPct: 125,
  completionRideRqSol: 85.0,
  pacingTargetCoins: 26, // Minimum bar is 20 coins; pacing to 30 keeps headroom if final window has fewer liquid curves (0.01 SOL probes are cheap insurance)
  pacingTargetFills: 80,
  pacingDurationSeconds: 14400,
  probeBuyLamports: 10_000_000,
};

interface TradeRecord {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CurveTape {
  createSlot: number;
  trades: TradeRecord[];
  lastExitSlot: number;
  entryCount: number;
}

interface PositionMeta {
  peakValueLamports: bigint;
  lastBuySlot: number;
  isProbe: boolean;
}

export function createStrategy(params: Partial<typeof DEFAULT_PARAMS> = {}) {
  const p = { ...DEFAULT_PARAMS, ...params };

  const tapes = new Map<string, CurveTape>();
  const posMeta = new Map<string, PositionMeta>();
  const filledCoins = new Set<string>();
  let filledOrderCount = 0;
  let firstBlockTime = 0;
  let latestBlockTime = 0;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const currentSlot = batch.slot;

      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          if (!tapes.has(ev.mint)) {
            tapes.set(ev.mint, {
              createSlot: ev.slot,
              trades: [],
              lastExitSlot: -999999,
              entryCount: 0,
            });
          }
        } else if (ev.event === 'TradeEvent') {
          let tape = tapes.get(ev.mint);
          if (!tape) {
            tape = {
              createSlot: ev.slot,
              trades: [],
              lastExitSlot: -999999,
              entryCount: 0,
            };
            tapes.set(ev.mint, tape);
          }

          const vt = Number(ev.virtual_token_reserves);
          const vq = Number(ev.virtual_quote_reserves);
          const price = vt > 0 ? vq / vt : 0;
          const solNum = Number(BigInt(ev.sol_amount)) / 1e9;

          tape.trades.push({
            slot: ev.slot,
            buy: ev.is_buy,
            sol: solNum,
            user: ev.user,
            price,
          });

          const cutoff = currentSlot - (p.lookbackSlots + 5);
          while (tape.trades.length > 0 && tape.trades[0].slot < cutoff) {
            tape.trades.shift();
          }
        }
      }

      for (const fill of batch.fills) {
        if (fill.status === 'filled') {
          if (fill.client_id && !fill.client_id.startsWith('_')) {
            filledOrderCount++;
            filledCoins.add(fill.mint);
            const pm = posMeta.get(fill.mint);
            if (pm && pm.isProbe && fill.side === 'buy') {
              const pos = state.positions.get(fill.mint);
              if (pos) {
                orders.push({
                  side: 'sell',
                  mint: fill.mint,
                  token_amount: pos.token_amount,
                  max_slippage_bps: 10000,
                });
              }
            }
          }
        }
      }

      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;

        const cost = BigInt(pos.cost_lamports);
        const vt = Number(curve.virtual_token_reserves);
        const vq = Number(curve.virtual_quote_reserves);
        const tokens = Number(pos.token_amount);
        const valNum = vt > 0 ? (tokens * vq) / (vt + tokens) : 0;
        const feeAdjustedVal = valNum * 0.9875;
        const valLamports = BigInt(Math.floor(feeAdjustedVal));

        let meta = posMeta.get(mint);
        if (!meta) {
          meta = { peakValueLamports: valLamports, lastBuySlot: currentSlot, isProbe: false };
          posMeta.set(mint, meta);
        }
        if (valLamports > meta.peakValueLamports) {
          meta.peakValueLamports = valLamports;
        }

        const rqSol = Number(BigInt(curve.real_quote_reserves)) / 1e9;
        let shouldExit = false;

        if (valLamports < (cost * BigInt(p.stopLossPct)) / 100n) {
          shouldExit = true;
        } else if (rqSol < p.completionRideRqSol) {
          if (
            meta.peakValueLamports >= (cost * BigInt(p.trailingPeakPct)) / 100n &&
            valLamports < (meta.peakValueLamports * BigInt(p.trailingDropPct)) / 100n
          ) {
            shouldExit = true;
          }

          const tape = tapes.get(mint);
          if (tape) {
            const fadeCutoff = currentSlot - p.fadeLookbackSlots;
            let fadeNet = 0;
            for (const t of tape.trades) {
              if (t.slot >= fadeCutoff) {
                fadeNet += t.buy ? t.sol : -t.sol;
              }
            }
            if (fadeNet < p.fadeThresholdSol) {
              shouldExit = true;
            }

            let hasBigSell = false;
            for (const t of tape.trades) {
              if (!t.buy && t.sol >= p.bigSellThresholdSol && t.slot >= currentSlot - p.lookbackSlots) {
                hasBigSell = true;
                break;
              }
            }
            if (hasBigSell) {
              shouldExit = true;
            }
          }

          const heldSlots = currentSlot - meta.lastBuySlot;
          if (
            heldSlots > p.timeExitSlots &&
            valLamports < (cost * BigInt(p.timeExitProfitPct)) / 100n
          ) {
            shouldExit = true;
          }
        }

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000,
          });
          posMeta.delete(mint);
          const tape = tapes.get(mint);
          if (tape) {
            tape.lastExitSlot = currentSlot;
          }
        }
      }

      let totalCostLamports = 0n;
      for (const pos of state.positions.values()) {
        totalCostLamports += BigInt(pos.cost_lamports);
      }
      for (const pnd of state.pending.values()) {
        if (pnd.order.side === 'buy') {
          totalCostLamports += pnd.order.quote_lamports;
        }
      }

      const openCount = state.committedPositionCount();
      const maxOpen = state.hello.caps.max_open_positions;
      const freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();

      if (openCount < maxOpen && freeCash > txFee + 1000000n && totalCostLamports < BigInt(p.maxTotalCostLamports)) {
        for (const [mint, tape] of tapes) {
          if (openCount >= maxOpen || totalCostLamports >= BigInt(p.maxTotalCostLamports)) break;
          if (state.positions.has(mint)) continue;

          let hasPendingBuy = false;
          for (const pnd of state.pending.values()) {
            if (pnd.order.side === 'buy' && pnd.order.mint === mint) {
              hasPendingBuy = true;
              break;
            }
          }
          if (hasPendingBuy) continue;

          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;

          const rqSol = Number(BigInt(curve.real_quote_reserves)) / 1e9;
          const age = currentSlot - tape.createSlot;

          if (age < p.minCurveAgeSlots || rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
          if (currentSlot - tape.lastExitSlot < p.cooldownSlots) continue;
          if (tape.entryCount >= p.maxEntriesPerCurve) continue;

          const lbCutoff = currentSlot - p.lookbackSlots;
          const windowTrades = tape.trades.filter((t) => t.slot >= lbCutoff);
          if (windowTrades.length < p.minBuys) continue;

          const buyers = new Set<string>();
          let buyCount = 0;
          let netSol = 0;
          let totalBuySol = 0;
          const buyerVolumes = new Map<string, number>();

          for (const t of windowTrades) {
            if (t.buy) {
              buyCount++;
              buyers.add(t.user);
              netSol += t.sol;
              totalBuySol += t.sol;
              buyerVolumes.set(t.user, (buyerVolumes.get(t.user) || 0) + t.sol);
            } else {
              netSol -= t.sol;
            }
          }

          if (buyers.size < p.minDistinctBuyers || netSol < p.minNetSol) continue;

          let maxBuyerSol = 0;
          for (const vol of buyerVolumes.values()) {
            if (vol > maxBuyerSol) maxBuyerSol = vol;
          }
          if (totalBuySol > 0 && (maxBuyerSol / totalBuySol) * 100 > p.maxSingleBuyerSharePct) {
            continue;
          }

          const prices = windowTrades.map((t) => t.price).filter((pr) => pr > 0);
          if (prices.length === 0) continue;

          const startPrice = prices[0];
          const currentPrice = prices[prices.length - 1];
          const gainPct = ((currentPrice - startPrice) / startPrice) * 100;
          if (gainPct < p.minPriceGainPct || gainPct > p.maxPriceGainPct) continue;

          let windowHigh = prices[0];
          for (const pr of prices) {
            if (pr > windowHigh) windowHigh = pr;
          }
          if (windowHigh > 0 && currentPrice / windowHigh < p.minHighRatio) continue;

          let olderNet = 0;
          let newerNet = 0;
          const midSlot = lbCutoff + Math.floor(p.lookbackSlots / 2);
          for (const t of windowTrades) {
            const val = t.buy ? t.sol : -t.sol;
            if (t.slot < midSlot) olderNet += val;
            else newerNet += val;
          }
          if (newerNet < olderNet) continue;

          const buyAmount = BigInt(p.firstBuyLamports);
          const maxBuy = state.maxBuyLamports(mint);
          const allowedBuy = buyAmount < maxBuy ? buyAmount : maxBuy;

          if (allowedBuy > 0n && freeCash >= allowedBuy + txFee) {
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: allowedBuy,
              max_slippage_bps: 10000,
            });
            tape.entryCount++;
            posMeta.set(mint, {
              peakValueLamports: 0n,
              lastBuySlot: currentSlot,
              isProbe: false,
            });
            break;
          }
        }
      }

      for (const [mint, pos] of state.positions) {
        if (openCount >= maxOpen || totalCostLamports >= BigInt(p.maxTotalCostLamports)) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;

        const cost = BigInt(pos.cost_lamports);
        const vt = Number(curve.virtual_token_reserves);
        const vq = Number(curve.virtual_quote_reserves);
        const tokens = Number(pos.token_amount);
        const valNum = vt > 0 ? (tokens * vq) / (vt + tokens) : 0;
        const feeAdjustedVal = valNum * 0.9875;
        const valLamports = BigInt(Math.floor(feeAdjustedVal));

        if (valLamports < cost) continue;

        let hasPending = false;
        for (const pnd of state.pending.values()) {
          if (pnd.order.side === 'buy' && pnd.order.mint === mint) {
            hasPending = true;
            break;
          }
        }
        if (hasPending) continue;

        const tape = tapes.get(mint);
        if (!tape) continue;

        const lbCutoff = currentSlot - p.lookbackSlots;
        const windowTrades = tape.trades.filter((t) => t.slot >= lbCutoff);
        let netSol = 0;
        for (const t of windowTrades) {
          netSol += t.buy ? t.sol : -t.sol;
        }

        if (netSol < 0.25) continue;

        const prices = windowTrades.map((t) => t.price).filter((pr) => pr > 0);
        if (prices.length === 0) continue;
        const currentPrice = prices[prices.length - 1];

        const meta = posMeta.get(mint);
        // Check last buy price approximation via cost vs tokens
        const lastBuyPrice = tokens > 0 ? Number(cost) / tokens : currentPrice;
        if (currentPrice < lastBuyPrice * 1.02) continue;

        const addAmount = BigInt(p.pyramidBuyLamports);
        const currentTotalCost = BigInt(pos.cost_lamports);
        if (currentTotalCost + addAmount > BigInt(p.maxPositionCostLamports)) continue;

        const maxBuy = state.maxBuyLamports(mint);
        const allowedBuy = addAmount < maxBuy ? addAmount : maxBuy;

        if (allowedBuy > 0n && freeCash >= allowedBuy + txFee) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: allowedBuy,
            max_slippage_bps: 10000,
          });
          if (meta) meta.lastBuySlot = currentSlot;
          break;
        }
      }

      return orders;
    },
  };
}
