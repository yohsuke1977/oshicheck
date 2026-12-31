// プランの管理・解約画面（Stripe Billing Portal）のURLを作る。受け取り方と返し方は _stripe-page.js

const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { stripePage, PageError } = require('./_stripe-page');

module.exports = stripePage(async (uid, admin) => {
  try {
    const snap = await admin.firestore().doc(`users/${uid}/subscription/plan`).get();
    const customerId = snap.exists ? snap.data().stripeCustomerId : null;
    if (!customerId) throw new PageError(404, 'サブスクリプション情報が見つかりませんでした。');

    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${process.env.BASE_URL}/api/cancel`
    });
    return session.url;
  } catch (e) {
    if (e instanceof PageError) throw e;
    // Stripeの生メッセージは英語かつ customer ID を含むので、そのままユーザーに見せない。
    // 詳細はサーバーログにだけ残す。
    console.error('Portal error:', e.type, e.code, e.message);

    // 保存済みの customer がStripe側に存在しない（テストモードで作られた記録が
    // 本番キーで参照された場合など）。ユーザー側では復旧できないので問い合わせに誘導する。
    if (e.code === 'resource_missing') {
      throw new PageError(404, 'お支払い情報が確認できませんでした。お手数ですが、設定画面のフィードバックフォームからご連絡ください。');
    }
    throw new PageError(500, '管理画面を開けませんでした。時間をおいて再度お試しください。');
  }
});
