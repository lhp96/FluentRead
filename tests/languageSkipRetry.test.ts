/**
 * @file tests/languageSkipRetry.test.ts
 * 覆盖 unknown 英语跳过的统一决策、强制重试快照与单键重试 helper 的全部分支：
 * 非强制翻译跳过、unknown 含不超过 3 个汉字时静默跳过、超过 3 个汉字时重试、普通翻译、owner 入队与无会话直接重试、当前性拒绝。
 */
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
    queue: vi.fn(),
    insert: vi.fn(),
    anchor: vi.fn((callback: () => unknown) => callback()),
}));
vi.mock('@/src/features/full-page-translation/content/fullPageQueue', () => ({queueFullPageFailedCandidate: mocks.queue}));
vi.mock('@/src/features/full-page-translation/content/viewportStability', () => ({withFullPageViewportAnchor: mocks.anchor}));
vi.mock('@/src/features/full-page-translation/ui/translationIndicators', () => ({insertLanguageSkipRetryTip: mocks.insert}));

import {
    getPageLanguageSkip,
    showLanguageSkippedRetry,
    withLanguageRetrySnapshot,
} from '@/src/features/full-page-translation/content/languageSkipRetry';
import type {TranslationCandidate} from '@/src/core/translation/public';
import type {FullPageTranslationConfigSnapshot} from '@/src/features/full-page-translation/content/translationConfigSnapshot';

const snapshot = (overrides: Partial<FullPageTranslationConfigSnapshot> = {}): FullPageTranslationConfigSnapshot => ({
    service: 'microsoft', model: 'm', thinking: false, sourceLanguage: 'auto', targetLanguage: 'en',
    excludedLanguages: [], useCache: true, enableAIContext: false, enableAIMultiSegment: false,
    displayMode: 'bilingual', style: 0, ...overrides,
});

beforeEach(() => {
    mocks.queue.mockReset();
    mocks.insert.mockReset();
    mocks.anchor.mockClear();
});

describe('网页翻译的 unknown 跳过与重试决策', () => {
    it('unknown 且不超过 3 个汉字时静默跳过，超过 3 个汉字才返回 language-skipped', () => {
        expect(getPageLanguageSkip('Read more', snapshot())).toBe('unchanged');
        expect(getPageLanguageSkip('Read more', snapshot({targetLanguage: 'de', excludedLanguages: ['en']}))).toBe('unchanged');
        expect(getPageLanguageSkip('Read more', snapshot({targetLanguage: 'de'}))).toBe('proceed');
        expect(getPageLanguageSkip('注册', snapshot())).toBe('unchanged');
        expect(getPageLanguageSkip('一寸灰', snapshot())).toBe('unchanged');
        expect(getPageLanguageSkip('查看更多', snapshot())).toBe('language-skipped');
        expect(getPageLanguageSkip('这个版本支持 Windows 11 和 macOS 15。', snapshot())).toBe('language-skipped');
        expect(getPageLanguageSkip('这个版本支持 Windows 11 和 macOS 15。', snapshot({targetLanguage: 'de'}))).toBe('proceed');
    });

    it('已可信识别为目标语言的文本仍返回 unchanged，强制快照直接 proceed', () => {
        expect(getPageLanguageSkip('Welcome to the settings page.', snapshot())).toBe('unchanged');
        expect(getPageLanguageSkip('Read more', snapshot({forceLanguageTranslation: true}))).toBe('proceed');
    });

    it('强制快照只在失败重试时生成副本，不修改原快照', () => {
        const base = snapshot();
        expect(withLanguageRetrySnapshot(base, false)).toBe(base);
        const forced = withLanguageRetrySnapshot(base, true);
        expect(forced).not.toBe(base);
        expect(forced.forceLanguageTranslation).toBe(true);
        expect(base.forceLanguageTranslation).toBeUndefined();
        expect(withLanguageRetrySnapshot(forced, true)).toBe(forced);
    });

});

describe('单键重试入口', () => {
    it('插入前校验当前性；owner 路径只在排队成功后交给队列 schedule，未入队不丢按钮', () => {
        const retryHooks = {isCurrent: vi.fn(() => true), schedule: vi.fn(), retryWithoutOwner: vi.fn()};
        const candidate = {element: {} as HTMLElement} as TranslationCandidate;
        const owner = {active: true} as never;
        const entry = {} as HTMLElement;
        mocks.insert.mockReturnValue(entry);
        showLanguageSkippedRetry(candidate, 'Read more', owner,
            retryHooks.isCurrent, retryHooks.schedule, retryHooks.retryWithoutOwner);
        const retry = mocks.insert.mock.calls[0]![1] as () => boolean | void;
        expect(mocks.insert).toHaveBeenCalledWith(candidate.element, retry);
        expect(mocks.anchor).toHaveBeenCalledOnce();

        mocks.queue.mockReturnValueOnce(false);
        expect(retry()).toBe(false);
        expect(retryHooks.schedule).not.toHaveBeenCalled();

        const queueCalls = mocks.queue.mock.calls.length;
        retryHooks.isCurrent.mockReturnValue(false);
        expect(retry()).toBe(false);
        expect(mocks.queue).toHaveBeenCalledTimes(queueCalls);

        retryHooks.isCurrent.mockReturnValue(true);
        mocks.queue.mockReset();
        mocks.queue.mockImplementation((_owner, _candidate, _source, queued) => { queued(); return true; });
        expect(retry()).toBe(true);
        expect(mocks.queue).toHaveBeenCalledOnce();
        expect(mocks.queue.mock.calls.at(-1)!.slice(0, 3)).toEqual([owner, candidate, 'Read more']);
        expect(retryHooks.schedule).toHaveBeenCalledWith(owner);
        expect(retryHooks.retryWithoutOwner).not.toHaveBeenCalled();
    });

    it('无 owner 时使用直接重试回调，不访问队列', () => {
        const retryHooks = {isCurrent: vi.fn(() => true), schedule: vi.fn(), retryWithoutOwner: vi.fn()};
        const candidate = {element: {} as HTMLElement} as TranslationCandidate;
        showLanguageSkippedRetry(candidate, 'Read more', undefined,
            retryHooks.isCurrent, retryHooks.schedule, retryHooks.retryWithoutOwner);
        const retry = mocks.insert.mock.calls[0]![1] as () => boolean | void;
        expect(retry()).toBeUndefined();
        expect(retryHooks.retryWithoutOwner).toHaveBeenCalledOnce();
        expect(retryHooks.schedule).not.toHaveBeenCalled();
        expect(mocks.queue).not.toHaveBeenCalled();
    });
});
