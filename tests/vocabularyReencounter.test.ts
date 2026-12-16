import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {createExpressionIndex, iterateExpressionMatches, matchExpressions, reencounterSentence, reencounterSnapshot, reencounterTerm, type ReencounterEntry} from '@/src/features/vocabulary/domain/reencounter';
import {scanReadingExpressionsWork, type ReadingScan, type ReencounterOccurrence, type ScanEntry} from '@/src/features/vocabulary/content/readingText';
import {installReencounterScanner, isTranslationMutation, removeRangesForNode, REENCOUNTER_HIGHLIGHT} from '@/src/features/vocabulary/content/scanner';
import type {VocabularyEntry} from '@/src/features/vocabulary/learningModel';
import sharedRules from '@/src/ui/styles/vocabulary-reencounter.css?inline';
import {forAll} from './helpers/property';

const saved = (term: string, id = term): ReencounterEntry => ({id, term, sourceLanguage: 'en', reference: '', savedSentence: '', savedTitle: ''});
const find = (text: string, terms: string[]) => matchExpressions(text, createExpressionIndex(terms.map(term => saved(term))));

// Drain the same cooperative iterator used by the production scanner; no synchronous runtime-only facade.
function runReadingScan<E extends ScanEntry = ReencounterEntry>(...args: Parameters<typeof scanReadingExpressionsWork<E>>): ReadingScan<E> {
  const work = scanReadingExpressionsWork<E>(...args);
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}

function dom(html: string) {
  const {document, window} = parseHTML(`<html><head></head><body>${html}</body></html>`);
  Object.assign(window, {innerHeight: 800, CSS: {highlights: new Map()}, Highlight: class extends Set {},
    getComputedStyle: (element: Element) => ({display: element.getAttribute('data-display') || (/^(SPAN|EM|STRONG|B|I|SLOT)$/u.test(element.tagName) ? 'inline' : 'block'), visibility: element.getAttribute('data-visibility') || 'visible'}),
  });
  window.HTMLElement.prototype.getBoundingClientRect = function () {return {top: this.hasAttribute('data-current-far') || this.hasAttribute('data-far') ? 3000 : 100, bottom: this.hasAttribute('data-current-far') || this.hasAttribute('data-far') ? 3100 : 140, left: 0, right: 100, width: 100, height: 40} as DOMRect;};
  document.createRange = (() => {
    const range = {startContainer: null as unknown as Text, endContainer: null as unknown as Text, startOffset: 0, endOffset: 0,
      setStart(node: Text, offset: number) {range.startContainer = node; range.startOffset = offset;},
      setEnd(node: Text, offset: number) {range.endContainer = node; range.endOffset = offset;},
      getClientRects: () => [{left: 0, right: 100, top: range.startContainer.parentElement?.hasAttribute('data-range-far') ? 3000 : 100, bottom: range.startContainer.parentElement?.hasAttribute('data-range-far') ? 3020 : 120, width: 100, height: 20}],
      toString: () => range.startContainer.data.slice(range.startOffset, range.endOffset),
    };
    return range;
  }) as unknown as typeof document.createRange;
  return {document: document as unknown as Document, window};
}

afterEach(() => {vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();});

describe('saved expressions match real reading text', () => {
  it('normalizes repeated whitespace in a saved expression while preserving source offsets', () => {
    const index=createExpressionIndex([saved('take \t  off','flight')]),text='Please TAKE\nOFF now.';
    expect(matchExpressions(text,index)).toEqual([{entryId:'flight',start:7,end:15}]);
    expect(matchExpressions(text,index,Infinity)).toEqual([{entryId:'flight',start:7,end:15}]);
    // ASCII fast-path bails cleanly to Unicode stream on non-ASCII char after ASCII word or whitespace, and collapses mixed ASCII+NBSP whitespace.
    expect(matchExpressions('take \u00a0off now', index)).toEqual([{entryId: 'flight', start: 0, end: 9}]);
    expect(matchExpressions('arté art', createExpressionIndex([saved('art')]))).toEqual([{entryId: 'art', start: 5, end: 8}]);
    expect(matchExpressions('art art', createExpressionIndex([saved('art'), saved('art gallery')]), 1)).toEqual([{entryId: 'art', start: 0, end: 3}]);
  });
  it('keeps full single-ASCII matching equivalent to streaming through overlap, boundaries, whitespace and literal punctuation', () => {
    for (const [text, term] of [['aa a a', 'a a'], ['a a a', 'a a'], ['art2 2art artful art', 'art'],
      ['art cart art2 art.', 'art'], ['art', 'art'], ['(art) x(art)y', '(art)'], ['a+b(a) a+b(a)', 'a+b(a)'],
      ['We arrive on\n  time or ON\ttime.', 'on time'], ["don't don'ts", "don't"], ['nothing', 'art']]) {
      const index = createExpressionIndex([saved(term),saved(term.toUpperCase(),'duplicate')]);
      expect(matchExpressions(text,index,Infinity)).toEqual([...iterateExpressionMatches(text,index)].filter(Boolean));
    }
    const index = createExpressionIndex([saved('art')]); const normalize = vi.spyOn(String.prototype,'normalize'); normalize.mockClear();
    expect(matchExpressions('art '.repeat(1000),index,Infinity)).toHaveLength(1000); expect(normalize).not.toHaveBeenCalled();
    expect(matchExpressions('艺术 art',index,Infinity)).toEqual([{entryId:'art',start:3,end:6}]);
    expect(normalize).toHaveBeenCalled();
  });
  it('requires opt-in and preserves the independent collection preference', () => {
    expect(new Config().vocabularyReencounterEnabled).toBe(false);
    for (const bad of [undefined, null, 0, 'true', {}]) expect(normalizeConfig({vocabularyBookEnabled: true, vocabularyReencounterEnabled: bad}).vocabularyReencounterEnabled).toBe(false);
    expect(normalizeConfig({vocabularyBookEnabled: false, vocabularyReencounterEnabled: true})).toMatchObject({vocabularyBookEnabled: false, vocabularyReencounterEnabled: true});
  });
  it('matches whole words, keeps original coordinates and treats apostrophes and hyphens as word continuations', () => {
    expect(find("an art article, don't don'ts, state-of-the-art and art.", ['art', "don't", 'state-of-the-art']).map(match => match.entryId)).toEqual(['art', "don't", 'state-of-the-art', 'art']);
    expect(find('cart art2 2art artful', ['art'])).toEqual([]);
  });
  it('matches flexible whitespace, case and typography while preserving all UTF-16 offsets', () => {
    const text = '🙂 TAKE\n  for\tGRANTED; don’t re‑enter CAFÉ cafe\u0301.';
    const hits = find(text, ['take for granted', "don't", 're-enter', 'café']);
    expect(hits.map(hit => text.slice(hit.start, hit.end))).toEqual(['TAKE\n  for\tGRANTED', 'don’t', 're‑enter', 'CAFÉ', 'cafe\u0301']);
  });
  it('keeps the longest overlap, deduplicates equivalent entries, and supports literal punctuation and continuous CJK', () => {
    expect(find('Take for granted. A+B (x). 我喜欢学习中文。', ['take', 'take for granted', 'granted', 'A+B (x)', '学习中文']).map(hit => hit.entryId)).toEqual(['take for granted', 'A+B (x)', '学习中文']);
    const index = createExpressionIndex([saved('Art', 'first'), saved('art', 'second'), saved('   '), saved('!!!')]);
    expect(matchExpressions('art art', index, 1)).toEqual([{entryId: 'first', start: 0, end: 3}]);
    expect(matchExpressions('art', index, 0)).toEqual([]);
  });
  it('uses suffix links for shared prefixes without matching embedded Latin words', () => {
    expect(find('he hers she his. foo bar foo baz.', ['he', 'hers', 'she', 'his', 'foo bar', 'foo baz']).map(hit => hit.entryId)).toEqual(['he', 'hers', 'she', 'his', 'foo bar', 'foo baz']);
    expect(find('ushers', ['he', 'hers', 'she'])).toEqual([]);
    expect(find('abc abde bde', ['abc', 'abde', 'bde']).map(hit => hit.entryId)).toEqual(['abc', 'abde', 'bde']);
  });
  it('supports a full 5000-entry book and bounds only returned occurrences', () => {
    const entries = Array.from({length: 5000}, (_, i) => saved(`expression ${i}`));
    const index = createExpressionIndex(entries);
    expect(matchExpressions('Use expression 4999 and expression 2 today.', index).map(hit => hit.entryId)).toEqual(['expression 4999', 'expression 2']);
  });
  it('extracts the real surrounding sentence and limits long context', () => {
    const text = 'Previous. We take it for granted! Next.';
    const start = text.indexOf('take');
    expect(reencounterSentence(text, start, start + 4)).toBe('We take it for granted!');
    expect(reencounterSentence('plain art here', 6, 9)).toBe('plain art here');
    expect(reencounterSentence('x'.repeat(2000), 1000, 1003)).toHaveLength(803);
    expect(reencounterSentence('art.', 0, 3)).toBe('art.');
  });
  it('keeps saved context and references separate and leaves the original review data intact', () => {
    const entry = {id: 'id', term: 'art', sourceLanguage: 'en', contexts: [{text: 'An art lesson.', pageTitle: 'Old page', capturedAt: 2}, {text: 'unrelated', capturedAt: 3}],
      translations: {zh: {text: '艺术', updatedAt: 1}, en: {text: 'creative work', updatedAt: 2}}, status: 'new', reviewCount: 0} as unknown as VocabularyEntry;
    const before = JSON.stringify(entry);
    expect(reencounterSnapshot(entry)).toEqual({...saved('art', 'id'), reference: 'creative work', savedSentence: 'An art lesson.', savedTitle: 'Old page', status: 'new', masteryLevel: 0, nextReviewAt: null, due: false});
    expect(reencounterTerm(entry)).toEqual({...saved('art', 'id'), status: 'new', masteryLevel: 0, nextReviewAt: null, due: false});
    expect(reencounterSnapshot({...entry, contexts: [], translations: {}})).toEqual({...saved('art', 'id'), status: 'new', masteryLevel: 0, nextReviewAt: null, due: false});
    expect(reencounterSnapshot({...entry, contexts: [{text: 'Art matters.', capturedAt: 1}]}).savedTitle).toBe('');
    expect(reencounterSnapshot({...entry, term: '学习中文', contexts: [{text: '我每天学习中文。', capturedAt: 1}]}).savedSentence).toBe('我每天学习中文。');
    expect(JSON.stringify(entry)).toBe(before);
  });
});

describe('reading index reuse keeps fresh records and ordered matching inputs', () => {
  it('reuses an unchanged 5000-entry index while keeping paint until the next commit rescans fresh metadata and DOM', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p>expression 4999.</p>'); const changed = vi.fn();
    const scanner = installReencounterScanner(document, {changed, open: vi.fn()});
    const entries = Array.from({length: 5000}, (_, i) => saved(`expression ${i}`));
    scanner.setEntries(entries); await vi.advanceTimersByTimeAsync(180);
    const previous = changed.mock.calls.at(-1)![0][0].entry;
    const next = entries.map(entry => ({...entry, sourceLanguage: 'fr', reference: 'fresh reference', savedSentence: 'Fresh saved sentence.', savedTitle: 'Fresh title'}));
    document.querySelector('p')!.textContent = 'A new expression 4999 sentence.';
    const normalize = vi.spyOn(String.prototype, 'normalize'); scanner.setEntries(next);
    // 词条集合未变：复用索引，且不清屏——旧绘制保留到下一次 commit 原子替换。
    expect(normalize).not.toHaveBeenCalled(); expect(changed.mock.calls.at(-1)![0]).toHaveLength(1);
    expect(window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)?.size).toBe(1);
    next[4999].sourceLanguage = 'caller mutation';
    await vi.advanceTimersByTimeAsync(180);
    const [hit] = changed.mock.calls.at(-1)![0];
    expect(hit.sentence).toBe('A new expression 4999 sentence.');
    expect(hit.entry).toEqual({...entries[4999], sourceLanguage: 'fr', reference: 'fresh reference', savedSentence: 'Fresh saved sentence.', savedTitle: 'Fresh title'});
    expect(hit.entry).not.toBe(previous); expect(hit.entry).not.toBe(next[4999]); scanner.dispose();
  });
  it.each([
    {name: 'identity', before: [saved('art', 'a')], next: [saved('art', 'b')], ids: ['b']},
    {name: 'raw expression', before: [saved('art', 'a')], next: [saved('craft', 'a')], ids: ['a']},
    {name: 'added expression', before: [saved('art', 'a')], next: [saved('art', 'a'), saved('craft', 'b')], ids: ['a', 'b']},
    {name: 'removed expression', before: [saved('art', 'a'), saved('craft', 'b')], next: [saved('art', 'a')], ids: ['a']},
    {name: 'normalized duplicate priority', before: [saved('Art', 'a'), saved('art', 'b')], next: [saved('art', 'b'), saved('Art', 'a')], ids: ['b']},
    {name: 'Unicode spelling', before: [saved('café', 'a')], next: [saved('cafe\u0301', 'a')], ids: ['a']},
  ])('rebuilds after an in-place $name change and publishes the new matches', async ({before, next, ids}) => {
    vi.useFakeTimers(); const {document} = dom('<p>art craft café.</p>'); const changed = vi.fn();
    const scanner = installReencounterScanner(document, {changed, open: vi.fn()});
    scanner.setEntries(before); await vi.advanceTimersByTimeAsync(180);
    // 保留同一个数组及已有条目对象，验证不是仅凭引用身份判断词书变更。
    before.splice(next.length);
    next.forEach((entry, i) => {if (before[i]) Object.assign(before[i], entry); else before.push(entry);});
    const normalize = vi.spyOn(String.prototype, 'normalize'); scanner.setEntries(before);
    expect(normalize).toHaveBeenCalled(); await vi.advanceTimersByTimeAsync(180);
    expect(changed.mock.calls.at(-1)![0].map((hit: {entry: ReencounterEntry}) => hit.entry.id)).toEqual(ids);
    scanner.dispose();
  });
  it.each(['art', 'craft'])('keeps private compiled inputs when a delivered entry is mutated before replacing it with %s', async term => {
    vi.useFakeTimers(); const {document} = dom('<p>art craft.</p>'); const changed = vi.fn();
    const scanner = installReencounterScanner(document, {changed, open: vi.fn()});
    scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    Object.assign(changed.mock.calls.at(-1)![0][0].entry, saved('craft'));
    const normalize = vi.spyOn(String.prototype, 'normalize'); scanner.setEntries([saved(term)]);
    expect(normalize.mock.calls.length > 0).toBe(term === 'craft');
    await vi.advanceTimersByTimeAsync(180);
    const [hit] = changed.mock.calls.at(-1)![0]; expect(hit.entry).toEqual(saved(term)); expect(hit.ranges[0].toString()).toBe(term);
    scanner.dispose();
  });
  it('keeps the newest reentrant replacement and ignores all updates after disposal', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p>art craft.</p>'); let replace = false;
    let scanner!: ReturnType<typeof installReencounterScanner>; const changed = vi.fn(hits => {
      if (replace && hits.length) {replace = false; scanner.setEntries([saved('craft')]);}
    });
    scanner = installReencounterScanner(document, {changed, open: vi.fn()});
    scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    replace = true; scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    await vi.advanceTimersByTimeAsync(180);
    expect(changed.mock.calls.at(-1)![0].map((hit: {entry: ReencounterEntry}) => hit.entry.term)).toEqual(['craft']);
    const normalize = vi.spyOn(String.prototype, 'normalize'); scanner.setEntries([saved('craft')]); expect(normalize).not.toHaveBeenCalled();
    scanner.dispose(); const calls = changed.mock.calls.length;
    scanner.setEntries([saved('art')]); await vi.runAllTimersAsync();
    expect(changed).toHaveBeenCalledTimes(calls); expect(window.CSS.highlights.has(REENCOUNTER_HIGHLIGHT)).toBe(false);
  });
});

describe('paint-only reading text and lifecycle', () => {
  it('reuses verified document rules, owns only missing shadow rules and preserves the shared stylesheet on disposal', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p>art</p><div id="host"></div>');
    const shared = document.createElement('style'); shared.id = 'fluent-read-page-styles'; shared.textContent = sharedRules; document.documentElement.append(shared);
    const root = document.getElementById('host')!.attachShadow({mode: 'open'}); root.innerHTML = '<p>art</p>';
    const scanner = installReencounterScanner(document, {changed: vi.fn(), open: vi.fn()});
    scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    expect(window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)?.size).toBe(2);
    expect(document.querySelectorAll('[data-fr-reencounter-style]')).toHaveLength(0);
    expect(root.querySelector('[data-fr-reencounter-style]')?.textContent).toBe(sharedRules);
    scanner.dispose(); expect(shared.isConnected).toBe(true); expect(root.querySelector('[data-fr-reencounter-style]')).toBeNull();
  });
  it('uses fallback drawing rules when an unrelated host stylesheet has the common id', async () => {
    vi.useFakeTimers(); const {document} = dom('<p>art</p>'); const unrelated = document.createElement('style');
    unrelated.id = 'fluent-read-page-styles'; unrelated.textContent = 'p {color: red}'; document.documentElement.append(unrelated);
    const scanner = installReencounterScanner(document, {changed: vi.fn(), open: vi.fn()}); scanner.setEntries([saved('art')]);
    await vi.advanceTimersByTimeAsync(180); expect(document.querySelector('[data-fr-reencounter-style]')?.textContent).toBe(sharedRules);
    scanner.dispose(); expect(unrelated.isConnected).toBe(true); expect(unrelated.textContent).toBe('p {color: red}');
  });
  it('retires its document fallback after verified common rules arrive and restores it if those rules leave', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p>art</p>'); const scanner = installReencounterScanner(document, {changed: vi.fn(), open: vi.fn()});
    scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180); expect(document.querySelectorAll('[data-fr-reencounter-style]')).toHaveLength(1);
    const shared = document.createElement('style'); shared.id = 'fluent-read-page-styles'; shared.textContent = sharedRules; document.documentElement.append(shared);
    scanner.refresh(); await vi.advanceTimersByTimeAsync(180); expect(document.querySelectorAll('[data-fr-reencounter-style]')).toHaveLength(0);
    expect(window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)?.size).toBe(1);
    shared.remove(); scanner.refresh(); await vi.advanceTimersByTimeAsync(180);
    expect(document.querySelectorAll('[data-fr-reencounter-style]')).toHaveLength(1); scanner.dispose();
  });
  it('joins inline text, separates blocks and protected regions and leaves native nodes and markup unchanged', () => {
    const {document} = dom('<p id="a">We <em>take for</em> granted. <a href="#">art</a> art.</p><p>take</p><p>for granted</p><p>take<br>for granted</p><pre>art</pre><p hidden>art</p><p translate="no">art</p><div contenteditable>art</div><p data-display="none">art</p><p data-visibility="hidden">art</p><p data-visibility="collapse">art</p><div data-fr-translation-owned="true">art</div><p data-far>art</p><p><span></span>art</p>');
    const before = document.body.innerHTML; const native = document.querySelector('em')!.firstChild;
    const terms = [saved('take for granted'), saved('art'), saved('takefor granted')];
    const result = runReadingScan(document, terms, createExpressionIndex(terms));
    expect(result.occurrences.map(item => item.entry.term)).toEqual(['take for granted', 'art', 'art']);
    expect(result.occurrences[0].ranges.map(range => range.toString())).toEqual(['take for', ' granted']);
    expect(document.body.innerHTML).toBe(before); expect(document.querySelector('em')!.firstChild).toBe(native);
    expect(result.occurrences.every(hit => hit.entry.term !== 'takefor granted')).toBe(true);
  });
  it('collects open shadow roots and ignores plugin roots', () => {
    const {document} = dom('<div id="host"></div><div id="fluent-read-own">art</div><div id="empty"></div>');
    const root = document.getElementById('host')!.attachShadow({mode: 'open'});
    root.innerHTML = '<p>We like art.</p>';
    const terms = [saved('art')];
    const result = runReadingScan(document, terms, createExpressionIndex(terms));
    expect(result.roots).toEqual([document, root]); expect(result.occurrences).toHaveLength(1); expect(result.occurrences[0].root).toBe(root);
  });
  it('handles direct shadow text, slot projection and fallback text without losing native ownership', () => {
    const {document} = dom('<div id="host"><span id="assigned">Art matters.</span></div><p><span data-range-far>art</span></p>');
    document.body.append(document.createTextNode(''), document.createComment('art'));
    const host = document.getElementById('host')!; const root = host.attachShadow({mode: 'open'});
    root.innerHTML = 'Direct art text.<slot></slot><slot id="fallback">Fallback art text.</slot>';
    const assigned = document.getElementById('assigned')!;
    Object.defineProperty(root.querySelector('slot'), 'assignedNodes', {value: () => [assigned]});
    Object.defineProperty(root.querySelector('#fallback'), 'assignedNodes', {value: () => []});
    const terms = [saved('art')]; const result = runReadingScan(document, terms, createExpressionIndex(terms));
    expect(result.occurrences).toHaveLength(3);
    expect(result.occurrences.map(item => item.root)).toEqual([root, document, root]);
  });
  it('returns no ranges without a body, and limits nearby occurrences to 300', () => {
    const {document} = dom('<p>'+ 'art '.repeat(400) +'</p>');
    const terms = [saved('art')];
    expect(runReadingScan(document, terms, createExpressionIndex(terms)).occurrences).toHaveLength(300);
    document.body.remove();
    // linkedom 会补建空 body；这里模拟真实 HTML 尚无 body 或 XML 文档的入口。
    Object.defineProperty(document, 'body', {value: null});
    expect(runReadingScan(document, terms, createExpressionIndex(terms))).toEqual({occurrences: [], roots: [document]});
  });
  it('adds only owned drawing styles, keeps other highlights and cancels pending work on disposal', async () => {
    vi.useFakeTimers();
    const {document, window} = dom('<p>We take for granted.</p>');
    const foreign = new Set(); window.CSS.highlights.set('site-owned', foreign as unknown as Highlight);
    const changed = vi.fn(); const open = vi.fn();
    const scanner = installReencounterScanner(document, {changed, open});
    scanner.setEntries([saved('take for granted')]);
    scanner.refresh(); scanner.refresh(); await vi.advanceTimersByTimeAsync(180);
    expect(window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)?.size).toBe(1);
    expect(document.querySelectorAll('[data-fr-reencounter-style]')).toHaveLength(1);
    expect(changed.mock.calls.at(-1)?.[0]).toHaveLength(1);
    scanner.refresh(); scanner.dispose(); scanner.dispose(); await vi.runAllTimersAsync();
    expect(document.querySelectorAll('[data-fr-reencounter-style]')).toHaveLength(0);
    expect(window.CSS.highlights.has(REENCOUNTER_HIGHLIGHT)).toBe(false); expect(window.CSS.highlights.get('site-owned')).toBe(foreign);
  });
  it('updates changed text, cleans disconnected shadow roots and cannot mistake its own UI for new reading content', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p>art matters.</p><div id="host"></div>');
    const host = document.getElementById('host')!; const root = host.attachShadow({mode: 'open'}); root.innerHTML = '<p>art again.</p>';
    const changed = vi.fn(); const scanner = installReencounterScanner(document, {changed, open: vi.fn()}); scanner.setEntries([saved('art')]);
    await vi.advanceTimersByTimeAsync(180); expect(window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)?.size).toBe(2);
    const own = document.createElement('div'); own.setAttribute('data-fluent-read-ui', 'test'); own.textContent = 'art'; document.body.appendChild(own);
    await Promise.resolve(); await vi.advanceTimersByTimeAsync(200); expect(changed.mock.calls.at(-1)?.[0]).toHaveLength(2);
    document.querySelector('p')!.textContent = 'Nothing saved.'; host.remove();
    await Promise.resolve(); await vi.advanceTimersByTimeAsync(200);
    expect(window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)?.size).toBe(0); expect(root.querySelector('[data-fr-reencounter-style]')).toBeNull();
    scanner.dispose();
  });
  it('opens only plain-text hits with collapsed selection and never prevents host clicks', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p id="text">art matters.</p><a id="link">art</a><label id="lbl">art</label><summary id="sum">art</summary><div id="tab" role="tab">art</div><div id="fluent-read-overlay">art</div>');
    let collapsed = true; document.getSelection = (() => ({isCollapsed: collapsed})) as unknown as typeof document.getSelection;
    const open = vi.fn(); const scanner = installReencounterScanner(document, {changed: vi.fn(), open}); scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    const click = (target: EventTarget = document.getElementById('text')!, extra = {}) => {
      const event = new window.Event('click', {bubbles: true, composed: true, cancelable: true});
      Object.assign(event, {button: 0, detail: 1, clientX: 10, clientY: 110, ...extra}); target.dispatchEvent(event); return event;
    };
    expect(click().defaultPrevented).toBe(false); expect(open).toHaveBeenCalledTimes(1);
    for (const extra of [{button: 1}, {detail: 2}, {ctrlKey: true}, {altKey: true}, {shiftKey: true}, {metaKey: true}, {clientX: 500}, {clientY: 10}]) click(undefined, extra);
    collapsed = false; click(); collapsed = true;
    for (const id of ['link', 'lbl', 'sum', 'tab', 'fluent-read-overlay']) click(document.getElementById(id)!);
    click(document);
    const cancelled = new window.Event('click', {bubbles: true, cancelable: true}); cancelled.preventDefault(); document.querySelector('p')!.dispatchEvent(cancelled);
    const stale = document.getElementById('text')!.firstChild!;
    document.getElementById('text')!.replaceChildren(document.createTextNode('art matters.'));
    expect(stale.isConnected).toBe(false); click();
    expect(open).toHaveBeenCalledTimes(1); scanner.dispose(); click(); expect(open).toHaveBeenCalledTimes(1);
  });
  it('provides readable occurrences in browsers without native painting and leaves replaced highlights owned by the site', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p>art</p>');
    (window as unknown as {Highlight?: unknown}).Highlight = undefined; const changed = vi.fn(); const scanner = installReencounterScanner(document, {changed, open: vi.fn()});
    scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180); expect(changed.mock.calls.at(-1)?.[0]).toHaveLength(1); expect(document.querySelector('[data-fr-reencounter-style]')).toBeNull(); scanner.dispose();
    (window as unknown as {Highlight?: unknown}).Highlight = class extends Set {}; const second = installReencounterScanner(document, {changed, open: vi.fn()}); second.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    const site = new Set(); window.CSS.highlights.set(REENCOUNTER_HIGHLIGHT, site as unknown as Highlight); second.dispose(); expect(window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)).toBe(site);
  });
  it('supports a document without a head and rejects a queued scan after disposal', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p>art</p>'); document.head.remove();
    const timer = vi.spyOn(window, 'setTimeout'); const changed = vi.fn();
    const scanner = installReencounterScanner(document, {changed, open: vi.fn()}); scanner.setEntries([saved('art')]);
    const queued = timer.mock.calls[0][0] as () => void;
    await vi.advanceTimersByTimeAsync(180); expect(document.documentElement.querySelector('[data-fr-reencounter-style]')).not.toBeNull();
    scanner.dispose(); const calls = changed.mock.calls.length; queued(); expect(changed).toHaveBeenCalledTimes(calls);
    timer.mockRestore();
  });
});


describe('bounded reading ownership and fault cleanup', () => {
  it('reads 20,000 nested inline elements through the production work iterator without changing text identity', () => {
    const {document} = dom('<p id="deep">Before </p><p>Second art.</p>');
    const owner = document.getElementById('deep')!; let leaf = owner;
    for (let i = 0; i < 20_000; i++) {const child = document.createElement('span'); leaf.append(child); leaf = child;}
    const native = document.createTextNode('art'); leaf.append(native); owner.append(document.createTextNode(' after.'));
    const terms = [saved('art')];
    const result = runReadingScan(document, terms, createExpressionIndex(terms));
    expect(result.occurrences.map(hit => hit.sentence)).toEqual(['Before art after.', 'Second art.']);
    expect(result.occurrences.map(hit => hit.ranges[0].toString())).toEqual(['art', 'art']);
    expect(leaf.firstChild).toBe(native); expect(native.data).toBe('art');
  });
  it('ends shadow and block groups before later siblings while keeping assigned text in its native root', () => {
    const {document} = dom('<p>Before <span id="host"><i id="assigned">Assigned art.</i></span> After art.</p><p>Last art.</p>');
    const host = document.getElementById('host')!; const root = host.attachShadow({mode: 'open'});
    root.innerHTML = '<em>Shadow art.</em><slot></slot><slot id="fallback">Fallback art.</slot>';
    const assigned = document.getElementById('assigned')!;
    Object.defineProperty(root.querySelector('slot'), 'assignedNodes', {value: () => [assigned]});
    Object.defineProperty(root.querySelector('#fallback'), 'assignedNodes', {value: () => []});
    const terms = [saved('Before'), saved('art'), saved('Before Shadow'), saved('art After'), saved('art Last')];
    const result = runReadingScan(document, terms, createExpressionIndex(terms));
    expect(result.occurrences.map(hit => hit.entry.term)).toEqual(['Before', 'art', 'art', 'art', 'art', 'art']);
    expect(result.occurrences.map(hit => hit.sentence)).toEqual(['Before', 'Shadow art.', 'Assigned art.', 'Fallback art.', 'After art.', 'Last art.']);
    expect(result.occurrences.map(hit => hit.root)).toEqual([document, root, document, root, document, document]);
    expect(result.roots).toEqual([document, root]);
  });
  it('skips all page and range work for an empty or unusable expression index', () => {
    const {document, window} = dom('<p>We like art.</p><div id="host"></div>');
    document.getElementById('host')!.attachShadow({mode: 'open'}).innerHTML = '<p>art</p>';
    const style = vi.spyOn(window, 'getComputedStyle'); const geometry = vi.spyOn(window.HTMLElement.prototype, 'getBoundingClientRect');
    const range = vi.spyOn(document, 'createRange');
    for (const entries of [[], [saved('!!!')]]) expect(runReadingScan(document, entries, createExpressionIndex(entries))).toEqual({occurrences: [], roots: [document]});
    expect(style).not.toHaveBeenCalled(); expect(geometry).not.toHaveBeenCalled(); expect(range).not.toHaveBeenCalled();
  });
  it('removes unused drawing styles and observes a later nonempty book without keeping old shadow resources', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p>art</p><div id="host"></div>');
    const root = document.getElementById('host')!.attachShadow({mode: 'open'}); root.innerHTML = '<p>art</p>';
    const scanner = installReencounterScanner(document, {changed: vi.fn(), open: vi.fn()});
    scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    expect(window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)?.size).toBe(2);
    scanner.setEntries([]); await vi.advanceTimersByTimeAsync(180);
    expect(document.querySelector('[data-fr-reencounter-style]')).toBeNull(); expect(root.querySelector('[data-fr-reencounter-style]')).toBeNull();
    expect(window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)?.size).toBe(0);
    scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    expect(window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)?.size).toBe(2); scanner.dispose();
  });
  it('ignores entry updates after disposal without compiling their fields or notifying the closed UI', () => {
    const {document} = dom('<p>art</p>'); const changed = vi.fn();
    const scanner = installReencounterScanner(document, {changed, open: vi.fn()}); scanner.dispose();
    const entries = [saved('art')]; Object.defineProperty(entries[0], 'term', {get: () => {throw new Error('closed book read');}});
    expect(() => scanner.setEntries(entries)).not.toThrow(); expect(changed).toHaveBeenCalledTimes(1);
  });
  it('isolates changed callback failures during entry replacement, painting and complete disposal', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p>art</p>');
    const scanner = installReencounterScanner(document, {changed: () => {throw new Error('closed UI');}, open: vi.fn()});
    expect(() => scanner.setEntries([saved('art')])).not.toThrow(); await vi.advanceTimersByTimeAsync(180);
    expect(window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)?.size).toBe(1);
    expect(() => scanner.dispose()).not.toThrow(); expect(document.querySelector('[data-fr-reencounter-style]')).toBeNull();
    expect(window.CSS.highlights.has(REENCOUNTER_HIGHLIGHT)).toBe(false); await vi.runAllTimersAsync();
  });
  it('delivers empty entry replacement without recursively echoing the same public callback', async () => {
    vi.useFakeTimers(); const {document} = dom('<p>art</p>'); const terms = [saved('art')];
    let scanner!: ReturnType<typeof installReencounterScanner>; let depth = 0; let maxDepth = 0; let calls = 0;
    scanner = installReencounterScanner(document, {changed: next => {
      depth++; maxDepth = Math.max(maxDepth, depth); calls++;
      if (!next.length && calls < 25) scanner.setEntries(terms);
      depth--;
    }, open: vi.fn()});
    scanner.setEntries(terms); expect(maxDepth).toBe(1); expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(180); expect(calls).toBe(2); scanner.dispose();
  });
  it('queues disposal notification after the active callback and leaves no paint or owned styles', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p>art</p>');
    let scanner!: ReturnType<typeof installReencounterScanner>; let depth = 0; let maxDepth = 0; const counts: number[] = [];
    scanner = installReencounterScanner(document, {changed: next => {
      depth++; maxDepth = Math.max(maxDepth, depth); counts.push(next.length);
      if (next.length) scanner.dispose(); depth--;
    }, open: vi.fn()});
    scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    expect(maxDepth).toBe(1); expect(counts).toEqual([0, 1, 0]);
    expect(window.CSS.highlights.has(REENCOUNTER_HIGHLIGHT)).toBe(false); expect(document.querySelector('[data-fr-reencounter-style]')).toBeNull();
  });
  it('protects private hit records from an observer changing its notification array', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p id="text">art</p>'); const open = vi.fn();
    document.getSelection = (() => ({isCollapsed: true})) as unknown as typeof document.getSelection;
    const scanner = installReencounterScanner(document, {changed: next => {next.length = 0;}, open});
    scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    const event = new window.Event('click', {bubbles: true}); Object.assign(event, {button: 0, clientX: 10, clientY: 110});
    document.getElementById('text')!.dispatchEvent(event); expect(open).toHaveBeenCalledTimes(1); scanner.dispose();
  });
  it('lets later host click handlers run when an optional card callback throws', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p id="text">art</p>');
    document.getSelection = (() => ({isCollapsed: true})) as unknown as typeof document.getSelection;
    const scanner = installReencounterScanner(document, {changed: vi.fn(), open: () => {throw new Error('card failed');}});
    scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    const host = vi.fn(); document.addEventListener('click', host);
    const event = new window.Event('click', {bubbles: true, cancelable: true}); Object.assign(event, {button: 0, clientX: 10, clientY: 110});
    expect(() => document.getElementById('text')!.dispatchEvent(event)).not.toThrow(); expect(host).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(false); scanner.dispose();
  });
  it('stops reading geometry after the first visible rectangle for painting and plain-text clicks', async () => {
    vi.useFakeTimers(); const {document, window} = dom('<p id="text">art</p>');
    const create = document.createRange; let reads = 0;
    vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = create();
      range.getClientRects = (() => ({*[Symbol.iterator]() {
        reads++; yield {left: 0, right: 100, top: 100, bottom: 120, width: 100, height: 20};
        throw new Error('unneeded geometry tail');
      }})) as typeof range.getClientRects;
      return range;
    });
    const terms = [saved('art')]; expect(runReadingScan(document, terms, createExpressionIndex(terms)).occurrences).toHaveLength(1);
    expect(reads).toBe(1);
    document.getSelection = (() => ({isCollapsed: true})) as unknown as typeof document.getSelection;
    const open = vi.fn(); const scanner = installReencounterScanner(document, {changed: vi.fn(), open});
    scanner.setEntries(terms); await vi.advanceTimersByTimeAsync(180); expect(reads).toBe(2);
    const event = new window.Event('click', {bubbles: true}); Object.assign(event, {button: 0, clientX: 10, clientY: 110});
    document.getElementById('text')!.dispatchEvent(event); expect(reads).toBe(3); expect(open).toHaveBeenCalledTimes(1); scanner.dispose();
  });
});

describe('reading work stops and yields before blocking the page', () => {
  it('does no normalization for a zero limit or an empty expression index', () => {
    const index = createExpressionIndex([saved('art')]); const empty = createExpressionIndex([]);
    const normalize = vi.spyOn(String.prototype, 'normalize'); const source = 'art '.repeat(20_000);
    expect(matchExpressions(source, index, 0)).toEqual([]); expect(matchExpressions(source, empty, 1)).toEqual([]);
    expect(normalize).not.toHaveBeenCalled();
  });
  it('stops normalization after one settled match instead of reading a huge whitespace and match tail', () => {
    const index = createExpressionIndex([saved('art')]); const normalize = vi.spyOn(String.prototype, 'normalize');
    expect(matchExpressions('art' + ' '.repeat(20_000) + 'art '.repeat(20_000), index, 1)).toEqual([{entryId: 'art', start: 0, end: 3}]);
    expect(normalize.mock.calls.length).toBeLessThanOrEqual(8);
  });
  it('waits for the longest expression before a result limit while leaving the later reading tail untouched', () => {
    const index = createExpressionIndex([saved('art'), saved('art gallery'), saved('gallery')]);
    const normalize = vi.spyOn(String.prototype, 'normalize');
    expect(matchExpressions('Art gallery. ' + 'art '.repeat(20_000), index, 1)).toEqual([{entryId: 'art gallery', start: 0, end: 11}]);
    expect(normalize.mock.calls.length).toBeLessThanOrEqual(16);
  });
  it('preserves stable raw-coordinate ties and case expansion at a limited longest match', () => {
    const index = createExpressionIndex([saved('中\u0301', 'accent'), saved('中', 'plain'), saved('İ'), saved('İ.')]);
    expect(matchExpressions('中\u0301 İ. 中\u0301', index, Infinity)).toEqual([
      {entryId: 'plain', start: 0, end: 2}, {entryId: 'İ.', start: 3, end: 5}, {entryId: 'plain', start: 6, end: 8},
    ]);
    expect(matchExpressions('中\u0301 İ.', index, 1)).toEqual([{entryId: 'plain', start: 0, end: 2}]);
  });
  it('settles expressions sharing a grapheme start by original end and discovery order', () => {
    expect(find('中\u0301文', ['中', '\u0301文'])).toEqual([{entryId: '\u0301文', start: 0, end: 3}]);
    expect(find('文\u0301a', ['文\u0301a', '\u0301a'])).toEqual([{entryId: '文\u0301a', start: 0, end: 3}]);
    expect(find('中\u0301文\u0301', ['中\u0301文\u0301', '\u0301文'])).toEqual([{entryId: '\u0301文', start: 0, end: 4}]);
    expect(find('中\u0301文\u0301', ['中\u0301文\u0301', '\u0301文\u0301'])).toEqual([{entryId: '中\u0301文\u0301', start: 0, end: 4}]);
  });
  it('allows independent work iterators to pause and close without consuming the remaining source', () => {
    expect([...iterateExpressionMatches('art', createExpressionIndex([]))]).toEqual([]);
    const index = createExpressionIndex([saved('中'), saved('文')]);
    const first = iterateExpressionMatches('中文中', index); const second = iterateExpressionMatches('文中', index);
    const normalize = vi.spyOn(String.prototype, 'normalize');
    let step = first.next(); while (!step.done && !step.value) step = first.next();
    expect(step.value).toEqual({entryId: '中', start: 0, end: 1});
    first.return(undefined); const reads = normalize.mock.calls.length;
    expect(first.next().done).toBe(true); expect(normalize).toHaveBeenCalledTimes(reads);
    expect([...second].filter(Boolean)).toEqual([{entryId: '文', start: 0, end: 1}, {entryId: '中', start: 1, end: 2}]);
  });
  it('caps visible occurrences after geometry filtering, so an offscreen inline prefix cannot hide later visible hits', () => {
    const {document} = dom('<p>' + '<span data-range-far>art </span>'.repeat(350) + '<em>art art</em></p>');
    const terms = [saved('art')]; const native = document.querySelector('em')!.firstChild; const before = document.body.innerHTML;
    const result = runReadingScan(document, terms, createExpressionIndex(terms));
    expect(result.occurrences.map(hit => hit.ranges.map(range => range.toString()))).toEqual([['art'], ['art']]);
    expect(result.occurrences.every(hit => hit.ranges[0].startContainer === native)).toBe(true);
    expect(document.body.innerHTML).toBe(before);
  });
  it('does not build and sort all candidate records for a long reading with a one-result limit', () => {
    const index = createExpressionIndex([saved('art')]); const sort = Array.prototype.sort; const sizes: number[] = [];
    vi.spyOn(Array.prototype, 'sort').mockImplementation(function (this: any[], compare) {
      if (this[0]?.entryId === 'art') sizes.push(this.length);
      return sort.call(this, compare);
    });
    expect(matchExpressions('art '.repeat(20_000), index, 1)).toEqual([{entryId: 'art', start: 0, end: 3}]);
    expect(sizes).toEqual([]);
  });
  function sliced(html = '<p id="owner">art</p><section>' + '<span></span>'.repeat(10_000) + '</section><p id="dynamic">art.</p>') {
    vi.useFakeTimers(); const {document, window} = dom(html); let clock = 0; let id = 0;
    vi.spyOn(window.performance, 'now').mockImplementation(() => ++clock);
    const frames = new Map<number, FrameRequestCallback>();
    Object.assign(window, {requestAnimationFrame: vi.fn((callback: FrameRequestCallback) => {frames.set(++id, callback); return id;}),
      cancelAnimationFrame: vi.fn((frame: number) => frames.delete(frame))});
    const style = vi.spyOn(window, 'getComputedStyle'); const changed = vi.fn();
    const scanner = installReencounterScanner(document, {changed, open: vi.fn()});
    const finish = () => {let turns = 0; while (frames.size && turns++ < 1200) {
      const [key, callback] = frames.entries().next().value!; frames.delete(key); callback(clock);
    } expect(turns).toBeLessThan(1200);};
    return {document, window, frames, style, changed, scanner, finish};
  }
  it('yields a large native-node scan, keeps original text and only publishes completed results', async () => {
    const f = sliced(); const native = f.document.getElementById('owner')!.firstChild;
    f.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    expect(f.frames.size).toBe(1); expect(f.style.mock.calls.length).toBeLessThan(1000);
    expect(f.changed.mock.calls.at(-1)![0]).toEqual([]);
    f.finish(); expect(f.changed.mock.calls.at(-1)![0]).toHaveLength(2);
    expect(f.document.getElementById('owner')!.firstChild).toBe(native);
    expect(f.window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)?.size).toBe(2); f.scanner.dispose();
  });
  it('cancels a pending frame on disposal and a held old callback cannot read or paint a closed document', async () => {
    const f = sliced(); f.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    expect(f.frames.size).toBe(1); const callback = f.frames.values().next().value!;
    const reads = f.style.mock.calls.length; f.scanner.dispose(); expect(f.frames.size).toBe(0);
    callback(0); expect(f.style).toHaveBeenCalledTimes(reads); expect(f.window.CSS.highlights.has(REENCOUNTER_HIGHLIGHT)).toBe(false);
    await vi.runAllTimersAsync(); expect(f.frames.size).toBe(0);
  });
  it('rejects a held old frame after entries change and paints only the newest book', async () => {
    const f = sliced(); f.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    expect(f.frames.size).toBe(1); const callback = f.frames.values().next().value!;
    f.scanner.setEntries([saved('other')]); expect(f.frames.size).toBe(0); await vi.advanceTimersByTimeAsync(180);
    const reads = f.style.mock.calls.length; callback(0); expect(f.style).toHaveBeenCalledTimes(reads);
    f.finish(); expect(f.changed.mock.calls.at(-1)![0]).toEqual([]); f.scanner.dispose();
  });
  it('cancels an old frame even when reusing its index and publishes only fresh metadata', async () => {
    const f = sliced(); f.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180);
    const callback = f.frames.values().next().value!;
    const normalize = vi.spyOn(String.prototype, 'normalize');
    f.scanner.setEntries([{...saved('art'), sourceLanguage: 'fr'}]);
    expect(normalize).not.toHaveBeenCalled(); expect(f.frames.size).toBe(0);
    const reads = f.style.mock.calls.length; callback(0); expect(f.style).toHaveBeenCalledTimes(reads);
    await vi.advanceTimersByTimeAsync(180); f.finish();
    const hits = f.changed.mock.calls.at(-1)![0]; expect(hits).toHaveLength(2);
    expect(hits.every((hit: {entry: ReencounterEntry}) => hit.entry.sourceLanguage === 'fr')).toBe(true); f.scanner.dispose();
  });
  it('cancels obsolete DOM work, keeps paint until the next commit and resumes the latest text', async () => {
    const f = sliced('<p id="owner">art</p><section id="wide"></section><p id="dynamic">art.</p>');
    f.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180); f.finish();
    expect(f.changed.mock.calls.at(-1)![0]).toHaveLength(2);
    f.document.getElementById('wide')!.innerHTML = '<span></span>'.repeat(10_000);
    await Promise.resolve(); await vi.advanceTimersByTimeAsync(180); expect(f.frames.size).toBe(1);
    const callback = f.frames.values().next().value!;
    f.document.getElementById('dynamic')!.textContent = 'A different art sentence.';
    // 结构/文本变化仍取消在跑扫描；但绘制保留到下一次 commit，不再同步清屏。
    await Promise.resolve(); expect(f.frames.size).toBe(0); expect(f.changed.mock.calls.at(-1)![0]).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(180); const reads = f.style.mock.calls.length;
    callback(0); expect(f.style).toHaveBeenCalledTimes(reads); f.finish();
    expect(f.changed.mock.calls.at(-1)![0].map((hit: {sentence: string}) => hit.sentence)).toEqual(['art', 'A different art sentence.']); f.scanner.dispose();
  });
  it('owns a stable book snapshot while page work is paused', async () => {
    const f = sliced(); const entry = saved('art'); const entries = [entry];
    f.scanner.setEntries(entries); await vi.advanceTimersByTimeAsync(180); expect(f.frames.size).toBe(1);
    entry.term = 'changed'; entry.id = 'changed'; entries.length = 0;
    f.finish(); const hits = f.changed.mock.calls.at(-1)![0];
    expect(hits).toHaveLength(2); expect(hits[0].entry).toEqual(saved('art')); expect(hits[0].entry).not.toBe(entry);
    f.scanner.dispose();
  });
  it('yields while folding a huge whitespace span before a later real expression', async () => {
    const source = 'nothing' + ' '.repeat(50_000) + 'art'; const f = sliced('<p>' + source + '</p>');
    f.scanner.setEntries([saved('art')]); const normalize = vi.spyOn(String.prototype, 'normalize');
    await vi.advanceTimersByTimeAsync(180); expect(f.frames.size).toBe(1);
    expect(normalize.mock.calls.length).toBeLessThan(1000); expect(f.changed.mock.calls.at(-1)![0]).toEqual([]);
    f.finish(); expect(f.changed.mock.calls.at(-1)![0]).toHaveLength(1);
    expect(f.changed.mock.calls.at(-1)![0][0].ranges[0].toString()).toBe('art'); expect(f.document.querySelector('p')!.textContent).toBe(source);
    f.scanner.dispose();
  });
  it('keeps completed paint during attribute and scroll rescans, then replaces it when new work completes', async () => {
    const f = sliced(); f.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180); f.finish();
    const paint = f.window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)!; const notifications = f.changed.mock.calls.length;
    f.document.getElementById('owner')!.setAttribute('class', 'updated-layout'); await Promise.resolve();
    await vi.advanceTimersByTimeAsync(180); expect(f.frames.size).toBe(1); expect(paint.size).toBe(2);
    expect(f.changed).toHaveBeenCalledTimes(notifications);
    f.document.dispatchEvent(new f.window.Event('scroll')); expect(f.frames.size).toBe(1); expect(paint.size).toBe(2);
    await vi.advanceTimersByTimeAsync(180); f.finish(); expect(paint.size).toBe(2);
    expect(f.changed.mock.calls.at(-1)![0]).toHaveLength(2); f.scanner.dispose();
  });
  it('rescans the final viewport once after scrolling or resizing during a long scan', async () => {
    const f = sliced('<p>art</p><p id="destination" data-current-far data-range-far>art</p><section>' + '<span></span>'.repeat(1000) + '</section>');
    const target = f.document.getElementById('destination')!;
    const bounds = vi.spyOn(target, 'getBoundingClientRect');
    f.scanner.setEntries([saved('art')]);
    await vi.advanceTimersByTimeAsync(180);
    f.finish();
    expect(f.changed.mock.calls.at(-1)![0]).toHaveLength(1);
    const paint = f.window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)!;
    const notifications = f.changed.mock.calls.length;
    f.scanner.refresh();
    await vi.advanceTimersByTimeAsync(180);
    expect(bounds).toHaveBeenCalledTimes(2);
    const pending = [...f.frames.keys()];
    expect(pending).toHaveLength(1);
    // Simulate movement without a DOM mutation that could mask a dropped scroll event.
    bounds.mockReturnValue({top: 100, bottom: 140, width: 100, height: 40} as DOMRect);
    target.removeAttribute('data-current-far');
    target.setAttribute('data-current-far', 'true');
    target.removeAttribute('data-range-far');
    f.document.dispatchEvent(new f.window.Event('scroll'));
    f.window.dispatchEvent(new f.window.Event('resize'));
    f.document.dispatchEvent(new f.window.Event('scroll'));
    expect([...f.frames.keys()]).toEqual(pending);
    f.finish();
    // The stale viewport result must not replace the last committed paint.
    expect(f.changed).toHaveBeenCalledTimes(notifications);
    expect(paint.size).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    f.finish();
    expect(f.changed.mock.calls.at(-1)![0]).toHaveLength(2);
    expect(f.changed.mock.calls.at(-1)![0][1].ranges[0].startContainer).toBe(target.firstChild);
    await vi.runAllTimersAsync();
    expect(f.frames.size).toBe(0);
    expect(bounds).toHaveBeenCalledTimes(3);
    f.scanner.dispose();
  });
  it('持续滚动跨多轮扫描时仍在有限时间内提交新视口的匹配', async () => {
    const f = sliced('<p>art</p><p id="destination" data-current-far data-range-far>art</p><section>' + '<span></span>'.repeat(1000) + '</section>');
    const target = f.document.getElementById('destination')!;
    const bounds = vi.spyOn(target, 'getBoundingClientRect');
    f.scanner.setEntries([saved('art')]);
    await vi.advanceTimersByTimeAsync(180);
    f.finish();
    expect(f.changed.mock.calls.at(-1)![0]).toHaveLength(1);
    const notifications = f.changed.mock.calls.length;
    f.scanner.refresh();
    await vi.advanceTimersByTimeAsync(180);
    // 目标段落已进入新视口；只改几何、不制造可观察的 DOM 变更，让补扫只能由滚动事件驱动。
    bounds.mockReturnValue({top: 100, bottom: 140, width: 100, height: 40} as DOMRect);
    target.removeAttribute('data-range-far');
    let committedDuringScroll = false;
    let scrollFrames = 0;
    for (; scrollFrames < 120 && !committedDuringScroll; scrollFrames += 1) {
      f.document.dispatchEvent(new f.window.Event('scroll'));
      const pending = f.frames.entries().next().value;
      if (pending) {
        f.frames.delete(pending[0]);
        pending[1](0);
      }
      await vi.advanceTimersByTimeAsync(0);
      committedDuringScroll = f.changed.mock.calls.at(-1)![0].some((occurrence: ReencounterOccurrence) =>
        occurrence.ranges[0]?.startContainer === target.firstChild);
    }
    // 每帧都在滚动，新视口匹配仍在有限帧数内被提交，而不是等滚动停下后才补。
    expect(committedDuringScroll).toBe(true);
    expect(scrollFrames).toBeLessThan(60);
    expect(f.changed.mock.calls.length).toBeGreaterThan(notifications);
    f.scanner.dispose();
  });
  it('drops pending viewport work when a replacement scan takes ownership', async () => {
    const f = sliced();
    f.scanner.setEntries([saved('art')]);
    await vi.advanceTimersByTimeAsync(180);
    f.document.dispatchEvent(new f.window.Event('scroll'));
    f.scanner.setEntries([saved('other')]);
    await vi.advanceTimersByTimeAsync(180);
    f.finish();
    await vi.runAllTimersAsync();
    expect(f.frames.size).toBe(0);
    expect(f.changed.mock.calls.at(-1)![0]).toEqual([]);
    f.scanner.dispose();
  });
  it('keeps every painted range when the page inserts real content, then replaces paint on the next commit', async () => {
    const f = sliced('<p>art</p><p>craft</p>');
    f.scanner.setEntries([saved('art'), saved('craft')]);
    await vi.advanceTimersByTimeAsync(180); f.finish();
    const paint = f.window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)!;
    expect(paint.size).toBe(2);
    const before = f.changed.mock.calls.length;
    const block = f.document.createElement('div'); block.innerHTML = '<p>fresh art paragraph</p>';
    f.document.body.appendChild(block);
    await Promise.resolve();
    // 结构变化不再同步清屏：插入当帧绘制条数不变，也不回声一个空列表。
    expect(paint.size).toBe(2); expect(f.changed).toHaveBeenCalledTimes(before);
    await vi.advanceTimersByTimeAsync(180); f.finish();
    expect(paint.size).toBe(3); expect(f.changed.mock.calls.at(-1)![0]).toHaveLength(3);
    f.scanner.dispose();
  });

  it('degrades to notifications without a CSS Custom Highlight registry', async () => {
    vi.useFakeTimers();
    const {document, window} = dom('<p>art</p>');
    (window as {CSS?: unknown}).CSS = {};
    const changed = vi.fn();
    const scanner = installReencounterScanner(document, {changed, open: vi.fn()});
    scanner.setEntries([saved('art')]);
    await vi.advanceTimersByTimeAsync(180);
    const frames = new Map<number, FrameRequestCallback>();
    Object.assign(window, {requestAnimationFrame: (callback: FrameRequestCallback) => {frames.set(frames.size + 1, callback); return frames.size;},
      cancelAnimationFrame: (id: number) => frames.delete(id)});
    let turns = 0;
    while (frames.size && turns++ < 200) { const [key, callback] = frames.entries().next().value!; frames.delete(key); callback(0); }
    // 没有 registry 时仍然交付命中结果，只是不绘制。
    expect(changed.mock.calls.at(-1)![0]).toHaveLength(1);
    scanner.dispose();
  });

  it('rescans translation output on a short window so fresh译文 gets highlighted quickly', async () => {
    // 长页面保证重扫跨多个 rAF，才能区分 30ms 快通道与 180ms 普通窗口。
    const f = sliced();
    f.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180); f.finish();
    const paint = f.window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)!;
    expect(paint.size).toBe(2);
    const translated = f.document.createElement('div');
    translated.setAttribute('data-fr-translation-owned', 'true');
    translated.className = 'fluent-read-bilingual-content';
    translated.innerHTML = '<p>fresh art translation</p>';
    f.document.body.appendChild(translated);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(30);
    // 译文落地 30ms 就开始重扫；本扫描器不扫译文内容（那是词源高亮的放行谓词），只验证调度窗口。
    expect(f.frames.size).toBe(1);
    f.finish(); expect(paint.size).toBe(2);
    f.scanner.dispose();
  });

  it('identifies translation-container mutations through target or inserted/removed nodes', () => {
    const {document} = dom('<div></div>');
    const el = (attrs: Record<string, string> = {}) => {
      const element = document.createElement('div');
      for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
      return element;
    };
    const owned = el({'data-fr-translation-owned': 'true'});
    const plain = el();
    const child = el();
    const text = document.createTextNode('art');
    owned.appendChild(child); plain.appendChild(text);
    const record = (type: MutationRecord['type'], target: Node, added: Node[] = [], removed: Node[] = []) =>
      ({type, target, addedNodes: added as unknown as NodeList, removedNodes: removed as unknown as NodeList});
    // 变更目标是译文容器内部的元素 / 文本。
    expect(isTranslationMutation(record('childList', child))).toBe(true);
    expect(isTranslationMutation(record('characterData', text))).toBe(false);
    expect(isTranslationMutation(record('characterData', owned))).toBe(true);
    // 目标是普通节点，但插入或移除的是译文容器。
    expect(isTranslationMutation(record('childList', plain, [owned]))).toBe(true);
    expect(isTranslationMutation(record('childList', plain, [], [owned]))).toBe(true);
    // 与译文无关的变更仍走普通窗口。
    expect(isTranslationMutation(record('childList', plain))).toBe(false);
    expect(isTranslationMutation(record('childList', document, [plain]))).toBe(false);
  });

  it('removes only ranges whose endpoints sit on a rewritten text node', () => {
    // linkedom 的 MutationObserver 不投递 characterData，真实浏览器里由观察器逐条调用；
    // 这里直接验证纯函数：命中端点的 Range 被摘掉，其余保持不动。
    const first = {} as Text; const second = {} as Text;
    const rangeOf = (start: Node) => ({startContainer: start, endContainer: start} as unknown as Range);
    const hitStart = rangeOf(first); const hitEnd = {startContainer: {} as Text, endContainer: first} as unknown as Range;
    const untouched = rangeOf(second);
    const paintA = new Set<Range>([hitStart, untouched]); const paintB = new Set<Range>([hitEnd]);
    removeRangesForNode([paintA, paintB], first);
    expect([...paintA]).toEqual([untouched]);
    expect(paintB.size).toBe(0);
    // 目标节点不在任何 Range 上时保持原样。
    const stranger = {} as Text; removeRangesForNode([paintA], stranger);
    expect(paintA.size).toBe(1);
  });

  it('treats repeat setEntries with the same terms as a no-op for paint and only clears when terms really change', async () => {
    const f = sliced('<p>art</p>');
    f.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180); f.finish();
    const paint = f.window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)!;
    expect(paint.size).toBe(1);
    const before = f.changed.mock.calls.length;
    f.scanner.setEntries([{...saved('art'), reference: 'updated reference'}]);
    await Promise.resolve();
    expect(paint.size).toBe(1); expect(f.changed).toHaveBeenCalledTimes(before);
    f.scanner.setEntries([saved('craft')]); await Promise.resolve();
    // 词条真正变化才清屏等待重扫。
    expect(paint.size).toBe(0);
    f.scanner.dispose();
  });

  it('ignores extension-rendered loading indicators and PDF decorations when deciding whether to rescan', async () => {
    const f = sliced('<p>art</p>');
    f.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180); f.finish();
    const paint = f.window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)!;
    const before = f.changed.mock.calls.length;
    const spinner = f.document.createElement('span'); spinner.className = 'fluent-read-loading';
    spinner.setAttribute('data-fr-translation-owned', 'true'); spinner.textContent = 'translating';
    f.document.body.appendChild(spinner);
    const decoration = f.document.createElement('span');
    decoration.setAttribute('data-fluentread-pdf-decoration', 'true'); decoration.textContent = 'pdf';
    f.document.body.appendChild(decoration);
    await Promise.resolve(); await vi.advanceTimersByTimeAsync(180);
    // 扩展自有节点不算正文变化：不清屏、不触发重扫、也不回声。
    expect(paint.size).toBe(1); expect(f.changed).toHaveBeenCalledTimes(before);
    spinner.remove(); await Promise.resolve(); await vi.advanceTimersByTimeAsync(180);
    expect(paint.size).toBe(1); expect(f.changed).toHaveBeenCalledTimes(before);
    f.scanner.dispose();
  });

  it('reschedules on route changes and window resizes while keeping completed paint', async () => {
    // 用默认的长页面，保证重扫跨越多个 rAF，才能观察到排帧行为。
    const f = sliced();
    f.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180); f.finish();
    const paint = f.window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)!;
    expect(paint.size).toBe(2);
    f.document.dispatchEvent(new f.window.Event('fluentread-route-change'));
    f.window.dispatchEvent(new f.window.Event('resize'));
    await vi.advanceTimersByTimeAsync(180);
    expect(f.frames.size).toBe(1); expect(paint.size).toBe(2);
    f.finish(); expect(paint.size).toBe(2);
    f.scanner.dispose();
  });

  it('keeps a foreign highlight registration on disposal and only deletes its own paint', async () => {
    const f = sliced('<p>art</p>');
    f.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180); f.finish();
    f.scanner.dispose();
    expect(f.window.CSS.highlights.has(REENCOUNTER_HIGHLIGHT)).toBe(false);

    const g = sliced('<p>art</p>');
    g.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180); g.finish();
    const foreign = new Set<Range>();
    (g.window.CSS.highlights as unknown as Map<string, Set<Range>>).set(REENCOUNTER_HIGHLIGHT, foreign);
    g.scanner.dispose();
    // 注册表里不是自己的对象：不要误删别的特性的高亮。
    expect(g.window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)).toBe(foreign);
  });

  it('observes a discovered shadow root before yielding and cancels a paused scan when its text changes', async () => {
    const f = sliced('<div id="host"></div>'); const root = f.document.getElementById('host')!.attachShadow({mode: 'open'});
    root.innerHTML = '<p>art</p>' + '<span></span>'.repeat(10_000);
    f.scanner.setEntries([saved('art')]); await vi.advanceTimersByTimeAsync(180); expect(f.frames.size).toBe(1);
    root.querySelector('p')!.textContent = 'No saved expression.'; await Promise.resolve(); expect(f.frames.size).toBe(0);
    await vi.advanceTimersByTimeAsync(180); f.finish(); expect(f.changed.mock.calls.at(-1)![0]).toEqual([]);
    f.scanner.dispose(); f.scanner.refresh(); await vi.runAllTimersAsync(); expect(f.frames.size).toBe(0);
  });
  it('ignores non-reading inner scroll events and empty-book scrolls while preserving slotted direct text roots', async () => {
    const f = sliced('<div id="host">art</div><textarea id="editor"></textarea><div id="panel" data-fluent-read-ui="true"></div><div id="scroller"></div>');
    const host = f.document.getElementById('host')!;
    const directText = host.firstChild as Text;
    const shadow = host.attachShadow({mode: 'open'});
    shadow.innerHTML = '<slot></slot>';
    const slot = shadow.querySelector('slot') as HTMLSlotElement;
    Object.defineProperty(slot, 'assignedNodes', {value: () => [directText]});
    // 空词书时滚动不触发无效扫描。
    f.document.dispatchEvent(new f.window.Event('scroll'));
    await vi.advanceTimersByTimeAsync(180);
    expect(f.frames.size).toBe(0);
    f.scanner.setEntries([saved('art')]);
    await vi.advanceTimersByTimeAsync(180);
    f.finish();
    expect(f.changed.mock.calls.at(-1)![0][0].root).toBe(f.document);
    // 扩展自身面板与输入框/代码容器内的滚动不打断当前高亮。
    const callsBefore = f.changed.mock.calls.length;
    const editor = f.document.getElementById('editor')!;
    const panel = f.document.getElementById('panel')!;
    const scroller = f.document.getElementById('scroller')!;
    editor.dispatchEvent(new f.window.Event('scroll', {bubbles: true}));
    panel.dispatchEvent(new f.window.Event('scroll', {bubbles: true}));
    await vi.advanceTimersByTimeAsync(180);
    expect(f.changed).toHaveBeenCalledTimes(callsBefore);
    // 文档根、body 与普通正文容器的滚动仍正常触发重扫。
    f.document.documentElement.dispatchEvent(new f.window.Event('scroll', {bubbles: true}));
    f.document.body.dispatchEvent(new f.window.Event('scroll', {bubbles: true}));
    scroller.dispatchEvent(new f.window.Event('scroll', {bubbles: true}));
    await vi.advanceTimersByTimeAsync(180);
    f.finish();
    expect(f.changed).toHaveBeenCalledTimes(callsBefore + 1);
    f.scanner.dispose();
  });

  it('property: 同 id/term 的 setEntries 只重扫不清屏；任一 term 变化才立刻清屏', async () => {
    await forAll('setEntries 同词集/变词集', {
      seed: 0x5E7E,
      runs: 12,
      make: random => Array.from({length: random.int(1, 5)}, (_, index) => `word${index}`),
    }, async terms => {
      const f = sliced(`<p>${terms.join(' ')}</p>`);
      const paragraph = f.document.querySelector('p')!;
      f.scanner.setEntries(terms.map(term => saved(term)));
      await vi.advanceTimersByTimeAsync(180);
      f.finish();
      const paint = f.window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)!;
      expect(paint.size).toBe(terms.length);
      const beforePaint = [...paint];
      const changedBefore = f.changed.mock.calls.length;
      // 只改元数据而不改 id + term：当前 paint 与 changed 反馈都保留。
      f.scanner.setEntries(terms.map(term => ({...saved(term), reference: `metadata-${term}`})));
      await Promise.resolve();
      expect(paint.size).toBe(terms.length);
      expect([...paint]).toEqual(beforePaint);
      expect(f.changed).toHaveBeenCalledTimes(changedBefore);
      await vi.advanceTimersByTimeAsync(180);
      f.finish();
      expect(paint.size).toBe(terms.length);
      // 改任意一个 term：同步清屏，下一次扫描再提交新集合。
      const changedTerms = terms.map((term, index) => index === 0 ? `${term}-changed` : term);
      f.scanner.setEntries(changedTerms.map(term => saved(term)));
      await Promise.resolve();
      expect(paint.size).toBe(0);
      paragraph.textContent = changedTerms.join(' ');
      await vi.advanceTimersByTimeAsync(180);
      f.finish();
      expect(paint.size).toBe(changedTerms.length);
      f.scanner.dispose();
      vi.clearAllTimers();
    });
  });

  it('property: 扫描途中的任意滚动/尺寸事件序列最终都会在有限帧内提交新视口匹配', async () => {
    await forAll('滚动/尺寸事件下的最终视口', {
      seed: 0x5C4011,
      runs: 6,
      make: random => ({
        pulses: random.int(1, 24),
        resizeEvery: random.bool(0.4) ? random.int(1, 4) : 0,
      }),
    }, async ({pulses, resizeEvery}) => {
      const f = sliced('<p>art</p><p id="destination" data-current-far data-range-far>art</p><section>'
        + '<span></span>'.repeat(1000) + '</section>');
      const target = f.document.getElementById('destination')!;
      const bounds = vi.spyOn(target, 'getBoundingClientRect');
      f.scanner.setEntries([saved('art')]);
      await vi.advanceTimersByTimeAsync(180);
      f.finish();
      expect(f.changed.mock.calls.at(-1)![0]).toHaveLength(1);
      const notifications = f.changed.mock.calls.length;
      f.scanner.refresh();
      await vi.advanceTimersByTimeAsync(180);
      bounds.mockReturnValue({top: 100, bottom: 140, width: 100, height: 40} as DOMRect);
      target.removeAttribute('data-range-far');
      const targetVisible = (): boolean => f.changed.mock.calls.at(-1)![0].some(
        (occurrence: ReencounterOccurrence) => occurrence.ranges[0]?.startContainer === target.firstChild);
      let committedDuringEvents = false;
      for (let pulse = 0; pulse < pulses && !committedDuringEvents; pulse += 1) {
        f.document.dispatchEvent(new f.window.Event('scroll'));
        if (resizeEvery && pulse % resizeEvery === 0) f.window.dispatchEvent(new f.window.Event('resize'));
        const pending = f.frames.entries().next().value;
        if (pending) {
          f.frames.delete(pending[0]);
          pending[1](0);
        }
        await vi.advanceTimersByTimeAsync(0);
        committedDuringEvents = targetVisible();
      }
      if (!committedDuringEvents) {
        f.finish();
        await vi.advanceTimersByTimeAsync(0);
        f.finish();
      }
      expect(targetVisible(), `pulses=${pulses} resizeEvery=${resizeEvery}`).toBe(true);
      expect(f.changed.mock.calls.length).toBeGreaterThan(notifications);
      f.scanner.dispose();
      vi.clearAllTimers();
    });
  });

  it('property: 任意组合的扩展自有节点（加载/Pdf 装饰/样式/UI）都不清屏、不触发重扫', async () => {
    await forAll('扩展自有节点忽略', {
      seed: 0x0AED,
      runs: 12,
      make: random => random.array(1, 4, picker => picker.pick([
        'fluent-read-loading', 'pdf-decoration', 'style-marker', 'extension-ui', 'fluent-read-prefix',
      ])),
    }, async kinds => {
      const f = sliced('<p>art</p>');
      f.scanner.setEntries([saved('art')]);
      await vi.advanceTimersByTimeAsync(180);
      f.finish();
      const paint = f.window.CSS.highlights.get(REENCOUNTER_HIGHLIGHT)!;
      const changedBefore = f.changed.mock.calls.length;
      expect(paint.size).toBe(1);
      for (const kind of kinds) {
        const node = f.document.createElement(kind === 'style-marker' ? 'style' : 'span');
        if (kind === 'fluent-read-loading') node.className = 'fluent-read-loading';
        if (kind === 'pdf-decoration') node.setAttribute('data-fluentread-pdf-decoration', 'true');
        if (kind === 'style-marker') node.setAttribute('data-fr-reencounter-style', 'true');
        if (kind === 'extension-ui') node.setAttribute('data-fluent-read-ui', 'true');
        if (kind === 'fluent-read-prefix') node.id = 'fluent-read-extension-node';
        node.textContent = 'extension-owned';
        f.document.body.appendChild(node);
      }
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(180);
      expect(paint.size).toBe(1);
      expect(f.changed).toHaveBeenCalledTimes(changedBefore);
      expect(f.frames.size).toBe(0);
      f.scanner.dispose();
      vi.clearAllTimers();
    });
  });
});
