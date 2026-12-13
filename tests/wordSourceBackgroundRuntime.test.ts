/**
 * @file tests/wordSourceBackgroundRuntime.test.ts
 * 文件职责：验证词源同步后台装配：消息门控、存储键路由、闹钟登记与启动阈值检查、令牌失效、冷启动水合与广播重试。
 * 主要内容：测试连接/立即刷新仅接受可信设置页发送方，读状态/读缓存/读日志仅接受本扩展；
 * 走真实引擎与 stub 的 browser 存储/闹钟端口完成一次成功同步；安装时幂等建 60 分钟检查点闹钟并执行一次阈值判断；
 * 冷启动配置延迟水合：启动检查、闹钟、测试连接与读状态都等到 configReady 后再判定，首次加载令牌不广播；
 * 令牌清空/更换后读状态派生为空 verifiedHost（页面拿不到令牌/指纹），读缓存返回未验证哨兵而不是旧词表；
 * 请求在途换令牌时迟到的成功整份作废，页面仍拿未验证哨兵且旧锁已释放；日志读写故障不影响同步成功与广播；
 * 在途锁记录的主机与令牌指纹只留在后台，派生给页面的状态不含这些字段；启动检查与自动同步的告警只记错误类型；
 * 令牌变化广播一次且监听幂等；广播失败记录脱敏告警并按 500ms/1.5s/4s 有界重试，恢复后不再重试；
 * 遗留 http 配置（含本机回环）一律按未配置处理：自动同步与测试连接保持静止，派生验证对页面返回未验证。
 * 模块边界：只验证装配与门控契约；引擎语义由 wordSourceSyncEngine.test.ts 单独覆盖。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
    WORD_SOURCE_CACHE_CHANGED_MESSAGE, WORD_SOURCE_CACHE_UNVERIFIED, WORD_SOURCE_READ_CACHE_MESSAGE,
    WORD_SOURCE_READ_LOG_MESSAGE, WORD_SOURCE_READ_STATE_MESSAGE, WORD_SOURCE_REFRESH_NOW_MESSAGE,
    WORD_SOURCE_TEST_CONNECTION_MESSAGE,
} from '@/src/features/wordSource/protocol';
import {emptyWordSourceState, WORD_SOURCE_CACHE_KEY, WORD_SOURCE_LOG_KEY, WORD_SOURCE_STATE_KEY} from '@/src/features/wordSource/cacheModel';
import {fingerprintToken} from '@/src/features/wordSource/syncEngine';

/** 已验证主机 + 当前令牌指纹（与 configState.token.wordSource 对应）。 */
const verifiedState = () => ({
    ...emptyWordSourceState(), verifiedHost: 'https://word-source.example:9443',
    tokenFingerprint: fingerprintToken('tok-test'),
});

const extensionId = 'fixture-wordsource-extension';
const defaultConfig = () => ({
    wordSourceHighlightEnabled: true, wordSourceApiUrl: 'https://word-source.example:9443',
    token: {'wordSource': 'tok-test'} as Record<string, string>,
});
const configState = defaultConfig();

const configListeners = vi.hoisted(() => new Set<(next: unknown) => void>());

/** 模拟配置权威的 configReady：默认已就绪，冷启动用例可挂起/拒绝后再放行。 */
const configGate = vi.hoisted(() => {
    let release: () => void = () => undefined;
    let fail: (error?: unknown) => void = () => undefined;
    const gate = {
        promise: Promise.resolve() as Promise<void>,
        hold(): void {
            gate.promise = new Promise<void>((resolve, reject) => {
                release = resolve;
                fail = (error?: unknown) => {reject(error ?? new Error('config hydration failed'));};
            });
        },
        settle(): void {
            gate.promise = Promise.resolve();
        },
    };
    return {
        get promise(): Promise<void> {return gate.promise;},
        hold(): void {gate.hold();},
        release(): void {release();},
        fail(): void {fail();},
        settle(): void {gate.settle();},
    };
});

vi.mock('@/src/services/config/store', () => ({
    config: configState,
    get configReady(): Promise<void> {return configGate.promise;},
    subscribeConfig: (listener: (next: unknown) => void) => {
        configListeners.add(listener);
        return () => {configListeners.delete(listener);};
    },
}));

/** 模拟后台配置仓库提交后对订阅者的通知（真实实现由 config authority 完成）。 */
function notifyConfig(): void {
    for (const listener of [...configListeners]) listener(configState);
}

function setConfigToken(token: string): void {
    configState.token = token ? {'wordSource': token} : {};
    notifyConfig();
}

/** 配置水合与订阅基线都在微任务里落地：断言前先冲掉一层。 */
async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}

/** 分组响应体：与外部词源现行契约一致（四组恒定、空组为 []）。 */
function groupedBody(entries: Record<string, number>): {words: Record<string, string[]>; states: Record<string, string>} {
    const words: Record<string, string[]> = {0: [], 1: [], 2: [], 3: []};
    for (const [name, state] of Object.entries(entries)) words[state].push(name);
    return {words, states: {0: 'pass', 1: 'fuzzy', 2: 'no', 3: 'mastered'}};
}

function jsonResponse(body: unknown, status = 200): Response {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
        },
    });
    return new Response(stream, {status});
}

beforeEach(() => {
    vi.resetModules();
    Object.assign(configState, defaultConfig());
    configListeners.clear();
    configGate.settle();
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(groupedBody({apple: 1}))));
});

function mockBrowser() {
    const store = new Map<string, unknown>();
    const ports = {
        runtime: {id: extensionId, getManifest: vi.fn(() => ({version: '0.0.0'})),
            getURL: vi.fn((path: string) => 'chrome-extension://' + extensionId + path), sendMessage: vi.fn()},
        storage: {local: {
            // 真实实现支持一次取多个键：词表 + 验证状态是同一份快照。
            get: vi.fn(async (key: string | string[]) => {
                const keys = Array.isArray(key) ? key : [key];
                return Object.fromEntries(keys.filter(candidate => store.has(candidate))
                    .map(candidate => [candidate, store.get(candidate)]));
            }),
            set: vi.fn(async (patch: Record<string, unknown>) => {for (const [k, v] of Object.entries(patch)) store.set(k, v);}),
        }},
        alarms: {get: vi.fn(async () => undefined), create: vi.fn(async () => undefined), onAlarm: {addListener: vi.fn()}},
    };
    vi.stubGlobal('browser', ports);
    return {ports, store};
}

function mockBrowserWithFailingWrites() {
    const ports = {
        runtime: {id: extensionId, getManifest: vi.fn(() => ({version: '0.0.0'})),
            getURL: vi.fn((path: string) => 'chrome-extension://' + extensionId + path), sendMessage: vi.fn()},
        storage: {local: {
            get: vi.fn(async () => ({})),
            set: vi.fn(async () => {throw new Error('quota exceeded');}),
        }},
        alarms: {get: vi.fn(async () => undefined), create: vi.fn(async () => undefined), onAlarm: {addListener: vi.fn()}},
    };
    vi.stubGlobal('browser', ports);
    return {ports};
}

function mockBrowserWithFailingReads() {
    const ports = {
        runtime: {id: extensionId, getManifest: vi.fn(() => ({version: '0.0.0'})),
            getURL: vi.fn((path: string) => 'chrome-extension://' + extensionId + path), sendMessage: vi.fn()},
        storage: {local: {
            get: vi.fn(async () => {throw new Error('storage unavailable');}),
            set: vi.fn(async () => undefined),
        }},
        alarms: {get: vi.fn(async () => undefined), create: vi.fn(async () => undefined), onAlarm: {addListener: vi.fn()}},
    };
    vi.stubGlobal('browser', ports);
    return {ports};
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('词源同步后台装配', () => {
    it('测试连接仅接受可信设置页发送方，成功走真实引擎并写缓存与状态', async () => {
        const {ports, store} = mockBrowser();
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [testConnection, refresh, readState, readCache, readLog] = runtime.createWordSourceBackgroundHandlers();
        const external = {id: 'other-extension', url: 'https://example.test/'};
        const content = {id: extensionId, url: 'https://page.example/a'};
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        expect(await testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: external})).toBeNull();
        expect(await refresh.handle({type: WORD_SOURCE_REFRESH_NOW_MESSAGE}, {sender: content})).toBeNull();
        expect(await readState.handle({type: WORD_SOURCE_READ_STATE_MESSAGE}, {sender: external})).toBeNull();
        // 缓存读取：内容脚本与设置页都能取到同一份缓存，外部发送方拿不到。
        expect(await readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: external})).toBeNull();
        // 尚未通过测试连接：读缓存返回未验证哨兵，而不是空缓存或词表。
        expect(await readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content})).toBe(WORD_SOURCE_CACHE_UNVERIFIED);
        const outcome = await testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings});
        expect(outcome).toEqual({kind: 'ok', wordCount: 1});
        expect(fetch).toHaveBeenCalledWith('https://word-source.example:9443/api/sync/words', expect.objectContaining({
            method: 'GET', redirect: 'error',
        }));
        expect(store.get(WORD_SOURCE_CACHE_KEY)).toMatchObject({words: {apple: 1}});
        expect(store.get(WORD_SOURCE_STATE_KEY)).toMatchObject({verifiedHost: 'https://word-source.example:9443', lastSuccessAt: expect.any(Number)});
        await expect(readState.handle({type: WORD_SOURCE_READ_STATE_MESSAGE}, {sender: settings})).resolves.toMatchObject({verifiedHost: 'https://word-source.example:9443'});
        await expect(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content})).resolves.toMatchObject({words: {apple: 1}});
        await expect(readLog.handle({type: WORD_SOURCE_READ_LOG_MESSAGE}, {sender: settings})).resolves.toHaveLength(1);
    });

    it('网页发送方（无 sender.id）读取状态、缓存与日志一律拒绝', async () => {
        mockBrowser();
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [, , readState, readCache, readLog] = runtime.createWordSourceBackgroundHandlers();
        const webpage = {url: 'https://page.example/a'};
        expect(await readState.handle({type: WORD_SOURCE_READ_STATE_MESSAGE}, {sender: webpage})).toBeNull();
        expect(await readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: webpage})).toBeNull();
        expect(await readLog.handle({type: WORD_SOURCE_READ_LOG_MESSAGE}, {sender: webpage})).toBeNull();
    });

    it('安装幂等登记 60 分钟检查点并按阈值触发自动同步', async () => {
        const {store} = mockBrowser();
        configState.wordSourceApiUrl = 'https://word-source.example:9443';
        // 已通过测试连接的 verified 状态（空缓存 → 触发空缓存补拉）
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        runtime.installWordSourceSyncMaintenance(async () => undefined);
        expect(browser.alarms.onAlarm.addListener).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(browser.alarms.create).toHaveBeenCalledWith('fluentread-word-source-sync', {delayInMinutes: 1, periodInMinutes: 60}));
        // 启动阈值检查：空缓存 + 已配置 + 已验证 → 自动同步一次
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        // 重复安装不再登记新闹钟监听（幂等）
        runtime.installWordSourceSyncMaintenance(async () => undefined);
        expect(browser.alarms.onAlarm.addListener).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('总开关关闭时启动阈值检查不发起请求', async () => {
        const {store} = mockBrowser();
        configState.wordSourceHighlightEnabled = false;
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        runtime.installWordSourceSyncMaintenance(async () => undefined);
        await vi.waitFor(() => expect(browser.alarms.create).toHaveBeenCalledWith('fluentread-word-source-sync', expect.anything()));
        // 静止门：开关关闭则完全静止
        await new Promise(resolve => {setTimeout(resolve, 20);});
        expect(fetch).not.toHaveBeenCalled();
    });

    it('闹钟触发时重新执行阈值判断：清空缓存后补拉', async () => {
        const {store} = mockBrowser();
        configState.wordSourceHighlightEnabled = true;
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        runtime.installWordSourceSyncMaintenance(async () => undefined);
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        const listener = (globalThis as typeof globalThis & {browser: ReturnType<typeof mockBrowser> extends {ports: infer P} ? P : never})
            .browser.alarms.onAlarm.addListener.mock.calls[0][0] as (alarm: {name: string}) => void;
        listener({name: 'fluentread-other-alarm'});
        await new Promise(resolve => {setTimeout(resolve, 10);});
        expect(fetch).toHaveBeenCalledTimes(1);
        store.delete(WORD_SOURCE_CACHE_KEY);
        listener({name: 'fluentread-word-source-sync'});
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    });

    it('存储写入失败时同步结果照常返回并告警', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mockBrowserWithFailingWrites();
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [testConnection] = runtime.createWordSourceBackgroundHandlers();
        const settings = {id: extensionId, url: browser.runtime.getURL('/options.html')};
        await expect(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}))
            .resolves.toEqual({kind: 'failed', errorCode: 'network'});
        expect(warnSpy).toHaveBeenCalled();
        warnSpy.mockRestore();
    });

    it('存储读取失败时启动检查告警且不抛出', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mockBrowserWithFailingReads();
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        runtime.installWordSourceSyncMaintenance(async () => undefined);
        await vi.waitFor(() => expect(warnSpy).toHaveBeenCalled());
        expect(fetch).not.toHaveBeenCalled();
        // 告警只记录错误类型：存储错误原文（可能带键名或地址）不进入日志。
        const logged = warnSpy.mock.calls.flat().map(String).join(' ');
        expect(logged).toContain('Error');
        expect(logged).not.toContain('storage unavailable');
        warnSpy.mockRestore();
    });


    it('无词源令牌时测试连接与自动检查都走空令牌分支且不删已存在闹钟', async () => {
        const {ports, store} = mockBrowser();
        // 已存在检查点闹钟：安装链只补启动判断，不重复创建。
        ports.alarms.get.mockResolvedValue({name: 'fluentread-word-source-sync'} as never);
        const savedToken = configState.token;
        (configState as {token: Record<string, string>}).token = {};
        try {
            const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
            // 不传依赖：默认广播端口需要在成功路径上真正被调用。
            const [testConnection] = runtime.createWordSourceBackgroundHandlers();
            const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
            await expect(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}))
                .resolves.toMatchObject({kind: 'skipped', reason: 'unconfigured'});
            expect(ports.alarms.create).not.toHaveBeenCalled();
            store.set(WORD_SOURCE_STATE_KEY, verifiedState());
            await new Promise(resolve => {setTimeout(resolve, 20);});
            expect(fetch).not.toHaveBeenCalled();
        } finally {
            (configState as {token: unknown}).token = savedToken;
        }
    });

    it('立即刷新接受可信设置页并广播变更，读日志拒绝外部发送方', async () => {
        const {ports, store} = mockBrowser();
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const broadcasts: unknown[] = [];
        const [, refresh, , , readLog] = runtime.createWordSourceBackgroundHandlers({
            broadcastTabMessage: async (message: unknown) => {broadcasts.push(message);},
        });
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        const external = {id: 'other-extension', url: 'https://example.test/'};
        await expect(refresh.handle({type: WORD_SOURCE_REFRESH_NOW_MESSAGE}, {sender: settings}))
            .resolves.toEqual({kind: 'ok', wordCount: 1});
        expect(broadcasts.length).toBeGreaterThan(0);
        expect(await readLog.handle({type: WORD_SOURCE_READ_LOG_MESSAGE}, {sender: external})).toBeNull();
    });

    it('默认依赖下成功同步会执行默认广播端口', async () => {
        const {ports, store} = mockBrowser();
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [testConnection] = runtime.createWordSourceBackgroundHandlers();
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        await expect(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}))
            .resolves.toEqual({kind: 'ok', wordCount: 1});
    });

    it('闹钟登记失败时安装链告警且不抛出', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mockBrowser();
        (browser.alarms as unknown as {create: () => Promise<void>}).create = vi.fn(async () => {throw new Error('alarms blocked');});
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        runtime.installWordSourceSyncMaintenance(async () => undefined);
        await vi.waitFor(() => expect(warnSpy).toHaveBeenCalled());
        warnSpy.mockRestore();
    });

    it('令牌清空或更换后读状态派生为空 verifiedHost，旧缓存不再被视为有效，且不把令牌或指纹发给页面', async () => {
        const {ports, store} = mockBrowser();
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [testConnection, , readState] = runtime.createWordSourceBackgroundHandlers();
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        const read = () => readState.handle({type: WORD_SOURCE_READ_STATE_MESSAGE}, {sender: settings});
        const verified = await read();
        expect(verified).toMatchObject({verifiedHost: 'https://word-source.example:9443'});
        // 页面侧记录不带令牌指纹（真实消息会丢 undefined，这里直接断言字段不存在）。
        expect(Object.hasOwn(verified as object, 'tokenFingerprint')).toBe(false);
        expect(JSON.stringify(verified)).not.toContain('tok-test');
        // 换令牌：旧验证立即失效，缓存虽在但页面拿到的是未验证结论。
        setConfigToken('tok-rotated');
        const rotated = await read();
        expect(rotated).toMatchObject({verifiedHost: ''});
        expect(JSON.stringify(rotated)).not.toContain('tok-');
        // 清空令牌：同样失效。
        setConfigToken('');
        await expect(read()).resolves.toMatchObject({verifiedHost: ''});
        // 用新令牌重新测试连接成功后恢复验证（令牌本身仍只在后台）。
        setConfigToken('tok-rotated');
        await expect(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}))
            .resolves.toEqual({kind: 'ok', wordCount: 1});
        await expect(read()).resolves.toMatchObject({verifiedHost: 'https://word-source.example:9443'});
    });

    it('令牌变化广播缓存变化一次；令牌不变或无关配置变化不广播', async () => {
        mockBrowser();
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const broadcasts: unknown[] = [];
        runtime.createWordSourceBackgroundHandlers({
            broadcastTabMessage: async (message: unknown) => {broadcasts.push(message);},
        });
        expect(configListeners.size).toBe(1);
        await flushMicrotasks();
        // 订阅后的普通配置通知（令牌没变）不广播。
        (configState as unknown as Record<string, unknown>).wordSourceStateNoColor = '#123456';
        notifyConfig();
        expect(broadcasts).toEqual([]);
        // 更换令牌：广播一次。
        setConfigToken('tok-two');
        expect(broadcasts).toEqual([{type: WORD_SOURCE_CACHE_CHANGED_MESSAGE}]);
        // 清空令牌：再广播一次。
        setConfigToken('');
        expect(broadcasts).toHaveLength(2);
        // 令牌保持为空：重复通知不再广播。
        notifyConfig();
        expect(broadcasts).toHaveLength(2);
    });

    it('令牌监听随工厂幂等安装：重复创建 handlers 只订阅一次', async () => {
        mockBrowser();
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        runtime.createWordSourceBackgroundHandlers();
        runtime.createWordSourceBackgroundHandlers();
        expect(configListeners.size).toBe(1);
    });

    it('令牌变化的广播短暂失败：记录脱敏告警并按 500ms 退避补发，成功即停止', async () => {
        vi.useFakeTimers();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mockBrowser();
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const attempts: unknown[] = [];
        runtime.createWordSourceBackgroundHandlers({
            broadcastTabMessage: async (message: unknown) => {
                attempts.push(message);
                if (attempts.length < 3) throw new Error('tab query failed for https://secret.example/page');
            },
        });
        await flushMicrotasks();
        setConfigToken('tok-two');
        await vi.advanceTimersByTimeAsync(0);
        expect(attempts).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(runtime.WORD_SOURCE_BROADCAST_RETRY_DELAYS_MS[0]!);
        expect(attempts).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(runtime.WORD_SOURCE_BROADCAST_RETRY_DELAYS_MS[1]!);
        expect(attempts).toHaveLength(3);
        // 恢复后不再排定新的重试。
        await vi.advanceTimersByTimeAsync(60_000);
        expect(attempts).toHaveLength(3);
        expect(attempts[0]).toEqual({type: WORD_SOURCE_CACHE_CHANGED_MESSAGE});
        expect(warnSpy).toHaveBeenCalledTimes(2);
        const logged = warnSpy.mock.calls.flat().map(String).join(' ');
        expect(logged).toContain('词源变更广播失败');
        // 告警必须脱敏：不带页面地址、令牌或原始错误 message。
        expect(logged).not.toContain('secret.example');
        expect(logged).not.toContain('tok-two');
    });

    it('令牌变化的广播持续失败：重试有界，非 Error 也能只记录类型', async () => {
        vi.useFakeTimers();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mockBrowser();
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        let attempts = 0;
        runtime.createWordSourceBackgroundHandlers({
            broadcastTabMessage: async () => {
                attempts += 1;
                if (attempts % 2 === 1) throw new Error('background gone');
                throw 'receiving end unavailable';
            },
        });
        await flushMicrotasks();
        setConfigToken('tok-two');
        await vi.advanceTimersByTimeAsync(0);
        expect(attempts).toBe(1);
        await vi.advanceTimersByTimeAsync(runtime.WORD_SOURCE_BROADCAST_RETRY_DELAYS_MS[0]!);
        expect(attempts).toBe(2);
        await vi.advanceTimersByTimeAsync(runtime.WORD_SOURCE_BROADCAST_RETRY_DELAYS_MS[1]!);
        expect(attempts).toBe(3);
        await vi.advanceTimersByTimeAsync(runtime.WORD_SOURCE_BROADCAST_RETRY_DELAYS_MS[2]!);
        expect(attempts).toBe(4);
        // 用尽后不再排定：60s 内保持 4 次。
        await vi.advanceTimersByTimeAsync(60_000);
        expect(attempts).toBe(4);
        expect(warnSpy).toHaveBeenCalledTimes(4);
        expect(String(warnSpy.mock.calls[3]?.[0])).toContain('已达重试上限');
        expect(String(warnSpy.mock.calls[1]?.[0])).toContain('string');
    });

    it('旧广播迟到成功不得取消新失效广播的重试', async () => {
        vi.useFakeTimers();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const {ports, store} = mockBrowser();
        configState.wordSourceHighlightEnabled = false;
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        let releaseEarlier!: () => void;
        const earlierGate = new Promise<void>(resolve => {releaseEarlier = resolve;});
        let calls = 0;
        const broadcast = vi.fn(async () => {
            calls += 1;
            if (calls === 1) {
                await earlierGate;
                return;
            }
            if (calls === 2) throw new Error('tab query temporarily failed');
        });
        const [testConnection] = runtime.createWordSourceBackgroundHandlers({broadcastTabMessage: broadcast});
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        const earlier = Promise.resolve(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}));
        for (let tick = 0; tick < 20 && calls === 0; tick += 1) await vi.advanceTimersByTimeAsync(0);
        expect(calls).toBe(1);
        // 旧广播还在途时清空令牌：新失效广播失败并排定 500ms 重试。
        setConfigToken('');
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toBe(2);
        // 旧广播这时才成功：序号过期，不得清零计数或取消新一代的退避。
        releaseEarlier();
        await earlier;
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toBe(2);
        await vi.advanceTimersByTimeAsync(runtime.WORD_SOURCE_BROADCAST_RETRY_DELAYS_MS[0]!);
        expect(calls).toBe(3);
        expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('旧广播迟到失败不得重置计数、重复告警或取消新重试', async () => {
        vi.useFakeTimers();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const {ports, store} = mockBrowser();
        configState.wordSourceHighlightEnabled = false;
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        let releaseEarlier!: () => void;
        const earlierGate = new Promise<void>(resolve => {releaseEarlier = resolve;});
        let calls = 0;
        const broadcast = vi.fn(async () => {
            calls += 1;
            if (calls === 1) {
                await earlierGate;
                throw new Error('old broadcast failed');
            }
            if (calls === 2) throw new Error('new broadcast failed');
        });
        const [testConnection] = runtime.createWordSourceBackgroundHandlers({broadcastTabMessage: broadcast});
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        const earlier = Promise.resolve(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}));
        for (let tick = 0; tick < 20 && calls === 0; tick += 1) await vi.advanceTimersByTimeAsync(0);
        expect(calls).toBe(1);
        setConfigToken('');
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toBe(2);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        // 旧广播的失败晚到：序号过期，不得再告警或改动新一代重试。
        releaseEarlier();
        await earlier;
        await vi.advanceTimersByTimeAsync(0);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(runtime.WORD_SOURCE_BROADCAST_RETRY_DELAYS_MS[0]!);
        expect(calls).toBe(3);
    });

    it('新的令牌变化取消旧退避并立即补发，不叠加定时器', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mockBrowser();
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        let attempts = 0;
        runtime.createWordSourceBackgroundHandlers({
            broadcastTabMessage: async () => {attempts += 1; throw new Error('down');},
        });
        await flushMicrotasks();
        setConfigToken('tok-two');
        await vi.advanceTimersByTimeAsync(0);
        expect(attempts).toBe(1);
        // 首次失败的 500ms 退避只走了一半：新变化必须取消它并立即尝试。
        await vi.advanceTimersByTimeAsync(300);
        setConfigToken('tok-three');
        await vi.advanceTimersByTimeAsync(0);
        expect(attempts).toBe(2);
        // 旧定时器原本到点的时刻（距首次 500ms）不应再补一次。
        await vi.advanceTimersByTimeAsync(300);
        expect(attempts).toBe(2);
        // 新退避到点：补第 3 次。
        await vi.advanceTimersByTimeAsync(200);
        expect(attempts).toBe(3);
    });

    it('遗留 http 配置（含 localhost/回环 IPv4/IPv6）完全静止：自动同步、测试连接与派生验证都不发起请求', async () => {
        const {ports, store} = mockBrowser();
        // 开发期回环例外已移除：落盘里即使留着当时验证成功的 http 主机结论，也必须整体按未配置处理。
        configState.wordSourceApiUrl = 'http://127.0.0.1:8801';
        store.set(WORD_SOURCE_STATE_KEY, {...emptyWordSourceState(),
            verifiedHost: 'http://127.0.0.1:8801', tokenFingerprint: fingerprintToken('tok-test')});
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        runtime.installWordSourceSyncMaintenance(async () => undefined);
        await vi.waitFor(() => expect(browser.alarms.create).toHaveBeenCalled());
        // 启动阈值检查：遗留 http 地址按未配置处理，保持静止。
        await new Promise(resolve => {setTimeout(resolve, 20);});
        expect(fetch).not.toHaveBeenCalled();
        const [testConnection, , readState, readCache] = runtime.createWordSourceBackgroundHandlers();
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        const content = {id: extensionId, url: 'https://page.example/a'};
        for (const apiUrl of ['http://127.0.0.1:8801', 'http://localhost:8801', 'http://[::1]:8801']) {
            configState.wordSourceApiUrl = apiUrl;
            store.set(WORD_SOURCE_STATE_KEY, {...emptyWordSourceState(),
                verifiedHost: apiUrl, tokenFingerprint: fingerprintToken('tok-test')});
            await expect(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}))
                .resolves.toEqual({kind: 'skipped', reason: 'unconfigured'});
            await expect(readState.handle({type: WORD_SOURCE_READ_STATE_MESSAGE}, {sender: content}))
                .resolves.toMatchObject({verifiedHost: ''});
            await expect(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}))
                .resolves.toBe(WORD_SOURCE_CACHE_UNVERIFIED);
        }
        expect(fetch).not.toHaveBeenCalled();
    });

    it('令牌更换后自动路径静止，必须重新测试连接才恢复', async () => {
        const {store} = mockBrowser();
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        configState.token = {'wordSource': 'tok-rotated'};
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        runtime.installWordSourceSyncMaintenance(async () => undefined);
        await vi.waitFor(() => expect(browser.alarms.create).toHaveBeenCalled());
        await new Promise(resolve => {setTimeout(resolve, 20);});
        expect(fetch).not.toHaveBeenCalled();
    });

    it('冷启动配置延迟水合：启动检查与闹钟都等到 configReady 后再补拉', async () => {
        const {store} = mockBrowser();
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        configGate.hold();
        // 水合完成前：内存配置还是默认值（无令牌、无地址）。
        configState.token = {};
        configState.wordSourceApiUrl = '';
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        runtime.installWordSourceSyncMaintenance(async () => undefined);
        const listener = (globalThis as typeof globalThis & {browser: ReturnType<typeof mockBrowser> extends {ports: infer P} ? P : never})
            .browser.alarms.onAlarm.addListener.mock.calls[0][0] as (alarm: {name: string}) => void;
        listener({name: 'fluentread-word-source-sync'});
        await new Promise(resolve => {setTimeout(resolve, 20);});
        expect(fetch).not.toHaveBeenCalled();
        // 水合完成：地址与令牌就位，挂起的检查与闹钟都补拉一次（落盘锁保证只发一次）。
        configState.token = {'wordSource': 'tok-test'};
        configState.wordSourceApiUrl = 'https://word-source.example:9443';
        configGate.release();
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(store.get(WORD_SOURCE_STATE_KEY)).toMatchObject({verifiedHost: 'https://word-source.example:9443'}));
        expect(store.get(WORD_SOURCE_CACHE_KEY)).toMatchObject({words: {apple: 1}});
    });

    it('冷启动测试连接在配置就绪前不误报未配置', async () => {
        const {ports, store} = mockBrowser();
        // 新鲜缓存让启动检查保持静止，避免与本用例的测试连接共享 fetch 计数。
        store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: Date.now(), words: {apple: 1}});
        configGate.hold();
        configState.token = {};
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [testConnection] = runtime.createWordSourceBackgroundHandlers();
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        let settled = false;
        const pending = Promise.resolve(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}))
            .then((value: unknown) => {settled = true; return value;});
        await new Promise(resolve => {setTimeout(resolve, 10);});
        expect(settled).toBe(false);
        // 水合完成：令牌就位后才允许判定。
        configState.token = {'wordSource': 'tok-test'};
        configGate.release();
        await expect(pending).resolves.toEqual({kind: 'ok', wordCount: 1});
    });

    it('冷启动读状态等待就绪后返回已验证结论', async () => {
        const {ports, store} = mockBrowser();
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: Date.now(), words: {apple: 1}});
        configGate.hold();
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [, , readState] = runtime.createWordSourceBackgroundHandlers();
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        let settled = false;
        const pending = Promise.resolve(readState.handle({type: WORD_SOURCE_READ_STATE_MESSAGE}, {sender: settings}))
            .then((value: unknown) => {settled = true; return value;});
        await new Promise(resolve => {setTimeout(resolve, 10);});
        expect(settled).toBe(false);
        configGate.release();
        await expect(pending).resolves.toMatchObject({verifiedHost: 'https://word-source.example:9443'});
    });

    it('冷启动水合加载令牌不算用户变更：不广播，之后真正的令牌变化才广播', async () => {
        mockBrowser();
        configGate.hold();
        configState.token = {};
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const broadcasts: unknown[] = [];
        runtime.createWordSourceBackgroundHandlers({
            broadcastTabMessage: async (message: unknown) => {broadcasts.push(message);},
        });
        await flushMicrotasks();
        // 水合完成前的配置通知（启动期应用/回声）不是用户变更：一律忽略。
        notifyConfig();
        expect(broadcasts).toEqual([]);
        // 水合把令牌从空变成 tok-test：只建立基线。
        configState.token = {'wordSource': 'tok-test'};
        configGate.release();
        await flushMicrotasks();
        expect(broadcasts).toEqual([]);
        // 水合后的真实更换才广播。
        setConfigToken('tok-two');
        expect(broadcasts).toEqual([{type: WORD_SOURCE_CACHE_CHANGED_MESSAGE}]);
    });

    it('读缓存期间清空令牌：storage 读取完成后复核并返回未验证哨兵，旧词表不外泄', async () => {
        const {ports, store} = mockBrowser();
        // 启动阈值检查保持静止，避免它先占用被阻塞的缓存读取。
        configState.wordSourceHighlightEnabled = false;
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: Date.now(), words: {apple: 1}});
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [, , , readCache] = runtime.createWordSourceBackgroundHandlers();
        // 先让安装期的启动检查跑完，再把缓存读取换成可挂起的版本。
        await new Promise(resolve => {setTimeout(resolve, 0);});
        const get = ports.storage.local.get;
        let release!: () => void;
        const gate = new Promise<void>(resolve => {release = resolve;});
        let blocked = false;
        ports.storage.local.get = vi.fn(async (key: string | string[]) => {
            const snapshot = await get(key);
            if (Array.isArray(key) && key.includes(WORD_SOURCE_CACHE_KEY)) {
                blocked = true;
                await gate;
            }
            return snapshot;
        });
        const content = {id: extensionId, url: 'https://page.example/a'};
        const reply = Promise.resolve(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}));
        await vi.waitFor(() => expect(blocked).toBe(true));
        // 词表已读出、还没返回时清空令牌。
        setConfigToken('');
        release();
        await expect(reply).resolves.toBe(WORD_SOURCE_CACHE_UNVERIFIED);
    });

    it('读取旧快照期间新令牌验证成功：旧词表不得配新验证返回', async () => {
        const {ports, store} = mockBrowser();
        configState.wordSourceHighlightEnabled = false;
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: 1, words: {apple: 1}});
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [, , , readCache] = runtime.createWordSourceBackgroundHandlers();
        // 先让安装期启动检查跑完，避免它占用被挂起的快照读取。
        await new Promise(resolve => {setTimeout(resolve, 0);});
        const inner = ports.storage.local.get;
        let release!: () => void;
        const gate = new Promise<void>(resolve => {release = resolve;});
        let blocked = false;
        ports.storage.local.get = vi.fn(async (key: string | string[]) => {
            const snapshot = await inner(key);
            if (!blocked && Array.isArray(key) && key.includes(WORD_SOURCE_CACHE_KEY)) {
                blocked = true;
                await gate;
            }
            return snapshot;
        });
        const content = {id: extensionId, url: 'https://page.example/a'};
        const reply = Promise.resolve(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}));
        await vi.waitFor(() => expect(blocked).toBe(true));
        // 读取挂起期间：B 令牌验证成功并原子写入 B 快照（pear）。
        configState.token = {'wordSource': 'tok-b'};
        store.set(WORD_SOURCE_STATE_KEY, {...emptyWordSourceState(), lastSuccessAt: 2,
            verifiedHost: 'https://word-source.example:9443', tokenFingerprint: fingerprintToken('tok-b')});
        store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: 2, words: {pear: 2}});
        release();
        // 挂起的读取持有的是 A 快照：A 的验证与当前 B 令牌不符，不得返回 A 的 apple。
        await expect(reply).resolves.toBe(WORD_SOURCE_CACHE_UNVERIFIED);
        // 新读取拿到 B 自己的快照与词表。
        await expect(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}))
            .resolves.toMatchObject({words: {pear: 2}});
    });

    it('新快照写入失败不落半步：切回旧令牌仍只有旧词表', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const {ports, store} = mockBrowser();
        configState.wordSourceHighlightEnabled = false;
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: 1, words: {apple: 1}});
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [testConnection, , , readCache] = runtime.createWordSourceBackgroundHandlers();
        await new Promise(resolve => {setTimeout(resolve, 0);});
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        const content = {id: extensionId, url: 'https://page.example/a'};
        // B 令牌验证：词表读到 pear，但包含 B 验证的同一次 set 被模拟中断。
        configState.token = {'wordSource': 'tok-b'};
        const innerSet = ports.storage.local.set;
        ports.storage.local.set = vi.fn(async (patch: Record<string, unknown>) => {
            if ((patch[WORD_SOURCE_STATE_KEY] as {tokenFingerprint?: string} | undefined)?.tokenFingerprint === fingerprintToken('tok-b')) {
                throw new Error('simulated interrupted snapshot write');
            }
            return innerSet(patch);
        });
        (fetch as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => jsonResponse(groupedBody({pear: 2})));
        await expect(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}))
            .resolves.toEqual({kind: 'failed', errorCode: 'network'});
        // 半套快照不存在：旧词表与旧验证都原样保留。
        expect(store.get(WORD_SOURCE_CACHE_KEY)).toEqual({fetchedAt: 1, words: {apple: 1}});
        expect(store.get(WORD_SOURCE_STATE_KEY)).toMatchObject({tokenFingerprint: fingerprintToken('tok-test')});
        // 切回 A：只能看到 A 的 apple，绝不能看到 B 的 pear。
        configState.token = {'wordSource': 'tok-test'};
        await expect(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}))
            .resolves.toMatchObject({words: {apple: 1}});
        expect((store.get(WORD_SOURCE_CACHE_KEY) as {words: Record<string, number>}).words).not.toHaveProperty('pear');
    });

    it('词表与验证状态同一次读写：读缓存一次 get 两键，成功同步一次 set 两键', async () => {
        const {ports, store} = mockBrowser();
        configState.wordSourceHighlightEnabled = false;
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: 1, words: {apple: 1}});
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [testConnection, , , readCache] = runtime.createWordSourceBackgroundHandlers();
        await new Promise(resolve => {setTimeout(resolve, 0);});
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        const content = {id: extensionId, url: 'https://page.example/a'};
        ports.storage.local.get.mockClear();
        await expect(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}))
            .resolves.toMatchObject({words: {apple: 1}});
        expect(ports.storage.local.get).toHaveBeenCalledTimes(1);
        expect(ports.storage.local.get).toHaveBeenCalledWith([WORD_SOURCE_CACHE_KEY, WORD_SOURCE_STATE_KEY]);
        ports.storage.local.set.mockClear();
        await expect(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}))
            .resolves.toEqual({kind: 'ok', wordCount: 1});
        const snapshotWrite = ports.storage.local.set.mock.calls
            .find(([patch]) => Boolean(patch[WORD_SOURCE_CACHE_KEY]) && Boolean(patch[WORD_SOURCE_STATE_KEY]));
        expect(snapshotWrite).toBeDefined();
    });

    it('批量读取没有返回任何键时按空快照处理：只读一次并按未验证处理，绝不逐键补读', async () => {
        const {ports, store} = mockBrowser();
        configState.wordSourceHighlightEnabled = false;
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: 1, words: {apple: 1}});
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [, , , readCache] = runtime.createWordSourceBackgroundHandlers();
        await new Promise(resolve => {setTimeout(resolve, 0);});
        const content = {id: extensionId, url: 'https://page.example/a'};
        const originalGet = ports.storage.local.get;
        // 1) 一次 get 两键都没返回（空存储/适配器不回传）：没有快照按未验证处理，只读一次。
        // 逐键补读会把别的时刻写下的词表与状态拼成一份不存在的快照，因此这里不允许任何补读。
        const emptySnapshot = vi.fn(async (key: string | string[]) => Array.isArray(key)
            ? {}
            : originalGet(key));
        ports.storage.local.get = emptySnapshot;
        await expect(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}))
            .resolves.toBe(WORD_SOURCE_CACHE_UNVERIFIED);
        expect(emptySnapshot).toHaveBeenCalledTimes(1);
        expect(emptySnapshot).toHaveBeenCalledWith([WORD_SOURCE_CACHE_KEY, WORD_SOURCE_STATE_KEY]);
        // 2) 只返回缓存、缺验证状态：快照不完整，按未验证处理，绝不回退读状态拼两代。
        const cacheOnly = vi.fn(async (key: string | string[]) => Array.isArray(key)
            ? {[WORD_SOURCE_CACHE_KEY]: {fetchedAt: 1, words: {apple: 1}}}
            : originalGet(key));
        ports.storage.local.get = cacheOnly;
        await expect(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}))
            .resolves.toBe(WORD_SOURCE_CACHE_UNVERIFIED);
        expect(cacheOnly).toHaveBeenCalledTimes(1);
        expect(cacheOnly.mock.calls.some(([key]) => key === WORD_SOURCE_STATE_KEY)).toBe(false);
        // 3) 只返回验证状态、缺词表：视为无词可标，同样不拼两代。
        const stateOnly = vi.fn(async (key: string | string[]) => Array.isArray(key)
            ? {[WORD_SOURCE_STATE_KEY]: verifiedState()}
            : originalGet(key));
        ports.storage.local.get = stateOnly;
        await expect(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}))
            .resolves.toBeUndefined();
        expect(stateOnly).toHaveBeenCalledTimes(1);
        expect(stateOnly.mock.calls.some(([key]) => key === WORD_SOURCE_CACHE_KEY)).toBe(false);
    });

    it('读缓存按当前令牌复核：失效返回未验证哨兵，换回原令牌后恢复', async () => {
        const {ports, store} = mockBrowser();
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: 1, words: {apple: 1}});
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [, , readState, readCache] = runtime.createWordSourceBackgroundHandlers();
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        const content = {id: extensionId, url: 'https://page.example/a'};
        expect(await readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}))
            .toMatchObject({words: {apple: 1}});
        // 令牌清空：读状态与读缓存都立即失效，旧词表绝不交回页面。
        setConfigToken('');
        await expect(readState.handle({type: WORD_SOURCE_READ_STATE_MESSAGE}, {sender: settings}))
            .resolves.toMatchObject({verifiedHost: ''});
        await expect(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}))
            .resolves.toBe(WORD_SOURCE_CACHE_UNVERIFIED);
        // 令牌换回原值：落盘验证仍有效，缓存恢复（无需重新测试）。
        setConfigToken('tok-test');
        await expect(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}))
            .resolves.toMatchObject({words: {apple: 1}});
    });

    it('配置水合失败不阻塞消息：按当前配置继续并照常完成测试连接', async () => {
        const {ports, store} = mockBrowser();
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        store.set(WORD_SOURCE_CACHE_KEY, {fetchedAt: Date.now(), words: {apple: 1}});
        configGate.hold();
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [testConnection] = runtime.createWordSourceBackgroundHandlers();
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        configGate.fail();
        await expect(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}))
            .resolves.toEqual({kind: 'ok', wordCount: 1});
    });

    it('在途换令牌：迟到成功不落盘，页面仍拿到未验证哨兵，旧锁已释放', async () => {
        const {ports, store} = mockBrowser();
        // 总开关关闭让启动阈值检查静止，避免它占用被挂起的 fetch。
        configState.wordSourceHighlightEnabled = false;
        store.set(WORD_SOURCE_STATE_KEY, verifiedState());
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [testConnection, , readState, readCache] = runtime.createWordSourceBackgroundHandlers();
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        const content = {id: extensionId, url: 'https://page.example/a'};
        const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
        let release!: (response: Response) => void;
        fetchMock.mockImplementationOnce(async () => new Promise<Response>(resolve => {release = resolve;}));
        const pending = Promise.resolve(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}));
        await vi.waitFor(() => expect((store.get(WORD_SOURCE_STATE_KEY) as {lastRequestRunId?: string}).lastRequestRunId).toBeTruthy());
        // 请求在途时换令牌：旧令牌的验证结论必须原样保留，不能被迟到的成功改写。
        setConfigToken('tok-rotated');
        release(jsonResponse(groupedBody({apple: 1})));
        await expect(pending).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        expect(store.get(WORD_SOURCE_CACHE_KEY)).toBeUndefined();
        const state = store.get(WORD_SOURCE_STATE_KEY) as Record<string, unknown>;
        expect(state).toMatchObject({verifiedHost: 'https://word-source.example:9443',
            tokenFingerprint: fingerprintToken('tok-test'), lastRequestStartedAt: 0, lastRequestRunId: ''});
        // 新令牌拿不到任何验证结论与词表；旧锁不挡新配置。
        await expect(readState.handle({type: WORD_SOURCE_READ_STATE_MESSAGE}, {sender: settings}))
            .resolves.toMatchObject({verifiedHost: ''});
        await expect(readCache.handle({type: WORD_SOURCE_READ_CACHE_MESSAGE}, {sender: content}))
            .resolves.toBe(WORD_SOURCE_CACHE_UNVERIFIED);
    });

    it('日志读取失败不影响同步成功：缓存与验证照常落盘并广播', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const {ports, store} = mockBrowser();
        configState.wordSourceHighlightEnabled = false;
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const broadcasts: unknown[] = [];
        const [testConnection] = runtime.createWordSourceBackgroundHandlers({
            broadcastTabMessage: async (message: unknown) => {broadcasts.push(message);},
        });
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        const innerGet = ports.storage.local.get;
        ports.storage.local.get = vi.fn(async (key: string | string[]) => {
            if (key === WORD_SOURCE_LOG_KEY) throw new Error('log storage unavailable');
            return innerGet(key);
        });
        await expect(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}))
            .resolves.toEqual({kind: 'ok', wordCount: 1});
        expect(store.get(WORD_SOURCE_CACHE_KEY)).toMatchObject({words: {apple: 1}});
        expect(store.get(WORD_SOURCE_STATE_KEY)).toMatchObject({
            verifiedHost: 'https://word-source.example:9443', lastRequestStartedAt: 0, lastRequestRunId: '',
        });
        expect(broadcasts).toContainEqual({type: WORD_SOURCE_CACHE_CHANGED_MESSAGE});
        expect(warnSpy).toHaveBeenCalled();
        warnSpy.mockRestore();
    });

    it('日志写入失败不影响同步成功：缓存与验证照常落盘并广播', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const {ports, store} = mockBrowser();
        configState.wordSourceHighlightEnabled = false;
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const broadcasts: unknown[] = [];
        const [testConnection] = runtime.createWordSourceBackgroundHandlers({
            broadcastTabMessage: async (message: unknown) => {broadcasts.push(message);},
        });
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        const innerSet = ports.storage.local.set;
        ports.storage.local.set = vi.fn(async (patch: Record<string, unknown>) => {
            if (patch[WORD_SOURCE_LOG_KEY] !== undefined) throw new Error('log storage read-only');
            return innerSet(patch);
        });
        await expect(testConnection.handle({type: WORD_SOURCE_TEST_CONNECTION_MESSAGE}, {sender: settings}))
            .resolves.toEqual({kind: 'ok', wordCount: 1});
        expect(store.get(WORD_SOURCE_CACHE_KEY)).toMatchObject({words: {apple: 1}});
        expect(store.get(WORD_SOURCE_STATE_KEY)).toMatchObject({
            verifiedHost: 'https://word-source.example:9443', lastRequestStartedAt: 0, lastRequestRunId: '',
        });
        expect(broadcasts).toContainEqual({type: WORD_SOURCE_CACHE_CHANGED_MESSAGE});
        expect(warnSpy).toHaveBeenCalled();
        warnSpy.mockRestore();
    });

    it('在途锁身份只留在后台：页面状态不含锁主机与令牌指纹', async () => {
        const {ports, store} = mockBrowser();
        configState.wordSourceHighlightEnabled = false;
        store.set(WORD_SOURCE_STATE_KEY, {...verifiedState(), lastRequestStartedAt: 1, lastRequestRunId: 'run-live',
            lastRequestHost: 'https://word-source.example:9443', lastRequestTokenFingerprint: fingerprintToken('tok-test')});
        const runtime = await import('@/src/app/background/wordSourceSyncRuntime');
        const [, , readState] = runtime.createWordSourceBackgroundHandlers();
        const settings = {id: extensionId, url: ports.runtime.getURL('/options.html')};
        const pageState = await readState.handle({type: WORD_SOURCE_READ_STATE_MESSAGE}, {sender: settings}) as Record<string, unknown>;
        expect(pageState).toMatchObject({verifiedHost: 'https://word-source.example:9443'});
        expect(Object.hasOwn(pageState, 'lastRequestHost')).toBe(false);
        expect(Object.hasOwn(pageState, 'lastRequestTokenFingerprint')).toBe(false);
        expect(JSON.stringify(pageState)).not.toContain(fingerprintToken('tok-test'));
    });
});
