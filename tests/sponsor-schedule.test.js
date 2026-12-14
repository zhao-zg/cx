const assert = require('node:assert/strict');
const test = require('node:test');

global.window = {};
require('../src/static/js/sponsor-schedule.js');

const { sponsorWindowOpen, sponsorScheduleOf } = global.window.CX;

// 北京时间 → 毫秒时间戳（2026-12-14 是周一）
function bj(dayOffset, hour, minute) {
  return Date.UTC(2026, 11, 14 + dayOffset, hour - 8, minute || 0);
}

function schedule(overrides) {
  return Object.assign({
    enabled: true,
    timezone_offset: 8,
    allow_start: 8,
    allow_end: 18,
    allow_days: [],
    daily_schedule: {},
  }, overrides || {});
}

test('未启用定时限制时任何时刻都可用', () => {
  const s = schedule({ enabled: false });
  assert.equal(sponsorWindowOpen(s, bj(0, 3)), true);
  assert.equal(sponsorWindowOpen(s, bj(0, 23, 59)), true);
  assert.equal(sponsorWindowOpen(undefined, bj(0, 3)), true);
  assert.equal(sponsorWindowOpen({}, bj(0, 3)), true);
});

test('按统一时段判断（左闭右开，北京时间）', () => {
  const s = schedule();
  assert.equal(sponsorWindowOpen(s, bj(0, 7, 59)), false);
  assert.equal(sponsorWindowOpen(s, bj(0, 8, 0)), true);
  assert.equal(sponsorWindowOpen(s, bj(0, 17, 59)), true);
  assert.equal(sponsorWindowOpen(s, bj(0, 18, 0)), false);
  assert.equal(sponsorWindowOpen(s, bj(0, 23, 30)), false);
});

test('timezone_offset 决定当地小时', () => {
  // UTC+0 的 08:00-18:00，在 UTC 02:00（北京 10:00）应为关闭
  const s = schedule({ timezone_offset: 0 });
  assert.equal(sponsorWindowOpen(s, Date.UTC(2026, 11, 14, 2, 0)), false);
  assert.equal(sponsorWindowOpen(s, Date.UTC(2026, 11, 14, 9, 0)), true);
  // 默认时区为 +8
  assert.equal(sponsorWindowOpen({ enabled: true, allow_start: 8, allow_end: 18 }, bj(0, 10)), true);
});

test('allow_days 限定开放的星期（0=周日）', () => {
  const weekdays = schedule({ allow_days: [1, 2, 3, 4, 5] });
  assert.equal(sponsorWindowOpen(weekdays, bj(0, 10)), true);   // 周一
  assert.equal(sponsorWindowOpen(weekdays, bj(5, 10)), false);  // 周六
  assert.equal(sponsorWindowOpen(weekdays, bj(6, 10)), false);  // 周日
  const weekend = schedule({ allow_days: [0, 6] });
  assert.equal(sponsorWindowOpen(weekend, bj(6, 10)), true);    // 周日
  assert.equal(sponsorWindowOpen(weekend, bj(1, 10)), false);   // 周二
});

test('daily_schedule 按天配置优先于统一时段', () => {
  const s = schedule({ daily_schedule: { 1: { start: 20, end: 22 } } });
  assert.equal(sponsorWindowOpen(s, bj(0, 10)), false);  // 周一走按天配置
  assert.equal(sponsorWindowOpen(s, bj(0, 21)), true);
  assert.equal(sponsorWindowOpen(s, bj(1, 10)), true);   // 周二走统一配置
  // 按天配置使用字符串键（JSON 序列化后）也能命中
  const strKeys = schedule({ daily_schedule: { '1': { start: 20, end: 22 } } });
  assert.equal(sponsorWindowOpen(strKeys, bj(0, 21)), true);
});

test('start > end 视为跨零点窗口', () => {
  const s = schedule({ allow_start: 22, allow_end: 2 });
  assert.equal(sponsorWindowOpen(s, bj(0, 21, 59)), false);
  assert.equal(sponsorWindowOpen(s, bj(0, 22, 0)), true);
  assert.equal(sponsorWindowOpen(s, bj(0, 23, 30)), true);
  assert.equal(sponsorWindowOpen(s, bj(0, 1, 30)), true);
  assert.equal(sponsorWindowOpen(s, bj(0, 2, 0)), false);
});

test('start === end 表示空窗口（始终关闭）', () => {
  const s = schedule({ allow_start: 0, allow_end: 0 });
  assert.equal(sponsorWindowOpen(s, bj(0, 0)), false);
  assert.equal(sponsorWindowOpen(s, bj(0, 12)), false);
});

test('sponsorScheduleOf 优先 camelCase，其次 snake_case', () => {
  const camel = { sponsorSchedule: { enabled: true } };
  const snake = { sponsor_schedule: { enabled: false } };
  assert.equal(sponsorScheduleOf(camel), camel.sponsorSchedule);
  assert.equal(sponsorScheduleOf(snake), snake.sponsor_schedule);
  assert.equal(sponsorScheduleOf({}), null);
  assert.equal(sponsorScheduleOf(null), null);
});
