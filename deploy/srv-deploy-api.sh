#!/bin/bash
set -e

# 同一时间只允许一个部署在跑。
# 两个部署并行过一次（2026-08-25）：A 把 .env 挪到 /tmp/api.env.keep，B 紧接着解包写进了
# 打包机上的开发 .env，A 先把 keep 用掉，B 就没得还原 —— 线上 .env 变成本地开发库的密码，
# 接口全线连不上数据库。并行部署本来就没有意义，直接拦掉。
BK=/opt/pms-backups/api
mkdir -p "$BK"
exec 9>/opt/pms-backups/pms-deploy-api.lock
if ! flock -n 9; then
  echo "另一个部署正在进行，先等它跑完再来" >&2
  exit 1
fi

# 传了包路径就部署那一个（回滚用）；不传才取 /tmp 里最新的。2026-09-06 回滚时才发现原来一直不看参数，把坏包又装了一遍
PKG=${1:-$(ls -t /opt/pms-backups/api/pms-api-*.tar.gz | head -1)}
if [ ! -f "$PKG" ]; then echo "包不存在：$PKG" >&2; exit 1; fi
echo "deploying: $PKG"

cd /opt/pms-repair/apps

# Only additive migrations packaged in this release: standard integrations and the
# access-card issue event table. Never run all pending TypeORM migrations or change
# historical business records.
migrate_standard_integrations() {
  if [ -f api/dist/production-receipt-host-migration.js ]; then
    (cd api && node dist/production-receipt-host-migration.js --apply)
  fi
  if [ -f api/dist/production-local-integration-migration.js ]; then
    (cd api && node dist/production-local-integration-migration.js --apply)
  fi
  if [ -f api/dist/production-baiwang-invoice-migration.js ]; then
    (cd api && node dist/production-baiwang-invoice-migration.js)
  fi
  if [ -f api/dist/production-access-card-events-migration.js ]; then
    (cd api && node dist/production-access-card-events-migration.js --apply)
  fi
}

# 快速包只包含新 dist 和运行元数据；依赖未变时保留服务器上的 node_modules，
# 避免每次发布重复上传约 87MB 的完整 API 包。快速包由 publish-production.ps1 生成，
# 依赖变化时仍会退回下面的完整包路径。
if tar -tzf "$PKG" 2>/dev/null | grep -qx 'api/.pms-fast-release'; then
  STAGE=$(mktemp -d /opt/pms-backups/api/pms-api-fast.XXXXXX)
  OLD_DIST="/opt/pms-backups/api/pms-api-dist.bak.$$"
  RESTORE_NEEDED=0
  cleanup_fast() {
    rm -rf "$STAGE"
    if [ "$RESTORE_NEEDED" = 1 ] && [ -d "$OLD_DIST" ]; then
      rm -rf api/dist
      mv "$OLD_DIST" api/dist
      pm2 reload pms-api --update-env >/dev/null 2>&1 || true
    fi
  }
  trap cleanup_fast EXIT
  tar -xzf "$PKG" -C "$STAGE"
  if [ ! -f "$STAGE/api/dist/main.js" ]; then
    echo "!! 快速包缺少 api/dist/main.js，已中止" >&2
    exit 1
  fi
  for required in "$STAGE/api/package.json" "$STAGE/api/ecosystem.config.cjs"; do
    if [ ! -f "$required" ]; then
      echo "!! 快速包缺少 $(basename "$required")，已中止" >&2
      exit 1
    fi
  done
  mv api/dist "$OLD_DIST"
  RESTORE_NEEDED=1
  mv "$STAGE/api/dist" api/dist
  cp "$STAGE/api/package.json" api/package.json
  cp "$STAGE/api/ecosystem.config.cjs" api/ecosystem.config.cjs
  migrate_standard_integrations
  pm2 reload pms-api --update-env
  wait_for_health() {
    local url="$1"
    local label="$2"
    for i in $(seq 1 120); do
      if curl -fsS "$url"; then
        echo
        return 0
      fi
      echo "waiting for $label ($i/120, 约 4 分钟)..." >&2
      sleep 2
    done
    echo "health check failed: $url" >&2
    return 1
  }
  echo "--- 快速 API 健康检查 ---"
  wait_for_health http://127.0.0.1:4000/api/v1/health "api"
  wait_for_health https://prsznh.cn/api/v1/health "domain"
  rm -rf "$OLD_DIST"
  RESTORE_NEEDED=0
  trap - EXIT
  echo "--- 清理旧临时包（各类型保留最近 2 份） ---"
  ls -t /opt/pms-backups/api/pms-api-*.tar.gz 2>/dev/null | tail -n +3 | xargs -r rm -f
  exit 0
fi

# 完整包先在隔离目录检查原生运行依赖；失败时不能动当前 API 或 .env。
FULL_PREFLIGHT=$(mktemp -d "$BK/pms-api-preflight.XXXXXX")
cleanup_full_preflight() {
  case "$FULL_PREFLIGHT" in
    "$BK"/pms-api-preflight.*) rm -rf -- "$FULL_PREFLIGHT" ;;
    *) echo 'invalid native preflight cleanup path' >&2; return 1 ;;
  esac
}
trap cleanup_full_preflight EXIT
tar -xzf "$PKG" -C "$FULL_PREFLIGHT"
[ -f "$FULL_PREFLIGHT/api/dist/main.js" ] || { echo 'full package missing dist/main.js' >&2; exit 1; }
[ ! -f "$FULL_PREFLIGHT/api/.env" ] || { echo 'full package contains forbidden .env' >&2; exit 1; }
node --check "$FULL_PREFLIGHT/api/dist/main.js"
node - "$FULL_PREFLIGHT/api" <<'NATIVE_PREFLIGHT'
const assert = require('node:assert/strict');
const path = require('node:path');
const api = process.argv[2];
const manifest = require(path.join(api, 'package.json'));
(async () => {
  if (!manifest.dependencies?.sharp) return;
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  const glibc = process.report.getReport().header.glibcVersionRuntime;
  assert.ok(glibc, 'production Sharp requires Linux x64 glibc');
  const sharp = require(path.join(api, 'node_modules/sharp'));
  const webp = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).webp().toBuffer();
  assert.equal(webp.toString('ascii', 0, 4), 'RIFF');
  assert.equal(webp.toString('ascii', 8, 12), 'WEBP');
  const decoded = await sharp(webp).metadata();
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 2);
  const pixels = await sharp(webp).raw().toBuffer({ resolveWithObject: true });
  assert.equal(pixels.info.width, 2);
  assert.equal(pixels.info.height, 2);
  assert.equal(pixels.data.length, 2 * 2 * pixels.info.channels);
  console.log(JSON.stringify({ nativePreflight: 'passed', node: process.version, platform: process.platform, arch: process.arch, glibc, sharp: sharp.versions.sharp, libvips: sharp.versions.vips, webpBytes: webp.length }));
})().catch(error => { console.error(error); process.exitCode = 1; });
NATIVE_PREFLIGHT
cleanup_full_preflight
trap - EXIT

# 1) 备份现有 .env（万一被踩）
[ -f api/.env ] && cp api/.env /opt/pms-backups/api/api.env.bak.$(date +%s)

# 2) 清旧产物（保留 .env，由解包后下一步处理）
#    keep 文件带上 pid：万一有人绕过锁并行跑，两边也不会抢同一个文件
KEEP=/opt/pms-backups/api/api.env.keep.$$
mv api/.env "$KEEP" 2>/dev/null || true
rm -rf api/dist api/src api/node_modules api/package.json api/nest-cli.json        api/tsconfig.json api/ecosystem.config.cjs        api/.env.example api/.env.production.example 2>/dev/null

# 3) 解包
tar -xzf "$PKG"
# 部署包里本来就不该带 .env（pack.ps1 会剔掉）。真带了就是打包机的开发配置，
# 留着会顶掉线上密码 —— 一律删，线上 .env 只认第 4 步还原回来的那份。
if [ -f api/.env ]; then
  echo "!! 部署包里带了 .env（打包机的开发配置），已丢弃" >&2
  rm -f api/.env
fi

# 4) 还原 .env
mv "$KEEP" api/.env 2>/dev/null || true

# 4.5) 还原结果自检：reload 之前就要发现「.env 没了 / 不是线上那份」，
#      否则 pm2 起来连不上库，日志里只剩一堆 password authentication failed。
if [ ! -f api/.env ] || ! grep -q '^NODE_ENV=production' api/.env; then
  echo "!! api/.env 缺失或不是线上配置，已中止（没有 reload pm2）" >&2
  echo "   最近的备份：$(ls -t /opt/pms-backups/api/api.env.bak.* 2>/dev/null | head -3 | tr '
' ' ')" >&2
  echo "   恢复：cp <备份> /opt/pms-repair/apps/api/.env && pm2 reload pms-api --update-env" >&2
  exit 1
fi

echo "--- api/ 目录 ---"
ls api/ | head -20

# 5) reload pm2（--update-env 确保 .env 变更生效）
migrate_standard_integrations
echo "--- pm2 reload ---"
pm2 reload pms-api --update-env

echo "--- pm2 status ---"
pm2 status

wait_for_health() {
  local url="$1"
  local label="$2"
  for i in $(seq 1 120); do
    if curl -fsS "$url"; then
      echo
      return 0
    fi
    echo "waiting for $label ($i/120, 约 4 分钟)..." >&2
    sleep 2
  done
  echo "health check failed: $url" >&2
  return 1
}

echo "--- 直连 4000 健康检查 ---"
wait_for_health http://127.0.0.1:4000/api/v1/health "api"
echo "--- 域名入口健康检查 ---"
wait_for_health https://prsznh.cn/api/v1/health "domain"

echo "--- 清理旧临时包（各类型保留最近 2 份） ---"
ls -t /opt/pms-backups/api/pms-api-*.tar.gz 2>/dev/null | tail -n +3 | xargs -r rm -f
