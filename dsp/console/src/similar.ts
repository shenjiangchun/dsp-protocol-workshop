/**
 * 重复识别的提示：新建服务时，注册表里已经有相似的服务就显示一条，带原因与链接。
 * 没有候选时什么都不画（不出空状态）。
 */
import type { SimilarView } from "../../src/adapters/console/types.ts";
import { api } from "./api.ts";
import { h, icon, tag } from "./ui.ts";

const STATUS: Readonly<Record<string, { label: string; cls: string }>> = {
  active: { label: "已激活", cls: "tag-on" },
  disabled: { label: "已禁用", cls: "tag-off" },
  draft: { label: "草稿", cls: "tag-warn" },
};

/** 一条“可能已有相似的服务：…（原因）”的提示；没有候选时为 undefined。 */
export function similarNotice(candidates: readonly SimilarView[] | undefined, options: { title?: string } = {}): HTMLElement | undefined {
  if (candidates === undefined || candidates.length === 0) return undefined;
  const list = h("ul", { class: "steps-inline" }, ...candidates.map((item) => {
    const status = item.status === undefined ? undefined : STATUS[item.status];
    return h("li", null,
      h("a", { href: `#/service/${encodeURIComponent(item.serviceId)}` }, `「${item.name}」`),
      item.version === undefined ? "" : h("span", { class: "muted" }, ` v${item.version}`),
      status === undefined ? "" : tag(status.label, status.cls),
      h("span", { class: "muted" }, `：${item.reason}`));
  }));
  return h("div", { class: "warn-box", role: "status" }, icon("alert"),
    h("div", null,
      h("b", null, options.title ?? "可能已有相似的服务"),
      list,
      h("p", { class: "small" }, "先打开看看它是不是已经满足需求；确实要另建一个，再点「完成」。")));
}

/** 创建页右栏里放这条提示的位置：空着时不占位。 */
export interface SimilarSlot {
  /** 放进页面一次；之后由 check、clear 换内容。 */
  readonly el: HTMLElement;
  /** 换了一份草稿就问一次接口。不是新建（给已有服务出新版本）时清空：它不用和自己比。 */
  check(xml: string | undefined, mode: string | undefined): Promise<void>;
  /** 完成之后撤掉：保存前算出来的候选随完成结果回来，提示挪到结果里。 */
  clear(): void;
}

export function similarSlot(): SimilarSlot {
  const el = h("div", { hidden: "" });
  // 每次查一个序号：慢请求回来时序号不对就丢弃，避免旧草稿的候选盖到新草稿上
  let ticket = 0;
  const draw = (notice: HTMLElement | undefined): void => {
    el.replaceChildren(...(notice === undefined ? [] : [notice]));
    el.hidden = notice === undefined;
  };
  return {
    el,
    async check(xml, mode) {
      const mine = ++ticket;
      draw(undefined);
      if (xml === undefined || mode !== "create") return;
      try {
        const page = await api.similar(xml);
        if (mine !== ticket) return;
        draw(similarNotice(page.similar));
      } catch {
        // 查不到相似的服务不该打断创建流：什么都不显示
      }
    },
    clear() {
      ticket += 1;
      draw(undefined);
    },
  };
}
