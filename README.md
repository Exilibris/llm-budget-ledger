# LLM budget ledger

An agent has $1 to spend and starts a hundred model calls at once. Each one asks "is there money left?", and each one hears yes, because no bill has arrived yet. The bills come later and add up to $3.

**What this example proves: parallel calls cannot pass the budget together, not even from several processes, and a crash does not free money that may already be spent.** The first limit below names the one way to pass the cap: a provider that bills more than your price list says.

The idea in one line: **a call without a bill counts at its top price.**

Every call takes its place in the budget before it is sent. The bill then replaces the top price. If no bill comes, the top price stays. So a crashed call, a timeout and a running call need no special code. We know the same about each of them: it may cost up to this much.

The idea is not new. [Similar projects](#similar-projects) names four that hold money before the call.

```mermaid
flowchart LR
  agent["agents, several processes"] --> guard["middleware"]
  guard -->|"1. hold the top price, or refuse"| ledger[("one SQLite file")]
  guard -->|"2. call"| model["model"]
  model -->|"3. real usage"| guard
  guard -->|"4. bill replaces the hold"| ledger
  you["you"] -->|"see and settle calls without a bill"| ledger
```

## Run it

You need Node 22.18 or newer. No API key, no account, no paid call: the model is scripted.

```bash
npm ci
npm run demo
```

The demo has three parts. The first one compares the usual guard (look at the bills, call, add the new bill) with ours. Four processes make 25 calls each, and the model answers only after all hundred are decided:

| Guard | Sent | Refused | Billed |
|---|---|---|---|
| the usual one | 100 | 0 | $3 of $1 |
| ours | 10 | 90 | $0.3 of $1 |

Then a process is killed while the model works on its calls, and a new process shows that their money is still held. At the end, one call is answered, one gets a 429 and one times out.

```bash
npm test
npm run typecheck
```

Node 22 prints a warning that its built-in SQLite is experimental. You can ignore it here.

## Use it

```ts
import { generateText, wrapLanguageModel } from 'ai'
import { Ledger } from './src/ledger.ts'
import { budgetGuard } from './src/middleware.ts'

const ledger = new Ledger('budget.db', 1_000_000_000) // $1

const model = wrapLanguageModel({
  model: yourModel,
  middleware: budgetGuard(ledger, {
    'your-model-id': { input: 3_000, cachedInput: 300, output: 15_000, hiddenInput: 1_000 },
  }),
})

await generateText({ model, prompt: 'Name a river.', maxOutputTokens: 500, maxRetries: 0 })
```

Money is in whole nano-dollars. A price of $3 per million tokens is 3,000 per token. `hiddenInput` is the number of tokens that the provider adds by itself. Anthropic, for example, [publishes](https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview) 285 to 804 tokens for tool use, depending on the model.

If you use several middlewares, put this one last in the list, next to the model.

To see the budget and the calls without a bill, and to enter a bill by hand after a look at the provider's page:

```bash
npm run ledger -- budget.db
npm run ledger -- budget.db bill 3 0.02
```

## How it works

| Rule | Code | Test |
|---|---|---|
| Check and hold are one SQL statement. No room, or no ledger: the call is refused with `BudgetError` and not sent. | `hold` in `src/ledger.ts` | A1, A2, A9 |
| No top price, no call. | `src/price.ts` | A8 |
| Only a real bill replaces a hold, and only once. Nothing is released by time. | `settle` in `src/ledger.ts`, `src/middleware.ts` | A3, A5, A6, A7, A9 |
| A bill is recorded as it is, even above the hold. Then the money left may be below zero, and every later call is refused. | `settle` in `src/ledger.ts` | A4 |

**The top price** is `(bytes of the request as JSON + hiddenInput) × input price + maxOutputTokens × output price`. A token stands for at least one byte of text, so for text the bytes are a safe upper bound.

These requests have no top price, so they are refused before anything is sent:

| Request | Why |
|---|---|
| the model is not in the price list, or `maxOutputTokens` is missing | nothing to multiply |
| `reasoning` is set, or there are `providerOptions` anywhere | they can raise the output limit |
| tools that run at the provider | they have their own price |
| images and other files | bytes say nothing about their tokens |

**How a call ends:**

| What happened | In the ledger |
|---|---|
| an answer with usage | the bill |
| the provider answered 400, 401, 403, 404, 413, 422 or 429 | a bill of 0; the row stays |
| a timeout, an abort, a lost connection, a 5xx, an unreadable answer | held |
| a stream that was cut or aborted | held |
| usage that is missing, contradicts itself or has a cache write, for which we have no price | held, never read as 0 |
| the process was killed | held |
| the answer arrived, but the bill could not be recorded | held; you get the answer and a process warning |

## What the tests check

Each test was also tried against code that was broken on purpose, and it failed as it should:

| Test | It proves | Broken on purpose |
|---|---|---|
| A1 | of 100 parallel calls in one process 10 are sent, and after the bills new calls pass | only bills are counted |
| A2 | the same from four processes, and only one of four gets the last place | check and insert are two statements |
| A3 | after `SIGKILL`, every sent call is open and held | the row is written after the answer |
| A4 | bills are exact, also with cached input and above the hold | the hold is billed; the bill is cut down to the hold |
| A5 | everything unclear stays held at its top price | any error releases the hold; missing usage is read as 0 |
| A6 | a refusal by the provider costs 0 | a 429 stays held |
| A7 | a stream is billed at its end, but not when it is cut or aborted | the bill is written when the stream closes |
| A8 | requests without a top price are refused with the reason; emoji count in bytes | no check on `reasoning`; characters are counted |
| A9 | a second bill, another cap and a closed ledger are errors | a second bill is accepted; the call is sent although the hold failed |

A race does not show itself every time. When we split check and insert into two statements, some rounds of the four processes still sent exactly ten. So A2 also blocks the file for half a second while four processes ask for the last place. All of them can look, and none can write. With two statements, all four calls are sent, every time. With one, a single call is.

## Decisions and what they cost

- **Holds do not expire.** A timeout does not mean that the provider did not charge. Cost: a crash locks money until a person looks, even if the call was never sent.
- **The top price is a bound, not an estimate.** Cost: text has more bytes than tokens, so fewer calls run side by side than the budget could carry.
- **A 4xx from the list costs 0.** We assume that providers do not bill refused requests. Otherwise rate limits would fill the budget. Cost: if yours does bill them, shorten the list in `src/middleware.ts`.
- **Each retry is its own call.** The AI SDK repeats a 500 twice by default, so one failing request can hold three top prices. Cost: set `maxRetries: 0` on small budgets.
- **Our middleware must be next to the model.** Another one after it could raise the limit after the hold. Cost: nothing checks the order for you.
- **The sum is computed at each hold,** not kept as a second number that could drift. Cost: about 0.5 ms at 10,000 calls and 5 ms at 100,000, measured in memory. Start a new file per day or project.
- **Every hold and every bill is written to the disk at once, and the process waits for it.** Cost: some milliseconds for each, more on a busy disk. If the file is busy for 5 seconds, the call is refused.
- **No rate limit.** This is a library without a network interface.

## Similar projects

As of 2026-12-31, from public pages; we ran none of this code.

- [budgetlatch](https://github.com/brohum10/budgetlatch) already does the ledger part in full, in Python on SQLite: hold first, no release by time, unknown calls stay held, tests with several processes and a crash. It is new and small, and has no link to a model SDK.
- [budget-guard](https://github.com/kimbeomgyu/budget-guard) already does the middleware part, for the AI SDK and others. It can hold before the call, but it holds an estimate, gives it back when a call fails, and needs Redis for several processes.
- [LiteLLM](https://docs.litellm.ai/docs/proxy/budget_reservation) is the mature choice if you can run a proxy. It holds an estimate by default, and a failed request settles at zero.
- [Cycles](https://github.com/runcycles/cycles-client-typescript) is a budget server with a TypeScript client. A hold ends when the call throws or when its time runs out.

What this example adds is small: both parts in one short TypeScript example, a refusal of everything that has no top price, and a deliberate breakage for each rule.

## Limits

- The cap is as good as your price list and `hiddenInput`. If a provider bills above the top price, the cap is passed by that difference. The ledger shows it.
- The bill is computed from the usage that the provider reports. It is not the provider's invoice.
- Calls that do not go through the middleware are not seen.
- One machine and one local file. Do not put the file on a network disk.
- The ledger cannot tell a running call from a dead one. It shows the start time, and a person decides.
- No reasoning settings, provider options, images or provider tools.
- Some providers attach their own data to an answer, and the AI SDK sends it back as `providerOptions` in the next step. That step is then refused, so an agent with tools may stop after its first step.
- We prove a killed process, not a power cut. The tests use a scripted model, not a real provider.

Left out on purpose: budgets per user or day, currencies, alerts and a proxy.

## License

MIT
