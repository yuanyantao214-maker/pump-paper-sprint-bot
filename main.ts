// Lantern Paper Sprint: defensive momentum paper-trading bot for make.fun's
// pumpfun-replay template (pumpfun-forward-6h, ranked by net PnL).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the
// SDK shim is vendored byte for byte from the kit's sdk/ts/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
