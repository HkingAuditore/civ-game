/**
 * Approval Calculation Module
 * Handles class approval/satisfaction calculations
 */

import { STRATA, TAX_BASE_RATES } from '../../config';
import { getTaxToleranceMultiplier } from '../../config/difficulty';
import { calculateWeightedAverageWage } from '../economy/wages';

/**
 * Calculate class approval for all strata
 * @param {Object} params - Approval parameters
 * @returns {Object} Updated class approval
 */
export const calculateClassApproval = ({
    popStructure,
    population,
    classApproval: previousApproval,
    needsReport,
    classShortages,
    classLivingStandard,
    livingStandardStreaks,
    classWealthHistory,
    classNeedsHistory,
    taxPolicies,
    roleWagePayout,
    eventApprovalModifiers = {},
    decreeApprovalModifiers = {},
    effectiveTaxModifier = 1,
    difficulty = 'normal'
}) => {
    const classApproval = {};
    const headTaxRates = taxPolicies?.headTaxRates || {};
    const taxTolerance = getTaxToleranceMultiplier(difficulty);

    const getHeadTaxRate = (key) => {
        const rate = headTaxRates[key];
        return typeof rate === 'number' ? rate : 1;
    };

    Object.keys(STRATA).forEach(key => {
        const count = popStructure[key] || 0;
        if (count === 0) return;

        classApproval[key] = previousApproval[key] ?? 50;
        const satisfactionInfo = needsReport[key];
        const satisfaction = satisfactionInfo?.satisfactionRatio ?? 1;

        // Get living standard approval cap
        const livingStandard = classLivingStandard[key];
        const livingStandardApprovalCap = livingStandard?.approvalCap ?? 100;

        let targetApproval = 70; // Base approval

        // Scale base approval with living standard
        const livingLevel = livingStandard?.level;
        if (livingLevel === '奢华') targetApproval = 95;
        else if (livingLevel === '富裕') targetApproval = 85;
        else if (livingLevel === '小康') targetApproval = 75;

        // Tax Burden Logic — 使用收入比例公式
        const headRate = getHeadTaxRate(key);
        let incomePerCapita = (roleWagePayout[key] || 0) / Math.max(1, count);
        // 失业者没有工作收入，用全社会加权平均工资作为按人奉献课奉献基数估算
        if (incomePerCapita <= 0 && key === 'unemployed') {
            const avgWage = calculateWeightedAverageWage(popStructure, roleWagePayout);
            if (Number.isFinite(avgWage) && avgWage > 0) {
                incomePerCapita = avgWage;
            }
        }
        let taxPerCapita = 0;
        if (headRate > 0) {
            const incomeBase = incomePerCapita > 0
                ? incomePerCapita * (TAX_BASE_RATES?.HEAD_TAX_INCOME_RATIO || 1.0) : 0;
            taxPerCapita = incomeBase * headRate * effectiveTaxModifier;
        }

        // Retrieve wealth per capita from living standard data (it contains accurate snapshot)
        const wealthPerCapita = livingStandard?.wealthPerCapita || 0;

        const taxBurdenFromIncome = incomePerCapita > 0.001 && taxPerCapita > incomePerCapita * (0.5 * taxTolerance);
        const canAffordFromWealth = wealthPerCapita > taxPerCapita * (100 * taxTolerance);

        if (taxBurdenFromIncome && !canAffordFromWealth) {
            targetApproval = Math.min(targetApproval, 40); // Tax burden cap
        } else if (headRate < 0.6) {
            targetApproval += 5; // Tax relief bonus
        }

        // Resource Shortage Logic
        const totalNeeds = satisfactionInfo?.totalTrackedNeeds ?? 0;
        const shortages = classShortages[key] || [];
        const basicShortages = shortages.filter(s => s.isBasic);
        const luxuryShortages = shortages.filter(s => !s.isBasic);

        // 基础需求短缺 - 严重惩罚
        if (basicShortages.length > 0 && totalNeeds > 0) {
            const basicNeedsCount = Object.keys(STRATA[key]?.needs || {}).length;
            if (basicShortages.length >= basicNeedsCount) {
                targetApproval = Math.min(targetApproval, 0);
            } else {
                targetApproval = Math.min(targetApproval, 30);
            }
        }

        // 奢侈需求短缺 - 较轻惩罚
        if (luxuryShortages.length > 0) {
            const luxuryPenalty = Math.min(15, luxuryShortages.length * 3);
            targetApproval -= luxuryPenalty;
        }

        // Living standard penalty
        const livingTracker = livingStandardStreaks[key] || {};
        if (livingTracker.level === '赤贫' || livingTracker.level === '贫困') {
            const penaltyBase = livingTracker.level === '赤贫' ? 2.5 : 1.5;
            const penalty = Math.min(30, Math.ceil((livingTracker.streak || 0) * penaltyBase));
            if (penalty > 0) {
                targetApproval -= penalty;
            }
        }

        // Sustained needs satisfaction bonus
        const needsHistory = (classNeedsHistory || {})[key];
        if (needsHistory && needsHistory.length > 0) {
            const threshold = 0.95;
            const maxWindow = 20;
            let consecutiveSatisfied = 0;
            for (let i = needsHistory.length - 1; i >= 0 && consecutiveSatisfied < maxWindow; i--) {
                if (needsHistory[i] >= threshold) {
                    consecutiveSatisfied += 1;
                } else {
                    break;
                }
            }
            if (consecutiveSatisfied >= 3) {
                const sustainedBonus = Math.min(15, consecutiveSatisfied * 0.6);
                targetApproval = Math.min(100, targetApproval + sustainedBonus);
            }
        }

        // Wealth Trend Logic
        const history = (classWealthHistory || {})[key];
        if (history && history.length >= 20) {
            const recentWealth = history.slice(-10).reduce((a, b) => a + b, 0) / 10;
            const pastWealth = history.slice(-20, -10).reduce((a, b) => a + b, 0) / 10;

            if (pastWealth > 1) {
                const trend = (recentWealth - pastWealth) / pastWealth;
                const trendBonus = Math.min(15, Math.abs(trend) * 50);

                if (trend > 0.05) {
                    targetApproval += trendBonus;
                } else if (trend < -0.05) {
                    targetApproval -= trendBonus;
                }
            }
        }

        // Positive satisfaction bonus
        if (satisfaction >= 0.98) {
            targetApproval = Math.min(100, targetApproval + 10);
        }

        // Unemployed penalty
        if (key === 'unemployed') {
            const ratio = count / Math.max(1, population);
            const penalty = 2 + ratio * 30;
            targetApproval -= penalty;
        }

        // Event modifiers (temporary, affects target approval)
        const eventBonus = eventApprovalModifiers?.[key] || 0;
        if (eventBonus) {
            targetApproval += eventBonus;
        }

        // Gradual adjustment with inertia (base approval without decree effects)
        const currentApproval = classApproval[key] || 50;
        const adjustmentSpeed = 0.02;
        let newApproval = currentApproval + (targetApproval - currentApproval) * adjustmentSpeed;

        // Apply living standard cap (before decree modifier)
        newApproval = Math.min(newApproval, livingStandardApprovalCap);

        // Decree modifiers - applied AFTER inertia calculation
        // This ensures decree effects are immediate and persistent, not subject to gradual decay
        const decreeModifier = decreeApprovalModifiers[key] || 0;
        if (decreeModifier) {
            // Direct absolute value adjustment to final approval
            // Positive modifier: add directly (capped at 100)
            // Negative modifier: subtract directly (floored at 0)
            newApproval += decreeModifier;
        }

        classApproval[key] = Math.max(0, Math.min(100, newApproval));
    });

    // Special handling for unemployed recovery
    if ((popStructure.unemployed || 0) === 0 && previousApproval.unemployed !== undefined) {
        classApproval.unemployed = Math.min(100, previousApproval.unemployed + 5);
    }

    return classApproval;
};
    
// Import at top of file (will handle with separate tool call to avoid whole file context switch or just use dynamic import if needed, but better to structure well)
// Actually I need to add the import first.
// I will modify the function signature to accept difficulty and use the helper.


/**
 * Calculate decree approval modifiers
 * @param {Array} decrees - Active decrees
 * @returns {Object} Approval modifiers by stratum
 */
export const calculateDecreeApprovalModifiers = (decrees = []) => {
    const modifiers = {};

    if (!Array.isArray(decrees)) return modifiers;

    decrees.forEach(d => {
        if (d.active && d.modifiers?.approval) {
            Object.entries(d.modifiers.approval).forEach(([strata, value]) => {
                modifiers[strata] = (modifiers[strata] || 0) + value;
            });
        }
    });

    return modifiers;
};
