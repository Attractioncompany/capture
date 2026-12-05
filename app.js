// 화면 흐름: 주문번호 → 동의 → 정보 → 안내 → 헤어 칩 → 컷 10장(찍는 즉시 업로드) → 확인·제출.
// 기기에 남기는 값은 주문번호·입력 중인 정보·동의·안내 확인·실패 횟수뿐(사진·토큰 없음).
import { CONSENT_VERSION, FAIL_HELP_AFTER, FUNCTIONS_URL, HAIR_CHIPS, KAKAO_CHAT_URL } from './config.js';
import { checkProfileInput, errorMessage, KIND_LABEL, KINDS, resumeScreen } from './flow.js';
import { createApi } from './api.js';
import { REQUIRED_CHECKS } from './checks.js';
import { openCamera, shootOne } from './shoot.js';
import { shootDrape } from './drape.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const api = createApi(FUNCTIONS_URL);
const KEY = 'capture:v1';
const STEP = { order: 1, consent: 2, profile: 3, notice: 4, hair: 5, 'face-front': 6, 'face-side': 7, drape: 8, 'body-front': 9, 'body-side': 9, review: 10 };
const CAMERA = ['face-front', 'face-side', 'drape', 'body-front', 'body-side'];
const EXAMPLE = { 'face-front': 'ex-face-front.jpg', 'face-side': 'ex-face-side.jpg', drape: 'ex-face-front.jpg', 'body-front': 'ex-body-front.jpg', 'body-side': 'ex-body-side.jpg' };
const TIPS = {
  face: ['밝은 실내에서 흰 벽을 등지고 서 주세요.', '이마가 드러나게 머리를 넘겨 주세요.', '얼굴을 점선 타원에 꽉 차게 맞춰 주세요.', '안경·모자는 벗어 주세요.'],
  'face-side': ['고개만 옆으로 완전히 돌려 주세요. 점선 옆얼굴 모양에 맞추면 돼요.', '귀와 코가 화면 가운데 오게 해 주세요.', '혼자서는 화면이 안 보여요. 다른 사람이 뒤 카메라로 찍어 주거나 삼각대에 세워 두세요.'],
  body: ['휴대폰을 삼각대·거치대에 허리 높이로 똑바로 세워 두거나, 다른 사람이 찍어 주세요.', '2~3걸음 뒤로 가서 머리부터 발끝까지 들어오게 해 주세요.', '몸에 붙는 옷이 체형 진단에 좋아요.'],
};
const CHECK_LABEL = { face: '거리', frontal: '정면', forehead: '이마', steady: '멈춤', profile: '옆모습', body: '자세', fullFrame: '전신', level: '수평' };
const ERR = { nickname: '호칭을 1~20자로 입력해 주세요.', heightCm: '키를 120~220 사이 숫자로 입력해 주세요(소수점 한 자리까지).', email: '이메일 주소 형식을 확인해 주세요.', emailConfirmed: '이메일 주소가 맞는지 확인해 체크해 주세요.' };

// ---- 상태 ----
const S = { orderNumber: '', draft: {}, consents: null, noticeAccepted: false, fails: {}, ...read() };
let token = null, profile = null, submitted = false;
const passed = new Set();          // 서버에 올라간 컷
const retaking = new Set();        // 확인 화면에서 다시 찍기로 고른 컷(재확인 때 서버 목록으로 되살리지 않음)
const thumbs = {};                 // 이번에 찍은 컷 미리보기(메모리만)
let screen = null, run = null, reauthWaiter = null, hairCam = null, paused = null;

function read() { try { return JSON.parse(localStorage.getItem(KEY)) ?? {}; } catch { return {}; } }
function save() { if (!submitted) localStorage.setItem(KEY, JSON.stringify(S)); }

// ---- 화면 전환 ----
function go(name, begin = true) {
  run?.abort(); run = null;
  if (screen === 'hair' && name !== 'hair') { hairCam?.camera.stop(); hairCam = null; }
  screen = name;
  const cam = CAMERA.includes(name);
  for (const s of $$('section[data-screen]')) s.hidden = s.dataset.screen !== (cam ? 'camera' : name);
  document.body.dataset.kind = cam ? name : '';
  document.body.classList.toggle('dark', cam);
  $('#cam').hidden = !cam;
  $('#logo').src = cam ? 'assets/logo-cw.png' : 'assets/logo-cb.png';
  const n = STEP[name];
  $('#step').textContent = n ? `${n} / 10` : '';
  $('#progress').style.width = `${(n ?? 10) * 10}%`;
  scrollTo(0, 0);
  if (begin) ({ consent: showConsent, profile: showProfile, hair: showHair, review: showReview, done: showDone }[name] ?? (cam ? () => shoot(name) : () => {}))();
}
const next = () => go(resumeScreen({ profile: withLocalConsents(profile), noticeAccepted: S.noticeAccepted, passedKinds: [...passed], submitted }));
const withLocalConsents = (p) => (p?.consents || !S.consents ? p : { ...p, consents: S.consents });

// iOS는 화면을 누른 순간에 한 번 말해야 이후 소리 안내가 나온다
function unlockSpeech() { try { globalThis.speechSynthesis?.speak(new SpeechSynthesisUtterance('')); } catch { /* 지원 안 함 */ } }

function toast(text) {
  const t = $('#toast'); t.textContent = text; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, 4000);
}

// 토큰이 만료되면 주문번호 화면으로 돌아가 다시 확인한 뒤 하던 일을 잇는다.
function reauth() {
  go('order');
  $('#order-number').value = S.orderNumber;
  $('#order-msg').textContent = errorMessage('token');
  return new Promise((r) => { reauthWaiter = r; });
}
async function call(fn) {
  for (;;) { const r = await fn(); if (r.status !== 401) return r; await reauth(); }
}

// ---- 1 주문번호 ----
async function start(orderNumber) {
  const btn = $('#order-go'); btn.disabled = true;
  const r = await api.start(orderNumber);
  btn.disabled = false;
  if (!r.ok) {
    if (r.error === 'already-submitted') { submitted = true; localStorage.removeItem(KEY); return go('done'); }
    $('#order-msg').textContent = errorMessage(r.error, r);
    return go('order');
  }
  const num = String(orderNumber).trim();
  if (num !== S.orderNumber) {   // 같은 휴대폰의 다른 주문: 이전 사람의 동의·입력·안내 확인을 쓰지 않는다
    Object.assign(S, { draft: {}, consents: null, noticeAccepted: false, fails: {} });
    passed.clear(); retaking.clear(); for (const k in thumbs) delete thumbs[k];
  }
  S.orderNumber = num; save();
  token = r.data.token; profile = r.data.profile;
  passed.clear();
  for (const k of r.data.passedKinds ?? []) if (!retaking.has(k)) passed.add(k);
  $('#order-msg').textContent = '';
  if (reauthWaiter) { const w = reauthWaiter; reauthWaiter = null; return w(); }
  next();
}
$('#order-go').onclick = () => {
  const v = $('#order-number').value.trim();
  if (!v) { $('#order-msg').textContent = '주문번호를 입력해 주세요.'; return; }
  unlockSpeech();
  start(v);
};

// ---- 2 동의 ----
const consentBoxes = () => $$('[data-consent]');
function syncConsent() {
  const box = Object.fromEntries(consentBoxes().map((b) => [b.dataset.consent, b.checked]));
  $('#c-all').checked = consentBoxes().every((b) => b.checked);
  $('#consent-go').disabled = !(box.service && box.photo && box.store);
  return box;
}
function showConsent() { syncConsent(); }
$('#c-all').onchange = (e) => { for (const b of consentBoxes()) b.checked = e.target.checked; syncConsent(); };
for (const b of consentBoxes()) b.onchange = syncConsent;
$('#consent-go').onclick = () => {
  const box = syncConsent();
  S.consents = { service: true, photo: true, improvement: !!box.improvement, version: CONSENT_VERSION };
  save(); next();
};

// ---- 3 정보 ----
const P = { nickname: '#p-nickname', heightText: '#p-height', email: '#p-email' };
function showProfile() {
  for (const [k, s] of Object.entries(P)) $(s).value = S.draft[k] ?? '';
  $('#p-echo').textContent = $('#p-email').value.trim();
}
for (const [k, s] of Object.entries(P)) {
  $(s).oninput = () => {
    S.draft[k] = $(s).value; save();
    if (k === 'email') { $('#p-echo').textContent = $(s).value.trim(); $('#p-confirm').checked = false; }
  };
}
$('#p-confirm').onchange = () => { $('[data-err="emailConfirmed"]').textContent = ''; };
$('#profile-go').onclick = async () => {
  for (const e of $$('[data-err]')) e.textContent = '';
  $('#profile-msg').textContent = '';
  const c = checkProfileInput({ nickname: $(P.nickname).value, heightText: $(P.heightText).value, email: $(P.email).value, emailConfirmed: $('#p-confirm').checked });
  if (!c.ok) { $(`[data-err="${c.field}"]`).textContent = ERR[c.field]; return; }
  const btn = $('#profile-go'); btn.disabled = true;
  const r = await call(() => api.saveProfile(token, { ...c.value, ...(S.consents ? { consents: S.consents } : {}) }));
  btn.disabled = false;
  if (!r.ok) { $('#profile-msg').textContent = errorMessage(r.error, r); return; }
  profile = r.data.profile; S.draft = {}; save(); next();
};

// ---- 4 안내 ----
$('#n-ok').onchange = (e) => { $('#notice-go').disabled = !e.target.checked; };
$('#notice-go').onclick = () => { unlockSpeech(); S.noticeAccepted = true; save(); next(); };

// ---- 5 헤어 칩 ----
$('#chips').insertAdjacentHTML('beforeend', HAIR_CHIPS.map((c) => `<label style="--c:${c.hex}"><input type="radio" name="hair" value="${c.id}"><span>${c.name}</span></label>`).join(''));
$('#chips').onchange = () => { $('#hair-go').disabled = false; };
async function showHair() {
  const cur = profile?.hairChip && $(`#chips input[value="${profile.hairChip}"]`);
  if (cur) cur.checked = true;
  $('#hair-go').disabled = !$('#chips input:checked');
  try { hairCam = await openCamera('face-front', $('#hair-video')); if (screen !== 'hair') hairCam.camera.stop(); }
  catch { $('#hair-msg').textContent = '카메라를 열지 못했어요. 머리색은 거울을 보고 골라도 괜찮아요.'; }
}
$('#hair-go').onclick = async () => {
  const hairChip = $('#chips input:checked')?.value;
  if (!hairChip) return;
  const btn = $('#hair-go'); btn.disabled = true;
  const r = await call(() => api.saveProfile(token, { hairChip }));
  btn.disabled = false;
  if (!r.ok) { $('#hair-msg').textContent = errorMessage(r.error, r); return; }
  profile = r.data.profile; next();
};

// ---- 6~9 촬영 ----
const video = $('#cam-video');
function cameraUi(kind) {
  const checkKind = kind === 'drape' ? 'face-front' : kind;
  return {
    setGuide: (g) => { $('#say').textContent = g.text; },
    setChecks: (c) => {
      let now = false;
      $('#checks').innerHTML = REQUIRED_CHECKS(checkKind).map((k) => {
        const cls = c[k] ? 'ok' : now ? '' : ((now = true), 'now');
        return `<li class="${cls}">${CHECK_LABEL[k]}</li>`;
      }).join('');
      const full = REQUIRED_CHECKS(checkKind).filter((k) => c[k]).length / REQUIRED_CHECKS(checkKind).length;
      for (const el of document.querySelectorAll('#oval .prog')) el.setAttribute('stroke-dasharray', `${Math.round(full * 100)} 100`);
    },
    countdown: (n) => { const el = $('#countdown'); el.hidden = !n; el.textContent = n || ''; },
    ovalWidthPx: () => $('#oval').getBoundingClientRect().width,
    setMirror: (m) => video.classList.toggle('mirror', m),
    notice: toast,
  };
}
function failCount(kind) {
  const n = S.fails[kind] ?? 0;
  $('#cam-count').textContent = n ? `기준 미달 실패 ${n}회` : '';
  return n;
}
function onFail(kind) {
  return () => {
    S.fails[kind] = (S.fails[kind] ?? 0) + 1; save();
    const n = failCount(kind);
    if (n % FAIL_HELP_AFTER === 0) openTips(kind, true);
  };
}
function openTips(kind, help) {
  const d = $('#tips');
  $('#tips-title').textContent = `${KIND_LABEL[kind] ?? '조명 사진'} 촬영 요령`;
  $('#tips-img').src = `assets/${EXAMPLE[kind]}`;
  $('#tips-img').alt = `${KIND_LABEL[kind] ?? '얼굴 정면'} 예시(AI로 만든 가상 인물)`;
  const list = kind.startsWith('body-') ? TIPS.body : kind === 'face-side' ? TIPS['face-side'] : TIPS.face;
  $('#tips-list').innerHTML = list.map((t) => `<li>${t}</li>`).join('');
  $('#tips-help').hidden = !(help || (S.fails[kind] ?? 0) >= FAIL_HELP_AFTER);
  if (run) { paused = screen; run.abort(); run = null; $('#flash').style.display = 'none'; }   // 창이 빛·화면을 가리므로 촬영을 멈춘다
  if (!d.open) d.showModal();
}
$('#tips').addEventListener('close', () => { if (paused && paused === screen) { paused = null; go(screen); } });
$('#cam-tips').onclick = () => openTips(document.body.dataset.kind, false);
$('#kakao').href = KAKAO_CHAT_URL;

// 앞·뒤 카메라 바꾸기(다른 사람이 찍어 줄 때). 컷마다 기억하고 이 컷을 처음부터 다시 연다.
const facingFor = {};
$('#cam-switch').onclick = () => {
  const kind = document.body.dataset.kind;
  const now = facingFor[kind] ?? (kind.startsWith('body-') ? 'environment' : 'user');
  facingFor[kind] = now === 'user' ? 'environment' : 'user';
  go(screen);
};

async function shoot(kind) {
  const ctl = new AbortController(); run = ctl;
  const ui = cameraUi(kind);
  $('#cam-title').textContent = kind === 'drape' ? '조명 사진 6장' : KIND_LABEL[kind];
  $('#oval').style.display = kind.startsWith('body-') ? 'none' : '';
  $('#g-oval').toggleAttribute('hidden', kind === 'face-side');
  $('#g-side').toggleAttribute('hidden', kind !== 'face-side');
  $('#cam-switch').hidden = kind === 'drape';   // 조명 사진은 화면 빛을 얼굴에 비추므로 앞 카메라만
  $('#frame').hidden = !kind.startsWith('body-');
  $('#cam-retry').hidden = true; $('#why').textContent = ''; $('#checks').innerHTML = '';
  $('#say').textContent = '카메라를 여는 중이에요';
  failCount(kind);
  try {
    const shots = kind === 'drape'
      ? await shootDrape({ video, flashEl: $('#flash'), ui, signal: ctl.signal, onFail: onFail(kind), have: [...passed] })
      : [{ kind, ...(await shootOne({ kind, video, ui, signal: ctl.signal, onFail: onFail(kind), facing: facingFor[kind] })) }];
    if (run === ctl) run = null;
    $('#say').textContent = '사진을 보내는 중이에요';
    for (const s of shots) await upload(s);
  } catch (e) {
    if (e.name === 'AbortError') return;
    $('#say').textContent = '카메라를 열지 못했어요';
    $('#why').textContent = '브라우저 설정에서 이 사이트의 카메라 권한을 허용한 뒤 새로고침해 주세요.';
    return;
  }
  next();
}

// 업로드 주소 받기 → PUT. 실패하면 사진을 들고 "다시 보내기"를 기다린다(누르면 새 주소부터).
async function upload({ kind, blob, sha256, bytes, record }) {
  for (;;) {
    const r = await call(() => api.requestUpload(token, { kind, sha256, bytes, record }));
    const p = r.ok ? await api.putPhoto(r.data.signedUrl, blob) : r;
    const camScreen = kind.startsWith('drape-') ? 'drape' : kind;
    if (screen !== camScreen) go(camScreen, false);   // 재확인 뒤 카메라 화면만 다시 보여 준다(촬영을 새로 시작하지 않음)
    if (p.ok) {
      passed.add(kind); retaking.delete(kind); thumbs[kind] = URL.createObjectURL(blob);
      delete S.fails[camScreen]; save();
      return;
    }
    $('#say').textContent = '사진을 보내지 못했어요';
    $('#why').textContent = p.error === 'upload' || p.error === 'network' ? errorMessage('network') : errorMessage(p.error, p);
    const btn = $('#cam-retry'); btn.hidden = false;
    await new Promise((res) => { btn.onclick = res; });
    btn.hidden = true; $('#why').textContent = ''; $('#say').textContent = '사진을 보내는 중이에요';
  }
}

// ---- 10 확인·제출 ----
const GROUPS = [
  { title: '얼굴', kinds: ['face-front', 'face-side'] },
  { title: '조명 6장', kinds: KINDS.filter((k) => k.startsWith('drape-')), six: true },
  { title: '전신', kinds: ['body-front', 'body-side'] },
];
function showReview() {
  $('#review-groups').innerHTML = GROUPS.map((g, i) => `<div class="group"><div class="head"><b>${g.title}</b><button data-retake="${i}">다시 찍기</button></div>
    <div class="shots${g.six ? ' six' : ''}">${g.kinds.map((k) => `<div class="shot${passed.has(k) ? ' ok' : ''}">${thumbs[k] ? `<img src="${thumbs[k]}" alt="${KIND_LABEL[k]}">` : `<span class="state">${passed.has(k) ? '올림 완료' : '아직 없음'}</span>`}${g.six ? '' : `<span class="cap">${KIND_LABEL[k]}</span>`}</div>`).join('')}</div></div>`).join('');
  for (const b of $$('[data-retake]')) b.onclick = () => { for (const k of GROUPS[b.dataset.retake].kinds) { passed.delete(k); retaking.add(k); } next(); };
  $('#review-email').textContent = profile?.email ?? '';
  $('#submit-go').disabled = !(KINDS.every((k) => passed.has(k)) && profile?.hairChip);
}
$('#submit-go').onclick = async () => {
  const btn = $('#submit-go'); btn.disabled = true; $('#submit-msg').textContent = '';
  const r = await call(() => api.submit(token));
  if (r.ok || r.error === 'already-submitted') { submitted = true; localStorage.removeItem(KEY); return go('done'); }
  if (r.error === 'missing') { for (const k of r.kinds ?? []) passed.delete(k); toast(errorMessage('missing')); return next(); }
  btn.disabled = false; $('#submit-msg').textContent = errorMessage(r.error, r);
};
function showDone() { $('#step').textContent = ''; }

// ---- 시작 ----
// 저장된 주문번호는 채워 두기만 한다(같은 휴대폰의 다른 사람이 이어 찍지 않게, 닫힌 주문으로 잠금 횟수를 쓰지 않게)
$('#order-number').value = S.orderNumber;
go('order');
// 실기기 시험용: ?order=TEST-… 링크는 주문번호 입력 없이 바로 시작한다(TEST- 주문만, 실제 주문번호는 무시)
const testOrder = new URLSearchParams(location.search).get('order')?.trim();
if (testOrder?.startsWith('TEST-')) { $('#order-number').value = testOrder; start(testOrder); }
