// 从 src 中提取所有玩家可见文本（基于 AST，排除注释、CSS、代码标识符）
// 用法: node tools/extract-game-text.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parse } from '@babel/parser';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'tmp', 'game-text-raw.json');

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/;

// ---------- 文件 -> 分类 ----------
const CONFIG_CATEGORY = {
    'buildings.js': '建筑与生产',
    'buildingUpgrades.js': '建筑与生产',
    'buildingChains.js': '建筑与生产',
    'industryChains.js': '建筑与生产',
    'technologies.js': '科技',
    'epochs.js': '时代与世界',
    'countries.js': '时代与世界',
    'scenarios.js': '时代与世界',
    'difficulty.js': '时代与世界',
    'gameConstants.js': '时代与世界',
    'gameSpeeds.js': '时代与世界',
    'epicTheme.js': '时代与世界',
    'decrees.js': '章程与举措',
    'decrees_deprecated.js': '章程与举措',
    'polityEffects.js': '章程与举措',
    'politicalStances.js': '章程与举措',
    'ideologies.js': '章程与举措',
    'ideologyDsl.js': '章程与举措',
    'ideologySynergies.js': '章程与举措',
    'strata.js': '阶层与社会',
    'ownerTypes.js': '阶层与社会',
    'reputationSystem.js': '阶层与社会',
    'systemSynergies.js': '阶层与社会',
    'achievements.js': '成就与教程',
    'tutorialSteps.js': '成就与教程',
    'interactiveTutorialSteps.js': '成就与教程',
    'militaryUnits.js': '军事与外交',
    'militaryActions.js': '军事与外交',
    'diplomacy.js': '军事与外交',
    'officials.js': '名流与班底',
    'ministerExpansion.js': '名流与班底',
    'changelog.js': '更新日志',
};

const DIR_CATEGORY = {
    config: '系统配置',
    components: '界面文案',
    hooks: '系统提示',
    logic: '系统提示',
    utils: '系统提示',
    stores: '系统提示',
    workers: '系统提示',
};

function categoryOf(relPath) {
    const parts = relPath.split('/');
    if (parts[0] === 'src') parts.shift();
    const base = parts[parts.length - 1];
    if (base === 'WikiModal.jsx') return '游戏百科';
    if (base === 'cheatCodes.js') return '系统提示';
    if (parts.length === 1) return '界面文案'; // App.jsx / main.jsx 等根级入口
    if (parts[0] === 'config') {
        if (parts.includes('events')) return '事件';
        if (CONFIG_CATEGORY[base]) return CONFIG_CATEGORY[base];
        return '系统配置';
    }
    return DIR_CATEGORY[parts[0]] || '其他';
}

// 容器名 -> 中文实体类型
const CONTAINER_LABEL = {
    BUILDINGS: '建筑',
    BUILDING_UPGRADES: '建筑升级',
    TECHNOLOGIES: '科技',
    EVENTS: '事件',
    BASE_EVENTS: '事件',
    EPOCH_EVENTS: '事件',
    ECONOMIC_EVENTS: '事件',
    DIPLOMATIC_EVENTS: '事件',
    CLASS_CONFLICT_EVENTS: '事件',
    REBELLION_EVENTS: '事件',
    STATIC_DIPLOMATIC_EVENTS: '事件',
    COALITION_EVENTS: '事件',
    COALITION_REBELLION_EVENTS: '事件',
    DECREES: '法令',
    ACHIEVEMENTS: '成就',
    STRATA: '阶层',
    EPOCHS: '时代',
    COUNTRIES: '国家',
    UNITS: '军事单位',
    MILITARY_UNITS: '军事单位',
    OFFICIALS: '官员',
    TUTORIAL_STEPS: '教程步骤',
    INTERACTIVE_TUTORIAL_STEPS: '教程步骤',
    SCENARIOS: '场景',
    RESOURCES: '资源',
    CHANGELOG: '更新日志',
};

const STATUS_DEPRECATED = /deprecated|_old|backup/i;

function walk(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (/\.(js|jsx)$/.test(entry.name)) out.push(full);
    }
    return out;
}

function directProps(objNode) {
    const props = {};
    for (const p of objNode.properties || []) {
        if (p.type !== 'ObjectProperty' && p.type !== 'ObjectMethod') continue;
        let key = null;
        if (p.key.type === 'Identifier') key = p.key.name;
        else if (p.key.type === 'StringLiteral') key = p.key.value;
        else if (p.key.type === 'NumericLiteral') key = String(p.key.value);
        if (!key) continue;
        props[key] = p.value || p;
    }
    return props;
}

function litValue(node) {
    if (!node) return null;
    if (node.type === 'StringLiteral') return node.value;
    if (node.type === 'NumericLiteral') return String(node.value);
    if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
        return node.quasis.map((q) => q.value.cooked).join('');
    }
    return null;
}

function propKey(node) {
    if (!node) return '';
    if (node.key?.type === 'Identifier') return node.key.name;
    if (node.key?.type === 'StringLiteral') return node.key.value;
    if (node.key?.type === 'NumericLiteral') return String(node.key.value);
    return '';
}

function clean(s) {
    return s
        .replace(/[\u200b-\u200d\ufeff]/g, '')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

const records = [];
const errors = [];
const stats = { skippedStyle: 0, skippedCode: 0, dupRemoved: 0 };
const seen = new Set();
let seq = 0;

function nearestFieldKey(parents) {
    for (let i = parents.length - 1; i >= 0; i -= 1) {
        const p = parents[i];
        if (p.type === 'ObjectProperty' || p.type === 'ObjectMethod' || p.type === 'ClassProperty') {
            return propKey(p);
        }
        if (p.type === 'JSXAttribute') {
            if (p.name?.type === 'JSXIdentifier') return p.name.name;
            return '';
        }
        if (p.type === 'ObjectExpression' || p.type === 'ArrayExpression') return '';
    }
    return '';
}

function nearestCallName(parents) {
    for (let i = parents.length - 1; i >= 0; i -= 1) {
        const p = parents[i];
        if (p.type === 'CallExpression') {
            if (p.callee.type === 'Identifier') return p.callee.name;
            if (p.callee.type === 'MemberExpression' && p.callee.property.type === 'Identifier') {
                return p.callee.property.name;
            }
            return 'call';
        }
        if (p.type === 'ObjectExpression' || p.type === 'ArrayExpression') return '';
    }
    return '';
}

const INTERNAL_FUNCS = ['console', 'logger', 'warn', 'error', 'log', 'assert', 'debugLog', 'debug', 'trace', 'GameAnalytics', 'ga'];

function isInternal(parents) {
    for (let i = parents.length - 1; i >= 0; i -= 1) {
        const p = parents[i];
        if (p.type === 'CallExpression') {
            const c = p.callee;
            if (c.type === 'MemberExpression' && c.object.type === 'Identifier') {
                if (INTERNAL_FUNCS.includes(c.object.name)) return true;
            }
            if (c.type === 'Identifier' && INTERNAL_FUNCS.includes(c.name)) return true;
        }
        if (p.type === 'ThrowStatement') return true;
        if (p.type === 'ObjectExpression' || p.type === 'FunctionDeclaration') return false;
    }
    return false;
}

function inStyleTag(parents) {
    return parents.some(
        (p) => p.type === 'JSXElement' && p.openingElement?.name?.name === 'style'
    );
}

// 代码/CSS 片段而非文案
function looksLikeCode(text) {
    if (/@keyframes|@media|@font-face|transform:|box-shadow:|linear-gradient\(|rgba?\(/i.test(text)) return true;
    // HTML 兜底模板（如错误页 innerHTML）
    if (/^\s*<[a-z][\w-]*[\s>]/i.test(text) && /style\s*=|class\s*=|<\/(div|span|p|body)>/i.test(text)) return true;
    if (/^\s*(import|export)\s/.test(text)) return true;
    const braces = (text.match(/[{}]/g) || []).length;
    if (braces > 2 && braces / text.length > 0.05) return true;
    return false;
}

function containerOf(parents) {
    for (let i = parents.length - 1; i >= 0; i -= 1) {
        const p = parents[i];
        if (p.type === 'VariableDeclarator' && p.id.type === 'Identifier') return p.id.name;
    }
    return '';
}

function textTypeOf(field, text) {
    if (/^(name|title|label|shortName|displayName)$/i.test(field)) return '名称/标题';
    if (/^(desc|description|detail|intro|lore|flavor|effect|effectText|summary)$/i.test(field)) return '描述/说明';
    if (/^(text|optionText|buttonText|actionText|hint)$/i.test(field)) return '选项/按钮';
    if (/^\s*[+\-]?\d/.test(text) || /[+\-]\d+(\.\d+)?%/.test(text)) return '数值/效果';
    if (/^\$\{….+\}|.*\$\{…\}/.test(text)) return '动态模板';
    if (text.length <= 6 && !/[，。！？；：,.!?;:]/.test(text)) return '标签/短语';
    if (text.length >= 40) return '长文本';
    return '其他';
}

function push({ text, file, category, idChain, field, kind, isDynamic, line, container }) {
    const cleaned = clean(text);
    if (!cleaned) return;
    if (!CJK.test(cleaned)) return;
    if (looksLikeCode(cleaned)) {
        stats.skippedCode += 1;
        return;
    }
    // 精确去重：同文件同起始行同文本
    const dedupKey = `${file}:${line}:${cleaned}`;
    if (seen.has(dedupKey)) {
        stats.dupRemoved += 1;
        return;
    }
    seen.add(dedupKey);

    const top = idChain[0] || null;
    const sub = idChain.length > 1 ? idChain[idChain.length - 1] : null;
    let status = '正常';
    if (STATUS_DEPRECATED.test(file)) status = '已废弃';
    else if (kind === '内部日志') status = '调试日志';
    else if (file.includes('cheatCodes')) status = '调试/作弊';
    else if (file.includes('MusicPlayer')) status = '外部服务';

    seq += 1;
    records.push({
        seq,
        category,
        container: container || '',
        entityType: CONTAINER_LABEL[container] || '',
        entityId: top?.id || '',
        entityName: top?.name || '',
        subId: sub?.id || '',
        objectKey: idChain.length ? idChain[idChain.length - 1].objKey || '' : '',
        field: field || '',
        text: cleaned,
        length: [...cleaned].length,
        textType: textTypeOf(field, cleaned),
        kind,
        isDynamic: !!isDynamic,
        status,
        file,
        line,
    });
}

function traverse(node, parents, ctx, meta) {
    if (!node || typeof node.type !== 'string') return;

    let nextContainer = ctx.container;
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
        nextContainer = node.id.name;
    }

    let nextIdChain = ctx.idChain;
    let nextObjKey = '';
    if (node.type === 'ObjectExpression') {
        const props = directProps(node);
        const parent = parents[parents.length - 1];
        let objKey = '';
        if (parent?.type === 'ObjectProperty') objKey = propKey(parent);
        nextObjKey = objKey;

        let id =
            litValue(props.id) ||
            litValue(props.key) ||
            litValue(props.uid) ||
            litValue(props.eventId) ||
            litValue(props.version);
        const name = litValue(props.name) || litValue(props.title) || litValue(props.label);
        // 判断父对象是否是「字典集合」：{ foo: {...}, bar: {...} } 这种以键为标识的写法
        let dictLike = false;
        const grand = parents[parents.length - 2];
        if (grand?.type === 'ObjectExpression') {
            const vals = grand.properties
                .filter((p) => p.type === 'ObjectProperty')
                .map((p) => p.value);
            const objVals = vals.filter((v) => v.type === 'ObjectExpression').length;
            dictLike = vals.length >= 2 && objVals / vals.length >= 0.7;
        }
        // 无 id 但有展示名（或处于字典中）时，用外层键作为实体 id
        if (!id && (name || dictLike)) {
            if (parent?.type === 'ObjectProperty') {
                id = objKey;
            } else if (parent?.type === 'ArrayExpression') {
                for (let i = parents.length - 2; i >= 0; i -= 1) {
                    const p = parents[i];
                    if (p.type === 'ObjectProperty') {
                        id = propKey(p);
                        break;
                    }
                    if (p.type === 'ObjectExpression' || p.type === 'ArrayExpression') break;
                }
            }
        }
        if (id || name) {
            nextIdChain = [...ctx.idChain, { id: id || '', name: name || '', objKey }];
        }
    }

    const next = { ...ctx, container: nextContainer, idChain: nextIdChain };

    // JSX 文本：合并连续 JSXText 与表达式占位
    if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
        if (!inStyleTag(parents) && node.openingElement?.name?.name !== 'style') {
            const buf = [];
            let dynamic = false;
            const flush = () => {
                const text = buf.join('');
                buf.length = 0;
                if (!dynamic && !CJK.test(text)) {
                    dynamic = false;
                    return;
                }
                push({
                    text,
                    file: meta.file,
                    category: meta.category,
                    idChain: next.idChain,
                    field: nearestFieldKey(parents),
                    kind: 'JSX 界面文本',
                    isDynamic: dynamic,
                    line: node.loc?.start.line,
                    container: next.container,
                });
                dynamic = false;
            };
            for (const child of node.children || []) {
                if (child.type === 'JSXText') {
                    buf.push(child.value.replace(/\s+/g, ' '));
                } else if (child.type === 'JSXExpressionContainer') {
                    const e = child.expression;
                    if (e.type === 'StringLiteral') buf.push(e.value);
                    else if (e.type === 'TemplateLiteral' && e.expressions.length === 0) {
                        buf.push(e.quasis.map((q) => q.value.cooked).join(''));
                    } else {
                        buf.push('${…}');
                        dynamic = true;
                    }
                } else if (child.type === 'JSXElement') {
                    flush();
                }
            }
            flush();
        }
    }

    if (node.type === 'StringLiteral' && CJK.test(node.value)) {
        const parent = parents[parents.length - 1];
        push({
            text: node.value,
            file: meta.file,
            category: meta.category,
            idChain: next.idChain,
            field: nearestFieldKey(parents),
            kind: isInternal(parents)
                ? '内部日志'
                : parent?.type === 'JSXAttribute'
                  ? 'JSX 属性文本'
                  : parent?.type === 'ImportDeclaration'
                    ? '导入路径'
                    : nearestCallName(parents)
                      ? `函数参数(${nearestCallName(parents)})`
                      : '字符串字面量',
            isDynamic: false,
            line: node.loc?.start.line,
            container: next.container,
        });
        return;
    }

    if (node.type === 'TemplateLiteral' && node.quasis.some((q) => CJK.test(q.value.cooked || ''))) {
        if (inStyleTag(parents)) {
            stats.skippedStyle += 1;
            return;
        }
        const text = node.quasis
            .map((q, i) => {
                const cooked = q.value.cooked ?? '';
                if (i < node.expressions.length) {
                    const e = node.expressions[i];
                    if (e.type === 'Identifier') return `${cooked}\${${e.name}}`;
                    if (e.type === 'MemberExpression' && e.property.type === 'Identifier') {
                        return `${cooked}\${${e.property.name}}`;
                    }
                    return `${cooked}\${…}`;
                }
                return cooked;
            })
            .join('');
        push({
            text,
            file: meta.file,
            category: meta.category,
            idChain: next.idChain,
            field: nearestFieldKey(parents),
            kind: '模板字符串',
            isDynamic: node.expressions.length > 0,
            line: node.loc?.start.line,
            container: next.container,
        });
        return;
    }

    const childParents = [...parents, node];
    for (const key of Object.keys(node)) {
        if (['loc', 'start', 'end', 'leadingComments', 'trailingComments', 'innerComments', 'extra'].includes(key)) continue;
        const value = node[key];
        if (Array.isArray(value)) {
            for (const item of value) {
                if (item && typeof item.type === 'string') traverse(item, childParents, next, meta);
            }
        } else if (value && typeof value.type === 'string') {
            traverse(value, childParents, next, meta);
        }
    }
}

const files = walk(SRC);
for (const file of files) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    const code = fs.readFileSync(file, 'utf8');
    let ast;
    try {
        ast = parse(code, { sourceType: 'module', plugins: ['jsx'], errorRecovery: true });
    } catch (e) {
        errors.push({ file: rel, error: e.message });
        continue;
    }
    traverse(ast.program, [], { container: '', idChain: [] }, { file: rel, category: categoryOf(rel) });
}

// index.html 中的标题与页面级文案
const indexPath = path.join(ROOT, 'index.html');
if (fs.existsSync(indexPath)) {
    const html = fs.readFileSync(indexPath, 'utf8');
    const title = html.match(/<title>([\s\S]*?)<\/title>/i)?.[1];
    const desc = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1];
    const noscript = html.match(/<noscript>([\s\S]*?)<\/noscript>/i)?.[1]?.replace(/<[^>]+>/g, ' ');
    [
        ['页面标题 (<title>)', title],
        ['页面描述 (meta description)', desc],
        ['noscript 提示', noscript],
    ].forEach(([field, text]) => {
        if (text && text.trim() && CJK.test(text)) {
            push({
                text,
                file: 'index.html',
                category: '界面文案',
                idChain: [],
                field,
                kind: 'HTML 页面文本',
                line: 0,
                container: '',
            });
        }
    });
}

// 排序：按游戏系统顺序 -> 文件 -> 行号
const CATEGORY_ORDER = [
    '建筑与生产',
    '科技',
    '事件',
    '章程与举措',
    '名流与班底',
    '阶层与社会',
    '军事与外交',
    '时代与世界',
    '成就与教程',
    '游戏百科',
    '界面文案',
    '系统提示',
    '更新日志',
    '系统配置',
    '其他',
];
const catRank = (c) => {
    const i = CATEGORY_ORDER.indexOf(c);
    return i === -1 ? 99 : i;
};
records.sort((a, b) => {
    if (a.category !== b.category) return catRank(a.category) - catRank(b.category);
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    return a.line - b.line;
});
records.forEach((r, i) => (r.seq = i + 1));

const player = records.filter((r) => r.status === '正常' || r.status === '外部服务');
console.log('扫描文件:', files.length, '| 解析失败:', errors.length);
console.log('总记录:', records.length, '| 玩家可见(排除调试):', player.length);
console.log('剔除: CSS模板', stats.skippedStyle, '| 代码片段', stats.skippedCode, '| 精确重复', stats.dupRemoved);
console.log('\n按分类:');
const byCat = {};
for (const r of records) byCat[r.category] = (byCat[r.category] || 0) + 1;
Object.entries(byCat).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`  ${k}: ${v}`));
console.log('\n按状态:');
const byStatus = {};
for (const r of records) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
Object.entries(byStatus).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`  ${k}: ${v}`));
console.log('\n按文本类型:');
const byType = {};
for (const r of records) byType[r.textType] = (byType[r.textType] || 0) + 1;
Object.entries(byType).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`  ${k}: ${v}`));
console.log('\n唯一文本:', new Set(records.map((r) => r.text)).size);
console.log('总字符数:', records.reduce((s, r) => s + r.length, 0));
if (errors.length) errors.slice(0, 10).forEach((e) => console.log('  !', e.file, e.error));

fs.writeFileSync(OUT, JSON.stringify(records, null, 0), 'utf8');
console.log('\n已写出', path.relative(ROOT, OUT));
