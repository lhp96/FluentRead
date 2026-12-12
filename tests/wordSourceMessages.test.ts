/**
 * @file tests/wordSourceMessages.test.ts
 * 文件职责：验证词源面板文案聚合器的语言归一、回退与占位符替换语义。
 * 主要内容：八种界面语言各自返回独立目录、未知语言回退简体中文、无参数时原样返回模板、
 * 已知占位符被替换而缺失参数保留原样，保证面板与设置项标签不因缺文案而空白。
 * 模块边界：只验证聚合器纯函数；各语言 JSON 的键完整性由 i18n 契约测试负责。
 */
import {describe, expect, it} from 'vitest';
import {getWordSourceMessage, getWordSourceMessages} from '@/src/core/i18n/messages/wordSourceMessages';

const LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'] as const;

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

    it('无参数原样返回模板，已知占位符替换、缺失参数保留、未知占位符不动', () => {
        expect(getWordSourceMessage('zh-CN', 'wordSource.panel.lastSuccess')).toBe(
            getWordSourceMessages('zh-CN')['wordSource.panel.lastSuccess'],
        );
        expect(getWordSourceMessage('en-US', 'wordSource.panel.lastError', {code: 'auth'}))
            .toBe(getWordSourceMessages('en-US')['wordSource.panel.lastError'].replace('{code}', 'auth'));
        expect(getWordSourceMessage('en-US', 'wordSource.panel.lastError', {})).toContain('{code}');
        expect(getWordSourceMessage('en-US', 'wordSource.panel.lastError', {other: 1})).toContain('{code}');
        expect(getWordSourceMessage('en-US', 'wordSource.panel.testOk', {count: 1978})).toContain('1978');
    });
});
