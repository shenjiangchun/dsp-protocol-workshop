/**
 * 服务上的写操作：激活、禁用、启用、回退、手动触发定时。列表页与详情页共用。
 * 每个操作先弹确认（把资格、兼容性、用例说清楚），再调接口，结果用提示条回报。
 */
import type { ServiceDetail } from "../../src/adapters/console/types.ts";
import { api, describeError } from "./api.ts";
import { go } from "./state.ts";
import { confirm, errorCard, h, modal, riskTag, toast } from "./ui.ts";
import { kv } from "./components.ts";
import type { Child } from "./ui.ts";

export type Refresh = () => void | Promise<void>;

/** 调接口、用提示条回报；失败时把服务端给的原因说出来（比如没有可回退的兼容版本）。 */
async function act(run: () => Promise<{ message: string }>, refresh: Refresh): Promise<void> {
  try {
    toast((await run()).message);
  } catch (err) {
    const described = describeError(err);
    toast(described.hint === undefined ? described.title : `${described.title}。${described.hint}`, "danger");
  }
  await refresh();
}

/** 激活某个版本：先把这个版本的资格、兼容性、用例摆出来。 */
export async function activateFlow(serviceId: string, version: number, refresh: Refresh): Promise<void> {
  let detail: ServiceDetail;
  try {
    detail = await api.service(serviceId, version);
  } catch (err) {
    toast(describeError(err).title, "danger");
    return;
  }
  const { gate, compat } = detail;
  const state = detail.versions.find((item) => item.version === version)?.state;
  const breaking = compat !== undefined && !compat.compatible;
  const facts: Array<readonly [string, Child]> = [
    ["服务", `${detail.service.name}（${serviceId}）`],
    ["版本", `v${version} · ${state === "draft" ? "草稿" : state === "active" ? "当前生效版本" : "激活过"}${detail.service.activeVersion === undefined ? "；首次激活" : `；当前生效 v${detail.service.activeVersion}`}`],
    ["密级", riskTag(detail.facts.risk)],
    ["验收用例", detail.tests.length === 0 ? "没有用例，激活会被拒" : `${detail.tests.length} 个：${detail.tests.map((test) => test.name).join("、")}`],
  ];
  if (gate.needsSecondPerson) facts.push(["须第二人激活的原因", gate.reasons.join("、")]);
  if (gate.problems.length > 0) facts.push(["你不能激活的原因", gate.problems.join("、")]);
  // 不能激活时下面的错误卡片会说明原因，这里不再重复一遍
  if (gate.canActivate) facts.push(["你的资格", gate.hint ?? "可以激活"]);

  const body: HTMLElement[] = [kv(facts)];
  let accept: HTMLInputElement | undefined;
  if (breaking && compat !== undefined) {
    body.push(errorCard({ code: "COMPAT", message: `v${version} 与当前生效版本不兼容`, hint: compat.breaking.join("；") }, { warn: true }));
    accept = h("input", { type: "checkbox", id: "accept-breaking" });
    body.push(h("label", { class: "row small", for: "accept-breaking" }, accept, h("span", null, "我确认接受这些破坏性变更：依赖方会用新版本重跑验收用例，通过后才切换。")));
  }
  if (!gate.canActivate) {
    body.push(errorCard({ code: gate.code ?? "FORBIDDEN", message: gate.hint ?? "你不能激活这个版本", hint: gate.needsSecondPerson ? "换一位管理员或评审角色的同事登录后再试（右上角「切换账号」）" : undefined }));
  }

  const handle = modal({
    title: `激活 ${detail.service.name} v${version}`,
    body,
    actions: [
      { label: "取消", onClick: () => handle.close() },
      {
        label: breaking ? "接受变更并激活" : "激活",
        kind: "primary",
        // 不兼容的版本要先勾选“接受破坏性变更”
        disabled: !gate.canActivate || breaking,
        onClick: async () => {
          handle.setBusy(true);
          try {
            // 带上看过的这一版的内容哈希：草稿被别人重新保存时服务端会拦下
            const result = await api.activate(serviceId, version, accept?.checked === true, detail.contentHash);
            handle.close();
            toast(result.message);
            await refresh();
          } catch (err) {
            const described = describeError(err);
            handle.body.appendChild(errorCard({ code: described.code, message: described.title, hint: described.hint }));
            handle.setBusy(false);
          }
        },
      },
    ],
  });
  const confirmButton = handle.buttons[handle.buttons.length - 1];
  if (accept !== undefined && confirmButton !== undefined) {
    accept.addEventListener("change", () => { confirmButton.disabled = !gate.canActivate || !accept.checked; });
  }
}

/** 禁用或启用。禁用前把依赖它的服务列出来。 */
export async function toggleEnabled(item: { id: string; name: string; enabled: boolean; status: string }, refresh: Refresh): Promise<void> {
  if (item.enabled && item.status !== "draft") {
    let dependents: string[] = [];
    try {
      dependents = (await api.service(item.id)).dependents.map((dep) => `「${dep.name}」`);
    } catch (err) {
      toast(describeError(err).title, "danger");
      return;
    }
    const ok = await confirm({
      title: `禁用「${item.name}」`,
      okLabel: "禁用",
      okKind: "danger",
      body: [
        h("p", null, "禁用后对外不可调用，版本与定义都保留；之后可以再启用。"),
        dependents.length === 0
          ? h("p", { class: "muted small" }, "没有别的服务依赖它。")
          : h("div", { class: "warn-box" }, h("div", null, h("b", null, "有服务依赖它"), h("p", null, `${dependents.join("、")}嵌套调用这个服务，禁用后它们调用时会返回冲突错误（409）。`))),
      ],
    });
    if (!ok) return;
    await act(() => api.disable(item.id), refresh);
  } else {
    await act(() => api.enable(item.id), refresh);
  }
}

export async function rollbackFlow(item: { id: string; name: string }, to: number | undefined, refresh: Refresh): Promise<void> {
  const ok = await confirm({
    title: `回退「${item.name}」`,
    okLabel: "回退",
    body: [h("p", null, `${to === undefined ? "" : `回到 v${to}。`}当前生效版本变成历史版本；依赖它的服务会用回退后的版本运行。`)],
  });
  if (!ok) return;
  await act(() => api.rollback(item.id), refresh);
}

/** 手动触发一次定时任务，用来验证配置；平时由调度器触发。 */
export async function runScheduleFlow(item: { id: string; name: string }, refresh: Refresh): Promise<void> {
  await act(() => api.runSchedule(item.id), refresh);
}

/** 重命名展示名：只改列表/详情页显示，不改协议内容与调用方。 */
export async function renameFlow(serviceId: string, currentName: string, refresh: Refresh): Promise<void> {
  const input = h("input", { type: "text", value: currentName, "aria-label": "服务名称" });
  input.style.width = "360px";
  const errorBox = h("div", { class: "stack" });
  const handle = modal({
    title: "重命名服务",
    body: [h("p", { class: "muted small" }, "只改展示名称，不改协议内容、接口路径与调用方。"), input, errorBox],
    actions: [
      { label: "取消", onClick: () => handle.close() },
      {
        label: "保存", kind: "primary",
        onClick: async () => {
          handle.setBusy(true);
          try {
            const result = await api.rename(serviceId, input.value);
            handle.close();
            toast(result.message);
            await refresh();
          } catch (err) {
            const described = describeError(err);
            errorBox.replaceChildren(errorCard({ code: described.code, message: described.title, hint: described.hint }));
            handle.setBusy(false);
          }
        },
      },
    ],
  });
  input.focus();
  input.select();
}

/** 删除整个服务（连同版本）：有依赖方会被服务端拒绝。 */
export async function deleteServiceFlow(serviceId: string, name: string, refresh: Refresh): Promise<void> {
  const ok = await confirm({
    title: `删除服务「${name}」？`,
    okLabel: "删除服务", okKind: "danger",
    body: [h("p", null, "服务与它的全部版本都会被移除，接口、MCP 工具与定时任务立即失效，且不能恢复。"), h("p", { class: "muted small" }, `服务标识：${serviceId}。有服务嵌套依赖它时不能删除。`)],
  });
  if (!ok) return;
  try {
    toast((await api.deleteService(serviceId)).message);
    go("#/services");
  } catch (err) {
    const described = describeError(err);
    toast(described.hint === undefined ? described.title : `${described.title}。${described.hint}`, "danger");
    await refresh();
  }
}

/** 删除草稿或历史版本（生效版本不能删）。删的是当前正在看的版本时回到默认版本。 */
export async function deleteVersionFlow(serviceId: string, version: number, current: boolean, refresh: Refresh): Promise<void> {
  const ok = await confirm({
    title: `删除版本 v${version}？`,
    okLabel: "删除版本", okKind: "danger",
    body: [h("p", null, "这个版本的协议、验收用例与历史记录都会移除，且不能恢复。")],
  });
  if (!ok) return;
  try {
    toast((await api.deleteVersion(serviceId, version)).message);
    if (current) go(`#/service/${encodeURIComponent(serviceId)}`);
    else await refresh();
  } catch (err) {
    const described = describeError(err);
    toast(described.hint === undefined ? described.title : `${described.title}。${described.hint}`, "danger");
    await refresh();
  }
}
