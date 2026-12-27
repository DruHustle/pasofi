export type HelpArticle = {
  id: string;
  category: 'bundles' | 'payments' | 'account' | 'connection';
  question: string;
  answer: string;
};

// Reviewed product guidance only. No account lookup, generated claims or actions.
export const articles: readonly HelpArticle[] = [
  { id: 'preview', category: 'connection', question: 'Can I buy Wi-Fi or connect right now?', answer: 'Check the app for current bundle, purchase and connection availability. Unavailable options cannot be completed. Preview or example bundles are not live offers.' },
  { id: 'bundle-start', category: 'bundles', question: 'When does my bundle start?', answer: 'Your time starts when you first connect to PasoFi Wi-Fi with the bundle, and then keeps running, also while you are offline. Buying a bundle or redeeming a voucher does not start it. Start within 30 days of purchase, by the deadline on your receipt. The bundle ends when its time or its data runs out.' },
  { id: 'data-usage', category: 'bundles', question: 'What counts towards my data?', answer: 'On a data bundle, both uploads and downloads count. One GB is 1,000,000,000 bytes. Video, app updates and cloud backups can use data quickly. Unlimited bundles are limited by time, not data; any displayed speed limit still applies.' },
  { id: 'two-sites', category: 'connection', question: 'Can I use my bundle at another site?', answer: 'Check the available sites and the terms for your bundle. Only one connection per customer can be active at a time. A new connection must wait until the previous connection is confirmed closed.' },
  { id: 'how-to-buy', category: 'payments', question: 'How do I buy a bundle?', answer: 'Choose a published bundle and select Buy. Pay by card on the Checkout screen where it is offered, or choose Buy with an agent, let the agent scan the code on your screen and pay the exact cash amount. The bundle is added to your account after the payment is confirmed. Then connect at an available hotspot.' },
  { id: 'card-payment', category: 'payments', question: 'Is paying by card safe?', answer: 'Card, Apple Pay and Google Pay payments are collected and authenticated by Stripe. PasoFi never receives your full card number or security code. You pay the displayed amount in US dollars; your card issuer may add its own conversion fees. Never type card details into Help or chat.' },
  { id: 'pending-payment', category: 'payments', question: 'What if my payment is pending?', answer: 'Check the existing order before trying again. A delayed response does not prove that a payment failed. Keep your order reference and do not pay a second time just to refresh the status. Payment confirmation does not itself mean you are connected.' },
  { id: 'top-ups', category: 'bundles', question: 'How do top-ups work?', answer: 'Top-ups wait in purchase order; they do not reset the current bundle or combine its allowance. Each purchase has its own start-by deadline. Check the displayed terms for each purchase.' },
  { id: 'no-renewal', category: 'payments', question: 'Will my bundle renew automatically?', answer: 'Bundles are prepaid, with no subscription or automatic renewal. Each purchase has either a fixed data allowance or unlimited data for its stated validity period. There is no automatic charge for extra data.' },
  { id: 'voucher', category: 'payments', question: 'How does buying a voucher from an agent work?', answer: 'Where agent sales are available, an authorized sale provides one private voucher. Private receipt and SMS delivery can refer to the same voucher, not two bundles. Some agents sell pre-printed voucher cards: a card works only after you pay the agent and they scan it to activate it, so watch them confirm the sale before you leave. Keep the code private and check the app for available delivery methods.' },
  { id: 'voucher-redemption', category: 'connection', question: 'How do I use a voucher?', answer: 'Choose Redeem voucher and enter the code from your voucher. The bundle is added for you; then connect at a PasoFi hotspot. Keep the voucher private and do not paste it into Help.' },
  { id: 'moved-phone', category: 'connection', question: 'My bundle is active but this phone is offline. What do I do?', answer: 'Phones can change their private Wi-Fi address, which leaves your bundle signed in under the old one. On the offline phone, open Home, choose Connect to Wi-Fi, then Move my Wi-Fi to this phone, or choose Sign in or sign up on the PasoFi Wi-Fi page and sign in. Your bundle and remaining data are unchanged; one phone can be connected at a time. Otherwise the old connection ends by itself within a few minutes.' },
  { id: 'other-device', category: 'account', question: 'How do I use my bundles on another device?', answer: 'Open Account and sign in, or sign up if you have no account yet. What you already bought on this device is added to a new account. Then sign in with the same email and password on the other device. Without an account, a bundle stays on the device where you bought it.' },
  { id: 'forgot-password', category: 'account', question: 'I forgot my password. What do I do?', answer: 'Open Account and choose Forgot password. If you are still signed in, sign out first. On the sign-in page, choose Reset password and enter your email address. We send you an email with a link to set a new password. Then sign in again on your other devices.' },
  { id: 'recovery-key', category: 'account', question: 'I cannot use my email or password any more. How do I get back into my account?', answer: 'Open Account and choose Forgot password. If you no longer have that email address but saved a recovery key while you were signed in, open Help on the PasoFi website or in the newest app, search for recovery key and choose Use a recovery key. You need both the account reference and the recovery key. A password reset ends the key, so create a new one afterwards. Never send the key to support or paste it into chat.' },
  { id: 'sign-out', category: 'account', question: 'How do I sign out?', answer: 'Open Account and choose Sign out. Your bundles stay in your account for the next time you sign in. Signing out does not end a Wi-Fi connection that is already running.' },
  { id: 'help-scope', category: 'account', question: 'What can PasoFi Help do?', answer: 'Help explains reviewed product guidance. It cannot take payments, activate vouchers, change allowances or control routers. Do not enter payment details, voucher codes or passwords in help search. Use your account tools to check your own purchases and balance.' }
];

export function findHelp(query = ''): HelpArticle[] {
  const words = query.normalize('NFKC').toLocaleLowerCase('en').trim().split(/\s+/u).filter(Boolean);
  return articles.filter(article => {
    const text = `${article.question} ${article.answer}`.normalize('NFKC').toLocaleLowerCase('en');
    return words.every(word => text.includes(word));
  });
}
