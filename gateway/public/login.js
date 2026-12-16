'use strict';
// Login form for the multiplayer gateway (POST /api/login, then open the game).
(function () {
  var form = document.getElementById('loginForm');
  var errorEl = document.getElementById('error');
  var submit = document.getElementById('submit');
  var ACCOUNT_RE = /^[A-Za-z0-9_]{1,10}$/;

  // "30 seconds", "15 minutes" from a Retry-After header (seconds), or ''.
  function waitText(header) {
    var sec = parseInt(header, 10);
    if (!(sec > 0)) return '';
    if (sec < 90) return sec + (sec === 1 ? ' second' : ' seconds');
    var min = Math.ceil(sec / 60);
    return min + ' minutes';
  }

  function errorText(res, body) {
    if (res.status !== 429 && res.status !== 503) return body.error || ('Login failed (' + res.status + ')');
    var wait = waitText(res.headers.get('Retry-After'));
    var msg;
    if (body.code === 'login_in_progress') msg = 'Another login is in progress';
    else if (body.code === 'register_limit') msg = 'Too many new accounts from this address';
    else if (res.status === 503) msg = 'Server busy';
    else msg = 'Too many attempts';
    return msg + (wait ? ', try again in ' + wait + '.' : ', try again later.');
  }

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var account = document.getElementById('account').value.trim();
    var password = document.getElementById('password').value;
    errorEl.textContent = '';
    if (!ACCOUNT_RE.test(account)) {
      errorEl.textContent = 'Account must be 1-10 characters: letters, digits or _.';
      return;
    }
    if (password.length < 6 || password.length > 128) {
      errorEl.textContent = 'Password must be 6-128 characters.';
      return;
    }
    submit.disabled = true;
    fetch('/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: account, password: password })
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) throw new Error(errorText(res, body));
        window.location.replace('/');
      });
    }).catch(function (err) {
      errorEl.textContent = err.message || 'Login failed.';
      submit.disabled = false;
    });
  });
})();
