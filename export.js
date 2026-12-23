/* export.js — 저장된 기록을 이름 붙여 CSV·요약·ZIP 으로 만든다. (화면과 무관)
 * v0.1 기록(GPS 9열 덩어리, 정보 없음)도 그대로 내보낸다. */
const Exporter = (() => {
  const GAP_DEFAULT = { gps: 3000, motion: 500 };
  const STALE_MS = 5000;           // 받은 시각보다 이만큼 넘게 오래된 GPS 위치 = 캐시
  const BOM = '\ufeff';
  const WD = ['일', '월', '화', '수', '목', '금', '토'];
  const p2 = n => String(n).padStart(2, '0');
  const rnd = (v, d) => { if (v !== v || v == null) return ''; const k = 10 ** d; return String(Math.round(v * k) / k); };

  // 휴대폰 현지 시각(기록 당시의 UTC 오프셋 기준) 분해
  function local(ms, offMin) {
    const d = new Date(ms + (offMin || 0) * 60000);
    return { Y: d.getUTCFullYear(), M: d.getUTCMonth() + 1, D: d.getUTCDate(), h: d.getUTCHours(), m: d.getUTCMinutes(), s: d.getUTCSeconds(), ms: d.getUTCMilliseconds(), wd: d.getUTCDay() };
  }
  const dateStr = l => l.Y + '-' + p2(l.M) + '-' + p2(l.D);
  const timeStr = (l, sep) => p2(l.h) + sep + p2(l.m) + sep + p2(l.s);
  const stamp = l => dateStr(l) + ' ' + timeStr(l, ':') + '.' + String(l.ms).padStart(3, '0');

  // 파일 이름에 못 쓰는 글자는 '-', 공백은 '-', 겹친 '-' 줄이기, 끝의 '.'과 '-' 제거, 최대 30자
  function sanitize(s) {
    s = String(s == null ? '' : s).trim();
    s = s.replace(/[\\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/\s+/g, '-').replace(/-{2,}/g, '-');
    s = Array.from(s).slice(0, 30).join('');
    return s.replace(/[.\-]+$/, '').replace(/^-+/, '');
  }
  function info(m) { const i = m.info || {}; return { place: i.place || '', driver: i.driver || '', memo: i.memo || '' }; }
  function startLocal(m) { return local(m.start_epoch_ms, m.tz_offset_min); }
  function exportName(m) {
    const l = startLocal(m), i = info(m), pl = sanitize(i.place), dr = sanitize(i.driver);
    return dateStr(l) + '_' + timeStr(l, '-') + (pl ? '_' + pl : '') + (dr ? '_' + dr : '');
  }

  function lapsOf(m) { const g = m.gate ? m.gate.no : null; return (m.laps || []).filter(l => g == null || l.gate_no === g); }
  function bestLap(m) { let b = null; for (const l of lapsOf(m)) if (!l.suspect && (!b || l.ms < b.ms)) b = l; return b; }
  function durationS(m) {
    if (m.duration_s) return m.duration_s;
    const e = m.end_epoch_ms || m.last_saved_epoch_ms;
    return e ? Math.max(0, (e - m.start_epoch_ms) / 1000) : 0;
  }
  function fmtLap(ms) {
    const cs = Math.round(ms / 10), mi = Math.floor(cs / 6000), s = (cs % 6000) / 100;
    return mi > 0 ? mi + ':' + (s < 10 ? '0' : '') + s.toFixed(2) : s.toFixed(2);
  }
  function fmtDur(sec) { sec = Math.round(sec); return p2(Math.floor(sec / 3600)) + ':' + p2(Math.floor(sec / 60) % 60) + ':' + p2(sec % 60); }

  async function buildCsv(m) {
    const id = m.id, origin = m.time_origin_ms, perf0 = m.start_perf_ms || 0, off = m.tz_offset_min || 0;
    const th = m.gap_thresholds_ms || GAP_DEFAULT;
    const gpsParts = [BOM + 't_recv_perf_ms,t_recv_epoch_ms,t_gps_epoch_ms,lat_deg,lon_deg,acc_m,speed_mps,heading_deg,alt_m,alt_acc_m,gap_before_ms,stale_cache,gps_age_ms,t_s,local_time\n'];
    const motParts = [BOM + 't_recv_perf_ms,t_recv_epoch_ms,t_event_ms,ax_incl_g_mps2,ay_incl_g_mps2,az_incl_g_mps2,ax_mps2,ay_mps2,az_mps2,gyro_alpha_dps,gyro_beta_dps,gyro_gamma_dps,interval_ms,gap_before_ms,t_s\n'];
    const st = { gps: 0, motion: 0, stale: 0, accs: [], gpsFirst: null, gpsLast: null, motGaps: [], gpsGaps: [], motFirst: null, motLast: null };
    let prevG = null, prevM = null;
    await Store.eachChunk(id, 'gps', c => {
      const A = c.data, K = c.cols || 9, n = A.length / K; let s = '';
      for (let i = 0; i < n; i++) {
        const o = i * K, tr = A[o], tg = A[o + 1];
        const age = (origin + tr) - tg;
        const stale = K >= 10 ? (A[o + 9] === 1 ? 1 : 0) : (age > STALE_MS ? 1 : 0);
        let gap = '';
        if (prevG != null && tr - prevG > th.gps) { gap = Math.round(tr - prevG); st.gpsGaps.push([prevG, tr]); }
        prevG = tr;
        if (st.gpsFirst == null) st.gpsFirst = tr; st.gpsLast = tr;
        if (stale) st.stale++; else if (A[o + 4] === A[o + 4]) st.accs.push(A[o + 4]);
        s += rnd(tr, 3) + ',' + rnd(origin + tr, 3) + ',' + rnd(tg, 0) + ',' + rnd(A[o + 2], 8) + ',' + rnd(A[o + 3], 8) + ',' + rnd(A[o + 4], 2) + ','
          + rnd(A[o + 5], 3) + ',' + rnd(A[o + 6], 2) + ',' + rnd(A[o + 7], 2) + ',' + rnd(A[o + 8], 2) + ',' + gap + ',' + stale + ',' + rnd(age, 0) + ','
          + rnd((tr - perf0) / 1000, 3) + ',' + stamp(local(origin + tr, off)) + '\n';
      }
      st.gps += n; gpsParts.push(s);
    });
    await Store.eachChunk(id, 'motion', c => {
      const A = c.data, K = c.cols || 12, n = A.length / K; let s = '';
      for (let i = 0; i < n; i++) {
        const o = i * K, tr = A[o];
        let gap = '';
        if (prevM != null && tr - prevM > th.motion) { gap = Math.round(tr - prevM); st.motGaps.push([prevM, tr]); }
        prevM = tr;
        if (st.motFirst == null) st.motFirst = tr; st.motLast = tr;
        let iv = A[o + 11]; if (iv === iv && iv < 1) iv *= 1000;      // iOS는 초 단위로 준다 → ms
        s += rnd(tr, 3) + ',' + rnd(origin + tr, 3) + ',' + rnd(A[o + 1], 3) + ',' + rnd(A[o + 2], 5) + ',' + rnd(A[o + 3], 5) + ',' + rnd(A[o + 4], 5) + ','
          + rnd(A[o + 5], 5) + ',' + rnd(A[o + 6], 5) + ',' + rnd(A[o + 7], 5) + ',' + rnd(A[o + 8], 4) + ',' + rnd(A[o + 9], 4) + ',' + rnd(A[o + 10], 4) + ','
          + rnd(iv, 3) + ',' + gap + ',' + rnd((tr - perf0) / 1000, 3) + '\n';
      }
      st.motion += n; motParts.push(s);
    });
    // 랩
    const best = {};
    for (const l of (m.laps || [])) if (!l.suspect && (!best[l.gate_no] || l.ms < best[l.gate_no].ms)) best[l.gate_no] = l;
    let laps = BOM + 'gate_no,lap_no,start_gps_epoch_ms,end_gps_epoch_ms,lap_time_s,suspect_gap_inside,is_best,t_s,t_end_s,local_start,local_end\n';
    for (const l of (m.laps || [])) {
      laps += [l.gate_no, l.n, rnd(l.t_start, 3), rnd(l.t_end, 3), rnd(l.ms / 1000, 3), l.suspect ? 1 : 0, best[l.gate_no] === l ? 1 : 0,
        rnd((l.t_start - m.start_epoch_ms) / 1000, 3), rnd((l.t_end - m.start_epoch_ms) / 1000, 3), stamp(local(l.t_start, off)), stamp(local(l.t_end, off))].join(',') + '\n';
    }
    return { gpsParts, motParts, laps, st };
  }

  function overlap(a0, a1, b0, b1) { return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0)); }

  function summarize(m, st) {
    const dur = durationS(m) || ((Math.max(st.gpsLast || 0, st.motLast || 0) - (m.start_perf_ms || 0)) / 1000);
    const sumGap = g => g.reduce((s, x) => s + (x[1] - x[0]), 0) / 1000;
    const motionGap = sumGap(st.motGaps), gpsGap = sumGap(st.gpsGaps);
    const stalls = (m.events || []).filter(e => e.type === 'timer_stall').map(e => [e.perf_ms - e.stall_ms, e.perf_ms]);
    const stallS = stalls.reduce((s, x) => s + (x[1] - x[0]), 0) / 1000;
    let motInStall = 0;
    for (const g of st.motGaps) for (const sx of stalls) motInStall += overlap(g[0], g[1], sx[0], sx[1]);
    const accs = st.accs.slice().sort((a, b) => a - b);
    return {
      duration_s: +dur.toFixed(3),
      gps_rows: st.gps, motion_rows: st.motion,
      gps_mean_interval_s: st.gps > 1 ? +(((st.gpsLast - st.gpsFirst) / 1000) / (st.gps - 1)).toFixed(3) : null,
      gps_median_acc_m: accs.length ? +accs[Math.floor(accs.length / 2)].toFixed(1) : null,
      gps_stale_cache_rows: st.stale,
      motion_mean_hz: st.motLast > st.motFirst ? +(st.motion / ((st.motLast - st.motFirst) / 1000)).toFixed(1) : null,
      motion_gap_count: st.motGaps.length, motion_gap_s: +motionGap.toFixed(3), motion_gap_ratio: dur > 0 ? +(motionGap / dur).toFixed(4) : null,
      gps_gap_count: st.gpsGaps.length, gps_gap_s: +gpsGap.toFixed(3),
      timer_stall_count: stalls.length, timer_stall_s: +stallS.toFixed(3), motion_gap_inside_timer_stall_s: +(motInStall / 1000).toFixed(3),
    };
  }

  function summaryText(m, name, sm) {
    const l = startLocal(m), i = info(m);
    const endMs = m.end_epoch_ms || m.last_saved_epoch_ms || null;
    const L = [];
    L.push('주행 기록 요약', '');
    L.push('이름: ' + name);
    L.push('날짜: ' + dateStr(l) + ' (' + WD[l.wd] + ')');
    L.push('시작: ' + timeStr(l, ':') + '   끝: ' + (endMs ? timeStr(local(endMs, m.tz_offset_min), ':') : '—') + '   길이: ' + fmtDur(sm.duration_s) + (m.status && m.status !== 'stopped' ? '   (' + (m.status === 'interrupted' ? '중간에 끊김' : m.status) + ')' : ''));
    L.push('장소: ' + (i.place || '—'));
    L.push('드라이버: ' + (i.driver || '—'));
    L.push('메모: ' + (i.memo || '—'));
    L.push('앱: v' + (m.app_version || '?') + ' · ' + ((m.device && m.device.ios_version_guess) ? 'iOS ' + m.device.ios_version_guess : '기기 정보 없음') + (m.device && m.device.standalone ? ' · 홈 화면 앱' : ' · 브라우저'));
    L.push('');
    L.push('GPS: ' + sm.gps_rows + '점, 평균 간격 ' + (sm.gps_mean_interval_s == null ? '—' : sm.gps_mean_interval_s + ' s') + ', 정확도 중앙값 ' + (sm.gps_median_acc_m == null ? '—' : sm.gps_median_acc_m + ' m') + ', 오래된 캐시 위치 ' + sm.gps_stale_cache_rows + '점');
    L.push('모션: ' + sm.motion_rows + '행, 평균 ' + (sm.motion_mean_hz == null ? '—' : sm.motion_mean_hz + ' Hz'));
    L.push('끊긴 시간: 모션 ' + sm.motion_gap_s.toFixed(1) + ' s (' + sm.motion_gap_count + '번, ' + (sm.motion_gap_ratio == null ? '—' : (sm.motion_gap_ratio * 100).toFixed(1) + '%') + '), GPS ' + sm.gps_gap_s.toFixed(1) + ' s (' + sm.gps_gap_count + '번)');
    L.push('화면(JS 타이머) 멈춤: ' + sm.timer_stall_s.toFixed(1) + ' s (' + sm.timer_stall_count + '번), 그중 모션 끊김과 겹친 시간 ' + sm.motion_gap_inside_timer_stall_s.toFixed(1) + ' s');
    L.push('');
    const laps = m.laps || [];
    if (!laps.length) L.push('랩타임: 없음 (결승선을 지나지 않았거나 지정하지 않음)');
    else {
      const best = {}; for (const x of laps) if (!x.suspect && (!best[x.gate_no] || x.ms < best[x.gate_no].ms)) best[x.gate_no] = x;
      L.push('랩타임');
      L.push('  결승선  랩   시간      비고');
      for (const x of laps) L.push('  ' + String(x.gate_no).padStart(4) + '  ' + String(x.n).padStart(4) + '  ' + fmtLap(x.ms).padStart(8) + '  ' + (best[x.gate_no] === x ? '최고 ' : '') + (x.suspect ? '끊긴 구간 포함(믿지 말 것)' : ''));
    }
    return BOM + L.join('\r\n') + '\r\n';
  }

  // 한 세션 → 파일 묶음
  async function bundle(id) {
    const m = await Store.getSession(id);
    if (!m) throw new Error('기록을 찾지 못했습니다');
    const name = exportName(m);
    const { gpsParts, motParts, laps, st } = await buildCsv(m);
    const sm = summarize(m, st);
    const out = Object.assign({}, m, {
      info: info(m), export_name: name, exported_iso: new Date().toISOString(), exporter_version: '0.2.0',
      export_rows: { gps: st.gps, motion: st.motion }, summary: sm,
      columns: { gps_csv: gpsParts[0].replace(BOM, '').trim().split(','), motion_csv: motParts[0].replace(BOM, '').trim().split(','), laps_csv: laps.replace(BOM, '').split('\n')[0].split(',') },
      export_notes: 'interval_ms는 iOS가 초 단위(예 0.017)로 주는 값을 ms로 바꾼 것. stale_cache=1은 받은 시각보다 5초 넘게 오래된 GPS 위치(캐시)로 랩 계산과 결승선 지정에 쓰지 않음. t_s는 기록 시작(meta.start_perf_ms)부터의 초. local_time은 기록 당시 휴대폰 현지 시각.',
    });
    return {
      name, meta: out, summary: sm,
      files: [
        { name: 'gps.csv', blob: new Blob(gpsParts, { type: 'text/csv' }) },
        { name: 'motion.csv', blob: new Blob(motParts, { type: 'text/csv' }) },
        { name: 'laps.csv', blob: new Blob([laps], { type: 'text/csv' }) },
        { name: 'meta.json', blob: new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }) },
        { name: '요약.txt', blob: new Blob([summaryText(m, name, sm)], { type: 'text/plain' }) },
      ],
    };
  }

  async function toZip(b, compress) {
    const entries = [{ name: b.name + '/', dir: true }].concat(b.files.map(f => ({ name: b.name + '/' + f.name, blob: f.blob })));
    const blob = await Zip.build(entries, { compress: compress !== false });
    return new File([blob], b.name + '.zip', { type: 'application/zip' });
  }
  function toLoose(b) { return b.files.map(f => new File([f.blob], b.name + '_' + f.name, { type: f.blob.type })); }

  return { bundle, toZip, toLoose, exportName, sanitize, local, dateStr, timeStr, lapsOf, bestLap, durationS, fmtLap, fmtDur, info, startLocal };
})();
if (typeof globalThis !== 'undefined') globalThis.Exporter = Exporter;
