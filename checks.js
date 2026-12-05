// 순수 판정 규칙. 좌표는 MediaPipe 정규화 좌표(0~1). 실기기 조정은 LIMITS·FACE_FIT만 바꾼다.
export const FACE_FIT = { min: 0.88, max: 1.25 };
export const LIMITS = {
  frontalYaw: 0.08, rollDeg: 8, foreheadRatio: 0.7, profileVisGap: 0.5,
  bodyMargin: 0.02, bodyAxisDeg: 3, frontShoulderMin: 0.5, sideShoulderMax: 0.3,
  steadyMs: 700, steadyMove: 0.006,
};
// 서버 rules.ts와 같은 값
const QUALITY = { minSide: 480, maxSide: 2400, maxDark: 0.4, maxBright: 0.4, minDetail: 20 };
const FACE_CHECKS = ['face', 'frontal', 'forehead', 'steady'];
const BODY_CHECKS = ['body', 'fullFrame', 'level', 'steady'];
export const REQUIRED_CHECKS = (kind) =>
  kind === 'face-side' ? ['face', 'profile', 'steady'] : kind.startsWith('body-') ? BODY_CHECKS : FACE_CHECKS;
const usesFit = (kind) => kind === 'face-front' || kind.startsWith('drape-');
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const deg = (rad) => (rad * 180) / Math.PI;

export function faceFront(lm, g) {
  if (!lm) return { face: false, frontal: false, forehead: false, fitRatio: null, roll: null };
  const L = lm[234], R = lm[454];
  const px = Math.hypot((R.x - L.x) * g.videoW, (R.y - L.y) * g.videoH) * g.displayScale;
  const fitRatio = Math.round((px / g.ovalWidthPx) * 100) / 100;
  const faceW = Math.abs(R.x - L.x);
  const yaw = faceW ? Math.abs(lm[1].x - (L.x + R.x) / 2) / faceW : 1;
  const a = Math.abs(deg(Math.atan2((lm[263].y - lm[33].y) * g.videoH, (lm[263].x - lm[33].x) * g.videoW)));
  const roll = Math.round(Math.min(a, 180 - a) * 10) / 10;
  return {
    face: fitRatio >= FACE_FIT.min && fitRatio <= FACE_FIT.max,
    frontal: yaw <= LIMITS.frontalYaw && roll <= LIMITS.rollDeg,
    forehead: num(g.foreheadLuma) && num(g.cheekLuma) && g.foreheadLuma >= LIMITS.foreheadRatio * g.cheekLuma,
    fitRatio, roll,
  };
}

export function faceSide(pose) {
  if (!pose) return { face: false, profile: false };
  const n = pose[0];
  return {
    face: n.visibility >= 0.5 && n.x >= 0.2 && n.x <= 0.8,
    profile: Math.abs((pose[7].visibility ?? 0) - (pose[8].visibility ?? 0)) >= LIMITS.profileVisGap,
  };
}

const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
export function body(kind, pose, aspect = 0.75) {
  if (!pose) return { body: false, fullFrame: false, level: false };
  const m = LIMITS.bodyMargin, inside = (v) => v >= m && v <= 1 - m;
  const sh = mid(pose[11], pose[12]), hip = mid(pose[23], pose[24]), ank = mid(pose[27], pose[28]);
  // 정수리는 랜드마크가 없어 코 위로 (어깨-코 거리)의 0.6만큼으로 어림한다. 발꿈치·발끝(29~32)은 보임 정도와 상관없이 화면 안이어야 한다.
  const headTop = pose[0].y - 0.6 * (sh.y - pose[0].y);
  const fullFrame = [0, 11, 12, 23, 24, 27, 28].every((i) => pose[i].visibility >= 0.5 && inside(pose[i].x) && inside(pose[i].y))
    && headTop >= m && [29, 30, 31, 32].every((i) => inside(pose[i].x) && inside(pose[i].y));
  const level = deg(Math.atan2(Math.abs(ank.x - sh.x) * aspect, Math.abs(ank.y - sh.y))) <= LIMITS.bodyAxisDeg;
  const shoulderW = Math.hypot((pose[11].x - pose[12].x) * aspect, pose[11].y - pose[12].y);
  const torso = Math.hypot((sh.x - hip.x) * aspect, sh.y - hip.y) || 1;
  const ratio = shoulderW / torso;
  const facing = kind === 'body-side' ? ratio <= LIMITS.sideShoulderMax : ratio >= LIMITS.frontShoulderMin;
  return { body: facing, fullFrame, level };
}

export function createSteady({ ms = LIMITS.steadyMs, move = LIMITS.steadyMove } = {}) {
  let anchor = null;
  return {
    push(t, x, y) {
      if (!anchor || Math.hypot(x - anchor.x, y - anchor.y) > move) anchor = { t, x, y };
      return t - anchor.t >= ms;
    },
    reset() { anchor = null; },
  };
}

const say = (code, text) => ({ code, text });
const STEADY = say('steady', '그대로 잠시 멈춰 주세요');
export function guidance(kind, c) {
  if (kind === 'face-side') {
    if (!c.face) return say('side-face', '코와 귀가 화면 가운데 오게 해 주세요');
    if (!c.profile) return say('profile', '고개를 옆으로 완전히 돌려 주세요');
  } else if (kind.startsWith('body-')) {
    if (!c.body) return kind === 'body-side' ? say('body', '옆으로 돌아서 주세요') : say('body', '휴대폰을 정면으로 봐 주세요');
    if (!c.fullFrame) return say('fullFrame', '머리부터 발끝까지 화면에 들어오게 뒤로 가 주세요');
    if (!c.level) return say('level', '휴대폰을 똑바로 세워 주세요');
  } else {
    if (!c.face) {
      if (!num(c.fitRatio)) return say('no-face', '얼굴을 점선 타원 안에 맞춰 주세요');
      if (c.fitRatio < FACE_FIT.min) return say('closer', '조금 더 가까이 와 주세요');
      if (c.fitRatio > FACE_FIT.max) return say('farther', '조금만 뒤로 가 주세요');
    }
    if (!c.frontal) return say('frontal', '화면을 똑바로 봐 주세요');
    if (!c.forehead) return say('forehead', '머리카락이 이마를 가려요. 머리를 넘겨 주세요');
  }
  if (!c.steady) return STEADY;
  return say('ok', '좋아요. 움직이지 마세요');
}

// 서버 checkQuality와 같은 규칙으로 passed를 계산해 업로드 기록을 만든다.
export function qualityRecord(kind, checks, report, { width, height }) {
  const m = report?.metrics ?? {};
  const metrics = { darkFraction: m.darkFraction, brightFraction: m.brightFraction, laplacianVariance: m.laplacianVariance };
  const req = REQUIRED_CHECKS(kind);
  const picked = Object.fromEntries(req.map((k) => [k, checks[k] === true]));
  const out = { passed: false, width, height, metrics, checks: picked };
  if (usesFit(kind)) out.fitRatio = checks.fitRatio;
  out.passed = num(width) && num(height) && Math.min(width, height) >= QUALITY.minSide && Math.max(width, height) <= QUALITY.maxSide
    && num(m.darkFraction) && m.darkFraction <= QUALITY.maxDark
    && num(m.brightFraction) && m.brightFraction <= QUALITY.maxBright
    && num(m.laplacianVariance) && m.laplacianVariance >= QUALITY.minDetail
    && req.every((k) => picked[k])
    && (!usesFit(kind) || (num(checks.fitRatio) && checks.fitRatio >= FACE_FIT.min && checks.fitRatio <= FACE_FIT.max));
  return out;
}

// 재검사 실패 이유 한 가지(실패 기록·안내용). 통과면 null.
export function failReason(rec) {
  if (rec.passed) return null;
  const { width: w, height: h, metrics: m } = rec;
  if (!num(w) || !num(h) || Math.min(w, h) < QUALITY.minSide || Math.max(w, h) > QUALITY.maxSide) return 'size';
  if (!num(m.darkFraction) || m.darkFraction > QUALITY.maxDark) return 'dark';
  if (!num(m.brightFraction) || m.brightFraction > QUALITY.maxBright) return 'bright';
  if (!num(m.laplacianVariance) || m.laplacianVariance < QUALITY.minDetail) return 'detail';
  const broken = Object.entries(rec.checks).find(([, v]) => !v);
  if (broken) return broken[0];
  return 'fit';
}
