'use strict';
// Поиск свежего видео из WhatsApp и подготовка к стикеру через ffmpeg:
// обрезка по длине и «уменьшение» — видео вписывается в квадрат с полями,
// чтобы в редакторе стикера сразу была видна вся середина.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const adb = require('./adb');

const SDCARD = '/sdcard';
const WORK_DIR_DEVICE = `${SDCARD}/Download/SousticBot`;
const OUT_DIR_DEVICE = `${SDCARD}/Pictures/SousticBot`;

function videoDirs(pkg) {
  const base =
    pkg === 'com.whatsapp.w4b'
      ? `${SDCARD}/Android/media/com.whatsapp.w4b/WhatsApp Business/Media/WhatsApp Business Video`
      : `${SDCARD}/Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Video`;
  return [base, `${base}/Sent`, `${SDCARD}/WhatsApp/Media/WhatsApp Video`];
}

const VIDEO_EXT = /\.(mp4|3gp|mov|mkv|webm|m4v)$/i;

// Свежие видео: [{ mtime (сек), size, path }], новые первыми.
async function listRecent(pkg) {
  const dirs = videoDirs(pkg)
    .map((d) => `"${d}"`)
    .join(' ');
  const cmd =
    `for d in ${dirs}; do [ -d "$d" ] || continue; ` +
    `ls -t "$d" 2>/dev/null | head -n 6 | while read -r f; do ` +
    `[ -f "$d/$f" ] && stat -c '%Y|%s|%n' "$d/$f"; done; done 2>/dev/null`;
  const out = await adb.shell(cmd).catch(() => '');
  return out
    .split('\n')
    .map((l) => l.trim().split('|'))
    .filter((p) => p.length >= 3 && VIDEO_EXT.test(p[2]))
    .map((p) => ({ mtime: +p[0], size: +p[1], path: p.slice(2).join('|') }))
    .sort((a, b) => b.mtime - a.mtime);
}

async function deviceNow() {
  const out = await adb.shell('date +%s').catch(() => '');
  const n = parseInt(out, 10);
  return Number.isFinite(n) ? n : Math.floor(Date.now() / 1000);
}

// Ждёт видео не старше maxAgeSec, которое уже докачалось (размер перестал меняться).
async function waitForVideo(pkg, maxAgeSec, timeoutMs = 90000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const now = await deviceNow();
    const fresh = (await listRecent(pkg)).find((v) => now - v.mtime <= maxAgeSec && v.size > 0);
    if (fresh) {
      await new Promise((r) => setTimeout(r, 1500));
      const again = (await listRecent(pkg)).find((v) => v.path === fresh.path);
      if (again && again.size === fresh.size) return fresh;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return null;
}

async function newestVideo(pkg) {
  return (await listRecent(pkg))[0] || null;
}

// Папка общего хранилища, как её видит Termux (после termux-setup-storage).
function sharedRoot() {
  const candidates = [path.join(os.homedir(), 'storage', 'shared'), '/sdcard', '/storage/emulated/0'];
  for (const c of candidates) {
    try {
      fs.accessSync(path.join(c, 'Download'), fs.constants.W_OK);
      return c;
    } catch {
      /* следующая */
    }
  }
  throw new Error('Нет доступа к памяти планшета. Выполни в Termux: termux-setup-storage');
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { timeout: 180000, maxBuffer: 16 * 1024 * 1024 }, (err, _o, stderr) => {
      if (err) {
        err.message += `\n${String(stderr).split('\n').slice(-8).join('\n')}`;
        return reject(err);
      }
      resolve();
    });
  });
}

function buildArgs(input, output, opt, codec) {
  const size = Math.max(64, Math.round((opt.size || 720) / 2) * 2);
  const inner = Math.max(32, Math.round((size * (1 - Math.min(0.4, Math.max(0, opt.margin || 0)))) / 2) * 2);
  const filters =
    opt.mode === 'original'
      ? 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p'
      : `scale=${inner}:${inner}:force_original_aspect_ratio=decrease,` +
        `pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=${opt.padColor || 'black'},format=yuv420p`;
  const v =
    codec === 'libx264'
      ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22']
      : ['-c:v', 'mpeg4', '-q:v', '3'];
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', input,
    // Старую дату съёмки убираем и ставим текущую — иначе галерея может
    // поставить готовое видео не первым, а туда, когда снят оригинал
    '-map_metadata', '-1',
    '-metadata', `creation_time=${new Date().toISOString()}`,
    '-t', String(opt.maxSeconds || 8),
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', filters,
    ...v,
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    output,
  ];
}

// Копирует видео из WhatsApp, готовит его и кладёт в галерею (Pictures/SousticBot).
// Возвращает путь к готовому файлу на устройстве.
async function prepare(srcDevicePath, opt = {}) {
  const ts = Date.now();
  const ext = (srcDevicePath.match(VIDEO_EXT) || ['.mp4'])[0];
  const inDev = `${WORK_DIR_DEVICE}/in_${ts}${ext}`;
  await adb.shell(`mkdir -p "${WORK_DIR_DEVICE}" "${OUT_DIR_DEVICE}" && cp "${srcDevicePath}" "${inDev}"`);

  const root = sharedRoot();
  const inLocal = path.join(root, 'Download', 'SousticBot', `in_${ts}${ext}`);
  const outName = `soustic_${ts}.mp4`;
  const outLocal = path.join(root, 'Pictures', 'SousticBot', outName);
  fs.mkdirSync(path.dirname(outLocal), { recursive: true });

  for (let i = 0; i < 10 && !fs.existsSync(inLocal); i++) await new Promise((r) => setTimeout(r, 300));
  try {
    await runFfmpeg(buildArgs(inLocal, outLocal, opt, 'libx264'));
  } catch {
    await runFfmpeg(buildArgs(inLocal, outLocal, opt, 'mpeg4'));
  }
  fs.rmSync(inLocal, { force: true });

  const outDev = `${OUT_DIR_DEVICE}/${outName}`;
  // Сообщаем галерее о новом файле (на новых Android она и так замечает)
  await adb
    .shell(`touch "${outDev}"; am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d "file://${outDev}" >/dev/null 2>&1`)
    .catch(() => {});
  cleanup(path.dirname(outLocal), 5);
  return outDev;
}

function cleanup(dir, keep) {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('soustic_'))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(keep)) fs.rmSync(path.join(dir, f), { force: true });
  } catch {
    /* не страшно */
  }
}

module.exports = { listRecent, waitForVideo, newestVideo, prepare, buildArgs, sharedRoot };
