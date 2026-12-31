/**
 * 新建服务：对话生成 → 调试 → 满意后完成（新建服务，或给已有服务出新版本）。
 *
 * 对话智能体有两种，页面不区分：没配模型时是离线规则版（只认四个演示模板与固定说法）；配了模型网关是模型版。
 * 对话返回的都是一段真正的协议 XML，经真正的编译器编译；调试与完成走的是与详情页相同的接口。
 */
import type { AgentInfo, ClarifyQuestion, ConversationTurn, ConverseView, DebugView, Draft, PreviewView } from "../../../src/adapters/console/types.ts";
import { activateFlow } from "../actions.ts";
import { api, describeError } from "../api.ts";
import { debugPanel } from "../debug.ts";
import { similarNotice, similarSlot } from "../similar.ts";
import { go, state, user } from "../state.ts";
import { button, confirm, copyButton, errorCard, h, icon, spinner, tag, toast, xmlBlock } from "../ui.ts";
import { OFFLINE, EXAMPLES, MODEL_EXAMPLES, buildFixedCase, changesView, clearDraftSnapshot, draftContentNodes, draftMetaNodes, emptyDraftBox, finishResultNodes, loadDraftSnapshot, mergeHistory, questionCard, richText, saveDraftSnapshot, specCard, thinkingBubble, timeText } from "./create-chat.ts";
import type { Child } from "../ui.ts";
const dirtyWindow = window as unknown as { __dspCreateDirty?: () => boolean };
window.addEventListener("beforeunload", (event) => {
  if (dirtyWindow.__dspCreateDirty?.() === true) { event.preventDefault(); event.returnValue = ""; }
});

export async function renderCreate(main: HTMLElement, params: URLSearchParams): Promise<void> {
  const serviceId = params.get("service");
  const agent: AgentInfo = state.session?.agent ?? OFFLINE;
  const modelAgent = agent.kind === "model";
  // 状态行跟着实际阶段走：一开始只是「思考中」，收到阶段事件再换（决策 D155）
  const waiting = modelAgent ? "正在思考…" : "正在生成协议并编译…";
  const who = user()?.name ?? "你";
  const demoExamples = modelAgent ? MODEL_EXAMPLES : EXAMPLES;
  const examples: readonly string[] = state.session?.examples ?? (state.session?.mode === "intranet" ? [] : demoExamples);
  const hint = examples.length === 0 ? "" : "点下面的示例开始。";
  const localDemo = state.session?.mode !== "intranet";
  const greeting = modelAgent
    ? `你好，${who}。描述你要的数据服务，我来写协议草稿（${agent.model ?? "模型"}）。${hint}`
    : localDemo
      ? `你好，${who}。描述你要的数据服务，我来生成协议草稿。我现在是离线规则版替身，能做四类演示服务；${hint}`
      : `你好，${who}。描述你要的数据服务，我来生成协议草稿。${hint}`;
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
          toast("正在生成中，先停止或等完成后再切换数据源范围");
          return;
        }
        // 换范围是显式操作：已有的草稿与上下文清掉，不出现跨范围表（决策 D162 验收 7）；有草稿时先确认
        const clearExisting = started || xml !== undefined || lastView !== undefined;
        const applySwitch = (): void => {
          selectedDs.has(ds.id) ? selectedDs.delete(ds.id) : selectedDs.add(ds.id);
          if (selectedDs.size === 0) selectedDs = new Set([ds.id]);
          persistRange();
          draft = { mods: {}, datasourceIds: [...selectedDs] };
          if (clearExisting) {
            resetDraftState();
            renderSuggestions(examples);
            pushMessage("agent", [bubble("数据源范围已切换：草稿与对话上下文已清空，重新描述需求。")]);
          }
          refreshChips();
        };
        if (!clearExisting) { applySwitch(); return; }
        void confirm({ title: "切换数据源范围？", body: [h("p", null, "切换会清空当前草稿与对话上下文，未保存的内容不会保留。")], okLabel: "切换并清空" })
          .then((ok) => { if (ok) applySwitch(); });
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
    h("div", { class: "panel-head" }, h("h1", null, "和智能体对话"), tag(agent.label, "tag-second"), h("span", { class: "grow" }), button("新对话", { size: "sm", onClick: () => { void newConversation(); } })), chat, suggest, composer, waitBar);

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
        h("p", null, serviceId === null ? "用一句话描述需求，智能体生成协议草稿；调试满意后完成。没有手工表单。" : "在最新版本的基础上改：说改哪里，智能体修改协议草稿；调试满意后保存为新版本（查看旧版本不会成为修改基线）。")),
      h("div", { class: "ds-range" }, h("span", { class: "small muted" }, "数据源范围（切换会清空草稿与上下文）："), rangeChips)),
    h("div", { class: "create-layout" }, aside, chatPanel, right));
  refreshChips();
  void refreshHistory();

  // ── 状态 ──
  let busy = false;
  let started = false;
  let finished = false;
  let abortCtl: AbortController | undefined;
  let waitingTimer: number | undefined;
  let draft: Draft = { mods: {}, datasourceIds: [...selectedDs] };
  let xml: string | undefined;
  let preview: PreviewView | undefined;
  let understood: string[] = [];
  let lastOk: { inputs: Record<string, unknown>; result: DebugView } | undefined;
  let lastView: ConverseView | undefined, pendingView: ConverseView | undefined;
  const snapshotKey = serviceId ?? "new";

  function saveSnapshot(): void {
    if (finished) return; if (xml === undefined && pendingView === undefined) { clearDraftSnapshot(snapshotKey); return; }
    saveDraftSnapshot(snapshotKey, { ...(xml === undefined ? {} : { xml }), draft, ...(lastView === undefined ? {} : { lastView }), understood, ...(pendingView === undefined ? {} : { pendingView }) });
  }

  /** 清空当前草稿与上下文，并把右侧草稿区/完成栏一起重绘（避免界面还留着旧协议）。 */
  function resetDraftState(): void {
    xml = undefined; preview = undefined; lastOk = undefined; lastView = undefined; pendingView = undefined; understood = []; started = false; finished = false;
    draft = { mods: {}, datasourceIds: [...selectedDs] };
    changesBox.replaceChildren(); changeCount.hidden = true; changeCount.textContent = "0"; debug.setProtocol([], []); suggest.replaceChildren();
    renderDraft(); updateFinish(); markSteps(0, 1);
    clearDraftSnapshot(snapshotKey);
  }

  async function newConversation(): Promise<void> {
    if (busy) { toast("正在生成中，先停止或等完成后再开始新对话"); return; }
    const reset = (): void => { resetDraftState(); chat.replaceChildren(); pushMessage("agent", [bubble(greeting)]); renderSuggestions(examples); input.value = ""; input.focus(); };
    if (xml === undefined && !started) { reset(); return; }
    const ok = await confirm({ title: "开始新对话？", body: [h("p", null, "当前对话与草稿会被清空，未保存的内容不会保留。")], okLabel: "清空并开始" });
    if (ok) reset();
  }

  function markSteps(doneUntil: number, current: number): void {
    for (const li of steps.querySelectorAll<HTMLElement>("li")) {
      const at = Number(li.dataset.step);
      li.className = at <= doneUntil ? "done" : at === current ? "now" : "";
    }
  }

  function pushMessage(role: "user" | "agent", body: Child[]): void {
    const t = new Date();
    const stamp = `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
    chat.appendChild(h("div", { class: `msg msg-${role}` }, h("div", { class: "msg-avatar", "aria-hidden": "true" }, role === "user" ? (user()?.name.slice(0, 1) ?? "我") : icon("bolt")), h("div", { class: "msg-body" }, ...body, h("span", { class: "msg-time" }, stamp))));
    chat.scrollTop = chat.scrollHeight;
  }

  const bubble = (text: string): HTMLElement => h("div", { class: "bubble" }, ...richText(text));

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
      draftBox.appendChild(emptyDraftBox());
      showPage("draft");
      return;
    }
    draftMeta.append(...draftMetaNodes(preview, draft));
    draftBox.replaceChildren(...draftContentNodes(xml, preview));
    debug.setProtocol(preview?.inputs ?? [], preview?.steps ?? []);
  }

  function renderChanges(view: ConverseView): void {
    const content = changesView(view);
    changesBox.replaceChildren(...content.nodes);
    changeCount.hidden = !content.showCount;
    changeCount.textContent = String(content.count);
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

  /** 会话记录：新到旧（合并浏览器本地缓存，重启后仍在）；点一条替换当前对话并把当时的协议载入调试区。 */
  async function refreshHistory(): Promise<void> {
    try {
      const { turns } = await api.history(serviceId ?? undefined);
      const list = mergeHistory(serviceId ?? undefined, turns);
      historyBox.replaceChildren(...(list.length === 0
        ? [h("div", { class: "small muted" }, "还没有对话记录")]
        : list.map((turn) => h("button", { class: "history-item", onClick: () => void restore(turn) },
            h("span", { class: "small muted" }, `${timeText(turn.at)}${turn.serviceId === undefined ? "" : ` · ${turn.serviceId}`}`),
            h("span", null, turn.message.slice(0, 26))))));
    } catch {
      historyBox.replaceChildren(h("div", { class: "small muted" }, "会话记录取不到"));
    }
  }

  async function restore(turn: ConversationTurn): Promise<void> {
    if (busy) { toast("正在生成中，先停止后再回放会话记录"); return; }
    const dirtyNow = xml !== undefined || started;
    const applyRestore = async (): Promise<void> => {
      resetDraftState();
      chat.replaceChildren();
      pushMessage("user", [bubble(turn.message)]);
      if (turn.xml === undefined) {
        pushMessage("agent", [bubble(`${turn.reply === "" ? "" : `${turn.reply}\n\n`}（${timeText(turn.at)} · 这一轮没有生成协议，右侧没有草稿。）`)]);
        return;
      }
      draft = { mods: {}, datasourceIds: [...selectedDs], xml: turn.xml, ...(turn.serviceId === undefined ? {} : { serviceId: turn.serviceId }) };
      xml = turn.xml;
      preview = await api.preview(turn.xml).catch(() => undefined);
      lastOk = undefined;
      lastView = undefined;
      started = true;
      renderSuggestions([]);
      renderDraft();
      updateFinish();
      markSteps(1, 2);
      saveSnapshot();
      pushMessage("agent", [bubble(`${turn.reply === "" ? "" : `${turn.reply}\n\n`}（${timeText(turn.at)} · 当时的协议已载入右侧调试区，可以接着改。）`)]);
    };
    if (dirtyNow) {
      const ok = await confirm({ title: "回放会话记录？", body: [h("p", null, "回放会用这一轮替换当前对话与草稿，未保存的内容不会保留。")], okLabel: "回放并替换" });
      if (!ok) return;
    }
    await applyRestore();
  }

  function startWaiting(): void {
    busy = true; sendButton.disabled = true;
    const since = Date.now();
    waitNote.textContent = "生成中… 已等待 0 秒"; waitBar.hidden = false;
    if (waitingTimer !== undefined) window.clearInterval(waitingTimer);
    waitingTimer = window.setInterval(() => { waitNote.textContent = `生成中… 已等待 ${Math.floor((Date.now() - since) / 1000)} 秒`; }, 1000);
  }
  function stopWaiting(): void {
    busy = false; sendButton.disabled = false;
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
    finished = false;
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
      // 结果出来后保留思考气泡：转圈换成对勾，中间过程留在对话里可展开回看；没有过程可看（如未调模型）就移除
      thinking.finish("已完成", true);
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
  async function answerQuestions(base: Draft, answers: Record<string, string | string[]>, note = "（回答了澄清问题）"): Promise<void> {
    if (busy) return;
    draft = { ...base, answers };
    await streamConversation("（按上面的回答继续）", draft, note);
  }

  function apply(view: ConverseView): void {
    const body: HTMLElement[] = []; draft = view.draft;
    // 每一轮回复都要回写服务端草稿（D189）：纯文字回答也要清掉 awaitingGenerateConfirm/pendingRequest、带回新 history
    // 澄清（决策 D163）与意图确认（决策 D187）：不生成协议时渲染问题卡片；必填答完才能提交，答案下一轮回传
    if ((view.status === "need_input" || view.status === "confirm_generate") && view.questions !== undefined && view.questions.length > 0) {
      // 草稿状态要留在页面里：用户不点卡片、直接打字（如“生成数据服务”）时下一轮仍带得上确认状态
      pendingView = view;
      started = true;
      body.push(bubble(view.reply));
      body.push(questionCard(view.questions, (answers) => void answerQuestions(view.draft, answers, view.status === "confirm_generate" ? "（确认了是否生成）" : undefined)));
      pushMessage("agent", body);
      renderSuggestions(view.suggestions);
      saveSnapshot();
      return;
    }
    pendingView = undefined;
    if (view.xml !== undefined) {
      // 协议变了，上一次调试通过就不算数了，要重新调试
      if (xml !== undefined && xml !== view.xml) lastOk = undefined;
      lastView = view; xml = view.xml;
      preview = view.preview;
      understood = [...understood, ...view.understood];
      body.push(bubble(view.reply));
      if (view.spec !== undefined && (view.understood.length > 0 || view.mode === "create")) body.push(specCard(view.spec));
      if (view.missed.length > 0) body.push(h("div", { class: "warn-box" }, icon("alert"), h("div", null, h("b", null, "有没看懂的地方"), h("p", null, view.missed.map((item) => `「${item}」`).join(" ")))));
      renderDraft();
      renderChanges(view);
      saveSnapshot();
      void similar.check(view.xml, view.mode);
      markSteps(lastOk === undefined ? 1 : 2, lastOk === undefined ? 2 : 3);
      updateFinish();
      if (view.preview?.issues.length) toast(`编译器报了 ${view.preview.issues.length} 处问题`, "warn");
    } else {
      body.push(bubble(view.reply));
      saveSnapshot();
    }
    pushMessage("agent", body);
    renderSuggestions(view.suggestions);
    void refreshHistory();
  }

  async function finish(): Promise<void> {
    if (xml === undefined || lastOk === undefined) return;
    const fixed = buildFixedCase(lastOk.inputs, lastOk.result);
    const note = understood.length > 0 ? `由对话生成：${[...new Set(understood)].slice(0, 4).join("，")}` : `由对话生成：${preview?.name ?? ""}`;
    try {
      const result = await api.finish(xml, fixed, note, draft);
      finished = true;
      clearDraftSnapshot(snapshotKey);
      const detailHref = (): void => go(`#/service/${encodeURIComponent(result.serviceId)}?version=${result.version}`);
      const { modalBox, finishBar } = finishResultNodes(result, fixed?.label,
        () => { void activateFlow(result.serviceId, result.version, () => { detailHref(); }); },
        detailHref, () => go("#/create"));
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

  // 初始状态：有未完成草稿先恢复（刷新/误关页面不丢），否则按新建 / 升级进入
  markSteps(0, 1);
  renderDraft();
  updateFinish();
  dirtyWindow.__dspCreateDirty = () => window.location.hash.startsWith("#/create") && !finished && (busy || xml !== undefined || started);
  const snapshot = loadDraftSnapshot(snapshotKey);
  if (snapshot !== undefined) {
    draft = snapshot.draft; xml = snapshot.xml;
    understood = [...snapshot.understood]; lastView = snapshot.lastView; started = true;
    preview = xml === undefined ? undefined : await api.preview(xml).catch(() => undefined);
    renderDraft();
    if (lastView !== undefined) renderChanges(lastView);
    updateFinish();
    markSteps(xml === undefined ? 0 : 1, xml === undefined ? 1 : 2);
    pushMessage("agent", [bubble("已恢复上次未完成的草稿（没有保存）。可以继续修改、重新调试后完成；或点「新对话」重新开始。")]);
    if (snapshot.pendingView !== undefined) apply(snapshot.pendingView);
  } else {
    pushMessage("agent", [bubble(greeting)]);
    if (serviceId === null) {
      renderSuggestions(examples);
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
  }
  input.focus();
}
