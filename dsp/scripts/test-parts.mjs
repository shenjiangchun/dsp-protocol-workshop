// test-parts.mjs — 按部分统计 dsp 的自动化测试数：逐个测试文件单独跑，按文件名前缀归到七个部分。
// 用法：node --no-warnings scripts/test-parts.mjs            （不接库）
//       DSP_MYSQL_URL=mysql://… node --no-warnings scripts/test-parts.mjs   （接库：多出存储、内核账本、对接层的接库用例）
// 每行输出“部分 通过 跳过 失败”，最后一行是合计。归类的依据写在 PARTS 里。
import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const testDir = fileURLToPath(new URL("../test/", import.meta.url));

/** 部分与归到它下面的文件名前缀；顺序就是输出的顺序。 */
const PARTS = [
  ["协议", ["xml", "protocol-", "query."]],
  ["表达式模板与 formula", ["expr-", "template-", "formula-"]],
  ["引擎", ["engine-"]],
  ["工具", ["tool-", "tools-registry", "render-", "sandbox"]],
  ["运行期", ["registry", "gateway", "monitor", "cron", "adapters-http-server", "e2e-json-api", "file-input", "mcp-stream", "demo-sql", "table.", "smoke", "index.", "async-jobs", "event-trigger", "notify-signing", "plan-catalog", "acceptance-write-isolation", "streaming"]],
  ["控制台与智能体", ["console-", "model-agent", "model-prompt", "fix-case", "retrieval-clarify"]],
  ["对接层", ["platform", "architecture", "http-client", "model-gateway", "mysql-store", "config-loading", "integration-contract"]],
];

const files = readdirSync(testDir).filter((name) => name.endsWith(".test.ts")).sort();
const partOf = (name) => PARTS.find(([, prefixes]) => prefixes.some((prefix) => name.startsWith(prefix)))?.[0];
const unassigned = files.filter((name) => partOf(name) === undefined);
if (unassigned.length > 0) {
  console.error(`这些测试文件没有归到任何部分，先在 PARTS 里归类：${unassigned.join("、")}`);
  process.exit(2);
}

const tally = new Map(PARTS.map(([part]) => [part, { pass: 0, skip: 0, fail: 0, files: 0 }]));
await Promise.all(files.map(async (name) => {
  let tap = "";
  try {
    ({ stdout: tap } = await run(process.execPath, ["--test", "--test-reporter=tap", `${testDir}${name}`], { maxBuffer: 64 * 1024 * 1024 }));
  } catch (err) {
    tap = `${err.stdout ?? ""}\n${err.stderr ?? ""}`;
  }
  const count = (label) => Number((tap.match(new RegExp(`^# ${label} (\\d+)$`, "m")) ?? [])[1] ?? 0);
  const cell = tally.get(partOf(name));
  cell.pass += count("pass");
  cell.skip += count("skip");
  cell.fail += count("fail");
  cell.files += 1;
}));

const total = { pass: 0, skip: 0, fail: 0, files: 0 };
for (const [part, cell] of tally) {
  console.log(`${part}：通过 ${cell.pass}、跳过 ${cell.skip}、失败 ${cell.fail}（${cell.files} 个文件）`);
  for (const key of Object.keys(total)) total[key] += cell[key];
}
console.log(`合计：通过 ${total.pass}、跳过 ${total.skip}、失败 ${total.fail}（${total.files} 个文件，共 ${total.pass + total.skip + total.fail} 项）`);
process.exit(total.fail === 0 ? 0 : 1);
