#!/usr/bin/env bash
#
# service.sh - управление сервером оверлея OBS YM Playing.
#
# Проект рассчитан на Windows (SMTC + PowerShell), поэтому скрипт работает
# как обёртка: из Git Bash или WSL он вызывает scripts/*.ps1 и установщик
# scripts/install-obs.js.
#
# Запуск:
#   bash service.sh            # меню
#   bash service.sh start      # запустить сервер
#   bash service.sh stop       # остановить сервер
#   bash service.sh install    # установка в OBS
#   bash service.sh status     # состояние сервера

set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# --- платформа ---

if ! command -v powershell.exe >/dev/null 2>&1; then
  echo "Ошибка: не найден powershell.exe." >&2
  echo "service.sh запускается из Git Bash или WSL с включённым interop Windows." >&2
  exit 1
fi

# Git Bash понимает пути /c/..., PowerShell - C:\..., WSL - /mnt/c/...
to_win_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$1"
  elif command -v wslpath >/dev/null 2>&1; then
    wslpath -w "$1"
  else
    printf '%s' "$1"
  fi
}

# [Console]::OutputEncoding нужен, чтобы кириллица из PowerShell не ломалась
# при перенаправлении вывода в bash.
run_ps_script() {
  local name="$1"
  local file="$ROOT/scripts/$name"
  if [ ! -f "$file" ]; then
    echo "Ошибка: не найден $file" >&2
    return 1
  fi
  powershell.exe -NoProfile -ExecutionPolicy Bypass \
    -Command "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; & '$(to_win_path "$file")'"
}

# --- состояние ---

config_port() {
  local port=""
  if [ -f "$ROOT/config.json" ]; then
    port="$(sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$ROOT/config.json" | head -n 1)"
  fi
  printf '%s' "${port:-3000}"
}

server_status() {
  local port
  port="$(config_port)"

  if command -v curl >/dev/null 2>&1; then
    local body
    body="$(curl -fsS --max-time 2 "http://127.0.0.1:$port/health" 2>/dev/null || true)"
    if printf '%s' "$body" | grep -q '"service":"obs-ym-playing"'; then
      echo "запущен (http://127.0.0.1:$port)"
      return
    fi
    if [ -n "$body" ]; then
      echo "порт $port занят другим приложением"
      return
    fi
    echo "остановлен"
    return
  fi

  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    echo "порт $port слушается (curl не найден, сервер не проверен)"
  else
    echo "остановлен"
  fi
}

# --- действия ---

action_start() {
  echo "Запуск сервера..."
  run_ps_script start-server.ps1
}

action_stop() {
  echo "Остановка сервера..."
  run_ps_script stop-server.ps1
}

action_install() {
  local script="$ROOT/scripts/install-obs.js"
  if [ ! -f "$script" ]; then
    echo "Ошибка: не найден $script" >&2
    return 1
  fi

  echo "Установка в OBS. Перед этим закройте OBS: при выходе он перезаписывает конфиги."
  echo

  if command -v node >/dev/null 2>&1; then
    node "$script"
  elif command -v node.exe >/dev/null 2>&1; then
    node.exe "$(to_win_path "$script")"
  else
    echo "Ошибка: Node.js не найден в PATH. Установите Node.js LTS: https://nodejs.org/" >&2
    return 1
  fi
}

usage() {
  cat <<EOF
OBS YM Playing - управление сервером оверлея.

Использование:
  bash service.sh            меню
  bash service.sh start      запустить сервер
  bash service.sh stop       остановить сервер
  bash service.sh install    установить скрипт и панель в OBS
  bash service.sh status     показать состояние сервера
EOF
}

# --- меню ---

menu() {
  local choice
  while true; do
    echo
    echo "OBS YM Playing - сервер оверлея"
    echo "Состояние: $(server_status)"
    echo
    echo "  1) Запустить сервер"
    echo "  2) Остановить сервер"
    echo "  3) Установить в OBS"
    echo "  0) Выход"
    echo
    printf 'Выбор: '
    if ! read -r choice; then
      echo
      return 0
    fi

    case "$choice" in
      1) action_start ;;
      2) action_stop ;;
      3) action_install ;;
      0|q|Q) return 0 ;;
      '') ;;
      *) echo "Неизвестный пункт: $choice" ;;
    esac
  done
}

case "${1:-}" in
  start)   action_start; exit $? ;;
  stop)    action_stop; exit $? ;;
  install) action_install; exit $? ;;
  status)  server_status; exit 0 ;;
  ''|menu) menu ;;
  -h|--help|help) usage ;;
  *) echo "Неизвестная команда: $1" >&2; echo; usage; exit 2 ;;
esac
