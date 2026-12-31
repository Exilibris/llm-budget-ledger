import { APICallError, type LanguageModelMiddleware } from 'ai'
import type { Ledger } from './ledger.ts'
import { type PriceList, type Request, bill, topPrice } from './price.ts'

const NOT_BILLED = new Set<number | undefined>([400, 401, 403, 404, 413, 422, 429]) // refused; we assume no provider bills these

/** Put this last in the list of middlewares, next to the model: another one could raise the limit after the hold. */
export function budgetGuard(ledger: Ledger, prices: PriceList): LanguageModelMiddleware {
  function settle(id: number, amount: number | undefined): void {
    try {
      if (amount !== undefined) ledger.settle(id, amount)
    } catch (error) {
      process.emitWarning(`The bill of call ${id}, ${amount} nano-dollars, is not recorded: ${error}`)
    }
  }

  async function send<T>(params: Request, model: string, call: () => PromiseLike<T>): Promise<{ id: number; result: T }> {
    const id = ledger.hold(model, topPrice(prices, model, params))
    try {
      return { id, result: await call() }
    } catch (error) {
      if (APICallError.isInstance(error) && NOT_BILLED.has(error.statusCode)) settle(id, 0)
      throw error
    }
  }

  return {
    specificationVersion: 'v4',
    async wrapGenerate({ doGenerate, params, model }) {
      const { id, result } = await send(params, model.modelId, doGenerate)
      settle(id, bill(prices[model.modelId]!, result.usage))
      return result
    },
    async wrapStream({ doStream, params, model }) {
      const { id, result } = await send(params, model.modelId, doStream)
      return { ...result, stream: result.stream.pipeThrough(new TransformStream({
        transform(part, controller) {
          if (part.type === 'finish') settle(id, bill(prices[model.modelId]!, part.usage))
          controller.enqueue(part)
        },
      })) }
    },
  }
}
