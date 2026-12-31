import type { LanguageModelMiddleware } from 'ai'

type WrapGenerate = NonNullable<LanguageModelMiddleware['wrapGenerate']>
export type Request = Parameters<WrapGenerate>[0]['params']
export type Usage = Awaited<ReturnType<WrapGenerate>>['usage']

/** Whole nano-dollars per token: $3 per million tokens is 3_000. `hiddenInput` is a number of tokens. */
export type Price = { input: number; cachedInput: number; output: number; hiddenInput: number }
export type PriceList = Record<string, Price>
export class BudgetError extends Error { override name = 'BudgetError' }

const PLAIN = new Set(['text', 'reasoning', 'tool-call', 'tool-result'])
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0

function whyNoTopPrice(request: Request): string | undefined {
  const tools = request.tools ?? []
  const parts = request.prompt.flatMap((message) => (typeof message.content === 'string' ? [] : [...message.content]))
  const outputs = parts.flatMap((part) => (part.type === 'tool-result' ? [part.output] : []))
  const content = [...parts, ...outputs.flatMap((output) => (output.type === 'content' ? output.value : []))]
  const all: object[] = [request, ...request.prompt, ...tools, ...outputs, ...content]
  if (!isCount(request.maxOutputTokens) || request.maxOutputTokens === 0) return 'maxOutputTokens is not set'
  if (request.reasoning !== undefined) return 'reasoning can raise the output limit'
  if (all.some((each) => 'providerOptions' in each && each.providerOptions !== undefined)) return 'providerOptions can raise the output limit'
  if (tools.some((tool) => tool.type !== 'function')) return 'a tool of the provider has its own price'
  if (content.some((part) => !PLAIN.has(part.type))) return 'the bytes of a file say nothing about its tokens'
}

/** The most this request can cost. A token stands for at least one byte of text. */
export function topPrice(prices: PriceList, model: string, request: Request): number {
  const price = Object.hasOwn(prices, model) ? prices[model] : undefined
  const why = price ? whyNoTopPrice(request) : 'the model is not in the price list'
  if (!price || why) throw new BudgetError(`${model} has no top price: ${why}`)
  return (Buffer.byteLength(JSON.stringify(request)) + price.hiddenInput) * price.input + request.maxOutputTokens! * price.output
}

/** The real price, or undefined when the usage does not say enough. Never 0 for "not known". */
export function bill(price: Price, { inputTokens, outputTokens }: Usage): number | undefined {
  const { total, noCache, cacheRead = 0, cacheWrite = 0 } = inputTokens
  if (!isCount(total) || !isCount(cacheRead) || !isCount(outputTokens.total) || cacheWrite !== 0) return
  const fresh = total - cacheRead
  if (fresh < 0 || (noCache ?? fresh) !== fresh) return
  return fresh * price.input + cacheRead * price.cachedInput + outputTokens.total * price.output
}

export const dollars = (nano: number) => (nano < 0 ? '-$' : '$') + (Math.abs(nano) / 1e9).toFixed(9).replace(/\.?0+$/, '')
