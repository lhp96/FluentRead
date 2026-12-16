/**
 * @file src/core/config/wordSource.ts
 *
 * 文件职责：定义生词高亮（词源同步）的配置域规则：词源四状态集合、默认颜色与 apiUrl/颜色的归一化纯函数。
 * 主要内容：apiUrl 仅接受 https origin（拒绝 userinfo/query/hash、控制字符与子路径，服务路径由同步实现拼接），
 * 一切 http（含本机回环 localhost/127.0.0.1/[::1]）均拒绝；
 * 颜色仅接受 #rrggbb 字面量白名单（预设下拉与自定义拾色器最终都产出该格式），非法值回退默认色，杜绝任何字符串注入 ::highlight() 规则。
 * 模块边界：本文件属于 core 领域层，只导出常量与纯转换；不读写浏览器存储、不发起网络请求、不触碰扩展 API。
 */

export const WORD_SOURCE_SYNC_PATH = '/api/sync/words';

export const WORD_SOURCE_STATES = ['pass', 'fuzzy', 'no', 'mastered'] as const;
export type WordSourceState = typeof WORD_SOURCE_STATES[number];

/** 默认开关与颜色遵循现行规格：fuzzy/no 开、pass/mastered 关；fuzzy 黄、no 红、pass 绿、mastered 灰。 */
export const WORD_SOURCE_DEFAULT_COLORS: Record<WordSourceState, string> = {
    pass: '#22c55e',
    fuzzy: '#eab308',
    no: '#ef4444',
    mastered: '#9ca3af',
};

/** 预设色板：与默认色同源，供设置页下拉直接选用；UI 层引用本常量，不在组件里写裸 hex。 */
export const WORD_SOURCE_PRESET_COLORS: readonly string[] = [
    '#eab308', '#ef4444', '#22c55e', '#9ca3af', '#60a5fa', '#c084fc', '#fb923c',
];

const WORD_SOURCE_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const WORD_SOURCE_API_URL_MAX_LENGTH = 2048;

/** 颜色仅接受 #rrggbb 字面量；非法值回退默认色。统一小写输出，避免同一颜色产生两份 diff。 */
export function normalizeWordSourceColor(value: unknown, fallback: string): string {
    if (typeof value !== 'string' || !WORD_SOURCE_COLOR_PATTERN.test(value)) return fallback;
    return value.toLowerCase();
}

/**
 * apiUrl 仅接受 https origin：一切 http（含本机回环）、路径、查询、fragment、userinfo 与控制字符一律拒绝，
 * 无效输入返回空串，遗留的 http 配置因此按未配置处理，不会发起请求或启动扫描。
 * 控制字符先于 URL 解析拒绝（WHATWG 解析会吞掉 \t\n\r，直接拒绝最干净，也挡住「粘贴两行」类输入错误）；
 * 不限制端口，仅限制必须为 origin 形态。
 * 这是 apiUrl 的唯一规范化入口：引擎、内容侧静态门、后台派生验证与设置面板共用，避免各处口径漂移。
 */
export function normalizeWordSourceApiUrl(value: unknown): string {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > WORD_SOURCE_API_URL_MAX_LENGTH) return '';
    if (/[\u0000-\u0020\u007f]/.test(trimmed)) return '';
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return '';
    }
    if (parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return '';
    if (parsed.pathname !== '' && parsed.pathname !== '/') return '';
    return parsed.origin;
}
