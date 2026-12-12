<!--
 * @file src/features/wordSource/ui/WordSourceHighlightSettings.vue
 * 文件职责：学习中心「生词高亮（词源同步）」栏目的设置面板。
 * 主要内容：总开关、仅 https 的词源地址与访问令牌（经 requestConfigPatch 乐观更新，失败只回退本次写入的键，
 * 且保存期间收到更新的配置广播时以广播为准）、测试连接与立即刷新
 * （后台消息，三种拒绝语义分开展示：30 分钟间隔 / 服务端限速冷却 / 认证失败）、四状态开关与颜色
 * （预设下拉 + 原生拾色器，忙状态统一禁用）、上次成功读取与最近错误展示、请求日志环形列表（时间/来源/结果/耗时/词数，可复制；绝不显示令牌）。
 * 模块边界：不直接发同步请求（一律经后台），不读明文凭据存储细节；网络与持久化由后台与统一配置链路负责。
 -->
<template>
  <div class="fr-wordsource" :aria-busy="busy">
    <header class="fr-wordsource-head">
      <h3>{{ m['wordSource.setting'] }}</h3>
      <label class="fr-wordsource-master">
        <input type="checkbox" :checked="runtime.wordSourceHighlightEnabled === true" :disabled="busy" @change="setMaster(($event.target as HTMLInputElement).checked)" />
        <span>{{ m['wordSource.panel.master'] }}</span>
      </label>
    </header>
    <p class="fr-wordsource-hint">{{ m['wordSource.panel.masterHint'] }}</p>

    <label class="fr-wordsource-row">
      <span>{{ m['wordSource.apiUrl'] }}</span>
      <input
        :value="apiUrlDraft" type="url" spellcheck="false" :disabled="busy"
        :placeholder="m['wordSource.panel.apiPlaceholder']" @change="onApiUrlChange"
      />
    </label>
    <p v-if="apiUrlNotice" class="fr-wordsource-notice" role="alert">{{ apiUrlNotice }}</p>

    <label class="fr-wordsource-row">
      <span>{{ m['wordSource.panel.token'] }}</span>
      <input
        :value="tokenDraft" type="password" autocomplete="off" spellcheck="false" :disabled="busy"
        @change="onTokenChange"
      />
    </label>

    <div class="fr-wordsource-actions">
      <button type="button" :disabled="busy || testing || refreshing" @click="runTest">{{ testing ? m['wordSource.panel.testing'] : m['wordSource.panel.test'] }}</button>
      <button type="button" :disabled="busy || testing || refreshing" @click="runRefresh">{{ refreshing ? m['wordSource.panel.refreshing'] : m['wordSource.panel.refresh'] }}</button>
    </div>
    <p class="fr-wordsource-status" role="status">{{ statusLine }}</p>
    <p v-if="actionNotice" class="fr-wordsource-notice" role="status">{{ actionNotice }}</p>

    <section class="fr-wordsource-dev">
      <label class="fr-wordsource-master">
        <input type="checkbox" :checked="runtime.wordSourceDevAllowLoopback" :disabled="busy" @change="setDevLoopback(($event.target as HTMLInputElement).checked)" />
        <span>{{ m['wordSource.panel.devLoopback'] }}</span>
      </label>
      <p class="fr-wordsource-hint">{{ m['wordSource.panel.devLoopbackHint'] }}</p>
    </section>

    <section class="fr-wordsource-states">
      <h4>{{ m['wordSource.panel.stateTitle'] }}</h4>
      <p class="fr-wordsource-hint">{{ m['wordSource.panel.stateHint'] }}</p>
      <div v-for="row in stateRows" :key="row.key" class="fr-wordsource-state">
        <span class="fr-wordsource-state-label">{{ row.label }}</span>
        <input type="checkbox" :checked="row.enabled" :disabled="busy" @change="setStateEnabled(row.key, ($event.target as HTMLInputElement).checked)" />
        <select :value="row.color" :aria-label="row.label" :disabled="busy" @change="setStateColor(row.key, ($event.target as HTMLSelectElement).value)">
          <option v-for="preset in colorPresets" :key="preset" :value="preset">{{ preset }}</option>
        </select>
        <input type="color" :value="row.color" :aria-label="row.label" :disabled="busy" @change="setStateColor(row.key, ($event.target as HTMLInputElement).value)" />
      </div>
    </section>

    <section class="fr-wordsource-log">
      <h4>
        {{ m['wordSource.panel.logTitle'] }}
        <button type="button" :disabled="busy" @click="loadLog">{{ m['wordSource.panel.logRefresh'] }}</button>
      </h4>
      <p class="fr-wordsource-hint">{{ m['wordSource.panel.logHint'] }}</p>
      <p v-if="!logEntries.length" class="fr-wordsource-hint">{{ m['wordSource.panel.logEmpty'] }}</p>
      <ol v-else class="fr-wordsource-loglist">
        <li v-for="entry in logEntries" :key="`${entry.time}-${entry.source}-${entry.durationMs}`">
          {{ formatTime(entry.time) }} · {{ sourceLabel(entry.source) }} ·
          {{ entry.ok ? m['wordSource.panel.okMark'] : m['wordSource.panel.failMark'] }}<template v-if="entry.status"> · {{ entry.status }}</template><template v-if="entry.errorCode"> · {{ entry.errorCode }}</template>
          · {{ formatDuration(entry.durationMs) }}<template v-if="entry.wordCount !== undefined"> · {{ formatCount(entry.wordCount) }}</template>
        </li>
      </ol>
      <button v-if="logEntries.length" type="button" @click="copyLog">{{ copied ? m['wordSource.panel.logCopied'] : m['wordSource.panel.logCopy'] }}</button>
    </section>
  </div>
</template>

<script setup lang="ts">
import {computed, onMounted, onUnmounted, reactive, ref} from 'vue';
import browser from 'webextension-polyfill';
import {requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {useUiI18n} from '@/src/ui/i18n';
import {getWordSourceMessage, getWordSourceMessages, type WordSourceCatalog, type WordSourceMessageKey} from '@/src/core/i18n/messages/wordSourceMessages';
import {normalizeWordSourceApiUrl, resolveWordSourceOrigin, WORD_SOURCE_DEFAULT_COLORS, WORD_SOURCE_PRESET_COLORS, WORD_SOURCE_STATES, type WordSourceState} from '@/src/core/config/wordSource';
import type {WordSourceLogEntry} from '../cacheModel';
import {
    WORD_SOURCE_READ_LOG_MESSAGE, WORD_SOURCE_READ_STATE_MESSAGE,
    WORD_SOURCE_REFRESH_NOW_MESSAGE, WORD_SOURCE_TEST_CONNECTION_MESSAGE,
} from '../protocol';

const {language} = useUiI18n();
const m = computed<WordSourceCatalog>(() => getWordSourceMessages(language.value));

interface RuntimeShape {
    wordSourceHighlightEnabled: boolean;
    wordSourceApiUrl: string;
    wordSourceDevAllowLoopback: boolean;
    token: Record<string, string>;
    wordSourceStatePassEnabled: boolean;
    wordSourceStateFuzzyEnabled: boolean;
    wordSourceStateNoEnabled: boolean;
    wordSourceStateMasteredEnabled: boolean;
    wordSourceStatePassColor: string;
    wordSourceStateFuzzyColor: string;
    wordSourceStateNoColor: string;
    wordSourceStateMasteredColor: string;
}
const runtime = reactive({
    wordSourceHighlightEnabled: false, wordSourceApiUrl: '', wordSourceDevAllowLoopback: false,
    token: {} as Record<string, string>,
    wordSourceStatePassEnabled: false, wordSourceStateFuzzyEnabled: true,
    wordSourceStateNoEnabled: true, wordSourceStateMasteredEnabled: false,
    wordSourceStatePassColor: WORD_SOURCE_DEFAULT_COLORS.pass, wordSourceStateFuzzyColor: WORD_SOURCE_DEFAULT_COLORS.fuzzy,
    wordSourceStateNoColor: WORD_SOURCE_DEFAULT_COLORS.no, wordSourceStateMasteredColor: WORD_SOURCE_DEFAULT_COLORS.mastered,
}) as RuntimeShape;
const runtimeKeys = Object.keys(runtime) as Array<keyof RuntimeShape>;

const apiUrlDraft = ref('');
const tokenDraft = ref('');
const apiUrlNotice = ref('');
const busy = ref(false);
const testing = ref(false);
const refreshing = ref(false);
const actionNotice = ref('');
const stateRecord = ref<{lastSuccessAt: number; lastErrorCode?: string; cooldownUntil?: number; verifiedHost?: string}>({lastSuccessAt: 0});
const logEntries = ref<WordSourceLogEntry[]>([]);
const copied = ref(false);

let unsubscribe: (() => void) | undefined;
// 配置广播代数：保存期间收到更新的广播时，失败回滚不得用旧快照覆盖广播里的最新配置。
let configGeneration = 0;
onMounted(() => {
    unsubscribe = subscribeConfig(next => {
        configGeneration += 1;
        for (const key of runtimeKeys) {
            (runtime as unknown as Record<string, unknown>)[key] = (next as unknown as Record<string, unknown>)[key];
        }
        syncDrafts();
    });
});
onUnmounted(() => {unsubscribe?.(); unsubscribe = undefined;});

function syncDrafts(): void {
    apiUrlDraft.value = runtime.wordSourceApiUrl ?? '';
    tokenDraft.value = runtime.token?.['wordSource'] ?? '';
}

// 预设色板值来自核心配置常量；选项文本直接展示色值本身，避免再引入一轮文案。
const colorPresets: readonly string[] = WORD_SOURCE_PRESET_COLORS;

const stateRows = computed(() => WORD_SOURCE_STATES.map(state => ({
    key: state,
    label: m.value[`wordSource.panel.state${capitalize(state)}` as keyof WordSourceCatalog] as string ?? state,
    enabled: runtime[`wordSourceState${capitalize(state)}Enabled` as keyof RuntimeShape] === true,
    color: String(runtime[`wordSourceState${capitalize(state)}Color` as keyof RuntimeShape] ?? WORD_SOURCE_DEFAULT_COLORS[state]),
})));

function capitalize(state: WordSourceState): string {
    return state.charAt(0).toUpperCase() + state.slice(1);
}

async function patch(updates: Record<string, unknown>): Promise<boolean> {
    if (busy.value) return false;
    busy.value = true;
    // 只快照本次乐观写入的键；旧实现按全量快照回滚并用回调改写控件值，既把非默认色错回默认色，也会覆盖保存期间的新广播。
    const previous: Record<string, unknown> = {};
    for (const key of Object.keys(updates)) previous[key] = (runtime as unknown as Record<string, unknown>)[key];
    const generationAtSave = configGeneration;
    for (const [key, value] of Object.entries(updates)) {
        (runtime as unknown as Record<string, unknown>)[key] = value;
    }
    try {
        await requestConfigPatch(updates, browser.runtime.sendMessage.bind(browser.runtime));
        return true;
    } catch {
        // 保存期间没有更新的配置广播才回退本次写入的键；有广播时以广播为准（后台的权威状态）。
        if (generationAtSave === configGeneration) {
            for (const key of Object.keys(updates)) (runtime as unknown as Record<string, unknown>)[key] = previous[key];
        }
        syncDrafts();
        actionNotice.value = m.value['wordSource.panel.saveFailed'];
        return false;
    } finally {
        busy.value = false;
    }
}

function setDevLoopback(enabled: boolean): void {
    void patch({wordSourceDevAllowLoopback: enabled});
}

function setMaster(enabled: boolean): void {
    void patch({wordSourceHighlightEnabled: enabled});
}

function onApiUrlChange(event: Event): void {
    apiUrlDraft.value = (event.target as HTMLInputElement).value.trim();
    saveApiUrl();
}

function onTokenChange(event: Event): void {
    tokenDraft.value = (event.target as HTMLInputElement).value.trim();
    saveToken();
}

function saveApiUrl(): void {
    const next = apiUrlDraft.value.replace(/\s+/gu, '');
    const resetDraft = () => {apiUrlDraft.value = runtime.wordSourceApiUrl ?? '';};
    if (next === (runtime.wordSourceApiUrl ?? '')) {apiUrlNotice.value = ''; return;}
    // 与引擎同口径：https 恒可；http 仅在勾选开发期回环开关且主机为回环时可用。
    const accepted = !next || resolveWordSourceOrigin(normalizeWordSourceApiUrl(next), runtime.wordSourceDevAllowLoopback === true);
    if (!accepted) {
        apiUrlNotice.value = m.value['wordSource.panel.apiPlaceholder'];
        resetDraft();
        return;
    }
    apiUrlNotice.value = '';
    void patch({wordSourceApiUrl: next});
}

function saveToken(): void {
    const next = {...(runtime.token ?? {}), 'wordSource': tokenDraft.value};
    void patch({token: next});
}

function stateKey(state: WordSourceState, suffix: 'Enabled' | 'Color'): keyof RuntimeShape {
    return `wordSourceState${capitalize(state)}${suffix}` as keyof RuntimeShape;
}

function setStateEnabled(state: WordSourceState, enabled: boolean): void {
    void patch({[stateKey(state, 'Enabled')]: enabled});
}

function setStateColor(state: WordSourceState, color: string): void {
    if (!/^#[0-9a-fA-F]{6}$/u.test(color)) return;
    void patch({[stateKey(state, 'Color')]: color.toLowerCase()});
}

function request<T>(type: string): Promise<T> {
    return browser.runtime.sendMessage({type}) as Promise<T>;
}

async function loadState(): Promise<void> {
    try {
        const value = await request<Record<string, unknown>>(WORD_SOURCE_READ_STATE_MESSAGE) ?? {};
        stateRecord.value = {
            lastSuccessAt: typeof value.lastSuccessAt === 'number' ? value.lastSuccessAt : 0,
            ...(typeof value.lastErrorCode === 'string' ? {lastErrorCode: value.lastErrorCode} : {}),
            ...(typeof value.cooldownUntil === 'number' ? {cooldownUntil: value.cooldownUntil} : {}),
            ...(typeof value.verifiedHost === 'string' ? {verifiedHost: value.verifiedHost} : {}),
        };
    } catch { /* 状态不可读时保持旧展示，不打断面板。 */ }
}

async function loadLog(): Promise<void> {
    try {
        const value = await request<unknown>(WORD_SOURCE_READ_LOG_MESSAGE);
        logEntries.value = Array.isArray(value) ? value as WordSourceLogEntry[] : [];
    } catch { /* 日志不可读时保留旧列表。 */ }
}

interface WordSourceOutcomeShape {
    kind: 'ok' | 'skipped' | 'failed';
    wordCount?: number;
    reason?: string;
    nextAt?: number;
    errorCode?: string;
    status?: number;
}

function outcomeNotice(outcome: WordSourceOutcomeShape): string {
    if (outcome.kind === 'ok') return formatMessage('wordSource.panel.testOk', {count: outcome.wordCount ?? 0});
    if (outcome.kind === 'skipped') {
        const nextAt = outcome.nextAt ? formatTime(outcome.nextAt) : '';
        if (outcome.reason === 'too-soon') return formatMessage('wordSource.panel.refreshTooSoon', {time: nextAt});
        if (outcome.reason === 'cooldown') return formatMessage('wordSource.panel.rateLimited', {time: nextAt});
        if (outcome.reason === 'auth-failed' || outcome.reason === 'host-unverified') return m.value['wordSource.panel.hostUnverified'];
        if (outcome.reason === 'unconfigured') return m.value['wordSource.panel.unconfigured'];
        return outcome.reason ?? '';
    }
    if (outcome.errorCode === 'auth') return m.value['wordSource.panel.authFailed'];
    if (outcome.errorCode === 'rate-limit') return formatMessage('wordSource.panel.rateLimited', {time: outcome.nextAt ? formatTime(outcome.nextAt) : ''});
    return `${m.value['wordSource.panel.failMark']}: ${outcome.errorCode ?? ''}${outcome.status ? ` (${outcome.status})` : ''}`;
}

async function runTest(): Promise<void> {
    testing.value = true;
    actionNotice.value = '';
    try {
        const outcome = await request<WordSourceOutcomeShape>(WORD_SOURCE_TEST_CONNECTION_MESSAGE) ?? {kind: 'failed'};
        actionNotice.value = outcomeNotice(outcome);
        await Promise.all([loadState(), loadLog()]);
    } catch {
        actionNotice.value = m.value['wordSource.panel.saveFailed'];
    } finally {testing.value = false;}
}

async function runRefresh(): Promise<void> {
    refreshing.value = true;
    actionNotice.value = '';
    try {
        const outcome = await request<WordSourceOutcomeShape>(WORD_SOURCE_REFRESH_NOW_MESSAGE) ?? {kind: 'failed'};
        actionNotice.value = outcomeNotice(outcome);
        await Promise.all([loadState(), loadLog()]);
    } catch {
        actionNotice.value = m.value['wordSource.panel.saveFailed'];
    } finally {refreshing.value = false;}
}

const statusLine = computed(() => {
    const parts: string[] = [];
    parts.push(formatMessage('wordSource.panel.lastSuccess', {
        time: stateRecord.value.lastSuccessAt ? formatTime(stateRecord.value.lastSuccessAt) : m.value['wordSource.panel.never'],
    }));
    if (stateRecord.value.lastErrorCode) {
        parts.push(formatMessage('wordSource.panel.lastError', {code: stateRecord.value.lastErrorCode}));
    }
    return parts.join(' · ');
});

function formatMessage(key: keyof WordSourceCatalog, params?: Record<string, unknown>): string {
    return getWordSourceMessage(language.value, key as WordSourceMessageKey, params);
}

function formatTime(time: number): string {
    if (!time) return m.value['wordSource.panel.never'];
    try {return new Date(time).toLocaleString();} catch {return m.value['wordSource.panel.never'];}
}

function formatDuration(durationMs: number): string {
    return durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${durationMs}ms`;
}

function formatCount(count: number): string {
    return formatMessage('wordSource.panel.wordCount', {count});
}

function sourceLabel(source: string): string {
    if (source === 'manual') return m.value['wordSource.panel.sourceManual'];
    if (source === 'test') return m.value['wordSource.panel.sourceTest'];
    return m.value['wordSource.panel.sourceAuto'];
}

async function copyLog(): Promise<void> {
    const lines = logEntries.value.map(entry => [
        formatTime(entry.time), sourceLabel(entry.source), entry.ok ? 'ok' : 'fail',
        entry.status ?? '', entry.errorCode ?? '', formatDuration(entry.durationMs),
        entry.wordCount !== undefined ? formatCount(entry.wordCount) : '',
    ].filter(Boolean).join(' · '));
    try {
        await navigator.clipboard.writeText(lines.join('\n'));
        copied.value = true;
        setTimeout(() => {copied.value = false;}, 1500);
    } catch { /* 剪贴板不可用时静默；列表本身可见。 */ }
}

onMounted(() => {
    syncDrafts();
    void Promise.all([loadState(), loadLog()]);
});
</script>

<style scoped>
.fr-wordsource {display: flex; flex-direction: column; gap: 10px; padding: 12px;}
.fr-wordsource-head {display: flex; align-items: center; justify-content: space-between;}
.fr-wordsource-head h3 {margin: 0; font-size: 15px;}
.fr-wordsource-master {display: inline-flex; gap: 6px; align-items: center;}
.fr-wordsource-hint {margin: 0; font-size: 12px; opacity: 0.75;}
.fr-wordsource-row {display: flex; flex-direction: column; gap: 4px; font-size: 13px;}
.fr-wordsource-row input {padding: 6px 8px;}
.fr-wordsource-actions {display: flex; gap: 8px;}
.fr-wordsource-actions button {padding: 6px 10px; cursor: pointer;}
.fr-wordsource-status {margin: 0; font-size: 12px; opacity: 0.85;}
.fr-wordsource-notice {margin: 0; font-size: 12px; color: var(--fr-danger);}
.fr-wordsource-states h4, .fr-wordsource-log h4 {margin: 0 0 4px; font-size: 13px; display: flex; gap: 10px; align-items: center;}
.fr-wordsource-state {display: flex; gap: 10px; align-items: center; font-size: 13px; padding: 2px 0;}
.fr-wordsource-state-label {flex: 1;}
.fr-wordsource-log button {padding: 4px 8px; cursor: pointer;}
.fr-wordsource-loglist {margin: 4px 0; padding-left: 18px; font-size: 12px; display: flex; flex-direction: column; gap: 2px;}
</style>
