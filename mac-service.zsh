#!/bin/zsh
cd -- "${0:A:h}" || exit 1
port=8787

# Match the listener to this copy's database, including servers started manually.
service_pid() {
  [[ -f data/instance.lock ]] || return 1
  local listeners
  listeners=$(/usr/sbin/lsof -nP -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null) || return 1
  /usr/sbin/lsof -t -a -p "${listeners//$'\n'/,}" -- data/instance.lock 2>/dev/null
}

case "$1" in
  start)
    if ! service_pid >/dev/null; then
      command -v python3 >/dev/null || { print -u2 '启动失败，请先安装 Python 3。'; exit 1; }
      umask 077
      mkdir -p data || exit 1
      /usr/bin/nohup python3 "$PWD/server.py" --port "$port" </dev/null >>data/server.log 2>&1 &!
    fi
    for attempt in {1..30}; do
      if /usr/bin/curl --noproxy '*' -fs --max-time 1 "http://127.0.0.1:$port/api/status" >/dev/null && service_pid >/dev/null; then
        print "互传服务已在后台运行：http://localhost:$port"
        /usr/bin/open "http://localhost:$port"
        exit $?
      fi
      sleep 0.2
    done
    print -u2 "启动失败，请检查端口 $port 和日志 $PWD/data/server.log。"
    exit 1
    ;;
  stop)
    pid=$(service_pid) || { print '互传服务已关闭。'; exit 0; }
    [[ "$pid" == <-> ]] || { print -u2 '无法确定互传服务进程。'; exit 1; }
    kill -TERM "$pid" || { [[ "$(service_pid)" != "$pid" ]] && exit 0; exit 1; }
    for attempt in {1..25}; do
      if [[ "$(service_pid)" != "$pid" ]]; then
        print '互传服务已关闭。'
        exit 0
      fi
      sleep 0.2
    done
    print -u2 '互传服务仍在运行，请重试。'
    exit 1
    ;;
  *) exit 2 ;;
esac
