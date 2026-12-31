import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateText, wrapLanguageModel } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { Ledger } from './ledger.ts'
import { budgetGuard } from './middleware.ts'
import { dollars } from './price.ts'
import { BILL, CAP, PRICES, REQUEST, answer, fail, late, startWorkers } from './worker.ts'

const dir = mkdtempSync(join(tmpdir(), 'budget-'))
process.once('exit', () => rmSync(dir, { recursive: true }))
const cli = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, 'cli.ts'), ...args], { stdio: 'inherit' })

console.log('1. A hundred calls at once, from four processes. No bill arrives before all are decided.')
for (const [guard, ...expected] of [['usual', 100, 0, 100 * BILL], ['ours', 10, 90, 10 * BILL]] as const) {
  const { sent, refused, answer } = await startWorkers(join(dir, guard), guard, 4, 25)
  await answer()
  const { billed } = new Ledger(join(dir, guard)).status()
  console.log(`${guard.padEnd(5)}  sent ${sent}  refused ${refused}  billed ${dollars(billed)} of ${dollars(CAP)}`)
  assert.deepEqual([sent, refused, billed], expected)
}

console.log('\n2. A process is killed while the model works on its three calls. A new process opens the file:')
await (await startWorkers(join(dir, 'crash'), 'ours', 1, 3)).kill()
cli(join(dir, 'crash'))
assert.equal(new Ledger(join(dir, 'crash')).status().open, 3)

console.log('\n3. One call is answered, one gets a 429, one times out:')
const ledger = new Ledger(join(dir, 'endings'), CAP)
for (const doGenerate of [async () => answer(), fail(429), late]) {
  const model = wrapLanguageModel({ model: new MockLanguageModelV4({ modelId: 'scripted', doGenerate }), middleware: budgetGuard(ledger, PRICES) })
  await generateText({ model, ...REQUEST, abortSignal: AbortSignal.timeout(1_000) }).catch(() => {})
}
cli(join(dir, 'endings'))
assert.deepEqual([ledger.status().billed, ledger.openCalls().map(({ id }) => id)], [BILL, [3]])
console.log('A person looks at the bill of the provider and enters $0.02 for call 3:')
cli(join(dir, 'endings'), 'bill', '3', '0.02')
assert.deepEqual([ledger.status().billed, ledger.status().open], [BILL + 20_000_000, 0])
