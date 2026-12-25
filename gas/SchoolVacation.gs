/**
 * 学校の休み期間(冬休み・春休み・夏休み等)の判定
 * ------------------------------------------------------------
 * 天気配信の登下校通知(登校 天気予報・登校 出発時刻のお知らせなど)を、休み期間中は止めるための判定。
 * 家族カレンダーに登録された「【ゆうき】終業式」「【ゆうき】始業式」「【みつき】冬季休業」などの予定を見て、
 * 対象日が休み期間かどうかを返す(休み期間そのものをカレンダーに登録する必要はない)。
 *
 * ■ 判定のルール(上から順に。休みと判定された時点で終了)
 *   1. 休業期間の記載(「冬季休業」「夏季休業」「学年末休業」等)
 *        期間の終わりは、予定のメモ欄の「休業期間: 開始〜終了」→ 複数日の予定ならその終了日 の順に使う。
 *        どちらも無い場合は、その休業の開始日より後で最初の「始業式」の前日までとする。
 *        それも無く、かつ年度末の休業(学年末休業・春季休業、または3月開始)なら、始業式が登録されるまで終わりなし
 *        (=始業式が登録されるまで休みが続く。春休みの扱い)。年度末以外は、開始日の1日だけを休みとする。
 *   2. 終業式・修了式 → 始業式 の組み合わせ
 *        「終業式・修了式の翌日」〜「次の始業式の前日」を休みとする。終業式の日と始業式の日は登校日。
 *        年度末(修了式、または3月の終業式)で、次の始業式がまだ登録されていなければ、登録されるまで休みが続く。
 *        次の始業式が見つからない・50日より先の場合は、年度末以外なら休みと判定しない(通知を出す側に倒す)。
 *        (終業式が間違って1件多く読み取られても、影響が最大50日に収まるようにするための上限)
 *   3. 「◯年休業日」のように1日だけの休業日 → その日だけ休み
 *
 * ■ 使い方(天気配信側 WeatherNotify_Config.gs の isSchoolDay_ から呼ぶ)
 *   isSchoolVacationDay_(date, calendarId, namePrefix)  … namePrefix は '【ゆうき】' / '【みつき】'
 *   true なら休み期間(=登校日ではない)。エラー時は例外を投げるので、呼び出し側で try/catch して
 *   「判定を続行(=休みとしない)」にすること。
 *
 * ■ 未登録メール
 *   年度末の休みが「終わり未確定」の間は、sendSchoolVacationReminders()(毎朝のトリガー)が NOTIFY_EMAIL に
 *   知らせる。最初は休みに入った日に1通、4月1日以降は毎朝。
 *   (終わりを確定するには、次年度の学校スケジュールを取り込むか、カレンダーに「【ゆうき】始業式」を手動で追加する)
 *
 * ■ 注意
 *   ・LockService は使わない。トリガーは sendSchoolVacationReminders の1つだけを追加する(setupSchoolVacationTriggers)。
 *   ・予定のタイトルは「【ゆうき】」「【みつき】」で始まるものだけを見る。
 * ------------------------------------------------------------
 */

const SCHOOL_VACATION_WINDOW_DAYS_ = 200; // 対象日の前後何日分の予定を見るか
const SCHOOL_VACATION_MAX_GAP_DAYS_ = 50; // 終業式と次の始業式の間がこれ以上離れていたら、その始業式は対応する休みの終わりとは見なさない(夏休みは最長で約42日)
const SCHOOL_VACATION_REMINDER_PROP_PREFIX_ = 'SCHOOL_VACATION_REMINDER_';
const SCHOOL_VACATION_REMINDER_FROM_MONTH_ = 4; // 4月1日以降は、終わりが未確定の間は毎朝メールする
const SCHOOL_VACATION_PERSONS_ = ['ゆうき', 'みつき'];

// 1回の実行内で同じ範囲を何度もカレンダーに問い合わせないためのキャッシュ
var schoolVacationCache_ = {};

function schoolVacationDateKey_(date) {
  return Utilities.formatDate(date, 'Asia/Tokyo', 'yyyy-MM-dd');
}

// 'yyyy-MM-dd' → その日の0時(日本時間)の Date
function schoolVacationParseKey_(key) {
  return new Date(key + 'T00:00:00+09:00');
}

function schoolVacationAddDays_(key, days) {
  const d = schoolVacationParseKey_(key);
  d.setTime(d.getTime() + days * 86400000);
  return schoolVacationDateKey_(d);
}

function schoolVacationDaysBetween_(fromKey, toKey) {
  return Math.round((schoolVacationParseKey_(toKey).getTime() - schoolVacationParseKey_(fromKey).getTime()) / 86400000);
}

// ==== 予定のタイトル(【名前】を除いた部分)から、予定の種類を判定 ====
function schoolVacationClassify_(label) {
  // 「始業前」「終業式準備」のような予定名を区切りの行事と取り違えないよう、実際に使われている表記に絞る
  if (/(始業式|期始業)(?!準備)/.test(label)) return 'START';  // 始業式・入学式・始業式・後期始業
  if (/(終業式|修了式)(?!準備)/.test(label)) return 'END';    // 終業式・修了式・前期終業式
  // 休みの名前そのものだけを対象にする(「冬休み課題テスト」「冬休み明け実力テスト」のような予定は含めない)
  if (/^(冬季|夏季|春季|学年末)休業(?!日)/.test(label) || /^(冬|夏|春)休み([(（].*)?$/.test(label)) return 'PERIOD';
  if (/休業日/.test(label)) return 'DAYOFF';        // ２学年休業日 など1日だけ
  return null;
}

// ==== その人の「区切り・休業」予定を、対象日の前後の範囲から集める(キャッシュあり) ====
function schoolVacationLoadMarkers_(calendarId, namePrefix, dateKey) {
  const cacheKey = calendarId + '|' + namePrefix + '|' + dateKey.substring(0, 7);
  if (schoolVacationCache_[cacheKey]) return schoolVacationCache_[cacheKey];

  const calendar = CalendarApp.getCalendarById(calendarId);
  if (!calendar) throw new Error('カレンダーが見つかりません。CALENDAR_IDを確認してください。');
  // 範囲はその月の1日を基準にする(同じ月の判定でキャッシュを共有できるように)
  const monthStartKey = dateKey.substring(0, 7) + '-01';
  const rangeStart = schoolVacationParseKey_(schoolVacationAddDays_(monthStartKey, -SCHOOL_VACATION_WINDOW_DAYS_));
  const rangeEnd = schoolVacationParseKey_(schoolVacationAddDays_(monthStartKey, SCHOOL_VACATION_WINDOW_DAYS_ + 31));

  const markers = [];
  calendar.getEvents(rangeStart, rangeEnd).forEach(function (ev) {
    const title = ev.getTitle();
    if (title.indexOf(namePrefix) !== 0) return;
    const label = title.substring(namePrefix.length);
    const kind = schoolVacationClassify_(label);
    if (!kind) return;
    const startKey = schoolVacationDateKey_(ev.getStartTime());
    let endKey = null;
    if (ev.isAllDayEvent()) {
      // 終日予定の終了時刻は「最終日の翌日0時」。最終日 = 終了時刻の前日
      const lastKey = schoolVacationDateKey_(new Date(ev.getEndTime().getTime() - 1000));
      if (lastKey > startKey) endKey = lastKey;
    }
    // メモ欄の「休業期間: 2026-12-24〜2027-01-06」(取り込み時の複数日まとめの「開始〜終了」も同じ形)
    const m = /(\d{4}-\d{2}-\d{2})\s*[〜~～-]\s*(\d{4}-\d{2}-\d{2})/.exec(ev.getDescription() || '');
    const descEnd = kind === 'PERIOD' && m ? m[2] : null;
    markers.push({ kind: kind, label: label, date: startKey, endDate: endKey, descEnd: descEnd });
  });
  markers.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  schoolVacationCache_[cacheKey] = markers;
  return markers;
}

// 年度末(春休み扱い)の区切りか: 修了式・学年末休業・春季休業、または3月の日付
function schoolVacationIsYearEnd_(marker) {
  if (/(修了式|学年末|春季|春休み)/.test(marker.label)) return true;
  return marker.date.substring(5, 7) === '03';
}

/**
 * 対象日の休み期間の判定結果を詳しく返す。
 * @return {{vacation: boolean, reason: string, openEnded: boolean, breakStart: string|null}}
 */
function schoolVacationInfo_(date, calendarId, namePrefix) {
  const dateKey = schoolVacationDateKey_(date);
  const markers = schoolVacationLoadMarkers_(calendarId, namePrefix, dateKey);
  const starts = markers.filter(function (m) { return m.kind === 'START'; });
  const ends = markers.filter(function (m) { return m.kind === 'END'; });
  const no = { vacation: false, reason: '', openEnded: false, breakStart: null };

  // 1. 休業期間の記載
  for (let i = 0; i < markers.length; i++) {
    const p = markers[i];
    if (p.kind !== 'PERIOD' || p.date > dateKey) continue;
    let periodEnd = p.descEnd || p.endDate;
    let openEnded = false;
    if (!periodEnd) {
      const nextStart = starts.filter(function (s) { return s.date > p.date; })[0];
      if (nextStart) {
        periodEnd = schoolVacationAddDays_(nextStart.date, -1);
      } else if (schoolVacationIsYearEnd_(p)) {
        openEnded = true; // 始業式が登録されるまで続く
      } else {
        periodEnd = p.date; // 終わりが分からない休業は、開始日の1日だけ
      }
    }
    if (openEnded || dateKey <= periodEnd) {
      return {
        vacation: true,
        reason: '休業期間「' + p.label + '」(' + p.date + '〜' + (openEnded ? '終わり未確定(始業式が登録されるまで)' : periodEnd) + ')',
        openEnded: openEnded,
        breakStart: p.date,
      };
    }
  }

  // 2. 終業式・修了式 → 始業式
  const lastEnd = ends.filter(function (e) { return e.date < dateKey; }).pop();
  if (lastEnd) {
    const startedSince = starts.some(function (s) { return s.date > lastEnd.date && s.date <= dateKey; });
    if (!startedSince) {
      let nextStart = starts.filter(function (s) { return s.date > dateKey; })[0];
      if (nextStart && schoolVacationDaysBetween_(lastEnd.date, nextStart.date) > SCHOOL_VACATION_MAX_GAP_DAYS_) {
        nextStart = null; // 離れすぎている始業式は、この休みの終わりとは見なさない
      }
      if (nextStart) {
        return {
          vacation: true,
          reason: '「' + lastEnd.label + '」(' + lastEnd.date + ')の翌日〜「' + nextStart.label + '」(' + nextStart.date + ')の前日',
          openEnded: false,
          breakStart: schoolVacationAddDays_(lastEnd.date, 1),
        };
      }
      if (schoolVacationIsYearEnd_(lastEnd)) {
        return {
          vacation: true,
          reason: '「' + lastEnd.label + '」(' + lastEnd.date + ')の翌日〜次年度の始業式が登録されるまで(終わり未確定)',
          openEnded: true,
          breakStart: schoolVacationAddDays_(lastEnd.date, 1),
        };
      }
    }
  }

  // 3. 1日だけの休業日(◯年休業日)
  const dayOff = markers.filter(function (m) { return m.kind === 'DAYOFF' && m.date === dateKey; })[0];
  if (dayOff) {
    return { vacation: true, reason: '休業日「' + dayOff.label + '」', openEnded: false, breakStart: dateKey };
  }
  return no;
}

// ==== 天気配信の isSchoolDay_ から呼ぶ入口。休み期間なら true ====
function isSchoolVacationDay_(date, calendarId, namePrefix) {
  return schoolVacationInfo_(date, calendarId, namePrefix).vacation;
}

// ==== 手動確認用: 指定した日付(例 2026-12-22)の判定をログに出す。引数なしでは今日と前後を確認 ====
function checkSchoolVacation(dateText) {
  const calendarId = getConfig_().calendarId;
  const base = dateText ? new Date(dateText + 'T12:00:00+09:00') : new Date();
  const baseKey = schoolVacationDateKey_(base);
  const dates = dateText ? [baseKey] : [-1, 0, 1, 2, 7].map(function (n) { return schoolVacationAddDays_(baseKey, n); });
  dates.forEach(function (key) {
    SCHOOL_VACATION_PERSONS_.forEach(function (name) {
      const info = schoolVacationInfo_(new Date(key + 'T12:00:00+09:00'), calendarId, '【' + name + '】');
      Logger.log(key + ' ' + name + ' → ' + (info.vacation ? '休み期間: ' + info.reason : '休み期間ではない'));
    });
  });
}

// ==== 毎朝のトリガーから呼ばれる: 終わりが未確定の休みについて、始業式の登録をお願いするメールを送る ====
function sendSchoolVacationReminders() {
  const config = getConfig_();
  if (!config.calendarId || !config.notifyEmail) return;
  const today = new Date();
  const todayKey = schoolVacationDateKey_(today);
  const props = PropertiesService.getScriptProperties();
  const month = Number(todayKey.substring(5, 7));

  SCHOOL_VACATION_PERSONS_.forEach(function (name) {
    let info;
    try {
      info = schoolVacationInfo_(today, config.calendarId, '【' + name + '】');
    } catch (e) {
      Logger.log('休み期間の確認でエラー(' + name + '): ' + e.message);
      return;
    }
    const propKey = SCHOOL_VACATION_REMINDER_PROP_PREFIX_ + name;
    if (!(info.vacation && info.openEnded)) {
      if (props.getProperty(propKey)) props.deleteProperty(propKey); // 終わりが確定した(または休みでない)ので、記録を消す
      return;
    }
    // 記録の形: 「休みの開始日|最後に送った日」
    const recorded = (props.getProperty(propKey) || '').split('|');
    const sameBreak = recorded[0] === info.breakStart;
    const lastSent = sameBreak ? recorded[1] : '';
    const aprilOrLater = month >= SCHOOL_VACATION_REMINDER_FROM_MONTH_ && month <= 9;
    const shouldSend = !sameBreak || (aprilOrLater && lastSent !== todayKey);
    if (!shouldSend) return;

    MailApp.sendEmail({
      to: config.notifyEmail,
      subject: '【要対応】' + name + 'の春休みの終わり(始業式)が未登録です。登校通知を停止中です',
      htmlBody:
        '<p>' + name + 'さんは現在、年度末の休み(' + info.breakStart + '〜)の扱いで、' +
        '<b>登校の天気予報・出発時刻のお知らせを停止中</b>です。次年度の始業式の日がカレンダーに登録されていないため、終わりの日が決まっていません。</p>' +
        '<p>次のどちらかで、始業式の日を登録してください。登録された翌日から、登校日として通知が再開されます(始業式の日から再開)。</p>' +
        '<ol><li>次年度の学校スケジュールを、これまでどおり「家族スケジュール」フォルダに入れて取り込む(ファイル名に「休み期間のみ」を付けると、始業式と休みの記載だけを読み取ります)</li>' +
        '<li>Googleカレンダーに、始業式の日の終日予定「【' + name + '】始業式」を手動で追加する</li></ol>' +
        '<p>休み中も、時刻付きの予定(部活など)がある日は、出発の通知は届きます。</p>' +
        (aprilOrLater ? '<p>※4月以降は、登録されるまで毎朝このメールをお送りします。</p>' : ''),
    });
    props.setProperty(propKey, info.breakStart + '|' + todayKey);
    Logger.log('始業式の未登録メールを送信しました: ' + name);
  });
}

// ==== 手動実行: 毎朝のメール確認トリガーを設定(この機能のトリガーだけを作り直す) ====
function setupSchoolVacationTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sendSchoolVacationReminders') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('sendSchoolVacationReminders')
    .timeBased()
    .atHour(7)
    .nearMinute(10)
    .everyDays(1)
    .create();
  Logger.log('休み期間の確認トリガーを設定しました(毎朝7:10頃)。');
}

// ==== 手動確認用: 天気配信の登校日判定(isSchoolDay_)まで通して、今後2週間の平日を確認する ====
// 実行するだけでよい(日付の書き換えは不要)。LINEは送らない。
function checkSchoolDayWithWeather() {
  const calendarId = getConfig_().calendarId;
  const todayKey = schoolVacationDateKey_(new Date());
  for (let n = 1; n <= 14; n++) {
    const key = schoolVacationAddDays_(todayKey, n);
    const date = new Date(key + 'T12:00:00+09:00');
    if (Number(Utilities.formatDate(date, 'Asia/Tokyo', 'u')) > 5) continue; // 土日は省く
    SCHOOL_VACATION_PERSONS_.forEach(function (name) {
      const prefix = '【' + name + '】';
      const isSchool = isSchoolDay_(date, calendarId, prefix);
      const vacation = schoolVacationInfo_(date, calendarId, prefix).vacation;
      let line = key + ' ' + name + ' → ' + (isSchool ? '登校日(登校通知あり)' : '登校日ではない(登校通知なし)');
      if (isSchool && vacation) line += ' ★要確認: 休み期間なのに天気配信側が登校日と判定しています';
      Logger.log(line);
    });
  }
}
