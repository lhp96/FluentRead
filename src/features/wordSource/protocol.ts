/**
 * @file src/features/wordSource/protocol.ts
 * 文件职责：定义生词高亮（词源同步）的后台消息常量与负载类型。
 * 主要内容：缓存变更广播、测试连接、手动刷新、状态读取、词表缓存读取与请求日志读取六类消息；
 * 负载与错误码只携带枚举短码和统计数字，绝不携带 token、完整 URL 或响应体片段。
 * 模块边界：纯常量与类型定义，不实现任何逻辑、不触碰浏览器 API。
 */

/** 缓存更新成功后广播给已打开页面的重扫通知（tabBroadcast 白名单成员）。 */
export const WORD_SOURCE_CACHE_CHANGED_MESSAGE = 'wordSourceCacheChanged' as const;

/** 设置页「测试连接」：豁免 30 分钟间隔门，成功即一次真实读取并更新缓存。 */
export const WORD_SOURCE_TEST_CONNECTION_MESSAGE = 'wordSourceTestConnection' as const;

/** 设置页「立即刷新」：距上次成功读取不足 30 分钟时拒绝。 */
export const WORD_SOURCE_REFRESH_NOW_MESSAGE = 'wordSourceRefreshNow' as const;

/** 设置页读取同步状态（上次成功读取、最近错误、下次可刷新时间、冷却期）。 */
export const WORD_SOURCE_READ_STATE_MESSAGE = 'wordSourceReadState' as const;

/** 设置页读取请求日志（环形缓冲）。 */
export const WORD_SOURCE_READ_LOG_MESSAGE = 'wordSourceReadLog' as const;

/**
 * 内容脚本读取当前词表缓存：后台把 storage.local 的访问级别收紧到可信上下文（配置旧存储加固），
 * 内容脚本直接读 storage.local 会报「Access to storage is not allowed from this context」，因此统一经后台消息取数。
 */
export const WORD_SOURCE_READ_CACHE_MESSAGE = 'wordSourceReadCache' as const;

/**
 * 读缓存的第三个结论：后台复核当前配置与令牌后判定验证已失效（令牌清空/更换或地址变更）。
 * 此时返回本哨兵而不是旧词表，内容侧据此立即卸载扫描器；与「尚未同步过」的 undefined 明确区分，
 * 二者混用会让旧缓存先亮后灭。哨兵不含令牌、地址或页面内容。
 */
export const WORD_SOURCE_CACHE_UNVERIFIED = 'wordSourceCacheUnverified' as const;

/** 触发一次同步的来源：自动阈值、设置页手动刷新、测试连接。 */
export type WordSourceRequestSource = 'auto' | 'manual' | 'test';

/** 请求失败与未发起请求的枚举短码；日志只记录实际发出的请求（network/timeout/parse/validate/auth/rate-limit/quota）。 */
export type WordSourceErrorCode =
    | 'network'
    | 'timeout'
    | 'parse'
    | 'validate'
    | 'quota'
    | 'auth'
    | 'rate-limit';

/** 未发起请求的拒绝原因；仅用于界面提示，不写入请求日志（没有请求发生）。 */
export type WordSourceSkipReason =
    | 'disabled'
    | 'unconfigured'
    | 'host-unverified'
    | 'too-soon'
    | 'in-flight'
    | 'cooldown';

/** 同步调用结果：成功、被拒绝（未发请求）或失败（已发请求）。 */
export type WordSourceOutcome =
    | {kind: 'ok'; wordCount: number}
    | {kind: 'skipped'; reason: WordSourceSkipReason; nextAt?: number}
    | {kind: 'failed'; errorCode: WordSourceErrorCode; status?: number; nextAt?: number};
