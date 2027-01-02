importScripts('analytics.js', 'firebase.js');

const API_BASE = 'https://oshicheck.vercel.app';
const ALARM_NAME = 'oshicheck-poll';
// サーバーコスト（Vercel Fluid Active CPU）削減のため 2分→10分（v0.1.5）。
// PC操作中なら10分以内に通知される。離席中はさらに間引く（下のisPollSkippable参照）。
const POLL_MINUTES = 10;
// 離席（idle）判定のしきい値と、離席中の実効ポーリング間隔
const IDLE_THRESHOLD_SEC = 600;
const IDLE_POLL_MINUTES = 30;
// PCに戻ったときの確認に失敗したら、少し待って1回だけやり直すためのタイマー
const RETRY_ALARM = 'oshicheck-return-retry';
// 開いたままのブラウザにも別のPCでの追加・削除が届くよう、これだけ空いたら巡回のついでに同期する
const SYNC_INTERVAL_MS = 6 * 60 * 60_000;

// 巡回タイマーが無ければ作る（Issue #28）。
// タイマーはふつう拡張の更新まで残るが保証は無く、ブラウザの再起動で消えることがある（Chrome の公式ドキュメント）。
// 作っているのは onInstalled だけなので、消えると次の更新まで起動時の1回しか確認されず、静かに止まる。
// service worker は起動のたびにここから読み込まれるので、ブラウザ起動時もここで拾える。
// 残っているタイマーは作り直さない（ポップアップを開くなどで目を覚ますたびに作り直すと、次の巡回が先送りされ続ける）。
// 間隔が今の設定と違うときだけ作り直す。
async function ensurePollAlarm() {
  const alarm = await chrome.alarms.get(ALARM_NAME);
  if (alarm?.periodInMinutes === POLL_MINUTES) return;
  await chrome.alarms.create(ALARM_NAME, { periodInMinutes: POLL_MINUTES });
}
ensurePollAlarm();

chrome.runtime.onInstalled.addListener(async (details) => {
  // 新しく入れたときだけ、登録画面を開いて最初の登録へ案内する（Issue #43）。更新では開かない。
  // newInstall は、入れた人のうち何人が登録まで進んだかを数えるための印（options.js が1人目の登録で消す）
  if (details.reason === 'install') {
    try {
      await chrome.storage.local.set({ newInstall: true });
      await chrome.runtime.openOptionsPage();
    } catch (e) {
      console.error('設定画面を開けませんでした:', e);
    }
  }
  await chrome.alarms.create(ALARM_NAME, { periodInMinutes: POLL_MINUTES });
  await checkAllChannels();
  if (details.reason === 'install') sendEvent('extension_install');
});

chrome.runtime.onStartup.addListener(async () => {
  // ブラウザ起動時にプランを読み直す。設定画面を開かない人でも、解約・昇格がここで反映される（Issue #17）
  await fsRefreshPlan();
  // 別のPCで足した・消したチャンネルを、確認の前に反映する（Issue #32）
  await syncChannels();
  await checkAllChannels();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === RETRY_ALARM) {
    if (await isCheckStale() && !(await isPollSkippable())) await checkAllChannels();
    return;
  }
  if (alarm.name !== ALARM_NAME) return;
  if (await isPollSkippable()) return;
  await syncIfOld();
  await checkAllChannels();
});

async function syncIfOld() {
  const { auth, syncState } = await chrome.storage.local.get(['auth', 'syncState']);
  if (!auth) return;
  const last = syncState?.uid === auth.uid ? syncState.lastSync : 0;
  if (Date.now() - last >= SYNC_INTERVAL_MS) await syncChannels();
}

// ロックや離席からPCに戻ったら、次の巡回を待たずに確認する（Issue #33）。
// 留守中の巡回は飛ばしているので、これが無いと戻ってから最大10分、通知もバッジも古いままになる。
// 前回の確認から POLL_MINUTES たっているときだけ動かす（短い離席のたびに問い合わせを増やさない）。
chrome.idle.setDetectionInterval(IDLE_THRESHOLD_SEC);
chrome.idle.onStateChanged.addListener(async (state) => {
  if (state !== 'active' || !(await isCheckStale())) return;
  await checkAllChannels();
  // スリープから戻った直後はネットがまだつながっていないことがある。lastChecked は成功時にしか進まない
  if (await isCheckStale()) await chrome.alarms.create(RETRY_ALARM, { delayInMinutes: 0.5 });
});

async function isCheckStale() {
  const { channels = [], lastChecked = 0 } = await chrome.storage.local.get(['channels', 'lastChecked']);
  return channels.length > 0 && Date.now() - lastChecked >= POLL_MINUTES * 60_000;
}

// 画面ロック中はポーリングしない。離席中（入力なしが続く）は間隔をIDLE_POLL_MINUTESまで延ばす。
// どちらも「通知を見る人がいない時間帯のサーバーコスト」を削る目的。判定に失敗したら通常通り実行。
async function isPollSkippable() {
  try {
    const state = await chrome.idle.queryState(IDLE_THRESHOLD_SEC);
    if (state === 'locked') return true;
    if (state === 'idle') {
      const { lastChecked = 0 } = await chrome.storage.local.get('lastChecked');
      return Date.now() - lastChecked < IDLE_POLL_MINUTES * 60_000;
    }
  } catch (e) {
    // idle APIが使えない環境では常にポーリングする
  }
  return false;
}

// 通知から配信ページを開く。本体を押しても「視聴する」ボタンを押しても同じ（Issue #21）。
// 以前はボタンにしか反応しなかった。Mac ではボタンが最初は隠れていることが多く、本体を押す人のほうが多い。
// 計測はイベント名で本体/ボタンを分ける（プライバシーポリシーに書いた送信項目＝イベント名と
// プラットフォーム名の範囲に収めるため、別の項目は足さない）。表示数は live_notify。
async function openFromNotification(notifId, via) {
  if (!notifId.startsWith('live-')) return;
  const { channels = [] } = await chrome.storage.local.get('channels');
  // v0.2.10 までに出した通知は id で作ってあるので、どちらでも探せるようにする
  const key = notifId.replace(/^live-/, '').replace(/-\d+$/, '');
  const channel = channels.find(ch => channelKey(ch) === key || ch.id === key);
  const url = channel && getStreamUrl(channel);
  if (url) {
    chrome.tabs.create({ url });
    sendEvent(`notify_click_${via}`, { platform: channel.platform });
  }
  chrome.notifications.clear(notifId);
}

chrome.notifications.onClicked.addListener((notifId) => openFromNotification(notifId, 'body'));

chrome.notifications.onButtonClicked.addListener((notifId, btnIdx) => {
  if (btnIdx === 0) openFromNotification(notifId, 'button');
});

// 確認は同時に1本だけ走らせる（Issue #25）。
// ブラウザを起動すると、起動時の確認と、閉じている間に過ぎたタイマーの確認がほぼ同時に始まる。
// 2本とも同じ古い状態（配信していなかった）を読むので、同じ配信の通知が2回鳴っていた。
// 確認中にもう一度呼ばれたら、新しく始めず、走っている確認の終わりを待つだけにする。
// service worker が止まると目印も消えるが、そのときは確認も止まっているので困らない。
let inflightCheck = null;
let checkingKeys = new Set();   // 直近の確認が対象にしたチャンネル
function checkAllChannels() {
  inflightCheck ??= runCheck().finally(() => { inflightCheck = null; });
  return inflightCheck;
}

// 一覧が変わったら、次の巡回を待たずに反映する（Issue #35）。
// 設定画面での追加・削除だけでなく、ログイン時や別のPCから同期で届いた分もここを通る。
// - アイコンの数字はいつも一覧に合わせる（削除したとき。最後の1件を消したときも消える）
// - 増えたチャンネルがあれば確認する。走っている確認に間に合わなかったときは、終わってからもう1回
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.channels) return;
  const list = changes.channels.newValue || [];
  updateBadge(list);

  const before = new Set((changes.channels.oldValue || []).map(channelKey));
  const added = list.map(channelKey).filter(k => !before.has(k));
  if (!added.length) return;
  if (inflightCheck) {
    await inflightCheck;
    if (added.every(k => checkingKeys.has(k))) return;
  }
  await checkAllChannels();
});

// バッジでライブ中件数を表示
function updateBadge(channels) {
  const liveCount = channels.filter(ch => ch.isLive).length;
  chrome.action.setBadgeText({ text: liveCount ? String(liveCount) : '' });
  if (liveCount) chrome.action.setBadgeBackgroundColor({ color: '#eb0400' });
}

async function runCheck() {
  const { channels = [] } = await chrome.storage.local.get('channels');
  checkingKeys = new Set(channels.map(channelKey));
  if (!channels.length) return;

  const prev = new Map(channels.map(ch => [ch.id, ch]));
  const updated = JSON.parse(JSON.stringify(channels));

  // ソートしておくと、同じチャンネル集合なら並び順に関わらずクエリが一致し
  // CDNキャッシュ（s-maxage）が共有されやすくなる
  const idsFor = (platform) =>
    channels.filter(ch => ch.platform === platform).map(ch => ch.channelId).sort();

  const youtubeIds      = idsFor('youtube');
  const twitchLogins    = idsFor('twitch');
  const twitcastingIds  = idsFor('twitcasting');
  const showroomKeys    = idsFor('showroom');
  const whowatchPaths   = idsFor('whowatch');
  const niconicoIds     = idsFor('niconico');
  const seventeenRooms  = idsFor('17live');
  const kickSlugs       = idsFor('kick');

  try {
    const params = new URLSearchParams();
    if (youtubeIds.length)     params.set('youtube', youtubeIds.join(','));
    if (twitchLogins.length)   params.set('twitch', twitchLogins.join(','));
    if (twitcastingIds.length) params.set('twitcasting', twitcastingIds.join(','));
    if (showroomKeys.length)   params.set('showroom', showroomKeys.join(','));
    if (whowatchPaths.length)  params.set('whowatch', whowatchPaths.join(','));
    if (niconicoIds.length)    params.set('niconico', niconicoIds.join(','));
    if (seventeenRooms.length) params.set('17live', seventeenRooms.join(','));
    if (kickSlugs.length)      params.set('kick', kickSlugs.join(','));

    // 待つのは25秒まで（Issue #26）。上限が無いと、サーバーが応答しないあいだ確認が1本に絞られたまま
    // （上の inflightCheck）次の確認も詰まる。サーバー側は1サイト20秒で打ち切って返すので、ふだんは届かない。
    // 打ち切ったら下の catch で今回の更新をやめ、前回の状態を保つ。
    const res = await fetch(`${API_BASE}/api/status?${params}`, {
      headers: { 'x-oshi-key': EXT_SHARED_KEY },
      signal: AbortSignal.timeout(25_000)
    });
    if (!res.ok) throw new Error(`API error: ${res.status}`);
    const data = await res.json();

    for (const ch of updated) {
      if (ch.platform === 'youtube') {
        const s = data.youtube?.[ch.channelId];
        if (s) { ch.isLive = s.isLive; ch.liveVideoId = s.videoId; ch.lastChecked = Date.now(); }
      } else if (ch.platform === 'twitch') {
        const s = data.twitch?.[ch.channelId];
        if (s) { ch.isLive = s.isLive; ch.sessionId = s.sessionId; ch.lastChecked = Date.now(); }
      } else if (ch.platform === 'twitcasting') {
        const s = data.twitcasting?.[ch.channelId];
        if (s) { ch.isLive = s.isLive; ch.movieId = s.movieId; ch.lastChecked = Date.now(); }
      } else if (ch.platform === 'showroom') {
        const s = data.showroom?.[ch.channelId];
        if (s) { ch.isLive = s.isLive; ch.sessionId = s.sessionId; ch.lastChecked = Date.now(); }
      } else if (ch.platform === 'whowatch') {
        const s = data.whowatch?.[ch.channelId];
        if (s) {
          ch.isLive = s.isLive;
          ch.liveId = s.liveId;
          ch.lastChecked = Date.now();
          if (s.name && s.name !== ch.channelId) ch.name = s.name;
          if (s.thumbnail) ch.thumbnail = s.thumbnail;
        }
      } else if (ch.platform === 'niconico') {
        const s = data.niconico?.[ch.channelId];
        if (s) {
          ch.isLive = s.isLive;
          ch.liveId = s.liveId;
          ch.lastChecked = Date.now();
          if (s.name && s.name !== ch.channelId) ch.name = s.name;
          if (s.thumbnail) ch.thumbnail = s.thumbnail;
        }
      } else if (ch.platform === '17live') {
        const s = data['17live']?.[ch.channelId];
        if (s) {
          ch.isLive = s.isLive;
          ch.sessionId = s.sessionId;
          ch.lastChecked = Date.now();
          if (s.name && s.name !== ch.channelId) ch.name = s.name;
          if (s.thumbnail) ch.thumbnail = s.thumbnail;
        }
      } else if (ch.platform === 'kick') {
        const s = data.kick?.[ch.channelId];
        if (s) { ch.isLive = s.isLive; ch.sessionId = s.sessionId; ch.lastChecked = Date.now(); }
      }
    }
  } catch (e) {
    console.error('Status check failed:', e);
    return;
  }

  const toNotify = new Set();
  for (const ch of updated) {
    if (updateSession(prev.get(ch.id), ch)) toNotify.add(channelKey(ch));
  }

  // 問い合わせを待つ間に設定画面で追加・削除されていることがある（Issue #20）。
  // 最初に読んだ一覧をそのまま書き戻すとその操作が消えるので、書く直前に読み直し、
  // その一覧を土台に配信状態の項目だけを突き合わせて上書きする。
  // 突き合わせは id ではなくチャンネルで行う。ログイン中は、追加した直後の同期で id が
  // クラウド側のものに変わることがあり、id だと確認の結果が捨てられる（Issue #35）。
  // 間に削除されたものは書かず（通知もしない）、間に追加されたものはそのまま残す。
  const byKey = new Map(updated.map(ch => [channelKey(ch), ch]));
  const merged = await withStore(async () => {
    const { channels: latest = [] } = await chrome.storage.local.get('channels');
    const list = latest.map(ch => {
      const u = byKey.get(channelKey(ch));
      if (!u) return ch;
      const m = { ...ch };
      for (const k of STATUS_FIELDS) if (k in u) m[k] = u[k];
      return m;
    });
    for (const ch of list) {
      if (toNotify.has(channelKey(ch))) await sendNotification(ch);
    }
    await chrome.storage.local.set({ channels: list, lastChecked: Date.now() });
    return list;
  });

  updateBadge(merged);
}

// checkAllChannels が書き換える項目（配信状態と、サーバーが返す表示名・アイコン）
const STATUS_FIELDS = ['isLive', 'liveVideoId', 'movieId', 'liveId', 'sessionId', 'seenSessions', 'lastChecked', 'name', 'thumbnail'];

// 通知するかを決め、見た配信の番号を ch.seenSessions に残す（Issue #31）。
// 以前は「配信なし → 配信中」の変化だけを見ていたので、配信中にPCを閉じて次に開いたとき
// 別の配信が始まっていると、前回も今回も「配信中」で通知が鳴らなかった。配信の番号が変わったときも鳴らす。
// - 番号を1つも記録していないとき（この版への更新直後など）は、鳴らさず記録だけする
// - 直近の数件を覚えておく。YouTube で2枠を同時に配信している人は、片方が終わると
//   もう片方の番号に戻ることがあり、直前の1件だけだと鳴らし終えた配信でもう一度鳴る
// - ツイキャスは続けて枠を取り直すことがある。番号が変わるたびに鳴らすと連続枠で鳴り続けるので、
//   前回の確認から時間が空いたとき（PCを閉じていたとき）だけ番号を比べる
// - 「配信なし → 配信中」でも、知らせ済みの番号なら鳴らさない（Issue #40）。配信サイトへの問い合わせが
//   失敗して一度「配信なし」と返ると、同じ配信でもう一度鳴っていた
// - そのとき番号が取れなければ、鳴らして記録を空にする。古い記録を残すと、次の確認で番号が
//   取れたときに「別の配信」に見えて、同じ配信で2回鳴る
const MAX_SEEN_SESSIONS = 5;
const TWITCASTING_GAP_MS = 60 * 60_000;
function updateSession(before, ch) {
  if (!ch.isLive) return false;
  const raw = { youtube: ch.liveVideoId, twitcasting: ch.movieId, whowatch: ch.liveId, niconico: ch.liveId }[ch.platform] ?? ch.sessionId;
  const session = raw ? String(raw) : null;

  const seen = before.seenSessions ?? [];
  if (!before.isLive) {
    if (session && seen.includes(session)) return false;
    ch.seenSessions = session ? [...seen, session].slice(-MAX_SEEN_SESSIONS) : [];
    return true;
  }
  if (!session || seen.includes(session)) return false;
  ch.seenSessions = [...seen, session].slice(-MAX_SEEN_SESSIONS);
  if (!seen.length) return false;
  if (ch.platform === 'twitcasting') return ch.lastChecked - (before.lastChecked ?? 0) >= TWITCASTING_GAP_MS;
  return true;
}

async function sendNotification(channel) {
  sendEvent('live_notify', { platform: channel.platform });
  const platform = {
    youtube: 'YouTube', twitch: 'Twitch', showroom: 'SHOWROOM',
    twitcasting: chrome.i18n.getMessage('platformTwitcasting'),
    whowatch: chrome.i18n.getMessage('platformWhowatch'),
    niconico: chrome.i18n.getMessage('platformNiconico'),
    '17live': '17LIVE',
    kick: 'Kick'
  }[channel.platform] ?? channel.platform;
  const url = getStreamUrl(channel);
  chrome.notifications.create(`live-${channelKey(channel)}-${Date.now()}`, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: chrome.i18n.getMessage('notifLiveTitle', [channel.name]),
    message: chrome.i18n.getMessage('notifLiveBody', [platform]),
    buttons: url ? [{ title: chrome.i18n.getMessage('notifWatch') }] : []
  }, (id) => {
    if (chrome.runtime.lastError) console.error('通知エラー:', chrome.runtime.lastError.message);
  });
}

function getStreamUrl(channel) {
  if (channel.platform === 'youtube' && channel.liveVideoId) {
    return `https://www.youtube.com/watch?v=${channel.liveVideoId}`;
  }
  if (channel.platform === 'twitch') {
    return `https://www.twitch.tv/${channel.channelId}`;
  }
  if (channel.platform === 'twitcasting') {
    if (channel.movieId) return `https://twitcasting.tv/${channel.channelId}/movie/${channel.movieId}`;
    return `https://twitcasting.tv/${channel.channelId}`;
  }
  if (channel.platform === 'showroom') {
    return `https://www.showroom-live.com/${channel.channelId}`;
  }
  if (channel.platform === 'whowatch') {
    if (channel.liveId) return `https://whowatch.tv/viewer/${channel.liveId}`;
    return `https://whowatch.tv/user/${channel.channelId}`;
  }
  if (channel.platform === 'niconico') {
    if (channel.liveId) return `https://live.nicovideo.jp/watch/${channel.liveId}`;
    return `https://www.nicovideo.jp/user/${channel.channelId}`;
  }
  if (channel.platform === '17live') {
    return `https://17.live/ja/live/${channel.channelId}`;
  }
  if (channel.platform === 'kick') {
    return `https://kick.com/${channel.channelId}`;
  }
  return null;
}
