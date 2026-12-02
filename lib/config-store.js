// lib/config-store.js —— 配置持久层（v0.8 自绘表单的底层）。
// 背景（真机勘误）：宿主设置页不读取插件的 schemastery Config 导出（plugins.bundle.config
// 只渲染 patch 条目里已声明的 config），所以配置项由插件自绘表单 + 本模块持久化。
// 优先级：代码默认 < patch 条目 config（apply 第二参） < 配置文件（本模块读写）。
//
// v1.1：删除 delayMs。用户裁定（原话）：「防止重复就够了，delay删掉，不给用户反悔的机会，
// 并且尽可能快的重启」。派发时延改为固定的「等助手 ack（≤800ms）」——有 ack 才动手，
// 没 ack 直接报错不杀任何进程，比让用户调一个毫秒数更安全也更快。
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';

export const DEFAULTS = Object.freeze({
  allowRestart: true, confirm: true, exePath: '', platformAuth: true,
  entryPanel: true, entryFooter: true, entryHeader: true, entrySettingsRow: true,
  entryTitlebar: true,
  // v1.6.0：重启后是否替用户发一条「继续」。auto = 装了 dsh-client-auto-continue 就交给它，
  // 没装则由本插件续；always = 无论如何本插件都发；never = 都不发。
  resumeMode: 'auto', resumeText: '继续',
});

/** v1.6.0：resumeMode 的合法取值。改这个清单就是改语义。 */
export const RESUME_MODES = Object.freeze(['auto', 'always', 'never']);

/** resumeText 的长度上限：它会被当成一条用户消息发进会话，过长没有意义且浪费上下文。 */
export const RESUME_TEXT_MAX = 200;

/** 配置文件位置：随 profile 走（与 cordis.patch.yml 同目录语义）。
 *  v1.3.0 跨平台：profileDir > DSH_PROFILE_DIR > DSH_HOME/profiles/<DSH_PROFILE|desktop>
 *  > (USERPROFILE||HOME)/.dsh > null；路径为 <dir>/restart-now.config.json。
 *  为什么把 profileDir 放第一位（真机 rc.5 勘误）：宿主进程 env 里只剩
 *  ELECTRON_RUN_AS_NODE 与 DSH_CLIENT_VERSION，没有 DSH_HOME/DSH_PROFILE_DIR/USERPROFILE，
 *  旧实现因此返回 null → POST /config 落盘 500、入口开关无法保存（重启后回弹）。
 *  profileContext.dir 是宿主官方权威来源（index.js 传入 resolveProfileDir(ctx)），
 *  环境变量链与 HOME 兜底只用于拿不到 ctx 的旧调用方 / 单测。
 *  HOME 是 macOS（及 Linux）的兜底；两者并存时 USERPROFILE 优先，保证 Windows 行为不变。 */
export function resolveConfigFile(env = process.env, profileDir = '') {
  const dir = profileDir
    || (env && env.DSH_PROFILE_DIR)
    || (env && env.DSH_HOME ? join(env.DSH_HOME, 'profiles', env.DSH_PROFILE || 'desktop') : '')
    || (env && (env.USERPROFILE || env.HOME) ? join(env.USERPROFILE || env.HOME, '.dsh') : '');
  return dir ? join(dir, 'restart-now.config.json') : null;
}

/** v1.2.2：入口开关的键名（issue #1 修复后，开关值存配置层而不再存 localStorage）。
 *  v1.3.1：加 entryTitlebar（标题栏 overlay 按钮，issue #5/#6 诉求；官方出正式槽位后迁移）。 */
export const ENTRY_KEYS = Object.freeze(['entryPanel', 'entryFooter', 'entryHeader', 'entrySettingsRow', 'entryTitlebar']);

/** 只保留 9 个合法键并做类型收紧；非法值丢弃（绝不抛异常，绝不写入未知键）。
 *  v1.1：delayMs 已删除——旧配置文件里残留的该键会被静默忽略（clamp 不收未知键）。
 *  v1.2.2：hideSidebarButton 废弃，只做单向兼容映射（true → entryFooter:false）；
 *          两键并存时新键 entryFooter 优先；输出里永不出现旧键（保存一次即自然淘汰）。
 *  v1.3.1：entryTitlebar 新增。旧配置文件没写过它 → fileHasEntries() 仍为 true
 *          （其它 entry 键已表态），不触发一次性迁移，默认 true 直接生效。 */
export function clampConfig(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  if (typeof raw.allowRestart === 'boolean') out.allowRestart = raw.allowRestart;
  if (typeof raw.confirm === 'boolean') out.confirm = raw.confirm;
  if (typeof raw.exePath === 'string') out.exePath = raw.exePath.trim();
  // v1.2.1 逃生门：鉴权默认强制；关掉后退回「只做围栏」（v1.2.0 及之前的行为）
  if (typeof raw.platformAuth === 'boolean') out.platformAuth = raw.platformAuth;
  for (const key of ENTRY_KEYS) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  // 旧键兼容：仅在新键缺席时生效（不覆盖用户已经写下的 entryFooter）
  if (typeof raw.hideSidebarButton === 'boolean' && out.entryFooter === undefined) {
    out.entryFooter = !raw.hideSidebarButton;
  }
  // v1.6.0：续跑策略。非法取值丢弃（回落 DEFAULTS 的 auto）；文本超长按上限截断而不是整条丢弃。
  if (RESUME_MODES.includes(raw.resumeMode)) out.resumeMode = raw.resumeMode;
  if (typeof raw.resumeText === 'string') out.resumeText = raw.resumeText.trim().slice(0, RESUME_TEXT_MAX);
  return out;
}

/** v1.2.2：**配置文件本身**是否已经写过任何入口键——这是「要不要做一次性迁移」的唯一判据。
 *  不能拿 effectiveConfig() 判：它必然叠加 DEFAULTS 的四个 entry 键，永远为真，
 *  用它当判据会让迁移逻辑在生产里永不触发（本地单测却因为夹具直接喂裸文件而看不出问题）。
 *  旧键 hideSidebarButton 也算「用户已经表过态」，否则老配置会被迁移逻辑翻盘。 */
export function fileHasEntries(file) {
  if (!file || !existsSync(file)) return false;
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch { return false; }
  if (!raw || typeof raw !== 'object') return false;
  if (typeof raw.hideSidebarButton === 'boolean') return true;
  return ENTRY_KEYS.some((key) => typeof raw[key] === 'boolean');
}

export function loadFileConfig(file) {
  if (!file || !existsSync(file)) return {};
  try { return clampConfig(JSON.parse(readFileSync(file, 'utf8'))); } catch { return {}; }
}

export function saveFileConfig(file, patch) {
  const clamped = clampConfig(patch);
  writeFileSync(file, JSON.stringify(clamped, null, 2) + '\n');
  return clamped;
}

/** 三层合并：DEFAULTS < patch 条目 config < 文件。clamp 保证每层只含合法键。 */
export function effectiveConfig(patchConfig, file) {
  return { ...DEFAULTS, ...clampConfig(patchConfig), ...loadFileConfig(file) };
}

/** v0.17 exePath 有效性：必须是「已存在的普通文件」。
 *  背景（真机勘误）：用户在表单随手填 'c/' 也能保存成功——existsSync('c/') 为 false
 *  （Windows 下被当相对路径），但 'C:\Windows' 这类已存在的目录会骗过 existsSync，
 *  助手 spawn 一个目录必然失败且发生在杀树之后（窗口关了不回来）。isFile 双闸堵死：
 *  保存时 400 exe-path-invalid（入口一），重启前 fail-fast 500 exe-not-found（入口二，
 *  且 fail-fast 在派发助手之前，应用绝不会被误杀）。留空返回 false——空值语义是自动推导，
 *  由 resolveExe 兜底，不算「不可用」。 */
export function isUsableExePath(p) {
  if (typeof p !== 'string' || !p.trim()) return false;
  try { return statSync(resolvePath(p.trim())).isFile(); } catch { return false; }
}
