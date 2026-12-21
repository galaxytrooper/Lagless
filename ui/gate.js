// Access screen: sign in with GitHub (device flow) and star the repo to unlock Lagless.
// One way in, no forms. The backend holds the token; this only shows state.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function createGate({ invoke, icon, onUnlock }) {
  const gate = document.getElementById('gate');
  const sheet = document.getElementById('gate-sheet');
  let pollTimer = 0, pollGen = 0, flow = null, repo = 'galaxytrooper/Lagless', user = null;
  const repoUrl = () => `https://github.com/${repo}`;
  const open = (url) => invoke('open_target', { target: url }).catch(() => window.open(url, '_blank'));

  const ghButton = (act, label, ic = 'github-mark') => `<button class="gh-btn" data-gate="${act}">${icon(ic)}<span>${label}</span></button>`;
  // Blue link straight to the repo, for people who haven't starred it yet.
  const starLink = () => `<button class="gate-star" data-gate="star">${icon('star')}<span>Haven’t starred it yet? <span class="u">Star the repo</span></span></button>`;
  const head = (title, sub) => `<div class="gate-logo"><img src="favicon.png" alt="" width="52" height="52"></div>
    <h1 class="gate-title">${title}</h1>${sub ? `<p class="gate-sub">${sub}</p>` : ''}`;
  // gate.js has no reduced() import; read the in-app Reduce motion class directly.
  const calm = () => document.documentElement.classList.contains('calm');
  // Gold star for a successful check. With motion on it springs in and throws a ring of
  // sparkles; each spark gets its own angle/distance/delay so the burst isn't a perfect circle.
  const cheer = () => {
    let burst = '';
    if (!calm()) {
      const n = 14;
      for (let i = 0; i < n; i++) {
        const a = Math.round(i * 360 / n + (Math.random() * 16 - 8));
        const d = Math.round(44 + Math.random() * 30);
        const t = Math.round(Math.random() * 90);
        burst += `<span class="gate-spark s${i % 3}" style="--a:${a}deg;--d:${d}px;--t:${t}ms"></span>`;
      }
      burst = `<span class="gate-burst"><span class="gate-shock"></span>${burst}</span>`;
    }
    return `<div class="gate-cheer${calm() ? '' : ' play'}" aria-hidden="true"><span class="gate-glow"></span>${burst}${icon('star')}</div>`;
  };
  const who = () => user?.login ? `<div class="gate-user">${user.avatar ? `<img src="${esc(user.avatar)}" alt="" width="28" height="28">` : ''}<span>Signed in as <strong>@${esc(user.login)}</strong></span>
      <button class="gate-link" data-gate="signout">Use another account</button></div>` : '';

  function render(state, extra = {}) {
    let h = '';
    if (state === 'checking') {
      h = `${head('Lagless', 'Checking your access…')}<div class="gate-wait"><span class="spinner"></span></div>`;
    } else if (state === 'signedout') {
      h = `${head('Star Lagless to get access', 'Sign in with GitHub and give the repo a star. That’s it, it’s free.')}
        <div class="gate-actions">${ghButton('start', 'Continue with GitHub')}</div>
        ${starLink()}
        <p class="gate-fine">Lagless only sees your public GitHub profile. It can’t post, star or change anything for you.</p>`;
    } else if (state === 'code') {
      h = `${head('Approve on GitHub', 'We opened GitHub in your browser. Paste this code there and press Authorize.')}
        <label class="gate-label" for="gate-code">Your code</label>
        <div class="gate-field"><output id="gate-code" class="gate-code">${esc(flow.user_code)}</output>
          <button class="gate-icon" data-gate="copy" aria-label="Copy code" title="Copy">${icon('copy')}</button></div>
        <div class="gate-wait"><span class="spinner"></span><span>Waiting for you to approve…</span></div>
        <div class="gate-row"><button class="gate-link" data-gate="reopen">Open GitHub again</button><span>·</span><button class="gate-link" data-gate="cancel">Cancel</button></div>`;
    } else if (state === 'nostar') {
      h = `${head('One last step', `Star <strong>${esc(repo)}</strong> on GitHub, then come back here.`)}
        ${who()}
        <div class="gate-actions two">
          ${ghButton('star', 'Star on GitHub', 'star')}
          <button class="gh-btn ghost" data-gate="recheck">${icon('refresh-cw')}<span>I starred it, check again</span></button>
        </div>`;
    } else if (state === 'ok') {
      h = `${head(`Welcome${user?.login ? `, ${esc(user.login)}` : ''}`, 'Thanks for the star. Unlocking Lagless…')}${cheer()}`;
    } else {
      h = `${head('Can’t reach GitHub', esc(extra.message || 'Check your internet connection and try again.'))}
        <div class="gate-actions">${ghButton('retry', 'Try again')}</div>`;
    }
    sheet.innerHTML = h;
    sheet.classList.remove('swap'); void sheet.offsetWidth; sheet.classList.add('swap');
    sheet.querySelector('.gh-btn, .gate-icon')?.focus({ preventScroll: true });
    // Sparks are done after ~1.2s; drop them so nothing lingers in the DOM.
    const burst = sheet.querySelector('.gate-burst');
    if (burst) setTimeout(() => burst.remove(), 1300);
  }

  // While locked, the app behind the sheet can't be reached by mouse or keyboard.
  const app = () => document.querySelector('.app');
  function show() { gate.hidden = false; document.body.classList.add('locked'); if (app()) app().inert = true; }
  function hide() {
    gate.classList.add('leaving');
    setTimeout(() => {
      gate.hidden = true; gate.classList.remove('leaving');
      document.body.classList.remove('locked'); if (app()) app().inert = false;
    }, 500);
  }

  function handle(r) {
    repo = r.repo || repo;
    if (r.login) user = { login: r.login, avatar: r.avatar, name: r.name };
    if (r.state === 'ok') {
      render('ok');
      // Hold a little longer when the star burst plays so it can actually be seen.
      setTimeout(() => { hide(); onUnlock(user, r); }, calm() ? 900 : 1400);
    } else if (r.state === 'nostar') render('nostar');
    else if (r.state === 'signedout') { user = null; render('signedout'); }
    else render('error', { message: r.error ? `Couldn’t reach GitHub (${r.error}).` : '' });
  }

  async function check() {
    try { handle(await invoke('auth_status')); } catch (e) { render('error', { message: String(e) }); }
  }

  // Each sign-in attempt gets a generation number; a poll that finishes after Cancel or a
  // restart sees a newer generation and quietly stops, so only one loop ever runs.
  function stopPoll() { clearTimeout(pollTimer); pollTimer = 0; pollGen++; }
  async function poll(interval) {
    const gen = pollGen;
    pollTimer = setTimeout(async () => {
      if (gen !== pollGen) return;
      let r;
      try { r = await invoke('auth_poll'); } catch (e) { if (gen === pollGen) render('error', { message: String(e) }); return; }
      if (gen !== pollGen || !flow) return;
      if (r.state === 'pending') return poll(Math.max(interval, Number(r.interval) || interval));
      flow = null;
      if (r.state === 'expired') return render('error', { message: 'The code expired. Start again to get a new one.' });
      if (r.state === 'denied') return render('signedout');
      if (r.state === 'error') return render('error', { message: r.error || 'GitHub sign-in failed.' });
      handle(r);
    }, interval * 1000);
  }

  sheet.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-gate]');
    if (!el) return;
    switch (el.dataset.gate) {
      case 'start':
      case 'retry':
        if (el.dataset.gate === 'retry' && !flow) { render('checking'); return check(); }
        el.disabled = true;
        try {
          flow = await invoke('auth_start');
          render('code');
          open(flow.verification_uri);
          try { await navigator.clipboard.writeText(flow.user_code); } catch {}
          stopPoll(); poll(Math.max(5, Number(flow.interval) || 5));
        } catch (err) { render('error', { message: String(err) }); }
        return;
      case 'copy':
        try { await navigator.clipboard.writeText(flow.user_code); el.innerHTML = icon('check'); setTimeout(() => { el.innerHTML = icon('copy'); }, 1200); } catch {}
        return;
      case 'reopen': return open(flow?.verification_uri || 'https://github.com/login/device');
      case 'cancel': flow = null; stopPoll(); return render('signedout');
      case 'star': return open(repoUrl());
      case 'recheck': el.disabled = true; render('checking'); return check();
      case 'signout': await invoke('auth_sign_out'); user = null; return render('signedout');
    }
  });

  return {
    async start() { show(); render('checking'); await check(); },
    async signOut() { await invoke('auth_sign_out'); user = null; show(); render('signedout'); },
  };
}
