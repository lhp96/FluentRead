/**
 * @file src/features/wordSource/content/public.ts
 * 文件职责：公开词源生词高亮的页面生命周期挂载/卸载入口。
 * 主要内容：精确导出内容脚本的挂载与卸载；匹配与绘制由 highlighter 内部拥有，页面其余模块只经此入口装配。
 * 模块边界：不让后台导入本文件；不暴露扫描器内部状态。
 */
export {mountWordSourceHighlight, unmountWordSourceHighlight} from './highlighter';
