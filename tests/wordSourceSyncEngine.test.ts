/**
 * @file tests/wordSourceSyncEngine.test.ts
 * 文件职责：验证词源同步引擎的响应校验、自动阈值判断与三类来源（自动/手动/测试）的拒绝、成功与失败语义。
 * 主要内容：整体拒绝式响应校验（形状/枚举/键名/数量上限/去重）、20h 阈值与空缓存补拉、30 分钟手动间隔、
 * 测试连接豁免间隔与冷却、两层单飞、429 冷却（Retry-After）与 401 不触发冷却、失败保留旧缓存、日志环形上限。
 * 模块边界：只验证注入端口的确定性契约，不触碰浏览器 API 或真实网络。
 */
import {describe, expect, it, vi} from 'vitest';
import {
    createWordSourceSync, fingerprintToken, shouldAutoSync, validateWordSourceResponse, WordSourceValidationError,
    WORD_SOURCE_AUTO_SYNC_INTERVAL_MS, WORD_SOURCE_LOCK_WINDOW_MS, WORD_SOURCE_MANUAL_INTERVAL_MS,
} from '@/src/features/wordSource/syncEngine';
import {
    appendWordSourceLogEntry, emptyWordSourceState, isWordSourceLogEntry, parseWordSourceCacheRecord,
    parseWordSourceStateRecord, WORD_SOURCE_LOG_MAX_ENTRIES,
} from '@/src/features/wordSource/cacheModel';
import type {WordSourceSyncPorts} from '@/src/features/wordSource/syncEngine';

const ORIGIN = 'https://word-source.example:9443';
const TOKEN = 'tok-123';
/** 构造分组响应：entries 为 name->state，测试只用一种入口，避免每个用例手写四组。 */
const grouped = (entries: Record<string, number>, extra: Record<string, unknown> = {}) => {
    const words: Record<string, string[]> = {0: [], 1: [], 2: [], 3: []};
    for (const [name, state] of Object.entries(entries)) words[state].push(name);
    return {words, states: {0: 'pass', 1: 'fuzzy', 2: 'no', 3: 'mastered'}, ...extra};
};

/** 已验证主机 + 当前令牌指纹：静态门要求两者同时匹配。 */
const verified = (extra: Record<string, unknown> = {}) => ({
    ...emptyWordSourceState(), verifiedHost: ORIGIN, tokenFingerprint: fingerprintToken(TOKEN), ...extra,
});
const BASE_TIME = 1_700_000_000_000;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
        },
    });
    return new Response(stream, {status, headers});
}

/** 最小 Response 替身：逐块读取语义完全确定，不依赖 undici 的流行为。 */
function fakeResponse(options: {status?: number; headers?: Record<string, string>; chunks?: string[]; redirected?: boolean; bodyless?: boolean}): Response {
    const encoder = new TextEncoder();
    const queue = (options.chunks ?? []).map(chunk => encoder.encode(chunk));
    const status = options.status ?? 200;
    return {
        ok: !options.redirected && status >= 200 && status < 300,
        status,
        redirected: options.redirected === true,
        headers: new Headers(options.headers ?? {}),
        body: options.bodyless ? undefined : {
            getReader: () => ({
                read: async () => {
                    const chunk = queue.shift();
                    return chunk === undefined ? {done: true, value: undefined as never} : {done: false, value: chunk};
                },
                cancel: async () => undefined,
                releaseLock: () => undefined,
            }),
        },
    } as unknown as Response;
}

interface Harness {
    ports: WordSourceSyncPorts;
    fetch: ReturnType<typeof vi.fn>;
    broadcast: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    cache: {value: unknown};
    state: {value: unknown};
    log: {value: unknown};
    now: {value: number};
}

function makeHarness(overrides: Partial<WordSourceSyncPorts> = {}): Harness {
    const now = {value: BASE_TIME};
    const cache = {value: undefined as unknown};
    const state = {value: undefined as unknown};
    const log = {value: undefined as unknown};
    const broadcast = vi.fn(async () => undefined);
    const warn = vi.fn((_message: string) => undefined);
    const fetch = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();
    const ports: WordSourceSyncPorts = {
        now: () => now.value,
        fetch: fetch as unknown as typeof globalThis.fetch,
        randomId: () => `run-${fetch.mock.calls.length}`,
        token: async () => 'tok-123',
        settings: async () => ({enabled: true, apiUrl: ORIGIN}),
        writeSnapshot: async (cacheRecord, stateRecord) => {
            // 真实实现是一次 storage.set：两个值同时生效，任一部分失败不会留下半套快照。
            cache.value = cacheRecord;
            state.value = stateRecord;
        },
        readState: async () => state.value,
        writeState: async value => {state.value = value;},
        readLog: async () => log.value,
        writeLog: async entries => {log.value = entries;},
        broadcastChanged: broadcast,
        warn,
        ...overrides,
    };
    return {ports, fetch, broadcast, warn, cache, state, log, now};
}

describe('词源响应校验', () => {
    it('合法响应按分组还原词表，重复词先到优先', () => {
        const words = validateWordSourceResponse({
            words: {0: ['apple', 'dog'], 1: ['apple'], 2: [], 3: ['cat']},
            states: {0: 'pass', 1: 'fuzzy', 2: 'no', 3: 'mastered'},
        });
        expect(words.get('apple')).toBe(0);
        expect(words.get('dog')).toBe(0);
        expect(words.get('cat')).toBe(3);
        expect(words.size).toBe(3);
    });

    it('states 只作语义说明，可省略', () => {
        expect(validateWordSourceResponse({words: {0: ['a'], 1: [], 2: [], 3: []}}).get('a')).toBe(0);
    });

    it.each([
        [null, 'validate', '顶层不是对象'],
        [[], 'validate', '顶层是数组'],
        ['nope', 'validate', '顶层是字符串'],
        [{words: {0: ['a'], 1: [], 2: [], 3: []}, extra: 1}, 'validate', '顶层多字段'],
        [{}, 'validate', '缺 words'],
        [{items: []}, 'validate', '只给 items'],
        [{words: ['a']}, 'validate', 'words 是数组（旧结构）'],
        [{words: 'nope'}, 'validate', 'words 是字符串'],
        [{words: {0: ['a'], 1: [], 2: []}}, 'validate', '缺第 3 组'],
        [{words: {0: ['a'], 1: [], 2: [], 3: [], 4: []}}, 'validate', '多出第 4 组'],
        [{words: {0: ['a'], 1: 'x', 2: [], 3: []}}, 'validate', '分组不是数组'],
        [{words: {0: ['a'], 1: [], 2: [], 3: []}, states: []}, 'validate', 'states 是数组'],
        [{words: {0: [''], 1: [], 2: [], 3: []}}, 'validate', '空名字'],
        [{words: {0: [42], 1: [], 2: [], 3: []}}, 'validate', '名字不是字符串'],
        [{words: {0: [null], 1: [], 2: [], 3: []}}, 'validate', '名字是 null'],
        [{words: {0: ['__proto__'], 1: [], 2: [], 3: []}}, 'validate', '原型链敏感键'],
        [{words: {0: ['constructor'], 1: [], 2: [], 3: []}}, 'validate', 'constructor 键'],
    ])('非法响应整体拒绝：%s（%s）', (payload, errorCode, _label) => {
        try {
            validateWordSourceResponse(payload);
            expect.unreachable('应当抛出校验错误');
        } catch (error) {
            expect(error).toBeInstanceOf(WordSourceValidationError);
            expect((error as WordSourceValidationError).errorCode).toBe(errorCode);
        }
    });

    it('name 超长拒绝，长度上限 120', () => {
        expect(() => validateWordSourceResponse({words: {0: ['a'.repeat(121)], 1: [], 2: [], 3: []}})).toThrow(WordSourceValidationError);
        expect(validateWordSourceResponse({words: {0: ['a'.repeat(120)], 1: [], 2: [], 3: []}}).size).toBe(1);
    });

    it('词数超过 5 万报 quota', () => {
        const big = {words: {0: Array.from({length: 30_000}, (_, index) => `a${index}`),
            1: Array.from({length: 20_001}, (_, index) => `b${index}`), 2: [], 3: []}};
        try {
            validateWordSourceResponse(big);
            expect.unreachable('应当抛出 quota');
        } catch (error) {
            expect((error as WordSourceValidationError).errorCode).toBe('quota');
        }
    });
});

describe('自动同步阈值判断', () => {
    const settings = {enabled: true, apiUrl: ORIGIN};
    const baseState = verified({lastSuccessAt: BASE_TIME});

    it('缓存为空立即补拉，已取 20h 内不拉', () => {
        expect(shouldAutoSync({state: baseState, cache: null, settings, hasToken: true, inFlight: false, now: BASE_TIME + 1})).toBe(true);
        expect(shouldAutoSync({state: baseState, cache: {fetchedAt: BASE_TIME, words: {a: 1}}, settings, hasToken: true, inFlight: false, now: BASE_TIME + WORD_SOURCE_AUTO_SYNC_INTERVAL_MS - 1})).toBe(false);
        expect(shouldAutoSync({state: baseState, cache: {fetchedAt: BASE_TIME, words: {a: 1}}, settings, hasToken: true, inFlight: false, now: BASE_TIME + WORD_SOURCE_AUTO_SYNC_INTERVAL_MS})).toBe(true);
    });

    it.each([
        ['总开关关闭', {state: baseState, cache: null, settings: {enabled: false, apiUrl: ORIGIN}, hasToken: true, inFlight: false, now: BASE_TIME}],
        ['未配置地址', {state: baseState, cache: null, settings: {enabled: true, apiUrl: ''}, hasToken: true, inFlight: false, now: BASE_TIME}],
        ['缺 token', {state: baseState, cache: null, settings, hasToken: false, inFlight: false, now: BASE_TIME}],
        ['主机未通过测试', {state: {...emptyWordSourceState(), verifiedHost: ''}, cache: null, settings, hasToken: true, inFlight: false, now: BASE_TIME}],
        ['主机已更换', {state: baseState, cache: null, settings: {enabled: true, apiUrl: 'https://other.example.com'}, hasToken: true, inFlight: false, now: BASE_TIME}],
        ['冷却期内', {state: {...baseState, cooldownUntil: BASE_TIME + 1000}, cache: null, settings, hasToken: true, inFlight: false, now: BASE_TIME}],
        ['实例在途', {state: baseState, cache: null, settings, hasToken: true, inFlight: true, now: BASE_TIME}],
        ['落盘锁未过期', {state: {...baseState, lastRequestStartedAt: BASE_TIME - WORD_SOURCE_LOCK_WINDOW_MS + 1}, cache: null, settings, hasToken: true, inFlight: false, now: BASE_TIME}],
        ['上次认证失败', {state: {...baseState, lastErrorCode: 'auth' as const}, cache: null, settings, hasToken: true, inFlight: false, now: BASE_TIME}],
        ['认证失败且缓存为空', {state: {...baseState, lastErrorCode: 'auth' as const, lastSuccessAt: 0}, cache: null, settings, hasToken: true, inFlight: false, now: BASE_TIME + 24 * 60 * 60 * 1000}],
    ])('%s 时自动路径不发起', (_name, inputs) => {
        expect(shouldAutoSync(inputs as Parameters<typeof shouldAutoSync>[0])).toBe(false);
    });

    it('开发期回环开关与测试连接同口径：只有开关打开时 http 回环地址才算已验证主机', () => {
        const loopback = 'http://127.0.0.1:8801';
        const loopbackState = {...emptyWordSourceState(), verifiedHost: loopback, tokenFingerprint: fingerprintToken(TOKEN)};
        const run = (allowLoopback: boolean) => shouldAutoSync({state: loopbackState, cache: null,
            settings: {enabled: true, apiUrl: loopback, allowLoopback}, hasToken: true, inFlight: false, now: BASE_TIME});
        expect(run(true)).toBe(true);
        expect(run(false)).toBe(false);
    });
});

describe('单飞状态查询', () => {
    it('请求在途时 inFlightBusy 为真，settle 后恢复为假', async () => {
        const harness = makeHarness();
        let release!: (value: Response) => void;
        harness.fetch.mockImplementation(async () => new Promise<Response>(resolve => {release = resolve;}));
        const engine = createWordSourceSync(harness.ports);
        expect(engine.inFlightBusy()).toBe(false);
        const pending = engine.runSync('test');
        // runSync 先读设置/令牌/状态，再登记单飞；等镜像落地后才是「在途」。
        await new Promise(resolve => {setTimeout(resolve, 0);});
        expect(engine.inFlightBusy()).toBe(true);
        release(fakeResponse({chunks: [JSON.stringify(grouped({apple: 1}))]}));
        await expect(pending).resolves.toEqual({kind: 'ok', wordCount: 1});
        expect(engine.inFlightBusy()).toBe(false);
    });
});

describe('同步引擎三类来源', () => {
    it('未配置地址或 token 时拒绝', async () => {
        const h = makeHarness({settings: async () => ({enabled: true, apiUrl: ''})});
        await expect(createWordSourceSync(h.ports).runSync('manual')).resolves.toEqual({kind: 'skipped', reason: 'unconfigured'});
        expect(h.fetch).not.toHaveBeenCalled();
        const h2 = makeHarness({token: async () => '  '});
        await expect(createWordSourceSync(h2.ports).runSync('test')).resolves.toEqual({kind: 'skipped', reason: 'unconfigured'});
    });

    it('自动与手动路径在总开关关闭时都不发起；测试连接不受开关限制', async () => {
        const h = makeHarness({settings: async () => ({enabled: false, apiUrl: ORIGIN})});
        h.state.value = verified();
        await expect(createWordSourceSync(h.ports).runSync('auto')).resolves.toEqual({kind: 'skipped', reason: 'disabled'});
        await expect(createWordSourceSync(h.ports).runSync('manual')).resolves.toEqual({kind: 'skipped', reason: 'disabled'});
        expect(h.fetch).not.toHaveBeenCalled();
        h.fetch.mockResolvedValue(jsonResponse(grouped({apple: 1})));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 1});
        expect(h.fetch).toHaveBeenCalledTimes(1);
    });

    it('手动刷新距上次成功读取不足 30 分钟被拒并给出下次可刷新时间；测试连接豁免该间隔', async () => {
        const h = makeHarness();
        h.state.value = verified({lastSuccessAt: BASE_TIME - 10 * 60 * 1000});
        await expect(createWordSourceSync(h.ports).runSync('manual')).resolves.toEqual({
            kind: 'skipped', reason: 'too-soon', nextAt: BASE_TIME - 10 * 60 * 1000 + WORD_SOURCE_MANUAL_INTERVAL_MS,
        });
        expect(h.fetch).not.toHaveBeenCalled();
        h.fetch.mockResolvedValue(jsonResponse(grouped({})));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 0});
        expect(h.fetch).toHaveBeenCalledTimes(1);
    });

    it('主机未通过测试连接前，自动与手动路径都不发起', async () => {
        const h = makeHarness();
        await expect(createWordSourceSync(h.ports).runSync('manual')).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        await expect(createWordSourceSync(h.ports).runSync('auto')).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        expect(h.fetch).not.toHaveBeenCalled();
    });

    it('冷却期内自动与手动被拒，测试连接不受冷却限制', async () => {
        const h = makeHarness();
        h.state.value = verified({cooldownUntil: BASE_TIME + 5 * 60 * 1000});
        await expect(createWordSourceSync(h.ports).runSync('auto')).resolves.toEqual({kind: 'skipped', reason: 'cooldown', nextAt: BASE_TIME + 5 * 60 * 1000});
        await expect(createWordSourceSync(h.ports).runSync('manual')).resolves.toEqual({kind: 'skipped', reason: 'cooldown', nextAt: BASE_TIME + 5 * 60 * 1000});
        h.fetch.mockResolvedValue(jsonResponse(grouped({})));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 0});
    });

    it('落盘单飞锁 3 分钟内阻止重复请求', async () => {
        const h = makeHarness();
        h.state.value = verified({lastRequestStartedAt: BASE_TIME - 1000, lastRequestRunId: 'other'});
        await expect(createWordSourceSync(h.ports).runSync('manual')).resolves.toEqual({kind: 'skipped', reason: 'in-flight'});
        expect(h.fetch).not.toHaveBeenCalled();
    });

    it('成功：写缓存与状态、广播、日志含来源与词数，锁清空', async () => {
        const h = makeHarness();
        h.state.value = verified();
        h.fetch.mockResolvedValue(jsonResponse(grouped({apple: 1, dog: 2})));
        const engine = createWordSourceSync(h.ports);
        await expect(engine.runSync('manual')).resolves.toEqual({kind: 'ok', wordCount: 2});
        expect(h.cache.value).toMatchObject({fetchedAt: BASE_TIME, words: {apple: 1, dog: 2}});
        const state = parseWordSourceStateRecord(h.state.value);
        expect(state).toMatchObject({lastSuccessAt: BASE_TIME, lastManualAt: BASE_TIME, verifiedHost: ORIGIN, lastRequestStartedAt: 0, lastRequestRunId: ''});
        expect(state.lastErrorCode).toBeUndefined();
        expect(state.cooldownUntil).toBeUndefined();
        expect(h.broadcast).toHaveBeenCalledTimes(1);
        expect(h.log.value).toEqual([{time: BASE_TIME, source: 'manual', ok: true, host: ORIGIN, durationMs: 0, wordCount: 2}]);
        const [url, init] = h.fetch.mock.calls[0];
        expect(url).toBe(`${ORIGIN}/api/sync/words`);
        expect(init).toMatchObject({method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store'});
        expect((init as RequestInit).headers).toMatchObject({Authorization: 'Bearer tok-123'});
        expect((init as RequestInit).signal).toBeDefined();
    });

    it('自动成功不移动手动间隔时钟', async () => {
        const h = makeHarness();
        h.state.value = verified();
        h.fetch.mockResolvedValue(jsonResponse(grouped({})));
        await createWordSourceSync(h.ports).runSync('auto');
        expect(parseWordSourceStateRecord(h.state.value)).toMatchObject({lastSuccessAt: BASE_TIME, lastManualAt: 0});
    });

    it('401 失败：保留旧缓存、记录 auth、不设冷却', async () => {
        const h = makeHarness();
        h.state.value = verified();
        h.cache.value = {fetchedAt: BASE_TIME - 1000, words: {old: 1}};
        h.fetch.mockResolvedValue(jsonResponse('denied', 401));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'auth', status: 401});
        expect(h.cache.value).toEqual({fetchedAt: BASE_TIME - 1000, words: {old: 1}});
        const state = parseWordSourceStateRecord(h.state.value);
        expect(state).toMatchObject({lastErrorCode: 'auth', lastErrorStatus: 401, lastRequestStartedAt: 0});
        expect(state.cooldownUntil).toBeUndefined();
        expect(h.broadcast).not.toHaveBeenCalled();
        expect((h.log.value as Array<Record<string, unknown>>)[0]).toMatchObject({source: 'test', ok: false, status: 401, errorCode: 'auth', host: ORIGIN});
    });

    it('429 失败：冷却期按 Retry-After 落盘（缺省 30 分钟）', async () => {
        const h = makeHarness();
        h.state.value = verified();
        h.fetch.mockResolvedValue(jsonResponse('slow down', 429, {'Retry-After': '120'}));
        await expect(createWordSourceSync(h.ports).runSync('manual')).resolves.toMatchObject({kind: 'failed', errorCode: 'rate-limit', status: 429});
        expect(parseWordSourceStateRecord(h.state.value)).toMatchObject({lastErrorCode: 'rate-limit', cooldownUntil: BASE_TIME + 120_000});
        const h2 = makeHarness();
        h2.state.value = verified();
        h2.fetch.mockResolvedValue(jsonResponse('slow down', 429));
        await createWordSourceSync(h2.ports).runSync('manual');
        expect(parseWordSourceStateRecord(h2.state.value)).toMatchObject({cooldownUntil: BASE_TIME + 30 * 60 * 1000});
    });

    it('解析失败与校验失败分别记 parse/validate 且保留旧缓存', async () => {
        const h = makeHarness();
        h.state.value = verified();
        h.cache.value = {fetchedAt: BASE_TIME, words: {keep: 1}};
        // 每次调用生成新 Response：同一 Response 的流被消费后不能复用。
        h.fetch.mockImplementation(async () => jsonResponse('not-json'));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'parse', status: 200});
        expect(h.cache.value).toEqual({fetchedAt: BASE_TIME, words: {keep: 1}});
        // 分组结构合法但缺第 2 组：走 validate 而不是 parse。
        h.fetch.mockImplementation(async () => jsonResponse({words: {0: ['a'], 1: [], 3: []}}));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'validate', status: 200});
        expect(h.cache.value).toEqual({fetchedAt: BASE_TIME, words: {keep: 1}});
    });

    it('apiUrl 无法解析为 https origin 时按未配置拒绝', async () => {
        const h = makeHarness({settings: async () => ({enabled: true, apiUrl: ':::not-a-url'})});
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'skipped', reason: 'unconfigured'});
        expect(h.fetch).not.toHaveBeenCalled();
    });

    it('Retry-After 被夹取到 [60s, 24h] 区间', async () => {
        const h = makeHarness();
        h.state.value = verified();
        h.fetch.mockImplementation(async () => jsonResponse('busy', 429, {'Retry-After': '1'}));
        await createWordSourceSync(h.ports).runSync('test');
        expect(parseWordSourceStateRecord(h.state.value).cooldownUntil).toBe(BASE_TIME + 60_000);
        h.now.value = BASE_TIME + 1000;
        h.fetch.mockImplementation(async () => jsonResponse('busy', 429, {'Retry-After': '99999999'}));
        await createWordSourceSync(h.ports).runSync('test');
        expect(parseWordSourceStateRecord(h.state.value).cooldownUntil).toBe(BASE_TIME + 1000 + 24 * 60 * 60 * 1000);
    });

    it('锁写入失败时不发请求，也不写缓存', async () => {
        const warn = vi.fn((_message: string) => undefined);
        const h = makeHarness({writeState: async () => {throw new Error('storage busy');}, warn});
        h.state.value = verified();
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toMatchObject({kind: 'failed', errorCode: 'network'});
        expect(h.fetch).not.toHaveBeenCalled();
        expect(h.cache.value).toBeUndefined();
        expect(warn).toHaveBeenCalled();
    });

    it('失败状态写入失败时仍写日志并返回失败结果', async () => {
        const warn = vi.fn((_message: string) => undefined);
        let writes = 0;
        const h = makeHarness({
            // 第一次（锁）成功，之后的失败状态写入抛错，验证日志仍落盘。
            writeState: async () => {writes += 1; if (writes > 1) throw new Error('storage busy');},
            warn,
        });
        h.state.value = verified();
        h.fetch.mockImplementation(async () => jsonResponse('denied', 401));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toMatchObject({kind: 'failed', errorCode: 'auth', status: 401});
        expect(h.log.value).toEqual([expect.objectContaining({source: 'test', ok: false, errorCode: 'auth', status: 401})]);
        expect(warn).toHaveBeenCalled();
    });

    it('锁写入失败时两次调用都不发请求，也不共享请求', async () => {
        const warn = vi.fn((_message: string) => undefined);
        const h = makeHarness({writeState: async () => {throw new Error('storage busy');}, warn});
        h.state.value = verified();
        const engine = createWordSourceSync(h.ports);
        const first = engine.runSync('manual');
        const second = engine.runSync('manual');
        await expect(first).resolves.toMatchObject({kind: 'failed', errorCode: 'network'});
        await expect(second).resolves.toMatchObject({kind: 'failed', errorCode: 'network'});
        expect(h.fetch).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalled();
    });

    it('令牌变更后旧的主机验证自动失效，需重新测试连接', async () => {
        const h = makeHarness();
        h.state.value = verified();
        h.fetch.mockResolvedValue(jsonResponse(grouped({})));
        await expect(createWordSourceSync(h.ports).runSync('manual')).resolves.toEqual({kind: 'ok', wordCount: 0});
        const rotated = makeHarness({token: async () => 'tok-rotated'});
        rotated.state.value = h.state.value;
        await expect(createWordSourceSync(rotated.ports).runSync('manual')).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        await expect(createWordSourceSync(rotated.ports).runSync('auto')).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        expect(rotated.fetch).not.toHaveBeenCalled();
        rotated.fetch.mockResolvedValue(jsonResponse(grouped({})));
        await expect(createWordSourceSync(rotated.ports).runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 0});
    });

    it('令牌指纹稳定且区分不同令牌', () => {
        expect(fingerprintToken('tok-123')).toBe(fingerprintToken('tok-123'));
        expect(fingerprintToken('tok-123')).not.toBe(fingerprintToken('tok-124'));
        expect(fingerprintToken('')).toMatch(/^[0-9a-f]{8}$/u);
    });

    it('开发期回环：仅当开关打开时 http://127.0.0.1 可用', async () => {
        const closed = makeHarness({
            settings: async () => ({enabled: true, apiUrl: 'http://127.0.0.1:8801'}),
        });
        closed.state.value = {...emptyWordSourceState(), verifiedHost: 'http://127.0.0.1:8801'};
        await expect(createWordSourceSync(closed.ports).runSync('manual')).resolves.toEqual({kind: 'skipped', reason: 'unconfigured'});
        expect(closed.fetch).not.toHaveBeenCalled();

        const open = makeHarness({
            settings: async () => ({enabled: true, apiUrl: 'http://127.0.0.1:8801', allowLoopback: true}),
        });
        open.state.value = {...emptyWordSourceState(), verifiedHost: 'http://127.0.0.1:8801', tokenFingerprint: fingerprintToken(TOKEN)};
        open.fetch.mockResolvedValue(jsonResponse(grouped({apple: 1})));
        await expect(createWordSourceSync(open.ports).runSync('manual')).resolves.toEqual({kind: 'ok', wordCount: 1});
        expect(open.fetch.mock.calls[0][0]).toBe('http://127.0.0.1:8801/api/sync/words');

        const publicHttp = makeHarness({
            settings: async () => ({enabled: true, apiUrl: 'http://example.com', allowLoopback: true}),
        });
        await expect(createWordSourceSync(publicHttp.ports).runSync('test')).resolves.toEqual({kind: 'skipped', reason: 'unconfigured'});
    });

    it('apiUrl 非 https 时按未配置拒绝（originOf else 分支）', async () => {
        const h = makeHarness({settings: async () => ({enabled: true, apiUrl: 'http://word-source.example:9443'})});
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'skipped', reason: 'unconfigured'});
        expect(h.fetch).not.toHaveBeenCalled();
    });

    it('成功响应但快照写入失败：记 network、不广播，旧词表与旧验证保持不变', async () => {
        const warn = vi.fn((_message: string) => undefined);
        const h = makeHarness({writeSnapshot: async () => {throw new Error('quota');}, warn});
        h.state.value = verified({lastSuccessAt: BASE_TIME - 1000});
        h.cache.value = {fetchedAt: BASE_TIME - 1000, words: {old: 1}};
        h.fetch.mockImplementation(async () => jsonResponse(grouped({a: 1})));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'network'});
        expect(warn).toHaveBeenCalled();
        expect(h.broadcast).not.toHaveBeenCalled();
        // 词表与验证状态同一次写入：失败后旧快照原样保留，不会出现「新词表 + 旧验证」。
        expect(h.cache.value).toEqual({fetchedAt: BASE_TIME - 1000, words: {old: 1}});
        const state = parseWordSourceStateRecord(h.state.value);
        expect(state.verifiedHost).toBe(ORIGIN);
        expect(state.tokenFingerprint).toBe(fingerprintToken(TOKEN));
    });

    it('成功响应把词表与验证状态作为同一份快照一次写入', async () => {
        const writes: Array<[unknown, unknown]> = [];
        const h = makeHarness();
        h.ports.writeSnapshot = async (cacheRecord, stateRecord) => {
            writes.push([cacheRecord, stateRecord]);
            h.cache.value = cacheRecord;
            h.state.value = stateRecord;
        };
        h.state.value = verified();
        h.fetch.mockImplementation(async () => jsonResponse(grouped({apple: 1})));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 1});
        expect(writes).toHaveLength(1);
        expect(writes[0]![0]).toMatchObject({fetchedAt: BASE_TIME, words: {apple: 1}});
        expect(writes[0]![1]).toMatchObject({verifiedHost: ORIGIN, tokenFingerprint: fingerprintToken(TOKEN)});
    });

    it('响应体超过字节上限时流式取消', async () => {
        const h = makeHarness();
        h.state.value = verified();
        // 分块推进读取循环，命中流式字节上限（fakeResponse 保证逐块读取语义）
        const chunks = Array.from({length: 130}, () => 'x'.repeat(32_768));
        h.fetch.mockImplementation(async () => fakeResponse({chunks}));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'network', status: 200});
        expect(h.broadcast).not.toHaveBeenCalled();
    });

    it('超时与其他网络错误分别记 timeout/network', async () => {
        const timeoutError = new Error('timed out');
        timeoutError.name = 'TimeoutError';
        const h = makeHarness({fetch: (async () => {throw timeoutError;}) as unknown as typeof globalThis.fetch});
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'timeout'});
        const h2 = makeHarness({fetch: (async () => {throw new TypeError('Failed to fetch');}) as unknown as typeof globalThis.fetch});
        await expect(createWordSourceSync(h2.ports).runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'network'});
    });

    it('非 401/429 的失败状态按 network 记录并携带状态码', async () => {
        const h = makeHarness();
        h.state.value = verified();
        h.fetch.mockImplementation(async () => jsonResponse('boom', 500));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'network', status: 500});
        expect(parseWordSourceStateRecord(h.state.value)).toMatchObject({lastErrorCode: 'network', lastErrorStatus: 500});
    });

    it('响应被重定向时按 network 拒绝', async () => {
        const h = makeHarness();
        h.state.value = verified();
        h.fetch.mockImplementation(async () => fakeResponse({redirected: true, chunks: ['{}']}));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'network', status: 200});
        expect(h.broadcast).not.toHaveBeenCalled();
    });

    it('无 body 的响应直接判失败', async () => {
        const h = makeHarness();
        h.state.value = verified();
        h.fetch.mockImplementation(async () => fakeResponse({bodyless: true}));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'network', status: 200});
        expect(h.broadcast).not.toHaveBeenCalled();
    });

    it('读取中途出错的流走有界读取 catch 路径', async () => {
        const h = makeHarness();
        h.state.value = verified();
        h.fetch.mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('{"words":'));
                controller.error(new Error('stream broke'));
            },
        }), {status: 200}));
        const outcome = await createWordSourceSync(h.ports).runSync('test');
        expect(outcome.kind).toBe('failed');
        expect(h.broadcast).not.toHaveBeenCalled();
    });

    it('401 且日志写入也失败：仍返回失败结果并告警', async () => {
        const warn = vi.fn((_message: string) => undefined);
        let writes = 0;
        const h = makeHarness({
            writeState: async () => {writes += 1; if (writes > 1) throw new Error('locked');},
            writeLog: async () => {throw new Error('log locked');},
            warn,
        });
        h.state.value = verified();
        h.fetch.mockImplementation(async () => jsonResponse('denied', 401));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'auth', status: 401});
        expect(warn).toHaveBeenCalled();
        expect(h.broadcast).not.toHaveBeenCalled();
    });

    it('并发调用被落盘单飞锁合并为一次请求', async () => {
        const h = makeHarness();
        h.state.value = verified();
        let release!: (response: Response) => void;
        h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {release = resolve;}));
        const engine = createWordSourceSync(h.ports);
        const first = engine.runSync('manual');
        // 等首次调用把落盘锁写可见，再发起第二次，避免微任务竞态。
        await vi.waitFor(() => {
            expect(parseWordSourceStateRecord(h.state.value).lastRequestRunId).toBe('run-0');
        });
        const second = await engine.runSync('manual');
        expect(second).toEqual({kind: 'skipped', reason: 'in-flight'});
        expect(h.fetch).toHaveBeenCalledTimes(1);
        release(jsonResponse(grouped({})));
        await expect(first).resolves.toEqual({kind: 'ok', wordCount: 0});
    });
});

describe('缓存/状态/日志数据模型', () => {
    it('日志环形缓冲保留最近 100 条', () => {
        let entries: unknown = [];
        for (let index = 0; index < WORD_SOURCE_LOG_MAX_ENTRIES + 5; index += 1) {
            entries = appendWordSourceLogEntry(entries, {time: index, source: 'auto', ok: true, durationMs: 1, wordCount: index});
        }
        const list = entries as Array<{time: number}>;
        expect(list).toHaveLength(WORD_SOURCE_LOG_MAX_ENTRIES);
        expect(list[0].time).toBe(5);
        expect(list.at(-1)?.time).toBe(104);
    });

    it('日志条目白名单过滤损坏数据', () => {
        const entries = appendWordSourceLogEntry([
            {time: 1, source: 'auto', ok: true, durationMs: 2},
            {time: 'bad', source: 'auto', ok: true, durationMs: 2},
            {source: 'auto', ok: true, durationMs: 2},
            'junk',
        ], {time: 9, source: 'test', ok: false, status: 401, errorCode: 'auth', host: ORIGIN, durationMs: 5});
        expect(entries).toHaveLength(2);
        expect(entries.at(-1)).toMatchObject({time: 9, source: 'test', ok: false, status: 401, errorCode: 'auth', host: ORIGIN, durationMs: 5});
    });

    it('缓存记录严格校验：形状不符整体判空', () => {
        expect(parseWordSourceCacheRecord({fetchedAt: 5, words: {a: 1}})).toEqual({fetchedAt: 5, words: {a: 1}});
        expect(parseWordSourceCacheRecord({fetchedAt: 5, words: {a: 9}})).toBeNull();
        expect(parseWordSourceCacheRecord({fetchedAt: -1, words: {}})).toBeNull();
        expect(parseWordSourceCacheRecord({fetchedAt: 1.5, words: {}})).toBeNull();
        expect(parseWordSourceCacheRecord(null)).toBeNull();
        expect(parseWordSourceCacheRecord({fetchedAt: 1, words: []})).toBeNull();
    });

    it('状态记录宽松校验回默认', () => {
        expect(parseWordSourceStateRecord(undefined)).toEqual(emptyWordSourceState());
        expect(parseWordSourceStateRecord({lastSuccessAt: 5, verifiedHost: ORIGIN, lastErrorCode: 'nope'})).toEqual({
            ...emptyWordSourceState(), lastSuccessAt: 5, verifiedHost: ORIGIN,
        });
        expect(parseWordSourceStateRecord({lastSuccessAt: 5, lastErrorCode: 'auth'})).toMatchObject({lastSuccessAt: 5, lastErrorCode: 'auth'});
    });

    it('状态记录字段级垃圾值逐项回默认', () => {
        const state = parseWordSourceStateRecord({
            lastSuccessAt: 'x', lastManualAt: null, lastRequestStartedAt: 1.5, lastRequestRunId: 42,
            verifiedHost: 7, lastErrorCode: 'bogus', lastErrorStatus: 'x', lastErrorAt: NaN, cooldownUntil: 'soon',
        });
        expect(state).toEqual(emptyWordSourceState());
        expect(state.lastErrorStatus).toBeUndefined();
        expect(state.lastErrorAt).toBeUndefined();
        expect(state.cooldownUntil).toBeUndefined();
    });

    it('合法错误字段保留', () => {
        const state = parseWordSourceStateRecord({
            lastSuccessAt: 1, lastManualAt: 2, lastRequestStartedAt: 3, lastRequestRunId: 'r', verifiedHost: ORIGIN,
            lastErrorCode: 'rate-limit', lastErrorStatus: 429, lastErrorAt: 5, cooldownUntil: 6,
        });
        expect(state).toEqual({
            lastSuccessAt: 1, lastManualAt: 2, lastRequestStartedAt: 3, lastRequestRunId: 'r', verifiedHost: ORIGIN,
            lastErrorCode: 'rate-limit', lastErrorStatus: 429, lastErrorAt: 5, cooldownUntil: 6,
        });
    });

    it('日志条目白名单拒绝各字段非法变体', () => {
        const base = {time: 1, source: 'auto', ok: true, durationMs: 2};
        expect(isWordSourceLogEntry(base)).toBe(true);
        expect(isWordSourceLogEntry({...base, time: 'x'})).toBe(false);
        expect(isWordSourceLogEntry({...base, durationMs: null})).toBe(false);
        expect(isWordSourceLogEntry({...base, source: 'bogus'})).toBe(false);
        expect(isWordSourceLogEntry({...base, ok: 'yes'})).toBe(false);
        expect(isWordSourceLogEntry({...base, status: 'x'})).toBe(false);
        expect(isWordSourceLogEntry({...base, errorCode: 'weird'})).toBe(false);
        expect(isWordSourceLogEntry({...base, host: 42})).toBe(false);
        expect(isWordSourceLogEntry({...base, wordCount: 1.5})).toBe(false);
        expect(isWordSourceLogEntry(null)).toBe(false);
        expect(isWordSourceLogEntry('junk')).toBe(false);
    });
});
