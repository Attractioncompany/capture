// 컷 1장: 카메라 → 실시간 판정·안내 → 자동 촬영 → JPEG → 찍힌 사진으로 재검사 → 업로드 기록.
import { initializeCamera } from './vendor/camera.js';
import { analyzePhotoBlob } from './vendor/photo-quality.js';
import { loadVision } from './vision.js';
import { body, createSteady, faceFront, faceSide, failReason, guidance, qualityRecord } from './checks.js';

const APP_VERSION = 'capture-page-1';
const TRY_MS = 15000;      // 이 시간 동안 통과 못 하면 실패 1회
const MAX_SIDE = 2400;
const isFaceKind = (k) => k === 'face-front' || k.startsWith('drape-');
const abortError = () => Object.assign(new Error('촬영이 취소되었습니다.'), { name: 'AbortError' });

// 새 프레임을 기다리되 1초를 넘기지 않는다(카메라가 멈춰도 화면이 굳지 않게)
export const nextFrame = (video) => new Promise((r) => {
  const t = setTimeout(r, 1000), done = () => { clearTimeout(t); r(); };
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(done); else requestAnimationFrame(done);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 카메라 열기. 기본은 얼굴=전면, 전신=후면이고 facing으로 바꿀 수 있다. 후면을 못 열면 전면으로 바꾼다.
export async function openCamera(kind, video, facing) {
  const want = facing ?? (kind.startsWith('body-') ? 'environment' : 'user');
  try {
    return { camera: await initializeCamera(video, { facingMode: want }), facing: want, fellBack: false };
  } catch (e) {
    if (want !== 'environment' || e.code !== 'camera-unsupported') throw e;
    return { camera: await initializeCamera(video, { facingMode: 'user' }), facing: 'user', fellBack: true };
  }
}

// 영상 프레임·이미지를 긴 변 2400 이하 JPEG(0.92)로. 캔버스 출력이라 EXIF 없음.
export async function encodeJpeg(source) {
  const w0 = source.videoWidth || source.width, h0 = source.videoHeight || source.height;
  const s = Math.min(1, MAX_SIDE / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.round(w0 * s); c.height = Math.round(h0 * s);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
  if (!blob) throw new Error('JPEG을 만들지 못했습니다.');
  return blob;
}

export async function measure(blob) {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  const report = await analyzePhotoBlob(blob, { expectedSha256: sha256 });
  return { sha256, bytes: blob.size, report, width: report.originalWidth, height: report.originalHeight };
}

// 이마(151)·볼(50·280) 둘레 작은 사각형의 평균 휘도. 축소 캔버스(긴 변 256)에서 계산.
const lumaCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
export function regionLumas(source, lm) {
  const w0 = source.videoWidth || source.width, h0 = source.videoHeight || source.height;
  const s = 256 / Math.max(w0, h0), w = Math.max(1, Math.round(w0 * s)), h = Math.max(1, Math.round(h0 * s));
  lumaCanvas.width = w; lumaCanvas.height = h;
  const g = lumaCanvas.getContext('2d', { willReadFrequently: true });
  g.drawImage(source, 0, 0, w, h);
  const half = Math.max(1, Math.round(w * 0.02));
  const at = (p) => {
    const x = Math.round(p.x * w), y = Math.round(p.y * h);
    const x0 = Math.max(0, x - half), y0 = Math.max(0, y - half), x1 = Math.min(w, x + half), y1 = Math.min(h, y + half);
    if (x1 <= x0 || y1 <= y0) return NaN;
    const d = g.getImageData(x0, y0, x1 - x0, y1 - y0).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    return sum / (d.length / 4);
  };
  return { foreheadLuma: at(lm[151]), cheekLuma: (at(lm[50]) + at(lm[280])) / 2 };
}

// 현재 프레임(또는 찍은 사진)의 판정값. steady는 호출하는 쪽이 붙인다.
export function judge(kind, vision, source, t, view) {
  const vw = source.videoWidth || source.width, vh = source.videoHeight || source.height;
  if (kind === 'face-side') {
    const pose = vision.pose(source, t);
    return { checks: faceSide(pose), point: pose?.[0] ?? null };
  }
  if (kind.startsWith('body-')) {
    const pose = vision.pose(source, t);
    const point = pose ? { x: (pose[23].x + pose[24].x) / 2, y: (pose[23].y + pose[24].y) / 2 } : null;
    return { checks: body(kind, pose, vw / vh), point };
  }
  const lm = vision.face(source, t);
  const g = { videoW: vw, videoH: vh, ovalWidthPx: view.ovalWidthPx, displayScale: view.displayScale, ...(lm ? regionLumas(source, lm) : {}) };
  return { checks: faceFront(lm, g), point: lm?.[1] ?? null };
}

// 화면에 보이는 크기와 원본 영상 크기의 비(object-fit: cover)
export function viewOf(video, ui) {
  const R = video.getBoundingClientRect();
  return { displayScale: Math.max(R.width / video.videoWidth, R.height / video.videoHeight), ovalWidthPx: ui.ovalWidthPx?.() ?? R.width * 0.64 };
}

let lastSpoken = { text: '', at: 0 };
export function speak(text) {
  const synth = globalThis.speechSynthesis;
  if (!synth || (text === lastSpoken.text && performance.now() - lastSpoken.at < 4000)) return;
  lastSpoken = { text, at: performance.now() };
  synth.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'ko-KR';
  synth.speak(u);
}

export const waitVisible = () => new Promise((r) => {
  if (document.visibilityState === 'visible') return r();
  const on = () => { if (document.visibilityState === 'visible') { document.removeEventListener('visibilitychange', on); r(); } };
  document.addEventListener('visibilitychange', on);
});

export function buildRecord(kind, quality, report, cam, extra = {}) {
  let camera = null;
  try { camera = cam.camera.inspect(); } catch { /* 멈춘 카메라 */ }
  const purpose = kind === 'face-front' ? 'color-reference' : kind.startsWith('drape-') ? 'drape-light' : 'shape-reference';
  return {
    quality,
    metadata: {
      source: 'tool', kind, appVersion: APP_VERSION, capturedAt: new Date().toISOString(),
      purpose,
      // 운영앱 captureData가 읽는 출처: 영상 프레임을 캔버스로 JPEG화한 것(원본 사진 아님)
      captureSource: 'canvas-video-frame', original: { transformed: true, provenance: 'browser-encoded-video-frame' },
      ...(purpose === 'drape-light' ? {} : { captureProfile: { id: purpose } }),
      facingMode: cam.facing, cameraFallback: cam.fellBack, camera,
      screen: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
    },
    photoQuality: report,
    ...extra,
  };
}

/**
 * 통과한 사진 1장을 돌려준다. 미달이면 onFail(이유) 후 같은 컷을 처음부터.
 * facing: 'user'|'environment' (없으면 컷 기본값)
 * ui = { setGuide({code,text}), setChecks(checks), countdown(n), ovalWidthPx(), setMirror?(bool), notice?(text) }
 */
export async function shootOne({ kind, video, ui, signal, onFail = () => {}, facing }) {
  const vision = await loadVision();
  const isBody = kind.startsWith('body-');
  let wake = null;
  try { wake = await navigator.wakeLock?.request('screen'); } catch { /* 지원 안 함 */ }
  try {
    for (;;) {
      if (signal?.aborted) throw abortError();
      await waitVisible();
      const cam = await openCamera(kind, video, facing);
      ui.setMirror?.(cam.facing === 'user');
      if (cam.fellBack) ui.notice?.('후면 카메라를 열 수 없어 앞 카메라로 찍어요');
      const hidden = { v: false };
      const onVis = () => { if (document.visibilityState !== 'visible') hidden.v = true; };
      document.addEventListener('visibilitychange', onVis);
      try {
        const shot = await attempt(kind, video, ui, vision, cam, isBody, signal, onFail, hidden);
        if (shot) return shot;
      } finally {
        document.removeEventListener('visibilitychange', onVis);
        cam.camera.stop();
      }
    }
  } finally {
    wake?.release?.().catch?.(() => {});
  }
}

// 카메라 한 번 연 동안의 시도. 사진을 얻으면 돌려주고, 화면이 숨겨지면 null(카메라를 다시 연다).
async function attempt(kind, video, ui, vision, cam, isBody, signal, onFail, hidden) {
  const steady = createSteady();
  let started = performance.now();
  for (;;) {
    if (signal?.aborted) throw abortError();
    if (hidden.v) return null;
    await nextFrame(video);
    if (!video.videoWidth) continue;
    const t = performance.now();
    const view = viewOf(video, ui);
    const { checks, point } = judge(kind, vision, video, t, view);
    checks.steady = point ? steady.push(t, point.x, point.y) : (steady.reset(), false);
    const say = guidance(kind, checks);
    ui.setChecks(checks); ui.setGuide(say);
    if (isBody) speak(say.text);
    if (t - started > TRY_MS) { onFail('timeout'); started = t; }
    if (say.code !== 'ok') continue;

    if (isBody) {
      for (const n of [3, 2, 1]) { ui.countdown(n); speak(String(n)); await sleep(1000); if (signal?.aborted) throw abortError(); }
      ui.countdown(0);
    }
    // 찍는 순간의 프레임으로 다시 판정
    await nextFrame(video);
    const blob = await encodeJpeg(video);
    if (hidden.v) return null;
    const m = await measure(blob);
    const bmp = await createImageBitmap(blob);
    const re = judge(kind, vision, bmp, performance.now(), view).checks;
    bmp.close?.();
    re.steady = checks.steady;
    const quality = qualityRecord(kind, re, m.report, m);
    if (!quality.passed) {
      onFail(failReason(quality));
      steady.reset(); started = performance.now();
      continue;
    }
    return { blob, sha256: m.sha256, bytes: m.bytes, record: buildRecord(kind, quality, m.report, cam) };
  }
}
