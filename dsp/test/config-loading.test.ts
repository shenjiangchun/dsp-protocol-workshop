// 统一配置读取与配置中心扩展、SSO 契约的专项测试（决策 D157–D159）。
// 全部用临时目录里的 .env 文件与假配置中心，不碰进程环境。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AUTH_ENV, INTRANET_ENV, SSO_ENV, configWhitelist, loadPlatformCli, parseEnvFile } from "../src/platform/config.ts";
import { PLATFORM_ENV } from "../src/platform/config.ts";
import { configProviderFactories, registerConfigProvider } from "../src/platform/config-provider.ts";
import type { ConfigProvider } from "../src/platform/config-provider.ts";
import { createIntranetSsoProvider, ssoDevLoginEnabled } from "../src/platform/intranet/sso.ts";
import type { SsoProvider } from "../src/platform/sso.ts";

const tmp = (): string => mkdtempSync(join(tmpdir(), "dsp-config-"));
const cleanup = (dir: string): void => rmSync(dir, { recursive: true, force: true });
const write = (dir: string, name: string, text: string): string => {
  const path = join(dir, name);
  writeFileSync(path, text, "utf8");
  return path;
};

describe("解析 .env 文件", () => {
  it("注释、空行、引号、export 前缀都按惯例处理，坏行跳过", () => {
    const parsed = parseEnvFile([
      "# 注释",
      "",
      "DSP_PLATFORM=intranet",
      'DSP_OUTBOUND="http://a/ ,http://b/"',
      "export DSP_MYSQL_URL=mysql://root:@127.0.0.1:3306/db",
      "没有等号的行",
      "=空键",
    ].join("\n"));
    assert.equal(parsed.DSP_PLATFORM, "intranet");
    assert.equal(parsed.DSP_OUTBOUND, "http://a/ ,http://b/");
    assert.equal(parsed.DSP_MYSQL_URL, "mysql://root:@127.0.0.1:3306/db");
    assert.equal(Object.keys(parsed).length, 3);
  });
});

describe("统一配置读取（决策 D157）", () => {
  it("没有外层 .env 时只认环境变量，说明里写清楚", async () => {
    const dir = tmp();
    try {
      const { cli, note } = await loadPlatformCli({ [PLATFORM_ENV.mysqlUrl]: "mysql://env", [PLATFORM_ENV.envFile]: join(dir, "没有.env") });
      assert.equal(cli.platform.mysqlUrl, "mysql://env");
      assert.ok(note.sources.some((source) => source.includes("只认环境变量")), note.sources.join("+"));
      assert.equal(note.fallback, undefined);
    } finally {
      cleanup(dir);
    }
  });

  it("优先级：进程环境变量 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值", async () => {
    const dir = tmp();
    try {
      write(dir, ".env", ["DSP_PLATFORM=local", "DSP_OUTBOUND=base-prefix", "DSP_HISTORY_DAYS=7", "DSP_LLM_API_KEY=sk-file-key"].join("\n"));
      write(dir, ".env.uat", "DSP_OUTBOUND=uat-prefix\nDSP_HISTORY_DAYS=30\n");
      const { cli, note } = await loadPlatformCli({
        DEPLOY_ENV: "uat",
        [PLATFORM_ENV.envFile]: join(dir, ".env"),
        [PLATFORM_ENV.mysqlUrl]: "mysql://from-process",
      });
      assert.equal(cli.platform.mysqlUrl, "mysql://from-process", "进程环境变量最高");
      assert.deepEqual(cli.platform.outbound, ["uat-prefix"], ".env.uat 盖过 .env");
      assert.equal(cli.historyDays, 30, "覆盖层生效");
      assert.ok(note.sources.includes(".env.uat"));
      assert.ok(note.sources.includes("外层 .env"));
      assert.equal(cli.platform.mode, "local");
    } finally {
      cleanup(dir);
    }
  });

    it("内网对接层的配置键进白名单（决策 D178）：DSP_SEMANTIC_* 与 SSO 细节键能从外层 .env 进装配环境", async () => {
    const dir = tmp();
    try {
      write(dir, ".env", "DSP_SEMANTIC_BASE_URL=https://semantic.example\nDSP_DATASOURCE_AES_KEY=k123\nDSP_SSO_COOKIES=hwsso_login,token_login\n");
      const { cli } = await loadPlatformCli({ [PLATFORM_ENV.envFile]: join(dir, ".env") });
      const env = cli.platform.env ?? {};
      assert.equal(env[INTRANET_ENV.semanticBaseUrl], "https://semantic.example");
      assert.equal(env[INTRANET_ENV.datasourceAesKey], "k123");
      assert.equal(env[INTRANET_ENV.ssoCookies], "hwsso_login,token_login");
      for (const key of Object.values(INTRANET_ENV)) assert.ok(configWhitelist().includes(key), `${key} 应在白名单里`);
    } finally {
      cleanup(dir);
    }
  });

  it("登录跳转与演示登录键（决策 D179）：DSP_LOGIN_URL / DSP_DEMO_LOGIN 进白名单并解析进装配选项", async () => {
    const dir = tmp();
    try {
      write(dir, ".env", "DSP_LOGIN_URL=https://sso.example/login?back={back}\nDSP_DEMO_LOGIN=1\n");
      const { cli } = await loadPlatformCli({ [PLATFORM_ENV.envFile]: join(dir, ".env") });
      assert.equal(cli.platform.loginUrl, "https://sso.example/login?back={back}");
      assert.equal(cli.platform.demoLogin, true);
      for (const key of Object.values(AUTH_ENV)) assert.ok(configWhitelist().includes(key), `${key} 应在白名单里`);
    } finally {
      cleanup(dir);
    }
  });

  it("白名单外的键不读进结果（外层 .env 里其它项目的键被拦下）", async () => {
    const dir = tmp();
    try {
      write(dir, ".env", "DSP_MYSQL_URL=mysql://file\nOTHER_PROJECT_PASSWORD=hunter2\nSECRET_TOKEN=leak-me\n");
      const { cli } = await loadPlatformCli({ [PLATFORM_ENV.envFile]: join(dir, ".env") });
      assert.equal(cli.platform.mysqlUrl, "mysql://file");
      const env = cli.platform.env ?? {};
      assert.equal(env.OTHER_PROJECT_PASSWORD, undefined, "白名单外的键不读");
      assert.equal(env.SECRET_TOKEN, undefined);
    } finally {
      cleanup(dir);
    }
  });

  it("DSP_ENV_FILE_REQUIRED=1 且文件不存在时启动失败", async () => {
    const dir = tmp();
    try {
      await assert.rejects(
        loadPlatformCli({ [PLATFORM_ENV.envFile]: join(dir, "没有.env"), [PLATFORM_ENV.envFileRequired]: "1" }),
        /配置文件不存在/,
      );
    } finally {
      cleanup(dir);
    }
  });

  it("密钥只进内存：启动说明不含任何值", async () => {
    const dir = tmp();
    try {
      write(dir, ".env", "DSP_LLM_API_KEY=sk-supersecret-key-123\nDSP_MYSQL_URL=mysql://root:db-pass@127.0.0.1/db\n");
      const { note } = await loadPlatformCli({ [PLATFORM_ENV.envFile]: join(dir, ".env") });
      const text = JSON.stringify(note);
      assert.ok(!text.includes("sk-supersecret-key-123"), "密钥值不进说明");
      assert.ok(!text.includes("db-pass"), "口令值不进说明");
    } finally {
      cleanup(dir);
    }
  });
});

describe("配置中心扩展（决策 D158）", () => {
  const register = (name: string, provider: ConfigProvider | (() => never)): void => {
    registerConfigProvider(name, () => provider as ConfigProvider);
  };

  it("配了配置中心：同名键以配置中心为准，进程环境变量仍最高；只按白名单取键", async () => {
    const dir = tmp();
    try {
      write(dir, ".env", "DSP_MYSQL_URL=mysql://file\nDSP_OUTBOUND=file-prefix\n");
      const seen: string[][] = [];
      register("fake-center", {
        name: "fake-center",
        async load(keys) {
          seen.push([...keys]);
          return { DSP_MYSQL_URL: "mysql://center", DSP_OUTBOUND: "center-prefix", DSP_LLM_API_KEY: "sk-center" };
        },
      });
      const { cli, note } = await loadPlatformCli({
        [PLATFORM_ENV.envFile]: join(dir, ".env"),
        [PLATFORM_ENV.configProvider]: "fake-center",
        [PLATFORM_ENV.mysqlUrl]: "mysql://process",
      });
      assert.equal(cli.platform.mysqlUrl, "mysql://process", "进程环境变量最高");
      assert.deepEqual(cli.platform.outbound, ["center-prefix"], "配置中心盖过 .env");
      assert.ok(note.sources.some((source) => source.includes("配置中心")));
      const keys = seen[0] ?? [];
      assert.ok(keys.includes("DSP_MYSQL_URL") && keys.includes("DSP_OUTBOUND"));
      assert.ok(!keys.includes("OTHER_PROJECT_PASSWORD"), "只按白名单取键");
    } finally {
      cleanup(dir);
    }
  });

  it("配置中心没登记或不可用：回退 .env，说明写清楚，不打印任何值", async () => {
    const dir = tmp();
    try {
      write(dir, ".env", "DSP_MYSQL_URL=mysql://file-secret\n");
      const unregistered = await loadPlatformCli({ [PLATFORM_ENV.envFile]: join(dir, ".env"), [PLATFORM_ENV.configProvider]: "not-there" });
      assert.equal(unregistered.cli.platform.mysqlUrl, "mysql://file-secret");
      assert.match(unregistered.note.fallback ?? "", /没有登记/);
      register("broken-center", {
        name: "broken-center",
        async load() {
          throw new Error("timeout");
        },
      });
      const broken = await loadPlatformCli({ [PLATFORM_ENV.envFile]: join(dir, ".env"), [PLATFORM_ENV.configProvider]: "broken-center" });
      assert.equal(broken.cli.platform.mysqlUrl, "mysql://file-secret", "回退 .env");
      assert.match(broken.note.fallback ?? "", /已回退/);
      assert.ok(!JSON.stringify(broken.note).includes("file-secret"), "说明不含值");
    } finally {
      cleanup(dir);
    }
  });
});

describe("SSO 契约（决策 D159）", () => {
  it("没接上时的提供方：一律没配好、一律不认人；devLogin 开关按环境变量", () => {
    const sso: SsoProvider = createIntranetSsoProvider();
    assert.equal(sso.isConfigured(), false);
    assert.equal(sso.buildAuthorizeUrl({ returnTo: "/console/" }), null);
    assert.equal(sso.buildLogoutUrl({ returnTo: "/console/" }), null);
    assert.equal(sso.devLogin, undefined, "未对接的提供方不提供 devLogin");
    assert.equal(ssoDevLoginEnabled({}), false);
    assert.equal(ssoDevLoginEnabled({ [SSO_ENV.devLogin]: "1" }), true);
    assert.equal(ssoDevLoginEnabled({ [SSO_ENV.devLogin]: "false" }), false);
  });

  it("提供方契约的形状：按文档接口实现的字面量能通过类型检查并运行", async () => {
    const provider: SsoProvider = {
      name: "huawei-w3",
      isConfigured() {
        return true;
      },
      buildAuthorizeUrl({ returnTo, state }) {
        return `https://w3.example/authorize?redirect=${returnTo}&state=${state ?? ""}`;
      },
      buildLogoutUrl({ returnTo }) {
        return `https://w3.example/logout?back=${returnTo}`;
      },
      async authenticate(input) {
        const token = input.cookies.hwsso_login;
        return token === undefined ? null : { id: "s00807290", roles: [], isAdmin: true, credentials: { hwsso_login: token } };
      },
      async callback(input) {
        const code = input.query.code;
        return Array.isArray(code) || code === undefined ? null : { user: { id: "u-1", roles: [], isAdmin: false }, token: `ticket-${code}` };
      },
      devLogin: undefined,
    };
    assert.equal(provider.isConfigured(), true);
    assert.equal(await provider.authenticate({ scheme: "sso", headers: {}, cookies: { hwsso_login: "t" } }) !== null, true);
    assert.equal((await provider.callback?.({ headers: {}, cookies: {}, query: { code: "c1" } }))?.token, "ticket-c1");
    assert.equal(configProviderFactories() instanceof Map, true);
  });
});
