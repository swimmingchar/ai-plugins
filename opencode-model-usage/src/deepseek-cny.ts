/**
 * DeepSeek official CNY billing rates (CNY yuan per 1M tokens), from
 * https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 *
 * - 空闲时段 (off-peak): 北京时间周一至周五 9:00-12:00、14:00-18:00 之外的时间，以及周末。
 * - 高峰时段 (peak): 上述工作日的 9:00-12:00、14:00-18:00，价格为空闲时段的 2 倍。
 * - 输出计费 token 数 = output + reasoning（已用 OpenCode 真实消息验证其计费口径）。
 */

export interface CnyRateTable {
  cacheHit: { offPeak: number; peak: number }
  inputMiss: { offPeak: number; peak: number }
  output: { offPeak: number; peak: number }
}

export const DEEPSEEK_CNY_RATES: Record<"flash" | "pro", CnyRateTable> = {
  flash: {
    cacheHit: { offPeak: 0.02, peak: 0.04 },
    inputMiss: { offPeak: 1, peak: 2 },
    output: { offPeak: 4, peak: 8 },
  },
  pro: {
    cacheHit: { offPeak: 0.15, peak: 0.3 },
    inputMiss: { offPeak: 4.5, peak: 9 },
    output: { offPeak: 13.5, peak: 27 },
  },
}

export interface MinimalUsageMessage {
  type?: string
  model?: { id?: string; modelID?: string; providerID?: string }
  time?: { created?: number; completed?: number }
  tokens?: {
    input?: number
    output?: number
    reasoning?: number
    cache?: { read?: number }
  }
}

const beijingFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Shanghai",
  weekday: "short",
  hour: "2-digit",
  hourCycle: "h23",
})

/** Peak hours in Beijing time (UTC+8): Mon–Fri 9:00–12:00 and 14:00–18:00 (statutory holidays approximated as weekdays). */
export function isPeakBeijing(epochMs: number): boolean {
  const parts = beijingFormatter.formatToParts(new Date(epochMs))
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? ""
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0")
  if (weekday === "Sat" || weekday === "Sun") return false
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)
}

function rateGroupForModel(modelId: string): keyof typeof DEEPSEEK_CNY_RATES {
  const id = modelId.toLowerCase()
  if (id.includes("pro")) return "pro"
  return "flash"
}

/** Compute official CNY cost of DeepSeek-billed assistant messages (ignores non-DeepSeek providers in mixed-model sessions). */
export function computeDeepSeekCnyCost(messages: readonly MinimalUsageMessage[]): number {
  let total = 0
  for (const m of messages) {
    if (m.type !== "assistant" || !m.model || !m.tokens) continue
    const providerID = (m.model.providerID ?? "").toLowerCase()
    if (!providerID.includes("deepseek")) continue

    const modelId = m.model.id ?? m.model.modelID ?? ""
    const rates = DEEPSEEK_CNY_RATES[rateGroupForModel(modelId)]
    const ts = m.time?.created ?? m.time?.completed ?? Date.now()
    const tier = isPeakBeijing(ts) ? "peak" : "offPeak"

    const inputMiss = m.tokens.input ?? 0
    const cacheRead = m.tokens.cache?.read ?? 0
    const output = (m.tokens.output ?? 0) + (m.tokens.reasoning ?? 0)

    total +=
      (inputMiss * rates.inputMiss[tier] + cacheRead * rates.cacheHit[tier] + output * rates.output[tier]) / 1_000_000
  }
  return total
}

export function formatCny(amount: number): string {
  const safe = Number.isFinite(amount) ? Math.max(0, amount) : 0
  const digits = safe < 1 ? 4 : 2
  return "¥" + safe.toFixed(digits)
}
