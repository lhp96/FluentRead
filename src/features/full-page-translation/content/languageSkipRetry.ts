/**
 * @file src/features/full-page-translation/content/languageSkipRetry.ts
 * 文件职责：为网页翻译的 unknown 跳过与重试规则提供统一决策、强制重试快照与单键重试入口。
 * 主要内容：目标/排除语言含英语时，unknown 且含不超过 3 个汉字的输入直接静默跳过；unknown 且含超过 3 个汉字的输入才显示唯一重试按钮，点击后用仅本次请求有效的快照绕过语言门禁并入队重试，不修改会话冻结配置或失败计数。
 * 模块边界：本文件不实现翻译、不持有 DOM 状态；候选当前性、进度调度与无会话重试由 runtime 注入，按钮控件由 translationIndicators 提供。
 */
import type {TranslationCandidate} from '@/src/core/translation/public';
import {shouldRetryUnknownChineseForTarget, shouldSkipChineseTargetParagraph, shouldSkipTranslationForTarget, shouldSkipUnknownEnglishForTarget} from '@/src/core/language/detect';
import type {FullPageSession} from './fullPageSession';
import type {FullPageTranslationConfigSnapshot} from './translationConfigSnapshot';
import {queueFullPageFailedCandidate} from './fullPageQueue';
import {insertLanguageSkipRetryTip} from '../ui/translationIndicators';
import {withFullPageViewportAnchor} from './viewportStability';

export type PageLanguageSkipKind = 'proceed' | 'unchanged' | 'language-skipped';

/** 网页翻译共用的语言门禁；强制翻译时返回 proceed，速度路径不复制配置。 */
export function getPageLanguageSkip(text: string, snapshot: FullPageTranslationConfigSnapshot): PageLanguageSkipKind {
    if (snapshot.forceLanguageTranslation) return 'proceed';
    if (shouldSkipTranslationForTarget(text, snapshot.targetLanguage, snapshot.excludedLanguages)
        || shouldSkipChineseTargetParagraph(text, snapshot.targetLanguage)) return 'unchanged';
    if (shouldSkipUnknownEnglishForTarget(text, snapshot.targetLanguage, snapshot.excludedLanguages)) return 'unchanged';
    return shouldRetryUnknownChineseForTarget(text, snapshot.targetLanguage, snapshot.excludedLanguages)
        ? 'language-skipped' : 'proceed';
}

/** 错误重试的强制标记同样允许本期强制翻译，避免复用到旧会话的冻结配置。 */
export function withLanguageRetrySnapshot(
    snapshot: FullPageTranslationConfigSnapshot,
    forceFailedRequest: boolean,
): FullPageTranslationConfigSnapshot {
    return forceFailedRequest && snapshot.forceLanguageTranslation !== true
        ? {...snapshot, forceLanguageTranslation: true} : snapshot;
}

/** 只对当前候选生效一次；owner 路径复用队列，无会话的悬浮路径直接重试，失败不让按钮自行消失。 */
export function showLanguageSkippedRetry(
    candidate: TranslationCandidate,
    source: string,
    owner: FullPageSession | undefined,
    isCurrent: () => boolean,
    schedule: (owner: FullPageSession) => void,
    retryWithoutOwner: () => void,
): void {
    const retry = (): boolean | void => {
        if (!isCurrent()) return false;
        if (owner) return queueFullPageFailedCandidate(owner, candidate, source, () => schedule(owner), isCurrent);
        retryWithoutOwner();
    };
    withFullPageViewportAnchor(() => {
        insertLanguageSkipRetryTip(candidate.element, retry);
    }, [candidate.element]);
}
