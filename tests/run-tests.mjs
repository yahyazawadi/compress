import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getEncodingProfile,
  buildFilterChain,
  buildFFmpegArgs,
  buildOutputName,
} from '../encoder-config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const fixturesDir = path.join(__dirname, 'fixtures');
const outputDir = path.join(__dirname, 'output');

const FFMPEG = process.env.FFMPEG_PATH || 'C:\\Users\\CLICK\\.stacher\\ffmpeg.exe';
const FFPROBE = process.env.FFPROBE_PATH || 'C:\\Users\\CLICK\\.stacher\\ffprobe.exe';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS  ${name}`);
}

function ffprobeJson(filePath) {
  const out = execFileSync(
    FFPROBE,
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', filePath],
    { encoding: 'utf8' }
  );
  return JSON.parse(out);
}

function moovBeforeMdat(filePath) {
  const buf = fs.readFileSync(filePath);
  let offset = 0;
  let moovPos = -1;
  let mdatPos = -1;
  while (offset + 8 <= buf.length) {
    const size = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (type === 'moov' && moovPos === -1) moovPos = offset;
    if (type === 'mdat' && mdatPos === -1) mdatPos = offset;
    if (size === 0) break;
    if (size === 1) {
      if (offset + 16 > buf.length) break;
      offset += Number(buf.readBigUInt64BE(offset + 8));
    } else {
      offset += size;
    }
  }
  return moovPos !== -1 && mdatPos !== -1 && moovPos < mdatPos;
}

function runFFmpeg(args) {
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args], {
    stdio: 'pipe',
  });
}

// ---------- 1. Unit tests ----------
await test('profile defaults to 720p 30fps with light denoise and medium preset', () => {
  const p = getEncodingProfile();
  assert.equal(p.longEdge, 1280);
  assert.equal(p.resLabel, '720p');
  assert.equal(p.fps, 30);
  assert.equal(p.crf, 18);
  assert.equal(p.maxrate, '6M');
  assert.equal(p.denoise, true);
  assert.equal(p.preset, 'medium');
});

await test('profile tunes CRF and bitrate caps for 720p60 / 1080p30 / 1080p60', () => {
  const p720_60 = getEncodingProfile({ resolution: '720', fps: '60', denoise: 'off', preset: 'slow' });
  assert.equal(p720_60.crf, 19);
  assert.equal(p720_60.maxrate, '9M');
  assert.equal(p720_60.denoise, false);
  assert.equal(p720_60.preset, 'slow');

  const p1080_30 = getEncodingProfile({ resolution: '1080', fps: '30' });
  assert.equal(p1080_30.longEdge, 1920);
  assert.equal(p1080_30.crf, 18);
  assert.equal(p1080_30.maxrate, '12M');

  const p1080_60 = getEncodingProfile({ resolution: '1080', fps: '60' });
  assert.equal(p1080_60.crf, 19);
  assert.equal(p1080_60.maxrate, '16M');
});

await test('filter chain preserves orientation and omits denoise when disabled', () => {
  const p = getEncodingProfile({ resolution: '720', denoise: 'on' });
  assert.equal(
    buildFilterChain(p, { width: 1920, height: 1080 }),
    "scale='min(1280,iw)':-2:flags=lanczos,hqdn3d=1.2:1.2:4:4,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709"
  );
  assert.equal(
    buildFilterChain(p, { width: 1080, height: 1920 }),
    "scale=-2:'min(1280,ih)':flags=lanczos,hqdn3d=1.2:1.2:4:4,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709"
  );
  assert.equal(
    buildFilterChain(getEncodingProfile({ resolution: '1080', denoise: 'off' }), { width: 1920, height: 1080 }),
    "scale='min(1920,iw)':-2:flags=lanczos,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709"
  );
});

await test('output filename strips original extension and appends target', () => {
  const p = getEncodingProfile({ resolution: '720', fps: '60' });
  assert.equal(buildOutputName('IMG_1234.MOV', p), 'IMG_1234_720p_60fps.mp4');
  assert.equal(buildOutputName('clip', p), 'clip_720p_60fps.mp4');
});

// ---------- 2. Server tests ----------
const testPort = 4199;
const serverProc = spawn('node', ['server.mjs'], {
  cwd: rootDir,
  env: { ...process.env, PORT: String(testPort) },
  stdio: ['ignore', 'pipe', 'pipe'],
});

await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Server did not start in time')), 5000);
  serverProc.stdout.on('data', (chunk) => {
    if (String(chunk).includes(String(testPort))) {
      clearTimeout(timer);
      resolve();
    }
  });
  serverProc.on('exit', (code) => {
    clearTimeout(timer);
    reject(new Error(`Server exited early with code ${code}`));
  });
});

try {
  await test('server serves / with COOP/COEP/CORP headers', async () => {
    const res = await fetch(`http://localhost:${testPort}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
    const html = await res.text();
    assert.match(html, /Video Prep/);
    assert.match(html, /drop-zone/);
  });

  await test('server serves same-origin vendor ffmpeg & worker scripts', async () => {
    for (const rel of [
      '/encoder-config.js',
      '/app.js',
      '/style.css',
      '/vendor/ffmpeg/ffmpeg.js',
      '/vendor/ffmpeg/814.ffmpeg.js',
      '/vendor/util/index.js',
    ]) {
      const res = await fetch(`http://localhost:${testPort}${rel}`);
      assert.equal(res.status, 200, `Expected 200 for ${rel}, got ${res.status}`);
      assert.match(res.headers.get('content-type') || '', /(javascript|css)/);
    }
  });

  await test('server returns 404 for missing file and blocks path traversal', async () => {
    const missing = await fetch(`http://localhost:${testPort}/nope.txt`);
    assert.equal(missing.status, 404);
    const traversal = await fetch(`http://localhost:${testPort}/../package.json`);
    assert.ok(traversal.status === 403 || traversal.status === 404);
  });
} finally {
  serverProc.kill();
}

// ---------- 3. Real FFmpeg encode tests using synthetic fixtures ----------
fs.mkdirSync(outputDir, { recursive: true });

if (fs.existsSync(FFMPEG) && fs.existsSync(FFPROBE)) {
  const cases = [
    {
      name: 'landscape 1080p30 -> 720p30 H.264 BT.709 faststart',
      input: 'landscape_1080p30.mp4',
      meta: { width: 1920, height: 1080 },
      settings: { resolution: '720', fps: '30', denoise: 'on', preset: 'medium' },
      expect: { width: 1280, height: 720, fps: '30/1', hasAudio: true },
    },
    {
      name: 'landscape 1080p30 -> 1080p60 H.264 BT.709 faststart',
      input: 'landscape_1080p30.mp4',
      meta: { width: 1920, height: 1080 },
      settings: { resolution: '1080', fps: '60', denoise: 'off', preset: 'medium' },
      expect: { width: 1920, height: 1080, fps: '60/1', hasAudio: true },
    },
    {
      name: 'portrait HEVC 1080p60 .mov -> 720p30 portrait H.264',
      input: 'portrait_1080p60.mov',
      meta: { width: 1080, height: 1920 },
      settings: { resolution: '720', fps: '30', denoise: 'on', preset: 'medium' },
      expect: { width: 720, height: 1280, fps: '30/1', hasAudio: true },
    },
    {
      name: 'rotated iPhone-style .mov (1920x1080 rotate 90) -> 720x1280 portrait',
      input: 'rotated_1080p30.mov',
      meta: { width: 1080, height: 1920 },
      settings: { resolution: '720', fps: '30', denoise: 'on', preset: 'medium' },
      expect: { width: 720, height: 1280, fps: '30/1', hasAudio: true },
    },
    {
      name: 'silent 720p30 -> 1080p30 does not upscale or fail on missing audio',
      input: 'silent_720p30.mp4',
      meta: { width: 1280, height: 720 },
      settings: { resolution: '1080', fps: '30', denoise: 'on', preset: 'medium' },
      expect: { width: 1280, height: 720, fps: '30/1', hasAudio: false },
    },
  ];

  for (const tc of cases) {
    await test(`encode: ${tc.name}`, () => {
      const inputPath = path.join(fixturesDir, tc.input);
      assert.ok(fs.existsSync(inputPath), `Missing fixture: ${inputPath}`);

      const profile = getEncodingProfile(tc.settings);
      const outputPath = path.join(outputDir, `${path.parse(tc.input).name}_${profile.resLabel}_${profile.fps}.mp4`);
      const args = buildFFmpegArgs({
        inputName: inputPath,
        outputName: outputPath,
        profile,
        meta: tc.meta,
      });

      runFFmpeg(args);

      const probe = ffprobeJson(outputPath);
      const v = probe.streams.find((s) => s.codec_type === 'video');
      const a = probe.streams.find((s) => s.codec_type === 'audio');

      assert.ok(v, 'Missing video stream');
      assert.equal(v.codec_name, 'h264');
      assert.equal(v.pix_fmt, 'yuv420p');
      assert.equal(v.width, tc.expect.width);
      assert.equal(v.height, tc.expect.height);
      assert.equal(v.r_frame_rate, tc.expect.fps);
      assert.equal(v.color_primaries, 'bt709');
      assert.equal(v.color_transfer, 'bt709');
      assert.equal(v.color_space, 'bt709');

      if (tc.expect.hasAudio) {
        assert.ok(a, 'Expected audio stream');
        assert.equal(a.codec_name, 'aac');
        assert.equal(a.channels, 2);
        assert.equal(a.sample_rate, '48000');
      } else {
        assert.equal(a, undefined, 'Did not expect audio stream');
      }

      assert.ok(moovBeforeMdat(outputPath), 'Expected moov atom before mdat (+faststart)');
    });
  }
}

console.log(`\nAll ${passed} tests passed.`);
