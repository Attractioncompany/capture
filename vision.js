// MediaPipe Face/Pose Landmarker 0.10.14 (VIDEO 모드). 사진은 기기 안에서만 처리한다.
const MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const FACE_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
const POSE_MODEL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';
let cache = null;

// 시험 대체 지점(유일): globalThis.__captureFixture = { face(src, t), pose(src, t) }
export function loadVision() {
  if (globalThis.__captureFixture) return Promise.resolve(globalThis.__captureFixture);
  cache ??= (async () => {
    const { FaceLandmarker, PoseLandmarker, FilesetResolver } = await import(`${MP}/vision_bundle.mjs`);
    const files = await FilesetResolver.forVisionTasks(`${MP}/wasm`);
    const [face, pose] = await Promise.all([
      FaceLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: FACE_MODEL }, runningMode: 'VIDEO', numFaces: 1 }),
      PoseLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: POSE_MODEL }, runningMode: 'VIDEO', numPoses: 1 }),
    ]);
    // detectForVideo는 시각이 계속 커져야 한다
    const clock = () => { let last = 0; return (t) => (last = Math.max(last + 1, Math.round(t))); };
    const tf = clock(), tp = clock();
    return {
      face: (src, t) => face.detectForVideo(src, tf(t)).faceLandmarks?.[0] ?? null,
      pose: (src, t) => pose.detectForVideo(src, tp(t)).landmarks?.[0] ?? null,
    };
  })().catch((e) => { cache = null; throw e; });
  return cache;
}
