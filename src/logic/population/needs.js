/**
 * Population Needs Module
 * Handles resource consumption and needs satisfaction for all strata
 */

import { STRATA, RESOURCES, ECONOMIC_INFLUENCE } from '../../config';
import { isResourceDemandActive } from '../../utils/resources';
import { isTradableResource, getBasePrice } from '../utils/helpers';
import { calculateLivingStandardData, calculateWealthMultiplier, calculateLuxuryConsumptionMultiplier, getSimpleLivingStandard, calculatePriceAwareLivingStandardThresholds } from '../../utils/livingStandard';
import { applyBuyPriceControl } from '../officials/cabinetSynergy';

import { getResourceConsumptionMultiplier, getMaxConsumptionMultiplierBonus } from '../../config/difficulty';

const applyTreasuryChange = (resources, delta, reason, onTreasuryChange) => {
    if (!resources || !Number.isFinite(delta) || delta === 0) return 0;
    const before = Number(resources.silver || 0);
    const after = Math.max(0, before + delta);
    const actual = after - before;
    resources.silver = after;
    if (typeof onTreasuryChange === 'function' && actual !== 0) {
        onTreasuryChange(actual, reason);
    }
    return actual;
};

/**
 * Process needs consumption for all strata
 * @param {Object} params - Consumption parameters
 * @returns {Object} Consumption results
 */

export const processNeedsConsumption = ({
    popStructure,
    wealth,
    resources,
    priceMap,
    demand,
    epoch,
    techsUnlocked,
    needsRequirementMultiplier,
    resourceTaxRates,
    taxBreakdown,
    roleExpense,
    roleWagePayout,
    classIncome = {}, // 新增：收入数据
    classFinancialData = {}, // 新增：详细财务跟踪
    tick,
    logs,
    availableResources = null,  // 已建成产出建筑可稳定供给的资源集合
    potentialResources = null,  // 兼容旧调用
    priceControls = null,       // 政府价格管制设置
    leftFactionDominant = false, // 是否普惠班底主导（只有普惠班底主导时价格管制才生效）
    difficulty = 'normal',
    onTreasuryChange,
}) => {
    const res = { ...resources };
    const updatedWealth = { ...wealth };
    const updatedDemand = { ...demand };
    const needsReport = {};
    const classShortages = {};
    const activeResources = availableResources || potentialResources;

    // Get difficulty multiplier (default 1.0)
    const difficultyMultiplier = getResourceConsumptionMultiplier(difficulty);

    const getResourceTaxRate = (resource) => resourceTaxRates[resource] || 0;


    Object.keys(STRATA).forEach(key => {
        const count = popStructure[key] || 0;
        if (count === 0) {
            needsReport[key] = { satisfactionRatio: 1, totalTrackedNeeds: 0 };
            classShortages[key] = [];
            return;
        }

        const def = STRATA[key];
        const baseNeeds = def.needs || {};
        const luxuryNeeds = def.luxuryNeeds || {};
        const shortages = [];
        let satisfactionSum = 0;
        let tracked = 0;

        // 计算消费能力（用于奢侈品解锁和消费量控制）
        const startingWealth = def.startingWealth || 100;
        const wealthPerCapita = count > 0 ? (wealth[key] || 0) / count : 0;
        const wealthRatio = startingWealth > 0 ? wealthPerCapita / startingWealth : 0;
        const income = classIncome[key] || 0;
        const incomePerCapita = income / count;
        let essentialCost = 0;
        const essentialResources = ['food', 'cloth'];
        essentialResources.forEach(resKey => {
            if (baseNeeds[resKey] && isResourceDemandActive(resKey, epoch, techsUnlocked, activeResources)) {
                const price = priceMap[resKey] || getBasePrice(resKey);
                essentialCost += baseNeeds[resKey] * price;
            }
        });
        const incomeRatio = essentialCost > 0 ? incomePerCapita / essentialCost : (incomePerCapita > 0 ? 10 : 0);
        // Apply difficulty bonus to max consumption multiplier
        const difficultyBonus = getMaxConsumptionMultiplierBonus(difficulty);
        const maxConsumptionMultiplier = Math.max(1, (def.maxConsumptionMultiplier || 6) + difficultyBonus);

        // 消费能力（受阶层上限限制）：用于计算实际购买量
        const consumptionMultiplier = calculateWealthMultiplier(incomeRatio, wealthRatio, def.wealthElasticity || 1.0, maxConsumptionMultiplier);

        // 解锁能力（不受阶层上限限制，统一上限10）：用于判断是否能解锁奢侈品需求
        // 这样即使下层（上限3）只要足够富裕也能解锁高级奢侈品，只是购买量受限
        const unlockMultiplier = calculateWealthMultiplier(incomeRatio, wealthRatio, def.wealthElasticity || 1.0, 10);

        const livingStandardLevel = getSimpleLivingStandard(incomeRatio).level;
        const luxuryConsumptionMultiplier = calculateLuxuryConsumptionMultiplier({
            consumptionMultiplier,
            incomeRatio,
            wealthRatio,
            livingStandardLevel,
        });
        const effectiveNeeds = { ...baseNeeds };

        // Add luxury needs based on unlock multiplier (uncapped)
        // 使用不受阶层上限限制的解锁能力来决定奢侈品解锁
        const luxuryThresholds = Object.keys(luxuryNeeds).map(Number).sort((a, b) => a - b);
        luxuryThresholds.forEach(threshold => {
            if (unlockMultiplier >= threshold) {
                const tierNeeds = luxuryNeeds[threshold];
                Object.entries(tierNeeds).forEach(([resKey, amount]) => {
                    if (isResourceDemandActive(resKey, epoch, techsUnlocked, activeResources)) {
                        effectiveNeeds[resKey] =
                            (effectiveNeeds[resKey] || 0) + (amount * luxuryConsumptionMultiplier);
                    }
                });
            }
        });


        // Process each need
        Object.entries(effectiveNeeds).forEach(([resKey, base]) => {
            // Skip if resource not unlocked
            if (!isResourceDemandActive(resKey, epoch, techsUnlocked, activeResources)) return;

            // Apply difficulty multiplier to per capita needs
            const perCapita = base * needsRequirementMultiplier * difficultyMultiplier;
            let requirement = perCapita * count;
            const available = res[resKey] || 0;
            let satisfied = 0;

            if (isTradableResource(resKey)) {
                // Tradable resource - requires payment
                const marketPrice = priceMap[resKey] || getBasePrice(resKey);

                // 1) Price control: same approach as simulation.js
                const priceControlActive = leftFactionDominant
                    && priceControls?.enabled
                    && priceControls.governmentSellPrices?.[resKey] !== undefined
                    && priceControls.governmentSellPrices[resKey] !== null;

                // Use tentative government price for affordability check (may later fall back to market)
                let tentativePrice = marketPrice;
                if (priceControlActive) {
                    tentativePrice = priceControls.governmentSellPrices[resKey];
                }

                // 奉献需求弹性抑制：奉献比例通过弹性机制自然压低需求意愿量
                // 考虑三个维度：资源弹性、阶层人均存款充裕度、是否为奢侈性需求
                const taxRate = getResourceTaxRate(resKey);
                if (taxRate > 0) {
                    const resourceInfo = RESOURCES[resKey] || {};
                    const defaultElasticity = ECONOMIC_INFLUENCE?.market?.demandElasticity || 0.5;
                    const demandElasticity = resourceInfo.marketConfig?.demandElasticity ?? defaultElasticity;

                    // 阶层人均存款充裕度：存款越充裕对奉献越不敏感（富人不在乎奉献）
                    // wealthPerCapita / startingWealth：比值越高越不敏感，上限约3倍（超过3倍基本免疫）
                    const wealthSensitivity = 1 / (1 + Math.min(3, wealthPerCapita / (def.startingWealth || 100)));

                    // 奢侈性需求放大系数：奢侈需求（luxuryNeeds 中定义的）对奉献更敏感
                    const isLuxuryNeed = !baseNeeds.hasOwnProperty(resKey);
                    const luxuryFactor = isLuxuryNeed ? 1.5 : 1.0;

                    // 综合抑制率：taxRate × 弹性 × 存款敏感度 × 奢侈系数，上限50%
                    const suppressionRate = Math.min(0.5, taxRate * demandElasticity * wealthSensitivity * luxuryFactor);
                    requirement *= (1 - suppressionRate);
                }

                const priceWithTax = tentativePrice * (1 + getResourceTaxRate(resKey));
                const affordable = priceWithTax > 0
                    ? Math.min(requirement, (updatedWealth[key] || 0) / priceWithTax)
                    : requirement;

                const amount = Math.min(requirement, available, affordable);

                if (amount > 0) {
                    res[resKey] = available - amount;

                    // Apply price control financial transaction (treasury fallback handled inside)
                    let finalEffectivePrice = marketPrice;
                        if (priceControlActive) {
                            const pcResult = applyBuyPriceControl({
                                resourceKey: resKey,
                                amount,
                                marketPrice,
                                priceControls,
                                taxBreakdown,
                                resources: res,
                                onTreasuryChange,
                                applyTreasuryChange: (delta, reason) => applyTreasuryChange(res, delta, reason, onTreasuryChange),
                            });
                            finalEffectivePrice = pcResult.effectivePrice;
                        }

                    // 2) Transaction tax is based on finalEffectivePrice
                    const taxRate = getResourceTaxRate(resKey);
                    const baseCost = amount * finalEffectivePrice;
                    const taxPaid = baseCost * taxRate;
                    let actualCost = baseCost;

                    // Handle subsidies (negative tax)
                    if (taxPaid < 0) {
                        const subsidyAmount = Math.abs(taxPaid);
                        if ((res.silver || 0) >= subsidyAmount) {
                            applyTreasuryChange(res, -subsidyAmount, 'consumption_subsidy', onTreasuryChange);
                            taxBreakdown.subsidy += subsidyAmount;
                            actualCost -= subsidyAmount;
                            roleWagePayout[key] = (roleWagePayout[key] || 0) + subsidyAmount;
                        } else if (tick % 20 === 0) {
                            logs.push(
                                `Treasury empty, cannot pay ${STRATA[key]?.name || key} ` +
                                `consumption subsidy for ${RESOURCES[resKey]?.name || resKey}!`
                            );
                        }
                    } else if (taxPaid > 0) {
                        taxBreakdown.industryTax += taxPaid;
                        actualCost += taxPaid;
                    }

                    updatedWealth[key] = Math.max(0, (updatedWealth[key] || 0) - actualCost);
                    roleExpense[key] = (roleExpense[key] || 0) + actualCost;
                    satisfied = amount;

                    // 3) Detailed finance: store {cost, quantity, price} so UI can show unit price changes
                    if (classFinancialData[key]) {
                        const needEntry = {
                            cost: actualCost,
                            quantity: amount,
                            price: finalEffectivePrice,
                        };

                        if (baseNeeds.hasOwnProperty(resKey)) {
                            classFinancialData[key].expense.essentialNeeds = classFinancialData[key].expense.essentialNeeds || {};
                            const existing = classFinancialData[key].expense.essentialNeeds[resKey];
                            if (existing && typeof existing === 'object') {
                                existing.cost += actualCost;
                                existing.quantity += amount;
                            } else {
                                classFinancialData[key].expense.essentialNeeds[resKey] = needEntry;
                            }
                        } else {
                            classFinancialData[key].expense.luxuryNeeds = classFinancialData[key].expense.luxuryNeeds || {};
                            const existing = classFinancialData[key].expense.luxuryNeeds[resKey];
                            if (existing && typeof existing === 'object') {
                                existing.cost += actualCost;
                                existing.quantity += amount;
                            } else {
                                classFinancialData[key].expense.luxuryNeeds[resKey] = needEntry;
                            }
                        }

                        // Track transaction tax component for needs
                        if (taxPaid > 0) {
                            classFinancialData[key].expense.transactionTax = (classFinancialData[key].expense.transactionTax || 0) + taxPaid;
                        }
                    }

                    // Track actual demand
                    updatedDemand[resKey] = (updatedDemand[resKey] || 0) + amount;
                }

                // Record shortage reason
                const ratio = requirement > 0 ? satisfied / requirement : 1;
                satisfactionSum += ratio;
                tracked += 1;

                if (ratio < 0.99) {
                    const canAfford = affordable >= requirement * 0.99;
                    const inStock = available >= requirement * 0.99;
                    let reason = 'both';
                    if (canAfford && !inStock) {
                        reason = 'outOfStock';
                    } else if (!canAfford && inStock) {
                        reason = 'unaffordable';
                    }
                    // 标记是否为基础需求（在阶层的needs配置中定义的）
                    const isBasic = baseNeeds.hasOwnProperty(resKey);
                    shortages.push({ resource: resKey, reason, isBasic });
                }
            } else {
                // Non-tradable resource - free consumption
                const amount = Math.min(requirement, available);
                if (amount > 0) {
                    res[resKey] = available - amount;
                    satisfied = amount;
                }

                const ratio = requirement > 0 ? satisfied / requirement : 1;
                satisfactionSum += ratio;
                tracked += 1;

                if (ratio < 0.99) {
                    const isBasic = baseNeeds.hasOwnProperty(resKey);
                    shortages.push({ resource: resKey, reason: 'outOfStock', isBasic });
                }
            }
        });

        needsReport[key] = {
            satisfactionRatio: tracked > 0 ? satisfactionSum / tracked : 1,
            totalTrackedNeeds: tracked,
        };
        classShortages[key] = shortages;
    });

    return {
        resources: res,
        wealth: updatedWealth,
        demand: updatedDemand,
        needsReport,
        classShortages
    };
};

/**
 * Calculate living standard data for all strata
 * 
 * 新算法核心：
 * 1. 生活水平主要由收入决定，而非存款
 * 2. 存款提供安全缓冲，而非直接决定生活等级
 * 3. 新职业可基于收入立即获得合理的生活水平
 * 
 * @param {Object} params - Living standard parameters
 * @returns {Object} Living standard results
 */
export const calculateLivingStandards = ({
    popStructure,
    wealth,
    classIncome,
    classExpense,
    classShortages,
    epoch,
    techsUnlocked,
    priceMap = {},
    livingStandardStreaks = {},
    needsRequirementMultiplier = 1,
    availableResources = null,
    potentialResources = null,
}) => {

    const classLivingStandard = {};
    const updatedLivingStandardStreaks = {};
    const activeResources = availableResources || potentialResources;

    Object.keys(STRATA).forEach(key => {
        const count = popStructure[key] || 0;
        if (count === 0) {
            classLivingStandard[key] = null;
            updatedLivingStandardStreaks[key] = { streak: 0, level: null, score: null };
            return;
        }

        const def = STRATA[key];
        const wealthValue = wealth[key] || 0;
        const incomeValue = classIncome?.[key] || 0;
        const expenseValue = classExpense?.[key] || 0;
        const startingWealth = def.startingWealth || 100;
        const shortagesCount = (classShortages[key] || []).length;

        // 计算基础生存成本（食物和衣物的最低需求）
        const baseNeeds = def.needs || {};
        let essentialCost = 0;
        const essentialResources = ['food', 'cloth']; // 基础生存必需品

        // 支持 priceMap 为函数或对象
        const getPrice = (resKey) => {
            if (typeof priceMap === 'function') {
                return priceMap(resKey) || getBasePrice(resKey);
            }
            return priceMap[resKey] || getBasePrice(resKey);
        };

        essentialResources.forEach(resKey => {
            if (baseNeeds[resKey] && isResourceDemandActive(resKey, epoch, techsUnlocked, activeResources)) {
                const amount = baseNeeds[resKey] * count;
                const marketPrice = getPrice(resKey);
                const basePrice = getBasePrice(resKey);
                // 使用基础价格和市场价格的最大值，防止价格过低导致incomeRatio虚高
                const effectivePrice = Math.max(marketPrice, basePrice);
                essentialCost += amount * effectivePrice;
            }
        });


        // Calculate effective needs count and luxury tiers
        const luxuryNeeds = def.luxuryNeeds || {};
        const luxuryThresholds = Object.keys(luxuryNeeds).map(Number).sort((a, b) => a - b);
        const priceAwareThresholds = calculatePriceAwareLivingStandardThresholds({
            baseNeeds: def.needs || {},
            luxuryNeeds,
            priceMap: getPrice,
            epoch,
            techsUnlocked,
            needsRequirementMultiplier,
            availableResources: activeResources,
        });


        // 计算消费能力（用于奢侈需求解锁判断）

        const wealthElasticity = def.wealthElasticity || 1.0;
        const incomePerCapita = count > 0 ? incomeValue / count : 0;
        const essentialCostPerCapita = count > 0 ? essentialCost / count : 0;
        // 当没有基础成本数据时，根据实际收入判断：有收入给予较高值，无收入则为0
        const incomeRatio = essentialCostPerCapita > 0
            ? incomePerCapita / essentialCostPerCapita
            : (incomePerCapita > 0 ? 10 : 0);
        const wealthPerCapita = count > 0 ? wealthValue / count : 0;
        const wealthRatio = startingWealth > 0 ? wealthPerCapita / startingWealth : 0;

        // 消费倍率（受阶层上限限制）：用于计算实际购买量
        const maxConsumptionMultiplier = def.maxConsumptionMultiplier || 6;
        const consumptionMultiplier = calculateWealthMultiplier(incomeRatio, wealthRatio, wealthElasticity, maxConsumptionMultiplier);

        // 解锁能力（不受阶层上限限制，统一上限10）：用于判断是否能解锁奢侈品需求
        // 与 processNeedsConsumption 保持一致
        const unlockMultiplier = calculateWealthMultiplier(incomeRatio, wealthRatio, wealthElasticity, 10);

        // Base needs count
        const baseNeedsCount = def.needs
            ? Object.keys(def.needs).filter(r => isResourceDemandActive(r, epoch, techsUnlocked, activeResources)).length
            : 0;

        // Count unlocked luxury tiers (基于解锁能力，不受阶层消费上限限制)
        let unlockedLuxuryTiers = 0;
        let effectiveNeedsCount = baseNeedsCount;
        for (const threshold of luxuryThresholds) {
            if (unlockMultiplier >= threshold) {
                unlockedLuxuryTiers++;
                const tierNeeds = luxuryNeeds[threshold];
                const unlockedResources = Object.keys(tierNeeds)
                    .filter(r => isResourceDemandActive(r, epoch, techsUnlocked, activeResources));
                const newResources = unlockedResources.filter(r => !def.needs?.[r]);
                effectiveNeedsCount += newResources.length;
            }
        }

        // 获取上一次的分数用于平滑
        const prevTracker = livingStandardStreaks?.[key] || {};
        const previousScore = prevTracker.score ?? null;
        const isNewStratum = previousScore === null;

        // Calculate living standard using new algorithm
        classLivingStandard[key] = calculateLivingStandardData({
            count,
            income: incomeValue,
            expense: expenseValue,
            wealthValue,
            startingWealth,
            wealthReference: priceAwareThresholds.referenceThreshold || startingWealth,
            wealthThresholds: priceAwareThresholds.thresholds,
            essentialCost,
            shortagesCount,
            effectiveNeedsCount,
            unlockedLuxuryTiers,
            totalLuxuryTiers: luxuryThresholds.length,
            previousScore,
            isNewStratum,
            maxConsumptionMultiplier,
            wealthElasticity,
            greedy: def.greedy, // Pass greedy flag from stratum config
        });



        if (classLivingStandard[key]) {
            classLivingStandard[key].basketDailyCosts = priceAwareThresholds.dailyCosts;
            classLivingStandard[key].basketThresholds = priceAwareThresholds.thresholds;
            classLivingStandard[key].basketBufferDays = priceAwareThresholds.bufferDays;
        }

        // Update streak
        const prevStreak = prevTracker.streak || 0;

        const currentLevel = classLivingStandard[key]?.level || null;
        const currentScore = classLivingStandard[key]?.score ?? null;
        let nextStreak = prevStreak;

        if (currentLevel === '赤贫' || currentLevel === '贫困') {
            nextStreak = prevStreak + 1;
        } else {
            nextStreak = Math.max(0, prevStreak - 1);
        }

        updatedLivingStandardStreaks[key] = {
            streak: nextStreak,
            level: currentLevel,
            score: currentScore, // 保存分数用于下次平滑
        };
    });

    return {
        classLivingStandard,
        livingStandardStreaks: updatedLivingStandardStreaks
    };
};


/**
 * Calculate labor efficiency based on needs satisfaction
 * @param {Object} params - Efficiency parameters
 * @returns {Object} Efficiency results
 */
export const calculateLaborEfficiency = ({
    popStructure,
    needsReport,
    classShortages,
    logs
}) => {
    let workforceNeedWeighted = 0;
    let workforceTotal = 0;
    let basicNeedsDeficit = 0;

    Object.keys(STRATA).forEach(key => {
        const count = popStructure[key] || 0;
        if (count <= 0) return;

        workforceTotal += count;
        const needLevel = needsReport[key]?.satisfactionRatio ?? 1;
        workforceNeedWeighted += needLevel * count;

        // Check basic needs
        const def = STRATA[key];
        if (def && def.needs) {
            const shortages = classShortages[key] || [];
            const hasBasicShortage = shortages.some(s =>
                s.resource === 'food' || s.resource === 'cloth'
            );

            if (hasBasicShortage) {
                basicNeedsDeficit += count;
            }
        }
    });

    const laborNeedAverage = workforceTotal > 0
        ? workforceNeedWeighted / workforceTotal
        : 1;
    let laborEfficiencyFactor = 0.3 + 0.7 * laborNeedAverage;

    // Extra penalty for basic needs deficit
    if (basicNeedsDeficit > 0 && workforceTotal > 0) {
        const basicDeficitRatio = basicNeedsDeficit / workforceTotal;
        const basicPenalty = basicDeficitRatio * 0.4;
        laborEfficiencyFactor = Math.max(0.1, laborEfficiencyFactor - basicPenalty);

        if (basicDeficitRatio > 0.1) {
            logs.push(`Severe shortage of basic needs (food/cloth), labor efficiency greatly reduced!`);
        }
    }

    return { laborEfficiencyFactor };
};
