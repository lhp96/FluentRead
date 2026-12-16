# 测试：默认只测受影响的部分

这是个人维护的项目，日常不跑整仓测试。默认只验证当前改动能触达的测试，以及这些改动涉及模块的严格覆盖率。

## 日常命令

| 场景 | 命令 |
| --- | --- |
| 刚改完文件，跑未提交改动的影响范围 | `pnpm test` 或 `pnpm test:changed` |
| 只改某个模块，按模块跑并校验该模块严格覆盖 | `pnpm test:module -- full-page-translation --coverage` |
| 精确到源码文件或目录 | `pnpm test:for -- src/features/full-page-translation` |
| 提交前检查（受影响测试 + 类型检查） | `pnpm verify:dev -- --compile` |
| 把对比基线换成上一次提交（干净工作区时即测刚提交的那次） | `pnpm test -- --base HEAD~1` |

`pnpm test` 的“改动”是 `HEAD` 与当前工作区的差异，包含已暂存、未暂存和未跟踪文件。没有改动时直接跳过，不会偷偷扩成全量。

`pnpm test:module` 可以写唯一模块名（如 `full-page-translation`、`language`），有重名时写完整路径或 `features/<名>`、`core/<名>`；加 `--coverage` 会把该模块内被覆盖清单约束的源码一并做四维 100% 检查。不知道模块名时先用 `pnpm test:for -- <目录> --dry-run` 看命中哪些测试。

## 只有需要时才跑全量

- `pnpm test:all`：全部 Vitest 测试，耗时数分钟到十几分钟。
- `pnpm test:coverage`：全量测试 + 全仓严格覆盖率。
- `pnpm test:regression:all`：完整回归和构建。
- `pnpm test:affected`：按 `origin/main` 对比整个分支，用于推送前的分支级检查。
- `pnpm verify:dev -- --all-architecture`：受影响测试 + 全部架构门禁。

`pnpm test` / `pnpm verify:dev` 默认跳过 `tests/architecture/*.test.ts` 这类全仓架构门禁；需要时显式加 `--all-architecture`。

## 其它

- 测试选择来自源码/测试的真实 import 依赖图和 `tests/test-matrix.json`，不是按文件名猜。
- 改动 `src/` 里纳入严格覆盖清单的文件时，`pnpm test` 会自动要求它们四维 100%；新增模块记得登记严格覆盖清单和测试矩阵，再跑 `pnpm sync:registries -- --check`。
- 只看“改这个文件为什么会影响这么多测试”：`pnpm test:impact -- --explain <file>`。

## 属性回归（property test）

修过的边界 bug 尽量把“一个例子”提升成“一类输入都必须成立”的属性：

- `tests/helpers/property.ts` 提供零依赖的固定种子 `forAll(label, {seed, runs, make, format}, check)`；失败会打印用例编号和独立 seed，可原样复现。
- 纯函数用随机生成的文本/URL/颜色/记录对象验证不变量；DOM/状态机用随机事件序列验证顺序和结束状态。
- 属性测试放在 `tests/properties/*.properties.test.ts`，或就近放进已有的受影响套件并带 `property:` 前缀；新增测试文件后跑 `pnpm sync:registries -- --write` 登记测试矩阵。
