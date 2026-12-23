/* lap.js — 결승선 통과와 랩타임 계산 (순수 함수, 화면·저장소와 무관)
 * 브라우저에서는 전역 `Lap`, Deno/Node에서는 module.exports 로 쓴다.
 *
 * 입력은 GPS 한 점씩: { t: GPS 시각(ms, epoch), lat, lon, acc: 정확도(m), speed: 장치가 준 속도(m/s) 또는 null, heading: 장치가 준 진행 방향(도) 또는 null }
 * 점과 점 사이는 직선으로 보간해서 결승선을 지난 시각을 구한다(1 Hz여도 ms 단위 값이 나온다).
 */
(function (root) {
  'use strict';
  const R = 6371008.8;
  const D2R = Math.PI / 180;

  const DEFAULTS = {
    width: 20,        // 결승선 폭 (m, 전체 폭)
    minLapMs: 10000,  // 이 시간보다 짧은 간격의 재통과는 이중 감지로 보고 무시
    minSpeed: 2,      // m/s. 이보다 느리게 지나가면 통과로 치지 않음(정차 중 GPS 떨림 방지)
    maxAcc: 30,       // m. 이보다 나쁜 정확도의 점은 랩 계산에서만 제외(저장은 그대로)
    maxGapMs: 5000,   // 이보다 오래 끊긴 구간은 보간하지 않음(그 구간의 랩은 suspect 표시)
  };

  // 위도·경도 → 기준점 둘레의 평면 좌표(m). x=동, y=북.
  function project(lat, lon, lat0, lon0) {
    return { x: (lon - lon0) * D2R * R * Math.cos(lat0 * D2R), y: (lat - lat0) * D2R * R };
  }
  function unproject(x, y, lat0, lon0) {
    return { lat: lat0 + y / (R * D2R), lon: lon0 + x / (R * D2R * Math.cos(lat0 * D2R)) };
  }

  // 원점에서 선분 AB까지의 거리와, 가장 가까운 점의 위치(0~1)
  function distOriginToSegment(ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    let s = L2 > 0 ? -(ax * dx + ay * dy) / L2 : 0;
    s = Math.max(0, Math.min(1, s));
    return { d: Math.hypot(ax + s * dx, ay + s * dy), s };
  }

  function createTracker(options) {
    const cfg = Object.assign({}, DEFAULTS, options || {});
    const half = cfg.width / 2;
    let gate = null;        // {lat, lon, acc, t, nx, ny, no}  nx,ny=null 이면 아직 진행 방향 모름
    let gateNo = 0;
    let prev = null;        // 직전 유효 점 (결승선 중심 기준 좌표)
    let lastCross = null;   // {t, ms}
    let lapNo = 0;
    let gapSince = false;   // 마지막 통과 이후 끊김이 있었는가
    const laps = [];
    const stats = { double: 0, reverse: 0, gap: 0, lowAcc: 0, slow: 0 };

    function setGate(lat, lon, acc, t, prevPoint) {
      gateNo += 1;
      gate = { lat, lon, acc: acc == null ? null : acc, t: t == null ? null : t, nx: null, ny: null, no: gateNo };
      lastCross = null; lapNo = 0; gapSince = false;
      prev = null;
      if (prevPoint) {
        const q = project(prevPoint.lat, prevPoint.lon, lat, lon);
        prev = { t: prevPoint.t, x: q.x, y: q.y };
      }
    }

    function bearingDeg() {
      if (!gate || gate.nx == null) return null;
      return (Math.atan2(gate.nx, gate.ny) / D2R + 360) % 360;
    }

    function push(p) {
      if (!gate) return null;
      if (p.acc != null && p.acc > cfg.maxAcc) { stats.lowAcc++; if (lastCross) gapSince = true; return null; }
      const q = project(p.lat, p.lon, gate.lat, gate.lon);
      const cur = { t: p.t, x: q.x, y: q.y };
      if (!prev) { prev = cur; return null; }
      const dt = cur.t - prev.t;
      if (!(dt > 0)) return null;               // 같은 시각이거나 거꾸로 온 점은 버린다
      const a = prev; prev = cur;
      if (dt > cfg.maxGapMs) { stats.gap++; if (lastCross) gapSince = true; return null; }

      const dx = cur.x - a.x, dy = cur.y - a.y, len = Math.hypot(dx, dy);
      const dev = (p.speed != null && p.speed >= 0) ? p.speed : null;
      const v = dev != null ? dev : len / (dt / 1000);   // 장치 속도가 있으면 그것을 믿는다(정차 떨림에 강함)
      if (v < cfg.minSpeed) { stats.slow++; return null; }

      // 아직 진행 방향을 모르면: 중심 근처를 지나는 첫 구간의 이동 방향으로 정한다.
      if (gate.nx == null) {
        if (len === 0) return null;
        const { d, s } = distOriginToSegment(a.x, a.y, cur.x, cur.y);
        if (d > half) return null;
        // 방향: 장치가 준 진행 방향(heading, 도플러 기반이라 정확)이 있으면 그것, 없으면 두 점을 잇는 방향
        if (p.heading != null && isFinite(p.heading)) { gate.nx = Math.sin(p.heading * D2R); gate.ny = Math.cos(p.heading * D2R); gate.dir_source = 'heading'; }
        else { gate.nx = dx / len; gate.ny = dy / len; gate.dir_source = 'chord'; }
        lastCross = { t: a.t + s * dt };
        gapSince = false;
        return { type: 'first_pass', t: lastCross.t, bearing_deg: bearingDeg(), dir_source: gate.dir_source };
      }

      const dA = a.x * gate.nx + a.y * gate.ny;
      const dB = cur.x * gate.nx + cur.y * gate.ny;
      const forward = dA < 0 && dB >= 0;
      const backward = dA > 0 && dB <= 0;
      if (!forward && !backward) return null;
      const s = dA / (dA - dB);
      const lat = (a.x + s * dx) * (-gate.ny) + (a.y + s * dy) * gate.nx;   // 결승선 방향 성분
      if (Math.abs(lat) > half) return null;                                // 폭 밖으로 지나감
      if (backward) { stats.reverse++; return { type: 'ignored', reason: 'reverse' }; }
      const tc = a.t + s * dt;
      if (lastCross && tc - lastCross.t < cfg.minLapMs) { stats.double++; return { type: 'ignored', reason: 'double' }; }
      let ev = { type: 'crossing', t: tc };
      if (lastCross) {
        lapNo += 1;
        const lap = { gate_no: gate.no, n: lapNo, t_start: lastCross.t, t_end: tc, ms: tc - lastCross.t, suspect: gapSince };
        laps.push(lap);
        ev = { type: 'lap', lap };
      }
      lastCross = { t: tc };
      gapSince = false;
      return ev;
    }

    function state() {
      const mine = laps.filter(l => l.gate_no === (gate && gate.no));
      const good = mine.filter(l => !l.suspect);
      let best = null;
      for (const l of good) if (!best || l.ms < best.ms) best = l;
      return {
        gate: gate && Object.assign({}, gate, { bearing_deg: bearingDeg() }),
        laps: laps.slice(),
        last: mine.length ? mine[mine.length - 1] : null,
        best,
        lastCrossT: lastCross ? lastCross.t : null,
        stats: Object.assign({}, stats),
      };
    }

    return { setGate, push, state, config: cfg };
  }

  // 랩타임(ms) → "58.32" 또는 "1:02.45"
  function formatLap(ms) {
    if (ms == null || !isFinite(ms)) return '--.--';
    const cs = Math.round(ms / 10);
    const m = Math.floor(cs / 6000);
    const sec = (cs % 6000) / 100;
    return m > 0 ? m + ':' + (sec < 10 ? '0' : '') + sec.toFixed(2) : sec.toFixed(2);
  }

  const Lap = { DEFAULTS, project, unproject, createTracker, formatLap };
  if (typeof module !== 'undefined' && module.exports) module.exports = Lap;
  root.Lap = Lap;
})(typeof globalThis !== 'undefined' ? globalThis : this);
