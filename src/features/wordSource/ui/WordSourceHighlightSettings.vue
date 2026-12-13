<!--
 * @file src/features/wordSource/ui/WordSourceHighlightSettings.vue
 * 文件职责：学习中心「生词高亮」栏目的设置面板：总开关与最近同步摘要、四状态高亮样式、可折叠的词源连接、按列对齐的同步记录。
 * 主要内容：总开关与最近同步摘要、四状态高亮样式与拾色器、可折叠的词源连接表单、只读同步记录表格这四段界面的渲染、本地推导与交互回执。
 * - 顶栏一行放置标题与主开关，下一行用紧凑摘要显示最近成功同步的词数与时间，刷新按钮与结果反馈就近展示（成功用成功色，绝不用红色）。
 * - 高亮样式四种状态各有一行：中文状态名、按实际高亮底色渲染的示例词、独立开关、预设色点与自定义拾色器；界面不直接铺色值文本。
 * - 词源连接默认在已配置时收起、未配置时展开；地址仅经 normalizeWordSourceApiUrl 归一化后保存（只接受 https origin），
 *   令牌保存后只显示掩码，需显式「更换」才出现输入框；测试连接与结果提示同区展示。
 * - 同步记录按时间倒序，时间/来源/结果/词数/耗时列对齐；失败行带中文原因与 HTTP 码；全部/仅失败筛选带数量，
 *   默认只看最近 5 条并可继续展开（后台仍保留最近 100 条）；刷新与复制（复制当前筛选的脱敏记录并说明范围）都有反馈，
 *   空列表、读取失败与复制失败三种状态互相可区分；筛选与展开全程只用本地数据，不发起任何后台请求。
 * - 配置全部经 requestConfigPatch 乐观写入，失败只回退本次写入的键；保存期间收到更新的配置广播时以广播为准。
 * 模块边界：不直接发同步请求（一律经后台消息），不读明文凭据值（令牌只写入不读出展示），不读写 storage，不记录完整地址。
 -->
<template>
  <div class="fr-wordsource" :aria-busy="busy">
    <header class="fr-ws-head">
      <h3 class="fr-ws-title">{{ m['wordSource.panel.title'] }}</h3>
      <label class="fr-ws-master" :title="m['wordSource.panel.master']">
        <input
          class="fr-ws-master-input" type="checkbox" :checked="runtime.wordSourceHighlightEnabled === true"
          :disabled="busy" :aria-label="m['wordSource.panel.master']"
          @change="setMaster(($event.target as HTMLInputElement).checked)"
        />
        <span class="fr-ws-switch" aria-hidden="true"></span>
      </label>
    </header>

    <div class="fr-ws-summary">
      <p class="fr-ws-summary-text">
        <span class="fr-ws-summary-value">{{ summaryText }}</span>
        <span v-if="lastErrorText" class="fr-ws-summary-error">{{ lastErrorText }}</span>
      </p>
      <span class="fr-ws-summary-actions">
        <button type="button" class="fr-ws-btn is-primary" :disabled="actionsLocked" @click="runRefresh">
          {{ refreshing ? m['wordSource.panel.refreshing'] : m['wordSource.panel.refresh'] }}
        </button>
        <span v-if="refreshResult" class="fr-ws-feedback" :class="refreshResult.tone" role="status">{{ refreshResult.text }}</span>
      </span>
      <p v-if="saveFailed" class="fr-ws-feedback is-danger" role="alert">{{ m['wordSource.panel.saveFailed'] }}</p>
    </div>

    <section class="fr-ws-section">
      <header class="fr-ws-section-head">
        <h4 class="fr-ws-section-title">{{ m['wordSource.panel.stateTitle'] }}</h4>
        <p class="fr-ws-section-note">{{ m['wordSource.panel.stateHint'] }}</p>
      </header>
      <ul class="fr-ws-states">
        <li v-for="row in stateRows" :key="row.key" class="fr-ws-state">
          <label class="fr-ws-state-label" :title="row.label">
            <input
              type="checkbox" :checked="row.enabled" :disabled="busy" :aria-label="row.label"
              @change="setStateEnabled(row.key, ($event.target as HTMLInputElement).checked)"
            />
            <span>{{ row.label }}</span>
          </label>
          <span class="fr-ws-sample" :class="{'is-off': row.enabled === false}" :style="sampleStyle(row.color)">{{ row.sample }}</span>
          <span class="fr-ws-swatches" role="group" :aria-label="row.label">
            <button
              v-for="(preset, index) in colorPresets" :key="preset" type="button" class="fr-ws-swatch"
              :class="{'is-active': preset === row.color}" :style="sampleStyle(preset)"
              :aria-label="colorName(index)" :aria-pressed="preset === row.color" :disabled="busy"
              @click="setStateColor(row.key, preset)"
            ></button>
            <label class="fr-ws-custom" :class="{'is-active': !isPresetColor(row.color)}" :title="m['wordSource.panel.customColor']">
              <input
                class="fr-ws-color-input" type="color" :value="row.color" :aria-label="m['wordSource.panel.customColor']"
                :disabled="busy" @change="setStateColor(row.key, ($event.target as HTMLInputElement).value)"
              />
            </label>
          </span>
        </li>
      </ul>
    </section>

    <section class="fr-ws-section">
      <button type="button" class="fr-ws-conn-head" :aria-expanded="connOpen" @click="toggleConn">
        <span class="fr-ws-section-title">{{ m['wordSource.panel.connTitle'] }}</span>
        <span class="fr-ws-badge" :class="connBadge.tone">{{ connBadge.text }}</span>
        <svg class="fr-ws-chevron" :class="{'is-open': connOpen}" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5" /></svg>
      </button>
      <div v-if="connOpen" class="fr-ws-conn-body">
        <label class="fr-ws-field">
          <span class="fr-ws-field-label">{{ m['wordSource.apiUrl'] }}</span>
          <input
            class="fr-ws-input" type="url" spellcheck="false" :value="apiUrlDraft" :disabled="busy"
            :placeholder="API_URL_PLACEHOLDER" @change="onApiUrlChange"
          />
        </label>
        <p v-if="apiUrlNotice" class="fr-ws-feedback is-danger" role="alert">{{ m['wordSource.panel.apiInvalid'] }}</p>
        <div class="fr-ws-field">
          <span class="fr-ws-field-label">{{ m['wordSource.panel.token'] }}</span>
          <span v-if="tokenInputVisible" class="fr-ws-token-edit">
            <input
              class="fr-ws-input" type="password" autocomplete="off" spellcheck="false"
              :value="tokenDraft" :disabled="busy" :placeholder="m['wordSource.panel.tokenPlaceholder']"
              @input="onTokenInput" @keydown.enter="saveToken"
            />
            <button type="button" class="fr-ws-btn is-primary" :disabled="tokenSaveDisabled" @click="saveToken">{{ m['wordSource.panel.tokenSave'] }}</button>
            <button v-if="tokenEditing" type="button" class="fr-ws-btn" :disabled="busy" @click="cancelTokenEdit">{{ m['wordSource.panel.tokenCancel'] }}</button>
          </span>
          <span v-else class="fr-ws-token">
            <span class="fr-ws-token-mask" aria-hidden="true">••••••••</span>
            <button type="button" class="fr-ws-btn" :disabled="busy" @click="startTokenEdit">{{ m['wordSource.panel.tokenReplace'] }}</button>
            <button type="button" class="fr-ws-btn" :disabled="busy" @click="clearToken">{{ m['wordSource.panel.tokenClear'] }}</button>
          </span>
        </div>
        <div class="fr-ws-conn-actions">
          <button type="button" class="fr-ws-btn" :disabled="actionsLocked" @click="runTest">
            {{ testing ? m['wordSource.panel.testing'] : m['wordSource.panel.test'] }}
          </button>
          <span v-if="testResult" class="fr-ws-feedback" :class="testResult.tone" role="status">{{ testResult.text }}</span>
        </div>
      </div>
    </section>

    <section class="fr-ws-section">
      <header class="fr-ws-section-head">
        <h4 class="fr-ws-section-title">{{ m['wordSource.panel.logTitle'] }}</h4>
        <span class="fr-ws-log-tools">
          <button type="button" class="fr-ws-btn" :disabled="busy || logLoading" @click="refreshLog">
            {{ logLoading ? m['wordSource.panel.logRefreshing'] : m['wordSource.panel.logRefresh'] }}
          </button>
          <button
            type="button" class="fr-ws-btn" :title="m['wordSource.panel.logCopyHint']"
            :disabled="copying || filteredRows.length === 0" @click="copyLog"
          >{{ m['wordSource.panel.logCopy'] }}</button>
        </span>
      </header>
      <div class="fr-ws-log-filters" role="group" :aria-label="m['wordSource.panel.logTitle']">
        <button
          type="button" class="fr-ws-filter" :class="{'is-active': filter === 'all'}" :aria-pressed="filter === 'all'"
          @click="setFilter('all')"
        >{{ m['wordSource.panel.logFilterAll'] }}<em>{{ rows.length }}</em></button>
        <button
          type="button" class="fr-ws-filter" :class="{'is-active': filter === 'failed'}" :aria-pressed="filter === 'failed'"
          @click="setFilter('failed')"
        >{{ m['wordSource.panel.logFilterFailed'] }}<em>{{ failedCount }}</em></button>
        <span v-if="logFeedback" class="fr-ws-feedback" :class="logFeedback.tone" role="status">{{ logFeedback.text }}</span>
      </div>
      <p v-if="logUnreadable" class="fr-ws-log-note is-danger" role="alert">{{ m['wordSource.panel.logReadFailed'] }}</p>
      <p v-if="showEmptyLog" class="fr-ws-log-note">{{ emptyLogText }}</p>
      <div v-if="filteredRows.length > 0" class="fr-ws-log-scroll">
        <table class="fr-ws-table">
          <thead>
            <tr>
              <th>{{ m['wordSource.panel.logColumnTime'] }}</th>
              <th>{{ m['wordSource.panel.logColumnSource'] }}</th>
              <th>{{ m['wordSource.panel.logColumnResult'] }}</th>
              <th class="fr-ws-num">{{ m['wordSource.panel.logColumnWords'] }}</th>
              <th class="fr-ws-num">{{ m['wordSource.panel.logColumnDuration'] }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in visibleRows" :key="row.key" :class="{'is-fail': row.ok === false}">
              <td class="fr-ws-cell-time">{{ row.clock }}</td>
              <td class="fr-ws-cell-source">{{ row.source }}</td>
              <td class="fr-ws-cell-result">
                <span class="fr-ws-result" :class="row.ok ? 'is-ok' : 'is-danger'">{{ row.ok ? m['wordSource.panel.logOk'] : m['wordSource.panel.logFailed'] }}</span>
                <span v-if="row.ok === false" class="fr-ws-reason">{{ row.reason }}<template v-if="row.http"> · {{ row.http }}</template></span>
              </td>
              <td class="fr-ws-num">{{ row.words }}</td>
              <td class="fr-ws-num">{{ row.duration }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <button v-if="remaining > 0" type="button" class="fr-ws-log-more" @click="showMore">
        {{ formatMessage('wordSource.panel.logMore', {count: remaining}) }}
      </button>
    </section>
  </div>
</template>

<script setup lang="ts">
import {computed, onMounted, onUnmounted, reactive, ref, watch} from 'vue';
import browser from 'webextension-polyfill';
import {requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {useUiI18n} from '@/src/ui/i18n';
import {
    getWordSourceMessage, getWordSourceMessages, type WordSourceCatalog, type WordSourceMessageKey,
} from '@/src/core/i18n/messages/wordSourceMessages';
import {
    normalizeWordSourceApiUrl, normalizeWordSourceColor, WORD_SOURCE_DEFAULT_COLORS,
    WORD_SOURCE_PRESET_COLORS, WORD_SOURCE_STATES, type WordSourceState,
} from '@/src/core/config/wordSource';
import {isWordSourceLogEntry, type WordSourceLogEntry} from '../cacheModel';
import {
    WORD_SOURCE_READ_LOG_MESSAGE, WORD_SOURCE_READ_STATE_MESSAGE,
    WORD_SOURCE_REFRESH_NOW_MESSAGE, WORD_SOURCE_TEST_CONNECTION_MESSAGE,
} from '../protocol';

const {language} = useUiI18n();
const m = computed<WordSourceCatalog>(() => getWordSourceMessages(language.value));

/** 同步记录默认只看最近 5 条；后台仍保留最近 100 条，展开与筛选全部在本地完成。 */
const LOG_PAGE_SIZE = 5;
/** 刷新/复制反馈的驻留时长，卸载时清理计时器。 */
const FEEDBACK_MS = 1800;
/** 服务地址是 origin 形态的技术模板，各语言共用，不作为可翻译文案。 */
const API_URL_PLACEHOLDER = 'https://host[:port]';

interface RuntimeShape {
    wordSourceHighlightEnabled: boolean;
    wordSourceApiUrl: string;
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
    wordSourceHighlightEnabled: false,
    wordSourceApiUrl: '',
    token: {} as Record<string, string>,
    wordSourceStatePassEnabled: false,
    wordSourceStateFuzzyEnabled: true,
    wordSourceStateNoEnabled: true,
    wordSourceStateMasteredEnabled: false,
    wordSourceStatePassColor: WORD_SOURCE_DEFAULT_COLORS.pass,
    wordSourceStateFuzzyColor: WORD_SOURCE_DEFAULT_COLORS.fuzzy,
    wordSourceStateNoColor: WORD_SOURCE_DEFAULT_COLORS.no,
    wordSourceStateMasteredColor: WORD_SOURCE_DEFAULT_COLORS.mastered,
}) as RuntimeShape;
const runtimeKeys = Object.keys(runtime) as Array<keyof RuntimeShape>;

interface PanelState {
    lastSuccessAt: number;
    lastErrorCode?: string;
    lastErrorStatus?: number;
    verifiedHost: string;
}

interface Feedback {text: string; tone: string}
interface LogRow {
    key: string;
    time: number;
    ok: boolean;
    wordCount?: number;
    clock: string;
    source: string;
    reason: string;
    http: string;
    words: string;
    duration: string;
}

const apiUrlDraft = ref('');
const apiUrlNotice = ref(false);
const tokenDraft = ref('');
const tokenEditing = ref(false);
const busy = ref(false);
const saveFailed = ref(false);
const testing = ref(false);
const refreshing = ref(false);
const logLoading = ref(false);
const logUnreadable = ref(false);
const copying = ref(false);
const connOpen = ref(true);
const filter = ref<'all' | 'failed'>('all');
const visibleCount = ref(LOG_PAGE_SIZE);
const stateRecord = ref<PanelState>({lastSuccessAt: 0, verifiedHost: ''});
const logEntries = ref<WordSourceLogEntry[]>([]);
const refreshResult = ref<Feedback>();
const testResult = ref<Feedback>();
const logFeedback = ref<Feedback>();

let unsubscribe: (() => void) | undefined;
let feedbackTimer: ReturnType<typeof setTimeout> | undefined;
// 状态与日志读取的请求序号：并发读取时只接纳最后发起的一次，迟到的旧快照不得覆盖新结果。
let stateRequestId = 0;
let logRequestId = 0;
// 动作回执代数：配置口径一变，之前发起的测试连接/同步刷新回执即作废，不能污染新结论。
let actionGeneration = 0;
// 配置广播代数：保存期间收到更新的广播时，失败回滚不得用旧快照覆盖广播里的最新配置。
let configGeneration = 0;
let configSeen = false;

const configured = computed(() => (runtime.wordSourceApiUrl ?? '') !== '' && hasToken.value);
/** 测试连接与同步刷新互斥：任一在途时两个入口都不可用。 */
const actionsLocked = computed(() => busy.value || testing.value || refreshing.value);
const hasToken = computed(() => (runtime.token?.['wordSource'] ?? '') !== '');
const tokenInputVisible = computed(() => tokenEditing.value || !hasToken.value);
const tokenSaveDisabled = computed(() => busy.value || tokenDraft.value.trim() === '');
// 草稿还没进入配置层。无论本页修改还是其他窗口推送，都不能把旧地址下输入的令牌带到新地址。
watch(() => normalizeWordSourceApiUrl(runtime.wordSourceApiUrl), cancelTokenEdit, {flush: 'sync'});
const verified = computed(() => {
    const host = stateRecord.value.verifiedHost;
    return host !== '' && host === normalizeWordSourceApiUrl(runtime.wordSourceApiUrl);
});

/** 决定「是否已验证」的配置口径：地址、凭据或总开关变化后都必须重新取后台验证结论。 */
const VERIFICATION_PATCH_KEYS: ReadonlySet<string> = new Set(['wordSourceApiUrl', 'token', 'wordSourceHighlightEnabled']);

function verificationSignature(): string {
    return `${runtime.wordSourceApiUrl ?? ''}|${runtime.token?.['wordSource'] ?? ''}|${runtime.wordSourceHighlightEnabled === true ? '1' : '0'}`;
}

const STATE_LABEL_KEYS: Record<WordSourceState, WordSourceMessageKey> = {
    pass: 'wordSource.state.pass',
    fuzzy: 'wordSource.state.fuzzy',
    no: 'wordSource.state.no',
    mastered: 'wordSource.state.mastered',
};
/** 示例词只用英文实词展示真实高亮底色，四个状态各一个，避免让用户读色值。 */
const STATE_SAMPLE_WORDS: Record<WordSourceState, string> = {pass: 'familiar', fuzzy: 'vague', no: 'obscure', mastered: 'fluent'};
const PRESET_LABEL_KEYS: WordSourceMessageKey[] = [
    'wordSource.color.yellow', 'wordSource.color.red', 'wordSource.color.green', 'wordSource.color.gray',
    'wordSource.color.blue', 'wordSource.color.purple', 'wordSource.color.orange',
];
const CONN_TEXT_KEYS = {
    unconfigured: 'wordSource.panel.connUnconfigured',
    verified: 'wordSource.panel.connVerified',
    pending: 'wordSource.panel.connPending',
} as const;
const CONN_TONES = {unconfigured: 'is-muted', verified: 'is-ok', pending: 'is-warn'} as const;
const REASON_KEYS: Record<string, WordSourceMessageKey> = {
    network: 'wordSource.reason.network',
    timeout: 'wordSource.reason.timeout',
    parse: 'wordSource.reason.parse',
    validate: 'wordSource.reason.validate',
    quota: 'wordSource.reason.quota',
    auth: 'wordSource.reason.auth',
    'rate-limit': 'wordSource.reason.rateLimit',
};

const colorPresets: readonly string[] = WORD_SOURCE_PRESET_COLORS;

const stateRows = computed(() => WORD_SOURCE_STATES.map(state => ({
    key: state,
    label: m.value[STATE_LABEL_KEYS[state]],
    sample: STATE_SAMPLE_WORDS[state],
    enabled: runtime[`wordSourceState${capitalize(state)}Enabled` as keyof RuntimeShape] === true,
    color: normalizeWordSourceColor(runtime[`wordSourceState${capitalize(state)}Color` as keyof RuntimeShape], WORD_SOURCE_DEFAULT_COLORS[state]),
})));

const connBadge = computed(() => {
    const kind = !configured.value ? 'unconfigured' : verified.value ? 'verified' : 'pending';
    return {text: m.value[CONN_TEXT_KEYS[kind]], tone: CONN_TONES[kind]};
});

const rows = computed<LogRow[]>(() => {
    const indexed = logEntries.value.map((entry, index) => ({entry, index}));
    // 倒序显示最近在前；同一毫秒内按写入顺序倒排，保证结果稳定。
    indexed.sort((a, b) => (b.entry.time - a.entry.time) || (b.index - a.index));
    return indexed.map(item => toRow(item.entry, item.index));
});
const failedCount = computed(() => rows.value.filter(row => row.ok === false).length);
const filteredRows = computed(() => filter.value === 'all' ? rows.value : rows.value.filter(row => row.ok === false));
const visibleRows = computed(() => filteredRows.value.slice(0, visibleCount.value));
const remaining = computed(() => filteredRows.value.length - visibleRows.value.length);
const showEmptyLog = computed(() => filteredRows.value.length === 0 && !logUnreadable.value);
const emptyLogText = computed(() => filter.value === 'all' ? m.value['wordSource.panel.logEmpty'] : m.value['wordSource.panel.logEmptyFailed']);

const newestSuccess = computed(() => rows.value.find(row => row.ok));
const summaryText = computed(() => {
    const last = newestSuccess.value;
    const at = last ? last.time : stateRecord.value.lastSuccessAt;
    if (!at) return m.value['wordSource.panel.summaryEmpty'];
    if (last && last.wordCount !== undefined) return formatMessage('wordSource.panel.summary', {count: last.wordCount, time: clock(at)});
    return formatMessage('wordSource.panel.summaryTime', {time: clock(at)});
});
const lastErrorText = computed(() => {
    const code = stateRecord.value.lastErrorCode;
    return code ? formatMessage('wordSource.panel.lastError', {reason: failureText(code, stateRecord.value.lastErrorStatus)}) : '';
});

function capitalize(state: WordSourceState): string {
    return state.charAt(0).toUpperCase() + state.slice(1);
}

function formatMessage(key: WordSourceMessageKey, params?: Record<string, unknown>): string {
    return getWordSourceMessage(language.value, key, params);
}

function pad2(value: number): string {
    return String(value).padStart(2, '0');
}

/** 时间列统一用「MM-DD HH:mm」；0 或异常时间返回占位符，不显示 1970 年。 */
function clock(value: number): string {
    if (!value) return '—';
    try {
        const date = new Date(value);
        return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
    } catch {
        return '—';
    }
}

function formatDuration(durationMs: number): string {
    return durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${durationMs}ms`;
}

function sourceLabel(source: string): string {
    if (source === 'manual') return m.value['wordSource.panel.sourceManual'];
    if (source === 'test') return m.value['wordSource.panel.sourceTest'];
    return m.value['wordSource.panel.sourceAuto'];
}

function reasonLabel(code: string | undefined): string {
    const key = code === undefined ? undefined : REASON_KEYS[code];
    return m.value[key ?? 'wordSource.reason.unknown'];
}

/** 失败原因统一为「中文原因 · HTTP 码」，日志、摘要与即时反馈共用同一套措辞。 */
function failureText(code: string | undefined, status: number | undefined): string {
    const reason = reasonLabel(code);
    return status === undefined ? reason : `${reason} · HTTP ${status}`;
}

function toRow(entry: WordSourceLogEntry, index: number): LogRow {
    return {
        key: `${entry.time}-${index}`,
        time: entry.time,
        ok: entry.ok,
        ...(entry.wordCount === undefined ? {} : {wordCount: entry.wordCount}),
        clock: clock(entry.time),
        source: sourceLabel(entry.source),
        reason: entry.ok ? '' : reasonLabel(entry.errorCode),
        http: entry.status === undefined ? '' : `HTTP ${entry.status}`,
        words: entry.wordCount === undefined ? '' : String(entry.wordCount),
        duration: formatDuration(entry.durationMs),
    };
}

/** 示例词与预设色点共用同一段底色样式，避免在组件里铺开色值文本。 */
function sampleStyle(color: string): string {
    return `background-color: ${color}`;
}

function colorName(index: number): string {
    return m.value[PRESET_LABEL_KEYS[index]];
}

function isPresetColor(color: string): boolean {
    return colorPresets.includes(color);
}

function syncDrafts(): void {
    apiUrlDraft.value = runtime.wordSourceApiUrl ?? '';
}

function applyConfig(next: Record<string, unknown>): void {
    configGeneration += 1;
    const firstConfig = !configSeen;
    const previousSignature = verificationSignature();
    for (const key of runtimeKeys) (runtime as unknown as Record<string, unknown>)[key] = next[key];
    if (firstConfig) {
        // 首次拿到配置时决定连接区开合：已配置收起，未配置展开。
        configSeen = true;
        connOpen.value = !configured.value;
    } else if (!configured.value) {
        // 地址或令牌被清空后自动展开，避免用户找不到输入框。
        connOpen.value = true;
    }
    syncDrafts();
    // 外部改动了地址/凭据/总开关：旧验证结论与旧回执全部作废，重新问后台。
    if (!firstConfig && verificationSignature() !== previousSignature) revokeVerification();
}

/**
 * 验证口径一变，旧的「已验证」立即撤销（不等重读结果，读取失败也不能把旧结论留在界面上），
 * 同时在途的测试/同步回执按代数作废，避免旧结果与新配置同屏。
 */
function revokeVerification(): void {
    actionGeneration += 1;
    stateRecord.value = {...stateRecord.value, verifiedHost: ''};
    clearActionFeedback();
    void loadState();
}

/** 配置一旦变化，上一轮的测试/同步回执就是过期信息，不能和新结论同屏。 */
function clearActionFeedback(): void {
    testResult.value = undefined;
    refreshResult.value = undefined;
}

async function patch(updates: Record<string, unknown>): Promise<boolean> {
    if (busy.value) return false;
    busy.value = true;
    saveFailed.value = false;
    // 只快照本次乐观写入的键：广播期间的新配置不得被旧快照覆盖。
    const previous: Record<string, unknown> = {};
    for (const key of Object.keys(updates)) previous[key] = (runtime as unknown as Record<string, unknown>)[key];
    const generationAtSave = configGeneration;
    for (const [key, value] of Object.entries(updates)) (runtime as unknown as Record<string, unknown>)[key] = value;
    try {
        await requestConfigPatch(updates, browser.runtime.sendMessage.bind(browser.runtime));
        // 地址、凭据或总开关变化后，后台的「已验证」结论立即作废，必须重新读取派生状态。
        if (Object.keys(updates).some(key => VERIFICATION_PATCH_KEYS.has(key))) revokeVerification();
        return true;
    } catch {
        if (generationAtSave === configGeneration) {
            for (const key of Object.keys(updates)) (runtime as unknown as Record<string, unknown>)[key] = previous[key];
        }
        syncDrafts();
        saveFailed.value = true;
        return false;
    } finally {
        busy.value = false;
    }
}

function setMaster(enabled: boolean): void {
    void patch({wordSourceHighlightEnabled: enabled});
}

function stateKey(state: WordSourceState, suffix: 'Enabled' | 'Color'): keyof RuntimeShape {
    return `wordSourceState${capitalize(state)}${suffix}` as keyof RuntimeShape;
}

function setStateEnabled(state: WordSourceState, enabled: boolean): void {
    void patch({[stateKey(state, 'Enabled')]: enabled});
}

function setStateColor(state: WordSourceState, value: string): void {
    const key = stateKey(state, 'Color');
    const next = normalizeWordSourceColor(value, '');
    const current = normalizeWordSourceColor(runtime[key], WORD_SOURCE_DEFAULT_COLORS[state]);
    // 非法色值直接丢弃；重复选择当前颜色不产生多余的保存请求。
    if (!next || next === current) return;
    void patch({[key]: next});
}

function onApiUrlChange(event: Event): void {
    apiUrlDraft.value = (event.target as HTMLInputElement).value.trim();
    saveApiUrl();
}

function saveApiUrl(): void {
    // 不拼接内部空白：含空白的输入整体交给 normalizeWordSourceApiUrl 判非法，避免被洗成另一个地址。
    const next = apiUrlDraft.value.trim();
    const normalized = normalizeWordSourceApiUrl(next);
    const saved = normalizeWordSourceApiUrl(runtime.wordSourceApiUrl);
    // 地址只经 normalizeWordSourceApiUrl 归一化后落库：空串表示清空，其余必须是可用的 https origin。
    if (next !== '' && normalized === '') {
        apiUrlNotice.value = true;
        apiUrlDraft.value = saved;
        return;
    }
    apiUrlNotice.value = false;
    apiUrlDraft.value = normalized;
    if (normalized === saved) return;
    void patch({wordSourceApiUrl: normalized});
}

function startTokenEdit(): void {
    tokenEditing.value = true;
    tokenDraft.value = '';
}

function cancelTokenEdit(): void {
    tokenEditing.value = false;
    tokenDraft.value = '';
}

/** 清除令牌：写空串让凭据镜像清掉该服务；忙时由 patch 的忙保护挡下，失败由回滚保留原令牌。 */
function clearToken(): void {
    void patch({token: {...runtime.token, wordSource: ''}}).then(saved => {
        if (!saved) return;
        tokenEditing.value = false;
        tokenDraft.value = '';
    });
}

/** 输入与失焦只更新草稿：保存必须由用户点「保存」显式触发，点「取消」不得写配置。 */
function onTokenInput(event: Event): void {
    tokenDraft.value = (event.target as HTMLInputElement).value;
}

function saveToken(): void {
    const value = tokenDraft.value.trim();
    if (!value) return;
    const token = {...(runtime.token ?? {}), wordSource: value};
    void patch({token}).then(saved => {
        if (!saved) return;
        tokenDraft.value = '';
        tokenEditing.value = false;
    });
}

function toggleConn(): void {
    connOpen.value = !connOpen.value;
}

function request<T>(type: string): Promise<T> {
    return browser.runtime.sendMessage({type}) as Promise<T>;
}

async function loadState(): Promise<void> {
    const requestId = ++stateRequestId;
    try {
        const value = await request<Record<string, unknown>>(WORD_SOURCE_READ_STATE_MESSAGE);
        // 只接纳最后发起的一次读取：并发场景里更早的响应可能还带着旧验证结论。
        if (requestId !== stateRequestId) return;
        const record = (value ?? {}) as Record<string, unknown>;
        stateRecord.value = {
            lastSuccessAt: typeof record.lastSuccessAt === 'number' ? record.lastSuccessAt : 0,
            lastErrorCode: typeof record.lastErrorCode === 'string' ? record.lastErrorCode : undefined,
            lastErrorStatus: typeof record.lastErrorStatus === 'number' ? record.lastErrorStatus : undefined,
            verifiedHost: typeof record.verifiedHost === 'string' ? record.verifiedHost : '',
        };
    } catch {
        // 状态不可读时保留旧展示，不打断面板。
    }
}

async function loadLog(announce = false): Promise<void> {
    const requestId = ++logRequestId;
    logLoading.value = true;
    try {
        const value = await request<unknown>(WORD_SOURCE_READ_LOG_MESSAGE);
        // 只接纳最后发起的一次读取：同步成功后触发的重读不能被更早的延迟响应覆盖回旧快照。
        if (requestId !== logRequestId) return;
        // 只接受白名单形状的条目，坏数据不进表格；非法整体按空列表处理。
        logEntries.value = Array.isArray(value) ? value.filter(isWordSourceLogEntry) : [];
        logUnreadable.value = false;
        visibleCount.value = LOG_PAGE_SIZE;
        if (announce) showLogFeedback({text: m.value['wordSource.panel.logRefreshed'], tone: 'is-ok'});
    } catch {
        // 迟到的失败同样不能把已经成功刷新过的列表标成读取失败。
        if (requestId === logRequestId) logUnreadable.value = true;
    } finally {
        if (requestId === logRequestId) logLoading.value = false;
    }
}

/** 用户点「刷新记录」：成功时就近反馈；挂载与动作后的自动重读不打扰。 */
function refreshLog(): void {
    void loadLog(true);
}

interface WordSourceOutcomeShape {
    kind: 'ok' | 'skipped' | 'failed';
    wordCount?: number;
    reason?: string;
    nextAt?: number;
    errorCode?: string;
    status?: number;
}

function skipText(reason: string | undefined, nextAt: number | undefined): string {
    if (reason === 'too-soon') {
        return nextAt === undefined ? m.value['wordSource.panel.refreshTooSoon'] : formatMessage('wordSource.panel.refreshTooSoonAt', {time: clock(nextAt)});
    }
    if (reason === 'cooldown') {
        return nextAt === undefined ? m.value['wordSource.panel.rateLimited'] : formatMessage('wordSource.panel.rateLimitedAt', {time: clock(nextAt)});
    }
    if (reason === 'unconfigured') return m.value['wordSource.panel.unconfigured'];
    if (reason === 'disabled') return m.value['wordSource.panel.disabled'];
    if (reason === 'host-unverified') return m.value['wordSource.panel.hostUnverified'];
    if (reason === 'in-flight') return m.value['wordSource.panel.inFlight'];
    return m.value['wordSource.panel.failUnknown'];
}

function outcomeFeedback(outcome: WordSourceOutcomeShape | null, successKey: WordSourceMessageKey): Feedback {
    if (!outcome) return {text: m.value['wordSource.panel.failUnknown'], tone: 'is-danger'};
    if (outcome.kind === 'ok') return {text: formatMessage(successKey, {count: outcome.wordCount ?? 0}), tone: 'is-ok'};
    if (outcome.kind === 'skipped') return {text: skipText(outcome.reason, outcome.nextAt), tone: 'is-warn'};
    return {text: failureText(outcome.errorCode, outcome.status), tone: 'is-danger'};
}

async function runTest(): Promise<void> {
    if (testing.value || refreshing.value) return;
    const generation = actionGeneration;
    testing.value = true;
    clearActionFeedback();
    try {
        const outcome = await request<WordSourceOutcomeShape | null>(WORD_SOURCE_TEST_CONNECTION_MESSAGE);
        // 期间配置口径变了：这次回执属于旧配置，直接丢弃。
        if (generation === actionGeneration) testResult.value = outcomeFeedback(outcome, 'wordSource.panel.testOk');
        await Promise.all([loadState(), loadLog()]);
    } catch {
        if (generation === actionGeneration) testResult.value = {text: m.value['wordSource.panel.failUnknown'], tone: 'is-danger'};
    } finally {
        testing.value = false;
    }
}

async function runRefresh(): Promise<void> {
    if (testing.value || refreshing.value) return;
    const generation = actionGeneration;
    refreshing.value = true;
    clearActionFeedback();
    try {
        const outcome = await request<WordSourceOutcomeShape | null>(WORD_SOURCE_REFRESH_NOW_MESSAGE);
        if (generation === actionGeneration) refreshResult.value = outcomeFeedback(outcome, 'wordSource.panel.syncOk');
        await Promise.all([loadState(), loadLog()]);
    } catch {
        if (generation === actionGeneration) refreshResult.value = {text: m.value['wordSource.panel.failUnknown'], tone: 'is-danger'};
    } finally {
        refreshing.value = false;
    }
}

function setFilter(next: 'all' | 'failed'): void {
    if (filter.value === next) return;
    filter.value = next;
    visibleCount.value = LOG_PAGE_SIZE;
}

function showMore(): void {
    visibleCount.value += LOG_PAGE_SIZE;
}

function copyLine(row: LogRow): string {
    const result = row.ok ? m.value['wordSource.panel.logOk'] : m.value['wordSource.panel.logFailed'];
    return [row.clock, row.source, result, row.ok ? '' : row.reason, row.http, row.words, row.duration].filter(Boolean).join(' · ');
}

/** 复制当前筛选的全部脱敏记录（不只是当前页）：只有时间/来源/结果/词数/耗时，绝不含令牌、地址或原始错误。 */
function copyDocument(): string {
    const scope = filter.value === 'all' ? m.value['wordSource.panel.logFilterAll'] : m.value['wordSource.panel.logFilterFailed'];
    const lines = filteredRows.value.map(copyLine);
    return [formatMessage('wordSource.panel.logCopyTitle', {scope, count: lines.length}), ...lines].join('\n');
}

function showLogFeedback(feedback: Feedback): void {
    logFeedback.value = feedback;
    if (feedbackTimer !== undefined) clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => {
        logFeedback.value = undefined;
        feedbackTimer = undefined;
    }, FEEDBACK_MS);
}

async function copyLog(): Promise<void> {
    copying.value = true;
    try {
        await navigator.clipboard.writeText(copyDocument());
        showLogFeedback({text: m.value['wordSource.panel.logCopied'], tone: 'is-ok'});
    } catch {
        showLogFeedback({text: m.value['wordSource.panel.logCopyFailed'], tone: 'is-danger'});
    } finally {
        copying.value = false;
    }
}

onMounted(() => {
    syncDrafts();
    unsubscribe = subscribeConfig(next => {applyConfig(next as unknown as Record<string, unknown>);});
    void Promise.all([loadState(), loadLog()]);
});

onUnmounted(() => {
    unsubscribe?.();
    unsubscribe = undefined;
    if (feedbackTimer !== undefined) {
        clearTimeout(feedbackTimer);
        feedbackTimer = undefined;
    }
});
</script>

<style scoped>
.fr-wordsource {
  /* 示例词固定深色字压在彩色底上，保证七个预设色都有足够对比；裸 hex 只出现在自定义属性定义里。 */
  --fr-ws-sample-ink: #171b24;
  display: flex;
  flex-direction: column;
  padding: 2px 0 18px;
  color: var(--ink);
  font-size: var(--fr-text-base, 13px);
  line-height: 1.55;
}

.fr-ws-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-3, 12px);
  padding: 2px 0 10px;
}

.fr-ws-title { margin: 0; font-size: var(--fr-text-lg, 15px); font-weight: 600; }

.fr-ws-master { position: relative; display: inline-flex; align-items: center; cursor: pointer; }
.fr-ws-master-input { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; border: 0; opacity: 0; }
.fr-ws-switch { display: inline-block; position: relative; width: 34px; height: 20px; border-radius: 999px; background: var(--muted); transition: background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease); }
.fr-ws-switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--surface); transition: transform var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease); }
.fr-ws-master-input:checked + .fr-ws-switch { background: var(--brand); }
.fr-ws-master-input:checked + .fr-ws-switch::after { transform: translateX(14px); }
.fr-ws-master-input:focus-visible + .fr-ws-switch { outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong)); outline-offset: 2px; }
.fr-ws-master-input:disabled + .fr-ws-switch { opacity: 0.5; }

.fr-ws-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; padding: 9px 0 11px; border-top: 1px solid var(--line); }
.fr-ws-summary-text { display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 10px; margin: 0; color: var(--muted); font-size: var(--fr-text-sm, 12px); }
.fr-ws-summary-value { color: var(--ink); font-variant-numeric: tabular-nums; font-weight: 500; }
.fr-ws-summary-error { color: var(--fr-danger); font-size: var(--fr-text-sm, 12px); }
.fr-ws-summary-actions { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-inline-start: auto; }

.fr-ws-feedback { font-size: var(--fr-text-sm, 12px); line-height: 1.5; }
.fr-ws-feedback.is-ok { color: var(--fr-success); }
.fr-ws-feedback.is-warn { color: var(--fr-warning); }
.fr-ws-feedback.is-danger { color: var(--fr-danger); }

.fr-ws-btn { padding: 4px 10px; border: 1px solid var(--line); border-radius: var(--fr-radius-sm, 8px); background: var(--surface); color: var(--ink); font: inherit; font-size: var(--fr-text-sm, 12px); cursor: pointer; transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease); }
.fr-ws-btn:hover:not(:disabled) { border-color: color-mix(in srgb, var(--brand) 34%, var(--line)); color: var(--brand-strong); }
.fr-ws-btn:focus-visible { outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong)); outline-offset: 2px; }
.fr-ws-btn:disabled { opacity: 0.55; cursor: default; }
.fr-ws-btn.is-primary { border-color: color-mix(in srgb, var(--brand) 30%, var(--line)); color: var(--brand-strong); }

.fr-ws-section { padding: 13px 0 3px; border-top: 1px solid var(--line); }
.fr-ws-section-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 3px 10px; margin-bottom: 7px; }
.fr-ws-section-title { margin: 0; font-size: 13px; font-weight: 600; }
.fr-ws-section-note { margin: 0; color: var(--muted); font-size: 11.5px; }

.fr-ws-states { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.fr-ws-state { display: flex; align-items: center; gap: 10px; padding: 6px 0; border-top: 1px dashed var(--line); }
.fr-ws-state:first-child { border-top: 0; }
.fr-ws-state-label { display: inline-flex; flex: 0 0 112px; align-items: center; gap: 7px; cursor: pointer; }
.fr-ws-state-label input { margin: 0; accent-color: var(--brand); }
.fr-ws-sample { min-width: 88px; padding: 1px 9px; border-radius: 4px; color: var(--fr-ws-sample-ink); font-size: 12.5px; font-weight: 500; line-height: 1.65; text-align: center; }
.fr-ws-sample.is-off { opacity: 0.32; }
.fr-ws-swatches { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-inline-start: auto; }
.fr-ws-swatch { width: 18px; height: 18px; padding: 0; border: 1px solid color-mix(in srgb, var(--ink) 18%, transparent); border-radius: 50%; cursor: pointer; }
.fr-ws-swatch:focus-visible { outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong)); outline-offset: 2px; }
.fr-ws-swatch:disabled { opacity: 0.5; cursor: default; }
.fr-ws-swatch.is-active { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--brand-strong); }
.fr-ws-custom { position: relative; display: inline-flex; width: 18px; height: 18px; border: 1px dashed var(--muted); border-radius: 50%; cursor: pointer; }
.fr-ws-custom.is-active { border-style: solid; border-color: var(--brand-strong); box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--brand-strong); }
.fr-ws-color-input { position: absolute; inset: 0; width: 100%; height: 100%; padding: 0; border: 0; opacity: 0; cursor: pointer; }

.fr-ws-conn-head { display: flex; align-items: center; gap: 8px; width: 100%; padding: 0 0 2px; border: 0; border-radius: var(--fr-radius-xs, 6px); background: transparent; color: inherit; font: inherit; text-align: start; cursor: pointer; }
.fr-ws-conn-head:focus-visible { outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong)); outline-offset: 2px; }
.fr-ws-badge { padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 500; }
.fr-ws-badge.is-ok { color: var(--fr-success); background: color-mix(in srgb, var(--fr-success) 13%, transparent); }
.fr-ws-badge.is-warn { color: var(--fr-warning); background: color-mix(in srgb, var(--fr-warning) 13%, transparent); }
.fr-ws-badge.is-muted { color: var(--muted); background: var(--surface-soft); }
.fr-ws-chevron { width: 14px; height: 14px; margin-inline-start: auto; fill: none; stroke: var(--muted); stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; transition: transform var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease); }
.fr-ws-chevron.is-open { transform: rotate(90deg); }
.fr-ws-conn-body { display: flex; flex-direction: column; gap: 9px; padding: 8px 0 2px; }
.fr-ws-field { display: grid; gap: 4px; }
.fr-ws-field-label { color: var(--muted); font-size: 11.5px; }
.fr-ws-input { padding: 6px 9px; border: 1px solid var(--line); border-radius: var(--fr-radius-sm, 8px); background: var(--surface); color: var(--ink); font: inherit; font-size: 12.5px; }
.fr-ws-input:focus-visible { outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong)); outline-offset: 1px; }
.fr-ws-token, .fr-ws-token-edit { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.fr-ws-token-edit .fr-ws-input { flex: 1 1 180px; min-width: 0; }
.fr-ws-token-mask { color: var(--muted); font-size: 13px; letter-spacing: 2px; }
.fr-ws-conn-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }

.fr-ws-log-tools { display: inline-flex; gap: 6px; }
.fr-ws-log-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 7px; }
.fr-ws-filter { display: inline-flex; align-items: center; gap: 5px; padding: 2px 9px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); color: var(--muted); font: inherit; font-size: 11.5px; cursor: pointer; }
.fr-ws-filter:focus-visible { outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong)); outline-offset: 2px; }
.fr-ws-filter em { font-style: normal; font-weight: 600; color: var(--ink); font-variant-numeric: tabular-nums; }
.fr-ws-filter.is-active { border-color: color-mix(in srgb, var(--brand) 34%, var(--line)); background: var(--brand-soft); color: var(--brand-strong); }
.fr-ws-filter.is-active em { color: var(--brand-strong); }
.fr-ws-log-note { margin: 0 0 7px; color: var(--muted); font-size: var(--fr-text-sm, 12px); }
.fr-ws-log-note.is-danger { color: var(--fr-danger); }
.fr-ws-log-scroll { overflow-x: auto; }
.fr-ws-table { width: 100%; min-width: 420px; border-collapse: collapse; font-size: var(--fr-text-sm, 12px); font-variant-numeric: tabular-nums; }
.fr-ws-table th { padding: 5px 8px; border-bottom: 1px solid var(--line); color: var(--muted); font-weight: 500; text-align: start; white-space: nowrap; }
.fr-ws-table td { padding: 6px 8px; border-bottom: 1px solid var(--line); color: var(--ink); vertical-align: top; }
.fr-ws-table tbody tr:last-child td { border-bottom: 0; }
.fr-ws-table tbody tr.is-fail td { background: color-mix(in srgb, var(--fr-danger) 5%, transparent); }
.fr-ws-cell-time { white-space: nowrap; }
.fr-ws-cell-source { white-space: nowrap; }
.fr-ws-num { text-align: end; white-space: nowrap; }
.fr-ws-table th.fr-ws-num { text-align: end; }
.fr-ws-result { font-weight: 500; }
.fr-ws-result.is-ok { color: var(--fr-success); }
.fr-ws-result.is-danger { color: var(--fr-danger); }
.fr-ws-reason { margin-inline-start: 6px; color: var(--muted); }
.fr-ws-log-more { align-self: center; margin-top: 8px; padding: 4px 12px; border: 1px solid var(--line); border-radius: var(--fr-radius-sm, 8px); background: var(--surface); color: var(--muted); font: inherit; font-size: var(--fr-text-sm, 12px); cursor: pointer; }
.fr-ws-log-more:hover { color: var(--ink); background: var(--surface-soft); }
.fr-ws-log-more:focus-visible { outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong)); outline-offset: 2px; }

@media (max-width: 560px) {
  .fr-ws-state { flex-wrap: wrap; gap: 6px 8px; }
  .fr-ws-state-label { flex-basis: auto; }
  .fr-ws-sample { min-width: 0; }
  .fr-ws-swatches { width: 100%; margin-inline-start: 0; }
  .fr-ws-summary-actions { margin-inline-start: 0; width: 100%; }
}

@media (prefers-reduced-motion: reduce) {
  .fr-ws-switch, .fr-ws-switch::after, .fr-ws-chevron, .fr-ws-btn { transition: none; }
}
</style>
