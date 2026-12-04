// 兼容入口：旧版模块解析缓存仍指向 src/index.mjs；真正实现已移到 plugin.mjs。
// 下一次完整重启 DSH 后会直接按 package.json 的 main 加载 plugin.mjs。
export * from './plugin.mjs'
