/**
 * @file src/app/content/learningFeatures.ts
 * 文件职责：组装页面内词汇重遇、材料续读、个人校订、写作与分享入口的静态功能定义。
 * 主要内容：按既有顺序将配置、浏览器能力、无痕状态和 WXT context 接入公开挂载所有权；词汇重遇、写作助手、材料续读与个人校订在扩展构建中按需动态导入并在卸载、取消或上下文失效时丢弃迟到挂载（写作助手在非一等页面仅于面板活跃打开期间维持挂载以回收观察器），油猴构建排除扩展专属动态导入与材料/校订登记，分享工作台保留独立挂载状态。
 * 模块边界：只组织 feature 公开生命周期；句子听读与收藏统一由主动划词后的卡片承接，不为普通悬停挂载句子工具条，不处理编辑器、存储或学习数据。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import type {Config} from '@/src/core/config/model';
import type {BrowserCapabilities} from '@/src/platform/browser/capabilities';
import {isWritingPage} from '@/src/core/config/writing';
import type {ContentFeatureDefinition} from './featureRegistry';
import browser from 'webextension-polyfill';
import {mountShareCard, unmountShareCard, isShareCardMounted} from '@/src/features/share-card/public';
import {readVisibleTranslationRoot, subscribeFullPageTranslationProgress} from '@/src/features/full-page-translation/content/public';
import {getCurrentTranslationCore} from '@/src/core/translation/current';

type VocabularyReencounterPublic = typeof import('@/src/features/vocabulary/content/public');
let loadedVocabularyReencounter: VocabularyReencounterPublic | null = null;
let vocabularyReencounterLoadGeneration = 0;

type WordSourceHighlightPublic = typeof import('@/src/features/wordSource/content/public');
let loadedWordSourceHighlight: WordSourceHighlightPublic | null = null;
let wordSourceHighlightLoadGeneration = 0;

/** 仅在词源高亮启用时按需动态导入扫描器特性，避免冷启动期解析未启用模块。 */
export async function mountLazyWordSourceHighlight(ctx: ContentScriptContext, signal: AbortSignal): Promise<void> {
    if (import.meta.env.BROWSER === 'userscript') return;
    const generation = ++wordSourceHighlightLoadGeneration;
    let mod = loadedWordSourceHighlight;
    if (!mod) mod = await import('@/src/features/wordSource/content/public');
    if (generation === wordSourceHighlightLoadGeneration && !signal.aborted && !ctx.isInvalid) {
        mod.mountWordSourceHighlight(ctx, signal, {
            readTranslationRoot: readVisibleTranslationRoot,
            shouldSkipElement: element => getCurrentTranslationCore('content').shouldStayOriginal(element),
        });
        loadedWordSourceHighlight = mod;
    }
}

export function unmountLazyWordSourceHighlight(): void {
    if (import.meta.env.BROWSER === 'userscript') return;
    wordSourceHighlightLoadGeneration += 1;
    loadedWordSourceHighlight?.unmountWordSourceHighlight();
}

const HIGHLIGHT_MOUNT_RETRY_MS = [250, 1000] as const;

/** 首段成功后可能再无进度通知。重试归本次译文所有，旧请求迟到时不能打扰下一次翻译。 */
function startWordSourceHighlight(ctx: ContentScriptContext, signal: AbortSignal): () => void {
    let stopped = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    function attempt(index: number): void {
        if (ctx.isInvalid) return;
        void mountLazyWordSourceHighlight(ctx, signal).catch(error => {
            if (stopped) return;
            console.error('[FluentRead] 生词高亮挂载失败', error);
            const delay = HIGHLIGHT_MOUNT_RETRY_MS[index];
            if (delay !== undefined) retryTimer = setTimeout(() => attempt(index + 1), delay);
        });
    }
    attempt(0);
    return () => {
        stopped = true;
        clearTimeout(retryTimer);
        unmountLazyWordSourceHighlight();
    };
}

/** 首段译文出现后才扫描。全文会话可能只发现离屏内容、翻译失败，或在恢复原文前仍有请求在途。 */
function createWordSourceHighlightFeature(config: Config, capabilities: BrowserCapabilities): ContentFeatureDefinition {
    let dispose: (() => void) | undefined;
    return {
        id: 'word-source-highlight',
        isEnabled: () => capabilities.browser !== 'userscript' && config.on && config.wordSourceHighlightEnabled === true
            && !browser.extension.inIncognitoContext,
        mount({ctx, signal}) {
            let stopHighlight: (() => void) | undefined;
            const stop = subscribeFullPageTranslationProgress(({active, completed}) => {
                if (active && completed) {
                    stopHighlight ??= startWordSourceHighlight(ctx, signal);
                } else {
                    stopHighlight?.();
                    stopHighlight = undefined;
                }
            });
            const cleanup = () => {
                stop();
                signal.removeEventListener('abort', cleanup);
                dispose = undefined;
                stopHighlight?.();
            };
            dispose = cleanup;
            signal.addEventListener('abort', cleanup, {once: true});
        },
        unmount: () => dispose?.(),
    };
}

/** 仅在词汇重遇启用时按需动态导入扫描器与浮层生命周期，避免冷启动期解析未启用模块。 */
export async function mountLazyVocabularyReencounter(ctx: ContentScriptContext, signal: AbortSignal): Promise<void> {
    if (import.meta.env.BROWSER === 'userscript') return;
    const generation = ++vocabularyReencounterLoadGeneration;
    const mod = loadedVocabularyReencounter ?? (loadedVocabularyReencounter = await import('@/src/features/vocabulary/content/public'));
    if (generation !== vocabularyReencounterLoadGeneration || signal.aborted || ctx.isInvalid) return;
    mod.mountVocabularyReencounter(ctx, signal);
}

export function unmountLazyVocabularyReencounter(): void {
    if (import.meta.env.BROWSER === 'userscript') return;
    vocabularyReencounterLoadGeneration += 1;
    loadedVocabularyReencounter?.unmountVocabularyReencounter();
}

type WritingAssistantPublic = typeof import('@/src/features/writing-assistant/public');
type MaterialContentPublic = typeof import('@/src/features/vocabulary/material/content/public');
type PersonalCorrectionsContent = typeof import('./personalCorrections');

let loadedWritingAssistant: WritingAssistantPublic | null = null;
let writingAssistantLoadGeneration = 0;
let loadedMaterial: MaterialContentPublic | null = null;
let materialLoadGeneration = 0;
let loadedPersonalCorrections: PersonalCorrectionsContent | null = null;
let personalCorrectionsLoadGeneration = 0;

/** 未首次加载写作模块时直接返回 false，避免在普通网页启动期解析写作 UI 与编辑器脚本。 */
export function isLazyWritingAssistantMounted(): boolean {
    return loadedWritingAssistant?.isWritingAssistantMounted() === true;
}

/** 未加载写作模块时通用页不视为活跃；已加载时复用写作模块的活跃面板判断以支持关闭后回收观察器。 */
export function isLazyWritingAssistantActiveOnGenericPage(): boolean {
    return loadedWritingAssistant?.isWritingAssistantActiveOnGenericPage() === true;
}

/** 仅在受支持写作页或用户主动触发快捷键时按需导入写作助手模块，并在卸载或失效时取消迟到挂载。 */
export async function mountLazyWritingAssistant(ctx: ContentScriptContext): Promise<void> {
    if (import.meta.env.BROWSER === 'userscript') return;
    const generation = ++writingAssistantLoadGeneration;
    const mod = loadedWritingAssistant ?? (loadedWritingAssistant = await import('@/src/features/writing-assistant/public'));
    if (generation !== writingAssistantLoadGeneration || ctx.isInvalid) return;
    await mod.mountWritingAssistant(ctx);
}

/** 供命令面板按需动态加载写作助手并针对当前/最近聚焦编辑框打开面板，避免静态引入写作 UI。 */
export async function openLazyWritingAssistantForActiveEditor(ctx: ContentScriptContext): Promise<boolean> {
    if (import.meta.env.BROWSER === 'userscript') return false;
    const generation = ++writingAssistantLoadGeneration;
    const mod = loadedWritingAssistant ?? (loadedWritingAssistant = await import('@/src/features/writing-assistant/public'));
    if (generation !== writingAssistantLoadGeneration || ctx.isInvalid) return false;
    return mod.openWritingAssistantForActiveEditor(ctx);
}

export function unmountLazyWritingAssistant(): void {
    writingAssistantLoadGeneration += 1;
    loadedWritingAssistant?.unmountWritingAssistant();
}

export function createLearningContentFeatures(ctx: ContentScriptContext, config: Config, capabilities: BrowserCapabilities): ContentFeatureDefinition[] {
    let unmountMaterial: (() => void) | null = null;
    return [
        {id: 'vocabulary-reencounter', isEnabled: () => capabilities.browser !== 'userscript' && config.vocabularyReencounterEnabled === true && !browser.extension.inIncognitoContext, mount: runtime => mountLazyVocabularyReencounter(runtime.ctx, runtime.signal), unmount: unmountLazyVocabularyReencounter},
        createWordSourceHighlightFeature(config, capabilities),
        ...(import.meta.env.BROWSER === 'userscript' ? [] : [
            {
                id: 'material-resume',
                isEnabled: () => capabilities.browser !== 'userscript' && config.on && browser.extension?.inIncognitoContext !== true,
                mount: async ({signal}) => {
                    const generation = ++materialLoadGeneration;
                    const mod = loadedMaterial ?? (loadedMaterial = await import('@/src/features/vocabulary/material/content/public'));
                    if (generation !== materialLoadGeneration || signal.aborted) return;
                    unmountMaterial = mod.mountMaterialContent(document, signal, () => config.on);
                },
                unmount: () => {
                    materialLoadGeneration += 1;
                    const dispose = unmountMaterial;
                    unmountMaterial = null;
                    dispose?.();
                },
            } satisfies ContentFeatureDefinition,
            {
                id: 'personal-corrections',
                isEnabled: () => capabilities.browser !== 'userscript' && config.on && config.personalCorrectionsEnabled === true,
                mount: async ({signal}) => {
                    const generation = ++personalCorrectionsLoadGeneration;
                    const mod = loadedPersonalCorrections ?? (loadedPersonalCorrections = await import('./personalCorrections'));
                    if (generation !== personalCorrectionsLoadGeneration || signal.aborted || ctx.isInvalid) return;
                    mod.mountPersonalCorrectionContent(ctx, signal);
                },
                unmount: () => {
                    personalCorrectionsLoadGeneration += 1;
                    loadedPersonalCorrections?.unmountPersonalCorrectionContent();
                },
            } satisfies ContentFeatureDefinition,
        ]),
        {id: 'writing-assistant', isEnabled: () => capabilities.browser !== 'userscript' && config.on && config.writing.enabled && (isWritingPage(window.location.href) || isLazyWritingAssistantActiveOnGenericPage()),
            mount: () => mountLazyWritingAssistant(ctx), unmount: unmountLazyWritingAssistant, isMounted: isLazyWritingAssistantMounted},
        {id: 'share-card', isEnabled: () => config.on, mount: () => mountShareCard(ctx), unmount: unmountShareCard, isMounted: isShareCardMounted},
    ];
}
