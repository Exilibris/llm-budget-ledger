import { Ledger } from './ledger.ts'
import { dollars } from './price.ts'

const [file, command, id = '', amount = '', ...rest] = process.argv.slice(2)
try {
  const isBill = command === 'bill' && /^\d+$/.test(id) && /^\d+(\.\d{1,9})?$/.test(amount) && rest.length === 0
  if (!file || (command !== undefined && !isBill)) throw new Error('Usage: npm run ledger -- <file> [bill <id> <dollars>]')
  const ledger = new Ledger(file)
  if (isBill) ledger.settle(Number(id), Math.round(Number(amount) * 1e9))
  const { cap, billed, held, left, open } = ledger.status()
  console.log(`cap ${dollars(cap)}  billed ${dollars(billed)}  held ${dollars(held)}  left ${dollars(left)}  calls without a bill: ${open}`)
  for (const call of ledger.openCalls()) console.log(`${call.id}  ${call.model}  ${call.at}  held ${dollars(call.held)}`)
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 1
}
