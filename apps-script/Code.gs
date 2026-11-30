// 第八輪加回「開放幾分鐘」（規格 5.7 第 1 點）：durationMin 0＝不限（開到當天台北 24:00），1–180＝分鐘數。
const DEFAULT_OPTIONS_ = { durationMin: 10, rotateSec: 20, lateAfterMin: 0 };
// 收場次時離結束不到這麼久，先等晚到的簽到落地再讀紀錄（規格 5.7 第 5 點）。
const SETTLE_MS_ = 2500;
// 定位簽到（PR #42、Issue #27，QA 第 G 件）：預設關閉；老師在「開始點名」勾了才在那一場存教室中心與半徑。
// 半徑預設 100 公尺、可設 50–500：手機在室內的定位誤差常有幾十公尺，太小會把人在教室的同學擋掉；太大就等於沒檢查。
const LOCATION_RADIUS_ = { initial: 100, min: 50, max: 500 };
// 指令碼屬性的快照：一次執行（一個網頁請求或一次老師操作）只讀一次，之後都從這裡拿。
// 讀寫屬性每次約 0.05–0.15 秒（2026-11-24 實測），老師頁開機原本要讀三十幾次。
// 等過鎖、睡過、或隔了一段時間要再確認場次狀態之前，先呼叫 staleProps_() 讓它重讀。
let propsSnapshot_ = null;
const WRONG_CODE_TTL_SEC_ = 600;
const LOG_HEADERS_ = {
  '場次': ['場次ID', '成績簿名稱', '成績簿ID', '日期', '開始時間', '結束時間', 'QR秒數', '遲到分鐘', '狀態', '名冊人數', '簽到人數', '寫入結果', '備註'],
  '簽到': ['時間', '場次ID', '成績簿名稱', '日期', '學號', '姓名', '狀態', '來源'],
  '寫入備份': ['時間', '場次ID', '成績簿ID', '欄名', '舊值JSON', '新值JSON', '回讀結果'],
};

function doGet(e) {
  const params = e && e.parameter ? e.parameter : {};
  const email = activeEmail_();
  if (params.s === undefined && params.k === undefined && isTeacher_(email)) {
    return HtmlService.createTemplateFromFile('Teacher').evaluate()
      .setTitle('課堂點名').addMetaTag('viewport', 'width=device-width, initial-scale=1');
  }

  const viaQr = params.s !== undefined || params.k !== undefined;
  // from 只接受 'switch'（「用東華帳號簽到」按鈕帶的），其他值一律當成沒帶（規格 5.6 第 10 點）。
  const from = params.from === 'switch' ? 'switch' : '';
  let result = studentResult_(sidFromEmail_(email) ? 'manual' : 'unauthorized');
  if (viaQr) {
    result = studentRequest_(() => checkInForSession_(email, params.s, params.k));
  }
  // 非東華帳號：附上「用東華帳號簽到」按鈕要去的網址（帶東華網域，Google 會挑或要求登入東華帳號）。
  if (result.kind === 'unauthorized') {
    result.switchUrl = switchUrl_(params);
    // 按過那顆按鈕回來還是認不出來：學生頁改講「請舉手找老師補登」。
    if (from === 'switch') result.switchFailed = true;
  }
  logStudent_(viaQr ? 'qr' : 'page', result.kind, email, from, viaQr ? params.s : '');
  const page = HtmlService.createTemplateFromFile('Student');
  page.initialResult = result;
  return page.evaluate().setTitle('課堂簽到')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function checkInByCode(code, location) {
  let email = '';
  let matchedId = '';
  const result = studentRequest_(() => {
    email = activeEmail_();
    const sid = sidFromEmail_(email);
    if (!sid) return studentResult_('unauthorized');

    const now = Date.now();
    const open = openSessions_().filter(s => sessionPhase_(s, now) === 'open');
    const checks = open.map(s => ({ session: s, check: checkCode_(code, s, now, hmac_) }));
    const matches = checks.filter(item => item.check.ok).map(item => item.session);
    if (matches.length > 1) return studentResult_('ambiguous');
    if (matches.length === 1) {
      matchedId = matches[0].id;
      const recorded = recordStudentCheckin_(matches[0], email, sid, '手動碼', now, location);
      // 比對到的這一場要位置、而且要新記一列（QA 第 H 輪）：把那一場與那個碼帶回學生頁，按了「確認位置並簽到」再送一次。
      if (recorded.kind === 'locationRequired') Object.assign(recorded, { sessionId: matchedId, code: cleanCode_(code) });
      return recorded;
    }
    if (!open.length) return studentResult_('closed');
    if (checks[0].check.reason === 'format') return studentResult_('format');

    let available = false;
    open.forEach(s => {
      if (!recordWrongCode_(s.id, sid)) available = true;
    });
    return studentResult_(available ? 'wrong' : 'rateLimited');
  });
  logStudent_('code', result.kind, email, '', matchedId);
  return result;
}

function checkInForSessionByLocation(id, code, location) {
  let email = '';
  const result = studentRequest_(() => {
    email = activeEmail_();
    return checkInForSession_(email, id, code, location);
  });
  logStudent_('qr', result.kind, email, '', id);
  return result;
}

// 老師開場時帶進來的教室位置：沒勾（null／undefined）就是不檢查；有帶就要是合理的經緯度與半徑。
function geofenceFrom_(location) {
  if (location == null) return null;
  const lat = Number(location.latitude);
  const lon = Number(location.longitude);
  const radius = location.radiusMeters == null ? LOCATION_RADIUS_.initial : Number(location.radiusMeters);
  if (typeof location !== 'object' || !Number.isFinite(lat) || lat < -90 || lat > 90 ||
      !Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new Error(bi_('拿到的位置不正確，這一場沒有開始。請重新整理後再試，或取消勾選位置檢查。',
      'The location looks wrong, so the roll call did not start. Reload and try again, or untick the location check.'));
  }
  if (!Number.isInteger(radius) || radius < LOCATION_RADIUS_.min || radius > LOCATION_RADIUS_.max) {
    throw new Error(bi_('範圍半徑請設 ' + LOCATION_RADIUS_.min + ' 到 ' + LOCATION_RADIUS_.max + ' 公尺。',
      'Set the radius to ' + LOCATION_RADIUS_.min + '–' + LOCATION_RADIUS_.max + ' metres.'));
  }
  return { lat, lon, radiusMeters: radius };
}

// 這一場有勾位置檢查時，比對學生的位置：沒帶位置回 locationRequired（學生頁會先取位置再送一次），
// 帶了但不是座標回 locationUnavailable，超出範圍回 outsideClassroom，在範圍內回 null。座標只在這裡算，不存。
function locationResult_(session, location) {
  const fence = session.geofence;
  if (!fence) return null;
  if (location == null) return studentResult_('locationRequired');
  const lat = typeof location === 'object' ? Number(location.latitude) : NaN;
  const lon = typeof location === 'object' ? Number(location.longitude) : NaN;
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    return studentResult_('locationUnavailable');
  }
  const radians = degrees => degrees * Math.PI / 180;
  const dLat = radians(lat - fence.lat);
  const dLon = radians(lon - fence.lon);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(fence.lat)) * Math.cos(radians(lat)) * Math.sin(dLon / 2) ** 2;
  const metres = 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return metres <= fence.radiusMeters ? null : studentResult_('outsideClassroom');
}

// 學生每一次請求記一行診斷（規格 5.6 第 9 點）：有人說登入了還是簽不到時，從執行項目頁看他拿到哪一種結果。
// 只記帳號種類與場次 ID 前 8 碼，不記 email、學號、姓名。記錄失敗不影響簽到。
function logStudent_(via, kind, email, from, sessionId) {
  try {
    const address = String(email || '').trim().toLowerCase();
    const acct = !address ? 'none' : address.endsWith(ALLOWED_DOMAIN) ? 'ndhu' : 'other';
    // 只有長得像場次 ID（UUID）的才記前 8 碼。網址上的 s 是使用者可以亂填的，填成學號也不能被記下來（立霧複驗）。
    const id = typeof sessionId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId) ? sessionId.slice(0, 8) : '';
    console.log(JSON.stringify({ ev: 'student', via, kind: String(kind || ''), acct, from: from || '', ses: id }));
  } catch (err) {
    // 診斷紀錄只是輔助。
  }
}

function teacherBoot() {
  requireTeacher_();
  const toRecover = openSessions_().concat(recentSessions_())
    .filter(s => s.logPending || (s.liveStopped && s.status === 'open') ||
      sessionPhase_(s, Date.now()) === 'expired');
  if (toRecover.length) {
    locked_(() => toRecover.forEach(s => {
      // 前面收場次時，「之前的點名」超過 12 場會把最舊的清掉；清掉的就跳過，不能讓老師頁載不起來（立霧複驗）。
      const fresh = readSession_(s.id);
      if (!fresh) return;
      if (sessionPhase_(fresh, Date.now()) === 'expired') {
        collectSessionLocked_(fresh);
        return;
      }
      if (fresh.liveStopped) {
        // 第七輪沒有「結束點名」可以補寫了：老師重新載入這一頁，就讓停掉的即時寫入再試一次。
        // 成績簿還是對不上的話，下一次背景同步會再停下來並顯示原因。
        fresh.liveStopped = false;
        fresh.liveFails = 0;
        fresh.liveError = '';
        storeSession_(fresh);
      }
      if (fresh.logPending) finishSessionUpdate_(fresh);
    }));
  }
  const closed = recentSessions_();
  const demoIds = demoBookIds_(false);
  return Object.assign(courseCatalog_(), {
    openSessions: openSessions_().map(s => sessionView_(s)),
    closedSessions: closed.map(s => sessionView_(s)),
    // 老師頁用這個數字決定要不要出現「清掉測試場次」按鈕。
    testSessionCount: closed.filter(s => demoIds.has(s.bookId)).length,
    defaults: readOptions_(),
    needsGradeFolder: !prop_('GRADE_FOLDER_ID'),
    // Issue #56：老師頁首頁「打開點名紀錄」的連結。只在老師的開機資料裡給（requireTeacher_ 之後），學生端拿不到。
    // 用 ID 組網址，不另外開一次試算表。
    logUrl: logSheetUrl_(),
  });
}

function logSheetUrl_() {
  const id = prop_('LOG_SHEET_ID');
  return id && /^[\w-]{1,150}$/.test(id) ? 'https://docs.google.com/spreadsheets/d/' + id + '/edit' : '';
}

// 測試用成績簿（createDemoBook 建的那個資料夾裡的試算表）的 ID。
function demoBookIds_(refresh) {
  const folderId = prop_('DEMO_GRADE_FOLDER_ID');
  if (!folderId) return new Set();
  try {
    return new Set(coursesInFolder_(folderId, refresh).map(course => course.id));
  } catch (err) {
    return new Set();   // 資料夾讀不到就當成沒有測試成績簿，什麼都不清
  }
}

// 只把「測試用成績簿、而且已經結束」的場次從老師頁的清單拿掉（2026-11-18 Ted：can clean this）。
// 真的課、還開著的場次都不碰；點名紀錄試算表裡的列也不動，那是紀錄。
function clearTestSessions() {
  requireTeacher_();
  return locked_(() => {
    const demoIds = demoBookIds_(true);
    const keep = [];
    const removed = [];
    idList_('recent_ids').forEach(id => {
      const session = readSession_(id);
      if (session && session.status === 'closed' && demoIds.has(session.bookId)) removed.push(id);
      else keep.push(id);
    });
    if (removed.length) {
      setProps_({ recent_ids: JSON.stringify(keep) });
      removed.forEach(id => deleteProp_('sess_' + id));
    }
    return { removed: removed.length };
  });
}

function saveGradeFolder(urlOrId) {
  requireTeacher_();
  const input = String(urlOrId || '').trim();
  const url = input.match(/^https:\/\/drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?)?folders\/([\w-]+)(?:[/?#].*)?$/i);
  const id = url ? url[1] : input;
  if (!/^[\w-]{1,150}$/.test(id)) {
    throw new Error(bi_('請輸入 Google 雲端硬碟的資料夾網址或 ID。', 'Enter a Google Drive folder URL or ID.'));
  }
  return locked_(() => {
    try {
      coursesInFolder_(id, true);
    } catch (err) {
      throw new Error(bi_('無法讀取成績簿資料夾，請確認網址和存取權限。',
        'Can\u2019t read that gradebook folder. Check the URL and sharing permissions.'));
    }
    setProps_({ GRADE_FOLDER_ID: id });
    return courseCatalog_();
  });
}

// location：老師勾了「確認學生在教室附近」才有，是老師裝置當下的 { latitude, longitude, radiusMeters }。
// 只存在這一場；今天已經開過的那一場重新開放時沿用它原本的設定，這次帶的不管。
function startSession(bookId, opts, location) {
  requireTeacher_();
  const settings = options_(opts);
  const geofence = geofenceFrom_(location);

  return locked_(() => {
    const course = courseCatalog_().courses.find(item => item.id === bookId);
    if (!course) throw new Error(bi_('請選擇成績簿清單中的課程。', 'Choose a course from the gradebook list.'));
    // 一門課一天一場（規格 5.6 第 1 點、5.7 第 6 點）：今天已經開著、時間沒到就回到那一場（設定不變）；
    // 昨天以前的、或時間已經到了的，先收起來。今天的那一場已經收起來了，就重新打開它，不另開新的。
    const existing = openSessions_().find(s => s.bookId === bookId);
    if (existing) {
      if (existing.date === taipeiDate_(Date.now()) && sessionPhase_(existing, Date.now()) === 'open') {
        return sessionView_(existing);
      }
      collectSessionLocked_(existing);
    }
    const today = recentSessions_().find(s => s.bookId === bookId && s.date === taipeiDate_(Date.now()));
    if (today) return reopenSessionLocked_(today, settings);

    const log = logBook_(true);
    const now = Date.now();
    const date = taipeiDate_(now);
    const grade = readGrade_(bookId, date);
    const roster = rosterFromRows_(grade.rows);
    const initial = planColumnWrite_(grade.header, grade.rows, date, {});
    const warnings = [];
    if (initial.kind === 'missing') {
      warnings.push(bi_('成績簿沒有今天這一欄，照樣可以點名，結果只留在紀錄表。',
        'The gradebook has no column for today. Roll call still works; results stay in the roll-call log.'));
    } else if (initial.kind === 'occupied') {
      warnings.push(bi_('今天這欄已經有資料：簽到的人會補成 1，其他格子不動。',
        'Today’s column already has data. Students who check in will be set to 1; other cells stay as they are.'));
    }
    if (roster.dup.length) {
      warnings.push(bi_('名冊有重複學號，簽到與寫入以第一筆為準。',
        'The roster has duplicate student IDs. Check-ins and writes use the first one.'));
    }

    const session = {
      id: Utilities.getUuid(),
      bookId,
      bookName: course.name,
      date,
      openedAtMs: now,
      closesAtMs: closesAtFor_(now, settings.durationMin),
      durationMin: settings.durationMin,
      rotateSec: settings.rotateSec,
      lateAfterMin: settings.lateAfterMin,
      secret: Utilities.getUuid() + Utilities.getUuid(),
      status: 'open',
      written: '',
      rosterCount: roster.list.length,
      logBookId: log.getId(),
      checkinStartRow: log.getSheetByName('簽到').getLastRow() + 1,
      logStartRow: log.getSheetByName('場次').getLastRow() + 1,
      warning: warnings.join('\n'),
      // 找得到當天那一欄就邊點名邊寫成績簿（第七輪起不再要求整欄空白，規格 5.6 第 4 點）。
      // 只會把出席的人寫成 1、老師取消的寫成 0，不再整欄補 0，所以原本就有資料的欄不會被蓋掉。
      live: initial.kind !== 'missing',
      liveSig: liveSignature_(roster.list, {}, new Set()),
      liveSynced: 0,
      geofence,
    };
    log.getSheetByName('場次').appendRow(sessionLogRow_(session));
    SpreadsheetApp.flush();
    storeSession_(session, {
      open_ids: JSON.stringify(idList_('open_ids').concat(session.id)),
      rollcall_options: JSON.stringify(settings),
    });
    cacheRoster_(session, roster.list);
    return sessionView_(session, 0);
  });
}

function teacherTick(sessionId) {
  requireTeacher_();
  const session = requiredSession_(sessionId);
  if (sessionPhase_(session, Date.now()) === 'expired') {
    return locked_(() => {
      // 立霧複驗 #1（第八輪）：排鎖的這段時間，別的分頁可能已經把它收起來又重新打開了（同一個 ID）。
      // 拿到鎖之後用最新的狀態再判一次，還是過期才收，不然會把剛重新打開的場次關掉。
      const fresh = requiredSession_(sessionId);
      return sessionPhase_(fresh, Date.now()) === 'expired' ? collectSessionLocked_(fresh) : sessionView_(fresh);
    });
  }
  return sessionView_(session);
}

// 老師頁在背景呼叫：把還沒進成績簿的簽到寫進去（即時寫入）。
// 簽到那條路不寫成績簿——學生掃碼要快，而且同時好幾個人寫同一欄不安全；統一由這裡排鎖、一次寫。
// 回傳 null＝這次沒做（別的老師操作正在進行、場次已結束、或這一場不是即時寫入），老師頁下一輪再問。
function syncLive(sessionId) {
  requireTeacher_();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1500)) return null;
  try {
    staleProps_();
    const session = requiredSession_(sessionId);
    if (!session.live || session.liveStopped || sessionPhase_(session, Date.now()) !== 'open') return null;
    return sessionView_(session, liveSync_(session));
  } finally {
    lock.releaseLock();
  }
}

// 把「紀錄表上已經出席或被老師取消、成績簿還沒跟上」的格子寫進成績簿。呼叫的人要先拿到指令碼鎖。
// 只會動當天那一欄、名冊上的列：出席→1、老師取消→0，其他格子不碰。回傳名冊上目前的出席人數。
function liveSync_(session) {
  const checkins = readCheckins_(session, sessionLogBook_(session));
  const present = presentSet_(checkins);
  const cancelled = cancelledSids_(checkins);
  const excused = excusedSids_(checkins);
  const everExcused = everExcusedSids_(checkins);
  let roster = rosterFor_(session);
  try {
    const grade = readGrade_(session.bookId, session.date);
    if (grade.col < 0) {
      throw gradeWriteError_(bi_('成績簿的日期欄已變更。', 'The date column in the gradebook has changed.'));
    }
    roster = rosterFromRows_(grade.rows).list;
    cacheRoster_(session, roster);
    const plan = liveChanges_(grade.rows, grade.col, roster, present, cancelled, false, excused, everExcused);
    writeGradeColumn_(session, grade, plan.changes, 'live');
    session.liveSig = liveSignature_(roster, present, cancelled, excused);
    session.liveSynced = plan.ones;
    // 格子裡已經是別的內容而沒寫的格數：投影頁要講出來，不然老師不知道有人沒寫進去（立霧複驗 #5）。
    session.liveBlocked = plan.blocked.length;
    session.liveError = '';
    session.liveFails = 0;
    session.mismatches = [];
  } catch (err) {
    // 成績簿被改動（欄位、名冊、格子內容）就停掉這一場的即時寫入；偶發的讀寫錯誤連續三次才停。
    // 停掉不影響簽到。老師重新載入老師頁會再試一次（teacherBoot）；隔天收這一場時也會照紀錄補寫。
    session.liveFails = (session.liveFails || 0) + 1;
    if (err.rollcallWrite || session.liveFails >= 3) {
      session.liveStopped = true;
      session.liveError = [
        err.rollcallWrite ? err.message
          : bi_('即時寫入成績簿時發生錯誤。', 'Something went wrong while updating the gradebook live.'),
        bi_('即時寫入已停止，簽到照常；重新整理這一頁會再試一次，隔天開老師頁時也會補寫。',
          'Live update has stopped. Check-in still works. Reload this page to try again; the gradebook is also updated when you open this page on a later day.'),
      ].join('\n');
    }
  }
  storeSession_(session);
  return summary_(roster, present).present;
}

// 第八輪加回（規格 5.7 第 3、4、8 點）。第七輪拿掉過，因為那時結束會補 0、擋住晚到的人；現在結束只是不再收新的簽到。
function extendSession(sessionId, minutes) {
  requireTeacher_();
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 180) {
    throw new Error(bi_('延長時間請輸入 1 到 180 分鐘。', 'Extension must be 1 to 180 minutes.'));
  }
  return locked_(() => {
    const session = requiredSession_(sessionId);
    if (sessionPhase_(session, Date.now()) !== 'open') return collectSessionLocked_(session);
    // 不限時間的場次本來就開到 24:00，沒有可以延長的。
    if (!(session.durationMin > 0)) return sessionView_(session);
    session.closesAtMs = Math.min(session.closesAtMs + minutes * 60000, taipeiDayEndMs_(session.openedAtMs));
    finishSessionUpdate_(session);
    return sessionView_(session);
  });
}

// 收場次的函式會把結束時間設成現在、狀態存成 closed（從這一刻起學生端拒收），等 2.5 秒再做最後一次同步。
function closeSession(sessionId) {
  requireTeacher_();
  return locked_(() => collectSessionLocked_(requiredSession_(sessionId)));
}

// 今天這門課已經收起來的那一場，重新打開（規格 5.7 第 6 點）。呼叫的人要先拿到指令碼鎖。
// 簽到紀錄與重複掃的判斷都跟著場次 ID 走，所以之前簽到的人都還在；換一把新的 secret，拍下來的舊 QR 不會又能用。
function reopenSessionLocked_(session, settings) {
  const now = Date.now();
  const grade = readGrade_(session.bookId, session.date);
  const roster = rosterFromRows_(grade.rows);
  const initial = planColumnWrite_(grade.header, grade.rows, session.date, {});
  const warnings = [];
  // 不出「今天這欄已經有資料」：那些資料就是這一場剛才寫的。
  if (initial.kind === 'missing') {
    warnings.push(bi_('成績簿沒有今天這一欄，照樣可以點名，結果只留在紀錄表。',
      'The gradebook has no column for today. Roll call still works; results stay in the roll-call log.'));
  }
  if (roster.dup.length) {
    warnings.push(bi_('名冊有重複學號，簽到與寫入以第一筆為準。',
      'The roster has duplicate student IDs. Check-ins and writes use the first one.'));
  }
  Object.assign(session, {
    status: 'open',
    closesAtMs: closesAtFor_(now, settings.durationMin),
    durationMin: settings.durationMin,
    rotateSec: settings.rotateSec,
    lateAfterMin: settings.lateAfterMin,
    secret: Utilities.getUuid() + Utilities.getUuid(),
    reopenedAtMs: now,
    written: '',
    error: '',
    mismatches: [],
    upgradeCount: 0,
    rosterCount: roster.list.length,
    warning: warnings.join('\n'),
    live: initial.kind !== 'missing',
    // 立霧複驗 #7：清掉指紋，重新打開後第一次輪詢就核對一次成績簿（老師可能在中間動過那一欄）；
    // 已經是 1 的格子不會重寫。場次列待更新的旗標跟兩份清單一起存，中途斷掉時下次開老師頁會補。
    liveSig: '',
    logPending: true,
    liveStopped: false,
    liveFails: 0,
    liveError: '',
  });
  storeSession_(session, {
    open_ids: JSON.stringify(idList_('open_ids').filter(id => id !== session.id).concat(session.id)),
    recent_ids: JSON.stringify(idList_('recent_ids').filter(id => id !== session.id)),
    rollcall_options: JSON.stringify(settings),
  });
  cacheRoster_(session, roster.list);
  finishSessionUpdate_(session);
  return sessionView_(session);
}

// 名單每一列的 state：出席、遲到、缺席、請假，或空字串（還沒簽到、老師也還沒標；成績簿那一格是空白、不是 0）。
// 缺席、請假是老師標的；出席、遲到可能是學生自己掃的，也可能是老師標的（看 status）。
function sessionRoster(sessionId) {
  requireTeacher_();
  const session = requiredSession_(sessionId);
  const { roster, checkins } = sessionRecords_(session);
  const decisions = teacherDecisions_(checkins);
  const present = presentSet_(checkins);
  const list = roster.map(person => {
    const isPresent = hasAttendance_(present, person.sid);
    const entry = isPresent ? present[person.sid] : decisions.get(person.sid);
    const isExcused = !isPresent && Boolean(entry) && entry.status === '老師請假';
    const state = isPresent ? (isLateStatus_(entry.status) ? '遲到' : '出席')
      : isExcused ? '請假' : entry ? '缺席' : '';
    return {
      sid: person.sid,
      name: person.name,
      present: isPresent,
      excused: isExcused,
      state,
      status: entry ? entry.status : '',
      time: entry ? taipeiTime_(entry.timeMs) : '',
    };
  });
  return {
    list,
    total: list.length,
    present: list.filter(person => person.present).length,
    excused: list.filter(person => person.excused).length,
  };
}

// mark：'出席'、'遲到'、'缺席'、'請假' 之一；舊版老師頁送的 true／false 當成出席／缺席（QA 整合 PR #23、#57）。
// 點名進行中與結束後都可以按，四種之間可以互相改。
function teacherMark(sessionId, sid, mark) {
  requireTeacher_();
  const choice = mark === true ? '出席' : mark === false ? '缺席' : mark;
  if (typeof choice !== 'string' || !Object.prototype.hasOwnProperty.call(TEACHER_MARKS, choice)) {
    throw new Error(bi_('請選擇出席、遲到、缺席或請假。', 'Choose present, late, absent, or excused.'));
  }
  const action = TEACHER_MARKS[choice];
  const present = TEACHER_PRESENT_.includes(action);
  const isExcused = action === '老師請假';
  return locked_(() => {
    const session = requiredSession_(sessionId);
    if (sessionPhase_(session, Date.now()) === 'expired') collectSessionLocked_(session);
    let roster = rosterFor_(session);
    let student = roster.find(person => person.sid === normSid_(sid));
    if (!student) {
      roster = rosterFor_(session, true);
      student = roster.find(person => person.sid === normSid_(sid));
    }
    if (!student) throw new Error(bi_('找不到這位學生。', 'Student not found.'));

    const written = session.written;
    const log = sessionLogBook_(session);
    const checkinSheet = log.getSheetByName('簽到');
    const markedAt = Date.now();
    appendCheckin_(checkinSheet, session, student.sid, student.name, action, '老師', markedAt);
    SpreadsheetApp.flush();
    // 老師的決定記在自己的快取鍵（立霧複驗 B、F1）：場次結束後改的也要記，重新開放沿用同一個場次 ID。
    // 學生那條路不排鎖、也從不寫這個鍵，所以老師寫的決定不會被學生「先看再寫」的空窗蓋掉。
    cachePut_(teacherCacheKey_(session.id, student.sid), present ? markedAt : isExcused ? 'excused' : 'cancelled');
    if (session.status === 'open') {
      // 場次還開著：只記這一筆就回去，按鈕不必等成績簿（真環境實測當場寫要 5 秒）。
      // 回傳的畫面資料會帶 syncPending，老師頁隨即在背景把這一格寫進成績簿；場次摘要留到結束時一起更新。
      return sessionView_(session);
    }
    const allCheckins = readCheckins_(session, log);
    const presentRecords = presentSet_(allCheckins);
    const everExcused = everExcusedSids_(allCheckins);
    session.presentCount = summary_(roster, presentRecords).present;
    // 收起來之後（live）與舊版結束的場次（filled、topped）：只改這一位學生那一格（規格 5.6 第 6 點）。
    if (written === 'live' || written === 'filled' || written === 'topped') {
      writeAttempt_(session, () => {
        const grade = readGrade_(session.bookId, session.date);
        const current = rosterFromRows_(grade.rows).list.find(person => person.sid === student.sid);
        if (!current || grade.col < 0) {
          throw gradeWriteError_(bi_('成績簿名冊或日期欄已變更，簽到紀錄已保留。',
            'The gradebook roster or date column has changed. The check-in record was kept.'));
        }
        session.written = written;
        const currentCell = grade.rows[current.row][grade.col];
        const canReplaceExcused = currentCell === '請假' && everExcused.has(student.sid);
        if (isExcused && currentCell === '請假') return '';
        if (cellState_(currentCell) === 'other' && !canReplaceExcused) {
          // 那一格是老師寫的字或公式：簽到紀錄已經記了，成績簿這一格留給老師自己改。
          session.mismatches = [current.row + 2];
          return bi_('這位學生那一格已經是別的內容，沒有覆蓋；紀錄已記下，請直接在試算表核對。',
            'That cell already holds other content and was left as is. The record was saved; please check the spreadsheet.');
        }
        session.written = 'error';
        writeGradeColumn_(session, grade, [{
          row: current.row,
          value: isExcused ? '請假' : present ? 1 : 0,
          fromExcused: canReplaceExcused,
        }], 'mark');
        session.written = written;
      });
    } else if (written === 'occupied') {
      const grade = readGrade_(session.bookId, session.date);
      const placement = planColumnWrite_(grade.header, grade.rows, session.date, presentRecords);
      session.upgradeCount = topUpRows_(grade, placement, presentRecords).length;
    }
    finishSessionUpdate_(session);
    return sessionView_(session, session.presentCount);
  });
}

function applyTopUp(sessionId) {
  requireTeacher_();
  return locked_(() => {
    const session = requiredSession_(sessionId);
    if (session.written !== 'occupied') return sessionView_(session);
    writeAttempt_(session, () => {
      const grade = readGrade_(session.bookId, session.date);
      const present = presentSet_(readCheckins_(session, sessionLogBook_(session)));
      writeTopUp_(session, grade, present);
      session.written = 'topped';
      session.upgradeCount = 0;
    });
    finishSessionUpdate_(session);
    return sessionView_(session);
  });
}

function createDemoBook() {
  const teacherEmail = requireTeacher_();
  return locked_(() => {
    let folderId = prop_('DEMO_GRADE_FOLDER_ID');
    if (!folderId) {
      folderId = DriveApp.createFolder('課堂點名測試成績簿').getId();
      setProps_({ DEMO_GRADE_FOLDER_ID: folderId });
    }
    const folder = DriveApp.getFolderById(folderId);
    const book = SpreadsheetApp.create('點名網頁測試用成績簿');
    book.setSpreadsheetTimeZone('Asia/Taipei');
    const sheet = book.getSheets()[0].setName('點名');
    const now = Date.now();
    const dates = [-2, -1, 0, 1, 2].map(day => taipeiDate_(now + day * 86400000));
    const roster = Array.from({ length: 8 }, (_, i) => ['S' + String(i + 1).padStart(7, '0'), '假學生 ' + (i + 1)]);
    roster.push([safeCell_(sidFromEmail_(teacherEmail)), '老師測試']);
    const rows = roster.map(([sid, name], i) => [sid, name, '', '', '', '', '', '=SUM(C' + (i + 2) + ':G' + (i + 2) + ')']);
    sheet.getRange(1, 3, 1, dates.length).setNumberFormat('@');
    sheet.getRange(1, 1, rows.length + 1, dates.length + 3)
      .setValues([['學號', '姓名'].concat(dates, '點名')].concat(rows));
    sheet.setFrozenRows(1);
    SpreadsheetApp.flush();
    DriveApp.getFileById(book.getId()).moveTo(folder);
    coursesInFolder_(folderId, true);
    return Object.assign({ id: book.getId(), name: book.getName() }, courseCatalog_());
  });
}

function setup() {
  requireTeacher_();
  // 建好之後把連結一起給老師頁，「打開點名紀錄」馬上出現，不用重新整理（QA 第 H 輪）。
  return locked_(() => ({ id: logBook_(true).getId(), logUrl: logSheetUrl_() }));
}

function include_(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

function props_() {
  return PropertiesService.getScriptProperties();
}

function prop_(key) {
  if (!propsSnapshot_) propsSnapshot_ = props_().getProperties();
  const value = propsSnapshot_[key];
  return value == null ? null : value;
}

// 別的執行可能改過屬性（例如學生簽到途中老師按了結束）：要看最新狀態之前先丟掉快照。
function staleProps_() {
  propsSnapshot_ = null;
}

function setProps_(values) {
  props_().setProperties(values);
  if (propsSnapshot_) Object.keys(values).forEach(key => { propsSnapshot_[key] = String(values[key]); });
}

function deleteProp_(key) {
  props_().deleteProperty(key);
  if (propsSnapshot_) delete propsSnapshot_[key];
}

// 本機測試用：假環境的每一次呼叫等於一次新的執行，要從乾淨的狀態開始。
function resetExecution_() {
  propsSnapshot_ = null;
}

function activeEmail_() {
  return String(Session.getActiveUser().getEmail() || '').trim().toLowerCase();
}

function isTeacher_(email) {
  if (!sidFromEmail_(email)) return false;
  const owner = String(Session.getEffectiveUser().getEmail() || '').trim().toLowerCase();
  const configured = (prop_('TEACHER_EMAILS') || '').split(',')
    .map(item => item.trim().toLowerCase());
  return email === owner || configured.includes(email);
}

function requireTeacher_() {
  const email = activeEmail_();
  if (!isTeacher_(email)) throw new Error(bi_('只有老師可以使用這項功能。', 'Only teachers can use this.'));
  return email;
}

function locked_(action) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    throw new Error(bi_('系統忙線，請再試一次。', 'The system is busy. Please try again.'));
  }
  staleProps_();
  try {
    return action();
  } finally {
    lock.releaseLock();
  }
}

function cacheGet_(key) {
  try {
    const value = CacheService.getScriptCache().get(key);
    return value ? JSON.parse(value) : null;
  } catch (err) {
    return null;
  }
}

function cachePut_(key, value, seconds = 21600) {
  try {
    CacheService.getScriptCache().put(key, JSON.stringify(value), seconds);
  } catch (err) {
    // Cache is an optimization. The source remains available on a cache miss.
  }
}

function cacheRemove_(key) {
  try {
    CacheService.getScriptCache().remove(key);
  } catch (err) {
    // 刪不掉就等它自己過期。
  }
}

// 位置檢查的通行紀錄（QA 第 I 輪）：學生送出有效的碼、後端回 locationRequired 的那一刻記下來，綁「這一場＋這位學生」。
// 只放時間與來源（QR／手動碼），不放座標。有效 3 分鐘：夠學生看說明卡、按按鈕、等手機定位（最多 12 秒）再重試幾次；
// 再久就要重新輸入投影幕上的碼。場次結束後重新開放，之前的通行紀錄不能用（時間早於重新開放的那一刻）。
const LOCATION_PASS_SEC_ = 180;

function locationPassKey_(id, sid) {
  return 'locpass_' + id + ':' + sid;
}

// 這一場「這一次開放」的序號：開場時是開始時間，每次重新開放換成重新開放的時間（立霧複驗 J1）。
function openingOf_(session) {
  return session.reopenedAtMs || session.openedAtMs;
}

function rememberLocationPass_(session, sid, timeMs, source) {
  if (locationPass_(session, sid, timeMs)) return;   // 已經有還沒過期的：留著第一次的時間
  cachePut_(locationPassKey_(session.id, sid), { t: timeMs, src: source, o: openingOf_(session) }, LOCATION_PASS_SEC_);
}

// 驗通行紀錄：要是這一次開放拿到的（開放序號相同），而且還沒過期。寫入前重讀場次時用同一個開放序號再比一次。
function locationPass_(session, sid, nowMs) {
  const pass = cacheGet_(locationPassKey_(session.id, sid));
  if (!pass || !Number.isFinite(pass.t) || pass.o !== openingOf_(session)) return null;
  if (nowMs - pass.t > LOCATION_PASS_SEC_ * 1000) return null;
  return { t: pass.t, src: pass.src === '手動碼' ? '手動碼' : 'QR', opening: pass.o };
}

// 一次往返拿好幾個快取值（學生簽到那條路每省一次往返約 0.02–0.05 秒）。拿不到的鍵不會出現在結果裡。
function cacheGetAll_(keys) {
  const found = {};
  try {
    const values = CacheService.getScriptCache().getAll(keys);
    Object.keys(values).forEach(key => { found[key] = JSON.parse(values[key]); });
  } catch (err) {
    // 快取讀不到就當成都沒有，後面各自回到原始資料。
  }
  return found;
}

function coursesInFolder_(id, refresh) {
  const key = 'courses_' + id;
  if (!refresh) {
    const cached = cacheGet_(key);
    if (cached) return cached;
  }
  const files = DriveApp.getFolderById(id).getFilesByType(MimeType.GOOGLE_SHEETS);
  const courses = [];
  while (files.hasNext()) {
    const file = files.next();
    courses.push({ id: file.getId(), name: file.getName() });
  }
  cachePut_(key, courses);
  return courses;
}

function courseCatalog_() {
  const folders = [prop_('GRADE_FOLDER_ID'), prop_('DEMO_GRADE_FOLDER_ID')].filter(Boolean);
  const courses = new Map();
  let folderError = '';
  new Set(folders).forEach(id => {
    try {
      coursesInFolder_(id).forEach(course => courses.set(course.id, course));
    } catch (err) {
      folderError = bi_('無法讀取成績簿資料夾，請確認部署者有存取權限。',
        'Can’t read the gradebook folder. Make sure the deploying account has access.');
    }
  });
  return { courses: Array.from(courses.values()).sort((a, b) => a.name.localeCompare(b.name, 'zh-TW')), folderError };
}

function options_(opts) {
  // 第 6 版的老師頁（分頁開著跨過上線）送來的設定沒有 durationMin：當成不限，跟那一頁畫面上講的一致（規格 5.7 第 1 點）。
  const settings = Object.assign({}, DEFAULT_OPTIONS_, { durationMin: 0 }, opts);
  const { durationMin, rotateSec, lateAfterMin } = settings;
  if (!Number.isInteger(durationMin) || durationMin < 0 || durationMin > 180) {
    throw new Error(bi_('開放時間請選「不限」或輸入 1 到 180 分鐘。', 'Choose “No limit” or enter 1 to 180 minutes.'));
  }
  if (!Number.isInteger(rotateSec) || (rotateSec !== 0 && (rotateSec < 5 || rotateSec > 3600))) {
    throw new Error(bi_('QR 輪換秒數請選「不換」或輸入 5 到 3600 秒。', 'Choose “Never” or enter 5 to 3600 seconds.'));
  }
  if (!Number.isSafeInteger(lateAfterMin) || lateAfterMin < 0) {
    throw new Error(bi_('遲到分鐘數請輸入非負整數。', 'Late-after minutes must be 0 or a positive whole number.'));
  }
  return { durationMin, rotateSec, lateAfterMin };
}

// 老師頁表單的預設值。第 6 版存的設定沒有 durationMin，表單就顯示預設的 10 分鐘。
function readOptions_() {
  const saved = prop_('rollcall_options');
  if (!saved) return Object.assign({}, DEFAULT_OPTIONS_);
  try {
    return options_(Object.assign({ durationMin: DEFAULT_OPTIONS_.durationMin }, JSON.parse(saved)));
  } catch (err) {
    // 存著的設定讀不懂就用預設值，不能讓老師頁載不起來。
    return Object.assign({}, DEFAULT_OPTIONS_);
  }
}

function idList_(key) {
  return JSON.parse(prop_(key) || '[]');
}

function readSession_(id) {
  if (typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id)) return null;
  const raw = prop_('sess_' + id);
  return raw ? JSON.parse(raw) : null;
}

function storeSession_(session, extra) {
  setProps_(Object.assign({ ['sess_' + session.id]: JSON.stringify(session) }, extra || {}));
}

function requiredSession_(id) {
  const session = readSession_(id);
  if (!session) throw new Error(bi_('找不到這場點名。', 'Roll call not found.'));
  return session;
}

function openSessions_() {
  return idList_('open_ids').map(id => readSession_(id)).filter(s => s && s.status === 'open');
}

function recentSessions_() {
  return idList_('recent_ids').map(id => readSession_(id)).filter(s => s && s.status === 'closed');
}

function logBook_(create) {
  const id = prop_('LOG_SHEET_ID');
  if (id) {
    try {
      const book = SpreadsheetApp.openById(id);
      // 垃圾桶檢查要多打一次雲端硬碟，只在開場與建表（create）時做；學生簽到那條路每次都會來這裡，不能多這一趟。
      if (!create || !DriveApp.getFileById(id).isTrashed()) return book;
    } catch (err) {
      if (!create) throw err;
    }
  }
  if (!create) throw new Error(bi_('點名紀錄尚未建立。', 'The roll-call log has not been created yet.'));
  const book = SpreadsheetApp.create('課堂點名紀錄（點名網頁資料）');
  book.setSpreadsheetTimeZone('Asia/Taipei');
  Object.keys(LOG_HEADERS_).forEach((name, i) => {
    const sheet = i === 0 ? book.getSheets()[0].setName(name) : book.insertSheet(name);
    sheet.appendRow(LOG_HEADERS_[name]);
    sheet.setFrozenRows(1);
  });
  SpreadsheetApp.flush();
  setProps_({ LOG_SHEET_ID: book.getId() });
  return book;
}

function sessionLogBook_(session) {
  const book = logBook_(false);
  // Sessions created before this field was added can still verify their summary row.
  const matches = session.logBookId ? session.logBookId === book.getId()
    : book.getSheetByName('場次').getRange(session.logStartRow, 1).getValue() === session.id;
  if (!matches) {
    throw gradeWriteError_(bi_('這場的點名紀錄試算表已更換，請先核對原本的紀錄。',
      'The roll-call log for this session has been replaced. Check the original log first.'));
  }
  return book;
}

function sessionLogRow_(session) {
  const note = [session.warning, session.error, session.liveError].filter(Boolean).map(zhOnly_).join(' ');
  return [
    session.id, safeCell_(session.bookName), session.bookId, session.date, new Date(session.openedAtMs),
    new Date(session.closesAtMs), session.rotateSec, session.lateAfterMin, session.status,
    session.rosterCount, session.presentCount || 0, session.written, safeCell_(note),
  ];
}

function updateSessionLog_(session) {
  const sheet = logBook_(false).getSheetByName('場次');
  const row = sessionLogRow_(session);
  if (sheet.getRange(session.logStartRow, 1).getValue() !== session.id) {
    throw new Error(bi_('場次紀錄已移動，請先檢查點名紀錄。', 'The session row has moved. Check the roll-call log first.'));
  }
  sheet.getRange(session.logStartRow, 1, 1, row.length).setValues([row]);
  SpreadsheetApp.flush();
}

function finishSessionUpdate_(session) {
  session.logPending = true;
  storeSession_(session);
  try {
    updateSessionLog_(session);
    delete session.logPending;
    storeSession_(session);
  } catch (err) {
    // The authoritative result survives, and the next teacher boot retries the log summary.
    session.logPending = true;
  }
}

function readGrade_(bookId, date) {
  const sheet = SpreadsheetApp.openById(bookId).getSheetByName('點名');
  if (!sheet) throw new Error(bi_('成績簿缺少「點名」分頁。', 'The gradebook has no "點名" (roll call) tab.'));
  const all = sheet.getDataRange().getValues();
  const header = all[0] || [];
  if (String(header[0]).trim() !== '學號' || String(header[1]).trim() !== '姓名') {
    throw new Error(bi_('「點名」分頁前兩欄必須是「學號」和「姓名」。',
      'The first two columns of the "點名" tab must be "學號" (student ID) and "姓名" (name).'));
  }
  const rows = all.slice(1);
  const col = findDateColumn_(header, date);
  if (col >= 0 && rows.length) {
    // A formula returning an empty string still occupies the cell.
    const formulas = sheet.getRange(2, col + 1, rows.length, 1).getFormulas();
    formulas.forEach(([formula], row) => {
      if (formula) rows[row][col] = formula;
    });
  }
  return { sheet, header, rows, col };
}

function rosterFor_(session, fresh) {
  const key = 'roster_' + session.id;
  const saved = fresh ? null : cacheGet_(key);
  if (saved) return saved;
  const roster = rosterFromRows_(readGrade_(session.bookId, session.date).rows).list;
  cacheRoster_(session, roster);
  return roster;
}

// 場次開著時名冊快取放久一點（背景同步每次都會換成最新的）；結束後只留 10 分鐘，
// 老師下課後在成績簿加人、改學號，最慢 10 分鐘後老師頁就看得到（立霧複驗 2026-11-24）。
function cacheRoster_(session, roster) {
  cachePut_('roster_' + session.id, roster, session.status === 'open' ? 21600 : 600);
}

function readCheckins_(session, book = logBook_(false)) {
  const sheet = book.getSheetByName('簽到');
  const start = session.checkinStartRow || 2;
  const rows = sheet.getLastRow() - start + 1;
  if (rows < 1) return [];
  return sheet.getRange(start, 1, rows, LOG_HEADERS_['簽到'].length).getValues()
    .filter(row => row[1] === session.id)
    .map(row => ({ timeMs: new Date(row[0]).getTime(), sid: normSid_(row[4]), status: row[6], source: row[7] }))
    .sort((a, b) => a.timeMs - b.timeMs);
}

function topUpRows_(grade, plan, present) {
  const roster = rosterFromRows_(grade.rows).list;
  if (plan.kind === 'fill') {
    return roster.filter(person => hasAttendance_(present, person.sid)).map(person => person.row);
  }
  const firstRows = new Set(roster.map(person => person.row));
  return (plan.upgrades || []).filter(person => firstRows.has(person.row)).map(person => person.row);
}

function writeTopUp_(session, grade, present) {
  const placement = planColumnWrite_(grade.header, grade.rows, session.date, present);
  if (placement.kind === 'missing') {
    throw gradeWriteError_(bi_('成績簿的日期欄已變更。', 'The date column in the gradebook has changed.'));
  }
  const rows = topUpRows_(grade, placement, present);
  writeGradeColumn_(session, grade, rows.map(row => ({ row, value: 1 })), 'topUp');
}

function sessionRecords_(session) {
  return { roster: rosterFor_(session), checkins: readCheckins_(session) };
}

function appendCheckin_(sheet, session, sid, name, status, source, now) {
  sheet.appendRow([
    new Date(now), session.id, safeCell_(session.bookName), session.date,
    safeCell_(sid), safeCell_(name), status, source,
  ]);
}

function hmac_(message, secret) {
  return Utilities.computeHmacSha256Signature(message, secret);
}

function sessionView_(s, count) {
  const now = Date.now();
  const open = sessionPhase_(s, now) === 'open';
  const codeWindow = windowIndex_(now, s.openedAtMs, s.rotateSec);
  const code = open ? codeFor_(s, codeWindow, hmac_) : '';
  // QR 用通用網址：帶網域的網址遇到非東華帳號會被 Google 擋在外面，學生看不到我們的說明。
  const base = publicUrls_(serviceUrl_()).generic;
  const join = base.includes('?') ? '&' : '?';
  let presentCount = count;
  // 有簽到還沒寫進成績簿：老師頁看到這個旗標就在背景呼叫 syncLive。
  let syncPending = false;
  // 這一場「簽到」分頁目前有幾筆紀錄（立霧複驗 D）：老師頁名單開著時，這個數字一變就重抓名單。
  let recordCount;
  if (presentCount === undefined) {
    presentCount = s.presentCount || 0;
    if (s.status === 'open') {
      const { roster, checkins } = sessionRecords_(s);
      const present = presentSet_(checkins);
      presentCount = summary_(roster, present).present;
      recordCount = checkins.length;
      syncPending = Boolean(s.live) && !s.liveStopped && open &&
        liveSignature_(roster, present, cancelledSids_(checkins), excusedSids_(checkins)) !== s.liveSig;
    }
  }
  return {
    id: s.id, bookId: s.bookId, bookName: s.bookName, date: s.date,
    // 立霧複驗 #8：伺服器時間在讀完紀錄之後才取，投影頁的倒數才不會比伺服器多出那幾百毫秒。
    openedAtMs: s.openedAtMs, closesAtMs: s.closesAtMs, serverNowMs: Date.now(),
    // 第 6 版開的場次沒有 durationMin，當成不限（規格 5.7）。
    durationMin: s.durationMin || 0,
    // 今天收起來的場次可以「重新開放點名」（規格 5.7 第 6 點）。
    canReopen: s.status === 'closed' && s.date === taipeiDate_(now),
    rotateSec: s.rotateSec, lateAfterMin: s.lateAfterMin, code,
    // 這一組碼的時窗什麼時候結束（立霧複驗 C）：老師頁的倒數算到這裡，時窗一結束就再要一次碼。不換碼＝0。
    codeEndsAtMs: open && s.rotateSec > 0 ? s.openedAtMs + (codeWindow + 1) * s.rotateSec * 1000 : 0,
    qrUrl: open && base ? base + join + 's=' + encodeURIComponent(s.id) + '&k=' + encodeURIComponent(code) : '',
    status: s.status, written: s.written, rosterCount: s.rosterCount, presentCount,
    upgradeCount: s.upgradeCount || 0, warning: s.warning || '', mismatches: s.mismatches || [],
    live: Boolean(s.live), syncPending, recordCount, liveSynced: s.liveSynced || 0, liveError: s.liveError || '',
    liveBlocked: s.liveBlocked || 0, keptManual: s.keptManual || 0,
    // 這一場有沒有勾位置檢查：老師頁只需要知道半徑，教室中心的座標不送出去。
    locationCheck: s.geofence ? { radiusMeters: s.geofence.radiusMeters } : null,
    error: [s.error, s.logPending && bi_('場次摘要待同步到點名紀錄。',
      'The session summary is waiting to sync to the roll-call log.')].filter(Boolean).join('\n'),
  };
}

function serviceUrl_() {
  const url = prop_('PUBLIC_URL') || ScriptApp.getService().getUrl() || '';
  return url.split('#')[0];
}

function switchUrl_(params) {
  const base = publicUrls_(serviceUrl_()).domain;
  // 只帶回格式單純的 s、k，不讓人用這顆按鈕組出別的網址。
  // from=switch：按過這顆按鈕回來還是認不出來時，學生頁改顯示另一段說明（規格 5.6 第 10 點）。
  const query = ['s', 'k']
    .filter(key => typeof params[key] === 'string' && /^[\w-]{1,100}$/.test(params[key]))
    .map(key => key + '=' + encodeURIComponent(params[key])).concat('from=switch').join('&');
  return base + (base.includes('?') ? '&' : '?') + query;
}

function studentResult_(kind, details) {
  const messages = {
    manual: '請輸入投影幕上的 6 碼。',
    unauthorized: '請改用東華 Google 帳號登入。',
    closed: '這場點名已經結束。',
    stale: '這個連結是舊的，請輸入投影幕上的 6 碼。',
    wrong: 'QR 過期了，請重新掃投影幕上的 QR，或輸入目前顯示的 6 碼。',
    duplicate: '你已經簽到了。',
    locationRequired: '這一場會確認你是否在教室附近，請允許使用位置。',
    locationUnavailable: '拿不到你的位置，請找老師，老師可以在名單上幫你標出席。',
    outsideClassroom: '你現在的位置不在教室附近，這次沒有簽到；人在教室的話請找老師。',
    cancelled: '老師已將你這堂改為未到，請當面找老師。',
    excused: '老師已為你登記請假，若已到課請當面找老師。',
    notInRoster: '你不在這門課的名冊上，已記下來，請下課找老師。',
    success: '簽到成功',
    busy: '系統忙線，請再掃一次。',
    teacherTest: '老師測試：QR 有效，不記錄。',
    rateLimited: '輸入錯誤超過 10 次，請 10 分鐘後再試。',
    ambiguous: '這組碼符合不只一場點名，請掃你這堂課的 QR。',
    error: '簽到暫時無法處理，請重試或找老師。',
  };
  return Object.assign({ kind, message: messages[kind] }, details || {});
}

function studentRequest_(request) {
  try {
    return request();
  } catch (err) {
    return studentResult_('error');
  }
}

// 掃到的是已收起來或不存在的場次（規格 5.6 第 8 點）：現在還有別場開著，就請學生改輸入投影幕上的 6 碼（stale），
// 不累計打錯次數；完全沒有開著的場次才說「這場點名已經結束」。
function closedResult_(session) {
  const now = Date.now();
  if (openSessions_().some(s => sessionPhase_(s, now) === 'open')) return studentResult_('stale');
  return studentResult_('closed', session ? {
    closesAtMs: session.closesAtMs,
    closeTime: taipeiTime_(session.closesAtMs),
  } : {});
}

function checkInForSession_(email, id, code, location) {
  const sid = sidFromEmail_(email);
  if (!sid) return studentResult_('unauthorized');

  let session = readSession_(id);
  const now = Date.now();
  if (!session || sessionPhase_(session, now) !== 'open') return closedResult_(session);
  // 帶位置的第二次送出（QA 第 I 輪）：這位學生在這一場有還沒過期的通行紀錄，就不重驗碼、不算打錯，
  // 直接比對位置；準時或遲到與紀錄時間用通行紀錄上的時間（他第一次送出有效碼的那一刻）。
  if (location != null && session.geofence) {
    const pass = locationPass_(session, sid, now);
    if (pass) {
      // 寫入前重讀場次時也要核對開放序號（立霧複驗 J1）；對不上回 null，就當作沒有通行紀錄，往下照一般驗碼。
      const passed = recordStudentCheckin_(session, email, sid, pass.src, pass.t, location, pass.opening);
      if (passed) {
        if (passed.kind === 'locationRequired') Object.assign(passed, { sessionId: id, code: cleanCode_(code) });
        return passed;
      }
      staleProps_();
      session = readSession_(id);
      if (!session || sessionPhase_(session, Date.now()) !== 'open') return closedResult_(session);
    }
    // 通行紀錄剛用過（已經簽到）或老師標過狀態：照結果回答，不重驗那個舊碼。
    const known = cacheGetAll_([checkinCacheKey_(id, sid), teacherCacheKey_(id, sid)]);
    const answer = cachedCheckinAnswer_(known[teacherCacheKey_(id, sid)], known[checkinCacheKey_(id, sid)],
      { bookName: session.bookName, date: session.date });
    if (answer) return answer;
  }
  if (!checkCode_(code, session, now, hmac_).ok) {
    return studentResult_(recordWrongCode_(id, sid) ? 'rateLimited' : 'wrong');
  }
  const result = recordStudentCheckin_(session, email, sid, 'QR', now, location);
  // 掃 QR 進來、這一場要位置：把場次與碼帶回學生頁，學生按了按鈕、拿到位置後用 checkInForSessionByLocation 再送一次。
  if (result.kind === 'locationRequired') Object.assign(result, { sessionId: id, code: cleanCode_(code) });
  return result;
}

// arrivedAt＝學生的請求一進來、檢查完碼的那個時間（立霧複驗 E1）：準時／遲到與寫進紀錄的時間都用它，
// 後面讀紀錄、讀名冊花掉的時間不會讓剛好在門檻前掃到的人變成遲到。「場次還開著嗎」仍照寫入當下判斷。
// location＝學生的瀏覽器回報的位置（這一場有勾位置檢查才用得到），只拿來比對，不寫進任何地方。
// 位置只擋「要新記一列出席」的那一步：快取或紀錄裡已經有結果的（已簽到、老師標的狀態）照結果回答，不問位置。
// passOpening：用通行紀錄送來的才有，是通行紀錄拿到時那一次開放的序號；寫入前重讀場次對不上就回 null（立霧複驗 J1）。
function recordStudentCheckin_(session, email, sid, source, arrivedAt = Date.now(), location = null, passOpening = null) {
  const key = checkinCacheKey_(session.id, sid);
  const teacherKey = teacherCacheKey_(session.id, sid);
  const wrongKey = wrongCodeKey_(session.id, sid);
  const rosterKey = 'roster_' + session.id;
  // 打錯次數、有沒有簽過、老師的決定、名冊：四個快取一次拿（原本分三次往返）。
  const cached = cacheGetAll_([wrongKey, key, teacherKey, rosterKey]);
  if ((cached[wrongKey] || 0) > 10) return studentResult_('rateLimited');
  const remembered = cached[key];
  const details = { bookName: session.bookName, date: session.date };
  const cachedAnswer = cachedCheckinAnswer_(cached[teacherKey], remembered, details);
  if (cachedAnswer) return cachedAnswer;
  let roster = Array.isArray(cached[rosterKey]) ? cached[rosterKey] : null;
  if (remembered === 'notInRoster') {
    // 立霧複驗（第七輪）：場次現在開一整天。先前掃的時候不在名冊、老師之後把人加進成績簿，重掃要簽得進去。
    // 這條路只有名冊外的人重掃才會走到，所以直接重讀一次成績簿的名冊；還是不在就照舊回覆、不再記一筆。
    roster = rosterFor_(session, true);
    if (!roster.some(person => person.sid === sid)) {
      return studentResult_(isTeacher_(email) ? 'teacherTest' : 'notInRoster');
    }
  }
  if (!roster) roster = rosterFor_(session);
  const student = roster.find(person => person.sid === sid);
  if (!student && isTeacher_(email)) return studentResult_('teacherTest');

  const sheet = sessionLogBook_(session).getSheetByName('簽到');
  // 快取沒命中（第一次掃，或快取被清掉、過期）：先讀一次整張「簽到」分頁（立霧複驗 A）。
  // 這一場已經有這位學生的紀錄，就照紀錄回答（老師最後的決定優先），不再多記一列；
  // 讀到的資料也拿去算全班已簽到人數與累計出席，所以一次簽到還是只讀一次。讀不到就照原本的做法記下去。
  let rows = null;
  if (student) {
    try {
      rows = sheet.getDataRange().getValues().slice(1);
    } catch (err) {
      rows = null;
    }
    const known = rows ? knownCheckinResult_(rows, session, sid) : null;
    if (known) {
      // 立霧複驗 E2、F1：讀紀錄的這段時間老師可能剛改了狀態，回答之前再看一次快取，有就照快取；
      // 照紀錄回答時不把結果寫回快取（學生這條路不排鎖，寫回去可能蓋掉老師剛寫的決定）。
      // 代價是快取不見的學生每次重掃都會再讀一次紀錄。
      const latest = cacheGetAll_([key, teacherKey]);
      const answer = cachedCheckinAnswer_(latest[teacherKey], latest[key], details);
      if (answer) return answer;
      if (known.cache === 'cancelled' || known.cache === 'excused') return studentResult_(known.cache);
      return studentResult_('duplicate', Object.assign(details, { time: taipeiTime_(known.cache) }));
    }
  }
  if (student) {
    const where = locationResult_(session, location);
    if (where) {
      // 碼已經驗過、只差位置：記一張通行紀錄（QA 第 I 輪），學生按「確認位置並簽到」帶位置再送時不必重驗碼。
      if (where.kind === 'locationRequired') rememberLocationPass_(session, sid, arrivedAt, source);
      return where;
    }
  }
  // Check the authoritative state after resolving the roster and opening the log.
  staleProps_();
  const fresh = readSession_(session.id);
  const checkedAt = arrivedAt;
  if (!fresh || sessionPhase_(fresh, Date.now()) !== 'open') return closedResult_(fresh);
  if (passOpening != null && openingOf_(fresh) !== passOpening) return null;
  const status = student ? arrivalStatus_(fresh, checkedAt) : '不在名冊';
  appendCheckin_(sheet, fresh, sid, student ? student.name : '', status, source, checkedAt);

  if (!student) {
    cachePut_(key, 'notInRoster');
    return studentResult_('notInRoster');
  }
  const blocked = rememberFirstCheckin_(key, teacherKey, checkedAt);
  // 寫紀錄的同時老師剛好標了缺席或請假：照老師的決定回答。
  if (blocked) return studentResult_(blocked);
  // 出席記下了：這一場的通行紀錄用過就作廢。
  if (session.geofence) cacheRemove_(locationPassKey_(session.id, sid));
  // Issue #32（PR #45）全班已簽到人數、Issue #24（PR #28）累計出席次數：用上面那一次讀取，加上剛剛記的這一列來算。
  // 讀不到或算不出來就不顯示，簽到本身照樣成功。
  let extras = {};
  try {
    if (rows) {
      rows.push([new Date(checkedAt), fresh.id, safeCell_(fresh.bookName), fresh.date, safeCell_(sid),
        safeCell_(student.name), status, source]);
      extras = checkinExtras_(rows, fresh, roster, sid);
    }
  } catch (err) { /* 這兩個數字只是附帶資訊 */ }
  return studentResult_('success', Object.assign(details, {
    time: taipeiTime_(checkedAt), sid, name: student.name, status,
  }, extras));
}

// 這一場這位學生已經有紀錄時該回什麼（快取沒命中時用，立霧複驗 A）。沒有紀錄回 null，照常記一列。
// cache 是要記回快取的值：缺席 'cancelled'、請假 'excused'、已出席＝第一次出席的時間（毫秒）。
function knownCheckinResult_(rows, session, sid) {
  const mine = rows.filter(row => row[1] === session.id && normSid_(row[4]) === sid)
    .map(row => ({ timeMs: new Date(row[0]).getTime(), sid: normSid_(row[4]), status: row[6] }))
    .sort((a, b) => a.timeMs - b.timeMs);
  if (!mine.length) return null;
  const decision = teacherDecisions_(mine).get(sid);
  if (decision && decision.status === '老師取消') return { kind: 'cancelled', cache: 'cancelled' };
  if (decision && decision.status === '老師請假') return { kind: 'excused', cache: 'excused' };
  if (!hasAttendance_(presentSet_(mine), sid)) return null;
  const first = mine.find(entry => entry.status === '準時' || entry.status === '遲到' || TEACHER_PRESENT_.includes(entry.status));
  return { kind: 'duplicate', cache: first.timeMs };
}

function checkinCacheKey_(id, sid) {
  return 'checkin_' + id + ':' + sid;
}

// 學生第一次簽到後記下最早的簽到時間（只寫學生自己的鍵，老師的決定在另一個鍵，不會被蓋掉）。
// 老師的決定已經是缺席或請假：不記，回 'cancelled'／'excused' 讓呼叫的人照老師的決定回答；其他情況回空字串。
function rememberFirstCheckin_(key, teacherKey, timeMs) {
  const found = cacheGetAll_([key, teacherKey]);
  const decision = found[teacherKey];
  if (decision === 'cancelled' || decision === 'excused') return decision;
  const first = found[key];
  if (typeof first !== 'number' || timeMs < first) cachePut_(key, timeMs);
  return '';
}

// 快取裡已經有答案時回給學生的結果（老師的決定優先），沒有就回 null。
// teacherDecision：'cancelled'、'excused'，或老師標出席／遲到的時間（毫秒）；remembered：學生自己最早的簽到時間。
function cachedCheckinAnswer_(teacherDecision, remembered, details) {
  if (teacherDecision === 'cancelled' || teacherDecision === 'excused') return studentResult_(teacherDecision);
  const times = [teacherDecision, remembered].filter(value => typeof value === 'number');
  if (!times.length) return null;
  return studentResult_('duplicate', Object.assign(details, { time: taipeiTime_(Math.min(...times)) }));
}

function teacherCacheKey_(id, sid) {
  return 'teacher_' + id + ':' + sid;
}

function wrongCodeKey_(id, sid) {
  return 'wrong_code_' + id + ':' + sid;
}

function wrongCodeCount_(id, sid) {
  return cacheGet_(wrongCodeKey_(id, sid)) || 0;
}

function recordWrongCode_(id, sid) {
  const count = wrongCodeCount_(id, sid);
  if (count > 10) return true;
  cachePut_(wrongCodeKey_(id, sid), count + 1, WRONG_CODE_TTL_SEC_);
  return count + 1 > 10;
}

// 把過期的場次收起來（規格 5.6 第 5 點、5.7 第 2、4、5 點）。呼叫的人要先拿到指令碼鎖。
// 時間到、老師按結束、或過了當天台北 24:00 的場次會走到這裡：狀態改 closed、照即時寫入同一套規則做最後一次同步
// （出席→1、老師取消→0，其他格子不動，不補 0），再把人數與結果寫回「場次」那一列。
// 剛結束（離 closesAtMs 不到 2.5 秒）就先等晚到的簽到落地；隔天才收的不等。
// 重複呼叫不重複寫：已經 closed 就只補場次摘要。
function collectSessionLocked_(session) {
  if (session.status !== 'open') {
    if (session.logPending) finishSessionUpdate_(session);
    return sessionView_(session);
  }
  session.status = 'closed';
  session.closesAtMs = Math.min(session.closesAtMs, Date.now());
  const open = idList_('open_ids').filter(id => id !== session.id);
  const recent = [session.id].concat(idList_('recent_ids').filter(id => id !== session.id));
  writeAttempt_(session, () => {
    // 簽到不排鎖：結束前一瞬間通過檢查的那一列可能晚一點才寫進紀錄表（規格 5.7 第 5 點）。
    // 狀態已經存成 closed（writeAttempt_ 一開頭就存），這段時間不會再有新的簽到進來。
    const settle = session.closesAtMs + SETTLE_MS_ - Date.now();
    if (settle > 0) Utilities.sleep(Math.min(settle, SETTLE_MS_));
    const log = sessionLogBook_(session);
    const checkins = readCheckins_(session, log);
    const present = presentSet_(checkins);
    const cancelled = cancelledSids_(checkins);
    const excused = excusedSids_(checkins);
    const everExcused = everExcusedSids_(checkins);
    const grade = readGrade_(session.bookId, session.date);
    const roster = rosterFromRows_(grade.rows).list;
    cacheRoster_(session, roster);
    const counts = summary_(roster, present);
    session.rosterCount = counts.total;
    session.presentCount = counts.present;
    session.upgradeCount = 0;
    if (grade.col < 0) {
      session.written = 'missing';
      return '';
    }
    const plan = liveChanges_(grade.rows, grade.col, roster, present, cancelled, false, excused, everExcused);
    writeGradeColumn_(session, grade, plan.changes, 'live');
    session.liveSig = liveSignature_(roster, present, cancelled, excused);
    session.liveSynced = plan.ones;
    session.liveBlocked = plan.blocked.length;
    session.written = 'live';
    if (!plan.blocked.length) return '';
    session.mismatches = plan.blocked.map(row => row + 2);
    return bi_('這一欄有 ' + plan.blocked.length + ' 格已經是別的內容，沒有覆蓋，請核對。',
      plan.blocked.length + ' cell(s) in this column already held other content and were left as is. Please check.');
  }, { open_ids: JSON.stringify(open), recent_ids: JSON.stringify(recent.slice(0, 12)) });
  finishSessionUpdate_(session);
  recent.slice(12).forEach(id => deleteProp_('sess_' + id));
  return sessionView_(session);
}

function writeAttempt_(session, work, extra) {
  // Persist a conservative outcome before touching the gradebook. Retrying an interrupted
  // execution never assumes that its write did or did not reach Google Sheets.
  session.written = 'error';
  session.error = bi_('寫入作業中斷，請檢查成績簿與寫入備份。',
    'The write was interrupted. Check the gradebook and the write backup.');
  session.mismatches = [];
  session.logPending = true;
  storeSession_(session, extra);
  try {
    // work 可以回傳一句「寫完了，但有幾格要老師看一下」的提醒。
    session.error = work() || '';
  } catch (err) {
    if (err.rollcallWrite) session.error = err.message;
    else {
      session.error = bi_('寫入成績簿時發生錯誤，請檢查成績簿與寫入備份。',
        'Something went wrong while writing the gradebook. Check the gradebook and the write backup.');
    }
  }
}

function gradeWriteError_(message) {
  const error = new Error(message);
  error.rollcallWrite = true;
  return error;
}

function writeGradeColumn_(session, grade, changes, mode) {
  if (!changes.length) return;
  const { sheet, col, rows } = grade;
  if (col < 2) throw gradeWriteError_(bi_('找不到唯一的日期欄。', 'Can’t find a single column for this date.'));
  const oldValues = rows.map(row => [row[col] == null ? '' : row[col]]);
  const expected = oldValues.map(row => row.slice());
  changes.forEach(change => { expected[change.row][0] = change.value; });

  const backup = logBook_(false).getSheetByName('寫入備份');
  const backupRow = backup.getLastRow() + 1;
  backup.appendRow([
    new Date(), session.id, session.bookId, session.date,
    JSON.stringify(oldValues), JSON.stringify(expected), '待回讀',
  ]);
  SpreadsheetApp.flush();

  try {
    // 寫入前把整張「點名」分頁再讀一次（兩次往返：值、這一欄的公式），
    // 確認表頭、名冊、要寫的格子都跟剛才算的時候一樣。原本分七次讀，慢了約半秒。
    const fresh = sheet.getDataRange().getValues();
    const formulas = sheet.getRange(1, col + 1, fresh.length, 1).getFormulas();
    if (formulas[0][0] || findDateColumn_(fresh[0] || [], session.date) !== col) {
      throw gradeWriteError_(bi_('找不到原本那一欄的唯一日期表頭，或表頭含公式，已停止寫入。',
        'The date header for this column is no longer unique, or it contains a formula. Nothing was written.'));
    }
    if (fresh.length !== rows.length + 1) {
      throw gradeWriteError_(bi_('寫入前發現成績簿列數變更，已停止寫入。',
        'The number of rows in the gradebook changed. Nothing was written.'));
    }
    const currentValues = rows.map((_, row) => [formulas[row + 1][0] || fresh[row + 1][col]]);
    const checkedRows = mode === 'fill' ? rows.map((_, index) => index) : changes.map(({ row }) => row);
    const changeByRow = new Map(changes.map(change => [change.row, change]));
    const changed = checkedRows.filter(row => {
      const current = currentValues[row][0];
      const allowExcused = Boolean(changeByRow.get(row)?.fromExcused && current === '請假');
      return normSid_(fresh[row + 1][0]) !== normSid_(rows[row][0]) ||
        comparableWriteCell_(current) !== comparableWriteCell_(oldValues[row][0]) ||
        (mode === 'topUp' && !isTopUpTarget_(current)) ||
        ((mode === 'mark' || mode === 'live') && cellState_(current) === 'other' && !allowExcused);
    });
    if (changed.length) {
      session.mismatches = changed.map(row => row + 2);
      throw gradeWriteError_(bi_('寫入前發現成績簿名冊或日期欄資料變更，已停止寫入。',
        'The gradebook roster or the date column changed before writing. Nothing was written.'));
    }

    writeRuns_(sheet, col, changes);
    SpreadsheetApp.flush();
    const actual = readColumn_(sheet, col, rows.length);
    const verified = verifyColumn_(expected.map(cells => cells.map(comparableWriteCell_)),
      actual.map(cells => cells.map(comparableWriteCell_)));
    session.mismatches = verified.mismatches.map(row => row + 2);
    if (!verified.ok) {
      throw gradeWriteError_(bi_('成績簿回讀不符，請查看標示的列。',
        'The gradebook did not read back as written. Check the rows listed.'));
    }
    // 這一格跟著執行結束一起送出，不另外強制送出（省一次往返）。
    backup.getRange(backupRow, 7).setValue('相符');
  } catch (err) {
    const result = err.rollcallWrite ? zhOnly_(err.message) : '讀寫時發生錯誤，請檢查成績簿。';
    const lines = session.mismatches.length ? ' 不符列 ' + session.mismatches.join('、') : '';
    backup.getRange(backupRow, 7).setValue(result + lines);
    SpreadsheetApp.flush();
    throw err;
  }
}

function comparableWriteCell_(value) {
  return value instanceof Date ? value.getTime() : value;
}

function readColumn_(sheet, col, count) {
  const range = sheet.getRange(2, col + 1, count, 1);
  const values = range.getValues();
  range.getFormulas().forEach(([formula], row) => {
    if (formula) values[row][0] = formula;
  });
  return values;
}

function isTopUpTarget_(value) {
  return value == null || value === 0 || value === '0' || (typeof value === 'string' && !value.trim());
}

function writeRuns_(sheet, col, changes) {
  let start = changes[0].row;
  let values = [];
  changes.forEach(({ row, value }) => {
    if (row !== start + values.length) {
      sheet.getRange(start + 2, col + 1, values.length, 1).setValues(values);
      start = row;
      values = [];
    }
    values.push([value]);
  });
  sheet.getRange(start + 2, col + 1, values.length, 1).setValues(values);
}
