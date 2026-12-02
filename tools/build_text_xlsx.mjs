// 从提取结果生成文本总表（SheetJS 版，样式从简、内容完整）
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const XLSX = require('xlsx');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const rows = JSON.parse(fs.readFileSync(path.join(ROOT, 'tmp', 'game-text-raw.json'), 'utf8'));
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const COLS = ['序号', '分类', '状态', '实体类型', '实体ID', '实体名称', '子项ID', '字段',
    '文本内容', '字符数', '文本类型', '含占位符', '来源文件', '行号', '提取方式'];
const WIDTHS = [6, 12, 10, 10, 22, 16, 16, 14, 60, 8, 11, 9, 42, 7, 16];

const CATEGORIES = [
    '建筑与生产', '科技', '事件', '章程与举措', '名流与班底', '阶层与社会',
    '军事与外交', '时代与世界', '成就与教程', '游戏百科', '界面文案', '系统提示',
    '更新日志', '系统配置',
];

function toAoa(data) {
    const aoa = [COLS];
    for (const r of data) {
        aoa.push([
            r.seq, r.category, r.status, r.entityType, r.entityId, r.entityName, r.subId,
            r.field, r.text, r.length, r.textType, r.isDynamic ? '是' : '',
            r.file, r.line, r.kind,
        ]);
    }
    return aoa;
}

function addTable(wb, name, data) {
    const aoa = toAoa(data);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = WIDTHS.map((w) => ({ wch: w }));
    if (aoa.length > 1) {
        ws['!autofilter'] = { ref: `A1:O${aoa.length}` };
    }
    wb.SheetNames.push(name);
    wb.Sheets[name] = ws;
}

const wb = XLSX.utils.book_new();

// ---------- 说明 ----------
const uniq = new Set(rows.map((r) => r.text)).size;
const totalChars = rows.reduce((s, r) => s + r.length, 0);
const files = new Set(rows.map((r) => r.file)).size;
const catCount = {};
for (const r of rows) catCount[r.category] = (catCount[r.category] || 0) + 1;

const intro = [
    ['《哈耶克的文明：市场经济》游戏文本总表'],
    [`版本 v${version}　·　生成时间 ${new Date().toLocaleString('zh-CN')}`],
    [],
    ['文本条数', rows.length],
    ['去重后唯一文案', uniq],
    ['总字符数', totalChars],
    ['覆盖文件', files],
    ['分类数量', Object.keys(catCount).length],
    [],
    ['工作表', '内容'],
    ['全部文本', '按游戏系统 / 文件 / 行号排序，可用筛选器过滤'],
    ['分类工作表', `按游戏系统拆分，共 ${CATEGORIES.length} 类`],
    ['重复文案', '同一句话在多处出现的情况'],
    ['分类统计', '各类条数、唯一文案数、字符量与占比'],
    [],
    ['字段', '说明'],
    ['分类', '所属游戏系统，按源码目录与文件名判定'],
    ['状态', '正常 / 已废弃 / 调试日志 / 调试/作弊 / 外部服务'],
    ['实体类型', '文本所属的数据实体类型，如建筑、事件、科技'],
    ['实体ID / 实体名称', '该实体在配置中的 id 与中文名，便于定位与回改'],
    ['子项ID', '嵌套子项标识，如事件选项 id、升级档位 id'],
    ['字段', '文本在对象中对应的属性名（name / desc / description / text …）'],
    ['文本类型', '名称/标题、描述/说明、选项/按钮、数值/效果、标签/短语、长文本'],
    ['含占位符', '是否含 ${…} 插值，改写时需保留占位符'],
    ['提取方式', 'JSX 界面文本 / 字符串字面量 / 模板字符串 / 函数参数 / JSX 属性文本'],
    [],
    ['口径', '仅统计含中文的字符串；已排除代码注释、<style> 内 CSS、HTML 兜底模板、throw/console 输出'],
];
const introWs = XLSX.utils.aoa_to_sheet(intro);
introWs['!cols'] = [{ wch: 26 }, { wch: 82 }];
wb.SheetNames.push('说明');
wb.Sheets['说明'] = introWs;

// ---------- 全部文本 ----------
addTable(wb, '全部文本', rows);

// ---------- 分类工作表 ----------
for (const cat of CATEGORIES) {
    const data = rows.filter((r) => r.category === cat);
    if (data.length) addTable(wb, cat, data);
}

// ---------- 重复文案 ----------
const dupMap = new Map();
for (const r of rows) {
    const item = dupMap.get(r.text) || { count: 0, cats: new Set(), locs: [] };
    item.count += 1;
    item.cats.add(r.category);
    if (item.locs.length < 3) item.locs.push(`${r.file}:${r.line}`);
    dupMap.set(r.text, item);
}
const dups = [...dupMap.entries()].filter(([, v]) => v.count > 1)
    .sort((a, b) => b[1].count - a[1].count);
const dupAoa = [['文本内容', '出现次数', '涉及分类', '示例位置（最多3处）']];
for (const [text, v] of dups) {
    dupAoa.push([text, v.count, [...v.cats].join('、'), v.locs.join('\n')]);
}
const dupWs = XLSX.utils.aoa_to_sheet(dupAoa);
dupWs['!cols'] = [{ wch: 52 }, { wch: 10 }, { wch: 32 }, { wch: 58 }];
dupWs['!autofilter'] = { ref: `A1:D${dupAoa.length}` };
wb.SheetNames.push('重复文案');
wb.Sheets['重复文案'] = dupWs;

// ---------- 分类统计 ----------
const statsAoa = [['分类', '文本条数', '唯一文案数', '字符数', '占全部比例', '涉及文件数']];
const stats = Object.entries(catCount).map(([cat, n]) => {
    const sub = rows.filter((r) => r.category === cat);
    return {
        cat, n,
        uniq: new Set(sub.map((r) => r.text)).size,
        chars: sub.reduce((s, r) => s + r.length, 0),
        pct: n / rows.length,
        files: new Set(sub.map((r) => r.file)).size,
    };
}).sort((a, b) => b.n - a.n);
for (const s of stats) {
    statsAoa.push([s.cat, s.n, s.uniq, s.chars, Number(s.pct.toFixed(4)), s.files]);
}
statsAoa.push(['合计', rows.length, uniq, totalChars, 1, files]);
const statsWs = XLSX.utils.aoa_to_sheet(statsAoa);
statsWs['!cols'] = [{ wch: 18 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }];
statsWs['!autofilter'] = { ref: `A1:F${statsAoa.length}` };
wb.SheetNames.push('分类统计');
wb.Sheets['分类统计'] = statsWs;

// ---------- 写出 ----------
const out = path.join(ROOT, 'exports', `游戏文本总表_v${version}.xlsx`);
fs.mkdirSync(path.dirname(out), { recursive: true });
XLSX.writeFile(wb, out, { bookSST: true, compression: true });

const size = fs.statSync(out).size;
console.log('已生成:', out);
console.log('工作表:', wb.SheetNames.length, '个 ->', wb.SheetNames.join(' / '));
console.log(`文本 ${rows.length} 条，唯一 ${uniq} 条，重复 ${dups.length} 组`);
console.log('文件大小: ' + (size / 1024 / 1024).toFixed(2) + ' MB');
