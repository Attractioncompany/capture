// 순수 규칙: 화면 순서·재개 위치·입력 검사·오류 문구. DOM 없음.
export const KINDS = ['face-front', 'face-side', 'drape-gray', 'drape-white', 'drape-orange', 'drape-blue', 'drape-yellow', 'drape-magenta', 'body-front', 'body-side'];
export const DRAPE_KINDS = KINDS.filter((k) => k.startsWith('drape-'));
export const KIND_LABEL = {
  'face-front': '얼굴 정면', 'face-side': '얼굴 측면',
  'drape-gray': '조명 · 회색', 'drape-white': '조명 · 화이트', 'drape-orange': '조명 · 웜 오렌지',
  'drape-blue': '조명 · 쿨 블루', 'drape-yellow': '조명 · 웜 옐로', 'drape-magenta': '조명 · 쿨 마젠타',
  'body-front': '전신 정면', 'body-side': '전신 측면',
};
export const SCREENS = ['order', 'consent', 'profile', 'notice', 'hair', 'face-front', 'face-side', 'drape', 'body-front', 'body-side', 'review', 'done'];

export function resumeScreen({ profile, noticeAccepted, passedKinds, submitted }) {
  if (submitted) return 'done';
  if (!profile?.consents) return 'consent';
  if (!profile.nickname || !profile.heightCm || !profile.email) return 'profile';
  if (!noticeAccepted) return 'notice';
  if (!profile.hairChip) return 'hair';
  const missing = KINDS.find((k) => !passedKinds.includes(k));
  if (!missing) return 'review';
  return missing.startsWith('drape-') ? 'drape' : missing;
}

// 서버 validateProfile과 같은 규칙
export function checkProfileInput({ nickname, heightText, email, emailConfirmed }) {
  const n = String(nickname ?? '').trim();
  if (n.length < 1 || n.length > 20) return { ok: false, field: 'nickname' };
  const t = String(heightText ?? '').trim();
  const h = Number(t);
  if (!/^\d{3}(\.\d)?$/.test(t) || h < 120 || h > 220) return { ok: false, field: 'heightCm' };
  const e = String(email ?? '').trim();
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) return { ok: false, field: 'email' };
  if (emailConfirmed !== true) return { ok: false, field: 'emailConfirmed' };
  return { ok: true, value: { nickname: n, heightCm: h, email: e } };
}

const MESSAGES = {
  'not-found': '주문번호를 찾지 못했어요. 스마트스토어 주문 상세의 주문번호를 그대로 입력해 주세요.',
  'already-submitted': '이미 사진 제출을 마친 주문이에요. 리포트가 준비되면 안내해 드릴게요.',
  'not-open': '촬영 기간이 지났어요. 카카오톡 채널로 문의해 주세요.',
  token: '접속이 끊겨 주문번호를 다시 확인할게요. 입력한 내용과 찍은 사진은 그대로 있어요.',
  network: '인터넷 연결이 불안정해요. 연결을 확인하고 다시 시도해 주세요.',
  server: '잠시 문제가 생겼어요. 조금 뒤에 다시 시도해 주세요.',
  'profile-required': '촬영 전에 동의와 정보 입력을 먼저 마쳐 주세요.',
  missing: '아직 찍지 않은 사진이 있어요. 남은 사진부터 찍어 주세요.',
  quality: '사진이 기준을 통과하지 못했어요. 다시 찍어 주세요.',
};
export function errorMessage(code, extra = {}) {
  if (code === 'locked') {
    const min = Math.max(1, Math.ceil((extra.retryAfterSec ?? 900) / 60));
    return `여러 번 틀려 잠시 잠겼어요. ${min}분 뒤에 다시 시도해 주세요.`;
  }
  return MESSAGES[code] ?? MESSAGES.server;
}
