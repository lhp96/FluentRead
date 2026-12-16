/**
 * @file tests/wordSourceSyncEngine.test.ts
 * 文件职责：验证词源同步引擎的响应校验、自动阈值判断与三类来源（自动/手动/测试）的拒绝、成功与失败语义。
 * 主要内容：整体拒绝式响应校验（形状/枚举/键名/数量上限/去重）、20h 阈值与空缓存补拉、30 分钟手动间隔、
 * 测试连接豁免间隔与冷却、两层单飞、429 冷却（Retry-After）与 401 不触发冷却、失败保留旧缓存、日志环形上限；
 * 在途切换地址/令牌/总开关后旧配置的迟到成功与失败不覆盖缓存、验证或 401 状态（含切回原配置），
 * 加锁/结算/解锁串行化：结算读取被挂起期间的切换仍能在落盘前复核，A→B→A 并发结算不残留旧锁，
 * 单飞资格只保留到状态结算完成：日志/写日志/广播被挂起时切回原配置，第三次调用仍真实发请求并处理 401；
 * 失败状态或快照写入短暂失败后按 runId 补解锁、立即重试不被旧锁拦截，日志读写失败不影响成功结论、广播与解锁，
 * 告警只记录错误类型（错误消息里的令牌与地址不外泄）。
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
import {forAll} from './helpers/property';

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

    it('http 地址（含本机回环 localhost/IPv4/IPv6）永远不算已验证主机：自动路径静止', () => {
        for (const apiUrl of ['http://127.0.0.1:8801', 'http://localhost:8801', 'http://[::1]:8801', 'http://example.com']) {
            const loopbackState = {...emptyWordSourceState(), verifiedHost: apiUrl, tokenFingerprint: fingerprintToken(TOKEN)};
            expect(shouldAutoSync({state: loopbackState, cache: null,
                settings: {enabled: true, apiUrl}, hasToken: true, inFlight: false, now: BASE_TIME})).toBe(false);
        }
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

    it('http 回环与公网 http 一律按未配置拒绝：任何来源都不发起请求', async () => {
        // 开发期回环例外已移除：遗留 http 配置即使带着匹配的 verifiedHost 也必须完全静止。
        for (const apiUrl of ['http://127.0.0.1:8801', 'http://localhost:8801', 'http://[::1]:8801', 'http://example.com']) {
            const h = makeHarness({settings: async () => ({enabled: true, apiUrl})});
            h.state.value = {...emptyWordSourceState(), verifiedHost: apiUrl, tokenFingerprint: fingerprintToken(TOKEN)};
            await expect(createWordSourceSync(h.ports).runSync('manual')).resolves.toEqual({kind: 'skipped', reason: 'unconfigured'});
            await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'skipped', reason: 'unconfigured'});
            expect(h.fetch).not.toHaveBeenCalled();
        }
    });

    it('apiUrl 非 https 时按未配置拒绝（normalizeWordSourceApiUrl 拒绝分支）', async () => {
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
        // 快照没写成时锁也被补释放：不能把下一次重试挡在 3 分钟窗口外。
        expect(state.lastRequestStartedAt).toBe(0);
        expect(state.lastRequestHost).toBeUndefined();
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

describe('在途请求的配置身份与锁', () => {
    const storedRunId = (h: Harness): string => parseWordSourceStateRecord(h.state.value).lastRequestRunId;

    it('在途换令牌：旧请求的迟到成功不落盘，只释放自己的锁，新令牌可立即发起', async () => {
        let token = TOKEN;
        const h = makeHarness({token: async () => token});
        h.state.value = verified();
        let release!: (response: Response) => void;
        h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {release = resolve;}));
        const engine = createWordSourceSync(h.ports);
        const pending = engine.runSync('test');
        await vi.waitFor(() => {expect(storedRunId(h)).toBe('run-0');});
        token = 'tok-rotated';
        release(jsonResponse(grouped({apple: 1})));
        await expect(pending).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        // 旧配置的缓存、验证与日志一律不落盘。
        expect(h.cache.value).toBeUndefined();
        expect(h.log.value).toBeUndefined();
        expect(h.broadcast).not.toHaveBeenCalled();
        const state = parseWordSourceStateRecord(h.state.value);
        expect(state).toMatchObject({
            verifiedHost: ORIGIN, tokenFingerprint: fingerprintToken(TOKEN), lastRequestStartedAt: 0, lastRequestRunId: '',
        });
        expect(state.lastRequestHost).toBeUndefined();
        expect(state.lastRequestTokenFingerprint).toBeUndefined();
        // 锁已按 runId 释放：新令牌不必等 3 分钟窗口。
        h.fetch.mockImplementation(async () => jsonResponse(grouped({pear: 2})));
        await expect(engine.runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 1});
        expect(parseWordSourceStateRecord(h.state.value).tokenFingerprint).toBe(fingerprintToken('tok-rotated'));
    });

    it('在途改地址：旧请求的 401 不写 auth 状态与冷却，切回原地址后仍能同步', async () => {
        let apiUrl = ORIGIN;
        const h = makeHarness({settings: async () => ({enabled: true, apiUrl})});
        h.state.value = verified();
        let release!: (response: Response) => void;
        h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {release = resolve;}));
        const engine = createWordSourceSync(h.ports);
        const pending = engine.runSync('manual');
        await vi.waitFor(() => {expect(storedRunId(h)).toBe('run-0');});
        apiUrl = 'https://other.example.com';
        release(jsonResponse('denied', 401));
        await expect(pending).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        const state = parseWordSourceStateRecord(h.state.value);
        expect(state.lastErrorCode).toBeUndefined();
        expect(state.lastErrorStatus).toBeUndefined();
        expect(state.cooldownUntil).toBeUndefined();
        expect(h.log.value).toBeUndefined();
        expect(state.lastRequestStartedAt).toBe(0);
        // 切回原地址：原有验证仍然有效，旧锁不挡新请求。
        apiUrl = ORIGIN;
        h.fetch.mockImplementation(async () => jsonResponse(grouped({apple: 1})));
        await expect(engine.runSync('manual')).resolves.toEqual({kind: 'ok', wordCount: 1});
    });

    it('在途关闭总开关：迟到成功不写缓存、不广播、不残留锁，手动路径提示已停用', async () => {
        let enabled = true;
        const h = makeHarness({settings: async () => ({enabled, apiUrl: ORIGIN})});
        h.state.value = verified();
        let release!: (response: Response) => void;
        h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {release = resolve;}));
        const engine = createWordSourceSync(h.ports);
        const pending = engine.runSync('manual');
        await vi.waitFor(() => {expect(storedRunId(h)).toBe('run-0');});
        enabled = false;
        release(jsonResponse(grouped({apple: 1})));
        await expect(pending).resolves.toEqual({kind: 'skipped', reason: 'disabled'});
        expect(h.cache.value).toBeUndefined();
        expect(h.broadcast).not.toHaveBeenCalled();
        expect(parseWordSourceStateRecord(h.state.value).lastRequestStartedAt).toBe(0);
    });

    it('测试连接在途关闭总开关：结果作废，但仍按主机未验证提示（测试连接不受总开关限制）', async () => {
        let enabled = true;
        const h = makeHarness({settings: async () => ({enabled, apiUrl: ORIGIN})});
        h.state.value = verified();
        let release!: (response: Response) => void;
        h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {release = resolve;}));
        const engine = createWordSourceSync(h.ports);
        const pending = engine.runSync('test');
        await vi.waitFor(() => {expect(storedRunId(h)).toBe('run-0');});
        enabled = false;
        release(jsonResponse(grouped({apple: 1})));
        await expect(pending).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        expect(h.cache.value).toBeUndefined();
    });

    it('在途清空地址或令牌：旧请求按未配置丢弃，不写缓存与状态', async () => {
        for (const mode of ['url', 'token'] as const) {
            let apiUrl = ORIGIN;
            let token = TOKEN;
            const h = makeHarness({settings: async () => ({enabled: true, apiUrl}), token: async () => token});
            h.state.value = verified();
            let release!: (response: Response) => void;
            h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {release = resolve;}));
            const engine = createWordSourceSync(h.ports);
            const pending = engine.runSync('test');
            await vi.waitFor(() => {expect(storedRunId(h)).toBe('run-0');});
            if (mode === 'url') apiUrl = ''; else token = '';
            release(jsonResponse(grouped({apple: 1})));
            await expect(pending).resolves.toEqual({kind: 'skipped', reason: 'unconfigured'});
            expect(h.cache.value).toBeUndefined();
            expect(parseWordSourceStateRecord(h.state.value).lastRequestStartedAt).toBe(0);
        }
    });

    it('在途来回切换后回到原配置：只落盘属于当前配置的响应，另一份迟到结论被丢弃', async () => {
        let token = TOKEN;
        const h = makeHarness({token: async () => token});
        h.state.value = verified();
        const releases: Array<(response: Response) => void> = [];
        h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {releases.push(resolve);}));
        const engine = createWordSourceSync(h.ports);
        const first = engine.runSync('test');
        await vi.waitFor(() => {expect(releases).toHaveLength(1);});
        token = 'tok-b';
        const second = engine.runSync('test');
        await vi.waitFor(() => {expect(releases).toHaveLength(2);});
        // 切回原配置：第一份请求重新成为当前身份。
        token = TOKEN;
        // B 的迟到 401 先结算：丢弃，不写 auth，也不把 A 的成功挡在锁外。
        releases[1](jsonResponse('denied', 401));
        await expect(second).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        expect(parseWordSourceStateRecord(h.state.value).lastErrorCode).toBeUndefined();
        releases[0](jsonResponse(grouped({apple: 1})));
        await expect(first).resolves.toEqual({kind: 'ok', wordCount: 1});
        const state = parseWordSourceStateRecord(h.state.value);
        expect(state).toMatchObject({
            tokenFingerprint: fingerprintToken(TOKEN), lastErrorCode: undefined, lastRequestStartedAt: 0, lastRequestRunId: '',
        });
        expect(state.lastRequestHost).toBeUndefined();
        expect(h.cache.value).toMatchObject({fetchedAt: BASE_TIME, words: {apple: 1}});
    });

    it('在途换令牌后新配置可立即发起：旧请求丢弃时不清掉新请求的锁', async () => {
        let token = TOKEN;
        const h = makeHarness({token: async () => token});
        h.state.value = verified();
        const releases: Array<(response: Response) => void> = [];
        h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {releases.push(resolve);}));
        const engine = createWordSourceSync(h.ports);
        const first = engine.runSync('test');
        await vi.waitFor(() => {expect(releases).toHaveLength(1);});
        // 换令牌后立即测试：旧配置的落盘锁不挡新配置。
        token = 'tok-b';
        const second = engine.runSync('test');
        await vi.waitFor(() => {expect(releases).toHaveLength(2);});
        // 先结算旧配置的 429：丢弃，不把冷却或错误写到新配置，也不清掉新请求的锁。
        releases[0](jsonResponse('slow down', 429, {'Retry-After': '7200'}));
        await expect(first).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        expect(storedRunId(h)).toBe('run-1');
        expect(parseWordSourceStateRecord(h.state.value)).toMatchObject({lastErrorCode: undefined, cooldownUntil: undefined});
        releases[1](jsonResponse(grouped({pear: 2})));
        await expect(second).resolves.toEqual({kind: 'ok', wordCount: 1});
        const state = parseWordSourceStateRecord(h.state.value);
        expect(state).toMatchObject({tokenFingerprint: fingerprintToken('tok-b'), lastRequestStartedAt: 0, lastRequestRunId: ''});
        expect(state.lastRequestHost).toBeUndefined();
        expect(h.cache.value).toMatchObject({words: {pear: 2}});
    });

    it('结算前盘上锁已被另一条请求接管：保留它的锁，只写自己的成功快照', async () => {
        const h = makeHarness();
        h.state.value = verified();
        let release!: (response: Response) => void;
        h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {release = resolve;}));
        const engine = createWordSourceSync(h.ports);
        const pending = engine.runSync('test');
        await vi.waitFor(() => {expect(storedRunId(h)).toBe('run-0');});
        h.state.value = {...parseWordSourceStateRecord(h.state.value),
            lastRequestStartedAt: BASE_TIME - 1, lastRequestRunId: 'run-other'};
        release(jsonResponse(grouped({apple: 1})));
        await expect(pending).resolves.toEqual({kind: 'ok', wordCount: 1});
        const state = parseWordSourceStateRecord(h.state.value);
        // 别的请求的锁不能被本请求顺手清掉。
        expect(state).toMatchObject({lastRequestStartedAt: BASE_TIME - 1, lastRequestRunId: 'run-other', verifiedHost: ORIGIN});
        expect(h.cache.value).toMatchObject({words: {apple: 1}});
    });

    it('结算时状态读取失败：不写结果、不广播，也不拿过期快照覆盖状态', async () => {
        const warn = vi.fn((_message: string) => undefined);
        const h = makeHarness({warn});
        h.state.value = verified();
        h.fetch.mockImplementation(async () => jsonResponse(grouped({apple: 1})));
        let reads = 0;
        h.ports.readState = async () => {
            reads += 1;
            if (reads > 2) throw new Error('storage read failed');
            return h.state.value;
        };
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'network'});
        expect(h.cache.value).toBeUndefined();
        expect(h.broadcast).not.toHaveBeenCalled();
        expect(h.log.value).toBeUndefined();
        // 读不到最新状态就不落盘：盘上保留本次请求的锁，绝不用过期快照把别人的新状态覆盖回去。
        expect(parseWordSourceStateRecord(h.state.value)).toMatchObject({lastRequestRunId: 'run-0', verifiedHost: ORIGIN});
        expect(warn).toHaveBeenCalled();
    });

    it('结算读取状态被挂起期间换令牌：恢复后先复核身份，旧成功不落盘、新令牌验证完整', async () => {
        let token = TOKEN;
        const h = makeHarness({token: async () => token});
        h.state.value = verified();
        let call = 0;
        h.fetch.mockImplementation(async () => {
            call += 1;
            return call === 1 ? jsonResponse(grouped({apple: 1})) : jsonResponse(grouped({pear: 2}));
        });
        let reads = 0;
        let blocked = false;
        let releaseRead!: () => void;
        const gate = new Promise<void>(resolve => {releaseRead = resolve;});
        const innerRead = h.ports.readState;
        h.ports.readState = async () => {
            reads += 1;
            if (reads === 3) {
                blocked = true;
                await gate;
            }
            return innerRead();
        };
        const engine = createWordSourceSync(h.ports);
        const a = engine.runSync('test');
        await vi.waitFor(() => {expect(blocked).toBe(true);});
        // 结算状态读到一半换令牌：B 的结算排在 A 后面。
        token = 'tok-b';
        const b = engine.runSync('test');
        releaseRead();
        await expect(a).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        await expect(b).resolves.toEqual({kind: 'ok', wordCount: 1});
        const state = parseWordSourceStateRecord(h.state.value);
        expect(state).toMatchObject({verifiedHost: ORIGIN, tokenFingerprint: fingerprintToken('tok-b'), lastRequestStartedAt: 0});
        expect(h.cache.value).toMatchObject({words: {pear: 2}});
    });

    it('结算读取状态期间关闭总开关：旧成功作废，不写缓存也不广播，锁被释放', async () => {
        let enabled = true;
        const h = makeHarness({settings: async () => ({enabled, apiUrl: ORIGIN})});
        h.state.value = verified();
        h.fetch.mockImplementation(async () => jsonResponse(grouped({apple: 1})));
        let reads = 0;
        let blocked = false;
        let releaseRead!: () => void;
        const gate = new Promise<void>(resolve => {releaseRead = resolve;});
        const innerRead = h.ports.readState;
        h.ports.readState = async () => {
            reads += 1;
            if (reads === 3) {
                blocked = true;
                await gate;
            }
            return innerRead();
        };
        const engine = createWordSourceSync(h.ports);
        const pending = engine.runSync('manual');
        await vi.waitFor(() => {expect(blocked).toBe(true);});
        enabled = false;
        releaseRead();
        await expect(pending).resolves.toEqual({kind: 'skipped', reason: 'disabled'});
        expect(h.cache.value).toBeUndefined();
        expect(h.broadcast).not.toHaveBeenCalled();
        expect(h.log.value).toBeUndefined();
        expect(parseWordSourceStateRecord(h.state.value).lastRequestStartedAt).toBe(0);
    });

    it('A → B → A 两个成功同时结算：A 的写入不复活 B 的锁', async () => {
        let token = TOKEN;
        const h = makeHarness({token: async () => token});
        h.state.value = verified();
        const releases: Array<() => void> = [];
        h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {
            releases.push(() => {resolve(jsonResponse(grouped({apple: 1})));});
        }));
        const engine = createWordSourceSync(h.ports);
        const a = engine.runSync('test');
        await vi.waitFor(() => {expect(releases).toHaveLength(1);});
        token = 'tok-b';
        const b = engine.runSync('test');
        await vi.waitFor(() => {expect(releases).toHaveLength(2);});
        token = TOKEN;
        // 挂起 A 的快照写入：旧实现会让 B 的解锁插进来，A 恢复后用过期基底把 B 的锁写回去。
        let blocked = false;
        let releaseWrite!: () => void;
        const gate = new Promise<void>(resolve => {releaseWrite = resolve;});
        const innerSnapshot = h.ports.writeSnapshot;
        h.ports.writeSnapshot = async (cacheRecord, stateRecord) => {
            if (!blocked) {
                blocked = true;
                await gate;
            }
            return innerSnapshot(cacheRecord, stateRecord);
        };
        releases[0]!();
        await vi.waitFor(() => {expect(blocked).toBe(true);});
        releases[1]!();
        releaseWrite();
        await expect(a).resolves.toEqual({kind: 'ok', wordCount: 1});
        await expect(b).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        const state = parseWordSourceStateRecord(h.state.value);
        expect(state).toMatchObject({lastRequestStartedAt: 0, lastRequestRunId: '', verifiedHost: ORIGIN});
        expect(state.lastRequestHost).toBeUndefined();
        expect(state.lastRequestTokenFingerprint).toBeUndefined();
        expect(state.tokenFingerprint).toBe(fingerprintToken(TOKEN));
        expect(h.cache.value).toMatchObject({words: {apple: 1}});
    });

    it('A → B → A 两个 401 同时结算：A 的失败落回当前配置，不残留 B 的锁', async () => {
        let token = TOKEN;
        const h = makeHarness({token: async () => token});
        h.state.value = verified();
        const releases: Array<() => void> = [];
        h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {
            releases.push(() => {resolve(jsonResponse('denied', 401));});
        }));
        const engine = createWordSourceSync(h.ports);
        const a = engine.runSync('test');
        await vi.waitFor(() => {expect(releases).toHaveLength(1);});
        token = 'tok-b';
        const b = engine.runSync('test');
        await vi.waitFor(() => {expect(releases).toHaveLength(2);});
        token = TOKEN;
        // 挂起 A 的失败状态写入：旧实现会让 B 的解锁先完成，A 再用过期基底把 B 的锁写回去。
        let blocked = false;
        let releaseWrite!: () => void;
        const gate = new Promise<void>(resolve => {releaseWrite = resolve;});
        const innerWrite = h.ports.writeState;
        h.ports.writeState = async value => {
            if (!blocked) {
                blocked = true;
                await gate;
            }
            return innerWrite(value);
        };
        releases[0]!();
        await vi.waitFor(() => {expect(blocked).toBe(true);});
        releases[1]!();
        releaseWrite();
        await expect(a).resolves.toEqual({kind: 'failed', errorCode: 'auth', status: 401});
        await expect(b).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        const state = parseWordSourceStateRecord(h.state.value);
        expect(state).toMatchObject({lastRequestStartedAt: 0, lastRequestRunId: '', lastErrorCode: 'auth', lastErrorStatus: 401});
        expect(state.lastRequestHost).toBeUndefined();
        expect(h.cache.value).toBeUndefined();
    });

    it('失败状态写入短暂抛错：按 runId 清锁，立即重试不被旧锁拦截', async () => {
        const warn = vi.fn((_message: string) => undefined);
        const h = makeHarness({warn});
        h.state.value = verified();
        h.fetch.mockImplementationOnce(async () => jsonResponse('denied', 401));
        const originalWriteState = h.ports.writeState;
        let writes = 0;
        h.ports.writeState = async value => {
            writes += 1;
            if (writes === 2) throw new Error('secret transient failure at https://internal.example');
            return originalWriteState(value);
        };
        const engine = createWordSourceSync(h.ports);
        await expect(engine.runSync('test')).resolves.toEqual({kind: 'failed', errorCode: 'auth', status: 401});
        // 失败状态没写成，但按 runId 补做了解锁：盘上不留本请求的锁。
        expect(parseWordSourceStateRecord(h.state.value).lastRequestStartedAt).toBe(0);
        expect(h.log.value).toEqual([expect.objectContaining({source: 'test', ok: false, errorCode: 'auth', status: 401})]);
        const logged = warn.mock.calls.flat().map(String).join(' ');
        expect(logged).toContain('Error');
        expect(logged).not.toContain('secret transient failure');
        // 立即重试：不被 3 分钟窗口拦下。
        h.fetch.mockImplementation(async () => jsonResponse(grouped({apple: 1})));
        await expect(engine.runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 1});
        expect(h.fetch).toHaveBeenCalledTimes(2);
    });

    it('丢弃旧配置结论时锁释放失败：只按错误类型告警，不让请求抛出', async () => {
        let token = TOKEN;
        const warn = vi.fn((_message: string) => undefined);
        const h = makeHarness({token: async () => token, warn});
        h.state.value = verified();
        let release!: (response: Response) => void;
        h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {release = resolve;}));
        const engine = createWordSourceSync(h.ports);
        const pending = engine.runSync('test');
        await vi.waitFor(() => {expect(storedRunId(h)).toBe('run-0');});
        h.ports.writeState = async () => {throw 'receiving end unavailable';};
        token = 'tok-rotated';
        release(jsonResponse(grouped({apple: 1})));
        await expect(pending).resolves.toEqual({kind: 'skipped', reason: 'host-unverified'});
        const logged = warn.mock.calls.flat().map(String).join(' ');
        expect(logged).toContain('string');
        expect(logged).not.toContain('receiving end');
    });

    it('同一配置在锁落盘前并发发起：共享同一条在途请求，只发一次网络请求', async () => {
        const h = makeHarness();
        h.state.value = verified();
        h.fetch.mockImplementation(async () => jsonResponse(grouped({apple: 1})));
        const originalWriteState = h.ports.writeState;
        let writes = 0;
        let releaseWrite!: () => void;
        const gate = new Promise<void>(resolve => {releaseWrite = resolve;});
        h.ports.writeState = async value => {
            writes += 1;
            if (writes === 1) await gate;
            return originalWriteState(value);
        };
        const engine = createWordSourceSync(h.ports);
        const first = engine.runSync('test');
        const second = engine.runSync('test');
        await vi.waitFor(() => {expect(writes).toBe(1);});
        releaseWrite();
        await expect(Promise.all([first, second])).resolves.toEqual([
            {kind: 'ok', wordCount: 1}, {kind: 'ok', wordCount: 1},
        ]);
        expect(h.fetch).toHaveBeenCalledTimes(1);
    });

    it('落盘锁按配置身份生效：同配置仍拦截，换令牌或换地址后旧锁被忽略', async () => {
        const lockedByOldConfig = () => ({
            ...emptyWordSourceState(), lastRequestStartedAt: BASE_TIME, lastRequestRunId: 'run-other',
            lastRequestHost: ORIGIN, lastRequestTokenFingerprint: fingerprintToken(TOKEN),
        });
        const same = makeHarness();
        same.state.value = lockedByOldConfig();
        await expect(createWordSourceSync(same.ports).runSync('test')).resolves.toEqual({kind: 'skipped', reason: 'in-flight'});
        expect(same.fetch).not.toHaveBeenCalled();
        const rotated = makeHarness({token: async () => 'tok-rotated'});
        rotated.state.value = lockedByOldConfig();
        rotated.fetch.mockImplementation(async () => jsonResponse(grouped({pear: 2})));
        await expect(createWordSourceSync(rotated.ports).runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 1});
        const moved = makeHarness({settings: async () => ({enabled: true, apiUrl: 'https://other.example.com'})});
        moved.state.value = lockedByOldConfig();
        moved.fetch.mockImplementation(async () => jsonResponse(grouped({})));
        await expect(createWordSourceSync(moved.ports).runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 0});
    });
});

describe('日志读写故障隔离', () => {
    it('不同配置并行结算时日志追加串行化，不丢失任一条记录', async () => {
        let token = TOKEN;
        const h = makeHarness({token: async () => token});
        h.state.value = verified();
        const originalReadLog = h.ports.readLog;
        let activeReads = 0;
        let maxActiveReads = 0;
        let releaseFirstRead!: () => void;
        const firstReadGate = new Promise<void>(resolve => {releaseFirstRead = resolve;});
        h.ports.readLog = async () => {
            activeReads += 1;
            maxActiveReads = Math.max(maxActiveReads, activeReads);
            try {
                if (activeReads === 1) await firstReadGate;
                return await originalReadLog();
            } finally {
                activeReads -= 1;
            }
        };
        h.fetch.mockImplementation(async (_input, init) => {
            const requestToken = new Headers(init?.headers).get('authorization');
            return jsonResponse(grouped(requestToken === `Bearer ${TOKEN}` ? {apple: 1} : {pear: 2}));
        });
        const engine = createWordSourceSync(h.ports);
        const a = engine.runSync('test');
        await vi.waitFor(() => {expect(activeReads).toBe(1);});
        // A 已在 A 身份下完成状态结算并卡在日志旁路；切到 B 后，B 也可独立完成状态结算。
        token = 'tok-b';
        await expect(engine.runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 1});
        releaseFirstRead();
        await expect(a).resolves.toEqual({kind: 'ok', wordCount: 1});
        await vi.waitFor(() => {expect(h.log.value).toHaveLength(2);});
        expect(maxActiveReads).toBe(1);
        expect(h.log.value).toEqual(expect.arrayContaining([
            expect.objectContaining({source: 'test', ok: true, wordCount: 1}),
            expect.objectContaining({source: 'test', ok: true, wordCount: 1}),
        ]));
    });

    it('旧请求 401 的日志读取被挂起后换令牌：新验证与词表不被旧 401 覆盖', async () => {
        let token = TOKEN;
        const h = makeHarness({token: async () => token});
        h.state.value = verified();
        h.fetch.mockImplementationOnce(async () => jsonResponse('denied', 401));
        h.fetch.mockImplementation(async () => jsonResponse(grouped({pear: 2})));
        let logBlocked = false;
        let releaseLog!: () => void;
        const logGate = new Promise<void>(resolve => {releaseLog = resolve;});
        const innerReadLog = h.ports.readLog;
        h.ports.readLog = async () => {
            if (!logBlocked) {
                logBlocked = true;
                await logGate;
            }
            return innerReadLog();
        };
        const engine = createWordSourceSync(h.ports);
        const a = engine.runSync('test');
        await vi.waitFor(() => {expect(logBlocked).toBe(true);});
        // A 的 401 已落盘，日志读到一半挂起；此时切令牌并让 B 同步成功。
        expect(parseWordSourceStateRecord(h.state.value)).toMatchObject({lastErrorCode: 'auth', lastRequestStartedAt: 0});
        token = 'tok-b';
        const b = engine.runSync('test');
        await expect(b).resolves.toEqual({kind: 'ok', wordCount: 1});
        releaseLog();
        await expect(a).resolves.toEqual({kind: 'failed', errorCode: 'auth', status: 401});
        // 恢复 A 只补日志，绝不把 B 的验证与词表改回旧令牌。
        const state = parseWordSourceStateRecord(h.state.value);
        expect(state).toMatchObject({verifiedHost: ORIGIN, tokenFingerprint: fingerprintToken('tok-b'), lastErrorCode: undefined});
        expect(h.cache.value).toMatchObject({fetchedAt: BASE_TIME, words: {pear: 2}});
    });

    it('日志读取失败：成功照常落盘并广播，锁照常释放，不拿单条日志覆盖既有历史', async () => {
        const warn = vi.fn((_message: string) => undefined);
        const h = makeHarness({readLog: async () => {throw new Error('log token=tok-secret https://internal.example');}, warn});
        h.state.value = verified();
        h.log.value = [{time: 1, source: 'auto', ok: true, durationMs: 1}];
        h.fetch.mockImplementation(async () => jsonResponse(grouped({apple: 1})));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 1});
        expect(h.cache.value).toMatchObject({words: {apple: 1}});
        expect(h.broadcast).toHaveBeenCalledTimes(1);
        expect(parseWordSourceStateRecord(h.state.value).lastRequestStartedAt).toBe(0);
        expect(warn).toHaveBeenCalled();
        expect(h.log.value).toEqual([{time: 1, source: 'auto', ok: true, durationMs: 1}]);
        // 告警只记录错误类型：错误消息里的令牌与地址绝不能出现。
        const logged = warn.mock.calls.flat().map(String).join(' ');
        expect(logged).toContain('Error');
        expect(logged).not.toContain('tok-secret');
        expect(logged).not.toContain('internal.example');
    });

    it('日志写入失败：成功照常落盘并广播，锁照常释放', async () => {
        const warn = vi.fn((_message: string) => undefined);
        const h = makeHarness({writeLog: async () => {throw new Error('log write failed');}, warn});
        h.state.value = verified();
        h.fetch.mockImplementation(async () => jsonResponse(grouped({apple: 1})));
        await expect(createWordSourceSync(h.ports).runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 1});
        expect(h.cache.value).toMatchObject({words: {apple: 1}});
        expect(h.broadcast).toHaveBeenCalledTimes(1);
        const state = parseWordSourceStateRecord(h.state.value);
        expect(state).toMatchObject({lastSuccessAt: BASE_TIME, lastRequestStartedAt: 0, verifiedHost: ORIGIN});
        expect(warn).toHaveBeenCalled();
    });
});

describe('单飞生命周期与收尾隔离', () => {
    it.each([
        ['日志读取', 'readLog'],
        ['日志写入', 'writeLog'],
        ['广播', 'broadcastChanged'],
    ] as const)('旧请求的%s被挂起时切回原配置：单飞已释放，第三次调用重新取数并处理 401', async (_label, pausePort) => {
        let token = TOKEN;
        const h = makeHarness({token: async () => token});
        h.state.value = verified();
        // A 成功（apple）→ B 成功（pear）→ 第三次（A）预设 401。
        let fetchCall = 0;
        h.fetch.mockImplementation(async () => {
            fetchCall += 1;
            if (fetchCall === 3) return jsonResponse('denied', 401);
            return jsonResponse(grouped(fetchCall === 1 ? {apple: 1} : {pear: 2}));
        });
        // 只挂起 A 的第一次收尾调用，B 与第三次的收尾正常完成。
        let blocked = false;
        let releaseFinish!: () => void;
        const finishGate = new Promise<void>(resolve => {releaseFinish = resolve;});
        if (pausePort === 'readLog') {
            const inner = h.ports.readLog;
            h.ports.readLog = async () => {
                if (!blocked) {blocked = true; await finishGate;}
                return inner();
            };
        } else if (pausePort === 'writeLog') {
            const inner = h.ports.writeLog;
            h.ports.writeLog = async entries => {
                if (!blocked) {blocked = true; await finishGate;}
                return inner(entries);
            };
        } else {
            const inner = h.ports.broadcastChanged;
            h.ports.broadcastChanged = async () => {
                if (!blocked) {blocked = true; await finishGate;}
                return inner();
            };
        }
        const engine = createWordSourceSync(h.ports);
        const first = engine.runSync('test');
        await vi.waitFor(() => {expect(blocked).toBe(true);});
        // A 的状态已经结算：词表与验证属于 A、锁已释放，单飞资格不再被日志/广播占用。
        expect(h.cache.value).toMatchObject({words: {apple: 1}});
        expect(parseWordSourceStateRecord(h.state.value)).toMatchObject({tokenFingerprint: fingerprintToken(TOKEN), lastRequestStartedAt: 0});
        expect(engine.inFlightBusy()).toBe(false);
        // B 成功写入自己的词表与验证，再切回 A。
        token = 'tok-b';
        await expect(engine.runSync('test')).resolves.toEqual({kind: 'ok', wordCount: 1});
        token = TOKEN;
        const third = engine.runSync('test');
        try {
            // 第三次必须真的发起请求，而不是复用 A 还挂在收尾阶段的旧成功结果。
            await vi.waitFor(() => {expect(h.fetch).toHaveBeenCalledTimes(3);});
        } finally {
            releaseFinish();
        }
        await expect(third).resolves.toEqual({kind: 'failed', errorCode: 'auth', status: 401});
        await expect(first).resolves.toEqual({kind: 'ok', wordCount: 1});
        // 401 已按当前配置 A 落盘；旧 A 的收尾只补日志/广播，不改写已结算状态。
        expect(parseWordSourceStateRecord(h.state.value)).toMatchObject({
            lastErrorCode: 'auth', lastErrorStatus: 401, lastRequestStartedAt: 0, lastRequestRunId: '',
        });
        expect(h.cache.value).toMatchObject({words: {pear: 2}});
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

    it('在途锁身份字段按严格字符串保留，垃圾值逐项丢弃', () => {
        expect(parseWordSourceStateRecord({
            lastRequestHost: ORIGIN, lastRequestTokenFingerprint: 'deadbeef',
        })).toMatchObject({lastRequestHost: ORIGIN, lastRequestTokenFingerprint: 'deadbeef'});
        const junk = parseWordSourceStateRecord({lastRequestHost: 7, lastRequestTokenFingerprint: {hash: 'x'}});
        expect(junk.lastRequestHost).toBeUndefined();
        expect(junk.lastRequestTokenFingerprint).toBeUndefined();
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

describe('property: 词源同步配置身份与迟到的成功响应', () => {
    it('落盘锁仅在 host 与令牌指纹同时匹配当前配置时才阻止新请求', async () => {
        await forAll('落盘锁配置身份', {
            seed: 0x10C4,
            runs: 40,
            make: random => ({
                token: random.pick([TOKEN, 'tok-other']),
                apiUrl: random.pick([ORIGIN, 'https://other.example']),
                lockHost: random.pick([undefined, ORIGIN, 'https://other.example', 'https://third.example']),
                lockFingerprint: random.pick([
                    undefined, fingerprintToken(TOKEN), fingerprintToken('tok-other'), 'junk-fingerprint',
                ]),
            }),
            format: value => JSON.stringify(value),
        }, async ({token, apiUrl, lockHost, lockFingerprint}) => {
            const h = makeHarness({token: async () => token, settings: async () => ({enabled: true, apiUrl})});
            h.now.value = BASE_TIME;
            h.state.value = {
                ...emptyWordSourceState(), lastRequestStartedAt: BASE_TIME, lastRequestRunId: 'run-other',
                ...(lockHost === undefined ? {} : {lastRequestHost: lockHost}),
                ...(lockFingerprint === undefined ? {} : {lastRequestTokenFingerprint: lockFingerprint}),
            };
            h.fetch.mockImplementation(async () => jsonResponse(grouped({pear: 2})));
            const sameConfig = lockHost === undefined
                || (lockHost === apiUrl && lockFingerprint === fingerprintToken(token));
            const result = await createWordSourceSync(h.ports).runSync('test');
            expect(result).toEqual(sameConfig ? {kind: 'skipped', reason: 'in-flight'} : {kind: 'ok', wordCount: 1});
            expect(h.fetch).toHaveBeenCalledTimes(sameConfig ? 0 : 1);
        });
    });

    it('在途换令牌、换地址或关闭总开关后，迟到的成功一律不写缓存也不广播', async () => {
        await forAll('迟到成功响应作废', {
            seed: 0x57A1E,
            runs: 12,
            make: random => random.pick(['token', 'host', 'disabled'] as const),
        }, async change => {
            let token = TOKEN;
            let apiUrl = ORIGIN;
            let enabled = true;
            const h = makeHarness({
                token: async () => token,
                settings: async () => ({enabled, apiUrl}),
            });
            h.state.value = verified();
            let release!: (response: Response) => void;
            h.fetch.mockImplementation(async () => new Promise<Response>(resolve => {release = resolve;}));
            const pending = createWordSourceSync(h.ports).runSync('manual');
            await vi.waitFor(() => {
                expect(parseWordSourceStateRecord(h.state.value).lastRequestRunId).toBe('run-0');
            });
            if (change === 'token') token = 'tok-rotated';
            if (change === 'host') apiUrl = 'https://other.example';
            if (change === 'disabled') enabled = false;
            release(jsonResponse(grouped({apple: 1})));
            const outcome = await pending;
            expect(outcome).toEqual(change === 'disabled'
                ? {kind: 'skipped', reason: 'disabled'}
                : {kind: 'skipped', reason: 'host-unverified'});
            expect(h.cache.value).toBeUndefined();
            expect(h.broadcast).not.toHaveBeenCalled();
        });
    });
});

describe('property: 429 冷却窗口的持久化结果', () => {
    it('任意 Retry-After 头值都按缺省 30 分钟并夹取到 [60s, 24h]，与结果 nextAt 完全一致', async () => {
        await forAll('429 冷却边界', {
            seed: 0x429,
            runs: 40,
            make: random => ({
                header: random.pick([
                    null, '', '0', '-5', 'abc', 'NaN', 'Infinity', '0.1', '59', '60', '61', '120',
                    '3600', '86400', '86401', '99999999', random.int(0, 100_000).toString(),
                ]),
                offset: random.pick([0, 1, 1_000, 123_456]),
            }),
            format: value => JSON.stringify(value),
        }, async ({header, offset}) => {
            const h = makeHarness();
            h.now.value = BASE_TIME + offset;
            h.state.value = verified();
            h.fetch.mockImplementation(async () => jsonResponse('slow down', 429,
                header === null ? {} : {'Retry-After': header}));
            const outcome = await createWordSourceSync(h.ports).runSync('manual');
            expect(outcome).toMatchObject({kind: 'failed', errorCode: 'rate-limit', status: 429});
            const seconds = header === null ? NaN : Number(header);
            const expectedMs = Number.isFinite(seconds) && seconds > 0
                ? Math.min(Math.max(seconds * 1000, 60_000), 24 * 60 * 60 * 1000)
                : 30 * 60 * 1000;
            const state = parseWordSourceStateRecord(h.state.value);
            expect(state.cooldownUntil).toBe(BASE_TIME + offset + expectedMs);
            expect((outcome as {nextAt?: number}).nextAt).toBe(state.cooldownUntil);
            // 冷却只阻止自动路径；没有残留锁或冷却到点后的边界由纯函数再次验证。
            expect(state.lastErrorCode).toBe('rate-limit');
            expect(state.lastRequestStartedAt).toBe(0);
        });
    });
});
