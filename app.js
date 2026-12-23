/* app.js — 주행 기록 화면과 기록 흐름 */
(() => {
  'use strict';
  const VERSION = '0.1.0';
  const $ = id => document.getElementById(id);

  const SET_KEY = 'tl.settings', BASE_KEY = 'tl.baseline';
  const DEF_SET = { width: 30, minLapSec: 10, minSpeed: 2, maxAcc: 30 };
  const GPS_COLS = 9, MOT_COLS = 12;
  const GAP_MS = { gps: 3000, motion: 500 };      // 이보다 오래 샘플이 없으면 "끊긴 구간"
  const FLUSH_MS = 1000;
  const HOLD_MS = 1500;

  // ---------- 작은 도구 ----------
  const pad = n => String(n).padStart(2, '0');
  function sessionId(d) {
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  }
  function fmtClock(ms) {
    const s = Math.floor(ms / 1000);
    return pad(Math.floor(s / 3600)) + ':' + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60);
  }
  const nz = v => (v == null || typeof v !== 'number' || !isFinite(v) ? NaN : v);

  // 고정 열 수의 Float64 버퍼. 값 없음은 NaN.
  class Buf {
    constructor(cols) { this.cols = cols; this.a = new Float64Array(cols * 2048); this.n = 0; }
    row() {
      if ((this.n + 1) * this.cols > this.a.length) { const b = new Float64Array(this.a.length * 2); b.set(this.a); this.a = b; }
      return this.n++ * this.cols;
    }
    take() { const o = this.a.slice(0, this.n * this.cols); this.n = 0; return o; }
  }

  // ---------- 설정 ----------
  function loadSettings() {
    try { return Object.assign({}, DEF_SET, JSON.parse(localStorage.getItem(SET_KEY) || '{}')); } catch (e) { return Object.assign({}, DEF_SET); }
  }
  let settings = loadSettings();
  function bindSettings() {
    const map = { setWidth: 'width', setMinLap: 'minLapSec', setMinSpeed: 'minSpeed', setMaxAcc: 'maxAcc' };
    for (const [id, key] of Object.entries(map)) {
      const el = $(id);
      el.value = settings[key];
      el.addEventListener('change', () => {
        const v = parseFloat(el.value);
        if (isFinite(v) && v >= parseFloat(el.min) && v <= parseFloat(el.max)) settings[key] = v; else el.value = settings[key];
        try { localStorage.setItem(SET_KEY, JSON.stringify(settings)); } catch (e) { /* 저장 불가여도 이번 실행엔 적용 */ }
      });
    }
  }

  // ---------- 경고 ----------
  const warns = new Map();   // key -> {text, amber}
  function warn(key, text, amber) { warns.set(key, { text, amber: !!amber }); drawWarns(); }
  function unwarn(key) { if (warns.delete(key)) drawWarns(); }
  function drawWarns() {
    const ul = $('warnings');
    ul.textContent = '';
    for (const w of warns.values()) { const li = document.createElement('li'); li.textContent = w.text; if (w.amber) li.className = 'amber'; ul.appendChild(li); }
  }
  function say(text) { $('msg').textContent = text || ''; }

  // ---------- 기록 상태 ----------
  let S = null;            // 진행 중(또는 방금 끝난) 세션
  let pending = [];        // 아직 DB에 못 쓴 덩어리(저장 실패 시 다시 시도)
  let flushChain = Promise.resolve();
  let timers = [];

  function addEvent(type, extra) {
    if (!S) return;
    const tr = performance.now();
    S.meta.events.push(Object.assign({ type, perf_ms: +tr.toFixed(3), epoch_ms: Math.round(performance.timeOrigin + tr) }, extra || {}));
  }
  function gapCheck(stream, last, now) {
    if (last != null && now - last > GAP_MS[stream]) {
      S.meta.events.push({ type: 'gap', stream, start_perf_ms: +last.toFixed(3), end_perf_ms: +now.toFixed(3), duration_ms: Math.round(now - last),
        start_epoch_ms: Math.round(performance.timeOrigin + last), end_epoch_ms: Math.round(performance.timeOrigin + now) });
    }
  }

  function deviceInfo() {
    const ua = navigator.userAgent;
    const m = /OS (\d+)[_.](\d+)(?:[_.](\d+))?/.exec(ua);
    return {
      user_agent: ua, platform: navigator.platform || null,
      ios_version_guess: m ? m[1] + '.' + m[2] + (m[3] ? '.' + m[3] : '') : null,
      screen_css_px: [screen.width, screen.height], device_pixel_ratio: window.devicePixelRatio,
      language: navigator.language, hardware_concurrency: navigator.hardwareConcurrency || null,
      standalone: !!(navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches)),
      secure_context: window.isSecureContext,
    };
  }

  // ---------- 시작 ----------
  async function startRecording() {
    if (S && S.rec) return;
    say(''); unwarn('perm');

    // 1) 동작 센서 권한. 사용자가 누른 직후 첫 await 여야 한다(iOS 규칙).
    let motionPerm = 'not_required';
    if (typeof DeviceMotionEvent === 'undefined') motionPerm = 'unsupported';
    else if (typeof DeviceMotionEvent.requestPermission === 'function') {
      try { motionPerm = await DeviceMotionEvent.requestPermission(); } catch (e) { motionPerm = 'error:' + (e && e.name); }
      if (motionPerm !== 'granted') {
        warn('perm', '동작 센서 권한이 거부되었습니다. 설정 앱 → Safari → "동작 및 방향 접근"을 켜고, 이 페이지를 완전히 닫았다가 다시 열어 "허용"을 누르세요. (홈 화면 앱이면 앱을 지웠다 다시 추가해야 할 수 있습니다.)');
        return;
      }
    }
    if (!('geolocation' in navigator)) { warn('perm', '이 브라우저는 위치(GPS)를 지원하지 않습니다.'); return; }
    if (motionPerm === 'unsupported') warn('motion', '이 기기는 동작 센서를 지원하지 않습니다. GPS만 기록됩니다.', true);

    const now = new Date();
    const perf0 = performance.now();
    const meta = {
      id: sessionId(now), app_version: VERSION, status: 'recording',
      start_iso: now.toISOString(), start_epoch_ms: now.getTime(), tz_offset_min: now.getTimezoneOffset() * -1,
      time_origin_ms: performance.timeOrigin, start_perf_ms: +perf0.toFixed(3),
      device: deviceInfo(), motion_permission: motionPerm,
      settings: Object.assign({}, settings), gap_thresholds_ms: GAP_MS,
      baseline: loadBaseline(), gate: null, laps: [], events: [], counts: { gps: 0, motion: 0 },
      end_iso: null, end_epoch_ms: null, wake_lock: null,
      notes: {
        time_bases: 't_recv_perf_ms=performance.now() 받은 시각(앱 시작 기준 ms), t_recv_epoch_ms=time_origin_ms+t_recv_perf_ms, t_gps_epoch_ms=GPS 위치의 timestamp, t_event_ms=devicemotion 이벤트의 timeStamp(보통 performance.now와 같은 기준). 두 기록을 맞출 때는 t_recv_*를 같은 시계로 쓰고, 지연은 t_gps와 t_recv 차이로 확인.',
        motion_axes: 'ax/ay/az_incl_g = accelerationIncludingGravity(m/s^2), ax/ay/az = acceleration(중력 제외, 기기가 주지 않으면 빈칸), gyro_alpha/beta/gamma = rotationRate(deg/s; iOS는 alpha=z축, beta=x축, gamma=y축). 기기 좌표: x=화면 오른쪽, y=화면 위쪽, z=화면 밖. 차량 좌표 변환은 앱이 하지 않음.',
        gaps: '끊긴 구간은 events의 type=gap 과 CSV의 gap_before_ms 열에 표시. 빈 곳을 채우지 않았다.',
      },
    };
    S = {
      rec: true, id: meta.id, meta, gps: new Buf(GPS_COLS), mot: new Buf(MOT_COLS), seq: { gps: 0, motion: 0 },
      counts: { gps: 0, motion: 0 }, stored: { gps: 0, motion: 0 }, perf0,
      lastGps: null, lastMot: null, lastFix: null, gpsTimes: [], motCountWin: 0, motWinStart: perf0, motHz: 0,
      wake: null, tracker: Lap.createTracker({ width: settings.width, minLapMs: settings.minLapSec * 1000, minSpeed: settings.minSpeed, maxAcc: settings.maxAcc }),
      lapStartPerf: null, lastSaveOk: null, lastFlushMs: 0, maxFlushMs: 0, aborted: false,
    };
    pending = [];
    if (S.meta.baseline) S.meta.baseline_age_s = Math.round((now.getTime() - S.meta.baseline.epoch_ms) / 1000);

    window.addEventListener('devicemotion', onMotion);
    S.watchId = navigator.geolocation.watchPosition(onGps, onGpsError, { enableHighAccuracy: true, maximumAge: 0, timeout: 60000 });
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    timers.push(setInterval(() => flush(), FLUSH_MS));
    timers.push(setInterval(tick, 200));
    timers.push(setInterval(wakeWatch, 3000));
    requestWake();
    await flush();     // 시작 직후 한 번 써서 세션이 목록에 보이게
    renderAll();
    refreshSessions();
  }

  // ---------- 센서 콜백 ----------
  function onMotion(e) {
    if (!S || !S.rec) return;
    const tr = performance.now();
    gapCheck('motion', S.lastMot, tr);
    S.lastMot = tr;
    const a = e.accelerationIncludingGravity, l = e.acceleration, r = e.rotationRate;
    const b = S.mot, o = b.row(), A = b.a;
    A[o] = tr; A[o + 1] = nz(e.timeStamp);
    A[o + 2] = a ? nz(a.x) : NaN; A[o + 3] = a ? nz(a.y) : NaN; A[o + 4] = a ? nz(a.z) : NaN;
    A[o + 5] = l ? nz(l.x) : NaN; A[o + 6] = l ? nz(l.y) : NaN; A[o + 7] = l ? nz(l.z) : NaN;
    A[o + 8] = r ? nz(r.alpha) : NaN; A[o + 9] = r ? nz(r.beta) : NaN; A[o + 10] = r ? nz(r.gamma) : NaN;
    A[o + 11] = nz(e.interval);
    S.counts.motion++; S.motCountWin++;
  }

  function onGps(pos) {
    if (!S || !S.rec) return;
    const tr = performance.now();
    gapCheck('gps', S.lastGps, tr);
    S.lastGps = tr;
    const c = pos.coords;
    const b = S.gps, o = b.row(), A = b.a;
    A[o] = tr; A[o + 1] = nz(pos.timestamp); A[o + 2] = nz(c.latitude); A[o + 3] = nz(c.longitude); A[o + 4] = nz(c.accuracy);
    A[o + 5] = nz(c.speed); A[o + 6] = nz(c.heading); A[o + 7] = nz(c.altitude); A[o + 8] = nz(c.altitudeAccuracy);
    S.counts.gps++;
    S.gpsTimes.push(tr); if (S.gpsTimes.length > 8) S.gpsTimes.shift();
    const fix = { t: pos.timestamp, lat: c.latitude, lon: c.longitude, acc: c.accuracy, speed: c.speed, heading: c.heading, tr };
    S.lastFix = fix;
    unwarn('gpserr'); unwarn('gps');
    const ev = S.tracker.push(fix);
    applyTrackerEvent(ev, fix);
  }

  function onGpsError(err) {
    if (!S) return;
    addEvent('gps_error', { code: err.code, message: err.message });
    if (err.code === 1) {
      if (S.counts.gps === 0 && S.rec) {
        abortStart('위치 권한이 거부되었습니다. 설정 앱 → 개인정보 보호 및 보안 → 위치 서비스를 켜고, Safari 웹사이트(홈 화면 앱이면 그 앱)를 "앱을 사용하는 동안"과 "정확한 위치"로 바꾼 뒤 다시 시작하세요.');
      } else warn('gpserr', '위치 권한이 꺼졌습니다. 설정에서 다시 허용하세요.');
    } else if (err.code === 2) warn('gpserr', 'GPS 위치를 얻지 못합니다. 하늘이 보이는 곳인지 확인하세요.', true);
    else warn('gpserr', 'GPS 응답이 늦습니다. 신호를 기다리는 중…', true);
  }

  async function abortStart(text) {
    const id = S.id;
    S.rec = false; S.aborted = true;
    stopSensors();
    unwarn('wake'); unwarn('motion'); unwarn('gps');
    pending = [];
    await flushChain.catch(() => {});
    try { await Store.deleteSession(id); } catch (e) { /* 없으면 그만 */ }
    S = null;
    warn('perm', text);
    renderAll(); refreshSessions();
  }

  // ---------- 화면 꺼짐 방지 ----------
  async function requestWake() {
    if (!S || !S.rec) return;
    if (!('wakeLock' in navigator) || !navigator.wakeLock.request) {
      S.meta.wake_lock = 'unsupported';
      warn('wake', '이 기기는 화면 꺼짐 방지를 지원하지 않습니다. 설정 → 디스플레이 및 밝기 → 자동 잠금을 "안 함"으로 바꾸세요.');
      return;
    }
    if (document.visibilityState !== 'visible' || S.wakeBusy) return;
    S.wakeBusy = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      S.wake = lock; S.meta.wake_lock = 'granted';
      lock.addEventListener('release', () => {
        if (S && S.wake === lock) S.wake = null;
        if (S && S.rec) { addEvent('wakelock_released'); warn('wake', '화면 꺼짐 방지가 풀렸습니다. 화면이 꺼질 수 있습니다. 화면을 켜 두세요.'); drawChips(); }
      });
      unwarn('wake');
    } catch (e) {
      S.meta.wake_lock = 'error:' + (e && e.name);
      warn('wake', '화면 꺼짐 방지를 걸지 못했습니다(' + (e && e.name) + '). 설정 → 디스플레이 및 밝기 → 자동 잠금을 "안 함"으로 바꾸세요.');
    } finally { if (S) S.wakeBusy = false; }
  }
  function wakeWatch() { if (S && S.rec && !S.wake && document.visibilityState === 'visible') requestWake(); }

  function onVisibility() {
    if (!S || !S.rec) return;
    if (document.visibilityState === 'hidden') { addEvent('page_hidden'); flush(); }
    else { addEvent('page_visible'); requestWake(); }
  }
  function onPageHide() { if (S && S.rec) { addEvent('pagehide'); flush(); } }

  // ---------- 저장(약 1초마다) ----------
  function flush() {
    flushChain = flushChain.then(doFlush).catch(() => {});
    return flushChain;
  }
  async function doFlush() {
    const s = S;
    if (!s) return;
    const g = s.gps.take(), m = s.mot.take();
    if (g.length) pending.push({ sid: s.id, kind: 'gps', seq: s.seq.gps++, data: g });
    if (m.length) pending.push({ sid: s.id, kind: 'motion', seq: s.seq.motion++, data: m });
    const meta = s.meta, st = s.tracker.state();
    let g2 = s.stored.gps, m2 = s.stored.motion;
    for (const c of pending) { if (c.kind === 'gps') g2 += c.data.length / GPS_COLS; else m2 += c.data.length / MOT_COLS; }
    meta.counts = { gps: g2, motion: m2 };
    meta.laps = st.laps;
    meta.gate = st.gate ? { no: st.gate.no, lat_deg: st.gate.lat, lon_deg: st.gate.lon, acc_m: st.gate.acc, set_gps_epoch_ms: st.gate.t, bearing_deg: st.gate.bearing_deg, width_m: s.tracker.config.width } : null;
    if (meta.gate) meta.gate_history = (meta.gate_history || []).filter(x => x.no !== meta.gate.no).concat([meta.gate]);
    meta.last_saved_epoch_ms = Date.now();
    meta.tracker_stats = st.stats;
    const t0 = performance.now();
    try {
      await Store.save(meta, pending);
      s.stored = { gps: g2, motion: m2 };
      pending = [];
      s.lastSaveOk = performance.now();
      s.lastFlushMs = s.lastSaveOk - t0; s.maxFlushMs = Math.max(s.maxFlushMs, s.lastFlushMs);
      unwarn('save');
    } catch (e) {
      warn('save', '저장 실패: ' + (e && e.message || e) + ' — 저장 공간을 확인하세요. 기록은 메모리에 남아 다시 시도합니다.');
    }
  }

  // ---------- 정지 ----------
  function stopSensors() {
    window.removeEventListener('devicemotion', onMotion);
    if (S && S.watchId != null) navigator.geolocation.clearWatch(S.watchId);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
    timers.forEach(clearInterval); timers = [];
    if (S && S.wake) { try { S.wake.release(); } catch (e) { /* 이미 풀림 */ } S.wake = null; }
  }
  async function stopRecording() {
    if (!S || !S.rec) return;
    S.rec = false;
    stopSensors();
    const end = new Date();
    S.meta.status = 'stopped'; S.meta.end_iso = end.toISOString(); S.meta.end_epoch_ms = end.getTime();
    S.meta.duration_s = +((performance.now() - S.perf0) / 1000).toFixed(3);
    S.meta.motion_hz_mean = S.meta.duration_s > 0 ? +(S.counts.motion / S.meta.duration_s).toFixed(2) : null;
    S.meta.gps_hz_mean = S.meta.duration_s > 0 ? +(S.counts.gps / S.meta.duration_s).toFixed(3) : null;
    unwarn('motion'); unwarn('gps'); unwarn('wake');
    await flush();
    if (pending.length) { await flush(); }
    say(pending.length ? '저장에 실패한 구간이 있습니다. 앱을 닫지 마세요.' : '저장했습니다. 아래 "저장된 기록"에서 내보내세요.');
    renderAll();
    refreshSessions();
  }

  // ---------- 결승선 ----------
  function setGate() {
    if (!S || !S.rec) return;
    const f = S.lastFix;
    if (!f) { say('아직 GPS 위치를 못 받았습니다. 잠시 기다린 뒤 다시 누르세요.'); return; }
    if (f.acc > S.tracker.config.maxAcc) { say('GPS 정확도가 ' + Math.round(f.acc) + ' m라 결승선으로 쓰기엔 나쁩니다. 신호가 좋아지면 다시 누르세요.'); return; }
    S.tracker.setGate(f.lat, f.lon, f.acc, f.t, { t: f.t, lat: f.lat, lon: f.lon, acc: f.acc });
    S.lapStartPerf = null;
    addEvent('gate_set', { lat_deg: f.lat, lon_deg: f.lon, acc_m: f.acc });
    say('결승선을 정했습니다. 진행 방향은 처음 지나갈 때의 이동 방향으로 정해집니다.');
    flush();
    renderAll();
  }

  // 랩 이벤트 → 화면 시계 맞추기 (GPS 시각과 받은 시각의 차이로 통과 시각을 받은 시계로 환산)
  function applyTrackerEvent(ev, fix) {
    if (!ev || ev.type === 'ignored') return;
    const tCross = ev.type === 'lap' ? ev.lap.t_end : ev.t;
    S.lapStartPerf = fix.tr - (fix.t - tCross);
    if (ev.type === 'lap') say('랩 ' + ev.lap.n + ': ' + Lap.formatLap(ev.lap.ms) + (ev.lap.suspect ? ' (끊긴 구간 포함 — 믿지 마세요)' : ''));
    else say('결승선 첫 통과. 기록을 시작합니다.');
    flush();
  }

  // ---------- 기준 자세(3초 정지) ----------
  function loadBaseline() { try { return JSON.parse(localStorage.getItem(BASE_KEY) || 'null'); } catch (e) { return null; } }
  async function recordBaseline() {
    if (S && S.rec) { say('기록 중에는 못 합니다. 정지한 뒤 하세요.'); return; }
    let perm = 'not_required';
    if (typeof DeviceMotionEvent === 'undefined') { say('이 기기는 동작 센서를 지원하지 않습니다.'); return; }
    if (typeof DeviceMotionEvent.requestPermission === 'function') {
      try { perm = await DeviceMotionEvent.requestPermission(); } catch (e) { perm = 'error'; }
      if (perm !== 'granted') { warn('perm', '동작 센서 권한이 거부되었습니다. 설정 앱 → Safari → "동작 및 방향 접근"을 켜세요.'); return; }
    }
    $('btnBase').disabled = true; $('btnStart').disabled = true;
    const rows = [];
    const h = e => { const a = e.accelerationIncludingGravity, r = e.rotationRate; if (a && a.x != null) rows.push([a.x, a.y, a.z, r ? r.alpha : null, r ? r.beta : null, r ? r.gamma : null]); };
    window.addEventListener('devicemotion', h);
    const t0 = performance.now();
    await new Promise(res => {
      const iv = setInterval(() => {
        const left = 3000 - (performance.now() - t0);
        say('차를 움직이지 말고 가만히… ' + Math.max(0, left / 1000).toFixed(1) + '초');
        if (left <= 0) { clearInterval(iv); res(); }
      }, 100);
    });
    window.removeEventListener('devicemotion', h);
    $('btnBase').disabled = false; $('btnStart').disabled = false;
    if (rows.length < 20) { say('센서 값이 거의 안 들어왔습니다(' + rows.length + '개). 다시 하세요.'); return; }
    const mean = i => rows.reduce((s, r) => s + (r[i] || 0), 0) / rows.length;
    const std = i => { const m = mean(i); return Math.sqrt(rows.reduce((s, r) => s + ((r[i] || 0) - m) ** 2, 0) / rows.length); };
    const base = {
      epoch_ms: Date.now(), iso: new Date().toISOString(), n: rows.length, duration_ms: 3000,
      acc_incl_gravity_mean_mps2: { x: mean(0), y: mean(1), z: mean(2) },
      acc_incl_gravity_std_mps2: { x: std(0), y: std(1), z: std(2) },
      gyro_mean_dps: { alpha: mean(3), beta: mean(4), gamma: mean(5) },
      gravity_norm_mps2: Math.hypot(mean(0), mean(1), mean(2)),
    };
    base.stable = Math.max(base.acc_incl_gravity_std_mps2.x, base.acc_incl_gravity_std_mps2.y, base.acc_incl_gravity_std_mps2.z) < 0.15;
    try { localStorage.setItem(BASE_KEY, JSON.stringify(base)); } catch (e) { /* 이번 실행에서만 */ }
    say(base.stable ? '기준 자세를 기록했습니다. 다음 기록 시작 때 함께 저장됩니다.' : '흔들림이 있었습니다(저장은 했지만 "불안정"으로 표시). 가만히 두고 다시 하는 게 좋습니다.');
    renderBaseline();
  }
  function renderBaseline() {
    const b = loadBaseline();
    if (!b) { $('baseText').textContent = '아직 기록 없음'; return; }
    const g = b.acc_incl_gravity_mean_mps2;
    $('baseText').textContent = new Date(b.epoch_ms).toLocaleTimeString('ko-KR') + ' · 표본 ' + b.n + '개 · 중력 x/y/z = '
      + g.x.toFixed(2) + ' / ' + g.y.toFixed(2) + ' / ' + g.z.toFixed(2) + ' m/s² · ' + (b.stable ? '안정' : '흔들림 있음');
  }

  // ---------- 화면 갱신 ----------
  function drawChips() {
    const set = (id, text, cls) => { const el = $(id); el.textContent = text; el.className = 'chip ' + (cls || ''); };
    if (!S || !S.rec) {
      set('chipGps', 'GPS 대기'); set('chipMot', '모션 대기'); set('chipSave', S && S.lastSaveOk ? '저장됨' : '저장 —', S && S.lastSaveOk ? 'ok' : ''); set('chipWake', '화면 —');
      return;
    }
    const now = performance.now();
    const gAge = S.lastGps == null ? Infinity : now - S.lastGps;
    const mAge = S.lastMot == null ? Infinity : now - S.lastMot;
    const acc = S.lastFix ? S.lastFix.acc : null;
    set('chipGps', gAge === Infinity ? 'GPS 찾는 중' : (gAge > GAP_MS.gps ? 'GPS 끊김' : 'GPS ±' + Math.round(acc) + 'm'), gAge === Infinity ? 'warn' : (gAge > GAP_MS.gps ? 'bad' : (acc <= 10 ? 'ok' : 'warn')));
    set('chipMot', mAge === Infinity ? '모션 없음' : (mAge > 1500 ? '모션 끊김' : '모션 ' + S.motHz.toFixed(0) + 'Hz'), mAge === Infinity || mAge > 1500 ? 'bad' : 'ok');
    set('chipSave', S.lastSaveOk && now - S.lastSaveOk < 4000 ? '저장 정상' : '저장 지연', S.lastSaveOk && now - S.lastSaveOk < 4000 ? 'ok' : 'bad');
    set('chipWake', S.wake ? '화면 유지' : '화면 꺼짐!', S.wake ? 'ok' : 'bad');
  }

  function tick() {
    if (!S || !S.rec) return;
    const now = performance.now();
    if (now - S.motWinStart >= 1000) { S.motHz = S.motCountWin / ((now - S.motWinStart) / 1000); S.motCountWin = 0; S.motWinStart = now; }
    if (S.lastGps != null && now - S.lastGps > GAP_MS.gps + 2000) warn('gps', 'GPS 위치가 ' + Math.round((now - S.lastGps) / 1000) + '초째 안 들어옵니다.');
    if (S.lastMot == null && now - S.perf0 > 3000) warn('motion', '동작 센서 값이 들어오지 않습니다. 권한과 기기를 확인하세요.');
    else if (S.lastMot != null && now - S.lastMot > 1500) warn('motion', '동작 센서가 ' + Math.round((now - S.lastMot) / 1000) + '초째 끊겼습니다.');
    else unwarn('motion');
    renderLive();
  }

  function renderLive() {
    drawChips();
    const rec = !!(S && S.rec);
    if (!S) return;
    const now = performance.now();
    const st = S.tracker.state();
    $('sElapsed').textContent = fmtClock(rec ? now - S.perf0 : (S.meta.duration_s || 0) * 1000);
    $('sRows').textContent = (S.stored.gps) + ' / ' + (S.stored.motion);
    const f = S.lastFix;
    $('sSpeed').textContent = rec && S.lastGps != null && now - S.lastGps > GAP_MS.gps ? '—' : f && f.speed != null && f.speed >= 0 ? (f.speed * 3.6).toFixed(0) + ' km/h' : '—';
    $('sAcc').textContent = f ? '±' + Math.round(f.acc) + ' m' : '—';
    $('sMotHz').textContent = rec ? S.motHz.toFixed(1) + ' Hz' : '—';
    const gt = S.gpsTimes;
    $('sGpsHz').textContent = rec && gt.length > 1 ? ((gt.length - 1) / ((gt[gt.length - 1] - gt[0]) / 1000)).toFixed(2) + ' Hz' : '—';
    // 이번 랩 시계
    if (rec && st.gate && st.gate.nx != null && S.lapStartPerf != null) $('lapNow').textContent = Lap.formatLap(now - S.lapStartPerf);
    else $('lapNow').textContent = '--.--';
    $('lapLast').textContent = Lap.formatLap(st.last ? st.last.ms : null);
    $('lapBest').textContent = Lap.formatLap(st.best ? st.best.ms : null);
    const mine = st.gate ? st.laps.filter(l => l.gate_no === st.gate.no).length : 0;
    $('lapCount').textContent = '랩 ' + mine + (st.last ? ' · 지난 ' + st.last.n + '번' : '');
    $('gateState').textContent = !st.gate ? '결승선 없음' : (st.gate.nx == null ? '첫 통과 대기' : '결승선 ' + Math.round(st.gate.bearing_deg) + '° 방향');
  }

  function renderAll() {
    const rec = !!(S && S.rec);
    $('btnStart').hidden = rec; $('holdStop').hidden = !rec;
    $('btnGate').disabled = !rec; $('btnBase').disabled = rec;
    $('lapNowLabel').textContent = '이번 랩';
    renderBaseline();
    renderLive();
  }

  // ---------- 저장된 기록 목록 · 내보내기 ----------
  const prepared = new Map();   // id -> {files:[File]}
  async function refreshSessions() {
    const list = await Store.listSessions();
    const ul = $('sessions');
    ul.textContent = '';
    if (!list.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = '저장된 기록이 없습니다.'; ul.appendChild(li); return; }
    for (const m of list) ul.appendChild(sessionRow(m));
  }
  function sessionRow(m) {
    const li = document.createElement('li');
    const live = S && S.rec && S.id === m.id;
    const t = document.createElement('div'); t.className = 't'; t.textContent = m.id;
    if (live) { const b = document.createElement('span'); b.className = 'badge'; b.textContent = '기록 중'; t.appendChild(b); }
    else if (m.status === 'recording') { const b = document.createElement('span'); b.className = 'badge'; b.textContent = '중간에 끊김'; t.appendChild(b); }
    const laps = (m.laps || []).filter(l => !m.gate || l.gate_no === m.gate.no);
    const d = document.createElement('div'); d.className = 'd';
    d.textContent = 'GPS ' + (m.counts ? m.counts.gps : 0) + '행 · 모션 ' + (m.counts ? m.counts.motion : 0) + '행 · 랩 ' + laps.length
      + (m.duration_s ? ' · ' + fmtClock(m.duration_s * 1000) : '');
    li.append(t, d);
    const row = document.createElement('div'); row.className = 'row';
    if (!live) {
      const ex = document.createElement('button'); ex.textContent = '내보내기';
      ex.addEventListener('click', () => prepareExport(m.id, li, row));
      const del = document.createElement('button'); del.className = 'del'; del.textContent = '삭제';
      del.addEventListener('click', async () => {
        if (!confirm(m.id + ' 기록을 지울까요? 되돌릴 수 없습니다.')) return;
        await Store.deleteSession(m.id); prepared.delete(m.id); refreshSessions();
      });
      row.append(ex, del);
    }
    li.appendChild(row);
    return li;
  }

  async function prepareExport(id, li, row) {
    row.textContent = '파일 만드는 중…';
    let files;
    try { files = await buildFiles(id); } catch (e) { row.textContent = '내보내기 실패: ' + (e && e.message || e); return; }
    prepared.set(id, files);
    row.textContent = '';
    const total = files.reduce((s, f) => s + f.size, 0);
    const info = document.createElement('div'); info.className = 'd'; info.textContent = files.length + '개 파일 · ' + (total / 1048576).toFixed(1) + ' MB';
    row.parentNode.insertBefore(info, row);
    const sh = document.createElement('button'); sh.textContent = '공유창 열기';
    sh.addEventListener('click', () => shareFiles(id, info));
    const dl = document.createElement('button'); dl.textContent = '다운로드';
    dl.addEventListener('click', () => downloadFiles(files, info));
    row.append(sh, dl);
  }

  async function shareFiles(id, info) {
    const files = prepared.get(id);
    if (!files) return;
    if (navigator.canShare && navigator.canShare({ files })) {
      try { await navigator.share({ files, title: '주행 기록 ' + id }); info.textContent = '공유창을 열었습니다.'; return; }
      catch (e) {
        if (e && e.name === 'AbortError') { info.textContent = '공유를 취소했습니다.'; return; }
        info.textContent = '공유창을 못 열어 다운로드로 대신합니다. (' + (e && e.name) + ')';
      }
    } else info.textContent = '이 브라우저는 파일 공유를 지원하지 않아 다운로드로 대신합니다.';
    await downloadFiles(files, info);
  }
  async function downloadFiles(files, info) {
    for (const f of files) {
      const url = URL.createObjectURL(f);
      const a = document.createElement('a');
      a.href = url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
      await new Promise(r => setTimeout(r, 600));
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
    info.textContent = '다운로드를 요청했습니다(' + files.length + '개). 브라우저의 다운로드 허용을 확인하세요.';
  }

  // ---------- CSV 만들기 ----------
  const rnd = (v, d) => { if (v !== v) return ''; const k = 10 ** d; return String(Math.round(v * k) / k); };

  async function buildFiles(id) {
    const m = await Store.getSession(id);
    if (!m) throw new Error('기록을 찾지 못했습니다');
    const origin = m.time_origin_ms;
    const gpsParts = ['t_recv_perf_ms,t_recv_epoch_ms,t_gps_epoch_ms,lat_deg,lon_deg,acc_m,speed_mps,heading_deg,alt_m,alt_acc_m,gap_before_ms\n'];
    const motParts = ['t_recv_perf_ms,t_recv_epoch_ms,t_event_ms,ax_incl_g_mps2,ay_incl_g_mps2,az_incl_g_mps2,ax_mps2,ay_mps2,az_mps2,gyro_alpha_dps,gyro_beta_dps,gyro_gamma_dps,interval_ms,gap_before_ms\n'];
    let nGps = 0, nMot = 0, prevG = null, prevM = null;
    await Store.eachChunk(id, 'gps', c => {
      const A = c.data, n = A.length / GPS_COLS; let s = '';
      for (let i = 0; i < n; i++) {
        const o = i * GPS_COLS, tr = A[o];
        const gap = prevG != null && tr - prevG > (m.gap_thresholds_ms || GAP_MS).gps ? Math.round(tr - prevG) : '';
        prevG = tr;
        s += rnd(tr, 3) + ',' + rnd(origin + tr, 3) + ',' + rnd(A[o + 1], 0) + ',' + rnd(A[o + 2], 8) + ',' + rnd(A[o + 3], 8) + ',' + rnd(A[o + 4], 2) + ','
          + rnd(A[o + 5], 3) + ',' + rnd(A[o + 6], 2) + ',' + rnd(A[o + 7], 2) + ',' + rnd(A[o + 8], 2) + ',' + gap + '\n';
      }
      nGps += n; gpsParts.push(s);
    });
    await Store.eachChunk(id, 'motion', c => {
      const A = c.data, n = A.length / MOT_COLS; let s = '';
      for (let i = 0; i < n; i++) {
        const o = i * MOT_COLS, tr = A[o];
        const gap = prevM != null && tr - prevM > (m.gap_thresholds_ms || GAP_MS).motion ? Math.round(tr - prevM) : '';
        prevM = tr;
        s += rnd(tr, 3) + ',' + rnd(origin + tr, 3) + ',' + rnd(A[o + 1], 3) + ',' + rnd(A[o + 2], 5) + ',' + rnd(A[o + 3], 5) + ',' + rnd(A[o + 4], 5) + ','
          + rnd(A[o + 5], 5) + ',' + rnd(A[o + 6], 5) + ',' + rnd(A[o + 7], 5) + ',' + rnd(A[o + 8], 4) + ',' + rnd(A[o + 9], 4) + ',' + rnd(A[o + 10], 4) + ','
          + rnd(A[o + 11], 3) + ',' + gap + '\n';
      }
      nMot += n; motParts.push(s);
    });
    // 랩
    const bestByGate = {};
    for (const l of (m.laps || [])) if (!l.suspect && (!bestByGate[l.gate_no] || l.ms < bestByGate[l.gate_no].ms)) bestByGate[l.gate_no] = l;
    let laps = 'gate_no,lap_no,start_gps_epoch_ms,end_gps_epoch_ms,lap_time_s,suspect_gap_inside,is_best\n';
    for (const l of (m.laps || [])) laps += [l.gate_no, l.n, rnd(l.t_start, 3), rnd(l.t_end, 3), rnd(l.ms / 1000, 3), l.suspect ? 1 : 0, bestByGate[l.gate_no] === l ? 1 : 0].join(',') + '\n';

    const out = Object.assign({}, m, {
      exported_iso: new Date().toISOString(), export_rows: { gps: nGps, motion: nMot },
      columns: { gps_csv: gpsParts[0].trim().split(','), motion_csv: motParts[0].trim().split(','), laps_csv: laps.split('\n')[0].split(',') },
    });
    const mk = (suffix, parts, type) => new File(parts, id + suffix, { type });
    return [
      mk('_gps.csv', gpsParts, 'text/csv'),
      mk('_motion.csv', motParts, 'text/csv'),
      mk('_laps.csv', [laps], 'text/csv'),
      mk('_meta.json', [JSON.stringify(out, null, 2)], 'application/json'),
    ];
  }

  // ---------- 이어서: 중간에 끊긴 기록 표시 ----------
  async function markInterrupted() {
    const list = await Store.listSessions();
    for (const m of list) {
      if (m.status === 'recording' && !(S && S.id === m.id)) {
        m.status = 'interrupted';
        m.end_epoch_ms = m.last_saved_epoch_ms || m.end_epoch_ms;
        m.events = (m.events || []).concat([{ type: 'app_closed_while_recording', note: '앱이 꺼지거나 새로고침되어 여기까지만 저장됨' }]);
        await Store.putMeta(m);
      }
    }
  }

  // ---------- 길게 눌러 정지 ----------
  function setupHold() {
    const btn = $('holdStop');
    let timer = null;
    const cancel = () => { clearTimeout(timer); timer = null; btn.classList.remove('holding'); btn.querySelector('.txt').textContent = '정지 — 1.5초 길게 누르기'; };
    btn.addEventListener('pointerdown', e => {
      e.preventDefault();
      try { btn.setPointerCapture(e.pointerId); } catch (err) { /* 지원 안 하면 그냥 진행 */ }
      btn.classList.add('holding'); btn.querySelector('.txt').textContent = '계속 누르세요…';
      timer = setTimeout(() => { cancel(); stopRecording(); }, HOLD_MS);
    });
    ['pointerup', 'pointercancel'].forEach(ev => btn.addEventListener(ev, cancel));
    btn.addEventListener('contextmenu', e => e.preventDefault());
    btn.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && !timer && !e.repeat) { btn.classList.add('holding'); timer = setTimeout(() => { cancel(); stopRecording(); }, HOLD_MS); } });
    btn.addEventListener('keyup', cancel);
  }

  // ---------- 시작 ----------
  function init() {
    $('ver').textContent = 'v' + VERSION;
    bindSettings();
    $('btnStart').addEventListener('click', startRecording);
    $('btnGate').addEventListener('click', setGate);
    $('btnBase').addEventListener('click', recordBaseline);
    setupHold();
    document.addEventListener('contextmenu', e => { if (e.target.closest && e.target.closest('.btn')) e.preventDefault(); });
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
    markInterrupted().then(refreshSessions).catch(e => warn('save', '저장소를 열지 못했습니다: ' + (e && e.message || e)));
    renderAll();
    window.__app = { get S() { return S; }, buildFiles };   // 시험용: 상태를 들여다보고 내보내기 파일을 만들어 보기만 한다
  }
  init();
})();
