// Natural addresses such as /bundles or /help open the matching screen instead of
// stopping at "Page not found". Anything else stays here with the helpful links.
(function () {
  var screens = { bundles: 'bundles', bundle: 'bundles', buy: 'bundles', help: 'help', faq: 'help', faqs: 'help', support: 'help',
    voucher: 'voucher', vouchers: 'voucher', redeem: 'voucher', account: 'account', login: 'account', signin: 'account', 'sign-in': 'account',
    history: 'history', receipts: 'history', usage: 'usage', balance: 'usage', wifi: 'wifi', terms: 'terms', privacy: 'privacy' };
  var segment = location.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  // Staff guess theirs: /administrator, /staff-login, /agents. /admin itself is never sent on, so nothing can go round in circles.
  if (/^(admin|staff|agent)/.test(segment) && location.pathname !== '/admin') return location.replace('/admin');
  if (Object.prototype.hasOwnProperty.call(screens, segment)) location.replace('/#' + screens[segment]);
}());
