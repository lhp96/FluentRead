/**
 * @file src/features/vocabulary/content/readingText.ts
 * 文件职责：只读收集网页与开放 Shadow DOM 的可读正文，将收藏命中转为原生文字范围。
 * 主要内容：以可关闭的工作迭代器按可选 scopeRoot（默认 document.body，未挂载时立即短路）收集正文、外提视口高度并按需匹配，用二分定位相交文本段；保留块、换行、Shadow 与保护边界，空索引不读取页面，几何在首个有效矩形停止；条目与命中类型按 {id, term} 泛型化，调用方可注入收集放行谓词与额外扫描根（闭合 Shadow 内的译文经只读端口提供；主遍历把实际抵达的开放 Shadow 根回传给调用方定位其中的宿主；宿主自身只放行扩展自有的 translate=no/translation-owned 标记，其余排除条件照常判定，其组合祖先按槽位投影与跨 Shadow 边界逐级判定，被基础排除或站点保护拦下时整根放弃，闭合 Shadow 不得越过主遍历的边界）。
 * 模块边界：不包裹或替换原文，不注册监听、不调用模型、不持久化遇见；调用方拥有范围、绘制样式与观察器生命周期。
 */
import {iterateExpressionMatches, matchExpressions, reencounterSentence, type ExpressionIndex, type ExpressionMatch, type ReencounterEntry} from '../domain/reencounter';
import type {ExpressionTerm} from '../domain/expressionMatcher';

export interface ScanEntry extends ExpressionTerm {}
interface TextRun {node: Text; start: number; end: number}
interface TextGroup {text: string; runs: TextRun[]; root: Document | ShadowRoot}
interface ReadingFrame {next: Node | null; assigned?: Node[]; offset: number; endGroup: boolean; root: Document | ShadowRoot}
export interface ReencounterOccurrence<E extends ScanEntry = ReencounterEntry> {entry: E; sentence: string; ranges: Range[]; root: Document | ShadowRoot}
export interface ReadingScan<E extends ScanEntry = ReencounterEntry> {occurrences: ReencounterOccurrence<E>[]; roots: Array<Document | ShadowRoot>}

/** 收集参数：缺省时行为与「再次相遇」现状逐字节一致；仅允许调用方在基础排除之上做加法。 */
export interface ReadingScanOptions {
    /** 基础排除之上额外放行的元素（例如扩展自渲染的译文输出容器）；只放行该元素自身，其子树仍按基础排除逐元素判定。 */
    allowElement?: (element: Element) => boolean;
    /** 跳过翻译核心判定为受保护的元素及其子树，保持阅读扫描与当前页面翻译边界一致。 */
    shouldSkipElement?: (element: Element) => boolean;
    /** 额外扫描根：主遍历完成后调用，入参为本轮主遍历实际抵达的开放 Shadow 根（调用方在其中定位宿主，避免二次全页扫描），闭合 Shadow 内的译文由调用方经只读端口提供，与主遍历合并收集与匹配；宿主自身（扩展自有标记除外）或组合祖先被基础排除或站点保护拦下时本收集器整根放弃。 */
    extraRoots?: (openRoots: readonly ShadowRoot[]) => readonly ShadowRoot[];
}

const excludedBase = 'script,style,noscript,template,textarea,input,select,button,a,[role="button"],[role="link"],[role="textbox"],pre,code,kbd,svg,math,mjx-container,.katex,[hidden],[inert],[aria-hidden="true"],[contenteditable]:not([contenteditable="false"]),[data-fluent-read-ui],[id^="fluent-read-"]';
/** 主遍历与祖先链的完整排除；末尾两个是仅译文宿主由渲染器添加的自有标记，宿主自身判定时改用 excludedBase。 */
const excluded = `${excludedBase},[translate="no"],[data-fr-translation-owned="true"]`;
const blocks = /^(?:ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BODY|DD|DETAILS|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|SECTION|TABLE|TD|TH|TR|UL)$/u;

function* collectReadingGroupsWork(document: Document, onRoot?: (root: ShadowRoot) => void, scopeRoot?: Element | ShadowRoot, options?: ReadingScanOptions): Generator<undefined, {groups: TextGroup[]; roots: Array<Document | ShadowRoot>}> {
    const groups: TextGroup[] = [];
    // ShadowRoot.isConnected 在部分实现上不可靠（宿主连接性由端口侧校验），只对元素根做守卫。
    if (scopeRoot && scopeRoot.nodeType !== 11 && !scopeRoot.isConnected) return {groups, roots: [document]};
    const rawRoot = scopeRoot?.getRootNode();
    const initialRoot: Document | ShadowRoot = rawRoot?.nodeType === 11 ? rawRoot as ShadowRoot : document;
    const roots: Array<Document | ShadowRoot> = [initialRoot];
    const view = document.defaultView!;
    const height = view.innerHeight;
    const rootElement = scopeRoot ?? document.body;
    let current: TextGroup | undefined;
    // 每层只保留下一个兄弟游标，不复制整层 childNodes，也不使用 JS 调用栈。
    const stack: ReadingFrame[] = rootElement ? [{next: rootElement, offset: 0, endGroup: false, root: initialRoot}] : [];
    while (stack.length) {
        yield undefined;
        const frame = stack[stack.length - 1];
        const node = frame.next;
        if (!node) {
            stack.pop();
            if (frame.endGroup) current = undefined;
            continue;
        }
        frame.next = frame.assigned ? frame.assigned[++frame.offset] ?? null : stack.length === 1 ? null : node.nextSibling;
        if (node.nodeType === 3) {
            const text = (node as Text).data;
            if (!text) continue;
            const root = frame.assigned ? (node.getRootNode() as Document | ShadowRoot) : frame.root;
            if (current?.root !== root) current = undefined;
            if (!current) { current = {text: '', runs: [], root}; groups.push(current); }
            const start = current.text.length;
            current.text += text;
            current.runs.push({node: node as Text, start, end: current.text.length});
            continue;
        }
        if (node.nodeType === 11) {
            // 额外根（ShadowRoot）作为容器下钻：子节点按常规规则收集，根记为该 ShadowRoot；连接性与放行由端口与谓词把关。
            current = undefined;
            stack.push({next: (node as ShadowRoot).firstChild, offset: 0, endGroup: true, root: frame.root});
            continue;
        }
        if (node.nodeType !== 1) continue;
        const element = node as HTMLElement;
        if (element.matches(excluded) && !(options?.allowElement?.(element) ?? false)) { current = undefined; continue; }
        if (options?.shouldSkipElement?.(element)) { current = undefined; continue; }
        const blockTag = blocks.test(element.tagName);
        if (blockTag && element !== rootElement) {
            const box = element.getBoundingClientRect();
            if (box.bottom < -height || box.top > height * 2) { current = undefined; continue; }
        }
        const style = view.getComputedStyle(element);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') { current = undefined; continue; }
        const block = blockTag || !['inline', 'contents', 'inline-block', 'inline-flex', 'inline-grid'].includes(style.display);
        if (block || element.tagName === 'BR') current = undefined;
        const shadow = element.shadowRoot;
        let next: Node | null = element.firstChild;
        let assigned: Node[] | undefined;
        const childRoot = shadow ?? (frame.assigned ? (element.getRootNode() as Document | ShadowRoot) : frame.root);
        if (shadow) {
            current = undefined; roots.push(shadow); next = shadow.firstChild;
            onRoot?.(shadow);
        } else if (element.tagName === 'SLOT' && (element as HTMLSlotElement).assignedNodes) {
            const projected = (element as HTMLSlotElement).assignedNodes({flatten: true});
            if (projected.length) {assigned = projected; next = assigned[0];}
        }
        stack.push({next, assigned, offset: 0, endGroup: block || Boolean(shadow), root: childRoot});
    }
    return {groups, roots};
}

const NON_ASCII_PATTERN = /[^\x00-\x7f]/;
const ASCII_SYNC_GROUP_LIMIT = 4096;
/**
 * 额外根宿主的可达性：主遍历按组合树（槽位投影 + 跨 Shadow 边界）抵达每个渲染位置，闭合 Shadow 的译文也必须遵守同一边界。
 * 宿主自身也参与判定：渲染器给仅译文宿主加的 translate="no" 与 data-fr-translation-owned 是阻止页面二次翻译的自有标记，
 * 必须放行（改用 excludedBase）；宿主自身的其余条件（hidden/aria-hidden/inert/角色/站点规则/用户排除选择器）仍然生效。
 * 组合父级先取 assignedSlot——分配进槽的内容渲染在槽内、主遍历经槽投影抵达，可达性由槽所在的 Shadow 树祖先决定
 * 而非光 DOM 祖先；无槽再沿 parentNode；ShadowRoot 的组合父级是宿主元素，主遍历下钻前会检查宿主，这里同样检查。
 * 挂在带开放 Shadow 的宿主下却未分配进任何槽的光内容（含嵌套 Shadow 内）不渲染、主遍历也抵达不了，整根放弃。
 * 任一组合祖先被基础排除（未被放行豁免）或站点规则保护即整根不可达；展示性隐藏与离屏交给命中矩形可见性检查，这里不重复复制。
 */
function isReadingHostReachable(host: Element, options?: ReadingScanOptions): boolean {
    // 宿主自身的自有标记已在 excludedBase 里放行；其余基础排除（hidden/aria-hidden/受保护 UI 等）直接生效，
    // 不再走 allowElement 加法豁免——额外根宿主是扩展自渲染的仅译文容器，不存在需要放行的页面译文容器。
    if (host.matches(excludedBase)) return false;
    if (options?.shouldSkipElement?.(host)) return false;
    let node: Node = host;
    for (;;) {
        const slot = node.nodeType === 1 ? (node as Element).assignedSlot : null;
        let parent: Node | null;
        if (slot) parent = slot;
        else {
            parent = node.nodeType === 11 ? (node as ShadowRoot).host : node.parentNode;
            // 未分配进槽的光内容挂在带开放 Shadow 的宿主下（含嵌套 Shadow 内的宿主）：主遍历下钻 Shadow 后
            // 只经槽投影抵达光内容，未分配即不渲染也不可达。从 ShadowRoot 跨到宿主的一步不算——宿主自身按光树位置判定。
            if (node.nodeType === 1 && parent?.nodeType === 1 && (parent as Element).shadowRoot) return false;
        }
        if (!parent) break;
        if (parent.nodeType === 1) {
            const element = parent as Element;
            if (element.matches(excluded) && !(options?.allowElement?.(element) ?? false)) return false;
            if (options?.shouldSkipElement?.(element)) return false;
        }
        node = parent;
    }
    return true;
}

/** 每个检查点允许调用方让出执行权；结果全部完成后才交付，关闭迭代器会释放未绘制的分组与范围。 */
export function* scanReadingExpressionsWork<E extends ScanEntry = ReencounterEntry>(document: Document, entries: readonly E[], index: ExpressionIndex, onRoot?: (root: ShadowRoot) => void, scopeRoot?: Element, options?: ReadingScanOptions): Generator<undefined, ReadingScan<E>> {
    if (!entries.length || index.nodes.length === 1) return {occurrences: [], roots: [document]};
    const groups: TextGroup[] = [];
    const roots: Array<Document | ShadowRoot> = [];
    const main = yield* collectReadingGroupsWork(document, onRoot, scopeRoot, options);
    groups.push(...main.groups);
    roots.push(...main.roots);
    // 主遍历实际抵达的开放 Shadow 根回传给调用方：宿主藏在开放 Shadow 内时按这些根定位，不做第二次全页扫描；
    // 被祖先排除规则拦下的开放 Shadow 不会出现在这里，其内的宿主自然查不到。
    const openRoots: ShadowRoot[] = [];
    for (const root of main.roots) if (root.nodeType === 11) openRoots.push(root as ShadowRoot);
    for (const extraRoot of options?.extraRoots?.(openRoots) ?? []) {
        // 额外根只来自只读端口换取的闭合 Shadow（宿主连接性已在端口侧校验）；宿主自身（扩展自有标记除外）
        // 或组合祖先被基础排除、站点规则拦下时整根放弃——闭合 Shadow 译文不得越过主遍历本会跳过的页面区域。
        // 无宿主信息的根无法定位页面位置，保持原行为。
        if (extraRoot.host && !isReadingHostReachable(extraRoot.host, options)) continue;
        const extra = yield* collectReadingGroupsWork(document, onRoot, extraRoot, options);
        groups.push(...extra.groups);
        roots.push(...extra.roots);
    }
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    const occurrences: ReencounterOccurrence<E>[] = [];
    const height = document.defaultView!.innerHeight;
    for (const group of groups) {
        // 纯 ASCII 段落（<=4 KiB）直接走无生成器、无正则的扁平环形缓冲快路径，避免逐字符对象分配与生成器调度开销。
        const source: Iterable<ExpressionMatch | undefined> = group.text.length <= ASCII_SYNC_GROUP_LIMIT && !NON_ASCII_PATTERN.test(group.text)
            ? matchExpressions(group.text, index, Infinity)
            : iterateExpressionMatches(group.text, index);
        yield undefined;
        for (const match of source) {
            yield undefined;
            if (!match) continue;
            const ranges: Range[] = [];
            let low = 0; let high = group.runs.length;
            while (low < high) {
                const middle = (low + high) >>> 1;
                if (group.runs[middle].end <= match.start) low = middle + 1; else high = middle;
            }
            for (let cursor = low; cursor < group.runs.length && group.runs[cursor].start < match.end; cursor += 1) {
                yield undefined;
                const run = group.runs[cursor];
                const start = Math.max(match.start, run.start);
                const end = Math.min(match.end, run.end);
                const range = document.createRange();
                range.setStart(run.node, start - run.start); range.setEnd(run.node, end - run.start);
                ranges.push(range);
            }
            let visible = false;
            for (const range of ranges) {
                for (const rect of range.getClientRects()) {
                    yield undefined;
                    if (rect.height > 0 && rect.width > 0 && rect.bottom >= -height && rect.top <= height * 2) {visible = true; break;}
                }
                if (visible) break;
            }
            if (!visible) continue;
            occurrences.push({entry: byId.get(match.entryId)!, sentence: reencounterSentence(group.text, match.start, match.end), ranges, root: group.root});
            if (occurrences.length >= 300) break;
        }
        if (occurrences.length >= 300) break;
    }
    return {occurrences, roots};
}
