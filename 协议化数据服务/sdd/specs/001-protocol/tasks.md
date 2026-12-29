# 任务 001：协议的解析、校验与编译

每个任务先写失败的测试，再写实现。完成一项勾一项。

- [x] 1.1 模型：`src/protocol/model.ts`，类型与 XML 元素一一对应，每个节点带 `path`、`line`。测试 `test/protocol-model.test.ts`。
- [x] 1.2 加载：`src/protocol/load.ts`，XmlElement → ProtocolDoc。只做形状：必填、枚举、数字、时长、列表。错误带行列。测试 `test/protocol-load.test.ts`：11 个样例全部加载成功；每个形状错误至少一个负例。
- [x] 1.3 结构规则：`src/protocol/structure.ts`。测试 `test/protocol-structure.test.ts`：工具与步骤体匹配的全部组合。
- [x] 1.4 引用与依赖图：`src/protocol/refs.ts`、`graph.ts`。测试 `test/protocol-refs.test.ts`：悬空引用、成环、重名、互斥分支同名。
- [x] 1.5 表达式检查：`src/protocol/exprcheck.ts`。测试 `test/protocol-exprcheck.test.ts`：作用域内的名字可用，作用域外的名字报错。
- [x] 1.6 SQL：`src/protocol/sql.ts`。测试 `test/protocol-sql.test.ts`：字面量渲染、条件块、单条语句约束。
- [x] 1.7 表与列提取：`src/protocol/sqlrefs.ts`。测试 `test/protocol-sqlrefs.test.ts`：子查询、CTE、注释、字符串、逗号列表。
- [x] 1.8 语义规则：`src/protocol/rules.ts`。测试 `test/protocol-rules.test.ts`：登记项、密级、触发方式、凭据、输出与接口。
- [x] 1.9 编译：`src/protocol/compile.ts`。测试 `test/protocol-compile.test.ts`：11 个样例编译出的计划可执行（配合引擎的假端口）；事实字段正确。
- [x] 1.10 样例回归与交叉校验：`test/fixtures/protocols/` 放样例副本；`test/protocol-golden.test.ts` 全部通过。

## 依赖

- 1.2 依赖 `src/xml`。
- 1.5、1.6、1.9 依赖 `src/expr`（规格 002）。在它完成之前，先用注入的 `ExpressionRuntime` 假实现推进 1.1 到 1.4、1.7、1.8。

## 完成情况

完成于 2026-12-26。编译拆成 validate.ts（完整校验）、facts.ts（协议事实）、compile-body.ts（步骤体）、compile.ts（编排）四个文件，守住单文件 500 行；compile.ts 另含 indexSteps、protocolErrors。编译测试 36 项，11 个样例里 10 个可编译（样例 10 含写操作，见决策 D71），黄金回归、模型、结构、引用、表达式检查、SQL、表列提取、语义规则测试全部通过。

## 评审整改（2026-12-29）

- [x] 1.11.1 compat 扩字段与入口（D169）：compat 测试补「改字段/改路径/改工具名报破坏，新增可选列兼容」
- [x] 1.11.2 exprcheck 行字段收紧（D172）：已知列集拼错被拒并提示相近列名；未知列集放行
- [x] 1.11.3 夹具与文档一致性（D174）：夹具 02/04 全过 XSD 与编译；设计稿无旧规则

## 评审整改第二弹（2026-12-30）

- [x] 1.12.1 join cardinality 全链路（D176）
