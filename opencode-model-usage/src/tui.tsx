import { Plugin } from "@opencode/plugin/tui"
import type { SlotClaim, SlotPath } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createRoot, createSignal, getOwner, on, onCleanup, Show } from "solid-js"
import { ModelUsageRpc, type UsageKind, type UsageStatus } from "./contract.ts"
import { computeDeepSeekCnyCost, formatCny } from "./deepseek-cny.ts"

type SelectedModel = { readonly providerID: string; readonly modelID: string } | undefined
type DetectedKind = UsageKind | "free" | "other"
type Placement = "append" | "prepend" | "before" | "after"

function optNumber(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback
}

function isRpcKind(kind: DetectedKind): kind is UsageKind {
  return kind === "deepseek" || kind === "kimi"
}

function detectKind(model: SelectedModel, freeKeywords: readonly string[] = ["free"]): DetectedKind {
  if (!model) return "other"
  const p = model.providerID.toLowerCase()
  const m = model.modelID.toLowerCase()
  // Free model check runs first (by model ID keyword, NOT cost==0 which subscription plans also have).
  if (freeKeywords.some((kw) => kw && m.includes(kw))) return "free"
  if (p.includes("deepseek") || m.startsWith("deepseek")) return "deepseek"
  if (p.includes("kimi") || p.includes("moonshot") || m.startsWith("kimi") || m.startsWith("moonshot")) return "kimi"
  return "other"
}

function currencySymbol(currency?: string): string {
  const c = (currency ?? "CNY").toUpperCase()
  if (c === "CNY") return "¥"
  if (c === "USD") return "$"
  if (c === "HKD") return "HK$"
  return `${c} `
}

function formatBalance(balance: string | undefined, currency?: string): string {
  if (balance === undefined) return "--"
  const n = Number(balance)
  if (!Number.isFinite(n)) return `${currencySymbol(currency)}${balance}`
  return currencySymbol(currency) + n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function formatPercent(p: number | undefined): string {
  return p === undefined || !Number.isFinite(p) ? "--" : `${p.toFixed(1)}%`
}

function filledCells(percent: number | undefined, width: number): number {
  if (percent === undefined || !Number.isFinite(percent)) return 0
  return Math.max(0, Math.min(width, Math.round((Math.max(0, percent) / 100) * width)))
}

function formatClock(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  const now = new Date()
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) return `${hh}:${mm}`
  const month = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${month}-${day} ${hh}:${mm}`
}

function formatCountdown(targetMs: number, nowMs: number): string {
  const diffSec = Math.floor((targetMs - nowMs) / 1000)
  if (diffSec <= 0) return "即将重置"
  const mins = Math.ceil(diffSec / 60)
  if (mins < 60) return `${mins}分后`
  const hours = Math.floor(mins / 60)
  const rem = mins % 60
  if (hours < 24) return rem > 0 ? `${hours}小时${rem}分后` : `${hours}小时后`
  const days = Math.floor(hours / 24)
  return `${days}天后`
}

export default Plugin.define({
  id: "model-usage.tui",
  setup(context) {
    const opts = context.options as Record<string, unknown>
    const pollIntervalMs = optNumber(opts.pollIntervalMs, 60_000)
    const slot = (typeof opts.slot === "string" ? opts.slot : "session.composer.top") as SlotPath
    const placement = (typeof opts.placement === "string" ? opts.placement : "append") as Placement
    const barWidth = Math.max(3, Math.min(30, Math.round(optNumber(opts.barWidth, 10))))
    const freeKeywords: string[] =
      Array.isArray(opts.freeModelKeywords) && opts.freeModelKeywords.length > 0
        ? (opts.freeModelKeywords as unknown[])
            .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            .map((x) => x.trim().toLowerCase())
        : ["free"]

    const rpc = context.client.rpc(ModelUsageRpc)
    const theme = context.theme

    // One root (with parent owner so Solid context propagates) for shared state, timers and subscriptions.
    const { disposeRoot, StatusLine, refresh } = createRoot((dispose) => {
      const [deepseekState, setDeepseekState] = createSignal<UsageStatus>()
      const [kimiState, setKimiState] = createSignal<UsageStatus>()
      const [now, setNow] = createSignal(Date.now())
      const seq: Record<UsageKind, number> = { deepseek: 0, kimi: 0 }

      function setState(kind: UsageKind, value: UsageStatus) {
        if (kind === "deepseek") setDeepseekState(value)
        else setKimiState(value)
      }

      const pending: Record<UsageKind, Promise<UsageStatus | undefined> | undefined> = {
        deepseek: undefined,
        kimi: undefined,
      }
      const retry: Record<UsageKind, { count: number; timer?: ReturnType<typeof setTimeout> }> = {
        deepseek: { count: 0 },
        kimi: { count: 0 },
      }

      function clearRetry(kind: UsageKind) {
        if (retry[kind].timer) clearTimeout(retry[kind].timer)
        retry[kind].timer = undefined
      }

      function scheduleRetry(kind: UsageKind) {
        const r = retry[kind]
        clearRetry(kind)
        const delay = Math.min(30_000, 3_000 * 2 ** Math.min(r.count, 4))
        r.count++
        r.timer = setTimeout(() => {
          r.timer = undefined
          void refresh(kind, false)
        }, delay)
      }

      function applyResult(kind: UsageKind, res?: UsageStatus, thrownError?: string) {
        const prev = kind === "deepseek" ? deepseekState() : kimiState()
        if (thrownError !== undefined) {
          // Keep last known good balance/cost numbers visible; mark stale with warning color.
          setState(kind, { ...prev, kind, updatedAt: prev?.updatedAt ?? 0, error: thrownError })
          scheduleRetry(kind)
          return undefined
        }
        if (!res) return undefined
        if (res.error) {
          setState(kind, {
            ...prev,
            ...res,
            updatedAt: res.updatedAt || prev?.updatedAt || 0,
          })
          scheduleRetry(kind)
          return res
        }
        retry[kind].count = 0
        clearRetry(kind)
        setState(kind, res)
        return res
      }

      async function doRefresh(kind: UsageKind, force: boolean): Promise<UsageStatus | undefined> {
        const model = context.ui.model.current()
        const mySeq = ++seq[kind]
        try {
          const res = (await rpc.get({
            kind,
            providerID: model?.providerID,
            modelID: model?.modelID,
            force,
          })) as unknown as UsageStatus
          if (mySeq === seq[kind] && res && (res.kind === "deepseek" || res.kind === "kimi")) {
            return applyResult(res.kind, res)
          }
          return res
        } catch (err) {
          if (mySeq === seq[kind]) {
            const message = err instanceof Error ? err.message : String(err)
            return applyResult(kind, undefined, message)
          }
        }
        return undefined
      }

      async function refresh(kind: UsageKind, force = false): Promise<UsageStatus | undefined> {
        if (!force && pending[kind]) return pending[kind]
        const p = doRefresh(kind, force).finally(() => {
          if (pending[kind] === p) pending[kind] = undefined
        })
        pending[kind] = p
        return p
      }

      // Refresh immediately on mount and whenever the prompt's selected model changes.
      createEffect(
        on(
          () => {
            const m = context.ui.model.current()
            return `${m?.providerID ?? ""}/${m?.modelID ?? ""}`
          },
          () => {
            const kind = detectKind(context.ui.model.current(), freeKeywords)
            if (isRpcKind(kind)) void refresh(kind, false)
          },
        ),
      )

      const refreshCurrent = () => {
        const kind = detectKind(context.ui.model.current(), freeKeywords)
        if (isRpcKind(kind)) void refresh(kind, false)
      }

      const unsubscribers = [
        context.data.on("session.execution.succeeded", refreshCurrent),
        context.data.on("session.execution.failed", refreshCurrent),
        context.data.on("session.execution.interrupted", refreshCurrent),
        context.data.on("session.model.selected", refreshCurrent),
        context.data.on("credential.switched", refreshCurrent),
        context.data.on("credential.updated", refreshCurrent),
        context.data.on("plugin.updated", refreshCurrent),
      ]

      const pollTimer = setInterval(refreshCurrent, pollIntervalMs)
      const clockTimer = setInterval(() => {
        setNow(Date.now())
        const k = kimiState()
        if (detectKind(context.ui.model.current()) === "kimi" && k?.resetAt && Date.now() >= k.resetAt) {
          void refresh("kimi", true)
        }
      }, 15_000)

      onCleanup(() => {
        for (const unsub of unsubscribers) unsub()
        clearInterval(pollTimer)
        clearInterval(clockTimer)
        clearRetry("deepseek")
        clearRetry("kimi")
      })

      // Component mounted inside slot JSX; its createMemo computations belong to the slot's Solid owner.
      const syncedFamilyMessages = new Set<string>()

      function StatusLine(props: { sessionID?: string }) {
        const kind = createMemo(() => detectKind(context.ui.model.current(), freeKeywords))
        const familyIds = createMemo(() => {
          const id = props.sessionID
          if (!id) return [] as string[]
          return Array.from(new Set([id, ...context.data.session.family(id)]))
        })

        // Make sure child/subagent session messages are loaded for family-wide CNY cost.
        createEffect(() => {
          const mainId = props.sessionID
          for (const id of familyIds()) {
            if (id !== mainId && !syncedFamilyMessages.has(id)) {
              syncedFamilyMessages.add(id)
              void context.data.session.message.sync(id).catch(() => {})
            }
          }
        })

        // Official DeepSeek CNY billing cost computed from actual token breakdown + message time-of-day rates.
        const costCny = createMemo(() => {
          let sum = 0
          for (const id of familyIds()) {
            sum += computeDeepSeekCnyCost(context.data.session.message.list(id))
          }
          return sum
        })

        const muted = theme.text.muted
        const base = theme.text.base

        const percentColor = (p?: number) => {
          if (p === undefined) return base
          if (p >= 90) return theme.text.feedback.error.base
          if (p >= 70) return theme.text.feedback.warning.base
          return base
        }

        const dsState = () => deepseekState()
        const dsHasBalance = () => dsState()?.balance !== undefined
        const dsBalanceText = createMemo(() => {
          const st = dsState()
          if (st?.balance !== undefined) return formatBalance(st.balance, st.currency)
          if (st?.error) {
            const short = st.error.length > 32 ? st.error.slice(0, 32) + "…" : st.error
            return `获取失败 (${short})`
          }
          return "加载中…"
        })
        const dsBalanceColor = createMemo(() => {
          const st = dsState()
          if (st?.balance !== undefined) return st?.error ? theme.text.feedback.warning.base : base
          return st?.error ? theme.text.feedback.error.base : muted
        })

        const kimiS = () => kimiState()
        const barColor = (p?: number) => {
          if (p === undefined || !Number.isFinite(p)) return theme.hue.accent[500]
          if (p >= 90) return theme.text.feedback.error.base
          if (p >= 70) return theme.text.feedback.warning.base
          return theme.hue.accent[500]
        }
        const kimiBarFilled = createMemo(() => filledCells(kimiS()?.currentPercent, barWidth))
        const kimiBarColor = createMemo(() => barColor(kimiS()?.currentPercent))
        const kimiTotalBarFilled = createMemo(() => filledCells(kimiS()?.totalPercent, barWidth))
        const kimiTotalBarColor = createMemo(() => barColor(kimiS()?.totalPercent))
        const kimiResetText = createMemo(() => {
          const st = kimiS()
          if (st?.resetAt && st.resetAt > 0) {
            return `${formatClock(st.resetAt)}（${formatCountdown(st.resetAt, now())}）`
          }
          if (st?.error) {
            const short = st.error.length > 28 ? st.error.slice(0, 28) + "…" : st.error
            return `获取失败 (${short})`
          }
          return "加载中…"
        })

        return (
          <Show when={kind() !== "other"} fallback={null}>
            <Show when={kind() === "free"}>
              <box flexDirection="row" gap={2} flexShrink={0}>
                <text fg={muted} wrapMode="none">
                  Free
                </text>
                <text fg={base} wrapMode="none">
                  本次 $0.00
                </text>
                <text fg={theme.text.feedback.success.base} wrapMode="none">
                  余额 免费额度
                </text>
              </box>
            </Show>
            <Show when={kind() === "deepseek"}>
              <box flexDirection="row" gap={2} flexShrink={0}>
                <text fg={muted} wrapMode="none">
                  DeepSeek
                </text>
                <text fg={base} wrapMode="none">
                  本次 {formatCny(costCny())}
                </text>
                <text fg={dsBalanceColor()} wrapMode="none">
                  余额 {dsBalanceText()}
                </text>
                <Show when={dsHasBalance() && dsState()?.error}>
                  <text fg={theme.text.feedback.warning.base} wrapMode="none">
                    (刷新失败)
                  </text>
                </Show>
              </box>
            </Show>
            <Show when={kind() === "kimi"}>
              <box flexDirection="row" gap={1} flexShrink={0}>
                <text fg={muted} wrapMode="none">
                  Kimi
                </text>
                <text fg={percentColor(kimiS()?.currentPercent)} wrapMode="none">
                  当前 {formatPercent(kimiS()?.currentPercent)}
                </text>
                <text wrapMode="none" flexShrink={0}>
                  <span style={{ fg: kimiBarColor() }}>{"█".repeat(kimiBarFilled())}</span>
                  <span style={{ fg: muted }}>{"░".repeat(barWidth - kimiBarFilled())}</span>
                </text>
                <text fg={percentColor(kimiS()?.totalPercent)} wrapMode="none">
                  总量 {formatPercent(kimiS()?.totalPercent)}
                </text>
                <text wrapMode="none" flexShrink={0}>
                  <span style={{ fg: kimiTotalBarColor() }}>{"█".repeat(kimiTotalBarFilled())}</span>
                  <span style={{ fg: muted }}>{"░".repeat(barWidth - kimiTotalBarFilled())}</span>
                </text>
                <text
                  fg={kimiS()?.error && !kimiS()?.resetAt ? theme.text.feedback.error.base : base}
                  wrapMode="none"
                >
                  重置 {kimiResetText()}
                </text>
              </box>
            </Show>
          </Show>
        )
      }

      return { disposeRoot: dispose, StatusLine, refresh }
    }, getOwner())

    // Register keymap directly in setup so Keymap.Provider context is available.
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "model-usage.refresh",
          title: "刷新模型费用与用量",
          group: "Model Usage",
          palette: true,
          slash: { name: "usage-refresh" },
          enabled: () => isRpcKind(detectKind(context.ui.model.current(), freeKeywords)),
          run: async () => {
            const kind = detectKind(context.ui.model.current(), freeKeywords)
            if (!isRpcKind(kind)) return
            const res = await refresh(kind, true)
            if (!res) {
              context.ui.toast.show({ title: "用量刷新", message: "请求未完成", variant: "warning" })
            } else if (res.error) {
              context.ui.toast.show({ title: "用量刷新失败", message: res.error.slice(0, 200), variant: "error" })
            } else {
              context.ui.toast.show({
                title: kind === "deepseek" ? "DeepSeek 已刷新" : "Kimi 已刷新",
                message:
                  kind === "deepseek"
                    ? `余额 ${formatBalance(res.balance, res.currency)}`
                    : `当前 ${formatPercent(res.currentPercent)}  总量 ${formatPercent(res.totalPercent)}`,
                variant: "success",
              })
            }
          },
        },
      ],
      bindings: [],
    }))

    const claim = {
      [placement]: slot,
      render: (input: { sessionID?: string }) => (
        <box
          width={slot === "session.composer.top" ? "100%" : undefined}
          paddingLeft={slot === "session.composer.top" ? 2 : 0}
          paddingRight={slot === "session.composer.top" ? 2 : 0}
          flexDirection="row"
          flexShrink={0}
        >
          <StatusLine sessionID={input?.sessionID} />
        </box>
      ),
    } as unknown as SlotClaim

    const unregisterSlot = context.ui.slot(claim)

    return () => {
      unregisterSlot()
      disposeRoot()
    }
  },
})
