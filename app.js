/* app.js — 주행 기록 화면과 기록 흐름 */
(() => {
  'use strict';
  const VERSION = '0.2.0';
  const $ = id => document.getElementById(id);

  const SET_KEY = 'tl.settings', BASE_KEY = 'tl.baseline', INFO_KEY = 'tl.info';
  const STALE_MS = 5000;     // 받은 시각보다 이만큼 넘게 오래된 GPS 위치는 캐시로 본다
  const DEF_SET = { width: 30, minLapSec: 10, minSpeed: 2, maxAcc: 30 };
  const GPS_COLS = 10, MOT_COLS = 12;   // GPS 10열: 마지막은 '오래된 캐시' 표시(0/1). v0.1 기록은 9열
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

  // ---------- 기록 정보(장소·드라이버·메모) ----------
  function loadInfo() { try { return JSON.parse(localStorage.getItem(INFO_KEY) || '{}'); } catch (e) { return {}; } }
  function bindInfo() {
    const i = loadInfo();
    $('infoPlace').value = i.place || ''; $('infoDriver').value = i.driver || '';
    const save = () => { try { localStorage.setItem(INFO_KEY, JSON.stringify({ place: $('infoPlace').value.trim(), driver: $('infoDriver').value.trim() })); } catch (e) { /* 이번 실행에서만 */ } };
    $('infoPlace').addEventListener('change', save); $('infoDriver').addEventListener('change', save);
  }
  function readInfo() { return { place: $('infoPlace').value.trim(), driver: $('infoDriver').value.trim(), memo: $('infoMemo').value.trim() }; }

  // ---------- 경고 ----------
  const warns = new Map();   // key -> {text, amber}
  function warn(key, text, amber) { const o = warns.get(key); if (o && o.text === text && o.amber === !!amber) return; warns.set(key, { text, amber: !!amber }); drawWarns(); }
  function unwarn(key) { if (warns.delete(key)) drawWarns(); }
  function drawWarns() {
    const ul = $('warnings');
    ul.textContent = '';
    for (const w of warns.values()) { const li = document.createElement('li'); li.textContent = w.text; if (w.amber) li.className = 'amber'; ul.appendChild(li); }
  }
  function say(text) { txt('msg', text || ''); }
  // 값이 같으면 DOM을 건드리지 않는다(화면 갱신이 센서 처리를 방해하지 않게)
  function txt(id, v) { const el = $(id); if (el._v !== v) { el._v = v; el.textContent = v; } }
  function cls(id, v) { const el = $(id); if (el._c !== v) { el._c = v; el.className = v; } }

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
    say(''); unwarn('perm'); unwarn('ratio'); unwarn('gpsstale');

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
      id: sessionId(now), app_version: VERSION, status: 'recording', info: readInfo(), stale_gps_ms: STALE_MS,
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
      staleRun: 0, staleCount: 0, clockOffsetAssumed: false, lastTickPerf: perf0, lastTickWall: Date.now(),
    };
    try { localStorage.setItem(INFO_KEY, JSON.stringify({ place: meta.info.place, driver: meta.info.driver })); } catch (e) { /* 저장 불가 */ }
    $('infoMemo').value = '';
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
    // 오래된 위치(캐시) 판정: 받은 시각보다 5초 넘게 이전. 연달아 3번 넘으면 휴대폰 시계가 어긋난 것으로 보고 더는 캐시로 치지 않는다.
    const age = (performance.timeOrigin + tr) - pos.timestamp;
    let stale = !S.clockOffsetAssumed && age > STALE_MS;
    if (stale) { S.staleRun++; if (S.staleRun >= 3) { S.clockOffsetAssumed = true; stale = false; addEvent('gps_clock_offset_assumed', { age_ms: Math.round(age) }); } } else S.staleRun = 0;
    const b = S.gps, o = b.row(), A = b.a;
    A[o] = tr; A[o + 1] = nz(pos.timestamp); A[o + 2] = nz(c.latitude); A[o + 3] = nz(c.longitude); A[o + 4] = nz(c.accuracy);
    A[o + 5] = nz(c.speed); A[o + 6] = nz(c.heading); A[o + 7] = nz(c.altitude); A[o + 8] = nz(c.altitudeAccuracy); A[o + 9] = stale ? 1 : 0;
    S.counts.gps++;
    S.gpsTimes.push(tr); if (S.gpsTimes.length > 8) S.gpsTimes.shift();
    if (stale) {
      S.staleCount++;
      if (S.staleCount === 1) addEvent('gps_stale_cache', { age_ms: Math.round(age) });
      warn('gpsstale', '받은 GPS 위치가 ' + Math.round(age / 1000) + '초 전 값(저장된 위치)입니다. 표시만 하고 랩 계산·결승선에는 쓰지 않습니다.', true);
      return;
    }
    unwarn('gpsstale');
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
    if (S.meta.wake_lock === 'unsupported') return;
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
    if (g.length) pending.push({ sid: s.id, kind: 'gps', seq: s.seq.gps++, cols: GPS_COLS, data: g });
    if (m.length) pending.push({ sid: s.id, kind: 'motion', seq: s.seq.motion++, cols: MOT_COLS, data: m });
    const meta = s.meta, st = s.tracker.state();
    let g2 = s.stored.gps, m2 = s.stored.motion;
    for (const c of pending) { if (c.kind === 'gps') g2 += c.data.length / GPS_COLS; else m2 += c.data.length / MOT_COLS; }
    meta.counts = { gps: g2, motion: m2 };
    meta.laps = st.laps;
    meta.gate = st.gate ? { no: st.gate.no, lat_deg: st.gate.lat, lon_deg: st.gate.lon, acc_m: st.gate.acc, set_gps_epoch_ms: st.gate.t, bearing_deg: st.gate.bearing_deg, width_m: s.tracker.config.width } : null;
    if (meta.gate) meta.gate_history = (meta.gate_history || []).filter(x => x.no !== meta.gate.no).concat([meta.gate]);
    meta.last_saved_epoch_ms = Date.now();
    meta.tracker_stats = st.stats;
    meta.gps_stale_rows = s.staleCount;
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
    unwarn('motion'); unwarn('gps'); unwarn('wake'); unwarn('gpsstale');
    gapReport();
    await flush();
    if (pending.length) { await flush(); }
    say(pending.length ? '저장에 실패한 구간이 있습니다. 앱을 닫지 마세요.' : '저장했습니다. 아래 "저장된 기록"에서 내보내세요.');
    renderAll();
    refreshSessions();
  }

  // 정지했을 때 모션이 5% 넘게 끊겼으면 알리고, 앱(JS 타이머) 자체가 멈춘 구간과 겹쳤는지도 알려 준다
  function gapReport() {
    const m = S.meta, dur = m.duration_s || 0;
    const ev = m.events || [];
    const gaps = ev.filter(e => e.type === 'gap' && e.stream === 'motion');
    const stalls = ev.filter(e => e.type === 'timer_stall').map(e => [e.perf_ms - e.stall_ms, e.perf_ms]);
    const total = gaps.reduce((a, g) => a + g.duration_ms, 0) / 1000;
    let inStall = 0;
    for (const g of gaps) for (const x of stalls) inStall += Math.max(0, Math.min(g.end_perf_ms, x[1]) - Math.max(g.start_perf_ms, x[0]));
    inStall /= 1000;
    const stallTotal = stalls.reduce((a, x) => a + (x[1] - x[0]), 0) / 1000;
    m.live_summary = { motion_gap_s: +total.toFixed(2), motion_gap_ratio: dur > 0 ? +(total / dur).toFixed(4) : null, timer_stall_s: +stallTotal.toFixed(2), motion_gap_inside_timer_stall_s: +inStall.toFixed(2) };
    if (dur > 0 && total / dur > 0.05) {
      const why = inStall > total * 0.5 ? '대부분 앱 화면 자체가 멈춘 구간과 겹칩니다(휴대폰이 앱을 느리게 돌림).'
        : stallTotal < 1 ? '앱 화면은 멈추지 않았습니다. 센서 이벤트만 끊긴 것(iOS/브라우저 쪽)으로 보입니다.' : '앱 화면 멈춤과 일부만 겹칩니다.';
      warn('ratio', '모션 센서가 전체의 ' + (total / dur * 100).toFixed(0) + '%(' + total.toFixed(1) + '초) 끊겼습니다. ' + why + (m.device && m.device.standalone ? '' : ' 홈 화면 아이콘으로 열면 나아질 수 있습니다.'), true);
    }
  }

  // ---------- 결승선 ----------
  function setGate() {
    if (!S || !S.rec) return;
    const f = S.lastFix;
    if (!f) { say('아직 믿을 만한 새 GPS 위치를 못 받았습니다(오래된 위치는 쓰지 않습니다). 잠시 기다린 뒤 다시 누르세요.'); return; }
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
    const set = (id, text, c) => { txt(id, text); cls(id, 'chip ' + (c || '')); };
    if (!S || !S.rec) {
      set('chipGps', 'GPS 대기'); set('chipMot', '모션 대기'); set('chipSave', S && S.lastSaveOk ? '저장됨' : '저장 —', S && S.lastSaveOk ? 'ok' : ''); set('chipWake', '화면 —');
      return;
    }
    const now = performance.now();
    const gAge = S.lastGps == null ? Infinity : now - S.lastGps;
    const mAge = S.lastMot == null ? Infinity : now - S.lastMot;
    const acc = S.lastFix ? S.lastFix.acc : null;
    if (gAge !== Infinity && S.lastFix == null) set('chipGps', 'GPS 캐시값', 'warn');
    else set('chipGps', gAge === Infinity ? 'GPS 찾는 중' : (gAge > GAP_MS.gps ? 'GPS 끊김' : 'GPS ±' + Math.round(acc) + 'm'), gAge === Infinity ? 'warn' : (gAge > GAP_MS.gps ? 'bad' : (acc <= 10 ? 'ok' : 'warn')));
    set('chipMot', mAge === Infinity ? '모션 없음' : (mAge > 1500 ? '모션 끊김' : '모션 ' + S.motHz.toFixed(0) + 'Hz'), mAge === Infinity || mAge > 1500 ? 'bad' : 'ok');
    set('chipSave', S.lastSaveOk && now - S.lastSaveOk < 4000 ? '저장 정상' : '저장 지연', S.lastSaveOk && now - S.lastSaveOk < 4000 ? 'ok' : 'bad');
    set('chipWake', S.wake ? '화면 유지' : '화면 꺼짐!', S.wake ? 'ok' : 'bad');
  }

  function tick() {
    if (!S || !S.rec) return;
    const now = performance.now(), wall = Date.now();
    if (now - S.lastTickPerf > 1000) {    // 200 ms 타이머가 1초 넘게 밀림 = 앱 화면(자바스크립트) 자체가 멈췄었다
      addEvent('timer_stall', { stall_ms: Math.round(now - S.lastTickPerf), wall_ms: wall - S.lastTickWall, visibility: document.visibilityState, has_focus: document.hasFocus ? document.hasFocus() : null });
    }
    S.lastTickPerf = now; S.lastTickWall = wall;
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
    txt('sElapsed', fmtClock(rec ? now - S.perf0 : (S.meta.duration_s || 0) * 1000));
    txt('sRows', S.stored.gps + ' / ' + S.stored.motion);
    const f = S.lastFix;
    txt('sSpeed', rec && S.lastGps != null && now - S.lastGps > GAP_MS.gps ? '—' : f && f.speed != null && f.speed >= 0 ? (f.speed * 3.6).toFixed(0) + ' km/h' : '—');
    txt('sAcc', f ? '±' + Math.round(f.acc) + ' m' : '—');
    txt('sMotHz', rec ? S.motHz.toFixed(1) + ' Hz' : '—');
    const gt = S.gpsTimes;
    txt('sGpsHz', rec && gt.length > 1 ? ((gt.length - 1) / ((gt[gt.length - 1] - gt[0]) / 1000)).toFixed(2) + ' Hz' : '—');
    txt('lapNow', rec && st.gate && st.gate.nx != null && S.lapStartPerf != null ? Lap.formatLap(now - S.lapStartPerf) : '--.--');
    txt('lapLast', Lap.formatLap(st.last ? st.last.ms : null));
    txt('lapBest', Lap.formatLap(st.best ? st.best.ms : null));
    const mine = st.gate ? st.laps.filter(l => l.gate_no === st.gate.no).length : 0;
    txt('lapCount', '랩 ' + mine + (st.last ? ' · 지난 ' + st.last.n + '번' : ''));
    txt('gateState', !st.gate ? '결승선 없음' : (st.gate.nx == null ? '첫 통과 대기' : '결승선 ' + Math.round(st.gate.bearing_deg) + '° 방향'));
  }

  function renderAll() {
    const rec = !!(S && S.rec);
    $('btnStart').hidden = rec; $('holdStop').hidden = !rec; $('infoCard').hidden = rec;
    $('btnGate').disabled = !rec; $('btnBase').disabled = rec;
    $('lapNowLabel').textContent = '이번 랩';
    renderBaseline();
    showUpdate();
    renderLive();
  }

  // ---------- 저장된 기록 목록 · 내보내기 ----------
  const prepared = new Map();   // id -> {b, zip}
  const el = (tag, cn, text) => { const e = document.createElement(tag); if (cn) e.className = cn; if (text != null) e.textContent = text; return e; };

  async function refreshSessions() {
    const list = (await Store.listSessions()).sort((a, b) => (b.start_epoch_ms || 0) - (a.start_epoch_ms || 0));
    const ul = $('sessions');
    ul.textContent = '';
    if (!list.length) { ul.appendChild(el('li', 'empty', '저장된 기록이 없습니다.')); return; }
    let day = null;
    for (const m of list) {
      const l = Exporter.startLocal(m), d = Exporter.dateStr(l);
      if (d !== day) { day = d; ul.appendChild(el('li', 'day', d + ' (' + ['일', '월', '화', '수', '목', '금', '토'][l.wd] + ')')); }
      ul.appendChild(sessionRow(m));
    }
  }
  function sessionRow(m) {
    const li = el('li', 'sess');
    const live = !!(S && S.rec && S.id === m.id);
    const i = Exporter.info(m), l = Exporter.startLocal(m);
    const t = el('div', 't', Exporter.timeStr(l, ':') + (i.place ? ' · ' + i.place : '') + (i.driver ? ' · ' + i.driver : ''));
    if (live) t.appendChild(el('span', 'badge', '기록 중'));
    else if (m.status === 'recording' || m.status === 'interrupted') t.appendChild(el('span', 'badge', '중간에 끊김'));
    const best = Exporter.bestLap(m), laps = Exporter.lapsOf(m);
    const d = el('div', 'd', '길이 ' + Exporter.fmtDur(Exporter.durationS(m)) + ' · 랩 ' + laps.length + (best ? ' · 최고 ' + Exporter.fmtLap(best.ms) : '')
      + ' · GPS ' + (m.counts ? m.counts.gps : 0) + '행 · 모션 ' + (m.counts ? m.counts.motion : 0) + '행');
    li.append(t, d);
    if (i.memo) li.appendChild(el('div', 'd memo', '메모: ' + i.memo));
    const row = el('div', 'row');
    if (!live) {
      const ex = el('button', '', '내보내기'); ex.addEventListener('click', () => prepareExport(m.id, row));
      const ed = el('button', 'sub', '정보 수정'); ed.addEventListener('click', () => editInfo(m, li, row));
      const del = el('button', 'del', '삭제');
      del.addEventListener('click', async () => {
        if (!confirm(Exporter.exportName(m) + ' 기록을 지울까요? 되돌릴 수 없습니다.')) return;
        await Store.deleteSession(m.id); prepared.delete(m.id); refreshSessions();
      });
      row.append(ex, ed, del);
    }
    li.appendChild(row);
    return li;
  }

  function editInfo(m, li, row) {
    const i = Exporter.info(m);
    const box = el('div', 'edit');
    const mk = (label, val) => { const lb = el('label', '', label); const inp = el('input'); inp.type = 'text'; inp.value = val; lb.appendChild(inp); box.appendChild(lb); return inp; };
    const pl = mk('장소', i.place), dr = mk('드라이버', i.driver), me = mk('메모', i.memo);
    const b1 = el('button', '', '저장'), b2 = el('button', 'sub', '취소');
    b1.addEventListener('click', async () => {
      const fresh = await Store.getSession(m.id);
      fresh.info = { place: pl.value.trim(), driver: dr.value.trim(), memo: me.value.trim() };
      await Store.putMeta(fresh); prepared.delete(m.id); refreshSessions();
    });
    b2.addEventListener('click', () => refreshSessions());
    const r2 = el('div', 'row'); r2.append(b1, b2); box.appendChild(r2);
    li.replaceChild(box, row);
  }

  async function prepareExport(id, row) {
    row.textContent = '파일 만드는 중…';
    let b, zip;
    try { b = await Exporter.bundle(id); zip = await Exporter.toZip(b); } catch (e) { row.textContent = '내보내기 실패: ' + (e && e.message || e); return; }
    prepared.set(id, { b, zip });
    row.textContent = '';
    const raw = b.files.reduce((s, f) => s + f.blob.size, 0);
    const info = el('div', 'd', zip.name + ' · ' + (zip.size / 1048576).toFixed(1) + ' MB' + (zip.size < raw ? ' (압축 전 ' + (raw / 1048576).toFixed(1) + ' MB)' : ''));
    row.parentNode.insertBefore(info, row);
    const sh = el('button', '', '공유창 열기 (ZIP)'); sh.addEventListener('click', () => shareFiles([zip], info));
    const dl = el('button', '', '다운로드 (ZIP)'); dl.addEventListener('click', () => downloadFiles([zip], info));
    const lo = el('button', 'sub', '낱개 파일로 공유'); lo.addEventListener('click', () => shareFiles(Exporter.toLoose(b), info));
    row.append(sh, dl, lo);
  }

  // 공유에는 파일만 넘긴다(title·text를 주면 iOS가 쓸모없는 .txt 파일을 따로 저장한다)
  async function shareFiles(files, info) {
    if (navigator.canShare && navigator.canShare({ files })) {
      try { await navigator.share({ files }); info.textContent = '공유창을 열었습니다.'; return; }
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

  // ---------- 새 버전 안내(기록 중에는 띄우지 않는다) ----------
  let updateReady = false;
  function showUpdate() { $('updateBar').hidden = !(updateReady && !(S && S.rec)); }
  function setupUpdates() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('sw.js').then(reg => {
      reg.addEventListener('updatefound', () => {
        const w = reg.installing; if (!w) return;
        w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) { updateReady = true; showUpdate(); } });
      });
      reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
    }).catch(() => {});
  }

  // ---------- 시작 ----------
  function init() {
    $('ver').textContent = 'v' + VERSION;
    bindSettings(); bindInfo();
    $('homeHint').hidden = !!(navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches));
    $('btnStart').addEventListener('click', startRecording);
    $('btnGate').addEventListener('click', setGate);
    $('btnBase').addEventListener('click', recordBaseline);
    setupHold();
    document.addEventListener('contextmenu', e => { if (e.target.closest && e.target.closest('.btn')) e.preventDefault(); });
    setupUpdates();
    $('btnUpdate').addEventListener('click', () => location.reload());
    markInterrupted().then(refreshSessions).catch(e => warn('save', '저장소를 열지 못했습니다: ' + (e && e.message || e)));
    renderAll();
    window.__app = { get S() { return S; }, bundle: id => Exporter.bundle(id), exportZip: async id => Exporter.toZip(await Exporter.bundle(id)), exportLoose: async id => Exporter.toLoose(await Exporter.bundle(id)) };   // 시험용: 상태를 들여다보고 내보내기 파일을 만들어 보기만 한다
  }
  init();
})();
