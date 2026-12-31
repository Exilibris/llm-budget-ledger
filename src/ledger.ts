import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { BudgetError } from './price.ts'

// held: the top price. billed: null until the bill is known.
const TABLES = `
  CREATE TABLE IF NOT EXISTS budget (one INTEGER PRIMARY KEY CHECK (one = 1), cap INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS call (id INTEGER PRIMARY KEY, model TEXT NOT NULL, at TEXT NOT NULL,
    held INTEGER NOT NULL CHECK (held >= 0), billed INTEGER) STRICT;`

export type Status = { cap: number; billed: number; held: number; left: number; open: number }
/** One file is one budget. All money is in whole nano-dollars. */
export class Ledger {
  #db: DatabaseSync

  /** Without a cap, the file must already be a ledger. */
  constructor(file: string, cap?: number) {
    if (cap === undefined && !existsSync(file)) throw new Error(`There is no ledger at ${file}`)
    this.#db = new DatabaseSync(file, { timeout: 5_000 })
    if (cap === undefined) return
    this.#db.exec(TABLES)
    this.#db.prepare('INSERT INTO budget VALUES (1, ?) ON CONFLICT DO NOTHING').run(cap)
    if (this.status().cap !== cap) throw new Error(`This ledger has another cap: ${this.status().cap}, not ${cap}`)
  }

  /** Check and hold are one statement, so no other call can come between them. */
  hold(model: string, top: number): number {
    let row
    try {
      row = this.#db.prepare(`INSERT INTO call (model, at, held) SELECT ?, ?, ?
        WHERE (SELECT coalesce(sum(coalesce(billed, held)), 0) FROM call) + ? <= (SELECT cap FROM budget)`,
      ).run(model, new Date().toISOString(), top, top)
    } catch (cause) {
      throw new BudgetError('The ledger cannot hold the top price, so the call is not sent', { cause })
    }
    if (row.changes === 0) throw new BudgetError(`There is no room for a call of up to ${top} nano-dollars`)
    return Number(row.lastInsertRowid)
  }

  /** The bill replaces the hold, once, and is recorded as it is. */
  settle(id: number, amount: number): void {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error(`A bill is in whole nano-dollars, not ${amount}`)
    const { changes } = this.#db.prepare('UPDATE call SET billed = ? WHERE id = ? AND billed IS NULL').run(amount, id)
    if (changes === 0) throw new Error(`There is no open call ${id}`)
  }

  status(): Status {
    return { ...this.#db.prepare(`SELECT cap, billed, held, cap - billed - held AS left, open FROM budget, (
      SELECT coalesce(sum(billed), 0) AS billed, count(*) - count(billed) AS open,
        coalesce(sum(held) FILTER (WHERE billed IS NULL), 0) AS held FROM call)`).get() } as Status
  }

  openCalls() {
    const calls = this.#db.prepare('SELECT id, model, at, held FROM call WHERE billed IS NULL ORDER BY id').all()
    return calls as { id: number; model: string; at: string; held: number }[]
  }

  close(): void { this.#db.close() }
}
