import { fork } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { APICallError, generateText, wrapLanguageModel } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { Ledger } from './ledger.ts'
import { budgetGuard } from './middleware.ts'
import { BudgetError, type Request, type Usage } from './price.ts'
import { usualGuard } from './usual-guard.ts'

export const PRICES = { scripted: { input: 3_000, cachedInput: 300, output: 15_000, hiddenInput: 0 } }
/** The cap is $1. The top price of this request is just under $0.10, its real bill is $0.03. */
export const REQUEST = { prompt: 'Name a river.', maxOutputTokens: 6_500, maxRetries: 0 }
export const [CAP, BILL] = [1_000_000_000, 30_000_000]

export const usage = (total?: number, cacheRead?: number, output?: number, cacheWrite?: number, noCache?: number): Usage =>
  ({ inputTokens: { total, cacheRead, cacheWrite, noCache }, outputTokens: { total: output, text: undefined, reasoning: undefined } })
export const answer = (used = usage(100, 0, 1_980)) =>
  ({ content: [{ type: 'text' as const, text: 'The Danube.' }], finishReason: { unified: 'stop' as const, raw: 'stop' }, usage: used, warnings: [] })
export const fail = (statusCode?: number) => async () => { throw new APICallError({ message: 'failed', url: '', requestBodyValues: {}, statusCode }) }
export const late = ({ abortSignal }: Request) => sleep(60_000, answer(), { signal: abortSignal })

/** Starts processes that call at the same moment. Returns when every call is sent or refused; no answer has arrived yet. */
export async function startWorkers(file: string, guard: 'ours' | 'usual', processes: number, calls: number, beforeGo = () => {}) {
  const workers = Array.from({ length: processes }, () => fork(import.meta.filename, [file, guard, String(calls)]))
  const exits = Promise.all(workers.map((worker) => once(worker, 'exit')))
  const died = Promise.race(workers.map((worker) => once(worker, 'exit'))).then(() => { throw new Error('the workers ended too early') })
  const replies = () => Promise.race([died, Promise.all(workers.map(async (worker) => (await once(worker, 'message'))[0]))])
  const tell = (word: string) => workers.forEach((worker) => worker.send(word))
  await replies().then(beforeGo)
  tell('go')
  const sent: number = (await replies()).reduce((sum, each) => sum + each)
  const kill = () => (workers.forEach((worker) => worker.kill('SIGKILL')), exits)
  return { sent, refused: processes * calls - sent, answer: () => (tell('answer'), exits), kill }
}

if (process.argv[1] === import.meta.filename) {
  const [file = '', guard, calls] = process.argv.slice(2)
  const ledger = new Ledger(file, CAP)
  const middleware = guard === 'ours' ? budgetGuard(ledger, PRICES) : usualGuard(file, PRICES)
  let [sent, refused] = [0, 0]
  const report = () => { if (sent + refused === Number(calls)) process.send!(sent) }
  const go = once(process, 'message')
  const mayAnswer = go.then(() => once(process, 'message'))
  const doGenerate = async () => (sent++, report(), await mayAnswer, answer())
  const model = wrapLanguageModel({ model: new MockLanguageModelV4({ modelId: 'scripted', doGenerate }), middleware })
  const refusal = (error: unknown) => { if (error instanceof BudgetError) refused++, report(); else throw error }
  process.send!('ready')
  await go
  await Promise.all(Array.from({ length: Number(calls) }, () => generateText({ model, ...REQUEST }).catch(refusal)))
  await mayAnswer
  process.disconnect()
}
