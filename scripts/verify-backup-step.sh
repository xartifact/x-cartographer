#!/usr/bin/env bash
# 备份步骤的隔离行为验证（不接触真实 docker / 生产）。
#
# 用「假 docker」在临时目录里跑**从 workflow 抽取的真实步骤文本**，验证：
#   1. dbname/role 从容器 Config.Env 取（.env 里没有 DATABASE_URL 也能工作）
#   2. pg_dump 走容器内 socket（-U/-d），argv 里不出现含密码的连接串
#   3. dump 失败 → 非 0 退出 **且** 旧容器被拉回运行（trap 生效）
#   4. 恢复演练不满足 stories==stories_with_activity → 拒绝继续
#   5. TOC 缺 products 表 → 拒绝
#   6. dbname 非预期 → 立即中止且**不停容器**
#
# 用法：bash scripts/verify-backup-step.sh <path-to-workflow.yml>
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
    if s.get('name') == 'Pre-cutover consistency backup':
        sys.stdout.write(s['run']); break
PY
}
STEP_SRC="$(extract_step)"
[ -n "${STEP_SRC}" ] || { echo "cannot extract step"; exit 1; }

# 假 docker：inspect(Config.Env) / stop / start / exec(pg_dump|pg_restore|psql)
write_fake_docker() {
  local env_body="$1"
  cat > "$SB/bin/docker" <<FAKE
#!/usr/bin/env bash
set -uo pipefail
LOG="\${FAKE_LOG:?}"; STATE="\${FAKE_STATE:?}"
echo "docker \$*" >> "\$LOG"
case "\$1" in
  inspect)
    if printf '%s' "\$*" | grep -q 'Config.Env'; then
${env_body}
      exit 0
    fi
    if printf '%s' "\$*" | grep -q 'State.Status'; then
      cat "\$STATE" 2>/dev/null || echo running
      exit 0
    fi
    echo "img"; exit 0 ;;
  stop)  echo exited > "\$STATE"; exit 0 ;;
  compose) echo running > "\$STATE"; exit 0 ;;
  start) echo running > "\$STATE"; exit 0 ;;
  exec)
    shift
    while [ \$# -gt 0 ]; do
      case "\$1" in
        -i) shift ;;
        -e) shift 2 ;;
        *) break ;;
      esac
    done
    cmd="\${2:-}"
    case "\$cmd" in
      pg_dump)
        [ "\${FAKE_DUMP_FAIL:-0}" = "1" ] && { echo "pg_dump: connection failed" >&2; exit 2; }
        printf 'FAKECUSTOMFORMAT\\n'; exit 0 ;;
      pg_restore)
        if printf '%s' "\$*" | grep -q -- ' -l'; then
          [ "\${FAKE_TOC_FAIL:-0}" = "1" ] && exit 3
          echo "; Archive created at fake"
          if [ "\${FAKE_NO_PRODUCTS:-0}" = "1" ]; then
            echo "1; 0 0 TABLE DATA public other owner"
          else
            echo "1; 0 0 TABLE DATA public products owner"
            echo "2; 0 0 TABLE DATA public dev_tasks owner"
          fi
          exit 0
        fi
        [ "\${FAKE_RESTORE_FAIL:-0}" = "1" ] && { echo "pg_restore: error" >&2; exit 1; }
        exit 0 ;;
      psql)
        if printf '%s' "\$*" | grep -q 'select'; then
          if [ "\${FAKE_ORPHANS:-0}" = "1" ]; then echo "27/457/400/1307"; else echo "27/457/457/1307"; fi
          exit 0
        fi
        exit 0 ;;
      sh|/bin/sh)
        # 变异体：`sh -c 'pg_dump ...'` —— 让 dump 有内容，凭据问题才成为唯一失败原因
        printf 'FAKECUSTOMFORMAT\n'; exit 0 ;;
      *) exit 0 ;;
    esac ;;
  *) exit 0 ;;
esac
FAKE
  chmod +x "$SB/bin/docker"

  cat > "$SB/bin/docker-compose" <<'FAKE2'
#!/usr/bin/env bash
echo "compose $*" >> "${FAKE_LOG:?}"
echo running > "${FAKE_STATE:?}"; exit 0
FAKE2
  chmod +x "$SB/bin/docker-compose"
}

DEFAULT_ENV='      echo "NODE_ENV=production"; echo "DB_NAME=x_cartographer"
      echo "DB_USER=example"; echo "DB_PASSWORD=secret-should-never-appear"
      echo "DATABASE_URL=postgresql://example:secret-should-never-appear@db:5432/x_cartographer"'

setup_sandbox() {
  SB="$(mktemp -d)"
  mkdir -p "$SB/deploy" "$SB/bin" "$SB/bk"
  printf 'DB_HOST=db\nDB_USER=example\nDB_PASSWORD=p\nDB_NAME=x_cartographer\n' > "$SB/deploy/.env"
  write_fake_docker "${1:-$DEFAULT_ENV}"
}

run_step() {
  export FAKE_LOG="$SB/docker.log" FAKE_STATE="$SB/state"
  : > "$FAKE_LOG"; echo running > "$FAKE_STATE"
  PATH="$SB/bin:$PATH" DEPLOY_DIR="$SB/deploy" BK_ROOT="$SB/bk" DB_CONTAINER=postgresql-db-1 \
    bash -c "$STEP_SRC" 2>"$SB/stderr.log"
}
cleanup_sandbox() { rm -rf "$SB"; }

# ---------- 1: 正常路径 ----------
echo "[1] happy path: socket dump + restore drill + metadata"
setup_sandbox
if run_step; then
  grep -q 'pg_dump' "$FAKE_LOG" && pass "pg_dump invoked" || fail "pg_dump not invoked"
  # 凭据泄露两条路径都要查：
  #   a) docker argv 里出现含密码的连接串（ps 可见）
  #   b) 通过 -e PGURL=<url> 传入（同样在宿主 ps 里可见）
  if grep -q 'secret-should-never-appear' "$FAKE_LOG"; then
    fail "credential leaked into docker argv"
  elif grep -qE -- '-e +PGURL=' "$FAKE_LOG"; then
    fail "credential passed via -e PGURL (visible in host ps)"
  else
    pass "no credential in docker argv / no -e PGURL"
  fi
  if grep -q -- '-U example' "$FAKE_LOG" && grep -q -- '-d x_cartographer' "$FAKE_LOG"; then
    pass "socket connect via -U/-d"
  else
    fail "did not use -U/-d socket connect"
  fi
  BK_DIR="$(ls -d "$SB/bk"/*-cutover 2>/dev/null | head -1)"
  if [ -n "${BK_DIR}" ] && grep -q 'drill_counts=27/457/457/1307' "$BK_DIR/SHA256SUMS"; then
    pass "SHA256SUMS records drill counts"
  else
    fail "SHA256SUMS missing drill counts"
  fi
  [ "$(cat "$SB/state")" = "exited" ] && pass "app left exited (stopped) for deploy" || fail "state=$(cat "$SB/state")"
else
  fail "happy path failed: $(tail -3 "$SB/stderr.log")"
fi
cleanup_sandbox

# ---------- 2: dump 失败 ----------
echo "[2] dump failure -> non-zero + app restored"
setup_sandbox
export FAKE_DUMP_FAIL=1
if run_step; then fail "should fail when dump fails"; else
  pass "non-zero exit on dump failure"
  [ "$(cat "$SB/state")" = "running" ] && pass "app restored by trap" || fail "app left $(cat "$SB/state")"
fi
unset FAKE_DUMP_FAIL
cleanup_sandbox

# ---------- 3: 恢复演练孤儿 ----------
echo "[3] restore drill with orphan stories -> refuse cutover"
setup_sandbox
export FAKE_ORPHANS=1
if run_step; then fail "should refuse when stories_with_activity != stories"; else
  pass "refused invalid drill result"
  [ "$(cat "$SB/state")" = "running" ] && pass "app restored after refusal" || fail "app left stopped"
fi
unset FAKE_ORPHANS
cleanup_sandbox

# ---------- 4: TOC 缺 products ----------
echo "[4] TOC without products table -> refuse"
setup_sandbox
export FAKE_NO_PRODUCTS=1
if run_step; then fail "should refuse dump lacking products"; else pass "refused dump lacking products"; fi
unset FAKE_NO_PRODUCTS
cleanup_sandbox

# ---------- 5: dbname 非预期 ----------
echo "[5] unexpected dbname -> abort WITHOUT stopping app"
setup_sandbox '      echo "DB_NAME=x_herald"; echo "DB_USER=example"'
if run_step; then fail "should abort on unexpected dbname"; else
  pass "aborted on unexpected dbname"
  [ "$(cat "$SB/state")" = "running" ] && pass "app never stopped (safe abort)" || fail "app was stopped"
  grep -q '^docker stop' "$FAKE_LOG" && fail "stop called before validation" || pass "stop not called before validation"
fi
cleanup_sandbox

# ---------- 6: 首次部署（容器不存在）→ 跳过备份且不 stop ----------
echo "[6] first deploy (no container) -> skip backup, never stop"
setup_sandbox
# 覆盖 inspect：不存在的容器要返回非 0
cat > "$SB/bin/docker" <<'FAKE'
#!/usr/bin/env bash
set -uo pipefail
echo "docker $*" >> "${FAKE_LOG:?}"
case "$1" in
  inspect)
    # 模拟容器不存在：任何 inspect 都失败
    exit 1 ;;
  stop) echo exited > "${FAKE_STATE:?}"; exit 0 ;;
  *) exit 0 ;;
esac
FAKE
chmod +x "$SB/bin/docker"
if run_step; then
  pass "first deploy completes successfully"
  grep -q 'first_deploy=true' "$SB/bk/latest.txt" 2>/dev/null \
    && pass "records first_deploy=true" || fail "no first_deploy record"
  grep -q '^docker stop' "$FAKE_LOG" && fail "stop called on first deploy" || pass "app never stopped"
else
  fail "first deploy should not fail: $(cat "$SB/stderr.log" | tail -4)"
fi
cleanup_sandbox

echo
if [ "$FAILS" -eq 0 ]; then echo "ALL BACKUP-STEP BEHAVIOUR CHECKS PASSED"; exit 0; else echo "$FAILS CHECK(S) FAILED"; exit 1; fi
