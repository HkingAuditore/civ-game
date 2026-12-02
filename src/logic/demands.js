/**
 * 动态诉求系统
 * 分析阶层不满来源，生成具体诉求，玩家需在限期内满足诉求否则受惩罚
 */

import { STRATA } from '../config/strata';
import { RESOURCES, TAX_BASE_RATES } from '../config';
import { calculateWeightedAverageWage } from './economy/wages';
import { debugLog } from '../utils/debugFlags';
import { trackDemandGenerate, trackDemandComplete, trackDemandFail } from '../analytics/gaTracker';

// 获取资源的中文名称
function getResourceName(resourceKey) {
    return RESOURCES[resourceKey]?.name || resourceKey;
}

// 诉求类型枚举
export const DEMAND_TYPE = {
    TAX_RELIEF: 'tax_relief',       // 减少奉献诉求
    SUBSIDY: 'subsidy',             // 补贴诉求
    RESOURCE: 'resource',           // 物资诉求
    POLITICAL: 'political',         // 群体诉求
};

// 被动诉求类型，用于展示叛乱驱动力
export const PASSIVE_DEMAND_TYPES = {
    TAX_PRESSURE: 'grievance_tax_pressure',
    BASIC_SHORTAGE: 'grievance_basic_shortage',
    LUXURY_SHORTAGE: 'grievance_luxury_shortage',
    INCOME_CRISIS: 'grievance_income_crisis',
    LIVING_STANDARD: 'grievance_living_standard',
};

// 诉求配置
export const DEMAND_CONFIG = {
    [DEMAND_TYPE.TAX_RELIEF]: {
        name: '请愿减少奉献',
        icon: 'Percent',
        color: 'text-yellow-400',
        bgColor: 'bg-yellow-900/20',
        borderColor: 'border-yellow-500/30',
        description: '民众请求降低奉献',
        requirement: '将奉献比例系数降至100%以下，并保持10天',
        failurePenalty: {
            organization: 15,
            effect: '该群体开始拒缴奉献',
            description: '组织度 +15%，征收效率降低',
        },
        duration: 30, // 默认持续30天
    },
    [DEMAND_TYPE.SUBSIDY]: {
        name: '生存补贴请求',
        icon: 'Heart',
        color: 'text-pink-400',
        bgColor: 'bg-pink-900/20',
        borderColor: 'border-pink-500/30',
        description: '民众无力维持基本生存',
        requirement: '发放生存补贴（每人5银币）',
        failurePenalty: {
            organization: 10,
            effect: '民众陷入绝望',
            description: '组织度 +10%',
        },
        duration: 20,
    },
    [DEMAND_TYPE.RESOURCE]: {
        name: '物资诉求',
        icon: 'Package',
        color: 'text-orange-400',
        bgColor: 'bg-orange-900/20',
        borderColor: 'border-orange-500/30',
        description: '市场缺货导致生活困难',
        requirement: '确保市场库存满足该阶层30天消耗',
        failurePenalty: {
            organization: 20,
            effect: '触发抢劫仓库事件',
            description: '组织度 +20%，可能损失物资',
        },
        duration: 30,
    },
    [DEMAND_TYPE.POLITICAL]: {
        name: '群体诉求',
        icon: 'Flag',
        color: 'text-purple-400',
        bgColor: 'bg-purple-900/20',
        borderColor: 'border-purple-500/30',
        description: '阶层要求更多话语权',
        requirement: '颁布有利于该阶层的政令',
        failurePenalty: {
            organization: 25,
            effect: '政治动荡',
            description: '组织度 +25%，稳定度下降',
        },
        duration: 45,
    },
    [PASSIVE_DEMAND_TYPES.TAX_PRESSURE]: {
        name: '奉献过重抗议',
        icon: 'Percent',
        color: 'text-amber-300',
        bgColor: 'bg-amber-900/30',
        borderColor: 'border-amber-500/30',
        description: '群体认为总体奉献已不可承受',
        requirement: '将总体奉献降至合理水平，否则组织度将持续攀升',
        failurePenalty: {
            description: '若持续无视，该阶层会组织拒缴奉献行动并提升组织度',
        },
        duration: 60,
    },
    [PASSIVE_DEMAND_TYPES.BASIC_SHORTAGE]: {
        name: '温饱危机',
        icon: 'Package',
        color: 'text-red-300',
        bgColor: 'bg-red-900/20',
        borderColor: 'border-red-500/30',
        description: '必需品缺货或买不起，民众要求政府干预',
        requirement: '补足必需品供应或降低其价格负担',
        failurePenalty: {
            description: '持续短缺会极大提升组织度，甚至触发叛乱',
        },
        duration: 45,
    },
    [PASSIVE_DEMAND_TYPES.LUXURY_SHORTAGE]: {
        name: '生活品质诉求',
        icon: 'Sparkles',
        color: 'text-blue-300',
        bgColor: 'bg-blue-900/20',
        borderColor: 'border-blue-500/30',
        description: '阶层要求改善奢侈品/品质消费供给',
        requirement: '提供至少几种奢侈品或文化消费渠道',
        failurePenalty: {
            description: '若一直无视，组织度将缓慢提升',
        },
        duration: 50,
    },
    [PASSIVE_DEMAND_TYPES.INCOME_CRISIS]: {
        name: '收入危机',
        icon: 'TrendingDown',
        color: 'text-rose-300',
        bgColor: 'bg-rose-900/30',
        borderColor: 'border-rose-500/30',
        description: '人均收入无法覆盖生活成本',
        requirement: '提高工资、补贴或削减支出以恢复民生',
        failurePenalty: {
            description: '长期收入不足将把组织度推向极端',
        },
        duration: 60,
    },
    [PASSIVE_DEMAND_TYPES.LIVING_STANDARD]: {
        name: '改善生活水平',
        icon: 'Activity',
        color: 'text-sky-300',
        bgColor: 'bg-sky-900/30',
        borderColor: 'border-sky-500/30',
        description: '该阶层厌倦了长久的赤贫/贫困生活，要求改善民生',
        requirement: '提高该阶层生活水平至温饱以上，或通过改革改善其收入与保障',
        failurePenalty: {
            description: '若持续无视，组织度会快速攀升并触发更激烈的抗议',
        },
        duration: 70,
    },
};

/**
 * 分析阶层好感度变化因素
 * @param {string} stratumKey - 阶层键
 * @param {Object} context - 游戏上下文
 * @returns {Object} 好感度变化分析结果
 */
export function analyzeDissatisfactionSources(stratumKey, context) {
    const sources = [];
    const shortages = context.classShortages?.[stratumKey] || [];
    const approval = context.classApproval?.[stratumKey] ?? 50;
    const stratum = STRATA[stratumKey];

    // classLivingStandard[key] 是一个对象，包含 satisfactionRate、wealthRatio 等属性
    const livingStandardData = context.classLivingStandard?.[stratumKey];
    // 提取满足率作为生活水平指标
    const livingStandard = typeof livingStandardData === 'object' && livingStandardData !== null
        ? (livingStandardData.satisfactionRate ?? 1)
        : (livingStandardData ?? 1);
    const influence = context.classInfluence?.[stratumKey] || 0;
    const totalInfluence = context.totalInfluence || 0;
    // 计算影响力占比，确保不会除以0
    const influenceShare = totalInfluence > 0 ? influence / totalInfluence : 0;

    // 获取收入和人口数据
    // NOTE: classIncome/classExpense are stored as totals; UI converts them to per-day per-capita using dayScale.
    // Keep the dissatisfaction analysis consistent with the UI, otherwise tax burden can be underestimated.
    const safeDayScale = Math.max(context.dayScale ?? 1, 0.0001);
    const incomeTotalPerDay = (context.classIncome?.[stratumKey] || 0) / safeDayScale;
    const count = context.popStructure?.[stratumKey] || 1;
    let incomePerCapita = incomeTotalPerDay / Math.max(count, 1);
    // 失业者没有工作收入，用全社会加权平均工资作为按人奉献课奉献基数估算
    if (incomePerCapita <= 0 && stratumKey === 'unemployed') {
        const avgWage = calculateWeightedAverageWage(
            context.popStructure || {},
            context.market?.wages || {}
        );
        if (Number.isFinite(avgWage) && avgWage > 0) {
            incomePerCapita = avgWage;
        }
    }

    // ========== 正确计算奉献负担 ==========
    // 1. 按人奉献（数值）= 基础按人奉献 × 按人奉献倍率 × 征收效率修正（与 economy/taxes.js 保持一致）
    // 注意：实际征收还会受到“该阶层财富不足”的上限影响（无法从负资产里继续收取奉献）
    const headTaxMultiplier = context.taxPolicies?.headTaxRates?.[stratumKey] ?? 0.05;
    const effectiveTaxModifier = context.effectiveTaxModifier ?? 1;
    // [FIX] 使用实际人均收入而非 market.wages（岗位工资信号），与 simulation.js 保持一致
    const taxRatio = TAX_BASE_RATES?.HEAD_TAX_INCOME_RATIO || 1.0;
    let plannedHeadTaxPerCapita;
    if (headTaxMultiplier > 0) {
        const headIncomeBase = (Number.isFinite(incomePerCapita) && incomePerCapita > 0)
            ? incomePerCapita * taxRatio : 0;
        plannedHeadTaxPerCapita = headIncomeBase * headTaxMultiplier * effectiveTaxModifier;
    } else if (headTaxMultiplier < 0) {
        plannedHeadTaxPerCapita = headTaxMultiplier * effectiveTaxModifier;
    } else {
        plannedHeadTaxPerCapita = 0;
    }

    const wealthTotal = context.classWealth?.[stratumKey] ?? Infinity;
    const maxPerCapitaTax = Number.isFinite(wealthTotal)
        ? Math.max(0, wealthTotal) / Math.max(1, count)
        : Infinity;

    const headTaxPerCapita = plannedHeadTaxPerCapita >= 0
        ? Math.min(plannedHeadTaxPerCapita, maxPerCapitaTax)
        : plannedHeadTaxPerCapita;

    // 2. 交易奉献（估算）= 消费资源 × 资源价格 × 交易奉献率
    let tradeTaxPerCapita = 0;
    const resourceTaxRates = context.taxPolicies?.resourceTaxRates || {};
    const market = context.market || {};
    const needs = stratum?.needs || {};
    for (const [resource, perCapita] of Object.entries(needs)) {
        if (perCapita > 0) {
            const taxRate = resourceTaxRates[resource] || 0;
            const price = market?.prices?.[resource] || RESOURCES[resource]?.basePrice || 1;
            tradeTaxPerCapita += perCapita * price * taxRate;
        }
    }

    // 2b. [NEW] 产业奉献（业主阶层）和商路奉献（商人阶层）
    // Read actual paid amounts from classFinancialData (provided by Ledger)
    const finData = context.classFinancialData?.[stratumKey];
    const businessTaxTotal = finData?.expense?.businessTax || 0;
    const businessTaxPerCapita = businessTaxTotal / Math.max(1, count) / safeDayScale;
    const tariffTotal = finData?.expense?.tariffs || 0;
    const tariffPerCapita = tariffTotal / Math.max(1, count) / safeDayScale;

    // 3. 总奉献负担 = 按人奉献 + 交易奉献 + 产业奉献 + 商路奉献
    const totalTaxPerCapita = headTaxPerCapita + tradeTaxPerCapita + businessTaxPerCapita + tariffPerCapita;

    // 4. 奉献负担占收入的比例
    const taxBurdenRatio = incomePerCapita > 0 ? totalTaxPerCapita / incomePerCapita : 0;

    // 分析短缺原因
    const unaffordableItems = shortages.filter(s => s.reason === 'unaffordable');
    const outOfStockItems = shortages.filter(s => s.reason === 'outOfStock');

    // 奉献负担过重判断：奉献负担占收入超过50%
    const isTaxBurdenHigh = taxBurdenRatio > 0.5;

    if (isTaxBurdenHigh) {
        const contribution = Math.min(2, taxBurdenRatio * 3);
        // Build detail text with all tax components
        const taxParts = [`按人奉献: ${headTaxPerCapita.toFixed(1)}`, `交易奉献: ${tradeTaxPerCapita.toFixed(1)}`];
        if (businessTaxPerCapita > 0.01) taxParts.push(`产业奉献: ${businessTaxPerCapita.toFixed(1)}`);
        if (tariffPerCapita > 0.01) taxParts.push(`商路奉献: ${tariffPerCapita.toFixed(1)}`);
        const detailText = `奉献负担占收入 ${Math.round(taxBurdenRatio * 100)}%（${taxParts.join('，')}）`;
        sources.push({
            type: 'tax',
            icon: 'Percent',
            label: '奉献负担过重',
            detail: detailText,
            contribution,
            severity: taxBurdenRatio > 0.75 ? 'danger' : 'warning',
        });
    }

    // [REMOVED] 剥削性奉献比例的独立检测已删除
    // 原因：与 simulation.js 的奉献冲击计算逻辑不同步（simulation 使用 taxToWealthRatio 比例）
    // 改为在 approvalBreakdown 处理部分使用 simulation 已计算的 taxShockPenalty


    // ========== 区分基础需求和奢侈需求短缺 ==========
    // 获取该阶层的基础需求列表
    const basicNeeds = stratum?.needs || {};
    const basicNeedsList = new Set(Object.keys(basicNeeds));

    // 将短缺分为基础需求短缺和奢侈需求短缺
    const basicUnaffordable = unaffordableItems.filter(s => basicNeedsList.has(s.resource));
    const luxuryUnaffordable = unaffordableItems.filter(s => !basicNeedsList.has(s.resource));
    const basicOutOfStock = outOfStockItems.filter(s => basicNeedsList.has(s.resource));
    const luxuryOutOfStock = outOfStockItems.filter(s => !basicNeedsList.has(s.resource));

    // 基础需求买不起 - 高权重
    if (basicUnaffordable.length > 0) {
        const contribution = Math.min(1.5, basicUnaffordable.length * 0.4);
        sources.push({
            type: 'unaffordable_basic',
            icon: 'DollarSign',
            label: '基本物资买不起',
            detail: `${basicUnaffordable.length}种必需品买不起`,
            contribution,
            severity: basicUnaffordable.length >= 2 ? 'danger' : 'warning',
            resources: basicUnaffordable.map(s => getResourceName(s.resource)),
        });
    }

    // 奢侈需求受限 - 低权重（出现即提示，可区分买不起和缺货）
    const luxuryIssues = luxuryUnaffordable.length + luxuryOutOfStock.length;
    if (luxuryIssues > 0) {
        const contribution = Math.min(0.6, luxuryIssues * 0.12);
        const resources = [...luxuryUnaffordable, ...luxuryOutOfStock].map(s => getResourceName(s.resource));
        const detail = resources.length > 0
            ? `以下品质消费无法满足：${resources.join('、')}`
            : '品质消费受限';
        sources.push({
            type: 'unaffordable_luxury',
            icon: 'Sparkles',
            label: '生活品质受限',
            detail,
            contribution,
            severity: luxuryIssues >= 3 ? 'warning' : 'info',
            resources,
        });
    }

    // 基础需求市场缺货 - 高权重
    if (basicOutOfStock.length > 0) {
        const contribution = Math.min(2, basicOutOfStock.length * 0.6);
        sources.push({
            type: 'outOfStock_basic',
            icon: 'Package',
            label: '必需品缺货',
            detail: `${basicOutOfStock.length}种必需品缺货`,
            contribution,
            severity: basicOutOfStock.length >= 2 ? 'danger' : 'warning',
            resources: basicOutOfStock.map(s => getResourceName(s.resource)),
        });
    }

    // 奢侈需求市场缺货 - 极低权重（仅当有4种以上才算轻微不满）
    if (luxuryOutOfStock.length >= 4) {
        const contribution = Math.min(0.3, luxuryOutOfStock.length * 0.05);
        sources.push({
            type: 'outOfStock_luxury',
            icon: 'ShoppingBag',
            label: '奢侈品缺货',
            detail: `${luxuryOutOfStock.length}种奢侈品缺货`,
            contribution,
            severity: 'info',
            resources: luxuryOutOfStock.slice(0, 3).map(s => getResourceName(s.resource)),
        });
    }

    // 生活水平下降
    if (livingStandard < 0.7) {
        const contribution = Math.min(1, (1 - livingStandard) * 1.5);
        sources.push({
            type: 'livingStandard',
            icon: 'TrendingDown',
            label: '生活水平下降',
            detail: `当前 ${Math.round(livingStandard * 100)}%`,
            contribution,
            severity: livingStandard < 0.5 ? 'danger' : 'warning',
        });
    }

    // 奉献冲击（来自 simulation.js 的累积冲击机制）
    // 即使当前奉献比例已降低，累积冲击也会在一段时间内持续压低满意度
    const taxShockPenalty = context.taxShock?.[stratumKey] || 0;
    if (taxShockPenalty > 1) {
        const contribution = Math.min(2, taxShockPenalty / 8); // 约 16 点冲击≈满贡献
        sources.push({
            type: 'taxShock',
            icon: 'Zap',
            label: '奉献冲击（记仇）',
            detail: `近期奉献负担冲击：-${taxShockPenalty.toFixed(1)} 满意度（会逐渐衰减）`,
            contribution,
            severity: taxShockPenalty > 10 ? 'danger' : 'warning',
        });
    }

    // 临时事件效果（来自 useGameLoop -> processTimedEventEffects -> approvalModifiers）
    // 这部分是“短期波动”，不属于结构性短缺/奉献负担/生活水平
    const eventBonus = context.eventApprovalModifiers?.[stratumKey] || 0;
    if (eventBonus) {
        const contribution = Math.min(1.5, Math.abs(eventBonus) / 10);
        sources.push({
            type: 'event',
            icon: eventBonus < 0 ? 'AlertTriangle' : 'Sparkles',
            label: eventBonus < 0 ? '临时事件惩罚' : '临时事件加成',
            detail: `${eventBonus > 0 ? '+' : ''}${eventBonus.toFixed(1)}（随时间变化/结束）`,
            contribution,
            severity: eventBonus < -10 ? 'danger' : (eventBonus < 0 ? 'warning' : 'info'),
        });
    }

    // 政令/改革效果（立刻作用于最终值，不走惯性）
    const decreeBonus = context.decreeApprovalModifiers?.[stratumKey] || 0;
    if (decreeBonus) {
        const contribution = Math.min(1.5, Math.abs(decreeBonus) / 10);
        sources.push({
            type: 'decree',
            icon: decreeBonus < 0 ? 'ScrollText' : 'Scroll',
            label: decreeBonus < 0 ? '政令惩罚' : '政令加成',
            detail: `${decreeBonus > 0 ? '+' : ''}${decreeBonus.toFixed(1)}（持续生效）`,
            contribution,
            severity: decreeBonus < -10 ? 'danger' : (decreeBonus < 0 ? 'warning' : 'info'),
        });
    }

    // 权威全局惩罚：当权威不足时，simulation.js 会对所有阶层额外扣一段
    // 注意：这里展示的是“当前权威导致的估算惩罚”，方便解释“全体一起掉好感”
    const legitimacyApprovalModifier = context.legitimacyApprovalModifier || 0;
    if (legitimacyApprovalModifier < 0) {
        const contribution = Math.min(1.2, Math.abs(legitimacyApprovalModifier) / 15);
        sources.push({
            type: 'legitimacy',
            icon: 'Gavel',
            label: '权威不足',
            detail: `${legitimacyApprovalModifier.toFixed(1)}（全阶层惩罚）`,
            contribution,
            severity: legitimacyApprovalModifier < -10 ? 'danger' : 'warning',
        });
    }

    // 高影响力但低满意度（群体诉求）
    // 调试：打印关键参数
    debugLog('demands', `[Demands] ${stratumKey}: influenceShare=${influenceShare.toFixed(3)}, approval=${approval}, totalInfluence=${totalInfluence}, influence=${influence}`);
    if (influenceShare > 0.1 && approval < 40) {
        const contribution = Math.min(1, influenceShare * 2);
        sources.push({
            type: 'political',
            icon: 'Flag',
            label: '群体诉求',
            detail: `影响力 ${Math.round(influenceShare * 100)}%，满意度仅 ${Math.round(approval)}`,
            contribution,
            severity: 'warning',
        });
    }

    // ====== Approval breakdown (from simulation) ======
    // If simulation provides a per-stratum breakdown, use it to surface the *real* drivers.
    // This solves the "approval is low but Top3 is empty" issue by avoiding UI-side guessing.
    const approvalBill = context.approvalBreakdown?.[stratumKey];
    if (approvalBill) {
        // [NEW] 生活水平基础惩罚（温饱以下的阶层会受此影响）
        // livingStandardBase = targetApproval - 70，反映生活水平对目标满意度的影响
        // 基础值70是"温饱"水平，奢华=95，富裕=85，小康=75
        // 所以如果是温饱或以下，livingStandardBase 可能是0或负数
        if ((approvalBill.livingStandardBase || 0) < 0) {
            const val = approvalBill.livingStandardBase;
            sources.push({
                type: 'livingStandardBase',
                icon: 'Home',
                label: '生活水平不佳',
                detail: `生活水平使目标满意度${val.toFixed(1)}（温饱=0, 小康=+5, 富裕=+15, 奢华=+25）`,
                contribution: Math.min(1.8, Math.abs(val) / 12),
                severity: val < -10 ? 'danger' : 'warning',
            });
        }

        // [NEW] 满意度上限过低（由生活水平+名流负面效果决定）
        const effectiveCap = approvalBill.effectiveApprovalCap;
        if (effectiveCap != null && effectiveCap < 70 && approval < effectiveCap) {
            const isCoalitionCap = approvalBill.isCoalition && approvalBill.coalitionCapPenalty > 0;
            sources.push({
                type: 'lowApprovalCap',
                icon: 'TrendingDown',
                label: isCoalitionCap ? '联盟期望限制' : '满意度上限限制',
                detail: isCoalitionCap
                    ? `满意度被限制在 ${Number(effectiveCap).toFixed(0)}%（联盟成员想要更好的生活，提升生活水平可降低此惩罚）`
                    : `满意度被限制在 ${Number(effectiveCap).toFixed(0)}%（由生活水平+名流惩罚决定）`,
                contribution: Math.min(2.0, (70 - effectiveCap) / 20),
                severity: effectiveCap < 50 ? 'danger' : 'warning',
            });
        }

        // [NEW] 目标满意度与当前满意度的差距分析
        const targetFinal = approvalBill.targetApprovalFinal;
        if (targetFinal != null && approval < 50) {
            const gap = targetFinal - approval;
            if (gap > 5) {
                // 目标高于当前，正在恢复中（这是好消息，但说明需要时间）
                sources.push({
                    type: 'recoveringToTarget',
                    icon: 'ArrowUp',
                    label: '正在恢复中',
                    detail: `目标满意度 ${targetFinal.toFixed(0)}%，当前 ${approval.toFixed(0)}%（以2%/tick速度恢复）`,
                    contribution: 0.2,
                    severity: 'info',
                });
            } else if (gap < -5) {
                // 目标低于当前，正在下降中
                sources.push({
                    type: 'decliningToTarget',
                    icon: 'ArrowDown',
                    label: '满意度下降中',
                    detail: `目标满意度仅 ${targetFinal.toFixed(0)}%，当前 ${approval.toFixed(0)}%（将持续下降）`,
                    contribution: Math.min(1.5, Math.abs(gap) / 15),
                    severity: 'warning',
                });
            } else if (targetFinal < 40) {
                // 目标本身就很低
                sources.push({
                    type: 'lowTargetApproval',
                    icon: 'Target',
                    label: '目标满意度过低',
                    detail: `计算出的目标满意度仅 ${targetFinal.toFixed(0)}%（需改善生活水平或减少惩罚）`,
                    contribution: Math.min(1.8, (40 - targetFinal) / 15),
                    severity: targetFinal < 25 ? 'danger' : 'warning',
                });
            }
        }

        // Wealth trend
        if (Math.abs(approvalBill.wealthTrendBonus || 0) >= 0.5) {
            const val = approvalBill.wealthTrendBonus;
            sources.push({
                type: 'wealthTrend',
                icon: val < 0 ? 'TrendingDown' : 'TrendingUp',
                label: val < 0 ? '财富趋势恶化' : '财富趋势改善',
                detail: `${val > 0 ? '+' : ''}${val.toFixed(1)}（基于最近财富变化趋势）`,
                contribution: Math.min(1.4, Math.abs(val) / 10),
                severity: val < -8 ? 'danger' : (val < 0 ? 'warning' : 'info'),
            });
        }


        // Sustained needs bonus (this is usually positive; show it so player understands why target isn't even lower)
        if ((approvalBill.sustainedNeedsBonus || 0) >= 0.5) {
            const val = approvalBill.sustainedNeedsBonus;
            sources.push({
                type: 'sustainedNeeds',
                icon: 'CheckCircle',
                label: '连续满足奖励',
                detail: `+${val.toFixed(1)}（需求长期稳定满足）`,
                contribution: Math.min(0.6, val / 20),
                severity: 'info',
            });
        }

        // Poverty penalty (negative)
        if (Math.abs(approvalBill.povertyPenalty || 0) >= 0.5) {
            const val = approvalBill.povertyPenalty;
            sources.push({
                type: 'poverty',
                icon: 'Skull',
                label: '长期贫困惩罚',
                detail: `${val.toFixed(1)}（赤贫/贫困持续时间越久惩罚越大）`,
                contribution: Math.min(1.2, Math.abs(val) / 10),
                severity: val <= -15 ? 'danger' : 'warning',
            });
        }

        // Tax shock (already exists above but approvalBill is the exact applied number to currentApproval)
        if (Math.abs(approvalBill.taxShockPenalty || 0) >= 0.5) {
            const val = approvalBill.taxShockPenalty;
            sources.push({
                type: 'taxShockApplied',
                icon: 'Zap',
                label: '奉献冲击（当前扣减）',
                detail: `${val.toFixed(1)}（直接作用于当前满意度）`,
                contribution: Math.min(1.6, Math.abs(val) / 10),
                severity: val <= -10 ? 'danger' : 'warning',
            });
        }

        // [NEW] Unemployed penalty
        if (Math.abs(approvalBill.unemployedPenalty || 0) >= 0.5) {
            const val = approvalBill.unemployedPenalty;
            sources.push({
                type: 'unemployedPenalty',
                icon: 'UserX',
                label: '失业惩罚',
                detail: `${val.toFixed(1)}（失业人口占比过高导致的惩罚）`,
                contribution: Math.min(1.5, Math.abs(val) / 10),
                severity: val <= -10 ? 'danger' : 'warning',
            });
        }

        // [NEW] Luxury shortage penalty
        if (Math.abs(approvalBill.luxuryShortagePenalty || 0) >= 0.5) {
            const val = approvalBill.luxuryShortagePenalty;
            sources.push({
                type: 'luxuryShortage',
                icon: 'Sparkles',
                label: '奢侈品短缺惩罚',
                detail: `${val.toFixed(1)}（奢侈需求无法满足）`,
                contribution: Math.min(1.0, Math.abs(val) / 10),
                severity: val <= -10 ? 'warning' : 'info',
            });
        }

        // [NEW] 权威不足惩罚（权威不足）
        // [FIX] 只有当 context.legitimacyApprovalModifier < 0 时才显示，避免显示过时的惩罚信息
        // （因为 approvalBill.legitimacyPenalty 可能是基于 previousLegitimacy 计算的旧值）
        const currentLegitimacyPenalty = context.legitimacyApprovalModifier ?? 0;
        if (currentLegitimacyPenalty < -0.5) {
            sources.push({
                type: 'legitimacyPenalty',
                icon: 'ShieldOff',
                label: '权威不足惩罚',
                detail: `${currentLegitimacyPenalty.toFixed(1)}（联盟影响力不足40%，政府被视为非法）`,
                contribution: Math.min(1.5, Math.abs(currentLegitimacyPenalty) / 10),
                severity: 'danger',
            });
        }

        // [NEW] ShockCap - extremely high tax caused an approval cap
        if (approvalBill.shockCapApplied != null) {
            sources.push({
                type: 'shockCap',
                icon: 'Zap',
                label: '奉献冲击上限',
                detail: `满意度被限制在 ${Number(approvalBill.shockCapApplied).toFixed(0)}%（因高奉献冲击）`,
                contribution: 1.5,
                severity: 'danger',
            });
        }

        // Cap applied (living standard / official negative effects)
        if (approvalBill.capApplied != null) {
            // 联盟惩罚单独说明
            if (approvalBill.isCoalition && approvalBill.coalitionCapPenalty > 0) {
                sources.push({
                    type: 'approvalCap',
                    icon: 'MinusCircle',
                    label: '联盟期望压制',
                    detail: `上限 ${Number(approvalBill.capApplied).toFixed(0)}%（联盟成员想要更好的生活，生活水平越低期望差距越大）`,
                    contribution: 1.0,
                    severity: 'warning',
                });
            } else {
                sources.push({
                    type: 'approvalCap',
                    icon: 'MinusCircle',
                    label: '满意度上限压制',
                    detail: `上限 ${Number(approvalBill.capApplied).toFixed(0)}%（生活水平/名流惩罚导致）`,
                    contribution: 1.0,
                    severity: 'warning',
                });
            }
        }

        // [REMOVED] lowTargetApproval 检测已移至上方的目标满意度差距分析部分（第448行）

        // Inertia delta explains "why it keeps sliding" even after problem fixed
        if (Math.abs(approvalBill.inertiaDelta || 0) >= 0.2) {
            const val = approvalBill.inertiaDelta;
            sources.push({
                type: 'inertia',
                icon: 'Clock',
                label: '惯性调整（缓慢变化）',
                detail: `${val > 0 ? '+' : ''}${val.toFixed(2)}/tick（向目标值缓慢收敛）`,
                contribution: Math.min(0.5, Math.abs(val) * 2),
                severity: 'info',
            });
        }
    }

    // 检查是否只有正面因素（info severity）但好感度仍然很低
    const negativeSources = sources.filter(s => s.severity !== 'info');
    const hasOnlyPositiveSources = sources.length > 0 && negativeSources.length === 0;
    
    // 如果满意度低但目标高且只有正面因素，说明是"历史遗留问题正在修复"
    const targetApproval = approvalBill?.targetApprovalFinal;
    if (hasOnlyPositiveSources && approval < 50 && targetApproval != null && targetApproval > approval + 10) {
        sources.push({
            type: 'recovering_from_history',
            icon: 'RefreshCw',
            label: '历史遗留问题修复中',
            detail: `好感度 ${approval.toFixed(0)}% 正在向目标 ${targetApproval.toFixed(0)}% 恢复。之前的负面因素已消除，但惯性恢复需要时间。`,
            contribution: 0.3,
            severity: 'info',
        });
    }
    
    // 如果满意度极低但没有识别到具体来源，给一个兜底解释
    // 这通常意味着：满意度被其它系统压低（例如长期惯性、隐藏惩罚、未纳入本分析的机制）
    // 或者数值处在阈值边缘但仍造成了长期低满意度。
    if (negativeSources.length === 0 && approval < 25 && (targetApproval == null || targetApproval <= approval + 10)) {
        sources.push({
            type: 'unknown_low_approval',
            icon: 'HelpCircle',
            label: '满意度过低（来源未被分类）',
            detail: '当前系统未在"短缺/奉献负担/生活水平/事件/政令/权威/奉献冲击"中识别到直接原因。满意度可能来自长期惯性、财富趋势、失业惩罚、或其它事件链的间接影响。',
            contribution: Math.min(2, (25 - approval) / 10),
            severity: approval < 10 ? 'danger' : 'warning',
        });
    }
    // 按贡献度排序
    sources.sort((a, b) => b.contribution - a.contribution);

    return {
        sources,
        totalContribution: sources.reduce((sum, s) => sum + s.contribution, 0),
        hasIssues: sources.length > 0,
    };
}

/**
 * 生成诉求
 * @param {string} stratumKey - 阶层键
 * @param {Object} context - 游戏上下文
 * @returns {Array} 诉求列表
 */
export function generateDemands(stratumKey, context) {
    const demands = [];
    const currentDay = context.daysElapsed || 0;
    const analysis = analyzeDissatisfactionSources(stratumKey, context);
    const shortages = context.classShortages?.[stratumKey] || [];
    const taxMultiplier = context.taxPolicies?.[stratumKey]?.multiplier ?? 1;
    const stratumName = STRATA[stratumKey]?.name || stratumKey;

    // 检查是否已有该类型的诉求
    const existingDemands = context.activeDemands?.[stratumKey] || [];
    const hasDemandType = (type) => existingDemands.some(d => d.type === type);

    // 奉献比例过高导致买不起 -> 减少奉献诉求
    const unaffordableCount = shortages.filter(s => s.reason === 'unaffordable').length;
    if (unaffordableCount > 0 && taxMultiplier > 1 && !hasDemandType(DEMAND_TYPE.TAX_RELIEF)) {
        const config = DEMAND_CONFIG[DEMAND_TYPE.TAX_RELIEF];
        demands.push({
            id: `demand_${stratumKey}_taxrelief_${currentDay}`,
            type: DEMAND_TYPE.TAX_RELIEF,
            stratumKey,
            stratumName,
            createdDay: currentDay,
            deadline: currentDay + config.duration,
            targetTaxMultiplier: 1.0,
            daysRequired: 10,
            daysMet: 0,
            ...config,
        });
    }

    // 市场缺货 -> 物资诉求
    const outOfStockItems = shortages.filter(s => s.reason === 'outOfStock');
    if (outOfStockItems.length > 0 && !hasDemandType(DEMAND_TYPE.RESOURCE)) {
        const config = DEMAND_CONFIG[DEMAND_TYPE.RESOURCE];
        demands.push({
            id: `demand_${stratumKey}_resource_${currentDay}`,
            type: DEMAND_TYPE.RESOURCE,
            stratumKey,
            stratumName,
            createdDay: currentDay,
            deadline: currentDay + config.duration,
            missingResources: outOfStockItems.map(s => s.resource),
            ...config,
        });
    }

    // 零奉献比例仍买不起生存物资 -> 补贴诉求
    if (unaffordableCount > 0 && taxMultiplier <= 1 && !hasDemandType(DEMAND_TYPE.SUBSIDY)) {
        const config = DEMAND_CONFIG[DEMAND_TYPE.SUBSIDY];
        demands.push({
            id: `demand_${stratumKey}_subsidy_${currentDay}`,
            type: DEMAND_TYPE.SUBSIDY,
            stratumKey,
            stratumName,
            createdDay: currentDay,
            deadline: currentDay + config.duration,
            subsidyPerPop: 5,
            ...config,
        });
    }

    // 高影响力低满意度 -> 群体诉求
    const influence = context.classInfluence?.[stratumKey] || 0;
    const totalInfluence = context.totalInfluence || 1;
    const influenceShare = influence / totalInfluence;
    const approval = context.classApproval?.[stratumKey] ?? 50;

    if (influenceShare > 0.15 && approval < 35 && !hasDemandType(DEMAND_TYPE.POLITICAL)) {
        const config = DEMAND_CONFIG[DEMAND_TYPE.POLITICAL];
        demands.push({
            id: `demand_${stratumKey}_political_${currentDay}`,
            type: DEMAND_TYPE.POLITICAL,
            stratumKey,
            stratumName,
            createdDay: currentDay,
            deadline: currentDay + config.duration,
            ...config,
        });
    }

    demands.forEach(d => trackDemandGenerate(d.type, stratumKey));
    return demands;
}

/**
 * 检查诉求是否已满足
 * @param {Object} demand - 诉求对象
 * @param {Object} context - 游戏上下文
 * @returns {Object} { fulfilled: boolean, progress: number }
 */
export function checkDemandFulfillment(demand, context) {
    const { type, stratumKey } = demand;

    switch (type) {
        case DEMAND_TYPE.TAX_RELIEF: {
            const taxMultiplier = context.taxPolicies?.[stratumKey]?.multiplier ?? 1;
            const isMet = taxMultiplier <= (demand.targetTaxMultiplier || 1);
            const daysMet = isMet ? (demand.daysMet || 0) + 1 : 0;
            const daysRequired = demand.daysRequired || 10;
            return {
                fulfilled: daysMet >= daysRequired,
                progress: Math.min(1, daysMet / daysRequired),
                currentValue: taxMultiplier,
                targetValue: demand.targetTaxMultiplier || 1,
                daysMet,
            };
        }

        case DEMAND_TYPE.RESOURCE: {
            const missingResources = demand.missingResources || [];
            const shortages = context.classShortages?.[stratumKey] || [];
            const stillMissing = missingResources.filter(r =>
                shortages.some(s => s.resource === r && s.reason === 'outOfStock')
            );
            return {
                fulfilled: stillMissing.length === 0,
                progress: 1 - (stillMissing.length / Math.max(1, missingResources.length)),
                stillMissing,
            };
        }

        case DEMAND_TYPE.SUBSIDY: {
            // 补贴诉求需要玩家主动执行补贴行动
            // 这里简化处理：如果该阶层满意度提升到50以上，视为满足
            const approval = context.classApproval?.[stratumKey] ?? 0;
            return {
                fulfilled: approval >= 50,
                progress: Math.min(1, approval / 50),
                currentApproval: approval,
            };
        }

        case DEMAND_TYPE.POLITICAL: {
            // 群体诉求需要特定章程或满意度达标
            const approval = context.classApproval?.[stratumKey] ?? 0;
            return {
                fulfilled: approval >= 55,
                progress: Math.min(1, approval / 55),
                currentApproval: approval,
            };
        }

        default:
            return { fulfilled: false, progress: 0 };
    }
}

/**
 * 评估所有诉求状态
 * @param {Object} activeDemands - 各阶层的活跃诉求 { [stratumKey]: [demands] }
 * @param {Object} context - 游戏上下文
 * @returns {Object} { completed, failed, remaining, updated }
 */
export function evaluateDemands(activeDemands, context) {
    const currentDay = context.daysElapsed || 0;
    const completed = [];
    const failed = [];
    const remaining = {};

    Object.entries(activeDemands || {}).forEach(([stratumKey, demands]) => {
        if (!Array.isArray(demands)) return;

        const stratumRemaining = [];

        demands.forEach(demand => {
            // 检查是否过期
            if (currentDay >= demand.deadline) {
                const result = checkDemandFulfillment(demand, context);
                if (result.fulfilled) {
                    completed.push({ ...demand, result });
                    trackDemandComplete(demand.type, currentDay - (demand.createdDay || 0));
                } else {
                    failed.push({ ...demand, result });
                    trackDemandFail(demand.type);
                }
                return;
            }

            // 检查是否提前完成
            const result = checkDemandFulfillment(demand, context);
            if (result.fulfilled) {
                completed.push({ ...demand, result });
                trackDemandComplete(demand.type, currentDay - (demand.createdDay || 0));
                return;
            }

            // 更新进度后保留
            stratumRemaining.push({
                ...demand,
                currentProgress: result.progress,
                // 更新特定类型的状态
                ...(demand.type === DEMAND_TYPE.TAX_RELIEF ? { daysMet: result.daysMet } : {}),
            });
        });

        if (stratumRemaining.length > 0) {
            remaining[stratumKey] = stratumRemaining;
        }
    });

    return { completed, failed, remaining };
}

/**
 * 计算诉求剩余天数
 * @param {Object} demand - 诉求对象
 * @param {number} currentDay - 当前天数
 * @returns {number} 剩余天数
 */
export function getDemandRemainingDays(demand, currentDay) {
    if (!demand) return 0;
    return Math.max(0, (demand.deadline || 0) - currentDay);
}

export default {
    DEMAND_TYPE,
    DEMAND_CONFIG,
    analyzeDissatisfactionSources,
    generateDemands,
    checkDemandFulfillment,
    evaluateDemands,
    getDemandRemainingDays,
};
