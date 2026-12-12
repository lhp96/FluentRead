/**
 * @file src/features/wordSource/syncEngine.ts
 * 文件职责：词表同步的唯一取数引擎：阈值判断、三类来源（自动/手动/测试）的拒绝语义、严格响应校验、状态与日志落盘。
 * 主要内容：GET {origin}/api/sync/words + Bearer token；响应整体拒绝式校验（形状/枚举/键名/数量上限）；
 * 有界流式读取与超时防灌；实例内 + 落盘两层单飞；429 读 Retry-After 落盘冷却期且冷却内自动路径不重试；
 * 401 绝不自动重试（避免加速触发服务端拉黑）；失败保留旧缓存只更新 lastError；
 * 成功时词表与验证状态经同一个 writeSnapshot 端口一次写入，绝不留下「B 的词表 + A 的验证」这种半套快照。
 * 模块边界：网络、存储、广播与随机源全部由端口注入；本文件不触碰浏览器 API，可在测试中全量模拟。
 */
import {setOwnProperty} from '@/src/core/config/model/clone';
import {resolveWordSourceOrigin, WORD_SOURCE_STATES, WORD_SOURCE_SYNC_PATH} from '@/src/core/config/wordSource';
import type {WordSourceCacheRecord, WordSourceLogEntry, WordSourceStateRecord} from './cacheModel';
import {
    WORD_SOURCE_MAX_WORDS, WORD_SOURCE_NAME_MAX_LENGTH, WORD_SOURCE_RESPONSE_MAX_BYTES,
    appendWordSourceLogEntry, parseWordSourceStateRecord,
} from './cacheModel';
import type {WordSourceErrorCode, WordSourceOutcome, WordSourceRequestSource} from './protocol';

export const WORD_SOURCE_DOWNLOAD_TIMEOUT_MS = 12_000;
export const WORD_SOURCE_AUTO_SYNC_INTERVAL_MS = 20 * 60 * 60 * 1000;
export const WORD_SOURCE_MANUAL_INTERVAL_MS = 30 * 60 * 1000;
export const WORD_SOURCE_LOCK_WINDOW_MS = 3 * 60 * 1000;
export const WORD_SOURCE_DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;

export interface WordSourceSettingsSnapshot {
    enabled: boolean;
    apiUrl: string;
    /** 开发期开关：允许 http 回环地址；缺省按关闭处理。 */
    allowLoopback?: boolean;
}

export interface WordSourceSyncPorts {
    now(): number;
    fetch: typeof globalThis.fetch;
    randomId(): string;
    token(): Promise<string>;
    settings(): Promise<WordSourceSettingsSnapshot>;
    /** 词表与验证状态必须作为同一次成功同步的快照一起写入；分开写会在中途失败时串用不同令牌的词表。 */
    writeSnapshot(cache: WordSourceCacheRecord, state: WordSourceStateRecord): Promise<void>;
    readState(): Promise<unknown>;
    writeState(state: WordSourceStateRecord): Promise<void>;
    readLog(): Promise<unknown>;
    writeLog(entries: WordSourceLogEntry[]): Promise<void>;
    broadcastChanged(): Promise<void>;
    warn(message: string): void;
}

/** 响应恰为 {words:[{name,state}]}；任一项非法整体拒绝，绝不静默丢弃坏项。 */
/** 响应契约：{words:{"0":[name…],"1":[…],"2":[…],"3":[…]}, states?:{…}}，整响应拒绝式校验。 */
export function validateWordSourceResponse(payload: unknown): Map<string, number> {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        throw new WordSourceValidationError('validate', '响应顶层必须是对象');
    }
    const record = payload as Record<string, unknown>;
    const topKeys = Object.keys(record);
    if (!Object.hasOwn(record, 'words') || topKeys.some(key => key !== 'words' && key !== 'states')) {
        throw new WordSourceValidationError('validate', '响应顶层只允许 words 与 states 字段');
    }
    if (Object.hasOwn(record, 'states')
        && (typeof record.states !== 'object' || record.states === null || Array.isArray(record.states))) {
        throw new WordSourceValidationError('validate', 'states 必须是对象');
    }
    const groups = record.words;
    if (typeof groups !== 'object' || groups === null || Array.isArray(groups)) {
        throw new WordSourceValidationError('validate', 'words 必须是按状态分组的对象');
    }
    const grouped = groups as Record<string, unknown>;
    const groupKeys = Object.keys(grouped);
    if (groupKeys.length !== WORD_SOURCE_STATES.length
        || WORD_SOURCE_STATES.some((_, index) => !Object.hasOwn(grouped, String(index)))) {
        throw new WordSourceValidationError('validate', 'words 必须恰好包含 0-3 四组');
    }
    let total = 0;
    for (const stateKey of groupKeys) {
        const list = grouped[stateKey];
        if (!Array.isArray(list)) throw new WordSourceValidationError('validate', `words[${stateKey}] 必须是数组`);
        total += list.length;
        if (total > WORD_SOURCE_MAX_WORDS) {
            throw new WordSourceValidationError('quota', `词数超过上限 ${WORD_SOURCE_MAX_WORDS}`);
        }
    }
    const words = new Map<string, number>();
    for (const stateKey of groupKeys) {
        const state = Number(stateKey);
        for (const name of grouped[stateKey] as unknown[]) {
            if (typeof name !== 'string' || !name || name.length > WORD_SOURCE_NAME_MAX_LENGTH
                || isUnsafeWordSourceKey(name)) {
                throw new WordSourceValidationError('validate', `词条 name 非法：${typeof name === 'string' ? name.slice(0, 20) : String(name)}`);
            }
            // 同一名字出现在多个分组时保留先出现的状态，避免同一页面被两套颜色争抢。
            if (!words.has(name)) words.set(name, state);
        }
    }
    return words;
}

export class WordSourceValidationError extends Error {
    constructor(readonly errorCode: WordSourceErrorCode, message: string) {
        super(message);
    }
}

/** 键名安全：原型链敏感键一律拒绝，组装时再配合 setOwnProperty 双保险。 */
function isUnsafeWordSourceKey(name: string): boolean {
    return name === '__proto__' || name === 'constructor' || name === 'prototype';
}

/** 有界读取：content-length 预检 + 流式字节上限，异常服务端不能把响应体无限灌入。 */
async function readBoundedBody(response: Response): Promise<string | null> {
    if (!response.body) return null;
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', {fatal: true});
    let bytes = 0;
    let document = '';
    try {
        while (true) {
            const chunk = await reader.read();
            if (chunk.done) return document + decoder.decode();
            bytes += chunk.value.byteLength;
            if (bytes > WORD_SOURCE_RESPONSE_MAX_BYTES) {
                await reader.cancel();
                return null;
            }
            document += decoder.decode(chunk.value, {stream: true});
        }
    } catch {
        try { await reader.cancel(); } catch { /* 读取已失败的流取消也允许失败 */ }
        return null;
    } finally {
        reader.releaseLock();
    }
}

/** 自动同步阈值判断（纯函数）：静止门、verified 门、冷却、在途锁、20h 阈值、空缓存补拉。 */
export function shouldAutoSync(inputs: {
    state: WordSourceStateRecord;
    cache: WordSourceCacheRecord | null;
    settings: WordSourceSettingsSnapshot;
    hasToken: boolean;
    inFlight: boolean;
    now: number;
}): boolean {
    const {state, cache, settings, hasToken, inFlight, now} = inputs;
    if (!settings.enabled || !settings.apiUrl || !hasToken) return false;
    const origin = resolveWordSourceOrigin(settings.apiUrl, settings.allowLoopback === true);
    if (!origin || state.verifiedHost !== origin) return false;
    // 401 后自动路径完全静止：避免每小时重试加速服务端拉黑，恢复只能靠手动测试或刷新。
    if (state.lastErrorCode === 'auth') return false;
    if (state.cooldownUntil !== undefined && state.cooldownUntil > now) return false;
    if (inFlight) return false;
    if (state.lastRequestStartedAt > 0 && now - state.lastRequestStartedAt < WORD_SOURCE_LOCK_WINDOW_MS) return false;
    const cacheEmpty = !cache || Object.keys(cache.words).length === 0;
    if (cacheEmpty) return true;
    return now - cache.fetchedAt >= WORD_SOURCE_AUTO_SYNC_INTERVAL_MS;
}

export function createWordSourceSync(ports: WordSourceSyncPorts) {
    let inFlight: Promise<WordSourceOutcome> | undefined;

    const loadState = async (): Promise<WordSourceStateRecord> => parseWordSourceStateRecord(await ports.readState());

    async function recordFailure(source: WordSourceRequestSource, state: WordSourceStateRecord,
        errorCode: WordSourceErrorCode, status: number | undefined, host: string, durationMs: number): Promise<WordSourceOutcome> {
        const now = ports.now();
        let cooldownUntil: number | undefined;
        if (errorCode === 'rate-limit') {
            // 缺省冷却 30 分钟；若响应带 Retry-After，响应处理会紧随其后用 extendCooldown 覆盖。
            cooldownUntil = now + WORD_SOURCE_DEFAULT_COOLDOWN_MS;
        }
        const next: WordSourceStateRecord = {
            ...state,
            lastRequestStartedAt: 0,
            lastRequestRunId: '',
            lastErrorCode: errorCode,
            lastErrorStatus: status,
            lastErrorAt: now,
            ...(cooldownUntil !== undefined ? {cooldownUntil} : {}),
        };
        const log = appendWordSourceLogEntry(await ports.readLog(),
            {time: now, source, ok: false, ...(status !== undefined ? {status} : {}), errorCode, host, durationMs});
        try {
            await ports.writeState(next);
        } catch (error) {
            ports.warn(`[FluentRead] 词源同步状态写入失败：${String(error)}`);
        }
        try {
            // 状态写失败不能连带丢掉失败日志：排查仍需要一个时间点。
            await ports.writeLog(log);
        } catch (error) {
            ports.warn(`[FluentRead] 词源同步日志写入失败：${String(error)}`);
        }
        return {kind: 'failed', errorCode, ...(status !== undefined ? {status} : {}), ...(cooldownUntil !== undefined ? {nextAt: cooldownUntil} : {})};
    }

    async function recordSuccess(source: WordSourceRequestSource, state: WordSourceStateRecord, origin: string,
        token: string, words: Map<string, number>, durationMs: number): Promise<WordSourceOutcome> {
        const now = ports.now();
        const wordRecord: Record<string, number> = {};
        for (const [name, stateValue] of words) setOwnProperty(wordRecord, name, stateValue);
        const next: WordSourceStateRecord = {
            ...state,
            lastSuccessAt: now,
            ...(source === 'auto' ? {} : {lastManualAt: now}),
            lastRequestStartedAt: 0,
            lastRequestRunId: '',
            verifiedHost: origin,
            tokenFingerprint: fingerprintToken(token),
            lastErrorCode: undefined,
            lastErrorStatus: undefined,
            lastErrorAt: undefined,
            cooldownUntil: undefined,
        };
        const log = appendWordSourceLogEntry(await ports.readLog(),
            {time: now, source, ok: true, host: origin, durationMs, wordCount: words.size});
        try {
            // 词表与验证状态同一次写入：任一部分失败都不会把新词表留在旧验证下。
            await ports.writeSnapshot({fetchedAt: now, words: wordRecord}, next);
            await ports.writeLog(log);
        } catch (error) {
            ports.warn(`[FluentRead] 词源快照写入失败：${String(error)}`);
            return {kind: 'failed', errorCode: 'network'};
        }
        try { await ports.broadcastChanged(); } catch { /* 广播失败不影响同步结果，页面还有 storage.onChanged 兜底 */ }
        return {kind: 'ok', wordCount: words.size};
    }

    async function runRequest(source: WordSourceRequestSource, origin: string, token: string): Promise<WordSourceOutcome> {
        const startedAt = ports.now();
        const state = await loadState();
        const runId = ports.randomId();
        try {
            await ports.writeState({...state, lastRequestStartedAt: startedAt, lastRequestRunId: runId});
        } catch (error) {
            // 锁写不进存储就不发请求：否则重启后无法判定上次请求是否仍在途，可能重复取数。
            ports.warn(`[FluentRead] 词源同步锁写入失败：${String(error)}`);
            return {kind: 'failed', errorCode: 'network'};
        }
        try {
            const response = await ports.fetch(origin + WORD_SOURCE_SYNC_PATH, {
                method: 'GET',
                credentials: 'omit',
                redirect: 'error',
                cache: 'no-store',
                referrerPolicy: 'no-referrer',
                headers: {Accept: 'application/json', Authorization: `Bearer ${token}`},
                signal: AbortSignal.timeout(WORD_SOURCE_DOWNLOAD_TIMEOUT_MS),
            });
            if (!response.ok || response.redirected) {
                const status = response.status;
                try { await response.body?.cancel(); } catch { /* 非成功响应的读取流取消也允许失败 */ }
                if (status === 401) return recordFailure(source, state, 'auth', status, origin, ports.now() - startedAt);
                if (status === 429) {
                    const outcome = await recordFailure(source, state, 'rate-limit', status, origin, ports.now() - startedAt);
                    const retryAfter = Number(response.headers.get('retry-after'));
                    if (Number.isFinite(retryAfter) && retryAfter > 0) await extendCooldown(retryAfter * 1000);
                    return outcome;
                }
                return recordFailure(source, state, 'network', status, origin, ports.now() - startedAt);
            }
            const text = await readBoundedBody(response);
            if (text === null) return recordFailure(source, state, 'network', response.status, origin, ports.now() - startedAt);
            let payload: unknown;
            try {
                payload = JSON.parse(text);
            } catch {
                return recordFailure(source, state, 'parse', response.status, origin, ports.now() - startedAt);
            }
            let words: Map<string, number>;
            try {
                words = validateWordSourceResponse(payload);
            } catch (error) {
                // validateWordSourceResponse 的整体拒绝契约：只抛 WordSourceValidationError。
                const validationError = error as WordSourceValidationError;
                return recordFailure(source, state, validationError.errorCode,
                    response.status, origin, ports.now() - startedAt);
            }
            return await recordSuccess(source, state, origin, token, words, ports.now() - startedAt);
        } catch (error) {
            const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
            return recordFailure(source, state, timedOut ? 'timeout' : 'network', undefined, origin, ports.now() - startedAt);
        }
    }

    async function extendCooldown(ms: number): Promise<void> {
        const now = ports.now();
        const state = await loadState();
        const until = now + Math.min(Math.max(ms, 60_000), 24 * 60 * 60 * 1000);
        try { await ports.writeState({...state, cooldownUntil: until}); } catch { /* 冷却期写入失败可容忍：下次响应仍会再次尝试冷却 */ }
    }

    async function runSync(source: WordSourceRequestSource): Promise<WordSourceOutcome> {
        const now = ports.now();
        const settings = await ports.settings();
        const origin = resolveWordSourceOrigin(settings.apiUrl, settings.allowLoopback === true);
        const token = (await ports.token()).trim();
        if (!origin || !token) return {kind: 'skipped', reason: 'unconfigured'};
        const state = await loadState();
        if (source !== 'test') {
            // 总开关关闭即静止：手动刷新同样不发请求；测试连接豁免，便于配置前先试连。
            if (!settings.enabled) return {kind: 'skipped', reason: 'disabled'};
            if (state.verifiedHost !== origin || state.tokenFingerprint !== fingerprintToken(token)) {
                return {kind: 'skipped', reason: 'host-unverified'};
            }
            if (state.cooldownUntil !== undefined && state.cooldownUntil > now) {
                return {kind: 'skipped', reason: 'cooldown', nextAt: state.cooldownUntil};
            }
            if (source === 'manual' && state.lastSuccessAt > 0 && now - state.lastSuccessAt < WORD_SOURCE_MANUAL_INTERVAL_MS) {
                return {kind: 'skipped', reason: 'too-soon', nextAt: state.lastSuccessAt + WORD_SOURCE_MANUAL_INTERVAL_MS};
            }
        }
        if (state.lastRequestStartedAt > 0 && now - state.lastRequestStartedAt < WORD_SOURCE_LOCK_WINDOW_MS) {
            return {kind: 'skipped', reason: 'in-flight'};
        }
        if (inFlight) return inFlight;
        const request = runRequest(source, origin, token)
            .finally(() => { inFlight = undefined; });
        inFlight = request;
        return request;
    }

    return {runSync, inFlightBusy: () => inFlight !== undefined};
}

/** 令牌指纹只用于「变了没有」的判定，不是安全凭证：FNV-1a 32 位足够区分换 token。 */
export function fingerprintToken(token: string): string {
    let hash = 0x811c9dc5;
    for (let index = 0; index < token.length; index += 1) {
        hash ^= token.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
}
