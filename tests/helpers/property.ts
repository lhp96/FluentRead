/**
 * @file tests/helpers/property.ts
 * 文件职责：为纯函数与状态机回归提供零依赖、固定种子的属性测试生成器。
 * 主要内容：用确定性 PRNG 为每个属性生成多条输入；每条都有独立 seed，失败信息标出属性名、用例编号和 seed，便于复现。
 * 模块边界：只用于测试；不访问生产代码、DOM 或浏览器 API。不自动缩减错误样本，生成器保持简单可读。
 */

export interface PropertyRandom {
    next(): number;
    /** 闭区间 [minimum, maximum] 的整数。 */
    int(minimum: number, maximum: number): number;
    /** 有 1 / probability 概率返回 true；默认 0.5。 */
    bool(probability?: number): boolean;
    pick<T>(values: readonly T[]): T;
    string(alphabet: string, minimumLength: number, maximumLength: number): string;
    array<T>(minimum: number, maximum: number, make: (random: PropertyRandom) => T): T[];
}

/** Mulberry32：32 位状态、无外部依赖，专门用于可复现的属性测试。 */
export function createPropertyRandom(seed: number): PropertyRandom {
    let state = seed >>> 0;
    const next = (): number => {
        state = (state + 0x6D2B79F5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    const random: PropertyRandom = {
        next,
        int(minimum, maximum) {
            if (!Number.isInteger(minimum) || !Number.isInteger(maximum) || maximum < minimum) {
                throw new RangeError(`invalid integer range ${minimum}..${maximum}`);
            }
            return minimum + Math.floor(next() * (maximum - minimum + 1));
        },
        bool(probability = 0.5) {
            return next() < probability;
        },
        pick(values) {
            if (values.length === 0) throw new RangeError('cannot pick from an empty list');
            return values[Math.floor(next() * values.length)]!;
        },
        string(alphabet, minimumLength, maximumLength) {
            if (alphabet.length === 0) throw new RangeError('cannot generate a string from an empty alphabet');
            const length = random.int(minimumLength, maximumLength);
            let result = '';
            for (let index = 0; index < length; index += 1) result += alphabet[Math.floor(next() * alphabet.length)]!;
            return result;
        },
        array(minimum, maximum, make) {
            const result: ReturnType<typeof make>[] = [];
            const length = random.int(minimum, maximum);
            for (let index = 0; index < length; index += 1) result.push(make(random));
            return result;
        },
    };
    return random;
}

export interface PropertyOptions<T> {
    /** 该属性的固定主种子；同一个 seed 会永久复现同一条输入。 */
    seed?: number;
    /** 默认 64 条生成用例。 */
    runs?: number;
    make: (random: PropertyRandom, index: number) => T;
    /** 失败时输出可读输入；避免把不可序列化的 DOM 直接转成 JSON。 */
    format?: (value: T) => string;
}

/**
 * 逐条生成输入并检查属性。抛出时保留最初失败的 seed 和用例编号，不会继续掩盖后面的错误。
 * 测试本身可以写成 `await forAll('属性名', {make, check}, ...)`，不需要引入新的测试框架。
 */
export async function forAll<T>(
    label: string,
    options: PropertyOptions<T>,
    check: (value: T, context: { index: number; seed: number }) => void | Promise<void>,
): Promise<void> {
    const seed = (options.seed ?? 0x5EED1234) >>> 0;
    const runs = options.runs ?? 64;
    for (let index = 0; index < runs; index += 1) {
        const caseSeed = (seed + Math.imul(index + 1, 0x9E3779B1)) >>> 0;
        const value = options.make(createPropertyRandom(caseSeed), index);
        try {
            await check(value, {index, seed: caseSeed});
        } catch (error) {
            let rendered = '';
            try {
                rendered = options.format ? options.format(value) : JSON.stringify(value);
            } catch {
                rendered = '<unprintable value>';
            }
            const reason = error instanceof Error ? error.stack ?? error.message : String(error);
            throw new Error(`[property] ${label} 失败：runs[${index}] seed=${caseSeed}\n输入：${rendered}\n${reason}`);
        }
    }
}
