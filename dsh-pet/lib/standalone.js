#!/usr/bin/env node
import { appendFileSync, chmodSync, closeSync, constants, createReadStream, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve, sep, win32 } from "node:path";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { z } from "zod";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";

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
const DEFAULT_FONT = {
	family: "candy",
	size: 21,
	followPet: true
};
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
	const ensureDir = () => dirReady ??= mkdir(dirname(file), { recursive: true }).then(() => void 0).catch(() => void 0);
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
//#region src/host/voice/types.ts
const VOICE_ID_SEPARATOR = "/";
/** provider id 的形状：kebab-case，避免配置里出现空白、斜杠这类需要转义的形态。 */
const PROVIDER_ID_PATTERN$3 = /^[a-z0-9][a-z0-9-]*$/;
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
function isFilledString$2(value) {
	return typeof value === "string" && value.trim().length > 0;
}
function validateVoiceProvider(def) {
	if (!def || typeof def !== "object") throw new TypeError("音声プロバイダーの定義はオブジェクトである必要があります");
	const provider = def;
	if (typeof provider.id !== "string" || !PROVIDER_ID_PATTERN$3.test(provider.id)) throw new TypeError(`プロバイダー ID は小文字のケバブケースで指定してください（受信値: ${JSON.stringify(provider.id)}）`);
	if (!isFilledString$2(provider.name)) throw new TypeError(`プロバイダー ${provider.id} の name は空でない文字列である必要があります`);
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
		if (!isFilledString$2(voice.id) || voice.id.includes(VOICE_ID_SEPARATOR)) throw new TypeError(`プロバイダー ${provider.id} の音声 ID は「/」を含まない空でない文字列である必要があります（受信値: ${JSON.stringify(voice.id)}）`);
		if (!isFilledString$2(voice.name)) throw new TypeError(`プロバイダー ${provider.id} の音声 ${voice.id} には name がありません`);
		if (seen.has(voice.id)) throw new TypeError(`プロバイダー ${provider.id} の音声 ID が重複しています: ${voice.id}`);
		seen.add(voice.id);
	}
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
	return Array.isArray(value) && value.every((name) => typeof name === "string" && name.length > 0);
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
			for (const name of slot) if (typeof name !== "string" || name.length === 0) return false;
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
			for (const name of pool) if (typeof name !== "string" || name.length === 0) return false;
		}
	}
	return true;
}
/** baifan 段校验：恰好 {@link ACTIVITY_SLOTS} 个非空动画名。
*  写少写多都算非法——槽位按索引取，缺一个就是那个时机没有动画可播。 */
function activitySlotsValid(value) {
	if (!Array.isArray(value) || value.length !== ACTIVITY_SLOTS) return false;
	return value.every((name) => typeof name === "string" && name.length > 0);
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
		out ??= { ...base };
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
	const name = rawName || id;
	if (!rawName) warnOnce(`${label}:name:${id}`, `ペット「${id}」には name がないため、ID をそのまま使用します`);
	const basePos = base.position && typeof base.position === "object" ? base.position : {};
	const ownPos = p.position && typeof p.position === "object" ? p.position : {};
	return {
		id,
		name,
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
	return entries.filter((e) => e.isFile()).map((e) => e.name).filter((name) => /^.+?-config\.(json|jsonc)$/.test(name)).sort().map((name) => ({
		prefix: name.replace(/-config\.(json|jsonc)$/, ""),
		path: join(petDir, name)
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
		let name = typeof pp.name === "string" ? pp.name.trim() : "";
		if (!name) {
			defaultLog("warn", `dsh-pet: ペット「${id}」に name が指定されていないため、既定の ${id}（ペット ID）を使用します`);
			name = id;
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
			name,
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
//#region src/host/dsh-home.ts
/** 插件在 DSH 主目录下的固定子目录名。 */
const PET_DATA_DIR_NAME = "dsh-pet";
/** 独立模式本地数据目录名（位于程序根下）。 */
const LOCAL_DATA_DIR_NAME = "data";
function dshHomeDir() {
	const userProfile = process.env.USERPROFILE || process.env.HOME || "";
	return process.env.DSH_HOME || join(userProfile, ".dsh");
}
function localDataDir(programRoot) {
	return join(programRoot, LOCAL_DATA_DIR_NAME);
}
function petDataDir(home, localDir) {
	return localDir ?? join(home, PET_DATA_DIR_NAME);
}

//#endregion
//#region src/host/paths.ts
const PACKAGE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PACKAGE_ROOT_ASSETS = join(PACKAGE_ROOT, "assets");
const PACKAGE_MEMES_DIR = join(PACKAGE_ROOT_ASSETS, "memes");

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
	const fail$1 = (consoleText, text) => {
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
		fail$1(`ensure failed: ${reason}`, `Electron のダウンロードに失敗しました：${reason}`);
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
//#region src/host/pet-data-location.ts
/** 启用本地数据目录的标记名；存在即启用。 */
const LOCAL_MARKER_NAME = ".enabled";
const DATA_DIR_ENV = "DSH_PET_DATA_DIR";
const LOCAL_DATA_DIR_ENV = "DSH_PET_LOCAL_DATA_DIR";
function localMarkerPath(localDir) {
	return join(localDir, LOCAL_MARKER_NAME);
}
function isLocalDataEnabled(localDir) {
	return existsSync(localMarkerPath(localDir));
}
function setLocalDataEnabled(localDir, enabled) {
	const marker = localMarkerPath(localDir);
	if (!enabled) {
		try {
			rmSync(marker, { force: true });
		} catch (error) {
			throw new Error(`ローカルデータディレクトリを無効にできません：${marker} の削除に失敗しました`, { cause: error });
		}
		return;
	}
	try {
		mkdirSync(localDir, { recursive: true });
		writeFileSync(marker, "", "utf8");
	} catch (error) {
		throw new Error(`データディレクトリを使用できません：${localDir} に書き込めません（管理者権限が必要なディレクトリにインストールしていませんか？）`, { cause: error });
	}
}
function resolveStartupDataDir(home, localDir) {
	return isLocalDataEnabled(localDir) ? localDir : petDataDir(home);
}
function currentPetDataDir(home) {
	return process.env[DATA_DIR_ENV] || petDataDir(home);
}

//#endregion
//#region src/host/balance/types.ts
const DEFAULT_BALANCE_TIMEOUT_MS = 2e4;
/** provider id 的形状：kebab-case，避免配置里出现空白、斜杠这类需要转义的形态。 */
const PROVIDER_ID_PATTERN$2 = /^[a-z0-9][a-z0-9-]*$/;
/** 非空字符串：`trim` 之后仍有内容。 */
function isFilledString$1(value) {
	return typeof value === "string" && value.trim().length > 0;
}
function validateBalanceProvider(def) {
	if (!def || typeof def !== "object") throw new TypeError("残高プロバイダーの定義はオブジェクトである必要があります");
	const provider = def;
	if (typeof provider.id !== "string" || !PROVIDER_ID_PATTERN$2.test(provider.id)) throw new TypeError(`プロバイダー ID は小文字のケバブケースで指定してください（受信値: ${JSON.stringify(provider.id)}）`);
	if (!isFilledString$1(provider.name)) throw new TypeError(`プロバイダー ${provider.id} の name は空でない文字列である必要があります`);
	if (typeof provider.fetch !== "function") throw new TypeError(`プロバイダー ${provider.id} の fetch は関数である必要があります`);
	const credential = provider.credential;
	if (credential !== void 0) {
		if (!credential || typeof credential !== "object") throw new TypeError(`プロバイダー ${provider.id} の credential はオブジェクトである必要があります`);
		const spec = credential;
		if (spec.mode === "ref") {
			if (!isFilledString$1(spec.ref)) throw new TypeError(`プロバイダー ${provider.id} の credential.ref は空でない文字列である必要があります`);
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
	create(petId, name) {
		this.sweep();
		const prev = this.activeByPet.get(petId);
		if (prev !== void 0) this.finish(prev, "cancelled", "superseded");
		const now = Date.now();
		const record = {
			playbackId: "pb-" + now.toString(36) + "-" + (++this.seq).toString(36),
			petId,
			name,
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
function sendJson$1(res, status, obj$1, headers = {}) {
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
	writeSection(name, data) {
		this.sections[name] = {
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
	has(sessionId$1) {
		return this.sessions.has(sessionId$1);
	}
	/** 该会话当前档位（无条目 / 已清返回 undefined）。 */
	stateOf(sessionId$1) {
		return this.sessions.get(sessionId$1)?.state;
	}
	/** 该会话当前任务详情（无条目返回 null）。 */
	taskOf(sessionId$1) {
		return this.sessions.get(sessionId$1)?.task ?? null;
	}
	/** 写会话状态（保留该会话已有的 task）；同状态且 seq 不更新则不写并返回 false（防刷屏）。 */
	setState(sessionId$1, state, seq = 0) {
		const prev = this.sessions.get(sessionId$1);
		if (prev?.state === state && prev.seq >= seq) return false;
		this.sessions.set(sessionId$1, {
			state,
			seq,
			task: prev?.task ?? null,
			sessionId: sessionId$1
		});
		this.refresh();
		return true;
	}
	/** 写该会话的任务详情（null = 清空）；会话无活动条目 → 不动（它不会被展示）。 */
	setTask(sessionId$1, task) {
		const prev = this.sessions.get(sessionId$1);
		if (!prev || prev.task === task) return false;
		this.sessions.set(sessionId$1, {
			...prev,
			task
		});
		this.refresh();
		return true;
	}
	/** 清掉某会话（回合结束 / 终态过期）：它的 task 一并消失，不会残留到后续活动里。 */
	clear(sessionId$1) {
		if (!this.sessions.delete(sessionId$1)) return false;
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
	const dshHome = dshHomeDir();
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
	const optionalService = (name) => {
		const get = ctx.get;
		if (typeof get === "function") return get.call(ctx, name, false);
		return ctx[name];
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
let cached$3 = null;
/** 进行中的请求；并发调用共享它，避免同时打两个端点。 */
let inFlight$1 = null;
async function locateCity(deps = {}) {
	const now = deps.now ?? Date.now;
	if (deps.force !== true && cached$3 !== null && now() - cached$3.at < CACHE_TTL_MS$1) return cached$3.value;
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
	if (value !== null) cached$3 = {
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
let cached$2 = null;
/** 進行中のリクエスト。同時呼び出しで共有し、上流へ二重に投げないようにします。 */
let inFlight = null;
function resetUapiCache() {
	cached$2 = null;
	inFlight = null;
}
async function fetchUapiWeather(deps = {}) {
	const now = deps.now ?? Date.now;
	if (deps.force !== true && cached$2 !== null && now() - cached$2.at < CACHE_TTL_MS) return cached$2.value;
	if (inFlight !== null) return inFlight;
	const pending = requestUapi(deps).then((value) => {
		if (value !== null) cached$2 = {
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
	const name = city.trim();
	if (name === "") return null;
	const place = await geocode(name, deps);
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
async function searchPlace(name, deps) {
	let body;
	try {
		body = recordOf(await fetchJson(GEOCODE_URL + encodeURIComponent(name), {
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
		name: textOf(first?.name) ?? name,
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
		const name = fileName.replace(/\.(webm|mov)$/i, "") + e;
		return extraAnimDir !== void 0 && existsSync(extraAnimDir) ? resolveExisting(extraAnimDir, name) : resolveExisting(userRootFor(e), name) ?? resolveExisting(assetRootFor(e), name);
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
	const name = assetRoot + "-character";
	for (const dir of [petDir, PACKAGE_ASSETS_DIR]) for (const ext of CHARACTER_EXTS) {
		const hit = resolveExisting(dir, name + ext);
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
			const cfg = () => cfgCache ??= readAllConfig(configPaths);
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
	for (const [name, desc] of Object.entries(memes)) {
		const text = typeof desc === "string" ? desc.trim() : "";
		if (!name || !text) continue;
		if (!dirs.some((dir) => existsSync(join(dir, name + ".png")))) continue;
		out.push({
			name,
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
function matchMeme(pool, name) {
	const key = String(name ?? "").trim();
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
	const name = typeof args.name === "string" ? args.name.trim() : "";
	const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
	if (name && rawUrl) return {
		ok: false,
		reason: "bad-request",
		message: "name と url はどちらか一方だけ指定してください"
	};
	if (!name && !rawUrl) return {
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
	if (!allowed.includes(name)) return {
		ok: false,
		reason: "unknown-animation",
		message: "そのアニメーションはありません：" + name
	};
	return {
		ok: true,
		petId,
		name,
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
	const names = Array.isArray(rawActions) ? rawActions.map((action) => action && typeof action === "object" ? action.name : void 0).filter((name) => typeof name === "string" && name !== "") : [];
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
	const sessionId$1 = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
	if (sessionId$1 === "" || sessionId$1 === UNKNOWN_SESSION_ID) return failResult("bad-request", "sessionId は必須です");
	if (sessionId$1.length > MAX_SESSION_ID_CHARS) return failResult("bad-request", `sessionId は ${MAX_SESSION_ID_CHARS} 文字以内で指定してください`);
	const ts = Date.now();
	deps.state.writeSection("focusSession", {
		sessionId: sessionId$1,
		ts
	});
	return okResult({
		ok: true,
		sessionId: sessionId$1,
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
			const named = (id, name) => {
				const pid = String(id ?? "");
				return {
					id: pid,
					name: String(name ?? "") || pid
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
		const run$1 = () => dispatchPetRoute(url, rest, method, body, signal);
		const isConfigQueue = rest === "config" || (rest === "pet-display" || rest === "pet-config") && method === "POST";
		if (isConfigQueue) {
			const pending = configQueue.then(run$1, run$1);
			configQueue = pending.then(() => void 0, () => void 0);
			return pending;
		}
		return run$1();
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
				if (result.kind === "json") sendJson$1(res, result.status, result.obj, result.headers);
				else if (result.kind === "text") sendText(res, result.status, result.body);
				else if (result.kind === "none") {} else sendFile(req, res, result.file, result.contentType);
			} catch (e) {
				res.off("close", onClose);
				if (!res.destroyed && !res.writableEnded) {
					const code = e.code;
					if (code === "body-too-large") sendJson$1(res, 413, failureBody("payload-too-large", "リクエスト本文が大きすぎます"));
					else if (code !== "client-aborted") {
						ctx.logger?.warn?.(`[dsh-pet] ルート処理に失敗しました: ${e instanceof Error ? e.message : String(e)}`);
						sendJson$1(res, 500, failureBody("internal-error", "dsh-pet: 内部エラー"));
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
function parseArgs$1(raw) {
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
	const name = str(event?.data?.name);
	if (name === null) return null;
	if (SILENT_TOOLS.has(name)) return null;
	const args = parseArgs$1(event?.data?.arguments);
	if (name === "pwsh") return pwshDetail(args);
	const entry = own(TOOL_COPY, name);
	if (entry === void 0) return clip(UNKNOWN_TOOL_LINE);
	const rule = own(TOOL_RULES, name);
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
function withSessionId(frame, sessionId$1) {
	return sessionId$1 === "unknown" ? frame : {
		...frame,
		sessionId: sessionId$1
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
async function hasRunningWork(ctx, sessionId$1) {
	const waterfall = ctx.waterfall;
	if (typeof waterfall !== "function") return false;
	try {
		const activity = await waterfall.call(ctx, "workspace/session-activity", { sessionId: sessionId$1 }, () => Promise.resolve([]));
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
	const invalidate = (sessionId$1) => {
		generations.set(sessionId$1, (generations.get(sessionId$1) ?? 0) + 1);
		const timer = timers.get(sessionId$1);
		if (timer === void 0) return;
		clearTimeout(timer);
		timers.delete(sessionId$1);
	};
	/** 判定落定后释放该会话的代际键：此时已无定时器、也无在途判定，键留着只是泄漏。 */
	const release = (sessionId$1, generation) => {
		if (generations.get(sessionId$1) === generation) generations.delete(sessionId$1);
	};
	const forget = (sessionId$1) => {
		const timer = timers.get(sessionId$1);
		if (timer !== void 0) {
			clearTimeout(timer);
			timers.delete(sessionId$1);
		}
		generations.delete(sessionId$1);
	};
	const schedule = (sessionId$1, commit) => {
		if (disposed) return;
		invalidate(sessionId$1);
		const generation = generations.get(sessionId$1) ?? 0;
		const timer = setTimeout(() => {
			timers.delete(sessionId$1);
			(async () => {
				try {
					if (await deps.hasRunningWork(sessionId$1)) {
						release(sessionId$1, generation);
						return;
					}
				} catch {}
				if (disposed || generations.get(sessionId$1) !== generation) return;
				commit();
				release(sessionId$1, generation);
			})();
		}, delayMs);
		timers.set(sessionId$1, timer);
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
	return { observe(sessionId$1, event) {
		const type = event?.type;
		if (type === "turn/start") {
			sawUserMessage.delete(sessionId$1);
			silent.delete(sessionId$1);
			return false;
		}
		if (type === "user/message" && !sawUserMessage.has(sessionId$1)) {
			sawUserMessage.add(sessionId$1);
			const source = event?.data?.source;
			if (source?.kind === "schedule" && isEnabled()) silent.add(sessionId$1);
		}
		const active = silent.has(sessionId$1);
		if (type === "turn/end") {
			sawUserMessage.delete(sessionId$1);
			silent.delete(sessionId$1);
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
function trackToolPhase(ledger, sessionId$1, phase, lastTodo) {
	if (phase.kind === "call") {
		let pending$1 = ledger.get(sessionId$1);
		if (!pending$1) ledger.set(sessionId$1, pending$1 = new Map());
		pending$1.set(phase.callId ?? Symbol(), phase.detail);
		return {
			task: phase.detail,
			keepWorking: true
		};
	}
	const pending = ledger.get(sessionId$1);
	const key = phase.callId ?? [...pending?.keys() ?? []].find((id) => typeof id === "symbol");
	if (key !== void 0) pending?.delete(key);
	const remaining = [...pending?.values() ?? []];
	if (pending?.size === 0) ledger.delete(sessionId$1);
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
function trackToolEvent(ledger, sessionId$1, input) {
	if (input.detail !== null) return trackToolPhase(ledger, sessionId$1, {
		kind: "call",
		detail: input.detail,
		callId: input.callId
	}, input.lastTodo);
	if (input.type === "tool/result") return trackToolPhase(ledger, sessionId$1, {
		kind: "result",
		callId: input.callId
	}, input.lastTodo);
	return void 0;
}
function registerSessionWatch(deps) {
	const { ctx, cancelTerminalCleanup, lastTodoText, lastReplyText, notifyActivityTimers, publishWorkStatus, pushNotifyFrame, scheduleCompletionNotify, scheduleTerminalCleanup, terminalTimers, toolsInFlight, turnFlags, workStatus } = deps;
	const settle = createCompletionSettle({ hasRunningWork: (sessionId$1) => hasRunningWork(ctx, sessionId$1) });
	const workSilentRounds = createScheduleRounds(deps.isAutomationSilent);
	const notifySilentRounds = createScheduleRounds(deps.isAutomationSilent);
	/** 已有 turn/start、但本轮首条用户消息还没到：拿到消息后才知道该不该写 thinking。 */
	const awaitingFirstUser = new Set();
	/** 会话收尾但不该产生完成态时，清掉条目与按会话缓存：留着会作为陈旧档位一直占着展示。 */
	const resetSession = (sessionId$1) => {
		awaitingFirstUser.delete(sessionId$1);
		turnFlags.delete(sessionId$1);
		settle.forget(sessionId$1);
		cancelTerminalCleanup(sessionId$1);
		lastTodoText.delete(sessionId$1);
		toolsInFlight.delete(sessionId$1);
		workStatus.clear(sessionId$1);
		publishWorkStatus();
	};
	ctx.effect(() => {
		const dispose = ctx.on("session/event", (session, event) => {
			const type = event?.type;
			if (!type) return;
			const sessionId$1 = String(session?.header?.id ?? session?.id ?? "unknown");
			if (workSilentRounds.observe(sessionId$1, event)) {
				if (type === "user/message" || type === "turn/end") resetSession(sessionId$1);
				return;
			}
			settle.invalidate(sessionId$1);
			const seq = Number(event.seq ?? 0);
			if (type === "todo/write") {
				const text = currentTaskFromTodo(event);
				lastTodoText.set(sessionId$1, text);
				if ((toolsInFlight.get(sessionId$1)?.size ?? 0) > 0) return;
				if (workStatus.has(sessionId$1)) {
					workStatus.setTask(sessionId$1, text);
					publishWorkStatus();
				}
				return;
			}
			if (type === "user/message") {
				const source = event?.data?.source;
				if (source?.kind === "goal") {
					const flags = turnFlags.get(sessionId$1) ?? {
						goalRound: false,
						closing: null
					};
					flags.goalRound = true;
					turnFlags.set(sessionId$1, flags);
				}
				if (awaitingFirstUser.delete(sessionId$1) && workStatus.setState(sessionId$1, "thinking", seq)) publishWorkStatus();
				return;
			}
			if (type === "turn/start") {
				turnFlags.set(sessionId$1, {
					goalRound: false,
					closing: null
				});
				awaitingFirstUser.add(sessionId$1);
				workStatus.setTask(sessionId$1, null);
				lastTodoText.delete(sessionId$1);
				toolsInFlight.delete(sessionId$1);
				publishWorkStatus();
				return;
			}
			if (type === "tool/call" && String(event?.data?.name ?? "") === GOAL_UPDATE_TOOL) {
				const action = goalUpdateAction(String(event?.data?.arguments ?? ""));
				if (action) {
					const flags = turnFlags.get(sessionId$1) ?? {
						goalRound: false,
						closing: null
					};
					flags.closing = action;
					turnFlags.set(sessionId$1, flags);
				}
			}
			let next = reduceWorkStatus(event, turnFlags.get(sessionId$1));
			if (!next) {
				if (type === "turn/end") resetSession(sessionId$1);
				return;
			}
			if (type === "turn/end" && next === "success") {
				if (!shouldNotifySession(session)) {
					resetSession(sessionId$1);
					return;
				}
				settle.schedule(sessionId$1, () => {
					if (!workStatus.setState(sessionId$1, "success", seq)) return;
					publishWorkStatus();
					scheduleTerminalCleanup(sessionId$1);
				});
				return;
			}
			const detail = type === "tool/call" ? toolDetailFromEvent(event) : null;
			const outcome = trackToolEvent(toolsInFlight, sessionId$1, {
				type,
				callId: toolCallIdOf(event),
				detail,
				lastTodo: lastTodoText.get(sessionId$1) ?? null
			});
			if (outcome?.keepWorking) next = "working";
			const changed = workStatus.setState(sessionId$1, next, seq);
			if (outcome?.task !== void 0) workStatus.setTask(sessionId$1, outcome.task);
			publishWorkStatus();
			if (!changed) return;
			if (next === "success" || next === "error") scheduleTerminalCleanup(sessionId$1);
			else cancelTerminalCleanup(sessionId$1);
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
const isDesktopVisible$1 = (display) => display === "desktop" || display === "both";
/** 现读配置并算出判定；读不出来时抛出，由各取值函数决定降级方式。 */
function readDecision(configPaths) {
	const merged = readAllConfig(configPaths);
	const pets = flattenPetList(merged);
	return {
		pets,
		desktopPets: pets.filter((pet) => isDesktopVisible$1(pet.display))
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
			return effectivePetList().filter((pet) => isDesktopVisible$1(pet.display)).map((pet) => ({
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
//#region src/standalone/shims/dsh-credentials.ts
function credentialRef(ref) {
	return ref;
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
//#region src/standalone/shims/dsh-llm.ts
function createUserMessage(input) {
	return {
		role: "user",
		content: input.content,
		source: input.source
	};
}
function createAssistantMessage(input) {
	return {
		role: "assistant",
		content: input.content,
		source: input.source
	};
}
var BlockAssembler = class {
	/** 已收集的文本片段。 */
	chunks = [];
	/** 收集一个文本块；其他类型忽略。 */
	push(chunk) {
		if (chunk !== null && typeof chunk === "object" && chunk.type === "text") {
			const text = chunk.text;
			if (typeof text === "string") this.chunks.push(text);
		}
	}
	/** 返回当前拼装结果。 */
	blocks() {
		const text = this.chunks.join("");
		return text === "" ? [] : [{
			type: "text",
			text
		}];
	}
};
function ReasoningEffortId(id) {
	return id;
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
		for (const name of actions) {
			if (typeof name !== "string" || name === "") continue;
			if (!out.includes(name)) out.push(name);
		}
	}
	return out;
}
function actionInstruction(names) {
	return "\n\n[动作] 返信の最後に、ユーザーに見せるアクションを 1 つだけ選んで行ってもかまいません。次の一覧から今の文脈にいちばん合うものを選んでください：\n" + names.map((name) => "- " + name).join("\n") + "\n選んだら返信の最後に改行して [动作:名称] と書きます（名称はそのままコピー）。合うものがなければ、このタグは一切書かないでください。";
}
function extractChatAction(text, names) {
	const tag = /\[动作[:：]\s*([^\]\n]+?)\s*\]/g;
	let action;
	let tagged = false;
	const cleaned = text.replace(tag, (_tag, raw) => {
		tagged = true;
		const name = raw.trim();
		if (action === void 0 && names.includes(name)) action = name;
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
	const { kind, failure: failure$1 } = finish ?? {};
	if (kind === "aborted") return "生成がキャンセルされました";
	if (kind === "max-tokens") return "出力が上限に達し、本文が生成されませんでした";
	if (kind !== "error") return "モデルからテキストが返りませんでした";
	const { message, code } = failure$1 ?? {};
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
		const name = entry.name;
		const { from, to } = seasonRangeOf(year, fromMd, toMd, today);
		if (today < from) {
			const ahead = from - today;
			if (ahead > SEASON_AHEAD) continue;
			return {
				clause: ahead === 1 ? "明日から" + name : "もうすぐ" + name,
				priority
			};
		}
		if (today <= to) {
			if (today === from) return {
				clause: name + "が始まりました",
				priority
			};
			if (to - today < SEASON_ENDING_AHEAD) return {
				clause: name + "も残りわずかです",
				priority
			};
			return {
				clause: name + "の真っ最中です",
				priority
			};
		}
		const rest = today - to - 1;
		if (rest < SEASON_AFTER) return {
			clause: rest <= 1 ? name + "が終わったところ" : name + "もあっという間でした",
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
	const name = String(parts.name || parts.id);
	const nameLine = name ? "あなたの名前は「" + name + "」です。" : "";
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
		const run$1 = chatQueue.then(fn, fn);
		chatQueue = run$1.then(() => void 0, () => void 0);
		return run$1;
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
		const endpoint$1 = deps.endpoint().trim();
		if (endpoint$1 === "") return void 0;
		const cacheKey$1 = endpoint$1 + "\0" + petId;
		const cached$4 = scopes.get(cacheKey$1);
		if (cached$4 !== void 0) return cached$4;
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
	const cancelTerminalCleanup = (sessionId$1) => {
		const t = terminalTimers.get(sessionId$1);
		if (t === void 0) return;
		clearTimeout(t);
		terminalTimers.delete(sessionId$1);
	};
	/** 排一个终态清理定时器（每会话一个，已排则跳过） */
	const scheduleTerminalCleanup = (sessionId$1) => {
		if (terminalTimers.has(sessionId$1)) return;
		const t = setTimeout(() => {
			terminalTimers.delete(sessionId$1);
			const sessionState = workStatus.stateOf(sessionId$1);
			if (sessionState === "success" || sessionState === "error") {
				workStatus.clear(sessionId$1);
				turnFlags.delete(sessionId$1);
				lastTodoText.delete(sessionId$1);
				toolsInFlight.delete(sessionId$1);
				publishWorkStatus();
			}
		}, TERMINAL_KEEP_MS);
		terminalTimers.set(sessionId$1, t);
	};
	/** 每会话一个待查定时器（同会话连续收尾只保留最后一次：后到覆盖先到，与单槽帧同语义） */
	const notifyActivityTimers = new Map();
	/** 排一个活动门定时器：到点确认空闲才推这一帧 */
	const scheduleCompletionNotify = (sessionId$1, event) => {
		const replyText = lastReplyText.get(sessionId$1);
		lastReplyText.delete(sessionId$1);
		const prev = notifyActivityTimers.get(sessionId$1);
		if (prev !== void 0) clearTimeout(prev);
		notifyActivityTimers.set(sessionId$1, setTimeout(() => {
			notifyActivityTimers.delete(sessionId$1);
			(async () => {
				if (await hasRunningWork(ctx, sessionId$1)) return;
				const frame = reduceNotifyFrame(event, replyText);
				if (frame) pushNotifyFrame(withSessionId(frame, sessionId$1));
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
		const fail$1 = (reason, message) => ({
			ok: false,
			res: failResult(reason, message)
		});
		const petId = String(params.get("pet") ?? "").trim();
		if (!petId) return fail$1("pet-required", "pet は必須です。操作するデスクトップペットを指定してください");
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
		if (!found) return fail$1("unknown-pet", "指定されたデスクトップペットが見つかりません：" + petId);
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
			workFlushTimer ??= setTimeout(() => {
				workFlushTimer = null;
				publishWorkStatus();
			}, wait);
			return;
		}
		if (workFlushTimer !== null) {
			clearTimeout(workFlushTimer);
			workFlushTimer = null;
		}
		publishedWork = key;
		publishedState = snap.state;
		publishedWorkAt = Date.now();
		const sessionId$1 = snap.sessionId === null || snap.sessionId === EXTERNAL_WORK_SESSION ? null : snap.sessionId;
		state.writeSection("workStatus", {
			state: snap.state,
			task: snap.task,
			sessionId: sessionId$1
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
		desktopOnly ??= petId;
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
			timer = setTimeout(() => void run$1(), TICK_MS);
		}
		/** 跑一拍再排下一拍：启动即检查一次，不等第一个周期。 */
		async function run$1() {
			timer = null;
			await tick();
			arm();
		}
		run$1();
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
	for (const name of names) {
		if (!CACHED_EXTENSIONS.some((ext) => name.endsWith(ext))) continue;
		const file = join(dir, name);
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
		const run$1 = chain.then(task, task);
		chain = run$1.then(() => void 0, () => void 0);
		return run$1.finally(() => {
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
		const cached$4 = await findCached(call.target);
		if (cached$4) {
			log?.info?.(`[dsh-pet] voice speak: cache=hit chars=${call.text.length} voice=${call.resolved.limitedId}`);
			return {
				ok: true,
				file: cached$4,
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
			const run$1 = await withDeadline(signal, timeoutMs, (inner) => provider.transcribe({
				audio: parsed.value.audio,
				signal: inner
			}));
			if (!run$1.ok) return {
				ok: false,
				reason: run$1.unavailable ? "unsupported" : "generate-error",
				message: run$1.message
			};
			if (typeof run$1.value !== "string") return {
				ok: false,
				reason: "generate-error",
				message: "音声認識プロバイダーから不正な文字起こし結果が返されました"
			};
			return {
				ok: true,
				text: run$1.value
			};
		}
	};
}

//#endregion
//#region src/host/index.ts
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
				const name = readAllConfig(configPaths).main?.voiceName;
				return typeof name === "string" && name ? name : void 0;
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
//#region src/standalone/server/options.ts
const DEFAULT_STANDALONE_PORT = 3080;
const PORT_SCAN_LIMIT = 25;

//#endregion
//#region src/standalone/settings.ts
/** 接口地址的校验：只允许干净的 HTTP 或 HTTPS 地址，凭据不放进 URL。 */
const endpoint = z.string().max(2048).refine((value) => {
	if (value === "") return true;
	try {
		const url = new URL(value);
		return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
	} catch {
		return false;
	}
}, "エンドポイントは HTTP(S) の URL で指定してください。ユーザー名・クエリパラメーター・フラグメントは含められません");
/** 设置补丁的契约：未知字段一律拒绝。 */
const settingsSchema = z.object({
	protocol: z.enum(["openai-compatible", "anthropic"]).optional(),
	baseUrl: endpoint.optional(),
	service: z.string().max(40).optional(),
	keys: z.record(z.string(), z.string().max(8192)).optional(),
	profiles: z.record(z.string(), z.object({
		protocol: z.string().max(40),
		baseUrl: endpoint,
		model: z.string().max(200)
	}).strict()).optional(),
	clearKey: z.boolean().optional(),
	deepseekApiKey: z.string().max(4096).optional(),
	clearDeepseekKey: z.boolean().optional(),
	automaticWhispers: z.boolean().optional(),
	whisperIntervalSec: z.number().int().min(60).max(86400).optional(),
	maxTokens: z.number().int().min(128).max(4096).optional(),
	timeoutMs: z.number().int().min(1e3).max(6e4).optional()
}).strict();
function validateSettings$1(input) {
	const result = settingsSchema.safeParse(input);
	if (!result.success) throw new Error("設定が無効です。プロトコル、エンドポイント、間隔（60 秒以上）、出力上限（128〜4096）を確認してください");
	return result.data;
}
/** 可出现在响应里的字段白名单。 */
const publicNames = [
	"protocol",
	"baseUrl",
	"service",
	"model",
	"profiles",
	"services",
	"savedKeys",
	"automaticWhispers",
	"whisperIntervalSec",
	"maxTokens",
	"timeoutMs",
	"hasKey",
	"hasDeepseekKey"
];
function publicSettings(input) {
	if (input === null || typeof input !== "object") return {};
	const record = input;
	return Object.fromEntries(publicNames.filter((name) => Object.prototype.hasOwnProperty.call(record, name)).map((name) => [name, record[name]]));
}

//#endregion
//#region src/standalone/request-security.ts
function rejectRequest(res, status, error) {
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store"
	});
	res.end(JSON.stringify({ error }));
	return false;
}
/** 无需令牌的只读路径；写操作与敏感路径必须带令牌。 */
function publicRead(req) {
	const path = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
	if (req.method !== "GET" && req.method !== "HEAD") return false;
	if (["/standalone-ai/settings", "/shutdown"].includes(path)) return false;
	if (/^\/dsh-pet-\d+\/(?:whisper|chat)(?:\/|$)/.test(path)) return false;
	return [
		"/",
		"/health",
		"/standalone-ai/",
		"/standalone-ai/settings.js",
		"/standalone-ai/settings.css",
		"/standalone-ai/chat-panel.js",
		"/standalone-ai/icon.png"
	].includes(path) || /^\/dsh-pet-\d+\//.test(path);
}
/** 设置页凭据 cookie：首次带令牌访问后下发，刷新时替代已从地址栏清掉的令牌。 */
const TOKEN_COOKIE = "dsh_pet_token";
/** 令牌的固定形状：32 字节 base64url。形状校验先跑，定时安全比较才有等长前提。 */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
/** 从 Cookie 头里取出本服务的凭据；没有则返回空串。 */
function readTokenCookie(req) {
	const raw = req.headers.cookie;
	if (typeof raw !== "string") return "";
	for (const part of raw.split(";")) {
		const separator = part.indexOf("=");
		if (separator < 0) continue;
		if (part.slice(0, separator).trim() !== TOKEN_COOKIE) continue;
		return part.slice(separator + 1).trim();
	}
	return "";
}
function createRequestSecurity() {
	const token = randomBytes(32).toString("base64url");
	return {
		token,
		authenticatedUrl(baseUrl) {
			const base = new URL(baseUrl);
			if (base.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(base.hostname) || base.username || base.password) throw new Error("設定 URL はローカル HTTP アドレスである必要があります");
			return `${base.origin}/standalone-ai/#token=${token}`;
		},
		authorize(req, res, allowFileOrigin = false) {
			const host = req.headers.host;
			const port = req.socket.localPort;
			if (!port || host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return rejectRequest(res, 403, "現在のローカルアドレスのみ許可されています");
			const fileOrigin = allowFileOrigin && (req.headers.origin === "null" || req.headers.origin === void 0 || req.headers.origin === "file://");
			if (!fileOrigin && (req.headers.origin !== void 0 && req.headers.origin !== `http://${host}` || req.headers["sec-fetch-site"] === "cross-site")) return rejectRequest(res, 403, "クロスサイトリクエストは許可されていません");
			try {
				if (publicRead(req) && !fileOrigin) return true;
			} catch {
				return rejectRequest(res, 400, "リクエスト URL が無効です");
			}
			const header = req.headers["x-dsh-pet-token"];
			const fromHeader = typeof header === "string" && TOKEN_SHAPE.test(header);
			const supplied = fromHeader ? header : readTokenCookie(req);
			if (!TOKEN_SHAPE.test(supplied) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) return rejectRequest(res, 403, "デスクトップペットのメニューから設定を開き直してください");
			if (fromHeader && readTokenCookie(req) !== token) res.setHeader("set-cookie", `${TOKEN_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`);
			return true;
		}
	};
}
function secureResponse(res, pathname) {
	const writeHead = res.writeHead.bind(res);
	const isPublicOp = pathname === "/" || pathname === "/health";
	res.writeHead = (status, ...args) => {
		const filtered = isPublicOp ? args : args.map((value) => {
			if (Array.isArray(value)) return value.reduce((result, item, index) => {
				if (index % 2 === 0 && !String(item).toLowerCase().startsWith("access-control-")) return [
					...result,
					String(item),
					String(value[index + 1])
				];
				return result;
			}, []);
			if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([name]) => !name.toLowerCase().startsWith("access-control-")));
			return value;
		});
		if (!isPublicOp) {
			for (const name of res.getHeaderNames()) if (name.toLowerCase().startsWith("access-control-")) res.removeHeader(name);
		}
		res.setHeader("x-content-type-options", "nosniff");
		res.setHeader("referrer-policy", "no-referrer");
		res.setHeader("cache-control", "no-store");
		return Reflect.apply(writeHead, res, [status, ...filtered]);
	};
}

//#endregion
//#region src/standalone/server/respond.ts
function matches(route, pathname) {
	if (route.kind === "exact") return pathname === route.path;
	return pathname === route.path || pathname.startsWith(`${route.path}/`);
}
function sendJson(res, status, body, cors = false) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(payload),
		...cors ? { "access-control-allow-origin": "*" } : {}
	});
	res.end(payload);
}
function sendAsset(res, body, type) {
	res.writeHead(200, {
		"content-type": `${type}; charset=utf-8`,
		"content-length": Buffer.byteLength(body),
		"content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'",
		"x-frame-options": "DENY"
	});
	res.end(body);
}
function sendIcon(res, icon) {
	res.writeHead(200, {
		"content-type": "image/png",
		"content-length": icon.length,
		"cache-control": "no-store",
		"x-content-type-options": "nosniff"
	});
	res.end(icon);
}
function fail(res, _error, logger) {
	logger.error("スタンドアロンモードのルート処理に失敗しました（認証情報を保護するため詳細は省略しています）");
	if (res.headersSent) res.destroy();
	else sendJson(res, 500, { error: "ローカルサービスが一時的にリクエストを処理できません" });
}

//#endregion
//#region src/standalone/server/handlers.ts
/** 读完请求体并解析成 JSON；空体当作空对象。 */
async function readJsonBody(req) {
	const chunks = [];
	await new Promise((resolve$1, reject) => {
		req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
		req.once("end", resolve$1);
		req.once("error", reject);
	});
	const text = Buffer.concat(chunks).toString("utf8");
	return text ? JSON.parse(text) : {};
}
/** 只接受对象形态的草稿；数组、标量与 null 一律当未填。 */
function asDraft(body) {
	return body !== null && typeof body === "object" && !Array.isArray(body) ? body : {};
}
function settingsHandler(ai) {
	let windowStart = Date.now();
	let count = 0;
	return async (req, res) => {
		if (!ai) {
			rejectRequest(res, 503, "ローカル AI 設定の準備ができていません");
			return;
		}
		if (req.method === "GET") {
			sendJson(res, 200, publicSettings(ai.getSettings()));
			return;
		}
		if (req.method !== "POST") {
			rejectRequest(res, 405, "GET または POST のみ対応しています");
			return;
		}
		if (Date.now() - windowStart >= 6e4) {
			windowStart = Date.now();
			count = 0;
		}
		count += 1;
		if (count > 20) {
			rejectRequest(res, 429, "保存の間隔が短すぎます。しばらくしてから再試行してください");
			return;
		}
		if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
			rejectRequest(res, 415, "設定の保存には JSON を使用してください");
			return;
		}
		try {
			const input = validateSettings$1(await readJsonBody(req));
			sendJson(res, 200, publicSettings(await ai.saveSettings(input)));
		} catch {
			rejectRequest(res, 400, "設定は保存されませんでした。エンドポイント、モデル名、API キー、数値範囲を確認してください");
		}
	};
}
function testHandler(ai) {
	return async (req, res) => {
		if (req.method !== "POST") {
			rejectRequest(res, 405, "POST のみ対応しています");
			return;
		}
		try {
			const input = asDraft(await readJsonBody(req));
			if (ai?.testConnection) sendJson(res, 200, await ai.testConnection(input));
			else sendJson(res, 200, {
				ok: false,
				message: "この環境では接続テストが利用できません"
			});
		} catch {
			sendJson(res, 400, {
				ok: false,
				message: "リクエストの形式が無効です"
			});
		}
	};
}
function modelsHandler(ai) {
	return async (req, res) => {
		if (req.method !== "POST") {
			rejectRequest(res, 405, "POST のみ対応しています");
			return;
		}
		if (!ai?.discoverModels) {
			sendJson(res, 200, {
				ok: false,
				code: "input",
				message: "この環境ではモデル一覧の取得が利用できません"
			});
			return;
		}
		try {
			sendJson(res, 200, await ai.discoverModels(asDraft(await readJsonBody(req))));
		} catch {
			sendJson(res, 400, {
				ok: false,
				code: "input",
				message: "リクエストの形式が無効です"
			});
		}
	};
}
function balanceHandler(ai) {
	return async (req, res) => {
		if (req.method !== "POST") {
			rejectRequest(res, 405, "POST のみ対応しています");
			return;
		}
		if (!ai?.queryBalance) {
			sendJson(res, 200, {
				ok: false,
				provider: "",
				reason: "unsupported"
			});
			return;
		}
		try {
			sendJson(res, 200, await ai.queryBalance());
		} catch {
			sendJson(res, 200, {
				ok: false,
				provider: "",
				reason: "fetch-error",
				message: "残高照会に失敗しました"
			});
		}
	};
}

//#endregion
//#region src/shared/avatar.ts
const LOGO_URL = ROUTE_PATH + "/logo";

//#endregion
//#region src/shared/physics/constants.ts
const GRAVITY = 1400;
const RESTITUTION = .78;
const GROUND_FRICTION = 2.5;
const DEFAULT_PHYSICS = {
	gravity: GRAVITY,
	restitution: RESTITUTION,
	groundFriction: GROUND_FRICTION,
	ceilingBounce: true,
	throwPower: 1,
	petCollision: true,
	hapticEnabled: true,
	tiltGravity: true,
	shakeThrow: true,
	dragSpring: true,
	flightTilt: true
};

//#endregion
//#region src/shared/weights.ts
const DEFAULT_WEIGHTS = {
	idle: 10,
	turn: 5,
	move: 5
};

//#endregion
//#region src/standalone/settings-page/script/ai.ts
function aiScript() {
	return `
const AI_SETTINGS_URL = '/standalone-ai/settings';
const AI_TEST_URL = '/standalone-ai/test';
const AI_BALANCE_URL = '/standalone-ai/balance';

/** 自定义服务商的固定 id：它没有余额接口。 */
const CUSTOM_SERVICE_ID = 'custom';

/** 服务商目录：首帧只放自定义，读到设置后整份替换成后端下发的目录。 */
let serviceCatalog = [{ id: CUSTOM_SERVICE_ID, label: 'カスタム', keyName: 'CUSTOM_API_KEY', protocol: 'openai-compatible' }];
/** 当前服务商，与下拉、密钥框标题、余额按钮同步。 */
let currentService = CUSTOM_SERVICE_ID;
/** 已保存密钥的键名，用于按服务显示「已保存」。 */
let savedKeys = [];
/** 每个服务商各自记住的 profile：协议、地址、模型。 */
let profilesByService = {};

async function aiRequest(method, body) {
  const response = await fetch(AI_SETTINGS_URL, {
    method: method,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: body
      ? { 'X-DSH-Pet-Token': TOKEN, 'Content-Type': 'application/json' }
      : { 'X-DSH-Pet-Token': TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    if (response.status === 403) throw new Error('開くための認証情報の有効期限が切れました。デスクトップペットのメニューから設定を開き直してください。');
    if (response.status === 429) throw new Error('保存の間隔が短すぎます。1 分ほど待ってから再試行してください。');
    throw new Error('設定は保存されませんでした。エンドポイント、モデル名、API キーを確認して再試行してください。');
  }
  return response.json();
}

/** 按 id 取服务商条目；未知 id 回落到目录第一项。 */
function serviceInfo(id) {
  for (let i = 0; i < serviceCatalog.length; i++) {
    if (serviceCatalog[i].id === id) return serviceCatalog[i];
  }
  return serviceCatalog[0];
}

/** 取某个服务商的 profile；缺省给一份空白，避免首帧读到 undefined。 */
function profileOf(id) {
  const profile = profilesByService[id];
  if (profile && typeof profile === 'object') return profile;
  return { protocol: 'openai-compatible', baseUrl: '', model: '' };
}

/** 该服务商是否已保存过密钥。 */
function hasSavedKey(id) {
  return savedKeys.indexOf(serviceInfo(id).keyName) >= 0;
}

/** 把该服务商的协议、地址、模型填进表单。 */
function applyProfile(id) {
  const profile = profileOf(id);
  if (protocolSelect) protocolSelect.setValue(String(profile.protocol || 'openai-compatible'));
  byId('baseUrl').value = typeof profile.baseUrl === 'string' ? profile.baseUrl : '';
  byId('model').value = typeof profile.model === 'string' ? profile.model : '';
}

/** 把当前服务商的状态画进密钥框与余额按钮。 */
function paintServiceState() {
  byId('key-label').textContent = serviceInfo(currentService).label + ' API キー';
  const saved = hasSavedKey(currentService);
  byId('key-state').textContent = saved ? '保存済み・非表示' : '未設定';
  byId('key-actions').hidden = !saved;
  // 密钥框永远清空：留空表示保留该服务已保存的那把。
  byId('apiKey').value = '';
  byId('apiKey').disabled = false;
  // 自定义服务商没有余额接口；内置服务用的就是它自己那把密钥。
  const balance = byId('balance-btn');
  if (balance) balance.disabled = currentService === CUSTOM_SERVICE_ID;
}

/** 用读到的设置整份刷新面板。 */
function populateAi(data) {
  if (Array.isArray(data.services) && data.services.length) {
    serviceCatalog = data.services;
    if (serviceSelect) {
      serviceSelect.setOptions(
        data.services.map(function (entry) {
          return { value: entry.id, label: entry.label };
        }),
      );
    }
  }
  savedKeys = Array.isArray(data.savedKeys) ? data.savedKeys : [];
  profilesByService = data.profiles && typeof data.profiles === 'object' ? data.profiles : {};
  currentService = typeof data.service === 'string' ? data.service : CUSTOM_SERVICE_ID;
  // 旧后端没有 profiles 时，用平铺字段补一份，面板行为不变。
  if (!profilesByService[currentService]) {
    profilesByService[currentService] = {
      protocol: data.protocol === 'anthropic' ? 'anthropic' : 'openai-compatible',
      baseUrl: typeof data.baseUrl === 'string' ? data.baseUrl : '',
      model: typeof data.model === 'string' ? data.model : '',
    };
  }
  if (serviceSelect) serviceSelect.setValue(currentService);
  applyProfile(currentService);
  paintServiceState();
  byId('deepseek-key-state').textContent = data.hasDeepseekKey ? '保存済み・非表示' : '未設定';
  byId('deepseek-key-actions').hidden = data.hasDeepseekKey !== true;
  byId('deepseekApiKey').value = '';
  byId('deepseekApiKey').disabled = false;
}

/** 用户换了服务商：回填该家自己的协议/地址/模型，其余状态跟着走。 */
function onServicePicked(id) {
  currentService = id;
  applyProfile(id);
  // 上一家拉到过的候选不能拿去配这一家。
  forgetModelOptions();
  paintServiceState();
  const result = byId('balance-result');
  if (result) {
    result.className = 'status';
    result.textContent = '';
    result.dataset.ok = '';
    result.dataset.error = '';
  }
  markDirty(true);
}

/** 把余额结果翻成一行可读文案；失败一律说明原因，不显示伪造数字。 */
function describeBalance(data) {
  if (!data || data.ok !== true) {
    if (data && data.reason === 'credential-missing') return 'API キーが未設定です。選択したプロバイダーの API キーを先に保存してください。';
    if (data && data.reason === 'unsupported') return 'このプロバイダーは残高照会に対応していません。';
    return data && data.message ? '照会に失敗しました：' + data.message : '残高の照会に失敗しました。しばらくしてから再試行してください。';
  }
  const payload = data.data || {};
  if (data.shape === 'money' && payload.wallets) {
    return payload.wallets
      .map(function (wallet) {
        return wallet.currency + ' ' + wallet.total;
      })
      .join(' / ');
  }
  if (data.shape === 'points') return payload.total + ' ' + payload.unit;
  if (data.shape === 'windows') return '今月の使用率 ' + payload.monthly + '%';
  return '残高データを取得しました。';
}

function wireBalanceQuery() {
  const button = byId('balance-btn');
  const result = byId('balance-result');
  button.addEventListener('click', async () => {
    button.disabled = true;
    result.className = 'status';
    result.dataset.ok = '';
    result.dataset.error = '';
    result.textContent = '残高を照会しています…';
    try {
      const response = await fetch(AI_BALANCE_URL, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'X-DSH-Pet-Token': TOKEN },
      });
      if (!response.ok) throw new Error('照会が拒否されました（HTTP ' + response.status + '）');
      const data = await response.json();
      const ok = data && data.ok === true;
      if (ok) result.dataset.ok = 'true';
      else result.dataset.error = 'true';
      result.textContent = (ok ? '✓ ' : '✗ ') + describeBalance(data);
    } catch (error) {
      result.dataset.error = 'true';
      result.textContent = '✗ ' + (error && error.message ? error.message : String(error));
    } finally {
      button.disabled = currentService === CUSTOM_SERVICE_ID;
    }
  });
}

function wireKeyDelete(status) {
  byId('key-delete').addEventListener('click', async () => {
    const confirmed = await confirmDialog({
      title: '保存済みの API キーを削除',
      text: '削除されるのは、現在のプロバイダーの API キーだけです。ほかのプロバイダーに保存されたキーには影響しません。削除すると、デスクトップペットはこのプロバイダーでモデルを呼び出せなくなります。',
      confirmLabel: '削除',
      danger: true,
    });
    if (!confirmed) return;
    setStatus(status, 'API キーを削除しています…');
    try {
      // 带上服务商：用户可能刚切过来还没保存，服务端要删的必须是他看到的那一家。
      populateAi(await aiRequest('POST', { service: currentService, clearKey: true }));
      setStatus(status, 'このプロバイダーの API キーを削除しました。', 'ok');
    } catch (error) {
      setStatus(status, error && error.message ? error.message : String(error), 'error');
    }
  });
}

function wireDeepseekKeyDelete(status) {
  byId('deepseek-key-delete').addEventListener('click', async () => {
    const confirmed = await confirmDialog({
      title: '保存済みの音声用キーを削除',
      text: '削除すると、API キーを再入力するまで DeepSeek の音声機能は利用できなくなります。',
      confirmLabel: '削除',
      danger: true,
    });
    if (!confirmed) return;
    setStatus(status, '音声用 API キーを削除しています…');
    try {
      populateAi(await aiRequest('POST', { clearDeepseekKey: true }));
      setStatus(status, '保存済みの音声用 API キーを削除しました。', 'ok');
    } catch (error) {
      setStatus(status, error && error.message ? error.message : String(error), 'error');
    }
  });
}

function wireTest(testBtn, testResult) {
  testBtn.addEventListener('click', async () => {
    testBtn.disabled = true;
    testResult.className = 'status';
    testResult.textContent = '接続をテストしています。しばらくお待ちください…';
    const input = {
      protocol: protocolSelect ? protocolSelect.getValue() : 'openai-compatible',
      baseUrl: byId('baseUrl').value.trim(),
      model: byId('model').value.trim(),
      apiKey: byId('apiKey').value.trim(),
    };
    try {
      const response = await fetch(AI_TEST_URL, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'X-DSH-Pet-Token': TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      const data = await response.json();
      if (data.ok) {
        testResult.className = 'status';
        testResult.dataset.ok = 'true';
        testResult.textContent = '✓ ' + data.message;
        if (data.reply) testResult.textContent += '／応答：' + data.reply;
      } else {
        testResult.className = 'status';
        testResult.dataset.error = 'true';
        testResult.textContent = '✗ ' + (data.message || data.error || 'テストに失敗しました');
      }
    } catch (error) {
      testResult.className = 'status';
      testResult.dataset.error = 'true';
      testResult.textContent = '✗ リクエストエラー：' + (error && error.message ? error.message : String(error));
    } finally {
      testBtn.disabled = false;
    }
  });
}

function wireSave(form, save, status) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    save.disabled = true;
    setStatus(status, 'このマシンに保存しています…');
    // 只提交当前服务商这一栏：别家的密钥与 profile 原样留在配置里。
    const keys = {};
    const typed = byId('apiKey').value;
    if (typed) keys[serviceInfo(currentService).keyName] = typed;
    const profiles = {};
    profiles[currentService] = {
      protocol: protocolSelect ? protocolSelect.getValue() : 'openai-compatible',
      baseUrl: byId('baseUrl').value.trim(),
      model: byId('model').value.trim(),
    };
    const input = {
      service: currentService,
      keys: keys,
      profiles: profiles,
      deepseekApiKey: byId('deepseekApiKey').value,
    };
    byId('apiKey').value = '';
    byId('deepseekApiKey').value = '';
    try {
      populateAi(await aiRequest('POST', input));
      setStatus(status, 'このマシンに保存しました。', 'ok');
    } catch (error) {
      setStatus(status, error && error.message ? error.message : String(error), 'error');
    } finally {
      save.disabled = false;
    }
  });
}

function wireAiPanel() {
  wireModelPicker();
  const status = byId('status');
  wireKeyDelete(status);
  wireDeepseekKeyDelete(status);
  wireTest(byId('test-btn'), byId('test-result'));
  wireBalanceQuery();
  wireSave(byId('settings'), byId('save'), status);
}
`;
}

//#endregion
//#region src/standalone/settings-page/script/avatar.ts
function avatarScript(consts) {
	return `
const AVATAR_LOGO_URL = ${JSON.stringify(consts.logoUrl)};
const AVATAR_MAX_SIDE = ${consts.maxSide};
let avatarVersion = Date.now();

function avatarSrc(assetRoot) {
  const root = String(assetRoot || '').trim();
  const query = root === '' ? '' : 'root=' + encodeURIComponent(root) + '&';
  return AVATAR_LOGO_URL + '?' + query + 'v=' + avatarVersion;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || '');
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(new Error('画像の読み込みに失敗しました'));
    reader.readAsDataURL(file);
  });
}

async function encodeAvatar(file) {
  const bitmap = await createImageBitmap(file);
  const longest = Math.max(bitmap.width, bitmap.height);
  if (longest <= AVATAR_MAX_SIDE) return fileToBase64(file);
  const scale = AVATAR_MAX_SIDE / longest;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('このブラウザでは画像を縮小できません');
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/png');
  return dataUrl.slice(dataUrl.indexOf(',') + 1);
}

/**
 * 取头像并渲染。
 *
 * 不能把地址直接放进 img src：同源图片请求不带 Origin，打包版会把它判成文件来源而要令牌，结果是 403 裂图。
 * 所以带令牌 fetch 成 blob 再挂上去；取不到就留空白，预览失败不该挡住其它字段。
 */
async function loadAvatar(image, assetRoot) {
  try {
    const response = await fetch(avatarSrc(assetRoot), {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-DSH-Pet-Token': TOKEN },
    });
    if (!response.ok) return;
    const blob = await response.blob();
    const previous = image.dataset.blobUrl;
    if (previous) URL.revokeObjectURL(previous);
    const url = URL.createObjectURL(blob);
    image.dataset.blobUrl = url;
    image.src = url;
  } catch {
    // 预览失败保持空白。
  }
}

async function uploadAvatar(assetRoot, file, result, image) {
  setStatus(result, 'アップロード中…');
  try {
    const base64 = await encodeAvatar(file);
    const response = await fetch(API + '/pet-avatar?root=' + encodeURIComponent(assetRoot), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-DSH-Pet-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ base64: base64 }),
    });
    if (response.status === 403) throw new Error('開くための認証情報の有効期限が切れました。デスクトップペットのメニューから設定を開き直してください。');
    const data = await response.json().catch(() => null);
    if (!data) throw new Error('ローカル API から応答がありません。再試行してください。');
    if (data.ok !== true) throw new Error(data.message || 'アップロードに失敗しました');
    // 用自增而不是 Date.now()：同一毫秒内连着传两张时，版本号必须仍然变化。
    avatarVersion += 1;
    await loadAvatar(image, assetRoot);
    setStatus(result, 'アバターを更新しました。', 'ok');
  } catch (error) {
    setStatus(result, error && error.message ? error.message : String(error), 'error');
  }
}

function avatarRow(pet) {
  // 条目名就是素材根（/config 的 pets 上没有 assetRoot，那是客户端拍平时补的）。
  const assetRoot = pet.assetRoot || state.entry;
  // pet/ 只归 pet pack：内置条目用包内 logo，只给预览不给上传，与服务端的拒绝保持一致。
  const editable = assetRoot !== 'main';
  const image = make('img', { class: 'avatarImg', alt: 'アバター' });
  void loadAvatar(image, editable ? assetRoot : '');
  const result = make('p', { class: 'status' });
  const children = [
    make('p', {
      class: 'fieldHint',
      text: editable
        ? 'アバターは素材ルートごとに保存され、同じ素材ルートを使うペットで共有されます。PNG / JPEG / WebP / GIF に対応し、長辺が ' + AVATAR_MAX_SIDE + ' px を超える画像は自動で縮小されます。'
        : '組み込みエントリはパッケージ内のロゴで固定されており、個別には変更できません。ファイルペットのアバターを変更するには、そのペットが属するエントリに切り替えてください。',
    }),
  ];
  if (editable) {
    const input = make('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true });
    const upload = make('button', { class: 'btn', type: 'button', text: 'アバターをアップロード' });
    upload.addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
      const file = input.files && input.files[0];
      input.value = '';
      if (file) void uploadAvatar(assetRoot, file, result, image);
    });
    children.push(upload, input);
  }
  children.push(result);
  return make('div', { class: 'avatarRow' }, [image, make('div', { class: 'avatarBox' }, children)]);
}
`;
}

//#endregion
//#region src/standalone/settings-page/script/boot.ts
function bootScript() {
	return `
let protocolSelect = null;
let serviceSelect = null;

function mountProtocolSelect() {
  const host = byId('protocol-host');
  if (!host) return;
  protocolSelect = createSelect(
    [
      { value: 'openai-compatible', label: 'OpenAI 互換' },
      { value: 'anthropic', label: 'Anthropic' },
    ],
    'openai-compatible',
    () => forgetModelOptions(),
  );
  protocolSelect.root.firstElementChild.setAttribute('aria-labelledby', 'protocol-label');
  host.append(protocolSelect.root);
}

function mountServiceSelect() {
  const host = byId('service-host');
  if (!host) return;
  // 选项由 populateAi 读到的服务商目录重填；这里先给一项，避免首帧空白。
  serviceSelect = createSelect([{ value: 'custom', label: 'カスタム' }], 'custom', (picked) => {
    onServicePicked(picked);
  });
  serviceSelect.root.firstElementChild.setAttribute('aria-labelledby', 'service-label');
  host.append(serviceSelect.root);
}

function selectTab(name) {
  for (const cell of document.querySelectorAll('[data-tab]')) {
    const active = cell.dataset.tab === name;
    cell.setAttribute('aria-selected', active ? 'true' : 'false');
    const panel = byId('panel-' + cell.dataset.tab);
    if (panel) panel.hidden = !active;
    if (active && cell.dataset.title) {
      const title = byId('page-title');
      if (title) title.textContent = cell.dataset.title;
    }
  }
}

function wireTabs() {
  const cells = Array.prototype.slice.call(document.querySelectorAll('.navCell'));
  cells.forEach((cell, index) => {
    cell.addEventListener('click', () => selectTab(cell.dataset.tab));
    cell.addEventListener('keydown', (event) => {
      const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight';
      const backward = event.key === 'ArrowUp' || event.key === 'ArrowLeft';
      if (!forward && !backward) return;
      event.preventDefault();
      const step = forward ? 1 : -1;
      const next = cells[(index + step + cells.length) % cells.length];
      next.focus();
      selectTab(next.dataset.tab);
    });
  });
}

async function loadVoiceCatalog() {
  // 音色与识别实现都是宿主目录：注册了哪些实现，页面就列哪些。
  // 拉不到就回落构建期注入的内置清单，至少内置实现还能选。
  try {
    const body = await callApi('GET', '/voice/voices');
    if (body && Array.isArray(body.providers)) {
      state.voiceOptions = body.providers.flatMap((group) =>
        (group.voices || []).map((voice) => ({
          id: voice.id,
          name: voice.name,
          tag: voice.tag || '',
          provider: group.name,
        })),
      );
    }
  } catch {
    /* 回落内置清单 */
  }
  try {
    const body = await callApi('GET', '/voice/hear-providers');
    if (body && Array.isArray(body.providers)) state.speechProviders = body.providers;
  } catch {
    /* 回落空列表：下拉只显示当前值 */
  }
  try {
    const body = await callApi('GET', '/memory/providers');
    if (body && Array.isArray(body.providers)) state.memoryProviders = body.providers;
  } catch {
    /* 回落空列表：下拉只显示当前值 */
  }
  try {
    const body = await callApi('GET', '/balance/providers');
    if (body && Array.isArray(body.providers)) state.balanceProviders = body.providers;
  } catch {
    /* 回落空列表：下拉只剩「跟随当前对话服务商」 */
  }
}

async function loadPets() {
  const status = byId('pet-status');
  setStatus(status, 'ローカル設定を読み込んでいます…');
  try {
    const config = await callApi('GET', '/config');
    const meta = await callApi('GET', '/config/meta').catch(() => null);
    if (!config || config.ok === false || !config.main) throw new Error('設定の読み込みに失敗しました：ホストから有効な設定が返されませんでした。');
    state.meta = meta;
    initDrafts(config);
    renderPetsPanel();
    byId('pet-save').disabled = false;
    setStatus(status, '');
  } catch (error) {
    setStatus(status, (error && error.message) || String(error), 'error');
  }
}

async function loadAi() {
  const status = byId('status');
  try {
    populateAi(await aiRequest('GET'));
    byId('save').disabled = false;
    setStatus(status, '設定はこのマシン内にのみ保存されます。');
  } catch (error) {
    setStatus(status, (error && error.message) || String(error), 'error');
  }
}

function boot() {
  wireTabs();
  selectTab('chat');
  // 刷新后地址栏里的令牌已被清掉，此时靠首次访问换来的 HttpOnly cookie 继续；
  // cookie 也没了的时候，各面板自己的请求会失败并显示重新打开设置的提示。
  mountServiceSelect();
  mountProtocolSelect();
  wireAiPanel();
  byId('pet-save').addEventListener('click', savePets);
  window.addEventListener('beforeunload', (event) => {
    if (!state.dirty) return;
    event.preventDefault();
    event.returnValue = '';
  });
  // 目录先于配置渲染：voiceCard 要用它决定下拉里有哪些音色与识别实现
  loadVoiceCatalog().then(loadPets);
  loadAi();
}
`;
}

//#endregion
//#region src/standalone/settings-page/script/core.ts
function coreScript(routePath, consts) {
	return `
const TOKEN = new URLSearchParams(location.hash.slice(1)).get('token') || '';
history.replaceState(null, '', location.pathname);
const API = ${JSON.stringify(routePath)};
const VOICES = ${JSON.stringify(consts.voices)};
const DEFAULT_VOICE_ID = ${JSON.stringify(consts.defaultVoice)};
const FONT_IDS = ${JSON.stringify(consts.fonts)};
const DISPLAYS = ${JSON.stringify(consts.displays)};
const CORNERS = ${JSON.stringify(consts.corners)};
const FALLBACK_PHYSICS = ${JSON.stringify(consts.physics)};
const FALLBACK_FONT = ${JSON.stringify(consts.font)};
const FALLBACK_WEIGHTS = ${JSON.stringify(consts.weights)};
const POWERCONTEXT_ID = ${JSON.stringify(consts.powerContextProviderId)};
const FALLBACK_INTERVAL_SEC = 300;
const state = { config: null, meta: null, globals: null, pets: {}, prompts: {}, entry: 'main', petIndex: 0, dirty: false, voiceOptions: null, speechProviders: null, memoryProviders: null, balanceProviders: null };

function byId(id) {
  return document.getElementById(id);
}

function make(tag, props, kids) {
  const node = document.createElement(tag);
  if (props) {
    for (const key of Object.keys(props)) {
      const value = props[key];
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'value') node.value = value;
      else if (key === 'checked' || key === 'disabled' || key === 'hidden') node[key] = value === true;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, String(value));
    }
  }
  if (kids) {
    for (const kid of kids) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
  }
  return node;
}

function setStatus(node, text, kind) {
  if (!node) return;
  node.textContent = text;
  node.dataset.error = kind === 'error' ? 'true' : 'false';
  node.dataset.ok = kind === 'ok' ? 'true' : 'false';
}

function markDirty(value) {
  state.dirty = value;
  const badge = byId('dirty');
  if (badge) badge.hidden = !value;
}

async function callApi(method, path, body) {
  const response = await fetch(API + path, {
    method: method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body
      ? { 'X-DSH-Pet-Token': TOKEN, 'Content-Type': 'application/json' }
      : { 'X-DSH-Pet-Token': TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 403) throw new Error('開くための認証情報の有効期限が切れました。デスクトップペットのメニューから設定を開き直してください。');
    if (response.status === 429) throw new Error('保存の間隔が短すぎます。1 分ほど待ってから再試行してください。');
    throw new Error((data && (data.message || data.error)) || 'ローカルサービスが一時的にリクエストを処理できません');
  }
  return data;
}
`;
}

//#endregion
//#region src/standalone/settings-page/script/globals.ts
function globalsScript() {
	return `
function globalCards() {
  return [globalFlagsCard, voiceCard, balanceCard, fontCard, physicsCard, motionCard, modelCard, memoryCard, environmentCard, advancedCard];
}

function setGlobal(key, value) {
  state.globals[key] = value;
}

function globalFlagsCard() {
  const g = state.globals;
  return card('グローバルスイッチ', 'すべてのペットに適用されます。保存するとすぐに書き込まれます。', [
    toggleRow('g-notify', 'システム通知', 'チャットの完了、生成の失敗、権限リクエストなどのイベントをシステム通知で表示します。', g.notificationsEnabled, (value) => setGlobal('notificationsEnabled', value)),
    toggleRow('g-notify-focused', 'フォーカス中も通知', 'このページを開いてウィンドウがアクティブなときも、通知の表示と作業状態の読み上げを行います。既定ではオフです。', g.notifyWhenFocused, (value) => setGlobal('notifyWhenFocused', value)),
    toggleRow('g-click', 'クリック音', 'ペットをクリックすると内蔵の効果音を再生します。', g.clickSoundEnabled, (value) => setGlobal('clickSoundEnabled', value)),
    toggleRow('g-name-tip', 'ホバーで名前を表示', 'ペットにマウスを重ねると名前のヒントを表示します。オフにするとペット本体だけになります。', g.nameTooltipEnabled, (value) => setGlobal('nameTooltipEnabled', value)),
    toggleRow('g-auto-silent', '自動タスクを無音化', 'スケジュールタスクが開始したターンは完全に無音になります（作業状態の表示・読み上げ・通知なし）。手動で送ったメッセージには影響しません。', g.automationSilent, (value) => setGlobal('automationSilent', value)),
    toggleRow('g-whisper-image', 'ひとりごとの画像', 'ひとりごとのときに、モデルがミーム画像を 1 枚選べるようにします。', g.whisperImageEnabled, (value) => setGlobal('whisperImageEnabled', value)),
    toggleRow('g-chat-image', 'チャットの画像', 'チャットの文脈に合わせて、ミーム画像の一覧からモデルが画像を選びます。', g.chatImageEnabled, (value) => setGlobal('chatImageEnabled', value)),
    toggleRow('g-chat-anim', 'チャットのアクション', 'チャットの内容に合わせて、モデルが選んだアクションをその場で再生します。', g.chatAnimationEnabled, (value) => setGlobal('chatAnimationEnabled', value)),
    toggleRow('g-confine', '現在の画面に固定', '投げたときや自動で動き回るときも、現在いるモニターの範囲内だけで動きます。', g.confineToScreen, (value) => setGlobal('confineToScreen', value)),
    toggleRow('g-tray', 'システムトレイ', 'デスクトップモードでは通知領域に常駐します。オフにすると、タスクバーからしか元に戻せなくなります。', g.trayEnabled, (value) => setGlobal('trayEnabled', value)),
  ]);
}

function environmentCard() {
  const g = state.globals;
  const feedback = make('p', { class: 'fieldHint', text: '', hidden: true });
  const show = (text) => {
    feedback.textContent = text;
    feedback.hidden = false;
  };
  const input = make('input', { type: 'text', id: 'g-env-city', value: g.environmentCity || '' });
  input.placeholder = '空欄 = 自動判定';
  input.addEventListener('input', () => {
    setGlobal('environmentCity', input.value);
    markDirty(true);
    feedback.hidden = true;
  });
  // 检测走宿主已有的环境查询（不带 pet = 纯查询，不点亮气泡），把 IP 定位结果回填。
  // 必带 fresh=1：不带就会读到 10 分钟内的缓存定位，用户点了检测却拿到旧城市。
  // 必带 ip=1：不带就会把配置里已填的城市原样回显，检测按钮等于没作用。
  // 回填后不自动保存——用户可能还要改，统一走页面底部的保存。
  const detect = button('検出', () => {
    detect.textContent = '検出中…';
    detect.disabled = true;
    callApi('POST', '/environment?fresh=1&ip=1')
      .then((facts) => {
        if (!facts || typeof facts.city !== 'string' || !facts.city) {
          show('ホストから都市が返されませんでした（IP による位置情報の取得に失敗）。手動で入力してください。');
          return;
        }
        input.value = facts.city;
        setGlobal('environmentCity', facts.city);
        markDirty(true);
        show('入力しました：' + facts.city + '（保存で反映）');
      })
      .catch((error) => show('検出に失敗しました：' + (error && error.message ? error.message : String(error))))
      .finally(() => {
        detect.textContent = '検出';
        detect.disabled = false;
      });
  });
  return card('環境と位置情報', '天気をどの都市で調べるかを設定します。空欄の場合は接続元 IP から自動判定し、都市名を入力した場合はその都市で検索します。', [
    fieldRow('g-env-city', '都市', make('div', { class: 'row' }, [input, detect]), '都市名を入力してください。「東京」でも「東京都」でも構いません。'),
    feedback,
  ]);
}

function voiceCard() {
  const g = state.globals;
  // 运行时目录优先：宿主注册了 Edge / DeepSeek 就都列出来；拉不到回落构建期的内置清单
  const voices = state.voiceOptions && state.voiceOptions.length > 0
    ? state.voiceOptions
    : VOICES.map((voice) => ({ id: voice.id, name: voice.name, tag: voice.tag, provider: voice.provider }));
  const speechProviders = state.speechProviders || [];
  return card('音声', '音声の 4 種類にはそれぞれ独立したスイッチがあり、声質・音声認識エンジン・音量は共通です。', [
    toggleRow('g-voice', '手動での読み上げ', '右クリックメニューやスラッシュコマンドで実行したひとりごとと、チャットの返信を読み上げます。', g.voiceEnabled, (value) => setGlobal('voiceEnabled', value)),
    selectField('g-voice-name', '声質', g.voiceName, voices.map((voice) => ({ value: voice.id, label: voice.name + (voice.tag ? ' · ' + voice.tag : ''), group: voice.provider })), (value) => setGlobal('voiceName', value)),
    numberField('g-voice-volume', '音量（0–1）', g.voiceVolume, (value) => setGlobal('voiceVolume', clampNumber(value, 0, 1, 1)), { min: 0, max: 1, step: 0.05 }),
    toggleRow('g-voice-whisper', 'ひとりごとも読み上げる', '定期的に生成されるひとりごとを読み上げます。', g.voiceWhisperEnabled, (value) => setGlobal('voiceWhisperEnabled', value)),
    toggleRow('g-voice-todo', 'ToDo リマインダーも読み上げる', '期限が来た ToDo のリマインダーを読み上げます。', g.voiceTodoEnabled, (value) => setGlobal('voiceTodoEnabled', value)),
    toggleRow('g-voice-notify', '作業状態の読み上げ', 'タスクの完了・失敗・確認待ちのときに、設定された作業状態のメッセージを読み上げます。ページが非表示のときも再生されます。', g.voiceNotifyEnabled, (value) => setGlobal('voiceNotifyEnabled', value)),
    selectField('g-speech-provider', '音声認識', g.speechProvider, speechProviders.map((item) => ({ value: item.id, label: item.name })), (value) => setGlobal('speechProvider', value), '録音した音声をどのエンジンで文字起こしするかを選択します。対応するプラグインを追加すると選択肢が増えます。選択したエンジンが利用できない場合は明示的にエラーになり、別のエンジンへ自動で切り替わることはありません。'),
  ]);
}

function balanceCard() {
  const g = state.globals;
  const providers = state.balanceProviders || [];
  // 「跟随」是空值选项：它就是默认，所以这张卡没有单独的「恢复默认」
  const options = [{ value: '', label: '現在のチャットプロバイダーに従う' }].concat(
    providers.map((item) => ({ value: item.id, label: item.name })),
  );
  return card('残高', '残高照会に使うプロバイダーを選択します。既定では現在のチャットプロバイダーに従い、同じ API キーを使用します。', [
    selectField('g-balance-provider', '残高プロバイダー', g.balanceProvider, options, (value) => setGlobal('balanceProvider', value), '特定のプロバイダーを指定すると、そのプロバイダーに保存済みの API キーを使用します。選択肢は登録済みのプロバイダーから作られ、サードパーティーの残高プラグインを追加すると増えます。'),
  ]);
}

function fontCard() {
  const g = state.globals;
  return card('外観とフォント', 'バブル、ツールチップ、チャットウィンドウで共通して使うフォントです。', [
    selectField('g-font-family', 'フォント', g.font.family, FONT_IDS.map((id) => ({ value: id, label: id })), (value) => { g.font = Object.assign({}, g.font, { family: value }); }),
    numberField('g-font-size', '文字サイズ（px）', g.font.size, (value) => { g.font = Object.assign({}, g.font, { size: clampNumber(value, 4, 200, 21) }); }, { min: 4, max: 200, step: 1, hint: 'バブルとツールチップだけに適用されます。チャットウィンドウの文字サイズは変わりません。' }),
    toggleRow('g-font-follow', '文字サイズをペットの大きさに合わせる', 'オフにすると、上の文字サイズに固定され、ウィンドウサイズに合わせて変化しなくなります。', g.font.followPet, (value) => { g.font = Object.assign({}, g.font, { followPet: value }); }),
    // 笔记面板大小：三档预设，只改面板的宽与高（一屏多读几行），不改文字大小——
    // 文字仍由上面的「字号」决定。宽度锚在气泡字号上，所以紧凑档也不会窄于待办面板。
    selectField('g-note-scale', 'ノートパネルの大きさ', String(state.globals.notePanelScale), [
      { value: '0.85', label: 'コンパクト' },
      { value: '1', label: '標準' },
      { value: '1.25', label: 'ゆったり' },
    ], (value) => setGlobal('notePanelScale', Number(value)), 'パネルの幅と高さだけを変更し、一度に表示できる行数を増やします。文字サイズは上の設定に従い、バブルと ToDo パネルには影響しません。'),
  ]);
}

function physicsCard() {
  const g = state.globals;
  return card('ドラッグ＆投げの感触', 'すべてのペットに共通です。数値の変更は保存後に反映されます。', [
    make('div', { class: 'grid2' }, [
      numberField('g-gravity', '重力加速度（px/s²）', g.physics.gravity, (value) => { g.physics = Object.assign({}, g.physics, { gravity: clampNumber(value, 0, 10000, 1400) }); }, { min: 0, max: 10000, step: 10 }),
      numberField('g-restitution', '弾性（0–1）', g.physics.restitution, (value) => { g.physics = Object.assign({}, g.physics, { restitution: clampNumber(value, 0, 1, 0.78) }); }, { min: 0, max: 1, step: 0.01 }),
    ]),
    make('div', { class: 'grid2' }, [
      numberField('g-friction', '接触摩擦（/s）', g.physics.groundFriction, (value) => { g.physics = Object.assign({}, g.physics, { groundFriction: clampNumber(value, 0, 30, 2.5) }); }, { min: 0, max: 30, step: 0.1 }),
      numberField('g-power', '投げる力', g.physics.throwPower, (value) => { g.physics = Object.assign({}, g.physics, { throwPower: clampNumber(value, 0.1, 5, 1) }); }, { min: 0.1, max: 5, step: 0.1 }),
    ]),
    toggleRow('g-ceiling', '天井での跳ね返り', 'オフにすると上側に境界がなくなり、投げたペットが画面の上端より外へ飛び出せます。', g.physics.ceilingBounce !== false, (value) => { g.physics = Object.assign({}, g.physics, { ceilingBounce: value }); }),
    toggleRow('g-collide', 'ペット同士の衝突', '飛んでいるペットがほかのペットに当たると、運動量に応じて弾き返されます。', g.physics.petCollision !== false, (value) => { g.physics = Object.assign({}, g.physics, { petCollision: value }); }),
    toggleRow('g-spring', 'バネ追従', 'オン（既定）＝ドラッグ中にバネのようにポインターを追従し、少し遅れて柔らかく動きます。オフ＝即座に追従し、ペットがマウスに直接ぴったり付きます。投げる強さには影響しません。', g.physics.dragSpring !== false, (value) => { g.physics = Object.assign({}, g.physics, { dragSpring: value }); }),
    toggleRow('g-tilt', '飛行中の傾き', 'オン（既定）＝投げたあと、体が速度の向きに傾き、着地または停止すると元に戻ります。オフ＝常に直立したままです。姿勢だけを変え、飛行軌道には影響しません。', g.physics.flightTilt !== false, (value) => { g.physics = Object.assign({}, g.physics, { flightTilt: value }); }),
  ]);
}

function motionCard() {
  const g = state.globals;
  const weights = g.animationWeights;
  const actionId = 'g-motion-action';
  const actionValue = () => String(Math.max(0, 100 - weights.idle - weights.turn - weights.move));
  const syncAction = () => {
    const node = byId(actionId);
    if (node) node.value = actionValue();
  };
  const weightField = (key, label) =>
    numberField('g-motion-' + key, label, weights[key], (value) => {
      const others = weights.idle + weights.turn + weights.move - weights[key];
      const max = Math.max(0, 100 - others);
      weights[key] = Math.round(Math.min(Math.max(value, 0), max));
      syncAction();
    }, { min: 0, max: 100, step: 1 });
  return card('アクション頻度', '4 つの項目のうち、待機・方向転換・移動は変更できます。ランダムアクションは残りの合計から自動計算されます（= 100 − その他 3 項目）。すべてのペットに共通ですが、pet pack は自身の種類ファイルで上書きできます。', [
    make('div', { class: 'grid2' }, [
      weightField('idle', '待機（%）'),
      weightField('turn', '方向転換（%）'),
      weightField('move', '移動（%）'),
      numberField(actionId, 'ランダムアクション（%、自動）', actionValue(), () => {}, { min: 0, max: 100, step: 1, readOnly: true }),
    ]),
  ]);
}

function modelCard() {
  const g = state.globals;
  return card('チャットのコンテキスト', 'モデルと接続方法は「モデル接続」で設定します。ここでは、チャットで保持するコンテキストの量を設定します。', [
    make('div', { class: 'grid2' }, [
      numberField('g-memory', 'チャット記憶のラウンド数', g.chatMemoryRounds, (value) => setGlobal('chatMemoryRounds', Math.round(clampNumber(value, 0, 100, 0))), { min: 0, max: 100, step: 1, hint: '0 の場合は履歴を引き継ぎません。' }),
      numberField('g-image-limit', '画像の上限枚数', g.chatImageLimit, (value) => setGlobal('chatImageLimit', Math.round(clampNumber(value, 0, 50, 0))), { min: 0, max: 50, step: 1, hint: '0 の場合は制限しません。' }),
    ]),
  ]);
}

function memoryCard() {
  const g = state.globals;
  const memoryProviders = state.memoryProviders || [];
  const isPowerContext = g.memory.provider === POWERCONTEXT_ID;
  // PowerContext 的参数只属于它：选中别家时整块隐藏。用 hidden 切换而不是整卡重渲染——
  // 重渲染会把正在输入的光标位置丢掉。
  const details = make('div', { class: 'grid2', hidden: !isPowerContext }, [
    textField('g-pc-endpoint', 'PowerContext のアドレス', g.memory.powercontext.endpoint, (value) => {
      g.memory.powercontext = Object.assign({}, g.memory.powercontext, { endpoint: value });
    }, { hint: 'ローカルで稼働中の PowerContext サービスのルートアドレス（例：http://127.0.0.1:8000）。' }),
    textField('g-pc-token', 'アクセストークン', g.memory.powercontext.token, (value) => {
      g.memory.powercontext = Object.assign({}, g.memory.powercontext, { token: value });
    }, { secret: true, hint: 'サーバー側で認証を有効にしていない場合は空欄にしてください。トークンはローカル設定にのみ保存され、ログには出力されません。' }),
  ]);
  const optimize = make('div', { hidden: !isPowerContext }, [
    toggleRow('g-pc-optimize', 'クエリ最適化', 'オンにすると、モデルが発言を検索クエリに書き換え、直近 2 ラウンドを使って指示語を解決します。既定ではオフです。指示語は通常直前の発言を指しており、その内容はすでに会話履歴に含まれています。', g.memory.powercontext.optimizeQuery, (value) => {
      g.memory.powercontext = Object.assign({}, g.memory.powercontext, { optimizeQuery: value });
    }),
  ]);
  return card('長期記憶', 'チャットで使用する記憶の実装を選択します。下のアドレス・トークン・スイッチは PowerContext 専用です。', [
    selectField('g-memory-provider', '記憶の実装', g.memory.provider, memoryProviders.map((item) => ({ value: item.id, label: item.name })), (value) => {
      g.memory.provider = value;
      const show = value === POWERCONTEXT_ID;
      details.hidden = !show;
      optimize.hidden = !show;
    }, 'チャットで使用する記憶の実装を選択します。組み込みの実装は直近の数ラウンド分の履歴だけを保持します。サードパーティーの記憶プラグインを追加すると選択肢が増え、該当する実装が見つからない場合は組み込みの実装に戻ります。'),
    details,
    optimize,
  ]);
}

function pathRows() {
  const meta = state.meta || {};
  const rows = [];
  const pairs = [['ユーザー設定', meta.user], ['組み込みの既定', meta.default], ['アニメーション設定', meta.animations], ['ミーム画像', meta.memes], ['ToDo データ', meta.todos], ['ログ', meta.logs]];
  for (const pair of pairs) {
    if (!pair[1]) continue;
    rows.push(make('div', { class: 'pathRow' }, [
      make('span', { class: 'pathKey', text: pair[0] }),
      make('span', { class: 'pathValue', text: String(pair[1]), title: String(pair[1]) }),
    ]));
  }
  if (Array.isArray(meta.storage)) {
    for (const item of meta.storage) {
      if (!item || !item.path) continue;
      rows.push(make('div', { class: 'pathRow' }, [
        make('span', { class: 'pathKey', text: item.exists === false ? '未作成' : '作成済み' }),
        make('span', { class: 'pathValue', text: String(item.path), title: String(item.path) }),
      ]));
    }
  }
  return rows.length ? rows : [make('p', { class: 'empty', text: '保存先の情報を取得できません。' })];
}

function advancedCard() {
  return card('詳細設定', '設定ファイルを直接編集する場合は、ここで保存先を確認できます。「組み込みの既定でユーザー設定を上書き」を実行すると、ユーザー設定が組み込みの既定内容に置き換わります。', [
    make('div', {}, pathRows()),
    make('div', { class: 'testRow' }, [button('組み込みの既定でユーザー設定を上書き', syncFromDefault)]),
  ]);
}

async function syncFromDefault() {
  const confirmed = await confirmDialog({
    title: '組み込みの既定でユーザー設定を上書き',
    text: '現在のユーザー設定はすべて置き換えられます。この操作は元に戻せません。',
    confirmLabel: '上書き',
    danger: true,
  });
  if (!confirmed) return;
  const status = byId('pet-status');
  setStatus(status, '同期しています…');
  try {
    const merged = await callApi('POST', '/config');
    initDrafts(merged);
    markDirty(false);
    renderPetsPanel();
    setStatus(status, '組み込みの既定でユーザー設定を上書きしました。', 'ok');
  } catch (error) {
    setStatus(status, error && error.message ? error.message : String(error), 'error');
  }
}
`;
}

//#endregion
//#region src/standalone/settings-page/script/model-picker.ts
function modelPickerScript() {
	return `
const AI_MODELS_URL = '/standalone-ai/models';

/** 上一次拉到的候选；null 表示还没拉过，需要先请求。 */
let modelOptions = null;

function modelLabel(model) {
  return model.name && model.name !== model.id ? model.name + '（' + model.id + '）' : model.id;
}

function openModelMenu(trigger) {
  if (!modelOptions) return;
  openSelectMenu(
    trigger,
    modelOptions,
    byId('model').value.trim(),
    (picked) => {
      byId('model').value = picked;
      markDirty(true);
      setStatus(byId('model-result'), 'モデル名を入力しました。保存を忘れずに。', 'ok');
    },
    byId('model-combo'),
    // 上百个模型时手翻不现实：顶部给一个过滤框，输入即筛。
    'モデル ID または名前を検索',
  );
}

function forgetModelOptions() {
  modelOptions = null;
  setStatus(byId('model-result'), '');
}

async function fetchModelOptions(trigger) {
  const result = byId('model-result');
  trigger.disabled = true;
  setStatus(result, 'エンドポイントからモデル一覧を取得しています…');
  try {
    const response = await fetch(AI_MODELS_URL, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-DSH-Pet-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocol: protocolSelect ? protocolSelect.getValue() : 'openai-compatible',
        baseUrl: byId('baseUrl').value.trim(),
        apiKey: byId('apiKey').value,
      }),
    });
    if (response.status === 403) throw new Error('開くための認証情報の有効期限が切れました。デスクトップペットのメニューから設定を開き直してください。');
    const data = await response.json().catch(() => null);
    if (!data) throw new Error('ローカル API から応答がありません。再試行してください。');
    if (!data.ok) throw new Error(data.message || '取得に失敗しました');
    const models = data.models || [];
    if (!models.length) {
      setStatus(result, 'エンドポイントからモデルが返されませんでした。手動で入力してください。', 'error');
      return;
    }
    modelOptions = models.map((model) => ({ value: model.id, label: modelLabel(model) }));
    setStatus(result, 'モデルを ' + models.length + ' 件取得しました。選択すると入力されます。', 'ok');
    openModelMenu(trigger);
  } catch (error) {
    setStatus(result, error && error.message ? error.message : String(error), 'error');
  } finally {
    trigger.disabled = false;
  }
}

function wireModelPicker() {
  const toggle = byId('model-toggle');
  if (!toggle) return;
  toggle.append(chevron());
  toggle.addEventListener('click', () => {
    if (modelOptions) openModelMenu(toggle);
    else void fetchModelOptions(toggle);
  });
  byId('baseUrl').addEventListener('input', forgetModelOptions);
}
`;
}

//#endregion
//#region src/standalone/settings-page/script/overlay.ts
function overlayScript() {
	return `
let openMenu = null;

function closeMenu() {
  if (!openMenu) return;
  const dispose = openMenu;
  openMenu = null;
  dispose();
}

function chevron() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'selectChevron');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M4 6.5 8 10.5 12 6.5');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.4');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

function placeMenu(menu, trigger, widthOf) {
  const rect = trigger.getBoundingClientRect();
  const span = widthOf ? widthOf.getBoundingClientRect() : rect;
  const below = window.innerHeight - rect.bottom;
  const height = Math.min(260, Math.max(120, below > 200 ? below - 16 : rect.top - 16));
  menu.style.left = Math.round(span.left) + 'px';
  menu.style.width = Math.round(span.width) + 'px';
  menu.style.maxHeight = Math.round(height) + 'px';
  if (below > 200 || rect.top < 220) menu.style.top = Math.round(rect.bottom + 4) + 'px';
  else menu.style.top = Math.round(rect.top - height - 4) + 'px';
}

/**
 * 打开一个下拉菜单。
 * @param trigger - 触发按钮，用来定位、判断「点外面」与标记展开状态。
 * @param options - 候选项，每项 { value, label }。
 * @param current - 当前值。
 * @param onPick - 选中回调。
 * @param widthOf - 菜单对齐宽度的参照元素；缺省与 trigger 同宽，用于触发按钮比菜单窄的组合框。
 * @param search - 搜索框占位文案；给出时菜单顶部固定一个过滤输入框。
 */
function openSelectMenu(trigger, options, current, onPick, widthOf, search) {
  closeMenu();
  const menu = make('ul', { class: 'selectMenu' });
  menu.setAttribute('role', 'listbox');
  const items = [];
  // 分组标题只是分隔行：不进 items，键盘索引与高亮完全不受影响
  let prevGroup = null;
  // 搜索框必须先插进菜单，再插候选项，保证它固定在最上面
  let searchInput = null;
  if (search) {
    const row = make('li', { class: 'selectSearchRow' });
    row.setAttribute('role', 'presentation');
    searchInput = make('input', { type: 'search', class: 'selectSearch', placeholder: search });
    searchInput.setAttribute('aria-label', search);
    row.append(searchInput);
    menu.append(row);
  }
  for (const option of options) {
    if (option.group && option.group !== prevGroup) {
      const title = make('li', { class: 'selectGroup', text: option.group });
      title.setAttribute('role', 'presentation');
      menu.append(title);
      prevGroup = option.group;
    }
    const item = make('li', { class: 'selectItem', text: option.label });
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', option.value === current ? 'true' : 'false');
    item.addEventListener('click', () => pick(option.value));
    menu.append(item);
    items.push({ node: item, value: option.value });
  }
  // 过滤后一个都不剩时的说明行；没有搜索框时永远隐藏
  const emptyRow = make('li', { class: 'selectEmpty', text: '一致するモデルがありません' });
  emptyRow.setAttribute('role', 'presentation');
  emptyRow.hidden = true;
  menu.append(emptyRow);
  document.body.append(menu);
  placeMenu(menu, trigger, widthOf);
  trigger.setAttribute('aria-expanded', 'true');
  // 可见项：没有搜索框时就是全部；过滤后只留命中的那些
  let visible = items.slice();
  let active = 0;
  const start = visible.findIndex((entry) => entry.value === current);
  highlight(start < 0 ? 0 : start);

  function highlight(index) {
    if (visible.length === 0) {
      active = 0;
      return;
    }
    active = (index + visible.length) % visible.length;
    visible.forEach((entry, position) => {
      const on = position === active;
      entry.node.classList.toggle('active', on);
      if (on) entry.node.scrollIntoView({ block: 'nearest' });
    });
  }

  function applyFilter() {
    const query = searchInput.value.trim().toLowerCase();
    visible = [];
    for (const entry of items) {
      // 命中判定用渲染出来的文字：id 与显示名都在里面，搜哪个都行
      const hit = query === '' || entry.node.textContent.toLowerCase().indexOf(query) >= 0;
      entry.node.hidden = !hit;
      if (hit) visible.push(entry);
    }
    // 搜索期间分组标题只会挡路，有查询词时一并藏起来
    for (const title of menu.querySelectorAll('.selectGroup')) title.hidden = query !== '';
    emptyRow.hidden = visible.length > 0;
    highlight(0);
  }

  function pick(value) {
    dispose();
    onPick(value);
  }

  function onKey(event) {
    // 搜索框里的空格是输入，不能被当成「选中当前项」
    const inSearch = searchInput !== null && event.target === searchInput;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dispose();
      trigger.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      highlight(active + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === ' ' && inSearch) {
      // 交给输入框
    } else if (event.key === 'Enter' || event.key === ' ') {
      if (visible.length === 0) return;
      event.preventDefault();
      pick(visible[active].value);
      trigger.focus();
    } else if (event.key === 'Tab') {
      dispose();
    }
  }

  function onPointer(event) {
    if (menu.contains(event.target) || trigger.contains(event.target)) return;
    dispose();
  }

  function onReflow() {
    placeMenu(menu, trigger, widthOf);
  }

  function dispose() {
    if (!menu.isConnected) return;
    menu.remove();
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('pointerdown', onPointer, true);
    window.removeEventListener('scroll', onReflow, true);
    window.removeEventListener('resize', onReflow);
    if (openMenu === dispose) openMenu = null;
  }

  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onPointer, true);
  window.addEventListener('scroll', onReflow, true);
  window.addEventListener('resize', onReflow);
  openMenu = dispose;
  if (searchInput) {
    searchInput.addEventListener('input', applyFilter);
    searchInput.focus();
  }
}

/**
 * 造一个下拉选择器。
 * @param options - 候选项，每项 { value, label }。
 * @param value - 初始值。
 * @param onChange - 用户选择后回调。
 * @returns 根节点与读写当前值、替换选项的方法。
 */
function createSelect(options, value, onChange) {
  const root = make('div', { class: 'select' });
  const trigger = make('button', { type: 'button', class: 'selectTrigger' });
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const label = make('span', { class: 'selectValue' });
  trigger.append(label, chevron());
  root.append(trigger);
  let current = value;

  function paint() {
    const hit = options.find((option) => option.value === current);
    label.textContent = hit ? hit.label : current;
    trigger.disabled = options.length <= 1;
  }

  trigger.addEventListener('click', () => {
    if (openMenu) {
      closeMenu();
      return;
    }
    openSelectMenu(trigger, options, current, (picked) => {
      current = picked;
      paint();
      onChange(picked);
    });
  });

  paint();
  return {
    root: root,
    getValue: () => current,
    setValue: (next) => {
      current = next;
      paint();
    },
    setOptions: (next) => {
      options = next;
      paint();
    },
    redraw: paint,
  };
}

/**
 * 弹出确认框。
 * @param options - 标题、正文、按钮文案与是否危险操作。
 * @returns 用户确认时为 true。
 */
function confirmDialog(options) {
  const config = options || {};
  return new Promise((resolve) => {
    const mask = make('div', { class: 'dialogMask' });
    const panel = make('div', { class: 'dialog' });
    panel.setAttribute('role', 'alertdialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', config.title || '確認');
    const text = make('p', { class: 'dialogText', text: config.text || '' });
    // cancelLabel 传 null 表示只提示、不给取消：用于「不能删除最后一只」这类纯说明。
    const cancel =
      config.cancelLabel === null
        ? null
        : make('button', { type: 'button', class: 'btn', text: config.cancelLabel || 'キャンセル' });
    const confirm = make('button', {
      type: 'button',
      class: 'btn ' + (config.danger ? 'danger' : 'primary'),
      text: config.confirmLabel || '確定',
    });
    const actions = make('div', { class: 'dialogActions' }, cancel ? [cancel, confirm] : [confirm]);
    panel.append(make('h2', { class: 'dialogTitle', text: config.title || '確認' }), text, actions);
    mask.append(panel);
    document.body.append(mask);

    function close(result) {
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(result);
    }

    function onKey(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(false);
        return;
      }
      if (event.key !== 'Tab' || !cancel) return;
      event.preventDefault();
      (document.activeElement === confirm ? cancel : confirm).focus();
    }

    if (cancel) cancel.addEventListener('click', () => close(false));
    confirm.addEventListener('click', () => close(true));
    mask.addEventListener('pointerdown', (event) => {
      if (event.target === mask) close(false);
    });
    document.addEventListener('keydown', onKey, true);
    confirm.focus();
  });
}
`;
}

//#endregion
//#region src/standalone/settings-page/script/pet-card.ts
function petCardScript() {
	return `
function petBar() {
  const list = currentPets();
  const options = list.map((pet, index) => ({ value: String(index), label: (pet.name || pet.id) + '（' + pet.id + '）' }));
  const picker = createSelect(options, String(state.petIndex), (value) => {
    state.petIndex = Number(value);
    renderPetsPanel();
  });
  picker.root.id = 'pet-picker';
  picker.root.firstElementChild.setAttribute('aria-label', 'ペットを選択');
  return make('div', { class: 'petBar' }, [
    picker.root,
    button('追加', addPet),
    button('削除', removePet, { danger: true }),
  ]);
}

function addPet() {
  const list = currentPets();
  let index = list.length + 1;
  let id = (state.entry === 'main' ? 'pet-' : '') + index;
  while (list.some((pet) => pet.id === id)) {
    index += 1;
    id = (state.entry === 'main' ? 'pet-' : '') + index;
  }
  list.push({
    id: id,
    name: '新しいペット',
    size: 462,
    display: 'none',
    balanceEnabled: true,
    whisperEnabled: true,
    workStatusEnabled: true,
    fixedEnabled: false,
    position: { corner: 'bottom-right', marginX: 40, marginY: 40 },
  });
  state.petIndex = list.length - 1;
  markDirty(true);
  renderPetsPanel();
}

async function removePet() {
  const list = currentPets();
  const pet = list[state.petIndex];
  if (!pet) return;
  if (list.length <= 1) {
    await confirmDialog({
      title: '最後の 1 匹は削除できません',
      text:
        state.entry === 'main'
          ? '既定のエントリにはペットを少なくとも 1 匹残す必要があります。0 匹にするとホストに無効と判定されて拒否され、再起動時には組み込みの既定一覧へ戻ります。'
          : '各エントリにはペットを少なくとも 1 匹残す必要があります。0 匹にするとホストに無効と判定されて拒否されます。',
      confirmLabel: 'わかりました',
      cancelLabel: null,
    });
    return;
  }
  const confirmed = await confirmDialog({
    title: 'ペットを削除',
    text: '「' + (pet.name || pet.id) + '」を削除しますか？保存を押すまで変更は書き込まれません。',
    confirmLabel: '削除',
    danger: true,
  });
  if (!confirmed) return;
  list.splice(state.petIndex, 1);
  state.petIndex = Math.max(0, Math.min(state.petIndex, list.length - 1));
  markDirty(true);
  renderPetsPanel();
}

function petCard() {
  const list = currentPets();
  const pet = list[state.petIndex];
  if (!pet) {
    return card('ペット', null, [
      make('p', { class: 'empty', text: 'このエントリにはまだペットがいません。「追加」を押して作成してください。' }),
      make('div', { class: 'testRow' }, [button('追加', addPet)]),
    ]);
  }
  if (!pet.position) pet.position = { corner: 'bottom-right', marginX: 40, marginY: 40 };
  const sizePercent = typeof pet.sizePercent === 'number' ? String(pet.sizePercent) : '';
  const children = [
    petBar(),
    avatarRow(pet),
    textField('pet-name', '表示名', pet.name || '', (value) => { pet.name = value; }),
    textField('pet-id', '識別子（id）', pet.id, (value) => { pet.id = value.trim(); }, { disabled: true, hint: '識別子は素材ディレクトリと記憶ファイルを決めるため、作成後はここで変更できません。' }),
    make('div', { class: 'grid2' }, [
      numberField('pet-size', 'フレームサイズ（px）', pet.size, (value) => { pet.size = value; }, { min: 1, step: 1 }),
      textField('pet-size-percent', '画面幅に対する割合（%）', sizePercent, (value) => {
        if (value.trim() === '') delete pet.sizePercent;
        else pet.sizePercent = Number(value);
      }, { hint: '空欄の場合は px 指定で表示します。' }),
    ]),
    selectField('pet-display', '表示位置', pet.display, DISPLAYS.map((value) => ({ value: value, label: displayLabel(value) })), (value) => { pet.display = value; }, 'web=ブラウザのみ / desktop=デスクトップのみ / both=両方に表示 / none=どちらも非表示'),
    make('div', { class: 'grid2' }, [
      selectField('pet-corner', '配置する隅', pet.position.corner, CORNERS.map((value) => ({ value: value, label: cornerLabel(value) })), (value) => { pet.position.corner = value; }),
      numberField('pet-margin-x', '水平オフセット（px）', pet.position.marginX, (value) => { pet.position.marginX = value; }, { step: 1 }),
    ]),
    numberField('pet-margin-y', '垂直オフセット（px）', pet.position.marginY, (value) => { pet.position.marginY = value; }, { step: 1 }),
    toggleRow('pet-balance', '残高機能', 'オンにすると、このペットは残高が変更されたときにアニメーションを再生してバブルを表示します。', pet.balanceEnabled !== false, (value) => { pet.balanceEnabled = value; }),
    toggleRow('pet-whisper', 'ひとりごと', '定期的にモデルにひとことを生成させて再生します。不要な場合はオフにして、API の利用量を節約できます。', pet.whisperEnabled !== false, (value) => { pet.whisperEnabled = value; }),
    toggleRow('pet-work', '作業状態の連動', '会話の状態に合わせてアニメーションとバブルを切り替えます。モデルは呼び出しません。', pet.workStatusEnabled !== false, (value) => { pet.workStatusEnabled = value; }),
    toggleRow('pet-fixed', 'ペットを固定', 'オンにすると、ランダム再生で方向転換や移動が選ばれなくなります。手動再生とドラッグはこれまでどおり利用できます。', pet.fixedEnabled === true, (value) => { pet.fixedEnabled = value; }),
    make('div', { class: 'field' }, [
      make('label', { for: 'pet-persona', text: 'このペットのペルソナ（任意）' }),
      personaWrap(pet),
      make('p', { class: 'fieldHint', text: personaHint() }),
      make('p', { class: 'fieldHint', text: 'モデルに渡す system は、この文章に名前と時刻の背景情報を自動で加えたものです。ここでは重複して書かないでください。' }),
    ]),
  ];
  return card('ペット', 'ここでは ' + (state.entry === 'main' ? '既定のエントリ' : state.entry) + ' のインスタンスを編集しています。変更は保存を押すと書き込まれます。', children);
}

/** 条目人设提示：占位符里放的就是条目人设正文，这里只说规则。 */
function personaHint() {
  if (state.prompts[state.entry]) return '空欄にすると、所属するエントリのペルソナに従います。入力欄に薄く表示されている文章がその内容です。';
  return 'このエントリにはまだペルソナがありません。空欄にすると、このペットにはシステムプロンプトが設定されません。';
}

/** 人设输入框连同右下角的字数统计；占位符用条目人设全文。 */
function personaWrap(pet) {
  const wrap = make('div', { class: 'personaWrap' });
  const area = make('textarea', { id: 'pet-persona' });
  area.value = typeof pet.whisperPrompt === 'string' ? pet.whisperPrompt : '';
  area.maxLength = 4000;
  area.rows = 4;
  const entryPrompt = state.prompts[state.entry] || '';
  area.placeholder = entryPrompt || '空欄の場合はシステムプロンプトなし';
  const count = make('span', { class: 'personaCount', text: area.value.length + ' 文字' });
  area.addEventListener('input', () => {
    const text = area.value.trim();
    if (text) pet.whisperPrompt = area.value;
    else delete pet.whisperPrompt;
    count.textContent = area.value.length + ' 文字';
    markDirty(true);
  });
  wrap.append(area, count);
  return wrap;
}
`;
}

//#endregion
//#region src/standalone/settings-page/script/pets.ts
function petsScript() {
	return `
function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/** 原配置里的 physics 段，用来判断哪些可选键「本来就有」。 */
let physicsSource = null;

/** 动作频率权重：缺字段或非法项回落到内置默认，三项各自独立判定。 */
function pickWeights(raw) {
  const base = Object.assign({}, FALLBACK_WEIGHTS);
  if (!raw || typeof raw !== 'object') return base;
  for (const key of ['idle', 'turn', 'move']) {
    const value = Number(raw[key]);
    if (Number.isFinite(value) && value >= 0) base[key] = value;
  }
  return base;
}

/** 长期记忆段：provider 与 powercontext 都齐全才认，否则给空 provider（= 不提交，保留旧值）。 */
function pickMemory(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const conf = source.powercontext && typeof source.powercontext === 'object' ? source.powercontext : {};
  return {
    provider: typeof source.provider === 'string' ? source.provider : '',
    powercontext: {
      endpoint: typeof conf.endpoint === 'string' ? conf.endpoint : '',
      token: typeof conf.token === 'string' ? conf.token : '',
      optimizeQuery: conf.optimizeQuery === true,
    },
  };
}

function pickGlobals(main) {
  const source = main || {};
  const physics = source.physics && typeof source.physics === 'object' ? source.physics : null;
  physicsSource = physics;
  return {
    notificationsEnabled: source.notificationsEnabled !== false,
    // 与 voiceNotifyEnabled 同理：本项默认关，字段缺失时不能显示成已勾选，
    // 否则设置页显示「开」而消费端拿到 undefined 当成「关」，两边打架。
    notifyWhenFocused: source.notifyWhenFocused === true,
    clickSoundEnabled: source.clickSoundEnabled !== false,
    nameTooltipEnabled: source.nameTooltipEnabled !== false,
    automationSilent: source.automationSilent === true,
    whisperImageEnabled: source.whisperImageEnabled === true,
    chatImageEnabled: source.chatImageEnabled === true,
    chatAnimationEnabled: source.chatAnimationEnabled === true,
    confineToScreen: source.confineToScreen === true,
    trayEnabled: source.trayEnabled !== false,
    voiceEnabled: source.voiceEnabled === true,
    voiceName: typeof source.voiceName === 'string' && source.voiceName ? source.voiceName : DEFAULT_VOICE_ID,
    // 识别实现：独立模式只有内置几家，缺值时留空——空值不提交，服务端保留原值
    speechProvider: typeof source.speechProvider === 'string' ? source.speechProvider : '',
    // 余额服务商：空串是有效值（= 跟随当前对话服务商），与上面 speechProvider 的空值语义不同，照常提交
    balanceProvider: typeof source.balanceProvider === 'string' ? source.balanceProvider : '',
    // 长期记忆：整段读，缺段或空实现都表示「还没配」
    memory: pickMemory(source.memory),
    // 天气城市覆盖：空串是有效值（= 跟随 IP 自动定位），与上面 speechProvider 的空值语义不同，照常提交
    environmentCity: typeof source.environmentCity === 'string' ? source.environmentCity : '',
    voiceVolume: typeof source.voiceVolume === 'number' ? source.voiceVolume : 1,
    voiceWhisperEnabled: source.voiceWhisperEnabled !== false,
    voiceTodoEnabled: source.voiceTodoEnabled !== false,
    // 与 voiceTodo/voiceWhisper 的 !== false 写法不同：本项默认关，字段缺失时不能显示成已勾选，
    // 否则设置页显示「开」而播放端拿到 undefined 当成「关」，两边打架。
    voiceNotifyEnabled: source.voiceNotifyEnabled === true,
    physics: Object.assign({}, FALLBACK_PHYSICS, source.physics || {}),
    font: Object.assign({}, FALLBACK_FONT, source.font || {}),
    chatMemoryRounds: Number.isFinite(Number(source.chatMemoryRounds)) ? Number(source.chatMemoryRounds) : 0,
    chatImageLimit: Number.isFinite(Number(source.chatImageLimit)) ? Number(source.chatImageLimit) : 0,
    // 笔记面板缩放：0/缺失都不可用（会被夹到下限），所以只认正数，其余回落到 1。
    notePanelScale:
      Number.isFinite(Number(source.notePanelScale)) && Number(source.notePanelScale) > 0
        ? Number(source.notePanelScale)
        : 1,
    animationWeights: pickWeights(source.animationWeights),
  };
}

function initDrafts(config) {
  state.config = config;
  state.globals = pickGlobals(config.main);
  state.pets = {};
  state.prompts = {};
  for (const key of Object.keys(config)) {
    const conf = config[key];
    if (!conf || !Array.isArray(conf.pets)) continue;
    state.pets[key] = cloneJson(conf.pets);
    if (typeof conf.whisperPrompt === 'string') state.prompts[key] = conf.whisperPrompt;
  }
  if (!state.pets.main) state.pets.main = [];
  if (!state.pets[state.entry]) state.entry = 'main';
}

function currentPets() {
  return state.pets[state.entry] || [];
}

function currentPet() {
  return currentPets()[state.petIndex];
}

function entryTabs(keys) {
  const tabs = keys.map((key) => tabButton(key === 'main' ? '既定のエントリ' : key, key === state.entry, () => {
    state.entry = key;
    state.petIndex = 0;
    renderPetsPanel();
  }));
  return make('div', { class: 'tabs' }, tabs);
}

function packNote() {
  return card('エントリの説明', null, [
    make('p', { class: 'cardHint', text: 'このエントリはファイルペット由来のもので、このエントリ固有のインスタンスだけを保存します。グローバルスイッチと音声・外観の設定は「既定のエントリ」で変更してください。' }),
  ]);
}

function renderPetsPanel() {
  const host = byId('pet-cards');
  if (!host) return;
  host.textContent = '';
  const keys = Object.keys(state.pets);
  if (keys.length > 1) host.append(entryTabs(keys));
  host.append(petCard());
  if (state.entry === 'main') {
    for (const builder of globalCards()) host.append(builder());
  } else {
    host.append(packNote());
  }
}

/** 提交用的 physics 段：原配置没写过的可选键不带出去，避免保存时凭空补键。 */
function physicsBody() {
  const out = Object.assign({}, state.globals.physics);
  for (const key of ['tiltGravity', 'shakeThrow', 'hapticEnabled']) {
    if (!physicsSource || !(key in physicsSource)) delete out[key];
  }
  return out;
}

function petsBody() {
  return Object.assign({ pets: state.pets.main }, {
    notificationsEnabled: state.globals.notificationsEnabled,
    notifyWhenFocused: state.globals.notifyWhenFocused,
    clickSoundEnabled: state.globals.clickSoundEnabled,
    nameTooltipEnabled: state.globals.nameTooltipEnabled,
    automationSilent: state.globals.automationSilent,
    whisperImageEnabled: state.globals.whisperImageEnabled,
    chatImageEnabled: state.globals.chatImageEnabled,
    chatAnimationEnabled: state.globals.chatAnimationEnabled,
    confineToScreen: state.globals.confineToScreen,
    trayEnabled: state.globals.trayEnabled,
    voiceEnabled: state.globals.voiceEnabled,
    voiceName: state.globals.voiceName,
    voiceVolume: state.globals.voiceVolume,
    voiceWhisperEnabled: state.globals.voiceWhisperEnabled,
    voiceTodoEnabled: state.globals.voiceTodoEnabled,
    voiceNotifyEnabled: state.globals.voiceNotifyEnabled,
    // 空串 = 还没读到成品值：不提交，免得用一个本地猜的实现覆盖配置
    ...(state.globals.speechProvider ? { speechProvider: state.globals.speechProvider } : {}),
    // 余额服务商与语音识别不同：空串是有效值（= 跟随当前对话服务商），必须照常提交
    balanceProvider: state.globals.balanceProvider || '',
    // 记忆段整段提交；provider 或地址为空 = 还没读到成品值，不提交，免得覆盖配置
    ...(state.globals.memory.provider && state.globals.memory.powercontext.endpoint ? { memory: state.globals.memory } : {}),
    // 城市覆盖与上面不同：空串是有效值（= 恢复自动定位），必须照常提交
    environmentCity: state.globals.environmentCity || '',
    physics: physicsBody(),
    font: state.globals.font,
    chatMemoryRounds: state.globals.chatMemoryRounds,
    chatImageLimit: state.globals.chatImageLimit,
    notePanelScale: state.globals.notePanelScale,
    animationWeights: state.globals.animationWeights,
  });
}

async function savePets() {
  const status = byId('pet-status');
  const saveBtn = byId('pet-save');
  if (state.entry === 'main' && currentPets().length === 0) {
    setStatus(status, '既定のエントリにはペットを少なくとも 1 匹残してください。0 匹になるとホストが保存を拒否します。', 'error');
    return;
  }
  saveBtn.disabled = true;
  setStatus(status, '保存しています…');
  try {
    let merged;
    if (state.entry === 'main') {
      merged = await callApi('PUT', '/config', petsBody());
      if (merged && merged.ok === false && merged.reason === 'user-config-unparsable') {
        const file = merged.userFile ? String(merged.userFile) : 'ユーザー設定';
        const confirmed = await confirmDialog({
          title: '設定ファイルを解析できません',
          text: file + '\\n保存を続けると、このファイルをホワイトリストに従って再構築します。ほかの内容はすべて失われます。',
          confirmLabel: '上書きして保存',
          danger: true,
        });
        if (!confirmed) {
          setStatus(status, '保存をキャンセルしました。', 'error');
          return;
        }
        merged = await callApi('PUT', '/config?force=1', petsBody());
      }
    } else {
      merged = await callApi('POST', '/pet-config', { entry: state.entry, pets: currentPets() });
    }
    if (!merged || merged.ok === false) {
      setStatus(status, (merged && (merged.message || merged.reason)) || 'ホストが保存を拒否しました。', 'error');
      return;
    }
    initDrafts(merged);
    markDirty(false);
    renderPetsPanel();
    setStatus(status, 'このマシンに保存しました。', 'ok');
  } catch (error) {
    setStatus(status, error && error.message ? error.message : String(error), 'error');
  } finally {
    saveBtn.disabled = false;
  }
}
`;
}

//#endregion
//#region src/standalone/settings-page/script/widgets.ts
function widgetsScript() {
	return `
function fieldRow(id, label, control, hint) {
  return make('div', { class: 'field' }, [
    make('label', { for: id, text: label }),
    control,
    hint ? make('p', { class: 'fieldHint', text: hint }) : null,
  ]);
}

function textField(id, label, value, onChange, opts) {
  const input = make('input', { type: 'text', id: id, value: value });
  if (opts && opts.maxLength) input.maxLength = opts.maxLength;
  if (opts && opts.disabled) input.disabled = true;
  if (opts && opts.placeholder) input.placeholder = opts.placeholder;
  if (opts && opts.secret) {
    input.type = 'password';
    input.autocomplete = 'new-password';
  }
  input.addEventListener('input', () => {
    onChange(input.value);
    markDirty(true);
  });
  return fieldRow(id, label, input, opts && opts.hint);
}

function numberField(id, label, value, onChange, opts) {
  const input = make('input', { type: 'number', id: id, value: String(value) });
  if (opts) {
    if (opts.min !== undefined) input.min = String(opts.min);
    if (opts.max !== undefined) input.max = String(opts.max);
    if (opts.step !== undefined) input.step = String(opts.step);
    if (opts.disabled) input.disabled = true;
    if (opts.readOnly) {
      input.readOnly = true;
      input.tabIndex = -1;
    }
  }
  input.addEventListener('input', () => {
    const parsed = Number(input.value);
    if (input.value === '' || !Number.isFinite(parsed)) return;
    onChange(parsed);
    markDirty(true);
  });
  return fieldRow(id, label, input, opts && opts.hint);
}

function selectField(id, label, value, options, onChange, hint) {
  const select = createSelect(options, value, (picked) => {
    onChange(picked);
    markDirty(true);
  });
  select.root.id = id;
  const labelId = id + '-label';
  select.root.firstElementChild.setAttribute('aria-labelledby', labelId);
  return make('div', { class: 'field' }, [
    make('span', { class: 'fieldLabel', id: labelId, text: label }),
    select.root,
    hint ? make('p', { class: 'fieldHint', text: hint }) : null,
  ]);
}

function toggleRow(id, title, hint, checked, onChange) {
  const box = make('input', { type: 'checkbox', id: id, checked: checked });
  box.addEventListener('change', () => {
    onChange(box.checked);
    markDirty(true);
  });
  return make('label', { class: 'rowCheck' }, [
    box,
    make('span', { class: 'rowCheckText' }, [
      make('span', { class: 'rowCheckTitle', text: title }),
      hint ? make('span', { class: 'rowCheckHint', text: hint }) : null,
    ]),
  ]);
}

function card(title, hint, kids) {
  return make('div', { class: 'card' }, [
    make('div', { class: 'cardHead' }, [make('h2', { class: 'cardTitle', text: title })]),
    hint ? make('p', { class: 'cardHint', text: hint }) : null,
  ].concat(kids || []));
}

function button(text, onClick, opts) {
  const node = make('button', { type: 'button', class: opts && opts.danger ? 'btn ghost' : 'btn', text: text });
  node.addEventListener('click', onClick);
  return node;
}

function tabButton(text, selected, onClick) {
  const node = make('button', { type: 'button', class: 'tab', text: text });
  node.setAttribute('role', 'tab');
  node.setAttribute('aria-selected', selected ? 'true' : 'false');
  node.addEventListener('click', onClick);
  return node;
}

function cornerLabel(corner) {
  if (corner === 'top-left') return '左上';
  if (corner === 'top-right') return '右上';
  if (corner === 'bottom-left') return '左下';
  return '右下';
}

function displayLabel(display) {
  if (display === 'web') return 'ブラウザのみ';
  if (display === 'desktop') return 'デスクトップのみ';
  if (display === 'both') return '両方に表示';
  return 'どちらも非表示';
}

function clampNumber(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}
`;
}

//#endregion
//#region src/standalone/settings-page/chrome.ts
const settingsPage = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><base href="/"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>デスクトップペット設定</title><link rel="icon" type="image/png" href="/standalone-ai/icon.png"><link rel="stylesheet" href="/standalone-ai/settings.css">
<script src="/standalone-ai/settings.js" defer></script><script src="/standalone-ai/chat-panel.js" defer></script></head><body>
<main class="shell">
<aside class="side">
<div class="brand"><img class="brandLogo" src="/standalone-ai/icon.png" alt=""><span>デスクトップペット</span></div>
<nav class="nav" aria-label="設定セクション"><div class="navList" role="tablist">
<button type="button" class="navCell" role="tab" id="tab-chat" data-tab="chat" data-title="チャット" aria-controls="panel-chat" aria-selected="true"><svg class="navGlyph" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.4h10a1.1 1.1 0 0 1 1.1 1.1v5.6A1.1 1.1 0 0 1 13 11.2H8.2L5 13.6v-2.4H3a1.1 1.1 0 0 1-1.1-1.1V4.5A1.1 1.1 0 0 1 3 3.4Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg><span class="navLabel">チャット</span></button>
<button type="button" class="navCell" role="tab" id="tab-config" data-tab="config" data-title="設定" aria-controls="panel-config" aria-selected="false"><svg class="navGlyph" viewBox="0 0 16 16" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><path d="M2.6 4.6h10.8M2.6 11.4h10.8"/><circle cx="6.2" cy="4.6" r="1.6" fill="currentColor" stroke="none"/><circle cx="9.8" cy="11.4" r="1.6" fill="currentColor" stroke="none"/></g></svg><span class="navLabel">設定</span></button>
</div></nav>
<div class="sideFoot">スタンドアロンモード</div>
</aside>
<div class="main">
<div class="topbar"><h1 class="pageTitle" id="page-title">チャット</h1><span class="dirty" id="dirty" hidden>未保存の変更があります</span></div>
<div class="options">
<section class="panel" id="panel-config" role="tabpanel" aria-labelledby="tab-config" hidden>
<div class="scroll">
<div id="pet-cards"><p class="empty">ローカル設定を読み込んでいます…</p></div>
<div class="footer"><p class="status" id="pet-status" role="status" aria-live="polite"></p><button class="btn primary" id="pet-save" type="button" disabled>保存</button></div>
<form id="settings" aria-describedby="privacy">
<div class="card"><div class="cardHead"><h2 class="cardTitle">モデル接続</h2></div>
<p class="cardHint">スタンドアロンモードでは DSH を介さず、プロバイダーへ直接接続します。設定はすべてこのマシン内にのみ保存されます。</p>
<div class="field"><span class="fieldLabel" id="service-label">プロバイダー</span><div id="service-host"></div><p class="fieldHint" id="service-note">選択すると、プロトコルとエンドポイントが自動で入力されます。API キーとモデルはプロバイダーごとに保存されるため、切り替えても上書きされません。カスタムプロバイダーには残高照会 API がありません。</p></div>
<div class="field"><span class="fieldLabel" id="protocol-label">プロトコル</span><div id="protocol-host"></div></div>
<div class="field"><label for="baseUrl">エンドポイント（Base URL）</label><input id="baseUrl" name="baseUrl" type="url" placeholder="https://example.com/v1" maxlength="2048" spellcheck="false" aria-describedby="endpoint-note"><p class="fieldHint" id="endpoint-note">プロバイダーが提供するベース URL です。HTTP と HTTPS に対応し、通常は /v1 で終わります。URL に API キーを含めないでください。</p></div>
<div class="field"><label for="model">モデル名</label><div class="combo" id="model-combo"><input id="model" name="model" type="text" maxlength="200" placeholder="プロバイダーのモデル ID を入力するか取得してください（例：deepseek-chat）" spellcheck="false" aria-describedby="model-note"><button id="model-toggle" class="comboToggle" type="button" aria-label="モデル一覧を取得して選択" aria-haspopup="listbox" aria-expanded="false"></button></div><p class="fieldHint" id="model-note">直接入力するか、右端の矢印からエンドポイントの利用可能なモデル一覧を取得して選べます。取得には現在入力中の URL と API キーだけを使い、保存はしません。</p><p class="status" id="model-result" role="status" aria-live="polite"></p></div>
<div class="field"><label for="apiKey"><span id="key-label">API キー</span> <span class="hintInline" id="key-state">未読み込み</span></label><input id="apiKey" name="apiKey" type="password" autocomplete="new-password" maxlength="8192" placeholder="空欄のままにすると保存済みのキーを保持" aria-describedby="key-note"><div class="keyActions" id="key-actions" hidden><button id="key-delete" class="btn ghost" type="button">保存済みのキーを削除</button></div><p id="key-note" class="fieldHint">API キーはこのマシンの設定にのみ書き込まれ、画面には表示されません。空欄のままにすると、このプロバイダーに保存済みのキーが保持されます。完全に削除するには、上のボタンを押してください。</p></div>
<div class="field"><label for="deepseekApiKey">DeepSeek 音声 API キー <span class="hintInline" id="deepseek-key-state">未読み込み</span></label><input id="deepseekApiKey" name="deepseekApiKey" type="password" autocomplete="new-password" maxlength="4096" placeholder="空欄のままにすると保存済みのキーを保持" aria-describedby="deepseek-key-note"><div class="keyActions" id="deepseek-key-actions" hidden><button id="deepseek-key-delete" class="btn ghost" type="button">保存済みの音声用キーを削除</button></div><p id="deepseek-key-note" class="fieldHint">DeepSeek の音声合成・音声認識専用です。上のチャット用キーとは別に保存されるため、チャットで別のプロバイダーを使いながら DeepSeek の音声機能だけを利用できます。空欄の場合は、まず「プロバイダーで DeepSeek 公式を選んでいるときのキー」を使い、それもなければ DSH の認証情報を使用します。</p></div>
<div class="field"><p class="fieldHint" id="balance-note">残高照会は既定で上のプロバイダーに従い、そのプロバイダーに保存済みの API キーを使用します。別のプロバイダーを指定したい場合は「残高」カードで選択してください（設定項目 <code>main.balanceProvider</code>）。カスタムプロバイダーには残高照会 API がありません。</p><div class="testRow"><button id="balance-btn" class="btn ghost" type="button" disabled>残高を照会</button><span id="balance-result" class="status" role="status" aria-live="polite"></span></div></div>
<div class="testRow"><button id="test-btn" class="btn" type="button">接続テスト</button><span id="test-result" class="status" role="status" aria-live="polite"></span></div>
</div>
<p id="privacy" class="fineprint">設定と API キーは、このマシン内にのみ保存されます。</p>
<div class="footer"><p class="status" id="status" role="status" aria-live="polite">ローカル設定を読み込んでいます…</p><button id="save" class="btn primary" type="submit" disabled>保存</button></div>
</form>
</div>
</section>
<section class="panel" id="panel-chat" role="tabpanel" aria-labelledby="tab-chat">
<div class="pet-chat-host" id="pet-chat-root"></div>
</section>
</div>
</div>
</main>
<noscript>設定を保存するには JavaScript を有効にしてください。このページはデスクトップペットの右クリックメニューから開いてください。</noscript>
</body></html>`;

//#endregion
//#region src/client/chat/metrics.ts
const SIZE = {
	pad: 12,
	padBottom: 10,
	gap: 8,
	gapTight: 6,
	gapWide: 10,
	listGap: 20,
	avatar: 28,
	imgMaxW: 220,
	imgMaxH: 180,
	preview: 48,
	hairline: 2,
	spinner: 12,
	tabPadY: 3,
	tabPadX: 12,
	toolPadY: 2,
	toolPadX: 10,
	bubblePadY: 8,
	bubblePadX: 12,
	composerPad: 10,
	composerPadBottom: 6,
	inputMinH: 44,
	inputMaxH: 140,
	send: 34,
	pillPadY: 4,
	pill: 999,
	tipPadY: 6,
	tipPadX: 10,
	tipMaxW: 260,
	personaMaxH: 200
};
const INPUT_MAX_HEIGHT = SIZE.inputMaxH;
const px = (value) => value + "px";

//#endregion
//#region src/client/chat/panel-css.ts
const PANEL_CSS = `
.pet-chat {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  gap: ${px(SIZE.gapWide)};
  padding: ${px(SIZE.pad)} ${px(SIZE.pad)} ${px(SIZE.padBottom)};
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-s-14);
}

.pet-chat-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: ${px(SIZE.gapTight)};
  flex: 0 0 auto;
}

.pet-chat-tab {
  border: 1px solid var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  border-radius: var(--dsw-radius-md);
  padding: ${px(SIZE.tabPadY)} ${px(SIZE.tabPadX)};
  font: var(--dsw-font-xxs-12);
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.pet-chat-tab:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}

.pet-chat-tab[aria-pressed="true"] {
  background: var(--dsw-alias-bg-multi-select);
  border-color: var(--dsw-alias-border-l3);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}

.pet-chat-tools {
  display: flex;
  justify-content: flex-end;
  gap: ${px(SIZE.gapTight)};
  flex: 0 0 auto;
}

/* 人设卷帘：展开时把消息列表顶下去，而不是浮在对话上——人设可以很长，浮层会挡住内容。
   0fr → 1fr 是唯一不用量高度的展开过渡；夹层负责裁剪，正文层才放内边距与边框，
   否则收起时 padding 与 border 仍在，留下一道缝。 */
.pet-chat-persona {
  display: grid;
  grid-template-rows: 0fr;
  flex: 0 0 auto;
  transition: grid-template-rows var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.pet-chat-persona.is-open {
  grid-template-rows: 1fr;
}

.pet-chat-persona-clip {
  min-height: 0;
  overflow: hidden;
}

.pet-chat-persona-body {
  max-height: ${px(SIZE.personaMaxH)};
  overflow-y: auto;
  padding: ${px(SIZE.bubblePadY)} ${px(SIZE.bubblePadX)};
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-s-14);
  line-height: 1.6;
  /* 人设正文自己带换行与缩进：保留排版，长单词与 URL 也要能断开 */
  white-space: pre-wrap;
  word-break: break-word;
}

.pet-chat-orphans {
  display: flex;
  align-items: center;
  gap: ${px(SIZE.gap)};
  flex: 0 0 auto;
  padding: ${px(SIZE.gapTight)} ${px(SIZE.tabPadX)};
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-multi-select);
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-xxs-12);
}

.pet-chat-confirm {
  display: flex;
  align-items: center;
  gap: ${px(SIZE.gap)};
  flex: 0 0 auto;
  padding: ${px(SIZE.gapTight)} ${px(SIZE.tabPadX)};
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-xxs-12);
}

.pet-chat-danger {
  flex: 0 0 auto;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-primary-foreground);
  padding: ${px(SIZE.toolPadY)} ${px(SIZE.tabPadX)};
  font: var(--dsw-font-xxs-12);
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.pet-chat-danger:hover {
  background: var(--dsw-alias-state-error-secondary);
}

.pet-chat-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: ${px(SIZE.gap)};
}

/* 指南页卡片图标：框架给的槽位只按图标尺寸排版，所以让 logo 铺满它 */
.pet-chat-guide-icon {
  width: 100%;
  height: 100%;
  object-fit: contain;
  border-radius: var(--dsw-radius-xs);
  display: block;
}

.pet-chat-tool {
  border: 1px solid var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  border-radius: var(--dsw-radius-sm);
  padding: ${px(SIZE.toolPadY)} ${px(SIZE.toolPadX)};
  font: var(--dsw-font-xxs-12);
  cursor: pointer;
}

.pet-chat-tool:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}

.pet-chat-tool[aria-pressed="true"] {
  background: var(--dsw-alias-bg-multi-select);
  border-color: var(--dsw-alias-border-l3);
  color: var(--dsw-alias-label-primary);
}

.pet-chat-tool:disabled {
  opacity: 0.5;
  cursor: default;
}

.pet-chat-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: ${px(SIZE.listGap)};
  padding-right: ${px(SIZE.hairline)};
}

.pet-chat-older {
  display: flex;
  justify-content: center;
  flex: 0 0 auto;
}

.pet-chat-older-btn {
  border: none;
  border-radius: ${px(SIZE.pill)};
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
  padding: ${px(SIZE.pillPadY)} ${px(SIZE.tabPadX)};
  font: var(--dsw-font-xxs-12);
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.pet-chat-older-btn:hover {
  background: var(--dsw-alias-interactive-bg-active);
}

.pet-chat-older-note {
  color: var(--dsw-alias-label-tertiary);
  font: var(--dsw-font-xxs-12);
  padding: ${px(SIZE.pillPadY)} 0;
}

.pet-chat-memory {
  display: flex;
  align-items: center;
  gap: ${px(SIZE.gap)};
  flex: 0 0 auto;
  color: var(--dsw-alias-label-caption);
  font: var(--dsw-font-xxxs-11);
}

/* 线本身用伪元素画，文字居中：视觉上是「一条带说明的分隔线」 */
.pet-chat-memory::before,
.pet-chat-memory::after {
  content: '';
  flex: 1 1 auto;
  border-top: 1px dashed var(--dsw-alias-border-l3);
}

.pet-chat-memory-note {
  flex: 0 0 auto;
}

.pet-chat-round {
  display: flex;
  align-items: flex-start;
  gap: ${px(SIZE.gap)};
}

/* 多选模式：整轮是一张可点卡片；选中给浅底，未选中透明（与豆包的选中样式一致） */
.pet-chat-round.is-selecting {
  padding: ${px(SIZE.gapTight)} ${px(SIZE.gapWide)};
  border-radius: var(--dsw-radius-md);
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.pet-chat-round.is-selecting:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}

.pet-chat-round.is-selected {
  background: var(--dsw-alias-bg-multi-select);
}

.pet-chat-pick {
  flex: 0 0 auto;
  padding-top: ${px(SIZE.gapTight)};
  opacity: 0.55;
  cursor: pointer;
}

.pet-chat-pick:hover {
  opacity: 1;
}

.pet-chat-round-body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: ${px(SIZE.gap)};
}

.pet-chat-msg {
  display: flex;
  flex-direction: row;
  align-items: flex-start;
  gap: ${px(SIZE.gap)};
  max-width: 92%;
}

.pet-chat-msg.is-me {
  align-self: flex-end;
  flex-direction: row-reverse;
}

.pet-chat-msg.is-pet {
  align-self: flex-start;
}

.pet-chat-avatar {
  flex: 0 0 auto;
  width: ${px(SIZE.avatar)};
  height: ${px(SIZE.avatar)};
  border-radius: 50%;
  object-fit: cover;
}

.pet-chat-msg.is-pet .pet-chat-avatar {
  border: 1px solid var(--dsw-alias-border-l2);
}

.pet-chat-bubble {
  padding: ${px(SIZE.bubblePadY)} ${px(SIZE.bubblePadX)};
  border-radius: var(--dsw-radius-md);
  word-break: break-word;
  line-height: 1.6;
}

.pet-chat-text {
  white-space: pre-wrap;
}

.pet-chat-msg.is-me .pet-chat-bubble {
  background: var(--dsw-specific-bubble);
  color: var(--dsw-alias-label-primary);
}

.pet-chat-msg.is-pet .pet-chat-bubble {
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
}

.pet-chat-img-btn {
  display: block;
  margin-top: ${px(SIZE.gapTight)};
  padding: 0;
  border: none;
  background: none;
  cursor: zoom-in;
}

.pet-chat-img {
  display: block;
  max-width: ${px(SIZE.imgMaxW)};
  max-height: ${px(SIZE.imgMaxH)};
  border-radius: var(--dsw-radius-sm);
  object-fit: contain;
}

.pet-chat-time {
  display: inline-flex;
  align-items: center;
  gap: ${px(SIZE.gap)};
  margin-top: ${px(SIZE.hairline)};
  font: var(--dsw-font-xxxs-11);
  color: var(--dsw-alias-label-caption);
}

/* 时间右边的播报 / 动作按钮：与时间同字号，靠透明度与颜色表意，不占额外行高 */
.pet-chat-speak,
.pet-chat-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: ${px(SIZE.hairline * 12)};
  height: ${px(SIZE.hairline * 12)};
  border: 0;
  padding: 0;
  background: transparent;
  font: inherit;
  line-height: 1;
  color: inherit;
  cursor: pointer;
  opacity: 0.55;
  transition:
    opacity 0.15s,
    color 0.15s;
}

.pet-chat-speak:hover,
.pet-chat-action:hover {
  opacity: 1;
}

/* 动作键图标：内联 SVG 单色三角，颜色跟行内文字走。
   换成 emoji（▶️）会渲染成一块彩色方块，和喇叭放在一起就是两种风格。 */
.pet-chat-action-icon {
  display: block;
  width: ${px(SIZE.hairline * 5)};
  height: ${px(SIZE.hairline * 5)};
}

/* 生成中：只有上半圈带色的细环，靠旋转表达「在生成」。
   尺寸与时间文字同高；border-box + flex:none 是必须的：默认 content-box 会把描边算在尺寸外，
   而在 flex 行里被压缩时环会变成椭圆，看着就是个「奇怪的圆角方块」。 */
.pet-chat-speak.is-loading {
  opacity: 0.9;
  cursor: default;
}

.pet-chat-speak.is-loading::before {
  content: '';
  box-sizing: border-box;
  flex: none;
  width: ${px(SIZE.spinner)};
  height: ${px(SIZE.spinner)};
  border: 1.5px solid var(--dsw-alias-border-l2);
  border-top-color: var(--dsw-alias-label-secondary);
  border-radius: 50%;
  animation: pet-chat-spin 0.8s linear infinite;
}

/* 播放中：主色 + 满不透明，和「可播放」明显区分 */
.pet-chat-speak.is-playing {
  opacity: 1;
  color: var(--dsw-alias-state-business-primary);
  cursor: default;
}

/* 失败：压暗表示没成，但仍可点（重试），所以指针保持手型 */
.pet-chat-speak.is-failed {
  opacity: 0.5;
}

@keyframes pet-chat-spin {
  to {
    transform: rotate(360deg);
  }
}

.pet-chat-time.is-pet {
  align-self: flex-start;
  /* 与宠物气泡左沿对齐：让时间明显属于这一轮的回答，而不是下一轮提问的开头 */
  margin-left: ${px(SIZE.avatar + SIZE.gap)};
}

.pet-chat-time.is-me {
  align-self: flex-end;
}

.pet-chat-hint {
  color: var(--dsw-alias-label-tertiary);
  font: var(--dsw-font-xxs-12);
}

.pet-chat-error {
  color: var(--dsw-alias-state-error-primary);
  font: var(--dsw-font-xxs-12);
}

.pet-chat-composer {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: ${px(SIZE.gapTight)};
  padding: ${px(SIZE.composerPad)} ${px(SIZE.pad)} ${px(SIZE.composerPadBottom)};
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-specific-input-major);
  transition: border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.pet-chat-composer:focus-within {
  border-color: var(--dsw-alias-state-business-primary);
}

.pet-chat-composer.is-drop-target {
  border-color: var(--dsw-alias-state-business-primary);
}

.pet-chat-preview {
  display: flex;
  align-items: center;
  gap: ${px(SIZE.gap)};
}

.pet-chat-preview-img {
  width: ${px(SIZE.preview)};
  height: ${px(SIZE.preview)};
  object-fit: cover;
  border-radius: var(--dsw-radius-sm);
  border: 1px solid var(--dsw-alias-border-l2);
}

.pet-chat-preview-meta {
  font: var(--dsw-font-xxxs-11);
  color: var(--dsw-alias-label-tertiary);
}

.pet-chat-input {
  width: 100%;
  resize: none;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  padding: 0;
  min-height: ${px(SIZE.inputMinH)};
  max-height: ${px(SIZE.inputMaxH)};
  overflow-y: auto;
  font: var(--dsw-font-s-14);
  outline: none;
}

.pet-chat-input::placeholder {
  color: var(--dsw-alias-label-tertiary);
}

.pet-chat-composer-bar {
  display: flex;
  align-items: center;
  gap: ${px(SIZE.gap)};
}

.pet-chat-attach {
  display: inline-flex;
  align-items: center;
  gap: ${px(SIZE.hairline)};
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: ${px(SIZE.pill)};
  padding: ${px(SIZE.pillPadY)} ${px(SIZE.tabPadX)};
  font: var(--dsw-font-xxs-12);
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  user-select: none;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.pet-chat-attach:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}

.pet-chat-file {
  display: none;
}

.pet-chat-composer-spacer {
  flex: 1 1 auto;
}

.pet-chat-send {
  flex: 0 0 auto;
  width: ${px(SIZE.send)};
  height: ${px(SIZE.send)};
  display: grid;
  place-items: center;
  border: none;
  border-radius: 50%;
  background: var(--dsw-alias-button-info-fill);
  color: var(--dsw-alias-label-primary-foreground);
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    opacity var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.pet-chat-send:hover:not(:disabled) {
  background: var(--dsw-alias-button-info-hover);
}

.pet-chat-send:disabled {
  opacity: 0.45;
  cursor: default;
}

/* 生成中：输入的文字压成三级色，与转圈一起说明「这句已经发出去了，在等回复」。
   输入框本身仍可编辑（可以先把下一句打好），所以只改颜色、不 pointer-events: none。 */
.pet-chat-composer.is-busy .pet-chat-input {
  color: var(--dsw-alias-label-tertiary);
}

/* 发送键里的转圈：与播报按钮共用 pet-chat-spin，只画半圈弧。
   box-sizing 必须 border-box，否则 1.5px 描边会把 12px 撑大，在 34px 的圆钮里显得偏大。 */
.pet-chat-send-spinner {
  box-sizing: border-box;
  width: ${px(SIZE.spinner)};
  height: ${px(SIZE.spinner)};
  border: 1.5px solid transparent;
  border-top-color: currentColor;
  border-right-color: currentColor;
  border-radius: 50%;
  animation: pet-chat-spin 0.8s linear infinite;
}

/* 悬浮提示气泡：挂在 body 上按光标定位（见 ./tooltip），不在 .pet-chat 里，
   所以字体与颜色全部自带——气泡是深色底，两种主题下都靠白字与背景的对比度读。 */
.pet-chat-tip {
  position: fixed;
  z-index: 2147483000;
  max-width: ${px(SIZE.tipMaxW)};
  padding: ${px(SIZE.tipPadY)} ${px(SIZE.tipPadX)};
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-tooltip-bg);
  color: var(--dsw-static-neutral-00);
  font: var(--dsw-font-xxs-12);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
  opacity: 0;
  transition: opacity var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.pet-chat-tip.is-on {
  opacity: 1;
}
`;

//#endregion
//#region src/standalone/settings-page/style.ts
const settingsStyle = `@font-face{font-family:"DshPetGothic";src:url("${ROUTE_SEGMENT}/font/NotoSansJP-VF.woff2") format("woff2");font-display:swap;font-weight:100 900}
:root{
  color-scheme:light;
  --dsw-static-neutral-bluish-00:#fff;--dsw-static-neutral-bluish-50:#f9fafb;--dsw-static-neutral-bluish-75:#f1f3f5;
  --dsw-static-neutral-bluish-100:#ebeef2;--dsw-static-neutral-bluish-200:#e1e5ee;--dsw-static-neutral-bluish-300:#cfd3d6;
  --dsw-static-neutral-bluish-600:#81858c;--dsw-static-neutral-bluish-700:#61666b;--dsw-static-neutral-bluish-1000:#0f1115;
  --dsw-static-blue-500:#3b82f6;--dsw-static-red-500:#ef4444;--dsw-static-green-600:#15803d;
  --dsw-alias-bg-base:var(--dsw-static-neutral-bluish-50);--dsw-alias-bg-layer-2:var(--dsw-static-neutral-bluish-00);
  --dsw-alias-label-primary:var(--dsw-static-neutral-bluish-1000);--dsw-alias-label-secondary:var(--dsw-static-neutral-bluish-700);
  --dsw-alias-label-tertiary:var(--dsw-static-neutral-bluish-600);
  --dsw-alias-border-l1:#0000000a;--dsw-alias-border-l2:#0000001a;--dsw-alias-border-l3:#0000001f;--dsw-alias-border-l4:#00000029;
  --dsw-alias-interactive-bg-hover:#2631480f;--dsw-alias-interactive-bg-active:#2631481a;
  --dsw-alias-settings-card-fill:var(--dsw-alias-bg-layer-2);--dsw-alias-settings-card-stroke:var(--dsw-alias-border-l4);
  --dsw-specific-sidebar-nav-item-active:var(--dsw-static-neutral-bluish-100);
  --dsw-elevation-prominent:0 0 0 .5px var(--dsw-alias-border-l4),0 3px 8px 0 #0000000a,0 0 20px 0 #0000000d;
  --dsw-alias-bg-mask-1:#0000003d;
  --dsw-radius-xs:4px;--dsw-radius-sm:8px;--dsw-radius-md:12px;--dsw-radius-lg:16px;--dsw-radius-panel:28px;
  --dsw-font-family:"DshPetGothic","Noto Sans JP",-apple-system,BlinkMacSystemFont,"Segoe UI","Hiragino Sans","Yu Gothic UI","Meiryo","PingFang SC","Microsoft YaHei UI",sans-serif;
  --dsh-scrollbar-thumb:var(--dsw-alias-border-l4);--dsh-scrollbar-thumb-hover:var(--dsw-alias-border-l3);
  --dsh-sidebar-width:208px;--dsh-content-width:880px;
  --dsw-static-neutral-00:#fff;--dsw-alias-bg-layer-1:var(--dsw-static-neutral-bluish-00);
  --dsw-font-s-14:14px/1.55 var(--dsw-font-family);--dsw-font-xxs-12:12px/1.55 var(--dsw-font-family);
  --dsw-font-xxxs-11:11px/1.45 var(--dsw-font-family);
  --dsw-radius-xl:20px;
  --dsw-specific-bubble:#e8f0fe;--dsw-specific-input-major:var(--dsw-alias-bg-layer-2);
  --dsw-alias-bg-module-platform:var(--dsw-static-neutral-bluish-75);--dsw-alias-bg-multi-select:#3b82f61a;
  --dsw-alias-button-info-fill:var(--dsw-static-blue-500);--dsw-alias-button-info-hover:#2f6fe0;
  --dsw-alias-interactive-bg-hover-danger:#ef44441a;
  --dsw-alias-label-caption:var(--dsw-static-neutral-bluish-600);
  --dsw-alias-label-primary-foreground:var(--dsw-static-neutral-bluish-00);
  --dsw-alias-state-business-primary:var(--dsw-static-blue-500);
  --dsw-alias-state-error-primary:var(--dsw-static-red-500);--dsw-alias-state-error-secondary:var(--dsw-static-red-500);
  --dsw-alias-tooltip-bg:#1f2329;
  --ds-ease-in-out:cubic-bezier(.4,0,.2,1);--ds-transition-duration-fast:.12s;
}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{height:100%}
body{margin:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:600 14px/1.55 var(--dsw-font-family);-webkit-font-smoothing:antialiased}
a{color:var(--dsw-static-blue-500)}
::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-thumb{background:var(--dsh-scrollbar-thumb);border-radius:99px;border:3px solid transparent;background-clip:content-box}::-webkit-scrollbar-thumb:hover{background:var(--dsh-scrollbar-thumb-hover);background-clip:content-box}
.shell{display:grid;grid-template-columns:var(--dsh-sidebar-width) minmax(0,1fr);width:100vw;height:100vh;overflow:hidden;background:var(--dsw-alias-bg-base)}
.side{display:flex;flex-direction:column;min-width:0;min-height:0;padding:14px 10px 10px;background:var(--dsw-alias-bg-layer-2);border-right:1px solid var(--dsw-alias-border-l2)}
.brand{display:flex;align-items:center;gap:9px;padding:2px 8px 14px;font-size:14px;font-weight:600;line-height:22px;color:var(--dsw-alias-label-primary)}
.brandLogo{flex:none;width:24px;height:24px;border-radius:var(--dsw-radius-sm);object-fit:cover;background:var(--dsw-alias-bg-layer-1)}
.nav{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0}
.navList{display:flex;flex-direction:column;gap:2px;min-height:0;overflow-y:auto}
.navCell{display:flex;align-items:center;gap:9px;height:36px;padding:0 10px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer}
.navCell:hover{background:var(--dsw-alias-interactive-bg-hover)}
.navCell[aria-selected=true]{background:var(--dsw-specific-sidebar-nav-item-active);color:var(--dsw-alias-label-primary);font-weight:500}
.navGlyph{flex:none;width:16px;height:16px;display:block}
.navLabel{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sideFoot{flex:none;margin-top:10px;padding:9px 10px 2px;border-top:1px solid var(--dsw-alias-border-l1);font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.main{display:flex;flex-direction:column;min-width:0;min-height:0}
.topbar{flex:none;display:flex;align-items:center;justify-content:space-between;gap:16px;height:56px;padding:0 30px;background:var(--dsw-alias-bg-layer-2);border-bottom:1px solid var(--dsw-alias-border-l1)}
.pageTitle{margin:0;font-size:15px;font-weight:600;line-height:24px;color:var(--dsw-alias-label-primary)}
.dirty{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.options{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0}
.panel{display:flex;flex:1;flex-direction:column;min-height:0;overflow:hidden}
.scroll{flex:1;min-height:0;overflow-y:auto;padding:22px 30px 4px}
.scroll>*{width:100%;max-width:var(--dsh-content-width);margin-left:auto;margin-right:auto}
/* 对话面板自己管内边距与滚动，这里只负责给它一个确定高度的容器；宽度与配置页对齐。 */
.pet-chat-host{display:flex;flex:1;flex-direction:column;min-height:0;overflow:hidden;width:100%;max-width:var(--dsh-content-width);margin-left:auto;margin-right:auto}
.card{background:var(--dsw-alias-settings-card-fill);border:1px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-lg);padding:18px 20px;margin-bottom:14px}
.card:first-child{margin-top:2px}
.cardHead{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin:0 0 4px}
.cardTitle{margin:0;font-size:15px;font-weight:600;line-height:22px}
.cardHint{margin:0 0 12px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
.field{margin:12px 0 0}
.field>label,.fieldLabel{display:block;margin:0 0 6px;font-size:13px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.fieldHint{margin:6px 0 0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
.row{display:flex;gap:8px;align-items:center}
.row>input{flex:1;min-width:0}
input[type=text],input[type=url],input[type=password],input[type=number],select,textarea{display:block;width:100%;min-height:36px;padding:7px 10px;border:1px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px}
textarea{min-height:72px;resize:vertical;line-height:1.6}
input:hover,select:hover,textarea:hover{border-color:var(--dsw-static-neutral-bluish-300)}
/* :where() 把元素选择器权重降到 0：对话面板用「外层容器 focus-within 变色」代替逐控件焦点环，
   保持 input:focus-visible 的 (0,1,1) 会压过面板里的 .pet-chat-input{outline:none}，把焦点环画进输入框。 */
:where(input,select,textarea,button):focus-visible,.navCell:focus-visible{outline:2px solid var(--dsw-static-blue-500);outline-offset:1px}
input:disabled,select:disabled,textarea:disabled{background:var(--dsw-static-neutral-bluish-50);color:var(--dsw-alias-label-tertiary);cursor:not-allowed}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
.rowCheck{display:flex;align-items:flex-start;gap:10px;padding:9px 0;border-top:1px solid var(--dsw-alias-border-l1);cursor:pointer}
.rowCheck:first-of-type{border-top:0}
.rowCheck input{width:16px;height:16px;margin:3px 0 0;accent-color:var(--dsw-static-blue-500);flex:none}
.rowCheckText{min-width:0}
.rowCheckTitle{display:block;font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary);line-height:1.5}
.rowCheckHint{display:block;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-tertiary)}
.btn{height:32px;padding:0 14px;border:1px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:500 13px/1 var(--dsw-font-family);cursor:pointer;white-space:nowrap}
.btn:hover{background:var(--dsw-alias-interactive-bg-hover)}
.btn:active{background:var(--dsw-alias-interactive-bg-active)}
.btn.primary{background:var(--dsw-alias-label-primary);border-color:transparent;color:#fff}
.btn.primary:hover{opacity:.88}
.btn.ghost{border-color:transparent;color:var(--dsw-alias-label-secondary)}
.btn:disabled{opacity:.5;cursor:not-allowed}
.tabs{display:flex;gap:4px;flex-wrap:wrap;margin:0 0 12px}
.tab{height:30px;padding:0 12px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:500 13px/1 var(--dsw-font-family);cursor:pointer}
.tab:hover{background:var(--dsw-alias-interactive-bg-hover)}
.tab[aria-selected=true]{background:var(--dsw-specific-sidebar-nav-item-active);color:var(--dsw-alias-label-primary)}
.footer{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 0;border-top:1px solid var(--dsw-alias-border-l1)}
.status{margin:0;min-height:20px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
.status[data-error=true]{color:var(--dsw-static-red-500)}
.status[data-ok=true]{color:var(--dsw-static-green-600)}
.pathRow{display:flex;align-items:center;gap:8px;padding:6px 0;font-size:12px;color:var(--dsw-alias-label-secondary);border-top:1px solid var(--dsw-alias-border-l1)}
.pathRow:first-child{border-top:0}
.pathKey{flex:none;width:80px;color:var(--dsw-alias-label-tertiary)}
.pathValue{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,"SF Mono",Consolas,monospace;font-size:11.5px}
.hintInline{font-weight:400;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.testRow{display:flex;align-items:center;gap:12px;margin-top:14px;flex-wrap:wrap}
.combo{position:relative;display:flex;align-items:center}
.combo input{padding-right:40px}
.comboToggle{position:absolute;right:4px;display:flex;align-items:center;justify-content:center;width:28px;height:28px;border:0;border-radius:var(--dsw-radius-xs);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.comboToggle:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.comboToggle:disabled{opacity:.45;cursor:not-allowed}
.keyActions{display:flex;justify-content:flex-end;margin-top:8px}
.keyActions .btn{height:26px;padding:0 10px;font-size:12px}
.avatarRow{display:flex;align-items:center;gap:12px;margin:0 0 14px}
.avatarImg{flex:none;width:56px;height:56px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);object-fit:cover;background:var(--dsw-alias-bg-layer-1)}
.avatarBox{display:flex;flex-direction:column;gap:6px;min-width:0;align-items:flex-start}
.avatarBox .fieldHint{margin:0}
.avatarBox .status{margin:0;min-height:0}
.gridTight{margin-top:14px}
.fieldTight{margin:0}
.fineprint{margin:8px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.petBar{display:flex;align-items:center;gap:8px;margin:0 0 10px}
.select{position:relative}
.selectTrigger{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:36px;padding:7px 10px;border:1px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;text-align:left;cursor:pointer}
.selectTrigger:hover:not(:disabled){border-color:var(--dsw-static-neutral-bluish-300)}
.selectTrigger:disabled{background:var(--dsw-static-neutral-bluish-50);color:var(--dsw-alias-label-tertiary);cursor:not-allowed}
.selectValue{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.selectChevron{flex:none;width:16px;height:16px;color:var(--dsw-alias-label-tertiary);transition:transform .1s ease}
.selectTrigger[aria-expanded=true] .selectChevron{transform:rotate(180deg)}
.selectMenu{position:fixed;z-index:60;margin:0;padding:4px;list-style:none;overflow-y:auto;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);box-shadow:var(--dsw-elevation-prominent)}
.selectGroup{padding:6px 10px 2px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.selectItem{padding:7px 10px;border-radius:var(--dsw-radius-sm);font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.selectItem:hover,.selectItem.active{background:var(--dsw-alias-interactive-bg-hover)}
.selectItem[aria-selected=true]{background:var(--dsw-specific-sidebar-nav-item-active);font-weight:500}
.selectSearchRow{position:sticky;top:0;z-index:1;margin:-4px -4px 4px;padding:6px;background:var(--dsw-alias-bg-layer-2);border-bottom:1px solid var(--dsw-alias-border-l3)}
.selectSearch{width:100%;box-sizing:border-box;padding:6px 8px;font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);outline:none}
.selectEmpty{padding:8px 10px;font-size:13px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dialogMask{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dsw-alias-bg-mask-1)}
.dialog{width:min(420px,100%);padding:20px 22px 16px;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent)}
.dialogTitle{margin:0 0 8px;font-size:15px;font-weight:600;line-height:22px}
.dialogText{margin:0;font-size:13px;line-height:1.65;color:var(--dsw-alias-label-secondary);white-space:pre-line;word-break:break-word}
.dialogActions{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}
.personaWrap{position:relative}
.personaCount{position:absolute;right:10px;bottom:8px;padding:2px 5px;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-layer-2);font-size:11px;line-height:1.2;color:var(--dsw-alias-label-tertiary);pointer-events:none}
.btn.danger{background:var(--dsw-static-red-500);border-color:transparent;color:#fff}
.btn.danger:hover{opacity:.9}
.petBar .select{flex:1;min-width:0}
.empty{padding:16px 0;font-size:13px;color:var(--dsw-alias-label-tertiary)}
@media(max-width:767px){
  .shell{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
  .side{padding:10px 8px 8px;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l2)}
  .brand{padding:0 6px 10px}
  .nav{flex:none}
  .navList{flex-direction:row;gap:4px;padding-bottom:2px;overflow-x:auto;overflow-y:hidden}
  .navCell{flex:0 0 auto;padding:0 12px}
  .navLabel{flex:none}
  .sideFoot{display:none}
  .topbar{height:48px;padding:0 16px}
  .scroll{padding:16px 16px 4px}
  .grid2,.grid3{grid-template-columns:1fr}
}
@media(prefers-reduced-motion:no-preference){.navCell,.btn,.tab{transition:background-color .1s ease}}
${PANEL_CSS}
`;

//#endregion
//#region src/standalone/settings-page.ts
const AVATAR_MAX_SIDE_PX = 512;
const settingsScript = [
	"(function () {",
	coreScript(ROUTE_SEGMENT, {
		voices: VOICES.map((voice) => ({
			id: limitedVoiceId(EDGE_PROVIDER_ID, voice.id),
			name: voice.name,
			tag: voice.tag,
			provider: EDGE_PROVIDER.name
		})),
		defaultVoice: limitedVoiceId(EDGE_PROVIDER_ID, DEFAULT_VOICE),
		fonts: FONT_PRESETS.map((preset) => preset.id),
		displays: PET_DISPLAYS,
		corners: [...CORNER_SET],
		physics: DEFAULT_PHYSICS,
		font: DEFAULT_FONT,
		weights: DEFAULT_WEIGHTS,
		powerContextProviderId: POWERCONTEXT_MEMORY_ID
	}),
	widgetsScript(),
	overlayScript(),
	avatarScript({
		logoUrl: LOGO_URL,
		maxSide: AVATAR_MAX_SIDE_PX
	}),
	petCardScript(),
	petsScript(),
	globalsScript(),
	modelPickerScript(),
	aiScript(),
	bootScript(),
	"boot();",
	"})();"
].join("\n");

//#endregion
//#region src/standalone/chat-panel-asset.ts
let cached$1;
function readChatPanelScript() {
	if (cached$1 !== void 0) return cached$1;
	try {
		cached$1 = readFileSync(join(PACKAGE_ROOT, "lib", "chat-panel.js"), "utf8");
		return cached$1;
	} catch {
		return void 0;
	}
}

//#endregion
//#region src/standalone/icon.ts
let cached;
function readSettingsIcon() {
	if (cached) return cached;
	try {
		cached = readFileSync(join(PACKAGE_ROOT, "assets", "logo.png"));
		return cached;
	} catch {
		return void 0;
	}
}

//#endregion
//#region src/standalone/request-body.ts
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_SETTINGS_BYTES = 16 * 1024;
const BODY_TIMEOUT_MS = 5e3;
async function boundedRequest(req, res, limit, timeoutMs = BODY_TIMEOUT_MS) {
	const length = req.headers["content-length"];
	if (length !== void 0 && (!/^\d+$/.test(length) || Number(length) > limit)) {
		rejectRequest(res, 413, "リクエスト本文が大きすぎます");
		return void 0;
	}
	const chunks = [];
	const body = await new Promise((resolve$1) => {
		let size = 0;
		const finish = (status) => {
			clearTimeout(timer);
			req.off("data", onData);
			req.off("end", onEnd);
			req.off("error", onError);
			req.off("aborted", onError);
			if (status !== void 0) {
				req.pause();
				if (!res.writableEnded && !res.destroyed) rejectRequest(res, status, status === 408 ? "リクエストの読み取りがタイムアウトしました" : "リクエスト本文が無効か、大きすぎます");
				resolve$1(void 0);
			} else resolve$1(Buffer.concat(chunks));
		};
		const onData = (chunk) => {
			size += chunk.length;
			if (size > limit) finish(413);
			else chunks.push(Buffer.from(chunk));
		};
		const onEnd = () => finish();
		const onError = () => finish(400);
		const timer = setTimeout(() => finish(408), timeoutMs);
		timer.unref();
		req.on("data", onData);
		req.once("end", onEnd);
		req.once("error", onError);
		req.once("aborted", onError);
	});
	if (body === void 0) return void 0;
	return Object.assign(Readable.from([body]), {
		method: req.method,
		url: req.url,
		headers: req.headers,
		rawHeaders: req.rawHeaders,
		socket: req.socket,
		httpVersion: req.httpVersion
	});
}

//#endregion
//#region src/standalone/server/listener.ts
/** 组装请求分发器：先处理探针、设置页与停机，再交给插件路由。 */
function dispatch(options, shutdownSecurity) {
	const settings = settingsHandler(options.ai);
	const tester = testHandler(options.ai);
	const models = modelsHandler(options.ai);
	const balance = balanceHandler(options.ai);
	return (req, res, pathname) => {
		const method = req.method ?? "GET";
		if (method === "OPTIONS") {
			res.writeHead(204);
			res.end();
			return;
		}
		if (pathname === "/" || pathname === "/health") {
			if (method !== "GET" && method !== "HEAD") {
				rejectRequest(res, 405, "GET のみ対応しています");
				return;
			}
			sendJson(res, 200, options.status?.() ?? { name: "dsh-pet-standalone" }, true);
			return;
		}
		if (pathname === "/shutdown") {
			if (method !== "POST") {
				rejectRequest(res, 405, "停止には POST を使用してください");
				return;
			}
			if (shutdownSecurity) {
				const supplied = req.headers["x-dsh-pet-token"];
				if (typeof supplied !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(supplied) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(shutdownSecurity.token))) {
					rejectRequest(res, 403, "停止にはトークンが必要です");
					return;
				}
			}
			sendJson(res, 200, {
				ok: true,
				stopping: true
			});
			queueMicrotask(() => options.onShutdown?.());
			return;
		}
		const assets = {
			"/standalone-ai/": [settingsPage, "text/html"],
			"/standalone-ai/settings.js": [settingsScript, "text/javascript"],
			"/standalone-ai/settings.css": [settingsStyle, "text/css"]
		};
		if (pathname === "/standalone-ai/icon.png") {
			if (method !== "GET" && method !== "HEAD") {
				rejectRequest(res, 405, "GET のみ対応しています");
				return;
			}
			const icon = readSettingsIcon();
			if (!icon) {
				rejectRequest(res, 404, "アイコンが見つかりません");
				return;
			}
			sendIcon(res, icon);
			return;
		}
		if (pathname === "/standalone-ai/chat-panel.js") {
			if (method !== "GET" && method !== "HEAD") {
				rejectRequest(res, 405, "GET のみ対応しています");
				return;
			}
			const chatPanel = readChatPanelScript();
			if (chatPanel === void 0) {
				rejectRequest(res, 404, "チャットパネルのスクリプトが見つかりません。再ビルドしてください（npm run bundle）");
				return;
			}
			sendAsset(res, chatPanel, "text/javascript");
			return;
		}
		const asset = assets[pathname];
		if (asset) {
			if (method !== "GET" && method !== "HEAD") {
				rejectRequest(res, 405, "GET のみ対応しています");
				return;
			}
			sendAsset(res, asset[0], asset[1]);
			return;
		}
		if (pathname === "/standalone-ai/settings") {
			settings(req, res).catch((error) => fail(res, error, options.logger));
			return;
		}
		if (pathname === "/standalone-ai/test") {
			tester(req, res).catch((error) => fail(res, error, options.logger));
			return;
		}
		if (pathname === "/standalone-ai/models") {
			models(req, res).catch((error) => fail(res, error, options.logger));
			return;
		}
		if (pathname === "/standalone-ai/balance") {
			balance(req, res).catch((error) => fail(res, error, options.logger));
			return;
		}
		const route = options.routes.find((candidate) => matches(candidate, pathname));
		if (!route) {
			res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
			res.end(`dsh-pet-standalone: 一致するルートがありません（登録済み：${options.routes.map((item) => item.path).join(", ") || "なし"}）`);
			return;
		}
		try {
			Promise.resolve(route.handler(req, res)).catch((error) => fail(res, error, options.logger));
		} catch (error) {
			fail(res, error, options.logger);
		}
	};
}
function createRequestListener(options, injectedSecurity) {
	const security = options.security ?? injectedSecurity;
	const route = dispatch(options, security);
	return (req, res) => {
		let pathname;
		try {
			pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
		} catch {
			rejectRequest(res, 400, "リクエスト URL が無効です");
			return;
		}
		secureResponse(res, pathname);
		if (security && !security.authorize(req, res)) return;
		options.logger.debug("ローカル HTTP リクエストを受信しました");
		const hasBody = req.headers["transfer-encoding"] !== void 0 || Number(req.headers["content-length"] ?? 0) > 0;
		const bodyMethod = [
			"POST",
			"PUT",
			"PATCH",
			"DELETE"
		].includes(req.method ?? "");
		if ((hasBody || bodyMethod) && typeof req.on === "function") {
			const limit = pathname === "/standalone-ai/settings" ? MAX_SETTINGS_BYTES : MAX_REQUEST_BYTES;
			boundedRequest(req, res, limit, options.bodyTimeoutMs).then((bounded) => {
				if (bounded) route(bounded, res, pathname);
			}).catch((error) => fail(res, error, options.logger));
		} else route(req, res, pathname);
	};
}
/** 从首选端口起逐个尝试，只接受 EADDRINUSE 后继续。 */
async function bindFirstFree(server, preferred, logger) {
	for (let port = preferred; port < preferred + PORT_SCAN_LIMIT; port += 1) try {
		await new Promise((accept, reject) => {
			const onError = (error) => {
				server.off("listening", onListening);
				reject(error);
			};
			const onListening = () => {
				server.off("error", onError);
				accept();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(port, "127.0.0.1");
		});
		const address = server.address();
		const bound = typeof address === "object" && address !== null ? address.port : port;
		if (preferred > 0 && bound !== preferred) logger.warn(`ポート ${preferred} は使用中のため、${bound} に変更しました`);
		return bound;
	} catch (error) {
		if (error.code !== "EADDRINUSE") throw error;
	}
	throw new Error(`${preferred} から連続する ${PORT_SCAN_LIMIT} 個のポートがすべて使用中です`);
}
async function listenStandaloneServer(options) {
	const security = options.security;
	const server = createServer(createRequestListener(options, security));
	server.requestTimeout = 1e4;
	server.headersTimeout = 1e4;
	server.on("clientError", (_error, socket) => socket.destroy());
	const port = await bindFirstFree(server, options.port ?? DEFAULT_STANDALONE_PORT, options.logger);
	options.logger.info(`スタンドアロンモードのサービスが http://127.0.0.1:${port}/ で待ち受けを開始しました`);
	return {
		port,
		security: security ?? createRequestSecurity(),
		async close() {
			server.closeAllConnections();
			await new Promise((accept) => server.close(() => accept()));
		}
	};
}

//#endregion
//#region src/standalone/options.ts
const USAGE = `dsh-pet スタンドアロンモード（DSH 不要）

使い方：dsh-pet-standalone [オプション]

オプション：
  --port <ポート>   待ち受けポート（既定 ${DEFAULT_STANDALONE_PORT}。使用中なら次の空きポートへ順に移動）
  --check           診断のみ：設定の読み込み元、ペット一覧、Electron の状態を表示し、ウィンドウは起動しません
  --local           設定の保存先をプログラム直下の data/ に変更（トレイでチェックを入れるのと同じ。次回起動から有効）
  --dsh             設定の保存先を既定の DSH ディレクトリに戻す（トレイのチェックを外すのと同じ）
  -h, --help        このヘルプを表示

補足：
  スタンドアロンモードのデスクトップペットは「透明な常最前面ウィンドウ」で動作します。ブラウザ内のオーバーレイには DSH の Web 画面が必要で、スタンドアロンモードでは利用できません。
  チャットとひとりごとは、ローカルの AI 設定ページで API を設定して明示的に有効にすると使えます。未設定の場合はモデルへのリクエストを送信しません。
  残高照会／DSH のセッション作業状態／システム通知には、引き続き DSH ホストが必要です。
`;
function parseArgs(argv) {
	const options = {
		port: DEFAULT_STANDALONE_PORT,
		check: false,
		help: false
	};
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index] ?? "";
		if (arg === "--check") options.check = true;
		else if (arg === "--local") options.dataLocation = "local";
		else if (arg === "--dsh") options.dataLocation = "dsh";
		else if (arg === "-h" || arg === "--help") options.help = true;
		else if (arg === "--port" || arg.startsWith("--port=")) {
			const raw = arg === "--port" ? String(argv[index + 1] ?? "") : arg.slice(7);
			if (arg === "--port") index += 1;
			const value = Number(raw);
			if (!Number.isInteger(value) || value < 1 || value > 65535) return { error: `--port には 1〜65535 の整数を指定してください。入力値：${JSON.stringify(raw)}` };
			options.port = value;
		} else return { error: `不明な引数です：${arg}` };
	}
	return { options };
}
function configPathsFor(root, home, dataDir) {
	const userRoot = petDataDir(home, dataDir);
	return {
		defaultFile: join(root, "assets", "config.jsonc"),
		userFile: join(userRoot, "main-config.jsonc"),
		legacyUserFile: join(userRoot, "main-config.json"),
		petDir: join(userRoot, "pet")
	};
}
function describePets(pets) {
	if (pets.length === 0) return "（ペットなし：設定の pets が空です）";
	return pets.map((pet) => `${String(pet.id ?? "?")}(size=${String(pet.size ?? "?")}, display=${String(pet.display ?? "?")})`).join("  ");
}
function isDesktopVisible(pet) {
	const display = pet.display;
	return display === "desktop" || display === "both";
}

//#endregion
//#region src/standalone/check.ts
function packageVersion(root) {
	try {
		const parsed = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		return typeof parsed.version === "string" ? parsed.version : "不明";
	} catch {
		return "不明";
	}
}
function runCheck(logger, dataDir) {
	const home = dshHomeDir();
	const paths = configPathsFor(packageRoot, home, dataDir);
	const electron = resolveElectronPath();
	const lines = [
		`Node            ${process.version}（${process.platform}-${process.arch}）`,
		`プラグイン      dsh-pet@${packageVersion(packageRoot)}  ${packageRoot}`,
		`DSH_HOME        ${home}`,
		`データディレクトリ ${dataDir}`,
		`ユーザー設定    ${paths.userFile}${existsSync(paths.userFile) ? "" : "（なし → パッケージ内の既定値を使用）"}`,
		`ファイルペットディレクトリ ${paths.petDir}${existsSync(paths.petDir) ? "" : "（なし）"}`,
		`組み込みの既定設定 ${paths.defaultFile}${existsSync(paths.defaultFile) ? "" : "  ✗ 見つかりません"}`,
		`Electron        ${electron ?? `未検出（初回起動時に ${electronLandingDir()} へダウンロードされます）`}`,
		`グラフィック表示環境 ${hasGraphicalDisplay() ? "あり" : "なし（デスクトップウィンドウはスキップされます。リモートデスクトップ／Xvfb では DSH_PET_DESKTOP_FORCE=1 を設定できます）"}`
	];
	const fail$1 = (message) => {
		for (const line of lines) logger.info(line);
		logger.error(message);
		return 1;
	};
	if (!existsSync(paths.defaultFile)) return fail$1("パッケージ内の既定設定を読み込めません。ソースを直接実行している可能性があります（パッケージルートが src/ として解決されています）。スタンドアロンモードではビルド成果物を使用してください：npm run bundle のあと node lib/standalone.js を実行するか、npm run standalone を実行します。");
	try {
		const merged = readAllConfig(paths);
		const entries = Object.keys(merged);
		lines.push(`設定エントリ      ${entries.length} 件：${entries.join(", ") || "（なし）"}`);
		for (const entry of entries) {
			const conf = merged[entry] ?? {};
			const pets = Array.isArray(conf.pets) ? conf.pets : [];
			const animations = conf.animations;
			const idle = Array.isArray(animations?.idle) ? animations.idle.length : 0;
			lines.push(`  エントリ ${entry}：ペット ${pets.length} 匹  ${describePets(pets)}｜idle アニメーション ${idle} 個`);
		}
		const desktopVisible = flattenPetList(merged).filter(isDesktopVisible);
		lines.push(`デスクトップウィンドウ ${desktopVisible.length} 匹${desktopVisible.length === 0 ? "（表示するには display が desktop または both である必要があります。どちらでもない場合、スタンドアロンモードには表示できるペットがいません）" : ""}`);
		for (const line of lines) logger.info(line);
		logger.info("結果：設定と Electron の準備が整いました。そのまま起動できます（npm run standalone）。");
		return 0;
	} catch (error) {
		return fail$1(`設定の読み込みに失敗しました：${error instanceof Error ? error.message : String(error)}`);
	}
}

//#endregion
//#region src/standalone/ai-storage.ts
/** 配置文件的字节上限。 */
const MAX_CONFIG_BYTES = 32768;
/** 已固化的宽授权主体；SID 固定为 Windows 内置值，不接受外部输入。 */
const WIDE_ACCESS_SIDS = [
	"*S-1-1-0",
	"*S-1-5-11",
	"*S-1-5-32-545"
];
/** 只把权限授给当前用户：Windows 同时清继承 ACE 与内置宽主体的显式授权。 */
function restrictFile(path) {
	if (process.platform !== "win32") {
		chmodSync(path, 384);
		return;
	}
	const identity = execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), [
		"/user",
		"/fo",
		"csv",
		"/nh"
	], {
		encoding: "utf8",
		windowsHide: true
	});
	const sid = identity.match(/\bS-1-\d+(?:-\d+)+\b/)?.[0];
	if (!sid) throw new Error("ファイルの所有者を特定できません");
	execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), [
		path,
		"/inheritance:r",
		"/remove:g",
		...WIDE_ACCESS_SIDS,
		"/grant:r",
		`*${sid}:F`
	], {
		stdio: "pipe",
		windowsHide: true
	});
}
/** 解析并准备配置目录，拒绝符号链接。 */
function configPath(home) {
	const directory = currentPetDataDir(home);
	if (!existsSync(directory)) mkdirSync(directory, {
		recursive: true,
		mode: 448
	});
	const info = lstatSync(directory);
	if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("安全でない設定ディレクトリです");
	return join(directory, "standalone-ai.json");
}
function readAiSettings(home) {
	const path = configPath(home);
	if (!existsSync(path)) return void 0;
	const stat$1 = lstatSync(path);
	if (!stat$1.isFile() || stat$1.isSymbolicLink() || stat$1.size > MAX_CONFIG_BYTES) throw new Error("安全でない設定ファイルです");
	if (process.platform === "win32") {
		const acl = execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), [path], {
			encoding: "utf8",
			windowsHide: true
		});
		if (/\b(?:Everyone|BUILTIN\\Users|Authenticated Users)\s*:/i.test(acl)) throw new Error("安全でない設定ファイルの権限です");
	}
	restrictFile(path);
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		if (fstatSync(fd).size > MAX_CONFIG_BYTES) throw new Error("設定ファイルが大きすぎます");
		return JSON.parse(readFileSync(fd, "utf8"));
	} finally {
		closeSync(fd);
	}
}
function writeAiSettings(home, settings) {
	writePrivateJson(configPath(home), settings);
}
function writePrivateJson(path, settings) {
	const directory = lstatSync(dirname(path));
	if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("安全でないプライベートファイルのディレクトリです");
	if (existsSync(path) && (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())) throw new Error("安全でない設定ファイルです");
	const temporary = `${path}.${randomUUID()}.tmp`;
	const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 384);
	try {
		restrictFile(temporary);
		writeFileSync(fd, JSON.stringify(settings), { encoding: "utf8" });
		fsyncSync(fd);
		closeSync(fd);
	} catch (error) {
		closeSync(fd);
		unlinkSync(temporary);
		throw error;
	}
	try {
		renameSync(temporary, path);
	} catch (error) {
		unlinkSync(temporary);
		throw error;
	}
}

//#endregion
//#region src/standalone/services.ts
const CUSTOM_SERVICE = "custom";
const KEY_NAMES = [
	"DEEPSEEK_API_KEY",
	"OPENCODE_GO_API_KEY",
	"COMMANDCODE_API_KEY",
	"CUSTOM_API_KEY"
];
const BUILTIN_SERVICES = [
	{
		id: "deepseek-official",
		label: "DeepSeek 公式",
		keyName: "DEEPSEEK_API_KEY",
		protocol: "openai-compatible",
		baseUrl: "https://api.deepseek.com"
	},
	{
		id: "opencode-go",
		label: "opencode Go",
		keyName: "OPENCODE_GO_API_KEY",
		protocol: "openai-compatible",
		baseUrl: "https://opencode.ai/inference/go/openai/v1",
		modelsUrl: "https://opencode.ai/inference/go/v1/models",
		sessionHeader: "x-opencode-session"
	},
	{
		id: "commandcode",
		label: "commandcode",
		keyName: "COMMANDCODE_API_KEY",
		protocol: "openai-compatible",
		baseUrl: "https://api.commandcode.ai/provider/v1"
	}
];
const SERVICE_IDS = [CUSTOM_SERVICE, ...BUILTIN_SERVICES.map((def) => def.id)];
function builtinService(id) {
	return BUILTIN_SERVICES.find((def) => def.id === id);
}
function serviceKeyName(service) {
	return builtinService(service)?.keyName ?? "CUSTOM_API_KEY";
}
function serviceLabel(service) {
	return builtinService(service)?.label ?? "カスタム";
}
/** 地址归一：去首尾空白与尾斜杠，再抹掉末尾的版本段，供「是否同一家」比较。 */
function normalizeEndpoint(value) {
	return value.trim().replace(/\/+$/, "").replace(/\/v\d+$/i, "").toLowerCase();
}
function sameEndpoint(left, right) {
	if (left.trim() === "" || right.trim() === "") return false;
	return normalizeEndpoint(left) === normalizeEndpoint(right);
}

//#endregion
//#region src/standalone/ai-config.ts
/** 空的密钥表。 */
const EMPTY_KEYS = Object.freeze({
	DEEPSEEK_API_KEY: "",
	OPENCODE_GO_API_KEY: "",
	COMMANDCODE_API_KEY: "",
	CUSTOM_API_KEY: ""
});
/** 内置服务商的初始 profile：协议与地址取自名录，模型留空由用户选。 */
function builtinProfiles() {
	const profiles = { [CUSTOM_SERVICE]: {
		protocol: "openai-compatible",
		baseUrl: "",
		model: ""
	} };
	for (const def of BUILTIN_SERVICES) profiles[def.id] = {
		protocol: def.protocol,
		baseUrl: def.baseUrl,
		model: ""
	};
	return profiles;
}
/** 落盘默认值；未配置时 AI 保持关闭（地址与密钥为空即不可用）。 */
const DEFAULT_STORED = Object.freeze({
	service: CUSTOM_SERVICE,
	keys: { ...EMPTY_KEYS },
	profiles: builtinProfiles(),
	maxTokens: 1024,
	timeoutMs: 3e4,
	deepseekApiKey: "",
	automaticWhispers: false,
	whisperIntervalSec: 300,
	enabled: true
});
/** 由落盘字段派生出当前服务商的密钥、协议、地址与模型。 */
function derive(stored) {
	return {
		...stored,
		apiKey: stored.keys[serviceKeyName(stored.service)],
		...stored.profiles[stored.service]
	};
}
const DEFAULT_AI_SETTINGS = Object.freeze(derive({
	...DEFAULT_STORED,
	keys: { ...EMPTY_KEYS },
	profiles: builtinProfiles()
}));
/** 只接受空值或干净的 HTTP 或 HTTPS 地址；账号、查询参数与片段都不允许。 */
function safeEndpoint(value) {
	if (!value) return true;
	if (value !== value.trim() || /[\s\\]/.test(value)) return false;
	try {
		const url = new URL(value);
		if (url.username || url.password || url.search || url.hash || value.includes("?") || value.includes("#")) return false;
		return ["http:", "https:"].includes(url.protocol);
	} catch {
		return false;
	}
}
/** 检查控制字符，避免不可见字符写进配置。 */
function containsControlChar(s) {
	for (let i = 0; i < s.length; i++) {
		const code = s.charCodeAt(i);
		if (code >= 0 && code <= 31 || code === 127) return true;
	}
	return false;
}
/** 密钥：不许空白与控制字符。 */
const secret = z.string().max(4096).refine((s) => !containsControlChar(s) && !/\s/.test(s));
/** 一个服务商 profile 的字段契约。 */
const profileSchema = z.object({
	protocol: z.enum(["openai-compatible", "anthropic"]),
	baseUrl: z.string().max(2048).refine(safeEndpoint),
	model: z.string().max(200).refine((s) => !containsControlChar(s) && s === s.trim())
}).strict();
/** 密钥表：四家各一栏，未知键名一律拒绝。 */
const keysSchema = z.object({
	DEEPSEEK_API_KEY: secret,
	OPENCODE_GO_API_KEY: secret,
	COMMANDCODE_API_KEY: secret,
	CUSTOM_API_KEY: secret
}).strict();
/** profile 表：四家各一份，未知键名一律拒绝。 */
const profilesSchema = z.object({
	custom: profileSchema,
	"deepseek-official": profileSchema,
	"opencode-go": profileSchema,
	commandcode: profileSchema
}).strict();
/** 落盘内容的完整校验。 */
const persistedSchema = z.object({
	service: z.enum([
		"custom",
		"deepseek-official",
		"opencode-go",
		"commandcode"
	]),
	keys: keysSchema,
	profiles: profilesSchema,
	maxTokens: z.number().int().min(128).max(4096),
	timeoutMs: z.number().int().min(1e3).max(6e4),
	deepseekApiKey: secret,
	automaticWhispers: z.boolean(),
	whisperIntervalSec: z.number().int().min(60).max(86400),
	enabled: z.boolean()
}).strict();
/** 设置页提交的补丁校验：全部字段可选，密钥与 profile 可以只提交其中一栏。 */
const patchSchema = z.object({
	service: z.enum([
		"custom",
		"deepseek-official",
		"opencode-go",
		"commandcode"
	]).optional(),
	keys: keysSchema.partial().optional(),
	profiles: profilesSchema.partial().optional(),
	maxTokens: z.number().int().min(128).max(4096).optional(),
	timeoutMs: z.number().int().min(1e3).max(6e4).optional(),
	deepseekApiKey: secret.optional(),
	automaticWhispers: z.boolean().optional(),
	whisperIntervalSec: z.number().int().min(60).max(86400).optional(),
	clearKey: z.boolean().optional(),
	clearDeepseekKey: z.boolean().optional(),
	enabled: z.boolean().optional()
}).strict();
/** 判断一个未知值是不是普通对象。 */
function isRecord$1(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function migrateLegacySettings(input) {
	if (!isRecord$1(input)) return input;
	if (isRecord$1(input.keys) || isRecord$1(input.profiles)) return input;
	if (![
		"apiKey",
		"model",
		"baseUrl",
		"balanceProvider"
	].some((key) => key in input)) return input;
	const baseUrl = typeof input.baseUrl === "string" ? input.baseUrl : "";
	const protocol = input.protocol === "anthropic" ? "anthropic" : "openai-compatible";
	const apiKey = typeof input.apiKey === "string" ? input.apiKey : "";
	const model = typeof input.model === "string" ? input.model : "";
	const matched = BUILTIN_SERVICES.find((def) => sameEndpoint(baseUrl, def.baseUrl));
	const service = matched ? matched.id : CUSTOM_SERVICE;
	const profiles = builtinProfiles();
	profiles[service] = {
		protocol,
		baseUrl,
		model
	};
	const next = { ...input };
	delete next.balanceProvider;
	delete next.apiKey;
	delete next.model;
	delete next.protocol;
	delete next.baseUrl;
	next.service = service;
	next.keys = {
		...EMPTY_KEYS,
		[serviceKeyName(service)]: apiKey
	};
	next.profiles = profiles;
	return next;
}
function validateSettings(input, previous) {
	try {
		const patch = patchSchema.parse(input);
		const keyPatch = patch.keys;
		const written = KEY_NAMES.filter((name) => (keyPatch?.[name] ?? "") !== "");
		if (patch.clearKey && written.length > 0) throw new Error("キーの変更が競合しています");
		if (patch.clearDeepseekKey && patch.deepseekApiKey) throw new Error("キーの変更が競合しています");
		const { clearKey, clearDeepseekKey, keys: _keys, profiles: _profiles,...values } = patch;
		const service = values.service ?? previous.service;
		const keys = { ...previous.keys };
		for (const name of written) keys[name] = keyPatch[name];
		if (clearKey) keys[serviceKeyName(service)] = "";
		const profiles = {
			...previous.profiles,
			...patch.profiles ?? {}
		};
		const deepseekApiKey = clearDeepseekKey ? "" : values.deepseekApiKey || previous.deepseekApiKey;
		const stored = persistedSchema.parse({
			service,
			keys,
			profiles,
			maxTokens: values.maxTokens ?? previous.maxTokens,
			timeoutMs: values.timeoutMs ?? previous.timeoutMs,
			deepseekApiKey,
			automaticWhispers: values.automaticWhispers ?? previous.automaticWhispers,
			whisperIntervalSec: values.whisperIntervalSec ?? previous.whisperIntervalSec,
			enabled: true
		});
		return derive(stored);
	} catch {
		throw new Error("スタンドアロン AI 設定が無効です。");
	}
}
function persistedSettings(settings) {
	const { apiKey, protocol, baseUrl, model,...stored } = settings;
	return stored;
}
/** 去掉密钥与启用位，只保留密钥是否已保存。 */
function redact(settings) {
	const { apiKey, deepseekApiKey, enabled, keys,...rest } = settings;
	return {
		...rest,
		hasKey: apiKey.length > 0,
		hasDeepseekKey: deepseekApiKey.length > 0,
		savedKeys: KEY_NAMES.filter((name) => keys[name].length > 0)
	};
}
function createAiConfig(home) {
	let settings = DEFAULT_AI_SETTINGS;
	try {
		const loaded = readAiSettings(home);
		if (loaded !== void 0) {
			const migrated = migrateLegacySettings(loaded);
			settings = Object.freeze(validateSettings(persistedSchema.parse({
				...DEFAULT_STORED,
				keys: { ...EMPTY_KEYS },
				profiles: builtinProfiles(),
				...isRecord$1(migrated) ? migrated : {}
			}), DEFAULT_AI_SETTINGS));
		}
	} catch {
		throw new Error("スタンドアロン AI 設定を安全に読み込めませんでした。");
	}
	return {
		current: () => settings,
		publicSettings: () => redact(settings),
		async save(input) {
			const next = validateSettings(input, settings);
			try {
				writeAiSettings(home, persistedSettings(next));
			} catch {
				throw new Error("スタンドアロン AI 設定を安全に保存できませんでした。");
			}
			settings = Object.freeze(next);
			return redact(settings);
		}
	};
}

//#endregion
//#region src/standalone/ai-provider/limits.ts
const PROVIDER = "standalone";
const MAX_INPUT_CHARS = 32768;
const MAX_OUTPUT_CHARS = 16384;
const MAX_EVENTS = 4096;
const textBlock = z.object({
	type: z.literal("text"),
	text: z.string().max(MAX_INPUT_CHARS)
});
/** 消息契约：只保留角色与受限内容。 */
const messageSchema = z.object({
	role: z.enum(["user", "assistant"]),
	content: z.union([z.string().max(MAX_INPUT_CHARS), z.array(z.unknown()).max(128)])
});
const inputSchema = z.object({
	provider: z.literal(PROVIDER),
	model: z.string().max(200),
	system: z.string().max(MAX_INPUT_CHARS).optional(),
	messages: z.array(messageSchema).min(1).max(64),
	signal: z.custom((value) => value instanceof AbortSignal).optional()
});

//#endregion
//#region src/standalone/ai-transport.ts
/** SDK 的静默 logger，避免把请求细节写进日志。 */
const quiet = {
	debug() {},
	info() {},
	warn() {},
	error() {}
};
/** 会话 ID：进程内只生成一次，保证同一家服务商的每个请求都带同一个值。 */
let sessionId;
function serviceHeaders(baseUrl) {
	const def = BUILTIN_SERVICES.find((entry) => {
		if (!entry.sessionHeader) return false;
		if (sameEndpoint(baseUrl, entry.baseUrl)) return true;
		try {
			return new URL(baseUrl).origin === new URL(entry.baseUrl).origin;
		} catch {
			return false;
		}
	});
	if (!def?.sessionHeader) return {};
	sessionId ??= randomUUID();
	return { [def.sessionHeader]: sessionId };
}
function isolatedFetch(settings, fetcher) {
	const base = settings.baseUrl.replace(/\/+$/, "");
	const expected = base + (settings.protocol === "anthropic" ? "/v1/messages" : "/chat/completions");
	return async (url, init) => {
		const beta = settings.protocol === "anthropic" && new URL(base).origin === "https://api.anthropic.com" && settings.model === "claude-opus-5-5";
		const urlStr = String(url);
		const validOpenAi = settings.protocol === "openai-compatible" && (urlStr === expected || urlStr === base + "/chat/completions" || urlStr === base + "/v1/chat/completions");
		const validAnthropic = settings.protocol === "anthropic" && (urlStr === expected + (beta ? "?beta=true" : "") || urlStr === base + "/messages" || urlStr === base + "/v1/messages" + (beta ? "?beta=true" : ""));
		if (!validOpenAi && !validAnthropic) throw new Error("想定外のスタンドアロン AI エンドポイントです。");
		const headers = new Headers({
			"content-type": "application/json",
			accept: "application/json",
			...serviceHeaders(base)
		});
		if (settings.protocol === "anthropic") {
			headers.set("x-api-key", settings.apiKey);
			headers.set("anthropic-version", "2023-06-01");
			if (new URL(base).origin === "https://api.anthropic.com" && settings.model === "claude-opus-5-5") headers.set("anthropic-beta", "server-side-fallback-2026-07-01");
		} else headers.set("authorization", `Bearer ${settings.apiKey}`);
		return fetcher(url, {
			method: "POST",
			body: init?.body,
			headers,
			signal: init?.signal,
			redirect: "error"
		});
	};
}
async function* sdkTextStream(settings, request, signal, fetcher) {
	const shared = {
		apiKey: settings.apiKey,
		baseURL: settings.baseUrl.replace(/\/+$/, ""),
		maxRetries: 0,
		timeout: settings.timeoutMs,
		fetch: isolatedFetch(settings, fetcher),
		logger: quiet,
		logLevel: "off"
	};
	if (settings.protocol === "openai-compatible") {
		const client$1 = new OpenAI({
			...shared,
			organization: null,
			project: null,
			webhookSecret: null
		});
		const messages = [...request.system ? [{
			role: "system",
			content: request.system
		}] : [], ...request.messages];
		const stream$1 = await client$1.chat.completions.create({
			model: settings.model,
			messages,
			stream: true,
			max_tokens: settings.maxTokens,
			n: 1
		}, { signal });
		for await (const event of stream$1) {
			const delta = event.choices.find((choice) => choice.index === 0)?.delta;
			if (delta?.refusal) yield { refusal: true };
			if (delta?.content) yield { text: delta.content };
		}
		return;
	}
	const client = new Anthropic({
		...shared,
		authToken: null,
		webhookKey: null
	});
	const opus = settings.model === "claude-opus-5-5";
	const firstParty = new URL(settings.baseUrl).origin === "https://api.anthropic.com";
	const parameters = {
		model: settings.model,
		max_tokens: settings.maxTokens,
		system: request.system,
		messages: request.messages,
		stream: true,
		...opus ? {
			thinking: { type: "adaptive" },
			output_config: { effort: "low" }
		} : {}
	};
	const stream = opus && firstParty ? await client.beta.messages.create({
		...parameters,
		betas: ["server-side-fallback-2026-07-01"],
		fallbacks: "default"
	}, { signal }) : await client.messages.create(parameters, { signal });
	for await (const event of stream) {
		if (event.type === "message_delta" && event.delta.stop_reason === "refusal") yield { refusal: true };
		if (event.type === "content_block_delta" && event.delta.type === "text_delta") yield { text: event.delta.text };
	}
}
function isAuthenticationFailure(error) {
	return error instanceof OpenAI.AuthenticationError || error instanceof OpenAI.PermissionDeniedError || error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError;
}
function isRateLimitFailure(error) {
	return error instanceof OpenAI.RateLimitError || error instanceof Anthropic.RateLimitError;
}

//#endregion
//#region src/standalone/ai-provider/list-models.ts
/** 发现请求的封顶时长：比正式通道短，用户在设置页等着看结果。 */
const DISCOVERY_TIMEOUT_MS = 1e4;
/** 响应体上限：OpenRouter 的全量清单约 300KB，留出余量又不至于被超大响应拖住。 */
const MAX_DISCOVERY_BYTES = 1e6;
/** 单页条数上限；Anthropic 的 limit 参数上限就是 1000。 */
const PAGE_LIMIT = 1e3;
/** 失败分类对应的可操作说明；响应正文与密钥一律不进文案。 */
const FAILURE_TEXT = {
	input: "先にエンドポイントと API キーを入力してください",
	auth: "認証に失敗しました（HTTP 401/403）：API キーが正しいか確認してください",
	"rate-limit": "リクエストが制限されたか、利用枠を超えました（HTTP 429）：アカウントの残高や呼び出し頻度を確認してください",
	"not-found": "このアドレスにモデル一覧がありません（HTTP 404）：アドレスが /v1 で終わっているか確認してください",
	contract: "エンドポイントがモデル一覧を返していません：プロトコルの選択がプロバイダーと一致しているか確認してください",
	timeout: "接続がタイムアウトしました（10 秒間応答なし）：ネットワークの疎通状態やサーバーの状態を確認してください",
	network: "対象のサーバーに接続できません：アドレスとポートが正しいか確認してください",
	http: "API がエラー状態を返しました：アドレスと認証情報を確認してください"
};
/** 判定一个值是不是普通对象。 */
function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** 组一份失败结果；文案只来自分类表或调用方给出的固定说明。 */
function failure(code, message) {
	return {
		ok: false,
		code,
		message: message ?? FAILURE_TEXT[code] ?? FAILURE_TEXT.http ?? ""
	};
}
/** 解析并校验端点：只接受不带账号、查询与片段的 HTTP(S) 地址，返回去掉结尾斜杠的前缀。 */
function parseEndpoint(value) {
	if (/[\s\\]/.test(value)) return void 0;
	try {
		const url = new URL(value);
		if (url.username || url.password || url.search || url.hash) return void 0;
		if (!["http:", "https:"].includes(url.protocol)) return void 0;
		return (url.origin + url.pathname).replace(/\/+$/, "");
	} catch {
		return void 0;
	}
}
/**
* 候选清单地址：先按协议惯例，再按「地址里有没有带版本号」容错一次。
* @param protocol - 已归一的协议。
* @param base - 已校验的端点前缀，不含结尾斜杠。
* @returns 按尝试顺序排列的地址。
*/
function candidateUrls(protocol, base) {
	const versioned = /\/v\d+$/.test(base);
	if (protocol === "anthropic") return [`${versioned ? base : `${base}/v1`}/models?limit=${PAGE_LIMIT}`];
	return versioned ? [`${base}/models`] : [`${base}/models`, `${base}/v1/models`];
}
/** 两个协议各自的鉴权头；明文密钥只在这一层出现，错误文案不会带它。 */
function authHeaders(protocol, apiKey, base) {
	const session = serviceHeaders(base);
	if (protocol === "anthropic") return {
		"x-api-key": apiKey,
		"anthropic-version": "2023-06-01",
		accept: "application/json",
		...session
	};
	return {
		authorization: `Bearer ${apiKey}`,
		accept: "application/json",
		...session
	};
}
/** 把数组或「键 → 条目」映射统一成数组，两者都是兼容网关的常见写法。 */
function asList(value) {
	if (Array.isArray(value)) return value;
	if (isRecord(value)) {
		const values = Object.values(value);
		return values.length > 0 ? values : void 0;
	}
	return void 0;
}
/** 从一页响应里找出条目数组，认 `data`、`data.models` 与 `models` 三种位置。 */
function findListing(payload) {
	if (!isRecord(payload)) return void 0;
	const direct = asList(payload.data);
	if (direct) return direct;
	if (isRecord(payload.data)) {
		const nested = asList(payload.data.models);
		if (nested) return nested;
	}
	return asList(payload.models);
}
/** 归一成「id + 展示名」，丢掉没有 id 的条目并按 id 去重，保持端点给出的顺序。 */
function normalize$1(entries) {
	const seen = new Set();
	const models = [];
	for (const entry of entries) {
		if (!isRecord(entry) || typeof entry.id !== "string") continue;
		const id = entry.id.trim();
		if (id === "" || seen.has(id)) continue;
		seen.add(id);
		const label = [entry.name, entry.display_name].find((value) => typeof value === "string" && value.trim() !== "");
		models.push({
			id,
			name: typeof label === "string" ? label.trim() : id
		});
	}
	return models;
}
/** 问一个地址要清单；非 404 的失败直接定型，404 交给调用方换下一个候选。 */
async function requestList(fetcher, url, headers, controller) {
	let response;
	try {
		response = await fetcher(url, {
			method: "GET",
			headers,
			signal: controller.signal,
			redirect: "error"
		});
	} catch {
		return failure(controller.signal.aborted ? "timeout" : "network");
	}
	if (!response.ok) {
		const code = response.status === 401 || response.status === 403 ? "auth" : "http";
		return failure(response.status === 404 ? "not-found" : code);
	}
	let text;
	try {
		text = await response.text();
	} catch {
		return failure("contract");
	}
	if (text.length > MAX_DISCOVERY_BYTES) return failure("contract", "エンドポイントから返されたモデル一覧が大きすぎます。ページネーションに対応したアドレスを使用してください");
	let payload;
	try {
		payload = JSON.parse(text);
	} catch {
		return failure("contract");
	}
	const entries = findListing(payload);
	return entries ? {
		ok: true,
		models: normalize$1(entries)
	} : failure("contract");
}
async function discoverModels(fetcher, current, input) {
	const protocol = input.protocol === "anthropic" || input.protocol === "openai-compatible" ? input.protocol : current.protocol;
	const rawBase = (input.baseUrl !== void 0 ? input.baseUrl : current.baseUrl).trim();
	const apiKey = (input.apiKey !== void 0 && input.apiKey !== "" ? input.apiKey : current.apiKey).trim();
	if (rawBase === "") return failure("input", "先にエンドポイント（Base URL）を入力してください");
	if (apiKey === "") return failure("input", "先に API キーを入力してください");
	const base = parseEndpoint(rawBase);
	if (base === void 0) return failure("input", "エンドポイントは HTTP(S) の URL で指定し、ユーザー名・クエリパラメーター・フラグメントを含めないでください");
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
	try {
		const explicit = input.modelsUrl === void 0 ? void 0 : parseEndpoint(input.modelsUrl);
		const urls = explicit === void 0 ? candidateUrls(protocol, base) : [explicit, ...candidateUrls(protocol, base)];
		let last = failure("http");
		for (const url of urls) {
			const attempt = await requestList(fetcher, url, authHeaders(protocol, apiKey, base), controller);
			if (attempt.ok || attempt.code !== "not-found") return attempt;
			last = attempt;
		}
		return last;
	} finally {
		clearTimeout(timer);
	}
}

//#endregion
//#region src/standalone/ai-provider/balance.ts
async function queryStandaloneBalance(provider, apiKey) {
	if (!provider) return {
		ok: false,
		provider: "",
		reason: "unsupported"
	};
	return queryBalance(provider, async () => apiKey ? apiKey : void 0);
}

//#endregion
//#region src/standalone/ai-provider/request.ts
function parseRequest(options, model) {
	const parsed = inputSchema.safeParse(options);
	if (!parsed.success || parsed.data.model !== model) throw new Error("スタンドアロン AI のモデル選択または入力が無効です。");
	const { data } = parsed;
	const messages = data.messages.map((message) => ({
		role: message.role,
		content: typeof message.content === "string" ? message.content : message.content.map((block) => {
			if (typeof block !== "object" || block === null || !("type" in block) || block.type !== "text") return "";
			const result = textBlock.safeParse(block);
			if (!result.success) throw new Error("スタンドアロン AI のテキスト入力が無効です。");
			return result.data.text;
		}).join("")
	})).filter((message) => message.content.trim().length > 0);
	const system = data.system ?? "";
	const size = system.length + messages.reduce((sum, message) => sum + message.content.length, 0);
	if (size > MAX_INPUT_CHARS || messages.length === 0 || messages[0].role !== "user" || messages[messages.length - 1]?.role !== "user") throw new Error("スタンドアロン AI への入力が空か、上限を超えています。");
	return {
		request: {
			system,
			messages
		},
		signal: data.signal
	};
}
function abortable(promise, signal) {
	if (signal.aborted) return Promise.reject(new Error("スタンドアロン AI のリクエストはキャンセルされました。"));
	return new Promise((resolve$1, reject) => {
		const abort = () => reject(new Error("スタンドアロン AI のリクエストはキャンセルされました。"));
		signal.addEventListener("abort", abort, { once: true });
		promise.then(resolve$1, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

//#endregion
//#region src/standalone/ai-provider/stream.ts
/** 本层自己写的固定文案：只有这些能原样透出给调用方。 */
const OWN_MESSAGES = [
	"スタンドアロン AI はこのリクエストに応答できませんでした。",
	"スタンドアロン AI からテキストが返されませんでした。",
	"スタンドアロン AI の応答が上限を超えています。"
];
/** 把传输层异常归一成可示人的错误；鉴权失败顺带置位暂停，等用户重新保存设置。 */
function normalizeFailure(runtime, controller, error) {
	if (isAuthenticationFailure(error)) {
		runtime.paused = true;
		runtime.logger.warn("スタンドアロン AI の認証に失敗しました。再開するには設定を保存し直してください。");
		return new Error("スタンドアロン AI の認証に失敗しました。認証情報を確認し、設定を保存し直してください。", { cause: error });
	}
	if (controller.signal.aborted) return new Error("スタンドアロン AI のリクエストがキャンセルされたか、タイムアウトしました。", { cause: error });
	if (isRateLimitFailure(error)) return new Error("スタンドアロン AI プロバイダーのレート制限に達しました。しばらく待ってください。", { cause: error });
	if (error instanceof Error && OWN_MESSAGES.includes(error.message)) return error;
	runtime.logger.warn("スタンドアロン AI のリクエストに失敗しました。");
	return new Error("スタンドアロン AI のリクエストに失敗しました。エンドポイントとモデルの設定を確認してください。", { cause: error });
}
function createTextStream(runtime) {
	return async function* stream(options) {
		if (!runtime.ready()) throw new Error("スタンドアロン AI の準備ができていません。先にモデルを設定して有効にしてください。");
		const settings = runtime.store.current();
		const { request, signal: callerSignal } = parseRequest(options, settings.model);
		if (callerSignal?.aborted) throw new Error("スタンドアロン AI のリクエストはキャンセルされました。");
		if (runtime.active) throw new Error("スタンドアロン AI は使用中です。しばらくお待ちください。");
		const controller = new AbortController();
		runtime.active = controller;
		const abort = () => controller.abort();
		callerSignal?.addEventListener("abort", abort, { once: true });
		const timer = setTimeout(abort, settings.timeoutMs);
		const iterator = sdkTextStream(settings, request, controller.signal, runtime.fetcher)[Symbol.asyncIterator]();
		let emitted = 0;
		let events = 0;
		try {
			while (true) {
				const part = await abortable(iterator.next(), controller.signal);
				if (controller.signal.aborted || !runtime.ready()) throw new Error("スタンドアロン AI のリクエストはキャンセルされました。");
				if (part.done) break;
				if (++events > MAX_EVENTS) throw new Error("スタンドアロン AI の応答が上限を超えています。");
				if (part.value.refusal) throw new Error("スタンドアロン AI はこのリクエストに応答できませんでした。");
				const text = part.value.text;
				if (!text) continue;
				emitted += text.length;
				if (emitted > MAX_OUTPUT_CHARS) throw new Error("スタンドアロン AI の応答が上限を超えています。");
				yield {
					type: "text",
					text
				};
			}
			if (emitted === 0) throw new Error("スタンドアロン AI からテキストが返されませんでした。");
		} catch (error) {
			throw normalizeFailure(runtime, controller, error);
		} finally {
			clearTimeout(timer);
			callerSignal?.removeEventListener("abort", abort);
			controller.abort();
			if (runtime.active === controller) runtime.active = void 0;
			iterator.return?.().catch(() => runtime.logger.debug("スタンドアロン AI のトランスポートを閉じました。"));
		}
	};
}

//#endregion
//#region src/standalone/ai-provider/test-connection.ts
/** 探测请求的封顶时长：与正式通道的设置超时无关，固定 15 秒。 */
const PROBE_TIMEOUT_MS = 15e3;
/** 收到这么多字符就认为连通，不再等模型把话说完。 */
const PROBE_MAX_CHARS = 40;
/** 三项必填的提示文案；都填了返回 null。 */
function missingField(baseUrl, model, apiKey) {
	if (!baseUrl) return "先にエンドポイント（Base URL）を入力してください";
	if (!model) return "先にモデル名を入力してください";
	if (!apiKey) return "先に API キーを入力してください";
	return null;
}
/** 把探测失败翻成可操作的一句话；原始 message 只在兜底分支透出。 */
function describeFailure(error, controller) {
	if (controller.signal.aborted) return "接続がタイムアウトしました（15 秒間応答なし）：ネットワークの疎通状態やサーバーの状態を確認してください";
	if (isAuthenticationFailure(error)) return "認証に失敗しました（HTTP 401/403）：API キーが正しいか確認してください";
	if (isRateLimitFailure(error)) return "リクエストが制限されたか、利用枠を超えました（HTTP 429）：API アカウントの残高や呼び出し頻度を確認してください";
	const raw = error instanceof Error ? error.message : String(error);
	if (raw.includes("404")) return "エンドポイントのパスまたはモデルが存在しません（HTTP 404）：エンドポイント（通常は /v1 で終わります）とモデル名を確認してください";
	if (raw.includes("ECONNREFUSED") || raw.includes("fetch failed")) return "対象のサーバーに接続できません：アドレスとポートが正しいか、サーバーが稼働しているか確認してください";
	return `接続に失敗しました：${raw}`;
}
async function testAiConnection(fetcher, current, input) {
	const protocol = input.protocol === "anthropic" ? "anthropic" : input.protocol ?? current.protocol;
	const baseUrl = (input.baseUrl !== void 0 ? input.baseUrl : current.baseUrl).trim();
	const model = (input.model !== void 0 ? input.model : current.model).trim();
	const apiKey = (input.apiKey !== void 0 && input.apiKey !== "" ? input.apiKey : current.apiKey).trim();
	const missing = missingField(baseUrl, model, apiKey);
	if (missing !== null) return {
		ok: false,
		message: missing
	};
	const settings = {
		...DEFAULT_AI_SETTINGS,
		protocol,
		baseUrl,
		model,
		apiKey,
		maxTokens: 32,
		timeoutMs: PROBE_TIMEOUT_MS
	};
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
	try {
		const probe = sdkTextStream(settings, {
			system: "",
			messages: [{
				role: "user",
				content: "hi"
			}]
		}, controller.signal, fetcher);
		let reply = "";
		for await (const chunk of probe) {
			if (chunk.refusal) return {
				ok: false,
				message: "モデルがこのテストリクエストへの回答を拒否しました"
			};
			if (!chunk.text) continue;
			reply += chunk.text;
			if (reply.length >= PROBE_MAX_CHARS) break;
		}
		return reply.trim() ? {
			ok: true,
			message: "接続に成功しました！モデルは正常に応答しています。",
			reply: reply.trim()
		} : {
			ok: true,
			message: "接続に成功しました！エンドポイントは正常に応答しました。",
			reply: "（モデルは空白の内容を返しました）"
		};
	} catch (error) {
		return {
			ok: false,
			message: describeFailure(error, controller)
		};
	} finally {
		clearTimeout(timer);
	}
}

//#endregion
//#region src/standalone/ai-provider/create.ts
/**
* 设置页需要的服务商目录：与后端名录同源，前端不再抄一份地址。
* 自定义排第一且没有地址——它的 profile 永远是用户自己填的那份。
*/
const SERVICE_CATALOG = [{
	id: CUSTOM_SERVICE,
	label: "カスタム",
	keyName: "CUSTOM_API_KEY",
	protocol: "openai-compatible"
}, ...BUILTIN_SERVICES];
/**
* 把服务商目录附在设置视图上。
* @param settings - 脱敏设置。
* @returns 设置 + 目录；目录是静态数据，不含任何密钥。
*/
function withCatalog(settings) {
	return {
		...settings,
		services: SERVICE_CATALOG
	};
}
/**
* 保存设置：单飞、先中止在途请求，失败即暂停，等下一次保存成功才恢复。
* @throws 服务已释放、另一次保存正在进行，或存储层校验/落盘失败时。
*/
async function saveSettings(runtime, store, input) {
	if (runtime.disposed) throw new Error("スタンドアロン AI は終了しています。");
	if (runtime.saving) throw new Error("スタンドアロン AI 設定を保存中です。");
	runtime.saving = true;
	runtime.active?.abort();
	try {
		const result = await store.save(input);
		if (!runtime.disposed) runtime.paused = false;
		return result;
	} catch (error) {
		runtime.paused = true;
		throw error;
	} finally {
		runtime.saving = false;
	}
}
/**
* 内置服务的模型清单地址与对话地址不同级（opencode 就是），只有草稿地址命中该家时才用它。
* @param settings - 当前成品配置。
* @param input - 本次请求里用户填的地址。
* @returns 显式清单地址；自定义或地址不符时返回 undefined，交回按 baseUrl 推导。
*/
function discoveryUrl(settings, input) {
	const def = builtinService(settings.service);
	if (!def?.modelsUrl) return void 0;
	const base = (input.baseUrl !== void 0 ? input.baseUrl : settings.baseUrl).trim();
	return sameEndpoint(base, def.baseUrl) ? def.modelsUrl : void 0;
}
function createStandaloneAi(home, logger, dependencies = {}) {
	let store;
	try {
		store = createAiConfig(home);
	} catch {
		logger.error("スタンドアロン AI 設定を安全に読み込めませんでした。");
		throw new Error("スタンドアロン AI 設定を安全に読み込めませんでした。");
	}
	const runtime = {
		store,
		logger,
		fetcher: dependencies.fetch ?? globalThis.fetch.bind(globalThis),
		disposed: false,
		paused: false,
		saving: false,
		active: void 0,
		ready() {
			return !runtime.disposed && !runtime.paused && !runtime.saving && !!store.current().model && !!store.current().baseUrl && !!store.current().apiKey;
		}
	};
	const modelOf = () => store.current().model;
	return {
		currentSelection: () => ({
			provider: PROVIDER,
			model: runtime.ready() ? modelOf() : ""
		}),
		listProviders: () => runtime.ready() ? [{
			id: PROVIDER,
			name: "スタンドアロン AI"
		}] : [],
		listModels: async (provider) => runtime.ready() && provider === PROVIDER ? [{
			id: modelOf(),
			name: modelOf()
		}] : [],
		resolveModelInfo: async (provider = PROVIDER, model = modelOf(), signal) => runtime.ready() && !signal?.aborted && provider === PROVIDER && model === modelOf() ? {
			id: model,
			name: model
		} : void 0,
		stream: createTextStream(runtime),
		getSettings: () => withCatalog(store.publicSettings()),
		saveSettings: async (input) => withCatalog(await saveSettings(runtime, store, input)),
		isReady: () => runtime.ready(),
		balanceAuth: (provider) => {
			const service = provider ?? store.current().service;
			return {
				provider: service,
				apiKey: store.current().keys[serviceKeyName(service)]
			};
		},
		deepseekKey: () => store.current().deepseekApiKey,
		testConnection: (input) => runtime.disposed ? Promise.resolve({
			ok: false,
			message: "サービスは終了しています"
		}) : testAiConnection(runtime.fetcher, store.current(), input),
		discoverModels: (input) => runtime.disposed ? Promise.resolve({
			ok: false,
			code: "input",
			message: "サービスは終了しています"
		}) : discoverModels(runtime.fetcher, store.current(), {
			...input,
			modelsUrl: discoveryUrl(store.current(), input)
		}),
		queryBalance: async () => runtime.disposed ? {
			ok: false,
			provider: "",
			reason: "unsupported"
		} : queryStandaloneBalance(store.current().service, store.current().apiKey),
		dispose() {
			runtime.disposed = true;
			runtime.active?.abort();
		}
	};
}

//#endregion
//#region src/standalone/runtime-state.ts
function writeStandaloneRuntime(home, details) {
	const directory = currentPetDataDir(home);
	mkdirSync(directory, { recursive: true });
	const file = join(directory, "standalone-runtime.json");
	try {
		writePrivateJson(file, {
			name: "dsh-pet-standalone",
			pid: process.pid,
			startedAt: new Date().toISOString(),
			...details
		});
	} catch (error) {
		throw new Error("ペットの実行状態を安全に書き込めませんでした。データディレクトリのアクセス権限を確認してください。", { cause: error });
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		try {
			const current = JSON.parse(readFileSync(file, "utf8"));
			if (current.pid === process.pid && current.token === details.token) unlinkSync(file);
		} catch (error) {
			if (error.code === "ENOENT") return;
			throw new Error("ペットの実行状態のクリーンアップに失敗しました。データディレクトリを確認してください。ほかのプロセスの状態は削除していません。", { cause: error });
		}
	};
}

//#endregion
//#region src/standalone/llm-facade.ts
function createLlmFacade(ai) {
	return {
		listProviders: () => ai.listProviders(),
		listModels: (provider) => ai.listModels(provider),
		resolveModelInfo: (provider, model, signal) => ai.resolveModelInfo(provider, model, signal),
		stream: (request) => ai.stream(request)
	};
}
function createOfflineLlm() {
	return {
		listProviders: () => [],
		listModels: async () => [],
		resolveModelInfo: async () => void 0,
		stream: () => ({ [Symbol.asyncIterator]() {
			return { next: async () => {
				throw new Error("dsh-pet standalone: スタンドアロンモードではモデルが接続されていません（ひとりごと・チャットは利用できません）");
			} };
		} })
	};
}

//#endregion
//#region src/standalone/context.ts
const STANDALONE_PROVIDER = "standalone";
/**
* webServer 替身：插件按前缀注册路由，独立模式的 server 再按同一份数组匹配。
*
* 端口用 getter 读取：服务先监听、端口确定之后才 apply，构造时取值会固定成 0。
*/
function createWebServer(routes, portOf) {
	return {
		get port() {
			return portOf();
		},
		register(spec) {
			routes.push({
				kind: spec.kind,
				path: spec.path,
				handler: spec.handler
			});
			return () => {
				const index = routes.findIndex((route) => route.handler === spec.handler);
				if (index >= 0) routes.splice(index, 1);
			};
		}
	};
}
/**
* Cordis 的 effect 语义：跑一次注册函数并收集它返回的释放函数。
* 单项失败只记录并打日志，不让整个插件起不来。
*/
function createEffectRunner(disposers, failures, logger) {
	return (fn) => {
		try {
			const dispose = fn();
			if (typeof dispose === "function") disposers.push(dispose);
			return dispose;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			failures.push(message);
			logger.error(`初期化処理に失敗しました（スキップ）：${message}`);
			return void 0;
		}
	};
}
/**
* Cordis 的 provide / get 语义：先查注册表，再回落到伪 ctx 自身的属性。
* 独立模式把可选能力直接挂在伪 ctx 上，不回落会把本来就有的能力判成没有。
*/
function createServiceRegistry(services, attrs) {
	return {
		provide(name, value) {
			services.set(name, value);
			return () => {
				if (services.get(name) === value) services.delete(name);
			};
		},
		get(name) {
			const registered = services.get(name);
			if (registered !== void 0) return registered;
			return attrs()[name];
		}
	};
}
function createStandaloneContext(options) {
	const { logger, ai } = options;
	const routes = options.routes ?? [];
	const failures = [];
	/** effect 释放函数，后注册先释放。 */
	const disposers = [];
	/** 通过 provide 挂出去的服务。 */
	const services = new Map();
	let disposed = false;
	const portOf = () => typeof options.port === "function" ? options.port() : options.port;
	const webServer = createWebServer(routes, portOf);
	const context = {
		effect: createEffectRunner(disposers, failures, logger),
		...createServiceRegistry(services, () => context),
		on() {
			return () => {};
		},
		logger,
		webServer,
		connection: { authenticatedUrl: options.authenticatedUrl ?? ((baseUrl) => baseUrl) },
		...ai ? { standaloneAi: {
			isReady: () => ai.isReady(),
			balanceAuth: (provider) => ai.balanceAuth(provider),
			deepseekKey: () => ai.deepseekKey()
		} } : {},
		...options.shutdown ? { shutdownApp: options.shutdown } : {},
		commands: { register: () => () => {} },
		agentDefaultModel: { currentSelection: () => ai?.currentSelection() ?? {
			provider: STANDALONE_PROVIDER,
			model: ""
		} },
		credentials: { resolve: async () => void 0 },
		llm: ai ? createLlmFacade(ai) : createOfflineLlm()
	};
	return {
		ctx: context,
		routes,
		failures,
		async dispose() {
			if (disposed) return;
			disposed = true;
			ai?.dispose();
			for (const dispose of disposers.splice(0).reverse()) try {
				await dispose();
			} catch (error) {
				logger.warn(`解放処理に失敗しました：${error instanceof Error ? error.message : String(error)}`);
			}
		}
	};
}

//#endregion
//#region src/standalone/logger.ts
function createStandaloneLogger(options = {}) {
	if (options.file) return createFileLogger({
		file: options.file,
		base: console,
		debugEnabled: process.env.DSH_PET_LOG_DEBUG === "1"
	});
	const stamp = () => new Date().toISOString().replace("T", " ").slice(0, 19);
	const write = (level, message) => {
		console.log(`[dsh-pet-standalone ${stamp()}] ${level} ${message}`);
	};
	return {
		info: (message) => write("INFO ", message),
		warn: (message) => write("WARN ", message),
		error: (message) => write("ERROR", message),
		debug: (message) => {
			if (process.env.DSH_PET_STANDALONE_DEBUG === "1") write("DEBUG", message);
		}
	};
}

//#endregion
//#region src/standalone/cli.ts
/** 启动独立模式：先起服务拿到端口，再 apply。 */
async function run(logger, options, dataRoot) {
	const home = dshHomeDir();
	const paths = configPathsFor(packageRoot, home, dataRoot);
	if (!existsSync(paths.defaultFile)) {
		logger.error(`パッケージ内の既定設定が見つかりません：${paths.defaultFile}。ソースを直接実行している場合（パッケージルートが src/ として解決される場合）は、ビルド成果物を使用してください：npm run bundle を実行したあと node lib/standalone.js、または npm run standalone を実行します。`);
		process.exitCode = 1;
		return;
	}
	const routes = [];
	let forwardShutdown = () => {};
	const portRef = { value: options.port };
	const ai = createStandaloneAi(home, logger);
	const security = createRequestSecurity();
	const context = createStandaloneContext({
		port: () => portRef.value,
		logger,
		routes,
		ai,
		authenticatedUrl: security.authenticatedUrl,
		shutdown: (reason) => forwardShutdown(reason)
	});
	const server = await listenStandaloneServer({
		routes,
		logger,
		port: options.port,
		security,
		ai,
		status: () => ({
			name: "dsh-pet-standalone",
			pid: process.pid,
			pluginRoot: packageRoot,
			plugin: {
				root: packageRoot,
				version: packageVersion(packageRoot)
			},
			port: portRef.value,
			uptimeSec: Math.round(process.uptime())
		}),
		onShutdown: () => forwardShutdown("POST /shutdown")
	});
	portRef.value = server.port;
	let releaseRuntime;
	try {
		releaseRuntime = writeStandaloneRuntime(home, {
			port: server.port,
			token: security.token,
			settingsUrl: security.authenticatedUrl(`http://127.0.0.1:${server.port}`),
			pluginRoot: packageRoot
		});
	} catch (error) {
		await context.dispose();
		await server.close();
		throw error;
	}
	let shuttingDown = false;
	const shutdown = async (reason) => {
		if (shuttingDown) return;
		shuttingDown = true;
		logger.info(`終了処理中（${reason}）…`);
		try {
			await context.dispose();
		} finally {
			await server.close();
			releaseRuntime();
		}
		logger.info("終了しました。");
	};
	const requestShutdown = (reason) => {
		shutdown(reason).then(() => process.exit(0)).catch((error) => {
			logger.error(`終了処理に失敗しました：${error instanceof Error ? error.message : String(error)}`);
			process.exit(1);
		});
	};
	forwardShutdown = (reason) => requestShutdown(reason);
	process.on("SIGINT", () => requestShutdown("SIGINT"));
	process.on("SIGTERM", () => requestShutdown("SIGTERM"));
	apply(context.ctx);
	let pets = [];
	let merged = {};
	let configSource = paths.userFile;
	try {
		merged = readAllConfig(paths);
		pets = flattenPetList(merged);
		if (!existsSync(paths.userFile)) configSource = `${paths.userFile}（なし → パッケージ内の既定値を使用）`;
	} catch (error) {
		logger.warn(`設定の読み込みに失敗しました（サービスは引き続き動作しますが、関連するエンドポイントではエラーが返されます）：${error instanceof Error ? error.message : String(error)}`);
	}
	/** 余额那一行：显式指定的服务商优先，否则说明跟随谁。 */
	const describeBalance = (configured, chat) => {
		if (configured) return `プロバイダー ${serviceLabel(configured)} を指定して使用します。設定ページの「残高を照会」から取得できます`;
		if (chat === "custom") return "カスタムプロバイダーには残高照会 API がありません。残高を確認するには、プロバイダーを DeepSeek 公式 / opencode Go / commandcode に切り替えてください";
		return `プロバイダー ${serviceLabel(chat)} に従います。設定ページの「残高を照会」から取得できます`;
	};
	const configuredBalance = typeof merged.main?.balanceProvider === "string" ? merged.main.balanceProvider.trim() : "";
	const desktopVisible = pets.filter(isDesktopVisible);
	for (const line of [
		"",
		"===== dsh-pet スタンドアロンモード（DSH 不要）=====",
		`  プラグイン  dsh-pet@${packageVersion(packageRoot)}  ${packageRoot}`,
		`  ルート      http://127.0.0.1:${server.port}${ROUTE_SEGMENT}/`,
		`  データディレクトリ ${dataRoot}${dataRoot === localDataDir(packageRoot) ? "（プログラムディレクトリ）" : "（既定の DSH ディレクトリ）"}`,
		`  設定        ${configSource}`,
		`  ペット      ${describePets(pets)}`,
		desktopVisible.length === 0 ? "  デスクトップウィンドウ 0 匹：透明ウィンドウを表示するには display が desktop または both である必要があります（サービスは動作中です）" : `  デスクトップウィンドウ ${desktopVisible.length} 匹`,
		ai.isReady() ? "  AI          ローカル API は有効です。自動ひとりごとは設定ページのスイッチに従います" : "  AI          未設定または無効のため、モデルへのリクエストは送信しません。右クリックの「AI 設定を開く」からこのマシン上で設定してください",
		"  残高        " + describeBalance(configuredBalance, ai.getSettings().service),
		"  利用不可    セッションの作業状態 / DSH のシステム通知",
		"  終了方法    Ctrl+C、POST /shutdown、またはデスクトップのトレイメニューから「終了」",
		""
	]) logger.info(line);
	if (context.failures.length > 0) logger.warn(`初期化中に ${context.failures.length} 件の失敗がありました（上のログを参照）。ルートは引き続き利用できますが、関連するエンドポイントでは明示的にエラーが返されます`);
}
/** CLI 入口，返回进程退出码。 */
async function main() {
	const parsed = parseArgs(process.argv.slice(2));
	if ("error" in parsed) {
		console.error(`dsh-pet-standalone: ${parsed.error}\n`);
		console.error(USAGE);
		return 2;
	}
	const { options } = parsed;
	if (options.help) {
		console.log(USAGE);
		return 0;
	}
	const home = dshHomeDir();
	const localDataRoot = localDataDir(packageRoot);
	if (options.dataLocation) setLocalDataEnabled(localDataRoot, options.dataLocation === "local");
	const dataRoot = resolveStartupDataDir(home, localDataRoot);
	process.env[DATA_DIR_ENV] = dataRoot;
	process.env[LOCAL_DATA_DIR_ENV] = localDataRoot;
	const logger = createStandaloneLogger({ file: join(dataRoot, "logs.txt") });
	setDefaultLogger(logger);
	if (options.check) return runCheck(logger, dataRoot);
	await run(logger, options, dataRoot);
	return 0;
}
main().then((code) => {
	if (code !== 0) process.exit(code);
}).catch((error) => {
	defaultLog("error", `dsh-pet-standalone: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
	process.exit(1);
});

//#endregion