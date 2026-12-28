/**
 * 生成建表语句：node scripts/ddl.ts            → 写 migrations/dsp_tables.sql（生产与 UAT 两套表名）
 *                    node scripts/ddl.ts --stdout → 只打印到标准输出
 * 语句来自 src/platform/mysql/ddl.ts，带小数秒（DATETIME(3)）的写法，交给平台的建表流程执行；
 * 运行期自己建表时按数据库版本决定带不带小数秒（createMySqlStores）。
 */
import { writeFileSync } from "node:fs";
import { dspDdl, dspTableNames } from "../src/platform/mysql/ddl.ts";

const stdout = process.argv.includes("--stdout");
const blocks = ["_prod", "_uat"].map((suffix) => {
  const env = suffix === "_prod" ? "生产" : "UAT";
  return `-- ───────── ${env}（表名后缀 ${suffix}）─────────\n${dspDdl(dspTableNames(suffix)).join("\n\n")}`;
});
const text = `-- 协议化数据服务的建表语句。由 scripts/ddl.ts 生成，不要手改；改表先改 src/platform/mysql/ddl.ts 再重新生成。
-- 都是 IF NOT EXISTS，可以重复执行。放到平台的建表流程里按环境执行对应的一段。
-- 与平台范式的差别：JSON 存成 TEXT（应用层校验）；主键用业务键；时间列带毫秒（DATETIME(3)）。

${blocks.join("\n\n")}
`;
if (stdout) process.stdout.write(text);
else {
  writeFileSync(new URL("../migrations/dsp_tables.sql", import.meta.url), text);
  console.log("已写 migrations/dsp_tables.sql");
}
