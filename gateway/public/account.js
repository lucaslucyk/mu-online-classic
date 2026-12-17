'use strict';
// First visit in Cloudflare Access mode: pick the game account name for the
// Access email (POST /api/account), then open the game.
(function () {
  var form = document.getElementById('accountForm');
  var errorEl = document.getElementById('error');
  var submit = document.getElementById('submit');
  var ACCOUNT_RE = /^[A-Za-z0-9_]{1,10}$/;

  // 200: already linked (go to the game); 401 with an email: no account yet.
  fetch('/api/session', { credentials: 'same-origin', cache: 'no-store' }).then(function (res) {
    return res.json().catch(function () { return {}; }).then(function (body) {
      if (res.ok && body.account) {
        window.location.replace('/');
        return;
      }
      if (body.email) document.getElementById('email').textContent = body.email;
    });
  }).catch(function () { });

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var account = document.getElementById('account').value.trim();
    errorEl.textContent = '';
    if (!ACCOUNT_RE.test(account)) {
      errorEl.textContent = 'Account must be 1-10 characters: letters, digits or _.';
      return;
    }
    submit.disabled = true;
    fetch('/api/account', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: account })
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (res.ok || body.code === 'linked') {
          window.location.replace('/');
          return;
        }
        throw new Error(body.error || ('Could not create the account (' + res.status + ')'));
      });
    }).catch(function (err) {
      errorEl.textContent = err.message || 'Could not create the account.';
      submit.disabled = false;
    });
  });
})();
