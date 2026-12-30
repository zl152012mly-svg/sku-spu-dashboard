# -*- coding: utf-8 -*-
"""「按当前数据源重算 + 清空数据源运营」口径验证（2026-12-30）

只清旧数据源带来的运营/运营组，保留页面人工调整值：
1. process_script.load_old_report_maps 只认 note_fields 的 *_manual 标记，不沿用 p.category/p.operator
2. process_script.resolve_org_fields 数据源为空时只沿用人工调整值
3. na_routes.carryover_editable_fields 运营/运营组只继承带 field_updated_at 的人工值并打 manual 标记
4. 前端 na_index.html 筛选/单元格/乐观更新一致尊重人工编辑标记
"""
import os, sys, json, tempfile, importlib.util
from pathlib import Path

DEPLOY = Path(__file__).resolve().parent
os.chdir(str(DEPLOY))
sys.path.insert(0, str(DEPLOY))

res = []
def chk(name, cond, info=''):
    res.append(('PASS ' if cond else 'FAIL ') + name + (('  << ' + str(info)) if (not cond and info) else ''))

def load_mod(name, path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    m = importlib.util.module_from_spec(spec)
    sys.modules[name] = m
    spec.loader.exec_module(m)
    return m

ps = load_mod('ps_ops_recalc', DEPLOY / 'na' / 'process_script.py')
import na_routes as nr

# ---------- A. 契约 ----------
for kw in ('operator_group_manual', 'operator_manual', 'manual_category', 'manual_operator'):
    chk('process_script 含人工来源标记 ' + kw, kw in (DEPLOY / 'na' / 'process_script.py').read_text(encoding='utf-8'))
for kw in ("field in ('operator', 'operator_group')", "_fua.get(field)", "field + '_manual'"):
    chk('na_routes carryover 仅继承人工运营 ' + kw, kw in (DEPLOY / 'na_routes.py').read_text(encoding='utf-8'))

idx = (DEPLOY / 'templates' / 'na_index.html').read_text(encoding='utf-8')
for kw in ('if (!_fua.operator_group) delete snManual.operator_group;',
           'if (!_fua.operator) delete snManual.operator;',
           'r.operator_group_has_note ? (r.operator_group_edit || \'-\') : (r.category || \'-\')',
           'r.operator_has_note ? (r.operator_edit || \'-\') : (r.operator || \'-\')',
           'row.operator_group_has_note ? (row.operator_group_edit || \'\') : (row.category || \'\')',
           'row.operator_has_note ? (row.operator_edit || \'\') : (row.operator || \'\')',
           "merged[spu].field_updated_at[field] = 'local ' + o.ts;",
           'pf.operator_group_manual === true', 'pf.operator_manual === true',
           'hasGrpNote', 'hasOpNote'):
    chk('na_index.html 人工标记契约 ' + kw[:56], kw in idx)

# ---------- B. load_old_report_maps ----------
tmp = Path(tempfile.mkdtemp())
rep = {
    'products': [
        # 旧数据源值，无任何人工标记 → 应清空
        {'spu': 'OLD1', 'category': '板式组', 'operator': 'MIA黄', 'note_fields': {}},
        # 旧 carryover 写入的无标记 note_fields → 应清空
        {'spu': 'OLD2', 'category': '板软组', 'operator': 'MIA黄',
         'note_fields': {'operator': 'MIA黄', 'operator_group': '板软组'}},
        # 人工调整过的运营组 + 运营 → 应保留
        {'spu': 'MAN1', 'category': '板式组', 'operator': 'MIA黄',
         'note_fields': {'operator': '李四', 'operator_group': 'AMZ组',
                         'operator_manual': True, 'operator_group_manual': True}},
        # 仅人工调整运营组，运营未人工编辑 → 组保留、运营空
        {'spu': 'MAN2', 'category': '板软组', 'operator': 'MIA黄',
         'note_fields': {'operator_group': '品牌组', 'operator_group_manual': True}},
        # 人工显式清空运营 + 保留人工组 → 组保留、运营空且标记人工清空
        {'spu': 'MAN3', 'category': '板软组', 'operator': 'MIA黄',
         'note_fields': {'operator_group': '品牌组', 'operator_group_manual': True,
                         'operator': '', 'operator_manual': True}},
    ]
}
(rep_path := tmp / 'report_data.json').write_text(json.dumps(rep, ensure_ascii=False), encoding='utf-8')
_ddl, org, _eta = ps.load_old_report_maps(str(tmp))
chk('旧数据源值不被记为人工 (OLD1)', org['OLD1']['category'] == '' and org['OLD1']['operator'] == ''
    and org['OLD1']['manual_category'] is False and org['OLD1']['manual_operator'] is False, org['OLD1'])
chk('旧版无标记 note_fields 不被记为人工 (OLD2)', org['OLD2']['category'] == '' and org['OLD2']['operator'] == '', org['OLD2'])
chk('人工调整值被识别并保留 (MAN1)', org['MAN1']['category'] == 'AMZ组' and org['MAN1']['operator'] == '李四'
    and org['MAN1']['manual_category'] and org['MAN1']['manual_operator'], org['MAN1'])
chk('仅人工调组时运营不标人工 (MAN2)', org['MAN2']['category'] == '品牌组'
    and org['MAN2']['operator'] == '' and org['MAN2']['manual_operator'] is False, org['MAN2'])
chk('人工显式清空运营也带清空标记 (MAN3)', org['MAN3']['category'] == '品牌组'
    and org['MAN3']['operator'] == '' and org['MAN3']['manual_operator'] is True, org['MAN3'])

# ---------- C. resolve_org_fields ----------
chk('数据源空 + 无人工标记 → 运营/运营组均清空',
    ps.resolve_org_fields('', '', org['OLD1']) == ('', ''))
chk('数据源空 + 有人工标记 → 沿用人工值',
    ps.resolve_org_fields('', '', org['MAN1']) == ('AMZ组', '李四'))
chk('数据源有值 + 有人工标记 → 以当前款式表为准（有变化就更新）',
    ps.resolve_org_fields('综合组-AMZ', '王五', org['MAN1']) == ('综合组-AMZ', '王五'))
chk('数据源仅给运营组 + 有人工运营 → 组取数据源、运营沿用人工',
    ps.resolve_org_fields('品牌组', '', org['MAN1']) == ('品牌组', '李四'))
chk('prev 为 None / 非 dict 不报错',
    ps.resolve_org_fields('', '', None) == ('', '') and ps.resolve_org_fields('X', 'Y', 'bad') == ('X', 'Y'))

# ---------- D. carryover_editable_fields ----------
old_fn = nr.load_stock_note
old_dir = nr.OUTPUT_DIR
old_cloud = nr.cloud_store.is_cloud
try:
    nr.OUTPUT_DIR = tmp
    nr.cloud_store.is_cloud = lambda: False
    nr.load_stock_note = lambda: {
        'OLD1': {'operator': 'MIA黄', 'operator_group': '板式组', 'content': '备注1',
                 'field_updated_at': {'content': '2026-12-20 10:00 by admin'}},
        'MAN1': {'operator': '李四', 'operator_group': 'AMZ组', 'launch_store': 'XYT',
                 'field_updated_at': {'operator': '2026-12-21 10:00 by admin',
                                      'operator_group': '2026-12-21 10:00 by admin',
                                      'launch_store': '2026-12-21 10:00 by admin'}},
        'MAN2': {'operator': '', 'operator_group': '品牌组',
                 'field_updated_at': {'operator': '2026-12-22 10:00 by admin',
                                      'operator_group': '2026-12-22 10:00 by admin'}},
    }
    rep2 = {'products': [
        {'spu': 'OLD1', 'category': '', 'operator': ''},
        {'spu': 'MAN1', 'category': '', 'operator': ''},
        {'spu': 'MAN2', 'category': '品牌组', 'operator': ''},
    ]}
    (tmp / 'report_data.json').write_text(json.dumps(rep2, ensure_ascii=False), encoding='utf-8')
    n = nr.carryover_editable_fields()
    out = json.loads((tmp / 'report_data.json').read_text(encoding='utf-8'))
    by = {p['spu']: p.get('note_fields', {}) for p in out['products']}
    chk('carryover 返回继承 SPU 数', n == 3, n)
    chk('无人工时间戳的运营/运营组不继承，普通备注仍继承',
        'operator' not in by['OLD1'] and 'operator_group' not in by['OLD1']
        and by['OLD1'].get('content') == '备注1', by['OLD1'])
    chk('人工运营/运营组继承并打 manual 标记，其它人工字段照常继承',
        by['MAN1'].get('operator') == '李四' and by['MAN1'].get('operator_group') == 'AMZ组'
        and by['MAN1'].get('operator_manual') is True and by['MAN1'].get('operator_group_manual') is True
        and by['MAN1'].get('launch_store') == 'XYT', by['MAN1'])
    chk('显式清空人工运营也打 manual 标记（防回退旧数据源值）',
        by['MAN2'].get('operator') == '' and by['MAN2'].get('operator_manual') is True
        and by['MAN2'].get('operator_group') == '品牌组'
        and by['MAN2'].get('operator_group_manual') is True, by['MAN2'])

    # 再跑一次 load_old_report_maps + resolve_org_fields 的端到端闭环
    _d2, org2, _e2 = ps.load_old_report_maps(str(tmp))
    chk('端到端：当前数据源清空时 OLD1 为空、MAN1 保留人工值',
        ps.resolve_org_fields('', '', org2['OLD1']) == ('', '')
        and ps.resolve_org_fields('', '', org2['MAN1']) == ('AMZ组', '李四')
        and ps.resolve_org_fields('', '', org2['MAN2']) == ('品牌组', ''))
finally:
    nr.load_stock_note = old_fn
    nr.OUTPUT_DIR = old_dir
    nr.cloud_store.is_cloud = old_cloud

print('=' * 70)
fails = [x for x in res if x.startswith('FAIL')]
for x in res:
    print(x)
print('=' * 70)
print('TOTAL %d / PASS %d / FAIL %d' % (len(res), len(res) - len(fails), len(fails)))
sys.exit(1 if fails else 0)
