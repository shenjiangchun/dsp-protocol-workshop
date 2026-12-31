/**
 * 意图确认（决策 D187）：用户没明确要求生成数据服务时，先问一句是否生成，确认后再写协议。
 * 确认轮不占澄清轮次；用户选“不用”时只答问题，不编译、不试运行。
 */
import type { ClarifyQuestion, Draft } from "../../types.ts";

export type ConfirmDecision = "yes" | "no";

/** 否定优先：用户可能在一句话里说“不用生成，只是问一下”。 */
const NO = /(不用|不要|不生成|不必|别生成|不是要生成|只是问|只是了解|只是看看|只是想知道|仅查询|仅问|^不[，,。！!\s]*$|^否|^no\b|^n\b)/i;
const YES = /(生成数据服务|生成(?:一个)?服务|生成协议|开始生成|确认生成|生成吧|要生成|就生成|^生成|^好的?[，,。！!\s]*(?:生成|做|可以|要)|^可以[，,。！!\s]*$|^确认[，,。！!\s]*$|^是[的]?[，,。！!\s]*$|^要[的]?[，,。！!\s]*$|^嗯[，,。！!\s]*$|^好的?$|^ok$|^yes$)/i;

/** 从确认卡片的答案或用户直接打的文字里认出“生成 / 不用”。 */
export function confirmDecisionOf(text: string, answers: Draft["answers"]): ConfirmDecision | undefined {
  const answered = Object.values(answers ?? {}).flatMap((value) => (Array.isArray(value) ? value : [value])).map((value) => value.trim()).filter((value) => value !== "");
  for (const value of answered) {
    if (NO.test(value)) return "no";
    if (YES.test(value)) return "yes";
  }
  const typed = text.replace(/（按上面的回答继续）/g, "").trim();
  if (typed === "" || typed === "（回答了澄清问题）") return undefined;
  if (NO.test(typed)) return "no";
  if (YES.test(typed)) return "yes";
  return undefined;
}

/** 确认问题：优先认 purpose="confirm"；模型漏写 purpose 时按两个自解释选项（生成数据服务 / 不用）兜底识别。 */
function isConfirmQuestion(question: ClarifyQuestion): boolean {
  if (question.purpose === "confirm") return true;
  const options = question.options ?? [];
  const wantsService = options.some((option) => /(?:生成|做|创建).{0,6}(?:数据)?服务|生成协议|^生成$/.test(option.value));
  const refuses = options.some((option) => /不用|不要|不生成|只是问|仅.{0,3}问|^否$/.test(option.value));
  return wantsService && refuses;
}

export const hasConfirmQuestion = (questions: readonly ClarifyQuestion[] | undefined): boolean => questions?.some(isConfirmQuestion) === true;

/** 确认卡片兜底：模型漏写单选/必填/两个选项时补齐，保证页面能点选（D187）。 */
export function normalizeConfirmQuestions(questions: readonly ClarifyQuestion[]): readonly ClarifyQuestion[] {
  return questions.map((question) => {
    if (!isConfirmQuestion(question)) return question;
    const options = question.options !== undefined && question.options.length >= 2
      ? question.options
      : [{ value: "生成数据服务", label: "生成数据服务" }, { value: "不用，只是问一下", label: "不用，只是问一下" }];
    return { ...question, kind: "single", required: true, options };
  });
}

/** 清掉一轮意图确认状态与上一轮答案（其它字段原样保留）。 */
export function clearIntentDraft(draft: Draft): Draft {
  const { awaitingGenerateConfirm: _awaiting, pendingRequest: _pending, ...rest } = draft;
  return { ...rest, answers: {} };
}

export const CONFIRMED_NOTE = "\n\n（用户已确认要生成数据服务：请直接输出完整协议，不要再询问是否生成。）";
export const DECLINED_NOTE = "\n\n（用户选择不生成数据服务，只是询问信息：请直接用文字回答，不要输出 <protocol> 或 xml；能从环境信息或当前协议回答就直接回答，不能就说明原因。）";
export const FORCED_NOTE = "\n\n（此前已经澄清过 3 轮，这一轮必须直接给出完整协议；还没确认的地方写进 notDone。）";

/** 明确要求生成数据服务的说法（含有“是多少/有哪些”也不按信息询问拦下）。 */
const EXPLICIT_SERVICE = /(做|制作|搭建|写|建|创建|生成|开发|实现)(一个|个|一份|套|成|出)|(我要|想要|需要|来|给我)(一个|个|份)?[^。！？\n]{0,16}(服务|协议|接口)|(写|生成|建)[^。！？\n]{0,6}(协议|接口|服务)/;

/** 明显是在问信息（不是要求生成或修改服务）：这类句子不经模型直接给意图确认卡片，避免模型偶发直接生成协议（D187）。 */
export function looksLikeInfoQuestion(text: string): boolean {
  const t = text.trim().replace(/[。.!！\s]+$/u, "");
  if (EXPLICIT_SERVICE.test(t)) return false;
  if (/(有哪些|哪些表|哪些指标|是什么|有什么|什么表|什么指标|什么字段|是干嘛|干什么的?|干嘛的?|是多少|有多少|多少个)/.test(t)) return true;
  // 问号句只收数据/能力类问法（“为什么中断了？”这类问对话过程的不拦，交给模型按上下文回答）
  return /[？?]$/.test(t) && /(哪些|什么表|什么指标|什么字段|是什么|有什么|多少|是否|能否|能不能|可以查|能查)/.test(t);
}

const clipText = (text: string, max = 90): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** 固定文案的确认卡片：复述用户这句话并让用户选生成 / 只是问一下。 */
export function confirmGate(text: string): { reply: string; questions: ClarifyQuestion[] } {
  const said = clipText(text.trim());
  return {
    reply: `我理解你是在问：「${said}」。是要根据这个诉求生成一个数据服务吗？如果只是问一下，我直接回答。`,
    questions: [
      {
        id: "confirm",
        question: `你是想根据「${said}」生成一个数据服务吗？`,
        kind: "single",
        options: [
          { value: "生成数据服务", label: "生成数据服务" },
          { value: "不用，只是问一下", label: "不用，只是问一下" },
        ],
        required: true,
        purpose: "confirm",
      },
    ],
  };
}
