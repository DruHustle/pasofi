(function () {
  const deadlineKey = 'pasofi.welcomeDeadline';
  const returnWindowMs = 15 * 60 * 1000;
  const ended = 'Your welcome time has ended.';
  const reconnect = 'View bundles or redeem a voucher to get back online.';
  const dialog = document.getElementById('expiry');
  function showExpiry() {
    if (typeof dialog?.showModal === 'function' && !dialog.open) dialog.showModal();
  }

  const title = document.getElementById('connection-title');
  if (!title) {
    const welcome = document.getElementById('welcome-title');
    if (!welcome) return;
    try {
      const deadline = Number(sessionStorage.getItem(deadlineKey));
      const elapsed = Date.now() - deadline;
      const valid = Number.isSafeInteger(deadline) && deadline > 0;
      if (valid && elapsed < 0) return;
      sessionStorage.removeItem(deadlineKey);
      if (!valid || elapsed > returnWindowMs) return;
    } catch { return; }
    welcome.textContent = ended;
    document.getElementById('welcome-message').textContent = reconnect;
    showExpiry();
    return;
  }

  const remaining = document.getElementById('remaining');
  const duration = title.dataset.seconds;
  const seconds = Number(duration);
  const valid = Boolean(duration) && Number.isSafeInteger(seconds) && seconds >= 0;
  const deadline = Date.now() + seconds * 1000;
  // RouterOS can return a fresh login document after an expired status request.
  // Keep the observed welcome deadline in this tab, without any account data.
  try {
    if (remaining && valid) sessionStorage.setItem(deadlineKey, String(deadline));
    else sessionStorage.removeItem(deadlineKey);
  } catch { /* The open status page still works without storage. */ }
  if (!valid || (!seconds && !remaining)) return;

  let timer;
  let expired = false;
  function update() {
    if (expired || document.hidden) return;
    const secondsLeft = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    if (remaining) remaining.textContent = Math.floor(secondsLeft / 60) + ':' + String(secondsLeft % 60).padStart(2, '0');
    if (secondsLeft !== 0) return;

    expired = true;
    clearInterval(timer);
    if (remaining) {
      document.getElementById('trial-clock').hidden = true;
      try {
        if (sessionStorage.getItem(deadlineKey) === String(deadline)) sessionStorage.removeItem(deadlineKey);
      } catch { /* Expiry feedback does not depend on storage. */ }
    }
    title.textContent = remaining ? ended : 'Your PasoFi session has ended.';
    document.getElementById('connection-message').textContent = reconnect;
    showExpiry();
  }

  if (seconds > 0) timer = setInterval(update, 1000);
  document.addEventListener('visibilitychange', update);
  window.addEventListener('pageshow', update);
  update();
})();
