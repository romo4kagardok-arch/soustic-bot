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

// Первая (самая новая) миниатюра в галерее: квадратные плитки сверху слева
function firstMedia(screen) {
  const minSide = Math.min(screen.W, screen.H);
  const tiles = screen.all.filter((n) => {
    const w = n.x2 - n.x1;
    const h = n.y2 - n.y1;
    if (w < minSide * 0.08 || w > screen.W * 0.5) return false;
    if (h / w < 0.75 || h / w > 1.35) return false;
    if (n.y1 < screen.H * 0.1) return false;
    return n.clickable || /Image|Frame/.test(n.cls);
  });
  if (!tiles.length) return null;
  tiles.sort((a, b) => Math.round(a.y1 / 40) - Math.round(b.y1 / 40) || a.x1 - b.x1);
  return tiles[0];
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
      const end = Date.now() + timeout;
      while (!node && Date.now() < end) {
        await sleep(800);
        screen = await ui.dump();
        if (step.firstMediaXY) {
          const [fx, fy] = step.firstMediaXY;
          node = { x1: screen.W * fx - 5, y1: screen.H * fy - 5, x2: screen.W * fx + 5, y2: screen.H * fy + 5 };
        } else {
          node = firstMedia(screen);
        }
      }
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

module.exports = { run, humanTap, firstMedia, NoSound };
