// 조명컷 6장: 얼굴 정면 조건 통과 → 노출·WB 고정 시도 → 빛마다 전체 화면 색 → 1.2초 뒤 프레임 1장 + 영역 Lab 통계.
// 움직이면 그 빛부터 다시(이미 찍은 빛은 유지). 업로드는 부르는 쪽이 6장을 다 받은 뒤에 한다.
import { loadVision } from './vision.js';
import { createSteady, failReason, guidance, LIMITS, qualityRecord } from './checks.js';
import { buildRecord, encodeJpeg, judge, measure, nextFrame, openCamera, viewOf, waitVisible } from './shoot.js';

// 드레이핑 시험 페이지와 같은 빛·순서
export const LIGHTS = [
  { id: 'gray', name: '회색', hex: '#808080' },
  { id: 'white', name: '화이트', hex: '#FFFFFF' },
  { id: 'orange', name: '웜 오렌지', hex: '#FF7A00' },
  { id: 'blue', name: '쿨 블루', hex: '#1E5BFF' },
  { id: 'yellow', name: '웜 옐로', hex: '#FFC400' },
  { id: 'magenta', name: '쿨 마젠타', hex: '#E6007E' },
];
const SETTLE_MS = 1200;   // 시험 페이지 T.late
const GAP_MS = 300;
const TRY_MS = 15000;      // shoot.js와 같은 실패 1회 기준
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const abortError = () => Object.assign(new Error('촬영이 취소되었습니다.'), { name: 'AbortError' });

// ---- 색 계산(시험 페이지와 같은 식) ----
const toLin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const toSrgb = (c) => Math.round(255 * Math.min(1, Math.max(0, c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)));
function lab([r, g, b]) {
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047, Y = 0.2126 * r + 0.7152 * g + 0.0722 * b, Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))].map((v) => +v.toFixed(2));
}
const hex = (lin) => '#' + lin.map((c) => toSrgb(c).toString(16).padStart(2, '0')).join('');

// 영역은 랜드마크 기준(영상 좌표 그대로라 좌우 반전 보정이 필요 없다). [중심 x, y, 폭, 높이] 정규화
function areas(lm) {
  const fw = Math.abs(lm[454].x - lm[234].x), fh = Math.abs(lm[152].y - lm[10].y) || fw * 1.3;
  return {
    cheekL: [lm[50].x, lm[50].y, 0.12 * fw, 0.08 * fh], cheekR: [lm[280].x, lm[280].y, 0.12 * fw, 0.08 * fh],
    forehead: [lm[151].x, lm[151].y, 0.16 * fw, 0.07 * fh], neck: [lm[152].x, lm[152].y + 0.12 * fh, 0.16 * fw, 0.06 * fh],
    bgL: [0.07, 0.07, 0.08, 0.06], bgR: [0.93, 0.07, 0.08, 0.06],
  };
}
const grab = typeof document !== 'undefined' ? document.createElement('canvas') : null;
export function sampleRegions(video, lm) {
  const vw = video.videoWidth, vh = video.videoHeight;
  grab.width = vw; grab.height = vh;
  const g = grab.getContext('2d', { willReadFrequently: true });
  g.drawImage(video, 0, 0, vw, vh);
  const out = {};
  for (const [name, [cx, cy, w, h]] of Object.entries(areas(lm))) {
    const sw = Math.round(w * vw), sh = Math.round(h * vh), sx = Math.round(cx * vw - sw / 2), sy = Math.round(cy * vh - sh / 2);
    if (sx < 0 || sy < 0 || sx + sw > vw || sy + sh > vh || sw < 2 || sh < 2) continue;
    const d = g.getImageData(sx, sy, sw, sh).data, acc = [0, 0, 0];
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const mx = Math.max(d[i], d[i + 1], d[i + 2]);
      if (mx >= 250 || mx <= 5) continue;   // 날아가거나 새까만 점 제외
      acc[0] += toLin(d[i]); acc[1] += toLin(d[i + 1]); acc[2] += toLin(d[i + 2]); n++;
    }
    if (n) out[name] = { lin: acc.map((a) => a / n), n };
  }
  const sk = ['cheekL', 'cheekR', 'forehead'].filter((k) => out[k]);
  if (sk.length) {
    const tot = sk.reduce((a, k) => a + out[k].n, 0);
    out.skin = { lin: [0, 1, 2].map((i) => sk.reduce((a, k) => a + out[k].lin[i] * out[k].n, 0) / tot), n: tot };
  }
  for (const k in out) { out[k].lab = lab(out[k].lin); out[k].hex = hex(out[k].lin); delete out[k].lin; }
  return out;
}

// 얼굴 정면과 같은 조건이 될 때까지 기다린다. 통과한 판정과 기준 코끝 위치를 돌려준다.
// 15초 안에 못 맞추면 실패 1회(촬영 요령·카카오 안내 횟수). 화면이 숨겨지면 null.
async function waitReady(video, ui, vision, signal, onFail, hidden) {
  const steady = createSteady();
  let started = performance.now();
  for (;;) {
    if (signal?.aborted) throw abortError();
    if (hidden.v) return null;
    await nextFrame(video);
    if (!video.videoWidth) continue;
    const t = performance.now();
    const { checks, point } = judge('face-front', vision, video, t, viewOf(video, ui));
    checks.steady = point ? steady.push(t, point.x, point.y) : (steady.reset(), false);
    const say = guidance('drape-gray', checks);
    ui.setChecks(checks);
    if (!ui.holdGuide) ui.setGuide(say);
    if (say.code === 'ok') return { checks, point };
    if (t - started > TRY_MS) { onFail('timeout'); started = t; }
  }
}

/**
 * 아직 없는 조명컷을 모두 찍어 [{kind, blob, sha256, bytes, record}]로 돌려준다(빛 순서).
 * have: 이미 올린 컷 종류(drape-*). 화면이 숨겨지면 빛을 끄고, 돌아오면 카메라를 다시 열어 남은 빛부터.
 */
export async function shootDrape({ video, flashEl, ui, signal, onFail = () => {}, have = [] }) {
  const vision = await loadVision();
  const flash = (color) => {
    if (color) { flashEl.style.background = color; flashEl.style.display = 'block'; }
    else flashEl.style.display = 'none';
  };
  const hidden = { v: false };
  const onVis = () => { if (document.visibilityState !== 'visible') { hidden.v = true; flash(null); } };
  document.addEventListener('visibilitychange', onVis);
  const done = new Map();
  let cam = null, lockResult = null, wake = null;
  try {
    let todo = LIGHTS.filter((l) => !have.includes(`drape-${l.id}`));
    while (todo.length) {
      if (!cam) {
        await waitVisible();
        hidden.v = false;
        cam = await openCamera('drape-gray', video);
        ui.setMirror?.(true);
        lockResult = null;
        try { wake = await navigator.wakeLock?.request('screen'); } catch { /* 지원 안 함 */ }
      }
      const base = await waitReady(video, ui, vision, signal, onFail, hidden);
      if (!base) { cam.camera.stop(); cam = null; continue; }
      if (!lockResult) { try { lockResult = await cam.camera.lock(); } catch { lockResult = { lockError: { code: 'lock-failed' } }; } }
      const taken = [];
      for (const [i, l] of todo.entries()) {
        if (signal?.aborted) throw abortError();
        ui.setGuide({ code: 'light', text: `${i + 1}/${todo.length} ${l.name} — 움직이지 마세요` });
        flash(l.hex);
        await sleep(SETTLE_MS);
        if (signal?.aborted) throw abortError();
        if (hidden.v) break;
        await nextFrame(video);
        const lm = vision.face(video, performance.now());
        const now = lm ? judge('face-front', { face: () => lm }, video, 0, viewOf(video, ui)).checks : null;
        // 고개를 돌린 것도 움직임으로 본다(코끝은 그대로여도 정면이 아니면 다시)
        const moved = !lm || !now.face || !now.frontal || Math.hypot(lm[1].x - base.point.x, lm[1].y - base.point.y) > LIMITS.steadyMove * 3;
        if (moved) {
          flash(null);
          onFail('moved');
          ui.setGuide({ code: 'moved', text: '움직였어요. 다시 맞추면 이 빛부터 이어서 찍어요' });
          ui.holdGuide = true; setTimeout(() => { ui.holdGuide = false; }, 2000);
          break;
        }
        const blob = await encodeJpeg(video);
        const regions = sampleRegions(video, lm);
        flash(null);
        taken.push({ l, blob, fitRatio: now.fitRatio, frontal: now.frontal, regions, at: new Date().toISOString(), cam, lock: lockResult });
        await sleep(GAP_MS);
      }
      flash(null);
      if (hidden.v) { cam.camera.stop(); cam = null; }
      // 찍은 사진 검사(빛 순서가 끝난 뒤라 촬영 간격에 영향 없음)
      for (const s of taken) {
        const kind = `drape-${s.l.id}`;
        const m = await measure(s.blob);
        // 이마는 시작 조건 값(색 빛 아래에서는 이마/뺨 밝기 비교가 흔들림), 정면·거리는 빛마다 잰 값
        const checks = { face: true, frontal: s.frontal, forehead: base.checks.forehead, steady: true, fitRatio: s.fitRatio };
        const quality = qualityRecord(kind, checks, m.report, m);
        if (!quality.passed) { onFail(failReason(quality)); continue; }
        const light = { id: s.l.id, hex: s.l.hex, at: s.at, settleMs: SETTLE_MS, regions: s.regions };
        const record = buildRecord(kind, quality, m.report, s.cam, { light });
        record.metadata.cameraLock = s.lock && { controlVerification: s.lock.controlVerification ?? null, lockError: s.lock.lockError ?? null };
        done.set(kind, { kind, blob: s.blob, sha256: m.sha256, bytes: m.bytes, record });
      }
      todo = todo.filter((l) => !done.has(`drape-${l.id}`));
    }
  } finally {
    flash(null);
    document.removeEventListener('visibilitychange', onVis);
    cam?.camera.stop();
    wake?.release?.().catch?.(() => {});
  }
  return LIGHTS.map((l) => done.get(`drape-${l.id}`)).filter(Boolean);
}
