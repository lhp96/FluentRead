/**
 * @file tests/properties/wordSourceConfig.properties.test.ts
 * 文件职责：用属性测试固定词源地址仅 HTTPS、颜色白名单、响应整体拒绝、缓存形状与自动同步决策的回归边界。
 * 主要内容：随机拼装 URL/端口/路径/userinfo/控制字符并校验规范化输出与幂等；随机颜色校验只产出安全十六进制；
 * 随机合法词表与局部破坏词表校验响应会整体拒绝；随机时间/状态/缓存验证 20h、冷却、401 与在途锁门。
 * 模块边界：只调用 core config 与 wordSource 的纯函数，不访问网络、storage 或浏览器 API。
 */
import {describe, expect, it} from 'vitest';
import {normalizeWordSourceApiUrl, normalizeWordSourceColor} from '@/src/core/config/wordSource';
import {
    fingerprintToken,
    shouldAutoSync,
    validateWordSourceResponse,
    WordSourceValidationError,
    WORD_SOURCE_AUTO_SYNC_INTERVAL_MS,
    WORD_SOURCE_LOCK_WINDOW_MS,
} from '@/src/features/wordSource/syncEngine';
import {
    appendWordSourceLogEntry, emptyWordSourceState, parseWordSourceCacheRecord, WORD_SOURCE_LOG_MAX_ENTRIES,
    type WordSourceCacheRecord,
} from '@/src/features/wordSource/cacheModel';
import {forAll} from '../helpers/property';

function normalizedOracle(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2048) return '';
    if (/[\u0000-\u0020\u007f]/.test(trimmed)) return '';
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) return '';
        if (parsed.pathname !== '' && parsed.pathname !== '/') return '';
        return parsed.origin;
    } catch {
        return '';
    }
}

describe('property: 词源 apiUrl 与颜色白名单', () => {
    it('任何 URL 输入的规范化结果要么为空，要么是安全、幂等的 HTTPS origin', async () => {
        await forAll('HTTPS origin 规范化', {
            seed: 0xA91A,
            runs: 200,
            make: random => {
                const scheme = random.pick(['https://', 'http://', 'ftp://', '', 'HTTPS://', 'https://', 'https://']);
                const userinfo = random.bool(0.2) ? random.pick(['user:pass@', 'u@', '@']) : '';
                const host = random.pick(['word-source.example', 'example.com', 'localhost', '127.0.0.1', '[::1]', '例子.测试', 'bad host']);
                const port = random.pick(['', ':9443', ':443', ':0', ':65536', ':x']);
                const path = random.pick(['', '/', '/api', '/api/', '/a b']);
                const tail = random.pick(['', '?v=1', '#hash', '/?x#y']);
                let raw = `${scheme}${userinfo}${host}${port}${path}${tail}`;
                if (random.bool(0.12)) raw = `${random.pick([' ', '\t', '\n'])}${raw}${random.pick(['', ' '])}`;
                if (random.bool(0.08)) raw = raw.replace('https://', 'https://\t').replace('example', 'exa\nmple');
                return raw;
            },
            format: value => JSON.stringify(value),
        }, raw => {
            const normalized = normalizeWordSourceApiUrl(raw);
            expect(normalized, JSON.stringify(raw)).toBe(normalizedOracle(raw));
            expect(normalized === '' || normalized.startsWith('https://')).toBe(true);
            expect(normalizeWordSourceApiUrl(normalized)).toBe(normalized);
            if (normalized) {
                const parsed = new URL(normalized);
                expect(parsed.protocol).toBe('https:');
                expect(parsed.username).toBe('');
                expect(parsed.password).toBe('');
                expect(parsed.search).toBe('');
                expect(parsed.hash).toBe('');
            }
        });
    });

    it('任意颜色输入只保留 #rrggbb 并在合法时统一小写，非法一律回默认且幂等', async () => {
        const fallback = '#a0b1c2';
        await forAll('颜色白名单', {
            seed: 0xC010,
            runs: 120,
            make: random => random.string('#0123456789abcdefABCDEFxyz ;:{}<>-', 0, 16),
        }, raw => {
            const output = normalizeWordSourceColor(raw, fallback);
            expect(output).toMatch(/^#[0-9a-f]{6}$/);
            expect(output).toBe(/^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : fallback);
            expect(normalizeWordSourceColor(output, fallback)).toBe(output);
        });
    });
});

describe('property: 词源响应整体拒绝与缓存形状', () => {
    it('合法分组响应还原全部名字且重复名字采用最先出现的状态', async () => {
        await forAll('合法响应映射', {
            seed: 0xDA7A,
            runs: 80,
            make: random => {
                const names = Array.from({length: random.int(0, 8)}, (_, index) => `word-${index}`);
                const groups: Record<string, string[]> = {0: [], 1: [], 2: [], 3: []};
                for (const name of names) groups[String(random.int(0, 3))]!.push(name);
                if (names.length && random.bool(0.5)) groups[String(random.int(0, 3))]!.push(random.pick(names));
                return groups;
            },
            format: value => JSON.stringify(value),
        }, groups => {
            const words = validateWordSourceResponse({words: groups});
            const expected = new Map<string, number>();
            for (const state of ['0', '1', '2', '3']) {
                for (const name of groups[state]!) if (!expected.has(name)) expected.set(name, Number(state));
            }
            expect([...words]).toEqual([...expected]);
            expect(words.size).toBe(new Set(groups[0]!.concat(groups[1]!, groups[2]!, groups[3]!)).size);
        });
    });

    it('任一组任一名字被破坏都会整份拒绝，而不是静默丢掉这一项', async () => {
        const badNames = ['', '__proto__', 'constructor', 'prototype', 'x'.repeat(121), 42, null];
        await forAll('严格响应整体拒绝', {
            seed: 0xBADDE,
            runs: 80,
            make: random => {
                const groups: Record<string, unknown[]> = {0: ['apple'], 1: ['pear'], 2: [], 3: ['dog']};
                const key = random.pick(['0', '1', '2', '3']);
                const before = [...groups[key]!];
                groups[key]!.push(random.pick(badNames) as unknown);
                return {groups, key, before};
            },
            format: value => JSON.stringify({key: value.key, before: value.before, after: value.groups[value.key]}),
        }, ({groups}) => {
            expect(() => validateWordSourceResponse({words: groups})).toThrow(WordSourceValidationError);
        });
    });

    it('错误顶层形状/缺组/多字段/超限统一抛验证错误', async () => {
        const payloads = [
            null, [], 'x', 3, {}, {words: []}, {words: null}, {words: {}},
            {words: {0: [], 1: [], 2: []}}, {words: {0: [], 1: [], 2: [], 3: [], 4: []}},
            {words: {0: [], 1: [], 2: [], 3: []}, extra: true},
            {words: {0: 'x', 1: [], 2: [], 3: []}},
            {words: {0: [], 1: [], 2: [], 3: []}, states: []},
        ];
        for (const payload of payloads) {
            expect(() => validateWordSourceResponse(payload), JSON.stringify(payload)).toThrow(WordSourceValidationError);
        }
    });

    it('缓存记录只接受有限非负时间与 0–3 状态，切断坏值不会读成半份有效缓存', async () => {
        await forAll('缓存解析边界', {
            seed: 0xCAE4E,
            runs: 80,
            make: random => {
                const good = random.bool(0.7);
                const fetchedAt = good ? random.int(0, Number.MAX_SAFE_INTEGER) : random.pick([-1, NaN, Infinity, '1', null]);
                const state = good && random.bool(0.8) ? random.int(0, 3) : random.pick([-1, 4, NaN, 1.5, '1', null]);
                return {fetchedAt, words: {apple: state}, good: good && random.bool(0.8)};
            },
            format: value => JSON.stringify(value),
        }, ({fetchedAt, words}) => {
            const input = {fetchedAt, words};
            const parsed = parseWordSourceCacheRecord(input);
            const validTime = typeof fetchedAt === 'number' && Number.isInteger(fetchedAt) && fetchedAt >= 0
                && Number.isFinite(fetchedAt);
            const apple: unknown = words.apple;
            const validState = typeof apple === 'number' && Number.isInteger(apple) && apple >= 0 && apple <= 3;
            expect(parsed === null).toBe(!(validTime && validState));
            if (parsed) expect(parsed).toEqual(input);
        });
    });

    it('日志追加始终按旧→新顺序且截到最后 100 条', async () => {
        await forAll('日志环形上限', {
            seed: 0x105,
            runs: 40,
            make: random => Array.from({length: random.int(0, 130)}, (_, index) => ({
                time: index, source: 'auto' as const, ok: true, durationMs: 1,
            })),
        }, entries => {
            let logs: unknown = [];
            for (const entry of entries) logs = appendWordSourceLogEntry(logs, entry);
            const result = logs as typeof entries;
            expect(result).toHaveLength(Math.min(entries.length, WORD_SOURCE_LOG_MAX_ENTRIES));
            expect(result).toEqual(entries.slice(-WORD_SOURCE_LOG_MAX_ENTRIES));
            expect(appendWordSourceLogEntry({invalid: true}, entries[0] ?? {time: 0, source: 'auto', ok: true, durationMs: 0}))
                .toHaveLength(1);
        });
    });
});

describe('property: 自动同步阈值与静止门的判定', () => {
    it('所有布尔条件都满足且缓存为空或满 20h 时才允许自动同步', async () => {
        const ORIGIN = 'https://word-source.example:9443';
        await forAll('shouldAutoSync 条件', {
            seed: 0x20A,
            runs: 160,
            make: random => {
                const age = random.pick([0, 1, WORD_SOURCE_AUTO_SYNC_INTERVAL_MS - 1, WORD_SOURCE_AUTO_SYNC_INTERVAL_MS, WORD_SOURCE_AUTO_SYNC_INTERVAL_MS + 1,
                    WORD_SOURCE_LOCK_WINDOW_MS - 1, WORD_SOURCE_LOCK_WINDOW_MS, WORD_SOURCE_LOCK_WINDOW_MS + 1]);
                const hasWords = random.bool(0.4);
                const state = emptyWordSourceState();
                state.verifiedHost = random.bool(0.8) ? ORIGIN : 'https://other.example';
                state.lastSuccessAt = 1_000_000;
                state.lastManualAt = 1_000_000;
                state.lastRequestStartedAt = random.bool(0.3) ? 1_000_000 - age : 0;
                if (random.bool(0.25)) state.lastErrorCode = random.pick(['auth', 'rate-limit', 'network', 'timeout']);
                if (random.bool(0.3)) state.cooldownUntil = 1_000_000 + random.pick([-1, 0, 1, 60_000]);
                const cache: WordSourceCacheRecord | null = hasWords
                    ? {fetchedAt: 1_000_000 - age, words: {apple: 1}}
                    : random.bool(0.5) ? null : {fetchedAt: 1_000_000, words: {}};
                return {
                    state,
                    settings: {enabled: random.bool(0.8), apiUrl: random.pick([ORIGIN, 'http://word-source.example:9443', ''])} as const,
                    cache,
                    hasToken: random.bool(0.85), inFlight: random.bool(0.15), now: 1_000_000,
                    age,
                };
            },
            format: value => JSON.stringify({...value, state: value.state, age: value.age}),
        }, ({state, settings, cache, hasToken, inFlight, now}) => {
            const origin = normalizeWordSourceApiUrl(settings.apiUrl);
            const cacheEmpty = !cache || Object.keys(cache.words).length === 0;
            const locked = state.lastRequestStartedAt > 0 && now - state.lastRequestStartedAt < WORD_SOURCE_LOCK_WINDOW_MS;
            const cooled = state.cooldownUntil !== undefined && state.cooldownUntil > now;
            const eligible = settings.enabled && Boolean(origin) && hasToken && Boolean(origin) && state.verifiedHost === origin
                && state.lastErrorCode !== 'auth' && !cooled && !inFlight && !locked
                && (cacheEmpty || now - cache.fetchedAt >= WORD_SOURCE_AUTO_SYNC_INTERVAL_MS);
            expect(shouldAutoSync({state, settings, cache, hasToken, inFlight, now})).toBe(eligible);
        });
    });

    it('令牌指纹对同一令牌稳定、对插入不同字符的令牌改变且不包含明文', async () => {
        await forAll('token fingerprint', {
            seed: 0xF1A6,
            runs: 40,
            make: random => {
                const token = `tok-${random.string('abcXYZ019_.', 8, 40)}`;
                return {token, altered: token + random.pick(['x', ' ', '-']), other: random.string('abcXYZ019-_.', 1, 40)};
            },
            format: value => JSON.stringify(value),
        }, ({token, altered, other}) => {
            const fingerprint = fingerprintToken(token);
            expect(fingerprint).toBe(fingerprintToken(token));
            expect(fingerprint).not.toContain(token);
            expect(fingerprint.length).toBeGreaterThan(0);
            if (token !== altered) expect(fingerprintToken(altered)).not.toBe(fingerprint);
            if (token !== other) expect(fingerprintToken(other)).not.toBe(fingerprint);
        });
    });
});
