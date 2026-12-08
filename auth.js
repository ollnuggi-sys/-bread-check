/* ═══════════════════════════════════════════════════════════════════════════
   빵 입고 검수 · 회원 / 로그인 / 승인 (auth.js)

   · config.js 의 SUPABASE_URL·SUPABASE_ANON_KEY 가 비어 있으면 아무 일도 하지 않는다.
     → 지금 쓰는 앱은 그대로. 값을 채우면 그때부터 로그인 화면이 나타난다.
   · 가입하면 status = pending(승인 대기). 사장님이 앱의 ‘사장님’ 화면에서 승인하면 사용 가능.
   · 승인된 회원은 자기 Gemini 키 없이 사장님 서버(gemini-proxy)를 거쳐 AI를 쓴다.

   이 파일은 앱(apps/bread-check)의 기존 코드를 건드리지 않고 얹히도록 만들었습니다.
   index.html 쪽 연결 지점은 세 곳뿐입니다:  apiConfigured() · askJSON() · boot()
   ═══════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var CFG = window.BC_CONFIG || {};
  var SB_URL = String(CFG.SUPABASE_URL || '').replace(/\/+$/, '');
  var SB_KEY = String(CFG.SUPABASE_ANON_KEY || '').trim();
  var ENABLED = !!(SB_URL && SB_KEY);
  var APP_URL = CFG.APP_URL || (location.origin + location.pathname);

  var SESSION_KEY = 'bc.auth.v1';
  var PROFILE_KEY = 'bc.profile.v1';
  var USAGE_KEY = 'bc.usage.v1';
  var NOTIFY_KEY = 'bc.notify.signup.';
  var NOTIFY_GAP_MS = 24 * 60 * 60 * 1000;   // 같은 사람 가입 알림은 하루에 한 번만

  var st = {
    session: null,
    profile: null,
    usage: null,
    offline: false,
    panel: 'login',
    started: false,
    refreshing: null,
    poll: null,
    mainFn: null,
    secondFn: null,
    admin: { rows: [], notes: [], filter: 'pending', q: '', loading: false, at: 0, err: null }
  };

  /* ── 작은 도구들 ─────────────────────────────────────────────────────── */
  function $(id) { return document.getElementById(id); }
  function clear(n) { while (n && n.firstChild) n.removeChild(n.firstChild); return n; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function lsGet(k) {
    try { var raw = localStorage.getItem(k); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
  }
  function lsSet(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; }
  }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }
  function fmtWhen(v) {
    var d = v ? new Date(v) : new Date();
    if (isNaN(d.getTime())) return '';
    return (d.getMonth() + 1) + '월 ' + d.getDate() + '일 ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function toast(msg) {
    if (typeof window.toast === 'function') { try { window.toast(msg); return; } catch (e) {} }
  }

  /* ── Supabase 최소 클라이언트 (REST 만 사용, 외부 라이브러리 없음) ─────── */
  function sbFetch(path, opts) {
    opts = opts || {};
    var headers = {
      apikey: SB_KEY,
      'Content-Type': 'application/json'
    };
    if (opts.headers) Object.keys(opts.headers).forEach(function (k) { headers[k] = opts.headers[k]; });
    if (!headers.Authorization) {
      headers.Authorization = 'Bearer ' + (opts.token || (st.session && st.session.access_token) || SB_KEY);
    }
    var init = { method: opts.method || 'GET', headers: headers };
    if (opts.body !== undefined && opts.body !== null) init.body = JSON.stringify(opts.body);
    return fetch(SB_URL + path, init).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) {}
        return { ok: res.ok, status: res.status, data: data, text: text };
      });
    });
  }

  function authCall(path, body) {
    return sbFetch('/auth/v1' + path, {
      method: 'POST',
      body: body,
      headers: { Authorization: 'Bearer ' + SB_KEY }
    });
  }

  function rpc(name, args) {
    return token().then(function (tk) {
      if (!tk) throw new Error('로그인이 풀렸어요');
      return sbFetch('/rest/v1/rpc/' + name, { method: 'POST', body: args || {}, token: tk });
    });
  }

  /* ── 세션 ────────────────────────────────────────────────────────────── */
  function applyAuthSession(data) {
    if (!data || !data.access_token) return null;
    st.session = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || null,
      expires_at: Date.now() + (Number(data.expires_in || 3600) * 1000),
      user_id: (data.user && data.user.id) || (st.session && st.session.user_id) || null,
      email: (data.user && data.user.email) || (st.session && st.session.email) || null
    };
    lsSet(SESSION_KEY, st.session);
    return st.session;
  }

  function clearSession() {
    st.session = null;
    st.profile = null;
    st.usage = null;
    lsDel(SESSION_KEY);
    lsDel(PROFILE_KEY);
  }

  function refreshSession() {
    if (!st.session || !st.session.refresh_token) return Promise.resolve(null);
    if (st.refreshing) return st.refreshing;
    st.refreshing = authCall('/token?grant_type=refresh_token', { refresh_token: st.session.refresh_token })
      .then(function (r) {
        st.refreshing = null;
        if (!r.ok || !r.data || !r.data.access_token) { clearSession(); return null; }
        applyAuthSession(r.data);
        return st.session.access_token;
      })
      .catch(function () { st.refreshing = null; return null; });
    return st.refreshing;
  }

  function token() {
    if (!st.session) return Promise.resolve(null);
    if (st.session.expires_at - Date.now() > 60000) return Promise.resolve(st.session.access_token);
    return refreshSession();
  }

  /* ── 프로필 ──────────────────────────────────────────────────────────── */
  function loadProfile() {
    return token().then(function (tk) {
      if (!tk) return null;
      var uid = st.session.user_id;
      if (!uid) return null;
      return sbFetch('/rest/v1/profiles?id=eq.' + encodeURIComponent(uid) + '&select=*', { token: tk })
        .then(function (r) {
          if (r.status === 401) { clearSession(); return null; }
          if (!r.ok) throw new Error('회원 정보를 읽지 못했어요 (' + r.status + ')');
          var row = Array.isArray(r.data) ? r.data[0] : r.data;
          if (row) return row;
          // 트리거가 놓친 경우: 안전하게 pending 프로필을 만들어 준다
          return sbFetch('/rest/v1/rpc/ensure_profile', { method: 'POST', body: {}, token: tk })
            .then(function (r2) {
              if (!r2.ok) throw new Error('회원 정보를 만들지 못했어요 (' + r2.status + ')');
              return Array.isArray(r2.data) ? r2.data[0] : r2.data;
            });
        });
    });
  }

  function applyProfile(p, offline) {
    st.profile = p;
    st.offline = !!offline;
    st.usage = lsGet(USAGE_KEY);
    lsSet(PROFILE_KEY, Object.assign({}, p, { _checked_at: Date.now() }));
    if (p && p.status === 'approved') enterApp();
    else { lockUI(); showStatus(p); }
  }

  function refreshProfile() {
    if (!st.session) { lockUI(); showPanel('login'); return Promise.resolve(); }
    return loadProfile().then(function (p) {
      if (!p) { lockUI(); showPanel('login'); return; }
      applyProfile(p, false);
    }).catch(function (err) {
      var cached = lsGet(PROFILE_KEY);
      if (cached && cached.status === 'approved' && cached.id === (st.session && st.session.user_id)) {
        applyProfile(cached, true);
        showOffline(cached);
        return;
      }
      lockUI();
      showPanel('login');
      setErr('bcLoginErr', '회원 정보를 확인하지 못했어요. 인터넷 연결을 확인해 주세요.' + (err && err.message ? ' (' + err.message + ')' : ''));
    });
  }

  /* ── 화면 잠금 / 로그인 화면 ─────────────────────────────────────────── */
  function lockUI() {
    document.body.classList.add('bc-auth');
    var gate = $('bcGate');
    if (gate) gate.hidden = false;
    window.scrollTo(0, 0);
  }
  function unlockUI() {
    document.body.classList.remove('bc-auth');
    var gate = $('bcGate');
    if (gate) gate.hidden = true;
  }

  function showPanel(name) {
    st.panel = name;
    var panels = document.querySelectorAll('#bcGate .bc-panel');
    for (var i = 0; i < panels.length; i++) {
      panels[i].hidden = panels[i].getAttribute('data-panel') !== name;
    }
    if (name !== 'status') stopPoll();
    var gate = $('bcGate');
    if (gate) gate.scrollTop = 0;
  }

  function setErr(id, msg) {
    var n = $(id);
    if (!n) return;
    n.textContent = msg || '';
    n.hidden = !msg;
  }

  function busy(btn, on, label) {
    if (!btn) return;
    if (on) { btn.dataset.label = btn.textContent; btn.textContent = label || '잠시만요…'; btn.disabled = true; }
    else { btn.textContent = btn.dataset.label || btn.textContent; btn.disabled = false; }
  }

  /* ── 상태 화면(대기·거절·정지 등) ────────────────────────────────────── */
  function showStatusPanel(o) {
    showPanel('status');
    var ico = $('bcStIco'), title = $('bcStTitle'), desc = $('bcStDesc'), info = $('bcStInfo');
    ico.textContent = o.ico || '⏳';
    ico.className = 'bc-status-ico' + (o.gray ? ' gray' : '');
    title.textContent = o.title;
    desc.textContent = o.desc || '';
    clear(info);
    (o.info || []).forEach(function (row) {
      if (!row || row.v == null || row.v === '') return;
      var d = document.createElement('div');
      d.className = 'bc-info-row';
      var k = document.createElement('span'); k.textContent = row.k;
      var v = document.createElement('b'); v.textContent = row.v;
      d.appendChild(k); d.appendChild(v);
      info.appendChild(d);
    });
    info.hidden = !(o.info && o.info.length);
    var main = $('bcStMain'), sec = $('bcStSecond'), out = $('bcLogout1');
    st.mainFn = o.main ? o.main.fn : null;
    st.secondFn = o.second ? o.second.fn : null;
    main.hidden = !o.main;
    if (o.main) main.textContent = o.main.label;
    sec.hidden = !o.second;
    if (o.second) sec.textContent = o.second.label;
    out.hidden = o.logout === false;
  }

  function showStatus(p) {
    if (!p) { showPanel('login'); return; }
    var info = [
      { k: '이름', v: p.name },
      { k: '닉네임', v: p.nickname },
      { k: '지점', v: p.branch_name },
      { k: '연락처', v: p.phone },
      { k: '이메일', v: p.email },
      { k: '신청', v: fmtWhen(p.created_at) }
    ];

    if (p.status === 'pending') {
      showStatusPanel({
        ico: '⏳',
        title: '승인을 기다리고 있어요',
        desc: '사장님이 가입 신청을 확인하고 있어요. 승인되면 이 화면이 저절로 넘어가고 바로 쓰실 수 있습니다.',
        info: info,
        main: { label: '승인 확인', fn: function () { refreshStatus($('bcStMain')); } }
      });
      if (st.session) {
        notifyOwner(false);
        startPoll(function () { refreshStatus(null); });
      }
      return;
    }

    if (p.status === 'rejected') {
      showStatusPanel({
        ico: '🙏', gray: true,
        title: '가입이 승인되지 않았어요',
        desc: '사장님께 문의해 주세요. 다시 신청하려면 사장님께 말씀드리면 됩니다.' + (p.memo ? ' (' + p.memo + ')' : ''),
        info: info
      });
      return;
    }

    if (p.status === 'suspended') {
      showStatusPanel({
        ico: '🔒', gray: true,
        title: '이용이 정지된 계정이에요',
        desc: '사장님께 문의해 주세요. 정지가 풀리면 다시 쓸 수 있습니다.' + (p.memo ? ' (' + p.memo + ')' : ''),
        info: info
      });
      return;
    }

    // 알 수 없는 상태
    showStatusPanel({
      ico: '❔', gray: true, title: '회원 상태를 확인해 주세요',
      desc: '상태: ' + (p.status || '없음'), info: info
    });
  }

  function refreshStatus(btn) {
    if (btn) busy(btn, true, '확인하는 중…');
    return refreshProfile().then(function () {
      if (btn) busy(btn, false);
      if (st.panel === 'status' && st.profile && st.profile.status === 'pending') toast('아직 승인 전이에요');
    }).catch(function () {
      if (btn) busy(btn, false);
    });
  }

  function startPoll(fn) {
    stopPoll();
    st.poll = setInterval(function () {
      if (document.hidden) return;
      fn();
    }, 15000);
  }
  function stopPoll() {
    if (st.poll) { clearInterval(st.poll); st.poll = null; }
  }

  /* ── 앱 들어가기 ─────────────────────────────────────────────────────── */
  function enterApp() {
    unlockUI();
    stopPoll();
    hideOffline();
    if (st.profile && st.profile.role === 'admin') addAdminTab();
    renderAccountCard();
    if (typeof window.paintApi === 'function') { try { window.paintApi(); } catch (e) {} }
    if (st.profile && st.profile.role === 'admin') {
      refreshAdminBadge();
      if (/[?&]admin=1(?:&|$)/.test(location.search) && typeof window.setView === 'function') {
        try { window.setView('admin'); } catch (e) {}
      }
    }
  }

  function showOffline(cached) {
    var wrap = document.querySelector('.wrap');
    if (!wrap || $('bcOffline')) return;
    var main = wrap.querySelector('main');
    var d = document.createElement('div');
    d.id = 'bcOffline';
    d.className = 'bc-offline';
    d.textContent = '회원 정보를 확인하지 못했어요. 마지막 확인 ' + fmtWhen(cached && cached._checked_at) +
      ' · 인터넷이 연결되면 저절로 확인합니다. 검수는 그대로 쓸 수 있어요.';
    if (main) wrap.insertBefore(d, main); else wrap.appendChild(d);
  }
  function hideOffline() {
    var d = $('bcOffline');
    if (d && d.parentNode) d.parentNode.removeChild(d);
  }

  /* ── 로그인 / 가입 / 로그아웃 ────────────────────────────────────────── */
  function loginErrorText(r) {
    var msg = (r.data && (r.data.error_description || r.data.msg || r.data.message)) || '';
    var code = (r.data && (r.data.error_code || r.data.error)) || '';
    if (r.status === 400 || code === 'invalid_grant' || /invalid/i.test(msg)) {
      return '이메일 또는 비밀번호가 올바르지 않아요.';
    }
    if (r.status === 422 || /confirm/i.test(msg)) return '이메일 확인이 아직 안 됐어요. 메일함의 확인 링크를 눌러 주세요.';
    if (r.status === 429) return '시도가 너무 잦아요. 잠시 뒤 다시 해 보세요.';
    return '로그인하지 못했어요. 잠시 뒤 다시 시도해 주세요.' + (msg ? ' (' + msg + ')' : '');
  }

  function doLogin(e) {
    if (e) e.preventDefault();
    var email = ($('bcLoginEmail').value || '').trim();
    var pw = $('bcLoginPw').value || '';
    var btn = $('bcLoginBtn');
    setErr('bcLoginErr', '');
    if (!email) { setErr('bcLoginErr', '이메일을 적어 주세요.'); return; }
    if (!pw) { setErr('bcLoginErr', '비밀번호를 적어 주세요.'); return; }
    busy(btn, true, '로그인 중…');
    authCall('/token?grant_type=password', { email: email, password: pw })
      .then(function (r) {
        if (!r.ok) { setErr('bcLoginErr', loginErrorText(r)); return; }
        applyAuthSession(r.data);
        $('bcLoginPw').value = '';
        return refreshProfile();
      })
      .catch(function () { setErr('bcLoginErr', '인터넷 연결을 확인해 주세요.'); })
      .then(function () { busy(btn, false); });
  }

  function signupErrorText(r) {
    var msg = (r.data && (r.data.msg || r.data.message || r.data.error_description)) || '';
    var code = (r.data && (r.data.error_code || r.data.error)) || '';
    if (/already|exists|registered/i.test(String(msg) + code)) {
      return '이미 가입된 이메일이에요. 로그인해 주세요.';
    }
    if (/password/i.test(String(msg))) return '비밀번호가 너무 짧거나 쉬워요. 8자 이상으로 만들어 주세요.';
    if (r.status === 429) return '가입 신청이 너무 잦아요. 잠시 뒤 다시 시도해 주세요.';
    return '가입 신청을 보내지 못했어요. 잠시 뒤 다시 시도해 주세요.' + (msg ? ' (' + msg + ')' : '');
  }

  function doSignup(e) {
    if (e) e.preventDefault();
    var get = function (id) { return ($(id).value || '').trim(); };
    var email = get('bcSuEmail');
    var pw = $('bcSuPw').value || '';
    var pw2 = $('bcSuPw2').value || '';
    var nickname = get('bcSuNick');
    var name = get('bcSuName');
    var branch = get('bcSuBranch');
    var phone = get('bcSuPhone');
    var agree = $('bcSuAgree').checked;
    var btn = $('bcSuBtn');

    setErr('bcSignupErr', '');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { setErr('bcSignupErr', '이메일 주소를 확인해 주세요.'); return; }
    if (pw.length < 8) { setErr('bcSignupErr', '비밀번호는 8자 이상으로 만들어 주세요.'); return; }
    if (pw !== pw2) { setErr('bcSignupErr', '비밀번호 두 개가 서로 달라요.'); return; }
    if (!nickname) { setErr('bcSignupErr', '닉네임을 적어 주세요.'); return; }
    if (!name) { setErr('bcSignupErr', '이름을 적어 주세요.'); return; }
    if (!branch) { setErr('bcSignupErr', '지점명을 적어 주세요. (예: 남한산성입구역점)'); return; }
    if (phone.replace(/\D/g, '').length < 9) { setErr('bcSignupErr', '연락처를 정확히 적어 주세요.'); return; }
    if (!agree) { setErr('bcSignupErr', '개인정보 수집·이용에 동의해 주세요.'); return; }

    busy(btn, true, '신청하는 중…');
    authCall('/signup', {
      email: email,
      password: pw,
      data: { nickname: nickname, name: name, branch_name: branch, phone: phone }
    })
      .then(function (r) {
        if (!r.ok) { setErr('bcSignupErr', signupErrorText(r)); return; }
        if (r.data && r.data.access_token) {
          // 바로 로그인된 경우 → 프로필을 읽어 승인 대기 화면으로
          applyAuthSession(r.data);
          return refreshProfile().then(function () { notifyOwner(true); });
        }
        // 이메일 확인 링크를 먼저 눌러야 하는 설정인 경우
        showStatusPanel({
          ico: '📬',
          title: '가입 신청을 받았어요',
          desc: '메일로 온 확인 링크를 누른 뒤, 이 화면에서 로그인해 주세요. 사장님 승인까지 보통 하루 안에 걸립니다.',
          info: [
            { k: '이메일', v: email },
            { k: '지점', v: branch },
            { k: '이름', v: name }
          ],
          main: { label: '로그인 화면으로', fn: function () { $('bcLoginEmail').value = email; showPanel('login'); } },
          logout: false
        });
      })
      .catch(function () { setErr('bcSignupErr', '인터넷 연결을 확인해 주세요.'); })
      .then(function () { busy(btn, false); });
  }

  function doLogout() {
    var done = function () {
      clearSession();
      stopPoll();
      try { location.reload(); } catch (e) { showPanel('login'); }
    };
    token().then(function (tk) {
      if (!tk) return done();
      return fetch(SB_URL + '/auth/v1/logout', {
        method: 'POST',
        headers: { apikey: SB_KEY, Authorization: 'Bearer ' + tk }
      }).then(done).catch(done);
    }).catch(done);
  }

  function doForgot() {
    var email = ($('bcLoginEmail').value || '').trim();
    if (!email) { setErr('bcLoginErr', '비밀번호를 찾을 이메일을 먼저 적어 주세요.'); return; }
    setErr('bcLoginErr', '');
    busy($('bcForgot'), true, '보내는 중…');
    authCall('/recover', { email: email })
      .then(function (r) {
        if (!r.ok) { setErr('bcLoginErr', '메일을 보내지 못했어요. 잠시 뒤 다시 시도해 주세요.'); return; }
        showStatusPanel({
          ico: '📮',
          title: '메일을 보냈어요',
          desc: '비밀번호를 새로 정하는 링크가 메일로 갑니다. 메일함(스팸함 포함)을 확인해 주세요.',
          info: [{ k: '이메일', v: email }],
          main: { label: '로그인 화면으로', fn: function () { showPanel('login'); } },
          logout: false
        });
      })
      .catch(function () { setErr('bcLoginErr', '인터넷 연결을 확인해 주세요.'); })
      .then(function () { busy($('bcForgot'), false); });
  }

  /* 사장님께 가입 알림 (카카오톡 ‘나에게 보내기’). 실패해도 가입은 그대로. */
  function notifyOwner(force) {
    if (!st.session || !st.session.user_id) return;
    var uid = st.session.user_id;
    var last = Number(lsGet(NOTIFY_KEY + uid) || 0);
    if (!force && Date.now() - last < NOTIFY_GAP_MS) return;
    lsSet(NOTIFY_KEY + uid, Date.now());
    token().then(function (tk) {
      if (!tk) return;
      return fetch(SB_URL + '/functions/v1/notify-signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: SB_KEY, Authorization: 'Bearer ' + tk },
        body: JSON.stringify({ member_id: uid })
      });
    }).catch(function () { /* 알림 실패는 조용히 넘어간다 */ });
  }

  /* ── AI 프록시 (승인된 회원은 키 없이 사용) ──────────────────────────── */
  function proxyEnabled() {
    if (!ENABLED || !st.profile || st.profile.status !== 'approved') return false;
    if (window.S && window.S.settings) {
      if (window.S.settings.provider === 'openai') return false;
      if (window.S.settings.useOwnKey) return false;
    }
    return true;
  }

  function proxyErrorText(status, data) {
    if (data && data.message) return data.message;
    if (status === 401) return '로그인이 풀렸어요. 다시 로그인해 주세요.';
    if (status === 403) return '아직 승인되지 않은 계정이에요.';
    if (status === 429) return '오늘 쓸 수 있는 횟수를 모두 썼어요.';
    return 'AI 요청에 실패했어요. 잠시 뒤 다시 시도해 주세요.';
  }

  function saveUsage(u) {
    if (!u) return;
    var today = new Date();
    var key = today.getFullYear() + '-' + pad2(today.getMonth() + 1) + '-' + pad2(today.getDate());
    st.usage = { date: key, used: u.used, limit: u.limit, remaining: u.remaining };
    lsSet(USAGE_KEY, st.usage);
  }
  function usageText() {
    var u = st.usage;
    var today = new Date();
    var key = today.getFullYear() + '-' + pad2(today.getMonth() + 1) + '-' + pad2(today.getDate());
    if (!u || u.date !== key) {
      var p = st.profile;
      var used = p && p.usage_day === key ? Number(p.daily_usage_count || 0) : 0;
      return '오늘 AI ' + used + '회 사용';
    }
    return '오늘 AI ' + u.used + ' / ' + u.limit + '회 사용';
  }

  function proxyAskJSON(parts, systemText, signal) {
    return token().then(function (tk) {
      if (!tk) {
        lockUI(); showPanel('login');
        throw new (window.ApiError || Error)('로그인이 풀렸어요. 다시 로그인해 주세요.', 401);
      }
      var body = {
        model: (window.S && window.S.settings) ? window.S.settings.geminiModel : '',
        parts: parts,
        systemText: systemText || ''
      };
      return fetch(SB_URL + '/functions/v1/gemini-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: SB_KEY, Authorization: 'Bearer ' + tk },
        body: JSON.stringify(body),
        signal: signal
      }).then(function (res) {
        return res.text().then(function (text) {
          var data = null;
          try { data = text ? JSON.parse(text) : null; } catch (e) {}
          if (!res.ok) {
            if (res.status === 401) { clearSession(); lockUI(); showPanel('login'); }
            if (data && data.error === 'not_approved') refreshProfile();
            var AE = window.ApiError || Error;
            throw new AE(proxyErrorText(res.status, data), res.status, data);
          }
          if (data && data.usage) saveUsage(data.usage);
          if (data && data.model && window.S && data.model !== window.S.settings.geminiModel) {
            window.S.settings.geminiModel = data.model;
            if (typeof window.persistSettings === 'function') window.persistSettings();
            if (typeof window.paintApi === 'function') window.paintApi();
          }
          if (typeof window.parseJSONLoose !== 'function') {
            throw new Error('앱을 새로 고쳐 주세요.');
          }
          return window.parseJSONLoose(data && data.text);
        });
      });
    });
  }

  /* ── 설정 화면의 ‘내 계정’ 카드 ──────────────────────────────────────── */
  function renderAccountCard() {
    var view = $('view-settings');
    if (!view || !st.profile) return;
    var card = $('bcAccountCard');
    if (!card) {
      card = document.createElement('div');
      card.id = 'bcAccountCard';
      card.className = 'card';
      view.insertBefore(card, view.firstChild);
    }
    var p = st.profile;
    var statusBadge = p.status === 'approved' ? '<span class="bc-badge ok">승인됨</span>'
      : p.status === 'pending' ? '<span class="bc-badge wait">승인 대기</span>'
        : p.status === 'suspended' ? '<span class="bc-badge bad">정지</span>'
          : '<span class="bc-badge bad">거절</span>';
    var roleBadge = p.role === 'admin' ? ' <span class="bc-badge admin">사장님</span>' : '';
    var ownKey = !!(window.S && window.S.settings && window.S.settings.geminiKey);
    var usingProxy = proxyEnabled();

    card.innerHTML =
      '<div class="card-head"><div class="bc-me-top">' +
      '<div class="bc-me-ico">🍞</div>' +
      '<div><b>' + esc(p.nickname || p.name || '회원') + '</b><small>' + esc(p.branch_name || '지점 미등록') + '</small></div>' +
      '</div><div class="spacer" style="margin-left:auto">' + statusBadge + roleBadge + '</div></div>' +

      '<div class="bc-me-grid">' +
      '<div class="bc-me-row"><span>이름</span><b>' + esc(p.name || '-') + '</b></div>' +
      '<div class="bc-me-row"><span>연락처</span><b>' + esc(p.phone || '-') + '</b></div>' +
      '<div class="bc-me-row"><span>이메일</span><b>' + esc(p.email || '-') + '</b></div>' +
      '<div class="bc-me-row"><span>AI 사용</span><b>' + esc(usingProxy ? usageText() : '내 키 사용') + '</b></div>' +
      '</div>' +

      (usingProxy
        ? '<p class="bc-note" style="margin-top:12px">회원 인증으로 AI를 씁니다. <b>따로 키를 넣지 않아도</b> 되고, 하루 사용 한도가 정해져 있어요. 아래 ‘Gemini API 키’ 칸은 비워 두셔도 됩니다.</p>'
        : (ownKey
          ? '<label class="bc-check" style="margin-top:12px"><input type="checkbox" id="bcUseOwnKey"' + (window.S.settings.useOwnKey ? ' checked' : '') + '>' +
            '<span><b>내 Gemini 키로 직접 쓰기</b><br>회원 인증 대신, 설정에 넣은 내 키로 AI를 씁니다.</span></label>'
          : '')) +

      '<div class="bc-me-form">' +
      '<label class="bc-label">내 정보 고치기</label>' +
      '<div class="bc-row2"><div><input class="bc-input" id="bcMeNick" placeholder="닉네임" value="' + esc(p.nickname) + '"></div>' +
      '<div><input class="bc-input" id="bcMeName" placeholder="이름" value="' + esc(p.name) + '"></div></div>' +
      '<div class="bc-field"><input class="bc-input" id="bcMeBranch" placeholder="지점명" value="' + esc(p.branch_name) + '"></div>' +
      '<div class="bc-field"><input class="bc-input" id="bcMePhone" placeholder="연락처" value="' + esc(p.phone) + '"></div>' +
      '<button class="btn btn-ghost sm" id="bcMeSave" type="button" style="margin-top:10px">저장</button>' +
      '</div>' +

      '<div class="btn-row" style="margin-top:12px">' +
      (p.role === 'admin' ? '<button class="btn btn-soft sm" id="bcGoAdmin" type="button">🔑 승인 관리</button>' : '<span></span>') +
      '<button class="btn btn-gray sm" id="bcLogout2" type="button">로그아웃</button>' +
      '</div>';

    var saveBtn = $('bcMeSave');
    if (saveBtn) saveBtn.addEventListener('click', saveMyInfo);
    var goAdmin = $('bcGoAdmin');
    if (goAdmin) goAdmin.addEventListener('click', function () { if (window.setView) window.setView('admin'); });
    var lo = $('bcLogout2');
    if (lo) lo.addEventListener('click', doLogout);
    var own = $('bcUseOwnKey');
    if (own) own.addEventListener('change', function () {
      window.S.settings.useOwnKey = !!own.checked;
      if (typeof window.persistSettings === 'function') window.persistSettings();
      if (typeof window.paintApi === 'function') window.paintApi();
      renderAccountCard();
      toast(own.checked ? '내 키로 씁니다' : '회원 인증으로 씁니다');
    });
  }

  function saveMyInfo() {
    var body = {
      nickname: ($('bcMeNick').value || '').trim(),
      name: ($('bcMeName').value || '').trim(),
      branch_name: ($('bcMeBranch').value || '').trim(),
      phone: ($('bcMePhone').value || '').trim()
    };
    if (!body.nickname || !body.name || !body.branch_name) { toast('닉네임·이름·지점명을 채워 주세요'); return; }
    token().then(function (tk) {
      if (!tk) return;
      return sbFetch('/rest/v1/profiles?id=eq.' + encodeURIComponent(st.profile.id), {
        method: 'PATCH',
        token: tk,
        headers: { Prefer: 'return=representation' },
        body: body
      }).then(function (r) {
        if (!r.ok) { toast('저장하지 못했어요 (' + r.status + ')'); return; }
        var row = Array.isArray(r.data) ? r.data[0] : r.data;
        if (row) { st.profile = Object.assign({}, st.profile, row); lsSet(PROFILE_KEY, st.profile); }
        renderAccountCard();
        if (window.paintApi) window.paintApi();
        toast('저장했어요');
      });
    }).catch(function () { toast('인터넷 연결을 확인해 주세요'); });
  }

  /* ── 사장님 화면 ─────────────────────────────────────────────────────── */
  function addAdminTab() {
    var tabbar = $('tabbar');
    if (!tabbar || tabbar.querySelector('[data-tab="admin"]')) return;
    var b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('data-tab', 'admin');
    b.innerHTML = '<span class="ti">🔑</span>사장님';
    var settings = tabbar.querySelector('[data-tab="settings"]');
    tabbar.insertBefore(b, settings || null);
    tabbar.classList.add('five');
  }

  function buildAdminView() {
    if ($('view-admin')) return;
    var main = document.querySelector('main');
    if (!main) return;
    var sec = document.createElement('section');
    sec.className = 'view';
    sec.id = 'view-admin';
    sec.hidden = true;
    sec.innerHTML =
      '<div class="card">' +
      '<div class="card-head"><div class="step-no">🔑</div>' +
      '<div><h2>회원 승인 관리</h2><p class="sub" id="bcAdminSub">가입 신청을 확인하고 승인해 주세요</p></div>' +
      '<button class="link spacer" id="bcAdminRefresh" type="button">새로고침</button></div>' +
      '<div class="bc-admin-counts">' +
      '<div class="bc-count hot"><b id="bcCntPending">0</b><span>승인 대기</span></div>' +
      '<div class="bc-count good"><b id="bcCntApproved">0</b><span>승인됨</span></div>' +
      '<div class="bc-count bad"><b id="bcCntStopped">0</b><span>정지·거절</span></div>' +
      '</div>' +
      '<div class="bc-chips" id="bcAdminChips">' +
      '<button class="bc-chip on" type="button" data-f="pending">대기</button>' +
      '<button class="bc-chip" type="button" data-f="approved">승인됨</button>' +
      '<button class="bc-chip" type="button" data-f="stopped">정지·거절</button>' +
      '<button class="bc-chip" type="button" data-f="all">전체</button>' +
      '</div>' +
      '<input class="bc-input bc-search" id="bcAdminSearch" placeholder="이름·지점·연락처로 찾기" autocomplete="off">' +
      '<p class="bc-admin-hint">가입 알림은 카카오톡 ‘나에게 보내기’로 옵니다. 결과는 아래 기록에서 볼 수 있어요.</p>' +
      '</div>' +
      '<div class="bc-users" id="bcAdminList"></div>' +
      '<div class="card">' +
      '<div class="card-head"><div><h2>가입 알림 기록</h2><p class="sub">카카오톡 발송 결과</p></div></div>' +
      '<div id="bcAdminNotes"><div class="bc-admin-empty">아직 알림 기록이 없어요.</div></div>' +
      '</div>';
    main.appendChild(sec);

    $('bcAdminRefresh').addEventListener('click', function () { loadAdmin(true); });
    $('bcAdminChips').addEventListener('click', function (e) {
      var b = e.target.closest('.bc-chip');
      if (!b) return;
      st.admin.filter = b.getAttribute('data-f');
      var chips = $('bcAdminChips').querySelectorAll('.bc-chip');
      for (var i = 0; i < chips.length; i++) chips[i].classList.toggle('on', chips[i] === b);
      renderAdminList();
    });
    $('bcAdminSearch').addEventListener('input', function (e) {
      st.admin.q = e.target.value.trim();
      renderAdminList();
    });
    $('bcAdminList').addEventListener('click', onAdminAction);
  }

  var STATUS_LABEL = { pending: '승인 대기', approved: '승인됨', rejected: '거절', suspended: '정지' };
  var STATUS_CLASS = { pending: 'wait', approved: 'ok', rejected: 'bad', suspended: 'bad' };

  function statusPill(s) {
    return '<span class="bc-badge ' + (STATUS_CLASS[s] || '') + '">' + esc(STATUS_LABEL[s] || s || '-') + '</span>';
  }

  function renderAdmin() {
    if (!st.profile || st.profile.role !== 'admin') {
      toast('사장님만 볼 수 있는 화면이에요');
      if (window.setView) window.setView('home');
      return;
    }
    buildAdminView();
    addAdminTab();
    loadAdmin(!st.admin.at || Date.now() - st.admin.at > 60000);
  }

  function loadAdmin(force) {
    if (!st.profile || st.profile.role !== 'admin') return;
    if (st.admin.loading) return;
    if (!force && st.admin.at && st.admin.rows.length) { renderAdminList(); return; }
    st.admin.loading = true;
    st.admin.err = null;
    token().then(function (tk) {
      if (!tk) return;
      return Promise.all([
        sbFetch('/rest/v1/profiles?select=*&order=created_at.desc&limit=300', { token: tk }),
        sbFetch('/rest/v1/notifications?select=*&order=created_at.desc&limit=15', { token: tk })
      ]).then(function (rs) {
        var pr = rs[0], nt = rs[1];
        if (!pr.ok) {
          st.admin.err = pr.status === 401 ? '로그인이 풀렸어요.' : (pr.status === 403 ? '사장님 권한을 확인해 주세요.' : '회원 목록을 읽지 못했어요 (' + pr.status + ')');
          st.admin.rows = [];
        } else {
          st.admin.rows = Array.isArray(pr.data) ? pr.data : [];
          st.admin.at = Date.now();
        }
        st.admin.notes = (nt.ok && Array.isArray(nt.data)) ? nt.data : [];
        renderAdminList();
        renderAdminNotes();
        refreshAdminBadge();
      });
    }).catch(function () {
      st.admin.err = '인터넷 연결을 확인해 주세요.';
      renderAdminList();
    }).then(function () { st.admin.loading = false; });
  }

  function adminMatches(u) {
    var f = st.admin.filter;
    if (f === 'pending' && u.status !== 'pending') return false;
    if (f === 'approved' && u.status !== 'approved') return false;
    if (f === 'stopped' && u.status !== 'suspended' && u.status !== 'rejected') return false;
    var q = st.admin.q.toLowerCase();
    if (!q) return true;
    return [u.nickname, u.name, u.branch_name, u.email, u.phone]
      .some(function (v) { return String(v || '').toLowerCase().indexOf(q) >= 0; });
  }

  function renderAdminList() {
    var host = $('bcAdminList');
    if (!host) return;
    var rows = st.admin.rows || [];
    var counts = { pending: 0, approved: 0, stopped: 0 };
    rows.forEach(function (u) {
      if (u.status === 'pending') counts.pending++;
      else if (u.status === 'approved') counts.approved++;
      else counts.stopped++;
    });
    if ($('bcCntPending')) $('bcCntPending').textContent = counts.pending;
    if ($('bcCntApproved')) $('bcCntApproved').textContent = counts.approved;
    if ($('bcCntStopped')) $('bcCntStopped').textContent = counts.stopped;
    if ($('bcAdminSub')) {
      $('bcAdminSub').textContent = st.admin.at
        ? '회원 ' + rows.length + '명 · ' + fmtWhen(st.admin.at) + ' 확인'
        : '가입 신청을 확인하고 승인해 주세요';
    }

    clear(host);
    if (st.admin.err) {
      var e = document.createElement('div');
      e.className = 'bc-admin-empty';
      e.textContent = st.admin.err;
      host.appendChild(e);
      return;
    }
    var list = rows.filter(adminMatches);
    if (!list.length) {
      var d = document.createElement('div');
      d.className = 'bc-admin-empty';
      d.textContent = rows.length ? '조건에 맞는 회원이 없어요' : '아직 가입한 회원이 없어요';
      host.appendChild(d);
      return;
    }
    list.forEach(function (u) { host.appendChild(adminRow(u)); });
  }

  function adminRow(u) {
    var wrap = document.createElement('div');
    wrap.className = 'bc-user';
    var self = st.profile && u.id === st.profile.id;
    var plan = (u.plan && u.plan !== 'free') ? ' · ' + u.plan : '';
    var pay = (u.payment_status && u.payment_status !== 'none') ? ' · 결제 ' + u.payment_status : '';
    var used = Number(u.daily_usage_count || 0);
    var total = Number(u.usage_total || 0);
    var acts = '';

    if (u.status !== 'approved') {
      acts += '<button class="bc-mini ok" type="button" data-act="approve" data-id="' + esc(u.id) + '">✓ 승인</button>';
    }
    if (u.status === 'pending') {
      acts += '<button class="bc-mini no" type="button" data-act="reject" data-id="' + esc(u.id) + '">거절</button>';
    }
    if (u.status === 'approved' && !self) {
      acts += '<button class="bc-mini stop" type="button" data-act="suspend" data-id="' + esc(u.id) + '">정지</button>';
    }
    if (u.status === 'suspended') {
      acts += '<button class="bc-mini plain" type="button" data-act="approve" data-id="' + esc(u.id) + '">정지 해제</button>';
    }
    if (!self && u.status === 'approved' && u.role !== 'admin') {
      acts += '<button class="bc-mini plain" type="button" data-act="makeadmin" data-id="' + esc(u.id) + '">사장님 권한</button>';
    }
    if (!self && u.role === 'admin') {
      acts += '<button class="bc-mini plain" type="button" data-act="unadmin" data-id="' + esc(u.id) + '">권한 빼기</button>';
    }

    wrap.innerHTML =
      '<div class="bc-user-top">' +
      '<div class="bc-user-who"><b>' + esc(u.nickname || u.name || '이름 없음') + (u.name && u.nickname ? ' <span style="font-weight:700;color:#7A6555">' + esc(u.name) + '</span>' : '') + '</b>' +
      '<small>' + esc(u.email || '') + (u.phone ? ' · ' + esc(u.phone) : '') + '</small></div>' +
      '<div>' + statusPill(u.status) + (u.role === 'admin' ? ' <span class="bc-badge admin">사장님</span>' : '') + '</div>' +
      '</div>' +
      '<div class="bc-user-meta">' +
      '<div><span>지점</span>' + esc(u.branch_name || '-') + '</div>' +
      '<div><span>가입</span>' + esc(fmtWhen(u.created_at)) + '</div>' +
      '<div><span>오늘 사용</span>' + used + '회</div>' +
      '<div><span>누적</span>' + total + '회' + plan + pay + '</div>' +
      '<div><span>마지막 사용</span>' + esc(u.last_used_at ? fmtWhen(u.last_used_at) : '-') + '</div>' +
      '<div><span>승인</span>' + esc(u.approved_at ? fmtWhen(u.approved_at) : '-') + '</div>' +
      '</div>' +
      (acts ? '<div class="bc-user-foot">' + acts + '</div>' : '');
    return wrap;
  }

  function renderAdminNotes() {
    var host = $('bcAdminNotes');
    if (!host) return;
    var notes = st.admin.notes || [];
    clear(host);
    if (!notes.length) {
      var d = document.createElement('div');
      d.className = 'bc-admin-empty';
      d.textContent = '아직 알림 기록이 없어요';
      host.appendChild(d);
      return;
    }
    notes.forEach(function (n) {
      var row = document.createElement('div');
      row.className = 'bc-log-row';
      var badge = n.sent ? '<span class="bc-badge ok">발송</span>' : '<span class="bc-badge bad">실패</span>';
      var body = document.createElement('div');
      body.className = 'bc-log-body';
      body.innerHTML = '<b>' + esc(n.title || n.kind) + '</b> ' + badge +
        '<small>' + esc(fmtWhen(n.created_at)) + (n.error ? ' · ' + esc(n.error) : '') + '</small>';
      row.appendChild(body);
      host.appendChild(row);
    });
  }

  function onAdminAction(e) {
    var b = e.target.closest('button[data-act]');
    if (!b || b.disabled) return;
    var id = b.getAttribute('data-id');
    var act = b.getAttribute('data-act');
    var row = (st.admin.rows || []).filter(function (u) { return u.id === id; })[0] || {};
    var who = row.nickname || row.name || '이 회원';

    var run = function (label, promise) {
      b.disabled = true;
      b.textContent = '처리 중…';
      promise.then(function (r) {
        if (r && r.ok === false) {
          toast((r.data && (r.data.message || r.data.hint)) || '처리하지 못했어요');
          b.disabled = false;
          b.textContent = label;
          return;
        }
        toast(label + ' 완료');
        st.admin.at = 0;
        loadAdmin(true);
      }).catch(function () {
        toast('인터넷 연결을 확인해 주세요');
        b.disabled = false;
        b.textContent = label;
      });
    };

    if (act === 'approve') return run('승인', rpc('admin_set_member_status', { target_id: id, new_status: 'approved' }));
    if (act === 'reject') {
      if (!confirm(who + ' 님의 가입을 거절할까요?')) return;
      return run('거절', rpc('admin_set_member_status', { target_id: id, new_status: 'rejected', note: '사장님 거절' }));
    }
    if (act === 'suspend') {
      if (!confirm(who + ' 님의 이용을 정지할까요?')) return;
      return run('정지', rpc('admin_set_member_status', { target_id: id, new_status: 'suspended', note: '사장님 정지' }));
    }
    if (act === 'makeadmin') {
      if (!confirm(who + ' 님에게 사장님 권한(승인 관리)을 줄까요?')) return;
      return run('권한 주기', rpc('admin_set_member_role', { target_id: id, new_role: 'admin' }));
    }
    if (act === 'unadmin') {
      if (!confirm(who + ' 님의 사장님 권한을 뺄까요?')) return;
      return run('권한 빼기', rpc('admin_set_member_role', { target_id: id, new_role: 'member' }));
    }
  }

  function refreshAdminBadge() {
    if (!st.profile || st.profile.role !== 'admin') return;
    token().then(function (tk) {
      if (!tk) return;
      return sbFetch('/rest/v1/profiles?select=id&status=eq.pending', { token: tk }).then(function (r) {
        if (!r.ok || !Array.isArray(r.data)) return;
        var n = r.data.length;
        var btn = document.querySelector('#tabbar [data-tab="admin"]');
        if (btn) btn.innerHTML = '<span class="ti">🔑</span>사장님' + (n ? ' <span class="bc-badge wait">' + n + '</span>' : '');
      });
    }).catch(function () {});
  }

  /* ── 로그인 화면 만들기 ──────────────────────────────────────────────── */
  function buildGate() {
    if ($('bcGate')) return;
    var el = document.createElement('div');
    el.id = 'bcGate';
    el.className = 'bc-gate';
    el.hidden = true;
    el.innerHTML =
      '<div class="bc-gate-inner">' +
      '<div class="bc-brand"><div class="bc-brand-mark"><span>빵</span></div>' +
      '<div class="bc-brand-text"><b>빵 입고 검수</b><small>빵집오빠 남한산성입구역점</small></div></div>' +

      /* 확인 중 */
      '<div class="bc-card bc-panel" data-panel="loading" hidden>' +
      '<div class="bc-status"><div class="bc-status-ico">🍞</div>' +
      '<h2>잠시만요</h2><p class="bc-lead">회원 정보를 확인하고 있어요…</p></div></div>' +

      /* 로그인 */
      '<div class="bc-card bc-panel" data-panel="login" hidden>' +
      '<h2>로그인</h2><p class="bc-lead">승인된 회원만 사용할 수 있어요.</p>' +
      '<form id="bcLoginForm" novalidate>' +
      '<div class="bc-field"><label class="bc-label" for="bcLoginEmail">이메일</label>' +
      '<input class="bc-input" id="bcLoginEmail" type="email" inputmode="email" autocomplete="username" placeholder="example@naver.com"></div>' +
      '<div class="bc-field"><label class="bc-label" for="bcLoginPw">비밀번호</label>' +
      '<input class="bc-input" id="bcLoginPw" type="password" autocomplete="current-password" placeholder="비밀번호"></div>' +
      '<div class="bc-err" id="bcLoginErr" hidden></div>' +
      '<div class="bc-actions"><button class="bc-btn bc-btn-primary" id="bcLoginBtn" type="submit">로그인</button></div>' +
      '</form>' +
      '<div class="bc-linkrow"><button class="bc-link" type="button" data-go="signup">회원가입 · 승인 신청</button>' +
      '<button class="bc-link gray" type="button" id="bcForgot">비밀번호 찾기</button></div>' +
      '</div>' +

      /* 가입 */
      '<div class="bc-card bc-panel" data-panel="signup" hidden>' +
      '<h2>회원가입 · 승인 신청</h2>' +
      '<p class="bc-lead">가입하면 <b>사장님 승인</b> 뒤에 쓸 수 있어요. 보통 하루 안에 승인됩니다.</p>' +
      '<form id="bcSignupForm" novalidate>' +
      '<div class="bc-field"><label class="bc-label" for="bcSuEmail">이메일 <em>*</em></label>' +
      '<input class="bc-input" id="bcSuEmail" type="email" inputmode="email" autocomplete="username" placeholder="example@naver.com"></div>' +
      '<div class="bc-row2">' +
      '<div class="bc-field"><label class="bc-label" for="bcSuPw">비밀번호 <em>*</em></label>' +
      '<input class="bc-input" id="bcSuPw" type="password" autocomplete="new-password" placeholder="8자 이상"></div>' +
      '<div class="bc-field"><label class="bc-label" for="bcSuPw2">비밀번호 확인 <em>*</em></label>' +
      '<input class="bc-input" id="bcSuPw2" type="password" autocomplete="new-password" placeholder="한 번 더"></div>' +
      '</div>' +
      '<div class="bc-row2">' +
      '<div class="bc-field"><label class="bc-label" for="bcSuNick">닉네임 <em>*</em></label>' +
      '<input class="bc-input" id="bcSuNick" autocomplete="nickname" placeholder="예: 우석"></div>' +
      '<div class="bc-field"><label class="bc-label" for="bcSuName">이름 <em>*</em></label>' +
      '<input class="bc-input" id="bcSuName" autocomplete="name" placeholder="예: 김우석"></div>' +
      '</div>' +
      '<div class="bc-field"><label class="bc-label" for="bcSuBranch">지점명 <em>*</em></label>' +
      '<input class="bc-input" id="bcSuBranch" autocomplete="organization" placeholder="예: 남한산성입구역점"></div>' +
      '<div class="bc-field"><label class="bc-label" for="bcSuPhone">연락처 <em>*</em></label>' +
      '<input class="bc-input" id="bcSuPhone" type="tel" inputmode="tel" autocomplete="tel" placeholder="010-0000-0000"></div>' +
      '<label class="bc-check"><input type="checkbox" id="bcSuAgree">' +
      '<span><b>개인정보 수집·이용에 동의합니다.</b><br>이름·연락처·이메일을 회원 승인과 안내를 위해서만 씁니다. 승인되지 않으면 지체 없이 지웁니다.</span></label>' +
      '<div class="bc-err" id="bcSignupErr" hidden></div>' +
      '<div class="bc-actions"><button class="bc-btn bc-btn-primary" id="bcSuBtn" type="submit">가입 신청</button></div>' +
      '</form>' +
      '<div class="bc-linkrow"><button class="bc-link gray" type="button" data-go="login">이미 가입했어요 · 로그인</button></div>' +
      '</div>' +

      /* 상태 */
      '<div class="bc-card bc-panel" data-panel="status" hidden>' +
      '<div class="bc-status"><div class="bc-status-ico" id="bcStIco">⏳</div>' +
      '<h2 id="bcStTitle">승인을 기다리고 있어요</h2><p class="bc-lead" id="bcStDesc"></p></div>' +
      '<div class="bc-info" id="bcStInfo" hidden></div>' +
      '<div class="bc-actions">' +
      '<button class="bc-btn bc-btn-primary" id="bcStMain" type="button">승인 확인</button>' +
      '<button class="bc-btn bc-btn-ghost" id="bcStSecond" type="button" hidden>다시 시도</button>' +
      '<button class="bc-btn bc-btn-gray sm" id="bcLogout1" type="button">로그아웃</button>' +
      '</div></div>' +

      '<p class="bc-foot">빵집오빠 남한산성입구역점 · 입고 검수 앱<br>가입·승인 문의는 사장님께 말씀해 주세요.</p>' +
      '</div>';

    document.body.appendChild(el);

    /* 이벤트 */
    $('bcLoginForm').addEventListener('submit', doLogin);
    $('bcSignupForm').addEventListener('submit', doSignup);
    $('bcForgot').addEventListener('click', doForgot);
    $('bcLogout1').addEventListener('click', doLogout);
    $('bcStMain').addEventListener('click', function () { if (st.mainFn) st.mainFn(); });
    $('bcStSecond').addEventListener('click', function () { if (st.secondFn) st.secondFn(); });
    el.addEventListener('click', function (e) {
      var b = e.target.closest('[data-go]');
      if (!b) return;
      setErr('bcLoginErr', '');
      setErr('bcSignupErr', '');
      showPanel(b.getAttribute('data-go'));
    });

    /* 승인 대기 중에는 앱으로 돌아왔을 때 한 번 확인 */
    document.addEventListener('visibilitychange', function () {
      if (document.hidden || !st.session) return;
      if (st.panel === 'status' && st.session) refreshProfile();
      if (st.offline && st.session && st.profile) refreshProfile();
    });
  }

  /* ── 시작 ────────────────────────────────────────────────────────────── */
  function boot() {
    if (!ENABLED || st.started) return;
    st.started = true;
    try {
      if (window.S && window.S.settings && typeof window.S.settings.useOwnKey === 'undefined') {
        window.S.settings.useOwnKey = false;
      }
    } catch (e) {}

    buildGate();
    st.session = lsGet(SESSION_KEY);
    if (!st.session || !st.session.access_token) {
      st.session = null;
      lockUI();
      showPanel('login');
      return;
    }
    lockUI();
    showPanel('loading');
    refreshProfile();
  }

  /* 설정 화면에 ‘회원 인증’ 표시가 덮이도록 paintApi 를 감싼다 */
  function wrapPaintApi() {
    if (typeof window.paintApi !== 'function' || window.paintApi._bcWrapped) return;
    var orig = window.paintApi;
    var wrapped = function () {
      orig.apply(this, arguments);
      if (proxyEnabled()) {
        var ico = $('apiStatusIcon'), title = $('apiStatusTitle'), sub = $('apiStatusSub');
        if (ico) ico.textContent = '✅';
        if (title) title.textContent = '회원 인증으로 AI 사용';
        if (sub) sub.textContent = usageText() + ' · 따로 키를 넣지 않아도 됩니다';
        var t = $('homeApiText');
        if (t) t.textContent = '회원 인증으로 AI를 씁니다. 사진을 올리면 품목과 박스 수를 자동으로 읽어요. 오늘 ' + usageText().replace('오늘 AI ', '') + '.';
      }
      var p = st.profile;
      if (p && p.status === 'approved' && p.branch_name) {
        var s = $('barSub');
        if (s) s.textContent = p.branch_name + (typeof window.todayISO === 'function' ? ' · ' + window.fmtDate(window.todayISO()) : '');
      }
    };
    wrapped._bcWrapped = true;
    window.paintApi = wrapped;
  }

  /* 연결 확인 버튼: 회원 인증이면 키 없이도 연결된 상태로 안내 */
  function wrapTestConnection() {
    if (typeof window.testConnection !== 'function' || window.testConnection._bcWrapped) return;
    var orig = window.testConnection;
    var wrapped = function () {
      if (proxyEnabled()) {
        var out = $('testOut');
        if (out) {
          out.hidden = false;
          out.className = 'testout good';
          out.textContent = '회원 인증으로 연결돼 있어요 ✓ (' + usageText() + ') 키를 넣지 않아도 AI를 씁니다.';
        }
        return;
      }
      return orig.apply(this, arguments);
    };
    wrapped._bcWrapped = true;
    window.testConnection = wrapped;
  }

  /* 사장님 화면 렌더 (index.html setView 에서 호출) */
  function renderAdminPublic() { renderAdmin(); }

  /* 디자인 미리보기용 (설정 없이 화면만 볼 때) */
  function preview(panel) {
    ENABLED = true;
    buildGate();
    lockUI();
    document.body.classList.add('bc-auth');
    if (!panel || panel === 'login') { showPanel('login'); return; }
    if (panel === 'signup') { showPanel('signup'); return; }
    if (panel === 'pending') {
      applyProfile({
        id: 'preview', email: 'wooseok@example.com', nickname: '우석', name: '장우석',
        branch_name: '남한산성입구역점', phone: '010-0000-0000', role: 'member',
        status: 'pending', plan: 'free', payment_status: 'none', created_at: new Date().toISOString()
      });
      return;
    }
    if (panel === 'rejected') {
      applyProfile({
        id: 'preview', email: 'wooseok@example.com', nickname: '우석', name: '장우석',
        branch_name: '남한산성입구역점', phone: '010-0000-0000', role: 'member',
        status: 'rejected', plan: 'free', payment_status: 'none', created_at: new Date().toISOString()
      });
    }
  }

  function previewAdmin() {
    st.profile = { id: 'preview-admin', nickname: '우석', name: '장우석', branch_name: '남한산성입구역점', role: 'admin', status: 'approved' };
    unlockUI();
    buildAdminView();
    addAdminTab();
    st.admin.rows = [
      { id: 'u1', nickname: '민지', name: '김민지', branch_name: '광주신현점', phone: '010-1111-2222', email: 'minji@example.com', role: 'member', status: 'pending', plan: 'free', payment_status: 'none', daily_usage_count: 0, usage_total: 0, created_at: new Date(Date.now() - 3600e3).toISOString() },
      { id: 'u2', nickname: '우석', name: '장우석', branch_name: '남한산성입구역점', phone: '010-8436-0002', email: 'wooseok@example.com', role: 'admin', status: 'approved', plan: 'owner', payment_status: 'none', daily_usage_count: 3, usage_total: 41, last_used_at: new Date(Date.now() - 600e3).toISOString(), approved_at: new Date(Date.now() - 86400e3).toISOString(), created_at: new Date(Date.now() - 86400e3).toISOString() },
      { id: 'u3', nickname: '수진', name: '박수진', branch_name: '분당점', phone: '010-3333-4444', email: 'sujin@example.com', role: 'member', status: 'approved', plan: 'basic', payment_status: 'active', daily_usage_count: 7, usage_total: 120, last_used_at: new Date(Date.now() - 7200e3).toISOString(), approved_at: new Date(Date.now() - 5 * 86400e3).toISOString(), created_at: new Date(Date.now() - 6 * 86400e3).toISOString() }
    ];
    st.admin.at = Date.now();
    st.admin.notes = [
      { id: 1, kind: 'signup', title: '가입 신청: 민지 (김민지)', sent: false, error: '카카오 설정 없음', created_at: new Date(Date.now() - 3600e3).toISOString() }
    ];
    st.admin.filter = 'pending';
    renderAdminList();
    renderAdminNotes();
    refreshAdminBadge();
    renderAccountCard();
    return 'view-admin';
  }

  /* ── 바깥으로 내보내는 것 ────────────────────────────────────────────── */
  window.BCAuth = {
    enabled: ENABLED,
    boot: boot,
    proxyEnabled: proxyEnabled,
    askJSON: proxyAskJSON,
    logout: doLogout,
    renderAdmin: renderAdminPublic,
    me: function () { return st.profile; },
    state: st,
    preview: preview,
    previewAdmin: previewAdmin,
    _wrap: function () { wrapPaintApi(); wrapTestConnection(); }
  };

  /* paintApi/testConnection 감싸기는 앱 스크립트가 준비된 뒤에 */
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(window.BCAuth._wrap, 0);
  } else {
    document.addEventListener('DOMContentLoaded', function () { window.BCAuth._wrap(); });
  }
})();
