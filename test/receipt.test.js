// test/receipt.test.js —— v1.1 重启回执（上一次重启的结果，下次挂载时展示）
//
// 为什么要这个文件：重启会把界面连同会话一起打断，用户回来后无从判断「刚才是重启成功了，
// 还是我自己误触/崩溃了」。回执由宿主在派发前写「开始」段、助手在拉起后补「完成」段
// （或写 failed 段），完全依赖硬盘上的一个 json —— 损坏绝不能影响任何流程。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RECEIPT_FILE, beginReceipt, clearResume, failReceipt, readReceipt, readResume,
  receiptPath, summarizeReceipt, writeReceipt,
} from '../lib/receipt.js';

const NOW = Date.parse('2026-10-22T08:00:00.000Z');

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'dsrn-receipt-'));
}

test('U19a receiptPath：profile 目录 + 固定文件名；无目录返回空串', () => {
  assert.equal(receiptPath('D:\\p'), join('D:\\p', RECEIPT_FILE));
  assert.equal(RECEIPT_FILE, 'restart-now.last.json');
  assert.equal(receiptPath(''), '');
});

test('U19b beginReceipt：派发前写「开始」段（含 host/main pid 与时间）', () => {
  const dir = tmpDir();
  try {
    const written = beginReceipt(dir, { stamp: 'S1', hostPid: 111, mainPid: 222, now: NOW });
    assert.equal(written.at, new Date(NOW).toISOString());
    assert.equal(written.atMs, NOW);
    assert.equal(written.hostPid, 111);
    assert.equal(written.mainPid, 222);
    // 覆盖上一次结果：先写一个成功的旧回执，再 begin 必须清掉 respawnedAt
    writeReceipt(dir, { at: 'old', respawnedAt: 'x', downtimeMs: 9999 });
    beginReceipt(dir, { stamp: 'S2', hostPid: 333, mainPid: 444, now: NOW });
    const after = readReceipt(dir);
    assert.equal(after.stamp, 'S2');
    assert.equal(after.respawnedAt, undefined, '新一次重启开始后旧结果必须失效');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('U19c readReceipt：缺失 / 损坏 / 非对象一律 null，绝不抛', () => {
  const dir = tmpDir();
  try {
    assert.equal(readReceipt(dir), null, '文件缺失');
    writeFileSync(receiptPath(dir), '{ not json');
    assert.equal(readReceipt(dir), null, '损坏内容');
    writeFileSync(receiptPath(dir), '"just a string"');
    assert.equal(readReceipt(dir), null, '非对象');
    assert.equal(readReceipt(''), null, '无目录');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('U19d summarizeReceipt：成功 → status ok 且带停机时长', () => {
  const summary = summarizeReceipt({
    at: new Date(NOW).toISOString(), atMs: NOW, hostPid: 111, respawnedAt: 'x', downtimeMs: 8300, newPid: 555,
  }, NOW + 60_000);
  assert.equal(summary.status, 'ok');
  assert.equal(summary.downtimeMs, 8300);
  assert.equal(summary.newPid, 555);
  assert.equal(summary.ageMs, 60_000);
});

test('回执保留监听观测并区分无结果，不将探测作为启动成功的证明', () => {
  for (const verdict of ['ok', 'serving', 'timeout', 'unsupported']) {
    const summary = summarizeReceipt({ respawnedAt: 'x', webListen: { verdict } });
    assert.equal(summary.status, 'ok');
    assert.deepEqual(summary.webListen, { verdict });
  }
  assert.equal(summarizeReceipt({ respawnedAt: 'x' }).webListen, undefined);
  assert.equal(summarizeReceipt({ respawnedAt: 'x', webListen: { verdict: 'invalid' } }).webListen, undefined);
});

test('仅关闭回执区分已关闭与失败', () => {
  assert.equal(summarizeReceipt({ action: 'close', closedAt: 'now' }).status, 'closed');
  assert.equal(summarizeReceipt({ action: 'close', closedAt: 'now', failed: { reason: 'x' } }).status, 'failed');
  assert.equal(summarizeReceipt({ action: 'close' }).status, 'unconfirmed');
});

test('U19e summarizeReceipt：失败 → status failed 且带原因（助手拉起失败）', () => {
  const summary = summarizeReceipt({
    at: new Date(NOW).toISOString(), atMs: NOW,
    failed: { at: 'x', reason: 'respawn-failed', detail: 'exited within 2500ms' },
  }, NOW + 1000);
  assert.equal(summary.status, 'failed');
  assert.equal(summary.reason, 'respawn-failed');
  assert.equal(summary.detail, 'exited within 2500ms');
});

test('U19f summarizeReceipt：派发后没有任何结论 → unconfirmed（区别于 failed）', () => {
  const summary = summarizeReceipt({ at: new Date(NOW).toISOString(), atMs: NOW, hostPid: 111 }, NOW + 1000);
  assert.equal(summary.status, 'unconfirmed');
  assert.equal(summarizeReceipt(null).status, 'none');
  assert.equal(summarizeReceipt({}).status, 'unconfirmed', '空对象也算「有记录但无结论」');
});

test('U19g failReceipt：保留 begin 段，追加 failed 段（助手写盘路径）', () => {
  const dir = tmpDir();
  try {
    beginReceipt(dir, { stamp: 'S1', hostPid: 111, mainPid: 222, now: NOW });
    failReceipt(dir, { at: 'later', reason: 'respawn-failed' });
    const after = readReceipt(dir);
    assert.equal(after.hostPid, 111, 'begin 段保留');
    assert.equal(after.failed.reason, 'respawn-failed');
    assert.ok(existsSync(receiptPath(dir)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('U19h writeReceipt：写入失败静默返回 false（回执只是体验增强，绝不影响重启）', () => {
  const ok = writeReceipt('D:\\p', { a: 1 }, { writeFile: () => { throw new Error('EACCES'); } });
  assert.equal(ok, false);
  assert.equal(writeReceipt('', { a: 1 }), false, '无目录不写');
});

// —— v1.6.0：续跑意图的读写（回执是唯一跨重启通道）——

test('U19j readResume / clearResume：读不清、清幂等、坏回执不抛', () => {
  const dir = tmpDir();
  try {
    // 无回执 / 回执没有该键 → null / false，且不写盘
    assert.equal(readResume(dir), null, '无回执');
    assert.equal(clearResume(dir), false);
    const file = receiptPath(dir);

    // 写入意图后：read 能拿到，且**不消费**（再读仍在）——新实例可能多次启动
    beginReceipt(dir, { stamp: 'S1', hostPid: 1, mainPid: 2, now: NOW });
    const withResume = { ...readReceipt(dir), resume: { sessionId: 's1', text: '继续', at: 't' } };
    writeReceipt(dir, withResume);
    assert.equal(readResume(dir).sessionId, 's1');
    assert.equal(readResume(dir).sessionId, 's1', '读两次都应拿到（clearResume 才消费）');

    // clear 摘掉键，但保留回执其余字段
    assert.equal(clearResume(dir), true);
    const after = readReceipt(dir);
    assert.equal('resume' in after, false, 'resume 键必须被摘掉');
    assert.equal(after.stamp, 'S1', '其余字段原样保留（上次重启展示还要用）');
    assert.equal(readResume(dir), null);
    assert.equal(clearResume(dir), false, '再清一次是幂等的 false');

    // 损坏的回执：JSON 坏掉 → readReceipt 返回 null → 两个函数都不抛
    writeFileSync(file, '{not json');
    assert.equal(readResume(dir), null);
    assert.equal(clearResume(dir), false);

    // resume 键存在但不是对象 → readResume 归 null（形状由 agent-tool.normalizeResume 兜底）
    writeReceipt(dir, { at: 'x', resume: 'oops' });
    assert.equal(readResume(dir), null);
    assert.equal(clearResume(dir), true, '非法形状也要能被清掉，否则永远消费不掉');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// —— v1.5.0 分段耗时：助手把 T0–T4 阶段耗时随回执落盘，展示层按段渲染 ——

test('U19i summarizeReceipt 透传分段耗时：成功/仅关闭带合法 stages，老回执不冒键', () => {
  // 成功回执：六段全量透传（含 webListen 观测段）
  const ok = summarizeReceipt({
    at: new Date(NOW).toISOString(), atMs: NOW, hostPid: 111,
    respawnedAt: 'x', newPid: 4242, downtimeMs: 9000,
    stages: { prepMs: 900, stopMainMs: 400, hostExitMs: 3100, relaunchMs: 3000, totalMs: 7400, webListenMs: 1800 },
  }, NOW + 1000);
  assert.equal(ok.status, 'ok');
  assert.deepEqual(ok.stages, { prepMs: 900, stopMainMs: 400, hostExitMs: 3100, relaunchMs: 3000, totalMs: 7400, webListenMs: 1800 });

  // 仅关闭回执：停机三段（无 relaunch/webListen 段），小数四舍五入成整数 ms
  const closed = summarizeReceipt({
    action: 'close', closedAt: 't', at: new Date(NOW).toISOString(), atMs: NOW, hostPid: 1,
    stages: { prepMs: 900.4, stopMainMs: 400, hostExitMs: 3100, totalMs: 4400 },
  }, NOW);
  assert.equal(closed.status, 'closed');
  assert.deepEqual(closed.stages, { prepMs: 900, stopMainMs: 400, hostExitMs: 3100, totalMs: 4400 });

  // 非法段丢弃，合法段保留
  const partial = summarizeReceipt({ respawnedAt: 'x', atMs: NOW, hostPid: 1, stages: { prepMs: 12, relaunchMs: 'x', totalMs: -1 } }, NOW);
  assert.deepEqual(partial.stages, { prepMs: 12 }, '非法段须丢弃（非有限数/负数），合法段保留');

  // 老回执（v1.4.x 无 stages）/ stages 全非法 → 不含 stages 键（面板不渲染明细行）
  const legacy = summarizeReceipt({ respawnedAt: 'x', atMs: NOW, hostPid: 1, downtimeMs: 9000 }, NOW);
  assert.equal('stages' in legacy, false, '老回执不得冒出 stages 键');
  const junk = summarizeReceipt({ respawnedAt: 'x', atMs: NOW, hostPid: 1, stages: { prepMs: 'x' } }, NOW);
  assert.equal('stages' in junk, false, '全非法 stages 也不含该键');

  const nulls = summarizeReceipt({ respawnedAt: 'x', stages: { prepMs: null, stopMainMs: '', hostExitMs: false } });
  assert.equal('stages' in nulls, false, 'null、空串及布尔值不得被当作零耗时');

  // 失败回执不带 stages（分段耗时只在成功/仅关闭回执里有）
  const failed = summarizeReceipt({ failed: { reason: 'respawn-failed' }, atMs: NOW, hostPid: 1, stages: { totalMs: 1 } }, NOW);
  assert.equal(failed.status, 'failed');
  assert.equal('stages' in failed, false);
});
