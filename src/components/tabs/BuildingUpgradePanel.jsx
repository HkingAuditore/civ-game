import React, { useMemo, useRef, useCallback, useState, useEffect } from 'react';
import { Icon } from '../common/UIComponents';
import { RESOURCES, STRATA, TAX_BASE_RATES } from '../../config';
import { calculateSilverCost } from '../../utils/economy';
import { formatNumberShortCN } from '../../utils/numberFormat';
import { BUILDING_UPGRADES, getUpgradeCost, getMaxUpgradeLevel, getBuildingEffectiveConfig } from '../../config/buildingUpgrades';
import { getBuildingLevelDistribution, canBuildingUpgrade, getUpgradeCountAtOrAboveLevel, areUpgradeInputsUnlocked } from '../../utils/buildingUpgradeUtils';
import { getBuildingCostGrowthFactor, getBuildingUpgradeCostMultiplier } from '../../config/difficulty';

// 长按阈值（毫秒）
const LONG_PRESS_THRESHOLD = 600;

/**
 * 长按按钮组件 - 带进度条动画
 */
const LongPressButton = ({
    onClick,
    onLongPress,
    disabled,
    className,
    title,
    children,
    variant = 'upgrade'
}) => {
    const timerRef = useRef(null);
    const isLongPressRef = useRef(false);
    const [pressing, setPressing] = useState(false);
    const [progress, setProgress] = useState(0);
    const animationRef = useRef(null);
    const startTimeRef = useRef(0);

    const startPress = useCallback(() => {
        if (disabled) return;
        isLongPressRef.current = false;
        setPressing(true);
        startTimeRef.current = Date.now();

        const animate = () => {
            const elapsed = Date.now() - startTimeRef.current;
            const prog = Math.min(100, (elapsed / LONG_PRESS_THRESHOLD) * 100);
            setProgress(prog);

            if (prog < 100) {
                animationRef.current = requestAnimationFrame(animate);
            } else {
                isLongPressRef.current = true;
                onLongPress?.();
                setPressing(false);
                setProgress(0);
            }
        };
        animationRef.current = requestAnimationFrame(animate);
    }, [disabled, onLongPress]);

    const endPress = useCallback(() => {
        if (animationRef.current) {
            cancelAnimationFrame(animationRef.current);
            animationRef.current = null;
        }

        if (pressing && !isLongPressRef.current && !disabled) {
            onClick?.();
        }

        setPressing(false);
        setProgress(0);
    }, [disabled, onClick, pressing]);

    const cancelPress = useCallback(() => {
        if (animationRef.current) {
            cancelAnimationFrame(animationRef.current);
            animationRef.current = null;
        }
        setPressing(false);
        setProgress(0);
    }, []);

    useEffect(() => {
        return () => {
            if (animationRef.current) {
                cancelAnimationFrame(animationRef.current);
            }
        };
    }, []);

    const progressColor = variant === 'upgrade' ? 'bg-white/30' : 'bg-white/30';

    return (
        <button
            onMouseDown={startPress}
            onMouseUp={endPress}
            onMouseLeave={cancelPress}
            onTouchStart={(e) => { e.preventDefault(); startPress(); }}
            onTouchEnd={(e) => { e.preventDefault(); endPress(); }}
            onTouchCancel={cancelPress}
            disabled={disabled}
            className={`relative overflow-hidden select-none transition-all duration-150 ${className} ${pressing ? 'scale-95 brightness-110' : ''
                }`}
            title={title}
        >
            {pressing && (
                <div
                    className={`absolute inset-0 ${progressColor}`}
                    style={{ width: `${progress}%` }}
                />
            )}
            <span className="relative z-10 flex items-center justify-center gap-1">
                {children}
            </span>
        </button>
    );
};

/**
 * 建筑升级面板组件 - 时代主题色版
 */
const MIN_ROLE_WAGE = 0.1;

/**
 * 获取角色的市场工资（直接从 market.wages 获取）
 * 这是 simulation.js 计算后的真实平均工资
 */
const getMarketWage = (role, market = {}) => {
    const wageFromMarket = market?.wages?.[role];
    if (Number.isFinite(wageFromMarket) && wageFromMarket > 0) {
        return wageFromMarket;
    }
    // Fallback: 使用阶层起始财富估算
    const starting = STRATA[role]?.startingWealth;
    if (Number.isFinite(starting) && starting > 0) {
        return Math.max(MIN_ROLE_WAGE, starting / 40);
    }
    return MIN_ROLE_WAGE;
};

/**
 * 计算每个角色的真实收入
 * 雇员收入 = 市场工资 × wagePressure（基于建筑利润空间）
 * 业主收入 = (产出价值 - 投入成本 - 营业奉献 - 其他雇员工资) / 业主岗位数
 */
const getRoleIncomesForConfig = (config, building, market, taxPolicies = {}) => {
    // 使用升级后的 owner（如果有），否则使用基础建筑的 owner
    const ownerKey = config?.owner || building?.owner;
    const jobEntries = Object.entries(config.jobs || {}).filter(([, slots]) => Number.isFinite(slots) && slots > 0);
    if (jobEntries.length === 0) return {};

    const getResourcePrice = (key) => {
        if (!key || key === 'silver') return 1;
        return market?.prices?.[key] ?? (RESOURCES[key]?.basePrice || 0);
    };

    // 计算产出价值和投入成本
    const outputValue = Object.entries(config.output || {}).reduce(
        (sum, [res, val]) => sum + getResourcePrice(res) * val, 0
    );
    const inputValue = Object.entries(config.input || {}).reduce(
        (sum, [res, val]) => sum + getResourcePrice(res) * val, 0
    );

    // 营业奉献 WYSIWYG：正值=直接奉献比例，负值=每栋固定补贴
    const businessTaxRate = taxPolicies?.businessTaxRates?.[building.id] ?? (TAX_BASE_RATES?.BUSINESS_TAX_REVENUE_RATIO || 0.03);
    const businessTax = businessTaxRate < 0
        ? businessTaxRate
        : Math.max(0, outputValue) * businessTaxRate;

    // 计算可用于支付工资的利润空间
    const valueAvailableForLabor = Math.max(0, outputValue - inputValue - businessTax);

    // 计算非业主雇员的基础工资成本（基于市场工资）
    let nonOwnerWageCostBase = 0;
    jobEntries.forEach(([role, slots]) => {
        if (role === ownerKey) return; // 跳过业主
        const wage = getMarketWage(role, market);
        nonOwnerWageCostBase += wage * slots;
    });

    // 计算工资压力系数（与 simulation.js 逻辑一致）
    // wagePressure = 基于利润空间和工资需求的比值
    let wagePressure = 1;
    if (nonOwnerWageCostBase > 0) {
        const wageCoverage = valueAvailableForLabor / nonOwnerWageCostBase;
        if (!Number.isFinite(wageCoverage)) {
            wagePressure = 1;
        } else if (wageCoverage >= 1) {
            // 利润充足，工资可以上浮（最高1.4倍）
            wagePressure = Math.min(1.4, 1 + (wageCoverage - 1) * 0.35);
        } else {
            // 利润不足，工资会下调（最低0.65倍）
            wagePressure = Math.max(0.65, 1 - (1 - wageCoverage) * 0.5);
        }
    }

    // 按调整后的工资重新计算雇员工资总和
    let actualNonOwnerWageCost = 0;
    jobEntries.forEach(([role, slots]) => {
        if (role === ownerKey) return;
        const wage = getMarketWage(role, market) * wagePressure;
        actualNonOwnerWageCost += wage * slots;
    });

    // 业主每座建筑的利润 = 产出 - 投入 - 营业奉献 - 实际雇员工资
    const ownerProfitPerBuilding = outputValue - inputValue - businessTax - actualNonOwnerWageCost;
    const ownerSlots = config.jobs?.[ownerKey] || 0;
    const ownerIncomePerSlot = ownerSlots > 0 ? ownerProfitPerBuilding / ownerSlots : 0;

    const result = {};
    jobEntries.forEach(([role]) => {
        const isOwner = role === ownerKey;
        // 雇员收入 = 市场工资 × wagePressure
        const income = isOwner ? ownerIncomePerSlot : getMarketWage(role, market) * wagePressure;

        result[role] = {
            income: parseFloat(income.toFixed(2)),
            isOwner,
        };
    });

    return result;
};

export const BuildingUpgradePanel = ({
    building,
    count,
    epoch = 0,
    upgradeLevels = {},
    resources,
    market = {},
    taxPolicies = {},
    popStructure = {},
    classFinancialData = {},
    buildingFinancialData = {},
    onUpgrade,
    onDowngrade,
    onBatchUpgrade,
    onBatchDowngrade,
    gameState,
}) => {
    const buildingId = building?.id;
    const maxLevel = getMaxUpgradeLevel(buildingId);

    // Get dynamic growth factor
    const difficulty = gameState?.difficulty || 'normal';
    const growthFactor = getBuildingCostGrowthFactor(difficulty);
    const upgradeMultiplier = getBuildingUpgradeCostMultiplier(difficulty);

    if (!canBuildingUpgrade(buildingId) || count <= 0) {
        return null;
    }

    const distributionKey = JSON.stringify(upgradeLevels);
    const levelDistribution = useMemo(() => {
        return getBuildingLevelDistribution(buildingId, count, upgradeLevels);
    }, [buildingId, count, distributionKey]);

    const upgradeConfigs = BUILDING_UPGRADES[buildingId] || [];

    // 检查升级是否因资源未解锁被阻止
    const isUpgradeLockedByResource = (fromLevel) => {
        const techsUnlocked = gameState?.techsUnlocked || [];
        const { unlocked, missingResources } = areUpgradeInputsUnlocked(
            buildingId, fromLevel + 1, epoch, techsUnlocked
        );
        return { locked: !unlocked, missingResources };
    };

    // 检查是否可以升级（市场库存+银币都足够）
    const canAffordUpgrade = (fromLevel) => {
        // 计算已有的同等级或更高升级数量，用于成本递增
        // existingUpgradeCount passes fromLevel + 1. Correct.
        const existingUpgradeCount = getUpgradeCountAtOrAboveLevel(fromLevel + 1, count, upgradeLevels);
        const baseCost = getUpgradeCost(buildingId, fromLevel + 1, existingUpgradeCount, growthFactor);
        const cost = {};
        if (baseCost) {
            Object.entries(baseCost).forEach(([res, val]) => {
                cost[res] = Math.ceil(val * upgradeMultiplier);
            });
        }
        if (!cost) return false;

        const hasMaterials = Object.entries(cost).every(([resource, amount]) => {
            if (resource === 'silver') return true;
            return (resources[resource] || 0) >= amount;
        });
        if (!hasMaterials) return false;

        let silverCost = 0;
        for (const [resource, amount] of Object.entries(cost)) {
            if (resource === 'silver') {
                silverCost += amount;
            } else {
                const marketPrice = market?.prices?.[resource] || 1;
                silverCost += amount * marketPrice;
            }
        }

        return (resources.silver || 0) >= silverCost;
    };

    const formatAmount = (value) => {
        return formatNumberShortCN(value, { decimals: 1 });
    };

    // 渲染等级指示器（星星图标）
    const renderLevelIndicator = (level) => {
        return (
            <div className="flex items-center gap-0.5">
                {Array.from({ length: maxLevel + 1 }).map((_, i) => (
                    <Icon
                        key={i}
                        name={i <= level ? "Star" : "Star"}
                        size={12}
                        className={i <= level
                            ? 'text-amber-400 fill-amber-400'
                            : 'text-gray-600'
                        }
                    />
                ))}
            </div>
        );
    };

    // 渲染资源标签
    const ResourceTag = ({ icon, value, name, color = 'gray', size = 'sm' }) => {
        const sizeClass = size === 'sm' ? 'text-xs px-1.5 py-0.5' : 'text-xs px-2 py-1';
        const colorClasses = {
            green: 'bg-emerald-900/40 text-emerald-300 border-emerald-700/50',
            red: 'bg-rose-900/40 text-rose-300 border-rose-700/50',
            blue: 'bg-sky-900/40 text-sky-300 border-sky-700/50',
            yellow: 'bg-amber-900/40 text-amber-300 border-amber-700/50',
            gray: 'bg-gray-800/60 text-gray-300 border-gray-600/50',
        };

        return (
            <span className={`inline-flex items-center gap-1 rounded border ${colorClasses[color]} ${sizeClass}`}>
                <Icon name={icon} size={size === 'sm' ? 10 : 12} />
                {name && <span className="opacity-90">{name}</span>}
                <span className="font-mono ml-0.5">{value}</span>
            </span>
        );
    };

    // 渲染等级配置（升级后的效果）
    const renderLevelConfig = (levelNum) => {
        const config = getBuildingEffectiveConfig(building, levelNum);
        const hasOutput = Object.keys(config.output || {}).length > 0;
        const hasInput = Object.keys(config.input || {}).length > 0;
        const jobEntries = Object.entries(config.jobs || {});
        const hasJobs = jobEntries.length > 0;
        const incomeEstimates = hasJobs
            ? getRoleIncomesForConfig(config, building, market, taxPolicies)
            : {};

        return (
            <div className="space-y-2">
                {hasOutput && (
                    <div>
                        <div className="text-xs text-emerald-300 uppercase tracking-wider mb-0.5">产出</div>
                        <div className="flex flex-wrap gap-1.5">
                            {Object.entries(config.output || {}).map(([key, val]) => (
                                <ResourceTag
                                    key={`out-${key}`}
                                    icon={RESOURCES[key]?.icon || 'Box'}
                                    name={RESOURCES[key]?.name || key}
                                    value={`+${val}`}
                                    color="green"
                                />
                            ))}
                        </div>
                    </div>
                )}
                {hasInput && (
                    <div>
                        <div className="text-xs text-rose-300 uppercase tracking-wider mb-0.5">输入/消耗</div>
                        <div className="flex flex-wrap gap-1.5">
                            {Object.entries(config.input || {}).map(([key, val]) => (
                                <ResourceTag
                                    key={`in-${key}`}
                                    icon={RESOURCES[key]?.icon || 'Box'}
                                    name={RESOURCES[key]?.name || key}
                                    value={`-${val}`}
                                    color="red"
                                />
                            ))}
                        </div>
                    </div>
                )}
                {hasJobs && (
                    <div>
                        <div className="text-xs text-sky-300 uppercase tracking-wider mb-0.5">岗位</div>
                        <div className="space-y-1">
                            {jobEntries.map(([key, val]) => {
                                const incomeInfo = incomeEstimates[key];
                                // 使用建筑实际支付的工资，而非全局人均收入
                                const income = incomeInfo?.income ?? getMarketWage(key, market);
                                const isOwner = incomeInfo?.isOwner ?? false;
                                return (
                                    <div
                                        key={`job-${key}`}
                                        className="flex items-center justify-between text-xs rounded border border-sky-800/50 bg-sky-900/30 px-2 py-1"
                                    >
                                        <div className="flex items-center gap-1 text-sky-100">
                                            <Icon name={STRATA[key]?.icon || 'User'} size={12} />
                                            <span>{STRATA[key]?.name || key}</span>
                                            {isOwner && (
                                                <span className="text-xs text-amber-400 bg-amber-900/40 px-1 py-0.5 rounded">业主</span>
                                            )}
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <span className="font-mono text-blue-200">×{val}</span>
                                            <span className={`inline-flex items-center gap-0.5 ${income < 0 ? 'text-red-400' : isOwner ? 'text-amber-300' : 'text-yellow-300'}`}>
                                                <Icon name="Wallet" size={10} />
                                                {income.toFixed(2)}
                                                <Icon name="Coins" size={10} className="text-yellow-200" />
                                            </span>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}
                {!hasOutput && !hasInput && !hasJobs && (
                    <span className="text-xs text-gray-500">基础效果</span>
                )}
            </div>
        );
    };

    // 升级费用
    const renderUpgradeCost = (cost) => {
        if (!cost) return null;

        const hasMaterials = Object.entries(cost).every(([resource, amount]) => {
            if (resource === 'silver') return true;
            return (resources[resource] || 0) >= amount;
        });

        let silverCost = 0;
        const costBreakdown = [];
        for (const [resource, amount] of Object.entries(cost)) {
            if (resource === 'silver') {
                silverCost += amount;
            } else {
                const marketPrice = market?.prices?.[resource] || 1;
                const currentAmount = resources[resource] || 0;
                const resAvailable = currentAmount >= amount;
                silverCost += amount * marketPrice;
                costBreakdown.push({
                    resource,
                    amount,
                    currentAmount,
                    price: marketPrice,
                    available: resAvailable
                });
            }
        }

        const hasSilver = (resources.silver || 0) >= silverCost;
        const canAfford = hasMaterials && hasSilver;

        return (
            <div className="space-y-2">
                <div className="text-xs text-gray-400 uppercase tracking-wider">升级所需资源</div>
                <p className="text-xs text-gray-500">
                    需要一次性采购下列资源并支付银币，才能完成该档升级。
                </p>
                <div className="flex flex-wrap gap-1.5">
                    {costBreakdown.map(({ resource, amount, currentAmount, available }) => (
                        <span
                            key={resource}
                            className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-xs border ${available
                                ? 'bg-gray-800/60 text-gray-300 border-gray-600/50'
                                : 'bg-red-900/40 text-red-300 border-red-700/50'
                                }`}
                            title={available ? `库存充足：${currentAmount}` : `库存不足：拥有 ${currentAmount}，需求 ${amount}`}
                        >
                            <Icon name={RESOURCES[resource]?.icon || 'Box'} size={10} />
                            <span className="opacity-90">{RESOURCES[resource]?.name || resource}</span>
                            <span className="font-mono ml-0.5">{formatAmount(amount)}</span>
                            <span className="font-mono text-xs opacity-70 ml-0.5">
                                ({formatAmount(Math.floor(currentAmount))}/{formatAmount(amount)})
                            </span>
                        </span>
                    ))}
                </div>
                <div className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1 text-gray-300">
                        <Icon name="Coins" size={12} className="text-yellow-400" />
                        银币合计
                    </span>
                    <span className={`font-mono font-semibold ${canAfford ? 'text-emerald-300' : 'text-red-300'}`}>
                        {formatAmount(silverCost)}
                    </span>
                </div>
                {!canAfford && (
                    <p className="text-xs text-red-300">
                        库存或银币不足。
                    </p>
                )}
            </div>
        );
    };

    const [batchAmounts, setBatchAmounts] = useState({});

    const handleUpgradeOne = (levelNum) => {
        const batch = batchAmounts[levelNum] || 1;
        if (batch <= 1) {
            onUpgrade?.(levelNum);
        } else {
            onBatchUpgrade?.(levelNum, batch);
        }
    };

    const handleDowngradeOne = (levelNum) => {
        const batch = batchAmounts[levelNum] || 1;
        if (batch <= 1) {
            onDowngrade?.(levelNum);
        } else {
            onBatchDowngrade?.(levelNum, batch);
        }
    };

    const handleUpgradeAll = (levelNum, levelCount) => {
        onBatchUpgrade?.(levelNum, levelCount);
    };

    const handleDowngradeAll = (levelNum, levelCount) => {
        onBatchDowngrade?.(levelNum, levelCount);
    };

    return (
        <div className="bg-gray-900/50 p-3 rounded-lg border border-gray-700/80">
            {/* 标题栏 - 使用时代主题色 */}
            <h4 className="text-xs font-semibold text-gray-300 mb-3 flex items-center gap-1.5 font-decorative">
                <Icon name="ArrowUpCircle" size={16} />
                建筑升级
                <span className="ml-auto text-xs text-gray-500 font-normal">共 {count} 座 · 长按批量</span>
            </h4>

            {/* 等级列表 */}
            <div className="space-y-2">
                {Array.from({ length: maxLevel + 1 }).map((_, levelNum) => {
                    const levelCount = levelDistribution[levelNum] || 0;
                    const levelName = levelNum === 0
                        ? '基础'
                        : upgradeConfigs[levelNum - 1]?.name || `等级 ${levelNum}`;

                    const canUpgradeThis = levelNum < maxLevel && canAffordUpgrade(levelNum) && levelCount > 0;
                    const canDowngradeThis = levelNum > 0 && levelCount > 0;
                    const { locked: resourceLocked, missingResources: lockedResources } = levelNum < maxLevel
                        ? isUpgradeLockedByResource(levelNum)
                        : { locked: false, missingResources: [] };
                    const isUpgradeBlocked = resourceLocked && levelNum < maxLevel;
                    // 计算已有的同等级或更高升级数量，用于成本递增显示
                    const existingUpgradeCount = getUpgradeCountAtOrAboveLevel(levelNum + 1, count, upgradeLevels);
                    const baseUpgradeCost = levelNum < maxLevel ? getUpgradeCost(buildingId, levelNum + 1, existingUpgradeCount, growthFactor) : null;
                    const upgradeCost = {};
                    if (baseUpgradeCost) {
                        Object.entries(baseUpgradeCost).forEach(([res, val]) => {
                            upgradeCost[res] = Math.ceil(val * upgradeMultiplier);
                        });
                    }
                    const isActive = levelCount > 0;

                    return (
                        <div
                            key={levelNum}
                            className={`rounded-lg border transition-all ${isActive
                                ? 'bg-gray-800/50 border-gray-600/60'
                                : 'bg-gray-900/30 border-gray-800/40 opacity-40'
                                }`}
                        >
                            {/* 等级头部 */}
                            <div className="flex items-center justify-between p-2">
                                <div className="flex items-center gap-2">
                                    {renderLevelIndicator(levelNum)}
                                    <span className="text-xs font-medium text-gray-200">{levelName}</span>
                                    {levelCount > 0 && (
                                        <span className="px-1.5 py-0.5 rounded text-xs font-bold text-amber-400 bg-amber-900/40">
                                            ×{levelCount}
                                        </span>
                                    )}
                                    {levelCount === 0 && (
                                        <span className="px-1.5 py-0.5 rounded text-xs font-bold text-blue-300 bg-blue-900/30 border border-blue-700/40">
                                            预览
                                        </span>
                                    )}
                                </div>

                                {/* 操作按钮 */}
                                <div className="flex gap-1 items-center">
                                    {levelCount > 0 && levelNum < maxLevel && (
                                        <>
                                            <input
                                                type="number"
                                                min={1}
                                                max={levelCount}
                                                value={batchAmounts[levelNum] || 1}
                                                onChange={e => {
                                                    const v = Math.max(1, Math.min(levelCount, parseInt(e.target.value) || 1));
                                                    setBatchAmounts(prev => ({ ...prev, [levelNum]: v }));
                                                }}
                                                className="w-12 h-7 rounded bg-gray-800/80 border border-gray-600/60 text-center text-xs font-mono text-gray-200 focus:outline-none focus:border-emerald-500/60"
                                                title="指定升级数量"
                                            />
                                            <LongPressButton
                                                onClick={() => handleUpgradeOne(levelNum)}
                                                onLongPress={() => handleUpgradeAll(levelNum, levelCount)}
                                                disabled={!canUpgradeThis || isUpgradeBlocked}
                                                variant="upgrade"
                                                className={`w-8 h-7 rounded text-sm font-bold ${canUpgradeThis && !isUpgradeBlocked
                                                    ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                                                    : 'bg-gray-700/50 text-gray-500 cursor-not-allowed'
                                                    }`}
                                                title={isUpgradeBlocked
                                                    ? `需要的输入资源尚未解锁：${lockedResources.map(r => RESOURCES[r]?.name || r).join('、')}`
                                                    : `单击升${batchAmounts[levelNum] || 1}座 / 长按全部`}
                                            >
                                                <Icon name="ChevronUp" size={14} />
                                            </LongPressButton>
                                        </>
                                    )}
                                    {canDowngradeThis && (
                                        <LongPressButton
                                            onClick={() => handleDowngradeOne(levelNum)}
                                            onLongPress={() => handleDowngradeAll(levelNum, levelCount)}
                                            disabled={false}
                                            variant="downgrade"
                                            className="w-8 h-7 rounded text-sm font-bold bg-rose-600 hover:bg-rose-500 text-white"
                                            title="单击-1 / 长按全部"
                                        >
                                            <Icon name="ChevronDown" size={14} />
                                        </LongPressButton>
                                    )}
                                </div>
                            </div>

                            {/* 等级详情 */}
                            <div className="px-2 pb-2">
                                <div className="pl-2 border-l-2 border-gray-700/50">
                                    {renderLevelConfig(levelNum)}

                                    {/* 升级费用 */}
                                    {levelNum < maxLevel && upgradeCost && (
                                        <div className="mt-2 pt-2 border-t border-gray-700/30">
                                            {isUpgradeBlocked && (
                                                <div className="mb-2 flex items-center gap-1.5 text-xs text-amber-400 bg-amber-900/30 border border-amber-700/40 px-2 py-1.5 rounded">
                                                    <Icon name="Lock" size={12} />
                                                    <span>
                                                        需要的输入资源尚未解锁：{lockedResources.map(r => RESOURCES[r]?.name || r).join('、')}
                                                    </span>
                                                </div>
                                            )}
                                            {renderUpgradeCost(upgradeCost)}
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
};

export default BuildingUpgradePanel;
