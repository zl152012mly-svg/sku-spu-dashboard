#!/usr/bin/env bash
# ============================================================
#  Phase 2 Step 4 —— 合并新品盘点到现有 SKU&SPU 服务（一键更新）
#  幂等可重跑；不做任何删除动作，请放心执行
#
#  用法（ECS Workbench 里粘这 3 行）：
#    curl -fsSL -o /tmp/step4.sh https://raw.githubusercontent.com/zl152012mly-svg/sku-spu-dashboard/main/ecs_step4_update.sh
#    bash /tmp/step4.sh
#
#  前提：代码已经 Push 到 GitHub main 分支
# ============================================================
set -u
APP=/opt/sku-spu
B=https://raw.githubusercontent.com/zl152012mly-svg/sku-spu-dashboard/main

say() { printf '\n\033[36m==== %s ====\033[0m\n' "$1"; }
ok()  { printf '  \033[32m[OK ]\033[0m %s\n' "$1"; }
bad() { printf '  \033[31m[!! ]\033[0m %s\n' "$1"; }
warn(){ printf '  \033[33m[.. ]\033[0m %s\n' "$1"; }
# 统计文件里某个固定串出现的行数，永远返回单个整数。
# 坑（2026-11-09 ECS 实测）：grep -c 在 0 命中时仍输出 "0" 但退出码为 1，
# 旧写法 `grep -c ... || echo 0` 会再追加一个 "0" → 变量变成 "0\n0"，
# `[ "$X" -eq 0 ]` 报 integer expression expected，自查误报 [..]。
# 这里用 `|| true` 只吞退出码、保留 grep 的输出，再用 ${n:-0} 兜住「文件不存在」。
count_in() {  # $1=文件  $2=固定字符串
  local n
  n=$(grep -F -c "$2" "$1" 2>/dev/null || true)
  printf '%s' "${n:-0}"
}

say "0. 环境体检"
[ -d "$APP" ] && ok "应用目录存在 $APP" || { bad "找不到 $APP，脚本终止"; exit 1; }
[ -f "$APP/.env" ] && ok "找到 .env" || warn "没有 .env（首次部署？请按手册创建）"

# 是否已经给新品盘点配了独立 OSS 桶
if grep -qE '^\s*(NA_OSS_BUCKET|ALIYUN_OSS_BUCKET)\s*=' "$APP/.env" 2>/dev/null; then
  ok "新品盘点 OSS 已配置（NA_OSS_* 或 ALIYUN_OSS_*）→ 沿用原新品盘点数据"
else
  warn "未配置 NA_OSS_* —— 新品盘点将运行在【ECS 本地盘】模式"
  warn "后果：看不到旧新品盘点已上传的文件，需要重新上传非共享数据源"
  warn "如需沿用旧数据，请先把新-arrival 的 .env 里 ALIYUN_OSS_* / NA_OSS_* 四行追加到 $APP/.env"
fi

# 找找旧的 new-arrival 装在哪（只读，不动）
echo "  ---- 候选的旧新品盘点目录 ----"
for d in /opt/new-arrival /opt/newarrival /opt/na /srv/new-arrival /root/new-arrival; do
  [ -d "$d" ] && echo "       发现: $d"
done
systemctl list-units --type=service --all --no-pager 2>/dev/null | grep -iE 'new|arrival|na\.service' | head -5

say "1. 拉取最新代码"
mkdir -p "$APP/na" "$APP/templates" "$APP/static/libs" "$APP/redline_app" "$APP/alloc_app" "$APP/todo_app"
pull() {  # $1=目标相对路径  $2=GitHub 路径
  if curl -fsSL -o "$APP/$1" "$B/$2"; then
    sz=$(stat -c%s "$APP/$1" 2>/dev/null || echo '?')
    ok "$1  ($sz bytes)"
  else
    bad "$1 拉取失败！请确认 GitHub Desktop 已经 Push main 分支"
  fi
}
pull ASSET_VERSION           ASSET_VERSION              # 2026-11-09 阶段0: 前端版本号唯一来源（漏拉会退回 dev- 前缀）
pull app.py                  app.py
pull auth.py                 auth.py
pull common_store.py         common_store.py
pull na_core.py              na_core.py
pull na_routes.py            na_routes.py
pull bridge_main.py          bridge_main.py   # 2026-10-29 入口统一: 系统设置→清洗看板反向同步桥
pull ddl_notify.py           ddl_notify.py   # 2026-11-04 上架DDL到期企微群提醒（ECS 定时脚本；优先读系统设置保存的配置）
pull ddl_notify_config.example.json ddl_notify_config.example.json   # 字段说明/离线兜底模板（不含密钥；映射已在系统设置里可视化维护）
pull templates/index.html    templates/index.html
pull templates/na_index.html templates/na_index.html
pull templates/console_index.html templates/console_index.html   # 界面改版：/console 统一工作台
pull templates/login.html    templates/login.html              # 2026-12-17 入口收敛: 登录成功跳根路径 /（漏拉会跳已关闭的 /console 404）
pull static/app.js           static/app.js
pull static/style.css        static/style.css                  # 2026-11-09 补漏: 阶段0补修的 .pg-actions 失败出口样式
pull static/libs/jszip.min.js static/libs/jszip.min.js         # 2026-12-03 方案B: 浏览器本地瘦身 xlsx (剥离产品图)
pull alloc_routes.py         alloc_routes.py                  # 2026-12-16 第6模块: 调拨凑车蓝图（仅 admin）
pull alloc_app/index.html    alloc_app/index.html             # 2026-12-16 第6模块: 调拨凑车单页
pull static/loadcalc_engine.js static/loadcalc_engine.js       # 2026-12-16 第6模块: 3D 装箱引擎(原样移植)
pull static/loadcalc_worker.js static/loadcalc_worker.js       # 2026-12-16 第6模块: Web Worker
pull static/alloc_adapter.js static/alloc_adapter.js           # 2026-12-16 第6模块: 口径适配层
pull static/alloc_app.js     static/alloc_app.js              # 2026-12-16 第6模块: 页面/导出
pull todo_routes.py          todo_routes.py                   # 2026-12-22 第7模块: 日常待办蓝图（仅管理员可查看/使用）
pull todo_app/index.html     todo_app/index.html              # 2026-12-22 第7模块: 日常待办单页
pull todo_notify.py          todo_notify.py                   # 2026-12-22 第7模块: 企微到期提醒脚本（cron 每10分钟检查）
pull storage.py              storage.py                       # 2026-11-09 首屏提速: OSS Bucket 按线程复用
pull redline_routes.py       redline_routes.py                 # 2026-11-09 阶段0: 导出兜底链接强制本地化
pull redline_store.py        redline_store.py                  # 2026-11-09 首屏提速: 轻量 meta 对象分离
pull redline_app/index.html  redline_app/index.html            # 2026-11-09 阶段0: 统一 title + 清旧 SaaS 文案

for f in cloud_store process_script new_color_module sku_eval report_script color_dict_seed color_audit new_color_check push_queue; do
  pull "na/$f.py" "na/$f.py"
done

say "2. 安装新增依赖 pandas（新品盘点必需）"
if source "$APP/venv/bin/activate" 2>/dev/null; then
  pip install pandas -q 2>&1 | tail -3
  python -c "import pandas;print('pandas 版本:',pandas.__version__)" && ok "pandas 就绪" || bad "pandas 安装失败"
else
  bad "找不到 $APP/venv，请检查虚拟环境路径"
fi

say "3. 重启服务"
sudo systemctl restart sku-spu.service
sleep 5

say "4. 验证结果"
# 2026-12-17 入口收敛后根路径 / 未登录会 302（空body），改用未登录也能渲染、且带 app.js?v= 的 /clean 取版本号
V=$(curl -s http://127.0.0.1:8092/clean | grep -o 'app.js?v=[0-9A-Za-z._-]*' | head -1)
[ -n "$V" ] && ok "前端版本号: $V  （ASSET_VERSION + 文件内容哈希，由 app.py 注入）" || bad "取不到版本号，服务可能没起来（可稍等几秒再刷 /clean 看）"
AV=$(cat "$APP/ASSET_VERSION" 2>/dev/null | head -1 | tr -d '\r\n')
if [ -n "$AV" ]; then
  ok "ASSET_VERSION 基准号: $AV"
  case "$V" in
    *"$AV"*) ok "页面版本号与 ASSET_VERSION 一致" ;;
    *) warn "页面版本号未包含基准号，可能是服务未重启或 index.html 漏拉" ;;
  esac
else
  bad "$APP/ASSET_VERSION 缺失，版本号会退回 dev- 前缀"
fi
C=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8092/na/)
echo "  /na/ 未登录返回码 = $C  （302=正常跳转到登录；404=文件缺失；000/502=服务没起来）"
K=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8092/)
echo "  / 未登录返回码 = $K  （302=正常跳转到登录；2026-12-17 入口收敛后工作台挂在根路径）"
K2=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8092/console)
echo "  /console 返回码 = $K2  （404=旧入口已按预期关闭；302/200=入口收敛未生效）"
sudo systemctl status sku-spu.service --no-pager | head -3

say "4.5 DDL 到期提醒 · 可视化配置 / 工作日分Tab 部署自查（2026-11-04 第二版）"
G1=$(count_in "$APP/na_routes.py" "ddl-notify-config")
[ "$G1" -ge 2 ] && ok "na_routes.py 已含配置/预览接口 ($G1 处)" || bad "na_routes.py 缺少 DDL 配置接口，检查是否拉到最新版"
G2=$(count_in "$APP/ddl_notify.py" "na_data' / 'ddl_notify_config.json'")
[ "$G2" -ge 1 ] && ok "ddl_notify.py 已优先读系统设置保存的配置" || bad "ddl_notify.py 未读 na_data 配置，定时脚本会退回旧 /etc 文件"
G3=$(count_in "$APP/templates/na_index.html" "ddlNotifyCard")
[ "$G3" -ge 1 ] && ok "系统设置页已含「DDL 到期提醒设置」卡" || bad "na_index.html 缺少设置卡"
G4=$(grep -F -o 'v={{ ASSET_VER }}' "$APP/templates/console_index.html" 2>/dev/null | wc -l | tr -d ' ')
G4=${G4:-0}
[ "$G4" -ge 8 ] && ok "工作台 iframe 版本号已改为 ASSET_VER 注入（模板 $G4 处；含第6项 alloc + 第7项 todo 入口）" || warn "console_index.html 版本号异常 ($G4 处 ASSET_VER，期望 ≥8)，可能是旧版文件"
G5=$(count_in "$APP/ddl_notify.py" "def is_workday")
[ "$G5" -ge 1 ] && ok "ddl_notify.py 已含工作日判断（非工作日静默 / 顺延补发）" || bad "ddl_notify.py 缺少 is_workday，节假日仍会照常发消息"
G6=$(count_in "$APP/ddl_notify.py" "def group_mentions")
[ "$G6" -ge 1 ] && ok "ddl_notify.py 已含「未分配运营 → 按组默认成员艾特」" || bad "ddl_notify.py 缺少 group_mentions，未分配运营仍无人认领"
G7=$(count_in "$APP/templates/na_index.html" "dmPane3")
[ "$G7" -ge 2 ] && ok "系统设置已拆 3 个横向 Tab（数据源 / 子账号 / DDL 提醒）" || bad "na_index.html 缺少 dmPane3，说明没拉到拆页版"
G8=$(count_in "$APP/na_routes.py" "workday_overrides")
[ "$G8" -ge 1 ] && ok "na_routes.py 已支持可编辑工作日历（holidays / workday_overrides）" || bad "na_routes.py 缺少工作日历字段，界面填了也存不上"
echo "  提示：群 webhook / 运营成员 / 组默认成员 / 工作日历请到【系统设置 → ③ DDL 到期提醒设置】里填并保存，无需改 /etc 文件。"
echo "  提醒：cron 需改成每天 10:00 触发（脚本自己判断工作日），见手册 §20："
echo "    ( crontab -l 2>/dev/null | grep -v 'ddl_notify.py' ; echo '0 10 * * * cd /opt/sku-spu && /usr/bin/python3 ddl_notify.py >> /var/log/ddl_notify.log 2>&1' ) | crontab -"

say "4.6 页面一体化阶段0 自查（2026-11-09）"
S1=$(count_in "$APP/app.py" "def compute_asset_version")
[ "$S1" -ge 1 ] && ok "app.py 已含统一版本号生成器" || bad "app.py 缺少 ASSET_VER，模板会渲染出空白占位"
S2=$(count_in "$APP/app.py" "def state_fingerprint")
[ "$S2" -ge 1 ] && ok "/api/state 已含结果缓存 + ETag 共用指纹" || warn "app.py 缺少结果缓存，刷新看板仍会重复序列化 19MB"
S3=$(count_in "$APP/templates/console_index.html" 'id="loading"')
[ "$S3" -ge 1 ] && ok "工作台已含切换加载态" || warn "console_index.html 缺少加载态，切模块仍像卡住"
S4=$(count_in "$APP/templates/console_index.html" "na-console-nav-ack")
[ "$S4" -ge 1 ] && ok "工作台已接管跨模块导航（高亮与内容同步）" || warn "console_index.html 缺少导航回执"
S5=$(count_in "$APP/templates/na_index.html" "v=c2")
[ "$S5" -eq 0 ] && ok "na_index.html 不再残留 v=c2 旧硬编码" || warn "na_index.html 仍有 $S5 处 v=c2，跳系统设置可能看到旧页"
S6=$(count_in "$APP/redline_app/index.html" "本地模式：数据仅保存在当前浏览器")
[ "$S6" -eq 0 ] && ok "红线价旧 SaaS 文案已清理" || warn "红线价页面仍有 $S6 处旧 SaaS 文案"
echo "  提示：工作台外壳(根路径 /)已设 no-store；模块页版本号由 app.py 自动计算，改前端后无需再手升 6 处 v=cN。"

say "4.7 阶段0补修自查（2026-11-09 · 卡死出口 / 视觉残留 / 顶部Tab / iframe保活）"
T1=$(count_in "$APP/static/app.js" "function fetchWithTimeout")
[ "$T1" -ge 1 ] && ok "清洗看板请求已加超时护栏" || bad "app.js 缺少超时护栏，明细载入仍可能永久转圈"
T2=$(count_in "$APP/templates/index.html" 'id="pg-actions"')
[ "$T2" -ge 1 ] && ok "明细载入失败有「重新载入」出口" || warn "index.html 缺少失败出口"
T3=$(count_in "$APP/templates/na_index.html" "45000")
[ "$T3" -ge 2 ] && ok "新品报告 / 新色取数已加 45 秒超时" || warn "na_index.html 超时出口数量异常 ($T3，期望 2)"
T4=$(count_in "$APP/templates/console_index.html" "var frameMap = {}")
[ "$T4" -ge 1 ] && ok "工作台 iframe 已保活（切回不重载）" || bad "console_index.html 缺少 frameMap，切模块仍会整页重载"
T5=$(count_in "$APP/redline_app/index.html" 'id="rlTabs"')
[ "$T5" -ge 1 ] && ok "红线价嵌入态已改顶部横向 Tab" || warn "redline_app/index.html 缺少顶部 Tab"
T6=$(count_in "$APP/redline_app/index.html" "共享空间")
[ "$T6" -eq 0 ] && ok "红线价旧共享空间文案已清零" || warn "红线价仍有 $T6 处旧文案"
T7=$(count_in "$APP/templates/index.html" 'id="file-input" class="hide"')
[ "$T7" -ge 1 ] && ok "看板旧上传触发器已隐藏" || warn "index.html 仍裸露「选择文件」"
echo "  提示：改前端后 ASSET_VER 会自动换号；本脚本末尾已含 restart，无需手工重启。"

say "4.8 红线价首屏提速 + 横幅来源自查（2026-11-09 下午）"
U1=$(count_in "$APP/redline_store.py" "_PREFIX_META")
[ "$U1" -ge 1 ] && ok "轻量 meta 清单已启用（不再重复下载几 MB b64）" || bad "redline_store 缺少 meta 分离，首屏仍会重复下载大对象"
U2=$(count_in "$APP/storage.py" "_OSS_CLIENT_LOCAL")
[ "$U2" -ge 1 ] && ok "OSS Bucket 已按线程复用" || warn "storage.py 未复用 OSS 客户端"
U3=$(count_in "$APP/redline_app/index.html" "redline_calc_cache")
[ "$U3" -ge 1 ] && ok "计算结果已缓存（数据源未变时跳过全量重算）" || warn "redline_app 缺少结果缓存"
U4=$(count_in "$APP/redline_app/index.html" "超过 90 秒")
[ "$U4" -ge 1 ] && ok "遮罩兜底已放宽到 90 秒（不再中途误报失败）" || warn "redline_app 仍是过早的失败兜底"
U5=$(count_in "$APP/redline_app/index.html" "数据源：ECS 工作台共享存储")
[ "$U5" -ge 1 ] && ok "横幅已写明真实数据来源" || warn "横幅文案仍是旧表述"
U6=$(count_in "$APP/static/style.css" ".pg-actions")
[ "$U6" -ge 1 ] && ok "style.css 已补齐（阶段0补修失败出口样式）" || warn "style.css 漏拉，遮罩按钮样式会失效"
echo "  提示：/redline/api/health 的 storage.backend 可确认走 oss 还是本地 JSON；metas 数量应与 sources 一致。"

say "4.9 红线价「关网页重进仍 2 分钟」修复自查（2026-11-09 傍晚）"
V1=$(count_in "$APP/redline_store.py" "_list_object_info")
[ "$V1" -ge 1 ] && ok "数据指纹只读对象元信息（不下 b64）" || bad "redline_store 缺少轻量指纹，快照快速通道无法启用"
V2=$(count_in "$APP/redline_routes.py" "/api/state-fp")
[ "$V2" -ge 1 ] && ok "已提供 /redline/api/state-fp" || bad "redline_routes 缺少指纹接口"
V3=$(count_in "$APP/redline_routes.py" "/api/snapshot")
[ "$V3" -ge 1 ] && ok "已提供共享快照读/写接口" || bad "redline_routes 缺少快照接口"
V4=$(count_in "$APP/redline_app/index.html" "redline_page_snapshot")
[ "$V4" -ge 1 ] && ok "整页快照已落 IndexedDB（不受 localStorage 5MB 限制）" || bad "redline_app 缺少整页快照"
V5=$(count_in "$APP/redline_app/index.html" "await rlReadSnapshot(fp)")
[ "$V5" -ge 1 ] && ok "首屏已前置快照快速通道（跳过全部 b64 下载与重算）" || bad "快照判断未前置，重进仍会冷加载"
V6=$(count_in "$APP/redline_app/index.html" "> 3000) return")
[ "$V6" -ge 1 ] && ok "大表已不再误写 localStorage（配额静默失败已规避）" || warn "旧 localStorage 缓存路径可能仍在空转"
echo "  提示：部署后第一次仍会走完整链路一次并生成共享快照；之后关网页重进应秒开。"
echo "  浏览器里访问 /redline/api/state-fp 可看到 20 位指纹；/redline/api/health 的 snapshot=true 表示共享快照已生成。"

say "4.10 新色跟进 v7 转单后新色漏判修复自查（2026-11-12）"
W1=$(count_in "$APP/na/new_color_module.py" "_strip_country_prefix")
[ "$W1" -ge 1 ] && ok "US 国家码前缀已同步剥离（颜色不再恒为空）" || bad "新色模块缺少前缀修复，转单新名 SKU 仍不出行"
W2=$(count_in "$APP/na/new_color_module.py" "transfer_spu_alias")
[ "$W2" -ge 2 ] && ok "转单组自动推导 新SPU→母体SPU 别名" || bad "新色模块缺少 SPU 自动归并，真新色仍会被整行跳过"
W3=$(count_in "$APP/na/new_color_module.py" "len(_mothers) != 1")
[ "$W3" -ge 1 ] && ok "歧义转单组跳过（不会误并两个独立在售 SPU）" || warn "缺少歧义保护，建议核对 na/new_color_module.py"
W4=$(count_in "$APP/na/new_color_module.py" "covered_transfer = bool(")
[ "$W4" -ge 1 ] && ok "转单组级覆盖保持原样（旧名在售仍判已上架）" || warn "转单组级覆盖被改动，请复核业务口径"
echo "  提示：新色是后台冻结快照 new_color_data.json，部署后必须在【系统设置】重跑「处理并生成报告」才生效。"
echo "  重跑日志应出现 [new_color_module] 转单 SPU 归并: 别名 N 条；失败只打 WARNING，须主动确认。"

say "4.11 新色跟进 v8 数据源诊断 / SPU-SKU 搜索 / 多店铺备注自查（2026-11-12）"
X1=$(count_in "$APP/templates/na_index.html" "ncRowHitSku")
[ "$X1" -ge 1 ] && ok "新色搜索支持按 SKU 命中并自动展开明细" || bad "新色页缺少 SKU 搜索，前端文件可能漏拉"
X2=$(count_in "$APP/templates/na_index.html" "ncSourceBar")
[ "$X2" -ge 1 ] && ok "新色页数据源诊断栏已就位" || bad "新色页缺少数据源诊断栏"
X3=$(count_in "$APP/na/new_color_module.py" "os.path.getmtime(p)")
[ "$X3" -ge 1 ] && ok "同名多份数据源按修改时间取最新一份" || bad "新色模块仍是字母序取第一份，可能读到旧动态库存表"
X4=$(count_in "$APP/na/new_color_module.py" "source_warnings")
[ "$X4" -ge 1 ] && ok "冻结快照写入数据源文件名/行数/多文件告警" || bad "新色模块缺少数据源诊断字段"
X5=$(count_in "$APP/na_routes.py" "snapshot_file_mtime")
[ "$X5" -ge 1 ] && ok "接口返回冻结快照文件的磁盘更新时间" || bad "na_routes.py 缺少快照时间，旧快照无法判断"
X6=$(count_in "$APP/templates/na_index.html" "function ncNote(r)")
X7=$(count_in "$APP/na_routes.py" "def note_rec(spu, store)")
[ "$X6" -ge 1 ] && [ "$X7" -ge 1 ] && ok "同一 SPU 多店铺备注按 SPU|店铺 独立存储" || bad "多店铺备注改造未完整部署"
X8=$(count_in "$APP/na/process_script.py" "new_color_error.json")
X9=$(count_in "$APP/na_routes.py" "new_color_error")
[ "$X8" -ge 1 ] && [ "$X9" -ge 1 ] && ok "新色判定失败原因会回传页面（不再只打 WARNING）" || bad "失败原因回传链路不完整，旧快照问题无法自查"
echo "  提示：新色仍是后台冻结快照。部署后请重跑「处理并生成报告」，再到新色页核对顶部"
echo "        「本次判定所用数据源」里的动态库存表文件名、在途行数与快照生成时间；"
echo "        若显示「当前新色快照不含数据源信息」，说明快照未重算或新色判定失败（日志只打 WARNING）。"

say "4.12 新色跟进 v8.1 动态库存表日期列 dtype 修复自查（2026-11-12）"
Y0=$(count_in "$APP/na/new_color_module.py" "eta=('预计到仓时间', 'min')")
[ "$Y0" -eq 0 ] && ok "旧的 groupby.agg('min') 已移除（不再因 object dtype 整段失败）" || bad "仍存在旧写法，ECS 上会继续报 TypeError"
Y1=$(count_in "$APP/na/new_color_module.py" "def _eta_text(v):")
Y2=$(count_in "$APP/na/new_color_module.py" "def _num(s, idx):")
[ "$Y1" -ge 1 ] && [ "$Y2" -ge 1 ] && ok "日期/数量逐行归一，与 pandas 版本无关" || bad "dtype 兼容修复未完整部署"
Y3=$(count_in "$APP/templates/na_index.html" "日期列不要混文本")
[ "$Y3" -ge 1 ] && ok "失败提示已指向真实排查方向" || warn "失败提示仍是旧文案，不影响功能但会误导排查"
echo "  提示：本次修的是 ECS 诊断栏实报的 TypeError: agg function failed [how->min,dtype->object]。"
echo "        修完后仍须重跑「处理并生成报告」；成功则红字自动消失，诊断栏改显示动态库存表文件名/在途行数。"

say "4.13 各模块看板数据源时间横幅自查（2026-11-12 v9）"
Z1=$(count_in "$APP/templates/na_index.html" "rpSourceBar")
Z2=$(count_in "$APP/templates/na_index.html" "staleSourceCount")
[ "$Z1" -ge 1 ] && [ "$Z2" -ge 1 ] && ok "新品页横幅 + 数据源比快照新的自动提醒" || bad "新品页数据源时间横幅未部署"
Z3=$(count_in "$APP/na_routes.py" "_sources_snapshot")
Z4=$(count_in "$APP/na_routes.py" "source_files_live")
[ "$Z3" -ge 1 ] && [ "$Z4" -ge 1 ] && ok "report-data / new-color 附数据源实时快照（60s 缓存）" || bad "后端数据源快照未部署"
Z5=$(count_in "$APP/redline_app/index.html" "最新上传")
[ "$Z5" -ge 1 ] && ok "红线价横幅显示数据源最新上传时间" || bad "红线价横幅未追加数据源时间"
echo "  提示：横幅的核心是对比——数据源上传时间晚于快照生成时间 = 传了但没重新生成，黄字提醒。"
echo "        上传/重新处理会立即失效 60 秒缓存，刚传完刷新就能看到新时间。"

say "4.14 FedEx 包裹重量单位自查（2026-11-16 重量按磅）"
W1=$(count_in "$APP/na/process_script.py" "/ 16.0")
W2=$(count_in "$APP/na/process_script.py" "def determine_fedex_package_type(weight_lb")
[ "$W1" -eq 0 ] && ok "重量换算已移除 ÷16（WeightOz 列数值即磅 lb）" || bad "仍存在 / 16.0 换算，重量会被缩小 16 倍"
[ "$W2" -ge 1 ] && ok "判定函数已按 weight_lb 磅判定" || bad "判定函数签名未更新"
W3=$(cd "$APP/na" 2>/dev/null && /usr/bin/python3 -c "
import process_script as ps
d = ps.get_package_type_details(176.37, 36.61, 36.61, 20.08)
print('%s|%s' % (d['weight_lb'], d['package_type']))" 2>/dev/null)
echo "  CTTM1903 实算: ${W3:-<计算失败>}"
[ "$W3" = "176.37|LTL" ] && ok "CTTM1903 → 176.37 lb / LTL（与大件规则一致）" \
  || bad "CTTM1903 实算不符（应 176.37|LTL），检查 na/process_script.py 是否为最新版"
echo "  提示：本次修的是「数据源 WeightOz 列名是历史遗留，数值实际是磅」——旧实现 ÷16 让重量缩小 16 倍，"
echo "        导致 757 个 SKU 判定偏差、71 个应判 LTL（不可上架）被漏判。"
echo "        改完必须重跑「处理并生成报告」，新品页/新色页/Excel 导出的重量与 FedEx 类型才会更新。"

say "4.15 红线价趋势分析改造自查（2026-11-18 多周期宽表+DDP趋势）"
T1=$(count_in "$APP/redline_app/index.html" "const MAX_PERIODS = 30;")
T2=$(count_in "$APP/redline_app/index.html" "operator: r.operator || ''")
T3=$(count_in "$APP/redline_app/index.html" "function rlBuildTrendMatrix(sel, filters)")
T4=$(count_in "$APP/redline_app/index.html" "function renderDdpTrendChart(sel, totals)")
T5=$(count_in "$APP/redline_app/index.html" "async function rlBackfillPeriod(file, st, ed)")
T6=$(count_in "$APP/redline_app/index.html" "function rlOpenDateDialog(mode, cb)")
[ "$T1" -ge 1 ] && ok "期次上限 30（原 4）" || bad "MAX_PERIODS 未更新为 30"
[ "$T2" -ge 1 ] && ok "期次快照存运营/运营组（修复下拉空白）" || bad "快照未存运营字段，趋势下拉仍会空"
[ "$T3" -ge 1 ] && ok "多期聚合函数就位（宽表/图表/导出同口径）" || bad "rlBuildTrendMatrix 缺失"
[ "$T4" -ge 1 ] && ok "DDP趋势折线图函数就位" || bad "renderDdpTrendChart 缺失"
[ "$T5" -ge 1 ] && ok "历史期补录入口就位" || bad "rlBackfillPeriod 缺失"
[ "$T6" -ge 1 ] && ok "周期日期弹窗就位（首次起止/之后截止日）" || bad "rlOpenDateDialog 缺失"
echo "  提示：趋势分析现在支持多选周期（最多8期）宽表对比 + 标准DDP/选用DDP 折线图；"
echo "        「调整分析」会先弹日期窗选周期，历史数据用多期面板的「补录历史期」上传带日期的旧红线价表。"
echo "        前端改动，改完重启后版本号 ASSET_VER 会变化，用公网 app.js?v= 核对。"

say "4.16 红线价趋势 v3 自查（周期筛选下拉 + 按指标分组 + 日期只到日）"
U1=$(count_in "$APP/redline_app/index.html" 'id="msPeriodTrend"')
U2=$(count_in "$APP/redline_app/index.html" 'function msSetSelected(id, values)')
U3=$(count_in "$APP/redline_app/index.html" 'function rlDay(v)')
U4=$(count_in "$APP/redline_app/index.html" '<tr class="period-head">')
U5=$(count_in "$APP/redline_app/index.html" '<tr class="metric-head">')
U6=$(count_in "$APP/redline_app/index.html" "metrics.forEach(m => { sel.forEach(p => { head1.push(m.label)")
[ "$U1" -ge 1 ] && ok "周期筛选下拉已就位（与店铺/运营并排，多选）" || bad "msPeriodTrend 缺失"
[ "$U2" -ge 1 ] && ok "chip 与下拉选中态双向同步函数就位" || bad "msSetSelected 缺失"
[ "$U3" -ge 1 ] && ok "日期规范化 rlDay（跨 / 与 - 混排统一到年月日）" || bad "rlDay 缺失"
[ "$U4" -ge 1 ] && [ "$U5" -ge 1 ] && ok "双行表头分层：指标组+周期日期，滚动不重叠" || bad "双行表头 class 缺失"
[ "$U6" -ge 1 ] && ok "宽表/导出按指标分组（同指标跨周期连排，远→近）" || bad "按指标分组逻辑缺失"
echo "  提示：趋势表头现在是「红线价 P1 P2 P3… | 标准DDP P1 P2 P3… | …」，每组内左→右时间由远及近；"
echo "        周期只显示到年月日；周期筛选下拉为唯一选择入口，最多 8 期。"

say "4.17 红线价趋势 v4 自查（去 chip + 只留区间 + 当前数据 + 按钮语义）"
V1=$(count_in "$APP/redline_app/index.html" 'id="trendPeriodPanel"')
V2=$(count_in "$APP/redline_app/index.html" 'function trendPeriodLabel(p)')
V3=$(count_in "$APP/redline_app/index.html" 'function getTrendPeriods()')
V4=$(count_in "$APP/redline_app/index.html" 'const sel = o.sel || selectedTrendPeriods();')
V5=$(count_in "$APP/redline_app/index.html" '归档当前期为历史期（不上传）')
V6=$(count_in "$APP/redline_app/index.html" 'input.click();')
[ "$V1" -eq 0 ] && ok "顶部「选择对比期数」chip 已移除" || bad "chip 仍在，趋势页会有两套选择入口"
[ "$V2" -ge 1 ] && ok "周期选项只显示 MM-DD~MM-DD 区间（当前期为 MM-DD~至今，见 4.19）" || bad "trendPeriodLabel 缺失"
[ "$V3" -ge 1 ] && ok "当前数据常驻虚拟期已就位（不写入历史期）" || bad "getTrendPeriods 缺失，当前数据仍进不了下拉"
[ "$V4" -ge 1 ] && ok "表格/导出按已选 id 取期次，选 N 期只用 N 期" || bad "selectedTrendPeriods 缺失"
[ "$V5" -ge 1 ] && ok "「调整分析」已改名为归档当前期（不上传）" || bad "按钮文案未更新，仍会误导上传顺序"
[ "$V6" -ge 1 ] && ok "「覆盖」按钮真正打开文件选择框" || bad "覆盖按钮仍未触发文件选择"
echo "  提示：正确顺序=先在旧数据上点「归档当前期为历史期」→ 再上传新文件 → 再点计算；"
echo "        趋势分析里当前期（结束日次日~至今）始终可选，不需要先归档。"

say "4.18 红线价趋势 v5 自查（搜索框 + 计算按钮 + 全量SKU补齐）"
W1=$(count_in "$APP/redline_app/index.html" 'id="fSearchTrend"')
W2=$(count_in "$APP/redline_app/index.html" 'id="calcTrendBtn"')
W3=$(count_in "$APP/redline_app/index.html" 'function markTrendDirty()')
W4=$(count_in "$APP/redline_app/index.html" 'const NO_LISTING_SENTINEL')
W5=$(count_in "$APP/redline_app/index.html" 'const rlIndex = {};')
W6=$(count_in "$APP/redline_app/index.html" '<th>上架SKU</th><th>平台</th><th>店铺</th><th>运营</th><th>运营组</th>')
[ "$W1" -ge 1 ] && ok "趋势筛选行有搜索框（与 SKU 明细同规则：上架SKU + 库存SKU）" || bad "fSearchTrend 缺失"
[ "$W2" -ge 1 ] && ok "「计算趋势」按钮已就位（勾选不再触发全量重绘，消除点不动）" || bad "calcTrendBtn 缺失"
[ "$W3" -ge 1 ] && ok "条件变更只打脏标记，点计算按钮才刷新表格" || bad "markTrendDirty 缺失"
[ "$W4" -ge 1 ] && [ "$W5" -ge 1 ] && ok "红线价表全量 SKU 补齐：无匹配行三列=无上架记录，指标取表内原列" || bad "全量补齐逻辑缺失"
[ "$W6" -ge 1 ] && ok "趋势表新增运营/运营组两列（前 5 列固定）" || bad "运营/运营组列缺失"
echo "  提示：历史期无上架记录行按当前红线价表补值；上架SKU最低成交价/状态因无上架记录显示「—」；"
echo "        周期/筛选/搜索选好后必须点「📊 计算趋势」才刷新，导出沿用同一口径。"

say "4.19 红线价趋势 v6 自查（周期区间/表头起始日/改名/促销过期价）"
X1=$(count_in "$APP/redline_app/index.html" 'function rlPeriodBounds(p)')
X2=$(count_in "$APP/redline_app/index.html" 'function trendHeaderLabel(p)')
X3=$(count_in "$APP/redline_app/index.html" "rlDateAddDays(rlLatestPeriodEnd(), 1)")
X4=$(count_in "$APP/redline_app/index.html" '上架SKU最低成交价')
X5=$(count_in "$APP/redline_app/index.html" 'const cpValid = promoExpired && cp !== null')
X6=$(count_in "$APP/redline_app/index.html" "<th>最新上架SKU最低价</th>")
[ "$X1" -ge 1 ] && ok "多期 chip 从真实业务区间解析（老期次不再显示 11-18 上传日）" || bad "rlPeriodBounds 缺失"
[ "$X2" -ge 1 ] && ok "趋势表头只显示每期起始日（10-31 / 10-15 / 当前期次日）" || bad "trendHeaderLabel 缺失"
[ "$X3" -ge 1 ] && ok "当前期标签=最新归档结束日次日 ~ 至今（如 11-17~至今）" || bad "当前期起点规则缺失"
[ "$X4" -ge 2 ] && [ "$X6" -eq 0 ] && ok "比较价已全部改名为「上架SKU最低成交价」" || bad "改名未完成"
[ "$X5" -ge 1 ] && ok "Walmart 促销过期改用 Comparison Price（原价）+ 运费，原价无效回退并标注" || bad "促销过期价口径未更新"
echo "  提示：多期管理 chip 只显示 10-31~11-16；表头列显示 10-31、10-15、11-17（远→近）；"
echo "        促销已结束行仍保留标记，说明文案已改为「已按原价计算」。"

say "4.20 红线价趋势 v7 自查（固定列对齐 + 上次分析结果保留）"
Y1=$(count_in "$APP/redline_app/index.html" 'function rlAlignTrendSticky()')
Y2=$(count_in "$APP/redline_app/index.html" 'left: 558px; width: 92px')
Y3=$(count_in "$APP/redline_app/index.html" 'left: 96px')
Y4=$(count_in "$APP/redline_app/index.html" "const RL_TREND_SESSION_KEY = 'trend_session_v1';")
Y5=$(count_in "$APP/redline_app/index.html" 'restoreTrendSession();')
Y6=$(count_in "$APP/redline_app/index.html" 'window.__rlTrendDisplay')
Y7=$(count_in "$APP/redline_app/index.html" 'id="trendSessionHint"')
Y8=$(count_in "$APP/redline_app/index.html" 'table-layout: fixed')
[ "$Y1" -ge 1 ] && [ "$Y2" -ge 1 ] && [ "$Y3" -eq 0 ] && ok "前 5 列定宽 + left 累计一致，JS 按真实列宽校准（横向滚动不再重叠）" || bad "固定列 left 偏移未修复"
[ "$Y8" -ge 1 ] && ok "趋势表 table-layout:fixed（列宽由声明决定，杜绝 auto 协商导致的错位）" || bad "table-layout:fixed 缺失"
[ "$Y4" -ge 1 ] && [ "$Y5" -ge 1 ] && ok "点「计算趋势」的结果写入本机会话，进入趋势页默认恢复" || bad "趋势结果持久化缺失"
[ "$Y6" -ge 3 ] && ok "导出直接复用屏幕展示矩阵，与页面同口径" || bad "导出未复用展示快照"
[ "$Y7" -ge 1 ] && ok "筛选行显示「已恢复 xx 的分析结果」提示" || bad "会话提示缺失"
echo "  提示：横向滚动时前 5 列（SKU/平台/店铺/运营/运营组）保持固定不重叠；"
echo "        上次计算的选择/筛选/搜索/结果会保留，直到再次点「📊 计算趋势」才换新。"

say "4.21 新品跟进导出补 SPU特殊备注 列自查（2026-11-26）"
N1=$(count_in "$APP/na_routes.py" "'无效SKU', 'SPU特殊备注'])")
N2=$(count_in "$APP/na_routes.py" "'组合SKU', '无效SKU', 'SPU特殊备注'")
N3=$(count_in "$APP/na_routes.py" "note.get('content', '')")
[ "$N1" -ge 1 ] && ok "CSV 表头含「SPU特殊备注」列" || bad "CSV 表头缺备注列，检查 na_routes.py 是否拉到最新版"
[ "$N2" -ge 2 ] && ok "CSV + Excel 两处表头均含「SPU特殊备注」列" || bad "表头备注列不全"
[ "$N3" -ge 3 ] && ok "CSV/Excel 共 3 处数据行写入备注内容" || bad "数据行未写入备注内容"

say "4.22 上传超时 30 分钟自查（2026-12-03）"
T1=$(count_in "$APP/templates/na_index.html" 'xhr.timeout = 1800000;')
T2=$(count_in "$APP/templates/na_index.html" '上传等待超过 30 分钟')
T3=$(count_in "$APP/templates/na_index.html" 'xhr.timeout = 300000')
[ "$T1" -ge 1 ] && ok "上传超时已提到 30 分钟（1800000ms）" || bad "上传超时未更新，na_index.html 可能拉到旧版"
[ "$T2" -ge 1 ] && ok "超时后提示「先刷新状态、勿重复上传」" || bad "超时提示未更新"
[ "$T3" -eq 0 ] && ok "旧 5 分钟超时已移除" || bad "仍存在旧 5 分钟超时"
echo "  提示：64MB+ 报表上传+瘦身+传云端可能超 5 分钟；若仍超时，先点「刷新状态」确认是否已传成功。"

say "4.23 上传前浏览器本地瘦身自查（2026-12-03 方案B）"
[ -f "$APP/static/libs/jszip.min.js" ] && ok "JSZip 库已就位 ($(stat -c%s "$APP/static/libs/jszip.min.js" 2>/dev/null) bytes)" || bad "JSZip 库缺失，浏览器本地瘦身不可用"
S1=$(count_in "$APP/templates/na_index.html" 'jszip.min.js?v={{ ASSET_VER }}')
S2=$(count_in "$APP/templates/na_index.html" 'async function slimXlsxInBrowser')
S3=$(count_in "$APP/templates/na_index.html" "path.indexOf('xl/media/') === 0")
S4=$(count_in "$APP/templates/na_index.html" '已在浏览器本地瘦身')
[ "$S1" -ge 1 ] && ok "页面按版本号引用 JSZip（避免缓存旧库）" || bad "页面未引用 JSZip"
[ "$S2" -ge 1 ] && ok "本地瘦身函数已注入" || bad "本地瘦身函数缺失"
[ "$S3" -ge 1 ] && ok "瘦身逻辑只删 xl/media/（与服务端一致，不动单元格）" || bad "瘦身逻辑异常"
[ "$S4" -ge 1 ] && ok "上传成功提示含「本地瘦身」文案" || bad "成功提示未更新"
echo "  提示：>20MB 的 xlsx 会在浏览器先剥离产品图（64MB→约1.4MB）再上传；失败自动回退原文件，服务端仍会兜底瘦身。"

say "4.24 FedEx 尺寸向上取整口径自查（2026-12-03）"
F1=$(count_in "$APP/na/process_script.py" 'import math')
F2=$(count_in "$APP/na/process_script.py" 'length, width, height = math.ceil(length), math.ceil(width), math.ceil(height)')
F3=$(count_in "$APP/na/process_script.py" 'weight_lb = round(weight_lb, 2)')
F4=$(count_in "$APP/na/process_script.py" 'CTTM1896')
[ "$F1" -ge 1 ] && ok "math 已导入" || bad "math 未导入，取整会 NameError"
[ "$F2" -ge 2 ] && ok "判定+详情两处均按长宽高向上取整" || bad "取整逻辑缺失或不全"
[ "$F3" -ge 1 ] && ok "重量仍按原始磅值（不取整）" || bad "重量口径被改动"
[ "$F4" -ge 1 ] && ok "取整口径注释含 CTTM1896 案例" || bad "注释未更新"
echo "  提示：口径变化不影响旧快照；需到「处理并生成报告」重跑一次才刷新页面数据。"

say "4.25 上架DDL 动态口径 + 仅管理员可编辑自查（2026-12-09）"
D1=$(count_in "$APP/na/process_script.py" 'carryover_eta=old_eta_map.get(spu)')
D1b=$(count_in "$APP/na/process_script.py" 'carryover_eta=None,')
D2=$(count_in "$APP/na/process_script.py" "old_eta_map[spu] = str(_eta)[:10]")
D3=$(count_in "$APP/na_routes.py" "'admin_only': True,       # 2026-12-09")
D4=$(count_in "$APP/na_routes.py" "payload.pop('launch_ddl', None)")
D5=$(count_in "$APP/templates/na_index.html" 'const ddlCell = !isAdmin')
[ "$D1" -ge 1 ] && [ "$D1b" -ge 1 ] && ok "动态 DDL 函数含 ETA 历史参数(定义+调用)" || bad "动态 DDL 参数缺失"
[ "$D2" -ge 1 ] && ok "上次 ETA 从 report_data 回读" || bad "ETA 回读缺失"
[ "$D3" -ge 1 ] && ok "上架DDL 元数据标记仅管理员可编辑" || bad "权限元数据未更新"
[ "$D4" -ge 1 ] && ok "后端非管理员过滤 launch_ddl(防绕过)" || bad "后端权限过滤缺失"
[ "$D5" -ge 1 ] && ok "前端非管理员只读展示(无 ✎)" || bad "前端只读渲染缺失"
echo "  提示: 口径变更为已到仓沿用原DDL/在途ETA变化重算; 需重跑「处理并生成报告」才刷新快照。"

say "4.26 上架DDL 节假日提前到节前最后工作日自查（2026-12-09）"
W1=$(count_in "$APP/na/process_script.py" 'def _prev_workday(d):')
W2=$(count_in "$APP/na/process_script.py" "for _k, _bucket in (('holidays', holidays), ('workday_overrides', overrides)):")
W3=$(count_in "$APP/na/process_script.py" 'return _prev_workday(raw) if raw is not None else None')
W4=$(count_in "$APP/na/report_script.py" '12/6周日→12/4周五')
W5=$(count_in "$APP/na/sku_eval.py" '落节假日提前到节前最后工作日')
[ "$W1" -ge 1 ] && ok "节前工作日回溯函数已注入" || bad "回溯函数缺失"
[ "$W2" -ge 1 ] && ok "复用系统设置假日/调休日历(与提醒同口径)" || bad "工作日历配置未接入"
[ "$W3" -ge 1 ] && ok "系统计算DDL统一过工作日校正" || bad "校正未接入对外函数"
[ "$W4" -ge 1 ] && ok "静态报告口径说明已更新" || bad "静态报告说明未更新"
[ "$W5" -ge 1 ] && ok "页面即时重算注释口径已同步" || bad "即时重算注释未更新"
echo "  提示: DDL落周末/假日提前到节前最后工作日(12/6周日→12/4周五), 调休上班日不提前; 需重跑「处理并生成报告」。"

say "4.27 nginx 上传限制核查 + 清理（2026-12-09 v2）"
# ECS 实证（2026-12-09）：8092 中台为直连，nginx 只服务 80 端口旧 new-arrival 系统。
# 上一版 4.27 误把 new-arrival 当目标修改，且备份落在 sites-enabled（被 nginx include），
# 触发 "duplicate default server ... new-arrival.bak.20261209" → nginx -t 失败。本版清理并纠正。

# 1) 恢复上一版误改：new-arrival 回到原始 200m/180s（它不参与中台上传）
if [ -f /etc/nginx/sites-enabled/new-arrival ]; then
  sed -i -E 's/client_max_body_size[[:space:]]+500m/client_max_body_size 200m/g; s/proxy_read_timeout[[:space:]]+1800s/proxy_read_timeout 180s/g' /etc/nginx/sites-enabled/new-arrival 2>/dev/null || true
  ok "已恢复 new-arrival 原始 200m/180s（80 旧系统，不参与中台上传）"
fi

# 2) 关键清理：把 .bak.20261209 移出 nginx 加载目录。
# sites-enabled/* 会被 include，备份是完整 server 块 → duplicate default_server，nginx -t 必失败。
mkdir -p /opt/sku-spu/nginx-backups
MOVED=0
for bak in /etc/nginx/sites-enabled/*.bak.20261209 /etc/nginx/sites-available/*.bak.20261209; do
  [ -f "$bak" ] || continue
  mv -f "$bak" /opt/sku-spu/nginx-backups/ 2>/dev/null && MOVED=$((MOVED+1))
done
if [ "$MOVED" -gt 0 ]; then
  ok "已把 $MOVED 个 .bak.20261209 移出 nginx 加载目录 → /opt/sku-spu/nginx-backups/（消除 duplicate default server）"
else
  echo "  （nginx 目录无遗留备份，无需清理）"
fi

# 3) 核查 8092 是否走 nginx（实证为直连，预期为空）
NGX_CONFS=$(grep -rlE 'proxy_pass[[:space:]]+http://127\.0\.0\.1:8092' \
  /etc/nginx 2>/dev/null | grep -v '\.bak' | sort -u | head -10)
if [ -z "$NGX_CONFS" ]; then
  ok "8092 为直连（未走 nginx）—— nginx 上传限制与中台无关，无需调整"
else
  for f in $NGX_CONFS; do
    BAK="/opt/sku-spu/nginx-backups/$(basename "$f").20261209"
    [ -f "$BAK" ] || cp -p "$f" "$BAK" 2>/dev/null || true
    sed -i -E 's/client_max_body_size[[:space:]]+[0-9]+[mMkKgG]?/client_max_body_size 500m/g' "$f"
    sed -i -E 's/proxy_read_timeout[[:space:]]+[0-9]+[sSmMhH]?/proxy_read_timeout 1800s/g' "$f"
    ok "已更新 8092 反代配置 $f（备份在 /opt/sku-spu/nginx-backups/，不在 nginx 加载目录）"
  done
fi

# 4) nginx -t 校验（回显真实错误，不吞 stderr）
NGX_TEST_OUT=$(nginx -t 2>&1)
NGX_TEST_RC=$?
if [ "$NGX_TEST_RC" -eq 0 ]; then
  ok "nginx -t 校验通过"
  systemctl reload nginx >/dev/null 2>&1 && ok "nginx 已 reload" || warn "reload 失败，请手工 systemctl reload nginx"
else
  echo "$NGX_TEST_OUT" | sed 's/^/    | /'
  bad "nginx -t 仍失败 —— 看上方原始错误；若仍是 duplicate default server，检查 sites-enabled 下是否有多余 server 块"
fi
echo "  提示: 8092 既为直连，nginx 与中台上传无关；前端已 30min + 本地瘦身，服务端 timeout 见 4.28。"

say "4.28 上传异步化 + gunicorn timeout 自查（2026-12-09 P0）"
# gunicorn.conf.py 不在常规 pull 列表里，这里幂等原地替换 timeout 180→900（先备份）
GCONF="$APP/gunicorn.conf.py"
if [ -f "$GCONF" ]; then
  if grep -qE '^timeout[[:space:]]*=[[:space:]]*180' "$GCONF"; then
    cp -p "$GCONF" "$GCONF.bak.20261209" 2>/dev/null || true
    sed -i -E 's/^timeout[[:space:]]*=[[:space:]]*180/timeout = 900/' "$GCONF"
    ok "gunicorn timeout 180→900（备份 $GCONF.bak.20261209）"
  elif grep -qE '^timeout[[:space:]]*=[[:space:]]*900' "$GCONF"; then
    ok "gunicorn timeout 已是 900（幂等跳过）"
  else
    warn "gunicorn timeout 非 180/900，请手工核对：$GCONF"
  fi
  grep -E '^timeout[[:space:]]*=' "$GCONF" | head -1
else
  warn "未找到 $GCONF，跳过 timeout 调整"
fi
# 代码特征自查
A1=$(count_in "$APP/na_routes.py" 'from na import push_queue as _pushq')
A2=$(count_in "$APP/na_routes.py" '_pushq.submit(source_id')
A3=$(count_in "$APP/na_routes.py" "@bp.route('/api/push-status')")
A4=$(count_in "$APP/templates/na_index.html" 'function pollPushStatus(')
A5=$(count_in "$APP/na/push_queue.py" 'def resume_pending():')
[ "$A1" -ge 1 ] && ok "异步队列模块已接线" || bad "异步队列模块未接线"
[ "$A2" -ge 1 ] && ok "upload 改用异步 submit（不再同步阻塞）" || bad "upload 仍是同步 push"
[ "$A3" -ge 1 ] && ok "push-status 状态查询接口存在" || bad "push-status 接口缺失"
[ "$A4" -ge 1 ] && ok "前端轮询函数已注入" || bad "前端轮询函数缺失"
[ "$A5" -ge 1 ] && ok "启动补做函数存在（防重启丢任务）" || bad "启动补做函数缺失"
# gunicorn timeout 改动需 restart 才生效（reload 不重载主进程配置）。此处补一次重启。
if grep -qE '^timeout[[:space:]]*=[[:space:]]*900' "$GCONF" 2>/dev/null; then
  sudo systemctl restart sku-spu.service >/dev/null 2>&1 && ok "已重启服务使 timeout=900 生效" || warn "重启失败，请手工 systemctl restart sku-spu.service"
  sleep 4
fi
echo "  提示: 上传后请求秒级返回，后台线程做解析+同步；页面显示「后台同步中→已完成」。"

say "4.29 红线价 CSV 编码自动识别自查（GBK/UTF-8/BOM/UTF16，2026-12-09）"
RL="$APP/redline_app/index.html"
if [ -f "$RL" ]; then
  R1=$(count_in "$RL" 'function decodeCsvBuffer(buf)')
  R2=$(count_in "$RL" "new TextDecoder('gbk').decode(buf)")
  R3=$(count_in "$RL" "new TextDecoder('utf-8', { fatal: true }).decode(buf)")
  R4=$(count_in "$RL" "XLSX.read(decodeCsvBuffer(buf), { type: 'string' })")
  [ "$R1" -ge 1 ] && ok "decodeCsvBuffer 函数已注入" || bad "decodeCsvBuffer 函数缺失"
  [ "$R2" -ge 1 ] && ok "GBK 回退分支存在" || bad "GBK 回退分支缺失"
  [ "$R3" -ge 1 ] && ok "UTF-8 fatal 试探存在" || bad "UTF-8 fatal 试探缺失"
  [ "$R4" -ge 1 ] && ok "readExcel CSV 分支已改走编码识别" || bad "readExcel CSV 分支仍是旧逻辑"
  echo "  提示: 若红线价②仍显示「必填列缺失」，请重新上传一次该 CSV（旧乱码快照仍在云端）。"
else
  bad "未找到 $RL"
fi

say "4.30 跳转修复 + 首屏提速自查（2026-12-10）"
NAHTML="$APP/templates/na_index.html"
NAROUTES="$APP/na_routes.py"
if [ -f "$NAHTML" ] && [ -f "$NAROUTES" ]; then
  N1=$(count_in "$NAHTML" 'window.__processTriggerView = currentViewGlobal')
  N2=$(count_in "$NAHTML" 'function goReportFrom(triggerView)')
  N3=$(count_in "$NAHTML" 'window.__adminSetupLoaded')
  N4=$(count_in "$NAHTML" "type: 'na-reload-report'")
  R1=$(count_in "$NAROUTES" '_NA_JSON_CACHE = {}')
  R2=$(count_in "$NAROUTES" '_na_cached_json(report_data_path)')
  R3=$(count_in "$NAROUTES" '_na_cached_json(path)')
  R4=$(count_in "$NAROUTES" '_na_file_sig(SA_NOTE_FILE)')
  [ "$N1" -ge 1 ] && ok "处理触发来源已记录" || bad "触发来源缺失"
  [ "$N2" -ge 1 ] && ok "查看报告按来源智能跳" || bad "goReportFrom 缺失"
  [ "$N3" -ge 1 ] && ok "账号/DDL 配置按需加载" || bad "按需加载标志缺失"
  [ "$N4" -ge 1 ] && ok "保活 iframe 报告刷新通知存在" || bad "报告刷新通知缺失"
  [ "$R1" -ge 1 ] && ok "报告接口缓存已启用" || bad "接口缓存缺失"
  [ "$R2" -ge 1 ] && ok "report-data 走缓存" || bad "report-data 未走缓存"
  [ "$R3" -ge 1 ] && ok "new-color 走缓存" || bad "new-color 未走缓存"
  [ "$R4" -ge 1 ] && ok "缓存键含异常确认(防脏读)" || bad "缓存键缺异常确认签名"
  echo "  提示: 接口缓存需 restart 生效；拉取脚本已在本段前 restart（4.28）。若仍未重启请手工 systemctl restart sku-spu.service。"
else
  bad "未找到 na_index.html 或 na_routes.py"
fi

say "4.31 Walmart 槽位传错文件防御自查（2026-12-10）"
NCM="$APP/na/new_color_module.py"
if [ -f "$NCM" ]; then
  G1=$(count_in "$NCM" "_wm_required = {'SKU', 'Publish Status'}")
  G2=$(count_in "$NCM" '缺少必需列')
  G3=$(count_in "$NCM" '实际读到的表头是')
  G4=$(count_in "$NCM" '重新上传正确的 ItemReport')
  [ "$G1" -ge 1 ] && ok "Walmart 必需列校验已加" || bad "缺少必需列校验"
  [ "$G2" -ge 1 ] && ok "缺列抛可读中文错误(非 KeyError)" || bad "缺列错误提示缺失"
  [ "$G3" -ge 1 ] && ok "异常带实际表头(便于定位传错文件)" || bad "实际表头提示缺失"
  [ "$G4" -ge 1 ] && ok "提示重传 Walmart 槽位" || bad "重传提示缺失"
  echo "  提示: 本防御只改错误提示；当前 Walmart 槽位文件内容仍需重传正确 ItemReport 才会真正恢复新色判定。"
else
  bad "未找到 na/new_color_module.py"
fi

say "4.32 上传入口收敛自查（2026-12-10）"
_APPU="$APP/app.py"
_JSU="$APP/static/app.js"
_HTMLU="$APP/templates/index.html"
if [ -f "$_APPU" ] && [ -f "$_JSU" ] && [ -f "$_HTMLU" ]; then
  U1=$(count_in "$_APPU" 'def _upload_entry_closed():')
  U2=$(count_in "$_APPU" 'return _upload_entry_closed()')
  D1=$(count_in "$_HTMLU" 'btn-pick-ref')
  D2=$(count_in "$_HTMLU" 'id="file-input"')
  J1=$(count_in "$_JSU" 'function uploadRef(')
  J2=$(count_in "$_JSU" 'guideRebuild.disabled = !RAW')
  [ "$U1" -ge 1 ] && ok "旧上传接口封禁守卫存在" || bad "封禁守卫缺失"
  [ "$U2" -ge 8 ] && ok "8个旧上传接口已封(410)" || bad "封禁接口数不足: $U2"
  [ "$D1" -eq 0 ] && [ "$D2" -eq 0 ] && ok "旧上传DOM已清除" || bad "旧上传DOM残留"
  [ "$J1" -eq 0 ] && ok "旧上传JS函数已清除" || bad "旧上传JS残留"
  [ "$J2" -ge 1 ] && ok "引导卡重算按钮状态同步保留" || bad "重算按钮状态同步缺失"
  echo "  提示: 全部数据源统一在【系统设置→数据源管理】上传；旧页面8个上传接口返回410。"
else
  bad "未找到 app.py / app.js / index.html"
fi

say "4.33 红线价历史期误清空根治自查（2026-12-10）"
_RLS="$APP/redline_store.py"
_RLR="$APP/redline_routes.py"
_RLH="$APP/redline_app/index.html"
if [ -f "$_RLS" ] && [ -f "$_RLR" ] && [ -f "$_RLH" ]; then
  P1=$(count_in "$_RLS" 'def upsert_periods(periods):')
  P2=$(count_in "$_RLS" 'def delete_period(period_id):')
  P3=$(count_in "$_RLS" 'if not periods and period_count():')
  Q1=$(count_in "$_RLR" "'/api/periods/upsert'")
  Q2=$(count_in "$_RLR" "'/api/periods/delete'")
  Q3=$(count_in "$_RLR" "'拒绝清空：云端已有历史期")
  J1=$(count_in "$_RLH" 'Cloud.upsertPeriods([added])')
  J2=$(count_in "$_RLH" 'Cloud.deletePeriod(p.id)')
  J3=$(count_in "$_RLH" "拒绝用空数组全量同步")
  [ "$P1" -ge 1 ] && ok "后端增量写入函数存在" || bad "upsert_periods 缺失"
  [ "$P2" -ge 1 ] && ok "后端单期删除函数存在" || bad "delete_period 缺失"
  [ "$P3" -ge 1 ] && ok "后端空数组同步护栏存在" || bad "空数组护栏缺失"
  [ "$Q1" -ge 1 ] && ok "增量写入接口存在" || bad "upsert 接口缺失"
  [ "$Q2" -ge 1 ] && ok "单期删除接口存在" || bad "delete 接口缺失"
  [ "$Q3" -ge 1 ] && ok "全量同步空数组返回409" || bad "409 拒绝缺失"
  [ "$J1" -ge 1 ] && ok "归档只写新增期" || bad "归档仍全量同步"
  [ "$J2" -ge 1 ] && ok "撤回只删单期" || bad "撤回仍全量同步"
  [ "$J3" -ge 1 ] && ok "前端空数组同步护栏存在" || bad "前端护栏缺失"
  echo "  提示: 代码需 restart 生效；若刚同步过历史期，请让管理员打开红线价页重算一次刷新共享快照。"
else
  bad "未找到 redline_store.py / redline_routes.py / redline_app/index.html"
fi

say "4.34 系统设置上传落盘前逐槽内容校验自查（2026-12-10 P1）"
_NR="$APP/na_routes.py"
if [ -f "$_NR" ]; then
  U1=$(count_in "$_NR" '_UPLOAD_PRECHECK = {')
  U2=$(count_in "$_NR" "def _precheck_upload_content(source_id, file_storage):")
  U3=$(count_in "$_NR" "def _header_preview(path, limit=12):")
  U4=$(count_in "$_NR" "_precheck_upload_content(source_id, file)")
  U5=$(count_in "$_NR" "'rejected': True}), 400")
  U6=$(count_in "$_NR" "file_storage.stream.seek(0)")
  U7=$(count_in "$_NR" "expect not in types")
  [ "$U1" -ge 1 ] && ok "8槽位校验映射存在" || bad "_UPLOAD_PRECHECK 缺失"
  [ "$U2" -ge 1 ] && ok "落盘前校验函数存在" || bad "_precheck_upload_content 缺失"
  [ "$U3" -ge 1 ] && ok "实际表头预览函数存在" || bad "_header_preview 缺失"
  [ "$U4" -ge 1 ] && ok "upload 落盘前已调用校验" || bad "upload 未接入校验"
  [ "$U5" -ge 1 ] && ok "错文件400拒绝且不覆盖" || bad "400 拒绝分支缺失"
  [ "$U6" -ge 1 ] && ok "校验后文件流已复位" || bad "stream.seek(0) 缺失"
  [ "$U7" -ge 1 ] && ok "Temu A/B反串检测存在" || bad "A/B 反串检测缺失"
  echo "  提示: 前端错误提示走 data.error，无需改前端；错文件不会覆盖现有好文件、不传云端、不入队。"
else
  bad "未找到 na_routes.py"
fi

say "4.35 红线价上传表头自动对位自查（2026-12-10）"
_RL="$APP/redline_app/index.html"
if [ -f "$_RL" ]; then
  C1=$(count_in "$_RL" 'const RL_KEY_MAP = {')
  C2=$(count_in "$_RL" 'const RL_CN_MAP = {')
  C3=$(count_in "$_RL" 'function autoMapRedLineCols(src) {')
  C4=$(count_in "$_RL" 'autoMapRedLineCols(state.redLine)')
  C5=$(count_in "$_RL" "mapInfo.missed.length ? '；⚠ 未自动识别：'")
  [ "$C1" -ge 1 ] && ok "英文key映射表存在" || bad "RL_KEY_MAP 缺失"
  [ "$C2" -ge 1 ] && ok "中文表头兜底表存在" || bad "RL_CN_MAP 缺失"
  [ "$C3" -ge 1 ] && ok "全列自动对位函数存在" || bad "autoMapRedLineCols 缺失"
  [ "$C4" -ge 2 ] && ok "上传与补录两处已接入" || bad "自动对位未接入上传/补录"
  [ "$C5" -ge 1 ] && ok "未识别字段提示保留手动兜底" || bad "missed 提示缺失"
  echo "  提示: 上传红线价表后按表头英文key(seller_price_us/temu_floorprice_*等)自动对位，列顺序变化无需人工调整；"
  echo "        匹配不到的字段保持默认列并提示，仍可在下方手动下拉确认。"
else
  bad "未找到 redline_app/index.html"
fi

say "4.36 重算/查看报告/系统设置联动自查（2026-12-10 P1）"
if [ -f "$APP/static/app.js" ] && [ -f "$APP/templates/na_index.html" ]; then
  R1=$(count_in "$APP/static/app.js" "function rebuild(msgEl) {")
  R2=$(count_in "$APP/templates/na_index.html" "goReportFrom(\\'")
  R3=$(count_in "$APP/app.py" "def rebuild_clean_data():")
  R4=$(count_in "$APP/na_routes.py" "import app as _main_app")
  R5=$(count_in "$APP/na_routes.py" "'script': '新色跟进处理'")
  R6=$(count_in "$APP/na_routes.py" "'script': 'SKU&SPU清洗重算'")
  [ "$R1" -ge 1 ] && ok "清洗重算 rebuild() 函数已恢复" || bad "rebuild() 缺失(按钮无反应)"
  [ "$R2" -ge 1 ] && ok "查看报告按钮单引号参数已修复" || bad "goReportFrom 引号嵌套未修"
  [ "$R3" -ge 1 ] && ok "清洗联动后端函数存在" || bad "rebuild_clean_data 缺失"
  [ "$R4" -ge 1 ] && ok "na_process 延迟导入已接入" || bad "清洗联动未接线"
  [ "$R5" -ge 1 ] && ok "新色处理结果条目已补" || bad "新色条目缺失"
  [ "$R6" -ge 1 ] && ok "SKU清洗联动结果条目已补" || bad "清洗联动条目缺失"
  echo "  提示: 系统设置「处理并生成报告」现在串行跑 新品+新色+报告+SKU清洗 四步，处理时间会变长(含清洗全量重算)；"
  echo "        任一步失败不影响其它步骤，结果窗口会逐条显示成功/失败。"
else
  bad "未找到 static/app.js 或 templates/na_index.html"
fi

say "4.37 三模块首屏快照秒开自查（2026-12-10 P1）"
if [ -f "$APP/static/app.js" ] && [ -f "$APP/templates/na_index.html" ]; then
  S1=$(count_in "$APP/static/app.js" "const SNAP_DB = 'sku_spu_page_snapshot'")
  S2=$(count_in "$APP/static/app.js" "snapGet('state')")
  S3=$(count_in "$APP/static/app.js" "'If-None-Match': snap.etag")
  S4=$(count_in "$APP/templates/na_index.html" "const NA_SNAP_DB = 'na_page_snapshot'")
  S5=$(count_in "$APP/templates/na_index.html" "naSnapGet('report')")
  S6=$(count_in "$APP/templates/na_index.html" "naSnapGet('new-color')")
  S7=$(count_in "$APP/na_routes.py" "def api_snap_fp():")
  [ "$S1" -ge 1 ] && ok "清洗看板 IndexedDB 快照库已就位" || bad "清洗快照库缺失"
  [ "$S2" -ge 1 ] && ok "清洗看板先恢复快照再渲染" || bad "清洗快照恢复未接线"
  [ "$S3" -ge 1 ] && ok "清洗看板用 ETag 条件校验(304秒开)" || bad "ETag 条件校验缺失"
  [ "$S4" -ge 1 ] && ok "新品/新色 IndexedDB 快照库已就位" || bad "NA 快照库缺失"
  [ "$S5" -ge 1 ] && ok "新品报告快照命中通道存在" || bad "新品快照通道缺失"
  [ "$S6" -ge 1 ] && ok "新色跟进快照命中通道存在" || bad "新色快照通道缺失"
  [ "$S7" -ge 1 ] && ok "轻量指纹接口已提供" || bad "snap-fp 接口缺失"
  echo "  提示: 首次进入仍会完整取数一次并写入本机快照；之后指纹一致即秒开。"
  echo "        重算/上传/改备注会换指纹，快照自动作废，不会展示过期数据。"
else
  bad "4.37 自查跳过：app.js 或 na_index.html 缺失"
fi

say "4.38 红线价首屏/切页性能自查（2026-12-10 P1）"
_RL="$APP/redline_app/index.html"
if [ -f "$_RL" ]; then
  T1=$(count_in "$_RL" 'function scheduleSnapshotSave(fp, payload)')
  T2=$(count_in "$_RL" "Cloud.pack(payload, 1).join('')")
  T3=$(count_in "$_RL" "setLoadingText('正在保存本次结果快照…')")
  T4=$(count_in "$_RL" 'function renderActiveModule(force)')
  T5=$(count_in "$_RL" 'renderActiveModule();')
  T6=$(count_in "$_RL" 'window.__rlTrendInitSig')
  T7=$(count_in "$_RL" 'const setSel = function (id, values)')
  [ "$T1" -ge 1 ] && ok "快照后台写入函数存在" || bad "后台快照写入缺失"
  [ "$T2" -ge 1 ] && ok "快照低级别压缩已启用" || bad "仍用 level9 同步压缩"
  [ "$T3" -eq 0 ] && ok "遮罩不再等待快照写入" || bad "同步快照仍挡首屏"
  [ "$T4" -ge 1 ] && ok "子页按需渲染函数存在" || bad "renderActiveModule 缺失"
  [ "$T5" -ge 1 ] && ok "切换子页只渲染当前页" || bad "切页仍全量渲染"
  [ "$T6" -ge 1 ] && ok "趋势筛选项缓存存在" || bad "趋势缓存缺失"
  [ "$T7" -ge 1 ] && ok "趋势筛选避免无谓重绘" || bad "quiet 更新缺失"
  echo "  提示: 结果算完立即撤遮罩，快照压缩/写库/共享上传转后台；切页只渲染目标模块。"
  echo "        首次冷加载仍取决于数据量，但不再被 level9 压缩 + POST 拖住看板出现。"
else
  bad "4.38 自查跳过：未找到 redline_app/index.html"
fi

say "4.39 服务端共享页面快照自查（2026-12-10 P1）"
if [ -f "$APP/storage.py" ] && [ -f "$APP/common_store.py" ] && [ -f "$APP/app.py" ] && [ -f "$APP/na_routes.py" ]; then
  A1=$(count_in "$APP/storage.py" 'def page_snapshot_put(name, fp, gz_bytes)')
  A2=$(count_in "$APP/storage.py" 'def page_snapshot_get(name):')
  A3=$(count_in "$APP/common_store.py" 'page_snapshot_get, page_snapshot_put')
  A4=$(count_in "$APP/app.py" "@app.route('/api/state-snap')")
  A5=$(count_in "$APP/na_routes.py" "@bp.route('/api/page-snap')")
  A6=$(count_in "$APP/na_routes.py" 'def _report_payload():')
  A7=$(count_in "$APP/na_routes.py" 'def _new_color_payload():')
  A8=$(count_in "$APP/static/app.js" "apiCall('/api/state-snap'")
  A9=$(count_in "$APP/templates/na_index.html" '/na/api/page-snap?kind=')
  [ "$A1" -ge 1 ] && ok "快照落盘/上云函数存在" || bad "page_snapshot_put 缺失"
  [ "$A2" -ge 1 ] && ok "快照读取回落函数存在" || bad "page_snapshot_get 缺失"
  [ "$A3" -ge 1 ] && ok "统一存储层已转发快照接口" || bad "common_store 未转发"
  [ "$A4" -ge 1 ] && ok "清洗看板共享快照接口存在" || bad "/api/state-snap 缺失"
  [ "$A5" -ge 1 ] && ok "新品/新色共享快照接口存在" || bad "/na/api/page-snap 缺失"
  [ "$A6" -ge 1 ] && ok "新品 payload 已抽公共函数" || bad "_report_payload 缺失"
  [ "$A7" -ge 1 ] && ok "新色 payload 已抽公共函数" || bad "_new_color_payload 缺失"
  [ "$A8" -ge 1 ] && ok "清洗前端已接共享快照" || bad "app.js 未接 state-snap"
  [ "$A9" -ge 2 ] && ok "新品/新色前端已接共享快照" || bad "na_index 未接 page-snap"
  echo "  提示: 快照 fp 与业务数据指纹同源，不匹配就地重建；OSS 不可用时自动回落 ECS 本地盘。"
else
  bad "4.39 自查跳过：关键文件缺失"
fi

say "4.40 红线价历史期懒加载自查（2026-12-10 P1）"
_RL="$APP/redline_app/index.html"
if [ -f "$_RL" ] && [ -f "$APP/redline_store.py" ]; then
  B1=$(count_in "$_RL" 'queryPeriodsMeta: async function ()')
  B2=$(count_in "$_RL" 'periodMetas = await Cloud.queryPeriodsMeta()')
  B3=$(count_in "$_RL" 'function ensurePeriodRows()')
  B4=$(count_in "$_RL" 'p.rowCount || ((p.rows || []).length)')
  B5=$(count_in "$APP/redline_store.py" "'row_count': len(o.get('rows') or [])")
  [ "$B1" -ge 1 ] && ok "轻量期次清单接口存在" || bad "queryPeriodsMeta 缺失"
  [ "$B2" -ge 1 ] && ok "首屏只读期次 meta" || bad "首屏仍在拉全量期次"
  [ "$B3" -ge 1 ] && ok "历史期明细懒加载函数存在" || bad "ensurePeriodRows 缺失"
  [ "$B4" -ge 1 ] && ok "结果签名兼容 meta-only 期次" || bad "签名未兼容 rowCount"
  [ "$B5" -ge 1 ] && ok "后端期次 meta 写入行数" || bad "row_count 缺失"
  echo "  提示: 首屏不再下载 8 期明细；点「趋势分析」时才拉，会话内只拉一次。"
else
  bad "4.40 自查跳过：红线页或 redline_store.py 缺失"
fi

say "4.41 SKU 明细服务端分页自查（2026-12-10 P1）"
if [ -f "$APP/app.py" ] && [ -f "$APP/static/app.js" ]; then
  C1=$(count_in "$APP/app.py" "@app.route('/api/state-page'")
  C2=$(count_in "$APP/app.py" "@app.route('/api/state-export'")
  C3=$(count_in "$APP/app.py" "def _state_page_filter(body)")
  C4=$(count_in "$APP/app.py" "'row_count': len(rows)")
  C5=$(count_in "$APP/static/app.js" 'serverSide: true')
  C6=$(count_in "$APP/static/app.js" "apiCall('/api/state-page'")
  C7=$(count_in "$APP/static/app.js" 'cols.push({ data: HEADER.length, visible: false')
  C8=$(count_in "$APP/static/app.js" "function saveAnomaly(row, status, note)")
  [ "$C1" -ge 1 ] && ok "服务端分页接口存在" || bad "/api/state-page 缺失"
  [ "$C2" -ge 1 ] && ok "服务端导出接口存在" || bad "/api/state-export 缺失"
  [ "$C3" -ge 1 ] && ok "前后台共用过滤口径存在" || bad "_state_page_filter 缺失"
  [ "$C4" -ge 1 ] && ok "首屏 payload 不再下发全量行" || bad "rows 未从首屏移除"
  [ "$C5" -ge 1 ] && ok "DataTables 已切 serverSide" || bad "仍是浏览器全量渲染"
  [ "$C6" -ge 1 ] && ok "前端分页请求已接线" || bad "state-page 未接线"
  [ "$C7" -ge 1 ] && ok "隐藏列携带原始行号" || bad "异常确认失去行定位"
  [ "$C8" -ge 1 ] && ok "异常确认按行对象保存" || bad "saveAnomaly 签名未改"
  echo "  提示: 筛选/搜索/排序/分页均走后端；导出按当前条件由服务端生成 CSV。"
else
  bad "4.41 自查跳过：app.py 或 app.js 缺失"
fi

say "4.42 SKU 导出改浏览器原生下载自查（2026-12-16 P1）"
if [ -f "$APP/app.py" ] && [ -f "$APP/static/app.js" ]; then
  C1=$(count_in "$APP/app.py" "request.form.get('payload')")
  C2=$(count_in "$APP/app.py" "suffix = '全部' if scope == 'all' else '筛选后'")
  C3=$(count_in "$APP/static/app.js" "form.id = '__stateExportForm'")
  C4=$(count_in "$APP/static/app.js" "form.target = frame.name")
  C5=$(count_in "$APP/static/app.js" "form.elements.payload.value = JSON.stringify(body)")
  C6=$(count_in "$APP/static/app.js" "form.submit()")
  # 旧卡死路径必须彻底移除（fetch + r.blob 下载）
  C7=$(count_in "$APP/static/app.js" "await r.blob()")
  [ "$C1" -ge 1 ] && ok "后端兼容 form payload 通道" || bad "form payload 未兼容"
  [ "$C2" -ge 1 ] && ok "文件名按 scope 区分全部/筛选" || bad "导出文件名未区分 scope"
  [ "$C3" -ge 1 ] && ok "隐藏 form 已创建" || bad "原生下载 form 缺失"
  [ "$C4" -ge 1 ] && ok "响应落在隐藏 iframe" || bad "iframe target 未设"
  [ "$C5" -ge 1 ] && ok "筛选条件写入 payload" || bad "payload 未写入"
  [ "$C6" -ge 1 ] && ok "触发原生提交" || bad "form.submit 缺失"
  [ "$C7" -eq 0 ] && ok "旧 fetch blob 卡死路径已移除" || bad "仍在用 fetch blob 下载"
  echo "  提示: 导出改浏览器原生下载，11MB 响应由下载管理器接管，可看进度/可取消；"
  echo "        企业微信内置浏览器不再卡「正在服务端生成 CSV…」。JSON 通道保留兼容。"
else
  bad "4.42 自查跳过：app.py 或 app.js 缺失"
fi

say "4.43 调拨凑车模块（第6模块）自查（2026-12-16）"
if [ -f "$APP/alloc_routes.py" ] && [ -f "$APP/app.py" ] \
   && [ -f "$APP/templates/console_index.html" ] && [ -f "$APP/na_routes.py" ]; then
  # ① alloc 文件齐全（后端蓝图 + 前端 5 件，其中 alloc_app.js 为可选内联）
  A1=$(count_in "$APP/alloc_routes.py" "bp = Blueprint('alloc'")
  F1=0; for f in alloc_app/index.html static/loadcalc_engine.js static/loadcalc_worker.js static/alloc_adapter.js static/alloc_app.js; do
    [ -f "$APP/$f" ] && F1=$((F1+1)) || bad "前端文件缺失: $f"
  done
  [ "$A1" -ge 1 ] && ok "alloc_routes 蓝图存在" || bad "alloc_routes 蓝图缺失"
  [ "$F1" -eq 5 ] && ok "调拨凑车前端 5 个必需文件齐全" || bad "前端必需文件不齐($F1/5)"

  # ② console 侧栏仅 admin 渲染 alloc 入口；sub 视图段不得出现
  N1=$(count_in "$APP/templates/console_index.html" 'data-view="alloc"')
  N2=$(count_in "$APP/templates/console_index.html" "data-src=\"/alloc/?embed=1")
  [ "$N1" -ge 1 ] && [ "$N2" -ge 1 ] && ok "侧栏第 6 项 alloc 入口存在" || bad "侧栏 alloc 入口缺失"
  # 简单静态断言：alloc 项须夹在 {% if is_admin %} 块内（附近能搜到条件）
  if grep -F 'data-view="alloc"' "$APP/templates/console_index.html" | grep -q 'alloc'; then
    ok "alloc 入口在模板内（需人工复核位于 is_admin 块内，sub 无入口）"
  fi

  # ③ ASSET_VER 列表扩展到 12 个文件（含 5 个 alloc 前端）
  V1=$(count_in "$APP/app.py" "'alloc_app/index.html'")
  V2=$(count_in "$APP/app.py" "'static/loadcalc_engine.js'")
  V3=$(count_in "$APP/app.py" "'static/loadcalc_worker.js'")
  V4=$(count_in "$APP/app.py" "'static/alloc_adapter.js'")
  V5=$(count_in "$APP/app.py" "'static/alloc_app.js'")
  VN=$((V1+V2+V3+V4+V5))
  [ "$VN" -ge 5 ] && ok "ASSET_VER 已纳入 5 个 alloc 前端文件（7→12）" || bad "ASSET_VER 未扩展($VN/5)"

  # ④ /alloc/api 全 admin 守卫 + 数据源注册(1专属需求卡+2共享卡) + 快照通道
  #    2026-12-16: 库存/尺寸改读共享 inventory/sku_dims，专属 alloc_stock/alloc_dims 卡废弃。
  G1=$(count_in "$APP/alloc_routes.py" "auth.current_role()")
  G2=$(count_in "$APP/alloc_routes.py" "page_snapshot_put")
  G3=$(count_in "$APP/na_routes.py" "'id': 'alloc_demand'")
  G4=$(count_in "$APP/alloc_routes.py" "'alloc_stock': 'inventory'")
  G5=$(count_in "$APP/alloc_routes.py" "'alloc_dims': 'sku_dims'")
  G6=$(count_in "$APP/app.py" "from alloc_routes import bp as alloc_bp")
  G7=$(count_in "$APP/alloc_routes.py" "/api/special-demand")
  G8=$(count_in "$APP/static/alloc_adapter.js" "buildSpecialMap")
  G9=$(count_in "$APP/alloc_app/index.html" "specialPanel")
  [ "$G1" -ge 1 ] && ok "alloc 蓝图有 current_role 鉴权守卫" || bad "alloc 接口无 admin 守卫"
  [ "$G2" -ge 1 ] && ok "alloc 快照走 page_snapshot_put" || bad "alloc 快照通道缺失"
  [ "$G3" -ge 1 ] && ok "alloc 需求表专属卡已注册" || bad "alloc 需求表卡缺失"
  [ "$G4" -ge 1 ] && [ "$G5" -ge 1 ] && ok "alloc 库存/尺寸改读共享卡(inventory/sku_dims)" || bad "alloc 共享卡映射缺失"
  [ "$G6" -ge 1 ] && ok "alloc_bp 已在 app.py 注册" || bad "alloc_bp 未注册"
  [ "$G7" -ge 1 ] && ok "特殊需求指定仓 API 已部署" || bad "特殊需求指定仓 API 缺失"
  [ "$G8" -ge 1 ] && [ "$G9" -ge 1 ] && ok "特殊需求可编辑页面+适配层已部署" || bad "特殊需求前端缺失"
  echo "  提示: alloc 仅 admin 可见；需求表专属卡+库存清单/SKU尺寸信息共享卡在【系统设置→数据源管理】上传；计算在浏览器 Worker，后端不重算。"
  echo "  提示: 特殊需求在调拨页内展开维护（服务端共享）；更换需调拨需求表后清单自动清空。"
else
  bad "4.43 自查跳过：alloc 后端文件或 app.py/console_index.html/na_routes.py 缺失"
fi

say "4.44 入口收敛到根路径 / + 凑车去上传定位（2026-12-17）"
H1=$(count_in "$APP/app.py" "@app.route('/')")
H2=$(count_in "$APP/app.py" "@app.route('/clean')")
H3=$(count_in "$APP/app.py" "console_closed")
H4=$(count_in "$APP/templates/console_index.html" 'data-src="/clean?embed=1')
H5=$(count_in "$APP/static/alloc_app.js" "na-console-nav")
H6=$(count_in "$APP/templates/console_index.html" "na-focus-source")
H7=$(count_in "$APP/templates/na_index.html" "focusSourceCard")
H8=$(count_in "$APP/templates/na_index.html" "na-focus-source")
H9=$(count_in "$APP/templates/login.html" "location.href = '/'")
[ "$H1" -ge 1 ] && ok "app.py 根路径 / 已是工作台" || bad "根路径未挂工作台"
[ "$H2" -ge 1 ] && ok "清洗看板改挂 /clean" || bad "缺少 /clean 路由，工作台清洗 iframe 会 404"
[ "$H3" -ge 1 ] && ok "旧 /console 入口显式关闭(404)" || bad "/console 未关闭"
[ "$H4" -ge 1 ] && ok "工作台清洗 iframe 指向 /clean" || bad "清洗 iframe 仍指向根路径会自嵌"
[ "$H5" -ge 1 ] && ok "凑车去上传改 postMessage 协议" || bad "凑车去上传仍是整页跳出"
[ "$H6" -ge 1 ] && [ "$H7" -ge 1 ] && [ "$H8" -ge 1 ] && ok "切系统设置+定位数据源卡片链路就位" || bad "数据源卡片定位链路缺失"
[ "$H9" -ge 1 ] && ok "登录成功跳根路径 /（login.html 已拉取）" || bad "login.html 仍是旧跳转 /console，登录后会 404——检查是否漏拉 login.html"
echo "  提示: 入口=http://47.83.129.85:8092（根路径）；/console 已关闭；清洗看板 /clean。"
echo "  提示: 凑车页缺数据源点「去上传」→ 留工作台切系统设置并高亮对应卡片，不再跳出丢导航。"

say "4.45 凑车优先选仓开关（2026-12-17）"
J1=$(count_in "$APP/static/alloc_adapter.js" "function fillScore")
J2=$(count_in "$APP/static/alloc_adapter.js" "whLoad")
J3=$(count_in "$APP/static/alloc_app.js" "prefer_fill_truck: true")
J4=$(count_in "$APP/alloc_app/index.html" 'id="preferFill"')
J5=$(count_in "$APP/static/alloc_app.js" "preferFill: state.params.prefer_fill_truck !== false")
[ "$J1" -ge 1 ] && [ "$J2" -ge 1 ] && ok "凑车打分+仓内累计体积算法已部署" || bad "凑车优先选仓适配层缺失"
[ "$J3" -ge 1 ] && [ "$J4" -ge 1 ] && [ "$J5" -ge 1 ] && ok "默认开+页面开关+计算传入已部署" || bad "凑满开关未接通"
echo "  提示: 调拨页参数区「优先凑满选仓」默认勾选；关掉跑一次可对比旧逻辑。"

say "4.46 调拨看板/异常页/导出4表（2026-12-17）"
K1=$(count_in "$APP/static/alloc_adapter.js" "function buildBoardModel")
K2=$(count_in "$APP/static/alloc_adapter.js" "function boardSummary")
K3=$(count_in "$APP/static/alloc_adapter.js" "function boardToLines")
K4=$(count_in "$APP/static/alloc_app.js" "function renderBoard")
K5=$(count_in "$APP/static/alloc_app.js" "function recomputeFromBoard")
K6=$(count_in "$APP/alloc_app/index.html" 'id="boardHost"')
K7=$(count_in "$APP/static/alloc_app.js" "function buildBoardSheet")
K8=$(count_in "$APP/static/alloc_app.js" "本仓调拨数量")
K9=$(count_in "$APP/static/alloc_app.js" "reason_text")
K10=$(count_in "$APP/static/alloc_app.js" "function renderSpecialDiag")
[ "$K1" -ge 1 ] && [ "$K2" -ge 1 ] && [ "$K3" -ge 1 ] && ok "看板模型/校验/转lines 纯函数已部署" || bad "看板适配层缺失"
[ "$K4" -ge 1 ] && [ "$K5" -ge 1 ] && [ "$K6" -ge 1 ] && ok "可编辑调拨看板页面+按看板重算已部署" || bad "看板前端缺失"
[ "$K7" -ge 1 ] && [ "$K8" -ge 1 ] && ok "导出精简4表(看板/明细)已部署" || bad "导出4表未生效"
[ "$K9" -ge 1 ] && ok "异常页大白话原因(reason_text)已部署" || bad "异常页原因文案缺失"
[ "$K10" -ge 1 ] && ok "特殊需求清单仓库核对诊断已部署" || bad "特殊清单核对缺失"
echo "  提示: 调拨页新增「调拨看板」页签：改单元格后可点「按看板重算凑车」；特殊指定仓之外/无库存仓显示🔒不可编辑；导出为4个表。"

say "4.47 调拨凑车·线下凑车表导入（2026-12-17）"
L1=$(count_in "$APP/static/alloc_adapter.js" "function parseOfflineBoardRows")
L2=$(count_in "$APP/static/alloc_app.js" "function applyOfflineImport")
L3=$(count_in "$APP/static/alloc_app.js" "function showImportReport")
L4=$(count_in "$APP/static/alloc_app.js" "function runBoardRecompute")
L5=$(count_in "$APP/alloc_app/index.html" 'id="btnImportBoard"')
L6=$(count_in "$APP/alloc_app/index.html" 'id="importBoardFile"')
L7=$(count_in "$APP/static/alloc_app.js" "parseOfflineBoardRows(rows, model)")
L8=$(count_in "$APP/alloc_app/index.html" 'id="importReport"')
[ "$L1" -ge 1 ] && ok "导入解析器 parseOfflineBoardRows 已部署" || bad "导入解析器缺失"
[ "$L2" -ge 1 ] && [ "$L3" -ge 1 ] && ok "导入入口/报告/自动重算已部署" || bad "导入前端缺失"
[ "$L4" -ge 1 ] && ok "看板重算支持无结果导入场景" || bad "runBoardRecompute 缺失"
[ "$L5" -ge 1 ] && [ "$L6" -ge 1 ] && [ "$L8" -ge 1 ] && ok "导入按钮+文件选择+报告区已部署" || bad "导入 UI 缺失"
[ "$L7" -ge 1 ] && ok "导入→看板草稿→重算链路已接线" || bad "导入链路未接线"
echo "  提示: 调拨页「导入线下凑车表」：第1列 SKU，之后每两列一组「仓库(编码/名称)+调拨数量」；超库存格保留标红阻断重算。"

say "4.48 调拨凑车·线下凑车表两个入口（入口2只测算账面体积m³，2026-12-17）"
M1=$(count_in "$APP/static/alloc_adapter.js" "function estimateOfflineBookCars")
M2=$(count_in "$APP/static/alloc_app.js" "function applyOfflineMeasure")
M3=$(count_in "$APP/static/alloc_app.js" "function showMeasureReport")
M4=$(count_in "$APP/static/alloc_app.js" "function exportMeasureXlsx")
M5=$(count_in "$APP/alloc_app/index.html" 'id="btnMeasureBoard"')
M6=$(count_in "$APP/alloc_app/index.html" 'id="measureBoardFile"')
M7=$(count_in "$APP/alloc_app/index.html" 'id="measureReport"')
M8=$(count_in "$APP/static/alloc_app.js" "A.estimateOfflineBookCars(parsed.draft, model)")
[ "$M1" -ge 1 ] && ok "账面体积测算纯函数 estimateOfflineBookCars 已部署" || bad "账面体积测算纯函数缺失"
[ "$M2" -ge 1 ] && [ "$M3" -ge 1 ] && ok "测算入口/报告(不改看板与方案)已部署" || bad "测算前端缺失"
[ "$M4" -ge 1 ] && ok "测算表导出(汇总/按仓/按车/忽略项)已部署" || bad "测算导出缺失"
[ "$M5" -ge 1 ] && [ "$M6" -ge 1 ] && [ "$M7" -ge 1 ] && ok "测算按钮+文件选择+报告区已部署" || bad "测算 UI 缺失"
[ "$M8" -ge 1 ] && ok "导入解析→账面测算链路已接线" || bad "测算链路未接线"
echo "  提示: 两个入口同一份线下表——「导入线下凑车表」=按当前逻辑替换看板并自动重算；「测算线下账面体积m³」=只按账面体积模拟装车(≤88拆车/≥75达标)，出每仓每车账面体积报告+可导出，不改当前方案。"

say "4.49 线下凑车表宽表兼容（仓库名写在表头，2026-12-18）"
N1=$(count_in "$APP/static/alloc_adapter.js" "report.layout = 'header'")
N2=$(count_in "$APP/static/alloc_adapter.js" "c.qtyIdx = best")
N3=$(count_in "$APP/static/alloc_adapter.js" "function isGenericWhHeader")
N4=$(count_in "$APP/static/alloc_app.js" "function importLayoutNote")
N5=$(count_in "$APP/static/alloc_app.js" "当前可用仓库编码")
N6=$(count_in "$APP/alloc_app/index.html" "宽表（推荐")
N7=$(count_in "$APP/static/alloc_adapter.js" "opts.skipOverDemand")
N8=$(count_in "$APP/static/alloc_app.js" "function buildMeasureModel")
N9=$(count_in "$APP/static/alloc_app.js" "skuScope: built.scope")
NA=$(count_in "$APP/static/alloc_adapter.js" "function pickQty")
[ "$N1" -ge 1 ] && [ "$N3" -ge 1 ] && ok "宽表(表头仓库名)识别已部署" || bad "宽表识别缺失"
[ "$N2" -ge 1 ] && ok "数量列自动定位(同列/相邻调拨数量列)已部署" || bad "数量列定位缺失"
[ "$N4" -ge 1 ] && [ "$N5" -ge 1 ] && ok "识别格式提示+可用仓库编码诊断已部署" || bad "格式/仓库诊断缺失"
[ "$N6" -ge 1 ] && ok "页面格式说明已更新(两种版式)" || bad "格式说明未更新"
[ "$N7" -ge 1 ] && [ "$N8" -ge 1 ] && [ "$N9" -ge 1 ] && ok "测算覆盖整张线下表(额外SKU取尺寸表体积)已部署" || bad "测算全表口径缺失"
[ "$NA" -ge 1 ] && ok "每行数量列回退(混用两种列位)已部署" || bad "数量列回退缺失"
echo "  提示: 线下表若为「仓库名写在表头」的宽表，数量写在仓库名列或相邻「调拨数量」列均可自动识别；行式(每行仓库+数量)仍兼容。测算入口覆盖整张表，导入入口仍只写需求SKU看板。"

say "4.50 日常待办模块（第7模块，仅管理员可查看/使用，2026-12-22）"
T1=$(count_in "$APP/todo_routes.py" "url_prefix='/todo'")
T2=$(count_in "$APP/todo_routes.py" "def _visible")
T3=$(count_in "$APP/todo_app/index.html" "日常待办")
T4=$(count_in "$APP/todo_app/index.html" "投广规划")
T5=$(count_in "$APP/todo_app/index.html" "跟进备注")
T6=$(count_in "$APP/templates/console_index.html" 'data-view="todo"')
T7=$(count_in "$APP/auth.py" "def current_user")
T8=$(count_in "$APP/app.py" "todo_routes")
T9=$(count_in "$APP/todo_notify.py" "def build_message")
TA=$(count_in "$APP/app.py" "'todo_app/index.html'")
TV1=$(count_in "$APP/todo_app/index.html" 'id="viewSwitch"')
TV2=$(count_in "$APP/todo_app/index.html" 'function renderBoard')
TV3=$(count_in "$APP/todo_app/index.html" 'function renderTimeline')
TV4=$(count_in "$APP/todo_app/index.html" 'data-view="timeline"')
TS1=$(count_in "$APP/todo_app/index.html" 'id="edSubList"')
TS2=$(count_in "$APP/todo_app/index.html" 'data-act="subdone"')
TS3=$(count_in "$APP/todo_app/index.html" 'id="edCollabText"')
TS4=$(count_in "$APP/todo_routes.py" '/api/subitem')
TA1=$(count_in "$APP/todo_routes.py" "仅管理员可访问日常待办")
TA2=$(count_in "$APP/todo_routes.py" "_NO_ACCESS_HTML")
TA3=$(count_in "$APP/todo_app/index.html" "仅管理员可查看")
TA4=$(grep -n 'data-view="todo"' "$APP/templates/console_index.html" | head -1 | cut -d: -f1)
TA5=$(grep -n '{% if is_admin %}' "$APP/templates/console_index.html" | head -1 | cut -d: -f1)
[ "$T1" -ge 1 ] && [ "$T2" -ge 1 ] && ok "待办蓝图已挂载 /todo（含个人待办可见性控制）" || bad "todo_routes.py 未部署"
[ "$T3" -ge 1 ] && [ "$T4" -ge 1 ] && [ "$T5" -ge 1 ] && ok "待办页面已部署（三类×工作内容/跟进备注）" || bad "todo_app/index.html 未部署"
[ "$TV1" -ge 1 ] && [ "$TV2" -ge 1 ] && [ "$TV3" -ge 1 ] && [ "$TV4" -ge 1 ] && ok "待办三种视图（列表/看板/时间轴）已部署" || bad "待办视图切换缺失（todo_app/index.html 未拉到新版?）"
[ "$TS1" -ge 1 ] && [ "$TS2" -ge 1 ] && [ "$TS3" -ge 1 ] && [ "$TS4" -ge 1 ] && ok "待办子记录(可单独完结)+协同人员自由填写已部署" || bad "待办子记录/协同自由编辑缺失（todo_app/index.html 或 todo_routes.py 未拉到新版?）"
[ "$T6" -ge 1 ] && ok "工作台左侧已加「日常待办」入口" || bad "console 待办入口缺失"
if [ -n "$TA4" ] && [ -n "$TA5" ] && [ "$TA4" -gt "$TA5" ]; then ok "待办入口位于 is_admin 判断之内（仅管理员可见）"; else bad "待办入口未收进 is_admin（console_index.html 可能是旧版）"; fi
[ "$TA1" -ge 1 ] && [ "$TA2" -ge 1 ] && ok "待办蓝图已限制仅管理员（非管理员 403 提示页/接口拒绝）" || bad "待办管理员守卫缺失（todo_routes.py 未拉到新版?）"
[ "$TA3" -ge 1 ] && ok "待办页面含仅管理员可查看提示/兜底" || bad "待办页面管理员提示缺失"
[ "$T7" -ge 1 ] && [ "$T8" -ge 1 ] && [ "$TA" -ge 1 ] && ok "身份(user)+蓝图注册+版本号清单已更新" || bad "待办接线缺失(app.py/auth.py 未拉到新版?)"
[ "$T9" -ge 1 ] && ok "企微提醒脚本 todo_notify.py 已部署" || bad "todo_notify.py 未部署"
# 定时任务：每 10 分钟检查一次（脚本内部按页面「提醒设置」的时间窗口+当天去重；幂等写入）
if command -v crontab >/dev/null 2>&1; then
  ( crontab -l 2>/dev/null | grep -v 'todo_notify.py' ; echo '*/10 * * * * cd /opt/sku-spu && /usr/bin/python3 todo_notify.py >> /var/log/todo_notify.log 2>&1' ) | crontab - 2>/dev/null \
    && ok "已确保待办提醒 crontab（每10分钟检查；实际发送时间以页面「提醒设置」为准）" \
    || warn "crontab 写入失败，请手动执行：*/10 * * * * cd /opt/sku-spu && /usr/bin/python3 todo_notify.py >> /var/log/todo_notify.log 2>&1"
else
  warn "未找到 crontab 命令；如需企微提醒请手动配置：*/10 * * * * cd /opt/sku-spu && /usr/bin/python3 todo_notify.py >> /var/log/todo_notify.log 2>&1"
fi
echo "  提示: 工作台左侧「📝 日常待办」仅管理员角色可见（运营等子账号不显示入口，直接访问 /todo 返回 403）；页面默认「列表」视图，顶部可切「看板 / 时间轴」（记住上次选择）；待办可加子记录并单独勾选完结（父状态按子项自动汇总）；协同人员可自由填写任意人名；个人待办仅创建人可见；企微到期提醒在页面右上「提醒设置」(仅管理员) 里填群机器人 Webhook。"

say "4.51 按当前数据源重算：运营清空不残留旧数据源值（2026-12-30）"
O1=$(count_in "$APP/na/process_script.py" "operator_group_manual")
O2=$(count_in "$APP/na/process_script.py" "manual_category")
O3=$(count_in "$APP/na_routes.py" "_fua.get(field)")
O4=$(count_in "$APP/na_routes.py" "field + '_manual'")
O5=$(count_in "$APP/templates/na_index.html" "if (!_fua.operator_group) delete snManual.operator_group;")
O6=$(count_in "$APP/templates/na_index.html" "r.operator_group_has_note ?")
[ "$O1" -ge 1 ] && [ "$O2" -ge 1 ] && [ "$O3" -ge 1 ] && [ "$O4" -ge 1 ] && [ "$O5" -ge 1 ] && [ "$O6" -ge 1 ] \
  && ok "重算仅沿用人工运营调整（旧数据源运营清空后随重算清空）" \
  || bad "运营重算口径未部署（na/process_script.py / na_routes.py / templates/na_index.html 未拉到新版?）"
echo "  提示: 清空款式表运营/运营组后点「按当前数据源重算」，旧数据源值不再兜底沿用；页面手工调整过的运营仍保留（含人工清空）。"

say "5. 子账号文件自查"
if [ -f "$APP/accounts.json" ]; then
  ok "找到 accounts.json（说明界面里保存过子账号）"
  # 只列账号名，不回显明文口令：部署截图/日志常常外发，避免泄露
  echo "  ---- 已保存的账号（口令已隐藏） ----"
  grep -o '"name"[[:space:]]*:[[:space:]]*"[^"]*"' "$APP/accounts.json" 2>/dev/null \
    | sed 's/.*:[[:space:]]*"/  - /; s/"$//' || true
  echo "  --------------"
else
  warn "accounts.json 不存在 —— 还没在「系统设置 → 账号设置」里成功保存过子账号"
  warn "请按：填名称密码 → 点「添加到列表」→ 点「保存（立即生效）」，看到绿色「已保存 N 个账号」才算成功"
fi

say "6. 若失败，看日志"
echo "  sudo journalctl -u sku-spu.service -n 40 --no-pager"
echo "  （常见：No module named 'pandas' → 安装依赖；No module named 'na_core' → 文件漏传；/na/ 404 → na 目录漏传）"
