// Firebase Auth + Firestore REST API helper
// API Keyはクライアントサイド公開前提（Firebase標準）

const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyBcuXMkbbhpB1YBnoN2XPZa7VU0IJoA4kM',
  projectId: 'oshicheck'
};

const AUTH_BASE = 'https://identitytoolkit.googleapis.com/v1/accounts';
const TOKEN_BASE = 'https://securetoken.googleapis.com/v1/token';
const FS_BASE = () => `https://firestore.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}/databases/(default)/documents`;

// 1回の問い合わせを待つ上限。同期が終わらないと、起動時の配信確認も始まらない
const FS_TIMEOUT_MS = 10_000;

// ── Auth ─────────────────────────────────────────────────────────────────────

async function fbSignUp(email, password) {
  const res = await fetch(`${AUTH_BASE}:signUp?key=${FIREBASE_CONFIG.apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true })
  });
  const data = await res.json();
  if (data.error) throw new Error(_authError(data.error.message));
  await _saveAuth(data);
  return data;
}

async function fbSignIn(email, password) {
  const res = await fetch(`${AUTH_BASE}:signInWithPassword?key=${FIREBASE_CONFIG.apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true })
  });
  const data = await res.json();
  if (data.error) throw new Error(_authError(data.error.message));
  await _saveAuth(data);
  return data;
}

// パスワード再設定メールを送る（Issue #30）。文面の言語は X-Firebase-Locale で決まる。
// 登録の無いアドレスでも成功として扱う（登録の有無を他人に知らせないため。
// Firebase 側の列挙防止が有効な間は、そもそも EMAIL_NOT_FOUND は返らない）。
async function fbSendPasswordReset(email) {
  const res = await fetch(`${AUTH_BASE}:sendOobCode?key=${FIREBASE_CONFIG.apiKey}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Firebase-Locale': chrome.i18n.getUILanguage().startsWith('ja') ? 'ja' : 'en'
    },
    body: JSON.stringify({ requestType: 'PASSWORD_RESET', email })
  });
  const data = await res.json();
  if (data.error && data.error.message !== 'EMAIL_NOT_FOUND') throw new Error(_authError(data.error.message));
}

async function fbSignOut() {
  await chrome.storage.local.remove('auth');
}

// パスワードを変えた・アカウントが消えた／止められた・トークンが壊れている
const DEAD_TOKEN_RE = /^(TOKEN_EXPIRED|USER_DISABLED|USER_NOT_FOUND|INVALID_REFRESH_TOKEN|MISSING_REFRESH_TOKEN)\b/;

async function fbGetIdToken() {
  const { auth } = await chrome.storage.local.get('auth');
  if (!auth) return null;

  // トークンの有効期限確認（5分前にリフレッシュ）
  if (auth.expiresAt > Date.now() + 5 * 60 * 1000) return auth.idToken;

  // リフレッシュ
  // ログイン情報を消すのは、Firebase が「もう使えない」と答えたときだけ（Issue #30）。
  // 通信の失敗や Firebase 側の一時的な障害で消すと、本人は何もしていないのに再ログインが要る。
  let data;
  try {
    const res = await fetch(`${TOKEN_BASE}?key=${FIREBASE_CONFIG.apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: auth.refreshToken }),
      signal: AbortSignal.timeout(FS_TIMEOUT_MS)
    });
    data = await res.json();
  } catch (e) {
    return null;
  }
  if (DEAD_TOKEN_RE.test(data.error?.message || '')) { await fbSignOut(); return null; }
  if (data.error || !data.id_token) return null;

  const updated = { ...auth, idToken: data.id_token, refreshToken: data.refresh_token, expiresAt: Date.now() + Number(data.expires_in) * 1000 };
  await chrome.storage.local.set({ auth: updated });
  return data.id_token;
}

async function fbGetCurrentUser() {
  const { auth } = await chrome.storage.local.get('auth');
  return auth || null;
}

// ── Firestore ─────────────────────────────────────────────────────────────────

// 全件読めたときだけ配列を返す。途中で1回でも失敗したら null（Issue #23・#32）。
// 空の配列は「クラウドに1件も無い」の意味だけに使う。一部しか読めていない一覧を返すと、
// 同期が「別のPCで消された」と取り違えて手元のチャンネルを消してしまう。
async function fsGetChannels(uid) {
  const idToken = await fbGetIdToken();
  if (!idToken) return null;

  const docs = [];
  let pageToken = '';
  try {
    for (let page = 0; page < 20; page++) {
      const params = new URLSearchParams({ pageSize: '300' });
      if (pageToken) params.set('pageToken', pageToken);
      const res = await fetch(`${FS_BASE()}/users/${uid}/channels?${params}`, {
        headers: { 'Authorization': `Bearer ${idToken}` },
        signal: AbortSignal.timeout(FS_TIMEOUT_MS)
      });
      if (!res.ok) return null;
      const data = await res.json();
      docs.push(...(data.documents || []));
      if (!data.nextPageToken) return docs.map(_docToChannel);
      pageToken = data.nextPageToken;
    }
  } catch (e) {
    // 下の null へ
  }
  return null;
}

// 保存・削除は、クラウドが受け付けたと確かめられたときだけ true を返す
async function fsSaveChannel(uid, channel) {
  return _fsWrite(uid, channel.id, { method: 'PATCH', body: JSON.stringify({ fields: _channelToDoc(channel) }) });
}

async function fsDeleteChannel(uid, channelId) {
  return _fsWrite(uid, channelId, { method: 'DELETE' });
}

async function _fsWrite(uid, docId, opts) {
  const idToken = await fbGetIdToken();
  if (!idToken) return false;
  try {
    const res = await fetch(`${FS_BASE()}/users/${uid}/channels/${docId}`, {
      ...opts,
      headers: { 'Authorization': `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(FS_TIMEOUT_MS)
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

// ── チャンネルの同期（Issue #23・#32） ────────────────────────────────────────
//
// 手元の一覧とクラウドの一覧をそろえる。クラウドへの保存・削除はすべてここを通す。
// 呼ぶのは、ログイン時・ブラウザ起動時・設定画面を開いたとき・チャンネルの追加と削除の直後・
// 前回の同期から6時間たった巡回のとき。
//
// chrome.storage.local の syncState:
//   uid      … どのアカウントの記録か。違うアカウントでログインしたら捨てる
//              （残すと「前のアカウントのクラウドにはあった」チャンネルを消してしまう）
//   known    … クラウドにあると確かめたチャンネルのキー。これがあるのにクラウドに無ければ、別のPCで消された
//   deleted  … このPCで消したが、クラウドからはまだ消せていないチャンネルのキー。送れるまで毎回やり直す
//   lastSync … 最後に同期できた時刻
//
// 決まりごと:
// - 同じチャンネル（サイト＋チャンネルID）は手元のものを残す。配信状態を保つため。id だけクラウドに合わせる
// - known が無いチャンネルは、このPCで足してまだ送れていないものとして送る。
//   この版への更新直後は known が空なので、初回は消さずに足し合わせるだけになる
// - 無料プランで5件を超えても全部残す（追加だけ止まる）
// - ログアウト中に手元で消したものは、次のログインでクラウドから戻る
//   （共用PCの片付けで消したときに、ほかのPCの分まで消さないため）
// - クラウドを全件読めなかったときは何もしない

const channelKey = (ch) => `${ch.platform}:${ch.channelId}`;

// channels と syncState の「読んで→直して→書く」は必ずこの中で行う。
// 設定画面と background が同時に書くと、後から書いたほうがもう片方の変更を消してしまう。
// 中で通信を待たないこと（ほかの画面の操作が止まる）。
const withStore = (fn) => navigator.locks.request('oshi-store', fn);

const _emptySync = (uid) => ({ uid, known: [], deleted: [], lastSync: 0 });

// このPCで足した／消したことを記録する。withStore の中で呼ぶ
async function noteChannelAdded(ch) {
  const { syncState } = await chrome.storage.local.get('syncState');
  if (!syncState) return;
  const k = channelKey(ch);
  await chrome.storage.local.set({ syncState: {
    ...syncState,
    known: syncState.known.filter(x => x !== k),
    deleted: syncState.deleted.filter(x => x !== k)
  } });
}

async function noteChannelRemoved(ch) {
  const { auth, syncState } = await chrome.storage.local.get(['auth', 'syncState']);
  if (!auth?.uid) return;
  const st = syncState?.uid === auth.uid ? syncState : _emptySync(auth.uid);
  const k = channelKey(ch);
  await chrome.storage.local.set({ syncState: {
    ...st,
    known: st.known.filter(x => x !== k),
    deleted: [...new Set([...st.deleted, k])]
  } });
}

// 戻り値: 同期できたら true。ログインしていない・読めなかったときは false（手元はそのまま）
function syncChannels() {
  return navigator.locks.request('oshi-sync', async () => {
    try {
      return await _syncChannels();
    } catch (e) {
      console.error('同期に失敗:', e);
      return false;
    }
  });
}

async function _syncChannels() {
  const { auth } = await chrome.storage.local.get('auth');
  const uid = auth?.uid;
  if (!uid) return false;
  const remote = await fsGetChannels(uid);
  if (!remote) return false;

  const docIds = new Map();       // キー → クラウドのドキュメントid（同じチャンネルが2つ入っていることがある）
  const remoteByKey = new Map();
  for (const ch of remote) {
    if (!ch.platform || !ch.channelId) continue;
    const k = channelKey(ch);
    if (!remoteByKey.has(k)) remoteByKey.set(k, ch);
    docIds.set(k, [...(docIds.get(k) || []), ch.id]);
  }

  const plan = await withStore(async () => {
    const now = await chrome.storage.local.get(['auth', 'channels', 'syncState']);
    if (now.auth?.uid !== uid) return null;   // 読んでいる間にログアウト・切り替えがあった
    const st = now.syncState?.uid === uid ? now.syncState : _emptySync(uid);
    const known = new Set(st.known);
    const deleted = new Set(st.deleted);

    const seen = new Set();
    const merged = [];
    const toUpload = [];
    for (const ch of now.channels || []) {
      const k = channelKey(ch);
      if (seen.has(k)) continue;
      seen.add(k);
      const r = deleted.has(k) ? undefined : remoteByKey.get(k);
      if (r) merged.push({ ...ch, id: r.id });
      else if (!known.has(k)) { merged.push(ch); toUpload.push(ch); }
      // known なのにクラウドに無い → 別のPCで消された。手元からも消す
    }
    for (const [k, ch] of remoteByKey) if (!seen.has(k) && !deleted.has(k)) merged.push(ch);

    await chrome.storage.local.set({
      channels: merged,
      syncState: {
        uid,
        known: [...remoteByKey.keys()].filter(k => !deleted.has(k)),
        deleted: [...deleted],
        lastSync: Date.now()
      }
    });
    return { toUpload, toDelete: [...deleted] };
  });
  if (!plan) return false;

  for (const k of plan.toDelete) {
    let ok = true;
    for (const id of docIds.get(k) || []) ok = (await fsDeleteChannel(uid, id)) && ok;
    if (ok) await _updateSync(uid, st => ({ ...st, deleted: st.deleted.filter(x => x !== k) }));
  }
  for (const ch of plan.toUpload) {
    const k = channelKey(ch);
    const { channels = [] } = await chrome.storage.local.get('channels');
    if (!channels.some(c => c.id === ch.id)) continue;   // 送る前に消された
    if (!(await fsSaveChannel(uid, ch))) continue;       // 次の同期で送り直す
    // 送っている間に消されていたら known にしない（deleted に入っているので次の同期で消える）
    await _updateSync(uid, (st, chs) =>
      chs.some(c => c.id === ch.id) ? { ...st, known: [...new Set([...st.known, k])] } : st);
  }
  return true;
}

function _updateSync(uid, fn) {
  return withStore(async () => {
    const { syncState, channels = [] } = await chrome.storage.local.get(['syncState', 'channels']);
    if (syncState?.uid !== uid) return;
    await chrome.storage.local.set({ syncState: fn(syncState, channels) });
  });
}

async function fsGetPlan(uid) {
  const idToken = await fbGetIdToken();
  if (!idToken) return 'free';

  const res = await fetch(`${FS_BASE()}/users/${uid}/subscription/plan`, {
    headers: { 'Authorization': `Bearer ${idToken}` }
  });
  const data = await res.json();
  return data.fields?.value?.stringValue || 'free';
}

// サーバー側のプランを読み直して chrome.storage.local の plan に反映する（Issue #17）。
// Proへの昇格・解約はwebhookがFirestoreを書き換えるだけなので、拡張側が読み直さない限り
// 手元の plan はログイン時の値のまま変わらない。
// 戻り値: 'pro' / 'free' / null（判定できなかった）。
// 通信やトークンの失敗で null のときは手元の値を触らない。読めなかっただけで Pro を free に落とさないため。
async function fsRefreshPlan() {
  try {
    const { auth } = await chrome.storage.local.get('auth');
    if (!auth?.uid) return null;
    const idToken = await fbGetIdToken();
    if (!idToken) return null;

    const res = await fetch(`${FS_BASE()}/users/${auth.uid}/subscription/plan`, {
      headers: { 'Authorization': `Bearer ${idToken}` }
    });
    let plan;
    if (res.ok) {
      const data = await res.json();
      plan = data.fields?.value?.stringValue === 'pro' ? 'pro' : 'free';
    } else if (res.status === 404) {
      plan = 'free';  // プランのドキュメント自体が無い＝一度も課金していない
    } else {
      return null;
    }
    await chrome.storage.local.set({ plan });
    return plan;
  } catch (e) {
    return null;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

async function _saveAuth(data) {
  await chrome.storage.local.set({
    auth: {
      uid: data.localId,
      email: data.email,
      idToken: data.idToken,
      refreshToken: data.refreshToken,
      expiresAt: Date.now() + Number(data.expiresIn) * 1000
    }
  });
}

function _channelToDoc(ch) {
  return {
    id:         { stringValue: ch.id },
    platform:   { stringValue: ch.platform },
    channelId:  { stringValue: ch.channelId },
    name:       { stringValue: ch.name },
    thumbnail:  { stringValue: ch.thumbnail || '' }
  };
}

function _docToChannel(doc) {
  const f = doc.fields || {};
  return {
    id:          f.id?.stringValue || doc.name.split('/').pop(),
    platform:    f.platform?.stringValue || '',
    channelId:   f.channelId?.stringValue || '',
    name:        f.name?.stringValue || '',
    thumbnail:   f.thumbnail?.stringValue || '',
    isLive:      false,
    lastChecked: null
  };
}

function _authError(code) {
  const map = {
    EMAIL_EXISTS:             'このメールアドレスはすでに登録されています',
    INVALID_LOGIN_CREDENTIALS:'メールアドレスまたはパスワードが違います',
    WEAK_PASSWORD:            'パスワードは6文字以上必要です',
    INVALID_EMAIL:            'メールアドレスの形式が正しくありません',
    TOO_MANY_ATTEMPTS_TRY_LATER: 'しばらく時間をおいて再試行してください',
    RESET_PASSWORD_EXCEED_LIMIT: 'しばらく時間をおいて再試行してください'
  };
  return map[code] || `エラーが発生しました（${code}）`;
}
