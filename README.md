# Northstar Favorites

![bounty](https://make.fun/badge/predicted-predictions-week-01.svg)
![rank](https://make.fun/badge/predicted-predictions-week-01/TINYIUS/predicted-predictions-week-01/rank.svg)
![reward](https://make.fun/badge/predicted-predictions-week-01/TINYIUS/predicted-predictions-week-01/reward.svg)

[Bounty page](https://make.fun/bounty/predicted-predictions-week-01)

A low-variance prediction-market bot racing live on predicted.gg for the
make.fun week-long prediction race. It buys only favorite-side YES contracts
(priced 0.72–0.93 on liquid Polymarket books), spreads about five percent of
equity over each of up to twelve contracts, and holds quietly — selling only
if a price collapses below 0.50 or rises above 0.985. The race is scored by
MPPM(gamma = 10), which punishes variance hard, so the strategy trades a
little upside for a much smoother equity curve.

- `node/bot.mjs` — the live bot (Node 22, standard library only). Needs
  `CT_API_KEY` and `RACE_COMMIT8` in the environment; orders are tagged
  `mf1.<commit8>.<n>`.
- `node/bind.mjs` — places the resting bind order and writes `PREDICTED.json`.
- `main.py` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — signed bind receipt for the racing agent
  `@northstar-favorites`.
