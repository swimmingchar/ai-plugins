import { Plugin } from "@opencode/plugin"
import { ModelUsageRpc, type GetStatusInput, type UsageKind, type UsageStatus } from "./contract.ts"

function optString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined
}

function optNumber(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

function toPercent(ratio: unknown): number | undefined {
  const n = optNumber(ratio)
  if (n === undefined || n < 0) return undefined
  return n <= 1 ? n * 100 : n
}

function toEpoch(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined
  const ms = typeof value === "number" ? value : Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/** Strip undefined keys so strict JSON-schema output validation never sees `{ key: undefined }`. */
function compact<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v
  }
  return out as T
}

interface KindCache {
  lastGood?: UsageStatus
  freshUntil: number
  lastError?: string
  lastAttemptAt?: number
  inFlight?: Promise<UsageStatus>
}

function newCache(): KindCache {
  return { freshUntil: 0 }
}

export default Plugin.define({
  id: "model-usage.server",
  async setup(ctx) {
    const opts = ctx.options as Record<string, unknown>
    const cacheTtlMs = optNumber(opts.cacheTtlMs) ?? 15_000
    const errorTtlMs = optNumber(opts.errorTtlMs) ?? 10_000
    const timeoutMs = optNumber(opts.requestTimeoutMs) ?? 8_000

    const caches: Record<UsageKind, KindCache> = {
      deepseek: newCache(),
      kimi: newCache(),
    }

    async function providerMeta(providerID?: string) {
      if (!providerID) return undefined
      try {
        const res = await ctx.provider.get({ providerID })
        return res.data
      } catch {
        return undefined
      }
    }

    async function resolveToken(candidates: string[]): Promise<{ token: string; integrationID: string } | undefined> {
      const seen = new Set<string>()
      for (const id of candidates) {
        if (!id || seen.has(id)) continue
        seen.add(id)
        try {
          const conn = await ctx.integration.connection.active(id)
          if (!conn) continue
          const cred = await ctx.integration.connection.resolve(conn)
          if (!cred) continue
          if (cred.type === "key" && cred.key) return { token: cred.key, integrationID: id }
          if (cred.type === "oauth" && cred.access) return { token: cred.access, integrationID: id }
        } catch {
          // Try next candidate integration.
        }
      }
      return undefined
    }

    async function fetchJson(url: string, token: string): Promise<Record<string, any>> {
      const res = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "User-Agent": "opencode-model-usage/1.0.0",
        },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) {
        let detail = ""
        try {
          const raw = await res.text()
          detail = raw.replaceAll(token, "[redacted]").replace(/\s+/g, " ").trim().slice(0, 120)
        } catch {
          // Ignore body read errors.
        }
        throw new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ""}`)
      }
      return (await res.json()) as Record<string, any>
    }

    async function loadDeepSeek(input: GetStatusInput): Promise<UsageStatus> {
      // Only trust baseURL / integration from the official DeepSeek provider.
      // Never borrow baseURL or credentials from unrelated providers (e.g. "opencode" Zen) that happen to serve a model named *deepseek*.
      const isOfficialDsProvider = (input.providerID ?? "deepseek").toLowerCase() === "deepseek"
      const meta = isOfficialDsProvider ? await providerMeta(input.providerID) : undefined
      const metaIntegration = meta?.integrationID && meta.integrationID.toLowerCase().includes("deepseek") ? meta.integrationID : undefined
      const cred = await resolveToken([
        ...(Array.isArray(opts.deepseekIntegrationIDs) ? (opts.deepseekIntegrationIDs as string[]) : []),
        "deepseek",
        ...(metaIntegration ? [metaIntegration] : []),
      ])
      if (!cred) {
        throw new Error("未找到 DeepSeek 凭据（请先在 OpenCode 中连接 deepseek 或设置 DEEPSEEK_API_KEY）")
      }

      const configuredUrl = optString(opts.deepseekBalanceUrl)
      const baseUrl =
        optString(opts.deepseekBaseUrl) ??
        (isOfficialDsProvider && typeof meta?.settings?.baseURL === "string" ? meta.settings.baseURL : undefined) ??
        "https://api.deepseek.com"
      // Balance endpoint lives at the API root, not under /v1.
      const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")
      const url = configuredUrl ?? `${root}/user/balance`

      const json = await fetchJson(url, cred.token)
      const infos = Array.isArray(json.balance_infos) ? json.balance_infos : []
      const info =
        infos.find((x: any) => x?.currency === "CNY") ??
        infos[0]
      if (!info || info.total_balance === undefined) {
        throw new Error("DeepSeek 返回的余额数据为空")
      }
      return compact<UsageStatus>({
        kind: "deepseek",
        updatedAt: Date.now(),
        balance: String(info.total_balance),
        currency: optString(info.currency) ?? "CNY",
        grantedBalance: info.granted_balance !== undefined ? String(info.granted_balance) : undefined,
        toppedUpBalance: info.topped_up_balance !== undefined ? String(info.topped_up_balance) : undefined,
      })
    }

    async function loadKimi(input: GetStatusInput): Promise<UsageStatus> {
      const isKimiId = (s: string | undefined) => {
        const v = (s ?? "").toLowerCase()
        return v.includes("kimi") || v.includes("moonshot")
      }
      const meta = isKimiId(input.providerID) ? await providerMeta(input.providerID) : undefined
      const metaIntegration = meta?.integrationID && isKimiId(meta.integrationID) ? meta.integrationID : undefined
      const cred = await resolveToken([
        ...(Array.isArray(opts.kimiIntegrationIDs) ? (opts.kimiIntegrationIDs as string[]) : []),
        ...(metaIntegration ? [metaIntegration] : []),
        "kimi-code-plan-cn",
        "kimi-code-plan-global",
      ])
      if (!cred) {
        throw new Error("未找到 Kimi 凭据（请先在 OpenCode 中连接 kimi-code-plan-cn / kimi-code-plan-global）")
      }

      const baseUrl =
        (meta && typeof meta.settings?.baseURL === "string" && meta.settings.baseURL.includes("/coding")
          ? meta.settings.baseURL
          : undefined) ?? "https://api.kimi.com/coding/v1"
      const derivedUrl = `${baseUrl.replace(/\/+$/, "")}/usages`
      const url = optString(opts.kimiUsagesUrl) ?? derivedUrl

      const json = await fetchJson(url, cred.token)
      const usages = (json.usages ?? {}) as Record<string, any>
      const fiveHour = usages.limit_5h
      const monthTotal = usages.limit_month_total
      const monthCode = usages.limit_month_code

      const limits = Array.isArray(json.limits) ? json.limits : []
      // Prefer the ~5h (300min) limit window; otherwise first limit entry.
      const windowEntry =
        limits.find((x: any) => {
          const mins =
            x?.window?.timeUnit === "TIME_UNIT_HOUR"
              ? Number(x?.window?.duration) * 60
              : Number(x?.window?.duration)
          return mins >= 240 && mins <= 360
        }) ??
        limits[0]
      const detail = windowEntry?.detail

      const currentPercent = toPercent(fiveHour?.used_ratio) ??
        (detail?.used !== undefined && Number(detail?.limit) > 0
          ? (Number(detail.used) / Number(detail.limit)) * 100
          : undefined)

      return compact<UsageStatus>({
        kind: "kimi",
        updatedAt: Date.now(),
        currentPercent,
        currentUsed: optNumber(detail?.used),
        currentLimit: optNumber(detail?.limit),
        totalPercent: toPercent(monthTotal?.used_ratio),
        codePercent: toPercent(monthCode?.used_ratio),
        resetAt: toEpoch(fiveHour?.reset_time) ?? toEpoch(detail?.resetTime),
        monthResetAt: toEpoch(monthTotal?.reset_time),
      })
    }

    const loaders: Record<UsageKind, (input: GetStatusInput) => Promise<UsageStatus>> = {
      deepseek: loadDeepSeek,
      kimi: loadKimi,
    }

    async function getStatus(input: GetStatusInput): Promise<UsageStatus> {
      const kind = input.kind
      const c = caches[kind]
      const now = Date.now()

      if (!input.force && c.lastGood && now < c.freshUntil) {
        return { ...c.lastGood }
      }
      if (!input.force && !c.inFlight && c.lastError && c.lastAttemptAt && now - c.lastAttemptAt < errorTtlMs) {
        return compact<UsageStatus>({
          ...(c.lastGood ?? {}),
          kind,
          updatedAt: c.lastGood?.updatedAt ?? 0,
          error: c.lastError,
        })
      }
      if (c.inFlight) return c.inFlight

      const p = (async () => {
        try {
          const fresh = await loaders[kind](input)
          c.lastGood = fresh
          c.freshUntil = Date.now() + cacheTtlMs
          c.lastError = undefined
          c.lastAttemptAt = Date.now()
          return fresh
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          c.lastError = message
          c.freshUntil = 0
          c.lastAttemptAt = Date.now()
          return compact<UsageStatus>({
            ...(c.lastGood ?? {}),
            kind,
            updatedAt: c.lastGood?.updatedAt ?? 0,
            error: message,
          })
        } finally {
          c.inFlight = undefined
        }
      })()

      c.inFlight = p
      return p
    }

    const registration = await ctx.rpc.register(ModelUsageRpc, {
      get: async (raw) => {
        const input = raw as GetStatusInput
        if (input?.kind !== "deepseek" && input?.kind !== "kimi") {
          return { kind: "kimi", updatedAt: 0, error: "Invalid kind" }
        }
        return await getStatus(input)
      },
    })

    return async () => {
      await registration.dispose()
    }
  },
})
