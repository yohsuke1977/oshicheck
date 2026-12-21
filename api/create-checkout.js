// GET /api/create-checkout?uid=xxx&token=xxx
// Verifies Firebase ID token, creates Stripe checkout session, redirects to Stripe

const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { initAdmin } = require('./_firebase-admin');
const { PRODUCT } = require('./webhook');

module.exports = async function handler(req, res) {
  const { token } = req.query;
  if (!token) return res.status(400).send('パラメータが不足しています');

  const admin = initAdmin();

  // クエリのuidは信用せず、検証済みトークンのuidを使う
  let uid;
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    uid = decoded.uid;
  } catch (e) {
    return res.status(401).send('認証エラーです。拡張機能からやり直してください。');
  }

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [{ price: process.env.STRIPE_PRICE_ID, quantity: 1 }],
      success_url: `${process.env.BASE_URL}/api/success`,
      cancel_url: `${process.env.BASE_URL}/api/cancel`,
      // product は「推し通知の決済」の目印。Stripeアカウントは他製品と共有で、レジあとの決済にも
      // uid が付いているため、uid の有無では推し通知の決済と見分けられない（Issue #29）
      metadata: { uid, product: PRODUCT },
      // サブスク本体にもuidを持たせる。解約通知（customer.subscription.deleted）では
      // checkoutのmetadataが届かないため、これが無いと誰の解約か分からない（Issue #18）
      subscription_data: { metadata: { uid, product: PRODUCT } },
      locale: 'ja'
    });
    res.redirect(303, session.url);
  } catch (e) {
    // Stripeの生メッセージ（英語・内部IDを含むことがある）はユーザーに見せず、ログにだけ残す
    console.error('Stripe error:', e.message, e.type, e.code);
    res.status(500).send('決済ページを開けませんでした。時間をおいて再度お試しください。解決しない場合は設定画面のフィードバックフォームからご連絡ください。');
  }
};
