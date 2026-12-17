# -*- coding: utf-8 -*-
"""
新色跟进判定内核 v2 (2026-09-18 与用户锁定)

母体三态 (按 store×SPU 互斥):
  ① 该店铺该 SPU 完全无 Listing 记录            → 跳过, 无新色
  ② 该店铺该 SPU 仅有"已删除"SKU(无在售/停售)  → 跳过, 无新色
  ③ 该店铺该 SPU 有 ≥1 个非已删除 SKU          → 进入新色判定

判定内核 (仅情形③):
  Amazon 已上架基准 = 在售 ∪ 停售  (停售计入, 已删除排除)
  Walmart 已上架基准 = PUBLISHED ∪ UNPUBLISHED (两者都算有链接, 对称套用母体三态)
  待上架新色 = (在仓[库存清单] + 在途[动态库存表] 出现的颜色) − 基准
            → 已删除 / 非PUBLISHED-UNPUBLISHED 颜色不算上架, 有货即列为待上架新色(含重新上架)

店铺口径: 分店铺判定 (A店已上/ B店未上 → B店仍算新色)
对比粒度: 颜色级 (复用 extract_spu_from_sku + parse_sku_color_suffix, 去掉 A/B/C 包裹后缀)

v3 (2026-09-21 与用户确认):
  1) 套件链路固定为「上架SKU(平台MSKU) → SKU平台信息表 按 店铺+14K货号 查子件(成员货品)」
     例: HulalahomeDeco-US / BCRB1854-BLK-AB-S2-DEM1
         → US-Amazon-HLLdeco-KH 子件 BCRB1854-BLK-B + BCRB1854-BLK-A
         → 该店 BCRB1854-BLK-B / BCRB1854-BLK-A 视为已上架
     Walmart 上架表店铺直接对应套件表 US-Walmart
  2) 展示维度: 新色(未上架) 按「库存SKU」维度一行;
     已上架 按「上架SKU + 库存SKU」维度一对一行 (同一库存SKU挂多个平台SKU时展开多行)
  3) 店铺显示名: HLLdeco→DECO / Home Nest→HN / Urban→Urban / XYT→XYT / JYT→JYT / US-Walmart→Walmart

v4 (2026-09-21 颜色档案 archive-first, 与用户确认):
  颜色判定只认「系统存档」, 不再做任何自动猜测:
    ① 颜色档案 = 内置种子(color_dict_seed.py, 2026-09-21 用户核对表281条确认)
                 + 云端/本地 color_dict.json (网页端人工确认, 优先级更高)
    ② status=颜色   → 色码映射为规范色名(前后缀/规格前缀合并到本体色), 正常参与基准对比
    ③ status=非颜色 → 色码剔除, 不算新色 (明细行上架状态='非颜色', 灰色显示)
    ④ 档案中不存在的新颜色码 → 保留原码照常判定, 标记 颜色判定='待确认',
       汇总到 pending_colors, 网页端「颜色待确认」面板人工确认后存档,
       下次处理生效 → 除非人工调整, 判定始终沿用系统历史数据

v5 (2026-09-21 与用户确认):
  1) SPU 主行 = 一个 SPU × 一个店铺 (同SPU多店铺有上架 → 多条记录),
     新色数/新色列表/待上架SKU数 均按该店铺口径; 折叠展开只显示该店铺该SPU的SKU
  2) 店铺运营规则 (运营组/运营):
       Walmart        → 综合组-WLM · Chloris            (固定)
       XYT / JYT      → 品牌组 · MIA黄                   (固定)
       Urban          → 该SPU款式表「综合组-AMZ」行的运营 (运营组显示 综合组-AMZ)
       DECO / HN      → 该SPU款式表「非综合组-AMZ」行的运营 (软包组/板式组/品牌组…)
     占位: 「项目组」运营显示 '/'
     兜底① 该SPU款式表原值; 兜底② 本体SPU款式表完全无记录时, 用「上架SKU解析出的SPU」
           再查一遍 (如 BDJS0893-KB 的 Urban 上架SKU 是 BDJH0885-KB-xxx → 按 BDJH0885 取)

v6 (2026-10-06 与用户确认: 生命周期 / 淘汰 收敛):
  淘汰口径: 生命周期含「淘汰」 或 等于「下市期」 → 已淘汰 (死货/小黑屋/空值 不淘汰)
  生命周期取值优先级(按SKU): 动态库存表[在途] → 库存清单[在库, 有列才用] → 套件表[美国生命周期状态]
  1) 规则1(淘汰色): 在库/在途池里 生命周期已淘汰的 SKU → 标 上架状态='已淘汰', 不列为待上架新色
  2) 规则2(套件全员非淘汰): 库存SKU 若是某上架SKU(平台SKU)的套件成员, 其所属套件组(全部库存子SKU)
     必须全部非淘汰, 才算需要上架的新色; 否则标 上架状态='套件淘汰' (如 Z6LRSFBR0692-BGE-DEM1
     的成员 Z6SFXW0619-BGE-A / ZBRQX0201-IDG 任一淘汰 → 该新色不计入)
  3) 规则4(母体资格收紧): 已上架基准只计入「非删除 且 非淘汰」的颜色; 某 SPU×店铺 仅已删除 /
     仅淘汰 / 无有效在售 → baseline 为空 → 整行不进新色跟进 (自然也无需上架新色)
  4) 上架SKU 增加「后台状态」字段(原始 Listing/ItemReport 状态: 在售/停售/PUBLISHED/UNPUBLISHED…),
     供网页端「上架SKU 汇总」表格展示

v7 (2026-11-10 与用户确认: 转单后新色漏判修复):
  问题: 转单后库存 SKU 改名为 US-NS1916-OAK-XYA 这类「国家码前缀 + 新SPU + 渠道后缀」,
        Listing 仍挂旧母体 NSCL1710-*, 导致新色完全不进「待上架」。
  1) 颜色解析: extract_spu_from_sku 剥掉国家码前缀后, 同步剥掉 SKU 前缀再解析颜色;
        SPU 本身保留前缀时不动。-XYA/-QYA 渠道后缀按用户口径保留原码, 标「待确认」。
  2) SPU 归并: 从转单组自动推导「新名SPU → 母体SPU」, 款式表人工别名优先;
        只归并无上架记录、且不在款式表主SPU里的孤儿 SPU, 歧义组跳过。
  3) 口径不变: 转单组级覆盖 (group_listed_names / covered_transfer) 保持原样 ——
        US-NS1918-OAK-XYA 与已在售的 NSCL1389-CHE 同组, 仍判「已上架」, 不算新色。

v8 (2026-11-12: 数据源可诊断 + 多文件选取口径):
  用户反馈「SFAY1385 / BEAY1832 动态库存表里明明有新色, 系统没识别」时,
  本地用同一份数据复跑判定内核是可以识别的 —— 真正的高发原因是:
    a) ECS 上的 new_color_data.json 冻结快照没重跑/新色判定失败只打 WARNING, 页面仍在读旧快照;
    b) 同 pattern 存在多份文件, 旧口径 sorted()[0] 按字母序取第一份, 实际读到的是旧文件。
  1) _glob1 改为按 mtime 取最新一份 (并列时文件名倒序), 转单/款式表仍按原逻辑多文件合并;
  2) compute_new_colors() 返回 generated_at / source_files / source_rows / source_warnings,
     写进冻结快照, 网页端「本次判定所用数据源」直接显示实际文件名、修改时间与行数;
  3) /na/api/new-color 另附 snapshot_file_mtime (快照文件本身的磁盘更新时间),
     即使老快照没有 generated_at, 也能判断「处理并生成报告」有没有真的重写文件。

v8.1 (2026-11-12 傍晚: 判定整体失败的 dtype 兼容修复, 零业务口径变更):
  ECS 截图诊断栏报 `TypeError: agg function failed [how->min,dtype->object]`,
  冻结快照停在 2026-10-28 → 说明「动态库存表有新色但页面没识别」的真因是
  新色判定从那天起每次都整段失败(只打 WARNING), 根本没生成新快照, 不是判定逻辑。
  原因: 「预计到仓时间」列 = Excel 真日期 + 文本日期/占位符混排 → read_excel 推断
  为 object dtype, 而 pandas 2.x/3.x 的 `groupby.agg('min')` 不支持 object 列。
  修复: 去掉 `tr.groupby('SKU').agg(qty=..., eta=('预计到仓时间','min'))`,
  改为逐行归一成 'YYYY-MM-DD' 字符串后由 Python 取最早; 数量/库存量 `to_numeric`
  防文本数字被 sum 成拼接字符串。输出格式、求和口径、最早口径与原实现一致。
"""
import os
import glob
from datetime import datetime
from collections import defaultdict

import pandas as pd

# Listing 店铺名 → 套件文件店铺名 (+显示名)
AMAZON_STORE_MAP = {
    'HulalahomeDeco-US': ('US-Amazon-HLLdeco-KH', 'DECO'),
    'HOME NEST-US': ('US-Amazon-Home Nest-KH', 'HN'),
    'Urban Living-US': ('US-Amazon-Urban-KH', 'Urban'),
    'XYT HOME-US': ('US-Amazon-XYT-KH', 'XYT'),
    'JYT HOME STORE-US': ('US-Amazon-JYT-KH', 'JYT'),
}
WALMART_STORE = ('US-Walmart', 'Walmart')

# 店铺 key -> 显示名
STORE_LABELS = {v[0]: v[1] for v in AMAZON_STORE_MAP.values()}
STORE_LABELS[WALMART_STORE[0]] = WALMART_STORE[1]

# 店铺展示顺序
STORE_ORDER = ['DECO', 'HN', 'Urban', 'XYT', 'JYT', 'Walmart']

# 内置非颜色(配件)色码: SKU 色段为这些值时判定为非颜色, 不参与新色判定 (如 26SFXW0526-Hardware)
_BUILTIN_NON_COLORS = {'HARDWARE'}

# ---- 店铺运营规则 (2026-09-21 用户确认) ----
# 固定映射 (不查款式表)
STORE_FIXED_OP = {
    'Walmart': ('综合组-WLM', 'Chloris'),
    'XYT': ('品牌组', 'MIA黄'),
    'JYT': ('品牌组', 'MIA黄'),
}
# 非综合组-AMZ 中不代表真实运营组的取值 (取"非综合组-AMZ运营"时排除)
FAKE_GROUP = {'不上架', '已下架', '套组不上', '项目组'}
FAKE_OPERATOR = {'', '/', '-', '无', '待定', '不上架', '已下架', '套组不上'}

# ---- 颜色缩写 ↔ 全称 归一表 (2026-09-21 用户要求: 缩写与全称必须匹配上) ----
# 只映射到「档案里已存在的规范色名」, 不会自行发明新色名;
# 档案本身的映射优先级最高, 这里只兜住档案没写到的写法 (如库存SKU用全称 BEM0908-brown)。
STANDARD_COLOR_VARIANTS = {
    'BLACK': ['BLK', 'BLA', 'BLACK'],
    'WHITE': ['WHT', 'WHI', 'WHITE'],
    'BROWN': ['BRN', 'BRW', 'BROWN'],
    'DARK BROWN': ['DBN', 'DKBRN', 'DARK BROWN'],
    'REDDISH BROWN': ['RBR', 'REDDISH BROWN'],
    'LIGHT BROWN': ['LBR', 'LTBRN', 'LIGHT BROWN'],
    'GREY': ['GRY', 'GRAY', 'GREY'],
    'LIGHT GREY': ['LGR', 'LTGRY', 'LIGHT GREY', 'LIGHT GRAY'],
    'DARK GREY': ['DGR', 'DKYGRY', 'DARK GREY', 'DARK GRAY'],
    'BLUE GREY': ['BLUGY', 'BLUE GREY', 'BLUE GRAY'],
    'ALMOND GRAY': ['ALMOND GRAY', 'ALMGY'],
    'MOONLIGHT GRAY': ['MOONLIGHT GRAY', 'MLGY'],
    'CHARCOAL': ['CHC', 'CHA', 'CHR', 'CHARCOAL'],
    'IVORY': ['IVY', 'IVR', 'IVORY'],
    'IVORY TAUPE': ['IVORY TAUPE', 'IVTP'],
    'BEIGE': ['BGE', 'BEI', 'BEIGE'],
    'CREAM': ['CRM', 'CRE', 'CREAM'],
    'CAMEL': ['CML', 'CAMEL'],
    'CARAMEL': ['CAR', 'CML', 'CARAMEL'],
    'SILVER': ['SLV', 'SIL', 'SILVER'],
    'GOLDEN': ['GLD', 'GOD', 'GOLD', 'GOLDEN'],
    'BLUE': ['BLU', 'BLUE'],
    'NAVY': ['NVY', 'NAV', 'NAVY'],
    'GREEN': ['GRN', 'GREEN'],
    'DARK GREEN': ['DGN', 'DKG', 'DARK GREEN'],
    'MOSS': ['MOS', 'MOSS'],
    'SAGE': ['SGE', 'SAG', 'SAGE'],
    'RED': ['RD', 'RED'],
    'BURGUNDY': ['BUR', 'BURG', 'BURGUNDY'],
    'CORAL': ['CRL', 'COR', 'CORAL'],
    'PINK': ['PNK', 'PINK'],
    'PURPLE': ['PRP', 'PUR', 'PURPLE'],
    'YELLOW': ['YEL', 'YLW', 'YELLOW'],
    'ORANGE': ['ORG', 'ORN', 'ORANGE'],
    'TAN': ['TAN'],
    'TEAL': ['TEL', 'TEAL'],
    'CHOCOLATE': ['CHL', 'CHO', 'CHOCOLATE'],
    'COCOA': ['CCO', 'COCOA'],
    'ESPRESSO': ['ESP', 'ESPRESSO'],
    'MOCHA': ['MOC', 'MOCHA'],
    'CHARCOAL GREY': ['CHARCOAL GREY', 'CHGY'],
    'NATURAL': ['NAT', 'NATURAL'],
    'OATMEAL': ['OAT', 'OATMEAL'],
    'MUSTARD': ['MUS', 'MUSTARD'],
    'LINEN': ['LIN', 'LINEN'],
    'HONEY': ['HNY', 'HONEY'],
    'METALLIC': ['MTL', 'MET', 'METALLIC'],
    'PEWTER': ['PTR', 'PEW', 'PEWTER'],
    'BRONZE': ['BRZ', 'BRONZE'],
    'CHAMPAGNE': ['CHAMP', 'CHAMPAGNE'],
    'RUST': ['RST', 'RUST'],
    'TERRACOTTA': ['TER', 'TERRACOTTA'],
    'MULTI': ['MLT', 'MULTI'],
    'DAMASK': ['DMK', 'DAMASK'],
    'STRIPE': ['STR', 'STRIPE', 'STRIP'],
    'FLORAL': ['FLR', 'FLORAL'],
    'LEOPARD': ['LEO', 'LEOPARD'],
    'CHEETAH': ['CHT', 'CHEETAH'],
    'COWHIDE': ['COW', 'COWHIDE'],
    'BROCADE': ['BRC', 'BROCADE'],
    'JACOBEAN': ['JAC', 'JACOBEAN'],
    'MEDALLION': ['MED', 'MEDALLION'],
    'FLAMESTITCH': ['FLM', 'FLAMESTITCH'],
}


def store_label(store):
    return STORE_LABELS.get(store, store)


def store_rank(label):
    return STORE_ORDER.index(label) if label in STORE_ORDER else 99


def load_style_rows(base_dir):
    """读取款式表全量行: {SPU: [{'group','operator'}, ...]}
    同一 SPU 多行 = 该 SPU 归属多个运营组 (如 软包组/Cici + 综合组-AMZ/杨志怡),
    店铺运营规则需要按运营组分别取人, 故不能只用"一行一个SPU"的映射。"""
    import json as _json
    paths = [os.path.join(str(base_dir), '款式表_完整数据.json')]
    try:
        from process_script import BASE_DIR as _BD
        paths.append(os.path.join(str(_BD), '款式表_完整数据.json'))
    except Exception:
        pass
    for p in paths:
        if not p or not os.path.exists(p):
            continue
        try:
            data = _json.load(open(p, 'r', encoding='utf-8'))
        except Exception:
            continue
        out = defaultdict(list)
        for it in (data[1:] if isinstance(data, list) else []):
            if not isinstance(it, dict):
                continue
            spu = (it.get('spu') or '').strip()
            if not spu:
                continue
            op = (it.get('operator') or '').strip()
            if op == '/':
                op = ''
            out[spu].append({'group': (it.get('group') or '').strip(), 'operator': op})
        return out
    return {}


def make_store_op_resolver(style_rows, all_existing_map):
    """返回 resolve(spu, 店铺显示名, alt_spus=()) -> (运营组, 运营)

    Walmart / XYT / JYT : 固定人 (综合组-WLM·Chloris / 品牌组·MIA黄)
    Urban               : 取该 SPU 款式表里「综合组-AMZ」那条的运营
    DECO / HN           : 取该 SPU 款式表里「非综合组-AMZ」那条的运营 (板式组/软包组/品牌组…)
    占位运营组          : 「项目组」运营显示 '/'
    兜底①              : 该 SPU 在款式表的原值 (all_existing_map)
    兜底②              : 本体 SPU 在款式表完全无记录时, 用「上架SKU解析出的SPU」再查一遍
                          (2026-09-21 用户确认: 如 BDJS0893-KB 的 Urban 上架SKU 是 BDJH0885-KB-xxx
                           → 按 BDJH0885 的款式表记录取运营/运营组)
    """
    def _from_rows(rows, store_disp):
        if store_disp == 'Urban':
            cand = [r for r in rows if r['group'] == '综合组-AMZ'
                    and r['operator'] not in FAKE_OPERATOR]
            return ('综合组-AMZ', cand[0]['operator']) if cand else None
        if store_disp in ('DECO', 'HN'):
            pools = [
                # ① 真实运营组 (软包组/板式组/品牌组…)
                [r for r in rows if r['group'] != '综合组-AMZ'
                 and r['group'] not in FAKE_GROUP and r['operator'] not in FAKE_OPERATOR],
                # ② 放宽: 非综合组-AMZ 且有运营人
                [r for r in rows if r['group'] != '综合组-AMZ'
                 and r['operator'] not in FAKE_OPERATOR],
                # ③ 只剩「项目组」这类占位运营组: 运营组照显示, 运营用 '/' 占位
                #    (不上架/已下架/套组不上 不算候选, 交给 all_existing_map 兜底)
                [r for r in rows if r['group'] == '项目组'],
            ]
            for pool in pools:
                if pool:
                    g, o = pool[0]['group'], pool[0]['operator']
                    return (g, o or ('/' if g == '项目组' else ''))
            return None
        return None

    def _from_map(info):
        if not info:
            return None
        g = (info.get('group') or '').strip()
        o = (info.get('operator') or '').strip()
        if not g and not o:
            return None
        return (g, o or ('/' if g == '项目组' else ''))

    def resolve(spu, store_disp, alt_spus=()):
        fixed = STORE_FIXED_OP.get(store_disp)
        if fixed:
            return fixed
        hit = _from_rows(style_rows.get(spu) or [], store_disp)
        if hit:
            return hit
        hit = _from_map(all_existing_map.get(spu))
        if hit:
            return hit
        # 本体 SPU 款式表无记录 → 用「上架SKU解析出的SPU」再查
        for cand in alt_spus:
            if not cand or cand == spu:
                continue
            hit = _from_rows(style_rows.get(cand) or [], store_disp)
            if hit:
                return hit
            hit = _from_map(all_existing_map.get(cand))
            if hit:
                return hit
        return ('', '')

    return resolve


# ---- 颜色档案 (v4 archive-first) ----

def _read_local_color_dict(path):
    """读取本机 output/color_dict.json 镜像 (可能比云端更新)"""
    try:
        import json as _json
        with open(path, 'r', encoding='utf-8') as f:
            return _json.load(f)
    except Exception:
        return None


def _merge_dict_source(archive, data):
    if not isinstance(data, dict):
        return archive
    for k, v in (data.get('colors') or {}).items():
        if k and isinstance(v, dict):
            archive[str(k).strip().upper()] = {
                'name': str(v.get('name', '')).strip(),
                'status': v.get('status', '颜色'),
            }
    return archive


def load_color_archive(base_dir):
    """颜色档案 = 内置种子 + 云端 color_dict.json + 本机镜像 (人工确认, 覆盖种子)。

    合并顺序: 种子 → 云端 → 本机磁盘镜像 (后写覆盖)。
    本机镜像必须参与合并: Supabase 免费层「写入后 5-20s 读不到」,
    若只读云端, 用户在网页端确认颜色后立刻点「处理并生成报告」会读到旧档案,
    表现为「确认了却没生效」(2026-09-21 实测)。

    返回 {色码大写: {'name': 规范色名, 'status': '颜色'|'非颜色'}}
    """
    archive = {}
    try:
        from color_dict_seed import SEED_COLORS
        for k, v in SEED_COLORS.items():
            archive[str(k).strip().upper()] = {
                'name': str(v.get('name', '')).strip(),
                'status': v.get('status', '颜色'),
            }
    except Exception as e:
        print('[new_color_module] color seed load failed:', e)
    local_path = os.path.join(str(base_dir), 'output', 'color_dict.json')
    try:
        import cloud_store
        _merge_dict_source(archive, cloud_store.read_json(
            cloud_store.BUCKET_OUTPUTS, 'color_dict.json', local_path))
    except Exception as e:
        print('[new_color_module] color archive cloud load failed (fallback local/seed):', e)
    _merge_dict_source(archive, _read_local_color_dict(local_path))
    return archive


def load_transfer_groups(base_dir):
    """读取 转单*.xlsx (全部 sheet) —— 每行 = 同一实物 SKU 在不同工厂/渠道的不同名字(转单关系)。

    文件结构 (表头: 原商家SKU | 第一次转单 | 第二次转单 | 第三次转单 | 第四次转单 | 流通sku):
      同一行内的所有非空名字 = 同一个品(同颜色), 只是随工厂/渠道换名。
      行的第1列通常是原始名, 末列「流通sku」通常是当前在用名 —— 但语义上同行全部等价, 不区分角色。
      两个 sheet (增长/自营) 都读, 合并到同一套分组。

    返回 (sku_to_group: {SKU名: 组ID}, group_names: {组ID: set(SKU名)}) ; 无文件时返回 None。
    支持跨行传递合并: 若某名字同时出现在多行, 把这些行的组并成一组。
    """
    files = sorted(glob.glob(os.path.join(str(base_dir), '转单*.xlsx')))
    if not files:
        return None
    import openpyxl  # noqa: E402
    sku_to_group = {}
    group_names = {}
    next_gid = [0]

    def new_group(names):
        g = next_gid[0]
        next_gid[0] += 1
        group_names[g] = set(names)
        for n in names:
            sku_to_group[n] = g
        return g

    for f in files:
        wb = openpyxl.load_workbook(f, read_only=True, data_only=True)
        try:
            for ws in wb.worksheets:
                for row in ws.iter_rows(min_row=2, values_only=True):
                    names = []
                    for v in row:
                        if v is not None:
                            s = str(v).strip()
                            if s:
                                names.append(s)
                    if not names:
                        continue
                    existing = {sku_to_group[n] for n in names if n in sku_to_group}
                    if not existing:
                        new_group(names)
                    elif len(existing) == 1:
                        g = next(iter(existing))
                        for n in names:
                            if n not in sku_to_group:
                                sku_to_group[n] = g
                                group_names[g].add(n)
                    else:
                        # 跨行传递合并: 把多个已存在组合并为一个
                        g = min(existing)
                        for o in (existing - {g}):
                            for m in group_names.get(o, ()):
                                sku_to_group[m] = g
                                group_names[g].add(m)
                            group_names.pop(o, None)
                        for n in names:
                            if n not in sku_to_group:
                                sku_to_group[n] = g
                                group_names[g].add(n)
        finally:
            wb.close()

    if not sku_to_group:
        return None
    print('[new_color_module] 转单关系载入: 文件 %d 个, 分组 %d 组, 名称 %d 个'
          % (len(files), len(group_names), len(sku_to_group)))
    return sku_to_group, group_names


def _build_variant_index(archive):
    """构建「缩写/全称 → 规范色名」索引 (仅供档案未命中的写法归一)
    - 只归一为档案里已存在的规范色名, 不发明新色名
    - 歧义写法(如 CML 同时可指 CAMEL/CARAMEL)直接丢弃, 交回「待确认」
    返回: (规范色名集合, {写法: 规范色名})"""
    canon = {rec['name'].strip().upper() for rec in archive.values()
             if rec.get('status') == '颜色' and rec.get('name')}
    vmap = {}
    dup = set()
    for name, variants in STANDARD_COLOR_VARIANTS.items():
        if name not in canon:
            continue
        for v in variants:
            v = v.strip().upper()
            if v in vmap and vmap[v] != name:
                dup.add(v)
            vmap[v] = name
    for d in dup:
        vmap.pop(d, None)
    for c in canon:
        vmap.setdefault(c, c)   # 档案规范色名自身; 已被同义写法占用时不覆盖
    return canon, vmap


def _glob1(folder, pattern):
    """取同 pattern 下「最新修改」的一份 (2026-11-12)。

    历史口径是 sorted(glob)[0] 字母序第一份。用户重新上传动态库存表后, 若目录里还
    留着旧月份文件 (共享数据源、手工放文件等场景), 字母序第一份可能仍是旧文件 →
    判定读的是旧数据, 页面表现就是「动态库存表里明明有新色, 系统没识别出来」。
    上传链路会清理同 pattern 旧文件, 但这里仍以 mtime 兜底; 并列时用文件名倒序保证确定性。
    """
    hits = glob.glob(os.path.join(str(folder), pattern))
    if not hits:
        return None
    hits.sort(key=lambda p: (os.path.getmtime(p), p), reverse=True)
    return hits[0]


def _file_meta(path):
    """数据源文件的可读元信息, 供网页端「本次判定所用数据源」展示"""
    if not path:
        return None
    try:
        st = os.stat(path)
        return {
            'name': os.path.basename(str(path)),
            'mtime': datetime.fromtimestamp(st.st_mtime).strftime('%Y-%m-%d %H:%M:%S'),
            'size': st.st_size,
        }
    except OSError:
        return {'name': os.path.basename(str(path)), 'mtime': '', 'size': 0}


def _read_csv_any(path, **kw):
    """读 CSV, 自动兼容 utf-8-sig / utf-8 / gbk 编码

    上传的对照源 CSV 导出编码不固定 (Walmart/套件成员有时为 GBK),
    硬编码 encoding='utf-8-sig' 会抛 UnicodeDecodeError 导致整个新色判定失败。
    """
    last = None
    for enc in ('utf-8-sig', 'utf-8', 'gbk'):
        try:
            return pd.read_csv(path, encoding=enc, dtype=str, **kw).fillna('')
        except UnicodeDecodeError as e:
            last = e
    raise last


def _is_nondeleted(store, status):
    """非删除 = 已上架链接存在 (有资格作为母体, 且计入基准)"""
    if not status:
        return False
    if store == WALMART_STORE[0]:
        return status in ('PUBLISHED', 'UNPUBLISHED')
    return status in ('在售', '停售')


def compute_new_colors(base_dir, color_archive=None):
    """返回 dict:
       spu_rows:  [ {SPU,店铺,运营组,运营,已上架店铺,新色数,新色列表,待上架SKU数}, ... ]
                  一行 = 一个 SPU × 一个店铺 (同SPU多店铺有上架 → 多条记录, 2026-09-21 用户确认)
                  运营组/运营 按店铺规则取值 (Walmart/XYT/JYT 固定人; Urban 取综合组-AMZ; DECO/HN 取非综合组-AMZ)
       sku_rows:  [ {SPU,上架SKU,库存SKU,颜色,店铺,上架状态(已上架/未上架/非颜色),颜色判定,
                     在库库存,在途库存,在途最早预计到仓,库存状态,数量,预计到仓}, ... ]
                  展开用。已上架=「上架SKU+库存SKU」一对一行; 未上架(新色)=仅库存SKU(上架SKU为空);
                  非颜色=色码被档案判定为非颜色(不参与新色判定)
                  在库库存/在途库存 分开列出; 预计到仓 = 在途最早预计到仓时间
       new_colors: 仅未上架(待上架新色)行, 供导出/核对 (含 颜色判定 字段)
       pending_colors: [ {颜色码,SPU数,SKU数,新色行数,示例SKU,示例SPU,涉及店铺}, ... ]
                  档案中不存在、需人工确认的新颜色码 (网页端「颜色待确认」面板)
       warn_unmatched: [ (店铺, 未命中套件的非删除平台SKU, 状态), ... ]
       warn_unparse: [ (店铺, SKU, SPU, 状态), ... ]  (已上架SPU的在库/在途SKU无法解析颜色)
       generated_at / source_files / source_rows / source_warnings (v8): 本次判定实际使用的
           数据源文件名、修改时间、读入行数与多文件告警, 供网页端「本次判定所用数据源」展示
    """
    archive = color_archive if color_archive is not None else load_color_archive(base_dir)
    _canon_set, variant_map = _build_variant_index(archive)
    auto_mapped = defaultdict(set)   # 档案未命中但通过缩写/全称归一识别的原始码 -> 规范色名

    def map_color(raw):
        """原始色码 → (规范色名, 判定); 判定: '颜色'/'非颜色'/'待确认'/''"""
        if not raw:
            return '', ''
        t = str(raw).strip().upper()
        # 内置非颜色(配件)色码: 不进颜色档案也能直接判非颜色, 避免被当成待确认新色
        if t in _BUILTIN_NON_COLORS:
            return '', '非颜色'
        rec = archive.get(t)
        if rec:
            if rec.get('status') == '非颜色' or not rec.get('name'):
                return '', '非颜色'
            name = rec['name'].strip().upper()
            # 规范色名本身也过一遍归一 (档案里可能写成别名)
            return (variant_map.get(name, name), '颜色')
        # 档案未命中 → 缩写/全称归一 (BEM0908-brown ≡ BEM0908-BRN)
        c = variant_map.get(t)
        if c:
            # 仅当真正发生了写法变化才记入溯源 (自我映射如 CREAM→CREAM 不是"归一", 记录只会造成噪音)
            if c != t:
                auto_mapped[t].add(c)
            return (c, '颜色')
        return (t, '待确认')
    # ---- 定位文件 ----
    f_listing = _glob1(base_dir, '*Listing*.xlsx')
    f_wm = _glob1(base_dir, '*ItemReport*.csv')
    f_suite = _glob1(base_dir, '*套件成员*.csv')
    f_inv = _glob1(base_dir, '库存清单*.xlsx')
    f_transit = _glob1(base_dir, '动态库存表*.xlsx')
    missing = [n for n, p in [('Listing', f_listing), ('ItemReport', f_wm),
                              ('套件成员', f_suite), ('库存清单', f_inv),
                              ('动态库存表', f_transit)] if not p]
    if missing:
        raise FileNotFoundError('缺少数据文件: ' + ', '.join(missing))

    # ---- 数据源可诊断性 (v8, 2026-11-12) ----
    # 把「本次到底读了哪份文件」写进冻结快照, 页面直接显示; 排查「动态库存表有新色却没识别」
    # 时不必登录服务器翻目录。同 pattern 多份文件时明确告警, 避免旧文件被字母序选中。
    _generated_at = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    _src_specs = [
        ('listing', 'Listing 上架表', '*Listing*.xlsx', f_listing),
        ('item_report', 'Walmart ItemReport', '*ItemReport*.csv', f_wm),
        ('suite', '套件成员表', '*套件成员*.csv', f_suite),
        ('inventory', '库存清单(在库)', '库存清单*.xlsx', f_inv),
        ('transit', '动态库存表(在途)', '动态库存表*.xlsx', f_transit),
        ('transfer', '转单关系表', '转单*.xlsx', None),      # 多文件全读, 不取其一
        ('style', '款式表', '款式表*.xlsx', None),            # 由 process_script 通配读取
    ]
    _src_files = {}
    _src_warnings = []
    for _key, _label, _pat, _chosen in _src_specs:
        _hits = sorted(glob.glob(os.path.join(str(base_dir), _pat)))
        _src_files[_key] = {
            'label': _label,
            'pattern': _pat,
            'file': _file_meta(_chosen),
            'candidates': len(_hits),
            'candidate_names': [os.path.basename(p) for p in _hits[:10]],
        }
        if _chosen and len(_hits) > 1:
            _src_warnings.append(
                '%s 匹配到 %d 份，已按修改时间取最新一份「%s」；其余 %d 份未参与本次判定'
                % (_label, len(_hits), os.path.basename(_chosen), len(_hits) - 1))
            print('[new_color_module] 数据源警告: ' + _src_warnings[-1])

    # ---- 转单关系 (可选数据源) ----
    # 转单*.xlsx: 同一行的所有名字 = 同一实物 SKU (不同工厂/渠道换名), 往往落到不同 SPU。
    # 语义: 同组内任一名字在某店铺非删除非淘汰上架 → 全组该颜色都视为已上架 → 不算新色。
    _transfer = load_transfer_groups(base_dir)
    transfer_sku_to_group = (_transfer[0] if _transfer else {}) or {}
    transfer_group_names = (_transfer[1] if _transfer else {}) or {}
    _transfer_enabled = bool(transfer_sku_to_group)

    from process_script import (  # noqa: E402
        extract_spu_from_sku, parse_sku_color_suffix, load_existing_spu_list,
        _strip_country_prefix,
    )

    style = load_existing_spu_list()
    known_spus = set(style['spu_set']) | set(style['spu_to_aliases'].keys()) | set(style['alias_to_spu'].keys())
    alias_to_spu = dict(style['alias_to_spu'])
    # 转单组推导出的「新名SPU → 母体SPU」别名, 在 listing_status 读完后填充。
    # norm_spu 是闭包, 调用时才读取该字典, 因此这里先占位不存在时序问题。
    transfer_spu_alias = {}

    def norm_spu(spu):
        # 子件规则: 若该码本身就是款式表 A 列的独立 SPU (如套件 Z6SFRCCT0685 的子件
        # Z6SFXW0526 自己也是 SPU), 不再强行归并进套件 SPU —— 组合件与单件各自独立
        # 判新色 (不同 SPU 各自出待上架新色); 仅「非独立SPU的别名码」才归并到母体。
        if spu in style['spu_set']:
            return spu
        if spu in alias_to_spu:          # 款式表「新SPU-1/2/3」人工别名优先
            return alias_to_spu[spu]
        return transfer_spu_alias.get(spu, spu)   # 转单组自动归并兜底

    def sku_to_spu_color(sku):
        spu = extract_spu_from_sku(sku, known_spus)
        # 2026-11-10 修复: extract_spu_from_sku 会剥掉国家码前缀
        # (US-NS1916-OAK-XYA → NS1916), 但颜色解析原来仍拿原 SKU 去匹配 SPU,
        # 前缀对不上 → 颜色恒为空 → 转单新名 SKU 连明细行都不会生成。
        # SPU 不含前缀时同步剥掉 SKU 前缀再解析; SPU 本身保留前缀
        # (如 US-SA-SW-…) 时维持原样, 不影响既有口径。
        probe = sku
        if not (sku == spu or sku.startswith(spu)):
            probe = _strip_country_prefix(sku)
        color, _sfx = parse_sku_color_suffix(probe, spu)
        # -XYA / -QYA 等渠道后缀按用户口径保留原码, 由颜色档案判为「待确认」
        return norm_spu(spu), (color.upper() if color else '')

    # ---- 套件成员映射 (含生命周期) ----
    suite = _read_csv_any(f_suite)
    suite = suite[suite['成员货品'].str.strip() != '']
    suite_dedup = suite.drop_duplicates(subset=['店铺', '14K货号', '成员货品'])
    suite_members = defaultdict(set)
    suite_lc = {}                       # (store, 14K货号/平台SKU) -> 美国生命周期状态
    member_to_k14 = defaultdict(list)   # (store, 成员货品) -> [14K货号, ...] (成员可能跨多个货号)
    for _, r in suite_dedup.iterrows():
        st = r['店铺'].strip()
        k14 = r['14K货号'].strip()
        mem = r['成员货品'].strip()
        lc = str(r.get('美国生命周期状态', '') or '').strip()
        suite_members[(st, k14)].add(mem)
        if lc:
            suite_lc[(st, k14)] = lc
        member_to_k14[(st, mem)].append(k14)
    # ---- Listing 全量状态 (保留状态用于母体判定) ----
    listing_status = {}  # (store, platform_sku) -> status
    import openpyxl  # noqa: E402
    wb = openpyxl.load_workbook(f_listing, read_only=True)
    for row in wb.active.iter_rows(min_row=2, values_only=True):
        if not row or not row[0]:
            continue
        msku, status, shop = str(row[0]).strip(), str(row[1] or '').strip(), str(row[2] or '').strip()
        if shop not in AMAZON_STORE_MAP:
            continue
        store = AMAZON_STORE_MAP[shop][0]
        listing_status[(store, msku)] = status
    wb.close()
    wm = _read_csv_any(f_wm)
    # 2026-12-10 P1 防御: Walmart 槽位被传错文件(如套件成员表/红线价CSV)时,
    # 原代码 r['SKU'] 直接抛 KeyError:'SKU', 页面只显示看不懂的英文异常且整批新色判定失败。
    # 这里先校验必需列, 缺列就抛可读中文错误 —— 明确「哪个槽位、需要什么表头、实际收到什么」,
    # 让运营一眼知道去【系统设置→Walmart上架链接】重传正确的 Walmart ItemReport。
    _wm_cols = list(wm.columns)
    _wm_required = {'SKU', 'Publish Status'}
    if not _wm_required.issubset(set(_wm_cols)):
        _missing = sorted(_wm_required - set(_wm_cols))
        raise ValueError(
            'Walmart 上架链接数据源文件内容不对：缺少必需列 %s。'
            '该槽位需要 Walmart ItemReport（表头含 SKU、Publish Status、Lifecycle Status），'
            '实际读到的表头是 [%s]。'
            '常见原因：把「SKU平台信息套件成员货品体现」表误传到了 Walmart 槽位。'
            '请到【系统设置 → 数据源管理 → Walmart上架链接】重新上传正确的 ItemReport 后重跑。'
            % (', '.join(_missing), ', '.join(str(c) for c in _wm_cols[:12])))
    for _, r in wm.iterrows():
        sku = str(r['SKU'] or '').strip()
        if not sku:
            continue
        st = str(r['Publish Status'] or '').strip()
        listing_status[(WALMART_STORE[0], sku)] = st

    # ---- 转单组自动推导「新名SPU → 母体SPU」别名 (2026-11-10) ----
    # 背景: 转单后库存 SKU 改用新名 (US-NS1916-OAK-XYA), Listing 仍挂在旧母体
    # (NSCL1710-*)。两个 SPU 不同 → 新 SPU 名下没有已上架基准 → 真新色被整行跳过。
    # 款式表「新SPU-1」常写成 NSXY1916 之类, 与实际 SKU 前缀 NS1916 对不上,
    # 因此这里从转单组自动补一层别名; 款式表人工别名始终优先 (见 norm_spu)。
    # 安全边界: 只归并「款式表主SPU里没有、也没有任何上架记录」的孤儿 SPU;
    # 组内候选母体不唯一 (两边都已上架 / 都是独立主SPU) 时整组跳过, 不误并。
    listed_spus = set()
    for (_store, _k14) in listing_status:
        _s = extract_spu_from_sku(_k14, known_spus)
        if _s:
            listed_spus.add(_s)
    _amb = 0
    for _gid, _names in transfer_group_names.items():
        _spus = {extract_spu_from_sku(n, known_spus) for n in _names}
        _spus.discard('')
        if len(_spus) < 2:
            continue
        _mothers = sorted(s for s in _spus if s in listed_spus)
        if not _mothers:
            _mothers = sorted(s for s in _spus if s in style['spu_set'])
        if len(_mothers) != 1:
            _amb += 1
            continue
        _mother = _mothers[0]
        for _s in _spus - {_mother}:
            if _s in style['spu_set'] or _s in listed_spus or _s in alias_to_spu:
                continue
            transfer_spu_alias[_s] = _mother
    if transfer_spu_alias or _amb:
        print('[new_color_module] 转单 SPU 归并: 别名 %d 条, 歧义组跳过 %d 组'
              % (len(transfer_spu_alias), _amb))

    # ---- 在库 + 在途 池 (提前读取, 用于生命周期解析 + 后续建池) ----
    inv = pd.read_excel(f_inv, engine='openpyxl')
    # 2026-12-17: 库存清单首列表头可能是「名称」而非「SKU」(同一份表在调拨模块也叫「名称」)。
    # 统一 rename 成 SKU, 避免下方 inv['SKU'] 直接 KeyError / 全表读成空。
    if 'SKU' not in inv.columns and '名称' in inv.columns:
        inv = inv.rename(columns={'名称': 'SKU'})
    inv = inv[pd.notna(inv['SKU'])]
    tr = pd.read_excel(f_transit, engine='openpyxl')
    tr = tr[pd.notna(tr['SKU'])]
    tr['SKU'] = tr['SKU'].astype(str).str.strip()

    def _find_lifecycle_col(df):
        for c in df.columns:
            if '生命周期' in str(c):
                return c
        return None

    # 库存清单 生命周期状态 (在库, 有列才用)
    inv_lc = {}
    _lc_col = _find_lifecycle_col(inv)
    if _lc_col:
        for _, r in inv.iterrows():
            sku = str(r['SKU'] or '').strip()
            lc = str(r.get(_lc_col, '') or '').strip()
            if sku and lc:
                inv_lc[sku] = lc
    # 动态库存表 生命周期状态 (在途)
    transit_lc = {}
    _lc_col2 = _find_lifecycle_col(tr)
    if _lc_col2:
        for _, r in tr.iterrows():
            sku = str(r['SKU'] or '').strip()
            lc = str(r.get(_lc_col2, '') or '').strip()
            if sku and lc:
                transit_lc[sku] = lc

    def is_eliminated(lifecycle):
        """淘汰判定: 生命周期含"淘汰" 或 等于"下市期" → 已淘汰 (死货/小黑屋/空值 不淘汰)"""
        if not lifecycle:
            return False
        v = str(lifecycle).strip()
        return ('淘汰' in v) or (v == '下市期')

    def resolve_lifecycle(store, sku):
        """SKU 生命周期解析 (优先级: 动态库存表[在途] → 库存清单[在库] → 套件表[美国生命周期状态])
        返回生命周期字符串 (空=未查到=不淘汰)"""
        if sku in transit_lc:
            return transit_lc[sku]
        if sku in inv_lc:
            return inv_lc[sku]
        lc = suite_lc.get((store, sku))
        if lc:
            return lc
        for k14 in member_to_k14.get((store, sku), []):
            lc2 = suite_lc.get((store, k14))
            if lc2:
                return lc2
        return ''

    def kit_all_nondeleted(store, sku):
        """规则2: 若 库存SKU 是某上架SKU(平台SKU)的套件成员, 其所属套件组(全部库存子SKU)
        必须全非淘汰, 才算需要上架的新色"""
        k14s = member_platforms.get((store, sku), set())
        for k14 in k14s:
            for m in suite_members.get((store, k14), set()):
                if is_eliminated(resolve_lifecycle(store, m)):
                    return False
        return True

    # ---- 分店铺 基准颜色 + 母体状态 ----
    baseline_colors = defaultdict(lambda: defaultdict(set))   # store -> spu -> {colors of 非删除且非淘汰}
    all_statuses = defaultdict(lambda: defaultdict(set))      # store -> spu -> {status}
    member_platforms = defaultdict(set)  # (store, 子件/库存SKU) -> {该子件对应的已上架平台SKU}
    platform_status = {}                 # (store, 平台SKU/14K货号) -> 原始后台状态 (供前端"上架SKU汇总"展示)
    group_listed_names = defaultdict(lambda: defaultdict(set))  # store -> 转单组ID -> 本店已上架的名字
    warn_unmatched = []
    for (store, k14), status in listing_status.items():
        platform_status[(store, k14)] = status
        plat_spu = sku_to_spu_color(k14)[0]
        members = suite_members.get((store, k14))
        if members:
            # 组合件自身也算一个"成员": 套件(组合件)自己的上架颜色要计入其 SPU 基准。
            # 否则组合件已上架、子件单独也上架时, 组合件自身的颜色不进基准 → 误报新色。
            members = set(members) | {k14}
        else:
            if _is_nondeleted(store, status) and not is_eliminated(resolve_lifecycle(store, k14)):
                warn_unmatched.append((store_label(store), k14, status))
            members = {k14}  # 回退: 平台SKU自身按库存级SKU处理
        for m in members:
            spu, color = sku_to_spu_color(m)
            if not spu:
                continue
            all_statuses[store][spu].add(status)
            # 规则4(母体资格): 仅计入「非删除 且 非淘汰」的已上架颜色作为基准;
            # 仅已删除 / 仅淘汰 / 无有效在售 → 整行无新色 (下方判定循环用 bl 是否为空拦)
            # 仅「同SPU」成员才计入基准: 跨SPU成员(如套件子件属另一SPU)若计入会污染他SPU基准,
            # 导致规则2(套件新色)无法触发 —— 跨SPU成员的"是否上架"交由该SPU自身 Listing 决定。
            if _is_nondeleted(store, status) and not is_eliminated(resolve_lifecycle(store, k14)):
                raw_c = color          # 原始色码 (map_color 归一前)
                color, _cstat = map_color(color)
                member_platforms[(store, m)].add(k14)
                if color and spu == plat_spu:
                    baseline_colors[store][spu].add(color)
                # 转单关系: 把该已上架名字登记到所属转单组。
                # ⚠ 不比对色名: 转单组=同一实物, 换厂/换渠道时连色码写法都会变
                # (如 NSMK1427-WAL[WALNUT] ↔ NSQY1845-AUB[AUBURN] 是同一件货),
                # 同组任一名字在本店已上架(非删除非淘汰) → 全组都算已上架。
                # 平台SKU(k14) 与库存子件(m) 两侧都登记: 转单表里两类名字都可能出现。
                if _transfer_enabled:
                    for _nm in (k14, m):
                        _g = transfer_sku_to_group.get(_nm)
                        if _g is not None:
                            group_listed_names[store][_g].add(_nm)

    # ---- 在库 + 在途 池 (inv/tr 已在上文提前读取并提取生命周期) ----
    # v8.1 (2026-11-12): 修复 ECS 上新色判定整体失败
    #   TypeError: agg function failed [how->min,dtype->object]
    # 根因: 动态库存表「预计到仓时间」常是 Excel 真日期 + 文本日期 + "-" / 空值混排,
    #   read_excel 会把整列推断成 object; pandas 2.x/3.x 的 groupby.agg('min') 不支持
    #   object 列。旧写法一抛异常, process_script 只打 WARNING → 冻结快照一直不重算
    #   (2026-11-12 实测 ECS 上 new_color_data.json 停在 2026-10-28 17:33:55)。
    # 修复: 不再让 pandas 对混合 dtype 列做 min。逐行归一成与旧 fmt_eta 等价的字符串,
    #   由 Python 取字典序最小(=日期最早); 数量/库存量统一 to_numeric, 防文本数字被
    #   sum 成字符串拼接后在 float() 处二次崩溃。
    # 业务口径零改动: 在途量=按SKU求和, 在途ETA=按SKU最早, 输出仍是 'YYYY-MM-DD'。
    def _eta_text(v):
        """任意单元格 → 'YYYY-MM-DD' / 原文前10位 / '' (与旧 fmt_eta 等价)"""
        if v is None:
            return ''
        try:
            if pd.isna(v):
                return ''
        except (TypeError, ValueError):
            pass
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return str(v).strip()[:10]      # Excel 序列号等: 维持旧行为, 不猜日期
        ts = pd.to_datetime(v, errors='coerce')
        try:
            if ts is not None and not pd.isna(ts):
                return ts.strftime('%Y-%m-%d')
        except (TypeError, ValueError, AttributeError):
            pass
        return str(v).strip()[:10]

    def _num(s, idx):
        if s is None:
            return pd.Series(0.0, index=idx)
        return pd.to_numeric(s, errors='coerce').fillna(0)

    _inv_q = _num(inv['库存量'] if '库存量' in inv.columns else None, inv.index)
    inv_qty = (pd.DataFrame({'SKU': inv['SKU'].astype(str).str.strip(), '_q': _inv_q})
               .groupby('SKU')['_q'].sum().to_dict())

    _eta_col = ('预计到仓时间' if '预计到仓时间' in tr.columns
                else ('ETA' if 'ETA' in tr.columns else None))
    _tr_sku = tr['SKU'].astype(str).str.strip().tolist()
    _tr_q = _num(tr['数量'] if '数量' in tr.columns else None, tr.index).tolist()
    _tr_eta = tr[_eta_col].tolist() if _eta_col else [None] * len(tr)
    transit_qty = {}
    transit_eta = {}
    for _sku, _q, _e in zip(_tr_sku, _tr_q, _tr_eta):
        transit_qty[_sku] = transit_qty.get(_sku, 0.0) + float(_q or 0)
        _d = _eta_text(_e)
        if _d and (_sku not in transit_eta or _d < transit_eta[_sku]):
            transit_eta[_sku] = _d

    pool = {}
    for sku, q in inv_qty.items():
        pool[sku] = [0.0, 0.0, '']            # [在库量, 在途量, 在途最早ETA]
    for sku, q in transit_qty.items():
        if sku not in pool:
            pool[sku] = [0.0, 0.0, '']
        pool[sku][1] += float(q or 0)
        pool[sku][2] = transit_eta.get(sku, '')
    for sku, v in pool.items():
        v[0] = float(inv_qty.get(sku, 0) or 0)

    def _qty(v):
        f = float(v)
        return int(f) if abs(f - int(f)) < 1e-9 else round(f, 2)

    def pool_stat(v):
        inv_q, tr_q = v[0], v[1]
        if inv_q and tr_q:
            return '在库+在途'
        if tr_q:
            return '在途'
        return '在库'

    pool_parsed = {}
    for sku, v in pool.items():
        spu, raw_color = sku_to_spu_color(sku)
        color, cstat = map_color(raw_color)
        inv_q, tr_q, eta = _qty(v[0]), _qty(v[1]), v[2]
        pool_parsed[sku] = (spu, color, cstat, raw_color, pool_stat(v), inv_q, tr_q, eta)

    # ---- SKU尺寸信息 (2026-10-27 需求①②: 与新品跟进共用同一数据源) ----
    # 每个库存SKU 关联 FedEx类型 + 重量/尺寸; 缺失时优雅降级 (Unknown / 空值), 不阻断新色处理
    from process_script import load_sku_dimensions  # noqa: E402  (函数内延迟导入, 避免循环依赖)
    sku_dims = load_sku_dimensions()

    def _dims_of(sku):
        return sku_dims.get(sku) or {}

    # SPU -> [在库/在途 SKU]
    spu_skus = defaultdict(list)
    for sku, pr in pool_parsed.items():
        if pr[0]:
            spu_skus[pr[0]].append(sku)

    # ---- 判定: SKU×店铺 明细(已上架/未上架/非颜色) + 新色 + 待确认颜色 ----
    sku_rows = []
    new_color_rows = []
    warn_unparse = []
    pending = defaultdict(lambda: {'spus': set(), 'skus': set(), 'stores': set(), 'rows': 0})
    for store in sorted(all_statuses):
        st_map = all_statuses[store]
        bl_map = baseline_colors.get(store, {})
        for spu, statuses in st_map.items():
            bl = bl_map.get(spu, set())
            if not bl:
                continue  # 情形② / 仅淘汰 / 无有效在售 → 该店铺该SPU当前无需上架, 跳过(规则4)
            for sku in spu_skus.get(spu, []):
                _spu, color, cstat, raw_color, st, inv_q, tr_q, eta = pool_parsed[sku]
                if not color and cstat != '非颜色':
                    warn_unparse.append((store, sku, spu, st))
                    continue
                listed_by_self = color in bl
                # 转单关系: 本库存SKU 若属某转单组, 且同组任一名字在本店已上架 → 视为已上架(不算新色)。
                # 不比对色名(转单组=同一实物, 色码写法可随换厂变化, 如 WAL↔AUBURN)。
                _g = transfer_sku_to_group.get(sku) if _transfer_enabled else None
                covered_transfer = bool(
                    _g is not None and group_listed_names.get(store, {}).get(_g)
                )
                listed = listed_by_self or covered_transfer
                plats = sorted(member_platforms.get((store, sku), set()))
                store_disp = store_label(store)

                def _mk(status, plat, color_val, backend='', transfer=False):
                    _d = _dims_of(sku)
                    return {
                        'SPU': spu,
                        '上架SKU': plat,
                        '库存SKU': sku,
                        '颜色': color_val,
                        '店铺': store_disp,
                        '上架状态': status,
                        '颜色判定': cstat,
                        '后台状态': backend,
                        '转单覆盖': ('是' if transfer else ''),
                        '在库库存': inv_q,
                        '在途库存': tr_q,
                        '在途最早预计到仓': eta,
                        '库存状态': st,
                        '数量': (inv_q or 0) + (tr_q or 0),
                        '预计到仓': eta,
                        # 包裹信息 (2026-10-27 需求②: 待上架新色子表展示, 与新品明细同口径)
                        'FedEx类型': _d.get('package_type', 'Unknown'),
                        '重量(lb)': _d.get('weight_lb'),
                        '最长边(in)': _d.get('longest_in'),
                        '长+周长(in)': _d.get('length_plus_girth_in'),
                        '体积(cu.in)': _d.get('volume_cu_in'),
                    }

                # 规则1: 淘汰色(生命周期含"淘汰"或"下市期") → 无需安排上架, 不算新色
                if is_eliminated(resolve_lifecycle(store, sku)):
                    sku_rows.append(_mk('已淘汰', '', raw_color))
                    continue
                if cstat == '非颜色':
                    # 档案判定为非颜色: 不参与新色判定, 明细行灰色显示
                    sku_rows.append(_mk('非颜色', '', raw_color))
                    continue
                if listed and plats:
                    # 已上架: 按「上架SKU + 库存SKU」维度, 一个平台SKU对应一行
                    for p in plats:
                        sku_rows.append(_mk('已上架', p, color,
                                            platform_status.get((store, p), ''),
                                            transfer=(covered_transfer and not listed_by_self)))
                elif listed:
                    # 同色其他子件/同组转单名已上架(本件未单独挂链接) → 仍算已上架, 无对应上架SKU
                    sku_rows.append(_mk('已上架', '', color,
                                        transfer=(covered_transfer and not listed_by_self)))
                else:
                    # 规则2: 套件新色 — 上架SKU对应的所有库存子SKU 都非淘汰, 才算需要上架的新色
                    if not kit_all_nondeleted(store, sku):
                        sku_rows.append(_mk('套件淘汰', '', color))
                        continue
                    # 未上架 = 待上架新色: 按库存SKU维度, 带在库/在途/在途最早到仓
                    sku_rows.append(_mk('未上架', '', color))
                    new_color_rows.append({
                        'SPU': spu,
                        '店铺': store_disp,
                        '新色': color,
                        '颜色判定': cstat,
                        '库存SKU': sku,
                        '在库库存': inv_q,
                        '在途库存': tr_q,
                        '在途最早预计到仓': eta,
                        '库存状态': st,
                        '数量': (inv_q or 0) + (tr_q or 0),
                        '预计到仓': eta,
                    })
                    if cstat == '待确认':
                        e = pending[color]
                        e['spus'].add(spu)
                        e['skus'].add(sku)
                        e['stores'].add(store_label(store))
                        e['rows'] += 1

    pending_colors = [
        {
            '颜色码': k,
            'SPU数': len(v['spus']),
            'SKU数': len(v['skus']),
            '新色行数': v['rows'],
            '示例SKU': sorted(v['skus'])[0],
            '示例SPU': sorted(v['spus'])[0],
            '涉及店铺': ', '.join(sorted(v['stores'])),
        }
        for k, v in pending.items()
    ]
    pending_colors.sort(key=lambda x: (-x['新色行数'], x['颜色码']))

    # ---- SPU 自评估 (2026-10-27 需求①: SPU 不在新品报表时, 包裹情况/是否需要上架不再显示'-') ----
    # 口径与新品跟进一致: LTL→不可上架; 有Unknown(尺寸表查不到)→待确认; 有在库/在途→需要上架; 全无→暂无需上架
    # 预计到仓时间仍由前端按 SPU 汇总 (SKU级属性, 与店铺无关)
    from process_script import detect_multi_package  # noqa: E402
    spu_eval = {}
    for _spu, _skus in spu_skus.items():
        if not _skus:
            continue
        _types = {}
        for _s in _skus:
            _types[_s] = _dims_of(_s).get('package_type', 'Unknown')
        _inv_any = any((pool_parsed[_s][5] or 0) > 0 for _s in _skus)
        _tr_any = any((pool_parsed[_s][6] or 0) > 0 for _s in _skus)
        if 'LTL' in _types.values():
            _launch = '不可上架'
        elif 'Unknown' in _types.values():
            _launch = '待确认'
        elif _inv_any or _tr_any:
            _launch = '需要上架'
        else:
            _launch = '暂无需上架'
        try:
            _cnt, _cd, _disp, _maxt = detect_multi_package(
                _skus, _spu, _types)
        except Exception:
            _disp = ''
        spu_eval[_spu] = {'pkg': _disp or '', 'launch': _launch}

    # ---- 上架SKU 解析出的 SPU (供款式表查不到本体SPU时兜底查运营) ----
    alt_spu_map = defaultdict(list)   # (SPU, 店铺显示名) -> [上架SKU的SPU, ...]
    for r in sku_rows:
        us = r.get('上架SKU')
        if not us:
            continue
        s2 = norm_spu(extract_spu_from_sku(us, known_spus))
        if s2 and s2 != r['SPU']:
            lst = alt_spu_map[(r['SPU'], r['店铺'])]
            if s2 not in lst:
                lst.append(s2)

    # ---- SPU 主行聚合: 一行 = 一个 SPU × 一个店铺 (同SPU多店上架 → 多行) ----
    agg = defaultdict(lambda: {'新色': set(), '待上架数': 0})   # (SPU, 店铺显示名) -> 聚合
    for r in sku_rows:
        if r['上架状态'] != '未上架':
            continue
        e = agg[(r['SPU'], r['店铺'])]
        e['新色'].add(r['颜色'])
        e['待上架数'] += 1

    all_existing_map = style.get('all_existing_map') or {}
    style_rows = load_style_rows(base_dir)
    resolver = make_store_op_resolver(style_rows, all_existing_map)

    spu_rows = []
    for (spu, store_disp), e in agg.items():
        if not e['新色']:
            continue  # 无待上架新色的店铺记录不进跟进表
        info = all_existing_map.get(spu) or {}
        grp, op = resolver(spu, store_disp, alt_spu_map.get((spu, store_disp), []))
        spu_rows.append({
            'SPU': spu,
            '店铺': store_disp,
            '运营组': grp,
            '运营': op,
            '已上架店铺': store_disp,   # 一行 = SPU×店铺, 已上架店铺只显示本行店铺 (2026-09-21 用户确认)
            '新色数': len(e['新色']),
            '新色列表': ', '.join(sorted(e['新色'])),
            '待上架SKU数': e['待上架数'],
            '款式表运营组': info.get('group', ''),
            '款式表运营': info.get('operator', ''),
        })
    spu_rows.sort(key=lambda x: (-x['新色数'], x['SPU'], store_rank(x['店铺'])))

    # 运营组/运营下拉选项 (与新品跟进同源: 款式表全集)
    groups = sorted({v.get('group', '') for v in all_existing_map.values() if v.get('group')})
    operators = sorted({v.get('operator', '') for v in all_existing_map.values() if v.get('operator')})

    # 各数据源实际读入行数 (v8): 尤其「动态库存表在途行数」可直接比对用户截图
    _src_rows = {
        'listing': len(listing_status),          # Amazon Listing + Walmart ItemReport 合并后的上架状态记录
        'item_report': len(wm),
        'suite': len(suite_dedup),
        'inventory': len(inv),
        'transit': len(tr),
        'transfer_groups': len(transfer_group_names),
        'spu_rows': len(spu_rows),
        'sku_rows': len(sku_rows),
        'new_colors': len(new_color_rows),
    }

    return {
        'generated_at': _generated_at,
        'source_files': _src_files,
        'source_rows': _src_rows,
        'source_warnings': _src_warnings,
        'spu_rows': spu_rows,
        'sku_rows': sku_rows,
        'spu_eval': spu_eval,
        'new_colors': new_color_rows,
        'pending_colors': pending_colors,
        'auto_colors': [
            {'原始码': k, '归一为': ', '.join(sorted(v))}
            for k, v in sorted(auto_mapped.items())
        ],
        'style_options': {'groups': groups, 'operators': operators},
        'warn_unmatched': warn_unmatched,
        'warn_unparse': warn_unparse,
    }


if __name__ == '__main__':
    import json
    res = compute_new_colors(os.path.dirname(os.path.abspath(__file__)))
    print('SPU 主行(SPU×店铺):', len(res['spu_rows']), '| 涉及 SPU 数:', len({r['SPU'] for r in res['spu_rows']}))
    print('SKU 明细行:', len(res['sku_rows']), '(已上架[上架SKU+库存SKU] + 未上架[库存SKU] + 非颜色)')
    print('  其中已上架:', sum(1 for r in res['sku_rows'] if r['上架状态'] == '已上架'))
    print('  其中未上架:', sum(1 for r in res['sku_rows'] if r['上架状态'] == '未上架'))
    print('  其中非颜色:', sum(1 for r in res['sku_rows'] if r['上架状态'] == '非颜色'))
    print('待上架新色行:', len(res['new_colors']))
    print('  其中颜色待确认行:', sum(1 for r in res['new_colors'] if r.get('颜色判定') == '待确认'))
    print('待确认颜色码数:', len(res['pending_colors']))
    print('未命中套件(非删除):', len(res['warn_unmatched']))
    print('颜色无法解析:', len(res['warn_unparse']))
    print(json.dumps(res['spu_rows'][:3], ensure_ascii=False, indent=2))
