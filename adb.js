'use strict';
// Обёртка над adb: подключение к самому планшету через «Отладку по Wi-Fi»,
// нажатия, свайпы, кнопки и команды оболочки.
const { execFile } = require('child_process');

let serial = null;

function run(args, { timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('adb', args, { timeout, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve(stdout);
    });
  });
}

async function listDevices() {
  const out = await run(['devices']);
  return out
    .split('\n')
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p[0] && p[1] === 'device')
    .map((p) => p[0]);
}

async function tryConnect(target) {
  try {
    const out = await run(['connect', target], { timeout: 10000 });
    return /connected/i.test(out) && !/fail|unable|cannot/i.test(out);
  } catch {
    return false;
  }
}

// Находит устройство: из config.adbTarget, из уже подключённых или через mDNS
// (Android сам объявляет порт «Отладки по Wi-Fi» в локальной сети).
async function ensure(config = {}) {
  let devs = await listDevices();
  const target = (config.adbTarget || '').trim();

  if (target) {
    if (!devs.includes(target)) {
      await tryConnect(target);
      devs = await listDevices();
    }
    if (devs.includes(target)) {
      serial = target;
      return serial;
    }
  }

  if (serial && devs.includes(serial)) return serial;

  if (!devs.length) {
    try {
      const out = await run(['mdns', 'services'], { timeout: 8000 });
      const found = [...out.matchAll(/_adb-tls-connect\._tcp\.?\s+(\S+:\d+)/g)].map((m) => m[1]);
      for (const addr of found) {
        if (await tryConnect(addr)) break;
      }
    } catch {
      /* mDNS может быть недоступен — тогда нужен adb connect вручную */
    }
    devs = await listDevices();
  }

  if (!devs.length) {
    throw new Error(
      'Нет подключения ADB. Проверь, что включена «Отладка по Wi-Fi», и выполни:\n' +
        '  adb connect 127.0.0.1:ПОРТ   (порт — на экране «Отладка по Wi-Fi»)'
    );
  }
  serial = devs[0];
  return serial;
}

function reset() {
  serial = null;
}

function shell(cmd, opts) {
  if (!serial) throw new Error('ADB не подключён');
  return run(['-s', serial, 'shell', cmd], opts);
}

function execOut(cmd, opts) {
  if (!serial) throw new Error('ADB не подключён');
  return run(['-s', serial, 'exec-out', cmd], opts);
}

const KEY = { BACK: 4, HOME: 3, WAKEUP: 224, ENTER: 66 };

const tap = (x, y) => shell(`input tap ${Math.round(x)} ${Math.round(y)}`);
const longPress = (x, y, ms = 700) =>
  shell(`input swipe ${Math.round(x)} ${Math.round(y)} ${Math.round(x)} ${Math.round(y)} ${ms}`);
const swipe = (x1, y1, x2, y2, ms = 300) =>
  shell(`input swipe ${Math.round(x1)} ${Math.round(y1)} ${Math.round(x2)} ${Math.round(y2)} ${ms}`);
const key = (code) => shell(`input keyevent ${code}`);
const back = () => key(KEY.BACK);

async function isAwake() {
  try {
    const out = await shell('dumpsys power | grep -m1 mWakefulness=');
    return /Awake/i.test(out);
  } catch {
    return true;
  }
}

async function wake() {
  if (!(await isAwake())) {
    await key(KEY.WAKEUP);
    await new Promise((r) => setTimeout(r, 600));
    // Работает, только если на планшете нет PIN/графического ключа
    await shell('wm dismiss-keyguard').catch(() => {});
  }
}

async function keepScreenOn() {
  await shell('svc power stayon true').catch(() => {});
}

function launch(pkg) {
  return shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`).catch(() => {});
}

module.exports = {
  run,
  ensure,
  reset,
  shell,
  execOut,
  tap,
  longPress,
  swipe,
  key,
  back,
  wake,
  keepScreenOn,
  launch,
  KEY,
  get serial() {
    return serial;
  },
};
