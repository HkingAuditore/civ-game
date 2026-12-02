/**
 * 名流系统核心逻辑
 * 处理选拔、雇佣、解雇及相关计算
 */
import { generateRandomOfficial, LOYALTY_CONFIG, PROPERTY_POLICY_CONFIG, POLICY_TRANSITION_EFFECTS } from '../../config/officials';
import { BUILDINGS } from '../../config/buildings';
import { isStanceSatisfied, POLITICAL_STANCES } from '../../config/politicalStances';
import { FINANCIAL_STATUS, generateInvestmentProfile } from './officialInvestment';
import {
    calculateCabinetSynergy,
    getCabinetDominance,
    getCabinetEffects,
    getActiveDecreeEffects,
} from './cabinetSynergy';
import {
    MINISTER_ROLES,
    getMinisterStatValue,
    getMinisterProductionBonus,
    getMinisterTradeBonus,
    getMinisterMilitaryBonus,
    getMinisterTrainingSpeedBonus,
    getMinisterDiplomaticBonus,
} from './ministers';
import { EFFECT_CATEGORY, CATEGORY_ORDER } from './effectFormat';

// 选拔冷却时间 (半年 = 180天)
export const OFFICIAL_SELECTION_COOLDOWN = 180;


/**
 * 触发新一轮选拔
 * @param {number} epoch - 当前时代
 * @param {Object} popStructure - 当前人口结构 { stratumKey: population }
 * @param {Object} classInfluence - 当前影响力占比 { stratumKey: influencePercent }
 * @param {Object} market - 当前市场数据（包含 prices 等信息）
 * @param {Object} rates - 当前资源速率（用于估算规模）
 * @param {Array} existingOfficials - 已有名流列表
 * @param {Object|null} polityPreferences - 体制名流偏好 { stratumWeights: {}, statBonuses: {} }
 * @returns {Array} 新生成的候选人列表
 */
export const triggerSelection = (epoch, popStructure = {}, classInfluence = {}, market = null, rates = null, existingOfficials = [], polityPreferences = null) => {
    const candidates = [];
    // 收集已有名流和候选人的名字，避免重名
    const usedNames = new Set(existingOfficials.map(o => o.name).filter(Boolean));
    // 固定生成5名候选人，传入 index 防止同批次 ID 碰撞
    let attempts = 0;
    const maxAttempts = 20; // 最多尝试20次，防止死循环
    while (candidates.length < 5 && attempts < maxAttempts) {
        const candidate = generateRandomOfficial(epoch, popStructure, classInfluence, market, rates, candidates.length, polityPreferences);
        if (!usedNames.has(candidate.name)) {
            usedNames.add(candidate.name);
            candidates.push(candidate);
        }
        attempts++;
    }
    // 如果尝试次数用完仍不足5人，直接补充（允许重名）
    while (candidates.length < 5) {
        candidates.push(generateRandomOfficial(epoch, popStructure, classInfluence, market, rates, candidates.length, polityPreferences));
    }
    return candidates;
};

/**
 * 雇佣名流
 * @param {string} officialId - 候选人ID
 * @param {Array} currentCandidates - 当前候选人列表
 * @param {Array} currentOfficials - 当前在册名流列表
 * @param {number} capacity - 名流容量上限
 * @param {number} currentDay - 当前游戏天数
 * @returns {Object} { success: boolean, newOfficials: Array, newCandidates: Array, error: string }
 */
export const hireOfficial = (officialId, currentCandidates, currentOfficials, capacity, currentDay) => {
    if (currentOfficials.length >= capacity) {
        return { success: false, error: "请不到更多名流了" };
    }

    const candidateIndex = currentCandidates.findIndex(c => c.id === officialId);
    if (candidateIndex === -1) {
        return { success: false, error: "未找到该候选人" };
    }

    // [BUG FIX] 防止同一名流被重复雇佣（UI 快速连点时 setOfficials 异步更新可能导致重入）
    const alreadyHired = currentOfficials.some(o => o.id === officialId);
    if (alreadyHired) {
        return { success: false, error: "这位名流已在册" };
    }

    const candidate = currentCandidates[candidateIndex];

    // 从候选列表移除
    const newCandidates = [...currentCandidates];
    newCandidates.splice(candidateIndex, 1);

    // 添加到在任列表，并记录入职时间和初始财富
    const OFFICIAL_STARTING_WEALTH = 400;

    // 计算初始忠诚度：基础随机值 + 薪水加成 + 低影响力加成
    const baseLoyalty = LOYALTY_CONFIG.INITIAL_MIN +
        Math.random() * (LOYALTY_CONFIG.INITIAL_MAX - LOYALTY_CONFIG.INITIAL_MIN);
    // 薪水越高越忠诚（最多+10）
    const salaryBonus = Math.min(10, (candidate.salary || 0) / 5);
    // 注：阶层影响力加成需在实际游戏状态中计算，这里先用基础值
    const initialLoyalty = Math.min(LOYALTY_CONFIG.MAX, Math.round(baseLoyalty + salaryBonus));

    const newOfficial = {
        ...candidate,
        hireDate: currentDay,
        wealth: OFFICIAL_STARTING_WEALTH,  // 名流个人存款
        lastDayExpense: 0,                  // 上日支出（用于显示）
        financialSatisfaction: 'satisfied',
        baseSalary: candidate.salary,
        investmentProfile: generateInvestmentProfile(candidate.sourceStratum, candidate.politicalStance, currentDay),
        _propertySummary: { byBuilding: {}, byBuildingLevel: {}, totalCount: 0 },
        lastDayPropertyIncome: 0,
        // 忠诚度系统
        loyalty: initialLoyalty,
        lowLoyaltyDays: 0,
    };
    const newOfficials = [...currentOfficials, newOfficial];

    return { success: true, newOfficials, newCandidates };
};

/**
 * 请退名流
 * @param {string} officialId - 名流ID
 * @param {Array} currentOfficials - 当前在册名流列表
 * @returns {Array} 新的在册名流列表
 */
export const fireOfficial = (officialId, currentOfficials) => {
    // [FIX] 添加安全检查：确保只删除有有效ID的目标名流
    if (!officialId) {
        console.error('[FIRE BUG] Attempting to fire official with no ID');
        return currentOfficials;
    }
    return currentOfficials.filter(o => o && o.id && o.id !== officialId);
};

/**
 * 计算每日总俸禄
 * @param {Array} officials - 在册名流列表
 * @returns {number} 总日薪
 */
export const calculateTotalDailySalary = (officials) => {
    if (!officials || !Array.isArray(officials)) return 0;
    return officials.reduce((sum, off) => sum + (off.salary || 0), 0);
};

/**
 * 检查选拔是否冷却完毕
 * @param {number} lastDay - 上次选拔天数
 * @param {number} currentDay - 当前天数
 * @returns {boolean}
 */
export const isSelectionAvailable = (lastDay, currentDay) => {
    return (currentDay - lastDay) >= OFFICIAL_SELECTION_COOLDOWN;
};

// 时代对名流容量的加成
const EPOCH_OFFICIAL_BONUS = {
    0: 0,   // 石器时代：基础容量
    1: 3,   // 青铜时代：+3
    2: 6,   // 铁器时代：+6
    3: 9,   // 古典时代：+9
    4: 12,  // 中世纪：+12
    5: 15,  // 文艺复兴：+15
    6: 18,  // 工业时代：+18
    7: 21,  // 信息时代：+21
    8: 24,  // 电气时代：+24
    9: 27,  // 原子时代：+27
};

// 科技对名流容量的加成
const TECH_OFFICIAL_BONUS = {
    'early_administration': 2,  // 早期行政
    'bureaucracy': 3,           // 官僚制度
    'civil_service': 3,         // 文官制度
    'administrative_reform': 4, // 行政改革
    'centralization': 2,        // 中央集权
};

/**
 * 计算有效名流容量
 * @param {number} epoch - 当前时代
 * @param {Object} polityEffects - 当前格局效果
 * @param {Array} techsUnlocked - 已解锁科技列表
 * @param {number} ideologyBonus - 理念加成（来自装备的理念规则）
 * @returns {number} 有效名流容量
 */
export const calculateOfficialCapacity = (epoch = 0, polityEffects = {}, techsUnlocked = [], ideologyBonus = 0) => {
    // 基础容量
    const baseCapacity = 2;

    // 时代加成（每个时代递增3，确保升级时代后名流上限不下降）
    const epochBonus = EPOCH_OFFICIAL_BONUS[epoch] ?? (epoch * 3);

    // 体制加成
    const polityBonus = polityEffects.officialCapacity || 0;

    // 科技加成
    let techBonus = 0;
    techsUnlocked.forEach(techId => {
        if (TECH_OFFICIAL_BONUS[techId]) {
            techBonus += TECH_OFFICIAL_BONUS[techId];
        }
    });

    // 理念加成
    const ideoBonus = Math.floor(ideologyBonus || 0);

    return Math.max(1, baseCapacity + epochBonus + polityBonus + techBonus + ideoBonus);
};

/**
 * 聚合所有名流的效果
 * @param {Array} officials - 在册名流列表
 * @param {boolean} isPaid - 是否支付了全额薪水（否则效果减半）
 * @returns {Object} 聚合后的效果对象，格式兼容 applyEffects
 */
export const getAggregatedOfficialEffects = (officials, isPaid) => {
    const aggregated = {
        // 生产类
        buildings: {},
        buildingProductionMod: {},
        wartimeProduction: 0,

        // 经济类
        tradeBonus: 0,
        taxEfficiency: 0,
        buildingCostMod: 0,
        taxBonus: 0, // [MIGRATED] 原 incomePercentBonus → taxBonus
        passiveGains: {},
        passivePercentGains: {},
        corruption: 0,

        // 需求/资源类
        decreeStratumDemandMod: {},
        decreeResourceDemandMod: {},
        resourceSupplyMod: {},
        resourceWaste: {},
        needsReduction: 0,

        // 生产成本修正（建筑原料消耗修正）
        productionInputCost: {}, // { buildingId: modifier } 正值=增加消耗, 负值=减少消耗

        // 人口/发展类
        extraMaxPop: 0,
        populationGrowth: 0,
        researchSpeed: 0,

        // 政治类
        approval: {},
        coalitionApproval: 0,
        legitimacyBonus: 0,
        organizationDecay: 0,
        factionConflict: 0,
        stability: 0,

        // 军事类
        militaryBonus: 0,
        militaryUpkeep: 0,

        // 外交类
        diplomaticBonus: 0,
        diplomaticCooldown: 0,
        diplomaticIncident: 0,
    };

    if (!officials || !Array.isArray(officials)) return aggregated;

    const multiplier = isPaid ? 1 : 0.5;

    const applySingleEffect = (eff, effectMultiplier = multiplier) => {
        if (!eff || !eff.type || typeof eff.value !== 'number') return;
        const val = eff.value * effectMultiplier;

        switch (eff.type) {
            // 生产类
            case 'buildings':
                if (eff.target) {
                    aggregated.buildings[eff.target] = (aggregated.buildings[eff.target] || 0) + val;
                }
                break;
            case 'buildingProductionMod':
            case 'categories':
                if (eff.target) {
                    aggregated.buildingProductionMod[eff.target] = (aggregated.buildingProductionMod[eff.target] || 0) + val;
                }
                break;
            case 'wartimeProduction':
                aggregated.wartimeProduction += val;
                break;

            // 经济类
            case 'tradeBonus':
                aggregated.tradeBonus += val;
                break;
            case 'taxEfficiency':
                aggregated.taxEfficiency += val;
                break;
            case 'buildingCostMod':
                aggregated.buildingCostMod += val;
                break;
            case 'taxIncome':
                aggregated.taxBonus += val;
                break;
            case 'passive':
                if (eff.target) {
                    aggregated.passiveGains[eff.target] = (aggregated.passiveGains[eff.target] || 0) + val;
                }
                break;
            case 'passivePercent':
                if (eff.target) {
                    aggregated.passivePercentGains[eff.target] = (aggregated.passivePercentGains[eff.target] || 0) + val;
                }
                break;
            case 'corruption':
                aggregated.corruption += val;
                break;

            // 需求/资源类
            case 'stratumDemandMod':
                if (eff.target) {
                    aggregated.decreeStratumDemandMod[eff.target] = (aggregated.decreeStratumDemandMod[eff.target] || 0) + val;
                }
                break;
            case 'resourceDemandMod':
                if (eff.target) {
                    aggregated.decreeResourceDemandMod[eff.target] = (aggregated.decreeResourceDemandMod[eff.target] || 0) + val;
                }
                break;
            case 'resourceSupplyMod':
                if (eff.target) {
                    aggregated.resourceSupplyMod[eff.target] = (aggregated.resourceSupplyMod[eff.target] || 0) + val;
                }
                break;
            case 'resourceWaste':
                if (eff.target) {
                    aggregated.resourceWaste[eff.target] = (aggregated.resourceWaste[eff.target] || 0) + val;
                }
                break;
            case 'needsReduction':
                aggregated.needsReduction += val;
                break;

            // 人口/发展类
            case 'maxPop':
                aggregated.extraMaxPop += val;
                break;
            case 'populationGrowth':
                aggregated.populationGrowth += val;
                break;
            case 'researchSpeed':
                aggregated.researchSpeed += val;
                break;

            // 政治类
            case 'approval':
                if (eff.target) {
                    aggregated.approval[eff.target] = (aggregated.approval[eff.target] || 0) + val;
                }
                break;
            case 'coalitionApproval':
                aggregated.coalitionApproval += val;
                break;
            case 'legitimacyBonus':
                aggregated.legitimacyBonus += val;
                break;
            case 'organizationDecay':
                aggregated.organizationDecay += val;
                break;
            case 'factionConflict':
                aggregated.factionConflict += val;
                break;
            case 'stability':
                aggregated.stability += val;
                break;

            // 军事类
            case 'militaryBonus':
                aggregated.militaryBonus += val;
                break;
            case 'militaryUpkeep':
                aggregated.militaryUpkeep += val;
                break;

            // 外交类
            case 'diplomaticBonus':
                aggregated.diplomaticBonus += val;
                break;
            case 'diplomaticCooldown':
                aggregated.diplomaticCooldown += val;
                break;
            case 'diplomaticIncident':
                aggregated.diplomaticIncident += val;
                break;

            // 生产成本修正
            case 'productionInputCost':
                if (eff.target) {
                    aggregated.productionInputCost[eff.target] = (aggregated.productionInputCost[eff.target] || 0) + val;
                }
                break;

            default:
                break;
        }
    };



    officials.forEach(official => {
        // 跳过无效的 official 条目
        if (!official || typeof official !== 'object') return;
        const financialPenalty = FINANCIAL_STATUS[official.financialSatisfaction] || FINANCIAL_STATUS.satisfied;
        const effectiveMultiplier = multiplier * (financialPenalty.effectMult || 1);

        if (financialPenalty.corruption) {
            aggregated.corruption += financialPenalty.corruption * multiplier;
        }

        // Handle effects - effects 是对象格式 {type: value} 或 {type: {target: value}}
        if (official.effects && typeof official.effects === 'object') {
            Object.entries(official.effects).forEach(([type, valueOrObj]) => {
                if (typeof valueOrObj === 'object' && valueOrObj !== null) {
                    // 嵌套对象：例如 { buildings: { farm: 0.1 } }
                    Object.entries(valueOrObj).forEach(([target, value]) => {
                        applySingleEffect({ type, target, value }, effectiveMultiplier);
                    });
                } else {
                    // 简单数值
                    applySingleEffect({ type, value: valueOrObj }, effectiveMultiplier);
                }
            });
        }
        // Handle drawbacks - 同样的格式
        if (official.drawbacks && typeof official.drawbacks === 'object') {
            Object.entries(official.drawbacks).forEach(([type, valueOrObj]) => {
                if (typeof valueOrObj === 'object' && valueOrObj !== null) {
                    Object.entries(valueOrObj).forEach(([target, value]) => {
                        applySingleEffect({ type, target, value }, effectiveMultiplier);
                    });
                } else {
                    applySingleEffect({ type, value: valueOrObj }, effectiveMultiplier);
                }
            });
        }
    });

    return aggregated;
};

/**
 * 计算单个名流的"绝对影响力"（用于把名流人数少的问题，通过质量/资历放大）
 * 设计目标：
 * - 影响力主要由：出身阶层、个人财富、产业规模、在位时间 决定
 * - 输出是一个"绝对值"，后续会换算成对出身阶层的百分比加成
 */
export const calculateOfficialAbsoluteInfluence = (official, context = {}) => {
    if (!official) return 0;

    const currentDay = context.currentDay ?? 0;
    const polityEffects = context.polityEffects || {};

    const sourceStratum = official.sourceStratum;

    const wealth = Math.max(0, official.wealth || 0);
    const propertySummary = official._propertySummary || { byBuilding: {}, byBuildingLevel: {}, totalCount: 0 };

    // 产业规模：数量与等级共同反映"势力网络"
    const propertyCount = propertySummary.totalCount || 0;
    const propertyLevelSum = Object.values(propertySummary.byBuildingLevel || {}).reduce(
        (sum, levels) => sum + Object.entries(levels || {}).reduce((s, [lvl, cnt]) => s + Number(lvl) * cnt, 0), 0
    );
    // 产值用数量×估算单价（无逐条 purchaseCost，用 totalCount 作为影响因子）
    const propertyValue = propertyCount * 100;

    // 任期：采用对数增长（前期提升明显，后期边际递减），避免无限膨胀
    const daysInOffice = official.hireDate != null ? Math.max(0, currentDay - official.hireDate) : 0;
    const tenureYears = daysInOffice / 365;
    const tenureFactor = 1 + Math.min(2.5, Math.log2(tenureYears + 1) * 0.9); // 最多 ~3.5x

    // 出身阶层基座：
    // 1) 先给一个"阶层固有基座"（让贵族/资本出身天然更有盘根错节的影响力）
    // 2) 再与"该阶层当前影响力"挂钩：阶层越强，培养/供养出的名流天然更能撬动权力
    const stratumBase = {
        // 上层与新兴精英
        capitalist: 260,
        landowner: 240,
        official: 200,
        engineer: 180,
        merchant: 170,

        // 中层
        scribe: 140,
        cleric: 140,
        artisan: 120,
        navigator: 120,

        // 底层（仍然可能通过财富/产业/任期爬升）
        soldier: 110,
        worker: 90,
        miner: 85,
        lumberjack: 80,
        peasant: 75,
        serf: 65,
        unemployed: 60,
    };
    const staticBase = stratumBase[sourceStratum] ?? 100;

    // classInfluence 在 simulation 中的定义是"绝对影响力值"（不是占比），量级通常在几十~几百+
    // 用对数把它压到一个温和区间，避免阶层影响力巨大时把名流绝对值推爆
    const classInfluence = context.classInfluence || {};
    const currentStratumInfluence = Math.max(0, classInfluence[sourceStratum] || 0);
    const dynamicBase = Math.log10(currentStratumInfluence + 1) * 70; // 通常 0~(随影响力增长)

    const base = staticBase + dynamicBase;

    // 财富/产业采用对数，保证数量级增长但不至于爆炸
    const wealthScore = Math.log10(wealth + 1) * 60;               // 0~(随财富增长)
    const propertyCountScore = Math.sqrt(propertyCount) * 55;      // 产业数量带来的"关系网"
    const propertyLevelScore = Math.sqrt(propertyLevelSum) * 45;   // 升级越高越像大庄园/大工厂
    const propertyValueScore = Math.log10(propertyValue + 1) * 40; // 总资产规模

    // 体制官僚容量：容量越高，官僚体系越成熟，单名流可以撬动更大权力
    const officialCapacity = Math.max(0, polityEffects.officialCapacity || 0);
    const bureaucracyFactor = 1 + Math.min(1.2, officialCapacity * 0.05); // 最多2.2x

    // 名流个体天赋（旧字段兼容）：stratumInfluenceBonus 本来是百分比，这里当作"额外权威"折算
    const legacyBonus = Math.max(0, official.stratumInfluenceBonus || 0);
    const legacyScore = legacyBonus * 120; // 0~30(若0.25)，用于保持原有差异

    const absolute = (base + wealthScore + propertyCountScore + propertyLevelScore + propertyValueScore + legacyScore)
        * tenureFactor
        * bureaucracyFactor;

    return Math.max(0, absolute);
};

/**
 * 计算名流对出身阶层的影响力加成（方案A：绝对值加点）
 * @param {Array} officials - 在册名流列表
 * @param {boolean} isPaid - 是否支付了全额薪水（否则效果减半）
 * @returns {Object} 各阶层的影响力加点 { stratumKey: influencePoints }
 */
export const getOfficialInfluencePoints = (officials, isPaid = true, context = {}) => {
    const pointsMap = {};
    const classInfluence = context.classInfluence || {};
    const totalInfluence = context.totalInfluence || 0;

    if (!officials || !Array.isArray(officials)) return pointsMap;

    const payMultiplier = isPaid ? 1 : 0.5;

    // 设计目标：
    // - 名流人数少时也能在后期显著"抬升"其出身阶层影响力
    // - 直接返回"绝对影响力点数"，由 simulation 采用加法叠加
    // - 单名流加点上限，避免极端财富导致离谱
    const MAX_SINGLE_OFFICIAL_POINTS = 20000; // 单人最多 +2万（原25万，大幅下调）

    officials.forEach(official => {
        if (!official || !official.sourceStratum) return;

        const stratum = official.sourceStratum;
        const absoluteInfluence = calculateOfficialAbsoluteInfluence(official, context);

        // 轻微"班底份额"修正：大班底官僚体系更容易把名流力量制度化
        const baseStratumInfluence = Math.max(0, classInfluence[stratum] || 0);
        const factionShare = totalInfluence > 0 ? (baseStratumInfluence / totalInfluence) : 0;
        const factionMultiplier = 1 + Math.min(0.35, factionShare * 0.7); // 上限+35%

        // 缩放：把 absoluteInfluence 映射到"可见的后期加点"区间
        // absoluteInfluence 基于 log(财富)，通常在 500-1500 之间
        // SCALE = 10 -> 单人贡献约 5000 - 15000 点影响力
        // 相当于 1 个名流 = 1万 - 3万 平民的影响力
        const SCALE = 10;
        let points = absoluteInfluence * SCALE * factionMultiplier;

        // 上限 + 付薪惩罚
        points = Math.min(MAX_SINGLE_OFFICIAL_POINTS, points) * payMultiplier;

        if (points <= 0) return;
        
        // 名流影响力加成：
        // 1. 给出身阶层加 100% 的影响力点数
        pointsMap[stratum] = (pointsMap[stratum] || 0) + points;

        // 2. 同时给名流阶层加 25% 的影响力点数（基于名流自身的影响力）
        // 如果出身本身就是 official，则不重复加（上面已经加过了）
        if (stratum !== 'official') {
            pointsMap['official'] = (pointsMap['official'] || 0) + points * 0.25;
        }
    });

    return pointsMap;
};

/**
 * 旧接口：返回"百分比加成"。
 * 为了兼容可能的UI/旧逻辑保留，但 simulation 已切换到方案A。
 */
export const getOfficialInfluenceBonus = (officials, isPaid = true, context = {}) => {
    const bonuses = {};
    const classInfluence = context.classInfluence || {};
    const totalInfluence = context.totalInfluence || 0;

    if (!officials || !Array.isArray(officials)) return bonuses;

    const payMultiplier = isPaid ? 1 : 0.5;

    const MAX_SINGLE_OFFICIAL_BONUS = 2.5; // 单人最多 +250%

    officials.forEach(official => {
        if (!official || !official.sourceStratum) return;

        const stratum = official.sourceStratum;
        const baseStratumInfluence = Math.max(1, classInfluence[stratum] || 0);

        const absoluteInfluence = calculateOfficialAbsoluteInfluence(official, context);

        const SCALE = 0.55;
        let bonus = (absoluteInfluence / baseStratumInfluence) * SCALE;

        const factionShare = totalInfluence > 0 ? (baseStratumInfluence / totalInfluence) : 0;
        const factionMultiplier = 1 + Math.min(0.6, factionShare * 1.2);
        bonus *= factionMultiplier;

        bonus = Math.min(MAX_SINGLE_OFFICIAL_BONUS, bonus) * payMultiplier;

        if (bonus <= 0) return;
        bonuses[stratum] = (bonuses[stratum] || 0) + bonus;
    });

    return bonuses;
};

// ========== 做事主张效果聚合 ==========

/**
 * 聚合所有名流的做事主张效果
 * @param {Array} officials - 在册名流列表
 * @param {Object} gameState - 当前游戏状态（用于检查条件）
 * @returns {Object} { aggregatedEffects, satisfiedCount, unsatisfiedCount }
 */
export const getAggregatedStanceEffects = (officials, gameState) => {
    const aggregated = {
        // 稳定度/权威
        stability: 0,
        legitimacyBonus: 0,

        // 生产类
        gatherBonus: 0,
        industryBonus: 0,
        tradeBonus: 0,
        researchSpeed: 0,
        cultureBonus: 0,

        // 经济类
        taxEfficiency: 0,
        taxBonus: 0, // [MIGRATED] 原 incomePercentBonus → taxBonus
        buildingCostMod: 0,
        needsReduction: 0,

        // 生产成本修正
        productionInputCost: {}, // { buildingId: modifier }

        // 人口
        populationGrowth: 0,

        // 军事
        militaryBonus: 0,

        // 组织度
        organizationDecay: 0,

        // 满意度
        approval: {}, // { stratum: value }

        // 外交
        diplomaticBonus: 0,
    };

    let satisfiedCount = 0;
    let unsatisfiedCount = 0;

    if (!officials || !Array.isArray(officials)) {
        return { aggregatedEffects: aggregated, satisfiedCount, unsatisfiedCount };
    }

    const applyEffects = (effects) => {
        if (!effects || typeof effects !== 'object') return;

        Object.entries(effects).forEach(([type, valueOrObj]) => {
            if (typeof valueOrObj === 'object' && valueOrObj !== null) {
                // 嵌套对象（如 approval: { peasant: 10 } 或 productionInputCost: { sawmill: -0.1 }）
                if (type === 'approval') {
                    Object.entries(valueOrObj).forEach(([stratum, value]) => {
                        if (typeof value === 'number') {
                            aggregated.approval[stratum] = (aggregated.approval[stratum] || 0) + value;
                        }
                    });
                } else if (type === 'productionInputCost') {
                    Object.entries(valueOrObj).forEach(([buildingId, value]) => {
                        if (typeof value === 'number') {
                            aggregated.productionInputCost[buildingId] = (aggregated.productionInputCost[buildingId] || 0) + value;
                        }
                    });
                }
            } else if (typeof valueOrObj === 'number') {
                // 简单数值
                if (aggregated.hasOwnProperty(type)) {
                    aggregated[type] += valueOrObj;
                }
            }
        });
    };

    officials.forEach(official => {
        if (!official) return;

        // 检查该名流的做事主张条件是否满足
        // [FIX] 与名流卡片/详情页统一口径：优先采用模拟端每帧缓存的生效值
        // （official.isStanceSatisfied），缺失时再用传入的 gameState 实时计算。
        // 避免汇总面板"满足X/未满足Y"统计与卡片显示不一致。
        const conditionParams = official.stanceConditionParams;
        const satisfied = typeof official.isStanceSatisfied === 'boolean'
            ? official.isStanceSatisfied
            : isStanceSatisfied(official.politicalStance, gameState, conditionParams);

        if (satisfied) {
            satisfiedCount++;
            // 应用该名流独特的满足效果
            applyEffects(official.stanceActiveEffects);
        } else {
            unsatisfiedCount++;
            // 应用该名流独特的不满足惩罚
            applyEffects(official.stanceUnsatisfiedPenalty);
        }
    });

    return { aggregatedEffects: aggregated, satisfiedCount, unsatisfiedCount };
};

// ========== 威望系统 ==========

/**
 * 效果权重映射 (用于威望计算)
 */
const EFFECT_WEIGHTS = {
    buildings: 15,
    militaryBonus: 12,
    tradeBonus: 10,
    taxEfficiency: 10,
    researchSpeed: 10,
    stability: 8,
    approval: 0.5,
    industryBonus: 10,
    gatherBonus: 8,
    taxBonus: 10, // [MIGRATED] 原 incomePercentBonus
    legitimacyBonus: 8,
    default: 8,
};

/**
 * 计算名流威望值
 * 威望 = 能力分 + 财富分 + 任期分，受阶层出身修正
 * @param {Object} official - 名流对象
 * @param {number} currentDay - 当前游戏天数
 * @returns {number} 威望值 (0-100+)
 */
export const calculatePrestige = (official, currentDay = 0) => {
    if (!official) return 0;

    // 1. 能力分 = Σ|效果数值| × 权重，上限40
    let abilityScore = 0;
    if (official.effects) {
        Object.entries(official.effects).forEach(([type, valueOrObj]) => {
            const weight = EFFECT_WEIGHTS[type] || EFFECT_WEIGHTS.default;
            if (typeof valueOrObj === 'object' && valueOrObj !== null) {
                Object.values(valueOrObj).forEach(v => {
                    abilityScore += Math.abs(v) * weight;
                });
            } else if (typeof valueOrObj === 'number') {
                abilityScore += Math.abs(valueOrObj) * weight;
            }
        });
    }
    abilityScore = Math.min(40, abilityScore);

    // 2. 财富分 = log10(wealth + 1) × 5，上限30
    const wealthScore = Math.min(30, Math.log10((official.wealth || 0) + 1) * 5);

    // 3. 任期分 = min(任职年数, 10) × 2，上限20
    const daysInOffice = official.hireDate ? (currentDay - official.hireDate) : 0;
    const yearsInOffice = Math.max(0, daysInOffice / 365);
    const tenureScore = Math.min(20, yearsInOffice * 2);

    // 4. 阶层修正
    const stratumModifiers = {
        landowner: 1.10, official: 1.05,
        merchant: 1.0, capitalist: 1.0, navigator: 1.0,
        scribe: 1.0, cleric: 1.0, engineer: 1.0, artisan: 1.0,
        peasant: 0.95, worker: 0.95, serf: 0.90, miner: 0.95,
        soldier: 1.0,
    };
    const stratumMod = stratumModifiers[official.sourceStratum] || 1.0;

    // 最终威望
    const prestige = (abilityScore + wealthScore + tenureScore) * stratumMod;
    return Math.round(prestige * 10) / 10;
};

/**
 * 获取威望等级
 * @param {number} prestige - 威望值
 * @returns {Object} { level, name, color }
 */
export const getPrestigeLevel = (prestige) => {
    if (prestige >= 80) return { level: 'legendary', name: '一代权臣', color: 'text-yellow-400' };
    if (prestige >= 50) return { level: 'renowned', name: '德高望重', color: 'text-purple-400' };
    if (prestige >= 25) return { level: 'notable', name: '小有名气', color: 'text-blue-400' };
    return { level: 'obscure', name: '无名小卒', color: 'text-gray-400' };
};

// ========== 名流处置系统 ==========

/**
 * 处置类型定义
 */
export const DISPOSAL_TYPES = {
    fire: {
        id: 'fire',
        name: '解雇',
        icon: 'UserMinus',
        color: 'text-gray-400',
        wealthSeized: 0,
        approvalPenaltyMultiplier: 0,
        stabilityPenalty: 0,
        organizationBonus: 0,
        confirmText: '确定解雇此名流？无法获取其财产，其名下产业将全部倒闭。',
        logTemplate: '解雇了 {name}，其自行离去。',
    },
    exile: {
        id: 'exile',
        name: '流放',
        icon: 'LogOut',
        color: 'text-orange-400',
        wealthSeized: 0.5,
        approvalPenaltyMultiplier: 0.5,
        stabilityPenalty: 0.02,
        organizationBonus: 10,
        confirmText: '流放此名流？将没收其一半财产，其名下产业将全部倒闭，其出身阶层会产生不满。',
        logTemplate: '流放了 {name} ({prestigeLevel})，没收财产 {seized} 银。{stratum}阶层好感度 {penalty}。',
    },
    execute: {
        id: 'execute',
        name: '处死',
        icon: 'Skull',
        color: 'text-red-500',
        wealthSeized: 1.0,
        approvalPenaltyMultiplier: 1.0,
        stabilityPenalty: 0.05,
        organizationBonus: 25,
        confirmText: '处死此名流？将抄没全部家产，其名下产业将转交给原始业主阶层，但可能引发严重政治后果。',
        logTemplate: '处死了 {name} ({prestigeLevel})，抄家获得 {seized} 银。{stratum}阶层好感度 {penalty}，稳定度 {stabilityChange}。',
    },
};

/**
 * 计算处置后果
 * @param {Object} official - 名流对象
 * @param {string} disposalType - 处置类型 ('fire' | 'exile' | 'execute')
 * @param {number} currentDay - 当前游戏天数
 * @returns {Object} 处置后果详情
 */
export const getDisposalConsequences = (official, disposalType, currentDay) => {
    const type = DISPOSAL_TYPES[disposalType];
    if (!type || !official) return null;

    const prestige = calculatePrestige(official, currentDay);
    const { name: prestigeLevel } = getPrestigeLevel(prestige);
    const stratum = official.sourceStratum;

    // 没收财产
    const wealthSeized = Math.floor((official.wealth || 0) * type.wealthSeized);

    // 阶层好感惩罚 = 威望 × 乘数，上限 -50
    const approvalPenalty = Math.min(50, Math.round(prestige * type.approvalPenaltyMultiplier));

    // 组织度增加 = 基础值 × (威望/50)
    const orgBonus = Math.round(type.organizationBonus * (prestige / 50));

    // 格式化日志消息
    const logMessage = type.logTemplate
        .replace('{name}', official.name)
        .replace('{prestigeLevel}', prestigeLevel)
        .replace('{seized}', wealthSeized)
        .replace('{stratum}', stratum)
        .replace('{penalty}', approvalPenalty > 0 ? `-${approvalPenalty}` : '无变化')
        .replace('{stabilityChange}', type.stabilityPenalty > 0 ? `-${(type.stabilityPenalty * 100).toFixed(0)}%` : '无');

    return {
        prestige,
        prestigeLevel,
        stratum,
        wealthSeized,
        approvalPenalty,
        stabilityPenalty: type.stabilityPenalty,
        organizationBonus: orgBonus,
        logMessage,
    };
};

/**
 * 执行名流处置
 * @param {string} officialId - 名流ID
 * @param {string} disposalType - 处置类型
 * @param {Array} currentOfficials - 当前名流列表
 * @param {number} currentDay - 当前游戏天数
 * @returns {Object} { success, newOfficials, wealthGained, effects, logMessage }
 */
export const disposeOfficial = (officialId, disposalType, currentOfficials, currentDay) => {
    const official = currentOfficials.find(o => o.id === officialId);
    if (!official) {
        return { success: false, error: '没找到这位名流' };
    }

    const consequences = getDisposalConsequences(official, disposalType, currentDay);
    if (!consequences) {
        return { success: false, error: '无效的处置类型' };
    }

    // [FIX] 添加安全检查：确保只删除有有效ID的目标名流
    const targetId = official.id;
    if (!targetId) {
        console.error('[DISPOSE BUG] Official has no ID:', official);
        return { success: false, error: '名流ID无效' };
    }
    const newOfficials = currentOfficials.filter(o => o && o.id && o.id !== targetId);

    const propertySummary = official._propertySummary || { byBuilding: {}, byBuildingLevel: {}, totalCount: 0 };
    const propertyCount = propertySummary.totalCount || 0;

    // 处死：产业转交给原始业主阶层；解雇/流放：产业倒闭（消失）
    const propertyOutcome = disposalType === 'execute' ? 'transfer' : 'collapse';

    // 简并后从 summary 构建转交列表（无逐条数据，按建筑类型聚合转交）
    const propertyTransfers = propertyOutcome === 'transfer'
        ? Object.entries(propertySummary.byBuilding || {}).map(([buildingId, count]) => {
            const building = BUILDINGS.find(b => b.id === buildingId);
            return {
                buildingId,
                count: count || 0,
                targetStratum: building?.owner || official.sourceStratum,
                // 产值用数量×估算单价
                value: (count || 0) * 100,
            };
        })
        : [];

    const propertyTransferTotal = propertyTransfers.reduce((sum, item) => sum + (item.value || 0), 0);

    // ========== 处置时变乱判定 ==========
    const disposalPenalty = LOYALTY_CONFIG.DISPOSAL_PENALTY[disposalType];
    let coupTriggered = false;
    let finalLoyalty = official.loyalty ?? 75; // 默认兼容旧存档

    if (disposalPenalty) {
        // 应用忠诚度惩罚
        finalLoyalty = Math.max(0, finalLoyalty + disposalPenalty.loyalty);

        // 计算变乱概率
        let coupChance = disposalPenalty.coupChance;

        // 忠诚度≤0时概率翻倍
        if (finalLoyalty <= 0) coupChance *= 2;

        // 检查是否有资本发动变乱
        const propertyValue = propertyCount * 100;
        const wealthScore = (official.wealth || 0) + propertyValue;

        // 必须有一定资本才能发动变乱
        const hasCapital = wealthScore >= LOYALTY_CONFIG.COUP_WEALTH_THRESHOLD * 0.5 ||
            propertyCount >= LOYALTY_CONFIG.COUP_PROPERTY_THRESHOLD - 1;

        if (hasCapital && Math.random() < coupChance) {
            coupTriggered = true;
        }
    }

    return {
        success: true,
        newOfficials,
        wealthGained: consequences.wealthSeized,
        effects: {
            approvalChange: { [consequences.stratum]: -consequences.approvalPenalty },
            stabilityChange: -consequences.stabilityPenalty,
            organizationChange: { [consequences.stratum]: consequences.organizationBonus },
        },
        logMessage: consequences.logMessage,
        propertyOutcome,
        propertyCount,
        propertyTransfer: propertyOutcome === 'transfer' ? {
            transfers: propertyTransfers,
            totalValue: propertyTransferTotal,
        } : null,
        consequences,
        // 变乱相关
        coupTriggered,
        coupData: coupTriggered ? {
            official,
            finalLoyalty,
            wealthScore: (official.wealth || 0) + propertyTransferTotal,
        } : null,
    };
};

// ========== 产业政策切换 ==========

/**
 * 切换单个名流的产业政策
 * @param {string} fromPolicy - 当前政策 ('private' | 'high_salary' | 'state_managed')
 * @param {string} toPolicy - 目标政策
 * @param {Object} official - 目标名流对象
 * @param {number} currentDay - 当前天数
 * @param {string} confiscationMode - 没收模式 ('compensate' | 'force')，仅从私产制切换时有效
 * @returns {Object} { success, updatedOfficial, treasuryChange, effects, logMessages, error }
 */
export const switchPropertyPolicy = (fromPolicy, toPolicy, official, currentDay, confiscationMode = 'compensate') => {
    if (fromPolicy === toPolicy) {
        return { success: false, error: '已经是当前政策' };
    }

    const fromConfig = PROPERTY_POLICY_CONFIG[fromPolicy];
    const toConfig = PROPERTY_POLICY_CONFIG[toPolicy];
    if (!fromConfig || !toConfig) {
        return { success: false, error: '无效的政策类型' };
    }

    // 逐名流冷却检查
    const cooldown = fromConfig.switchCooldown || 90;
    const lastChangeDay = official.lastPolicyChangeDay ?? -999;
    if (currentDay - lastChangeDay < cooldown) {
        const remaining = cooldown - (currentDay - lastChangeDay);
        return { success: false, error: `该名流政策切换冷却中，还需${remaining}天` };
    }

    const transitionKey = `from_${fromPolicy}`;
    const transitionConfig = POLICY_TRANSITION_EFFECTS[transitionKey]?.[`to_${toPolicy}`] || {};

    const logMessages = [];
    let treasuryChange = 0;

    // 计算忠诚度变化（仅影响当事名流）
    let loyaltyChange = transitionConfig.loyaltyPenalty || 0;

    // 普惠/进取额外惩罚
    const stanceInfo = POLITICAL_STANCES[official.politicalStance];
    if (stanceInfo) {
        if (stanceInfo.spectrum === 'right' && transitionConfig.rightLoyaltyExtra) {
            loyaltyChange += transitionConfig.rightLoyaltyExtra;
        }
        if (stanceInfo.spectrum === 'left' && transitionConfig.leftLoyaltyExtra) {
            loyaltyChange += transitionConfig.leftLoyaltyExtra;
        }
    }

    let newWealth = official.wealth || 0;
    let newPropertySummary = official._propertySummary
        ? { byBuilding: { ...(official._propertySummary.byBuilding || {}) }, byBuildingLevel: { ...(official._propertySummary.byBuildingLevel || {}) }, totalCount: official._propertySummary.totalCount || 0 }
        : { byBuilding: {}, byBuildingLevel: {}, totalCount: 0 };
    let newManagedSummary = official._managedSummary
        ? { byBuilding: { ...(official._managedSummary.byBuilding || {}) }, totalCount: official._managedSummary.totalCount || 0 }
        : { byBuilding: {}, totalCount: 0 };

    // 处理存量产业
    if (fromPolicy === 'private' && (newPropertySummary.totalCount || 0) > 0) {
        if (toPolicy === 'high_salary') {
            // 私产制 → 高薪养廉：没收产业
            if (confiscationMode === 'compensate') {
                const compensation = (newPropertySummary.totalCount || 0) * 50;
                newWealth += compensation;
                treasuryChange -= compensation;
                logMessages.push(`补偿${official.name}产业没收费 ${Math.ceil(compensation)} 银`);
            } else {
                loyaltyChange -= 15;
                logMessages.push(`强制没收${official.name}的全部产业`);
            }
            newPropertySummary = { byBuilding: {}, byBuildingLevel: {}, totalCount: 0 };
        } else if (toPolicy === 'state_managed') {
            // 私产制 → 代经营制：产权转为国有，名流改为代管人
            newManagedSummary = {
                byBuilding: { ...newPropertySummary.byBuilding },
                totalCount: newPropertySummary.totalCount,
            };
            newPropertySummary = { byBuilding: {}, byBuildingLevel: {}, totalCount: 0 };
            logMessages.push(`${official.name}的${newManagedSummary.totalCount}处产业转为国有代管`);
        }
    }

    // 从代经营制切换走：清除代管关系
    if (fromPolicy === 'state_managed') {
        // [BUG FIX] 代管建筑是"国有"资产，与该名流的个人产权无关。
        //   - 旧实现：代管→私产 时把 _managedSummary 整个并入 _propertySummary，
        //     把国有建筑直接"洗白"成名流私产；该名流之后一旦变乱，就会把这些
        //     "假私产"（实为国有）一并带走 → 表现为"名流谋反后几乎所有建筑都没了"。
        //   - 正确语义：切换出代经营后，名流只解除"代管职责"，国有建筑实体保留，
        //     归属归类自然回退为"阶层业主"（参见 ownerTypes.buildOwnershipListFromLegacy
        //     的剩余兜底逻辑）。变乱只会带走真正的私产，不会触及曾经代管的建筑。
        const managedReleaseCount = newManagedSummary.totalCount || 0;
        if (managedReleaseCount > 0) {
            logMessages.push(
                toPolicy === 'private'
                    ? `${official.name}解除${managedReleaseCount}处国有建筑的代管，归还本国阶层经营`
                    : `${official.name}解除${managedReleaseCount}处国有建筑的代管`
            );
        }
        newManagedSummary = { byBuilding: {}, totalCount: 0 };
    }

    const newLoyalty = Math.max(0, Math.min(100, (official.loyalty || 75) + loyaltyChange));

    logMessages.unshift(`${official.name}的产业政策从「${fromConfig.name}」切换为「${toConfig.name}」`);

    const updatedOfficial = {
        ...official,
        propertyPolicy: toPolicy,
        lastPolicyChangeDay: currentDay,
        loyalty: newLoyalty,
        wealth: newWealth,
        _propertySummary: newPropertySummary,
        _managedSummary: newManagedSummary,
    };

    return {
        success: true,
        updatedOfficial,
        treasuryChange,
        effects: {},
        logMessages,
    };
};

// ========== 班底协同度 API ==========

/**
 * 获取班底综合状态（协同度 + 主导班底 + 效果）
 * @param {Array} officials - 在册名流列表
 * @param {Object} activeDecrees - 当前生效的临时法令
 * @param {number} capacity - 名流人数上限
 * @param {number} epoch - 当前时代
 * @returns {Object} 班底状态
 */
export const getCabinetStatus = (officials, activeDecrees = {}, capacity = 3, epoch = 0) => {
    // [DEBUG] 追踪传入参数
    // console.log('[GET_CABINET_STATUS] Called with:', {
    //     officialCount: officials?.length || 0,
    //     capacity,
    //     epoch,
    //     minRequired: Math.ceil(capacity * 0.5),
    //     meetsCapacityRequirement: (officials?.length || 0) >= Math.ceil(capacity * 0.5),
    // });

    const synergy = calculateCabinetSynergy(officials);
    const dominance = getCabinetDominance(officials, capacity, epoch);
    const effects = getCabinetEffects(officials, capacity, epoch);
    const decreeEffects = getActiveDecreeEffects(activeDecrees);

    // [DEBUG] 输出结果
    // console.log('[GET_CABINET_STATUS] Result:', {
    //     dominance,
    //     synergy: synergy.synergy,
    //     level: synergy.level,
    // });

    return {
        synergy: synergy.synergy,
        level: synergy.level,
        distribution: synergy.distribution,
        dominance,
        effects,
        decreeEffects,
    };
};

// 重新导出 cabinetSynergy 中的函数，方便其他模块使用
export {
    calculateCabinetSynergy,
    getCabinetDominance,
    getCabinetEffects,
    getActiveDecreeEffects,
} from './cabinetSynergy';

// ========== 全部名流加成统一聚合（汇总面板用）==========

// 主事经济职位 -> 类别产出 target（用于把主事产出加成归一到 categories 条目）
const MINISTER_ROLE_TO_CATEGORY = {
    agriculture: 'gather',
    industry: 'industry',
    commerce: 'commerce',
    civic: 'civic',
};

/**
 * 计算主事委派加成，归一化为与 effects 同构的条目列表
 * @param {Object} ministerAssignments - { role: officialId }
 * @param {Array} officials - 在册名流（用于查属性）
 * @returns {Array<{type,target,value}>}
 */
const getMinisterBonusEntries = (ministerAssignments = {}, officials = []) => {
    const entries = [];
    if (!ministerAssignments || typeof ministerAssignments !== 'object') return entries;
    const roster = new Map();
    (officials || []).forEach(o => { if (o?.id) roster.set(o.id, o); });

    MINISTER_ROLES.forEach(role => {
        const officialId = ministerAssignments[role];
        if (!officialId) return;
        const official = roster.get(officialId);
        if (!official) return;
        const statValue = getMinisterStatValue(official, role);

        if (MINISTER_ROLE_TO_CATEGORY[role]) {
            const prod = getMinisterProductionBonus(role, statValue);
            if (prod) entries.push({ type: 'categories', target: MINISTER_ROLE_TO_CATEGORY[role], value: prod });
        }
        if (role === 'commerce') {
            const trade = getMinisterTradeBonus(statValue);
            if (trade) entries.push({ type: 'tradeBonus', target: null, value: trade });
        }
        if (role === 'military') {
            const mil = getMinisterMilitaryBonus(statValue);
            if (mil) entries.push({ type: 'militaryBonus', target: null, value: mil });
            const train = getMinisterTrainingSpeedBonus(statValue);
            if (train) entries.push({ type: 'trainingSpeed', target: null, value: train });
        }
        if (role === 'diplomacy') {
            const dipl = getMinisterDiplomaticBonus(statValue);
            if (dipl) entries.push({ type: 'diplomaticBonus', target: null, value: dipl });
        }
    });
    return entries;
};

/**
 * 把聚合后的扁平效果对象展开为 {type,target,value} 条目列表
 * 支持简单数值与嵌套对象（如 buildings:{farm:0.1}）
 */
const flattenEffectObject = (obj) => {
    const entries = [];
    if (!obj || typeof obj !== 'object') return entries;
    Object.entries(obj).forEach(([type, valueOrObj]) => {
        if (valueOrObj && typeof valueOrObj === 'object') {
            Object.entries(valueOrObj).forEach(([target, value]) => {
                if (typeof value === 'number') entries.push({ type, target, value });
            });
        } else if (typeof valueOrObj === 'number') {
            entries.push({ type, target: null, value: valueOrObj });
        }
    });
    return entries;
};

/**
 * 统一聚合所有在册名流的加成（基础效果 + 做事主张效果 + 主事委派加成），
 * 按 type|target 累加净值，再按类别分组，供「全部加成汇总」面板使用。
 *
 * @param {Object} params
 * @param {Array}  params.officials           在册名流列表
 * @param {boolean} params.officialsPaid       是否全额支付薪水（否则基础效果减半）
 * @param {Object} params.stanceContext        主张条件判定所需的游戏状态
 * @param {Object} params.ministerAssignments  { role: officialId }
 * @returns {{
 *   groups: Array<{category:string, items:Array<{type,target,value}>}>,
 *   officialCount:number, stanceSatisfied:number, stanceUnsatisfied:number,
 *   totalItems:number
 * }}
 */
export const aggregateAllOfficialBonuses = ({
    officials = [],
    officialsPaid = true,
    stanceContext = {},
    ministerAssignments = {},
} = {}) => {
    const safeOfficials = Array.isArray(officials) ? officials : [];

    // 1. 基础效果（含 drawbacks、腐败、财务惩罚、未付薪减半）
    const baseEffects = getAggregatedOfficialEffects(safeOfficials, officialsPaid);

    // 2. 做事主张效果（满足/未满足）
    const stanceResult = getAggregatedStanceEffects(safeOfficials, stanceContext || {});
    const stanceEffects = stanceResult?.aggregatedEffects || {};

    // 3. 主事委派加成
    const ministerEntries = getMinisterBonusEntries(ministerAssignments, safeOfficials);

    // 合并三来源为统一条目，按 type|target 累加
    const merged = new Map(); // key: `${type}|${target}` -> {type,target,value}
    const addEntry = ({ type, target, value }) => {
        if (!type || typeof value !== 'number' || !Number.isFinite(value)) return;
        const key = `${type}|${target ?? ''}`;
        const prev = merged.get(key);
        if (prev) {
            prev.value += value;
        } else {
            merged.set(key, { type, target: target ?? null, value });
        }
    };

    flattenEffectObject(baseEffects).forEach(addEntry);
    flattenEffectObject(stanceEffects).forEach(addEntry);
    ministerEntries.forEach(addEntry);

    // 过滤净值近零的条目
    const EPS = 1e-6;
    const allItems = Array.from(merged.values()).filter(it => Math.abs(it.value) > EPS);

    // 按类别分组
    const groupMap = new Map();
    allItems.forEach(item => {
        const category = EFFECT_CATEGORY[item.type] || 'other';
        if (!groupMap.has(category)) groupMap.set(category, []);
        groupMap.get(category).push(item);
    });

    // 组内排序：正面在前、绝对值降序
    groupMap.forEach(items => {
        items.sort((a, b) => {
            if ((a.value > 0) !== (b.value > 0)) return a.value > 0 ? -1 : 1;
            return Math.abs(b.value) - Math.abs(a.value);
        });
    });

    const groups = CATEGORY_ORDER
        .filter(cat => groupMap.has(cat))
        .map(cat => ({ category: cat, items: groupMap.get(cat) }));

    return {
        groups,
        officialCount: safeOfficials.length,
        stanceSatisfied: stanceResult?.satisfiedCount || 0,
        stanceUnsatisfied: stanceResult?.unsatisfiedCount || 0,
        totalItems: allItems.length,
    };
};
