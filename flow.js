'use strict';
// Цепочка нажатий в WhatsApp: панель стикеров → «Создать» → видео → звук → отправить.
// Шаги и надписи кнопок лежат в config.json, их можно менять без правки кода.
const readline = require('readline');
const adb = require('./adb');
const ui = require('./ui');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

class NoSound extends Error {}

// Нажатие в случайную точку в середине кнопки, как пальцем
async function humanTap(node) {
  const w = node.x2 - node.x1;
  const h = node.y2 - node.y1;
  const x = node.x1 + w * rand(0.35, 0.65);
  const y = node.y1 + h * rand(0.35, 0.65);
  await adb.tap(x, y);
}

const CAMERA_TILE = /камер|camera|снять|съёмк|сфотограф/i;
const CAMERA_SCREEN = /затвор|shutter|сделать фото|сделать снимок|переключить камеру|switch camera|вспышк|flash|начать запись|record video/i;
const DURATION = /^\d{1,2}:\d{2}$/;

function tileInfo(n) {
  const nodes = [n, ...ui.descendants(n)];
  const labels = nodes.map((x) => `${ui.label(x)} ${ui.shortId(x)}`).join(' ');
  return {
    camera: CAMERA_TILE.test(labels),
    video: /видео|video/i.test(labels) || nodes.some((x) => DURATION.test(x.text.trim())),
  };
}

// Плитки галереи по порядку (сверху слева — самые новые), без плитки камеры.
// Плитки с видео (подпись «Видео» или длительность вроде 0:08) идут первыми.
function mediaTiles(screen) {
  const minSide = Math.min(screen.W, screen.H);
  const tiles = screen.all.filter((n) => {
    const w = n.x2 - n.x1;
    const h = n.y2 - n.y1;
    if (w < minSide * 0.08 || w > screen.W * 0.5) return false;
    if (h / w < 0.75 || h / w > 1.35) return false;
    if (n.y1 < screen.H * 0.1) return false;
    return n.clickable || /Image|Frame/.test(n.cls);
  });
  tiles.sort((a, b) => Math.round(a.y1 / 40) - Math.round(b.y1 / 40) || a.x1 - b.x1);
  const kept = [];
  for (const t of tiles) {
    const cx = (t.x1 + t.x2) / 2;
    const cy = (t.y1 + t.y2) / 2;
    if (kept.some((k) => cx >= k.x1 && cx <= k.x2 && cy >= k.y1 && cy <= k.y2)) continue;
    kept.push(t);
  }
  const info = new Map(kept.map((t) => [t, tileInfo(t)]));
  const usable = kept.filter((t) => !info.get(t).camera && !insideKnownCamera(t));
  return [...usable.filter((t) => info.get(t).video), ...usable.filter((t) => !info.get(t).video)];
}

// Плитки, на которых уже открывалась камера, — запоминаем и больше не нажимаем
const knownCamera = [];
const insideKnownCamera = (t) => {
  const cx = (t.x1 + t.x2) / 2;
  const cy = (t.y1 + t.y2) / 2;
  return knownCamera.some((k) => cx >= k.x1 && cx <= k.x2 && cy >= k.y1 && cy <= k.y2);
};

function firstMedia(screen) {
  return mediaTiles(screen)[0] || null;
}

function cameraOpen(screen) {
  return /camera/i.test(screen.pkg) || screen.all.some((n) => CAMERA_SCREEN.test(ui.label(n)));
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) =>
    rl.question(question, (a) => {
      rl.close();
      res(a.trim().toLowerCase());
    })
  );
}

// Выбор видео в галерее. Если вместо видео открылась камера — назад
// и пробуем следующую плитку.
async function pickMedia(step, timeout, opts, log) {
  let candidates = [];
  const end = Date.now() + timeout;
  while (!candidates.length && Date.now() < end) {
    await sleep(800);
    const screen = await ui.dump();
    if (step.firstMediaXY) {
      const [fx, fy] = step.firstMediaXY;
      candidates = [{ x1: screen.W * fx - 5, y1: screen.H * fy - 5, x2: screen.W * fx + 5, y2: screen.H * fy + 5, text: '', desc: '' }];
    } else {
      candidates = mediaTiles(screen);
    }
  }
  if (!candidates.length) throw new Error(`Не нашёл видео в галерее (шаг «${step.name}»)`);

  for (const node of candidates.slice(0, 3)) {
    log(`  → ${step.name}${node.text || node.desc ? ` [${(node.text || node.desc).slice(0, 40)}]` : ''}`);
    if (opts.stepMode) {
      const a = await ask(`    Нажать? (Enter — да, s — следующая плитка, q — стоп): `);
      if (a === 'q') throw new Error('Остановлено вручную');
      if (a === 's') continue;
    }
    await humanTap(node);
    await sleep(1500);
    const after = await ui.dump();
    if (!cameraOpen(after)) {
      const pause = step.pause || [0.6, 1.2];
      await sleep(rand(pause[0], pause[1]) * 1000);
      return;
    }
    log('  · открылась камера, а не видео — возвращаюсь и беру следующую плитку');
    knownCamera.push({ x1: node.x1, y1: node.y1, x2: node.x2, y2: node.y2 });
    await adb.back();
    await sleep(1200);
  }
  throw new Error('Не получилось выбрать видео: открывается камера. Пришли вывод node dump.js с экрана галереи');
}

// opts: { stepMode, ifNoSound: 'send' | 'cancel', log }
async function run(steps, opts = {}) {
  const log = opts.log || console.log;
  let skipSound = false;

  // Если панель стикеров уже открыта, начинаем с самого дальнего шага,
  // чья кнопка уже видна (до выбора видео)
  let start = 0;
  const mediaIdx = steps.findIndex((s) => s.firstMedia);
  if (mediaIdx > 0) {
    const screen = await ui.dump();
    for (let i = mediaIdx - 1; i > 0; i--) {
      if (steps[i].find && ui.find(screen, steps[i].find)) {
        start = i;
        break;
      }
    }
  }

  for (let i = start; i < steps.length; i++) {
    const step = steps[i];
    if (step.sound && skipSound) continue;
    const timeout = (step.timeout || 8) * 1000;

    let node = null;
    let screen = null;
    if (step.firstMedia) {
      await pickMedia(step, timeout, opts, log);
      continue;
    } else {
      ({ node, screen } = await ui.waitFor(step.find, timeout));
    }

    if (!node) {
      if (step.sound && !step.optional) {
        if (opts.ifNoSound === 'cancel') throw new NoSound(`Нет кнопки звука (шаг «${step.name}»)`);
        log(`  · кнопки звука нет — отправлю стикер без звука`);
        skipSound = true;
        continue;
      }
      if (step.optional) {
        log(`  · шаг «${step.name}» пропущен (кнопки нет)`);
        continue;
      }
      throw new Error(`Не нашёл кнопку для шага «${step.name}»`);
    }

    log(`  → ${step.name}${node.text || node.desc ? ` [${(node.text || node.desc).slice(0, 40)}]` : ''}`);
    if (opts.stepMode) {
      const a = await ask(`    Нажать? (Enter — да, s — пропустить, q — стоп): `);
      if (a === 'q') throw new Error('Остановлено вручную');
      if (a === 's') continue;
    }
    if (step.longPress) await adb.longPress((node.x1 + node.x2) / 2, (node.y1 + node.y2) / 2);
    else await humanTap(node);
    const pause = step.pause || [0.6, 1.2];
    await sleep(rand(pause[0], pause[1]) * 1000);
  }
}

module.exports = { run, humanTap, firstMedia, mediaTiles, cameraOpen, NoSound };
