// lib/agent-tool.js —— v1.6.0：让模型自己调用重启（restart_now 工具）+ 重启后自动继续。
//
// 两件事共用一套机制：
//   ① 工具：模型可调 restart_now，参数 action/force/grace_seconds，走与 UI 完全相同的派发链路
//      （官方 dsh-doc《User actions and agent tools》的「一个操作、两个调用者」）。
//   ② 续跑：重启会杀掉调用它的那个回合，所以重启前把「该给谁发什么」写进回执；
//      新实例启动后读过回执、等会话恢复成 live agent，再 agent.followup 一条继续消息。
//
// 与 dsh-client-auto-continue 的关系（用户裁定）：装了它就用它的，没装才用我们的。
// 检测走官方 config 服务：resolveConfigByPackage('dsh-client-auto-continue') 有值 = 该插件在跑。
//
// 本模块只做决策与编排，所有副作用（派发、写盘、定时器、日志）由调用方注入，便于逐行测试。

/** 回执里承载续跑意图的键名；清掉它即代表「已消费」。 */
export const RESUME_KEY = 'resume';

/** 续跑意图的合法形状：sessionId 必须是非空字符串，text 必须是非空字符串。 */
export function normalizeResume(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!sessionId || !text) return null;
  return { sessionId, text, at: typeof raw.at === 'string' ? raw.at : '' };
}

/**
 * 检测宿主里是否跑着 dsh-client-auto-continue。
 * 走官方 config 服务的 resolveConfigByPackage；服务缺失、方法缺失、抛异常一律按「没有」处理
 * （宁可我们自己多发一条，也不要在依赖方存在时重复——所以这里的异常方向是「没有」，
 * 由 resumeMode=always/never 给用户手动纠偏）。
 */
export function detectAutoContinue(ctx, packageName = 'dsh-client-auto-continue') {
  try {
    const config = ctx && typeof ctx.get === 'function' ? ctx.get('config') : undefined;
    if (!config || typeof config.resolveConfigByPackage !== 'function') return false;
    return config.resolveConfigByPackage(packageName) !== undefined;
  } catch {
    return false;
  }
}

/**
 * 续跑决策（纯函数）：
 *   'never'  → 'none'
 *   'always' → 'self'（本插件发）
 *   'auto'   → 'peer'（装了 auto-continue，交给它）/ 'self'（没装）
 */
export function resumeDecision(resumeMode, hasPeer) {
  if (resumeMode === 'never') return 'none';
  if (resumeMode === 'always') return 'self';
  return hasPeer ? 'peer' : 'self';
}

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
 *   writeResume(resume) → void；log(message) → void
 *   resumeMode() → 'auto'|'always'|'never'；resumeText() → string
 *   hasPeer() → boolean（自动继续插件的存在判定）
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
   */
  function schedule(plan, sessionId, resumeIntent) {
    const ticket = { cancelled: false, timer: null, dispatches: 0 };
    const graceUntil = h.now() + plan.graceMs;
    const deadline = graceUntil + (Number.isFinite(h.maxWaitMs) ? h.maxWaitMs : 120000);
    const fire = () => {
      if (ticket.cancelled || ticket.dispatches > 0) return;
      ticket.dispatches += 1;
      Promise.resolve()
        .then(() => h.dispatch(plan.action, resumeIntent))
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
      + 'reopens automatically; the current turn is interrupted by design. Use it after changing host '
      + 'configuration or plugin state that only takes effect on restart, or when the app is wedged. '
      + 'When the session was interrupted by this restart, a continue message resumes it afterwards. '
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
          resume: { type: 'string' },
          graceSeconds: { type: 'number' },
        },
      },
      render: (args, value) => {
        const v = value && typeof value === 'object' ? value : {};
        if (v.ok === false) {
          return [{ type: 'text', text: `Restart not scheduled: ${v.reason || 'unknown'}` }];
        }
        const resume = v.resume === 'self' ? ' The plugin will send a continue message after it restarts.'
          : v.resume === 'peer' ? ' dsh-client-auto-continue will resume the interrupted turn.'
            : '';
        return [{
          type: 'text',
          text: `${v.action === 'close' ? 'Closing' : 'Restarting'} the app in ${v.graceSeconds}s. `
            + 'The current turn is interrupted; the app reopens automatically for a restart.' + resume,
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

      // 续跑意图：只有在「本插件自己负责续跑」且有会话身份时才写。
      // close 不写：关闭后不会自动启动，续跑无处落地（再开应用时由用户自己决定做什么）。
      const sessionId = exec && exec.agent && typeof exec.agent.id === 'string' ? exec.agent.id : '';
      const decision = resumeDecision(h.resumeMode(), h.hasPeer());
      const resumeIntent = decision === 'self' && sessionId && plan.action === 'restart'
        ? { sessionId, text: h.resumeText(), at: new Date(h.now()).toISOString() }
        : null;

      const ticket = schedule(plan, sessionId, resumeIntent);
      h.lastTicket = ticket;
      return {
        ok: true,
        status: 'scheduled',
        action: plan.action,
        resume: decision,
        graceSeconds: Math.round(plan.graceMs / 1000),
      };
    },
  };
}

/**
 * 新实例启动后的续跑：读回执里的 resume 意图，等会话恢复成 live agent，再 followup。
 * 返回 { state } 说明结果，供调用方记日志与测试断言：
 *   'no-marker' | 'peer' | 'never' | 'no-agent-service' | 'sent' | 'timeout' | 'followup-failed'
 * hooks：readResume() → resume|null；clearResume() → void；hasPeer() → boolean；resumeMode() → string
 *   getAgent(sessionId) → agent|undefined；setTimeout/clearTimeout；now()；log()
 *   createMessage(text) → message|undefined（依赖缺失时返回 undefined，视为放弃）
 */
export function startResumeOnBoot(hooks = {}) {
  const resume = hooks.readResume();
  if (!resume) return { state: 'no-marker' };
  const decision = resumeDecision(hooks.resumeMode(), hooks.hasPeer());
  if (decision === 'peer') {
    // 交给 auto-continue：我们只清标记，绝不双发。
    hooks.clearResume();
    return { state: 'peer' };
  }
  if (decision === 'none') {
    hooks.clearResume();
    return { state: 'never' };
  }

  const interval = Number.isFinite(hooks.pollMs) ? hooks.pollMs : 2000;
  const budget = Number.isFinite(hooks.budgetMs) ? hooks.budgetMs : 60000;
  const deadline = hooks.now() + budget;
  const state = { settled: false, timer: null };
  // v1.6.1：主动冷恢复只尝试一次。resume 失败（会话不存在/文件损坏/被占用）时
  // 不无限重试——记日志并保留标记，下次启动还有机会。
  let resumeAttempted = false;

  const finish = (result) => {
    if (state.settled) return;
    state.settled = true;
    if (state.timer) hooks.clearTimeout(state.timer);
    hooks.log(`resume-on-boot: ${result}`);
  };

  /** 把一条消息送进 agent；成功则消费标记并结话。 */
  const deliver = (agent) => {
    if (typeof agent.followup !== 'function') { finish('no-agent-service'); return; }
    // createMessage 允许是 async（@deepseek-ai/dsh-llm 用动态 import 解析，拿不到就返回 undefined）。
    Promise.resolve()
      .then(() => hooks.createMessage(resume.text))
      .then((message) => {
        if (state.settled) return;
        if (!message) { finish('no-agent-service'); return; }
        try {
          agent.followup(message);
        } catch (error) {
          hooks.log(`resume-on-boot followup failed: ${String(error?.message ?? error)}`);
          finish('followup-failed');
          return;
        }
        hooks.clearResume();
        finish('sent');
      })
      .catch((error) => {
        hooks.log(`resume-on-boot message build failed: ${String(error?.message ?? error)}`);
        finish('followup-failed');
      });
  };

  /** 排下一次检查；定时器一律 unref，绝不让等待吊住宿主。 */
  const scheduleNext = () => {
    if (state.settled) return;
    state.timer = hooks.setTimeout(tick, interval);
    try { if (state.timer && typeof state.timer.unref === 'function') state.timer.unref(); } catch { /* 忽略 */ }
  };

  const tick = () => {
    if (state.settled) return;
    const agent = hooks.getAgent(resume.sessionId);
    if (agent === undefined) {
      // v1.6.1：会话没被自动打开时，主动冷恢复（agents.resume）把它拉起来——
      // 这是「重启后必定继续」与「只在被打断时续跑」的分水岭。
      if (!resumeAttempted && typeof hooks.resumeAgent === 'function') {
        resumeAttempted = true;
        Promise.resolve()
          .then(() => hooks.resumeAgent(resume.sessionId))
          .then((handle) => {
            if (state.settled) return;
            const revived = handle && handle.agent ? handle.agent : handle;
            if (!revived) {
              hooks.log('resume-on-boot: resume returned no agent');
              // 不结话：交给后续轮询（可能别处已把它打开）
              scheduleNext();
              return;
            }
            deliver(revived);
          })
          .catch((error) => {
            if (state.settled) return;
            hooks.log(`resume-on-boot resume failed: ${String(error?.message ?? error)}`);
            // resume 失败不立刻放弃：会话可能稍后被用户打开，继续轮询到预算耗尽。
            scheduleNext();
          });
        return;
      }
      if (hooks.now() >= deadline) { finish('timeout'); return; }
      scheduleNext();
      return;
    }
    deliver(agent);
  };

  // 首次检查延后一拍：新实例刚起来时会话还没恢复，立刻查必然是空。
  state.timer = hooks.setTimeout(tick, interval);
  try { if (state.timer && typeof state.timer.unref === 'function') state.timer.unref(); } catch { /* 忽略 */ }
  return { state: 'waiting' };
}
