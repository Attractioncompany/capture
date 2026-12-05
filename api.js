// 1단계 함수 3개 호출 + 서명 주소 PUT. 요청 헤더는 content-type 하나뿐(CORS 허용 헤더).
const fail = (status, body) => {
  const r = { ok: false, status, error: typeof body?.error === 'string' ? body.error : 'server' };
  for (const k of ['retryAfterSec', 'codes', 'kinds']) if (body?.[k] !== undefined) r[k] = body[k];
  return r;
};

export function createApi(baseUrl, fetchImpl = globalThis.fetch, { postMs = 20000, putMs = 60000 } = {}) {
  const base = baseUrl.replace(/\/+$/, '');
  async function post(fn, body) {
    let res, data;
    try {
      res = await fetchImpl(`${base}/${fn}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(postMs) });
      data = await res.json();
    } catch {
      return { ok: false, status: 0, error: 'network' };
    }
    return res.ok ? { ok: true, data } : fail(res.status, data);
  }
  return {
    start: (orderNumber) => post('capture-session', { action: 'start', orderNumber: String(orderNumber ?? '').trim() }),
    saveProfile: (token, fields) => post('capture-session', { action: 'profile', token, ...fields }),
    requestUpload: (token, { kind, sha256, bytes, record } = {}) => post('capture-upload', { token, kind, sha256, bytes, record }),
    submit: (token) => post('capture-submit', { token }),
    async putPhoto(signedUrl, blob) {
      try {
        const res = await fetchImpl(signedUrl, { method: 'PUT', headers: { 'content-type': 'image/jpeg', 'cache-control': 'max-age=0' }, body: blob, signal: AbortSignal.timeout(putMs) });
        await res.arrayBuffer().catch(() => {});
        return res.ok ? { ok: true, data: {} } : { ok: false, status: res.status, error: 'upload' };
      } catch {
        return { ok: false, status: 0, error: 'network' };
      }
    },
  };
}
