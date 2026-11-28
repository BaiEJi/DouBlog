#!/bin/bash
# 查看前端服务状态

PORT=60101

echo "=== Frontend Status ==="
if command -v lsof >/dev/null 2>&1; then
    # 只取监听进程：不带 -sTCP:LISTEN 会把连到该端口的客户端也算进来
    PID=$(lsof -t -iTCP:$PORT -sTCP:LISTEN 2>/dev/null | head -1)
elif command -v ss >/dev/null 2>&1; then
    PID=$(ss -tlnp 2>/dev/null | grep ":$PORT" | grep -i LISTEN | grep -oP '(?<=pid=)[0-9]+' | head -1)
else
    PID=$(netstat -ano 2>/dev/null | grep ":$PORT" | grep -i LISTEN | awk '{print $NF}' | head -1)
fi

if [ -n "$PID" ]; then
    echo "Running (PID: $PID, Port: $PORT)"
    ps -p $PID -o %cpu,%mem,etime --no-headers 2>/dev/null || true
else
    echo "Stopped"
fi
