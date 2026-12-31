import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Ledger } from '../src/ledger.ts'
import { type Request, bill, topPrice } from '../src/price.ts'
import { usage } from '../src/worker.ts'

const price = { input: 3_000, cachedInput: 300, output: 15_000, hiddenInput: 500 }

test('A4, A5: the bill is exact and may pass the hold; unclear usage gives no bill, never 0', () => {
  assert.equal(bill(price, usage(1_000, 400, 200)), 600 * 3_000 + 400 * 300 + 200 * 15_000)
  const ledger = new Ledger(':memory:', 1_000)
  ledger.settle(ledger.hold('m', 600), 1_100)
  assert.deepEqual(ledger.status(), { cap: 1_000, billed: 1_100, held: 0, left: -100, open: 0 })
  assert.throws(() => ledger.hold('m', 0), /no room/)
  const unclear = [usage(), usage(10), usage(undefined, 5, 5), usage(10, 20, 5), usage(10, 0, 5, 3), usage(10, 5, 5, 0, 10), usage(NaN, 0, 5)]
  for (const each of unclear) assert.equal(bill(price, each), undefined, JSON.stringify(each))
})

test('A8: the top price counts bytes, not characters', () => {
  const request = (text: string): Request => ({ prompt: [{ role: 'user', content: [{ type: 'text', text }] }], maxOutputTokens: 10 })
  const top = (text: string) => topPrice({ m: price }, 'm', request(text))
  assert.equal(top('hi'), (JSON.stringify(request('hi')).length + 500) * 3_000 + 10 * 15_000)
  assert.equal(top('🙂') - top(''), 4 * 3_000)
})

test('A9: a second bill, an unknown id and a wrong amount are errors', () => {
  const ledger = new Ledger(':memory:', 1_000)
  const id = ledger.hold('m', 600)
  for (const wrong of [-1, 0.5, NaN]) assert.throws(() => ledger.hold('m', wrong), { name: 'BudgetError' })
  for (const wrong of [-1, 0.5, NaN]) assert.throws(() => ledger.settle(id, wrong), /whole nano-dollars/)
  ledger.settle(id, 100)
  for (const each of [id, 99]) assert.throws(() => ledger.settle(each, 200), /no open call/)
  assert.equal(ledger.status().billed, 100)
})
