// Shared by every BunkSafe page.
// 1) Applies the saved theme before the page paints, so dark mode never flashes light.
// 2) Sends visitors without a valid, unexpired session to login.html (client-side gate only).
(function () {
  try {
    var saved = JSON.parse(localStorage.getItem('bunksafe-lpu-v1') || 'null');
    if (saved && saved.theme === 'dark') document.documentElement.classList.add('dark-theme');
  } catch (e) {}

  var SESSION_HOURS = 12;
  if (document.documentElement.hasAttribute('data-public')) return;   // login page
  var signedIn = false;
  try {
    var started = Number(sessionStorage.getItem('bunksafe-auth'));
    signedIn = started > 0 && Date.now() - started < SESSION_HOURS * 3600 * 1000;
  } catch (e) {}
  if (!signedIn) { location.replace('login.html'); return; }

  document.addEventListener('DOMContentLoaded', function () {
    var button = document.getElementById('logout-button');
    if (!button) return;
    button.addEventListener('click', function () {
      try { sessionStorage.removeItem('bunksafe-auth'); } catch (e) {}
      location.replace('login.html');
    });
  });
})();
