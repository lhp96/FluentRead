/**
 * @file tests/wordSourceSettings.test.ts
 * 文件职责：执行真实的 Vue 模板与脚本，验证新版生词高亮设置面板的交互语义。
 * 主要内容：
 * - 顶栏总开关与紧凑摘要：最近成功同步的词数/时间、上次失败原因与 HTTP 码、刷新反馈（成功用成功色）；
 * - 词源连接：已配置默认收起、未配置自动展开、地址经归一化后落库且只接受 https、令牌只写入不回显明文，
 *   测试连接的完整结果矩阵（成功、三种拒绝、六种跳过原因、失败带/不带状态码、空响应与消息异常）；
 * - 高亮样式：四状态中文标签与真实底色示例词、预设色点与自定义拾色器、非法色丢弃、重复色不重复保存；
 * - 同步记录：默认最近 5 条与倒序、查看更多、全部/仅失败计数与本地筛选、中文失败原因与 HTTP 码、
 *   空态/仅失败空态/读取失败三种状态区分、非法条目过滤、复制范围说明与脱敏、复制反馈与复位；
 * - 并发防过期：迟到或失败的旧状态/旧日志响应不得覆盖更新结果，测试连接与同步刷新互斥；
 * - 验证结论：地址/凭据变化后重取后台结论、清除过期回执，测试成功不与「需重新测试连接」同屏；
 * - 令牌管理：掩码、更换、取消、清除与失败回滚；刷新记录与复制的就地反馈；
 * - 失败回滚（只回退本次写入的键、保存期间广播优先）、忙保护、i18n 切换与卸载清理。
 * 后端消息、配置存储与剪贴板全部由端口替代，不触碰真实网络、存储与浏览器。
 * 模块边界：Vue 组件与模板保持真实；不启动浏览器，也不校验视觉像素。
 */
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import * as vue from 'vue';
import Settings from '@/src/features/wordSource/ui/WordSourceHighlightSettings.vue';
import {forAll} from './helpers/property';

const HOST = 'https://word-source.example:9443';

/** 最近在前：2010（手动成功）、429、2001、网络失败（无状态码）、测试成功 12 词、401、1900。 */
const LOG_FIXTURE = [
    {time: 1700000000000, source: 'auto', ok: true, host: HOST, durationMs: 120, wordCount: 1900},
    {time: 1700000100000, source: 'manual', ok: false, status: 401, errorCode: 'auth', host: HOST, durationMs: 30},
    {time: 1700000200000, source: 'test', ok: true, host: HOST, durationMs: 1500, wordCount: 12},
    {time: 1700000200000, source: 'auto', ok: false, errorCode: 'network', host: HOST, durationMs: 40},
    {time: 1700000300000, source: 'auto', ok: true, host: HOST, durationMs: 90, wordCount: 2001},
    {time: 1700000400000, source: 'auto', ok: false, status: 429, errorCode: 'rate-limit', host: HOST, durationMs: 10},
    {time: 1700000500000, source: 'manual', ok: true, host: HOST, durationMs: 65, wordCount: 2010},
];

const store = vi.hoisted(() => {
    function makeConfig(): Record<string, unknown> {
        return {
            wordSourceHighlightEnabled: true,
            wordSourceApiUrl: 'https://word-source.example:9443',
            token: {wordSource: 'tok-initial'} as Record<string, string>,
            wordSourceStatePassEnabled: false,
            wordSourceStateFuzzyEnabled: true,
            wordSourceStateNoEnabled: true,
            wordSourceStateMasteredEnabled: false,
            wordSourceStatePassColor: '#22c55e',
            wordSourceStateFuzzyColor: '#eab308',
            wordSourceStateNoColor: '#ef4444',
            wordSourceStateMasteredColor: '#9ca3af',
        };
    }
    const defaultMessages = async (message: {type?: string}): Promise<unknown> => {
        if (message?.type === 'wordSourceReadState') {
            return {lastSuccessAt: 1700000500000, verifiedHost: 'https://word-source.example:9443'};
        }
        if (message?.type === 'wordSourceReadLog') return LOG_FIXTURE;
        if (message?.type === 'wordSourceTestConnection') return {kind: 'ok', wordCount: 1978};
        if (message?.type === 'wordSourceRefreshNow') return {kind: 'skipped', reason: 'too-soon', nextAt: 1700003600000};
        return null;
    };
    return {
        makeConfig,
        config: makeConfig(),
        listeners: [] as Array<(next: unknown) => void>,
        defaultMessages,
        patches: vi.fn(async () => undefined),
        messages: vi.fn(defaultMessages),
    };
});

const languageState = vi.hoisted(() => ({ref: undefined as unknown as {value: string}}));

vi.mock('@/src/services/config/store', () => ({
    config: store.config,
    requestConfigPatch: store.patches,
    subscribeConfig: (listener: (next: unknown) => void) => {
        store.listeners.push(listener);
        listener(store.config);
        return () => {
            const index = store.listeners.indexOf(listener);
            if (index >= 0) store.listeners.splice(index, 1);
        };
    },
}));
vi.mock('@/src/ui/i18n', async () => {
    const {ref} = await import('vue');
    languageState.ref = ref('zh-CN');
    return {useUiI18n: () => ({language: languageState.ref})};
});
vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: store.messages}}}));

let app: vue.App | undefined;
let document: Document;
let events: Map<Element, Record<string, unknown>>;

function settle(): Promise<void> {
    return Promise.resolve().then(async () => {
        await vue.nextTick();
        await Promise.resolve();
        await vue.nextTick();
    });
}

/** 深异步链（消息释放、runTest 的多次 await 续延）后的确定性冲刷。 */
async function flushAsyncWork(): Promise<void> {
    await settle();
    await new Promise(resolve => {setTimeout(resolve, 0);});
    await settle();
}

beforeEach(() => {
    document = parseHTML('<html><head></head><body><div id="app"></div></body></html>').document as unknown as Document;
    events = new Map();
    languageState.ref.value = 'zh-CN';
    store.config = store.makeConfig();
    store.patches.mockClear();
    store.messages.mockClear();
});

afterEach(async () => {
    app?.unmount();
    app = undefined;
    store.patches.mockReset();
    store.messages.mockReset();
    store.listeners.length = 0;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
    await settle();
});

function fire(element: Element, type: string, payload: Record<string, unknown> = {}): void {
    const handler = events.get(element)?.[type] as ((event: unknown) => void) | undefined;
    expect(handler, `元素缺少 ${type} 处理器`).toBeTypeOf('function');
    handler?.(payload);
}

function textContent(): string {return document.body.textContent ?? '';}

function all(selector: string): Element[] {return [...document.querySelectorAll(selector)];}

function requireElement(selector: string): Element {
    const element = document.querySelector(selector);
    expect(element, `缺少元素 ${selector}`).not.toBeNull();
    return element as Element;
}

function buttonByLabel(label: string): Element {
    const button = all('button').find(item => item.textContent?.trim() === label);
    expect(button, `缺少「${label}」按钮`).toBeDefined();
    return button as Element;
}

function buttonByText(part: string): Element {
    const button = all('button').find(item => item.textContent?.includes(part));
    expect(button, `缺少「${part}」按钮`).toBeDefined();
    return button as Element;
}

function byClass(className: string): Element {
    return requireElement(`.${className}`);
}

async function mountPanel(): Promise<void> {
    const root = document.getElementById('app') as HTMLElement;
    const renderer = vue.createRenderer({
        patchProp(el: any, key: string, _before: unknown, value: any) {
            const handlers = events.get(el) ?? {};
            events.set(el, handlers);
            if (/^on[A-Z]/u.test(key)) {handlers[key] = value; return;}
            // 与真实 DOM 渲染器一致：aria-* 的 false 落成字符串 "false"，其余 false 表示移除属性。
            if (value === false && /^aria-/u.test(key)) {el.setAttribute(key, 'false'); return;}
            if (value === false || value === undefined || value === null) el.removeAttribute(key);
            else el.setAttribute(key, String(value));
        },
        insert: (child: any, parent: any, anchor: any = null) => parent.insertBefore(child, anchor),
        remove: (node: any) => node.parentNode?.removeChild(node),
        createElement: (tag: string) => document.createElement(tag),
        createText: (value: string) => document.createTextNode(value),
        createComment: (value: string) => document.createComment(value),
        setText: (node: any, value: string) => {node.nodeValue = value;},
        setElementText: (el: any, value: string) => {el.textContent = value;},
        parentNode: (node: any) => node.parentNode,
        nextSibling: (node: any) => node.nextSibling,
        querySelector: (selector: string) => document.querySelector(selector),
        setScopeId: () => undefined,
        cloneNode: (node: any) => node.cloneNode(true),
        insertStaticContent: (html: string, parent: any, anchor: any) => {
            const template = document.createElement('template');
            template.innerHTML = html;
            const first = template.content.firstChild!;
            const last = template.content.lastChild!;
            parent.insertBefore(template.content, anchor);
            return [first, last];
        },
    });
    app = renderer.createApp({render: () => vue.h(Settings)});
    app.mount(root);
    await flushAsyncWork();
}

function emitConfig(next: Record<string, unknown>): void {
    for (const listener of [...store.listeners]) listener(next);
}

function stateRows(): Element[] {return all('.fr-ws-state');}

function rowSwatches(row: Element): Element[] {return [...row.querySelectorAll('.fr-ws-swatch')];}

function logRows(): Element[] {return all('.fr-ws-table tbody tr');}

function logCells(row: Element): string[] {return [...row.querySelectorAll('td')].map(cell => cell.textContent?.trim() ?? '');}

function filterButton(index: number): Element {
    const buttons = all('.fr-ws-filter');
    expect(buttons.length).toBe(2);
    return buttons[index] as Element;
}

/** 队列化一次后台回执：其余读取保持默认形状，聚焦断言当前结果文案。 */
function queueOutcome(type: string, outcome: unknown): void {
    store.messages.mockImplementationOnce(async (message: {type?: string}) => {
        if (message?.type === type) return outcome;
        if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 1700000500000, verifiedHost: HOST};
        if (message?.type === 'wordSourceReadLog') return [];
        return null;
    });
}

async function openConnection(): Promise<void> {
    if (document.querySelector('.fr-ws-conn-body')) return;
    fire(byClass('fr-ws-conn-head'), 'onClick');
    await settle();
}

async function clickRefresh(): Promise<void> {
    fire(buttonByLabel('刷新'), 'onClick');
    await flushAsyncWork();
}

async function clickTest(): Promise<void> {
    await openConnection();
    fire(buttonByLabel('测试连接'), 'onClick');
    await flushAsyncWork();
}

describe('生词高亮设置面板', () => {
    it('初始渲染：标题与主开关、最近同步摘要、连接区收起且已验证、四状态示例词、日志默认最近 5 条', async () => {
        await mountPanel();
        expect(textContent()).toContain('生词高亮');
        const master = byClass('fr-ws-master-input');
        expect(master.getAttribute('checked')).toBe('true');
        expect(master.getAttribute('aria-label')).toBe('启用生词高亮');
        expect(textContent()).toContain('上次同步 2010 词');
        expect(document.querySelector('.fr-ws-summary-error')).toBeNull();
        // 已配置 → 连接区默认收起，头部显示已验证。
        expect(document.querySelector('.fr-ws-conn-body')).toBeNull();
        expect(byClass('fr-ws-conn-head').getAttribute('aria-expanded')).toBe('false');
        expect(textContent()).toContain('已验证');
        // 四状态：中文语义标签 + 真实底色示例词。
        const rows = stateRows();
        expect(rows.map(row => row.querySelector('.fr-ws-state-label')?.textContent?.trim())).toEqual(['已认识', '模糊', '不认识', '已掌握']);
        const samples = rows.map(row => row.querySelector('.fr-ws-sample'));
        expect(samples.map(sample => sample?.textContent)).toEqual(['familiar', 'vague', 'obscure', 'fluent']);
        expect(samples[0]?.getAttribute('style')).toContain('#22c55e');
        expect(samples[1]?.getAttribute('style')).toContain('#eab308');
        expect(samples[0]?.getAttribute('class')).toContain('is-off');
        expect(samples[1]?.getAttribute('class')).not.toContain('is-off');
        // 日志：默认 5 条、最近在前、五列表头、筛选计数。
        const headers = all('.fr-ws-table th').map(cell => cell.textContent?.trim());
        expect(headers).toEqual(['时间', '来源', '结果', '词数', '耗时']);
        expect(logRows()).toHaveLength(5);
        expect(logRows()[0].textContent).toContain('2010');
        expect(logRows()[1].textContent).toContain('429');
        expect(logRows()[2].textContent).toContain('2001');
        expect(all('.fr-ws-filter').map(button => button.textContent)).toEqual(['全部7', '仅失败3']);
        expect(buttonByText('查看更多').textContent).toContain('剩余 2 条');
        // 开发期内容彻底消失。
        expect(textContent()).not.toContain('开发期');
        expect(textContent()).not.toContain('127.0.0.1');
    });

    it('主开关关闭时只 patch 开关字段', async () => {
        await mountPanel();
        fire(byClass('fr-ws-master-input'), 'onChange', {target: {checked: false}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceHighlightEnabled: false}, expect.anything());
    });

    it('未配置时自动展开连接区，并直接给出令牌输入框', async () => {
        store.config.wordSourceApiUrl = '';
        delete (store.config as Record<string, unknown>).token;
        await mountPanel();
        expect(document.querySelector('.fr-ws-conn-body')).not.toBeNull();
        expect(byClass('fr-ws-conn-head').getAttribute('aria-expanded')).toBe('true');
        expect(textContent()).toContain('未配置');
        const url = document.querySelector('.fr-ws-input[type="url"]') as HTMLInputElement;
        expect(url.value).toBe('');
        expect(document.querySelector('.fr-ws-input[type="password"]')).not.toBeNull();
        expect(document.querySelector('.fr-ws-token-mask')).toBeNull();
    });

    it('已配置时连接区可手动展开与收起，未验证时徽标为待验证', async () => {
        await mountPanel();
        const head = byClass('fr-ws-conn-head');
        fire(head, 'onClick');
        await settle();
        expect(document.querySelector('.fr-ws-conn-body')).not.toBeNull();
        expect(head.getAttribute('aria-expanded')).toBe('true');
        fire(head, 'onClick');
        await settle();
        expect(document.querySelector('.fr-ws-conn-body')).toBeNull();
        // 主机与已验证 origin 不一致 → 待验证。
        emitConfig({...store.config, wordSourceApiUrl: 'https://other.example.com'});
        await settle();
        expect(textContent()).toContain('待验证');
        expect(textContent()).not.toContain('已验证');
    });

    it('地址校验：非 https 拒绝并回显，https 归一化后落库，重复地址不重复保存，清空即保存空串', async () => {
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        const url = requireElement('.fr-ws-input[type="url"]') as HTMLInputElement;
        // 一切 http 都拒绝：公网与回环地址都不再作为开发期入口放行。
        for (const rejected of ['http://word.example.com', 'http://127.0.0.1:8801', 'http://localhost:8801/',
            'https://word.example.com /evil', 'https://word .example.com']) {
            fire(url, 'onChange', {target: {value: rejected}});
            await settle();
            expect(textContent(), rejected).toContain('地址仅支持 https://host[:port]');
            expect(store.patches, rejected).not.toHaveBeenCalled();
            expect(url.value, rejected).toBe(HOST);
        }
        fire(url, 'onChange', {target: {value: 'https://word.example.com/'}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceApiUrl: 'https://word.example.com'}, expect.anything());
        expect(document.querySelector('.fr-ws-feedback.is-danger')).toBeNull();
        // 重复输入相同地址不落库。
        store.patches.mockClear();
        fire(url, 'onChange', {target: {value: 'https://word.example.com'}});
        await settle();
        expect(store.patches).not.toHaveBeenCalled();
        // 清空地址：显式回退成未配置。
        emitConfig({...store.config, wordSourceApiUrl: 'https://word.example.com'});
        await settle();
        fire(requireElement('.fr-ws-input[type="url"]'), 'onChange', {target: {value: ''}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceApiUrl: ''}, expect.anything());
    });

    it('地址切换使未保存的令牌草稿失效，等效地址保留草稿', async () => {
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        fire(buttonByLabel('更换'), 'onClick');
        await settle();
        const token = requireElement('input[type="password"]') as HTMLInputElement;
        fire(token, 'onInput', {target: {value: 'draft-before-change'}});
        const url = requireElement('input[type="url"]');
        fire(url, 'onChange', {target: {value: HOST.toUpperCase() + '/'}});
        await settle();
        expect(token.value).toBe('draft-before-change');
        expect(store.patches).not.toHaveBeenCalled();
        fire(url, 'onChange', {target: {value: 'https://new.example'}});
        await flushAsyncWork();
        emitConfig({...store.config, wordSourceApiUrl: 'https://new.example', token: {}});
        await settle();
        expect((requireElement('input[type="password"]') as HTMLInputElement).value).toBe('');
        expect(store.patches).toHaveBeenCalledExactlyOnceWith({wordSourceApiUrl: 'https://new.example'}, expect.anything());
        fire(requireElement('input[type="password"]'), 'onInput', {target: {value: 'another-draft'}});
        emitConfig({...store.config, wordSourceApiUrl: 'https://new.example:9443', token: {}});
        await settle();
        expect((requireElement('input[type="password"]') as HTMLInputElement).value).toBe('');
        fire(buttonByLabel('保存'), 'onClick');
        expect(store.patches).toHaveBeenCalledOnce();
    });

    it('令牌只写入不回显：掩码展示、显式更换后才出现输入框、点保存才落库', async () => {
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        expect(document.body.innerHTML).not.toContain('tok-initial');
        expect(textContent()).not.toContain('tok-initial');
        const mask = byClass('fr-ws-token-mask');
        expect(mask.textContent).toBe('••••••••');
        fire(buttonByLabel('更换'), 'onClick');
        await settle();
        const token = requireElement('.fr-ws-input[type="password"]') as HTMLInputElement;
        // 输入与失焦只更新草稿：change（失焦）不再绑定保存。
        expect(events.get(token)?.onChange).toBeUndefined();
        fire(token, 'onInput', {target: {value: 'tok-next'}});
        await settle();
        expect(store.patches).not.toHaveBeenCalled();
        expect(token.value).toBe('tok-next');
        fire(buttonByLabel('保存'), 'onClick');
        await flushAsyncWork();
        expect(store.patches).toHaveBeenCalledWith({token: {wordSource: 'tok-next'}}, expect.anything());
        expect(document.querySelector('.fr-ws-input[type="password"]')).toBeNull();
        expect(document.body.innerHTML).not.toContain('tok-next');
        // 空白输入不落库。
        store.patches.mockClear();
        fire(buttonByLabel('更换'), 'onClick');
        await settle();
        fire(requireElement('.fr-ws-input[type="password"]'), 'onInput', {target: {value: '   '}});
        await settle();
        fire(buttonByLabel('保存'), 'onClick');
        await settle();
        expect(store.patches).not.toHaveBeenCalled();
    });

    it('令牌保存失败：保留编辑态与草稿并提示保存失败', async () => {
        store.patches.mockImplementationOnce(async () => {throw new Error('config storage down');});
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        fire(buttonByText('更换'), 'onClick');
        await settle();
        const token = requireElement('.fr-ws-input[type="password"]') as HTMLInputElement;
        fire(token, 'onInput', {target: {value: 'tok-next'}});
        await settle();
        fire(buttonByLabel('保存'), 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('设置保存失败');
        expect(document.querySelector('.fr-ws-input[type="password"]')).not.toBeNull();
        expect((document.querySelector('.fr-ws-input[type="password"]') as HTMLInputElement).value).toBe('tok-next');
    });

    it('测试连接：进行中禁用并转文案，成功后展示词数并刷新状态与日志', async () => {
        await mountPanel();
        let release: (() => void) | undefined;
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceTestConnection') {
                return new Promise<unknown>(resolve => {release = () => resolve({kind: 'ok', wordCount: 12});});
            }
            return null;
        });
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        const button = buttonByText('测试连接');
        fire(button, 'onClick');
        await settle();
        expect(textContent()).toContain('测试中…');
        expect(button.hasAttribute('disabled')).toBe(true);
        expect(release).toBeTypeOf('function');
        release?.();
        await flushAsyncWork();
        expect(textContent()).toContain('已连接，读取 12 词');
        expect(button.textContent).toContain('测试连接');
        expect(store.messages).toHaveBeenCalledWith({type: 'wordSourceReadState'});
        expect(store.messages).toHaveBeenCalledWith({type: 'wordSourceReadLog'});
        expect(byClass('fr-ws-feedback.is-ok').textContent).toContain('已连接');
    });

    it.each([
        ['成功但缺词数', {kind: 'ok'}, '已连接，读取 0 词'],
        ['间隔未到带时间', {kind: 'skipped', reason: 'too-soon', nextAt: 1700003600000}, '后可再试'],
        ['间隔未到无时间', {kind: 'skipped', reason: 'too-soon'}, '距上次同步不足 30 分钟，请稍后再试'],
        ['服务端冷却带时间', {kind: 'skipped', reason: 'cooldown', nextAt: 1700003600000}, '后恢复'],
        ['服务端冷却无时间', {kind: 'skipped', reason: 'cooldown'}, '服务端限速，请稍后重试'],
        ['未配置', {kind: 'skipped', reason: 'unconfigured'}, '请先填写地址与访问令牌'],
        ['开关未开', {kind: 'skipped', reason: 'disabled'}, '请先开启生词高亮'],
        ['主机待验证', {kind: 'skipped', reason: 'host-unverified'}, '地址已变更，需重新测试连接'],
        ['同步在途', {kind: 'skipped', reason: 'in-flight'}, '正在同步，请稍候'],
        ['未知跳过原因', {kind: 'skipped', reason: 'mystery'}, '操作失败，请稍后重试'],
        ['未知回执类型', {kind: 'mystery'}, '未知原因'],
        ['失败带状态码', {kind: 'failed', errorCode: 'auth', status: 401}, '认证失败 · HTTP 401'],
        ['失败无状态码', {kind: 'failed', errorCode: 'timeout'}, '请求超时'],
        ['空响应', null, '操作失败，请稍后重试'],
    ])('测试连接结果：%s', async (_name, outcome, expected) => {
        await mountPanel();
        queueOutcome('wordSourceTestConnection', outcome);
        await clickTest();
        expect(textContent()).toContain(expected);
        if (String(_name).startsWith('失败') || _name === '空响应' || _name === '未知回执类型') {
            expect(byClass('fr-ws-feedback.is-danger')).toBeDefined();
        }
    });

    it('测试连接消息本身失败时给出可理解的失败提示并恢复按钮', async () => {
        await mountPanel();
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceTestConnection') throw new Error('background down');
            return null;
        });
        await clickTest();
        expect(textContent()).toContain('操作失败，请稍后重试');
        expect(buttonByText('测试连接').textContent).toContain('测试连接');
        expect(buttonByText('测试连接').hasAttribute('disabled')).toBe(false);
    });

    it('高亮样式：四状态开关落库，示例词底色跟随配置，关闭状态淡化', async () => {
        store.config.wordSourceStateMasteredColor = '#123456';
        await mountPanel();
        const rows = stateRows();
        expect(rows[0].querySelector('.fr-ws-sample')?.getAttribute('style')).toContain('#22c55e');
        expect(rows[3].querySelector('.fr-ws-sample')?.getAttribute('style')).toContain('#123456');
        fire(rows[0].querySelector('input[type="checkbox"]') as Element, 'onChange', {target: {checked: true}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceStatePassEnabled: true}, expect.anything());
        const controls = rows[1].querySelectorAll('input[type="checkbox"]');
        fire(controls[0] as Element, 'onChange', {target: {checked: false}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceStateFuzzyEnabled: false}, expect.anything());
    });

    it('预设色点与自定义色：命中当前色不重复保存、非法色丢弃、合法色小写落库', async () => {
        await mountPanel();
        const fuzzyRow = stateRows()[1];
        const swatches = rowSwatches(fuzzyRow);
        expect(swatches).toHaveLength(7);
        // 当前色 #eab308 是第一个预设：再次点击不产生保存。
        expect(swatches[0].getAttribute('aria-pressed')).toBe('true');
        fire(swatches[0], 'onClick');
        await settle();
        expect(store.patches).not.toHaveBeenCalled();
        fire(swatches[2], 'onClick');
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceStateFuzzyColor: '#22c55e'}, expect.anything());
        // 自定义拾色器：非法值丢弃。
        store.patches.mockClear();
        const pickers = all('input[type="color"]');
        expect(pickers).toHaveLength(4);
        fire(pickers[1], 'onChange', {target: {value: 'rgb(1,2,3)'}});
        await settle();
        expect(store.patches).not.toHaveBeenCalled();
        fire(pickers[1], 'onChange', {target: {value: '#ABCDEF'}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceStateFuzzyColor: '#abcdef'}, expect.anything());
    });

    it('自定义色生效时自定义入口高亮，预设色时不高亮', async () => {
        store.config.wordSourceStateNoColor = '#123456';
        await mountPanel();
        const custom = stateRows()[2].querySelector('.fr-ws-custom');
        expect(custom?.getAttribute('class')).toContain('is-active');
        expect(stateRows()[1].querySelector('.fr-ws-custom')?.getAttribute('class')).not.toContain('is-active');
    });

    it('保存失败回滚：开关与状态恢复原值并提示，非默认色回滚到实际保存值', async () => {
        store.config.wordSourceStateMasteredColor = '#123456';
        await mountPanel();
        store.patches.mockImplementation(async () => {throw new Error('config storage down');});
        const master = byClass('fr-ws-master-input');
        fire(master, 'onChange', {target: {checked: false}});
        await settle();
        expect(master.getAttribute('checked')).toBe('true');
        expect(textContent()).toContain('设置保存失败');
        const mastered = stateRows()[3];
        fire(mastered.querySelector('input[type="checkbox"]') as Element, 'onChange', {target: {checked: true}});
        await settle();
        expect(mastered.querySelector('input[type="checkbox"]')?.getAttribute('checked')).toBe(null);
        fire(all('input[type="color"]')[3], 'onChange', {target: {value: '#60a5fa'}});
        await settle();
        expect((all('input[type="color"]')[3] as HTMLInputElement).value).toBe('#123456');
        expect(textContent()).toContain('设置保存失败');
    });

    it('地址与令牌保存失败时草稿回滚为已保存值', async () => {
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        store.patches.mockImplementation(async () => {throw new Error('config storage down');});
        const url = requireElement('.fr-ws-input[type="url"]') as HTMLInputElement;
        fire(url, 'onChange', {target: {value: 'https://next.example.com'}});
        await settle();
        expect(url.value).toBe(HOST);
        expect(textContent()).toContain('设置保存失败');
    });

    it('保存期间收到更新的配置广播：失败后保留广播里的最新地址，不被旧快照覆盖', async () => {
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        let rejectSave: ((error: Error) => void) | undefined;
        store.patches.mockImplementationOnce(() => new Promise<undefined>((_resolve, reject) => {rejectSave = reject;}));
        fire(byClass('fr-ws-master-input'), 'onChange', {target: {checked: false}});
        await settle();
        emitConfig({...store.config, wordSourceApiUrl: 'https://new.example.org'});
        await settle();
        expect((requireElement('.fr-ws-input[type="url"]') as HTMLInputElement).value).toBe('https://new.example.org');
        expect(rejectSave).toBeTypeOf('function');
        rejectSave?.(new Error('config storage down'));
        await flushAsyncWork();
        expect(textContent()).toContain('设置保存失败');
        expect((requireElement('.fr-ws-input[type="url"]') as HTMLInputElement).value).toBe('https://new.example.org');
    });

    it('保存进行中的忙保护：全部控件禁用、二次提交被挡下、结束后恢复可交互', async () => {
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        // 进入令牌编辑态：空草稿时保存按钮禁用，忙时同样禁用。
        fire(buttonByLabel('更换'), 'onClick');
        await settle();
        expect(buttonByLabel('保存').hasAttribute('disabled')).toBe(true);
        fire(requireElement('.fr-ws-input[type="password"]'), 'onInput', {target: {value: 'tok-pending'}});
        await settle();
        expect(buttonByLabel('保存').hasAttribute('disabled')).toBe(false);
        let release: (() => void) | undefined;
        store.patches.mockImplementationOnce(() => new Promise<undefined>(resolve => {release = () => resolve(undefined);}));
        fire(byClass('fr-ws-master-input'), 'onChange', {target: {checked: false}});
        await settle();
        expect(byClass('fr-wordsource').getAttribute('aria-busy')).toBe('true');
        expect(byClass('fr-ws-master-input').hasAttribute('disabled')).toBe(true);
        for (const control of all('.fr-ws-state input, .fr-ws-swatch, input[type="color"], .fr-ws-input')) {
            expect(control.hasAttribute('disabled'), control.outerHTML).toBe(true);
        }
        expect(buttonByText('测试连接').hasAttribute('disabled')).toBe(true);
        expect(buttonByText('刷新').hasAttribute('disabled')).toBe(true);
        expect(buttonByText('刷新记录').hasAttribute('disabled')).toBe(true);
        expect(buttonByLabel('保存').hasAttribute('disabled')).toBe(true);
        expect(buttonByLabel('取消').hasAttribute('disabled')).toBe(true);
        // 忙期间第二次提交被挡下。
        fire(requireElement('.fr-ws-input[type="url"]'), 'onChange', {target: {value: 'https://busy.example.com'}});
        await settle();
        expect(store.patches).toHaveBeenCalledTimes(1);
        expect(release).toBeTypeOf('function');
        release?.();
        await flushAsyncWork();
        expect(byClass('fr-wordsource').getAttribute('aria-busy')).toBe('false');
        expect(byClass('fr-ws-master-input').hasAttribute('disabled')).toBe(false);
        expect(buttonByLabel('保存').hasAttribute('disabled')).toBe(false);
        expect(store.patches).toHaveBeenCalledTimes(1);
    });

    it('查看更多：每次追加 5 条直到全部展示，之后按钮消失；切换筛选回到默认 5 条且不请求后台', async () => {
        await mountPanel();
        expect(logRows()).toHaveLength(5);
        fire(buttonByText('查看更多'), 'onClick');
        await settle();
        expect(logRows()).toHaveLength(7);
        expect(document.querySelector('.fr-ws-log-more')).toBeNull();
        // 仅失败筛选 3 条（全部为失败行，含 401 与无状态码网络失败）。
        const callsBefore = store.messages.mock.calls.length;
        fire(filterButton(1), 'onClick');
        await settle();
        const failedRows = logRows();
        expect(failedRows).toHaveLength(3);
        expect(failedRows.map(row => row.getAttribute('class'))).toEqual(['is-fail', 'is-fail', 'is-fail']);
        expect(textContent()).toContain('认证失败 · HTTP 401');
        expect(textContent()).toContain('网络异常');
        expect(textContent()).toContain('服务端限速 · HTTP 429');
        // 筛选只改本地数据：没有任何新的后台消息。
        expect(store.messages.mock.calls.length).toBe(callsBefore);
        // 回到全部：回到默认 5 条（展开状态已重置）。
        fire(filterButton(0), 'onClick');
        await settle();
        expect(logRows()).toHaveLength(5);
        expect(buttonByText('查看更多').textContent).toContain('剩余 2 条');
        expect(store.messages.mock.calls.length).toBe(callsBefore);
        // 再次点击当前筛选不重置展开。
        fire(buttonByText('查看更多'), 'onClick');
        await settle();
        fire(filterButton(0), 'onClick');
        await settle();
        expect(logRows()).toHaveLength(7);
        expect(store.messages.mock.calls.length).toBe(callsBefore);
    });

    it('同步记录列：来源中文、词数、耗时与时间格式、成功行不显示原因', async () => {
        await mountPanel();
        fire(buttonByText('查看更多'), 'onClick');
        await settle();
        const rows = logRows();
        // 行序：2010 手动成功、429 自动失败、2001 自动成功、网络失败、测试成功 12 词、401 手动失败、1900 自动成功。
        expect(logCells(rows[0])[1]).toBe('手动');
        expect(logCells(rows[0])[2]).toBe('成功');
        expect(logCells(rows[0])[3]).toBe('2010');
        expect(logCells(rows[0])[4]).toBe('65ms');
        expect(logCells(rows[1])[1]).toBe('自动');
        expect(logCells(rows[1])[2]).toContain('失败');
        expect(logCells(rows[1])[2]).toContain('服务端限速 · HTTP 429');
        expect(logCells(rows[4])[1]).toBe('测试');
        expect(logCells(rows[4])[3]).toBe('12');
        expect(logCells(rows[4])[4]).toBe('1.5s');
        // 无状态码的失败行不显示 HTTP；无词数的行词数列为空。
        expect(logCells(rows[3])[2]).toContain('失败');
        expect(logCells(rows[3])[2]).toContain('网络异常');
        expect(logCells(rows[3])[2]).not.toContain('HTTP');
        expect(logCells(rows[3])[3]).toBe('');
        for (const row of rows) expect(logCells(row)[0]).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/u);
        expect(logCells(rows[0])[2]).not.toContain('认证失败');
        // 词数与耗时列的表头与数字必须同侧对齐（th 的 text-align 不能被基础样式覆盖）。
        expect(all('.fr-ws-table th')[3].getAttribute('class')).toContain('fr-ws-num');
        expect(all('.fr-ws-table th')[4].getAttribute('class')).toContain('fr-ws-num');
        expect(logRows()[0].querySelectorAll('td.fr-ws-num')).toHaveLength(2);
    });

    it('摘要与最近错误：从未同步、上次失败带 HTTP 码、仅有时刻与无词数时刻各自展示', async () => {
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return null;
            if (message?.type === 'wordSourceReadLog') return [];
            return null;
        });
        await mountPanel();
        expect(textContent()).toContain('尚未同步');
        expect(document.querySelector('.fr-ws-summary-error')).toBeNull();
        // 有失败状态：原因 + HTTP 码。
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') {
                return {lastSuccessAt: 1700000500000, lastErrorCode: 'auth', lastErrorStatus: 401, verifiedHost: HOST};
            }
            if (message?.type === 'wordSourceReadLog') return [];
            return null;
        });
        await clickRefresh();
        expect(textContent()).toContain('上次失败：认证失败 · HTTP 401');
        // 有成功时刻但日志里没有成功条目：只显示时刻。
        expect(textContent()).toMatch(/上次同步 \d{2}-\d{2} \d{2}:\d{2}/u);
        expect(textContent()).not.toContain('尚未同步');
    });

    it('摘要：最新成功条目缺词数时只显示时刻；无状态码的失败原因不带 HTTP', async () => {
        const log = [
            {time: 1700000600000, source: 'auto', ok: true, durationMs: 50},
            {time: 1700000400000, source: 'auto', ok: false, errorCode: 'parse', durationMs: 10},
        ];
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 0, lastErrorCode: 'validate', verifiedHost: HOST};
            if (message?.type === 'wordSourceReadLog') return log;
            return null;
        });
        await mountPanel();
        expect(textContent()).toMatch(/上次同步 \d{2}-\d{2} \d{2}:\d{2}/u);
        expect(textContent()).not.toContain('词 ·');
        expect(textContent()).toContain('上次失败：数据校验失败');
        expect(textContent()).not.toContain('上次失败：数据校验失败 · HTTP');
        expect(textContent()).toContain('响应解析失败');
    });

    it('空列表、仅失败空态与读取失败三种状态互相区分', async () => {
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 0, verifiedHost: ''};
            if (message?.type === 'wordSourceReadLog') return [];
            return null;
        });
        await mountPanel();
        expect(textContent()).toContain('暂无同步记录');
        expect(document.querySelector('.fr-ws-table')).toBeNull();
        expect(buttonByText('复制记录').hasAttribute('disabled')).toBe(true);
        // 仅失败且没有失败记录。
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 0, verifiedHost: ''};
            if (message?.type === 'wordSourceReadLog') return [{time: 1700000000000, source: 'auto', ok: true, durationMs: 5}];
            return null;
        });
        fire(buttonByText('刷新记录'), 'onClick');
        await flushAsyncWork();
        fire(filterButton(1), 'onClick');
        await settle();
        expect(textContent()).toContain('没有失败的记录');
        expect(textContent()).not.toContain('暂无同步记录');
        // 读取失败：只有失败提示，不显示空态。
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadLog') throw new Error('storage unavailable');
            return null;
        });
        fire(buttonByText('刷新记录'), 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('记录读取失败，请刷新重试');
        expect(document.querySelector('.fr-ws-log-note.is-danger')).not.toBeNull();
        expect(textContent()).not.toContain('暂无同步记录');
    });

    it('读取失败不丢弃已有记录：错误提示与旧表格同时存在', async () => {
        await mountPanel();
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadLog') throw new Error('storage unavailable');
            return null;
        });
        fire(buttonByText('刷新记录'), 'onClick');
        await flushAsyncWork();
        expect(document.querySelector('.fr-ws-log-note.is-danger')).not.toBeNull();
        expect(logRows()).toHaveLength(5);
        expect(textContent()).not.toContain('暂无同步记录');
    });

    it('非法日志条目被过滤：非数组按空列表、混合数组只保留白名单形状', async () => {
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 0, verifiedHost: ''};
            if (message?.type === 'wordSourceReadLog') return 'not-an-array';
            return null;
        });
        await mountPanel();
        expect(textContent()).toContain('暂无同步记录');
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 0, verifiedHost: ''};
            if (message?.type === 'wordSourceReadLog') {
                return [
                    {time: 1700000000000, source: 'auto', ok: true, durationMs: 5, wordCount: 7},
                    {time: 'bad', source: 'auto', ok: true, durationMs: 5},
                    {time: 1700000000001, source: 'nobody', ok: true, durationMs: 5},
                    'garbage',
                ];
            }
            return null;
        });
        fire(buttonByText('刷新记录'), 'onClick');
        await flushAsyncWork();
        expect(logRows()).toHaveLength(1);
        expect(textContent()).toContain('7');
    });

    it('同步记录刷新：进行中转为刷新中文案并禁用，成功后回到默认 5 条', async () => {
        await mountPanel();
        fire(buttonByText('查看更多'), 'onClick');
        await settle();
        expect(logRows()).toHaveLength(7);
        let release: (() => void) | undefined;
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadLog') {
                return new Promise<unknown>(resolve => {release = () => resolve(LOG_FIXTURE);});
            }
            return null;
        });
        const button = buttonByText('刷新记录');
        fire(button, 'onClick');
        await settle();
        expect(textContent()).toContain('刷新中…');
        expect(button.hasAttribute('disabled')).toBe(true);
        expect(release).toBeTypeOf('function');
        release?.();
        await flushAsyncWork();
        expect(button.textContent).toContain('刷新记录');
        expect(button.hasAttribute('disabled')).toBe(false);
        expect(logRows()).toHaveLength(5);
    });

    it('复制记录：只复制当前筛选的脱敏文本并说明范围，不含令牌、地址与原始错误', async () => {
        const writeText = vi.fn(async (_text: string) => undefined);
        vi.stubGlobal('navigator', {...(globalThis.navigator as unknown as Record<string, unknown>), clipboard: {writeText}});
        await mountPanel();
        fire(filterButton(1), 'onClick');
        await settle();
        fire(buttonByText('复制记录'), 'onClick');
        await flushAsyncWork();
        const copied = writeText.mock.calls[0]?.[0] as string;
        expect(copied.split('\n')[0]).toBe('同步记录 · 仅失败 · 3 条');
        expect(copied).toContain('认证失败 · HTTP 401');
        expect(copied).toContain('网络异常');
        expect(copied).not.toContain('tok-initial');
        expect(copied).not.toContain('word-source.example');
        expect(copied).not.toContain('Error');
        expect(textContent()).toContain('已复制');
        expect(byClass('fr-ws-feedback.is-ok').textContent).toBe('已复制');
        // 全部筛选复制时范围改写为「全部」。
        fire(filterButton(0), 'onClick');
        await settle();
        fire(buttonByText('复制记录'), 'onClick');
        await flushAsyncWork();
        const allCopied = writeText.mock.calls[1]?.[0] as string;
        expect(allCopied.split('\n')[0]).toBe('同步记录 · 全部 · 7 条');
        expect(allCopied.split('\n')).toHaveLength(8);
    });

    it('复制反馈复位：重复复制会重置驻留时间，卸载后不留计时器', async () => {
        const writeText = vi.fn(async () => undefined);
        vi.stubGlobal('navigator', {...(globalThis.navigator as unknown as Record<string, unknown>), clipboard: {writeText}});
        await mountPanel();
        const button = buttonByText('复制记录');
        try {
            vi.useFakeTimers();
            fire(button, 'onClick');
            await settle();
            expect(textContent()).toContain('已复制');
            await vi.advanceTimersByTimeAsync(1000);
            fire(button, 'onClick');
            await settle();
            // 第二次点击重排驻留时间：第一次的计时器不得提前清掉提示。
            await vi.advanceTimersByTimeAsync(900);
            expect(textContent()).toContain('已复制');
            await vi.advanceTimersByTimeAsync(1000);
            expect(textContent()).not.toContain('已复制');
            // 卸载清理：复制后立刻卸载，计时器不残留。
            fire(button, 'onClick');
            await settle();
            expect(vi.getTimerCount()).toBeGreaterThan(0);
            app?.unmount();
            app = undefined;
            await settle();
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('复制失败与成功可区分：剪贴板拒绝时提示失败', async () => {
        const denied = vi.fn(async () => {throw new Error('clipboard denied');});
        vi.stubGlobal('navigator', {...(globalThis.navigator as unknown as Record<string, unknown>), clipboard: {writeText: denied}});
        await mountPanel();
        fire(buttonByText('复制记录'), 'onClick');
        await flushAsyncWork();
        expect(denied).toHaveBeenCalled();
        expect(textContent()).toContain('复制失败，请稍后重试');
        expect(textContent()).not.toContain('已复制');
        expect(byClass('fr-ws-feedback.is-danger').textContent).toContain('复制失败');
    });

    it.each([
        ['成功带词数', {kind: 'ok', wordCount: 77}, '已同步 77 词', 'is-ok'],
        ['成功缺词数', {kind: 'ok'}, '已同步 0 词', 'is-ok'],
        ['失败带状态码', {kind: 'failed', errorCode: 'rate-limit', status: 429}, '服务端限速 · HTTP 429', 'is-danger'],
        ['失败无状态码', {kind: 'failed', errorCode: 'quota'}, '词数超过上限', 'is-danger'],
        ['限速跳过带时间', {kind: 'skipped', reason: 'cooldown', nextAt: 1700003600000}, '后恢复', 'is-warn'],
        ['未配置跳过', {kind: 'skipped', reason: 'unconfigured'}, '请先填写地址与访问令牌', 'is-warn'],
        ['空回执', null, '操作失败，请稍后重试', 'is-danger'],
    ])('立即刷新结果：%s', async (_name, outcome, expected, tone) => {
        await mountPanel();
        queueOutcome('wordSourceRefreshNow', outcome);
        await clickRefresh();
        expect(textContent()).toContain(expected);
        const feedback = byClass(`fr-ws-feedback.${tone}`);
        expect(feedback.textContent).toContain(expected);
        // 成功绝不用红色标记。
        if (tone === 'is-ok') expect(feedback.getAttribute('class')).not.toContain('is-danger');
    });

    it('立即刷新：进行中文案与禁用、消息异常与回收', async () => {
        await mountPanel();
        let release: (() => void) | undefined;
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceRefreshNow') {
                return new Promise<unknown>(resolve => {release = () => resolve({kind: 'ok', wordCount: 5});});
            }
            return null;
        });
        const button = buttonByText('刷新');
        fire(button, 'onClick');
        await settle();
        expect(textContent()).toContain('同步中…');
        expect(button.hasAttribute('disabled')).toBe(true);
        release?.();
        await flushAsyncWork();
        expect(textContent()).toContain('已同步 5 词');
        expect(button.textContent).toContain('刷新');
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceRefreshNow') throw new Error('background down');
            return null;
        });
        await clickRefresh();
        expect(textContent()).toContain('操作失败，请稍后重试');
    });

    it('配置广播缺字段时的容错：草稿回空、颜色回默认、连接区自动展开', async () => {
        await mountPanel();
        emitConfig({wordSourceHighlightEnabled: false});
        await settle();
        expect(byClass('fr-ws-master-input').getAttribute('checked')).toBe(null);
        expect(document.querySelector('.fr-ws-conn-body')).not.toBeNull();
        expect(textContent()).toContain('未配置');
        const samples = all('.fr-ws-sample');
        expect(samples[0]?.getAttribute('style')).toContain('#22c55e');
        expect(samples[2]?.getAttribute('style')).toContain('#ef4444');
        // 未配置后再次输入地址：连接区保持展开，可继续配置。
        fire(requireElement('.fr-ws-input[type="url"]'), 'onChange', {target: {value: 'https://word.example.com'}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceApiUrl: 'https://word.example.com'}, expect.anything());
        expect(document.querySelector('.fr-ws-conn-body')).not.toBeNull();
    });

    it('后台状态形状异常按缺省处理：空响应、类型不符都不显示最近错误', async () => {
        let stateValue: unknown = null;
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return stateValue;
            if (message?.type === 'wordSourceReadLog') return LOG_FIXTURE;
            return null;
        });
        await mountPanel();
        expect(textContent()).toContain('上次同步 2010 词');
        expect(document.querySelector('.fr-ws-summary-error')).toBeNull();
        stateValue = {lastSuccessAt: 'not-a-number', lastErrorCode: 123, lastErrorStatus: 'soon', verifiedHost: 42};
        fire(buttonByText('刷新记录'), 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('上次同步 2010 词');
        expect(document.querySelector('.fr-ws-summary-error')).toBeNull();
        expect(textContent()).toContain('待验证');
    });

    it('零时间戳的记录时间列回退占位符，不在界面上显示 1970 年', async () => {
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 0, verifiedHost: ''};
            if (message?.type === 'wordSourceReadLog') return [{time: 0, source: 'test', ok: false, status: 500, errorCode: 'parse', durationMs: 5}];
            return null;
        });
        await mountPanel();
        expect(logCells(logRows()[0])[0]).toBe('—');
        expect(logCells(logRows()[0])[2]).toContain('响应解析失败 · HTTP 500');
    });

    it('令牌未保存时更换：从空凭据表构造完整凭据对象并落库', async () => {
        store.config.wordSourceApiUrl = '';
        delete (store.config as Record<string, unknown>).token;
        await mountPanel();
        fire(requireElement('.fr-ws-input[type="password"]'), 'onInput', {target: {value: 'tok-x'}});
        await settle();
        fire(buttonByLabel('保存'), 'onClick');
        await flushAsyncWork();
        expect(store.patches).toHaveBeenCalledWith({token: {wordSource: 'tok-x'}}, expect.anything());
    });

    it('时间格式化异常兜底：时间和摘要回退占位符，其余字段照常渲染', async () => {
        class UnformattableDate extends Date {
            constructor(value?: number) {
                if (value === undefined) super();
                else throw new RangeError('invalid date payload');
            }
        }
        vi.stubGlobal('Date', UnformattableDate);
        await mountPanel();
        expect(textContent()).toContain('上次同步 2010 词 · —');
        for (const row of logRows()) expect(logCells(row)[0]).toBe('—');
        expect(textContent()).toContain('成功');
    });

    it('i18n：切换界面语言后标题、表头与开关说明随之更新', async () => {
        await mountPanel();
        expect(textContent()).toContain('生词高亮');
        languageState.ref.value = 'en-US';
        await settle();
        expect(textContent()).toContain('Vocabulary highlight');
        expect(textContent()).toContain('Sync history');
        expect(all('.fr-ws-table th').map(cell => cell.textContent?.trim())[0]).toBe('Time');
        expect(byClass('fr-ws-master-input').getAttribute('aria-label')).toBe('Enable vocabulary highlighting');
        expect(textContent()).toContain('Known');
        expect(textContent()).toContain('Mastered');
    });

    it('日志并发：同步成功后，晚到的旧记录读取不覆盖新记录与摘要', async () => {
        let resolveOld: ((value: unknown) => void) | undefined;
        let logCalls = 0;
        const newLog = [...LOG_FIXTURE, {time: 1700000600000, source: 'auto', ok: true, host: HOST, durationMs: 5, wordCount: 2222}];
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 1700000600000, verifiedHost: HOST};
            if (message?.type === 'wordSourceReadLog') {
                logCalls += 1;
                if (logCalls === 2) return new Promise<unknown>(resolve => {resolveOld = resolve;});
                return logCalls === 1 ? LOG_FIXTURE : newLog;
            }
            if (message?.type === 'wordSourceRefreshNow') return {kind: 'ok', wordCount: 2222};
            return null;
        });
        await mountPanel();
        const refreshRecords = buttonByLabel('刷新记录');
        fire(refreshRecords, 'onClick');
        await settle();
        expect(refreshRecords.textContent).toContain('刷新中');
        fire(buttonByLabel('刷新'), 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('上次同步 2222 词');
        expect(all('.fr-ws-filter')[0].textContent).toBe('全部8');
        expect(refreshRecords.textContent).toContain('刷新记录');
        expect(resolveOld).toBeTypeOf('function');
        // 迟到的旧快照：13 条、2010 词，必须被丢弃。
        resolveOld?.(LOG_FIXTURE);
        await flushAsyncWork();
        expect(textContent()).toContain('上次同步 2222 词');
        expect(textContent()).not.toContain('上次同步 2010 词');
        expect(all('.fr-ws-filter')[0].textContent).toBe('全部8');
        expect(document.querySelector('.fr-ws-log-note.is-danger')).toBeNull();
    });

    it('日志并发：晚到的旧读取失败不把已刷新成功的列表标成读取失败', async () => {
        let rejectOld: ((reason: Error) => void) | undefined;
        let logCalls = 0;
        const newLog = [...LOG_FIXTURE, {time: 1700000600000, source: 'auto', ok: true, host: HOST, durationMs: 5, wordCount: 2222}];
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 1700000600000, verifiedHost: HOST};
            if (message?.type === 'wordSourceReadLog') {
                logCalls += 1;
                if (logCalls === 2) return new Promise<unknown>((_resolve, reject) => {rejectOld = reject;});
                return logCalls === 1 ? [] : newLog;
            }
            if (message?.type === 'wordSourceRefreshNow') return {kind: 'ok', wordCount: 2222};
            return null;
        });
        await mountPanel();
        expect(textContent()).toContain('暂无同步记录');
        fire(buttonByLabel('刷新记录'), 'onClick');
        await settle();
        fire(buttonByLabel('刷新'), 'onClick');
        await flushAsyncWork();
        expect(logRows()).toHaveLength(5);
        rejectOld?.(new Error('late failure'));
        await flushAsyncWork();
        expect(document.querySelector('.fr-ws-log-note.is-danger')).toBeNull();
        expect(logRows()).toHaveLength(5);
    });

    it('状态并发：更早发起的验证结论读取迟到时不覆盖最新结论', async () => {
        let resolveStaleState: ((value: unknown) => void) | undefined;
        let stateCalls = 0;
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') {
                stateCalls += 1;
                if (stateCalls === 2) return new Promise<unknown>(resolve => {resolveStaleState = resolve;});
                if (stateCalls === 3) return {lastSuccessAt: 1700000500000, verifiedHost: ''};
                return {lastSuccessAt: 1700000500000, verifiedHost: HOST};
            }
            if (message?.type === 'wordSourceReadLog') return LOG_FIXTURE;
            if (message?.type === 'wordSourceTestConnection') return {kind: 'ok', wordCount: 4};
            return null;
        });
        await mountPanel();
        expect(textContent()).toContain('已验证');
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        fire(buttonByLabel('测试连接'), 'onClick');
        await settle();
        expect(textContent()).toContain('已连接，读取 4 词');
        // 外部改了凭据：旧回执作废并重新取结论（第 3 次读取为未验证）。
        emitConfig({...store.config, token: {wordSource: 'tok-changed'}});
        await settle();
        expect(textContent()).toContain('待验证');
        expect(textContent()).not.toContain('已连接，读取 4 词');
        expect(resolveStaleState).toBeTypeOf('function');
        resolveStaleState?.({lastSuccessAt: 1700000500000, verifiedHost: HOST});
        await settle();
        expect(textContent()).toContain('待验证');
        expect(textContent()).not.toContain('已验证');
    });

    it('测试连接与同步刷新互斥：任一在途时重复点击不会发出第二个请求', async () => {
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        let releaseTest: (() => void) | undefined;
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceTestConnection') {
                return new Promise<unknown>(resolve => {releaseTest = () => resolve({kind: 'ok', wordCount: 1});});
            }
            return null;
        });
        const testButton = buttonByLabel('测试连接');
        const refreshButton = buttonByLabel('刷新');
        fire(testButton, 'onClick');
        await settle();
        expect(testButton.hasAttribute('disabled')).toBe(true);
        expect(refreshButton.hasAttribute('disabled')).toBe(true);
        let calls = store.messages.mock.calls.length;
        fire(testButton, 'onClick');
        await settle();
        fire(refreshButton, 'onClick');
        await settle();
        expect(store.messages.mock.calls.length).toBe(calls);
        releaseTest?.();
        await flushAsyncWork();
        let releaseRefresh: (() => void) | undefined;
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceRefreshNow') {
                return new Promise<unknown>(resolve => {releaseRefresh = () => resolve({kind: 'ok', wordCount: 2});});
            }
            return null;
        });
        fire(refreshButton, 'onClick');
        await settle();
        expect(refreshButton.hasAttribute('disabled')).toBe(true);
        expect(testButton.hasAttribute('disabled')).toBe(true);
        calls = store.messages.mock.calls.length;
        fire(refreshButton, 'onClick');
        await settle();
        fire(testButton, 'onClick');
        await settle();
        expect(store.messages.mock.calls.length).toBe(calls);
        releaseRefresh?.();
        await flushAsyncWork();
        expect(textContent()).toContain('已同步 2 词');
    });

    it('同地址更换令牌后重新取验证结论，并清除上一轮成功回执', async () => {
        let verifiedHost = HOST;
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 1700000500000, verifiedHost};
            if (message?.type === 'wordSourceReadLog') return LOG_FIXTURE;
            if (message?.type === 'wordSourceTestConnection') return {kind: 'ok', wordCount: 3};
            return null;
        });
        await mountPanel();
        expect(textContent()).toContain('已验证');
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        fire(buttonByLabel('测试连接'), 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('已连接，读取 3 词');
        // 后台在令牌变更后把验证结论派生为未验证。
        verifiedHost = '';
        fire(buttonByLabel('更换'), 'onClick');
        await settle();
        fire(requireElement('.fr-ws-input[type="password"]'), 'onInput', {target: {value: 'tok-next'}});
        await settle();
        fire(buttonByLabel('保存'), 'onClick');
        await flushAsyncWork();
        expect(store.patches).toHaveBeenCalledWith({token: {wordSource: 'tok-next'}}, expect.anything());
        expect(textContent()).toContain('待验证');
        expect(textContent()).not.toContain('已验证');
        expect(textContent()).not.toContain('已连接，读取 3 词');
    });

    it('换令牌后状态读取失败：旧的「已验证」必须立即撤销', async () => {
        let failState = false;
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') {
                if (failState) throw new Error('storage unavailable');
                return {lastSuccessAt: 1700000500000, verifiedHost: HOST};
            }
            if (message?.type === 'wordSourceReadLog') return LOG_FIXTURE;
            return null;
        });
        await mountPanel();
        expect(textContent()).toContain('已验证');
        failState = true;
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        fire(buttonByLabel('更换'), 'onClick');
        await settle();
        fire(requireElement('.fr-ws-input[type="password"]'), 'onInput', {target: {value: 'tok-next'}});
        await settle();
        fire(buttonByLabel('保存'), 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('待验证');
        expect(textContent()).not.toContain('已验证');
        expect(textContent()).not.toContain('已连接');
    });

    it('上一轮的「需重新测试连接」不会和测试成功同屏', async () => {
        await mountPanel();
        queueOutcome('wordSourceRefreshNow', {kind: 'skipped', reason: 'host-unverified'});
        await clickRefresh();
        expect(textContent()).toContain('地址已变更，需重新测试连接');
        await clickTest();
        expect(textContent()).toContain('已连接，读取 1978 词');
        expect(textContent()).not.toContain('地址已变更，需重新测试连接');
    });

    it('令牌输入非空值后点取消：不写配置并回到掩码态', async () => {
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        fire(buttonByLabel('更换'), 'onClick');
        await settle();
        expect(requireElement('.fr-ws-token-edit')).toBeDefined();
        store.patches.mockClear();
        const token = requireElement('.fr-ws-input[type="password"]') as HTMLInputElement;
        // 失焦（change）只更新草稿，不触发保存；随后点取消也不得落库。
        fire(token, 'onInput', {target: {value: 'tok-discarded'}});
        await settle();
        fire(buttonByLabel('取消'), 'onClick');
        await flushAsyncWork();
        expect(store.patches).not.toHaveBeenCalled();
        expect(document.querySelector('.fr-ws-input[type="password"]')).toBeNull();
        expect(byClass('fr-ws-token-mask').textContent).toBe('••••••••');
        // 再次进入编辑时草稿已清空，不会把上一条被取消的值带回来。
        fire(buttonByLabel('更换'), 'onClick');
        await settle();
        expect((requireElement('.fr-ws-input[type="password"]') as HTMLInputElement).value).toBe('');
    });

    it('清除令牌：写空串并回到未配置态；失败时保留原令牌', async () => {
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        fire(buttonByLabel('清除'), 'onClick');
        await flushAsyncWork();
        expect(store.patches).toHaveBeenCalledWith({token: {wordSource: ''}}, expect.anything());
        expect(document.querySelector('.fr-ws-token-mask')).toBeNull();
        expect(document.querySelector('.fr-ws-input[type="password"]')).not.toBeNull();
        // 失败回滚：原令牌仍在，掩码恢复。
        store.config = store.makeConfig();
        store.listeners.length = 0;
        store.messages.mockClear();
        app?.unmount();
        app = undefined;
        await settle();
        store.patches.mockImplementationOnce(async () => {throw new Error('config storage down');});
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        fire(buttonByLabel('清除'), 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('设置保存失败');
        expect(byClass('fr-ws-token-mask').textContent).toBe('••••••••');
    });

    it('配置广播只改颜色时不重复读取验证状态', async () => {
        await mountPanel();
        const stateReads = () => store.messages.mock.calls.filter(call => (call[0] as {type?: string})?.type === 'wordSourceReadState').length;
        const before = stateReads();
        expect(before).toBeGreaterThan(0);
        emitConfig({...store.config, wordSourceStateFuzzyColor: '#123456'});
        await settle();
        expect(stateReads()).toBe(before);
    });

    it('刷新记录成功时就近反馈「记录已刷新」，驻留后自动消失', async () => {
        await mountPanel();
        try {
            vi.useFakeTimers();
            fire(buttonByLabel('刷新记录'), 'onClick');
            await settle();
            expect(textContent()).toContain('记录已刷新');
            expect(byClass('fr-ws-feedback.is-ok').textContent).toBe('记录已刷新');
            await vi.advanceTimersByTimeAsync(1800);
            await settle();
            expect(textContent()).not.toContain('记录已刷新');
        } finally {
            vi.useRealTimers();
        }
    });

    it('测试在途时换令牌：旧连接回执作废，不与「待验证」同屏', async () => {
        let resolveTest: ((value: unknown) => void) | undefined;
        let verifiedHost = HOST;
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 1700000500000, verifiedHost};
            if (message?.type === 'wordSourceReadLog') return LOG_FIXTURE;
            if (message?.type === 'wordSourceTestConnection') {
                return new Promise<unknown>(resolve => {resolveTest = resolve;});
            }
            return null;
        });
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        fire(buttonByLabel('测试连接'), 'onClick');
        await settle();
        // 测试在途时同地址换令牌：后台结论变为未验证，旧回执属于旧配置。
        verifiedHost = '';
        fire(buttonByLabel('更换'), 'onClick');
        await settle();
        fire(requireElement('.fr-ws-input[type="password"]'), 'onInput', {target: {value: 'tok-next'}});
        await settle();
        fire(buttonByLabel('保存'), 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('待验证');
        expect(resolveTest).toBeTypeOf('function');
        resolveTest?.({kind: 'ok', wordCount: 4599});
        await flushAsyncWork();
        expect(textContent()).not.toContain('已连接，读取 4599 词');
        expect(textContent()).toContain('待验证');
        expect(textContent()).not.toContain('已验证');
        expect(buttonByLabel('测试连接').hasAttribute('disabled')).toBe(false);
    });

    it('测试在途时配置变化且旧请求失败：不显示失败回执', async () => {
        let rejectTest: ((reason: Error) => void) | undefined;
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 1700000500000, verifiedHost: ''};
            if (message?.type === 'wordSourceReadLog') return LOG_FIXTURE;
            if (message?.type === 'wordSourceTestConnection') {
                return new Promise<unknown>((_resolve, reject) => {rejectTest = reject;});
            }
            return null;
        });
        await mountPanel();
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        fire(buttonByLabel('测试连接'), 'onClick');
        await settle();
        emitConfig({...store.config, wordSourceApiUrl: 'https://other.example.com'});
        await settle();
        expect(rejectTest).toBeTypeOf('function');
        rejectTest?.(new Error('old request failed'));
        await flushAsyncWork();
        expect(textContent()).not.toContain('操作失败');
        expect(buttonByLabel('测试连接').hasAttribute('disabled')).toBe(false);
    });

    it('同步在途时换令牌：旧同步回执作废', async () => {
        let resolveRefresh: ((value: unknown) => void) | undefined;
        let verifiedHost = HOST;
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 1700000500000, verifiedHost};
            if (message?.type === 'wordSourceReadLog') return LOG_FIXTURE;
            if (message?.type === 'wordSourceRefreshNow') {
                return new Promise<unknown>(resolve => {resolveRefresh = resolve;});
            }
            return null;
        });
        await mountPanel();
        fire(buttonByLabel('刷新'), 'onClick');
        await settle();
        verifiedHost = '';
        fire(byClass('fr-ws-conn-head'), 'onClick');
        await settle();
        fire(buttonByLabel('更换'), 'onClick');
        await settle();
        fire(requireElement('.fr-ws-input[type="password"]'), 'onInput', {target: {value: 'tok-next'}});
        await settle();
        fire(buttonByLabel('保存'), 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('待验证');
        expect(resolveRefresh).toBeTypeOf('function');
        resolveRefresh?.({kind: 'ok', wordCount: 2222});
        await flushAsyncWork();
        expect(textContent()).not.toContain('已同步 2222 词');
        expect(textContent()).toContain('待验证');
        expect(buttonByLabel('刷新').hasAttribute('disabled')).toBe(false);
    });

    it('同步在途时配置变化且旧请求失败：不显示失败回执', async () => {
        let rejectRefresh: ((reason: Error) => void) | undefined;
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 1700000500000, verifiedHost: ''};
            if (message?.type === 'wordSourceReadLog') return LOG_FIXTURE;
            if (message?.type === 'wordSourceRefreshNow') {
                return new Promise<unknown>((_resolve, reject) => {rejectRefresh = reject;});
            }
            return null;
        });
        await mountPanel();
        fire(buttonByLabel('刷新'), 'onClick');
        await settle();
        emitConfig({...store.config, token: {wordSource: 'tok-other'}});
        await settle();
        expect(rejectRefresh).toBeTypeOf('function');
        rejectRefresh?.(new Error('old request failed'));
        await flushAsyncWork();
        expect(textContent()).not.toContain('操作失败');
        expect(buttonByLabel('刷新').hasAttribute('disabled')).toBe(false);
    });

    it('卸载时取消配置订阅，组件不再响应广播', async () => {
        await mountPanel();
        expect(store.listeners).toHaveLength(1);
        app?.unmount();
        app = undefined;
        expect(store.listeners).toHaveLength(0);
        expect(() => emitConfig({wordSourceHighlightEnabled: false})).not.toThrow();
    });
});

describe('property: 换词源地址不会拖走令牌草稿', () => {
    it('等效 origin 保留未保存令牌草稿；地址真的变化则以新配置广播清空，且绝不把草稿带到新地址保存', async () => {
        await forAll('地址切换与令牌草稿', {
            seed: 0x70CE4,
            runs: 8,
            make: random => random.pick([HOST + '/', HOST.toUpperCase() + '/', ' https://new.example ', 'https://other.example:9443']),
        }, async next => {
            app?.unmount();
            app = undefined;
            store.listeners.length = 0;
            document = parseHTML('<html><head></head><body><div id="app"></div></body></html>').document as unknown as Document;
            events = new Map();
            store.config = store.makeConfig();
            store.patches.mockClear();
            store.messages.mockClear();
            await mountPanel();
            fire(byClass('fr-ws-conn-head'), 'onClick');
            await settle();
            fire(buttonByLabel('更换'), 'onClick');
            await settle();
            const token = requireElement('.fr-ws-input[type="password"]') as HTMLInputElement;
            fire(token, 'onInput', {target: {value: 'draft-before-change'}});
            const url = requireElement('.fr-ws-input[type="url"]');
            fire(url, 'onChange', {target: {value: next}});
            await flushAsyncWork();
            if (next === HOST + '/' || next === HOST.toUpperCase() + '/') {
                expect(token.value).toBe('draft-before-change');
                expect(store.patches).not.toHaveBeenCalled();
            } else {
                expect(store.patches).toHaveBeenCalledExactlyOnceWith(
                    {wordSourceApiUrl: next.trim().replace(/\/$/, '')}, expect.anything(),
                );
                emitConfig({...store.config, wordSourceApiUrl: next.trim().replace(/\/$/, ''), token: {}});
                await settle();
                expect((requireElement('.fr-ws-input[type="password"]') as HTMLInputElement).value).toBe('');
            }
        });
    });
});
