# -*- coding: utf-8 -*-
"""把 tmp/game-text-raw.json 汇总成 Excel 工作簿"""
import json
import os
import sys
from datetime import datetime
from collections import OrderedDict, Counter

from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.properties import PageSetupProperties

sys.stdout.reconfigure(encoding='utf-8')

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, 'tmp', 'game-text-raw.json')
PKG = os.path.join(ROOT, 'package.json')
OUT_DIR = os.path.join(ROOT, 'exports')
os.makedirs(OUT_DIR, exist_ok=True)

with open(DATA, encoding='utf-8') as f:
    rows = json.load(f)
with open(PKG, encoding='utf-8') as f:
    version = json.load(f)['version']

OUT = os.path.join(OUT_DIR, f'游戏文本总表_v{version}.xlsx')

# ---------- 样式 ----------
FONT_NAME = '微软雅黑'
HEADER_FILL = PatternFill('solid', fgColor='1F3864')
HEADER_FONT = Font(name=FONT_NAME, size=10, bold=True, color='FFFFFF')
BODY_FONT = Font(name=FONT_NAME, size=10, color='262626')
MUTED_FONT = Font(name=FONT_NAME, size=10, color='808080')
WARN_FONT = Font(name=FONT_NAME, size=10, color='B45309')
ZEBRA = PatternFill('solid', fgColor='F4F6FA')
THIN = Side(style='thin', color='D9D9D9')
BORDER = Border(bottom=THIN)

COLUMNS = [
    ('序号', 7, 'seq'),
    ('分类', 12, 'category'),
    ('状态', 10, 'status'),
    ('实体类型', 10, 'entityType'),
    ('实体ID', 22, 'entityId'),
    ('实体名称', 16, 'entityName'),
    ('子项ID', 16, 'subId'),
    ('字段', 14, 'field'),
    ('文本内容', 62, 'text'),
    ('字符数', 8, 'length'),
    ('文本类型', 11, 'textType'),
    ('含占位符', 9, 'isDynamic'),
    ('来源文件', 44, 'file'),
    ('行号', 7, 'line'),
    ('提取方式', 16, 'kind'),
]

CATEGORY_SHEETS = [
    ('建筑与生产', '建筑 · 生产链 · 升级'),
    ('科技', '科技树'),
    ('事件', '随机事件与选项'),
    ('法令与政策', '法令 · 政体 · 意识形态'),
    ('官员与内阁', '官员 · 部长 · 改革'),
    ('阶层与社会', '阶层 · 声望 · 产权'),
    ('军事与外交', '军队 · 战斗 · 外交'),
    ('时代与世界', '时代 · 国家 · 场景 · 资源'),
    ('成就与教程', '成就 · 引导'),
    ('游戏百科', '游戏内百科（Wiki）'),
    ('界面文案', '按钮 · 标签 · 提示'),
    ('系统提示', '游戏日志与通知'),
    ('更新日志', '版本更新说明'),
    ('系统配置', '音效与常量'),
]


def setup_print(ws, repeat_header=True):
    ws.page_setup.orientation = 'landscape'
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 0
    ws.sheet_properties.pageSetUpPr = PageSetupProperties(fitToPage=True)
    ws.print_options.horizontalCentered = True
    if repeat_header:
        ws.print_title_rows = '1:1'


def write_header(ws, columns, title_row=None):
    for idx, (name, width, _) in enumerate(columns, start=1):
        cell = ws.cell(row=1, column=idx, value=name)
        cell.fill = HEADER_FILL
        cell.font = HEADER_FONT
        cell.alignment = Alignment(horizontal='center', vertical='center')
        ws.column_dimensions[get_column_letter(idx)].width = width
    ws.row_dimensions[1].height = 26
    ws.freeze_panes = 'B2'
    setup_print(ws)


def style_body(ws, n_rows, n_cols, zebra=True):
    for r in range(2, n_rows + 2):
        band = zebra and r % 2 == 0
        for c in range(1, n_cols + 1):
            cell = ws.cell(row=r, column=c)
            cell.font = BODY_FONT
            cell.border = BORDER
            if band:
                cell.fill = ZEBRA
        # 文本列对齐
        text_cell = ws.cell(row=r, column=9)
        text_cell.alignment = Alignment(vertical='top', wrap_text=True)
        for c in range(1, n_cols + 1):
            if c == 9:
                continue
            cc = ws.cell(row=r, column=c)
            cc.alignment = Alignment(vertical='top', horizontal='center' if c in (1, 2, 3, 4, 10, 12, 14) else 'left',
                                     wrap_text=(c in (5, 6, 13)))


def add_rows(ws, data):
    for item in data:
        vals = []
        for _, _, key in COLUMNS:
            v = item.get(key, '')
            if key == 'isDynamic':
                v = '是' if v else ''
            vals.append(v)
        ws.append(vals)


def build_sheet(wb, name, data, full_style=True):
    ws = wb.create_sheet(name)
    write_header(ws, COLUMNS)
    add_rows(ws, data)
    n = len(data)
    if n:
        style_body(ws, n, len(COLUMNS), zebra=full_style)
        ws.auto_filter.ref = f'A1:{get_column_letter(len(COLUMNS))}{n + 1}'
        # 状态着色
        if full_style:
            for r in range(2, n + 2):
                st = ws.cell(row=r, column=3).value
                if st == '已废弃':
                    ws.cell(row=r, column=3).font = MUTED_FONT
                elif st and st.startswith('调试'):
                    ws.cell(row=r, column=3).font = WARN_FONT
    return ws


wb = Workbook()
wb.remove(wb.active)

# ---------- 1. 说明 ----------
ws = wb.create_sheet('说明')
ws.sheet_view.showGridLines = False
ws.column_dimensions['A'].width = 24
ws.column_dimensions['B'].width = 82
setup_print(ws, repeat_header=False)
ws.page_setup.fitToHeight = 1

cat_count = Counter(r['category'] for r in rows)
uniq = len({r['text'] for r in rows})
total_chars = sum(r['length'] for r in rows)
files_count = len({r['file'] for r in rows})

SRC_DIR = os.path.join(ROOT, 'src')
scanned_files = sum(
    1 for dirpath, _dirnames, filenames in os.walk(SRC_DIR)
    for f in filenames if f.endswith(('.js', '.jsx', '.ts', '.tsx'))
)

title = ws.cell(row=1, column=1, value='《哈耶克的文明：市场经济》游戏文本总表')
title.font = Font(name=FONT_NAME, size=18, bold=True, color='1F3864')
ws.merge_cells('A1:B1')
ws.row_dimensions[1].height = 34

sub = ws.cell(row=2, column=1, value=f'版本 v{version}　·　生成时间 {datetime.now().strftime("%Y-%m-%d %H:%M")}　·　静态扫描 src 下 {scanned_files} 个源文件')
sub.font = Font(name=FONT_NAME, size=10, color='7F7F7F')
ws.merge_cells('A2:B2')

overview = [
    ('文本条数', f'{len(rows):,} 条'),
    ('去重后唯一文案', f'{uniq:,} 条'),
    ('总字符数', f'{total_chars:,} 字'),
    ('覆盖文件', f'{files_count} 个'),
    ('分类数量', f'{len(cat_count)} 类'),
]
row = 4
for k, v in overview:
    kc = ws.cell(row=row, column=1, value=k)
    kc.font = Font(name=FONT_NAME, size=10, color='595959')
    kc.alignment = Alignment(vertical='center')
    vc = ws.cell(row=row, column=2, value=v)
    vc.font = Font(name=FONT_NAME, size=13, bold=True, color='1F3864')
    vc.alignment = Alignment(vertical='center')
    ws.row_dimensions[row].height = 22
    row += 1

row += 1
ws.cell(row=row, column=1, value='工作表说明').font = Font(name=FONT_NAME, size=12, bold=True, color='1F3864')
row += 1
sheet_notes = [
    ('全部文本', '所有文本按游戏系统 / 文件 / 行号排序，可用筛选器按任意列过滤'),
    ('分类工作表', '按游戏系统拆分，列结构与总表一致'),
    ('重复文案', '同一句话在多处出现的情况，便于统一措辞或准备翻译'),
    ('分类统计', '各分类的条数、唯一文案数、字符量与占比'),
]
for k, v in sheet_notes:
    ws.cell(row=row, column=1, value=k).font = Font(name=FONT_NAME, size=10, bold=True)
    ws.cell(row=row, column=2, value=v).font = Font(name=FONT_NAME, size=10, color='404040')
    row += 1

row += 1
ws.cell(row=row, column=1, value='字段说明').font = Font(name=FONT_NAME, size=12, bold=True, color='1F3864')
row += 1
fields = [
    ('分类', '所属游戏系统，按源码目录与文件名判定'),
    ('状态', '正常 / 已废弃（来自 *_deprecated 文件） / 调试日志 / 调试/作弊 / 外部服务（音乐播放器）'),
    ('实体类型', '文本所属的数据实体类型，如建筑、事件、科技'),
    ('实体ID / 实体名称', '该实体在配置中的 id 与中文名，便于定位与回改'),
    ('子项ID', '嵌套子项标识，如事件选项 id、升级档位 id'),
    ('字段', '文本在对象中对应的属性名（name / desc / description / text …）'),
    ('文本类型', '按字段名与文本形态推断：名称/标题、描述/说明、选项/按钮、数值/效果、标签/短语、长文本'),
    ('含占位符', '标记是否含 ${…} 插值，本地化或改写时需保留占位符'),
    ('提取方式', 'JSX 界面文本 / 字符串字面量 / 模板字符串 / 函数参数 / JSX 属性文本 / HTML 页面文本'),
]
for k, v in fields:
    ws.cell(row=row, column=1, value=k).font = Font(name=FONT_NAME, size=10, bold=True, color='404040')
    c = ws.cell(row=row, column=2, value=v)
    c.font = Font(name=FONT_NAME, size=10, color='404040')
    c.alignment = Alignment(wrap_text=True, vertical='top')
    row += 1

row += 1
ws.cell(row=row, column=1, value='口径与局限').font = Font(name=FONT_NAME, size=12, bold=True, color='1F3864')
row += 1
notes = [
    '仅统计含中文的字符串，纯英文标识符、CSS 类名、颜色值不计入。',
    '已排除代码注释、<style> 内的 CSS 片段、HTML 兜底模板，以及 throw / console 等纯内部输出（后者仅少量以「调试日志」保留）。',
    '以 ${…} 表示的动态片段来自运行时变量，具体取值取决于游戏状态。',
    '事件、法令等系统中由代码动态拼接生成的句子，此处记录的是模板本身。',
    '仅覆盖 src 目录与 index.html；public/ 下的音频清单、android/ 原生字符串未纳入。',
]
for t in notes:
    c = ws.cell(row=row, column=1, value=f'· {t}')
    c.font = Font(name=FONT_NAME, size=10, color='595959')
    c.alignment = Alignment(wrap_text=True, vertical='top')
    ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=2)
    ws.row_dimensions[row].height = 16
    row += 1

# ---------- 2. 全部文本 ----------
build_sheet(wb, '全部文本', rows, full_style=True)

# ---------- 3. 分类工作表 ----------
for cat, _note in CATEGORY_SHEETS:
    data = [r for r in rows if r['category'] == cat]
    if not data:
        continue
    build_sheet(wb, cat, data, full_style=False)

# ---------- 4. 重复文案 ----------
dup_map = OrderedDict()
for r in rows:
    d = dup_map.setdefault(r['text'], {'count': 0, 'cats': set(), 'locs': []})
    d['count'] += 1
    d['cats'].add(r['category'])
    if len(d['locs']) < 3:
        d['locs'].append(f"{r['file']}:{r['line']}")

dups = [(t, d) for t, d in dup_map.items() if d['count'] > 1]
dups.sort(key=lambda x: (-x[1]['count'], -len(x[0])))

ws = wb.create_sheet('重复文案')
cols = [('文本内容', 56), ('出现次数', 10), ('涉及分类', 34), ('示例位置（最多3处）', 62)]
for idx, (name, width) in enumerate(cols, start=1):
    cell = ws.cell(row=1, column=idx, value=name)
    cell.fill = HEADER_FILL
    cell.font = HEADER_FONT
    cell.alignment = Alignment(horizontal='center', vertical='center')
    ws.column_dimensions[get_column_letter(idx)].width = width
ws.row_dimensions[1].height = 26
ws.freeze_panes = 'A2'
for i, (t, d) in enumerate(dups, start=2):
    ws.cell(row=i, column=1, value=t).alignment = Alignment(wrap_text=True, vertical='top')
    ws.cell(row=i, column=2, value=d['count']).alignment = Alignment(horizontal='center', vertical='top')
    ws.cell(row=i, column=3, value='、'.join(sorted(d['cats']))).alignment = Alignment(wrap_text=True, vertical='top')
    ws.cell(row=i, column=4, value='\n'.join(d['locs'])).alignment = Alignment(wrap_text=True, vertical='top')
    for c in range(1, 5):
        cell = ws.cell(row=i, column=c)
        cell.font = BODY_FONT
        cell.border = BORDER
        if i % 2 == 0:
            cell.fill = ZEBRA
if dups:
    ws.auto_filter.ref = f'A1:D{len(dups) + 1}'
setup_print(ws)

# ---------- 5. 分类统计 ----------
ws = wb.create_sheet('分类统计')
ws.sheet_view.showGridLines = False
head = ['分类', '文本条数', '唯一文案数', '字符数', '占全部比例', '涉及文件数', '最长文本']
widths = [24, 12, 12, 12, 12, 12, 58]
for idx, (name, width) in enumerate(zip(head, widths), start=1):
    cell = ws.cell(row=1, column=idx, value=name)
    cell.fill = HEADER_FILL
    cell.font = HEADER_FONT
    cell.alignment = Alignment(horizontal='center', vertical='center')
    ws.column_dimensions[get_column_letter(idx)].width = width
ws.row_dimensions[1].height = 26
ws.freeze_panes = 'A2'
setup_print(ws)

cat_stats = []
for cat in cat_count:
    sub_rows = [r for r in rows if r['category'] == cat]
    cat_stats.append({
        'cat': cat,
        'n': len(sub_rows),
        'uniq': len({r['text'] for r in sub_rows}),
        'chars': sum(r['length'] for r in sub_rows),
        'files': len({r['file'] for r in sub_rows}),
        'longest': max(sub_rows, key=lambda r: r['length'])['text'],
    })
cat_stats.sort(key=lambda x: -x['n'])

for i, s in enumerate(cat_stats, start=2):
    ws.cell(row=i, column=1, value=s['cat'])
    ws.cell(row=i, column=2, value=s['n'])
    ws.cell(row=i, column=3, value=s['uniq'])
    ws.cell(row=i, column=4, value=s['chars'])
    ws.cell(row=i, column=5, value=s['n'] / len(rows)).number_format = '0.0%'
    ws.cell(row=i, column=6, value=s['files'])
    longest = s['longest'].replace('\n', ' ')
    if len(longest) > 46:
        longest = longest[:46] + '…'
    c7 = ws.cell(row=i, column=7, value=longest)
    c7.alignment = Alignment(wrap_text=True, vertical='top')
    for c in range(1, 8):
        cell = ws.cell(row=i, column=c)
        cell.font = BODY_FONT
        cell.border = BORDER
        if c in (2, 3, 4, 5, 6):
            cell.alignment = Alignment(horizontal='center', vertical='center')
        if i % 2 == 0:
            cell.fill = ZEBRA

total_row = len(cat_stats) + 2
ws.cell(row=total_row, column=1, value='合计').font = Font(name=FONT_NAME, size=10, bold=True)
ws.cell(row=total_row, column=2, value=len(rows)).font = Font(name=FONT_NAME, size=10, bold=True)
ws.cell(row=total_row, column=3, value=uniq).font = Font(name=FONT_NAME, size=10, bold=True)
ws.cell(row=total_row, column=4, value=total_chars).font = Font(name=FONT_NAME, size=10, bold=True)
ws.cell(row=total_row, column=5, value=1).number_format = '0.0%'
ws.cell(row=total_row, column=5).font = Font(name=FONT_NAME, size=10, bold=True)
for c in range(1, 6):
    ws.cell(row=total_row, column=c).fill = PatternFill('solid', fgColor='DDEBF7')

# 按文件 Top 15
start = total_row + 3
ws.cell(row=start, column=1, value='文本最多的源文件 Top 15').font = Font(name=FONT_NAME, size=12, bold=True, color='1F3864')
fh = ['来源文件', '条数', '唯一文案', '字符数']
for idx, name in enumerate(fh, start=1):
    cell = ws.cell(row=start + 1, column=idx, value=name)
    cell.font = Font(name=FONT_NAME, size=10, bold=True, color='404040')
    cell.fill = PatternFill('solid', fgColor='EDF2F9')
file_counts = Counter(r['file'] for r in rows)
file_rows = []
for fpath, n in file_counts.most_common(15):
    sub = [r for r in rows if r['file'] == fpath]
    file_rows.append((fpath, n, len({r['text'] for r in sub}), sum(r['length'] for r in sub)))
for i, (fpath, n, u, ch) in enumerate(file_rows, start=start + 2):
    c = ws.cell(row=i, column=1, value=fpath.replace('src/', '', 1))
    c.font = BODY_FONT
    c.alignment = Alignment(wrap_text=True, vertical='top')
    for cidx, v in enumerate([n, u, ch], start=2):
        cell = ws.cell(row=i, column=cidx, value=v)
        cell.font = BODY_FONT
        cell.alignment = Alignment(horizontal='center', vertical='center')

try:
    wb.save(OUT)
except PermissionError:
    # 目标文件被 Excel / 预览面板占用时，改存副本，避免直接失败
    OUT = OUT[:-5] + '_new.xlsx'
    wb.save(OUT)
    print('⚠ 原文件被占用，已改存:', OUT)
print('已生成:', OUT)
print(f'工作表: {len(wb.sheetnames)} 个 ->', ' / '.join(wb.sheetnames))
print(f'文本 {len(rows):,} 条，唯一 {uniq:,} 条，重复文案组 {len(dups):,} 组')
print('文件大小: %.2f MB' % (os.path.getsize(OUT) / 1024 / 1024))
