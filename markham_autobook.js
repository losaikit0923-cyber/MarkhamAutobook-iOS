/* Markham AutoBook — Android WebView 注入版
 * 由 Chrome 擴充功能 content.js 移植過嚟：
 *  - 保留：日期解析、額滿判斷、詳情頁解析、等 REGISTER 掣、參加者頁面、主執行流程
 *  - 移除：全部 chrome.* API、同埋浮動 DOM 面板（Android App 用原生按鈕／對話框代替）
 *  - 溝通：經 window.MarkhamBridge（見橋接合約）同原生 App 傳訊息；
 *    冇 bridge 嗰陣（例如 node 測試）會用記憶體後備，唔會 throw。
 *  - v1.2：準備模式（prepare）— 開閘前預先開好詳情頁，Register
 *    掣用 200ms 快速輪詢（開閘嗰刻即刻撳到）；頁面係開閘之前載入嗰陣，
 *    到咗開閘時間會重新載入一次先至有 Register 掣。
 *  - v1.3：準備改做開閘前 5 分鐘（v1.2 嗰陣係前 1 秒，唔夠頁面載入），
 *    嗰 5 分鐘淨係 idle 等開閘（每 30 秒檢查一次），去到開閘先至轉做
 *    200ms 快速輪詢；15 分鐘窗口由開閘嗰陣計。接管 + 明確恢復：(1) 撳
 *    Register 之前同步寫低 registerClicked，等 run 鬧鐘可以準確判斷
 *    prepare 嗰場撳咗未 — 未撳就由 run 鬧鐘接管，用 v1.1 流程由頭跑；(2) reload 之後原生會明確再叫 startRun，唔只靠
 *    init()；(3) 開閘 60 秒後仲未見到 Register 掣就 reload 多一次再繼續
 *    等；(4) run 模式喺開閘前後 30 秒都用 200ms 快速輪詢；(5) reload
 *    判斷用「開頁嗰陣嘅請求時間」（prepare 頁載入慢、開閘之後先至完成嗰陣
 *    都會 reload），唔再用載入完成時間。
 *  - v1.4：run 模式開閘嗰陣直接跳去參加者頁（原生用計劃儲存嘅欄位砌 URL），
 *    唔 reload 詳情頁等 Register 掣 — 慳返 reload + render 嗰 1–2 秒
 *    （用家 2026-12-02 回報開閘嗰刻已經滿晒）。跳之前原生已經同步寫低
 *    registerClicked + directJumped。參加者頁未開閘／錯誤頁嗰陣返去詳情頁
 *    用返 v1.3 流程（等 Register 掣）；滿咗就直接失敗。
 *  - v1.9：選擇用戶登入（用家明確要求，唔想每次打 email + 密碼）。
 *    密碼只會加密儲存喺原生嗰邊（Android Keystore，見 SavedUserStore），
 *    JS 永遠唔會主動拎密碼：淨係喺 MemberSignIn 登入頁、而且有已儲存
 *    用戶嗰陣，先至顯示「選擇用戶登入」面板（淨係列 email）；用家撳
 *    咗某個用戶，JS 先經 bridge 拎返嗰個用戶嘅登入資料填入表格。
 *    填完唔會自動撳網站嘅 Log In 掣 — 登入由用家自己撳。
 *  - v1.9：登入狀態偵測重寫（用家回報「計劃」頁長期誤顯示未登入）：
 *    訊號制 — 會員選單（Log Out / My Account）= 已登入兼確鑿；
 *    登入頁密碼框 = 未登入兼確鑿；淨係見到 Log in 連結 = 未登入，
 *    但喺 BookMe4 widget 頁唔確鑿（嗰頁冇會員頁首）；乜都冇 = 未知。
 *    報告連埋 conclusive 旗標去原生，儲存層合併嗰陣被動懷疑唔會
 *    推翻已儲存嘅「已登入」（見 PlanLogic.mergeLoginState）。
 *  - 唔會填信用卡資料、唔會自動付款
 */
(function () {
  'use strict';

  var WIDGET_ID = '6825ea71-e5b7-4c2a-948f-9195507ad90a';
  var RETRY_WINDOW_MS = 15 * 60 * 1000; // 等 REGISTER 掣最多 15 分鐘
  var POLL_MS = 2000;
  /* v1.2：準備模式用嘅快速輪詢 — 開閘嗰刻 Register 掣一出現，
   * 最多 200ms 就撳到佢。快速輪詢最多維持 30 秒，之後退返 2 秒
   * 輪詢，等夠成個 15 分鐘窗口。 */
  var FAST_POLL_MS = 200;
  var FAST_POLL_WINDOW_MS = 30 * 1000;
  /* v1.3：準備模式用嘅 idle 輪詢 — 準備鬧鐘而家係開閘前 5 分鐘響，嗰 5 分鐘
   * 淨係等開閘，每 30 秒檢查一次就夠，絕對唔可以用 200ms 輪詢一件未開閘
   * 嘅頁 5 分鐘。去到開閘嗰陣先至轉做 200ms 快速輪詢（見 waitForRegister
   * 嘅 effectiveDelay：如果開閘時間喺 30 秒內，就喺開閘之後 1 秒醒返）。 */
  var IDLE_POLL_MS = 30 * 1000;
  /* v1.10 等位模式：run 模式（立即執行／定時自動執行）發現場次已滿嗰陣
   * 唔再即刻失敗，改為等位 — 每 30 秒 reload 詳情頁檢查一次，最多等
   * 2 小時；有位放出就即刻行返正常報名流程。check 模式（立即檢查）
   * 唔入等位，照舊即刻報告已滿。__watchPollMs 係實際用嘅間隔，
   * 測試可以經 __markhamAutoBookTest.setWatchPollMs 改短。 */
  var WATCH_POLL_MS = 30 * 1000;
  var WATCH_WINDOW_MS = 2 * 60 * 60 * 1000;
  var __watchPollMs = WATCH_POLL_MS;
  /* v1.2：呢頁載入嗰陣嘅時間（注入嗰陣 = 頁面載入完成）。
   * 用嚟判斷呢頁係咪開閘之前載入：係嘅話，Register 掣唔會自己出現，
   * 到咗開閘時間要重新載入一次先至有。
   * v1.3：唔可以直接用呢個時間 — prepare 頁載入慢、開閘之後先至完成
   * 嗰陣，__pageLoadedAt 已經過咗開閘，v1.2 嘅 reload 條件就永遠唔會
   * 觸發（頁面本身係開閘之前請求，伺服器嗰陣未 render Register 掣）。
   * 所以改用 __pageRequestedAt（原生 loadUrl 嗰陣嘅時間，經 startRun
   * 傳入）；冇傳入嗰陣（例如 init() 自動恢復）先至退返用 __pageLoadedAt。 */
  var __pageLoadedAt = Date.now();
  var __pageRequestedAt = null;
/* v1.3：開閘 60 秒後仲未見到 Register 掣嗰陣，watchdog 會 reload 一次。
 * 呢個旗標跟住 active run 持久儲存（見 __currentRun.watchdogReloaded），
 * 等 reload 之後嘅新頁唔會再 reload 多次。
 * __prepareReloaded 一樣要跟住 active run 持久儲存（見 markPrepareReloaded）：
 * v1.2 淨係每頁一次就夠（新頁載入時間已經過咗開閘）；但 v1.3 明確恢復會
 * 傳返原本嘅請求時間，唔持久儲存嘅話新頁會即刻又 reload 一次，無限循環。 */
  var __watchdogReloaded = false;
  /* v1.2：準備模式嗰陣，開閘之後有冇重新載入過一次（每頁只會 reload 一次）。 */
  var __prepareReloaded = false;
  /* 最後一次輪詢用嘅間隔（測試先用：等測試可以直接斷言 prepare 模式
   * 係咪真係用緊 200ms、run / check 模式係咪維持 2 秒）。 */
  var __lastPollMs = POLL_MS;

  /* ---------- 執行計時器登記 + 停止旗標（v1.1） ----------
 * runFlow 用嘅全部 setTimeout / setInterval 都要經 __later / __every 登記，
 * stopRun() 嗰陣一次過清晒，唔可以有任何 timer 喺停止之後再撳掣／跳頁。
 * __stopped 由 stopRun() set，startRun()（明確開始一次新執行）先會清。 */
var __runTimers = [];
var __stopped = false;
function __later(fn, ms) { var id = setTimeout(fn, ms); __runTimers.push(id); return id; }
function __every(fn, ms) { var id = setInterval(fn, ms); __runTimers.push(id); return id; }
function __clearRunTimers() {
  for (var i = 0; i < __runTimers.length; i++) {
    try { clearTimeout(__runTimers[i]); } catch (e) {}
    try { clearInterval(__runTimers[i]); } catch (e) {}
  }
  __runTimers = [];
}

/* ---------- 執行階段（v1.1） ----------
 * stage 會跟住 active run 一齊持久儲存（經 bridge），等跳頁之後都知
 * 上一次行到邊：'detail'（未撳 Register）→ 'participants'（去到參加者頁）
 * → 'checkout'（去到結帳／付款頁，執行完結）。
 * 一旦行到參加者頁，絕對唔可以返去詳情頁再撳多次 Register，否則會
 * 無限循環（詳情 → 參加者 → 費用 → 詳情 …，就係 2026-12-01 用家回報嗰個 bug）。
 */
var __currentRun = null;
var __currentStage = 'detail';
function __getActiveRunSync() {
  var b = getBridge();
  if (b && typeof b.getActiveRun === 'function') {
    try {
      var raw = b.getActiveRun();
      if (raw && raw !== 'null') return JSON.parse(raw);
    } catch (e) {}
    return null;
  }
  return __stubActiveRun;
}
function setStage(stage) {
  __currentStage = stage;
  if (__currentRun) {
    __currentRun.stage = stage;
    bridgeSetActiveRun(__currentRun);
  }
}

/* v1.3：撳 Register 之前即刻寫低（同步經 bridge 持久儲存，PlanStore
 * 係同步寫檔）。執行鬧鐘接管判斷就係靠呢個旗標：如果 prepare 嗰場已經
 * 撳咗，run 鬧鐘絕對唔可以再跑一次（否則重複報名）；未撳嗰陣先至可以接管。
 * 一定要喺 click() 之前寫低，唔可以之後 — 撳完即刻跳頁，之後寫就太遲。 */
function markRegisterClicked() {
  if (__currentRun) {
    __currentRun.registerClicked = true;
    bridgeSetActiveRun(__currentRun);
  }
}

/* v1.3：60 秒 watchdog reload 之前即刻寫低（同 registerClicked 一樣，
 * 同步持久儲存），等 reload 之後嘅新頁知道已經 reload 過一次，唔會再 reload。 */
function markWatchdogReloaded() {
  __watchdogReloaded = true;
  if (__currentRun) {
    __currentRun.watchdogReloaded = true;
    bridgeSetActiveRun(__currentRun);
  }
}

/* v1.3：開閘 prepare reload 之前即刻寫低（同步持久儲存），等 reload 之後
 * 嘅新頁知道已經 reload 過一次 — 明確恢復嗰陣傳返原本嘅請求時間，唔寫低
 * 嘅話新頁會即刻又 reload 一次，無限循環。 */
function markPrepareReloaded() {
  __prepareReloaded = true;
  if (__currentRun) {
    __currentRun.prepareReloaded = true;
    bridgeSetActiveRun(__currentRun);
  }
}

/* ---------- 小工具 ---------- */

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function fmtDateTime(ms) {
    if (!ms) return '未顯示';
    var d = new Date(ms);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function fmtDate(ms) {
    if (!ms) return '未顯示';
    var d = new Date(ms);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function isVisible(el) {
    if (!el) return false;
    var r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    var s = window.getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden';
  }

  /* ---------- 日期解析 ----------
   * 網站顯示格式例如："Registration ends on 31/12/2026 at 11:59 PM"
   * 斜線日期當係 DD/MM/YYYY（加拿大學站，實測見過 31/12/2026）。
   * 另外兼容：Dec 31, 2026 / 31 Dec 2026 / 2026-12-31，連同時間。
   */
  var MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

  function parseTimePart(str) {
    // 搵 "11:59 PM" / "8:00 AM" / "23:59"
    var m = str.match(/(\d{1,2}):(\d{2})\s*([APap][Mm])?/);
    if (!m) return { h: 0, mi: 0 };
    var h = parseInt(m[1], 10), mi = parseInt(m[2], 10);
    var ap = (m[3] || '').toLowerCase();
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    return { h: h, mi: mi };
  }

  function parseRegDate(str) {
    if (!str) return null;
    var s = String(str).trim();
    var t = parseTimePart(s);
    var m;
    // DD/MM/YYYY
    m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (m) {
      var d = new Date(parseInt(m[3], 10), parseInt(m[2], 10) - 1, parseInt(m[1], 10), t.h, t.mi);
      return isNaN(d.getTime()) ? null : d.getTime();
    }
    // YYYY-MM-DD
    m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) {
      var d2 = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10), t.h, t.mi);
      return isNaN(d2.getTime()) ? null : d2.getTime();
    }
    // Month D, YYYY  e.g. Dec 31, 2026
    m = s.match(/([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})/);
    if (m && MONTHS[m[1].slice(0, 3).toLowerCase()] !== undefined) {
      var d3 = new Date(parseInt(m[3], 10), MONTHS[m[1].slice(0, 3).toLowerCase()], parseInt(m[2], 10), t.h, t.mi);
      return isNaN(d3.getTime()) ? null : d3.getTime();
    }
    // D Month YYYY  e.g. 31 Dec 2026
    m = s.match(/(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/);
    if (m && MONTHS[m[2].slice(0, 3).toLowerCase()] !== undefined) {
      var d4 = new Date(parseInt(m[3], 10), MONTHS[m[2].slice(0, 3).toLowerCase()], parseInt(m[1], 10), t.h, t.mi);
      return isNaN(d4.getTime()) ? null : d4.getTime();
    }
    return null;
  }

  function parseRegistrationDates() {
    var text = (document.body ? document.body.innerText : '').replace(/\s+/g, ' ');
    var out = { start: null, end: null, startRaw: '', endRaw: '',
      members: null, residents: null, pub: null,
      membersRaw: '', residentsRaw: '', pubRaw: '' };
    var mStart = text.match(/Registration\s+starts?\s+on\s+([^.|\n]{3,60}?)(?:\.|\||Registration|$)/i);
    var mEnd = text.match(/Registration\s+ends?\s+on\s+([^.|\n]{3,60}?)(?:\.|\||Registration|$)/i);
    if (mStart) { out.startRaw = mStart[1].trim(); out.start = parseRegDate(out.startRaw); }
    if (mEnd) { out.endRaw = mEnd[1].trim(); out.end = parseRegDate(out.endRaw); }
    // v1.1: 另一種格式 — "Members: 03/12/2026 at 05:00 PM" /
    // "Residents: 02/12/2026 at 11:00 PM" / "Public: 03/12/2026 at 05:00 PM"
    // 斜線日期係 DD/MM/YYYY，12 小時制連 AM/PM。
    var mMem = text.match(/Members:\s*(\d{1,2}\/\d{1,2}\/\d{4}\s+at\s+\d{1,2}:\d{2}\s*[APap][Mm])/i);
    var mRes = text.match(/Residents:\s*(\d{1,2}\/\d{1,2}\/\d{4}\s+at\s+\d{1,2}:\d{2}\s*[APap][Mm])/i);
    var mPub = text.match(/Public:\s*(\d{1,2}\/\d{1,2}\/\d{4}\s+at\s+\d{1,2}:\d{2}\s*[APap][Mm])/i);
    if (mMem) { out.membersRaw = mMem[1].trim(); out.members = parseRegDate(out.membersRaw); }
    if (mRes) { out.residentsRaw = mRes[1].trim(); out.residents = parseRegDate(out.residentsRaw); }
    if (mPub) { out.pubRaw = mPub[1].trim(); out.pub = parseRegDate(out.pubRaw); }
    return out;
  }

  /* v1.2: 額滿判斷 — 只認名額行本身：
   * "Full spots left" / "0 spots left" / "no spots left"。
   * 絕對唔可以單憑一個 "Full" 字就話滿：每一個 Lane Swim 詳情頁
   * 都有泳池名 "Pool: Main - Lane 1-6 (Full)"，入面個 "(Full)" 係
   * 泳池名一部分，唔係額滿標記（實測：Milliken Mills #345341
   * 12 月 1 日 8:30 PM 同樣有 "(Full)" 泳池名，但列表顯示
   * "40 spots left" 兼有 REGISTER 掣）。真正額滿係名額行寫
   * "Full spots left"。名額數字 0 嗰陣，parseDetailPage 另外再判。
   */
  function detectFullStatus(bodyText) {
    var t = bodyText || '';
    // \b 唔可以少：冇咗佢，"40 spots left" 入面個 "0 spots left" 會誤判做滿。
    if (/\bFull\s+spots\s+left/i.test(t)) return true;
    if (/\b0\s+spots?\s+left/i.test(t)) return true;
    if (/\bno\s+spots?\s+left/i.test(t)) return true;
    return false;
  }

  /* v1.1: 親身報名判斷 — 只有頁面真係寫明唔可以網上報名先係
   * （Aquafit 嗰類）。額滿唔等於唔可以網上報名，兩者要分開。
   */
  function detectInPersonOnly(bodyText) {
    var t = bodyText || '';
    return /not available for registration online/i.test(t) ||
      /must register in person/i.test(t) ||
      /register in person/i.test(t) ||
      /please call for more information/i.test(t) ||
      /visit the facility/i.test(t);
  }

  /* v1.4：參加者頁「未開閘／錯誤」判斷 — 直接跳去參加者頁嗰陣用。
   * 參加者頁唔係真正嘅參加者表，而係話報名未開始／唔可以報名嗰陣，
   * 就要返去詳情頁用返 v1.3 流程等 Register 掣，唔可以喺呢頁死等。
   * 注意：「not available for registration online」係親身報名（Aquafit
   * 嗰類），唔係未開閘 — 後面唔可以跟住 "online"，所以要用 (?!\\s+online)
   * 排除佢。 */
  function detectNotOpenError(bodyText) {
    var t = bodyText || '';
    return /registration (has not|hasn't|is not|isn't) (started|opened|begun|yet)/i.test(t) ||
      /registration (opens|starts) (on|at)/i.test(t) ||
      /registration is (closed|not open)/i.test(t) ||
      /not available for registration(?!\s+online)/i.test(t) ||
      /this event is (not|no longer) available/i.test(t) ||
      /event (is )?not (open|available)/i.test(t);
  }

  /* ---------- 頁面解析 ---------- */

  function getQueryParam(url, name) {
    try {
      var u = new URL(url, location.origin);
      return u.searchParams.get(name);
    } catch (e) { return null; }
  }

  function isDetailPage() {
    return /BookMe4LandingPages\/Class/i.test(location.pathname);
  }
  function isParticipantsPage() {
    return /BookMe4EventParticipants/i.test(location.pathname);
  }
  function isLoginPage() {
    return /MemberRegistration\/MemberSignIn/i.test(location.pathname);
  }
  function isPaymentPage() {
    if (/payment|checkout/i.test(location.pathname + location.search)) return true;
    var h = document.querySelector('h1,h2');
    if (h && /payment|checkout/i.test(h.textContent)) return true;
    return false;
  }

  /* 結帳頁（v1.1）：付款頁之外，報名精靈第二步「Fees & Extras」都係
   * 結帳流程一部分 — 去到嗰度就要停低，等用家自己揀附加費用同付款。
   * 注意：詳情頁本身都有個 "Fees" 價錢表，所以唔可以單憑 "Fees" 呢個字
   * 就判斷；一定要係 "Select Optional Event Extras"（精靈第二步先有）
   * 或者付款／購物車相關 URL。 */
  function isCheckoutPage() {
    if (isPaymentPage()) return true;
    if (/payment|checkout|cart/i.test(location.pathname + location.search)) return true;
    var text = (document.body ? document.body.innerText : '') || '';
    if (/Select Optional Event Extras/i.test(text)) return true;
    if (/Optional Event Extras/i.test(text)) return true;
    return false;
  }

  /* ---------- 登入狀態 ----------
   * 未登入：頁頂有 Login / Sign In 連結，或者出現密碼輸入框。
   * 已登入：有 My Profile / My Account / Log Out / Sign Out / Welcome 字眼。
   * 其餘情況：未知。
   */
  /* ---------- 登入狀態偵測（v1.9 重寫） ----------
   * v1.8 之前嘅 bug（用家 2026-12-04 回報，Android 同 Windows 版一樣）：
   * 喺 BookMe4 widget 頁上面，見到任何「Log in」連結就判 'out'，而
   * 'in' 只靠內文關鍵字（welcome 等）弱偵測 — widget 頁根本冇 SocialSite
   * 嗰個會員頁首，登入咗都俾人誤判未登入，再加埋儲存層無條件覆寫，
   * 「計劃」頁就長期顯示未登入。
   *
   * 新規則（訊號制，同 Windows v2.2 睇齊）：
   *  - 可靠嘅「已登入」訊號 = 會員帳戶選單：Log Out / Sign Out 連結、
   *    My Account / My Profile 連結（佢哋喺會員名下拉選單入面，未登入
   *    嗰陣成個選單唔會 render；選單收埋咗都算數，所以唔驗可見性）。
   *    見到會員選單 → 'in'，確鑿（就算同頁仲有 Log in 連結都以選單為準）。
   *  - 登入頁本身見到密碼框 → 'out'，確鑿。
   *  - 淨係見到「Log in」連結、冇會員選單 → 'out'；但係咪確鑿睇頁面：
   *    SocialSite 頁有齊會員頁首，冇選單 + 有 Log in 連結 = 真未登入（確鑿）；
   *    BookMe4 widget 頁冇可靠頁首，呢個 'out' 只係懷疑（唔確鑿），
   *    儲存層唔會攞佢嚟推翻已儲存嘅「已登入」。
   *  - 乜訊號都冇 → 'unknown'，永遠唔確鑿、永遠唔覆寫已儲存狀態。
   * 判斷邏輯抽咗做純函數 decideLoginState(signals)，方便 node 測試。 */

  /** 而家係咪 SocialSite 頁（有會員頁首嗰類頁面）。 */
  function isSocialSitePage() {
    var p = '';
    try { p = window.location.pathname || ''; } catch (e) {}
    return /\/SocialSite\//i.test(p);
  }

  /** 收集登入訊號（唔做判斷，判斷喺 decideLoginState）。 */
  function collectLoginSignals() {
    var signals = {
      hasMemberMenu: false,
      hasLoginLink: false,
      hasPasswordInput: false,
      isSignInPage: isLoginPage(),
      isSocialSitePage: isSocialSitePage()
    };
    try {
      if (document.querySelector('input[type="password"]')) {
        signals.hasPasswordInput = true;
      }
    } catch (e) {}
    var els = $all('a, button, [role="button"]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var t = (el.textContent || '').trim();
      var href = (el.getAttribute && el.getAttribute('href')) || '';
      // 會員選單訊號：唔驗可見性 — 下拉選單收埋咗（display:none）
      // 嗰陣啲連結量度出嚟係 0，但佢哋存在本身就證明已登入。
      if (/log\s?out|sign\s?out/i.test(t) ||
          /my account|my profile/i.test(t) ||
          /MemberSignOut|MemberLogOut|\/LogOut|\/SignOut/i.test(href)) {
        signals.hasMemberMenu = true;
      }
      // 登入連結訊號：要可見先算（避免數到隱藏模板）。
      if (isVisible(el)) {
        if (/^(log\s?in|sign\s?in)$/i.test(t)) signals.hasLoginLink = true;
        if (/MemberSignIn/i.test(href) && /log\s?in|sign\s?in/i.test(t)) {
          signals.hasLoginLink = true;
        }
      }
    }
    var loginInputs = $all('input[type="submit"], input[type="button"]');
    for (var j = 0; j < loginInputs.length; j++) {
      var v = (loginInputs[j].value || '').trim();
      if (/^(log\s?in|sign\s?in)$/i.test(v) && isVisible(loginInputs[j])) {
        signals.hasLoginLink = true;
      }
    }
    return signals;
  }

  /**
   * 純判斷：訊號 → { state: 'in'|'out'|'unknown', conclusive: boolean }。
   * conclusive = 呢個判斷可唔可以覆寫已儲存嘅狀態（儲存規則喺原生
   * PlanLogic.mergeLoginState）：'unknown' 永遠唔覆寫；被動嘅 'out'
   * （widget 頁淨係見到 Log in 連結）唔可以推翻已儲存嘅 'in'。
   */
  function decideLoginState(s) {
    if (!s) return { state: 'unknown', conclusive: false };
    if (s.hasMemberMenu) return { state: 'in', conclusive: true };
    if (s.isSignInPage && s.hasPasswordInput) {
      return { state: 'out', conclusive: true };
    }
    if (s.hasLoginLink) {
      return { state: 'out', conclusive: !!s.isSocialSitePage };
    }
    if (s.hasPasswordInput) return { state: 'out', conclusive: false };
    return { state: 'unknown', conclusive: false };
  }

  function detectLoginReport() {
    return decideLoginState(collectLoginSignals());
  }

  function detectLoginState() {
    return detectLoginReport().state;
  }

  function dismissBanner() {
    // 頁頂紅色提示 banner 嘅 × 掣
    var btns = $all('button, a, [role="button"]');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      var label = (b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '');
      if (/^\s*[×x]\s*$/.test(b.textContent || '') || /close|dismiss/i.test(label)) {
        var r = b.getBoundingClientRect();
        if (isVisible(b) && r.top < 200) { try { b.click(); } catch (e) {} return; }
      }
    }
  }

  function findRegisterControl() {
    var els = $all('a, button, input[type="submit"], [role="button"]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.disabled) continue;
      var txt = (el.textContent || el.value || '').trim();
      if (!/^register\b/i.test(txt) && txt.toLowerCase() !== 'register') continue;
      if (!isVisible(el)) continue;
      var cls = (el.className || '').toString();
      if (/disabled/.test(cls) || el.getAttribute('aria-disabled') === 'true') continue;
      return el;
    }
    return null;
  }

  function findRegisterHref() {
    var as = $all('a[href*="BookMe4EventParticipants"]');
    for (var i = 0; i < as.length; i++) {
      if (isVisible(as[i])) return as[i].getAttribute('href');
    }
    var btn = findRegisterControl();
    if (btn && btn.getAttribute('href')) return btn.getAttribute('href');
    return null;
  }

  function parseDetailPage() {
    var url = location.href;
    var classId = getQueryParam(url, 'classId') || getQueryParam(url, 'eventId');
    var occ = getQueryParam(url, 'occurrenceDate'); // YYYYMMDD
    var widgetId = getQueryParam(url, 'widgetId') || WIDGET_ID;

    var h1 = document.querySelector('h1');
    var activityName = h1 ? h1.textContent.trim() : (document.title || '未知活動');
    activityName = activityName.replace(/\s+/g, ' ').trim();

    var bodyText = (document.body ? document.body.innerText : '').replace(/\s+/g, ' ');
    var spots = null;
    var mSpots = bodyText.match(/(\d+)\s+spots?\s+left/i);
    if (mSpots) spots = parseInt(mSpots[1], 10);

    // 活動開始時間：occurrenceDate + 頁面第一個時間（例如 10:00 AM）
    var startMs = null;
    if (occ && /^\d{8}$/.test(occ)) {
      var y = parseInt(occ.slice(0, 4), 10), mo = parseInt(occ.slice(4, 6), 10) - 1, d = parseInt(occ.slice(6, 8), 10);
      var tm = bodyText.match(/(\d{1,2}):(\d{2})\s*([APap][Mm])/);
      var h = 0, mi = 0;
      if (tm) {
        h = parseInt(tm[1], 10); mi = parseInt(tm[2], 10);
        var ap = tm[3].toLowerCase();
        if (ap === 'pm' && h < 12) h += 12;
        if (ap === 'am' && h === 12) h = 0;
      }
      startMs = new Date(y, mo, d, h, mi).getTime();
    }

    var reg = parseRegistrationDates();
    var regHref = findRegisterHref();
    var locationId = regHref ? getQueryParam(regHref, 'locationId') : null;
    var hasRegister = !!findRegisterControl() || !!regHref;

    // v1.1: 額滿同「唔可以網上報名」係兩回事，分開判斷。
    // 額滿：頁面出現獨立 "Full"、0 位。親身報名：頁面寫明要去場館
    // （Aquafit 嗰類）。Lane Swim 嗰類只係額滿，唔會誤判做唔可以網上報名。
    var isFull = detectFullStatus(bodyText);
    if (spots === 0) isFull = true;
    var inPersonOnly = detectInPersonOnly(bodyText);

    return {
      activityName: activityName,
      classId: classId,
      occurrenceDate: occ,
      widgetId: widgetId,
      locationId: locationId,
      detailUrl: url,
      startMs: startMs,
      spotsLeft: spots,
      regStartMs: reg.start,
      regEndMs: reg.end,
      regStartRaw: reg.startRaw,
      regEndRaw: reg.endRaw,
      regMembersMs: reg.members,
      regResidentsMs: reg.residents,
      regPublicMs: reg.pub,
      regMembersRaw: reg.membersRaw,
      regResidentsRaw: reg.residentsRaw,
      regPublicRaw: reg.pubRaw,
      hasRegister: hasRegister,
      isFull: isFull,
      inPersonOnly: inPersonOnly
    };
  }

  /* v1.1: 最早嘅報名開閘時間（按預設優先次序：居民 → 會員 → 公眾 → 開始時間）。
   * 用嚟做「設定時間早過開閘」嘅警告，唔係執行時間本身。 */
  function earliestRegOpenMs(info) {
    return info.regResidentsMs || info.regMembersMs || info.regPublicMs || info.regStartMs || null;
  }

  function defaultRunAt(info) {
    var now = Date.now();
    // v1.1 優先次序：居民報名時間（未來）→ 會員 → 公眾 → "Registration starts" → 活動開始前 21 小時
    var cands = [info.regResidentsMs, info.regMembersMs, info.regPublicMs, info.regStartMs];
    for (var i = 0; i < cands.length; i++) {
      if (cands[i] && cands[i] > now) return cands[i];
    }
    // 有報名時間但全部已過 = 已經開閘，即刻排隊
    if (earliestRegOpenMs(info)) return now + 60 * 1000;
    // 後備：活動開始前 21 小時（Markham 居民 drop-in 規則）
    if (info.startMs) {
      var t = info.startMs - 21 * 60 * 60 * 1000;
      return t > now ? t : now + 60 * 1000;
    }
    return now + 60 * 1000;
  }

  /* v1.2: 記錄得唔得。報名未開閘都記錄得：只要 classId / occurrenceDate
   * 齊全、開閘時間喺將來，就可以先記錄，到時自動撳 Register。
   * 攔截條件不變：真係滿（名額行）、唔可以網上報名、已經截止。
   * 注意：未開閘嗰陣 locationId 會係 null（佢係由 REGISTER 連結拎返嚟，
   * 未開閘就冇呢條連結）— 唔緊要，執行嗰陣係靠 detailUrl 開返詳情頁，
   * 到時先至有 REGISTER 連結，locationId 完全唔會用到。 */
  /* v1.12（Fix 5）：下一個未到嘅開閘時間 — 同 defaultRunAt 揀
   * 執行時間完全一樣嘅次序（居民 → 會員 → 公眾 → 開始時間），
   * 跳過已經過咗嗰啲；全部過晒（或者冇時間）就 null。
   * 同 DetailInfo.nextUpcomingRegOpenMs 對應，兩邊要一致。 */
  function nextUpcomingRegOpenMs(info, now) {
    if (!info) return null;
    now = now || Date.now();
    var cands = [info.regResidentsMs, info.regMembersMs, info.regPublicMs, info.regStartMs];
    for (var i = 0; i < cands.length; i++) {
      if (cands[i] && cands[i] > now) return cands[i];
    }
    return null;
  }

  /* v1.12（Fix 5）：記錄決定對齊 Windows 版 buildBrowsePlan —
   * Windows 只要求：唔係額滿（文字偵測）、唔係親身報名、
   * classId / occurrenceDate 齊全；冇要求 Register 掣，亦冇要求
   * 開閘時間喺將來。舊規則用「最早開閘時間」（居民優先，通常
   * 一早過咗）做閘，搞到滿咗又未到會員／公眾開閘嗰啲場次永遠
   * 記錄唔到（用家 2026-12-06 錄影），但嗰啲正正係等位模式
   * 要處理嘅場次。而家：仲有未到嘅開閘時間（下一個，唔係
   * 最早嗰個）→ 未開閘記錄；全部過晒都照記錄得（用家自己改
   * 時間／即刻執行，滿咗會入等位）；連識別資料都唔齊先拒絕。
   * 同 DetailInfo.canRecord 對應，兩邊要一致。 */
  function canRecordSession(info, now) {
    now = now || Date.now();
    if (!info) return { canRecord: false, notOpenYet: false };
    if (info.isFull || info.inPersonOnly) return { canRecord: false, notOpenYet: false };
    if (info.regEndMs && info.regEndMs < now) return { canRecord: false, notOpenYet: false };
    if (info.hasRegister) return { canRecord: true, notOpenYet: false };
    if (info.classId && info.occurrenceDate) {
      var nextOpenMs = nextUpcomingRegOpenMs(info, now);
      if (nextOpenMs) {
        return { canRecord: true, notOpenYet: true, openMs: nextOpenMs };
      }
      return { canRecord: true, notOpenYet: false };
    }
    return { canRecord: false, notOpenYet: false };
  }

  /* ---------- 同原生 App 溝通（window.MarkhamBridge） ----------
   * 橋接合約（Kotlin 嗰邊實作，唔好改名）：
   *   getActiveRun() → JSON 字串（進行中嘅執行）或者 "null"（同步回傳）
   *   setActiveRun(jsonString) / clearActiveRun()
   *   updatePlan(planId, patchJsonString)
   *   notify(title, message)
   *   reportLoginState(state) — state 係 'in' | 'out' | 'unknown'
   *   getSavedUserEmails() → JSON 陣列字串（v1.9 已儲存用戶，淨係 email）
   *   getSavedUserCredential(email) → JSON 字串或者 "null"（v1.9；
   *     原生嗰邊會驗證而家係咪喺 MemberSignIn 登入頁先至返密碼）
   * 全部呼叫都要防禦式：冇 bridge 嗰陣用記憶體後備，絕對唔可以 throw。
   */

  // 冇 bridge 嗰陣嘅後備（例如 node 測試）：只係留喺記憶體入面。
  var __stubActiveRun = null;

  function getBridge() {
    try {
      if (typeof window !== 'undefined' && window.MarkhamBridge) return window.MarkhamBridge;
    } catch (e) {}
    return null;
  }

  function bridgeGetActiveRun() {
    return new Promise(function (resolve) {
      var b = getBridge();
      if (b && typeof b.getActiveRun === 'function') {
        try {
          var raw = b.getActiveRun();
          if (!raw || raw === 'null') { resolve(null); return; }
          try { resolve(JSON.parse(raw)); } catch (e) { resolve(null); }
          return;
        } catch (e) { resolve(null); return; }
      }
      resolve(__stubActiveRun);
    });
  }

  function bridgeSetActiveRun(run) {
    var b = getBridge();
    if (b && typeof b.setActiveRun === 'function') {
      try { b.setActiveRun(JSON.stringify(run)); } catch (e) {}
    } else {
      __stubActiveRun = run || null;
    }
    return Promise.resolve();
  }

  function bridgeClearActiveRun() {
    var b = getBridge();
    if (b && typeof b.clearActiveRun === 'function') {
      try { b.clearActiveRun(); } catch (e) {}
    } else {
      __stubActiveRun = null;
    }
    return Promise.resolve();
  }

  function notify(title, message) {
    var b = getBridge();
    if (b && typeof b.notify === 'function') {
      try { b.notify(title, message); } catch (e) {}
    }
  }

  function updatePlan(planId, patch) {
    var b = getBridge();
    if (b && typeof b.updatePlan === 'function') {
      try { b.updatePlan(planId, JSON.stringify(patch || {})); } catch (e) {}
    }
  }

  // 兼容舊 content.js 嘅呼叫點：setActiveRun / clearActiveRun
  function setActiveRun(run) { return bridgeSetActiveRun(run); }
  function clearActiveRun() { return bridgeClearActiveRun(); }

  function reportLoginState() {
    var report = detectLoginReport();
    var b = getBridge();
    if (b) {
      // v1.9：優先用帶 conclusive 旗標嘅詳細版 bridge 方法，等原生儲存
      // 層識得合併（被動 'out' 唔推翻已儲存 'in'、'unknown' 唔覆寫）。
      if (typeof b.reportLoginStateDetailed === 'function') {
        try {
          b.reportLoginStateDetailed(report.state, !!report.conclusive);
          return report.state;
        } catch (e) {}
      }
      if (typeof b.reportLoginState === 'function') {
        try { b.reportLoginState(report.state); } catch (e) {}
      }
    }
    return report.state;
  }

  /* ---------- 選擇用戶登入（v1.9） ----------
   * 用家明確要求：唔想每次登入都打 email + 密碼。已儲存用戶喺原生嗰邊
   * 加密保存（Android Keystore）；呢度淨係喺 MemberSignIn 登入頁、
   * 而且有已儲存用戶嗰陣，先顯示「選擇用戶登入」面板（淨係列 email）。
   * 用家撳咗某個用戶，先經 bridge 拎返嗰個用戶嘅登入資料嚟填表格 —
   * 密碼唔會預先入嚟呢頁，亦唔會寫入任何 log。填完唔會自動撳網站
   * 嘅 Log In 掣，登入由用家自己撳。
   */

  /** 經 bridge 拎已儲存用戶嘅 email 列表（冇 bridge / 冇用戶 → 空陣列）。 */
  function getSavedUserEmails() {
    var b = getBridge();
    if (b && typeof b.getSavedUserEmails === 'function') {
      try {
        var raw = b.getSavedUserEmails();
        var arr = JSON.parse(raw || '[]');
        if (Object.prototype.toString.call(arr) === '[object Array]') {
          return arr.filter(function (x) {
            return typeof x === 'string' && x.length > 0;
          });
        }
      } catch (e) {}
    }
    return [];
  }

  /** 經 bridge 拎某個用戶嘅登入資料（{email, password}）；拎唔到返 null。 */
  function getSavedUserCredential(email) {
    var b = getBridge();
    if (b && typeof b.getSavedUserCredential === 'function') {
      try {
        var raw = b.getSavedUserCredential(email);
        if (!raw || raw === 'null') return null;
        var obj = JSON.parse(raw);
        if (obj && obj.email && obj.password) return obj;
      } catch (e) {}
    }
    return null;
  }

  /* 搵登入表格嘅 email 同密碼輸入框。
   * 密碼框：第一個可見嘅 input[type="password"]。
   * Email 框：優先 input[type="email"]；其次 name / id / placeholder
   * 帶 email / user 字眼嘅文字框；再其次同一個 form 入面、密碼框之前
   * 嘅文字框；最後係第一個可見文字框。 */
  function findLoginInputs() {
    var inputs = $all('input').filter(function (el) {
      var t = (el.getAttribute && el.getAttribute('type')) ||
        (el.type || 'text');
      return isVisible(el) && (t || 'text').toLowerCase() !== 'hidden';
    });
    function typeOf(el) {
      var t = (el.getAttribute && el.getAttribute('type')) || el.type || 'text';
      return String(t).toLowerCase();
    }
    var passwordEl = null;
    var i;
    for (i = 0; i < inputs.length; i++) {
      if (typeOf(inputs[i]) === 'password') { passwordEl = inputs[i]; break; }
    }
    var emailEl = null;
    for (i = 0; i < inputs.length; i++) {
      if (typeOf(inputs[i]) === 'email') { emailEl = inputs[i]; break; }
    }
    if (!emailEl) {
      for (i = 0; i < inputs.length; i++) {
        if (typeOf(inputs[i]) === 'password') continue;
        var meta = ((inputs[i].getAttribute && inputs[i].getAttribute('name')) || '') + ' ' +
          ((inputs[i].getAttribute && inputs[i].getAttribute('id')) || '') + ' ' +
          ((inputs[i].getAttribute && inputs[i].getAttribute('placeholder')) || '');
        if (/e-?mail|user/i.test(meta)) { emailEl = inputs[i]; break; }
      }
    }
    if (!emailEl && passwordEl) {
      var pwIdx = inputs.indexOf(passwordEl);
      for (i = pwIdx - 1; i >= 0; i--) {
        var t2 = typeOf(inputs[i]);
        if (t2 === 'text' || t2 === 'email' || t2 === '') { emailEl = inputs[i]; break; }
      }
    }
    if (!emailEl) {
      for (i = 0; i < inputs.length; i++) {
        var t3 = typeOf(inputs[i]);
        if (t3 === 'text' || t3 === 'email') { emailEl = inputs[i]; break; }
      }
    }
    return { emailEl: emailEl, passwordEl: passwordEl };
  }

  /* 用原生 value setter 填值（等網站嘅 JS framework 察覺到個值變咗），
   * 再派 input + change 事件。絕對唔會撳任何掣。 */
  function setFieldValue(el, value) {
    var proto = Object.getPrototypeOf(el);
    var protoDesc = null;
    try { protoDesc = Object.getOwnPropertyDescriptor(proto, 'value'); } catch (e) {}
    var ownDesc = null;
    try { ownDesc = Object.getOwnPropertyDescriptor(el, 'value'); } catch (e) {}
    if (ownDesc && ownDesc.set && (!protoDesc || ownDesc.set !== protoDesc.set)) {
      ownDesc.set.call(el, value);
    } else if (protoDesc && protoDesc.set) {
      protoDesc.set.call(el, value);
    } else {
      el.value = value;
    }
    var types = ['input', 'change'];
    for (var i = 0; i < types.length; i++) {
      var ev = null;
      try { ev = new Event(types[i], { bubbles: true }); } catch (e) {}
      if (!ev && typeof document !== 'undefined' && document.createEvent) {
        try {
          ev = document.createEvent('Event');
          ev.initEvent(types[i], true, false);
        } catch (e2) {}
      }
      if (ev) {
        try { el.dispatchEvent(ev); } catch (e3) {}
      }
    }
  }

  /* 將 email + 密碼填入登入表格。搵唔到表格（兩個框缺一）返 false。
   * 只填值 + 派事件，唔會撳 Log In / Submit。 */
  function fillLoginForm(email, password) {
    if (!email || !password) return false;
    var found = findLoginInputs();
    if (!found.emailEl || !found.passwordEl) return false;
    setFieldValue(found.emailEl, email);
    setFieldValue(found.passwordEl, password);
    return true;
  }

  /* 幾時先顯示「選擇用戶登入」面板：喺登入頁、有已儲存用戶、
   * 同埋面板未出過。冇儲存用戶就永遠唔出（用家要求）。 */
  function shouldShowLoginPicker() {
    if (!isLoginPage()) return false;
    if (typeof document !== 'undefined' && document.getElementById &&
        document.getElementById('mab-login-picker')) return false;
    return getSavedUserEmails().length > 0;
  }

  function removeLoginPicker() {
    try {
      var old = document.getElementById('mab-login-picker');
      if (old) old.remove();
    } catch (e) {}
  }

  /* 喺登入頁底部顯示「選擇用戶登入」面板：每個已儲存用戶一粒掣
   * （淨係 email）。撳咗先經 bridge 拎登入資料填表格；填好之後面板
   * 會顯示提示，等用家自己撳網站嘅 Log In。 */
  function showLoginPicker() {
    try {
      if (typeof document === 'undefined' || !document.body) return false;
      if (!shouldShowLoginPicker()) return false;
      var emails = getSavedUserEmails();
      var panel = document.createElement('div');
      panel.id = 'mab-login-picker';
      panel.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;z-index:999999;' +
        'background:#ffffff;border:2px solid #0b5cab;border-radius:10px;' +
        'box-shadow:0 4px 18px rgba(0,0,0,0.35);padding:12px 14px;' +
        'font-family:Arial,sans-serif;color:#222;';
      var title = document.createElement('div');
      title.textContent = '選擇用戶登入';
      title.style.cssText = 'font-weight:bold;font-size:16px;margin-bottom:4px;';
      panel.appendChild(title);
      var hint = document.createElement('div');
      hint.textContent = '撳一下就會填好 email 同密碼，然後請你撳返網站嘅 Log In 掣。';
      hint.style.cssText = 'font-size:13px;color:#555;margin-bottom:8px;';
      panel.appendChild(hint);
      var msg = document.createElement('div');
      msg.style.cssText = 'font-size:13px;margin-top:8px;min-height:18px;';
      emails.forEach(function (email) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = email;
        btn.style.cssText = 'display:block;width:100%;margin-top:6px;padding:10px;' +
          'background:#0b5cab;color:#fff;border:none;border-radius:6px;' +
          'font-size:15px;cursor:pointer;text-align:center;';
        btn.addEventListener('click', function () {
          var cred = getSavedUserCredential(email);
          if (!cred) {
            msg.textContent = '❌ 讀唔到呢個用戶嘅登入資料，請去 App 嘅「計劃」頁刪除佢再重新新增。';
            msg.style.color = '#b00020';
            return;
          }
          if (fillLoginForm(cred.email, cred.password)) {
            msg.textContent = '✅ 已填好「' + cred.email + '」，請撳返網站嘅 Log In 掣登入。';
            msg.style.color = '#0a7d2c';
          } else {
            msg.textContent = '❌ 搵唔到登入表格，請等頁面載入完成再撳過。';
            msg.style.color = '#b00020';
          }
        });
        panel.appendChild(btn);
      });
      var closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '✕ 關閉';
      closeBtn.style.cssText = 'display:block;margin-top:10px;padding:6px 10px;' +
        'background:#eeeeee;color:#333;border:1px solid #ccc;border-radius:6px;' +
        'font-size:13px;cursor:pointer;';
      closeBtn.addEventListener('click', function () { removeLoginPicker(); });
      panel.appendChild(closeBtn);
      panel.appendChild(msg);
      document.body.appendChild(panel);
      return true;
    } catch (e) {
      return false;
    }
  }

  /* ---------- 執行中嘅狀態橫幅 ---------- */

  function showRunBanner(text) {
    try {
      if (typeof document === 'undefined' || !document.body) return;
      var old = document.getElementById('mab-run-banner');
      if (old) old.remove();
      var b = document.createElement('div');
      b.id = 'mab-run-banner';
      b.textContent = text;
      b.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:999999;background:#0b5cab;color:#fff;' +
        'font-size:15px;text-align:center;padding:10px;font-family:Arial,sans-serif;';
      document.body.appendChild(b);
    } catch (e) {}
  }

  /* ---------- 等 REGISTER 掣 ---------- */

  /* 等 REGISTER 掣。
   * pollMs：輪詢間隔（預設 2 秒；prepare 模式傳 IDLE_POLL_MS（30 秒），
   * 等開閘嗰陣先至轉做 200ms 快速輪詢；run 模式喺開閘前後 30 秒內傳 200）。
   * runAtMs：開閘時間（prepare / run 模式先有；用嚟判斷係咪要喺開閘嗰刻 reload，
   * 同埋 idle 嗰陣幾時醒返）。
   * 快速輪詢維持 FAST_POLL_WINDOW_MS（由開閘嗰陣計，唔係由開始等嗰陣計），
   * 之後退返 2 秒，等夠 15 分鐘。
   * 立即檢查一次先，唔使用家等多一個輪詢間隔。 */
  function waitForRegister(deadlineMs, pollMs, runAtMs) {
    pollMs = pollMs || POLL_MS;
    // v1.3：idle 模式（prepare）去到開閘嗰陣先至變快速輪詢，所以 fast 包括 idle；
    // fast 窗口由開閘嗰陣計（runAtMs + 30 秒），唔係由開始等嗰陣計 — 否則
    // prepare 嗰場等咗 5 分鐘，開閘嗰陣快速窗口已經過咗。
    var idle = pollMs === IDLE_POLL_MS;
    var fast = pollMs === FAST_POLL_MS || idle;
    var fastUntil = (idle && runAtMs) ? runAtMs + FAST_POLL_WINDOW_MS :
      (pollMs === FAST_POLL_MS ? Date.now() + FAST_POLL_WINDOW_MS : 0);
    // v1.3：呢一個 tick 應該等幾耐先至再檢查。未開閘嘅 idle 模式每 30 秒
    // 檢查一次，但如果開閘時間喺 30 秒內，就喺開閘之後 1 秒醒返（唔使等足
    // 30 秒先至知開咗閘）；開咗閘就用 200ms 快速輪詢 30 秒，之後退返 2 秒。
    function effectiveDelay() {
      if (idle && runAtMs) {
        var untilOpen = runAtMs - Date.now();
        if (untilOpen > 0) return Math.min(IDLE_POLL_MS, untilOpen + 1000);
      }
      if (fast && Date.now() < fastUntil) return FAST_POLL_MS;
      return POLL_MS;
    }
    __lastPollMs = effectiveDelay();
    return new Promise(function (resolve) {
      var done = false;
      function tick() {
        if (done) return;
        if (__stopped) {
          done = true;
          resolve({ ok: false, reason: 'stopped' });
          return;
        }
        dismissBanner();
        var info = isDetailPage() ? parseDetailPage() : null;
        if (info && info.isFull) {
          done = true;
          resolve({ ok: false, reason: 'full' });
          return;
        }
        var btn = findRegisterControl();
        if (btn) {
          done = true;
          resolve({ ok: true, el: btn });
          return;
        }
        if (Date.now() > deadlineMs) {
          done = true;
          resolve({ ok: false, reason: 'timeout' });
          return;
        }
        /* v1.2：呢頁係開閘之前請求，Register 掣唔會自己出現 — 到咗開閘
         * 時間 + 1 秒都仲未見到，就重新載入一次（載入嗰陣已經開咗閘，
         * Register 就會出現）。只 reload 一次：reload 之後 __pageLoadedAt
         * 係新頁載入時間（已經過咗開閘），唔會再觸發。Reload 之後唔 resolve，
         * 新頁載入嗰陣 init() 會用返持久儲存嘅 active run 自動繼續，
         * 原生亦會明確再叫一次 startRun（v1.3，唔只靠 init()）。
         * v1.3：用「請求時間」（__pageRequestedAt，原生 loadUrl 嗰陣傳入）
         * 唔用載入完成時間 — prepare 頁載入慢、開閘之後先至完成嗰陣，
         * 載入完成時間已經過咗開閘，但頁面本身係開閘之前請求，伺服器
         * 嗰陣未 render Register 掣，一樣要 reload。 */
        var __pageRequestedBeforeOpen = runAtMs &&
          (__pageRequestedAt || __pageLoadedAt) < runAtMs;
        if (fast && runAtMs && !__prepareReloaded &&
            __pageRequestedBeforeOpen && Date.now() >= runAtMs + 1000) {
          markPrepareReloaded();
          if (typeof location.reload === 'function') {
            try { location.reload(); } catch (e) {}
            return;
          }
          // 冇 reload（例如測試環境）就繼續等，唔好再試 reload
        }
        /* v1.3 watchdog：開閘 60 秒後仲未見到 Register 掣（例如 reload
         * 之後恢復嗰陣 Register 仲未 render，或者伺服器嗰邊慢），就 reload
         * 詳情頁一次再繼續等，唔好靜靜哋等到 15 分鐘 timeout。只 reload
         * 一次（旗標跟住 active run 持久儲存，新頁唔會再 reload）；
         * 同 prepare reload 一樣，reload 之後靠 init() + 原生明確 startRun
         * 繼續。只限開閘之前請求嘅頁 — 開閘之後先至請求嘅頁本身已經有
         * Register 掣，唔見就係真係未有，reload 幫唔到手。 */
        if (fast && runAtMs && !__watchdogReloaded &&
            __pageRequestedBeforeOpen && Date.now() >= runAtMs + 60 * 1000) {
          markWatchdogReloaded();
          if (typeof location.reload === 'function') {
            try { location.reload(); } catch (e) {}
            return;
          }
          // 冇 reload 就繼續等，唔好再試
        }
        var delay = effectiveDelay();
        __lastPollMs = delay;
        __later(tick, delay);
      }
      // 立即檢查一次，唔使用家等多一個輪詢間隔
      var first = findRegisterControl();
      if (first) {
        done = true;
        resolve({ ok: true, el: first });
        return;
      }
      __later(tick, effectiveDelay());
    });
  }

  /* ---------- 參加者頁面 ---------- */

  /* directJumped（v1.4）：呢頁係 run 模式直接跳入嚟（唔經詳情頁撳 Register）。
   * 參加者頁如果係未開閘／錯誤頁、或者 30 秒都冇參加者揀亦冇繼續掣，
   * 就唔好喺度死等 — 返去詳情頁用返 v1.3 流程等 Register 掣。
   * 正常流程（經 Register 撳入嚟）嗰陣 directJumped 係 false，失敗嗰陣
   * 維持舊行為（停低等用家自己處理），絕對唔可以返去詳情頁再撳多次。 */
  function handleParticipantsPage(plan, directJumped) {
    return new Promise(function (resolve) {
      var tries = 0;
      var timer = __every(function () {
        if (__stopped) {
          clearInterval(timer);
          resolve({ stopped: true, reason: 'stopped' });
          return;
        }
        tries++;
        // v1.4：直接跳入嚟嗰陣，每個 tick 都檢查係咪未開閘／錯誤頁 —
        // 頁面係 JS render，錯誤字未必第一個 tick 已經出現，唔可以淨係
        // 靠入嚟嗰陣檢查一次；一見到就即刻返去詳情頁，唔使等足 30 秒。
        if (directJumped) {
          var bodyText = (document.body ? document.body.innerText : '') || '';
          if (detectNotOpenError(bodyText)) {
            clearInterval(timer);
            fallbackToDetail(plan);
            resolve({ stopped: true, reason: 'fell-back-to-detail' });
            return;
          }
        }
        var radios = $all('input[type="radio"]').filter(isVisible);
        var checks = $all('input[type="checkbox"]').filter(isVisible);
        var options = radios.length ? radios : checks;
        if (options.length === 0 && tries < 30) return; // 等頁面 render
        clearInterval(timer);
        if (options.length === 0) {
          // 冇得揀參加者，直接撳繼續
          clickContinueButton(plan, resolve, directJumped);
          return;
        }
        if (options.length > 1) {
          notify('Markham AutoBook', '有 ' + options.length + ' 位參加者可以揀，請你自己揀返邊位，然後繼續。');
          showRunBanner('Markham AutoBook：有多位參加者，請你自己揀返，然後繼續。付款由你手動做。');
          updatePlan(plan.id, { status: '等緊你揀參加者', note: '有多位參加者' });
          clearActiveRun();
          resolve({ stopped: true, reason: 'multiple-participants' });
          return;
        }
        /* v1.8：用家手動報名嗰陣唔使剔名，直接撳 Next — 參加者本身已經
         * 揀好咗（預設已選）。所以先睇 options[0] 係咪已經揀咗
         *（checked）：揀咗就直接撳繼續，唔再剔多次；未揀先至剔一次
         *（後備 — 萬一網站有日要人揀先肯繼續），然後照舊等 800ms
         * 再撳繼續。 */
        if (options[0].checked) {
          clickContinueButton(plan, resolve, directJumped);
          return;
        }
        try { options[0].click(); } catch (e) {}
        __later(function () {
          if (__stopped) { resolve({ stopped: true, reason: 'stopped' }); return; }
          clickContinueButton(plan, resolve, directJumped);
        }, 800);
      }, 1000);
    });
  }

  function clickContinueButton(plan, resolve, directJumped) {
    if (__stopped) { resolve({ stopped: true, reason: 'stopped' }); return; }
    var labels = [/continue/i, /next/i, /save/i, /register/i, /proceed/i, /add to cart/i, /checkout/i];
    var btns = $all('button, a, input[type="submit"]').filter(function (b) {
      return isVisible(b) && !b.disabled;
    });
    for (var li = 0; li < labels.length; li++) {
      for (var i = 0; i < btns.length; i++) {
        var txt = (btns[i].textContent || btns[i].value || '').trim();
        if (labels[li].test(txt)) {
          try { btns[i].click(); } catch (e) {}
          updatePlan(plan.id, { status: '進行中', note: '已揀參加者，繼續緊…' });
          resolve({ stopped: false, clickedContinue: true });
          return;
        }
      }
    }
    // v1.4：直接跳入嚟但搵唔到繼續掣（未開閘／錯誤頁）— 返去詳情頁
    // 用返 v1.3 流程等 Register 掣，唔好停低等用家。
    if (directJumped) {
      fallbackToDetail(plan);
      resolve({ stopped: true, reason: 'fell-back-to-detail' });
      return;
    }
    notify('Markham AutoBook', '去到參加者頁面，但搵唔到繼續掣，請你自己撳繼續。');
    showRunBanner('Markham AutoBook：請你自己撳繼續掣。付款由你手動做。');
    updatePlan(plan.id, { status: '等緊你撳繼續', note: '搵唔到繼續掣' });
    clearActiveRun();
    resolve({ stopped: true, reason: 'no-continue-button' });
  }

  /* ---------- 主執行流程 ---------- */

  /* 防重入 guard：同一頁 load 入面 runFlow 只可以行一次。
   * init 嘅自動恢復（約 1.5 秒後）同 MainActivity 明確叫嘅 startRun()
   * （1.2 秒後）有機會撞埋一齊，兩個都係同一個 plan。
   * flag 喺 runFlow 開始嗰陣 set，流程完結／停低嗰陣先清（去到付款頁、
   * 失敗、檢查模式完成、參加者頁停低）。撳完 Register / 跳頁嗰啲唔清：
   * 下一頁載入會係全新 JS context，flag 自然重置；同頁內唔清先至
   * 擋得住第二次 runFlow。等緊登入嗰陣都唔清，原因一樣（登入後跳頁）。
   * 注意：呢個 guard 只防同一頁入面重入，跨頁重入要靠持久化嘅 stage
   * （__currentStage）：行到參加者頁之後，runFlow 絕對唔會返去詳情頁
   * 再撳 Register（見 runFlow 入面嘅 stage 檢查）。 */
  var __runFlowActive = false;
  function clearRunFlowGuard() { __runFlowActive = false; }

  /* v1.12（Fix 3）：runFlow 入口 throw 嗰陣嘅收尾。舊版兩個入口
   * 都係 try { runFlow } catch {} 靜靜哋吞咗：如果 throw 嗰陣
   * 守衛已經 set 咗，成頁就 wedge 住（之後同頁嘅 runFlow 全部
   * 俾守衛擋返轉頭），等位嗰陣就即係成個等位靜靜哋死咗。
   * 而家：清返守衛，等下一個週期（原生 tick 會 reload／再叫
   * startRun）可以由零開始；等位中嗰陣喺計劃備註寫低今次檢查
   * 出錯（淨係改備註，唔掂狀態行 — 狀態行係原生 Fix 4 嗰句
   * 「已檢查 N 次」），等用家睇到唔係冇咗件事。 */
  function handleRunFlowThrow(plan) {
    clearRunFlowGuard();
    try {
      if (plan && isWatching()) {
        updatePlan(plan.id, { note: '等位檢查出錯，下一個週期會再試' });
      }
    } catch (e) {}
  }

  /* v1.12（Fix 3）：俾原生等位 tick 喺 reload 之前呼叫 — 將
   * runFlow 守衛 reset 返。reload 之後本身係新 context 唔需要
   * 佢；但如果 reload 俾瀏覽器壓住咗（頁面冇真係重載），wedge
   * 住嘅守衛會擋住原生再叫嘅 startRun，reset 咗就冇事。 */
  function resetRunGuardForWatchTick() {
    __runFlowActive = false;
    return true;
  }

  /* v1.6：用計劃儲存嘅欄位砌返參加者頁 URL（同原生 PlanLogic.participantsUrl
   * 一樣嘅格式）。classId / occurrenceDate / widgetId 缺一個都砌唔到，返 null；
   * locationId 冇就唔加呢個參數。occurrenceDate 唔係 YYYYMMDD 格式都唔砌。 */
  function buildParticipantsUrl(plan) {
    if (!plan || !plan.classId || !plan.occurrenceDate || !plan.widgetId) return null;
    if (!/^\d{8}$/.test(plan.occurrenceDate)) return null;
    var url = 'https://cityofmarkham.perfectmind.com/Clients/BookMe4EventParticipants' +
      '?eventId=' + encodeURIComponent(plan.classId) +
      '&occurrenceDate=' + encodeURIComponent(plan.occurrenceDate) +
      '&widgetId=' + encodeURIComponent(plan.widgetId);
    if (plan.locationId) {
      url += '&locationId=' + encodeURIComponent(plan.locationId);
    }
    return url + '&waitListMode=False';
  }

  function runFlow(plan, mode) {
    if (__stopped) return;
    if (__runFlowActive) return;
    __runFlowActive = true;
    // v1.3：15 分鐘窗口由開閘嗰陣計，唔係由開始等嗰陣計 — prepare 模式而家
    // 開閘前 5 分鐘就開始等，如果由開始嗰陣計，開閘之後淨係得返 10 分鐘。
    // 開閘之後先至開始嘅執行（例如覆核重試）就由開始嗰陣計 15 分鐘。
    var deadline = Date.now() + RETRY_WINDOW_MS;
    if (plan.runAtMs && plan.runAtMs + RETRY_WINDOW_MS > deadline) {
      deadline = plan.runAtMs + RETRY_WINDOW_MS;
    }
    dismissBanner();

    // v1.1：結帳頁（付款頁 + Fees & Extras 精靈第二步）就係終點 — 停低，
    // 等用家自己揀附加費用同付款。呢個檢查一定要喺參加者頁之前，因為
    // Fees 步驟有機會用返參加者頁同一個 URL（報名精靈唔跳 URL，只係換步驟）。
    if (isCheckoutPage()) {
      finishAtPayment(plan);
      return;
    }
    if (isLoginPage()) {
      // v1.9：網址仲係登入頁，但偵測確鑿見到會員選單 = 其實已經登入
      // （網站未跳走）。唔好喺度乾等登入 — 返去詳情頁繼續流程。
      // loginBounceUsed 只准跳一次，跳完再返嚟登入頁就照舊等，
      // 唔會無限循環。
      var loginReport = null;
      try { loginReport = detectLoginReport(); } catch (e) {}
      if (loginReport && loginReport.state === 'in' &&
          __currentRun && !__currentRun.loginBounceUsed && plan.detailUrl) {
        __currentRun.loginBounceUsed = true;
        bridgeSetActiveRun(__currentRun);
        try { reportLoginState(); } catch (e) {}
        try { window.location.href = plan.detailUrl; } catch (e) {}
        return;
      }
      showRunBanner('Markham AutoBook：請登入你嘅 Markham 帳戶，登入後會自動繼續報名。');
      // v1.9：執行跳嚟登入頁等登入嗰陣，都要出「選擇用戶登入」面板，
      // 等用家撳一下填好表格（冇已儲存用戶嗰陣唔會出）。
      try { showLoginPicker(); } catch (e) {}
      notify('Markham AutoBook', '請登入，登入後會自動繼續幫你報名。');
      updatePlan(plan.id, { status: '等緊你登入', note: '未登入' });
      // 保留 activeRun，等登入後繼續
      return;
    }
    if (isParticipantsPage()) {
      // v1.4：直接跳入嚟（run 模式，唔經詳情頁撳 Register）— 入口嗰陣
      // stage 仲係 'detail'，directJumped 旗標話俾我哋知呢頁係直接跳入嚟。
      // 正常流程（撳 Register 入嚟）嗰陣 directJumped 係 false。
      var directJumped = (__currentStage === 'detail') &&
        !!(__currentRun && __currentRun.directJumped);
      if (directJumped) {
        var pBodyText = (document.body ? document.body.innerText : '') || '';
        if (detectNotOpenError(pBodyText)) {
          // 未開閘／錯誤頁：返去詳情頁用返 v1.3 流程等 Register 掣
          fallbackToDetail(plan);
          return;
        }
        if (detectFullStatus(pBodyText)) {
          // v1.10：滿咗唔再直接失敗，改為入等位 — 返去詳情頁每 30 秒
          // 檢查一次，最多 2 小時（期限／通知喺 enterWatch 處理）。
          // 直接跳轉只會喺 run 模式發生，check 模式唔受影響。
          clearRunFlowGuard();
          enterWatch(plan, true);
          return;
        }
      }
      setStage('participants');
      handleParticipantsPage(plan, directJumped).then(function (res) {
        if (res && res.stopped) clearRunFlowGuard();
        // 撳完繼續之後，頁面會跳去結帳頁；下一頁載入時 runFlow 會再行
      });
      return;
    }
    if (isDetailPage()) {
      // v1.1：已經行到參加者頁／結帳，唔知點解返咗嚟詳情頁 — 絕對唔可以
      // 再撳 Register，否則會無限循環（詳情 → 參加者 → 費用 → 詳情 …）。
      if (__currentStage !== 'detail') {
        stopSafely(plan, '已經去到參加者頁，但返咗嚟詳情頁');
        return;
      }
      // v1.10：等位中就先處理等位，唔行下面嘅正常等 Register 流程。
      // （check 模式唔會等位 — 佢唔會寫低 watchUntilMs；呢度再保險
      // 檢查一次 mode。）
      if (mode !== 'check' && isWatching()) {
        if (Date.now() > __currentRun.watchUntilMs) {
          failWatchTimeout(plan);
          return;
        }
        var watchInfo = null;
        try { watchInfo = parseDetailPage(); } catch (e) {}
        // v1.12（Fix 2）：離開等位嘅條件同 Windows 版睇齊 — 淨係睇
        // Register 掣有冇出現，唔再要求 !isFull。isFull 係成頁文字
        // 嘅第一個「N spots left」match，頁面其他地方殘留一句
        // 「0 spots left」就會永遠擋住離開等位（明明 Register 掣
        // 已經出咗）。isFull 由而家起淨係用嚟入等位／記錄，唔再
        // 用嚟擋離開等位。
        if (watchInfo && findRegisterControl()) {
          // 有位放出：離開等位，落去行返正常流程（等 Register → 撳掣）
          __currentRun.watchUntilMs = 0;
          bridgeSetActiveRun(__currentRun);
          updatePlan(plan.id, { status: '進行中', note: '等位成功：有位放出，繼續報名' });
        } else {
          // 仲係滿，或者頁面未 render 好（唔滿又唔見 Register 掣）：
          // 照等位，唔好提早失敗 — 排下一個 30 秒週期。
          enterWatch(plan, false);
          return;
        }
      }
      showRunBanner('Markham AutoBook 執行中：等緊「' + plan.activityName + '」嘅 Register 掣…');
      if (mode === 'check') {
        // 檢查模式：淨係驗證，絕對唔撳
        waitForRegister(Date.now() + 60 * 1000).then(function (res) {
          clearRunFlowGuard();
          if (__stopped) { clearActiveRun(); return; }
          clearActiveRun();
          if (res.ok) {
            notify('Markham AutoBook', '檢查完成：「' + plan.activityName + '」有 Register 掣，可以自動報名。');
            updatePlan(plan.id, { status: '未開始', note: '檢查通過：有 Register 掣' });
          } else if (res.reason === 'full') {
            notify('Markham AutoBook', '檢查完成：「' + plan.activityName + '」已經滿咗。');
            updatePlan(plan.id, { status: '失敗', note: '已滿' });
          } else {
            notify('Markham AutoBook', '檢查完成：等咗 1 分鐘都搵唔到 Register 掣，可能未開閘或者版面改咗。');
            updatePlan(plan.id, { status: '未開始', note: '檢查：搵唔到 Register 掣' });
          }
          var b = document.getElementById('mab-run-banner');
          if (b) b.remove();
        });
        return;
      }
      // v1.3：prepare 模式開閘前 5 分鐘就開始等，嗰 5 分鐘淨係 idle
      //（每 30 秒檢查一次），去到開閘嗰陣先至轉做 200ms 快速輪詢撳 Register；
      // run 模式喺開閘前後 30 秒都用 200ms 快速輪詢 — 執行鬧鐘接管 prepare
      // 嗰場嗰陣，佢就係開閘嗰刻先至開始等，2 秒輪詢太慢；30 秒之後退返
      // 2 秒。開閘好耐之後先至開始嘅 run（例如覆核重試）維持 2 秒。
      // 撳完之後嘅流程（參加者頁 → Fees & Extras → 付款頁停低）兩種模式
      // 完全一樣。
      var pollMs = (mode === 'prepare') ? IDLE_POLL_MS :
        (mode === 'run' && Date.now() < plan.runAtMs + FAST_POLL_WINDOW_MS) ?
          FAST_POLL_MS : POLL_MS;
      waitForRegister(deadline, pollMs, plan.runAtMs).then(function (res) {
        if (__stopped) { clearRunFlowGuard(); return; }
        if (!res.ok) {
          if (res.reason === 'full') {
            // v1.10：run / prepare 模式唔再即刻失敗，改為入等位
            // （每 30 秒檢查一次，最多 2 小時）。唔清 active run —
            // 等位狀態（watchUntilMs）要靠佢持久儲存落去。
            clearRunFlowGuard();
            enterWatch(plan, false);
            return;
          }
          clearRunFlowGuard();
          clearActiveRun();
          var b = document.getElementById('mab-run-banner');
          if (b) b.remove();
          if (res.reason === 'stopped') {
            // 已經停咗，唔出失敗通知
          } else {
            notify('Markham AutoBook', '報名失敗：等咗 15 分鐘都搵唔到 Register 掣，可能未開閘或者版面改咗。');
            updatePlan(plan.id, { status: '失敗', note: '等 15 分鐘都搵唔到 Register 掣' });
          }
          return;
        }
        if (__stopped) { clearRunFlowGuard(); return; }
        // v1.3：撳之前即刻同步寫低 registerClicked（經 bridge 持久儲存），
        // 等執行鬧鐘接管判斷準確知道已經撳咗 — 一定要喺 click() 之前，
        // 撳完即刻跳頁，之後寫就太遲。
        markRegisterClicked();
        try { res.el.click(); } catch (e) {}
        updatePlan(plan.id, { status: '進行中', note: '已撳 Register' });
        // 撳完會跳頁（登入頁 / 參加者頁 / 付款頁），下一頁載入時繼續
      });
      return;
    }
    // 其他頁面（例如登入後跳返首頁）：仲喺詳情階段嗰陣跳去詳情頁，繼續
    // 等開閘／撳 Register。
    if (__currentStage === 'detail') {
      if (plan.detailUrl && location.href !== plan.detailUrl) {
        location.href = plan.detailUrl;
      }
    } else {
      // v1.6 恢復：行到參加者頁（或者再後）嗰陣程序死咗，原生冷啟動會開返
      // Markham 首頁 — 呢個情況唔可以停低（用家報告 2026-12-03 00:18：
      // 再入返去要從頭嚟過）。跳返去參加者頁繼續執行；砌唔到就退返詳情頁。
      // 一場執行最多跳一次（resumedToParticipants 旗標），防止伺服器跳轉
      // 令到呢度無限重複。真係冇頁面去得（已經喺目標頁／砌唔到任何 URL）
      // 先停低等用家。
      var targetUrl = buildParticipantsUrl(plan) || plan.detailUrl || null;
      var alreadyThere = !!(targetUrl && location.href === targetUrl);
      if (targetUrl && !alreadyThere && __currentRun && !__currentRun.resumedToParticipants) {
        var resumedRun = Object.assign({}, __currentRun);
        resumedRun.resumedToParticipants = true;
        __currentRun = resumedRun;
        bridgeSetActiveRun(resumedRun);
        location.href = targetUrl;
      } else {
        stopSafely(plan, '去到未知頁面');
      }
    }
  }

  /* ---------- 等位模式（v1.10） ---------- */

  /* 而家係咪等位中：active run 有 watchUntilMs（> 0）。期限係絕對時間，
   * 跟住 active run 持久儲存（PlanStore），reload／程序重開都唔會重置；
   * 原生恢復判斷對等位中嘅執行唔用 20 分鐘新鮮度限制（見 PlanLogic）。 */
  function isWatching() {
    return !!(__currentRun && __currentRun.watchUntilMs);
  }

  /* 排下一個等位週期：__watchPollMs（30 秒）之後 reload 呢頁（詳情頁）。
   * reload 之後新頁 init()／原生明確恢復會再入 runFlow：仲係滿就再排
   * 下一個週期；有位就離開等位行返正常流程；過咗期限就失敗收尾。
   * 計時器經 __later 登記，撳「停止」嗰陣 stopRun 會一次過清晒，
   * 唔會喺停止之後再 reload。
   * v1.12（Fix 1）：呢個頁面計時器由而家起淨係快速路徑 — 等位
   * 嘅權威節奏由原生驅動器擁有（RunService 精準鬧鐘 + MainActivity
   * Handler，見 PlanLogic.watchTickDecision），因為頁面計時器喺
   * 「計劃」分頁（WebView 隱藏）、熄屏、程序死亡嗰陣會靜靜哋死。
   * 兩個驅動唔會重複計數：每次頁面載入恢復，原生都會記低檢查
   * 時間（lastWatchCheckMs），原生 tick 只會喺上次檢查夠 30 秒
   * 先至再觸發。 */
  function scheduleWatchReload() {
    __later(function () {
      if (__stopped) return;
      try { location.reload(); } catch (e) {}
    }, __watchPollMs);
  }

  /* 入等位（第一次）或者繼續等位（之後每個週期都經呢度）：
   *  - 第一次：寫低 watchUntilMs（而家 + 2 小時）落 active run、通知
   *    一次；同時清返 registerClicked / directJumped 旗標 — 等位係
   *    返去詳情頁階段重新等，之後原生明確恢復同正常撳 Register 嘅
   *    流程都要行得返（同 fallbackToDetail 嘅還原同理）。
   *  - 之後每個週期：唔再通知、唔重置期限，淨係更新狀態／橫額同埋
   *    排下一個週期。
   * navigateToDetail（喺參加者頁入等位嗰陣用）：即刻跳去詳情頁，
   * 唔排呢頁嘅 reload — 去到詳情頁嗰陣 runFlow 會再排週期。 */
  function enterWatch(plan, navigateToDetail) {
    if (__stopped) return;
    if (!__currentRun) return;
    var firstEntry = !isWatching();
    if (firstEntry) {
      __currentRun.watchUntilMs = Date.now() + WATCH_WINDOW_MS;
      __currentRun.registerClicked = false;
      __currentRun.directJumped = false;
      bridgeSetActiveRun(__currentRun);
      notify('Markham AutoBook',
        '「' + plan.activityName + '」場次已滿，開始等位 — 每 30 秒檢查一次，最多等 2 小時');
    }
    // v1.12（Fix 4）：狀態行由原生驅動器擁有 — 佢會寫「等位中 ·
    // 已檢查 N 次 · 最後 HH:mm:ss」。第一次入等位嗰陣未有原生
    // 記錄，先寫住「等位中」頂住；之後每個週期淨係更新備註，
    // 唔好洗走原生嗰句計數狀態（舊版每週期都覆寫返「等位中」，
    // 原生寫咩都留唔住）。
    if (firstEntry) {
      updatePlan(plan.id, {
        status: '等位中',
        note: '已滿，等位中（每 30 秒檢查一次，最多等 2 小時）'
      });
    } else {
      updatePlan(plan.id, {
        note: '已滿，等位中（每 30 秒檢查一次，最多等 2 小時）'
      });
    }
    showRunBanner('Markham AutoBook 等位中：「' + plan.activityName +
      '」已滿，每 30 秒檢查一次，最多等 2 小時 — 有位放出會自動幫你報名。');
    if (navigateToDetail && plan.detailUrl && location.href !== plan.detailUrl) {
      location.href = plan.detailUrl;
      return;
    }
    scheduleWatchReload();
  }

  /* 等位期限到（2 小時都冇位放出）：同之前「已滿」失敗同一個收尾 —
   * 標記失敗、通知、清 active run，唔會再自動跑。 */
  function failWatchTimeout(plan) {
    clearRunFlowGuard();
    __clearRunTimers();
    clearActiveRun();
    try {
      var b = document.getElementById('mab-run-banner');
      if (b) b.remove();
    } catch (e) {}
    notify('Markham AutoBook',
      '報名失敗：「' + plan.activityName + '」等位 2 小時都未有位放出。');
    updatePlan(plan.id, { status: '失敗', note: '等位 2 小時都未有位放出' });
  }

  /* v1.4：直接跳去參加者頁失敗（未開閘／錯誤頁／搵唔到繼續掣）嗰陣，
   * 返去詳情頁用返 v1.3 流程（等 Register 掣）— 呢次跳轉已經用完，
   * 唔可以再跳。registerClicked / directJumped 還原返 false，等詳情頁
   * 可以明確恢復（原生 maybeResumeRunOnPageFinished）同埋正常撳 Register；
   * 唔還原嘅話，詳情頁只可以靠 init() 自動恢復（v1.2 嗰個弱點）。
   * 還原係安全嘅：執行鬧鐘接管只限 prepare 模式嘅執行，而家呢場係 run
   * 模式；單次執行保證（新鮮 active run）亦唔受呢兩個旗標影響。 */
  function fallbackToDetail(plan) {
    clearRunFlowGuard();
    __clearRunTimers();
    if (__currentRun) {
      __currentRun.registerClicked = false;
      __currentRun.directJumped = false;
      bridgeSetActiveRun(__currentRun);
    }
    updatePlan(plan.id, { status: '進行中', note: '直接跳去報名頁唔得，返去詳情頁等 Register…' });
    if (plan.detailUrl && location.href !== plan.detailUrl) {
      location.href = plan.detailUrl;
    }
  }

  /* 安全停低（v1.1）：執行已經行到參加者頁／結帳，但去到一個認唔到嘅頁面，
   * 或者返咗去詳情頁。清 active run，等下一頁唔會自動再跑；狀態變
   * 「等緊你繼續」，等用家自己喺頁面繼續，唔會再自動撳任何掣。 */
  function stopSafely(plan, reason) {
    clearRunFlowGuard();
    __clearRunTimers();
    clearActiveRun();
    updatePlan(plan.id, { status: '等緊你繼續', note: reason || '去到未知頁面，請你自己繼續' });
    notify('Markham AutoBook', '自動報名停低咗，請你自己繼續報名。付款由你手動做。');
    showRunBanner('Markham AutoBook 停低咗，請你自己繼續報名。付款由你手動做。');
  }

  function finishAtPayment(plan) {
    clearRunFlowGuard();
    __clearRunTimers();
    clearActiveRun();
    updatePlan(plan.id, { status: '已完成', note: '已去到付款頁，等你手動付款' });
    notify('Markham AutoBook', '已幫你撳咗 Register，請去付款');
    showRunBanner('Markham AutoBook：已幫你撳咗 Register，請你自己手動付款。');
  }

  /* 停止執行（v1.1）：由 App 嘅「停止」掣叫。清晒所有計時器，唔會再有
   * 任何撳掣／跳頁；清 active run，等下一頁載入嗰陣唔會自動恢復。 */
  function stopRun() {
    __stopped = true;
    __clearRunTimers();
    clearRunFlowGuard();
    bridgeClearActiveRun();
    try {
      var b = document.getElementById('mab-run-banner');
      if (b) b.remove();
    } catch (e) {}
    return { ok: true };
  }

  /* ---------- 原生 App 呼叫入口 ---------- */

  // planJsonString：plan 嘅 JSON 字串；mode：'run' / 'prepare' / 'check'
  // pageRequestedAtMs（v1.3）：原生 loadUrl 嗰陣嘅時間 — 等 waitForRegister
  // 可以準確判斷呢頁係咪開閘之前請求（prepare 頁載入慢嗰陣，載入完成時間
  // 已經過咗開閘，但請求時間未過，一樣要 reload）。冇傳入嗰陣用載入完成時間。
  // 儲存 active run，約 1.2 秒後執行（等頁面 render）；prepare 模式
  // 300ms 之後就執行（頁面已經預先載入，之後 idle 等開閘，開閘嗰陣先至
  // 轉做 200ms 快速輪詢）。
  function startRun(planJsonString, mode, pageRequestedAtMs) {
    var plan;
    try {
      plan = JSON.parse(planJsonString);
    } catch (e) {
      return { ok: false, error: 'plan JSON 解析失敗' };
    }
    if (!plan) return { ok: false, error: '冇 plan' };
    var m = mode || 'run';
    if (typeof pageRequestedAtMs === 'number' && pageRequestedAtMs > 0) {
      __pageRequestedAt = pageRequestedAtMs;
    }
    // 明確開始一次新執行：清停止旗標
    __stopped = false;
    // 保留同一個計劃已經行到嘅階段（例如旋轉屏幕重建嗰陣再叫 startRun，
    // 唔可以將階段 reset 返去 'detail'，否則會返去詳情頁再撳多次 Register）
    // v1.3：同樣保留 registerClicked / watchdogReloaded / prepareReloaded —
    // 前者等執行鬧鐘接管判斷準確（撳咗就唔可以再跑），後兩者等 reload 之後
    // 嘅新頁唔會再 reload 多次。
    var stage = 'detail';
    var registerClicked = false;
    var watchdogReloaded = false;
    var prepareReloaded = false;
    var directJumped = false;
    var resumedToParticipants = false;
    var watchUntilMs = 0;
    var watchCheckCount = 0;
    var lastWatchCheckMs = 0;
    var existing = __getActiveRunSync();
    if (existing && existing.plan && existing.plan.id === plan.id && existing.stage) {
      stage = existing.stage;
    }
    if (existing && existing.plan && existing.plan.id === plan.id) {
      registerClicked = !!existing.registerClicked;
      watchdogReloaded = !!existing.watchdogReloaded;
      prepareReloaded = !!existing.prepareReloaded;
      directJumped = !!existing.directJumped;
      resumedToParticipants = !!existing.resumedToParticipants;
      // v1.10：等位期限都要保留 — 明確恢復（reload 之後）重建
      // __currentRun 嗰陣唔可以洗走等位狀態，否則等位會靜靜哋消失。
      watchUntilMs = existing.watchUntilMs || 0;
      // v1.12：等位檢查次數／上次檢查時間係原生驅動器記低嘅
      //（Fix 4 顯示 + 冪等時鐘）— JS 唔用，但重建嗰陣要原封
      // 保留，唔好俾跟住嘅 bridgeSetActiveRun 洗返做 0
      watchCheckCount = existing.watchCheckCount || 0;
      lastWatchCheckMs = existing.lastWatchCheckMs || 0;
    }
    __watchdogReloaded = watchdogReloaded;
    __prepareReloaded = prepareReloaded;
    __currentRun = { plan: plan, mode: m, startedAt: Date.now(), stage: stage,
      registerClicked: registerClicked, watchdogReloaded: watchdogReloaded,
      prepareReloaded: prepareReloaded, directJumped: directJumped,
      resumedToParticipants: resumedToParticipants, watchUntilMs: watchUntilMs,
      watchCheckCount: watchCheckCount, lastWatchCheckMs: lastWatchCheckMs };
    __currentStage = stage;
    setActiveRun(__currentRun);
    // v1.2：prepare 模式嗰陣頁面已經預先載入，唔使等 1.2 秒先開始，
    // 300ms 之後就開始等（idle 等開閘，開閘嗰陣先至轉做快速輪詢）；
    // 其他模式維持 1.2 秒，等 JS render 嗰頁穩定啲。
    var startDelay = (m === 'prepare') ? 300 : 1200;
    __later(function () {
      if (__stopped) return;
      // v1.12（Fix 3）：throw 唔再靜靜哋吞 — 清守衛＋等位中嗰陣留低備註
      try { runFlow(plan, m); } catch (e) { handleRunFlowThrow(plan); }
    }, startDelay);
    return { ok: true };
  }

  function checkLogin() {
    return reportLoginState();
  }

  function getLoginState() {
    return detectLoginState();
  }

  /* ---------- 啟動 ---------- */

  function init() {
    if (typeof document === 'undefined' || !document) return;
    // 等頁面 render 好先（PerfectMind 係 JS render）
    var tries = 0;
    var t = __every(function () {
      tries++;
      var ready = false;
      try { ready = !!(document.body); } catch (e) { ready = false; }
      if (ready || tries > 30) {
        clearInterval(t);
        // 約 1.5 秒後：匯報登入狀態，恢復進行中嘅執行
        __later(function () {
          try { reportLoginState(); } catch (e) {}
          // v1.9：喺登入頁嗰陣出「選擇用戶登入」面板（有已儲存用戶先出；
          // 唔使有進行中嘅執行，用家自己去登入頁都會見到）。
          try { showLoginPicker(); } catch (e) {}
          if (__stopped) return;
          bridgeGetActiveRun().then(function (run) {
            if (!run || !run.plan) return;
            if (__stopped) return;
            __currentRun = run;
            __currentStage = run.stage || 'detail';
            // v1.3：恢復埋兩個 reload 旗標，等呢頁唔會再 reload 多次。
            __watchdogReloaded = !!run.watchdogReloaded;
            __prepareReloaded = !!run.prepareReloaded;
            // v1.12（Fix 3）：同 startRun 入口一樣，throw 要清守衛＋留備註
            try { runFlow(run.plan, run.mode || 'run'); } catch (e) { handleRunFlowThrow(run.plan); }
          });
        }, 1500);
      }
    }, 500);
  }

  /* ---------- 對外接口 ---------- */

  if (typeof window !== 'undefined') {
    window.__markhamAutoBook = {
      parseDetailPage: parseDetailPage,
      detectLoginState: detectLoginState,
      isDetailPage: isDetailPage,
      startRun: startRun,
      stopRun: stopRun,
      checkLogin: checkLogin,
      getLoginState: getLoginState,
      // v1.12：原生等位 tick reload 之前呼叫，reset runFlow 守衛（Fix 3）
      resetRunGuardForWatchTick: resetRunGuardForWatchTick
    };
    window.__markhamAutoBookTest = {
      detectFullStatus: detectFullStatus,
      detectInPersonOnly: detectInPersonOnly,
      parseRegDate: parseRegDate,
      parseRegistrationDates: parseRegistrationDates,
      parseDetailPage: parseDetailPage,
      canRecordSession: canRecordSession,
      nextUpcomingRegOpenMs: nextUpcomingRegOpenMs,
      resetRunGuardForWatchTick: resetRunGuardForWatchTick,
      defaultRunAt: defaultRunAt,
      earliestRegOpenMs: earliestRegOpenMs,
      waitForRegister: waitForRegister,
      stopRun: stopRun,
      isCheckoutPage: isCheckoutPage,
      isPaymentPage: isPaymentPage,
      runFlow: runFlow,
      getLastPollMs: function () { return __lastPollMs; },
      getStage: function () { return __currentStage; },
      // v1.3 測試先用
      getRegisterClicked: function () { return !!(__currentRun && __currentRun.registerClicked); },
      getWatchdogReloaded: function () { return __watchdogReloaded; },
      getPageRequestedAt: function () { return __pageRequestedAt; },
      hasPrepareReloaded: function () { return __prepareReloaded; },
      getIdlePollMs: function () { return IDLE_POLL_MS; },
      // v1.4 測試先用
      getDirectJumped: function () { return !!(__currentRun && __currentRun.directJumped); },
      detectNotOpenError: detectNotOpenError,
      detectFullStatus: detectFullStatus,
      // v1.9 測試先用
      isLoginPage: isLoginPage,
      getSavedUserEmails: getSavedUserEmails,
      shouldShowLoginPicker: shouldShowLoginPicker,
      showLoginPicker: showLoginPicker,
      fillLoginForm: fillLoginForm,
      findLoginInputs: findLoginInputs,
      // v1.9 登入偵測測試先用
      decideLoginState: decideLoginState,
      collectLoginSignals: collectLoginSignals,
      detectLoginReport: detectLoginReport,
      isSocialSitePage: isSocialSitePage,
      // v1.10 等位測試先用
      isWatching: isWatching,
      getWatchUntilMs: function () {
        return (__currentRun && __currentRun.watchUntilMs) || 0;
      },
      getWatchWindowMs: function () { return WATCH_WINDOW_MS; },
      setWatchPollMs: function (ms) { __watchPollMs = ms; },
      getWatchPollMs: function () { return __watchPollMs; }
    };
  }

  if (typeof document !== 'undefined' && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
