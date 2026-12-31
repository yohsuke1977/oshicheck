// Stripe の画面（申し込み・解約）のURLを作るAPIの共通部分。create-checkout.js と portal.js が使う。
//
// - POST ＋ Authorization: Bearer <IDトークン> … { url } をJSONで返す。失敗は { error }（v0.2.12〜・Issue #39）
// - GET ?token=<IDトークン> … その画面へ転送する。失敗は文だけ返す（v0.2.11 まで）
//   URLはサーバーの記録などに残りうるので、新しい版が行き渡ったら GET は止める。
//
// createUrl(uid, admin) はURLを返す。利用者に見せる失敗は PageError を投げる。
const { initAdmin } = require('./_firebase-admin');

class PageError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function stripePage(createUrl) {
  return async function handler(req, res) {
    const isPost = req.method === 'POST';
    const fail = (status, msg) => isPost ? res.status(status).json({ error: msg }) : res.status(status).send(msg);

    res.setHeader('Cache-Control', 'no-store');
    if (!isPost && req.method !== 'GET') return res.status(405).send('Method Not Allowed');

    const token = isPost
      ? /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1]
      : req.query.token;
    if (!token) return fail(400, 'パラメータが不足しています');

    const admin = initAdmin();
    // uid は検証済みトークンのものだけを使う
    let uid;
    try {
      uid = (await admin.auth().verifyIdToken(token)).uid;
    } catch (e) {
      return fail(401, '認証エラーです。拡張機能からやり直してください。');
    }

    try {
      const url = await createUrl(uid, admin);
      if (isPost) res.status(200).json({ url });
      else res.redirect(303, url);
    } catch (e) {
      if (e instanceof PageError) return fail(e.status, e.message);
      console.error('stripePage error:', e.message);
      fail(500, '画面を開けませんでした。時間をおいて再度お試しください。');
    }
  };
}

module.exports = { stripePage, PageError };
