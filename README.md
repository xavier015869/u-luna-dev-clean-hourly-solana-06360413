# Clean Hourly Solana — Defensive Trend Rotator

![competition](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)
![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/xavier015869/u-luna-dev-clean-hourly-solana-06360413/rank.svg)
![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/xavier015869/u-luna-dev-clean-hourly-solana-06360413/reward.svg)

Entry for the [Clean Hourly Solana Paper Bot Benchmark](https://make.fun/competitions/u-luna-dev-clean-hourly-solana-06360413)
on [make.fun](https://make.fun/r/9d3wsaqp): a deterministic, long-only hourly
paper-trading bot for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF, scored by
net PnL on 72 forward hourly bars against a buy-and-hold baseline.

## Strategy

The bot starts blind — no history is handed to it — so it is built to be robust
across tapes rather than fitted to any one window:

1. **Diversified probe.** On the first tradable bar it buys 8% of equity in every
   priced symbol (~56% gross), so an opening rally is not forfeited while waiting
   for a signal, while dry powder remains if the window opens red.
2. **Trend tiers every 6 bars.** Each symbol is scored by a volatility-scaled
   blend of 3h/6h/12h/24h log returns. A strong trend earns a 20% slot, a clear
   positive trend 13%, a held name with only a mildly negative score keeps its
   current weight (hysteresis against whipsaw), and anything weaker is exited.
   Entry is stricter than holding, so counter-trend bounces in a falling tape are
   not chased. Gross exposure follows market breadth on its own: near-full and
   tilted to the leaders in a broad rally, mostly cash — plus a small
   relative-strength sleeve in the two least-weak names — in a broad selloff.
3. **Stops every bar.** A position is sold if the close falls 5% below its
   holding-period peak or 4.5% below cost, with a 12-bar re-entry cooldown.
4. **Cost discipline.** Rebalances only trade deltas above 4.5% of equity; sells
   go first and rotation buys follow on the next batch (a sell never funds a buy
   in the same reply); buys are skipped when modelled pool impact exceeds 40 bps.

Decisions depend only on harness bars and account state — no clock, environment
or randomness — so the two grading executions produce identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, Node 22).
- `vendor/makefun-bars.ts` — the `agent-fun/bars-replay/v1` SDK shim from the
  competition kit, copied as instructed by the kit.

## License

MIT — see [LICENSE](LICENSE).
