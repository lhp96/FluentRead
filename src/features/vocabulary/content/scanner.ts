/**
 * @file src/features/vocabulary/content/scanner.ts
 * 文件职责：在阅读期间绘制收藏表达并协调动态网页、滚动、点击与失效清理。
 * 主要内容：按约 4ms 或工作检查点预算分帧扫描并取消旧工作，支持将遍历和 MutationObserver 严格限定在可选 scopeRoot 内以隔绝外部界面变更，完成后替换绘制；滚动与尺寸变化在扫描完成时按最终视口补扫，持续滚动下最多作废一轮、之后每轮提交进展，避免每轮都在提交前被作废；词条身份、表达与顺序未变时复用匹配索引，每次仍复制最新记录并重扫；复用文档公共规则，仅为缺失规则及命中 Shadow 根装样式，完整释放资源并保留宿主点击。高亮注册名、样式标记、样式文本与条目类型由调用方注入，「再次相遇」经 installReencounterScanner 以默认参数复用同一机制。
 * 模块边界：不访问数据库、配置或模型，不截获链接、输入或选区，不记录掌握状态；生命周期和卡片展示由内容挂载器注入。
 */
import {createExpressionIndex, type ExpressionIndex, type ReencounterEntry} from '../domain/reencounter';
import {scanReadingExpressionsWork, type ReadingScan, type ReencounterOccurrence, type ReadingScanOptions, type ScanEntry} from './readingText';
import css from '@/src/ui/styles/vocabulary-reencounter.css?inline';

export const REENCOUNTER_HIGHLIGHT = 'fluentread-vocabulary-reencounter';
type PaintWindow = Omit<Window & typeof globalThis, 'Highlight' | 'CSS'> & {
    Highlight?: new (...ranges: Range[]) => Set<Range>;
    CSS?: {highlights?: Map<string, Set<Range>>};
};
export interface ExpressionScanner<E extends ScanEntry> {
    setEntries: (entries: readonly E[]) => void;
    refresh: () => void;
    dispose: () => void;
}

export interface ReencounterScanner extends ExpressionScanner<ReencounterEntry> {}

export interface ExpressionScannerOptions<E extends ScanEntry> {
    /** 命中绘制到哪个高亮注册名；同一特性可按条目返回不同注册名（例如词源四状态各一把）。 */
    highlightName: (entry: E) => string;
    /** 注入样式 <style> 的 data-fr-* 标记，标识该样式的归属特性。 */
    styleMarker: string;
    /** 注入的 ::highlight() 样式文本（含字面色值）。 */
    css: string;
    scopeRoot?: Element;
    /** 传给收集器的放行谓词与额外根；缺省与「再次相遇」现状一致。 */
    scanOptions?: ReadingScanOptions;
}

/** 只移除端点落在指定节点上的 Range；Range 集合与注册表是同一对象，删除即停止绘制。 */
export function removeRangesForNode(paints: Iterable<Set<Range>>, target: Node): void {
    for (const paint of paints) {
        for (const range of [...paint]) {
            if (range.startContainer === target || range.endContainer === target) paint.delete(range);
        }
    }
}

const TRANSLATION_OWNED = '[data-fr-translation-owned="true"]';
const SCAN_DELAY_MS = 180;
const TRANSLATION_SCAN_DELAY_MS = 30;
const VIEWPORT_RESCAN_DELAY_MS = 0;
/** 译文容器内的变更：译文刚落地、用户正在看这几段，用更短的合并窗口尽快贴上高亮。 */
export function isTranslationMutation(record: Pick<MutationRecord, 'type' | 'target' | 'addedNodes' | 'removedNodes'>): boolean {
    const elementOf = (node: Node): Element | null => node.nodeType === 1 ? node as Element : node.parentElement;
    if (elementOf(record.target)?.closest(TRANSLATION_OWNED)) return true;
    if (record.type !== 'childList') return false;
    // 记录里出现译文节点即视为译文变更：真浏览器看 addedNodes，部分实现只给 removedNodes。
    return [...record.addedNodes, ...record.removedNodes].some(node => Boolean(elementOf(node)?.closest(TRANSLATION_OWNED)));
}

export function installExpressionScanner<E extends ScanEntry>(document: Document, callbacks: {
    changed: (occurrences: ReencounterOccurrence<E>[]) => void;
    /** 提供即注册点击监听；不提供则零点击交互。 */
    open?: (occurrence: ReencounterOccurrence<E>) => void;
}, options: ExpressionScannerOptions<E>): ExpressionScanner<E> {
    const view = document.defaultView as unknown as PaintWindow;
    const registry = view.CSS?.highlights;
    const paints = new Map<string, Set<Range>>();
    const styles = new Map<Document | ShadowRoot, HTMLStyleElement>();
    const observers = new Map<Node, MutationObserver>();
    const primaryObserveRoot: Node = options.scopeRoot ?? document;
    let entries: readonly E[] = [];
    let index: ExpressionIndex = createExpressionIndex([]);
    // 交替保存 id、term 的标量；命中回调可拿到条目对象，不能用那些可变对象判断索引是否仍有效。
    let indexedTerms: readonly string[] = [];
    const empty: ReencounterOccurrence<E>[] = [];
    let occurrences = empty;
    const occurrencesByElement = new Map<Element, ReencounterOccurrence<E>[]>();
    const directRootOccurrences = new Map<Document | ShadowRoot, ReencounterOccurrence<E>[]>();
    let notifying = false;
    let timer: number | undefined;
    let frame: number | undefined;
    let work: Generator<undefined, ReadingScan<E>> | undefined;
    let viewportChanged = false;
    // 本轮视口变化已经作废过一轮扫描：持续滚动时下一轮直接提交，保证有限时间内有进展；
    // 安静的一轮扫描（无视口变化）后复位，让下一次滚动仍能先丢弃一轮旧裁剪结果。
    let viewportRescan = false;
    let generation = 0;
    let disposed = false;
    const owned = (node: Node): boolean => {
        const element = node.nodeType === 1 ? node as Element : node.parentElement;
        // 再遇样式标记显式列出以保持现状；其余特性的样式标记按注入值一并视作扩展自有节点。
        return Boolean(element?.closest(`[data-fr-reencounter-style],[data-fluent-read-ui],[id^="fluent-read-"],[${options.styleMarker}],.fluent-read-loading,[data-fluentread-pdf-decoration]`));
    };
    const irrelevant = (node: Node): boolean => owned(node) || (node.nodeType === 1 && (node as Element).matches('script,style,link,meta'));
    function notify(): void {
        if (notifying) return;
        notifying = true;
        const delivered = new Set<ReencounterOccurrence<E>[]>();
        try {
            // 重入只交付新状态；同一个空状态不会向写入者反复回声。
            while (!delivered.has(occurrences)) {
                const next = occurrences; delivered.add(next);
                try {callbacks.changed([...next]);} catch { /* 可选卡片失败不能阻断扫描和资源清理。 */ }
            }
        } finally {notifying = false;}
    }
    function clear(): void {
        for (const paint of paints.values()) paint.clear();
        occurrences = empty;
        occurrencesByElement.clear();
        directRootOccurrences.clear();
        notify();
    }
    function cancelWork(): void {
        generation += 1;
        viewportChanged = false;
        if (frame !== undefined) view.cancelAnimationFrame(frame);
        frame = undefined;
        const pending = work; work = undefined;
        pending?.return({occurrences: empty, roots: [document]});
    }
    function schedule(delay = SCAN_DELAY_MS): void {
        if (disposed) return;
        cancelWork();
        if (timer !== undefined) return;
        timer = view.setTimeout(scan, delay);
    }
    function onViewportChange(): void {
        // 已裁掉的离屏段落可能刚进入视口。让当前帧继续绘制；整轮结束后按最终视口补扫一次。
        // 持续滚动时只让第一轮被作废，之后每轮照常提交，避免扫描一直重开、页面长时间没有新绘制。
        if (work) viewportChanged = true;
        else schedule();
    }
    function observe(root: Node): void {
        if (observers.has(root)) return;
        const observer = new view.MutationObserver(records => {
            const relevant = records.filter(record => !irrelevant(record.target) && (record.type !== 'childList'
                || [...record.addedNodes, ...record.removedNodes].some(node => !irrelevant(node))));
            if (!relevant.length) return;
            // 文本被改写时 Live Range 端点会被钳制到新长度，可能画到错位的字上：只移除落在该节点上的
            // Range，不整体清屏——其余高亮保留到下一次 commit 原子替换，避免整页闪一下。
            for (const record of relevant) removeRangesForNode(paints.values(), record.target);
            // 译文插入/替换走 30ms 快通道；普通正文变更仍用 180ms，避免长页面被频繁重扫拖慢。
            schedule(relevant.some(isTranslationMutation) ? TRANSLATION_SCAN_DELAY_MS : SCAN_DELAY_MS);
        });
        observer.observe(root, {childList: true, subtree: true, characterData: true, attributes: true,
            attributeFilter: ['hidden', 'aria-hidden', 'contenteditable', 'translate', 'class', 'style', 'inert']});
        observers.set(root, observer);
    }
    function scan(): void {
        timer = undefined;
        if (disposed) return;
        work = scanReadingExpressionsWork<E>(document, entries, index, observe, options.scopeRoot, options.scanOptions);
        advance(generation);
    }
    function advance(owner: number): void {
        if (disposed || owner !== generation || !work) return;
        frame = undefined;
        const started = view.performance.now();
        for (let steps = 0; steps < 16_384; steps += 1) {
            const step = work.next();
            if (step.done) {
                work = undefined;
                const viewportMoved = viewportChanged;
                viewportChanged = false;
                // 第一轮只在完成时发现视口变过：丢弃这轮旧裁剪结果并按最终视口重扫一次，避免先提交
                // 过期的空/部分结果。持续滚动时后续轮次不能再被丢弃，否则每轮都在提交前作废、新视口
                // 永远等不到绘制；这里直接提交进展并立刻按最终视口再补一轮。
                if (viewportMoved && !viewportRescan) {
                    viewportRescan = true;
                    schedule(VIEWPORT_RESCAN_DELAY_MS);
                    return;
                }
                if (!viewportMoved) viewportRescan = false;
                commit(step.value);
                if (viewportMoved) schedule(VIEWPORT_RESCAN_DELAY_MS);
                return;
            }
            if ((steps & 63) === 63 && view.performance.now() - started >= 4) break;
        }
        frame = view.requestAnimationFrame(() => advance(owner));
    }
    function commit(result: ReadingScan<E>): void {
        for (const paint of paints.values()) paint.clear();
        occurrences = result.occurrences.length ? result.occurrences : empty;
        occurrencesByElement.clear();
        directRootOccurrences.clear();
        for (const occurrence of occurrences) {
            const elements = new Set<Element>();
            let hasDirectRootRange = false;
            for (const range of occurrence.ranges) {
                const parent = range.startContainer.parentElement;
                if (parent) elements.add(parent);
                else hasDirectRootRange = true;
            }
            for (const element of elements) {
                const list = occurrencesByElement.get(element);
                if (list) list.push(occurrence);
                else occurrencesByElement.set(element, [occurrence]);
            }
            if (hasDirectRootRange) {
                const list = directRootOccurrences.get(occurrence.root);
                if (list) list.push(occurrence);
                else directRootOccurrences.set(occurrence.root, [occurrence]);
            }
        }
        const roots = new Set(result.roots);
        const observedRoots = new Set<Node>();
        for (const root of roots) observedRoots.add(root === document ? primaryObserveRoot : root);
        // 核对实际规则内容，不能因宿主恰好使用相同 id 就跳过必要绘制。
        const sharedRules = document.getElementById('fluent-read-page-styles')?.textContent?.includes(options.css);
        const paintedRoots = new Set<Document | ShadowRoot>();
        for (const occurrence of occurrences) {
            paintedRoots.add(occurrence.root);
            const name = options.highlightName(occurrence.entry);
            let paint = paints.get(name);
            if (!paint && registry && view.Highlight) {paint = new view.Highlight(); paints.set(name, paint);}
            for (const range of occurrence.ranges) paint?.add(range);
        }
        for (const [root, observer] of observers) if (!observedRoots.has(root)) { observer.disconnect(); observers.delete(root); }
        for (const [root, style] of styles) if (!paintedRoots.has(root) || (root === document && sharedRules)) { style.remove(); styles.delete(root); }
        for (const root of roots) {
            if (paints.size > 0 && paintedRoots.has(root) && !(root === document && sharedRules) && !styles.has(root)) {
                const style = document.createElement('style');
                style.setAttribute(options.styleMarker, 'true'); style.textContent = options.css;
                (root.nodeType === 9 ? document.documentElement : root).appendChild(style);
                styles.set(root, style);
            }
            observe(root === document ? primaryObserveRoot : root);
        }
        if (registry) for (const [name, paint] of paints) registry.set(name, paint);
        notify();
    }
    function matchClickedOccurrence(
        list: readonly ReencounterOccurrence<E>[] | undefined,
        root: Node,
        clientX: number,
        clientY: number,
    ): ReencounterOccurrence<E> | undefined {
        if (!list) return undefined;
        return list.find(occurrence => occurrence.root === root && occurrence.ranges.some(range => {
            if (!range.startContainer.isConnected) return false;
            for (const rect of range.getClientRects()) if (rect.width > 0 && rect.height > 0
                && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) return true;
            return false;
        }));
    }
    const REENCOUNTER_CLICK_EXCLUDED_SELECTOR = [
        'a', 'button', 'summary', 'label', 'input', 'textarea', 'select', 'video', 'audio',
        '[role="button"]', '[role="link"]', '[role="textbox"]', '[role="searchbox"]',
        '[role="combobox"]', '[role="spinbutton"]', '[role="tab"]', '[role="checkbox"]',
        '[role="menuitem"]', '[role="option"]', '[role="switch"]', '[role="treeitem"]',
        '[contenteditable]:not([contenteditable="false"])',
    ].join(',');
    function click(event: MouseEvent): void {
        if (event.defaultPrevented || event.button !== 0 || event.detail > 1
            || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey
            || document.getSelection()?.isCollapsed === false) return;
        const target = event.composedPath().find(node => node instanceof view.Element) as Element | undefined;
        if (!target || owned(target) || target.closest(REENCOUNTER_CLICK_EXCLUDED_SELECTOR)) return;
        const root = target.getRootNode();
        // 优先按命中元素 O(1) 定位局部高亮，避免每次点击对整页至多 300 个 Range 触发同步 getClientRects 回流。
        const hit = matchClickedOccurrence(occurrencesByElement.get(target), root, event.clientX, event.clientY)
            ?? matchClickedOccurrence(directRootOccurrences.get(root as Document | ShadowRoot), root, event.clientX, event.clientY);
        if (hit) {try {callbacks.open?.(hit);} catch { /* 保留宿主点击交付。 */ }}
    }
    function onScroll(event: Event): void {
        if (!entries.length) return;
        const target = event.target;
        if (target instanceof view.Element && target !== document.documentElement && target !== document.body &&
            (owned(target) || target.matches('textarea,input,select,pre,code,[contenteditable]:not([contenteditable="false"])'))) {
            return;
        }
        onViewportChange();
    }
    const reload = (): void => schedule();
    if (callbacks.open) document.addEventListener('click', click);
    document.addEventListener('scroll', onScroll, {capture: true, passive: true});
    document.addEventListener('fluentread-route-change', reload);
    document.addEventListener('fluentread-open-shadow-root', reload, true);
    view.addEventListener('resize', onViewportChange, {passive: true});
    // 无条目时也观察正文，随后收藏变更通过 setEntries 更新同一实例。
    observe(primaryObserveRoot);
    return {
        setEntries(next) {
            if (disposed) return;
            cancelWork();
            entries = next.map(entry => ({...entry}));
            const sameTerms = indexedTerms.length === entries.length * 2 && entries.every((entry, offset) =>
                indexedTerms[offset * 2] === entry.id && indexedTerms[offset * 2 + 1] === entry.term);
            if (!sameTerms) {
                index = createExpressionIndex(entries);
                const terms: string[] = [];
                for (const entry of entries) terms.push(entry.id, entry.term);
                indexedTerms = terms;
            }
            // 词条元数据变化也重扫一次（绘制保留，不闪）；只有词条集合真正变化才清屏。
            if (sameTerms) schedule();
            else { clear(); schedule(); }
        },
        refresh: reload,
        dispose() {
            if (disposed) return;
            disposed = true;
            if (timer !== undefined) view.clearTimeout(timer);
            timer = undefined;
            cancelWork();
            for (const observer of observers.values()) observer.disconnect();
            observers.clear();
            for (const style of styles.values()) style.remove();
            styles.clear();
            if (registry) for (const [name, paint] of paints) if (registry.get(name) === paint) registry.delete(name);
            if (callbacks.open) document.removeEventListener('click', click);
            document.removeEventListener('scroll', onScroll, true);
            document.removeEventListener('fluentread-route-change', reload);
            document.removeEventListener('fluentread-open-shadow-root', reload, true);
            view.removeEventListener('resize', onViewportChange);
            entries = []; indexedTerms = []; index = createExpressionIndex([]);
            clear();
        },
    };
}

/** 「再次相遇」的默认参数薄壳：注册名、样式标记与样式文本固定，点击打开对照卡片。 */
export function installReencounterScanner(document: Document, callbacks: {
    changed: (occurrences: ReencounterOccurrence<ReencounterEntry>[]) => void;
    open: (occurrence: ReencounterOccurrence<ReencounterEntry>) => void;
}, options?: {scopeRoot?: Element}): ReencounterScanner {
    return installExpressionScanner<ReencounterEntry>(document, callbacks, {
        highlightName: () => REENCOUNTER_HIGHLIGHT,
        styleMarker: 'data-fr-reencounter-style',
        css,
        scopeRoot: options?.scopeRoot,
    });
}
