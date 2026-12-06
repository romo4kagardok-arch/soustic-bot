'use strict';
// Чтение экрана: Android отдаёт дерево всех элементов (тексты, подписи кнопок,
// координаты). Это точнее распознавания скриншотов.
const adb = require('./adb');

function decode(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parse(xml) {
  const root = { text: '', desc: '', id: '', cls: '', pkg: '', children: [], parent: null };
  const stack = [root];
  const all = [];
  const re = /<node\b([^>]*?)(\/?)>|<\/node>/g;
  let m;
  while ((m = re.exec(xml))) {
    if (m[0] === '</node>') {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs = {};
    const ar = /([\w:-]+)="([^"]*)"/g;
    let a;
    while ((a = ar.exec(m[1]))) attrs[a[1]] = decode(a[2]);
    const b = (attrs.bounds || '').match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/) || [0, 0, 0, 0, 0];
    const node = {
      text: attrs.text || '',
      desc: attrs['content-desc'] || '',
      id: attrs['resource-id'] || '',
      cls: attrs.class || '',
      pkg: attrs.package || '',
      clickable: attrs.clickable === 'true',
      x1: +b[1],
      y1: +b[2],
      x2: +b[3],
      y2: +b[4],
      parent: stack[stack.length - 1],
      children: [],
    };
    node.parent.children.push(node);
    all.push(node);
    if (!m[2]) stack.push(node);
  }
  let W = 0;
  let H = 0;
  for (const n of all) {
    W = Math.max(W, n.x2);
    H = Math.max(H, n.y2);
  }
  const pkgCount = {};
  for (const n of all) if (n.pkg) pkgCount[n.pkg] = (pkgCount[n.pkg] || 0) + 1;
  const pkg = Object.entries(pkgCount).sort((p, q) => q[1] - p[1])[0]?.[0] || '';
  return { root, all, W, H, pkg };
}

function extractXml(out) {
  const s = out.indexOf('<hierarchy');
  const e = out.lastIndexOf('</hierarchy>');
  if (s < 0 || e < 0) return null;
  return out.slice(s, e + '</hierarchy>'.length);
}

async function dumpXml() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const out = await adb.execOut('uiautomator dump /dev/tty', { timeout: 20000 });
      const xml = extractXml(out);
      if (xml) return xml;
    } catch {
      /* попробуем через файл */
    }
    try {
      const out = await adb.shell(
        'uiautomator dump /sdcard/window_dump.xml >/dev/null 2>&1; cat /sdcard/window_dump.xml',
        { timeout: 20000 }
      );
      const xml = extractXml(out);
      if (xml) return xml;
    } catch {
      /* экран мог анимироваться — повторим */
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error('Не удалось прочитать экран (uiautomator dump)');
}

async function dump() {
  return parse(await dumpXml());
}

const lower = (s) => (s || '').toLowerCase();
const shortId = (n) => n.id.split('/').pop();
const label = (n) => `${n.text} ${n.desc}`.trim();
const cx = (n) => (n.x1 + n.x2) / 2;
const cy = (n) => (n.y1 + n.y2) / 2;
const visible = (n) => n.x2 - n.x1 > 3 && n.y2 - n.y1 > 3;

// Селектор: { labels: [...] } — текст или подпись содержит одно из слов,
// { exact: [...] } — точное совпадение, { idContains: "..." }, { cls: "..." },
// { region: [от, до] } — доля высоты экрана, где искать (0 — верх, 1 — низ).
function matches(n, sel, screen) {
  if (!visible(n)) return false;
  if (sel.pkg && n.pkg !== sel.pkg) return false;
  if (sel.region) {
    const y = cy(n) / (screen.H || 1);
    if (y < sel.region[0] || y > sel.region[1]) return false;
  }
  if (sel.cls && !n.cls.includes(sel.cls)) return false;
  if (sel.clickable) {
    // сама кнопка или её «обёртка» до 6 уровней выше должна нажиматься
    let c = n;
    let ok = false;
    for (let i = 0; i < 7 && c; i++, c = c.parent) if (c.clickable) ok = true;
    if (!ok) return false;
  }
  let ok = !(sel.labels || sel.exact || sel.idContains);
  if (sel.idContains && lower(shortId(n)).includes(lower(sel.idContains))) ok = true;
  if (sel.labels) {
    const l = lower(label(n));
    if (l && sel.labels.some((w) => l.includes(lower(w)))) ok = true;
  }
  if (sel.exact) {
    // «ГОТОВО», «Готово», «Готово.» и « готово » — одно и то же
    const norm = (x) => lower(x).replace(/[^a-zа-яё0-9 ]/gi, '').replace(/\s+/g, ' ').trim();
    const t = norm(n.text);
    const d = norm(n.desc);
    if (sel.exact.some((w) => norm(w) === t || norm(w) === d)) ok = true;
  }
  if (ok && sel.maxLen && label(n).length > sel.maxLen) ok = false;
  if (ok && sel.notLabels) {
    const l = lower(`${label(n)} ${shortId(n)}`);
    if (sel.notLabels.some((w) => l.includes(lower(w)))) ok = false;
  }
  return ok;
}

function findAll(screen, sel) {
  return screen.all.filter((n) => matches(n, sel, screen));
}

function find(screen, spec) {
  const sels = spec.any || [spec];
  for (const sel of sels) {
    const hits = findAll(screen, sel);
    if (hits.length) {
      if (sel.pick === 'last') return hits[hits.length - 1];
      if (sel.pick === 'bottom') return hits.reduce((p, q) => (cy(q) > cy(p) ? q : p));
      return hits[0];
    }
  }
  return null;
}

async function waitFor(spec, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  let screen = null;
  while (Date.now() < end) {
    screen = await dump();
    const n = find(screen, spec);
    if (n) return { node: n, screen };
    await new Promise((r) => setTimeout(r, 500));
  }
  return { node: null, screen };
}

function descendants(n, out = []) {
  for (const c of n.children) {
    out.push(c);
    descendants(c, out);
  }
  return out;
}

module.exports = { parse, dump, dumpXml, find, findAll, waitFor, matches, descendants, label, shortId, cx, cy, visible };
