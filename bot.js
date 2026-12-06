'use strict';
// Soustic-бот: следит за группой WhatsApp на экране планшета и по команде
// •soustic делает из присланного видео стикер со звуком — нажимая кнопки
// в обычном WhatsApp, как человек. Никаких неофициальных подключений.
//
// Запуск:   node bot.js            — обычная работа
//           node bot.js --test     — один прогон на самом новом видео из WhatsApp
//           node bot.js --test --step  — то же, но с подтверждением каждого нажатия
const fs = require('fs');
const path = require('path');
const adb = require('./adb');
const ui = require('./ui');
const video = require('./video');
const flow = require('./flow');

const args = process.argv.slice(2);
const TEST = args.includes('--test');
const STEP = args.includes('--step');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const PKG = config.whatsappPackage || 'com.whatsapp';
const COMMAND = new RegExp(config.command || '^[•·*.]?\\s*soustic\\b', 'i');
const GROUP = (config.groupName || '').trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const LOG_FILE = path.join(__dirname, 'bot.log');

function log(...parts) {
  const line = `[${new Date().toLocaleTimeString('ru-RU')}] ${parts.join(' ')}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {
    /* лог не обязателен */
  }
}

// ---------- что сейчас на экране ----------

// Внутри списка (чатов или сообщений) — а не в заголовке
function inList(n) {
  for (let p = n.parent; p; p = p.parent) if (/RecyclerView|ListView/.test(p.cls)) return true;
  return false;
}

// Заголовок открытой группы. На планшете список чатов и переписка видны рядом,
// поэтому название в списке чатов не считается.
function chatTitle(screen) {
  if (screen.pkg !== PKG) return null;
  return screen.all.find((n) => n.text.trim() === GROUP && ui.cy(n) < screen.H * 0.2 && !inList(n)) || null;
}

function inGroup(screen) {
  return !!chatTitle(screen);
}

// Список сообщений открытой группы — тот, что находится под её заголовком
function conversationList(screen) {
  const title = chatTitle(screen);
  if (!title) return null;
  const tx = ui.cx(title);
  const lists = screen.all.filter(
    (n) => /RecyclerView|ListView/.test(n.cls) && n.x1 <= tx && n.x2 >= tx && n.y1 >= title.y1
  );
  return lists.sort((a, b) => b.y2 - b.y1 - (a.y2 - a.y1))[0] || null;
}

function dangerText(screen) {
  if (screen.pkg !== PKG || inGroup(screen)) return null;
  const words = (config.stopIfScreenSays || []).map((w) => w.toLowerCase());
  for (const n of screen.all) {
    if (inList(n)) continue; // сообщения и превью чатов не считаются
    const l = ui.label(n).toLowerCase();
    const hit = words.find((w) => l.includes(w));
    if (hit) return ui.label(n);
  }
  return null;
}

// Строка сообщения — элемент, лежащий прямо в списке сообщений
function messageRow(node, screen, list) {
  let cur = node;
  if (list) {
    while (cur.parent && cur.parent !== list) cur = cur.parent;
    if (cur.parent === list) return cur;
    cur = node;
  }
  const width = list ? list.x2 - list.x1 : screen.W;
  while (cur.parent && cur.parent.parent && cur.x2 - cur.x1 < width * 0.85) cur = cur.parent;
  return cur;
}

function findCommands(screen) {
  const out = [];
  if (!inGroup(screen)) return out;
  const list = conversationList(screen);
  const pool = list ? ui.descendants(list) : screen.all;
  for (const n of pool) {
    const t = n.text.trim();
    if (!t || !COMMAND.test(t)) continue;
    if (/EditText/.test(n.cls)) continue; // поле ввода
    if (ui.cy(n) < screen.H * 0.12) continue; // заголовок/уведомление
    const row = messageRow(n, screen, list);
    const texts = [row, ...ui.descendants(row)].map((x) => ui.label(x)).filter(Boolean);
    out.push({ node: n, row, sig: texts.join('|'), y: ui.cy(n) });
  }
  return out.sort((a, b) => a.y - b.y);
}

// ---------- переходы ----------

// Группа в списке чатов
function chatListItem(screen) {
  const same = (n) => n.text.trim() === GROUP;
  return (
    screen.all.find((n) => same(n) && inList(n)) ||
    screen.all.find((n) => same(n) && ui.cy(n) > screen.H * 0.12 && n !== chatTitle(screen)) ||
    null
  );
}

async function openGroup() {
  let screen = await ui.dump();
  for (let i = 0; i < 5 && !inGroup(screen); i++) {
    const item = chatListItem(screen);
    if (screen.pkg !== PKG) {
      log('Открываю WhatsApp…');
      await adb.launch(PKG);
      await sleep(2500);
    } else if (item) {
      await flow.humanTap(item);
      await sleep(1800);
    } else {
      await adb.back(); // вышли в список чатов
      await sleep(1200);
    }
    screen = await ui.dump();
  }
  if (!inGroup(screen)) {
    log(`Не вижу группу «${GROUP}». Закрепи её вверху списка чатов и проверь название в config.json`);
    return null;
  }
  return screen;
}

async function backToGroup() {
  for (let i = 0; i < 5; i++) {
    const s = await ui.dump().catch(() => null);
    if (s && inGroup(s)) return s;
    if (s && s.pkg === PKG && chatListItem(s)) break;
    await adb.back();
    await sleep(900);
  }
  return openGroup();
}

// ---------- одна команда ----------

async function tapDownloadIn(row) {
  const btn = [row, ...ui.descendants(row)].find((n) =>
    /загруз|скача|download/i.test(ui.label(n))
  );
  if (btn) {
    log('  · нажимаю «Загрузить» на видео');
    await flow.humanTap(btn);
  }
}

async function makeSticker(srcVideo) {
  log(`  · видео: ${path.basename(srcVideo.path)}`);
  const ready = await video.prepare(srcVideo.path, config.video || {});
  log(`  · подготовил: ${path.basename(ready)}`);
  await sleep(2500); // галерее нужно время, чтобы увидеть новый файл

  if (!(await openGroup())) throw new Error('Группа не открыта');
  await flow.run(config.steps || [], { stepMode: STEP, ifNoSound: config.ifNoSound, log });
  await sleep(1500);
  await backToGroup();
}

async function handle(cmd) {
  log(`Команда: «${cmd.node.text.trim()}»`);
  await tapDownloadIn(cmd.row).catch(() => {});
  const v = await video.waitForVideo(
    PKG,
    (config.maxVideoAgeMinutes || 10) * 60,
    (config.waitVideoSeconds || 90) * 1000
  );
  if (!v) {
    log('  ✗ не нашёл свежее видео. Включи автозагрузку видео в WhatsApp (см. README)');
    return;
  }
  try {
    await makeSticker(v);
    log('  ✓ стикер отправлен');
  } catch (e) {
    log(`  ✗ ${e.message}`);
    await backToGroup().catch(() => {});
  }
}

// ---------- главный цикл ----------

const seen = new Set();
const queue = [];
let firstScan = true;
let lastDone = 0;

function remember(sig) {
  seen.add(sig);
  if (seen.size > 500) seen.delete(seen.values().next().value);
}

async function tick() {
  await adb.ensure(config);
  await adb.wake();
  const screen = await ui.dump();

  const danger = dangerText(screen);
  if (danger) {
    log(`СТОП: на экране «${danger}». Бот выключается, чтобы не навредить аккаунту.`);
    process.exit(2);
  }

  if (!inGroup(screen)) {
    await openGroup();
    return;
  }

  const cmds = findCommands(screen);
  if (firstScan) {
    cmds.forEach((c) => remember(c.sig));
    firstScan = false;
    log(`Смотрю за группой «${GROUP}». Старых команд на экране: ${cmds.length} — их пропускаю.`);
    return;
  }
  for (const c of cmds) {
    if (seen.has(c.sig)) continue;
    remember(c.sig);
    queue.push(c);
  }
  while (queue.length > (config.maxQueue || 3)) {
    const dropped = queue.shift();
    log(`Слишком много команд подряд — пропускаю одну («${dropped.node.text.trim()}»)`);
  }

  if (queue.length && Date.now() - lastDone > (config.cooldownSeconds || 20) * 1000) {
    const c = queue.shift();
    await sleep(rand(800, 2000)); // небольшая «человеческая» пауза
    await handle(c);
    lastDone = Date.now();
  }
}

async function testRun() {
  await adb.ensure(config);
  await adb.wake();
  const v = await video.newestVideo(PKG);
  if (!v) {
    log('В папке WhatsApp нет видео. Открой любое видео в чате, чтобы оно скачалось, и повтори.');
    process.exit(1);
  }
  log(`Тест: делаю стикер из самого нового видео${STEP ? ' (с подтверждением шагов)' : ''}`);
  await makeSticker(v);
  log('Тест закончен.');
}

async function main() {
  if (!GROUP || GROUP === 'НАЗВАНИЕ ГРУППЫ') {
    console.log('Сначала впиши название группы в config.json (поле "groupName").');
    process.exit(1);
  }
  log(`Soustic-бот v${flow.VERSION || '?'} запускается. Устройство: ${await adb.ensure(config)}`);
  if (config.keepScreenOn) await adb.keepScreenOn();

  if (TEST) return testRun();

  let errors = 0;
  for (;;) {
    try {
      await tick();
      errors = 0;
    } catch (e) {
      errors++;
      log(`Ошибка: ${e.message}`);
      adb.reset();
      await sleep(Math.min(60000, 3000 * errors));
    }
    await sleep((config.pollSeconds || 3) * 1000);
  }
}

if (require.main === module) {
  main().catch((e) => {
    log(`Ошибка: ${e.message}`);
    process.exit(1);
  });
}

module.exports = { findCommands, inGroup, dangerText, messageRow, chatListItem, conversationList };
