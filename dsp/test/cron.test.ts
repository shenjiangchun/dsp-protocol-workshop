/**
 * cron 模块：表达式解析，以及在时区里算下一次触发。
 * 用例里的时刻都用真实时区数据核对过（夏令时切换按 2026 年美国东部时间）。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CronError, isTimeZone, nextFire, parseCron } from "../src/protocol/cron.ts";

const iso = (expr: string, after: string, timeZone = "UTC", count = 4): string[] => {
  const spec = parseCron(expr);
  let at = Date.parse(after);
  const out: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const next = nextFire(spec, at, timeZone);
    if (next === undefined) break;
    out.push(new Date(next).toISOString());
    at = next;
  }
  return out;
};

describe("cron 表达式解析", () => {
  test("五段与六段：六段最前面是秒；规范化之后的表达式各段从小到大", () => {
    const five = parseCron("0 8 * * 1");
    assert.equal(five.hasSeconds, false);
    assert.deepEqual(five.seconds, [0]);
    assert.deepEqual([five.minutes, five.hours, five.days.slice(0, 3), five.months.slice(0, 3), five.weekdays], [[0], [8], [1, 2, 3], [1, 2, 3], [1]]);
    assert.equal(five.dayRestricted, false);
    assert.equal(five.weekdayRestricted, true);
    const six = parseCron("15,0 30 8 * * *");
    assert.equal(six.hasSeconds, true);
    assert.deepEqual(six.seconds, [0, 15]);
    assert.equal(six.expr, "0,15 30 8 1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31 1,2,3,4,5,6,7,8,9,10,11,12 0,1,2,3,4,5,6");
  });

  test("步长、范围与列表：a-b/n、a/n、每 n 取一次", () => {
    const spec = parseCron("0 0 6-20/3 * * *");
    assert.deepEqual(spec.hours, [6, 9, 12, 15, 18]);
    assert.deepEqual(parseCron("5/20 * * * *").minutes, [5, 25, 45]);
    assert.deepEqual(parseCron("*/7 * * * *").minutes, [0, 7, 14, 21, 28, 35, 42, 49, 56]);
    assert.deepEqual(parseCron("0 0 1,15 2 0").days, [1, 15]);
    assert.equal(parseCron("0 0 1,15 2 0").dayRestricted, true);
  });

  test("月与周可以写英文缩写；周日写 0 或 7 都一样", () => {
    assert.deepEqual(parseCron("0 0 1 JAN-MAR *").months, [1, 2, 3]);
    assert.deepEqual(parseCron("0 0 * * Mon,Fri").weekdays, [1, 5]);
    assert.deepEqual(parseCron("0 0 * * 7").weekdays, [0]);
    assert.deepEqual(parseCron("0 0 * * SUN,sun").weekdays, [0]);
    assert.equal(parseCron("0 0 * * 7").weekdayRestricted, true);
  });

  test("写错了：报错说清是第几段、怎么改", () => {
    const message = (expr: string): string => {
      try {
        parseCron(expr);
        return "";
      } catch (err) {
        assert.ok(err instanceof CronError);
        return err.message;
      }
    };
    assert.match(message("0 8 * *"), /现在是 4 段/);
    assert.match(message("0 8 * * 1 5 9"), /现在是 7 段/);
    assert.match(message("99 * * * *"), /第 1 段（分）的「99」超出范围：这一段取 0–59/);
    assert.match(message("0 8 * * 8"), /第 5 段（周）的「8」超出范围/);
    assert.match(message("0 8 32 * *"), /第 3 段（日）/);
    assert.match(message("0 8 * * mon-fry"), /第 5 段的「fry」不是数字.*mon/s);
    assert.match(message("*/0 * * * *"), /步长要大于 0/);
    assert.match(message("50-10 * * * *"), /第 1 段（分）的「50-10」超出范围/);
    assert.match(message("1,,2 * * * *"), /「」看不懂/);
    assert.match(message("*-5 * * * *"), /\* 后面不能再写范围/);
    assert.match(message("0 8 * * "), /第 5 段（周）的「」看不懂|现在是 4 段/);
    assert.match(message("* * * * * extra"), /第 6 段/);
  });
});

describe("时区里的墙上时间", () => {
  test("时区名是否可用", () => {
    assert.equal(isTimeZone("Asia/Shanghai"), true);
    assert.equal(isTimeZone("UTC"), true);
    assert.equal(isTimeZone("America/New_York"), true);
    assert.equal(isTimeZone("Mars/Olympus"), false);
    assert.equal(isTimeZone(""), false);
    assert.throws(() => nextFire(parseCron("0 8 * * *"), 0, "Beijing/Chaoyang"), /时区「Beijing\/Chaoyang」无法识别/);
  });
});

describe("下一次触发", () => {
  test("每天八点（上海）：严格晚于给定时刻，按当地墙上时间", () => {
    assert.deepEqual(iso("0 8 * * *", "2026-12-27T00:00:00.000Z", "Asia/Shanghai", 3), [
      "2026-12-28T00:00:00.000Z",
      "2026-12-29T00:00:00.000Z",
      "2026-12-30T00:00:00.000Z",
    ]);
    // 给定 07:59:59，下一次就是当天的 08:00
    assert.equal(iso("0 8 * * *", "2026-12-26T23:59:59.000Z", "Asia/Shanghai", 1)[0], "2026-12-27T00:00:00.000Z");
  });

  test("每 5 分钟、每小时第 30 分、每 15 秒", () => {
    assert.deepEqual(iso("*/5 * * * *", "2026-12-27T00:00:30.000Z", "UTC", 3), ["2026-12-27T00:05:00.000Z", "2026-12-27T00:10:00.000Z", "2026-12-27T00:15:00.000Z"]);
    assert.deepEqual(iso("30 * * * *", "2026-12-27T00:30:00.000Z", "UTC", 2), ["2026-12-27T01:30:00.000Z", "2026-12-27T02:30:00.000Z"]);
    assert.deepEqual(iso("*/15 * * * * *", "2026-12-27T00:00:16.000Z", "UTC", 3), ["2026-12-27T00:00:30.000Z", "2026-12-27T00:00:45.000Z", "2026-12-27T00:01:00.000Z"]);
  });

  test("每周一 09:00（上海）：2026-12-27 是周日", () => {
    assert.deepEqual(iso("0 9 * * 1", "2026-12-27T00:00:00.000Z", "Asia/Shanghai", 3), ["2026-12-28T01:00:00.000Z", "2027-01-04T01:00:00.000Z", "2027-01-11T01:00:00.000Z"]);
  });

  test("每月 1 号与 15 号中午（东京）", () => {
    assert.deepEqual(iso("0 12 1,15 * *", "2026-12-20T00:00:00.000Z", "Asia/Tokyo", 3), ["2027-01-01T03:00:00.000Z", "2027-01-15T03:00:00.000Z", "2027-02-01T03:00:00.000Z"]);
  });

  test("日与周都限定时任一匹配：每月 1 号和每周一", () => {
    assert.deepEqual(iso("0 0 1 * mon", "2026-12-27T00:00:00.000Z", "UTC", 4), ["2026-12-28T00:00:00.000Z", "2027-01-01T00:00:00.000Z", "2027-01-04T00:00:00.000Z", "2027-01-11T00:00:00.000Z"]);
  });

  test("2 月 29 日跳到下一个闰年；2 月 31 日五年里都没有，返回空", () => {
    assert.deepEqual(iso("0 0 29 2 *", "2026-12-27T00:00:00.000Z", "UTC", 2), ["2028-02-29T00:00:00.000Z", "2032-02-29T00:00:00.000Z"]);
    assert.equal(nextFire(parseCron("0 0 31 2 *"), Date.parse("2026-12-27T00:00:00.000Z"), "UTC"), undefined);
  });

  test("夏令时拨快：被跳过的那一小时不触发，接下去是拨快之后的时刻", () => {
    // 2026-03-08 02:00 美东拨快到 03:00：凌晨两点的任务当天不跑，之后按 02:00 EDT（06:00Z）
    assert.deepEqual(iso("0 2 * * *", "2026-03-07T12:00:00.000Z", "America/New_York", 3), ["2026-03-09T06:00:00.000Z", "2026-03-10T06:00:00.000Z", "2026-03-11T06:00:00.000Z"]);
    // 每分钟的任务跨越空档不重复、不遗漏：07:00Z 是拨快后的 03:00
    const every = iso("* * * * *", "2026-03-08T06:58:30.000Z", "America/New_York", 4);
    assert.deepEqual(every, ["2026-03-08T06:59:00.000Z", "2026-03-08T07:00:00.000Z", "2026-03-08T07:01:00.000Z", "2026-03-08T07:02:00.000Z"]);
    // 每秒的任务在空档里同样跳过去：空档结束才是 03:00:00
    assert.equal(iso("* * * * * *", "2026-03-08T06:59:58.500Z", "America/New_York", 3)[0], "2026-03-08T06:59:59.000Z");
    assert.deepEqual(iso("* * * * * *", "2026-03-08T06:59:59.500Z", "America/New_York", 2), ["2026-03-08T07:00:00.000Z", "2026-03-08T07:00:01.000Z"]);
  });

  test("夏令时拨慢：重复的那一小时只按第一次算", () => {
    // 2026-11-01 01:30 美东出现两次：05:30Z（EDT）与 06:30Z（EST），只触发第一次
    assert.deepEqual(iso("30 1 * * *", "2026-10-31T12:00:00.000Z", "America/New_York", 3), ["2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z", "2026-11-03T06:30:00.000Z"]);
    // 给定时刻已经在第二次 01:30 之后：同一天的这一次不再重复
    assert.equal(iso("30 1 * * *", "2026-11-01T06:00:00.000Z", "America/New_York", 1)[0], "2026-11-02T06:30:00.000Z");
  });

  test("偏移不是整小时的时区也算得对", () => {
    // 印度全年 UTC+5:30
    assert.deepEqual(iso("0 9 * * *", "2026-12-27T00:00:00.000Z", "Asia/Kolkata", 2), ["2026-12-27T03:30:00.000Z", "2026-12-28T03:30:00.000Z"]);
    // 豪勋爵岛夏令时只拨半小时：十二月是 UTC+11（当天九点已过），六月是 UTC+10:30
    assert.deepEqual(iso("0 9 * * *", "2026-12-27T00:00:00.000Z", "Australia/Lord_Howe", 2), ["2026-12-27T22:00:00.000Z", "2026-12-28T22:00:00.000Z"]);
    assert.deepEqual(iso("0 9 * * *", "2026-06-27T00:00:00.000Z", "Australia/Lord_Howe", 1), ["2026-06-27T22:30:00.000Z"]);
  });

  test("给定的时刻本身就是触发时刻时，取再下一次", () => {
    assert.equal(nextFire(parseCron("0 8 * * *"), Date.parse("2026-12-27T00:00:00.000Z"), "Asia/Shanghai"), Date.parse("2026-12-28T00:00:00.000Z"));
    assert.equal(nextFire(parseCron("* * * * *"), Date.parse("2026-12-27T00:00:00.500Z"), "UTC"), Date.parse("2026-12-27T00:01:00.000Z"));
  });
});
