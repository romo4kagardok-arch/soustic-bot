#!/data/data/com.termux/files/usr/bin/bash
# Установка всего нужного для Soustic-бота в Termux
set -e
echo "== Обновляю Termux =="
pkg update -y
yes | pkg upgrade -y
echo "== Ставлю Node.js, ffmpeg, adb и редактор nano =="
pkg install -y nodejs-lts ffmpeg android-tools git nano
if [ ! -d "$HOME/storage/shared" ]; then
  echo "== Сейчас Android спросит доступ к файлам — нажми «Разрешить» =="
  termux-setup-storage
  sleep 3
fi
echo
echo "Готово! Дальше подключи adb (шаг 4 в README) и запусти: node bot.js"
