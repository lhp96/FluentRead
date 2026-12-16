/**
 * @file tests/unknownEnglishSkip.test.ts
 * 覆盖网页翻译在目标/排除语言含英语时，unknown 含不超过 3 个汉字直接静默跳过、含超过 3 个汉字才交给单键重试的边界。
 */
import {describe, expect, it} from 'vitest';
import {identifyTextLanguage} from '@/src/core/language/identify';
import {
    shouldRetryUnknownChineseForTarget,
    shouldSkipTranslationForTarget,
    shouldSkipUnknownEnglishForTarget,
} from '@/src/core/language/detect';

describe('unknown 含不超过 3 个汉字静默跳过', () => {
    it.each([
        'Read more', 'Sign in', 'Settings', 'The quick brown fox jumps over the lazy dog.',
        'Our revenue grew by 12.5% year over year.', 'Python 3.12 was released in October 2023.',
        'Version 2.0 was released on 2026-08-25.', 'Read more →', 'Hello 👋', 'Read more…', 'It costs $19.99 per month.',
        'She ordered a crème brûlée and an espresso.', 'Read more cafe\u0301',
    ])('目标或排除语言含英语时，unknown 且无汉字的 %s 直接跳过且不要求重试', text => {
        expect(identifyTextLanguage(text).status).toBe('unknown');
        expect(shouldSkipUnknownEnglishForTarget(text, 'en', [])).toBe(true);
        expect(shouldSkipUnknownEnglishForTarget(text, 'en-US', ['fr'])).toBe(true);
        expect(shouldSkipUnknownEnglishForTarget(text, 'de', ['en'])).toBe(true);
        expect(shouldSkipUnknownEnglishForTarget(text, 'de', ['fr'])).toBe(false);
        expect(shouldSkipUnknownEnglishForTarget(text, 'und', [])).toBe(false);
        expect(shouldRetryUnknownChineseForTarget(text, 'en', [])).toBe(false);
        // 既有同目标判断保持原样：这个新兜底只给网页翻译层使用，不改变其它入口。
        expect(shouldSkipTranslationForTarget(text, 'en')).toBe(false);
    });

    it.each(['注册', '保存', '一寸灰'])('unknown 且只有 1–3 个汉字的 %s 也静默跳过', text => {
        expect(identifyTextLanguage(text).status).toBe('unknown');
        expect(shouldSkipUnknownEnglishForTarget(text, 'en', [])).toBe(true);
        expect(shouldSkipUnknownEnglishForTarget(text, 'de', ['en'])).toBe(true);
        expect(shouldRetryUnknownChineseForTarget(text, 'en', [])).toBe(false);
        expect(shouldSkipUnknownEnglishForTarget(text, 'de', [])).toBe(false);
    });
});

describe('unknown 含超过 3 个汉字才显示单键重试', () => {
    it.each(['查看更多', '个人中心', '立即注册', '这个版本支持 Windows 11 和 macOS 15。'])('%s 不静默跳过，只在英语目标下交给重试', text => {
        expect(identifyTextLanguage(text).status).toBe('unknown');
        expect(shouldSkipUnknownEnglishForTarget(text, 'en', [])).toBe(false);
        expect(shouldRetryUnknownChineseForTarget(text, 'en', [])).toBe(true);
        expect(shouldRetryUnknownChineseForTarget(text, 'de', [])).toBe(false);
        expect(shouldRetryUnknownChineseForTarget(text, 'de', ['en'])).toBe(true);
    });

    it.each([
        ['已识别英语', 'Welcome to the settings page.'],
        ['已识别中文', '第 3 章：安装说明'],
        ['中英混合状态', '这是中文和 English 的混合内容。'],
        ['无字母输入', '12345'],
        ['emoji 输入', '🎉🔥'],
    ])('%s 不命中 unknown 跳过或重试兜底', (_label, text) => {
        expect(shouldSkipUnknownEnglishForTarget(text, 'en', [])).toBe(false);
        expect(shouldRetryUnknownChineseForTarget(text, 'en', [])).toBe(false);
    });
});
