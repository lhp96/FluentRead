/**
 * @file tests/wordSourceHighlight.test.ts
 * 文件职责：验证词源生词高亮内容特性：四状态过滤与样式、译文输出容器放行、闭合 Shadow 译文端口、静止门与重建。
 * 主要内容：样式构建的白名单回退；放行谓词只认双语容器与仅译文 Shadow 内容（spinner/retry 不放行）；
 * 穿过真实扫描器断言高亮注册表：英文正文与扩展译文里启用状态的词被标色，关闭状态与扩展 UI 文字永不标色；
 * 未通过测试连接（verifiedHost 与配置地址不符）时不安装扫描器；缓存/状态经后台消息读取，广播与 storage 变化驱动重建；
 * 后台未就绪时按有界退避补装，且已排定定时器时新的失败不会重排（不无限延长退避窗口）；
 * 令牌更换后后台派生 verifiedHost 为空：已有页经广播卸载高亮且不再读缓存，新页同样静止；
 * 读缓存返回「验证已失效」哨兵时立即卸载扫描器（即使广播晚到、旧词表仍在）；卸载清理完整。
 * 模块边界：浏览器 API 全部注入；不触碰真实网络与真实存储。
 */
import {parseHTML} from 'linkedom';
import {createExpressionIndex} from '@/src/features/vocabulary/domain/expressionMatcher';
import {scanReadingExpressionsWork} from '@/src/features/vocabulary/content/readingText';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    buildWordSourceHighlightCss, isWordSourceTranslationOutput, mountWordSourceHighlight,
    unmountWordSourceHighlight, wordSourceExtraRoots, wordSourceHighlightName,
} from '@/src/features/wordSource/content/highlighter';
import {installExpressionScanner} from '@/src/features/vocabulary/content/scanner';
import {readVisibleTranslationRoot, registerVisibleTranslationRoot} from '@/src/features/full-page-translation/content/visibleTranslation';
import {WORD_SOURCE_CACHE_KEY, WORD_SOURCE_STATE_KEY} from '@/src/features/wordSource/cacheModel';
import {
    WORD_SOURCE_CACHE_UNVERIFIED, WORD_SOURCE_READ_CACHE_MESSAGE, WORD_SOURCE_READ_STATE_MESSAGE,
} from '@/src/features/wordSource/protocol';
import {WORD_SOURCE_DEFAULT_COLORS, WORD_SOURCE_STATES} from '@/src/core/config/wordSource';
import {TranslationCandidateCore} from '@/src/core/translation/engine';
import {compileSiteRulePack} from '@/src/core/site-adaptation/compiler';
import {builtinSiteRulePack} from '@/src/core/site-adaptation/catalog';

const ORIGIN = 'https://word-source.example:9443';

const mockBrowser = vi.hoisted(() => ({
    extension: {inIncognitoContext: false},
    runtime: {sendMessage: vi.fn(async (_message?: unknown): Promise<unknown> => ({})), onMessage: {addListener: vi.fn(), removeListener: vi.fn()}},
    storage: {
        local: {get: vi.fn(async (_key: string) => ({}) as Record<string, unknown>), set: vi.fn(async () => undefined)},
        onChanged: {addListener: vi.fn(), removeListener: vi.fn()},
    },
}));

vi.mock('webextension-polyfill', () => ({default: mockBrowser}));

const mockStore = vi.hoisted(() => ({
    config: {
        wordSourceHighlightEnabled: true,
        wordSourceApiUrl: 'https://word-source.example:9443',
        wordSourceStatePassEnabled: false,
        wordSourceStateFuzzyEnabled: true,
        wordSourceStateNoEnabled: true,
        wordSourceStateMasteredEnabled: false,
        wordSourceStatePassColor: '#22c55e',
        wordSourceStateFuzzyColor: '#eab308',
        wordSourceStateNoColor: '#ef4444',
        wordSourceStateMasteredColor: '#9ca3af',
    } as Record<string, unknown>,
    listeners: [] as Array<(next: unknown) => void>,
}));

vi.mock('@/src/services/config/store', () => ({
    config: mockStore.config,
    subscribeConfig: (listener: (next: unknown) => void) => {
        mockStore.listeners.push(listener);
        return () => {
            const index = mockStore.listeners.indexOf(listener);
            if (index >= 0) mockStore.listeners.splice(index, 1);
        };
    },
}));

interface Harness {
    store: Map<string, unknown>;
    sendMessage: ReturnType<typeof vi.fn>;
    storageListeners: Array<(changes: Record<string, unknown>, area: string) => void>;
    window: ReturnType<typeof createDom>['window'];
    document: ReturnType<typeof createDom>['document'];
    frames: Map<number, FrameRequestCallback>;
    /** linkedom 没有 rAF：把扫描器排队的帧回调手动跑完，推进分帧扫描。 */
    drain(): void;
}

function createDom(html: string, frames: Map<number, FrameRequestCallback>) {
    const {document, window} = parseHTML(`<html><head></head><body>${html}</body></html>`);
    Object.assign(window, {innerHeight: 800, CSS: {highlights: new Map()}, Highlight: class extends Set {},
        getComputedStyle: (element: Element) => ({display: element.getAttribute('data-display') || (/^(SPAN|EM|STRONG|B|I|SLOT)$/u.test(element.tagName) ? 'inline' : 'block'), visibility: 'visible'}),
    });
    window.HTMLElement.prototype.getBoundingClientRect = function () {return {top: 100, bottom: 140, left: 0, right: 100, width: 100, height: 40} as DOMRect;};
    let frameId = 0;
    Object.assign(window, {requestAnimationFrame: (callback: FrameRequestCallback) => {frames.set(++frameId, callback); return frameId;},
        cancelAnimationFrame: (id: number) => {frames.delete(id);}});
    document.createRange = (() => {
        const range = {startContainer: null as unknown as Text, endContainer: null as unknown as Text, startOffset: 0, endOffset: 0,
            setStart(node: Text, offset: number) {range.startContainer = node; range.startOffset = offset;},
            setEnd(node: Text, offset: number) {range.endContainer = node; range.endOffset = offset;},
            getClientRects: () => [{left: 0, right: 100, top: 100, bottom: 120, width: 100, height: 20}],
            toString: () => range.startContainer.data.slice(range.startOffset, range.endOffset),
        };
        return range;
    }) as unknown as typeof document.createRange;
    return {document: document as unknown as Document, window};
}

function makeHarness(domHtml: string, options: {verified?: boolean; cache?: Record<string, number>} = {}): Harness {
    const frames = new Map<number, FrameRequestCallback>();
    const {document, window} = createDom(domHtml, frames);
    const store = new Map<string, unknown>();
    if (options.cache) store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: 1, words: options.cache});
    store.set(WORD_SOURCE_STATE_KEY, {lastSuccessAt: 1, verifiedHost: options.verified === false ? 'https://other.example.com' : ORIGIN});
    const storageListeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];
    const stateValue = {lastSuccessAt: 1, verifiedHost: options.verified === false ? 'https://other.example.com' : ORIGIN};
    mockBrowser.runtime.sendMessage = vi.fn(async (message: unknown) => {
        const type = (message as {type?: string} | undefined)?.type;
        return type === WORD_SOURCE_READ_CACHE_MESSAGE ? store.get(WORD_SOURCE_CACHE_KEY) : stateValue;
    });
    mockBrowser.runtime.onMessage = {addListener: vi.fn(), removeListener: vi.fn()};
    mockBrowser.storage.local.get = vi.fn(async (key: string) => store.has(key) ? {[key]: store.get(key)} : {});
    mockBrowser.storage.local.set = vi.fn(async () => undefined);
    mockBrowser.storage.onChanged.addListener = vi.fn((listener: (changes: Record<string, unknown>, area: string) => void) => {storageListeners.push(listener);});
    mockBrowser.storage.onChanged.removeListener = vi.fn();
    mockBrowser.extension.inIncognitoContext = false;
    mockStore.config.wordSourceApiUrl = ORIGIN;
    // 特性与扫描器按内容脚本约定使用全局 document/window；测试以 linkedom DOM 充当全局环境。
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', window);
    const drain = (): void => {
        let turns = 0;
        while (frames.size && turns++ < 5000) {
            const [key, callback] = frames.entries().next().value!;
            frames.delete(key);
            callback(performance.now());
        }
    };
    return {store, sendMessage: mockBrowser.runtime.sendMessage as Harness['sendMessage'], storageListeners, window, document, frames, drain};
}

function mounted(harness: Harness, shouldSkipElement: (element: Element) => boolean = () => false): void {
    vi.useFakeTimers();
    mountWordSourceHighlight(
        {isInvalid: false, onInvalid: () => undefined} as never,
        {aborted: false, addEventListener: vi.fn(), removeEventListener: vi.fn()} as unknown as AbortSignal,
        {readTranslationRoot: readVisibleTranslationRoot, shouldSkipElement},
    );
    void harness;
}

/** 确定性推进：反复推进假时钟（冲掉 180ms 扫描定时器与微任务）并跑完扫描器排队的 rAF 帧。 */
async function settle(harness: Harness, turns = 12): Promise<void> {
    for (let index = 0; index < turns; index += 1) {
        await vi.advanceTimersByTimeAsync(200);
        harness.drain();
    }
}

function highlightNames(window: Harness['window']): string[] {
    return [...(window.CSS as {highlights: Map<string, Set<unknown>>}).highlights.keys()];
}

afterEach(() => {
    vi.useRealTimers();
    unmountWordSourceHighlight();
    mockStore.listeners.length = 0;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('词源高亮名称与样式构建', () => {
    it('四状态注册名与索引一一对应', () => {
        expect(WORD_SOURCE_STATES.map((_, index) => wordSourceHighlightName(index))).toEqual([
            'fluentread-wordsource-state-pass', 'fluentread-wordsource-state-fuzzy',
            'fluentread-wordsource-state-no', 'fluentread-wordsource-state-mastered',
        ]);
        expect(wordSourceHighlightName(9)).toBe('');
    });

    it('样式只用字面色值；非法颜色回默认，杜绝注入', () => {
        const css = buildWordSourceHighlightCss({...WORD_SOURCE_DEFAULT_COLORS, no: 'rgb(1,2,3)'} as never);
        expect(css).toContain('::highlight(fluentread-wordsource-state-no) { background-color: #ef4444; }');
        expect(css).toContain('::highlight(fluentread-wordsource-state-fuzzy) { background-color: #eab308; }');
        expect(css).not.toContain('rgb(');
        expect(buildWordSourceHighlightCss({'wordSourceStateNoColor': '#22c55e'} as never))
            .toContain('background-color: #22c55e');
    });
});

describe('译文输出容器放行谓词', () => {
    it('只放行双语容器与仅译文 Shadow 内容，其余 owned 节点不放行', () => {
        const frames = new Map<number, FrameRequestCallback>();
        const {document} = createDom('<span class="fluent-read-bilingual-content" data-fr-translation-owned="true"></span><span class="fluent-read-single-content" data-fr-translation-owned="true"></span><span class="fluent-read-spinner" data-fr-translation-owned="true"></span><span class="fluent-read-bilingual-content"></span>', frames);
        const [bilingual, single, spinner, withoutOwned] = [...document.body.children];
        expect(isWordSourceTranslationOutput(bilingual)).toBe(true);
        expect(isWordSourceTranslationOutput(single)).toBe(true);
        expect(isWordSourceTranslationOutput(spinner)).toBe(false);
        expect(isWordSourceTranslationOutput(withoutOwned)).toBe(false);
    });
});

describe('隔离扫描：放行与额外根的边界', () => {
    it('闭合 Shadow 额外根是「加法」：主遍历之外再收集一次，空根不产生命中', () => {
        const harness = makeHarness('<div id="host"></div><p>apple</p>', {cache: {}});
        const entries = [{id: 'apple', term: 'apple'}];
        const index = createExpressionIndex(entries);
        const host = harness.document.getElementById('host') as unknown as HTMLElement;
        const shadow = host.attachShadow({mode: 'closed'});
        const inside = harness.document.createElement('span');
        inside.textContent = 'apple';
        shadow.append(inside);
        const work = scanReadingExpressionsWork(harness.document as unknown as Document, entries, index,
            undefined, undefined, {extraRoots: () => [shadow as unknown as ShadowRoot]});
        let step = work.next();
        while (!step.done) step = work.next();
        // 主遍历命中正文 apple 一次；闭合 Shadow 里的 apple 由额外根补一次。
        expect(step.value.occurrences.map(occurrence => occurrence.entry.term)).toEqual(['apple', 'apple']);
        // 空 Shadow 根不产生命中，也不抛错。
        const emptyHost = harness.document.createElement('div');
        harness.document.body.append(emptyHost);
        const emptyShadow = emptyHost.attachShadow({mode: 'closed'});
        const emptyWork = scanReadingExpressionsWork(harness.document as unknown as Document, entries, index,
            undefined, undefined, {extraRoots: () => [emptyShadow as unknown as ShadowRoot]});
        let emptyStep = emptyWork.next();
        while (!emptyStep.done) emptyStep = emptyWork.next();
        expect(emptyStep.value.occurrences.map(occurrence => occurrence.entry.term)).toEqual(['apple']);
    });

    it('未连接的元素 scopeRoot 直接短路；注释节点不产生分组', () => {
        const harness = makeHarness('<!-- hide --><p>apple dog</p>', {cache: {apple: 1, dog: 2}});
        const disconnected = harness.document.createElement('p');
        disconnected.textContent = 'apple';
        const entries = [{id: 'apple', term: 'apple'}, {id: 'dog', term: 'dog'}];
        const work = scanReadingExpressionsWork(harness.document as unknown as Document, entries,
            createExpressionIndex(entries), undefined, disconnected as unknown as Element);
        let step = work.next();
        while (!step.done) step = work.next();
        expect(step.value.occurrences).toEqual([]);
        // 正常文档：注释节点被跳过，正文词被命中
        const work2 = scanReadingExpressionsWork(harness.document as unknown as Document, entries,
            createExpressionIndex(entries), undefined, undefined, {
                allowElement: isWordSourceTranslationOutput,
                extraRoots: () => wordSourceExtraRoots(harness.document as unknown as Document, readVisibleTranslationRoot),
            });
        let step2 = work2.next();
        while (!step2.done) step2 = work2.next();
        expect(step2.value.occurrences.map(occurrence => occurrence.entry.term)).toEqual(['apple', 'dog']);
    });

    it('无 CSS Custom Highlight 的环境仍完成扫描但不注入样式', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        const entries: Array<{id: string; term: string; state: number}> = [{id: 'apple', term: 'apple', state: 1}];
        delete (harness.window as {CSS?: unknown}).CSS;
        vi.stubGlobal('document', harness.document);
        vi.stubGlobal('window', harness.window);
        vi.useFakeTimers();
        const changed = vi.fn();
        const scanner = installExpressionScanner<{id: string; term: string; state: number}>(harness.document as unknown as Document, {changed}, {
            highlightName: entry => wordSourceHighlightName(entry.state),
            styleMarker: 'data-fr-wordsource-style',
            css: buildWordSourceHighlightCss(mockStore.config as Parameters<typeof buildWordSourceHighlightCss>[0]),
        });
        scanner.setEntries(entries);
        await vi.advanceTimersByTimeAsync(200);
        harness.drain();
        expect(changed).toHaveBeenCalled();
        expect(harness.document.querySelectorAll('style[data-fr-wordsource-style]')).toHaveLength(0);
        scanner.dispose();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

});

describe('闭合 Shadow 译文端口', () => {
    it('仅译文槽宿主经端口换取受控根，未登记宿主与普通元素不算', () => {
        const frames = new Map<number, FrameRequestCallback>();
        const {document} = createDom('<span class="fluent-read-single-slot" data-fr-translation-owned="true"></span><span></span>', frames);
        const [slotHost, plain] = [...document.body.children];
        const port = (host: Element) => readVisibleTranslationRoot(host);
        expect(wordSourceExtraRoots(document, port)).toEqual([]);
        const fakeShadow = {nodeType: 11, isConnected: true} as unknown as ShadowRoot;
        registerVisibleTranslationRoot(slotHost, fakeShadow);
        expect(wordSourceExtraRoots(document, port)).toEqual([fakeShadow]);
        expect(wordSourceExtraRoots(document, port)).not.toContain(plain);
    });
});

describe('高亮特性挂载', () => {
    it('静止门：未通过测试连接（verifiedHost 不符）时不装扫描器', async () => {
        const harness = makeHarness('<p>apple</p>', {verified: false, cache: {apple: 1}});
        mounted(harness);
        await settle(harness);
        expect(harness.sendMessage).toHaveBeenCalled();
        expect(highlightNames(harness.window)).toEqual([]);
        const [listener] = harness.storageListeners;
        expect(listener).toBeDefined();
    });

    it('英文正文与双语译文里的启用状态词被标色，关闭状态与扩展 UI 永不标色', async () => {
        const harness = makeHarness([
            '<p id="en">apple dog</p>',
            '<span class="fluent-read-bilingual-content" data-fr-translation-owned="true">apple</span>',
            '<span class="fluent-read-spinner" data-fr-translation-owned="true">apple</span>',
            '<span data-fluent-read-ui>apple</span>',
        ].join(''), {cache: {apple: 1, dog: 2, cat: 0, bird: 3}});
        mounted(harness);
        await settle(harness);
        const names = highlightNames(harness.window);
        expect(names).toContain('fluentread-wordsource-state-fuzzy');
        expect(names).toContain('fluentread-wordsource-state-no');
        // pass/mastered 关闭：不进索引也不绘制
        expect(highlightNames(harness.window)).not.toContain('fluentread-wordsource-state-pass');
        expect(highlightNames(harness.window)).not.toContain('fluentread-wordsource-state-mastered');
        const highlights = harness.window.CSS as {highlights: Map<string, Set<{toString(): string}>>};
        const fuzzy = [...highlights.highlights.get('fluentread-wordsource-state-fuzzy') ?? []];
        expect(fuzzy.map(range => range.toString())).toEqual(['apple', 'apple']);
        const no = [...highlights.highlights.get('fluentread-wordsource-state-no') ?? []];
        expect(no.map(range => range.toString())).toEqual(['dog']);
        // 译文容器被放行（fuzzy 含双语容器里的 apple），spinner 与扩展 UI 文字绝不标色
        expect(no).toHaveLength(1);
    });

    it('B 站评论规则和用户排除选择器保护相应节点及其子树', async () => {
        const harness = makeHarness([
            '<main><p id="prose">apple</p><div id="commentapp"><span id="nested">dog</span></div><p class="no-translate">bird</p></main>',
        ].join(''), {cache: {apple: 1, dog: 2, bird: 2}});
        const core = new TranslationCandidateCore({
            url: new URL('https://www.bilibili.com/video/example'),
            adapters: compileSiteRulePack(builtinSiteRulePack),
            excludedSelectors: ['.no-translate'],
        });
        mounted(harness, element => core.shouldStayOriginal(element));
        await settle(harness);
        const highlights = (harness.window.CSS as {highlights: Map<string, Set<{toString(): string}>>}).highlights;
        expect([...highlights.get('fluentread-wordsource-state-fuzzy') ?? []].map(range => range.toString())).toEqual(['apple']);
        expect(harness.document.body.textContent).toContain('dog');
    });

    it('仅译文模式的闭合 Shadow 内容经端口被扫描', async () => {
        const harness = makeHarness('<span class="fluent-read-single-slot" data-fr-translation-owned="true"></span><p>dog</p>', {cache: {apple: 1}});
        const [slotHost] = [...harness.document.body.children];
        const shadow = (slotHost as HTMLElement).attachShadow({mode: 'closed'});
        const content = harness.document.createElement('span');
        content.classList.add('fluent-read-single-content');
        content.setAttribute('data-fr-translation-owned', 'true');
        content.textContent = 'apple';
        shadow.appendChild(content);
        registerVisibleTranslationRoot(slotHost, shadow);
        mounted(harness);
        await settle(harness);
        const fuzzy = [...(harness.window.CSS as {highlights: Map<string, Set<{toString(): string}>>}).highlights.get('fluentread-wordsource-state-fuzzy') ?? []];
        expect(fuzzy.map(range => range.toString())).toContain('apple');
        expect(harness.document.body.textContent).toContain('dog');
    });

    it('缓存 storage 变化驱动重建；样式随颜色配置更新', async () => {
        const harness = makeHarness('<p>apple dog</p>', {cache: {apple: 1}});
        mounted(harness);
        await settle(harness);
        expect(highlightNames(harness.window)).toContain('fluentread-wordsource-state-fuzzy');
        // 手动触发 storage 变化：新增 no 词
        harness.store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: 2, words: {apple: 1, dog: 2}});
        harness.storageListeners[0]({[WORD_SOURCE_CACHE_KEY]: {newValue: harness.store.get(WORD_SOURCE_CACHE_KEY)}}, 'local');
        await settle(harness);
        expect(highlightNames(harness.window)).toContain('fluentread-wordsource-state-no');
        // 配置订阅：no 颜色变化 → 重装扫描器 → 样式文本更新
        mockStore.config.wordSourceStateNoColor = '#123456';
        for (const listener of [...mockStore.listeners]) listener(mockStore.config);
        await settle(harness);
        const style = harness.document.getElementById('fluent-read-page-styles');
        const injected = [...harness.document.querySelectorAll('style[data-fr-wordsource-style]')].map(item => item.textContent ?? '').join('');
        expect(injected).toContain('#123456');
        expect(style === null || !(style.textContent ?? '').includes('wordsource')).toBe(true);
    });

    it('重复挂载、无痕、油猴与开关关闭均为 no-op', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mounted(harness);
        await vi.waitFor(() => expect(harness.storageListeners.length).toBe(1));
        // 重复挂载：owner 已存在 → 不再注册监听
        mounted(harness);
        expect(harness.storageListeners.length).toBe(1);
        unmountWordSourceHighlight();
        // 无痕
        mockBrowser.extension.inIncognitoContext = true;
        mounted(harness);
        expect(harness.storageListeners.length).toBe(1);
        // 油猴构建
        mockBrowser.extension.inIncognitoContext = false;
        vi.stubEnv('BROWSER', 'userscript');
        mounted(harness);
        expect(harness.storageListeners.length).toBe(1);
        vi.unstubAllEnvs();
        // 开关关闭
        mockStore.config.wordSourceHighlightEnabled = false;
        mounted(harness);
        expect(harness.storageListeners.length).toBe(1);
        mockStore.config.wordSourceHighlightEnabled = true;
    });

    it('apiUrl 非法或状态读取失败时保持静止', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mockStore.config.wordSourceApiUrl = '::::';
        mounted(harness);
        await settle(harness);
        expect(highlightNames(harness.window)).toEqual([]);
        // sendMessage 拒绝：同样静止
        unmountWordSourceHighlight();
        mockStore.config.wordSourceApiUrl = ORIGIN;
        mockBrowser.runtime.sendMessage = vi.fn(async () => {throw new Error('background gone');});
        mockBrowser.storage.onChanged.addListener = vi.fn((listener: (changes: Record<string, unknown>, area: string) => void) => {harness.storageListeners.push(listener);});
        mounted(harness);
        await settle(harness);
        expect(mockBrowser.runtime.sendMessage).toHaveBeenCalled();
        expect(highlightNames(harness.window)).toEqual([]);
    });

    it('遗留 http 回环 apiUrl 一律静止：不安装扫描器，也不向后台读状态', async () => {
        // 开发期回环例外已移除：内容侧静止门按严格 HTTPS 口径复核，http 地址按未配置处理。
        for (const apiUrl of ['http://127.0.0.1:8801', 'http://localhost:8801', 'http://[::1]:8801']) {
            unmountWordSourceHighlight();
            const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
            mockStore.config.wordSourceApiUrl = apiUrl;
            mounted(harness);
            await settle(harness);
            expect(harness.sendMessage).not.toHaveBeenCalled();
            expect(highlightNames(harness.window)).toEqual([]);
        }
        mockStore.config.wordSourceApiUrl = ORIGIN;
    });

    it('缓存消息返回 undefined（尚未同步过）时不产生高亮', async () => {
        const harness = makeHarness('<p>apple</p>');
        mounted(harness);
        await settle(harness);
        expect(highlightNames(harness.window)).toEqual([]);
        expect(harness.document.querySelectorAll('style[data-fr-wordsource-style]')).toHaveLength(0);
    });

    it('缓存消息读取失败时已验证主机仍装配扫描器，只是无词可标', async () => {
        const harness = makeHarness('<p>apple</p>');
        const sendMessage = mockBrowser.runtime.sendMessage as ReturnType<typeof vi.fn>;
        sendMessage.mockImplementation(async (message: unknown) => {
            if ((message as {type?: string} | undefined)?.type === WORD_SOURCE_READ_CACHE_MESSAGE) throw new Error('storage unavailable');
            return {lastSuccessAt: 1, verifiedHost: ORIGIN};
        });
        mounted(harness);
        await settle(harness);
        expect(sendMessage.mock.calls.some(([message]) => (message as {type?: string})?.type === WORD_SOURCE_READ_CACHE_MESSAGE)).toBe(true);
        expect(highlightNames(harness.window)).toEqual([]);
        expect(harness.document.querySelectorAll('style[data-fr-wordsource-style]')).toHaveLength(0);
    });

    it('后台首次未就绪时按退避重试，恢复后自动补装高亮', async () => {
        const harness = makeHarness('<p>apple</p>');
        const sendMessage = mockBrowser.runtime.sendMessage as ReturnType<typeof vi.fn>;
        let stateAttempts = 0;
        sendMessage.mockImplementation(async (message: unknown) => {
            const type = (message as {type?: string} | undefined)?.type;
            if (type === WORD_SOURCE_READ_STATE_MESSAGE) {
                stateAttempts += 1;
                if (stateAttempts === 1) throw new Error('service worker not ready');
                return {lastSuccessAt: 1, verifiedHost: ORIGIN};
            }
            return {fetchedAt: 1, words: {apple: 1}};
        });
        mounted(harness);
        await settle(harness);
        expect(stateAttempts).toBeGreaterThan(1);
        expect(highlightNames(harness.window)).toContain('fluentread-wordsource-state-fuzzy');
    });

    it('缓存消息失败后按退避重试，恢复后补上词表', async () => {
        const harness = makeHarness('<p>apple</p>');
        const sendMessage = mockBrowser.runtime.sendMessage as ReturnType<typeof vi.fn>;
        let cacheAttempts = 0;
        sendMessage.mockImplementation(async (message: unknown) => {
            const type = (message as {type?: string} | undefined)?.type;
            if (type === WORD_SOURCE_READ_CACHE_MESSAGE) {
                cacheAttempts += 1;
                if (cacheAttempts === 1) throw new Error('storage unavailable');
                return {fetchedAt: 1, words: {apple: 1}};
            }
            return {lastSuccessAt: 1, verifiedHost: ORIGIN};
        });
        mounted(harness);
        await settle(harness);
        expect(cacheAttempts).toBeGreaterThan(1);
        expect(highlightNames(harness.window)).toContain('fluentread-wordsource-state-fuzzy');
    });

    it('重试定时器已排定时新的失败不再重排：到点后仍只执行原本那一次补装', async () => {
        const harness = makeHarness('<p>apple</p>');
        const sendMessage = vi.fn(async () => {throw new Error('background gone');});
        mockBrowser.runtime.sendMessage = sendMessage;
        mounted(harness);
        await vi.advanceTimersByTimeAsync(0);
        const afterInitialFailure = sendMessage.mock.calls.length;
        expect(afterInitialFailure).toBe(1);
        // 首次失败的 250ms 退避仍挂起时再触发一次重组：第二次失败命中「已排定即返回」，
        // 不得重置或叠加定时器，否则退避窗口会被页面事件无限延长。
        harness.storageListeners[0]({[WORD_SOURCE_STATE_KEY]: {newValue: {}}}, 'local');
        await vi.advanceTimersByTimeAsync(0);
        expect(sendMessage.mock.calls.length).toBe(afterInitialFailure + 1);
        await vi.advanceTimersByTimeAsync(249);
        expect(sendMessage.mock.calls.length).toBe(afterInitialFailure + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(sendMessage.mock.calls.length).toBe(afterInitialFailure + 2);
        expect(highlightNames(harness.window)).toEqual([]);
    });

    it('重试有界：后台长期不可用时不无限排定定时器', async () => {
        const harness = makeHarness('<p>apple</p>');
        const sendMessage = vi.fn(async () => {throw new Error('background gone');});
        mockBrowser.runtime.sendMessage = sendMessage;
        mounted(harness);
        await settle(harness, 40);
        const calls = sendMessage.mock.calls.length;
        await settle(harness, 20);
        expect(sendMessage.mock.calls.length).toBe(calls);
        expect(highlightNames(harness.window)).toEqual([]);
    });

    it('卸载或上下文失效后到点的退避不再发起重组', async () => {
        const harness = makeHarness('<p>apple</p>');
        const sendMessage = vi.fn(async () => {throw new Error('background gone');});
        mockBrowser.runtime.sendMessage = sendMessage;
        mounted(harness);
        await vi.advanceTimersByTimeAsync(10);
        const beforeDispose = sendMessage.mock.calls.length;
        unmountWordSourceHighlight();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sendMessage.mock.calls.length).toBe(beforeDispose);
        // 上下文失效（未卸载、定时器已到点）：回调自检 current() 后直接返回。
        const invalid = {isInvalid: false, onInvalid: () => undefined};
        mountWordSourceHighlight(
            invalid as never,
            {aborted: false, addEventListener: vi.fn(), removeEventListener: vi.fn()} as unknown as AbortSignal,
            {readTranslationRoot: readVisibleTranslationRoot, shouldSkipElement: () => false},
        );
        await vi.advanceTimersByTimeAsync(10);
        const beforeInvalid = sendMessage.mock.calls.length;
        invalid.isInvalid = true;
        await vi.advanceTimersByTimeAsync(2000);
        expect(sendMessage.mock.calls.length).toBe(beforeInvalid);
    });

    it('广播消息与缓存 storage 变化都会触发重建', async () => {        const harness = makeHarness('<p>apple dog</p>', {cache: {apple: 1}});
        mounted(harness);
        await vi.waitFor(() => {
            harness.drain();
            expect(highlightNames(harness.window)).toContain('fluentread-wordsource-state-fuzzy');
        });
        const onMessageListener = mockBrowser.runtime.onMessage.addListener.mock.calls[0][0] as (message: unknown) => void;
        harness.store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: 3, words: {apple: 1, dog: 2}});
        const callsBefore = (mockBrowser.runtime.sendMessage as ReturnType<typeof vi.fn>).mock.calls.length;
        onMessageListener({type: 'wordSourceCacheChanged'});
        await settle(harness);
        expect((mockBrowser.runtime.sendMessage as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(callsBefore);
    });

    it('监听注册失败时回滚挂载并向上抛出', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mockBrowser.storage.onChanged.addListener = vi.fn(() => {throw new Error('listener registry broken');});
        expect(() => mounted(harness)).toThrow('listener registry broken');
        // 回滚后可重新挂载
        mockBrowser.storage.onChanged.addListener = vi.fn((listener: (changes: Record<string, unknown>, area: string) => void) => {harness.storageListeners.push(listener);});
        mounted(harness);
        expect(harness.storageListeners.length).toBe(1);
    });

    it('注册期间信号立即中止时回滚且不再装配', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        const abortListener = vi.fn();
        const signal = {aborted: false, addEventListener: vi.fn((_type: string, listener: () => void) => {abortListener.mockImplementationOnce(listener); listener();}), removeEventListener: vi.fn()} as unknown as AbortSignal;
        mountWordSourceHighlight({isInvalid: false, onInvalid: () => undefined} as never, signal, {
            readTranslationRoot: readVisibleTranslationRoot, shouldSkipElement: () => false,
        });
        expect(mockBrowser.storage.onChanged.removeListener).toHaveBeenCalled();
        expect(highlightNames(harness.window)).toEqual([]);
        void abortListener;
    });

    it('监听器的全部过滤分支：区域、键、消息类型、开关与已卸载状态', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mounted(harness);
        await settle(harness);
        expect(highlightNames(harness.window)).toContain('fluentread-wordsource-state-fuzzy');
        const sendMessage = mockBrowser.runtime.sendMessage as ReturnType<typeof vi.fn>;
        const callsAfterMount = sendMessage.mock.calls.length;
        const storageListener = harness.storageListeners[0];
        const onMessageListener = mockBrowser.runtime.onMessage.addListener.mock.calls[0][0] as (message: unknown) => void;
        const configListener = mockStore.listeners[0];
        // 1) 非 local 区域：不重建
        storageListener({[WORD_SOURCE_CACHE_KEY]: {newValue: {}}}, 'session');
        expect(sendMessage.mock.calls.length).toBe(callsAfterMount);
        // 2) local 区域但无关键：不重建
        storageListener({['fluentread:other-key']: {newValue: 1}}, 'local');
        expect(sendMessage.mock.calls.length).toBe(callsAfterMount);
        // 3) 广播消息类型不符：不重建
        onMessageListener({type: 'something-else'});
        expect(sendMessage.mock.calls.length).toBe(callsAfterMount);
        // 4) 配置监听在开关关闭时：不重建
        mockStore.config.wordSourceHighlightEnabled = false;
        configListener(mockStore.config);
        expect(sendMessage.mock.calls.length).toBe(callsAfterMount);
        mockStore.config.wordSourceHighlightEnabled = true;
        // 5) 已卸载后：广播与配置变化都不重建
        unmountWordSourceHighlight();
        const callsAfterUnmount = sendMessage.mock.calls.length;
        onMessageListener({type: 'wordSourceCacheChanged'});
        configListener(mockStore.config);
        storageListener({[WORD_SOURCE_CACHE_KEY]: {newValue: {}}}, 'local');
        expect(sendMessage.mock.calls.length).toBe(callsAfterUnmount);
    });

    it('配置地址为 http 时 currentOrigin 拒绝并保持静止（不读状态）', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mockStore.config.wordSourceApiUrl = 'http://word-source.example:9443';
        mounted(harness);
        await settle(harness);
        expect(mockBrowser.runtime.sendMessage).not.toHaveBeenCalled();
        expect(highlightNames(harness.window)).toEqual([]);
    });

    it('重组期间又有新触发：旧代次结果作废，新代次落地', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        let release!: (value: unknown) => void;
        const blocked = new Promise<unknown>(resolve => {release = resolve;});
        mockBrowser.runtime.sendMessage = vi.fn((message: unknown) => (message as {type?: string} | undefined)?.type === WORD_SOURCE_READ_CACHE_MESSAGE
            ? Promise.resolve(harness.store.get(WORD_SOURCE_CACHE_KEY))
            : blocked) as never;
        mounted(harness);
        await vi.advanceTimersByTimeAsync(0);
        // 第一次重组还挂在状态读取上；此时新触发进入代次 2
        harness.storageListeners[0]({[WORD_SOURCE_STATE_KEY]: {newValue: {}}}, 'local');
        await vi.advanceTimersByTimeAsync(0);
        release({lastSuccessAt: 1, verifiedHost: ORIGIN});
        await settle(harness);
        expect(highlightNames(harness.window)).toContain('fluentread-wordsource-state-fuzzy');
    });

    it('verified 丢失时卸载扫描器回到静止', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mounted(harness);
        await settle(harness);
        expect(highlightNames(harness.window)).toContain('fluentread-wordsource-state-fuzzy');
        mockBrowser.runtime.sendMessage = vi.fn(async (message: unknown) => ((message as {type?: string} | undefined)?.type === WORD_SOURCE_READ_CACHE_MESSAGE
            ? harness.store.get(WORD_SOURCE_CACHE_KEY)
            : {lastSuccessAt: 1, verifiedHost: 'https://other.example.com'}));
        harness.storageListeners[0]({[WORD_SOURCE_STATE_KEY]: {newValue: {}}}, 'local');
        await settle(harness);
        expect(highlightNames(harness.window)).toEqual([]);
    });

    it('令牌更换广播后后台派生未验证状态：已有页卸载高亮且不再读缓存，新页同样静止', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mounted(harness);
        await settle(harness);
        expect(highlightNames(harness.window)).toContain('fluentread-wordsource-state-fuzzy');
        // 令牌清空/更换：后台读状态派生为 verifiedHost ''（令牌与其指纹都不会下发到页面）。
        const sendMessage = vi.fn(async (message: unknown) => ((message as {type?: string} | undefined)?.type === WORD_SOURCE_READ_CACHE_MESSAGE
            ? harness.store.get(WORD_SOURCE_CACHE_KEY)
            : {lastSuccessAt: 1, verifiedHost: ''}));
        mockBrowser.runtime.sendMessage = sendMessage as never;
        const onMessageListener = mockBrowser.runtime.onMessage.addListener.mock.calls[0][0] as (message: unknown) => void;
        onMessageListener({type: 'wordSourceCacheChanged'});
        await settle(harness);
        expect(highlightNames(harness.window)).toEqual([]);
        expect(sendMessage.mock.calls.some(([message]) => (message as {type?: string})?.type === WORD_SOURCE_READ_CACHE_MESSAGE)).toBe(false);
        // 新页面：同一派生结论下不安装扫描器。
        unmountWordSourceHighlight();
        const fresh = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mockBrowser.runtime.sendMessage = vi.fn(async () => ({lastSuccessAt: 1, verifiedHost: ''})) as never;
        mounted(fresh);
        await settle(fresh);
        expect(highlightNames(fresh.window)).toEqual([]);
    });

    it('读缓存返回未验证哨兵：已验证主机也不安装扫描器', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mockBrowser.runtime.sendMessage = vi.fn(async (message: unknown) => ((message as {type?: string} | undefined)?.type === WORD_SOURCE_READ_CACHE_MESSAGE
            ? WORD_SOURCE_CACHE_UNVERIFIED
            : {lastSuccessAt: 1, verifiedHost: ORIGIN})) as never;
        mounted(harness);
        await settle(harness);
        expect(highlightNames(harness.window)).toEqual([]);
        expect(harness.document.querySelectorAll('style[data-fr-wordsource-style]')).toHaveLength(0);
    });

    it('已安装后读缓存发现验证失效：立即卸载扫描器，即使广播晚到也不重亮旧词表', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mounted(harness);
        await settle(harness);
        expect(highlightNames(harness.window)).toContain('fluentread-wordsource-state-fuzzy');
        // 令牌清空后的迟到窗口：状态读仍可能返回已验证，但后台在读取缓存时复核并返回哨兵。
        mockBrowser.runtime.sendMessage = vi.fn(async (message: unknown) => ((message as {type?: string} | undefined)?.type === WORD_SOURCE_READ_CACHE_MESSAGE
            ? WORD_SOURCE_CACHE_UNVERIFIED
            : {lastSuccessAt: 1, verifiedHost: ORIGIN})) as never;
        harness.storageListeners[0]({[WORD_SOURCE_CACHE_KEY]: {newValue: {words: {apple: 1}}}}, 'local');
        await settle(harness);
        expect(highlightNames(harness.window)).toEqual([]);
        expect(harness.document.querySelectorAll('style[data-fr-wordsource-style]')).toHaveLength(0);
        // 缓存 storage 里旧词表还在：再次触发仍然不重亮（失效结论是确定性的，不重试）。
        harness.storageListeners[0]({[WORD_SOURCE_CACHE_KEY]: {newValue: {words: {apple: 1}}}}, 'local');
        await settle(harness);
        expect(highlightNames(harness.window)).toEqual([]);
    });

    it('同帧多次触发合并为一次重组', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mounted(harness);
        await settle(harness);
        const sendMessage = mockBrowser.runtime.sendMessage as ReturnType<typeof vi.fn>;
        const stateReads = (): number => sendMessage.mock.calls
            .filter(([message]) => (message as {type?: string} | undefined)?.type === 'wordSourceReadState').length;
        const before = stateReads();
        harness.storageListeners[0]({[WORD_SOURCE_CACHE_KEY]: {newValue: {}}}, 'local');
        harness.storageListeners[0]({[WORD_SOURCE_CACHE_KEY]: {newValue: {}}}, 'local');
        await settle(harness);
        expect(stateReads()).toBe(before + 1);
    });

    it('卸载时站点已替换的高亮注册项保留归属', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mounted(harness);
        await vi.waitFor(() => {
            harness.drain();
            expect(highlightNames(harness.window)).toContain('fluentread-wordsource-state-fuzzy');
        });
        const css = harness.window.CSS as {highlights: Map<string, Set<unknown>>};
        const foreign = new Set<unknown>();
        css.highlights.set('fluentread-wordsource-state-fuzzy', foreign);
        unmountWordSourceHighlight();
        expect(css.highlights.get('fluentread-wordsource-state-fuzzy')).toBe(foreign);
    });

    it('卸载清理：storage/onMessage/配置订阅全部解除，扫描器高亮删除', async () => {
        const harness = makeHarness('<p>apple</p>', {cache: {apple: 1}});
        mounted(harness);
        await settle(harness);
        expect(highlightNames(harness.window)).toContain('fluentread-wordsource-state-fuzzy');
        unmountWordSourceHighlight();
        vi.useRealTimers();
        await new Promise(resolve => {setTimeout(resolve, 10);});
        vi.useFakeTimers();
        expect(highlightNames(harness.window)).toEqual([]);
        harness.storageListeners[0]({[WORD_SOURCE_CACHE_KEY]: {newValue: {apple: 1, dog: 2}}}, 'local');
        await settle(harness);
        expect(highlightNames(harness.window)).toEqual([]);
    });
});
