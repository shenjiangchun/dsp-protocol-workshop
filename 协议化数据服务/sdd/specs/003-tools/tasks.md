# 任务 003：通用工具

- [x] 3.1 登记表：`src/tools/registry.ts`。测试 `test/tools-registry.test.ts`。
- [x] 3.2 formula 与 expr：`src/tools/formula.ts`、`expr.ts`。测试 `test/tool-formula.test.ts`、`test/tool-expr.test.ts`。
- [x] 3.3 sql：`src/tools/sql.ts`。测试 `test/tool-sql.test.ts`：渲染、权限、截断、超时。
- [x] 3.4 protocol：`src/tools/protocol.ts`。测试 `test/tool-protocol.test.ts`。
- [x] 3.5 render 文本目标：`src/tools/render/text.ts`、`csv.ts`。测试 `test/tool-render-text.test.ts`、`test/tool-render-csv.test.ts`。
- [x] 3.6 render 文件目标：`src/tools/render/files.ts`。测试 `test/tool-render-files.test.ts`。
- [x] 3.7 http：`src/tools/http.ts`。测试 `test/tool-http.test.ts`（契约）。
- [x] 3.8 script、llm：`src/tools/script.ts`、`llm.ts`。测试 `test/tool-script.test.ts`、`test/tool-llm.test.ts`（契约）。
- [x] 3.9 端到端：样例 01 用假数据源跑通，返回的 JSON 与预期一致。测试 `test/e2e-json-api.test.ts`。

## 依赖

- 3.2 依赖 `src/formula` 与 `src/expr`。
- 3.3 依赖 `src/protocol/sql.ts` 的渲染结果（通过计划节点）。
- 3.9 依赖规格 001、002 全部完成。

## 完成情况

完成于 2026-12-26。formula 的值进入运算即规范成十进制数（决策 D62），排序方向的默认见决策 D68；文本渲染目标只带模板原文（决策 D73）；html 模板编译期拒绝脚本（决策 D54）。测试在 formula-*、tool-*、template-*、tools-registry 各文件里。

## 评审整改第二弹（2026-12-30）

- [x] 3.10.1 join 基数查重（D176）
