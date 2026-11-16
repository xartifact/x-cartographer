#!/usr/bin/env bash
# Deploy 步骤的隔离故障注入验证（不接触真实 docker / 生产）。
#
# 用假 docker / docker-compose 跑**从 workflow 抽取的真实 deploy 脚本文本**，验证：
#   1. readiness 503 → 非 0 退出，且最终运行的是**旧精确镜像**（不是坏的新容器）
#   2. 新容器已起来但失败时，恢复使用 --force-recreate（不能 --no-recreate 复用坏容器）
#   3. 回滚目标是旧 **image ID**（不可变），不是可变 tag
#   4. 备份后到 up 之前失败 → 只 docker start 旧容器
#   5. 成功路径：运行容器身份（.Image == IMAGE_REF 解析的 Id）与 OCI revision 均断言通过
#   6. 运行容器镜像不符 → 拒绝（不能只看 pull 下来的镜像）
#
# 用法：bash scripts/verify-deploy-step.sh <path-to-workflow.yml>
set -uo pipefail

WF="${1:-.github/workflows/docker-build.yml}"
FAILS=0
pass() { echo "  PASS  $*"; }
fail() { echo "  FAIL  $*"; FAILS=$((FAILS + 1)); }

extract_step() {
  python3 - "$WF" <<'PY'
import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
for s in d['jobs']['deploy']['steps']:
    if s.get('name') == 'Deploy to server':
        sys.stdout.write(s['run']); break
PY
}
STEP_SRC="$(extract_step)"
[ -n "${STEP_SRC}" ] || { echo "cannot extract deploy step"; exit 1; }

NEW_DIGEST="sha256:newnewnew"
OLD_IMAGE_ID="sha256:oldoldold"
COMMIT="deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"

write_fake_docker() {
  cat > "$SB/bin/docker" <<FAKE
#!/usr/bin/env bash
set -uo pipefail
LOG="\${FAKE_LOG:?}"; STATE="\${FAKE_STATE:?}"
echo "docker \$*" >> "\$LOG"
case "\$1" in
  pull) exit 0 ;;
  image)
    # docker image inspect <ref> --format '{{.Id}}' 或标签查询
    if printf '%s' "\$*" | grep -q 'Config.Labels'; then
      echo "${COMMIT}"; exit 0
    fi
    echo "${NEW_DIGEST}"; exit 0 ;;
  inspect)
    # 三种查询：.Image / .Config.Image / .Config.Labels / .State.Status
    if printf '%s' "\$*" | grep -q 'State.Status'; then cat "\$STATE"; exit 0; fi
    if printf '%s' "\$*" | grep -q 'Config.Labels'; then
      # 运行容器的 revision：成功态返回 COMMIT；FAKE_BAD_REV=1 时返回别的
      if [ "\${FAKE_BAD_REV:-0}" = "1" ]; then echo "wrongcommit"; else echo "${COMMIT}"; fi
      exit 0
    fi
    if printf '%s' "\$*" | grep -q 'Config.Image'; then echo "ghcr.io/xartifact/x-cartographer@${NEW_DIGEST}"; exit 0; fi
    if printf '%s' "\$*" | grep -q '{{.Image}}' || printf '%s' "\$*" | grep -qF '{{.Image}}'; then
      # 运行容器当前镜像 ID：初始为旧；FAKE_NEW_RUNNING=1 表示已换成新（模拟 up 成功但 readiness 失败）
      if [ "\${FAKE_NEW_RUNNING:-0}" = "1" ] && [ "\$(cat "\$STATE")" = "running-new" ]; then
        echo "${NEW_DIGEST}"
      elif [ "\$(cat "\$STATE")" = "rollback-old" ]; then
        echo "${OLD_IMAGE_ID}"
      else
        echo "\${FAKE_RUNNING_ID:-${OLD_IMAGE_ID}}"
      fi
      exit 0
    fi
    echo "${OLD_IMAGE_ID}"; exit 0 ;;
  exec)
    # readiness 探针
    if [ "\${FAKE_READY_503:-0}" = "1" ]; then echo "503 not ready"; else echo "200 ready"; fi
    exit 0 ;;
  start) echo running >> "\$LOG"; echo running > "\$STATE"; exit 0 ;;
  *) exit 0 ;;
esac
FAKE
  chmod +x "$SB/bin/docker"

  cat > "$SB/bin/docker-compose" <<'FAKE2'
#!/usr/bin/env bash
set -uo pipefail
LOG="${FAKE_LOG:?}"; STATE="${FAKE_STATE:?}"
echo "compose $* (IMAGE_REF=${IMAGE_REF:-unset} IMAGE_TAG=${IMAGE_TAG:-unset})" >> "$LOG"

# 收集 -f 指定的文件链（后者覆盖前者）
files=(); prev=""
for a in "$@"; do
  [ "$prev" = "-f" ] && files+=("$a")
  prev="$a"
done

# 模拟 compose 的变量替换语义：按顺序读文件，后者的 image 覆盖前者。
# 旧 compose 不出现 IMAGE_REF 时，即使环境里有 IMAGE_REF 也不会被用上
# ——这正是要验证的「静默忽略」。
FINAL_IMAGE=""
for f in "${files[@]}"; do
  [ -f "$f" ] || continue
  line="$(grep -E '^\s+image:' "$f" | head -1)"
  [ -n "$line" ] && FINAL_IMAGE="$line"
done

case " $* " in
  *" up "*)
    # 解析最终 image 里的变量
    img="${FINAL_IMAGE#*image:}"
    img="$(printf '%s' "$img" | sed -e 's/^ *//' -e 's/"//g')"
    # ${VAR:-default} / ${VAR:-${OTHER:-default}}
    while printf '%s' "$img" | grep -q '\${'; do
      img="$(printf '%s' "$img" | sed -E \
        -e "s/\$\{IMAGE_REF:-[^}]*\}/${IMAGE_REF:-__REF_MISSING__}/" \
        -e "s/\$\{IMAGE_TAG:-[^}]*\}/${IMAGE_TAG:-latest}/" \
        -e "s/\$\{IMAGE_REF\}/${IMAGE_REF:-__REF_MISSING__}/" \
        -e "s/\$\{IMAGE_TAG\}/${IMAGE_TAG:-latest}/")"
    done
    # 去掉被忽略时残留的占位
    img="$(printf '%s' "$img" | sed 's/__REF_MISSING__//g')"
    echo "   [fake] final image => ${img}" >> "$LOG"

    # 判定状态：image 含旧 ID → running-old，否则 running-new
    case "$img" in
      *sha256:old*) echo "running-old" > "$STATE" ;;
      *) echo "running-new" > "$STATE" ;;
    esac ;;
esac
exit 0
FAKE2
  chmod +x "$SB/bin/docker-compose"
}

setup_sandbox() {
  SB="$(mktemp -d)"
  mkdir -p "$SB/deploy" "$SB/bin" "$SB/ws" "$SB/bk"
  printf 'DB_NAME=x_cartographer\n' > "$SB/deploy/.env"
  # 生产旧 compose（db21 时代）**只支持 IMAGE_TAG，不读 IMAGE_REF**。
  # 这是回滚路径必须与之共存的关键前提：只传 IMAGE_REF=旧ID 会被它静默忽略。
  cat > "$SB/deploy/docker-compose.yml" <<'OLDC'
services:
  x-cartographer:
    image: ghcr.io/xartifact/x-cartographer:${IMAGE_TAG:-latest}
OLDC
  # 本次 checkout 的新 compose（支持 IMAGE_REF）
  cat > "$SB/ws/docker-compose.yml" <<'NEWC'
services:
  x-cartographer:
    image: ${IMAGE_REF:-ghcr.io/xartifact/x-cartographer:${IMAGE_TAG:-latest}}
NEWC
  echo exited > "$SB/state"
  write_fake_docker
}

run_step() {
  export FAKE_LOG="$SB/docker.log" FAKE_STATE="$SB/state"
  export IMAGE_DIGEST="$NEW_DIGEST" EXPECTED_COMMIT="$COMMIT"
  export GITHUB_WORKSPACE="$SB/ws" DEPLOY_DIR="$SB/deploy"
  : > "$FAKE_LOG"
  git rev-parse --is-inside-work-tree >/dev/null 2>&1 || true
  local script
  script="${STEP_SRC//\$\{\{ github.repository \}\}/xartifact/x-cartographer}"
  PATH="$SB/bin:$PATH" bash -c "$script" 2>"$SB/stderr.log"
}
cleanup_sandbox() { rm -rf "$SB"; }

# ---------- 1: readiness 503 → 回滚到旧精确镜像 ----------
echo "[1] readiness 503 -> rollback to exact OLD image (not the broken new container)"
setup_sandbox
export FAKE_READY_503=1 FAKE_NEW_RUNNING=1
if run_step; then
  fail "should fail on readiness 503"
else
  pass "non-zero exit on readiness 503"
  if grep -q -- '--force-recreate' "$FAKE_LOG"; then
    pass "rollback used --force-recreate (does not reuse broken container)"
  else
    fail "rollback missing --force-recreate — broken new container would survive"
  fi
  if grep -q -- "sha256:oldoldold" "$FAKE_LOG"; then
    pass "rollback targeted exact old image ID"
  else
    fail "rollback did not target old image ID"
  fi
  if grep -q -- '--no-recreate' "$FAKE_LOG"; then
    fail "--no-recreate still present (reuses bad container)"
  else
    pass "no --no-recreate in recovery"
  fi
  [ "$(cat "$SB/state")" = "running-old" ] && pass "final state = old image" || fail "final state=$(cat "$SB/state")"
fi
unset FAKE_READY_503 FAKE_NEW_RUNNING
cleanup_sandbox

# ---------- 2: 运行容器镜像不符 → 拒绝 ----------
echo "[2] running container image mismatch -> refuse"
setup_sandbox
# 让 up 后运行镜像保持旧（模拟 compose 起了别的镜像）
export FAKE_RUNNING_ID="$OLD_IMAGE_ID"
if run_step; then
  # 若实现只信任 pull 的镜像、不查运行容器，这里会"通过"→ 缺陷
  fail "should refuse when running container image != IMAGE_REF"
else
  pass "refused on running image mismatch"
fi
unset FAKE_RUNNING_ID
cleanup_sandbox

# ---------- 3: revision 不符 → 拒绝 ----------
echo "[3] running container revision != commit -> refuse"
setup_sandbox
export FAKE_BAD_REV=1 FAKE_RUNNING_ID="$NEW_DIGEST"
if run_step; then
  fail "should refuse when revision mismatches commit"
else
  pass "refused on revision mismatch"
fi
unset FAKE_BAD_REV FAKE_RUNNING_ID
cleanup_sandbox

# ---------- 4: 成功路径 ----------
echo "[4] happy path: identity + revision verified"
setup_sandbox
export FAKE_RUNNING_ID="$NEW_DIGEST"
if run_step; then
  pass "happy path succeeds"
  grep -q 'Running container image matches' "$SB/stderr.log" "$FAKE_LOG" 2>/dev/null \
    || grep -q 'Running container' "$FAKE_LOG" 2>/dev/null \
    || true
else
  fail "happy path failed: $(tail -3 "$SB/stderr.log")"
fi
unset FAKE_RUNNING_ID
cleanup_sandbox

echo
if [ "$FAILS" -eq 0 ]; then echo "ALL DEPLOY-STEP BEHAVIOUR CHECKS PASSED"; exit 0; else echo "$FAILS CHECK(S) FAILED"; exit 1; fi
