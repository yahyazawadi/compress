export function getEncodingProfile(settings = {}) {
  const res = Number(settings.resolution ?? 720);
  const fps = Number(settings.fps ?? 30);
  const is1080 = res === 1080;
  const is60 = fps === 60;

  let crf = 18;
  let maxrate = '6M';
  let bufsize = '12M';

  if (is1080 && is60) {
    crf = 19;
    maxrate = '16M';
    bufsize = '32M';
  } else if (is1080 && !is60) {
    crf = 18;
    maxrate = '12M';
    bufsize = '24M';
  } else if (!is1080 && is60) {
    crf = 19;
    maxrate = '9M';
    bufsize = '18M';
  }

  return {
    longEdge: is1080 ? 1920 : 1280,
    resLabel: is1080 ? '1080p' : '720p',
    fps: is60 ? 60 : 30,
    crf,
    maxrate,
    bufsize,
    denoise: settings.denoise !== 'off',
    preset: settings.preset === 'slow' ? 'slow' : 'medium',
  };
}

/**
 * Parses FFmpeg `-hide_banner -i <file>` log output to detect:
 * - First decodable audio stream index (skips Apple `apac` / `Audio: none`).
 * - Whether the video is HDR (BT.2020, HLG arib-std-b67, PQ smpte2084, or Dolby Vision).
 * - Whether the video is 10-bit.
 */
export function parseProbeLog(logText) {
  const lines = String(logText || '').split(/\r?\n/);
  let audioStreamIndex = null;
  let isHDR = false;
  let is10Bit = false;

  for (const line of lines) {
    const audioMatch = line.match(/Stream #0:(\d+)(?:\[[^\]]*\])?(?:\([^)]*\))?:\s*Audio:\s*([^\s,]+)/i);
    if (audioMatch && audioStreamIndex === null) {
      const idx = Number(audioMatch[1]);
      const codec = audioMatch[2].toLowerCase();
      if (codec !== 'none' && codec !== 'apac') {
        audioStreamIndex = idx;
      }
    }

    if (/Stream #0:\d+.*:\s*Video:/i.test(line)) {
      if (/(bt2020|arib-std-b67|smpte2084)/i.test(line)) {
        isHDR = true;
      }
      if (/(yuv420p10|yuv422p10|yuv444p10|p010|main 10)/i.test(line)) {
        is10Bit = true;
      }
    }

    if (/DOVI configuration record/i.test(line)) {
      isHDR = true;
    }
  }

  return {
    audioStreamIndex,
    hasAudio: audioStreamIndex !== null,
    isHDR,
    is10Bit,
  };
}

export function buildFilterChain(profile, meta, probe = null) {
  const filters = [];
  const isPortrait = Boolean(meta && meta.height > meta.width);
  const longEdge = profile.longEdge;

  if (probe && probe.isHDR && probe.hasZscale) {
    filters.push(
      'zscale=t=linear:npl=100',
      'format=gbrpf32le',
      'zscale=p=bt709',
      'tonemap=tonemap=hable:desat=0',
      'zscale=t=bt709:m=bt709:r=tv',
      'format=yuv420p'
    );
  }

  if (isPortrait) {
    filters.push(`scale=-2:'min(${longEdge},ih)':flags=lanczos`);
  } else {
    filters.push(`scale='min(${longEdge},iw)':-2:flags=lanczos`);
  }

  if (profile.denoise) {
    filters.push('hqdn3d=1.2:1.2:4:4');
  }

  filters.push('setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709');

  return filters.join(',');
}

export function buildFFmpegArgs({ inputName, outputName, profile, meta, probe = null }) {
  const vf = buildFilterChain(profile, meta, probe);
  const args = ['-i', inputName, '-map', '0:v:0'];

  if (probe && probe.audioStreamIndex !== null && probe.audioStreamIndex !== undefined) {
    args.push('-map', `0:${probe.audioStreamIndex}`);
  } else if (probe && probe.audioStreamIndex === null) {
    args.push('-an');
  } else {
    args.push('-map', '0:a:0?');
  }

  args.push(
    '-map_metadata', '-1',
    '-vf', vf,
    '-fps_mode', 'cfr',
    '-r', String(profile.fps),
    '-c:v', 'libx264',
    '-preset', profile.preset,
    '-profile:v', 'high',
    '-level', '4.2',
    '-pix_fmt', 'yuv420p',
    '-crf', String(profile.crf),
    '-maxrate', profile.maxrate,
    '-bufsize', profile.bufsize,
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-colorspace', 'bt709'
  );

  if (!probe || probe.audioStreamIndex !== null) {
    args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k', '-ar', '48000');
  }

  args.push('-movflags', '+faststart', '-y', outputName);
  return args;
}

export function buildOutputName(inputName, profile) {
  const base = String(inputName || 'video').replace(/\.[^.]+$/, '') || 'video';
  return `${base}_${profile.resLabel}_${profile.fps}fps.mp4`;
}
