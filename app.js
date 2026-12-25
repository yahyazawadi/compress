import {
  getEncodingProfile,
  buildFFmpegArgs,
  buildOutputName,
} from './encoder-config.js';
import { probeMp4File } from './mp4-probe.js';

const FFMPEG_VERSION = '0.12.10';
const CORE_VERSION = '0.12.6';

const state = {
  file: null,
  meta: null,
  settings: {
    resolution: '720',
    fps: '30',
    denoise: 'on',
    preset: 'medium',
  },
  busy: false,
  ffmpeg: null,
  lastPct: 0,
  lastStatus: '',
  elapsedTimer: null,
  logTail: [],
  outputUrl: null,
  startTime: 0,
  wakeLock: null,
};

const els = {
  modeBadge: document.getElementById('mode-badge'),
  dropZone: document.getElementById('drop-zone'),
  fileInput: document.getElementById('file-input'),
  dropEmpty: document.getElementById('drop-empty'),
  fileMeta: document.getElementById('file-meta'),
  metaName: document.getElementById('meta-name'),
  metaSize: document.getElementById('meta-size'),
  metaRes: document.getElementById('meta-res'),
  metaDuration: document.getElementById('meta-duration'),
  metaOrient: document.getElementById('meta-orient'),
  changeBtn: document.getElementById('change-btn'),
  profileSummary: document.getElementById('profile-summary'),
  runBtn: document.getElementById('run-btn'),
  progressPanel: document.getElementById('progress-panel'),
  statusText: document.getElementById('status-text'),
  progressPct: document.getElementById('progress-pct'),
  progressBarWrap: document.getElementById('progress-bar-wrap'),
  progressFill: document.getElementById('progress-fill'),
  elapsedText: document.getElementById('elapsed-text'),
  etaText: document.getElementById('eta-text'),
  resultPanel: document.getElementById('result-panel'),
  resOrigSize: document.getElementById('res-orig-size'),
  resOutSize: document.getElementById('res-out-size'),
  resTarget: document.getElementById('res-target'),
  downloadLink: document.getElementById('download-link'),
  resetBtn: document.getElementById('reset-btn'),
  errorBox: document.getElementById('error-box'),
  segBtns: Array.from(document.querySelectorAll('.seg-btn')),
};

function updateModeBadge() {
  if (window.crossOriginIsolated) {
    els.modeBadge.textContent = 'Multi-thread';
    els.modeBadge.title = 'SharedArrayBuffer active (fast multi-threaded WASM)';
  } else {
    els.modeBadge.textContent = 'Single-thread';
    els.modeBadge.title = 'Serve over HTTPS or localhost with COOP/COEP headers for multi-threading';
  }
}

function updateProfileSummary() {
  const p = getEncodingProfile(state.settings);
  const denoiseText = p.denoise ? 'light denoise' : 'no denoise';
  els.profileSummary.textContent =
    `H.264 8-bit BT.709 · ${p.resLabel} ${p.fps} fps CFR · CRF ${p.crf} (cap ${p.maxrate}) · ${denoiseText} · preset ${p.preset} · AAC stereo 192k`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, idx);
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '--:--';
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function showError(message) {
  els.errorBox.textContent = message;
  els.errorBox.hidden = false;
}

function clearError() {
  els.errorBox.hidden = true;
  els.errorBox.textContent = '';
}

function parseTimeFromLog(message) {
  const m = String(message || '').match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function updateElapsedDisplay() {
  if (state.startTime <= 0) return;
  const elapsed = (performance.now() - state.startTime) / 1000;
  els.elapsedText.textContent = `Elapsed ${formatTime(elapsed)}`;
  if (state.lastPct > 3 && state.lastPct < 100) {
    const total = elapsed / (state.lastPct / 100);
    els.etaText.textContent = `ETA ${formatTime(Math.max(0, total - elapsed))}`;
  } else if (state.lastPct >= 100) {
    els.etaText.textContent = 'ETA 0:00';
  } else {
    els.etaText.textContent = 'ETA --:--';
  }
}

function startElapsedTimer() {
  stopElapsedTimer();
  state.elapsedTimer = setInterval(updateElapsedDisplay, 500);
}

function stopElapsedTimer() {
  if (state.elapsedTimer) {
    clearInterval(state.elapsedTimer);
    state.elapsedTimer = null;
  }
}

function setProgress(pct, status) {
  const clamped = Math.max(0, Math.min(100, pct));
  const rounded = Math.round(clamped);
  state.lastPct = clamped;
  els.progressFill.style.width = `${clamped.toFixed(1)}%`;
  els.progressPct.textContent = `${rounded}%`;
  els.progressBarWrap.setAttribute('aria-valuenow', String(rounded));
  if (status) {
    state.lastStatus = status;
    els.statusText.textContent = status;
  }
  updateElapsedDisplay();
}

function setControlsDisabled(disabled) {
  els.runBtn.disabled = disabled || !state.file;
  els.changeBtn.disabled = disabled;
  els.segBtns.forEach((btn) => {
    btn.disabled = disabled;
  });
}

function probeVideo(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;

    const cleanup = () => {
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    };

    video.onloadedmetadata = () => {
      const info = {
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
      };
      cleanup();
      resolve(info);
    };

    video.onerror = () => {
      cleanup();
      reject(new Error('Could not read video metadata. Try another MP4 or MOV file.'));
    };

    video.src = url;
  });
}

async function handleFile(file) {
  if (!file) return;
  clearError();
  revokeOutput();
  els.resultPanel.hidden = true;
  els.progressPanel.hidden = true;

  try {
    const meta = await probeVideo(file);
    state.file = file;
    state.meta = meta;

    els.dropZone.classList.add('has-file');
    els.dropEmpty.hidden = true;
    els.fileMeta.hidden = false;
    els.metaName.textContent = file.name;
    els.metaSize.textContent = formatBytes(file.size);
    els.metaRes.textContent = meta.width && meta.height ? `${meta.width}x${meta.height}` : 'Unknown';
    els.metaDuration.textContent = meta.duration ? formatTime(meta.duration) : 'Unknown';
    els.metaOrient.textContent =
      meta.width && meta.height
        ? meta.height > meta.width
          ? 'Portrait'
          : meta.width > meta.height
            ? 'Landscape'
            : 'Square'
        : 'Unknown';

    els.runBtn.disabled = false;
  } catch (err) {
    state.file = null;
    state.meta = null;
    els.runBtn.disabled = true;
    showError(err instanceof Error ? err.message : 'Failed to inspect video file.');
  }
}

function revokeOutput() {
  if (state.outputUrl) {
    URL.revokeObjectURL(state.outputUrl);
    state.outputUrl = null;
  }
}

function resetUI() {
  if (state.busy) return;
  clearError();
  revokeOutput();
  state.file = null;
  state.meta = null;
  els.fileInput.value = '';
  els.dropZone.classList.remove('has-file');
  els.dropEmpty.hidden = false;
  els.fileMeta.hidden = true;
  els.progressPanel.hidden = true;
  els.resultPanel.hidden = true;
  els.runBtn.disabled = true;
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    state.wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    state.wakeLock = null;
  }
}

async function releaseWakeLock() {
  if (!state.wakeLock) return;
  try {
    await state.wakeLock.release();
  } catch {
    // ignore
  }
  state.wakeLock = null;
}

async function loadScript(src) {
  await new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      resolve();
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    if (/^https?:\/\//i.test(src)) {
      script.crossOrigin = 'anonymous';
    }
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(script);
  });
}

async function urlExists(url) {
  try {
    const res = await fetch(url, { method: 'HEAD' });
    return res.ok;
  } catch {
    return false;
  }
}

async function getFFmpeg() {
  if (state.ffmpeg) return state.ffmpeg;

  setProgress(2, 'Loading encoder...');

  // Always prefer same-origin ./vendor/ffmpeg + ./vendor/util so the internal Web Worker
  // is same-origin under COEP: require-corp (avoids cross-origin SecurityError).
  const hasLocalFFmpeg = await urlExists('./vendor/ffmpeg/ffmpeg.js');
  const hasLocalUtil = await urlExists('./vendor/util/index.js');

  const baseFFmpeg = hasLocalFFmpeg
    ? './vendor/ffmpeg'
    : `https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@${FFMPEG_VERSION}/dist/umd`;
  const baseUtil = hasLocalUtil
    ? './vendor/util'
    : `https://cdn.jsdelivr.net/npm/@ffmpeg/util@${FFMPEG_VERSION}/dist/umd`;

  await loadScript(`${baseUtil}/index.js`);
  await loadScript(`${baseFFmpeg}/ffmpeg.js`);

  const { FFmpeg } = window.FFmpegWASM;
  const { toBlobURL } = window.FFmpegUtil;

  const ffmpeg = new FFmpeg();
  ffmpeg.on('log', ({ message }) => {
    if (!message) return;
    state.logTail.push(message);
    if (state.logTail.length > 12) state.logTail.shift();

    if (state.busy && state.meta && state.meta.duration > 0) {
      const t = parseTimeFromLog(message);
      if (t !== null) {
        const ratio = Math.max(0, Math.min(1, t / state.meta.duration));
        const pct = 10 + ratio * 88;
        const frameMatch = message.match(/frame=\s*(\d+)/);
        const status = frameMatch ? `Encoding (frame ${frameMatch[1]})...` : 'Encoding...';
        if (pct >= state.lastPct) {
          setProgress(pct, status);
        } else {
          els.statusText.textContent = status;
        }
      }
    }
  });
  ffmpeg.on('progress', ({ progress }) => {
    if (!Number.isFinite(progress)) return;
    const pct = 10 + Math.max(0, Math.min(1, progress)) * 88;
    if (pct >= state.lastPct) {
      setProgress(pct, state.lastStatus || 'Encoding...');
    }
  });

  const mt = window.crossOriginIsolated;
  const coreDir = mt ? 'core-mt' : 'core';
  const corePkg = mt ? '@ffmpeg/core-mt' : '@ffmpeg/core';
  const hasLocalCore = await urlExists(`./vendor/${coreDir}/ffmpeg-core.js`);
  const coreBase = hasLocalCore
    ? `./vendor/${coreDir}`
    : `https://cdn.jsdelivr.net/npm/${corePkg}@${CORE_VERSION}/dist/umd`;

  const loadConfig = {
    coreURL: await toBlobURL(`${coreBase}/ffmpeg-core.js`, 'text/javascript'),
    wasmURL: await toBlobURL(`${coreBase}/ffmpeg-core.wasm`, 'application/wasm'),
  };

  if (mt) {
    loadConfig.workerURL = await toBlobURL(`${coreBase}/ffmpeg-core.worker.js`, 'text/javascript');
  }

  await ffmpeg.load(loadConfig);
  state.ffmpeg = ffmpeg;
  return ffmpeg;
}

async function runEncode() {
  if (!state.file || state.busy) return;
  clearError();
  revokeOutput();

  state.busy = true;
  state.startTime = performance.now();
  state.lastPct = 0;
  state.logTail = [];
  setControlsDisabled(true);
  els.resultPanel.hidden = true;
  els.progressPanel.hidden = false;
  setProgress(0, 'Initializing...');
  startElapsedTimer();
  await requestWakeLock();

  let inputName = 'input.mp4';
  const outputName = 'output.mp4';
  let ffmpeg = null;
  let failed = false;

  try {
    setProgress(2, 'Inspecting video...');
    const probe = await probeMp4File(state.file).catch(() => null);

    updateProfileSummary();
    if (probe && probe.isHDR) {
      els.profileSummary.textContent +=
        ' · Warning: HDR/HLG detected; browser WASM lacks zscale tone-mapping, so colors may look flat.';
    }

    ffmpeg = await getFFmpeg();
    const { fetchFile } = window.FFmpegUtil;

    const extMatch = state.file.name.match(/\.([a-z0-9]+)$/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : 'mp4';
    inputName = `input.${ext}`;

    setProgress(6, 'Reading video into memory...');
    await ffmpeg.writeFile(inputName, await fetchFile(state.file));

    const profile = getEncodingProfile(state.settings);
    const args = buildFFmpegArgs({
      inputName,
      outputName,
      profile,
      meta: state.meta,
      probe,
    });

    setProgress(10, 'Encoding...');
    const exitCode = await ffmpeg.exec(args);
    if (exitCode !== 0) {
      const tail = state.logTail.slice(-4).join(' | ');
      throw new Error(`FFmpeg exited with code ${exitCode}.${tail ? ` ${tail}` : ''}`);
    }

    setProgress(99, 'Finalizing MP4...');
    const data = await ffmpeg.readFile(outputName);
    const blob = new Blob([data.buffer], { type: 'video/mp4' });
    state.outputUrl = URL.createObjectURL(blob);

    const downloadName = buildOutputName(state.file.name, profile);
    els.downloadLink.href = state.outputUrl;
    els.downloadLink.download = downloadName;
    els.resOrigSize.textContent = formatBytes(state.file.size);
    els.resOutSize.textContent = formatBytes(blob.size);
    els.resTarget.textContent = `${profile.resLabel} ${profile.fps}fps`;

    setProgress(100, 'Done');
    els.resultPanel.hidden = false;
  } catch (err) {
    failed = true;
    const message = err instanceof Error ? err.message : 'Encoding failed.';
    showError(message);
    els.statusText.textContent = 'Failed';
  } finally {
    stopElapsedTimer();
    if (ffmpeg) {
      if (failed) {
        try {
          ffmpeg.terminate();
        } catch {
          // ignore
        }
        state.ffmpeg = null;
      } else {
        try {
          await ffmpeg.deleteFile(inputName);
        } catch {
          // ignore
        }
        try {
          await ffmpeg.deleteFile(outputName);
        } catch {
          // ignore
        }
      }
    }
    await releaseWakeLock();
    state.busy = false;
    setControlsDisabled(false);
  }
}

// Event wiring
els.dropZone.addEventListener('click', (e) => {
  if (state.busy) return;
  if (e.target === els.changeBtn) return;
  if (!state.file) els.fileInput.click();
});

els.dropZone.addEventListener('keydown', (e) => {
  if (state.busy) return;
  if ((e.key === 'Enter' || e.key === ' ') && !state.file) {
    e.preventDefault();
    els.fileInput.click();
  }
});

els.changeBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!state.busy) els.fileInput.click();
});

els.fileInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) handleFile(file);
});

['dragenter', 'dragover'].forEach((evt) => {
  els.dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    if (!state.busy) els.dropZone.classList.add('drag-over');
  });
});

['dragleave', 'drop'].forEach((evt) => {
  els.dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    els.dropZone.classList.remove('drag-over');
  });
});

els.dropZone.addEventListener('drop', (e) => {
  if (state.busy) return;
  const file = e.dataTransfer?.files?.[0];
  if (file) handleFile(file);
});

els.segBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    if (state.busy) return;
    const key = btn.dataset.setting;
    const value = btn.dataset.value;
    state.settings[key] = value;

    els.segBtns.forEach((other) => {
      if (other.dataset.setting === key) {
        other.classList.toggle('active', other.dataset.value === value);
      }
    });
    updateProfileSummary();
  });
});

els.runBtn.addEventListener('click', runEncode);
els.resetBtn.addEventListener('click', resetUI);

updateModeBadge();
updateProfileSummary();
