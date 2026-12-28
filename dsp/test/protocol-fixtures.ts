// 协议测试共用的夹具：12 个样例的读取、加载，以及把它们用到的登记项都登记了的环境。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { BUILTIN_TOOLS, loadProtocol } from "../src/protocol/index.ts";
import type { CheckEnv, ProtocolDoc } from "../src/protocol/index.ts";

export const FIXTURES = new URL("./fixtures/protocols/", import.meta.url);
export const FILES: string[] = readdirSync(FIXTURES).filter((name) => name.endsWith(".dsp.xml")).sort();
export const sample = (file: string): string => readFileSync(new URL(file, FIXTURES), "utf8");

/** 样例里出站请求与定时推送用到的 4 个主机。 */
export const HOSTS: ReadonlySet<string> = new Set(["crm.internal.example.com", "wiki.internal.example.com", "erp.internal.example.com", "im.example.com"]);
/** 样例里引用的凭据。 */
export const CREDS: readonly string[] = ["caller:cookie", "secret:WIKI_TOKEN", "secret:ERP_API_KEY", "secret:SALES_REPORT_BOT"];

/** 把 12 个样例用到的数据源、表、工具、渲染目标、凭据、主机都登记了的环境；各用例按需覆盖。 */
export function sampleEnv(over: Partial<CheckEnv> = {}): CheckEnv {
  return {
    datasources: new Map([["dw_sales", { dialect: "hive", defaultRisk: "internal" }]]),
    registeredTables: new Map<string, string[]>([
      ["dws_sales_region_monthly", ["region_code", "month", "sales_amt"]],
      ["dim_sales_target", ["region_code", "target_amt", "year"]],
      ["dwd_sales_di", ["region_code", "channel_code", "sale_date", "sales_amt", "customer_id"]],
    ]),
    tools: new Set(BUILTIN_TOOLS),
    renderTargets: new Set(["md", "html", "txt", "csv", "xlsx", "png", "pdf"]),
    credentialSources: new Set(CREDS),
    outboundAllow: (url) => HOSTS.has(url.host),
    sandboxVerified: true,
    llmAvailable: true,
    anonymousAllowed: false,
    ...over,
  };
}

/** 加载一份样例，断言 XML 形状合法。 */
export function loadSample(file: string, xml: string = sample(file)): ProtocolDoc {
  const result = loadProtocol(xml);
  assert.deepEqual(result.errors, [], `${file}：${JSON.stringify(result.errors, null, 2)}`);
  return result.doc ?? assert.fail(`${file}：应有 doc`);
}
