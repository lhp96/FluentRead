/**
 * @file tests/wordSourceSettings.test.ts
 * 文件职责：执行词源高亮设置面板的真实 Vue 模板，验证开关/地址/令牌/四状态/测试连接/立即刷新/请求日志的交互语义。
 * 主要内容：非法地址回显不落库、合法 https 才 patch、令牌经凭据映射、三种拒绝语义分开展示（30 分钟间隔/限速/认证失败）、
 * 日志列表渲染与复制；补充异常与回滚：保存失败只回退本次写入的键（保存期间收到更新的配置广播时以广播为准，
 * 不被旧快照覆盖；非默认色回滚到实际保存值）、忙保护与颜色下拉/拾色器统一禁用、后台消息异常与返回值形状容错、
 * 结果语义矩阵（ok/skipped/failed 全分支、未知原因、空响应）、复制成功复位与剪贴板失败静默、
 * 时间格式化异常兜底（断言不依赖运行环境语言）。
 * 浏览器消息与配置存储全部由端口替代，不触碰真实网络与存储。
 * 模块边界：Vue、面板模板保持真实；Element Plus 未被本面板使用，原生控件走自定义渲染器。
 */
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import * as vue from 'vue';
import Settings from '@/src/features/wordSource/ui/WordSourceHighlightSettings.vue';

const store = vi.hoisted(() => {
    function makeConfig(): Record<string, unknown> {
        return {
            wordSourceHighlightEnabled: true, wordSourceApiUrl: 'https://word-source.example:9443',
            token: {'wordSource': 'tok-initial'} as Record<string, string>,
            wordSourceStatePassEnabled: false, wordSourceStateFuzzyEnabled: true,
            wordSourceStateNoEnabled: true, wordSourceStateMasteredEnabled: false,
            wordSourceStatePassColor: '#22c55e', wordSourceStateFuzzyColor: '#eab308',
            wordSourceStateNoColor: '#ef4444', wordSourceStateMasteredColor: '#9ca3af',
        };
    }
    const defaultMessages = async (message: {type?: string}): Promise<unknown> => {
        if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 1700000000000, verifiedHost: 'https://word-source.example:9443'};
        if (message?.type === 'wordSourceReadLog') return [
            {time: 1700000000000, source: 'auto', ok: true, host: 'https://word-source.example:9443', durationMs: 120, wordCount: 1978},
            {time: 1700000000001, source: 'test', ok: false, status: 401, errorCode: 'auth', host: 'https://word-source.example:9443', durationMs: 30},
        ];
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
vi.mock('@/src/ui/i18n', () => ({useUiI18n: () => ({language: 'zh-CN'})}));
vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: store.messages}}}));

let app: vue.App | undefined, document: Document, root: HTMLElement;
let events: Map<Element, Record<string, unknown>>;
async function settle(): Promise<void> {
    await vue.nextTick();
    await Promise.resolve();
    await vue.nextTick();
}

/** 深异步链（pending 消息释放、runTest 多层 await 续延）后的确定性冲刷：宏任务边界保证全部微任务与最终渲染落地。 */
async function flushAsyncWork(): Promise<void> {
    await settle();
    await new Promise(resolve => {setTimeout(resolve, 0);});
    await settle();
}

beforeEach(() => {
    document = parseHTML('<html><head></head><body><div id="app"></div></body></html>').document as unknown as Document;
    events = new Map();
    // 每个用例从同一份原始配置出发，避免前序用例的配置变更渗入后续断言。
    store.config = store.makeConfig();
    store.patches.mockClear();
    store.messages.mockClear();
});

afterEach(async () => {
    app?.unmount();
    app = undefined;
    // mockReset 清空调用、一次性实现队列并恢复 vi.fn(impl) 的原始实现，防止用例内的消息/补丁序列渗入后续用例。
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

async function mountPanel(): Promise<void> {
    const renderer = vue.createRenderer({
        patchProp(el: any, key: string, _before: unknown, value: any) {
            const handlers = events.get(el) ?? {};
            events.set(el, handlers);
            if (/^on[A-Z]/u.test(key)) {handlers[key] = value; return;}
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
    await settle();
    // 后台消息的异步装载用真实宏任务冲洗一次，保证日志与状态到位。
    await new Promise(resolve => {setTimeout(resolve, 0);});
    await settle();
}

function inputByType(type: string, index = 0): Element {
    const inputs = [...document.querySelectorAll(`input[type="${type}"]`)];
    expect(inputs.length, `缺少 type=${type} 输入`).toBeGreaterThan(index);
    return inputs[index] as Element;
}

function buttonByText(part: string): Element {
    const button = [...document.querySelectorAll('button')].find(item => item.textContent?.includes(part));
    expect(button, `缺少「${part}」按钮`).toBeDefined();
    return button as Element;
}

function requireElement(selector: string): Element {
    const element = document.querySelector(selector);
    expect(element, `缺少元素 ${selector}`).not.toBeNull();
    return element as Element;
}

/** 队列化一次「测试连接」结果；随后的状态/日志读取保持成功形状，让断言聚焦提示文案。 */
function queueTestOutcome(outcome: unknown): void {
    store.messages.mockImplementationOnce(async (message: {type?: string}) => {
        if (message?.type === 'wordSourceTestConnection') return outcome;
        if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 1700000000000, verifiedHost: 'https://word-source.example:9443'};
        if (message?.type === 'wordSourceReadLog') return [];
        return null;
    });
}

/** 队列化一次「立即刷新」结果，口径与 queueTestOutcome 一致。 */
function queueRefreshOutcome(outcome: unknown): void {
    store.messages.mockImplementationOnce(async (message: {type?: string}) => {
        if (message?.type === 'wordSourceRefreshNow') return outcome;
        if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 1700000000000, verifiedHost: 'https://word-source.example:9443'};
        if (message?.type === 'wordSourceReadLog') return [];
        return null;
    });
}

describe('词源设置面板', () => {
    it('初始渲染：总开关勾选、地址与令牌草稿来自配置、日志与状态从后台装载', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        const master = inputByType('checkbox', 0);
        // 自定义渲染器把 checked 落为属性；linkedom 对动态属性不回填 .checked
        expect(master.getAttribute('checked')).toBe('true');
        expect(textContent()).toContain('上次成功读取');
        expect(textContent()).toContain('1978 词');
        expect(textContent()).toContain('auth');
        expect(textContent()).toContain('自动');
        expect(textContent()).toContain('测试');
        expect(store.messages).toHaveBeenCalledWith({type: 'wordSourceReadState'});
        expect(store.messages).toHaveBeenCalledWith({type: 'wordSourceReadLog'});
    });

    it('总开关关闭时 patch 开关字段', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        const master = inputByType('checkbox', 0);
        fire(master, 'onChange', {target: {checked: false}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceHighlightEnabled: false}, expect.anything());
    });

    it('非法地址回显提示且不落库；合法 https 才 patch', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        const url = inputByType('url') as HTMLInputElement;
        fire(url, 'onChange', {target: {value: 'http://host.example'}});
        await settle();
        expect(textContent()).toContain('只填 https://host[:port]');
        expect(store.patches).not.toHaveBeenCalled();
        fire(url, 'onChange', {target: {value: 'https://word.example.com'}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceApiUrl: 'https://word.example.com'}, expect.anything());
    });

    it('令牌修改经凭据映射落库', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        const token = inputByType('password');
        fire(token, 'onChange', {target: {value: 'tok-next'}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({token: {'wordSource': 'tok-next'}}, expect.anything());
    });

    it('测试连接展示成功与词数；立即刷新展示下次可刷新时间（三种拒绝语义分离）', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        const buttons = [...document.querySelectorAll('button')];
        const testButton = buttons.find(item => item.textContent?.includes('测试连接')) as HTMLButtonElement;
        const refreshButton = buttons.find(item => item.textContent?.includes('立即刷新')) as HTMLButtonElement;
        expect(testButton).toBeDefined();
        fire(testButton, 'onClick');
        await settle();
        expect(textContent()).toContain('连接成功，已读取 1978 个词');
        fire(refreshButton, 'onClick');
        await settle();
        expect(textContent()).toContain('距上次成功读取不足 30 分钟');
        // 认证失败语义
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceTestConnection') return {kind: 'failed', errorCode: 'auth'};
            if (message?.type === 'wordSourceReadState') return {lastSuccessAt: 0};
            if (message?.type === 'wordSourceReadLog') return [];
            return null;
        });
        fire(testButton, 'onClick');
        await settle();
        expect(textContent()).toContain('认证失败');
        // 服务端限速语义
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceTestConnection') return {kind: 'failed', errorCode: 'rate-limit'};
            return null;
        });
        fire(testButton, 'onClick');
        await settle();
        expect(textContent()).toContain('服务端限速');
    });

    it('状态开关与颜色：合法 hex 落库、非法色不落库', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        // 状态行有独立容器：按行定位，避免开发期开关插在中间时索引漂移。
        const rows = [...document.querySelectorAll('.fr-wordsource-state')];
        expect(rows).toHaveLength(4);
        const passSwitch = rows[0].querySelector('input[type="checkbox"]') as HTMLInputElement;
        fire(passSwitch, 'onChange', {target: {checked: true}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceStatePassEnabled: true}, expect.anything());
        const colorInputs = [...document.querySelectorAll('input[type="color"]')];
        fire(colorInputs[1] as Element, 'onChange', {target: {value: '#ABCDEF'}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceStateFuzzyColor: '#abcdef'}, expect.anything());
        const selects = [...document.querySelectorAll('select')];
        fire(selects[1] as Element, 'onChange', {target: {value: 'rgb(1,2,3)'}});
        await settle();
        expect(store.patches).not.toHaveBeenCalledWith({wordSourceStateNoColor: 'rgb(1,2,3)'}, expect.anything());
    });

    it('日志渲染四要素且复制走剪贴板', async () => {
        root = document.getElementById('app') as HTMLElement;
        const writeText = vi.fn(async () => undefined);
        vi.stubGlobal('navigator', {...(globalThis.navigator as unknown as Record<string, unknown>), clipboard: {writeText}});
        await mountPanel();
        await new Promise(resolve => {setTimeout(resolve, 0);});
        await settle();
        await new Promise(resolve => {setTimeout(resolve, 0);});
        await settle();
        expect(document.querySelectorAll('.fr-wordsource-loglist li')).toHaveLength(2);
        expect(textContent()).toContain('30ms');
        expect(textContent()).toContain('120ms');
        const copyButton = [...document.querySelectorAll('button')].find(item => item.textContent?.includes('复制日志')) as HTMLButtonElement;
        fire(copyButton, 'onClick');
        await settle();
        expect(writeText).toHaveBeenCalledWith(expect.stringContaining('auth'));
        vi.unstubAllGlobals();
    });

    it('配置订阅刷新草稿', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        store.config.wordSourceApiUrl = 'https://next.example.com';
        for (const listener of [...store.listeners]) listener(store.config);
        await settle();
        const url = inputByType('url') as HTMLInputElement;
        expect(url.value).toBe('https://next.example.com');
    });

    // ===== 以下为异常、回滚与完整交互矩阵的补充用例（目标：面板四维 100% 覆盖） =====

    it('保存失败回滚（开关与四状态）：恢复原值并提示失败，开发开关回滚后 http 回环仍被拒', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        store.patches.mockImplementation(async () => {throw new Error('config storage down');});
        const master = inputByType('checkbox', 0);
        fire(master, 'onChange', {target: {checked: false}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceHighlightEnabled: false}, expect.anything());
        expect(master.getAttribute('checked')).toBe('true');
        expect(textContent()).toContain('设置保存失败');
        const dev = requireElement('.fr-wordsource-dev input[type="checkbox"]');
        fire(dev, 'onChange', {target: {checked: true}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceDevAllowLoopback: true}, expect.anything());
        expect(textContent()).toContain('设置保存失败');
        const rows = [...document.querySelectorAll('.fr-wordsource-state')];
        const fuzzySwitch = rows[1].querySelector('input[type="checkbox"]') as Element;
        fire(fuzzySwitch, 'onChange', {target: {checked: false}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceStateFuzzyEnabled: false}, expect.anything());
        expect(fuzzySwitch.getAttribute('checked')).toBe('true');
        const colorInputs = [...document.querySelectorAll('input[type="color"]')];
        const masteredColor = colorInputs[3] as HTMLInputElement;
        fire(masteredColor, 'onChange', {target: {value: '#60a5fa'}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceStateMasteredColor: '#60a5fa'}, expect.anything());
        expect(masteredColor.value).toBe('#9ca3af');
        // 开发开关确实回滚为关：http 回环地址依旧被拒，不产生地址 patch。
        store.patches.mockClear();
        const url = inputByType('url') as HTMLInputElement;
        fire(url, 'onChange', {target: {value: 'http://127.0.0.1:8000'}});
        await settle();
        expect(textContent()).toContain('只填 https://host[:port]');
        expect(store.patches).not.toHaveBeenCalled();
    });

    it('保存失败回滚（地址与令牌草稿）：草稿恢复为已保存值', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        store.patches.mockImplementation(async () => {throw new Error('config storage down');});
        const url = inputByType('url') as HTMLInputElement;
        fire(url, 'onChange', {target: {value: 'https://next.example.com'}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceApiUrl: 'https://next.example.com'}, expect.anything());
        expect(url.value).toBe('https://word-source.example:9443');
        expect(textContent()).toContain('设置保存失败');
        const token = inputByType('password') as HTMLInputElement;
        fire(token, 'onChange', {target: {value: 'tok-next'}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({token: {'wordSource': 'tok-next'}}, expect.anything());
        expect(token.value).toBe('tok-initial');
        expect(textContent()).toContain('设置保存失败');
    });

    it('非默认色的保存失败回滚：恢复实际保存值而不是默认色', async () => {
        root = document.getElementById('app') as HTMLElement;
        store.config.wordSourceStateMasteredColor = '#123456';
        await mountPanel();
        const color = inputByType('color', 3) as HTMLInputElement;
        expect(color.value).toBe('#123456');
        store.patches.mockRejectedValueOnce(new Error('config storage down'));
        fire(color, 'onChange', {target: {value: '#60a5fa'}});
        await flushAsyncWork();
        expect(textContent()).toContain('设置保存失败');
        // 回滚必须回到实际保存值 #123456，绝不能落到默认色 #9ca3af。
        expect(color.value).toBe('#123456');
    });

    it('保存期间收到更新的配置广播：失败后保留广播里的最新地址，不被旧快照覆盖', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        let rejectSave: ((error: Error) => void) | undefined;
        store.patches.mockImplementationOnce(() => new Promise<undefined>((_resolve, reject) => {rejectSave = reject;}));
        fire(inputByType('checkbox', 0), 'onChange', {target: {checked: false}});
        await settle();
        // 保存期间后台广播了更新的配置（例如其他面板写入）：广播是权威状态。
        for (const listener of [...store.listeners]) listener({...store.config, wordSourceApiUrl: 'https://new.example.org'});
        await settle();
        const url = inputByType('url') as HTMLInputElement;
        expect(url.value).toBe('https://new.example.org');
        expect(rejectSave).toBeTypeOf('function');
        rejectSave?.(new Error('config storage down'));
        await flushAsyncWork();
        expect(textContent()).toContain('设置保存失败');
        expect(url.value).toBe('https://new.example.org');
    });

    it('保存期间颜色下拉与拾色器统一禁用，结束后恢复可编辑', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        let release: (() => void) | undefined;
        store.patches.mockImplementationOnce(() => new Promise<undefined>(resolve => {release = () => resolve(undefined);}));
        fire(inputByType('checkbox', 0), 'onChange', {target: {checked: false}});
        await settle();
        const color = inputByType('color', 3) as HTMLInputElement;
        const select = document.querySelectorAll('.fr-wordsource-state select')[3] as HTMLSelectElement;
        expect(color.hasAttribute('disabled')).toBe(true);
        expect(select.hasAttribute('disabled')).toBe(true);
        expect(release).toBeTypeOf('function');
        release?.();
        await flushAsyncWork();
        expect(color.hasAttribute('disabled')).toBe(false);
        expect(select.hasAttribute('disabled')).toBe(false);
        expect(color.value).toBe('#9ca3af');
        expect(store.patches).toHaveBeenCalledTimes(1);
    });

    it('保存进行中的忙保护：按钮禁用、二次提交被挡下、结束后恢复可交互', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        let release: (() => void) | undefined;
        store.patches.mockImplementationOnce(() => new Promise<undefined>(resolve => {release = () => resolve(undefined);}));
        const master = inputByType('checkbox', 0);
        fire(master, 'onChange', {target: {checked: false}});
        await settle();
        const panel = requireElement('.fr-wordsource');
        expect(panel.getAttribute('aria-busy')).toBe('true');
        const testButton = buttonByText('测试连接');
        const refreshButton = buttonByText('立即刷新');
        expect(testButton.getAttribute('disabled')).toBe('true');
        expect(refreshButton.getAttribute('disabled')).toBe('true');
        // 忙期间的第二次提交被挡下：不重复发起补丁请求。
        fire(inputByType('password'), 'onChange', {target: {value: 'tok-busy'}});
        await settle();
        expect(store.patches).toHaveBeenCalledTimes(1);
        expect(release).toBeTypeOf('function');
        release?.();
        await flushAsyncWork();
        expect(panel.getAttribute('aria-busy')).toBe(null);
        expect(testButton.getAttribute('disabled')).toBe(null);
        expect(refreshButton.getAttribute('disabled')).toBe(null);
        expect(store.patches).toHaveBeenCalledTimes(1);
    });

    it('测试连接与立即刷新的完整结果矩阵：ok 无词数、cooldown 两种、双拒绝原因、未知与缺失原因、空响应与消息异常', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        const testButton = buttonByText('测试连接');
        const refreshButton = buttonByText('立即刷新');
        // ok 但缺词数 → 兜底 0 词
        queueTestOutcome({kind: 'ok'});
        fire(testButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('连接成功，已读取 0 个词');
        // cooldown 带恢复时间
        queueTestOutcome({kind: 'skipped', reason: 'cooldown', nextAt: 1700003600000});
        fire(testButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('服务端限速');
        // cooldown 无恢复时间 → 时间占位为空
        queueTestOutcome({kind: 'skipped', reason: 'cooldown'});
        fire(testButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('服务端限速， 后自动恢复');
        // 两种“主机未验证”拒绝原因共用同一文案
        queueTestOutcome({kind: 'skipped', reason: 'auth-failed'});
        fire(testButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('地址已变更或尚未通过测试连接');
        queueTestOutcome({kind: 'skipped', reason: 'host-unverified'});
        fire(testButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('地址已变更或尚未通过测试连接');
        // 未配置
        queueTestOutcome({kind: 'skipped', reason: 'unconfigured'});
        fire(testButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('请先填写地址与访问令牌');
        // 未知原因 → 原样透出，便于排查
        queueTestOutcome({kind: 'skipped', reason: 'disabled'});
        fire(testButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('disabled');
        // 缺失原因 → 空提示，不渲染通知节点
        queueTestOutcome({kind: 'skipped'});
        fire(testButton, 'onClick');
        await flushAsyncWork();
        expect(document.querySelectorAll('.fr-wordsource-notice')).toHaveLength(0);
        // 后台消息本身失败 → 统一保存失败提示，按钮恢复
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceTestConnection') throw new Error('background down');
            return null;
        });
        fire(testButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('设置保存失败');
        expect(testButton.textContent).toContain('测试连接');
        // 空响应 → 失败回执兜底
        queueTestOutcome(null);
        fire(testButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('失败: ');
        // 立即刷新侧：限速带恢复时间、其他错误码带状态码、空响应、消息异常
        queueRefreshOutcome({kind: 'failed', errorCode: 'rate-limit', nextAt: 1700003600000});
        fire(refreshButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('服务端限速');
        queueRefreshOutcome({kind: 'failed', errorCode: 'network', status: 503});
        fire(refreshButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('失败: network (503)');
        queueRefreshOutcome(null);
        fire(refreshButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('失败: ');
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceRefreshNow') throw new Error('background down');
            return null;
        });
        fire(refreshButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('设置保存失败');
        expect(refreshButton.textContent).toContain('立即刷新');
    });

    it('测试连接与立即刷新的进行中状态：按钮转“正在…”并禁用，完成后回执并恢复', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        let releaseTest: (() => void) | undefined;
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceTestConnection') {
                return new Promise<unknown>(resolve => {releaseTest = () => resolve({kind: 'ok', wordCount: 12});});
            }
            return null;
        });
        const testButton = buttonByText('测试连接');
        fire(testButton, 'onClick');
        await settle();
        expect(textContent()).toContain('正在测试');
        expect(testButton.getAttribute('disabled')).toBe('true');
        expect(releaseTest).toBeTypeOf('function');
        releaseTest?.();
        await flushAsyncWork();
        expect(textContent()).toContain('连接成功，已读取 12 个词');
        expect(testButton.textContent).toContain('测试连接');
        let releaseRefresh: (() => void) | undefined;
        store.messages.mockImplementationOnce(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceRefreshNow') {
                return new Promise<unknown>(resolve => {releaseRefresh = () => resolve({kind: 'ok', wordCount: 13});});
            }
            return null;
        });
        const refreshButton = buttonByText('立即刷新');
        fire(refreshButton, 'onClick');
        await settle();
        expect(textContent()).toContain('正在刷新');
        expect(refreshButton.getAttribute('disabled')).toBe('true');
        expect(releaseRefresh).toBeTypeOf('function');
        releaseRefresh?.();
        await flushAsyncWork();
        expect(textContent()).toContain('连接成功，已读取 13 个词');
        expect(refreshButton.textContent).toContain('立即刷新');
    });

    it('后台读取失败不打断面板：状态保持“从未”、日志显示空态', async () => {
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceReadState' || message?.type === 'wordSourceReadLog') throw new Error('storage unavailable');
            return null;
        });
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        expect(textContent()).toContain('上次成功读取：从未');
        expect(textContent()).toContain('暂无请求记录');
        expect(document.querySelectorAll('.fr-wordsource-loglist li')).toHaveLength(0);
    });

    it('后台返回值形状异常按缺省处理：空状态、非数字时间戳、非数组日志与手动来源长耗时', async () => {
        let stateValue: unknown = null;
        let logValue: unknown = 'not-an-array';
        store.messages.mockImplementation(async (message: {type?: string}) => {
            if (message?.type === 'wordSourceTestConnection') return {kind: 'ok', wordCount: 3};
            if (message?.type === 'wordSourceReadState') return stateValue;
            if (message?.type === 'wordSourceReadLog') return logValue;
            return null;
        });
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        const testButton = buttonByText('测试连接');
        // 空状态与非数组日志都按缺省值渲染，面板不崩。
        expect(textContent()).toContain('上次成功读取：从未');
        expect(textContent()).toContain('暂无请求记录');
        // 类型不符的字段被丢弃：不显示“最近错误”。
        stateValue = {lastSuccessAt: 'not-a-number', lastErrorCode: 123, cooldownUntil: 'soon', verifiedHost: 42};
        fire(testButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('上次成功读取：从未');
        expect(textContent()).not.toContain('最近错误');
        // 合法状态带最近错误；日志补一条手动来源、零时间戳与秒级耗时的条目。
        stateValue = {lastSuccessAt: 1700000000000, lastErrorCode: 'network', cooldownUntil: 1700003600000};
        logValue = [
            {time: 0, source: 'manual', ok: false, status: 500, errorCode: 'network', host: 'https://word-source.example:9443', durationMs: 1500},
            {time: 1700000000001, source: 'test', ok: true, durationMs: 30},
        ];
        fire(testButton, 'onClick');
        await flushAsyncWork();
        expect(textContent()).toContain('最近错误：network');
        expect(textContent()).toContain('手动');
        expect(textContent()).toContain('1.5s');
        expect(textContent()).toContain('从未 · 手动');
        expect(textContent()).toContain('500');
    });

    it('日志复制：成功后短暂显示“已复制”，剪贴板不可用时静默保持原样', async () => {
        root = document.getElementById('app') as HTMLElement;
        const writeText = vi.fn(async () => undefined);
        vi.stubGlobal('navigator', {...(globalThis.navigator as unknown as Record<string, unknown>), clipboard: {writeText}});
        await mountPanel();
        await new Promise(resolve => {setTimeout(resolve, 0);});
        await settle();
        const copyButton = buttonByText('复制日志');
        try {
            vi.useFakeTimers();
            fire(copyButton, 'onClick');
            await settle();
            expect(copyButton.textContent).toContain('已复制');
            expect(writeText).toHaveBeenCalledWith(expect.stringContaining('自动'));
            // 1.5 秒后按钮回到原始文案。
            await vi.advanceTimersByTimeAsync(1500);
            await settle();
            expect(copyButton.textContent).toContain('复制日志');
            expect(copyButton.textContent).not.toContain('已复制');
        } finally {vi.useRealTimers();}
        // 剪贴板拒绝 → 静默：不显示“已复制”，也不抛未捕获异常。
        const denied = vi.fn(async () => {throw new Error('clipboard denied');});
        vi.stubGlobal('navigator', {...(globalThis.navigator as unknown as Record<string, unknown>), clipboard: {writeText: denied}});
        fire(copyButton, 'onClick');
        await settle();
        expect(denied).toHaveBeenCalled();
        expect(copyButton.textContent).toContain('复制日志');
        expect(copyButton.textContent).not.toContain('已复制');
        vi.unstubAllGlobals();
    });

    it('时间格式化异常兜底：Date 构造抛错的条目回退“从未”，其余条目正常渲染', async () => {
        class UnformattableDate extends Date {
            constructor(value?: number) {
                if (value === 1700000000000) throw new RangeError('invalid date payload');
                // 保持 new Date() 无参语义；组件只会带数值调用，此兜底不改变用例行为。
                super(value === undefined ? Date.now() : value);
            }
        }
        vi.stubGlobal('Date', UnformattableDate);
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        expect(textContent()).toContain('上次成功读取：从未');
        // 抛错条目回退“从未”，未抛错条目正常格式化；断言只用与运行环境语言无关的稳定片段。
        const logItems = [...document.querySelectorAll('.fr-wordsource-loglist li')];
        expect(logItems).toHaveLength(2);
        expect(textContent()).toContain('从未 · 自动');
        expect(logItems[1].textContent).toContain('测试 · 失败 · 401 · auth · 30ms');
        expect(logItems[1].textContent).not.toContain('从未');
        vi.unstubAllGlobals();
    });

    it('开发期回环开关：勾选后 http 回环地址可保存，非回环仍被拒；重复输入相同地址不重复保存', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        // 重复输入当前已保存地址：不重复发起保存。
        const url = inputByType('url') as HTMLInputElement;
        store.patches.mockClear();
        fire(url, 'onChange', {target: {value: 'https://word-source.example:9443'}});
        await settle();
        expect(store.patches).not.toHaveBeenCalled();
        const dev = requireElement('.fr-wordsource-dev input[type="checkbox"]');
        fire(dev, 'onChange', {target: {checked: true}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceDevAllowLoopback: true}, expect.anything());
        expect(dev.getAttribute('checked')).toBe('true');
        // 勾选后 http 回环地址可以落库。
        fire(url, 'onChange', {target: {value: 'http://127.0.0.1:8000'}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({wordSourceApiUrl: 'http://127.0.0.1:8000'}, expect.anything());
        // 开发期开关只放行回环：非回环 http 仍被拒并回滚草稿。
        store.patches.mockClear();
        fire(url, 'onChange', {target: {value: 'http://lan.example:8000'}});
        await settle();
        expect(textContent()).toContain('只填 https://host[:port]');
        expect(store.patches).not.toHaveBeenCalled();
        expect(url.value).toBe('http://127.0.0.1:8000');
    });

    it('配置广播缺字段时的容错：草稿回空、颜色回默认、空地址不发起保存、空令牌映射出完整凭据', async () => {
        root = document.getElementById('app') as HTMLElement;
        await mountPanel();
        // 只带一个键的部分配置广播：缺失字段回退为空/默认而不是抛错。
        for (const listener of [...store.listeners]) listener({wordSourceHighlightEnabled: false});
        await settle();
        const master = inputByType('checkbox', 0);
        expect(master.getAttribute('checked')).toBe(null);
        const url = inputByType('url') as HTMLInputElement;
        expect(url.value).toBe('');
        const colorInputs = [...document.querySelectorAll('input[type="color"]')];
        expect((colorInputs[0] as HTMLInputElement).value).toBe('#22c55e');
        // 令牌缺失时先经历一次保存失败：草稿回退为空而不是残留输入值。
        store.patches.mockImplementationOnce(async () => {throw new Error('config storage down');});
        const token = inputByType('password') as HTMLInputElement;
        fire(token, 'onChange', {target: {value: 'tok-y'}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({token: {'wordSource': 'tok-y'}}, expect.anything());
        expect(token.value).toBe('');
        expect(textContent()).toContain('设置保存失败');
        // 随后正常保存：从空 token 映射出完整凭据对象。
        fire(token, 'onChange', {target: {value: 'tok-x'}});
        await settle();
        expect(store.patches).toHaveBeenCalledWith({token: {'wordSource': 'tok-x'}}, expect.anything());
        // 地址未配置时清空输入：与未配置相等，不发起保存。
        store.patches.mockClear();
        fire(url, 'onChange', {target: {value: ''}});
        await settle();
        expect(store.patches).not.toHaveBeenCalled();
        // 非法地址仍回显提示，草稿回滚为空。
        fire(url, 'onChange', {target: {value: 'http://host.example'}});
        await settle();
        expect(textContent()).toContain('只填 https://host[:port]');
        expect(url.value).toBe('');
        expect(store.patches).not.toHaveBeenCalled();
    });
});
