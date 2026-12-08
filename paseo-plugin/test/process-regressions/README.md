# 进程级 Windows 适配回归模块

这里的每个 `*.cjs` 都是一个回归模块，导出：

```js
module.exports = function register({ test, assert, buildDir, asPlatform, requireBuilt }) {
  test("…", () => { /* … */ });
};
```

`test/process.test.cjs` 在完成一次 `harness/plugin-build.cjs` 编译后按文件名顺序
`require` 本目录的模块，因此：

- 它们随 `cd paseo-plugin && npm run test:process`（以及 `npm test`、offline CI）一起执行，
  不需要第二棵编译树；
- 各模块可以 `require("../../server/xxx.ts")`（相对本目录；`process.test.cjs` 已注册 TS 转译加载器），
  也可以用 `requireBuilt("server/xxx.js")` 读共享编译树；
- 一个模块一个写域：并行改动时不要编辑别的模块或 `process.test.cjs`。

跨平台逻辑用显式 `platform` / `env` 参数测试，不依赖真实 Windows；每条用例自建
`mkdtemp` 夹具并在 `t.after` 清理，不读写真实 `$DSH_HOME` / `~/.dsh`。

并行跑测试时用独立编译目录，避免共用 `.dbg-process-test`：

```bash
PASEO_PROCESS_BUILD_DIR=.dbg-process-test-<name> npm run test:process
```
