import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRestartTool, planDispatch,
} from '../lib/agent-tool.js';

// —— 假时钟：把「等 grace → 等回合空闲 → 派发」的时序变成可断言的确定性步骤 ——

function fakeClock(start = 10_000) {
  let now = start;
  const timers = [];
  const clock = {
    timers,
    now: () => now,
    setTimeout: (fn, ms) => {
      const handle = { fn, at: now + Number(ms || 0), ran: false, cancelled: false };
      timers.push(handle);
      return handle;
    },
    clearTimeout: (handle) => { if (handle) handle.cancelled = true; },
    /** 推进时间并执行所有到期定时器（直到没有新的到期项）。 */
    advance: (ms) => {
      now += Number(ms || 0);
      let guard = 0;
      while (guard++ < 2000) {
        const due = timers.filter((t) => !t.cancelled && !t.ran && t.at <= now);
        if (due.length === 0) return;
        for (const t of due) { t.ran = true; t.fn(); }
      }
      throw new Error('fakeClock: timer loop did not settle');
    },
    /** 不推进时间，直接跑一轮到期项（用于 0 延迟路径）。 */
    flushDue: () => {
      const due = timers.filter((t) => !t.cancelled && !t.ran && t.at <= now);
      for (const t of due) { t.ran = true; t.fn(); }
    },
    pending: () => timers.filter((t) => !t.cancelled && !t.ran),
  };
  return clock;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** 工具的默认 hooks；每个用例只覆盖自己关心的字段，其余保持「一切正常」的基线。 */
function baseHooks(clock, overrides = {}) {
  const dispatches = [];
  const logs = [];
  const hooks = {
    effectiveConfig: () => ({ allowRestart: true, resumeMode: 'auto', resumeText: '继续' }),
    environment: () => 'desktop',
    supportedPlatform: () => true,
    closeSupported: () => true,
    inspectTasks: () => ({ available: true, active: false, tasks: 0, jobs: 0 }),
    now: () => clock.now(),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (handle) => clock.clearTimeout(handle),
    dispatch: async (action, resume) => { dispatches.push({ action, resume }); return { ok: true, status: 202 }; },
    log: (message) => { logs.push(message); },
    resumeMode: () => 'auto',
    resumeText: () => '继续',
    hasPeer: () => false,
    roundIdle: () => true,
    maxWaitMs: 120_000,
    ...overrides,
  };
  return { hooks, dispatches, logs };
}

// ==== D. planDispatch ====

test('D1 planDispatch：默认 restart / 不强制 / 5 秒', () => {
  assert.deepEqual(planDispatch(undefined), { action: 'restart', force: false, graceMs: 5000 });
  assert.deepEqual(planDispatch({}), { action: 'restart', force: false, graceMs: 5000 });
});

test('D2 planDispatch：合法参数按语义收下', () => {
  assert.deepEqual(planDispatch({ action: 'close', force: true, grace_seconds: 30 }),
    { action: 'close', force: true, graceMs: 30_000 });
  assert.equal(planDispatch({ grace_seconds: 0 }).graceMs, 0, '0 是合法值（立即派发）');
});

test('D3 planDispatch：非法值一律报错，不猜', () => {
  assert.deepEqual(planDispatch({ action: 'reboot' }), { error: 'invalid-action' });
  assert.deepEqual(planDispatch({ action: null }), { error: 'invalid-action' }, 'null 不是「省略」');
  assert.deepEqual(planDispatch({ force: 'yes' }), { error: 'invalid-force' });
  assert.deepEqual(planDispatch({ grace_seconds: '5' }), { error: 'invalid-grace' });
  assert.deepEqual(planDispatch({ grace_seconds: Number.NaN }), { error: 'invalid-grace' });
  assert.deepEqual(planDispatch({ grace_seconds: Number.POSITIVE_INFINITY }), { error: 'invalid-grace' });
});

test('D4 planDispatch：grace 收敛到 [0, 上限] 并取整', () => {
  assert.equal(planDispatch({ grace_seconds: -9 }).graceMs, 0, '负数收敛到 0');
  assert.equal(planDispatch({ grace_seconds: 9999 }).graceMs, 120_000, '超上限收敛到 120 秒');
  assert.equal(planDispatch({ grace_seconds: 2.6 }).graceMs, 3000, '四舍五入到秒');
  assert.equal(planDispatch({ grace_seconds: 9999 }, { maxGrace: 10 }).graceMs, 10_000, '上限可注入');
});

// ==== E. createRestartTool ====

test('E1 execute：参数非法直接拒绝，且不碰任何门禁/调度', async () => {
  const clock = fakeClock();
  const { hooks, dispatches } = baseHooks(clock);
  const tool = createRestartTool(hooks);
  const out = await tool.execute({ action: 'reboot' });
  assert.deepEqual(out, { ok: false, status: 'rejected', reason: 'invalid-action' });
  assert.equal(dispatches.length, 0);
  assert.equal(clock.pending().length, 0, '拒绝时不得装有定时器');
});

test('E2 execute：门禁顺序 —— 总开关 → 环境 → 平台 → close 能力位', async () => {
  const clock = fakeClock();
  const cases = [
    [{ effectiveConfig: () => ({ allowRestart: false }) }, 'disabled'],
    [{ environment: () => 'web' }, 'non-desktop'],
    [{ supportedPlatform: () => false }, 'unsupported-platform'],
  ];
  for (const [override, reason] of cases) {
    const { hooks } = baseHooks(clock, override);
    const out = await createRestartTool(hooks).execute({});
    assert.equal(out.reason, reason, `应因 ${reason} 拒绝`);
    assert.equal(out.ok, false);
  }
  // close 能力位：只在 action=close 时检查
  const { hooks: closeHooks, dispatches } = baseHooks(clock, { closeSupported: () => false });
  const closeTool = createRestartTool(closeHooks);
  assert.equal((await closeTool.execute({ action: 'close' })).reason, 'close-unsupported');
  assert.equal(dispatches.length, 0);
  // restart 不受 close 能力位影响
  const okRestart = await closeTool.execute({ action: 'restart', grace_seconds: 0 });
  assert.equal(okRestart.ok, true);
});

test('E3 execute：有任务且未 force → 拒绝并说明计数；force 越过', async () => {
  const clock = fakeClock();
  const busy = { available: true, active: true, tasks: 3, jobs: 1 };
  const { hooks, dispatches } = baseHooks(clock, { inspectTasks: () => busy });
  const tool = createRestartTool(hooks);
  const refused = await tool.execute({ grace_seconds: 0 });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /^busy: 3 task\(s\), 1 job\(s\)/);
  assert.match(refused.reason, /pass force/, '错误里要告诉模型怎么越过');
  assert.equal(dispatches.length, 0);
  clock.advance(0);
  assert.equal(dispatches.length, 0, '拒绝路径不得留下调度');

  const forced = await tool.execute({ force: true, grace_seconds: 0 });
  assert.equal(forced.ok, true);
  clock.advance(0);
  assert.equal(dispatches.length, 1, 'force 后照常派发');
});

test('E4 重启和关闭都不生成续跑意图', async () => {
  for (const action of ['restart', 'close']) {
    const clock = fakeClock();
    const calls = [];
    const { hooks } = baseHooks(clock, { dispatch: async (...args) => { calls.push(args); return { ok: true }; } });
    const out = await createRestartTool(hooks).execute({ action, grace_seconds: 0 },
      { agent: { id: 'sess-1' }, callId: 'call-1' });
    await tick();
    assert.equal(out.ok, true);
    assert.equal('resume' in out, false);
    assert.deepEqual(calls, [[action]], '不得向派发层传递续跑意图');
  }
});

test('E5 调度：等到 grace 才派发，且只派发一次', async () => {
  const clock = fakeClock();
  const { hooks, dispatches } = baseHooks(clock);
  const out = await createRestartTool(hooks).execute({ grace_seconds: 5 });
  assert.equal(out.graceSeconds, 5);
  assert.equal(dispatches.length, 0, 'grace 未到不得派发');
  clock.advance(4999);
  assert.equal(dispatches.length, 0, '差 1 毫秒也不派发');
  clock.advance(1);
  await tick();
  assert.equal(dispatches.length, 1, 'grace 到点派发一次');
  clock.advance(60_000);
  assert.equal(dispatches.length, 1, '绝不允许第二次派发（防重复助手）');
});

test('E6 调度：回合还在 running 时继续等，变 idle 后派发', async () => {
  const clock = fakeClock();
  let idle = false;
  const { hooks, dispatches } = baseHooks(clock, { roundIdle: () => idle });
  await createRestartTool(hooks).execute({ grace_seconds: 0 });
  assert.equal(dispatches.length, 0, 'grace=0 但回合在跑 → 先不派发');
  clock.advance(500);
  assert.equal(dispatches.length, 0, '仍在 running，继续等');
  idle = true;
  clock.advance(500);
  await tick();
  assert.equal(dispatches.length, 1, '回合退出后派发');
});

test('E7 调度：等满 maxWait 仍未空闲 → 强制派发（绝不无限等）', async () => {
  const clock = fakeClock();
  const { hooks, dispatches } = baseHooks(clock, { roundIdle: () => false, maxWaitMs: 2000 });
  await createRestartTool(hooks).execute({ grace_seconds: 0 });
  clock.advance(1999);
  assert.equal(dispatches.length, 0);
  clock.advance(1);
  await tick();
  assert.equal(dispatches.length, 1, '超时后必须派发，否则工具调用等于什么都没做');
});

test('E8 调度：拿不到回合信号（未注入 roundIdle）时按已空闲处理，立即派发', async () => {
  const clock = fakeClock();
  const { hooks, dispatches } = baseHooks(clock);
  delete hooks.roundIdle;
  await createRestartTool(hooks).execute({ grace_seconds: 0 });
  await tick();
  assert.equal(dispatches.length, 1, '降级路径也要能派发');
});

test('E9 调度：dispatch 返回 ok:false 或抛异常都只记日志，不影响已返回的工具结果', async () => {
  const clock = fakeClock();
  {
    const { hooks, logs } = baseHooks(clock, { dispatch: async () => ({ ok: false, status: 409, reason: 'cooldown' }) });
    const out = await createRestartTool(hooks).execute({ grace_seconds: 0 });
    assert.equal(out.ok, true, '工具调用本身是成功的（已受理）');
    clock.advance(0);
    await tick();
    assert.ok(logs.some((l) => l.includes('refused') && l.includes('cooldown')));
  }
  {
    const c = fakeClock();
    const { hooks, logs } = baseHooks(c, { dispatch: async () => { throw new Error('spawn failed'); } });
    await createRestartTool(hooks).execute({ grace_seconds: 0 });
    c.advance(0);
    await tick();
    assert.ok(logs.some((l) => l.includes('failed') && l.includes('spawn failed')));
  }
});

test('E10 工具定义：名称/描述/参数 schema 与渲染文案', async () => {
  const clock = fakeClock();
  const { hooks } = baseHooks(clock);
  const tool = createRestartTool(hooks);
  assert.equal(tool.name, 'restart_now');
  assert.match(tool.description, /Restart or close/, '描述要说清行为');
  assert.match(tool.description, /force/, '描述要点出 force 的语义');
  const props = tool.parameters.properties;
  assert.deepEqual(props.action.enum, ['restart', 'close']);
  assert.equal(props.grace_seconds.maximum, 120);
  assert.equal(tool.parameters.additionalProperties, false, '不允许未知参数');
  assert.equal(tool.isConcurrencySafe(), false, '重启不可并发');
  assert.ok(tool.output && tool.output.schema && typeof tool.output.render === 'function');

  const okText = tool.output.render({}, { ok: true, action: 'restart', graceSeconds: 5 })[0].text;
  assert.match(okText, /Restarting the app in 5s/);
  assert.doesNotMatch(okText, /continue message|auto-continue/i);
  const closeText = tool.output.render({}, { ok: true, action: 'close', graceSeconds: 0 })[0].text;
  assert.match(closeText, /Closing/);
  assert.doesNotMatch(closeText, /continue message|auto-continue/i);
  const failText = tool.output.render({}, { ok: false, reason: 'busy: 1 task(s)' })[0].text;
  assert.match(failText, /not scheduled: busy/);
});
