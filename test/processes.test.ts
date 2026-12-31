import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { Ledger } from '../src/ledger.ts'
import { BILL, CAP, startWorkers } from '../src/worker.ts'

const dir = mkdtempSync(join(tmpdir(), 'budget-'))
after(() => rmSync(dir, { recursive: true }))

test('A2: four processes send 10 of 100 calls in every round, the usual guard all; only one call gets the last place', async () => {
  const round = async (name: string, guard: 'ours' | 'usual', calls = 25, beforeGo?: () => void) => {
    const workers = await startWorkers(join(dir, name), guard, 4, calls, beforeGo)
    await workers.answer()
    return [workers.sent, workers.refused, new Ledger(join(dir, name)).status().billed]
  }
  const rounds = await Promise.all([round('1', 'ours'), round('2', 'ours'), round('3', 'ours'), round('4', 'usual')])
  assert.deepEqual(rounds, [...Array(3).fill([10, 90, 10 * BILL]), [100, 0, 3 * CAP]])
  new Ledger(join(dir, 'last'), CAP).hold('others', 900_000_000)
  const writer = new DatabaseSync(join(dir, 'last'))
  const block = () => { writer.exec('BEGIN IMMEDIATE'); setTimeout(() => writer.exec('COMMIT'), 500) } // all four can look, none can write
  assert.deepEqual(await round('last', 'ours', 1, block), [1, 3, BILL])
})

test('A3, A9: after SIGKILL every sent call is open and held, until a person enters its bill', async () => {
  const file = join(dir, 'crash')
  const killed = await startWorkers(file, 'ours', 1, 25)
  await killed.kill()
  assert.equal(killed.sent, 10)
  assert.throws(() => new Ledger(file).hold('scripted', 98_000_000), /no room/)
  const cli = (...args: string[]) => spawnSync(process.execPath, ['src/cli.ts', file, ...args], { encoding: 'utf8' })
  assert.match(cli().stdout, /billed \$0 .*calls without a bill: 10\n(\d+ +scripted +\S+Z +held \$0\.09\d+\n){10}$/)
  assert.match(cli('bill', '3', '0.03').stdout, /billed \$0\.03 .*calls without a bill: 9\n/)
  for (const wrong of ['bill 3 0.03', 'bill 99 1', 'bill 4', 'bill 4 -1', 'bil 4 1']) assert.equal(cli(...wrong.split(' ')).status, 1, wrong)
  assert.equal(new Ledger(file).status().open, 9)
  assert.throws(() => new Ledger(file, 2 * CAP), /another cap/)
  assert.throws(() => new Ledger(join(dir, 'missing')), /no ledger/)
})
