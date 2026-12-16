/**
 * @file src/features/wordSource/syncEngine.ts
 * 文件职责：词表同步的唯一取数引擎：阈值判断、三类来源（自动/手动/测试）的拒绝语义、严格响应校验、状态与日志落盘。
 * 主要内容：GET {origin}/api/sync/words + Bearer token；响应整体拒绝式校验（形状/枚举/键名/数量上限）；
 * 有界流式读取与超时防灌；实例内 + 落盘两层单飞；429 读 Retry-After 落盘冷却期且冷却内自动路径不重试；
 * 401 绝不自动重试（避免加速触发服务端拉黑）；失败保留旧缓存只更新 lastError；
 * 每次请求带配置身份（地址 + 令牌 + 总开关）：返回时复核当前身份，在途切换后旧配置的迟到成功/失败一律丢弃，
 * 只释放本次请求自己的锁，不覆盖新配置的缓存、验证或 401 状态；同一身份共享一条在途请求，不同身份可另起一条；
 * 单飞资格只保留到状态结算完成，日志与广播再慢也不让切回原配置后的新调用复用旧结果（清理按 runId 核对归属）；
 * 加锁、结算、解锁的状态读改写走同一条串行队列（网络请求仍可并行），结算前在队列内重读最新状态与当前身份，
 * 读取失败时不落盘、不拿过期快照覆盖别人的新状态；日志读写移到状态提交之外，慢或失败都不会让旧结论晚落盘；
 * 告警只记录错误类型，绝不输出可能夹带地址或响应片段的错误消息。
 * 成功时词表与验证状态经同一个 writeSnapshot 端口一次写入，绝不留下「B 的词表 + A 的验证」这种半套快照。
 * 模块边界：网络、存储、广播与随机源全部由端口注入；本文件不触碰浏览器 API，可在测试中全量模拟。
 */
import {setOwnProperty} from '@/src/core/config/model/clone';
import {normalizeWordSourceApiUrl, WORD_SOURCE_STATES, WORD_SOURCE_SYNC_PATH} from '@/src/core/config/wordSource';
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

/** 一次请求绑定的配置身份：地址、令牌或总开关任一在途变化，迟到的响应就不再属于当前配置。 */
interface WordSourceRequestIdentity {
    origin: string;
    token: string;
    enabled: boolean;
}

/** 网络请求阶段的结果描述：先取数、后结算，保证成功与失败都只在同一处决定是否允许落盘。 */
type WordSourceAttempt =
    | {kind: 'ok'; words: Map<string, number>; durationMs: number}
    | {kind: 'failed'; errorCode: WordSourceErrorCode; status?: number; durationMs: number; retryAfterMs?: number};

/** 一次结算的产出：状态已在串行区内落盘；日志与广播由调用方在队列外补做，避免日志慢读拖住状态提交。 */
interface WordSourceCommit {
    outcome: WordSourceOutcome;
    log?: WordSourceLogEntry;
    broadcast: boolean;
}

/** 单飞表条目：runId 用于结算清理时核对归属，结算完成即移除，日志与广播不再占用单飞资格。 */
interface WordSourceInFlight {
    runId: string;
    promise: Promise<WordSourceOutcome>;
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
    // 严格 HTTPS 口径：遗留 http 配置归一化为空 origin，自动路径直接静止。
    const origin = normalizeWordSourceApiUrl(settings.apiUrl);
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

/** 请求身份一致才允许落盘：地址、令牌、总开关任一变化都说明响应属于旧口径。 */
function sameRequestIdentity(left: WordSourceRequestIdentity, right: WordSourceRequestIdentity): boolean {
    return left.origin === right.origin && left.token === right.token && left.enabled === right.enabled;
}

/**
 * 落盘锁是否属于当前配置：记录了身份的锁只在地址与令牌都一致时才算「同配置在途」；
 * 升级前的旧记录没有身份字段，按一致处理，避免升级瞬间重复取数。
 */
function lockHeldForConfig(state: WordSourceStateRecord, identity: WordSourceRequestIdentity): boolean {
    if (state.lastRequestHost === undefined) return true;
    return state.lastRequestHost === identity.origin
        && state.lastRequestTokenFingerprint === fingerprintToken(identity.token);
}

/** 清空单飞锁；锁上的配置身份字段只在锁有效时才有意义，一并移除。 */
function withoutLock(state: WordSourceStateRecord): WordSourceStateRecord {
    const next = {...state, lastRequestStartedAt: 0, lastRequestRunId: ''};
    delete next.lastRequestHost;
    delete next.lastRequestTokenFingerprint;
    return next;
}

export function createWordSourceSync(ports: WordSourceSyncPorts) {
    /**
     * 同一份配置只共享一次在途请求；不同配置可以并行，谁先结算谁按当前配置复核落盘。
     * 条目只活到状态结算完成：日志与广播在结算后补做，不再让后来的调用复用已结算的旧结果。
     */
    const inFlight = new Map<string, WordSourceInFlight>();
    /** 状态读改写串行链：加锁、结算、解锁互不交错；网络请求在队列外并行。 */
    let stateQueue: Promise<void> = Promise.resolve();
    /** 日志是独立旁路但仍是读改写：单独排队避免并行配置同步互相覆盖环形缓冲。 */
    let logQueue: Promise<void> = Promise.resolve();

    const loadState = async (): Promise<WordSourceStateRecord> => parseWordSourceStateRecord(await ports.readState());

    /**
     * 串行执行状态读改写。前一个任务无论成败都会释放队列，队首异常不会卡死后续请求；
     * 队列内任务只做存储读写与身份比较，绝不读日志、发请求或广播。
     */
    function withStateLock<T>(task: () => Promise<T>): Promise<T> {
        const previous = stateQueue;
        let release!: () => void;
        stateQueue = new Promise<void>(resolve => {release = resolve;});
        return previous.then(task).finally(() => {release();});
    }

    /** 当前配置身份：地址与令牌决定数据属于谁，总开关决定自动/手动路径是否还该把结果落盘。 */
    async function readIdentity(): Promise<WordSourceRequestIdentity> {
        const settings = await ports.settings();
        return {
            origin: normalizeWordSourceApiUrl(settings.apiUrl),
            token: (await ports.token()).trim(),
            enabled: settings.enabled,
        };
    }

    /** 与身份绑定的单飞键：换地址/令牌/总开关后可以另起一条，不必等旧请求超时。 */
    function requestKey(identity: WordSourceRequestIdentity): string {
        return `${identity.origin}\u0000${identity.enabled ? '1' : '0'}\u0000${identity.token}`;
    }

    /** 告警只记录错误类型：错误消息可能夹带地址或响应片段，绝不能进告警。 */
    function errorKind(error: unknown): string {
        return error instanceof Error ? error.name : typeof error;
    }

    /** 日志是旁路：排队保全环形缓冲，读写慢或失败都不拖住同步结果、广播与解锁。 */
    function appendLog(entry: WordSourceLogEntry): void {
        logQueue = logQueue.then(async () => {
            try {
                await ports.writeLog(appendWordSourceLogEntry(await ports.readLog(), entry));
            } catch (error) {
                ports.warn(`[FluentRead] 词源同步日志读写失败（${errorKind(error)}）`);
            }
        });
        // 队列只串行化读改写；即使告警端口自身异常，也不能卡住后续日志。
        logQueue = logQueue.then(() => undefined, () => undefined);
    }

    /** 结算写失败时按已读到的状态补一次解锁；状态已归别的请求时保持不动。 */
    async function forceReleaseLock(state: WordSourceStateRecord, runId: string): Promise<void> {
        if (state.lastRequestRunId !== runId) return;
        try {
            await ports.writeState(withoutLock(state));
        } catch (error) {
            ports.warn(`[FluentRead] 词源同步锁释放失败（${errorKind(error)}）`);
        }
    }

    /** 入队写锁：状态在队列内重读，锁不会把旧快照里的结论带回去。 */
    function acquireLock(identity: WordSourceRequestIdentity, runId: string, startedAt: number): Promise<boolean> {
        return withStateLock(async () => {
            try {
                const state = await loadState();
                await ports.writeState({
                    ...state,
                    lastRequestStartedAt: startedAt,
                    lastRequestRunId: runId,
                    lastRequestHost: identity.origin,
                    lastRequestTokenFingerprint: fingerprintToken(identity.token),
                });
                return true;
            } catch (error) {
                ports.warn(`[FluentRead] 词源同步锁写入失败（${errorKind(error)}）`);
                return false;
            }
        });
    }

    /** 旧配置的迟到结论不写任何字段；按当前配置给出「重新发起一次会得到什么」的拒绝原因。 */
    function supersededOutcome(source: WordSourceRequestSource, identity: WordSourceRequestIdentity): WordSourceOutcome {
        if (!identity.origin || !identity.token) return {kind: 'skipped', reason: 'unconfigured'};
        if (!identity.enabled && source !== 'test') return {kind: 'skipped', reason: 'disabled'};
        return {kind: 'skipped', reason: 'host-unverified'};
    }

    /**
     * 在串行区内结算：先重读最新状态，再复核当前身份，最后写入。
     * 读状态放在身份复核之前：读取被挂起期间的切换，恢复后在落盘前仍能看到。
     * 读不到状态就不写任何字段，绝不用过期快照覆盖别人的新状态；日志与广播由调用方在队列外补做。
     */
    function commitAttempt(source: WordSourceRequestSource, identity: WordSourceRequestIdentity,
        runId: string, attempt: WordSourceAttempt): Promise<WordSourceCommit> {
        return withStateLock(async () => {
            let state: WordSourceStateRecord;
            try {
                state = await loadState();
            } catch (error) {
                ports.warn(`[FluentRead] 词源同步状态读取失败（${errorKind(error)}）`);
                return {outcome: {kind: 'failed', errorCode: 'network'}, broadcast: false};
            }
            const current = await readIdentity();
            if (!sameRequestIdentity(identity, current)) {
                // 在途切换地址/令牌/总开关：迟到的成功或失败都不落盘，只清自己的锁。
                await forceReleaseLock(state, runId);
                return {outcome: supersededOutcome(source, current), broadcast: false};
            }
            // 只清本请求的锁；盘上锁已归别的请求时原样保留，避免把别人的在途标记抹掉。
            const base = state.lastRequestRunId === runId ? withoutLock(state) : state;
            const now = ports.now();
            if (attempt.kind === 'ok') {
                const wordRecord: Record<string, number> = {};
                for (const [name, stateValue] of attempt.words) setOwnProperty(wordRecord, name, stateValue);
                const next: WordSourceStateRecord = {
                    ...base,
                    lastSuccessAt: now,
                    ...(source === 'auto' ? {} : {lastManualAt: now}),
                    verifiedHost: identity.origin,
                    tokenFingerprint: fingerprintToken(identity.token),
                    lastErrorCode: undefined,
                    lastErrorStatus: undefined,
                    lastErrorAt: undefined,
                    cooldownUntil: undefined,
                };
                try {
                    // 词表与验证状态同一次写入：任一部分失败都不会把新词表留在旧验证下。
                    await ports.writeSnapshot({fetchedAt: now, words: wordRecord}, next);
                } catch (error) {
                    ports.warn(`[FluentRead] 词源快照写入失败（${errorKind(error)}）`);
                    // 快照没写成时盘上还留着本请求的锁：按 runId 条件释放，别让失败把新配置挡在窗口外。
                    await forceReleaseLock(state, runId);
                    return {outcome: {kind: 'failed', errorCode: 'network'}, broadcast: false};
                }
                return {
                    outcome: {kind: 'ok', wordCount: attempt.words.size},
                    log: {time: now, source, ok: true, host: identity.origin, durationMs: attempt.durationMs, wordCount: attempt.words.size},
                    broadcast: true,
                };
            }
            let cooldownUntil: number | undefined;
            if (attempt.errorCode === 'rate-limit') {
                // 缺省冷却 30 分钟；带 Retry-After 时夹取到 [60s, 24h]；一次写入，避免中间窗口被别的配置读走。
                const cooldownMs = attempt.retryAfterMs === undefined
                    ? WORD_SOURCE_DEFAULT_COOLDOWN_MS
                    : Math.min(Math.max(attempt.retryAfterMs, 60_000), 24 * 60 * 60 * 1000);
                cooldownUntil = now + cooldownMs;
            }
            const next: WordSourceStateRecord = {
                ...base,
                lastErrorCode: attempt.errorCode,
                lastErrorStatus: attempt.status,
                lastErrorAt: now,
                ...(cooldownUntil !== undefined ? {cooldownUntil} : {}),
            };
            try {
                await ports.writeState(next);
            } catch (error) {
                ports.warn(`[FluentRead] 词源同步状态写入失败（${errorKind(error)}）`);
                // 失败状态短暂写不进时补一次解锁，让用户能立即重试而不是被旧锁拦 3 分钟。
                await forceReleaseLock(state, runId);
            }
            return {
                outcome: {kind: 'failed', errorCode: attempt.errorCode,
                    ...(attempt.status !== undefined ? {status: attempt.status} : {}),
                    ...(cooldownUntil !== undefined ? {nextAt: cooldownUntil} : {})},
                log: {time: now, source, ok: false, ...(attempt.status !== undefined ? {status: attempt.status} : {}),
                    errorCode: attempt.errorCode, host: identity.origin, durationMs: attempt.durationMs},
                broadcast: false,
            };
        });
    }

    /** 发请求并把所有失败收敛成描述对象：不写状态、不读日志，让结算点只有一处、异常不会二次结算。 */
    async function performRequest(identity: WordSourceRequestIdentity, startedAt: number): Promise<WordSourceAttempt> {
        const elapsed = (): number => ports.now() - startedAt;
        try {
            const response = await ports.fetch(identity.origin + WORD_SOURCE_SYNC_PATH, {
                method: 'GET',
                credentials: 'omit',
                redirect: 'error',
                cache: 'no-store',
                referrerPolicy: 'no-referrer',
                headers: {Accept: 'application/json', Authorization: `Bearer ${identity.token}`},
                signal: AbortSignal.timeout(WORD_SOURCE_DOWNLOAD_TIMEOUT_MS),
            });
            if (!response.ok || response.redirected) {
                const status = response.status;
                try { await response.body?.cancel(); } catch { /* 非成功响应的读取流取消也允许失败 */ }
                if (status === 401) return {kind: 'failed', errorCode: 'auth', status, durationMs: elapsed()};
                if (status === 429) {
                    const retryAfter = Number(response.headers.get('retry-after'));
                    return {
                        kind: 'failed', errorCode: 'rate-limit', status, durationMs: elapsed(),
                        ...(Number.isFinite(retryAfter) && retryAfter > 0 ? {retryAfterMs: retryAfter * 1000} : {}),
                    };
                }
                return {kind: 'failed', errorCode: 'network', status, durationMs: elapsed()};
            }
            const text = await readBoundedBody(response);
            if (text === null) return {kind: 'failed', errorCode: 'network', status: response.status, durationMs: elapsed()};
            let payload: unknown;
            try {
                payload = JSON.parse(text);
            } catch {
                return {kind: 'failed', errorCode: 'parse', status: response.status, durationMs: elapsed()};
            }
            try {
                return {kind: 'ok', words: validateWordSourceResponse(payload), durationMs: elapsed()};
            } catch (error) {
                // validateWordSourceResponse 的整体拒绝契约：只抛 WordSourceValidationError。
                const validationError = error as WordSourceValidationError;
                return {kind: 'failed', errorCode: validationError.errorCode, status: response.status, durationMs: elapsed()};
            }
        } catch (error) {
            const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
            return {kind: 'failed', errorCode: timedOut ? 'timeout' : 'network', durationMs: elapsed()};
        }
    }

    async function runRequest(source: WordSourceRequestSource, identity: WordSourceRequestIdentity,
        runId: string, releaseInFlight: () => void): Promise<WordSourceOutcome> {
        const startedAt = ports.now();
        let commit: WordSourceCommit;
        try {
            // 锁写不进存储就不发请求：否则重启后无法判定上次请求是否仍在途，可能重复取数。
            if (!await acquireLock(identity, runId, startedAt)) return {kind: 'failed', errorCode: 'network'};
            const attempt = await performRequest(identity, startedAt);
            commit = await commitAttempt(source, identity, runId, attempt);
            // 状态结算完成的这一刻就交还单飞资格：日志与广播再慢，同配置的新调用也要重新取数。
            releaseInFlight();
        } finally {
            // 早退或异常同样要交还；释放按请求归属判断，重复调用是幂等空操作，不会误删新请求。
            releaseInFlight();
        }
        // 状态已串行提交；日志与广播在队列外补做，任何异常都只告警，不改写同步结论。
        if (commit.log) appendLog(commit.log);
        if (commit.broadcast) {
            try { await ports.broadcastChanged(); } catch { /* 广播失败不影响同步结果，页面还有 storage.onChanged 兜底 */ }
        }
        return commit.outcome;
    }

    async function runSync(source: WordSourceRequestSource): Promise<WordSourceOutcome> {
        const now = ports.now();
        const identity = await readIdentity();
        if (!identity.origin || !identity.token) return {kind: 'skipped', reason: 'unconfigured'};
        const state = await loadState();
        if (source !== 'test') {
            // 总开关关闭即静止：手动刷新同样不发请求；测试连接豁免，便于配置前先试连。
            if (!identity.enabled) return {kind: 'skipped', reason: 'disabled'};
            if (state.verifiedHost !== identity.origin || state.tokenFingerprint !== fingerprintToken(identity.token)) {
                return {kind: 'skipped', reason: 'host-unverified'};
            }
            if (state.cooldownUntil !== undefined && state.cooldownUntil > now) {
                return {kind: 'skipped', reason: 'cooldown', nextAt: state.cooldownUntil};
            }
            if (source === 'manual' && state.lastSuccessAt > 0 && now - state.lastSuccessAt < WORD_SOURCE_MANUAL_INTERVAL_MS) {
                return {kind: 'skipped', reason: 'too-soon', nextAt: state.lastSuccessAt + WORD_SOURCE_MANUAL_INTERVAL_MS};
            }
        }
        // 落盘锁只拦同一份配置：旧配置的在途请求不让新配置白等一个超时窗口。
        const locked = state.lastRequestStartedAt > 0 && now - state.lastRequestStartedAt < WORD_SOURCE_LOCK_WINDOW_MS;
        if (locked && lockHeldForConfig(state, identity)) return {kind: 'skipped', reason: 'in-flight'};
        const key = requestKey(identity);
        const pending = inFlight.get(key);
        if (pending) return pending.promise;
        const runId = ports.randomId();
        const request = runRequest(source, identity, runId, () => {
            // 只清理自己的条目：期间若新请求已登记同一个 key，旧请求的收尾不能把它删掉。
            if (inFlight.get(key)?.runId === runId) inFlight.delete(key);
        });
        inFlight.set(key, {runId, promise: request});
        return request;
    }

    return {runSync, inFlightBusy: () => inFlight.size > 0};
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
