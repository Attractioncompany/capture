// 출처: total-consulting-mvp 0.9.0 public/photo-quality.js sha256 9712882262f2ffc4 (2026-12-04 복사, 수정 금지)
// Advisory whole-image observations only. These thresholds have not been
// calibrated against real customer photos or diagnostic suitability.
const MAX_EDGE = 512;
const MAX_ORIGINAL_EDGE = 60000;
const ANALYSIS_TIMEOUT_MS = 8000;
const SHA256 = /^[a-f0-9]{64}$/;
const abortError = () => Object.assign(new Error('사진 확인이 취소되었습니다.'), { name: 'AbortError' });
const failure = (code, message) => Object.assign(new Error(message), { code });
const checkAbort = signal => { if (signal?.aborted) throw abortError(); };

/**
 * Measures all RGB pixels, using Rec.709 weights on decoded 8-bit channel code
 * values (0..255), not linear-light luminance. Alpha is not a measured channel.
 * dark/bright are fractions at <=5 / >=250. Standard deviation is in code-value
 * units; variance of the interior four-neighbor Laplacian is in squared units.
 * No edge padding is invented. At least 3x3 and at most 512x512 are required.
 * Uniform images have zero detail; that does not establish camera focus failure.
 */
export function calculatePhotoMetrics(rgba, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 3 || height < 3 ||
      width > MAX_EDGE || height > MAX_EDGE ||
      !(rgba instanceof Uint8ClampedArray || rgba instanceof Uint8Array) || rgba.length !== width * height * 4) {
    throw new RangeError('분석 픽셀은 3~512px 크기의 완전한 RGBA 바이트여야 합니다.');
  }
  const count = width * height;
  const luminance = new Float64Array(count);
  let dark = 0;
  let bright = 0;
  let mean = 0;
  let m2 = 0;
  for (let i = 0; i < count; i++) {
    const offset = i * 4;
    const value = (2126 * rgba[offset] + 7152 * rgba[offset + 1] + 722 * rgba[offset + 2]) / 10000;
    luminance[i] = value;
    if (value <= 5) dark++;
    if (value >= 250) bright++;
    const delta = value - mean;
    mean += delta / (i + 1);
    m2 += delta * (value - mean);
  }
  let detailCount = 0;
  let detailMean = 0;
  let detailM2 = 0;
  for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) {
    const i = y * width + x;
    const laplacian = luminance[i - 1] + luminance[i + 1] + luminance[i - width] + luminance[i + width] - 4 * luminance[i];
    const delta = laplacian - detailMean;
    detailMean += delta / ++detailCount;
    detailM2 += delta * (laplacian - detailMean);
  }
  // The physical bounds also absorb harmless floating-point rounding at extrema.
  return {
    darkFraction: dark / count, brightFraction: bright / count,
    meanLuminance: Math.min(255, Math.max(0, mean)),
    luminanceStdDev: Math.min(127.5, Math.sqrt(Math.max(0, m2 / count))),
    laplacianVariance: Math.min(1040400, Math.max(0, detailM2 / detailCount)),
  };
}

// Browser decoding and hashing cannot always be interrupted. Stop waiting on
// abort/deadline, consume late rejections, and release any bitmap that arrives late.
function waitFor(work, { signal, deadline }, releaseLate) {
  if (signal?.aborted) {
    Promise.resolve(work).then(value => releaseLate?.(value), () => {});
    return Promise.reject(abortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (callback, value) => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      callback(value);
    };
    const cancel = () => finish(reject, abortError());
    timer = setTimeout(() => finish(reject, failure('timeout', '사진 확인 시간이 초과되었습니다.')), Math.max(0, deadline - Date.now()));
    signal?.addEventListener('abort', cancel, { once: true });
    Promise.resolve(work).then(value => {
      if (settled) releaseLate?.(value);
      else finish(resolve, value);
    }, cause => { if (!settled) finish(reject, cause); });
  });
}

async function decodeImage(blob, scope) {
  if (typeof globalThis.createImageBitmap === 'function') {
    try {
      const bitmap = await waitFor(globalThis.createImageBitmap(blob), scope, value => value?.close?.());
      return { image: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close?.() };
    } catch (cause) {
      if (cause.name === 'AbortError' || cause.code === 'timeout') throw cause;
      if (typeof globalThis.Image !== 'function') throw failure('decode-failed', '사진을 해독할 수 없습니다.');
    }
  }
  if (typeof globalThis.Image !== 'function' || typeof globalThis.URL?.createObjectURL !== 'function') {
    throw failure('analysis-unavailable', '이 환경에서 사진 픽셀을 확인할 수 없습니다.');
  }
  const image = new globalThis.Image();
  const url = globalThis.URL.createObjectURL(blob);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    image.onload = image.onerror = null;
    image.src = '';
    globalThis.URL.revokeObjectURL(url);
  };
  try {
    const loaded = new Promise((resolve, reject) => {
      image.onload = () => resolve(image);
      image.onerror = () => reject(failure('decode-failed', '사진을 해독할 수 없습니다.'));
      image.src = url;
    });
    await waitFor(loaded, scope);
    return { image, width: image.naturalWidth, height: image.naturalHeight, release };
  } catch (cause) { release(); throw cause; }
}

/**
 * Hash the unchanged Blob, then inspect only a max-512px whole-image copy.
 * Cancellation throws AbortError; it is never converted to a saved inspection.
 * expectedSha256 detects attachment to another camera Blob. If WebCrypto is
 * unavailable and no previously computed hash exists, fail instead of inventing
 * an unbound report. The caller can keep the pending photo available for retry.
 */
export async function analyzePhotoBlob(blob, { signal, experiment = false, expectedSha256 } = {}) {
  checkAbort(signal);
  if (!blob || typeof blob.arrayBuffer !== 'function' || !Number.isFinite(blob.size)) throw new TypeError('사진 Blob이 필요합니다.');
  if (expectedSha256 !== undefined && !SHA256.test(expectedSha256)) throw failure('photo-hash-mismatch', '사진 식별값을 확인할 수 없습니다.');
  const scope = { signal, deadline: Date.now() + ANALYSIS_TIMEOUT_MS };
  let photoSha256;
  if (globalThis.crypto?.subtle) {
    const bytes = await waitFor(blob.arrayBuffer(), scope);
    const digest = await waitFor(globalThis.crypto.subtle.digest('SHA-256', bytes), scope);
    photoSha256 = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
    if (expectedSha256 !== undefined && photoSha256 !== expectedSha256) throw failure('photo-hash-mismatch', '확인한 사진이 촬영한 원본과 일치하지 않습니다.');
  } else if (expectedSha256) photoSha256 = expectedSha256;
  else throw failure('analysis-unavailable', '이 환경에서 사진 식별값을 계산할 수 없습니다.');
  checkAbort(signal);
  const base = { version: 1, algorithm: 'basic-photo-quality-v1', source: 'client-reported', photoSha256, region: 'whole-image' };
  const unavailable = reason => ({ ...base, status: 'unavailable', reason });
  if (!blob.size) return unavailable('empty-file');
  if (experiment) return { ...base, status: 'not-applicable', reason: 'screen-light-experiment' };
  if (!globalThis.crypto?.subtle) return unavailable('analysis-unavailable');
  let decoded;
  let canvas;
  try {
    decoded = await decodeImage(blob, scope);
    checkAbort(signal);
    const { width, height } = decoded;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
        width > MAX_ORIGINAL_EDGE || height > MAX_ORIGINAL_EDGE) return unavailable('decode-failed');
    const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
    const analysisWidth = Math.max(1, Math.floor(width * scale));
    const analysisHeight = Math.max(1, Math.floor(height * scale));
    if (analysisWidth < 3 || analysisHeight < 3) return unavailable('too-small');
    canvas = typeof globalThis.OffscreenCanvas === 'function'
      ? new globalThis.OffscreenCanvas(analysisWidth, analysisHeight)
      : globalThis.document?.createElement?.('canvas');
    if (!canvas) return unavailable('analysis-unavailable');
    canvas.width = analysisWidth;
    canvas.height = analysisHeight;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return unavailable('analysis-unavailable');
    context.drawImage(decoded.image, 0, 0, analysisWidth, analysisHeight);
    const metrics = calculatePhotoMetrics(context.getImageData(0, 0, analysisWidth, analysisHeight).data, analysisWidth, analysisHeight);
    checkAbort(signal);
    if (Date.now() >= scope.deadline) return unavailable('timeout');
    return { ...base, status: 'checked', originalWidth: width, originalHeight: height, analysisWidth, analysisHeight, metrics };
  } catch (cause) {
    if (cause.name === 'AbortError') throw cause;
    const reason = ['decode-failed', 'analysis-unavailable', 'timeout'].includes(cause.code) ? cause.code : 'analysis-unavailable';
    return unavailable(reason);
  } finally {
    decoded?.release();
    if (canvas) { canvas.width = 0; canvas.height = 0; }
  }
}

/** Advisory heuristics, not a score, pass/fail gate, blur diagnosis or face test. */
export function qualityFindings(report) {
  if (report?.status !== 'checked' || !report.metrics) return [];
  const findings = [];
  if (Math.min(report.originalWidth, report.originalHeight) < 480) findings.push({ code: 'small-image', message: '사진의 짧은 쪽이 480px보다 작습니다. 가능하면 더 큰 크기로 다시 촬영해 주세요.' });
  if (report.metrics.darkFraction >= 0.4) findings.push({ code: 'dark-clipping', message: '사진 전체에서 매우 어두운 부분이 많습니다. 피사체가 잘 보이는지 확인해 주세요.' });
  if (report.metrics.brightFraction >= 0.4) findings.push({ code: 'bright-clipping', message: '사진 전체에서 매우 밝은 부분이 많습니다. 밝은 부분의 세부가 보이는지 확인해 주세요.' });
  if (report.metrics.laplacianVariance < 20) findings.push({ code: 'limited-detail', message: '사진 전체의 세부 변화가 적습니다. 균일한 배경이나 단색 사진도 같은 결과가 나와 초점 불량으로 확정할 수 없습니다. 필요한 부분이 잘 보이는지 확인해 주세요.' });
  return findings;
}
