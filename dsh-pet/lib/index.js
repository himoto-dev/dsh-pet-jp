import { appendFileSync, closeSync, createReadStream, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve, sep, win32 } from "node:path";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { BlockAssembler, ReasoningEffortId, createAssistantMessage, createUserMessage } from "@deepseek-ai/dsh-llm";

//#region src/host/dsh-home.ts
/** 插件在 DSH 主目录下的固定子目录名。 */
const PET_DATA_DIR_NAME = "dsh-pet";
function dshHomeDir() {
	const userProfile = process.env.USERPROFILE || process.env.HOME || "";
	return process.env.DSH_HOME || join(userProfile, ".dsh");
}
function petDataDir(home, localDir) {
	return localDir ?? join(home, PET_DATA_DIR_NAME);
}

//#endregion
//#region src/host/pet-data-location.ts
const DATA_DIR_ENV = "DSH_PET_DATA_DIR";
function currentPetDataDir(home) {
	return process.env[DATA_DIR_ENV] || petDataDir(home);
}

//#endregion
//#region src/host/balance/types.ts
const DEFAULT_BALANCE_TIMEOUT_MS = 2e4;
/** provider id 的形状：kebab-case，避免配置里出现空白、斜杠这类需要转义的形态。 */
const PROVIDER_ID_PATTERN$3 = /^[a-z0-9][a-z0-9-]*$/;
/** 非空字符串：`trim` 之后仍有内容。 */
function isFilledString$2(value) {
	return typeof value === "string" && value.trim().length > 0;
}
function validateBalanceProvider(def) {
	if (!def || typeof def !== "object") throw new TypeError("残高プロバイダーの定義はオブジェクトである必要があります");
	const provider = def;
	if (typeof provider.id !== "string" || !PROVIDER_ID_PATTERN$3.test(provider.id)) throw new TypeError(`プロバイダー ID は小文字のケバブケースで指定してください（受信値: ${JSON.stringify(provider.id)}）`);
	if (!isFilledString$2(provider.name)) throw new TypeError(`プロバイダー ${provider.id} の name は空でない文字列である必要があります`);
	if (typeof provider.fetch !== "function") throw new TypeError(`プロバイダー ${provider.id} の fetch は関数である必要があります`);
	const credential = provider.credential;
	if (credential !== void 0) {
		if (!credential || typeof credential !== "object") throw new TypeError(`プロバイダー ${provider.id} の credential はオブジェクトである必要があります`);
		const spec = credential;
		if (spec.mode === "ref") {
			if (!isFilledString$2(spec.ref)) throw new TypeError(`プロバイダー ${provider.id} の credential.ref は空でない文字列である必要があります`);
		} else if (spec.mode !== "none") throw new TypeError(`プロバイダー ${provider.id} の credential.mode は ref または none で指定してください（受信値: ${JSON.stringify(spec.mode)}）`);
	}
	const timeoutMs = provider.timeoutMs;
	if (timeoutMs !== void 0 && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw new TypeError(`プロバイダー ${provider.id} の timeoutMs は正の有限数である必要があります（受信値: ${JSON.stringify(timeoutMs)}）`);
}

//#endregion
//#region src/host/balance/registry.ts
/** 已注册的服务商：provider id → 定义；Map 的插入顺序就是对外顺序。 */
const providers$3 = new Map();
function registerBalanceProvider(def) {
	validateBalanceProvider(def);
	if (providers$3.has(def.id)) throw new TypeError(`プロバイダー ID はすでに登録されています: ${def.id}`);
	providers$3.set(def.id, def);
	return () => {
		if (providers$3.get(def.id) === def) providers$3.delete(def.id);
	};
}
function resolveBalanceProvider(provider) {
	return providers$3.get(provider);
}
function listBalanceProviders() {
	return { providers: [...providers$3.values()].map((provider) => ({
		id: provider.id,
		name: provider.name
	})) };
}

//#endregion
//#region src/host/balance/deepseek-common.ts
const DEEPSEEK_FULL_BALANCE = {
	CNY: "20",
	USD: "5"
};
function deepseekFullBalance(currency) {
	return DEEPSEEK_FULL_BALANCE[currency];
}
function deepseekPricingTier(now = new Date()) {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: "Asia/Shanghai",
		weekday: "short",
		hour: "2-digit",
		hourCycle: "h23"
	}).formatToParts(now);
	const pick = (type) => parts.find((p) => p.type === type)?.value;
	const weekday = pick("weekday");
	const hour = Number(pick("hour"));
	if (weekday === "Sat" || weekday === "Sun") return "idle";
	return hour >= 9 && hour < 12 || hour >= 14 && hour < 18 ? "peak" : "idle";
}

//#endregion
//#region src/host/balance/internal.ts
/**
* 余额取数的内部工具（host 半侧）：网络策略、响应校验与金额处理。
*
* 只给 ./providers/* 使用，不含服务商知识，也不负责注册与路由。
* 统一 20s 超时加 3 次重试：目标端点多为境外，实测会间歇性超时。
* 依赖全局 fetch；始终成立：必填字段缺失或非法一律抛错，绝不静默当 0。
*
* @module dsh-pet/src/host/balance/internal
*/
/** 单次抓取超时（ms）。 */
const FETCH_TIMEOUT_MS = 2e4;
/** 单次抓取失败后的重试次数。 */
const RETRIES$1 = 3;
/** 两次重试之间的间隔（ms）。 */
const RETRY_DELAY_MS$1 = 800;
const QUERY_BUDGET_MS = FETCH_TIMEOUT_MS * (RETRIES$1 + 1) + RETRY_DELAY_MS$1 * RETRIES$1 + 1e3;
/** 发起一次带超时的 fetch；失败抛错，是否重试由调用方决定。 */
async function fetchOnce$1(url, key) {
	return fetch(url, {
		headers: {
			Authorization: "Bearer " + key,
			"User-Agent": "dsh-pet-balance"
		},
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
	});
}
async function fetchWithRetry(url, key) {
	let last;
	for (let i = 0; i <= RETRIES$1; i++) try {
		return await fetchOnce$1(url, key);
	} catch (e) {
		last = e;
		if (i < RETRIES$1) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS$1));
	}
	throw last instanceof Error ? last : new Error(String(last));
}
function num(value, what) {
	const n = Number(value);
	if (!Number.isFinite(n)) throw new Error("dsh-pet: 残高データの項目が不正です: " + what);
	return n;
}
function str$1(value, what) {
	if (typeof value !== "string" || value.length === 0) throw new Error("dsh-pet: 残高データの項目が不正です: " + what);
	return value;
}
function looseNum(value) {
	if (value === void 0 || value === null || value === "") return void 0;
	const n = Number(value);
	return Number.isFinite(n) ? n : void 0;
}
function obj(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
/**
* 归一重置时间：字符串原样返回，数字时间戳自动识别秒/毫秒。
* 0、负数与非法值返回 undefined —— 报文里空闲窗口的 resetAt: 0 是占位，不是 1970 年。
*/
function resetTime(value) {
	if (typeof value === "string") return value.length > 0 ? value : void 0;
	const n = looseNum(value);
	if (n === void 0 || n <= 0) return void 0;
	const ms = n < 1e12 ? n * 1e3 : n;
	const d = new Date(ms);
	return Number.isNaN(d.getTime()) ? void 0 : d.toISOString();
}
function readWindow(value) {
	const w = obj(value);
	if (!w) return void 0;
	const used = looseNum(w.used);
	const cap = looseNum(w.cap);
	if (used === void 0 || cap === void 0 || cap <= 0) return void 0;
	return {
		percent: Math.max(0, used / cap * 100),
		capUsd: cap,
		resetsAt: resetTime(w.resetAt)
	};
}
function queryString(params) {
	const pairs = Object.entries(params).filter(([, v]) => v !== void 0);
	return pairs.length > 0 ? "?" + pairs.map(([k, v]) => k + "=" + encodeURIComponent(v)).join("&") : "";
}
function money(value, what) {
	const raw = str$1(value, what);
	const n = Number(raw);
	if (!Number.isFinite(n)) throw new Error("dsh-pet: アカウント残高の金額が不正です: " + what);
	return n.toFixed(2);
}
function sumMoney(a, b) {
	return ((Math.round(Number(a) * 100) + Math.round(Number(b) * 100)) / 100).toFixed(2);
}

//#endregion
//#region src/host/balance/providers/deepseek-account.ts
const DEEPSEEK_ACCOUNT_PROVIDER_ID = "deepseek-account";
function parseAccountBalance(snapshot, provider) {
	if (!snapshot) throw new Error("dsh-pet: アカウントにログインしていません（deepseek-account）");
	if (snapshot.status !== "ready") throw new Error("dsh-pet: アカウント残高の取得に失敗しました");
	const wallets = Array.isArray(snapshot.value) ? snapshot.value : [];
	if (wallets.length === 0) throw new Error("dsh-pet: アカウントにチャージ残高がありません");
	const candidates = wallets.map((w) => obj(w)).filter((w) => w !== void 0);
	if (candidates.length === 0) throw new Error("dsh-pet: アカウントのウォレット形式が不正です");
	const toppedUpBy = new Map();
	for (const w of candidates) {
		const currency = typeof w.currency === "string" && w.currency.length > 0 ? w.currency : "CNY";
		const amount = money(w.balance, "balance");
		const prev = toppedUpBy.get(currency);
		toppedUpBy.set(currency, prev === void 0 ? amount : sumMoney(prev, amount));
	}
	const grantedBy = new Map();
	for (const raw of Array.isArray(snapshot.bonusWallets) ? snapshot.bonusWallets : []) {
		const w = obj(raw);
		if (!w || typeof w.currency !== "string" || w.currency.length === 0) continue;
		const amount = money(w.balance, "bonus balance");
		const prev = grantedBy.get(w.currency);
		grantedBy.set(w.currency, prev === void 0 ? amount : sumMoney(prev, amount));
	}
	for (const currency of grantedBy.keys()) if (!toppedUpBy.has(currency)) toppedUpBy.set(currency, "0.00");
	const walletsOut = [...toppedUpBy.entries()].map(([currency, toppedUp]) => {
		const granted = grantedBy.get(currency) ?? "0.00";
		const fullBalance = deepseekFullBalance(currency);
		return {
			currency,
			total: sumMoney(granted, toppedUp),
			granted,
			toppedUp,
			...fullBalance === void 0 ? {} : { fullBalance }
		};
	});
	return {
		ok: true,
		provider,
		shape: "money",
		data: {
			wallets: walletsOut,
			tier: deepseekPricingTier()
		}
	};
}
const deepseekAccount = {
	id: DEEPSEEK_ACCOUNT_PROVIDER_ID,
	name: "DSH アカウント",
	credential: { mode: "none" },
	async fetch({ provider, resolveAccount }) {
		if (!resolveAccount) throw new Error("dsh-pet: アカウントサービスがありません（" + provider + "）");
		return parseAccountBalance(await resolveAccount(), provider);
	}
};
function ensureDeepseekAccountProvider() {
	if (resolveBalanceProvider(DEEPSEEK_ACCOUNT_PROVIDER_ID)) return;
	registerBalanceProvider(deepseekAccount);
}

//#endregion
//#region src/host/balance/providers/commandcode.ts
const COMMANDCODE_PROVIDER_ID = "commandcode";
/** 控制面基址（/alpha/* 固定在根域名）。 */
const API_BASE = "https://api.commandcode.ai";
/** 滚动窗的展示名：本服务商的 5h 窗口即 windowLimits.fiveHour。 */
const ROLLING_LABEL$1 = "5h";
/** 抓一次 JSON，HTTP 非 2xx 抛错；label 是接口路径，只用于错误信息。 */
async function fetchJson$1(url, key, label) {
	const res = await fetchWithRetry(url, key);
	if (!res.ok) throw new Error("commandcode " + label + " が HTTP " + res.status + " を返しました");
	return await res.json();
}
/**
* 从 usage 响应读区间用量（本期累计）；五个字段齐全才返回，缺一个即视为没有这项数据。
*
* 这些字段来自批量聚合（窗口百分比才是实时的），所以宁可整页不出，也不拿半份数字拼一张会漂的卡片。
*/
function readUsage(summary) {
	const totalTokens = looseNum(summary?.totalTokens);
	const inputTokens = looseNum(summary?.totalTokensIn);
	const outputTokens = looseNum(summary?.totalTokensOut);
	const requests = looseNum(summary?.totalCount);
	const spentUsd = looseNum(summary?.totalCost);
	if (totalTokens === void 0 || inputTokens === void 0 || outputTokens === void 0 || requests === void 0 || spentUsd === void 0) return void 0;
	return {
		totalTokens,
		inputTokens,
		outputTokens,
		requests,
		spentUsd
	};
}
function parseCommandCode(creditsBody, subscriptionBody, summaryBody, provider) {
	const root = obj(creditsBody);
	const credits = obj(root?.credits);
	if (!credits) throw new Error("dsh-pet: commandcode のレスポンスに credits がありません");
	const creditFields = [
		credits.monthlyCredits,
		credits.purchasedCredits,
		credits.freeCredits
	];
	if (creditFields.every((v) => looseNum(v) === void 0)) throw new Error("dsh-pet: commandcode の credits レスポンスに利用枠フィールドがありません");
	const remaining = creditFields.reduce((sum, v) => sum + Math.max(0, looseNum(v) ?? 0), 0);
	const summary = obj(summaryBody);
	const spentRaw = summary?.totalCost;
	if (spentRaw === void 0 || spentRaw === null) throw new Error("dsh-pet: commandcode の usage レスポンスに totalCost がありません");
	const spent = Math.max(0, num(spentRaw, "totalCost"));
	const pool = spent + remaining;
	const data = { monthly: pool > 0 ? spent / pool * 100 : 0 };
	if (pool > 0) data.monthlyCapUsd = pool;
	const usage = readUsage(summary);
	if (usage) data.usage = usage;
	const subscription = obj(obj(subscriptionBody)?.data);
	const periodEnd = subscription?.currentPeriodEnd;
	if (typeof periodEnd === "string" && periodEnd.length > 0) data.monthlyResetsAt = periodEnd;
	const limits = obj(root?.windowLimits) ?? obj(credits.windowLimits);
	if (limits?.limited === true) {
		const fiveHour = readWindow(limits.fiveHour);
		if (fiveHour) {
			data.rolling = fiveHour.percent;
			data.rollingCapUsd = fiveHour.capUsd;
			data.rollingLabel = ROLLING_LABEL$1;
			if (fiveHour.resetsAt) data.rollingResetsAt = fiveHour.resetsAt;
		}
		const weekly = readWindow(limits.weekly);
		if (weekly) {
			data.weekly = weekly.percent;
			data.weeklyCapUsd = weekly.capUsd;
			if (weekly.resetsAt) data.weeklyResetsAt = weekly.resetsAt;
		}
	}
	return {
		ok: true,
		provider,
		shape: "windows",
		data
	};
}
const commandCode = {
	id: COMMANDCODE_PROVIDER_ID,
	name: "commandcode",
	credential: {
		mode: "ref",
		ref: "COMMANDCODE_API_KEY"
	},
	timeoutMs: QUERY_BUDGET_MS,
	async fetch({ key, provider }) {
		const whoami = obj(await fetchJson$1(API_BASE + "/alpha/whoami" + queryString({ limits: "1" }), key, "/alpha/whoami"));
		const org = obj(whoami?.org);
		const orgId = typeof org?.id === "string" && org.id.length > 0 ? org.id : void 0;
		const credits = await fetchJson$1(API_BASE + "/alpha/billing/credits" + queryString({ orgId }), key, "/alpha/billing/credits");
		let subscription;
		try {
			subscription = await fetchJson$1(API_BASE + "/alpha/billing/subscriptions" + queryString({ orgId }), key, "/alpha/billing/subscriptions");
		} catch {
			subscription = void 0;
		}
		const summary = await fetchJson$1(API_BASE + "/alpha/usage/summary" + queryString({ orgId }), key, "/alpha/usage/summary");
		return parseCommandCode(credits, subscription, summary, provider);
	}
};
function ensureCommandCodeProvider() {
	if (resolveBalanceProvider(COMMANDCODE_PROVIDER_ID)) return;
	registerBalanceProvider(commandCode);
}

//#endregion
//#region src/host/balance/index.ts
/**
* 构造失败结果：三种 reason 走同一个出口，避免各处手写字段。
* `message` 缺省时不写这个键——叶子形状是对外契约，多一个 undefined 键会破坏严格比对。
*/
function failed(provider, reason, message) {
	return message === void 0 ? {
		ok: false,
		provider,
		reason
	} : {
		ok: false,
		provider,
		reason,
		message
	};
}
/** 把取数异常归一成 fetch-error（内置与第三方同一口径）。 */
function fetchFailed(provider, e) {
	return failed(provider, "fetch-error", e instanceof Error ? e.message : String(e));
}
async function queryBalance(provider, resolveKey, resolveAccount) {
	const def = resolveBalanceProvider(provider);
	if (!def) return failed(provider, "unsupported");
	const credential = def.credential;
	let key = "";
	if (credential?.mode === "ref") {
		const resolved = await resolveKey(credential.ref);
		if (!resolved) return failed(provider, "credential-missing", "認証情報がありません: " + credential.ref);
		key = resolved;
	} else if (credential?.mode === "none" && !resolveAccount) return failed(provider, "credential-missing", "アカウントサービスがありません（" + provider + "）");
	const account = credential?.mode === "none" ? resolveAccount : void 0;
	const budgetMs = def.timeoutMs ?? DEFAULT_BALANCE_TIMEOUT_MS;
	let timer;
	try {
		const timeout = new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error("残高の取得がタイムアウトしました（" + Math.round(budgetMs / 1e3) + " 秒）。しばらくしてからお試しください")), budgetMs);
			timer.unref();
		});
		return await Promise.race([def.fetch({
			provider,
			key,
			resolveAccount: account
		}), timeout]);
	} catch (e) {
		return fetchFailed(provider, e);
	} finally {
		if (timer !== void 0) clearTimeout(timer);
	}
}

//#endregion
//#region src/host/voice/types.ts
const VOICE_ID_SEPARATOR = "/";
/** provider id 的形状：kebab-case，避免配置里出现空白、斜杠这类需要转义的形态。 */
const PROVIDER_ID_PATTERN$2 = /^[a-z0-9][a-z0-9-]*$/;
const VOICE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*\/[^\s/]+$/;
const DEFAULT_PROVIDER_TIMEOUT_MS = 15e3;
function limitedVoiceId(providerId, voiceId) {
	return providerId + VOICE_ID_SEPARATOR + voiceId;
}
function splitVoiceId(limitedId) {
	const separatorAt = limitedId.indexOf(VOICE_ID_SEPARATOR);
	if (separatorAt <= 0) return void 0;
	const providerId = limitedId.slice(0, separatorAt);
	const voiceId = limitedId.slice(separatorAt + 1);
	if (voiceId.length === 0 || voiceId.includes(VOICE_ID_SEPARATOR)) return void 0;
	return {
		providerId,
		voiceId
	};
}
/** 非空字符串：`trim` 之后仍有内容。 */
function isFilledString$1(value) {
	return typeof value === "string" && value.trim().length > 0;
}
function validateVoiceProvider(def) {
	if (!def || typeof def !== "object") throw new TypeError("音声プロバイダーの定義はオブジェクトである必要があります");
	const provider = def;
	if (typeof provider.id !== "string" || !PROVIDER_ID_PATTERN$2.test(provider.id)) throw new TypeError(`プロバイダー ID は小文字のケバブケースで指定してください（受信値: ${JSON.stringify(provider.id)}）`);
	if (!isFilledString$1(provider.name)) throw new TypeError(`プロバイダー ${provider.id} の name は空でない文字列である必要があります`);
	if (typeof provider.synthesize !== "function") throw new TypeError(`プロバイダー ${provider.id} の synthesize は関数である必要があります`);
	const format = provider.format;
	if (format !== void 0 && format !== "mp3" && format !== "wav") throw new TypeError(`プロバイダー ${provider.id} の format は mp3 または wav で指定してください（受信値: ${JSON.stringify(format)}）`);
	const timeoutMs = provider.timeoutMs;
	if (timeoutMs !== void 0 && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw new TypeError(`プロバイダー ${provider.id} の timeoutMs は正の有限数である必要があります（受信値: ${JSON.stringify(timeoutMs)}）`);
	const voices = provider.voices;
	if (!Array.isArray(voices) || voices.length === 0) throw new TypeError(`プロバイダー ${provider.id} の voices は空でない配列である必要があります`);
	const seen = new Set();
	for (const rawVoice of voices) {
		if (!rawVoice || typeof rawVoice !== "object") throw new TypeError(`プロバイダー ${provider.id} の voices の各要素はオブジェクトである必要があります`);
		const voice = rawVoice;
		if (!isFilledString$1(voice.id) || voice.id.includes(VOICE_ID_SEPARATOR)) throw new TypeError(`プロバイダー ${provider.id} の音声 ID は「/」を含まない空でない文字列である必要があります（受信値: ${JSON.stringify(voice.id)}）`);
		if (!isFilledString$1(voice.name)) throw new TypeError(`プロバイダー ${provider.id} の音声 ${voice.id} には name がありません`);
		if (seen.has(voice.id)) throw new TypeError(`プロバイダー ${provider.id} の音声 ID が重複しています: ${voice.id}`);
		seen.add(voice.id);
	}
}

//#endregion
//#region src/host/voice/registry.ts
/** 已注册的实现：provider id → 定义；Map 的插入顺序就是对外顺序。 */
const providers$2 = new Map();
function registerVoiceProvider(def) {
	validateVoiceProvider(def);
	if (providers$2.has(def.id)) throw new TypeError(`プロバイダー ID はすでに登録されています: ${def.id}`);
	providers$2.set(def.id, def);
	return () => {
		if (providers$2.get(def.id) === def) providers$2.delete(def.id);
	};
}
function resolveVoice(limitedId) {
	const parts = splitVoiceId(limitedId);
	if (!parts) return void 0;
	const provider = providers$2.get(parts.providerId);
	if (!provider) return void 0;
	const voice = provider.voices.find((item) => item.id === parts.voiceId);
	if (!voice) return void 0;
	return {
		provider,
		voice,
		limitedId
	};
}
function listCatalog() {
	return { providers: [...providers$2.values()].map((provider) => ({
		id: provider.id,
		name: provider.name,
		voices: provider.voices.map((voice) => ({
			id: limitedVoiceId(provider.id, voice.id),
			name: voice.name,
			...voice.tag === void 0 ? {} : { tag: voice.tag }
		}))
	})) };
}

//#endregion
//#region src/host/voice/speech-types.ts
var SpeechUnavailableError = class extends Error {
	constructor(message) {
		super(message);
		this.name = "SpeechUnavailableError";
	}
};
const DEFAULT_SPEECH_TIMEOUT_MS = 3e4;
/** provider id 的形状：kebab-case，避免配置里出现空白、斜杠这类需要转义的形态。 */
const PROVIDER_ID_PATTERN$1 = /^[a-z0-9][a-z0-9-]*$/;
/** 非空字符串：`trim` 之后仍有内容。 */
function isFilledString(value) {
	return typeof value === "string" && value.trim().length > 0;
}
function validateSpeechProvider(def) {
	if (!def || typeof def !== "object") throw new TypeError("音声認識プロバイダーの定義はオブジェクトである必要があります");
	const provider = def;
	if (typeof provider.id !== "string" || !PROVIDER_ID_PATTERN$1.test(provider.id)) throw new TypeError(`プロバイダー ID は小文字のケバブケースで指定してください（受信値: ${JSON.stringify(provider.id)}）`);
	if (!isFilledString(provider.name)) throw new TypeError(`プロバイダー ${provider.id} の name は空でない文字列である必要があります`);
	if (typeof provider.transcribe !== "function") throw new TypeError(`プロバイダー ${provider.id} の transcribe は関数である必要があります`);
	const timeoutMs = provider.timeoutMs;
	if (timeoutMs !== void 0 && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw new TypeError(`プロバイダー ${provider.id} の timeoutMs は正の有限数である必要があります（受信値: ${JSON.stringify(timeoutMs)}）`);
}

//#endregion
//#region src/host/voice/speech-registry.ts
/** 已注册的实现：provider id → 定义；Map 的插入顺序就是对外顺序。 */
const providers$1 = new Map();
function registerSpeechProvider(def) {
	validateSpeechProvider(def);
	if (providers$1.has(def.id)) throw new TypeError(`音声認識プロバイダー ID はすでに登録されています: ${def.id}`);
	providers$1.set(def.id, def);
	return () => {
		if (providers$1.get(def.id) === def) providers$1.delete(def.id);
	};
}
function resolveSpeechProvider(id) {
	return providers$1.get(id);
}
function listSpeechCatalog() {
	return { providers: [...providers$1.values()].map((provider) => ({
		id: provider.id,
		name: provider.name
	})) };
}

//#endregion
//#region src/host/chat-memory-provider.ts
const NATIVE_MEMORY_ID = "native";
const DEFAULT_MEMORY_TIMEOUT_MS = 15e3;
/** provider id 的形状：小写 kebab-case，避免配置里出现空白、斜杠这类需要转义的形态。 */
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
/** 内置实现：不读文件、不写文件；召回直接把核心拼好的那份交回去。 */
const nativeProvider = {
	id: NATIVE_MEMORY_ID,
	name: "組み込みメモリ",
	recall: (req) => req.prepared
};
/** 已注册的实现：provider id → 定义；Map 的插入顺序就是对外顺序。 */
const providers = new Map([[NATIVE_MEMORY_ID, nativeProvider]]);
/**
* 校验一个注册定义；不合法即抛出，调用方在写入注册表之前调用。
*
* @param def - 注册方传入的原始值。
* @throws {TypeError} 任一字段缺失、类型不符、id 形态非法或占用内置标识时。
*/
function validateMemoryProvider(def) {
	if (!def || typeof def !== "object") throw new TypeError("メモリプロバイダーの定義はオブジェクトである必要があります");
	const provider = def;
	if (typeof provider.id !== "string" || !PROVIDER_ID_PATTERN.test(provider.id)) throw new TypeError(`プロバイダー ID は小文字のケバブケースで指定してください（受信値: ${JSON.stringify(provider.id)}）`);
	if (provider.id === NATIVE_MEMORY_ID) throw new TypeError(`組み込み実装の識別子は使用できません: ${NATIVE_MEMORY_ID}`);
	if (typeof provider.name !== "string" || provider.name.trim() === "") throw new TypeError(`プロバイダー ${provider.id} の name は空でない文字列である必要があります`);
	if (typeof provider.recall !== "function" && typeof provider.capture !== "function" && typeof provider.generate !== "function" && typeof provider.whisper !== "function") throw new TypeError(`プロバイダー ${provider.id} の recall / capture / generate / whisper のうち少なくとも 1 つは関数である必要があります`);
	const timeoutMs = provider.timeoutMs;
	if (timeoutMs !== void 0 && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw new TypeError(`プロバイダー ${provider.id} の timeoutMs は正の有限数である必要があります（受信値: ${JSON.stringify(timeoutMs)}）`);
}
function registerChatMemoryProvider(def) {
	validateMemoryProvider(def);
	if (providers.has(def.id)) throw new TypeError(`メモリプロバイダー ID はすでに登録されています: ${def.id}`);
	providers.set(def.id, def);
	return () => {
		if (providers.get(def.id) === def) providers.delete(def.id);
	};
}
function resolveChatMemoryProvider(id) {
	return providers.get(id) ?? providers.get(NATIVE_MEMORY_ID) ?? nativeProvider;
}
function listChatMemoryProviders() {
	return { providers: [...providers.values()].map((provider) => ({
		id: provider.id,
		name: provider.name
	})) };
}

//#endregion
//#region src/shared/fonts.ts
const FONT_PRESETS = [
	{
		id: "candy",
		stack: "\"DshPetGothic\",\"Noto Sans JP\",\"Hiragino Sans\",\"Yu Gothic UI\",\"Yu Gothic\",\"Meiryo\",sans-serif"
	},
	{
		id: "yahei",
		stack: "\"Microsoft YaHei\",\"PingFang SC\",\"Noto Sans JP\",sans-serif"
	},
	{
		id: "youyuan",
		stack: "\"YouYuan\",\"Yuanti SC\",\"Hiragino Maru Gothic ProN\",sans-serif"
	},
	{
		id: "kaiti",
		stack: "\"KaiTi\",\"STKaiti\",\"Yu Mincho\",serif"
	},
	{
		id: "simsun",
		stack: "\"SimSun\",\"Songti SC\",\"Yu Mincho\",serif"
	},
	{
		id: "comic",
		stack: "\"Comic Sans MS\",\"Comic Sans\",cursive"
	},
	{
		id: "system",
		stack: "system-ui,sans-serif"
	}
];
const FONT_SIZE_MIN = 4;
const FONT_SIZE_MAX = 200;
const FONT_REF_SIZE = 462;
const BUBBLE_FONT_BASE_PX = .0455 * FONT_REF_SIZE;
const TIP_FONT_BASE_PX = .026 * FONT_REF_SIZE;

//#endregion
//#region src/shared/config.ts
const PET_DISPLAYS = [
	"web",
	"desktop",
	"both",
	"none"
];

//#endregion
//#region src/host/log-file.ts
function isFileLogger(value) {
	if (!value || typeof value !== "object") return false;
	const candidate = value;
	return candidate.isFileLogger === true && typeof candidate.flush === "function" && typeof candidate.file === "string";
}
const LOG_MAX_BYTES = 1024 * 1024;
const LOG_KEEP_BYTES = 512 * 1024;
const LOG_FLUSH_MS = 1e3;
const LOG_FLUSH_LINES = 64;
const LOG_MAX_PENDING = 1e3;
function redactSensitive(text) {
	return text.replace(/(x-dsh-pet-token["'\s:=]+)[A-Za-z0-9_-]{16,}/gi, "$1***").replace(/(token["'\s:=]+)[A-Za-z0-9_-]{32,}/gi, "$1***").replace(/(#token=)[A-Za-z0-9_-]{16,}/g, "$1***").replace(/(DSH_PET_SITE_URL=)\S+/g, "$1***");
}
function tailForTrim(content, keepBytes) {
	if (content.length <= keepBytes) return content;
	return content.subarray(content.length - keepBytes);
}
/** 本地时间的 ISO 形式（尾带偏移，如 `2026-11-11T16:40:58.123+08:00`）：日志要按用户所在时区读。 */
function localIso(now) {
	const pad = (value, width = 2) => String(Math.abs(Math.floor(value))).padStart(width, "0");
	const offsetMin = -now.getTimezoneOffset();
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}${offsetMin >= 0 ? "+" : "-"}${pad(offsetMin / 60)}:${pad(offsetMin % 60)}`;
}
function formatLogLine(level, message, now) {
	return `${localIso(now)} [${level}] ${message}\n`;
}
function createFileLogger(options) {
	const file = options.file;
	const maxBytes = options.maxBytes ?? LOG_MAX_BYTES;
	const keepBytes = Math.max(0, Math.min(options.keepBytes ?? LOG_KEEP_BYTES, maxBytes));
	const flushMs = options.flushIntervalMs ?? LOG_FLUSH_MS;
	const threshold = Math.max(1, options.flushThreshold ?? LOG_FLUSH_LINES);
	const maxPending = Math.max(threshold, options.maxPending ?? LOG_MAX_PENDING);
	const debugEnabled = options.debugEnabled ?? false;
	const now = options.now ?? (() => new Date());
	let pending = [];
	let dropped$1 = 0;
	/** 已离开 pending、尚未提交到文件的文本；退出与 dispose 靠它补写。 */
	let activeChunk = "";
	let flushing = null;
	let disposed = false;
	/** 目录只建一次（首次 flush 时）；失败后不再重试，日志静默降级 */
	let dirReady = null;
	const ensureDir = () => dirReady ?? (dirReady = mkdir(dirname(file), { recursive: true }).then(() => void 0).catch(() => void 0));
	/** 取走当前缓冲（含溢出提示）；取出后 pending 为空，文本改由调用方保管。 */
	const takePending = () => {
		const note = dropped$1 > 0 ? formatLogLine("warn", `ログバッファがオーバーフローしたため、${dropped$1} 件を破棄しました`, now()) : "";
		const chunk = note + pending.join("");
		pending = [];
		dropped$1 = 0;
		return chunk;
	};
	/** 同步提交 activeChunk；提交后这批文本与内存无关，退出路径不会重复写。 */
	const commit = () => {
		const chunk = activeChunk;
		activeChunk = "";
		if (!chunk) return;
		try {
			appendFileSync(file, chunk, "utf8");
		} catch {}
	};
	/** 退出与 dispose 共用的补写；首次运行目录可能还不存在，所以先同步建目录。 */
	const flushSync = () => {
		activeChunk += takePending();
		if (!activeChunk) return;
		try {
			mkdirSync(dirname(file), { recursive: true });
		} catch {}
		commit();
	};
	const push = (level, message) => {
		if (level === "debug" && !debugEnabled) return;
		try {
			options.base?.[level]?.(message);
		} catch {}
		pending.push(formatLogLine(level, redactSensitive(String(message)), now()));
		if (pending.length > maxPending) {
			dropped$1 += pending.length - maxPending;
			pending.splice(0, pending.length - maxPending);
		}
		if (disposed) flushSync();
		else if (pending.length >= threshold) flush();
	};
	const flush = async () => {
		for (;;) {
			if (flushing) {
				await flushing;
				continue;
			}
			if (pending.length === 0) return;
			activeChunk = takePending();
			flushing = (async () => {
				await ensureDir();
				commit();
				try {
					const info = await stat(file);
					if (info.size > maxBytes) {
						const content = await readFile(file);
						if (!disposed) await writeFile(file, tailForTrim(content, keepBytes));
					}
				} catch {}
			})().finally(() => {
				flushing = null;
			});
			await flushing;
		}
	};
	const timer = setInterval(() => {
		flush();
	}, flushMs);
	timer.unref?.();
	const onExit = () => flushSync();
	process.once("exit", onExit);
	return {
		file,
		isFileLogger: true,
		info: (message) => push("info", message),
		warn: (message) => push("warn", message),
		error: (message) => push("error", message),
		debug: (message) => push("debug", message),
		flush,
		dispose() {
			if (disposed) return;
			disposed = true;
			clearInterval(timer);
			process.removeListener("exit", onExit);
			flushSync();
		}
	};
}
/**
* 模块级默认出口——给拿不到 `ctx.logger` 的纯模块用（./config、./chat、./whisper）。
*
* 这些模块是纯函数，签名里不该为一条告警塞一个 logger，但它们的 warn 同样是桌面版用户唯一能
* 看到的线索。宿主在 apply 开始时 `setDefaultLogger(log)`，之后直接 `defaultLog('warn', ...)`；
* 单测或极早期没有 logger 时退回 console，行为不变。
*/
let defaultLogger = null;
function setDefaultLogger(logger) {
	defaultLogger = logger;
}
function defaultLog(level, message) {
	const sink = defaultLogger?.[level];
	if (sink) {
		sink.call(defaultLogger, message);
		return;
	}
	if (level === "debug") {
		if (process.env.DSH_PET_LOG_DEBUG === "1") console.debug(message);
		return;
	}
	if (level === "info") console.info(message);
	else if (level === "warn") console.warn(message);
	else console.error(message);
}

//#endregion
//#region src/host/config/constants.ts
/** 位置角落白名单 */
const CORNERS = [
	"top-left",
	"top-right",
	"bottom-left",
	"bottom-right"
];
const CORNER_SET = new Set(CORNERS);
const PET_DISPLAY_SET = new Set(PET_DISPLAYS);
const FONT_FAMILY_SET = new Set(FONT_PRESETS.map((preset) => preset.id));
const ID_FORBIDDEN = /[\\/:\x00-\x1f]/;
const MAX_PET_ID_LENGTH = 64;
function isValidPetId(value) {
	if (value === "." || value === "..") return false;
	return value !== "" && value.length <= MAX_PET_ID_LENGTH && !ID_FORBIDDEN.test(value);
}
const GLOBAL_DEFAULT_KEYS = [
	"physics",
	"animationWeights",
	"font",
	"confineToScreen",
	"voiceEnabled",
	"voiceName",
	"voiceVolume",
	"voiceWhisperEnabled",
	"voiceTodoEnabled",
	"voiceNotifyEnabled",
	"speechProvider",
	"balanceProvider",
	"whisperImageEnabled",
	"chatImageEnabled",
	"chatAnimationEnabled",
	"chatImageLimit",
	"notePanelScale",
	"chatMemoryRounds",
	"memory",
	"whisperModel",
	"chatModel",
	"eventsRefreshSec"
];
/** 已告警过的 文件:字段（进程内去重：同一问题只告警一次，避免每请求刷屏；重启重置） */
const warnedKeys = new Set();
function warnOnce(key, message) {
	if (warnedKeys.has(key)) return;
	warnedKeys.add(key);
	defaultLog("warn", "dsh-pet: " + message);
}

//#endregion
//#region src/host/config/jsonc.ts
/** 仅删除字符串之外的 JSONC 注释，保留字符串转义、换行与相邻 JSON token 的分隔。 */
function stripJsonc(src) {
	let out = "";
	let inString = false;
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (inString) {
			out += ch;
			if (ch === "\\" && i + 1 < src.length) out += src[++i];
			else if (ch === "\"") inString = false;
		} else if (ch === "\"") {
			inString = true;
			out += ch;
		} else if (ch === "/" && src[i + 1] === "/") {
			out += " ";
			while (i + 1 < src.length && src[i + 1] !== "\r" && src[i + 1] !== "\n") i++;
		} else if (ch === "/" && src[i + 1] === "*") {
			const end = src.indexOf("*/", i + 2);
			if (end === -1) throw new SyntaxError("Unterminated JSONC block comment");
			out += src.slice(i, end + 2).replace(/[^\r\n]/g, " ");
			i = end + 1;
		} else out += ch;
	}
	return out.trim();
}
function readJsonc(path) {
	try {
		const raw = JSON.parse(stripJsonc(readFileSync(path, "utf8")));
		return raw && typeof raw === "object" ? raw : void 0;
	} catch {
		return void 0;
	}
}
function readUserConfig(paths) {
	const file = effectiveUserFile(paths);
	return file ? readJsonc(file) : void 0;
}
function userConfigUnparsable(paths) {
	const file = effectiveUserFile(paths);
	return file !== void 0 && readJsonc(file) === void 0;
}
function effectiveUserFile(paths) {
	if (existsSync(paths.userFile)) return paths.userFile;
	if (paths.legacyUserFile && existsSync(paths.legacyUserFile)) return paths.legacyUserFile;
	return void 0;
}

//#endregion
//#region src/shared/constants.ts
const HIT_BOX = {
	x0: 200,
	y0: 50,
	x1: 440,
	y1: 335
};
const ROUTE_SEGMENT = "/dsh-pet-7340";
function mountPrefixOf(baseURI) {
	if (baseURI === void 0 || baseURI === "") return "";
	try {
		const url = new URL(baseURI);
		if (url.protocol !== "http:" && url.protocol !== "https:") return "";
		return url.pathname.replace(/\/+$/, "");
	} catch {
		return "";
	}
}
function routePathOf(baseURI) {
	return mountPrefixOf(baseURI) + ROUTE_SEGMENT;
}
const ROUTE_PATH = routePathOf(typeof document === "undefined" ? void 0 : document.baseURI);

//#endregion
//#region src/shared/pet-size.ts
/** 人物本体宽度占画框宽度的比例；由命中框反推（240/640），不在别处再写一份 0.375。 */
const BODY_WIDTH_RATIO = (HIT_BOX.x1 - HIT_BOX.x0) / 640;
const SIZE_PERCENT_MIN = 1;
const SIZE_PERCENT_DEFAULT = 20;
function isValidSizePercent(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= SIZE_PERCENT_MIN;
}

//#endregion
//#region src/host/config/validate.ts
/** 内置玩法动画的槽位数：`animations.baifan` 必须恰好这么多个（顺序是玩法契约，见 shared/types 的 Animations）。 */
const ACTIVITY_SLOTS = 5;
/** 天气城市覆盖的最大长度：再长不可能是个地名。 */
const ENVIRONMENT_CITY_MAX_LENGTH = 32;
/** 服务商 id 的最大长度：注册要求小写 kebab-case，再长不可能是一个 id。 */
const PROVIDER_ID_MAX_LENGTH = 64;
/** 唤起协议名：只认 `scheme` 本身，不接受整条 URL——这个配置项不能变成「打开任意 URL」的开关。 */
const REVEAL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]{0,31}$/;
/** 动画名池校验：数组里每项都得是非空字符串；空数组合法（= 该功能关闭）。 */
function animNamePoolValid(value) {
	return Array.isArray(value) && value.every((name$1) => typeof name$1 === "string" && name$1.length > 0);
}
/** animations 段完整性校验（与旧 assertAnimationsHost 同一套规则；不 throw，非法返回 false） */
function animationsValid(a) {
	if (!a || typeof a !== "object") return false;
	const anims = a;
	for (const key of [
		"idle",
		"turn",
		"drag",
		"clicks"
	]) if (!Array.isArray(anims[key])) return false;
	const moves = anims.moves;
	if (!moves || typeof moves !== "object" || typeof moves.default !== "object" || moves.default === null || !Array.isArray(moves.actions)) return false;
	if (!Array.isArray(anims.categories)) return false;
	const ev = anims.events;
	if (!ev || typeof ev !== "object" || Array.isArray(ev)) return false;
	const evEntries = ev;
	for (const pool of Object.values(evEntries)) {
		if (!Array.isArray(pool) || pool.length === 0) return false;
		for (const slot of pool) if (typeof slot === "string") {
			if (slot.length === 0) return false;
		} else if (Array.isArray(slot)) {
			if (slot.length === 0) return false;
			for (const name$1 of slot) if (typeof name$1 !== "string" || name$1.length === 0) return false;
		} else return false;
	}
	const balance = evEntries.balance;
	if (!Array.isArray(balance) || balance.length === 0) return false;
	if (anims.baifan !== void 0 && !activitySlotsValid(anims.baifan)) return false;
	if (anims.impacts !== void 0 && !animNamePoolValid(anims.impacts)) return false;
	return anims.sleep === void 0 || sleepValid(anims.sleep);
}
/** sleep 段校验：非空套数组，每套都必须有非空的 start / loop / end 字符串数组。
*  未写由调用方放行（可选字段）；这里只处理「写了」的形态。 */
function sleepValid(value) {
	if (!Array.isArray(value) || value.length === 0) return false;
	for (const set of value) {
		if (!set || typeof set !== "object" || Array.isArray(set)) return false;
		const entry = set;
		for (const phase of [
			"start",
			"loop",
			"end"
		]) {
			const pool = entry[phase];
			if (!Array.isArray(pool) || pool.length === 0) return false;
			for (const name$1 of pool) if (typeof name$1 !== "string" || name$1.length === 0) return false;
		}
	}
	return true;
}
/** baifan 段校验：恰好 {@link ACTIVITY_SLOTS} 个非空动画名。
*  写少写多都算非法——槽位按索引取，缺一个就是那个时机没有动画可播。 */
function activitySlotsValid(value) {
	if (!Array.isArray(value) || value.length !== ACTIVITY_SLOTS) return false;
	return value.every((name$1) => typeof name$1 === "string" && name$1.length > 0);
}
/** animationWeights 段校验（idle/turn/move 三个非负数字） */
function weightsValid(w) {
	if (!w || typeof w !== "object") return false;
	const weights = w;
	for (const key of [
		"idle",
		"turn",
		"move"
	]) {
		const v = Number(weights[key]);
		if (!Number.isFinite(v) || v < 0) return false;
	}
	return true;
}
function physicsValid(value) {
	if (!value || typeof value !== "object") return false;
	const p = value;
	const g = Number(p.gravity);
	const r = Number(p.restitution);
	const f = Number(p.groundFriction);
	const tp = Number(p.throwPower);
	return Number.isFinite(g) && g >= 0 && Number.isFinite(r) && r >= 0 && r <= 1 && Number.isFinite(f) && f >= 0 && typeof p.ceilingBounce === "boolean" && Number.isFinite(tp) && tp > 0 && typeof p.petCollision === "boolean" && (p.hapticEnabled === void 0 || typeof p.hapticEnabled === "boolean") && (p.tiltGravity === void 0 || typeof p.tiltGravity === "boolean") && (p.shakeThrow === void 0 || typeof p.shakeThrow === "boolean") && (p.dragSpring === void 0 || typeof p.dragSpring === "boolean") && (p.impactAnimEnabled === void 0 || typeof p.impactAnimEnabled === "boolean") && (p.flightTilt === void 0 || typeof p.flightTilt === "boolean");
}
function fontValid(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const f = value;
	if (typeof f.family !== "string" || !FONT_FAMILY_SET.has(f.family)) return false;
	const size = Number(f.size);
	if (!Number.isFinite(size) || size < FONT_SIZE_MIN || size > FONT_SIZE_MAX) return false;
	return typeof f.followPet === "boolean";
}
function memoryValid(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const memory = value;
	if (typeof memory.provider !== "string" || memory.provider.trim() === "") return false;
	const conf = memory.powercontext;
	if (!conf || typeof conf !== "object" || Array.isArray(conf)) return false;
	const pc = conf;
	if (typeof pc.endpoint !== "string" || !/^https?:\/\/\S+$/i.test(pc.endpoint.trim())) return false;
	return typeof pc.token === "string" && typeof pc.optimizeQuery === "boolean";
}
function modelSelectionValid(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const m = value;
	if (typeof m.provider !== "string" || typeof m.model !== "string") return false;
	return m.provider.trim() === "" === (m.model.trim() === "");
}
/** workStatusTexts 段校验：二维数组——外层每项都是非空字符串数组（档位文案，每档可多句随机）；空数组不可用 */
function workStatusTextsValid(value) {
	if (!Array.isArray(value) || value.length === 0) return false;
	for (const group of value) {
		if (!Array.isArray(group) || group.length === 0) return false;
		for (const text of group) if (typeof text !== "string" || text.length === 0) return false;
	}
	return true;
}
function topFieldValid(key, value) {
	switch (key) {
		case "whisperPrompt": return typeof value === "string" && value.length > 0;
		case "chatMemoryRounds": {
			const n = Number(value);
			return Number.isFinite(n) && n >= 0;
		}
		case "chatImageLimit": {
			const n = Number(value);
			return Number.isFinite(n) && n >= 0;
		}
		case "notePanelScale": {
			const n = Number(value);
			return Number.isFinite(n) && n > 0;
		}
		case "notificationsEnabled": return typeof value === "boolean";
		case "notifyWhenFocused": return typeof value === "boolean";
		case "clickSoundEnabled": return typeof value === "boolean";
		case "nameTooltipEnabled": return typeof value === "boolean";
		case "automationSilent": return typeof value === "boolean";
		case "whisperImageEnabled": return typeof value === "boolean";
		case "voiceEnabled": return typeof value === "boolean";
		case "voiceName": return typeof value === "string" && VOICE_ID_PATTERN.test(value);
		case "voiceVolume": return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
		case "voiceWhisperEnabled": return typeof value === "boolean";
		case "voiceTodoEnabled": return typeof value === "boolean";
		case "voiceNotifyEnabled": return typeof value === "boolean";
		case "speechProvider": return typeof value === "string" && value.trim().length > 0;
		case "balanceProvider": return typeof value === "string" && value.trim() === value && value.length <= PROVIDER_ID_MAX_LENGTH;
		case "memory": return memoryValid(value);
		case "environmentCity": return typeof value === "string" && value.trim().length <= ENVIRONMENT_CITY_MAX_LENGTH;
		case "revealScheme": return typeof value === "string" && REVEAL_SCHEME_PATTERN.test(value);
		case "chatImageEnabled": return typeof value === "boolean";
		case "chatAnimationEnabled": return typeof value === "boolean";
		case "confineToScreen": return typeof value === "boolean";
		case "trayEnabled": return typeof value === "boolean";
		case "animations": return animationsValid(value);
		case "menu": return menuValid(value);
		case "animationWeights": return weightsValid(value);
		case "eventsRefreshSec": return eventsRefreshSecValid(value);
		case "physics": return physicsValid(value);
		case "font": return fontValid(value);
		case "whisperModel":
		case "chatModel": return modelSelectionValid(value);
		case "workStatusTexts": return workStatusTextsValid(value);
		case "sleepRefuseTexts":
		case "sleepStartTexts":
		case "sleepEndTexts": {
			if (!Array.isArray(value) || value.length === 0) return false;
			return value.every((text) => typeof text === "string" && text.length > 0);
		}
		default: return true;
	}
}
/**
* 一级菜单选显字段校验：字符串数组，元素非空。
*
* 只验形状不验键：键是各端拼菜单时才知道的（桌面端有网页端没有的项），
* 未知键由消费端静默忽略——写错一个键不该让整份配置回退。
*/
function menuValid(value) {
	if (!Array.isArray(value)) return false;
	return value.every((item) => typeof item === "string" && item.trim() !== "");
}
/**
* eventsRefreshSec 段校验：事件名 → 间隔秒（正的有限数字）。
* 这是整段替换字段：缺的键由消费端各自兜底（1800 / 300），多写的键原样保留；空对象合法。
*/
function eventsRefreshSecValid(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	for (const v of Object.values(value)) {
		const n = Number(v);
		if (!Number.isFinite(n) || n <= 0) return false;
	}
	return true;
}

//#endregion
//#region src/host/config/merge.ts
function packBase(base, mainOverlay) {
	if (!mainOverlay) return base;
	let out;
	for (const key of GLOBAL_DEFAULT_KEYS) {
		const own$1 = mainOverlay[key];
		if (own$1 === void 0 || !topFieldValid(key, own$1)) continue;
		out ?? (out = { ...base });
		out[key] = own$1;
	}
	return out ?? base;
}
function mergeEntry(base, overlay, label, basePets, seenIds) {
	const out = {};
	for (const key of Object.keys(base)) {
		if (key === "pets") {
			out.pets = mergePets(basePets, overlay?.[key], label, seenIds);
			continue;
		}
		const own$1 = overlay ? overlay[key] : void 0;
		if (own$1 === void 0) {
			out[key] = base[key];
			continue;
		}
		if (!topFieldValid(key, own$1)) {
			warnOnce(`${label}:${key}`, `「${label}」の ${key} は無効なため、既定値を使用します`);
			out[key] = base[key];
			continue;
		}
		out[key] = own$1;
	}
	return out;
}
/** pets 数组合并：文件没写/空 → 默认列表；逐实例合并（缺字段 → 内置默认 pets[0]，静默）。 */
function mergePets(basePets, raw, label, seenIds) {
	const basePet = basePets[0] ?? {};
	if (!Array.isArray(raw) || raw.length === 0) {
		warnOnce(`${label}:pets`, `「${label}」の pets がないか空のため、既定のペット一覧を使用します`);
		return basePets;
	}
	const out = [];
	for (const item of raw) {
		const pet = mergePet(basePet, item, label, seenIds);
		if (pet) out.push(pet);
	}
	if (out.length === 0) {
		warnOnce(`${label}:pets`, `「${label}」の pets はすべてスキップされました（ID の無効・重複・競合）。既定のペット一覧を使用します`);
		return basePets;
	}
	return out;
}
/** 宠物实例字段取数字；缺失 → 静默取默认（结构性常态）；显式写但非法 → 告警 + 默认 */
function petNumber(own$1, def, min, label, field, id) {
	const n = Number(own$1);
	if (own$1 !== void 0 && own$1 !== null && Number.isFinite(n) && n >= min) return n;
	if (own$1 !== void 0 && own$1 !== null) warnOnce(`${label}:${field}:${id}`, `ペット「${id}」の ${field} は無効なため、既定値を使用します`);
	return Number(def);
}
/** 实例级 sizePercent：写了合法值才落键；缺省与越界都不落键，渲染侧按默认值处理。
*  不补默认值——补了会让「没动过」在保存时变成显式值，配置文件凭空长大，且没有用户层时形状不一致。 */
function petSizePercentField(own$1, def, label, id) {
	const value = own$1 ?? def;
	if (value === void 0 || value === null) return {};
	if (isValidSizePercent(value)) return { sizePercent: value };
	warnOnce(`${label}:sizePercent:${id}`, `ペット「${id}」の sizePercent は無効です（${SIZE_PERCENT_MIN} 以上の数値を指定してください）。無視して既定値 ${SIZE_PERCENT_DEFAULT} で処理します`);
	return {};
}
/** 宠物实例字段取布尔；缺失 → 静默取默认；显式写但非法 → 告警 + 默认 */
function petBool(own$1, def, label, field, id) {
	if (typeof own$1 === "boolean") return own$1;
	if (own$1 !== void 0 && own$1 !== null) warnOnce(`${label}:${field}:${id}`, `ペット「${id}」の ${field} は無効なため、既定値を使用します`);
	return Boolean(def);
}
/** 宠物实例字段取白名单枚举；缺失 → 静默取默认；显式写但非法 → 告警 + 默认 */
function petEnum(own$1, set, def, label, field, id) {
	if (typeof own$1 === "string" && set.has(own$1)) return own$1;
	if (own$1 !== void 0 && own$1 !== null) warnOnce(`${label}:${field}:${id}`, `ペット「${id}」の ${field} は無効なため、既定値を使用します`);
	return typeof def === "string" ? def : "";
}
/** 一只实例 → 完成品实例（id 必须自己的且全局唯一；其余字段没写/非法 → 默认 + 告警） */
function mergePet(base, raw, label, seenIds) {
	const p = raw && typeof raw === "object" ? raw : {};
	const id = typeof p.id === "string" ? p.id.trim() : "";
	if (!isValidPetId(id) || seenIds.has(id)) {
		warnOnce(`${label}:id:${id || "(空欄)"}`, `「${label}」のペット ID「${id || "(空欄)"}」は無効・重複、またはすでに存在するため、このインスタンスをスキップしました`);
		return null;
	}
	seenIds.add(id);
	const rawName = typeof p.name === "string" ? p.name.trim() : "";
	const name$1 = rawName || id;
	if (!rawName) warnOnce(`${label}:name:${id}`, `ペット「${id}」には name がないため、ID をそのまま使用します`);
	const basePos = base.position && typeof base.position === "object" ? base.position : {};
	const ownPos = p.position && typeof p.position === "object" ? p.position : {};
	return {
		id,
		name: name$1,
		size: petNumber(p.size, base.size, 1, label, "size", id),
		...petSizePercentField(p.sizePercent, base.sizePercent, label, id),
		balanceEnabled: petBool(p.balanceEnabled, base.balanceEnabled, label, "balanceEnabled", id),
		whisperEnabled: petBool(p.whisperEnabled, base.whisperEnabled, label, "whisperEnabled", id),
		workStatusEnabled: petBool(p.workStatusEnabled, base.workStatusEnabled, label, "workStatusEnabled", id),
		fixedEnabled: petBool(p.fixedEnabled, base.fixedEnabled, label, "fixedEnabled", id),
		display: petEnum(p.display, PET_DISPLAY_SET, base.display, label, "display", id),
		position: {
			corner: petEnum(ownPos.corner, CORNER_SET, basePos.corner, label, "position.corner", id),
			marginX: petNumber(ownPos.marginX, basePos.marginX, -Infinity, label, "position.marginX", id),
			marginY: petNumber(ownPos.marginY, basePos.marginY, -Infinity, label, "position.marginY", id)
		},
		...petPersonaField(p.whisperPrompt, label, id)
	};
}
/**
* 实例级 whisperPrompt 的合并：写了非空字符串 → 原样带出；否则返回空对象（该键不出现）。
* 显式写了非字符串（数字/对象/布尔）才算配置错误 → 告警一次并忽略（回落条目），与 petNumber 同口径。
*/
function petPersonaField(own$1, label, id) {
	if (typeof own$1 === "string") return own$1.trim() === "" ? {} : { whisperPrompt: own$1 };
	if (own$1 !== void 0 && own$1 !== null) warnOnce(`${label}:whisperPrompt:${id}`, `ペット「${id}」の whisperPrompt は無効なため無視します（所属エントリーのペルソナを使用します）`);
	return {};
}

//#endregion
//#region src/host/config/read.ts
function migrateUserConfig(paths, log) {
	const legacy = paths.legacyUserFile;
	if (!legacy || !existsSync(legacy) || existsSync(paths.userFile)) return false;
	try {
		renameSync(legacy, paths.userFile);
	} catch {
		return false;
	}
	log?.(`ユーザー設定を JSONC に移行しました: ${legacy} → ${paths.userFile}`);
	return true;
}
/** 扫描 pet/ 目录：<名>-config.(json|jsonc) → 条目（按文件名排序） */
function scanPetFiles(petDir) {
	let entries;
	try {
		entries = readdirSync(petDir, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries.filter((e) => e.isFile()).map((e) => e.name).filter((name$1) => /^.+?-config\.(json|jsonc)$/.test(name$1)).sort().map((name$1) => ({
		prefix: name$1.replace(/-config\.(json|jsonc)$/, ""),
		path: join(petDir, name$1)
	}));
}
function readPetConfigEntry(paths, entry) {
	const hit = scanPetFiles(paths.petDir).find((f) => f.prefix === entry);
	return hit ? {
		path: hit.path,
		raw: readJsonc(hit.path)
	} : void 0;
}
function readAllConfig(paths) {
	const base = readJsonc(paths.defaultFile);
	if (!base) throw new Error("dsh-pet: 組み込みの既定設定が見つからないか解析に失敗しました（インストールの破損）: " + paths.defaultFile);
	const basePets = Array.isArray(base.pets) ? base.pets : [];
	const seenIds = new Set();
	const out = {};
	const userFile = effectiveUserFile(paths);
	const mainOverlay = userFile ? readJsonc(userFile) : void 0;
	if (userFile && !mainOverlay) warnOnce("file:" + userFile, "ユーザー設定の解析に失敗したため、ユーザー設定なしとして処理します: " + userFile);
	out.main = mergeEntry(base, mainOverlay, "main-config.jsonc", basePets, seenIds);
	const filePetBase = packBase(base, mainOverlay);
	for (const file of scanPetFiles(paths.petDir)) {
		const parsed = readJsonc(file.path);
		if (!parsed) {
			warnOnce("file:" + file.path, "ファイル型ペット設定の解析に失敗したためスキップします: " + file.path);
			continue;
		}
		out[file.prefix] = mergeEntry(filePetBase, parsed, file.prefix + "-config.json", basePets, seenIds);
	}
	return out;
}
function readDefaultConfig(paths) {
	const base = readJsonc(paths.defaultFile);
	if (!base) throw new Error("dsh-pet: 組み込みの既定設定が見つからないか解析に失敗しました（インストールの破損）: " + paths.defaultFile);
	return base;
}
function flattenPetList(merged) {
	const out = [];
	for (const conf of Object.values(merged)) if (Array.isArray(conf?.pets)) out.push(...conf.pets);
	return out;
}
function findPetInstance(merged, petId) {
	for (const [entry, conf] of Object.entries(merged)) {
		const pets = Array.isArray(conf?.pets) ? conf.pets : [];
		const found = pets.find((p) => String(p.id) === petId);
		if (found) return {
			entry,
			conf,
			pet: found
		};
	}
	return void 0;
}

//#endregion
//#region src/host/config/save.ts
function saveUserConfig(raw, existing) {
	const o = raw && typeof raw === "object" ? raw : {};
	const arr = Array.isArray(o.pets) ? o.pets : null;
	if (!arr || !arr.length) return null;
	const out = [];
	const seenIds = new Set();
	for (const p of arr) {
		if (!p || typeof p !== "object") return null;
		const pp = p;
		const id = typeof pp.id === "string" ? pp.id.trim() : "";
		if (!isValidPetId(id) || seenIds.has(id)) return null;
		seenIds.add(id);
		const size = Number(pp.size);
		if (!Number.isFinite(size) || size <= 0) return null;
		const sizePercent = pp.sizePercent;
		if (sizePercent !== void 0 && sizePercent !== null && !isValidSizePercent(sizePercent)) return null;
		let name$1 = typeof pp.name === "string" ? pp.name.trim() : "";
		if (!name$1) {
			defaultLog("warn", `dsh-pet: ペット「${id}」に name が指定されていないため、既定の ${id}（ペット ID）を使用します`);
			name$1 = id;
		}
		const balanceEnabled = pp.balanceEnabled;
		if (typeof balanceEnabled !== "boolean") return null;
		const whisperEnabled = pp.whisperEnabled;
		if (whisperEnabled !== void 0 && typeof whisperEnabled !== "boolean") return null;
		const workStatusEnabled = pp.workStatusEnabled;
		if (workStatusEnabled !== void 0 && typeof workStatusEnabled !== "boolean") return null;
		const fixedEnabled = pp.fixedEnabled;
		if (fixedEnabled !== void 0 && typeof fixedEnabled !== "boolean") return null;
		const display = String(pp.display ?? "");
		if (!PET_DISPLAY_SET.has(display)) return null;
		const pos = pp.position && typeof pp.position === "object" ? pp.position : {};
		const corner = String(pos.corner ?? "");
		if (!CORNER_SET.has(corner)) return null;
		const marginX = Number(pos.marginX);
		const marginY = Number(pos.marginY);
		if (!Number.isFinite(marginX) || !Number.isFinite(marginY)) return null;
		const rawPersona = pp.whisperPrompt;
		if (rawPersona !== void 0 && rawPersona !== null && typeof rawPersona !== "string") return null;
		const persona = typeof rawPersona === "string" ? rawPersona.trim() : "";
		const pet = {
			id,
			name: name$1,
			size,
			balanceEnabled,
			whisperEnabled,
			workStatusEnabled,
			fixedEnabled,
			display,
			position: {
				corner,
				marginX,
				marginY
			}
		};
		if (persona) pet.whisperPrompt = persona;
		if (sizePercent !== void 0 && sizePercent !== null) pet.sizePercent = sizePercent;
		out.push(pet);
	}
	const ne = o.notificationsEnabled;
	if (ne !== void 0 && typeof ne !== "boolean") return null;
	const nwf = o.notifyWhenFocused;
	if (nwf !== void 0 && typeof nwf !== "boolean") return null;
	const cse = o.clickSoundEnabled;
	if (cse !== void 0 && typeof cse !== "boolean") return null;
	const nte = o.nameTooltipEnabled;
	if (nte !== void 0 && typeof nte !== "boolean") return null;
	const aus = o.automationSilent;
	if (aus !== void 0 && typeof aus !== "boolean") return null;
	const mn = o.menu;
	if (mn !== void 0 && !topFieldValid("menu", mn)) return null;
	const wie = o.whisperImageEnabled;
	if (wie !== void 0 && typeof wie !== "boolean") return null;
	const cie = o.chatImageEnabled;
	if (cie !== void 0 && typeof cie !== "boolean") return null;
	const cae = o.chatAnimationEnabled;
	if (cae !== void 0 && typeof cae !== "boolean") return null;
	const cts = o.confineToScreen;
	if (cts !== void 0 && typeof cts !== "boolean") return null;
	const ve = o.voiceEnabled;
	if (ve !== void 0 && typeof ve !== "boolean") return null;
	const vn = o.voiceName;
	if (vn !== void 0 && !topFieldValid("voiceName", vn)) return null;
	const sp = o.speechProvider;
	if (sp !== void 0 && !topFieldValid("speechProvider", sp)) return null;
	const bp = o.balanceProvider;
	if (bp !== void 0 && !topFieldValid("balanceProvider", bp)) return null;
	const mem = o.memory;
	if (mem !== void 0 && !topFieldValid("memory", mem)) return null;
	const ec = o.environmentCity;
	if (ec !== void 0 && !topFieldValid("environmentCity", ec)) return null;
	const vv = o.voiceVolume;
	if (vv !== void 0 && !topFieldValid("voiceVolume", vv)) return null;
	const vwe = o.voiceWhisperEnabled;
	if (vwe !== void 0 && !topFieldValid("voiceWhisperEnabled", vwe)) return null;
	const vte = o.voiceTodoEnabled;
	if (vte !== void 0 && !topFieldValid("voiceTodoEnabled", vte)) return null;
	const vne = o.voiceNotifyEnabled;
	if (vne !== void 0 && !topFieldValid("voiceNotifyEnabled", vne)) return null;
	const te = o.trayEnabled;
	if (te !== void 0 && typeof te !== "boolean") return null;
	const ph = o.physics;
	if (ph !== void 0 && !physicsValid(ph)) return null;
	const aw = o.animationWeights;
	if (aw !== void 0 && !topFieldValid("animationWeights", aw)) return null;
	const fo = o.font;
	if (fo !== void 0 && !fontValid(fo)) return null;
	const wm = o.whisperModel;
	if (wm !== void 0 && !modelSelectionValid(wm)) return null;
	const cm = o.chatModel;
	if (cm !== void 0 && !modelSelectionValid(cm)) return null;
	const cmr = o.chatMemoryRounds;
	if (cmr !== void 0 && !topFieldValid("chatMemoryRounds", cmr)) return null;
	const cil = o.chatImageLimit;
	if (cil !== void 0 && !topFieldValid("chatImageLimit", cil)) return null;
	const nps = o.notePanelScale;
	if (nps !== void 0 && !topFieldValid("notePanelScale", nps)) return null;
	const cleanModel = (v) => ({
		provider: String(v.provider).trim(),
		model: String(v.model).trim()
	});
	const cleanWeights = (v) => ({
		idle: Number(v.idle),
		turn: Number(v.turn),
		move: Number(v.move)
	});
	const cleanMemory = (v) => {
		const pc = v.powercontext ?? {};
		return {
			provider: String(v.provider).trim(),
			powercontext: {
				endpoint: String(pc.endpoint).trim(),
				token: String(pc.token).trim(),
				optimizeQuery: pc.optimizeQuery === true
			}
		};
	};
	const outConfig = { pets: out };
	if (ne !== void 0) outConfig.notificationsEnabled = ne;
	if (nwf !== void 0) outConfig.notifyWhenFocused = nwf;
	if (cse !== void 0) outConfig.clickSoundEnabled = cse;
	if (nte !== void 0) outConfig.nameTooltipEnabled = nte;
	if (aus !== void 0) outConfig.automationSilent = aus;
	if (mn !== void 0) outConfig.menu = mn;
	if (wie !== void 0) outConfig.whisperImageEnabled = wie;
	if (cie !== void 0) outConfig.chatImageEnabled = cie;
	if (cae !== void 0) outConfig.chatAnimationEnabled = cae;
	if (cts !== void 0) outConfig.confineToScreen = cts;
	if (ve !== void 0) outConfig.voiceEnabled = ve;
	if (vn !== void 0) outConfig.voiceName = vn;
	if (vv !== void 0) outConfig.voiceVolume = vv;
	if (vwe !== void 0) outConfig.voiceWhisperEnabled = vwe;
	if (vte !== void 0) outConfig.voiceTodoEnabled = vte;
	if (vne !== void 0) outConfig.voiceNotifyEnabled = vne;
	if (sp !== void 0) outConfig.speechProvider = sp;
	if (bp !== void 0) outConfig.balanceProvider = bp;
	if (mem !== void 0) outConfig.memory = cleanMemory(mem);
	if (ec !== void 0) outConfig.environmentCity = String(ec).trim();
	if (te !== void 0) outConfig.trayEnabled = te;
	if (ph !== void 0) outConfig.physics = ph;
	if (aw !== void 0) outConfig.animationWeights = cleanWeights(aw);
	if (fo !== void 0) outConfig.font = fo;
	if (wm !== void 0) outConfig.whisperModel = cleanModel(wm);
	if (cm !== void 0) outConfig.chatModel = cleanModel(cm);
	if (cmr !== void 0) outConfig.chatMemoryRounds = Number(cmr);
	if (cil !== void 0) outConfig.chatImageLimit = Number(cil);
	if (nps !== void 0) outConfig.notePanelScale = Number(nps);
	const bodyOwned = new Set(["pets"]);
	if (ne !== void 0) bodyOwned.add("notificationsEnabled");
	if (nwf !== void 0) bodyOwned.add("notifyWhenFocused");
	if (cse !== void 0) bodyOwned.add("clickSoundEnabled");
	if (nte !== void 0) bodyOwned.add("nameTooltipEnabled");
	if (aus !== void 0) bodyOwned.add("automationSilent");
	if (mn !== void 0) bodyOwned.add("menu");
	if (wie !== void 0) bodyOwned.add("whisperImageEnabled");
	if (cie !== void 0) bodyOwned.add("chatImageEnabled");
	if (cae !== void 0) bodyOwned.add("chatAnimationEnabled");
	if (cts !== void 0) bodyOwned.add("confineToScreen");
	if (ve !== void 0) bodyOwned.add("voiceEnabled");
	if (vn !== void 0) bodyOwned.add("voiceName");
	if (vv !== void 0) bodyOwned.add("voiceVolume");
	if (vwe !== void 0) bodyOwned.add("voiceWhisperEnabled");
	if (vte !== void 0) bodyOwned.add("voiceTodoEnabled");
	if (vne !== void 0) bodyOwned.add("voiceNotifyEnabled");
	if (sp !== void 0) bodyOwned.add("speechProvider");
	if (bp !== void 0) bodyOwned.add("balanceProvider");
	if (mem !== void 0) bodyOwned.add("memory");
	if (ec !== void 0) bodyOwned.add("environmentCity");
	if (te !== void 0) bodyOwned.add("trayEnabled");
	if (ph !== void 0) bodyOwned.add("physics");
	if (aw !== void 0) bodyOwned.add("animationWeights");
	if (fo !== void 0) bodyOwned.add("font");
	if (wm !== void 0) bodyOwned.add("whisperModel");
	if (cm !== void 0) bodyOwned.add("chatModel");
	if (cmr !== void 0) bodyOwned.add("chatMemoryRounds");
	if (cil !== void 0) bodyOwned.add("chatImageLimit");
	if (nps !== void 0) bodyOwned.add("notePanelScale");
	if (existing && typeof existing === "object") for (const key of Object.keys(existing)) {
		if (bodyOwned.has(key)) continue;
		outConfig[key] = existing[key];
	}
	return outConfig;
}
function syncUserConfigFromDefault(paths) {
	const raw = readFileSync(paths.defaultFile, "utf8");
	mkdirSync(dirname(paths.userFile), { recursive: true });
	writeFileSync(paths.userFile, raw, "utf8");
}
function sliceMemoryRounds(messages, rounds) {
	return rounds > 0 ? messages.slice(-Math.floor(rounds) * 2) : [];
}
function removeRoundsByTs(messages, ts) {
	const doomed = new Set(ts);
	const messages_ = messages.filter((m) => !doomed.has(m.ts));
	return {
		messages: messages_,
		removed: messages.length - messages_.length
	};
}

//#endregion
//#region src/host/menu.ts
/**
* 第三方右键菜单注册表（进程内存态，DSH 重启即清空，不落盘）。
*
* 注册方用自己的 owner 注册菜单项，再用同一个 owner 查「我这一项被点了没有、在哪只宠物上点的」；
* 不负责菜单渲染与点击命中（两端按 target 过滤后自己拼「更多」）。必须始终成立：注册是 owner 级的
* 整体覆盖，菜单项生命周期与插件一致；点击是闩锁不是队列（连点两次只看到一次）；查询即清空（读取
* 即消费，没确认也没重投）；一个 owner 只该有一个消费者，两个进程同时查会互抢。
* 限额见下方常量；契约见 API.md 与 openapi.yaml。
* @module dsh-pet/src/host/menu
*/
/** owner 长度上限。 */
const OWNER_MAX = 64;
/** 单个菜单项 label 长度上限（面板宽 150–240px，再长会被省略号截断）。 */
const LABEL_MAX = 32;
/** 每 owner 菜单项上限。 */
const ITEMS_MAX = 20;
/** 全局 owner 上限。 */
const OWNERS_MAX = 32;
const MENU_WAIT_MAX_MS = 1e4;
/** 控制字符（换行、制表等会把菜单布局搞炸，一律拒绝）。 */
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
/** 合法的 target 取值。 */
const MENU_TARGETS = new Set([
	"web",
	"desktop",
	"both"
]);
/** 缺省 target = 两端都显示（= 加这个字段之前的行为）。 */
const DEFAULT_TARGET = "both";
/** 校验一个显示用字符串：必须是 string、trim 后非空、不超长、无控制字符。 */
function displayText(value, max) {
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (text === "" || text.length > max || CONTROL_CHARS.test(text)) return null;
	return text;
}
var MenuRegistry = class {
	constructor() {
		this.owners = new Map();
		this.waiters = new Map();
	}
	/**
	* 注册（整体覆盖）：`{ owner, labels: string[], target?: 'web' | 'desktop' | 'both' }`。
	*
	* 覆盖粒度是整个 owner：注册方每次用一份完整列表描述「我现在有什么」，不必关心上次注册了什么，
	* 也不会留下已下线的僵尸项。`target` 选填、缺省 `both`（老调用方零改动），与 labels 一起被覆盖。
	*/
	register(raw) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {
			ok: false,
			reason: "bad-request",
			message: "本文は { owner, labels, target? } の形式にしてください"
		};
		const body = raw;
		const owner = displayText(body.owner, OWNER_MAX);
		if (owner === null) return {
			ok: false,
			reason: "invalid-owner",
			message: `owner は 1～${OWNER_MAX} 文字の文字列で指定してください（制御文字不可）`
		};
		const rawLabels = body.labels;
		if (!Array.isArray(rawLabels) || rawLabels.length === 0) return {
			ok: false,
			reason: "invalid-labels",
			message: "labels は空でない配列で指定してください"
		};
		if (rawLabels.length > ITEMS_MAX) return {
			ok: false,
			reason: "too-many-items",
			message: `1 つの owner に指定できる項目は最大 ${ITEMS_MAX} 件です`
		};
		const labels = [];
		for (const rawLabel of rawLabels) {
			const label = displayText(rawLabel, LABEL_MAX);
			if (label === null) return {
				ok: false,
				reason: "invalid-label",
				message: `各 label は 1～${LABEL_MAX} 文字の文字列で指定してください（制御文字不可）`
			};
			if (!labels.includes(label)) labels.push(label);
		}
		if (!this.owners.has(owner) && this.owners.size >= OWNERS_MAX) return {
			ok: false,
			reason: "too-many-owners",
			message: `owner は最大 ${OWNERS_MAX} 件です`
		};
		const rawTarget = body.target;
		let target = DEFAULT_TARGET;
		if (rawTarget !== void 0 && rawTarget !== null) {
			if (typeof rawTarget !== "string" || !MENU_TARGETS.has(rawTarget)) return {
				ok: false,
				reason: "invalid-target",
				message: "target は web / desktop / both のいずれかにしてください（省略時は both）"
			};
			target = rawTarget;
		}
		this.owners.set(owner, {
			target,
			items: new Map(labels.map((label) => [label, null]))
		});
		return { ok: true };
	}
	/**
	* 清掉一个 owner 的全部菜单项（连它上面未取走的触发标记一起丢）。
	*
	* 幂等：owner 本来就不存在 → `removed: 0`，仍算成功，调用方重试注销时不该看到错误。
	* 挂在该 owner 上的长轮询会被叫醒，醒来后查不到 owner → 路由回 `unknown-owner`。
	*/
	clear(rawOwner) {
		const owner = displayText(rawOwner, OWNER_MAX);
		if (owner === null) return {
			ok: false,
			reason: "invalid-owner",
			message: `owner は 1～${OWNER_MAX} 文字の文字列で指定してください（制御文字不可）`
		};
		const entry = this.owners.get(owner);
		if (!entry) return {
			ok: true,
			removed: 0
		};
		const removed = entry.items.size;
		this.owners.delete(owner);
		const waiters = this.waiters.get(owner);
		this.waiters.delete(owner);
		if (waiters) for (const wake of [...waiters]) wake();
		return {
			ok: true,
			removed
		};
	}
	/** 全量快照（写进 state；顺序 = 注册顺序 + 列表顺序，两端渲染顺序与它一致）。 */
	snapshot() {
		const out = [];
		for (const [owner, entry] of this.owners) for (const label of entry.items.keys()) out.push({
			owner,
			label,
			target: entry.target
		});
		return out;
	}
	/**
	* 渲染端上报一次点击：把该项标成「被 petId 点了」，并叫醒该 owner 上挂着的长轮询。
	*
	* `delivered = false`（项不存在：菜单刚好被覆盖、还没注册）不算错误——渲染端拿的是上一拍
	* /state 快照，这一拍菜单已经变了，属于正常竞态，路由仍回 200。
	*/
	click(raw) {
		const body = raw && typeof raw === "object" ? raw : {};
		const owner = typeof body.owner === "string" ? body.owner : "";
		const label = typeof body.label === "string" ? body.label : "";
		const pet = typeof body.pet === "string" ? body.pet.trim() : "";
		const entry = this.owners.get(owner);
		if (!entry || !entry.items.has(label) || pet === "") return {
			ok: true,
			delivered: false
		};
		entry.items.set(label, pet);
		const waiters = this.waiters.get(owner);
		if (waiters) for (const wake of [...waiters]) wake();
		return {
			ok: true,
			delivered: true
		};
	}
	/**
	* 查询触发：返回 `{ label: petId | null }` 全量映射，返回即清空这些标记。
	*
	* `waitMs > 0` 且当下没有任何触发 → 挂起等待（被点、超时、被覆盖都会唤醒），超时后照常返回
	* 全 null 的映射。owner 不存在 → null（路由回 404，调用方据此知道要重新注册）。
	*/
	async poll(owner, waitMs) {
		const entry = this.owners.get(owner);
		if (!entry) return null;
		if (waitMs > 0 && !hasFired(entry.items)) await new Promise((resolve$1) => {
			const set = this.waiters.get(owner) ?? new Set();
			this.waiters.set(owner, set);
			const hold = {};
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				if (hold.timer !== void 0) clearTimeout(hold.timer);
				set.delete(finish);
				if (set.size === 0 && this.waiters.get(owner) === set) this.waiters.delete(owner);
				resolve$1();
			};
			hold.timer = setTimeout(finish, Math.min(waitMs, MENU_WAIT_MAX_MS));
			set.add(finish);
		});
		const current = this.owners.get(owner);
		if (!current) return null;
		const out = {};
		for (const [label, pet] of current.items) {
			out[label] = pet;
			current.items.set(label, null);
		}
		return out;
	}
};
/** 该 owner 当前有没有任意一项被点过。 */
function hasFired(items) {
	for (const pet of items.values()) if (pet !== null) return true;
	return false;
}

//#endregion
//#region src/host/page-visibility.ts
const PAGE_VISIBLE_TTL_MS = 6e4;
var PageVisibilityStore = class {
	constructor() {
		this.visible = false;
		this.updatedAtMs = 0;
	}
	/**
	* 记录一次上报。
	*
	* @param visible - 页面此刻是否被看见。
	* @param nowMs - 上报时刻；测试注入固定时钟。
	*/
	set(visible, nowMs = Date.now()) {
		this.visible = visible;
		this.updatedAtMs = nowMs;
	}
	/**
	* 读当前结论。
	*
	* @param nowMs - 判定时刻；测试注入固定时钟。
	* @returns 是否可见，以及不可见是否由过期造成。
	*/
	read(nowMs = Date.now()) {
		const expired = this.visible && nowMs - this.updatedAtMs >= PAGE_VISIBLE_TTL_MS;
		return {
			visible: this.visible && !expired,
			expired
		};
	}
};

//#endregion
//#region src/host/paths.ts
const PACKAGE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PACKAGE_ROOT_ASSETS = join(PACKAGE_ROOT, "assets");
const PACKAGE_MEMES_DIR = join(PACKAGE_ROOT_ASSETS, "memes");

//#endregion
//#region src/shared/playback.ts
const TERMINAL_STATUSES = [
	"ended",
	"failed",
	"cancelled"
];
const REPORTABLE_STATUSES = [
	"playing",
	"ended",
	"failed",
	"cancelled"
];

//#endregion
//#region src/host/playback/status.ts
const PLAYBACK_KEEP_MS = 60 * 1e3;
const MAX_PLAYBACK_WAIT_MS = 10 * 1e3;
/** 终态判定用集合。 */
const TERMINAL = new Set(TERMINAL_STATUSES);
/** 可上报判定用集合。 */
const REPORTABLE = new Set(REPORTABLE_STATUSES);
const isTerminalStatus = (s) => TERMINAL.has(s);
const isPlaybackStatus = (s) => s === "accepted" || REPORTABLE.has(s);
const isReportableStatus = (s) => REPORTABLE.has(s);

//#endregion
//#region src/host/playback/parse.ts
function parsePlaybackPath(rest) {
	const m = /^playback\/([^/]+)(\/report)?$/.exec(rest);
	if (!m) return void 0;
	return {
		playbackId: m[1] ?? "",
		isReport: m[2] === "/report"
	};
}
function parseWaitQuery(waitRaw, timeoutRaw) {
	if (waitRaw === null && timeoutRaw === null) return { kind: "none" };
	if (waitRaw === null || timeoutRaw === null) return {
		kind: "error",
		error: "wait と timeout は両方指定してください"
	};
	const wait = waitRaw.split(",").map((s) => s.trim()).filter((s) => s !== "");
	const bad = wait.find((s) => !isPlaybackStatus(s));
	if (wait.length === 0 || bad !== void 0) return {
		kind: "error",
		error: `wait の状態が不正です: ${bad ?? waitRaw}`
	};
	if (!/^\d+$/.test(timeoutRaw)) return {
		kind: "error",
		error: `timeout が不正です（0～${MAX_PLAYBACK_WAIT_MS} を指定してください）`
	};
	const timeoutMs = Number(timeoutRaw);
	if (!Number.isFinite(timeoutMs) || timeoutMs > MAX_PLAYBACK_WAIT_MS) return {
		kind: "error",
		error: `timeout が不正です（0～${MAX_PLAYBACK_WAIT_MS} を指定してください）`
	};
	return {
		kind: "ok",
		wait,
		timeoutMs
	};
}

//#endregion
//#region src/host/playback/store.ts
var PlaybackStore = class {
	constructor() {
		this.records = new Map();
		this.waiters = new Map();
		this.activeByPet = new Map();
		this.seq = 0;
	}
	/**
	* 受理一次点播：建记录（accepted），并把该宠物上一场（若仍在非终态）标为 cancelled/superseded。
	* @returns 新建的记录（调用方取 playbackId 下发给调用方）。
	*/
	create(petId, name$1) {
		this.sweep();
		const prev = this.activeByPet.get(petId);
		if (prev !== void 0) this.finish(prev, "cancelled", "superseded");
		const now = Date.now();
		const record = {
			playbackId: "pb-" + now.toString(36) + "-" + (++this.seq).toString(36),
			petId,
			name: name$1,
			status: "accepted",
			createdAt: now,
			updatedAt: now
		};
		this.records.set(record.playbackId, record);
		this.activeByPet.set(petId, record.playbackId);
		return record;
	}
	/** 查记录；不存在 / 已过期返回 undefined（路由回 404）。 */
	get(playbackId) {
		this.sweep();
		return this.records.get(playbackId);
	}
	/**
	* 渲染端上报一次状态。
	*
	* 终态之后的上报一律 ignored（迟到的 ended 不许覆盖 cancelled），与当前状态相同的上报同样
	* ignored；两种情况路由都回 200——对上报方来说「已经这样了」就是成功。
	*/
	report(playbackId, status, reason) {
		this.sweep();
		const record = this.records.get(playbackId);
		if (!record) return "unknown";
		const next = typeof status === "string" ? status : "";
		if (!isReportableStatus(next)) return "invalid";
		if (isTerminalStatus(record.status) || record.status === next) return "ignored";
		const why = typeof reason === "string" && reason !== "" ? reason : void 0;
		this.finish(playbackId, next, why);
		return "ok";
	}
	/**
	* 挂起一个等待者。
	* @returns 取消函数；编号不存在时返回 undefined（路由据此立刻回 404，不挂）。
	*/
	wait(args) {
		this.sweep();
		const record = this.records.get(args.playbackId);
		if (!record) return void 0;
		const waiter = {
			wait: new Set(args.wait),
			onWake: args.onWake,
			record,
			timer: void 0
		};
		let set = this.waiters.get(args.playbackId);
		if (!set) {
			set = new Set();
			this.waiters.set(args.playbackId, set);
		}
		set.add(waiter);
		waiter.timer = setTimeout(() => {
			this.dropWaiter(args.playbackId, waiter);
			waiter.onWake(waiter.record, false);
		}, Math.max(0, args.timeoutMs));
		waiter.timer.unref?.();
		return () => this.dropWaiter(args.playbackId, waiter);
	}
	/** 结束所有挂起的等待（插件卸载 / 宿主退出路径）；唤醒时 matched=false，调用方据此立刻收尾。 */
	cancelAll() {
		for (const [playbackId, set] of [...this.waiters]) for (const waiter of [...set]) {
			this.dropWaiter(playbackId, waiter);
			waiter.onWake(waiter.record, false);
		}
	}
	/**
	* 清理过期终态记录（惰性调用：create / get / report 各调一次，记录数很少，成本可忽略）。
	*
	* 必须先把还在等它的人叫醒：等待上限（10s）通常远小于保留时长（60s），但调用方完全可以在
	* 一条终态记录的保留窗口末尾注册一个等「别的状态」的等待者——不唤醒就成了永远等不到的悬挂等待者。
	*
	* @param now - 注入时间（单测用；缺省取当前时刻）。
	*/
	sweep(now = Date.now()) {
		for (const [playbackId, record] of this.records) {
			if (!isTerminalStatus(record.status)) continue;
			if (now - record.updatedAt < PLAYBACK_KEEP_MS) continue;
			const set = this.waiters.get(playbackId);
			if (set) for (const waiter of [...set]) {
				this.dropWaiter(playbackId, waiter);
				waiter.onWake(waiter.record, false);
			}
			this.records.delete(playbackId);
		}
	}
	/** 当前记录数（测试 / 观测用）。 */
	count() {
		return this.records.size;
	}
	/** 当前等待者数（测试 / 观测用：验证不泄漏）。 */
	waiterCount() {
		let n = 0;
		for (const set of this.waiters.values()) n += set.size;
		return n;
	}
	/**
	* 写入新状态：写状态、更新时间、终态时摘掉「当前活跃」、唤醒在等这个状态的人。
	* 这是唯一的状态写入点，所以等待者唤醒只在这里发生（不需要 diff、不需要比对）。
	*/
	finish(playbackId, status, reason) {
		const record = this.records.get(playbackId);
		if (!record) return;
		record.status = status;
		record.updatedAt = Date.now();
		if (status === "ended") record.endedAt = record.updatedAt;
		if (reason !== void 0) record.reason = reason;
		if (isTerminalStatus(status) && this.activeByPet.get(record.petId) === playbackId) this.activeByPet.delete(record.petId);
		const set = this.waiters.get(playbackId);
		if (!set) return;
		for (const waiter of [...set]) {
			if (!waiter.wait.has(status)) continue;
			this.dropWaiter(playbackId, waiter);
			waiter.onWake(waiter.record, true);
		}
	}
	/** 摘掉一个等待者（清定时器 + 从集合移除 + 空集合回收）。 */
	dropWaiter(playbackId, waiter) {
		if (waiter.timer !== void 0) {
			clearTimeout(waiter.timer);
			waiter.timer = void 0;
		}
		const set = this.waiters.get(playbackId);
		if (!set) return;
		set.delete(waiter);
		if (set.size === 0) this.waiters.delete(playbackId);
	}
};

//#endregion
//#region src/host/http.ts
const MIME = {
	".webm": "video/webm",
	".mov": "video/quicktime",
	".mp4": "video/mp4",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".wav": "audio/wav",
	".json": "application/json; charset=utf-8",
	".jsonc": "application/json; charset=utf-8",
	".ttf": "font/ttf",
	".woff": "font/woff",
	".woff2": "font/woff2"
};
const IMAGE_HEAD_BYTES = 16;
function imageTypeOf(header, size) {
	if (size >= 8 && header.readUInt32BE(0) === 2303741511 && header.readUInt32BE(4) === 218765834) return "image/png";
	if (size >= 3 && header[0] === 255 && header[1] === 216 && header[2] === 255) return "image/jpeg";
	if (size >= 6) {
		const tag = header.toString("latin1", 0, 6);
		if (tag === "GIF87a" || tag === "GIF89a") return "image/gif";
	}
	if (size >= 12 && header.toString("latin1", 0, 4) === "RIFF" && header.toString("latin1", 8, 12) === "WEBP") return "image/webp";
	return void 0;
}
function imageExtOf(contentType) {
	if (contentType === "image/png") return ".png";
	if (contentType === "image/jpeg") return ".jpg";
	if (contentType === "image/webp") return ".webp";
	if (contentType === "image/gif") return ".gif";
	return void 0;
}
function resolveAsset(root, rel) {
	if (rel.length === 0) return void 0;
	const candidate = normalize(join(root, rel));
	const rootWithSep = root.endsWith(sep) ? root : root + sep;
	if (candidate !== root && !candidate.startsWith(rootWithSep)) return void 0;
	return candidate;
}
function resolveExisting(root, rel) {
	const candidate = resolveAsset(root, rel);
	return candidate && existsSync(candidate) ? candidate : void 0;
}
function parseRange(header, totalBytes) {
	if (!header || totalBytes <= 0) return null;
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) return null;
	const startText = match[1] ?? "";
	const endText = match[2] ?? "";
	if (startText === "" && endText === "") return null;
	if (startText === "") {
		const suffixLength = Number(endText);
		if (!Number.isFinite(suffixLength) || suffixLength <= 0) return null;
		return {
			start: Math.max(0, totalBytes - suffixLength),
			end: totalBytes - 1
		};
	}
	const start = Number(startText);
	const end = endText === "" ? totalBytes - 1 : Number(endText);
	if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
	if (start > end || start >= totalBytes) return "unsatisfiable";
	return {
		start,
		end: Math.min(end, totalBytes - 1)
	};
}
function sendFile(req, res, file, contentType) {
	const stream = createReadStream(file);
	stream.once("open", (fd) => {
		if (res.destroyed || res.writableEnded) {
			stream.destroy();
			return;
		}
		let totalBytes;
		try {
			totalBytes = fstatSync(fd).size;
		} catch {
			res.writeHead(200, {
				"content-type": contentType,
				"cache-control": "public, max-age=3600"
			});
			stream.pipe(res);
			return;
		}
		const decision = parseRange(req.headers.range, totalBytes);
		if (decision === "unsatisfiable") {
			stream.destroy();
			res.writeHead(416, {
				"content-type": contentType,
				"content-range": `bytes */${totalBytes}`,
				"accept-ranges": "bytes",
				"cache-control": "public, max-age=3600"
			});
			res.end();
			return;
		}
		if (decision !== null) {
			stream.destroy();
			const ranged = createReadStream(file, {
				start: decision.start,
				end: decision.end
			});
			res.writeHead(206, {
				"content-type": contentType,
				"content-length": decision.end - decision.start + 1,
				"content-range": `bytes ${decision.start}-${decision.end}/${totalBytes}`,
				"accept-ranges": "bytes",
				"cache-control": "public, max-age=3600"
			});
			ranged.pipe(res);
			ranged.on("error", () => res.destroy());
			res.on("close", () => ranged.destroy());
			return;
		}
		res.writeHead(200, {
			"content-type": contentType,
			"content-length": totalBytes,
			"accept-ranges": "bytes",
			"cache-control": "public, max-age=3600"
		});
		stream.pipe(res);
	});
	stream.on("error", () => res.destroy());
	res.on("close", () => stream.destroy());
}
function sendJson(res, status, obj$1, headers = {}) {
	const body = JSON.stringify(obj$1);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body),
		...headers
	});
	res.end(body);
}
function sendText(res, status, body) {
	res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
	res.end(body);
}
const MAX_BODY_BYTES = 10 * 1024 * 1024;
function readBody(req) {
	return new Promise((resolve2, reject) => {
		const chunks = [];
		let size = 0;
		let settled = false;
		/**
		* 落地一次：'close' 在正常应答后也会触发，靠标志位拒绝二次落地。
		* 不摘监听——请求对象随连接回收，摘监听反而要求调用方提供完整的 on/off 对（测试桩通常只有 on）。
		*/
		const settle = (finish) => {
			if (settled) return;
			settled = true;
			finish();
		};
		const onData = (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				settle(() => reject(Object.assign(new Error("リクエスト本文が大きすぎます"), { code: "body-too-large" })));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		};
		const onEnd = () => settle(() => resolve2(Buffer.concat(chunks).toString("utf8")));
		const onError = (error) => settle(() => reject(error));
		const onAborted = () => settle(() => reject(Object.assign(new Error("クライアントが中断しました"), { code: "client-aborted" })));
		req.on("data", onData);
		req.on("end", onEnd);
		req.on("error", onError);
		req.on("close", onAborted);
		req.on("aborted", onAborted);
	});
}

//#endregion
//#region src/host/state.ts
const MAX_STATE_WAIT_MS = 10 * 1e3;
function parseStateWaitQuery(sinceRaw, timeoutRaw) {
	if (sinceRaw === null && timeoutRaw === null) return { kind: "none" };
	if (sinceRaw === null || timeoutRaw === null) return {
		kind: "error",
		error: "since と timeout は両方指定してください"
	};
	if (!/^\d+$/.test(sinceRaw)) return {
		kind: "error",
		error: "since が不正です（0 以上の整数を指定してください）"
	};
	if (!/^\d+$/.test(timeoutRaw)) return {
		kind: "error",
		error: `timeout が不正です（0～${MAX_STATE_WAIT_MS} を指定してください）`
	};
	const since = Number(sinceRaw);
	const timeoutMs = Number(timeoutRaw);
	if (!Number.isFinite(since)) return {
		kind: "error",
		error: "since が不正です（0 以上の整数を指定してください）"
	};
	if (!Number.isFinite(timeoutMs) || timeoutMs > MAX_STATE_WAIT_MS) return {
		kind: "error",
		error: `timeout が不正です（0～${MAX_STATE_WAIT_MS} を指定してください）`
	};
	return {
		kind: "ok",
		since,
		timeoutMs
	};
}
/** 空叶子：counter=0 表示从未写过——前端首拉把它当基线，之后 counter 变化才渲染。 */
const emptyLeaf = () => ({
	counter: 0,
	data: null
});
var PollStateStore = class {
	constructor() {
		this.last = 0;
		this.sections = {
			balance: emptyLeaf(),
			workStatus: emptyLeaf(),
			notify: emptyLeaf(),
			config: emptyLeaf(),
			menu: emptyLeaf(),
			focusSession: emptyLeaf(),
			env: emptyLeaf()
		};
		this.pets = new Map();
		this.waiters = new Set();
	}
	/** 下一个 counter。 */
	next() {
		this.last = Math.max(Date.now(), this.last + 1);
		return this.last;
	}
	/**
	* 写一个全局叶子（余额 / 工作状态 / 通知 / 配置变更信号）。
	* 整体替换叶子对象而不是原地改字段：`read()` 拿到的引用因此不会半新半旧。
	*/
	writeSection(name$1, data) {
		this.sections[name$1] = {
			counter: this.next(),
			data
		};
		this.wakeWaiters();
	}
	/** 写一只宠物的叶子（宠物条目不存在则自动建立，所有槽位一起建好，形状恒定）。 */
	writePet(petId, leaf, data) {
		let entry = this.pets.get(petId);
		if (!entry) {
			entry = {
				say: emptyLeaf(),
				anim: emptyLeaf(),
				position: emptyLeaf(),
				throw: emptyLeaf(),
				lock: emptyLeaf(),
				sleep: emptyLeaf()
			};
			this.pets.set(petId, entry);
		}
		entry[leaf] = {
			counter: this.next(),
			data
		};
		this.wakeWaiters();
	}
	/**
	* 当前 S（GET /state 的响应体）。
	* sections 是浅拷贝、pets 是新建对象——叶子对象本身共享，但写入永远整体替换，
	* 所以消费端不会读到写了一半的叶子。
	*/
	read() {
		return {
			counter: this.last,
			sections: { ...this.sections },
			pets: Object.fromEntries(this.pets)
		};
	}
	/**
	* 挂起一个等待者：直到 `last` 变得不等于 `since`、或超时、或调用方取消。
	*
	* 三种收尾对调用方是同一件事（去 `read()` 拿最新状态），所以回调不带参数。
	*
	* @returns 取消函数（清掉超时定时器并摘掉等待者）。
	*/
	wait(args) {
		const waiter = {
			since: args.since,
			onWake: args.onWake,
			timer: void 0
		};
		this.waiters.add(waiter);
		waiter.timer = setTimeout(() => {
			this.dropWaiter(waiter);
			waiter.onWake();
		}, Math.max(0, args.timeoutMs));
		if (process.env.NODE_TEST_CONTEXT === void 0) waiter.timer.unref?.();
		return () => this.dropWaiter(waiter);
	}
	/**
	* 结束所有挂起的等待（插件卸载 / 宿主退出路径）。
	* 唤醒时不给区分标志：调用方据此立刻收尾，而不是留一个悬挂的响应。
	*/
	cancelAll() {
		for (const waiter of [...this.waiters]) {
			this.dropWaiter(waiter);
			waiter.onWake();
		}
	}
	/** 当前等待者数（测试 / 观测用：验证不泄漏）。 */
	waiterCount() {
		return this.waiters.size;
	}
	/**
	* 唤醒所有已经过期的等待者（唯一调用点是两个 write 方法，且必须在叶子写定之后）。
	* `since === this.last` 的跳过：那种等待者已经是最新的，叫醒它等于空转。
	* 必须写在 `this.sections[name] = …` 之后：放在 next() 里会让回调先于赋值执行，调用方读到旧状态。
	*/
	wakeWaiters() {
		if (this.waiters.size === 0) return;
		for (const waiter of [...this.waiters]) {
			if (waiter.since === this.last) continue;
			this.dropWaiter(waiter);
			waiter.onWake();
		}
	}
	/** 摘掉一个等待者（清定时器 + 从集合移除）。 */
	dropWaiter(waiter) {
		if (waiter.timer !== void 0) {
			clearTimeout(waiter.timer);
			waiter.timer = void 0;
		}
		this.waiters.delete(waiter);
	}
};

//#endregion
//#region src/host/work-status.ts
const HOST_WORK_STATUS_STATES = [
	"thinking",
	"working",
	"result",
	"waiting",
	"success",
	"error"
];
/** 回合结束原因 → 档位；null = 该会话回合已结束，由调用方清理回空闲——残留上一档会让回合被
*  打断后永远卡在 working。 */
function turnEndState(kind) {
	if (kind === "completed") return "success";
	if (kind === "error" || kind === "max-tokens" || kind === "timeout") return "error";
	return null;
}
/** ask_user_question 工具名：模型在等用户选择题答复 → 归为 waiting（等待确认）而非普通工作。 */
const USER_QUESTION_TOOL$1 = "ask_user_question";
const GOAL_UPDATE_TOOL = "update_goal";
function goalUpdateAction(args) {
	try {
		const o = JSON.parse(args);
		const action = String(o?.action ?? "");
		if (action === "complete" || action === "blocked") return action;
	} catch {}
	return null;
}
function completedState(turn) {
	if (!turn?.goalRound) return "success";
	if (turn.closing === "blocked") return "error";
	if (turn.closing === "complete") return "success";
	return "result";
}
function reduceWorkStatus(event, turn) {
	switch (event?.type) {
		case "turn/start": return "thinking";
		case "tool/call": {
			if (String(event?.data?.name ?? "") === USER_QUESTION_TOOL$1) return "waiting";
			return "working";
		}
		case "tool/result": return "result";
		case "approval/asked": return "waiting";
		case "turn/end": {
			const reason = turnEndState(String(event?.data?.reason?.kind ?? ""));
			if (reason === "success") return completedState(turn);
			return reason;
		}
		default: return null;
	}
}
const TASK_TEXT_MAX = 40;
function currentTaskFromTodo(event) {
	const todos = Array.isArray(event?.data?.todos) ? event.data.todos : [];
	let current;
	for (const t of todos) if (t?.status === "in_progress") current = t;
	if (!current) current = todos.find((t) => t?.status === "pending");
	const content = String(current?.content ?? "").trim();
	if (!content) return null;
	const points = Array.from(content);
	return points.length > TASK_TEXT_MAX ? `${points.slice(0, TASK_TEXT_MAX).join("")}…` : content;
}
const WORK_STATUS_PRIORITY = {
	waiting: 60,
	error: 50,
	success: 45,
	working: 40,
	thinking: 30,
	result: 25
};
function pickDisplayed(entries) {
	let best;
	for (const entry of entries) if (!best || WORK_STATUS_PRIORITY[entry.state] > WORK_STATUS_PRIORITY[best.state] || WORK_STATUS_PRIORITY[entry.state] === WORK_STATUS_PRIORITY[best.state] && entry.seq > best.seq) best = entry;
	return best;
}
var WorkStatusStore = class {
	constructor() {
		this.sessions = new Map();
		this.snap = {
			state: null,
			task: null,
			sessionId: null,
			ts: 0
		};
	}
	/** 该会话当前是否有活动条目（决定 todo/write 是否还值得更新它的文案）。 */
	has(sessionId) {
		return this.sessions.has(sessionId);
	}
	/** 该会话当前档位（无条目 / 已清返回 undefined）。 */
	stateOf(sessionId) {
		return this.sessions.get(sessionId)?.state;
	}
	/** 该会话当前任务详情（无条目返回 null）。 */
	taskOf(sessionId) {
		return this.sessions.get(sessionId)?.task ?? null;
	}
	/** 写会话状态（保留该会话已有的 task）；同状态且 seq 不更新则不写并返回 false（防刷屏）。 */
	setState(sessionId, state, seq = 0) {
		const prev = this.sessions.get(sessionId);
		if (prev?.state === state && prev.seq >= seq) return false;
		this.sessions.set(sessionId, {
			state,
			seq,
			task: prev?.task ?? null,
			sessionId
		});
		this.refresh();
		return true;
	}
	/** 写该会话的任务详情（null = 清空）；会话无活动条目 → 不动（它不会被展示）。 */
	setTask(sessionId, task) {
		const prev = this.sessions.get(sessionId);
		if (!prev || prev.task === task) return false;
		this.sessions.set(sessionId, {
			...prev,
			task
		});
		this.refresh();
		return true;
	}
	/** 清掉某会话（回合结束 / 终态过期）：它的 task 一并消失，不会残留到后续活动里。 */
	clear(sessionId) {
		if (!this.sessions.delete(sessionId)) return false;
		this.refresh();
		return true;
	}
	/** 展示快照（对象引用稳定，供 /work-status 直接序列化）。 */
	snapshot() {
		return this.snap;
	}
	/** 重算展示：state / task / sessionId 任一变化才更新 ts（轮询侧据此触发，两端都靠它刷新）。 */
	refresh() {
		const best = pickDisplayed(this.sessions.values());
		const nextState = best?.state ?? null;
		const nextTask = best?.task ?? null;
		const nextSession = best?.sessionId ?? null;
		if (nextState === this.snap.state && nextTask === this.snap.task && nextSession === this.snap.sessionId) return;
		this.snap.state = nextState;
		this.snap.task = nextTask;
		this.snap.sessionId = nextSession;
		this.snap.ts = Date.now();
	}
};

//#endregion
//#region src/host/plugin/setup.ts
function createHostSetup(ctx) {
	const dshHome = resolveDshHome();
	const userRoot = currentPetDataDir(dshHome);
	const reusedLog = isFileLogger(ctx.logger) ? ctx.logger : void 0;
	const log = reusedLog ?? createFileLogger({
		file: join(userRoot, "logs.txt"),
		base: ctx.logger,
		debugEnabled: process.env.DSH_PET_LOG_DEBUG === "1"
	});
	setDefaultLogger(log);
	if (!reusedLog) ctx.effect(() => () => {
		log.flush();
		log.dispose();
	}, "dsh-pet: log file");
	/**
	* 软取宿主提供的可选服务（DSH 的 `ctx.get(name, required)` 语义：缺失返回 undefined，不抛）。
	*
	* 不能直接读 `ctx.xxx`：DSH 的 ctx 是严格 getter，读未写进 inject 的服务会抛异常而非返回 undefined
	* ——独立模式独有的 standaloneAi / shutdownApp 都没进 inject，裸读会让碎碎念 tick 每拍抛错、
	* /quit 回 500 而不是 {canQuit:false}。测试里的 fake ctx 没有 get，回落成属性读取即可。
	*/
	const optionalService = (name$1) => {
		const get = ctx.get;
		if (typeof get === "function") return get.call(ctx, name$1, false);
		return ctx[name$1];
	};
	/** 独立模式的碎碎念授权策略（可选能力）：DSH 宿主里是 undefined → 回落到只看 pet.whisperEnabled。 */
	const standaloneAiPolicy = () => optionalService("standaloneAi");
	/** 独立模式的余额凭证（可选能力）：DSH 宿主里是 undefined → 回落到模型服务商与 credential store。
	*  传 provider 时取该服务那一栏的密钥——余额服务商可以与对话服务商不同。 */
	const standaloneAiBalance = (provider) => {
		const service = optionalService("standaloneAi");
		return service?.balanceAuth?.(provider);
	};
	/** 独立模式单独保存的 DeepSeek 语音密钥：对话与语音可以用不同服务商。 */
	const standaloneDeepseekKey = () => {
		const service = optionalService("standaloneAi");
		const key = service?.deepseekKey?.();
		return key ? key : void 0;
	};
	const userConfigPath = join(userRoot, "main-config.jsonc");
	const legacyUserConfigPath = join(userRoot, "main-config.json");
	const petConfigDir = join(userRoot, "pet");
	const configPaths = {
		defaultFile: join(PACKAGE_ROOT, "assets", "config.jsonc"),
		userFile: userConfigPath,
		legacyUserFile: legacyUserConfigPath,
		petDir: petConfigDir
	};
	migrateUserConfig(configPaths, (msg) => log.info("[dsh-pet] " + msg));
	const thumbUserRoot = join(userRoot, "main-animation");
	const memesUserRoot = join(userRoot, "memes");
	/**
	* 表情包目录链，与动画素材（/thumb）同一套归属语义：`pet/<素材根>-memes/` 存在则只查它；
	* 否则用户目录优先、包内兜底。池（readMemePool）与路由（/pic/memes）必须走同一个函数，
	* 否则池里能选的名字路由取不到，气泡配图会图裂。
	* 素材根来自 URL 段，必须先过 resolveAsset，避免 Windows 上 %5C 解出的反斜杠逃出用户根。
	*/
	const memeDirsFor = (assetRoot) => {
		const own$1 = resolveAsset(petConfigDir, assetRoot + "-memes");
		if (own$1 !== void 0 && existsSync(own$1)) return [own$1];
		return [memesUserRoot, PACKAGE_MEMES_DIR];
	};
	const state = new PollStateStore();
	const menuRegistry = new MenuRegistry();
	ctx.provide("petApi7340", {
		balance: {
			register: registerBalanceProvider,
			list: listBalanceProviders
		},
		voice: {
			register: registerVoiceProvider,
			list: listCatalog
		},
		speech: {
			register: registerSpeechProvider,
			list: listSpeechCatalog
		},
		memory: {
			register: registerChatMemoryProvider,
			list: listChatMemoryProviders,
			resolve: resolveChatMemoryProvider
		}
	});
	const playback = new PlaybackStore();
	const pageVisibility = new PageVisibilityStore();
	const workStatus = new WorkStatusStore();
	/** 外部写入槽：固定会话 id，最后写入者生效；不做多写者仲裁/租约/会话管理 */
	const EXTERNAL_WORK_SESSION = "api";
	let externalWorkSeq = 0;
	/** 推进外部写入序号并返回新值：每发生一次外部写入前进一拍，前端据此判断是否新的一次写入。 */
	const nextExternalWorkSeq = () => externalWorkSeq += 1;
	return {
		userRoot,
		log,
		configPaths,
		userConfigPath,
		petConfigDir,
		thumbUserRoot,
		memesUserRoot,
		memeDirsFor,
		optionalService,
		standaloneAiPolicy,
		standaloneAiBalance,
		standaloneDeepseekKey,
		state,
		menuRegistry,
		playback,
		pageVisibility,
		workStatus,
		EXTERNAL_WORK_SESSION,
		nextExternalWorkSeq
	};
}

//#endregion
//#region src/host/fetch-json.ts
/**
* 出站 JSON GET 的唯一入口：带超时与一次重试，非 2xx 与解析失败一律抛错。
*
* 天气与定位共用这里；余额那份自带 Bearer 头，不强行合并。
* 始终成立：成功时返回已解析的 JSON 值；错误文案只带端点名与状态码，不带完整 URL 与响应体。
* @module dsh-pet/src/host/fetch-json
*/
/** 单次请求超时（ms）：境外接口冷启动实测 3~6s，留足余量。 */
const TIMEOUT_MS = 15e3;
/** 失败重试次数：只补一次网络抖动，再多会把一次查询拖到半分钟。 */
const RETRIES = 1;
/** 重试前的等待（ms）。 */
const RETRY_DELAY_MS = 400;
var FetchJsonError = class extends Error {
	/**
	* @param code - 失败分类。
	* @param message - 给日志与用户看的一句话，不得含查询参数与响应体。
	* @param cause - 原始异常，便于排查。
	*/
	constructor(code, message, cause) {
		super(message, { cause });
		this.name = "FetchJsonError";
		this.code = code;
	}
};
async function fetchJson(url, options) {
	const fetchImpl = options.fetchImpl ?? fetch;
	const sleep = options.sleep ?? delayOf;
	const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
	let last;
	for (let attempt = 0; attempt <= RETRIES; attempt++) try {
		return await fetchOnce(fetchImpl, url, timeoutMs, options.label);
	} catch (e) {
		last = e instanceof FetchJsonError ? e : new FetchJsonError("network", options.label + " へのリクエストに失敗しました", e);
		if (last.code !== "timeout" && last.code !== "network" || attempt === RETRIES) break;
		await sleep(RETRY_DELAY_MS);
	}
	throw last ?? new FetchJsonError("network", options.label + " へのリクエストに失敗しました");
}
/** 单次抓取：区分超时、状态码、JSON 语法与传输错误。 */
async function fetchOnce(fetchImpl, url, timeoutMs, label) {
	const signal = AbortSignal.timeout(timeoutMs);
	let response;
	try {
		response = await fetchImpl(url, {
			signal,
			headers: { "user-agent": "dsh-pet" }
		});
	} catch (e) {
		const timedOut = signal.aborted || e instanceof Error && e.name === "TimeoutError";
		throw new FetchJsonError(timedOut ? "timeout" : "network", label + (timedOut ? " のリクエストがタイムアウトしました" : " へのリクエストに失敗しました"), e);
	}
	if (!response.ok) throw new FetchJsonError("http-status", label + " が HTTP " + response.status + " を返しました");
	try {
		return await response.json();
	} catch (e) {
		if (signal.aborted || e instanceof Error && e.name === "TimeoutError") throw new FetchJsonError("timeout", label + " のリクエストがタイムアウトしました", e);
		if (e instanceof SyntaxError) throw new FetchJsonError("bad-json", label + " のレスポンスは JSON ではありません", e);
		throw new FetchJsonError("network", label + " のレスポンスを読み取れませんでした", e);
	}
}
/** 缺省等待实现。 */
function delayOf(ms) {
	return new Promise((resolve$1) => setTimeout(resolve$1, ms));
}

//#endregion
//#region src/host/ip-city.ts
/** 缓存有效期（ms）：IP 与城市的对应关系变得很慢。 */
const CACHE_TTL_MS$1 = 6 * 60 * 60 * 1e3;
/** 首选端点：免费、免 key、中文地名；代价是只能走明文 HTTP。 */
const IP_API_URL = "http://ip-api.com/json/?lang=zh-CN&fields=status,city,regionName,country";
/** 兜底端点：HTTPS、免 key，城市为英文。 */
const IP_WHO_URL = "https://ipwho.is/";
/** 最近一次成功结果；进程内单条，键就是“这台机器当前出口”。 */
let cached$1 = null;
/** 进行中的请求；并发调用共享它，避免同时打两个端点。 */
let inFlight$1 = null;
async function locateCity(deps = {}) {
	const now = deps.now ?? Date.now;
	if (deps.force !== true && cached$1 !== null && now() - cached$1.at < CACHE_TTL_MS$1) return cached$1.value;
	if (inFlight$1 !== null) return inFlight$1;
	const pending = locateFresh(deps).finally(() => {
		inFlight$1 = null;
	});
	inFlight$1 = pending;
	return pending;
}
/** 依次问两个端点，任一成功即写缓存。 */
async function locateFresh(deps) {
	const now = deps.now ?? Date.now;
	const value = await askIpApi(deps) ?? await askIpWho(deps);
	if (value !== null) cached$1 = {
		value,
		at: now()
	};
	return value;
}
/** ip-api.com：`status` 不是 success 视作没查到。 */
async function askIpApi(deps) {
	try {
		const body = recordOf$2(await fetchJson(IP_API_URL, {
			label: "ip-api",
			fetchImpl: deps.fetchImpl,
			sleep: deps.sleep
		}));
		if (body === void 0 || body.status !== "success") return null;
		const city = textOf$2(body.city);
		if (city === void 0) return null;
		return {
			city,
			region: textOf$2(body.regionName) ?? "",
			country: textOf$2(body.country) ?? ""
		};
	} catch {
		return null;
	}
}
/** ipwho.is：`success` 不为 true 或没有城市时视作没查到。 */
async function askIpWho(deps) {
	try {
		const body = recordOf$2(await fetchJson(IP_WHO_URL, {
			label: "ipwho.is",
			fetchImpl: deps.fetchImpl,
			sleep: deps.sleep
		}));
		if (body === void 0 || body.success !== true) return null;
		const city = textOf$2(body.city);
		if (city === void 0) return null;
		return {
			city,
			region: textOf$2(body.region) ?? "",
			country: textOf$2(body.country) ?? ""
		};
	} catch {
		return null;
	}
}
/** 取普通对象；数组、null 与其它类型返回 undefined。 */
function recordOf$2(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
/** 取非空字符串；其它类型或空串返回 undefined。 */
function textOf$2(value) {
	return typeof value === "string" && value.trim() !== "" ? value : void 0;
}

//#endregion
//#region src/host/uapi.ts
/** エンドポイント：city なしなら上流がクライアント IP から自動判定します（実測では ip-api より正確で、学術ネットワークの IP でも南昌に落ちます）。 */
const UAPI_URL = "https://uapis.cn/api/v1/misc/weather?extended=true";
/** 結果キャッシュの有効期限（ms）：上流は観測所データで 5〜10 分ごとに更新、会話は高頻度に使うため 1 時間は古すぎます。 */
const CACHE_TTL_MS = 10 * 60 * 1e3;
/** ビューフォート風力階級 0–12 の風速区間の中間値（km/h）。表外の階級は 12 級でフォールバック。 */
const WIND_KPH_BY_LEVEL = [
	.5,
	3,
	8.5,
	15.5,
	24.5,
	34.5,
	44.5,
	55.5,
	68,
	81,
	94,
	108,
	118
];
/** 中国の風名 → ビューフォート級数。上流は「微風」のような中国語の表記も返します。 */
const WIND_LEVEL_BY_NAME = new Map([
	["无风", 0],
	["软风", 1],
	["轻风", 2],
	["微风", 3],
	["和风", 4],
	["清风", 5],
	["强风", 6],
	["疾风", 7],
	["大风", 8],
	["烈风", 9],
	["狂风", 10],
	["暴风", 11],
	["飓风", 12]
]);
/**
* UAPI アイコンコード → 既存の WMO コード。フロントの 27 アイコンは WMO で描くため、宿主側で換算します。
*
* 上流は和風・QWeather 系の 100–999 番号を使います。同義コードは同じ段にまとめ（小雨と霧雨はどちらも WMO 61）、
* 表外のコードは 3（どんよりしたくもり）に落とし、未知のコードでアイコンが空にならないようにします。
*/
const WMO_BY_UAPI_ICON = new Map([
	[100, 0],
	[150, 0],
	[101, 1],
	[102, 1],
	[103, 2],
	[104, 3],
	[300, 80],
	[301, 81],
	[302, 95],
	[303, 95],
	[304, 96],
	[305, 61],
	[309, 61],
	[306, 63],
	[314, 63],
	[307, 65],
	[308, 65],
	[310, 65],
	[311, 65],
	[312, 65],
	[315, 65],
	[316, 65],
	[317, 65],
	[318, 65],
	[399, 61],
	[313, 66],
	[400, 71],
	[408, 71],
	[499, 71],
	[404, 71],
	[405, 71],
	[406, 71],
	[401, 73],
	[409, 73],
	[402, 75],
	[403, 75],
	[410, 75],
	[407, 85],
	[500, 45],
	[501, 45],
	[509, 45],
	[514, 45],
	[515, 45],
	[502, 45],
	[511, 45],
	[512, 45],
	[513, 45],
	[503, 45],
	[504, 45],
	[507, 45],
	[508, 45]
]);
/** 直近の成功結果（「自動判定」の 1 キーのみ、プロセス内で 1 件）。 */
let cached = null;
/** 進行中のリクエスト。同時呼び出しで共有し、上流へ二重に投げないようにします。 */
let inFlight = null;
function resetUapiCache() {
	cached = null;
	inFlight = null;
}
async function fetchUapiWeather(deps = {}) {
	const now = deps.now ?? Date.now;
	if (deps.force !== true && cached !== null && now() - cached.at < CACHE_TTL_MS) return cached.value;
	if (inFlight !== null) return inFlight;
	const pending = requestUapi(deps).then((value) => {
		if (value !== null) cached = {
			value,
			at: now()
		};
		return value;
	}).finally(() => {
		inFlight = null;
	});
	inFlight = pending;
	return pending;
}
/** 実際に上流へ 1 回アクセスします。例外はすべて null にします。 */
async function requestUapi(deps) {
	const city = (deps.city ?? "").trim();
	const url = city === "" ? UAPI_URL : UAPI_URL + "&city=" + encodeURIComponent(city);
	let body;
	try {
		body = recordOf$1(await fetchJson(url, {
			label: "uapis.cn",
			fetchImpl: deps.fetchImpl,
			sleep: deps.sleep
		}));
	} catch {
		return null;
	}
	return body === void 0 ? null : toEnvironment(body, (deps.now ?? Date.now)());
}
/**
* 上流のレスポンス → 都市とスナップショット。
*
* 必須項目（都市、天気テキスト、気温、湿度）が 1 つでも欠ければ全体を失敗扱いにします。中途半端な天気はフロントへ渡しません。
* 体感温度がなければ気温で補います（上流が extended を返さないときだけ欠ける可能性がありますが、ここでは常に expanded を付けます）。
*
* @param body - 上流の JSON オブジェクト。
* @param nowMs - 相対更新時刻の換算に使う現在時刻。
* @returns 正規化した結果。項目不足なら null。
*/
function toEnvironment(body, nowMs) {
	const city = textOf$1(body.city);
	const summary = textOf$1(body.weather);
	const temperatureC = numOf(body.temperature);
	const humidityPercent = numOf(body.humidity);
	if (city === void 0 || summary === void 0 || temperatureC === void 0 || humidityPercent === void 0) return null;
	const apparentC = numOf(body.feels_like) ?? temperatureC;
	return {
		region: textOf$1(body.province) ?? "",
		city,
		weather: {
			city,
			summary,
			temperatureC,
			apparentC,
			humidityPercent,
			windKph: windKphOf(textOf$1(body.wind_power)),
			code: wmoOf(numOf(body.weather_icon)),
			observedAt: observedAtOf(body.report_time, nowMs)
		}
	};
}
/**
* 風力テキスト → 風速（km/h）。
*
* 上流は 3 通りの書き方があります：中国の風名（「微風」）、数字級（「2級」「Level 1」）、区間（「4-5」）。
* @param text - 上流の wind_power。欠落や空白は判別不能として扱います。
* @returns 0–118。判別不能なら 0（「無風」は 0.5 で、両者を混同しません）。
*/
function windKphOf(text) {
	const raw = text?.trim() ?? "";
	if (raw === "") return 0;
	const named = WIND_LEVEL_BY_NAME.get(raw);
	if (named !== void 0) return WIND_KPH_BY_LEVEL[named] ?? 0;
	const range = /(\d+)\s*[-~～至到]\s*(\d+)/.exec(raw);
	if (range !== null) return (kphOfLevel(Number(range[1])) + kphOfLevel(Number(range[2]))) / 2;
	const single = /(\d+)/.exec(raw);
	return single === null ? 0 : kphOfLevel(Number(single[1]));
}
/** 風力級数 → 風速。範囲外は 0–12 に丸めます。 */
function kphOfLevel(level) {
	return WIND_KPH_BY_LEVEL[Math.min(Math.max(level, 0), WIND_KPH_BY_LEVEL.length - 1)] ?? 0;
}
/** アイコンコード → WMO コード。表外は一律を「どんよりしたくもり」にします。 */
function wmoOf(icon) {
	if (icon === void 0) return 3;
	return WMO_BY_UAPI_ICON.get(icon) ?? 3;
}
/**
* 更新時刻 → `HH:mm`。
*
* 上流は 2 通りの書き方があります：中国国内は「7 分钟前发布」、海外は「2026-11-13 15:00」。前者は現在時刻から逆算し、
* 判別できないときは現在時刻を使います。吹き出しの脚注は「いつのデータか」を示すためだけのもので、空にはしません。
*/
function observedAtOf(raw, nowMs) {
	const text = typeof raw === "string" ? raw : "";
	const absolute = /(\d{1,2}):(\d{2})/.exec(text);
	if (absolute !== null) return pad2$1(Number(absolute[1])) + ":" + absolute[2];
	const relative = /(\d+)\s*分钟前/.exec(text);
	const at = relative === null ? nowMs : nowMs - Number(relative[1]) * 60 * 1e3;
	const date = new Date(at);
	return pad2$1(date.getHours()) + ":" + pad2$1(date.getMinutes());
}
/** 2 桁ゼロ埋め。 */
function pad2$1(value) {
	return String(value).padStart(2, "0");
}
/** 通常のオブジェクトを取得。配列、null、その他の型は undefined。 */
function recordOf$1(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
/** 非空文字列を取得。 */
function textOf$1(value) {
	return typeof value === "string" && value.trim() !== "" ? value : void 0;
}
/** 有限の数値を取得。数値文字列も受け付けます（上流が気温を文字列で返すことがあります）。 */
function numOf(value) {
	if (typeof value !== "number" && typeof value !== "string") return void 0;
	if (typeof value === "string" && value.trim() === "") return void 0;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : void 0;
}

//#endregion
//#region src/host/wmo-code.ts
/** WMO 天気コード → 日本語の短い表現。表にないコードは「天気不明」を返し、推測しません。 */
/** コード → 日本語。Open-Meteo の current / daily で使われるコードのみ収録。 */
const TEXT_BY_CODE = {
	0: "快晴",
	1: "晴れ時々くもり",
	2: "くもり",
	3: "どんよりしたくもり",
	45: "霧",
	48: "霧氷",
	51: "弱い霧雨",
	53: "霧雨",
	55: "強い霧雨",
	56: "弱い着氷性の霧雨",
	57: "強い着氷性の霧雨",
	61: "小雨",
	63: "雨",
	65: "大雨",
	66: "弱い着氷性の雨",
	67: "強い着氷性の雨",
	71: "小雪",
	73: "雪",
	75: "大雪",
	77: "雪粒",
	80: "弱いにわか雨",
	81: "にわか雨",
	82: "強いにわか雨",
	85: "弱いにわか雪",
	86: "強いにわか雪",
	95: "雷雨",
	96: "雷雨（ひょう混じり）",
	99: "強い雷雨（ひょう混じり）"
};
function wmoText(code) {
	return TEXT_BY_CODE[code] ?? "天気不明";
}

//#endregion
//#region src/host/weather.ts
/** 緯度経度キャッシュの有効期限（ms）：都市は引っ越しません。 */
const GEO_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
/** 天気キャッシュの有効期限（ms）：1 時間。雑談で「リアルタイム」のために毎回流す必要はありません。 */
const WEATHER_TTL_MS = 60 * 60 * 1e3;
/** 緯度経度キャッシュの件数上限：会話に現れる都市は限られるので 32 件で十分です。 */
const GEO_CACHE_MAX = 32;
/** 地名検索：先頭 1 件のみ取得。中国語名を優先します。 */
const GEOCODE_URL = "https://geocoding-api.open-meteo.com/v1/search?count=1&language=zh&format=json&name=";
/** 現在天気のエンドポイント。 */
const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
/** 必要な current 項目。 */
const CURRENT_FIELDS = "temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code";
/** 都市名 → 地点。書き込み時刻付き。 */
const geoCache = new Map();
/** 直近の天気結果。鍵は緯度経度で、変われば再取得します。 */
let weatherCache = null;
async function queryWeather(city, deps = {}) {
	const name$1 = city.trim();
	if (name$1 === "") return null;
	const place = await geocode(name$1, deps);
	if (place === null) return null;
	const key = place.latitude.toFixed(4) + "," + place.longitude.toFixed(4);
	const now = deps.now ?? Date.now;
	if (deps.force !== true && weatherCache !== null && weatherCache.key === key && now() - weatherCache.at < WEATHER_TTL_MS) return weatherCache.value;
	const snapshot = await fetchCurrent(place, deps);
	if (snapshot !== null) weatherCache = {
		key,
		value: snapshot,
		at: now()
	};
	return snapshot;
}
/** 都市名 → 緯度経度。キャッシュ命中時は送信せず、原名で見つからなければ別表記でもう 1 回試します。 */
async function geocode(city, deps) {
	const now = deps.now ?? Date.now;
	const hit = geoCache.get(city);
	if (deps.force !== true && hit !== void 0 && now() - hit.at < GEO_TTL_MS) return hit.place;
	const alternate = alternateCityName(city);
	const place = await searchPlace(city, deps) ?? (alternate === null ? null : await searchPlace(alternate, deps));
	if (place === null) return null;
	rememberPlace(city, place, now());
	return place;
}
/**
* 同じ都市のもう 1 つの表記：「市 / 県 / 区 / 旗」の接尾辞付きなら外し、なしなら「市」を付けます。
*
* @param city - trim 済みの都市名。
* @returns もう 1 つの表記。接尾辞を外して 2 文字未満になる場合は null（「沙市」→「沙」で再検索しないように）。
*/
function alternateCityName(city) {
	const bare = city.replace(/[市县区旗]$/u, "");
	if (bare !== city) return bare.length >= 2 ? bare : null;
	return city + "市";
}
/** 地名検索 1 回分：先頭結果の緯度経度と日本語・現地名を取得します。 */
async function searchPlace(name$1, deps) {
	let body;
	try {
		body = recordOf(await fetchJson(GEOCODE_URL + encodeURIComponent(name$1), {
			label: "open-meteo-geocoding",
			fetchImpl: deps.fetchImpl,
			sleep: deps.sleep
		}));
	} catch {
		return null;
	}
	const results = body?.results;
	if (!Array.isArray(results) || results.length === 0) return null;
	const first = recordOf(results[0]);
	const latitude = numberOrUndefined(first?.latitude);
	const longitude = numberOrUndefined(first?.longitude);
	if (latitude === void 0 || longitude === void 0) return null;
	return {
		name: textOf(first?.name) ?? name$1,
		latitude,
		longitude
	};
}
/** 現在天気を取得。必須項目の欠落や非数値は問い合わせ失敗として扱います。 */
async function fetchCurrent(place, deps) {
	const url = FORECAST_URL + "?latitude=" + place.latitude + "&longitude=" + place.longitude + "&current=" + CURRENT_FIELDS + "&timezone=auto";
	let body;
	try {
		body = recordOf(await fetchJson(url, {
			label: "open-meteo-forecast",
			fetchImpl: deps.fetchImpl,
			sleep: deps.sleep
		}));
	} catch {
		return null;
	}
	const current = recordOf(body?.current);
	if (current === void 0) return null;
	const temperatureC = numberOrUndefined(current.temperature_2m);
	const apparentC = numberOrUndefined(current.apparent_temperature);
	const humidityPercent = numberOrUndefined(current.relative_humidity_2m);
	const windKph = numberOrUndefined(current.wind_speed_10m);
	const code = numberOrUndefined(current.weather_code);
	const observedAt = textOf(current.time);
	if (temperatureC === void 0 || apparentC === void 0 || humidityPercent === void 0 || windKph === void 0 || code === void 0 || observedAt === void 0) return null;
	return {
		city: place.name,
		temperatureC,
		apparentC,
		humidityPercent,
		windKph,
		code,
		summary: wmoText(code),
		observedAt
	};
}
/** 緯度経度キャッシュへ書き込み。上限を超えたら最も古い 1 件を捨てます。 */
function rememberPlace(city, place, at) {
	if (geoCache.size >= GEO_CACHE_MAX && !geoCache.has(city)) {
		let oldestKey;
		let oldestAt = Number.POSITIVE_INFINITY;
		for (const [key, entry] of geoCache) if (entry.at < oldestAt) {
			oldestAt = entry.at;
			oldestKey = key;
		}
		if (oldestKey !== void 0) geoCache.delete(oldestKey);
	}
	geoCache.set(city, {
		place,
		at
	});
}
/** 通常オブジェクトを取得。配列、null、その他は undefined。 */
function recordOf(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
/** 非空文字列を取得。他の型や空文字は undefined。 */
function textOf(value) {
	return typeof value === "string" && value.trim() !== "" ? value : void 0;
}
/** 有限の数値を取得。数値文字列も受け付けます（上流が数字を文字列で返すことがあります）。 */
function numberOrUndefined(value) {
	if (typeof value !== "number" && typeof value !== "string") return void 0;
	if (typeof value === "string" && value.trim() === "") return void 0;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : void 0;
}

//#endregion
//#region src/host/environment.ts
/** 配置里的天气城市读取口；宿主启动时注入一次，两条取数路径因此自动一致。 */
let cityProvider = () => void 0;
function setCityProvider(provider) {
	cityProvider = provider;
}
async function currentEnvironment(deps = {}) {
	const city = (deps.city ?? cityProvider() ?? "").trim();
	try {
		const uapi = await fetchUapiWeather(city === "" ? deps : {
			...deps,
			city
		});
		if (uapi !== null) return {
			...uapi.region === "" ? {} : { region: uapi.region },
			city: uapi.city,
			weather: uapi.weather
		};
		if (city !== "") {
			const weather$1 = await queryWeather(city, deps);
			return weather$1 === null ? { city } : {
				city: weather$1.city,
				weather: weather$1
			};
		}
		const located = await locateCity(deps);
		if (located === null) return {};
		const weather = await queryWeather(located.city, deps);
		return {
			...located.region === "" ? {} : { region: located.region },
			city: located.city,
			...weather === null ? {} : { weather }
		};
	} catch {
		return {};
	}
}

//#endregion
//#region src/host/routes/result.ts
function failureBody(reason, message, extra) {
	return {
		...extra,
		ok: false,
		reason,
		message
	};
}
function okResult(obj$1 = {}, headers) {
	return {
		kind: "json",
		status: 200,
		obj: obj$1,
		headers
	};
}
function failResult(reason, message, extra) {
	return {
		kind: "json",
		status: 200,
		obj: failureBody(reason, message, extra)
	};
}
function invalidJson(message = "JSON の本文が不正です") {
	return rejected(400, "invalid-json", message);
}
function methodNotAllowed(message = "このメソッドは使用できません") {
	return rejected(405, "method-not-allowed", message);
}
function payloadTooLarge(message = "リクエスト本文が大きすぎます") {
	return rejected(413, "payload-too-large", message);
}
/** 协议失败：真实状态码 + 与业务失败同一形状的体。 */
function rejected(status, reason, message) {
	return {
		kind: "json",
		status,
		obj: failureBody(reason, message)
	};
}

//#endregion
//#region src/host/pet-avatar.ts
/** 探测顺序：正常情况下同一素材根只有一个头像文件，顺序只影响同时存在多份时的遍历次序。 */
const AVATAR_EXTS = [
	".png",
	".jpg",
	".jpeg",
	".webp",
	".gif"
];
function petAvatarFile(avatarDir, petId) {
	let best;
	let bestMtime = -Infinity;
	for (const ext of AVATAR_EXTS) {
		const file = resolveAsset(avatarDir, petId + "-avatar" + ext);
		if (file === void 0 || !existsSync(file)) continue;
		let mtime;
		try {
			mtime = statSync(file).mtimeMs;
		} catch {
			continue;
		}
		if (mtime > bestMtime) {
			bestMtime = mtime;
			best = {
				file,
				contentType: MIME[ext] ?? "application/octet-stream"
			};
		}
	}
	return best;
}
function savePetAvatar(avatarDir, petId, bytes) {
	const contentType = imageTypeOf(bytes, Math.min(bytes.length, IMAGE_HEAD_BYTES));
	const ext = contentType === void 0 ? void 0 : imageExtOf(contentType);
	if (ext === void 0) return {
		ok: false,
		reason: "not-image"
	};
	const file = resolveAsset(avatarDir, petId + "-avatar" + ext);
	if (file === void 0) return {
		ok: false,
		reason: "write-failed"
	};
	for (const other of AVATAR_EXTS) {
		if (other === ext) continue;
		const stale = resolveAsset(avatarDir, petId + "-avatar" + other);
		if (stale === void 0) continue;
		try {
			unlinkSync(stale);
		} catch {}
	}
	try {
		writeFileSync(file, bytes);
	} catch {
		return {
			ok: false,
			reason: "write-failed"
		};
	}
	return { ok: true };
}

//#endregion
//#region src/host/routes/assets.ts
async function handleAssetsRoutes(deps, input) {
	const { assetRootFor, memeDirsFor, petConfigDir, userRoot, userRootFor } = deps;
	const { rest, url } = input;
	const [scope, ...restParts] = rest.split("/");
	if (scope === "logo") {
		if (restParts.length > 0) return {
			kind: "text",
			status: 400,
			body: "dsh-pet: /dsh-pet-7340/logo を指定してください"
		};
		const assetRoot = (url.searchParams.get("root") ?? "").trim();
		if (assetRoot !== "" && assetRoot !== "main") {
			if (!isValidPetId(assetRoot)) return {
				kind: "text",
				status: 400,
				body: "dsh-pet: 素材ルートが不正です"
			};
			const own$1 = petAvatarFile(petConfigDir, assetRoot);
			if (own$1 !== void 0) return {
				kind: "file",
				file: own$1.file,
				contentType: own$1.contentType
			};
		}
		const logo = resolveExisting(join(PACKAGE_ROOT, "assets"), "logo.png");
		if (logo === void 0) return {
			kind: "text",
			status: 404,
			body: "dsh-pet: ロゴが見つかりません"
		};
		return {
			kind: "file",
			file: logo,
			contentType: MIME[".png"] ?? "image/png"
		};
	}
	if (scope === "font") {
		const fontRoot = join(PACKAGE_ROOT, "assets", "fonts");
		const fontFile = resolveExisting(fontRoot, restParts.join("/"));
		if (fontFile === void 0) return {
			kind: "text",
			status: 404,
			body: "dsh-pet: フォントが見つかりません"
		};
		const ext$1 = fontFile.slice(fontFile.lastIndexOf(".")).toLowerCase();
		return {
			kind: "file",
			file: fontFile,
			contentType: MIME[ext$1] ?? "application/octet-stream"
		};
	}
	if (scope === "pic") {
		if (restParts[0] === "memes") {
			const segs = restParts.slice(1);
			const scoped = segs.length >= 2;
			const assetRoot = scoped ? segs[0] : "main";
			if (scoped && !isValidPetId(assetRoot)) return {
				kind: "text",
				status: 400,
				body: "dsh-pet: 素材ルートが不正です"
			};
			const rel = (scoped ? segs.slice(1) : segs).join("/");
			let picFile$1;
			for (const dir of memeDirsFor(assetRoot)) {
				picFile$1 = resolveExisting(dir, rel);
				if (picFile$1 !== void 0) break;
			}
			if (picFile$1 === void 0) return {
				kind: "text",
				status: 404,
				body: "dsh-pet: ピクチャーが見つかりません"
			};
			const ext$2 = picFile$1.slice(picFile$1.lastIndexOf(".")).toLowerCase();
			return {
				kind: "file",
				file: picFile$1,
				contentType: MIME[ext$2] ?? "application/octet-stream"
			};
		}
		const picRel = restParts.join("/");
		const picFile = resolveExisting(join(userRoot, "pic"), picRel) ?? resolveExisting(join(PACKAGE_ROOT, "assets", "pic"), picRel);
		if (picFile === void 0) return {
			kind: "text",
			status: 404,
			body: "dsh-pet: ピクチャーが見つかりません"
		};
		const ext$1 = picFile.slice(picFile.lastIndexOf(".")).toLowerCase();
		return {
			kind: "file",
			file: picFile,
			contentType: MIME[ext$1] ?? "application/octet-stream"
		};
	}
	if (scope === "sound") {
		const soundRoot = join(PACKAGE_ROOT, "assets", "sound");
		const soundFile = resolveExisting(soundRoot, restParts.join("/"));
		if (soundFile === void 0) return {
			kind: "text",
			status: 404,
			body: "dsh-pet: サウンドが見つかりません"
		};
		const ext$1 = soundFile.slice(soundFile.lastIndexOf(".")).toLowerCase();
		return {
			kind: "file",
			file: soundFile,
			contentType: MIME[ext$1] ?? "application/octet-stream"
		};
	}
	if (scope !== "thumb") return {
		kind: "text",
		status: 400,
		body: "dsh-pet: /dsh-pet-7340/thumb/<petId>/<file> を指定してください"
	};
	const [petId, ...nameParts] = restParts;
	if (!petId || nameParts.length === 0) return {
		kind: "text",
		status: 400,
		body: "dsh-pet: /dsh-pet-7340/thumb/<petId>/<file> を指定してください"
	};
	if (!isValidPetId(petId)) return {
		kind: "text",
		status: 400,
		body: "dsh-pet: ペット ID が不正です"
	};
	const fileName = nameParts.join("/");
	const ext = fileName.slice(fileName.lastIndexOf(".")).toLowerCase();
	if (ext !== ".webm" && ext !== ".mov") return {
		kind: "text",
		status: 400,
		body: "dsh-pet: 対応していないアニメーション形式です（.webm または .mov を指定してください）"
	};
	const extraAnimDir = resolveAsset(petConfigDir, petId + "-animation");
	/** 按扩展名查同名素材（专属目录优先；否则用户根 → 包内根） */
	const findAnim = (e) => {
		const name$1 = fileName.replace(/\.(webm|mov)$/i, "") + e;
		return extraAnimDir !== void 0 && existsSync(extraAnimDir) ? resolveExisting(extraAnimDir, name$1) : resolveExisting(userRootFor(e), name$1) ?? resolveExisting(assetRootFor(e), name$1);
	};
	let file = findAnim(ext);
	let servedExt = ext;
	if (file === void 0 && ext === ".mov") {
		const fb = findAnim(".webm");
		if (fb !== void 0) {
			file = fb;
			servedExt = ".webm";
		}
	}
	if (file === void 0) return {
		kind: "text",
		status: 404,
		body: "dsh-pet: 素材が見つかりません"
	};
	return {
		kind: "file",
		file,
		contentType: MIME[servedExt] ?? "application/octet-stream"
	};
}

//#endregion
//#region src/host/routes/attachment.ts
/** 附件 id 的合法形状（与宿主附件服务同一规则）：`sha256:` + 64 位小写 hex。 */
const ATTACHMENT_ID = /^sha256:[a-f0-9]{64}$/;
async function handleAttachmentRoutes(deps, input) {
	const { method, rest, url } = input;
	if (rest === "attachment") {
		if (method !== "GET") return {
			kind: "text",
			status: 405,
			body: "dsh-pet: このメソッドは使用できません"
		};
		const id = url.searchParams.get("id") ?? "";
		if (!ATTACHMENT_ID.test(id)) return {
			kind: "text",
			status: 400,
			body: "dsh-pet: 添付 ID が不正です"
		};
		const sink = deps.optionalService("attachments");
		const file = locate(sink, id);
		if (file === void 0) return {
			kind: "text",
			status: 404,
			body: "dsh-pet: 添付が見つかりません"
		};
		const contentType = sniffImageType(file);
		if (contentType === void 0) return {
			kind: "text",
			status: 404,
			body: "dsh-pet: 添付は表示可能な画像ではありません"
		};
		return {
			kind: "file",
			file,
			contentType
		};
	}
	return void 0;
}
/** 用附件服务定位对象；服务缺失、后端非文件式、引用非法或对象已被清掉都返回 undefined。 */
function locate(sink, id) {
	if (typeof sink?.imageHostPath !== "function") return void 0;
	try {
		const file = sink.imageHostPath({ attachmentId: id });
		return file !== void 0 && existsSync(file) ? file : void 0;
	} catch {
		return void 0;
	}
}
/** 按文件头判断图片类型；只认附件服务会存的四种，读不到或认不出返回 undefined。 */
function sniffImageType(file) {
	try {
		const fd = openSync(file, "r");
		try {
			const head = Buffer.alloc(IMAGE_HEAD_BYTES);
			return imageTypeOf(head, readSync(fd, head, 0, IMAGE_HEAD_BYTES, 0));
		} finally {
			closeSync(fd);
		}
	} catch {
		return void 0;
	}
}

//#endregion
//#region src/host/routes/avatar.ts
/** 解码后的字节上限：按头像尺寸独立定，与请求体上限无关。 */
const MAX_AVATAR_BYTES = 768 * 1024;
async function handleAvatarRoutes(deps, input) {
	if (input.rest === "pet-avatar") return acceptUpload(deps, input);
	return void 0;
}
/**
* 受理一次上传。
*
* @param deps - 路由层依赖（只用到文件宠物目录）。
* @param input - 已解析的请求（方法、URL、请求体）。
* @returns 成功，或按原因分档的业务/协议失败。
*/
async function acceptUpload(deps, input) {
	if (input.method !== "POST") return methodNotAllowed();
	const assetRoot = (input.url.searchParams.get("root") ?? "").trim();
	if (assetRoot === "") return failResult("bad-request", "root パラメーター（素材ルート）がありません");
	if (!isValidPetId(assetRoot)) return failResult("bad-request", "素材ルートが不正です");
	if (assetRoot === "main") return failResult("bad-request", "組み込みエントリーのアバターは変更できません：main は pet/ ディレクトリに書き込まれません");
	let raw;
	try {
		raw = JSON.parse(input.body ?? "");
	} catch {
		return invalidJson();
	}
	const base64 = typeof raw === "object" && raw !== null ? raw.base64 : void 0;
	if (typeof base64 !== "string" || base64 === "") return failResult("bad-request", "base64 は空でない文字列で指定してください");
	const bytes = Buffer.from(base64, "base64");
	if (bytes.length === 0 || bytes.toString("base64") !== base64) return failResult("bad-request", "base64 が正しくありません");
	if (bytes.length > MAX_AVATAR_BYTES) return payloadTooLarge("アバターが 768 KiB を超えています");
	const saved = savePetAvatar(deps.petConfigDir, assetRoot, bytes);
	if (!saved.ok) return saved.reason === "not-image" ? failResult("unsupported", "PNG / JPEG / WebP / GIF のみ対応しています") : failResult("internal-error", "アバターの書き込みに失敗しました");
	return okResult({ ok: true });
}

//#endregion
//#region src/host/routes/balance.ts
async function handleBalanceRoutes(deps, input) {
	const { configPaths, lockBlocked, refreshBalance, requirePet, surfaceBlocked } = deps;
	const { method, rest, url } = input;
	if (rest === "balance/providers") {
		if (method !== "GET") return methodNotAllowed();
		return okResult({
			ok: true,
			...deps.balance.list()
		});
	}
	if (rest !== "balance") return void 0;
	if (method !== "POST") return methodNotAllowed();
	const requested = String(url.searchParams.get("pet") ?? "").trim();
	const provider = String(url.searchParams.get("provider") ?? "").trim() || void 0;
	if (requested === "") {
		await refreshBalance(true, void 0, provider);
		return okResult({ ok: true });
	}
	try {
		const cfg = readAllConfig(configPaths);
		const who = requirePet(url.searchParams, () => cfg, { surface: true });
		if (!who.ok) return who.res;
		const noSurface = surfaceBlocked(cfg, who.petId, url.searchParams);
		if (noSurface) return noSurface;
		const blocked = lockBlocked(who.petId, url.searchParams);
		if (blocked) return blocked;
		await refreshBalance(true, who.petId, provider);
		return okResult({ ok: true });
	} catch (e) {
		return failResult("generate-error", e instanceof Error ? e.message : String(e));
	}
}

//#endregion
//#region src/host/routes/character.ts
/** 包内 assets 根：角色图按 `<素材根>-character.<ext>` 平铺在这里，与 `logo.png` 同层。 */
const PACKAGE_ASSETS_DIR = join(PACKAGE_ROOT, "assets");
/** 探测顺序：正常只有一份，顺序只影响多份并存时取哪一份。 */
const CHARACTER_EXTS = [
	".png",
	".jpg",
	".jpeg",
	".webp",
	".gif"
];
async function handleCharacterRoutes(deps, input) {
	if (input.rest !== "character") return void 0;
	const assetRoot = (input.url.searchParams.get("root") ?? "").trim();
	if (assetRoot === "") return {
		kind: "text",
		status: 400,
		body: "dsh-pet: /dsh-pet-7340/character?root=<素材ルート> を指定してください"
	};
	if (!isValidPetId(assetRoot)) return {
		kind: "text",
		status: 400,
		body: "dsh-pet: 素材ルートが不正です"
	};
	const found = findCharacter(deps.petConfigDir, assetRoot);
	if (found === void 0) return {
		kind: "text",
		status: 404,
		body: "dsh-pet: キャラクター画像が見つかりません"
	};
	return {
		kind: "file",
		file: found.file,
		contentType: found.contentType
	};
}
/**
* 按素材根找角色图：`pet/` 优先，包内兜底。
*
* 扩展名只走白名单，不按目录扫描：用户目录里可能有别的文件，扫描会把无关文件当成角色图。
* @param petDir - `pet/` 目录（pet pack 素材根所在处）。
* @param assetRoot - 已校验的素材根。
* @returns 命中的文件；都没有时 undefined。
*/
function findCharacter(petDir, assetRoot) {
	const name$1 = assetRoot + "-character";
	for (const dir of [petDir, PACKAGE_ASSETS_DIR]) for (const ext of CHARACTER_EXTS) {
		const hit = resolveExisting(dir, name$1 + ext);
		if (hit !== void 0) return {
			file: hit,
			contentType: MIME[ext] ?? "application/octet-stream"
		};
	}
	return void 0;
}

//#endregion
//#region src/shared/chat/length.ts
const CHAT_MESSAGE_LIMIT = 2e3;

//#endregion
//#region src/host/image-attachment.ts
/** 允许的媒体类型；顺序用于错误文案，与宿主附件服务的白名单保持一份事实。 */
const MEDIA_TYPES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif"
];
/** base64 字符上限：5 MiB 解码后约 6,990,508 字符；请求体上限 10 MiB，余下留给 JSON 外壳与文字。 */
const MAX_BASE64_CHARS = 7e6;
function parseImageAttachment(raw) {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {
		ok: false,
		message: "attachment はオブジェクトで指定してください"
	};
	const { mediaType, data } = raw;
	if (typeof mediaType !== "string" || !MEDIA_TYPES.includes(mediaType)) return {
		ok: false,
		message: `attachment.mediaType は ${MEDIA_TYPES.join(" / ")} のいずれかにしてください`
	};
	if (typeof data !== "string" || data === "") return {
		ok: false,
		message: "attachment.data は空でない base64 文字列で指定してください"
	};
	if (data.length > MAX_BASE64_CHARS) return {
		ok: false,
		message: "attachment.data が長すぎます（画像を圧縮するか解像度を下げてください）"
	};
	const decoded = Buffer.from(data, "base64");
	if (decoded.length === 0 || decoded.toString("base64") !== data) return {
		ok: false,
		message: "attachment.data が正しい base64 ではありません"
	};
	return {
		ok: true,
		mediaType,
		bytes: new Uint8Array(decoded)
	};
}

//#endregion
//#region src/host/routes/chat.ts
async function handleChatRoutes(deps, input) {
	const { configPaths, log, memoryPath, memoryRounds, readMemory, requirePet } = deps;
	const { body, method, rest, url } = input;
	if (rest === "chat/memory") {
		if (method !== "GET" && method !== "DELETE") return methodNotAllowed();
		try {
			if (method === "DELETE") return okResult(await deps.deleteOrphans());
			return okResult({
				ok: true,
				orphans: await deps.orphanHistory()
			});
		} catch (e) {
			return failResult("generate-error", e instanceof Error ? e.message : String(e));
		}
	}
	if (rest === "chat") {
		if (method !== "GET" && method !== "POST" && method !== "DELETE") return methodNotAllowed();
		try {
			const roundsRaw = method === "GET" ? url.searchParams.get("rounds") : null;
			let roundsOverride = null;
			if (roundsRaw !== null && roundsRaw.trim() !== "") {
				const n = Number(roundsRaw);
				if (!Number.isInteger(n) || n < 0 || n > 200) return failResult("bad-request", "rounds は 0～200 の整数で指定してください（省略時は設定値を使用します）");
				roundsOverride = n;
			}
			let tsList;
			if (method === "DELETE") {
				const parsed = parseTsList(url.searchParams.getAll("ts"));
				if (parsed === null) return failResult("bad-request", "ts は 0 以上の整数（ミリ秒のタイムスタンプ）で指定してください");
				tsList = parsed.length > 0 ? parsed : void 0;
			}
			let cfgCache;
			const cfg = () => cfgCache ?? (cfgCache = readAllConfig(configPaths));
			const who = requirePet(url.searchParams, cfg, { surface: method === "POST" });
			if (!who.ok) return who.res;
			const petId = who.petId;
			if (method === "GET") {
				const mem = await readMemory();
				const rawMessages = mem[who.entry]?.[petId]?.messages;
				const list = Array.isArray(rawMessages) ? rawMessages.filter((m) => m && typeof m.content === "string") : [];
				if (rawMessages !== void 0 && !Array.isArray(rawMessages)) log.error(`[dsh-pet] 記憶の構造が不正です（messages が配列ではありません）pet=${petId}。空の履歴として処理します：${memoryPath}`);
				const rounds = roundsOverride ?? memoryRounds(who.conf);
				const messages = sliceMemoryRounds(list, rounds);
				return okResult({
					ok: true,
					messages,
					rounds
				});
			}
			if (method === "DELETE") return okResult(await deps.deleteHistory(petId, tsList));
			return await postChat(deps, petId, body);
		} catch (e) {
			return failResult("generate-error", e instanceof Error ? e.message : String(e));
		}
	}
	return void 0;
}
/**
* 解析 DELETE 的 `?ts=`（可重复）。
*
* @param raws - 查询串里所有 `ts` 的原值。
* @returns 去重后的时间戳数组；任一值不是非负整数时返回 `null`（调用方转 bad-request）。
*/
function parseTsList(raws) {
	const out = [];
	for (const raw of raws) {
		const n = Number(raw);
		if (raw.trim() === "" || !Number.isInteger(n) || n < 0) return null;
		out.push(n);
	}
	return [...new Set(out)];
}
/**
* POST /chat：解析文本与可选图片，交给对话层生成回复。
*
* @param deps - 路由依赖。
* @param petId - 已校验存在的宠物 id。
* @param body - 请求体原文；不是合法 JSON 时回 400。
* @returns 与加入图片前同形的应答：成功只带 `text`（配图时另有 `image`）。
*/
async function postChat(deps, petId, body) {
	let parsed;
	try {
		parsed = JSON.parse(body ?? "null") ?? {};
	} catch {
		return invalidJson();
	}
	const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
	if (!text) return failResult("bad-request", "メッセージが空です");
	if (text.length > CHAT_MESSAGE_LIMIT) return failResult("bad-request", `メッセージが長すぎます（上限 ${CHAT_MESSAGE_LIMIT} 文字）`);
	const admitted = await admitImage(deps, parsed.attachment);
	if (!admitted.ok) return admitted.res;
	return okResult(await deps.chatWithPet(petId, text, admitted.ref));
}
/**
* 校验图片入参并交给宿主附件服务落盘。
*
* @param deps - 路由依赖（附件服务经 optionalService 软取，不进 inject）。
* @param raw - 请求体里的 `attachment` 原始值；`undefined` 表示没传图。
* @returns 已落盘的图片引用，或可直接返回的失败应答。
*/
async function admitImage(deps, raw) {
	if (raw === void 0) return { ok: true };
	const parsed = parseImageAttachment(raw);
	if (!parsed.ok) return {
		ok: false,
		res: failResult("bad-request", parsed.message)
	};
	const sink = deps.optionalService("attachments");
	if (typeof sink?.saveImages !== "function") return {
		ok: false,
		res: failResult("bad-request", "現在のモードでは画像を利用できません（添付サービスがありません）")
	};
	const maxBytes = sink.imageLimits?.maxImageBytes;
	if (maxBytes !== void 0 && parsed.bytes.length > maxBytes) return {
		ok: false,
		res: failResult("bad-request", `画像が大きすぎます（上限 ${maxBytes} バイト。画像を圧縮するか解像度を下げてください）`)
	};
	try {
		const [ref] = await sink.saveImages([{
			data: parsed.bytes,
			mediaType: parsed.mediaType
		}]);
		if (ref === void 0) return {
			ok: false,
			res: failResult("generate-error", "添付サービスから画像の参照情報が返されませんでした")
		};
		return {
			ok: true,
			ref
		};
	} catch (e) {
		return {
			ok: false,
			res: failResult("generate-error", e instanceof Error ? e.message : String(e))
		};
	}
}

//#endregion
//#region src/host/storage-paths.ts
const DESKTOP_APP_NAME = "dsh-pet-electron-helper";
/** Electron 下载缓存的应用名（@electron/get 写死 env-paths('electron')，与插件名无关）。 */
const ELECTRON_PATHS_NAME = "electron";
/**
* 桌面端 userData 目录（Electron app.getPath('userData') 的等价推导）。
* 逐平台对齐 Electron 口径：win32 = %APPDATA%\<name>，darwin = ~/Library/Application Support/<name>，
* linux = $XDG_CONFIG_HOME/<name>，未设则 ~/.config/<name>。
*/
function desktopUserDataDir(input) {
	const { home, env = process.env, platform = process.platform } = input;
	if (platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), DESKTOP_APP_NAME);
	if (platform === "darwin") return join(home, "Library", "Application Support", DESKTOP_APP_NAME);
	return join(env.XDG_CONFIG_HOME || join(home, ".config"), DESKTOP_APP_NAME);
}
/**
* Electron 安装包下载缓存目录（@electron/get 默认 cacheRoot = env-paths('electron').cache）。
* win32 在 LOCALAPPDATA 下多一层 Cache，macOS 用 ~/Library/Caches，Linux 用 $XDG_CACHE_HOME
* （默认 ~/.cache）。该目录与其它用 @electron/get 的工具共用，删掉只是下次重新下载。
*/
function electronCacheDir(input) {
	const { home, env = process.env, platform = process.platform } = input;
	if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), ELECTRON_PATHS_NAME, "Cache");
	if (platform === "darwin") return join(home, "Library", "Caches", ELECTRON_PATHS_NAME);
	return join(env.XDG_CACHE_HOME || join(home, ".cache"), ELECTRON_PATHS_NAME);
}
function storageEntries(input) {
	const items = [
		{
			key: "userData",
			path: input.userDataRoot
		},
		{
			key: "electron",
			path: input.electronDir
		},
		{
			key: "desktopCache",
			path: desktopUserDataDir(input)
		},
		{
			key: "electronCache",
			path: electronCacheDir(input)
		},
		{
			key: "package",
			path: input.packageRoot
		}
	];
	return items.map((it) => ({
		...it,
		exists: existsSync(it.path)
	}));
}
function profileNameFrom(packageRoot$1) {
	const m = /[\\/]profiles[\\/]([^\\/]+)[\\/]node_modules[\\/][^\\/]+[\\/]?$/.exec(packageRoot$1);
	return m?.[1];
}

//#endregion
//#region src/host/helper/electron.ts
const packageRoot = PACKAGE_ROOT;
const defaultHelperMain = resolve(packageRoot, "runtime", "electron-helper", "main.js");
const DESKTOP_DEBUG_PORT = 0;
/** 强制 XWayland 的 Chromium 开关：Wayland 原生下小窗的定位/置顶/穿透都不可用。 */
const OZONE_X11_SWITCH = "--ozone-platform=x11";
function shouldForceXWayland(env = process.env, platform = process.platform) {
	return platform === "linux" && Boolean(env.WAYLAND_DISPLAY) && Boolean(env.DISPLAY);
}
function helperLaunchArgs$1(helperPath, options = {}) {
	const debugPort = options.debugPort ?? DESKTOP_DEBUG_PORT;
	const switches = [];
	if (options.forceX11 === true) switches.push(OZONE_X11_SWITCH);
	if (debugPort > 0) switches.push("--remote-debugging-port=" + debugPort);
	return [...switches, helperPath];
}
/** 只做基本文件校验：不验证二进制格式，也不实际启动候选。 */
function isNonEmptyFile(path) {
	try {
		const stat$1 = statSync(path);
		return stat$1.isFile() && stat$1.size > 0;
	} catch {
		return false;
	}
}
function resolveElectronPath(candidates = []) {
	const seen = new Set();
	const list = [];
	const push = (value) => {
		if (!value || seen.has(value)) return;
		seen.add(value);
		list.push(value);
	};
	for (const value of candidates) push(value);
	if (process.env.DSH_PET_ELECTRON_PATH) push(process.env.DSH_PET_ELECTRON_PATH);
	push(defaultElectronExe());
	return list.find(isNonEmptyFile);
}
function hasGraphicalDisplay() {
	if (process.platform !== "linux") return true;
	if (process.env.DSH_PET_DESKTOP_FORCE === "1") return true;
	return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}
/** 当前平台标识（win32 / darwin / linux）。 */
const PLAT = process.platform;
/** $DSH_HOME/electron 落地目录下，可执行文件的相对路径（按平台）。 */
const ELECTRON_REL = PLAT === "win32" ? "electron.exe" : PLAT === "darwin" ? join("Electron.app", "Contents", "MacOS", "Electron") : "electron";
function electronLandingDir() {
	return join(dshHomeDir(), "electron");
}
function defaultElectronExe() {
	return join(electronLandingDir(), ELECTRON_REL);
}
function readElectronVersion(electronExe) {
	try {
		const version = readFileSync(join(dirname(electronExe), "version"), "utf8").trim();
		return /^\d+\.\d+\.\d+/.test(version) ? version : void 0;
	} catch {
		return void 0;
	}
}
async function ensureElectronDownload(options = {}) {
	const version = options.version || process.env.DSH_PET_ELECTRON_VERSION || "45.5.0";
	const mirror = options.mirror || process.env.DSH_PET_ELECTRON_MIRROR || "https://npmmirror.com/mirrors/electron/";
	const timeoutMs = options.timeoutMs ?? 10 * 60 * 1e3;
	const targetDir = electronLandingDir();
	const exe = defaultElectronExe();
	if (isNonEmptyFile(exe)) return exe;
	const sink = options.logger ?? console;
	const log = (message) => sink.info?.(`[dsh-pet] ${message}`);
	const warn = (message) => sink.warn?.(`[dsh-pet] ${message}`);
	const info = (consoleText, text, done = false) => {
		log(consoleText);
		options.onLog?.({
			text,
			level: "info",
			done
		});
	};
	const fail = (consoleText, text) => {
		warn(consoleText);
		options.onLog?.({
			text,
			level: "warn",
			done: true
		});
	};
	const startedAt = Date.now();
	if (existsSync(exe)) info(`Electron cache is empty or not a regular file: ${exe}`, "Electron のキャッシュが無効なため、再ダウンロードします");
	info(`Electron not found, downloading v${version} (${PLAT}-${process.arch}) ...`, `Electron ${version} をダウンロードしています`);
	try {
		mkdirSync(targetDir, { recursive: true });
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error(`Electron download timed out after ${timeoutMs}ms`)), timeoutMs);
		timer.unref?.();
		let nextLogAt = Date.now() + 3e3;
		try {
			const { downloadArtifact } = await import("@electron/get");
			const zipPath = await downloadArtifact({
				version: `v${version}`,
				artifactName: "electron",
				mirrorOptions: { mirror: mirror.replace(/\/$/, "") + "/" },
				downloadOptions: {
					signal: controller.signal,
					quiet: true,
					getProgressCallback: async (progress) => {
						const now = Date.now();
						if (!progress.total || now < nextLogAt) return;
						nextLogAt = now + 3e3;
						const doneMb = (progress.transferred / 1024 / 1024).toFixed(1);
						const totalMb = (progress.total / 1024 / 1024).toFixed(1);
						const percent = Math.min(100, Math.floor(progress.transferred / progress.total * 100));
						info(`downloading ${doneMb}MB / ${totalMb}MB`, `Electron ダウンロード ${percent}% · ${doneMb}/${totalMb}MB`);
					}
				}
			});
			const seconds = ((Date.now() - startedAt) / 1e3).toFixed(1);
			info(`download complete (${seconds}s), extracting to ${targetDir} ...`, `ダウンロード完了（${seconds} 秒）。展開しています`);
			const { default: extract } = await import("@electron-internal/extract-zip");
			await extract(zipPath, { dir: targetDir });
			if (!isNonEmptyFile(exe)) throw new Error(`Electron zip extracted, but ${ELECTRON_REL} is missing, empty or not a regular file`);
			const readySeconds = ((Date.now() - startedAt) / 1e3).toFixed(1);
			info(`ready in ${readySeconds}s: ${exe}`, `Electron の準備が完了しました（${readySeconds} 秒）。デスクトップペットを起動します`, true);
			return exe;
		} finally {
			clearTimeout(timer);
		}
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		fail(`ensure failed: ${reason}`, `Electron のダウンロードに失敗しました：${reason}`);
		warn("desktop pet unavailable. Set DSH_PET_ELECTRON_PATH to an existing Electron, or retry later.");
		return void 0;
	}
}
function defaultLaunch(options = {}) {
	const electronPath = resolveElectronPath([options.electronPath]);
	if (!electronPath) throw new Error("dsh-pet: cannot resolve Electron executable. Set DSH_PET_ELECTRON_PATH or install electron.");
	const helperPath = options.helperPath || defaultHelperMain;
	return {
		command: electronPath,
		args: helperLaunchArgs$1(helperPath, { forceX11: shouldForceXWayland() })
	};
}

//#endregion
//#region src/host/helper/bridge.ts
const BRIDGE_PREFIX = "dsh-pet-bridge:";

//#endregion
//#region src/host/helper/restart.ts
const HELPER_STOP_TIMEOUT_MS = 3e3;
const HELPER_STOP_GRACE_MS = 1e3;
const HELPER_STABLE_MS = 3 * 60 * 1e3;
/** Electron 沙箱初始化失败时的退出码 0x80000003（STATUS_BREAKPOINT）；Node 的两种报法靠 `>>> 0` 归一。 */
const SANDBOX_INIT_FAILED_CODE = 2147483651;
/** 只有在这个时间窗内秒退、且一行输出都没有时，才把退出当成「沙箱起不来」。 */
const SANDBOX_FALLBACK_WINDOW_MS = 5e3;
function restartBackoffDelayMs(consecutiveFailures, baseMs = 750) {
	const MAX = 3e4;
	const raw = baseMs * 2 ** Math.max(0, consecutiveFailures);
	return Math.min(raw, MAX);
}
function shouldCircuitBreak(consecutiveFailures, limit = 12) {
	return consecutiveFailures >= limit;
}
function helperRunIsStable(elapsedMs) {
	return elapsedMs >= HELPER_STABLE_MS;
}
/** Windows NTSTATUS 退出码 → 中文短语；只收「进程被系统当场终止」这一类，其余不收录。 */
const WINDOWS_EXIT_MEANINGS = {
	3221225477: "アクセス違反",
	[SANDBOX_INIT_FAILED_CODE]: "ブレークポイント（サンドボックスの初期化失敗）",
	3221225781: "DLL が見つかりません",
	3221225794: "DLL の初期化に失敗しました"
};
/**
* 把子进程退出码翻成一句人话。
*
* 只认 Windows 的 NTSTATUS 形态（无符号值 ≥ 0x80000000）：POSIX 退出码只有 0–255，不会撞上这张表。
* 入参同时认 Node 的两种报法——`3221225477` 与 `-1073741819` 指向同一个 `0xC0000005`。
* @param code - 子进程退出码；null 表示被信号终止。
* @returns 中文短语；未收录或 code 为 null 时返回 undefined。
*/
function explainExitCode(code) {
	if (code === null) return void 0;
	return WINDOWS_EXIT_MEANINGS[code >>> 0];
}
function describeExit(code, signal) {
	return `code=${String(code)}${describeCodeDetail(code)}, signal=${String(signal)}`;
}
/** 退出码的括号说明：形态像 NTSTATUS 才补十六进制，含义未收录时只留十六进制。 */
function describeCodeDetail(code) {
	if (code === null) return "";
	const unsigned = code >>> 0;
	if (unsigned < 2147483648) return "";
	const hex = `0x${unsigned.toString(16).toUpperCase()}`;
	const meaning = explainExitCode(code);
	return ` (${meaning ? `${hex} ${meaning}` : hex})`;
}
function crashLoopAdvice(platform) {
	const raise = "または DSH_PET_RESTART_MAX_FAILURES で再試行の上限を増やしてから再起動してください。";
	if (platform === "win32") return `別の Electron バージョンに切り替えてください（ログの electron= が指すディレクトリを削除し、DSH_PET_ELECTRON_VERSION で利用可能なバージョンを指定して再起動）。または DSH_PET_ELECTRON_PATH でこの環境でウィンドウを開ける electron.exe を指定してください。${raise}`;
	if (platform === "linux") return `使用できる表示環境（DISPLAY / WAYLAND_DISPLAY）があるか確認してください（表示環境がない場合は Xvfb を使い、DSH_PET_DESKTOP_FORCE=1 を設定してください）。${raise}`;
	return `DSH_PET_ELECTRON_PATH でこの環境でウィンドウを開ける Electron を指定してください。${raise}`;
}
function shouldFallbackToNoSandbox(input) {
	if (input.alreadyApplied || input.customCommand || input.sandboxOptOut) return false;
	if (input.code === null || input.code >>> 0 !== SANDBOX_INIT_FAILED_CODE) return false;
	if (input.sawOutput) return false;
	return input.ranMs < SANDBOX_FALLBACK_WINDOW_MS;
}
function helperOutputIsMeaningful(chunk) {
	return Boolean(chunk.trim());
}
const RESTART_BASE_MS_DEFAULT = 750;
const RESTART_MAX_FAILURES_DEFAULT = 12;
function envPositiveInt(value, fallback) {
	const parsed = Number.parseInt(String(value ?? ""), 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
function waitForChildExit(child, timeoutMs, onTimeout) {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolve$1) => {
		let giveUpTimer;
		const done = () => {
			clearTimeout(killTimer);
			if (giveUpTimer) clearTimeout(giveUpTimer);
			child.removeListener("exit", done);
			resolve$1();
		};
		const killTimer = setTimeout(() => {
			onTimeout();
			giveUpTimer = setTimeout(done, HELPER_STOP_GRACE_MS);
			giveUpTimer.unref?.();
		}, timeoutMs);
		killTimer.unref?.();
		child.once("exit", done);
	});
}
function waitChildExitWithin(child, timeoutMs) {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolve$1) => {
		const done = () => {
			clearTimeout(timer);
			child.removeListener("exit", done);
			resolve$1();
		};
		const timer = setTimeout(done, Math.max(0, timeoutMs));
		timer.unref?.();
		child.once("exit", done);
	});
}

//#endregion
//#region src/host/helper/quit.ts
const HELPER_QUIT_PATH = "/quit";
const HELPER_QUIT_REQUEST_MS = 1e3;
const HELPER_QUIT_WAIT_MS = 1500;
function quitUrlOf(callbackUrl) {
	return callbackUrl.endsWith("/respond") ? `${callbackUrl.slice(0, -8)}${HELPER_QUIT_PATH}` : callbackUrl;
}
async function requestHelperQuit(options) {
	const { callbackUrl, token, timeoutMs = HELPER_QUIT_REQUEST_MS, fetchImpl } = options;
	if (!callbackUrl || !token) return false;
	try {
		const resp = await (fetchImpl ?? fetch)(quitUrlOf(callbackUrl), {
			method: "POST",
			headers: { "x-dsh-pet-helper-token": token },
			signal: AbortSignal.timeout(timeoutMs)
		});
		return resp.ok;
	} catch {
		return false;
	}
}

//#endregion
//#region src/host/helper/child.ts
/** 日志里的运行时身份：` · electron=<路径> (<版本>)`；版本读不到时只留路径。 */
function electronIdentity(electronExe) {
	const version = readElectronVersion(electronExe);
	return ` · electron=${electronExe}${version ? ` (${version})` : ""}`;
}
function helperSpawnEnv(hostPid, extra) {
	const env = {
		...process.env,
		DSH_PET_HOST_PID: String(hostPid),
		...extra
	};
	delete env.ELECTRON_RUN_AS_NODE;
	return env;
}
function helperLaunchArgs(baseArgs, opts) {
	return opts.sandboxFallback && !opts.customCommand ? ["--no-sandbox", ...baseArgs] : [...baseArgs];
}
var HelperProcess = class {
	constructor(options = {}, logger = console) {
		this.options = options;
		this.logger = logger;
		this.child = void 0;
		this.stopping = false;
		this.restartTimer = void 0;
		this.restartFailures = 0;
		this.lastStartAt = 0;
		this.stdoutBuffer = "";
		this.stderrBuffer = "";
		this.launchIdentity = "";
		this.hasSandboxFallbackApplied = false;
		this.hasChildOutput = false;
		this.callbackUrl = "";
		this.callbackToken = "";
	}
	/** 拉起子进程；已有子进程在跑或正在停止时直接返回现有句柄。 */
	start() {
		if (this.child || this.stopping) return this.child;
		this.lastStartAt = Date.now();
		const helperPath = this.options.helperPath || defaultHelperMain;
		const launch = this.options.command ? {
			command: this.options.command,
			args: this.options.args || [helperPath]
		} : defaultLaunch(this.options);
		const command = launch.command;
		const args = helperLaunchArgs(this.options.args || launch.args, {
			sandboxFallback: this.hasSandboxFallbackApplied,
			customCommand: Boolean(this.options.command)
		});
		if (!this.options.command && shouldForceXWayland()) this.logger.info?.(`dsh-pet desktop helper: Wayland セッションのため XWayland を強制します（--ozone-platform=x11）`);
		else if (!this.options.command && process.platform === "linux" && process.env.WAYLAND_DISPLAY) this.logger.warn?.(`dsh-pet desktop helper: XWayland のない Wayland のみの環境では、デスクトップモードの位置決め・最前面表示・クリック透過は利用できません。X11 セッションに切り替えてください`);
		this.hasChildOutput = false;
		const callbackToken = randomBytes(16).toString("hex");
		this.callbackToken = callbackToken;
		this.callbackUrl = "";
		this.launchIdentity = electronIdentity(command);
		const cwd = this.options.cwd || dshHomeDir();
		mkdirSync(cwd, { recursive: true });
		const child = spawn(command, args, {
			cwd,
			env: helperSpawnEnv(process.pid, {
				...this.options.env,
				DSH_PET_CALLBACK_TOKEN: callbackToken
			}),
			stdio: [
				"pipe",
				"pipe",
				"pipe"
			],
			windowsHide: true
		});
		this.child = child;
		const stableTimer = setTimeout(() => {
			if (this.child === child && !this.stopping) this.logger.info?.(`dsh-pet desktop helper stable for ${HELPER_STABLE_MS / 6e4}m${this.launchIdentity}`);
		}, HELPER_STABLE_MS);
		stableTimer.unref?.();
		child.once("error", (error) => {
			this.logger.error?.(`dsh-pet desktop helper failed to start: ${error.message}${this.launchIdentity}`);
			if (child.pid === void 0 && this.child === child) {
				this.child = void 0;
				clearTimeout(stableTimer);
				this.scheduleRestart();
			}
		});
		child.once("exit", (code, signal) => {
			if (this.child !== child) return;
			this.child = void 0;
			clearTimeout(stableTimer);
			if (!this.stopping) {
				if (this.applySandboxFallback(code)) return;
				this.logger.warn?.(`dsh-pet desktop helper exited (${describeExit(code, signal)})${this.launchIdentity}; restarting`);
				this.scheduleRestart();
			}
		});
		child.stdout.on("data", (chunk) => {
			const text = String(chunk);
			if (helperOutputIsMeaningful(text)) this.hasChildOutput = true;
			this.onStdoutChunk(text);
		});
		child.stderr.on("data", (chunk) => {
			this.stderrBuffer += String(chunk);
			let nl;
			while ((nl = this.stderrBuffer.indexOf("\n")) >= 0) {
				const line = this.stderrBuffer.slice(0, nl).trim();
				this.stderrBuffer = this.stderrBuffer.slice(nl + 1);
				if (!line) continue;
				const callback = /bridge callback: (http:\/\/127\.0\.0\.1:\d+)\/respond/.exec(line);
				if (callback) this.callbackUrl = `${callback[1]}/respond`;
				if (helperOutputIsMeaningful(line)) {
					this.hasChildOutput = true;
					this.logger.warn?.(`[dsh-pet desktop helper] ${line}`);
				}
			}
		});
		child.stdin?.on("error", () => {});
		return child;
	}
	/** stdout 按行缓冲：`dsh-pet-bridge:` 前缀整行 = 协议请求，其余 = 日志行。 */
	onStdoutChunk(chunk) {
		this.stdoutBuffer += chunk;
		let nl;
		while ((nl = this.stdoutBuffer.indexOf("\n")) >= 0) {
			const line = this.stdoutBuffer.slice(0, nl);
			this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
			const trimmed = line.trim();
			if (!trimmed) continue;
			if (trimmed.startsWith(BRIDGE_PREFIX)) {
				this.handleBridgeLine(trimmed);
				continue;
			}
			this.logger.debug?.(`[dsh-pet desktop helper] ${trimmed}`);
		}
	}
	/** 处理一条协议请求：交给宿主 bridgeHandler，结果按 id POST 回 main.js 的回调服务器
	*  （cb 由请求行携带；不走 stdin —— Electron 主进程收不到 piped stdin） */
	async handleBridgeLine(line) {
		const child = this.child;
		if (!child?.stdin || !this.options.bridgeHandler) return;
		let req;
		try {
			req = JSON.parse(line.slice(BRIDGE_PREFIX.length));
		} catch {
			this.logger.warn?.("[dsh-pet desktop helper] bridge プロトコルの行が不正なため無視しました");
			return;
		}
		if (typeof req.id !== "number") return;
		if (typeof req.cb === "string" && /^https?:[/][/]/.test(req.cb)) this.callbackUrl = req.cb;
		try {
			const resp = await this.options.bridgeHandler(req);
			this.sendBridgeResponse(req, resp);
		} catch (e) {
			this.sendBridgeResponse(req, {
				id: req.id,
				status: 500,
				contentType: "application/json; charset=utf-8",
				body: JSON.stringify({ error: `bridge handler error: ${e instanceof Error ? e.message : String(e)}` })
			});
		}
	}
	/** 把应答发回 main.js：优先 POST 到请求行携带的 cb（本地回调服务器）；无 cb 时回写 stdin（低版本兼容）。 */
	sendBridgeResponse(req, resp) {
		const cb = typeof req.cb === "string" && /^https?:[/][/]/.test(req.cb) ? req.cb : "";
		if (cb) {
			fetch(cb, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(resp)
			}).catch(() => {});
			return;
		}
		const child = this.child;
		if (!child?.stdin || child.stdin.destroyed) return;
		try {
			child.stdin.write(BRIDGE_PREFIX + JSON.stringify(resp) + "\n");
		} catch {}
	}
	/** 置停止位并清重启定时器：之后子进程 exit 不得再被当成崩溃重启。 */
	beginStop(reason) {
		this.stopping = true;
		if (this.restartTimer) clearTimeout(this.restartTimer);
		this.restartTimer = void 0;
		this.logger.debug?.(`dsh-pet desktop helper stopping (${reason})`);
	}
	/** 停止 helper：发 SIGTERM 即返回，不等它退出。宿主退出 / 插件卸载路径用它——宿主马上就没了
	*  （Windows 有 job 对象、POSIX 有 helper 自己的 host-liveness 兜底）。
	*  停止后要立刻重启的场景必须用 stopAndWait()，否则新旧进程会短暂重叠。 */
	stop(reason = "plugin-disposed") {
		this.beginStop(reason);
		const child = this.child;
		if (!child) return;
		child.kill();
	}
	/**
	* 停止 helper 并等它真正退出：只发一次 SIGTERM 就 spawn 新进程是不行的——Electron 收到 SIGTERM 后
	* 关窗、销毁 GPU/动画合成器是异步的（几百 ms 起），旧窗口（旧大小）还没消失、新窗口已经画出来，
	* 桌面上会短暂出现「两只宠物」。所以：① 先置 `stopping`（由 beginStop() 完成），守护逻辑不得把这次
	* 主动停止误判成崩溃去自动重启；② 先请它自己退（POST /quit）：Windows 上 kill() 是 TerminateProcess，
	* 信号到不了 JS，before-quit 不跑、托盘图标没人删——重启几次通知区就多几个「幽灵图标」；③ 只等
	* `exit` 不等 `close`——stdio 管道关闭远早于进程真正退出；④ `timeoutMs` 是整段停止的总预算：请退
	* 请求、等它自己退、等 kill 生效都从同一 deadline 扣；预算耗尽后升级 SIGKILL 再给 1s 宽限，
	* 配置保存绝不能被无限挂住。
	*/
	async stopAndWait(reason = "plugin-disposed", timeoutMs = HELPER_STOP_TIMEOUT_MS) {
		this.beginStop(reason);
		const child = this.child;
		if (!child) return;
		const deadline = Date.now() + timeoutMs;
		const remaining = () => Math.max(0, deadline - Date.now());
		const canRequestQuit = Boolean(this.callbackUrl && this.callbackToken);
		const accepted = canRequestQuit ? await requestHelperQuit({
			callbackUrl: this.callbackUrl,
			token: this.callbackToken,
			timeoutMs: Math.max(1, Math.min(HELPER_QUIT_REQUEST_MS, remaining()))
		}) : false;
		if (!canRequestQuit) this.logger.debug?.(`dsh-pet desktop helper: コールバック URL / トークンがないため強制終了します（${reason}）`);
		else if (!accepted) this.logger.warn?.(`dsh-pet desktop helper: 正常終了の要求に失敗したため強制終了します（${reason}）`);
		if (accepted) {
			await waitChildExitWithin(child, Math.min(HELPER_QUIT_WAIT_MS, remaining()));
			if (this.child !== child) return;
		}
		try {
			child.kill();
		} catch {}
		const killBudget = remaining();
		await waitForChildExit(child, killBudget, () => {
			this.logger.warn?.(`dsh-pet desktop helper: ${killBudget}ms 以内に終了しないため SIGKILL に切り替えます（${reason}）`);
			try {
				child.kill("SIGKILL");
			} catch {}
		});
	}
	/** 沙箱初始化失败的特殊崩溃 → 改用 `--no-sandbox` 立刻重试一次，不计入退避与熔断额度。 */
	applySandboxFallback(code) {
		const applied = shouldFallbackToNoSandbox({
			code,
			sawOutput: this.hasChildOutput,
			ranMs: Date.now() - this.lastStartAt,
			alreadyApplied: this.hasSandboxFallbackApplied,
			customCommand: Boolean(this.options.command),
			sandboxOptOut: process.env.DSH_PET_GPU_SANDBOX === "1"
		});
		if (!applied) return false;
		this.hasSandboxFallbackApplied = true;
		this.logger.warn?.(`dsh-pet desktop helper: Chromium サンドボックスの初期化に失敗して即終了しました（${describeExit(code, null)}）。--no-sandbox で 1 回だけ再試行します${this.launchIdentity}`);
		this.start();
		return true;
	}
	scheduleRestart() {
		if (this.restartTimer || this.stopping) return;
		if (helperRunIsStable(Date.now() - this.lastStartAt)) this.restartFailures = 0;
		else this.restartFailures += 1;
		if (shouldCircuitBreak(this.restartFailures, this.resolveMaxFailures())) {
			this.logger.error?.(`dsh-pet desktop helper crashed ${this.restartFailures} consecutive times; circuit breaker tripped, no more restarts${this.launchIdentity} · 対処方法：${crashLoopAdvice(process.platform)}`);
			return;
		}
		const base = this.resolveRestartBaseMs();
		const delay = restartBackoffDelayMs(this.restartFailures - 1, base);
		this.logger.warn?.(`dsh-pet desktop helper exited; restarting in ${Math.round(delay)}ms (attempt ${this.restartFailures}, consecutive-crash limit ${this.resolveMaxFailures()})`);
		this.restartTimer = setTimeout(() => {
			this.restartTimer = void 0;
			this.start();
		}, delay);
		this.restartTimer.unref?.();
	}
	/** 退避基值：DSH_PET_RESTART_BASE_MS（ms，>0）可调，默认 750。 */
	resolveRestartBaseMs() {
		return envPositiveInt(process.env.DSH_PET_RESTART_BASE_MS, RESTART_BASE_MS_DEFAULT);
	}
	/** 熔断阈值：DSH_PET_RESTART_MAX_FAILURES（次，>0）可调，默认 12。 */
	resolveMaxFailures() {
		return envPositiveInt(process.env.DSH_PET_RESTART_MAX_FAILURES, RESTART_MAX_FAILURES_DEFAULT);
	}
};

//#endregion
//#region src/host/todo/types.ts
const TODO_FILE_VERSION = 1;
const TODO_TEXT_MAX = 200;
const TODO_BODY_MAX_BYTES = 16 * 1024;
function normalizeTodoText(raw) {
	if (typeof raw !== "string") return null;
	const text = raw.trim();
	if (text === "") return null;
	if (Array.from(text).length > TODO_TEXT_MAX) return null;
	return text;
}
function normalizeTodoDueAt(raw) {
	if (raw === null || raw === void 0) return {
		ok: true,
		value: null
	};
	if (typeof raw !== "number" || !Number.isFinite(raw)) return { ok: false };
	if (Math.abs(raw) > 864e13) return { ok: false };
	return {
		ok: true,
		value: raw
	};
}
/** 读一个有限数字，非法时回落。 */
function finiteOr$1(raw, fallback) {
	return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}
function parseTodoRecord(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const record = raw;
	if (typeof record.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(record.id)) return null;
	const text = normalizeTodoText(record.text);
	if (text === null) return null;
	const due = normalizeTodoDueAt(record.dueAt);
	if (!due.ok) return null;
	const createdAt = finiteOr$1(record.createdAt, 0);
	const updatedAt = finiteOr$1(record.updatedAt, createdAt);
	const done = record.done === true;
	const completedAt = done ? finiteOr$1(record.completedAt, updatedAt) : null;
	const lastRemindedAt = typeof record.lastRemindedAt === "number" && Number.isFinite(record.lastRemindedAt) ? record.lastRemindedAt : null;
	return {
		id: record.id,
		text,
		dueAt: due.value,
		done,
		createdAt,
		updatedAt,
		completedAt,
		lastRemindedAt
	};
}
function parseTodoFile(raw) {
	const root = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
	const list = Array.isArray(root.todos) ? root.todos : [];
	const out = [];
	const seen = new Set();
	for (const item of list) {
		const todo = parseTodoRecord(item);
		if (todo === null || seen.has(todo.id)) continue;
		seen.add(todo.id);
		out.push(todo);
	}
	return out;
}
function cloneTodo(todo) {
	return { ...todo };
}
function sortTodos(list) {
	return [...list].sort((a, b) => {
		if (a.done !== b.done) return a.done ? 1 : -1;
		if (a.done) return (b.completedAt ?? 0) - (a.completedAt ?? 0);
		const aDue = a.dueAt ?? Number.POSITIVE_INFINITY;
		const bDue = b.dueAt ?? Number.POSITIVE_INFINITY;
		if (aDue !== bDue) return aDue - bDue;
		return a.createdAt - b.createdAt;
	});
}

//#endregion
//#region src/host/todo/store.ts
const TODO_FILE_NAME = "todos.json";
/** 异常 → 一行可读原因（日志用，不外泄给 HTTP 响应）。 */
function messageOf$1(error) {
	return error instanceof Error ? error.message : String(error);
}
var TodoStore = class {
	constructor(options) {
		this.file = options.file;
		this.log = options.log;
		this.now = options.now ?? (() => Date.now());
		this.queue = Promise.resolve();
		this.cached = null;
		this.seq = 0;
	}
	/** 全部待办（排序后的副本）。 */
	list() {
		return this.run(async () => {
			await this.ensureLoaded();
			return sortTodos(this.cached ?? []).map(cloneTodo);
		});
	}
	/**
	* 新建一条。
	*
	* id 由时间戳 + 进程内序号生成：重启后时间戳不同，旧 id 不会撞。
	*
	* @param input - 已校验的正文与到期时刻。
	* @returns 落盘成功后的记录副本。
	*/
	create(input) {
		return this.run(async () => {
			await this.ensureLoaded();
			const at = this.now();
			this.seq += 1;
			const todo = {
				id: `todo-${at.toString(36)}-${this.seq.toString(36)}`,
				text: input.text,
				dueAt: input.dueAt,
				done: false,
				createdAt: at,
				updatedAt: at,
				completedAt: null,
				lastRemindedAt: null
			};
			await this.persist([...this.cached ?? [], todo]);
			return cloneTodo(todo);
		});
	}
	/**
	* 更新一条。
	*
	* 改期限或重新打开都会清空 `lastRemindedAt`：提醒按新的到期时刻重新排期。
	*
	* @returns 更新后的记录；id 不存在返回 null。
	*/
	update(id, patch) {
		return this.run(async () => {
			await this.ensureLoaded();
			const list = this.cached ?? [];
			const index = list.findIndex((todo) => todo.id === id);
			if (index < 0) return null;
			const prev = list[index];
			const at = this.now();
			const next = {
				...prev,
				updatedAt: at
			};
			if (patch.text !== void 0) next.text = patch.text;
			if (patch.dueAt !== void 0) {
				next.dueAt = patch.dueAt;
				next.lastRemindedAt = null;
			}
			if (patch.done !== void 0) {
				next.done = patch.done;
				next.completedAt = patch.done ? prev.completedAt ?? at : null;
				if (!patch.done) next.lastRemindedAt = null;
			}
			const updated = [...list];
			updated[index] = next;
			await this.persist(updated);
			return cloneTodo(next);
		});
	}
	/**
	* 删除一条。
	*
	* @returns 删掉的条数；0 表示本来就没有（幂等，不当成错误）。
	*/
	remove(id) {
		return this.run(async () => {
			await this.ensureLoaded();
			const list = this.cached ?? [];
			const next = list.filter((todo) => todo.id !== id);
			if (next.length === list.length) return 0;
			await this.persist(next);
			return 1;
		});
	}
	/** 记下一次提醒时刻：只动 `lastRemindedAt`，不推进 `updatedAt`（那不是用户修改）。 */
	markReminded(id, at) {
		return this.run(async () => {
			await this.ensureLoaded();
			const list = this.cached ?? [];
			const index = list.findIndex((todo) => todo.id === id);
			if (index < 0) return;
			const next = [...list];
			next[index] = {
				...list[index],
				lastRemindedAt: at
			};
			await this.persist(next);
		});
	}
	/** 队列：上一个任务结束后执行下一个；失败不影响后续任务。 */
	run(task) {
		const next = this.queue.then(task, task);
		this.queue = next.then(() => void 0, () => void 0);
		return next;
	}
	async ensureLoaded() {
		if (this.cached !== null) return;
		this.cached = await this.readDisk();
	}
	async readDisk() {
		let raw;
		try {
			raw = await readFile(this.file, "utf8");
		} catch (error) {
			if (error.code !== "ENOENT") this.log.warn?.(`[dsh-pet] ToDo ファイルの読み込みに失敗したため、空の一覧で続行します：${messageOf$1(error)}`);
			return [];
		}
		try {
			return parseTodoFile(JSON.parse(raw));
		} catch (error) {
			this.log.warn?.(`[dsh-pet] ToDo ファイルの解析に失敗したため、空の一覧で続行します：${messageOf$1(error)}`);
			return [];
		}
	}
	/** 原子写：临时文件写完再 rename，进程中途退出不会留下半个 JSON。 */
	async persist(next) {
		const file = {
			version: TODO_FILE_VERSION,
			todos: [...next]
		};
		await mkdir(dirname(this.file), { recursive: true });
		const temp = this.file + ".tmp";
		await writeFile(temp, JSON.stringify(file, null, 2) + "\n", "utf8");
		await rename(temp, this.file);
		this.cached = [...next];
	}
};

//#endregion
//#region src/host/note/types.ts
const NOTE_FILE_VERSION = 1;
const NOTE_TITLE_MAX = 160;
const NOTE_BODY_MAX = 1e5;
const NOTE_CATEGORY_MAX = 40;
const NOTE_BODY_MAX_BYTES = 1024 * 1024;
const DEFAULT_NOTE_TITLE = "無題のノート";
/** 码点数：与待办同一套计数方式，避免 emoji 被算成两个字。 */
function codePoints(text) {
	return Array.from(text).length;
}
function normalizeNoteTitle(raw) {
	if (typeof raw !== "string") return null;
	const title = raw.trim();
	if (title === "") return DEFAULT_NOTE_TITLE;
	if (codePoints(title) > NOTE_TITLE_MAX) return null;
	return title;
}
function normalizeNoteBody(raw) {
	if (typeof raw !== "string") return null;
	if (codePoints(raw) > NOTE_BODY_MAX) return null;
	return raw;
}
function normalizeNoteCategory(raw) {
	if (raw === null || raw === void 0) return {
		ok: true,
		value: null
	};
	if (typeof raw !== "string") return { ok: false };
	const category = raw.trim();
	if (category === "") return {
		ok: true,
		value: null
	};
	if (codePoints(category) > NOTE_CATEGORY_MAX) return { ok: false };
	return {
		ok: true,
		value: category
	};
}
function normalizeNoteTodoId(raw) {
	if (raw === null || raw === void 0) return {
		ok: true,
		value: null
	};
	if (typeof raw !== "string") return { ok: false };
	const id = raw.trim();
	if (id === "") return {
		ok: true,
		value: null
	};
	if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return { ok: false };
	return {
		ok: true,
		value: id
	};
}
/** 读一个有限数字，非法时回落。 */
function finiteOr(raw, fallback) {
	return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}
function parseNoteRecord(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const record = raw;
	if (typeof record.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(record.id)) return null;
	const title = normalizeNoteTitle(record.title) ?? DEFAULT_NOTE_TITLE;
	const body = normalizeNoteBody(record.body) ?? "";
	const category = normalizeNoteCategory(record.category);
	const todoId = normalizeNoteTodoId(record.todoId);
	const createdAt = finiteOr(record.createdAt, 0);
	const updatedAt = finiteOr(record.updatedAt, createdAt);
	return {
		id: record.id,
		title,
		body,
		category: category.ok ? category.value : null,
		isPinned: record.isPinned === true,
		isArchived: record.isArchived === true,
		todoId: todoId.ok ? todoId.value : null,
		createdAt,
		updatedAt
	};
}
function parseNoteFile(raw) {
	const root = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
	const version = typeof root.version === "number" && Number.isFinite(root.version) ? root.version : NOTE_FILE_VERSION;
	if (version > NOTE_FILE_VERSION) throw new Error(`ノートファイルのバージョン ${version} は、このバージョンが対応する ${NOTE_FILE_VERSION} より新しいです`);
	const list = Array.isArray(root.notes) ? root.notes : [];
	const out = [];
	const seen = new Set();
	for (const item of list) {
		const note = parseNoteRecord(item);
		if (note === null || seen.has(note.id)) continue;
		seen.add(note.id);
		out.push(note);
	}
	return out;
}
function cloneNote(note) {
	return { ...note };
}
function sortNotes(list) {
	return [...list].sort((a, b) => {
		if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
		if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
		return b.createdAt - a.createdAt;
	});
}

//#endregion
//#region src/host/note/store.ts
const NOTE_FILE_NAME = "notes.json";
/** 异常 → 一行可读原因（日志用，不外泄给 HTTP 响应）。 */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}
var NoteStore = class {
	constructor(options) {
		this.file = options.file;
		this.log = options.log;
		this.now = options.now ?? (() => Date.now());
		this.queue = Promise.resolve();
		this.cached = null;
		this.seq = 0;
	}
	/** 全部笔记（排序后的副本）。 */
	list() {
		return this.run(async () => {
			await this.ensureLoaded();
			return sortNotes(this.cached ?? []).map(cloneNote);
		});
	}
	/**
	* 每条待办挂了几篇笔记。
	*
	* `/todos` 用它给清单补 `noteCount`；没被任何笔记关联的待办不出现在结果里。
	*
	* @returns 待办 id → 笔记篇数。
	*/
	countsByTodo() {
		return this.run(async () => {
			await this.ensureLoaded();
			const counts = {};
			for (const note of this.cached ?? []) {
				if (note.todoId === null) continue;
				counts[note.todoId] = (counts[note.todoId] ?? 0) + 1;
			}
			return counts;
		});
	}
	/**
	* 新建一条。
	*
	* id 由时间戳 + 进程内序号生成：重启后时间戳不同，旧 id 不会撞。
	*
	* @param input - 已校验并归一化的字段（空标题已在路由层换成默认文案）。
	* @returns 落盘成功后的记录副本。
	*/
	create(input) {
		return this.run(async () => {
			await this.ensureLoaded();
			const at = this.now();
			this.seq += 1;
			const note = {
				id: `note-${at.toString(36)}-${this.seq.toString(36)}`,
				title: input.title,
				body: input.body,
				category: input.category,
				isPinned: input.isPinned,
				isArchived: false,
				todoId: input.todoId,
				createdAt: at,
				updatedAt: at
			};
			await this.persist([...this.cached ?? [], note]);
			return cloneNote(note);
		});
	}
	/**
	* 更新一条。
	*
	* 只有真正写进来的字段会被改；`updatedAt` 一律推进（它是排序依据，也是「最近动过」的唯一信号）。
	*
	* @returns 更新后的记录；id 不存在返回 null。
	*/
	update(id, patch) {
		return this.run(async () => {
			await this.ensureLoaded();
			const list = this.cached ?? [];
			const index = list.findIndex((note) => note.id === id);
			if (index < 0) return null;
			const prev = list[index];
			const next = {
				...prev,
				updatedAt: this.now()
			};
			if (patch.title !== void 0) next.title = patch.title;
			if (patch.body !== void 0) next.body = patch.body;
			if (patch.category !== void 0) next.category = patch.category;
			if (patch.isPinned !== void 0) next.isPinned = patch.isPinned;
			if (patch.isArchived !== void 0) next.isArchived = patch.isArchived;
			if (patch.todoId !== void 0) next.todoId = patch.todoId;
			const updated = [...list];
			updated[index] = next;
			await this.persist(updated);
			return cloneNote(next);
		});
	}
	/**
	* 删除一条。
	*
	* @returns 删掉的条数；0 表示本来就没有（幂等，不当成错误）。
	*/
	remove(id) {
		return this.run(async () => {
			await this.ensureLoaded();
			const list = this.cached ?? [];
			const next = list.filter((note) => note.id !== id);
			if (next.length === list.length) return 0;
			await this.persist(next);
			return 1;
		});
	}
	/**
	* 解除某条待办与全部笔记的关联（待办被删时调用）。
	*
	* 只清 `todoId`，**不推进 `updatedAt`**：笔记内容没变，删待办不是这篇笔记的修改，
	* 推进它会让列表顺序凭空空跳一次。没有任何笔记命中时不写盘。
	*
	* @param todoId - 被删除的待办 id。
	* @returns 受影响的笔记篇数。
	*/
	detachTodo(todoId) {
		return this.run(async () => {
			await this.ensureLoaded();
			const list = this.cached ?? [];
			const next = list.map((note) => note.todoId === todoId ? {
				...note,
				todoId: null
			} : note);
			const detached = next.reduce((acc, note, i) => acc + (note === list[i] ? 0 : 1), 0);
			if (detached === 0) return 0;
			await this.persist(next);
			return detached;
		});
	}
	/** 队列：上一个任务结束后执行下一个；失败不影响后续任务。 */
	run(task) {
		const next = this.queue.then(task, task);
		this.queue = next.then(() => void 0, () => void 0);
		return next;
	}
	async ensureLoaded() {
		if (this.cached !== null) return;
		this.cached = await this.readDisk();
	}
	async readDisk() {
		let raw;
		try {
			raw = await readFile(this.file, "utf8");
		} catch (error) {
			if (error.code !== "ENOENT") this.log.warn?.(`[dsh-pet] ノートファイルの読み込みに失敗したため、空の一覧で続行します：${messageOf(error)}`);
			return [];
		}
		try {
			return parseNoteFile(JSON.parse(raw));
		} catch (error) {
			await this.quarantine(messageOf(error));
			return [];
		}
	}
	/**
	* 把读不懂的文件挪到旁边。
	*
	* 备份失败不再往上抛：读路径的契约是「拿不到就给空清单」，让路由去归一错误更糟。
	*
	* @param reason - 读失败的原因（进日志，不外泄）。
	*/
	async quarantine(reason) {
		const backup = `${this.file}.corrupt-${Date.now()}`;
		try {
			await rename(this.file, backup);
			this.log.warn?.(`[dsh-pet] ノートファイルを使用できないため（${reason}）、${backup} にバックアップしました。今回は空の一覧で続行します`);
		} catch (error) {
			this.log.warn?.(`[dsh-pet] ノートファイルを使用できないため（${reason}）、バックアップにも失敗しました：${messageOf(error)}`);
		}
	}
	/** 原子写：临时文件写完再 rename，进程中途退出不会留下半个 JSON。 */
	async persist(next) {
		const file = {
			version: NOTE_FILE_VERSION,
			notes: [...next]
		};
		await mkdir(dirname(this.file), { recursive: true });
		const temp = this.file + ".tmp";
		await writeFile(temp, JSON.stringify(file, null, 2) + "\n", "utf8");
		await rename(temp, this.file);
		this.cached = [...next];
	}
};

//#endregion
//#region src/host/routes/config/save.ts
async function saveConfigRoute(deps, input) {
	if (input.method === "PUT") return saveUserLayer(deps, input);
	if (input.method === "POST") return syncFromDefault(deps);
	return methodNotAllowed();
}
/** 白名单重建用户层后写盘，响应体是保存后的成品聚合。 */
async function saveUserLayer(deps, input) {
	const { configPaths, ctx, requestRestart, userConfigPath, userRoot } = deps;
	let parsed;
	try {
		parsed = JSON.parse(input.body ?? "");
	} catch {
		return invalidJson();
	}
	try {
		const existing = readUserConfig(configPaths);
		const clean = saveUserConfig(parsed, existing);
		if (!clean) return failResult("bad-request", "ペット設定が不正です。{ pets:[{name?,id,size,sizePercent?,balanceEnabled,display,position:{corner,marginX,marginY}}] } の形式で指定してください（id は前後の空白を除いた空でない一意の文字列、sizePercent は 1 以上の数値（省略可）、display は web / desktop / both / none のいずれか。省略可能なトップレベル項目：notificationsEnabled / notifyWhenFocused / whisperImageEnabled / chatImageEnabled / chatAnimationEnabled / nameTooltipEnabled / automationSilent / trayEnabled（真偽値）、whisperEnabled / workStatusEnabled / fixedEnabled（ペットごとの真偽値））");
		if (input.url.searchParams.get("force") !== "1" && userConfigUnparsable(configPaths)) return failResult("user-config-unparsable", "ユーザー設定を解析できません。確認のうえ再作成してください", {
			needConfirm: true,
			userFile: userConfigPath
		});
		await mkdir(userRoot, { recursive: true });
		await writeFile(userConfigPath, JSON.stringify(clean, null, 2), "utf8");
		resetUapiCache();
		requestRestart();
		return okResult(readAllConfig(configPaths));
	} catch (e) {
		ctx.logger?.warn?.(`[dsh-pet] 設定の保存に失敗しました: ${e instanceof Error ? e.message : String(e)}`);
		return failResult("generate-error", "設定の保存に失敗しました");
	}
}
/**
* 把内置默认配置（`assets/config.jsonc` 原文，含注释）整份写入用户配置。
*
* 既是「恢复默认」（合并结果 = 内置默认），又给用户留下一份可直接编辑的完整配置，
* 不必再自己从包内复制一份（见 ../config 的 syncUserConfigFromDefault）。
*/
function syncFromDefault(deps) {
	const { configPaths, requestRestart } = deps;
	try {
		syncUserConfigFromDefault(configPaths);
	} catch (e) {
		return failResult("generate-error", e instanceof Error ? e.message : String(e));
	}
	requestRestart();
	return okResult(readAllConfig(configPaths));
}

//#endregion
//#region src/host/routes/config/layer.ts
function resolveConfigLayer(deps, entry) {
	if (entry === "main") return {
		ok: true,
		layer: {
			path: deps.userConfigPath,
			dir: deps.userRoot,
			existing: readUserConfig(deps.configPaths)
		}
	};
	const file = readPetConfigEntry(deps.configPaths, entry);
	if (!file) return { ok: false };
	return {
		ok: true,
		layer: {
			path: file.path,
			dir: deps.petConfigDir,
			existing: file.raw
		}
	};
}

//#endregion
//#region src/host/routes/config/display.ts
async function setPetDisplay(deps, input) {
	if (input.method !== "POST") return methodNotAllowed();
	let payload;
	try {
		payload = JSON.parse(input.body ?? "");
	} catch {
		return invalidJson();
	}
	const petId = typeof payload.id === "string" ? payload.id.trim() : "";
	const nextDisplay = String(payload.display ?? "");
	if (!petId) return failResult("pet-required", "pet は必須です。操作するデスクトップペットを指定してください");
	if (!PET_DISPLAY_SET.has(nextDisplay)) return failResult("bad-request", `display は web / desktop / both / none のいずれかにしてください：${nextDisplay}`);
	let merged;
	try {
		merged = readAllConfig(deps.configPaths);
	} catch (e) {
		return failResult("generate-error", e instanceof Error ? e.message : String(e));
	}
	const hit = findPetInstance(merged, petId);
	if (!hit) return failResult("unknown-pet", `指定されたデスクトップペットが見つかりません：${petId}`);
	const resolved = resolveConfigLayer(deps, hit.entry);
	if (!resolved.ok) return failResult("generate-error", `ペットエントリーの設定ファイルが見つかりません：${hit.entry}`);
	const layer = resolved.layer;
	const layerPets = Array.isArray(hit.conf.pets) ? hit.conf.pets : [];
	const pets = layerPets.map((p) => String(p.id) === petId ? {
		...p,
		display: nextDisplay
	} : p);
	const clean = saveUserConfig({ pets }, layer.existing);
	if (!clean) return failResult("bad-request", "ペット設定が不正です");
	try {
		await mkdir(layer.dir, { recursive: true });
		await writeFile(layer.path, JSON.stringify(clean, null, 2), "utf8");
	} catch (e) {
		return failResult("generate-error", e instanceof Error ? e.message : String(e));
	}
	deps.state.writeSection("config", {});
	if (nextDisplay === "none") deps.lock.release({
		petId,
		force: true
	});
	deps.requestRestart();
	return okResult(readAllConfig(deps.configPaths));
}

//#endregion
//#region src/host/routes/config/entry.ts
/** main 条目连同全局字段走 PUT /config，本端点只收「种类」层。 */
const MAIN_ENTRY = "main";
/** 实例数组非法时的统一文案：saveUserConfig 只回 null，细节必须在这里讲清。 */
const INVALID_PETS = "pets が不正です：その種類のすべてのインスタンス（1 件以上）を指定し、各 ID を一意にしたうえで size / balanceEnabled / display / position をすべて正しく指定してください";
/**
* 找出与其它条目冲突的实例 id。
*
* 合并后 id 跨条目全局唯一，重复的实例会被静默跳过（只告警一次）；不在写盘前拦住，
* 用户看到的是「保存成功、宠物消失」。
*
* @param deps - 路由层依赖（路径集）。
* @param entry - 本次要写的条目；它自己的旧 id 不算冲突。
* @param pets - 已过白名单的实例数组。
* @returns 冲突描述列表；空数组表示没有冲突。
*/
function conflictingIds(deps, entry, pets) {
	const merged = readAllConfig(deps.configPaths);
	const taken = new Map();
	for (const [key, conf] of Object.entries(merged)) {
		if (key === entry) continue;
		const list = Array.isArray(conf?.pets) ? conf.pets : [];
		for (const pet of list) taken.set(String(pet.id), key);
	}
	const out = [];
	for (const pet of pets) {
		const id = String(pet.id);
		const owner = taken.get(id);
		if (owner !== void 0) out.push(`${id}（「${owner}」で使用済み）`);
	}
	return out;
}
async function savePetLayer(deps, input) {
	if (input.method !== "POST") return methodNotAllowed();
	let payload;
	try {
		payload = JSON.parse(input.body ?? "");
	} catch {
		return invalidJson();
	}
	const entry = typeof payload.entry === "string" ? payload.entry.trim() : "";
	if (!entry) return failResult("bad-request", "entry は必須です。書き込む種類（pet/<名前>-config.json のファイル名プレフィックス）を指定してください");
	if (!isValidPetId(entry)) return failResult("bad-request", `entry はパス要素として使用できません：${entry}`);
	if (entry === MAIN_ENTRY) return failResult("bad-request", "main エントリーは PUT /config を使用してください（グローバル設定も必要です）");
	const pets = payload.pets;
	if (!Array.isArray(pets) || pets.length === 0) return failResult("bad-request", INVALID_PETS);
	const resolved = resolveConfigLayer(deps, entry);
	if (!resolved.ok) return failResult("unknown-entry", `その種類はありません：${entry}`);
	const layer = resolved.layer;
	const clean = saveUserConfig({ pets }, layer.existing);
	if (!clean) return failResult("bad-request", INVALID_PETS);
	const instances = clean.pets;
	let conflicts;
	try {
		conflicts = conflictingIds(deps, entry, instances);
	} catch (e) {
		return failResult("generate-error", e instanceof Error ? e.message : String(e));
	}
	if (conflicts.length > 0) return failResult("bad-request", "ペット ID がほかの種類と競合しています：" + conflicts.join("、"));
	try {
		await mkdir(layer.dir, { recursive: true });
		await writeFile(layer.path, JSON.stringify(clean, null, 2), "utf8");
	} catch (e) {
		return failResult("generate-error", e instanceof Error ? e.message : String(e));
	}
	deps.state.writeSection("config", {});
	for (const pet of instances) if (pet.display === "none") deps.lock.release({
		petId: String(pet.id),
		force: true
	});
	deps.requestRestart();
	return okResult(readAllConfig(deps.configPaths));
}

//#endregion
//#region src/host/routes/config/index.ts
async function handleConfigRoutes(deps, input) {
	if (input.rest === "config") return input.method === "GET" ? getConfig(deps) : saveConfigRoute(deps, input);
	if (input.rest === "pet-display") return setPetDisplay(deps, input);
	if (input.rest === "pet-config") return savePetLayer(deps, input);
	if (input.rest === "config/meta") return getMeta(deps);
	if (input.rest === "config/defaults") return input.method === "GET" ? getConfigDefaults(deps) : methodNotAllowed();
	return void 0;
}
/** 合并成品：唯一配置入口，浏览器 / 桌面 / 设置页直接消费，无需任何校验或兜底。 */
function getConfig(deps) {
	try {
		return okResult(readAllConfig(deps.configPaths), { "cache-control": "no-cache, no-store" });
	} catch (e) {
		return failResult("generate-error", e instanceof Error ? e.message : String(e));
	}
}
/**
* 内置默认原文：与成品读取同一失败实体，但只读包内文件、不叠用户层。
* 返回形状刻意与 GET /config 一致（顶层是条目名），前端据此复用自己的成品解析。
*/
function getConfigDefaults(deps) {
	try {
		return okResult({ main: readDefaultConfig(deps.configPaths) }, { "cache-control": "no-cache, no-store" });
	} catch (e) {
		return failResult("generate-error", e instanceof Error ? e.message : String(e));
	}
}
/** 路径与存储清单：只读环境与路径，不做业务判断，因此没有失败实体。 */
function getMeta(deps) {
	const { log, memesUserRoot, thumbUserRoot, userConfigPath, userRoot } = deps;
	return okResult({
		user: userConfigPath,
		default: join(PACKAGE_ROOT, "assets", "config.jsonc"),
		animations: thumbUserRoot,
		memes: memesUserRoot,
		todos: join(userRoot, TODO_FILE_NAME),
		notes: join(userRoot, NOTE_FILE_NAME),
		logs: log.file,
		storage: storageEntries({
			userDataRoot: userRoot,
			electronDir: electronLandingDir(),
			home: homedir(),
			packageRoot: PACKAGE_ROOT
		}),
		profile: profileNameFrom(PACKAGE_ROOT) ?? ""
	});
}

//#endregion
//#region src/host/routes/desktop.ts
async function handleDesktopRoutes(deps, input) {
	const { log, optionalService, requestRestart } = deps;
	const { method, rest } = input;
	if (rest === "reload") {
		if (method !== "POST") return methodNotAllowed();
		requestRestart();
		return okResult({ reloading: true });
	}
	if (rest === "quit") {
		const quit = optionalService("shutdownApp");
		const canQuit = typeof quit === "function";
		if (method === "GET") return okResult({ canQuit });
		if (method !== "POST") return methodNotAllowed();
		if (!canQuit) return failResult("unsupported", "ホストが終了機能を提供していません（DSH 内ではデスクトップモードをオフにしてください）");
		setImmediate(() => {
			try {
				quit("トレイから終了");
			} catch (e) {
				log.warn(`[dsh-pet] トレイからの終了に失敗しました：${e instanceof Error ? e.message : String(e)}`);
			}
		});
		return okResult({ ok: true });
	}
	return void 0;
}

//#endregion
//#region src/host/routes/environment.ts
async function handleEnvironmentRoutes(deps, input) {
	const { configPaths, environment, lockBlocked, requirePet, state, surfaceBlocked } = deps;
	const { method, rest, url } = input;
	if (rest !== "environment") return void 0;
	if (method !== "POST") return methodNotAllowed();
	const requested = String(url.searchParams.get("pet") ?? "").trim();
	let petId;
	if (requested !== "") try {
		const cfg = readAllConfig(configPaths);
		const who = requirePet(url.searchParams, () => cfg, { surface: true });
		if (!who.ok) return who.res;
		petId = who.petId;
		const noSurface = surfaceBlocked(cfg, petId, url.searchParams);
		if (noSurface) return noSurface;
		const blocked = lockBlocked(petId, url.searchParams);
		if (blocked) return blocked;
	} catch (e) {
		return failResult("generate-error", e instanceof Error ? e.message : String(e));
	}
	const fresh = url.searchParams.get("fresh") === "1";
	const byIp = url.searchParams.get("ip") === "1";
	const facts = await environment({
		fresh,
		...byIp ? { city: "" } : {}
	});
	const body = { ok: true };
	if (facts.region !== void 0) body.region = facts.region;
	if (facts.city !== void 0) body.city = facts.city;
	if (facts.weather !== void 0) body.weather = facts.weather;
	if (petId === void 0) return okResult(body);
	state.writeSection("env", {
		...facts.region !== void 0 ? { region: facts.region } : {},
		...facts.city !== void 0 ? { city: facts.city } : {},
		...facts.weather !== void 0 ? { weather: facts.weather } : {},
		petId,
		ts: Date.now()
	});
	deps.log.info(`[dsh-pet] 環境情報を取得 pet=${petId}${fresh ? "（強制更新）" : ""}`);
	return okResult({
		...body,
		petId
	});
}

//#endregion
//#region src/host/focus-browser.ts
const require = createRequire(import.meta.url);
function locateLinuxActivate(start) {
	let dir = start;
	for (let depth = 0; depth < 6; depth += 1) {
		const candidate = join(dir, "runtime", "electron-helper", "linux-activate.js");
		if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return void 0;
}
async function focusBrowserWindow(platform = process.platform) {
	if (platform !== "linux") return {
		focused: false,
		reason: "unsupported"
	};
	const modulePath = locateLinuxActivate(dirname(fileURLToPath(import.meta.url)));
	if (!modulePath) return {
		focused: false,
		reason: "module-missing"
	};
	const runtime = require(modulePath);
	if (typeof runtime.activateLinuxBrowser !== "function") return {
		focused: false,
		reason: "module-missing"
	};
	const focused = await runtime.activateLinuxBrowser();
	return focused ? { focused: true } : {
		focused: false,
		reason: "not-focused"
	};
}

//#endregion
//#region src/host/routes/focus-browser.ts
async function handleFocusBrowserRoutes(_deps, input) {
	if (input.rest === "focus-browser") {
		if (input.method !== "POST") return methodNotAllowed();
		return okResult(await focusBrowserWindow());
	}
	return void 0;
}

//#endregion
//#region src/host/surface.ts
const SURFACES = [
	"web",
	"desktop",
	"both",
	"any"
];
const SURFACE_TEXT = "surface は必須です（web / desktop / both / any のいずれか）";
function normalizeSurface(v) {
	return typeof v === "string" && SURFACES.includes(v) ? v : null;
}
function displayCovers(want, display) {
	switch (want) {
		case "any": return display === "web" || display === "desktop" || display === "both" || display === "none";
		case "web": return display === "web" || display === "both";
		case "desktop": return display === "desktop" || display === "both";
		case "both": return display === "both";
	}
}
function isDisplayed(display) {
	return displayCovers("web", display) || displayCovers("desktop", display);
}
function pickVoiceSurface(display) {
	if (displayCovers("desktop", display)) return "desktop";
	if (displayCovers("web", display)) return "web";
	return null;
}
function voiceTargetOfSurface(want) {
	return want === "web" || want === "desktop" ? want : void 0;
}

//#endregion
//#region src/host/memes.ts
function readMemePool(memes, dirs) {
	if (!memes || typeof memes !== "object" || Array.isArray(memes)) return [];
	if (dirs.length === 0) return [];
	const out = [];
	for (const [name$1, desc] of Object.entries(memes)) {
		const text = typeof desc === "string" ? desc.trim() : "";
		if (!name$1 || !text) continue;
		if (!dirs.some((dir) => existsSync(join(dir, name$1 + ".png")))) continue;
		out.push({
			name: name$1,
			desc: text
		});
	}
	return out;
}
function pickMeme(pool, random = Math.random) {
	if (pool.length === 0) return void 0;
	const idx = Math.floor(random() * pool.length) % pool.length;
	return pool[idx];
}
function matchMeme(pool, name$1) {
	const key = String(name$1 ?? "").trim();
	return key ? pool.find((m) => m.name === key) : void 0;
}
/** 配图选择标记：`[图:名称]` 附在回复末尾（容忍全角冒号与前后空白）。 */
const IMG_TAG = /\[图[:：]\s*([^\]\n]+?)\s*\]\s*$/;
function extractChatImage(text, pool) {
	const m = IMG_TAG.exec(text);
	if (!m) return { text };
	const hit = matchMeme(pool, m[1] ?? "");
	const body = text.slice(0, m.index).trim();
	if (!hit || !body) return { text };
	return {
		text: body,
		image: hit.name
	};
}
function memeCatalog(pool) {
	return pool.map((m) => "- " + m.name + "：" + m.desc).join("\n");
}
function limitPool(pool, limit) {
	const n = Math.floor(Number(limit));
	if (!Number.isFinite(n) || n <= 0) return pool;
	return pool.slice(0, n);
}

//#endregion
//#region src/host/anim.ts
/** 配置里的池子收窄：非数组、非字符串项一律丢弃。 */
function strings$1(v) {
	return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x !== "") : [];
}
/** 朝向收窄：只认两个字面量，其余（大小写、空白、非字符串）一律不算。 */
const petFacing = (v) => v === "left" || v === "right" ? v : null;
function animationNames(animations) {
	const a = animations && typeof animations === "object" ? animations : {};
	const out = [];
	const push = (names) => {
		for (const n of names) if (!out.includes(n)) out.push(n);
	};
	push(strings$1(a.idle));
	push(strings$1(a.turn));
	push(strings$1(a.drag));
	push(strings$1(a.clicks));
	const moves = a.moves && typeof a.moves === "object" ? a.moves : {};
	push(Array.isArray(moves.actions) ? moves.actions.map((m) => m && typeof m === "object" ? m.name : void 0).filter((x) => typeof x === "string" && x !== "") : []);
	if (Array.isArray(a.categories)) {
		for (const c of a.categories) if (c && typeof c === "object") push(strings$1(c.actions));
	}
	const events = a.events && typeof a.events === "object" ? a.events : {};
	for (const key of Object.keys(events)) {
		const pool = events[key];
		if (!Array.isArray(pool)) continue;
		const names = [];
		for (const slot of pool) if (typeof slot === "string") names.push(slot);
		else names.push(...strings$1(slot));
		push(names);
	}
	push(strings$1(a.baifan));
	return out;
}
function normalizeHttpUrl(v) {
	if (typeof v !== "string") return null;
	const raw = v.trim();
	if (!raw) return null;
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
	return raw;
}
function decideAnim(args) {
	const { cfg, requested } = args;
	const name$1 = typeof args.name === "string" ? args.name.trim() : "";
	const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
	if (name$1 && rawUrl) return {
		ok: false,
		reason: "bad-request",
		message: "name と url はどちらか一方だけ指定してください"
	};
	if (!name$1 && !rawUrl) return {
		ok: false,
		reason: "bad-request",
		message: "name または url のどちらかを指定してください"
	};
	let facing;
	if (args.facing !== void 0 && args.facing !== null) {
		const f = petFacing(args.facing);
		if (f === null) return {
			ok: false,
			reason: "bad-request",
			message: "facing は left / right のいずれかにしてください"
		};
		facing = f;
	}
	const petId = String(requested ?? "").trim();
	if (!petId) return {
		ok: false,
		reason: "pet-required",
		message: "pet は必須です。操作するデスクトップペットを指定してください"
	};
	const found = findPetInstance(cfg, petId);
	if (!found) return {
		ok: false,
		reason: "unknown-pet",
		message: "指定されたデスクトップペットが見つかりません：" + petId
	};
	if (rawUrl) {
		const url = normalizeHttpUrl(rawUrl);
		if (url === null) return {
			ok: false,
			reason: "bad-request",
			message: "url は http/https の完全な URL を指定してください"
		};
		return {
			ok: true,
			petId,
			url,
			facing
		};
	}
	const allowed = animationNames(found.conf.animations);
	if (!allowed.includes(name$1)) return {
		ok: false,
		reason: "unknown-animation",
		message: "そのアニメーションはありません：" + name$1
	};
	return {
		ok: true,
		petId,
		name: name$1,
		facing
	};
}

//#endregion
//#region src/host/broadcast.ts
/** 气泡默认显示时长（ms）——与两端消费侧的常量同值（host 不得 import src/shared，只能各写一份）。
*  它只用于把缺省解析成显式值写进叶子，让 /state 里能看到实际生效的时长。 */
const DEFAULT_BUBBLE_DURATION_MS = 10 * 1e3;
function normalizeBroadcastText(text) {
	return typeof text === "string" ? text.trim() : "";
}
function normalizeBroadcastDuration(duration) {
	if (duration === void 0 || duration === null) return DEFAULT_BUBBLE_DURATION_MS;
	if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) return null;
	return duration;
}
function normalizeBroadcastAnim(anim) {
	return anim !== false;
}
function normalizeBroadcastVoice(speak) {
	return speak === true;
}
/**
* `?pet=` → 实际落点（与 ./anim、./motion-cue 同一口径）：必填且必须真实存在。
*
* 两种失败分开报（绝不默认退到列表第一只）：没给 → pet-required，给了但配置里没有 → unknown-pet。
*/
function resolvePetId(cfg, requested) {
	const petId = String(requested ?? "").trim();
	if (!petId) return {
		ok: false,
		reason: "pet-required",
		message: "pet は必須です。操作するデスクトップペットを指定してください"
	};
	const found = findPetInstance(cfg, petId);
	if (!found) return {
		ok: false,
		reason: "unknown-pet",
		message: "指定されたデスクトップペットが見つかりません：" + petId
	};
	return {
		ok: true,
		petId,
		entry: found.entry,
		conf: found.conf
	};
}
function decideBroadcast(args) {
	const { cfg, requested, memeDirs } = args;
	const text = normalizeBroadcastText(args.text);
	if (!text) return {
		ok: false,
		reason: "bad-request",
		message: "text が空です"
	};
	const who = resolvePetId(cfg, requested);
	if (!who.ok) return {
		ok: false,
		reason: who.reason,
		message: who.message
	};
	const petId = who.petId;
	const rawImage = typeof args.image === "string" ? args.image.trim() : "";
	const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
	if (rawImage && rawUrl) return {
		ok: false,
		reason: "bad-request",
		message: "image と url はどちらか一方だけ指定してください"
	};
	if (!rawImage && !rawUrl) return {
		ok: true,
		petId,
		text,
		duration: args.duration,
		anim: args.anim
	};
	if (rawUrl) {
		const url = normalizeHttpUrl(rawUrl);
		if (url === null) return {
			ok: false,
			reason: "bad-request",
			message: "url は http/https の完全な URL を指定してください"
		};
		return {
			ok: true,
			petId,
			text,
			url,
			duration: args.duration,
			anim: args.anim
		};
	}
	const hit = matchMeme(readMemePool(who.conf.memes, memeDirs(who.entry)), rawImage);
	if (!hit) return {
		ok: false,
		reason: "unknown-image",
		message: "画像がスタンプ一覧に見つかりません：" + rawImage
	};
	return {
		ok: true,
		petId,
		text,
		image: hit.name,
		duration: args.duration,
		anim: args.anim
	};
}
function decideBubbleClear(args) {
	const who = resolvePetId(args.cfg, args.requested);
	if (!who.ok) return {
		ok: false,
		reason: who.reason,
		message: who.message
	};
	return {
		ok: true,
		petId: who.petId
	};
}

//#endregion
//#region src/host/routes/interaction.ts
async function handleInteractionRoutes(deps, input) {
	const { configPaths, lock, lockBlocked, memeDirsFor, publishWhisper, requirePet, sleep, state, surfaceBlocked } = deps;
	const { body, method, rest, url } = input;
	if (rest === "lock" || rest === "lock/release") {
		const isRelease = rest === "lock/release";
		if (method !== "POST") return methodNotAllowed();
		let parsed;
		try {
			parsed = JSON.parse(body ?? "null");
		} catch {
			return invalidJson();
		}
		const o = parsed && typeof parsed === "object" ? parsed : {};
		try {
			const who = requirePet(url.searchParams, () => readAllConfig(configPaths), { surface: !isRelease });
			if (!who.ok) return who.res;
			const petId = who.petId;
			if (isRelease) {
				const d$1 = lock.release({
					petId,
					lockId: o.lockId,
					force: o.force
				});
				if (!d$1.ok) return failResult(d$1.reason, d$1.message, d$1.reason === "lock-lost" ? { cause: d$1.cause } : void 0);
				return okResult({ ok: true });
			}
			const d = lock.acquire({
				petId,
				lockId: o.lockId,
				ttl: o.ttl
			});
			if (!d.ok) {
				const extra = {};
				if (d.reason === "locked") extra.expiresAt = d.expiresAt;
				if (d.reason === "lock-lost") extra.cause = d.cause;
				return failResult(d.reason, d.message, extra);
			}
			sleep.wake(petId);
			return okResult({
				ok: true,
				lockId: d.lockId,
				petId: d.petId,
				expiresAt: d.expiresAt
			});
		} catch (e) {
			return failResult("generate-error", e instanceof Error ? e.message : String(e));
		}
	}
	if (rest === "whisper") {
		if (method !== "POST") return methodNotAllowed();
		try {
			const who = requirePet(url.searchParams, () => readAllConfig(configPaths), { surface: true });
			if (!who.ok) return who.res;
			const want = normalizeSurface(url.searchParams.get("surface"));
			const r = await publishWhisper(who.petId, url.searchParams.get("image") ?? void 0, want === null ? void 0 : voiceTargetOfSurface(want));
			if (r.ok) return okResult({
				ok: true,
				text: r.text,
				...r.image ? { image: r.image } : {}
			});
			return failResult(r.reason, r.message ?? "生成に失敗しました");
		} catch (e) {
			return failResult("generate-error", e instanceof Error ? e.message : String(e));
		}
	}
	if (rest === "broadcast") {
		if (method !== "POST") return methodNotAllowed();
		let parsed;
		try {
			parsed = JSON.parse(body ?? "null");
		} catch {
			return invalidJson();
		}
		const o = parsed && typeof parsed === "object" ? parsed : {};
		if (!normalizeBroadcastText(o.text)) return failResult("bad-request", "text が空です");
		const duration = normalizeBroadcastDuration(o.duration);
		if (duration === null) return failResult("bad-request", "duration は 0 以上の有限な数値（ミリ秒）で指定してください");
		const anim = normalizeBroadcastAnim(o.anim);
		const speak = normalizeBroadcastVoice(o.speak);
		try {
			const cfg = readAllConfig(configPaths);
			const d = decideBroadcast({
				cfg,
				requested: String(url.searchParams.get("pet") ?? ""),
				text: o.text,
				image: o.image,
				url: o.url,
				duration,
				anim,
				memeDirs: memeDirsFor
			});
			if (!d.ok) return failResult(d.reason, d.message);
			const noSurface = surfaceBlocked(cfg, d.petId, url.searchParams);
			if (noSurface) return noSurface;
			const blocked = lockBlocked(d.petId, url.searchParams);
			if (blocked) return blocked;
			const pic = d.url !== void 0 ? { url: d.url } : d.image !== void 0 ? { image: d.image } : {};
			const want = normalizeSurface(url.searchParams.get("surface"));
			const voiceTo = want === null ? void 0 : voiceTargetOfSurface(want);
			state.writePet(d.petId, "say", {
				text: d.text,
				...pic,
				duration: d.duration,
				anim: d.anim,
				...speak && voiceTo ? { voiceTo } : {}
			});
			return okResult({ ok: true });
		} catch (e) {
			return failResult("generate-error", e instanceof Error ? e.message : String(e));
		}
	}
	if (rest === "bubble/clear") {
		if (method !== "POST") return methodNotAllowed();
		try {
			const cfg = readAllConfig(configPaths);
			const d = decideBubbleClear({
				cfg,
				requested: String(url.searchParams.get("pet") ?? "")
			});
			if (!d.ok) return failResult(d.reason, d.message);
			const noSurface = surfaceBlocked(cfg, d.petId, url.searchParams);
			if (noSurface) return noSurface;
			const blocked = lockBlocked(d.petId, url.searchParams);
			if (blocked) return blocked;
			state.writePet(d.petId, "say", { clear: true });
			return okResult({ ok: true });
		} catch (e) {
			return failResult("generate-error", e instanceof Error ? e.message : String(e));
		}
	}
	return void 0;
}

//#endregion
//#region src/host/routes/menu.ts
async function handleMenuRoutes(deps, input) {
	const { menuRegistry, state } = deps;
	const { body, method, rest, url } = input;
	if (rest === "menu/item") {
		if (method === "DELETE") {
			const result$1 = menuRegistry.clear(url.searchParams.get("owner") ?? "");
			if (!result$1.ok) return failResult(result$1.reason, result$1.message);
			state.writeSection("menu", { items: menuRegistry.snapshot() });
			return okResult({
				ok: true,
				removed: result$1.removed
			});
		}
		if (method !== "POST") return methodNotAllowed();
		let parsed;
		try {
			parsed = JSON.parse(body ?? "");
		} catch {
			return invalidJson();
		}
		const result = menuRegistry.register(parsed);
		if (!result.ok) return failResult(result.reason, result.message);
		state.writeSection("menu", { items: menuRegistry.snapshot() });
		return okResult({ ok: true });
	}
	if (rest === "menu/events") {
		if (method !== "GET") return methodNotAllowed();
		const owner = url.searchParams.get("owner") ?? "";
		const rawWait = Number(url.searchParams.get("wait") ?? "0");
		const waitMs = Number.isFinite(rawWait) && rawWait > 0 ? Math.min(rawWait, MENU_WAIT_MAX_MS) : 0;
		const events = await menuRegistry.poll(owner, waitMs);
		if (events === null) return failResult("unknown-owner", "この owner は登録されていません。再度登録してください");
		return okResult({
			ok: true,
			events
		});
	}
	if (rest === "menu/click") {
		if (method !== "POST") return methodNotAllowed();
		let parsed;
		try {
			parsed = JSON.parse(body ?? "");
		} catch {
			return invalidJson();
		}
		return okResult(menuRegistry.click(parsed));
	}
	return void 0;
}

//#endregion
//#region src/host/routes/memory.ts
async function handleMemoryRoutes(deps, input) {
	const { method, rest } = input;
	if (rest === "memory/providers") {
		if (method !== "GET") return methodNotAllowed();
		return okResult({
			ok: true,
			...deps.memory.list()
		});
	}
	return void 0;
}

//#endregion
//#region src/host/motion-cue.ts
const POSITION_MODES = [
	"instant",
	"spring",
	"line"
];
/** 夹到 0~1：归一化坐标的合法范围，越界夹取而不是拒绝（响应里回的就是夹取后的值）。 */
const clamp01 = (v) => Math.min(1, Math.max(0, v));
/** 有限数字收窄：字符串、布尔、NaN、Infinity 一律不算（配置里也这么判）。 */
const finite = (v) => typeof v === "number" && Number.isFinite(v) ? v : null;
/** 模式收窄：只认三个字面量（大小写、空白、非字符串一律不算），不认识返回 `null`。 */
const positionMode = (v) => typeof v === "string" && POSITION_MODES.includes(v) ? v : null;
/**
* 目标宠物解析（与 ./anim、./broadcast 同一口径）：`?pet=` 必填且必须真实存在。
* 两种失败分开报：没给 → `pet-required`；给了但配置里没有 → `unknown-pet`。
*/
function resolvePet(cfg, requested) {
	const petId = String(requested ?? "").trim();
	if (!petId) return {
		ok: false,
		reason: "pet-required",
		message: "pet は必須です。操作するデスクトップペットを指定してください"
	};
	const found = findPetInstance(cfg, petId);
	if (!found) return {
		ok: false,
		reason: "unknown-pet",
		message: "指定されたデスクトップペットが見つかりません：" + petId
	};
	return {
		ok: true,
		petId,
		conf: found.conf
	};
}
/** 从条目的移动动作池解析具体名称；`random` 抽中一个后不再把随机字面量写进叶子。 */
function resolveMoveAnimation(conf, requested, random) {
	if (typeof requested !== "string" || requested === "") return {
		ok: false,
		message: "anim には空でない移動アニメーション名、または random を指定してください"
	};
	const animations = conf.animations;
	const moves = animations && typeof animations === "object" ? animations.moves : void 0;
	const rawActions = moves && typeof moves === "object" ? moves.actions : void 0;
	const names = Array.isArray(rawActions) ? rawActions.map((action) => action && typeof action === "object" ? action.name : void 0).filter((name$1) => typeof name$1 === "string" && name$1 !== "") : [];
	if (requested !== "random") return names.includes(requested) ? {
		ok: true,
		name: requested
	} : {
		ok: false,
		message: "anim がこのペットの移動アニメーション一覧にありません：" + requested
	};
	if (names.length === 0) return {
		ok: false,
		message: "このペットには利用できる移動アニメーションがありません"
	};
	const roll = random();
	const index = Number.isFinite(roll) ? Math.min(names.length - 1, Math.max(0, Math.floor(roll * names.length))) : 0;
	return {
		ok: true,
		name: names[index] ?? names[0]
	};
}
function decidePosition(args) {
	const x = finite(args.x);
	if (x === null) return {
		ok: false,
		reason: "bad-request",
		message: "x は有限な数値で指定してください"
	};
	const y = finite(args.y);
	if (y === null) return {
		ok: false,
		reason: "bad-request",
		message: "y は有限な数値で指定してください"
	};
	const mode = positionMode(args.mode);
	if (mode === null) return {
		ok: false,
		reason: "bad-request",
		message: "mode は instant / spring / line のいずれかにしてください"
	};
	const hasAnim = args.anim !== void 0;
	if (hasAnim && mode !== "line") return {
		ok: false,
		reason: "bad-request",
		message: "anim は mode=line のときだけ指定できます"
	};
	let duration = null;
	if (mode === "line" && !hasAnim) {
		const d = finite(args.duration);
		if (d === null || d < 0) return {
			ok: false,
			reason: "bad-request",
			message: "line モードの duration は 0 以上の有限な数値（ミリ秒）で指定してください"
		};
		duration = d;
	}
	const pet = resolvePet(args.cfg, args.requested);
	if (!pet.ok) return pet;
	let anim;
	if (hasAnim) {
		const selected = resolveMoveAnimation(pet.conf, args.anim, args.random ?? Math.random);
		if (!selected.ok) return {
			ok: false,
			reason: "bad-request",
			message: selected.message
		};
		anim = selected.name;
	}
	return {
		ok: true,
		petId: pet.petId,
		x: clamp01(x),
		y: clamp01(y),
		mode,
		duration,
		...anim === void 0 ? {} : { anim }
	};
}
const positionLeafData = (d) => {
	const leaf = {
		x: d.x,
		y: d.y,
		mode: d.mode
	};
	if (d.anim !== void 0) leaf.anim = d.anim;
	else if (d.duration !== null) leaf.duration = d.duration;
	return leaf;
};
function decideThrow(args) {
	const angle = finite(args.angle);
	if (angle === null) return {
		ok: false,
		reason: "bad-request",
		message: "angle は有限な数値で指定してください"
	};
	const power = finite(args.power);
	if (power === null || power <= 0) return {
		ok: false,
		reason: "bad-request",
		message: "power は 0 より大きい有限な数値で指定してください"
	};
	const pet = resolvePet(args.cfg, args.requested);
	if (!pet.ok) return pet;
	return {
		ok: true,
		petId: pet.petId,
		angle,
		power
	};
}

//#endregion
//#region src/host/pose.ts
function normalizePoseInput(raw) {
	const o = raw && typeof raw === "object" ? raw : null;
	if (!o) return {
		ok: false,
		reason: "bad-request",
		message: "リクエスト本文はオブジェクトで指定してください：{ x, y, facing }"
	};
	if (typeof o.x !== "number" || !Number.isFinite(o.x)) return {
		ok: false,
		reason: "bad-request",
		message: "x は有限な数値（0～1 の正規化横座標）で指定してください"
	};
	if (typeof o.y !== "number" || !Number.isFinite(o.y)) return {
		ok: false,
		reason: "bad-request",
		message: "y は有限な数値（0～1 の正規化縦座標）で指定してください"
	};
	if (o.facing !== "left" && o.facing !== "right") return {
		ok: false,
		reason: "bad-request",
		message: "facing は left / right のいずれかにしてください"
	};
	return {
		ok: true,
		pose: {
			x: o.x,
			y: o.y,
			facing: o.facing
		}
	};
}
var PoseStore = class {
	constructor(opts) {
		this.byPet = new Map();
		this.now = opts?.now ?? Date.now;
	}
	/** 覆盖一只宠物的实况，返回落定的快照。 */
	set(petId, pose) {
		const snap = {
			x: pose.x,
			y: pose.y,
			facing: pose.facing,
			updatedAt: this.now()
		};
		this.byPet.set(petId, snap);
		return snap;
	}
	/** 读最近一次实况；从没上报过返回 undefined（路由回 pose-unavailable）。 */
	get(petId) {
		return this.byPet.get(petId);
	}
	/** 当前快照数（测试 / 观测用）。 */
	count() {
		return this.byPet.size;
	}
};

//#endregion
//#region src/host/routes/motion.ts
async function handleMotionRoutes(deps, input) {
	const { configPaths, lockBlocked, playback, pose, requirePet, state, surfaceBlocked } = deps;
	const { body, method, rest, url } = input;
	if (rest === "anim") {
		if (method !== "POST") return methodNotAllowed();
		let parsed;
		try {
			parsed = JSON.parse(body ?? "null");
		} catch {
			return invalidJson();
		}
		const o = parsed && typeof parsed === "object" ? parsed : {};
		try {
			const cfg = readAllConfig(configPaths);
			const d = decideAnim({
				cfg,
				requested: String(url.searchParams.get("pet") ?? ""),
				name: o.name,
				url: o.url,
				facing: o.facing
			});
			if (!d.ok) return failResult(d.reason, d.message);
			const noSurface = surfaceBlocked(cfg, d.petId, url.searchParams);
			if (noSurface) return noSurface;
			const blocked = lockBlocked(d.petId, url.searchParams);
			if (blocked) return blocked;
			const record = playback.create(d.petId, d.url ?? d.name ?? "");
			state.writePet(d.petId, "anim", {
				...d.url !== void 0 ? { url: d.url } : { name: d.name },
				playbackId: record.playbackId,
				...d.facing === void 0 ? {} : { facing: d.facing }
			});
			return okResult({
				ok: true,
				playbackId: record.playbackId
			});
		} catch (e) {
			return failResult("generate-error", e instanceof Error ? e.message : String(e));
		}
	}
	if (rest === "position" || rest === "throw") {
		const isPosition = rest === "position";
		if (method !== "POST") return methodNotAllowed();
		let parsed;
		try {
			parsed = JSON.parse(body ?? "null");
		} catch {
			return invalidJson();
		}
		const o = parsed && typeof parsed === "object" ? parsed : {};
		try {
			const cfg = readAllConfig(configPaths);
			const requested = String(url.searchParams.get("pet") ?? "");
			if (isPosition) {
				const d$1 = decidePosition({
					cfg,
					requested,
					x: o.x,
					y: o.y,
					mode: o.mode,
					duration: o.duration,
					anim: o.anim
				});
				if (!d$1.ok) return failResult(d$1.reason, d$1.message);
				const noSurface$1 = surfaceBlocked(cfg, d$1.petId, url.searchParams);
				if (noSurface$1) return noSurface$1;
				const blocked$1 = lockBlocked(d$1.petId, url.searchParams);
				if (blocked$1) return blocked$1;
				state.writePet(d$1.petId, "position", positionLeafData(d$1));
				return okResult({
					ok: true,
					x: d$1.x,
					y: d$1.y,
					...d$1.anim === void 0 ? {} : { anim: d$1.anim }
				});
			}
			const d = decideThrow({
				cfg,
				requested,
				angle: o.angle,
				power: o.power
			});
			if (!d.ok) return failResult(d.reason, d.message);
			const noSurface = surfaceBlocked(cfg, d.petId, url.searchParams);
			if (noSurface) return noSurface;
			const blocked = lockBlocked(d.petId, url.searchParams);
			if (blocked) return blocked;
			state.writePet(d.petId, "throw", {
				angle: d.angle,
				power: d.power
			});
			return okResult({ ok: true });
		} catch (e) {
			return failResult("generate-error", e instanceof Error ? e.message : String(e));
		}
	}
	if (rest === "pose" || rest === "pose/report") {
		const isReport = rest === "pose/report";
		if (isReport && method !== "POST") return methodNotAllowed();
		if (!isReport && method !== "GET") return methodNotAllowed();
		let parsedPose;
		if (isReport) try {
			parsedPose = JSON.parse(body ?? "null");
		} catch {
			return invalidJson();
		}
		try {
			const who = requirePet(url.searchParams, () => readAllConfig(configPaths));
			if (!who.ok) return who.res;
			if (isReport) {
				const p = normalizePoseInput(parsedPose);
				if (!p.ok) return failResult(p.reason, p.message);
				pose.set(who.petId, p.pose);
				return okResult({ ok: true });
			}
			const display = String(who.pet.display ?? "");
			if (!displayCovers("desktop", display)) return failResult("pet-not-displayed", who.petId + " の表示モードは " + display + " です。デスクトップ側の実況は display に desktop を含むペットでのみ利用できます", { display });
			const snap = pose.get(who.petId);
			if (snap === void 0) return failResult("pose-unavailable", "このペットのデスクトップ側の実況がまだ届いていません（デスクトップ側が起動していないか、再起動直後でまだ報告されていません）");
			return okResult({
				ok: true,
				petId: who.petId,
				...snap
			});
		} catch (e) {
			return failResult("generate-error", e instanceof Error ? e.message : String(e));
		}
	}
	return void 0;
}

//#endregion
//#region src/host/routes/playback.ts
async function handlePlaybackRoutes(deps, input) {
	const { playback } = deps;
	const { body, method, rest, signal, url } = input;
	const playbackPath = rest === "playback" || rest.startsWith("playback/") ? parsePlaybackPath(rest) : void 0;
	if (playbackPath) {
		const playbackId = playbackPath.playbackId;
		if (playbackPath.isReport) {
			if (method !== "POST") return methodNotAllowed();
			let reported;
			try {
				reported = JSON.parse(body ?? "null");
			} catch {
				return invalidJson();
			}
			const o = reported && typeof reported === "object" ? reported : {};
			const outcome = playback.report(playbackId, o.status, o.reason);
			if (outcome === "unknown") return failResult("unknown-playback", "不明な再生記録です");
			if (outcome === "invalid") return failResult("bad-request", "status が不正です");
			return okResult({ ok: true });
		}
		if (method !== "GET") return methodNotAllowed();
		const record = playback.get(playbackId);
		if (!record) return failResult("unknown-playback", "不明な再生記録です");
		const parsed = parseWaitQuery(url.searchParams.get("wait"), url.searchParams.get("timeout"));
		if (parsed.kind === "error") return failResult("bad-request", parsed.error);
		if (parsed.kind === "none") return okResult({
			...record,
			matched: false
		});
		const { wait: waitList, timeoutMs } = parsed;
		if (waitList.includes(record.status)) return okResult({
			...record,
			matched: true
		});
		return await new Promise((resolveWait) => {
			let settled = false;
			/** 收尾：只认第一次（唤醒 / 超时 / 取消 / 调用方断开 都可能先后到达） */
			const settle = (result) => {
				if (settled) return;
				settled = true;
				resolveWait(result);
			};
			const cancel = playback.wait({
				playbackId,
				wait: waitList,
				timeoutMs,
				onWake: (r, matched) => settle(okResult({
					...r,
					matched
				}))
			});
			if (cancel === void 0) {
				settle(failResult("unknown-playback", "不明な再生記録です"));
				return;
			}
			const onAbort = () => {
				cancel();
				settle({ kind: "none" });
			};
			if (signal?.aborted) {
				onAbort();
				return;
			}
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}
	return void 0;
}

//#endregion
//#region src/host/host-shape.ts
function isDesktopHost() {
	return Boolean(process.versions.electron);
}

//#endregion
//#region src/host/reveal.ts
function revealUrl(scheme) {
	return `${scheme}://open`;
}
function revealCommand(platform, scheme, systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows") {
	const url = revealUrl(scheme);
	if (platform === "win32") return {
		command: win32.join(systemRoot, "explorer.exe"),
		args: [url]
	};
	if (platform === "darwin") return {
		command: "open",
		args: [url]
	};
	return {
		command: "xdg-open",
		args: [url]
	};
}
function openerEnv(base) {
	const env = { ...base };
	delete env.ELECTRON_RUN_AS_NODE;
	return env;
}
function openerSpawnOptions(base) {
	return {
		stdio: "ignore",
		windowsHide: true,
		detached: true,
		env: openerEnv(base)
	};
}
function spawnOpener(spec, logger) {
	return new Promise((resolve$1) => {
		let child;
		try {
			child = spawn(spec.command, spec.args, openerSpawnOptions(process.env));
		} catch (e) {
			resolve$1({
				revealed: false,
				reason: "spawn-failed",
				message: e instanceof Error ? e.message : String(e)
			});
			return;
		}
		child.once("error", (err) => {
			logger?.warn?.(`[dsh-pet] デスクトップウィンドウの呼び出しに失敗しました（${spec.command}）：${err.message}`);
			resolve$1({
				revealed: false,
				reason: "spawn-failed",
				message: err.message
			});
		});
		child.once("spawn", () => {
			child.unref();
			resolve$1({
				revealed: true,
				command: spec.command
			});
		});
	});
}
async function revealDesktopWindow(scheme, logger) {
	if (!isDesktopHost()) return {
		revealed: false,
		reason: "not-desktop"
	};
	const outcome = await spawnOpener(revealCommand(process.platform, scheme || "dsh"), logger);
	if (outcome.revealed) logger?.info?.(`[dsh-pet] デスクトップウィンドウを呼び出しました：OK（${outcome.command}）`);
	return outcome;
}

//#endregion
//#region src/host/routes/reveal.ts
/**
* 唤起协议名：成品配置的 `main.revealScheme` 是唯一真源。
*
* @param deps - 路由依赖（用到配置路径）。
* @returns 协议名；配置读不出来时给 undefined，由唤起侧按缺省处理。
*/
function revealSchemeOf(deps) {
	try {
		const scheme = readAllConfig(deps.configPaths).main?.revealScheme;
		return typeof scheme === "string" ? scheme : void 0;
	} catch {
		return void 0;
	}
}
async function handleRevealRoutes(deps, input) {
	if (input.rest === "reveal") {
		if (input.method !== "POST") return methodNotAllowed();
		const outcome = await revealDesktopWindow(revealSchemeOf(deps), deps.log);
		if (outcome.revealed) return okResult({ revealed: true });
		return okResult({
			revealed: false,
			reason: outcome.reason
		});
	}
	return void 0;
}

//#endregion
//#region src/host/routes/session.ts
/** 会话 id 上限：DSH 的 id 形如 `session-<uuid>`（44 字符），128 已足够，更长的视为伪造输入。 */
const MAX_SESSION_ID_CHARS = 128;
/** 宿主在「还没有会话」时写进快照的哨兵值，不能当作跳转目标。 */
const UNKNOWN_SESSION_ID = "unknown";
async function handleSessionRoutes(deps, input) {
	const isFocusSession = input.rest === "focus-session";
	if (!isFocusSession) return void 0;
	if (input.method !== "POST") return methodNotAllowed();
	let payload;
	try {
		payload = JSON.parse(input.body ?? "");
	} catch {
		return invalidJson();
	}
	const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
	if (sessionId === "" || sessionId === UNKNOWN_SESSION_ID) return failResult("bad-request", "sessionId は必須です");
	if (sessionId.length > MAX_SESSION_ID_CHARS) return failResult("bad-request", `sessionId は ${MAX_SESSION_ID_CHARS} 文字以内で指定してください`);
	const ts = Date.now();
	deps.state.writeSection("focusSession", {
		sessionId,
		ts
	});
	return okResult({
		ok: true,
		sessionId,
		ts
	});
}

//#endregion
//#region src/host/routes/state.ts
async function handleStateRoutes(deps, input) {
	const { EXTERNAL_WORK_SESSION, ctx, nextExternalWorkSeq, publishWorkStatus, state, workStatus } = deps;
	const { body, method, rest, signal, url } = input;
	if (rest === "models") {
		if (method !== "GET") return methodNotAllowed();
		try {
			const llm = ctx.llm;
			const named = (id, name$1) => {
				const pid = String(id ?? "");
				return {
					id: pid,
					name: String(name$1 ?? "") || pid
				};
			};
			let providers$4 = (typeof llm?.listProviders === "function" ? llm.listProviders() : []).map((p) => named(p?.id, p?.name));
			if (providers$4.length === 0 && typeof llm?.listConfigurableProviders === "function") providers$4 = llm.listConfigurableProviders().map((p) => named(p?.provider, p?.displayName));
			providers$4 = providers$4.filter((p) => p.id);
			const catalog = await Promise.all(providers$4.map(async (p) => {
				let models = [];
				try {
					const list = await llm?.listModels?.(p.id);
					models = (Array.isArray(list) ? list : []).map((m) => named(m?.id, m?.name)).filter((m) => m.id);
				} catch {}
				return {
					...p,
					models
				};
			}));
			return okResult({ providers: catalog });
		} catch (e) {
			return failResult("generate-error", e instanceof Error ? e.message : String(e));
		}
	}
	if (rest === "state") {
		if (method !== "GET") return methodNotAllowed();
		const headers = { "cache-control": "no-cache, no-store" };
		const parsed = parseStateWaitQuery(url.searchParams.get("since"), url.searchParams.get("timeout"));
		if (parsed.kind === "error") return failResult("bad-request", parsed.error);
		const current = state.read();
		if (parsed.kind === "none" || current.counter !== parsed.since) return okResult(current, headers);
		const since = parsed.since;
		return await new Promise((resolveWait) => {
			let settled = false;
			/** 收尾：只认第一次（唤醒 / 超时 / 取消 / 调用方断开 都可能先后到达） */
			const settle = (result) => {
				if (settled) return;
				settled = true;
				resolveWait(result);
			};
			const cancel = state.wait({
				since,
				timeoutMs: parsed.timeoutMs,
				onWake: () => settle(okResult(state.read(), headers))
			});
			const onAbort = () => {
				cancel();
				settle({ kind: "none" });
			};
			if (signal?.aborted) {
				onAbort();
				return;
			}
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}
	if (rest === "work-status") {
		if (method === "DELETE") {
			if (workStatus.clear(EXTERNAL_WORK_SESSION)) publishWorkStatus();
			return {
				kind: "text",
				status: 204,
				body: ""
			};
		}
		if (method !== "POST") return methodNotAllowed();
		if (Buffer.byteLength(body ?? "", "utf8") > 8 * 1024) return payloadTooLarge("リクエスト本文が大きすぎます");
		let parsed;
		try {
			parsed = JSON.parse(body ?? "");
		} catch {
			return invalidJson();
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return invalidJson();
		const payload = parsed;
		const state$1 = payload.state;
		if (typeof state$1 !== "string" || !HOST_WORK_STATUS_STATES.includes(state$1)) return failResult("bad-request", `state は ${HOST_WORK_STATUS_STATES.join(" / ")} のいずれかにしてください`);
		let task;
		if (Object.prototype.hasOwnProperty.call(payload, "task")) if (payload.task === null) task = null;
		else if (typeof payload.task === "string") {
			const trimmed = payload.task.trim();
			if (trimmed === "") task = null;
			else if (Array.from(trimmed).length > TASK_TEXT_MAX) return failResult("bad-request", `task が長すぎます（最大 ${TASK_TEXT_MAX} コードポイント）`);
			else task = trimmed;
		} else return failResult("bad-request", "task が不正です");
		workStatus.setState(EXTERNAL_WORK_SESSION, state$1, nextExternalWorkSeq());
		if (task !== void 0) workStatus.setTask(EXTERNAL_WORK_SESSION, task);
		publishWorkStatus();
		return okResult({
			state: workStatus.stateOf(EXTERNAL_WORK_SESSION) ?? state$1,
			task: workStatus.taskOf(EXTERNAL_WORK_SESSION)
		});
	}
	return void 0;
}

//#endregion
//#region src/host/sleep.ts
/** 文案池收窄：非数组、非字符串项一律丢弃（配置已校验，这里只防手工改坏的文件）。 */
function textPool(value) {
	return Array.isArray(value) ? value.filter((item) => typeof item === "string" && item !== "") : [];
}
function pickSleepText(pool) {
	return pool.length > 0 ? pool[Math.floor(Math.random() * pool.length)] : void 0;
}
function sleepTextsOf(conf) {
	return {
		start: textPool(conf.sleepStartTexts),
		end: textPool(conf.sleepEndTexts),
		refuse: textPool(conf.sleepRefuseTexts)
	};
}
/** 池子收窄：非数组、非字符串项一律丢弃（配置已校验，这里只防手工改坏的文件）。 */
function strings(value) {
	return Array.isArray(value) ? value.filter((item) => typeof item === "string" && item !== "") : [];
}
function pickSleepNames(animations, roll = Math.random) {
	const conf = animations && typeof animations === "object" ? animations : {};
	const sets = Array.isArray(conf.sleep) ? conf.sleep : [];
	const usable = [];
	for (const set of sets) {
		if (!set || typeof set !== "object") continue;
		const entry = set;
		const start = strings(entry.start);
		const loop = strings(entry.loop);
		const end = strings(entry.end);
		if (!start.length || !loop.length || !end.length) continue;
		usable.push({
			start: start[Math.floor(roll() * start.length)],
			loop: loop[Math.floor(roll() * loop.length)],
			end: end[Math.floor(roll() * end.length)]
		});
	}
	if (!usable.length) return null;
	return usable[Math.floor(roll() * usable.length)];
}
var SleepStore = class {
	constructor(opts) {
		this.sets = new Map();
		this.onChange = opts?.onChange ?? (() => {});
	}
	/** 这只宠物此刻是否在睡。 */
	sleeping(petId) {
		return this.sets.has(petId);
	}
	/** 本次睡觉挑中的那套名字；没睡时 null。 */
	setOf(petId) {
		return this.sets.get(petId) ?? null;
	}
	/**
	* 进睡。已经在睡时保持原套、不重写叶子——重复调用（接口被连点、命令与菜单同时触发）
	* 不该把动画从头放一遍。
	* @returns 这次是否真的进入了睡觉状态。
	*/
	enter(petId, set) {
		if (this.sets.has(petId)) return false;
		this.sets.set(petId, set);
		this.onChange(petId, {
			sleeping: true,
			...set
		});
		return true;
	}
	/**
	* 醒来。
	* @returns 这次是否真的从睡眠状态退出（没在睡 = 幂等空操作）。
	*/
	wake(petId) {
		if (!this.sets.delete(petId)) return false;
		this.onChange(petId, { sleeping: false });
		return true;
	}
	/** 全部唤醒（插件卸载 / 桌面 Helper 重启路径）：否则渲染端要一直停在睡姿。 */
	wakeAll() {
		for (const petId of [...this.sets.keys()]) this.wake(petId);
	}
	/** 当前是否有任意宠物在睡（余额全局拉取据此决定要不要整拍跳过）。 */
	anySleeping() {
		return this.sets.size > 0;
	}
	/** 在睡的宠物 id（测试与日志用；顺序不保证）。 */
	ids() {
		return [...this.sets.keys()];
	}
};

//#endregion
//#region src/host/routes/sleep.ts
async function handleSleepRoutes(deps, input) {
	const { configPaths, lock, requirePet, sleep, state } = deps;
	const { method, rest, url } = input;
	const isSleep = rest === "sleep";
	const isWake = rest === "wake";
	if (!isSleep && !isWake) return void 0;
	if (method !== "POST") return methodNotAllowed();
	try {
		const who = requirePet(url.searchParams, () => readAllConfig(configPaths));
		if (!who.ok) return who.res;
		const texts = sleepTextsOf(who.conf);
		if (rest === "wake") {
			const changed$1 = sleep.wake(who.petId);
			const text = pickSleepText(texts.end);
			if (text !== void 0) state.writePet(who.petId, "say", {
				text,
				anim: false
			});
			return okResult({
				ok: true,
				sleeping: false,
				changed: changed$1
			});
		}
		if (lock.locked(who.petId)) return failResult("locked", "このデスクトップペットは使用中のため、眠らせられません");
		const names = pickSleepNames(who.conf.animations);
		if (names === null) return failResult("no-sleep-animations", "このペットにはおやすみアニメーションが設定されていません（animations.sleep）");
		const changed = sleep.enter(who.petId, names);
		if (changed) {
			const text = pickSleepText(texts.start);
			if (text !== void 0) state.writePet(who.petId, "say", {
				text,
				anim: false
			});
		}
		const active = sleep.setOf(who.petId) ?? names;
		return okResult({
			ok: true,
			sleeping: true,
			changed,
			start: active.start,
			loop: active.loop,
			end: active.end
		});
	} catch (e) {
		return failResult("generate-error", e instanceof Error ? e.message : String(e));
	}
}

//#endregion
//#region src/host/routes/notes.ts
/** 路径前缀：`notes` 或 `notes/<id>`。 */
const PREFIX$1 = "notes";
/** 笔记 id 的形状：与 ../note/types 的落盘约束同一条规则。 */
const NOTE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** Object.prototype.hasOwnProperty 的短别名：PATCH 要把「没传」与「传了 null」分开。 */
const has$1 = (source, key) => Object.prototype.hasOwnProperty.call(source, key);
/** 解析请求体：不是 JSON 对象 → null。 */
function parseObjectBody$1(body) {
	if (body === void 0) return null;
	let parsed;
	try {
		parsed = JSON.parse(body);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	return parsed;
}
/**
* 关联待办是否存在。
*
* 关联是用户可见的语义，指向不存在的待办属于请求错误而不是可以静默吞掉的脏数据——
* 静默置 null 会让用户以为关联成功、实际什么都没连上。
*
* @returns 存在返回 true；`null`（不关联）永远算通过。
*/
async function todoIdAccepted(deps, todoId) {
	if (todoId === null) return true;
	const list = await deps.todos.list();
	return list.some((todo) => todo.id === todoId);
}
/**
* PATCH 的字段校验：出现的键逐个校验，任一非法整包拒绝。
*
* @param raw - 已解析的请求体。
* @returns 待写入的字段集合；有非法字段时返回 null。
*/
function readPatch$1(raw) {
	const patch = {};
	if (has$1(raw, "title")) {
		const title = normalizeNoteTitle(raw.title);
		if (title === null) return null;
		patch.title = title;
	}
	if (has$1(raw, "body")) {
		const body = normalizeNoteBody(raw.body);
		if (body === null) return null;
		patch.body = body;
	}
	if (has$1(raw, "category")) {
		const category = normalizeNoteCategory(raw.category);
		if (!category.ok) return null;
		patch.category = category.value;
	}
	if (has$1(raw, "isPinned")) {
		if (typeof raw.isPinned !== "boolean") return null;
		patch.isPinned = raw.isPinned;
	}
	if (has$1(raw, "isArchived")) {
		if (typeof raw.isArchived !== "boolean") return null;
		patch.isArchived = raw.isArchived;
	}
	if (has$1(raw, "todoId")) {
		const todoId = normalizeNoteTodoId(raw.todoId);
		if (!todoId.ok) return null;
		patch.todoId = todoId.value;
	}
	return patch;
}
async function handleNoteRoutes(deps, input) {
	const { body, method, rest } = input;
	if (rest !== PREFIX$1 && !rest.startsWith(PREFIX$1 + "/")) return void 0;
	const { log, notes } = deps;
	try {
		if (rest === "notes") {
			if (method === "GET") return okResult({
				ok: true,
				notes: await notes.list()
			});
			if (method !== "POST") return methodNotAllowed();
			if (Buffer.byteLength(body ?? "", "utf8") > NOTE_BODY_MAX_BYTES) return payloadTooLarge();
			const raw = parseObjectBody$1(body);
			if (raw === null) return invalidJson();
			const title = has$1(raw, "title") ? normalizeNoteTitle(raw.title) : DEFAULT_NOTE_TITLE;
			if (title === null) return failResult("bad-request", `title は ${NOTE_TITLE_MAX} 文字以内の文字列で指定してください`);
			const noteBody = has$1(raw, "body") ? normalizeNoteBody(raw.body) : "";
			if (noteBody === null) return failResult("bad-request", `body は ${NOTE_BODY_MAX} 文字以内の文字列で指定してください`);
			const category = normalizeNoteCategory(raw.category);
			if (!category.ok) return failResult("bad-request", `category は ${NOTE_CATEGORY_MAX} 文字以内の文字列または null で指定してください`);
			const todoId = normalizeNoteTodoId(raw.todoId);
			if (!todoId.ok) return failResult("bad-request", "todoId は文字列または null で指定してください");
			if (!await todoIdAccepted(deps, todoId.value)) return failResult("bad-request", "todoId が指す ToDo が存在しません");
			if (has$1(raw, "isPinned") && typeof raw.isPinned !== "boolean") return failResult("bad-request", "isPinned は真偽値で指定してください");
			const note = await notes.create({
				title,
				body: noteBody,
				category: category.value,
				todoId: todoId.value,
				isPinned: raw.isPinned === true
			});
			return okResult({
				ok: true,
				note
			});
		}
		const id = rest.slice(PREFIX$1.length + 1);
		if (!NOTE_ID_PATTERN.test(id)) return failResult("bad-request", "ノート ID が不正です");
		if (method === "PATCH") {
			if (Buffer.byteLength(body ?? "", "utf8") > NOTE_BODY_MAX_BYTES) return payloadTooLarge();
			const raw = parseObjectBody$1(body);
			if (raw === null) return invalidJson();
			const patch = readPatch$1(raw);
			if (patch === null) return failResult("bad-request", "title / body / category / isPinned / isArchived / todoId のうち少なくとも 1 つの項目が不正です");
			if (Object.keys(patch).length === 0) return failResult("bad-request", "更新する項目がありません");
			if (patch.todoId !== void 0 && !await todoIdAccepted(deps, patch.todoId)) return failResult("bad-request", "todoId が指す ToDo が存在しません");
			const note = await notes.update(id, patch);
			if (note === null) return failResult("note-not-found", "このノートはありません");
			return okResult({
				ok: true,
				note
			});
		}
		if (method === "DELETE") return okResult({
			ok: true,
			removed: await notes.remove(id)
		});
		return methodNotAllowed();
	} catch (error) {
		log.warn(`[dsh-pet] ノートの読み書きに失敗しました：${error instanceof Error ? error.message : String(error)}`);
		return failResult("internal-error", "dsh-pet: ノートの読み書きに失敗しました");
	}
}

//#endregion
//#region src/host/routes/todos.ts
/** 路径前缀：`todos` 或 `todos/<id>`。 */
const PREFIX = "todos";
/** Object.prototype.hasOwnProperty 的短别名：PATCH 要把「没传」与「传了 null」分开。 */
const has = (source, key) => Object.prototype.hasOwnProperty.call(source, key);
/** 解析请求体：不是 JSON 对象 → null。 */
function parseObjectBody(body) {
	if (body === void 0) return null;
	let parsed;
	try {
		parsed = JSON.parse(body);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	return parsed;
}
/**
* PATCH 的字段校验：出现的键逐个校验，任一非法整包拒绝。
*
* @param raw - 已解析的请求体。
* @returns 待写入的字段集合；没有可写字段时返回空对象。
*/
function readPatch(raw) {
	const patch = {};
	if (has(raw, "text")) {
		const text = normalizeTodoText(raw.text);
		if (text === null) return null;
		patch.text = text;
	}
	if (has(raw, "dueAt")) {
		const due = normalizeTodoDueAt(raw.dueAt);
		if (!due.ok) return null;
		patch.dueAt = due.value;
	}
	if (has(raw, "done")) {
		if (typeof raw.done !== "boolean") return null;
		patch.done = raw.done;
	}
	return patch;
}
async function handleTodoRoutes(deps, input) {
	const { body, method, rest } = input;
	if (rest !== PREFIX && !rest.startsWith(PREFIX + "/")) return void 0;
	const { log, notes, todos } = deps;
	try {
		if (rest === "todos") {
			if (method === "GET") {
				const [list, counts] = await Promise.all([todos.list(), notes.countsByTodo()]);
				return okResult({
					ok: true,
					todos: list.map((todo) => ({
						...todo,
						noteCount: counts[todo.id] ?? 0
					}))
				});
			}
			if (method !== "POST") return methodNotAllowed();
			if (Buffer.byteLength(body ?? "", "utf8") > TODO_BODY_MAX_BYTES) return payloadTooLarge();
			const raw = parseObjectBody(body);
			if (raw === null) return invalidJson();
			const text = normalizeTodoText(raw.text);
			if (text === null) return failResult("bad-request", `text は空でない文字列で、最大 ${TODO_TEXT_MAX} 文字まで指定できます`);
			const due = normalizeTodoDueAt(raw.dueAt);
			if (!due.ok) return failResult("bad-request", "dueAt はミリ秒単位のタイムスタンプまたは null で指定してください");
			return okResult({
				ok: true,
				todo: await todos.create({
					text,
					dueAt: due.value
				})
			});
		}
		const id = rest.slice(PREFIX.length + 1);
		if (id === "" || id.includes("/")) return failResult("bad-request", "ToDo ID が不正です");
		if (method === "PATCH") {
			if (Buffer.byteLength(body ?? "", "utf8") > TODO_BODY_MAX_BYTES) return payloadTooLarge();
			const raw = parseObjectBody(body);
			if (raw === null) return invalidJson();
			const patch = readPatch(raw);
			if (patch === null) return failResult("bad-request", "text / dueAt / done のうち少なくとも 1 つの項目が不正です");
			if (Object.keys(patch).length === 0) return failResult("bad-request", "更新する項目がありません");
			const todo = await todos.update(id, patch);
			if (todo === null) return failResult("todo-not-found", "この ToDo はありません");
			return okResult({
				ok: true,
				todo
			});
		}
		if (method === "DELETE") {
			const removed = await todos.remove(id);
			await notes.detachTodo(id);
			return okResult({
				ok: true,
				removed
			});
		}
		return methodNotAllowed();
	} catch (error) {
		log.warn(`[dsh-pet] ToDo の読み書きに失敗しました：${error instanceof Error ? error.message : String(error)}`);
		return failResult("internal-error", "dsh-pet: ToDo の読み書きに失敗しました");
	}
}

//#endregion
//#region src/host/routes/visibility.ts
async function handleVisibilityRoutes(deps, input) {
	const { body, method, rest } = input;
	if (rest === "page-visible") {
		if (method !== "POST") return methodNotAllowed();
		let parsed;
		try {
			parsed = JSON.parse(body ?? "");
		} catch {
			return invalidJson();
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return invalidJson();
		const visible = parsed.visible;
		if (typeof visible !== "boolean") return failResult("bad-request", "visible は真偽値で指定してください");
		const before = deps.pageVisibility.read().visible;
		deps.pageVisibility.set(visible);
		if (before === visible) deps.log.debug("[dsh-pet] ページ表示状態の通知：" + (visible ? "表示中" : "非表示"));
		else deps.log.info("[dsh-pet] ページ表示状態 → " + (visible ? "表示中" : "非表示") + "（Web 側からの通知）");
		return okResult({
			ok: true,
			visible
		});
	}
	return void 0;
}

//#endregion
//#region src/host/routes/voice.ts
async function handleVoiceRoutes(deps, input) {
	const { body, method, rest, signal } = input;
	if (rest === "voice/voices") {
		if (method !== "GET") return methodNotAllowed();
		return okResult({
			ok: true,
			...deps.voice.list()
		});
	}
	if (rest === "voice/speak") {
		if (method !== "POST") return methodNotAllowed();
		let parsed;
		try {
			parsed = JSON.parse(body ?? "null");
		} catch {
			return invalidJson();
		}
		const result = await deps.voice.speak(parsed);
		if (!result.ok) return failResult(result.reason, result.message);
		return {
			kind: "file",
			file: result.file,
			contentType: result.contentType
		};
	}
	if (rest === "voice/hear-providers") {
		if (method !== "GET") return methodNotAllowed();
		return okResult({
			ok: true,
			...deps.speech.list()
		});
	}
	if (rest === "voice/hear") {
		if (method !== "POST") return methodNotAllowed();
		let parsed;
		try {
			parsed = JSON.parse(body ?? "null");
		} catch {
			return invalidJson();
		}
		const result = await deps.speech.hear(parsed, signal);
		if (!result.ok) return failResult(result.reason, result.message);
		return okResult({
			ok: true,
			text: result.text
		});
	}
	return void 0;
}

//#endregion
//#region src/host/routes/index.ts
/** 处理器顺序：越靠前越先匹配；素材兜底必须在末尾。 */
const HANDLERS = [
	handleConfigRoutes,
	handleDesktopRoutes,
	handleRevealRoutes,
	handleFocusBrowserRoutes,
	handleMenuRoutes,
	handleStateRoutes,
	handleSessionRoutes,
	handleVisibilityRoutes,
	handleBalanceRoutes,
	handleEnvironmentRoutes,
	handleInteractionRoutes,
	handleMotionRoutes,
	handlePlaybackRoutes,
	handleSleepRoutes,
	handleChatRoutes,
	handleMemoryRoutes,
	handleAttachmentRoutes,
	handleTodoRoutes,
	handleNoteRoutes,
	handleVoiceRoutes,
	handleAvatarRoutes,
	handleCharacterRoutes,
	handleAssetsRoutes
];
/**
* 睡觉期间要拒绝的端点：只列「打扰类」。
*
* 刻意用白名单而不是黑名单——新增端点默认放行，不会因为忘了排除而把维护动作（改显示位置、
* 重载配置）或拖拽链路（/position、/throw）一起锁死；反过来，漏列一个打扰端点只是它还能用，
* 不会造成「宠物叫不醒」。
*/
function sleepGated(rest, method) {
	if (rest === "chat") return method === "POST";
	if (rest === "todos") return method === "POST" || method === "DELETE";
	if (rest === "notes") return method === "POST" || method === "DELETE";
	return rest === "anim" || rest === "whisper" || rest === "balance" || rest === "environment" || rest === "broadcast" || rest === "bubble/clear" || rest === "menu/click" || rest === "voice";
}
function createPetRouter(deps) {
	return async (url, rest, method, body, signal) => {
		if (sleepGated(rest, method)) {
			const petId = String(url.searchParams.get("pet") ?? "").trim();
			if (petId) {
				const blocked = deps.sleepBlocked(petId, url.searchParams);
				if (blocked) return blocked;
			}
		}
		for (const handle of HANDLERS) {
			const result = await handle(deps, {
				url,
				rest,
				method,
				body,
				signal
			});
			if (result !== void 0) return result;
		}
		return {
			kind: "text",
			status: 404,
			body: "dsh-pet: 見つかりません"
		};
	};
}

//#endregion
//#region src/host/plugin/http-route.ts
function createHttpRoute(deps) {
	let configQueue = Promise.resolve();
	/** 单次业务路由（HTTP 落盘与桌面 Helper 管道共用同一份实现）：输入 rawUrl + method + body 文本，
	*  返回 RouteResult，消费方各自落盘——业务逻辑只有一份，两端天然一致。
	*  signal 可选：调用方断开时中止挂起等待（只有 /playback 的 wait 分支会用到；管道侧不传）。 */
	const handlePetRoute = async (rawUrl, method, body, signal) => {
		const url = new URL(rawUrl, "http://localhost");
		const rest = decodeURIComponent(url.pathname.slice(ROUTE_SEGMENT.length + 1));
		const run = () => dispatchPetRoute(url, rest, method, body, signal);
		const isConfigQueue = rest === "config" || (rest === "pet-display" || rest === "pet-config") && method === "POST";
		if (isConfigQueue) {
			const pending = configQueue.then(run, run);
			configQueue = pending.then(() => void 0, () => void 0);
			return pending;
		}
		return run();
	};
	const dispatchPetRoute = createPetRouter(deps);
	return { handlePetRoute };
}
function registerHttpRoute(ctx, handlePetRoute) {
	ctx.effect(() => ctx.webServer.register({
		kind: "prefix",
		path: ROUTE_SEGMENT,
		handler: async (req, res) => {
			const abort = new AbortController();
			const onClose = () => abort.abort();
			res.on("close", onClose);
			try {
				const readsBody = req.method === "PUT" || req.method === "POST" || req.method === "PATCH";
				const body = readsBody ? await readBody(req) : void 0;
				const result = await handlePetRoute(req.url ?? "/", req.method ?? "GET", body, abort.signal);
				res.off("close", onClose);
				if (result.kind === "json") sendJson(res, result.status, result.obj, result.headers);
				else if (result.kind === "text") sendText(res, result.status, result.body);
				else if (result.kind === "none") {} else sendFile(req, res, result.file, result.contentType);
			} catch (e) {
				res.off("close", onClose);
				if (!res.destroyed && !res.writableEnded) {
					const code = e.code;
					if (code === "body-too-large") sendJson(res, 413, failureBody("payload-too-large", "リクエスト本文が大きすぎます"));
					else if (code !== "client-aborted") {
						ctx.logger?.warn?.(`[dsh-pet] ルート処理に失敗しました: ${e instanceof Error ? e.message : String(e)}`);
						sendJson(res, 500, failureBody("internal-error", "dsh-pet: 内部エラー"));
					}
				}
			}
		}
	}), `dsh-pet: ${ROUTE_SEGMENT} asset route`);
}

//#endregion
//#region src/host/plugin/lifecycle.ts
function registerLifecycle(deps) {
	const { ctx, lock, markDisposed, playback, state, stopDownloadSlotTimer, stopHelperAndWait, stopWorkStatusFlush } = deps;
	ctx.effect(() => () => {
		markDisposed();
		stopWorkStatusFlush();
		stopDownloadSlotTimer();
		lock.releaseAll();
		playback.cancelAll();
		state.cancelAll();
		return stopHelperAndWait("dsh-host-stop");
	});
}

//#endregion
//#region src/host/plugin/command-chat.ts
function registerChatCommand(deps) {
	const { ctx, chatWithPet, log, publishWhisper, resolveActivePetId, sleep, sleepRefusalText } = deps;
	ctx.effect(() => ctx.commands.register({
		name: "chat",
		description: "与桌宠对话：留空 = 碎碎念一句；输入消息 = 正常对话",
		input: { hint: "[消息]（留空 = 碎碎念）" },
		handler: ({ rawInput }) => {
			const petId = resolveActivePetId();
			if (!petId) return {
				kind: "error",
				text: "没有可交互的桌宠"
			};
			if (sleep.sleeping(petId)) return {
				kind: "error",
				text: sleepRefusalText(petId)
			};
			const text = rawInput.trim();
			if (!text) {
				publishWhisper(petId).catch((e) => log.warn("[dsh-pet] 碎碎念异常：" + (e instanceof Error ? e.message : String(e))));
				return {
					kind: "success",
					text: "已让桌宠碎碎念一句"
				};
			}
			if (text.length > CHAT_MESSAGE_LIMIT) return {
				kind: "error",
				text: `消息过长（限 ${CHAT_MESSAGE_LIMIT} 字）`
			};
			chatWithPet(petId, text).then((r) => {
				if (!r.ok) log.warn("[dsh-pet] 对话失败 reason=" + r.reason + (r.message ? " " + r.message : ""));
			}).catch((e) => log.warn("[dsh-pet] 对话异常：" + (e instanceof Error ? e.message : String(e))));
			return {
				kind: "success",
				text: "已发送，桌宠马上回应"
			};
		}
	}), "dsh-pet: /chat command");
}

//#endregion
//#region src/host/plugin/command-pet.ts
function registerPetCommand(deps) {
	const { ctx, effectivePetList, petDisplayName, resolveActivePetId, setActivePetId } = deps;
	ctx.effect(() => ctx.commands.register({
		name: "pet",
		description: "选择桌宠（/chat 对话的目标；支持选择框或手输 id/名字）",
		input: { hint: "[宠物 id 或名字]（留空查看当前）" },
		handler: ({ rawInput }) => {
			const arg = rawInput.trim();
			let eff;
			try {
				eff = effectivePetList();
			} catch {
				eff = [];
			}
			if (!arg) {
				const cur = resolveActivePetId();
				const found = eff.find((p) => String(p.id) === cur);
				return {
					kind: "success",
					text: "当前桌宠：" + (found ? petDisplayName(found) : cur || "（无可交互桌宠）")
				};
			}
			const byId = eff.find((p) => String(p.id) === arg);
			if (byId) {
				setActivePetId(String(byId.id));
				return {
					kind: "success",
					text: "已选择桌宠：" + petDisplayName(byId)
				};
			}
			const byName = eff.filter((p) => petDisplayName(p) === arg);
			if (byName.length === 1) {
				setActivePetId(String(byName[0].id));
				return {
					kind: "success",
					text: "已选择桌宠：" + petDisplayName(byName[0])
				};
			}
			if (byName.length > 1) return {
				kind: "error",
				text: "「" + arg + "」有 " + byName.length + " 只桌宠（id：" + byName.map((p) => String(p.id)).join("、") + "），请用 id 指定"
			};
			return {
				kind: "error",
				text: "找不到桌宠「" + arg + "」（id 或名字都行；/pet 回车可打开选择框）"
			};
		}
	}), "dsh-pet: /pet command");
}

//#endregion
//#region src/host/whisper-policy.ts
function automaticWhisperSchedule(policy, petEnabled, configuredPeriodSec) {
	if (!policy) return {
		enabled: petEnabled,
		periodSec: configuredPeriodSec
	};
	return {
		enabled: petEnabled && policy.isReady(),
		periodSec: configuredPeriodSec
	};
}
function shouldSkipForHiddenPage(petDisplay, pageVisible) {
	return petDisplay === "web" && !pageVisible;
}

//#endregion
//#region src/host/plugin/period.ts
/**
* 事件周期（秒）的解析：把配置里的原始值收窄成能安全交给 setTimeout 的秒数。
*
* 不读配置、不排定时器：兜底值由调用方各自决定（余额 1800、碎碎念 300、梦话 60）。
* 上限来自 setTimeout 的延时上限 2^31-1 ms——超过它的延时会被 Node 当成 1 ms，
* 于是「周期设得太大」反而变成每秒一次，比不设还糟。
* @module dsh-pet/src/host/plugin/period
*/
/** setTimeout 能接受的最大延时（ms）。 */
const MAX_TIMEOUT_MS = 2147483647;
const MAX_PERIOD_SEC = Math.floor(MAX_TIMEOUT_MS / 1e3);
function clampPeriodSec(raw, fallbackSec) {
	const sec = Number(raw);
	if (!Number.isFinite(sec) || sec <= 0) return fallbackSec;
	return Math.min(sec, MAX_PERIOD_SEC);
}

//#endregion
//#region src/host/plugin/loops.ts
/** 寝言周期のフォールバック値（秒）：設定の eventsRefreshSec.sleepTalk が欠落・不正のときに使います。 */
const SLEEP_TALK_DEFAULT_SEC = 60;
/** 時刻をずらすキューで隣り合う 2 匹の間隔（ms）：同じ拍に到着したペットは順に話し、吹き出しと音声をずらします。 */
const WHISPER_STAGGER_MS = 1e4;
/** 時刻をずらすキューの上限：6 匹 × 10 秒 = 60 秒で最短周期にちょうど収まり、キューが拍を追い越しません。 */
const WHISPER_QUEUE_MAX = 6;
function registerLoops(deps) {
	const { ctx, balancePeriodSec, configPaths, lastWhisperAt, lock, log, pageVisibility, publishWhisper, publishSleepTalk, refreshBalance, sleep, standaloneAiPolicy, whisperPeriodSec } = deps;
	let observedPageVisible = pageVisibility.read().visible;
	/** この拍のページ可視性を読みます。期限切れで反転した拍だけログを 1 行残します。 */
	function pageVisibleNow() {
		const { visible, expired } = pageVisibility.read();
		if (observedPageVisible && !visible && expired) log.info(`[dsh-pet] ページ可視性の期限切れ（${PAGE_VISIBLE_TTL_MS / 1e3} 秒報告なし）、自動ひとりごとと寝言を一時停止`);
		observedPageVisible = visible;
		return visible;
	}
	ctx.effect(() => {
		let disposed = false;
		let timer = null;
		function arm(sec) {
			if (disposed) return;
			timer = setTimeout(() => void tick(), Math.max(1e3, sec * 1e3));
		}
		async function tick() {
			let sec;
			try {
				const cfg = readAllConfig(configPaths);
				sec = balancePeriodSec(cfg);
				const pets = flattenPetList(cfg);
				if (pets.some((p) => p.balanceEnabled === true && !sleep.sleeping(String(p.id ?? "")))) await refreshBalance();
				else log.info("[dsh-pet] 残高周期をスキップ：起きていて残高が有効なペットがいません");
			} catch (e) {
				log.warn("[dsh-pet] 残高周期の設定読み込みに失敗し、周期更新を停止しました（DSH を再起動すると復旧）：" + (e instanceof Error ? e.message : String(e)));
				return;
			}
			arm(sec);
		}
		tick();
		return () => {
			disposed = true;
			if (timer !== null) clearTimeout(timer);
		};
	}, "dsh-pet: balance poll");
	ctx.effect(() => {
		let disposed = false;
		let timer = null;
		/** 公開待ちのペット（FIFO）。1 回で 1 匹だけ公開し、2 匹の間は {@link WHISPER_STAGGER_MS} 隔てます。 */
		const pending = [];
		/** キュー内で隣り合う 2 匹の待機ハンドル。拍タイマーとは別に数え、どちらもアンロード時に片付けます。 */
		let drainTimer = null;
		/** すでに 1 匹が生成中か。同時刻に 1 匹だけ許可し、2 匹が同時に吹き出しを書くのを防ぎます。 */
		let pumping = false;
		/**
		* キューから次の 1 匹を取り出して公開し、書き終わってから間隔を置いて次の 1 匹を公開します。
		*
		* 間隔は「テキストが実際に状態へ書かれた」時点から数え、開始時点からは数えません：1 回の生成は 3〜15 秒で変動し、
		* 開始時点から数えた固定間隔は遅いほうに食われるため、2 匹がまた重なります。
		*/
		async function pump() {
			if (disposed || pumping || drainTimer !== null) return;
			const petId = pending.shift();
			if (petId === void 0) return;
			pumping = true;
			try {
				await publishWhisper(petId, void 0, void 0, "whisper");
			} catch {} finally {
				pumping = false;
			}
			if (disposed || pending.length === 0) return;
			drainTimer = setTimeout(() => {
				drainTimer = null;
				pump();
			}, WHISPER_STAGGER_MS);
		}
		function arm(sec) {
			if (disposed) return;
			timer = setTimeout(() => void tick(), Math.max(1e3, sec * 1e3));
		}
		function tick() {
			let next = 300;
			try {
				const cfg = readAllConfig(configPaths);
				const now = Date.now();
				const pageVisible = pageVisibleNow();
				let min = Infinity;
				let checked = 0;
				let due = 0;
				let notDue = 0;
				const skipped = [];
				for (const pet of flattenPetList(cfg)) {
					const petId = String(pet.id ?? "");
					if (!petId) continue;
					const found = findPetInstance(cfg, petId);
					if (!found) continue;
					checked += 1;
					const schedule = automaticWhisperSchedule(standaloneAiPolicy(), pet.whisperEnabled === true, whisperPeriodSec(found.conf));
					if (!schedule.enabled) {
						skipped.push(petId + ": " + (pet.whisperEnabled === true ? "スタンドアロン AI が未準備" : "whisperEnabled=false"));
						continue;
					}
					const display = String(pet.display ?? "");
					if (!isDisplayed(display)) {
						skipped.push(petId + ": display=none");
						continue;
					}
					const sec = schedule.periodSec;
					min = Math.min(min, sec);
					if (now - (lastWhisperAt.get(petId) ?? 0) < sec * 1e3) {
						notDue += 1;
						continue;
					}
					if (shouldSkipForHiddenPage(display, pageVisible)) {
						skipped.push(petId + ": ページが見えません");
						lastWhisperAt.set(petId, now);
						continue;
					}
					if (lock.locked(petId)) {
						skipped.push(petId + ": 占有ロックでスキップ");
						continue;
					}
					if (sleep.sleeping(petId)) {
						skipped.push(petId + ": 睡眠中");
						continue;
					}
					if (pending.length >= WHISPER_QUEUE_MAX) {
						skipped.push(petId + ": ずらしキューが満杯");
						continue;
					}
					due += 1;
					lastWhisperAt.set(petId, now);
					log.info(`[dsh-pet] ひとりごと到着 pet=${petId}（周期 ${sec}s）、キューに入れて公開待ち`);
					pending.push(petId);
				}
				pump();
				if (Number.isFinite(min)) next = min;
				log.info(`[dsh-pet] ひとりごとスケジュール：確認 ${checked} 匹 → 到着 ${due}、未到着 ${notDue}、スキップ ${skipped.length}` + (due > 1 ? `；${due} 匹を ${WHISPER_STAGGER_MS / 1e3}s 間隔で順に話します` : "") + (skipped.length > 0 ? `（${skipped.join("；")}）` : "") + `；次の拍 ${next}s`);
			} catch (e) {
				log.warn("[dsh-pet] ひとりごとスケジュールの設定読み込みに失敗し、自動ひとりごとを停止しました（DSH を再起動すると復旧）：" + (e instanceof Error ? e.message : String(e)));
				return;
			}
			arm(next);
		}
		tick();
		return () => {
			disposed = true;
			if (timer !== null) clearTimeout(timer);
			if (drainTimer !== null) clearTimeout(drainTimer);
		};
	}, "dsh-pet: whisper poll");
	ctx.effect(() => {
		let disposed = false;
		let timer = null;
		/** petId → 前回寝言を言った時刻。起きても消さず、次に眠ったときは周期で自然に続きから計算します。 */
		const lastTalkAt = new Map();
		function arm(sec) {
			if (disposed) return;
			timer = setTimeout(() => void tick(), Math.max(1e3, sec * 1e3));
		}
		function tick() {
			let next = SLEEP_TALK_DEFAULT_SEC;
			try {
				const cfg = readAllConfig(configPaths);
				const now = Date.now();
				const pageVisible = pageVisibleNow();
				let min = Infinity;
				for (const petId of sleep.ids()) {
					const found = findPetInstance(cfg, petId);
					if (!found) continue;
					if (!shouldSleepTalk(found.pet)) continue;
					const sec = sleepTalkPeriodSec(found.conf);
					min = Math.min(min, sec);
					if (now - (lastTalkAt.get(petId) ?? 0) < sec * 1e3) continue;
					lastTalkAt.set(petId, now);
					if (shouldSkipForHiddenPage(String(found.pet.display ?? ""), pageVisible)) continue;
					publishSleepTalk(petId).catch(() => {});
				}
				if (Number.isFinite(min)) next = min;
			} catch (e) {
				log.warn("[dsh-pet] 寝言スケジュールの設定読み込みに失敗し、寝言を停止しました（DSH を再起動すると復旧）：" + (e instanceof Error ? e.message : String(e)));
				return;
			}
			arm(next);
		}
		tick();
		return () => {
			disposed = true;
			if (timer !== null) clearTimeout(timer);
		};
	}, "dsh-pet: sleep talk poll");
}
function shouldSleepTalk(pet) {
	if (pet.whisperEnabled !== true) return false;
	return isDisplayed(String(pet.display ?? ""));
}
/** 寝言周期（秒）：エントリの eventsRefreshSec.sleepTalk。読めなければ 60 にフォールバック（設定コメントと同じ方針）。 */
function sleepTalkPeriodSec(conf) {
	const table = conf.eventsRefreshSec;
	return clampPeriodSec(table?.sleepTalk, SLEEP_TALK_DEFAULT_SEC);
}

//#endregion
//#region src/host/plugin/command-balance.ts
function registerBalanceCommand(deps) {
	const { ctx, effectivePetList, refreshBalance, sleep, sleepRefusalText } = deps;
	ctx.effect(() => ctx.commands.register({
		name: "balance",
		description: "手动触发桌宠余额显示（立即弹出余额气泡）",
		handler: () => {
			const visible = effectivePetList().filter((pet) => String(pet.display ?? "") !== "none");
			if (visible.length > 0 && visible.every((pet) => sleep.sleeping(String(pet.id ?? "")))) return {
				kind: "error",
				text: sleepRefusalText(String(visible[0].id ?? ""))
			};
			refreshBalance(true);
			return {
				kind: "success",
				text: "已触发桌宠余额显示"
			};
		}
	}), "dsh-pet: /balance command");
}

//#endregion
//#region src/host/tool-detail/target.ts
function str(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed === "" ? null : trimmed;
}
function firstStr(args, keys) {
	for (const key of keys) {
		const value = str(args[key]);
		if (value !== null) return value;
	}
	return null;
}
function fileTarget(args) {
	return firstStr(args, [
		"file_path",
		"filePath",
		"path"
	]);
}
function urlHost(args) {
	const raw = str(args.url);
	if (raw === null) return null;
	try {
		const host = new URL(raw).host;
		return host === "" ? null : host;
	} catch {
		const rest = raw.replace(/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//, "");
		const head = rest.split(/[/?#]/)[0] ?? "";
		return head === "" ? null : head;
	}
}
function queryTarget(args) {
	const queries = args.queries;
	if (Array.isArray(queries)) {
		for (const item of queries) {
			const value = str(item);
			if (value !== null) return value;
		}
		return null;
	}
	return firstStr(args, ["queries", "query"]);
}
function filesTarget(args) {
	const files = args.files;
	if (!Array.isArray(files)) return null;
	for (const item of files) {
		if (item === null || typeof item !== "object") continue;
		const picked = firstStr(item, ["path", "description"]);
		if (picked !== null) return picked;
	}
	return null;
}
const COMMAND_LIKE = /^[A-Za-z][A-Za-z\d_.-]+$/;
const SUBCOMMAND_LIKE = /^[A-Za-z][A-Za-z\d-]*$/;
const COMPOUND_COMMAND = /[;|]|&&|\|\||\r?\n/;
/**
* 取命令名时要剥掉的边角字符（运算符、括号、重定向、引号、变量前缀…）。
* 例：`(Get-NetTCPConnection` → `Get-NetTCPConnection`；`$env:FOO` → `env:FOO`（随后判定落选）。
*/
const EDGE_CHARS = new Set("&.([{!@$^+:=,;|\"'`)]}>#");
/** 剥掉词首词尾的边角字符。 */
function trimEdges(token) {
	let start = 0;
	let end = token.length;
	while (start < end && EDGE_CHARS.has(token.charAt(start))) start += 1;
	while (end > start && EDGE_CHARS.has(token.charAt(end - 1))) end -= 1;
	return token.slice(start, end);
}
function tokenizeCommand(command) {
	const tokens = [];
	let current = "";
	let quote = null;
	for (const ch of command) {
		if (quote !== null) {
			if (ch === quote) quote = null;
			else current += ch;
			continue;
		}
		if (ch === "\"" || ch === "'" || ch === "`") {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch) || ch === ";" || ch === "|") {
			if (current !== "") tokens.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	if (current !== "") tokens.push(current);
	return tokens.map(trimEdges).filter((token) => token !== "");
}
/** arguments 的解析上限（UTF-16 码元数）：超过就不解析（write / edit 会带上整个文件内容）。 */
const MAX_ARGS_CHARS = 64 * 1024;
/** 气泡里目标的展示上限（码点）：超过就只留文件名。 */
const TARGET_MAX = 22;
const TARGET_DISPLAY_MAX = 20;
function parseArgs(raw) {
	if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) return raw;
	if (typeof raw !== "string" || raw === "" || raw.length > MAX_ARGS_CHARS) return null;
	try {
		const parsed = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed;
	} catch {
		return null;
	}
}
function clip(text) {
	const points = Array.from(text);
	return points.length > TASK_TEXT_MAX ? `${points.slice(0, TASK_TEXT_MAX).join("")}…` : text;
}
function pickLine(lines) {
	return lines[Math.floor(Math.random() * lines.length)] ?? lines[0] ?? "";
}
function fill(line, vars) {
	let out = line;
	for (const [key, value] of Object.entries(vars)) out = out.split(`{${key}}`).join(value);
	return out;
}
function compactTarget(raw, pathLike) {
	if (!pathLike) return raw;
	const text = raw.replace(/\\/g, "/").replace(/\/+$/, "");
	if (Array.from(text).length <= TARGET_MAX) return text;
	const parts = text.split("/").filter((part) => part !== "");
	return parts.length > 0 ? parts[parts.length - 1] : text;
}

//#endregion
//#region src/host/tool-detail/copy.ts
/** 文件名/图片类：每句都带 {target}。 */
const FILE_COPY = [
	"「{target}」をちょっと見てみるね",
	"「{target}」に何が書いてあるのかな",
	"「{target}」を先にちらっと見るね"
];
/** 写文件。 */
const WRITE_COPY = [
	"「{target}」に何か書いてみるね",
	"「{target}」をすぐ書き出すね",
	"「{target}」に少し追加するね"
];
/** 改文件。 */
const EDIT_COPY = [
	"「{target}」を直してみるね",
	"「{target}」をちょっと触ってみるね",
	"「{target}」のここを直すね"
];
/** 找文件。 */
const GLOB_COPY = [
	"「{target}」はどこに隠れてるのかな",
	"「{target}」があるか探してみるね",
	"「{target}」はどこかな"
];
/** 搜内容。 */
const GREP_COPY = [
	"「{target}」を探してみるね",
	"「{target}」はどこにあるのかな",
	"「{target}」を検索するね"
];
/** 给人看文件。 */
const PRESENT_COPY = [
	"「{target}」を見せてあげるね",
	"「{target}」を持ってきたよ",
	"ほら、「{target}」はここだよ"
];
/** 学技能。 */
const SKILL_COPY = [
	"「{target}」という新しい技を覚えるね",
	"「{target}」のコツを覚えておくね",
	"「{target}」を習得するね"
];
/** 委派子任务。 */
const SUBAGENT_COPY = [
	"お手伝いさんに頼んでみるね：{target}",
	"相棒に「{target}」を見てもらうね",
	"「{target}」はお手伝いさんに任せるね"
];
const TOOL_COPY = {
	read: {
		lines: FILE_COPY,
		short: "コードをちょっと見てみるね"
	},
	read_image: {
		lines: [
			"「{target}」はどんな感じかな",
			"「{target}」を見せてみてね",
			"「{target}」は何の画像かな"
		],
		short: "この画像はどんなのかな"
	},
	write: {
		lines: WRITE_COPY,
		short: "何か書いてみるね"
	},
	edit: {
		lines: EDIT_COPY,
		short: "ここを直してみるね"
	},
	str_replace_editor: {
		lines: EDIT_COPY,
		short: "ここを直してみるね"
	},
	glob: {
		lines: GLOB_COPY,
		short: "探しものはどこかな"
	},
	grep: {
		lines: GREP_COPY,
		short: "あちこち探してみるね"
	},
	present: {
		lines: PRESENT_COPY,
		short: "何か見せてあげるね"
	},
	skill: {
		lines: SKILL_COPY,
		short: "新しい技を覚えるね"
	},
	subagent: {
		lines: SUBAGENT_COPY,
		short: "お手伝いさんに頼んでみるね"
	},
	subagent_fork: {
		lines: SUBAGENT_COPY,
		short: "お手伝いさんに頼んでみるね"
	},
	workflow: {
		lines: [
			"作業を順番に並べて、さあ始めるね",
			"いくつかまとめて段取りするね",
			"上から順に一つずつ進めるね"
		],
		short: "作業を順番に並べるね"
	},
	web_search: {
		lines: [
			"「{target}」を調べてみるね",
			"「{target}」は検索してみないと分からないね",
			"ネットで「{target}」を聞いてみるね"
		],
		short: "ネットで調べてみるね"
	},
	web_fetch: {
		lines: [
			"「{target}」にどんなものがあるか見てみるね",
			"「{target}」のページを開いてみるね",
			"「{target}」に何が書いてあるか見てみるね"
		],
		short: "ネットのページを見てみるね"
	}
};
const UNKNOWN_TOOL_LINE = "このツールは何をするのかな";
const COMMAND_FALLBACK = [
	"「{cmd}」をちょっと実行してみるね",
	"「{cmd}」が動き出したよ",
	"「{cmd}」に仕事を頼んでみるね"
];
const COMMAND_NAME_TOO_LONG = "コマンドを実行してみるね";
const CD_COPY = [
	"場所をちょっと移動するね",
	"そのフォルダーに移動するね",
	"移動して作業を続けるね"
];
const LS_COPY = [
	"ここに何があるか見てみるね",
	"この階層に何があるのかな",
	"ここに何かあるか見てみるね"
];
const CAT_COPY = [
	"中身を見せてみるね",
	"何が書いてあるか見てみるね",
	"この内容を読んでみるね"
];
const MKDIR_COPY = [
	"新しいフォルダーを作るね",
	"場所を用意するね",
	"新しいディレクトリを開くね"
];
const RM_COPY = [
	"いらないものを片付けるね",
	"これはもう残さないね",
	"これをきれいに片付けるね"
];
const MV_COPY = [
	"ものを別の場所に移すね",
	"置き場所を変えるね",
	"あっちへ移動するね"
];
const CP_COPY = [
	"コピーして残しておくね",
	"予備に複製するね",
	"もう一つ用意するね"
];
const CURL_COPY = [
	"API に誰かいるか聞いてみるね",
	"トントンして開くか試すね",
	"そのアドレスにリクエストするね"
];
const CHECKOUT_COPY = [
	"あのブランチに切り替えてみるね",
	"ブランチを切り替えてみるね",
	"別の道を進んでみるね"
];
const COMMAND_COPY = {
	cd: CD_COPY,
	"set-location": CD_COPY,
	ls: LS_COPY,
	dir: LS_COPY,
	"get-childitem": LS_COPY,
	cat: CAT_COPY,
	"get-content": CAT_COPY,
	mkdir: MKDIR_COPY,
	"new-item": MKDIR_COPY,
	rm: RM_COPY,
	del: RM_COPY,
	"remove-item": RM_COPY,
	mv: MV_COPY,
	"move-item": MV_COPY,
	cp: CP_COPY,
	"copy-item": CP_COPY,
	curl: CURL_COPY,
	"invoke-webrequest": CURL_COPY,
	git: [
		"git リポジトリをいじってみるね",
		"git と付き合ってみるね",
		"git をちょっと動かしてみるね"
	],
	"git status": [
		"今どこが変わったか見てみるね",
		"作業ツリーはきれいかな",
		"今どんな状態かな"
	],
	"git diff": [
		"今回どこが変わったか見てみるね",
		"どこを触ったのかな",
		"差分を比べてみるね"
	],
	"git log": [
		"コミット履歴を見せてもらうね",
		"最近何をコミットしたか見てみるね",
		"このところ何をしてきたのかな"
	],
	"git add": [
		"まずこれをまとめておくね",
		"いいものを先に取り込むね",
		"変更を登録しておくね"
	],
	"git commit": [
		"コードはちゃんと保存しないとね",
		"コミットして記録しておくね",
		"まずは保存しておくね"
	],
	"git push": [
		"そろそろ送る番かな、私がやるね",
		"プッシュは任せてね",
		"リモートに知らせておくね"
	],
	"git pull": [
		"最新を引っ張ってくるね",
		"リモートの新しいものを取ってくるね",
		"まず同期しておくね"
	],
	"git fetch": [
		"リモートに新しいものがあるか先に聞いてみるね",
		"こっそりリモートを覗いてみるね",
		"最新の状態を取ってくるね"
	],
	"git checkout": CHECKOUT_COPY,
	"git switch": CHECKOUT_COPY,
	"git branch": [
		"どんなブランチがあるか見てみるね",
		"ブランチを整理するね",
		"新しいブランチを用意するね"
	],
	"git merge": [
		"両方を一つにまとめるね",
		"マージして、ぶつからないようにね",
		"この2本の線を合わせるね"
	],
	"git rebase": [
		"履歴をたどり直してみるね",
		"順番を並べ直すね",
		"コミットの順番を整えるね"
	],
	"git stash": [
		"まず変更をしまっておくね",
		"これはいったん脇に置くね",
		"一時的に隠しておくね"
	],
	"git clone": [
		"リポジトリをまるごと持ってくるね",
		"まるっと写し取ってくるね",
		"これを取ってきて見てみるね"
	],
	"git reset": [
		"さっきのを戻すね",
		"この数歩を取り消すね",
		"前の状態に戻るね"
	],
	"git tag": [
		"今回に印を付けるね",
		"バージョンのタグを貼るね",
		"マイルストーンを記録するね"
	]
};
const SILENT_TOOLS = new Set([
	"todo_write",
	"ask_user_question",
	"create_goal",
	"get_goal",
	"update_goal",
	"exit_plan_mode"
]);
const TOOL_RULES = {
	read: {
		pick: fileTarget,
		path: true
	},
	read_image: {
		pick: fileTarget,
		path: true
	},
	write: {
		pick: fileTarget,
		path: true
	},
	edit: {
		pick: fileTarget,
		path: true
	},
	str_replace_editor: {
		pick: fileTarget,
		path: true
	},
	glob: { pick: (args) => firstStr(args, ["pattern", "path"]) },
	grep: { pick: (args) => firstStr(args, ["pattern", "path"]) },
	web_fetch: { pick: urlHost },
	web_search: { pick: queryTarget },
	subagent: { pick: (args) => firstStr(args, ["description"]) },
	subagent_fork: { pick: (args) => firstStr(args, ["description"]) },
	workflow: { pick: (args) => firstStr(args, ["name", "description"]) },
	skill: { pick: (args) => firstStr(args, ["name"]) },
	present: {
		pick: filesTarget,
		path: true
	}
};

//#endregion
//#region src/host/tool-detail/detail.ts
/**
* 按外部给的键查表，只认自有属性。
*
* 表是普通对象，而键来自模型给的工具名与命令名：`constructor` / `toString` / `__proto__`
* 会命中原型链，查回来的不是文案而是函数。这类名字没有特殊语义，一律按「表里没有」处理。
*/
function own(table, key) {
	return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : void 0;
}
/**
* `pwsh` 的文案：按命令名（必要时加子命令）查表，查不到走兜底。
*
* 复合命令 → null，让前端回落配置文案（无法判断真正在做什么）；`git log` 这类命中「命令 + 子命令」
* 用子命令文案，只命中命令（`git`、`cd`）用通用文案，都没命中（`npm`、`python`、`node`…）走兜底——
* 兜底带命令名，至少知道在跑什么。
*/
function pwshDetail(args) {
	const command = args === null ? null : str(args.command);
	if (command === null) return null;
	if (COMPOUND_COMMAND.test(command)) return null;
	const tokens = tokenizeCommand(command);
	const nameAt = tokens.findIndex((token) => COMMAND_LIKE.test(token));
	if (nameAt < 0) return null;
	const rawCmd = tokens[nameAt];
	const lookup = rawCmd.toLowerCase();
	const subAt = tokens.findIndex((token, index) => index > nameAt && SUBCOMMAND_LIKE.test(token));
	const sub = subAt < 0 ? null : tokens[subAt].toLowerCase();
	const lines = (sub === null ? void 0 : own(COMMAND_COPY, `${lookup} ${sub}`)) ?? own(COMMAND_COPY, lookup);
	if (lines !== void 0) return clip(pickLine(lines));
	if (Array.from(rawCmd).length > TARGET_DISPLAY_MAX) return clip(COMMAND_NAME_TOO_LONG);
	return clip(fill(pickLine(COMMAND_FALLBACK), { cmd: rawCmd }));
}
function toolDetailFromEvent(event) {
	const name$1 = str(event?.data?.name);
	if (name$1 === null) return null;
	if (SILENT_TOOLS.has(name$1)) return null;
	const args = parseArgs(event?.data?.arguments);
	if (name$1 === "pwsh") return pwshDetail(args);
	const entry = own(TOOL_COPY, name$1);
	if (entry === void 0) return clip(UNKNOWN_TOOL_LINE);
	const rule = own(TOOL_RULES, name$1);
	const line = pickLine(entry.lines);
	if (!line.includes("{target}")) return clip(line);
	const target = args === null || rule === void 0 ? null : rule.pick(args);
	if (target === null) return null;
	const shown = compactTarget(target, rule?.path === true);
	if (Array.from(shown).length > TARGET_DISPLAY_MAX) return clip(entry.short);
	return clip(fill(line, { target: shown }));
}

//#endregion
//#region src/host/notify-events.ts
function shouldNotifySession(session) {
	const header = session?.header;
	if (!header || typeof header !== "object") return true;
	if (header.origin === "subagent") return false;
	const depth = header.delegationDepth;
	if (typeof depth === "number" && Number.isFinite(depth) && depth > 0) return false;
	return true;
}
function sessionIdOf(session) {
	const s = session;
	return String(s?.header?.id ?? s?.id ?? "unknown");
}
function withSessionId(frame, sessionId) {
	return sessionId === "unknown" ? frame : {
		...frame,
		sessionId
	};
}
function isCompletionTurnEnd(event) {
	const e = event;
	return e?.type === "turn/end" && e.data?.reason?.kind === "completed";
}
function hasBlockingActivity(activity) {
	if (!Array.isArray(activity)) return false;
	for (const item of activity) {
		const kind = item?.kind;
		if (kind === "job" || kind === "subagent") return true;
	}
	return false;
}
/** 回复开头在会话状态里的缓存上限：要盖住 Markdown 代码块之后的正文，200 字会在去掉围栏后只剩空白。 */
const MAX_REPLY_TEXT = 4e3;
function lastAssistantText(event) {
	if (event?.type !== "assistant/message") return null;
	const content = event.data?.message?.content;
	if (!Array.isArray(content)) return null;
	for (let i = content.length - 1; i >= 0; i -= 1) {
		const block = content[i];
		if (block?.type !== "text" || typeof block.text !== "string") continue;
		const text = block.text.trim();
		if (text === "") continue;
		return text.length > MAX_REPLY_TEXT ? text.slice(0, MAX_REPLY_TEXT) : text;
	}
	return null;
}
function turnEndNotifyKind(kind) {
	if (kind === "completed") return "completed";
	if (kind === "error" || kind === "max-tokens") return kind;
	return null;
}
/** ask_user_question 工具名（与 work-status.ts 同源；该工具触发时模型在等用户答复）。 */
const USER_QUESTION_TOOL = "ask_user_question";
function parseToolQuestions(args) {
	if (typeof args !== "string") return null;
	try {
		const parsed = JSON.parse(args);
		const questions = parsed?.questions;
		if (!Array.isArray(questions)) return null;
		return questions;
	} catch {
		return null;
	}
}
function reduceNotifyFrame(event, replyText) {
	if (!event?.type) return null;
	switch (event.type) {
		case "turn/end": {
			const reason = event.data?.reason;
			const kind = turnEndNotifyKind(reason?.kind);
			if (!kind) return null;
			return {
				type: "session/event",
				event: {
					type: "turn/end",
					data: kind === "completed" && replyText ? {
						reason,
						text: replyText
					} : { reason }
				}
			};
		}
		case "approval/asked": {
			const data = event.data ?? {};
			return {
				type: "approval/requested",
				...typeof data.toolName === "string" && data.toolName ? { toolName: data.toolName } : {},
				...typeof data.reason === "string" && data.reason ? { reason: data.reason } : {}
			};
		}
		case "tool/call": {
			if (String(event.data?.name ?? "") !== USER_QUESTION_TOOL) return null;
			const questions = parseToolQuestions(event.data?.arguments);
			if (!questions || questions.length === 0) return null;
			return {
				type: "question/requested",
				questions
			};
		}
		default: return null;
	}
}
function agentErrorFrame(error) {
	const message = typeof error === "string" ? error : error instanceof Error ? error.message : String(error ?? "");
	return {
		type: "host/agent-error",
		message
	};
}

//#endregion
//#region src/host/plugin/session-activity.ts
const ACTIVITY_GATE_DELAY_MS = 1500;
async function hasRunningWork(ctx, sessionId) {
	const waterfall = ctx.waterfall;
	if (typeof waterfall !== "function") return false;
	try {
		const activity = await waterfall.call(ctx, "workspace/session-activity", { sessionId }, () => Promise.resolve([]));
		return hasBlockingActivity(activity);
	} catch {
		return false;
	}
}

//#endregion
//#region src/host/plugin/completion-settle.ts
function createCompletionSettle(deps) {
	const delayMs = deps.delayMs ?? ACTIVITY_GATE_DELAY_MS;
	const timers = new Map();
	const generations = new Map();
	let disposed = false;
	const invalidate = (sessionId) => {
		generations.set(sessionId, (generations.get(sessionId) ?? 0) + 1);
		const timer = timers.get(sessionId);
		if (timer === void 0) return;
		clearTimeout(timer);
		timers.delete(sessionId);
	};
	/** 判定落定后释放该会话的代际键：此时已无定时器、也无在途判定，键留着只是泄漏。 */
	const release = (sessionId, generation) => {
		if (generations.get(sessionId) === generation) generations.delete(sessionId);
	};
	const forget = (sessionId) => {
		const timer = timers.get(sessionId);
		if (timer !== void 0) {
			clearTimeout(timer);
			timers.delete(sessionId);
		}
		generations.delete(sessionId);
	};
	const schedule = (sessionId, commit) => {
		if (disposed) return;
		invalidate(sessionId);
		const generation = generations.get(sessionId) ?? 0;
		const timer = setTimeout(() => {
			timers.delete(sessionId);
			(async () => {
				try {
					if (await deps.hasRunningWork(sessionId)) {
						release(sessionId, generation);
						return;
					}
				} catch {}
				if (disposed || generations.get(sessionId) !== generation) return;
				commit();
				release(sessionId, generation);
			})();
		}, delayMs);
		timers.set(sessionId, timer);
	};
	const dispose = () => {
		disposed = true;
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
		generations.clear();
	};
	return {
		schedule,
		invalidate,
		forget,
		dispose
	};
}

//#endregion
//#region src/host/plugin/schedule-rounds.ts
function createScheduleRounds(isEnabled) {
	const sawUserMessage = new Set();
	const silent = new Set();
	return { observe(sessionId, event) {
		const type = event?.type;
		if (type === "turn/start") {
			sawUserMessage.delete(sessionId);
			silent.delete(sessionId);
			return false;
		}
		if (type === "user/message" && !sawUserMessage.has(sessionId)) {
			sawUserMessage.add(sessionId);
			const source = event?.data?.source;
			if (source?.kind === "schedule" && isEnabled()) silent.add(sessionId);
		}
		const active = silent.has(sessionId);
		if (type === "turn/end") {
			sawUserMessage.delete(sessionId);
			silent.delete(sessionId);
		}
		return active;
	} };
}

//#endregion
//#region src/host/plugin/session-watch.ts
/**
* 取本次工具事件的调用标识。
*
* `tool/call` 的标识在 `data.callId`，`tool/result` 在 `data.message.source.callId`
* （`ToolResultMessage.source` 由 `ToolMessageSource` 保证必带）。
*
* @returns 非空字符串标识；缺失或类型不对时 `undefined`，交给记账层用临时 Symbol 占位。
*/
function toolCallIdOf(event) {
	const data = event?.data;
	const raw = data?.message?.source?.callId ?? data?.callId;
	return typeof raw === "string" && raw !== "" ? raw : void 0;
}
/**
* 更新一个会话的在途调用表，算出气泡该显示什么。
*
* @param ledger - 每会话在途调用表；本函数原地修改。
* @param sessionId - 会话标识。
* @param phase - 本次是调用开始还是结果返回，以及对应的调用标识。
* @param lastTodo - 表清空后回落到的 todo 文案。
* @returns 气泡文案与是否仍在工作。
*/
function trackToolPhase(ledger, sessionId, phase, lastTodo) {
	if (phase.kind === "call") {
		let pending$1 = ledger.get(sessionId);
		if (!pending$1) ledger.set(sessionId, pending$1 = new Map());
		pending$1.set(phase.callId ?? Symbol(), phase.detail);
		return {
			task: phase.detail,
			keepWorking: true
		};
	}
	const pending = ledger.get(sessionId);
	const key = phase.callId ?? [...pending?.keys() ?? []].find((id) => typeof id === "symbol");
	if (key !== void 0) pending?.delete(key);
	const remaining = [...pending?.values() ?? []];
	if (pending?.size === 0) ledger.delete(sessionId);
	const active = remaining.pop();
	if (active !== void 0) return {
		task: active,
		keepWorking: true
	};
	return {
		task: lastTodo,
		keepWorking: false
	};
}
/**
* 把一次工具事件落进记账表。
*
* @param ledger - 每会话在途调用表；本函数原地修改。
* @param sessionId - 会话标识。
* @param input - 事件类型、调用标识与详情文案。
* @returns 记账结果；没有可展示详情且不是结果事件时返回 `undefined`（气泡不因它改文案）。
*/
function trackToolEvent(ledger, sessionId, input) {
	if (input.detail !== null) return trackToolPhase(ledger, sessionId, {
		kind: "call",
		detail: input.detail,
		callId: input.callId
	}, input.lastTodo);
	if (input.type === "tool/result") return trackToolPhase(ledger, sessionId, {
		kind: "result",
		callId: input.callId
	}, input.lastTodo);
	return void 0;
}
function registerSessionWatch(deps) {
	const { ctx, cancelTerminalCleanup, lastTodoText, lastReplyText, notifyActivityTimers, publishWorkStatus, pushNotifyFrame, scheduleCompletionNotify, scheduleTerminalCleanup, terminalTimers, toolsInFlight, turnFlags, workStatus } = deps;
	const settle = createCompletionSettle({ hasRunningWork: (sessionId) => hasRunningWork(ctx, sessionId) });
	const workSilentRounds = createScheduleRounds(deps.isAutomationSilent);
	const notifySilentRounds = createScheduleRounds(deps.isAutomationSilent);
	/** 已有 turn/start、但本轮首条用户消息还没到：拿到消息后才知道该不该写 thinking。 */
	const awaitingFirstUser = new Set();
	/** 会话收尾但不该产生完成态时，清掉条目与按会话缓存：留着会作为陈旧档位一直占着展示。 */
	const resetSession = (sessionId) => {
		awaitingFirstUser.delete(sessionId);
		turnFlags.delete(sessionId);
		settle.forget(sessionId);
		cancelTerminalCleanup(sessionId);
		lastTodoText.delete(sessionId);
		toolsInFlight.delete(sessionId);
		workStatus.clear(sessionId);
		publishWorkStatus();
	};
	ctx.effect(() => {
		const dispose = ctx.on("session/event", (session, event) => {
			const type = event?.type;
			if (!type) return;
			const sessionId = String(session?.header?.id ?? session?.id ?? "unknown");
			if (workSilentRounds.observe(sessionId, event)) {
				if (type === "user/message" || type === "turn/end") resetSession(sessionId);
				return;
			}
			settle.invalidate(sessionId);
			const seq = Number(event.seq ?? 0);
			if (type === "todo/write") {
				const text = currentTaskFromTodo(event);
				lastTodoText.set(sessionId, text);
				if ((toolsInFlight.get(sessionId)?.size ?? 0) > 0) return;
				if (workStatus.has(sessionId)) {
					workStatus.setTask(sessionId, text);
					publishWorkStatus();
				}
				return;
			}
			if (type === "user/message") {
				const source = event?.data?.source;
				if (source?.kind === "goal") {
					const flags = turnFlags.get(sessionId) ?? {
						goalRound: false,
						closing: null
					};
					flags.goalRound = true;
					turnFlags.set(sessionId, flags);
				}
				if (awaitingFirstUser.delete(sessionId) && workStatus.setState(sessionId, "thinking", seq)) publishWorkStatus();
				return;
			}
			if (type === "turn/start") {
				turnFlags.set(sessionId, {
					goalRound: false,
					closing: null
				});
				awaitingFirstUser.add(sessionId);
				workStatus.setTask(sessionId, null);
				lastTodoText.delete(sessionId);
				toolsInFlight.delete(sessionId);
				publishWorkStatus();
				return;
			}
			if (type === "tool/call" && String(event?.data?.name ?? "") === GOAL_UPDATE_TOOL) {
				const action = goalUpdateAction(String(event?.data?.arguments ?? ""));
				if (action) {
					const flags = turnFlags.get(sessionId) ?? {
						goalRound: false,
						closing: null
					};
					flags.closing = action;
					turnFlags.set(sessionId, flags);
				}
			}
			let next = reduceWorkStatus(event, turnFlags.get(sessionId));
			if (!next) {
				if (type === "turn/end") resetSession(sessionId);
				return;
			}
			if (type === "turn/end" && next === "success") {
				if (!shouldNotifySession(session)) {
					resetSession(sessionId);
					return;
				}
				settle.schedule(sessionId, () => {
					if (!workStatus.setState(sessionId, "success", seq)) return;
					publishWorkStatus();
					scheduleTerminalCleanup(sessionId);
				});
				return;
			}
			const detail = type === "tool/call" ? toolDetailFromEvent(event) : null;
			const outcome = trackToolEvent(toolsInFlight, sessionId, {
				type,
				callId: toolCallIdOf(event),
				detail,
				lastTodo: lastTodoText.get(sessionId) ?? null
			});
			if (outcome?.keepWorking) next = "working";
			const changed = workStatus.setState(sessionId, next, seq);
			if (outcome?.task !== void 0) workStatus.setTask(sessionId, outcome.task);
			publishWorkStatus();
			if (!changed) return;
			if (next === "success" || next === "error") scheduleTerminalCleanup(sessionId);
			else cancelTerminalCleanup(sessionId);
		});
		return () => {
			dispose();
			settle.dispose();
			for (const t of terminalTimers.values()) clearTimeout(t);
			terminalTimers.clear();
		};
	}, "dsh-pet: work-status session events");
	ctx.effect(() => {
		const sessionDispose = ctx.on(
			"session/event",
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- session/event 载荷无公开类型，any 只用于接收，函数内立刻交给 shouldNotifySession / reduceNotifyFrame 推导
			(session, event) => {
				if (!shouldNotifySession(session)) return;
				if (notifySilentRounds.observe(sessionIdOf(session), event)) return;
				if (event?.type === "assistant/message") {
					const text = lastAssistantText(event);
					if (text) lastReplyText.set(sessionIdOf(session), text);
				}
				if (isCompletionTurnEnd(event)) {
					scheduleCompletionNotify(sessionIdOf(session), event);
					return;
				}
				if (event?.type === "turn/end") lastReplyText.delete(sessionIdOf(session));
				const frame = reduceNotifyFrame(event);
				if (frame) pushNotifyFrame(withSessionId(frame, sessionIdOf(session)));
			}
);
		const errorDispose = ctx.on(
			"agent/error",
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- agent/error 载荷无公开类型，且低版本 DSH 可能不带 error 字段，只能 any 后按可选链取 payload?.error
			(payload) => {
				pushNotifyFrame(agentErrorFrame(payload?.error));
			}
);
		return () => {
			for (const t of notifyActivityTimers.values()) clearTimeout(t);
			notifyActivityTimers.clear();
			sessionDispose();
			errorDispose();
		};
	}, "dsh-pet: notify frames");
}

//#endregion
//#region src/host/plugin/desktop/pets.ts
/** 该宠物是否参与桌面模式（Electron 透明窗）。 */
const isDesktopVisible = (display) => display === "desktop" || display === "both";
/** 现读配置并算出判定；读不出来时抛出，由各取值函数决定降级方式。 */
function readDecision(configPaths) {
	const merged = readAllConfig(configPaths);
	const pets = flattenPetList(merged);
	return {
		pets,
		desktopPets: pets.filter((pet) => isDesktopVisible(pet.display))
	};
}
function createDesktopPets(deps) {
	const { configPaths, effectivePetList, log } = deps;
	/** 现在有没有桌面宠物；读配置失败按「没有」处理——宁可不起 helper，也不起一个没有宠物的空进程。 */
	const getHasDesktopPet = () => {
		try {
			return readDecision(configPaths).desktopPets.length > 0;
		} catch {
			return false;
		}
	};
	/** 托盘开关的当前值；读失败按「仍要托盘」处理（保守保留常驻图标）。 */
	const getTrayOn = () => {
		try {
			return readAllConfig(configPaths).main?.trayEnabled !== false;
		} catch {
			return true;
		}
	};
	/** 参与桌面窗的宠物（给 helper 的启动参数）；读失败返回空列表。 */
	const desktopPetList = () => {
		try {
			return effectivePetList().filter((pet) => isDesktopVisible(pet.display)).map((pet) => ({
				id: String(pet.id),
				size: Number(pet.size)
			}));
		} catch {
			return [];
		}
	};
	/** 打一行判定日志（诊断用）：设置页显示「仅桌面」却没有 helper 进程时，这行能分辨宿主读到的是 web 还是 desktop。 */
	const logDesktopDecision = () => {
		try {
			const { pets, desktopPets } = readDecision(configPaths);
			const trayOn = readAllConfig(configPaths).main?.trayEnabled !== false;
			log.info(`[dsh-pet] デスクトップ判定：pets=${pets.length}、デスクトップ表示=${desktopPets.length}（${desktopPets.map((pet) => String(pet.id)).join(",") || "なし"}）→ hasDesktopPet=${desktopPets.length > 0} tray=${trayOn}`);
		} catch (e) {
			log.warn(`[dsh-pet] ペット設定が無効なため、デスクトップモードをスキップしました：${e instanceof Error ? e.message : String(e)}`);
		}
	};
	logDesktopDecision();
	return {
		getHasDesktopPet,
		getTrayOn,
		desktopPetList,
		logDesktopDecision
	};
}

//#endregion
//#region src/host/plugin/desktop/bridge-response.ts
/** 纯文本应答的类型串；`text` 与 `none` 共用。 */
const TEXT_UTF8 = "text/plain; charset=utf-8";
/** JSON 应答的类型串。 */
const JSON_UTF8 = "application/json; charset=utf-8";
function toBridgeResponse(id, result) {
	if (result.kind === "file") return {
		id,
		status: 200,
		contentType: result.contentType,
		file: result.file
	};
	if (result.kind === "text") return {
		id,
		status: result.status,
		contentType: TEXT_UTF8,
		body: result.body
	};
	if (result.kind === "none") return {
		id,
		status: 204,
		contentType: TEXT_UTF8,
		body: ""
	};
	return {
		id,
		status: result.status,
		contentType: JSON_UTF8,
		body: JSON.stringify(result.obj)
	};
}

//#endregion
//#region src/host/plugin/desktop/site-url.ts
/** 宿主的入口收集事件名；新版 WebServer 以自身为 subject 同步分发。 */
const ENTRY_URL_EVENT = "webserver/entry-url";
function resolveDesktopSiteUrl(ctx, origin) {
	if (typeof ctx.connection?.authenticatedUrl === "function") return ctx.connection.authenticatedUrl(origin);
	const entries = [];
	ctx.emit(ctx.webServer, ENTRY_URL_EVENT, origin, entries);
	return entries.find((entry) => entry.open)?.url ?? origin;
}

//#endregion
//#region src/host/plugin/desktop/spawn.ts
function resolveOpenTarget(siteUrl, desktopHost) {
	if (desktopHost) return "desktop";
	return siteUrl.includes("/standalone-ai/") ? "standalone" : "web";
}
function createDesktopSpawn(deps) {
	const { ctx, getHandlePetRoute, log, reportDownload, thumbUserRoot, getHasDesktopPet, desktopPetList, getTrayOn } = deps;
	let desktopModeEverActive = false;
	let helper;
	let startRetryTimer;
	let electronEnsure;
	let disposed = false;
	let displayWarned = false;
	let noDesktopSkipped = false;
	let portWaitAttempts = 0;
	const inProcessHost = process.env.DSH_PET_IN_PROCESS === "1";
	const launchHelper = (electronPath) => {
		if (inProcessHost) return;
		if (helper || disposed) return;
		if (!getHasDesktopPet() && !(desktopModeEverActive && getTrayOn())) return;
		const port = typeof ctx.webServer?.port === "number" ? ctx.webServer.port : 0;
		if (!port || port <= 0) {
			portWaitAttempts += 1;
			if (portWaitAttempts === 1) log.info(`[dsh-pet] webServer のポートがまだ起動していません（port=${String(port)}）。500ms ごとにデスクトップ Helper の起動を再試行します`);
			else if (portWaitAttempts % 20 === 0) log.warn(`[dsh-pet] webServer のポートを ${portWaitAttempts * 500 / 1e3}s 待っても起動しません（port=${String(port)}）。デスクトップ Helper はまだ起動していません`);
			if (!startRetryTimer) {
				startRetryTimer = setTimeout(() => {
					startRetryTimer = void 0;
					launchHelper(electronPath);
				}, 500);
				startRetryTimer.unref?.();
			}
			return;
		}
		portWaitAttempts = 0;
		let origin = `http://127.0.0.1:${port}`;
		try {
			origin = ctx.webServer.getOrigin();
		} catch {}
		const siteUrl = resolveDesktopSiteUrl(ctx, origin);
		const configUrl = `${origin}${ROUTE_SEGMENT}/config`;
		helper = new HelperProcess({
			electronPath,
			env: {
				DSH_PET_CONFIG_URL: configUrl,
				DSH_PET_SITE_URL: siteUrl,
				DSH_PET_OPEN_TARGET: resolveOpenTarget(siteUrl, isDesktopHost()),
				DSH_PET_SCALE: "1",
				DSH_PET_BRIDGE: "1",
				DSH_PET_PETS: JSON.stringify(desktopPetList())
			},
			bridgeHandler: async (req) => {
				const result = await getHandlePetRoute()(req.url ?? "/", req.method ?? "GET", req.body);
				return toBridgeResponse(req.id, result);
			}
		}, log);
		try {
			helper.start();
			desktopModeEverActive = true;
			log.info(`dsh-pet desktop helper started (config: ${configUrl})`);
		} catch (e) {
			log.warn(`dsh-pet desktop helper start failed: ${e instanceof Error ? e.message : String(e)}`);
			helper = void 0;
		}
	};
	const startHelper = () => {
		if (inProcessHost) return;
		if (helper || electronEnsure || disposed) return;
		if (!getHasDesktopPet() && !(desktopModeEverActive && getTrayOn())) {
			if (!noDesktopSkipped) {
				noDesktopSkipped = true;
				log.info(`[dsh-pet] デスクトップペットがいない（display がすべて web/none）ため、トレイを残す必要もありません（tray=${getTrayOn()}）。デスクトップ Helper の起動をスキップしました`);
			}
			return;
		}
		if (!hasGraphicalDisplay()) {
			if (!displayWarned) {
				displayWarned = true;
				log.warn("[dsh-pet] グラフィカルな表示環境が検出できません（DISPLAY/WAYLAND_DISPLAY がどちらも未設定）。デスクトップペットはスキップしました。ブラウザー内のペットは通常どおり利用できます。サーバーでデスクトップモードを有効にするには、Xvfb を設定して DSH_PET_DESKTOP_FORCE=1 を指定してください。");
			}
			return;
		}
		const found = resolveElectronPath();
		if (found) {
			launchHelper(found);
			return;
		}
		log.warn(`[dsh-pet] Electron の実行ファイルが見つかりません：DSH_HOME=${dshHomeDir()}、検索パス=${defaultElectronExe()}、DSH_PET_ELECTRON_PATH=${process.env.DSH_PET_ELECTRON_PATH ?? "（未設定）"}`);
		log.warn(`[dsh-pet] Electron を ${defaultElectronExe()} にダウンロードしています...`);
		electronEnsure = ensureElectronDownload({
			onLog: ({ text, level, done }) => reportDownload(text, level === "warn" ? "error" : done ? "success" : "working", done),
			logger: log
		}).then((path) => {
			if (path) launchHelper(path);
			else log.warn("[dsh-pet] Electron download failed; desktop pet unavailable. Set DSH_PET_ELECTRON_PATH and restart, or retry later.");
		}).finally(() => {
			electronEnsure = void 0;
		});
	};
	const stopHelper = (reason = "settings-change") => {
		if (startRetryTimer) {
			clearTimeout(startRetryTimer);
			startRetryTimer = void 0;
		}
		helper?.stop(reason);
		helper = void 0;
	};
	const stopHelperAndWait = async (reason) => {
		if (startRetryTimer) {
			clearTimeout(startRetryTimer);
			startRetryTimer = void 0;
		}
		const old = helper;
		helper = void 0;
		await old?.stopAndWait(reason);
	};
	const animSubdirFor = (ext) => ext === ".mov" ? "mov" : "webm";
	const assetRootFor = (ext) => join(PACKAGE_ROOT, "assets", animSubdirFor(ext));
	const userRootFor = (ext) => join(thumbUserRoot, animSubdirFor(ext));
	const markDisposed = () => {
		disposed = true;
	};
	return {
		startHelper,
		stopHelper,
		stopHelperAndWait,
		markDisposed,
		assetRootFor,
		userRootFor
	};
}

//#endregion
//#region src/host/plugin/desktop/sync.ts
function createDesktopSync(deps) {
	const { log, logDesktopDecision, desktopPetList, startHelper, stopHelperAndWait } = deps;
	/** 同进程内跑 helper（打包应用）：没有子进程可重启，只能让 helper 自己重建窗口。 */
	const inProcessHost = process.env.DSH_PET_IN_PROCESS === "1";
	let desktopSyncQueue = Promise.resolve();
	const restartDesktop = () => {
		desktopSyncQueue = desktopSyncQueue.then(async () => {
			logDesktopDecision();
			if (inProcessHost) {
				process.env.DSH_PET_PETS = JSON.stringify(desktopPetList());
				await globalThis.__dshPetRebuildUi?.();
				return;
			}
			await stopHelperAndWait("desktop-config-change");
			startHelper();
		}).catch((e) => {
			log.warn(`[dsh-pet] デスクトップ Helper の再起動に失敗しました：${e instanceof Error ? e.message : String(e)}`);
		});
		return desktopSyncQueue;
	};
	return { requestRestart: restartDesktop };
}

//#endregion
//#region src/host/plugin/desktop-helper.ts
function createDesktopHelper(deps) {
	const pets = createDesktopPets(deps);
	const spawn$1 = createDesktopSpawn({
		...deps,
		...pets
	});
	const sync = createDesktopSync({
		...deps,
		...pets,
		...spawn$1
	});
	return {
		startHelper: spawn$1.startHelper,
		stopHelper: spawn$1.stopHelper,
		stopHelperAndWait: spawn$1.stopHelperAndWait,
		requestRestart: sync.requestRestart,
		assetRootFor: spawn$1.assetRootFor,
		userRootFor: spawn$1.userRootFor,
		markDisposed: spawn$1.markDisposed
	};
}

//#endregion
//#region src/host/plugin/balance-poll.ts
function createBalancePoll(deps) {
	const { ctx, configPaths, getActivePetId, log, state, standaloneAiBalance } = deps;
	/** 当前生效宠物列表：成品配置拍平（合并器已保证 id 唯一、字段填满），命令与桌面模式共用。 */
	const effectivePetList = () => flattenPetList(readAllConfig(configPaths));
	/** 余额刷新周期（秒）：成品 main 条目的 eventsRefreshSec.balance（合并器已填默认；非法兜底 1800） */
	const balancePeriodSec = (cfg) => {
		const ers = cfg.main?.eventsRefreshSec;
		return clampPeriodSec(ers?.balance, 1800);
	};
	/** 配置里指定的余额服务商；空串 = 跟随当前对话服务商（也是没配过这个字段时的取值）。
	*  配置读不出来时同样按「跟随」处理：余额本身不该因为读配置失败而报成 fetch-error。 */
	const configuredBalanceProvider = () => {
		try {
			const value = readAllConfig(configPaths).main?.balanceProvider;
			return typeof value === "string" ? value.trim() : "";
		} catch {
			return "";
		}
	};
	/** 碎碎念周期（秒）：该宠物所属条目的 eventsRefreshSec.whisper（合并器已填默认；非法兜底 300）。
	*  收已解析的条目配置：唯一调用方是周期调度，它的 petId 就是从同一份 cfg 拍平出来的。 */
	const whisperPeriodSec = (conf) => {
		const ers = conf.eventsRefreshSec;
		return clampPeriodSec(ers?.whisper, 300);
	};
	/**
	* 账号服务要求的调用方身份（`AccountClientMetadata`）：只影响请求来源标识与服务端本地化文案，
	* 不参与余额数值与币种。version 读自身 package.json（读不到回落 '0.0.0'）；locale 固定 zh-CN。
	*/
	const accountClientMetadata = () => {
		let version = "0.0.0";
		try {
			const raw = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));
			if (typeof raw.version === "string" && raw.version.length > 0) version = raw.version;
		} catch {}
		return {
			version,
			locale: "zh-CN",
			timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60
		};
	};
	/**
	* 刷新余额并写入轮询状态：host 侧唯一的余额查询点，两端从 /state 读同一份结果。
	* 失败也写进状态（reason 区分 unsupported / credential-missing / fetch-error）：余额不可用要弹
	* 文字说明，不能静默；意外异常同样落成 fetch-error。
	*
	* @param manual - 这次刷新是否由用户触发（/balance 命令、桌面「查看余额」菜单）；标记随数据写进
	*   叶子，前端据此决定余额不可用时是否必弹文字说明（周期刷新只在原因变化时弹一次）。
	* @param petId - 这次刷新「给谁看」（右键菜单点的那只）。缺省 = 不写归属，
	*   所有开了余额的宠物都照常显示；周期刷新与 /balance 命令都走这条。
	* @param providerOverride - 本次改用这一家服务商（右键「查询列表」点的那一家）：只覆盖这一次，
	*   不写配置、不影响之后的周期刷新；缺省或空串仍按配置 → 跟随当前对话服务商。
	*/
	const refreshBalance = async (manual = false, petId, providerOverride) => {
		log.info(`[dsh-pet] 残高の更新を開始（${manual ? "手動" : "定期"}${petId === void 0 ? "" : " pet=" + petId}）`);
		const mark = (v) => ({
			...v,
			...manual ? { manual: true } : {},
			...petId === void 0 ? {} : { petId }
		});
		try {
			const standalone = standaloneAiBalance();
			const follow = standalone?.provider || ctx.agentDefaultModel.currentSelection().provider;
			const picked = (providerOverride ?? "").trim();
			const provider = picked !== "" ? picked : configuredBalanceProvider() || follow;
			const auth = provider === follow ? standalone : standaloneAiBalance(provider);
			const result = await queryBalance(
				provider,
				async (ref) => {
					if (auth?.apiKey) return auth.apiKey;
					const rc = await ctx.credentials.resolve(credentialRef(ref));
					return rc?.value;
				},
				// `deepseek-account`（免费额度 / 平台登录）没有 API Key：它的凭证是 DSH 账号服务
				// 持有的授权记录，只能经 getBalance 查询。账号服务是可选服务（软取，不放进 inject）
				// ——没装账号插件时它不在场，此时该路由报 credential-missing 而不是崩。
				async () => {
					const account = ctx.get("deepseekAccount", false);
					if (!account) return void 0;
					return account.getBalance(accountClientMetadata());
				}
);
			state.writeSection("balance", mark(result));
			if (result.ok) log.info(`[dsh-pet] 残高の更新に成功 provider=${result.provider}（${result.shape}）`);
			else log.warn(`[dsh-pet] 残高の更新に失敗 provider=${result.provider} reason=${result.reason}` + (result.message ? " " + result.message : ""));
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			state.writeSection("balance", mark({
				ok: false,
				provider: "unknown",
				reason: "fetch-error",
				message
			}));
			log.warn("[dsh-pet] 残高の更新で例外が発生しました：" + message);
		}
	};
	/** 当前交互桌宠 id：/pet 已选且仍存在 → 该宠物；未选/已失效 → 有效宠物列表第一只（进程内，重启回默认） */
	const resolveActivePetId = () => {
		try {
			const eff = effectivePetList();
			if (eff.length === 0) return "";
			if (getActivePetId() && eff.some((p) => String(p.id) === getActivePetId())) return getActivePetId();
			return String(eff[0].id);
		} catch {
			return getActivePetId();
		}
	};
	/** 宠物的显示名（name，缺失回落 id）——命令文案用 */
	const petDisplayName = (pet) => {
		const n = String(pet.name ?? "").trim();
		return n || String(pet.id ?? "");
	};
	return {
		effectivePetList,
		balancePeriodSec,
		whisperPeriodSec,
		refreshBalance,
		resolveActivePetId,
		petDisplayName
	};
}

//#endregion
//#region src/host/chat-action.ts
function chatActionNames(animations) {
	const a = animations && typeof animations === "object" ? animations : {};
	if (!Array.isArray(a.categories)) return [];
	const out = [];
	for (const category of a.categories) {
		if (!category || typeof category !== "object") continue;
		const actions = category.actions;
		if (!Array.isArray(actions)) continue;
		for (const name$1 of actions) {
			if (typeof name$1 !== "string" || name$1 === "") continue;
			if (!out.includes(name$1)) out.push(name$1);
		}
	}
	return out;
}
function actionInstruction(names) {
	return "\n\n[动作] 返信の最後に、ユーザーに見せるアクションを 1 つだけ選んで行ってもかまいません。次の一覧から今の文脈にいちばん合うものを選んでください：\n" + names.map((name$1) => "- " + name$1).join("\n") + "\n選んだら返信の最後に改行して [动作:名称] と書きます（名称はそのままコピー）。合うものがなければ、このタグは一切書かないでください。";
}
function extractChatAction(text, names) {
	const tag = /\[动作[:：]\s*([^\]\n]+?)\s*\]/g;
	let action;
	let tagged = false;
	const cleaned = text.replace(tag, (_tag, raw) => {
		tagged = true;
		const name$1 = raw.trim();
		if (action === void 0 && names.includes(name$1)) action = name$1;
		return "";
	});
	if (!tagged) return { text };
	const body = cleaned.replace(/[ \t]+$/gm, "").replace(/\n{2,}/g, "\n").trim();
	return action === void 0 ? { text: body } : {
		text: body,
		action
	};
}

//#endregion
//#region src/host/llm-call.ts
const PET_CALL_IDENTITY = "dsh-pet";
const PET_WHISPER_PURPOSE = "pet-whisper";
const PET_CHAT_PURPOSE = "pet-chat";
function noTextReason(finish) {
	const { kind, failure } = finish ?? {};
	if (kind === "aborted") return "生成がキャンセルされました";
	if (kind === "max-tokens") return "出力が上限に達し、本文が生成されませんでした";
	if (kind !== "error") return "モデルからテキストが返りませんでした";
	const { message, code } = failure ?? {};
	if (typeof message === "string" && message.trim() !== "") return message;
	if (typeof code === "string" && code.trim() !== "") return code;
	return "失敗理由が提供されていません";
}

//#endregion
//#region src/host/llm-reasoning.ts
async function selectReasoningEffort(ctx, provider, model) {
	const llm = ctx.llm;
	if (!llm || typeof llm.resolveModelInfo !== "function") return void 0;
	try {
		const efforts = (await llm.resolveModelInfo(provider, model))?.reasoning?.efforts;
		if (!efforts || efforts.length === 0) return void 0;
		return efforts.find((effort) => effort.id === "off")?.id ?? efforts[0]?.id;
	} catch {
		return void 0;
	}
}

//#endregion
//#region src/host/model-selection.ts
function configuredModel(conf, key) {
	const raw = conf?.[key];
	if (!raw || typeof raw !== "object") return void 0;
	const m = raw;
	if (typeof m.provider !== "string" || typeof m.model !== "string") return void 0;
	const provider = m.provider.trim();
	const model = m.model.trim();
	return provider && model ? {
		provider,
		model
	} : void 0;
}
function currentModel(ctx) {
	try {
		const sel = ctx.agentDefaultModel?.currentSelection();
		return sel?.provider && sel?.model ? {
			provider: sel.provider,
			model: sel.model
		} : void 0;
	} catch {
		return void 0;
	}
}
function modelCandidates(ctx, preferred) {
	const out = [];
	const push = (m) => {
		if (!m) return;
		if (out.some((x) => x.provider === m.provider && x.model === m.model)) return;
		out.push(m);
	};
	push(preferred);
	push(currentModel(ctx));
	return out;
}
function modelLabel(m) {
	return m.provider + "/" + m.model;
}

//#endregion
//#region src/host/time-context/constants.ts
/**
* 時間帯の対応表：[開始時刻, 時間帯] を遅い時刻から順に並べます。現在時刻以下の最初の区分を採用します。
* 開始時刻を含む 0–23 時の全区分（重複なし）：深夜 0–4、早朝 5–6、朝 7–8、午前 9–10、昼 11–12、
* 午後 13–16、夕方 17–18、夜 19–22、深夜 23。
*/
const SLOTS = [
	[23, "深夜"],
	[19, "夜"],
	[17, "夕方"],
	[13, "午後"],
	[11, "昼"],
	[9, "午前"],
	[7, "朝"],
	[5, "早朝"],
	[0, "深夜"]
];
const WEEKDAYS = [
	"日曜日",
	"月曜日",
	"火曜日",
	"水曜日",
	"木曜日",
	"金曜日",
	"土曜日"
];
const DAY_MS$1 = 864e5;
const DEFAULT_AHEAD = 3;
const DEFAULT_SPAN = 1;
const DEFAULT_AFTER = 3;
const SEASON_AHEAD = 3;
const SEASON_ENDING_AHEAD = 3;
const SEASON_AFTER = 3;
function pad2(n) {
	return String(n).padStart(2, "0");
}
function timeSlotOf(hour) {
	for (const [start, slot] of SLOTS) if (hour >= start) return slot;
	return "深夜";
}
function dayKindOf(day) {
	return day === 0 || day === 6 ? "週末" : "平日";
}

//#endregion
//#region src/host/time-context/entries.ts
/**
* 並び順＝優先度（先頭ほど優先）。1 日に返す句は 1 つなので、複数の行事・休暇の窓が重なったときは
* 配列で先にあるものが話します。優先度を変えたいときは行の順番を入れ替えるだけです。
* 基本の窓は ahead / span / after の既定値 3 / 1 / 3。
*/
const PRIORITY = [
	{
		kind: "solar",
		key: "12-31",
		name: "大晦日",
		ahead: 1,
		after: 0
	},
	{
		kind: "solar",
		key: "1-1",
		name: "お正月",
		spoken: "元日",
		span: 3,
		after: 3
	},
	{
		kind: "nth",
		month: 1,
		weekday: 1,
		nth: 2,
		name: "成人の日",
		after: 0
	},
	{
		kind: "solar",
		key: "2-3",
		name: "節分",
		after: 0
	},
	{
		kind: "solar",
		key: "2-11",
		name: "建国記念の日",
		after: 0
	},
	{
		kind: "solar",
		key: "2-14",
		name: "バレンタインデー",
		after: 0
	},
	{
		kind: "solar",
		key: "2-23",
		name: "天皇誕生日",
		after: 0
	},
	{
		kind: "solar",
		key: "3-3",
		name: "ひな祭り",
		after: 0
	},
	{
		kind: "solar",
		key: "3-14",
		name: "ホワイトデー",
		after: 0
	},
	{
		kind: "solar",
		key: "3-20",
		name: "春分の日",
		after: 0
	},
	{
		kind: "solar",
		key: "4-1",
		name: "エイプリルフール",
		after: 0
	},
	{
		kind: "solar",
		key: "4-29",
		name: "昭和の日",
		after: 0
	},
	{
		kind: "solar",
		key: "5-3",
		name: "憲法記念日",
		after: 0
	},
	{
		kind: "solar",
		key: "5-4",
		name: "みどりの日",
		after: 0
	},
	{
		kind: "solar",
		key: "5-5",
		name: "こどもの日",
		after: 0
	},
	{
		kind: "nth",
		month: 5,
		weekday: 0,
		nth: 2,
		name: "母の日",
		after: 0
	},
	{
		kind: "nth",
		month: 6,
		weekday: 0,
		nth: 3,
		name: "父の日",
		after: 0
	},
	{
		kind: "solar",
		key: "7-7",
		name: "七夕",
		after: 0
	},
	{
		kind: "nth",
		month: 7,
		weekday: 1,
		nth: 3,
		name: "海の日",
		after: 0
	},
	{
		kind: "solar",
		key: "8-11",
		name: "山の日",
		after: 0
	},
	{
		kind: "solar",
		key: "8-13",
		name: "お盆",
		span: 4,
		after: 1
	},
	{
		kind: "nth",
		month: 9,
		weekday: 1,
		nth: 3,
		name: "敬老の日",
		after: 0
	},
	{
		kind: "solar",
		key: "9-23",
		name: "秋分の日",
		after: 0
	},
	{
		kind: "lunar",
		key: "8-15",
		name: "十五夜",
		spoken: "中秋の名月",
		after: 2
	},
	{
		kind: "nth",
		month: 10,
		weekday: 1,
		nth: 2,
		name: "スポーツの日",
		after: 0
	},
	{
		kind: "solar",
		key: "10-31",
		name: "ハロウィン",
		after: 0
	},
	{
		kind: "solar",
		key: "11-3",
		name: "文化の日",
		after: 0
	},
	{
		kind: "solar",
		key: "11-15",
		name: "七五三",
		after: 0
	},
	{
		kind: "solar",
		key: "11-23",
		name: "勤労感謝の日"
	},
	{
		kind: "solar",
		key: "12-24",
		name: "クリスマスイブ",
		after: 0
	},
	{
		kind: "solar",
		key: "12-25",
		name: "クリスマス",
		after: 2
	},
	{
		kind: "season",
		from: "3-25",
		to: "4-6",
		name: "春休み"
	},
	{
		kind: "season",
		from: "7-21",
		to: "8-31",
		name: "夏休み"
	},
	{
		kind: "season",
		from: "12-24",
		to: "1-7",
		name: "冬休み"
	}
];
const SOLAR_INDEX = new Map();
const LUNAR_INDEX = new Map();
const NTH_ENTRIES = [];
const SEASON_ENTRIES = [];
let LUNAR_EVE;
PRIORITY.forEach((entry, priority) => {
	if (entry.kind === "nth") NTH_ENTRIES.push({
		entry,
		priority,
		month: entry.month,
		weekday: entry.weekday,
		nth: entry.nth
	});
	else if (entry.kind === "season") SEASON_ENTRIES.push({
		entry,
		priority,
		from: entry.from,
		to: entry.to
	});
	else if (entry.kind === "solar") SOLAR_INDEX.set(entry.key, {
		entry,
		priority
	});
	else if (entry.kind === "lunar") LUNAR_INDEX.set(entry.key, {
		entry,
		priority
	});
	else LUNAR_EVE = {
		entry,
		priority
	};
});
const seasonPriorityOffset = SEASON_ENTRIES.length > 0 ? 1 : 0;
if (seasonPriorityOffset > 0) {
	for (const item of SEASON_ENTRIES) item.priority = PRIORITY.length + item.priority;
	for (const item of NTH_ENTRIES) item.priority += seasonPriorityOffset;
	for (const item of SOLAR_INDEX.values()) item.priority += seasonPriorityOffset;
	for (const item of LUNAR_INDEX.values()) item.priority += seasonPriorityOffset;
	if (LUNAR_EVE) LUNAR_EVE.priority += seasonPriorityOffset;
}
/** エントリ内で最も長い先行日数と振り返り日数（長期休み 15 日＋余韻 3 日）から走査窓を決めます。 */
const HOLIDAY_ENTRIES = PRIORITY.filter((e) => e.kind !== "season");
const MAX_AHEAD = Math.max(...HOLIDAY_ENTRIES.map((e) => e.ahead ?? DEFAULT_AHEAD));
const MAX_LOOKBACK = Math.max(...HOLIDAY_ENTRIES.map((e) => (e.span ?? DEFAULT_SPAN) - 1 + (e.after ?? DEFAULT_AFTER)));

//#endregion
//#region src/host/time-context/lunar.ts
/** ICU の中国暦フォーマッタ。null = この環境では利用不可と判定済み（再試行せず、例外も投げません）。 */
let lunarFormatter;
/**
* ICU の旧暦フォーマッタを取得します。Intl は該当カレンダーがない場合でも例外を投げずに
* 黙ってグレゴリオ暦へフォールバックするため、resolvedOptions().calendar が 'chinese' であることを確認し、
* そうでなければ利用不可として扱います。
*/
function getLunarFormatter() {
	if (lunarFormatter === null) return void 0;
	if (!lunarFormatter) {
		const fmt = new Intl.DateTimeFormat("en-u-ca-chinese", {
			month: "numeric",
			day: "numeric",
			year: "numeric"
		});
		lunarFormatter = fmt.resolvedOptions().calendar === "chinese" ? fmt : null;
	}
	return lunarFormatter ?? void 0;
}
function dayOfYear(date) {
	return (Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(date.getFullYear(), 0, 1)) / DAY_MS$1;
}
function dayOfYearOf(year, monthDay) {
	const [month, day] = monthDay.split("-").map(Number);
	return (Date.UTC(year, (month ?? 1) - 1, day ?? 1) - Date.UTC(year, 0, 1)) / DAY_MS$1;
}
/** 指定した年月の第 n 曜日に当たる日（1 始まり、存在しなければ undefined）。 */
function nthWeekdayDate(year, month, weekday, nth) {
	const firstWeekday = new Date(year, month - 1, 1).getDay();
	const day = 1 + (weekday - firstWeekday + 7) % 7 + (nth - 1) * 7;
	const daysInMonth = new Date(year, month, 0).getDate();
	return day <= daysInMonth ? day : void 0;
}
/**
* グレゴリオ暦の日付 → 旧暦の月日。
*
* 既知の精度限界（評価済み・許容）：朔の時刻が UTC+8 の真夜中に近いと ICU が旧暦の朔日を 1 日ずらす
* ことがあります。2025–2060 の 445 か月の起点のうち 2 件（2027-02-06 は真夜中まで 8 分、2030-02-03 は 5 分）で
* ずれ、その 2 年は旧正月と元宵節が 1 日ずれます。2027 年は香港天文台の公式表と照合済みです。
* 完全に正確にするには本関数の実装だけを差し替えればよく（ライブラリ交換や補正表追加）、下流のロジックは不要です。
* @returns 旧暦の月日（閏月は month が負）。旧暦非対応、月日を取得できない、旧暦年とグレゴリオ暦年が
*   一致しない（自己整合チェック：旧暦年は当年か前年のみ。ICU が退化してグレゴリオ暦を返した場合を弾く）→ undefined。
*/
function lunarPartsOf(date) {
	const fmt = getLunarFormatter();
	if (!fmt) return void 0;
	const parts = fmt.formatToParts(date);
	const pick = (type) => parts.find((p) => p.type === type)?.value;
	const rawMonth = pick("month");
	const rawDay = pick("day");
	const rawYear = pick("relatedYear") ?? pick("year");
	if (!rawMonth || !rawDay || !rawYear) return void 0;
	const month = Number.parseInt(rawMonth, 10);
	const day = Number.parseInt(rawDay, 10);
	const year = Number.parseInt(rawYear, 10);
	if (!Number.isFinite(month) || !Number.isFinite(day) || !Number.isFinite(year)) return void 0;
	const gregorianYear = date.getFullYear();
	if (year !== gregorianYear && year !== gregorianYear - 1) return void 0;
	return {
		month: /bis/i.test(rawMonth) ? -month : month,
		day
	};
}
/** 当日が旧暦の大みそか（臘月の最終日：翌日が旧暦の 1 月 1 日なら成立、29 日でも 30 日でも可）かどうか。 */
function isLunarEve(date) {
	const today = lunarPartsOf(date);
	if (!today || today.month !== 12) return false;
	const next = lunarPartsOf(new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1));
	return Boolean(next && next.month === 1 && next.day === 1);
}
function seasonRangeOf(year, fromMd, toMd, today) {
	const fromDoy = dayOfYearOf(year, fromMd);
	const toDoy = dayOfYearOf(year, toMd);
	if (fromDoy <= toDoy) return {
		from: fromDoy,
		to: toDoy
	};
	const daysInYear = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / DAY_MS$1;
	if (today >= fromDoy) return {
		from: fromDoy,
		to: daysInYear + dayOfYearOf(year + 1, toMd)
	};
	const prevYearDays = (Date.UTC(year, 0, 1) - Date.UTC(year - 1, 0, 1)) / DAY_MS$1;
	return {
		from: dayOfYearOf(year - 1, fromMd) - prevYearDays,
		to: toDoy
	};
}
function entriesAt(date) {
	const out = [];
	const year = date.getFullYear();
	const month = date.getMonth() + 1;
	const solar = SOLAR_INDEX.get(month + "-" + date.getDate());
	if (solar) out.push(solar);
	for (const entry of NTH_ENTRIES) {
		if (entry.month !== month) continue;
		if (nthWeekdayDate(year, month, entry.weekday, entry.nth) === date.getDate()) out.push({
			entry: entry.entry,
			priority: entry.priority
		});
	}
	const lunar = lunarPartsOf(date);
	if (lunar && lunar.month > 0) {
		const hit = LUNAR_INDEX.get(lunar.month + "-" + lunar.day);
		if (hit) out.push(hit);
	}
	if (LUNAR_EVE && isLunarEve(date)) out.push(LUNAR_EVE);
	return out;
}

//#endregion
//#region src/host/time-context/context.ts
/**
* 行事の段階に応じた言い回し。
* @param entry - 行事エントリ。name / spoken / span が言い回しと既定の窓を決めます。
* @param delta - 行事開始日からの差日数：正ならその日数後の開始、0 は当日、負なら期間中または終了後。
*/
function phraseOf(entry, delta) {
	const span = entry.span ?? DEFAULT_SPAN;
	if (delta > 0) return delta === 1 ? "明日は" + entry.name : "もうすぐ" + entry.name;
	if (delta === 0) return "今日は" + (entry.spoken ?? entry.name);
	const daysIn = -delta;
	if (daysIn < span) return span - daysIn === 1 ? "今日は" + entry.name + "の最終日" : "まだ" + entry.name + "が続いています";
	const rest = daysIn - span;
	return rest <= 1 ? entry.name + "は終わったばかり" : entry.name + "もあっという間でした";
}
/**
* エントリ → 候補の句（自身の窓の外なら undefined）。
* @param ranked - 並び替え済みエントリ。priority が小さいほど先に候補になります。
* @param delta - 行事開始日からの差日数。
*/
function candidateOf(ranked, delta) {
	const { entry, priority } = ranked;
	const ahead = entry.ahead ?? DEFAULT_AHEAD;
	const span = entry.span ?? DEFAULT_SPAN;
	const after = entry.after ?? DEFAULT_AFTER;
	const daysIn = -delta;
	if (delta > 0) {
		if (delta > ahead) return void 0;
	} else if (delta < 0) {
		if (daysIn >= span + after) return void 0;
	}
	return {
		clause: phraseOf(entry, delta),
		priority
	};
}
/** 期間エントリ → 候補の句（窓の外なら undefined）。 */
function seasonCandidateOf(date) {
	const year = date.getFullYear();
	const today = dayOfYear(date);
	for (const ranked of SEASON_ENTRIES) {
		const { entry, priority, from: fromMd, to: toMd } = ranked;
		const name$1 = entry.name;
		const { from, to } = seasonRangeOf(year, fromMd, toMd, today);
		if (today < from) {
			const ahead = from - today;
			if (ahead > SEASON_AHEAD) continue;
			return {
				clause: ahead === 1 ? "明日から" + name$1 : "もうすぐ" + name$1,
				priority
			};
		}
		if (today <= to) {
			if (today === from) return {
				clause: name$1 + "が始まりました",
				priority
			};
			if (to - today < SEASON_ENDING_AHEAD) return {
				clause: name$1 + "も残りわずかです",
				priority
			};
			return {
				clause: name$1 + "の真っ最中です",
				priority
			};
		}
		const rest = today - to - 1;
		if (rest < SEASON_AFTER) return {
			clause: rest <= 1 ? name$1 + "が終わったところ" : name$1 + "もあっという間でした",
			priority
		};
	}
	return void 0;
}
/**
* 行事の句：窓内の毎日を数え上げて該当エントリの段階と言い回しを求め、優先度が最小（配列で先頭）のものを選びます。
* @returns 例「今日は元日」「もうすぐクリスマス」「まだお正月が続いています」「夏休みの真っ最中です」。該当なしは ''。
*/
function holidayClauseOf(date) {
	let best;
	const keep = (candidate) => {
		if (candidate && (!best || candidate.priority < best.priority)) best = candidate;
	};
	for (let delta = -MAX_LOOKBACK; delta <= MAX_AHEAD; delta++) {
		const day = new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta);
		for (const ranked of entriesAt(day)) keep(candidateOf(ranked, delta));
	}
	keep(seasonCandidateOf(date));
	return best ? best.clause : "";
}
function festivalOf(date) {
	return Number.isNaN(date.getTime()) ? "" : holidayClauseOf(date);
}
/** 数値を口語に：整数は小数点なし、非整数は小数 1 桁。 */
function numText(value) {
	return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
/**
* 場所の表現：都道府県 + 市。
*
* 都道府県と市が互いを含む場合は片方だけ残し、ラテン文字の地名は空白で区切ります。
* 組み立てはプロンプト側に任せ、ホストの /environment は 2 つの生データだけを返します。
*
* @param region - 都道府県。空文字または省略ならこの部分なし。
* @param city - 市。空文字または省略なら居場所不明。
* @returns 表示用の場所。都市が不明なら undefined。
*/
function placeTextOf(region, city) {
	if (city === void 0 || city === "") return void 0;
	if (region === void 0 || region === "" || region === city) return city;
	if (region.includes(city)) return region;
	if (city.includes(region)) return city;
	return /[\u3040-\u30ff\u4e00-\u9faf]$/u.test(region) ? region + city : region + " " + city;
}
/** 天気の句：データがあれば口語 1 文、なければ「推測しない」旨を添えます。 */
function weatherClauseOf(weather) {
	if (weather === void 0) return "外の天気は今回取得できなかったので、聞かれたら分からないと答え、推測で話さないでください";
	return "外は" + weather.summary + "、気温 " + numText(weather.temperatureC) + "°C、体感 " + numText(weather.apparentC) + "°C、湿度 " + numText(weather.humidityPercent) + "%、風速 " + numText(weather.windKph) + " km/h";
}
function timeContextOf(date, env) {
	if (Number.isNaN(date.getTime())) return "";
	const day = date.getDay();
	const hour = date.getHours();
	const holiday = holidayClauseOf(date);
	const placeName = placeTextOf(env?.region, env?.city);
	const place = placeName === void 0 ? "" : "あなたは" + placeName + "にいる（ネットワークからのおおまかな推定なので、正確とは限らない）。";
	const weather = env === void 0 ? "" : "、" + weatherClauseOf(env.weather);
	return "【現在】" + place + "今は" + date.getFullYear() + "年" + (date.getMonth() + 1) + "月" + date.getDate() + "日" + (WEEKDAYS[day] ?? "曜日不明") + " " + pad2(hour) + ":" + pad2(date.getMinutes()) + "、" + timeSlotOf(hour) + "、" + dayKindOf(day) + (holiday ? "、" + holiday : "") + weather + "。これはあくまで背景情報です。わざわざ時刻を告げたり、毎回行事" + (env === void 0 ? "" : "や天気") + "に触れたりする必要はありません。ふだんは自然に話し、本当にぴったりなときだけ何気なく一言添えてください。";
}
function historyStampOf(ts, now) {
	const at = new Date(ts);
	if (Number.isNaN(at.getTime()) || Number.isNaN(now.getTime())) return "";
	const date = (at.getFullYear() === now.getFullYear() ? "" : at.getFullYear() + "年") + (at.getMonth() + 1) + "月" + at.getDate() + "日";
	return date + " " + pad2(at.getHours()) + ":" + pad2(at.getMinutes());
}

//#endregion
//#region src/host/chat.ts
const CHAT_TIMEOUT_MS = 6e4;
/** 履歴メッセージに時刻接頭辞を付けるしきい値（ms）：30 分以内の連続会話には付けず、毎回のトークン増を避けます。 */
const HISTORY_STAMP_GAP_MS = 30 * 60 * 1e3;
/**
* user 履歴メッセージの本文：現在との差がしきい値を超えるとき、前に `[10月31日 22:53]` を付けます。
*
* user だけに付けます：同じターンの user / assistant は同じ ts を共有するので 1 つで足ります。assistant に付けると
* モデルが自分の話し方のフォーマットとして真似します（実際に `[11:54]` で始まる返信が起きました）。
* しきい値内の連続会話には接頭辞を付けません（普通の雑談が毎句タイムスタンプ付きになってしまうため）。
*
* @param message - 履歴メッセージ（ts 付き）。
* @param nowMs - 今回の生成時刻（ms）。履歴全体で 1 つを共有し、項目ごとに時計を読んで時刻がずれるのを防ぎます。
* @returns 接頭辞が必要なら `[時:分] 原文`、不要ならそのまま `content`。
*/
function userHistoryTextOf(message, nowMs) {
	if (!Number.isFinite(message.ts)) return message.content;
	if (!(nowMs - message.ts > HISTORY_STAMP_GAP_MS)) return message.content;
	const stamp = historyStampOf(message.ts, new Date(nowMs));
	return stamp === "" ? message.content : "[" + stamp + "] " + message.content;
}
/**
* 履歴に戻す画像／アクションタグ（`[动作:名称]` と `[图:名称]`、各 1 行、順番は固定）。
*
* 記憶には名前だけを保存し、本文内のタグは保存前に剥がしています。戻さないと、モデルは前のターンでどの画像を添え、
* どのアクションを演じたか分からず、ユーザーが「別のやつ」と言っても何を替えるのか分からず同じものを繰り返したり頓珍漢な回答をします。
* 戻すのは assistant だけ。user の添付参照は従来どおり付けません（古い画像をモデルへ再送しません）。
* 名前が空文字列の場合もあります（記憶ファイルを手で編集した場合）。空なら戻さず、純テキストの履歴は 1 文字も変えません。
*
* @param message - 履歴メッセージ。
* @returns 戻す必要があれば `\n[动作:…]\n[图:…]`、なければ空文字列。
*/
function historyMarkersOf(message) {
	if (message.role !== "assistant") return "";
	const lines = [];
	if (typeof message.action === "string" && message.action !== "") lines.push("[动作:" + message.action + "]");
	if (typeof message.meme === "string" && message.meme !== "") lines.push("[图:" + message.meme + "]");
	return lines.length === 0 ? "" : "\n" + lines.join("\n");
}
/** 画像指示：user 本文の後ろに付けます（回答直前に近く、モデルが守りやすい）。
*  ランダム抽選ではなくモデルに選ばせます。チャットには実際の文脈（ユーザー入力＋履歴）があり、文脈に合わせて選ぶほうが自然です。 */
function imageInstruction(pool) {
	return "\n\n[配图] 返信の最後に、ユーザーに見せるミーム画像を 1 枚だけ添えてもかまいません。次の一覧から今の文脈にいちばん合うものを選んでください：\n" + memeCatalog(pool) + "\n選んだら返信の最後に改行して [图:名称] と書きます（名称はそのままコピー）。合うものがなければ、このタグは一切書かないでください。";
}
async function generateChat(input) {
	const { ctx, system, history, userText, preferred, image } = input;
	const pool = [...input.pool ?? []];
	const actions = [...input.actions ?? []];
	const candidates = modelCandidates(ctx, preferred);
	if (candidates.length === 0) return {
		ok: false,
		reason: "provider-missing",
		message: "現在の会話にモデルが設定されていません"
	};
	const llm = ctx.llm;
	if (!llm || typeof llm.stream !== "function") return {
		ok: false,
		reason: "generate-error",
		message: "LLM サービスを利用できません"
	};
	let last = {
		ok: false,
		reason: "generate-error",
		message: noTextReason(void 0)
	};
	for (const [i, sel] of candidates.entries()) {
		const result = await generateWith$1(ctx, {
			llm,
			sel,
			system,
			history,
			userText,
			pool,
			actions,
			image
		});
		if (result.ok) return result;
		last = result;
		if (i + 1 < candidates.length) defaultLog("warn", `dsh-pet: チャット生成で ${modelLabel(sel)} が失敗（${result.message ?? result.reason}）、${modelLabel(candidates[i + 1])} にフォールバック`);
	}
	return last;
}
/** 確定した provider/model でチャット生成を 1 回実行（失敗は構造化した理由をそのまま返し、握りつぶしません）。 */
async function generateWith$1(ctx, once) {
	const { llm, sel, system, history, userText, pool, actions, image } = once;
	const nowMs = Date.now();
	const historyMessages = history.map((m) => m.role === "user" ? createUserMessage({
		content: [{
			type: "text",
			text: userHistoryTextOf(m, nowMs)
		}],
		source: { kind: "user" }
	}) : createAssistantMessage({
		content: [{
			type: "text",
			text: m.content + historyMarkersOf(m)
		}],
		source: {
			provider: sel.provider,
			model: sel.model
		}
	}));
	const deadline = AbortSignal.timeout(CHAT_TIMEOUT_MS);
	const reasoningEffort = await selectReasoningEffort(ctx, sel.provider, sel.model);
	const wantImage = pool.length > 0;
	const wantAction = actions.length > 0;
	const instruction = (wantImage ? imageInstruction(pool) : "") + (wantAction ? actionInstruction(actions) : "");
	const content = [{
		type: "text",
		text: instruction === "" ? userText : userText + instruction
	}];
	if (image !== void 0) content.push({
		type: "image",
		attachment: image
	});
	const options = {
		provider: sel.provider,
		model: sel.model,
		sessionId: PET_CALL_IDENTITY,
		purpose: PET_CHAT_PURPOSE,
		messages: [...historyMessages, createUserMessage({
			content,
			source: { kind: "user" }
		})],
		system,
		temperature: 1,
		...reasoningEffort === void 0 ? {} : { reasoningEffort: ReasoningEffortId(reasoningEffort) },
		signal: deadline
	};
	const assembler = new BlockAssembler();
	try {
		for await (const chunk of llm.stream(options)) assembler.push(chunk);
	} catch (e) {
		return {
			ok: false,
			reason: "generate-error",
			message: e instanceof Error ? e.message : String(e)
		};
	}
	const text = assembler.blocks().filter((b) => b.type === "text").map((b) => "text" in b ? b.text : "").join("").trim();
	if (!text) return {
		ok: false,
		reason: "generate-error",
		message: noTextReason(assembler.finish)
	};
	if (!wantImage && !wantAction) return {
		ok: true,
		text
	};
	const acted = wantAction ? extractChatAction(text, actions) : { text };
	const picked = wantImage ? extractChatImage(acted.text, pool) : { text: acted.text };
	return {
		ok: true,
		text: picked.text,
		...picked.image ? { image: picked.image } : {},
		...acted.action ? { action: acted.action } : {}
	};
}

//#endregion
//#region src/host/persona.ts
/**
* 履歴時刻の説明：履歴の user メッセージに `[月日 時:分]` の接頭辞が付いているとき追加し、
* その時刻から時間の隔たりを計算できることをモデルに伝えます。
*
* 接頭辞は「会話ログの時刻注記」であり「返信フォーマット」ではないと明言します。接頭辞は user メッセージだけに付けます。
* assistant に付けるとモデルが自分の話し方として真似するためです（返信が `[11:54]` で始まる事例がありました）。
*/
const HISTORY_TIMES_LINE = "【履歴】会話ログでは、ユーザーの発言の前に [月日 時:分] が付いています。これはその発言が起きた時刻です。ログ上の時刻注記にすぎず、あなたの話し方のフォーマットではありません。「どれくらい前か」「何日空いたか」を判断するときはこれを使って計算し、ずいぶん前の発言を今言ったことのように扱わないでください。返信は本文から直接始め、時刻を書いたり角括弧の接頭辞を付けたりしないでください。";
function petPersona(conf, pet) {
	const own$1 = pet.whisperPrompt;
	if (typeof own$1 === "string" && own$1.trim() !== "") return own$1;
	const entry = conf.whisperPrompt;
	return typeof entry === "string" ? entry : "";
}
function composeSystemPrompt(parts) {
	const name$1 = String(parts.name || parts.id);
	const nameLine = name$1 ? "あなたの名前は「" + name$1 + "」です。" : "";
	const lines = [parts.prompt, nameLine].filter((line) => line !== "");
	const time = timeContextOf(parts.now, parts.env);
	if (time) {
		lines.push(time);
		if (parts.historyTimes === true) lines.push(HISTORY_TIMES_LINE);
	}
	return lines.join("\n");
}

//#endregion
//#region src/host/whisper.ts
const WHISPER_TIMEOUT_MS = 3e4;
/** ひとりごと指示：テキストのみ（画像なしのときのそのままのリクエスト）。 */
const USER_TEXT = "日常のひとりごとを一言、それだけでお願いします。20 文字以内で。";
/** 寝言指示：睡眠中に呟く一言。ひとりごと指示と同じく「機能指示」で、設定には入れません（設定にあるのはペルソナだけ）。 */
const SLEEP_TALK_TEXT = "あなたは眠っています。寝言をひとこと呟いてください。20 文字以内で、はっきりしない半覚醒の口調にし、誰かにはっきり応答しないでください。";
const SLEEP_TALK_INSTRUCTION = SLEEP_TALK_TEXT;
/**
* ひとりごと指示：ミーム付きのとき、画像に合わせて一言言うようモデルに求めます。
*
* 「本文はあくまで一言」と明示します。画像は添えるもので、モデルに画面そのものを説明させるのではありません。
* 画像はモデルに選ばせず呼び出し側がランダム抽選します。ひとりごとには文脈がなく（ペルソナ固定、ユーザー入力なし）、
* モデルに選ばせると当てずっぽうになり、幻覚のリスクも増えるためです。
*/
function userTextWithMeme(meme) {
	return "日常のひとりごとを一言、それだけでお願いします。20 文字以内で。\n今回はミーム画像を 1 枚添えて一緒に表示します。画像の内容は：" + meme.name + "（" + meme.desc + "）。\nこの一言が画像の感情や場面に自然に合うように、画面に合わせて呟いたようにしてください。画面そのものは説明しないでください。";
}
function whisperInstructionOf(request) {
	return request.instruction ?? (request.meme ? userTextWithMeme(request.meme) : USER_TEXT);
}
async function generateWhisper(ctx, request) {
	const candidates = modelCandidates(ctx, request.preferred);
	if (candidates.length === 0) return {
		ok: false,
		reason: "provider-missing",
		message: "現在の会話にモデルが設定されていません"
	};
	const llm = ctx.llm;
	if (!llm || typeof llm.stream !== "function") return {
		ok: false,
		reason: "generate-error",
		message: "LLM サービスを利用できません"
	};
	let last = {
		ok: false,
		reason: "generate-error",
		message: noTextReason(void 0)
	};
	for (const [i, sel] of candidates.entries()) {
		const result = await generateWith(ctx, llm, sel, request);
		if (result.ok) return result;
		last = result;
		if (i + 1 < candidates.length) defaultLog("warn", `dsh-pet: ひとりごと生成で ${modelLabel(sel)} が失敗（${result.message ?? result.reason}）、${modelLabel(candidates[i + 1])} にフォールバック`);
	}
	return last;
}
/** 確定した provider/model で 1 回生成（候補チェーンの 1 段。失敗は構造化した理由をそのまま返し、握りつぶしません）。 */
async function generateWith(ctx, llm, sel, request) {
	const deadline = AbortSignal.timeout(WHISPER_TIMEOUT_MS);
	const reasoningEffort = await selectReasoningEffort(ctx, sel.provider, sel.model);
	const options = {
		provider: sel.provider,
		model: sel.model,
		sessionId: PET_CALL_IDENTITY,
		purpose: PET_WHISPER_PURPOSE,
		messages: [createUserMessage({
			content: [{
				type: "text",
				text: whisperInstructionOf(request)
			}],
			source: { kind: "user" }
		})],
		system: request.system,
		temperature: 1,
		...reasoningEffort === void 0 ? {} : { reasoningEffort: ReasoningEffortId(reasoningEffort) },
		signal: deadline
	};
	const assembler = new BlockAssembler();
	try {
		for await (const chunk of llm.stream(options)) assembler.push(chunk);
	} catch (e) {
		return {
			ok: false,
			reason: "generate-error",
			message: e instanceof Error ? e.message : String(e)
		};
	}
	const text = assembler.blocks().filter((b) => b.type === "text").map((b) => "text" in b ? b.text : "").join("").trim();
	if (!text) return {
		ok: false,
		reason: "generate-error",
		message: noTextReason(assembler.finish)
	};
	return request.meme ? {
		ok: true,
		text,
		image: request.meme.name
	} : {
		ok: true,
		text
	};
}

//#endregion
//#region src/host/whisper-provider.ts
/** 第三者の生成入力を構築：値があるときだけ任意フィールドを入れ、明示的な undefined を渡さないようにします。 */
function providerInputFor(input) {
	const { ctx, petId, kind, request } = input;
	return {
		ctx,
		petId,
		kind,
		system: request.system,
		instruction: whisperInstructionOf(request),
		...request.meme === void 0 ? {} : { meme: request.meme },
		...request.preferred === void 0 ? {} : { preferred: request.preferred }
	};
}
/** 第三者の結果を解析し本文の前後空白を除きます。形が不正なら undefined。 */
function parseWhisperProviderResult(raw) {
	if (!raw || typeof raw !== "object") return void 0;
	const result = raw;
	if (result.ok === true) {
		if (typeof result.text !== "string") return void 0;
		const text = result.text.trim();
		return text === "" ? void 0 : {
			ok: true,
			text
		};
	}
	if (result.ok !== false) return void 0;
	if (result.reason !== "provider-missing" && result.reason !== "generate-error") return void 0;
	if (result.message !== void 0 && typeof result.message !== "string") return void 0;
	return result.message === void 0 ? {
		ok: false,
		reason: result.reason
	} : {
		ok: false,
		reason: result.reason,
		message: result.message
	};
}
/** キャンセル信号が期限に達したときのタイムアウト失敗結果。 */
function timeoutResult(timeoutMs) {
	return {
		ok: false,
		reason: "generate-error",
		message: `ひとりごとの生成がタイムアウトしました（${timeoutMs}ms）`
	};
}
async function generateWhisperReply(input) {
	const { provider, ctx, request } = input;
	const whisper = provider.whisper;
	if (typeof whisper !== "function") return generateWhisper(ctx, request);
	const timeoutMs = input.timeoutMs ?? WHISPER_TIMEOUT_MS;
	const signal = AbortSignal.timeout(timeoutMs);
	const deadline = new Promise((resolve$1) => {
		signal.addEventListener("abort", () => resolve$1(timeoutResult(timeoutMs)), { once: true });
	});
	try {
		const raw = await Promise.race([Promise.resolve(whisper.call(provider, providerInputFor(input), signal)), deadline]);
		const result = parseWhisperProviderResult(raw);
		if (result === void 0) return {
			ok: false,
			reason: "generate-error",
			message: `生成実装 ${provider.id} が不正な結果を返しました`
		};
		if (!result.ok) return result;
		return {
			ok: true,
			text: result.text,
			...request.meme === void 0 ? {} : { image: request.meme.name }
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			reason: "generate-error",
			message: `生成実装 ${provider.id} が失敗しました：${message}`
		};
	}
}

//#endregion
//#region src/host/plugin/memory-orphans.ts
function createMemoryOrphans(deps) {
	const { configPaths, readMemory, writeMemory, withLock } = deps;
	/** 读出配置里已不存在的宠物分桶；只看条数与最后时间，不带正文。 */
	const orphanHistory = async () => {
		const cfg = readAllConfig(configPaths);
		const mem = await readMemory();
		const out = [];
		for (const [entry, byPet] of Object.entries(mem)) {
			if (!byPet || typeof byPet !== "object") continue;
			for (const [petId, leaf] of Object.entries(byPet)) {
				if (findPetInstance(cfg, petId)) continue;
				const list = Array.isArray(leaf?.messages) ? leaf.messages : [];
				out.push({
					entry,
					petId,
					messages: list.length,
					lastTs: Number(list[list.length - 1]?.ts ?? 0)
				});
			}
		}
		return out;
	};
	/** 清掉所有残留分桶；空条目一并摘除。 */
	const deleteOrphans = async () => withLock(async () => {
		const cfg = readAllConfig(configPaths);
		const mem = await readMemory();
		let pets = 0;
		let messages = 0;
		for (const [entry, byPet] of Object.entries(mem)) {
			if (!byPet || typeof byPet !== "object") continue;
			for (const [petId, leaf] of Object.entries(byPet)) {
				if (findPetInstance(cfg, petId)) continue;
				messages += Array.isArray(leaf?.messages) ? leaf.messages.length : 0;
				pets += 1;
				delete byPet[petId];
			}
			if (Object.keys(byPet).length === 0) delete mem[entry];
		}
		if (pets > 0) await writeMemory(mem);
		deps.log.info(`[dsh-pet] 削除済みペットの履歴を整理しました pets=${pets}、messages=${messages}`);
		return {
			ok: true,
			pets,
			messages
		};
	});
	return {
		orphanHistory,
		deleteOrphans
	};
}

//#endregion
//#region src/host/plugin/chat-memory.ts
/** 想起パッチの履歴項目を検証：形が不正ならその段落ごと捨て、壊れたデータで生成を落とさないようにします。 */
function isChatTurn(value) {
	const turn = value;
	return (turn?.role === "user" || turn?.role === "assistant") && typeof turn?.content === "string" && typeof turn?.ts === "number";
}
/** 想起が返すリクエストボディを検証：3 つのフィールドが揃っていなければ全体を捨てます。 */
function isChatRequest(value) {
	if (!value || typeof value !== "object") return false;
	const body = value;
	return typeof body.system === "string" && typeof body.userText === "string" && Array.isArray(body.history) && body.history.every(isChatTurn);
}
/** 生成結果を検証：成功ならテキスト必須、失敗ならコアが理解する reason が必要。形が不正なら全体を捨てます。 */
function isChatGenerateResult(value) {
	const result = value;
	if (!result || typeof result !== "object") return false;
	if (result.ok === true) return typeof result.text === "string";
	return result.ok === false && (result.reason === "provider-missing" || result.reason === "generate-error");
}
/** この一言をどちらの端末で読むか：ペットの display から導出（デスクトップ優先）。両方非表示なら `undefined`。 */
function voiceTargetFor(pet) {
	return pickVoiceSurface(String(pet.display ?? "")) ?? void 0;
}
function createChatMemory(deps) {
	const { ctx, configPaths, log, memeDirsFor, playback, state, userRoot } = deps;
	let activePetId = "";
	const lastWhisperAt = new Map();
	const memoryPath = join(userRoot, "memory.json");
	let chatQueue = Promise.resolve();
	/** ペットごとの削除世代：会話開始時に記録し、書き戻し前に比較。変わっていれば生成中に履歴が削除された証拠です。 */
	const deletedEpoch = new Map();
	/** 記憶ファイルを読む：不存在 → 空。解析失敗／ルートがオブジェクトでない → ログ＋空記憶（バックアップも原著ファイルの書き換えもしません） */
	const readMemory = async () => {
		let raw;
		try {
			raw = await readFile(memoryPath, "utf8");
		} catch {
			return {};
		}
		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
			return parsed;
		} catch (e) {
			log.error(`dsh-pet: 記憶ファイルを解析できません（会話は最初からやり直します）：${memoryPath}（${e instanceof Error ? e.message : String(e)}）`);
			return {};
		}
	};
	const writeMemory = async (mem) => {
		await mkdir(userRoot, { recursive: true });
		await writeFile(memoryPath, JSON.stringify(mem, null, 2), "utf8");
	};
	/** 読み書きを直列キューに包み（同一プロセス内で交差を防ぐ）、fn の結果を返します */
	const withMemoryLock = (fn) => {
		const run = chatQueue.then(fn, fn);
		chatQueue = run.then(() => void 0, () => void 0);
		return run;
	};
	/** あるペットの最終ペルソナ system：インスタンスの `pets[].whisperPrompt` を優先し、未記述なら所属エントリのものへ戻ります。
	*  組み立ては ./persona（純関数）：ペルソナ本文＋名前宣言＋1 行の時間背景。時刻は毎回計算します。
	*  チャット経路では `{ historyTimes: true }` を渡して【履歴】の説明を追加し、ひとりごとには履歴がないので渡しません。
	*  `env` は都市と天気：チャット、ひとりごと、寝言のすべてに渡します。同じペットの今の状況だからです。
	*  `findPetInstance` の結果を (petId, cfg) ではなく受け取ります：呼び出し側は既に解決済みで、再検索は
	*  「見つからなければ main にフォールバック」という到達不能な分岐を増やすだけです。 */
	const petSystemPrompt = (found, options = {}) => composeSystemPrompt({
		prompt: petPersona(found.conf, found.pet),
		name: String(found.pet.name ?? ""),
		id: String(found.pet.id ?? ""),
		now: new Date(),
		...options.historyTimes === true ? { historyTimes: true } : {},
		...options.env !== void 0 ? { env: options.env } : {}
	});
	/** 会話記憶のラウンド数（1 ラウンド = 1 問 1 答）：所属エントリの chatMemoryRounds（マージャーが既定値を設定済み）。
	*  解決済みエントリ設定を受け取ります。呼び出し側は `findPetInstance` の結果を既に持っています。 */
	const memoryRounds = (conf) => {
		const v = Number(conf.chatMemoryRounds);
		return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 5;
	};
	/** 現在のエントリの会話実装を選択。未登録の id は native に戻してログを 1 行残します。 */
	const resolveMemoryProvider = (conf) => {
		const memoryConf = conf.memory;
		const configuredId = String(memoryConf && typeof memoryConf === "object" ? memoryConf.provider ?? "" : "").trim();
		const provider = resolveChatMemoryProvider(configuredId);
		if (configuredId !== "" && configuredId !== provider.id) log.warn("[dsh-pet] 会話実装が未登録です：" + configuredId + "、このターンは " + provider.id + " を使います");
		return provider;
	};
	/**
	* 第三者の想起：provider が宣言したタイムアウトで abort し、リクエストボディ全体を受け取ります。
	*
	* タイムアウト、例外、不正な形の戻り値はすべて「このターンは介入しない」として扱います：ログだけ残し、呼び出し側は `prepared` で続行します。
	*
	* @param provider - このターン有効な実装。
	* @param req - このターンの入力と元の事実。
	* @returns 使えるリクエストボディ。使える結果がなければ `undefined`。
	*/
	const recallChat = async (provider, req) => {
		const recall = provider.recall;
		if (!recall) return void 0;
		const signal = AbortSignal.timeout(provider.timeoutMs ?? DEFAULT_MEMORY_TIMEOUT_MS);
		const deadline = new Promise((resolve$1) => {
			signal.addEventListener("abort", () => resolve$1(void 0), { once: true });
		});
		try {
			const result = await Promise.race([Promise.resolve(recall.call(provider, req, signal)), deadline]);
			if (result === void 0) return void 0;
			if (!isChatRequest(result)) {
				log.warn("[dsh-pet] 記憶の想起が不正なリクエストボディを返しました id=" + provider.id);
				return void 0;
			}
			return result;
		} catch (error) {
			log.warn("[dsh-pet] 記憶の想起に失敗 id=" + provider.id + "：" + (error instanceof Error ? error.message : String(error)));
			return void 0;
		}
	};
	/**
	* 保存後にこのターンの問答を受け取ります：コアは待たず、失敗時は実装 id と理由だけを記録します。
	*
	* @param provider - このターン有効な実装。想起と同じものを使い、別の場所へ書かないようにします。
	* @param turn - このターンの問答とメタ情報。action/image は名前だけで、素材本体は含みません。
	*/
	const captureTurn = (provider, turn) => {
		const capture = provider.capture;
		if (!capture) return;
		Promise.resolve().then(() => capture.call(provider, turn)).catch((error) => {
			log.warn("[dsh-pet] 記憶の受け取りに失敗 id=" + provider.id + "：" + (error instanceof Error ? error.message : String(error)));
		});
	};
	/** あるペットのひとりごとを生成して返します（周期スケジュール、メニューからの手動、コマンドラインで共通）。
	*  ペルソナはそのペット自身の whisperPrompt を使い、未記述なら所属エントリへ戻ります。成功したら S の pets.<id>.say に書き込みます。
	*  ひとりごと／コマンドの吹き出し／チャット返信はフロントで同じ表示経路なので、同じ葉を使います。画像オンならミームプールから 1 枚ランダムに選びます。
	*  失敗時は本当の reason（unknown-pet / unknown-image を含む）を、成功時は生成テキストを返すので、呼び出し側が改めて /state を引く必要はありません。
	*
	*  @param petId - 対象ペットインスタンスの id。
	*  @param image - 指定画像の名前：渡せばその 1 枚だけを使います（whisperImageEnabled のゲート対象外。手動指定は明確な意図です）。
	*  プールになければ unknown-image。省略時はスイッチに応じてランダムかテキストのみ。
	*  @param voiceTo - この一言をどちらで読むか。省略時はその display から導出（デスクトップ優先、{@link pickVoiceSurface} 参照）。
	*  ルート層で `?surface=` があるときは明示的に渡し、それ以外の呼び出しは空でよいです。
	*  @param kind - 生成のきっかけ：`whisper` は周期スケジュールで `voiceWhisperEnabled` の管理下、`manual` はメニュー／
	*  スラッシュコマンド／ルートからの能動トリガーで、このスイッチを見ません（ユーザーが能動的に押した 1 文だからです）。既定は `manual`。
	*/
	const publishWhisper = async (petId, image, voiceTo, kind = "manual") => {
		const cfg = readAllConfig(configPaths);
		const found = findPetInstance(cfg, petId);
		if (!found) return {
			ok: false,
			reason: "unknown-pet",
			message: "そのデスクトップペットはいません：" + petId
		};
		const whisperVoiceOn = cfg.main?.voiceWhisperEnabled === true;
		const manualVoiceOn = cfg.main?.voiceEnabled === true;
		const voiceOff = kind === "whisper" ? !whisperVoiceOn : !manualVoiceOn;
		const target = voiceOff ? void 0 : voiceTo ?? voiceTargetFor(found.pet);
		const system = petSystemPrompt(found, { env: await currentEnvironment() });
		const pool = readMemePool(found.conf.memes, memeDirsFor(found.entry));
		const forced = image === void 0 ? void 0 : matchMeme(pool, image);
		if (image !== void 0 && forced === void 0) return {
			ok: false,
			reason: "unknown-image",
			message: "ミーム画像がプールにありません：" + image
		};
		const meme = forced ?? (found.conf.whisperImageEnabled === true ? pickMeme(pool) : void 0);
		const provider = resolveMemoryProvider(found.conf);
		const result = await generateWhisperReply({
			provider,
			ctx,
			request: {
				system,
				meme,
				preferred: configuredModel(found.conf, "whisperModel")
			},
			petId,
			kind
		});
		if (!result.ok) {
			log.warn("[dsh-pet] 碎碎念生成失败 pet=" + petId + " reason=" + result.reason + (result.message ? " " + result.message : ""));
			return result;
		}
		state.writePet(petId, "say", {
			text: result.text,
			...result.image ? { image: result.image } : {},
			...target ? { voiceTo: target } : {}
		});
		log.info(`[dsh-pet] ひとりごと生成成功 pet=${petId}、${result.text.length} 文字` + (result.image ? `、画像=${result.image}` : ""));
		return {
			ok: true,
			text: result.text,
			...result.image ? { image: result.image } : {}
		};
	};
	/** 寝言を生成して 1 文書きます：system はペルソナのみ、機能指示は whisper（ひとりごと同じコード定数）。画像なし、読み上げなし、アニメ変更なし。
	*  眠っているときに「アニメを変える」こと自体が邪魔なので、`say` に明示的に `anim: false` を書き、`voiceTo` も書きません。
	*  @returns 実際に生成して S へ書いたか。失敗時は 1 行ログを残し、次のスケジュールで再試行します。 */
	const publishSleepTalk = async (petId) => {
		const cfg = readAllConfig(configPaths);
		const found = findPetInstance(cfg, petId);
		if (!found) return false;
		const system = petSystemPrompt(found, { env: await currentEnvironment() });
		const result = await generateWhisper(ctx, {
			system,
			preferred: configuredModel(found.conf, "whisperModel"),
			instruction: SLEEP_TALK_INSTRUCTION
		});
		if (!result.ok) {
			log.warn("[dsh-pet] 寝言生成失敗 pet=" + petId + " reason=" + result.reason + (result.message ? " " + result.message : ""));
			return false;
		}
		state.writePet(petId, "say", {
			text: result.text,
			anim: false
		});
		log.info(`[dsh-pet] 寝言生成成功 pet=${petId}、${result.text.length} 文字`);
		return true;
	};
	/** このターンのコンテキストを読む：設定、画像プール、アクション名、直近の履歴とペルソナ。ペットがいなければ `null`。 */
	const readContext = async (petId, env) => {
		const cfg = readAllConfig(configPaths);
		const found = findPetInstance(cfg, petId);
		if (!found) return null;
		const pool = found.conf.chatImageEnabled === true ? limitPool(readMemePool(found.conf.memes, memeDirsFor(found.entry)), Number(found.conf.chatImageLimit)) : [];
		const actions = found.conf.chatAnimationEnabled === true ? chatActionNames(found.conf.animations) : [];
		const mem = await readMemory();
		const bucket = mem[found.entry];
		const existing = bucket && typeof bucket === "object" && !Array.isArray(bucket) ? bucket[petId] : void 0;
		if (existing !== void 0 && (!existing || !Array.isArray(existing.messages))) log.error(`[dsh-pet] 記憶構造が異常です（messages が配列ではありません）pet=${petId}、新しい会話として扱います：${memoryPath}`);
		const list = existing && Array.isArray(existing.messages) ? sliceMemoryRounds(existing.messages, memoryRounds(found.conf)) : [];
		const system = petSystemPrompt(found, {
			historyTimes: list.length > 0,
			env
		});
		return {
			cfg,
			found,
			pool,
			actions,
			list,
			system
		};
	};
	/**
	* このターンを memory.json へ書き戻します。生成中に履歴が削除されていればターンごと破棄します。
	*
	* @param args - このターンの問答、所属エントリ、開始時の削除世代。
	* @returns 実際に書き込んだか。
	*/
	const writeTurn = (args) => withMemoryLock(async () => {
		if ((deletedEpoch.get(args.petId) ?? 0) !== args.epochAtStart) return false;
		const mem = await readMemory();
		const bucket = mem[args.entryKey] && typeof mem[args.entryKey] === "object" && !Array.isArray(mem[args.entryKey]) ? mem[args.entryKey] : mem[args.entryKey] = {};
		const existing = bucket[args.petId];
		if (existing !== void 0 && (!existing || !Array.isArray(existing.messages))) log.error(`[dsh-pet] 記憶構造が異常です（messages が配列ではありません）pet=${args.petId}、新しい会話として扱います：${memoryPath}`);
		const entry = existing && Array.isArray(existing.messages) ? existing : bucket[args.petId] = { messages: [] };
		entry.messages.push({
			role: "user",
			content: args.text,
			ts: args.ts,
			...args.image ? { image: args.image } : {}
		});
		entry.messages.push({
			role: "assistant",
			content: args.reply.text,
			ts: args.ts,
			...args.reply.image ? { meme: args.reply.image } : {},
			...args.reply.action ? { action: args.reply.action } : {}
		});
		await writeMemory(mem);
		return true;
	});
	/**
	* このターンの返信を誰が生成するか：実装が `generate` を宣言していればそれを使い、なければ内蔵です。
	*
	* 第三者の段が失敗すればターン全体が失敗で、内蔵へ戻しません。選んだ実装だけを使います。
	*
	* @param provider - このターン有効な実装。
	* @param input - 内蔵生成と同じ形の入力。
	* @returns 返信テキストと任意の画像名／アクション名。失敗時は構造化した理由。
	*/
	const generateReply = async (provider, input) => {
		const generate = provider.generate;
		if (!generate) return generateChat(input);
		const signal = AbortSignal.timeout(CHAT_TIMEOUT_MS);
		const expired = {
			ok: false,
			reason: "generate-error",
			message: `生成がタイムアウトしました（${CHAT_TIMEOUT_MS}ms）`
		};
		const deadline = new Promise((resolve$1) => {
			signal.addEventListener("abort", () => resolve$1(expired), { once: true });
		});
		try {
			const result = await Promise.race([Promise.resolve(generate.call(provider, input, signal)), deadline]);
			if (isChatGenerateResult(result)) return result;
			log.warn("[dsh-pet] 生成実装が不正な結果を返しました id=" + provider.id);
			return {
				ok: false,
				reason: "generate-error",
				message: "生成実装が不正な結果を返しました"
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log.warn("[dsh-pet] 生成実装が失敗しました id=" + provider.id + "：" + message);
			return {
				ok: false,
				reason: "generate-error",
				message
			};
		}
	};
	/** あるペットとチャット：コンテキスト読み込み → 想起 → 生成 → 書き戻し → 通知。生成中に履歴が削除されたら書き戻しを破棄します。 */
	const chatWithPet = async (petId, text, image) => {
		const env = await currentEnvironment();
		const epochAtStart = deletedEpoch.get(petId) ?? 0;
		const context = await withMemoryLock(() => readContext(petId, env));
		if (context === null) return {
			ok: false,
			reason: "unknown-pet",
			message: "そのデスクトップペットはいません：" + petId
		};
		const { cfg, found, pool, actions, list, system } = context;
		const provider = resolveMemoryProvider(found.conf);
		if (image !== void 0) log.info(`[dsh-pet] チャットに画像付き pet=${petId}、${image.width}x${image.height}、${image.bytes} バイト（モデルが画像非対応のときコアはプレースホルダー文字列で代用します）`);
		const prepared = {
			system,
			history: list.map(({ role, content, ts }) => ({
				role,
				content,
				ts
			})),
			userText: text
		};
		const festival = festivalOf(new Date());
		const body = await recallChat(provider, {
			petId,
			userText: text,
			prepared,
			raw: {
				persona: petPersona(found.conf, found.pet),
				now: Date.now(),
				env,
				...festival === "" ? {} : { festival },
				memes: pool,
				actions,
				pet: {
					id: String(found.pet.id ?? petId),
					name: String(found.pet.name ?? ""),
					entry: found.entry,
					display: String(found.pet.display ?? "")
				}
			}
		}) ?? prepared;
		const generated = await generateReply(provider, {
			ctx,
			system: body.system,
			history: body.history,
			userText: body.userText,
			pool,
			actions,
			preferred: configuredModel(found.conf, "chatModel"),
			image
		});
		if (!generated.ok) return generated;
		const now = Date.now();
		const persisted = await writeTurn({
			petId,
			entryKey: found.entry,
			text,
			reply: {
				text: generated.text,
				...generated.image !== void 0 ? { image: generated.image } : {},
				...generated.action !== void 0 ? { action: generated.action } : {}
			},
			...image === void 0 ? {} : { image },
			ts: now,
			epochAtStart
		});
		if (persisted) captureTurn(provider, {
			petId,
			userText: text,
			replyText: generated.text,
			ts: now,
			...generated.action !== void 0 ? { action: generated.action } : {},
			...generated.image !== void 0 ? { image: generated.image } : {}
		});
		else log.info("[dsh-pet] 生成中に履歴が削除されたため、書き戻しと受け渡しをスキップ pet=" + petId);
		if (generated.action !== void 0) {
			const record = playback.create(petId, generated.action);
			state.writePet(petId, "anim", {
				name: generated.action,
				playbackId: record.playbackId
			});
		}
		const replyVoiceTo = cfg.main?.voiceEnabled === true ? voiceTargetFor(found.pet) : void 0;
		if (generated.text !== "") state.writePet(petId, "say", {
			text: generated.text,
			...generated.image ? { image: generated.image } : {},
			...generated.action !== void 0 ? { anim: false } : {},
			...replyVoiceTo ? { voiceTo: replyVoiceTo } : {}
		});
		return {
			ok: true,
			text: generated.text,
			...generated.image ? { image: generated.image } : {}
		};
	};
	/** あるペットの会話記憶を削除：`ts` 省略で全消去、指定時は一致するラウンドだけ削除（1 ラウンドの 2 件は同じ ts を共有し、対で消します）。
	*  チャットと同じ直列キューを使います。削除はそのペットの削除世代を進め、生成中のターンは書き戻しません。
	*  空になったペットは葉と空エントリも外します。でないと memory.json に空オブジェクトが残り続け、履歴があった痕跡が分からなくなります。 */
	const deleteHistory = async (petId, ts) => withMemoryLock(async () => {
		const cfg = readAllConfig(configPaths);
		const found = findPetInstance(cfg, petId);
		if (!found) return {
			ok: false,
			reason: "unknown-pet",
			message: "そのデスクトップペットはいません：" + petId
		};
		deletedEpoch.set(petId, (deletedEpoch.get(petId) ?? 0) + 1);
		const mem = await readMemory();
		const byPet = mem[found.entry];
		const before = byPet?.[petId]?.messages;
		const list = Array.isArray(before) ? before : [];
		const kept = ts === void 0 ? [] : removeRoundsByTs(list, ts).messages;
		const removed = list.length - kept.length;
		if (removed > 0) {
			const leaf = byPet?.[petId];
			if (kept.length > 0 && leaf !== void 0) leaf.messages = kept;
			else if (byPet !== void 0) {
				delete byPet[petId];
				if (Object.keys(byPet).length === 0) delete mem[found.entry];
			}
			await writeMemory(mem);
		}
		log.info(`[dsh-pet] 会話記憶を削除 pet=${petId}、removed=${removed}` + (ts === void 0 ? "（全消去）" : ""));
		return {
			ok: true,
			removed
		};
	});
	/** 削除済みペットの残存履歴の照会と片付け（判定と読み書きの詳細は ./memory-orphans）。 */
	const { orphanHistory, deleteOrphans } = createMemoryOrphans({
		configPaths,
		readMemory,
		writeMemory,
		withLock: withMemoryLock,
		log
	});
	/** 現在のアクティブペット id（セッションイベントが書き込み、残高とひとりごとが読みます）。 */
	const getActivePetId = () => activePetId;
	/** 現在のアクティブペット id を書き換えます。 */
	const setActivePetId = (id) => {
		activePetId = id;
	};
	return {
		lastWhisperAt,
		memoryPath,
		readMemory,
		memoryRounds,
		publishWhisper,
		publishSleepTalk,
		chatWithPet,
		deleteHistory,
		orphanHistory,
		deleteOrphans,
		getActivePetId,
		setActivePetId
	};
}

//#endregion
//#region src/shared/memory.ts
const POWERCONTEXT_MEMORY_ID = "powercontext";

//#endregion
//#region src/host/memory/powercontext.ts
/** scope のタイトル：ペットインスタンス 1 つにつき 1 scope、記憶はペットをまたはしりません。 */
const scopeTitleOf = (petId) => "dsh-pet:" + petId;
/** scope の要約：サーバーが scope を作るとき必須（1–2000 文字）。 */
const scopeSummaryOf = (petId) => "デスクトップペット " + petId + " の会話記憶。プラグインが自動作成しました。";
/** scope の冪等キー：ペット 1 匹につき 1 つ。繰り返し作っても同じものになります。変えると削除できない scope が増えます。 */
const scopeKeyOf = (petId) => "dsh-pet:" + petId + ":v1";
/** ローカル CRUD リクエストのタイムアウト（ms）：scope 探索、作成、証拠書き込みはモデルを走らせないので、遅いのはサーバー側の問題です。 */
const CRUD_TIMEOUT_MS = 1e3;
/** 検索リクエストのタイムアウト（ms）：hybrid はリモート embedding モデルを都度呼ぶため CRUD より 1 桁遅いです。 */
const SEARCH_TIMEOUT_MS = 5e3;
/** クエリ書き換えの予算（ms）：時間切れなら元の発言で検索し、粗くても会話を止めないようにします。 */
const REWRITE_BUDGET_MS = 800;
/** 想起の総予算（ms）：書き換え予算＋検索タイムアウト＋余裕。コアはこの値でターン全体を打ち切ります。 */
const RECALL_TIMEOUT_MS = 6e3;
/** クエリ書き換えに添える履歴ラウンド数（1 ラウンド = 1 問 1 答）：「それ」「あの店」などの指示語を戻すためだけに使います。 */
const REWRITE_HISTORY_ROUNDS = 2;
/** 原子記憶の検索件数：3 件で十分。増やすと無関係な内容をコンテキストに入れるだけです。 */
const RECALL_LIMIT = 3;
/** トピック記憶の検索件数：1 トピックが会話全体の要約で原子記憶よりずっと長く、2 件で証拠ブロックの半分を占めます。 */
const TOPIC_RECALL_LIMIT = 2;
/** クエリ文字列のバイト上限：サーバーは 8192 まで受け付け、日本語・中国語の文字に半分の余裕を残します。 */
const QUERY_BYTES = 4096;
/** 証拠ブロックの総バイト上限：超えたら末尾から文を捨てます。後ろほどスコアが低いためです。 */
const EVIDENCE_BYTES = 3072;
/** 証拠ブロックの見出し：長期記憶から引いた古い情報だと明示し、今回のユーザー発言と衝突したら発言を優先するよう伝えます。 */
const EVIDENCE_HEADER = "以下は長期記憶から検索した関連情報で、参考用です。今回のユーザーの発言と食い違う場合は、ユーザーの発言を優先してください：";
/** 証拠ブロックの層別見出し：概括を先に、細部を後にすると、モデルが原子項目を正しい関係へ結び付けやすくなります。 */
const TOPIC_SECTION = "[トピック記憶]";
const ATOM_SECTION = "[原子記憶]";
function createPowerContextMemory(deps) {
	/** 探索済みの scope：ペット 1 匹につき 1 つ。キーにアドレスを含め、サーバーを変えたら古い scope へ書き続けないようにします。 */
	const scopes = new Map();
	/**
	* あるペットの scope id を取得：まずタイトルで検索し、なければ作ります。
	*
	* 「冪等 POST での作成フォールバック」は使いません。既存 scope には 409 を返し意味が曖昧だからです。
	* 検索＋作成は 1 往復増えますが、「検出」と「作成」の結果がそれぞれ確定します。
	*/
	const ensureScope = async (petId) => {
		const endpoint = deps.endpoint().trim();
		if (endpoint === "") return void 0;
		const cacheKey$1 = endpoint + "\0" + petId;
		const cached$2 = scopes.get(cacheKey$1);
		if (cached$2 !== void 0) return cached$2;
		const title = scopeTitleOf(petId);
		const page = await callApi(deps, {
			method: "GET",
			path: "/v1/scopes?query=" + encodeURIComponent(title) + "&query_field=title&limit=50",
			timeoutMs: CRUD_TIMEOUT_MS
		});
		const items = page?.items;
		if (!Array.isArray(items)) return void 0;
		const found = items.find((item) => item.title === title);
		const known = found?.scope_id;
		if (typeof known === "string" && known !== "") {
			scopes.set(cacheKey$1, known);
			return known;
		}
		const created = await callApi(deps, {
			method: "POST",
			path: "/v1/scopes",
			body: {
				title,
				summary: scopeSummaryOf(petId),
				idempotency_key: scopeKeyOf(petId)
			},
			timeoutMs: CRUD_TIMEOUT_MS
		});
		const id = created?.scope_id;
		if (typeof id !== "string" || id === "") return void 0;
		scopes.set(cacheKey$1, id);
		return id;
	};
	/** クエリ文字列：書き換え優先（直近 2 ラウンドで指示語を戻す）、なければ元の発言。バイトで切り詰め、サーバー上限は 8192 です。 */
	const buildQuery = async (req) => {
		const rewritten = await rewriteWithin(deps.rewrite, {
			userText: req.userText,
			history: req.prepared.history.slice(-REWRITE_HISTORY_ROUNDS * 2)
		});
		return truncateBytes(rewritten ?? req.userText, QUERY_BYTES);
	};
	const recall = async (req) => {
		const scopeId = await ensureScope(req.petId);
		if (scopeId === void 0) return void 0;
		const query = await buildQuery(req);
		if (query === "") return void 0;
		const [topics, atoms] = await Promise.all([searchTopics(deps, scopeId, query), search(deps, scopeId, query)]);
		const evidence = formatEvidence({
			topics,
			atoms
		});
		if (evidence === "") {
			logEmptyRecall(req.petId, topics, atoms);
			return void 0;
		}
		return {
			...req.prepared,
			userText: evidence + "\n\n" + req.prepared.userText
		};
	};
	const capture = async (turn) => {
		const scopeId = await ensureScope(turn.petId);
		if (scopeId === void 0) return;
		await callApi(deps, {
			method: "POST",
			path: "/v1/sources/content",
			body: {
				scope_id: scopeId,
				source_id: "dsh-pet:" + turn.ts,
				content: "ユーザー：" + turn.userText + "\nペット：" + turn.replyText
			},
			timeoutMs: CRUD_TIMEOUT_MS
		});
	};
	return {
		id: POWERCONTEXT_MEMORY_ID,
		name: "PowerContext",
		timeoutMs: RECALL_TIMEOUT_MS,
		recall,
		capture
	};
}
function ensurePowerContextMemory(deps) {
	if (resolveChatMemoryProvider(POWERCONTEXT_MEMORY_ID).id === POWERCONTEXT_MEMORY_ID) return;
	registerChatMemoryProvider(createPowerContextMemory(deps));
}
/**
* JSON リクエストを 1 回送ります。
*
* タイムアウト、ネットワーク断、2xx 以外、JSON でない応答はすべて `undefined` にします。呼び出し側は「この段は不成立」と扱うだけです。
* エラーはエンドポイントとステータスコードだけを記録します：アドレスに社内ホスト名が含まれることがあり、トークンはなおさらログに出してはいけません。
*
* @param deps - アドレスとトークンを取得。
* @param call - メソッド、パス、ボディ、今回のタイムアウト。
* @returns 解析済みの JSON 値。形は検証しない（呼び出し側が項目ごとに判定）。
*/
async function callApi(deps, call) {
	const base = deps.endpoint().trim().replace(/\/+$/, "");
	if (base === "") return void 0;
	const token = deps.token().trim();
	try {
		const response = await fetch(base + call.path, {
			method: call.method,
			headers: {
				"content-type": "application/json",
				...token === "" ? {} : { authorization: "Bearer " + token }
			},
			...call.body === void 0 ? {} : { body: JSON.stringify(call.body) },
			signal: AbortSignal.timeout(call.timeoutMs)
		});
		if (!response.ok) {
			defaultLog("warn", "dsh-pet: PowerContext " + call.method + " " + call.path.split("?")[0] + " が HTTP " + response.status + " を返しました");
			return void 0;
		}
		return await response.json();
	} catch {
		return void 0;
	}
}
/** 原子記憶を検索（1 件ごとの好みと事実）。応答の形が不正なら失敗として扱います。 */
async function search(deps, scopeId, query) {
	const result = await callApi(deps, {
		method: "POST",
		path: "/v1/atomic-memory/search",
		body: {
			scope_id: scopeId,
			query,
			mode: "hybrid",
			limit: RECALL_LIMIT
		},
		timeoutMs: SEARCH_TIMEOUT_MS
	});
	const hits = result?.hits;
	if (!Array.isArray(hits)) return void 0;
	return hits.map(toHit).filter((hit) => hit !== void 0);
}
/** トピック記憶を検索（複数ターンの会話から蒸留した要約）。応答の形が不正なら同じく失敗扱いです。 */
async function searchTopics(deps, scopeId, query) {
	const result = await callApi(deps, {
		method: "POST",
		path: "/v1/topic-memory/search",
		body: {
			scope_id: scopeId,
			query,
			limit: TOPIC_RECALL_LIMIT
		},
		timeoutMs: SEARCH_TIMEOUT_MS
	});
	const hits = result?.hits;
	if (!Array.isArray(hits)) return void 0;
	return hits.map(toTopicHit).filter((hit) => hit !== void 0);
}
/** 1 件のヒット → `{ kind, text }`。項目不足や空テキストはその 1 件なしと扱います。 */
function toHit(value) {
	const memory = value?.memory;
	if (!memory || typeof memory !== "object") return void 0;
	const record = memory;
	if (typeof record.text !== "string" || record.text === "") return void 0;
	return {
		kind: typeof record.kind === "string" ? record.kind : "",
		text: record.text
	};
}
/** 1 件のトピックヒット → `{ title, summary }`。タイトルだけで本文がない項目はモデルに情報がないので捨てます。 */
function toTopicHit(value) {
	const hit = value;
	const summary = textField(hit?.summary) || textField(hit?.snippet);
	if (summary === "") return void 0;
	return {
		title: textField(hit?.title),
		summary
	};
}
/** 文字列フィールドを 1 つ取り前後空白を除きます。文字列以外は空文字列扱い。 */
function textField(value) {
	return typeof value === "string" ? value.trim() : "";
}
/** トピックヒットの表示行：`- タイトル：要約`。タイトルが空なら要約のみ。 */
function topicLine(hit) {
	return "- " + (hit.title === "" ? "" : hit.title + "：") + hit.summary;
}
/**
* 2 層のヒットを層別に証拠ブロックへまとめます。
*
* トピック段は原子段の前：トピックは関係全体の概括で、原子項目は細部。概括を先に渡すほうがモデルが正しく結び付けます。
*
* @param layers - 2 層のヒット。片方が `undefined` なら空として扱い、片方だけでも従来どおり出力します。
* @returns 見出しで始まる証拠ブロック。空文字列は使えるヒットがないことを示します。
*/
function formatEvidence(layers) {
	const lines = fitSections([[TOPIC_SECTION, (layers.topics ?? []).map(topicLine)], [ATOM_SECTION, (layers.atoms ?? []).map((hit) => evidenceLine(hit.kind, hit.text))]]);
	return lines.length === 0 ? "" : EVIDENCE_HEADER + "\n" + lines.join("\n");
}
/**
* バイト予算内に各セクションを収めます。見出しと各行も計上します。
*
* 長すぎるときは末尾から丸ごと捨てます。後ろほどスコアが低いので、先に捨てる損失が最小です。
* 最初の 1 件すら入らないときは切り詰めて押し込みます。長い記憶 1 件のせいで想起全体を台無しにしないためです。
*
* @param sections - 表示順のセクション。
* @returns 収まった行。空配列は最初の見出しすら入らないことを示します。
*/
function fitSections(sections) {
	const out = [];
	let used = Buffer.byteLength(EVIDENCE_HEADER, "utf8");
	let hasContent = false;
	for (const [title, lines] of sections) {
		if (lines.length === 0) continue;
		const titleCost = Buffer.byteLength("\n" + title, "utf8");
		if (used + titleCost > EVIDENCE_BYTES) break;
		out.push(title);
		used += titleCost;
		for (const line of lines) {
			const size = Buffer.byteLength("\n" + line, "utf8");
			if (used + size <= EVIDENCE_BYTES) {
				out.push(line);
				used += size;
				hasContent = true;
				continue;
			}
			if (hasContent) return out;
			const room = EVIDENCE_BYTES - used - 1;
			const truncated = room > 0 ? truncateBytes(line, room) : "";
			if (truncated === "") return out;
			out.push(truncated);
			return out;
		}
	}
	return out;
}
/** 原子記憶ヒットの表示行：`- [kind] 本文`。 */
function evidenceLine(kind, text) {
	return "- " + (kind === "" ? "" : "[" + kind + "] ") + text;
}
/**
* 「このターンの想起は空」を 1 行記録します。
*
* 空になる経路は 3 つ：scope が見つからない、検索失敗、ヒット 0 件。以前はすべて黙って返し、
* 問題時は手でサーバーに確認するしかありませんでした。層ごとの状態を同じ行に書けば、ログを見てどの経路か分かります。
*
* @param petId - 対象ペット。ログはこれで特定します。
* @param topics - トピック記憶の結果。
* @param atoms - 原子記憶の結果。
*/
function logEmptyRecall(petId, topics, atoms) {
	const describe = (list) => list === void 0 ? "失敗" : list.length + " 件";
	const line = "dsh-pet: PowerContext の記憶想起はヒットなし pet=" + petId + "（トピック " + describe(topics) + "、原子 " + describe(atoms) + "）";
	if (topics === void 0 && atoms === void 0) defaultLog("warn", line);
	else defaultLog("info", line);
}
/** 予算内にクエリを書き換えます。タイムアウト、例外、空文字列は書き換えなしと扱います。 */
async function rewriteWithin(rewrite, input) {
	if (rewrite === void 0) return void 0;
	const budget = AbortSignal.timeout(REWRITE_BUDGET_MS);
	const deadline = new Promise((resolve$1) => {
		budget.addEventListener("abort", () => resolve$1(void 0), { once: true });
	});
	const attempt = Promise.resolve().then(() => rewrite(input)).catch(() => void 0);
	const text = await Promise.race([attempt, deadline]);
	if (typeof text !== "string") return void 0;
	const normalized = text.replace(/\s+/g, " ").trim();
	return normalized === "" ? void 0 : normalized;
}
/** UTF-8 バイトで切り詰めます。マルチバイト文字の途中では切りません。 */
function truncateBytes(text, limit) {
	if (Buffer.byteLength(text, "utf8") <= limit) return text;
	let out = "";
	let used = 0;
	for (const char of text) {
		const size = Buffer.byteLength(char, "utf8");
		if (used + size > limit) break;
		out += char;
		used += size;
	}
	return out;
}

//#endregion
//#region src/host/plugin/session-notify.ts
function createSessionNotify(deps) {
	const { ctx, publishWorkStatus, state, workStatus } = deps;
	const pushNotifyFrame = (frame) => {
		state.writeSection("notify", frame);
	};
	const turnFlags = new Map();
	/** 终态（success/error）展示窗口定时器：约 5s 后清掉该会话条目，陈旧完成态不再浮上来。 */
	const terminalTimers = new Map();
	const TERMINAL_KEEP_MS = 5 * 1e3;
	/**
	* 每会话最近一条 todo 文案：工具跑完要把气泡「还」给它。没有这份缓存，`tool/result` 写 null
	* 就只能回落到通用档位文案，用户刚看到的清单进度会被抹掉。
	*/
	const lastTodoText = new Map();
	/**
	* 每会话最后一段回复文本：完成通知的正文靠它。排活动门定时器时取用即出队——活动门会把它延后
	* 1.5s，但待确认期间文本不会再变；留到定时器里再删，遇到「判定还有活」提前返回就成了长期残留。
	*/
	const lastReplyText = new Map();
	/**
	* 每会话在途调用的详情：键为调用标识（缺标识时用临时 `Symbol`），值为气泡文案。
	* 结果事件只删自己那一条，并行调用因此不会互相顶掉，全部删完才回落 todo 文案。
	*/
	const toolsInFlight = new Map();
	/** 取消某会话待执行的终态清理：会话已回到非终态，那次清理到点后既不清理也不重排，留着只会误导 */
	const cancelTerminalCleanup = (sessionId) => {
		const t = terminalTimers.get(sessionId);
		if (t === void 0) return;
		clearTimeout(t);
		terminalTimers.delete(sessionId);
	};
	/** 排一个终态清理定时器（每会话一个，已排则跳过） */
	const scheduleTerminalCleanup = (sessionId) => {
		if (terminalTimers.has(sessionId)) return;
		const t = setTimeout(() => {
			terminalTimers.delete(sessionId);
			const sessionState = workStatus.stateOf(sessionId);
			if (sessionState === "success" || sessionState === "error") {
				workStatus.clear(sessionId);
				turnFlags.delete(sessionId);
				lastTodoText.delete(sessionId);
				toolsInFlight.delete(sessionId);
				publishWorkStatus();
			}
		}, TERMINAL_KEEP_MS);
		terminalTimers.set(sessionId, t);
	};
	/** 每会话一个待查定时器（同会话连续收尾只保留最后一次：后到覆盖先到，与单槽帧同语义） */
	const notifyActivityTimers = new Map();
	/** 排一个活动门定时器：到点确认空闲才推这一帧 */
	const scheduleCompletionNotify = (sessionId, event) => {
		const replyText = lastReplyText.get(sessionId);
		lastReplyText.delete(sessionId);
		const prev = notifyActivityTimers.get(sessionId);
		if (prev !== void 0) clearTimeout(prev);
		notifyActivityTimers.set(sessionId, setTimeout(() => {
			notifyActivityTimers.delete(sessionId);
			(async () => {
				if (await hasRunningWork(ctx, sessionId)) return;
				const frame = reduceNotifyFrame(event, replyText);
				if (frame) pushNotifyFrame(withSessionId(frame, sessionId));
			})();
		}, ACTIVITY_GATE_DELAY_MS));
	};
	return {
		pushNotifyFrame,
		turnFlags,
		terminalTimers,
		lastTodoText,
		lastReplyText,
		toolsInFlight,
		cancelTerminalCleanup,
		scheduleTerminalCleanup,
		notifyActivityTimers,
		scheduleCompletionNotify
	};
}

//#endregion
//#region src/host/lock.ts
const LOCK_DEFAULT_TTL_MS = 2 * 60 * 1e3;
const LOCK_MIN_TTL_MS = 1 * 1e3;
const LOCK_MAX_TTL_MS = 30 * 60 * 1e3;
/** cause → 给人看的一句话（回执里的 message；reason 才是机器读的那个）。 */
const CAUSE_TEXT = {
	expired: "ロックの有効期限が切れました（更新されませんでした）",
	released: "ロックが解放されました",
	preempted: "ユーザー操作によりロックが解除されました（ドラッグ・クリック・非表示・終了）",
	unknown: "lock は現在有効なロック ID ではありません"
};
/** ttl 合法性说明（路由与决策层共用同一条规则，免得两处走样）。 */
const TTL_TEXT = `ttl は ${LOCK_MIN_TTL_MS}～${LOCK_MAX_TTL_MS} の範囲の有限な数値（ミリ秒）で指定してください`;
function normalizeLockTtl(ttl, fallback) {
	if (ttl === void 0 || ttl === null) return fallback;
	if (typeof ttl !== "number" || !Number.isFinite(ttl)) return null;
	if (ttl < LOCK_MIN_TTL_MS || ttl > LOCK_MAX_TTL_MS) return null;
	return ttl;
}
/** lockId 规范化：缺省 / null → 空串（= 没给，走新建那条路）；非字符串 → null（非法）。
*  空串按「没给」处理是有意的（与 image / url 的宽松口径一致）。 */
function normalizeLockId(v) {
	if (v === void 0 || v === null) return "";
	if (typeof v !== "string") return null;
	return v.trim();
}
var LockStore = class {
	constructor(opts) {
		this.locks = new Map();
		this.tombstones = new Map();
		this.seq = 0;
		this.now = opts?.now ?? Date.now;
		this.onChange = opts?.onChange ?? (() => {});
	}
	/**
	* 当前占用（懒判过期）。到点即视为没有：清记录、记墓碑、同步一次叶子。
	*
	* 读方法带一次副作用是有意的：叶子是渲染端唯一能看到的信号，而宿主这一侧没有任何定时器——
	* 任一动作端点或内部来源调一次本方法，过期的锁就会被清掉并如实写进 S；即便一次都没人调，
	* 渲染端也会按叶子里的 expiresAt 自己解除静止。
	*/
	current(petId) {
		const rec = this.locks.get(petId);
		if (rec === void 0) return null;
		if (this.now() < rec.expiresAt) return rec;
		this.drop(petId, rec, "expired");
		return null;
	}
	/** 这只宠物此刻是否被占用（宿主内部自动来源用它决定跳过；同样懒判过期）。 */
	locked(petId) {
		return this.current(petId) !== null;
	}
	/**
	* 当前是否有任意宠物被占用（测试 / 观测用，同 ./state 的 waiterCount）。
	*
	* 生产路径上没有人调它：占用期间要挡的两个全局段（sections.balance / sections.workStatus）是
	* 所有宠物共用一份，宿主跳过写入会连带静音别的宠物，所以那两处改由渲染端按宠物自己忽略。
	*/
	anyLocked() {
		for (const petId of [...this.locks.keys()]) if (this.current(petId) !== null) return true;
		return false;
	}
	/**
	* 动作端点的门禁（/anim、/broadcast、/position、/throw、/bubble/clear 共用）。
	*
	* 无锁时按有没有带编号分两条：没带 → 放行（没有占用的常态下，既有调用方一个字都不用改）；
	* 带了编号却查不到锁 → lock-lost。带了编号就说明调用方以为自己还持有，这时放行等于把「你把锁
	* 丢了」悄悄抹掉，它会以为演出还在继续。cause 从墓碑里取，从没建过锁就是 unknown。
	*/
	gate(petId, provided) {
		const rec = this.current(petId);
		if (rec !== null) {
			if (provided && provided === rec.lockId) return { ok: true };
			if (!provided) return {
				ok: false,
				reason: "lock-required",
				message: "このデスクトップペットは使用中のため、lock=<lockId> を指定する必要があります"
			};
			return {
				ok: false,
				reason: "lock-lost",
				cause: "unknown",
				message: CAUSE_TEXT.unknown
			};
		}
		if (!provided) return { ok: true };
		const cause = this.causeOf(petId, provided);
		return {
			ok: false,
			reason: "lock-lost",
			cause,
			message: CAUSE_TEXT[cause]
		};
	}
	/**
	* 取锁 / 续期（二合一：`lockId` 给了就是续期，没给就是新建；真值表见 openapi.yaml）。
	*
	* 「有 id + 当前无锁」一律报错，不复活：过期 / 被释放 / 被抢占之后拿旧编号来续期，不能借这条路
	* 把锁重新建起来——否则「我丢了锁」这件事会被悄悄抹掉，持锁者会以为演出还在继续。
	*/
	acquire(args) {
		const { petId } = args;
		const renewId = normalizeLockId(args.lockId);
		if (renewId === null) return {
			ok: false,
			reason: "bad-request",
			message: "lockId は文字列で指定してください"
		};
		const rec = this.current(petId);
		if (renewId) {
			if (rec === null || rec.lockId !== renewId) {
				const cause = rec === null ? this.causeOf(petId, renewId) : "unknown";
				return {
					ok: false,
					reason: "lock-lost",
					cause,
					message: CAUSE_TEXT[cause]
				};
			}
			const ttl$1 = normalizeLockTtl(args.ttl, rec.ttl);
			if (ttl$1 === null) return {
				ok: false,
				reason: "bad-request",
				message: TTL_TEXT
			};
			rec.ttl = ttl$1;
			rec.expiresAt = this.now() + ttl$1;
			this.onChange(petId, {
				locked: true,
				expiresAt: rec.expiresAt
			});
			return {
				ok: true,
				petId,
				lockId: rec.lockId,
				expiresAt: rec.expiresAt,
				renewed: true
			};
		}
		if (rec !== null) return {
			ok: false,
			reason: "locked",
			expiresAt: rec.expiresAt,
			message: "このデスクトップペットはすでに使用中です"
		};
		const ttl = normalizeLockTtl(args.ttl, LOCK_DEFAULT_TTL_MS);
		if (ttl === null) return {
			ok: false,
			reason: "bad-request",
			message: TTL_TEXT
		};
		const record = {
			lockId: this.newId(),
			ttl,
			expiresAt: this.now() + ttl
		};
		this.locks.set(petId, record);
		this.tombstones.delete(petId);
		this.onChange(petId, {
			locked: true,
			expiresAt: record.expiresAt
		});
		return {
			ok: true,
			petId,
			lockId: record.lockId,
			expiresAt: record.expiresAt,
			renewed: false
		};
	}
	/**
	* 释放。两种形态二选一：`lockId` = 持锁者收工（cause: released），
	* `force: true` = 渲染端在用户拖拽 / 点击 / 隐藏 / 关闭时调（cause: preempted）。
	*
	* 幂等：当前没有锁时回 ok（released: false）——「让锁消失」这个意图在空状态下已经成立；
	* 但有锁而 lockId 不匹配时必须报错（不许误放别人的锁），那是唯一一条释放也会失败的路。
	* force 只认严格 true：宽松口径会把误传当真，代价是撤掉别人的锁。
	*/
	release(args) {
		const { petId } = args;
		const force = args.force === true;
		const releaseId = normalizeLockId(args.lockId);
		if (releaseId === null) return {
			ok: false,
			reason: "bad-request",
			message: "lockId は文字列で指定してください"
		};
		if (force && releaseId) return {
			ok: false,
			reason: "bad-request",
			message: "lockId と force はどちらか一方だけ指定してください"
		};
		if (!force && !releaseId) return {
			ok: false,
			reason: "bad-request",
			message: "lockId または force のどちらかを指定してください"
		};
		const rec = this.current(petId);
		if (rec === null) return {
			ok: true,
			petId,
			released: false
		};
		if (!force && rec.lockId !== releaseId) return {
			ok: false,
			reason: "lock-lost",
			cause: "unknown",
			message: CAUSE_TEXT.unknown
		};
		this.drop(petId, rec, force ? "preempted" : "released");
		return {
			ok: true,
			petId,
			released: true
		};
	}
	/** 撤掉全部占用（插件卸载路径）：不这样做的话，渲染端要等 TTL 到点才解除静止。 */
	releaseAll() {
		for (const petId of [...this.locks.keys()]) {
			const rec = this.locks.get(petId);
			if (rec !== void 0) this.drop(petId, rec, "released");
		}
	}
	/** 撤锁并记墓碑（唯一改状态的出口：释放 / 抢占 / 过期都走它，保证叶子与墓碑不漏写）。 */
	drop(petId, rec, cause) {
		this.locks.delete(petId);
		this.tombstones.set(petId, {
			lockId: rec.lockId,
			cause
		});
		this.onChange(petId, { locked: false });
	}
	/** 墓碑查询：编号对得上就回它当初的 cause，否则 unknown（拿错编号 / 从来没有过）。 */
	causeOf(petId, lockId) {
		const stone = this.tombstones.get(petId);
		return stone !== void 0 && stone.lockId === lockId ? stone.cause : "unknown";
	}
	/** 新编号：`lk-<时间36>-<自增36>`（与 ./playback 的 playbackId 同一套，只保证一次运行内唯一）。 */
	newId() {
		return "lk-" + this.now().toString(36) + "-" + (++this.seq).toString(36);
	}
};

//#endregion
//#region src/host/plugin/pet-lookup.ts
function createPetLookup(deps) {
	const { configPaths, state } = deps;
	const lock = new LockStore({ onChange: (petId, data) => state.writePet(petId, "lock", data) });
	const pose = new PoseStore();
	const sleep = new SleepStore({ onChange: (petId, data) => state.writePet(petId, "sleep", data) });
	/** 该条目的睡觉拒绝台词。台词只有配置一个来源（默认值在 assets/config.jsonc，合并层负责回落）；
	*  池为空说明配置损坏，这时返回 undefined，宁可不说话也不在代码里另抄一份文案。 */
	const refuseText = (petId) => {
		try {
			const found = findPetInstance(readAllConfig(configPaths), petId);
			return pickSleepText(sleepTextsOf(found?.conf ?? {}).refuse);
		} catch {
			return void 0;
		}
	};
	/**
	* 睡觉闸门（手动触发与第三方调用共用）：在睡 → 弹一句拒绝台词并返回 `sleeping`；否则放行回 null。
	*
	* 持锁时让路：取锁时会先把宠物叫醒，正常情况下走不到这里；留着它是「锁叶子回到渲染端之前」
	* 那一小段竞态的兜底（宿主已受理锁、渲染端状态还没跟上）。
	* 拒绝台词写进 `say` 且 `anim: false`——睡觉期间不换动画，只弹气泡。
	*/
	const sleepBlocked = (petId) => {
		if (!sleep.sleeping(petId)) return null;
		if (lock.locked(petId)) return null;
		const text = refuseText(petId);
		if (text !== void 0) state.writePet(petId, "say", {
			text,
			anim: false
		});
		return failResult("sleeping", "デスクトップペットはおやすみ中です。先に起こしてください");
	};
	/**
	* `?surface=` 的参数级校验（缺省 / 非法 → `bad-request`）。放在读盘之前：必然失败的请求不碰磁盘；
	* 通过则给出收窄后的取值。
	*/
	const surfaceParam = (params) => {
		const want = normalizeSurface(params.get("surface"));
		if (want !== null) return {
			ok: true,
			want
		};
		return {
			ok: false,
			res: failResult("bad-request", SURFACE_TEXT)
		};
	};
	/**
	* `?surface=` 与该宠物 `display` 的对齐校验：不满足 → `pet-not-displayed`，并把实际 display
	* 原样回给调用方；放行回 null。
	* 这是前置校验，不是按面分发——指令照旧写进同一个叶子、两端内容完全一致。
	*/
	const surfaceMismatch = (pet, petId, want) => {
		const display = String(pet.display ?? "");
		if (displayCovers(want, display)) return null;
		return failResult("pet-not-displayed", petId + " の表示モードは " + display + " です。surface=" + want + " の条件を満たしていません", { display });
	};
	/**
	* 决策函数之后的 surface 校验（/anim、/broadcast、/bubble/clear、/position、/throw 共用）：
	* 这几条的 pet 解析住在各自决策模块里，所以按 petId 再查一次实例取 display。
	* 位置与 lockBlocked 一致——都在决策函数之后、任何副作用之前，顺序是「body → pet → surface → 锁」。
	*/
	const surfaceBlocked = (cfg, petId, params) => {
		const p = surfaceParam(params);
		if (!p.ok) return p.res;
		return surfaceMismatch(findPetInstance(cfg, petId)?.pet ?? {}, petId, p.want);
	};
	/**
	* 路由层的 pet 参数解析（/lock、/lock/release、/whisper、/chat 用；其余动作端点的同一套校验
	* 住在各自决策模块里，口径一致）：必填且必须真实存在。
	*
	* 两种失败分开报：没给 / 空串 → `pet-required`；给了但配置里没有 → `unknown-pet`。
	* 绝不默认退到列表第一只——落点会随用户 /pet 操作漂移，失败也不报，第三方无从预期。
	*
	* `cfg` 传惰性读取：pet 空串时不必碰磁盘（routes.test.ts 的「配置不可达」断言靠这个顺序钉住）。
	* `opts.surface` 只对会产生渲染端可见效果的端点开；/lock/release 与 /chat 的 GET 不开——
	* 释放必须永远能成功，读记忆与显示在哪一端无关。
	*/
	const requirePet = (params, cfg, opts) => {
		const fail = (reason, message) => ({
			ok: false,
			res: failResult(reason, message)
		});
		const petId = String(params.get("pet") ?? "").trim();
		if (!petId) return fail("pet-required", "pet は必須です。操作するデスクトップペットを指定してください");
		let want = null;
		if (opts?.surface === true) {
			const p = surfaceParam(params);
			if (!p.ok) return {
				ok: false,
				res: p.res
			};
			want = p.want;
		}
		const found = findPetInstance(cfg(), petId);
		if (!found) return fail("unknown-pet", "指定されたデスクトップペットが見つかりません：" + petId);
		if (want !== null) {
			const mismatch = surfaceMismatch(found.pet, petId, want);
			if (mismatch) return {
				ok: false,
				res: mismatch
			};
		}
		return {
			ok: true,
			petId,
			entry: found.entry,
			conf: found.conf,
			pet: found.pet
		};
	};
	/**
	* 动作端点的占用门禁（/anim、/broadcast、/position、/throw、/bubble/clear 共用）：放行回 null。
	* 无锁时按「有没有带 lock」分流：没带 → 放行（既有调用方零改动）；带了但查不到 → `lock-lost`。
	* 位置在决策函数之后：petId 要先解析出来才知道问哪只宠物的锁，而那时还没有任何副作用。
	*/
	const lockBlocked = (petId, params) => {
		const g = lock.gate(petId, String(params.get("lock") ?? ""));
		if (g.ok) return null;
		return failResult(g.reason, g.message, g.reason === "lock-lost" ? { cause: g.cause } : void 0);
	};
	return {
		lock,
		pose,
		sleep,
		sleepBlocked,
		sleepRefusalText: refuseText,
		surfaceBlocked,
		requirePet,
		lockBlocked
	};
}

//#endregion
//#region src/host/plugin/download-report.ts
function createDownloadReport(deps) {
	const { EXTERNAL_WORK_SESSION, nextExternalWorkSeq, publishWorkStatus, workStatus } = deps;
	/** Electron 下载日志的收尾槽位保留时长（ms）：够看清「就绪 / 失败」，又不让这条日志一直盖住
	*  随后真实的工作状态（终态档在渲染端本来也会 10s 自动收起气泡）。 */
	const DOWNLOAD_SLOT_CLEAR_MS = 12 * 1e3;
	let downloadSlotTimer = null;
	/**
	* 写一条 Electron 下载日志进工作状态：桌面版用户没有控制台，这是唯一能看到「后台在下什么」的地方。
	* 借外部写入槽 `api`（不新增 section）；先 setState 再 setTask（条目不存在时 setTask 直接返回 false），
	* seq 必须递增（同档位且 seq 未更新时 setState 短路），文案按 TASK_TEXT_MAX 截断。
	*/
	const reportDownload = (text, state, terminal = false) => {
		const points = Array.from(text);
		const task = points.length > TASK_TEXT_MAX ? `${points.slice(0, TASK_TEXT_MAX).join("")}…` : text;
		workStatus.setState(EXTERNAL_WORK_SESSION, state, nextExternalWorkSeq());
		workStatus.setTask(EXTERNAL_WORK_SESSION, task);
		publishWorkStatus();
		if (!terminal) return;
		if (downloadSlotTimer !== null) clearTimeout(downloadSlotTimer);
		downloadSlotTimer = setTimeout(() => {
			downloadSlotTimer = null;
			if (workStatus.clear(EXTERNAL_WORK_SESSION)) publishWorkStatus();
		}, DOWNLOAD_SLOT_CLEAR_MS);
		downloadSlotTimer.unref?.();
	};
	/** 停掉挂起的清槽定时器（插件卸载时调用）。 */
	const stopDownloadSlotTimer = () => {
		if (downloadSlotTimer !== null) {
			clearTimeout(downloadSlotTimer);
			downloadSlotTimer = null;
		}
	};
	return {
		reportDownload,
		stopDownloadSlotTimer
	};
}

//#endregion
//#region src/host/plugin/work-status-bridge.ts
function createWorkStatusBridge(deps) {
	const { state, workStatus, EXTERNAL_WORK_SESSION } = deps;
	const WORK_STATE_GAP_MS = 5e3;
	let publishedWork = "\0";
	let publishedState = null;
	let publishedWorkAt = 0;
	let workFlushTimer = null;
	const publishWorkStatus = () => {
		const snap = workStatus.snapshot();
		const key = String(snap.state) + "\0" + String(snap.task) + "\0" + String(snap.sessionId ?? "");
		if (key === publishedWork) return;
		const busyFlip = publishedState === "working" && snap.state === "result";
		const wait = WORK_STATE_GAP_MS - (Date.now() - publishedWorkAt);
		if (busyFlip && wait > 0) {
			workFlushTimer ?? (workFlushTimer = setTimeout(() => {
				workFlushTimer = null;
				publishWorkStatus();
			}, wait));
			return;
		}
		if (workFlushTimer !== null) {
			clearTimeout(workFlushTimer);
			workFlushTimer = null;
		}
		publishedWork = key;
		publishedState = snap.state;
		publishedWorkAt = Date.now();
		const sessionId = snap.sessionId === null || snap.sessionId === EXTERNAL_WORK_SESSION ? null : snap.sessionId;
		state.writeSection("workStatus", {
			state: snap.state,
			task: snap.task,
			sessionId
		});
	};
	/** 停掉挂起的补写定时器（插件卸载时调用）。 */
	const stopWorkStatusFlush = () => {
		if (workFlushTimer !== null) {
			clearTimeout(workFlushTimer);
			workFlushTimer = null;
		}
	};
	return {
		publishWorkStatus,
		stopWorkStatusFlush
	};
}

//#endregion
//#region src/host/todo/policy.ts
const MINUTE_MS = 60 * 1e3;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** 到期前的提醒档位：`[至少还剩多少毫秒, 提醒间隔]`，从宽到窄匹配。 */
const AHEAD_STEPS = [
	[3 * DAY_MS, DAY_MS],
	[DAY_MS, 12 * HOUR_MS],
	[6 * HOUR_MS, 4 * HOUR_MS],
	[HOUR_MS, HOUR_MS],
	[15 * MINUTE_MS, 20 * MINUTE_MS],
	[0, 5 * MINUTE_MS]
];
/** 逾期后的提醒间隔：1 天内 30 分钟一次，一周内 6 小时一次，再久就不再打扰。 */
const OVERDUE_FRESH_INTERVAL_MS = 30 * MINUTE_MS;
const OVERDUE_OLD_INTERVAL_MS = 6 * HOUR_MS;
/** 逾期超过这么久就不再提醒（待办仍留在清单里，等用户自己处理）。 */
const OVERDUE_STOP_MS = 7 * DAY_MS;
/** 距离到期还有这么久之前完全不提醒：一个月的远期事项不值得天天念。 */
const AHEAD_START_MS = 7 * DAY_MS;
/** 提醒文案里引用正文的长度上限（码点）：气泡放不下整条待办。 */
const REMINDER_TEXT_MAX = 18;
function reminderIntervalMs(remainingMs) {
	if (remainingMs <= 0) {
		const overdueBy = -remainingMs;
		if (overdueBy >= OVERDUE_STOP_MS) return Number.POSITIVE_INFINITY;
		return overdueBy >= DAY_MS ? OVERDUE_OLD_INTERVAL_MS : OVERDUE_FRESH_INTERVAL_MS;
	}
	if (remainingMs > AHEAD_START_MS) return Number.POSITIVE_INFINITY;
	for (const [minRemaining, interval] of AHEAD_STEPS) if (remainingMs >= minRemaining) return interval;
	return 5 * MINUTE_MS;
}
function nextReminderAt(todo, now) {
	if (todo.done || todo.dueAt === null) return null;
	const intervalNow = reminderIntervalMs(todo.dueAt - now);
	if (!Number.isFinite(intervalNow)) return null;
	if (todo.lastRemindedAt !== null) return todo.lastRemindedAt + intervalNow;
	const remainingAtCreation = todo.dueAt - todo.createdAt;
	if (remainingAtCreation > AHEAD_START_MS) return todo.createdAt + intervalNow;
	const intervalAtCreation = reminderIntervalMs(remainingAtCreation);
	const step = Math.min(Number.isFinite(intervalAtCreation) ? intervalAtCreation : 0, Math.max(0, remainingAtCreation));
	return todo.createdAt + step;
}
function pickReminder(todos, now) {
	let best = null;
	for (const todo of todos) {
		const at = nextReminderAt(todo, now);
		if (at === null || at > now) continue;
		if (best === null || at < best.at) {
			best = {
				todo,
				at
			};
			continue;
		}
		if (at === best.at) {
			const todoDue = todo.dueAt ?? Number.POSITIVE_INFINITY;
			const bestDue = best.todo.dueAt ?? Number.POSITIVE_INFINITY;
			if (todoDue < bestDue) best = {
				todo,
				at
			};
		}
	}
	return best;
}
function spanText(ms) {
	const minutes = Math.max(1, Math.round(Math.abs(ms) / MINUTE_MS));
	if (minutes < 60) return `${minutes}分`;
	const hours = Math.max(1, Math.round(minutes / 60));
	if (hours < 24) return `${hours}時間`;
	return `${Math.max(1, Math.round(hours / 24))}日`;
}
function truncateTodoText(text, max) {
	const chars = Array.from(text);
	return chars.length <= max ? text : chars.slice(0, max).join("") + "…";
}
function reminderText(todo, now) {
	const label = truncateTodoText(todo.text, REMINDER_TEXT_MAX);
	const dueAt = todo.dueAt ?? now;
	if (dueAt <= now) {
		if (now - dueAt < MINUTE_MS) return `「${label}」の時間だよ、忘れずにね`;
		return `「${label}」は${spanText(now - dueAt)}過ぎてるよ、忘れずにね`;
	}
	return `「${label}」まであと${spanText(dueAt - now)}だよ`;
}

//#endregion
//#region src/host/plugin/todo-reminders.ts
/** 巡检查找间隔（ms）：比最短提醒间隔（5 分钟）小一档即可，不必更密。 */
const TICK_MS = 60 * 1e3;
/** 提醒气泡停留时长（ms）：比默认 10 秒久一点，欠着的事值得多看两眼。 */
const BUBBLE_DURATION_MS = 15 * 1e3;
function pickReminderSpeaker(pets, isLocked, isSleeping = () => false) {
	let desktopOnly = null;
	for (const pet of pets) {
		const petId = String(pet.id ?? "");
		if (petId === "") continue;
		if (pet.display === "none") continue;
		if (isLocked(petId)) continue;
		if (isSleeping(petId)) continue;
		if (pet.display === "web" || pet.display === "both") return petId;
		desktopOnly ?? (desktopOnly = petId);
	}
	return desktopOnly;
}
async function tickTodoReminders(deps) {
	if (deps.hasListener !== void 0 && !deps.hasListener()) return;
	const now = deps.now?.() ?? Date.now();
	const due = pickReminder(await deps.todos.list(), now);
	if (due === null) return;
	const pets = deps.effectivePetList();
	const speaker = pickReminderSpeaker(pets, (petId) => deps.lock.locked(petId), (petId) => deps.isSleeping?.(petId) ?? false);
	if (speaker === null) return;
	const display = String(pets.find((pet) => String(pet.id ?? "") === speaker)?.display ?? "");
	const voiceTo = deps.isVoiceTodoEnabled() ? pickVoiceSurface(display) : null;
	deps.state.writePet(speaker, "say", {
		text: reminderText(due.todo, now),
		duration: BUBBLE_DURATION_MS,
		...voiceTo ? { voiceTo } : {}
	});
	await deps.todos.markReminded(due.todo.id, now);
	const remainingSec = due.todo.dueAt === null ? 0 : Math.round((due.todo.dueAt - now) / 1e3);
	deps.log.info(`[dsh-pet] 待办提醒 todo=${due.todo.id} pet=${speaker} 剩余=${remainingSec}s`);
}
function registerTodoReminders(deps) {
	const { ctx, effectivePetList, isVoiceTodoEnabled, lock, log, sleep, state, todos, waiterCount } = deps;
	/** 一拍：失败只打日志，不让循环停摆。 */
	const tick = async () => {
		try {
			await tickTodoReminders({
				effectivePetList,
				hasListener: () => waiterCount() > 0,
				isSleeping: (petId) => sleep.sleeping(petId),
				isVoiceTodoEnabled,
				lock,
				log,
				state,
				todos
			});
		} catch (error) {
			log.warn("[dsh-pet] 待办提醒失败：" + (error instanceof Error ? error.message : String(error)));
		}
	};
	ctx.effect(() => {
		let disposed = false;
		let timer = null;
		/** 排下一拍；已卸载就不再排。 */
		function arm() {
			if (disposed) return;
			timer = setTimeout(() => void run(), TICK_MS);
		}
		/** 跑一拍再排下一拍：启动即检查一次，不等第一个周期。 */
		async function run() {
			timer = null;
			await tick();
			arm();
		}
		run();
		return () => {
			disposed = true;
			if (timer !== null) clearTimeout(timer);
		};
	}, "dsh-pet: todo reminders");
}

//#endregion
//#region src/host/balance/providers/deepseek-official.ts
const DEEPSEEK_OFFICIAL_PROVIDER_ID = "deepseek-official";
const deepseekOfficial = {
	id: DEEPSEEK_OFFICIAL_PROVIDER_ID,
	name: "DeepSeek 公式",
	credential: {
		mode: "ref",
		ref: "DEEPSEEK_API_KEY"
	},
	timeoutMs: QUERY_BUDGET_MS,
	async fetch({ key, provider }) {
		const res = await fetchWithRetry("https://api.deepseek.com/user/balance", key);
		if (!res.ok) throw new Error("DeepSeek の残高 API が HTTP " + res.status + " を返しました");
		const body = await res.json();
		const infos = body?.balance_infos;
		if (!Array.isArray(infos) || infos.length === 0) throw new Error("dsh-pet: DeepSeek の残高レスポンスに balance_infos がありません");
		const wallets = infos.map((raw) => {
			const w = obj(raw) ?? {};
			const currency = str$1(w.currency, "currency");
			const fullBalance = deepseekFullBalance(currency);
			return {
				currency,
				total: str$1(w.total_balance, "total_balance"),
				granted: str$1(w.granted_balance, "granted_balance"),
				toppedUp: str$1(w.topped_up_balance, "topped_up_balance"),
				...fullBalance === void 0 ? {} : { fullBalance }
			};
		});
		return {
			ok: true,
			provider,
			shape: "money",
			data: {
				wallets,
				tier: deepseekPricingTier()
			}
		};
	}
};
function ensureDeepseekOfficialProvider() {
	if (resolveBalanceProvider(DEEPSEEK_OFFICIAL_PROVIDER_ID)) return;
	registerBalanceProvider(deepseekOfficial);
}

//#endregion
//#region src/host/balance/providers/opencode-go.ts
const OPENCODE_GO_PROVIDER_ID = "opencode-go";
/** 各窗口满额度（USD）：滚动 12、周 30、月 60；接口不回传，属业务常量。 */
const QUOTA_USD = {
	rolling: 12,
	weekly: 30,
	monthly: 60
};
/** 滚动窗的展示名：本服务商是 5 小时。 */
const ROLLING_LABEL = "5h";
const opencodeGo = {
	id: OPENCODE_GO_PROVIDER_ID,
	name: "opencode Go",
	credential: {
		mode: "ref",
		ref: "OPENCODE_GO_API_KEY"
	},
	timeoutMs: QUERY_BUDGET_MS,
	async fetch({ key, provider }) {
		const res = await fetchWithRetry("https://opencode.ai/zen/go/v1/usage", key);
		if (!res.ok) throw new Error("OpenCode の usage API が HTTP " + res.status + " を返しました");
		const body = await res.json();
		const usage = body?.usage;
		if (!usage || typeof usage !== "object") throw new Error("dsh-pet: OpenCode の usage レスポンスに usage がありません");
		const u = usage;
		const rolling = u.rolling, weekly = u.weekly, monthly = u.monthly;
		if (!rolling || !weekly || !monthly) throw new Error("dsh-pet: OpenCode の usage レスポンスに利用枠がありません");
		return {
			ok: true,
			provider,
			shape: "windows",
			data: {
				rolling: num(rolling.percent, "rolling.percent"),
				weekly: num(weekly.percent, "weekly.percent"),
				monthly: num(monthly.percent, "monthly.percent"),
				rollingCapUsd: QUOTA_USD.rolling,
				weeklyCapUsd: QUOTA_USD.weekly,
				monthlyCapUsd: QUOTA_USD.monthly,
				rollingLabel: ROLLING_LABEL,
				rollingResetsAt: str$1(rolling.resetsAt, "rolling.resetsAt"),
				weeklyResetsAt: str$1(weekly.resetsAt, "weekly.resetsAt"),
				monthlyResetsAt: str$1(monthly.resetsAt, "monthly.resetsAt")
			}
		};
	}
};
function ensureOpencodeGoProvider() {
	if (resolveBalanceProvider(OPENCODE_GO_PROVIDER_ID)) return;
	registerBalanceProvider(opencodeGo);
}

//#endregion
//#region src/host/voice/builtin-deepseek-asr.ts
const DEEPSEEK_ASR_PROVIDER_ID = "deepseek";
/** 官方接口地址；整段上传、整段返回，不支持流式。 */
const ASR_ENDPOINT = "https://api.deepseek.com/v1/tools/asr";
function createDeepseekAsrProvider(deps) {
	return {
		id: DEEPSEEK_ASR_PROVIDER_ID,
		name: "DeepSeek",
		timeoutMs: 6e4,
		async transcribe({ audio, signal }) {
			const key = await deps.resolveKey();
			if (!key) throw new SpeechUnavailableError("DEEPSEEK_API_KEY が設定されていません");
			const form = new FormData();
			form.append("file", new Blob([audio.slice()], { type: "audio/wav" }), "speech.wav");
			const res = await fetch(ASR_ENDPOINT, {
				method: "POST",
				headers: { authorization: `Bearer ${key}` },
				body: form,
				signal
			});
			if (!res.ok) throw new Error(`DeepSeek の音声認識 API が HTTP ${res.status} を返しました`);
			const body = await res.json();
			if (typeof body?.text !== "string") throw new Error("DeepSeek の音声認識レスポンスの形式が不正です");
			return body.text;
		}
	};
}
function ensureDeepseekAsrProvider(deps) {
	if (resolveSpeechProvider(DEEPSEEK_ASR_PROVIDER_ID)) return;
	registerSpeechProvider(createDeepseekAsrProvider(deps));
}

//#endregion
//#region src/host/voice/builtin-deepseek-tts.ts
const DEEPSEEK_TTS_PROVIDER_ID = "deepseek";
/** 官方接口地址；音频随着合成流式返回，这里整段收下再交给缓存层。 */
const TTS_ENDPOINT = "https://api.deepseek.com/v1/tools/tts";
/** 官方声明的音色：`id` 就是请求里的 `voice_id`，其余字段只用于展示。 */
const VOICES$1 = [{
	id: "stella",
	name: "ステラ",
	tag: "女性の声"
}, {
	id: "tide",
	name: "タイド",
	tag: "男性の声"
}];
function createDeepseekTtsProvider(deps) {
	return {
		id: DEEPSEEK_TTS_PROVIDER_ID,
		name: "DeepSeek",
		voices: VOICES$1,
		format: "wav",
		timeoutMs: 6e4,
		async synthesize({ text, voice, signal }) {
			const key = await deps.resolveKey();
			if (!key) throw new Error("DEEPSEEK_API_KEY が設定されていません");
			const res = await fetch(TTS_ENDPOINT, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${key}`
				},
				body: JSON.stringify({
					text,
					voice_id: voice,
					format: "wav"
				}),
				signal
			});
			if (!res.ok) throw new Error(`DeepSeek の音声合成 API が HTTP ${res.status} を返しました`);
			return new Uint8Array(await res.arrayBuffer());
		}
	};
}
function ensureDeepseekTtsProvider(deps) {
	if (resolveVoice(limitedVoiceId(DEEPSEEK_TTS_PROVIDER_ID, VOICES$1[0].id))) return;
	registerVoiceProvider(createDeepseekTtsProvider(deps));
}

//#endregion
//#region src/host/voice/builtin-dsh.ts
const DSH_SPEECH_PROVIDER_ID = "dsh";
/** 宿主 `transcribe` 的 signal 是必填的，而契约里可选：没有时用这个永不中止的信号。 */
const NEVER_ABORT = new AbortController().signal;
/**
* 可用的就绪阶段。
*
* `standby` 是资源已就绪、等录音时才唤醒引擎——和 `ready` 一样能立刻用；
* 其余（unprepared / downloading / failed / cancelled）才是真的不可用。
*/
const USABLE_PHASES = new Set(["ready", "standby"]);
function createDshSpeechProvider(deps) {
	return {
		id: DSH_SPEECH_PROVIDER_ID,
		name: "DSH 音声プラグイン",
		async transcribe({ audio, signal }) {
			const speech = deps.speechToText();
			if (speech === void 0 || typeof speech.transcribe !== "function") throw new SpeechUnavailableError("ホストに音声認識サービスがありません");
			if (speech.listProviders().length === 0) throw new SpeechUnavailableError("ホストに有効な音声認識プロバイダーがありません");
			const providers$4 = speech.snapshot?.()?.providers ?? [];
			const isAnyUsable = providers$4.length === 0 || providers$4.some((item) => USABLE_PHASES.has(String(item.preparation?.phase)));
			if (!isAnyUsable) throw new SpeechUnavailableError("音声認識プロバイダーの準備ができていません");
			const result = await speech.transcribe(speech.resolve({ audio }), signal ?? NEVER_ABORT);
			if (typeof result?.text !== "string") throw new Error("ホストの音声認識サービスから不正な文字起こし結果が返されました");
			return result.text;
		}
	};
}
function ensureDshSpeechProvider(deps) {
	if (resolveSpeechProvider(DSH_SPEECH_PROVIDER_ID)) return;
	registerSpeechProvider(createDshSpeechProvider(deps));
}

//#endregion
//#region src/host/voice/edge.ts
/** 依赖自带的静默超时（ms）：每来一帧就重置，只能防卡死，不能当总时限用。 */
const SYNTHESIS_TIMEOUT_MS = 15e3;
var VoiceSynthError = class extends Error {
	constructor(message) {
		super(message);
		this.name = "VoiceSynthError";
	}
};
async function synthesize({ signal, text, voice, rate }) {
	try {
		const mod = await import("@andresaya/edge-tts");
		const EdgeTTS = mod.EdgeTTS ?? mod.default?.EdgeTTS;
		if (!EdgeTTS) throw new VoiceSynthError("EdgeTTS が依存パッケージからエクスポートされていません");
		const tts = new EdgeTTS();
		const result = await tts.generate(text, voice, {
			rate,
			signal,
			timeout: SYNTHESIS_TIMEOUT_MS
		});
		return result.audio;
	} catch (error) {
		throw new VoiceSynthError(error instanceof Error ? error.message : String(error));
	}
}

//#endregion
//#region src/host/voice/voices.ts
const VOICES = [{
	id: "ja-JP-NanamiNeural",
	name: "ナナミ",
	tag: "女性・標準",
	default: true
}, {
	id: "ja-JP-KeitaNeural",
	name: "ケイタ",
	tag: "男性・落ち着き",
	default: false
}];
const DEFAULT_VOICE = "ja-JP-NanamiNeural";

//#endregion
//#region src/host/voice/builtin-edge.ts
const EDGE_PROVIDER_ID = "edge";
/**
* 内置实现的单次合成上限（ms）。
*
* 比依赖自带的 15s 静默超时更宽：那个超时每来一帧就重置，只能防卡死，
* 长文本在正常网络下也可能超过 15s。
*/
const EDGE_TIMEOUT_MS = 28e3;
const EDGE_PROVIDER = {
	id: EDGE_PROVIDER_ID,
	name: "Edge",
	voices: VOICES.map((voice) => ({
		id: voice.id,
		name: voice.name,
		tag: voice.tag
	})),
	format: "mp3",
	timeoutMs: EDGE_TIMEOUT_MS,
	synthesize
};
function ensureEdgeProvider() {
	if (resolveVoice(limitedVoiceId(EDGE_PROVIDER_ID, DEFAULT_VOICE))) return;
	registerVoiceProvider(EDGE_PROVIDER);
}

//#endregion
//#region src/host/voice/cache.ts
const CACHE_MAX_BYTES = 20 * 1024 * 1024;
const CACHE_MAX_FILES = 200;
const FORMAT_INFO = {
	mp3: {
		ext: ".mp3",
		mime: "audio/mpeg"
	},
	wav: {
		ext: ".wav",
		mime: "audio/wav"
	}
};
/** 淘汰时要统计的扩展名；漏掉一种，那种文件就永远删不掉。 */
const CACHED_EXTENSIONS = Object.values(FORMAT_INFO).map((info) => info.ext);
function cachePath(userRoot, key, format) {
	return join(userRoot, "voice-cache", key + FORMAT_INFO[format].ext);
}
function cacheKey(voiceId, rate, text) {
	return createHash("sha1").update(`${voiceId}\n${rate}\n${text}`).digest("hex");
}
async function ensureCacheDir(userRoot) {
	const dir = join(userRoot, "voice-cache");
	await mkdir(dir, { recursive: true });
	return dir;
}
async function pruneCache(dir, limits = {}) {
	const maxBytes = limits.maxBytes ?? CACHE_MAX_BYTES;
	const maxFiles = limits.maxFiles ?? CACHE_MAX_FILES;
	let names;
	try {
		names = await readdir(dir);
	} catch {
		return 0;
	}
	const entries = [];
	for (const name$1 of names) {
		if (!CACHED_EXTENSIONS.some((ext) => name$1.endsWith(ext))) continue;
		const file = join(dir, name$1);
		try {
			const info = await stat(file);
			entries.push({
				file,
				size: info.size,
				mtimeMs: info.mtimeMs
			});
		} catch {}
	}
	entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
	let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
	let totalFiles = entries.length;
	let removed = 0;
	for (const entry of entries) {
		if (totalBytes <= maxBytes && totalFiles <= maxFiles) break;
		try {
			await rm(entry.file, { force: true });
			removed += 1;
			totalBytes -= entry.size;
			totalFiles -= 1;
		} catch {}
	}
	return removed;
}

//#endregion
//#region src/host/voice/speak.ts
const MAX_TEXT_CHARS = 500;
const MAX_QUEUE = 3;
/** 语速表达式：`+N%` 或 `-N%`。 */
const RATE_PATTERN = /^[+-]\d{1,3}%$/;
/** 语速下界（百分比）。 */
const RATE_MIN_PERCENT = -50;
/** 语速上界（百分比）。 */
const RATE_MAX_PERCENT = 100;
/** 排队超过这么久还没轮到就丢弃（ms）：比客户端等合成结果的上限（30s）略短，超了它早已放弃。 */
const STALE_WAIT_MS = 28e3;
/** 校验请求体；只认 `text` / `voice` / `rate` 三个字段，其余忽略。 */
function parseSpeakInput(raw) {
	const body = raw && typeof raw === "object" ? raw : {};
	const text = typeof body.text === "string" ? body.text.trim() : "";
	if (!text) return {
		ok: false,
		message: "text は必須です"
	};
	if (text.length > MAX_TEXT_CHARS) return {
		ok: false,
		message: `text が長すぎます（最大 ${MAX_TEXT_CHARS} 文字）`
	};
	const voice = body.voice;
	if (voice !== void 0 && typeof voice !== "string") return {
		ok: false,
		message: "voice は文字列で指定してください"
	};
	const rate = body.rate === void 0 ? "+0%" : body.rate;
	if (typeof rate !== "string" || !RATE_PATTERN.test(rate)) return {
		ok: false,
		message: "rate は +0% や -10% のような形式で指定してください"
	};
	const percent = Number(rate.slice(0, -1));
	if (!Number.isFinite(percent) || percent < RATE_MIN_PERCENT || percent > RATE_MAX_PERCENT) return {
		ok: false,
		message: `rate が範囲外です（${RATE_MIN_PERCENT}%～+${RATE_MAX_PERCENT}%）`
	};
	const ratePercent = percent === 0 ? 0 : percent;
	return {
		ok: true,
		value: {
			text,
			rate: ratePercent,
			...voice === void 0 ? {} : { voice }
		}
	};
}
/** 断言用：丢弃分支只经这里构造，避免各处手写同一句文案。 */
function dropped() {
	return {
		ok: false,
		reason: "voice-busy",
		message: "待ち時間が長すぎるため、処理を破棄しました"
	};
}
function isQueueStale(queuedMs, nowMs, waitMs = STALE_WAIT_MS) {
	return nowMs - queuedMs > waitMs;
}
/** 给一个 Promise 套超时；超时 reject，原 Promise 不被取消（实现自己该处理放弃）。 */
function withTimeout(task, timeoutMs) {
	return new Promise((resolve$1, reject) => {
		const timer = setTimeout(() => reject(new Error("音声プロバイダーの処理がタイムアウトしました")), timeoutMs);
		timer.unref?.();
		task.then((value) => {
			clearTimeout(timer);
			resolve$1(value);
		}, (error) => {
			clearTimeout(timer);
			reject(error);
		});
	});
}
/**
* 先写 `<target>.part` 再改名：`target` 一旦出现就是完整文件。
*
* 不这样做的话，写盘中途失败会留下非空半截文件，而缓存命中只判「文件存在且非空」，
* 那半截音频会被当成有效结果一直命中。
*/
async function writeAtomically(target, bytes) {
	const staging = `${target}.part`;
	try {
		await writeFile(staging, bytes);
		await rename(staging, target);
	} catch (error) {
		await rm(staging, { force: true }).catch(() => void 0);
		throw error;
	}
}
function createVoiceService(options) {
	const { userRoot, log, configuredVoice } = options;
	const staleWaitMs = options.staleWaitMs ?? STALE_WAIT_MS;
	/** 已占用的队列名额（含正在跑的那个）。 */
	let queueUsed = 0;
	/** 串行链：上一件事收尾（成功或失败）后才轮到下一件。 */
	let chain = Promise.resolve();
	/** 把一次合成排进串行链；无论成败都释放名额。 */
	function enqueue(task) {
		queueUsed += 1;
		const run = chain.then(task, task);
		chain = run.then(() => void 0, () => void 0);
		return run.finally(() => {
			queueUsed -= 1;
		});
	}
	/** 缓存命中返回文件路径；不存在或空文件返回 undefined。 */
	async function findCached(target) {
		try {
			const info = await stat(target);
			return info.isFile() && info.size > 0 ? target : void 0;
		} catch {
			return void 0;
		}
	}
	/** 校验请求、解析音色、算出落盘目标；任何一步不成立都直接给出可回给调用方的结论。 */
	function prepareCall(raw) {
		const parsed = parseSpeakInput(raw);
		if (!parsed.ok) return {
			ok: false,
			result: {
				ok: false,
				reason: "bad-request",
				message: parsed.message
			}
		};
		const { text, rate } = parsed.value;
		const limitedId = parsed.value.voice ?? configuredVoice?.();
		if (!limitedId) return {
			ok: false,
			result: {
				ok: false,
				reason: "bad-request",
				message: "voice を指定してください"
			}
		};
		const resolved = resolveVoice(limitedId);
		if (!resolved) return {
			ok: false,
			result: {
				ok: false,
				reason: "bad-request",
				message: `voice が見つかりません: ${limitedId}`
			}
		};
		const format = resolved.provider.format ?? "mp3";
		return {
			ok: true,
			text,
			rate,
			resolved,
			format,
			target: cachePath(userRoot, cacheKey(limitedId, rate, text), format),
			contentType: FORMAT_INFO[format].mime
		};
	}
	/** 排队、合成、原子落盘；失败已归一成结论，不向外抛。 */
	async function runSynthesis(call) {
		const { text, rate, resolved, target } = call;
		const { provider, voice } = resolved;
		const queue = { dropped: false };
		const queuedMs = Date.now();
		const startedMs = queuedMs;
		try {
			await enqueue(async () => {
				if (isQueueStale(queuedMs, Date.now(), staleWaitMs)) {
					queue.dropped = true;
					return;
				}
				const dir = await ensureCacheDir(userRoot);
				const timeoutMs = provider.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
				const bytes = await withTimeout(provider.synthesize({
					text,
					voice: voice.id,
					rate,
					signal: AbortSignal.timeout(timeoutMs)
				}), timeoutMs);
				if (bytes.length === 0) throw new Error("音声プロバイダーから空の音声データが返されました");
				await writeAtomically(target, bytes);
				await pruneCache(dir);
			});
		} catch (error) {
			log?.warn?.(`[dsh-pet] voice speak: failed chars=${text.length} voice=${resolved.limitedId} ms=${Date.now() - startedMs} reason=${error instanceof Error ? error.message : String(error)}`);
			return {
				ok: false,
				reason: "generate-error",
				message: "音声の合成に失敗しました"
			};
		}
		if (queue.dropped) {
			log?.warn?.(`[dsh-pet] voice speak: dropped chars=${text.length} voice=${resolved.limitedId} queued=${Date.now() - queuedMs}ms`);
			return dropped();
		}
		log?.info?.(`[dsh-pet] voice speak: cache=miss chars=${text.length} voice=${resolved.limitedId} ms=${Date.now() - startedMs}`);
		return {
			ok: true,
			file: target,
			contentType: call.contentType
		};
	}
	async function speak(raw) {
		const call = prepareCall(raw);
		if (!call.ok) return call.result;
		const cached$2 = await findCached(call.target);
		if (cached$2) {
			log?.info?.(`[dsh-pet] voice speak: cache=hit chars=${call.text.length} voice=${call.resolved.limitedId}`);
			return {
				ok: true,
				file: cached$2,
				contentType: call.contentType
			};
		}
		if (queueUsed >= MAX_QUEUE) {
			log?.warn?.(`[dsh-pet] voice speak: queue full (max ${MAX_QUEUE}) chars=${call.text.length} voice=${call.resolved.limitedId}`);
			return {
				ok: false,
				reason: "voice-busy",
				message: "音声合成の待ち行列がいっぱいです。しばらくしてからお試しください"
			};
		}
		return runSynthesis(call);
	}
	return {
		list: listCatalog,
		speak
	};
}

//#endregion
//#region src/host/voice/hear.ts
const MAX_AUDIO_BYTES = 7 * 1024 * 1024;
/** base64 字面量：`Buffer.from` 解码很宽松，先按字母表与补齐规则挡掉脏数据。 */
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
/**
* 校验请求体；只认 `audio` 与 `provider` 两个字段，其余忽略。
*
* @param raw - 已解析的请求体。
* @returns 已解码的音频字节；任何字段不合法时给出可直接回给调用方的说明。
*/
function parseHearInput(raw) {
	const body = raw && typeof raw === "object" ? raw : {};
	const encoded = typeof body.audio === "string" ? body.audio.trim() : "";
	if (encoded === "") return {
		ok: false,
		message: "audio を指定してください"
	};
	if (!BASE64_PATTERN.test(encoded) || encoded.replace(/=+$/, "").length % 4 === 1) return {
		ok: false,
		message: "audio は base64 文字列で指定してください"
	};
	const audio = new Uint8Array(Buffer.from(encoded, "base64"));
	if (audio.byteLength === 0) return {
		ok: false,
		message: "audio が空です"
	};
	if (audio.byteLength > MAX_AUDIO_BYTES) return {
		ok: false,
		message: `audio が大きすぎます（上限 ${MAX_AUDIO_BYTES} バイト）`
	};
	const provider = body.provider;
	if (provider !== void 0 && (typeof provider !== "string" || provider.trim() === "")) return {
		ok: false,
		message: "provider は空でない文字列で指定してください"
	};
	return {
		ok: true,
		value: {
			audio,
			...provider === void 0 ? {} : { provider: provider.trim() }
		}
	};
}
/**
* 给一次识别套上超时与调用方中止，把结论收敛成「值或一句说明」。
*
* @param signal - 调用方中止信号（连接断开）。
* @param timeoutMs - 超时上限。
* @param task - 真正执行识别的函数。
* @returns 成功给任务的值；超时、抛错或能力缺失给分类后的说明。
*/
async function withDeadline(signal, timeoutMs, task) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	timer.unref();
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	let onDeadline;
	const deadline = new Promise((_, reject) => {
		onDeadline = () => reject(new Error("音声の文字起こしが中断されました"));
		controller.signal.addEventListener("abort", onDeadline, { once: true });
	});
	try {
		return {
			ok: true,
			value: await Promise.race([task(controller.signal), deadline])
		};
	} catch (error) {
		return {
			ok: false,
			unavailable: error instanceof SpeechUnavailableError,
			message: error instanceof Error ? error.message : String(error)
		};
	} finally {
		clearTimeout(timer);
		if (onDeadline !== void 0) controller.signal.removeEventListener("abort", onDeadline);
		signal?.removeEventListener("abort", onAbort);
	}
}
function createHearService(options) {
	return {
		list: listSpeechCatalog,
		async hear(raw, signal) {
			const parsed = parseHearInput(raw);
			if (!parsed.ok) return {
				ok: false,
				reason: "bad-request",
				message: parsed.message
			};
			const providerId = parsed.value.provider ?? options.configuredProvider?.();
			if (!providerId) return {
				ok: false,
				reason: "bad-request",
				message: "provider を指定してください"
			};
			const provider = resolveSpeechProvider(providerId);
			if (!provider) return {
				ok: false,
				reason: "bad-request",
				message: `provider が見つかりません: ${providerId}`
			};
			const timeoutMs = provider.timeoutMs ?? options.timeoutMs ?? DEFAULT_SPEECH_TIMEOUT_MS;
			const run = await withDeadline(signal, timeoutMs, (inner) => provider.transcribe({
				audio: parsed.value.audio,
				signal: inner
			}));
			if (!run.ok) return {
				ok: false,
				reason: run.unavailable ? "unsupported" : "generate-error",
				message: run.message
			};
			if (typeof run.value !== "string") return {
				ok: false,
				reason: "generate-error",
				message: "音声認識プロバイダーから不正な文字起こし結果が返されました"
			};
			return {
				ok: true,
				text: run.value
			};
		}
	};
}

//#endregion
//#region src/host/index.ts
const name = "pet";
const inject = [
	"webServer",
	"agentDefaultModel",
	"credentials",
	"llm",
	"commands",
	"connection"
];
/** 検索クエリの書き換えプロンプト：直近数ターンから指示語を補い、検索に使える 1 行だけを返します。説明も改行も不要です。 */
const REWRITE_QUERY_SYSTEM = "ユーザーのこの発言を、長期記憶を検索するための 1 つのクエリに書き換えてください。直近数ターンの会話から「それ」「あれ」「続き」などの指示語を補い、検索に必要な名詞と限定語は残し、挨拶・感動詞・呼びかけは削ります。説明や引用符、改行は入れず、クエリ本体だけを出力してください。";
function apply(ctx) {
	const setup = createHostSetup(ctx);
	const { userRoot, log, configPaths, thumbUserRoot, memeDirsFor, standaloneAiPolicy, standaloneAiBalance, state, playback, workStatus, EXTERNAL_WORK_SESSION, nextExternalWorkSeq } = setup;
	const workStatusBridge = createWorkStatusBridge({
		state,
		workStatus,
		EXTERNAL_WORK_SESSION
	});
	const { publishWorkStatus, stopWorkStatusFlush } = workStatusBridge;
	const downloadReport = createDownloadReport({
		EXTERNAL_WORK_SESSION,
		nextExternalWorkSeq,
		publishWorkStatus,
		workStatus
	});
	const { reportDownload, stopDownloadSlotTimer } = downloadReport;
	const petLookup = createPetLookup({
		state,
		configPaths
	});
	const { lock, sleep, sleepRefusalText } = petLookup;
	const sessionNotify = createSessionNotify({
		ctx,
		publishWorkStatus,
		state,
		workStatus
	});
	const { pushNotifyFrame, turnFlags, terminalTimers, lastTodoText, lastReplyText, toolsInFlight, cancelTerminalCleanup, scheduleTerminalCleanup, notifyActivityTimers, scheduleCompletionNotify } = sessionNotify;
	setCityProvider(() => {
		const city = readAllConfig(configPaths).main?.environmentCity;
		return typeof city === "string" && city.trim() !== "" ? city.trim() : void 0;
	});
	const chatMemory = createChatMemory({
		ctx,
		configPaths,
		log,
		memeDirsFor,
		playback,
		state,
		userRoot
	});
	const { lastWhisperAt, publishWhisper, publishSleepTalk, chatWithPet, getActivePetId, setActivePetId } = chatMemory;
	const balancePoll = createBalancePoll({
		ctx,
		configPaths,
		getActivePetId,
		log,
		state,
		standaloneAiBalance
	});
	const { effectivePetList, balancePeriodSec, whisperPeriodSec, refreshBalance, resolveActivePetId, petDisplayName } = balancePoll;
	const todos = new TodoStore({
		file: join(userRoot, TODO_FILE_NAME),
		log
	});
	const notes = new NoteStore({
		file: join(userRoot, NOTE_FILE_NAME),
		log
	});
	const desktopHelper = createDesktopHelper({
		ctx,
		configPaths,
		effectivePetList,
		log,
		reportDownload,
		thumbUserRoot,
		getHandlePetRoute: () => httpRoute.handlePetRoute
	});
	const { startHelper, stopHelperAndWait, markDisposed } = desktopHelper;
	ensureOpencodeGoProvider();
	ensureCommandCodeProvider();
	ensureDeepseekOfficialProvider();
	ensureDeepseekAccountProvider();
	ensureEdgeProvider();
	ensureDshSpeechProvider({ speechToText: () => setup.optionalService("speechToText") });
	const resolveDeepseekKey = async () => {
		const dedicated = setup.standaloneDeepseekKey();
		if (dedicated) return dedicated;
		const standalone = setup.standaloneAiBalance();
		if (standalone?.provider === DEEPSEEK_OFFICIAL_PROVIDER_ID && standalone.apiKey) return standalone.apiKey;
		const resolved = await ctx.credentials.resolve(credentialRef("DEEPSEEK_API_KEY"));
		return resolved?.value;
	};
	ensureDeepseekTtsProvider({ resolveKey: resolveDeepseekKey });
	ensureDeepseekAsrProvider({ resolveKey: resolveDeepseekKey });
	/** 設定の長期記憶セクションを読む：毎回読み直し、設定変更後に再起動不要。 */
	const memoryBlock = () => {
		const block = readAllConfig(configPaths).main?.memory;
		return block && typeof block === "object" ? block : {};
	};
	/** `memory.powercontext` の 1 項目を読む。セクション欠落や型違いは既定値へ。 */
	const powerContextField = (key) => {
		const conf = memoryBlock().powercontext;
		if (!conf || typeof conf !== "object") return "";
		const value = conf[key];
		return typeof value === "string" ? value : "";
	};
	ensurePowerContextMemory({
		endpoint: () => powerContextField("endpoint"),
		token: () => powerContextField("token"),
		rewrite: async ({ userText, history }) => {
			const conf = memoryBlock().powercontext;
			const enabled = conf && typeof conf === "object" && conf.optimizeQuery === true;
			if (!enabled) return void 0;
			const result = await generateChat({
				ctx,
				system: REWRITE_QUERY_SYSTEM,
				history,
				userText,
				pool: [],
				actions: []
			});
			return result.ok ? result.text : void 0;
		}
	});
	const deps = {
		...setup,
		...petLookup,
		...workStatusBridge,
		...chatMemory,
		...balancePoll,
		...desktopHelper,
		...sessionNotify,
		ctx,
		todos,
		notes,
		environment: (opts) => currentEnvironment({
			force: opts?.fresh === true,
			...opts?.city === void 0 ? {} : { city: opts.city }
		}),
		voice: createVoiceService({
			userRoot,
			log,
			configuredVoice: () => {
				const name$1 = readAllConfig(configPaths).main?.voiceName;
				return typeof name$1 === "string" && name$1 ? name$1 : void 0;
			}
		}),
		speech: createHearService({ configuredProvider: () => {
			const provider = readAllConfig(configPaths).main?.speechProvider;
			return typeof provider === "string" && provider ? provider : void 0;
		} }),
		balance: { list: listBalanceProviders },
		memory: { list: listChatMemoryProviders }
	};
	const httpRoute = createHttpRoute(deps);
	registerHttpRoute(ctx, httpRoute.handlePetRoute);
	registerSessionWatch({
		ctx,
		isAutomationSilent: () => readAllConfig(configPaths).main?.automationSilent === true,
		cancelTerminalCleanup,
		lastTodoText,
		lastReplyText,
		notifyActivityTimers,
		publishWorkStatus,
		pushNotifyFrame,
		scheduleCompletionNotify,
		scheduleTerminalCleanup,
		terminalTimers,
		toolsInFlight,
		turnFlags,
		workStatus
	});
	registerBalanceCommand({
		ctx,
		effectivePetList,
		refreshBalance,
		sleep,
		sleepRefusalText
	});
	registerLoops({
		ctx,
		balancePeriodSec,
		configPaths,
		lastWhisperAt,
		lock,
		log,
		pageVisibility: setup.pageVisibility,
		publishWhisper,
		publishSleepTalk,
		refreshBalance,
		sleep,
		standaloneAiPolicy,
		whisperPeriodSec
	});
	registerPetCommand({
		ctx,
		effectivePetList,
		petDisplayName,
		resolveActivePetId,
		setActivePetId
	});
	registerChatCommand({
		ctx,
		chatWithPet,
		log,
		publishWhisper,
		resolveActivePetId,
		sleep,
		sleepRefusalText
	});
	registerTodoReminders({
		ctx,
		effectivePetList,
		isVoiceTodoEnabled: () => readAllConfig(configPaths).main?.voiceTodoEnabled === true,
		lock,
		log,
		sleep,
		state,
		todos,
		waiterCount: () => state.waiterCount()
	});
	registerLifecycle({
		ctx,
		lock,
		markDisposed,
		playback,
		state,
		stopDownloadSlotTimer,
		stopHelperAndWait,
		stopWorkStatusFlush
	});
	startHelper();
}

//#endregion
export { apply, inject, name };