/**
 * @file tests/properties/languageSkip.properties.test.ts
 * 文件职责：用固定种子的属性测试约束 unknown 英语跳过的静默阈值、单键重试分界和强制重试快照身份。
 * 主要内容：随机生成中英/数字/标点及不同目标/排除语言组合，检查 <=3 个 Han 与 >3 个 Han 的分区、非英语目标静止、强制快照幂等且不修改原对象。
 * 模块边界：只调用 core 语言纯函数与 languageSkipRetry 的公共规则，不依赖浏览器或翻译服务。
 */
import {describe, expect, it, vi} from 'vitest';
import {identifyTextLanguage} from '@/src/core/language/identify';
import {isLanguageCodeMatch} from '@/src/core/language/codes';
import {
    shouldRetryUnknownChineseForTarget,
    shouldSkipTranslationForTarget,
    shouldSkipUnknownEnglishForTarget,
} from '@/src/core/language/detect';
import {getPageLanguageSkip, withLanguageRetrySnapshot} from '@/src/features/full-page-translation/content/languageSkipRetry';
import {
    createCacheKey,
    createSnapshotTranslateOptions,
    getTranslationInvocationIdentity,
} from '@/src/features/full-page-translation/content/requestCache';
import type {FullPageTranslationConfigSnapshot} from '@/src/features/full-page-translation/content/translationConfigSnapshot';
import {forAll} from '../helpers/property';

vi.mock('@/src/services/config/store', () => ({config: {uiLanguage: 'zh-CN'}}));

const HAN = /\p{Script=Han}/gu;
const SAMPLE_HAN = [...'查看更多个人中心操作成功一寸灰注册保存加载更多排序方式这个版本支持'];
const SAMPLE_LATIN = [...'Read more Settings Apple 123 emoji 2.0'];

function countHan(value: string): number {
    return (value.match(HAN) ?? []).length;
}

function snapshot(
    targetLanguage: string,
    excludedLanguages: readonly string[],
    forceLanguageTranslation?: boolean,
): FullPageTranslationConfigSnapshot {
    return {
        service: 'microsoft', model: 'microsoft-default', thinking: false,
        sourceLanguage: 'auto', targetLanguage, excludedLanguages, useCache: true,
        enableAIContext: false, enableAIMultiSegment: false, displayMode: 'bilingual', style: 0,
        ...(forceLanguageTranslation ? {forceLanguageTranslation: true} : {}),
    };
}

describe('property: unknown 英语语言门禁的完整分区', () => {
    it('目标或排除语言含英语时，unknown 只在 <=3 个 Han 时静默跳过、>3 时才展示单键重试', async () => {
        await forAll('未知中文阈值分区', {
            seed: 0x51A7E11A,
            runs: 160,
            make: random => {
                const hanCount = random.int(0, 9);
                let han = '';
                for (let index = 0; index < hanCount; index += 1) han += random.pick(SAMPLE_HAN);
                let latin = '';
                for (let index = 0, length = random.int(0, 3); index < length; index += 1) latin += random.pick(SAMPLE_LATIN);
                const punctuation = random.pick(['', ' ', '。', '…', '→', '123', '🙂', 'a-b']);
                const text = `${random.bool() ? latin : ''}${han}${random.bool() ? punctuation : ''}${random.bool() ? latin : ''}`;
                const targetLanguage = random.pick(['en', 'en-US', 'EN', 'de', 'fr', 'zh-CN', 'und']);
                const excludedLanguages = random.array(0, 2, picker => picker.pick(['en', 'en-GB', 'de', 'fr']));
                return {text, targetLanguage, excludedLanguages};
            },
            format: value => JSON.stringify(value),
        }, ({text, targetLanguage, excludedLanguages}) => {
            const status = identifyTextLanguage(text).status;
            const targetEnglish = isLanguageCodeMatch('en', targetLanguage)
                || excludedLanguages.some(language => isLanguageCodeMatch('en', language));
            const expectedUnknown = targetEnglish && status === 'unknown';
            const skip = shouldSkipUnknownEnglishForTarget(text, targetLanguage, excludedLanguages);
            const retry = shouldRetryUnknownChineseForTarget(text, targetLanguage, excludedLanguages);
            expect(skip, `text=${JSON.stringify(text)} target=${targetLanguage}`).toBe(expectedUnknown && countHan(text) <= 3);
            expect(retry, `text=${JSON.stringify(text)} target=${targetLanguage}`).toBe(expectedUnknown && countHan(text) > 3);
            expect(skip && retry).toBe(false);
            // 既有“可信同语言”门禁不由网页翻译的新增兜底改写。
            expect(shouldSkipTranslationForTarget(text, targetLanguage, excludedLanguages)).toBe(
                status === 'empty' || (status === 'identified' && (
                    identifyTextLanguage(text).languages.some(language => isLanguageCodeMatch(language, targetLanguage))
                    || identifyTextLanguage(text).languages.some(language =>
                        excludedLanguages.some(excluded => isLanguageCodeMatch(language, excluded)))
                )),
            );
        });
    });

    it('getPageLanguageSkip 与纯谓词一致，强制快照永远放行且不修改原快照', async () => {
        await forAll('网页语言门禁映射', {
            seed: 0x51A7E11B,
            runs: 120,
            make: random => {
                const samples = ['查看更多', '个人中心', '注册', '操作成功', 'Read more', 'Welcome to the settings page.',
                    '第 3 章：安装说明', '这个版本支持 Windows 11 和 macOS 15。', '这是一段已经能够识别的中文长文本。'];
                return {
                    text: random.pick(samples),
                    targetLanguage: random.pick(['en', 'en-US', 'de', 'zh-CN', 'und']),
                    excludedLanguages: random.array(0, 2, picker => picker.pick(['en', 'de', 'fr'])),
                    force: random.bool(0.25),
                };
            },
            format: value => JSON.stringify(value),
        }, ({text, targetLanguage, excludedLanguages, force}) => {
            const base = snapshot(targetLanguage, excludedLanguages);
            const original = JSON.stringify(base);
            const forced = withLanguageRetrySnapshot(base, force);
            const expected = force ? 'proceed'
                : shouldSkipTranslationForTarget(text, targetLanguage, excludedLanguages)
                    || shouldSkipUnknownEnglishForTarget(text, targetLanguage, excludedLanguages)
                    ? 'unchanged'
                    : shouldRetryUnknownChineseForTarget(text, targetLanguage, excludedLanguages)
                        ? 'language-skipped'
                        : 'proceed';
            expect(getPageLanguageSkip(text, {...base, ...(force ? {forceLanguageTranslation: true} : {})})).toBe(expected);
            expect(JSON.stringify(base)).toBe(original);
            if (force && base.forceLanguageTranslation !== true) {
                expect(forced).not.toBe(base);
                expect(forced.forceLanguageTranslation).toBe(true);
                expect(withLanguageRetrySnapshot(forced, true)).toBe(forced);
            } else {
                expect(forced).toBe(base);
            }
        });
    });

    it('强制快照不改变翻译调用身份与槽缓存键，只在同次选项里开启客户端跳过检测旁路', async () => {
        await forAll('强制快照的缓存身份与选项', {
            seed: 0x50A9,
            runs: 64,
            make: random => ({
                text: random.pick(['查看更多', 'Read more', '操作成功', 'Version 2.0 was released.']),
                service: random.pick(['microsoft', 'google', 'deepl', 'freeTranslation']),
                model: random.pick(['microsoft-default', 'google-default', 'deepseek-chat', '']),
                thinking: random.pick([false, true, 'auto'] as const),
                sourceLanguage: random.pick(['auto', 'en', 'zh-CN']),
                targetLanguage: random.pick(['en', 'en-US', 'de', 'zh-CN']),
                excludedLanguages: random.array(0, 2, picker => picker.pick(['en', 'de', 'fr'])),
                displayMode: random.pick(['bilingual', 'single'] as const),
                useCache: random.bool(),
                force: random.bool(0.4),
            }),
            format: value => JSON.stringify(value),
        }, ({text, ...fields}) => {
            const base: FullPageTranslationConfigSnapshot = {
                ...snapshot(fields.targetLanguage, fields.excludedLanguages),
                service: fields.service,
                model: fields.model,
                thinking: fields.thinking,
                sourceLanguage: fields.sourceLanguage,
                displayMode: fields.displayMode,
                useCache: fields.useCache,
            };
            const retry = withLanguageRetrySnapshot(base, fields.force);
            expect(createCacheKey(text, retry)).toBe(createCacheKey(text, base));
            expect(getTranslationInvocationIdentity(retry)).toBe(getTranslationInvocationIdentity(base));
            const baseOptions = createSnapshotTranslateOptions(base);
            const retryOptions = createSnapshotTranslateOptions(retry);
            expect(retryOptions.skipLanguageDetection).toBe(fields.force ? true : undefined);
            expect(retryOptions.targetLanguage).toBe(baseOptions.targetLanguage);
            expect(retryOptions.excludedLanguages).toEqual(baseOptions.excludedLanguages);
            expect(retryOptions.serviceOverride).toBe(baseOptions.serviceOverride);
            expect(retryOptions.useCache).toBe(baseOptions.useCache);
        });
    });
});
