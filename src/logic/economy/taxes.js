/**
 * Tax Calculation Module
 * Handles tax collection, tax breakdown, and tax efficiency calculations
 *
 * effectiveTaxModifier 语义：征收效率系数，范围 [0, 1.0]，永远不超过 1.0。
 * 公式：baseTaxEfficiency + (1 - baseTaxEfficiency) × bonusRecovery
 * - baseTaxEfficiency = taxModifier × legitimacyTaxModifier（权威越高效率越高）
 * - bonusRecovery = clamp(taxBonus + ideoTaxModifier, 0, 1)（官员/科技/政令恢复效率损耗）
 * 含义：民众被扣了 X 银币，国库实际收到 X × effectiveTaxModifier 银币（差额为腐败等损耗）。
 */

import { STRATA, TAX_LIMITS, TAX_BASE_RATES } from '../../config';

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
 * Initialize tax breakdown structure
 * @returns {Object} Empty tax breakdown
 */
export const initializeTaxBreakdown = () => ({
    headTax: 0,
    industryTax: 0,
    businessTax: 0,
    tariff: 0,
    tariffSubsidy: 0, // 商路奉献补贴（负商路奉献产生的支出）
    subsidy: 0,
    policyIncome: 0,
    policyExpense: 0,
    priceControlIncome: 0,   // 价格管制收入（买家溢价 + 卖家超额利润奉献）
    priceControlExpense: 0,  // 价格管制支出（买家补贴 + 卖家保底补贴）
});

/**
 * Get head tax rate for a stratum
 * @param {string} key - Stratum key
 * @param {Object} headTaxRates - Tax rates configuration
 * @returns {number} Head tax rate
 */
export const getHeadTaxRate = (key, headTaxRates = {}) => {
    let rate = headTaxRates[key];
    if (typeof rate !== 'number') {
        rate = 0.05; // 默认 5% 奉献比例（直接比率）
    }
    // 按人奉献不设上限，直接返回奉献比例
    return rate;
};

/**
 * Get resource tax rate
 * @param {string} resource - Resource key
 * @param {Object} resourceTaxRates - Tax rates configuration
 * @returns {number} Resource tax rate (can be negative for subsidies)
 */
export const getResourceTaxRate = (resource, resourceTaxRates = {}) => {
    let rate = resourceTaxRates[resource];
    if (typeof rate !== 'number') rate = 0;
    
    // Limit check
    const limit = TAX_LIMITS?.MAX_RESOURCE_TAX || 5.0;
    return Math.max(-limit, Math.min(limit, rate));
};

/**
 * Get business tax rate for a building
 * @param {string} buildingId - Building ID
 * @param {Object} businessTaxRates - Tax rates configuration
 * @returns {number} Business tax rate (can be negative for subsidies)
 */
export const getBusinessTaxRate = (buildingId, businessTaxRates = {}) => {
    let rate = businessTaxRates[buildingId];
    if (typeof rate !== 'number') rate = TAX_BASE_RATES?.BUSINESS_TAX_REVENUE_RATIO || 0.03;

    const limit = TAX_LIMITS?.MAX_BUSINESS_TAX || 10;
    return rate < 0 ? rate : Math.min(rate, limit);
};
export const collectHeadTax = ({
    popStructure,
    wealth,
    resources,
    headTaxRates,
    effectiveTaxModifier,
    taxBreakdown,
    roleExpense,
    roleHeadTaxPaid,
    roleWagePayout,
    logs,
    onTreasuryChange,
    previousWages = {},
    defaultWageEstimate = 0,
}) => {
    const updatedWealth = { ...wealth };
    const updatedTaxBreakdown = { ...taxBreakdown };
    const res = { ...resources };

    Object.keys(STRATA).forEach(key => {
        const count = popStructure[key] || 0;
        if (count === 0) return;

        const def = STRATA[key];
        if (updatedWealth[key] === undefined) {
            updatedWealth[key] = def.startingWealth || 0;
        }

        const headRate = getHeadTaxRate(key, headTaxRates);
        let prevWage = previousWages[key];
        // 失业者没有工作收入，用全社会加权平均工资作为按人奉献课奉献基数
        if ((!Number.isFinite(prevWage) || prevWage <= 0) && key === 'unemployed') {
            if (Number.isFinite(defaultWageEstimate) && defaultWageEstimate > 0) {
                prevWage = defaultWageEstimate;
            }
        }
        const taxRatio = TAX_BASE_RATES?.HEAD_TAX_INCOME_RATIO || 1.0;
        let plannedPerCapitaTax;
        if (headRate > 0) {
            const incomeBase = (Number.isFinite(prevWage) && prevWage > 0)
                ? prevWage * taxRatio : 0;
            plannedPerCapitaTax = incomeBase * headRate * effectiveTaxModifier;
        } else if (headRate < 0) {
            plannedPerCapitaTax = headRate * effectiveTaxModifier;
        } else {
            plannedPerCapitaTax = 0;
        }
        const available = Math.max(0, updatedWealth[key] || 0);
        const maxPerCapitaTax = available / Math.max(1, count);
        const effectivePerCapitaTax = plannedPerCapitaTax >= 0
            ? Math.min(plannedPerCapitaTax, maxPerCapitaTax)
            : plannedPerCapitaTax;
        const due = count * effectivePerCapitaTax;

        if (due !== 0) {
            if (due > 0) {
                // Positive tax - collect from stratum
                const paid = Math.min(available, due);
                updatedWealth[key] = available - paid;
                updatedTaxBreakdown.headTax += paid;
                roleHeadTaxPaid[key] = (roleHeadTaxPaid[key] || 0) + paid;
                roleExpense[key] = (roleExpense[key] || 0) + paid;
            } else {
                // Negative tax (subsidy) - pay to stratum from treasury
                const subsidyNeeded = -due;
                const treasury = res.silver || 0;
                if (treasury >= subsidyNeeded) {
                    applyTreasuryChange(res, -subsidyNeeded, 'head_tax_subsidy', onTreasuryChange);
                    updatedWealth[key] = available + subsidyNeeded;
                    updatedTaxBreakdown.subsidy += subsidyNeeded;
                    roleWagePayout[key] = (roleWagePayout[key] || 0) + subsidyNeeded;
                }
            }
        }
    });

    return {
        wealth: updatedWealth,
        taxBreakdown: updatedTaxBreakdown,
        resources: res
    };
};

/**
 * Calculate final tax collection with efficiency
 * @deprecated 当前未被 simulation.js 调用，腐败/效率逻辑已内联到 simulation.js 中。
 * 保留备用，如需重构奉献系统可复用此函数。
 * @param {Object} taxBreakdown - Tax breakdown
 * @param {number} efficiency - Tax collection efficiency (0-1)
 * @param {number} warIndemnityIncome - War indemnity income
 * @returns {Object} Final tax calculation
 */
export const calculateFinalTaxes = (
    taxBreakdown,
    efficiency,
    warIndemnityIncome = 0
) => {
    const clampedEfficiency = Math.max(0, Math.min(1, efficiency));
    const collectedHeadTax = taxBreakdown.headTax * clampedEfficiency;
    const collectedIndustryTax = taxBreakdown.industryTax * clampedEfficiency;
    const collectedBusinessTax = taxBreakdown.businessTax * clampedEfficiency;
    const collectedTariff = (taxBreakdown.tariff || 0) * clampedEfficiency;
    const tariffSubsidy = taxBreakdown.tariffSubsidy || 0; // 商路奉献补贴支出
    const priceControlIncome = taxBreakdown.priceControlIncome || 0;   // 价格管制收入
    const priceControlExpense = taxBreakdown.priceControlExpense || 0; // 价格管制支出
    const totalCollectedTax = collectedHeadTax + collectedIndustryTax + collectedBusinessTax + collectedTariff;

    const netTax = totalCollectedTax
        - taxBreakdown.subsidy
        - tariffSubsidy // 扣除商路奉献补贴支出
        + warIndemnityIncome
        + taxBreakdown.policyIncome
        - taxBreakdown.policyExpense
        + priceControlIncome    // 加上价格管制收入
        - priceControlExpense;  // 减去价格管制支出

    return {
        total: netTax,
        efficiency: clampedEfficiency,
        breakdown: {
            headTax: collectedHeadTax,
            industryTax: collectedIndustryTax,
            businessTax: collectedBusinessTax,
            tariff: collectedTariff,
            tariffSubsidy, // 返回商路奉献补贴金额
            subsidy: taxBreakdown.subsidy,
            warIndemnity: warIndemnityIncome,
            policyIncome: taxBreakdown.policyIncome,
            policyExpense: taxBreakdown.policyExpense,
            priceControlIncome,   // 价格管制收入
            priceControlExpense,  // 价格管制支出
        },
    };
};
