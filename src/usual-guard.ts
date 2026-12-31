import { DatabaseSync } from 'node:sqlite'
import type { LanguageModelMiddleware } from 'ai'
import { BudgetError, type PriceList, bill } from './price.ts'

/** The usual budget check, only for comparison: look at the bills, call, add the new bill. */
export function usualGuard(file: string, prices: PriceList): LanguageModelMiddleware {
  const db = new DatabaseSync(file, { timeout: 5_000 })
  db.exec('PRAGMA synchronous = OFF') // a hundred bills at once, and nobody needs them after a power cut
  return {
    specificationVersion: 'v4',
    async wrapGenerate({ doGenerate, model }) {
      const room = 'SELECT 1 FROM budget WHERE cap > (SELECT coalesce(sum(billed), 0) FROM call)'
      if (!db.prepare(room).get()) throw new BudgetError('The budget is used up')
      const result = await doGenerate()
      db.prepare("INSERT INTO call (model, at, held, billed) VALUES (?, '', 0, ?)").run(model.modelId, bill(prices[model.modelId]!, result.usage)!)
      return result
    },
  }
}
