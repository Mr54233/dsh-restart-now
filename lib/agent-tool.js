// lib/agent-tool.js —— 让模型自己调用重启（restart_now 工具）。
// 工具参数 action/force/grace_seconds，走与 UI 完全相同的派发链路
// （官方 dsh-doc《User actions and agent tools》的「一个操作、两个调用者」）。
// 重启后不做任何自动继续（2026-12-02 用户裁定）：正常完成或被打断都不发消息。
//
// 本模块只做决策与编排，所有副作用（派发、写盘、定时器、日志）由调用方注入，便于逐行测试。

/** 把工具参数收成一次派发计划；非法取值返回 { error }，绝不猜。 */
export function planDispatch(args, limits = {}) {
  const input = args && typeof args === 'object' ? args : {};
  const maxGrace = Number.isFinite(limits.maxGrace) ? limits.maxGrace : 120;
  if (input.action !== undefined && input.action !== 'restart' && input.action !== 'close') {
    return { error: 'invalid-action' };
  }
  if (input.force !== undefined && typeof input.force !== 'boolean') return { error: 'invalid-force' };
  let grace = 5;
  if (input.grace_seconds !== undefined) {
    if (typeof input.grace_seconds !== 'number' || !Number.isFinite(input.grace_seconds)) {
      return { error: 'invalid-grace' };
    }
    grace = Math.min(maxGrace, Math.max(0, Math.round(input.grace_seconds)));
  }
  return {
    action: input.action === 'close' ? 'close' : 'restart',
    force: input.force === true,
    graceMs: grace * 1000,
  };
}

/**
 * 构造 restart_now 的 ToolDefinition。
 * hooks（全部必需，测试逐项注入）：
 *   effectiveConfig() → 生效配置；environment() → 'desktop'|其它；supportedPlatform() → boolean
 *   closeSupported() → boolean；inspectTasks() → { active, tasks, jobs }
 *   profileDir() → string；now() → number ms
 *   setTimeout(fn, ms) → handle；clearTimeout(handle)
 *   dispatch(action) → Promise<{ ok, status, reason? }>
 *   log(message) → void
 */
export function createRestartTool(hooks) {
  const h = hooks;
  const has = (name) => typeof h[name] === 'function';

  /** 定时器统一 unref：绝不让这个等待把宿主进程吊住。 */
  function arm(ticket, fn, ms) {
    ticket.timer = h.setTimeout(fn, ms);
    try { if (ticket.timer && typeof ticket.timer.unref === 'function') ticket.timer.unref(); } catch { /* 忽略 */ }
  }

  /**
   * 两段等待后派发一次（每个工具调用只调度一次）：
   *   ① 等到 grace_seconds —— 给工具结果与会话落盘留时间；
   *   ② 再等本回合退出 running（最多 maxWaitMs）—— 回合还在跑时杀进程，等于把这次
   *      工具调用的结果一起截掉。拿不到回合信号时（测试/降级）视为已空闲。
   * 重启后不做任何自动继续（2026-12-02 用户裁定）：正常完成或被打断都不发消息。
   */
  function schedule(plan, sessionId) {
    const ticket = { cancelled: false, timer: null, dispatches: 0 };
    const graceUntil = h.now() + plan.graceMs;
    const deadline = graceUntil + (Number.isFinite(h.maxWaitMs) ? h.maxWaitMs : 120000);
    const fire = () => {
      if (ticket.cancelled || ticket.dispatches > 0) return;
      ticket.dispatches += 1;
      Promise.resolve()
        .then(() => h.dispatch(plan.action))
        .then((result) => {
          if (result && result.ok === false) {
            h.log(`agent restart dispatch refused: ${result.reason || result.status}`);
          }
        })
        .catch((error) => h.log(`agent restart dispatch failed: ${String(error?.message ?? error)}`));
    };
    const step = () => {
      if (ticket.cancelled || ticket.dispatches > 0) return;
      const now = h.now();
      if (now < graceUntil) { arm(ticket, step, Math.min(500, graceUntil - now)); return; }
      if (now >= deadline) { fire(); return; }
      if (!has('roundIdle') || h.roundIdle(sessionId) !== false) { fire(); return; }
      // 间隔收敛到 deadline：按固定 500ms 排下一次会跨过截止点，让「超时强制派发」
      // 实际最多晚 500ms 才发生（E7 用例钉住这个边界）。
      arm(ticket, step, Math.min(500, Math.max(0, deadline - now)));
    };
    step();
    return ticket;
  }

  return {
    name: 'restart_now',
    description:
      'Restart or close the DeepSeek Harness desktop application. The app stops and (for restart) '
      + 'reopens automatically. The current turn may be interrupted. Use it after changing host '
      + 'configuration or plugin state that only takes effect on restart, or when the app is wedged. '

      + 'Prefer the plain call while idle; pass force only when running tasks must be dropped.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['restart', 'close'],
          description: 'restart (default) relaunches the app; close only exits and never relaunches.',
        },
        force: {
          type: 'boolean',
          description: 'Proceed while tasks or background jobs are running. Default false, which refuses.',
        },
        grace_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: 120,
          description: 'Delay before stopping, so the tool result and session log settle. Default 5.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          action: { type: 'string' },
          reason: { type: 'string' },
          graceSeconds: { type: 'number' },
        },
      },
      render: (args, value) => {
        const v = value && typeof value === 'object' ? value : {};
        if (v.ok === false) {
          return [{ type: 'text', text: `Restart not scheduled: ${v.reason || 'unknown'}` }];
        }
        return [{
          type: 'text',
          text: `${v.action === 'close' ? 'Closing' : 'Restarting'} the app in ${v.graceSeconds}s. `
            + 'The current turn may be interrupted; the app reopens automatically only for a restart.',
        }];
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const plan = planDispatch(args);
      if (plan.error) return { ok: false, status: 'rejected', reason: plan.error };

      const cfg = h.effectiveConfig();
      if (cfg.allowRestart === false) return { ok: false, status: 'rejected', reason: 'disabled' };
      if (h.environment() !== 'desktop') return { ok: false, status: 'rejected', reason: 'non-desktop' };
      if (!h.supportedPlatform()) return { ok: false, status: 'rejected', reason: 'unsupported-platform' };
      if (plan.action === 'close' && h.closeSupported() === false) {
        return { ok: false, status: 'rejected', reason: 'close-unsupported' };
      }

      const busy = h.inspectTasks();
      if (busy && busy.active && !plan.force) {
        return {
          ok: false,
          status: 'rejected',
          reason: `busy: ${busy.tasks || 0} task(s), ${busy.jobs || 0} job(s); pass force to stop anyway`,
        };
      }

      const sessionId = exec && exec.agent && typeof exec.agent.id === 'string' ? exec.agent.id : '';
      const ticket = schedule(plan, sessionId);
      h.lastTicket = ticket;
      return {
        ok: true,
        status: 'scheduled',
        action: plan.action,
        graceSeconds: Math.round(plan.graceMs / 1000),
      };
    },
  };
}
