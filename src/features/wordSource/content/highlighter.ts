/**
 * @file src/features/wordSource/content/highlighter.ts
 * 文件职责：词源生词高亮的内容特性：把缓存词表按四状态标在页面英文正文与扩展自渲染译文上。
 * 主要内容：复用 vocabulary 通用表达扫描器（分帧扫描、MutationObserver、CSS Custom Highlight API、卸载清理）；
 * 四状态各一把高亮注册名与颜色，关闭的状态不进索引不绘制；扫描范围 = 页面英文正文 + 扩展自渲染译文输出容器（谓词放行，
 * 指示器/浮层等其余扩展 UI 绝不扫入）+ 闭合 Shadow 内的仅译文内容（经 visibleTranslation 只读端口；页面开放 Shadow 内的
 * 宿主按主遍历回传的开放根补齐查找，不做第二次全页扫描；宿主的组合祖先被保护/排除规则拦下时整根放弃）；零点击交互。
 * 静止门：总开关关闭、未配置或未通过测试连接（verifiedHost 与当前配置地址不符）时不安装扫描器；
 * 缓存与状态一律经后台消息读取（内容脚本无权访问 storage.local）；读缓存返回「验证已失效」哨兵时立即卸载扫描器，
 * 即使广播晚到也不会先亮后灭；重建以广播为主路径；
 * Chromium 下 storage.onChanged 监听注册成功但收不到事件（存储收紧到可信上下文），只在未收紧的浏览器（如 Firefox）兜底。
 * 模块边界：不发起网络请求、不写任何存储；后台同步由 wordSourceSyncRuntime 独立负责；生命周期由 learningFeatures 挂载器管理。
 */
import browser from 'webextension-polyfill';
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import {config, subscribeConfig} from '@/src/services/config/store';
import type {Config} from '@/src/core/config/model';
import {installExpressionScanner, type ExpressionScanner} from '@/src/features/vocabulary/content/public';
import {
    normalizeWordSourceApiUrl, WORD_SOURCE_DEFAULT_COLORS, WORD_SOURCE_STATES, normalizeWordSourceColor, type WordSourceState,
} from '@/src/core/config/wordSource';
import {WORD_SOURCE_CACHE_KEY, WORD_SOURCE_STATE_KEY, parseWordSourceCacheRecord, parseWordSourceStateRecord} from '../cacheModel';
import {
    WORD_SOURCE_CACHE_CHANGED_MESSAGE, WORD_SOURCE_CACHE_UNVERIFIED, WORD_SOURCE_READ_CACHE_MESSAGE,
    WORD_SOURCE_READ_STATE_MESSAGE,
} from '../protocol';

export interface WordSourceHighlightEntry {id: string; term: string; state: number}

/** 四状态在 Config 上的开关与颜色字段；键名与 configClass 声明一一对应。 */
const STATE_ENABLED_KEYS: Record<WordSourceState, keyof Config> = {
    pass: 'wordSourceStatePassEnabled', fuzzy: 'wordSourceStateFuzzyEnabled',
    no: 'wordSourceStateNoEnabled', mastered: 'wordSourceStateMasteredEnabled',
};
type StateColorKey = 'wordSourceStatePassColor' | 'wordSourceStateFuzzyColor' | 'wordSourceStateNoColor' | 'wordSourceStateMasteredColor';
const STATE_COLOR_KEYS: Record<WordSourceState, StateColorKey> = {
    pass: 'wordSourceStatePassColor', fuzzy: 'wordSourceStateFuzzyColor',
    no: 'wordSourceStateNoColor', mastered: 'wordSourceStateMasteredColor',
};

/** 高亮注册名按状态拆分：CSS Custom Highlight API 一个注册名一把刷子。 */
export function wordSourceHighlightName(state: number): string {
    const name = WORD_SOURCE_STATES[state];
    return name ? `fluentread-wordsource-state-${name}` : '';
}

/** 四状态样式：字面色值注入 ::highlight() 规则（仓库现状如此，highlight 对 var() 支持在引擎间不稳妥）。 */
export function buildWordSourceHighlightCss(wordSourceConfig: Pick<Config, StateColorKey>): string {
    return WORD_SOURCE_STATES.map(state => {
        const color = normalizeWordSourceColor(wordSourceConfig[STATE_COLOR_KEYS[state]], WORD_SOURCE_DEFAULT_COLORS[state]);
        return `::highlight(${wordSourceHighlightName(WORD_SOURCE_STATES.indexOf(state))}) { background-color: ${color}; }`;
    }).join('\n');
}

/**
 * 后台未就绪时的重组退避（扩展刚重载、MV3 service worker 正在唤醒/重注册）：约 0.25s/0.75s/1.5s/3s 各一次。
 * 只重试「消息失败」这一种不确定结论；地址未配置或 verifiedHost 不匹配是确定性结论，重试没有意义。
 */
export const WORD_SOURCE_RECONCILE_RETRY_DELAYS_MS: readonly number[] = [250, 750, 1500, 3000];

/** 译文输出容器放行谓词：只放行双语容器与仅译文 Shadow 内容，spinner/retry/指示器等其余 owned 节点不放行。 */
export function isWordSourceTranslationOutput(element: Element): boolean {
    return element.getAttribute('data-fr-translation-owned') === 'true'
        && (element.classList.contains('fluent-read-bilingual-content') || element.classList.contains('fluent-read-single-content'));
}

/**
 * 仅译文模式的闭合 Shadow 根：宿主经只读端口换取受控根，宿主自身（原文）留在主遍历的排除里。
 * 页面开放 Shadow 内的宿主按 openRoots（主遍历回传、实际抵达的开放根）补齐查找，不做第二次全页扫描；
 * 宿主的组合祖先被基础排除或站点保护拦下时由收集器整根放弃（见 readingText 的额外根边界），闭合 Shadow 译文不绕过页面保护区域。
 */
export function wordSourceExtraRoots(
    document: Document,
    readTranslationRoot: (host: Element) => ShadowRoot | undefined,
    openRoots: readonly ShadowRoot[] = [],
): ShadowRoot[] {
    const selector = '.fluent-read-single-slot[data-fr-translation-owned="true"]';
    const hosts = [...document.querySelectorAll(selector)];
    for (const openRoot of openRoots) hosts.push(...openRoot.querySelectorAll(selector));
    const roots: ShadowRoot[] = [];
    for (const host of hosts) {
        const root = readTranslationRoot(host);
        if (root) roots.push(root);
    }
    return roots;
}

interface WordSourceOwner {dispose: () => void}
interface WordSourceInstance {
    active: boolean;
    scanner?: ExpressionScanner<WordSourceHighlightEntry>;
    installedCss: string;
    cachedWords: Record<string, number>;
    generation: number;
    reconciling: boolean;
    /** 待执行的后台就绪重试定时器与已用次数；有界，卸载即取消。 */
    retryTimer?: ReturnType<typeof setTimeout>;
    retryAttempt: number;
}
let owner: WordSourceOwner | undefined;

export function unmountWordSourceHighlight(): void { owner?.dispose(); owner = undefined; }

export interface WordSourceHighlightDeps {
    /** 仅译文模式的闭合 Shadow 只读端口，由组合层注入（app 层经 full-page-translation 公共入口接线）。 */
    readTranslationRoot: (host: Element) => ShadowRoot | undefined;
    /** 复用当前页面翻译核心的保护判定，避免高亮越过网站规则排除区。 */
    shouldSkipElement: (element: Element) => boolean;
}

export function mountWordSourceHighlight(ctx: ContentScriptContext, signal: AbortSignal, deps: WordSourceHighlightDeps): void {
    if (owner || signal.aborted || ctx.isInvalid || import.meta.env.BROWSER === 'userscript' || browser.extension.inIncognitoContext) return;
    if (!config.wordSourceHighlightEnabled) return;
    const instance: WordSourceInstance = {
        active: true,
        scanner: undefined,
        installedCss: '',
        cachedWords: {},
        generation: 0,
        reconciling: false,
        retryAttempt: 0,
    };
    let unsubscribeConfig: () => void;
    function dispose(): void {
        if (!instance.active) return;
        instance.active = false;
        instance.generation += 1;
        cancelRetry();
        instance.scanner?.dispose();
        instance.scanner = undefined;
        try {
            browser.storage.onChanged.removeListener(onStorageChanged);
            messages.removeListener(onBroadcast);
        } catch { /* 扩展重载后仍须释放页面资源。 */ }
        unsubscribeConfig();
        signal.removeEventListener('abort', dispose);
        // mount 在 owner 已存在时直接 no-op，本实例释放时 owner 必然仍指向自己。
        owner = undefined;
    }
    const current = (): boolean => instance.active && !signal.aborted && !ctx.isInvalid;

    function entriesFromCache(): WordSourceHighlightEntry[] {
        const entries: WordSourceHighlightEntry[] = [];
        for (const [name, state] of Object.entries(instance.cachedWords)) {
            // 缓存解析已把 state 钳制到 0–3，与 WORD_SOURCE_STATES 一一对应。
            const stateName = WORD_SOURCE_STATES[state] as WordSourceState;
            if (config[STATE_ENABLED_KEYS[stateName]] !== true) continue;
            entries.push({id: name, term: name, state});
        }
        return entries;
    }

    /** 卸载扫描器并清空已注入样式；扫描器 dispose 会同时移除本特性的高亮注册项。 */
    function uninstallScanner(): void {
        if (!instance.scanner) return;
        instance.scanner.dispose();
        instance.scanner = undefined;
        instance.installedCss = '';
    }

    function installScanner(css: string): void {
        instance.scanner?.dispose();
        instance.scanner = installExpressionScanner<WordSourceHighlightEntry>(document, {
            changed: () => undefined,
        }, {
            highlightName: entry => wordSourceHighlightName(entry.state),
            styleMarker: 'data-fr-wordsource-style',
            css,
            scanOptions: {
                allowElement: isWordSourceTranslationOutput,
                shouldSkipElement: deps.shouldSkipElement,
                extraRoots: openRoots => wordSourceExtraRoots(document, deps.readTranslationRoot, openRoots),
            },
        });
        instance.installedCss = css;
        rebuildEntries();
    }

    function rebuildEntries(): void {
        // 调用点保证扫描器已装配（installScanner 与 reconcile 的已装配分支）。
        instance.scanner!.setEntries(entriesFromCache());
    }

    /**
     * 静止门 + 装配：未验证主机或未配置地址时不安装扫描器；已安装但配置地址变化时卸载回静止。
     * 后台刚重载时消息可能失败（service worker 重注册中）：按退避重试，恢复后自动补装，
     * 否则扩展重载后随即打开的页面会整页永久无高亮，直到用户手动刷新。
     */
    async function reconcile(): Promise<void> {
        const generation = ++instance.generation;
        const apiUrl = config.wordSourceApiUrl;
        // 严格 HTTPS 静止门：遗留 http 配置归一化为空 origin，扫描器不安装也不读状态。
        const origin = normalizeWordSourceApiUrl(apiUrl);
        let verified = false;
        let stateFailed = false;
        if (origin) {
            try {
                const stateValue = await browser.runtime.sendMessage({type: WORD_SOURCE_READ_STATE_MESSAGE}) as unknown;
                const state = parseWordSourceStateRecord(stateValue);
                verified = Boolean(state.verifiedHost) && state.verifiedHost === origin;
            } catch { verified = false; stateFailed = true; }
        }
        if (!current() || generation !== instance.generation) return;
        if (!verified) {
            uninstallScanner();
            // 只有消息失败（后台未就绪）才是可恢复的不确定结论；地址未配置/主机不匹配重试无意义。
            if (stateFailed) scheduleRetry();
            return;
        }
        // 后台把 storage.local 收紧到可信上下文，内容脚本直读会被拒；统一经后台消息取当前缓存。
        let cacheValue: unknown;
        let cacheFailed = false;
        try {
            cacheValue = await browser.runtime.sendMessage({type: WORD_SOURCE_READ_CACHE_MESSAGE});
        } catch { cacheValue = undefined; cacheFailed = true; }
        if (!current() || generation !== instance.generation) return;
        if (cacheValue === WORD_SOURCE_CACHE_UNVERIFIED) {
            // 后台在读取缓存时复核发现验证已失效（例如令牌刚被清空）：立即卸载，绝不用旧词表重亮。
            instance.cachedWords = {};
            uninstallScanner();
            return;
        }
        instance.cachedWords = parseWordSourceCacheRecord(cacheValue)?.words ?? {};
        const css = buildWordSourceHighlightCss(config);
        if (instance.scanner && instance.installedCss === css) rebuildEntries(); else installScanner(css);
        if (cacheFailed) scheduleRetry();
        else {instance.retryAttempt = 0; cancelRetry();}
    }

    /** 有界退避：后台未就绪时最多补 4 次；已排定或次数用尽即放弃，卸载时由 dispose 取消。 */
    function scheduleRetry(): void {
        if (instance.retryTimer !== undefined) return;
        const delay = WORD_SOURCE_RECONCILE_RETRY_DELAYS_MS[instance.retryAttempt];
        if (delay === undefined) return;
        instance.retryAttempt += 1;
        instance.retryTimer = setTimeout(() => {
            instance.retryTimer = undefined;
            if (!current()) return;
            instance.reconciling = false;
            void reconcile();
        }, delay);
    }

    function cancelRetry(): void {
        if (instance.retryTimer === undefined) return;
        clearTimeout(instance.retryTimer);
        instance.retryTimer = undefined;
    }

    function scheduleReconcile(): void {
        if (instance.reconciling) return;
        instance.reconciling = true;
        void Promise.resolve().then(() => {
            instance.reconciling = false;
            if (current()) void reconcile();
        });
    }

    /** 兜底触发：Chromium 收紧 storage.local 后内容脚本收不到该事件（已实测），仅 Firefox 等未收紧的浏览器可能投递。 */
    function onStorageChanged(changes: Record<string, {oldValue?: unknown; newValue?: unknown}>, area: string): void {
        if (area !== 'local') return;
        if (changes[WORD_SOURCE_CACHE_KEY] || changes[WORD_SOURCE_STATE_KEY]) scheduleReconcile();
    }

    /** 广播是跨浏览器唯一可靠的重建触发（Chromium 主路径）；storage.onChanged 不在 Chromium 兜底。 */
    const onBroadcast = (message: unknown): undefined => {
        if (current() && (message as {type?: string})?.type === WORD_SOURCE_CACHE_CHANGED_MESSAGE) scheduleReconcile();
        return undefined;
    };

    const onConfigChanged = (): void => {
        if (!current()) return;
        if (!config.wordSourceHighlightEnabled) return;
        scheduleReconcile();
    };

    owner = {dispose};
    unsubscribeConfig = subscribeConfig(onConfigChanged);
    const messages = browser.runtime.onMessage;
    try {
        browser.storage.onChanged.addListener(onStorageChanged);
        messages.addListener(onBroadcast);
        signal.addEventListener('abort', dispose, {once: true});
    } catch (error) {
        dispose();
        throw error;
    }
    if (!current()) {dispose(); return;}
    void reconcile();
}
