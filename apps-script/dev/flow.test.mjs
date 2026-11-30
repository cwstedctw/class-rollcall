/**
 * 課堂點名網頁：整條流程驗收（洄瀾寫，立霧與秀姑巒不得修改）
 * 對象：Code.gs 透過 dev/gasfake.mjs 假環境跑出來的行為；判準＝內容規格.md 第 5、9 節。
 * 只用假環境的公開介面（makeGas／seed／as／call／page／sheet／setNow／advance／setLockAvailable／props／logs）。
 * 第七輪（2026-11-24，規格 5.6「不再結束點名」）：拿掉 closeSession／extendSession、不補 0；
 * 原本「結束」的測試改成「過了台北 24:00 被收起來」（collect）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { makeGas, mail, TEACHER } from './gasfake.mjs';
import { seed } from './seed.mjs';

const NOW = Date.UTC(2026, 10, 18, 2, 0, 0);   // 台北 2026-11-18 10:00:00
const TODAY = '2026-11-18';
const MIDNIGHT = Date.UTC(2026, 10, 18, 16, 0, 0);   // 台北 2026-11-19 00:00:00＝今天這一場過期的那一刻
const DAY = 86_400_000;
const SERVICE_URL = 'http://127.0.0.1:8918/';
const TEACHER_FUNCTIONS = [
  'teacherBoot', 'saveGradeFolder', 'startSession', 'teacherTick',
  'sessionRoster', 'teacherMark', 'applyTopUp', 'createDemoBook', 'setup', 'clearTestSessions',
  'syncLive', 'extendSession', 'closeSession',
];

function fresh() {
  const gas = makeGas({ nowMs: NOW, serviceUrl: SERVICE_URL });
  const seeded = seed(gas);
  const grade = () => gas.sheet('點名', seeded.bookId);
  const col = grade()[0].indexOf(TODAY);
  assert.equal(col, 3, '假成績簿今天那欄應該在 D 欄');
  return { gas, ...seeded, grade, col };
}

function pageResult(html) {
  const m = html.match(/<textarea id="initial-result"[^>]*>([\s\S]*?)<\/textarea>/);
  assert.ok(m, '學生頁找不到 initial-result');
  const text = m[1].replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return JSON.parse(text);
}

const scan = (gas, sid, session, code = session.code) =>
  pageResult(gas.as(mail(sid)).page({ s: session.id, k: code }));
const start = (gas, bookId, opts = { rotateSec: 20, lateAfterMin: 0 }) =>
  gas.as(TEACHER).call('startSession', bookId, opts);
// 把時鐘撥到這一場那天的台北 24:00 之後，讓老師頁的輪詢把它收起來（規格 5.6 第 5 點）。
const collect = (gas, session) => {
  gas.setNow(Math.max(gas.now(), session.closesAtMs + 60_000));
  return gas.as(TEACHER).call('teacherTick', session.id);
};
const sync = (gas, session) => gas.as(TEACHER).call('syncLive', session.id);
const tick = (gas, session) => gas.as(TEACHER).call('teacherTick', session.id);
const mark = (gas, session, sid, present) => gas.as(TEACHER).call('teacherMark', session.id, sid, present);
const BLANKS = ['', '', '', '', '', '', '', ''];
const column = (data, col) => data.slice(1).map((row) => row[col]);
const without = (data, col) => JSON.stringify(data.map((row) => row.filter((_, i) => i !== col)));
const logRows = (gas, tab) => gas.sheet(tab).slice(1).filter((row) => row.some((cell) => cell !== '' && cell != null));

function secretsOf(gas) {
  const found = [];
  for (const value of gas.props.values()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed.secret === 'string' && parsed.secret) found.push(parsed.secret);
    } catch { /* 不是 JSON 的屬性略過 */ }
  }
  return found;
}

test('整條流程：5 人簽到、重複掃、名冊外、校外帳號、過期碼，收起來後成績簿當天欄＝5 個 1、其餘留空白', () => {
  const { gas, bookId, grade, col } = fresh();
  const before = without(grade(), col);
  const session = start(gas, bookId);

  assert.equal(session.status, 'open');
  assert.match(session.code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
  assert.equal(session.qrUrl, `${SERVICE_URL}?s=${session.id}&k=${session.code}`);

  for (const sid of ['S0000001', 'S0000002', 'S0000003']) {
    const result = scan(gas, sid, session);
    assert.equal(result.kind, 'success', sid);
    assert.equal(result.sid, sid);
    assert.equal(result.time, '10:00:00');
  }

  const again = scan(gas, 'S0000001', session);
  assert.equal(again.kind, 'duplicate');
  assert.equal(again.time, '10:00:00');

  assert.equal(scan(gas, 'S9999999', session).kind, 'notInRoster');
  assert.equal(scan(gas, 'S9999999', session).kind, 'notInRoster');
  assert.equal(pageResult(gas.as('someone@gmail.com').page({ s: session.id, k: session.code })).kind, 'unauthorized');

  // 手動輸入：小寫、夾空白照樣通過
  const typed = gas.as(mail('S0000004')).call('checkInByCode', ` ${session.code.toLowerCase().slice(0, 3)} ${session.code.toLowerCase().slice(3)} `);
  assert.equal(typed.kind, 'success');

  // 過了 4 個時間窗（80 秒）之後，舊碼不收、新碼收
  gas.advance(80_000);
  assert.equal(scan(gas, 'S0000005', session).kind, 'wrong');
  const tick = gas.as(TEACHER).call('teacherTick', session.id);
  assert.notEqual(tick.code, session.code);
  assert.equal(tick.presentCount, 4);
  assert.equal(scan(gas, 'S0000005', tick).kind, 'success');

  const closed = collect(gas, session);
  assert.equal(closed.status, 'closed');
  assert.equal(closed.written, 'live');
  assert.equal(closed.presentCount, 5);
  assert.equal(closed.rosterCount, 8);

  assert.deepEqual(column(grade(), col), [1, 1, 1, 1, 1, '', '', ''], '沒簽到的人留空白，不補 0');
  column(grade(), col).slice(0, 5).forEach((value) => assert.equal(typeof value, 'number', '寫進成績簿的必須是數字'));
  assert.equal(without(grade(), col), before, '當天欄以外的格子（含合計公式、其他日期、學號姓名）一格都不能變');

  const checkins = logRows(gas, '簽到');
  assert.equal(checkins.length, 6, '5 筆出席＋1 筆不在名冊');
  assert.equal(checkins.filter((row) => row[6] === '不在名冊').length, 1);
  assert.equal(checkins.filter((row) => row[7] === '手動碼').length, 1);

  const backups = logRows(gas, '寫入備份');
  assert.equal(backups.length, 1);
  assert.equal(backups[0][6], '相符');

  assert.equal(scan(gas, 'S0000006', tick).kind, 'closed', '收起來後、也沒有別場開著：不能再簽');
  assert.deepEqual(column(grade(), col), [1, 1, 1, 1, 1, '', '', '']);

  // 重複收不會再寫一次
  collect(gas, session);
  gas.as(TEACHER).call('teacherBoot');
  assert.equal(logRows(gas, '寫入備份').length, 1);
});

test('第七輪 5.6-3：沒簽到的人格子留空白；整個流程沒有任何地方把空白寫成 0（老師取消除外）', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  for (const sid of ['S0000001', 'S0000002', 'S0000003']) scan(gas, sid, session);
  sync(gas, session);
  gas.advance(1000);
  mark(gas, session, 'S0000002', false);   // 進行中老師取消
  sync(gas, session);
  scan(gas, 'S0000004', session);
  sync(gas, session);
  scan(gas, 'S0000005', session);           // 這一位沒輪到背景同步，收起來時才寫
  collect(gas, session);
  mark(gas, session, 'S0000007', false);   // 收起來之後老師把沒來的人改成未到
  mark(gas, session, 'S0000008', true);

  const cancelled = new Set(['S0000002', 'S0000007']);
  const sids = grade().slice(1).map((row) => row[0]);
  const backups = logRows(gas, '寫入備份');
  assert.ok(backups.length >= 5, `每一次寫入都有備份（${backups.length} 筆）`);
  for (const row of backups) {
    const before = JSON.parse(row[4]);
    const after = JSON.parse(row[5]);
    before.forEach(([old], i) => {
      if ((old === '' || old == null) && after[i][0] === 0) {
        assert.ok(cancelled.has(sids[i]), `${sids[i]} 的空白被寫成 0，但老師沒有取消他`);
      }
    });
    assert.equal(row[6], '相符');
  }
  assert.deepEqual(column(grade(), col), [1, 0, 1, 1, 1, '', 0, 1]);
});

test('第七輪 5.6-4：當天欄開場前就有資料——出席者 0／空白→1、原有的 1 保留、文字不覆蓋且回報', () => {
  const { gas, bookId, grade, col } = fresh();
  const data = grade();
  data[1][col] = 1;        // S1 已是 1（這次會來）
  data[2][col] = 0;        // S2 是 0（會來）
  data[4][col] = 0;        // S4 是 0（不會來，不動）
  data[5][col] = '請假';   // S5 是文字（會來，也不能蓋掉）
  data[6][col] = 1;        // S6 是 1（不會來，不能被改成 0）
  const before = without(grade(), col);

  const session = start(gas, bookId);
  assert.equal(session.live, true, '有當天欄就即時寫入，不再要求整欄空白');
  assert.match(session.warning, /今天這欄已經有資料：簽到的人會補成 1，其他格子不動。/);
  for (const sid of ['S0000001', 'S0000002', 'S0000003', 'S0000005']) assert.equal(scan(gas, sid, session).kind, 'success');

  const synced = sync(gas, session);
  assert.equal(synced.liveError, '');
  assert.equal(synced.liveBlocked, 1, '投影頁照舊講有幾格沒寫');
  assert.deepEqual(column(grade(), col), [1, 1, 1, 0, '請假', 1, '', '']);

  const closed = collect(gas, session);
  assert.equal(closed.written, 'live');
  assert.equal(closed.upgradeCount, 0, '新場次不會出現補簽按鈕');
  assert.deepEqual(closed.mismatches, [6], '告訴老師是試算表第幾列沒寫');
  assert.match(closed.error, /1 格已經是別的內容/);
  assert.deepEqual(column(grade(), col), [1, 1, 1, 0, '請假', 1, '', '']);
  assert.equal(without(grade(), col), before);
});

test('成績簿沒有今天這一欄：照樣點名，收起來時不寫成績簿', () => {
  const { gas, bookId, grade, col } = fresh();
  grade()[0][col] = '2026-11-20';
  const beforeAll = JSON.stringify(grade());

  const session = start(gas, bookId);
  assert.match(session.warning, /沒有今天這一欄/);
  assert.equal(session.live, false);
  assert.equal(scan(gas, 'S0000001', session).kind, 'success');
  assert.equal(sync(gas, session), null);
  const closed = collect(gas, session);
  assert.equal(closed.written, 'missing');
  assert.equal(JSON.stringify(grade()), beforeAll);
  assert.equal(logRows(gas, '簽到').length, 1, '簽到紀錄照樣留著');
  assert.equal(logRows(gas, '寫入備份').length, 0);
});

test('第七輪 5.6-2／5：開到台北 24:00；過了之後 teacherBoot 收起來（written=live、不補 0、場次列更新），重複呼叫不重複寫', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  assert.equal(session.closesAtMs, MIDNIGHT, '場次開到當天台北 24:00');
  assert.equal(scan(gas, 'S0000007', session).kind, 'success');
  gas.advance(3 * 60 * 60_000);   // 三小時後照樣能簽，沒有時間限制
  const later = tick(gas, session);
  assert.equal(later.status, 'open');
  assert.equal(scan(gas, 'S0000008', later).kind, 'success');
  gas.setNow(MIDNIGHT - 1);        // 台北 23:59:59.999 還收
  const lastTick = tick(gas, session);
  assert.equal(scan(gas, 'S0000001', lastTick).kind, 'success');
  gas.setNow(MIDNIGHT);            // 00:00:00.000 起不收
  assert.equal(scan(gas, 'S0000002', lastTick).kind, 'closed');
  assert.deepEqual(column(grade(), col), BLANKS, '沒有人呼叫 syncLive，成績簿還沒動');

  gas.advance(8 * 60 * 60_000);   // 隔天早上老師打開老師頁
  const boot = gas.as(TEACHER).call('teacherBoot');
  assert.deepEqual(boot.openSessions, []);
  const view = boot.closedSessions.find((s) => s.id === session.id);
  assert.equal(view.status, 'closed');
  assert.equal(view.written, 'live');
  assert.equal(view.presentCount, 3);
  assert.deepEqual(column(grade(), col), [1, '', '', '', '', '', 1, 1], '沒簽到的人留空白，不補 0');

  const summary = logRows(gas, '場次');
  assert.equal(summary.length, 1);
  assert.equal(summary[0][8], 'closed', '場次列的狀態要更新');
  assert.equal(summary[0][10], 3, '場次列的簽到人數要更新');
  assert.equal(summary[0][11], 'live', '場次列的寫入結果要更新');
  const backups = logRows(gas, '寫入備份').length;
  assert.equal(backups, 1);

  const snapshot = JSON.stringify(gas.sheet('場次'));
  gas.as(TEACHER).call('teacherBoot');
  tick(gas, session);
  gas.as(TEACHER).call('teacherBoot');
  assert.equal(logRows(gas, '寫入備份').length, backups, '重複呼叫不重複寫成績簿');
  assert.equal(JSON.stringify(gas.sheet('場次')), snapshot, '重複呼叫不重複寫場次列');
});

test('第七輪 5.6-5：過期的場次在老師改名單時也會先收起來，再只改那一格', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  scan(gas, 'S0000001', session);
  gas.setNow(MIDNIGHT + 1);
  const marked = mark(gas, session, 'S0000002', true);
  assert.equal(marked.status, 'closed');
  assert.equal(marked.written, 'live', marked.error);
  assert.deepEqual(column(grade(), col), [1, 1, '', '', '', '', '', '']);
});

test('收起來之後老師手動改：只動那一位學生那一格', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  assert.equal(scan(gas, 'S0000001', session).kind, 'success');
  collect(gas, session);
  assert.deepEqual(column(grade(), col), [1, '', '', '', '', '', '', '']);
  const before = without(grade(), col);
  const others = () => JSON.stringify(grade().map((row, i) => (i === 1 || i === 8 ? null : row)));
  const othersBefore = others();

  const backups = logRows(gas, '寫入備份').length;
  const present = gas.as(TEACHER).call('teacherMark', session.id, 'S0000008', true);
  assert.equal(present.written, 'live');
  assert.deepEqual(column(grade(), col), [1, '', '', '', '', '', '', 1]);
  gas.as(TEACHER).call('teacherMark', session.id, 'S0000001', false);
  assert.deepEqual(column(grade(), col), [0, '', '', '', '', '', '', 1]);
  assert.equal(without(grade(), col), before);
  assert.equal(others(), othersBefore, '其他學生的列一格都沒動');
  const added = logRows(gas, '寫入備份').slice(backups);
  assert.equal(added.length, 2, '每改一位留一筆備份');
  added.forEach((row) => assert.equal(row[6], '相符', '寫完回讀'));

  const statuses = logRows(gas, '簽到').map((row) => row[6]);
  assert.deepEqual(statuses, ['準時', '老師補登', '老師取消']);
  const roster = gas.as(TEACHER).call('sessionRoster', session.id);
  assert.equal(roster.present, 1);
});

test('點名進行中老師手動補登與取消，結束時照最後一筆算', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  assert.equal(scan(gas, 'S0000001', session).kind, 'success');
  gas.advance(1000);
  gas.as(TEACHER).call('teacherMark', session.id, 'S0000002', true);
  gas.advance(1000);
  gas.as(TEACHER).call('teacherMark', session.id, 'S0000001', false);
  gas.advance(1000);
  collect(gas, session);
  assert.deepEqual(column(grade(), col), [0, 1, '', '', '', '', '', ''], '老師取消的寫 0，沒簽到的留空白');
});

test('遲到設定：超過分鐘數記「遲到」，仍算出席', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId, { rotateSec: 0, lateAfterMin: 1 });
  assert.equal(scan(gas, 'S0000001', session).status, '準時');
  gas.advance(60_001);
  const late = scan(gas, 'S0000002', session);   // rotateSec=0：整場同一個碼
  assert.equal(late.kind, 'success');
  assert.equal(late.status, '遲到');
  collect(gas, session);
  assert.deepEqual(column(grade(), col), [1, 1, '', '', '', '', '', '']);
});

test('學生身分呼叫任何老師函式都被拒，而且成績簿與紀錄不受影響', () => {
  const { gas, bookId, grade } = fresh();
  const session = start(gas, bookId);
  const beforeAll = JSON.stringify(grade());
  for (const fn of TEACHER_FUNCTIONS) {
    for (const who of [mail('S0000001'), 'someone@gmail.com', '']) {
      assert.throws(() => gas.as(who).call(fn, session.id, 'S0000002', true), undefined, `${who || '未登入'} 呼叫 ${fn}`);
    }
  }
  assert.equal(JSON.stringify(grade()), beforeAll);
  assert.equal(gas.as(TEACHER).call('teacherTick', session.id).status, 'open', '學生不能把場次關掉');
  assert.equal(gas.as('someone@gmail.com').call('checkInByCode', session.code).kind, 'unauthorized');
  // 第八輪加回 extendSession、closeSession（規格 5.7 第 8 點），上面的迴圈已驗學生與校外帳號叫不動。
  for (const fn of ['extendSession', 'closeSession']) assert.equal(typeof gas.ctx[fn], 'function', `${fn} 要在`);
});

test('回給瀏覽器的資料不含 secret；投影畫面的資料與老師頁原始碼不含學生學號姓名', () => {
  const { gas, bookId, roster } = fresh();
  const session = start(gas, bookId);
  scan(gas, 'S0000001', session);
  const secrets = secretsOf(gas);
  assert.ok(secrets.length >= 1, '假環境裡應該找得到場次的 secret');

  const projector = [
    JSON.stringify(session),
    JSON.stringify(gas.as(TEACHER).call('teacherBoot')),
    JSON.stringify(gas.as(TEACHER).call('teacherTick', session.id)),
    gas.as(TEACHER).page({}),
  ];
  const studentSide = [
    gas.as(mail('S0000002')).page({ s: session.id, k: session.code }),
    gas.as(mail('S0000003')).page({}),
    JSON.stringify(gas.as(mail('S0000004')).call('checkInByCode', 'AAAAAA')),
  ];
  const closing = JSON.stringify(collect(gas, session));
  const rosterJson = JSON.stringify(gas.as(TEACHER).call('sessionRoster', session.id));

  for (const text of [...projector, ...studentSide, closing, rosterJson]) {
    for (const secret of secrets) assert.ok(!text.includes(secret), '回應裡出現了 secret');
  }
  for (const text of [...projector, closing]) {
    for (const person of roster) {
      assert.ok(!text.includes(person.sid), `投影資料出現學號 ${person.sid}`);
      assert.ok(!text.includes(person.name), `投影資料出現姓名 ${person.name}`);
    }
  }
  assert.ok(rosterJson.includes('S0000001'), '名單（老師按了才出現）才應該有學號');
});

test('打錯碼超過 10 次就暫停受理', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId);
  const wrong = session.code === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA';
  const kinds = [];
  for (let i = 0; i < 12; i++) kinds.push(scan(gas, 'S0000001', session, wrong).kind);
  assert.deepEqual(kinds.slice(0, 10), Array(10).fill('wrong'));
  assert.equal(kinds[11], 'rateLimited');
  assert.equal(scan(gas, 'S0000001', session).kind, 'rateLimited', '暫停期間連對的碼也不收');
  assert.equal(scan(gas, 'S0000002', session).kind, 'success', '別的同學不受影響');
});

test('第二輪要求：指令碼鎖被別人佔住時學生照樣簽得進去，老師操作才需要鎖', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  gas.setLockAvailable(false);
  assert.equal(scan(gas, 'S0000001', session).kind, 'success');
  assert.equal(gas.as(mail('S0000002')).call('checkInByCode', session.code).kind, 'success');
  assert.equal(scan(gas, 'S0000001', session).kind, 'duplicate');
  gas.setNow(MIDNIGHT + 60_000);
  assert.throws(() => gas.as(TEACHER).call('teacherBoot'), undefined, '收場次要排鎖');
  gas.setLockAvailable(true);
  const closed = gas.as(TEACHER).call('teacherBoot').closedSessions.find((s) => s.id === session.id);
  assert.equal(closed.written, 'live');
  assert.deepEqual(column(grade(), col), [1, 1, '', '', '', '', '', '']);
});

test('第七輪 5.6-1：同一天同一本成績簿再按開始，回到同一場（沿用原本的設定）、不新增場次列', () => {
  const { gas, bookId } = fresh();
  const first = start(gas, bookId, { rotateSec: 20, lateAfterMin: 0 });
  scan(gas, 'S0000001', first);
  gas.advance(30 * 60_000);
  const again = start(gas, bookId, { rotateSec: 60, lateAfterMin: 5 });
  assert.equal(again.id, first.id, '回到同一場');
  assert.equal(again.rotateSec, 20, '沿用原本的 QR 秒數');
  assert.equal(again.lateAfterMin, 0, '沿用原本的遲到分鐘');
  assert.equal(again.presentCount, 1);
  assert.equal(logRows(gas, '場次').length, 1, '不新增場次列');
  assert.deepEqual(JSON.parse(gas.props.get('open_ids')), [first.id]);
  assert.equal(scan(gas, 'S0000002', again).kind, 'success');
  assert.equal(tick(gas, first).presentCount, 2);
});

test('第七輪 5.6-1：昨天開著沒收的場次，今天按開始時先收起來再開新的', () => {
  const { gas, bookId, grade, col } = fresh();
  const first = start(gas, bookId);
  scan(gas, 'S0000001', first);
  gas.setNow(NOW + DAY);   // 隔天 10:00，老師頁一直沒打開
  const second = start(gas, bookId);
  assert.notEqual(second.id, first.id);
  assert.equal(second.date, '2026-11-19');
  assert.equal(second.status, 'open');
  assert.equal(second.live, true, '隔天那一欄也找得到');
  const boot = gas.as(TEACHER).call('teacherBoot');
  assert.deepEqual(boot.openSessions.map((s) => s.id), [second.id]);
  const old = boot.closedSessions.find((s) => s.id === first.id);
  assert.equal(old.written, 'live');
  assert.deepEqual(column(grade(), col), [1, '', '', '', '', '', '', '']);
  assert.deepEqual(column(grade(), col + 1), BLANKS, '新的一場在自己那天的欄，舊的一場不碰它');
  const rows = logRows(gas, '場次');
  assert.equal(rows.length, 2);
  assert.equal(rows[0][8], 'closed');
});

// ───────── 第三輪（2026-11-18 晚，依秀姑巒唯讀複驗，洄瀾逐條回程式核對後收的五條） ─────────

test('第三輪 #1：日期表頭是日期值或前後帶空白時，開場通過、收起來時也要寫得進去', () => {
  for (const header of [new Date(Date.UTC(2026, 10, 17, 16, 0, 0)), ' 2026-11-18 ']) {
    const { gas, bookId, grade, col } = fresh();
    grade()[0][col] = header;
    const session = start(gas, bookId);
    assert.equal(session.warning, '', '開場不該警告');
    assert.equal(scan(gas, 'S0000001', session).kind, 'success');
    const closed = collect(gas, session);
    assert.equal(closed.written, 'live', `表頭 ${String(header)}：${closed.error}`);
    assert.deepEqual(column(grade(), col), [1, '', '', '', '', '', '', '']);
  }
});

// 第三輪 #2（結束時睡 2.5 秒、補收那一瞬間才落地的簽到）第七輪刪除：
// 收起來只發生在台北 24:00 之後，那時學生端已經不收這一場，而且規格 5.6 第 5 點明訂不睡 2.5 秒。

test('第三輪 #3：老師改成未到之後，學生自己再掃不算數；只有老師補登能改回來', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  assert.equal(scan(gas, 'S0000001', session).kind, 'success');
  gas.advance(1000);
  gas.as(TEACHER).call('teacherMark', session.id, 'S0000001', false);
  gas.advance(1000);

  const rescan = scan(gas, 'S0000001', session);
  assert.equal(rescan.kind, 'cancelled', '要告訴學生是老師改的，不能說「你已經簽到了」');
  const typed = gas.as(mail('S0000001')).call('checkInByCode', session.code);
  assert.equal(typed.kind, 'cancelled');

  // 快取被清掉（Google 的快取不保證留著）也不能讓學生自己掃回來
  gas.cache.clear();
  gas.advance(1000);
  scan(gas, 'S0000001', session);
  assert.equal(gas.as(TEACHER).call('sessionRoster', session.id).list.find((p) => p.sid === 'S0000001').present, false);

  gas.advance(1000);
  gas.as(TEACHER).call('teacherMark', session.id, 'S0000002', true);
  collect(gas, session);
  assert.deepEqual(column(grade(), col), [0, 1, '', '', '', '', '', '']);

  gas.advance(1000);
  gas.as(TEACHER).call('teacherMark', session.id, 'S0000001', true);
  assert.deepEqual(column(grade(), col), [1, 1, '', '', '', '', '', '']);
});

test('第三輪 #3（純邏輯）：presentSet_ 以老師的手動決定為準', () => {
  const { gas } = fresh();
  const run = (statuses) => Object.keys(JSON.parse(JSON.stringify(
    gas.ctx.presentSet_(statuses.map((status, i) => ({ sid: 'S0000001', status, timeMs: i, source: 'x' }))))));
  assert.deepEqual(run(['準時', '老師取消', '準時']), [], '取消後學生再掃：不在');
  assert.deepEqual(run(['準時', '老師取消', '遲到']), []);
  assert.deepEqual(run(['老師取消', '準時']), []);
  assert.deepEqual(run(['準時', '老師取消', '老師補登']), ['S0000001'], '老師補登可以改回來');
  assert.deepEqual(run(['老師補登', '準時']), ['S0000001']);
  assert.deepEqual(run(['老師補登', '老師取消', '準時', '老師補登', '老師取消']), []);
});

test('第三輪 #8：收起很多場之後，指令碼屬性裡的舊場次要清掉', () => {
  const { gas, bookId } = fresh();
  for (let i = 0; i < 16; i++) {
    start(gas, bookId);   // 一天一場；隔天再開會先把前一天的收起來
    gas.advance(DAY);
  }
  gas.as(TEACHER).call('teacherBoot');   // 收最後一場
  const kept = [...gas.props.keys()].filter((key) => key.startsWith('sess_'));
  assert.ok(kept.length <= 12, `留了 ${kept.length} 場，最多留最近 12 場`);
  assert.equal(gas.as(TEACHER).call('teacherBoot').closedSessions.length, kept.length);
});

test('第三輪 #9：點名紀錄試算表不見了，老師按建立紀錄表要能重建', () => {
  const { gas } = fresh();
  const oldId = gas.props.get('LOG_SHEET_ID');
  gas.books.delete(oldId);
  const rebuilt = gas.as(TEACHER).call('setup');
  assert.notEqual(rebuilt.id, oldId);
  assert.equal(gas.props.get('LOG_SHEET_ID'), rebuilt.id);
  for (const tab of ['場次', '簽到', '寫入備份']) assert.ok(gas.sheet(tab).length >= 1, tab);
});

test('第三輪收件後洄瀾補：紀錄表在垃圾桶時開場會重建；學生簽到那條路不多查一次雲端硬碟', () => {
  const { gas, bookId } = fresh();
  const drive = gas.ctx.DriveApp;
  const original = drive.getFileById;
  let lookups = 0;
  drive.getFileById = (...args) => { lookups += 1; return original.apply(drive, args); };

  const session = start(gas, bookId);
  lookups = 0;
  assert.equal(scan(gas, 'S0000001', session).kind, 'success');
  assert.equal(gas.as(mail('S0000002')).call('checkInByCode', session.code).kind, 'success');
  assert.equal(lookups, 0, '簽到路徑不該呼叫 DriveApp.getFileById');
  drive.getFileById = original;

  const oldId = gas.props.get('LOG_SHEET_ID');
  drive.getFileById(oldId).setTrashed(true);
  gas.advance(DAY);   // 隔天開場：先收昨天那一場，再發現紀錄表在垃圾桶
  const next = start(gas, bookId);
  assert.notEqual(next.id, session.id);
  assert.notEqual(gas.props.get('LOG_SHEET_ID'), oldId, '紀錄表在垃圾桶，開場時要換一份新的');
  assert.equal(scan(gas, 'S0000003', next).kind, 'success');
  assert.equal(logRows(gas, '簽到').length, 1, '新紀錄表只有這一筆');
});

// ───────── 第四輪（2026-11-18 晚，Ted 用手機實測：非東華帳號被 Google 擋在外面、看不到說明；結束後還看得到輸入框） ─────────

const GOOGLE_DOMAIN_URL = 'https://script.google.com/a/gms.ndhu.edu.tw/macros/s/FAKE_DEPLOY-id_1/exec';
const GOOGLE_GENERIC_URL = 'https://script.google.com/macros/s/FAKE_DEPLOY-id_1/exec';
const GOOGLE_SWITCH_URL = 'https://script.google.com/a/macros/gms.ndhu.edu.tw/s/FAKE_DEPLOY-id_1/exec';

test('第四輪：publicUrls_ 把各種 Apps Script 網址整理成「通用」與「東華網域」兩種', () => {
  const { gas } = fresh();
  const urls = (u) => JSON.parse(JSON.stringify(gas.ctx.publicUrls_(u)));
  const expected = { generic: GOOGLE_GENERIC_URL, domain: GOOGLE_SWITCH_URL };
  assert.deepEqual(urls(GOOGLE_DOMAIN_URL), expected);
  assert.deepEqual(urls(GOOGLE_SWITCH_URL), expected);
  assert.deepEqual(urls(GOOGLE_GENERIC_URL), expected);
  assert.deepEqual(urls('https://script.google.com/macros/s/ABC/dev'),
    { generic: 'https://script.google.com/macros/s/ABC/dev', domain: 'https://script.google.com/a/macros/gms.ndhu.edu.tw/s/ABC/dev' });
  assert.deepEqual(urls(SERVICE_URL), { generic: SERVICE_URL, domain: SERVICE_URL }, '不是 Apps Script 網址就原樣');
  assert.deepEqual(urls(''), { generic: '', domain: '' });
});

test('第四輪：QR 用通用網址（非東華帳號才進得了我們的說明頁），說明頁的按鈕指到東華網域網址並帶著原本的 s、k', () => {
  const gas = makeGas({ nowMs: NOW, serviceUrl: GOOGLE_DOMAIN_URL });
  const { bookId } = seed(gas);
  const session = gas.as(TEACHER).call('startSession', bookId, { rotateSec: 20, lateAfterMin: 0 });
  assert.equal(session.qrUrl, `${GOOGLE_GENERIC_URL}?s=${session.id}&k=${session.code}`);

  // 第七輪：按鈕的網址多帶 from=switch（規格 5.6 第 10 點）
  for (const who of ['someone@gmail.com', '']) {
    const blocked = pageResult(gas.as(who).page({ s: session.id, k: session.code }));
    assert.equal(blocked.kind, 'unauthorized');
    assert.equal(blocked.switchUrl, `${GOOGLE_SWITCH_URL}?s=${session.id}&k=${session.code}&from=switch`);
    const plain = pageResult(gas.as(who).page({}));
    assert.equal(plain.kind, 'unauthorized');
    assert.equal(plain.switchUrl, `${GOOGLE_SWITCH_URL}?from=switch`);
  }
  // 參數裡夾怪字元時不帶過去（不讓人拿這顆按鈕組出奇怪的網址）
  const odd = pageResult(gas.as('someone@gmail.com').page({ s: 'a b"><x', k: 'https://evil.example' }));
  assert.equal(odd.switchUrl, `${GOOGLE_SWITCH_URL}?from=switch`);
  assert.equal(logRows(gas, '簽到').length, 0, '非東華帳號一筆都不記');
  assert.equal(scan(gas, 'S0000001', session).kind, 'success', '東華帳號照常簽到');
});

test('第四輪：學生頁原始碼——非東華帳號有步驟說明與切換按鈕；點名結束的畫面不再出現輸入框', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId);
  const html = gas.as('someone@gmail.com').page({ s: session.id, k: session.code });
  assert.match(html, /id="switch-link"/);
  assert.match(html, /gms\.ndhu\.edu\.tw/);
  assert.match(html, /使用其他帳戶/);
  assert.doesNotMatch(html, /closed:\s*\{[^}]*allowManual/, '「已結束」不該再給輸入框');
  assert.match(html, /switchUrl/);
});

// ───────── 第五輪（2026-11-18 晚，Ted 貼了老師頁「已結束的點名」那四場測試：「can clean this」） ─────────

test('第五輪：清掉測試場次——只清測試用成績簿已結束的場次，真的課、還開著的場次、紀錄表都不動', () => {
  const { gas, bookId } = fresh();
  const demo = gas.as(TEACHER).call('createDemoBook');
  // 第七輪：一門課一天一場，過了當天 24:00 由老師頁收起來
  const run = (id) => {
    const s = start(gas, id);
    gas.advance(DAY);
    gas.as(TEACHER).call('teacherBoot');
    return s;
  };
  const d1 = run(demo.id);
  const d2 = run(demo.id);
  const real = run(bookId);
  const openDemo = start(gas, demo.id);

  let boot = gas.as(TEACHER).call('teacherBoot');
  assert.equal(boot.closedSessions.length, 3);
  assert.equal(boot.testSessionCount, 2);
  const rowsBefore = logRows(gas, '場次').length;

  assert.throws(() => gas.as(mail('S0000001')).call('clearTestSessions'));
  assert.equal(gas.as(TEACHER).call('clearTestSessions').removed, 2);

  boot = gas.as(TEACHER).call('teacherBoot');
  assert.deepEqual(boot.closedSessions.map((s) => s.id), [real.id], '真的課那一場要留著');
  assert.equal(boot.testSessionCount, 0);
  assert.deepEqual(boot.openSessions.map((s) => s.id), [openDemo.id], '還開著的測試場次不能清');
  for (const s of [d1, d2]) assert.ok(!gas.props.has('sess_' + s.id), '測試場次的狀態要刪掉');
  assert.ok(gas.props.has('sess_' + real.id));
  assert.equal(logRows(gas, '場次').length, rowsBefore, '紀錄表一列都不動');
  assert.equal(gas.as(TEACHER).call('clearTestSessions').removed, 0, '再按一次沒有東西可清');
});

// ───────── 第六輪（2026-11-24，Ted：「add english as bilingual version, add immediate update google sheet function, chk the performance to be more fast」） ─────────


test('第六輪 即時寫入：掃完碼、老師頁背景同步一次，成績簿那一格就是 1；沒簽到的格子一直留白', () => {
  const { gas, bookId, grade, col } = fresh();
  const before = without(grade(), col);
  const session = start(gas, bookId);
  assert.equal(session.live, true, '當天欄整欄空白，這一場要即時寫入');
  assert.equal(session.syncPending, false);
  assert.equal(tick(gas, session).syncPending, false, '沒有人簽到就沒有東西要寫');

  scan(gas, 'S0000001', session);
  scan(gas, 'S0000003', session);
  const pending = tick(gas, session);
  assert.equal(pending.syncPending, true, '有簽到還沒進成績簿，老師頁要收到旗標');
  assert.equal(pending.presentCount, 2);
  assert.deepEqual(column(grade(), col), BLANKS, '學生掃碼那條路不寫成績簿，同步之前一格都不動');

  const synced = sync(gas, session);
  assert.equal(synced.liveSynced, 2);
  assert.equal(synced.syncPending, false);
  assert.equal(synced.liveError, '');
  assert.deepEqual(column(grade(), col), [1, '', 1, '', '', '', '', ''], '寫的是數字 1，沒簽到的人維持空白');
  assert.equal(without(grade(), col), before, '當天欄以外一格都不動（含合計公式）');
  assert.equal(tick(gas, session).syncPending, false, '寫完之後旗標要放下');

  const backups = logRows(gas, '寫入備份').length;
  assert.equal(backups, 1, '每一次寫成績簿都留一筆備份');
  assert.equal(sync(gas, session).liveSynced, 2);
  assert.equal(logRows(gas, '寫入備份').length, backups, '沒有新簽到再同步，不寫也不多留備份');

  scan(gas, 'S0000005', session);
  const closed = collect(gas, session);
  assert.equal(closed.written, 'live', closed.error);
  assert.equal(closed.error, '');
  assert.equal(closed.presentCount, 3);
  assert.deepEqual(column(grade(), col), [1, '', 1, '', 1, '', '', ''], '收起來時最後一位補成 1，其他空白不補 0');
  assert.equal(without(grade(), col), before);
  logRows(gas, '寫入備份').forEach((row) => assert.equal(row[6], '相符'));
  assert.equal(sync(gas, session), null, '場次收起來後背景同步不再做事');
});

test('第六輪 即時寫入：點名進行中老師取消或補登，按鈕先回來、下一次背景同步就把那一格改好', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  scan(gas, 'S0000001', session);
  sync(gas, session);
  assert.equal(grade()[1][col], 1);

  const backups = logRows(gas, '寫入備份').length;
  const used = gas.countCalls();
  const cancelled = mark(gas, session, 'S0000001', false);
  assert.equal(used().propsWrite, 0, '進行中改一位學生不必存場次狀態');
  assert.equal(grade()[1][col], 1, '按鈕這一趟不寫成績簿（真環境實測當場寫要 5 秒），交給背景同步');
  assert.equal(logRows(gas, '寫入備份').length, backups);
  assert.equal(cancelled.presentCount, 0);
  assert.equal(cancelled.syncPending, true, '回給老師頁的資料要帶旗標，老師頁才會馬上去同步');
  assert.equal(sync(gas, session).syncPending, false);
  assert.equal(grade()[1][col], 0, '老師取消，同步後那一格變 0');
  assert.equal(scan(gas, 'S0000001', session).kind, 'cancelled');
  assert.equal(tick(gas, session).syncPending, false, '被取消的人自己再掃，不會讓成績簿又變回 1');

  assert.equal(mark(gas, session, 'S0000001', true).presentCount, 1);
  mark(gas, session, 'S0000002', true);
  sync(gas, session);
  assert.equal(grade()[1][col], 1, '老師補登改回 1');
  assert.equal(grade()[2][col], 1, '沒掃碼、老師直接補登的人也寫入');

  mark(gas, session, 'S0000003', true);
  const closed = collect(gas, session);
  assert.equal(closed.written, 'live', closed.error);
  assert.deepEqual(column(grade(), col), [1, 1, 1, '', '', '', '', ''], '還沒輪到背景同步就收起來，收的時候一樣補齊');
  mark(gas, session, 'S0000002', false);
  assert.equal(grade()[2][col], 0, '收起來之後老師再改，照舊當場只動那一格');
  assert.deepEqual(column(grade(), col), [1, 0, 1, '', '', '', '', '']);
});

test('第六輪 即時寫入：老師自己在試算表填的 1 保留；格子裡是別的內容就不覆蓋，收起來時提醒', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  scan(gas, 'S0000001', session);
  sync(gas, session);

  grade()[2][col] = 1;        // 老師看著試算表，手動幫第 2 位填 1（手機沒電）
  grade()[3][col] = '請假';   // 第 3 位那一格寫了別的字
  scan(gas, 'S0000003', session);
  const synced = sync(gas, session);
  assert.equal(synced.liveError, '', '格子裡有別的內容不是錯誤，只是不覆蓋');
  assert.equal(synced.liveBlocked, 1, '投影頁要講出有幾格沒寫進去');
  assert.equal(grade()[3][col], '請假');
  assert.equal(tick(gas, session).syncPending, false, '寫不進去的那一格不會讓老師頁一直重試');

  const closed = collect(gas, session);
  assert.equal(closed.written, 'live');
  assert.deepEqual(column(grade(), col), [1, 1, '請假', '', '', '', '', ''], '手動填的 1 保留，其他空白不補 0');
  assert.deepEqual(closed.mismatches, [4], '告訴老師是試算表第幾列');
  assert.match(closed.error, /1 格已經是別的內容/);

  // 立霧複驗 #4：結束後老師在網頁改這位學生，那一格的「請假」一樣不能被蓋掉
  const backups = logRows(gas, '寫入備份').length;
  const marked = mark(gas, session, 'S0000003', false);
  assert.equal(grade()[3][col], '請假');
  assert.equal(marked.written, 'live', '擋下這一格不該把整場標成寫入失敗');
  assert.deepEqual(marked.mismatches, [4]);
  assert.match(marked.error, /沒有覆蓋；紀錄已記下/);
  assert.equal(logRows(gas, '寫入備份').length, backups, '沒寫就不留備份');
  assert.equal(logRows(gas, '簽到').at(-1)[6], '老師取消', '老師的決定仍然記進紀錄表');
  mark(gas, session, 'S0000004', true);
  assert.equal(grade()[4][col], 1, '其他學生照常能改');
});

test('第六輪（立霧複驗 #6）：結束後老師在成績簿加了一位學生，網頁補登找得到人', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  scan(gas, 'S0000001', session);
  collect(gas, session);
  grade().push(['S0000009', '測試學生 9', '', '', '', '=SUM(C10:E10)']);
  const marked = mark(gas, session, 'S0000009', true);
  assert.equal(marked.written, 'live', marked.error);
  assert.equal(grade()[9][col], 1);
  gas.advance(11 * 60_000);
  assert.equal(gas.as(TEACHER).call('sessionRoster', session.id).total, 9, '名冊快取只留 10 分鐘，之後老師頁看得到新加的人');
});

test('第六輪 即時寫入：名冊順序被重排，下一次同步照新的列寫對人；寫入途中被改動就停手', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  scan(gas, 'S0000001', session);
  const data = grade();
  [data[1], data[2]] = [data[2], data[1]];      // 老師把前兩列對調（排序）
  sync(gas, session);
  assert.equal(grade()[1][0], 'S0000002');
  assert.equal(grade()[1][col], '', '原本第一列現在是別人，不能被寫到');
  assert.equal(grade()[2][col], 1, '1 要跟著學號走');

  // 寫入途中（備份寫完、正要寫成績簿之前）名冊又被對調：寫前複查要擋下來
  scan(gas, 'S0000004', session);
  const app = gas.ctx.SpreadsheetApp;
  const originalFlush = app.flush;
  let swapped = false;
  app.flush = () => {
    if (!swapped) {
      swapped = true;
      const rows = grade();
      [rows[4], rows[5]] = [rows[5], rows[4]];
    }
  };
  const stopped = sync(gas, session);
  app.flush = originalFlush;
  assert.match(stopped.liveError, /已停止寫入/);
  assert.match(stopped.liveError, /即時寫入已停止，簽到照常/);
  assert.equal(grade().filter((row) => row[col] === 1).length, 1, '擋下來的那次一格都沒寫');
  assert.equal(sync(gas, session), null, '停掉之後背景同步不再嘗試');
  assert.equal(tick(gas, session).syncPending, false);
  assert.equal(scan(gas, 'S0000006', session).kind, 'success', '即時寫入停了，簽到照常');

  const closed = collect(gas, session);
  assert.equal(closed.written, 'live', '收起來時重新讀一次成績簿，照最新的列寫完');
  const byId = Object.fromEntries(grade().slice(1).map((row) => [row[0], row[col]]));
  assert.deepEqual(byId, {
    S0000001: 1, S0000002: '', S0000003: '', S0000004: 1, S0000005: '', S0000006: 1, S0000007: '', S0000008: '',
  });
});

test('第七輪（洄瀾驗收補）：即時寫入停掉之後，老師重新載入老師頁就再試一次，不必等到隔天', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  scan(gas, 'S0000001', session);
  const app = gas.ctx.SpreadsheetApp;
  const originalFlush = app.flush;
  let swapped = false;
  app.flush = () => {
    if (!swapped) {
      swapped = true;
      const rows = grade();
      [rows[1], rows[2]] = [rows[2], rows[1]];   // 寫入途中，正要寫的那一列被對調：這一次要被擋下來
    }
  };
  const stopped = sync(gas, session);
  app.flush = originalFlush;
  assert.match(stopped.liveError, /重新整理這一頁會再試一次/);
  assert.equal(grade().filter((row) => row[col] === 1).length, 0, '擋下來的那次一格都沒寫');
  assert.equal(tick(gas, session).syncPending, false, '停著的時候不會一直重試');

  scan(gas, 'S0000003', session);
  const boot = gas.as(TEACHER).call('teacherBoot');
  assert.equal(boot.openSessions.length, 1, '這一場還開著，沒有被收起來');
  assert.equal(boot.openSessions[0].liveError, '');
  assert.equal(tick(gas, session).syncPending, true, '重新載入之後又會去同步');
  const synced = sync(gas, session);
  assert.equal(synced.liveError, '');
  const byId = Object.fromEntries(grade().slice(1).map((row) => [row[0], row[col]]));
  assert.equal(byId.S0000001, 1);
  assert.equal(byId.S0000003, 1);
  assert.equal(Object.values(byId).filter((value) => value === 1).length, 2, '只有簽到的兩位是 1');
  assert.equal(Object.values(byId).filter((value) => value === 0).length, 0, '沒有任何一格被寫成 0');
});

// 第六輪「當天欄開場前就有資料、或沒有當天欄，照舊不即時寫」「同一天第二場不把第一場的欄當成自己的」第七輪刪除：
// 有當天欄就即時寫入（5.6 第 4 點）、同一天再按開始回到同一場（5.6 第 1 點）。新行為的測試在上面「第七輪 5.6-1／5.6-4」。

test('第六輪 即時寫入：背景同步搶不到鎖就讓開（回 null），不卡住老師的操作', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  scan(gas, 'S0000001', session);
  gas.setLockAvailable(false);
  assert.equal(sync(gas, session), null);
  assert.deepEqual(column(grade(), col), BLANKS);
  gas.setLockAvailable(true);
  assert.equal(sync(gas, session).liveSynced, 1);
});

test('第六輪 雙語：伺服器給老師頁的訊息是「中文一行、英文一行」；紀錄試算表的備註只留中文', () => {
  const { gas, bookId, grade, col } = fresh();
  grade()[2][col] = 1;
  const session = start(gas, bookId);
  const lines = session.warning.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /已經有資料/);
  assert.match(lines[1], /^[\x20-\x7e\u2019]+$/, '第二行是英文');
  assert.throws(() => gas.as(TEACHER).call('teacherMark', session.id, 'S0000001', 'yes'),
    (err) => /請選擇出席、遲到、缺席或請假。\nChoose present, late, absent, or excused\./.test(err.message));
  assert.throws(() => gas.as(mail('S0000001')).call('teacherBoot'),
    (err) => /只有老師可以使用這項功能。\nOnly teachers can use this\./.test(err.message));
  const note = logRows(gas, '場次')[0][12];
  assert.match(note, /已經有資料/);
  assert.doesNotMatch(note, /[A-Za-z]{4,}/, '試算表備註不放英文那一行');
});

test('第六輪 雙語：學生頁與老師頁的原始碼都同時有中文與英文，英文段落標了 lang="en"', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId);
  const student = gas.as(mail('S0000001')).page({ s: session.id, k: session.code });
  const teacher = gas.as(TEACHER).page({});
  for (const [zh, en] of [['簽到成功', 'Checked in'], ['你已經簽到了', 'Already checked in'],
    ['這場點名已經結束', 'This roll call has closed'], ['請改用東華 Google 帳號', 'NDHU Google account']]) {
    assert.ok(student.includes(zh), `學生頁少了「${zh}」`);
    assert.ok(student.includes(en), `學生頁少了「${en}」`);
  }
  for (const [zh, en] of [['開始點名', 'Start roll call'], ['之前的點名', 'Earlier roll calls'],
    ['已簽到', 'Checked in'], ['成績簿即時更新', 'Gradebook live'], ['開始時間', 'Started at'],
    ['這個連結已經過期', 'This check-in link has expired']]) {
    if (zh === '這個連結已經過期') {
      assert.ok(student.includes(zh) && student.includes(en), `學生頁少了「${zh}」`);
      continue;
    }
    assert.ok(teacher.includes(zh), `老師頁少了「${zh}」`);
    assert.ok(teacher.includes(en), `老師頁少了「${en}」`);
  }
  assert.match(student, /lang="en"/);
  assert.match(teacher, /lang="en"/);
  assert.match(teacher, /syncLive/, '老師頁要會在背景呼叫 syncLive');
});

test('第六輪 效能：每個動作碰 Google 服務的次數有上限（真環境每一次都是 0.05–0.4 秒的往返）', () => {
  const { gas, bookId } = fresh();
  let used = gas.countCalls();
  gas.as(TEACHER).call('teacherBoot');
  assert.ok(used().propsRead <= 1, `老師頁開機讀屬性 ${used().propsRead} 次（原本三十幾次）`);

  const session = start(gas, bookId);
  used = gas.countCalls();
  assert.equal(scan(gas, 'S0000001', session).kind, 'success');
  let n = used();
  assert.ok(n.propsRead <= 2, `學生簽到讀屬性 ${n.propsRead} 次`);
  assert.equal(n.propsWrite, 0);
  assert.ok(n.cacheRead <= 2, `學生簽到讀快取 ${n.cacheRead} 次`);
  assert.ok(n.cacheWrite <= 1, `學生簽到寫快取 ${n.cacheWrite} 次`);
  assert.ok(n.openBook <= 1, `學生簽到開試算表 ${n.openBook} 次`);
  assert.equal(n.lock, 0, '學生簽到不排鎖');
  assert.equal(n.flush, 0, '學生簽到不強制送出');

  used = gas.countCalls();
  assert.equal(scan(gas, 'S0000001', session).kind, 'duplicate');
  n = used();
  assert.ok(n.propsRead <= 1 && n.cacheRead <= 1 && n.openBook === 0, `重複掃要更輕：${JSON.stringify(n)}`);

  used = gas.countCalls();
  tick(gas, session);
  n = used();
  assert.ok(n.propsRead <= 1, `輪詢讀屬性 ${n.propsRead} 次`);
  assert.equal(n.propsWrite + n.cacheWrite + n.lock + n.flush, 0, `輪詢只讀不寫：${JSON.stringify(n)}`);

  collect(gas, session);
  used = gas.countCalls();
  gas.as(TEACHER).call('sessionRoster', session.id);
  n = used();
  assert.ok(n.openBook <= 1, `結束後看名單只開紀錄表，不重讀成績簿（開了 ${n.openBook} 本）`);

  used = gas.countCalls();
  mark(gas, session, 'S0000002', true);
  n = used();
  assert.ok(n.propsRead <= 2, `改一位學生讀屬性 ${n.propsRead} 次`);
  assert.ok(n.propsWrite <= 3, `改一位學生寫屬性 ${n.propsWrite} 次`);
  // QA 複驗 B：結束後老師改狀態也要更新那位學生的簽到快取（重新開放沿用同一場），所以固定多寫這一次；存場次本身仍不寫快取。
  assert.equal(n.cacheWrite, 1, `改一位學生只寫那位學生的簽到快取一次：${n.cacheWrite}`);
  assert.ok(n.flush <= 4, `改一位學生強制送出 ${n.flush} 次`);
});

// ───────── 第七輪（2026-11-24，Ted：「we can remove the end of presence … i think it is no need」；規格 5.6） ─────────

test('第八輪 5.7-7：老師頁有「開放幾分鐘」「延長 2 分鐘」「結束點名」「重新開放點名」與倒數；輪詢 2 分鐘沒變化仍退到 10 秒', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  for (const want of ['開放幾分鐘', '不限（到 24:00）', '延長 2 分鐘', '結束點名', '重新開放點名',
    'extendSession', 'closeSession', 'durationMin', 'countdown']) {
    assert.ok(teacher.includes(want), `老師頁少了「${want}」`);
  }
  assert.ok(!teacher.includes('已結束的點名'), '首頁清單的標題仍是「之前的點名」');
  assert.match(teacher, /IDLE_POLL_MS = 10000/);
  assert.match(teacher, /IDLE_AFTER_MS = 2 \* 60 \* 1000/);
  assert.match(teacher, /POLL_INTERVAL_MS = 2000/);
  const boot = gas.as(TEACHER).call('teacherBoot');
  assert.deepEqual(boot.defaults, { durationMin: 10, rotateSec: 20, lateAfterMin: 0 }, '第一次用預設 10 分鐘');
});

test('第八輪 5.7-1：存著的設定——第 5 版帶分鐘數照用、第 6 版沒有分鐘數顯示 10；第 6 版老師頁沒送分鐘數當成不限；亂填的分鐘數擋下', () => {
  const { gas, bookId } = fresh();
  gas.props.set('rollcall_options', JSON.stringify({ durationMin: 5, rotateSec: 60, lateAfterMin: 3 }));
  assert.deepEqual(gas.as(TEACHER).call('teacherBoot').defaults, { durationMin: 5, rotateSec: 60, lateAfterMin: 3 });
  gas.props.set('rollcall_options', JSON.stringify({ rotateSec: 60, lateAfterMin: 3 }));
  assert.deepEqual(gas.as(TEACHER).call('teacherBoot').defaults, { durationMin: 10, rotateSec: 60, lateAfterMin: 3 });
  gas.props.set('rollcall_options', '{not json');
  assert.deepEqual(gas.as(TEACHER).call('teacherBoot').defaults, { durationMin: 10, rotateSec: 20, lateAfterMin: 0 },
    '存著的設定讀不懂，老師頁照樣載得起來');

  for (const bad of [999, -1, 2.5, '10']) {
    assert.throws(() => start(gas, bookId, { durationMin: bad, rotateSec: 20, lateAfterMin: 0 }), /1 到 180/, `durationMin=${bad}`);
  }
  assert.equal(logRows(gas, '場次').length, 0, '擋下來的沒有開場');

  const session = start(gas, bookId, { rotateSec: 0, lateAfterMin: 0 });   // 第 6 版老師頁送的樣子
  assert.equal(session.status, 'open');
  assert.equal(session.durationMin, 0);
  assert.equal(session.closesAtMs, MIDNIGHT);
  assert.deepEqual(JSON.parse(gas.props.get('rollcall_options')), { durationMin: 0, rotateSec: 0, lateAfterMin: 0 });
});

test('第七輪 5.6-7：上線前已結束的 occupied 舊場次照原樣顯示，補簽按鈕仍可用', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  scan(gas, 'S0000001', session);
  scan(gas, 'S0000002', session);
  grade()[1][col] = 0;   // 舊版結束時看到欄已有資料：不寫，標 occupied
  grade()[3][col] = 1;
  const legacy = JSON.parse(gas.props.get('sess_' + session.id));
  Object.assign(legacy, { status: 'closed', written: 'occupied', upgradeCount: 2, live: false, closesAtMs: NOW + 5 * 60_000 });
  delete legacy.liveSig;
  gas.props.set('sess_' + session.id, JSON.stringify(legacy));
  gas.props.set('open_ids', '[]');
  gas.props.set('recent_ids', JSON.stringify([session.id]));
  gas.advance(10 * 60_000);

  const view = gas.as(TEACHER).call('teacherBoot').closedSessions.find((s) => s.id === session.id);
  assert.equal(view.written, 'occupied');
  assert.equal(view.upgradeCount, 2);
  assert.deepEqual(column(grade(), col), [0, '', 1, '', '', '', '', ''], '舊場次顯示時不會被收或改寫');
  const topped = gas.as(TEACHER).call('applyTopUp', session.id);
  assert.equal(topped.written, 'topped', topped.error);
  assert.deepEqual(column(grade(), col), [1, 1, 1, '', '', '', '', '']);
});

test('第七輪 5.6-7：上線當下還開著的舊場次，照原本的 closesAtMs 過期後收起來，不補 0', () => {
  const { gas, bookId, grade, col } = fresh();
  grade()[3][col] = 1;   // 舊版判定「已有資料」、不即時寫的場次
  const session = start(gas, bookId);
  scan(gas, 'S0000001', session);
  const legacy = JSON.parse(gas.props.get('sess_' + session.id));
  Object.assign(legacy, { live: false, closesAtMs: NOW + 5 * 60_000 });
  gas.props.set('sess_' + session.id, JSON.stringify(legacy));
  gas.advance(6 * 60_000);
  assert.equal(scan(gas, 'S0000002', session).kind, 'closed', '過了原本的時間就不收');
  const view = gas.as(TEACHER).call('teacherBoot').closedSessions.find((s) => s.id === session.id);
  assert.equal(view.written, 'live', view.error);
  assert.deepEqual(column(grade(), col), [1, '', 1, '', '', '', '', '']);
  // 第八輪 5.7-6：同一天再按開始＝重新打開同一場（第七輪這裡是另開一場）。
  const again = start(gas, bookId);
  assert.equal(again.id, session.id, '同一天重新打開同一場');
  assert.equal(again.status, 'open');
  assert.equal(again.live, true, '重新打開時重新判斷，找得到當天欄就即時寫');
  assert.equal(again.durationMin, 0, '舊場次沒有分鐘數，這次也沒送：不限');
});

test('第七輪 5.6-8：舊連結——有別的開著的場次回 stale（可輸入碼、不累計打錯）；完全沒有才回 closed', () => {
  const { gas, bookId } = fresh();
  const first = start(gas, bookId);
  gas.setNow(NOW + DAY);
  const second = start(gas, bookId);   // 收起昨天那一場、開今天的
  assert.notEqual(second.id, first.id);

  const old = scan(gas, 'S0000001', first);
  assert.equal(old.kind, 'stale');
  assert.match(old.message, /這個連結是舊的/);
  assert.equal(scan(gas, 'S0000001', { id: 'no-such-session', code: 'AAAAAA' }).kind, 'stale', '不存在的場次也一樣');
  for (let i = 0; i < 12; i++) assert.equal(scan(gas, 'S0000001', first).kind, 'stale');
  assert.ok(![...gas.cache.keys()].some((key) => key.startsWith('wrong_code_')), '舊連結不累計打錯次數');
  assert.equal(gas.as(mail('S0000001')).call('checkInByCode', second.code).kind, 'success', '輸入投影幕上的 6 碼就簽到');

  const html = gas.as(mail('S0000002')).page({ s: first.id, k: first.code });
  assert.match(html, /stale:\s*\{[^}]*allowManual: true/, '學生頁的 stale 畫面要顯示輸入框');
  assert.equal(pageResult(html).kind, 'stale');

  gas.setNow(NOW + 2 * DAY);
  gas.as(TEACHER).call('teacherBoot');   // 今天那一場也收起來，現在一場都沒開
  assert.equal(scan(gas, 'S0000003', first).kind, 'closed');
  assert.equal(scan(gas, 'S0000003', second).kind, 'closed');
});

test('第七輪 5.6-10：from=switch 回來仍不是東華帳號 → switchFailed；from 是其他值當成沒帶', () => {
  const gas = makeGas({ nowMs: NOW, serviceUrl: GOOGLE_DOMAIN_URL });
  const { bookId } = seed(gas);
  const session = gas.as(TEACHER).call('startSession', bookId, { rotateSec: 20, lateAfterMin: 0 });
  for (const who of ['someone@gmail.com', '']) {
    const failed = pageResult(gas.as(who).page({ s: session.id, k: session.code, from: 'switch' }));
    assert.equal(failed.kind, 'unauthorized');
    assert.equal(failed.switchFailed, true);
    assert.equal(failed.switchUrl, `${GOOGLE_SWITCH_URL}?s=${session.id}&k=${session.code}&from=switch`, '按鈕仍在');
    assert.equal(pageResult(gas.as(who).page({ from: 'switch' })).switchFailed, true, '不帶 s、k 也一樣');
    for (const other of ['other', 'Switch', 'switch ', '']) {
      const plain = pageResult(gas.as(who).page({ s: session.id, k: session.code, from: other }));
      assert.equal(plain.kind, 'unauthorized');
      assert.equal(plain.switchFailed, undefined, `from=${JSON.stringify(other)} 要當成沒帶`);
    }
    assert.equal(pageResult(gas.as(who).page({ s: session.id, k: session.code })).switchFailed, undefined);
  }
  const ok = pageResult(gas.as(mail('S0000001')).page({ s: session.id, k: session.code, from: 'switch' }));
  assert.equal(ok.kind, 'success', '換成東華帳號回來就照常簽到');
  assert.equal(ok.switchFailed, undefined);

  const html = gas.as('someone@gmail.com').page({ s: session.id, k: session.code, from: 'switch' });
  assert.ok(html.includes('Google 交給我們的還不是東華帳號'));
  assert.ok(html.includes('請舉手，老師可以在名單直接幫你補登。也可以借同學的手機或用電腦登入學號@gms.ndhu.edu.tw，再輸入投影幕上的 6 碼。'));
  assert.match(html, /switchFailed/);
  assert.match(html, /lang="en"/);
});

test('第七輪 5.6-9：學生每一次請求記一行診斷 JSON；acct 三種值；輸出裡沒有 email、學號、姓名', () => {
  const { gas, bookId, roster } = fresh();
  const session = start(gas, bookId);
  gas.logs.length = 0;
  const ses = session.id.slice(0, 8);

  scan(gas, 'S0000001', session);                                                    // qr ndhu success
  gas.as('someone@gmail.com').page({ s: session.id, k: session.code });              // qr other
  gas.as('').page({ s: session.id, k: session.code, from: 'switch' });               // qr none switch
  gas.as('someone@gmail.com').page({});                                              // page other
  gas.as(mail('S0000002')).page({});                                                 // page ndhu manual
  gas.as(mail('S0000003')).call('checkInByCode', session.code);                      // code success
  gas.as(mail('S0000004')).call('checkInByCode', session.code === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA');  // code wrong
  gas.as('').call('checkInByCode', session.code);                                    // code none
  gas.as('someone@gmail.com').page({ s: 'a b"><x', k: 'x', from: 'evil' });          // 怪參數
  gas.as(mail('S0000005')).page({ s: 'S0000005', k: 'AAAAAA' });                     // s 被填成學號（立霧複驗）：不能記下來

  const lines = gas.logs.map((line) => JSON.parse(line)).filter((entry) => entry.ev === 'student');
  assert.equal(lines.length, 10, '每一次請求一行');
  lines.forEach((entry) => assert.deepEqual(Object.keys(entry), ['ev', 'via', 'kind', 'acct', 'from', 'ses']));
  const brief = lines.map(({ via, kind, acct, from, ses: id }) => [via, kind, acct, from, id]);
  assert.deepEqual(brief, [
    ['qr', 'success', 'ndhu', '', ses],
    ['qr', 'unauthorized', 'other', '', ses],
    ['qr', 'unauthorized', 'none', 'switch', ses],
    ['page', 'unauthorized', 'other', '', ''],
    ['page', 'manual', 'ndhu', '', ''],
    ['code', 'success', 'ndhu', '', ses],
    ['code', 'wrong', 'ndhu', '', ''],
    ['code', 'unauthorized', 'none', '', ''],
    ['qr', 'unauthorized', 'other', '', ''],
    ['qr', 'stale', 'ndhu', '', ''],
  ]);

  const all = gas.logs.join('\n');
  assert.ok(!all.includes('@'), '診斷紀錄不得有 email');
  assert.ok(!/gmail|ndhu\.edu/i.test(all));
  for (const person of roster) {
    assert.ok(!all.toUpperCase().includes(person.sid), `診斷紀錄出現學號 ${person.sid}`);
    assert.ok(!all.includes(person.name), `診斷紀錄出現姓名 ${person.name}`);
  }
  assert.ok(!all.includes(session.id), '場次 ID 只記前 8 碼');
});

test('第七輪（立霧複驗）：先前不在名冊的人，老師把他加進成績簿之後重掃就簽得進去；還是不在名冊的人不會多記一筆', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  assert.equal(scan(gas, 'S0000009', session).kind, 'notInRoster');
  assert.equal(scan(gas, 'S0000010', session).kind, 'notInRoster');
  assert.equal(scan(gas, 'S0000009', session).kind, 'notInRoster', '還沒加進名冊，重掃照舊');
  const outsiders = () => logRows(gas, '簽到').filter((row) => row[6] === '不在名冊').length;
  assert.equal(outsiders(), 2, '同場同人只記一次');

  grade().push(['S0000009', '測試學生 9', '', '', '', '=SUM(C10:E10)']);   // 老師在成績簿補上這位（加簽）
  const again = scan(gas, 'S0000009', session);
  assert.equal(again.kind, 'success', '名冊補上之後重掃要簽得進去');
  assert.equal(again.sid, 'S0000009');
  assert.equal(scan(gas, 'S0000009', session).kind, 'duplicate');
  assert.equal(scan(gas, 'S0000010', session).kind, 'notInRoster', '另一位還是不在名冊');
  assert.equal(outsiders(), 2, '重掃沒有多記一筆不在名冊');

  sync(gas, session);
  assert.equal(grade()[9][col], 1, '補上的那位寫成 1');
  assert.deepEqual(column(grade(), col).slice(0, 8), BLANKS, '其他人沒被動到');
});

test('第七輪（立霧複驗）：老師頁載入時，前面收場次把最舊的一場擠掉了，後面輪到它也不能讓整頁載不起來', () => {
  const { gas, bookId } = fresh();
  for (let i = 0; i < 13; i++) {
    start(gas, bookId);
    gas.advance(DAY);
  }
  // 現在「之前的點名」有 12 場、還有 1 場過期未收。把最舊那一場標成摘要待重寫。
  const recent = JSON.parse(gas.props.get('recent_ids'));
  assert.equal(recent.length, 12);
  const oldestId = recent[recent.length - 1];
  const oldest = JSON.parse(gas.props.get('sess_' + oldestId));
  oldest.logPending = true;
  gas.props.set('sess_' + oldestId, JSON.stringify(oldest));

  const boot = gas.as(TEACHER).call('teacherBoot');
  assert.equal(boot.openSessions.length, 0, '過期的那一場收起來了');
  assert.equal(boot.closedSessions.length, 12);
  assert.ok(!boot.closedSessions.some((view) => view.id === oldestId), '最舊的一場被擠掉');
});

test('第七輪 5.6-6／7（立霧複驗）：舊版結束的 filled、topped 場次，老師改人仍然只改那一格', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId);
  scan(gas, 'S0000001', session);
  collect(gas, session);
  const asOld = (written) => {
    const stored = JSON.parse(gas.props.get('sess_' + session.id));
    stored.written = written;
    gas.props.set('sess_' + session.id, JSON.stringify(stored));
  };
  asOld('filled');
  const before = without(grade(), col);
  assert.equal(mark(gas, session, 'S0000003', true).error, '');
  assert.deepEqual(column(grade(), col), [1, '', 1, '', '', '', '', '']);
  asOld('topped');
  mark(gas, session, 'S0000003', false);
  assert.deepEqual(column(grade(), col), [1, '', 0, '', '', '', '', ''], '老師取消寫 0，其他格子不動');
  asOld('occupied');
  mark(gas, session, 'S0000004', true);
  assert.deepEqual(column(grade(), col), [1, '', 0, '', '', '', '', ''], 'occupied 的舊場次不自動寫，照舊給補簽');
  assert.equal(without(grade(), col), before, '其他欄一格都沒動');
});

// ───────── 第八輪（2026-11-26，Ted：「presence web can not set time interval and can not stop」；規格 5.7） ─────────

const timed = (minutes, extra = {}) => ({ durationMin: minutes, rotateSec: 20, lateAfterMin: 0, ...extra });
const close = (gas, session) => gas.as(TEACHER).call('closeSession', session.id);
const extend = (gas, session, minutes = 2) => gas.as(TEACHER).call('extendSession', session.id, minutes);

test('第八輪 5.7-1／2／5：開 5 分鐘——4:59 還收、5:00 起不收；老師頁輪詢收起來時先等 2.5 秒，不補 0', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId, timed(5));
  assert.equal(session.durationMin, 5);
  assert.equal(session.closesAtMs, NOW + 5 * 60_000);
  assert.equal(scan(gas, 'S0000001', session).kind, 'success');
  gas.setNow(session.closesAtMs - 1);
  const last = tick(gas, session);
  assert.equal(last.status, 'open');
  assert.equal(scan(gas, 'S0000002', last).kind, 'success', '最後一毫秒還收');
  gas.setNow(session.closesAtMs);
  assert.equal(scan(gas, 'S0000003', last).kind, 'closed', '時間到就不收');

  const closed = tick(gas, session);
  assert.equal(closed.status, 'closed');
  assert.equal(closed.written, 'live', closed.error);
  assert.ok(gas.now() >= session.closesAtMs + 2500, '剛結束，收起來前等 2.5 秒讓晚到的簽到落地');
  assert.equal(closed.canReopen, true, '今天的場次可以重新開放');
  assert.deepEqual(column(grade(), col), [1, 1, '', '', '', '', '', ''], '沒簽到的人留空白');
  assert.equal(logRows(gas, '場次')[0][8], 'closed');
});

test('第八輪 5.7-4：老師按結束點名——學生馬上簽不到、成績簿只有出席的 1、重複按不重複寫；之後補登只改那一格', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId, timed(0));
  assert.equal(session.closesAtMs, MIDNIGHT, '不限：開到 24:00');
  scan(gas, 'S0000001', session);
  scan(gas, 'S0000004', session);
  gas.advance(3 * 60_000);
  const endedAt = gas.now();
  const closed = close(gas, session);
  assert.equal(closed.status, 'closed');
  assert.equal(closed.written, 'live', closed.error);
  assert.equal(closed.closesAtMs, endedAt, '結束時間就是按下去那一刻');
  assert.ok(gas.now() >= endedAt + 2500, '按結束之後等 2.5 秒才讀紀錄');
  assert.equal(closed.presentCount, 2);
  assert.deepEqual(column(grade(), col), [1, '', '', 1, '', '', '', '']);
  const result = scan(gas, 'S0000002', session);
  assert.equal(result.kind, 'closed', '結束之後掃不進來');
  assert.ok(!gas.as(TEACHER).call('teacherBoot').openSessions.length, '進行中的點名清單是空的');

  const backups = logRows(gas, '寫入備份').length;
  close(gas, session);
  tick(gas, session);
  assert.equal(logRows(gas, '寫入備份').length, backups, '重複按結束不重複寫');

  const before = without(grade(), col);
  mark(gas, session, 'S0000002', true);
  assert.deepEqual(column(grade(), col), [1, 1, '', 1, '', '', '', ''], '結束後補登只改那一格');
  assert.equal(without(grade(), col), before);
});

test('第八輪 5.7-3：延長 2 分鐘——有分鐘數才延長、最多到 24:00、時間已過就收起來；分鐘數要 1–180', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(5));
  const longer = extend(gas, session);
  assert.equal(longer.closesAtMs, session.closesAtMs + 2 * 60_000);
  for (const bad of [0, 181, 1.5, '2']) {
    assert.throws(() => extend(gas, session, bad), /1 到 180/, `minutes=${bad}`);
  }
  gas.setNow(longer.closesAtMs + 10_000);
  const late = extend(gas, session);
  assert.equal(late.status, 'closed', '時間過了才按延長：直接收起來');

  // 不限的場次本來就到 24:00，延長不改任何東西。
  const { gas: gas2, bookId: book2 } = fresh();
  const open = start(gas2, book2, timed(0));
  assert.equal(extend(gas2, open).closesAtMs, MIDNIGHT);

  // 23:55 開 10 分鐘，停在 24:00；延長也不會超過 24:00。
  const { gas: gas3, bookId: book3 } = fresh();
  gas3.setNow(MIDNIGHT - 5 * 60_000);
  const lateNight = start(gas3, book3, timed(10));
  assert.equal(lateNight.closesAtMs, MIDNIGHT);
  assert.equal(extend(gas3, lateNight).closesAtMs, MIDNIGHT);
});

test('第八輪 5.7-6：結束後同一天再按開始＝重新打開同一場：重新計時、用新設定、換新 secret、之前的人都還在、不新增場次列', () => {
  const { gas, bookId, grade, col } = fresh();
  const first = start(gas, bookId, timed(5));
  scan(gas, 'S0000001', first);
  mark(gas, first, 'S0000003', false);           // 老師先把一位取消
  const oldCode = first.code;
  close(gas, first);
  assert.deepEqual(column(grade(), col), [1, '', 0, '', '', '', '', '']);
  const secretsBefore = secretsOf(gas);

  gas.advance(10 * 60_000);
  const reopenAt = gas.now();
  const again = start(gas, bookId, timed(10, { rotateSec: 60 }));
  assert.equal(again.id, first.id, '同一場');
  assert.equal(again.status, 'open');
  assert.equal(again.closesAtMs, reopenAt + 10 * 60_000, '從現在起重新計時');
  assert.equal(again.durationMin, 10);
  assert.equal(again.rotateSec, 60, '用這次表單的 QR 秒數');
  assert.equal(again.openedAtMs, first.openedAtMs, '開場時間不變');
  assert.equal(again.presentCount, 1, '之前簽到的人還在');
  assert.equal(again.written, '');
  assert.ok(!again.warning.includes('已經有資料'), '不出「今天這欄已經有資料」：那是這一場剛寫的');
  assert.equal(logRows(gas, '場次').length, 1, '不新增場次列');
  assert.equal(logRows(gas, '場次')[0][8], 'open', '場次列改回開著');
  assert.deepEqual(JSON.parse(gas.props.get('open_ids')), [first.id]);
  assert.ok(!JSON.parse(gas.props.get('recent_ids') || '[]').includes(first.id), '從「之前的點名」搬走');
  const secretsAfter = secretsOf(gas);
  assert.ok(!secretsAfter.some((s) => secretsBefore.includes(s)), '換了一把新的 secret');
  assert.ok(!JSON.stringify(again).includes(secretsAfter[0]), '回給瀏覽器的資料仍不含 secret');

  assert.equal(scan(gas, 'S0000002', again, oldCode).kind, 'wrong', '拍下來的舊碼不能用');
  assert.equal(scan(gas, 'S0000002', again).kind, 'success');
  assert.equal(scan(gas, 'S0000001', again).kind, 'duplicate', '之前簽過的人重掃是「已經簽到」');
  assert.equal(scan(gas, 'S0000003', again).kind, 'cancelled', '老師取消的決定還在');
  sync(gas, again);
  assert.deepEqual(column(grade(), col), [1, 1, 0, '', '', '', '', ''], '重新打開後照樣即時寫');

  const closedAgain = close(gas, again);
  assert.equal(closedAgain.written, 'live', closedAgain.error);
  assert.equal(closedAgain.presentCount, 2);
  assert.deepEqual(column(grade(), col), [1, 1, 0, '', '', '', '', '']);
});

test('第八輪 5.7-6：時間到了但老師頁沒開著，同一天再按開始——先收起來再重新打開同一場；還開著的照舊回到原場、設定不變', () => {
  const { gas, bookId, grade, col } = fresh();
  const first = start(gas, bookId, timed(5));
  scan(gas, 'S0000005', first);
  const still = start(gas, bookId, timed(30, { rotateSec: 60 }));
  assert.equal(still.id, first.id);
  assert.equal(still.closesAtMs, first.closesAtMs, '還開著：設定不變');
  assert.equal(still.rotateSec, 20);

  gas.advance(20 * 60_000);                       // 老師頁一直沒開，時間早就到了
  const again = start(gas, bookId, timed(15));
  assert.equal(again.id, first.id);
  assert.equal(again.status, 'open');
  assert.equal(again.closesAtMs, gas.now() + 15 * 60_000);
  assert.deepEqual(column(grade(), col), ['', '', '', '', 1, '', '', ''], '收起來的那一刻已把出席的寫進去');
  assert.equal(logRows(gas, '場次').length, 1);
});

test('第八輪 5.7-6：隔天，昨天收起來的場次不能重新開放；今天按開始另開新的一場', () => {
  const { gas, bookId } = fresh();
  const first = start(gas, bookId, timed(5));
  close(gas, first);
  gas.setNow(NOW + DAY);
  const boot = gas.as(TEACHER).call('teacherBoot');
  assert.equal(boot.closedSessions.find((s) => s.id === first.id).canReopen, false);
  const today = start(gas, bookId, timed(5));
  assert.notEqual(today.id, first.id);
  assert.equal(today.date, '2026-11-19');
  assert.equal(logRows(gas, '場次').length, 2);
});

test('第八輪（洄瀾預覽時抓到）：老師頁呼叫的伺服器函式，本機預覽伺服器都要開放；老師頁沒用到的不開', async () => {
  const { readFileSync } = await import('node:fs');
  const serve = readFileSync(new URL('./serve.mjs', import.meta.url), 'utf8');
  const listed = new Set([...serve.match(/const rpcFunctions = new Set\(\[([\s\S]*?)\]\)/)[1].matchAll(/'(\w+)'/g)].map((m) => m[1]));
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  const called = new Set([...teacher.matchAll(/rpc\('(\w+)'/g)].map((m) => m[1]));
  for (const fn of called) assert.ok(listed.has(fn), `老師頁會呼叫 ${fn}，預覽伺服器沒開放`);
  for (const fn of ['extendSession', 'closeSession']) assert.ok(called.has(fn), `老師頁要會呼叫 ${fn}`);
});

// ───────── 第八輪 立霧唯讀複驗（2026-11-26）收的三處 ─────────

test('第八輪（立霧複驗 #1）：輪詢看到過期去排鎖，排到時這一場已被別的分頁收起來又重新打開——不可以把它關掉', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(1));
  scan(gas, 'S0000001', session);
  gas.setNow(session.closesAtMs + 5_000);
  const original = gas.ctx.locked_;
  gas.ctx.locked_ = (action) => {
    gas.ctx.locked_ = original;
    // 舊分頁在排鎖的這段時間，另一個分頁把它收起來又重新打開了（同一個 ID、時間往後）。
    const stored = JSON.parse(gas.props.get('sess_' + session.id));
    Object.assign(stored, { closesAtMs: gas.now() + 5 * 60_000, reopenedAtMs: gas.now() });
    gas.props.set('sess_' + session.id, JSON.stringify(stored));
    return original(action);
  };
  const view = tick(gas, session);
  assert.equal(gas.ctx.locked_, original, '這條測試要真的走到排鎖那一段');
  assert.equal(view.status, 'open', '拿到鎖後重判：已經不是過期，回最新畫面');
  assert.equal(JSON.parse(gas.props.get('sess_' + session.id)).status, 'open', '場次沒有被關掉');
});

test('第八輪（立霧複驗 #7）：重新打開後第一次輪詢就核對成績簿——老師在中間清掉的格子會補回 1，已是 1 的不重寫', () => {
  const { gas, bookId, grade, col } = fresh();
  const first = start(gas, bookId, timed(5));
  scan(gas, 'S0000001', first);
  scan(gas, 'S0000002', first);
  close(gas, first);
  assert.deepEqual(column(grade(), col), [1, 1, '', '', '', '', '', '']);
  grade()[1][col] = '';                            // 老師下課後在試算表清掉 S1 那一格
  const again = start(gas, bookId, timed(5));
  assert.equal(again.syncPending, true, '重新打開就排一次核對');
  const backups = logRows(gas, '寫入備份').length;
  sync(gas, again);
  assert.deepEqual(column(grade(), col), [1, 1, '', '', '', '', '', ''], 'S1 補回 1，S2 原本就是 1');
  const added = logRows(gas, '寫入備份').slice(backups);
  assert.equal(added.length, 1, '只寫了一次');
  const [oldValues, newValues] = [JSON.parse(added[0][4]), JSON.parse(added[0][5])];
  assert.equal(oldValues.filter(([value], i) => value !== newValues[i][0]).length, 1,
    '那一次只動一格（備份記的是整欄的舊值與新值，每格是一個 [值]）');
  assert.equal(tick(gas, again).syncPending, false, '核對完就不再排');
});

test('第八輪（立霧複驗 #8）：老師頁「重新開放點名」不經過表單必填檢查，自訂分鐘留空或超出範圍要在頁面上擋下', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /自訂分鐘數請輸入 1 到 180。/);
  assert.match(teacher, /byId\('custom-duration'\)\.value\.trim\(\) === ''/);
  assert.match(teacher, /custom < 1 \|\| custom > 180/);
});


test('第十輪（老師頁點名結束提示 #4）：點名結束區塊顯示手動補登與名單調整提示', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  // QA 第 H 輪：跟上四種狀態，並用實際的按鈕名稱「看名單」。
  assert.match(teacher, /要改某位同學的出席、遲到、缺席或請假，按「看名單」。/);
  assert.match(teacher, /To mark a student present, late, absent, or excused, press “View roster”\./);
});

test('學生頁：點名已結束時收到 closeTime，畫面顯示中英並列「結束時間 / Closed at」', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(5));
  gas.setNow(session.closesAtMs);
  const html = gas.as(mail('S0000001')).page({ s: session.id, k: session.code });
  const result = pageResult(html);
  assert.equal(result.kind, 'closed');
  assert.equal(result.closeTime, '10:05:00');
  assert.match(html, /result\.kind === 'closed' && result\.closeTime/);
  assert.match(html, /結束時間/);
  assert.match(html, /Closed at/);
});

test('老師頁有中英並列的簽到碼更新倒數', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /id="code-refresh"/);
  assert.match(teacher, /簽到碼更新倒數 Code refresh countdown/);
  assert.match(teacher, /Code refreshes in/);
});

test('QA（PR #6）：補登提示用頁面的顏色變數，不寫死色碼（深色模式才看得清楚）', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  assert.ok(!teacher.includes('#6b7280'), '不再寫死 #6b7280');
  assert.match(teacher, /<p id="closed-roster-hint">/, '提示那一行不帶行內 style');
  assert.match(teacher, /#closed-roster-hint \{ color: var\(--muted\)/);
});

test('QA（PR #16）：簽到碼更新倒數字有變才重寫，不是每 250 毫秒都重建一次', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /if \(codeRefresh\.textContent !== zh \+ ' ' \+ en\) setBi\(codeRefresh, zh, en\);/);
});

test('QR 多久換一次自訂秒數：45 秒可開場，4 秒與 3601 秒被擋', () => {
  const { gas, bookId } = fresh();
  const s = start(gas, bookId, { rotateSec: 45, lateAfterMin: 0 });
  assert.equal(s.rotateSec, 45);
  assert.throws(() => start(gas, bookId, { rotateSec: 4, lateAfterMin: 0 }));
  assert.throws(() => start(gas, bookId, { rotateSec: 3601, lateAfterMin: 0 }));
});

test('學生輸入格式錯誤的簽到碼時回 format 且不累計打錯次數，學生頁區分格式錯誤與過期／打錯', () => {
  const { gas, bookId } = fresh();
  assert.equal(gas.as(mail('S0000001')).call('checkInByCode', '123').kind, 'closed', '沒有開放場次時仍回 closed');

  const session = start(gas, bookId);
  for (const bad of ['', '   ', '12345', ' A B C D E ', 'AAAAAAA', '000000', 'OOOOOO', '111111', 'IIIIII', 'LLLLLL', 'AB!DEF']) {
    assert.equal(gas.as(mail('S0000001')).call('checkInByCode', bad).kind, 'format', `應判為格式錯誤：${bad}`);
  }
  assert.ok(![...gas.cache.keys()].some((key) => key.startsWith('wrong_code_')), '格式錯誤不計入打錯次數');
  assert.equal(gas.as(mail('S0000001')).call('checkInByCode', session.code).kind, 'success', '改輸入正確 6 碼仍可簽到');

  const wrong = session.code === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA';
  assert.equal(gas.as(mail('S0000002')).call('checkInByCode', wrong).kind, 'wrong', '格式正確但打錯仍回 wrong');
  assert.ok([...gas.cache.keys()].some((key) => key.startsWith('wrong_code_')), '格式正確但打錯仍會累計次數');

  const studentPage = gas.as(mail('S0000002')).page({});
  assert.match(studentPage, /format:\s*\{/);
  assert.match(studentPage, /簽到碼格式不對/);
  assert.match(studentPage, /Invalid code format/);
  // QA 整合提示時改了字（Issue #31 一起併進來），這兩行跟著改。
  assert.match(studentPage, /簽到碼是 6 碼英數字，不分大小寫，不會有 0、O、1、I、L。/);
  assert.match(studentPage, /The code is 6 letters or digits, not case-sensitive, and never uses 0, O, 1, I, or L\./);
});

test('Issue #21：老師頁名單分組 0 人時顯示中英文提示「（無）(None)」，有人的組不顯示', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});

  class MockElement {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.textContent = '';
      this.className = '';
      this.lang = '';
    }
    append(...children) {
      for (const c of children) {
        if (typeof c === 'string') {
          const t = new MockElement('#text');
          t.textContent = c;
          this.children.push(t);
        } else if (c.isFragment) {
          this.children.push(...c.children);
        } else {
          this.children.push(c);
        }
      }
    }
    addEventListener() {}
    // QA：名單每一列改成四顆按鈕之後會用到 setAttribute（role、aria-label、aria-pressed）。
    setAttribute(name, value) { this[name] = value; }
    get text() {
      return this.textContent + this.children.map(c => c.text).join('');
    }
  }

  const doc = {
    createElement: (tag) => new MockElement(tag),
    createDocumentFragment: () => ({
      isFragment: true,
      children: [],
      append(...c) {
        for (const item of c) {
          if (typeof item === 'string') {
            const t = new MockElement('#text');
            t.textContent = item;
            this.children.push(t);
          } else {
            this.children.push(item);
          }
        }
      }
    })
  };

  const fnMatch = teacher.match(/function rosterGroup\([\s\S]*?\n    \}/);
  assert.ok(fnMatch, '老師頁必須包含 rosterGroup 函式');

  const context = {
    document: doc,
    statusText: (s) => s,
    element: (tag, text) => Object.assign(doc.createElement(tag), { textContent: text }),
    bi: (zh, en) => {
      const frag = doc.createDocumentFragment();
      frag.append(Object.assign(doc.createElement('span'), { textContent: zh }));
      if (en) {
        frag.append(' ', Object.assign(doc.createElement('span'), { textContent: en, className: 'en', lang: 'en' }));
      }
      return frag;
    },
    setBi: () => {},
    action: () => {},
    rpc: () => {},
    active: { id: 'test' }
  };

  vm.runInNewContext(fnMatch[0] + '\nthis.rosterGroup = rosterGroup;', context);

  // 1. 0 人的組（如剛開始時已到 0 人）：必須顯示「（無）」與「(None)」提示
  const emptyGroup = context.rosterGroup(['已到', 'Present'], []);
  assert.match(emptyGroup.text, /（無）/, '0 人的組必須顯示中文提示「（無）」');
  assert.match(emptyGroup.text, /\(None\)/, '0 人的組必須顯示英文提示「(None)」');

  // 2. 有人的組（如未到 1 人）：不應顯示「（無）」或「(None)」
  const nonEmptyGroup = context.rosterGroup(['未到', 'Absent'], [{ sid: 'S0000001', name: '王小明', present: false }]);
  assert.doesNotMatch(nonEmptyGroup.text, /（無）/, '有人的組不應顯示「（無）」');
  assert.doesNotMatch(nonEmptyGroup.text, /\(None\)/, '有人的組不應顯示「(None)」');
});

test('老師頁：有設開放分鐘數時投影頁顯示開始與結束時間，結束後卡片也顯示結束時間（中英文並列）', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(5));
  assert.equal(session.closesAtMs, NOW + 5 * 60_000);
  const extended = extend(gas, session, 2);
  assert.equal(extended.closesAtMs, NOW + 7 * 60_000);

  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /結束時間/);
  assert.match(teacher, /Closes at/);
  assert.match(teacher, /id="closed-time"/);
  assert.match(teacher, /Closed at/);
});

test('投影防休眠（#51）：老師頁在投影 QR 時呼叫 Screen Wake Lock API 並在關閉或隱藏時釋放', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /navigator\.wakeLock\.request\('screen'\)/);
  assert.match(teacher, /syncWakeLock\(\)/);
  assert.match(teacher, /visibilitychange/);
});

test('輸入錯誤次數過多的畫面要寫出要等 10 分鐘（中英文）', () => {
  const { gas } = fresh();
  const html = gas.as(mail('S0000001')).page({});
  assert.match(html, /rateLimited:\s*\{[^}]*10 分鐘/, '中文要寫 10 分鐘');
  assert.match(html, /rateLimited:\s*\{[^}]*10 minutes/, '英文要寫 10 minutes');
});

test('學生頁：手動輸入或貼上滿 6 碼時自動送出簽到（含 350ms 緩衝防誤觸行為驗證）', async () => {
  const { gas } = fresh();
  const student = gas.as('S0000001@gms.ndhu.edu.tw').page({});

  // 1. 原始碼特徵斷言
  assert.match(student, /byId\('code'\)\.addEventListener\('input'/, '輸入框要有 input 事件監聽');
  assert.match(student, /code\.length === 6/, '滿 6 碼時檢查長度');
  assert.match(student, /autoSubmitTimer/, '要有計時器');
  assert.match(student, /clearTimeout/, '要有清除計時器機制');
  assert.match(student, /requestSubmit\(\)/, '自動觸發表單送出');

  // 2. 真實執行期行為模擬（使用 Node 內建 vm 模組執行前端 Script）
  const vm = await import('node:vm');
  const scriptContent = student.match(/<script>([\s\S]*?)<\/script>/)[1];

  const elements = {};
  function mockElement(id) {
    if (!elements[id]) {
      elements[id] = {
        id, value: '', disabled: false, hidden: false, listeners: {},
        addEventListener(evt, fn) { this.listeners[evt] = fn; },
        requestSubmit() { this.submitted = true; },
        replaceChildren() {}, remove() {}
      };
    }
    return elements[id];
  }

  const sandbox = {
    document: {
      getElementById: mockElement,
      createElement: () => ({ append: () => {} }),
      createDocumentFragment: () => ({ append: () => {} })
    },
    setTimeout, clearTimeout,
    // QA：PR #54 讓學生頁一開頭就讀 navigator.userAgent，這個假環境原本沒有 navigator 會整段跑不起來。
    navigator: { userAgent: 'Mozilla/5.0' },
    google: { script: { run: {}, url: { getLocation: () => {} } } }
  };

  vm.createContext(sandbox);
  mockElement('initial-result').value = JSON.stringify({ kind: 'manual' });
  vm.runInContext(scriptContent, sandbox);

  const codeInput = mockElement('code');
  const manualForm = mockElement('manual');

  // 行為 A：輸入 5 個字時，不應送出
  codeInput.value = 'ABCDE';
  codeInput.listeners['input']();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(manualForm.submitted, undefined, '輸入未滿 6 碼不得送出');

  // 行為 B：輸入 6 個字但在 350ms 內按退格刪除，計時器應被取消、不應送出
  codeInput.value = 'ABCDEF';
  codeInput.listeners['input']();
  await new Promise((r) => setTimeout(r, 100));
  codeInput.value = 'ABCDE';
  codeInput.listeners['input']();
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(manualForm.submitted, undefined, '350ms 內按 Backspace 應取消送出，防止誤送');

  // 行為 C：正常輸入滿 6 碼，靜候 350ms 後應自動送出
  codeInput.value = 'ABCDEF';
  codeInput.listeners['input']();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(manualForm.submitted, true, '輸入滿 6 碼且停頓 350ms 應自動呼叫 requestSubmit');
});


test('QA（PR #18，Issue #33）：中文輸入法組字中滿 6 碼不送出，組完字才送', async () => {
  const { gas } = fresh();
  const student = gas.as(mail('S0000001')).page({});
  const vm = await import('node:vm');
  const script = student.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = {};
  const el = (id) => (elements[id] ??= {
    id, value: '', disabled: false, hidden: false, listeners: {}, dataset: {},
    addEventListener(name, fn) { this.listeners[name] = fn; },
    requestSubmit() { this.submitted = (this.submitted || 0) + 1; },
    replaceChildren() {}, remove() {}, select() {},
  });
  const sandbox = {
    document: { getElementById: el, createElement: () => ({ append() {} }), createDocumentFragment: () => ({ append() {} }) },
    navigator: { userAgent: 'Mozilla/5.0' }, setTimeout, clearTimeout,
    google: { script: { run: {}, url: { getLocation() {} } } },
  };
  vm.createContext(sandbox);
  el('initial-result').value = JSON.stringify({ kind: 'manual' });
  vm.runInContext(script, sandbox);
  const input = el('code');
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // 1. 組字中（isComposing）湊滿 6 碼：不送
  input.value = 'ABCDEF';
  input.listeners.input({ isComposing: true });
  await wait(400);
  assert.equal(el('manual').submitted, undefined, 'isComposing 的 input 不送出');

  // 2. 瀏覽器沒帶 isComposing、但在 compositionstart 與 compositionend 之間：也不送
  input.listeners.compositionstart();
  input.listeners.input({ isComposing: false });
  await wait(400);
  assert.equal(el('manual').submitted, undefined, '組字旗標還在就不送');

  // 3. 組完字：再檢查一次，滿 6 碼就送，而且只送一次
  input.listeners.compositionend();
  input.listeners.input({ isComposing: false });
  await wait(400);
  assert.equal(el('manual').submitted, 1, '組完字送出一次');
});

test('老師頁點名名單：顯示已到／未到人數摘要、搜尋框與篩選，並支援手動修改出席狀態', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(10));
  scan(gas, 'S0000001', session);
  let roster = gas.as(TEACHER).call('sessionRoster', session.id);
  assert.equal(roster.present, 1);
  assert.equal(roster.total - roster.present, 7);

  // 老師手動修改名單：補登 S0000002、取消 S0000001
  mark(gas, session, 'S0000002', true);
  mark(gas, session, 'S0000001', false);
  roster = gas.as(TEACHER).call('sessionRoster', session.id);
  assert.equal(roster.present, 1);
  assert.equal(roster.list.find((p) => p.sid === 'S0000002').present, true);
  assert.equal(roster.list.find((p) => p.sid === 'S0000001').present, false);

  // 老師頁名單介面含已到／未到人數摘要、搜尋輸入框、狀態篩選與手動修改按鈕（中英並列）
  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /id="roster-search"/);
  assert.match(teacher, /id="roster-summary"/);
  assert.match(teacher, /搜尋學號或姓名/);
  assert.match(teacher, /Search ID or name/);
  assert.match(teacher, /data-roster-filter/);
  // QA 整合 PR #23、#57 之後，每一列是「出席／遲到／缺席／請假」四顆按鈕。
  assert.match(teacher, /const MARK_CHOICES = \[\['出席', 'Present'\], \['遲到', 'Late'\], \['缺席', 'Absent'\], \['請假', 'Excused'\]\]/);
  assert.match(teacher, /No matching students/);
});

test('Issue #32：學生簽到成功後，回傳與畫面應包含目前全班已簽到人數（中英文並列）', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId);

  // 第一位學生簽到
  const r1 = scan(gas, 'S0000001', session);
  assert.equal(r1.kind, 'success');
  assert.equal(r1.presentCount, 1, '第一位學生簽到成功後，回傳資料應包含 presentCount 為 1');

  // 第二位學生簽到
  const r2 = scan(gas, 'S0000002', session);
  assert.equal(r2.kind, 'success');
  assert.equal(r2.presentCount, 2, '第二位學生簽到成功後，回傳資料應包含 presentCount 為 2');

  // 學生端網頁應包含已簽到人數的中英文標籤
  const html = gas.as(mail('S0000001')).page({ s: session.id, k: session.code });
  assert.ok(html.includes('已簽到人數'), '學生頁面上應包含「已簽到人數」文字');
});

test('Issue #24：簽到成功時告訴學生這門課累計出席幾次、其中遲到幾次', () => {
  const { gas, bookId } = fresh();

  // 第一天：準時簽到
  const day1 = start(gas, bookId, { rotateSec: 0, lateAfterMin: 1 });
  const first = scan(gas, 'S0000001', day1);
  assert.equal(first.kind, 'success');
  assert.equal(first.totalCount, 1);
  assert.equal(first.lateCount, 0);
  collect(gas, day1);

  // 隔天：遲到簽到，累計變 2 次、遲到 1 次
  gas.setNow(NOW + DAY);
  const day2 = start(gas, bookId, { rotateSec: 0, lateAfterMin: 1 });
  gas.advance(60_001);
  const second = scan(gas, 'S0000001', day2);
  assert.equal(second.status, '遲到');
  assert.equal(second.totalCount, 2);
  assert.equal(second.lateCount, 1);

  // 別的同學只算自己的
  const other = scan(gas, 'S0000002', day2);
  assert.equal(other.totalCount, 1);
  assert.equal(other.lateCount, 1);
});

test('Issue #24：累計次數照老師最後的決定算——老師取消的那天不算，老師補登的那天算出席、不算遲到', () => {
  const { gas, bookId } = fresh();

  // 第一天：S0000001 自己簽到，但老師改成未到；S0000002 沒掃，老師幫他補登
  const day1 = start(gas, bookId, { rotateSec: 0, lateAfterMin: 1 });
  assert.equal(scan(gas, 'S0000001', day1).kind, 'success');
  mark(gas, day1, 'S0000001', false);
  mark(gas, day1, 'S0000002', true);
  collect(gas, day1);

  // 隔天兩人都遲到簽到
  gas.setNow(NOW + DAY);
  const day2 = start(gas, bookId, { rotateSec: 0, lateAfterMin: 1 });
  gas.advance(60_001);

  const cancelled = scan(gas, 'S0000001', day2);
  assert.equal(cancelled.kind, 'success');
  assert.equal(cancelled.totalCount, 1, '老師取消的第一天不算');
  assert.equal(cancelled.lateCount, 1);

  const toppedUp = scan(gas, 'S0000002', day2);
  assert.equal(toppedUp.kind, 'success');
  assert.equal(toppedUp.totalCount, 2, '老師補登的第一天算出席');
  assert.equal(toppedUp.lateCount, 1, '補登那天不算遲到，只有今天遲到');
});

test('QA（PR #45＋#28）：全班已簽到人數與累計出席共用一次讀取；算不出來時簽到照樣成功', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId);
  scan(gas, 'S0000002', session);
  const sheet = gas.books.get(gas.props.get('LOG_SHEET_ID')).getSheetByName('簽到');
  let reads = 0;
  const [getRange, getDataRange] = [sheet.getRange, sheet.getDataRange];
  sheet.getRange = (...args) => {
    const range = getRange(...args);
    const getValues = range.getValues;
    range.getValues = () => { reads++; return getValues(); };
    return range;
  };
  sheet.getDataRange = () => sheet.getRange(1, 1, Math.max(sheet.getLastRow(), 1), Math.max(sheet.getLastColumn(), 1));
  const ok = scan(gas, 'S0000001', session);
  assert.equal(ok.kind, 'success');
  assert.equal(ok.presentCount, 2);
  assert.equal(ok.totalCount, 1);
  assert.equal(reads, 1, `一次簽到只讀「簽到」分頁一次（讀了 ${reads} 次）`);
  Object.assign(sheet, { getRange, getDataRange });

  // 算這兩個數字的地方壞掉：學生還是簽到成功、紀錄有寫，只是不顯示這兩個數字。
  const original = gas.ctx.checkinExtras_;
  gas.ctx.checkinExtras_ = () => { throw new Error('壞掉了'); };
  const still = scan(gas, 'S0000003', session);
  gas.ctx.checkinExtras_ = original;
  assert.equal(still.kind, 'success');
  assert.equal(still.presentCount, undefined);
  assert.equal(still.totalCount, undefined);
  assert.ok(logRows(gas, '簽到').some((row) => row[4] === 'S0000003'), '簽到紀錄照寫');
  assert.equal(tick(gas, session).presentCount, 3);

  const page = gas.as(mail('S0000001')).page({});
  assert.match(page, /\['累計出席', 'Attendance so far'\]/);
  assert.match(page, /if \(Array\.isArray\(value\)\) description\.append\(bi\(\.\.\.value\)\)/, '累計出席的英文另外標 lang="en"');
});

test('改善學生簽到頁面的操作提示：頁面要清楚說明需輸入學號及 6 碼驗證碼', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId);
  const student = gas.as(mail('S0000001')).page({ s: session.id, k: session.code });
  // QA：頁面沒有學號欄，系統用登入的東華帳號認人，所以提示改成「不用輸入學號」。
  assert.match(student, /不用輸入學號，系統會用你登入的東華帳號/);
  assert.match(student, /No student ID needed/);
  assert.doesNotMatch(student, /請輸入學號/);
});

test('內建瀏覽器警示（#52）：學生頁主動偵測 LINE / FB / IG 並顯示中英文雙語提醒', () => {
  const { gas } = fresh();
  const student = gas.as(mail('S0000001')).page({});
  assert.match(student, /id="inapp-warning"/);
  assert.match(student, /Line\\\/\|FBAN\|FBAV\|Instagram/);
  assert.match(student, /建議改用 Chrome 或 Safari 開啟這個網址/);
});

test('QA（Issue #19、#30、#31、#52）：學生頁提示整理成一區，每一句都對得上程式實際的做法', async () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId);
  const student = gas.as(mail('S0000001')).page({});
  const hint = student.match(/<ul id="code-hint">([\s\S]*?)<\/ul>/);
  assert.ok(hint, '輸入框下面有一個提示區');
  assert.match(student, /aria-describedby="code-hint"/, '輸入框跟提示區連起來，螢幕閱讀器讀得到');
  assert.equal((hint[1].match(/<li>/g) || []).length, 3, '三句話，不疊四段');
  for (const [zh, en] of [
    ['不用輸入學號，系統會用你登入的東華帳號（學號@gms.ndhu.edu.tw）認人。', 'No student ID needed.'],
    ['簽到碼是 6 碼英數字，不分大小寫，不會有 0、O、1、I、L。', 'not case-sensitive, and never uses 0, O, 1, I, or L.'],
    ['打滿 6 碼會自動送出。', 'It’s sent automatically once you’ve typed all 6.'],
  ]) {
    assert.ok(hint[1].includes(zh), `提示區少了「${zh}」`);
    assert.ok(hint[1].includes(en), `提示區少了「${en}」`);
  }
  assert.ok(!student.includes('請確認已登入學校 Google 帳號'), '舊的帳號提醒已併進提示區');
  assert.ok(!/<input[^>]*name="(sid|studentId)"/.test(student), '頁面確實沒有學號欄');

  // 「不用輸入學號」：學號來自登入帳號。
  assert.equal(scan(gas, 'S0000001', session).sid, 'S0000001');
  // 「不分大小寫」：小寫照收。
  assert.equal(gas.as(mail('S0000002')).call('checkInByCode', session.code.toLowerCase()).kind, 'success');
  // 「不會有 0、O、1、I、L」：字母表真的沒有這五個字，其他英數字都有。
  const alphabet = vm.runInContext('CODE_ALPHABET', gas.ctx);
  for (const char of '0O1IL') assert.ok(!alphabet.includes(char), `字母表不該有 ${char}`);
  assert.equal(alphabet.length, 36 - 5);

  // 內建瀏覽器提醒：不說「登入會失敗」（看得到這頁就已經登入了），講之後重新登入可能卡住。
  assert.ok(!student.includes('登入可能會失敗'));
  assert.match(student, /之後如果被要求重新登入，可能會卡住/);
  assert.match(student, /If you’re asked to sign in again later, it may get stuck/);
  const script = student.match(/<script>([\s\S]*?)<\/script>/)[1];
  for (const [ua, shown] of [
    ['Mozilla/5.0 (iPhone) Line/14.1.0', true], ['Mozilla/5.0 [FBAN/FBIOS;FBAV/450.0]', true],
    ['Mozilla/5.0 (Linux; Android 14) Instagram 320.0', true], ['Mozilla/5.0 (iPhone) Version/17.0 Mobile Safari/604.1', false],
  ]) assert.equal(inAppWarningShown(script, ua), shown, ua);
});

function inAppWarningShown(script, userAgent) {
  const elements = {};
  const el = (id) => (elements[id] ??= {
    id, value: '', hidden: true, dataset: {}, listeners: {},
    addEventListener(name, fn) { this.listeners[name] = fn; }, replaceChildren() {}, remove() {}, select() {},
  });
  const sandbox = {
    document: { getElementById: el, createElement: () => ({ append() {} }), createDocumentFragment: () => ({ append() {} }) },
    navigator: { userAgent }, setTimeout, clearTimeout,
    google: { script: { run: {}, url: { getLocation() {} } } },
  };
  vm.createContext(sandbox);
  el('initial-result').value = JSON.stringify({ kind: 'manual' });
  vm.runInContext(script, sandbox);
  return el('inapp-warning').hidden === false;
}

test('老師頁後台設定請假：寫入紀錄表與成績簿「請假」、學生重掃不覆蓋、收場後也能設請假且頁面有中英並列按鈕', () => {
  const { gas, bookId, grade, col } = fresh();
  const before = without(grade(), col);
  const session = start(gas, bookId, timed(10));

  assert.equal(scan(gas, 'S0000001', session).kind, 'success');
  gas.advance(1000);
  const marked = mark(gas, session, 'S0000003', '請假');
  assert.equal(marked.syncPending, true, '設定請假後要排背景同步');

  const rosterOpen = gas.as(TEACHER).call('sessionRoster', session.id);
  const s3 = rosterOpen.list.find((p) => p.sid === 'S0000003');
  assert.equal(s3.present, false);
  assert.equal(s3.excused, true);
  assert.equal(s3.status, '老師請假');
  assert.equal(rosterOpen.excused, 1);

  const synced = sync(gas, session);
  assert.equal(synced.liveError, '');
  assert.equal(synced.liveBlocked, 0, '老師設的請假不算衝突阻擋');
  assert.deepEqual(column(grade(), col), [1, '', '請假', '', '', '', '', '']);

  // 被老師設為請假的學生自己掃碼，回傳 excused 且不覆蓋成績簿
  assert.equal(scan(gas, 'S0000003', session).kind, 'excused');
  gas.cache.clear();
  gas.advance(1000);
  scan(gas, 'S0000003', session);
  const afterClear = gas.as(TEACHER).call('sessionRoster', session.id).list.find((p) => p.sid === 'S0000003');
  assert.equal(afterClear.present, false, '快取被清掉也不會讓請假者自己改回出席');
  assert.equal(afterClear.excused, true, '快取被清掉仍維持請假狀態');

  const closed = close(gas, session);
  assert.equal(closed.written, 'live', closed.error);
  assert.equal(closed.error, '', '收場次時成績簿原本已是「請假」，不該當成錯誤回報');
  assert.deepEqual(column(grade(), col), [1, '', '請假', '', '', '', '', '']);

  // 收場之後老師也可以把別的學生設為請假
  const afterClose = mark(gas, session, 'S0000005', '請假');
  assert.equal(afterClose.written, 'live', afterClose.error);
  assert.deepEqual(column(grade(), col), [1, '', '請假', '', '請假', '', '', '']);
  assert.equal(without(grade(), col), before, '當天欄以外一格都不動');

  // 老師頁與學生頁皆含中英文並列的請假介面
  const teacher = gas.as(TEACHER).page({});
  const student = gas.as(mail('S0000003')).page({ s: session.id, k: session.code });
  assert.match(teacher, /\['請假', 'Excused'\]/);
  assert.match(teacher, /請假/);
  assert.match(teacher, /Excused/);
  assert.match(student, /老師已為你登記請假/);
  assert.match(student, /marked you as excused/);
});

test('老師頁後台設請假後再改回出席與未到：成績簿依序變成「請假」→ 1 → 0；老師手打在試算表的字仍不覆蓋', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId, timed(10));

  // 進行中：設請假 → 同步變「請假」→ 改為出席 → 同步變 1 → 改為未到 → 同步變 0
  mark(gas, session, 'S0000003', '請假');
  assert.equal(sync(gas, session).liveError, '');
  assert.equal(grade()[3][col], '請假');

  gas.advance(1000);
  mark(gas, session, 'S0000003', true);
  let synced = sync(gas, session);
  assert.equal(synced.liveError, '');
  assert.equal(synced.liveBlocked, 0);
  assert.equal(grade()[3][col], 1, '設請假後改為出席，成績簿要變成 1');

  gas.advance(1000);
  mark(gas, session, 'S0000003', '請假');
  sync(gas, session);
  assert.equal(grade()[3][col], '請假');

  gas.advance(1000);
  mark(gas, session, 'S0000003', false);
  synced = sync(gas, session);
  assert.equal(synced.liveError, '');
  assert.equal(synced.liveBlocked, 0);
  assert.equal(grade()[3][col], 0, '設請假後改為未到，成績簿要變成 0');

  // 老師自己在試算表手打的「請假」（沒透過網頁設請假）仍不能被覆蓋
  grade()[2][col] = '請假';
  gas.advance(1000);
  mark(gas, session, 'S0000002', true);
  synced = sync(gas, session);
  assert.equal(grade()[2][col], '請假', '老師自己在試算表手打的字不能動');
  assert.equal(synced.liveBlocked, 1);

  // 收場之後：設請假 → 改為出席（1）→ 改為未到（0）一樣能改回來
  close(gas, session);
  mark(gas, session, 'S0000004', '請假');
  assert.equal(grade()[4][col], '請假');
  gas.advance(1000);
  const backPresent = mark(gas, session, 'S0000004', true);
  assert.equal(backPresent.error, '');
  assert.equal(grade()[4][col], 1, '收場後設請假再改為出席，成績簿要變成 1');
  gas.advance(1000);
  mark(gas, session, 'S0000004', '請假');
  assert.equal(grade()[4][col], '請假');
  gas.advance(1000);
  const backAbsent = mark(gas, session, 'S0000004', false);
  assert.equal(backAbsent.error, '');
  assert.equal(grade()[4][col], 0, '收場後設請假再改為未到，成績簿要變成 0');
});

test('老師頁名冊手動調整出缺勤狀態：開啟點名後與倒數結束後皆可改為出席／遲到／缺席／請假並即時更新名冊', () => {
  const { gas, bookId } = fresh();
  const teacher = gas.as(TEACHER).page({});
  for (const label of ['出席', '遲到', '缺席', '請假']) {
    assert.ok(teacher.includes(label), `老師頁應包含「${label}」選項`);
  }

  const session = start(gas, bookId, timed(5));
  const statusOf = (sid) =>
    gas.as(TEACHER).call('sessionRoster', session.id).list.find((entry) => entry.sid === sid);

  // 點名進行中：手動調整為 出席／遲到／缺席／請假
  mark(gas, session, 'S0000001', '出席');
  mark(gas, session, 'S0000002', '遲到');
  mark(gas, session, 'S0000003', '缺席');
  mark(gas, session, 'S0000004', '請假');

  assert.equal(statusOf('S0000001').state, '出席');
  assert.equal(statusOf('S0000001').present, true);
  assert.equal(statusOf('S0000002').state, '遲到');
  assert.equal(statusOf('S0000002').present, true);
  assert.equal(statusOf('S0000003').state, '缺席');
  assert.equal(statusOf('S0000003').present, false);
  assert.equal(statusOf('S0000004').state, '請假');
  assert.equal(statusOf('S0000004').present, false);

  // 倒數計時結束後：依然可以手動修改並即時更新名冊
  const closed = collect(gas, session);
  assert.equal(closed.status, 'closed');

  mark(gas, session, 'S0000001', '請假');
  mark(gas, session, 'S0000002', '缺席');
  mark(gas, session, 'S0000003', '出席');
  mark(gas, session, 'S0000004', '遲到');

  assert.equal(statusOf('S0000001').state, '請假');
  assert.equal(statusOf('S0000001').present, false);
  assert.equal(statusOf('S0000002').state, '缺席');
  assert.equal(statusOf('S0000002').present, false);
  assert.equal(statusOf('S0000003').state, '出席');
  assert.equal(statusOf('S0000003').present, true);
  assert.equal(statusOf('S0000004').state, '遲到');
  assert.equal(statusOf('S0000004').present, true);
});

// ───────── QA 整合（2026-11-30）：請假與老師手動狀態收成一套（PR #23、#57，Issue #20、#37） ─────────

const stateOf = (gas, session, sid) =>
  gas.as(TEACHER).call('sessionRoster', session.id).list.find((entry) => entry.sid === sid);

test('QA（PR #23＋#57）：點名進行中，四種狀態互相切換——名單狀態與成績簿那一格（1／1／0／請假）每一步都對', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId, timed(10));
  const row = 3;   // S0000003 在成績簿第 3 列資料
  const steps = [
    ['請假', '請假', '請假'], ['出席', '出席', 1], ['遲到', '遲到', 1], ['缺席', '缺席', 0],
    ['請假', '請假', '請假'], ['缺席', '缺席', 0], ['遲到', '遲到', 1], ['請假', '請假', '請假'], ['出席', '出席', 1],
  ];
  for (const [choice, state, cell] of steps) {
    gas.advance(1000);
    const marked = mark(gas, session, 'S0000003', choice);
    // 出席↔遲到成績簿都是 1，不用再寫；其他切換都要排一次背景同步。
    assert.equal(marked.syncPending, grade()[row][col] !== cell, `${choice}：成績簿要變才排背景同步`);
    const synced = sync(gas, session);
    assert.equal(synced.liveError, '', `${choice}：即時寫入沒有停`);
    assert.equal(synced.liveBlocked, 0, `${choice}：網頁寫的「請假」不算別的內容`);
    assert.equal(stateOf(gas, session, 'S0000003').state, state, `改成${choice}之後名單狀態`);
    assert.equal(grade()[row][col], cell, `改成${choice}之後成績簿那一格`);
  }
  const roster = gas.as(TEACHER).call('sessionRoster', session.id);
  assert.equal(roster.present, 1);
  assert.equal(roster.excused, 0);
  assert.deepEqual(column(grade(), col), ['', '', 1, '', '', '', '', ''], '其他人的格子一直是空白');
  assert.equal(tick(gas, session).presentCount, 1, '請假不算已簽到');
});

test('QA（PR #23＋#57）：點名結束後，四種狀態互相切換——每按一次只改那一格', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId, timed(10));
  scan(gas, 'S0000001', session);
  close(gas, session);
  const before = without(grade(), col);
  for (const [choice, state, cell] of [
    ['請假', '請假', '請假'], ['遲到', '遲到', 1], ['請假', '請假', '請假'], ['缺席', '缺席', 0],
    ['請假', '請假', '請假'], ['出席', '出席', 1], ['缺席', '缺席', 0], ['出席', '出席', 1],
  ]) {
    gas.advance(1000);
    const view = mark(gas, session, 'S0000004', choice);
    assert.equal(view.error, '', `${choice}：沒有錯誤`);
    assert.equal(view.written, 'live');
    assert.equal(stateOf(gas, session, 'S0000004').state, state);
    assert.equal(grade()[4][col], cell, `結束後改成${choice}`);
  }
  assert.deepEqual(column(grade(), col), [1, '', '', 1, '', '', '', '']);
  assert.equal(without(grade(), col), before, '當天欄以外一格都不動');
});

test('QA（PR #23）：老師自己在試算表打的「請假」不被動到——進行中、結束時、結束後都一樣', () => {
  const { gas, bookId, grade, col } = fresh();
  grade()[2][col] = '請假';   // S0000002：老師開場前自己在成績簿打的
  grade()[5][col] = '請假';   // S0000005：同上
  const session = start(gas, bookId, timed(10));
  scan(gas, 'S0000005', session);                // 學生自己掃
  mark(gas, session, 'S0000002', '出席');         // 老師在網頁上標出席
  const synced = sync(gas, session);
  assert.equal(grade()[2][col], '請假', '紀錄裡沒有老師請假：手打的字不碰');
  assert.equal(grade()[5][col], '請假');
  assert.equal(synced.liveBlocked, 2, '投影頁講出有 2 格是別的內容');
  const closed = close(gas, session);
  assert.equal(grade()[2][col], '請假');
  assert.deepEqual(closed.mismatches, [3, 6], '結束時提醒老師核對試算表第 3、6 列');
  const after = mark(gas, session, 'S0000002', '缺席');
  assert.equal(grade()[2][col], '請假', '結束後再改也不碰');
  assert.match(after.error, /已經是別的內容/);
  assert.equal(stateOf(gas, session, 'S0000002').state, '缺席', '紀錄照記，名單照老師的決定');
});

test('QA（PR #23＋#57）：老師標了缺席或請假，學生自己再掃不算數（快取被清掉也一樣）；老師標的遲到也不會被學生再掃蓋成準時', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId, timed(10));
  scan(gas, 'S0000001', session);
  mark(gas, session, 'S0000001', '缺席');
  mark(gas, session, 'S0000002', '請假');
  mark(gas, session, 'S0000003', '遲到');
  assert.equal(scan(gas, 'S0000001', session).kind, 'cancelled');
  assert.equal(scan(gas, 'S0000002', session).kind, 'excused');
  assert.equal(scan(gas, 'S0000003', session).kind, 'duplicate');
  gas.cache.clear();
  gas.advance(1000);
  for (const sid of ['S0000001', 'S0000002', 'S0000003']) scan(gas, sid, session);
  assert.equal(stateOf(gas, session, 'S0000001').state, '缺席');
  assert.equal(stateOf(gas, session, 'S0000002').state, '請假');
  assert.equal(stateOf(gas, session, 'S0000003').state, '遲到', '老師的決定算數');
  sync(gas, session);
  assert.deepEqual(column(grade(), col).slice(0, 3), [0, '請假', 1]);
  close(gas, session);
  assert.deepEqual(column(grade(), col).slice(0, 3), [0, '請假', 1]);
});

test('QA（PR #23＋#57）：還沒簽到的人狀態是空的（成績簿空白，不是缺席）；舊版老師頁送的 true／false 照收；亂送的擋下', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId, timed(10));
  assert.equal(stateOf(gas, session, 'S0000006').state, '');
  mark(gas, session, 'S0000006', true);
  assert.equal(stateOf(gas, session, 'S0000006').state, '出席');
  mark(gas, session, 'S0000006', false);
  assert.equal(stateOf(gas, session, 'S0000006').state, '缺席');
  for (const bad of ['excused', 'present', '', null, 1]) {
    assert.throws(() => mark(gas, session, 'S0000006', bad), /請選擇出席、遲到、缺席或請假/);
  }
  sync(gas, session);
  assert.equal(grade()[6][col], 0);
});

test('QA（PR #23＋#57＋#28）：累計出席——老師標遲到算出席也算遲到；請假、缺席不算出席', () => {
  const { gas, bookId } = fresh();
  const day1 = start(gas, bookId, timed(10));
  mark(gas, day1, 'S0000001', '遲到');
  mark(gas, day1, 'S0000002', '請假');
  mark(gas, day1, 'S0000003', '缺席');
  collect(gas, day1);
  gas.setNow(NOW + DAY);
  const day2 = start(gas, bookId, timed(10));
  const totals = (sid) => { const r = scan(gas, sid, day2); return [r.totalCount, r.lateCount]; };
  assert.deepEqual(totals('S0000001'), [2, 1]);
  assert.deepEqual(totals('S0000002'), [1, 0]);
  assert.deepEqual(totals('S0000003'), [1, 0]);
});

test('QA（PR #23＋#57）：老師頁名單——每列四顆按鈕中英並列、目前狀態按下去、手機寬度排得下；請假有自己的分組與篩選', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  for (const want of ['id="roster-filter-excused"', '請假 <span class="en" lang="en">Excused</span>',
    "'已到 ' + presentAll.length + ' 人・請假 ' + excusedAll.length", '.mark-group { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));',
    'button[aria-pressed="true"]', "'老師補登遲到': 'Marked late by teacher'", "'老師請假': 'Marked excused by teacher'"]) {
    assert.ok(teacher.includes(want), `老師頁少了 ${want}`);
  }
  assert.ok(!/#[0-9a-f]{6}/i.test(teacher.match(/\.mark-group[^\n]*/g).join('\n')), '按鈕顏色用 CSS 變數');

  // 把 rosterGroup 拿出來跑：請假的人「請假」那顆按下去，其他三顆沒有；按下去的那顆再按不會送出。
  const source = teacher.match(/function rosterGroup\([\s\S]*?\n    \}/)[0];
  const made = [];
  const el = (tag) => {
    const node = { tag, children: [], attrs: {}, listeners: {}, textContent: '', className: '',
      append(...items) { this.children.push(...items); }, setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(name, fn) { this.listeners[name] = fn; } };
    made.push(node);
    return node;
  };
  const calls = [];
  const sandbox = {
    document: { createElement: el }, element: (tag, text) => Object.assign(el(tag), { textContent: text }),
    bi: (zh, en) => zh + ' ' + en, setBi: (node, zh, en) => { node.textContent = zh + ' ' + en; },
    statusText: (s) => s, action: (task) => { calls.push('action'); }, rpc: () => {}, active: { id: 'x' },
    byId: () => ({ querySelector: () => null }),   // QA 第 H 輪：按完會把焦點放回同一顆按鈕
  };
  vm.runInNewContext(source + '\nthis.rosterGroup = rosterGroup;', sandbox);
  sandbox.rosterGroup(['請假', 'Excused'], [{ sid: 'S1', name: '甲', state: '請假', status: '老師請假', time: '10:00:00' }]);
  const buttons = made.filter((node) => node.tag === 'button');
  assert.deepEqual(buttons.map((b) => b.textContent), ['出席 Present', '遲到 Late', '缺席 Absent', '請假 Excused']);
  assert.deepEqual(buttons.map((b) => b.attrs['aria-pressed']), ['false', 'false', 'false', 'true']);
  const group = made.find((node) => node.className === 'mark-group');
  assert.equal(group.attrs.role, 'group');
  assert.match(group.attrs['aria-label'], /出缺勤 Attendance for/);
  buttons[3].listeners.click();
  assert.equal(calls.length, 0, '目前的狀態再按不送');
  buttons[0].listeners.click();
  assert.equal(calls.length, 1, '按別的狀態才送');
});

// ───────── QA：沒有 PR 的 Issue（2026-11-30） ─────────

test('QA（Closes #11 第 1 點）：投影區有全螢幕按鈕，用 Fullscreen API；瀏覽器不支援就不出現', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /<button type="button" id="fullscreen" hidden>全螢幕 <span class="en" lang="en">Full screen<\/span><\/button>/,
    '按鈕在投影區裡、預設藏著、中英並列');
  const projection = teacher.match(/<div id="projection">[\s\S]*?\n      <\/div>\n      <div id="closed"/)[0];
  assert.ok(projection.includes('id="fullscreen"'), '按鈕放在投影區裡，全螢幕時也按得到');
  assert.match(teacher, /const canFullscreen = Boolean\(document\.fullscreenEnabled && byId\('projection'\)\.requestFullscreen\);/);
  assert.match(teacher, /button\.hidden = !canFullscreen;/);
  assert.match(teacher, /byId\('projection'\)\.requestFullscreen\(\)/);
  assert.match(teacher, /document\.exitFullscreen\(\)/);
  assert.match(teacher, /setBi\(button, '結束全螢幕', 'Exit full screen'\)/);
  assert.match(teacher, /#projection:fullscreen \{ background: var\(--bg\);/, '全螢幕的底色用 CSS 變數，深色模式跟著變');
  assert.match(teacher, /function leaveHiddenFullscreen\(\)/, '投影區被藏起來時離開全螢幕');
});

test('QA（Closes #11 第 3 點）：按「結束點名」先跳出確認視窗（<dialog>，不用 confirm()），按「結束點名」才真的結束', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  assert.ok(!/\bconfirm\(/.test(teacher.replace(/<script[^>]*src[\s\S]*?<\/script>/g, '')), '不用 confirm()');
  const dialog = teacher.match(/<dialog id="end-confirm"[\s\S]*?<\/dialog>/);
  assert.ok(dialog, '有結束點名的確認視窗');
  for (const want of ['要結束點名嗎？', 'End this roll call?', '結束後學生就不能再簽到', 'Students can’t check in after it ends',
    '<button value="cancel" autofocus>返回', '<button value="end" class="end">結束點名']) {
    assert.ok(dialog[0].includes(want), `確認視窗少了 ${want}`);
  }
  const handler = teacher.match(/byId\('end'\)\.addEventListener\('click', \(\) => \{([\s\S]*?)\n    \}\);/)[1];
  assert.ok(!handler.includes('closeSession'), '按結束點名本身不送 closeSession');
  assert.match(handler, /endConfirmation\.showModal\(\)/);
  assert.match(teacher, /if \(endConfirmation\.returnValue !== 'end' \|\| !active\) return;\s*action\(async \(\) => \{\s*showSession\(await rpc\('closeSession', active\.id\)\);/);
});

test('QA（Closes #11 第 4 點）：簽到成功時大標題旁有準時／遲到色塊（中英並列），其他結果不出現', async () => {
  const { gas } = fresh();
  const student = gas.as(mail('S0000001')).page({});
  const script = student.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.match(student, /<div id="heading-row">\s*<h2 id="heading"><\/h2>\s*<span id="status-badge" hidden><\/span>/);
  assert.match(student, /#status-badge\[data-tone="late"\] \{ background: var\(--note\); color: var\(--note-bg\); \}/);
  const run = (result) => {
    const elements = {};
    const texts = [];
    const el = (id) => (elements[id] ??= {
      id, value: '', hidden: true, dataset: {}, listeners: {},
      addEventListener(name, fn) { this.listeners[name] = fn; }, remove() {}, select() {},
      replaceChildren(...items) { this.children = items; },
    });
    const sandbox = {
      document: {
        getElementById: el,
        createElement: (tag) => ({ tag, append() {}, set textContent(v) { texts.push(v); } }),
        createDocumentFragment: () => ({ parts: [], append(...items) { this.parts.push(...items); } }),
      },
      navigator: { userAgent: 'Mozilla/5.0' }, setTimeout, clearTimeout,
      google: { script: { run: {}, url: { getLocation() {} } } },
    };
    vm.createContext(sandbox);
    el('initial-result').value = JSON.stringify(result);
    vm.runInContext(script, sandbox);
    return { badge: el('status-badge'), texts };
  };
  const late = run({ kind: 'success', status: '遲到', time: '10:20:00', sid: 'S0000001', name: '假學生 1' });
  assert.equal(late.badge.hidden, false);
  assert.equal(late.badge.dataset.tone, 'late');
  assert.ok(late.texts.includes('遲到') && late.texts.includes('Late'), '色塊寫「遲到 Late」');
  const onTime = run({ kind: 'success', status: '準時' });
  assert.equal(onTime.badge.hidden, false);
  assert.equal(onTime.badge.dataset.tone, 'good');
  assert.ok(onTime.texts.includes('On time'));
  for (const other of [{ kind: 'duplicate', time: '10:00:00' }, { kind: 'wrong' }, { kind: 'excused' }, { kind: 'success' }]) {
    assert.equal(run(other).badge.hidden, true, `${other.kind} 不出現色塊`);
  }
});

test('QA（Issue #56）：老師頁首頁有「打開點名紀錄」連結；網址只在老師的開機資料裡，學生端拿不到', () => {
  const { gas, bookId } = fresh();
  const logId = gas.props.get('LOG_SHEET_ID');
  assert.ok(logId, '假環境已經有點名紀錄表');
  const boot = gas.as(TEACHER).call('teacherBoot');
  assert.equal(boot.logUrl, `https://docs.google.com/spreadsheets/d/${logId}/edit`);
  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /<p id="log-row" hidden><a id="log-link" target="_blank" rel="noopener">打開點名紀錄（試算表） <span class="en" lang="en">Open the roll-call log \(spreadsheet\)<\/span><\/a><\/p>/);
  assert.ok(!teacher.includes(logId), '老師頁原始碼本身不帶紀錄表 ID（開機後才由伺服器給）');

  const session = start(gas, bookId);
  const outputs = [
    gas.as(mail('S0000001')).page({}),
    gas.as(mail('S0000001')).page({ s: session.id, k: session.code }),
    JSON.stringify(gas.as(mail('S0000002')).call('checkInByCode', session.code)),
    JSON.stringify(gas.as(mail('S0000002')).call('checkInByCode', 'ZZZZZZ')),
    gas.as('someone@gmail.com').page({ s: session.id, k: session.code }),
  ];
  for (const output of outputs) assert.ok(!output.includes(logId), '學生端的頁面與回應不含紀錄表 ID');
  assert.throws(() => gas.as(mail('S0000001')).call('teacherBoot'), /只有老師/);

  // 還沒建立紀錄表：不給網址，連結不出現。
  const empty = fresh().gas;
  empty.props.delete('LOG_SHEET_ID');
  assert.equal(empty.as(TEACHER).call('teacherBoot').logUrl, '');
});

test('QA（PR #23＋#57，預覽時看到）：點名結束卡片的寫入說明講到缺席 0 與請假', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /出席與遲到是 1，老師標缺席是 0、請假寫「請假」，其他沒簽到的格子沒動。/);
  assert.match(teacher, /present and late are 1, marked absent is 0, excused is “請假”/);
});

// ───────── QA 第二輪（立霧唯讀複驗，2026-11-30 下午）：A～D 四件的回歸測試 ─────────

const studentRows = (gas, session) => logRows(gas, '簽到').filter((row) => row[1] === session.id && row[7] !== '老師');

test('QA 複驗 A：快取不見之後學生再掃，結果照老師最後的決定，「簽到」分頁不多一列學生簽到', () => {
  const { gas, bookId, grade, col } = fresh();
  const session = start(gas, bookId, timed(10));
  scan(gas, 'S0000001', session);
  scan(gas, 'S0000002', session);
  mark(gas, session, 'S0000001', '缺席');
  mark(gas, session, 'S0000002', '請假');
  mark(gas, session, 'S0000003', '出席');
  mark(gas, session, 'S0000004', '遲到');
  sync(gas, session);
  const before = studentRows(gas, session).length;
  gas.cache.clear();
  gas.advance(1000);
  const view = tick(gas, session);
  const kinds = ['S0000001', 'S0000002', 'S0000003', 'S0000004'].map((sid) => scan(gas, sid, view).kind);
  assert.deepEqual(kinds, ['cancelled', 'excused', 'duplicate', 'duplicate'], '學生拿到的結果跟老師的決定一致');
  assert.equal(studentRows(gas, session).length, before, '這四位都沒有多一列學生簽到');
  // 再掃一次（F1 之後照紀錄回答不寫回快取，所以這次又是照紀錄回答）
  assert.equal(scan(gas, 'S0000002', view).kind, 'excused');
  sync(gas, session);
  assert.deepEqual(column(grade(), col).slice(0, 4), [0, '請假', 1, 1]);
  // 沒被老師標過、也沒簽過的人：快取不見照樣第一次簽到成功
  assert.equal(scan(gas, 'S0000005', view).kind, 'success');
  assert.equal(studentRows(gas, session).length, before + 1);
});

test('QA 複驗 A：快取沒命中時只多讀那一次，一次簽到還是只讀「簽到」分頁一次', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId);
  const sheet = gas.books.get(gas.props.get('LOG_SHEET_ID')).getSheetByName('簽到');
  let reads = 0;
  const getRange = sheet.getRange;
  sheet.getRange = (...args) => {
    const range = getRange(...args);
    const getValues = range.getValues;
    range.getValues = () => { reads++; return getValues(); };
    return range;
  };
  assert.equal(scan(gas, 'S0000001', session).kind, 'success');
  assert.equal(reads, 1, `第一次簽到讀了 ${reads} 次`);
  reads = 0;
  assert.equal(scan(gas, 'S0000001', session).kind, 'duplicate');
  assert.equal(reads, 0, '快取命中時不讀');
  sheet.getRange = getRange;
});

test('QA 複驗 B：結束後老師改狀態，重新開放後學生拿到的是新狀態（兩個方向）', () => {
  const { gas, bookId } = fresh();
  const first = start(gas, bookId, timed(10));
  scan(gas, 'S0000002', first);
  mark(gas, first, 'S0000001', '請假');
  mark(gas, first, 'S0000002', '出席');
  close(gas, first);
  gas.advance(1000);
  mark(gas, first, 'S0000001', '出席');
  mark(gas, first, 'S0000002', '請假');
  const again = start(gas, bookId, timed(10));
  assert.equal(again.id, first.id, '重新開放沿用同一場');
  assert.equal(scan(gas, 'S0000001', again).kind, 'duplicate', '請假→（結束後）出席：學生看到已經簽到');
  assert.equal(scan(gas, 'S0000002', again).kind, 'excused', '出席→（結束後）請假：學生看到請假');
  assert.equal(stateOf(gas, again, 'S0000001').state, '出席');
  assert.equal(stateOf(gas, again, 'S0000002').state, '請假');
});

function teacherHelpers(gas) {
  const teacher = gas.as(TEACHER).page({});
  const pick = (re, what) => { const m = teacher.match(re); assert.ok(m, `老師頁少了 ${what}`); return m[0]; };
  const source = [
    pick(/const POLL_INTERVAL_MS = \d+;/, 'POLL_INTERVAL_MS'), pick(/const IDLE_POLL_MS = \d+;/, 'IDLE_POLL_MS'),
    pick(/function nextPollDelay\([\s\S]*?\n    \}/, 'nextPollDelay'), pick(/function codeSecondsLeft\([\s\S]*?\n    \}/, 'codeSecondsLeft'),
  ].join('\n');
  const sandbox = {};
  vm.runInNewContext(source + '\nthis.nextPollDelay = nextPollDelay; this.codeSecondsLeft = codeSecondsLeft;', sandbox);
  return sandbox;
}

test('QA 複驗 C：QR 自訂秒數很短、老師頁又閒置時，畫面上的碼在它顯示的整段期間後端都收；倒數算的是畫面上這一組碼', () => {
  for (const rotateSec of [5, 7, 20, 60]) {
    const { gas, bookId } = fresh();
    const { nextPollDelay, codeSecondsLeft } = teacherHelpers(gas);
    const first = start(gas, bookId, { durationMin: 0, rotateSec, lateAfterMin: 0 });
    const LATENCY = 800;   // 老師頁要碼到畫面更新的時間（假設）
    let view = first;
    for (let round = 0; round < 40; round++) {
      // 這一組碼從現在（回應剛到）開始顯示，直到下一次回應到達
      const shownFrom = gas.now();
      const window = (view.codeEndsAtMs - first.openedAtMs) / (rotateSec * 1000) - 1;
      assert.ok(Number.isInteger(window) && window >= 0, `codeEndsAtMs 對得上時窗（${rotateSec} 秒）`);
      assert.equal(codeSecondsLeft(view, shownFrom), Math.max(0, Math.ceil((view.codeEndsAtMs - shownFrom) / 1000)),
        '倒數＝畫面上這一組碼的時窗還剩幾秒');
      const delay = nextPollDelay(view, view.serverNowMs, true);   // 閒置中（10 秒那一檔）
      const shownUntil = shownFrom + delay + LATENCY;
      const stored = JSON.parse(gas.props.get('sess_' + first.id));
      for (const at of [shownFrom, shownUntil - 1]) {
        assert.equal(gas.ctx.checkCode_(view.code, stored, at, gas.ctx.hmac_).ok, true,
          `${rotateSec} 秒輪換：畫面上的碼在 +${at - first.openedAtMs} 毫秒時要收`);
      }
      gas.setNow(shownFrom + delay);
      view = tick(gas, first);
      gas.setNow(gas.now() + LATENCY);
    }
  }
});

test('QA 複驗 D：名單開著時有學生簽到，輪詢之後名單重抓——那位學生移到已到那一組，搜尋字與篩選還在', async () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(10));
  scan(gas, 'S0000001', session);
  const teacher = gas.as(TEACHER).page({});
  const pick = (re) => { const m = teacher.match(re); assert.ok(m, String(re)); return m[0]; };
  const source = [/async function pollTick\(\) \{[\s\S]*?\n    \}/, /function renderRoster\(\) \{[\s\S]*?\n    \}/,
    /function loadRoster\(\) \{[\s\S]*?\n    \}/].map(pick).join('\n');   // F3 之後 loadRoster 不是 async 宣告
  const groups = [];
  const node = () => ({ replaceChildren() {}, dataset: {}, classList: { toggle() {} }, setAttribute() {} });
  const elements = {};
  const sandbox = {
    working: false, pollError: false, rosterVisible: true, rosterStale: false,   // E4 加的
    rosterLoading: null, rosterAgain: false, rosterRetries: 0,                   // F3 加的
    rosterEntries: [], rosterFilter: 'absent', rosterQuery: 'S000000',
    active: tick(gas, session),
    byId: (id) => (elements[id] ??= node()),
    setBi() {}, problem() {},
    document: { querySelectorAll: () => [], createElement: node },
    rosterGroup: ([zh], entries) => { groups.push([zh, entries.map((entry) => entry.sid)]); return node(); },
    rpc: async (name, ...args) => gas.as(TEACHER).call(name, ...args),
    showSession(view) { sandbox.active = view; },
  };
  vm.runInNewContext(source + '\nthis.pollTick = pollTick; this.loadRoster = loadRoster;', sandbox);

  await sandbox.loadRoster();   // 老師打開名單、選了「未到」、搜尋框打了字
  assert.ok(groups.at(-1)[1].includes('S0000002'), '一開始 S0000002 在未到那一組');

  scan(gas, 'S0000002', session);   // 名單開著的時候另一位學生簽到
  groups.length = 0;
  await sandbox.pollTick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(groups.length, '輪詢發現紀錄變了就重抓名單');
  assert.equal(sandbox.rosterFilter, 'absent', '篩選還在');
  assert.equal(sandbox.rosterQuery, 'S000000', '搜尋字還在');
  assert.deepEqual(groups.map(([zh]) => zh), ['未到'], '照目前的篩選只畫未到那一組');
  assert.ok(!groups[0][1].includes('S0000002'), 'S0000002 已經不在未到那一組');
  assert.ok(sandbox.rosterEntries.find((entry) => entry.sid === 'S0000002').present, '名單資料裡 S0000002 是已到');

  // 紀錄沒變：輪詢不重抓
  groups.length = 0;
  await sandbox.pollTick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(groups.length, 0, '沒有新紀錄就不重抓');
});

// ───────── QA 第三輪（立霧複驗修正後，注入失敗與交錯時序）：E1～E4 ─────────

// 讓「簽到」分頁的整表讀取在讀的當下做一件事（花掉時間、插入老師的操作）。
function onLogRead(gas, during) {
  const sheet = gas.books.get(gas.props.get('LOG_SHEET_ID')).getSheetByName('簽到');
  const original = sheet.getDataRange;
  sheet.getDataRange = () => {
    const range = original();
    const getValues = range.getValues;
    range.getValues = () => { const values = getValues(); during(); return values; };
    return range;
  };
  return () => { sheet.getDataRange = original; };
}

test('QA 複驗 E1：讀紀錄很慢、跨過遲到門檻，學生照到達的時間算準時，紀錄的時間也是到達時間', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, { durationMin: 30, rotateSec: 0, lateAfterMin: 1 });
  gas.advance(59_000);                     // 10:00:59 到達，門檻是 10:01:00
  const arrived = gas.now();
  const restore = onLogRead(gas, () => gas.advance(5_000));   // 讀整張紀錄花了 5 秒
  const result = scan(gas, 'S0000001', session);
  restore();
  assert.equal(result.kind, 'success');
  assert.equal(result.status, '準時', '照到達時間算');
  assert.equal(result.time, '10:00:59');
  const row = studentRows(gas, session).find((r) => r[4] === 'S0000001');
  assert.equal(new Date(row[0]).getTime(), arrived, '紀錄的時間是到達時間');
  assert.equal(row[6], '準時');
});

test('QA 複驗 E1：場次是不是還開著，照寫入當下判斷——讀紀錄的時候剛好到點，就不收', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(1));
  gas.advance(59_000);
  const restore = onLogRead(gas, () => gas.advance(5_000));
  const result = scan(gas, 'S0000001', session);
  restore();
  assert.notEqual(result.kind, 'success', '寫入當下已經過了結束時間');
  assert.equal(studentRows(gas, session).length, 0);
});

test('QA 複驗 E2：學生快取沒命中、讀完紀錄（還是出席）之後老師改成請假——學生拿到請假，之後再掃也是', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(10));
  scan(gas, 'S0000001', session);
  gas.cache.clear();
  gas.advance(1000);
  const restore = onLogRead(gas, () => {
    restore();
    gas.as(TEACHER).call('teacherMark', session.id, 'S0000001', '請假');
    gas.as(mail('S0000001'));
  });
  const code = tick(gas, session).code;   // 先拿碼（tick 會把假環境的使用者切成老師）
  const result = gas.as(mail('S0000001')).call('checkInByCode', code);
  assert.equal(result.kind, 'excused', '照老師剛寫的決定回答');
  assert.equal(scan(gas, 'S0000001', tick(gas, session)).kind, 'excused', '之後再掃也是請假，快取沒被蓋回出席');
  assert.equal(stateOf(gas, session, 'S0000001').state, '請假');
});

function teacherFns(gas, names, globals) {
  const teacher = gas.as(TEACHER).page({});
  const parts = names.map((name) => {
    const m = teacher.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n    \\}`));
    assert.ok(m, `老師頁少了 ${name}`);
    return m[0];
  });
  for (const c of ['POLL_INTERVAL_MS', 'IDLE_POLL_MS', 'IDLE_AFTER_MS']) {
    parts.unshift(teacher.match(new RegExp(`const ${c} = [^;]+;`))[0]);
  }
  vm.runInNewContext(parts.join('\n') + '\n' + names.map((n) => `this.${n} = ${n};`).join(' '), globals);
  return globals;
}

test('QA 複驗 E3：輪詢一直失敗時，間隔從 2 秒起逐次加倍、最多 10 秒；成功一次就回到正常節奏', async () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, { durationMin: 0, rotateSec: 5, lateAfterMin: 0 });
  const delays = [];
  let fail = true;
  const g = teacherFns(gas, ['nextPollDelay', 'estimatedServerNow', 'pollTick', 'pollDelay', 'schedulePoll', 'runPoll'], {
    working: false, pollError: false, rosterVisible: false, polling: false, pollTimer: 0, pollFailures: 0,
    active: session, clockAt: 0, lastChangeAt: 0,
    performance: { now: () => 0 }, problem() {}, showSession(view) { g.active = view; },
    rpc: async () => { if (fail) throw new Error('斷網'); return tick(gas, session); },
    setTimeout: (fn, ms) => { delays.push(ms); return 1; }, clearTimeout() {},
  });
  g.active = Object.assign({}, session, { codeEndsAtMs: session.serverNowMs - 1000 });   // 碼已經到期
  for (let i = 0; i < 6; i++) await g.runPoll();
  assert.deepEqual(delays, [2000, 4000, 8000, 10000, 10000, 10000], '失敗後逐次拉長，不會 250 毫秒就重打');
  fail = false;
  delays.length = 0;
  await g.runPoll();
  assert.ok(delays[0] <= 2000, `成功一次就回到正常節奏（排了 ${delays[0]} 毫秒）`);
  assert.equal(g.pollFailures, 0);
});

function rosterSandbox(gas, session, rpc, extra = {}) {
  const groups = [];
  const node = () => ({ replaceChildren() {}, dataset: {}, classList: { toggle() {} }, setAttribute() {}, querySelector: () => null });
  const elements = {};
  const g = teacherFns(gas, ['pollTick', 'renderRoster', 'loadRoster', ...(extra.names || [])], {
    working: false, pollError: false, rosterVisible: true, rosterStale: false,
    rosterLoading: null, rosterAgain: false, rosterRetries: 0,
    setTimeout: extra.setTimeout || setTimeout, clearTimeout() {},
    rosterEntries: [], rosterFilter: 'all', rosterQuery: '',
    active: tick(gas, session),
    byId: (id) => (elements[id] ??= node()),
    setBi() {}, problem() {},
    document: { querySelectorAll: () => [], createElement: node, activeElement: null },
    rosterGroup: ([zh], entries) => { groups.push([zh, entries.map((entry) => entry.sid)]); return node(); },
    rpc, showSession(view) { g.active = view; },
  });
  return { g, groups, elements };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('QA 複驗 E4①：名單重抓失敗，下一輪輪詢就算筆數沒變也再試', async () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(10));
  let rosterFails = 0;
  const { g, groups } = rosterSandbox(gas, session, async (name, ...args) => {
    if (name === 'sessionRoster' && rosterFails-- > 0) throw new Error('讀不到');
    return gas.as(TEACHER).call(name, ...args);
  });
  await g.loadRoster();
  scan(gas, 'S0000002', session);
  rosterFails = 1;
  groups.length = 0;
  await g.pollTick();
  await settle();
  assert.equal(groups.length, 0, '這一次重抓失敗');
  await g.pollTick();                      // 筆數沒變，但上次沒抓成功
  await settle();
  assert.ok(groups.length, '下一輪再試');
  assert.ok(g.rosterEntries.find((entry) => entry.sid === 'S0000002').present, '名單是新的');
});

test('QA 複驗 E4②（F3 改寫）：重抓進行中老師又改了狀態——不作廢進行中的那一份，等它回來再抓一次，最後畫面是較新的那一份', async () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(10));
  const pending = [];
  const { g } = rosterSandbox(gas, session, (name, ...args) => {
    const value = gas.as(TEACHER).call(name, ...args);   // 送出當下的資料
    return new Promise((resolve) => pending.push(() => resolve(value)));
  });
  const older = g.loadRoster();            // 第一次：S0000003 還沒到
  mark(gas, session, 'S0000003', '出席');
  const newer = g.loadRoster();            // 老師剛補登完又要求重抓：併進進行中的那一次
  assert.equal(pending.length, 1, '同一時間只有一個重抓');
  pending[0]();                            // 較舊的那一份回來
  await settle(); await settle();
  assert.equal(pending.length, 2, '回來之後再抓一次');
  pending[1]();
  await newer;
  await older;
  assert.equal(g.rosterEntries.find((entry) => entry.sid === 'S0000003').present, true, '畫面是較新的那一份');
});

test('QA 複驗 E4：重抓名單之後，鍵盤焦點回到原本那一位同學的同一顆按鈕', async () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(10));
  const { g, elements } = rosterSandbox(gas, session, async (name, ...args) => gas.as(TEACHER).call(name, ...args));
  let focused = null;
  const target = { focus() { focused = 'S0000004/缺席'; } };
  g.document.activeElement = { getAttribute: (k) => ({ 'data-sid': 'S0000004', 'data-choice': '缺席' })[k] };
  elements['roster-groups'] = { replaceChildren() {}, querySelector: (selector) =>
    selector === 'button[data-sid="S0000004"][data-choice="缺席"]' ? target : null };
  await g.loadRoster();
  assert.equal(focused, 'S0000004/缺席');
  const page = gas.as(TEACHER).page({});
  assert.match(page, /button\.setAttribute\('data-sid', entry\.sid\);/);
  assert.match(page, /button\.setAttribute\('data-choice', labelZh\);/);
});

// ───────── QA 第四輪（立霧第三次複驗）：F1～F3 ─────────

const cacheValue = (gas, key) => { const entry = gas.cache.get(key); return entry ? JSON.parse(entry.value) : undefined; };

test('QA 複驗 F1：學生照紀錄回答的那一刻老師剛好標請假——學生這次看到舊的或新的都可以，下一次一定是請假，快取裡是老師的決定', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(10));
  scan(gas, 'S0000001', session);
  gas.cache.clear();
  gas.advance(1000);
  const code = tick(gas, session).code;
  // 學生讀完紀錄之後的下一次讀快取，一回來就插入老師標請假（模擬「讀到空值之後、寫回之前」）。
  let armed = false;
  let fired = false;
  const restore = onLogRead(gas, () => { armed = true; });
  const wrap = (name) => {
    const original = gas.ctx[name];
    gas.ctx[name] = (...args) => {
      const value = original(...args);
      if (armed && !fired) {
        fired = true;
        gas.as(TEACHER).call('teacherMark', session.id, 'S0000001', '請假');
        gas.as(mail('S0000001'));
      }
      return value;
    };
    return () => { gas.ctx[name] = original; };
  };
  const unwrapGet = wrap('cacheGet_');
  const unwrapAll = wrap('cacheGetAll_');
  const result = gas.as(mail('S0000001')).call('checkInByCode', code);
  unwrapGet(); unwrapAll(); restore();
  assert.ok(fired, '老師的操作真的插在學生讀完紀錄之後');
  assert.ok(['duplicate', 'excused'].includes(result.kind), `這一次：${result.kind}`);
  assert.equal(cacheValue(gas, `teacher_${session.id}:S0000001`), 'excused', '快取裡是老師的決定');
  assert.equal(cacheValue(gas, `checkin_${session.id}:S0000001`), undefined, '學生這條路照紀錄回答時沒有寫快取');
  assert.equal(scan(gas, 'S0000001', tick(gas, session)).kind, 'excused', '下一次再掃一定是請假');
  assert.equal(stateOf(gas, session, 'S0000001').state, '請假');
});

test('QA 複驗 F1：快取不見的學生連掃兩次，兩次都照紀錄回答、紀錄沒有多一列，學生這條路不寫快取', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(10));
  scan(gas, 'S0000001', session);
  mark(gas, session, 'S0000002', '缺席');
  gas.cache.clear();
  const before = studentRows(gas, session).length;
  const view = tick(gas, session);
  for (let round = 0; round < 2; round++) {
    gas.advance(1000);
    assert.equal(scan(gas, 'S0000001', view).kind, 'duplicate');
    assert.equal(scan(gas, 'S0000002', view).kind, 'cancelled');
    assert.equal(cacheValue(gas, `checkin_${session.id}:S0000001`), undefined, '照紀錄回答時不寫回快取');
    assert.equal(cacheValue(gas, `checkin_${session.id}:S0000002`), undefined);
  }
  assert.equal(studentRows(gas, session).length, before, '沒有多記');
});

test('QA 複驗 F2：同一位學生兩筆紀錄、較早到的那筆比較晚寫入——累計遲到與名單的判定一致（照時間排序）', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, { durationMin: 30, rotateSec: 0, lateAfterMin: 1 });
  const sheet = gas.books.get(gas.props.get('LOG_SHEET_ID')).getSheetByName('簽到');
  // 兩個請求幾乎同時：10:01:30 到的（遲到）先寫進去，10:00:30 到的（準時）晚一點才寫進去。
  const row = (secs, status) => [new Date(NOW + secs * 1000), session.id, '假課程・課堂點名', TODAY, 'S0000001', '假學生 1', status, '手動碼'];
  const bookName = JSON.parse(gas.props.get('sess_' + session.id)).bookName;
  sheet.appendRow(row(90, '遲到').map((v, i) => (i === 2 ? bookName : v)));
  sheet.appendRow(row(30, '準時').map((v, i) => (i === 2 ? bookName : v)));
  const state = stateOf(gas, session, 'S0000001').state;
  const rows = sheet.data.slice(1).filter((r) => r && r[1]);
  const totals = vm.runInContext('attendanceTotals_', gas.ctx)(rows, bookName, 'S0000001');
  assert.equal(totals.totalCount, 1);
  assert.equal(totals.lateCount, state === '遲到' ? 1 : 0, `名單判「${state}」，累計遲到要跟著一致`);
});

test('QA 複驗 F3①：每次重抓都比輪詢慢，名單還是會更新到最新，不會一直被新請求作廢', async () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(10));
  const pending = [];
  const { g } = rosterSandbox(gas, session, (name, ...args) => {
    const value = gas.as(TEACHER).call(name, ...args);
    if (name !== 'sessionRoster') return Promise.resolve(value);
    return new Promise((resolve) => pending.push(() => resolve(value)));
  });
  const present = () => g.rosterEntries.filter((entry) => entry.present).map((entry) => entry.sid);
  const first = g.loadRoster();
  pending.shift()();
  await first;
  const sids = ['S0000002', 'S0000003', 'S0000004', 'S0000005'];
  for (let round = 0; round < sids.length; round++) {
    scan(gas, sids[round], session);
    await g.pollTick();                    // 每一輪都發現有新紀錄，這時上一份重抓還沒回來
    await settle();
    if (round > 0) {
      pending.shift()();                   // 上一輪送出的那一份現在才回來
      await settle(); await settle();
      for (const earlier of sids.slice(0, round)) {
        assert.ok(present().includes(earlier), `第 ${round + 1} 輪：畫面要已經看得到 ${earlier}，不能一直停在舊的`);
      }
    }
  }
  while (pending.length) { pending.shift()(); await settle(); await settle(); }
  assert.deepEqual(present(), sids, '最後畫面是最新的');
  assert.equal(g.rosterLoading, null, '沒有卡著的重抓');
});

test('QA 複驗 F3②：已結束的場次重抓名單失敗，隔幾秒自己再試；試到上限就在名單區顯示中英並列的提示', async () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId, timed(10));
  close(gas, session);
  const timers = [];
  let failures = 99;
  const shown = [];
  const { g, elements } = rosterSandbox(gas, session, async (name, ...args) => {
    if (name === 'sessionRoster' && failures-- > 0) throw new Error('讀不到');
    return gas.as(TEACHER).call(name, ...args);
  }, { names: ['scheduleRosterRetry'], setTimeout: (fn, ms) => { timers.push([fn, ms]); return timers.length; } });
  g.setBi = (el, zh, en) => { shown.push([zh, en]); el.text = zh + ' ' + en; };
  g.active = tick(gas, session);
  await g.loadRoster().catch(() => {});
  let tries = 1;
  while (timers.length && tries < 10) {
    const [fn] = timers.shift();
    fn();
    await settle(); await settle();
    tries++;
  }
  assert.ok(tries > 1 && tries <= 5, `會自己再試、有上限（共試了 ${tries} 次）`);
  assert.equal(elements['roster-error'].hidden, false, '試到上限就顯示提示');
  assert.ok(shown.some(([zh, en]) => /關掉名單再打開/.test(zh) && /close the roster and open it again/i.test(en)));

  // 中途成功就不顯示提示
  failures = 1;
  timers.length = 0;
  elements['roster-error'].hidden = true;
  g.rosterRetries = 0;
  await g.loadRoster().catch(() => {});
  timers.shift()[0]();
  await settle(); await settle();
  assert.equal(elements['roster-error'].hidden, true);
  assert.equal(g.rosterStale, false);
});

// QA（G）：#42 的測試原本用全系統共用的 setClassroomLocation，改成開場時帶進這一場的教室位置。
const FENCE = { latitude: 25, longitude: 121, radiusMeters: 100 };

test('新增點名時位置偵測：學生簽到頁要求瀏覽器取得當次位置', () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId);
  const student = gas.as(mail('S0000001')).page({ s: session.id, k: session.code });

  assert.match(student, /navigator\.geolocation\.getCurrentPosition/,
    '學生送出簽到時，頁面應取得一次定位以檢查是否在教室範圍內');
});

test('教室位置檢查：沒有設定時照常簽到；設定後範圍內成功、範圍外與未提供位置都被擋下', () => {
  const { gas, bookId } = fresh();
  const legacy = start(gas, bookId);
  assert.equal(gas.as(mail('S0000001')).call('checkInByCode', legacy.code).kind, 'success');
  close(gas, legacy);

  // QA（G）：教室位置改成跟著每一場、開場時帶進來；沒帶位置的請求回 locationRequired，學生頁會先取位置再送。
  gas.setNow(NOW + DAY);
  const session = gas.as(TEACHER).call('startSession', bookId, { rotateSec: 20, lateAfterMin: 0 }, FENCE);
  assert.equal(gas.as(mail('S0000002')).call('checkInByCode', session.code,
    { latitude: 25, longitude: 121 }).kind, 'success');
  assert.equal(gas.as(mail('S0000003')).call('checkInByCode', session.code,
    { latitude: 26, longitude: 122 }).kind, 'outsideClassroom');
  assert.equal(gas.as(mail('S0000004')).call('checkInByCode', session.code).kind, 'locationRequired');
  assert.equal(gas.as(mail('S0000005')).call('checkInByCode', session.code, { latitude: 'x' }).kind, 'locationUnavailable');
});

test('教室位置檢查：成功簽到的紀錄列不包含學生座標', () => {
  const { gas, bookId } = fresh();
  const session = gas.as(TEACHER).call('startSession', bookId, { rotateSec: 20, lateAfterMin: 0 }, FENCE);
  const latitude = 25.0001;
  const longitude = 121.0001;

  assert.equal(gas.as(mail('S0000001')).call('checkInByCode', session.code,
    { latitude, longitude }).kind, 'success');
  const records = logRows(gas, '簽到');
  assert.equal(records.length, 1);
  assert.equal(records[0].length, gas.sheet('簽到')[0].length);
  assert.equal(JSON.stringify(records), JSON.stringify(records).replace(String(latitude), ''));
  assert.equal(JSON.stringify(records), JSON.stringify(records).replace(String(longitude), ''));
});

test('過期 QR 後改用手動碼：位置檢查啟用時學生頁仍要求取得定位', () => {
  const { gas, bookId } = fresh();
  const session = gas.as(TEACHER).call('startSession', bookId, { rotateSec: 20, lateAfterMin: 0 }, FENCE);
  gas.advance(80_000);
  const staleQrPage = gas.as(mail('S0000001')).page({ s: session.id, k: session.code });
  const result = pageResult(staleQrPage);

  assert.equal(result.kind, 'wrong', '舊 QR 顯示過期，讓學生改輸入投影幕上的新碼');
  // QA 第 H 輪：頁面不再預先要位置；改輸入新碼送出時，後端比對到這一場要位置，才回 locationRequired（帶著場次與碼）。
  assert.equal(result.requiresLocation, undefined);
  const fresher = tick(gas, session);
  const manual = gas.as(mail('S0000001')).call('checkInByCode', fresher.code);
  assert.equal(manual.kind, 'locationRequired', '手動輸入新碼之後仍要先取得位置');
  assert.equal(manual.sessionId, session.id);
  assert.equal(manual.code, fresher.code);
});

// ───────── QA 第 G 件：定位簽到（PR #42、Issue #27）收成「預設關閉、跟著每一場」 ─────────

// 把學生頁的 script 放進假瀏覽器跑：google.script.run 接到假環境，navigator.geolocation 由測試決定。
function studentSim(gas, sid, params, geo = null) {
  const html = gas.as(mail(sid)).page(params);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const events = [];
  const textOf = (node) => (node == null ? '' : typeof node === 'string' ? node
    : (node.textContent || '') + (node.parts || node.children || []).map(textOf).join(''));
  const elements = {};
  const el = (id) => (elements[id] ??= {
    id, value: '', hidden: true, dataset: {}, listeners: {}, children: [], readOnly: false, disabled: false,
    addEventListener(name, fn) { this.listeners[name] = fn; }, remove() {}, select() {},
    replaceChildren(...items) { this.children = items; },
    requestSubmit() { this.listeners.submit({ preventDefault() {} }); },
    get text() { return this.children.map(textOf).join(' '); },
  });
  const runner = (ok) => new Proxy({}, { get: (_, name) => (...args) => {
    events.push(['rpc', name, args]);
    setTimeout(() => ok(gas.as(mail(sid)).call(name, ...args)), 0);
  } });
  const sandbox = {
    document: {
      getElementById: el,
      createElement: (tag) => ({ tag, textContent: '', parts: [], append(...items) { this.parts.push(...items); } }),
      createDocumentFragment: () => ({ parts: [], append(...items) { this.parts.push(...items); } }),
    },
    navigator: { userAgent: 'Mozilla/5.0', geolocation: geo && {
      getCurrentPosition(ok, fail) { events.push(['geo']); setTimeout(() => geo(ok, fail), 0); },
    } },
    setTimeout, clearTimeout, Math, Promise,
    google: { script: { run: { withSuccessHandler: (ok) => ({ withFailureHandler: () => runner(ok) }) }, url: { getLocation() {} } } },
  };
  vm.createContext(sandbox);
  el('initial-result').value = JSON.stringify(pageResult(html));
  vm.runInContext(script, sandbox);
  return { el, events, html, rpcs: () => events.filter((e) => e[0] === 'rpc'), geos: () => events.filter((e) => e[0] === 'geo') };
}
const tickle = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const at = (latitude, longitude) => (ok) => ok({ coords: { latitude, longitude } });

test('QA G1：預設關閉——老師沒勾就跟沒有這個功能一樣：不要求位置、學生頁不出現位置的字、不問權限', async () => {
  const { gas, bookId } = fresh();
  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /<input type="checkbox" id="location-check">/, '開始點名的表單有這個選項，預設沒勾');
  assert.ok(!/id="location-check"[^>]*checked/.test(teacher));
  const session = start(gas, bookId);
  assert.equal(session.locationCheck, null);
  const qr = pageResult(gas.as(mail('S0000001')).page({ s: session.id, k: session.code }));
  assert.equal(qr.kind, 'success');
  assert.equal(qr.requiresLocation, undefined);
  const sim = studentSim(gas, 'S0000002', {}, at(25, 121));
  assert.equal(sim.el('location-go').hidden, true, '說明卡與按鈕不出現');
  sim.el('code').value = tick(gas, session).code;
  sim.el('code').listeners.input({});
  await new Promise((resolve) => setTimeout(resolve, 400));
  await tickle();
  assert.equal(sim.geos().length, 0, '不問位置權限');
  assert.deepEqual(sim.rpcs().map((e) => [e[1], e[2].length > 1 && e[2][1] !== undefined]), [['checkInByCode', false]], '不帶位置');
  assert.equal(stateOf(gas, session, 'S0000002').state, '出席');
  assert.equal(gas.props.get('classroom_geofence'), undefined);
  assert.ok(!('setClassroomLocation' in gas.ctx) || typeof gas.ctx.setClassroomLocation !== 'function', '全系統共用的教室位置拿掉了');
});

test('QA G2：教室位置跟著每一場——另一門課不受影響；重新開放沿用原本的；亂填的位置擋下', () => {
  const { gas, bookId } = fresh();
  const demo = gas.as(TEACHER).call('createDemoBook');
  const fenced = gas.as(TEACHER).call('startSession', bookId, timed(10), FENCE);
  assert.deepEqual(fenced.locationCheck, { radiusMeters: 100 }, '老師頁看得到這一場有檢查（只給半徑，不給座標）');
  assert.ok(!JSON.stringify(fenced).includes('121'), '畫面資料不帶教室座標');
  const plain = gas.as(TEACHER).call('startSession', demo.id, timed(10));
  assert.equal(plain.locationCheck, null);
  assert.equal(gas.as(mail('S0000001')).call('checkInByCode', fenced.code, { latitude: 30, longitude: 121 }).kind, 'outsideClassroom');
  // 另一門課沒勾：不用位置就簽得進去（demo 成績簿裡有老師自己的測試帳號，回 teacherTest 表示沒被位置擋）
  assert.notEqual(gas.as(TEACHER).call('checkInByCode', plain.code).kind, 'locationRequired');

  close(gas, fenced);
  const again = gas.as(TEACHER).call('startSession', bookId, timed(10), null);
  assert.equal(again.id, fenced.id);
  assert.deepEqual(again.locationCheck, { radiusMeters: 100 }, '重新開放沿用那一場原本的設定');
  assert.equal(gas.as(mail('S0000002')).call('checkInByCode', again.code).kind, 'locationRequired');

  for (const bad of [{ latitude: 91, longitude: 0, radiusMeters: 100 }, { latitude: 25, longitude: 121, radiusMeters: 10 },
    { latitude: 25, longitude: 121, radiusMeters: 5000 }, { latitude: 'a', longitude: 121, radiusMeters: 100 }]) {
    assert.throws(() => gas.as(TEACHER).call('startSession', demo.id, timed(10), bad), /位置|半徑/);
  }
  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /這台裝置拿不到位置，這一場沒有開始。/, '老師拿不到位置：講清楚、不開成沒有基準的檢查');
  assert.match(teacher, /This device couldn’t get a location, so the roll call did not start\./);
  assert.match(teacher, /const location = byId\('location-check'\)\.checked \? await teacherLocation\(\) : null;/);
});

test('QA G3：學生端——先看到說明才問權限；範圍內簽到成功、範圍外與拿不到位置都講清楚，不會一直重試', async () => {
  const { gas, bookId } = fresh();
  const session = gas.as(TEACHER).call('startSession', bookId, timed(10), FENCE);
  for (const [sid, geo, want] of [
    ['S0000001', at(25.0002, 121.0002), 'success'],
    ['S0000002', at(25.1, 121), 'outsideClassroom'],
    ['S0000003', (ok, fail) => fail({ code: 1 }), 'locationUnavailable'],
  ]) {
    const sim = studentSim(gas, sid, { s: session.id, k: tick(gas, session).code }, geo);
    assert.equal(pageResult(sim.html).kind, 'locationRequired');
    await tickle();
    assert.equal(sim.geos().length, 0, '還沒按按鈕之前不問權限');
    assert.match(sim.el('heading').text + sim.el('message').text, /這一場會確認你是否在教室附近/);
    assert.match(sim.el('message').text, /位置只用來比對，不會存下來/);
    assert.equal(sim.el('location-go').hidden, false, '有一顆按鈕讓學生按了才問');
    sim.el('location-go').listeners.click();
    await tickle(10);
    assert.equal(sim.geos().length, 1, '只問一次，不會一直重試');
    const rpcs = sim.rpcs();
    if (want === 'locationUnavailable') {
      assert.equal(rpcs.length, 0, '拿不到位置就不送');
      assert.match(sim.el('message').text, /老師可以在名單上直接幫你標出席/);
    } else {
      assert.equal(rpcs.at(-1)[1], 'checkInForSessionByLocation');
    }
    assert.match(sim.el('heading').text, want === 'success' ? /簽到成功/ : want === 'outsideClassroom' ? /不在教室附近/ : /拿不到你的位置/);
  }
  assert.equal(stateOf(gas, session, 'S0000001').state, '出席');
  assert.equal(stateOf(gas, session, 'S0000002').state, '');
});

test('QA G4：學生的座標不寫進任何試算表、紀錄、診斷、屬性與快取', () => {
  const { gas, bookId } = fresh();
  const session = gas.as(TEACHER).call('startSession', bookId, timed(10), FENCE);
  const spots = { latitude: 25.000371, longitude: 121.000529 };
  assert.equal(gas.as(mail('S0000001')).call('checkInByCode', session.code, spots).kind, 'success');
  assert.equal(gas.as(mail('S0000002')).call('checkInForSessionByLocation', session.id, session.code, { latitude: 25.123457, longitude: 121.98765 }).kind, 'outsideClassroom');
  const everything = JSON.stringify([...gas.books.values()].map((book) => book.tabs.map((tab) => tab.data)))
    + gas.logs.join('\n') + JSON.stringify([...gas.props.entries()]) + JSON.stringify([...gas.cache.entries()]);
  for (const value of ['25.000371', '121.000529', '25.123457', '121.98765']) {
    assert.ok(!everything.includes(value), `${value} 不能出現在任何地方`);
  }
});

test('QA G5：跟其他功能一起——自動送出先拿位置、格式錯誤不變、老師手動標不受影響、快取不見照紀錄回答不問位置、到達時間照後端收到請求那一刻', async () => {
  const { gas, bookId } = fresh();
  const session = gas.as(TEACHER).call('startSession', bookId, { durationMin: 30, rotateSec: 0, lateAfterMin: 1 }, FENCE);

  // #18：手動輸入滿 6 碼自動送出——QA 第 H 輪起先不帶位置送，後端說要位置才出說明卡，按了按鈕才取位置再送
  const sim = studentSim(gas, 'S0000001', {}, at(25, 121));
  sim.el('code').value = session.code;
  sim.el('code').listeners.input({});
  await new Promise((resolve) => setTimeout(resolve, 400));
  await tickle(10);
  assert.match(sim.el('heading').text, /這一場會確認你是否在教室附近/);
  sim.el('location-go').listeners.click();
  await tickle(10);
  const order = sim.events.map((e) => e[0] === 'geo' ? 'geo' : e[1]);
  assert.deepEqual(order, ['checkInByCode', 'geo', 'checkInForSessionByLocation'], '先送碼、要位置才取、再送');
  assert.equal(JSON.stringify(sim.rpcs()[1][2][2]), JSON.stringify({ latitude: 25, longitude: 121 }), '送出的是剛拿到的位置');

  // #41：格式錯誤照舊回 format，不因為位置檢查變成別的
  assert.equal(gas.as(mail('S0000002')).call('checkInByCode', '12', { latitude: 25, longitude: 121 }).kind, 'format');
  assert.equal(gas.as(mail('S0000002')).call('checkInByCode', '12').kind, 'format');

  // 老師手動標四種狀態，跟位置無關
  for (const choice of ['出席', '遲到', '缺席', '請假']) mark(gas, session, 'S0000003', choice);
  assert.equal(stateOf(gas, session, 'S0000003').state, '請假');

  // F1：快取不見時照紀錄回答，不問位置、也不被位置擋
  gas.cache.clear();
  assert.equal(gas.as(mail('S0000001')).call('checkInByCode', session.code).kind, 'duplicate');
  assert.equal(gas.as(mail('S0000003')).call('checkInByCode', session.code).kind, 'excused');
  assert.equal(gas.as(mail('S0000001')).call('checkInByCode', session.code, { latitude: 40, longitude: 0 }).kind, 'duplicate', '已經簽到的人不會因為位置變成範圍外');

  // E1：到達時間是後端收到請求那一刻（手機取位置花的時間算在學生那邊，送出之前）；後端讀紀錄慢不會拖到遲到
  gas.setNow(session.openedAtMs + 59_000);
  const restore = onLogRead(gas, () => gas.advance(5_000));
  const late = gas.as(mail('S0000004')).call('checkInByCode', session.code, { latitude: 25, longitude: 121 });
  restore();
  assert.equal(late.status, '準時');
  assert.equal(late.time, taipeiTime(session.openedAtMs + 59_000));
});
function taipeiTime(ms) { return new Date(ms + 8 * 3600_000).toISOString().slice(11, 19); }

// ───────── QA 第 H 輪（全員複驗：立霧、秀姑巒、木瓜溪） ─────────

const fullWidth = (text) => [...text].map((ch) => /[0-9A-Za-z]/.test(ch) ? String.fromCharCode(ch.charCodeAt(0) + 0xFEE0) : ch).join('');

test('QA H1-a：兩場同開、只有一場勾位置——另一場的碼不帶位置、不問權限就簽得進去', async () => {
  const { gas, bookId } = fresh();
  const demo = gas.as(TEACHER).call('createDemoBook');
  gas.as(TEACHER).call('startSession', demo.id, timed(10), FENCE);       // 另一門課勾了位置
  const plain = gas.as(TEACHER).call('startSession', bookId, timed(10));  // 這門課沒勾
  const sim = studentSim(gas, 'S0000001', {}, (ok, fail) => fail({ code: 1 }));
  sim.el('code').value = plain.code;
  sim.el('code').listeners.input({});
  await new Promise((resolve) => setTimeout(resolve, 400));
  await tickle(10);
  assert.equal(sim.geos().length, 0, '不問位置權限');
  assert.equal(sim.rpcs().length, 1);
  assert.equal(sim.rpcs()[0][2][1], undefined, '不帶位置');
  assert.match(sim.el('heading').text, /簽到成功/);
  assert.equal(stateOf(gas, plain, 'S0000001').state, '出席');
});

test('QA H1-b：勾了位置的那一場，格式錯誤與已簽到／請假的人手動重送，看到原本的結果、不問位置', async () => {
  const { gas, bookId } = fresh();
  const session = gas.as(TEACHER).call('startSession', bookId, timed(10), FENCE);
  gas.as(mail('S0000001')).call('checkInByCode', session.code, { latitude: 25, longitude: 121 });
  mark(gas, session, 'S0000002', '請假');
  for (const [sid, code, want] of [['S0000003', '12', /簽到碼格式不對/], ['S0000001', session.code, /你已經簽到了/],
    ['S0000002', session.code, /老師已為你登記請假/]]) {
    const sim = studentSim(gas, sid, {}, (ok, fail) => fail({ code: 1 }));
    sim.el('code').value = code;
    sim.el('manual').listeners.submit({ preventDefault() {} });
    await tickle(10);
    assert.equal(sim.geos().length, 0, `${sid}：不問位置`);
    assert.match(sim.el('heading').text, want, `${sid}：看到原本的結果`);
  }
});

test('QA H1-c：初次遇到忙線、重試後才回 locationRequired——按「確認位置並簽到」真的會取位置並送出', async () => {
  const { gas, bookId } = fresh();
  const session = gas.as(TEACHER).call('startSession', bookId, timed(10), FENCE);
  // 第一次 QR 請求在後端出錯（模擬忙線），頁面用網址上的碼重試
  const original = gas.ctx.recordStudentCheckin_;
  gas.ctx.recordStudentCheckin_ = () => { throw new Error('忙線'); };
  const html = gas.as(mail('S0000001')).page({ s: session.id, k: session.code });
  gas.ctx.recordStudentCheckin_ = original;
  assert.equal(pageResult(html).kind, 'error');
  const sim = studentSim(gas, 'S0000001', { s: session.id, k: session.code }, at(25, 121));
  // studentSim 會重讀一次頁面；這裡要的是「初次結果是 error」的頁面，直接換掉初始結果再跑
  void sim;
  const sim2 = studentSimFromHtml(gas, 'S0000001', html, at(25, 121), { k: session.code });
  await new Promise((resolve) => setTimeout(resolve, 2500));
  await tickle(10);
  assert.match(sim2.el('heading').text, /這一場會確認你是否在教室附近/, '重試後進到說明卡');
  assert.equal(sim2.el('location-go').hidden, false);
  assert.equal(sim2.geos().length, 0);
  sim2.el('location-go').listeners.click();
  await tickle(10);
  assert.equal(sim2.geos().length, 1, '按了才問位置');
  assert.match(sim2.el('heading').text, /簽到成功/);
  assert.equal(stateOf(gas, session, 'S0000001').state, '出席');
});

test('QA H1-d：老師開場前就開著手動頁，之後開了要位置的一場——送出後先看到說明卡，不直接跳權限詢問；拿不到位置還能回去輸入碼', async () => {
  const { gas, bookId } = fresh();
  const sim = studentSim(gas, 'S0000001', {}, (ok, fail) => fail({ code: 1 }));   // 頁面先開著
  const session = gas.as(TEACHER).call('startSession', bookId, timed(10), FENCE);
  sim.el('code').value = session.code;
  sim.el('manual').listeners.submit({ preventDefault() {} });
  await tickle(10);
  assert.equal(sim.geos().length, 0, '還沒問權限');
  assert.match(sim.el('heading').text, /這一場會確認你是否在教室附近/);
  assert.match(sim.el('message').text, /位置只用來比對，不會存下來/);
  assert.equal(sim.el('location-go').hidden, false);
  sim.el('location-go').listeners.click();
  await tickle(10);
  assert.equal(sim.geos().length, 1);
  assert.match(sim.el('heading').text, /拿不到你的位置/);
  assert.equal(sim.el('manual').hidden, false, '輸入框還在，可以回去重新輸入碼');
});

test('QA H2：老師頁位置選項——沒勾時半徑欄停用、step 1；回到課程時勾選清掉、半徑回預設', () => {
  const { gas } = fresh();
  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /<input type="number" id="location-radius" min="50" max="500" step="1" value="100" disabled>/);
  const source = ['syncLocationOption', 'resetLocationOption'].map((name) => {
    const m = teacher.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n    \\}`));
    assert.ok(m, `老師頁少了 ${name}`);
    return m[0];
  }).join('\n');
  const els = {};
  const byId = (id) => (els[id] ??= { id, checked: false, hidden: true, disabled: true, required: false, value: '100' });
  const g = { byId };
  vm.runInNewContext(source + '\nthis.sync = syncLocationOption; this.reset = resetLocationOption;', g);
  byId('location-check').checked = true; g.sync();
  assert.equal(byId('location-radius').disabled, false);
  assert.equal(byId('location-radius').required, true);
  byId('location-radius').value = '75';
  byId('location-check').checked = false; g.sync();
  assert.equal(byId('location-radius').disabled, true, '取消勾選後停用，瀏覽器的表單檢查不會擋住開始點名');
  assert.equal(byId('location-radius').required, false);
  byId('location-check').checked = true; g.sync();
  g.reset();
  assert.equal(byId('location-check').checked, false, '回到課程時勾選清掉');
  assert.equal(byId('location-radius').value, '100');
  assert.equal(byId('location-radius').disabled, true);
  assert.equal(byId('location-radius-label').hidden, true);
  assert.match(teacher, /byId\('back'\)\.addEventListener\('click', \(\) => action\(async \(\) => \{[\s\S]{0,200}resetLocationOption\(\);/);
  // 後端收 50–500 的任何整數（75 可以）
  const { gas: g2, bookId } = fresh();
  assert.deepEqual(g2.as(TEACHER).call('startSession', bookId, timed(10), { latitude: 25, longitude: 121, radiusMeters: 75 }).locationCheck, { radiusMeters: 75 });
});

test('QA H3：簽到碼接受全形英數（全形、全形夾半形、全形小寫）；不在字母表的字照舊是格式錯誤', async () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId);
  const code = session.code;
  assert.equal(gas.as(mail('S0000001')).call('checkInByCode', fullWidth(code)).kind, 'success');
  assert.equal(gas.as(mail('S0000002')).call('checkInByCode', fullWidth(code.slice(0, 3)) + code.slice(3)).kind, 'success');
  assert.equal(gas.as(mail('S0000003')).call('checkInByCode', fullWidth(code.toLowerCase())).kind, 'success');
  assert.equal(gas.as(mail('S0000004')).call('checkInByCode', fullWidth('OOOOOO')).kind, 'format');
  assert.equal(gas.as(mail('S0000004')).call('checkInByCode', '＃＃＃＃＃＃').kind, 'format');
  // 學生頁：打全形滿 6 字也會自動送出，送出去的是半形
  const sim = studentSim(gas, 'S0000005', {});
  sim.el('code').value = fullWidth(code);
  sim.el('code').listeners.input({});
  await new Promise((resolve) => setTimeout(resolve, 400));
  await tickle(10);
  assert.equal(sim.rpcs()[0]?.[2][0], code, '送出的是半形大寫');
});

test('QA H4：用鍵盤按名單的狀態按鈕，動作結束後焦點回到同一位同學的同一顆按鈕', async () => {
  const { gas, bookId } = fresh();
  const session = start(gas, bookId);
  const teacher = gas.as(TEACHER).page({});
  const source = teacher.match(/function rosterGroup\([\s\S]*?\n    \}/)[0];
  const made = [];
  const el = (tag) => { const node = { tag, children: [], attrs: {}, listeners: {}, textContent: '', className: '',
    append(...items) { this.children.push(...items); }, setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(name, fn) { this.listeners[name] = fn; } }; made.push(node); return node; };
  let focused = null;
  const target = { focus() { focused = 'S0000002/缺席'; } };
  const g = {
    document: { createElement: el }, element: (tag, text) => Object.assign(el(tag), { textContent: text }),
    bi: (zh, en) => zh + ' ' + en, setBi() {}, statusText: (s) => s, active: { id: session.id },
    rpc: async () => ({}), showSession() {}, rosterVisible: true, loadRoster: async () => {},
    action: async (task) => { await task(); },
    byId: () => ({ querySelector: (sel) => sel === 'button[data-sid="S0000002"][data-choice="缺席"]' ? target : null }),
  };
  vm.runInNewContext(source + '\nthis.rosterGroup = rosterGroup;', g);
  g.rosterGroup(['未到', 'Absent'], [{ sid: 'S0000002', name: '', state: '' }]);
  const absent = made.find((node) => node.tag === 'button' && node.attrs['data-choice'] === '缺席');
  await absent.listeners.click();
  await tickle();
  assert.equal(focused, 'S0000002/缺席');
  const group = made.find((node) => node.className === 'mark-group');
  assert.match(group.attrs['aria-label'], /S0000002/, '姓名空白時 aria-label 用學號（H6）');
});

test('QA H5：建立點名紀錄表成功後，連結馬上出現；關掉名單時四顆篩選按鈕重設回初始', () => {
  const { gas } = fresh();
  const result = gas.as(TEACHER).call('setup');
  assert.equal(result.logUrl, `https://docs.google.com/spreadsheets/d/${result.id}/edit`, 'setup 回傳紀錄表連結');
  const teacher = gas.as(TEACHER).page({});
  assert.match(teacher, /const created = await rpc\('setup'\);\s*showLogLink\(created\.logUrl\);/);
  const m = teacher.match(/function resetRosterFilters\([\s\S]*?\n    \}/);
  assert.ok(m, '老師頁有重設篩選按鈕的函式');
  const buttons = ['all', 'present', 'excused', 'absent'].map((f) => ({ dataset: { rosterFilter: f }, attrs: {}, primary: f === 'absent',
    classList: { toggle(name, on) { if (name === 'primary') this.owner.primary = on; } }, setAttribute(k, v) { this.attrs[k] = v; }, text: '舊的（9）' }));
  buttons.forEach((b) => { b.classList.owner = b; });
  const g = { document: { querySelectorAll: () => buttons }, setBi: (b, zh, en) => { b.text = zh + ' ' + en; } };
  vm.runInNewContext(m[0] + '\nthis.reset = resetRosterFilters;', g);
  g.reset();
  assert.deepEqual(buttons.map((b) => [b.primary, b.attrs['aria-pressed'], b.text]), [
    [true, 'true', '全部 All'], [false, 'false', '已到 Present'], [false, 'false', '請假 Excused'], [false, 'false', '未到 Absent']]);
  assert.match(teacher, /if \(!visible\) \{[\s\S]{0,200}resetRosterFilters\(\);/);
});

function studentSimFromHtml(gas, sid, html, geo, urlParams) {
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const events = [];
  const textOf = (node) => (node == null ? '' : typeof node === 'string' ? node
    : (node.textContent || '') + (node.parts || node.children || []).map(textOf).join(''));
  const elements = {};
  const el = (id) => (elements[id] ??= {
    id, value: '', hidden: true, dataset: {}, listeners: {}, children: [], readOnly: false, disabled: false,
    addEventListener(name, fn) { this.listeners[name] = fn; }, remove() {}, select() {},
    replaceChildren(...items) { this.children = items; },
    requestSubmit() { this.listeners.submit({ preventDefault() {} }); },
    get text() { return this.children.map(textOf).join(' '); },
  });
  const runner = (ok) => new Proxy({}, { get: (_, name) => (...args) => {
    events.push(['rpc', name, args]);
    setTimeout(() => ok(gas.as(mail(sid)).call(name, ...args)), 0);
  } });
  const sandbox = {
    document: { getElementById: el,
      createElement: (tag) => ({ tag, textContent: '', parts: [], append(...items) { this.parts.push(...items); } }),
      createDocumentFragment: () => ({ parts: [], append(...items) { this.parts.push(...items); } }) },
    navigator: { userAgent: 'Mozilla/5.0', geolocation: geo && { getCurrentPosition(ok, fail) { events.push(['geo']); setTimeout(() => geo(ok, fail), 0); } } },
    setTimeout, clearTimeout, Math: Object.assign(Object.create(Math), { random: () => 0 }), Promise,
    google: { script: { run: { withSuccessHandler: (ok) => ({ withFailureHandler: () => runner(ok) }) },
      url: { getLocation(fn) { setTimeout(() => fn({ parameter: urlParams }), 0); } } } },
  };
  vm.createContext(sandbox);
  el('initial-result').value = JSON.stringify(pageResult(html));
  vm.runInContext(script, sandbox);
  return { el, events, rpcs: () => events.filter((e) => e[0] === 'rpc'), geos: () => events.filter((e) => e[0] === 'geo') };
}

// ───────── QA 第 I 輪：位置檢查的第二次送出用「通行紀錄」，不重驗碼、不算打錯 ─────────

const wrongCount = (gas, session, sid) => cacheValue(gas, `wrong_code_${session.id}:${sid}`) || 0;
const INSIDE = { latitude: 25.0002, longitude: 121.0001 };
const OUTSIDE = { latitude: 25.1, longitude: 121 };
const firstSend = (gas, sid, view) => gas.as(mail(sid)).call('checkInByCode', view.code);
const secondSend = (gas, sid, first, location) =>
  gas.as(mail(sid)).call('checkInForSessionByLocation', first.sessionId, first.code, location);

test('QA I：5 秒換碼、十幾秒後才帶位置送來——簽到成功、準時、時間是第一次送出的時間、不算打錯；連做幾次也不會被鎖', () => {
  const { gas, bookId } = fresh();
  const session = gas.as(TEACHER).call('startSession', bookId, { durationMin: 30, rotateSec: 5, lateAfterMin: 1 }, FENCE);
  for (const [i, sid] of ['S0000001', 'S0000002', 'S0000003', 'S0000004', 'S0000005'].entries()) {
    gas.setNow(session.openedAtMs + 50_000 + i * 1000);      // 門檻前 10 秒左右送出有效的碼
    const sentAt = gas.now();
    const first = firstSend(gas, sid, tick(gas, session));
    assert.equal(first.kind, 'locationRequired');
    gas.advance(15_000);                                       // 看說明卡、按按鈕、等定位：已經過了換碼寬限、也過了遲到門檻
    const second = secondSend(gas, sid, first, INSIDE);
    assert.equal(second.kind, 'success', `${sid}：第二次帶位置送來要成功`);
    assert.equal(second.status, '準時', '準時或遲到照第一次送出有效碼的時間');
    assert.equal(second.time, taipeiTime(sentAt));
    assert.equal(wrongCount(gas, session, sid), 0, '不算打錯');
    const row = studentRows(gas, session).find((r) => r[4] === sid);
    assert.equal(new Date(row[0]).getTime(), sentAt, '紀錄的時間是第一次送出的時間');
  }
});

test('QA I：通行紀錄過期、或場次結束後重新開放，再送就照一般驗碼（碼過期回原本的訊息）', () => {
  const { gas, bookId } = fresh();
  const session = gas.as(TEACHER).call('startSession', bookId, { durationMin: 30, rotateSec: 5, lateAfterMin: 0 }, FENCE);
  const first = firstSend(gas, 'S0000001', session);
  gas.advance(10 * 60_000);
  assert.equal(secondSend(gas, 'S0000001', first, INSIDE).kind, 'wrong', '通行紀錄過期：照一般驗碼，舊碼過期');

  const again = firstSend(gas, 'S0000002', tick(gas, session));
  assert.equal(again.kind, 'locationRequired');
  close(gas, session);
  gas.advance(1000);
  gas.as(TEACHER).call('startSession', bookId, { durationMin: 30, rotateSec: 5, lateAfterMin: 0 }, null);   // 重新開放同一場
  assert.notEqual(secondSend(gas, 'S0000002', again, INSIDE).kind, 'success', '結束前拿到的通行紀錄，重新開放後不能用');
});

test('QA I：通行紀錄綁學號與場次——別的學生、別的場次拿不到；沒送過有效碼直接帶位置來的不放行', () => {
  const { gas, bookId } = fresh();
  const demo = gas.as(TEACHER).call('createDemoBook');
  const a = gas.as(TEACHER).call('startSession', bookId, { durationMin: 30, rotateSec: 5, lateAfterMin: 0 }, FENCE);
  const b = gas.as(TEACHER).call('startSession', demo.id, { durationMin: 30, rotateSec: 5, lateAfterMin: 0 }, FENCE);
  const first = firstSend(gas, 'S0000001', a);
  assert.equal(first.kind, 'locationRequired');
  gas.advance(20_000);
  assert.notEqual(secondSend(gas, 'S0000002', first, INSIDE).kind, 'success', '別的學生不能用');
  assert.notEqual(gas.as(mail('S0000001')).call('checkInForSessionByLocation', b.id, first.code, INSIDE).kind, 'success', '別的場次不能用');
  assert.notEqual(gas.as(mail('S0000003')).call('checkInForSessionByLocation', a.id, 'ZZZZZZ', INSIDE).kind, 'success', '沒送過有效碼不放行');
  assert.equal(stateOf(gas, a, 'S0000002').state, '');
  assert.equal(stateOf(gas, a, 'S0000003').state, '');
  assert.equal(secondSend(gas, 'S0000001', first, INSIDE).kind, 'success', '本人在本場照樣可以用');
});

test('QA I：用過就作廢——同一位學生之後再送走「已經簽到」；位置不在範圍或拿不到位置時通行紀錄還在，再按一次就成功', () => {
  const { gas, bookId } = fresh();
  const session = gas.as(TEACHER).call('startSession', bookId, { durationMin: 30, rotateSec: 5, lateAfterMin: 0 }, FENCE);
  const sentAt = gas.now();
  const first = firstSend(gas, 'S0000001', session);
  gas.advance(8_000);
  assert.equal(secondSend(gas, 'S0000001', first, OUTSIDE).kind, 'outsideClassroom');
  gas.advance(8_000);
  assert.equal(secondSend(gas, 'S0000001', first, { latitude: 'x' }).kind, 'locationUnavailable');
  gas.advance(8_000);
  const ok = secondSend(gas, 'S0000001', first, INSIDE);
  assert.equal(ok.kind, 'success', '通行紀錄還在，再按一次就成功');
  assert.equal(ok.time, taipeiTime(sentAt));
  assert.equal(wrongCount(gas, session, 'S0000001'), 0);
  const rows = studentRows(gas, session).length;
  gas.advance(8_000);
  assert.equal(secondSend(gas, 'S0000001', first, INSIDE).kind, 'duplicate', '用過之後再送：已經簽到');
  assert.equal(studentRows(gas, session).length, rows, '沒有多記一列');
  assert.equal(wrongCount(gas, session, 'S0000001'), 0);
  const passes = [...gas.cache.entries()].filter(([key]) => key.startsWith('locpass_'));
  for (const [, entry] of passes) assert.ok(!/25\.|121\./.test(entry.value), '通行紀錄裡只放時間，不放座標');
});

test('QA J1：驗過通行紀錄之後、寫入之前，老師剛好結束又重新開放——舊的通行紀錄不能記成簽到成功', () => {
  const { gas, bookId } = fresh();
  const session = gas.as(TEACHER).call('startSession', bookId, { durationMin: 30, rotateSec: 5, lateAfterMin: 0 }, FENCE);
  const first = firstSend(gas, 'S0000001', session);
  assert.equal(first.kind, 'locationRequired');
  gas.advance(10_000);
  const original = gas.ctx.locationPass_;
  let fired = false;
  gas.ctx.locationPass_ = (...args) => {
    const pass = original(...args);
    if (pass && !fired) {
      fired = true;
      gas.as(TEACHER).call('closeSession', session.id);
      gas.advance(1000);
      gas.as(TEACHER).call('startSession', bookId, { durationMin: 30, rotateSec: 5, lateAfterMin: 0 }, null);
      gas.as(mail('S0000001'));
    }
    return pass;
  };
  const result = secondSend(gas, 'S0000001', first, INSIDE);
  gas.ctx.locationPass_ = original;
  assert.ok(fired, '老師的結束與重新開放真的插在驗過通行紀錄之後');
  assert.notEqual(result.kind, 'success', `舊的通行紀錄不能用（拿到 ${result.kind}）`);
  assert.equal(result.kind, 'wrong', '照一般驗碼走：舊碼在重新開放後不收');
  assert.equal(studentRows(gas, session).length, 0, '沒有記下出席');
  assert.equal(stateOf(gas, session, 'S0000001').state, '');
});
