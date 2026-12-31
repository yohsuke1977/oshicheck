// Pro の申し込み画面（Stripe Checkout）のURLを作る。受け取り方と返し方は _stripe-page.js

const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { stripePage, PageError } = require('./_stripe-page');
const { PRODUCT } = require('./webhook');

module.exports = stripePage(async (uid) => {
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
    return session.url;
  } catch (e) {
    // Stripeの生メッセージ（英語・内部IDを含むことがある）はユーザーに見せず、ログにだけ残す
    console.error('Stripe error:', e.message, e.type, e.code);
    throw new PageError(500, '決済ページを開けませんでした。時間をおいて再度お試しください。解決しない場合は設定画面のフィードバックフォームからご連絡ください。');
  }
});
