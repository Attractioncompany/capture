// 공개 페이지 설정. 비밀값·키는 두지 않는다(함수는 verify_jwt false + CORS 허용 출처로 보호).
export const FUNCTIONS_URL = 'https://qngylynylgqlbidvtbci.supabase.co/functions/v1';
export const KAKAO_CHAT_URL = 'https://pf.kakao.com/_IxkCxon/chat';
export const CONSENT_VERSION = '2026-12-04-draft';   // 대표 확정 전 초안
export const FAIL_HELP_AFTER = 6;
// 대표 확인 전 초안(capture/HAIR-CHIPS.md). id는 서버 규칙 ^[a-z0-9-]{1,20}$
export const HAIR_CHIPS = [
  { id: 'hair-1', name: '블랙', hex: '#2B2725' },
  { id: 'hair-2', name: '다크 브라운', hex: '#3E322B' },
  { id: 'hair-3', name: '내추럴 브라운', hex: '#4F3C2F' },
  { id: 'hair-4', name: '미디엄 브라운', hex: '#5B4433' },
  { id: 'hair-5', name: '라이트 브라운', hex: '#6A4F3A' },
  { id: 'hair-6', name: '밝은 브라운', hex: '#816247' },
  { id: 'hair-7', name: '아주 밝은 색·탈색', hex: '#A18060' },
];
