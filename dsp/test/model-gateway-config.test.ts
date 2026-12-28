// 模型配置里的线路协议与备用模型：来自环境变量或 yml，写错了直接报错。
// 配置全是编造的；环境变量一律显式给，不读本机的。yml 写到系统临时目录里，用完删掉。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ModelConfigError, MODEL_ENV, readScalars, resolveModelConfig } from "../src/platform/model-gateway/config.ts";

const FAKE = {
  [MODEL_ENV.baseUrl]: "http://127.0.0.1:9/v1",
  [MODEL_ENV.apiKey]: "sk-fake-key-for-tests-only",
  [MODEL_ENV.model]: "opus",
};

/** 在临时目录里写一份 yml，回给路径。 */
const withYml = (name: string, lines: string[], run: (file: string) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), "dsp-model-config-"));
  try {
    const file = join(dir, name);
    writeFileSync(file, lines.join("\n"), "utf8");
    run(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("模型配置里的线路协议与备用模型", () => {
  it("环境变量：三项齐全时，可选的两项也从环境变量读；协议名不分大小写", () => {
    const config = resolveModelConfig({ env: { ...FAKE, [MODEL_ENV.protocol]: "OpenAI-Chat", [MODEL_ENV.fallbackModel]: " sonnet " } });
    assert.deepEqual(config, {
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "sk-fake-key-for-tests-only",
      model: "opus",
      protocol: "openai-chat",
      fallbackModel: "sonnet",
      source: "环境变量 DSP_LLM_BASE_URL / DSP_LLM_API_KEY / DSP_LLM_MODEL",
    });
  });

  it("不给可选项：配置里就没有这两个字段，客户端按 anthropic 走", () => {
    const config = resolveModelConfig({ env: FAKE });
    assert.deepEqual(config, {
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "sk-fake-key-for-tests-only",
      model: "opus",
      source: "环境变量 DSP_LLM_BASE_URL / DSP_LLM_API_KEY / DSP_LLM_MODEL",
    });
  });

  it("协议写错了直接报错，指明可选的值；不悄悄退回默认值", () => {
    for (const bad of ["openai", "chat", "anthropic-messages", "openai_chat"]) {
      assert.throws(
        () => resolveModelConfig({ env: { ...FAKE, [MODEL_ENV.protocol]: bad } }),
        (error: unknown) => error instanceof ModelConfigError && error.message === `环境变量 DSP_LLM_PROTOCOL 不认识：${bad}；可选 anthropic、openai-chat、openai-responses`,
        bad,
      );
    }
  });

  it("环境变量齐了就不读 yml：DSP_LLM_CONFIG 指向一份写了协议的文件也不读", () => {
    withYml("a.yml", ["anthropic:", "  base-url: http://127.0.0.1:9/v1", "  api-key: sk-fake", "  model: haiku", "  protocol: openai-responses", "  fallback-model: sonnet"], (file) => {
      const config = resolveModelConfig({ env: { ...FAKE, [MODEL_ENV.file]: file, [MODEL_ENV.fallbackModel]: "haiku" } });
      assert.equal(config?.model, "opus");
      assert.equal(config?.protocol, undefined);
      assert.equal(config?.fallbackModel, "haiku");
      assert.match(config?.source ?? "", /^环境变量/);
    });
  });

  it("yml：anthropic.protocol / fallback-model；spring.ai.anthropic 下同样，备用模型也认驼峰的 fallbackModel", () => {
    withYml("b.yml", ["spring:", "  application:", "    name: demo", "anthropic:", "  base-url: http://127.0.0.1:9/v1", "  api-key: sk-fake", "  model: opus", "  protocol: openai-responses", "  fallback-model: sonnet"], (file) => {
      assert.deepEqual(resolveModelConfig({ env: {}, file }), {
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "sk-fake",
        model: "opus",
        protocol: "openai-responses",
        fallbackModel: "sonnet",
        source: file,
      });
    });
    withYml("c.yml", ["spring:", "  ai:", "    anthropic:", "      base-url: http://127.0.0.1:9", "      api-key: sk-fake", "      model: haiku", "      fallbackModel: sonnet"], (file) => {
      const config = resolveModelConfig({ env: {}, file });
      assert.equal(config?.baseUrl, "http://127.0.0.1:9");
      assert.equal(config?.model, "haiku");
      assert.equal(config?.fallbackModel, "sonnet");
      assert.equal(config?.protocol, undefined);
    });
  });

  it("yml 里的协议写错了同样报错，指明是哪一项", () => {
    withYml("d.yml", ["anthropic:", "  base-url: http://127.0.0.1:9/v1", "  api-key: sk-fake", "  model: opus", "  protocol: bogus"], (file) => {
      assert.throws(() => resolveModelConfig({ env: {}, file }), (error: unknown) => error instanceof ModelConfigError && error.message === `「${file}」里的 anthropic.protocol 不认识：bogus；可选 anthropic、openai-chat、openai-responses`);
    });
  });

  it("原有行为不变：两处都没有返回 undefined；yml 缺项时报错", () => {
    assert.equal(resolveModelConfig({ env: {} }), undefined);
    withYml("e.yml", ["anthropic:", "  base-url: http://127.0.0.1:9/v1", "  model: opus", "  protocol: openai-chat"], (file) => {
      assert.throws(() => resolveModelConfig({ env: {}, file }), (error: unknown) => error instanceof ModelConfigError && error.message.startsWith(`「${file}」里没有完整的模型配置`));
    });
    assert.deepEqual(readScalars("anthropic:\n  fallbackModel: sonnet\n  fallback-model: haiku\n"), { "anthropic.fallbackModel": "sonnet", "anthropic.fallback-model": "haiku" });
  });
});
