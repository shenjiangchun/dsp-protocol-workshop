/**
 * 新建服务：对话生成 → 调试 → 满意后完成（新建服务，或给已有服务出新版本）。
 *
 * 对话智能体有两种，页面不区分：没配模型时是离线规则版（只认四个演示模板与固定说法）；配了模型网关是模型版。
 * 对话返回的都是一段真正的协议 XML，经真正的编译器编译；调试与完成走的是与详情页相同的接口。
 */
import type { AgentInfo, Change, ClarifyQuestion, ConversationTurn, ConverseView, DebugView, Draft, PreviewView } from "../../../src/adapters/console/types.ts";
import { api, describeError } from "../api.ts";
import { debugPanel } from "../debug.ts";
import { similarNotice, similarSlot } from "../similar.ts";
import { go, state, user } from "../state.ts";
import { button, copyButton, errorCard, h, icon, spinner, tag, toast, xmlBlock } from "../ui.ts";
import { questionCard, thinkingBubble } from "./create-chat.ts";
import type { Child } from "../ui.ts";

const EXAMPLES = ["各大区近 12 个月的销售汇总和目标达成率", "做一个客户销售排行，默认取前 10 名", "客户活动汇总，统计最近 90 天", "客户联系明细，可以按关键字搜"];
/** 模型版不限于四个模板，示例可以更随意；避开已装好的服务名，点了就是新建。 */
const MODEL_EXAMPLES = ["各大区近 12 个月的销售汇总和目标达成率", "各大区销售额的月度趋势，看近 24 个月", "按活动类型统计近 90 天的活动次数和总花费", "查一下最近联系过的客户联系人和职位"];
const OFFLINE: AgentInfo = { kind: "offline", label: "离线规则版 · 未接模型网关", description: "" };

export async function renderCreate(main: HTMLElement, params: URLSearchParams): Promise<void> {
  const serviceId = params.get("service");
  const agent: AgentInfo = state.session?.agent ?? OFFLINE;
  const modelAgent = agent.kind === "model";
  // 状态行跟着实际阶段走：一开始只是「思考中」，收到阶段事件再换（决策 D155）
  const waiting = modelAgent ? "正在思考…" : "正在生成协议并编译…";
  const STAGE_TEXT: Record<string, string> = {
    thinking: "模型正在思考…",
    compiling: "编译器正在检查…",
    testing: "正在用默认入参试运行…",
    inspecting: "正在核对结果…",
  };

  // 数据源范围（决策 D162）：对话开始时锁定；换范围是显式操作，会清掉草稿与上下文
  const datasourceList = await api.datasources();
  const storedRange = localStorage.getItem("dsp-create-datasources");
  const allDsIds = datasourceList.datasources.map((ds) => ds.id);
  let selectedDs = new Set<string>(storedRange === null ? allDsIds : storedRange.split(",").filter((id) => allDsIds.includes(id)));
  if (selectedDs.size === 0) selectedDs = new Set(allDsIds);
  const persistRange = (): void => {
    localStorage.setItem("dsp-create-datasources", [...selectedDs].join(","));
  };
  const rangeChips = h("div", { class: "ds-chips" });
  const refreshChips = (): void => {
    rangeChips.replaceChildren(...datasourceList.datasources.map((ds) => h("button", {
      class: selectedDs.has(ds.id) ? "chip on" : "chip",
      onClick: () => {
        if (busy) {
          toast("正在生成中，先停止或等完成再切换数据源范围");
          return;
        }
        // 换范围是显式操作：已有的草稿与上下文清掉，不出现跨范围表（决策 D162 验收 7）
        selectedDs.has(ds.id) ? selectedDs.delete(ds.id) : selectedDs.add(ds.id);
        if (selectedDs.size === 0) selectedDs = new Set([ds.id]);
        persistRange();
        draft = { mods: {}, datasourceIds: [...selectedDs] };
        if (started || xml !== undefined || lastView !== undefined) {
          started = false;
          xml = undefined;
          preview = undefined;
          lastOk = undefined;
          lastView = undefined;
          understood = [];
          pushMessage("agent", [bubble("数据源范围已切换：草稿与对话上下文已清空，重新描述需求。")]);
        }
        refreshChips();
      },
    }, ds.name)));
  };

  // 会话记录（决策 D156）：这一进程里建服务的每轮对话
  const historyBox = h("div", { class: "history-list" });

  // 左栏：三步
  const steps = h("ol", { class: "steps" },
    h("li", { class: "now", "data-step": "1" }, h("span", { class: "dot" }, "1"), h("span", null, "描述需求", h("span", { class: "sub" }, "说清楚要什么数据、怎么算、怎么暴露"))),
    h("li", { "data-step": "2" }, h("span", { class: "dot" }, "2"), h("span", null, "调试", h("span", { class: "sub" }, "填入参运行，看每一步与产物"))),
    h("li", { "data-step": "3" }, h("span", { class: "dot" }, "3"), h("span", null, "完成", h("span", { class: "sub" }, "保存为新版本；调试通过的那次运行固化为用例"))));
  const aside = h("aside", { class: "panel stack" }, h("div", { class: "panel-head" }, h("h2", null, "三步")), h("div", { class: "panel-body stack" }, steps,
    h("div", { class: "note-line" }, icon("info"), h("span", null,
      h("b", null, modelAgent ? "模型版智能体" : "离线规则版智能体"),
      modelAgent
        ? `：接了模型网关（${agent.model ?? ""}）。它读环境里的数据源、表与列，写出来的协议要过编译器，写错了编译器会把问题喂回去让它改。`
        : "：没有接模型网关，只认四类演示服务（各大区销售汇总、客户销售排行、客户活动汇总、客户联系明细）与固定说法。配了模型网关就是模型版。")),
    h("div", { class: "note-line" }, icon("info"), h("span", null,
      modelAgent
        ? "现在它读的表与列来自演示数据；接上平台之后，换成语义管理平台里的术语、指标、表与字段定义，对话与页面不变。"
        : "接得上模型之后，模型读的是语义管理平台里的术语、指标、表与字段定义，在这里由模板代替。"))),
    // 会话记录（决策 D156）：这一进程里建服务的每轮对话，点一条把当时的协议载入调试区接着改
    h("div", { class: "panel stack" }, h("div", { class: "panel-head" }, h("h2", null, "会话记录")), h("div", { class: "panel-body stack" }, historyBox)));

  // 中栏：对话
  const chat = h("div", { class: "chat", role: "log", "aria-label": "对话" });
  const suggest = h("div", { class: "suggest" });
  const input = h("textarea", { placeholder: "描述你要的数据服务，或说要改什么。Enter 发送，Shift+Enter 换行", "aria-label": "对话输入", rows: 1,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (busy) return;
        void send(input.value);
      }
    } });
  const sendButton = button("", { kind: "primary", className: "send", iconName: "send", ariaLabel: "发送", title: "发送（Enter）", onClick: () => { void send(input.value); } });
  const composer = h("div", { class: "composer" }, input, sendButton);
  // 生成中的等待条：已等待秒数 + 停止生成（发送/Enter/澄清提交共用 busy 锁，避免并发重复发）
  const waitNote = h("span", { class: "small muted" }, "");
  const stopButton = button("停止生成", { kind: "ghost", size: "sm", onClick: () => { void stopGeneration(); } });
  const waitBar = h("div", { class: "row wait-bar", hidden: "" }, spinner(""), waitNote, h("span", { class: "grow" }), stopButton);
  const chatPanel = h("section", { class: "panel chat-panel" },
    h("div", { class: "panel-head" }, h("h1", null, "和智能体对话"), tag(agent.label, "tag-second")), chat, suggest, composer, waitBar);

  // 右栏：协议草稿 / 改动对比 + 调试
  const draftBox = h("div", { class: "debug-body" });
  const changesBox = h("div", { class: "debug-body" });
  const draftMeta = h("div", { class: "draft-meta" });
  const pages: Record<string, HTMLElement> = { draft: draftBox, changes: changesBox };
  const rightTabs = h("div", { class: "tabs right-tabs", role: "tablist" });
  const changeCount = h("span", { class: "tag tag-info", hidden: "" }, "0");
  const showPage = (name: string): void => {
    for (const [key, page] of Object.entries(pages)) page.hidden = key !== name;
    for (const tab of rightTabs.querySelectorAll<HTMLElement>("button")) tab.setAttribute("aria-selected", tab.dataset.page === name ? "true" : "false");
  };
  for (const [key, label] of [["draft", "协议草稿"], ["changes", "改动对比"]] as const) {
    const tab = h("button", { type: "button", role: "tab", "data-page": key, "aria-selected": key === "draft" ? "true" : "false", onClick: () => showPage(key) }, label);
    if (key === "changes") tab.appendChild(changeCount);
    rightTabs.appendChild(tab);
  }
  const debug = debugPanel({
    getXml: () => xml,
    onResult: (result, inputs) => {
      lastOk = { inputs, result };
      updateFinish(result);
    },
  });
  const finishState = h("div", { class: "stack" });
  // 重复识别：草稿生成后问一次接口，有相似的服务就在协议草稿上方提示
  const similar = similarSlot();
  const right = h("section", { class: "panel stack debug-host" },
    h("div", { class: "panel-head" }, rightTabs, copyButton(() => xml ?? "", "复制 XML")),
    draftMeta,
    similar.el,
    h("div", { class: "debug" }, draftBox, changesBox),
    debug.el,
    finishState);

  main.replaceChildren(
    h("div", { class: "view-head" },
      h("div", { class: "lead" }, h("h1", null, serviceId === null ? "新建服务" : "生成新版本"),
        h("p", null, serviceId === null ? "用一句话描述需求，智能体生成协议草稿；调试满意后完成。没有手工表单。" : "在当前版本的基础上改：说改哪里，智能体修改协议草稿；调试满意后保存为新版本。")),
      h("div", { class: "ds-range" }, h("span", { class: "small muted" }, "数据源范围（切换会清空草稿与上下文）："), rangeChips)),
    h("div", { class: "create-layout" }, aside, chatPanel, right));
  refreshChips();
  void refreshHistory();

  // ── 状态 ──
  let busy = false;
  let started = false;
  let abortCtl: AbortController | undefined;
  let waitingTimer: number | undefined;
  let draft: Draft = { mods: {}, datasourceIds: [...selectedDs] };
  let xml: string | undefined;
  let preview: PreviewView | undefined;
  let understood: string[] = [];
  let lastOk: { inputs: Record<string, unknown>; result: DebugView } | undefined;
  let lastView: ConverseView | undefined;

  function markSteps(doneUntil: number, current: number): void {
    for (const li of steps.querySelectorAll<HTMLElement>("li")) {
      const at = Number(li.dataset.step);
      li.className = at <= doneUntil ? "done" : at === current ? "now" : "";
    }
  }

  function pushMessage(role: "user" | "agent", body: Child[]): void {
    const time = new Date();
    const stamp = `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
    chat.appendChild(h("div", { class: `msg msg-${role}` },
      h("div", { class: "msg-avatar", "aria-hidden": "true" }, role === "user" ? (user()?.name.slice(0, 1) ?? "我") : icon("bolt")),
      h("div", { class: "msg-body" }, ...body, h("span", { class: "msg-time" }, stamp))));
    chat.scrollTop = chat.scrollHeight;
  }

  const bubble = (text: string): HTMLElement => h("div", { class: "bubble" }, text);

  function specCard(spec: ConverseView["spec"]): HTMLElement {
    if (spec === undefined) return h("span");
    return h("div", { class: "spec" }, h("div", { class: "spec-head" }, icon("info"), h("b", null, "我理解的需求")), h("div", { class: "spec-section" }, h("dl", { class: "kv" }, ...spec.flatMap((line) => [h("dt", null, line.k), h("dd", null, line.v)]))));
  }

  function renderSuggestions(list: readonly string[]): void {
    suggest.replaceChildren();
    for (const text of list) {
      suggest.appendChild(h("button", { type: "button", onClick: () => { void send(text); } }, text));
    }
  }

  function renderDraft(): void {
    draftBox.replaceChildren();
    draftMeta.replaceChildren();
    if (xml === undefined) {
      draftBox.appendChild(h("div", { class: "state-box is-empty" }, icon("code", "icon icon-lg"), h("h3", null, "还没有协议草稿"), h("p", null, "在左边说一句话，智能体会生成协议并在这里通过编译器检查。")));
      showPage("draft");
      return;
    }
    const name = preview?.name ?? draft.serviceId ?? "";
    draftMeta.append(
      h("span", null, "服务 ", h("span", { class: "mono" }, preview?.id ?? draft.serviceId ?? "—")),
      h("span", null, "名称 ", h("b", null, name)),
      h("span", null, preview?.issues.length ? tag(`${preview.issues.length} 处编译问题`, "tag-danger") : tag("编译通过", "tag-on")),
      preview?.warnings.length ? tag(`${preview.warnings.length} 条告警`, "tag-warn") : "",
      h("span", { class: "muted" }, `${preview?.steps.length ?? 0} 步 · ${preview?.tests.length ?? 0} 个用例`));
    const blocks: HTMLElement[] = [];
    for (const issue of preview?.issues ?? []) blocks.push(errorCard(issue, { title: issue.message }));
    for (const warning of preview?.warnings ?? []) blocks.push(errorCard(warning, { title: warning.message, warn: true }));
    blocks.push(xmlBlock(xml));
    draftBox.replaceChildren(...blocks);
    debug.setProtocol(preview?.inputs ?? [], preview?.steps ?? []);
  }

  function renderChanges(view: ConverseView): void {
    changesBox.replaceChildren();
    const changes = view.changes ?? [];
    if (view.mode === "create") {
      changesBox.appendChild(h("div", { class: "state-box is-empty" }, icon("info", "icon icon-lg"), h("h3", null, "新建服务，没有对比基线"), h("p", null, "完成后它会成为这个服务的 v1；之后再改，这里会逐项列出相对当前版本的改动。")));
    } else if (changes.length === 0) {
      changesBox.appendChild(h("div", { class: "state-box is-empty" }, icon("check", "icon icon-lg"), h("h3", null, `与当前版本（v${view.baseVersion ?? "?"}）相比没有改动`), h("p", null, "说一处要改的地方，例如“加 5 分钟缓存”。")));
    } else {
      const list = h("ul", { class: "diff" });
      for (const change of changes) {
        list.appendChild(h("li", { class: change.kind },
          h("span", { class: "mark" }, change.kind === "add" ? "+" : change.kind === "del" ? "−" : "±"),
          h("div", null,
            h("span", null, h("span", { class: "id" }, change.id), " ", h("span", { class: "what" }, change.what)),
            change.before === undefined && change.after === undefined ? "" : codeDiff(change))));
      }
      changesBox.append(h("div", { class: "row" }, h("h3", null, `相对当前版本 v${view.baseVersion ?? "?"}`), tag(`${changes.length} 处改动`, "tag-info")), list);
    }
    changeCount.hidden = view.mode !== "upgrade" || changes.length === 0;
    changeCount.textContent = String(changes.length);
  }

  function codeDiff(change: Change): HTMLElement {
    const box = h("div", { class: "stack mt-1" });
    if (change.before !== undefined) box.appendChild(h("pre", { class: "code wrap small", style: "border-left:3px solid var(--danger)" }, change.before));
    if (change.after !== undefined) box.appendChild(h("pre", { class: "code wrap small", style: "border-left:3px solid var(--success)" }, change.after));
    return box;
  }

  function updateFinish(result?: DebugView): void {
    finishState.replaceChildren();
    const target = lastView?.mode === "upgrade" ? `「${preview?.name ?? ""}」的新版本（当前 v${lastView.baseVersion ?? "?"}）` : `新服务「${preview?.name ?? ""}」`;
    const ready = xml !== undefined && lastOk !== undefined;
    finishState.appendChild(h("div", { class: "finish-bar" },
      h("span", null, xml === undefined ? "还没有协议草稿" : `将保存为：${target}`),
      h("span", { class: ready ? "tag tag-on" : "tag tag-warn" }, ready ? "调试已通过，可以完成" : "调试通过后才能完成"),
      button("完成", { kind: "primary", iconName: "check", disabled: !ready, onClick: () => { void finish(); } })));
    if (ready) markSteps(2, 3);
    else if (result !== undefined) markSteps(1, 2);
  }

  /** 会话记录：新到旧；点一条回放这一轮的对话，有协议的还把协议载入调试区接着改。 */
  const timeText = (iso: string): string => {
    const at = new Date(iso);
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  };
  async function refreshHistory(): Promise<void> {
    try {
      const { turns } = await api.history(serviceId ?? undefined);
      historyBox.replaceChildren(...(turns.length === 0
        ? [h("div", { class: "small muted" }, "还没有对话记录")]
        : turns.slice(0, 15).map((turn) => h("button", { class: "history-item", onClick: () => void restore(turn) },
            h("span", { class: "small muted" }, `${timeText(turn.at)}${turn.serviceId === undefined ? "" : ` · ${turn.serviceId}`}`),
            h("span", null, turn.message.slice(0, 26))))));
    } catch {
      historyBox.replaceChildren(h("div", { class: "small muted" }, "会话记录取不到"));
    }
  }

  async function restore(turn: ConversationTurn): Promise<void> {
    // 回放这一轮的消息与回复（点开就能看到当时的对话内容）
    pushMessage("user", [bubble(turn.message)]);
    if (turn.xml === undefined) {
      pushMessage("agent", [bubble(`${turn.reply === "" ? "" : `${turn.reply}\n\n`}（${timeText(turn.at)} · 这一轮没有生成协议，调试区不变。）`)]);
      chat.scrollTop = chat.scrollHeight;
      return;
    }
    draft = { mods: {}, datasourceIds: draft.datasourceIds ?? [...selectedDs], xml: turn.xml, ...(turn.serviceId === undefined ? {} : { serviceId: turn.serviceId }) };
    xml = turn.xml;
    preview = await api.preview(turn.xml);
    lastOk = undefined;
    lastView = undefined;
    renderDraft();
    updateFinish();
    markSteps(1, 2);
    pushMessage("agent", [bubble(`${turn.reply === "" ? "" : `${turn.reply}\n\n`}（${timeText(turn.at)} · 当时的协议已载入右侧调试区，可以接着改。）`)]);
    chat.scrollTop = chat.scrollHeight;
  }

  function startWaiting(): void {
    busy = true;
    sendButton.disabled = true;
    const since = Date.now();
    waitNote.textContent = "生成中… 已等待 0 秒";
    waitBar.hidden = false;
    if (waitingTimer !== undefined) window.clearInterval(waitingTimer);
    waitingTimer = window.setInterval(() => { waitNote.textContent = `生成中… 已等待 ${Math.floor((Date.now() - since) / 1000)} 秒`; }, 1000);
  }

  function stopWaiting(): void {
    busy = false;
    sendButton.disabled = false;
    if (waitingTimer !== undefined) { window.clearInterval(waitingTimer); waitingTimer = undefined; }
    waitBar.hidden = true;
  }

  /** 停止生成：中止这次请求并通知服务端取消当前命令；不保存任何草稿或版本。 */
  async function stopGeneration(): Promise<void> {
    if (!busy) return;
    abortCtl?.abort();
    try { await api.cancel(); } catch { /* 取消接口失败也不影响本地停止：请求已经断开，服务端会按客户端断开关闭这条命令 */ }
  }

  /** 发一句话走流式对话：用户气泡 + 思考气泡 + 结果应用。send 与澄清答案共用。 */
  async function streamConversation(message: string, draftArg: Draft, userBubble: string): Promise<void> {
    if (busy) return;
    started = true;
    pushMessage("user", [bubble(userBubble)]);
    const thinking = thinkingBubble(waiting);
    chat.appendChild(thinking.root);
    chat.scrollTop = chat.scrollHeight;
    const controller = new AbortController();
    const startedAt = Date.now();
    abortCtl = controller;
    startWaiting();
    try {
      const view = await api.converseStream(message, draftArg, {
        signal: controller.signal,
        onStage(stage, round) {
          const label = `${STAGE_TEXT[stage] ?? waiting}${round > 1 ? `（第 ${round} 轮）` : ""}`;
          thinking.setStatus(label);
          thinking.log(label);
        },
        onText(part) { thinking.logText(part); },
        onThinking(part) { thinking.logThinking(part); },
        onArtifact(round, xml) { thinking.logArtifact(round, xml); },
      });
      // 结果出来后保留思考气泡：转圈换成对勾，中间过程留在对话里可展开回看
      thinking.finish("已完成");
      apply(view);
    } catch (err) {
      if (controller.signal.aborted) {
        // 用户主动停止：保留已收到的过程，不弹错误卡片
        thinking.finish("已停止");
        pushMessage("agent", [bubble("已停止生成，这次对话的结果没有保存。可以改了需求再发一次。")]);
      } else {
        // 出错也保留过程：转圈换成对勾，错误卡片跟在后面；带上已等待时长与重试按钮
        thinking.finish("出错");
        const described = describeError(err);
        const waited = Math.round((Date.now() - startedAt) / 1000);
        const hint = [described.hint, `已等待 ${waited} 秒`].filter((part): part is string => part !== undefined && part !== "").join("；");
        const retry = button("重试", { size: "sm", iconName: "refresh", onClick: () => { if (!busy) void streamConversation(message, draftArg, message); } });
        pushMessage("agent", [h("div", { class: "stack" }, errorCard({ code: described.code, message: described.title, hint }), h("div", { class: "row" }, retry))]);
      }
    } finally {
      abortCtl = undefined;
      stopWaiting();
      input.focus();
    }
  }

  async function send(text: string): Promise<void> {
    if (busy) return;
    const message = text.trim();
    if (message === "") {
      toast("先说说你要什么数据服务（一句话需求）");
      input.focus();
      return;
    }
    input.value = "";
    await streamConversation(message, draft, message);
  }

  /** 澄清答案回传（决策 D163）：answers 随草稿进下一轮，模型按回答继续生成。 */
  async function answerQuestions(base: Draft, answers: Record<string, string | string[]>): Promise<void> {
    if (busy) return;
    draft = { ...base, answers };
    await streamConversation("（按上面的回答继续）", draft, "（回答了澄清问题）");
  }

  function apply(view: ConverseView): void {
    const body: HTMLElement[] = [];
    // 澄清（决策 D163）：need_input 时不生成协议，渲染问题卡片；必填答完才能提交，答案下一轮回传
    if (view.status === "need_input" && view.questions !== undefined && view.questions.length > 0) {
      body.push(bubble(view.reply));
      body.push(questionCard(view.questions, (answers) => void answerQuestions(view.draft, answers)));
      pushMessage("agent", body);
      renderSuggestions(view.suggestions);
      return;
    }
    if (view.xml !== undefined) {
      // 协议变了，上一次调试通过就不算数了，要重新调试
      if (xml !== undefined && xml !== view.xml) lastOk = undefined;
      lastView = view;
      draft = view.draft;
      xml = view.xml;
      preview = view.preview;
      understood = [...understood, ...view.understood];
      body.push(bubble(view.reply));
      if (view.spec !== undefined && (view.understood.length > 0 || view.mode === "create")) body.push(specCard(view.spec));
      if (view.missed.length > 0) body.push(h("div", { class: "warn-box" }, icon("alert"), h("div", null, h("b", null, "有没看懂的地方"), h("p", null, view.missed.map((item) => `「${item}」`).join(" ")))));
      renderDraft();
      renderChanges(view);
      void similar.check(view.xml, view.mode);
      markSteps(lastOk === undefined ? 1 : 2, lastOk === undefined ? 2 : 3);
      updateFinish();
      if (view.preview?.issues.length) toast(`编译器报了 ${view.preview.issues.length} 处问题`, "warn");
    } else {
      body.push(bubble(view.reply));
    }
    pushMessage("agent", body);
    renderSuggestions(view.suggestions);
    void refreshHistory();
  }

  async function finish(): Promise<void> {
    if (xml === undefined || lastOk === undefined) return;
    const sample = lastOk.result.outputs[0];
    // 只有表格产物能断言行数与字段；文件、文本这类产物（导出、简报）只固化“这组入参能跑通、产物存在”
    const tabular = sample !== undefined && sample.type === "table";
    const fixed = sample === undefined ? undefined : {
      inputs: lastOk.inputs,
      label: `调试固化：${Object.keys(lastOk.inputs).length === 0 ? "默认入参" : Object.entries(lastOk.inputs).map(([key, value]) => `${key}=${typeof value === "object" && value !== null && "base64" in value ? String((value as { name?: string }).name ?? "文件") : String(value)}`).join("，")}`,
      ...(tabular ? { rowsMin: 1, rowsMax: Math.max(1, sample.rowCount) } : {}),
      // 关键值断言（决策 D171）：单行表格把全部列取值固化下来，公式改了数值就变，激活时必失败
      ...(tabular && sample.rowCount === 1 ? { values: sample.columns.map((column, i) => ({ field: column.name, equals: String(sample.rows[0]?.[i] ?? "") })) } : {}),
    };
    const note = understood.length > 0 ? `由对话生成：${[...new Set(understood)].slice(0, 4).join("，")}` : `由对话生成：${preview?.name ?? ""}`;
    try {
      const result = await api.finish(xml, fixed, note, draft);
      const next = h("div", { class: "stack" },
        h("p", null, result.next),
        result.compat === undefined ? "" : h("p", { class: "small" }, result.compat.compatible ? "与当前生效版本兼容：激活时直接切换。" : `与当前生效版本不兼容：${result.compat.breaking.join("；")}。激活时要显式确认。`),
        h("p", { class: "small muted" }, fixed === undefined ? "" : `这次调试固化为验收用例「${fixed.label}」。`));
      const modalBox = h("div", { class: "ok-box" }, icon("check"), h("div", null, h("b", null, `${result.mode === "create" ? "已新建服务" : "已保存新版本"}：${result.name} v${result.version}`), next));
      const finishBar = h("div", { class: "finish-bar" }, h("span", null, `已保存 ${result.serviceId} v${result.version}`), button("去详情页", { kind: "primary", iconName: "arrow", onClick: () => go(`#/service/${encodeURIComponent(result.serviceId)}?version=${result.version}`) }), button("再建一个", { onClick: () => go("#/create") }));
      // 保存前算出来的相似服务随结果一起回来：提示挪到结果里，上面那份撤掉
      similar.clear();
      const notice = similarNotice(result.similar);
      finishState.replaceChildren(modalBox, ...(notice === undefined ? [] : [notice]), finishBar);
      markSteps(3, 3);
      toast(`已保存：${result.name} v${result.version}`);
      chat.appendChild(h("div", { class: "msg msg-agent" }, h("div", { class: "msg-avatar", "aria-hidden": "true" }, icon("check")), h("div", { class: "msg-body" }, bubble(`${result.next}`))));
      chat.scrollTop = chat.scrollHeight;
    } catch (err) {
      const described = describeError(err);
      finishState.appendChild(errorCard({ code: described.code, message: described.title, hint: described.hint }));
    }
  }

  // 初始状态
  markSteps(0, 1);
  renderDraft();
  updateFinish();
  const who = user()?.name ?? "你";
  pushMessage("agent", [bubble(modelAgent
    ? `你好，${who}。描述你要的数据服务，我来写协议草稿（${agent.model ?? "模型"}）。能查的表在「数据源」页里；点下面的示例开始。`
    : `你好，${who}。描述你要的数据服务，我来生成协议草稿。我现在是离线规则版替身，能做四类演示服务；点下面的示例开始。`)]);
  if (serviceId === null) {
    renderSuggestions(modelAgent ? MODEL_EXAMPLES : EXAMPLES);
  } else if (modelAgent) {
    // 从详情页进来：模型版先把当前版本摆出来（不调模型），等用户说改哪里
    renderSuggestions([]);
    const thinking = h("div", { class: "msg msg-agent" }, h("div", { class: "msg-avatar", "aria-hidden": "true" }, icon("bolt")), h("div", { class: "msg-body" }, spinner(waiting)));
    chat.appendChild(thinking);
    try {
      apply(await api.converse("", { mods: {}, serviceId }));
    } catch (err) {
      const described = describeError(err);
      pushMessage("agent", [errorCard({ code: described.code, message: described.title, hint: described.hint })]);
    } finally {
      thinking.remove();
    }
  } else {
    // 从详情页进来：为已有服务出新版本，先让智能体把当前版本摆出来
    const name = params.get("name") ?? serviceId;
    renderSuggestions([]);
    await send(`修改${name}`);
  }
  input.focus();
}
