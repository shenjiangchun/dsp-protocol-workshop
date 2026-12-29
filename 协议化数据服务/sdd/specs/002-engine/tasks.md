# 任务 002：表达式、模板与执行引擎

- [x] 2.1 Decimal：`src/expr/decimal.ts`。测试 `test/expr-decimal.test.ts`。
- [x] 2.2 词法与解析：`src/expr/lexer.ts`、`parser.ts`、`ast.ts`。测试 `test/expr-parser.test.ts`，含拒绝项与性质测试。
- [x] 2.3 求值与函数：`src/expr/values.ts`、`functions.ts`、`compile.ts`。测试 `test/expr-eval.test.ts`、`test/expr-functions.test.ts`。
- [x] 2.4 formula 接入十进制：`src/formula/shared.ts`、`aggregate.ts` 的算术改走 Decimal；补 `unnest`、`unpivot` 算子与窗口函数 `share`、`runningSum`。测试补在 `test/formula-*.test.ts`。
- [x] 2.5 模板：`src/template/`。测试 `test/template-*.test.ts`。
- [x] 2.6 Markdown 子集：`src/template/markdown.ts`。测试 `test/template-markdown.test.ts`，含注入用例。
- [x] 2.7 引擎：运行上下文、调度、上限、轨迹：`src/engine/`。测试 `test/engine-*.test.ts`。
- [x] 2.8 架构测试：`test/architecture.test.ts`，守住依赖方向与 500 行上限。

## 依赖

- 2.4 依赖 2.1 与 `src/formula`（已实现九个算子）。
- 2.7 依赖 `src/protocol` 的 Plan 类型；可以先定义最小的计划类型推进。

## 完成情况

完成于 2026-12-26。子协议调用单独放在 engine/call.ts，运行结束回调 onProtocolRun（决策 D76）；统一错误 DspError 带行列（决策 D65）。测试在 engine-executor、engine-control、engine-limits、engine-trace 四个文件里。

## 评审整改（2026-12-29）

- [x] 2.10.1 验收写隔离（D168）：含写服务验收真实发送 0、替身记录目标与内容
- [x] 2.10.2 回退语义（D170）：v2→v3→v2→v4 回退目标是 v2
- [x] 2.10.3 依赖候选预跑（D173）：删列候选被拦并列出依赖链
