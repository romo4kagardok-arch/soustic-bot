'use strict';
// Цепочка нажатий в WhatsApp: панель стикеров → «Создать» → видео → звук → отправить.
// Шаги и надписи кнопок лежат в config.json, их можно менять без правки кода.
const readline = require('readline');
const adb = require('./adb');
const ui = require('./ui');
const video = require('./video');
const fs = require('fs');
const path = require('path');

const VERSION = '1.4';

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
const DURATION = /^\d{1,2}:\d{2}(:\d{2})?$/;

function tileInfo(n) {
  const nodes = [n, ...ui.descendants(n)];
  const labels = nodes.map((x) => ui.label(x)).join(' ');
  const ids = nodes.map((x) => ui.shortId(x)).join(' ');
  const video =
    /видео|video|ролик/i.test(labels) ||
    /video|duration|play/i.test(ids) ||
    nodes.some((x) => DURATION.test(x.text.trim()) || DURATION.test(x.desc.trim()));
  return {
    camera: CAMERA_TILE.test(`${labels} ${ids}`),
    video,
    photo: !video && /фото|photo|изображени|картинк|снимок|picture/i.test(labels),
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
  const videos = usable.filter((t) => info.get(t).video);
  const unknown = usable.filter((t) => !info.get(t).video && !info.get(t).photo);
  const photos = usable.filter((t) => info.get(t).photo);
  // Если видео распознаны — фото не трогаем вообще
  return videos.length ? [...videos, ...unknown] : [...unknown, ...photos];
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


// ---------- редактор стикера: обрезка → звук → отправить ----------
// Экраны после выбора видео бывают разные (сначала обрезка, потом редактор),
// поэтому бот не идёт по жёсткому списку, а смотрит, что сейчас на экране.
const EDITOR_DEFAULTS = {
  timeout: 45,
  send: { any: [
    { labels: ['Отправить', 'Send'], region: [0.3, 1], pick: 'bottom' },
    { idContains: 'send', region: [0.3, 1] },
  ] },
  trimDone: { any: [
    { exact: ['Готово', 'Далее', 'Обрезать', 'Применить', 'Подтвердить', 'Принять', 'Сохранить', 'Done', 'Next', 'Trim', 'Apply', 'OK', 'ОК'], maxLen: 20 },
    { idContains: 'done', clickable: true }, { idContains: 'next', clickable: true }, { idContains: 'confirm', clickable: true },
    { idContains: 'apply', clickable: true }, { idContains: 'trim', clickable: true, notLabels: ['отмен', 'cancel'] },
    { labels: ['Готово', 'Далее', 'Done', 'Next'], notLabels: ['звук'], maxLen: 20 },
    { exact: ['Обрезать видео', 'Trim video'], clickable: true },
  ] },
  soundButton: { any: [
    { labels: ['Добавить звук', 'Add sound'] },
    { labels: ['Звук', 'Аудио', 'Музыка', 'Sound', 'Audio', 'Music'], notLabels: ['без звука', 'выключить звук', 'включить звук', 'отключить звук', 'mute', 'unmute'] },
    { idContains: 'sound', notLabels: ['mute'] }, { idContains: 'audio', notLabels: ['mute'] }, { idContains: 'music' },
  ] },
  soundOriginal: { any: [
    { labels: ['Оригинальный', 'Исходный', 'из видео', 'Звук видео', 'Original'] },
  ] },
  soundDone: { any: [
    { exact: ['Готово', 'Применить', 'Сохранить', 'Добавить', 'Done', 'Apply', 'Save', 'Add', 'OK', 'ОК'], maxLen: 20 },
    { idContains: 'done', clickable: true }, { idContains: 'apply', clickable: true },
    { idContains: 'save', clickable: true }, { idContains: 'confirm', clickable: true },
  ] },
};

// Сохраняет экран в Download/SousticBot/<имя>.xml — этот файл можно прислать для отладки
function saveScreen(name, xml) {
  try {
    const file = path.join(video.sharedRoot(), 'Download', 'SousticBot', `${name}.xml`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, xml);
  } catch {
    /* не страшно */
  }
}

function visibleButtons(screen) {
  return screen.all
    .filter((n) => n.clickable || n.text || n.desc)
    .map((n) => (ui.label(n) || ui.shortId(n)).slice(0, 25))
    .filter(Boolean)
    .slice(0, 25)
    .join(' | ');
}

async function editorPhase(cfgIn, opts, log) {
  const cfg = { ...EDITOR_DEFAULTS, ...(cfgIn || {}) };
  const end = Date.now() + cfg.timeout * 1000;
  let soundTried = false;
  let origTapped = false;
  let sendSeenAt = 0;
  let trims = 0;
  let loggedFirst = false;
  let screen = null;
  let lastXml = '';

  const act = async (node, name) => {
    log(`  → ${name}${node.text || node.desc ? ` [${(node.text || node.desc).slice(0, 40)}]` : ''}`);
    if (opts.stepMode) {
      const a = await ask(`    Нажать? (Enter — да, s — пропустить, q — стоп): `);
      if (a === 'q') throw new Error('Остановлено вручную');
      if (a === 's') return false;
    }
    await humanTap(node);
    await sleep(rand(700, 1300));
    return true;
  };

  while (Date.now() < end) {
    await sleep(900);
    const xml = await ui.dumpXml();
    screen = ui.parse(xml);
    lastXml = xml;
    if (cameraOpen(screen)) throw new Error('Вместо редактора стикера открылась камера');

    const send = ui.find(screen, cfg.send);
    const soundBtn = ui.find(screen, cfg.soundButton);
    if (!loggedFirst) {
      // Для отладки: что бот видит сразу после выбора видео
      log(`  · экран после выбора видео: ${visibleButtons(screen)}`);
      saveScreen('after_pick', xml);
      loggedFirst = true;
    }

    // Сначала всегда подтверждаем обрезку: на экране обрезки бывает и своя
    // кнопка «Отправить», но если нажать её, стикер уйдёт без звука
    if (trims === 0) {
      const trimFirst = ui.find(screen, cfg.trimDone);
      if (trimFirst) {
        if (await act(trimFirst, 'Подтвердить обрезку')) {
          trims++;
          sendSeenAt = 0;
        }
        continue;
      }
    }

    // Экран выбора звука
    if (soundTried && !send) {
      const orig = !origTapped && ui.find(screen, cfg.soundOriginal);
      if (orig) {
        if (await act(orig, 'Звук из видео')) origTapped = true;
        continue;
      }
      const done = ui.find(screen, cfg.soundDone);
      if (done) {
        await act(done, 'Подтвердить звук');
        continue;
      }
    }

    // Редактор с кнопкой «Отправить»
    if (send) {
      if (!soundTried && soundBtn) {
        if (await act(soundBtn, 'Кнопка звука')) soundTried = true;
        continue;
      }
      if (!soundTried) {
        // Кнопка звука может появиться чуть позже, когда видео обработается
        if (!sendSeenAt) sendSeenAt = Date.now();
        if (Date.now() - sendSeenAt < 5000) continue;
        soundTried = true;
        if (opts.ifNoSound === 'cancel') throw new NoSound('В редакторе нет кнопки звука');
        log('  · кнопки звука нет — отправлю стикер без звука');
        saveScreen('before_send', lastXml);
      }
      await act(send, 'Отправить');
      return;
    }

    // Экран обрезки: подтверждаем фрагмент
    const trim = trims < 3 && ui.find(screen, cfg.trimDone);
    if (trim) {
      if (await act(trim, 'Подтвердить обрезку')) trims++;
      continue;
    }

    // Кнопка «Добавить звук» прямо на экране обрезки (только явная —
    // чтобы не нажать переключатель «выключить звук» у видео)
    const addSound = !soundTried && ui.find(screen, { labels: ['Добавить звук', 'Add sound'] });
    if (addSound) {
      if (await act(addSound, 'Кнопка звука')) soundTried = true;
      continue;
    }
  }
  saveScreen('stuck', lastXml);
  throw new Error(
    `Не дошёл до кнопки «Отправить». Что было на экране: ${screen ? visibleButtons(screen) : '—'}`
  );
}

// opts: { stepMode, ifNoSound: 'send' | 'cancel', editor, log }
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
      // Дальше — обрезка, звук и отправка: их бот находит сам по экрану
      await editorPhase(opts.editor, opts, log);
      return;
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

module.exports = { run, humanTap, firstMedia, mediaTiles, cameraOpen, NoSound, VERSION, EDITOR_DEFAULTS };
