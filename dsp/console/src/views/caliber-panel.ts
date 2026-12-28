/**
 * 服务详情里的口径面板（只读）：这个版本引用的语义绑定与表列、口径指纹，与对照版本的逐条差异；
 * 接了语义平台时，每个绑定在平台上的当前状态。
 */
import type { CaliberChangeView, CaliberTableView } from "../../../src/adapters/console/types.ts";
import type { ServiceDetail } from "../../../src/adapters/console/types.ts";
import { h, icon, table, tag } from "../ui.ts";
import type { Child } from "../ui.ts";

const KIND_NAME: Readonly<Record<string, string>> = { metric: "指标", dimension: "维度", term: "术语" };

/** 一处变化的记号与颜色：新增绿色加号，删除红色减号，改版本号黑色加减号。 */
function changeMark(kind: CaliberChangeView["kind"]): { mark: string; cls: string } {
  if (kind.endsWith("added")) return { mark: "+", cls: "add" };
  if (kind.endsWith("removed")) return { mark: "−", cls: "del" };
  return { mark: "±", cls: "mod" };
}

/** 绑定在语义平台上的状态标签。 */
function platformTag(binding: ServiceDetail["caliber"]["bindings"][number]): Child {
  const platform = binding.platform;
  if (platform === undefined) return "";
  if (platform.state === "same") return tag(`平台版本一致${platform.version === undefined ? "" : `（${platform.version}）`}`, "tag-on", "check");
  if (platform.state === "changed") return tag(`平台已更新到 ${platform.version ?? "新版本"}，协议引用 ${binding.version ?? "未指定"}`, "tag-warn", "alert");
  if (platform.state === "unpinned") return tag("协议没有固定版本，判断不了", "tag-info");
  return tag("平台上没有这个定义", "tag-danger", "x");
}

function bindingsTable(detail: ServiceDetail): HTMLElement {
  const rows = detail.caliber.bindings.map((binding) => [
    KIND_NAME[binding.kind] ?? binding.kind,
    h("span", { class: "mono" }, binding.ref),
    binding.alias === undefined ? h("span", { class: "muted" }, "—") : h("span", { class: "mono" }, binding.alias),
    binding.version === undefined ? h("span", { class: "muted" }, "未固定") : h("span", { class: "mono" }, binding.version),
    platformTag(binding),
  ]);
  return table(["种类", "引用", "别名", "版本", "语义平台"], rows, { empty: "没有引用语义层的定义。" });
}

/** 表列：每张表一行，列名排成小块。 */
function tablesList(tables: readonly CaliberTableView[]): HTMLElement {
  const list = h("ul", { class: "dep-list" });
  for (const item of tables) {
    list.appendChild(h("li", null,
      h("div", { class: "row" }, h("span", { class: "mono" }, item.datasource === "" ? item.table : `${item.datasource}.${item.table}`), h("span", { class: "sub" }, `${item.columns.length} 列`)),
      item.columns.length === 0
        ? h("span", { class: "muted small" }, "没认出具体的列（SQL 里只用带限定的写法或函数）")
        : h("div", { class: "chips" }, ...item.columns.map((column) => h("span", { class: "chip" }, column)))));
  }
  return list;
}

export function caliberPanel(detail: ServiceDetail): HTMLElement {
  const caliber = detail.caliber;
  const body = h("div", { class: "panel-body stack" });

  body.appendChild(h("div", { class: "policy-line" }, icon("info"),
    h("span", null, h("b", null, `v${caliber.version} 的口径指纹 `), h("span", { class: "mono" }, caliber.fingerprint), `。${caliber.note}`)));

  if (caliber.baseline !== undefined) {
    const who = caliber.baseline.relation === "previous-activated" ? "上一个激活过的版本" : "当前生效版本";
    const changes = h("ul", { class: "diff" });
    for (const change of caliber.changes) {
      const { mark, cls } = changeMark(change.kind);
      changes.appendChild(h("li", { class: cls }, h("span", { class: "mark" }, mark), h("span", { class: "what" }, change.text)));
    }
    body.append(
      h("div", { class: "row" },
        h("b", null, `与${who} v${caliber.baseline.version} 比较`),
        h("span", { class: "mono muted small" }, `对照指纹 ${caliber.baseline.fingerprint}`),
        caliber.changes.length === 0 ? tag("引用没有变化", "tag-on", "check") : tag(`${caliber.changes.length} 处变化`, "tag-warn", "alert")),
      changes,
    );
  }

  if (caliber.bindings.length > 0) body.append(h("b", null, `引用的语义定义（${caliber.bindings.length}）`), bindingsTable(detail));
  if (caliber.tables.length > 0) body.append(h("b", null, `直接读的表（${caliber.tables.length}）`), tablesList(caliber.tables));
  if (caliber.bindings.length === 0 && caliber.tables.length === 0) {
    body.appendChild(h("p", { class: "muted small" }, "这个版本没有引用语义层的定义，也不直接读表（只做内存计算或嵌套调用别的服务）。"));
  }
  if (caliber.history.length > 1) {
    const fingerprints: Child[] = [];
    caliber.history.forEach((item, index) => {
      if (index > 0) fingerprints.push(" · ");
      fingerprints.push(h("span", { class: `mono ${item.fingerprint === caliber.fingerprint ? "" : "muted"}` }, `v${item.version} ${item.fingerprint}`));
    });
    body.appendChild(h("p", { class: "small muted" }, "各版本的口径指纹：", ...fingerprints));
  }
  return h("section", { class: "cell span-2" }, h("div", { class: "panel-head" }, h("h2", null, "口径指纹与漂移巡检"), h("span", { class: "sub" }, "只读：口径指协议引用的语义定义与直接读的表列")), body);
}
