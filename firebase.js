// Firebase Auth + Firestore REST API helper
// API Keyはクライアントサイド公開前提（Firebase標準）

const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyBcuXMkbbhpB1YBnoN2XPZa7VU0IJoA4kM',
  projectId: 'oshicheck'
};

const AUTH_BASE = 'https://identitytoolkit.googleapis.com/v1/accounts';
const TOKEN_BASE = 'https://securetoken.googleapis.com/v1/token';
const FS_BASE = () => `https://firestore.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}/databases/(default)/documents`;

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
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: auth.refreshToken })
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

// 読めなかったとき（トークン・通信・権限の失敗）は null を返す。
// 空の配列は「クラウドに1件も無い」の意味だけに使う（Issue #23）。
async function fsGetChannels(uid) {
  const idToken = await fbGetIdToken();
  if (!idToken) return null;

  let data;
  try {
    const res = await fetch(`${FS_BASE()}/users/${uid}/channels`, {
      headers: { 'Authorization': `Bearer ${idToken}` }
    });
    if (!res.ok) return null;
    data = await res.json();
  } catch (e) {
    return null;
  }
  if (!data.documents) return [];

  return data.documents.map(_docToChannel);
}

async function fsSaveChannel(uid, channel) {
  const idToken = await fbGetIdToken();
  if (!idToken) return;

  await fetch(`${FS_BASE()}/users/${uid}/channels/${channel.id}`, {
    method: 'PATCH',
    headers: { 'Authorization': `Bearer ${idToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: _channelToDoc(channel) })
  });
}

async function fsDeleteChannel(uid, channelId) {
  const idToken = await fbGetIdToken();
  if (!idToken) return;

  await fetch(`${FS_BASE()}/users/${uid}/channels/${channelId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${idToken}` }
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
