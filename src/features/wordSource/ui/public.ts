/**
 * @file src/features/wordSource/ui/public.ts
 * 文件职责：公开词源生词高亮的设置面板组件入口。
 * 主要内容：精确导出学习中心装载的 Vue 面板；面板内部的配置、消息与日志逻辑不对外暴露。
 * 模块边界：设置层只经本入口消费组件，不深入 feature 内部实现。
 */
export {default as WordSourceHighlightSettings} from './WordSourceHighlightSettings.vue';
