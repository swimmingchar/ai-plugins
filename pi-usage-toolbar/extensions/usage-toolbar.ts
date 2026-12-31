/**
 * Unified usage toolbar (merges the former context-usage widget).
 *
 * One widget above the editor with a FIXED line order:
 *   1. provider line   kimi-coding: 5h/month quotas + last refresh time
 *                      deepseek:    account balance
 *                      (hidden for other providers, and no network requests are made)
 *   2. context line    context bar + session token totals + session cost (all providers)
 *   3. last request    cost / cache hit / model (dim)
 *
 * The old context-usage extension must stay disabled (context-usage.ts.disabled):
 * two extensions calling setWidget() on separate keys race for the bottom slot,
 * because Pi renders widgets in Map insertion order (last setter wins).
 *
 * Credentials come from Pi's provider auth, the provider's environment variable,
 * or ~/.pi/agent/auth.json (literal value, env var name, or `!command`).
 *
 * Network calls: https://api.kimi.com/coding/v1/usages and
 * https://api.deepseek.com/user/balance only.
 */

import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";

const WIDGET_ID = "usage-toolbar";
const KIMI = "kimi-coding";
const DEEPSEEK = "deepseek";
const KIMI_URL = "https://api.kimi.com/coding/v1/usages";
const DEEPSEEK_URL = "https://api.deepseek.com/user/balance";
const REFRESH_MS = 60 * 1000;
// Event-driven refreshes (turn end etc.) are throttled to this interval.
const MIN_EVENT_REFRESH_MS = 20 * 1000;
const COUNTDOWN_MS = 30 * 1000;
const TIMEOUT_MS = 10_000;
const execFileAsync = promisify(execFile);

interface Quota {
	label: string;
	remainingRatio: number;
	resetAt?: number;
}

interface Snapshot {
	fiveHour?: Quota;
	monthly?: Quota;
	balance?: number;
	currency?: string;
	error?: string;
}

interface UsageLite {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}

interface Totals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	requests: number;
}

interface ModelCost {
	key: string;
	tokens: number;
	cost: number;
}

interface SessionStats {
	totals: Totals;
	perModel: ModelCost[];
	last?: UsageLite;
}

function toNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function toMillis(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function clampRatio(value: number): number {
	return Math.max(0, Math.min(value, 1));
}

/** limits[0].detail carries absolute numbers; usages.* carries used_ratio. */
export function parseKimiSnapshot(payload: unknown): Snapshot {
	const root = toRecord(payload);
	const limits = Array.isArray(root?.limits) ? root.limits : [];
	const first = toRecord(limits[0]);
	const detail = toRecord(first?.detail);
	const window = toRecord(first?.window);
	const snapshot: Snapshot = {};

	const limit = toNumber(detail?.limit);
	const used = toNumber(detail?.used);
	const remaining = toNumber(detail?.remaining);
	const usages = toRecord(root?.usages);
	// usages.limit_5h.used_ratio is authoritative; limits[].detail is a fallback.
	const fiveHourUsage = toRecord(usages?.limit_5h);
	const fiveHourUsedRatio = toNumber(fiveHourUsage?.used_ratio);
	const minutes = toNumber(window?.duration);
	const isMinutes = window?.timeUnit === "TIME_UNIT_MINUTE";
	const fiveHourLabel = isMinutes && minutes ? `${Math.round(minutes / 60)}h` : "5h";

	if (fiveHourUsedRatio !== undefined) {
		snapshot.fiveHour = {
			label: fiveHourLabel,
			remainingRatio: clampRatio(1 - fiveHourUsedRatio),
			resetAt: toMillis(fiveHourUsage?.reset_time) ?? toMillis(detail?.resetTime),
		};
	} else if (limit !== undefined && limit > 0 && remaining !== undefined) {
		snapshot.fiveHour = {
			label: fiveHourLabel,
			remainingRatio: clampRatio(remaining / limit),
			resetAt: toMillis(detail?.resetTime),
		};
	} else if (limit !== undefined && limit > 0 && used !== undefined) {
		snapshot.fiveHour = {
			label: fiveHourLabel,
			remainingRatio: clampRatio((limit - used) / limit),
			resetAt: toMillis(detail?.resetTime),
		};
	}

	const monthly = toRecord(usages?.limit_month_total) ?? toRecord(usages?.limit_month_code);
	const usedRatio = toNumber(monthly?.used_ratio);
	if (usedRatio !== undefined) {
		snapshot.monthly = {
			label: "month",
			remainingRatio: clampRatio(1 - usedRatio),
			resetAt: toMillis(monthly?.reset_time),
		};
	}
	return snapshot;
}

export function parseDeepSeekBalance(payload: unknown): Snapshot {
	const root = toRecord(payload);
	const infos = Array.isArray(root?.balance_infos) ? root.balance_infos : [];
	const preferred =
		infos.map(toRecord).find((info) => info?.currency === "CNY") ?? toRecord(infos[0]);
	const balance = toNumber(preferred?.total_balance) ?? toNumber(preferred?.topped_up_balance);
	if (balance === undefined) throw new Error("DeepSeek response contains no balance");
	return { balance, currency: typeof preferred?.currency === "string" ? preferred.currency : "CNY" };
}

export function formatCountdown(resetAt: number | undefined, now: number): string | undefined {
	if (!resetAt) return undefined;
	const ms = resetAt - now;
	if (ms <= 0) return undefined;
	const totalMinutes = Math.floor(ms / 60_000);
	const days = Math.floor(totalMinutes / 1440);
	const hours = Math.floor((totalMinutes % 1440) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
	if (hours > 0) return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
	return `${minutes}m`;
}

export function formatBar(ratio: number, width = 10): string {
	const filled = Math.round(clampRatio(ratio) * width);
	return `[${"#".repeat(filled)}${"-".repeat(width - filled)}]`;
}

export function formatQuota(quota: Quota, now: number): string {
	const percentage = Math.round(clampRatio(quota.remainingRatio) * 100);
	const countdown = formatCountdown(quota.resetAt, now);
	const suffix = countdown ? ` ${countdown}` : "";
	if (percentage === 0) return `${quota.label} ${formatBar(0)} 已用尽${suffix}`;
	return `${quota.label} ${formatBar(quota.remainingRatio)} ${percentage}%${suffix}`;
}

export function formatMoney(value: number): string {
	if (value === 0) return "$0";
	if (value < 0.01) return `$${value.toFixed(4)}`;
	if (value < 1) return `$${value.toFixed(3)}`;
	return `$${value.toFixed(2)}`;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

function colorFor(ratio: number): "error" | "warning" | "success" {
	if (ratio <= 0.2) return "error";
	if (ratio <= 0.5) return "warning";
	return "success";
}

function usageOf(entry: Record<string, unknown>): { usage?: UsageLite; key?: string } {
	if (entry.type === "message") {
		const message = toRecord(entry.message);
		const usage = toRecord(message?.usage) as UsageLite | undefined;
		if (message?.role === "assistant") {
			return { usage, key: `${message.provider}/${message.responseModel ?? message.model}` };
		}
		if (message?.role === "toolResult" && usage) return { usage, key: "tools/summaries" };
		return {};
	}
	if (entry.type === "usage") {
		return { usage: toRecord(entry.usage) as UsageLite | undefined, key: `${entry.provider}/${entry.model}` };
	}
	if (entry.type === "compaction" || entry.type === "branch_summary") {
		return { usage: toRecord(entry.usage) as UsageLite | undefined, key: "tools/summaries" };
	}
	return {};
}

/** Aggregate this branch's tokens, cost, per-model breakdown, and last request usage. */
export function collectSession(entries: readonly unknown[]): SessionStats {
	const totals: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, requests: 0 };
	const byKey = new Map<string, ModelCost>();
	let last: UsageLite | undefined;

	for (const raw of entries) {
		const entry = toRecord(raw);
		if (!entry) continue;
		const { usage, key } = usageOf(entry);
		if (!usage || !key) continue;
		totals.input += toNumber(usage.input) ?? 0;
		totals.output += toNumber(usage.output) ?? 0;
		totals.cacheRead += toNumber(usage.cacheRead) ?? 0;
		totals.cacheWrite += toNumber(usage.cacheWrite) ?? 0;
		totals.cost += toNumber(toRecord(usage.cost)?.total) ?? 0;
		totals.requests += 1;
		last = usage;

		const bucket = byKey.get(key) ?? { key, tokens: 0, cost: 0 };
		bucket.tokens +=
			(toNumber(usage.input) ?? 0) + (toNumber(usage.output) ?? 0) +
			(toNumber(usage.cacheRead) ?? 0) + (toNumber(usage.cacheWrite) ?? 0);
		bucket.cost += toNumber(toRecord(usage.cost)?.total) ?? 0;
		byKey.set(key, bucket);
	}

	const perModel = Array.from(byKey.values())
		.filter((item) => item.cost > 0 || item.tokens > 0)
		.sort((a, b) => b.cost - a.cost);
	return { totals, perModel, last };
}

async function readFileKey(provider: string): Promise<string | undefined> {
	try {
		const raw = JSON.parse(await readFile(join(homedir(), ".pi", "agent", "auth.json"), "utf8")) as unknown;
		const credential = toRecord(toRecord(raw)?.[provider]);
		const key = credential?.key;
		if (typeof key !== "string" || !key) return undefined;
		if (key.startsWith("!")) {
			const { stdout } = await execFileAsync("sh", ["-c", key.slice(1)], { timeout: TIMEOUT_MS });
			const resolved = stdout.trim();
			return resolved || undefined;
		}
		const fromEnv = process.env[key];
		return fromEnv && fromEnv !== key ? fromEnv : key;
	} catch {
		return undefined;
	}
}

async function resolveKey(ctx: ExtensionContext, provider: string): Promise<string | undefined> {
	try {
		const auth = await ctx.modelRegistry.getProviderAuth(provider);
		const key = auth?.auth.apiKey;
		if (key) return key;
	} catch {
		// fall through to environment and auth.json
	}
	const envName = provider === KIMI ? "KIMI_API_KEY" : "DEEPSEEK_API_KEY";
	return process.env[envName] || readFileKey(provider);
}

export default function usageToolbar(pi: ExtensionAPI) {
	let enabled = true;
	let snapshot: Snapshot = {};
	let snapshotProvider: string | undefined;
	let refreshTimer: ReturnType<typeof setInterval> | undefined;
	let countdownTimer: ReturnType<typeof setInterval> | undefined;
	let inFlight: Promise<void> | undefined;
	let lastFetchAt = 0;
	let lastFetchedProvider: string | undefined;

	const providerOf = (ctx: ExtensionContext): string | undefined =>
		ctx.model?.provider === KIMI || ctx.model?.provider === DEEPSEEK ? ctx.model.provider : undefined;

	const stopTimers = () => {
		if (refreshTimer) clearInterval(refreshTimer);
		if (countdownTimer) clearInterval(countdownTimer);
		refreshTimer = undefined;
		countdownTimer = undefined;
	};

	/** Line 1: provider usage. Undefined for other providers (no widget, no requests). */
	const providerLine = (ctx: ExtensionContext, now: number): string[] => {
		const provider = providerOf(ctx);
		const theme = ctx.ui.theme;
		if (provider === KIMI) {
			const segments: string[] = [];
			let resetDue = false;
			for (const quota of [snapshot.fiveHour, snapshot.monthly]) {
				if (!quota) continue;
				// A passed reset time means the cached ratio is no longer trustworthy.
				if (quota.resetAt && quota.resetAt <= now) resetDue = true;
				segments.push(theme.fg(colorFor(quota.remainingRatio), formatQuota(quota, now)));
			}
			if (resetDue) void refresh(ctx);
			const clock = (value: number) =>
				new Date(value).toLocaleTimeString("zh-CN", { hour12: false });
			const ageMinutes = lastFetchAt ? Math.floor((now - lastFetchAt) / 60_000) : undefined;
			const refreshInfo = lastFetchAt
				? theme.fg("dim", `⟳ ${clock(lastFetchAt)}${ageMinutes && ageMinutes >= 2 ? ` (${ageMinutes}分钟前)` : ""} · 每${Math.round(REFRESH_MS / 60_000)}分钟`)
				: theme.fg("dim", "⟳ 尚未刷新");
			const line = segments.length > 0
				? `${theme.fg("accent", "Kimi")} ${segments.join("   ")}  ${refreshInfo}`
				: theme.fg("dim", "Kimi usage: loading…");
			const lines = [line];
			if (snapshot.error) lines.push(theme.fg("error", `Kimi: ${snapshot.error}（显示的是上次成功数据）`));
			return lines;
		}
		if (provider === DEEPSEEK) {
			const balanceText = snapshot.balance === undefined
				? theme.fg("dim", "…")
				: theme.fg("success", `¥${snapshot.balance.toFixed(2)}`);
			const lines = [`${theme.fg("accent", "DeepSeek")} ${theme.fg("muted", "balance")} ${balanceText}`];
			if (snapshot.error) lines.push(theme.fg("error", `DeepSeek: ${snapshot.error}`));
			return lines;
		}
		return [];
	};

	/** Line 2: context occupancy + session totals (local data, any provider). */
	const contextLine = (ctx: ExtensionContext): string => {
		const theme = ctx.ui.theme;
		const usage = ctx.getContextUsage();
		const { totals } = collectSession(ctx.sessionManager.getBranch());

		const barWidth = 14;
		const percent = usage?.percent ?? null;
		let bar: string;
		if (percent !== null) {
			const filled = Math.round((Math.min(100, Math.max(0, percent)) / 100) * barWidth);
			const color = percent > 90 ? "error" : percent > 70 ? "warning" : "success";
			bar = theme.fg(color, "█".repeat(filled)) + theme.fg("dim", "░".repeat(Math.max(0, barWidth - filled)));
		} else {
			bar = theme.fg("dim", "░".repeat(barWidth));
		}
		const window = usage?.contextWindow ?? 0;
		const ctxText = percent === null
			? `?/${formatTokens(window)}`
			: `${formatTokens(usage?.tokens ?? 0)}/${formatTokens(window)} ${percent.toFixed(1)}%`;
		const ctxColor = percent === null ? "dim" : percent > 90 ? "error" : percent > 70 ? "warning" : "text";

		const parts = [
			`${theme.fg("muted", "ctx")} ${bar} ${theme.fg(ctxColor, ctxText)}`,
			theme.fg(
				"dim",
				`↑${formatTokens(totals.input)} ↓${formatTokens(totals.output)}` +
					(totals.cacheRead ? ` R${formatTokens(totals.cacheRead)}` : "") +
					(totals.cacheWrite ? ` W${formatTokens(totals.cacheWrite)}` : ""),
			),
			`${theme.fg("muted", "cost")} ${theme.fg("success", formatMoney(totals.cost))}`,
		];
		if (totals.requests > 0) parts.push(theme.fg("dim", `${totals.requests} req`));
		return parts.join(theme.fg("dim", " │ "));
	};

	/** Line 3: last request cost / cache hit / model (dim). */
	const lastRequestLine = (ctx: ExtensionContext): string | undefined => {
		const { last } = collectSession(ctx.sessionManager.getBranch());
		if (!last) return undefined;
		const theme = ctx.ui.theme;
		const promptTokens = (toNumber(last.input) ?? 0) + (toNumber(last.cacheRead) ?? 0) + (toNumber(last.cacheWrite) ?? 0);
		const hit = promptTokens > 0 ? ((toNumber(last.cacheRead) ?? 0) / promptTokens) * 100 : undefined;
		return [
			theme.fg("dim", `last ${formatMoney(toNumber(toRecord(last.cost)?.total) ?? 0)}`),
			hit !== undefined ? theme.fg("dim", `cache hit ${hit.toFixed(1)}%`) : "",
			theme.fg("dim", `${ctx.model?.id ?? "no-model"}`),
		].filter(Boolean).join(theme.fg("dim", " │ "));
	};

	const render = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		if (!enabled) {
			ctx.ui.setWidget(WIDGET_ID, undefined);
			return;
		}
		// Fixed order: provider line(s) first, then context, then last request.
		const lines = [
			...providerLine(ctx, Date.now()),
			contextLine(ctx),
		];
		const last = lastRequestLine(ctx);
		if (last) lines.push(last);
		ctx.ui.setWidget(WIDGET_ID, lines);
	};

	const refresh = (ctx: ExtensionContext, options: { force?: boolean } = {}): Promise<void> => {
		const provider = providerOf(ctx);
		if (!provider) {
			snapshot = {};
			snapshotProvider = undefined;
			return Promise.resolve();
		}
		if (snapshotProvider !== provider) {
			snapshot = {};
			snapshotProvider = provider;
		}
		// Throttle event-driven refreshes so turn/message events cannot spam the API.
		const now = Date.now();
		const sameProvider = lastFetchedProvider === provider;
		if (!options.force && sameProvider && now - lastFetchAt < MIN_EVENT_REFRESH_MS) {
			return inFlight ?? Promise.resolve();
		}
		if (!inFlight) {
			inFlight = (async () => {
				try {
					const key = await resolveKey(ctx, provider);
					if (!key) {
						snapshot = { error: `no ${provider} credentials` };
						render(ctx);
						return;
					}
					const url = provider === KIMI ? process.env.KIMI_CODE_BASE_URL || KIMI_URL : DEEPSEEK_URL;
					const response = await fetch(url, {
						headers: {
							Accept: "application/json",
							Authorization: `Bearer ${key}`,
							"User-Agent": "pi-usage-toolbar/1.1",
						},
						signal: AbortSignal.timeout(TIMEOUT_MS),
					});
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					const payload = await response.json();
					snapshot = provider === KIMI ? parseKimiSnapshot(payload) : parseDeepSeekBalance(payload);
					lastFetchAt = Date.now();
					lastFetchedProvider = provider;
				} catch (error) {
					snapshot = { ...snapshot, error: error instanceof Error ? error.message : String(error) };
				}
				render(ctx);
			})().finally(() => {
				inFlight = undefined;
			});
		}
		return inFlight;
	};

	const start = (ctx: ExtensionContext) => {
		stopTimers();
		void refresh(ctx, { force: true });
		if (providerOf(ctx)) {
			refreshTimer = setInterval(() => void refresh(ctx, { force: true }), REFRESH_MS);
			countdownTimer = setInterval(() => render(ctx), COUNTDOWN_MS);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		enabled = true;
		start(ctx);
		render(ctx);
	});

	pi.on("model_select", (_event, ctx) => {
		if (!ctx.hasUI) return;
		snapshot = {};
		snapshotProvider = undefined;
		start(ctx);
		render(ctx);
	});

	// Cost/context change per message: repaint locally, refresh quota at most once per window.
	for (const event of ["turn_start", "message_end", "turn_end", "agent_end", "session_compact"] as const) {
		pi.on(event, (_event, ctx) => {
			if (!ctx.hasUI) return;
			render(ctx);
			void refresh(ctx);
		});
	}

	pi.on("session_shutdown", (_event, ctx) => {
		stopTimers();
		if (ctx.hasUI) ctx.ui.setWidget(WIDGET_ID, undefined);
	});

	pi.registerCommand("usage-toolbar", {
		description: "Toggle the usage toolbar (provider quotas + context/cost bar)",
		handler: async (_args, ctx) => {
			enabled = !enabled;
			if (!enabled) stopTimers();
			else start(ctx);
			render(ctx);
			ctx.ui.notify(enabled ? "用量工具栏已开启" : "用量工具栏已关闭", "info");
		},
	});

	pi.registerCommand("usage", {
		description: "上下文占用与会话费用明细（/usage toggle 开关工具栏）",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "toggle" || arg === "on" || arg === "off") {
				enabled = arg === "toggle" ? !enabled : arg === "on";
				if (!enabled) stopTimers();
				else start(ctx);
				render(ctx);
				ctx.ui.notify(enabled ? "用量工具栏已显示" : "用量工具栏已隐藏", "info");
				return;
			}

			const theme = ctx.ui.theme;
			const usage = ctx.getContextUsage();
			const { totals, perModel } = collectSession(ctx.sessionManager.getBranch());
			const lines: string[] = [];

			lines.push(theme.bold(theme.fg("accent", "Context")));
			if (usage && usage.percent !== null) {
				lines.push(
					`  ${theme.fg("text", `${formatTokens(usage.tokens ?? 0)} / ${formatTokens(usage.contextWindow)}`)}` +
					`  ${theme.fg(usage.percent > 90 ? "error" : usage.percent > 70 ? "warning" : "success", `${usage.percent.toFixed(1)}%`)}`,
				);
			} else {
				lines.push(`  ${theme.fg("dim", "未知（等待下一次模型响应）")}`);
			}

			lines.push("");
			lines.push(theme.bold(theme.fg("accent", "Session totals")));
			lines.push(`  input        ${formatTokens(totals.input)}`);
			lines.push(`  output       ${formatTokens(totals.output)}`);
			lines.push(`  cache read   ${formatTokens(totals.cacheRead)}`);
			lines.push(`  cache write  ${formatTokens(totals.cacheWrite)}`);
			lines.push(`  requests     ${totals.requests}`);
			lines.push(`  cost         ${theme.fg("success", formatMoney(totals.cost))}`);

			const provider = providerOf(ctx);
			if (provider === KIMI) {
				const now = Date.now();
				lines.push("");
				lines.push(theme.bold(theme.fg("accent", "Kimi quotas")));
				for (const quota of [snapshot.fiveHour, snapshot.monthly]) {
					if (!quota) continue;
					const countdown = formatCountdown(quota.resetAt, now);
					lines.push(`  ${quota.label.padEnd(6)} ${Math.round(quota.remainingRatio * 100)}% remaining${countdown ? `, in ${countdown}` : ""}`);
				}
				if (lastFetchAt) lines.push(`  ${theme.fg("dim", `刷新于 ${new Date(lastFetchAt).toLocaleTimeString("zh-CN", { hour12: false })}`)}`);
			} else if (provider === DEEPSEEK) {
				lines.push("");
				lines.push(theme.bold(theme.fg("accent", "DeepSeek")));
				lines.push(`  balance      ${snapshot.balance === undefined ? "未知" : `¥${snapshot.balance.toFixed(2)}`}`);
			}
			if (snapshot.error) lines.push(`  ${theme.fg("error", snapshot.error)}`);

			if (perModel.length > 0) {
				lines.push("");
				lines.push(theme.bold(theme.fg("accent", "Cost by model")));
				for (const entry of perModel) {
					lines.push(
						`  ${entry.key.padEnd(34)} ${formatTokens(entry.tokens).padStart(8)}  ${theme.fg("success", formatMoney(entry.cost))}`,
					);
				}
			}

			lines.push("");
			lines.push(theme.fg("dim", "提示：/usage toggle 可切换编辑器上方的实时状态条"));
			pi.appendEntry("usage-report", { lines });
		},
	});

	pi.registerEntryRenderer("usage-report", (entry, _options, theme) => {
		const lines = ((entry.data as { lines?: string[] } | undefined)?.lines ?? []).filter(
			(line) => line !== undefined,
		);
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		for (const line of lines) {
			box.addChild(new Text(line, 0, 0));
		}
		return box;
	});

	const detail = async (ctx: ExtensionContext) => {
		await refresh(ctx);
		const provider = providerOf(ctx);
		const lines: string[] = [];
		if (provider === KIMI) {
			const now = Date.now();
			for (const quota of [snapshot.fiveHour, snapshot.monthly]) {
				if (!quota) continue;
				const countdown = formatCountdown(quota.resetAt, now);
				lines.push(
					`${quota.label}: ${Math.round(quota.remainingRatio * 100)}% remaining${countdown ? `, in ${countdown}` : ""}`,
				);
			}
			if (lastFetchAt) {
				lines.push(`刷新时间: ${new Date(lastFetchAt).toLocaleString("zh-CN", { hour12: false })}`);
				lines.push(`下次自动刷新: ${new Date(lastFetchAt + REFRESH_MS).toLocaleTimeString("zh-CN", { hour12: false })}`);
			}
		} else if (provider === DEEPSEEK) {
			const { totals } = collectSession(ctx.sessionManager.getBranch());
			lines.push(`余额: ${snapshot.balance === undefined ? "未知" : `¥${snapshot.balance.toFixed(2)}`}`);
			lines.push(`本次对话花费: ${formatMoney(totals.cost)}（${totals.requests} 次请求）`);
		} else {
			lines.push("当前 provider 不显示用量");
		}
		if (snapshot.error) lines.push(`Error: ${snapshot.error}`);
		ctx.ui.notify(lines.join("\n"), snapshot.error ? "warning" : "info");
	};

	pi.registerCommand("usage-detail", {
		description: "Show current provider usage details",
		handler: async (_args, ctx) => detail(ctx),
	});
	pi.registerCommand("kimi-usage", {
		description: "Show current provider usage details",
		handler: async (_args, ctx) => detail(ctx),
	});
}
