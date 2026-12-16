/**
 * @file src/core/i18n/messages/wordSourceMessages.ts
 * 文件职责：提供词源生词高亮（设置面板、状态文案与请求日志）的八语言模块化静态文案与占位符格式化。
 * 主要内容：聚合 wordSource 目录下的八套语言 JSON，导出简体中文常量、按 UiLanguage 索引的只读词典映射，
 * 以及带语言归一化的 getWordSourceMessages 与占位符格式化函数 getWordSourceMessage。
 * 模块边界：纯静态国际化资源模块，不修改七个旧单体语言文件，不访问 DOM、存储或网络。
 */
import {normalizeUiLanguage} from '../language';
import type {UiLanguage} from '../types';
import chinese from './wordSource/zh-CN.json';
import traditionalChinese from './wordSource/zh-TW.json';
import english from './wordSource/en-US.json';
import japanese from './wordSource/ja-JP.json';
import korean from './wordSource/ko-KR.json';
import french from './wordSource/fr-FR.json';
import russian from './wordSource/ru-RU.json';
import spanish from './wordSource/es-ES.json';

export type WordSourceMessageKey = keyof typeof chinese;
export type WordSourceCatalog = Readonly<Record<WordSourceMessageKey, string>>;

export const wordSourceChineseMessages: WordSourceCatalog = chinese;

export const wordSourceMessages: Readonly<Record<UiLanguage, WordSourceCatalog>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};

/** 按归一化后的界面语言返回词源面板只读文案目录；未知语言回退简体中文。 */
export function getWordSourceMessages(locale: unknown): WordSourceCatalog {
    return wordSourceMessages[normalizeUiLanguage(locale)];
}

/** 按归一化界面语言读取单条词源文案并替换 {key} 占位符；未传入参数时原样返回模板。 */
export function getWordSourceMessage(locale: unknown, key: WordSourceMessageKey, params?: Record<string, unknown>): string {
    const template = getWordSourceMessages(locale)[key];
    if (!params) return template;
    return template.replace(/\{(\w+)\}/gu, (match, name: string) => (name in params ? String(params[name]) : match));
}
