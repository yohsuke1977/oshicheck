// GET /api/channel-info?platform=youtube&q=@handle
// GET /api/channel-info?platform=twitch&q=username
// GET /api/channel-info?platform=twitcasting&q=username
// GET /api/channel-info?platform=showroom&q=room_url_key or URL
// GET /api/channel-info?platform=niconico&q=https://www.nicovideo.jp/user/123 or lv URL or userId
// GET /api/channel-info?platform=17live&q=https://17.live/ja/live/1234567 or profile URL or roomID
// GET /api/channel-info?platform=kick&q=https://kick.com/slug or slug
// Returns: { channelId, name, thumbnail }

let twitchTokenCache = null;
let kickTokenCache = null;

// URLの `?` `#` 以降（共有リンクの utm_source や #chat など）を捨てる。
// 捨てないと SHOWROOM / ふわっちでは `abc?x=1` がそのまま登録IDになり、
// 配信中の判定（完全一致）に永久に一致しない＝エラーにならずに通知が来なくなる（Issue #22）。
const stripQuery = (s) => String(s).trim().replace(/[?#].*$/, '');

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'x-oshi-key');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // 共有キー検証（EXT_SHARED_KEY未設定なら従来通り誰でも通る＝フェイルオープン）
  const requiredKey = process.env.EXT_SHARED_KEY;
  if (requiredKey && req.headers['x-oshi-key'] !== requiredKey) {
    return res.status(403).json({ error: 'forbidden' });
  }

  const { platform, q } = req.query;
  if (!q) return res.status(400).json({ error: 'q is required' });

  try {
    let info;
    if (platform === 'youtube')           info = await lookupYouTube(q);
    else if (platform === 'twitch')       info = await lookupTwitch(q);
    else if (platform === 'twitcasting')  info = await lookupTwitcasting(q);
    else if (platform === 'showroom')     info = await lookupShowroom(q);
    else if (platform === 'whowatch')     info = await lookupWhowatch(q);
    else if (platform === 'niconico')     info = await lookupNiconico(q);
    else if (platform === '17live')       info = await lookup17Live(q);
    else if (platform === 'kick')         info = await lookupKick(q);
    else return res.status(400).json({ error: 'Invalid platform' });

    res.json(info);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
};

// @ハンドルを取り出す（Issue #34）。日本語などのハンドルもあるので、半角英数字だけに絞らない。
// 絞ると `@abc推し` が `@abc` になり、別人のチャンネルが候補に出る。
// URLをコピーすると日本語が %E6... の形になるので元に戻す（壊れていて戻せないときはそのまま使う）。
function youtubeHandle(input) {
  const m = String(input).match(/[@＠]([^\/?#&\s]+)/);
  if (!m) return null;
  let handle = m[1];
  try { handle = decodeURIComponent(handle); } catch (e) {}
  return handle.normalize('NFC');
}

// 配信・動画のURLから動画の番号を取り出す（Issue #37）
function youtubeVideoId(input) {
  const s = String(input).trim();
  const m = s.match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:live|shorts|embed|v)\/)([\w-]{11})(?![\w-])/i)
         || (/youtube\.com\/watch\?/i.test(s) && s.match(/[?&]v=([\w-]{11})(?![\w-])/));
  return m ? m[1] : null;
}

async function lookupYouTube(input) {
  const key = process.env.YOUTUBE_API_KEY;
  let param;

  // 動画URLを先に見る（URLの後ろに付いた @ をハンドルと取り違えないため）
  const videoId = youtubeVideoId(input);
  const handle = videoId ? null : youtubeHandle(input);
  if (videoId) {
    const vRes = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${videoId}&key=${key}`);
    const v = await vRes.json();
    if (v.error) throw new Error(`YouTube APIエラー: ${v.error.message}`);
    const owner = v.items?.[0]?.snippet?.channelId;
    if (!owner) throw new Error('動画が見つかりませんでした。チャンネルのURLを入力してください');
    param = `id=${owner}`;
  } else if (handle) {
    param = `forHandle=${encodeURIComponent('@' + handle)}`;
  } else {
    const idMatch = input.match(/(UC[\w-]{22})/);
    if (idMatch) param = `id=${idMatch[1]}`;
    else throw new Error('YouTubeのURL（@ハンドル・チャンネルID・配信のURL）を入力してください');
  }

  const res = await fetch(
    `https://www.googleapis.com/youtube/v3/channels?part=snippet&${param}&key=${key}`
  );
  const data = await res.json();

  if (data.error) throw new Error(`YouTube APIエラー: ${data.error.message}`);
  if (!data.items?.length) throw new Error('チャンネルが見つかりませんでした');

  const ch = data.items[0];
  return {
    channelId: ch.id,
    name: ch.snippet.title,
    thumbnail: ch.snippet.thumbnails.default?.url || ''
  };
}

async function lookupTwitch(input) {
  const login = stripQuery(input).replace(/^https?:\/\/(?:www\.)?twitch\.tv\//, '').replace(/\/$/, '');
  const token = await getTwitchToken();

  const res = await fetch(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`, {
    headers: {
      'Client-Id': process.env.TWITCH_CLIENT_ID,
      'Authorization': `Bearer ${token}`
    }
  });
  const data = await res.json();

  if (!data.data?.length) throw new Error('Twitchユーザーが見つかりませんでした');

  const u = data.data[0];
  return {
    channelId: u.login,
    name: u.display_name,
    thumbnail: u.profile_image_url
  };
}

async function lookupShowroom(input) {
  const key = stripQuery(input)
    .replace(/^https?:\/\/(?:www\.)?showroom-live\.com\/(?:r\/)?/, '')
    .replace(/\/$/, '');

  // OGPタグからルーム名・画像を取得（未認証でも動作）
  const pageRes = await fetch(`https://www.showroom-live.com/r/${key}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' }
  });
  if (!pageRes.ok) throw new Error('ルームが見つかりませんでした');

  const html = await pageRes.text();

  const titleMatch = html.match(/<meta property="og:title" content="([^"]+)"/);
  const imageMatch = html.match(/<meta property="og:image" content="([^"]+)"/);

  if (!titleMatch) throw new Error('ルーム情報を取得できませんでした');

  const rawName = titleMatch[1].replace(/｜SHOWROOM.*$/, '').trim();

  return {
    channelId: key,
    name: rawName,
    thumbnail: imageMatch ? imageMatch[1] : ''
  };
}

// 入力からふわっちのID（user_path・`w:abc` の形）を取り出す（Issue #36）。
// `https://` なし・`w%3Aabc`・プロフィールに出る `ふ:abc` の形も受け付ける。
function whowatchPath(input) {
  let p = stripQuery(input).replace(/^(?:https?:\/\/)?(?:[\w-]+\.)?whowatch\.tv\/(?:user|profile)\//i, '').replace(/\/$/, '');
  try { p = decodeURIComponent(p); } catch (e) {}
  return p.trim().replace(/^ふ:/, 'w:');
}

async function fetchWhowatch(path) {
  try {
    const res = await fetch(`https://api.whowatch.tv/${path}`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (e) {
    console.warn('[whowatch lookup]', e.message);
    throw new Error('ふわっちに確認できませんでした。時間をおいてもう一度お試しください');
  }
}

async function lookupWhowatch(input) {
  // /viewer/{liveId} 形式: ライブIDからユーザーを逆引き（終わった配信でも引ける）
  const viewerMatch = String(input).match(/whowatch\.tv\/viewer\/(\d+)/i);
  if (viewerMatch) {
    const u = (await fetchWhowatch(`lives/${viewerMatch[1]}`))?.live?.user;
    if (!u?.user_path) throw new Error('ライブが見つかりませんでした。配信者のプロフィールのURLを入力してください');
    return { channelId: u.user_path, name: u.name || u.user_path, thumbnail: u.icon_url || '' };
  }

  const path = whowatchPath(input);
  if (!path || /[\/\s]/.test(path)) {
    throw new Error('ふわっちのユーザーURL（https://whowatch.tv/user/w:xxxxxx）を入力してください');
  }

  // 存在しない人は 200 で {"error_code":"U-002"} が返る。それ以外の想定外の応答は「存在しない」と断定しない。
  const u = await fetchWhowatch(`users/${encodeURIComponent(path)}/profile`);
  if (u?.error_code === 'U-002') {
    throw new Error('ユーザーが見つかりませんでした。ふわっちのユーザーURL（https://whowatch.tv/user/w:xxxxxx）を確認してください');
  }
  if (!u?.user_path) throw new Error('ふわっちに確認できませんでした。時間をおいてもう一度お試しください');

  // 入力の大文字・小文字が違っても引けるので、登録には必ず返ってきた正しい user_path を使う
  return { channelId: u.user_path, name: u.name || u.user_path, thumbnail: u.icon_url || '' };
}

// ニコニコ生放送: 追跡単位はユーザーID（providerId）。
// 受け付ける入力: ユーザーページURL / 生放送URL(lv) / 生ID。
// 生放送URLの場合は cas API（認証不要）で lv → providerId を逆引きする。
//
// ユーザー生放送のみ対応。チャンネル生放送（providerId が ch 始まり）は配信履歴APIが
// ON_AIR を返さず常に RELEASED になり配信中を判定できないため、追加時点で明示的に弾く。
async function lookupNiconico(input) {
  const s = String(input).trim();
  let userId = null;

  const lvMatch = s.match(/(lv\d+)/);
  if (lvMatch) {
    const res = await fetch(`https://api.cas.nicovideo.jp/v1/services/live/programs/${lvMatch[1]}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    const data = await res.json();
    if (data?.data?.providerType !== 'user' || !data?.data?.providerId) {
      throw new Error('チャンネル生放送・公式番組は追跡に対応していません。ユーザー生放送のURLを入力してください');
    }
    userId = String(data.data.providerId);
  } else {
    if (/ch\.nicovideo\.jp|(?:^|\/)ch\d+/.test(s)) {
      throw new Error('チャンネル生放送・公式番組は追跡に対応していません。ユーザー生放送のURLを入力してください');
    }
    const userMatch = s.match(/nicovideo\.jp\/user\/(\d+)/) || s.match(/^(\d+)$/);
    if (!userMatch) {
      throw new Error('ニコニコのユーザーページURL（https://www.nicovideo.jp/user/12345）または生放送URLを入力してください');
    }
    userId = userMatch[1];
  }

  // 名前・アイコンは配信履歴APIから取得（放送実績があれば1リクエストで揃う）
  const params = new URLSearchParams({
    providerId: userId, providerType: 'user',
    isIncludeNonPublic: 'false', offset: '0', limit: '1', withTotalCount: 'false',
  });
  const histRes = await fetch(
    `https://live.nicovideo.jp/front/api/v2/user-broadcast-history?${params}`,
    { headers: { 'User-Agent': 'Mozilla/5.0' } }
  );
  const hist = await histRes.json();
  const provider = hist?.data?.programsList?.[0]?.programProvider;
  if (provider?.name) {
    return {
      channelId: userId,
      name: provider.name,
      thumbnail: provider.icons?.uri50x50 || ''
    };
  }

  // 放送履歴が無いユーザーはユーザーページから名前・アイコンを取る
  const pageRes = await fetch(`https://www.nicovideo.jp/user/${userId}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' }
  });
  if (!pageRes.ok) throw new Error('ユーザーが見つかりませんでした');
  const html = await pageRes.text();
  const m = html.match(/data-initial-data="([^"]+)"/);
  if (m) {
    try {
      const u = JSON.parse(decodeHtmlEntities(m[1]))?.state?.userDetails?.user;
      if (u?.nickname) {
        return { channelId: userId, name: u.nickname, thumbnail: u.icons?.small || '' };
      }
    } catch (e) {}
  }
  return { channelId: userId, name: `user/${userId}`, thumbnail: '' };
}

// 17Live: 追跡単位は roomID（数値・ユーザーごとに固定）。
// 受け付ける入力: /live/<roomID> ・ /profile/r/<roomID> ・ /profile/u/<userID(UUID)> ・ 生のroomID。
// UUID形式のプロフィールURLだけは users/<uuid>/info で roomID に解決してから使う。
async function lookup17Live(input) {
  const s = String(input).trim();
  let roomId = null;

  const uuidMatch = s.match(/\/profile\/u\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (uuidMatch) {
    const res = await fetch(`https://api-dsa.17app.co/api/v1/users/${uuidMatch[1]}/info`, {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    const data = await res.json();
    if (!data?.roomID) throw new Error('ユーザーが見つかりませんでした');
    roomId = String(data.roomID);
  } else {
    const m = s.match(/17\.live\/[^/]+\/live\/(\d+)/)
           || s.match(/17\.live\/[^/]+\/profile\/r\/(\d+)/)
           || s.match(/^(\d+)$/);
    if (!m) {
      throw new Error('17LiveのライブURL（https://17.live/ja/live/1234567）またはプロフィールURLを入力してください');
    }
    roomId = m[1];
  }

  // ライブ情報APIから配信者名・アイコンを取得（配信中でなくても部屋があれば返る）
  const res = await fetch(`https://api-dsa.17app.co/api/v1/lives/${roomId}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' }
  });
  const data = await res.json();
  if (!res.ok || data?.errorMessage || !data?.userInfo) {
    throw new Error('配信者が見つかりませんでした');
  }

  const u = data.userInfo;
  return {
    channelId: roomId,
    name: u.displayName || u.openID || roomId,
    thumbnail: u.picture ? `https://cdn.17app.co/${u.picture}` : ''
  };
}

// Kick: 追跡単位は slug（kick.com/<slug> のURL末尾）。公式APIをApp Access Tokenで叩く。
// チャンネルAPIには表示名・アイコンが無いので、broadcaster_user_id を使って users APIも引く。
async function lookupKick(input) {
  // スキーム省略・www付き・末尾スラッシュ・クエリ付きのいずれも受け付ける
  const slug = String(input).trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?kick\.com\//i, '')
    .replace(/[?#].*$/, '')
    .replace(/\/$/, '');
  if (!slug) {
    throw new Error('KickのチャンネルURL（https://kick.com/username）を入力してください');
  }
  if (slug.length > 25) {
    throw new Error('Kickのユーザー名は25文字までです。URLを確認してください');
  }
  if (!/^[A-Za-z0-9_-]+$/.test(slug)) {
    throw new Error('KickのチャンネルURL（https://kick.com/username）を入力してください');
  }

  const token = await getKickToken();
  const H = { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' };

  const res = await fetch(`https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(slug)}`, { headers: H });
  const data = await res.json();
  const ch = data?.data?.[0];
  if (!ch) throw new Error('チャンネルが見つかりませんでした');

  // 表示名・アイコンは users API から（取れなくても致命的ではないので握りつぶす）
  let name = ch.slug, thumbnail = '';
  try {
    const uRes = await fetch(`https://api.kick.com/public/v1/users?id=${ch.broadcaster_user_id}`, { headers: H });
    const u = (await uRes.json())?.data?.[0];
    if (u?.name) name = u.name;
    if (u?.profile_picture) thumbnail = u.profile_picture;
  } catch (e) {}

  return { channelId: ch.slug, name, thumbnail };
}

async function getKickToken() {
  if (kickTokenCache?.expiresAt > Date.now() + 60_000) return kickTokenCache.access_token;
  const res = await fetch('https://id.kick.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.KICK_CLIENT_ID,
      client_secret: process.env.KICK_CLIENT_SECRET
    })
  });
  const data = await res.json();
  if (!data.access_token) throw new Error('Kickの認証に失敗しました');
  kickTokenCache = { access_token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return data.access_token;
}

function decodeHtmlEntities(s) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// URLの最初の区切りまでがユーザー名。配信ページ（/abc/movie/123）のURLでもよい（Issue #37）
function twitcastingUser(input) {
  let u = stripQuery(input).replace(/^(?:https?:\/\/)?(?:[\w-]+\.)?twitcasting\.tv\//i, '').split('/')[0];
  try { u = decodeURIComponent(u); } catch (e) {}
  return u.trim();
}

async function lookupTwitcasting(input) {
  const userId = twitcastingUser(input);
  if (!userId || /^https?:$/i.test(userId)) throw new Error('ツイキャスのURL（https://twitcasting.tv/username）を入力してください');
  const auth = Buffer.from(
    `${process.env.TWITCASTING_CLIENT_ID}:${process.env.TWITCASTING_CLIENT_SECRET}`
  ).toString('base64');

  const res = await fetch(`https://apiv2.twitcasting.tv/users/${encodeURIComponent(userId)}`, {
    headers: {
      'Authorization': `Basic ${auth}`,
      'X-Api-Version': '2.0',
      'Accept': 'application/json'
    }
  });
  const data = await res.json();
  if (!data.user) throw new Error('ユーザーが見つかりませんでした');

  return {
    channelId: data.user.screen_id,
    name: data.user.name,
    thumbnail: data.user.image
  };
}

async function getTwitchToken() {
  if (twitchTokenCache?.expiresAt > Date.now() + 60_000) return twitchTokenCache.access_token;

  const res = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.TWITCH_CLIENT_ID,
      client_secret: process.env.TWITCH_CLIENT_SECRET,
      grant_type: 'client_credentials'
    })
  });
  const data = await res.json();
  twitchTokenCache = { access_token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return data.access_token;
}
