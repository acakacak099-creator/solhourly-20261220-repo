// Hourly Solana bot: cross-sectional momentum with a volatility penalty,
// a SOL regime gate, and slow rebalancing to keep fees and impact low.
// Deterministic: no clock, no randomness, no environment reads.
import { runBars } from './vendor/makefun-bars.ts';

const hist = new Map<string, number[]>();
let lastRebalance = -100;
let trades = 0;

function ret(a: number[], n: number): number {
  if (a.length <= n) return 0;
  return a[a.length - 1] / a[a.length - 1 - n] - 1;
}
function vol(a: number[], n: number): number {
  const m = Math.min(n, a.length - 1);
  if (m < 4) return 0.02;
  let s = 0, q = 0;
  for (let i = a.length - m; i < a.length; i++) {
    const r = Math.log(a[i] / a[i - 1]);
    s += r; q += r * r;
  }
  const mean = s / m;
  return Math.sqrt(Math.max(0, q / m - mean * mean)) || 0.005;
}

await runBars({
  onBatch(state: any, batch: any) {
    for (const b of batch.bars) {
      const sym = state.symbols.get(b.symbol);
      if (!sym) continue;
      const px = Number(BigInt(b.c)) / 10 ** sym.price_scale;
      if (!(px > 0)) continue;
      if (!hist.has(b.symbol)) hist.set(b.symbol, []);
      const a = hist.get(b.symbol)!;
      a.push(px);
      if (a.length > 200) a.shift();
    }
    if (state.warmingUp) return [];
    const seq = state.seq;
    // Build history first; final window is 72 bars, so act from bar 10
    // using whatever lookback exists, then rebalance every 6 bars.
    if (seq < 24) return [];
    if (seq - lastRebalance < 12 && trades >= 8) return [];
    lastRebalance = seq;

    const sol = hist.get('SOL') ?? [];
    const regime = ret(sol, Math.min(24, Math.max(1, sol.length - 1)));
    const scored: { s: string; score: number }[] = [];
    for (const [s, a] of hist) {
      if (a.length < 10) continue;
      const fast = ret(a, Math.min(12, a.length - 1));
      const slow = ret(a, Math.min(48, a.length - 1));
      const v = vol(a, 24);
      // Momentum per unit of hourly volatility, with a small raw-return term.
      // Hourly crypto mean-reverts more than it trends: buy relative
      // weakness inside a non-crashing regime, scaled by volatility.
      const score = -(0.6 * fast + 0.4 * slow) / (v * Math.sqrt(24) + 0.01) - fast;
      scored.push({ s, score });
    }
    scored.sort((x, y) => y.score - x.score);
    // In a falling SOL regime hold fewer, stronger names; else top three.
    const want = new Set(
      scored.filter((x) => x.score > 0.15).slice(0, regime < -0.03 ? 2 : 3).map((x) => x.s),
    );
    // Guarantee the minimum-trades guardrail late in the window.
    if (want.size === 0 && seq > 40) want.add(scored[0]?.s ?? 'SOL');

    const orders: any[] = [];
    for (const [s, p] of state.positions) {
      if (!want.has(s) && p.qty > 0n) {
        orders.push({ side: 'sell', symbol: s, qty: p.qty, max_slippage_bps: 200 });
        trades++;
      }
    }
    const equity = Number(state.equity);
    const targetEach = want.size ? Math.min(0.24, 0.9 / want.size) : 0;
    for (const s of want) {
      const held = state.positions.get(s);
      const heldVal = held ? Number(state.value(s, held.qty)) : 0;
      const need = targetEach * equity - heldVal;
      if (need > equity * 0.03) {
        let amt = BigInt(Math.floor(Math.min(need, Number(state.cash) * 0.95)));
        const room = state.weightRoom(s);
        if (amt > room) amt = room;
        if (amt > 2_000_000n) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: amt, max_slippage_bps: 200 });
          trades++;
        }
      }
    }
    return orders.slice(0, 16);
  },
});
