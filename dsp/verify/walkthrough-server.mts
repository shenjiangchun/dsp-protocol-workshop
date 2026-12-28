/**
 * 走查用的服务：与 npm run demo 同一个控制台，另配一个按脚本回答的智能体（模型版的替身）。
 *
 * 为什么需要它：离线规则版对已存在的模板服务一律按“修改”处理，走不到“新建一个与已有服务相似的服务”这一步，
 * 页面上的相似服务提示只在新建模式出现。这里用与模型版同一个接口（ConsoleAgent）的替身，按固定的话回一份新建模式的草稿，
 * 让走查离线、可重放。其它页面（详情、监控、文件入参）不受影响。
 *
 *   node --no-warnings verify/walkthrough-server.mts [端口]        # 默认 8791；只在 127.0.0.1 上监听
 *   由 C:\tmp\zc_build_dsp\walk_v22.mjs 驱动无头 Edge 走一遍（也可手工在浏览器里点）。
 */
import { previewOf } from "../src/adapters/console/views.ts";
import { createOfflineAgent } from "../src/adapters/console/agent/index.ts";
import { startConsole } from "../src/adapters/console/index.ts";
import type { ConverseView } from "../src/adapters/console/types.ts";
import type { ConsoleAgent, ConsoleState } from "../src/adapters/console/state.ts";

/** 相似服务提示要的触发词；别的请求交给离线规则版。 */
const DUPLICATE_ASK = "各大区近 12 个月的销售汇总和目标达成率";

/** 一份“新的”汇总服务：与已有的各大区销售汇总同表、同口径，只是标识与接口路径换了一个。 */
function duplicateOf(state: ConsoleState): string | undefined {
  const xml = state.templates.get("sales.region.summary")?.render({ ...state.templates.get("sales.region.summary")?.base });
  return xml?.replace('id="sales.region.summary"', 'id="sales.region.summary.v2"').replace("/v1/sales/region-summary", "/v1/sales/region-summary-v2");
}

/** 模型版的替身：只在被问到那一句时按脚本回答（新建模式），其余原样转给离线规则版。 */
function scriptedAgent(): ConsoleAgent {
  const offline = createOfflineAgent();
  return {
    info: { ...offline.info, kind: "model", model: "走查替身（固定回答）", label: "走查替身 · 固定回答", description: "走查用：只对一句话按脚本回一份新建模式的草稿，其余同离线规则版。" },
    async converse(state, message, draft) {
      if (!message.includes(DUPLICATE_ASK)) return offline.converse(state, message, draft);
      const xml = duplicateOf(state);
      if (xml === undefined) throw new Error("演示模板 sales.region.summary 不在，走查替身造不出草稿");
      const compiled = await state.compiler.compile(xml);
      const view: ConverseView = {
        reply: "好的，我来做一份各大区销售汇总。协议草稿已经生成，先调试，满意后再完成。",
        draft: { ...draft, xml },
        understood: ["各大区", "近 12 个月", "销售额", "目标达成率"],
        missed: [],
        suggestions: [],
        xml,
        preview: previewOf(xml, { errors: compiled.errors ?? [], warnings: compiled.warnings ?? [], facts: compiled.plan?.facts }),
        mode: "create",
      };
      return view;
    },
  };
}

const port = Number(process.argv[2]);
// 合成 30 天的调用历史：监控页的「近 30 天」一档有完整的数据，「近 90 天」一档只有前 30 天
const handle = await startConsole({ port: Number.isInteger(port) && port > 0 ? port : 8791, agent: scriptedAgent(), timing: {}, historyDays: 30 });
console.log(`走查服务已启动：${handle.url}/console/（按 Ctrl+C 停止）`);

const stop = (): void => {
  void handle.close().finally(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
