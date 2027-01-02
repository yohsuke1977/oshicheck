const API_BASE = 'https://oshicheck.vercel.app';
const PLATFORM_LABEL = { youtube: 'YouTube', twitch: 'Twitch', twitcasting: t('platformTwitcasting'), showroom: 'SHOWROOM', whowatch: t('platformWhowatch'), niconico: t('platformNiconico'), '17live': '17LIVE', kick: 'Kick' };
const FREE_LIMIT = 5;

async function getChannelLimit() {
  const { plan } = await chrome.storage.local.get('plan');
  return plan === 'pro' ? 999 : FREE_LIMIT;
}

let pendingChannel = null;

async function init() {
  const { channels = [] } = await chrome.storage.local.get('channels');
  renderChannelList(channels);
  setupPlatformSwitch();
  await initAuth();
}

// 巡回や同期（background.js）が一覧を書き換えたら描き直す。
// 古い表示のままだと、同期で id が変わったチャンネルの「×」が効かない
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.channels) renderChannelList(changes.channels.newValue || []);
});

// ── 認証 ──────────────────────────────────────────────────────────────────────

async function initAuth() {
  const user = await fbGetCurrentUser();
  if (user) {
    // まず手元の値で描画し、サーバーのプランが違っていたら描き直す（通信を待たせない）
    await showSignedIn(user);
    await refreshPlanAndRerender();
    await syncChannels();
  } else {
    showSignedOut();
  }
}

// サーバー側のプランを読み直し、手元と違えば画面を描き直す（Issue #17）
let lastPlanRefresh = 0;
async function refreshPlanAndRerender() {
  lastPlanRefresh = Date.now();
  const { plan: before } = await chrome.storage.local.get('plan');
  const after = await fsRefreshPlan();
  if (!after || after === before) return;
  const user = await fbGetCurrentUser();
  if (user) await showSignedIn(user);
}

// 決済ページ（別タブ）から設定画面に戻ってきたときにも読み直す。
// 支払い直後に「Proにしたのに増やせない」とならないように。連打を避けて10秒に1回まで。
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible') return;
  if (Date.now() - lastPlanRefresh < 10_000) return;
  if (!(await fbGetCurrentUser())) return;
  await refreshPlanAndRerender();
});

function showSignedOut() {
  document.getElementById('authSignedOut').style.display = '';
  document.getElementById('authSignedIn').style.display = 'none';
  document.getElementById('firstGuideLogin').style.display = '';
}

async function showSignedIn(user) {
  document.getElementById('authSignedOut').style.display = 'none';
  document.getElementById('authSignedIn').style.display = '';
  document.getElementById('firstGuideLogin').style.display = 'none';
  document.getElementById('signedInEmail').textContent = user.email;

  const { plan } = await chrome.storage.local.get('plan');
  const planEl = document.getElementById('signedInPlan');
  const managePlanBtn = document.getElementById('managePlanBtn');
  if (plan === 'pro') {
    planEl.textContent = t('planPro');
    planEl.className = 'signed-in-plan pro';
    managePlanBtn.style.display = '';
  } else {
    planEl.textContent = t('planFree');
    planEl.className = 'signed-in-plan';
    managePlanBtn.style.display = 'none';
  }

  // チャンネルリストを再描画（プラン反映）
  const { channels = [] } = await chrome.storage.local.get('channels');
  renderChannelList(channels);
}

async function handleAuth(isSignUp) {
  const email = document.getElementById('authEmail').value.trim();
  const password = document.getElementById('authPassword').value;
  if (!email || !password) return setAuthMsg(t('authEnterBoth'), 'error');

  setAuthMsg(t('authProcessing'), '');
  try {
    const user = isSignUp ? await fbSignUp(email, password) : await fbSignIn(email, password);

    // Firestoreからプラン取得
    const plan = await fsGetPlan(user.localId);
    await chrome.storage.local.set({ plan });

    await syncChannels();

    await showSignedIn({ email: user.email });
    sendEvent(isSignUp ? 'sign_up' : 'sign_in');
  } catch (e) {
    setAuthMsg(e.message, 'error');
  }
}

document.getElementById('signInBtn').addEventListener('click', () => handleAuth(false));
document.getElementById('signUpBtn').addEventListener('click', () => handleAuth(true));

// パスワードの再設定（Issue #30）。登録の有無が他人に分からないよう、結果の文は常に同じにする
document.getElementById('resetPwBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const email = document.getElementById('authEmail').value.trim();
  if (!email) return setAuthMsg(t('authEnterEmail'), 'error');

  btn.disabled = true;
  setAuthMsg(t('authProcessing'), '');
  try {
    await fbSendPasswordReset(email);
    setAuthMsg(t('authResetSent'), 'success');
  } catch (err) {
    setAuthMsg(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('signOutBtn').addEventListener('click', async () => {
  await fbSignOut();
  await chrome.storage.local.remove('plan');
  showSignedOut();
  sendEvent('sign_out');
});

function setAuthMsg(msg, type) {
  const el = document.getElementById('authMsg');
  el.textContent = msg;
  el.className = 'auth-msg' + (type ? ` ${type}` : '');
}

// ── Platform switch ───────────────────────────────────────────────────────────

function setupPlatformSwitch() {
  document.querySelectorAll('input[name="platform"]').forEach(r => {
    r.addEventListener('change', () => {
      const label = document.getElementById('inputLabel');
      const input = document.getElementById('channelInput');
      const key = { youtube: 'Youtube', twitch: 'Twitch', twitcasting: 'Twitcasting', showroom: 'Showroom', whowatch: 'Whowatch', niconico: 'Niconico', '17live': 'Seventeen', kick: 'Kick' }[r.value];
      label.textContent = t(`label${key}`);
      input.placeholder = t(`ph${key}`);
      hidePreview();
      clearStatus();
      input.value = '';
    });
  });
}

// ── Add channel ───────────────────────────────────────────────────────────────

document.getElementById('addBtn').addEventListener('click', async () => {
  const platform = document.querySelector('input[name="platform"]:checked').value;
  const q = document.getElementById('channelInput').value.trim();
  if (!q) return setStatus(t('errEnterQuery'), 'error');

  setStatus(t('statusSearching'), 'loading');
  hidePreview();

  try {
    const res = await fetch(`${API_BASE}/api/channel-info?${new URLSearchParams({ platform, q })}`, {
      headers: { 'x-oshi-key': EXT_SHARED_KEY }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || t('errSearchFailed'));

    pendingChannel = { ...data, platform };
    clearStatus();
    showPreview(data, platform);
  } catch (e) {
    setStatus(e.message, 'error');
  }
});

document.getElementById('confirmBtn').addEventListener('click', async () => {
  if (!pendingChannel) return;

  const { channels = [] } = await chrome.storage.local.get('channels');
  const limit = await getChannelLimit();

  if (channels.length >= limit) {
    setStatus(t('errFreeLimit'), 'error');
    hidePreview();
    return;
  }

  const exists = channels.some(ch => ch.platform === pendingChannel.platform && ch.channelId === pendingChannel.channelId);
  if (exists) {
    setStatus(t('errAlreadyAdded'), 'error');
    hidePreview();
    return;
  }

  const newChannel = {
    id: crypto.randomUUID(),
    platform: pendingChannel.platform,
    channelId: pendingChannel.channelId,
    name: pendingChannel.name,
    thumbnail: pendingChannel.thumbnail,
    isLive: false,
    liveVideoId: null,
    lastChecked: null
  };
  sendEvent('channel_add', { platform: newChannel.platform });

  // 巡回（background.js）や同期も一覧を書くので、書く直前に読み直して足す（Issue #20）
  let isFirst = false;
  const latest = await withStore(async () => {
    const { channels: list = [] } = await chrome.storage.local.get('channels');
    isFirst = !list.length;
    if (!list.some(ch => channelKey(ch) === channelKey(newChannel))) {
      list.push(newChannel);
      await noteChannelAdded(newChannel);
      await chrome.storage.local.set({ channels: list });
    }
    return list;
  });
  syncChannels();   // クラウドへ送る。待たない（失敗しても次の同期で送り直す）
  pendingChannel = null;
  hidePreview();
  clearStatus();
  document.getElementById('channelInput').value = '';
  renderChannelList(latest);

  if (isFirst) {
    setStatus(t('statusFirstAdded'), 'success');
    // 新しく入れた人の1人目の登録だけを数える。extension_install と比べて登録率を見る（Issue #43）
    const { newInstall } = await chrome.storage.local.get('newInstall');
    if (newInstall) {
      await chrome.storage.local.remove('newInstall');
      sendEvent('first_channel_add', { platform: newChannel.platform });
    }
  }
});

// ── Channel list ──────────────────────────────────────────────────────────────

async function renderChannelList(channels) {
  const el = document.getElementById('channelList');
  const count = channels.length;
  const limit = await getChannelLimit();
  const atLimit = count >= limit;
  document.getElementById('firstGuide').style.display = count ? 'none' : '';

  // カウンター更新
  const counter = document.getElementById('channelCount');
  counter.textContent = limit >= 999 ? `${count} / ∞` : `${count} / ${limit}`;
  counter.className = 'channel-count' + (atLimit ? ' at-limit' : '');

  // 追加ボタンの状態
  document.getElementById('addBtn').disabled = atLimit;

  // アップグレード誘導
  document.getElementById('upgradePrompt').style.display = atLimit ? 'flex' : 'none';

  if (!channels.length) {
    el.innerHTML = `<p class="empty">${escHtml(t('listEmpty'))}</p>`;
    return;
  }

  el.innerHTML = channels.map(ch => `
    <div class="channel-row">
      ${safeUrl(ch.thumbnail)
        ? `<img src="${safeUrl(ch.thumbnail)}" alt="">`
        : `<div class="thumb-ph">▶</div>`}
      <span class="ch-name">${escHtml(ch.name)}</span>
      <span class="ch-platform ${ch.platform}">${PLATFORM_LABEL[ch.platform] ?? ch.platform}</span>
      <button class="btn-remove" data-id="${ch.id}" title="${escHtml(t('removeTitle'))}">×</button>
    </div>
  `).join('');

  el.querySelectorAll('.btn-remove').forEach(btn => {
    btn.addEventListener('click', () => removeChannel(btn.dataset.id));
  });
}

async function removeChannel(id) {
  const updated = await withStore(async () => {
    const { channels = [] } = await chrome.storage.local.get('channels');
    const target = channels.find(ch => ch.id === id);
    if (!target) return channels;
    const rest = channels.filter(ch => ch.id !== id);
    await noteChannelRemoved(target);
    await chrome.storage.local.set({ channels: rest });
    return rest;
  });
  renderChannelList(updated);
  syncChannels();   // クラウドからも消す。待たない（失敗しても次の同期で消し直す）
}

// ── UI helpers ────────────────────────────────────────────────────────────────

function showPreview(info, platform) {
  document.getElementById('previewThumb').src = info.thumbnail || '';
  document.getElementById('previewName').textContent = info.name;
  document.getElementById('previewPlatform').textContent = PLATFORM_LABEL[platform] ?? platform;
  document.getElementById('preview').style.display = 'flex';
}

function hidePreview() {
  document.getElementById('preview').style.display = 'none';
  pendingChannel = null;
}

function setStatus(msg, type = '') {
  const el = document.getElementById('addStatus');
  el.textContent = msg;
  el.className = 'add-status' + (type ? ` ${type}` : '');
}

function clearStatus() { setStatus(''); }

function escHtml(str) {
  return str.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// http(s)のURLのみ許可しHTMLエスケープ（属性へ安全に埋め込む）
function safeUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return '';
  return escHtml(url);
}

// ログイン情報を確かめられなかったとき。無効になっていればログイン欄に戻し、
// 一時的な失敗なら時間をおいてもらう（空のトークンで決済ページを開かない）
async function handleMissingToken() {
  if (await fbGetCurrentUser()) return alert(t('alertTokenRetry'));
  showSignedOut();
  setAuthMsg(t('authSignInAgain'), 'error');
  document.getElementById('authEmail').focus();
}

// Pro の申し込み・解約画面を開く。ログイン情報はURLに付けず、ヘッダーで送って画面のURLだけ受け取る（Issue #39）
async function openStripePage(api, btn) {
  btn.disabled = true;
  try {
    const idToken = await fbGetIdToken();
    if (!idToken) return await handleMissingToken();
    const res = await fetch(`${API_BASE}/api/${api}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${idToken}` },
      signal: AbortSignal.timeout(25_000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.url) return alert(data.error || t('alertOpenPageFailed'));
    chrome.tabs.create({ url: data.url });
  } catch (e) {
    alert(t('alertOpenPageFailed'));
  } finally {
    btn.disabled = false;
  }
}

document.getElementById('upgradeBtn')?.addEventListener('click', async (e) => {
  sendEvent('upgrade_click');
  if (!(await fbGetCurrentUser())) {
    alert(t('alertLoginForPro'));
    return;
  }
  await openStripePage('create-checkout', e.target);
});

document.getElementById('managePlanBtn')?.addEventListener('click', async (e) => {
  if (await fbGetCurrentUser()) await openStripePage('portal', e.target);
});

init();
