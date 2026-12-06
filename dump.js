'use strict';
// Показывает, какие кнопки и надписи бот видит на экране прямо сейчас.
// Нужен, если бот не находит какую-то кнопку: открой нужный экран на планшете
// и запусти   node dump.js   (или  node dump.js 5  — с задержкой 5 секунд).
const fs = require('fs');
const path = require('path');
const adb = require('./adb');
const ui = require('./ui');
const video = require('./video');

async function main() {
  const delay = parseInt(process.argv[2], 10);
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
  await adb.ensure(config);
  if (delay > 0) {
    console.log(`Жду ${delay} с — открой нужный экран…`);
    await new Promise((r) => setTimeout(r, delay * 1000));
  }
  const xml = await ui.dumpXml();
  const screen = ui.parse(xml);
  console.log(`Приложение: ${screen.pkg}   экран: ${screen.W}×${screen.H}\n`);
  screen.all.forEach((n, i) => {
    if (!ui.visible(n)) return;
    const id = ui.shortId(n);
    if (!n.text && !n.desc && !id && !n.clickable) return;
    const parts = [
      `#${i}`,
      `[${n.x1},${n.y1}][${n.x2},${n.y2}]`,
      n.cls.split('.').pop(),
      id ? `id=${id}` : '',
      n.text ? `"${n.text.slice(0, 60)}"` : '',
      n.desc ? `(${n.desc.slice(0, 60)})` : '',
      n.clickable ? '*' : '',
    ];
    console.log(parts.filter(Boolean).join('  '));
  });
  try {
    const file = path.join(video.sharedRoot(), 'Download', 'SousticBot', 'screen.xml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, xml);
    console.log(`\nПолный список сохранён: Download/SousticBot/screen.xml`);
  } catch {
    /* без сохранения */
  }
}

main().catch((e) => {
  console.error(`Ошибка: ${e.message}`);
  process.exit(1);
});
