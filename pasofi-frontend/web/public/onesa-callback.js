(async () => {
  const hotspot = document.currentScript?.dataset.apiPrefix === '/portal-api';
  const apiPrefix = hotspot ? '/portal-api' : '/api';
  const query = new URLSearchParams(location.search);
  history.replaceState(null, '', location.pathname);
  const status = document.getElementById('status');
  const heading = document.getElementById('heading');
  const back = document.getElementById('return');
  const knownCustomerDestination = path => typeof path === 'string' && (
    (hotspot ? ['/connect', '/connect#bundles', '/connect#voucher', '/connect#usage'] : ['/#connect']).includes(path) || /^\/#(?:home|usage|bundles|history|account|wifi|voucher|checkout|receipt)(?:\?bundle=[a-z][a-z0-9-]{0,39})?$/.test(path));
  const state = query.get('state');
  let flow, expired = false, legacyCustomer = false, storageUnavailable = false;
  try {
    const key = 'pasofi-onesa-flow:' + state;
    const saved = state && /^[A-Za-z0-9_-]{43}$/.test(state) && sessionStorage.getItem(key);
    if (saved) {
      sessionStorage.removeItem(key);
      const pending = JSON.parse(saved);
      // Keep the kind of an expired record: the server decides whether the
      // transaction is still valid, and the message must name the right entry.
      if (typeof pending?.staff === 'boolean' && Number.isFinite(pending.expires)) {
        flow = pending;
        expired = pending.expires < Date.now();
      }
    }
    legacyCustomer = sessionStorage.getItem('pasofi-onesa-customer') === '1';
    sessionStorage.removeItem('pasofi-onesa-customer');
  } catch { storageUnavailable = true; }
  // Without this tab's record (for example a sign-in finished in a new tab)
  // the entry is unknown. Never present a customer with a staff message.
  const kind = hotspot ? 'customer' : flow ? (flow.staff ? 'staff' : 'customer') : legacyCustomer ? 'customer' : 'unknown';
  // The router page's button opens Connect to Wi-Fi and leaves the hotspot in this tab until it is used
  // (src/reconnect.ts). While it waits, the way back is that screen, which connects the phone after signing in.
  let hotspotWaiting = false;
  try { hotspotWaiting = hotspot && sessionStorage.getItem('pasofi.pendingReconnect.v1') !== null; } catch { /* The start page offers everything too. */ }
  const customerDestination = knownCustomerDestination(flow?.returnTo) ? flow.returnTo : hotspotWaiting ? '/#wifi' : hotspot ? '/connect' : '/#account';
  const destination = kind === 'staff' ? '/admin' : kind === 'customer' ? customerDestination : '/';
  function link(href, text) {
    if (!back) return;
    back.href = href;
    back.textContent = text;
  }
  link(destination, kind === 'staff' ? 'Return to PasoFi Staff' : hotspot ? 'Return to PasoFi Wi-Fi' : 'Return to PasoFi');
  // The page that started this sign-in noted that its guest has nothing left to use.
  // A purchase made since then, in any tab, has removed the note.
  let openExisting = false;
  try {
    openExisting = !!state && localStorage.getItem('pasofi-onesa-open-existing') === state;
    localStorage.removeItem('pasofi-onesa-open-existing');
  } catch { /* The choice below is offered instead. */ }
  function failure(title, message) {
    document.title = title + ' · PasoFi';
    if (heading) heading.textContent = title;
    if (status) status.textContent = message;
    document.body.dataset.state = 'failed';
  }
  // A bundle bought without signing in cannot be moved into an account that
  // already exists. Going back to it comes first; opening the account anyway is
  // a sign-in that says it leaves the guest's purchases behind.
  // The account exists now, so the account button opens sign-in next time.
  function noteAccount() {
    try { localStorage.setItem('pasofi.accountKnown', '1'); } catch { /* Sign-up opens again; it links to sign-in. */ }
  }
  function offerExistingAccount() {
    if (!back) return;
    const open = document.createElement('a');
    open.href = destination;
    open.className = 'secondary';
    open.textContent = 'Sign in anyway';
    open.addEventListener('click', async event => {
      event.preventDefault();
      if (open.getAttribute('aria-disabled') === 'true') return;
      open.setAttribute('aria-disabled', 'true');
      try {
        const result = await fetch(apiPrefix + '/onesa/start', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ returnTo: customerDestination, leaveGuest: true })
        });
        const flow = await result.json();
        const target = new URL(flow.authorizationUrl);
        if (!result.ok || target.protocol !== 'https:' || target.username || target.password
          || (hotspot && (target.origin !== 'https://auth.onesa.eu' || target.pathname !== '/authorize' || target.hash))) throw Error();
        const next = target.searchParams.get('state');
        if (!hotspot && next && /^[A-Za-z0-9_-]{43}$/.test(next)) {
          sessionStorage.setItem('pasofi-onesa-flow:' + next, JSON.stringify({
            staff: false, returnTo: customerDestination, expires: Date.now() + (flow.expiresIn === 900 ? 900 : 300) * 1000,
          }));
        }
        if (!hotspot) sessionStorage.setItem('pasofi-onesa-customer', '1');
        location.assign(target.href);
      } catch {
        open.removeAttribute('aria-disabled');
        if (status) status.textContent = 'Your account could not be opened from here. Return to PasoFi and choose Sign in.';
      }
    });
    back.after(open);
  }
  // A customer who never received the email can ask for another. The answer is
  // the same whether or not the address has an account waiting, so the form
  // cannot be used to find out who has signed up.
  function offerVerificationEmail() {
    if (!back) return;
    const form = document.createElement('form');
    form.className = 'resend';
    form.noValidate = true;
    const title = document.createElement('h2');
    title.textContent = 'Didn’t get the email?';
    const hint = document.createElement('p');
    hint.textContent = 'Check your spam folder first. Or enter the email you signed up with and we’ll send a new one.';
    const label = document.createElement('label');
    label.htmlFor = 'resend-email';
    label.textContent = 'Email address';
    const input = document.createElement('input');
    Object.assign(input, { id: 'resend-email', type: 'email', name: 'email', autocomplete: 'email', inputMode: 'email', maxLength: 254, required: true, spellcheck: false });
    input.setAttribute('autocapitalize', 'off');
    const send = document.createElement('button');
    send.type = 'submit';
    send.textContent = 'Send a new email';
    const note = document.createElement('p');
    note.className = 'resend-note';
    note.setAttribute('role', 'status');
    let waiting = false;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (waiting) return;
      const email = input.value.trim();
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        input.setAttribute('aria-invalid', 'true');
        note.textContent = 'Enter the email address you signed up with.';
        input.focus();
        return;
      }
      input.removeAttribute('aria-invalid');
      waiting = true;
      send.disabled = true;
      send.textContent = 'Sending…';
      note.textContent = '';
      let pause = 0;
      try {
        const result = await fetch(apiPrefix + '/onesa/verification-email', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email })
        });
        if (result.status === 202) {
          note.textContent = 'If ' + email + ' has a PasoFi account waiting for confirmation, look for our email in a few minutes, and in your spam folder too. We send at most one every ten minutes.';
          pause = 30_000;
        } else if (result.status === 429) {
          note.textContent = 'Too many requests. Wait a few minutes, then try again.';
          pause = 30_000;
        } else if (result.status === 400) {
          note.textContent = 'Enter the email address you signed up with.';
        } else {
          note.textContent = 'A new email could not be sent right now. Try again in a few minutes.';
        }
      } catch {
        note.textContent = 'A new email could not be sent right now. Check your connection and try again.';
      }
      // A short pause stops repeated presses from sending a stream of emails.
      send.textContent = 'Send a new email';
      setTimeout(() => { waiting = false; send.disabled = false; }, pause);
    });
    form.append(title, hint, label, input, send, note);
    back.after(form);
  }
  // A PasoFi staff member used the customer sign-in. Nothing was signed in
  // here: staff sign in on PasoFi Staff, which has its own verification. The
  // web opens it straight away; the Wi-Fi login page offers it as a link.
  async function openStaff() {
    failure('Use staff sign-in', 'This is a PasoFi staff account. Staff sign in on PasoFi Staff.');
    let target = hotspot ? null : '/admin';
    if (hotspot) {
      try {
        const result = await fetch(apiPrefix + '/onesa/availability', { credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
        const origin = result.ok ? (await result.json())?.origin : null;
        const main = new URL(origin);
        if (main.protocol === 'https:' && main.origin === origin) target = main.origin + '/admin';
      } catch { /* The Wi-Fi page keeps its own return link. */ }
    }
    if (!target) return;
    link(target, 'Open PasoFi Staff');
    if (!hotspot) {
      if (status) status.textContent = 'This is a PasoFi staff account. Opening PasoFi Staff…';
      location.replace(target);
    }
  }
  if (storageUnavailable && !hotspot) {
    link('/', 'Return to PasoFi');
    failure('Browser could not finish sign-in', 'This browser does not let PasoFi save your sign-in. Allow cookies for PasoFi, then return to PasoFi and sign in again.');
    return;
  }
  if (kind === 'staff' && expired) {
    // The server cannot exchange an elapsed staff attempt; offer a fresh start.
    failure('Staff sign-in expired', 'Start again from PasoFi Admin and finish sign-in and verification in the same tab.');
    return;
  }
  if (query.has('error')) {
    // Only reasons published by the sign-in rules are recognised. The provider
    // text is never shown, so a crafted link cannot place words here.
    const error = query.get('error'), reason = query.get('error_description') || '';
    if (reason === 'PasoFi email verification is required.' ||
        /^Onesa email verification (?:is required|request accepted|request is rate limited|request unavailable)\.$/.test(reason)) {
      failure('Verify your email first', 'Open the verification email we sent you and confirm your address. Then return to PasoFi and sign in again.');
      // Only PasoFi customer accounts can ask for a new email here.
      if (reason === 'PasoFi email verification is required.' && kind !== 'staff') {
        noteAccount();
        offerVerificationEmail();
      }
    } else if (reason === 'PasoFi sign-in has moved. Return to PasoFi and sign in again.') {
      failure('Sign in again', 'PasoFi sign-in has changed. Return to PasoFi and sign in again.');
    } else if (reason === 'Onesa could not verify a fresh second factor.') {
      failure('Authenticator step not finished', 'Return to PasoFi, sign in again and complete the authenticator prompt in the same tab.');
    } else if (reason === 'Onesa access is temporarily unavailable.' || error === 'temporarily_unavailable' || error === 'server_error') {
      failure('Sign-in is temporarily unavailable', 'Sign-in could not be reached. Wait a minute, then return to PasoFi and try again.');
    } else if (error === 'access_denied' && kind === 'customer' && reason === 'Onesa access is unavailable for this application.') {
      // PasoFi's customer login refuses every account that is not a PasoFi
      // customer account with this reason, such as a staff account.
      await openStaff();
    } else if (error === 'access_denied' && kind === 'staff') {
      failure('Staff sign-in needs attention', 'This Onesa account does not have approved PasoFi staff access, or verification was not completed. Ask a PasoFi administrator to check your access, then sign in again.');
    } else if (error === 'access_denied' && hotspot) {
      failure('Check your PasoFi access', 'Sign in with an account that has PasoFi access. New to PasoFi? Choose Sign up on the sign-in screen.');
      link('/connect?onesa=retry', 'Return to PasoFi Wi-Fi');
    } else if (error === 'access_denied' && kind === 'customer') {
      failure('Sign-in was not completed', 'Your account could not be opened in PasoFi. If you have just signed up, verify your email first. Then sign in again.');
    } else if (error === 'access_denied') {
      failure('Sign-in was not completed', 'Your account could not be opened. If you have just signed up, verify your email first. Staff need approved PasoFi access. Return to PasoFi and sign in again.');
    } else {
      failure('Sign-in interrupted', 'Return to where you started and try again.');
    }
    return;
  }
  if (!state || !/^[A-Za-z0-9_-]{43}$/.test(state) || ['code', 'state'].some(key => query.getAll(key).length !== 1) || !query.get('code') || query.getAll('iss').length > 1) {
    failure('Sign-in link expired', 'Return to PasoFi and start a new sign-in.');
    return;
  }
  const body = { code: query.get('code'), state };
  if (query.has('iss')) body.iss = query.get('iss');
  async function complete(customer) {
    const result = await fetch(apiPrefix + (customer ? '/onesa/complete' : '/staff/onesa/complete'), {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(customer && openExisting ? { ...body, openExisting } : body)
    });
    const data = await result.json().catch(() => ({}));
    return { customer, result, data: data && typeof data === 'object' ? data : {} };
  }
  try {
    // Each completion is bound to its own one-use browser cookie and state.
    // An unknown entry tries the customer completion first; a completion without
    // its cookie is refused before any authorization code is exchanged.
    let attempt = await complete(kind !== 'staff');
    if (kind === 'unknown' && !(attempt.result.ok && attempt.data.authenticated === true)) {
      const customerAttempt = attempt;
      attempt = await complete(false);
      const neitherStarted = customerAttempt.data.error === 'onesa_sign_in_rejected' && attempt.data.error === 'staff_sign_in_expired';
      if (neitherStarted) {
        link('/', 'Return to PasoFi');
        failure('Sign-in expired', 'This browser tab no longer has the sign-in that was started. Return to PasoFi, start again and finish in the same tab.');
        return;
      }
      if (attempt.data.error === 'staff_sign_in_expired' && !(attempt.result.ok)) attempt = customerAttempt;
    }
    const { customer, result, data } = attempt;
    if (!customer) link('/admin', 'Return to PasoFi Staff');
    if (!result.ok || data.authenticated !== true) {
      if (customer && data.error === 'staff_sign_in_required') {
        await openStaff();
      } else if (data.error === 'session_already_exists') {
        failure('You are already signed in', 'Return to PasoFi to continue. To use another account, sign out first.');
      } else if (data.error === 'guest_transfer_requires_review') {
        link(hotspot ? '/connect#wifi' : '/#wifi', 'Back to my purchase');
        failure('You already have a PasoFi account', 'You may still have something here that you bought without signing in. It cannot be moved to that account. Use it first, then sign in. If you sign in now, you lose it.');
        noteAccount();
        offerExistingAccount();
      } else if (customer && data.error === 'account_closed') {
        failure('This account was deleted', 'This PasoFi account has been deleted. To use PasoFi again, return to PasoFi and sign up for a new account.');
      } else if (data.error === 'guest_session_changed') {
        failure('Please sign in again', 'Something changed on this device while you were signing in. Nothing is lost. Return to PasoFi and sign in once more.');
      } else if (!customer && data.error === 'staff_sign_in_expired') {
        failure('Staff sign-in expired', 'Start a new sign-in from PasoFi and complete verification in the same tab.');
      } else if (!customer && data.error === 'staff_assignment_pending') {
        // Signing in again cannot change this; only an administrator's approval can.
        link('/', 'Back to PasoFi');
        failure('Your PasoFi staff access is awaiting approval', 'A PasoFi administrator needs to review your application. Sign in again after they approve it.');
      } else if (!customer && data.error === 'staff_binding_review_required') {
        link('/', 'Back to PasoFi');
        failure('Your staff record needs a check', 'This email is already used by another PasoFi staff record. Ask a PasoFi administrator to review it before you sign in again.');
      } else if (customer && expired && (result.status === 401 || result.status === 403)) {
        failure('Sign-in took too long', 'Return to PasoFi and sign in again, then finish in the same tab without a long pause.');
      } else if (result.status === 401 || result.status === 403) {
        failure(customer ? 'PasoFi sign-in could not finish' : 'Staff sign-in needs attention',
          customer ? 'Return to PasoFi and sign in again.'
            : 'Check that your PasoFi staff access is approved, then start a new staff sign-in and complete verification.');
      } else if (result.status === 429) {
        failure('Too many sign-in attempts', 'Wait a minute before starting another sign-in.');
      } else {
        failure('Sign-in service unavailable', 'Return to PasoFi and try again in a moment.');
      }
      return;
    }
    if (customer) {
      const session = await fetch(apiPrefix + '/session', { credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
      if (!session.ok || (await session.json()).customerId !== data.customerId) throw Error();
    }
    location.replace(customer ? (knownCustomerDestination(data.returnTo) ? data.returnTo : customerDestination) : '/admin');
  } catch {
    failure('Sign-in could not be confirmed', 'Return to PasoFi and open Account. If you are not signed in, try again.');
  }
})();
