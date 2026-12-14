// Entrypoint for the Pump.fun 6H Paper Sprint (Dec 14) entry of the noble-puffin-66-1201 account.
//
// The grader runs this file as `node /bot/main.ts` with the repository mounted at /bot, on Node 22
// or later, which strips the types as it loads them. Everything the bot needs is in this repository:
// the strategy in strategy.ts and the protocol shim in vendor/makefun-bot.ts (a byte-identical copy
// of the kit's sdk/ts/makefun-bot.ts).
//
// main.ts only wires the two together: runBot speaks agent-fun/replay/v2 on stdin/stdout, folding
// every hello, batch and done into the state the strategy reads, and writing back one reply line of
// orders per batch. No arguments are read and nothing outside the repository is touched.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
