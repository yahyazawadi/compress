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

export function buildFilterChain(profile, meta) {
  const filters = [];
  const isPortrait = Boolean(meta && meta.height > meta.width);
  const longEdge = profile.longEdge;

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

export function buildFFmpegArgs({ inputName, outputName, profile, meta }) {
  const vf = buildFilterChain(profile, meta);

  return [
    '-i', inputName,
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
    '-colorspace', 'bt709',
    '-c:a', 'aac',
    '-ac', '2',
    '-b:a', '192k',
    '-ar', '48000',
    '-movflags', '+faststart',
    '-y',
    outputName,
  ];
}

export function buildOutputName(inputName, profile) {
  const base = String(inputName || 'video').replace(/\.[^.]+$/, '') || 'video';
  return `${base}_${profile.resLabel}_${profile.fps}fps.mp4`;
}
