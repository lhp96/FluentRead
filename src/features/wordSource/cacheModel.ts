/**
 * @file src/features/wordSource/cacheModel.ts
 * 文件职责：定义生词高亮（词源同步）在 chrome.storage.local 的缓存、同步状态与请求日志三份记录的形状、默认值与纯转换。
 * 主要内容：缓存 {fetchedAt, words}；状态 {lastSuccessAt, lastManualAt, 单飞锁(含在途配置身份), verifiedHost, lastError, cooldownUntil}；
 * 请求日志环形缓冲（保留最近 100 条，字段白名单：枚举短码 + 统计数字 + host，绝不携带 token/完整 URL/响应体）。
 * 模块边界：core 级纯函数，不读写存储、不发起请求；持久化由后台运行时的端口注入完成。
 */
import type {WordSourceErrorCode, WordSourceRequestSource} from './protocol';

export const WORD_SOURCE_CACHE_KEY = 'fluentread:word-source-cache-v1';
export const WORD_SOURCE_STATE_KEY = 'fluentread:word-source-state-v1';
export const WORD_SOURCE_LOG_KEY = 'fluentread:word-source-request-log-v1';

export const WORD_SOURCE_LOG_MAX_ENTRIES = 100;
export const WORD_SOURCE_MAX_WORDS = 50_000;
export const WORD_SOURCE_NAME_MAX_LENGTH = 120;
/** 词表全量约 2000 词（≈100KB），上限留出数量级余量；流式读取按此截断，异常服务端不能把响应体灌满。 */
export const WORD_SOURCE_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;

export interface WordSourceCacheRecord {
    fetchedAt: number;
    /** 词 → 词源状态（0=pass 1=fuzzy 2=no 3=mastered）；键来自已校验的词表。 */
    words: Record<string, number>;
}

/** 单飞锁：lastRequestStartedAt 3 分钟内且 runId 不同 → 视为另一实例在途。 */
export interface WordSourceStateRecord {
    lastSuccessAt: number;
    /** 测试连接成功也更新 lastSuccessAt（它是一次真实读取），手动 30 分钟间隔由此起算。 */
    lastManualAt: number;
    lastRequestStartedAt: number;
    lastRequestRunId: string;
    /** 在途请求绑定的主机 origin：与令牌指纹一起判定落盘锁是否属于当前配置；旧记录没有此字段。 */
    lastRequestHost?: string;
    /** 在途请求所用令牌的指纹：换地址或换令牌后旧锁不再挡住新配置的请求。 */
    lastRequestTokenFingerprint?: string;
    /** 已通过测试连接的主机 origin；换主机必须重新测试。 */
    verifiedHost: string;
    /** 通过验证时的令牌指纹：令牌变更后旧验证自动失效，必须重新测试。 */
    tokenFingerprint?: string;
    lastErrorCode?: WordSourceErrorCode;
    lastErrorStatus?: number;
    lastErrorAt?: number;
    cooldownUntil?: number;
}

/** 请求日志条目字段白名单：errorCode 是枚举短码，host 只存 origin，无任何自由文本。 */
export interface WordSourceLogEntry {
    time: number;
    source: WordSourceRequestSource;
    ok: boolean;
    status?: number;
    errorCode?: WordSourceErrorCode;
    host?: string;
    durationMs: number;
    wordCount?: number;
}

export function emptyWordSourceState(): WordSourceStateRecord {
    return {lastSuccessAt: 0, lastManualAt: 0, lastRequestStartedAt: 0, lastRequestRunId: '', verifiedHost: ''};
}

/** 追加一条日志并按上限裁掉最旧条目；输入不可信时按空数组处理。 */
export function appendWordSourceLogEntry(existing: unknown, entry: WordSourceLogEntry): WordSourceLogEntry[] {
    const list = Array.isArray(existing) ? existing.filter(isWordSourceLogEntry) : [];
    return [...list, entry].slice(-WORD_SOURCE_LOG_MAX_ENTRIES);
}

/** 缓存记录严格校验：形状不符整体判空（调用方走空缓存补拉路径），不静默修补。 */
export function parseWordSourceCacheRecord(value: unknown): WordSourceCacheRecord | null {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const record = value as {fetchedAt?: unknown; words?: unknown};
    if (!isFiniteInteger(record.fetchedAt) || record.fetchedAt < 0) return null;
    if (typeof record.words !== 'object' || record.words === null || Array.isArray(record.words)) return null;
    const words: Record<string, number> = {};
    for (const [name, state] of Object.entries(record.words as Record<string, unknown>)) {
        if (!isFiniteInteger(state) || state < 0 || state > 3) return null;
        words[name] = state;
    }
    return {fetchedAt: record.fetchedAt, words};
}

/** 状态记录宽松校验：字段缺失回默认，绝不把坏值当作有效时间。 */
export function parseWordSourceStateRecord(value: unknown): WordSourceStateRecord {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return emptyWordSourceState();
    const record = value as Partial<WordSourceStateRecord>;
    return {
        lastSuccessAt: isFiniteInteger(record.lastSuccessAt) ? record.lastSuccessAt : 0,
        lastManualAt: isFiniteInteger(record.lastManualAt) ? record.lastManualAt : 0,
        lastRequestStartedAt: isFiniteInteger(record.lastRequestStartedAt) ? record.lastRequestStartedAt : 0,
        lastRequestRunId: typeof record.lastRequestRunId === 'string' ? record.lastRequestRunId : '',
        lastRequestHost: typeof record.lastRequestHost === 'string' ? record.lastRequestHost : undefined,
        lastRequestTokenFingerprint: typeof record.lastRequestTokenFingerprint === 'string'
            ? record.lastRequestTokenFingerprint : undefined,
        verifiedHost: typeof record.verifiedHost === 'string' ? record.verifiedHost : '',
        tokenFingerprint: typeof record.tokenFingerprint === 'string' ? record.tokenFingerprint : undefined,
        lastErrorCode: isWordSourceErrorCode(record.lastErrorCode) ? record.lastErrorCode : undefined,
        lastErrorStatus: isFiniteInteger(record.lastErrorStatus) ? record.lastErrorStatus : undefined,
        lastErrorAt: isFiniteInteger(record.lastErrorAt) ? record.lastErrorAt : undefined,
        cooldownUntil: isFiniteInteger(record.cooldownUntil) ? record.cooldownUntil : undefined,
    };
}

export function isWordSourceLogEntry(value: unknown): value is WordSourceLogEntry {
    if (typeof value !== 'object' || value === null) return false;
    const entry = value as Partial<WordSourceLogEntry>;
    if (!isFiniteInteger(entry.time) || !isFiniteInteger(entry.durationMs)) return false;
    if (entry.source !== 'auto' && entry.source !== 'manual' && entry.source !== 'test') return false;
    if (typeof entry.ok !== 'boolean') return false;
    if (entry.status !== undefined && !isFiniteInteger(entry.status)) return false;
    if (entry.errorCode !== undefined && !isWordSourceErrorCode(entry.errorCode)) return false;
    if (entry.host !== undefined && typeof entry.host !== 'string') return false;
    if (entry.wordCount !== undefined && !isFiniteInteger(entry.wordCount)) return false;
    return true;
}

function isWordSourceErrorCode(value: unknown): value is WordSourceErrorCode {
    return value === 'network' || value === 'timeout' || value === 'parse'
        || value === 'validate' || value === 'quota' || value === 'auth' || value === 'rate-limit';
}

function isFiniteInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && Number.isFinite(value);
}
