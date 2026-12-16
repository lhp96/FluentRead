/**
 * @file tests/wordSourceMessages.test.ts
 * 文件职责：验证词源面板文案聚合器的语言归一、回退、占位符替换与八语言资源一致性。
 * 主要内容：八种界面语言各自返回独立目录、未知语言回退简体中文、无参数时原样返回模板、
 * 已知占位符被替换而缺失参数保留原样；新增八套目录键集合与占位符集合必须完全一致，
 * 且开发期文案（回环放行）不得回归，保证面板与设置项标签不因缺文案而空白。
 * 模块边界：只验证聚合器纯函数与静态资源契约；运行态渲染由 tests/wordSourceSettings.test.ts 覆盖。
 */
import {describe, expect, it} from 'vitest';
import {getWordSourceMessage, getWordSourceMessages, wordSourceMessages} from '@/src/core/i18n/messages/wordSourceMessages';

const LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'] as const;

function placeholders(template: string): string[] {
    return [...new Set([...template.matchAll(/\{([a-zA-Z0-9_]+)\}/gu)].map(match => match[1] as string))].sort();
}

describe('词源文案聚合', () => {
    it.each(LOCALES)('%s 返回独立且非空的面板目录', (locale) => {
        const catalog = getWordSourceMessages(locale);
        expect(catalog['wordSource.setting']).toBeTypeOf('string');
        expect(catalog['wordSource.setting'].length).toBeGreaterThan(0);
        expect(catalog['wordSource.panel.master']).toBeTypeOf('string');
    });

    it('八种语言的目录对象互不相同，未登记语言回退简体中文', () => {
        const catalogs = LOCALES.map(locale => getWordSourceMessages(locale));
        expect(new Set(catalogs).size).toBe(LOCALES.length);
        expect(getWordSourceMessages('xx-XX')).toBe(getWordSourceMessages('zh-CN'));
        expect(getWordSourceMessages(undefined)).toBe(getWordSourceMessages('zh-CN'));
    });

    it('不同语言的同一条文案确实不同，避免英文占位', () => {
        const chinese = getWordSourceMessages('zh-CN')['wordSource.setting'];
        const english = getWordSourceMessages('en-US')['wordSource.setting'];
        const japanese = getWordSourceMessages('ja-JP')['wordSource.setting'];
        expect(new Set([chinese, english, japanese]).size).toBe(3);
    });

    it('八套目录键集合与占位符集合完全一致，缺一条即失败', () => {
        const base = wordSourceMessages['zh-CN'];
        const keys = Object.keys(base).sort();
        for (const locale of LOCALES) {
            const catalog = wordSourceMessages[locale];
            expect(Object.keys(catalog).sort(), `${locale} 键集合`).toEqual(keys);
            for (const key of keys) {
                expect(placeholders(catalog[key as keyof typeof catalog]), `${locale}: ${key}`)
                    .toEqual(placeholders(base[key as keyof typeof base]));
            }
        }
    });

    it('面板必备文案齐全：摘要、四状态、连接状态、日志列与失败原因', () => {
        const catalog = getWordSourceMessages('zh-CN');
        for (const key of [
            'wordSource.panel.title', 'wordSource.panel.summary', 'wordSource.panel.summaryTime',
            'wordSource.panel.summaryEmpty', 'wordSource.panel.lastError',
            'wordSource.state.pass', 'wordSource.state.fuzzy', 'wordSource.state.no', 'wordSource.state.mastered',
            'wordSource.panel.connTitle', 'wordSource.panel.connUnconfigured', 'wordSource.panel.connVerified', 'wordSource.panel.connPending',
            'wordSource.panel.logColumnTime', 'wordSource.panel.logColumnSource', 'wordSource.panel.logColumnResult',
            'wordSource.panel.logColumnWords', 'wordSource.panel.logColumnDuration',
            'wordSource.reason.network', 'wordSource.reason.timeout', 'wordSource.reason.parse', 'wordSource.reason.validate',
            'wordSource.reason.quota', 'wordSource.reason.auth', 'wordSource.reason.rateLimit', 'wordSource.reason.unknown',
        ] as const) {
            expect(catalog[key], key).toBeTypeOf('string');
            expect(catalog[key].length, key).toBeGreaterThan(0);
        }
    });

    it('开发期回环放行文案已从八套目录移除，防止重新引入 http 调试开关', () => {
        for (const locale of LOCALES) {
            const keys = Object.keys(wordSourceMessages[locale]);
            expect(keys.filter(key => /devLoopback/u.test(key))).toEqual([]);
            expect(Object.values(wordSourceMessages[locale]).join('\n')).not.toMatch(/127\.0\.0\.1|localhost/u);
        }
    });

    it('无参数原样返回模板，已知占位符替换、缺失参数保留、未知占位符不动', () => {
        expect(getWordSourceMessage('zh-CN', 'wordSource.panel.summaryTime')).toBe(
            getWordSourceMessages('zh-CN')['wordSource.panel.summaryTime'],
        );
        expect(getWordSourceMessage('en-US', 'wordSource.panel.lastError', {reason: 'Network error'}))
            .toBe(getWordSourceMessages('en-US')['wordSource.panel.lastError'].replace('{reason}', 'Network error'));
        expect(getWordSourceMessage('en-US', 'wordSource.panel.lastError', {})).toContain('{reason}');
        expect(getWordSourceMessage('en-US', 'wordSource.panel.lastError', {other: 1})).toContain('{reason}');
        expect(getWordSourceMessage('en-US', 'wordSource.panel.testOk', {count: 1978})).toContain('1978');
        expect(getWordSourceMessage('en-US', 'wordSource.panel.logMore', {count: 3})).toContain('3');
        expect(getWordSourceMessage('en-US', 'wordSource.panel.logCopyTitle', {scope: 'All', count: 7}))
            .toBe(getWordSourceMessages('en-US')['wordSource.panel.logCopyTitle'].replace('{scope}', 'All').replace('{count}', '7'));
    });
});
