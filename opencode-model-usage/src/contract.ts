import { Rpc } from "@opencode/plugin/rpc"

export type UsageKind = "deepseek" | "kimi"

export interface GetStatusInput {
  kind: UsageKind
  providerID?: string
  modelID?: string
  force?: boolean
}

export interface UsageStatus {
  kind: UsageKind
  /** Epoch milliseconds of the last successful fetch; 0 if never succeeded. */
  updatedAt: number

  /** Set when the latest fetch failed. Cached numbers may still be present. */
  error?: string

  // DeepSeek balance
  balance?: string
  currency?: string
  grantedBalance?: string
  toppedUpBalance?: string

  // Kimi Code plan usage (percentages in 0..100+)
  /** 5-hour rolling window usage percent. */
  currentPercent?: number
  /** 5-hour window used / limit counts, when reported. */
  currentUsed?: number
  currentLimit?: number
  /** Monthly total quota usage percent. */
  totalPercent?: number
  /** Monthly coding-only quota usage percent (extra info). */
  codePercent?: number
  /** Epoch milliseconds when the current (5h) window resets. */
  resetAt?: number
  /** Epoch milliseconds when the monthly quota resets. */
  monthResetAt?: number
}

export const ModelUsageRpc = Rpc.define({
  id: "model-usage",
  methods: {
    get: {
      input: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["deepseek", "kimi"] },
          providerID: { type: "string" },
          modelID: { type: "string" },
          force: { type: "boolean" },
        },
        required: ["kind"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["deepseek", "kimi"] },
          updatedAt: { type: "number" },
          error: { type: "string" },
          balance: { type: "string" },
          currency: { type: "string" },
          grantedBalance: { type: "string" },
          toppedUpBalance: { type: "string" },
          currentPercent: { type: "number" },
          currentUsed: { type: "number" },
          currentLimit: { type: "number" },
          totalPercent: { type: "number" },
          codePercent: { type: "number" },
          resetAt: { type: "number" },
          monthResetAt: { type: "number" },
        },
        required: ["kind", "updatedAt"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
