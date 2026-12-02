// test/agent-tool.test.js —— v1.6.0：模型可调重启工具（restart_now）+ 重启后续跑。
//
// 这个文件对 lib/agent-tool.js 的每一行负责：
//   A 组：normalizeResume 的形状校验（回执是跨重启通道，坏数据必须一律当「没有」）
//   B 组：detectAutoContinue 的检测（服务缺失/方法缺失/抛异常一律按「没装」）
//   C 组：resumeDecision 三档策略
//   D 组：planDispatch 的参数收紧（非法值绝不猜）
//   E 组：createRestartTool 的 execute —— 门禁顺序、忙判定、续跑意图、两段等待调度、
//          幂等（只派发一次）、失败日志
//   F 组：startResumeOnBoot —— 五种结局面 + 只发一次
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRestartTool, detectAutoContinue, normalizeResume, planDispatch, resumeDecision, startResumeOnBoot,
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

// ==== A. normalizeResume ====

test('A1 normalizeResume：非对象/缺字段/空白 → null（坏数据一律当没有）', () => {
  for (const bad of [null, undefined, 0, '', 'x', [], {}, { sessionId: 's' }, { text: '继续' },
    { sessionId: '  ', text: '继续' }, { sessionId: 's', text: '   ' },
    { sessionId: 1, text: '继续' }, { sessionId: 's', text: 2 }]) {
    assert.equal(normalizeResume(bad), null, `应判无效：${JSON.stringify(bad)}`);
  }
});

test('A2 normalizeResume：合法形状保留三个字段，at 非字符串归空串', () => {
  assert.deepEqual(normalizeResume({ sessionId: ' s1 ', text: ' 继续 ', at: 't' }),
    { sessionId: 's1', text: '继续', at: 't' }, '两端空白须收紧');
  assert.deepEqual(normalizeResume({ sessionId: 's1', text: '继续' }),
    { sessionId: 's1', text: '继续', at: '' }, '缺 at 时归空串而不是 undefined');
  assert.equal(normalizeResume({ sessionId: 's1', text: '继续', at: 42 }).at, '');
});

// ==== B. detectAutoContinue ====

test('B1 detectAutoContinue：服务或方法缺失一律 false，绝不抛', () => {
  assert.equal(detectAutoContinue(undefined), false);
  assert.equal(detectAutoContinue({}), false, '没有 ctx.get');
  assert.equal(detectAutoContinue({ get: () => { throw new Error('no service'); } }), false);
  assert.equal(detectAutoContinue({ get: () => undefined }), false, '没有 config 服务');
  assert.equal(detectAutoContinue({ get: () => ({}) }), false, 'config 没有 resolveConfigByPackage');
  assert.equal(detectAutoContinue({ get: () => ({ resolveConfigByPackage: () => { throw new Error('boom'); } }) }), false);
});

test('B2 detectAutoContinue：按包名查，有值 true、undefined false', () => {
  const seen = [];
  const ctx = {
    get: (name) => (name === 'config'
      ? { resolveConfigByPackage: (pkg) => { seen.push(pkg); return pkg === 'dsh-client-auto-continue' ? { on: true } : undefined; } }
      : undefined),
  };
  assert.equal(detectAutoContinue(ctx), true);
  assert.deepEqual(seen, ['dsh-client-auto-continue'], '须查约定的包名');
  assert.equal(detectAutoContinue(ctx, 'other-plugin'), false);
});

// ==== C. resumeDecision ====

test('C1 resumeDecision：三档语义', () => {
  assert.equal(resumeDecision('never', false), 'none');
  assert.equal(resumeDecision('never', true), 'none', 'never 优先于对端存在');
  assert.equal(resumeDecision('always', false), 'self');
  assert.equal(resumeDecision('always', true), 'self', 'always 明确要自己也发');
  assert.equal(resumeDecision('auto', true), 'peer', 'auto + 装了 → 交给对端');
  assert.equal(resumeDecision('auto', false), 'self', 'auto + 没装 → 自己发');
});

test('C2 resumeDecision：未知取值按 auto 处理（配置损坏不应停止续跑）', () => {
  assert.equal(resumeDecision('garbage', true), 'peer');
  assert.equal(resumeDecision(undefined, false), 'self');
});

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

test('E4 execute：续跑意图只在 self + 有会话 + restart 时生成', async () => {
  const clock = fakeClock();
  const exec = { agent: { id: 'sess-1' } };

  // self（没装对端）→ 带 intent
  {
    const { hooks, dispatches } = baseHooks(clock);
    await createRestartTool(hooks).execute({ grace_seconds: 0 }, exec);
    clock.advance(0);
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].resume.sessionId, 'sess-1');
    assert.equal(dispatches[0].resume.text, '继续');
    assert.ok(dispatches[0].resume.at, 'intent 须带时间戳');
  }
  // peer（装了）→ 不带 intent
  {
    const c = fakeClock();
    const { hooks, dispatches } = baseHooks(c, { hasPeer: () => true });
    const out = await createRestartTool(hooks).execute({ grace_seconds: 0 }, exec);
    c.advance(0);
    assert.equal(out.resume, 'peer');
    assert.equal(dispatches[0].resume, null, '交给对端时我们绝不写意图');
  }
  // never → 不带
  {
    const c = fakeClock();
    const { hooks, dispatches } = baseHooks(c, { resumeMode: () => 'never' });
    const out = await createRestartTool(hooks).execute({ grace_seconds: 0 }, exec);
    c.advance(0);
    assert.equal(out.resume, 'none');
    assert.equal(dispatches[0].resume, null);
  }
  // close → 不带（关了不会自动起）
  {
    const c = fakeClock();
    const { hooks, dispatches } = baseHooks(c);
    await createRestartTool(hooks).execute({ action: 'close', grace_seconds: 0 }, exec);
    c.advance(0);
    assert.equal(dispatches[0].action, 'close');
    assert.equal(dispatches[0].resume, null, 'close 不写续跑意图');
  }
  // 无会话身份 → 不带
  {
    const c = fakeClock();
    const { hooks, dispatches } = baseHooks(c);
    await createRestartTool(hooks).execute({ grace_seconds: 0 }, { agent: {} });
    c.advance(0);
    assert.equal(dispatches[0].resume, null, '没有 agent.id 时无法定点续跑');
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

  const okText = tool.output.render({}, { ok: true, action: 'restart', graceSeconds: 5, resume: 'self' })[0].text;
  assert.match(okText, /Restarting the app in 5s/);
  assert.match(okText, /continue message/, 'self 路径要预告会自动继续');
  const peerText = tool.output.render({}, { ok: true, action: 'restart', graceSeconds: 2, resume: 'peer' })[0].text;
  assert.match(peerText, /auto-continue/);
  const closeText = tool.output.render({}, { ok: true, action: 'close', graceSeconds: 0, resume: 'none' })[0].text;
  assert.match(closeText, /Closing/);
  assert.doesNotMatch(closeText, /continue message/);
  const failText = tool.output.render({}, { ok: false, reason: 'busy: 1 task(s)' })[0].text;
  assert.match(failText, /not scheduled: busy/);
});

// ==== F. startResumeOnBoot ====

function resumeBootHooks(clock, overrides = {}) {
  const logs = [];
  const base = {
    readResume: () => ({ sessionId: 'sess-1', text: '继续', at: '' }),
    clearResume: () => { base.cleared += 1; },
    hasPeer: () => false,
    resumeMode: () => 'auto',
    getAgent: () => undefined,
    createMessage: () => ({ id: 'm1' }),
    now: () => clock.now(),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (handle) => clock.clearTimeout(handle),
    log: (message) => { logs.push(message); },
    pollMs: 2000,
    budgetMs: 6000,
    cleared: 0,
    ...overrides,
  };
  return { hooks: base, logs };
}

test('F1 无标记 → no-marker，绝不装定时器', () => {
  const clock = fakeClock();
  const { hooks } = resumeBootHooks(clock, { readResume: () => null });
  assert.deepEqual(startResumeOnBoot(hooks), { state: 'no-marker' });
  assert.equal(clock.pending().length, 0);
});

test('F2 装了 auto-continue（peer）→ 清标记并交还，不自己发', () => {
  const clock = fakeClock();
  const { hooks } = resumeBootHooks(clock, { hasPeer: () => true });
  assert.deepEqual(startResumeOnBoot(hooks), { state: 'peer' });
  assert.equal(hooks.cleared, 1, '清标记，避免下次启动再被读出来');
  assert.equal(clock.pending().length, 0, '不装任何定时器');
});

test('F3 resumeMode=never → 清标记，不自己发', () => {
  const clock = fakeClock();
  const { hooks } = resumeBootHooks(clock, { resumeMode: () => 'never' });
  assert.deepEqual(startResumeOnBoot(hooks), { state: 'never' });
  assert.equal(hooks.cleared, 1);
});

test('F4 一直拿不到 agent → 预算耗尽后 timeout，且只记一条日志', () => {
  const clock = fakeClock();
  const { hooks, logs } = resumeBootHooks(clock);
  assert.equal(startResumeOnBoot(hooks).state, 'waiting');
  clock.advance(2000);
  assert.equal(logs.length, 0, '未到预算不得下结论');
  clock.advance(4000);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /timeout/);
  assert.equal(hooks.cleared, 0, '超时不清标记：下次启动还有机会');
});

test('F5 agent 出现 → followup 一次、清标记、结话为 sent', async () => {
  const clock = fakeClock();
  const followed = [];
  const agent = { followup: (m) => { followed.push(m); } };
  const { hooks, logs } = resumeBootHooks(clock, { getAgent: () => agent });
  startResumeOnBoot(hooks);
  clock.advance(2000);
  await tick();
  await tick();
  assert.equal(followed.length, 1, '恰好发一条');
  assert.deepEqual(followed[0], { id: 'm1' });
  assert.equal(hooks.cleared, 1);
  assert.match(logs.join(' '), /sent/);
  clock.advance(10_000);
  await tick();
  assert.equal(followed.length, 1, '结话后不得重发');
});

test('F6 agent 没有 followup → no-agent-service（版本不匹配也不崩）', async () => {
  const clock = fakeClock();
  const { hooks, logs } = resumeBootHooks(clock, { getAgent: () => ({}) });
  startResumeOnBoot(hooks);
  clock.advance(2000);
  await tick();
  assert.match(logs.join(' '), /no-agent-service/);
  assert.equal(hooks.cleared, 0, '没发出去就不消费标记');
});

test('F7 createMessage 返回 undefined（dsh-llm 解析失败）→ no-agent-service，不抛', async () => {
  const clock = fakeClock();
  const { hooks, logs } = resumeBootHooks(clock, {
    getAgent: () => ({ followup: () => { throw new Error('should not be called'); } }),
    createMessage: () => undefined,
  });
  startResumeOnBoot(hooks);
  clock.advance(2000);
  await tick();
  await tick();
  assert.match(logs.join(' '), /no-agent-service/);
  assert.equal(hooks.cleared, 0);
});

test('F8 followup 抛异常 → followup-failed，标记保留（下次再试）', async () => {
  const clock = fakeClock();
  const { hooks, logs } = resumeBootHooks(clock, {
    getAgent: () => ({ followup: () => { throw new Error('inbox closed'); } }),
  });
  startResumeOnBoot(hooks);
  clock.advance(2000);
  await tick();
  await tick();
  assert.match(logs.join(' '), /followup failed.*inbox closed/);
  assert.equal(hooks.cleared, 0, '发送失败不消费标记');
});

test('F9 异步 createMessage 也支持；结话后不再 tick', async () => {
  const clock = fakeClock();
  const followed = [];
  const { hooks } = resumeBootHooks(clock, {
    getAgent: () => ({ followup: (m) => { followed.push(m); } }),
    createMessage: async () => ({ id: 'async-1' }),
  });
  startResumeOnBoot(hooks);
  clock.advance(2000);
  await tick();
  await tick();
  await tick();
  assert.equal(followed.length, 1);
  assert.deepEqual(followed[0], { id: 'async-1' });
  assert.equal(hooks.cleared, 1);
});

// —— v1.6.1：主动冷恢复（agents.resume）——会话没被打开时把它拉起来 ——

test('F10 会话没被打开 → 主动 resume 后 followup，结话为 sent', async () => {
  const clock = fakeClock();
  const followed = [];
  const resumed = [];
  const revivedAgent = { followup: (m) => { followed.push(m); } };
  const { hooks, logs } = resumeBootHooks(clock, {
    getAgent: () => undefined,                       // 会话没被自动打开
    resumeAgent: (id) => { resumed.push(id); return Promise.resolve({ agent: revivedAgent, dispose: () => {} }); },
  });
  startResumeOnBoot(hooks);
  clock.advance(2000);                               // 第一次 tick：getAgent 空 → 触发 resume
  await tick(); await tick(); await tick();
  assert.deepEqual(resumed, ['sess-1'], '应按 sessionId 主动 resume 一次');
  assert.equal(followed.length, 1, 'resume 成功后应 followup 一条');
  assert.equal(hooks.cleared, 1, '发送成功须消费标记');
  assert.match(logs.join(' '), /sent/);
});

test('F11 resume 返回裸 agent（不是 handle）也能用', async () => {
  const clock = fakeClock();
  const followed = [];
  const { hooks } = resumeBootHooks(clock, {
    getAgent: () => undefined,
    resumeAgent: () => Promise.resolve({ followup: (m) => { followed.push(m); } }),
  });
  startResumeOnBoot(hooks);
  clock.advance(2000);
  await tick(); await tick(); await tick();
  assert.equal(followed.length, 1, '裸 agent 形态也要能 followup');
});

test('F12 resume 抛异常 → 记日志、不结话、继续轮询到预算耗尽', async () => {
  const clock = fakeClock();
  const { hooks, logs } = resumeBootHooks(clock, {
    getAgent: () => undefined,
    resumeAgent: () => Promise.reject(new Error('session file corrupt')),
  });
  startResumeOnBoot(hooks);
  clock.advance(2000);
  await tick(); await tick();
  assert.match(logs.join(' '), /resume failed.*session file corrupt/);
  assert.equal(hooks.cleared, 0, '失败不消费标记');
  // 继续轮询：预算耗尽后 timeout
  clock.advance(6000);
  await tick();
  assert.match(logs.join(' '), /timeout/);
  assert.equal(hooks.cleared, 0);
});

test('F13 resume 只尝试一次（失败后不重复调用，避免打爆会话存储）', async () => {
  const clock = fakeClock();
  let calls = 0;
  const { hooks } = resumeBootHooks(clock, {
    getAgent: () => undefined,
    resumeAgent: () => { calls += 1; return Promise.reject(new Error('nope')); },
  });
  startResumeOnBoot(hooks);
  clock.advance(2000); await tick(); await tick();
  clock.advance(2000); await tick(); await tick();
  clock.advance(2000); await tick(); await tick();
  assert.equal(calls, 1, 'resume 只允许尝试一次');
});

test('F14 没有 resumeAgent hook（旧宿主/降级）→ 退回纯轮询，不崩', async () => {
  const clock = fakeClock();
  const { hooks, logs } = resumeBootHooks(clock, { getAgent: () => undefined });
  delete hooks.resumeAgent;
  startResumeOnBoot(hooks);
  clock.advance(2000); await tick();
  clock.advance(6000); await tick();
  assert.match(logs.join(' '), /timeout/, '没有 resume 能力时按原逻辑超时');
  assert.equal(hooks.cleared, 0);
});

test('F15 会话其实已经活着 → 直接用，不调 resume', async () => {
  const clock = fakeClock();
  const followed = [];
  let resumed = 0;
  const { hooks } = resumeBootHooks(clock, {
    getAgent: () => ({ followup: (m) => { followed.push(m); } }),
    resumeAgent: () => { resumed += 1; return Promise.resolve(undefined); },
  });
  startResumeOnBoot(hooks);
  clock.advance(2000);
  await tick(); await tick();
  assert.equal(resumed, 0, '会话已活着就不该 resume');
  assert.equal(followed.length, 1);
});
