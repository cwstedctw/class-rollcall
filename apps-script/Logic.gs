const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LEN = 6;
const GRACE_WINDOWS = 2;
const ALLOWED_DOMAIN = '@gms.ndhu.edu.tw';
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

function normSid_(s) {
  return s == null ? '' : String(s).replace(/\s/g, '').replace(/^ndhu_/i, '').toUpperCase();
}

function sidFromEmail_(email) {
  const address = String(email ?? '').replace(/\s/g, '').toLowerCase();
  return address.endsWith(ALLOWED_DOMAIN) ? normSid_(address.slice(0, -ALLOWED_DOMAIN.length)) : '';
}

function taipeiDate_(ms) {
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

function taipeiTime_(ms) {
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(11, 19);
}

/**
 * 嚴格大於 nowMs 的第一個台北 00:00（毫秒）。場次開到當天台北 24:00 為止（第七輪，規格 5.6 第 2 點）。
 * 台北沒有日光節約，固定 UTC+8；剛好是 00:00:00.000 的那一刻算新的一天，回隔天的 00:00。
 */
function taipeiDayEndMs_(nowMs) {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const local = nowMs + TAIPEI_OFFSET_MS;
  return local - (((local % DAY_MS) + DAY_MS) % DAY_MS) + DAY_MS - TAIPEI_OFFSET_MS;
}

// 第八輪（規格 5.7 第 1 點）：durationMin 0＝不限，開到當天台北 24:00；1–180＝開這麼多分鐘，最多到 24:00。
function closesAtFor_(nowMs, durationMin) {
  const dayEnd = taipeiDayEndMs_(nowMs);
  return durationMin > 0 ? Math.min(nowMs + durationMin * 60000, dayEnd) : dayEnd;
}

function windowIndex_(nowMs, openedAtMs, rotateSec) {
  return rotateSec <= 0 ? 0 : Math.max(0, Math.floor((nowMs - openedAtMs) / (rotateSec * 1000)));
}

function codeFromBytes_(bytes) {
  let code = '';
  for (let i = 0; i < CODE_LEN; i++) {
    code += CODE_ALPHABET[(bytes[i] & 0xff) % CODE_ALPHABET.length];
  }
  return code;
}

function codeFor_(session, w, hmacFn) {
  return codeFromBytes_(hmacFn(session.id + ':' + w, session.secret));
}

/**
 * 學生輸入的碼整理成比對用的樣子：全形英數字轉半形（中文輸入法切到全形打的 ＡＢ２３ＣＤ，QA 第 H 輪），
 * 拿掉空白（含全形空白），轉大寫。學生頁送出前用同一套規則。
 */
function cleanCode_(input) {
  return String(input ?? '')
    .replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
    .replace(/\s/g, '').toUpperCase();
}

function checkCode_(input, session, nowMs, hmacFn) {
  const code = cleanCode_(input);
  if (code.length !== CODE_LEN || [...code].some(char => !CODE_ALPHABET.includes(char))) {
    return { ok: false, reason: 'format' };
  }
  const current = windowIndex_(nowMs, session.openedAtMs, session.rotateSec);
  for (let w = current; w >= Math.max(0, current - GRACE_WINDOWS); w--) {
    if (code === codeFor_(session, w, hmacFn)) return { ok: true, reason: '' };
  }
  return { ok: false, reason: 'wrong' };
}

function sessionPhase_(session, nowMs) {
  if (session.status !== 'open') return 'closed';
  return nowMs >= session.closesAtMs ? 'expired' : 'open';
}

function arrivalStatus_(session, nowMs) {
  return session.lateAfterMin > 0 && nowMs > session.openedAtMs + session.lateAfterMin * 60000
    ? '遲到' : '準時';
}

function findDateColumn_(headerRow, dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return -1;
  let found = -1;
  for (let col = 2; col < headerRow.length; col++) {
    const header = headerRow[col];
    const value = Object.prototype.toString.call(header) === '[object Date]' && Number.isFinite(header.getTime())
      ? taipeiDate_(header.getTime()) : String(header ?? '').trim();
    if (value !== dateStr) continue;
    if (found !== -1) return -1;
    found = col;
  }
  return found;
}

function rosterFromRows_(rows) {
  const list = [];
  const dup = new Set();
  const seen = new Set();
  rows.forEach((cells, row) => {
    const sid = normSid_(cells[0]);
    if (!sid) return;
    if (seen.has(sid)) {
      dup.add(sid);
      return;
    }
    seen.add(sid);
    list.push({ sid, name: String(cells[1] ?? ''), row });
  });
  return { list, dup: [...dup] };
}

/**
 * Issue #24：學生這門課累計出席幾場、其中遲到幾場。
 * rows＝紀錄表「簽到」分頁的資料列（不含表頭）：時間、場次ID、成績簿名稱、日期、學號、姓名、狀態、來源。
 * 每一場分開用 presentSet_ 判斷，所以老師標的狀態都照最後的決定算：出席算出席、不算遲到；遲到兩個都算；缺席、請假不算出席。
 */
function attendanceTotals_(rows, bookName, sid) {
  const target = normSid_(sid);
  const bySession = {};
  for (const row of rows) {
    if (String(row[2]) !== String(bookName) || normSid_(row[4]) !== target) continue;
    const id = String(row[1]);
    (bySession[id] = bySession[id] || []).push({ timeMs: new Date(row[0]).getTime(), sid: row[4], status: row[6] });
  }
  let totalCount = 0;
  let lateCount = 0;
  Object.keys(bySession).forEach(id => {
    // 先照時間排序再判（立霧複驗 F2）：學生的到達時間比寫入早（E1），列的順序不一定是時間順序；名單也是照時間判的。
    const records = bySession[id].sort((a, b) => a.timeMs - b.timeMs);
    const record = presentSet_(records)[target];
    if (!record) return;
    totalCount += 1;
    if (isLateStatus_(record.status)) lateCount += 1;
  });
  return { totalCount, lateCount };
}

/**
 * 學生簽到成功後附帶的兩個數字（QA 整合 PR #45 與 PR #28）：
 *   presentCount＝這一場名冊上目前已簽到幾人；totalCount／lateCount＝這位學生這門課累計出席幾場、其中遲到幾場。
 * rows＝「簽到」分頁整張的資料列（不含表頭），呼叫的人只讀一次，兩個數字都從這裡算。
 */
function checkinExtras_(rows, session, roster, sid) {
  const mine = rows.filter(row => row[1] === session.id)
    .map(row => ({ timeMs: new Date(row[0]).getTime(), sid: normSid_(row[4]), status: row[6] }))
    .sort((a, b) => a.timeMs - b.timeMs);
  const presentCount = summary_(roster, presentSet_(mine)).present;
  return Object.assign({ presentCount }, attendanceTotals_(rows, safeCell_(session.bookName), sid));
}

/**
 * 老師在名單上按的四種狀態，寫進「簽到」分頁狀態欄的字（QA 整合 PR #23、#57，Issue #20、#37）。
 * 出席、缺席沿用原本的「老師補登」「老師取消」，舊的紀錄照樣看得懂。
 * 成績簿那一格：出席、遲到寫 1，缺席寫 0，請假寫「請假」兩個字（Ted 平常就是這樣手動打的）。
 */
const TEACHER_MARKS = { '出席': '老師補登', '遲到': '老師補登遲到', '缺席': '老師取消', '請假': '老師請假' };
const TEACHER_PRESENT_ = ['老師補登', '老師補登遲到'];
const TEACHER_NOT_PRESENT_ = ['老師取消', '老師請假'];

function isTeacherMark_(status) {
  return TEACHER_PRESENT_.includes(status) || TEACHER_NOT_PRESENT_.includes(status);
}

/** 學生自己掃到遲到，或老師標成遲到。 */
function isLateStatus_(status) {
  return status === '遲到' || status === '老師補登遲到';
}

/**
 * 每一位學生在這一場「老師最後一次手動決定」的那一筆紀錄（沒有就不在裡面）。
 * 老師的決定一律算數到老師下一次改它為止：四種狀態之間可以互相改來改去，學生自己再掃不會蓋過去。
 */
function teacherDecisions_(checkins) {
  const decisions = new Map();
  for (const checkin of checkins) {
    const sid = normSid_(checkin.sid);
    if (sid && isTeacherMark_(checkin.status)) decisions.set(sid, checkin);
  }
  return decisions;
}

function presentSet_(checkins) {
  const present = {};
  const decided = new Set();
  for (const checkin of checkins) {
    const sid = normSid_(checkin.sid);
    if (!sid) continue;
    if (TEACHER_NOT_PRESENT_.includes(checkin.status)) {
      decided.add(sid);
      delete present[sid];
    } else if (TEACHER_PRESENT_.includes(checkin.status)) {
      decided.add(sid);
      present[sid] = checkin;
    } else if (!decided.has(sid) && (checkin.status === '準時' || checkin.status === '遲到')) {
      present[sid] = checkin;
    }
  }
  return present;
}

function decidedAs_(checkins, status) {
  const found = new Set();
  teacherDecisions_(checkins).forEach((checkin, sid) => {
    if (checkin.status === status) found.add(sid);
  });
  return found;
}

/**
 * 老師最後一次手動決定是「缺席」（老師取消）的學號（2026-11-24 即時寫入用）。
 * 判法與 presentSet_ 同一套：老師標缺席之後，學生自己再掃不算數，只有老師改成別的狀態能改回來。
 */
function cancelledSids_(checkins) {
  return decidedAs_(checkins, '老師取消');
}

/** 老師最後一次手動決定是「請假」的學號。學生自己再掃不算數。 */
function excusedSids_(checkins) {
  return decidedAs_(checkins, '老師請假');
}

/**
 * 這一場曾經透過點名網頁設過「老師請假」的學號。
 * 成績簿那一格是「請假」時，只有這些人的可以改掉；老師自己在試算表打的「請假」（紀錄裡沒有對應的老師請假）照舊不碰。
 */
function everExcusedSids_(checkins) {
  const seen = new Set();
  for (const checkin of checkins) {
    if (checkin.status !== '老師請假') continue;
    const sid = normSid_(checkin.sid);
    if (sid) seen.add(sid);
  }
  return seen;
}

/** 成績簿日期欄一格的狀態：blank 空白、zero 0、one 1、other 其他內容（文字、公式、別的數字）。 */
function cellState_(value) {
  if (blankCell_(value)) return 'blank';
  if (value === 0 || value === '0') return 'zero';
  if (value === 1 || value === '1') return 'one';
  return 'other';
}

/**
 * 即時寫入的場次，日期欄每一格該改成什麼（只算，不寫）。
 *   出席（含遲到）→ 1；老師標缺席 → 0；老師標請假 →「請假」；沒簽到的人平常不動，結束點名（final）時空白補成 0。
 *   沒簽到、格子卻是 1＝老師自己在試算表填的，保留不動（kept 計數）。
 *   格子是 0、1、空白以外的內容一律不碰（blocked 記下列號）。唯一的例外：格子是「請假」、而且這一場老師在網頁上替這位
 *   學生設過請假（everExcused），那個「請假」是網頁寫的，可以改成老師現在選的狀態（QA 整合 PR #23）。
 */
function liveChanges_(rows, col, roster, present, cancelled, final, excused = new Set(), everExcused = new Set()) {
  const changes = [];
  const blocked = [];
  let kept = 0;
  let ones = 0;
  roster.forEach(person => {
    const raw = rows[person.row][col];
    const state = cellState_(raw);
    const isExcused = excused.has(person.sid);
    const canReplaceExcused = raw === '請假' && everExcused.has(person.sid);
    if (isExcused && raw === '請假') return;
    if (state === 'other' && !canReplaceExcused) {
      blocked.push(person.row);
      return;
    }
    let target = null;
    if (hasAttendance_(present, person.sid)) target = 1;
    else if (isExcused) target = '請假';
    else if (cancelled.has(person.sid)) target = 0;
    else if (final && state === 'blank') target = 0;
    else if (state === 'one') kept++;
    const already = target === 1 ? state === 'one' : target === 0 ? state === 'zero' : false;
    if (target !== null && !already) {
      changes.push(canReplaceExcused
        ? { row: person.row, value: target, fromExcused: true }
        : { row: person.row, value: target });
    }
    if (target === 1) ones++;
  });
  return { changes, blocked, kept, ones };
}

/** 「名冊上誰出席、誰被老師取消、誰請假」的指紋；跟上次寫進成績簿時的不一樣，就代表有東西還沒寫。 */
function liveSignature_(roster, present, cancelled, excused = new Set()) {
  const here = roster.filter(person => hasAttendance_(present, person.sid)).map(person => person.sid);
  const gone = roster.filter(person => !hasAttendance_(present, person.sid) && cancelled.has(person.sid))
    .map(person => person.sid);
  const leave = roster.filter(person => !hasAttendance_(present, person.sid) && excused.has(person.sid))
    .map(person => person.sid);
  const text = here.join(',') + '|' + gone.join(',') + (leave.length ? '|' + leave.join(',') : '');
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return here.length + ':' + gone.length + (leave.length ? ':' + leave.length : '') + ':' + hash.toString(36);
}

/** 給畫面看的雙語訊息：第一行中文、第二行英文。每則訊息固定兩行，訊息之間也用換行接。 */
function bi_(zh, en) {
  return zh + '\n' + en;
}

/** 從雙語訊息取出中文那幾行（寫進點名紀錄試算表的備註用）。 */
function zhOnly_(text) {
  return String(text == null ? '' : text).split('\n').filter((_, index) => index % 2 === 0).join(' ');
}

function planColumnWrite_(headerRow, rows, dateStr, present) {
  const col = findDateColumn_(headerRow, dateStr);
  if (col < 0) return { kind: 'missing' };

  const filled = rows.reduce((count, row) => count + Number(!blankCell_(row[col])), 0);
  if (filled) {
    const upgrades = [];
    rows.forEach((cells, row) => {
      const sid = normSid_(cells[0]);
      const value = cells[col];
      if (sid && hasAttendance_(present, sid) && (blankCell_(value) || value === 0 || value === '0')) {
        upgrades.push({ row, sid });
      }
    });
    return { kind: 'occupied', col, filled, upgrades };
  }

  const roster = rosterFromRows_(rows).list;
  const counts = summary_(roster, present);
  let end = rows.length;
  while (end > 0 && !normSid_(rows[end - 1][0])) end--;
  const values = rows.slice(0, end).map(cells => {
    const sid = normSid_(cells[0]);
    return [sid ? Number(hasAttendance_(present, sid)) : ''];
  });
  return {
    kind: 'fill', col, values, rosterCount: counts.total, presentCount: counts.present,
    absent: counts.absent.map(person => person.sid),
  };
}

function blankCell_(value) {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

function hasAttendance_(present, sid) {
  return Object.prototype.hasOwnProperty.call(present, sid);
}

function verifyColumn_(expected, actual) {
  const mismatches = [];
  for (let row = 0; row < Math.max(expected.length, actual.length); row++) {
    if (row >= expected.length || row >= actual.length ||
        comparableCell_(expected[row][0]) !== comparableCell_(actual[row][0])) {
      mismatches.push(row);
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

function comparableCell_(value) {
  if (value == null) return '';
  if (value === '0' || value === '1') return Number(value);
  return value;
}

function summary_(roster, present) {
  const absent = roster.filter(person => !hasAttendance_(present, normSid_(person.sid)))
    .map(({ sid, name }) => ({ sid, name }));
  return { total: roster.length, present: roster.length - absent.length, absent };
}

function safeCell_(s) {
  if (typeof s !== 'string') return s;
  return s.replace(/^[=+@-]/, char => '＝＋－＠'['=+-@'.indexOf(char)]);
}

/**
 * 把 Apps Script 網頁應用程式的網址整理成兩種（2026-11-18 第四輪）：
 *   generic＝任何 Google 帳號都走得通的網址，QR 用這個——非東華帳號才進得了我們自己的說明頁；
 *   domain ＝帶東華網域的網址，Google 會自動挑（或要求登入）東華帳號，「用東華帳號簽到」按鈕用這個。
 * 不是 Apps Script 網址（例如本機預覽）就原樣回傳。
 */
function publicUrls_(url) {
  const text = String(url == null ? '' : url);
  const m = text.match(/^https:\/\/script\.google\.com\/(?:a\/(?:macros\/[^/]+|[^/]+\/macros)\/|macros\/)s\/([\w-]+)\/(exec|dev)(.*)$/);
  if (!m) return { generic: text, domain: text };
  const tail = 's/' + m[1] + '/' + m[2] + m[3];
  return {
    generic: 'https://script.google.com/macros/' + tail,
    domain: 'https://script.google.com/a/macros/' + ALLOWED_DOMAIN.slice(1) + '/' + tail,
  };
}
