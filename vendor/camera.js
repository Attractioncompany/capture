// 출처: total-consulting-mvp 0.9.0 public/camera.js sha256 e932b3fc104d3ed2 (2026-12-04 복사, 수정 금지)
// Browser and Node share the policy functions. Hardware is inspected per selected track.
const CONTROLS = {
  exposure: { mode: 'exposureMode', values: ['exposureTime', 'iso'] },
  whiteBalance: { mode: 'whiteBalanceMode', values: ['colorTemperature'] },
  focus: { mode: 'focusMode', values: ['focusDistance'] },
};
const clone = value => JSON.parse(JSON.stringify(value ?? {}));
const finite = value => typeof value === 'number' && Number.isFinite(value);
const error = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });

export function evaluateCapabilities(capabilities, supportedConstraints = {}) {
  const controls = {};
  const unsupportedControls = [];
  const unverifiedControls = [];
  for (const [name, control] of Object.entries(CONTROLS)) {
    let status = 'supported';
    if (!capabilities) status = 'unverified';
    else if (!supportedConstraints[control.mode] || !capabilities[control.mode]?.includes('manual') ||
      control.values.some(key => !supportedConstraints[key] || !capabilities[key])) status = 'unsupported';
    controls[name] = { status, modeKey: control.mode, valueKeys: control.values };
    if (status === 'unsupported') unsupportedControls.push(name);
    if (status === 'unverified') unverifiedControls.push(name);
  }
  return { controls, unsupportedControls, unverifiedControls,
    manualControlSupported: unsupportedControls.length === 0 && unverifiedControls.length === 0 };
}

export function compareSettings(requested = {}, actual = {}) {
  const fields = {};
  for (const [key, expected] of Object.entries(requested)) {
    const observed = actual[key];
    const equal = finite(expected) && finite(observed)
      ? Math.abs(expected - observed) <= Math.max(1e-6, Math.abs(expected) * 1e-6)
      : expected === observed;
    fields[key] = { requested: expected, actual: observed ?? null,
      status: observed === undefined || observed === null ? 'unverified' : equal ? 'verified' : 'mismatch' };
  }
  return { fields, verified: Object.keys(fields).length > 0 && Object.values(fields).every(field => field.status === 'verified') };
}

export function nativeBridgeStatus(bridge = globalThis.ControlledCaptureBridge) {
  const connected = bridge?.version === 1 && ['inspect', 'lock', 'capture'].every(key => typeof bridge[key] === 'function');
  return { connected, status: connected ? 'adapter-available' : 'not-connected', contractVersion: 1,
    realDeviceValidation: 'unverified' };
}

function snapshot(track, method) {
  try { return typeof track[method] === 'function' ? clone(track[method]()) : null; }
  catch { return null; }
}

async function encodeOriginal(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let start = 0; start < bytes.length; start += 8192) binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  const imageBase64 = globalThis.btoa(binary);
  let sha256 = null;
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    sha256 = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
  }
  return { imageBase64, byteLength: bytes.length, sha256 };
}

/** Third argument substitutes only browser/hardware boundaries for automated tests. */
export async function initializeCamera(video, { facingMode = 'user' } = {}, environment = {}) {
  if (!['user', 'environment'].includes(facingMode)) throw error('invalid-camera', '전면 또는 후면 카메라를 선택해 주세요.');
  const mediaDevices = environment.mediaDevices ?? globalThis.navigator?.mediaDevices;
  if (!mediaDevices?.getUserMedia) throw error('camera-unavailable', '이 환경에서 카메라를 사용할 수 없습니다. HTTPS 또는 localhost에서 다시 열어 주세요.');
  const ImageCaptureClass = 'ImageCaptureClass' in environment ? environment.ImageCaptureClass : globalThis.ImageCapture;
  const now = environment.now ?? (() => new Date().toISOString());
  const bridge = nativeBridgeStatus('nativeBridge' in environment ? environment.nativeBridge : globalThis.ControlledCaptureBridge);
  let stream;
  try {
    stream = await mediaDevices.getUserMedia({ audio: false, video: { facingMode: { exact: facingMode },
      width: { ideal: 1080 }, height: { ideal: 1440 } } });
  } catch (cause) {
    const code = cause.name === 'NotAllowedError' ? 'permission-denied'
      : cause.name === 'NotFoundError' || cause.name === 'OverconstrainedError' ? 'camera-unsupported' : 'camera-unavailable';
    const message = code === 'permission-denied' ? '카메라 사용 권한을 허용한 뒤 다시 시도해 주세요.'
      : code === 'camera-unsupported' ? '선택한 카메라를 사용할 수 없습니다. 다른 카메라를 선택해 주세요.' : '카메라를 열지 못했습니다. 다른 앱의 카메라 사용을 확인해 주세요.';
    throw error(code, message, cause);
  }
  const track = stream.getVideoTracks()[0];
  if (!track) { stream.getTracks().forEach(item => item.stop()); throw error('camera-unavailable', '촬영 가능한 카메라가 없습니다.'); }
  let stopped = false;
  let requestedSettings = {};
  let lockAttempted = false;
  let lockError = null;
  const supportedConstraints = clone(mediaDevices.getSupportedConstraints?.() ?? {});
  const capabilities = snapshot(track, 'getCapabilities');
  const capabilityAssessment = evaluateCapabilities(capabilities, supportedConstraints);
  let photoCapture = null;
  try { if (ImageCaptureClass) photoCapture = new ImageCaptureClass(track); } catch { /* explicit fallback below */ }
  const hasStillPhoto = typeof photoCapture?.takePhoto === 'function';

  function ensureLive() {
    if (stopped || track.readyState === 'ended') throw error('camera-stopped', '카메라가 종료되었습니다. 다시 열어 주세요.');
  }
  function inspect() {
    const actualSettings = snapshot(track, 'getSettings') ?? {};
    const comparison = compareSettings(requestedSettings, actualSettings);
    const cameraSelectionVerification = !actualSettings.facingMode ? 'unverified'
      : actualSettings.facingMode === facingMode ? 'verified' : 'mismatch';
    const complete = Object.values(CONTROLS).every(control =>
      requestedSettings[control.mode] === 'manual' && control.values.every(key => finite(requestedSettings[key])));
    const controlVerification = capabilityAssessment.unsupportedControls.length || !hasStillPhoto ? 'unsupported'
      : capabilityAssessment.manualControlSupported && complete && lockAttempted && !lockError && comparison.verified && cameraSelectionVerification === 'verified' ? 'verified' : 'unverified';
    return {
      facingModeRequested: facingMode, selectedCamera: { label: track.label ?? '', deviceId: actualSettings.deviceId ?? null,
        facingMode: actualSettings.facingMode ?? null },
      supportedConstraints: clone(supportedConstraints), capabilities: clone(capabilities), requestedSettings: clone(requestedSettings),
      actualSettings, controlStatus: clone(capabilityAssessment.controls), comparison, controlVerification, cameraSelectionVerification,
      unsupportedControls: [...capabilityAssessment.unsupportedControls], unverifiedControls: [...capabilityAssessment.unverifiedControls],
      measurementSupported: controlVerification === 'verified', lockAttempted, lockError, stillPhotoAvailable: hasStillPhoto,
      nativeBridge: bridge, verificationScope: 'browser-reported-track-settings', realDeviceValidation: 'unverified',
    };
  }

  async function lock() {
    ensureLive();
    const baseline = snapshot(track, 'getSettings') ?? {};
    requestedSettings = {};
    for (const [name, control] of Object.entries(CONTROLS)) {
      if (capabilityAssessment.controls[name].status !== 'supported' || control.values.some(key => !finite(baseline[key]))) continue;
      requestedSettings[control.mode] = 'manual';
      for (const key of control.values) requestedSettings[key] = baseline[key];
    }
    lockAttempted = true;
    lockError = null;
    if (Object.keys(requestedSettings).length && typeof track.applyConstraints === 'function') {
      try { await track.applyConstraints(Object.fromEntries(Object.entries(requestedSettings).map(([key, value]) => [key, { exact: value }]))); }
      catch (cause) { lockError = { name: cause.name ?? 'Error', code: 'constraints-rejected' }; }
    } else lockError = { code: 'settings-unavailable' };
    return inspect();
  }

  async function capture({ experiment } = {}) {
    ensureLive();
    if (experiment) {
      if (experiment.consent !== true) throw error('experiment-consent-required', '색광 실험에 동의한 뒤 촬영해 주세요.');
      if (experiment.environmentNote != null && (typeof experiment.environmentNote !== 'string' || experiment.environmentNote.length > 2000))
        throw error('invalid-experiment-environment', '주변 환경 메모는 2,000자 이내로 입력해 주세요.');
      if (experiment.displayApplied != null && !['css-requested-not-instrument-verified', 'native-requested-not-instrument-verified', 'not-applied', 'unverified'].includes(experiment.displayApplied))
        throw error('invalid-experiment-display-status', '화면 색광의 적용 상태를 확인할 수 없습니다. 다시 촬영해 주세요.');
    }
    const time = now();
    const before = inspect();
    let captureSource = 'image-capture-photo';
    const limitations = [];
    let blob;
    if (hasStillPhoto) {
      try { blob = await photoCapture.takePhoto(); }
      catch { limitations.push('still-photo-capture-failed'); }
    } else limitations.push('still-photo-api-unavailable');
    if (!blob) {
      captureSource = 'canvas-video-frame';
      const createCanvas = environment.createCanvas ?? (() => globalThis.document.createElement('canvas'));
      const canvas = createCanvas();
      canvas.width = video.videoWidth || before.actualSettings.width || 0;
      canvas.height = video.videoHeight || before.actualSettings.height || 0;
      if (!canvas.width || !canvas.height) throw error('camera-not-ready', '카메라 화면이 준비된 뒤 다시 촬영해 주세요.');
      const context = canvas.getContext('2d');
      if (!context) throw error('capture-unavailable', '사진을 저장할 수 없습니다. 다시 촬영해 주세요.');
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.95));
    }
    if (!blob || !blob.size) throw error('capture-failed', '사진 저장에 실패했습니다. 다시 촬영해 주세요.');
    ensureLive();
    const after = inspect();
    const settingsStable = compareSettings(before.actualSettings, after.actualSettings).verified;
    const controlVerification = captureSource === 'canvas-video-frame' ? 'unsupported'
      : after.controlVerification === 'verified' && !settingsStable ? 'unverified' : after.controlVerification;
    if (!settingsStable) limitations.push('settings-changed-during-capture');
    if (controlVerification !== 'verified') limitations.push('capture-controls-not-verified');
    limitations.push('sensor-raw-not-available', 'device-processing-not-fully-controllable', 'real-device-test-required');
    const encoded = await encodeOriginal(blob);
    ensureLive();
    const captureCompletedAt = now();
    const device = { ...after.selectedCamera, userAgent: globalThis.navigator?.userAgent ?? null };
    const metadata = {
      version: 1, source: 'tool', captureSource, capturedAt: time, captureCompletedAt,
      timestampSource: 'browser-clock-capture-request', device,
      requestedSettings: after.requestedSettings, actualSettings: after.actualSettings,
      actualSettingsBefore: before.actualSettings, capabilities: after.capabilities, supportedConstraints,
      controlVerification, cameraSelectionVerification: after.cameraSelectionVerification,
      unsupportedControls: after.unsupportedControls, unverifiedControls: after.unverifiedControls,
      measurementSupported: controlVerification === 'verified', reviewStatus: 'expert-review-required',
      verificationScope: 'browser-reported-track-settings', realDeviceValidation: 'unverified',
      sensorRaw: false, rawKind: 'none', processing: 'device-and-browser-processed',
      original: { mimeType: blob.type || 'image/jpeg', byteLength: encoded.byteLength, sha256: encoded.sha256,
        transformed: captureSource === 'canvas-video-frame',
        provenance: captureSource === 'canvas-video-frame' ? 'browser-encoded-video-frame' : 'first-returned-photo-blob' },
      nativeBridge: bridge, limitations,
    };
    if (experiment) metadata.experiment = {
      sequenceId: experiment.sequenceId ?? null, step: experiment.step ?? null, color: experiment.color ?? null,
      region: experiment.region ?? null, screenBrightnessUserReport: experiment.screenBrightnessUserReport ?? null,
      trueToneNightShiftUserReport: experiment.trueToneNightShiftUserReport ?? null, distanceCm: experiment.distanceCm ?? null,
      consent: true, environmentNote: experiment.environmentNote ?? null, displayApplied: experiment.displayApplied ?? 'unverified',
      autoBrightnessUserReport: experiment.autoBrightnessUserReport ?? null,
      ambientLightUserReport: experiment.ambientLightUserReport ?? null, postureUserReport: experiment.postureUserReport ?? null,
      environmentControlVerification: 'user-reported-unverified',
      uncontrolledConditions: ['auto-brightness-not-instrument-verified', 'ambient-light-not-instrument-verified', 'pose-not-instrument-verified', 'display-color-not-instrument-verified'],
      time, device, actualSettings: after.actualSettings, displayControlVerification: 'user-reported',
      diagnosticValidity: 'unvalidated-experiment',
    };
    return { blob, imageBase64: encoded.imageBase64, mimeType: blob.type || 'image/jpeg', metadata };
  }

  function stop() {
    stopped = true;
    stream.getTracks().forEach(item => item.stop());
    if (video.srcObject === stream) video.srcObject = null;
  }
  try {
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    await video.play();
  } catch (cause) { stop(); throw error('camera-preview-failed', '카메라 미리보기를 시작하지 못했습니다. 다시 열어 주세요.', cause); }
  return { inspect, lock, capture, stop };
}
