/**
 * @file tests/wordSourceConfig.test.ts
 * 文件职责：验证生词高亮（词源同步）配置域规则：apiUrl/颜色归一化、默认值、配置差异可读名称与导出脱敏。
 * 主要内容：apiUrl 仅接受 https origin（拒绝子路径、查询、fragment、userinfo、控制字符与一切 http，含本机回环）；
 * 颜色仅接受 #rrggbb 字面量；遗留开发期回环配置在归一化时被丢弃；
 * 缺省按规格默认（fuzzy/no 开、pass/mastered 关）；diff 与云同步使用可读名称；导出不携带 token 凭据。
 * 模块边界：执行真实配置领域模块，不读写浏览器存储、不调用翻译供应商或 UI。
 */
import {describe, expect, it} from 'vitest';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {
    normalizeWordSourceApiUrl,
    normalizeWordSourceColor,
    WORD_SOURCE_DEFAULT_COLORS,
    WORD_SOURCE_STATES,
    WORD_SOURCE_SYNC_PATH,
} from '@/src/core/config/wordSource';
import {configDiffFieldLabel} from '@/src/core/config/diff';
import {sanitizeConfigCredentials} from '@/src/core/config/credentials';
import {prepareConfigForExport, prepareConfigForImport} from '@/src/core/config/transfer';

describe('词源 apiUrl 归一化', () => {
    it('接受 https origin（含端口与尾斜杠），归一化为 origin', () => {
        expect(normalizeWordSourceApiUrl('https://word-source.example:9443')).toBe('https://word-source.example:9443');
        expect(normalizeWordSourceApiUrl('https://word-source.example:9443/')).toBe('https://word-source.example:9443');
        expect(normalizeWordSourceApiUrl('  https://word.example.com  ')).toBe('https://word.example.com');
        expect(normalizeWordSourceApiUrl('HTTPS://WORD.EXAMPLE.COM')).toBe('https://word.example.com');
    });

    it('一律拒绝 http：本机回环（localhost/IPv4/IPv6）、私网与公网都不放行', () => {
        // 开发期回环例外已移除：这些地址此前曾被放行，现在必须全部归一化为空，杜绝遗留配置发起请求。
        expect(normalizeWordSourceApiUrl('http://127.0.0.1:8801')).toBe('');
        expect(normalizeWordSourceApiUrl('http://localhost:8801/')).toBe('');
        expect(normalizeWordSourceApiUrl('http://[::1]:8801')).toBe('');
        expect(normalizeWordSourceApiUrl('http://192.168.1.10:8801')).toBe('');
        expect(normalizeWordSourceApiUrl('http://example.com')).toBe('');
        expect(normalizeWordSourceApiUrl('http://127.0.0.1:8801/api/sync/words')).toBe('');
        expect(normalizeWordSourceApiUrl('HTTP://LOCALHOST:8801')).toBe('');
    });

    it.each([
        ['http://word-source.example:9443'],
        ['ftp://word-source.example'],
        ['https://word-source.example/api/sync/words'],
        ['https://word-source.example/?limit=1'],
        ['https://word-source.example/#fragment'],
        ['https://user:pass@word-source.example'],
        ['https://word-source.example:9443\n/api'],
        ['https://word-source.example\u0000'],
        ['javascript:alert(1)'],
        ['https://'],
        [''],
        ['   '],
        ['not a url'],
        [`https://${'a'.repeat(2100)}`],
        [undefined],
        [null],
        [42],
        [{}],
    ])('拒绝非法 apiUrl：%s', (input) => {
        expect(normalizeWordSourceApiUrl(input)).toBe('');
    });
});

describe('词源颜色归一化', () => {
    it('接受 #rrggbb 字面量并统一小写', () => {
        expect(normalizeWordSourceColor('#22C55E', '#000000')).toBe('#22c55e');
        expect(normalizeWordSourceColor('#eab308', '#000000')).toBe('#eab308');
        expect(normalizeWordSourceColor('#ABCDEF', '#000000')).toBe('#abcdef');
    });

    it.each([
        ['#fff'],
        ['#22c55'],
        ['#22c55ee'],
        ['#22 55 08'],
        ['rgb(34, 197, 94)'],
        ['22c55e'],
        [''],
        ['#22c55e; } body { background: red }'],
        ['#${__proto__}'],
        [undefined],
        [null],
        [{}],
        [16711680],
    ])('非法颜色回退默认：%s', (input) => {
        expect(normalizeWordSourceColor(input, WORD_SOURCE_DEFAULT_COLORS.no)).toBe(WORD_SOURCE_DEFAULT_COLORS.no);
    });

    it('四状态常量与默认颜色齐全', () => {
        expect(WORD_SOURCE_STATES).toEqual(['pass', 'fuzzy', 'no', 'mastered']);
        expect(WORD_SOURCE_DEFAULT_COLORS).toEqual({pass: '#22c55e', fuzzy: '#eab308', no: '#ef4444', mastered: '#9ca3af'});
        expect(WORD_SOURCE_SYNC_PATH).toBe('/api/sync/words');
    });
});

describe('词源配置默认值与归一化集成', () => {
    it('新旧配置默认：总开关与 pass/mastered 关、fuzzy/no 开，颜色取默认，apiUrl 为空', () => {
        for (const config of [new Config(), normalizeConfig({}), normalizeConfig(null)]) {
            expect(config).toMatchObject({
                wordSourceHighlightEnabled: false,
                wordSourceApiUrl: '',
                wordSourceStatePassEnabled: false,
                wordSourceStateFuzzyEnabled: true,
                wordSourceStateNoEnabled: true,
                wordSourceStateMasteredEnabled: false,
                wordSourceStatePassColor: WORD_SOURCE_DEFAULT_COLORS.pass,
                wordSourceStateFuzzyColor: WORD_SOURCE_DEFAULT_COLORS.fuzzy,
                wordSourceStateNoColor: WORD_SOURCE_DEFAULT_COLORS.no,
                wordSourceStateMasteredColor: WORD_SOURCE_DEFAULT_COLORS.mastered,
            });
        }
    });

    it('合法值保留，非法值回默认', () => {
        const valid = normalizeConfig({...new Config(), wordSourceApiUrl: 'https://word-source.example:9443', wordSourceStateNoColor: '#ABC123'});
        expect(valid).toMatchObject({wordSourceApiUrl: 'https://word-source.example:9443', wordSourceStateNoColor: '#abc123'});
        const junk = normalizeConfig({...new Config(), wordSourceApiUrl: 'http://host/path', wordSourceStateNoColor: 'rgb(0,0,0)', wordSourceStateFuzzyEnabled: 'yes'});
        expect(junk).toMatchObject({wordSourceApiUrl: '', wordSourceStateNoColor: WORD_SOURCE_DEFAULT_COLORS.no, wordSourceStateFuzzyEnabled: true});
    });

    it('遗留开发期回环配置：http 地址归一化为空、已退役开关键被丢弃，不再分叉存储语义', () => {
        const legacy = normalizeConfig({...new Config(),
            wordSourceApiUrl: 'http://127.0.0.1:8801',
            wordSourceDevAllowLoopback: true,
        } as unknown as Partial<Config>);
        expect(legacy).toMatchObject({wordSourceApiUrl: ''});
        expect((legacy as unknown as Record<string, unknown>).wordSourceDevAllowLoopback).toBeUndefined();
        expect(JSON.stringify(legacy)).not.toContain('wordSourceDevAllowLoopback');
    });

    it('五个布尔字段垃圾值全部回默认', () => {
        const junk = normalizeConfig({...new Config(),
            wordSourceHighlightEnabled: 'yes',
            wordSourceStatePassEnabled: 'on',
            wordSourceStateFuzzyEnabled: 0,
            wordSourceStateNoEnabled: null,
            wordSourceStateMasteredEnabled: {},
        } as unknown as Partial<Config>);
        expect(junk).toMatchObject({
            wordSourceHighlightEnabled: false,
            wordSourceStatePassEnabled: false,
            wordSourceStateFuzzyEnabled: true,
            wordSourceStateNoEnabled: true,
            wordSourceStateMasteredEnabled: false,
        });
    });

    it('导入导出往返保留词源配置', () => {
        const custom = normalizeConfig({...new Config(), wordSourceHighlightEnabled: true, wordSourceApiUrl: 'https://word-source.example:9443', wordSourceStateNoColor: '#ff0000'});
        const exported = prepareConfigForExport(custom);
        expect(prepareConfigForImport(exported, new Config())).toMatchObject({
            wordSourceHighlightEnabled: true,
            wordSourceApiUrl: 'https://word-source.example:9443',
            wordSourceStateNoColor: '#ff0000',
        });
    });

    it('完整备份保留 token（本机备份语义），公开/云面脱敏剥离 token', () => {
        const config = normalizeConfig({...new Config(), token: {'wordSource': 'tok-secret-for-test'}});
        const exported = prepareConfigForExport(config);
        expect(exported.token).toEqual({'wordSource': 'tok-secret-for-test'});
        const sanitized = sanitizeConfigCredentials(config);
        expect(sanitized.token).toBeUndefined();
        expect(JSON.stringify(sanitized)).not.toContain('tok-secret-for-test');
    });

    it('配置差异与云同步使用可读名称；退役的开发期开关不再有可见标签', () => {
        expect(configDiffFieldLabel('wordSourceHighlightEnabled')).toBe('生词高亮（词源同步）');
        expect(configDiffFieldLabel('wordSourceApiUrl')).toBe('词源服务地址');
        expect(configDiffFieldLabel('wordSourceStateNoColor')).toBe('词源 no 颜色');
        expect(configDiffFieldLabel('wordSourceDevAllowLoopback')).toBeUndefined();
    });
});
