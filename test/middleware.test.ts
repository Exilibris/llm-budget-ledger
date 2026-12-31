import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { generateText, streamText, wrapLanguageModel } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { Ledger } from '../src/ledger.ts'
import { budgetGuard } from '../src/middleware.ts'
import { type Request, type Usage, topPrice } from '../src/price.ts'
import { CAP, PRICES, REQUEST, answer, fail, late, usage } from '../src/worker.ts'

const text = { type: 'text' as const, text: 'hi' }
const request: Request = { prompt: [{ role: 'user', content: [text] }], maxOutputTokens: 6_500 }
const [used, bill] = [usage(100, 40, 10), 60 * 3_000 + 40 * 300 + 10 * 15_000]

function setup(script: ConstructorParameters<typeof MockLanguageModelV4>[0], modelId = 'scripted') {
  const ledger = new Ledger(':memory:', CAP)
  const model = new MockLanguageModelV4({ modelId, ...script })
  return { ledger, model, guarded: wrapLanguageModel({ model, middleware: budgetGuard(ledger, PRICES) }) }
}

test('A1: of 100 parallel calls 10 are sent; after the bills new calls pass', async () => {
  const gate = Promise.withResolvers<void>()
  const { ledger, model, guarded } = setup({ doGenerate: async () => (await gate.promise, answer(used)) })
  const errors: Error[] = []
  const ask = () => generateText({ model: guarded, ...REQUEST, maxRetries: 2 }).catch((error) => void errors.push(error))
  const calls = Array.from({ length: 100 }, ask)
  while (model.doGenerateCalls.length + errors.length < 100) await setImmediate()
  assert.deepEqual([model.doGenerateCalls.length, errors.filter(({ name }) => name === 'BudgetError').length], [10, 90])
  gate.resolve()
  await Promise.all(calls)
  assert.deepEqual(ledger.status(), { cap: CAP, billed: 10 * bill, held: 0, left: CAP - 10 * bill, open: 0 })
  await ask()
  assert.equal(model.doGenerateCalls.length, 11)
})

test('A5, A6: only a refusal by the provider costs 0; everything unclear stays held', async () => {
  for (const doGenerate of [late, fail(500), fail(), fail(200), fail(408), async () => answer(usage())]) {
    const { ledger, guarded } = setup({ doGenerate })
    const call = { ...request, abortSignal: AbortSignal.timeout(20) }
    await Promise.resolve(guarded.doGenerate(call)).catch(() => {})
    assert.deepEqual(ledger.openCalls().map(({ held }) => held), [topPrice(PRICES, 'scripted', call)])
  }
  for (const status of [400, 401, 403, 404, 413, 422, 429]) {
    const { ledger, guarded } = setup({ doGenerate: fail(status) })
    await assert.rejects(async () => guarded.doGenerate(request), { statusCode: status })
    assert.deepEqual(ledger.status(), { cap: CAP, billed: 0, held: 0, left: CAP, open: 0 })
    assert.equal(ledger.hold('m', 1), 2, 'the row of the refused call is still there')
  }
})

test('A7: a stream is billed at its end; cut or aborted, it stays held', async () => {
  const parts = [{ type: 'text-start', id: '1' }, { type: 'text-delta', id: '1', delta: 'ok' }] as const
  const finish = (usage: Usage) => ({ type: 'finish', finishReason: answer().finishReason, usage }) as const
  const streams = { read: [...parts, finish(used)], cut: [...parts, finish(usage())], closed: parts, aborted: parts }
  for (const [name, sent] of Object.entries(streams)) {
    const stream = new ReadableStream({ start: (to) => { sent.forEach((part) => to.enqueue(part)); if (name !== 'aborted') to.close() } })
    const { ledger, guarded } = setup({ doStream: { stream } })
    const abort = new AbortController()
    const result = streamText({ model: guarded, ...REQUEST, abortSignal: abort.signal, onError() {} })
    for await (const _ of result.textStream) if (name === 'aborted') abort.abort()
    assert.deepEqual([ledger.status().open, ledger.status().billed], name === 'read' ? [0, bill] : [1, 0], name)
  }
})

test('A8: a request without a top price is refused with the reason, not sent and not recorded', async () => {
  const providerOptions = { any: { effort: 'high' } }
  const file = { type: 'file', mediaType: 'image/png', data: { type: 'data', data: 'AAAA' } }
  const tool = { type: 'function', name: 't', inputSchema: {} }
  const user = (part: object, more = {}) => ({ prompt: [{ role: 'user', content: [part], ...more }] })
  const result = (output: object) => ({ prompt: [{ role: 'tool', content: [{ type: 'tool-result', toolCallId: '1', toolName: 't', output }] }] })
  const refused: [RegExp, object, string?][] = [
    [/price list/, {}, 'other'], [/price list/, {}, 'constructor'], [/maxOutputTokens/, { maxOutputTokens: undefined }], [/reasoning/, { reasoning: 'high' }],
    [/providerOptions/, { providerOptions }], [/providerOptions/, user(text, { providerOptions })], [/providerOptions/, user({ ...text, providerOptions })],
    [/providerOptions/, { tools: [{ ...tool, providerOptions }] }], [/providerOptions/, result({ type: 'text', value: '', providerOptions })],
    [/file/, user(file)], [/file/, result({ type: 'content', value: [file] })], [/own price/, { tools: [{ type: 'provider', id: 'any.search', name: 's', args: {} }] }],
  ]
  for (const [message, change, modelId] of refused) {
    const { ledger, model, guarded } = setup({}, modelId)
    for (const send of [guarded.doGenerate, guarded.doStream])
      await assert.rejects(async () => send({ ...request, ...change }), { name: 'BudgetError', message })
    assert.deepEqual([model.doGenerateCalls.length, model.doStreamCalls.length, ledger.hold('m', 1)], [0, 0, 1])
  }
  const lookalike = { ...request, tools: [tool], ...result({ type: 'json', value: { type: 'file', providerOptions } }) } as Request
  await setup({ doGenerate: answer(used) }).guarded.doGenerate(lookalike)
})

test('A9: without a ledger no call is sent; an answer is not lost when its bill cannot be recorded', async () => {
  const { ledger, model, guarded } = setup({ doGenerate: answer(used) })
  ledger.settle = () => { throw new Error('disk full') }
  const warning = once(process, 'warning')
  assert.deepEqual((await guarded.doGenerate(request)).content, answer().content)
  assert.match((await warning)[0].message, /bill of call 1.*disk full/)
  assert.equal(ledger.status().held, topPrice(PRICES, 'scripted', request))
  ledger.close()
  await assert.rejects(async () => guarded.doGenerate(request), { name: 'BudgetError', message: /not sent/ })
  assert.equal(model.doGenerateCalls.length, 1)
})
