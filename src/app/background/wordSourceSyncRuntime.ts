/**
 * @file src/app/background/wordSourceSyncRuntime.ts
 * 文件职责：把 chrome.storage.local、闹钟检查点与后台消息接入词源同步引擎。
 * 主要内容：同一后台实例共享同步服务；五条消息（测试连接/立即刷新/读状态/读缓存/读日志）经可信来源校验；
 * 安装时登记 60 分钟检查点闹钟并主动执行一次 20h 阈值判断（MV3 冷启动也会清空闹钟，幂等重建）；
 * 冷启动等待 configReady：启动检查、闹钟、测试连接与读状态都不把「配置尚未水合」误判成未配置；
 * 测试连接与自动同步共用同一份「严格 HTTPS 地址」判定口径，遗留 http 配置一律按未配置处理；
 * 读状态给页面的不是落盘原文，而是后台按当前配置与当前令牌重新派生的验证结论：令牌清空或更换后
 * verifiedHost 立即为空；读缓存时用同一次 get([cache, state]) 取回词表与验证状态这一份快照再复核，
 * 失效返回哨兵而不是旧词表，内容侧据此同步卸载扫描器；令牌本身永不离开后台（页面记录连指纹也不下发）。
 * 在途请求的并发与丢弃由引擎按「地址 + 令牌 + 总开关」身份复核，加锁/结算/解锁由引擎串行化；
 * 本文件只负责把同一份配置身份交给引擎，并保证派生给页面的状态里不含令牌指纹与在途锁身份。
 * 日志读写故障由引擎降级为告警，不改变同步结论；安装检查、自动同步与广播的告警只记录错误类型。
 * 令牌变化经既有缓存变化广播通知页面重新取派生状态；广播失败只记录脱敏告警并按退避有界重试，
 * 避免一次短暂的标签页查询失败让旧高亮永久残留。冷启动水合期间的配置应用不是用户变更，不触发广播。
 * 模块边界：只装配浏览器 API 与配置读取；取数决策、响应校验、冷却与日志逻辑由 features/wordSource 引擎负责。
 */
import {config, configReady, subscribeConfig} from '@/src/services/config/store';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import type {ConfigPersistenceContext} from './handlers/configPersistence';
import {isTrustedSettingsSender} from './handlers/trustedSettingsSender';
import {
    WORD_SOURCE_CACHE_KEY, WORD_SOURCE_LOG_KEY, WORD_SOURCE_STATE_KEY,
    parseWordSourceCacheRecord, parseWordSourceStateRecord, type WordSourceStateRecord,
} from '@/src/features/wordSource/cacheModel';
import {
    createWordSourceSync, fingerprintToken, shouldAutoSync, type WordSourceSettingsSnapshot,
} from '@/src/features/wordSource/syncEngine';
import {normalizeWordSourceApiUrl} from '@/src/core/config/wordSource';
import {
    WORD_SOURCE_CACHE_CHANGED_MESSAGE, WORD_SOURCE_CACHE_UNVERIFIED, WORD_SOURCE_READ_CACHE_MESSAGE,
    WORD_SOURCE_READ_LOG_MESSAGE, WORD_SOURCE_READ_STATE_MESSAGE, WORD_SOURCE_REFRESH_NOW_MESSAGE,
    WORD_SOURCE_TEST_CONNECTION_MESSAGE,
} from '@/src/features/wordSource/protocol';

const ALARM = 'fluentread-word-source-sync';

/** 页面重建广播失败后的有界退避：500ms / 1.5s / 4s 各补一次，短暂失败后页面仍能恢复重建。 */
export const WORD_SOURCE_BROADCAST_RETRY_DELAYS_MS: readonly number[] = [500, 1_500, 4_000];

type WordSourceService = ReturnType<typeof createWordSourceSync>;
let service: WordSourceService | undefined;
let installPromise: Promise<void> | undefined;
let installed = false;
let tokenWatchInstalled = false;
let broadcastGeneration = 0;
let broadcastRetryTimer: ReturnType<typeof setTimeout> | undefined;
let broadcastRetryAttempt = 0;

/**
 * 冷启动配置延迟水合：先等就绪再判断，避免把「配置尚未加载」误判为未配置而漏掉同步；
 * 水合失败按就绪处理，继续用当前配置走既有静止门（不因为一次存储故障卡死消息处理）。
 */
async function ensureConfigReady(): Promise<void> {
    try {
        await configReady;
    } catch { /* 配置水合失败按就绪处理，交给现有静止门 */ }
}

function currentToken(): string {
    return String(config.token?.['wordSource'] ?? '').trim();
}

/** 测试连接、自动同步与派生验证共用同一口径：地址只在 core 纯函数里解释一次，http 一律按未配置处理。 */
function currentWordSourceSettings(): WordSourceSettingsSnapshot {
    return {
        enabled: config.wordSourceHighlightEnabled === true,
        apiUrl: config.wordSourceApiUrl,
    };
}

/** 当前配置与令牌是否仍绑定同一份已验证结论：主机、令牌非空、令牌指纹三者同时成立。 */
function isVerifiedForCurrentConfig(state: WordSourceStateRecord): boolean {
    const settings = currentWordSourceSettings();
    const origin = normalizeWordSourceApiUrl(settings.apiUrl);
    const token = currentToken();
    return Boolean(origin) && Boolean(token)
        && state.verifiedHost === origin && state.tokenFingerprint === fingerprintToken(token);
}

function wordSourceService(broadcastChangedRaw: () => Promise<void>): WordSourceService {
    return service ??= createWordSourceSync({
        now: () => Date.now(),
        fetch: (input, init) => globalThis.fetch(input, init),
        randomId: () => crypto.randomUUID(),
        token: async () => {
            await ensureConfigReady();
            return currentToken();
        },
        settings: async () => {
            await ensureConfigReady();
            return currentWordSourceSettings();
        },
        // 词表与验证状态放在同一次存储写入里：半套快照（B 词表 + A 验证）永远不会落盘。
        writeSnapshot: (cache, state) => browser.storage.local.set({
            [WORD_SOURCE_CACHE_KEY]: cache, [WORD_SOURCE_STATE_KEY]: state,
        }),
        readState: async () => (await browser.storage.local.get(WORD_SOURCE_STATE_KEY))[WORD_SOURCE_STATE_KEY],
        writeState: state => browser.storage.local.set({[WORD_SOURCE_STATE_KEY]: state}),
        readLog: async () => (await browser.storage.local.get(WORD_SOURCE_LOG_KEY))[WORD_SOURCE_LOG_KEY],
        writeLog: entries => browser.storage.local.set({[WORD_SOURCE_LOG_KEY]: entries}),
        broadcastChanged: () => startPagesChanged(broadcastChangedRaw),
        warn: message => console.warn(message),
    });
}

async function readRawState(): Promise<WordSourceStateRecord> {
    return parseWordSourceStateRecord((await browser.storage.local.get(WORD_SOURCE_STATE_KEY))[WORD_SOURCE_STATE_KEY]);
}

interface WordSourceSnapshot {
    state: WordSourceStateRecord;
    cacheValue: unknown;
}

/**
 * 一次 get 取回词表与验证状态：成功同步时两者经同一次 set 落盘，因此这里读到的一定是同一份快照。
 * 分开读会把「A 的词表 + B 的验证」拼在一起，令牌切换或写入中断时会串用不同令牌的词表。
 * 批量读取一个键都没返回就是没有任何快照：按未验证的空状态处理，绝不逐键补读拼出两代记录。
 */
async function readSnapshotPair(): Promise<WordSourceSnapshot> {
    const values = await browser.storage.local.get([WORD_SOURCE_CACHE_KEY, WORD_SOURCE_STATE_KEY]);
    return {
        state: parseWordSourceStateRecord(values[WORD_SOURCE_STATE_KEY]),
        cacheValue: values[WORD_SOURCE_CACHE_KEY],
    };
}

/**
 * 页面拿到的验证状态由后台重新派生：主机、令牌非空与令牌指纹都必须与当前配置一致。
 * 令牌清空/更换后 verifiedHost 立即为空，内容侧静止门据此卸载扫描器；
 * 令牌指纹只用于后台比较，不随派生记录发给页面（页面不需要也不应持有令牌的任何派生值）。
 * 在途锁的主机与令牌指纹同样只留在后台，页面状态不携带锁的配置身份。
 */
function derivePageState(state: WordSourceStateRecord): WordSourceStateRecord {
    const pageState = {...state};
    delete pageState.tokenFingerprint;
    delete pageState.lastRequestTokenFingerprint;
    delete pageState.lastRequestHost;
    return isVerifiedForCurrentConfig(state) ? pageState : {...pageState, verifiedHost: ''};
}

async function readVerifiedStateFromStorage(): Promise<WordSourceStateRecord> {
    return derivePageState(await readRawState());
}

/**
 * 内容脚本读取缓存：一次 get 取回「词表 + 验证状态」这份快照，再用快照自带的验证状态复核当前配置与令牌。
 * 复核必须用同一份快照：若读完词表再单独读状态，读取窗口内 B 验证成功会把 A 词表配给 B；
 * 若读回旧快照而当前令牌已换，快照指纹不匹配即返回哨兵，内容侧立即卸载扫描器。
 */
async function readCacheForPage(): Promise<unknown> {
    const {state, cacheValue} = await readSnapshotPair();
    if (!isVerifiedForCurrentConfig(state)) return WORD_SOURCE_CACHE_UNVERIFIED;
    return cacheValue;
}

/**
 * 开始一次页面重建广播：每次递增序号，旧序号在途/迟到的结果不得清零或取消最新重试。
 * 先取消上一代的退避再发起本次尝试；返回首次尝试的结果，失败只记录脱敏告警、不向调用方抛出。
 * 引擎同步成功后的广播与令牌变化的广播共用这一条有界重试链。
 */
function startPagesChanged(broadcastChangedRaw: () => Promise<void>): Promise<void> {
    broadcastGeneration += 1;
    const generation = broadcastGeneration;
    cancelBroadcastRetry();
    broadcastRetryAttempt = 0;
    return broadcastPagesChanged(broadcastChangedRaw, generation);
}

async function broadcastPagesChanged(broadcastChangedRaw: () => Promise<void>, generation: number): Promise<void> {
    try {
        await broadcastChangedRaw();
        // 过期广播的迟到成功不得清零计数或取消新一代的退避（否则新失效通知永远不再补发）。
        if (generation !== broadcastGeneration) return;
        broadcastRetryAttempt = 0;
        cancelBroadcastRetry();
    } catch (error) {
        if (generation !== broadcastGeneration) return;
        const delay = WORD_SOURCE_BROADCAST_RETRY_DELAYS_MS[broadcastRetryAttempt];
        if (delay === undefined) {
            console.warn(`[FluentRead] 词源变更广播失败（${errorKind(error)}），已达重试上限`);
            return;
        }
        console.warn(`[FluentRead] 词源变更广播失败（${errorKind(error)}），${delay}ms 后重试`);
        broadcastRetryAttempt += 1;
        cancelBroadcastRetry();
        broadcastRetryTimer = setTimeout(() => {
            broadcastRetryTimer = undefined;
            void broadcastPagesChanged(broadcastChangedRaw, generation);
        }, delay);
    }
}

function cancelBroadcastRetry(): void {
    if (broadcastRetryTimer === undefined) return;
    clearTimeout(broadcastRetryTimer);
    broadcastRetryTimer = undefined;
}

/** 告警只记录错误类型：错误 message 可能夹带页面地址，日志必须脱敏。 */
function errorKind(error: unknown): string {
    return error instanceof Error ? error.name : typeof error;
}

export function createWordSourceBackgroundHandlers<TContext extends ConfigPersistenceContext>(
    deps: {broadcastTabMessage: (message: unknown, signal?: AbortSignal) => Promise<void>} = {broadcastTabMessage: async () => undefined},
): BackgroundMessageHandler<TContext>[] {
    // 组合根只展开本工厂结果；检查点闹钟、启动阈值判断与令牌监听随工厂幂等登记一次。
    const broadcastChanged = () => deps.broadcastTabMessage({type: WORD_SOURCE_CACHE_CHANGED_MESSAGE});
    installWordSourceSyncMaintenance(broadcastChanged);
    installWordSourceTokenWatch(broadcastChanged);
    const trusted = (sender: ConfigPersistenceContext['sender']): boolean =>
        isTrustedSettingsSender(sender, browser.runtime.id, browser.runtime.getURL('/options.html'));
    const ownSender = (sender: ConfigPersistenceContext['sender']): boolean => sender?.id === browser.runtime.id;
    return [{
        type: WORD_SOURCE_TEST_CONNECTION_MESSAGE,
        handle: (_message, {sender}) => trusted(sender) ? wordSourceService(broadcastChanged).runSync('test') : null,
    }, {
        type: WORD_SOURCE_REFRESH_NOW_MESSAGE,
        handle: (_message, {sender}) => trusted(sender) ? wordSourceService(broadcastChanged).runSync('manual') : null,
    }, {
        type: WORD_SOURCE_READ_STATE_MESSAGE,
        handle: async (_message, {sender}) => {
            if (!ownSender(sender)) return null;
            await ensureConfigReady();
            return readVerifiedStateFromStorage();
        },
    }, {
        type: WORD_SOURCE_READ_CACHE_MESSAGE,
        // 内容脚本读不到 storage.local：缓存只经这条本扩展消息交出去，不放开存储访问级别。
        handle: async (_message, {sender}) => {
            if (!ownSender(sender)) return null;
            await ensureConfigReady();
            return readCacheForPage();
        },
    }, {
        type: WORD_SOURCE_READ_LOG_MESSAGE,
        handle: (_message, {sender}) => ownSender(sender) ? readLogFromStorage() : null,
    }];
}

/** 安装 60 分钟检查点闹钟，并在安装链内执行一次阈值判断（每次 SW 生命周期至多一次；冷却/单飞/静止门由引擎把关）。 */
export function installWordSourceSyncMaintenance(broadcastChanged: () => Promise<void>): void {
    if (installed) return;
    installed = true;
    browser.alarms.onAlarm.addListener((alarm: {name: string}) => {
        if (alarm.name !== ALARM) return;
        void runAutoSyncIfNeeded(broadcastChanged);
    });
    installPromise ??= Promise.resolve().then(async () => {
        try {
            const current: unknown = await browser.alarms.get(ALARM);
            if (!current) await browser.alarms.create(ALARM, {delayInMinutes: 1, periodInMinutes: 60});
            await runAutoSyncIfNeeded(broadcastChanged);
        } catch (error) {
            console.warn(`[FluentRead] 词源同步定时任务安装或启动检查失败（${errorKind(error)}）`);
        }
    });
}

/**
 * 令牌清空/更换时，落盘的 verified 状态立即作废。内容脚本读不到凭据存储、配置订阅也拿不到令牌，
 * 因此由后台比较令牌指纹并复用既有缓存变化广播，让已打开页面重新向后台取派生状态、卸载旧高亮。
 * 指纹只用于「变了没有」的判定，不会发给页面；冷启动水合完成前的配置应用不是用户变更，只建立基线不广播。
 */
function installWordSourceTokenWatch(broadcastChangedRaw: () => Promise<void>): void {
    if (tokenWatchInstalled) return;
    tokenWatchInstalled = true;
    let ready = false;
    let baseline = '';
    const establishBaseline = (): void => {
        ready = true;
        baseline = fingerprintToken(currentToken());
    };
    void configReady.then(establishBaseline, establishBaseline);
    subscribeConfig(() => {
        if (!ready) return;
        const fingerprint = fingerprintToken(currentToken());
        if (fingerprint === baseline) return;
        baseline = fingerprint;
        void startPagesChanged(broadcastChangedRaw);
    });
}

async function runAutoSyncIfNeeded(broadcastChanged: () => Promise<void>): Promise<void> {
    try {
        await ensureConfigReady();
        const engine = wordSourceService(broadcastChanged);
        // 与测试连接同一份设置快照与派生验证状态：令牌更换后自动路径同样静止，避免用未验证令牌取数。
        // 词表与验证状态必须来自同一次快照读取，否则可能用 A 的 20h 阈值配 B 的验证做判断。
        const {state, cacheValue} = await readSnapshotPair();
        const shouldRun = shouldAutoSync({
            state: derivePageState(state),
            cache: parseWordSourceCacheRecord(cacheValue),
            settings: currentWordSourceSettings(),
            hasToken: Boolean(currentToken()),
            inFlight: engine.inFlightBusy(),
            now: Date.now(),
        });
        if (!shouldRun) return;
        await engine.runSync('auto');
    } catch (error) {
        console.warn(`[FluentRead] 词源自动同步失败（${errorKind(error)}）`);
    }
}

async function readLogFromStorage(): Promise<unknown> {
    return (await browser.storage.local.get(WORD_SOURCE_LOG_KEY))[WORD_SOURCE_LOG_KEY];
}
