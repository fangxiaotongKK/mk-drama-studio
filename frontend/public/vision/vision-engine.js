(function () {
/**
 * Offscreen Worker:
 * 1. 纯本地离线 YOLOv8n (ONNX Runtime Web WASM) 人物检测
 * 2. 原画无损视频截帧（绕过网页 CORS 限制，直接按视频原始分辨率提取指定时间帧）
 */

const MODEL_INPUT_SIZE = 640;
const PERSON_CLASS_ID = 0; // COCO class 0 = person
const NMS_IOU_THRESHOLD = 0.48; // 兼顾前后排紧挨人物独立出框，同时防止同一坐姿人物被拆成两个重叠框

let ortSession = null;
let sessionPromise = null;

// 缓存最近一次拉取的视频 Blob，同一视频多次截帧秒出
let cachedVideo = {
  url: null,
  blobUrl: null
};

async function getOrtSession() {
  if (ortSession) return ortSession;
  if (sessionPromise) return await sessionPromise;

  sessionPromise = (async () => {
    ort.env.wasm.wasmPaths = ((p) => "/vision/" + p)('lib/ort/');
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    ort.env.wasm.simd = true;

    const modelUrl = ((p) => "/vision/" + p)('models/yolov8n.onnx');
    const resp = await fetch(modelUrl);
    if (!resp.ok) {
      throw new Error(`加载本地 YOLOv8n 模型失败 (HTTP ${resp.status})`);
    }
    const modelBuffer = await resp.arrayBuffer();
    const session = await ort.InferenceSession.create(modelBuffer, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    });
    ortSession = session;
    return session;
  })();

  try {
    return await sessionPromise;
  } catch (err) {
    sessionPromise = null;
    throw err;
  }
}

function loadImageFromDataUrl(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('无法解码图片数据'));
    img.src = dataUrl;
  });
}

function computeIoU(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const interArea = interW * interH;
  if (interArea <= 0) return 0;
  const unionArea = a.w * a.h + b.w * b.h - interArea;
  return unionArea > 0 ? interArea / unionArea : 0;
}

function applyNms(boxes, iouThreshold) {
  const sorted = [...boxes].sort((a, b) => b.score - a.score);
  const kept = [];
  for (const box of sorted) {
    let suppress = false;
    for (const k of kept) {
      if (computeIoU(box, k) > iouThreshold) {
        suppress = true;
        break;
      }
    }
    if (!suppress) kept.push(box);
  }
  return kept;
}

async function runYoloOnCanvas(session, srcCanvas, scoreThreshold) {
  const imgW = srcCanvas.width;
  const imgH = srcCanvas.height;

  // Letterbox 预处理 (640x640, 灰边 RGB 114)
  const scale = Math.min(MODEL_INPUT_SIZE / imgW, MODEL_INPUT_SIZE / imgH);
  const newW = Math.round(imgW * scale);
  const newH = Math.round(imgH * scale);
  const padX = Math.floor((MODEL_INPUT_SIZE - newW) / 2);
  const padY = Math.floor((MODEL_INPUT_SIZE - newH) / 2);

  const canvas = document.createElement('canvas');
  canvas.width = MODEL_INPUT_SIZE;
  canvas.height = MODEL_INPUT_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = 'rgb(114, 114, 114)';
  ctx.fillRect(0, 0, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE);
  ctx.drawImage(srcCanvas, 0, 0, imgW, imgH, padX, padY, newW, newH);

  const rgba = ctx.getImageData(0, 0, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE).data;
  const area = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE;
  const inputData = new Float32Array(3 * area);

  for (let i = 0, p = 0; i < area; i++, p += 4) {
    inputData[i] = rgba[p] / 255.0;
    inputData[area + i] = rgba[p + 1] / 255.0;
    inputData[2 * area + i] = rgba[p + 2] / 255.0;
  }

  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  const inputTensor = new ort.Tensor('float32', inputData, [1, 3, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE]);

  const results = await runWithOrtLock(() => session.run({ [inputName]: inputTensor }));
  const output = results[outputName];
  const data = output.data;
  const dims = output.dims; // 通常为 [1, 84, 8400] 或 [1, 8400, 84]

  const candidates = [];

  if (dims.length === 3 && dims[1] < dims[2]) {
    // 标准 Ultralytics YOLOv8 输出布局: [1, 84, 8400]
    const numBoxes = dims[2];
    const personOffset = (4 + PERSON_CLASS_ID) * numBoxes;

    for (let i = 0; i < numBoxes; i++) {
      const score = data[personOffset + i];
      if (score < scoreThreshold) continue;

      let cx = data[i];
      let cy = data[numBoxes + i];
      let bw = data[2 * numBoxes + i];
      let bh = data[3 * numBoxes + i];

      if (cx <= 1.5 && cy <= 1.5 && bw <= 1.5 && bh <= 1.5) {
        cx *= MODEL_INPUT_SIZE;
        cy *= MODEL_INPUT_SIZE;
        bw *= MODEL_INPUT_SIZE;
        bh *= MODEL_INPUT_SIZE;
      }

      const x1 = Math.max(0, Math.min(1, (cx - bw / 2 - padX) / scale / imgW));
      const y1 = Math.max(0, Math.min(1, (cy - bh / 2 - padY) / scale / imgH));
      const x2 = Math.max(0, Math.min(1, (cx + bw / 2 - padX) / scale / imgW));
      const y2 = Math.max(0, Math.min(1, (cy + bh / 2 - padY) / scale / imgH));
      const w = x2 - x1;
      const h = y2 - y1;

      if (w >= 0.015 && h >= 0.025) {
        candidates.push({ x: x1, y: y1, w, h, score });
      }
    }
  } else if (dims.length === 3) {
    // 转置布局: [1, 8400, 84]
    const numBoxes = dims[1];
    const stride = dims[2];

    for (let i = 0; i < numBoxes; i++) {
      const base = i * stride;
      const score = data[base + 4 + PERSON_CLASS_ID];
      if (score < scoreThreshold) continue;

      let cx = data[base];
      let cy = data[base + 1];
      let bw = data[base + 2];
      let bh = data[base + 3];

      if (cx <= 1.5 && cy <= 1.5 && bw <= 1.5 && bh <= 1.5) {
        cx *= MODEL_INPUT_SIZE;
        cy *= MODEL_INPUT_SIZE;
        bw *= MODEL_INPUT_SIZE;
        bh *= MODEL_INPUT_SIZE;
      }

      const x1 = Math.max(0, Math.min(1, (cx - bw / 2 - padX) / scale / imgW));
      const y1 = Math.max(0, Math.min(1, (cy - bh / 2 - padY) / scale / imgH));
      const x2 = Math.max(0, Math.min(1, (cx + bw / 2 - padX) / scale / imgW));
      const y2 = Math.max(0, Math.min(1, (cy + bh / 2 - padY) / scale / imgH));
      const w = x2 - x1;
      const h = y2 - y1;

      if (w >= 0.015 && h >= 0.025) {
        candidates.push({ x: x1, y: y1, w, h, score });
      }
    }
  }

  return candidates;
}

function suppressNestedGhosts(nmsBoxes) {
  // 过滤同一人物被拆出来的“嵌套子框/残影框”（例如坐姿拿文件人物的手臂/躯干局部框被包在大框内）
  const finalBoxes = [];
  for (const box of nmsBoxes) {
    let isNestedGhost = false;
    const areaB = Math.max(1e-6, box.w * box.h);
    for (const kept of finalBoxes) {
      const ix1 = Math.max(box.x, kept.x);
      const iy1 = Math.max(box.y, kept.y);
      const ix2 = Math.min(box.x + box.w, kept.x + kept.w);
      const iy2 = Math.min(box.y + box.h, kept.y + kept.h);
      const interW = Math.max(0, ix2 - ix1);
      const interH = Math.max(0, iy2 - iy1);
      const containment = (interW * interH) / areaB;
      const horizOverlap = interW / Math.max(1e-6, box.w);
      // 若低分框 78% 以上被高分框包裹、水平几乎重合，且框顶相近或置信度不高 -> 属于同一人的局部残影框，剔除！
      if (containment >= 0.78 && horizOverlap >= 0.75 && (Math.abs(box.y - kept.y) < 0.09 || box.score < 0.58)) {
        isNestedGhost = true;
        break;
      }
    }
    if (!isNestedGhost) finalBoxes.push(box);
  }
  return finalBoxes;
}

async function detectPersonsLocal(imageDataUrl, scoreThreshold = 0.28, opts = {}) {
  const t0 = performance.now();
  const [session, img] = await Promise.all([
    getOrtSession(),
    loadImageFromDataUrl(imageDataUrl)
  ]);

  const imgW = img.naturalWidth || img.width;
  const imgH = img.naturalHeight || img.height;
  const fullCanvas = document.createElement('canvas');
  fullCanvas.width = imgW;
  fullCanvas.height = imgH;
  fullCanvas.getContext('2d').drawImage(img, 0, 0, imgW, imgH);

  let allCandidates = await runYoloOnCanvas(session, fullCanvas, scoreThreshold);

  // 多尺度高精度复检（专为 9:16 竖屏/高分多人全景设计）：
  // 将前景人物聚集区按原画高分辨率裁出后二次跑 YOLOv8n，让中远景人物像素放大 2~3 倍，显著减少漏人/重框！
  if (opts && opts.multiScale && Math.max(imgW, imgH) >= 800) {
    const pass1Boxes = suppressNestedGhosts(applyNms(allCandidates, NMS_IOU_THRESHOLD));
    const heights = pass1Boxes.map((b) => b.h).sort((a, b) => a - b);
    const medH = heights.length > 0 ? heights[Math.floor(heights.length * 0.5)] : 0;

    if (pass1Boxes.length >= 1 && medH < 0.52) {
      // 以高置信度主前景人物构建聚焦裁剪框（剔除极小远处噪点框，避免撑大裁剪区）
      const maxH = heights[heights.length - 1] || 0;
      const clusterBoxes = pass1Boxes.filter((b) => b.score >= 0.30 && b.h >= maxH * 0.42);
      const srcForCluster = clusterBoxes.length > 0 ? clusterBoxes : pass1Boxes;
      let ux1 = 1, uy1 = 1, ux2 = 0, uy2 = 0;
      for (const b of srcForCluster) {
        if (b.x < ux1) ux1 = b.x;
        if (b.y < uy1) uy1 = b.y;
        if (b.x + b.w > ux2) ux2 = b.x + b.w;
        if (b.y + b.h > uy2) uy2 = b.y + b.h;
      }
      const uw = Math.max(0.18, ux2 - ux1);
      const uh = Math.max(0.18, uy2 - uy1);
      const padW = Math.max(0.08, uw * 0.22);
      const padH = Math.max(0.06, uh * 0.20);
      const cx1 = Math.max(0, ux1 - padW);
      const cy1 = Math.max(0, uy1 - padH);
      const cx2 = Math.min(1, ux2 + padW);
      const cy2 = Math.min(1, uy2 + padH);
      const cwN = cx2 - cx1;
      const chN = cy2 - cy1;

      // 仅当裁剪区能带来明显放大倍数（最大边 <= 0.82）时执行二次高精检测
      if (cwN >= 0.20 && chN >= 0.20 && Math.max(cwN, chN) <= 0.85) {
        const sx = Math.floor(cx1 * imgW);
        const sy = Math.floor(cy1 * imgH);
        const sw = Math.max(32, Math.min(imgW - sx, Math.ceil(cwN * imgW)));
        const sh = Math.max(32, Math.min(imgH - sy, Math.ceil(chN * imgH)));
        const cropCanvas = document.createElement('canvas');
        cropCanvas.width = sw;
        cropCanvas.height = sh;
        cropCanvas.getContext('2d').drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

        try {
          const zoomCands = await runYoloOnCanvas(session, cropCanvas, Math.max(scoreThreshold, 0.30));
          for (const zb of zoomCands) {
            // 排除紧贴裁剪边缘被半截切断的边缘噪点
            const gx1 = (sx + zb.x * sw) / imgW;
            const gy1 = (sy + zb.y * sh) / imgH;
            const gw = (zb.w * sw) / imgW;
            const gh = (zb.h * sh) / imgH;
            if (gw >= 0.015 && gh >= 0.025) {
              // 放大检测的框更精准，给予微弱置信度优先（+0.02），让精确框胜出
              allCandidates.push({
                x: Math.max(0, Math.min(1, gx1)),
                y: Math.max(0, Math.min(1, gy1)),
                w: Math.min(1 - Math.max(0, gx1), gw),
                h: Math.min(1 - Math.max(0, gy1), gh),
                score: Math.min(0.99, zb.score + 0.02)
              });
            }
          }
        } catch (e) {
          console.warn('[Nova截帧助手] 多尺度局部复检降级:', e?.message || e);
        }
      }
    }
  }

  const nmsBoxes = applyNms(allCandidates, NMS_IOU_THRESHOLD);
  const finalBoxes = suppressNestedGhosts(nmsBoxes);
  // 按从左到右自然排序
  finalBoxes.sort((a, b) => (a.x + a.w / 2) - (b.x + b.w / 2));

  return {
    ok: true,
    detections: finalBoxes,
    imgWidth: imgW,
    imgHeight: imgH,
    elapsedMs: Math.round(performance.now() - t0)
  };
}

async function getVideoBlobUrl(videoUrl) {
  if (cachedVideo.url === videoUrl && cachedVideo.blobUrl) {
    return cachedVideo.blobUrl;
  }

  let resp = null;
  try {
    resp = await fetch(videoUrl, { credentials: 'omit' });
  } catch (_) {}

  if (!resp || !resp.ok) {
    resp = await fetch(videoUrl, { credentials: 'include' });
  }
  if (!resp || !resp.ok) {
    throw new Error(`拉取原视频失败 (HTTP ${resp ? resp.status : 'network'})`);
  }

  const blob = await resp.blob();
  if (cachedVideo.blobUrl) {
    URL.revokeObjectURL(cachedVideo.blobUrl);
  }
  const blobUrl = URL.createObjectURL(blob);
  cachedVideo = { url: videoUrl, blobUrl };
  return blobUrl;
}

/**
 * 在离屏 <video> 中定位到指定时间点并导出 100% 原始分辨率 PNG
 * 注意：Offscreen Document 无可见视口，绝对不能依赖 requestAnimationFrame（会被挂起）！
 */
function seekAndCaptureFromSrc(srcUrl, targetTime, useCrossOrigin, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    if (useCrossOrigin) {
      video.crossOrigin = 'anonymous';
    }

    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('离屏视频解码定位超时'));
      }
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timeout);
      video.pause();
      video.removeAttribute('src');
      try { video.load(); } catch (_) {}
    }

    function captureNow() {
      if (settled) return;
      settled = true;
      try {
        const w = video.videoWidth;
        const h = video.videoHeight;
        if (!w || !h) {
          throw new Error('视频分辨率无效');
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/png');
        if (!dataUrl || dataUrl.length < 200) {
          throw new Error('导出的画布数据为空');
        }
        cleanup();
        resolve({
          ok: true,
          dataUrl,
          width: w,
          height: h,
          method: 'lossless_offscreen'
        });
      } catch (err) {
        cleanup();
        reject(err);
      }
    }

    function performSeek() {
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : targetTime;
      const safeTime = Math.max(0, Math.min(Number(targetTime) || 0, Math.max(0, duration - 0.02)));

      if (Math.abs(video.currentTime - safeTime) < 0.03 && video.readyState >= 2) {
        setTimeout(captureNow, 60);
        return;
      }

      const onSeeked = () => {
        if (video.readyState >= 2) {
          setTimeout(captureNow, 60);
        } else {
          video.addEventListener('loadeddata', () => setTimeout(captureNow, 60), { once: true });
        }
      };

      video.addEventListener('seeked', onSeeked, { once: true });
      video.currentTime = safeTime;
    }

    video.addEventListener('error', () => {
      if (!settled) {
        settled = true;
        const code = video.error ? video.error.code : 'unknown';
        cleanup();
        reject(new Error(`离屏视频加载失败 (MediaError ${code})`));
      }
    });

    video.addEventListener('loadeddata', performSeek, { once: true });
    video.src = srcUrl;
    video.load();
  });
}

async function extractVideoFrameLossless(videoUrl, targetTime) {
  // 方式 A：如果已经缓存了该视频 Blob，直接秒级定位（0 流量、无耗时）
  if (cachedVideo.url === videoUrl && cachedVideo.blobUrl) {
    return await seekAndCaptureFromSrc(cachedVideo.blobUrl, targetTime, false, 12000);
  }

  // 方式 B：直接通过 Range 流式加载原视频（配合 DNR 注入 Referer + CORS，速度最快，无需等整段视频下完）
  try {
    return await seekAndCaptureFromSrc(videoUrl, targetTime, true, 12000);
  } catch (streamErr) {
    // 方式 C：完整拉取原视频为本地 Blob 再解码（100% 绕过跨域污染与流式兼容问题）
    try {
      const blobUrl = await getVideoBlobUrl(videoUrl);
      return await seekAndCaptureFromSrc(blobUrl, targetTime, false, 20000);
    } catch (blobErr) {
      throw new Error(`原画提取失败：流式(${streamErr.message}) / Blob(${blobErr.message})`);
    }
  }
}

// ===================== 纯本地离线人脸识别 (YuNet + ArcFace MobileFaceNet) + 衣着特征匹配 =====================
// 注意：face_yunet.onnx (OpenCV Zoo 2023mar) 静态输入尺寸严格为 [1, 3, 640, 640]
const YUNET_INPUT_SIZE = 640;
const ARCFACE_SIZE = 112;
// 标准 ArcFace 112x112 5 点对齐基准坐标（右眼/左眼/鼻尖/右嘴角/左嘴角 — 图像观察视角）
const ARCFACE_REF_PTS = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041]
];

let yunetSession = null;
let yunetPromise = null;
let faceEmbedSession = null;
let faceEmbedPromise = null;

// 缓存左侧角色参考图的特征档案（同一张角色参考图整个会话只算一次）
// key: imageUrl -> { faceEmb: Float32Array|null, faceScore: number, bodyHist: { hair, upper, lower }|null }
const refProfileCache = new Map();

// ONNX Runtime Web (单线程 WASM) 不允许同一会话并发调用 session.run()，必须通过队列互斥串行执行
let ortRunQueue = Promise.resolve();
function runWithOrtLock(fn) {
  const next = ortRunQueue.then(fn, fn);
  ortRunQueue = next.catch(() => {});
  return next;
}

function ensureOrtWasmEnv() {
  ort.env.wasm.wasmPaths = ((p) => "/vision/" + p)('lib/ort/');
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.simd = true;
}

async function getYunetSession() {
  if (yunetSession) return yunetSession;
  if (yunetPromise) return await yunetPromise;
  yunetPromise = (async () => {
    ensureOrtWasmEnv();
    const resp = await fetch(((p) => "/vision/" + p)('models/face_yunet.onnx'));
    if (!resp.ok) throw new Error(`加载本地 YuNet 人脸模型失败 (HTTP ${resp.status})`);
    const buf = await resp.arrayBuffer();
    yunetSession = await ort.InferenceSession.create(buf, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    });
    return yunetSession;
  })();
  try {
    return await yunetPromise;
  } catch (err) {
    yunetPromise = null;
    throw err;
  }
}

async function getFaceEmbedSession() {
  if (faceEmbedSession) return faceEmbedSession;
  if (faceEmbedPromise) return await faceEmbedPromise;
  faceEmbedPromise = (async () => {
    ensureOrtWasmEnv();
    const resp = await fetch(((p) => "/vision/" + p)('models/face_mbf.onnx'));
    if (!resp.ok) throw new Error(`加载本地 MobileFaceNet 模型失败 (HTTP ${resp.status})`);
    const buf = await resp.arrayBuffer();
    faceEmbedSession = await ort.InferenceSession.create(buf, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    });
    return faceEmbedSession;
  })();
  try {
    return await faceEmbedPromise;
  } catch (err) {
    faceEmbedPromise = null;
    throw err;
  }
}

function l2Normalize(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) sumSq += vec[i] * vec[i];
  const norm = Math.sqrt(sumSq);
  const out = new Float32Array(vec.length);
  if (norm > 1e-8) {
    for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  }
  return out;
}

function dotProduct(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * 使用 YuNet (320x320 BGR [0..255]) 检测人脸框 + 5 个关键点
 * 返回按源画布像素坐标表示的数组：[{ x, y, w, h, score, landmarks: [[x,y]x5] }]
 */
async function detectFacesOnCanvas(srcCanvas, scoreThreshold = 0.5) {
  const session = await getYunetSession();
  const srcW = srcCanvas.width;
  const srcH = srcCanvas.height;
  if (srcW < 8 || srcH < 8) return [];

  const scale = Math.min(YUNET_INPUT_SIZE / srcW, YUNET_INPUT_SIZE / srcH);
  const newW = Math.max(1, Math.round(srcW * scale));
  const newH = Math.max(1, Math.round(srcH * scale));
  const padX = Math.floor((YUNET_INPUT_SIZE - newW) / 2);
  const padY = Math.floor((YUNET_INPUT_SIZE - newH) / 2);

  const canvas = document.createElement('canvas');
  canvas.width = YUNET_INPUT_SIZE;
  canvas.height = YUNET_INPUT_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE);
  ctx.drawImage(srcCanvas, 0, 0, srcW, srcH, padX, padY, newW, newH);

  const rgba = ctx.getImageData(0, 0, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE).data;
  const area = YUNET_INPUT_SIZE * YUNET_INPUT_SIZE;
  const inputData = new Float32Array(3 * area);

  // YuNet 2023mar 期望 BGR 通道顺序，范围 [0, 255]
  for (let i = 0, p = 0; i < area; i++, p += 4) {
    inputData[i] = rgba[p + 2];          // B
    inputData[area + i] = rgba[p + 1];   // G
    inputData[2 * area + i] = rgba[p];   // R
  }

  const inputName = session.inputNames[0];
  const tensor = new ort.Tensor('float32', inputData, [1, 3, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE]);
  const outputs = await runWithOrtLock(() => session.run({ [inputName]: tensor }));

  const candidates = [];
  for (const stride of [8, 16, 32]) {
    const cls = outputs[`cls_${stride}`]?.data;
    const obj = outputs[`obj_${stride}`]?.data;
    const bbox = outputs[`bbox_${stride}`]?.data;
    const kps = outputs[`kps_${stride}`]?.data;
    if (!cls || !obj || !bbox || !kps) continue;

    const cols = Math.floor(YUNET_INPUT_SIZE / stride);
    const rows = Math.floor(YUNET_INPUT_SIZE / stride);

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const cScore = Math.max(0, Math.min(1, cls[idx]));
        const oScore = Math.max(0, Math.min(1, obj[idx]));
        const score = Math.sqrt(cScore * oScore);
        if (score < scoreThreshold) continue;

        const bOff = idx * 4;
        const cx = (c + bbox[bOff]) * stride;
        const cy = (r + bbox[bOff + 1]) * stride;
        const bw = Math.exp(bbox[bOff + 2]) * stride;
        const bh = Math.exp(bbox[bOff + 3]) * stride;

        const x = Math.max(0, (cx - bw / 2 - padX) / scale);
        const y = Math.max(0, (cy - bh / 2 - padY) / scale);
        const w = Math.min(srcW - x, bw / scale);
        const h = Math.min(srcH - y, bh / scale);
        if (w < 8 || h < 8) continue;

        const kOff = idx * 10;
        const landmarks = [];
        for (let k = 0; k < 5; k++) {
          const lx = ((c + kps[kOff + k * 2]) * stride - padX) / scale;
          const ly = ((r + kps[kOff + k * 2 + 1]) * stride - padY) / scale;
          landmarks.push([lx, ly]);
        }

        candidates.push({ x, y, w, h, score, landmarks });
      }
    }
  }

  return applyNms(candidates, 0.35);
}

/**
 * 5 点相似变换对齐到 112x112 并使用 MobileFaceNet (ArcFace) 提取 512 维单位特征向量
 * 启用水平镜像双路增强 (Flip-TTA)：原图 + 水平镜像双路推理融合并 L2 归一化，显著提升侧脸与多人小脸识别率
 */
async function extractFaceEmbeddingFromCanvas(srcCanvas, landmarks5) {
  const session = await getFaceEmbedSession();

  // 计算 2D 相似变换 (Umeyama 闭式解): src -> ARCFACE_REF_PTS
  let mx = 0, my = 0, nx = 0, ny = 0;
  for (let i = 0; i < 5; i++) {
    mx += landmarks5[i][0];
    my += landmarks5[i][1];
    nx += ARCFACE_REF_PTS[i][0];
    ny += ARCFACE_REF_PTS[i][1];
  }
  mx /= 5; my /= 5; nx /= 5; ny /= 5;

  let denom = 0, numA = 0, numB = 0;
  for (let i = 0; i < 5; i++) {
    const sx = landmarks5[i][0] - mx;
    const sy = landmarks5[i][1] - my;
    const dx = ARCFACE_REF_PTS[i][0] - nx;
    const dy = ARCFACE_REF_PTS[i][1] - ny;
    denom += sx * sx + sy * sy;
    numA += sx * dx + sy * dy;
    numB += sx * dy - sy * dx;
  }
  if (denom < 1e-6) return null;

  const a = numA / denom;
  const b = numB / denom;
  const tx = nx - (a * mx - b * my);
  const ty = ny - (b * mx + a * my);

  const aligned = document.createElement('canvas');
  aligned.width = ARCFACE_SIZE;
  aligned.height = ARCFACE_SIZE;
  const ctx = aligned.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, ARCFACE_SIZE, ARCFACE_SIZE);
  ctx.setTransform(a, b, -b, a, tx, ty);
  ctx.drawImage(srcCanvas, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  const rgba = ctx.getImageData(0, 0, ARCFACE_SIZE, ARCFACE_SIZE).data;
  const area = ARCFACE_SIZE * ARCFACE_SIZE;
  const inputData = new Float32Array(3 * area);
  const flipData = new Float32Array(3 * area);

  // w600k_mbf.onnx (InsightFace) 输入为 RGB 顺序，归一化 (v - 127.5) / 127.5
  for (let y = 0; y < ARCFACE_SIZE; y++) {
    const rowOff = y * ARCFACE_SIZE;
    for (let x = 0; x < ARCFACE_SIZE; x++) {
      const i = rowOff + x;
      const fi = rowOff + (ARCFACE_SIZE - 1 - x);
      const p = i * 4;
      const rn = (rgba[p] - 127.5) / 127.5;
      const gn = (rgba[p + 1] - 127.5) / 127.5;
      const bn = (rgba[p + 2] - 127.5) / 127.5;
      inputData[i] = rn;
      inputData[area + i] = gn;
      inputData[2 * area + i] = bn;
      flipData[fi] = rn;
      flipData[area + fi] = gn;
      flipData[2 * area + fi] = bn;
    }
  }

  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  const tensorOrig = new ort.Tensor('float32', inputData, [1, 3, ARCFACE_SIZE, ARCFACE_SIZE]);
  const tensorFlip = new ort.Tensor('float32', flipData, [1, 3, ARCFACE_SIZE, ARCFACE_SIZE]);

  const resOrig = await runWithOrtLock(() => session.run({ [inputName]: tensorOrig }));
  const embOrig = l2Normalize(resOrig[outputName].data);

  const resFlip = await runWithOrtLock(() => session.run({ [inputName]: tensorFlip }));
  const embFlip = l2Normalize(resFlip[outputName].data);

  const merged = new Float32Array(embOrig.length);
  for (let i = 0; i < embOrig.length; i++) {
    merged[i] = embOrig[i] + embFlip[i];
  }
  return l2Normalize(merged);
}

/**
 * 拼图单次高精 5 点关键点精修：
 * 将画面中所有较小的人脸放大 2~4 倍拼进同一张 640×640 宫格，只跑 1 次 YuNet (~110ms)
 * 即可把多人全景里每张小脸的 5 个关键点精度提升数倍，大幅提升 ArcFace 对齐识别率！
 */
async function refineSmallFacesInBatch(fullFrameCanvas, assignedFaces) {
  const srcW = fullFrameCanvas.width;
  const srcH = fullFrameCanvas.height;
  const globalScale = YUNET_INPUT_SIZE / Math.max(srcW, srcH);

  // 找出在全图 640×640 推理中像素偏小（< 58px）的人脸进行批量精修
  const targets = [];
  for (let pIdx = 0; pIdx < assignedFaces.length; pIdx++) {
    const f = assignedFaces[pIdx];
    if (!f) continue;
    const scaledMinSide = Math.min(f.w, f.h) * globalScale;
    if (scaledMinSide < 58 && Math.min(f.w, f.h) >= 16) {
      targets.push({ pIdx, face: f });
    }
  }
  if (targets.length === 0) return assignedFaces;

  const refined = assignedFaces.slice();
  const batchMax = 9;

  for (let offset = 0; offset < targets.length; offset += batchMax) {
    const batch = targets.slice(offset, offset + batchMax);
    const grid = batch.length === 1 ? 1 : (batch.length <= 4 ? 2 : 3);
    const cell = Math.floor(YUNET_INPUT_SIZE / grid);

    const collage = document.createElement('canvas');
    collage.width = YUNET_INPUT_SIZE;
    collage.height = YUNET_INPUT_SIZE;
    const ctx = collage.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE);

    const tileMetas = [];
    for (let i = 0; i < batch.length; i++) {
      const { pIdx, face } = batch[i];
      const fcx = face.x + face.w * 0.5;
      const fcy = face.y + face.h * 0.5;
      const cropSide = Math.max(face.w, face.h) * 2.15;
      const sx = Math.max(0, Math.floor(fcx - cropSide * 0.5));
      const sy = Math.max(0, Math.floor(fcy - cropSide * 0.52));
      const sw = Math.max(16, Math.min(srcW - sx, Math.ceil(cropSide)));
      const sh = Math.max(16, Math.min(srcH - sy, Math.ceil(cropSide)));

      const col = i % grid;
      const row = Math.floor(i / grid);
      const dx0 = col * cell;
      const dy0 = row * cell;
      const pad = 4;
      const inner = cell - pad * 2;
      const s = Math.min(inner / sw, inner / sh);
      const dw = Math.max(1, Math.round(sw * s));
      const dh = Math.max(1, Math.round(sh * s));
      const ox = dx0 + Math.floor((cell - dw) / 2);
      const oy = dy0 + Math.floor((cell - dh) / 2);

      ctx.drawImage(fullFrameCanvas, sx, sy, sw, sh, ox, oy, dw, dh);
      tileMetas.push({ pIdx, dx0, dy0, cell, ox, oy, scale: s, sx, sy });
    }

    try {
      const collageFaces = await detectFacesOnCanvas(collage, 0.42);
      for (const meta of tileMetas) {
        const tileCx = meta.dx0 + meta.cell * 0.5;
        const tileCy = meta.dy0 + meta.cell * 0.5;
        let bestInTile = null;
        let bestTileScore = -1e9;

        for (const cf of collageFaces) {
          const cx = cf.x + cf.w * 0.5;
          const cy = cf.y + cf.h * 0.5;
          if (cx < meta.dx0 || cx >= meta.dx0 + meta.cell || cy < meta.dy0 || cy >= meta.dy0 + meta.cell) {
            continue;
          }
          const distNorm = Math.hypot(cx - tileCx, cy - tileCy) / meta.cell;
          const sc = cf.score - distNorm * 0.8;
          if (sc > bestTileScore) {
            bestTileScore = sc;
            bestInTile = cf;
          }
        }

        if (bestInTile && bestInTile.score >= 0.48) {
          const mappedX = Math.max(0, meta.sx + (bestInTile.x - meta.ox) / meta.scale);
          const mappedY = Math.max(0, meta.sy + (bestInTile.y - meta.oy) / meta.scale);
          const mappedW = Math.min(srcW - mappedX, bestInTile.w / meta.scale);
          const mappedH = Math.min(srcH - mappedY, bestInTile.h / meta.scale);
          const mappedKps = bestInTile.landmarks.map(([lx, ly]) => [
            meta.sx + (lx - meta.ox) / meta.scale,
            meta.sy + (ly - meta.oy) / meta.scale
          ]);
          refined[meta.pIdx] = {
            x: mappedX,
            y: mappedY,
            w: mappedW,
            h: mappedH,
            score: Math.max(bestInTile.score, refined[meta.pIdx].score),
            landmarks: mappedKps
          };
        }
      }
    } catch (e) {
      console.warn('[Nova截帧助手] 小脸宫格关键点精修降级:', e?.message || e);
    }
  }

  return refined;
}

function isSkinPixelRgb(r, g, b) {
  // 严格限定为偏粉暖的真实人皮肤色，绝不误伤浅灰西装（小雅）、卡其/米色衬衫（同事乙）、棕色西装（财务主管）
  if (r < 95 || g < 45 || b < 25) return false;
  if (r - g < 14 || r - b < 28) return false;
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  return cb >= 82 && cb <= 122 && cr >= 137 && cr <= 173;
}

/**
 * 综合评估人脸的正面度(偏航角)、清晰度(防背景虚化误判)和边缘完整度，
 * 并返回朝向 facingDir (-1 朝左侧脸, 0 正脸, +1 朝右侧脸) 供发型轮廓采样使用
 */
function computeFaceQualitySignals(srcCanvas, face, imgW, imgH) {
  const minSidePx = Math.min(face.w, face.h);
  const sizeFactor = Math.min(1, Math.max(0.28, (minSidePx - 14) / 48));
  const confFactor = Math.min(1, Math.max(0.42, (face.score - 0.35) / 0.55));

  // 1. 通过 5 点关键点估算正面度与侧脸朝向
  let frontality = 1.0;
  let facingDir = 0;
  if (Array.isArray(face.landmarks) && face.landmarks.length >= 3) {
    const le = face.landmarks[0];
    const re = face.landmarks[1];
    const nose = face.landmarks[2];
    const eyeSpan = Math.abs(re[0] - le[0]);
    const eyeMidX = (le[0] + re[0]) * 0.5;
    const eyeRatio = eyeSpan / Math.max(1, face.w);
    const noseSigned = (nose[0] - eyeMidX) / Math.max(6, eyeSpan);
    const noseAbs = Math.abs(noseSigned);

    const eyeScore = Math.max(0.22, Math.min(1.0, (eyeRatio - 0.14) / 0.24));
    const noseScore = Math.max(0.22, Math.min(1.0, 1.0 - Math.max(0, noseAbs - 0.16) * 1.1));
    frontality = Math.min(eyeScore, noseScore);

    if (noseAbs > 0.26 || eyeRatio < 0.29) {
      facingDir = noseSigned >= 0 ? 1 : -1;
    }
  }

  // 2. 边缘裁切惩罚（画面最左/最右被裁掉一半的脸，特征向量可靠性显著下降）
  let edgeFactor = 1.0;
  if (face.x < 4 || face.y < 4 || (face.x + face.w) > imgW - 4) {
    edgeFactor = 0.62;
  }

  // 3. 局部梯度清晰度检测（精准识别景深虚化的背景人物脸，如虚化的同事甲，避免盲信虚化人脸）
  let sharpnessFactor = 1.0;
  try {
    const sw = srcCanvas.width;
    const sh = srcCanvas.height;
    const sx = Math.max(0, Math.floor(face.x + face.w * 0.12));
    const sy = Math.max(0, Math.floor(face.y + face.h * 0.12));
    const cw = Math.max(8, Math.min(sw - sx, Math.ceil(face.w * 0.76)));
    const ch = Math.max(8, Math.min(sh - sy, Math.ceil(face.h * 0.76)));
    const gSize = 36;
    const tmp = document.createElement('canvas');
    tmp.width = gSize;
    tmp.height = gSize;
    const ctx = tmp.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(srcCanvas, sx, sy, cw, ch, 0, 0, gSize, gSize);
    const data = ctx.getImageData(0, 0, gSize, gSize).data;

    let gradSum = 0;
    let gradCnt = 0;
    for (let y = 1; y < gSize - 1; y++) {
      for (let x = 1; x < gSize - 1; x++) {
        const idx = (y * gSize + x) * 4;
        const idxL = idx - 4;
        const idxR = idx + 4;
        const idxU = idx - gSize * 4;
        const idxD = idx + gSize * 4;
        const lL = 0.299 * data[idxL] + 0.587 * data[idxL + 1] + 0.114 * data[idxL + 2];
        const lR = 0.299 * data[idxR] + 0.587 * data[idxR + 1] + 0.114 * data[idxR + 2];
        const lU = 0.299 * data[idxU] + 0.587 * data[idxU + 1] + 0.114 * data[idxU + 2];
        const lD = 0.299 * data[idxD] + 0.587 * data[idxD + 1] + 0.114 * data[idxD + 2];
        gradSum += Math.abs(lR - lL) + Math.abs(lD - lU);
        gradCnt++;
      }
    }
    const meanGrad = gradCnt > 0 ? gradSum / gradCnt : 16;
    // 清晰脸部均值梯度通常 >= 14；背景虚化脸通常在 4~9
    sharpnessFactor = Math.max(0.28, Math.min(1.0, (meanGrad - 3.5) / 11.5));
  } catch (_) {}

  const faceQuality = Math.max(0.08, Math.min(1.0, sizeFactor * confFactor * frontality * edgeFactor * sharpnessFactor));
  return { faceQuality, frontality, facingDir, sharpnessFactor, edgeFactor };
}

/**
 * 提取基于真实人脸框锚定的“发型轮廓（扎发/短发/披肩长发） + 领口内搭衬衫颜色”特征：
 * 解决 AI 短剧里多人同穿深色西装且小脸五官相近时（如扎发人事主管 vs 披肩长发同事甲）的精准区分！
 */
function extractHeadHairAndCollarProfile(srcCanvas, faceBox, isReference = false, facingDir = 0) {
  if (!srcCanvas || !faceBox || faceBox.w < 10 || faceBox.h < 10) return null;
  const sw = srcCanvas.width;
  const sh = srcCanvas.height;
  const fx = faceBox.x;
  const fy = faceBox.y;
  const fw = faceBox.w;
  const fh = faceBox.h;

  // 一次性截取包含头顶 + 脸侧发际 + 颈肩领口的局部画布，极速读取像素
  const rx0 = Math.max(0, Math.floor(fx - fw * 0.42));
  const ry0 = Math.max(0, Math.floor(fy - fh * 0.45));
  const rx1 = Math.min(sw, Math.ceil(fx + fw * 1.42));
  const ry1 = Math.min(sh, Math.ceil(fy + fh * 2.15));
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;
  if (rw < 12 || rh < 16) return null;

  const outW = 72;
  const outH = Math.max(48, Math.min(144, Math.round(outW * (rh / rw))));
  const tmp = document.createElement('canvas');
  tmp.width = outW;
  tmp.height = outH;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(srcCanvas, rx0, ry0, rw, rh, 0, 0, outW, outH);
  const rgba = ctx.getImageData(0, 0, outW, outH).data;

  const toLocalX = (absX) => ((absX - rx0) / rw) * outW;
  const toLocalY = (absY) => ((absY - ry0) / rh) * outH;

  // 1. 采样头顶发冠参考色（用于识别发丝像素）
  const cx0 = Math.max(0, Math.floor(toLocalX(fx + fw * 0.22)));
  const cx1 = Math.min(outW, Math.ceil(toLocalX(fx + fw * 0.78)));
  const cy0 = Math.max(0, Math.floor(toLocalY(fy - fh * 0.34)));
  const cy1 = Math.min(outH, Math.ceil(toLocalY(fy - fh * 0.03)));

  let crSum = 0, cgSum = 0, cbSum = 0, cCnt = 0;
  for (let y = cy0; y < cy1; y++) {
    for (let x = cx0; x < cx1; x++) {
      const p = (y * outW + x) * 4;
      const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
      if (isReference && r > 234 && g > 234 && b > 234) continue;
      if (isSkinPixelRgb(r, g, b)) continue;
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      if (lum > 0.72) continue; // 排除亮背景
      crSum += r; cgSum += g; cbSum += b; cCnt++;
    }
  }
  const crownR = cCnt >= 6 ? crSum / cCnt : 42;
  const crownG = cCnt >= 6 ? cgSum / cCnt : 38;
  const crownB = cCnt >= 6 ? cbSum / cCnt : 36;
  const crownLum = (0.299 * crownR + 0.587 * crownG + 0.114 * crownB) / 255;

  const isHairLike = (r, g, b) => {
    if (isReference && r > 230 && g > 230 && b > 230) return false;
    if (isSkinPixelRgb(r, g, b)) return false;
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    const dist = Math.hypot(r - crownR, g - crownG, b - crownB);
    if (dist < 62 && Math.abs(lum - crownLum) < 0.22) return true;
    // 深色发丝在逆光/室内光下容差稍放宽
    if (crownLum < 0.30 && lum < 0.28 && Math.max(r, g, b) - Math.min(r, g, b) < 42) return true;
    return false;
  };

  const measureHairFrac = (ax0, ay0, ax1, ay1) => {
    const x0 = Math.max(0, Math.floor(toLocalX(ax0)));
    const x1 = Math.min(outW, Math.ceil(toLocalX(ax1)));
    const y0 = Math.max(0, Math.floor(toLocalY(ay0)));
    const y1 = Math.min(outH, Math.ceil(toLocalY(ay1)));
    let total = 0, hair = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const p = (y * outW + x) * 4;
        total++;
        if (isHairLike(rgba[p], rgba[p + 1], rgba[p + 2])) hair++;
      }
    }
    return total >= 8 ? hair / total : null;
  };

  // 2. 测量脸颊中段（辨别波波头/长发 vs 扎发/短发）和下颌-颈侧段（辨别披肩长发 vs 扎发/波波头）
  const midL = measureHairFrac(fx - fw * 0.26, fy + fh * 0.46, fx + fw * 0.04, fy + fh * 0.92);
  const midR = measureHairFrac(fx + fw * 0.96, fy + fh * 0.46, fx + fw * 1.26, fy + fh * 0.92);
  const lowL = measureHairFrac(fx - fw * 0.28, fy + fh * 0.94, fx + fw * 0.06, fy + fh * 1.44);
  const lowR = measureHairFrac(fx + fw * 0.94, fy + fh * 0.94, fx + fw * 1.28, fy + fh * 1.44);

  const combineSides = (l, r) => {
    // 侧脸时只采“脑后侧”发丝密度（面朝右 -> 头发在左侧 l；面朝左 -> 头发在右侧 r），避免鼻前空墙拉低长发分！
    if (!isReference && facingDir > 0 && l !== null) return l;
    if (!isReference && facingDir < 0 && r !== null) return r;
    if (l === null && r === null) return null;
    if (l === null) return r;
    if (r === null) return l;
    // 参考图是纯白棚拍底，直接取双侧均值；视频正脸多人场景可能单侧贴近旁人深色西装，偏向较小侧更抗背景干扰
    return isReference ? (l + r) * 0.5 : Math.min(l, r) * 0.62 + Math.max(l, r) * 0.38;
  };

  const midSideHair = combineSides(midL, midR);
  const lowerSideHair = combineSides(lowL, lowR);

  // 3. 测量下巴正下方领口与内搭衬衫区（严格剔除脖颈皮肤，保留纯白衬衫 vs 浅灰蓝衬衫 vs 卡其衬衫差异！）
  // 注意：宽幅三视图左侧大头特写正下方紧挨着 45° 小头特写，严禁在参考图特写下方误采小头头发！
  // 宽幅参考图的领口/内搭特征将直接从右侧正面站立全身像的 collar 区精确提取。
  let collarHist = null;
  let collarLum = null;
  const skipRefCollar = isReference && sw > sh * 1.15 && (fx + fw * 0.5) < sw * 0.48;
  if (!skipRefCollar) {
    const colX0 = Math.max(0, Math.floor(toLocalX(fx + fw * 0.14)));
    const colX1 = Math.min(outW, Math.ceil(toLocalX(fx + fw * 0.86)));
    const colY0 = Math.max(0, Math.floor(toLocalY(fy + fh * 1.26)));
    const colY1 = Math.min(outH, Math.ceil(toLocalY(fy + fh * 2.08)));

    const colBins = new Float32Array(28);
    let colCnt = 0;
    let colLumSum = 0;
    for (let y = colY0; y < colY1; y++) {
      for (let x = colX0; x < colX1; x++) {
        const p = (y * outW + x) * 4;
        const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
        if (isSkinPixelRgb(r, g, b)) continue;
        const rf = r / 255, gf = g / 255, bf = b / 255;
        const max = Math.max(rf, gf, bf);
        const min = Math.min(rf, gf, bf);
        const d = max - min;
        const sat = max > 1e-4 ? d / max : 0;
        const lum = 0.299 * rf + 0.587 * gf + 0.114 * bf;
        colLumSum += lum;

        if (sat < 0.12) {
          const lumBin = Math.min(7, Math.floor(max * 8));
          colBins[lumBin] += 1;
        } else {
          let hue = 0;
          if (max === rf) hue = ((gf - bf) / d) % 6;
          else if (max === gf) hue = (bf - rf) / d + 2;
          else hue = (rf - gf) / d + 4;
          if (hue < 0) hue += 6;
          const hBin = Math.min(9, Math.floor((hue / 6) * 10));
          const vBin = max < 0.52 ? 0 : 1;
          colBins[8 + hBin * 2 + vBin] += 1;
        }
        colCnt++;
      }
    }

    if (colCnt >= 16) {
      for (let i = 0; i < colBins.length; i++) {
        colBins[i] = Math.sqrt(colBins[i] / colCnt);
      }
      collarHist = colBins;
      collarLum = colLumSum / colCnt;
    }
  }

  return {
    midSideHair,
    lowerSideHair,
    collarHist,
    collarLum
  };
}

function compareHeadHairAndCollar(a, b) {
  if (!a || !b) return null;
  let total = 0;
  let wSum = 0;

  // 1. 侧脸+颈肩发型轮廓相似度（区分扎发/短发 vs 波波头 vs 披肩长发的核心依据）
  if (a.midSideHair !== null && b.midSideHair !== null && a.lowerSideHair !== null && b.lowerSideHair !== null) {
    const diff = 0.42 * Math.abs(a.midSideHair - b.midSideHair) + 0.58 * Math.abs(a.lowerSideHair - b.lowerSideHair);
    const hairSilSim = Math.max(0, 1 - diff * 1.55);
    total += hairSilSim * 0.58;
    wSum += 0.58;
  } else if (a.midSideHair !== null && b.midSideHair !== null) {
    const hairSilSim = Math.max(0, 1 - Math.abs(a.midSideHair - b.midSideHair) * 1.45);
    total += hairSilSim * 0.45;
    wSum += 0.45;
  }

  // 2. 下巴正下方领口内搭衬衫颜色 + 明暗度相似度
  if (a.collarHist && b.collarHist) {
    const histSim = dotProduct(a.collarHist, b.collarHist);
    const lumSim = (a.collarLum !== null && b.collarLum !== null)
      ? Math.max(0, 1 - Math.abs(a.collarLum - b.collarLum) * 1.5)
      : histSim;
    const collarSim = 0.68 * histSim + 0.32 * lumSim;
    total += collarSim * 0.42;
    wSum += 0.42;
  }

  return wSum > 0 ? total / wSum : null;
}

/**
 * 提取区域外观综合特征（高斯平滑 HSV 颜色直方图 + 深色面料占比 darkFrac + 整体明暗度 + 暖冷色调 + 款式明暗反差）
 * 专为抗逆光/曝光差异设计：即便浅灰西装在逆光背阴下变暗，其“低深色占比 + 相邻亮度桶平滑 + 相对明暗”仍能 100% 锁定对应浅色套装！
 */
/**
 * 从四边泛洪识别外部纯白棚拍背景，生成前景/背景掩码（1 = 外部纯白背景，0 = 人物本体）
 * 彻底解决「把白大褂、白衬衫、米白风衣误当纯白背景删除」的问题！
 */
function buildOuterWhiteBgMask(rgba, w, h) {
  const total = w * h;
  const mask = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const isStudioWhite = (idx) => {
    const p = idx * 4;
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    // 严格匹配棚拍纯白底 (#FFFFFF ~ #F8F8F8)，避免渗入带面料阴影纹理的白大褂/白风衣
    return r >= 248 && g >= 248 && b >= 248 && (maxC - minC) <= 8;
  };

  const trySeed = (x, y) => {
    const idx = y * w + x;
    if (mask[idx] === 0 && isStudioWhite(idx)) {
      mask[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < w; x++) {
    trySeed(x, 0);
    trySeed(x, h - 1);
  }
  for (let y = 1; y < h - 1; y++) {
    trySeed(0, y);
    trySeed(w - 1, y);
  }

  while (head < tail) {
    const idx = queue[head++];
    const x = idx % w;
    const y = (idx - x) / w;
    if (x > 0) trySeed(x - 1, y);
    if (x + 1 < w) trySeed(x + 1, y);
    if (y > 0) trySeed(x, y - 1);
    if (y + 1 < h) trySeed(x, y + 1);
  }

  return mask;
}

/**
 * 提取区域外观综合特征（高斯平滑 HSV 颜色直方图 + 深色面料占比 darkFrac + 整体明暗度 + 暖冷色调 + 款式明暗反差）
 * 专为抗逆光/曝光差异设计：即便浅灰西装在逆光背阴下变暗，其“低深色占比 + 相邻亮度桶平滑 + 相对明暗”仍能 100% 锁定对应浅色套装！
 */
function computeZoneDescriptor(rgba, w, h, x0, y0, x1, y1, { ignoreWhiteBg = true, ignoreSkin = false, bgMask = null } = {}) {
  const bins = new Float32Array(28); // 0..7 灰度亮度桶(高斯平滑), 8..27 10色相×2明度桶
  const chromaBins = new Float32Array(12); // 12色相纯彩色直方图（精准区分明黄/酒红/藏青/绿等高辨识度服装色）
  let count = 0;
  let chromaCnt = 0;
  let lumSum = 0;
  let lumSqSum = 0;
  let warmthSum = 0;
  let darkCnt = 0;
  let lightCnt = 0;
  const ix0 = Math.max(0, Math.floor(x0 * w));
  const ix1 = Math.min(w, Math.ceil(x1 * w));
  const iy0 = Math.max(0, Math.floor(y0 * h));
  const iy1 = Math.min(h, Math.ceil(y1 * h));

  const effBgMask = bgMask || (ignoreWhiteBg ? buildOuterWhiteBgMask(rgba, w, h) : null);

  for (let y = iy0; y < iy1; y++) {
    for (let x = ix0; x < ix1; x++) {
      const pixIdx = y * w + x;
      if (effBgMask && effBgMask[pixIdx] === 1) continue;
      const p = pixIdx * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      if (ignoreSkin && isSkinPixelRgb(r, g, b)) continue;

      const rf = r / 255, gf = g / 255, bf = b / 255;
      const max = maxC / 255;
      const min = minC / 255;
      const d = max - min;
      const sat = max > 1e-4 ? d / max : 0;
      const lum = 0.299 * rf + 0.587 * gf + 0.114 * bf;

      lumSum += lum;
      lumSqSum += lum * lum;
      warmthSum += (rf - bf);
      if (lum < 0.26) darkCnt++;
      if (lum > 0.68 && sat < 0.24) lightCnt++;

      if (sat < 0.16) {
        // 对低饱和灰/黑/白/浅灰面料使用高斯核扩散到相邻亮度桶（抗逆光/过曝导致的跨桶漂移！）
        const pos = max * 7.0;
        let wNorm = 0;
        const tmpW = [0, 0, 0, 0, 0, 0, 0, 0];
        for (let k = 0; k < 8; k++) {
          const diff = (k - pos) / 1.15;
          const gw = Math.exp(-0.5 * diff * diff);
          tmpW[k] = gw;
          wNorm += gw;
        }
        const inv = wNorm > 1e-6 ? 1 / wNorm : 1;
        for (let k = 0; k < 8; k++) {
          bins[k] += tmpW[k] * inv;
        }
      } else {
        let hue = 0;
        if (max === rf) hue = ((gf - bf) / d) % 6;
        else if (max === gf) hue = (bf - rf) / d + 2;
        else hue = (rf - gf) / d + 4;
        if (hue < 0) hue += 6;
        const hBin = Math.min(9, Math.floor((hue / 6) * 10));
        const vBin = max < 0.48 ? 0 : 1;
        bins[8 + hBin * 2 + vBin] += 0.78;
        bins[8 + hBin * 2 + (1 - vBin)] += 0.22;

        // 对明显有色服装像素（黄外卖服/酒红西装/藏青西装/蓝牛仔裤等）写入环形高斯色相桶
        if (sat >= 0.22 && max >= 0.18) {
          const cPos = (hue / 6) * 12;
          const wSat = Math.min(1.5, sat * 1.4);
          for (let k = 0; k < 12; k++) {
            let dh = Math.abs(k - cPos);
            if (dh > 6) dh = 12 - dh;
            if (dh <= 1.8) {
              chromaBins[k] += Math.exp(-0.5 * (dh / 0.72) * (dh / 0.72)) * wSat;
            }
          }
          chromaCnt += wSat;
        }
      }
      count++;
    }
  }

  if (count < 10) return null;
  for (let i = 0; i < bins.length; i++) {
    bins[i] = Math.sqrt(Math.max(0, bins[i]) / count);
  }
  let chromaHist = null;
  if (chromaCnt >= 3) {
    let cSum = 0;
    for (let i = 0; i < 12; i++) cSum += chromaBins[i];
    if (cSum > 1e-6) {
      for (let i = 0; i < 12; i++) chromaBins[i] = Math.sqrt(chromaBins[i] / cSum);
      chromaHist = chromaBins;
    }
  }
  const meanLum = lumSum / count;
  const variance = Math.max(0, lumSqSum / count - meanLum * meanLum);
  const contrast = Math.sqrt(variance);
  const warmth = warmthSum / count;
  const darkFrac = darkCnt / count;
  const lightFrac = lightCnt / count;
  const satFrac = Math.min(1, chromaCnt / Math.max(1, count));

  return { hist: bins, chromaHist, meanLum, warmth, contrast, darkFrac, lightFrac, satFrac };
}

function compareZoneDescriptor(a, b, relLumA = null, relLumB = null) {
  if (!a || !b) return null;
  const histSim = dotProduct(a.hist, b.hist);
  const darkSim = Math.max(0, 1 - Math.abs((a.darkFrac ?? 0) - (b.darkFrac ?? 0)) * 1.55);
  const lightSim = Math.max(0, 1 - Math.abs((a.lightFrac ?? 0) - (b.lightFrac ?? 0)) * 1.65);
  const lumSim = Math.max(0, 1 - Math.abs(a.meanLum - b.meanLum) * 1.55);
  const warmSim = Math.max(0, 1 - Math.abs(a.warmth - b.warmth) * 2.8);
  const contrastSim = Math.max(0, 1 - Math.abs(a.contrast - b.contrast) * 2.4);

  let baseSim = 0.34 * histSim + 0.20 * darkSim + 0.14 * lightSim + 0.13 * lumSim + 0.11 * warmSim + 0.08 * contrastSim;

  // 显式彩色服装一致性加权：
  // - 双方均为鲜明彩色服装（如明黄外卖服 vs 明黄外卖服、酒红西装 vs 酒红西装）：色相一致大幅加分，色相冲突大幅扣分！
  // - 一方为鲜明彩色（如黄色外卖服 satFrac >= 0.22）、另一方为黑白灰素色（如黑西装保镖 satFrac < 0.08）：强力惩罚杜绝误匹配！
  const satA = a.satFrac ?? 0;
  const satB = b.satFrac ?? 0;
  const maxSat = Math.max(satA, satB);
  const minSat = Math.min(satA, satB);
  if (maxSat >= 0.14) {
    if (minSat >= 0.08 && a.chromaHist && b.chromaHist) {
      const chromaSim = dotProduct(a.chromaHist, b.chromaHist);
      const chromaWt = Math.min(0.46, 0.20 + maxSat * 0.45);
      baseSim = (1 - chromaWt) * baseSim + chromaWt * chromaSim;
    } else if (maxSat - minSat >= 0.12) {
      baseSim = Math.max(0, baseSim - Math.min(0.36, (maxSat - minSat) * 0.72));
    }
  }

  // 浅白/米白大衣 vs 纯黑西装强区分惩罚（防止克洛伊白风衣与黑衣保镖互相误配）
  const lightGap = Math.abs((a.lightFrac ?? 0) - (b.lightFrac ?? 0));
  const darkGap = Math.abs((a.darkFrac ?? 0) - (b.darkFrac ?? 0));
  if (lightGap > 0.35 && darkGap > 0.35) {
    baseSim = Math.max(0, baseSim - 0.16);
  }

  // 多人同框场景叠加“相对画面明暗度”相似度（抵消整张画面的逆光/暖光曝光偏移！）
  if (relLumA !== null && relLumB !== null) {
    const relSim = Math.max(0, 1 - Math.abs(relLumA - relLumB) * 0.85);
    return 0.82 * baseSim + 0.18 * relSim;
  }
  return baseSim;
}

function sampleRegionDescriptor(img, regionBox, opts) {
  const imgW = img.naturalWidth || img.width;
  const imgH = img.naturalHeight || img.height;
  const rx = Math.max(0, Math.min(1, regionBox.x));
  const ry = Math.max(0, Math.min(1, regionBox.y));
  const rw = Math.max(0, Math.min(1 - rx, regionBox.w));
  const rh = Math.max(0, Math.min(1 - ry, regionBox.h));
  if (rw * imgW < 6 || rh * imgH < 6) return null;

  const cw = 48;
  const ch = 48;
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, rx * imgW, ry * imgH, rw * imgW, rh * imgH, 0, 0, cw, ch);
  const rgba = ctx.getImageData(0, 0, cw, ch).data;
  return computeZoneDescriptor(rgba, cw, ch, 0, 0, 1, 1, opts);
}

/**
 * 提取人物四段式外观特征（发色 + 领口/内搭颜色 + 外套/上衣颜色 + 下装颜色）：
 * - 当 isHeadlessBody = true（三视图右侧无头正面全身）：自动修正采样区间（顶部即衣领，不再把裤腰当上衣！），
 *   并在画布外围加 1px 白边做边缘泛洪抠底，100% 保留白大褂/白风衣/白衬衫！
 * - 当已知真实人脸框 faceBoxNorm 时，头发、领口内搭、外套严格以人脸为锚点对齐！
 */
function extractBodyAppearance(img, box, ignoreWhiteBg = true, faceBoxNorm = null, facingDir = 0, isHeadlessBody = false) {
  const imgW = img.naturalWidth || img.width;
  const imgH = img.naturalHeight || img.height;
  const sx = Math.max(0, Math.floor(box.x * imgW));
  const sy = Math.max(0, Math.floor(box.y * imgH));
  const sw = Math.max(4, Math.min(imgW - sx, Math.ceil(box.w * imgW)));
  const sh = Math.max(4, Math.min(imgH - sy, Math.ceil(box.h * imgH)));

  // 为参考图四周留 1px 纯白外框，保证边缘泛洪一定连通到人物外部的棚拍纯白底
  const pad = ignoreWhiteBg ? 1 : 0;
  const cw = 56;
  const ch = 112;
  const canvas = document.createElement('canvas');
  canvas.width = cw + pad * 2;
  canvas.height = ch + pad * 2;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (pad > 0) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(img, sx, sy, sw, sh, pad, pad, cw, ch);
  const fullW = canvas.width;
  const fullH = canvas.height;
  const rgba = ctx.getImageData(0, 0, fullW, fullH).data;
  const bodyBgMask = ignoreWhiteBg ? buildOuterWhiteBgMask(rgba, fullW, fullH) : null;

  let hair = null;
  let collar = null;
  let upper = null;
  let lower = null;

  if (isHeadlessBody) {
    // 6视图无头全身像：y=0 即衣领/肩膀，y=0.02~0.24 为 V 领洗手衣/衬衫领带，y=0.06~0.44 为外套/白大褂/上衣，y=0.46~0.86 为裤/裙
    collar = computeZoneDescriptor(rgba, fullW, fullH, 0.30, 0.02, 0.70, 0.24, { ignoreWhiteBg, ignoreSkin: true, bgMask: bodyBgMask });
    upper = computeZoneDescriptor(rgba, fullW, fullH, 0.14, 0.06, 0.86, 0.44, { ignoreWhiteBg, ignoreSkin: true, bgMask: bodyBgMask });
    lower = computeZoneDescriptor(rgba, fullW, fullH, 0.18, 0.46, 0.82, 0.86, { ignoreWhiteBg, ignoreSkin: true, bgMask: bodyBgMask });
    return { hair, collar, upper, lower };
  }

  if (faceBoxNorm && faceBoxNorm.w > 0.015 && faceBoxNorm.h > 0.015) {
    const fx = faceBoxNorm.x;
    const fy = faceBoxNorm.y;
    const fw = faceBoxNorm.w;
    const fh = faceBoxNorm.h;

    // 1. 头发区：严格锚定在额头上方发冠
    const hairCx = typeof faceBoxNorm.hairCenterX === 'number' ? faceBoxNorm.hairCenterX : (fx + fw * 0.5);
    hair = sampleRegionDescriptor(img, {
      x: Math.max(0, hairCx - fw * 0.38),
      y: Math.max(0, fy - fh * 0.42),
      w: fw * 0.76,
      h: fh * 0.42
    }, { ignoreWhiteBg, ignoreSkin: true });

    const bx1 = box.x + box.w * 0.10;
    const bx2 = box.x + box.w * 0.90;
    const by2 = box.y + box.h;
    const torsoCx = typeof faceBoxNorm.hairCenterX === 'number' ? faceBoxNorm.hairCenterX : (fx + fw * 0.5);

    // 2. 领口/内搭区（精准锁定白大褂里的洗手衣 V 领、西装里的衬衫领带！）
    const colX1 = Math.max(bx1, torsoCx - fw * 0.42);
    const colX2 = Math.min(bx2, torsoCx + fw * 0.42);
    const colY1 = Math.min(by2 - 0.02, fy + fh * 1.12);
    const colY2 = Math.min(by2, fy + fh * 2.25);
    if (colX2 - colX1 > 0.012 && colY2 - colY1 > 0.018) {
      collar = sampleRegionDescriptor(img, {
        x: colX1,
        y: colY1,
        w: colX2 - colX1,
        h: colY2 - colY1
      }, { ignoreWhiteBg, ignoreSkin: true });
    }

    // 3. 上衣/外套区：按侧脸朝向非对称收口并约束在检测框内部核心区
    const leftSpan = facingDir === 1 ? fw * 0.90 : (facingDir === -1 ? fw * 0.45 : fw * 0.85);
    const rightSpan = facingDir === -1 ? fw * 0.90 : (facingDir === 1 ? fw * 0.45 : fw * 0.85);
    const ux1 = Math.max(bx1, torsoCx - leftSpan);
    const ux2 = Math.min(bx2, torsoCx + rightSpan);
    const uy1 = Math.min(by2 - 0.02, fy + fh * 1.25);
    const uy2 = Math.min(by2, fy + fh * 3.20);
    if (ux2 - ux1 > 0.018 && uy2 - uy1 > 0.03) {
      upper = sampleRegionDescriptor(img, {
        x: ux1,
        y: uy1,
        w: ux2 - ux1,
        h: uy2 - uy1
      }, { ignoreWhiteBg, ignoreSkin: true });
    }
  }

  if (!hair) {
    hair = computeZoneDescriptor(rgba, fullW, fullH, 0.28, 0.02, 0.72, 0.16, { ignoreWhiteBg, ignoreSkin: true, bgMask: bodyBgMask });
  }
  if (!collar) {
    collar = computeZoneDescriptor(rgba, fullW, fullH, 0.34, 0.17, 0.66, 0.32, { ignoreWhiteBg, ignoreSkin: true, bgMask: bodyBgMask });
  }
  if (!upper) {
    upper = computeZoneDescriptor(rgba, fullW, fullH, 0.20, 0.20, 0.80, 0.52, { ignoreWhiteBg, ignoreSkin: true, bgMask: bodyBgMask });
  }
  lower = computeZoneDescriptor(rgba, fullW, fullH, 0.22, 0.55, 0.78, 0.88, { ignoreWhiteBg, ignoreSkin: true, bgMask: bodyBgMask });

  return { hair, collar, upper, lower };
}

function compareBodyAppearance(a, b, isCloseUp = false, relA = null, relB = null) {
  if (!a || !b) return 0;
  let score = 0;
  let wSum = 0;
  // 四区加权：领口内搭（洗手衣/衬衫）+ 外套主色 + 下装裤裙 + 发色
  const weights = isCloseUp
    ? { hair: 0.20, collar: 0.28, upper: 0.52, lower: 0.0 }
    : { hair: 0.13, collar: 0.22, upper: 0.37, lower: 0.28 };

  for (const k of ['hair', 'collar', 'upper', 'lower']) {
    const wt = weights[k];
    if (wt > 0 && a[k] && b[k]) {
      const rA = relA && typeof relA[k] === 'number' ? relA[k] : null;
      const rB = relB && typeof relB[k] === 'number' ? relB[k] : null;
      const sim = compareZoneDescriptor(a[k], b[k], rA, rB);
      if (sim !== null) {
        score += sim * wt;
        wSum += wt;
      }
    }
  }
  return wSum > 0 ? score / wSum : 0;
}

async function fetchImageFromUrl(url) {
  let resp = null;
  try {
    resp = await fetch(url, { credentials: 'omit' });
  } catch (_) {}
  if (!resp || !resp.ok) {
    resp = await fetch(url, { credentials: 'include' });
  }
  if (!resp || !resp.ok) {
    throw new Error(`拉取角色参考图失败 (HTTP ${resp ? resp.status : 'network'})`);
  }
  const blob = await resp.blob();
  const objUrl = URL.createObjectURL(blob);
  try {
    return await loadImageFromDataUrl(objUrl);
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

function imageToCanvas(img, cropBox = null) {
  const imgW = img.naturalWidth || img.width;
  const imgH = img.naturalHeight || img.height;
  const sx = cropBox ? Math.max(0, Math.floor(cropBox.x * imgW)) : 0;
  const sy = cropBox ? Math.max(0, Math.floor(cropBox.y * imgH)) : 0;
  const sw = cropBox ? Math.max(4, Math.min(imgW - sx, Math.ceil(cropBox.w * imgW))) : imgW;
  const sh = cropBox ? Math.max(4, Math.min(imgH - sy, Math.ceil(cropBox.h * imgH))) : imgH;

  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  canvas.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
  return canvas;
}

/**
 * 在整张或局部画布上提取最清晰的人脸向量（自动兼容：三视图特写 + 纯全身照小头）
 */
async function extractBestFaceFromImage(img, personBoxes = []) {
  const imgW = img.naturalWidth || img.width;
  const imgH = img.naturalHeight || img.height;
  try {
    // 1. 先在整张图上直接跑 YuNet（有正脸特写时会自动选中最大最清晰的脸）
    const fullCanvas = imageToCanvas(img);
    let faces = await detectFacesOnCanvas(fullCanvas, 0.45);

    if (faces.length > 0) {
      // 优先选择面积 × 置信度最大的人脸（三视图里天然会锁定左侧正脸大头特写）
      faces.sort((a, b) => (b.w * b.h * b.score) - (a.w * a.h * a.score));
      const best = faces[0];
      const emb = await extractFaceEmbeddingFromCanvas(fullCanvas, best.landmarks);
      if (emb) {
        return {
          faceEmb: emb,
          faceScore: best.score,
          facePixelSize: Math.min(best.w, best.h),
          faceBox: { x: best.x, y: best.y, w: best.w, h: best.h },
          headExtra: extractHeadHairAndCollarProfile(fullCanvas, best, true)
        };
      }
    }

    // 2. 如果是纯全身照导致整图缩放到 640 后人脸太小未检出：用人物框裁出上部 45% 放大后再跑 YuNet
    if (personBoxes.length > 0) {
      const sorted = [...personBoxes].sort((a, b) => (b.w * b.h) - (a.w * a.h));
      for (const pBox of sorted.slice(0, 2)) {
        const headCrop = {
          x: Math.max(0, pBox.x - pBox.w * 0.1),
          y: Math.max(0, pBox.y - pBox.h * 0.05),
          w: Math.min(1, pBox.w * 1.2),
          h: Math.min(1, pBox.h * 0.45)
        };
        const headCanvas = imageToCanvas(img, headCrop);
        const subFaces = await detectFacesOnCanvas(headCanvas, 0.4);
        if (subFaces.length > 0) {
          subFaces.sort((a, b) => (b.w * b.h * b.score) - (a.w * a.h * a.score));
          const best = subFaces[0];
          const emb = await extractFaceEmbeddingFromCanvas(headCanvas, best.landmarks);
          if (emb) {
            const absBox = {
              x: best.x + Math.floor(headCrop.x * imgW),
              y: best.y + Math.floor(headCrop.y * imgH),
              w: best.w,
              h: best.h
            };
            return {
              faceEmb: emb,
              faceScore: best.score,
              facePixelSize: Math.min(best.w, best.h),
              faceBox: absBox,
              headExtra: extractHeadHairAndCollarProfile(fullCanvas, absBox, true)
            };
          }
        }
      }
    }
  } catch (err) {
    console.warn('[Nova截帧助手] 人脸模型未就绪，自动降级为衣着/发色特征比对:', err.message);
  }

  return { faceEmb: null, faceScore: 0, facePixelSize: 0, faceBox: null, headExtra: null };
}

/**
 * 在白底角色三视图（左侧大头特写 + 右侧正面/侧面/背面站立全身）上，
 * 像素级扫描非白前景列，精准框出“正面站立全身人物”的边界（< 1ms，绝不采到白边空隙！）
 */
function findFrontStandingBodyBoxOnRefSheet(fullCanvas) {
  try {
    const sw = 160;
    const sh = Math.max(48, Math.round(sw * (fullCanvas.height / Math.max(1, fullCanvas.width))));
    const tmp = document.createElement('canvas');
    tmp.width = sw;
    tmp.height = sh;
    const ctx = tmp.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(fullCanvas, 0, 0, sw, sh);
    const rgba = ctx.getImageData(0, 0, sw, sh).data;

    const isFg = (x, y) => {
      const p = (y * sw + x) * 4;
      const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
      const maxC = Math.max(r, g, b), minC = Math.min(r, g, b);
      return r < 246 || g < 246 || b < 246 || (maxC - minC) > 10;
    };

    const scanX0 = Math.floor(sw * 0.34);
    const scanX1 = Math.min(sw - 1, Math.floor(sw * 0.72));
    const yCheck0 = Math.floor(sh * 0.14);
    const yCheck1 = Math.floor(sh * 0.90);
    const ySpan = Math.max(1, yCheck1 - yCheck0);

    // 先跨过左侧大头照右侧的第一段白隙，再抓取第一段连续站立人物前景列
    let seenWhiteGap = false;
    let runStart = -1;
    let runEnd = -1;
    let gapTolerance = 0;

    for (let x = scanX0; x <= scanX1; x++) {
      let fg = 0;
      for (let y = yCheck0; y < yCheck1; y++) {
        if (isFg(x, y)) fg++;
      }
      const isColFg = (fg / ySpan) >= 0.14;
      if (!seenWhiteGap) {
        if (!isColFg) seenWhiteGap = true;
        continue;
      }
      if (isColFg) {
        if (runStart < 0) runStart = x;
        runEnd = x;
        gapTolerance = 0;
      } else if (runStart >= 0) {
        gapTolerance++;
        if (gapTolerance >= 2) {
          if (runEnd - runStart >= sw * 0.06) break;
          runStart = -1;
          runEnd = -1;
          gapTolerance = 0;
        }
      }
    }

    if (runStart >= 0 && runEnd - runStart >= sw * 0.06) {
      let rowStart = sh;
      let rowEnd = 0;
      for (let y = 0; y < sh; y++) {
        let fg = 0;
        for (let x = runStart; x <= runEnd; x++) {
          if (isFg(x, y)) fg++;
        }
        if (fg >= 2) {
          if (y < rowStart) rowStart = y;
          if (y > rowEnd) rowEnd = y;
        }
      }
      if (rowEnd > rowStart + sh * 0.35) {
        return {
          x: runStart / sw,
          y: rowStart / sh,
          w: (runEnd - runStart + 1) / sw,
          h: (rowEnd - rowStart + 1) / sh
        };
      }
    }
  } catch (_) {}

  // 回退标准四栏三视图正面站立区
  return { x: 0.39, y: 0.05, w: 0.19, h: 0.90 };
}

/**
 * 为左侧角色参考图构建特征档案（人脸向量 + 发型/领口轮廓 + 全身衣着颜色直方图）
 * 传入已拉取好的 preloadedImg（网络并发下载，ONNX 推理严格串行，避免 Session already started）
 */
async function getOrBuildReferenceProfile(ref, preloadedImg = null) {
  if (!ref?.imageUrl) return { name: ref?.name || '', faceEmb: null, faceEmbs: [], headExtra: null, bodyHist: null, inShotPrompt: Boolean(ref?.inShotPrompt) };
  if (refProfileCache.has(ref.imageUrl)) {
    return { name: ref.name, inShotPrompt: Boolean(ref.inShotPrompt), ...refProfileCache.get(ref.imageUrl) };
  }

  try {
    const img = preloadedImg || await fetchImageFromUrl(ref.imageUrl);
    const imgW = img.naturalWidth || img.width;
    const imgH = img.naturalHeight || img.height;
    const isWideSheet = imgW > imgH * 1.15;

    // 1. 一次性提取参考图上的多角度人脸向量库（6视图自动提取：正脸大特写 + 左45° + 右45° 全部3张！）
    let faceEmb = null;
    const faceEmbs = [];
    let faceScore = 0;
    let headExtra = null;
    let portraitHairDesc = null;
    let bestFaceNormCx = -1;
    let detectedFaces = [];
    const fullCanvas = imageToCanvas(img);
    try {
      detectedFaces = await detectFacesOnCanvas(fullCanvas, 0.42);
      if (detectedFaces.length > 0) {
        detectedFaces.sort((a, b) => (b.w * b.h * b.score) - (a.w * a.h * a.score));
        const best = detectedFaces[0];
        bestFaceNormCx = (best.x + best.w * 0.5) / Math.max(1, imgW);

        // 优先提取左侧特写区最多 3 张不同角度的人脸模板（大幅提升截帧中侧脸/半侧脸识别率！）
        const facePool = isWideSheet
          ? detectedFaces.filter((f) => (f.x + f.w * 0.5) < imgW * 0.52)
          : detectedFaces;
        const chosenFaces = (facePool.length > 0 ? facePool : detectedFaces).slice(0, 3);
        for (const f of chosenFaces) {
          const emb = await extractFaceEmbeddingFromCanvas(fullCanvas, f.landmarks);
          if (emb) faceEmbs.push(emb);
        }
        if (faceEmbs.length > 0) {
          faceEmb = faceEmbs[0];
          faceScore = best.score;
        }
        headExtra = extractHeadHairAndCollarProfile(fullCanvas, best, true);
        // 三视图右侧正面站立全身通常没有头部，直接从左侧正脸大头特写的额头上方采样真实发色！
        const fxN = best.x / Math.max(1, imgW);
        const fyN = best.y / Math.max(1, imgH);
        const fwN = best.w / Math.max(1, imgW);
        const fhN = best.h / Math.max(1, imgH);
        portraitHairDesc = sampleRegionDescriptor(img, {
          x: fxN + fwN * 0.12,
          y: Math.max(0, fyN - fhN * 0.42),
          w: fwN * 0.76,
          h: fhN * 0.42
        }, { ignoreWhiteBg: true, ignoreSkin: true });
      }
    } catch (err) {
      console.warn('[Nova截帧助手] 参考图人脸提取降级:', err.message);
    }

    // 2. 提取全身衣着特征：
    //    - 标准三视图（宽图且左侧已有特写大头）：直接像素级精扫右侧正面站立全身区，自动判断是否无头裁剪！
    //    - 纯全身照或未找到大头照：跑 YOLOv8n 找主人物框，并补裁头部放大重跑 YuNet
    let bodyBox = { x: 0.15, y: 0.05, w: 0.7, h: 0.9 };
    let isHeadlessBody = false;
    const isCrowdRef = Boolean(ref.isGroup) || /群像|保镖|黑衣人|随从|侍者|保安|路人|群演|打手|士兵/.test(ref.name || '');
    if (!isCrowdRef && isWideSheet && faceEmb && bestFaceNormCx >= 0 && bestFaceNormCx < 0.48) {
      bodyBox = findFrontStandingBodyBoxOnRefSheet(fullCanvas);
      // 检查右侧正面站立区顶部 28% 是否检出人脸；若无人脸则是典型“无头全身三视图”
      const bx1Px = bodyBox.x * imgW;
      const bx2Px = (bodyBox.x + bodyBox.w) * imgW;
      const by1Px = bodyBox.y * imgH;
      const byHeadPx = (bodyBox.y + bodyBox.h * 0.30) * imgH;
      const hasFaceOnStandingBody = detectedFaces.some((f) => {
        const fcx = f.x + f.w * 0.5;
        const fcy = f.y + f.h * 0.5;
        return fcx >= bx1Px && fcx <= bx2Px && fcy >= by1Px && fcy <= byHeadPx;
      });
      isHeadlessBody = !hasFaceOnStandingBody;
    } else {
      const refDataUrl = fullCanvas.toDataURL('image/jpeg', 0.88);
      const detRes = await detectPersonsLocal(refDataUrl, 0.25);
      const pBoxes = detRes.detections || [];

      if (!faceEmb && pBoxes.length > 0) {
        const fallbackFace = await extractBestFaceFromImage(img, pBoxes);
        faceEmb = fallbackFace.faceEmb;
        if (faceEmb) faceEmbs.push(faceEmb);
        faceScore = fallbackFace.faceScore;
        if (!headExtra) headExtra = fallbackFace.headExtra;
      }

      if (pBoxes.length === 1) {
        bodyBox = pBoxes[0];
      } else if (pBoxes.length > 1) {
        if (isCrowdRef) {
          // 群像图（如一排黑衣保镖）：取画面最居中的一个站立个体作为服装特征样本，避免把整排人群混采样
          const sortedMid = [...pBoxes].sort((a, b) => Math.abs((a.x + a.w * 0.5) - 0.5) - Math.abs((b.x + b.w * 0.5) - 0.5));
          bodyBox = sortedMid[0];
        } else if (isWideSheet) {
          const standing = pBoxes
            .filter((b) => (b.h * imgH) / Math.max(1, b.w * imgW) > 1.55)
            .sort((a, b) => a.x - b.x);
          bodyBox = standing[0] || pBoxes[pBoxes.length - 1];
        } else {
          bodyBox = [...pBoxes].sort((a, b) => (b.w * b.h) - (a.w * a.h))[0];
        }
      }
    }

    const bodyHist = extractBodyAppearance(img, bodyBox, true, null, 0, isHeadlessBody);
    if (portraitHairDesc && !isCrowdRef) {
      bodyHist.hair = portraitHairDesc;
    }
    // 群像角色不锁定某一张具体脸（如不同保镖戴墨镜或长相不同），专注衣着/剪影匹配
    const profile = {
      faceEmb: isCrowdRef ? null : faceEmb,
      faceEmbs: isCrowdRef ? [] : faceEmbs,
      faceScore: isCrowdRef ? 0 : faceScore,
      headExtra: isCrowdRef ? null : headExtra,
      bodyHist,
      isGroup: isCrowdRef
    };
    refProfileCache.set(ref.imageUrl, profile);
    return { name: ref.name, inShotPrompt: Boolean(ref.inShotPrompt), ...profile };
  } catch (err) {
    console.warn(`[Nova截帧助手] 参考图特征提取失败 (${ref.name}):`, err.message);
    return { name: ref.name, faceEmb: null, faceEmbs: [], faceScore: 0, headExtra: null, bodyHist: null, inShotPrompt: Boolean(ref?.inShotPrompt) };
  }
}

/**
 * 全局最优最大权分配（Hungarian / Kuhn-Munkres 算法，O(N^3) < 0.3ms，任意人数和角色数均求精确全局最优！）
 * 支持列允许留空（当某人分数过低或人数多于角色数时返回 -1）
 */
function solveOptimalAssignment(scoreMatrix) {
  const numP = scoreMatrix.length;
  if (numP === 0) return [];
  const numC = scoreMatrix[0].length;
  if (numC === 0) return new Array(numP).fill(-1);

  const n = Math.max(numP, numC);
  // 构建 n x n 成本矩阵（最大化 score 等价于最小化 maxScore - score，补齐虚列成本 = maxScore 即得分 0）
  let maxVal = 0;
  for (let i = 0; i < numP; i++) {
    for (let j = 0; j < numC; j++) {
      if (scoreMatrix[i][j] > maxVal) maxVal = scoreMatrix[i][j];
    }
  }
  const cost = Array.from({ length: n + 1 }, () => new Float64Array(n + 1));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= n; j++) {
      const s = (i <= numP && j <= numC) ? Math.max(0, scoreMatrix[i - 1][j - 1]) : 0;
      cost[i][j] = maxVal - s;
    }
  }

  const u = new Float64Array(n + 1);
  const v = new Float64Array(n + 1);
  const p = new Int32Array(n + 1);
  const way = new Int32Array(n + 1);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(n + 1).fill(Infinity);
    const used = new Uint8Array(n + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cur = cost[i0][j] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const assign = new Array(numP).fill(-1);
  for (let j = 1; j <= numC; j++) {
    if (p[j] >= 1 && p[j] <= numP) {
      assign[p[j] - 1] = j - 1;
    }
  }
  return assign;
}

/**
 * 过滤远景微小路人（例如大厦门口极远处的微小虚化路人，高度不足前景主人物一半且脚底明显在远处背景平面），
 * 以画面最大的前 3 位前景人物为尺度基准，彻底防止远景路人抢走前景主角名字！
 */
function filterDistantBackgroundPersons(items) {
  if (!Array.isArray(items) || items.length < 2) return items;
  const descHeights = items.map((it) => it.box.h).sort((a, b) => b - a);
  const topK = Math.min(3, descHeights.length);
  const fgRefH = descHeights.slice(0, topK).reduce((s, v) => s + v, 0) / topK;
  const bottoms = items.map((it) => it.box.y + it.box.h).sort((a, b) => a - b);
  const fgFeetY = bottoms[Math.min(bottoms.length - 1, Math.floor(bottoms.length * 0.72))];
  if (fgRefH < 0.08) return items;

  const kept = items.filter((it) => {
    const b = it.box;
    const hasClearFace = Boolean(it.face && Math.min(it.face.w, it.face.h) >= 26 && it.face.score >= 0.68);
    if (hasClearFace) return true;
    const tooTiny = b.h < fgRefH * 0.50;
    const farBehind = (b.y + b.h) < (fgFeetY - fgRefH * 0.30);
    if (tooTiny && farBehind) return false;
    // 极小背景噪点框（不到主体高度 38%）直接过滤
    if (b.h < fgRefH * 0.38 && (b.score || 0) < 0.78) return false;
    return true;
  });
  return kept.length > 0 ? kept : items;
}

/**
 * 过滤“无人脸 + 低置信度 + 大面积落在其他真人框并集内部”的虚空残影框
 * （例如坐姿拿纸时在手臂/桌椅/两人缝隙间误检出的假人框；绝不误删任何有人脸或独立站立的真人！）
 */
function filterGhostOverlapDetections(items) {
  if (!Array.isArray(items) || items.length <= 1) return items;
  const kept = items.filter((it, idx) => {
    if (it.face) return true; // 有人脸确认 -> 绝对保留
    const score = Number(it.box?.score) || 0;
    if (score >= 0.58) return true; // 高置信度独立人物 -> 保留

    // 抽样 10×10 网格计算该无人脸低分框被其它“有人脸或更高置信度人物框”并集覆盖的比例
    const b = it.box;
    let covered = 0;
    const steps = 10;
    for (let gy = 0; gy < steps; gy++) {
      const py = b.y + ((gy + 0.5) / steps) * b.h;
      for (let gx = 0; gx < steps; gx++) {
        const px = b.x + ((gx + 0.5) / steps) * b.w;
        for (let j = 0; j < items.length; j++) {
          if (j === idx) continue;
          const o = items[j];
          const oScore = Number(o.box?.score) || 0;
          if (!o.face && oScore <= score + 0.04) continue;
          const ob = o.box;
          if (px >= ob.x && px <= ob.x + ob.w && py >= ob.y && py <= ob.y + ob.h) {
            covered++;
            break;
          }
        }
      }
    }
    const unionCoverage = covered / (steps * steps);
    return unionCoverage < 0.54;
  });
  return kept.length > 0 ? kept : items;
}

/**
 * 综合人脸相似度 + 衣着/发色相似度 + 提示词方位先验，自动匹配截帧中每个人物的正确名字
 */
async function matchCharactersLocal({ imageDataUrl, detections, references, spatialPriors = null }) {
  const t0 = performance.now();
  if (!Array.isArray(detections) || detections.length === 0 || !Array.isArray(references) || references.length === 0) {
    return { ok: true, matches: [], elapsedMs: 0 };
  }

  // 1. 先并发拉取未缓存的参考图（仅网络 I/O 并发，速度最快）
  const [frameImg, preloadedImgs] = await Promise.all([
    loadImageFromDataUrl(imageDataUrl),
    Promise.all(
      references.map(async (r) => {
        if (!r?.imageUrl || refProfileCache.has(r.imageUrl)) return null;
        try {
          return await fetchImageFromUrl(r.imageUrl);
        } catch (e) {
          console.warn(`[Nova截帧助手] 拉取角色图失败 (${r.name}):`, e.message);
          return null;
        }
      })
    )
  ]);

  // 2. 逐个串行跑 ONNX 提取人脸 + 衣着特征（彻底避免 WASM Session already started 并发冲突）
  const refProfiles = [];
  for (let i = 0; i < references.length; i++) {
    refProfiles.push(await getOrBuildReferenceProfile(references[i], preloadedImgs[i]));
  }

  const imgW = frameImg.naturalWidth || frameImg.width;
  const imgH = frameImg.naturalHeight || frameImg.height;
  const fullFrameCanvas = imageToCanvas(frameImg);

  // 3. 极速优化：先对整张视频帧只跑 1 次 YuNet，一次性找出画面里所有清晰人脸（避免 7 个人跑 7 次 640×640 推理！）
  let globalFaces = [];
  try {
    globalFaces = await detectFacesOnCanvas(fullFrameCanvas, 0.42);
  } catch (e) {
    console.warn('[Nova截帧助手] 全图人脸检测异常:', e?.message || e);
  }

  // 将全图检出的每张人脸精准归属到最匹配的 1 个人物框（严格要求人脸中心落在框内，杜绝相邻人物抢脸！）
  const workingItems = detections.map((box, origIdx) => ({
    box,
    priorRow: (spatialPriors && spatialPriors[origIdx]) ? spatialPriors[origIdx] : null,
    face: null
  }));

  const usedF = new Set();
  if (globalFaces.length > 0) {
    const pairs = [];
    for (let pIdx = 0; pIdx < workingItems.length; pIdx++) {
      const b = workingItems[pIdx].box;
      const bx1 = b.x * imgW;
      const by1 = b.y * imgH;
      const bx2 = (b.x + b.w) * imgW;
      const by2 = (b.y + b.h) * imgH;
      const bwPx = Math.max(1, bx2 - bx1);
      const bhPx = Math.max(1, by2 - by1);
      for (let fIdx = 0; fIdx < globalFaces.length; fIdx++) {
        const f = globalFaces[fIdx];
        const fcx = f.x + f.w * 0.5;
        const fcy = f.y + f.h * 0.5;
        // 严格要求人脸中心位于人物框内部（不再向外溢 8%，彻底防止小雅误抢旁边财务主管的脸！）
        if (fcx < bx1 + bwPx * 0.01 || fcx > bx2 - bwPx * 0.01) continue;
        if (fcy < by1 - bhPx * 0.06 || fcy > by1 + bhPx * 0.56) continue;
        // 防止极大或极小不合理跨尺度误绑
        if (f.w > bwPx * 1.15) continue;
        const expectedY = by1 + Math.min(bhPx * 0.16, f.h * 1.15);
        const normDy = Math.abs(fcy - expectedY) / Math.max(1, bhPx * 0.35);
        const normDx = Math.abs(fcx - (bx1 + bwPx * 0.5)) / Math.max(1, bwPx * 0.55);
        const fitScore = f.score * 1.6 - normDy * 0.9 - normDx * 0.65;
        pairs.push({ pIdx, fIdx, fitScore });
      }
    }
    pairs.sort((a, b) => b.fitScore - a.fitScore);
    const usedP = new Set();
    for (const pr of pairs) {
      if (usedP.has(pr.pIdx) || usedF.has(pr.fIdx)) continue;
      workingItems[pr.pIdx].face = globalFaces[pr.fIdx];
      usedP.add(pr.pIdx);
      usedF.add(pr.fIdx);
    }

    // 自动补回被人群遮挡导致 YOLOv8n 漏框、但 YuNet 清晰检出人脸的角色（如站在后排的财务主管！）
    for (let fIdx = 0; fIdx < globalFaces.length; fIdx++) {
      if (usedF.has(fIdx)) continue;
      const f = globalFaces[fIdx];
      if (f.score < 0.56 || Math.min(f.w, f.h) < 18) continue;
      const fcx = f.x + f.w * 0.5;
      const fcy = f.y + f.h * 0.5;
      // 避免与已归属人脸重合
      let dupFace = false;
      for (const it of workingItems) {
        if (!it.face) continue;
        if (computeIoU(f, it.face) > 0.2) {
          dupFace = true;
          break;
        }
      }
      if (dupFace) continue;

      const synX = Math.max(0, (fcx - f.w * 1.15) / imgW);
      const synY = Math.max(0, (f.y - f.h * 0.50) / imgH);
      const synW = Math.min(1 - synX, (f.w * 2.3) / imgW);
      const synH = Math.min(1 - synY, (f.h * 6.0) / imgH);
      workingItems.push({
        box: {
          x: synX,
          y: synY,
          w: Math.max(0.04, synW),
          h: Math.max(0.12, synH),
          score: f.score,
          fromFaceRecovery: true
        },
        priorRow: null,
        face: f
      });
      usedF.add(fIdx);
    }
  }

  // 过滤虚空假人残影框 + 远景微小路人，再按从左到右排序
  const cleanWorkingItems = filterDistantBackgroundPersons(filterGhostOverlapDetections(workingItems));
  cleanWorkingItems.sort((a, b) => (a.box.x + a.box.w * 0.5) - (b.box.x + b.box.w * 0.5));
  const workingDetections = cleanWorkingItems.map((it) => it.box);
  const assignedFaceForPerson = cleanWorkingItems.map((it) => it.face);

  // 3.5 对多人全景中的小脸做 1 次宫格批量高精关键点精修（只加 ~110ms，5 点对齐精度飙升！）
  const refinedAssignedFaces = await refineSmallFacesInBatch(fullFrameCanvas, assignedFaceForPerson);

  // 为视频帧中每个检测到的人物提取：人脸向量 + 质量信号(正面度/清晰度) + 精确人脸框 + 发型/领口轮廓 + 锚定衣着特征
  const personFeatures = [];
  for (let pIdx = 0; pIdx < workingDetections.length; pIdx++) {
    const box = workingDetections[pIdx];
    const isCloseUp = box.h > 0.62 || (box.w > 0.36 && box.h > 0.45);
    let faceEmb = null;
    let faceQuality = 0;
    let frontality = 1.0;
    let facingDir = 0;
    let faceBoxNorm = null;
    let layoutFaceBox = null;
    let headExtra = null;
    let faceErrMsg = '';

    // 排版锚点与云端预处理 100% 同源：直接采用整图 YuNet 原始人脸框（不让局部小脸精修/放大补检拽偏标签位置）
    const rawGlobalFace = cleanWorkingItems[pIdx].face;
    if (rawGlobalFace) {
      const qGlobal = computeFaceQualitySignals(fullFrameCanvas, rawGlobalFace, imgW, imgH);
      const hcGlobal = estimateHairCrownMetrics(fullFrameCanvas, rawGlobalFace, box, qGlobal.facingDir, qGlobal.frontality);
      layoutFaceBox = {
        x: Math.max(0, Math.min(1, rawGlobalFace.x / imgW)),
        y: Math.max(0, Math.min(1, rawGlobalFace.y / imgH)),
        w: Math.max(0.01, Math.min(1, rawGlobalFace.w / imgW)),
        h: Math.max(0.01, Math.min(1, rawGlobalFace.h / imgH)),
        ...(hcGlobal || {})
      };
    }

    try {
      let bestFace = refinedAssignedFaces[pIdx];
      let srcCanvasForAlign = fullFrameCanvas;
      let cropOffX = 0;
      let cropOffY = 0;

      // 仅当整图 1 次 YuNet 未检出该人物人脸时，才对该人物单独裁头部放大补检（且绝不抢邻框已归属人脸！）
      if (!bestFace) {
        const headFrac = isCloseUp ? 0.65 : 0.38;
        const headCrop = {
          x: Math.max(0, box.x),
          y: Math.max(0, box.y - box.h * 0.02),
          w: Math.min(1 - box.x, box.w),
          h: Math.min(1, box.h * headFrac)
        };
        cropOffX = Math.floor(headCrop.x * imgW);
        cropOffY = Math.floor(headCrop.y * imgH);
        const headCanvas = imageToCanvas(frameImg, headCrop);
        const subFaces = await detectFacesOnCanvas(headCanvas, 0.46);
        const validSubs = subFaces.filter((sf) => {
          const absBox = { x: sf.x + cropOffX, y: sf.y + cropOffY, w: sf.w, h: sf.h };
          const absCx = absBox.x + absBox.w * 0.5;
          if (absCx < box.x * imgW || absCx > (box.x + box.w) * imgW) return false;
          for (let j = 0; j < refinedAssignedFaces.length; j++) {
            if (j === pIdx || !refinedAssignedFaces[j]) continue;
            if (computeIoU(absBox, refinedAssignedFaces[j]) > 0.2) return false;
          }
          return true;
        });
        if (validSubs.length > 0) {
          validSubs.sort((a, b) => (b.w * b.h * b.score) - (a.w * a.h * a.score));
          bestFace = validSubs[0];
          srcCanvasForAlign = headCanvas;
        }
      }

      if (bestFace) {
        const minSidePx = Math.min(bestFace.w, bestFace.h);
        const absX = bestFace.x + cropOffX;
        const absY = bestFace.y + cropOffY;
        const absFaceBox = {
          x: absX,
          y: absY,
          w: bestFace.w,
          h: bestFace.h,
          score: bestFace.score,
          landmarks: bestFace.landmarks.map(([lx, ly]) => [lx + cropOffX, ly + cropOffY])
        };
        faceBoxNorm = {
          x: Math.max(0, Math.min(1, absX / imgW)),
          y: Math.max(0, Math.min(1, absY / imgH)),
          w: Math.max(0.01, Math.min(1, bestFace.w / imgW)),
          h: Math.max(0.01, Math.min(1, bestFace.h / imgH))
        };

        const qSig = computeFaceQualitySignals(fullFrameCanvas, absFaceBox, imgW, imgH);
        frontality = qSig.frontality;
        facingDir = qSig.facingDir;

        const hairCrown = estimateHairCrownMetrics(fullFrameCanvas, absFaceBox, box, facingDir, frontality);
        if (hairCrown) {
          faceBoxNorm.hairCenterX = hairCrown.hairCenterX;
          faceBoxNorm.hairLeftX = hairCrown.hairLeftX;
          faceBoxNorm.hairRightX = hairCrown.hairRightX;
        }

        headExtra = extractHeadHairAndCollarProfile(fullFrameCanvas, absFaceBox, false, facingDir);

        if (minSidePx >= 18 && bestFace.score >= 0.45) {
          faceEmb = await extractFaceEmbeddingFromCanvas(srcCanvasForAlign, bestFace.landmarks);
          if (faceEmb) {
            faceQuality = qSig.faceQuality;
          }
        }
      }
    } catch (e) {
      faceErrMsg = e?.message || String(e);
      console.warn('[Nova截帧助手] 视频帧人脸提取异常:', faceErrMsg);
    }

    // 衣着与发色提取：传入 faceBoxNorm 与侧脸朝向 facingDir，半身特写/侧身站位都不会把面前浅色背景墙采成上衣！
    const bodyHist = extractBodyAppearance(frameImg, box, false, faceBoxNorm, facingDir);
    const anchorFaceBox = layoutFaceBox || estimateHeadAnchorFromPixels(fullFrameCanvas, box);
    personFeatures.push({
      box,
      faceBoxNorm: anchorFaceBox,
      faceEmb,
      faceQuality,
      frontality,
      headExtra,
      bodyHist,
      isCloseUp,
      priorRow: cleanWorkingItems[pIdx].priorRow,
      faceErrMsg
    });
  }

  // 将参考档案按“唯一角色名”分组（同一角色支持多套造型卡如「伊森·外卖服」+「伊森·狼狈外卖服」，自动取最匹配那套造型）
  const charGroups = [];
  const charGroupMap = new Map();
  for (let cIdx = 0; cIdx < refProfiles.length; cIdx++) {
    const rp = refProfiles[cIdx];
    const name = rp?.name || '';
    if (!name) continue;
    let grp = charGroupMap.get(name);
    if (!grp) {
      grp = { name, isGroup: Boolean(rp.isGroup), entries: [] };
      charGroupMap.set(name, grp);
      charGroups.push(grp);
    } else if (rp.isGroup) {
      grp.isGroup = true;
    }
    grp.entries.push({ rp, origIdx: cIdx });
  }

  // 计算多人同框“相对明暗度”（当人数>=3且参考角色>=3时启用）：
  // 同一视频帧共享逆光/暖光曝光，同一批参考卡共享白底棚拍曝光，
  // 用“相对全场均值明暗度”抵消逆光压暗，让逆光浅灰西装（小雅）与纯黑西装（同事甲）彻底拉开鸿沟！
  const useRelLum = personFeatures.length >= 3 && charGroups.length >= 3;
  function computeGroupRelLums(items) {
    if (!useRelLum) return items.map(() => null);
    let uSum = 0, uCnt = 0, lSum = 0, lCnt = 0;
    for (const it of items) {
      if (it?.bodyHist?.upper) { uSum += it.bodyHist.upper.meanLum; uCnt++; }
      if (it?.bodyHist?.lower) { lSum += it.bodyHist.lower.meanLum; lCnt++; }
    }
    const uMean = uCnt >= 3 ? Math.max(0.14, uSum / uCnt) : null;
    const lMean = lCnt >= 3 ? Math.max(0.14, lSum / lCnt) : null;
    return items.map((it) => ({
      upper: (uMean && it?.bodyHist?.upper) ? Math.min(2.2, it.bodyHist.upper.meanLum / uMean) : null,
      lower: (lMean && it?.bodyHist?.lower) ? Math.min(2.2, it.bodyHist.lower.meanLum / lMean) : null
    }));
  }
  const personRelLums = computeGroupRelLums(personFeatures);
  const refRelLums = computeGroupRelLums(refProfiles);

  function scorePersonAgainstRef(pf, pRel, rp, rRel, prior) {
    const refEmbs = (Array.isArray(rp.faceEmbs) && rp.faceEmbs.length > 0)
      ? rp.faceEmbs
      : (rp.faceEmb ? [rp.faceEmb] : []);
    const hasFacePair = Boolean(pf.faceEmb && refEmbs.length > 0 && pf.faceQuality > 0);
    let faceSim = 0;
    if (hasFacePair) {
      // 多角度人脸模板库（正面 + 左45° + 右45°）：取最高匹配角度并轻度融合次高角度，大幅提升侧脸识别稳定性
      const sims = refEmbs.map((emb) => Math.max(0, dotProduct(pf.faceEmb, emb))).sort((a, b) => b - a);
      faceSim = sims.length >= 2 ? (0.82 * sims[0] + 0.18 * sims[1]) : sims[0];
    }
    const clothSim = compareBodyAppearance(pf.bodyHist, rp.bodyHist, pf.isCloseUp, pRel, rRel);
    const headExtraSim = compareHeadHairAndCollar(pf.headExtra, rp.headExtra);

    let total = 0;
    if (hasFacePair) {
      // 动态权衡：
      // - 清晰正脸（faceQuality ~ 0.90）：人脸 58% + 发型领口 14% + 四区衣着(含领口内搭) 28%
      // - 中景正脸（faceQuality ~ 0.55）：人脸 42% + 发型领口 16% + 四区衣着 42%
      // - 极度侧脸或远景小脸/虚化脸（faceQuality ~ 0.15~0.28）：人脸降到 22~30%，四区衣着占主导！
      const wFace = 0.18 + 0.42 * pf.faceQuality; // 0.21 ~ 0.60
      const rest = Math.max(0.24, 1 - wFace);
      if (headExtraSim !== null) {
        const wPrior = prior !== null ? rest * 0.14 : 0;
        const visualRest = rest - wPrior;
        const headRatio = (pf.frontality < 0.45 && !pf.isCloseUp) ? 0.20 : 0.30;
        const wHead = visualRest * headRatio;
        const wCloth = visualRest * (1 - headRatio);
        total = wFace * faceSim + wHead * headExtraSim + wCloth * clothSim + wPrior * (prior || 0);
      } else {
        const wPrior = prior !== null ? rest * 0.16 : 0;
        const wCloth = rest - wPrior;
        total = wFace * faceSim + wCloth * clothSim + wPrior * (prior || 0);
      }
    } else {
      // 侧背影/远景未检出人脸：四区全身衣着（领口内搭+外套+下装+发色）为主
      const visualSim = headExtraSim !== null ? (0.80 * clothSim + 0.20 * headExtraSim) : clothSim;
      total = prior !== null ? (0.76 * visualSim + 0.24 * prior) : visualSim;
    }

    // 本镜头提示词明确提及的角色给予适度相关性加成（不压过清晰视觉证据，但可打破同穿搭平局）
    if (rp.inShotPrompt) {
      total = Math.min(1.0, total + 0.045);
    }

    return { total, faceSim, clothSim, hasFacePair };
  }

  // 构建 P × G（唯一角色数）综合相似度矩阵，每个角色取所有造型卡中的最高匹配分
  const bestDetailMatrix = personFeatures.map((pf, pIdx) => {
    const pRel = personRelLums[pIdx];
    return charGroups.map((grp) => {
      let best = { total: -1, faceSim: 0, clothSim: 0, hasFacePair: false };
      for (const { rp, origIdx } of grp.entries) {
        const prior = (pf.priorRow && typeof pf.priorRow[origIdx] === 'number')
          ? pf.priorRow[origIdx]
          : null;
        const res = scorePersonAgainstRef(pf, pRel, rp, refRelLums[origIdx], prior);
        if (res.total > best.total) best = res;
      }
      return best;
    });
  });

  // 构建全局最优分配槽位：
  // - 独立角色 (!isGroup)：严格 1 对 1（仅占 1 个槽位，绝不重名）
  // - 群像角色 (isGroup，如黑衣保镖)：支持 1 对多（展开多个槽位并施加轻微 -0.035 让位系数，让独立主角优先锁定自己，其余全部保镖精准归队「黑衣保镖」！）
  const slotToGroupIdx = [];
  const slotPenalty = [];
  const individualCount = charGroups.filter((g) => !g.isGroup).length;
  const maxGroupCopies = Math.max(1, personFeatures.length - Math.max(0, individualCount - 2));
  for (let gIdx = 0; gIdx < charGroups.length; gIdx++) {
    const grp = charGroups[gIdx];
    const copies = grp.isGroup ? Math.min(personFeatures.length, Math.max(2, maxGroupCopies)) : 1;
    for (let k = 0; k < copies; k++) {
      slotToGroupIdx.push(gIdx);
      slotPenalty.push(grp.isGroup ? 0.035 + k * 0.002 : 0);
    }
  }

  const slotScoreMatrix = bestDetailMatrix.map((row) =>
    slotToGroupIdx.map((gIdx, sIdx) => {
      const raw = row[gIdx].total;
      const pen = slotPenalty[sIdx];
      // 群像角色要求一定衣着相似度门槛，避免把浅色/鲜艳服装的人物乱标成保镖
      if (charGroups[gIdx].isGroup && row[gIdx].clothSim < 0.42) return 0;
      return Math.max(0, raw - pen);
    })
  );
  const slotAssignment = solveOptimalAssignment(slotScoreMatrix);
  const refFacesCount = refProfiles.filter((r) => Boolean(r.faceEmb)).length;
  const frameFacesCount = personFeatures.filter((p) => Boolean(p.faceEmb)).length;

  const matches = slotAssignment.map((sIdx, pIdx) => {
    const pf = personFeatures[pIdx];
    const gIdx = sIdx >= 0 ? slotToGroupIdx[sIdx] : -1;
    if (gIdx < 0 || !charGroups[gIdx]) {
      return { name: null, score: 0, faceSim: 0, clothSim: 0, method: 'none', faceBox: pf?.faceBoxNorm || null };
    }
    const grp = charGroups[gIdx];
    const det = bestDetailMatrix[pIdx][gIdx];
    const hasReliableFace = det.hasFacePair && pf.faceQuality >= 0.28 && det.faceSim >= 0.18;
    // 严格拒识门槛：既无人脸确认、穿搭相似度又低 -> 宁可留待命名，绝不把路人强行套成主角！
    if (det.total < 0.33 || (!hasReliableFace && det.clothSim < 0.38 && det.total < 0.42)) {
      return { name: null, score: 0, faceSim: 0, clothSim: 0, method: 'none', faceBox: pf?.faceBoxNorm || null };
    }
    return {
      name: grp.name,
      score: Math.round(Math.max(0, det.total) * 100) / 100,
      faceSim: Math.round(det.faceSim * 100) / 100,
      clothSim: Math.round(det.clothSim * 100) / 100,
      faceQuality: Math.round((pf.faceQuality || 0) * 100) / 100,
      method: hasReliableFace ? 'face' : 'appearance',
      faceBox: pf.faceBoxNorm || null
    };
  });

  return {
    ok: true,
    detections: workingDetections,
    matches,
    debug: {
      refTotal: refProfiles.length,
      uniqueChars: charGroups.length,
      refFacesCount,
      frameFacesCount,
      recoveredCount: workingDetections.filter((d) => d.fromFaceRecovery).length
    },
    elapsedMs: Math.round(performance.now() - t0)
  };
}

// 缓存已下载的角色参考图元素和已拼好的“角色图鉴拼图”，同剧集后续截帧 0ms 复用！
const refImageObjCache = new Map();
let cachedRefCollage = { key: '', base64: '', characterNames: [] };

const VISION_BOX_PALETTE = [
  '#ef4444', '#2563eb', '#10b981', '#f59e0b', '#a855f7', '#06b6d4',
  '#ec4899', '#f97316', '#84cc16', '#6366f1'
];

async function getOrFetchRefImage(url) {
  if (refImageObjCache.has(url)) return refImageObjCache.get(url);
  const img = await fetchImageFromUrl(url);
  if (refImageObjCache.size > 40) {
    const firstKey = refImageObjCache.keys().next().value;
    if (firstKey) refImageObjCache.delete(firstKey);
  }
  refImageObjCache.set(url, img);
  return img;
}

/**
 * 基于已检出的人脸框 + 5点侧脸朝向 + 发顶像素与头顶上方背景对比，
 * 计算“整颗头发（含后脑勺）”的精确左右居中位置 hairCenterX，
 * 彻底解决侧脸人物（如朝左/朝右侧脸）标签偏在脸部一侧、没在头发正上方的问题。
 */
function estimateHairCrownMetrics(srcCanvas, facePx, personBoxNorm, facingDir = 0, frontality = 1.0) {
  try {
    const imgW = srcCanvas.width;
    const imgH = srcCanvas.height;
    if (!imgW || !imgH || !facePx || facePx.w < 6 || facePx.h < 6) return null;

    const px1 = Math.max(0, personBoxNorm.x * imgW);
    const py1 = Math.max(0, personBoxNorm.y * imgH);
    const px2 = Math.min(imgW, (personBoxNorm.x + personBoxNorm.w) * imgW);
    const faceCx = facePx.x + facePx.w * 0.5;

    // 1. 几何基准中心：朝左(facingDir=-1)时后脑勺在右侧(+x)，朝右(facingDir=+1)时后脑勺在左侧(-x)
    const profileAmt = Math.max(0, Math.min(0.85, 1.0 - (frontality ?? 1.0)));
    let geoCx = faceCx - facingDir * profileAmt * facePx.w * 0.52;
    geoCx = Math.max(px1 + facePx.w * 0.25, Math.min(px2 - facePx.w * 0.25, geoCx));

    // 2. 头发冠部与头顶上方背景条带采样（逐列对比同列上方背景，天然抵消电梯/墙壁明暗渐变！）
    const crownTop = Math.max(0, Math.max(facePx.y - facePx.h * 0.65, Math.min(py1, facePx.y - facePx.h * 0.22)));
    const hairY1 = Math.max(0, Math.min(imgH - 4, Math.floor(crownTop + facePx.h * 0.04)));
    const hairY2 = Math.max(hairY1 + 3, Math.min(imgH - 1, Math.ceil(facePx.y + facePx.h * 0.20)));
    const bgH = Math.max(4, Math.round(facePx.h * 0.20));
    const bgY1 = Math.max(0, hairY1 - bgH - 2);
    const bgY2 = Math.max(bgY1 + 2, hairY1 - 2);

    const leftReach = facingDir === 1 ? facePx.w * 1.05 : (facingDir === -1 ? facePx.w * 0.38 : facePx.w * 0.68);
    const rightReach = facingDir === -1 ? facePx.w * 1.05 : (facingDir === 1 ? facePx.w * 0.38 : facePx.w * 0.68);
    const sx1 = Math.max(Math.floor(px1), Math.floor(facePx.x - leftReach));
    const sx2 = Math.min(Math.ceil(px2), Math.ceil(facePx.x + facePx.w + rightReach));
    const sw = sx2 - sx1;
    if (sw < 12 || hairY1 < 4) {
      const halfFallback = facePx.w * 0.65;
      return {
        hairCenterX: Math.max(0, Math.min(1, geoCx / imgW)),
        hairLeftX: Math.max(0, Math.min(1, (geoCx - halfFallback) / imgW)),
        hairRightX: Math.max(0, Math.min(1, (geoCx + halfFallback) / imgW))
      };
    }

    const totalH = hairY2 - bgY1;
    if (totalH < 8) return null;
    const ctx = srcCanvas.getContext('2d', { willReadFrequently: true });
    const data = ctx.getImageData(sx1, bgY1, sw, totalH).data;

    const bgRows = Math.max(1, bgY2 - bgY1);
    const hairStartRow = hairY1 - bgY1;
    const hairRows = Math.max(1, hairY2 - hairY1);

    // 计算每一列的背景参考色，以及头发带内与背景差异显著的像素占比
    const rawScores = new Float32Array(sw);
    for (let c = 0; c < sw; c++) {
      let br = 0, bg = 0, bb = 0, bCnt = 0;
      for (let r = 0; r < bgRows; r++) {
        const idx = (r * sw + c) * 4;
        br += data[idx];
        bg += data[idx + 1];
        bb += data[idx + 2];
        bCnt++;
      }
      br /= bCnt; bg /= bCnt; bb /= bCnt;
      const bLum = 0.299 * br + 0.587 * bg + 0.114 * bb;

      let fgHits = 0;
      for (let r = hairStartRow; r < totalH; r++) {
        const idx = (r * sw + c) * 4;
        const dr = data[idx] - br;
        const dg = data[idx + 1] - bg;
        const db = data[idx + 2] - bb;
        const dist = Math.abs(dr) + Math.abs(dg) + Math.abs(db);
        const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
        if (dist >= 65 || (bLum - lum >= 26 && dist >= 42)) {
          fgHits++;
        }
      }
      rawScores[c] = fgHits / hairRows;
    }

    // 3 列平滑去噪
    const scores = new Float32Array(sw);
    for (let c = 0; c < sw; c++) {
      const l = rawScores[Math.max(0, c - 1)];
      const m = rawScores[c];
      const r = rawScores[Math.min(sw - 1, c + 1)];
      scores[c] = (l + m + r) / 3;
    }

    // 从人脸横坐标范围内找最可靠的头发核心列作为种子，向左右连续扩展直到头发边缘
    const fColStart = Math.max(0, Math.min(sw - 1, Math.floor(facePx.x - sx1)));
    const fColEnd = Math.max(fColStart, Math.min(sw - 1, Math.ceil(facePx.x + facePx.w - sx1)));
    let seedCol = Math.max(0, Math.min(sw - 1, Math.round(geoCx - sx1)));
    let bestSeedScore = scores[seedCol];
    for (let c = fColStart; c <= fColEnd; c++) {
      if (scores[c] > bestSeedScore) {
        bestSeedScore = scores[c];
        seedCol = c;
      }
    }

    let hairCx = geoCx;
    let hairLeftPx = geoCx - facePx.w * 0.65;
    let hairRightPx = geoCx + facePx.w * 0.65;

    if (bestSeedScore >= 0.32) {
      const thresh = Math.max(0.24, Math.min(0.42, bestSeedScore * 0.42));
      let lCol = seedCol;
      let miss = 0;
      for (let c = seedCol - 1; c >= 0; c--) {
        if (scores[c] >= thresh) {
          lCol = c;
          miss = 0;
        } else {
          miss++;
          if (miss > 2) break;
        }
      }
      let rCol = seedCol;
      miss = 0;
      for (let c = seedCol + 1; c < sw; c++) {
        if (scores[c] >= thresh) {
          rCol = c;
          miss = 0;
        } else {
          miss++;
          if (miss > 2) break;
        }
      }

      const detectedW = rCol - lCol + 1;
      // 合法头发宽度校验：至少覆盖大部分人脸宽度，且不能超过合理头宽（防止连到深色背景墙）
      if (detectedW >= facePx.w * 0.72 && detectedW <= facePx.w * 2.25) {
        const pixelLeft = sx1 + lCol;
        const pixelRight = sx1 + rCol;
        const pixelCx = (pixelLeft + pixelRight) * 0.5;
        hairCx = pixelCx * 0.85 + geoCx * 0.15;
        hairLeftPx = pixelLeft;
        hairRightPx = pixelRight;
      }
    }

    // 最终安全限幅：始终落在人脸框附近与本人人物框内
    const minSafeX = Math.max(px1 + facePx.w * 0.20, facePx.x - facePx.w * 0.45);
    const maxSafeX = Math.min(px2 - facePx.w * 0.20, facePx.x + facePx.w * 1.45);
    hairCx = Math.max(minSafeX, Math.min(maxSafeX, hairCx));

    return {
      hairCenterX: Math.max(0, Math.min(1, hairCx / imgW)),
      hairLeftX: Math.max(0, Math.min(1, hairLeftPx / imgW)),
      hairRightX: Math.max(0, Math.min(1, hairRightPx / imgW))
    };
  } catch (_) {
    return null;
  }
}

/**
 * 当人物为 90° 纯侧脸导致 YuNet 未检出人脸框、且因伸手等动作导致人物框较宽时（如伸手的人事主管），
 * 通过框顶 26% 区域的发丝暗部与边缘能量滑窗，精准定位真实头部中心与发顶高度（< 0.5ms），
 * 避免标签漂浮在伸出的手臂上方！
 */
function estimateHeadAnchorFromPixels(frameCanvas, box) {
  try {
    const imgW = frameCanvas.width;
    const imgH = frameCanvas.height;
    const isWideBody = (box.w * imgW) / Math.max(1, box.h * imgH) > 0.34;
    if (!isWideBody) return null;

    const sx = Math.max(0, Math.floor(box.x * imgW));
    const sy = Math.max(0, Math.floor(box.y * imgH));
    const sw = Math.max(12, Math.min(imgW - sx, Math.ceil(box.w * imgW)));
    const sh = Math.max(12, Math.min(imgH - sy, Math.ceil(box.h * 0.28 * imgH)));

    const cw = 48;
    const ch = 32;
    const tmp = document.createElement('canvas');
    tmp.width = cw;
    tmp.height = ch;
    const ctx = tmp.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(frameCanvas, sx, sy, sw, sh, 0, 0, cw, ch);
    const data = ctx.getImageData(0, 0, cw, ch).data;

    // 计算每列在头部上半段的“深色发丝 + 轮廓边缘”得分
    const colScore = new Float32Array(cw);
    const colTopRow = new Int16Array(cw).fill(ch);
    for (let x = 1; x < cw - 1; x++) {
      let sc = 0;
      for (let y = 1; y < ch - 1; y++) {
        const p = (y * cw + x) * 4;
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        const pL = p - 4, pR = p + 4;
        const lumL = (0.299 * data[pL] + 0.587 * data[pL + 1] + 0.114 * data[pL + 2]) / 255;
        const lumR = (0.299 * data[pR] + 0.587 * data[pR + 1] + 0.114 * data[pR + 2]) / 255;
        const edge = Math.abs(lumR - lumL);
        const darkHair = lum < 0.28 ? (0.28 - lum) * 3.8 : 0;
        const skinHit = isSkinPixelRgb(r, g, b) ? 0.35 : 0;
        const cellVal = darkHair + edge * 1.4 + skinHit;
        sc += cellVal;
        if (y < colTopRow[x] && (lum < 0.26 || edge > 0.18)) {
          colTopRow[x] = y;
        }
      }
      colScore[x] = sc;
    }

    // 期望头部宽度约为身高的 18~24%
    const expectedHeadPx = (box.h * imgH) * 0.21;
    const headFracW = Math.max(0.22, Math.min(0.62, expectedHeadPx / Math.max(1, sw)));
    const winW = Math.max(6, Math.round(cw * headFracW));

    let bestStart = 0;
    let bestSum = -1;
    for (let start = 0; start <= cw - winW; start++) {
      let s = 0;
      for (let x = start; x < start + winW; x++) s += colScore[x];
      if (s > bestSum) {
        bestSum = s;
        bestStart = start;
      }
    }

    if (bestSum < 2.5) return null;

    // 计算窗口内能量质心作为精准头部中心，以及该区域的真实发顶行
    let wCxSum = 0, wSum = 0;
    let minTopRow = ch;
    for (let x = bestStart; x < bestStart + winW; x++) {
      const w = colScore[x] + 0.05;
      wCxSum += (x + 0.5) * w;
      wSum += w;
      if (colTopRow[x] < minTopRow) minTopRow = colTopRow[x];
    }
    const centerFrac = (wCxSum / Math.max(1e-4, wSum)) / cw;
    const topFrac = minTopRow < ch ? (minTopRow / ch) : 0;

    const headW = Math.min(box.w * 0.65, Math.max(0.03, (expectedHeadPx / imgW)));
    const headH = Math.min(box.h * 0.24, Math.max(0.03, (expectedHeadPx * 1.15) / imgH));
    const headCxNorm = box.x + centerFrac * box.w;
    const hairTopNorm = box.y + topFrac * (box.h * 0.28);

    return {
      x: Math.max(0, Math.min(1 - headW, headCxNorm - headW * 0.5)),
      y: Math.max(0, Math.min(1 - headH, hairTopNorm + headH * 0.18)),
      w: headW,
      h: headH,
      hairTopY: Math.max(0, Math.min(1, hairTopNorm)),
      isEstimatedHead: true
    };
  } catch (_) {
    return null;
  }
}

/**
 * 为云端多模态视觉大模型（Google Gemini / 火山豆包等）极速准备双图输入：
 * 1. 图 A：带清晰中文名字的「角色参考图鉴拼图」（同剧集内存缓存 0ms 复用）；
 * 2. 图 B：带高对比度编号框（1, 2, 3...）的「视频截帧图」；
 * 3. 同时跑 1 次全图 YuNet 获取每人的精准 faceBox（用于精准贴发顶排版）并自动补回后排被遮挡人脸。
 */
async function prepareVisionMatchPayload({ imageDataUrl, detections, references }) {
  const t0 = performance.now();
  const validRefs = (references || []).filter((r) => r && r.name && r.imageUrl);
  if (!Array.isArray(detections) || detections.length === 0 || validRefs.length === 0) {
    return { ok: false, error: '缺少人物检测框或角色参考图' };
  }

  const refKey = validRefs.map((r) => `${r.name}|${r.imageUrl}`).join(';;');

  // 并发加载视频帧 & 尚未缓存的角色参考图
  const [frameImg, refImgs] = await Promise.all([
    loadImageFromDataUrl(imageDataUrl),
    cachedRefCollage.key === refKey
      ? Promise.resolve(null)
      : Promise.all(
          validRefs.map(async (r) => {
            try {
              return await getOrFetchRefImage(r.imageUrl);
            } catch (e) {
              console.warn(`[Nova截帧助手] 云端识人拉取参考图失败 (${r.name}):`, e.message);
              return null;
            }
          })
        )
  ]);

  // 1. 生成或复用「图 A：角色参考图鉴拼图」
  let refCollageBase64 = '';
  let characterNames = [];
  if (cachedRefCollage.key === refKey && cachedRefCollage.base64) {
    refCollageBase64 = cachedRefCollage.base64;
    characterNames = cachedRefCollage.characterNames;
  } else {
    const loadedItems = [];
    const nameCounts = new Map();
    for (let i = 0; i < validRefs.length; i++) {
      const img = refImgs[i];
      if (!img) continue;
      const name = validRefs[i].name;
      const seq = (nameCounts.get(name) || 0) + 1;
      nameCounts.set(name, seq);
      loadedItems.push({ name, img, seq });
    }
    if (loadedItems.length === 0) {
      return { ok: false, error: '无法拉取任何有效的角色参考图' };
    }
    characterNames = Array.from(new Set(loadedItems.map((it) => it.name)));

    const cols = loadedItems.length <= 2 ? loadedItems.length : (loadedItems.length <= 6 ? 2 : 3);
    const rows = Math.ceil(loadedItems.length / cols);
    const cellW = cols <= 2 ? 480 : 360;
    const imgH = Math.round(cellW * 0.56);
    const labelH = 38;
    const pad = 10;
    const cellH = imgH + labelH;

    const collage = document.createElement('canvas');
    collage.width = cols * cellW + (cols + 1) * pad;
    collage.height = rows * cellH + (rows + 1) * pad;
    const ctx = collage.getContext('2d');
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, collage.width, collage.height);

    for (let i = 0; i < loadedItems.length; i++) {
      const it = loadedItems[i];
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x0 = pad + col * (cellW + pad);
      const y0 = pad + row * (cellH + pad);

      // 白色底框绘制角色三视图（完整居中保持比例）
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(x0, y0, cellW, imgH);
      const iw = it.img.naturalWidth || it.img.width;
      const ih = it.img.naturalHeight || it.img.height;
      const s = Math.min(cellW / Math.max(1, iw), imgH / Math.max(1, ih));
      const dw = Math.round(iw * s);
      const dh = Math.round(ih * s);
      ctx.drawImage(it.img, 0, 0, iw, ih, x0 + Math.floor((cellW - dw) / 2), y0 + Math.floor((imgH - dh) / 2), dw, dh);

      // 底部深色高对比名字条（让 Gemini 清晰无误读取每个角色名）
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(x0, y0 + imgH, cellW, labelH);
      ctx.strokeStyle = '#475569';
      ctx.lineWidth = 2;
      ctx.strokeRect(x0, y0, cellW, cellH);

      const totalForName = nameCounts.get(it.name) || 1;
      const displayLabel = totalForName > 1 ? `${it.name} (造型${it.seq})` : it.name;
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 22px "Microsoft YaHei", "PingFang SC", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(displayLabel, x0 + cellW / 2, y0 + imgH + labelH / 2);
    }

    const dataUrlA = collage.toDataURL('image/jpeg', 0.80);
    refCollageBase64 = dataUrlA.split(',')[1] || '';
    cachedRefCollage = { key: refKey, base64: refCollageBase64, characterNames };
  }

  // 2. 跑 1 次极速全图 YuNet：拿到精确 faceBox 用于头顶精准排版，并补回后排被遮挡人脸
  const imgW = frameImg.naturalWidth || frameImg.width;
  const imgH = frameImg.naturalHeight || frameImg.height;
  const fullFrameCanvas = imageToCanvas(frameImg);
  let globalFaces = [];
  try {
    globalFaces = await detectFacesOnCanvas(fullFrameCanvas, 0.42);
  } catch (_) {}

  const workingItems = detections.map((box) => ({ box, face: null }));
  const usedF = new Set();
  if (globalFaces.length > 0) {
    const pairs = [];
    for (let pIdx = 0; pIdx < workingItems.length; pIdx++) {
      const b = workingItems[pIdx].box;
      const bx1 = b.x * imgW;
      const by1 = b.y * imgH;
      const bx2 = (b.x + b.w) * imgW;
      const by2 = (b.y + b.h) * imgH;
      const bwPx = Math.max(1, bx2 - bx1);
      const bhPx = Math.max(1, by2 - by1);
      for (let fIdx = 0; fIdx < globalFaces.length; fIdx++) {
        const f = globalFaces[fIdx];
        const fcx = f.x + f.w * 0.5;
        const fcy = f.y + f.h * 0.5;
        if (fcx < bx1 + bwPx * 0.01 || fcx > bx2 - bwPx * 0.01) continue;
        if (fcy < by1 - bhPx * 0.06 || fcy > by1 + bhPx * 0.56) continue;
        if (f.w > bwPx * 1.15) continue;
        const expectedY = by1 + Math.min(bhPx * 0.16, f.h * 1.15);
        const normDy = Math.abs(fcy - expectedY) / Math.max(1, bhPx * 0.35);
        const normDx = Math.abs(fcx - (bx1 + bwPx * 0.5)) / Math.max(1, bwPx * 0.55);
        pairs.push({ pIdx, fIdx, fitScore: f.score * 1.6 - normDy * 0.9 - normDx * 0.65 });
      }
    }
    pairs.sort((a, b) => b.fitScore - a.fitScore);
    const usedP = new Set();
    for (const pr of pairs) {
      if (usedP.has(pr.pIdx) || usedF.has(pr.fIdx)) continue;
      workingItems[pr.pIdx].face = globalFaces[pr.fIdx];
      usedP.add(pr.pIdx);
      usedF.add(pr.fIdx);
    }

    for (let fIdx = 0; fIdx < globalFaces.length; fIdx++) {
      if (usedF.has(fIdx)) continue;
      const f = globalFaces[fIdx];
      if (f.score < 0.56 || Math.min(f.w, f.h) < 18) continue;
      const fcx = f.x + f.w * 0.5;
      let dupFace = false;
      for (const it of workingItems) {
        if (it.face && computeIoU(f, it.face) > 0.2) { dupFace = true; break; }
      }
      if (dupFace) continue;
      const synX = Math.max(0, (fcx - f.w * 1.15) / imgW);
      const synY = Math.max(0, (f.y - f.h * 0.50) / imgH);
      const synW = Math.min(1 - synX, (f.w * 2.3) / imgW);
      const synH = Math.min(1 - synY, (f.h * 6.0) / imgH);
      workingItems.push({
        box: { x: synX, y: synY, w: Math.max(0.04, synW), h: Math.max(0.12, synH), score: f.score, fromFaceRecovery: true },
        face: f
      });
      usedF.add(fIdx);
    }
  }

  const cleanWorkingItems = filterGhostOverlapDetections(workingItems);
  cleanWorkingItems.sort((a, b) => (a.box.x + a.box.w * 0.5) - (b.box.x + b.box.w * 0.5));
  const workingDetections = cleanWorkingItems.map((it) => it.box);
  const faceBoxes = cleanWorkingItems.map((it) => {
    if (!it.face) {
      return estimateHeadAnchorFromPixels(fullFrameCanvas, it.box);
    }
    const qSig = computeFaceQualitySignals(fullFrameCanvas, it.face, imgW, imgH);
    const hairCrown = estimateHairCrownMetrics(fullFrameCanvas, it.face, it.box, qSig.facingDir, qSig.frontality);
    return {
      x: Math.max(0, Math.min(1, it.face.x / imgW)),
      y: Math.max(0, Math.min(1, it.face.y / imgH)),
      w: Math.max(0.01, Math.min(1, it.face.w / imgW)),
      h: Math.max(0.01, Math.min(1, it.face.h / imgH)),
      ...(hairCrown || {})
    };
  });

  // 3. 绘制「图 B：左侧全局站位图 + 右侧独立人物特写编号图鉴（左半放大头肩特写 + 右半完整全身像 + 底部醒目编号 待识别 #1..#N）」
  //    兼顾「全局空间站位（一眼区分画面主体与边缘路人）」与「高清晰独立头肩+全身特写（彻底避免重叠框串号）」！
  const pCount = workingDetections.length;
  const pCols = pCount === 1 ? 1 : (pCount <= 4 ? 2 : 3);
  const pRows = Math.ceil(pCount / pCols);
  const pCellW = pCols <= 2 ? 440 : 340;
  const pBodyH = Math.round(pCellW * 0.72);
  const pLabelH = 38;
  const pPad = 10;
  const pCellH = pBodyH + pLabelH;

  const gridW = pCols * pCellW + (pCols + 1) * pPad;
  const gridH = pRows * pCellH + (pRows + 1) * pPad;

  // 左侧全景站位面板：与右侧卡片网格同高，保持原图比例
  const ovTitleH = pLabelH;
  const ovAvailH = Math.max(180, gridH - pPad * 2 - ovTitleH);
  const rawOvW = Math.round(ovAvailH * (imgW / Math.max(1, imgH)));
  const overviewW = Math.max(240, Math.min(460, rawOvW));
  const gridOffsetX = pPad + overviewW; // 右侧卡片自身包含起始 pPad

  const personGrid = document.createElement('canvas');
  personGrid.width = gridOffsetX + gridW;
  personGrid.height = gridH;
  const fctx = personGrid.getContext('2d');
  fctx.fillStyle = '#0f172a';
  fctx.fillRect(0, 0, personGrid.width, personGrid.height);

  // 3.0 绘制左侧「全局站位图」
  const ovX = pPad;
  const ovY = pPad;
  fctx.fillStyle = '#1e293b';
  fctx.fillRect(ovX, ovY, overviewW, ovTitleH);
  fctx.fillStyle = '#f8fafc';
  fctx.font = 'bold 18px "Microsoft YaHei", "PingFang SC", sans-serif';
  fctx.textAlign = 'center';
  fctx.textBaseline = 'middle';
  fctx.fillText('全局站位图（对照 #1~#' + pCount + '）', ovX + overviewW / 2, ovY + ovTitleH / 2);

  fctx.fillStyle = '#111827';
  fctx.fillRect(ovX, ovY + ovTitleH, overviewW, ovAvailH);

  const ovScale = Math.min(overviewW / imgW, ovAvailH / imgH);
  const ovDrawW = Math.round(imgW * ovScale);
  const ovDrawH = Math.round(imgH * ovScale);
  const ovDrawX = ovX + Math.floor((overviewW - ovDrawW) / 2);
  const ovDrawY = ovY + ovTitleH + Math.floor((ovAvailH - ovDrawH) / 2);
  fctx.drawImage(frameImg, 0, 0, imgW, imgH, ovDrawX, ovDrawY, ovDrawW, ovDrawH);

  // 在全景图上绘制轻细框线与不遮挡人脸的编号圆点，方便模型一眼判断谁是中心主角、谁是边缘路人
  const badgeRadius = 11;
  const placedBadges = [];
  for (let i = 0; i < pCount; i++) {
    const b = workingDetections[i];
    const fb = faceBoxes[i];
    const color = VISION_BOX_PALETTE[i % VISION_BOX_PALETTE.length];
    const rx = ovDrawX + b.x * ovDrawW;
    const ry = ovDrawY + b.y * ovDrawH;
    const rw = b.w * ovDrawW;
    const rh = b.h * ovDrawH;

    fctx.save();
    fctx.strokeStyle = color;
    fctx.lineWidth = 2;
    fctx.globalAlpha = 0.82;
    fctx.strokeRect(rx, ry, rw, rh);
    fctx.restore();

    let cx = ovDrawX + (fb ? fb.x + fb.w * 0.5 : b.x + b.w * 0.5) * ovDrawW;
    let cy = Math.max(ovDrawY + badgeRadius + 2, ry - badgeRadius * 0.65);
    cx = Math.max(ovDrawX + badgeRadius + 2, Math.min(ovDrawX + ovDrawW - badgeRadius - 2, cx));
    for (const prev of placedBadges) {
      if (Math.hypot(cx - prev.cx, cy - prev.cy) < badgeRadius * 2.15) {
        cy = Math.max(ovDrawY + badgeRadius + 2, prev.cy - badgeRadius * 2.1);
      }
    }
    placedBadges.push({ cx, cy, color, num: String(i + 1) });
  }

  for (const bg of placedBadges) {
    fctx.save();
    fctx.beginPath();
    fctx.arc(bg.cx, bg.cy, badgeRadius, 0, Math.PI * 2);
    fctx.fillStyle = bg.color;
    fctx.fill();
    fctx.lineWidth = 2;
    fctx.strokeStyle = '#ffffff';
    fctx.stroke();
    fctx.fillStyle = '#ffffff';
    fctx.font = 'bold 13px "Microsoft YaHei", "PingFang SC", sans-serif';
    fctx.textAlign = 'center';
    fctx.textBaseline = 'middle';
    fctx.fillText(bg.num, bg.cx, bg.cy + 0.5);
    fctx.restore();
  }

  fctx.strokeStyle = '#334155';
  fctx.lineWidth = 2;
  fctx.strokeRect(ovX, ovY, overviewW, ovTitleH + ovAvailH);

  // 3.1 绘制右侧每张「待识别 #1..#N」独立高清卡片
  for (let i = 0; i < pCount; i++) {
    const b = workingDetections[i];
    const fb = faceBoxes[i];
    const color = VISION_BOX_PALETTE[i % VISION_BOX_PALETTE.length];
    const col = i % pCols;
    const row = Math.floor(i / pCols);
    const x0 = gridOffsetX + pPad + col * (pCellW + pPad);
    const y0 = pPad + row * (pCellH + pPad);

    fctx.fillStyle = '#111827';
    fctx.fillRect(x0, y0, pCellW, pBodyH);

    const leftW = Math.round(pCellW * 0.50);
    const gapW = 4;
    const rightW = pCellW - leftW - gapW;

    // 3.1 左半区：放大头肩+上衣特写（仅在检出真实人脸时按人脸居中，并严格限制在本人的检测框宽度内，防止紧挨旁人黑西装串进当前卡片！）
    const hasRealFace = Boolean(fb && !fb.isEstimatedHead);
    let hx0, hy0, hx1, hy1;
    if (hasRealFace) {
      hx0 = Math.max(0, Math.max(b.x - b.w * 0.04, fb.x - fb.w * 0.85));
      hy0 = Math.max(0, fb.y - fb.h * 0.58);
      hx1 = Math.min(1, Math.min(b.x + b.w * 1.04, fb.x + fb.w * 1.85));
      hy1 = Math.min(1, Math.min(b.y + b.h * 0.65, fb.y + fb.h * 2.35));
    } else {
      hx0 = Math.max(0, b.x - b.w * 0.02);
      hy0 = Math.max(0, b.y - b.h * 0.02);
      hx1 = Math.min(1, b.x + b.w * 1.02);
      hy1 = Math.min(1, b.y + b.h * 0.54);
    }
    const hsx = Math.floor(hx0 * imgW);
    const hsy = Math.floor(hy0 * imgH);
    const hsw = Math.max(8, Math.ceil((hx1 - hx0) * imgW));
    const hsh = Math.max(8, Math.ceil((hy1 - hy0) * imgH));
    const hs = Math.min(leftW / hsw, pBodyH / hsh);
    const hdw = Math.round(hsw * hs);
    const hdh = Math.round(hsh * hs);
    fctx.drawImage(
      frameImg,
      hsx, hsy, hsw, hsh,
      x0 + Math.floor((leftW - hdw) / 2),
      y0 + Math.floor((pBodyH - hdh) / 2),
      hdw, hdh
    );

    // 3.2 右半区：完整全身裁剪（严格贴合当前人物检测框，减少邻近人物入镜干扰）
    const bsx = Math.max(0, Math.floor((b.x - b.w * 0.01) * imgW));
    const bsy = Math.max(0, Math.floor((b.y - b.h * 0.01) * imgH));
    const bsw = Math.max(8, Math.min(imgW - bsx, Math.ceil(b.w * 1.02 * imgW)));
    const bsh = Math.max(8, Math.min(imgH - bsy, Math.ceil(b.h * 1.02 * imgH)));
    const bs = Math.min(rightW / bsw, pBodyH / bsh);
    const bdw = Math.round(bsw * bs);
    const bdh = Math.round(bsh * bs);
    const bdx = x0 + leftW + gapW + Math.floor((rightW - bdw) / 2);
    const bdy = y0 + Math.floor((pBodyH - bdh) / 2);
    fctx.drawImage(frameImg, bsx, bsy, bsw, bsh, bdx, bdy, bdw, bdh);

    // 仅当检出真实人脸框时，在右半全身图中用细亮框轻标本人头部
    if (hasRealFace) {
      const fRelX = bdx + ((fb.x * imgW - bsx) * bs);
      const fRelY = bdy + ((fb.y * imgH - bsy) * bs);
      const fRelW = fb.w * imgW * bs;
      const fRelH = fb.h * imgH * bs;
      fctx.strokeStyle = '#38bdf8';
      fctx.lineWidth = 2;
      fctx.strokeRect(fRelX, fRelY, fRelW, fRelH);
    }

    // 中间细分隔线
    fctx.fillStyle = '#334155';
    fctx.fillRect(x0 + leftW, y0, gapW, pBodyH);

    // 底部醒目彩色编号条
    fctx.fillStyle = color;
    fctx.fillRect(x0, y0 + pBodyH, pCellW, pLabelH);
    fctx.strokeStyle = color;
    fctx.lineWidth = 2.5;
    fctx.strokeRect(x0, y0, pCellW, pCellH);

    fctx.fillStyle = '#ffffff';
    fctx.font = 'bold 22px "Microsoft YaHei", "PingFang SC", sans-serif';
    fctx.textAlign = 'center';
    fctx.textBaseline = 'middle';
    fctx.fillText(`待识别 #${i + 1}`, x0 + pCellW / 2, y0 + pBodyH + pLabelH / 2);
  }

  const dataUrlB = personGrid.toDataURL('image/jpeg', 0.82);
  const annotatedFrameBase64 = dataUrlB.split(',')[1] || '';

  return {
    ok: true,
    detections: workingDetections,
    faceBoxes,
    refCollageBase64,
    annotatedFrameBase64,
    characterNames,
    prepMs: Math.round(performance.now() - t0)
  };
}


/**
 * 一键去小头：识别角色定妆图（如 16:9 左大特写 + 右全身正/侧/背三视图）中
 * 右侧全身正面与全身侧面的小人脸，返回精确的白色遮盖矩形框（归一化 0..1），
 * 严格保留左侧大脸特写以及背面人物头部不被遮盖。
 */
async function detectSmallHeadsLocal(imageDataUrl) {
  const t0 = performance.now();
  const img = await loadImageFromDataUrl(imageDataUrl);
  const imgW = img.naturalWidth || img.width;
  const imgH = img.naturalHeight || img.height;

  const fullCanvas = document.createElement('canvas');
  fullCanvas.width = imgW;
  fullCanvas.height = imgH;
  const fullCtx = fullCanvas.getContext('2d', { willReadFrequently: true });
  fullCtx.drawImage(img, 0, 0, imgW, imgH);
  const fullImgData = fullCtx.getImageData(0, 0, imgW, imgH).data;

  // 1. 并行执行 YOLOv8n 全图人物检测 & YuNet 全图人脸检测
  const [personRes, fullFacesPx] = await Promise.all([
    detectPersonsLocal(imageDataUrl, 0.24),
    detectFacesOnCanvas(fullCanvas, 0.28)
  ]);

  const persons = (personRes && personRes.detections) ? personRes.detections : [];
  const fullFaces = fullFacesPx.map((f) => ({
    x: f.x / imgW,
    y: f.y / imgH,
    w: f.w / imgW,
    h: f.h / imgH,
    score: f.score
  }));

  // 2. 识别并保护大脸特写（绝对不能遮挡！）
  const maxFaceH = fullFaces.reduce((m, f) => Math.max(m, f.h), 0);
  const protectedFaces = [];
  const protectedRegions = [];

  for (const f of fullFaces) {
    const isLargePortraitFace =
      f.h >= 0.17 ||
      f.w >= 0.105 ||
      (maxFaceH >= 0.17 && f.h >= maxFaceH * 0.55);
    if (isLargePortraitFace) {
      protectedFaces.push(f);
      protectedRegions.push({
        x: Math.max(0, f.x - f.w * 0.9),
        y: Math.max(0, f.y - f.h * 0.8),
        w: Math.min(1, f.w * 2.8),
        h: Math.min(1, f.h * 3.0)
      });
    }
  }

  // 同时保护位于左侧的大幅半身特写人物框（典型 16:9 设定图左 1/3 区域）
  const isProtectedPerson = (p) => {
    const pcx = p.x + p.w / 2;
    for (const pf of protectedFaces) {
      const fcx = pf.x + pf.w / 2;
      const fcy = pf.y + pf.h / 2;
      if (fcx >= p.x - 0.03 && fcx <= p.x + p.w + 0.03 && fcy >= p.y - 0.03 && fcy <= p.y + p.h + 0.03) {
        return true;
      }
    }
    // 宽占比大于 24% 且位于最左侧的人物框通常是大特写
    if (p.w >= 0.24 && pcx < 0.36) return true;
    return false;
  };

  // 工具函数：在指定归一化区域内分析非白色前景边界 & 肤色占比（用于精准区分真实正面/侧脸 vs 纯头发背面）
  const analyzeHeadPixels = (nx1, ny1, nx2, ny2) => {
    const px1 = Math.max(0, Math.floor(nx1 * imgW));
    const py1 = Math.max(0, Math.floor(ny1 * imgH));
    const px2 = Math.min(imgW - 1, Math.ceil(nx2 * imgW));
    const py2 = Math.min(imgH - 1, Math.ceil(ny2 * imgH));
    let fgCount = 0;
    let skinCount = 0;
    let minFgX = px2, maxFgX = px1, minFgY = py2, maxFgY = py1;
    let minSkinX = px2, maxSkinX = px1, minSkinY = py2, maxSkinY = py1;
    const step = Math.max(1, Math.floor(Math.min(imgW, imgH) / 720));

    for (let y = py1; y <= py2; y += step) {
      for (let x = px1; x <= px2; x += step) {
        const off = (y * imgW + x) * 4;
        const r = fullImgData[off];
        const g = fullImgData[off + 1];
        const b = fullImgData[off + 2];
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        // 仅排除近纯白/低饱和灰白背景（避免误排白皙肤色）
        if (r > 235 && g > 235 && b > 235 && (maxC - minC) <= 12) continue;
        fgCount++;
        if (x < minFgX) minFgX = x;
        if (x > maxFgX) maxFgX = x;
        if (y < minFgY) minFgY = y;
        if (y > maxFgY) maxFgY = y;

        // YCbCr 肤色检测（适配写实/二次元白皙与自然肤色）
        const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
        const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
        const yLuma = 0.299 * r + 0.587 * g + 0.114 * b;
        if (
          yLuma > 65 && yLuma < 248 &&
          cb >= 75 && cb <= 130 &&
          cr >= 131 && cr <= 178 &&
          r > g && r > b && (r - b) >= 8
        ) {
          skinCount++;
          if (x < minSkinX) minSkinX = x;
          if (x > maxSkinX) maxSkinX = x;
          if (y < minSkinY) minSkinY = y;
          if (y > maxSkinY) maxSkinY = y;
        }
      }
    }
    return {
      fgCount,
      skinCount,
      skinRatio: fgCount > 0 ? skinCount / fgCount : 0,
      fgBox: fgCount > 10 ? {
        x1: minFgX / imgW,
        y1: minFgY / imgH,
        x2: maxFgX / imgW,
        y2: maxFgY / imgH
      } : null,
      skinBox: skinCount > 8 ? {
        x1: minSkinX / imgW,
        y1: minSkinY / imgH,
        x2: maxSkinX / imgW,
        y2: maxSkinY / imgH
      } : null
    };
  };

  // 校验检出的人脸框内部是否真的存在面部肤色（过滤背面后脑勺的 YuNet 误检！）
  const hasRealFaceSkin = (f) => {
    const stat = analyzeHeadPixels(
      Math.max(0, f.x),
      Math.max(0, f.y),
      Math.min(1, f.x + f.w),
      Math.min(1, f.y + f.h)
    );
    return stat.skinCount >= 18 && stat.skinRatio >= 0.14;
  };

  // 工具函数：在人物上半身裁剪图上跑正向 + 水平镜像双路 YuNet 人脸检测
  const detectFaceInPersonHead = async (p) => {
    const cx1 = Math.max(0, Math.floor((p.x - p.w * 0.10) * imgW));
    const cy1 = Math.max(0, Math.floor((p.y - p.h * 0.04) * imgH));
    const cx2 = Math.min(imgW, Math.ceil((p.x + p.w * 1.10) * imgW));
    const cy2 = Math.min(imgH, Math.ceil((p.y + p.h * 0.28) * imgH));
    const cw = cx2 - cx1;
    const ch = cy2 - cy1;
    if (cw < 16 || ch < 16) return null;

    const upScale = Math.max(1, Math.min(3, 320 / Math.max(cw, ch)));
    const wScaled = Math.round(cw * upScale);
    const hScaled = Math.round(ch * upScale);

    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = wScaled;
    cropCanvas.height = hScaled;
    const cctx = cropCanvas.getContext('2d', { willReadFrequently: true });
    cctx.drawImage(fullCanvas, cx1, cy1, cw, ch, 0, 0, wScaled, hScaled);

    const normFaces = await detectFacesOnCanvas(cropCanvas, 0.42);

    // 水平镜像检测，显著提升 90° 左/右侧脸召回率
    const flipCanvas = document.createElement('canvas');
    flipCanvas.width = wScaled;
    flipCanvas.height = hScaled;
    const fctx = flipCanvas.getContext('2d', { willReadFrequently: true });
    fctx.translate(wScaled, 0);
    fctx.scale(-1, 1);
    fctx.drawImage(cropCanvas, 0, 0);
    const flipFacesRaw = await detectFacesOnCanvas(flipCanvas, 0.42);
    const flipFaces = flipFacesRaw.map((f) => ({
      ...f,
      x: wScaled - (f.x + f.w)
    }));

    const allCropFaces = [...normFaces, ...flipFaces].map((f) => ({
      x: (cx1 + f.x / upScale) / imgW,
      y: (cy1 + f.y / upScale) / imgH,
      w: (f.w / upScale) / imgW,
      h: (f.h / upScale) / imgH,
      score: f.score
    }));

    // 过滤必须在人物头部区域内、不是大特写脸、且框内确实包含面部肤色（严格排除背面后脑勺误检）
    const valid = allCropFaces.filter((f) => {
      const fcx = f.x + f.w / 2;
      const fcy = f.y + f.h / 2;
      if (f.h >= 0.17 || f.w >= 0.105) return false;
      if (fcx < p.x - 0.02 || fcx > p.x + p.w + 0.02) return false;
      if (fcy > p.y + p.h * 0.24) return false;
      return hasRealFaceSkin(f);
    });
    if (valid.length === 0) return null;
    valid.sort((a, b) => b.score - a.score);
    return valid[0];
  };

  const masks = [];
  const standingPersons = persons.filter((p) => {
    if (isProtectedPerson(p)) return false;
    const pixelRatioHtoW = (p.h * imgH) / Math.max(1, p.w * imgW);
    return p.h >= 0.40 && pixelRatioHtoW >= 1.15;
  });

  // 若画面中已有正常带头的全身人物（如背面视角），而当前全身人物顶部比最高全身人物低 7.5% 以上，
  // 说明该全身视角本身已是无头状态（顶部为肩膀/锁骨），绝不可误遮！
  const minStandingY = standingPersons.reduce((m, s) => Math.min(m, s.y), 1);
  const maxStandingH = standingPersons.reduce((m, s) => Math.max(m, s.h), 0.8);

  for (let idx = 0; idx < standingPersons.length; idx++) {
    const p = standingPersons[idx];
    const alreadyHeadless =
      standingPersons.length >= 2 && (p.y - minStandingY) >= Math.max(0.075, maxStandingH * 0.085);
    if (alreadyHeadless) continue;

    const isRightmostBackView = standingPersons.length >= 3 && idx === standingPersons.length - 1;
    const face = await detectFaceInPersonHead(p);
    if (face && (!isRightmostBackView || face.score >= 0.72)) {
      // 检出真实人脸（正面小脸或侧脸）：用纯白矩形完整覆盖小头（含侧脸后脑发际，头顶到下巴/上颈部，不遮肩膀领口）
      const headBottomLimit = Math.min(p.y + p.h * 0.162, face.y + face.h * 1.12);
      const headScan = analyzeHeadPixels(
        Math.max(0, p.x - p.w * 0.06),
        Math.max(0, p.y - p.h * 0.02),
        Math.min(1, p.x + p.w * 1.06),
        Math.min(1, headBottomLimit)
      );

      let x1 = Math.max(0, face.x - face.w * 0.62);
      let x2 = Math.min(1, face.x + face.w * 1.62);
      let y1 = Math.max(0, Math.min(p.y - p.h * 0.015, face.y - face.h * 0.58));
      let y2 = Math.min(1, Math.min(p.y + p.h * 0.195, face.y + face.h * 1.15));

      if (headScan.fgBox) {
        // 严格在肩膀上方（headBottomLimit 内）贴合完整头部轮廓，彻底包住侧脸后脑发丝
        const minBoundX = Math.max(0, p.x - p.w * 0.04);
        const maxBoundX = Math.min(1, p.x + p.w * 1.04);
        x1 = Math.min(x1, Math.max(minBoundX, headScan.fgBox.x1 - 0.005));
        x2 = Math.max(x2, Math.min(maxBoundX, headScan.fgBox.x2 + 0.005));
        y1 = Math.min(y1, Math.max(0, headScan.fgBox.y1 - 0.006));
      }

      masks.push({
        x: Math.max(0, x1),
        y: Math.max(0, y1),
        w: Math.max(0.02, Math.min(1, x2) - Math.max(0, x1)),
        h: Math.max(0, Math.min(1, y2) - Math.max(0, y1)),
        kind: 'face_detected',
        score: Number(face.score.toFixed(3)),
        label: '全身人脸'
      });
      continue;
    }

    // 最右侧背面人物绝不走肤色启发式兜底（防止短发男性后脑露出的耳朵/后颈皮肤被误判为侧脸）
    if (isRightmostBackView) continue;

    // 未直接触发 YuNet 时（常见于严格 90° 全身侧脸）：要求更严格的上脸部肤色占比
    const headZone = analyzeHeadPixels(
      Math.max(0, p.x - p.w * 0.03),
      Math.max(0, p.y + p.h * 0.02),
      Math.min(1, p.x + p.w * 1.03),
      Math.min(1, p.y + p.h * 0.125)
    );

    if (headZone.skinRatio >= 0.14 && headZone.skinCount >= 28 && headZone.fgBox) {
      const fullHead = analyzeHeadPixels(
        Math.max(0, p.x - p.w * 0.04),
        Math.max(0, p.y - p.h * 0.015),
        Math.min(1, p.x + p.w * 1.04),
        Math.min(1, p.y + p.h * 0.155)
      );
      const box = fullHead.fgBox || headZone.fgBox;
      const padX = 0.006;
      const padY = 0.006;
      const x1 = Math.max(0, box.x1 - padX);
      const y1 = Math.max(0, Math.min(p.y - p.h * 0.01, box.y1 - padY));
      const x2 = Math.min(1, box.x2 + padX);
      const y2 = Math.min(1, Math.min(p.y + p.h * 0.162, (headZone.skinBox ? Math.max(box.y2, headZone.skinBox.y2 + 0.008) : box.y2) + padY));
      masks.push({
        x: x1,
        y: y1,
        w: Math.max(0.02, x2 - x1),
        h: Math.max(0.02, y2 - y1),
        kind: 'side_profile',
        score: Number(headZone.skinRatio.toFixed(3)),
        label: '全身侧脸'
      });
    }
  }

  // 3. 兜底检查：若全图 YuNet 检出了未落入已遮盖区域的高置信度真实小人脸（须通过肤色校验，杜绝误遮背面头），补齐遮罩
  for (const f of fullFaces) {
    const isProtected = protectedFaces.includes(f) || f.h >= 0.17 || f.w >= 0.105;
    if (isProtected) continue;
    if (f.score < 0.42 || !hasRealFaceSkin(f)) continue;
    const fcx = f.x + f.w / 2;
    const fcy = f.y + f.h / 2;
    const insideProtectedReg = protectedRegions.some(
      (r) => fcx >= r.x && fcx <= r.x + r.w && fcy >= r.y && fcy <= r.y + r.h
    );
    if (insideProtectedReg) continue;

    const alreadyCovered = masks.some(
      (m) => fcx >= m.x && fcx <= m.x + m.w && fcy >= m.y && fcy <= m.y + m.h
    );
    if (alreadyCovered) continue;

    const x1 = Math.max(0, f.x - f.w * 0.62);
    const y1 = Math.max(0, f.y - f.h * 0.58);
    const x2 = Math.min(1, f.x + f.w * 1.62);
    const y2 = Math.min(1, f.y + f.h * 1.18);
    masks.push({
      x: x1,
      y: y1,
      w: Math.max(0.02, x2 - x1),
      h: Math.max(0.02, y2 - y1),
      kind: 'full_image_face',
      score: Number(f.score.toFixed(3)),
      label: '小脸识别'
    });
  }

  // 去重并按从左到右排序
  const deduped = applyNms(masks, 0.35).sort((a, b) => a.x - b.x);

  return {
    ok: true,
    masks: deduped,
    protectedCount: protectedFaces.length,
    personCount: persons.length,
    imgWidth: imgW,
    imgHeight: imgH,
    elapsedMs: Math.round(performance.now() - t0)
  };
}

window.MKVisionEngine = { detectPersonsLocal, matchCharactersLocal, detectSmallHeadsLocal };
})();

