// 游戏状态管理钩�?
// 集中管理所有游戏状态，避免App.jsx中状态定义过�?

import { useCallback, useEffect, useRef, useState } from 'react';
import { useGroupedState } from './useGroupedState';
import { COUNTRIES, DEFAULT_VASSAL_STATUS, RESOURCES, STRATA } from '../config';
import { HISTORY_STORAGE_LIMIT, LOG_STORAGE_LIMIT } from '../config/gameConstants';
import { isOldUpgradeFormat, migrateUpgradesToNewFormat } from '../utils/buildingUpgradeUtils';
import { migrateAllOfficialsForInvestment } from '../logic/officials/migration';
import { ensureFrontDefaults, generateFront } from '../logic/diplomacy/frontSystem';
import { ensureBattleDefaults } from '../logic/diplomacy/battleSystem';
import { migrateNationEconomy } from '../logic/diplomacy/economy';
import { calculateAITreasuryTargetRatio } from '../logic/diplomacy/economyUtils';
import { ensureAIMilitaryState, syncAINationMilitary, evaluateAIFrontPlan } from '../logic/diplomacy/aiWar';
import { DEFAULT_DIFFICULTY, getDifficultyConfig, getStartingSilverMultiplier, getInitialBuildings } from '../config/difficulty';
import { getScenarioById } from '../config/scenarios';
import { clampBootstrapPopulation } from '../utils/populationClamp';
import { createAnnualReportAccumulator } from '../utils/annualReport';
import { Share } from '@capacitor/share';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import {
    trackSaveGame, trackLoadGame, trackResetGame, trackNewGame, trackErrorError,
    trackExportSave, trackImportSave, trackCoalitionChange,
    trackIdeologyEquip, trackIdeologyUnequip,
    // [PR-1] 存档性能观测
    trackSaveDuration, trackSaveBytes, trackSavePath,
} from '../analytics/gaTracker';
// [PR-4] save.worker 客户端：把 5 片 shard 的 JSON.stringify 搬离主线程
// [PR-5] 同时提供 gzip 压缩开关（默认关闭，按灰度开启）
import { stringifyShardsInWorker, SAVE_WORKER_ERROR_KINDS, isSaveCompressionEnabled } from '../utils/saveWorkerClient';
import { trackSaveWorkerFallback } from '../analytics/gaTracker';

// [PR-5] 解压缩辅助：把 IDB 读到的 Uint8Array/ArrayBuffer/Blob 解成 JSON 字符串。
// 读取端永远尝试识别压缩负载，所以即便以后关掉写入侧的 gzip 开关，历史存档也能继续读。
const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

const toUint8 = async (raw) => {
    if (raw == null) return null;
    if (raw instanceof Uint8Array) return raw;
    if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    if (typeof Blob !== 'undefined' && raw instanceof Blob) {
        const buf = await raw.arrayBuffer();
        return new Uint8Array(buf);
    }
    return null;
};

const isGzipBytes = (bytes) => !!(bytes && bytes.length >= 2 && bytes[0] === GZIP_MAGIC_0 && bytes[1] === GZIP_MAGIC_1);

const decompressGzipToString = async (bytes) => {
    if (typeof DecompressionStream === 'undefined') {
        throw new Error('DecompressionStream unavailable');
    }
    const ds = new DecompressionStream('gzip');
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const text = await new Response(ds.readable).text();
    return text;
};

/**
 * 把从 IDB 读出的 shard 原始值规范化为字符串。
 *   - string: 原样返回（v2 未压缩路径）
 *   - Uint8Array/ArrayBuffer/Blob: 若是 gzip 头则解压，否则按 UTF-8 文本解码
 *   - 其它：返回 null，由调用方按"缺失"处理
 */
const normalizeShardRawToJsonString = async (raw) => {
    if (raw == null) return null;
    if (typeof raw === 'string') return raw;
    const bytes = await toUint8(raw);
    if (!bytes) return null;
    if (isGzipBytes(bytes)) {
        return decompressGzipToString(bytes);
    }
    // 兜底：非 gzip 的二进制（极少见），按 UTF-8 解码
    if (typeof TextDecoder !== 'undefined') {
        return new TextDecoder('utf-8').decode(bytes);
    }
    return null;
};

// 多存档槽位系�?
const SAVE_SLOT_COUNT = 10; // 手动存档槽位数量
const SAVE_SLOT_PREFIX = 'civ_game_save_slot_';
const AUTOSAVE_KEY = 'civ_game_autosave_v1';
// [PR-2] SAVE_FORMAT_VERSION v1 = 单块 JSON 全量存档；v2 = 分片存档（state/nations/history/market/social）
// v1 存档仍兼容读取；首次加载后保存时会自动升级为 v2
const SAVE_FORMAT_VERSION = 2;
const LEGACY_SAVE_FORMAT_VERSION = 1;
const DISCOVERY_SAVE_VERSION = 1;
const SAVE_FILE_EXTENSION = 'cgsave';
const SAVE_OBFUSCATION_KEY = 'civ_game_simple_mask_v1';
// Lower soft limit to prefer IndexedDB earlier (localStorage quota issues)
const LOCAL_STORAGE_SOFT_LIMIT = 1 * 1024 * 1024;
const EXTERNAL_SAVE_FLAG = '__externalSave';
const EXTERNAL_SAVE_STORAGE = 'indexeddb';
const SAVE_IDB_NAME = 'civ_game_save_db_v1';
const SAVE_IDB_STORE = 'saves';
const MAX_LOADED_MILITARY_CORPS = 800;
const MAX_LOADED_GENERALS = 1200;
const FAST_LOAD_MILITARY_ENTITY_THRESHOLD = 260;

// 兼容旧存档的 key（用于迁移）
const LEGACY_SAVE_KEY = 'civ_game_save_data_v1';
const ACHIEVEMENT_STORAGE_KEY = 'civ_game_achievements_v1';
const ACHIEVEMENT_PROGRESS_KEY = 'civ_game_achievement_progress_v1';

const hasIndexedDb = () => typeof indexedDB !== 'undefined';
const IDB_OPEN_TIMEOUT_MS = 8000;
const IDB_REQUEST_TIMEOUT_MS = 10000;

// [PERF] 单例缓存 IndexedDB 连接，避免每次存档操作都 open 新连接导致泄漏
let _dbInstance = null;
let _dbOpenPromise = null;

const openSaveDb = () => {
    if (_dbInstance) return Promise.resolve(_dbInstance);
    if (_dbOpenPromise) return _dbOpenPromise;

    _dbOpenPromise = new Promise((resolve, reject) => {
        if (!hasIndexedDb()) {
            reject(new Error('IndexedDB not available'));
            return;
        }

        let settled = false;
        const timeoutId = setTimeout(() => {
            if (settled) return;
            settled = true;
            _dbOpenPromise = null;
            reject(new Error('IndexedDB open timeout'));
        }, IDB_OPEN_TIMEOUT_MS);

        const settle = (handler) => (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            handler(value);
        };

        let request;
        try {
            request = indexedDB.open(SAVE_IDB_NAME, 1);
        } catch (error) {
            clearTimeout(timeoutId);
            _dbOpenPromise = null;
            reject(error);
            return;
        }

        request.onupgradeneeded = (event) => {
            const db = event.target.result;
            if (!db.objectStoreNames.contains(SAVE_IDB_STORE)) {
                db.createObjectStore(SAVE_IDB_STORE);
            }
        };
        request.onsuccess = settle(() => {
            const db = request.result;
            db.onclose = () => { _dbInstance = null; _dbOpenPromise = null; };
            db.onversionchange = () => { db.close(); _dbInstance = null; _dbOpenPromise = null; };
            _dbInstance = db;
            _dbOpenPromise = null;
            resolve(db);
        });
        request.onerror = settle(() => { _dbOpenPromise = null; reject(request.error || new Error('Failed to open IndexedDB')); });
        request.onblocked = settle(() => { _dbOpenPromise = null; reject(new Error('IndexedDB open blocked')); });
    });

    return _dbOpenPromise;
};

const readSaveFromIndexedDb = async (key) => {
    const db = await openSaveDb();
    return new Promise((resolve, reject) => {
        let settled = false;
        const timeoutId = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('IndexedDB read timeout'));
        }, IDB_REQUEST_TIMEOUT_MS);
        const settle = (handler) => () => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            handler();
        };
        try {
            const tx = db.transaction(SAVE_IDB_STORE, 'readonly');
            const store = tx.objectStore(SAVE_IDB_STORE);
            const request = store.get(key);
            request.onsuccess = settle(() => resolve(request.result || null));
            request.onerror = settle(() => reject(request.error || new Error('Failed to read save')));
            tx.onabort = settle(() => reject(tx.error || new Error('IndexedDB read aborted')));
        } catch (error) {
            settle(() => reject(error))();
        }
    });
};

const writeSaveToIndexedDb = async (key, value) => {
    const db = await openSaveDb();
    return new Promise((resolve, reject) => {
        let settled = false;
        const timeoutId = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('IndexedDB write timeout'));
        }, IDB_REQUEST_TIMEOUT_MS);
        const settle = (handler) => () => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            handler();
        };
        try {
            const tx = db.transaction(SAVE_IDB_STORE, 'readwrite');
            const store = tx.objectStore(SAVE_IDB_STORE);
            const request = store.put(value, key);
            request.onsuccess = settle(() => resolve(true));
            request.onerror = settle(() => reject(request.error || new Error('Failed to write save')));
            tx.onabort = settle(() => reject(tx.error || new Error('IndexedDB write aborted')));
        } catch (error) {
            settle(() => reject(error))();
        }
    });
};

const removeSaveFromIndexedDb = async (key) => {
    const db = await openSaveDb();
    return new Promise((resolve, reject) => {
        let settled = false;
        const timeoutId = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('IndexedDB delete timeout'));
        }, IDB_REQUEST_TIMEOUT_MS);
        const settle = (handler) => () => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            handler();
        };
        try {
            const tx = db.transaction(SAVE_IDB_STORE, 'readwrite');
            const store = tx.objectStore(SAVE_IDB_STORE);
            const request = store.delete(key);
            request.onsuccess = settle(() => resolve(true));
            request.onerror = settle(() => reject(request.error || new Error('Failed to delete save')));
            tx.onabort = settle(() => reject(tx.error || new Error('IndexedDB delete aborted')));
        } catch (error) {
            settle(() => reject(error))();
        }
    });
};

const buildExternalSaveStub = (payload, { storage = EXTERNAL_SAVE_STORAGE, sizeBytes = 0 } = {}) => ({
    [EXTERNAL_SAVE_FLAG]: true,
    storage,
    sizeBytes,
    updatedAt: payload.updatedAt,
    saveSource: payload.saveSource,
    difficulty: payload.difficulty,
    empireName: payload.empireName,
    daysElapsed: payload.daysElapsed,
    epoch: payload.epoch,
    population: payload.population,
});

const isExternalSaveStub = (data) => !!(data && data[EXTERNAL_SAVE_FLAG]);

// ══════════════════════════════════════════════════════════════════
// [PR-2] 分片存档（Sharded Save）相关工具
// ══════════════════════════════════════════════════════════════════
// 分片目标：把原本一个大 JSON（通常 1–3MB）拆成 5 个小 JSON 独立写入 IDB。
// 主线程不必一次 stringify 整个对象；每个分片独立 stringify + put，单次失败
// 不阻塞其它分片；未来可以结合 dirty-bit 只写变化过的分片。
//
// 分片划分原则：
//   state   —— 核心业务态，每 tick 都会变化但体积小（单数值 / 小对象）
//   nations —— 最大的单字段，独立分片便于后续只写它
//   history —— 时间序列+历史记录，体积中大、变化低频
//   market  —— 市场/价格历史，体积中等、变化中等
//   social  —— 阶层/建筑财务明细 + 派生历史，体积中大、变化中低
// ══════════════════════════════════════════════════════════════════

const SHARD_FLAG = '__shardedSave';
const SHARD_VERSION = 2;
const SHARD_NAMES = ['state', 'nations', 'history', 'market', 'social'];
const SHARD_KEY_SUFFIX = ':shard:';

// 哪些顶层字段属于哪个分片；未列出的字段全部归入 state 分片
const SHARD_FIELD_MAP = {
    nations: ['nations'],
    history: [
        'history',
        'annualReportHistory',
        'eventHistory',
        'logs',
        'vassalDiplomacyHistory',
    ],
    market: [
        'market',
        'priceHistory',
        'equilibriumPrices',
        'economicIndicators',
    ],
    social: [
        'classIncome',
        'classExpense',
        'classFinancialData',
        'buildingFinancialData',
        'classWealthHistory',
        'classNeedsHistory',
        'totalInfluence',
        'totalWealth',
        'activeBuffs',
        'activeDebuffs',
    ],
};

// field → shardName 反向映射
const SHARD_FIELD_INDEX = (() => {
    const idx = {};
    for (const [shard, fields] of Object.entries(SHARD_FIELD_MAP)) {
        for (const f of fields) idx[f] = shard;
    }
    return idx;
})();

const shardKeyFor = (baseKey, shardName) => `${baseKey}${SHARD_KEY_SUFFIX}${shardName}`;

// 把 flat payload 拆成 { state, nations, history, market, social } 五个子对象
const splitPayloadToShards = (payload) => {
    const shards = { state: {}, nations: null, history: {}, market: {}, social: {} };
    if (!payload || typeof payload !== 'object') return shards;
    for (const key of Object.keys(payload)) {
        const value = payload[key];
        const targetShard = SHARD_FIELD_INDEX[key];
        if (targetShard === 'nations') {
            shards.nations = value;
        } else if (targetShard) {
            shards[targetShard][key] = value;
        } else {
            shards.state[key] = value;
        }
    }
    return shards;
};

// 把五个分片合并回 flat payload；缺失分片用空兜底保证加载不 break
const mergeShardsToPayload = ({ state, nations, history, market, social } = {}) => {
    const merged = { ...(state || {}) };
    if (nations !== undefined && nations !== null) {
        merged.nations = nations;
    }
    if (history && typeof history === 'object') Object.assign(merged, history);
    if (market && typeof market === 'object') Object.assign(merged, market);
    if (social && typeof social === 'object') Object.assign(merged, social);
    return merged;
};

// 分片 stub（写入 localStorage 的小索引）：
//   保留现有 EXTERNAL_SAVE_FLAG 以便老 loadGame 分支自动走 IDB 路径
//   附加 SHARD_FLAG + shards 列表，让新 loadGame 分支识别"走分片读取"
const buildShardedSaveStub = (payload, { sizeBytes = 0, shardSizes = null, failedShards = null } = {}) => ({
    [EXTERNAL_SAVE_FLAG]: true,
    [SHARD_FLAG]: true,
    shardVersion: SHARD_VERSION,
    storage: 'idb-sharded',
    sizeBytes,
    updatedAt: payload?.updatedAt,
    saveSource: payload?.saveSource,
    difficulty: payload?.difficulty,
    empireName: payload?.empireName,
    daysElapsed: payload?.daysElapsed,
    epoch: payload?.epoch,
    population: payload?.population,
    shards: SHARD_NAMES.slice(),
    shardSizes: shardSizes || undefined,
    failedShards: failedShards && failedShards.length ? failedShards : undefined,
});

const isShardedSaveStub = (data) => !!(data && data[SHARD_FLAG] && Array.isArray(data.shards));


// 把"已经 stringify 好的字符串"换算成尺寸描述。
// PR-1：避免 new Blob + 重复 stringify。估算规则：
//  - ASCII 主导（游戏存档 JSON 绝大部分是 ASCII 字段名/数字） → 1 char ≈ 1 byte
//  - 尾部乘以 1.02 作为安全系数，防止 Unicode 字段（国家名中文）被低估
// 对"是否需要 IDB 分流"的阈值判断而言，这个近似足够精确。
const sizeDescFromString = (jsonString) => {
    if (typeof jsonString !== 'string') {
        return { bytes: 0, kb: '0', mb: '0', display: '0KB' };
    }
    const approxBytes = Math.ceil(jsonString.length * 1.02);
    const kb = (approxBytes / 1024).toFixed(1);
    const mb = (approxBytes / (1024 * 1024)).toFixed(2);
    return {
        bytes: approxBytes,
        kb,
        mb,
        display: approxBytes > 1024 * 1024 ? `${mb}MB` : `${kb}KB`,
    };
};


const getLoadedCorpsTotalUnits = (corps) => Object.values(corps?.units || {}).reduce((sum, count) => sum + Number(count || 0), 0);

const loadAchievementsFromStorage = () => {
    if (typeof window === 'undefined') return [];
    try {
        const raw = localStorage.getItem(ACHIEVEMENT_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
        console.warn('Failed to load achievements:', error);
        return [];
    }
};

const loadAchievementProgressFromStorage = () => {
    if (typeof window === 'undefined') return {};
    try {
        const raw = localStorage.getItem(ACHIEVEMENT_PROGRESS_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
        console.warn('Failed to load achievement progress:', error);
        return {};
    }
};

/**
 * 获取所有存档槽位信�?
 * @returns {Array} 存档槽位信息数组
 */
export const getAllSaveSlots = () => {
    if (typeof window === 'undefined') return [];

    const slots = [];

    // 获取手动存档槽位
    for (let i = 0; i < SAVE_SLOT_COUNT; i++) {
        const key = `${SAVE_SLOT_PREFIX}${i}`;
        const raw = localStorage.getItem(key);
        if (raw) {
            try {
                const data = JSON.parse(raw);
                const diffConfig = getDifficultyConfig(data.difficulty);
                slots.push({
                    slotIndex: i,
                    isEmpty: false,
                    name: `存档 ${i + 1}`,
                    empireName: data.empireName || null,
                    updatedAt: data.updatedAt,
                    daysElapsed: data.daysElapsed || 0,
                    epoch: data.epoch || 0,
                    population: data.population || 0,
                    difficulty: data.difficulty || DEFAULT_DIFFICULTY,
                    difficultyName: diffConfig?.name || '??',
                    difficultyIcon: diffConfig?.icon || '??',
                });
            } catch (e) {
                slots.push({ slotIndex: i, isEmpty: true, name: `存档 ${i + 1}` });
            }
        } else {
            slots.push({ slotIndex: i, isEmpty: true, name: `存档 ${i + 1}` });
        }
    }

    // 获取自动存档
    const autoRaw = localStorage.getItem(AUTOSAVE_KEY);
    if (autoRaw) {
        try {
            const data = JSON.parse(autoRaw);
            const diffConfig = getDifficultyConfig(data.difficulty);
            slots.push({
                slotIndex: -1,
                isAutoSave: true,
                isEmpty: false,
                name: '自动存档',
                empireName: data.empireName || null,
                updatedAt: data.updatedAt,
                daysElapsed: data.daysElapsed || 0,
                epoch: data.epoch || 0,
                population: data.population || 0,
                difficulty: data.difficulty || DEFAULT_DIFFICULTY,
                    difficultyName: diffConfig?.name || '??',
                    difficultyIcon: diffConfig?.icon || '??',
            });
        } catch (e) {
            // 自动存档损坏，忽�?
        }
    }

    return slots;
};

/**
 * 删除指定的存档槽位（独立函数，可在组件外调用�?
 * @param {number} slotIndex - 存档槽位索引�?-2为手动存档，-1为自动存档）
 * @returns {boolean} 是否删除成功
 */
export const deleteSaveSlot = (slotIndex) => {
    if (typeof window === 'undefined') return false;

    try {
        let targetKey;

        if (slotIndex === -1) {
            // 删除自动存档
            targetKey = AUTOSAVE_KEY;
        } else {
            // 删除手动存档槽位
            const safeIndex = Math.max(0, Math.min(SAVE_SLOT_COUNT - 1, slotIndex));
            targetKey = `${SAVE_SLOT_PREFIX}${safeIndex}`;
        }

        const rawData = localStorage.getItem(targetKey);
        if (!rawData) {
            return false;
        }

        try {
            const parsed = JSON.parse(rawData);
            // [PR-2] 分片存档：清理所有 shard:* key
            if (isShardedSaveStub(parsed)) {
                const shardNames = Array.isArray(parsed.shards) && parsed.shards.length
                    ? parsed.shards
                    : SHARD_NAMES;
                for (const name of shardNames) {
                    void removeSaveFromIndexedDb(shardKeyFor(targetKey, name));
                }
                void removeSaveFromIndexedDb(targetKey);
            } else if (isExternalSaveStub(parsed)) {
                void removeSaveFromIndexedDb(targetKey);
            }
        } catch (parseError) {
            // Ignore malformed save metadata
        }

        localStorage.removeItem(targetKey);
        return true;
    } catch (error) {
        console.error('Delete save slot failed:', error);
        return false;
    }
};

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

const toBase64 = (arrayBuffer) => {
    if (typeof window === 'undefined') {
        if (typeof Buffer !== 'undefined') {
            return Buffer.from(arrayBuffer).toString('base64');
        }
        throw new Error('Base64 编码不可�');
    }
    let binary = '';
    const bytes = new Uint8Array(arrayBuffer);
    const len = bytes.byteLength;
    for (let i = 0; i < len; i += 1) {
        binary += String.fromCharCode(bytes[i]);
    }
    return window.btoa(binary);
};

const fromBase64 = (base64) => {
    if (typeof window === 'undefined') {
        if (typeof Buffer !== 'undefined') {
            return Uint8Array.from(Buffer.from(base64, 'base64'));
        }
        throw new Error('Base64 解码不可�');
    }
    const binary = window.atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
};

const canObfuscate = !!textEncoder && !!textDecoder;

const encodeSavePayload = (payload) => {
    if (!canObfuscate) throw new Error('当前环境不支持写入混淆存�');
    const jsonBytes = textEncoder.encode(JSON.stringify(payload));
    const keyBytes = textEncoder.encode(SAVE_OBFUSCATION_KEY);
    const masked = new Uint8Array(jsonBytes.length);
    for (let i = 0; i < jsonBytes.length; i += 1) {
        masked[i] = jsonBytes[i] ^ keyBytes[i % keyBytes.length];
    }
    return toBase64(masked.buffer);
};

const decodeSavePayload = (encoded) => {
    if (!canObfuscate) throw new Error('当前环境不支持读取混淆存�');
    const maskedBytes = fromBase64(encoded);
    const keyBytes = textEncoder.encode(SAVE_OBFUSCATION_KEY);
    const restored = new Uint8Array(maskedBytes.length);
    for (let i = 0; i < maskedBytes.length; i += 1) {
        restored[i] = maskedBytes[i] ^ keyBytes[i % keyBytes.length];
    }
    return JSON.parse(textDecoder.decode(restored));
};

const INITIAL_RESOURCES = {
    food: 300,
    wood: 300,
    stone: 200,
    cloth: 80,
    plank: 0,
    brick: 0,
    iron: 0,
    tools: 0,
    copper: 0,
    papyrus: 0,
    spice: 0,
    coffee: 0,
    coal: 0,
    steel: 0,
    silver: 600,
    science: 0,
    culture: 300
};

const COUNTRY_IDS = COUNTRIES.map((country) => country.id);
const COUNTRY_ID_SET = new Set(COUNTRY_IDS);
const COUNTRY_TEMPLATE_MAP = new Map(COUNTRIES.map((country) => [country.id, country]));
const LEGACY_NATION_ID_ALIASES = {
    highland_mining: 'highland_mining_consortium',
    academy_principality: 'academy_principalities',
    mountain_clan: 'mountain_clans',
};

const normalizeNationId = (nationId) => {
    if (nationId === null || nationId === undefined) {
        return nationId;
    }

    if (nationId === 0 || nationId === '0' || nationId === 'player') {
        return 'player';
    }

    const rawId = String(nationId);
    if (COUNTRY_ID_SET.has(rawId)) {
        return rawId;
    }

    const aliasedId = LEGACY_NATION_ID_ALIASES[rawId];
    if (aliasedId && COUNTRY_ID_SET.has(aliasedId)) {
        return aliasedId;
    }

    const prefixMatches = COUNTRY_IDS.filter((countryId) => countryId.startsWith(rawId));
    if (prefixMatches.length === 1) {
        return prefixMatches[0];
    }

    return rawId;
};

const mergeCountryTemplate = (nation) => {
    if (!nation || nation.id === 'player' || nation.isRebelNation) {
        return nation;
    }

    const normalizedNationId = normalizeNationId(nation.id);
    const template = COUNTRY_TEMPLATE_MAP.get(normalizedNationId);
    if (!template) {
        return {
            ...nation,
            id: normalizedNationId,
        };
    }

    return {
        ...template,
        ...nation,
        id: normalizedNationId,
        appearEpoch: template.appearEpoch ?? nation.appearEpoch ?? 0,
        expireEpoch: template.expireEpoch ?? nation.expireEpoch ?? null,
        relation: Number.isFinite(nation.relation) ? nation.relation : 50,
        culturalTraits: {
            ...(template.culturalTraits || {}),
            ...(nation.culturalTraits || {}),
        },
        economyTraits: {
            ...(template.economyTraits || {}),
            ...(nation.economyTraits || {}),
            resourceBias: {
                ...(template.economyTraits?.resourceBias || {}),
                ...(nation.economyTraits?.resourceBias || {}),
            },
        },
        specialAbilities: Array.isArray(nation.specialAbilities)
            ? nation.specialAbilities
            : (Array.isArray(template.specialAbilities) ? template.specialAbilities : []),
    };
};

const buildInitialWealth = () => {
    const wealth = {};
    Object.keys(STRATA).forEach(key => {
        wealth[key] = STRATA[key].startingWealth || 0;
    });
    return wealth;
};

const sanitizeExpansionSettings = (settings = {}) => {
    if (!settings || typeof settings !== 'object') return {};
    const cleaned = {};
    Object.entries(settings).forEach(([buildingId, config]) => {
        if (!config || typeof config !== 'object') return;
        const { maxCount, ...rest } = config;
        cleaned[buildingId] = { ...rest };
    });
    return cleaned;
};

const buildInitialWealthHistory = () => {
    const history = {};
    Object.keys(STRATA).forEach(key => {
        history[key] = [];
    });
    return history;
};

const buildInitialNeedsHistory = () => {
    const history = {};
    Object.keys(STRATA).forEach(key => {
        history[key] = [];
    });
    return history;
};

const buildInitialLivingStandardStreaks = () => {
    const streaks = {};
    Object.keys(STRATA).forEach(key => {
        streaks[key] = { streak: 0, level: null };
    });
    return streaks;
};

const buildInitialHistory = () => {
    const classHistory = {};
    Object.keys(STRATA).forEach(key => {
        classHistory[key] = { pop: [], income: [], expense: [] };
    });
    return {
        treasury: [],
        tax: [],
        fiscalNetIncome: [],
        population: [],
        class: classHistory,
        // 经济指标历史
        gdp: [],
        cpi: [],
        ppi: [],
    };
};

const buildInitialMerchantState = () => ({
    pendingTrades: [],
    lastTradeTime: 0,
    lockedCapital: 0,

    // Trade 2.0: player-assigned merchants by nation id
    // Example: { 'rome': 10, 'egypt': 5 }
    merchantAssignments: {},

    // Trade 2.0: per-resource preference multipliers (1 = neutral)
    // Shape: { import: { food: 1.2 }, export: { iron: 1.5 } }
    merchantTradePreferences: { import: {}, export: {} },
});

// Use constants from gameConstants.js for consistent limits
const AUTO_SAVE_LIMITS = {
    history: HISTORY_STORAGE_LIMIT,
    classHistory: HISTORY_STORAGE_LIMIT,
    eventHistory: HISTORY_STORAGE_LIMIT,
    classSeries: HISTORY_STORAGE_LIMIT,
    marketHistory: HISTORY_STORAGE_LIMIT,
    logs: LOG_STORAGE_LIMIT,
};

// Aggressive limits are half of normal limits, minimum 5
const AUTO_SAVE_AGGRESSIVE_LIMITS = {
    history: Math.max(5, Math.floor(HISTORY_STORAGE_LIMIT / 3)),
    classHistory: Math.max(5, Math.floor(HISTORY_STORAGE_LIMIT / 3)),
    eventHistory: Math.max(5, Math.floor(HISTORY_STORAGE_LIMIT / 3)),
    classSeries: Math.max(5, Math.floor(HISTORY_STORAGE_LIMIT / 3)),
    marketHistory: Math.max(5, Math.floor(HISTORY_STORAGE_LIMIT / 3)),
    logs: Math.max(10, Math.floor(LOG_STORAGE_LIMIT / 2)),
};

const trimArray = (value, limit) => (Array.isArray(value) ? value.slice(-limit) : value);
const trimRecentLogs = (logs, limit) => (Array.isArray(logs) ? logs.slice(0, limit) : logs);

const trimClassSeriesMap = (seriesMap, limit) => {
    if (!seriesMap || typeof seriesMap !== 'object') {
        return seriesMap;
    }
    const trimmed = {};
    Object.keys(seriesMap).forEach((key) => {
        trimmed[key] = trimArray(seriesMap[key], limit);
    });
    return trimmed;
};

const trimHistorySnapshot = (history, limit) => {
    if (!history || typeof history !== 'object') {
        return history;
    }
    const next = {
        ...history,
        treasury: trimArray(history.treasury, limit),
        tax: trimArray(history.tax, limit),
        fiscalNetIncome: trimArray(history.fiscalNetIncome, limit),
        population: trimArray(history.population, limit),
    };
    if (history.class && typeof history.class === 'object') {
        const classHistory = {};
        Object.keys(history.class).forEach((key) => {
            const entry = history.class[key] || {};
            classHistory[key] = {
                ...entry,
                pop: trimArray(entry.pop, limit),
                income: trimArray(entry.income, limit),
                expense: trimArray(entry.expense, limit),
            };
        });
        next.class = classHistory;
    }
    return next;
};

// [NEW] 迁移旧版海外投资数据（从 input/output �?strategy�?
const migrateOverseasInvestments = (investments) => {
    if (!Array.isArray(investments)) return [];

    const normalize = (inv) => {
        const baseInv = inv.strategy ? { ...inv } : { ...inv };
        if (!baseInv.strategy) {
            if (inv.outputDest === 'home') {
                baseInv.strategy = 'RESOURCE_EXTRACTION';
            } else if (inv.inputSource === 'home') {
                baseInv.strategy = 'MARKET_DUMPING';
            } else {
                baseInv.strategy = 'PROFIT_MAX';
            }
        }
        if (!Number.isFinite(baseInv.count)) {
            baseInv.count = 1;
        }
        return baseInv;
    };

    const getGroupKey = (inv) => {
        const strategy = inv.strategy || 'PROFIT_MAX';
        return `${inv.targetNationId}::${inv.buildingId}::${inv.ownerStratum || 'capitalist'}::${strategy}`;
    };

    const merged = new Map();
    investments.forEach((raw) => {
        const inv = normalize(raw);
        const key = getGroupKey(inv);
        if (!merged.has(key)) {
            merged.set(key, inv);
            return;
        }
        const existing = merged.get(key);
        merged.set(key, {
            ...existing,
            count: (existing.count || 1) + (inv.count || 1),
            investmentAmount: (existing.investmentAmount || 0) + (inv.investmentAmount || 0),
            createdDay: Math.min(existing.createdDay || inv.createdDay || 0, inv.createdDay || 0),
        });
    });

    return Array.from(merged.values());
};

const migrateForeignInvestments = (investments) => {
    if (!Array.isArray(investments)) return [];

    const normalize = (inv) => {
        const baseInv = { ...inv };
        if (!baseInv.strategy) {
            baseInv.strategy = 'PROFIT_MAX';
        }
        if (!Number.isFinite(baseInv.count)) {
            baseInv.count = 1;
        }
        return baseInv;
    };

    const getGroupKey = (inv) => {
        const strategy = inv.strategy || 'PROFIT_MAX';
        return `${inv.ownerNationId}::${inv.buildingId}::${inv.investorStratum || 'capitalist'}::${strategy}`;
    };

    const merged = new Map();
    const nonOperating = []; // nationalized / suspended 等非运营记录单独保留，不参与 count 合并
    investments.forEach((raw) => {
        const inv = normalize(raw);
        if (inv.status !== 'operating') {
            nonOperating.push(inv);
            return;
        }
        const key = getGroupKey(inv);
        if (!merged.has(key)) {
            merged.set(key, inv);
            return;
        }
        const existing = merged.get(key);
        merged.set(key, {
            ...existing,
            count: (existing.count || 1) + (inv.count || 1),
            investmentAmount: (existing.investmentAmount || 0) + (inv.investmentAmount || 0),
            createdDay: Math.min(existing.createdDay || inv.createdDay || 0, inv.createdDay || 0),
        });
    });

    return [...Array.from(merged.values()), ...nonOperating];
};

const normalizeNationKeyedRecord = (record, valueMapper = (value) => value) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
        return record;
    }

    const normalized = {};
    Object.entries(record).forEach(([nationId, value]) => {
        normalized[normalizeNationId(nationId)] = valueMapper(value);
    });
    return normalized;
};

const normalizeNationObject = (nation) => {
    if (!nation || typeof nation !== 'object') {
        return nation;
    }

    return {
        ...nation,
        id: normalizeNationId(nation.id),
        warTarget: normalizeNationId(nation.warTarget),
        vassalOf: normalizeNationId(nation.vassalOf),
        overlordId: normalizeNationId(nation.overlordId),
        foreignRelations: normalizeNationKeyedRecord(nation.foreignRelations),
        foreignWars: normalizeNationKeyedRecord(nation.foreignWars, (war) => {
            if (!war || typeof war !== 'object') {
                return war;
            }

            return {
                ...war,
                attackerId: normalizeNationId(war.attackerId),
                defenderId: normalizeNationId(war.defenderId),
                targetNationId: normalizeNationId(war.targetNationId),
            };
        }),
    };
};

const normalizeOrganizationState = (diplomacyOrganizations) => {
    if (!diplomacyOrganizations || typeof diplomacyOrganizations !== 'object') {
        return diplomacyOrganizations;
    }

    return {
        ...diplomacyOrganizations,
        organizations: Array.isArray(diplomacyOrganizations.organizations)
            ? diplomacyOrganizations.organizations.map((org) => {
                if (!org || typeof org !== 'object') {
                    return org;
                }

                return {
                    ...org,
                    founderId: normalizeNationId(org.founderId),
                    leaderId: normalizeNationId(org.leaderId),
                    members: Array.isArray(org.members) ? org.members.map((memberId) => normalizeNationId(memberId)) : org.members,
                };
            })
            : [],
    };
};

const normalizeInvestmentRecord = (investment) => {
    if (!investment || typeof investment !== 'object') {
        return investment;
    }

    return {
        ...investment,
        targetNationId: normalizeNationId(investment.targetNationId),
        ownerNationId: normalizeNationId(investment.ownerNationId),
    };
};

const normalizeFrontRecord = (front) => {
    if (!front || typeof front !== 'object') {
        return front;
    }

    const attackerId = normalizeNationId(front.attackerId);
    const defenderId = normalizeNationId(front.defenderId);

    return {
        ...front,
        attackerId,
        defenderId,
        warId: typeof front.warId === 'string' && front.warId.includes('_vs_')
            ? `${attackerId}_vs_${defenderId}`
            : front.warId,
        resourceNodes: Array.isArray(front.resourceNodes)
            ? front.resourceNodes.map((node) => (
                node && typeof node === 'object'
                    ? {
                        ...node,
                        owner: normalizeNationId(node.owner),
                    }
                    : node
            ))
            : front.resourceNodes,
        infrastructure: Array.isArray(front.infrastructure)
            ? front.infrastructure.map((item) => (
                item && typeof item === 'object'
                    ? {
                        ...item,
                        owner: normalizeNationId(item.owner),
                    }
                    : item
            ))
            : front.infrastructure,
        destroyedBuildings: normalizeNationKeyedRecord(front.destroyedBuildings),
    };
};

const normalizeBattleRecord = (battle) => {
    if (!battle || typeof battle !== 'object') {
        return battle;
    }

    return {
        ...battle,
        attackerId: normalizeNationId(battle.attackerId),
        defenderId: normalizeNationId(battle.defenderId),
        attackerNationId: normalizeNationId(battle.attackerNationId),
        defenderNationId: normalizeNationId(battle.defenderNationId),
        winnerId: normalizeNationId(battle.winnerId),
        loserId: normalizeNationId(battle.loserId),
    };
};

const normalizeTradeRecord = (trade) => {
    if (!trade || typeof trade !== 'object') {
        return trade;
    }

    return {
        ...trade,
        partnerId: normalizeNationId(trade.partnerId),
        nationId: normalizeNationId(trade.nationId),
        targetNationId: normalizeNationId(trade.targetNationId),
        ownerNationId: normalizeNationId(trade.ownerNationId),
    };
};

const normalizeVassalDiplomacyEntry = (entry) => {
    if (!entry || typeof entry !== 'object') {
        return entry;
    }

    return {
        ...entry,
        nationId: normalizeNationId(entry.nationId),
        vassalId: normalizeNationId(entry.vassalId),
        overlordId: normalizeNationId(entry.overlordId),
        targetId: normalizeNationId(entry.targetId),
        targetNationId: normalizeNationId(entry.targetNationId),
    };
};

const normalizeLoadedSaveData = (rawData) => {
    if (!rawData || typeof rawData !== 'object') {
        return rawData;
    }

    const merchantState = rawData.merchantState && typeof rawData.merchantState === 'object'
        ? {
            ...rawData.merchantState,
            merchantAssignments: normalizeNationKeyedRecord(rawData.merchantState.merchantAssignments),
            assignments: normalizeNationKeyedRecord(rawData.merchantState.assignments),
            pendingTrades: Array.isArray(rawData.merchantState.pendingTrades)
                ? rawData.merchantState.pendingTrades.map(normalizeTradeRecord)
                : rawData.merchantState.pendingTrades,
        }
        : rawData.merchantState;

    const market = rawData.market && typeof rawData.market === 'object'
        ? {
            ...rawData.market,
            activeTrades: Array.isArray(rawData.market.activeTrades) ? rawData.market.activeTrades.map(normalizeTradeRecord) : rawData.market.activeTrades,
            tradeHistory: Array.isArray(rawData.market.tradeHistory) ? rawData.market.tradeHistory.map(normalizeTradeRecord) : rawData.market.tradeHistory,
            completedTrades: Array.isArray(rawData.market.completedTrades) ? rawData.market.completedTrades.map(normalizeTradeRecord) : rawData.market.completedTrades,
        }
        : rawData.market;

    return {
        ...rawData,
        selectedTarget: normalizeNationId(rawData.selectedTarget),
        nations: Array.isArray(rawData.nations) ? rawData.nations.map(normalizeNationObject) : rawData.nations,
        diplomacyOrganizations: normalizeOrganizationState(rawData.diplomacyOrganizations),
        overseasInvestments: Array.isArray(rawData.overseasInvestments) ? rawData.overseasInvestments.map(normalizeInvestmentRecord) : rawData.overseasInvestments,
        foreignInvestments: Array.isArray(rawData.foreignInvestments) ? rawData.foreignInvestments.map(normalizeInvestmentRecord) : rawData.foreignInvestments,
        activeFronts: Array.isArray(rawData.activeFronts) ? rawData.activeFronts.map(normalizeFrontRecord) : rawData.activeFronts,
        activeBattles: Array.isArray(rawData.activeBattles) ? rawData.activeBattles.map(normalizeBattleRecord) : rawData.activeBattles,
        militaryCorps: Array.isArray(rawData.militaryCorps)
            ? rawData.militaryCorps.map((corps) => (
                corps && typeof corps === 'object'
                    ? {
                        ...corps,
                        nationId: normalizeNationId(corps.nationId),
                    }
                    : corps
            ))
            : rawData.militaryCorps,
        generals: Array.isArray(rawData.generals)
            ? rawData.generals.map((general) => (
                general && typeof general === 'object'
                    ? {
                        ...general,
                        nationId: normalizeNationId(general.nationId),
                    }
                    : general
            ))
            : rawData.generals,
        merchantState,
        market,
        vassalDiplomacyQueue: Array.isArray(rawData.vassalDiplomacyQueue) ? rawData.vassalDiplomacyQueue.map(normalizeVassalDiplomacyEntry) : rawData.vassalDiplomacyQueue,
        vassalDiplomacyHistory: Array.isArray(rawData.vassalDiplomacyHistory) ? rawData.vassalDiplomacyHistory.map(normalizeVassalDiplomacyEntry) : rawData.vassalDiplomacyHistory,
    };
};

const collectReferencedNationIds = (data) => {
    const referencedNationIds = new Set();
    const addNationId = (nationId) => {
        const normalizedNationId = normalizeNationId(nationId);
        if (COUNTRY_ID_SET.has(normalizedNationId)) {
            referencedNationIds.add(normalizedNationId);
        }
    };

    addNationId(data.selectedTarget);

    const organizations = data.diplomacyOrganizations?.organizations || [];
    organizations.forEach((org) => {
        addNationId(org?.founderId);
        addNationId(org?.leaderId);
        if (Array.isArray(org?.members)) {
            org.members.forEach(addNationId);
        }
    });

    (data.overseasInvestments || []).forEach((investment) => {
        addNationId(investment?.targetNationId);
        addNationId(investment?.ownerNationId);
    });

    (data.foreignInvestments || []).forEach((investment) => {
        addNationId(investment?.targetNationId);
        addNationId(investment?.ownerNationId);
    });

    (data.activeFronts || []).forEach((front) => {
        addNationId(front?.attackerId);
        addNationId(front?.defenderId);
    });

    (data.activeBattles || []).forEach((battle) => {
        addNationId(battle?.attackerId);
        addNationId(battle?.defenderId);
        addNationId(battle?.winnerId);
        addNationId(battle?.loserId);
    });

    (data.militaryCorps || []).forEach((corps) => addNationId(corps?.nationId));
    (data.generals || []).forEach((general) => addNationId(general?.nationId));

    Object.keys(data.merchantState?.merchantAssignments || {}).forEach(addNationId);
    (data.merchantState?.pendingTrades || []).forEach((trade) => {
        addNationId(trade?.partnerId);
        addNationId(trade?.nationId);
        addNationId(trade?.targetNationId);
        addNationId(trade?.ownerNationId);
    });

    ['activeTrades', 'tradeHistory', 'completedTrades'].forEach((key) => {
        (data.market?.[key] || []).forEach((trade) => {
            addNationId(trade?.partnerId);
            addNationId(trade?.nationId);
            addNationId(trade?.targetNationId);
            addNationId(trade?.ownerNationId);
        });
    });

    (data.vassalDiplomacyQueue || []).forEach((entry) => {
        addNationId(entry?.nationId);
        addNationId(entry?.vassalId);
        addNationId(entry?.overlordId);
        addNationId(entry?.targetId);
        addNationId(entry?.targetNationId);
    });

    (data.vassalDiplomacyHistory || []).forEach((entry) => {
        addNationId(entry?.nationId);
        addNationId(entry?.vassalId);
        addNationId(entry?.overlordId);
        addNationId(entry?.targetId);
        addNationId(entry?.targetNationId);
    });

    return referencedNationIds;
};

const rebuildLoadedNationRoster = ({
    rawNations,
    referencedNationIds,
    playerState,
}) => {
    const loadedNationList = Array.isArray(rawNations)
        ? rawNations
            .filter((nation) => nation && typeof nation === 'object')
            .map(normalizeNationObject)
            .filter((nation) => nation?.id && nation.id !== 'player')
        : [];

    const loadedNationMap = new Map();
    loadedNationList.forEach((nation) => {
        if (!loadedNationMap.has(nation.id)) {
            loadedNationMap.set(nation.id, nation);
        }
    });

    const validLoadedNationIds = new Set(
        Array.from(loadedNationMap.keys()).filter((nationId) => COUNTRY_ID_SET.has(nationId))
    );
    const missingReferencedNationIds = Array.from(referencedNationIds)
        .filter((nationId) => !validLoadedNationIds.has(nationId));
    const currentEpoch = playerState?.epoch ?? 0;
    const severeRosterLoss = (
        !Array.isArray(rawNations)
        || validLoadedNationIds.size <= 1
    );
    const shouldRebuildRoster = (
        !Array.isArray(rawNations)
        || validLoadedNationIds.size === 0
        || missingReferencedNationIds.length > 0
    );

    if (!shouldRebuildRoster) {
        return {
            nations: loadedNationList,
            missingReferencedNationIds,
            rebuilt: false,
            severeRosterLoss,
        };
    }

    const bootstrapNations = buildInitialNations(playerState).map((nation) => {
        const loadedNation = loadedNationMap.get(nation.id);
        const appearEpoch = nation.appearEpoch ?? 0;
        const isExpired = nation.expireEpoch != null && currentEpoch > nation.expireEpoch;
        const fallbackDiscovered = severeRosterLoss
            ? (!isExpired && appearEpoch <= currentEpoch)
            : referencedNationIds.has(nation.id);
        if (loadedNation) {
            if (!severeRosterLoss) {
                return loadedNation;
            }

            return {
                ...loadedNation,
                discovered: fallbackDiscovered,
                _recoveredFromTemplate: true,
            };
        }

        return {
            ...nation,
            discovered: fallbackDiscovered,
            _recoveredFromTemplate: true,
        };
    });

    const extraLoadedNations = loadedNationList.filter((nation) => !COUNTRY_ID_SET.has(nation.id));

        return {
            nations: [...bootstrapNations, ...extraLoadedNations],
            missingReferencedNationIds,
            rebuilt: true,
            severeRosterLoss,
        };
    };

const trimMarketSnapshot = (market, limit) => {
    if (!market || typeof market !== 'object') {
        return market;
    }
    const trimSeriesMap = (seriesMap) => {
        if (!seriesMap || typeof seriesMap !== 'object') {
            return seriesMap;
        }
        const trimmed = {};
        Object.keys(seriesMap).forEach((key) => {
            trimmed[key] = trimArray(seriesMap[key], limit);
        });
        return trimmed;
    };
    return {
        ...market,
        priceHistory: trimSeriesMap(market.priceHistory),
        supplyHistory: trimSeriesMap(market.supplyHistory),
        demandHistory: trimSeriesMap(market.demandHistory),
    };
};

const compactSavePayload = (payload, { aggressive = false } = {}) => {
    const limits = aggressive ? AUTO_SAVE_AGGRESSIVE_LIMITS : AUTO_SAVE_LIMITS;

    // Compact nations array (remove history and unnecessary data from vassals)
    const compactNations = (nations) => {
        if (!Array.isArray(nations)) return nations;
        return nations.map(nation => {
            const compacted = { ...nation };
            const historyLimit = nation.isPlayer ? limits.history : Math.floor(limits.history / 2);
            const classSeriesLimit = nation.isPlayer ? limits.classSeries : Math.floor(limits.classSeries / 2);
            const eventLimit = nation.isPlayer ? limits.eventHistory : Math.floor(limits.eventHistory / 2);
            const logLimit = nation.isPlayer ? Math.min(limits.logs, 20) : Math.min(limits.logs, 10);

            if (aggressive) {
                delete compacted.history;
                delete compacted.classWealthHistory;
                delete compacted.classNeedsHistory;
                compacted.eventHistory = [];
                compacted.logs = [];
            } else {
                if (compacted.history) {
                    compacted.history = trimHistorySnapshot(compacted.history, historyLimit);
                }
                if (compacted.classWealthHistory) {
                    compacted.classWealthHistory = trimClassSeriesMap(compacted.classWealthHistory, classSeriesLimit);
                }
                if (compacted.classNeedsHistory) {
                    compacted.classNeedsHistory = trimClassSeriesMap(compacted.classNeedsHistory, classSeriesLimit);
                }
                if (compacted.eventHistory) {
                    compacted.eventHistory = trimArray(compacted.eventHistory, eventLimit);
                }
                if (compacted.logs) {
                    compacted.logs = trimRecentLogs(compacted.logs, logLimit);
                }
            }

            if (compacted.market) {
                if (aggressive || !nation.isPlayer) {
                    compacted.market = {
                        ...compacted.market,
                        priceHistory: {},
                        supplyHistory: {},
                        demandHistory: {},
                    };
                } else {
                    compacted.market = trimMarketSnapshot(compacted.market, Math.floor(limits.marketHistory / 2));
                }
            }

            return compacted;
        });
    };

    const compacted = {
        ...payload,
        history: trimHistorySnapshot(payload.history, limits.history),
        classWealthHistory: trimClassSeriesMap(payload.classWealthHistory, limits.classSeries),
        classNeedsHistory: trimClassSeriesMap(payload.classNeedsHistory, limits.classSeries),
        market: trimMarketSnapshot(payload.market, limits.marketHistory),
        eventHistory: trimArray(payload.eventHistory, limits.eventHistory),
        logs: trimRecentLogs(payload.logs, limits.logs),
        vassalDiplomacyHistory: trimArray(payload.vassalDiplomacyHistory, limits.eventHistory),
        nations: compactNations(payload.nations),
        clicks: [],
    };
    if (aggressive) {
        compacted.history = buildInitialHistory();
        compacted.classWealthHistory = buildInitialWealthHistory();
        compacted.classNeedsHistory = buildInitialNeedsHistory();
        compacted.eventHistory = trimArray(payload.eventHistory, Math.min(5, limits.eventHistory));
        compacted.logs = trimRecentLogs(payload.logs, Math.min(5, limits.logs));
    }
    return compacted;
};

const buildMinimalAutoSavePayload = (payload) => {
    // Ultra-minimal nations (only essential data)
    const minimalNations = Array.isArray(payload.nations) ? payload.nations.map(nation => {
        if (nation.isPlayer) {
            // Keep player nation but remove history
            return {
                ...nation,
                history: undefined,
                classWealthHistory: undefined,
                classNeedsHistory: undefined,
                eventHistory: [],
                logs: [],
                market: nation.market ? {
                    prices: nation.market.prices,
                    priceHistory: {},
                    supplyHistory: {},
                    demandHistory: {},
                } : undefined,
            };
        }
        // For vassals, keep only critical data
        return {
            id: nation.id,
            name: nation.name,
            isPlayer: nation.isPlayer,
            discovered: nation.discovered,
            _discoveredBy: nation._discoveredBy,
            resources: nation.resources,
            population: nation.population,
            wealth: nation.wealth,
            budget: nation.budget,
            economyTraits: nation.economyTraits,
            lastGiftToPlayerDay: nation.lastGiftToPlayerDay,
            buildings: nation.buildings,
            vassalType: nation.vassalType,
            overlordId: nation.overlordId,
            vassalPolicy: nation.vassalPolicy,
            independenceTendency: nation.independenceTendency,
            socialStructure: nation.socialStructure,
        };
    }) : [];

    return {
        saveFormatVersion: payload.saveFormatVersion,
        resources: payload.resources,
        population: payload.population,
        popStructure: payload.popStructure,
        maxPop: payload.maxPop,
        buildings: payload.buildings,
        buildingUpgrades: payload.buildingUpgrades,
        techsUnlocked: payload.techsUnlocked,
        epoch: payload.epoch,
        gameSpeed: payload.gameSpeed,
        isPaused: payload.isPaused,
        nations: minimalNations,
        classApproval: payload.classApproval,
        classInfluence: payload.classInfluence,
        classWealth: payload.classWealth,
        stability: payload.stability,
        daysElapsed: payload.daysElapsed,
        army: payload.army,
        militaryCorps: payload.militaryCorps,
        generals: payload.generals,
        activeFronts: payload.activeFronts,
        activeBattles: payload.activeBattles,
        taxes: payload.taxes,
        taxPolicies: payload.taxPolicies,
        jobFill: payload.jobFill,
        market: payload.market ? {
            prices: payload.market.prices,
            priceHistory: {},
            supplyHistory: {},
            demandHistory: {},
        } : undefined,
        overseasBuildings: payload.overseasBuildings || [],
        rebellionStates: payload.rebellionStates,
        rulingCoalition: payload.rulingCoalition,
        legitimacy: payload.legitimacy,
        officials: payload.officials,
        ministerAssignments: payload.ministerAssignments,
        activeDecrees: payload.activeDecrees || [],
        ideologyScore: payload.ideologyScore ?? 0,
        ideologyScoreSpent: payload.ideologyScoreSpent ?? 0,
        ideologyCollection: Array.isArray(payload.ideologyCollection) ? payload.ideologyCollection : [],
        equippedIdeologies: Array.isArray(payload.equippedIdeologies) ? payload.equippedIdeologies : [],
        ideologySlotCount: payload.ideologySlotCount ?? 3,
        ideologyCooldowns: payload.ideologyCooldowns || {},
        ideologyMilestones: Array.isArray(payload.ideologyMilestones) ? payload.ideologyMilestones : [],
        pendingIdeologyEmergence: payload.pendingIdeologyEmergence ?? null,
        autoSaveInterval: payload.autoSaveInterval,
        isAutoSaveEnabled: payload.isAutoSaveEnabled,
        difficulty: payload.difficulty,
        empireName: payload.empireName,
        updatedAt: payload.updatedAt,
        saveSource: 'auto-minimal',
        // Remove ALL heavy data
        history: undefined,
        classWealthHistory: undefined,
        classNeedsHistory: undefined,
        eventHistory: [],
        logs: [],
        clicks: [],
        // Remove non-essential fields
        maxPopBonus: undefined,
        birthAccumulator: undefined,
        activeTab: undefined,
        classWealthDelta: undefined,
        classIncome: undefined,
        classExpense: undefined,
        classFinancialData: undefined,
        totalInfluence: undefined,
        totalWealth: undefined,
        activeBuffs: undefined,
        activeDebuffs: undefined,
        classInfluenceShift: undefined,
        classShortages: undefined,
        classLivingStandard: undefined,
        livingStandardStreaks: undefined,
        migrationCooldowns: undefined,
        militaryQueue: undefined,
        selectedTarget: undefined,
        battleResult: undefined,
        playerInstallmentPayment: undefined,
        autoRecruitEnabled: undefined,
        targetArmyComposition: undefined,
        militaryWageRatio: undefined,
        lastBattleTargetId: undefined,
        lastBattleDay: undefined,
        annualReportBaseline: undefined,
        annualReportAccumulator: undefined,
        lastFestivalYear: undefined,
        showTutorial: undefined,
        currentEvent: undefined,
        merchantState: undefined,
        tradeStats: undefined,
        diplomacyOrganizations: undefined,
        vassalDiplomacyQueue: undefined,
        vassalDiplomacyHistory: [],
        foreignInvestmentPolicy: undefined,
        foreignInvestmentPolicyOverrides: undefined,
        eventEffectSettings: undefined,
        activeEventEffects: undefined,
        actionCooldowns: undefined,
        actionUsage: undefined,
        promiseTasks: undefined,
        lastAutoSaveTime: undefined,
        officialCandidates: undefined,
        lastSelectionDay: undefined,
        officialCapacity: undefined,
        lastMinisterExpansionDay: undefined,
        decreeCooldowns: undefined,
        quotaTargets: undefined,
    };
};

const DEFAULT_EVENT_EFFECT_SETTINGS = {
    approval: { duration: 30, decayRate: 0.04 },
    stability: { duration: 30, decayRate: 0.04 },
    // Economic effect settings - longer duration, slower decay
    resourceDemand: { duration: 60, decayRate: 0.02 },      // Resource demand modifier
    stratumDemand: { duration: 60, decayRate: 0.02 },       // Stratum consumption modifier
    buildingProduction: { duration: 45, decayRate: 0.025 }, // Building production modifier

    // UI / Log visibility settings
    logVisibility: {
        showMerchantTradeLogs: false,
        showTradeLogs: false,
        showOfficialLogs: false,
        showMusicPlayer: false,
    },
};

const buildInitialEventEffects = () => ({
    approval: [],
    stability: [],
    // Economic effects: array of { target, currentValue, remainingDays, decayRate, source }
    resourceDemand: [],      // target: resource key, currentValue: percentage modifier (e.g., 0.2 = +20%)
    stratumDemand: [],       // target: stratum key, currentValue: percentage modifier
    buildingProduction: [],  // target: building category or id, currentValue: percentage modifier
    // Forced subsidies from rebel ultimatums
    forcedSubsidy: [],       // { id, name, stratumKey, dailyAmount, remainingDays, createdAt }
});

const buildInitialDiplomacyOrganizations = () => ({
    organizations: [],
    lastGlobalGiftToPlayerDay: 0,
});

/**
 * 迁移旧存档中的组织数据，确保每个组织都有 founderId
 * @param {Object} diplomacyOrganizations - 外交组织数据
 * @returns {Object} 迁移后的组织数据
 */
const migrateDiplomacyOrganizations = (diplomacyOrganizations) => {
    if (!diplomacyOrganizations || typeof diplomacyOrganizations !== 'object') {
        return buildInitialDiplomacyOrganizations();
    }

    const organizations = Array.isArray(diplomacyOrganizations.organizations)
        ? diplomacyOrganizations.organizations
        : [];

    const migratedOrganizations = organizations
        .map(org => {
            // 如果组织已经�?founderId，直接返�?
            if (org.founderId) {
                return org;
            }

            // 旧存档兼容：使用第一个成员作为创始人
            const firstMember = org.members?.[0];
            if (!firstMember) {
                // 没有成员的组织应该被移除
                console.log(`[Save Migration] Removing organization "${org.name}" with no members.`);
                return null;
            }

            console.log(`[Save Migration] Organization "${org.name}" missing founderId, using first member: ${firstMember}`);
            return {
                ...org,
                founderId: firstMember,
            };
        })
        .filter(org => org !== null); // 移除无效组织

    const lastGlobalGiftToPlayerDay = Number.isFinite(diplomacyOrganizations.lastGlobalGiftToPlayerDay)
        ? diplomacyOrganizations.lastGlobalGiftToPlayerDay
        : 0;

    return {
        ...diplomacyOrganizations,
        organizations: migratedOrganizations,
        lastGlobalGiftToPlayerDay,
    };
};

const buildInitialOverseasBuildings = () => ([]);

const buildInitialMinisterAssignments = () => ({
    agriculture: null,
    industry: null,
    commerce: null,
    civic: null,
    military: null,
    diplomacy: null,
});

const buildInitialMinisterAutoExpansion = () => ({
    agriculture: true,
    industry: true,
    commerce: true,
    civic: true,
});

const buildInitialMinisterExpansionCooldowns = () => ({
    global: 0,
    agriculture: 0,
    industry: 0,
    commerce: 0,
    civic: 0,
});

const normalizeMinisterExpansionCooldowns = (value) => {
    const base = buildInitialMinisterExpansionCooldowns();
    if (Number.isFinite(value)) {
        return {
            ...base,
            global: value,
            agriculture: value,
            industry: value,
            commerce: value,
            civic: value,
        };
    }
    if (!value || typeof value !== 'object') {
        return base;
    }
    return {
        ...base,
        ...value,
    };
};

const isTradable = (resourceKey) => {
    if (resourceKey === 'silver') return false;
    const def = RESOURCES[resourceKey];
    if (!def) return false;
    return !def.type || def.type !== 'virtual';
};

const buildInitialMarket = () => {
    const prices = {};
    Object.keys(RESOURCES).forEach(key => {
        if (!isTradable(key)) return;
        prices[key] = Math.max(0.5, RESOURCES[key].basePrice || 1);
    });

    return {
        prices,
        demand: {},
        supply: {},
        wages: {},
        priceHistory: {},
        supplyHistory: {},
        demandHistory: {},
    };
};

const buildDefaultHeadTaxRates = () => {
    const rates = {};
    Object.keys(STRATA).forEach(key => {
        rates[key] = 0.05; // 默认 5% 奉献比例（直接存储比率，所见即所得）
    });
    return rates;
};

const buildDefaultResourceTaxRates = () => {
    const rates = {};
    Object.keys(RESOURCES).forEach(key => {
        if (!isTradable(key)) return;
        rates[key] = 0.05;
    });
    return rates;
};

const buildDefaultBusinessTaxRates = () => {
    const rates = {};
    // 默认所有建筑营业奉献�?（不收奉献也不补贴�?
    return rates;
};

const buildInitialNations = (playerState = null) => {
    // 如果提供了玩家状态，用于缩放新国家的初始�?
    const playerPopulation = playerState?.population || 0;
    const playerCivilianWealth = Object.values(playerState?.classWealth || {}).reduce((sum, value) => {
        return sum + Math.max(0, Number(value) || 0);
    }, 0);
    const playerWealth = (playerState?.resources?.silver || 0) + playerCivilianWealth * 0.35;
    const currentEpoch = playerState?.epoch || 0;

    return COUNTRIES.map(nation => {
        const appearEpoch = nation.appearEpoch ?? 0;
        const epochPopulationBaseline = 1 + appearEpoch * 0.3;
        const epochWealthBaseline = 1 + appearEpoch * 0.2;
        
        // 计算缩放因子：基于玩家当前发展水平和国家出现时代
        let populationScale = epochPopulationBaseline;
        let wealthScale = epochWealthBaseline;
        
        if (playerState && appearEpoch > 0) {
            // 如果国家出现时代晚于当前时代，说明是后期解锁的国�?
            // 需要根据玩家当前实力进行缩�?
            if (appearEpoch <= currentEpoch) {
                // 不再把 AI 缩到玩家的 20%-30%，否则后期解锁国家会像“几十人口小村落”。
                const playerPopulationScale = Math.max(0.75, Math.min(1.35, 0.75 + playerPopulation / 6000));
                const playerWealthScale = Math.max(0.7, Math.min(1.3, 0.7 + playerWealth / 60000));
                populationScale *= playerPopulationScale;
                wealthScale *= playerWealthScale;
            }
        }
        
        // 初始化库存：基于资源偏差，围绕目标库�?00波动
        const inventory = {};
        const targetInventory = 500;
        if (nation.economyTraits?.resourceBias) {
            Object.entries(nation.economyTraits.resourceBias).forEach(([resourceKey, bias]) => {
                // 使用�?aiEconomy.js 一致的目标库存公式
                const dynamicTarget = Math.round(500 * Math.pow(bias, 1.2));
                if (bias > 1) {
                    // 特产资源：高库存，在目标值的1.0-1.5倍之间（已经很高了）
                    inventory[resourceKey] = Math.floor(dynamicTarget * (1.0 + Math.random() * 0.5));
                } else if (bias < 1) {
                    // 稀缺资源：低库存，在目标值的0.3-0.6倍之�?
                    inventory[resourceKey] = Math.floor(dynamicTarget * (0.3 + Math.random() * 0.3));
                } else {
                    // 中性资源：中等库存，在目标值的0.8-1.2倍之�?
                    inventory[resourceKey] = Math.floor(dynamicTarget * (0.8 + Math.random() * 0.4));
                }
            });
        }

        // 初始化财富：应用缩放因子
        const baseWealth = nation.wealth ?? 800;
        const wealth = Math.floor(baseWealth * wealthScale);
        const budget = Math.floor(wealth * calculateAITreasuryTargetRatio({
            wealth,
            population: nation.population || 100,
            epoch: appearEpoch,
            isAtWar: false,
            aggression: nation.aggression || 0.3,
            capacityUsage: 0.55,
            developmentRate: nation.economyTraits?.developmentRate || 1.0,
        }));
        
        const wealthRating = Math.max(0.4, wealth / 800);
        const baseVolatility = typeof nation.marketVolatility === 'number'
            ? Math.min(0.9, Math.max(0.1, nation.marketVolatility))
            : 0.3;
        const populationLean = nation.culturalTraits?.agriculturalFocus ? 1.15 : 1;
        const populationFactor = Math.min(2.5, Math.max(0.6, wealthRating * populationLean));
        const wealthFactor = Math.min(
            3.5,
            Math.max(
                0.5,
                wealthRating * (1 + Math.max(0, appearEpoch) * 0.05)
            )
        );

        // 初始化基础人口：应用缩放因�?
        const basePopulation = Math.floor((1000 + Math.floor(Math.random() * 500)) * populationScale); // 应用缩放
        const vassalStatus = {
            vassalOf: Object.prototype.hasOwnProperty.call(nation, 'vassalOf')
                ? nation.vassalOf
                : DEFAULT_VASSAL_STATUS.vassalOf,
            vassalType: Object.prototype.hasOwnProperty.call(nation, 'vassalType')
                ? nation.vassalType
                : DEFAULT_VASSAL_STATUS.vassalType,
            tributeRate: Number.isFinite(nation.tributeRate)
                ? nation.tributeRate
                : DEFAULT_VASSAL_STATUS.tributeRate,
            independencePressure: Number.isFinite(nation.independencePressure)
                ? nation.independencePressure
                : DEFAULT_VASSAL_STATUS.independencePressure,
        };

        return {
            ...nation,
            relation: 50,
            // 渐进式发现：初始时代国家默认已发现，其余待发现
            discovered: appearEpoch <= currentEpoch,
            treaties: Array.isArray(nation.treaties) ? nation.treaties : [],
            openMarketUntil: nation.openMarketUntil ?? null,
            peaceTreatyUntil: nation.peaceTreatyUntil ?? null,
            ...vassalStatus,
            organizationMemberships: Array.isArray(nation.organizationMemberships)
                ? nation.organizationMemberships
                : [],
            overseasAssets: Array.isArray(nation.overseasAssets) ? nation.overseasAssets : [],
            warScore: nation.warScore ?? 0,
            isAtWar: nation.isAtWar ?? false,
            wealth,
            budget,
            inventory,
            enemyLosses: 0,
            warDuration: 0,
            warStartDay: null,
            lastLootDay: null,
            militaryStrength: 1.0, // 初始军事实力为满�?
            population: basePopulation, // 初始人口
            wealthTemplate: wealth,
            foreignPower: {
                baseRating: wealthRating,
                volatility: baseVolatility,
                appearEpoch,
                populationFactor,
                wealthFactor,
            },
            economyTraits: {
                ...nation.economyTraits,
                baseWealth: wealth, // 保存基础财富用于恢复
                basePopulation, // 保存基础人口用于恢复
            },
        };
    });
};

const buildScenarioPopulation = (scenarioOverrides) => {
    if (!scenarioOverrides?.popStructure) return null;
    const total = Object.values(scenarioOverrides.popStructure)
        .reduce((sum, value) => sum + (Number(value) || 0), 0);
    return total || null;
};

/**
 * 游戏状态管理钩�?
 * 集中管理所有游戏状�?
 * @returns {Object} 包含所有状态和状态更新函数的对象
 */
export const useGameState = () => {
    // ========== 基础资源状�?==========
    const [resources, setResourcesState] = useState(INITIAL_RESOURCES);

    // ========== 人口与社会状�?==========
    const [population, setPopulation] = useState(5);
    const [popStructure, setPopStructure] = useState({});
    const [maxPop, setMaxPop] = useState(10);
    const [birthAccumulator, setBirthAccumulator] = useState(0);
    // 额外人口上限加成（如通过割地获得），不会被每日模拟覆�?
    const [maxPopBonus, setMaxPopBonus] = useState(0);

    // ========== 建筑与科技状�?==========
    const [buildings, setBuildings] = useState({});
    const [buildingUpgrades, setBuildingUpgrades] = useState({}); // 建筑升级等级 { buildingId: { level: count } } - 每个等级的建筑数�?
    const [techsUnlocked, setTechsUnlocked] = useState([]);
    const [epoch, setEpoch] = useState(0);

    // ========== 理念系统状态 ==========
    // ========== 理念系统（grouped: 10 useState → 1 useReducer） ==========
    const { values: _ideologyState, setters: _ideologySetters, resetAll: _resetIdeologyState } = useGroupedState({
        ideologyScore: 0,
        ideologyScoreSpent: 0,
        ideologyCollection: [], // [{ id, level }]
        equippedIdeologies: [], // string[]
        ideologySlotCount: 3,
        ideologyCooldowns: {}, // { [id]: days }
        ideologyMilestones: [], // string[]
        pendingIdeologyEmergence: null, // null | { candidates }
        ideologyEmergenceRarityBonus: 0, // 跳过累积的稀有度加成（0~3）
        lastEmergenceWasSkipped: false, // 上次涌现是否是跳过（用于判断加成是否留存）
    });
    const ideologyScore = _ideologyState.ideologyScore;
    const setIdeologyScore = _ideologySetters.setIdeologyScore;
    const ideologyScoreSpent = _ideologyState.ideologyScoreSpent;
    const setIdeologyScoreSpent = _ideologySetters.setIdeologyScoreSpent;
    const ideologyCollection = _ideologyState.ideologyCollection;
    const setIdeologyCollection = _ideologySetters.setIdeologyCollection;
    const equippedIdeologies = _ideologyState.equippedIdeologies;
    const setEquippedIdeologies = _ideologySetters.setEquippedIdeologies;
    const ideologySlotCount = _ideologyState.ideologySlotCount;
    const setIdeologySlotCount = _ideologySetters.setIdeologySlotCount;
    const ideologyCooldowns = _ideologyState.ideologyCooldowns;
    const setIdeologyCooldowns = _ideologySetters.setIdeologyCooldowns;
    const ideologyMilestones = _ideologyState.ideologyMilestones;
    const setIdeologyMilestones = _ideologySetters.setIdeologyMilestones;
    const pendingIdeologyEmergence = _ideologyState.pendingIdeologyEmergence;
    const setPendingIdeologyEmergence = _ideologySetters.setPendingIdeologyEmergence;
    const ideologyEmergenceRarityBonus = _ideologyState.ideologyEmergenceRarityBonus;
    const setIdeologyEmergenceRarityBonus = _ideologySetters.setIdeologyEmergenceRarityBonus;
    const lastEmergenceWasSkipped = _ideologyState.lastEmergenceWasSkipped;
    const setLastEmergenceWasSkipped = _ideologySetters.setLastEmergenceWasSkipped;

    // ========== 游戏控制状态（grouped: 12 useState → 1 useReducer） ==========
    const { values: _gameControlState, setters: _gameControlSetters, resetAll: _resetGameControlState } = useGroupedState({
        activeTab: 'overview',
        gameSpeed: 1,
        isPaused: false,
        pausedBeforeEvent: false, // 事件触发前的暂停状态
        autoSaveInterval: 60, // 自动存档间隔（秒）
        isAutoSaveEnabled: true, // 自动存档开关
        lastAutoSaveTime: Date.now(), // 上次自动存档时间
        autoSaveBlocked: false, // 自动存档因配额被禁用
        isSaving: false, // UI保存状态指示
        difficulty: DEFAULT_DIFFICULTY, // 游戏难度
        empireName: '我的帝国', // 国家/帝国名称
        eventConfirmationEnabled: false, // 事件二次确认开关
    });
    const activeTab = _gameControlState.activeTab;
    const setActiveTab = _gameControlSetters.setActiveTab;
    const gameSpeed = _gameControlState.gameSpeed;
    const setGameSpeed = _gameControlSetters.setGameSpeed;
    const isPaused = _gameControlState.isPaused;
    const setIsPaused = _gameControlSetters.setIsPaused;
    const pausedBeforeEvent = _gameControlState.pausedBeforeEvent;
    const setPausedBeforeEvent = _gameControlSetters.setPausedBeforeEvent;
    const autoSaveInterval = _gameControlState.autoSaveInterval;
    const setAutoSaveInterval = _gameControlSetters.setAutoSaveInterval;
    const isAutoSaveEnabled = _gameControlState.isAutoSaveEnabled;
    const setIsAutoSaveEnabled = _gameControlSetters.setIsAutoSaveEnabled;
    const lastAutoSaveTime = _gameControlState.lastAutoSaveTime;
    const setLastAutoSaveTime = _gameControlSetters.setLastAutoSaveTime;
    const autoSaveBlocked = _gameControlState.autoSaveBlocked;
    const setAutoSaveBlocked = _gameControlSetters.setAutoSaveBlocked;
    const isSaving = _gameControlState.isSaving;
    const setIsSaving = _gameControlSetters.setIsSaving;
    const difficulty = _gameControlState.difficulty;
    const setDifficulty = _gameControlSetters.setDifficulty;
    const empireName = _gameControlState.empireName;
    const setEmpireName = _gameControlSetters.setEmpireName;
    const eventConfirmationEnabled = _gameControlState.eventConfirmationEnabled;
    const setEventConfirmationEnabled = _gameControlSetters.setEventConfirmationEnabled;
    const savingIndicatorTimer = useRef(null);
    const autoSaveQuotaNotifiedRef = useRef(false);
    // [PR-3] 分片增量写入缓存：
    //   结构为 { [targetKey]: { state: lastJson, nations: lastJson, ... } }
    //   每次成功 writeShardedSave 后记录每片的 JSON 字符串；下次 autoSave
    //   时把当前 shard JSON 和上一份做 O(n) 字符串比较，只把变化过的分片写回 IDB。
    //   手动存档 / 槽位切换 / applyLoadedGameState 后会清空这个缓存以强制全量写入。
    const lastSavedShardJsonsRef = useRef({});

    // ========== Pending Actions Queue（玩家操作增量队列）==========
    // 解决 tick 覆盖玩家操作的竞争条件：
    // buyBuilding/sellBuilding 将增量写入此队列，tick 启动时合并到 simulationParams
    const pendingActionsRef = useRef({
        buildingDeltas: {},   // { [buildingId]: deltaCount } 正数=购买，负数=出售
        resourceDeltas: {},   // { [resourceId]: deltaAmount } 负数=消耗
    });

    // ========== 政令与外交状态（grouped: 7 useState → 1 useReducer） ==========
    const { values: _diplomacyState, setters: _diplomacySetters, resetAll: _resetDiplomacyState } = useGroupedState({
        nations: buildInitialNations(),
        diplomaticReputation: 50, // 国际声誉 (0-100)
        overseasInvestments: [],    // 玩家在附庸国的投资
        foreignInvestments: [],
        foreignInvestmentPolicy: 'normal',      // 外国在玩家国的投资
        foreignInvestmentPolicyOverrides: {},  // 逐国奉献比例覆盖
    });
    const nations = _diplomacyState.nations;
    const setNations = _diplomacySetters.setNations;
    const diplomaticReputation = _diplomacyState.diplomaticReputation;
    const setDiplomaticReputation = _diplomacySetters.setDiplomaticReputation;
    const overseasInvestments = _diplomacyState.overseasInvestments;
    const setOverseasInvestments = _diplomacySetters.setOverseasInvestments;
    const foreignInvestments = _diplomacyState.foreignInvestments;
    const setForeignInvestments = _diplomacySetters.setForeignInvestments;
    const foreignInvestmentPolicy = _diplomacyState.foreignInvestmentPolicy;
    const setForeignInvestmentPolicy = _diplomacySetters.setForeignInvestmentPolicy;
    const foreignInvestmentPolicyOverrides = _diplomacyState.foreignInvestmentPolicyOverrides;
    const setForeignInvestmentPolicyOverrides = _diplomacySetters.setForeignInvestmentPolicyOverrides;

    // ========== 名流系统（grouped: 8 useState → 1 useReducer） ==========
    const { values: _officialState, setters: _officialSetters, resetAll: _resetOfficialState } = useGroupedState({
        officials: [],           // 当前雇佣的名流
        officialsSimCursor: 0, // 名流分片模拟游标
        officialCandidates: [], // 当前候选人列表
        lastSelectionDay: -999,   // 上次举办选拔的时间
        officialCapacity: 2,      // 名流容量
        ministerAssignments: buildInitialMinisterAssignments(),
        ministerAutoExpansion: buildInitialMinisterAutoExpansion(),
        lastMinisterExpansionDay: buildInitialMinisterExpansionCooldowns(),
    });
    const officials = _officialState.officials;
    const setOfficials = _officialSetters.setOfficials;
    const officialsSimCursor = _officialState.officialsSimCursor;
    const setOfficialsSimCursor = _officialSetters.setOfficialsSimCursor;
    const officialCandidates = _officialState.officialCandidates;
    const setOfficialCandidates = _officialSetters.setOfficialCandidates;
    const lastSelectionDay = _officialState.lastSelectionDay;
    const setLastSelectionDay = _officialSetters.setLastSelectionDay;
    const officialCapacity = _officialState.officialCapacity;
    const setOfficialCapacity = _officialSetters.setOfficialCapacity;
    // 注意：产业政策已迁移为逐名流字段 official.propertyPolicy（默认 'private'）
    const ministerAssignments = _officialState.ministerAssignments;
    const setMinisterAssignments = _officialSetters.setMinisterAssignments;
    const ministerAutoExpansion = _officialState.ministerAutoExpansion;
    const setMinisterAutoExpansion = _officialSetters.setMinisterAutoExpansion;
    const lastMinisterExpansionDay = _officialState.lastMinisterExpansionDay;
    const setLastMinisterExpansionDay = _officialSetters.setLastMinisterExpansionDay;
    // ========== 班底协同系统（grouped: 6 useState → 1 useReducer） ==========
    const { values: _policyState, setters: _policySetters, resetAll: _resetPolicyState } = useGroupedState({
        decrees: [],
        activeDecrees: {},           // 当前生效的临时法令
        decreeCooldowns: {},       // 法令冷却时间
        quotaTargets: {},             // 统筹调配群体配额目标
        expansionSettings: {},   // 自由市场建筑扩张设置
        priceControls: {
            enabled: false,
            governmentBuyPrices: {},
            governmentSellPrices: {},
        },
    });
    const decrees = _policyState.decrees;
    const setDecrees = _policySetters.setDecrees;
    const activeDecrees = _policyState.activeDecrees;
    const setActiveDecrees = _policySetters.setActiveDecrees;
    const decreeCooldowns = _policyState.decreeCooldowns;
    const setDecreeCooldowns = _policySetters.setDecreeCooldowns;
    const setDecreCooldowns = setDecreeCooldowns; // 兼容旧拼写调用
    const quotaTargets = _policyState.quotaTargets;
    const setQuotaTargets = _policySetters.setQuotaTargets;
    const expansionSettings = _policyState.expansionSettings;
    const setExpansionSettings = _policySetters.setExpansionSettings;
    const priceControls = _policyState.priceControls;
    const setPriceControls = _policySetters.setPriceControls;


    // ========== 社会阶层（grouped: 18 useState → 1 useReducer, classWealth kept separate for custom setter） ==========
    const { values: _socialState, setters: _socialSetters, resetAll: _resetSocialState } = useGroupedState({
        classApproval: {},
        approvalBreakdown: {}, // [NEW] 各阶层满意度分解数据
        classInfluence: {},
        classWealthDelta: {},
        classIncome: {},
        classExpense: {},
        classFinancialData: {}, // Detailed financial breakdown
        buildingFinancialData: {}, // Per-building realized financial stats
        stateBuildingSilverOutput: 0,
        totalInfluence: 0,
        totalWealth: 0,
        activeBuffs: [],
        activeDebuffs: [],
        classInfluenceShift: {},
        classShortages: {},
        classLivingStandard: {}, // 各阶层生活水平数据
        livingStandardStreaks: buildInitialLivingStandardStreaks(),
        migrationCooldowns: {}, // 阶层迁移冷却状态 { roleKey: ticksRemaining }
        taxShock: {}, // [NEW] 各阶层累积奉献冲击值 { roleKey: number }
    });
    const classApproval = _socialState.classApproval;
    const setClassApproval = _socialSetters.setClassApproval;
    const approvalBreakdown = _socialState.approvalBreakdown;
    const setApprovalBreakdown = _socialSetters.setApprovalBreakdown;
    const classInfluence = _socialState.classInfluence;
    const setClassInfluence = _socialSetters.setClassInfluence;
    const [classWealth, setClassWealthState] = useState(buildInitialWealth());
    const classWealthDelta = _socialState.classWealthDelta;
    const setClassWealthDelta = _socialSetters.setClassWealthDelta;
    const classIncome = _socialState.classIncome;
    const setClassIncome = _socialSetters.setClassIncome;
    const classExpense = _socialState.classExpense;
    const setClassExpense = _socialSetters.setClassExpense;
    const classFinancialData = _socialState.classFinancialData;
    const setClassFinancialData = _socialSetters.setClassFinancialData;
    const buildingFinancialData = _socialState.buildingFinancialData;
    const setBuildingFinancialData = _socialSetters.setBuildingFinancialData;
    const stateBuildingSilverOutput = _socialState.stateBuildingSilverOutput;
    const setStateBuildingSilverOutput = _socialSetters.setStateBuildingSilverOutput;
    const totalInfluence = _socialState.totalInfluence;
    const setTotalInfluence = _socialSetters.setTotalInfluence;
    const totalWealth = _socialState.totalWealth;
    const setTotalWealth = _socialSetters.setTotalWealth;
    const activeBuffs = _socialState.activeBuffs;
    const setActiveBuffs = _socialSetters.setActiveBuffs;
    const activeDebuffs = _socialState.activeDebuffs;
    const setActiveDebuffs = _socialSetters.setActiveDebuffs;
    const classInfluenceShift = _socialState.classInfluenceShift;
    const setClassInfluenceShift = _socialSetters.setClassInfluenceShift;
    const classShortages = _socialState.classShortages;
    const setClassShortages = _socialSetters.setClassShortages;
    const classLivingStandard = _socialState.classLivingStandard;
    const setClassLivingStandard = _socialSetters.setClassLivingStandard;
    const livingStandardStreaks = _socialState.livingStandardStreaks;
    const setLivingStandardStreaks = _socialSetters.setLivingStandardStreaks;
    const migrationCooldowns = _socialState.migrationCooldowns;
    const setMigrationCooldowns = _socialSetters.setMigrationCooldowns;
    const taxShock = _socialState.taxShock;
    const setTaxShock = _socialSetters.setTaxShock;
    // Kept as independent useState (high-frequency or special handling)
    const [classWealthHistory, setClassWealthHistory] = useState(buildInitialWealthHistory());
    const [classNeedsHistory, setClassNeedsHistory] = useState(buildInitialNeedsHistory());
    const [stability, setStability] = useState(50);
    const [stratumDetailView, setStratumDetailView] = useState(null);
    const [resourceDetailView, setResourceDetailView] = useState(null);
    const [populationDetailView, setPopulationDetailView] = useState(false);
    const [history, setHistory] = useState(buildInitialHistory());
    
    // ========== 经济指标与财政（grouped: 7 useState → 1 useReducer） ==========
    const { values: _economicState, setters: _economicSetters, resetAll: _resetEconomicState } = useGroupedState({
        priceHistory: {}, // 价格历史（最近65天）
        equilibriumPrices: {}, // 长期均衡价格（30天滚动平均）
        economicIndicators: {
            gdp: { total: 0, consumption: 0, investment: 0, government: 0, netExports: 0, change: 0 },
            cpi: { index: 100, change: 0, breakdown: {} },
            ppi: { index: 100, change: 0, breakdown: {} },
        },
        eventEffectSettings: DEFAULT_EVENT_EFFECT_SETTINGS,
        activeEventEffects: buildInitialEventEffects(),
        fiscalActual: {
            silverDelta: 0,
            officialSalaryPaid: 0,
            forcedSubsidyPaid: 0,
            forcedSubsidyUnpaid: 0,
        },
        treasuryChangeLog: [],
        dailyMilitaryExpense: null,
    });
    const priceHistory = _economicState.priceHistory;
    const setPriceHistory = _economicSetters.setPriceHistory;
    const equilibriumPrices = _economicState.equilibriumPrices;
    const setEquilibriumPrices = _economicSetters.setEquilibriumPrices;
    const economicIndicators = _economicState.economicIndicators;
    const setEconomicIndicators = _economicSetters.setEconomicIndicators;
    const eventEffectSettings = _economicState.eventEffectSettings;
    const setEventEffectSettings = _economicSetters.setEventEffectSettings;
    const activeEventEffects = _economicState.activeEventEffects;
    const setActiveEventEffects = _economicSetters.setActiveEventEffects;
    const fiscalActual = _economicState.fiscalActual;
    const setFiscalActual = _economicSetters.setFiscalActual;
    const treasuryChangeLog = _economicState.treasuryChangeLog;
    const setTreasuryChangeLog = _economicSetters.setTreasuryChangeLog;
    const dailyMilitaryExpense = _economicState.dailyMilitaryExpense;
    const setDailyMilitaryExpense = _economicSetters.setDailyMilitaryExpense;

    // ========== 时间状�?==========
    const [daysElapsed, setDaysElapsed] = useState(0);

    // [PERF] 批量追加 treasury 日志，减少 setState 调用次数
    const appendTreasuryChangeLogBatch = (batch) => {
        if (!Array.isArray(batch) || batch.length === 0) return;
        setTreasuryChangeLog(prev => [...prev, ...batch].slice(-300));
    };

    const appendTreasuryChangeLog = (entry) => {
        setTreasuryChangeLog(prev => [...prev, entry].slice(-300));
    };

    const setResources = (updater, options = {}) => {
        const {
            reason = 'unknown',
            meta = null,
            audit = true,
            auditEntries = null,
            auditStartingSilver = null,
            _diag = null,
        } = options || {};
        setResourcesState(prev => {
            const before = Number(prev?.silver || 0);
            const next = typeof updater === 'function' ? updater(prev) : updater;
            if (!next || typeof next !== 'object') return prev;
            const after = Number(next?.silver || 0);
            const logDay = Number.isFinite(meta?.day) ? meta.day : daysElapsed;
            const metaSource = meta && typeof meta === 'object' ? meta.source : undefined;
            if (audit) {
                const batch = [];
                const entries = Array.isArray(auditEntries) ? auditEntries : [];
                if (entries.length > 0 && Number.isFinite(after)) {
                    let running = Number.isFinite(auditStartingSilver) ? auditStartingSilver : before;
                    let entryTotal = 0;
                    const timestamp = Date.now();
                    entries.forEach((entry) => {
                        const amount = Number(entry?.amount || 0);
                        if (!Number.isFinite(amount) || Math.abs(amount) < 0.01) return;
                        const entryBefore = running;
                        const entryAfter = entryBefore + amount;
                        batch.push({
                            timestamp,
                            day: logDay,
                            amount,
                            before: entryBefore,
                            after: entryAfter,
                            reason: entry?.reason || reason,
                            meta: entry?.meta ?? meta,
                        });
                        running = entryAfter;
                        entryTotal += amount;
                    });
                    // [FIX] entryTotal 以 auditStartingSilver 为基线（模拟实际起点），
                    // 而 (after - before) 以 prev.silver 为基线（React 状态）。
                    // 当存在 pending delta 或 tick 重叠时，两个基线可能不同。
                    // 使用 auditStartingSilver 作为 effectiveBefore 统一基线。
                    const lateActionDelta = _diag ? (before - (_diag.mergedSilver || before)) : 0;
                    const effectiveBefore = Number.isFinite(auditStartingSilver) ? auditStartingSilver : before;
                    const residual = (after - effectiveBefore) - entryTotal - lateActionDelta;
                    if (Number.isFinite(residual) && Math.abs(residual) > 0.01) {
                        batch.push({
                            timestamp: Date.now(),
                            day: logDay,
                            amount: residual,
                            before: running,
                            after: running + residual,
                            reason: 'untracked_delta',
                            meta: metaSource ? { reason, meta, source: metaSource } : { reason, meta },
                        });
                    }
                } else if (Number.isFinite(after) && after !== before) {
                    batch.push({
                        timestamp: Date.now(),
                        day: logDay,
                        amount: after - before,
                        before,
                        after,
                        reason,
                        meta,
                    });
                }
                if (batch.length > 0) {
                    appendTreasuryChangeLogBatch(batch);
                }
            }
            return next;
        });
    };

    const setClassWealth = (updater, options = {}) => {
        setClassWealthState(prev => {
            const next = typeof updater === 'function' ? updater(prev) : updater;
            if (!next || typeof next !== 'object') return prev;
            return next;
        });
    };

    // ========== 军事系统（grouped: 16 useState → 1 useReducer） ==========
    const { values: _militaryState, setters: _militarySetters, resetAll: _resetMilitaryState } = useGroupedState({
        army: {},
        militaryQueue: [],
        selectedTarget: null,
        battleResult: null,
        battleNotifications: [], // 战斗通知队列
        militaryWageRatio: 1.5,
        autoRecruitEnabled: false,  // 自动补兵开关
        targetArmyComposition: {},  // 目标军队编制
        lastBattleTargetId: null, // 上次攻击的目标ID
        lastBattleDay: -999, // 上次攻击的时间
        militaryCorps: [], // 军团列表
        generals: [], // 将领列表
        activeFronts: [], // 活跃战线
        activeBattles: [], // 进行中的战斗
        pendingRepairs: [], // 战后待修复建筑[{ buildingId, count, source }]
        corpsReplenishQueue: {}, // 军团补兵缺额队列 { [corpsId]: { [unitId]: deficitCount } }
    });
    const army = _militaryState.army;
    const setArmy = _militarySetters.setArmy;
    const militaryQueue = _militaryState.militaryQueue;
    const setMilitaryQueue = _militarySetters.setMilitaryQueue;
    const selectedTarget = _militaryState.selectedTarget;
    const setSelectedTarget = _militarySetters.setSelectedTarget;
    const battleResult = _militaryState.battleResult;
    const setBattleResult = _militarySetters.setBattleResult;
    const battleNotifications = _militaryState.battleNotifications;
    const setBattleNotifications = _militarySetters.setBattleNotifications;
    const militaryWageRatio = _militaryState.militaryWageRatio;
    const setMilitaryWageRatio = _militarySetters.setMilitaryWageRatio;
    const autoRecruitEnabled = _militaryState.autoRecruitEnabled;
    const setAutoRecruitEnabled = _militarySetters.setAutoRecruitEnabled;
    const targetArmyComposition = _militaryState.targetArmyComposition;
    const setTargetArmyComposition = _militarySetters.setTargetArmyComposition;
    const lastBattleTargetId = _militaryState.lastBattleTargetId;
    const setLastBattleTargetId = _militarySetters.setLastBattleTargetId;
    const lastBattleDay = _militaryState.lastBattleDay;
    const setLastBattleDay = _militarySetters.setLastBattleDay;
    const militaryCorps = _militaryState.militaryCorps;
    const setMilitaryCorps = _militarySetters.setMilitaryCorps;
    const generals = _militaryState.generals;
    const setGenerals = _militarySetters.setGenerals;
    const activeFronts = _militaryState.activeFronts;
    const setActiveFronts = _militarySetters.setActiveFronts;
    const activeBattles = _militaryState.activeBattles;
    const setActiveBattles = _militarySetters.setActiveBattles;
    const pendingRepairs = _militaryState.pendingRepairs;
    const setPendingRepairs = _militarySetters.setPendingRepairs;
    const corpsReplenishQueue = _militaryState.corpsReplenishQueue;
    const setCorpsReplenishQueue = _militarySetters.setCorpsReplenishQueue;

    // ========== Annual report system (grouped: 5 useState → 1 useReducer) ==========
    const { values: _annualState, setters: _annualSetters, resetAll: _resetAnnualState } = useGroupedState({
        festivalModal: null, // { reportData, year }
        annualReportBaseline: null, // Year-start baseline snapshot
        annualReportAccumulator: createAnnualReportAccumulator(), // 当前年度累计器
        lastFestivalYear: 1, // Last report year (starts at 1 to avoid year-1 trigger)
        annualReportHistory: [], // Historical reports: [{ year, epoch, reportData }]
    });
    const festivalModal = _annualState.festivalModal;
    const setFestivalModal = _annualSetters.setFestivalModal;
    const annualReportBaseline = _annualState.annualReportBaseline;
    const setAnnualReportBaseline = _annualSetters.setAnnualReportBaseline;
    const annualReportAccumulator = _annualState.annualReportAccumulator;
    const setAnnualReportAccumulator = _annualSetters.setAnnualReportAccumulator;
    const lastFestivalYear = _annualState.lastFestivalYear;
    const setLastFestivalYear = _annualSetters.setLastFestivalYear;
    const annualReportHistory = _annualState.annualReportHistory;
    const setAnnualReportHistory = _annualSetters.setAnnualReportHistory;
    // ========== 贸易与外交组织（grouped: 6 useState → 1 useReducer） ==========
    const { values: _tradeState, setters: _tradeSetters, resetAll: _resetTradeState } = useGroupedState({
        merchantState: buildInitialMerchantState(), // 商人交易状态
        tradeStats: { tradeTax: 0 }, // 每日贸易奉献
        diplomacyOrganizations: buildInitialDiplomacyOrganizations(),
        vassalDiplomacyQueue: [],
        vassalDiplomacyHistory: [],
        overseasBuildings: buildInitialOverseasBuildings(),
    });
    const merchantState = _tradeState.merchantState;
    const setMerchantState = _tradeSetters.setMerchantState;
    const tradeStats = _tradeState.tradeStats;
    const setTradeStats = _tradeSetters.setTradeStats;
    const diplomacyOrganizations = _tradeState.diplomacyOrganizations;
    const setDiplomacyOrganizations = _tradeSetters.setDiplomacyOrganizations;
    const vassalDiplomacyQueue = _tradeState.vassalDiplomacyQueue;
    const setVassalDiplomacyQueue = _tradeSetters.setVassalDiplomacyQueue;
    const vassalDiplomacyHistory = _tradeState.vassalDiplomacyHistory;
    const setVassalDiplomacyHistory = _tradeSetters.setVassalDiplomacyHistory;
    const overseasBuildings = _tradeState.overseasBuildings;
    const setOverseasBuildings = _tradeSetters.setOverseasBuildings;

    // ========== 策略行动与事件（grouped: 8 useState → 1 useReducer） ==========
    const { values: _eventActionState, setters: _eventActionSetters, resetAll: _resetEventActionState } = useGroupedState({
        actionCooldowns: {},
        actionUsage: {},
        promiseTasks: [],
        playerInstallmentPayment: null, // 玩家的分期支付协议
        rebellionStates: {},
        rulingCoalition: ['peasant'], // 联盟成员阶层键数组
        legitimacy: 0, // 权威值(0-100)
        modifiers: {},
    });
    const actionCooldowns = _eventActionState.actionCooldowns;
    const setActionCooldowns = _eventActionSetters.setActionCooldowns;
    const actionUsage = _eventActionState.actionUsage;
    const setActionUsage = _eventActionSetters.setActionUsage;
    const promiseTasks = _eventActionState.promiseTasks;
    const setPromiseTasks = _eventActionSetters.setPromiseTasks;
    const playerInstallmentPayment = _eventActionState.playerInstallmentPayment;
    const setPlayerInstallmentPayment = _eventActionSetters.setPlayerInstallmentPayment;
    const rebellionStates = _eventActionState.rebellionStates;
    const setRebellionStates = _eventActionSetters.setRebellionStates;
    const rulingCoalition = _eventActionState.rulingCoalition;
    const setRulingCoalition = _eventActionSetters.setRulingCoalition;
    const legitimacy = _eventActionState.legitimacy;
    const setLegitimacy = _eventActionSetters.setLegitimacy;
    const modifiers = _eventActionState.modifiers;
    const setModifiers = _eventActionSetters.setModifiers;

    // ========== 教程系统状�?==========
    const [showTutorial, setShowTutorial] = useState(() => {
        // 检查是否已完成教程
        const completed = localStorage.getItem('tutorial_completed');
        return !completed; // 如果没有记录，则显示教程
    });

    // ========== 事件系统状�?==========
    const [currentEvent, setCurrentEvent] = useState(null); // 当前显示的事�?
    const [eventHistory, setEventHistory] = useState([]); // 事件历史记录

    // ========== 成就系统状�?==========
    const [unlockedAchievements, setUnlockedAchievements] = useState(loadAchievementsFromStorage);
    const [achievementNotifications, setAchievementNotifications] = useState([]);
    const [achievementProgress, setAchievementProgress] = useState(loadAchievementProgressFromStorage);

    // ========== UI状�?==========
    const [logs, setLogs] = useState(["欢迎来到第 1 天，您的文明刚刚起步！"]);
    const [clicks, setClicks] = useState([]);
    const [rates, setRates] = useState({});
    const [taxes, setTaxes] = useState({
        total: 0,
        breakdown: { headTax: 0, industryTax: 0, subsidy: 0, policyIncome: 0, policyExpense: 0 },
        efficiency: 1,
    });
    const [taxPolicies, setTaxPolicies] = useState({
        headTaxRates: buildDefaultHeadTaxRates(),
        resourceTaxRates: buildDefaultResourceTaxRates(),
        businessTaxRates: buildDefaultBusinessTaxRates(),
        exportTariffMultipliers: {},
        importTariffMultipliers: {},
        resourceTariffMultipliers: {},
        _headTaxVersion: 3,
    });
    const [jobFill, setJobFill] = useState({});
    const [jobsAvailable, setJobsAvailable] = useState({}); // 各阶层可用岗位数�?
    const [buildingJobsRequired, setBuildingJobsRequired] = useState({}); // 每个建筑的实际岗位需�?
    const [market, setMarket] = useState(buildInitialMarket());

    useEffect(() => {
        return () => {
            if (savingIndicatorTimer.current) {
                clearTimeout(savingIndicatorTimer.current);
            }
        };
    }, []);

    const addLogEntry = (message) => {
        setLogs(prev => [message, ...prev].slice(0, 8));
    };

    const applyScenarioConfig = (scenarioId) => {
        if (!scenarioId) return;
        const scenario = getScenarioById(scenarioId);
        if (!scenario) return;

        const overrides = scenario.overrides || {};

        if (overrides.resources) {
            setResources(
                { ...INITIAL_RESOURCES, ...overrides.resources },
                { reason: 'scenario_override', meta: { scenarioId } }
            );
        }

        // Default starting buildings: 1 farm + 1 lumber camp + 1 loom house
        // This gives the player a basic food/wood/cloth supply at game start.
        const defaultStartingBuildings = { farm: 1, lumber_camp: 1, loom_house: 1 };

        if (overrides.buildings) {
            // Merge to ensure defaults exist unless explicitly overridden
            setBuildings({ ...defaultStartingBuildings, ...overrides.buildings });
        } else {
            setBuildings(defaultStartingBuildings);
        }

        if (overrides.buildingUpgrades) {
            setBuildingUpgrades(overrides.buildingUpgrades);
        }

        if (overrides.techsUnlocked) {
            setTechsUnlocked(overrides.techsUnlocked);
        }

        if (typeof overrides.epoch === 'number') {
            setEpoch(overrides.epoch);
        }

        if (overrides.classApproval) {
            setClassApproval(overrides.classApproval);
        }

        if (overrides.classInfluence) {
            setClassInfluence(overrides.classInfluence);
        }

        if (overrides.classWealth) {
            setClassWealth(
                { ...buildInitialWealth(), ...overrides.classWealth },
                { reason: 'scenario_override', meta: { scenarioId } }
            );
        }

        if (typeof overrides.stability === 'number') {
            setStability(overrides.stability);
        }

        if (overrides.rulingCoalition) {
            setRulingCoalition(overrides.rulingCoalition);
        }

        if (typeof overrides.maxPopBonus === 'number') {
            setMaxPopBonus(overrides.maxPopBonus);
        }

        if (overrides.popStructure) {
            setPopStructure(overrides.popStructure);
        }

        const scenarioPopulation = buildScenarioPopulation(overrides);
        const targetPopulation = typeof overrides.population === 'number'
            ? overrides.population
            : scenarioPopulation;

        if (typeof targetPopulation === 'number') {
            setPopulation(targetPopulation);
            const nextMaxPop = typeof overrides.maxPop === 'number'
                ? Math.max(overrides.maxPop, targetPopulation)
                : Math.max(10, targetPopulation);
            setMaxPop(nextMaxPop);
        } else if (typeof overrides.maxPop === 'number') {
            setMaxPop(overrides.maxPop);
        }

        // ========== 新增配置项支�?==========

        // 外交关系配置
        if (overrides.nationRelations) {
            setNations(prev => prev.map(n => ({
                ...n,
                relation: typeof overrides.nationRelations[n.id] === 'number'
                    ? overrides.nationRelations[n.id]
                    : n.relation
            })));
        }

        // 初始军队配置
        if (overrides.army) {
            setArmy(overrides.army);
        }

        // 市场价格配置
        if (overrides.marketPrices) {
            setMarket(prev => ({
                ...prev,
                prices: { ...prev.prices, ...overrides.marketPrices }
            }));
        }

        // 权威配�?
        if (typeof overrides.legitimacy === 'number') {
            setLegitimacy(overrides.legitimacy);
        }

        // 奉献章程配置
        if (overrides.taxPolicies) {
            setTaxPolicies(prev => ({
                ...prev,
                ...overrides.taxPolicies
            }));
        }
    };

    // Auto-load the most recent save on startup
    const hasInitializedRef = useRef(false);
    useEffect(() => {
        if (typeof window === 'undefined') return;
        if (hasInitializedRef.current) return;
        hasInitializedRef.current = true;

        try {
            // 检查是否是新游戏模式（�?另开新档"进入�?
            const startNewGame = localStorage.getItem('start_new_game');
            if (startNewGame === 'true') {
                localStorage.removeItem('start_new_game');
                const newGameDifficulty = localStorage.getItem('new_game_difficulty');
                let difficultyForNewGame = DEFAULT_DIFFICULTY;
                if (newGameDifficulty) {
                    console.log(`[DEBUG] Initializing New Game with Difficulty: ${newGameDifficulty}`);
                    difficultyForNewGame = newGameDifficulty;
                    setDifficulty(newGameDifficulty);
                    localStorage.removeItem('new_game_difficulty');
                }
                // 读取并设置帝国名�?
                const newGameEmpireName = localStorage.getItem('new_game_empire_name');
                if (newGameEmpireName) {
                    setEmpireName(newGameEmpireName);
                    localStorage.removeItem('new_game_empire_name');
                }
                const newGameScenario = localStorage.getItem('new_game_scenario');
                if (newGameScenario) {
                    applyScenarioConfig(newGameScenario);
                    localStorage.removeItem('new_game_scenario');
                } else {
                    // Standard Game: Apply difficulty-based initial buildings
                    const initialBuildings = getInitialBuildings(difficultyForNewGame);
                    setBuildings(initialBuildings);
                }

                // Difficulty-based starting treasury boost
                const startingSilverMultiplier = getStartingSilverMultiplier(difficultyForNewGame);
                if (startingSilverMultiplier !== 1.0) {
                    setResources(
                        prev => ({
                            ...prev,
                            silver: Math.floor((prev?.silver ?? INITIAL_RESOURCES.silver) * startingSilverMultiplier),
                        }),
                        { reason: 'difficulty_starting_silver' }
                    );
                }

                // 跳过自动加载，开始新游戏
                trackNewGame(difficultyForNewGame);
                return;
            }

            // 收集所有存档的时间�?
            const saves = [];

            // 检查手动存档槽�?
            for (let i = 0; i < SAVE_SLOT_COUNT; i++) {
                const key = `${SAVE_SLOT_PREFIX}${i}`;
                const raw = localStorage.getItem(key);
                if (raw) {
                    try {
                        const data = JSON.parse(raw);
                        if (data.updatedAt) {
                            saves.push({ slotIndex: i, updatedAt: data.updatedAt, source: 'manual' });
                        }
                    } catch (e) {
                        console.warn(`Failed to parse slot ${i}:`, e);
                    }
                }
            }

            // 检查自动存�?
            const autoRaw = localStorage.getItem(AUTOSAVE_KEY);
            if (autoRaw) {
                try {
                    const autoData = JSON.parse(autoRaw);
                    if (autoData.updatedAt) {
                        saves.push({ slotIndex: -1, updatedAt: autoData.updatedAt, source: 'auto' });
                    }
                } catch (e) {
                    console.warn('Failed to parse auto-save:', e);
                }
            }

            // 检查旧版存档并迁移到槽�?
            const legacyRaw = localStorage.getItem(LEGACY_SAVE_KEY);
            if (legacyRaw && saves.filter(s => s.source === 'manual').length === 0) {
                try {
                    // 迁移旧存档到槽位0
                    localStorage.setItem(`${SAVE_SLOT_PREFIX}0`, legacyRaw);
                    localStorage.removeItem(LEGACY_SAVE_KEY);
                    const legacyData = JSON.parse(legacyRaw);
                    if (legacyData.updatedAt) {
                        saves.push({ slotIndex: 0, updatedAt: legacyData.updatedAt, source: 'manual' });
                    }
                    console.log('Migrated legacy save to slot 0');
                } catch (e) {
                    console.warn('Failed to migrate legacy save:', e);
                }
            }

            if (saves.length === 0) {
                // No saves found, start fresh - check for new game difficulty
                const newGameDifficulty = localStorage.getItem('new_game_difficulty');
                let difficultyForNewGame = DEFAULT_DIFFICULTY;
                if (newGameDifficulty) {
                    difficultyForNewGame = newGameDifficulty;
                    setDifficulty(newGameDifficulty);
                    localStorage.removeItem('new_game_difficulty');
                }
                const newGameScenario = localStorage.getItem('new_game_scenario');
                if (newGameScenario) {
                    applyScenarioConfig(newGameScenario);
                    localStorage.removeItem('new_game_scenario');
                } else {
                    // Standard Game: Apply difficulty-based initial buildings
                    const initialBuildings = getInitialBuildings(difficultyForNewGame);
                    setBuildings(initialBuildings);
                }

                // Difficulty-based starting treasury boost
                const startingSilverMultiplier = getStartingSilverMultiplier(difficultyForNewGame);
                if (startingSilverMultiplier !== 1.0) {
                    setResources(
                        prev => ({
                            ...prev,
                            silver: Math.floor((prev?.silver ?? INITIAL_RESOURCES.silver) * startingSilverMultiplier),
                        }),
                        { reason: 'difficulty_starting_silver' }
                    );
                }

                return;
            }

            // 找到最新的存档
            saves.sort((a, b) => b.updatedAt - a.updatedAt);
            const mostRecent = saves[0];

            // Use setTimeout to ensure loadGame has access to addLogEntry
            setTimeout(() => {
                loadGame({ source: mostRecent.source, slotIndex: mostRecent.slotIndex });
            }, 0);
        } catch (error) {
            console.warn('Auto-load failed:', error);
        }
    }, []);

    const triggerSavingIndicator = () => {
        setIsSaving(true);
        if (savingIndicatorTimer.current) {
            clearTimeout(savingIndicatorTimer.current);
        }
        savingIndicatorTimer.current = setTimeout(() => {
            setIsSaving(false);
            savingIndicatorTimer.current = null;
        }, 1000);
    };

    const buildSavePayload = ({ source = 'manual', timestamp = Date.now() } = {}) => {
        const nextLastAuto = source === 'auto' ? timestamp : lastAutoSaveTime;
        // [PR-1] buildSavePayload 剔除纯 UI 态 / 临时展示结构：
        //   - activeTab / stratumDetailView / resourceDetailView / populationDetailView
        //   - selectedTarget / battleResult / festivalModal / currentEvent / showTutorial
        //   - classWealthDelta / classInfluenceShift （单 tick 衍生值，下个 tick 会重算）
        // 这些字段在 applyLoadedGameState 里都已经用 `data.X || default` 兜底，老存档仍可读。
        return {
            payload: {
                saveFormatVersion: SAVE_FORMAT_VERSION,
                resources,
                population,
                popStructure,
                maxPop,
                maxPopBonus,
                birthAccumulator,
                buildings,
                buildingUpgrades,
                techsUnlocked,
                epoch,
                gameSpeed,
                isPaused,
                nations,
                diplomaticReputation,
                officials,
                officialsSimCursor,
                officialCandidates,
                lastSelectionDay,
                officialCapacity,
                ministerAssignments,
                ministerAutoExpansion,
                lastMinisterExpansionDay,
                decrees,
                activeDecrees,
                decreeCooldowns,
                quotaTargets,
                expansionSettings: sanitizeExpansionSettings(expansionSettings),
                priceControls, // [NEW] planned economy price control settings
                classApproval,
                classInfluence,
                classWealth,
                // classWealthDelta / classInfluenceShift 是单 tick 衍生量，不入存档
                classIncome,
                classExpense,
                classFinancialData,
                buildingFinancialData,
                classWealthHistory,
                classNeedsHistory,
                totalInfluence,
                totalWealth,
                activeBuffs,
                activeDebuffs,
                stability,
                // stratumDetailView / resourceDetailView / populationDetailView 是 UI 弹窗选中项
                classShortages,
                classLivingStandard,
                livingStandardStreaks,
                migrationCooldowns,
                history,
                // 经济指标
                priceHistory,
                equilibriumPrices,
                economicIndicators,
                daysElapsed,
                army,
                militaryQueue,
                militaryCorps,
                generals,
                activeFronts,
                activeBattles,
                pendingRepairs,
                corpsReplenishQueue,
                // selectedTarget / battleResult 为 UI 选择/临时结算展示，不入存档
                playerInstallmentPayment,
                autoRecruitEnabled,
                targetArmyComposition,
                militaryWageRatio,
                // festivalModal 为年度节庆弹窗，下一 tick 的年度检测会自然重建
                annualReportBaseline,
                annualReportAccumulator,
                lastFestivalYear,
                annualReportHistory,
                // showTutorial / currentEvent 为弹窗 UI 态；showTutorial 已有独立教程进度存储
                eventHistory,
                logs,
                clicks,
                rates,
                taxes,
                taxPolicies,
                jobFill,
                market,
                merchantState,
                tradeStats,
                diplomacyOrganizations,
                vassalDiplomacyQueue,
                vassalDiplomacyHistory,
                overseasBuildings,
                overseasInvestments,
                foreignInvestments,
                foreignInvestmentPolicy,
                foreignInvestmentPolicyOverrides,
                eventEffectSettings,
                activeEventEffects,
                rebellionStates,
                rulingCoalition,
                legitimacy,
                actionCooldowns,
                actionUsage,
                promiseTasks,
                autoSaveInterval,
                isAutoSaveEnabled,
                lastAutoSaveTime: nextLastAuto,
                difficulty,
                empireName,
                eventConfirmationEnabled,
                updatedAt: timestamp,
                saveSource: source,
                // 理念系统
                ideologyScore,
                ideologyScoreSpent,
                ideologyCollection,
                equippedIdeologies,
                ideologySlotCount,
                ideologyCooldowns,
                ideologyMilestones,
                pendingIdeologyEmergence,
                ideologyEmergenceRarityBonus,
                discoveryVersion: DISCOVERY_SAVE_VERSION,
                // AI balance version marker - increment to trigger re-migration of old saves
                // v1: initial migration for too-strong/too-weak AI
                // v2: fix missing economyTraits fields that prevent AI development
                // v3: clamp future AI ticks + seed missing AI gift cooldown
                // v4: fix infinite growth bug (populationBasedMinimum loop)
                // v5: economy migration + display split
                // v6: battle/front/corps load reconciliation
                // v7: hydrate trimmed legacy nation saves from COUNTRIES templates
                aiBalanceVersion: 7,
            },
            nextLastAuto,
        };
    };

    const applyLoadedGameState = (data) => {
        if (!data || typeof data !== 'object') {
            throw new Error('存档数据无效');
        }
        data = normalizeLoadedSaveData(data);
        setResources(data.resources || INITIAL_RESOURCES, { reason: 'load_game', audit: false });

        // [FIX] 存档人口同步修复：防止population和popStructure不一致导致的恶性扣减循�?
        // 如果存档中的population与popStructure总和不一致，以popStructure为准
        let loadedPopulation = data.population ?? 5;
        const loadedPopStructure = data.popStructure || {};
        const popStructureTotal = Object.values(loadedPopStructure).reduce((sum, val) => sum + (val || 0), 0);

        if (popStructureTotal > 0 && Math.abs(loadedPopulation - popStructureTotal) > 0.5) {
            console.log(`[Save Migration] Population mismatch detected! population=${loadedPopulation}, popStructure sum=${popStructureTotal}. Fixing...`);
            loadedPopulation = popStructureTotal; // 以popStructure总和为准
        }

        setPopulation(loadedPopulation);
        setPopStructure(loadedPopStructure);
        setMaxPop(data.maxPop ?? 10);
        setMaxPopBonus(data.maxPopBonus || 0);
        setBirthAccumulator(data.birthAccumulator || 0);
        setBuildings(data.buildings || {});
        // 升级格式迁移：检测旧格式并自动转�?
        let upgrades = data.buildingUpgrades || {};
        if (isOldUpgradeFormat(upgrades, data.buildings)) {
            console.log('[Save Migration] Detected old buildingUpgrades format, migrating...');
            upgrades = migrateUpgradesToNewFormat(upgrades, data.buildings);
        }
        
        // [FIX] 清理不一致的升级数据：确保升级数量不超过建筑数量
        // 这可以修复由于数据损坏或旧版本bug导致的不一�?
        const buildings = data.buildings || {};
        let hasInconsistency = false;
        for (const [buildingId, levelCounts] of Object.entries(upgrades)) {
            if (!levelCounts || typeof levelCounts !== 'object') continue;
            const buildingCount = buildings[buildingId] || 0;
            let totalUpgraded = 0;
            for (const lvlCount of Object.values(levelCounts)) {
                if (typeof lvlCount === 'number' && lvlCount > 0) {
                    totalUpgraded += lvlCount;
                }
            }
            if (totalUpgraded > buildingCount) {
                console.warn(`[Save Migration] Building upgrade inconsistency detected for ${buildingId}: ${totalUpgraded} upgrades > ${buildingCount} buildings. Normalizing...`);
                hasInconsistency = true;
                // 规范化：按高等级优先分配
                const sortedLevels = Object.keys(levelCounts)
                    .map(k => parseInt(k))
                    .filter(k => Number.isFinite(k) && k > 0 && levelCounts[k] > 0)
                    .sort((a, b) => b - a);
                let remaining = buildingCount;
                const normalizedCounts = {};
                for (const lvl of sortedLevels) {
                    const wanted = levelCounts[lvl];
                    const actual = Math.min(wanted, remaining);
                    if (actual > 0) {
                        normalizedCounts[lvl] = actual;
                        remaining -= actual;
                    }
                }
                if (Object.keys(normalizedCounts).length > 0) {
                    upgrades[buildingId] = normalizedCounts;
                } else {
                    delete upgrades[buildingId];
                }
            }
        }
        if (hasInconsistency) {
            console.log('[Save Migration] Building upgrade data normalized.');
        }
        
        setBuildingUpgrades(upgrades);
        setTechsUnlocked(data.techsUnlocked || []);
        setEpoch(data.epoch ?? 0);
        setActiveTab(data.activeTab || 'build');
        setGameSpeed(data.gameSpeed ?? 1);
        setIsPaused(true);
        setDiplomaticReputation(data.diplomaticReputation ?? 50);

        // [FIX] Legacy save migration: Fix AI nations with broken population/wealth from old versions
        // Only apply to saves WITHOUT aiBalanceVersion marker (old saves before this fix)
        const nationBootstrapState = {
            population: loadedPopulation,
            classWealth: data.classWealth,
            resources: data.resources,
            epoch: data.epoch ?? 0,
        };
        const referencedNationIds = collectReferencedNationIds(data);
        const recoveredNationRoster = rebuildLoadedNationRoster({
            rawNations: data.nations,
            referencedNationIds,
            playerState: nationBootstrapState,
        });
        if (recoveredNationRoster.rebuilt) {
            console.warn(
                `[Save Migration] Rebuilt nation roster from templates. ` +
                `loaded=${Array.isArray(data.nations) ? data.nations.length : 0}, ` +
                `missingReferenced=${recoveredNationRoster.missingReferencedNationIds.join(', ') || 'none'}`
            );
        }
        const loadedNations = recoveredNationRoster.nations.map((nation) => {
            if (!nation || nation.id === 'player') return nation;
            const mergedNation = mergeCountryTemplate(nation);
            return ensureAIMilitaryState(migrateNationEconomy(mergedNation), data.epoch ?? 0);
        });
        const playerPop = loadedPopulation; // Use player population loaded above
        const playerWealth = (data.resources?.silver) || 1000;
        const currentEpoch = data.epoch ?? 0;
        const loadedTick = data.daysElapsed || 0;
        const saveDiscoveryVersion = Number.isFinite(data.discoveryVersion)
            ? data.discoveryVersion
            : Number(data.discoveryVersion) || 0;
        const needsDiscoveryMigration = saveDiscoveryVersion < DISCOVERY_SAVE_VERSION;
        
        let migratedNations = loadedNations;
        // [FIX v2] Check if save version is outdated (missing OR less than current version)
        // This ensures old saves that were saved after partial fixes still get updated
        const CURRENT_AI_BALANCE_VERSION = 7;
        const saveAIVersion = data.aiBalanceVersion || 0;
        const needsMigration = saveAIVersion < CURRENT_AI_BALANCE_VERSION;
        
        if (needsMigration) {
            console.log(`[Save Migration] AI balance version ${saveAIVersion} < ${CURRENT_AI_BALANCE_VERSION}, applying migration...`);
            // This is an old save - check for broken AI nations
            migratedNations = loadedNations.map(n => {
                // Skip player nation
                if (n.id === 'player') return n;
                
                const aiPop = n.population || 0;
                const aiWealth = n.wealth || 0;
                const popRatio = aiPop / Math.max(1, playerPop);
                const wealthRatio = aiWealth / Math.max(1, playerWealth);
                
                // [FIX v4] Also check per-capita wealth cap (reduced caps)
                // Per-capita wealth cap by epoch: Stone=2k, Ancient=4k, Medieval=8k, Industrial=16k, Modern=32k
                const nationEpoch = n.epoch ?? 0;
                const perCapitaWealthCap = Math.min(50000, 2000 * Math.pow(2, Math.min(nationEpoch, 4)));
                const aiPerCapitaWealth = aiWealth / Math.max(1, aiPop);
                const perCapitaExceeded = aiPerCapitaWealth > perCapitaWealthCap;
                
                // [FIX v3] Check if AI nation is TOO WEAK (population < 100 or less than 5% of player)
                // Old saves often have AI stuck at 10-30 population due to missing growth logic
                const isTooWeak = aiPop < 100 || (playerPop > 100 && popRatio < 0.05);
                
                // [FIX v4] Check for infinite growth bug (population > 1 billion indicates bug)
                // Bug was caused by populationBasedMinimum = currentPop * 10 creating feedback loop
                const hasInfiniteGrowthBug = aiPop > 1000000000 || aiWealth > 1000000000000;
                
                // If AI population OR wealth exceeds 10x player's level, OR per-capita wealth exceeds cap, OR is too weak, OR has infinite growth bug
                if (popRatio > 10 || wealthRatio > 10 || perCapitaExceeded || isTooWeak || hasInfiniteGrowthBug) {
                    const reason = hasInfiniteGrowthBug
                        ? `INFINITE GROWTH BUG: pop=${aiPop.toExponential(2)}, wealth=${aiWealth.toExponential(2)}`
                        : isTooWeak 
                        ? `TOO WEAK: pop=${aiPop}, wealth=${aiWealth}` 
                        : `TOO STRONG: pop=${aiPop}, wealth=${aiWealth}, per-capita=${aiPerCapitaWealth.toFixed(0)}, cap=${perCapitaWealthCap}`;
                    console.log(`[Save Migration] Resetting broken AI nation: ${n.name} (${reason})`);
                    
                    
                    // Calculate reasonable values based on player's current development
                    // 同时给每个时代设置独立地板，避免玩家自己还很小的时候把 AI 也重置成 100 人村庄
                    const appearEpoch = n.appearEpoch ?? 0;
                    const epochBonus = 1 + Math.min(appearEpoch, currentEpoch) * 0.2;
                    const epochPopulationFloor = [900, 1400, 2200, 3400, 5200, 7800, 11000][Math.min(appearEpoch, 6)];
                    const epochWealthFloor = [1200, 2200, 4200, 7600, 13000, 22000, 36000][Math.min(appearEpoch, 6)];
                    
                    // Population: 30-80% of player, with epoch bonus
                    const targetPopScale = 0.3 + Math.random() * 0.5; // 0.3 to 0.8
                    const scaledPopulation = clampBootstrapPopulation(playerPop * targetPopScale * epochBonus);
                    const newPopulation = Math.max(scaledPopulation, epochPopulationFloor);
                    
                    // Wealth: 20-60% of player, with epoch bonus, but capped by per-capita limit
                    const targetWealthScale = 0.2 + Math.random() * 0.4; // 0.2 to 0.6
                    const rawNewWealth = Math.floor(playerWealth * targetWealthScale * epochBonus);
                    // Ensure per-capita wealth doesn't exceed cap, but keep a sensible epoch floor.
                    const maxWealthByPerCapita = newPopulation * perCapitaWealthCap * 0.75;
                    const newWealth = Math.max(epochWealthFloor, Math.min(Math.max(500, rawNewWealth), maxWealthByPerCapita));
                    
                    // Reset economy traits
                    const newEconomyTraits = {
                        ...(n.economyTraits || {}),
                        ownBasePopulation: Math.max(100, Math.floor(newPopulation * 0.7)),
                        ownBaseWealth: newWealth,
                        basePopulation: newPopulation,
                        baseWealth: newWealth,
                        developmentRate: 0.8 + Math.random() * 0.4,
                        lastGrowthTick: Math.max(0, loadedTick - 15), // [FIX] Set to recent tick instead of 0
                    };
                    
                    return {
                        ...n,
                        population: newPopulation,
                        wealth: newWealth,
                        budget: Math.floor(newWealth * calculateAITreasuryTargetRatio({
                            wealth: newWealth,
                            population: newPopulation,
                            epoch: nationEpoch,
                            isAtWar: false,
                            aggression: n.aggression || 0.3,
                            capacityUsage: 0.6,
                            developmentRate: 1.0,
                        })),
                        wealthTemplate: newWealth,
                        economyTraits: newEconomyTraits,
                    };
                }
                
                // [FIX v2] For nations that don't need full reset, still ensure they have ALL required economyTraits
                // This fixes old saves where nations may have economyTraits but missing critical fields
                // Without these fields, AI nations WILL NOT DEVELOP!
                const fixedEconomyTraits = { ...(n.economyTraits || {}) };
                let needsFix = false;
                const currentPop = n.population || 16;
                const currentWealth = n.wealth || 1000;
                
                // [CRITICAL] Fix missing ownBasePopulation - without this, growth model fails!
                if (!fixedEconomyTraits.ownBasePopulation || !Number.isFinite(fixedEconomyTraits.ownBasePopulation) || fixedEconomyTraits.ownBasePopulation < 1) {
                    fixedEconomyTraits.ownBasePopulation = Math.max(5, currentPop);
                    needsFix = true;
                    console.log(`[Save Migration] Fixed missing ownBasePopulation for: ${n.name} -> ${fixedEconomyTraits.ownBasePopulation}`);
                }
                
                // [CRITICAL] Fix missing ownBaseWealth
                if (!fixedEconomyTraits.ownBaseWealth || !Number.isFinite(fixedEconomyTraits.ownBaseWealth) || fixedEconomyTraits.ownBaseWealth < 100) {
                    fixedEconomyTraits.ownBaseWealth = Math.max(500, currentWealth);
                    needsFix = true;
                    console.log(`[Save Migration] Fixed missing ownBaseWealth for: ${n.name} -> ${fixedEconomyTraits.ownBaseWealth}`);
                }
                
                // [CRITICAL] Fix missing developmentRate - controls growth speed!
                if (!fixedEconomyTraits.developmentRate || !Number.isFinite(fixedEconomyTraits.developmentRate) || fixedEconomyTraits.developmentRate < 0.1) {
                    fixedEconomyTraits.developmentRate = 0.8 + Math.random() * 0.4; // 0.8 - 1.2
                    needsFix = true;
                    console.log(`[Save Migration] Fixed missing developmentRate for: ${n.name} -> ${fixedEconomyTraits.developmentRate.toFixed(2)}`);
                }
                
                // Fix missing lastGrowthTick
                if (fixedEconomyTraits.lastGrowthTick === undefined || fixedEconomyTraits.lastGrowthTick === null || !Number.isFinite(fixedEconomyTraits.lastGrowthTick)) {
                    fixedEconomyTraits.lastGrowthTick = Math.max(0, loadedTick - 15);
                    needsFix = true;
                    console.log(`[Save Migration] Fixed missing lastGrowthTick for: ${n.name}`);
                }
                
                // Fix missing lastDevelopmentTick
                if (fixedEconomyTraits.lastDevelopmentTick === undefined || fixedEconomyTraits.lastDevelopmentTick === null || !Number.isFinite(fixedEconomyTraits.lastDevelopmentTick)) {
                    fixedEconomyTraits.lastDevelopmentTick = Math.max(0, loadedTick - 15);
                    needsFix = true;
                }
                
                // Fix missing basePopulation (target for development)
                if (!fixedEconomyTraits.basePopulation || !Number.isFinite(fixedEconomyTraits.basePopulation)) {
                    fixedEconomyTraits.basePopulation = currentPop;
                    needsFix = true;
                }
                
                // Fix missing baseWealth (target for development)
                if (!fixedEconomyTraits.baseWealth || !Number.isFinite(fixedEconomyTraits.baseWealth)) {
                    fixedEconomyTraits.baseWealth = currentWealth;
                    needsFix = true;
                }
                
                if (needsFix) {
                    console.log(`[Save Migration] Applied economyTraits fixes for: ${n.name}`);
                    return { ...n, economyTraits: fixedEconomyTraits };
                }
                
                return n;
            });

            // [FIX v3] 修正未来时间�?+ 补齐 AI 送礼冷却字段
            const safeLoadedTick = Number.isFinite(loadedTick) ? loadedTick : 0;
            migratedNations = migratedNations.map(n => {
                if (!n || n.id === 'player') return n;
                const next = { ...n };

                if (next.economyTraits) {
                    if (Number.isFinite(next.economyTraits.lastGrowthTick) && next.economyTraits.lastGrowthTick > safeLoadedTick) {
                        next.economyTraits.lastGrowthTick = Math.max(0, safeLoadedTick - 15);
                    }
                    if (Number.isFinite(next.economyTraits.lastDevelopmentTick) && next.economyTraits.lastDevelopmentTick > safeLoadedTick) {
                        next.economyTraits.lastDevelopmentTick = Math.max(0, safeLoadedTick - 15);
                    }
                }

                if (!Number.isFinite(next.lastGiftToPlayerDay) || next.lastGiftToPlayerDay > safeLoadedTick) {
                    // 旧存档缺失该字段会绕过全局送礼冷却
                    next.lastGiftToPlayerDay = safeLoadedTick;
                }

                return next;
            });
        }

        // ========================================================================
        // [CRITICAL FIX] UNCONDITIONAL lastGrowthTick/lastDevelopmentTick reset
        // This MUST run for ALL saves (not just old versions) because:
        // 1. The save file stores lastGrowthTick from when it was saved
        // 2. When loaded, daysElapsed is restored but growth functions check
        //    (currentTick - lastGrowthTick >= 10) to decide if growth should happen
        // 3. If the save was made recently (e.g., lastGrowthTick = daysElapsed - 2),
        //    then after loading, nations won't grow until 10 ticks pass
        // 4. This caused the "frozen AI" bug after loading saves
        // 
        // Solution: Reset lastGrowthTick to (loadedTick - 20) so growth triggers
        // immediately on the first simulation tick after loading.
        // ========================================================================
        const finalLoadedTick = Number.isFinite(loadedTick) ? loadedTick : 0;
        
        migratedNations = migratedNations.map(n => {
            if (!n || n.id === 'player') return n;
            
            const next = { ...n };
            
            // Ensure economyTraits exists
            if (!next.economyTraits) {
                next.economyTraits = {};
            } else {
                next.economyTraits = { ...next.economyTraits };
            }
            
            // [FIX v4] ALWAYS reset lastGrowthTick unconditionally
            // This ensures growth will happen on the first tick after loading
            next.economyTraits.lastGrowthTick = Math.max(0, finalLoadedTick - 20);
            
            // Also reset lastDevelopmentTick unconditionally
            next.economyTraits.lastDevelopmentTick = Math.max(0, finalLoadedTick - 20);
            
            return next;
        });

        let normalizedLoadedNations = migratedNations.map(n => {
            const mergedNation = n.id === 'player' ? n : mergeCountryTemplate(n);
            const normalizedNation = mergedNation.id === 'player'
                ? mergedNation
                : migrateNationEconomy(mergedNation);
            // 旧存档兼容：迁移 discovered 字段
            const currentEpoch = data.epoch ?? 0;
            const hasDiscoveredField = Object.prototype.hasOwnProperty.call(mergedNation, 'discovered');
            const isLegacyTrimmedNation = (
                saveAIVersion < 7
                && mergedNation.id !== 'player'
                && !Object.prototype.hasOwnProperty.call(n, 'relation')
                && !Object.prototype.hasOwnProperty.call(n, 'appearEpoch')
                && !Object.prototype.hasOwnProperty.call(n, 'expireEpoch')
            );
            const isRecoveredNation = mergedNation._recoveredFromTemplate === true;
            let discovered;
            if (isRecoveredNation) {
                discovered = mergedNation.discovered === true;
            } else if (needsDiscoveryMigration) {
                const appearEpoch = mergedNation.appearEpoch ?? 0;
                const isExpired = mergedNation.expireEpoch != null && currentEpoch > mergedNation.expireEpoch;
                discovered = !isExpired && appearEpoch <= currentEpoch;
            } else if (hasDiscoveredField) {
                if (mergedNation.discovered === false && isLegacyTrimmedNation) {
                    discovered = (mergedNation.appearEpoch ?? 0) <= currentEpoch;
                } else {
                    discovered = mergedNation.discovered;
                }
            } else {
                // 旧精简存档可能缺 relation/appearEpoch 等字段，这里用模板补全后的数据兜底。
                const appearEpoch = mergedNation.appearEpoch ?? 0;
                const hasLegacyDiplomacyState = (
                    mergedNation.relation !== undefined
                    || Array.isArray(mergedNation.treaties)
                    || mergedNation.isAtWar === true
                    || mergedNation.vassalOf === 'player'
                    || Number.isFinite(mergedNation.lastGiftToPlayerDay)
                );
                discovered = appearEpoch <= currentEpoch && hasLegacyDiplomacyState;
            }
            return {
                ...normalizedNation,
                discovered,
                treaties: Array.isArray(mergedNation.treaties) ? mergedNation.treaties : [],
                openMarketUntil: Object.prototype.hasOwnProperty.call(mergedNation, 'openMarketUntil') ? mergedNation.openMarketUntil : null,
                peaceTreatyUntil: Object.prototype.hasOwnProperty.call(mergedNation, 'peaceTreatyUntil') ? mergedNation.peaceTreatyUntil : null,
                vassalOf: Object.prototype.hasOwnProperty.call(mergedNation, 'vassalOf') ? mergedNation.vassalOf : DEFAULT_VASSAL_STATUS.vassalOf,
                vassalType: Object.prototype.hasOwnProperty.call(mergedNation, 'vassalType') ? mergedNation.vassalType : DEFAULT_VASSAL_STATUS.vassalType,
                tributeRate: Number.isFinite(mergedNation.tributeRate) ? mergedNation.tributeRate : DEFAULT_VASSAL_STATUS.tributeRate,
                independencePressure: Number.isFinite(mergedNation.independencePressure) ? mergedNation.independencePressure : DEFAULT_VASSAL_STATUS.independencePressure,
                organizationMemberships: Array.isArray(mergedNation.organizationMemberships) ? mergedNation.organizationMemberships : [],
                overseasAssets: Array.isArray(mergedNation.overseasAssets) ? mergedNation.overseasAssets : [],
            };
        });

        const appearedNations = normalizedLoadedNations.filter((nation) => {
            if (!nation || nation.id === 'player' || nation.isRebelNation || nation.isAnnexed) {
                return false;
            }
            const appearEpoch = nation.appearEpoch ?? 0;
            if (appearEpoch > currentEpoch) return false;
            if (nation.expireEpoch != null && currentEpoch > nation.expireEpoch) return false;
            return true;
        });
        const visibleNationCount = appearedNations.filter((nation) => (
            nation.vassalOf === 'player' || nation.discovered === true
        )).length;
        const referencedAppearedNationCount = appearedNations.filter((nation) => (
            referencedNationIds.has(nation.id)
        )).length;
        const visibleReferencedNationCount = appearedNations.filter((nation) => (
            referencedNationIds.has(nation.id)
            && (nation.vassalOf === 'player' || nation.discovered === true)
        )).length;
        const poisonedDiscoveryState = (
            appearedNations.length >= 8
            && referencedAppearedNationCount >= 5
            && visibleNationCount <= 1
            && visibleReferencedNationCount <= 1
        );

        if (appearedNations.length > 0 && (visibleNationCount === 0 || poisonedDiscoveryState)) {
            const restoreReason = visibleNationCount === 0
                ? 'no_visible_nations'
                : 'poisoned_discovery_state';
            console.warn(
                `[Save Migration] Restoring discovered state for appeared nations. ` +
                `reason=${restoreReason}, appeared=${appearedNations.length}, ` +
                `visible=${visibleNationCount}, referencedAppeared=${referencedAppearedNationCount}, ` +
                `visibleReferenced=${visibleReferencedNationCount}`
            );
            normalizedLoadedNations = normalizedLoadedNations.map((nation) => {
                if (!nation || nation.id === 'player' || nation.isRebelNation || nation.isAnnexed) {
                    return nation;
                }
                const appearEpoch = nation.appearEpoch ?? 0;
                const isExpired = nation.expireEpoch != null && currentEpoch > nation.expireEpoch;
                if (appearEpoch > currentEpoch || isExpired) {
                    return nation;
                }
                return {
                    ...nation,
                    discovered: true,
                };
            });
        }

        setNations(normalizedLoadedNations);
        setOfficials(migrateAllOfficialsForInvestment(data.officials || [], data.daysElapsed || 0, data.officialPropertyPolicy));
        setOfficialsSimCursor(data.officialsSimCursor ?? 0);
        setOfficialCandidates(data.officialCandidates || []);
        setLastSelectionDay(data.lastSelectionDay ?? -999);
        setOfficialCapacity(data.officialCapacity ?? 2);
        setMinisterAssignments({
            ...buildInitialMinisterAssignments(),
            ...(data.ministerAssignments || {}),
        });
        setMinisterAutoExpansion({
            ...buildInitialMinisterAutoExpansion(),
            ...(data.ministerAutoExpansion || {}),
        });
        setLastMinisterExpansionDay(normalizeMinisterExpansionCooldowns(data.lastMinisterExpansionDay));
        setExpansionSettings(sanitizeExpansionSettings(data.expansionSettings)); // [FIX] 加载自由市场扩张设置
        setDecrees(Array.isArray(data.decrees) ? data.decrees : []);
        setActiveDecrees(data.activeDecrees || {});
        setDecreeCooldowns(data.decreeCooldowns || {});
        // Planned economy quota controls: keep backward compatibility with older saves
        const loadedQuotaTargets = data.quotaTargets;
        const normalizedQuotaTargets = loadedQuotaTargets
            && typeof loadedQuotaTargets === 'object'
            && Object.prototype.hasOwnProperty.call(loadedQuotaTargets, 'targets')
            ? loadedQuotaTargets
            : { enabled: true, targets: loadedQuotaTargets || {} };
        setQuotaTargets(normalizedQuotaTargets);
        setPriceControls(data.priceControls || {
            enabled: false,
            governmentBuyPrices: {},
            governmentSellPrices: {},
        });
        setTaxShock(data.taxShock || {});
        setClassApproval(data.classApproval || {});
        setClassInfluence(data.classInfluence || {});
        setClassWealth(data.classWealth || buildInitialWealth(), { reason: 'load_game', audit: false });
        setClassWealthDelta(data.classWealthDelta || {});
        setClassIncome(data.classIncome || {});
        setClassExpense(data.classExpense || {});
        setClassFinancialData(data.classFinancialData || {});
        setClassWealthHistory(trimClassSeriesMap(
            data.classWealthHistory || buildInitialWealthHistory(),
            AUTO_SAVE_LIMITS.classSeries,
        ));
        setClassNeedsHistory(trimClassSeriesMap(
            data.classNeedsHistory || buildInitialNeedsHistory(),
            AUTO_SAVE_LIMITS.classSeries,
        ));
        setTotalInfluence(data.totalInfluence || 0);
        setTotalWealth(data.totalWealth || 0);
        setActiveBuffs(data.activeBuffs || []);
        setActiveDebuffs(data.activeDebuffs || []);
        setClassInfluenceShift(data.classInfluenceShift || {});
        setStability(data.stability ?? 50);
        setStratumDetailView(data.stratumDetailView || null);
        setResourceDetailView(data.resourceDetailView || null);
        setClassShortages(data.classShortages || {});
        setClassLivingStandard(data.classLivingStandard || {});
        setLivingStandardStreaks(data.livingStandardStreaks || buildInitialLivingStandardStreaks());
        setMigrationCooldowns(data.migrationCooldowns || {});
        setPopulationDetailView(data.populationDetailView || false);
        setHistory(trimHistorySnapshot(data.history || buildInitialHistory(), AUTO_SAVE_LIMITS.history));
        
        // 经济指标
        setPriceHistory(data.priceHistory || {});
        setEquilibriumPrices(data.equilibriumPrices || {});
        setEconomicIndicators(data.economicIndicators || {
            gdp: { total: 0, consumption: 0, investment: 0, government: 0, netExports: 0, change: 0 },
            cpi: { index: 100, change: 0, breakdown: {} },
            ppi: { index: 100, change: 0, breakdown: {} },
        });
        
        const parsedDaysElapsed = Number.isFinite(data.daysElapsed)
            ? data.daysElapsed
            : Number(data.daysElapsed);
        setDaysElapsed(Number.isFinite(parsedDaysElapsed) ? parsedDaysElapsed : 0);
        setArmy(data.army || {});
        // [PERF] Batched queue migration: convert old flat array to batched format
        const rawQueue = data.militaryQueue || [];
        if (rawQueue.length > 0 && rawQueue[0] && !('count' in rawQueue[0])) {
            // Old format: each item is a single unit. Merge into batches.
            const batchMap = new Map(); // key -> batch object
            for (const item of rawQueue) {
                if (!item?.unitId) continue;
                const key = `${item.unitId}|${item.status}|${item.remainingTime}|${item.totalTime}|${item.isAutoReplenish || false}`;
                if (batchMap.has(key)) {
                    batchMap.get(key).count += 1;
                } else {
                    batchMap.set(key, { ...item, count: 1 });
                }
            }
            const migratedQueue = Array.from(batchMap.values());
            console.log(`[Save Migration] Converted flat militaryQueue (${rawQueue.length} items) to batched format (${migratedQueue.length} batches)`);
            setMilitaryQueue(migratedQueue);
        } else {
            setMilitaryQueue(rawQueue);
        }
        setCorpsReplenishQueue(data.corpsReplenishQueue || {});
        const rawMilitaryCorps = Array.isArray(data.militaryCorps) ? data.militaryCorps : [];
        if (rawMilitaryCorps.length > MAX_LOADED_MILITARY_CORPS) {
            console.warn(`[Save Migration] militaryCorps too large (${rawMilitaryCorps.length}), truncating to ${MAX_LOADED_MILITARY_CORPS}.`);
        }
        let loadedMilitaryCorps = rawMilitaryCorps
            .slice(0, MAX_LOADED_MILITARY_CORPS)
            .filter(Boolean)
            .filter((corps) => getLoadedCorpsTotalUnits(corps) > 0);
        const rawGenerals = Array.isArray(data.generals) ? data.generals : [];
        if (rawGenerals.length > MAX_LOADED_GENERALS) {
            console.warn(`[Save Migration] generals too large (${rawGenerals.length}), truncating to ${MAX_LOADED_GENERALS}.`);
        }
        let loadedGenerals = rawGenerals.slice(0, MAX_LOADED_GENERALS).filter(Boolean);
        const shouldUseFastMilitaryLoad = (loadedMilitaryCorps.length + loadedGenerals.length) > FAST_LOAD_MILITARY_ENTITY_THRESHOLD;
        if (shouldUseFastMilitaryLoad) {
            console.warn(`[Save Migration] Large military payload detected (corps=${loadedMilitaryCorps.length}, generals=${loadedGenerals.length}), using fast-load path.`);
            // 快速加载：仅重置将领分配和AI兵团部署，保留玩家兵团的部署状态
            const fastLoadFronts = (data.activeFronts || []).map(front => ensureFrontDefaults(front));
            const fastFrontIdSet = new Set(fastLoadFronts.filter(f => f.status === 'active').map(f => f.id));
            loadedMilitaryCorps = loadedMilitaryCorps.map((corps) => {
                if (corps.isAI) {
                    // AI兵团：重置部署以节省加载时间（AI会在游戏tick中重新部署）
                    return { ...corps, generalId: null, assignedFrontId: null, status: 'idle' };
                }
                // 玩家兵团：保留有效的前线分配
                const assignedFrontId = fastFrontIdSet.has(corps.assignedFrontId) ? corps.assignedFrontId : null;
                return {
                    ...corps,
                    generalId: null,  // 将领仍然重置以保持快速加载的性能优势
                    assignedFrontId,
                    status: assignedFrontId ? 'deployed' : 'idle',
                };
            });
            // 重建前线的 assignedCorps 玩家侧列表
            const playerCorpsByFrontFast = new Map();
            for (const corps of loadedMilitaryCorps) {
                if (corps.isAI || !corps.assignedFrontId) continue;
                if (!playerCorpsByFrontFast.has(corps.assignedFrontId)) {
                    playerCorpsByFrontFast.set(corps.assignedFrontId, []);
                }
                playerCorpsByFrontFast.get(corps.assignedFrontId).push(corps.id);
            }
            const reconciledFastFronts = fastLoadFronts.map((front) => {
                const playerSide = front.attackerId === 'player' ? 'attacker' : 'defender';
                const playerCorpsForFront = playerCorpsByFrontFast.get(front.id) || [];
                return {
                    ...front,
                    assignedCorps: {
                        ...front.assignedCorps,
                        [playerSide]: playerCorpsForFront,
                    },
                    frontlineCorpsOrder: {
                        ...(front.frontlineCorpsOrder || {}),
                        [playerSide]: playerCorpsForFront,
                    },
                    activeBattleId: null,
                };
            });
            setMilitaryCorps(loadedMilitaryCorps);
            setGenerals(loadedGenerals);
            setActiveFronts(reconciledFastFronts);
            setActiveBattles([]);
            setPendingRepairs(data.pendingRepairs || []);
        } else {
            const loadedFronts = (data.activeFronts || []).map(front => ensureFrontDefaults(front));
            const playerWarNations = (migratedNations || []).filter(n => n?.isAtWar === true && !n?.isRebelNation);
            const existingActiveEnemyIds = new Set(
                loadedFronts
                    .filter(front => front.status === 'active' && (front.attackerId === 'player' || front.defenderId === 'player'))
                    .map(front => (front.attackerId === 'player' ? front.defenderId : front.attackerId))
            );
            const playerEco = {
                resources: data.resources || {},
                buildings: data.buildings || {},
                population: loadedPopulation || data.population || 0,
                wealth: data.resources?.silver || 0,
            };
            const rebuiltFronts = playerWarNations
                .filter(nation => !existingActiveEnemyIds.has(nation.id))
                .map(nation => {
                    const enemyEco = {
                        resources: {},
                        buildings: {},
                        population: nation.population || nation.militaryPower || 200,
                        wealth: nation.wealth || 500,
                    };
                    const front = generateFront(nation.id, 'player', data.epoch ?? 0, enemyEco, playerEco);
                    front.createdDay = data.daysElapsed || 0;
                    front.startDay = data.daysElapsed || 0;
                    return front;
                });

            let reconciledFronts = [...loadedFronts, ...rebuiltFronts].map(front => {
                if (front.status !== 'active') return front;
                const enemyId = front.attackerId === 'player' ? front.defenderId : front.attackerId;
                const enemyNation = (migratedNations || []).find(n => n.id === enemyId);
                if (!enemyNation || enemyNation.isAtWar !== true) {
                    return { ...front, status: 'collapsed' };
                }
                return front;
            });
            const initialFrontIdSet = new Set(reconciledFronts.map((front) => front.id));
            const validOfficialIdSet = new Set((data.officials || []).filter(Boolean).map((official) => official.id));
            loadedGenerals = loadedGenerals.filter((general) => (
                general?.isAI === true
                || !general?.officialId
                || validOfficialIdSet.has(general.officialId)
            ));
            const validGeneralIdSet = new Set(loadedGenerals.map((general) => general.id));

            loadedMilitaryCorps = loadedMilitaryCorps.map((corps) => {
                const assignedFrontId = initialFrontIdSet.has(corps.assignedFrontId) ? corps.assignedFrontId : null;
                return {
                    ...corps,
                    generalId: validGeneralIdSet.has(corps.generalId) ? corps.generalId : null,
                    assignedFrontId,
                    status: assignedFrontId ? 'deployed' : 'idle',
                };
            });

            let hydratedNations = (migratedNations || []).map((nation) => {
                if (!nation || nation.id === 'player') return nation;
                const syncResult = syncAINationMilitary({
                    nation,
                    epoch: currentEpoch,
                    currentDay: parsedDaysElapsed || 0,
                    militaryCorps: loadedMilitaryCorps,
                    generals: loadedGenerals,
                });
                loadedMilitaryCorps = [
                    ...loadedMilitaryCorps.filter((corps) => !(corps?.isAI && corps.nationId === nation.id)),
                    ...syncResult.corps,
                ];
                loadedGenerals = [
                    ...loadedGenerals.filter((general) => !syncResult.corps.some((corps) => corps.generalId === general.id)),
                    ...syncResult.generals,
                ];
                return syncResult.nation;
            });

            for (const front of reconciledFronts) {
                if (front?.status !== 'active') continue;
                const enemyId = front.attackerId === 'player' ? front.defenderId : front.attackerId;
                const enemyNation = hydratedNations.find((nation) => nation.id === enemyId);
                if (!enemyNation) continue;
                const playerSide = front.attackerId === 'player' ? 'attacker' : 'defender';
                const enemySide = playerSide === 'attacker' ? 'defender' : 'attacker';
                const enemyCorpsOnFront = loadedMilitaryCorps.filter((corps) => corps.isAI && corps.nationId === enemyId && corps.assignedFrontId === front.id);
                if (enemyCorpsOnFront.length > 0) continue;
                const playerCorpsOnFront = loadedMilitaryCorps.filter((corps) => !corps.isAI && corps.assignedFrontId === front.id);
                const idleEnemyCorps = loadedMilitaryCorps.filter((corps) => corps.isAI && corps.nationId === enemyId && !corps.assignedFrontId);
                if (idleEnemyCorps.length <= 0) continue;
                const frontPlan = evaluateAIFrontPlan({
                    nation: enemyNation,
                    front,
                    ownCorps: idleEnemyCorps,
                    enemyCorps: playerCorpsOnFront,
                });
                const deployCount = Math.max(1, Math.min(idleEnemyCorps.length, frontPlan.desiredCorps || 1));
                const deployIds = idleEnemyCorps.slice(0, deployCount).map((corps) => corps.id);
                loadedMilitaryCorps = loadedMilitaryCorps.map((corps) => {
                    if (!deployIds.includes(corps.id)) return corps;
                    return {
                        ...corps,
                        assignedFrontId: front.id,
                        status: 'deployed',
                        frontTask: frontPlan.taskAssignments?.[corps.id] || corps.frontTask || 'assault',
                    };
                });
                reconciledFronts = reconciledFronts.map((item) => {
                    if (item.id !== front.id) return item;
                    return {
                        ...item,
                        aiPosture: frontPlan.posture,
                        postures: {
                            ...(item.postures || {}),
                            [enemySide]: frontPlan.posture,
                        },
                        assignedCorps: {
                            ...item.assignedCorps,
                            [enemySide]: deployIds,
                        },
                        frontlineCorpsOrder: {
                            ...(item.frontlineCorpsOrder || {}),
                            [enemySide]: frontPlan.frontlineCorpsOrder?.length > 0 ? frontPlan.frontlineCorpsOrder : deployIds,
                        },
                    };
                });
            }
            const corpsIdSet = new Set(loadedMilitaryCorps.map((corps) => corps.id));
            // 构建从 frontId → 各侧兵团ID 的映射，用于重建 assignedCorps
            const playerCorpsByFront = new Map();
            const aiCorpsByFront = new Map();
            for (const corps of loadedMilitaryCorps) {
                if (!corps.assignedFrontId) continue;
                const targetMap = corps.isAI ? aiCorpsByFront : playerCorpsByFront;
                if (!targetMap.has(corps.assignedFrontId)) {
                    targetMap.set(corps.assignedFrontId, []);
                }
                targetMap.get(corps.assignedFrontId).push(corps.id);
            }
            reconciledFronts = reconciledFronts.map((front) => {
                const pruneList = (list = []) => list.filter((id) => corpsIdSet.has(id));
                const playerSide = front.attackerId === 'player' ? 'attacker' : 'defender';
                const enemySide = playerSide === 'attacker' ? 'defender' : 'attacker';
                // 先修剪无效ID
                const prunedAttacker = pruneList(front.assignedCorps?.attacker);
                const prunedDefender = pruneList(front.assignedCorps?.defender);
                // 从兵团数据重建玩家侧和AI侧的 assignedCorps（补全缺失的兵团ID）
                const playerCorpsForFront = playerCorpsByFront.get(front.id) || [];
                const aiCorpsForFront = aiCorpsByFront.get(front.id) || [];
                const existingPlayerSet = new Set(playerSide === 'attacker' ? prunedAttacker : prunedDefender);
                const existingEnemySet = new Set(enemySide === 'attacker' ? prunedAttacker : prunedDefender);
                // 将缺失的兵团ID注入到对应侧
                for (const corpsId of playerCorpsForFront) {
                    if (!existingPlayerSet.has(corpsId)) existingPlayerSet.add(corpsId);
                }
                for (const corpsId of aiCorpsForFront) {
                    if (!existingEnemySet.has(corpsId)) existingEnemySet.add(corpsId);
                }
                const rebuiltPlayerList = [...existingPlayerSet];
                const rebuiltEnemyList = [...existingEnemySet];
                const rebuiltAssignedCorps = {
                    [playerSide]: rebuiltPlayerList,
                    [enemySide]: rebuiltEnemyList,
                };
                // 同样重建 frontlineCorpsOrder
                const prunedFrontlineAttacker = pruneList(front.frontlineCorpsOrder?.attacker);
                const prunedFrontlineDefender = pruneList(front.frontlineCorpsOrder?.defender);
                const existingFrontlinePlayer = new Set(playerSide === 'attacker' ? prunedFrontlineAttacker : prunedFrontlineDefender);
                for (const corpsId of playerCorpsForFront) {
                    if (!existingFrontlinePlayer.has(corpsId)) existingFrontlinePlayer.add(corpsId);
                }
                const rebuiltFrontlinePlayer = [...existingFrontlinePlayer];
                const rebuiltFrontlineCorpsOrder = {
                    [playerSide]: rebuiltFrontlinePlayer,
                    [enemySide]: enemySide === 'attacker' ? prunedFrontlineAttacker : prunedFrontlineDefender,
                };
                return {
                    ...front,
                    assignedCorps: rebuiltAssignedCorps,
                    frontlineCorpsOrder: rebuiltFrontlineCorpsOrder,
                    activeBattleId: null,
                };
            });

            const frontStatusMap = new Map(reconciledFronts.map(front => [front.id, front.status]));
            const activeCorpsIds = new Set(loadedMilitaryCorps.map((corps) => corps.id));
            const corpsById = new Map(loadedMilitaryCorps.map((corps) => [corps.id, corps]));
            const reconciledBattles = (data.activeBattles || [])
                .map((rawBattle) => ensureBattleDefaults(rawBattle))
                .filter((battle) => {
                    if (!battle || battle.status !== 'active') return false;
                    if (battle.result?.finalized) return false;
                    if (frontStatusMap.get(battle.frontId) !== 'active') return false;
                    if (battle.currentRound >= battle.totalDays) return false;
                    const attackerCorps = corpsById.get(battle.attacker?.corpsId);
                    const defenderCorps = corpsById.get(battle.defender?.corpsId);
                    if (!activeCorpsIds.has(battle.attacker?.corpsId) || !activeCorpsIds.has(battle.defender?.corpsId)) return false;
                    return attackerCorps?.assignedFrontId === battle.frontId && defenderCorps?.assignedFrontId === battle.frontId;
                });
            const activeBattleCorps = new Set(
                reconciledBattles.flatMap((battle) => [battle.attacker?.corpsId, battle.defender?.corpsId]).filter(Boolean)
            );
            loadedMilitaryCorps = loadedMilitaryCorps.map((corps) => ({
                ...corps,
                status: activeBattleCorps.has(corps.id)
                    ? 'in_combat'
                    : (corps.assignedFrontId ? 'deployed' : 'idle'),
            }));
            const activeBattleIdByFront = new Map(reconciledBattles.map((battle) => [battle.frontId, battle.id]));
            reconciledFronts = reconciledFronts.map((front) => ({
                ...front,
                activeBattleId: activeBattleIdByFront.get(front.id) || null,
            }));

            setMilitaryCorps(loadedMilitaryCorps);
            setGenerals(loadedGenerals);
            setActiveFronts(reconciledFronts);
            setActiveBattles(reconciledBattles);
            setPendingRepairs(data.pendingRepairs || []);
            migratedNations = hydratedNations;
        }
        setSelectedTarget(data.selectedTarget || null);
        setBattleResult(data.battleResult || null);
        setPlayerInstallmentPayment(data.playerInstallmentPayment || null);
        setMilitaryWageRatio(data.militaryWageRatio || 1.5);
        setAutoRecruitEnabled(data.autoRecruitEnabled || false);
        setTargetArmyComposition(data.targetArmyComposition || {});
        setFestivalModal(data.festivalModal || null);
        setAnnualReportBaseline(data.annualReportBaseline || null);
        setAnnualReportAccumulator(data.annualReportAccumulator || createAnnualReportAccumulator());
        setLastFestivalYear(data.lastFestivalYear || 1);
        setAnnualReportHistory((Array.isArray(data.annualReportHistory) ? data.annualReportHistory : []).slice(-10));
        setShowTutorial(data.showTutorial ?? true);
        setCurrentEvent(data.currentEvent || null);
        setEventHistory(trimArray(data.eventHistory || [], AUTO_SAVE_LIMITS.eventHistory));
        setLogs(Array.isArray(data.logs) ? data.logs : []);
        setClicks(Array.isArray(data.clicks) ? data.clicks : []);
        setRates(data.rates || {});
        setTaxes(data.taxes || {
            total: 0,
            breakdown: { headTax: 0, industryTax: 0, subsidy: 0, policyIncome: 0, policyExpense: 0 },
            efficiency: 1,
        });
        const defaultTaxPolicies = {
            headTaxRates: buildDefaultHeadTaxRates(),
            resourceTaxRates: buildDefaultResourceTaxRates(),
            businessTaxRates: buildDefaultBusinessTaxRates(),
            exportTariffMultipliers: {},
            importTariffMultipliers: {},
            resourceTariffMultipliers: {},
            _headTaxVersion: 3,
        };
        const loadedTaxPolicies = data.taxPolicies || {};
        if (!loadedTaxPolicies._headTaxVersion && loadedTaxPolicies.headTaxRates) {
            const htr = loadedTaxPolicies.headTaxRates;
            const HEAD_TAX_BASE = 0.05;
            const HEAD_TAX_RATIO = 0.10;
            const MAX_NEW_RATE = 5.0;
            const savedWages = data.market?.wages || {};
            Object.keys(htr).forEach(key => {
                if (key.startsWith('_')) return;
                const oldRate = htr[key];
                if (oldRate > 0) {
                    const oldTaxPerCapita = oldRate * (STRATA[key]?.headTaxBase ?? HEAD_TAX_BASE);
                    const wage = savedWages[key];
                    if (wage > 0) {
                        const incomeShare = oldTaxPerCapita / wage;
                        const newRate = incomeShare / HEAD_TAX_RATIO;
                        htr[key] = Math.min(newRate, MAX_NEW_RATE);
                        console.log(`[Save Migration] headTaxRates.${key}: old ${oldRate}×${HEAD_TAX_BASE}=${oldTaxPerCapita.toFixed(3)}/人/日, wage=${wage.toFixed(3)}, share=${(incomeShare * 100).toFixed(1)}% -> newRate=${htr[key].toFixed(3)}`);
                    } else {
                        htr[key] = Math.min(oldRate, 1.0);
                        console.log(`[Save Migration] headTaxRates.${key}: no wage data, old ${oldRate} -> capped ${htr[key]}`);
                    }
                } else if (oldRate < 0) {
                    const oldSubsidy = Math.abs(oldRate) * (STRATA[key]?.headTaxBase ?? HEAD_TAX_BASE);
                    htr[key] = -oldSubsidy;
                    console.log(`[Save Migration] headTaxRates.${key}: old subsidy multiplier ${oldRate} -> absolute -${oldSubsidy.toFixed(4)}`);
                }
            });
            loadedTaxPolicies._headTaxVersion = 2;
            console.log('[Save Migration] headTaxRates migrated to v2 (income-proportional)');
        }
        // v2 → v3: HEAD_TAX_INCOME_RATIO 从 0.05 改为 1.0，headTaxRates 直接存储奉献比例比率
        // 旧 v2 格式: rate 是 multiplier, 实际奉献比例 = 0.05 × multiplier
        // 新 v3 格式: rate 直接是奉献比例比率, 实际奉献比例 = 1.0 × rate = rate
        // 迁移: newRate = oldMultiplier × 0.05
        if (loadedTaxPolicies._headTaxVersion === 2 && loadedTaxPolicies.headTaxRates) {
            const htr = loadedTaxPolicies.headTaxRates;
            const OLD_BASE = 0.05;
            Object.keys(htr).forEach(key => {
                if (key.startsWith('_')) return;
                const oldMultiplier = htr[key];
                if (oldMultiplier >= 0) {
                    htr[key] = oldMultiplier * OLD_BASE;
                }
                // 负值（补贴模式）保持不变，因为补贴是绝对值
            });
            loadedTaxPolicies._headTaxVersion = 3;
            console.log('[Save Migration] headTaxRates migrated to v3 (direct ratio, HEAD_TAX_INCOME_RATIO=1.0)');
        }
        setTaxPolicies({
            ...defaultTaxPolicies,
            ...loadedTaxPolicies,
            exportTariffMultipliers: loadedTaxPolicies.exportTariffMultipliers
                ?? loadedTaxPolicies.resourceTariffMultipliers
                ?? defaultTaxPolicies.exportTariffMultipliers,
            importTariffMultipliers: loadedTaxPolicies.importTariffMultipliers
                ?? loadedTaxPolicies.resourceTariffMultipliers
                ?? defaultTaxPolicies.importTariffMultipliers,
            resourceTariffMultipliers: loadedTaxPolicies.resourceTariffMultipliers
                ?? defaultTaxPolicies.resourceTariffMultipliers,
        });
        setJobFill(data.jobFill || {});
        const loadedMarket = trimMarketSnapshot(
            data.market || buildInitialMarket(),
            AUTO_SAVE_LIMITS.marketHistory,
        );
        setMarket(loadedMarket);
        const loadedMerchantStateRaw = data.merchantState || buildInitialMerchantState();
        setMerchantState({
            ...buildInitialMerchantState(),
            ...(loadedMerchantStateRaw || {}),
            merchantAssignments: (loadedMerchantStateRaw && typeof loadedMerchantStateRaw === 'object' && loadedMerchantStateRaw.merchantAssignments && typeof loadedMerchantStateRaw.merchantAssignments === 'object')
                ? loadedMerchantStateRaw.merchantAssignments
                : (loadedMerchantStateRaw?.assignments && typeof loadedMerchantStateRaw.assignments === 'object' ? loadedMerchantStateRaw.assignments : {}),
        });
        setTradeStats(data.tradeStats || { tradeTax: 0 });
        setDiplomacyOrganizations(migrateDiplomacyOrganizations(data.diplomacyOrganizations));
        setVassalDiplomacyQueue(Array.isArray(data.vassalDiplomacyQueue) ? data.vassalDiplomacyQueue : []);
        setVassalDiplomacyHistory(Array.isArray(data.vassalDiplomacyHistory) ? data.vassalDiplomacyHistory : []);
        setOverseasBuildings(data.overseasBuildings || buildInitialOverseasBuildings());
        setOverseasInvestments(migrateOverseasInvestments(data.overseasInvestments || []));
        setForeignInvestments(migrateForeignInvestments(data.foreignInvestments || []));
        setForeignInvestmentPolicy(data.foreignInvestmentPolicy || 'normal');
        setForeignInvestmentPolicyOverrides(data.foreignInvestmentPolicyOverrides || {});
        setAutoSaveInterval(data.autoSaveInterval ?? 60);
        setIsAutoSaveEnabled(data.isAutoSaveEnabled ?? true);
        setLastAutoSaveTime(data.lastAutoSaveTime || Date.now());
        setDifficulty(data.difficulty || DEFAULT_DIFFICULTY);
        setEmpireName(data.empireName || '我的帝国');
        setEventEffectSettings({
            ...DEFAULT_EVENT_EFFECT_SETTINGS,
            ...(data.eventEffectSettings || {}),
            logVisibility: {
                ...DEFAULT_EVENT_EFFECT_SETTINGS.logVisibility,
                ...((data.eventEffectSettings || {}).logVisibility || {}),
            },
        });
        const loadedEffects = data.activeEventEffects || {};
        setActiveEventEffects({
            approval: Array.isArray(loadedEffects.approval) ? loadedEffects.approval : [],
            stability: Array.isArray(loadedEffects.stability) ? loadedEffects.stability : [],
            resourceDemand: Array.isArray(loadedEffects.resourceDemand) ? loadedEffects.resourceDemand : [],
            stratumDemand: Array.isArray(loadedEffects.stratumDemand) ? loadedEffects.stratumDemand : [],
            buildingProduction: Array.isArray(loadedEffects.buildingProduction) ? loadedEffects.buildingProduction : [],
            forcedSubsidy: Array.isArray(loadedEffects.forcedSubsidy) ? loadedEffects.forcedSubsidy : [],
        });
        setRebellionStates(data.rebellionStates || {});
        // 如果存档没有联盟或为空数组，默认使用自耕农
        const loadedCoalition = data.rulingCoalition;
        setRulingCoalition(Array.isArray(loadedCoalition) && loadedCoalition.length > 0 ? loadedCoalition : ['peasant']);
        setLegitimacy(data.legitimacy || 0);
        setIdeologyScore(data.ideologyScore ?? 0);
        setIdeologyScoreSpent(data.ideologyScoreSpent ?? 0);
        setIdeologyCollection(Array.isArray(data.ideologyCollection) ? data.ideologyCollection : []);
        setEquippedIdeologies(Array.isArray(data.equippedIdeologies) ? data.equippedIdeologies : []);
        setIdeologySlotCount(data.ideologySlotCount ?? 3);
        setIdeologyCooldowns(data.ideologyCooldowns || {});
        setIdeologyMilestones(Array.isArray(data.ideologyMilestones) ? data.ideologyMilestones : []);
        setPendingIdeologyEmergence(data.pendingIdeologyEmergence ?? null);
        setIdeologyEmergenceRarityBonus(data.ideologyEmergenceRarityBonus ?? 0);
        setActionUsage(data.actionUsage || {});
        setPromiseTasks(data.promiseTasks || []);
        setEventConfirmationEnabled(data.eventConfirmationEnabled || false);
        // [PR-3] 加载完成后清空分片 dirty 缓存，强制下一次 saveGame 全量写入所有分片，
        // 以确保 IDB 内容与刚加载的内存状态完全一致（避免残留的上次会话快照造成跳过）
        lastSavedShardJsonsRef.current = {};
    };

    const saveGame = async ({ source = 'manual', slotIndex = 0 } = {}) => {
        if (source === 'auto' && (autoSaveBlocked || !isAutoSaveEnabled)) {
            return;
        }
        trackSaveGame(daysElapsed, source);
        const timestamp = Date.now();
        const { payload } = buildSavePayload({ source, timestamp });
        // [PR-1] 始终走 compact 路径（manual/auto 一致，减少历史分支）
        const payloadToSave = compactSavePayload(payload);
        let targetKey;
        let friendlyName;

        // [PR-1] 通用辅助：一次 stringify 得到 JSON + size 描述
        const stringifyAndSize = (obj) => {
            const json = JSON.stringify(obj);
            return { json, size: sizeDescFromString(json) };
        };
        const primaryStart = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

        // [PR-2] 分片路径：IDB 可用时优先使用，避免单次 stringify 整个 payload。
        //   localStorage 只写一个极小的 stub，所有重量级数据落到 IDB 分片中。
        // [PR-1] 如果分片路径不可用（IDB 不可用或分片写入失败），才回退到 stringify 整个 payload 的旧路径。
        let primaryJson = null;
        let saveSize = { bytes: 0, kb: '0', mb: '0', display: '0KB' };

        // 贯穿整个 saveGame 的状态变量，用于结束时统一上报埋点
        let savePathLabel = 'unknown';
        let saveSucceeded = false;
        let saveBytesReported = 0;
        const shardByteBreakdown = {};

        // [PR-2/PR-3] 工具：清理一个存档 key 关联的所有存储
        //   localStorage stub + IDB 主键 + IDB 所有分片 + 本地 dirty-bit 缓存
        const removeSaveEverywhere = (key, { parsedStub = null } = {}) => {
            try { localStorage.removeItem(key); } catch { /* noop */ }
            void removeSaveFromIndexedDb(key);
            const shardNames = (parsedStub && Array.isArray(parsedStub.shards) && parsedStub.shards.length)
                ? parsedStub.shards
                : SHARD_NAMES;
            for (const name of shardNames) {
                void removeSaveFromIndexedDb(shardKeyFor(key, name));
            }
            // 清掉 dirty-bit 缓存，让下次保存到这个 key 时走全量
            if (lastSavedShardJsonsRef.current[key]) {
                delete lastSavedShardJsonsRef.current[key];
            }
        };

        // Helper function to clean up old saves
        const cleanupOldSaves = ({ includeAutoSave = false } = {}) => {
            try {
                // Find and remove oldest manual save slots (keep only the most recent 3)
                const saveSlots = [];
                for (let i = 0; i < SAVE_SLOT_COUNT; i++) {
                    const key = `${SAVE_SLOT_PREFIX}${i}`;
                    const data = localStorage.getItem(key);
                    if (data) {
                        try {
                            const parsed = JSON.parse(data);
                            saveSlots.push({ key, timestamp: parsed.updatedAt || 0, size: data.length, parsed });
                        } catch (e) {
                            // Invalid save, remove it（还有可能留下孤儿分片，这里顺手清一下）
                            removeSaveEverywhere(key);
                        }
                    }
                }

                // Sort by timestamp (oldest first) and remove oldest saves
                saveSlots.sort((a, b) => a.timestamp - b.timestamp);
                const toRemove = saveSlots.slice(0, Math.max(0, saveSlots.length - 3));
                toRemove.forEach(slot => {
                    removeSaveEverywhere(slot.key, { parsedStub: slot.parsed });
                    console.log(`Cleaned up old save: ${slot.key} (${(slot.size / 1024).toFixed(1)}KB)`);
                });

                let removedAuto = false;
                if (includeAutoSave && localStorage.getItem(AUTOSAVE_KEY)) {
                    let autoParsed = null;
                    try { autoParsed = JSON.parse(localStorage.getItem(AUTOSAVE_KEY)); } catch { /* noop */ }
                    removeSaveEverywhere(AUTOSAVE_KEY, { parsedStub: autoParsed });
                    removedAuto = true;
                    console.log('Cleaned up autosave to free space.');
                }

                if (localStorage.getItem(LEGACY_SAVE_KEY)) {
                    localStorage.removeItem(LEGACY_SAVE_KEY);
                }

                return toRemove.length > 0 || removedAuto;
            } catch (e) {
                console.error('Failed to cleanup old saves:', e);
                return false;
            }
        };

        const shouldUseExternalStorage = (bytes) => hasIndexedDb() && bytes >= LOCAL_STORAGE_SOFT_LIMIT;

        // [PR-1] persistExternalSave 统一接收"已 stringify 的 JSON 字符串 + 原始 payload + size 描述"
        //   jsonString：直接 put 进 IDB，避免在写盘时再 stringify 一次
        //   payloadForStub：用于构造 localStorage stub（只读小字段）
        const persistExternalSave = async (jsonString, payloadForStub, saveSize) => {
            if (!hasIndexedDb()) {
                return false;
            }
            try {
                await writeSaveToIndexedDb(targetKey, jsonString);
            } catch (error) {
                console.error('External save failed:', error);
                return false;
            }

            const stub = buildExternalSaveStub(payloadForStub, { sizeBytes: saveSize.bytes });
            const stubJson = JSON.stringify(stub);
            let stubStored = false;
            try {
                localStorage.setItem(targetKey, stubJson);
                stubStored = true;
            } catch (stubError) {
                const cleaned = cleanupOldSaves({ includeAutoSave: source !== 'auto' });
                if (cleaned) {
                    try {
                        localStorage.setItem(targetKey, stubJson);
                        stubStored = true;
                    } catch (retryError) {
                        console.warn('Failed to store external save stub:', retryError);
                    }
                }
            }

            if (!stubStored) {
                void removeSaveFromIndexedDb(targetKey);
                return false;
            }

            triggerSavingIndicator();
            if (source === 'auto') {
                setLastAutoSaveTime(timestamp);
            } else {
                addLogEntry(`💾 游戏已保存到${friendlyName}�?${saveSize.display})`);
            }
            return true;
        };

        // [PR-2/PR-3] 把 payload 拆成 5 个分片独立写入 IDB；localStorage 只留 stub 索引
        //   - 成功条件：state + nations 两片必须都成功（或被判定为未变更）；
        //     其余 history/market/social 失败不阻断 save，仅在 stub.failedShards 里记录。
        //   - PR-3 dirty-bit：对比每片 JSON 与上次写入的版本，未变更的分片直接跳过 IDB 写入，
        //     只在 stub.shardSizes 里沿用旧尺寸。手动存档 (source==='manual') 强制全量。
        const writeShardedSave = async (shardedPayload) => {
            if (!hasIndexedDb()) {
                return { ok: false, reason: 'no-idb' };
            }
            const shards = splitPayloadToShards(shardedPayload);
            const shardSizes = {};
            const shardJsons = {};
            let totalBytes = 0;

            // [PR-4] 优先把 stringify 丢给 save.worker；主线程只负责 postMessage（≈structuredClone 一次）
            //   - worker 成功：直接拿到所有 shard 的 json/size，主线程跳过 3MB 级的 JSON.stringify
            //   - worker 失败或不存在：回退到主线程串行 stringify 路径（PR-1 的实现）
            //   - "superseded" 不算错误，但作为合并覆盖的信号让上层跳过本次写入
            // [PR-5] 同时可选让 worker 做 gzip 压缩，降低 IDB 写盘量（实测 10–20% 原体积）
            let workerUsed = false;
            let supersededBySaveWorker = false;
            let shardBlobs = null;           // [PR-5] 每片的 gzip Uint8Array（若压缩启用且成功）
            let shardCompressedSizes = null; // [PR-5] 每片的压缩字节数
            let compressionActive = false;   // [PR-5] 本次写入最终是否走了压缩通道
            try {
                const workerShards = {
                    state: shards.state,
                    nations: shards.nations,
                    history: shards.history,
                    market: shards.market,
                    social: shards.social,
                };
                const compressRequested = isSaveCompressionEnabled();
                const result = await stringifyShardsInWorker(workerShards, { compress: compressRequested });
                if (result && result.jsons) {
                    for (const name of SHARD_NAMES) {
                        const json = result.jsons[name];
                        shardJsons[name] = typeof json === 'string' ? json : 'null';
                        const size = result.sizes && typeof result.sizes[name] === 'number'
                            ? result.sizes[name]
                            : Math.ceil(shardJsons[name].length * 1.02);
                        shardSizes[name] = size;
                        totalBytes += size;
                    }
                    if (result.compressionUsed && result.compressedBlobs) {
                        shardBlobs = result.compressedBlobs;
                        shardCompressedSizes = result.compressedSizes || {};
                        compressionActive = true;
                    }
                    workerUsed = true;
                }
            } catch (err) {
                const kind = (err && err.kind) || 'unknown';
                if (kind === SAVE_WORKER_ERROR_KINDS.SUPERSEDED) {
                    // 更新的一次自动存档已经进入队列：直接放弃当前写入，让后面那次来做
                    supersededBySaveWorker = true;
                } else if (kind === SAVE_WORKER_ERROR_KINDS.NO_WORKER) {
                    // 环境不支持 Worker / 被 runtime flag 关掉；不做埋点（saveWorkerClient 已经点过一次）
                } else {
                    console.warn('[Save] save.worker failed, fallback to main-thread stringify:', err);
                    try { trackSaveWorkerFallback(kind); } catch { /* noop */ }
                }
            }

            if (supersededBySaveWorker) {
                return { ok: false, reason: 'superseded' };
            }

            if (!workerUsed) {
                // 主线程兜底路径：串行 stringify 5 份；每份都比整 payload 小得多
                for (const name of SHARD_NAMES) {
                    const value = name === 'nations' ? shards.nations : shards[name];
                    const json = value === null || value === undefined ? 'null' : JSON.stringify(value);
                    shardJsons[name] = json;
                    shardSizes[name] = Math.ceil(json.length * 1.02);
                    totalBytes += shardSizes[name];
                }
            }

            // [PR-3] 基于上一次 save 快照计算每片是否需要写入
            const forceAll = source === 'manual';
            const lastSnap = lastSavedShardJsonsRef.current[targetKey] || {};
            const dirtyFlags = {};
            const skippedShards = [];
            for (const name of SHARD_NAMES) {
                if (forceAll || lastSnap[name] !== shardJsons[name]) {
                    dirtyFlags[name] = true;
                } else {
                    dirtyFlags[name] = false;
                    skippedShards.push(name);
                }
            }

            // 优先写 state + nations（必选，若未 dirty 则直接判通过）
            // [PR-5] 若本次压缩成功，写入 Uint8Array（IDB 原生支持 Blob/ArrayBuffer/TypedArray），
            //        否则写入 JSON 字符串；两种格式 loadGame 侧都会识别
            const writeOne = async (name) => {
                if (!dirtyFlags[name]) return; // 脏位清零跳过
                const value = (compressionActive && shardBlobs && shardBlobs[name])
                    ? shardBlobs[name]
                    : shardJsons[name];
                await writeSaveToIndexedDb(shardKeyFor(targetKey, name), value);
            };
            try {
                await writeOne('state');
                await writeOne('nations');
            } catch (error) {
                console.error('[Save] sharded primary write failed:', error);
                // 清理已写入的部分，防止下次读取时把半截数据 merge 进去
                for (const name of SHARD_NAMES) {
                    try { await removeSaveFromIndexedDb(shardKeyFor(targetKey, name)); } catch { /* noop */ }
                }
                delete lastSavedShardJsonsRef.current[targetKey];
                return { ok: false, reason: 'shard-primary-failed', error };
            }

            const secondary = ['history', 'market', 'social'];
            const secondaryResults = await Promise.allSettled(secondary.map(writeOne));
            const failedSecondary = [];
            secondaryResults.forEach((r, i) => {
                if (r.status === 'rejected') failedSecondary.push(secondary[i]);
            });

            // [PR-5] 若本次压缩成功，stub.sizeBytes 以压缩后的字节为准（反映真实磁盘占用），
            //        并附带原始字节供回看；loadGame 不依赖这里，纯粹观测用
            let stubSizeBytes = totalBytes;
            let totalCompressedBytes = 0;
            if (compressionActive && shardCompressedSizes) {
                totalCompressedBytes = SHARD_NAMES.reduce(
                    (sum, n) => sum + (shardCompressedSizes[n] || 0),
                    0
                );
                if (totalCompressedBytes > 0) stubSizeBytes = totalCompressedBytes;
            }

            // 写 stub 到 localStorage（小数据，同步写但 < 1KB，主线程开销可忽略）
            const stub = buildShardedSaveStub(shardedPayload, {
                sizeBytes: stubSizeBytes,
                shardSizes: compressionActive && shardCompressedSizes ? shardCompressedSizes : shardSizes,
                failedShards: failedSecondary,
            });
            if (compressionActive) {
                stub.compression = 'gzip';
                stub.rawBytes = totalBytes; // 未压缩体积，调试/观测用
            }
            const stubJson = JSON.stringify(stub);
            try {
                localStorage.setItem(targetKey, stubJson);
            } catch (stubError) {
                // stub 写失败往往是 localStorage 满：清理老存档后再试一次
                const cleaned = cleanupOldSaves({ includeAutoSave: source !== 'auto' });
                if (cleaned) {
                    try {
                        localStorage.setItem(targetKey, stubJson);
                    } catch (retryError) {
                        console.warn('[Save] Failed to store sharded stub after cleanup:', retryError);
                        // 删掉已写入的分片，保持一致性
                        for (const name of SHARD_NAMES) {
                            try { await removeSaveFromIndexedDb(shardKeyFor(targetKey, name)); } catch { /* noop */ }
                        }
                        return { ok: false, reason: 'stub-quota', error: retryError };
                    }
                } else {
                    for (const name of SHARD_NAMES) {
                        try { await removeSaveFromIndexedDb(shardKeyFor(targetKey, name)); } catch { /* noop */ }
                    }
                    return { ok: false, reason: 'stub-quota', error: stubError };
                }
            }

            // 升级清理：v1 存档在 targetKey 下的 IDB 整块 payload 现在已废弃
            // 如果这是一次从 v1 → v2 的保存，顺手清掉那个整块，防止占空间
            try { await removeSaveFromIndexedDb(targetKey); } catch { /* noop */ }

            // [PR-3] 记录本次写入的快照；失败的 secondary 分片不更新（保持 dirty），下次重试
            const nextSnap = { ...(lastSavedShardJsonsRef.current[targetKey] || {}) };
            for (const name of SHARD_NAMES) {
                if (failedSecondary.includes(name)) continue;
                nextSnap[name] = shardJsons[name];
            }
            lastSavedShardJsonsRef.current[targetKey] = nextSnap;

            return {
                ok: true,
                bytes: totalBytes,
                shardSizes,
                failedSecondary,
                skippedShards,
                dirtyShards: SHARD_NAMES.filter((n) => dirtyFlags[n]),
                // [PR-5] 压缩相关，供 saveGame 上报埋点用
                compressionUsed: compressionActive,
                compressedBytes: totalCompressedBytes,
                shardCompressedSizes: compressionActive ? shardCompressedSizes : null,
            };
        };

        try {

            // 确定存储 key
            if (source === 'auto') {
                targetKey = AUTOSAVE_KEY;
                friendlyName = '自动存档';
            } else {
                // 手动存档使用槽位
                const safeIndex = Math.max(0, Math.min(SAVE_SLOT_COUNT - 1, slotIndex));
                targetKey = `${SAVE_SLOT_PREFIX}${safeIndex}`;
                friendlyName = `存档 ${safeIndex + 1}`;
            }

            // [PR-2] 主路径：IDB 分片。IDB 可用即优先使用。
            if (hasIndexedDb()) {
                const sharded = await writeShardedSave(payloadToSave);
                if (sharded.ok) {
                    // [PR-3/PR-5] shardByteBreakdown 只记录真正写入 IDB 的分片字节数，
                    // 未 dirty 的分片以 0 上报（便于在看板上看 dirty-bit 的命中率）
                    // 压缩启用时改用压缩后的字节，反映真实磁盘写入量
                    const sizeTable = sharded.compressionUsed && sharded.shardCompressedSizes
                        ? sharded.shardCompressedSizes
                        : sharded.shardSizes;
                    for (const name of SHARD_NAMES) {
                        const wroteThisShard = sharded.dirtyShards && sharded.dirtyShards.includes(name);
                        shardByteBreakdown[name] = wroteThisShard ? (sizeTable[name] || 0) : 0;
                    }
                    const bytesWritten = (sharded.dirtyShards || []).reduce((sum, n) => sum + (sizeTable[n] || 0), 0);
                    triggerSavingIndicator();
                    if (source === 'auto') {
                        setLastAutoSaveTime(timestamp);
                    } else {
                        // 用"本次写入量"构造 sizeDesc；手动存档 dirty-bit 强制全量所以等于 bytes 总量
                        const bytesForDisplay = source === 'manual' ? sharded.bytes : bytesWritten || sharded.bytes;
                        saveSize = {
                            bytes: bytesForDisplay,
                            kb: (bytesForDisplay / 1024).toFixed(1),
                            mb: (bytesForDisplay / (1024 * 1024)).toFixed(2),
                            display: bytesForDisplay > 1024 * 1024
                                ? `${(bytesForDisplay / (1024 * 1024)).toFixed(2)}MB`
                                : `${(bytesForDisplay / 1024).toFixed(1)}KB`,
                        };
                        addLogEntry(`💾 游戏已保存到${friendlyName}�?${saveSize.display})`);
                    }
                    if (sharded.failedSecondary && sharded.failedSecondary.length) {
                        savePathLabel = 'idb_sharded_partial';
                    } else if (sharded.skippedShards && sharded.skippedShards.length === SHARD_NAMES.length) {
                        // 全部 shard 都未变更：只更新了 stub（几百字节）
                        savePathLabel = 'idb_sharded_stuponly';
                    } else if (sharded.skippedShards && sharded.skippedShards.length > 0) {
                        savePathLabel = 'idb_sharded_incremental';
                    } else {
                        savePathLabel = 'idb_sharded';
                    }
                    // [PR-5] 压缩路径单独打一个后缀，便于看板区分 gzip/未压缩的写入分布
                    if (sharded.compressionUsed) {
                        savePathLabel = `${savePathLabel}_gz`;
                    }
                    saveSucceeded = true;
                    // 上报"实际写入字节"而非 payload 总大小，观测 dirty-bit 的收益
                    saveBytesReported = bytesWritten || sharded.bytes;
                    return;
                }
                // [PR-4] save.worker 合并覆盖：这次请求被后一次新请求取代了。
                // 不是错误，直接静默返回，让更新的那次写入完成即可，避免多次落盘。
                if (sharded.reason === 'superseded') {
                    savePathLabel = 'superseded';
                    saveBytesReported = 0;
                    return;
                }
                // 分片写失败：落到下面的旧路径
                console.warn('[Save] Sharded path unavailable, falling back to legacy single-blob:', sharded.reason);
            }

            // [Legacy] 单 blob 路径（仅在 IDB 不可用 / 分片写失败时走）
            const primary = stringifyAndSize(payloadToSave);
            primaryJson = primary.json;
            saveSize = primary.size;
            console.log(`Attempting to save (${friendlyName}): ${saveSize.display}`);

            if (shouldUseExternalStorage(saveSize.bytes)) {
                const stored = await persistExternalSave(primaryJson, payloadToSave, saveSize);
                if (stored) {
                    savePathLabel = 'idb_direct';
                    saveSucceeded = true;
                    saveBytesReported = saveSize.bytes;
                    return;
                }
            }

            localStorage.setItem(targetKey, primaryJson);
            triggerSavingIndicator();

            if (source === 'auto') {
                setLastAutoSaveTime(timestamp);
            } else {
                addLogEntry(`💾 游戏已保存到${friendlyName}�?${saveSize.display})`);
            }
            savePathLabel = 'localstorage_direct';
            saveSucceeded = true;
            saveBytesReported = saveSize.bytes;
        } catch (error) {
            const isQuotaExceeded = error?.name === 'QuotaExceededError'
                || `${error?.message || ''}`.toLowerCase().includes('quota');
            if (isQuotaExceeded) {
                // [PR-1] Quota 回退链内每一步也只 stringify 一次，沿用相同字符串做尺寸估算与写盘
                const stringifyAndSize = (obj) => {
                    const json = JSON.stringify(obj);
                    return { json, size: sizeDescFromString(json) };
                };

                // On quota exceeded, try IndexedDB first (don't rely on size threshold)
                if (hasIndexedDb()) {
                    console.log('Quota exceeded - trying IndexedDB directly...');
                    const compactedPayload = compactSavePayload(payload, { aggressive: true });
                    const { json: compactJson, size: compactSize } = stringifyAndSize(compactedPayload);
                    const stored = await persistExternalSave(compactJson, compactedPayload, compactSize);
                    if (stored) {
                        addLogEntry(`⚠️ 存档空间不足，已保存到浏览器数据�?(${compactSize.display})。`);
                        savePathLabel = 'idb_compact';
                        saveSucceeded = true;
                        saveBytesReported = compactSize.bytes;
                        return;
                    }
                }

                // Fallback: Try aggressive compaction to localStorage
                try {
                    const compactedPayload = compactSavePayload(payload, { aggressive: true });
                    const { json: compactJson, size: compactSize } = stringifyAndSize(compactedPayload);
                    console.log(`Trying compact save: ${compactSize.display}`);

                    localStorage.setItem(targetKey, compactJson);
                    triggerSavingIndicator();
                    if (source === 'auto') {
                        setLastAutoSaveTime(timestamp);
                    }
                    addLogEntry(`⚠️ 存档空间不足，已使用精简存档 (${compactSize.display})。`);
                    savePathLabel = 'localstorage_compact';
                    saveSucceeded = true;
                    saveBytesReported = compactSize.bytes;
                    return;
                } catch (fallbackError) {
                    console.error('Compact save failed:', fallbackError);
                }

                // Try minimal save for manual save as last resort
                if (source !== 'auto') {
                    try {
                        const minimalPayload = {
                            ...buildMinimalAutoSavePayload(payload),
                            saveSource: 'manual-minimal',
                        };
                        const { json: minimalJson, size: minimalSize } = stringifyAndSize(minimalPayload);
                        console.log(`Trying minimal manual save: ${minimalSize.display}`);

                        // Try IndexedDB first for minimal save too
                        if (hasIndexedDb()) {
                            const stored = await persistExternalSave(minimalJson, minimalPayload, minimalSize);
                            if (stored) {
                                addLogEntry(`⚠️ 存档已保存到浏览器数据库 (${minimalSize.display})。`);
                                savePathLabel = 'idb_minimal';
                                saveSucceeded = true;
                                saveBytesReported = minimalSize.bytes;
                                return;
                            }
                        }

                        localStorage.setItem(targetKey, minimalJson);
                        triggerSavingIndicator();
                        addLogEntry(`⚠️ 存档空间不足，已切换为最小存�?(${minimalSize.display})。`);
                        savePathLabel = 'localstorage_minimal';
                        saveSucceeded = true;
                        saveBytesReported = minimalSize.bytes;
                        return;
                    } catch (minimalManualError) {
                        console.error('Minimal manual save failed:', minimalManualError);
                    }
                }

                // Try minimal save for auto-save
                if (source === 'auto') {
                    try {
                        const minimalPayload = buildMinimalAutoSavePayload(payload);
                        const { json: minimalJson, size: minimalSize } = stringifyAndSize(minimalPayload);
                        console.log(`Trying minimal save: ${minimalSize.display}`);

                        // Try IndexedDB first for minimal save too
                        if (hasIndexedDb()) {
                            const stored = await persistExternalSave(minimalJson, minimalPayload, minimalSize);
                            if (stored) {
                                setLastAutoSaveTime(timestamp);
                                savePathLabel = 'idb_minimal';
                                saveSucceeded = true;
                                saveBytesReported = minimalSize.bytes;
                                return;
                            }
                        }

                        localStorage.setItem(targetKey, minimalJson);
                        triggerSavingIndicator();
                        setLastAutoSaveTime(timestamp);
                        addLogEntry(`⚠️ 自动存档已切换为最小存�?(${minimalSize.display})。`);
                        savePathLabel = 'localstorage_minimal';
                        saveSucceeded = true;
                        saveBytesReported = minimalSize.bytes;
                        return;
                    } catch (minimalError) {
                        console.error('Minimal auto save failed:', minimalError);
                    }
                }

                // Try cleaning up old saves and retry
                const cleaned = cleanupOldSaves({ includeAutoSave: source !== 'auto' });
                if (cleaned) {
                    try {
                        const minimalPayload = source === 'auto'
                            ? buildMinimalAutoSavePayload(payload)
                            : compactSavePayload(payload, { aggressive: true });
                        const { json: retryJson, size: retrySize } = stringifyAndSize(minimalPayload);
                        console.log(`Retrying after cleanup: ${retrySize.display}`);

                        // Try IndexedDB first after cleanup
                        if (hasIndexedDb()) {
                            const stored = await persistExternalSave(retryJson, minimalPayload, retrySize);
                            if (stored) {
                                if (source === 'auto') {
                                    setLastAutoSaveTime(timestamp);
                                }
                                addLogEntry(`⚠️ 已清理旧存档并保�?(${retrySize.display})。`);
                                savePathLabel = 'idb_retry_clean';
                                saveSucceeded = true;
                                saveBytesReported = retrySize.bytes;
                                return;
                            }
                        }

                        localStorage.setItem(targetKey, retryJson);
                        triggerSavingIndicator();
                        if (source === 'auto') {
                            setLastAutoSaveTime(timestamp);
                        }
                        addLogEntry(`⚠️ 已清理旧存档并保�?(${retrySize.display})。建议定期导出存档。`);
                        savePathLabel = 'localstorage_retry_clean';
                        saveSucceeded = true;
                        saveBytesReported = retrySize.bytes;
                        return;
                    } catch (retryError) {
                        console.error('Save failed after cleanup:', retryError);
                    }
                }

                // Remove redundant final IndexedDB attempt since we already tried it first

                // All attempts failed
                savePathLabel = 'quota_blocked';
                if (source === 'auto') {
                    setIsAutoSaveEnabled(false);
                    setAutoSaveBlocked(true);
                    if (!autoSaveQuotaNotifiedRef.current) {
                        autoSaveQuotaNotifiedRef.current = true;
                        addLogEntry('�?自动存档空间不足，已自动关闭。请导出存档或清理浏览器缓存�');
                    }
                    return;
                } else {
                    addLogEntry('�?存档失败：存储空间不足。请导出当前存档或清理浏览器缓存�');
                }
            } else {
                savePathLabel = 'error';
                console.error(`${source === 'auto' ? 'Auto' : 'Manual'} save failed:`, error);
                trackErrorError(`SaveWriteError: ${error.message}`);
                if (source === 'auto') {
                    addLogEntry(`❌ 自动存档失败：${error.message}`);
                } else {
                    addLogEntry(`❌ 存档失败：${error.message}`);
                }
            }
            setIsSaving(false);
        } finally {
            // [PR-1/PR-2] 统一的 saveGame 结束埋点：无论成功/失败/哪条分支，都只上报一次
            try {
                const endTime = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
                const durationMs = Math.max(0, endTime - primaryStart);
                trackSaveDuration(source, durationMs);
                trackSavePath(source, savePathLabel);
                if (saveSucceeded && saveBytesReported > 0) {
                    trackSaveBytes(source, saveBytesReported);
                    // [PR-2] 分片路径下额外上报每片字节数，便于观察哪个分片最重
                    for (const [name, bytes] of Object.entries(shardByteBreakdown)) {
                        if (Number.isFinite(bytes) && bytes > 0) {
                            trackSaveBytes(source, bytes, name);
                        }
                    }
                }
            } catch {
                // 埋点异常绝不影响主流程
            }
        }
    };

    const loadGame = async ({ source = 'manual', slotIndex = 0 } = {}) => {
        try {
            // 确定存储 key
            let targetKey;
            let friendlyName;

            if (source === 'auto' || slotIndex === -1) {
                // 加载自动存档
                targetKey = AUTOSAVE_KEY;
                friendlyName = '自动存档';
            } else {
                // 加载手动存档槽位
                const safeIndex = Math.max(0, Math.min(SAVE_SLOT_COUNT - 1, slotIndex));
                targetKey = `${SAVE_SLOT_PREFIX}${safeIndex}`;
                friendlyName = `存档 ${safeIndex + 1}`;
            }

            const rawData = localStorage.getItem(targetKey);
            if (!rawData) {
                addLogEntry(`⚠️ 未找�?{friendlyName}数据。`);
                return false;
            }

            const data = JSON.parse(rawData);

            // [PR-2] 分片存档 (v2)：stub 本身只含索引，真正 payload 分散在 IDB 的 5 个分片里
            if (isShardedSaveStub(data)) {
                if (!hasIndexedDb()) {
                    addLogEntry(`�?${friendlyName}读取失败：浏览器不支持扩展存储。`);
                    return false;
                }
                const shardReads = await Promise.all(SHARD_NAMES.map(async (name) => {
                    try {
                        const raw = await readSaveFromIndexedDb(shardKeyFor(targetKey, name));
                        if (raw === null || raw === undefined) return [name, null];
                        // [PR-5] 写入端可能是字符串或 gzip Uint8Array；这里统一转成 JSON 字符串再解析
                        const jsonString = await normalizeShardRawToJsonString(raw);
                        if (jsonString === null) return [name, null];
                        return [name, JSON.parse(jsonString)];
                    } catch (shardError) {
                        console.warn(`[Load] shard '${name}' read failed:`, shardError);
                        return [name, null];
                    }
                }));
                const shardMap = Object.fromEntries(shardReads);
                // state + nations 缺任一，视为损坏
                if (!shardMap.state || shardMap.nations === null || shardMap.nations === undefined) {
                    addLogEntry(`�?${friendlyName}读取失败：核心分片缺失。`);
                    return false;
                }
                const merged = mergeShardsToPayload(shardMap);
                // 回填 stub 的 meta（updatedAt / saveSource 等，防止 state 分片没有）
                merged.updatedAt = merged.updatedAt ?? data.updatedAt;
                merged.saveSource = merged.saveSource ?? data.saveSource;
                applyLoadedGameState(merged);
                addLogEntry(`📂 ${friendlyName}读取成功！`);
                trackLoadGame(merged?.daysElapsed || daysElapsed);
                return true;
            }

            if (isExternalSaveStub(data)) {
                if (!hasIndexedDb()) {
                    addLogEntry(`�?${friendlyName}读取失败：浏览器不支持扩展存储。`);
                    return false;
                }
                const externalRaw = await readSaveFromIndexedDb(targetKey);
                if (!externalRaw) {
                    addLogEntry(`�?${friendlyName}读取失败：外部存档数据缺失。`);
                    return false;
                }
                const externalData = typeof externalRaw === 'string'
                    ? JSON.parse(externalRaw)
                    : externalRaw;
                applyLoadedGameState(externalData);
                addLogEntry(`📂 ${friendlyName}读取成功！`);
                trackLoadGame(externalData?.daysElapsed || daysElapsed);
                return true;
            }
            applyLoadedGameState(data);
            addLogEntry(`📂 ${friendlyName}读取成功！`);
            trackLoadGame(data?.daysElapsed || daysElapsed);
            return true;
        } catch (error) {
            console.error('Load game failed:', error);
            addLogEntry(`❌ 读取存档失败：${error.message}`);
            trackErrorError(`SaveLoadError: ${error.message}`);
            return false;
        }
    };

    /**
     * 删除指定的存�?
     * @param {number} slotIndex - 存档槽位索引�?-2为手动存档，-1为自动存档）
     * @returns {boolean} 是否删除成功
     */
    const deleteSave = ({ slotIndex = 0 } = {}) => {
        try {
            let targetKey;
            let friendlyName;

            if (slotIndex === -1) {
                // 删除自动存档
                targetKey = AUTOSAVE_KEY;
                friendlyName = '自动存档';
            } else {
                // 删除手动存档槽位
                const safeIndex = Math.max(0, Math.min(SAVE_SLOT_COUNT - 1, slotIndex));
                targetKey = `${SAVE_SLOT_PREFIX}${safeIndex}`;
                friendlyName = `存档 ${safeIndex + 1}`;
            }

            const rawData = localStorage.getItem(targetKey);
            if (!rawData) {
                addLogEntry(`⚠️ ${friendlyName}不存在，无需删除。`);
                return false;
            }

            try {
                const parsed = JSON.parse(rawData);
                // [PR-2] 分片存档：一并清理所有 shard:* 键
                if (isShardedSaveStub(parsed)) {
                    const shardNames = Array.isArray(parsed.shards) && parsed.shards.length
                        ? parsed.shards
                        : SHARD_NAMES;
                    for (const name of shardNames) {
                        void removeSaveFromIndexedDb(shardKeyFor(targetKey, name));
                    }
                    // 旧路径上也可能有 targetKey 的残余（v1 迁移过来），顺手清一下
                    void removeSaveFromIndexedDb(targetKey);
                } else if (isExternalSaveStub(parsed)) {
                    void removeSaveFromIndexedDb(targetKey);
                }
            } catch (parseError) {
                // Ignore malformed save metadata
            }

            localStorage.removeItem(targetKey);
            addLogEntry(`🗑�?${friendlyName}已删除。`);
            return true;
        } catch (error) {
            console.error('Delete save failed:', error);
            addLogEntry(`❌ 删除存档失败：${error.message}`);
            return false;
        }
    };

    const exportSaveToBinary = async () => {
        if (typeof window === 'undefined' || typeof Blob === 'undefined') {
            throw new Error('导出仅支持浏览器环境');
        }
        trackExportSave();
        try {
            const timestamp = Date.now();
            const { payload } = buildSavePayload({ source: 'binary-export', timestamp });
            // Compact the payload before export to reduce file size
            const compactedPayload = compactSavePayload(payload);
            let fileJson = JSON.stringify(compactedPayload);
            let note = '?? ????????????????';
            if (canObfuscate) {
                fileJson = JSON.stringify({
                    format: SAVE_FORMAT_VERSION,
                    obfuscated: true,
                    data: encodeSavePayload(compactedPayload),
                    updatedAt: compactedPayload.updatedAt,
                });
                note = '?? ?????????????????';
            }
            const blob = new Blob([fileJson], { type: 'application/octet-stream' });
            const iso = new Date(timestamp).toISOString().replace(/[:.]/g, '-');
            // 生成文件名：如果有帝国名称则包含在文件名中，否则使用默认格式
            const safeEmpireName = empireName
                ? empireName.replace(/[<>:"/\\|?*\s]/g, '_').slice(0, 20)
                : '';
            const filename = safeEmpireName
                ? `civ-save-${safeEmpireName}-${iso}.${SAVE_FILE_EXTENSION}`
                : `civ-save-${iso}.${SAVE_FILE_EXTENSION}`;

            // 检测运行环�?
            const isMobile = /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent);
            // 只有当运行在原生平台（iOS/Android）时才认为是 Native 环境
            // �?Web 端（包括 PC 浏览器和移动端浏览器），即使引入�?Capacitor 也是 Web 平台，支持下载链�?
            const isNative = window.Capacitor?.isNativePlatform() || false;
            console.log('[Export] Environment:', { isMobile, isNative, platform: window.Capacitor?.getPlatform() || 'web', userAgent: navigator.userAgent });

            // 方案0：原�?App 导出 (Capacitor Native)
            // 使用 Filesystem 写入缓存，然后用 Share 插件分享文件
            if (isNative) {
                try {
                    console.log('[Export] Trying Native Filesystem & Share...');
                    // 写入临时文件到缓存目�?
                    const result = await Filesystem.writeFile({
                        path: filename,
                        data: fileJson,
                        directory: Directory.Cache,
                        encoding: Encoding.UTF8,
                    });

                    console.log('[Export] File written to:', result.uri);

                    // 调用原生系统分享
                    await Share.share({
                        title: '导出存档',
                        text: `文明崛起存档: ${filename}`,
                        url: result.uri,
                        dialogTitle: '???????',
                    });

                    addLogEntry('📤 存档已导出！');
                    return true;
                } catch (nativeError) {
                    console.error('[Export] Native export failed:', nativeError);
                    if (nativeError.message !== 'Share canceled') {
                        addLogEntry(`⚠️ 原生导出出错: ${nativeError.message}，尝试使用剪贴板。`);
                    } else {
                        return false; // 用户取消
                    }
                    // 如果失败，继续执行后备方案（主要是剪贴板�?
                }
            }

            // 方案1：Web Share API（支持分享文件的设备，仅限移动端 Web�?
            // �?PC 端尝�?Share API 可能会消耗用户手势，导致后续的下载被拦截，所以仅在移动端启用
            if (isMobile && navigator.share && navigator.canShare) {
                try {
                    const file = new File([blob], filename, { type: 'application/octet-stream' });
                    const shareData = { files: [file] };

                    if (navigator.canShare(shareData)) {
                        console.log('[Export] Trying Web Share API with file...');
                        await navigator.share(shareData);
                        addLogEntry('📤 存档已通过分享导出�');
                        return true;
                    }
                } catch (shareError) {
                    if (shareError.name === 'AbortError') {
                        addLogEntry('ℹ️ 已取消分享�');
                        return false;
                    }
                    console.warn('[Export] Share API with file failed:', shareError);
                }
            }

            // 方案2：桌面浏览器下载（非移动�?Web端）
            // 优先尝试下载文件，这是最符合用户预期�?导出到文�?的行�?
            // 即使�?Capacitor Web 版（PC浏览器），isNative 也是 false，可以下�?
            if (!isNative) {
                try {
                    console.log('[Export] Trying download link...');
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = filename;
                    link.style.display = 'none';
                    document.body.appendChild(link);
                    await new Promise(resolve => setTimeout(resolve, 100));
                    link.click();
                    setTimeout(() => {
                        document.body.removeChild(link);
                        URL.revokeObjectURL(url);
                    }, 1000);
                    addLogEntry(note);
                    return true;
                } catch (downloadError) {
                    console.warn('[Export] Download link failed:', downloadError);
                }
            }

            // 方案3：剪贴板 API（作为后备方案）
            if (navigator.clipboard && navigator.clipboard.writeText) {
                try {
                    console.log('[Export] Trying Clipboard API...');
                    await navigator.clipboard.writeText(fileJson);
                    addLogEntry('📋 存档数据已复制到剪贴板！请粘贴保存到备忘录或文本文件�');
                    return true;
                } catch (clipboardError) {
                    console.warn('[Export] Clipboard API failed:', clipboardError);
                }
            }

            // 方案4（最终保底）：弹窗提示用户手动复�?
            console.log('[Export] Falling back to prompt...');
            // 缩短存档数据用于显示（太长会导致弹窗问题�?
            const shortData = fileJson.length > 500
                ? fileJson.substring(0, 500) + '...[数据已截断，请使用下方完整复制]'
                : fileJson;

            // 创建一个隐藏的 textarea 用于复制
            const textarea = document.createElement('textarea');
            textarea.value = fileJson;
            textarea.style.position = 'fixed';
            textarea.style.left = '-9999px';
            textarea.style.top = '0';
            document.body.appendChild(textarea);
            textarea.focus();
            textarea.select();

            try {
                const copied = document.execCommand('copy');
                document.body.removeChild(textarea);
                if (copied) {
                    addLogEntry('📋 存档数据已复制到剪贴板！请粘贴保存到备忘录�');
                    alert('存档数据已复制到剪贴板！\n\n请打开备忘录或其他文本应用，粘贴保存�');
                    return true;
                }
            } catch (execError) {
                document.body.removeChild(textarea);
                console.warn('[Export] execCommand copy failed:', execError);
            }

            // 如果所有方案都失败，显示存档数据让用户手动复制
            addLogEntry('⚠️ 自动导出失败，请手动复制存档数据�');
            const userCopied = window.prompt(
                '自动导出失败。请手动长按下方文本全选复制，保存到备忘录：\n（文本很长，请确保全部复制）',
                fileJson
            );

            if (userCopied !== null) {
                addLogEntry('📋 请确保已复制完整存档数据�');
                return true;
            }

            return false;
        } catch (error) {
            console.error('Export save failed:', error);
            addLogEntry(`❌ 导出存档失败：${error.message}`);
            throw error;
        }
    };

    // 导出存档到剪贴板
    const exportSaveToClipboard = async () => {
        try {
            const timestamp = Date.now();
            const { payload } = buildSavePayload({ source: 'clipboard-export', timestamp });
            let fileJson = JSON.stringify(payload);
            if (canObfuscate) {
                fileJson = JSON.stringify({
                    format: SAVE_FORMAT_VERSION,
                    obfuscated: true,
                    data: encodeSavePayload(payload),
                    updatedAt: payload.updatedAt,
                });
            }

            // 尝试使用 Clipboard API
            if (navigator.clipboard && navigator.clipboard.writeText) {
                try {
                    await navigator.clipboard.writeText(fileJson);
                    addLogEntry('📋 存档已复制到剪贴板！');
                    return true;
                } catch (clipboardError) {
                    console.warn('[Export] Clipboard API failed:', clipboardError);
                }
            }

            // 回退方案：使�?execCommand
            const textarea = document.createElement('textarea');
            textarea.value = fileJson;
            textarea.style.position = 'fixed';
            textarea.style.left = '-9999px';
            textarea.style.top = '0';
            document.body.appendChild(textarea);
            textarea.focus();
            textarea.select();

            try {
                const copied = document.execCommand('copy');
                document.body.removeChild(textarea);
                if (copied) {
                    addLogEntry('📋 存档已复制到剪贴板！');
                    return true;
                }
            } catch (execError) {
                document.body.removeChild(textarea);
                console.warn('[Export] execCommand copy failed:', execError);
            }

            throw new Error('无法复制到剪贴板');
        } catch (error) {
            console.error('Export to clipboard failed:', error);
            addLogEntry(`❌ 复制失败：${error.message}`);
            throw error;
        }
    };

    const persistImportedSave = async (payload, targetKey) => {
        // [PR-1] 一次 stringify 贯穿整条 import 写入路径
        const payloadJson = JSON.stringify(payload);
        const size = sizeDescFromString(payloadJson);
        const storeStub = (stub) => {
            try {
                localStorage.setItem(targetKey, JSON.stringify(stub));
                return true;
            } catch (error) {
                return false;
            }
        };

        const saveToIndexedDb = async () => {
            await writeSaveToIndexedDb(targetKey, payloadJson);
            const stub = buildExternalSaveStub(payload, { sizeBytes: size.bytes });
            const stubStored = storeStub(stub);
            if (!stubStored) {
                await removeSaveFromIndexedDb(targetKey);
                throw new Error('External stub storage failed');
            }
            return { stored: true, external: true, size };
        };

        if (hasIndexedDb() && size.bytes >= LOCAL_STORAGE_SOFT_LIMIT) {
            try {
                return await saveToIndexedDb();
            } catch (error) {
                console.warn('[Import] External storage failed:', error);
            }
        }

        try {
            localStorage.setItem(targetKey, payloadJson);
            return { stored: true, external: false, size };
        } catch (error) {
            if (hasIndexedDb()) {
                return await saveToIndexedDb();
            }
            throw error;
        }
    };

    const importSaveFromBinary = async (fileOrBuffer) => {
        trackImportSave();
        try {
            if (!fileOrBuffer) {
                throw new Error('请选择有效的存档文�');
            }
            if (!textDecoder) {
                throw new Error('当前环境不支持解析存档文�');
            }
            let buffer;
            if (fileOrBuffer instanceof ArrayBuffer) {
                buffer = fileOrBuffer;
            } else if (fileOrBuffer instanceof Uint8Array) {
                buffer = fileOrBuffer.buffer;
            } else if (typeof fileOrBuffer.arrayBuffer === 'function') {
                buffer = await fileOrBuffer.arrayBuffer();
            } else {
                throw new Error('无法解析的文件类�');
            }
            const jsonString = textDecoder.decode(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));
            const parsed = JSON.parse(jsonString);
            const processed = parsed && parsed.obfuscated && parsed.data
                ? decodeSavePayload(parsed.data)
                : parsed;
            const normalized = {
                ...processed,
                saveFormatVersion: processed.saveFormatVersion || parsed.format || SAVE_FORMAT_VERSION,
                saveSource: 'binary-import',
                updatedAt: processed.updatedAt || parsed.updatedAt || Date.now(),
                lastAutoSaveTime: processed.lastAutoSaveTime || lastAutoSaveTime || Date.now(),
            };

            // Helper function to check quota error
            const isQuotaExceeded = (err) => err?.name === 'QuotaExceededError'
                || `${err?.message || ''}`.toLowerCase().includes('quota');

            // Try to save, with fallback compression for quota issues
            const targetKey = `${SAVE_SLOT_PREFIX}0`;
            try {
                await persistImportedSave(normalized, targetKey);
            } catch (saveError) {
                if (isQuotaExceeded(saveError)) {
                    // First fallback: aggressive compact
                    console.warn('[Import] Quota exceeded, trying aggressive compact...');
                    try {
                        const compactedPayload = compactSavePayload(normalized, { aggressive: true });
                        await persistImportedSave(compactedPayload, targetKey);
                        addLogEntry('⚠️ 存档空间不足，已使用精简导入�');
                    } catch (compactError) {
                        if (isQuotaExceeded(compactError)) {
                            // Second fallback: minimal payload
                            console.warn('[Import] Compact failed, trying minimal payload...');
                            try {
                                const minimalPayload = buildMinimalAutoSavePayload(normalized);
                                await persistImportedSave(minimalPayload, targetKey);
                                addLogEntry('⚠️ 存档空间严重不足，已使用最小导入（部分历史数据丢失）�');
                            } catch (minimalError) {
                                // Final fallback: clear old saves and retry
                                console.warn('[Import] Minimal failed, clearing old saves...');
                                try {
                                    localStorage.removeItem(AUTOSAVE_KEY);
                                    const minimalPayload = buildMinimalAutoSavePayload(normalized);
                                    await persistImportedSave(minimalPayload, targetKey);
                                    addLogEntry('⚠️ 已清理自动存档以腾出空间，导入成功�');
                                } catch (finalError) {
                                    throw new Error('存储空间已满，无法导入存档。请在浏览器设置中清理网站数据或删除现有存档后重试�');
                                }
                            }
                        } else {
                            throw compactError;
                        }
                    }
                } else {
                    throw saveError;
                }
            }

            applyLoadedGameState(normalized);
            addLogEntry('📥 已从备份文件导入存档�');
            return true;
        } catch (error) {
            console.error('Import save failed:', error);
            addLogEntry(`❌ 导入存档失败：${error.message}`);
            throw error;
        }
    };

    // 从文�?剪贴板导入存�?
    const importSaveFromText = async (textInput = null) => {
        try {
            let jsonString = textInput;

            // 如果没有传入文本，尝试从剪贴板读取或弹窗让用户粘�?
            if (!jsonString) {
                // 方案1：尝试从剪贴板读�?
                if (navigator.clipboard && navigator.clipboard.readText) {
                    try {
                        jsonString = await navigator.clipboard.readText();
                        if (jsonString && jsonString.trim()) {
                            console.log('[Import] Read from clipboard, length:', jsonString.length);
                        }
                    } catch (clipboardError) {
                        console.warn('[Import] Clipboard read failed:', clipboardError);
                    }
                }

                // 方案2：如果剪贴板读取失败或为空，弹窗让用户粘�?
                if (!jsonString || !jsonString.trim()) {
                    jsonString = window.prompt(
                        '请粘贴存档数据：\n（长按输入框，选择粘贴�',
                        ''
                    );
                    if (jsonString === null) {
                        addLogEntry('ℹ️ 已取消导入�');
                        return false;
                    }
                }
            }

            if (!jsonString || !jsonString.trim()) {
                throw new Error('存档数据为空');
            }

            // 解析 JSON
            const parsed = JSON.parse(jsonString.trim());
            const processed = parsed && parsed.obfuscated && parsed.data
                ? decodeSavePayload(parsed.data)
                : parsed;

            const normalized = {
                ...processed,
                saveFormatVersion: processed.saveFormatVersion || parsed.format || SAVE_FORMAT_VERSION,
                saveSource: 'text-import',
                updatedAt: processed.updatedAt || parsed.updatedAt || Date.now(),
                lastAutoSaveTime: processed.lastAutoSaveTime || lastAutoSaveTime || Date.now(),
            };

            // Helper function to check quota error
            const isQuotaExceeded = (err) => err?.name === 'QuotaExceededError'
                || `${err?.message || ''}`.toLowerCase().includes('quota');

            // Try to save, with fallback compression for quota issues
            const targetKey = `${SAVE_SLOT_PREFIX}0`;
            try {
                await persistImportedSave(normalized, targetKey);
            } catch (saveError) {
                if (isQuotaExceeded(saveError)) {
                    // First fallback: aggressive compact
                    console.warn('[Import] Quota exceeded, trying aggressive compact...');
                    try {
                        const compactedPayload = compactSavePayload(normalized, { aggressive: true });
                        await persistImportedSave(compactedPayload, targetKey);
                        addLogEntry('⚠️ 存档空间不足，已使用精简导入�');
                    } catch (compactError) {
                        if (isQuotaExceeded(compactError)) {
                            // Second fallback: minimal payload
                            console.warn('[Import] Compact failed, trying minimal payload...');
                            try {
                                const minimalPayload = buildMinimalAutoSavePayload(normalized);
                                await persistImportedSave(minimalPayload, targetKey);
                                addLogEntry('⚠️ 存档空间严重不足，已使用最小导入（部分历史数据丢失）�');
                            } catch (minimalError) {
                                // Final fallback: clear old saves and retry
                                console.warn('[Import] Minimal failed, clearing old saves...');
                                try {
                                    localStorage.removeItem(AUTOSAVE_KEY);
                                    const minimalPayload = buildMinimalAutoSavePayload(normalized);
                                    await persistImportedSave(minimalPayload, targetKey);
                                    addLogEntry('⚠️ 已清理自动存档以腾出空间，导入成功�');
                                } catch (finalError) {
                                    throw new Error('存储空间已满，无法导入存档。请在浏览器设置中清理网站数据或删除现有存档后重试�');
                                }
                            }
                        } else {
                            throw compactError;
                        }
                    }
                } else {
                    throw saveError;
                }
            }

            applyLoadedGameState(normalized);
            addLogEntry('📥 已从剪贴板导入存档！');
            return true;
        } catch (error) {
            console.error('Import from text failed:', error);
            if (error instanceof SyntaxError) {
                addLogEntry('❌ 导入失败：存档数据格式无效，请确保完整复制。');
            } else {
                addLogEntry(`❌ 导入存档失败：${error.message}`);
            }
            throw error;
        }
    };

    // 开始新游戏（不删除现有存档�?
    const resetGame = (options = null) => {
        if (typeof window === 'undefined') {
            return;
        }
        trackResetGame(daysElapsed);
        const normalized = typeof options === 'string'
            ? { difficulty: options }
            : (options || {});
        // 标记为新游戏模式，启动时不加载任何存�?
        localStorage.setItem('start_new_game', 'true');
        // 如果指定了难度，保存�?localStorage 以便新游戏启动时使用
        if (normalized.difficulty) {
            localStorage.setItem('new_game_difficulty', normalized.difficulty);
        }
        if (normalized.scenarioId) {
            localStorage.setItem('new_game_scenario', normalized.scenarioId);
        }
        // 如果指定了帝国名称，保存�?localStorage 以便新游戏启动时使用
        if (normalized.empireName) {
            localStorage.setItem('new_game_empire_name', normalized.empireName);
        }
        window.location.reload();
    };

    const unlockAchievement = useCallback((achievement) => {
        if (!achievement?.id) return;
        let didUnlock = false;
        const unlockedAt = Date.now();
        setUnlockedAchievements(prev => {
            if (prev.some(item => item.id === achievement.id)) return prev;
            didUnlock = true;
            const next = [...prev, { id: achievement.id, unlockedAt }];
            if (typeof window !== 'undefined') {
                try {
                    localStorage.setItem(ACHIEVEMENT_STORAGE_KEY, JSON.stringify(next));
                } catch (error) {
                    console.warn('Failed to save achievements:', error);
                }
            }
            return next;
        });
        // [FIX] 将通知 setState 移到 updater 外面，避免嵌套 setState 导致渲染风暴
        // 使用 queueMicrotask 确保在当前批量更新完成后再追加通知
        queueMicrotask(() => {
            if (!didUnlock) return;
            setAchievementNotifications(list => [
                ...list,
                {
                    id: `${achievement.id}-${unlockedAt}`,
                    name: achievement.name,
                    description: achievement.description,
                    icon: achievement.icon,
                },
            ]);
        });
    }, []);

    const incrementAchievementProgress = useCallback((key, amount = 1) => {
        if (!key) return;
        setAchievementProgress(prev => {
            const current = prev?.[key] || 0;
            const nextValue = current + amount;
            if (nextValue === current) return prev;
            const next = { ...(prev || {}), [key]: nextValue };
            if (typeof window !== 'undefined') {
                try {
                    localStorage.setItem(ACHIEVEMENT_PROGRESS_KEY, JSON.stringify(next));
                } catch (error) {
                    console.warn('Failed to save achievement progress:', error);
                }
            }
            return next;
        });
    }, []);

    const dismissAchievementNotification = useCallback((notificationId) => {
        setAchievementNotifications(prev => prev.filter(item => item.id !== notificationId));
    }, []);

    const hasAutoSave = () => {
        if (typeof window === 'undefined') return false;
        return !!localStorage.getItem(AUTOSAVE_KEY);
    };

    // 返回所有状态和更新函数
    return {
        // 资源
        resources,
        setResources,
        treasuryChangeLog,
        market,
        setMarket,

        // 人口
        population,
        setPopulation,
        popStructure,
        setPopStructure,
        maxPop,
        setMaxPop,
        maxPopBonus,
        setMaxPopBonus,
        birthAccumulator,
        setBirthAccumulator,

        // 建筑与科技
        buildings,
        setBuildings,
        buildingUpgrades,
        setBuildingUpgrades,
        techsUnlocked,
        setTechsUnlocked,
        epoch,
        setEpoch,

        // 理念系统
        ideologyScore,
        setIdeologyScore,
        ideologyScoreSpent,
        setIdeologyScoreSpent,
        ideologyCollection,
        setIdeologyCollection,
        equippedIdeologies,
        setEquippedIdeologies,
        ideologySlotCount,
        setIdeologySlotCount,
        ideologyCooldowns,
        setIdeologyCooldowns,
        ideologyMilestones,
        setIdeologyMilestones,
        pendingIdeologyEmergence,
        setPendingIdeologyEmergence,
        ideologyEmergenceRarityBonus,
        setIdeologyEmergenceRarityBonus,
        lastEmergenceWasSkipped,
        setLastEmergenceWasSkipped,

        daysElapsed,
        setDaysElapsed,

        // 游戏控制
        activeTab,
        setActiveTab,
        gameSpeed,
        setGameSpeed,
        isPaused,
        setIsPaused,
        pausedBeforeEvent,
        setPausedBeforeEvent,
        autoSaveInterval,
        setAutoSaveInterval,
        isAutoSaveEnabled,
        setIsAutoSaveEnabled,
        lastAutoSaveTime,
        setLastAutoSaveTime,
        isSaving,
        difficulty,
        setDifficulty,

        // 政令与外�?
        nations,
        setNations,
        diplomaticReputation,
        setDiplomaticReputation,
        selectedTarget,
        setSelectedTarget,

        // 名流系统 (新增)
        officials,
        setOfficials,
        officialsSimCursor,
        setOfficialsSimCursor,
        officialCandidates,
        setOfficialCandidates,
        lastSelectionDay,
        setLastSelectionDay,
        officialCapacity,
        setOfficialCapacity,
        ministerAssignments,
        setMinisterAssignments,
        ministerAutoExpansion,
        setMinisterAutoExpansion,
        lastMinisterExpansionDay,
        setLastMinisterExpansionDay,
        // 班底协同系统
        decrees,
        setDecrees,
        activeDecrees,
        setActiveDecrees,
        decreeCooldowns,
        setDecreCooldowns,
        // Alias with correct spelling for callers
        setDecreeCooldowns,
        quotaTargets,
        setQuotaTargets,
        expansionSettings,
        setExpansionSettings,
        priceControls,
        setPriceControls,

        // 社会阶层
        classApproval,
        setClassApproval,
        approvalBreakdown,
        setApprovalBreakdown,
        classInfluence,
        setClassInfluence,
        classWealth,
        setClassWealth,
        classWealthDelta,
        setClassWealthDelta,
        classIncome,
        setClassIncome,
        classExpense,
        setClassExpense,
        classFinancialData,
        setClassFinancialData,
        buildingFinancialData,
        setBuildingFinancialData,
        stateBuildingSilverOutput,
        setStateBuildingSilverOutput,
        classWealthHistory,
        setClassWealthHistory,
        classNeedsHistory,
        setClassNeedsHistory,
        totalInfluence,
        setTotalInfluence,
        totalWealth,
        setTotalWealth,
        activeBuffs,
        setActiveBuffs,
        activeDebuffs,
        setActiveDebuffs,
        classInfluenceShift,
        setClassInfluenceShift,
        stability,
        setStability,
        stratumDetailView,
        setStratumDetailView,
        resourceDetailView,
        setResourceDetailView,
        classShortages,
        setClassShortages,
        classLivingStandard,
        setClassLivingStandard,
        livingStandardStreaks,
        setLivingStandardStreaks,
        migrationCooldowns,
        setMigrationCooldowns,
        taxShock,
        setTaxShock,
        populationDetailView,
        setPopulationDetailView,
        history,
        setHistory,
        
        // 经济指标
        priceHistory,
        setPriceHistory,
        equilibriumPrices,
        setEquilibriumPrices,
        economicIndicators,
        setEconomicIndicators,
        
        eventEffectSettings,
        setEventEffectSettings,
        activeEventEffects,
        setActiveEventEffects,

        // 财政（实际口径）
        fiscalActual,
        setFiscalActual,

        // 军事系统
        army,
        setArmy,
        militaryQueue,
        setMilitaryQueue,
        battleResult,
        setBattleResult,
        battleNotifications,
        setBattleNotifications,
        militaryWageRatio,
        setMilitaryWageRatio,
        autoRecruitEnabled,
        setAutoRecruitEnabled,
        targetArmyComposition,
        setTargetArmyComposition,
        lastBattleTargetId,
        setLastBattleTargetId,
        lastBattleDay,
        setLastBattleDay,
        militaryCorps,
        setMilitaryCorps,
        generals,
        setGenerals,
        activeFronts,
        setActiveFronts,
        activeBattles,
        setActiveBattles,
        pendingRepairs,
        setPendingRepairs,
        corpsReplenishQueue,
        setCorpsReplenishQueue,

        // Annual report system
        festivalModal,
        setFestivalModal,
        annualReportBaseline,
        setAnnualReportBaseline,
        annualReportAccumulator,
        setAnnualReportAccumulator,
        lastFestivalYear,
        setLastFestivalYear,
        annualReportHistory,
        setAnnualReportHistory,

        // 商人交易系统
        merchantState,
        setMerchantState,

        // 贸易统计
        tradeStats,
        setTradeStats,
        diplomacyOrganizations,
        setDiplomacyOrganizations,
        vassalDiplomacyQueue,
        setVassalDiplomacyQueue,
        vassalDiplomacyHistory,
        setVassalDiplomacyHistory,
        overseasInvestments,
        setOverseasInvestments,
        foreignInvestments,
        setForeignInvestments, // [FIX] Expose setter
        foreignInvestmentPolicy,
        setForeignInvestmentPolicy,
        foreignInvestmentPolicyOverrides,
        setForeignInvestmentPolicyOverrides,
        setOverseasBuildings, setOverseasBuildings,

        // 策略行动
        actionCooldowns,
        setActionCooldowns,
        actionUsage,
        setActionUsage,
        promiseTasks,
        setPromiseTasks,

        // 教程系统
        showTutorial,
        setShowTutorial,

        // 事件系统
        currentEvent,
        setCurrentEvent,
        eventHistory,
        setEventHistory,
        unlockedAchievements,
        setUnlockedAchievements,
        achievementNotifications,
        unlockAchievement,
        dismissAchievementNotification,
        achievementProgress,
        incrementAchievementProgress,

        // 和平协议
        playerInstallmentPayment,
        setPlayerInstallmentPayment,

        // 叛乱系统
        rebellionStates,
        setRebellionStates,

        // 联盟
        rulingCoalition,
        setRulingCoalition,
        legitimacy,
        setLegitimacy,

        // Modifiers
        modifiers,
        setModifiers,

        // UI
        logs,
        setLogs,
        clicks,
        setClicks,
        rates,
        setRates,
        taxes,
        setTaxes,
        taxPolicies,
        setTaxPolicies,
        jobFill,
        setJobFill,
        jobsAvailable,
        setJobsAvailable,
        buildingJobsRequired,
        setBuildingJobsRequired,
        saveGame,
        loadGame,
        deleteSave,
        exportSaveToBinary,
        exportSaveToClipboard,
        importSaveFromBinary,
        importSaveFromText,
        hasAutoSave,
        resetGame,
        eventConfirmationEnabled,
        setEventConfirmationEnabled,
        // 国家/帝国名称
        empireName,
        setEmpireName,
        // 财政数据
        fiscalActual,
        setFiscalActual,
        dailyMilitaryExpense,
        setDailyMilitaryExpense,
        // Pending Actions Queue（tick-action 竞争条件修复）
        pendingActionsRef,
    };
};

// ── HMR: force full refresh for core hook changes ──
// Fast Refresh cannot safely preserve 138+ useState hooks; invalidate to trigger full reload.
if (import.meta.hot) {
    import.meta.hot.invalidate();
}

