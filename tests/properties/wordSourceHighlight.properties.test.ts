/**
 * @file tests/properties/wordSourceHighlight.properties.test.ts
 * 文件职责：用属性回归约束词源高亮的两类修复：结构/文本变化只摘受影响 Range、译文变更命中快通道，以及放行谓词/颜色样式不过宽。
 * 主要内容：随机节点集合验证 `removeRangesForNode` 的精确摘除；随机 MutationRecord 形状验证 `isTranslationMutation` 的边界；随机 class/owned 属性验证译文输出谓词；随机颜色字符串验证 CSS 只输出字面十六进制且不回显注入。
 * 模块边界：DOM 用 linkedom 构造，浏览器依赖最小化 mock；不运行真实扫描器或网络。
 */
import {parseHTML} from 'linkedom';
import {describe, expect, it, vi} from 'vitest';

vi.mock('webextension-polyfill', () => ({default: {extension: {inIncognitoContext: false}}}));
vi.mock('@/src/services/config/store', () => ({config: {}, subscribeConfig: () => () => undefined}));

import {isTranslationMutation, removeRangesForNode} from '@/src/features/vocabulary/content/scanner';
import {
    buildWordSourceHighlightCss,
    isWordSourceTranslationOutput,
    wordSourceHighlightName,
} from '@/src/features/wordSource/content/highlighter';
import {WORD_SOURCE_STATES} from '@/src/core/config/wordSource';
import {forAll} from '../helpers/property';

function elementOf(node: Node): Element | null {
    return node.nodeType === 1 ? node as Element : node.parentElement;
}

describe('property: 动态高亮只影响被改写节点', () => {
    it('外层集合与无关 Range 原样保留，只移除端点落在目标文本节点上的 Range', async () => {
        await forAll('Range 精确摘除', {
            seed: 0xA11CE,
            runs: 80,
            make: random => {
                const nodeCount = random.int(2, 6);
                const nodes = Array.from({length: nodeCount}, (_, index) => ({node: {} as Text, name: `node-${index}`}));
                const paints = Array.from({length: random.int(1, 5)}, () => {
                    const ranges = Array.from({length: random.int(0, 8)}, () => {
                        const start = random.pick(nodes);
                        const end = random.pick(nodes);
                        return {
                            value: {startContainer: start.node, endContainer: end.node} as unknown as Range,
                            start: start.name, end: end.name,
                        };
                    });
                    return {set: new Set(ranges.map(range => range.value)), ranges};
                });
                return {nodes, paints, targets: nodes.filter(() => random.bool(0.5)).map(node => node.name)};
            },
            format: value => JSON.stringify({
                targets: value.targets,
                paints: value.paints.map(paint => paint.ranges.map(range => `${range.start}->${range.end}`)),
            }),
        }, ({nodes, paints, targets}) => {
            const expected = new Map(paints.map(paint => [paint.set,
                paint.ranges.filter(range => !targets.includes(range.start) && !targets.includes(range.end)).map(range => range.value)]));
            const identity = paints.map(paint => paint.set);
            for (const target of targets) removeRangesForNode(paints.map(paint => paint.set), nodes.find(node => node.name === target)!.node);
            for (const [index, paint] of paints.entries()) {
                expect(paint.set, `paint ${index}`).toBe(identity[index]);
                expect([...paint.set], `paint ${index}`).toEqual(expected.get(paint.set));
            }
        });
    });

    it('译文变更由 target 或 added/removed 节点任一命中，characterData 只认 target', async () => {
        const {document, window} = parseHTML('<html><body></body></html>');
        // linkedom 没有 MutationRecord 构造器；运行时谓词只读这些字段。
        const makeNode = (owned: boolean, child: boolean): {node: Node; name: string} => {
            const parent = document.createElement('div');
            if (owned) parent.setAttribute('data-fr-translation-owned', 'true');
            const node = child ? document.createTextNode('text') : document.createElement('span');
            parent.append(node);
            return {node, name: owned ? 'owned' : 'plain'};
        };
        const names = Array.from({length: 4}, (_, index) => makeNode(index % 2 === 0, index % 3 === 0));
        void window;
        await forAll('MutationRecord 快通道判定', {
            seed: 0x7A1151A7,
            runs: 100,
            make: random => {
                const target = random.pick(names);
                const type = random.pick(['characterData', 'childList', 'attributes'] as const);
                const added = random.array(0, 2, picker => picker.pick(names));
                const removed = random.array(0, 2, picker => picker.pick(names));
                return {target, type, added, removed};
            },
            format: value => JSON.stringify({
                target: value.target.name, type: value.type,
                added: value.added.map(node => node.name), removed: value.removed.map(node => node.name),
            }),
        }, ({target, type, added, removed}) => {
            const record = {
                type, target: target.node,
                addedNodes: added.map(item => item.node), removedNodes: removed.map(item => item.node),
            } as unknown as MutationRecord;
            const targetOwned = Boolean(elementOf(record.target)?.closest('[data-fr-translation-owned="true"]'));
            const childOwned = type === 'childList' && [...added, ...removed].some(item =>
                Boolean(elementOf(item.node)?.closest('[data-fr-translation-owned="true"]')));
            expect(isTranslationMutation(record)).toBe(targetOwned || childOwned);
        });
    });
});

describe('property: 译文放行与高亮样式注入边界', () => {
    it('只放行 owned=true 且 class 为 bilingual/single 的译文容器', async () => {
        await forAll('译文容器放行谓词', {
            seed: 0x0A11E1,
            runs: 80,
            make: random => {
                const {document} = parseHTML('<html><body><span></span></body></html>');
                const element = document.querySelector('span')!;
                const classes = random.array(0, 4, picker => picker.pick([
                    'fluent-read-bilingual-content', 'fluent-read-single-content',
                    'fluent-read-retry-wrapper', 'fluent-read-loading', 'article', 'note',
                ]));
                const owned = random.pick([undefined, 'true', 'false', 'TRUE', ' true', '']);
                if (classes.length) element.classList.add(...classes);
                if (owned !== undefined) element.setAttribute('data-fr-translation-owned', owned);
                return {element, classes, owned};
            },
            format: value => JSON.stringify({classes: value.classes, owned: value.owned}),
        }, ({element}) => {
            const owned = element.getAttribute('data-fr-translation-owned') === 'true';
            const allowedClass = element.classList.contains('fluent-read-bilingual-content')
                || element.classList.contains('fluent-read-single-content');
            expect(isWordSourceTranslationOutput(element)).toBe(owned && allowedClass);
        });
    });

    it('任意颜色字符串只产生四条合法 hex 样式，不把输入带进选择器或声明', async () => {
        const dangerous = ['#fff', '#123456', '#ABCDEF', 'red', 'rgb(0,0,0)', '}', ';}{', '', null, undefined, 42, '<style>'];
        await forAll('词源高亮 CSS 净化', {
            seed: 0xC010A,
            runs: 80,
            make: random => Object.fromEntries([
                'wordSourceStatePassColor', 'wordSourceStateFuzzyColor', 'wordSourceStateNoColor', 'wordSourceStateMasteredColor',
            ].map(key => [key, random.bool(0.4) ? random.pick(dangerous) : random.string('abcdef0123456789#xyz', 0, 14)])),
            format: value => JSON.stringify(value),
        }, colors => {
            const css = buildWordSourceHighlightCss(colors as never);
            const lines = css.split('\n');
            expect(lines).toHaveLength(WORD_SOURCE_STATES.length);
            const defaults: Record<string, string> = {pass: '#22c55e', fuzzy: '#eab308', no: '#ef4444', mastered: '#9ca3af'};
            for (const [index, state] of WORD_SOURCE_STATES.entries()) {
                expect(lines[index]).toMatch(new RegExp('^::highlight\\(fluentread-wordsource-state-' + state + '\\) \\{ background-color: #[0-9a-f]{6}; \\}$'));
                const value = String(colors[`wordSourceState${state[0]!.toUpperCase()}${state.slice(1)}Color`]);
                const match = /^#[0-9a-fA-F]{6}$/.test(value) ? value.toLowerCase() : defaults[state];
                expect(lines[index]).toContain(match!);
            }
            for (const state of WORD_SOURCE_STATES) expect(css).not.toContain(state + ';');
            expect(css).not.toContain('<style>');
        });
    });

    it('词源高亮注册名只可能来自四种状态，越界 state 永远返回空串', async () => {
        await forAll('高亮注册名状态安全', {
            seed: 0x51A7E,
            runs: 64,
            make: random => random.int(-100, 100),
        }, state => {
            const name = wordSourceHighlightName(state);
            expect(name).toBe(state >= 0 && state < WORD_SOURCE_STATES.length
                ? `fluentread-wordsource-state-${WORD_SOURCE_STATES[state]}` : '');
        });
    });
});
