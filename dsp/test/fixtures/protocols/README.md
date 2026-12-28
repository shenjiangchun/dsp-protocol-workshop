# 协议样例（副本）

本目录下的 12 个 `*.dsp.xml` 是 `协议设计/examples/` 下同名文件的**原样副本**，逐字节一致。

- 来源：`C:\低代码agent数据服务\协议设计\examples\`（规约：`协议设计\dsp-protocol-2.0.xsd`）
- 用途：`test/protocol-load.test.ts`、`test/protocol-golden.test.ts` 的样例回归。规格 001 的验收条件要求这些样例加载零错误。
- **不要直接改这里的文件。** 样例的唯一事实来源是 `协议设计/examples`；那边的修改要同步到这里：

  ```bash
  cd dsp
  cp "../协议设计/examples/"*.dsp.xml test/fixtures/protocols/
  ```

  新增或删减样例时，同步改 `test/protocol-load.test.ts` 与 `test/protocol-golden.test.ts` 里对样例数量与清单的断言。

## 样例清单

| 文件 | 场景 | 用到的工具 |
| --- | --- | --- |
| `01-json-api.dsp.xml` | 纯 JSON 接口，同时暴露接口与 MCP | sql、formula |
| `02-excel-export.dsp.xml` | Excel 导出，两个工作表 | protocol、sql、render |
| `03-report-md-html-pdf.dsp.xml` | Markdown、HTML、PDF 三种报告 | protocol、sql、render |
| `04-chart-png.dsp.xml` | ECharts 图导出 PNG | sql、render |
| `05-api-call-cookie-passthrough.dsp.xml` | 调内部接口并透传触发者 Cookie | http、formula、sql |
| `06-analysis-insight.dsp.xml` | 统计找异常，大模型写解读 | sql、llm |
| `07-schedule-push.dsp.xml` | 每周定时生成报告并推送 | protocol、render |
| `08-control-flow.dsp.xml` | 条件、并发、循环 | sql、formula、http |
| `09-file-input-match.dsp.xml` | 上传名单与库表比对 | sql、formula |
| `10-paged-pull-and-writeback.dsp.xml` | 分页拉取、拼报文、回写 | http、formula、expr |
| `11-script-format.dsp.xml` | 脚本的写法 | sql、script |
| `12-declarative-query.dsp.xml` | 声明式查询：与 01 是同一个服务，查数据用 `<query>` 声明而不手写 SQL | sql、formula |

## 已知结果

- 11 个样例加载、结构、引用、依赖图全部零问题。
- 语义规则：只有 `10-paged-pull-and-writeback.dsp.xml` 报错，因为它含 `effect="write"`（含写操作的版本不能激活）。
- 完整校验与编译（`test/protocol-compile.test.ts`）：十个样例编译出计划；`10-paged-pull-and-writeback.dsp.xml` 因写操作被拒（决策 D71）。
- `08-control-flow.dsp.xml` 的两条 SQL 同源却用 formula 关联，属于“formula 两侧同源”的告警，不在协议前半部分的范围内。
