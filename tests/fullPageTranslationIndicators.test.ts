import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import type {CompositeTranslationProvider} from '@/src/core/config/compositeTranslation';
import pageStyles from '@/src/app/content/page.css?inline';

const mocks = vi.hoisted(() => ({
  config: {animations: true, translationLoadingStyle: 'minimal', service: 'deepseek', customOpenAIProviders: [] as Array<{
    id: string;
    name: string;
    endpoint: string;
    models: string[];
  }>, compositeTranslationProviders: [] as CompositeTranslationProvider[]},
  showPageNotice: vi.fn(),
}));

vi.mock('@/src/services/config/store', () => ({config: mocks.config}));
vi.mock('@/src/core/config/catalog', () => ({
  options: {services: [{value: 'deepseek', label: 'DeepSeek'}]},
}));
vi.mock('@/src/features/page-notice/public', () => ({showPageNotice: mocks.showPageNotice}));

import {
  clearLanguageSkipRetryTip,
  insertFailedTip,
  insertLanguageSkipRetryTip,
  insertLoadingSpinner,
} from '@/src/features/full-page-translation/ui/translationIndicators';
import {
  FULL_PAGE_LOADING_DELAY_MS,
  HOVER_LOADING_DELAY_MS,
  scheduleTranslationLoadingIndicator,
} from '@/src/features/full-page-translation/content/loadingIndicator';
import {beginTranslation, getTranslationState, restoreTranslation, markTranslationComplete} from '@/src/features/full-page-translation/content/state';
import {
  clearOrphanedTranslationArtifacts,
  normalizeOrphanedTranslationOwner,
} from '@/src/features/full-page-translation/content/orphanArtifacts';
import {forAll} from './helpers/property';

const originalDocument = globalThis.document;
const originalWindow = globalThis.window;

describe('延迟全文 loading', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const start = () => {
    const node = document.querySelector<HTMLElement>('#target')!;
    return {node, ...beginTranslation(node, 'bilingual')!};
  };

  it('快请求取消展示不写宿主 DOM；慢请求只显示一次并能正常恢复', () => {
    const {node, state} = start();
    const cancel = scheduleTranslationLoadingIndicator(node, state, true);
    vi.advanceTimersByTime(179);
    expect(node.querySelector('.fluent-read-loading')).toBeNull();
    cancel(); cancel();
    vi.advanceTimersByTime(500);
    expect(node.innerHTML).toBe('Source');
    const cleanup = scheduleTranslationLoadingIndicator(node, state, true);
    vi.advanceTimersByTime(180);
    expect(state.spinner?.isConnected).toBe(true);
    cleanup();
    vi.advanceTimersByTime(500);
    expect(node.querySelectorAll('.fluent-read-loading')).toHaveLength(1);
    restoreTranslation(node);
    expect(node.innerHTML).toBe('Source');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('悬浮即时显示，已经取消的请求没有计时器或 DOM 写入', () => {
    const {node, state} = start();
    scheduleTranslationLoadingIndicator(node, state, false)();
    expect(state.spinner?.isConnected).toBe(true);
    restoreTranslation(node);
    scheduleTranslationLoadingIndicator(node, state, true)();
    expect(node.innerHTML).toBe('Source');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('悬浮延迟模式在快速缓存命中时不插入 loading，慢请求到期后正常展示', () => {
    expect(FULL_PAGE_LOADING_DELAY_MS).toBe(180);
    expect(HOVER_LOADING_DELAY_MS).toBe(120);
    const fast = start();
    const cancelFast = scheduleTranslationLoadingIndicator(fast.node, fast.state, HOVER_LOADING_DELAY_MS);
    vi.advanceTimersByTime(HOVER_LOADING_DELAY_MS - 1);
    expect(fast.node.querySelector('.fluent-read-loading')).toBeNull();
    cancelFast();
    vi.advanceTimersByTime(500);
    expect(fast.node.querySelector('.fluent-read-loading')).toBeNull();
    restoreTranslation(fast.node);

    const slow = start();
    const cancelSlow = scheduleTranslationLoadingIndicator(slow.node, slow.state, HOVER_LOADING_DELAY_MS);
    vi.advanceTimersByTime(HOVER_LOADING_DELAY_MS);
    expect(slow.state.spinner?.isConnected).toBe(true);
    cancelSlow();
    restoreTranslation(slow.node);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['abort', 'detached', 'replaced', 'settled'] as const)('迟到回调不影响 %s 的 generation', reason => {
    const {node, state, generation} = start();
    scheduleTranslationLoadingIndicator(node, state, true);
    if (reason === 'abort') {
      // 已排入任务队列的回调可能赶上取消；即使 clearTimeout 无效也必须二次核对。
      vi.spyOn(window, 'clearTimeout').mockImplementation(() => {});
      state.controller.abort();
    } else if (reason === 'detached') node.remove();
    else if (reason === 'replaced') restoreTranslation(node);
    else markTranslationComplete(node, state, generation);
    vi.advanceTimersByTime(180);
    expect(node.querySelector('.fluent-read-loading')).toBeNull();
    if (getTranslationState(node)) restoreTranslation(node);
  });
});

function dispatchCancelableClick(target: Element): Event {
  const EventConstructor = (window as unknown as {Event: typeof Event}).Event;
  const event = new EventConstructor('click', {bubbles: true, cancelable: true});
  target.dispatchEvent(event);
  return event;
}

function dispatchActionKey(target: Element, key: 'Enter' | ' '): Event {
  const EventConstructor = (window as unknown as {Event: typeof Event}).Event;
  const event = new EventConstructor('keydown', {bubbles: true, cancelable: true});
  Object.defineProperty(event, 'key', {value: key});
  target.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  const {document, window} = parseHTML('<html><body><p id="target">Source</p></body></html>');
  Object.defineProperty(globalThis, 'document', {value: document, configurable: true});
  Object.defineProperty(globalThis, 'window', {value: window, configurable: true});
  mocks.config.animations = true;
  mocks.config.translationLoadingStyle = 'minimal';
  mocks.config.service = 'deepseek';
  mocks.config.customOpenAIProviders = [];
  mocks.config.compositeTranslationProviders = [];
  mocks.showPageNotice.mockReset();
});

afterEach(() => {
  Object.defineProperty(globalThis, 'document', {value: originalDocument, configurable: true});
  Object.defineProperty(globalThis, 'window', {value: originalWindow, configurable: true});
});

describe('全文翻译节点状态指示', () => {
  it.each([true, false])('受控重试返回 %s 时保留反馈，交由 runtime 排队与清理', accepted => {
    const target = document.getElementById('target')!;
    const retry = vi.fn(() => accepted);
    const wrapper = insertFailedTip(target, 'provider unavailable', retry);
    wrapper.querySelector<HTMLElement>('.fluent-read-retry')!.click();
    expect(retry).toHaveBeenCalledOnce();
    expect(wrapper.isConnected).toBe(true);
    expect(target.getAttribute('data-fr-translation-failed')).toBe('true');
  });
  it('失败节点可查看经过归类的原因，并安全重试', () => {
    const target = document.getElementById('target')!;
    const retry = vi.fn();

    const wrapper = insertFailedTip(target, 'quota exceeded', retry);

    expect(target.getAttribute('data-fr-translation-failed')).toBe('true');
    expect(target.hasAttribute('class')).toBe(false);
    expect(wrapper.getAttribute('data-fr-translation-owned')).toBe('true');
    expect(wrapper.querySelectorAll('svg')).toHaveLength(2);
    wrapper.querySelector<HTMLElement>('.fluent-read-reason')!.click();
    expect(mocks.showPageNotice).toHaveBeenCalledWith(
      '你的请求频率过高，被【DeepSeek】拒绝了，请稍后再试吧~',
      'error',
    );

    wrapper.querySelector<HTMLElement>('.fluent-read-retry')!.click();
    expect(retry).toHaveBeenCalledOnce();
    expect(wrapper.isConnected).toBe(false);
    expect(target.hasAttribute('data-fr-translation-failed')).toBe(false);
    expect(target.hasAttribute('class')).toBe(false);
  });

  it('用 SVG 节点保留失败图标，错误和服务名称只作为纯文本展示', () => {
    mocks.config.service = 'custom:markup';
    mocks.config.customOpenAIProviders = [{id: 'custom:markup', name: '<img src=x onerror=alert(1)>', endpoint: 'https://example.com', models: ['test']}];
    const target = document.getElementById('target')!;
    const wrapper = insertFailedTip(target, '<svg onload=alert(1)>quota exceeded', vi.fn());
    const icons = wrapper.querySelectorAll('svg');
    expect(icons).toHaveLength(2);
    for (const svg of icons) {
      expect(svg.namespaceURI).toBe('http://www.w3.org/2000/svg');
      expect(svg.getAttribute('viewBox')).toBe('0 0 40 40');
      expect(svg.querySelector('path')?.getAttribute('d')).toMatch(/^M[0-9]/u);
      expect(svg.querySelector('path')?.getAttribute('fill')).toBe('#428ADF');
    }
    expect(wrapper.querySelector('[onload], [onerror], img')).toBeNull();
    wrapper.querySelector<HTMLElement>('.fluent-read-reason')!.click();
    expect(mocks.showPageNotice).toHaveBeenCalledWith(expect.stringContaining('<img src=x onerror=alert(1)>'), 'error');
  });

  it('链接翻译失败时，错误图标和控件空白处只显示提示而不触发原链接', () => {
    document.body.innerHTML = '<a id="target" href="https://example.com/destination">Source</a>';
    const target = document.getElementById('target')!;
    const hostLinkClick = vi.fn();
    target.addEventListener('click', hostLinkClick);

    const wrapper = insertFailedTip(target, 'quota exceeded', vi.fn());
    const reason = wrapper.querySelector<HTMLElement>('.fluent-read-reason')!;
    const reasonIcon = reason.querySelector('svg')!;

    const iconClick = dispatchCancelableClick(reasonIcon);
    const wrapperClick = dispatchCancelableClick(wrapper);

    expect(reason.getAttribute('role')).toBeNull();
    expect(reason.getAttribute('tabindex')).toBeNull();
    expect(iconClick.defaultPrevented).toBe(true);
    expect(wrapperClick.defaultPrevented).toBe(true);
    expect(hostLinkClick).not.toHaveBeenCalled();
    expect(mocks.showPageNotice).toHaveBeenCalledOnce();
  });

  it('链接翻译失败时，点击重试图标不会触发原链接', () => {
    document.body.innerHTML = '<a id="target" href="https://example.com/destination">Source</a>';
    const target = document.getElementById('target')!;
    const hostLinkClick = vi.fn();
    const retry = vi.fn();
    target.addEventListener('click', hostLinkClick);

    const wrapper = insertFailedTip(target, 'provider unavailable', retry);
    const retryAction = wrapper.querySelector<HTMLElement>('.fluent-read-retry')!;
    const retryIcon = retryAction.querySelector('svg')!;
    const iconClick = dispatchCancelableClick(retryIcon);

    expect(retryAction.getAttribute('role')).toBeNull();
    expect(retryAction.getAttribute('tabindex')).toBeNull();
    expect(iconClick.defaultPrevented).toBe(true);
    expect(hostLinkClick).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledOnce();
    expect(wrapper.isConnected).toBe(false);
  });

  it('交互宿主内不创建嵌套的可聚焦按钮语义', () => {
    document.body.innerHTML = '<button id="target" type="button">Source</button>';
    const target = document.getElementById('target')!;
    const hostButtonClick = vi.fn();
    target.addEventListener('click', hostButtonClick);

    const wrapper = insertFailedTip(target, 'provider unavailable', vi.fn());
    const reason = wrapper.querySelector<HTMLElement>('.fluent-read-reason')!;
    const click = dispatchCancelableClick(reason);

    expect(reason.getAttribute('role')).toBeNull();
    expect(reason.getAttribute('tabindex')).toBeNull();
    expect(click.defaultPrevented).toBe(true);
    expect(hostButtonClick).not.toHaveBeenCalled();
    expect(mocks.showPageNotice).toHaveBeenCalledOnce();
  });

  it('失败操作支持键盘，并让扩展上下文失效的重试保留刷新提示', () => {
    const target = document.getElementById('target')!;
    const retry = vi.fn();
    const wrapper = insertFailedTip(target, 'Extension context invalidated.', retry);
    const retryAction = wrapper.querySelector<HTMLElement>('.fluent-read-retry')!;
    const reasonAction = wrapper.querySelector<HTMLElement>('.fluent-read-reason')!;

    expect(retryAction.getAttribute('role')).toBe('button');
    expect(retryAction.getAttribute('tabindex')).toBe('0');
    expect(reasonAction.getAttribute('role')).toBe('button');
    expect(reasonAction.getAttribute('tabindex')).toBe('0');

    const retryKey = dispatchActionKey(retryAction, 'Enter');
    const reasonKey = dispatchActionKey(reasonAction, ' ');

    expect(retryKey.defaultPrevented).toBe(true);
    expect(reasonKey.defaultPrevented).toBe(true);
    expect(retry).not.toHaveBeenCalled();
    expect(wrapper.isConnected).toBe(true);
    expect(mocks.showPageNotice).toHaveBeenCalledTimes(2);
    expect(mocks.showPageNotice).toHaveBeenLastCalledWith(
      '扩展已更新或重新加载，请刷新当前页面后再试。',
      'error',
    );
  });

  it('错误原因使用动态自定义服务的保存名称', () => {
    mocks.config.service = 'custom:team';
    mocks.config.customOpenAIProviders = [{
      id: 'custom:team',
      name: '团队模型网关',
      endpoint: 'https://gateway.example/v1',
      models: ['team-model'],
    }];
    const target = document.getElementById('target')!;
    insertFailedTip(target, 'quota exceeded', vi.fn())
      .querySelector<HTMLElement>('.fluent-read-reason')!
      .click();

    expect(mocks.showPageNotice).toHaveBeenCalledWith(
      '你的请求频率过高，被【团队模型网关】拒绝了，请稍后再试吧~',
      'error',
    );
  });

  it('组合错误反馈显示用户保存的名称', () => {
    mocks.config.service = 'composite:team';
    mocks.config.compositeTranslationProviders = [{id: mocks.config.service, name: '团队翻译组合', strategy: 'smart', services: ['google', 'openai'], timeoutMs: 12_000}];
    insertFailedTip(document.getElementById('target')!, 'quota exceeded', vi.fn()).querySelector<HTMLElement>('.fluent-read-reason')!.click();
    expect(mocks.showPageNotice).toHaveBeenCalledWith('你的请求频率过高，被【团队翻译组合】拒绝了，请稍后再试吧~', 'error');
  });

  it('加载指示在 Shadow Root 内渲染所选样式，并区分缓存命中', () => {
    const target = document.getElementById('target')!;
    const cached = insertLoadingSpinner(target, true);

    expect(cached.getAttribute('data-fr-translation-owned')).toBe('true');
    expect(cached.getAttribute('data-fr-loading-style')).toBe('minimal');
    expect(cached.getAttribute('data-fr-cache')).toBe('true');
    expect(cached.getAttribute('data-fr-motion')).toBe('animated');
    expect(cached.classList.contains('static')).toBe(false);
    expect(cached.shadowRoot).toBeNull();
  });

  it('总动画开关关闭时保留静态状态，并继续使用所选样式', () => {
    const target = document.getElementById('target')!;

    mocks.config.animations = false;
    mocks.config.translationLoadingStyle = 'sparkle';
    const staticSpinner = insertLoadingSpinner(target);
    expect(staticSpinner.getAttribute('data-fr-loading-style')).toBe('sparkle');
    expect(staticSpinner.getAttribute('data-fr-motion')).toBe('static');
    expect(staticSpinner.classList.contains('static')).toBe(false);
  });
});

describe('unknown 英语跳过的单键重试控件', () => {
  it('只创建一个重试按钮，不带错误原因，也不把宿主标成失败', () => {
    const target = document.getElementById('target')!;
    const retry = vi.fn(() => true);
    const wrapper = insertLanguageSkipRetryTip(target, retry);
    expect(wrapper.hasAttribute('data-fr-language-skip-retry')).toBe(true);
    expect(wrapper.querySelectorAll('.fluent-read-retry')).toHaveLength(1);
    expect(wrapper.querySelector('.fluent-read-reason')).toBeNull();
    expect(target.hasAttribute('data-fr-translation-failed')).toBe(false);
    wrapper.querySelector<HTMLElement>('.fluent-read-retry')!.click();
    expect(retry).toHaveBeenCalledOnce();
    expect(wrapper.isConnected).toBe(false);
  });

  it('重试被拒绝时保留按钮，再次插入不会叠加旧按钮，清理会移除控件', () => {
    const target = document.getElementById('target')!;
    const retry = vi.fn(() => false);
    const first = insertLanguageSkipRetryTip(target, retry);
    first.querySelector<HTMLElement>('.fluent-read-retry')!.click();
    expect(retry).toHaveBeenCalledOnce();
    expect(first.isConnected).toBe(true);
    insertLanguageSkipRetryTip(target, () => undefined);
    expect(target.querySelectorAll('.fluent-read-retry-wrapper')).toHaveLength(1);
    clearLanguageSkipRetryTip(target);
    expect(target.querySelectorAll('.fluent-read-retry-wrapper')).toHaveLength(0);
  });

  it('重试按钮可键盘触发且链接内不创建嵌套的按钮语义', () => {
    document.body.innerHTML = '<a id="target" href="https://example.com/destination">Read more</a>';
    const target = document.getElementById('target')!;
    const hostClick = vi.fn();
    target.addEventListener('click', hostClick);
    const retry = vi.fn();
    const wrapper = insertLanguageSkipRetryTip(target, retry);
    const action = wrapper.querySelector<HTMLElement>('.fluent-read-retry')!;
    expect(action.getAttribute('role')).toBeNull();
    const click = dispatchCancelableClick(action);
    expect(click.defaultPrevented).toBe(true);
    expect(hostClick).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledOnce();
    expect(wrapper.isConnected).toBe(false);
  });

  it('property: 任意重复插入/点击序列始终最多一个单键重试；返回 false 的点击永不移除控件', async () => {
    await forAll('单键重试控件重复序列', {
      seed: 0x1D1C470,
      runs: 24,
      make: random => Array.from({length: random.int(1, 8)}, () => ({
        result: random.pick([false, true, undefined] as const),
        click: random.bool(0.7),
      })),
    }, steps => {
      const target = document.getElementById('target')!;
      target.replaceChildren(document.createTextNode('查看更多'));
      let wrapper = insertLanguageSkipRetryTip(target, () => false);
      for (const step of steps) {
        if (step.click) {
          const previous = wrapper;
          // 用一个当次返回值的独立 wrapper 验证 true/undefined 移除、false 保留的既有契约。
          wrapper = insertLanguageSkipRetryTip(target, () => step.result);
          expect(previous.isConnected).toBe(false);
          wrapper.querySelector<HTMLElement>('.fluent-read-retry')!.click();
          expect(wrapper.isConnected).toBe(step.result === false);
          wrapper = insertLanguageSkipRetryTip(target, () => false);
        } else {
          wrapper = insertLanguageSkipRetryTip(target, () => false);
        }
        expect(target.querySelectorAll('.fluent-read-retry-wrapper')).toHaveLength(1);
        expect(target.querySelectorAll('.fluent-read-retry')).toHaveLength(1);
        expect(target.querySelector('.fluent-read-reason')).toBeNull();
      }
      // 最后状态永远只有新生成的单键控件，不带原因按钮。
      expect(target.querySelectorAll('.fluent-read-retry-wrapper')).toHaveLength(1);
      expect(target.querySelector('.fluent-read-reason')).toBeNull();
      expect(target.hasAttribute('data-fr-translation-failed')).toBe(false);
    });
  });

  it('property: 孤儿 owner 清理保留语言跳过控件，恢复原文清理才移除它', async () => {
    await forAll('语言跳过控件孤儿生命周期', {
      seed: 0x0B9A,
      runs: 16,
      make: random => random.int(1, 5),
    }, insertions => {
      const target = document.getElementById('target')!;
      target.replaceChildren(document.createTextNode('查看更多'));
      for (let index = 0; index < insertions; index += 1) insertLanguageSkipRetryTip(target, () => false);
      expect(target.querySelectorAll('[data-fr-language-skip-retry]')).toHaveLength(1);
      normalizeOrphanedTranslationOwner(target);
      expect(target.querySelectorAll('[data-fr-language-skip-retry]')).toHaveLength(1);
      expect(target.querySelectorAll('.fluent-read-retry')).toHaveLength(1);
      clearOrphanedTranslationArtifacts(target);
      expect(target.querySelector('[data-fr-language-skip-retry]')).toBeNull();
      expect(target.textContent).toBe('查看更多');
    });
  });
});

describe('重试按钮尺寸与居中', () => {
    const cssRule = (selector: string): string => {
        const start = pageStyles.indexOf(`${selector} {`);
        expect(start).toBeGreaterThanOrEqual(0);
        return pageStyles.slice(start, pageStyles.indexOf('}', start));
    };

    it('单键与双键共用的 wrapper 垂直居中，按钮字体和高度有上限', () => {
        const wrapperRule = cssRule('.fluent-read-retry-wrapper');
        expect(wrapperRule).toContain('align-items: center !important;');
        expect(wrapperRule).toContain('vertical-align: middle !important;');
        expect(wrapperRule).toContain('font-size: clamp(12px, 0.88em, 14px) !important;');
        const actionRule = cssRule('.fluent-read-failure-action');
        expect(actionRule).toContain('box-sizing: border-box !important;');
        expect(actionRule).toContain('max-height: 28px !important;');
        expect(actionRule).toContain('font-size: 1em !important;');
    });

    it('单独重试和重试加错误原因都使用同一套受限控件样式', () => {
        const single = document.getElementById('target')!;
        expect(insertLanguageSkipRetryTip(single, vi.fn()).querySelectorAll('.fluent-read-failure-action')).toHaveLength(1);
        single.replaceChildren();
        const double = document.getElementById('target')!;
        expect(insertFailedTip(double, 'quota exceeded', vi.fn()).querySelectorAll('.fluent-read-failure-action')).toHaveLength(2);
        for (const selector of ['.fluent-read-retry', '.fluent-read-reason']) {
            expect(double.querySelector(selector)?.classList.contains('fluent-read-failure-action')).toBe(true);
        }
    });
});
