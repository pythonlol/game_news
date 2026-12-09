#!/bin/bash
# 更新 /opt/game-news/ 的 index.html / feed.xml。
#
# 2026-12-09 新增「服务器本地直接抓取」优先模式:
#   实测 GitHub 定时任务延迟不可预测(42 分钟到 15 小时不等), 即使 CI 已提到每 15 分钟,
#   排队仍会让数据滞后数小时。服务器本地跑 fetch_news.js 只需数十秒, 完全绕开排队。
#   条件不足(缺 node/源文件/密钥)或本地抓取失败时, 自动回退到原有的 GitHub 拉取模式。
#
# 本地模式前置条件:
#   1. $SRC_DIR(默认 /opt/game-news-src) 下有 fetch_news.js 与 template.html
#   2. node 在 PATH 中
#   3. DASHSCOPE_API_KEY 已在环境变量, 或写在 $SRC_DIR/.env(权限建议 600)
#   .cache/ 会被脚本写入并跨次保留, 用于 ETag 条件请求与失败兜底。
set -u

# cron 的默认 PATH 只有 /usr/bin:/bin, 不含 /usr/local/bin, 会导致找不到 node
# 而误判「本地抓取条件不足」并回退到拉取模式(2026-12-09 实测)。这里显式补上。
export PATH="$PATH:/usr/local/bin:/usr/bin:/bin"

DEST_DIR=/opt/game-news
SRC_DIR=${GAME_NEWS_SRC:-/opt/game-news-src}
LOG=$DEST_DIR/update.log
RAW_BASE="https://raw.githubusercontent.com/pythonlol/game_news/main"

# 高频运行(每 15 分钟)下日志约 200KB/天, 超过 5MB 轮转一次, 只保留最近一份
if [ -f "$LOG" ] && [ "$(stat -c%s "$LOG" 2>/dev/null || echo 0)" -gt 5242880 ]; then
  mv "$LOG" "$LOG.1"
fi
# 直连失败时依次尝试加速代理
PROXIES=(
  ""
  "https://ghproxy.net/"
  "https://ghfast.top/"
)

# 密钥: 优先环境变量, 其次 $SRC_DIR/.env
if [ -z "${DASHSCOPE_API_KEY:-}" ] && [ -f "$SRC_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$SRC_DIR/.env"
  set +a
fi

# fetch_one <文件名> <内容校验串>; 成功返回 0
fetch_one() {
  local file="$1" marker="$2" tmp url
  tmp=$(mktemp)
  for p in "${PROXIES[@]}"; do
    url="$p$RAW_BASE/$file"
    if curl -fsL -m 30 "$url" -o "$tmp" && grep -q "$marker" "$tmp"; then
      mv "$tmp" "$DEST_DIR/$file"
      chmod 644 "$DEST_DIR/$file" # mktemp 文件默认 600, 不放开 nginx 读不到会 403
      echo "$(date -Is) $file 更新成功 (来源: $url)" >> "$LOG"
      return 0
    fi
  done
  rm -f "$tmp"
  return 1
}

# ---------- 优先: 服务器本地直接抓取 ----------
if [ -f "$SRC_DIR/fetch_news.js" ] && [ -f "$SRC_DIR/template.html" ] \
   && command -v node >/dev/null 2>&1 && [ -n "${DASHSCOPE_API_KEY:-}" ]; then
  echo "$(date -Is) 尝试本地直接抓取 (源目录 $SRC_DIR)" >> "$LOG"
  if (cd "$SRC_DIR" && node fetch_news.js) >> "$LOG" 2>&1 \
     && [ -f "$SRC_DIR/index.html" ] && grep -q "每日游戏资讯" "$SRC_DIR/index.html"; then
    cp "$SRC_DIR/index.html" "$DEST_DIR/index.html"
    chmod 644 "$DEST_DIR/index.html"
    if [ -f "$SRC_DIR/feed.xml" ]; then
      cp "$SRC_DIR/feed.xml" "$DEST_DIR/feed.xml"
      chmod 644 "$DEST_DIR/feed.xml"
    fi
    echo "$(date -Is) 本地抓取成功, 已部署到 $DEST_DIR" >> "$LOG"
    exit 0
  fi
  echo "$(date -Is) 本地抓取失败, 回退拉取 GitHub 产物" >> "$LOG"
else
  echo "$(date -Is) 本地抓取条件不足(缺 node/源文件/密钥), 使用 GitHub 拉取模式" >> "$LOG"
fi

# ---------- 回退: 从 GitHub 拉取 CI 产物 ----------
rc=0
if ! fetch_one "index.html" "每日游戏资讯"; then
  echo "$(date -Is) index.html 更新失败: 所有源均不可用" >> "$LOG"
  rc=1
fi
if ! fetch_one "feed.xml" "<rss"; then
  echo "$(date -Is) feed.xml 更新失败: 所有源均不可用(不影响页面)" >> "$LOG"
fi
exit $rc
