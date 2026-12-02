import React, { useMemo, useState } from 'react';
import { Button, Card, Tabs, Badge } from '../common/UnifiedUI';
import { Icon } from '../common/UIComponents';
import { RESOURCES, DIPLOMACY_ERA_UNLOCK, BUILDINGS } from '../../config';
import { ORGANIZATION_EFFECTS, TRADE_POLICY_DEFINITIONS, VASSAL_TYPE_CONFIGS } from '../../config/diplomacy';
import { getEstimatedMilitaryStrength } from '../../logic/diplomacy/militaryUtils';
import { getAIMilitaryStrengthMultiplier } from '../../config/difficulty';
import { getForeignInvestmentTaxRate, hasActiveTreaty, isInSameBloc, FOREIGN_INVESTMENT_POLICIES } from '../../logic/diplomacy/overseasInvestment';
import ForeignTaxPolicySelector from '../common/ForeignTaxPolicySelector';
import { getRelationLabel } from '../../utils/diplomacyUtils';
import { calculateDynamicGiftCost, calculateProvokeCost } from '../../utils/diplomaticUtils';
import { calculateForeignPrice, calculateTradeStatus, calculateMaxTradeRoutes } from '../../utils/foreignTrade';
import { getTreatyEffects } from '../../logic/diplomacy/treatyEffects';
import { useLongPress } from '../../hooks/useLongPress';
import { getNationOrganizations, ORGANIZATION_TYPE_CONFIGS } from '../../logic/diplomacy/organizationDiplomacy';
import { getCorpsTotalUnits, getCorpsGeneral, calculateCorpsCombatPower } from '../../logic/diplomacy/corpsSystem';
import { formatNumberShortCN } from '../../utils/numberFormat';

const formatStat = (val) => {
    const numberValue = Number(val || 0);
    if (!Number.isFinite(numberValue)) return '0';
    if (numberValue >= 100000000) return `${(numberValue / 100000000).toFixed(1)}亿`;
    if (numberValue >= 10000) return `${(numberValue / 10000).toFixed(1)}万`;
    return numberValue.toLocaleString();
};

const getTradableResources = (epoch = 0) => {
    return Object.entries(RESOURCES).filter(([key, info]) => {
        if (info.type === 'virtual' || info.type === 'currency') return false;
        if (typeof info.unlockEpoch === 'number' && info.unlockEpoch > epoch) return false;
        return key !== 'silver';
    });
};

// Diplomatic action cooldown configuration (days)
const DIPLOMATIC_COOLDOWNS = {
    gift: 30,
    insult: 30,
    provoke: 30,
    negotiate_treaty: 120,
};

const NationDetailView = ({
    nation,
    relationInfo,
    epoch,
    daysElapsed,
    market,
    diplomaticCooldownMod,
    onDiplomaticAction,
    onNegotiate,
    onDeclareWar,
    onProvoke,
    onOverseasInvestment,
    onOpenVassalSheet,
    diplomacyOrganizations,
    merchantState,
    onMerchantStateChange,
    overseasInvestments = [],
    foreignInvestments = [],
    foreignInvestmentPolicy = 'normal',
    foreignInvestmentPolicyOverrides = {},
    onPolicyOverrideChange,
    gameState,
    taxPolicies,
    popStructure,
    nations = [],  // For AI-AI war lookup
}) => {
    const [activeTab, setActiveTab] = useState('overview');
    const economyMetrics = nation.aiEconomyMetrics || {};

    // Calculate cooldown status for each action
    const currentDay = gameState?.day || daysElapsed || 0;
    const getCooldownInfo = (actionType) => {
        const lastActionDay = nation?.lastDiplomaticActionDay?.[actionType] || 0;
        const baseCooldownDays = DIPLOMATIC_COOLDOWNS[actionType] || 0;
        const cooldownDays = baseCooldownDays > 0
            ? Math.max(1, Math.round(baseCooldownDays * (1 + (diplomaticCooldownMod || 0))))
            : baseCooldownDays;
        const daysSinceLastAction = currentDay - lastActionDay;
        const isOnCooldown = lastActionDay > 0 && daysSinceLastAction < cooldownDays;
        const remainingDays = isOnCooldown ? cooldownDays - daysSinceLastAction : 0;
        return { isOnCooldown, remainingDays };
    };

    const giftCooldown = getCooldownInfo('gift');
    const insultCooldown = getCooldownInfo('insult');
    const provokeCooldown = getCooldownInfo('provoke');
    const negotiateCooldown = getCooldownInfo('negotiate_treaty');

    const strengthEstimate = getEstimatedMilitaryStrength
        ? getEstimatedMilitaryStrength(nation, epoch, daysElapsed, getAIMilitaryStrengthMultiplier(gameState?.difficulty || 'normal'))
        : { label: '???', colorClass: 'text-gray-400' };

    const relation = relationInfo
        ? relationInfo(nation)
        : { value: 0, label: '未知', color: 'text-ancient-stone', bg: '' };

    const carryingCapacity = Number.isFinite(economyMetrics.carryingCapacity)
        ? economyMetrics.carryingCapacity
        : null;
    // UI 口径统一：优先用当前展示的人口 / 承载上限计算承载率，避免缓存指标短暂不同步导致展示矛盾
    const capacityUsage = carryingCapacity && carryingCapacity > 0
        ? (Number(nation.population) || 0) / carryingCapacity
        : (Number.isFinite(economyMetrics.capacityUsage) ? economyMetrics.capacityUsage : null);
    const annualOutput = Number.isFinite(economyMetrics.annualOutput)
        ? economyMetrics.annualOutput
        : (Number.isFinite(nation.gdp) ? nation.gdp : null);
    const treasury = Number.isFinite(economyMetrics.treasury)
        ? economyMetrics.treasury
        : (Number.isFinite(nation.budget) ? nation.budget : null);
    const treasuryRatio = Number.isFinite(economyMetrics.treasuryRatio)
        ? economyMetrics.treasuryRatio
        : (treasury != null && nation.wealth > 0 ? treasury / nation.wealth : null);
    const wealthStock = Number.isFinite(economyMetrics.wealthStock)
        ? economyMetrics.wealthStock
        : nation.wealth;
    const liquidWealth = Number.isFinite(economyMetrics.liquidWealth)
        ? economyMetrics.liquidWealth
        : nation.wealth;
    const inventoryAssetValue = Number.isFinite(economyMetrics.inventoryAssetValue)
        ? economyMetrics.inventoryAssetValue
        : 0;
    const capitalAssetValue = Number.isFinite(economyMetrics.capitalAssetValue)
        ? economyMetrics.capitalAssetValue
        : 0;
    const nationalNetWorth = Number.isFinite(economyMetrics.nationalNetWorth)
        ? economyMetrics.nationalNetWorth
        : wealthStock + (treasury || 0);
    const wealthPerCapita = Number.isFinite(economyMetrics.wealthPerCapita)
        ? economyMetrics.wealthPerCapita
        : (wealthStock / Math.max(1, nation.population || 1));
    const outputPerCapita = Number.isFinite(economyMetrics.outputPerCapita)
        ? economyMetrics.outputPerCapita
        : (annualOutput ? annualOutput / Math.max(1, nation.population || 1) : null);
    const playerWealth = gameState?.resources?.silver || 0;
    // 使用nation.wealth与执行逻辑(useGameActions)保持一致，避免UI显示与实际花费不符
    const targetEconomicScale = nation.wealth ?? wealthStock ?? nationalNetWorth ?? annualOutput ?? 0;
    const giftCostValue = calculateDynamicGiftCost(playerWealth, targetEconomicScale);
    const provokeCostValue = calculateProvokeCost(playerWealth, targetEconomicScale);

    const formatCost = (val) => val >= 10000 ? `${(val / 10000).toFixed(1)}万` : val;

    const tabs = [
        { id: 'overview', label: '国家概览' },
        { id: 'actions', label: '外交行动' },
        { id: 'trade', label: '贸易与投资' },
        { id: 'vassal', label: '附庸管理' },
    ];

    const sharedMilitaryAlliance = useMemo(() => {
        const orgs = diplomacyOrganizations?.organizations || [];
        return orgs.find(org =>
            org?.type === 'military_alliance' &&
            Array.isArray(org.members) &&
            org.members.includes('player') &&
            org.members.includes(nation.id)
        );
    }, [diplomacyOrganizations, nation.id]);

    const isPlayerVassalTarget = nation.vassalOf === 'player';

    const declareWarDisabled = Boolean(sharedMilitaryAlliance) || isPlayerVassalTarget;
    const declareWarDesc = sharedMilitaryAlliance
        ? `无法宣战：同属军事组织 ${sharedMilitaryAlliance.name}，需先退出。`
        : isPlayerVassalTarget
            ? '无法宣战：该国为你的附庸。'
            : '开启战争！这将导致声誉受损和贸易中断。';

    return (
        <div className="flex flex-col h-full min-h-0 bg-theme-surface-trans overflow-hidden">
            <div
className="p-3 md:p-4 border-b border-theme-border flex-shrink-0"
                style={{ background: 'linear-gradient(to bottom, var(--theme-surface), transparent)' }}
            >
                {/* Header Section */}
                <div className="flex flex-col gap-3 sm:flex-row sm:justify-between sm:items-start">
                    <div className="flex items-start gap-3 md:gap-4 min-w-0">
                        <div
                            className={`w-11 h-11 md:w-16 md:h-12 flex items-center justify-center bg-black/50 rounded-lg border-2 shrink-0 ${nation.color ? nation.color.replace('text-', 'border-') : 'border-gray-600'} shadow-lg`}
                        >
                            <Icon name="Flag" size={22} className={`${nation.color || 'text-gray-400'} md:w-8 md:h-8`} />
                        </div>
                        <div className="min-w-0 flex-1">
<h2 className="text-2xl md:text-2xl font-bold text-theme-accent tracking-wide font-decorative shadow-black drop-shadow-md leading-tight break-words">
                                {nation.name}
                            </h2>
                            <div className="flex flex-wrap items-center gap-2 mt-1">
                                <span
                                    className={`inline-flex max-w-full items-center gap-1 text-sm font-bold px-2 py-0.5 rounded border bg-black/40 ${relation.value >= 50 ? 'text-green-400 border-green-800' : relation.value <= 20 ? 'text-red-400 border-red-800' : 'text-ancient-stone border-ancient-stone/40'}`}
                                >
                                    <Icon name={relation.value >= 50 ? 'Smile' : relation.value <= 20 ? 'Frown' : 'Meh'} size={14} />
                                    {getRelationLabel(relation.value)} ({Math.round(relation.value)})
                                </span>
                                {nation.type && (
                                    <Badge variant="neutral" className="capitalize max-w-full whitespace-normal break-words">
                                        {nation.type}
                                    </Badge>
                                )}
                                {nation.isAtWar && (
                                    <Badge variant="danger" className="animate-pulse max-w-full whitespace-normal break-words">
                                        战争状态
                                    </Badge>
                                )}
                            </div>
                        </div>
                    </div>
                </div>

                {/* Key Stats Grid */}
                <div className="grid grid-cols-2 lg:grid-cols-6 gap-2 mt-4">
                    <StatCard
                        icon="Users"
                        label="人口"
                        value={formatStat(nation.population)}
                        color="text-blue-300"
                        subtitle={capacityUsage !== null && carryingCapacity
                            ? `承载率 ${(capacityUsage * 100).toFixed(0)}% / 上限 ${formatStat(carryingCapacity)}`
                            : null}
                    />
                    <StatCard
                        icon="Factory"
                        label="年产出"
                        value={annualOutput != null ? formatStat(annualOutput) : '未知'}
                        color="text-emerald-300"
                        subtitle={outputPerCapita != null ? `人均 ${outputPerCapita.toFixed(2)}` : null}
                    />
                    <StatCard
                        icon="Landmark"
                        label="财政储备"
                        value={treasury != null ? formatStat(treasury) : '未知'}
                        color="text-cyan-300"
                        subtitle={treasuryRatio != null ? `占财富 ${(treasuryRatio * 100).toFixed(0)}%` : null}
                    />
                    <StatCard
                        icon="Coins"
                        label="总资产"
                        value={formatStat(nationalNetWorth)}
                        color="text-emerald-200"
                        subtitle={Number.isFinite(wealthPerCapita) ? `人均 ${wealthPerCapita.toFixed(1)}` : null}
                    />
                    <StatCard
                        icon="Swords"
                        label="军力评估"
                        value={strengthEstimate.label}
                        color={strengthEstimate.colorClass}
                    />
                    <StatCard
                        icon="Crown"
                        label="外交姿态"
                        value={nation.stance && nation.stance !== 'neutral' ? nation.stance : (relation.value > 60 ? '友善' : relation.value < 40 ? '提防' : '中立')}
                        color="text-purple-300"
                    />
                </div>

                {/* 资产明细（折叠） */}
                <details className="mt-2 px-1">
                    <summary className="text-xs text-theme-text opacity-50 cursor-pointer hover:opacity-80">
                        📊 资产明细
                    </summary>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-3 gap-y-2 mt-2 text-xs bg-theme-surface-trans border border-theme-border rounded-lg p-2">
                        <div className="flex justify-between gap-2"><span className="text-amber-300 shrink-0">💰 财富</span><span className="font-mono text-right break-all">{formatStat(wealthStock)}</span></div>
                        <div className="flex justify-between gap-2"><span className="text-yellow-200 shrink-0">💵 流动</span><span className="font-mono text-right break-all">{formatStat(liquidWealth)}</span></div>
                        <div className="flex justify-between gap-2"><span className="text-lime-300 shrink-0">📦 库存</span><span className="font-mono text-right break-all">{formatStat(inventoryAssetValue)}</span></div>
                        <div className="flex justify-between gap-2"><span className="text-orange-300 shrink-0">🏗️ 建筑</span><span className="font-mono text-right break-all">{formatStat(capitalAssetValue)}</span></div>
                    </div>
                </details>
            </div>

            <div className="px-3 md:px-6 border-b border-theme-border bg-theme-surface-trans">
                <Tabs tabs={tabs} activeTab={activeTab} onChange={setActiveTab} className="pr-4" />
            </div>

<div
                className="flex-1 overflow-y-auto px-3 pt-3 md:p-4 scrollbar-thin scrollbar-thumb-ancient-gold/20 hover:scrollbar-thumb-ancient-gold/40 scrollbar-track-ancient-ink/10"
                style={{ paddingBottom: 'calc(7rem + env(safe-area-inset-bottom, 0px))' }}
            >
                {activeTab === 'overview' && (
<div className="space-y-4">
                        {nation.desc && (
                            <div className="p-3 md:p-4 bg-ancient-ink/40 rounded-lg border border-ancient-gold/10 text-ancient-parchment italic font-serif leading-relaxed relative text-sm md:text-base">
                                <Icon name="Quote" size={16} className="absolute top-2 left-2 text-ancient-gold/20" />
                                <div className="pl-4">"{nation.desc}"</div>
                            </div>
                        )}

                        <StrategicStatus nation={nation} epoch={epoch} market={market} daysElapsed={daysElapsed} gameState={gameState} />

                        <BuildingOverview nation={nation} overseasInvestments={overseasInvestments} />

                        <TaxRatesCard
                            nation={nation}
                            daysElapsed={daysElapsed}
                            diplomacyOrganizations={diplomacyOrganizations}
                            taxPolicies={taxPolicies}
                        />

<ActiveWars nation={nation} gameState={gameState} daysElapsed={daysElapsed} nations={nations} epoch={epoch} />

                        <InternationalOrganizations 
                            nation={nation} 
                            diplomacyOrganizations={diplomacyOrganizations}
                            gameState={gameState}
                        />

                        <ActiveTreaties 
                            nation={nation} 
                            daysElapsed={daysElapsed} 
                            onDiplomaticAction={onDiplomaticAction}
                            epoch={epoch}
                        />
                    </div>
                )}

                {activeTab === 'actions' && (
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                        <ActionCard
                            icon="Gift"
                            title="赠礼"
                            desc={giftCooldown.isOnCooldown
                                ? `冷却中，还需 ${giftCooldown.remainingDays} 天`
                                : "提升关系 (+10)，需要银币。"}
                            cost={`银币 ${formatCost(giftCostValue)}`}
                            onClick={() => onDiplomaticAction?.(nation.id, 'gift')}
                            color="green"
                            disabled={giftCooldown.isOnCooldown}
                        />

                        <ActionCard
                            icon="ScrollText"
                            title="外交谈判"
                            desc={epoch < 1
                                ? "未解锁：需要进入下一时代"
                                : negotiateCooldown.isOnCooldown
                                    ? `冷却中，还需 ${negotiateCooldown.remainingDays} 天`
                                    : "谈判条约、贸易协定等。"}
                            onClick={() => onNegotiate?.()}
                            color={epoch < 1 ? "gray" : "blue"}
                            disabled={epoch < 1 || negotiateCooldown.isOnCooldown}
                        />

                        <ActionCard
                            icon="MessageSquareWarning"
                            title="侮辱"
                            desc={insultCooldown.isOnCooldown
                                ? `冷却中，还需 ${insultCooldown.remainingDays} 天`
                                : "大幅降低关系，可能激怒对方。"}
                            onClick={() => onDiplomaticAction?.(nation.id, 'insult')}
                            color="orange"
                            disabled={insultCooldown.isOnCooldown}
                        />
                        <ActionCard
                            icon="Skull"
                            title="挑拨"
                            desc={provokeCooldown.isOnCooldown
                                ? `冷却中，还需 ${provokeCooldown.remainingDays} 天`
                                : "消耗银币离间其与其他国家的关系。"}
                            cost={`银币 ${formatCost(provokeCostValue)}`}
                            onClick={() => onProvoke?.()}
                            color="orange"
                            disabled={provokeCooldown.isOnCooldown}
                        />
                        {nation.isAtWar ? (
                            <ActionCard
                                icon="Flag"
                                title="求和"
                                desc="尝试通过谈判结束战争。"
                                onClick={() => onDiplomaticAction?.(nation.id, 'peace')}
                                color="purple"
                            />
                        ) : (
                            <ActionCard
                                icon="Swords"
                                title="宣战"
                                desc={declareWarDesc}
                                cost="声誉/关系"
                                onClick={() => onDeclareWar?.()}
                                color="red"
                                disabled={declareWarDisabled}
                            />
                        )}
                    </div>
                )}

                {activeTab === 'trade' && (
<div className="space-y-4">
                        {/* Player's Investments in this nation */}
                        <PlayerInvestmentInNation
                            nation={nation}
                            overseasInvestments={overseasInvestments}
                            onOverseasInvestment={onOverseasInvestment}
                        />

                        {/* Foreign Investments from this nation in player's country */}
                        <ForeignInvestmentFromNation
                            nation={nation}
                            foreignInvestments={foreignInvestments}
                            foreignInvestmentPolicy={foreignInvestmentPolicy}
                            policyOverride={foreignInvestmentPolicyOverrides[nation?.id]}
                            onPolicyOverrideChange={onPolicyOverrideChange}
                        />

                        <Card className="p-0 overflow-hidden border-ancient-gold/20 bg-ancient-ink/30">
                            <div className="p-4 border-b border-white/5 bg-black/20 flex justify-between items-center">
                                <div className="flex items-center gap-2">
                                    <Icon name="Ship" size={20} className="text-ancient-gold" />
                                    <span className="font-bold text-ancient-parchment">详细市场行情</span>
                                </div>
                                <div className="text-xs text-ancient-stone">
                                    本地价格 vs {nation.name}价格
                                </div>
                            </div>

                            <MerchantManager
                                nation={nation}
                                merchantState={merchantState}
                                onMerchantStateChange={onMerchantStateChange}
                                merchantCountTotal={popStructure?.merchant || gameState?.popStructure?.merchant || 0}
                                tick={daysElapsed}
                            />

                            <DetailedMarketTable
                                nation={nation}
                                market={market}
                                epoch={epoch}
                                daysElapsed={daysElapsed}
                            />
                        </Card>


                    </div>
                )}

                {activeTab === 'vassal' && (
                    <VassalManagementTab
                        nation={nation}
                        onDiplomaticAction={onDiplomaticAction}
                        onOpenVassalSheet={onOpenVassalSheet}
                    />
                )}
            </div>
        </div>
    );
};

// --- Sub-Components ---

/**
 * Component to display tariff and investment tax rates between player and this nation
 */
const TaxRatesCard = ({ nation, daysElapsed, diplomacyOrganizations, taxPolicies }) => {
    const organizations = diplomacyOrganizations?.organizations || [];

    // Calculate tax rates for both directions
    const taxInfo = useMemo(() => {
        if (!nation) return null;

        // Outbound: Player investing in this nation
        const outboundTax = getForeignInvestmentTaxRate({
            nation,
            organizations,
            daysElapsed,
            direction: 'outbound'
        });

        // Inbound: This nation investing in player country
        // For inbound, we check if player is nation's vassal (rare) or treaty status
        const inboundTax = getForeignInvestmentTaxRate({
            nation,
            organizations,
            daysElapsed,
            direction: 'inbound'
        });

        // Calculate tariff rates
        // Tariff discount for trading with this nation
        let tariffDiscount = 0;
        let tariffSource = 'DEFAULT';

        // Check for shared economic bloc
        const sharedBloc = organizations.find(org => {
            if (!org || org.type !== 'economic_bloc' || org.isActive === false) return false;
            const members = Array.isArray(org.members) ? org.members : [];
            const nationIdStr = String(nation.id);
            const hasPlayer = members.some(m => String(m) === 'player' || String(m) === '0') ||
                String(org.founderId) === 'player' || String(org.founderId) === '0';
            const hasNation = members.some(m => String(m) === nationIdStr);
            return hasPlayer && hasNation;
        });

        if (sharedBloc) {
            tariffDiscount = Math.max(tariffDiscount, ORGANIZATION_EFFECTS.economic_bloc?.tariffDiscount || 0);
            tariffSource = 'ECONOMIC_BLOC';
        }

        // Check vassal trade policy
        if (nation.vassalOf === 'player') {
            const policyId = nation.vassalPolicy?.tradePolicy || 'preferential';
            const policyDiscount = TRADE_POLICY_DEFINITIONS[policyId]?.tariffDiscount || 0;
            const typeDiscount = VASSAL_TYPE_CONFIGS[nation.vassalType]?.tariffDiscount || 0;
            const vassalDiscount = Math.max(policyDiscount, typeDiscount);
            if (vassalDiscount > tariffDiscount) {
                tariffDiscount = vassalDiscount;
                tariffSource = policyId === 'exclusive' || policyId === 'looting' || policyId === 'dumping'
                    ? 'VASSAL_EXCLUSIVE'
                    : 'VASSAL_PREFERENTIAL';
            }
        }

        // Player's base tariff rates (from tax policies)
        // These are the rates player sets, which get reduced by discount
        const avgImportTariff = taxPolicies?.importTariffMultipliers
            ? Object.values(taxPolicies.importTariffMultipliers).reduce((a, b) => a + b, 0) /
            Math.max(1, Object.keys(taxPolicies.importTariffMultipliers).length)
            : 0;
        const avgExportTariff = taxPolicies?.exportTariffMultipliers
            ? Object.values(taxPolicies.exportTariffMultipliers).reduce((a, b) => a + b, 0) /
            Math.max(1, Object.keys(taxPolicies.exportTariffMultipliers).length)
            : 0;

        return {
            outboundTax,
            inboundTax,
            tariffDiscount,
            tariffSource,
            avgImportTariff: avgImportTariff * (1 - tariffDiscount),
            avgExportTariff: avgExportTariff * (1 - tariffDiscount),
            rawImportTariff: avgImportTariff,
            rawExportTariff: avgExportTariff,
        };
    }, [nation, organizations, daysElapsed, taxPolicies]);

    if (!taxInfo) return null;

    const getSourceLabel = (source) => {
        const labels = {
            'VASSAL': '附庸特权',
            'VASSAL_EXCLUSIVE': '垄断贸易',
            'VASSAL_PREFERENTIAL': '优惠准入',
            'ECONOMIC_BLOC': '经济共同体',
            'TREATY': '投资协定',
            'DEFAULT': '无协议',
        };
        return labels[source] || source;
    };

    const getRateColor = (rate) => {
        if (rate <= 0.1) return 'text-green-400';
        if (rate <= 0.25) return 'text-blue-400';
        if (rate <= 0.4) return 'text-yellow-400';
        return 'text-red-400';
    };

    return (
        <Card className="p-4 bg-ancient-ink/20 border-ancient-gold/10">
            <h3 className="text-xs font-bold text-ancient-gold uppercase tracking-widest mb-3 flex items-center gap-2 opacity-80">
                <Icon name="Receipt" size={14} />
                双边奉献比例
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Outbound: Player -> Nation */}
                <div className="bg-black/20 rounded-lg p-3 border border-white/5">
                    <div className="text-xs text-ancient-stone uppercase mb-2 flex items-center gap-1">
                        <Icon name="ArrowUpRight" size={12} className="text-amber-400" />
                        我方 → {nation.name}
                    </div>
                    <div className="space-y-2">
                        <div className="flex justify-between items-center">
                            <span className="text-xs text-ancient-stone">外资利润奉献</span>
                            <div className="text-right">
                                <span className={`text-sm font-mono font-bold ${getRateColor(taxInfo.outboundTax.rate)}`}>
                                    {(taxInfo.outboundTax.rate * 100).toFixed(0)}%
                                </span>
                                <div className="text-xs text-ancient-stone/60">
                                    {getSourceLabel(taxInfo.outboundTax.source)}
                                </div>
                            </div>
                        </div>
                        <div className="flex justify-between items-center">
                            <span className="text-xs text-ancient-stone">商路奉献折扣</span>
                            <div className="text-right">
                                <span className={`text-sm font-mono font-bold ${taxInfo.tariffDiscount > 0 ? 'text-green-400' : 'text-ancient-stone'}`}>
                                    {taxInfo.tariffDiscount > 0 ? `-${(taxInfo.tariffDiscount * 100).toFixed(0)}%` : '无'}
                                </span>
                                {taxInfo.tariffDiscount > 0 && (
                                    <div className="text-xs text-ancient-stone/60">
                                        {getSourceLabel(taxInfo.tariffSource)}
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                </div>

                {/* Inbound: Nation -> Player */}
                <div className="bg-black/20 rounded-lg p-3 border border-white/5">
                    <div className="text-xs text-ancient-stone uppercase mb-2 flex items-center gap-1">
                        <Icon name="ArrowDownLeft" size={12} className="text-blue-400" />
                        {nation.name} → 我方
                    </div>
                    <div className="space-y-2">
                        <div className="flex justify-between items-center">
                            <span className="text-xs text-ancient-stone">外资利润奉献</span>
                            <div className="text-right">
                                <span className={`text-sm font-mono font-bold ${getRateColor(taxInfo.inboundTax.rate)}`}>
                                    {(taxInfo.inboundTax.rate * 100).toFixed(0)}%
                                </span>
                                <div className="text-xs text-ancient-stone/60">
                                    {getSourceLabel(taxInfo.inboundTax.source)}
                                </div>
                            </div>
                        </div>
                        <div className="flex justify-between items-center">
                            <span className="text-xs text-ancient-stone">我方商路奉献</span>
                            <div className="text-right">
                                <div className="flex gap-2 text-sm font-mono">
                                    <span className="text-blue-300" title="入境奉献">
                                        进{taxInfo.rawImportTariff !== 0 ? (taxInfo.rawImportTariff * 100).toFixed(0) : 0}%
                                    </span>
                                    <span className="text-amber-300" title="出境奉献">
                                        出{taxInfo.rawExportTariff !== 0 ? (taxInfo.rawExportTariff * 100).toFixed(0) : 0}%
                                    </span>
                                </div>
                                {taxInfo.tariffDiscount > 0 && (
                                    <div className="text-xs text-green-400/60">
                                        (享{(taxInfo.tariffDiscount * 100).toFixed(0)}%折扣)
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            {/* Status indicators */}
            <div className="mt-3 flex flex-wrap gap-2">
                {taxInfo.outboundTax.isVassal && (
                    <Badge variant="neutral" className="text-xs bg-purple-900/30 border-purple-500/30 text-purple-300">
                        <Icon name="Crown" size={10} className="mr-1" />
                        附庸国
                    </Badge>
                )}
                {taxInfo.outboundTax.inBloc && (
                    <Badge variant="neutral" className="text-xs bg-amber-900/30 border-amber-500/30 text-amber-300">
                        <Icon name="Users" size={10} className="mr-1" />
                        经济共同体
                    </Badge>
                )}
                {taxInfo.outboundTax.hasTreaty && (
                    <Badge variant="neutral" className="text-xs bg-blue-900/30 border-blue-500/30 text-blue-300">
                        <Icon name="ScrollText" size={10} className="mr-1" />
                        投资协定
                    </Badge>
                )}
                {!taxInfo.outboundTax.isVassal && !taxInfo.outboundTax.inBloc && !taxInfo.outboundTax.hasTreaty && (
                    <Badge variant="neutral" className="text-xs bg-red-900/30 border-red-500/30 text-red-300">
                        <Icon name="AlertTriangle" size={10} className="mr-1" />
                        无投资保护
                    </Badge>
                )}
            </div>
        </Card>
    );
};

/**
 * Component to display player's investments in a specific nation
 */
const PlayerInvestmentInNation = ({ nation, overseasInvestments = [], onOverseasInvestment }) => {
    // Filter investments in this nation
    const investmentsInNation = useMemo(() => {
        return overseasInvestments.filter(inv =>
            inv.targetNationId === nation?.id && inv.status === 'operating'
        ).map(inv => {
            const building = BUILDINGS.find(b => b.id === inv.buildingId);
            return {
                ...inv,
                building,
                buildingName: building?.name || '未知建筑',
            };
        });
    }, [overseasInvestments, nation?.id]);

    // Calculate totals
    const totals = useMemo(() => {
        return investmentsInNation.reduce((acc, inv) => {
            const invCount = inv.count || 1;
            acc.totalProfit += (inv.dailyProfit || 0);
            acc.totalCount += invCount;
            return acc;
        }, { totalProfit: 0, totalCount: 0 });
    }, [investmentsInNation]);

    return (
        <Card className="p-0 overflow-hidden border-blue-700/30 bg-blue-900/10">
            <div className="p-4 border-b border-blue-700/20 bg-black/20 flex justify-between items-center">
                <div className="flex items-center gap-2">
                    <Icon name="Factory" size={20} className="text-blue-400" />
                    <span className="font-bold text-ancient-parchment">我国在该国的投资</span>
                    {totals.totalCount > 0 && (
                        <Badge variant="neutral" className="text-xs">
                            {totals.totalCount} 处
                        </Badge>
                    )}
                </div>
                <div className="flex items-center gap-3">
                    {totals.totalCount > 0 && (
                        <div className="text-right text-xs text-ancient-stone">
                            <span>日利润: <span className="text-green-400 font-mono">+{totals.totalProfit.toFixed(1)}</span></span>
                        </div>
                    )}
                    <Button
                        onClick={() => onOverseasInvestment?.(nation)}
                        variant="secondary"
                        size="sm"
                        icon={<Icon name="Settings" size={14} />}
                    >
                        管理投资
                    </Button>
                </div>
            </div>

            {investmentsInNation.length > 0 ? (
                <div className="divide-y divide-blue-700/20 max-h-[250px] overflow-y-auto">
                    {investmentsInNation.map(inv => (
                        <div key={inv.id} className="p-3 hover:bg-white/5 transition-colors">
                            <div className="flex justify-between items-center">
                                <div className="flex items-center gap-3">
                                    <div className="w-8 h-8 rounded bg-blue-900/30 flex items-center justify-center">
                                        <Icon name={inv.building?.visual?.icon || "Building"} size={16} className="text-blue-400" />
                                    </div>
                                    <div>
                                        <div className="text-sm font-bold text-ancient-parchment">
                                            {inv.buildingName}
                                        </div>
                                        <div className="text-xs text-ancient-stone flex items-center gap-2">
                                            {(inv.count || 1) > 1 && (
                                                <span className="bg-gray-900/50 px-1.5 rounded">×{inv.count}</span>
                                            )}
                                            <span>策略: {inv.strategy === 'PROFIT_MAX' ? '利润最大化' : inv.strategy === 'DUMPING' ? '倾销' : '回购'}</span>
                                        </div>
                                    </div>
                                </div>
                                <div className="text-right">
                                    <div className="text-xs">
                                        <span className="text-green-400 font-mono">
                                            +{(inv.dailyProfit || 0).toFixed(1)}/日
                                        </span>
                                    </div>
                                </div>
                            </div>
                        </div>
                    ))}
                </div>
            ) : (
                <div className="p-4 text-center text-ancient-stone/60 text-sm italic">
                    暂无在 {nation?.name || '该国'} 的投资
                </div>
            )}
        </Card>
    );
};

/**
 * Component to display foreign investments from a specific nation in player's country
 */
const ForeignInvestmentFromNation = ({ nation, foreignInvestments = [], foreignInvestmentPolicy = 'normal', policyOverride, onPolicyOverrideChange }) => {
    const globalPolicyConfig = FOREIGN_INVESTMENT_POLICIES[foreignInvestmentPolicy] || FOREIGN_INVESTMENT_POLICIES.normal;
    // Filter investments from this nation in player's country
    const investmentsFromNation = useMemo(() => {
        return foreignInvestments.filter(inv =>
            inv.ownerNationId === nation?.id && inv.status === 'operating'
        ).map(inv => {
            const building = BUILDINGS.find(b => b.id === inv.buildingId);
            return {
                ...inv,
                building,
                buildingName: building?.name || '未知建筑',
            };
        });
    }, [foreignInvestments, nation?.id]);

    // Calculate totals
    const totals = useMemo(() => {
        return investmentsFromNation.reduce((acc, inv) => {
            const invCount = inv.count || 1;
            acc.totalProfit += (inv.dailyProfit || 0);
            acc.totalTax += (inv.operatingData?.taxPaid || 0);
            acc.totalJobs += (inv.jobsProvided || 0);
            acc.totalCount += invCount;
            return acc;
        }, { totalProfit: 0, totalTax: 0, totalJobs: 0, totalCount: 0 });
    }, [investmentsFromNation]);

    if (investmentsFromNation.length === 0) {
        return (
            <Card className="p-4 bg-ancient-ink/20 border-ancient-gold/10">
                <div className="flex items-center gap-2 mb-3">
                    <Icon name="Landmark" size={18} className="text-amber-400" />
                    <span className="font-bold text-ancient-parchment">该国在我国的投资</span>
                </div>
                <div className="text-center text-ancient-stone/60 text-sm py-4 italic">
                    {nation?.name || '该国'} 目前在我国没有投资。
                </div>
            </Card>
        );
    }

    return (
        <Card className="p-0 overflow-hidden border-amber-700/30 bg-amber-900/10">
            <div className="p-4 border-b border-amber-700/20 bg-black/20">
                <div className="flex justify-between items-center">
                    <div className="flex items-center gap-2">
                        <Icon name="Landmark" size={20} className="text-amber-400" />
                        <span className="font-bold text-ancient-parchment">该国在我国的投资</span>
                        <Badge variant="neutral" className="text-xs">
                            {totals.totalCount} 处
                        </Badge>
                    </div>
                    <div className="text-right text-xs text-ancient-stone">
                        <div className="flex gap-3">
                            <span>奉献: <span className="text-green-400 font-mono">+{totals.totalTax.toFixed(1)}</span>/日</span>
                            <span>利润流出: <span className="text-red-400 font-mono">-{(totals.totalProfit - totals.totalTax).toFixed(1)}</span>/日</span>
                        </div>
                        <div className="text-xs text-ancient-stone/60 mt-0.5">
                            提供就业: {totals.totalJobs} 人
                        </div>
                    </div>
                </div>
                {/* Per-nation tax policy override selector */}
                <div className="mt-2">
                    <ForeignTaxPolicySelector
                        nationId={nation?.id}
                        currentOverride={policyOverride}
                        globalPolicy={foreignInvestmentPolicy}
                        onChange={onPolicyOverrideChange}
                    />
                </div>
            </div>

            <div className="divide-y divide-amber-700/20 max-h-[250px] overflow-y-auto">
                {investmentsFromNation.map(inv => (
                    <div key={inv.id} className="p-3 hover:bg-white/5 transition-colors">
                        <div className="flex justify-between items-center">
                            <div className="flex items-center gap-3">
                                <div className="w-8 h-8 rounded bg-amber-900/30 flex items-center justify-center">
                                    <Icon name={inv.building?.visual?.icon || "Building"} size={16} className="text-amber-400" />
                                </div>
                                <div>
                                    <div className="text-sm font-bold text-ancient-parchment">
                                        {inv.buildingName}
                                    </div>
                                    <div className="text-xs text-ancient-stone flex items-center gap-2">
                                        <span className="bg-gray-900/50 px-1.5 rounded">岗位: {inv.jobsProvided || 0}</span>
                                        {(inv.count || 1) > 1 && (
                                            <span className="bg-gray-900/50 px-1.5 rounded">×{inv.count}</span>
                                        )}
                                        <span>日利润: <span className="text-amber-300 font-mono">{(inv.dailyProfit || 0).toFixed(1)}</span></span>
                                    </div>
                                </div>
                            </div>
                            <div className="text-right">
                                <div className="text-xs">
                                    <span className="text-green-400 font-mono">
                                        奉献: +{(inv.operatingData?.taxPaid || 0).toFixed(1)}
                                    </span>
                                </div>
                                <div className="text-xs text-ancient-stone/60">
                                    流出: -{((inv.dailyProfit || 0) - (inv.operatingData?.taxPaid || 0)).toFixed(1)}
                                </div>
                            </div>
                        </div>
                    </div>
                ))}
            </div>
        </Card>
    );
};

const StrategicStatus = ({ nation, epoch, market, daysElapsed, gameState }) => {
    // 计算国家的急需资源（基于国际均价）
    const urgentNeeds = useMemo(() => {
        const resources = getTradableResources(epoch);
        const urgentExports = [];
        const urgentImports = [];

        // 计算国际均价
        const internationalPrices = {};
        resources.forEach(([key]) => {
            const prices = [];

            // 玩家国家价格
            prices.push(market?.prices?.[key] ?? RESOURCES[key]?.basePrice ?? 1);

            // 所有外国价格
            const foreignNations = gameState?.foreignNations || [];
            foreignNations.forEach(foreignNation => {
                prices.push(calculateForeignPrice(key, foreignNation, daysElapsed));
            });

            // 计算平均值
            internationalPrices[key] = prices.reduce((sum, p) => sum + p, 0) / prices.length;
        });

        // 计算该国的急需
        resources.forEach(([key, res]) => {
            const nationPrice = calculateForeignPrice(key, nation, daysElapsed);
            const avgPrice = internationalPrices[key];
            const deviation = (nationPrice - avgPrice) / avgPrice;

            if (deviation > 0.15) {  // 高于均价15%以上，需要进口
                urgentImports.push({ key, name: res.name, deviation });
            } else if (deviation < -0.15) {  // 低于均价15%以上，有盈余可出口
                urgentExports.push({ key, name: res.name, deviation: Math.abs(deviation) });
            }
        });

        // 按偏离度排序，取前3个
        urgentExports.sort((a, b) => b.deviation - a.deviation);
        urgentImports.sort((a, b) => b.deviation - a.deviation);

        return {
            exports: urgentExports.slice(0, 3),
            imports: urgentImports.slice(0, 3)
        };
    }, [nation, epoch, market, daysElapsed, gameState]);

    return (
        <Card className="p-4 bg-ancient-ink/20 border-ancient-gold/10">
            <h3 className="text-xs font-bold text-ancient-gold uppercase tracking-widest mb-3 flex items-center gap-2 opacity-80">
                <Icon name="Target" size={14} />
                战略情报
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                    <div className="text-xs text-ancient-stone uppercase mb-1">国家偏好</div>
                    <div className="flex flex-wrap gap-2">
                        {(() => {
                            const traits = [];
                            if (nation.culturalTraits) {
                                // 1. Handle Boolean Traits
                                const TRAIT_MAPPING = {
                                    militaryFocus: { label: '注重军事', color: 'text-red-300 border-red-800 bg-red-900/40' },
                                    militaryTradition: { label: '军事传统', color: 'text-red-300 border-red-800 bg-red-900/40' },
                                    militarySociety: { label: '尚武社会', color: 'text-red-400 border-red-800 bg-red-900/40' },
                                    warlike: { label: '好战', color: 'text-red-500 border-red-800 bg-red-900/40' },

                                    isolationist: { label: '孤立主义', color: 'text-gray-300 border-gray-700 bg-gray-800/40' },
                                    isolationism: { label: '闭关锁国', color: 'text-gray-300 border-gray-700 bg-gray-800/40' },

                                    religiousFocus: { label: '宗教狂热', color: 'text-yellow-300 border-yellow-800 bg-yellow-900/40' },
                                    religiousFervor: { label: '宗教狂热', color: 'text-yellow-300 border-yellow-800 bg-yellow-900/40' },
                                    divineKingship: { label: '神权', color: 'text-yellow-300 border-yellow-800 bg-yellow-900/40' },

                                    peacefulTrade: { label: '和平贸易', color: 'text-green-300 border-green-800 bg-green-900/40' },
                                    agriculturalFocus: { label: '农业立国', color: 'text-green-300 border-green-800 bg-green-900/40' },

                                    miningExpertise: { label: '矿业专精', color: 'text-amber-300 border-amber-800 bg-amber-900/40' },
                                    craftExcellence: { label: '工匠精神', color: 'text-amber-300 border-amber-800 bg-amber-900/40' },

                                    navalSupremacy: { label: '海上霸权', color: 'text-blue-300 border-blue-800 bg-blue-900/40' },
                                    navalTradition: { label: '航海传统', color: 'text-blue-300 border-blue-800 bg-blue-900/40' },
                                    seafaringMastery: { label: '航海大师', color: 'text-blue-300 border-blue-800 bg-blue-900/40' },

                                    culturalHegemony: { label: '文化霸权', color: 'text-purple-300 border-purple-800 bg-purple-900/40' },
                                    philosophyCenter: { label: '哲学中心', color: 'text-purple-300 border-purple-800 bg-purple-900/40' },

                                    raidingCulture: { label: '掠夺文化', color: 'text-orange-400 border-orange-800 bg-orange-900/40' },
                                    revolutionaryZeal: { label: '革命狂热', color: 'text-red-400 border-red-800 bg-red-900/40' },
                                    financialExpertise: { label: '金融专精', color: 'text-emerald-300 border-emerald-800 bg-emerald-900/40' },
                                };

                                Object.entries(nation.culturalTraits).forEach(([key, value]) => {
                                    if (value === true && TRAIT_MAPPING[key]) {
                                        traits.push(TRAIT_MAPPING[key]);
                                    }
                                });

                                // 2. Handle Trading Style
                                if (nation.culturalTraits.tradingStyle) {
                                    const STYLE_MAP = {
                                        aggressive: { label: '激进贸易', color: 'text-orange-300 border-orange-800 bg-orange-900/40' },
                                        merchant: { label: '商业至上', color: 'text-yellow-300 border-yellow-800 bg-yellow-900/40' },
                                        maritime: { label: '海上贸易', color: 'text-blue-300 border-blue-800 bg-blue-900/40' },
                                        monopolistic: { label: '垄断经营', color: 'text-purple-300 border-purple-800 bg-purple-900/40' },
                                        capitalist: { label: '自由资本', color: 'text-emerald-300 border-emerald-800 bg-emerald-900/40' },
                                    };
                                    const style = STYLE_MAP[nation.culturalTraits.tradingStyle];
                                    if (style) traits.push(style);
                                }
                            }

                            // Fallback if no traits found
                            if (traits.length === 0) {
                                return <span className="text-xs text-ancient-stone/50 italic">无明显倾向</span>;
                            }

                            return traits.map((trait, index) => (
                                <Badge
                                    key={index}
                                    variant="neutral"
                                    className={`text-xs border ${trait.color}`}
                                >
                                    {trait.label}
                                </Badge>
                            ));
                        })()}
                    </div>
                </div>
                <div>
                    <div className="text-xs text-ancient-stone uppercase mb-1">当前急需</div>
                    <div className="flex flex-wrap gap-2">
                        {urgentNeeds.imports.length > 0 && urgentNeeds.imports.map((item) => (
                            <span key={`import-${item.key}`} className="text-xs text-red-400 flex items-center gap-1">
                                <Icon name="ArrowDown" size={10} /> 进口{item.name}
                            </span>
                        ))}
                        {urgentNeeds.exports.length > 0 && urgentNeeds.exports.map((item) => (
                            <span key={`export-${item.key}`} className="text-xs text-green-400 flex items-center gap-1">
                                <Icon name="ArrowUp" size={10} /> 出口{item.name}
                            </span>
                        ))}
                        {urgentNeeds.imports.length === 0 && urgentNeeds.exports.length === 0 && (
                            <span className="text-xs text-ancient-stone/60 italic">供需平衡</span>
                        )}
                    </div>
                </div>
            </div>
        </Card>
    );
};

// ========== AI 建筑概况组件 ==========
const CATEGORY_CONFIG = {
    gather: { label: '采集', icon: 'Wheat', color: 'text-green-400' },
    industry: { label: '工业', icon: 'Factory', color: 'text-amber-400' },
    civic: { label: '民政', icon: 'Building2', color: 'text-blue-400' },
    military: { label: '军事', icon: 'Shield', color: 'text-red-400' },
};

const BuildingOverview = ({ nation, overseasInvestments = [] }) => {
    const buildingData = useMemo(() => {
        const vb = nation?.virtualBuildings;
        const foreign = nation?.virtualBuildingsForeign || {};

        // 也检查海外投资（即使没有 virtualBuildings）
        const foreignFromInvestments = {};
        if (Array.isArray(overseasInvestments)) {
            for (const inv of overseasInvestments) {
                if (inv.targetNationId === nation?.id && inv.status === 'operating') {
                    const count = inv.count || 1;
                    foreignFromInvestments[inv.buildingId] = (foreignFromInvestments[inv.buildingId] || 0) + count;
                }
            }
        }

        if (!vb && Object.keys(foreignFromInvestments).length === 0) return null;

        const categories = {};
        const allBuildings = { ...(vb || {}), ...foreignFromInvestments };

        for (const [bId, count] of Object.entries(allBuildings)) {
            if (count <= 0 && !(foreignFromInvestments[bId] > 0)) continue;
            const bDef = BUILDINGS.find(b => b.id === bId);
            if (!bDef) continue;

            const cat = bDef.cat || 'gather';
            if (!categories[cat]) {
                categories[cat] = { total: 0, foreignTotal: 0, buildings: [] };
            }

            const localCount = vb ? Math.max(0, (vb[bId] || 0) - (foreign[bId] || 0)) : 0;
            const foreignCount = (foreign[bId] || 0) + (foreignFromInvestments[bId] || 0);

            categories[cat].total += localCount + foreignCount;
            categories[cat].foreignTotal += foreignCount;
            categories[cat].buildings.push({
                id: bId,
                name: bDef.name,
                localCount,
                foreignCount,
            });
        }

        // 每类按数量排序，取前3
        for (const cat of Object.values(categories)) {
            cat.buildings.sort((a, b) => (b.localCount + b.foreignCount) - (a.localCount + a.foreignCount));
        }

        return categories;
    }, [nation, overseasInvestments]);

    if (!buildingData) {
        return (
            <Card className="p-4 bg-ancient-ink/20 border-ancient-gold/10">
                <h3 className="text-xs font-bold text-ancient-gold uppercase tracking-widest mb-2 flex items-center gap-2 opacity-80">
                    <Icon name="Building" size={14} />
                    建筑概况
                </h3>
                <div className="text-center text-ancient-stone/60 text-sm py-2 italic">暂无情报</div>
            </Card>
        );
    }

    return (
        <Card className="p-4 bg-ancient-ink/20 border-ancient-gold/10">
            <h3 className="text-xs font-bold text-ancient-gold uppercase tracking-widest mb-3 flex items-center gap-2 opacity-80">
                <Icon name="Building" size={14} />
                建筑概况
            </h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                {Object.entries(CATEGORY_CONFIG).map(([catKey, catConfig]) => {
                    const catData = buildingData[catKey];
                    if (!catData || catData.total <= 0) return (
                        <div key={catKey} className="p-2 bg-ancient-ink/30 rounded border border-ancient-gold/5">
                            <div className={`text-xs ${catConfig.color} uppercase flex items-center gap-1 mb-1`}>
                                <Icon name={catConfig.icon} size={12} /> {catConfig.label}
                            </div>
                            <div className="text-xs text-ancient-stone/40 italic">无</div>
                        </div>
                    );

                    return (
                        <div key={catKey} className="p-2 bg-ancient-ink/30 rounded border border-ancient-gold/5">
                            <div className={`text-xs ${catConfig.color} uppercase flex items-center gap-1 mb-1`}>
                                <Icon name={catConfig.icon} size={12} /> {catConfig.label}
                                <span className="text-ancient-parchment ml-auto font-bold">{catData.total}</span>
                            </div>
                            {catData.foreignTotal > 0 && (
                                <div className="text-xs text-blue-400 mb-1">外资 {catData.foreignTotal}座</div>
                            )}
                            <div className="space-y-0.5">
                                {catData.buildings.slice(0, 3).map(b => (
                                    <div key={b.id} className="text-xs text-ancient-stone/80 flex justify-between">
                                        <span className="truncate">{b.name}</span>
                                        <span className="ml-1 shrink-0">
                                            {b.localCount > 0 && <span>{b.localCount}</span>}
                                            {b.foreignCount > 0 && <span className="text-blue-400 ml-0.5">+{b.foreignCount}</span>}
                                        </span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    );
                })}
            </div>
        </Card>
    );
};

const DetailedMarketTable = ({ nation, market, epoch, daysElapsed, onTrade }) => {
    const resources = getTradableResources(epoch);
    const localPrices = market?.prices || {};

    return (
        <div className="overflow-x-auto">
            <table className="w-full text-left text-xs md:text-sm">
                <thead>
                    <tr className="bg-white/5 text-ancient-stone/70 border-b border-white/5">
                        <th className="p-2 md:p-3 font-medium">资源</th>
                        <th className="p-2 md:p-3 font-medium text-right">本地</th>
                        <th className="p-2 md:p-3 font-medium text-right">对方</th>
                        <th className="p-2 md:p-3 font-medium text-center">状态</th>
                    </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                    {resources.map(([key, res]) => {
                        const localPrice = localPrices[key] ?? res.basePrice ?? 1;
                        const foreignPrice = calculateForeignPrice(key, nation, daysElapsed);
                        const status = calculateTradeStatus(key, nation, daysElapsed);
                        const diff = foreignPrice - localPrice;
                        const diffPercent = (diff / localPrice) * 100;

                        const isProfitableExport = diff > 0;
                        const isProfitableImport = diff < 0;

                        return (
                            <tr key={key} className="hover:bg-white/5 transition-colors">
                                <td className="p-2 md:p-3">
                                    <div className="flex items-center gap-2">
                                        <div className={`w-1.5 h-1.5 md:w-2 md:h-2 rounded-full ${isProfitableExport ? 'bg-green-500' : isProfitableImport ? 'bg-blue-500' : 'bg-gray-600'}`}></div>
                                        <span className="text-ancient-parchment font-medium">{res.name}</span>
                                    </div>
                                </td>
                                <td className="p-2 md:p-3 text-right text-ancient-stone font-mono">
                                    {localPrice.toFixed(1)}
                                </td>
                                <td className="p-2 md:p-3 text-right text-ancient-parchment font-mono font-bold">
                                    {foreignPrice.toFixed(1)}
                                    <span className={`ml-1 text-xs md:text-xs ${diff > 0 ? 'text-green-400' : diff < 0 ? 'text-blue-400' : 'text-gray-500'}`}>
                                        ({diff > 0 ? '+' : ''}{diffPercent.toFixed(0)}%)
                                    </span>
                                </td>
                                <td className="p-2 md:p-3 text-center">
                                    {status.shortageAmount > 0 ? (
                                        <Badge variant="danger" className="text-xs scale-90">缺口 {Math.round(status.shortageAmount)}</Badge>
                                    ) : status.surplusAmount > 0 ? (
                                        <Badge variant="success" className="text-xs scale-90">盈余 {Math.round(status.surplusAmount)}</Badge>
                                    ) : (
                                        <span className="text-ancient-stone/30">-</span>
                                    )}
                                </td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
};

const VassalManagementTab = ({ nation, onDiplomaticAction, onOpenVassalSheet }) => (
    <div className="space-y-4">
        {nation.vassalOf === 'player' ? (
<Card className="p-4 bg-purple-900/10 border-purple-500/30">
                <h3 className="text-purple-300 font-bold mb-3 flex items-center gap-2 text-base font-decorative">
                    <Icon name="Crown" size={24} />
                    附庸国管理
                </h3>
                <div className="grid grid-cols-1 gap-8 mb-6">
                    <div className="relative">
                        <div className="text-xs text-purple-400/60 uppercase tracking-wider mb-1">独立倾向</div>
                        <div
                            className={`text-2xl font-mono font-bold ${(nation.independencePressure || 0) > 50 ? 'text-red-400' : 'text-green-400'}`}
                        >
                            {Math.round(nation.independencePressure || 0)}%
                        </div>
                        <div className="absolute bottom-0 left-0 w-full h-1 bg-purple-900/50 rounded-full mt-2 overflow-hidden">
                            <div
                                className={`h-full ${(nation.independencePressure || 0) > 50 ? 'bg-red-500' : 'bg-green-500'}`}
                                style={{ width: `${nation.independencePressure || 0}%` }}
                            />
                        </div>
                    </div>
                </div>
                <div className="flex gap-3 flex-wrap">
                    <Button
                        onClick={() => onOpenVassalSheet?.(nation)}
                        variant="primary"
                        size="sm"
                        className="flex-1"
                    >
                        <Icon name="Settings" size={14} className="mr-1" />
                        详细管理
                    </Button>
                    <Button
                        onClick={() => onDiplomaticAction?.(nation.id, 'release_vassal')}
                        variant="danger"
                        size="sm"
                    >
                        释放附庸
                    </Button>
                </div>
            </Card>
        ) : nation.vassals && nation.vassals.includes('player') ? (
<Card className="p-4 bg-red-900/10 border-red-500/30">
                <h3 className="text-red-300 font-bold mb-2 flex items-center gap-2 text-base">
                    <Icon name="Lock" size={24} />
                    宗主国
                </h3>
                <p className="text-ancient-stone text-sm mb-4">你是该国的附庸，外交行动受限。</p>
                <Button
                    onClick={() => onDiplomaticAction?.(nation.id, 'declare_independence')}
                    variant="danger"
                    className="w-full sm:w-auto"
                >
                    发动独立战争
                </Button>
            </Card>
        ) : (
<div className="p-8 text-center text-ancient-stone/50 italic border border-dashed border-ancient-stone/20 rounded-lg">
                <Icon name="ShieldQuestion" size={48} className="mx-auto mb-4 opacity-50" />
                双方之间不存在宗主附庸关系
            </div>
        )}
    </div>
);

const StatCard = ({ icon, label, value, color, subtitle = null }) => (
    <div className="bg-theme-surface-trans border border-theme-border px-2.5 py-2 rounded-lg flex items-start md:items-center gap-2 min-w-0">
        <div className={`p-1.5 rounded bg-black/30 shrink-0 mt-0.5 md:mt-0 ${color}`}>
            <Icon name={icon} size={16} />
        </div>
        <div className="min-w-0 flex-1">
            <div className="text-[10px] text-theme-text opacity-60 font-bold leading-tight">{label}</div>
            <div className={`text-sm font-bold font-mono ${color} leading-tight truncate overflow-hidden`}>{value}</div>
            {subtitle && (
                <div className="text-[10px] text-theme-text opacity-50 leading-tight break-words line-clamp-2">{subtitle}</div>
            )}
        </div>
    </div>
);

const ActionCard = ({ icon, title, desc, cost, disabled, onClick, color }) => {
    const accentMap = {
        green: 'text-emerald-300',
        emerald: 'text-emerald-300',
        red: 'text-red-300',
        orange: 'text-orange-300',
        blue: 'text-sky-300',
        purple: 'text-purple-300',
    };
    const iconTone = accentMap[color] || 'text-theme-accent';

    return (
        <button
            disabled={disabled}
            onClick={onClick}
            className={`
group flex items-start gap-2.5 md:gap-3 p-2.5 md:p-3 text-left rounded-lg border transition-all duration-300 relative overflow-hidden
                ${disabled
                    ? 'opacity-50 cursor-not-allowed bg-theme-surface-trans border-theme-border text-theme-text'
                    : 'glass-epic border-theme-border text-theme-text hover:border-theme-accent hover:shadow-gold-metal hover:-translate-y-0.5'
                }
            `}
        >
            <div className={`p-2 rounded-lg bg-black/20 ${disabled ? 'opacity-50' : iconTone}`}>
                <Icon name={icon} size={24} />
            </div>
            <div className="flex-1">
                <div className="font-bold text-sm mb-0.5">{title}</div>
                <div className="text-xs opacity-70 mb-1">{desc}</div>
                {cost && (
                    <div className="text-xs font-mono opacity-80 bg-black/30 w-fit px-1.5 py-0.5 rounded border border-theme-border">
                        消耗 {cost}
                    </div>
                )}
            </div>
        </button>
    );
};

const ActiveTreaties = ({ nation, daysElapsed, onDiplomaticAction, epoch }) => {
    const [confirmBreak, setConfirmBreak] = useState(null); // { treatyType, treatyLabel }
    
    // Filter out organization types - they should be displayed in InternationalOrganizations section
    const ORGANIZATION_TYPES = ['military_alliance', 'economic_bloc'];
    const actualTreaties = (nation.treaties || []).filter(t => !ORGANIZATION_TYPES.includes(t.type));
    
    if (actualTreaties.length === 0) return null;
    
    // 检查是否在毁约冷却期
    const lastBreachDay = nation.lastTreatyBreachDay || -Infinity;
    const breachPenalty = epoch >= 6 ? { cooldownDays: 365 } : (epoch >= 4 ? { cooldownDays: 180 } : { cooldownDays: 90 });
    const canBreachTreaty = (daysElapsed - lastBreachDay) >= breachPenalty.cooldownDays;
    const cooldownRemaining = canBreachTreaty ? 0 : breachPenalty.cooldownDays - (daysElapsed - lastBreachDay);
    
    const handleBreakTreaty = (treatyType) => {
        if (!canBreachTreaty) return;
        if (onDiplomaticAction) {
            onDiplomaticAction(nation.id, 'break_treaty', { treatyType });
        }
        setConfirmBreak(null);
    };
    
    return (
        <Card className="p-4 bg-ancient-ink/30 border-ancient-gold/10">
            <h3 className="text-xs font-bold text-ancient-gold uppercase tracking-widest mb-3 flex items-center gap-2 opacity-80">
                <Icon name="ScrollText" size={14} />
                生效中的条约
            </h3>
            {!canBreachTreaty && (
                <div className="mb-3 p-2 bg-red-900/20 border border-red-500/30 rounded text-xs text-red-300">
                    ⏳ 毁约冷却中，剩余 {cooldownRemaining} 天
                </div>
            )}
            <div className="space-y-2">
                {actualTreaties.map((treaty, i) => {
                    const treatyLabel = treatyTypeToLabel(treaty.type);
                    const isConfirming = confirmBreak?.treatyType === treaty.type;
                    
                    return (
                        <div
                            key={i}
                            className="flex justify-between items-center p-2.5 bg-black/20 rounded border border-white/5 hover:border-ancient-gold/20 transition-colors"
                        >
                            <div className="flex-1">
                                <span className="text-sm text-ancient-parchment font-medium capitalize">
                                    {treatyLabel}
                                </span>
                                <span className="ml-3 text-xs text-ancient-stone/70 font-mono">
                                    {(() => {
                                        const endDay = Number.isFinite(treaty.endDay)
                                            ? treaty.endDay
                                            : (Number.isFinite(treaty.startDay) && Number.isFinite(treaty.duration)
                                                ? treaty.startDay + treaty.duration
                                                : (Number.isFinite(treaty.signedDay) && Number.isFinite(treaty.duration)
                                                    ? treaty.signedDay + treaty.duration
                                                    : null));
                                        return endDay != null
                                            ? `剩余 ${Math.max(0, endDay - daysElapsed)} 天`
                                            : '永久';
                                    })()}
                                </span>
                            </div>
                            {isConfirming ? (
                                <div className="flex gap-1">
                                    <Button
                                        size="xs"
                                        variant="danger"
                                        onClick={() => handleBreakTreaty(treaty.type)}
                                    >
                                        确认毁约
                                    </Button>
                                    <Button
                                        size="xs"
                                        variant="ghost"
                                        onClick={() => setConfirmBreak(null)}
                                    >
                                        取消
                                    </Button>
                                </div>
                            ) : (
                                <Button
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => setConfirmBreak({ treatyType: treaty.type, treatyLabel })}
                                    disabled={!canBreachTreaty}
                                    title={canBreachTreaty ? '撕毁条约（将受到严重惩罚）' : `毁约冷却中，剩余 ${cooldownRemaining} 天`}
                                    className="text-red-400 hover:text-red-300 hover:bg-red-900/20"
                                >
                                    <Icon name="X" size={14} />
                                </Button>
                            )}
                        </div>
                    );
                })}
            </div>
        </Card>
    );
};

/**
 * Component to display international organizations that this nation belongs to
 */
const InternationalOrganizations = ({ nation, diplomacyOrganizations, gameState }) => {
    const organizations = diplomacyOrganizations?.organizations || [];
    
    // Get organizations this nation is a member of
    const nationOrgs = useMemo(() => {
        if (!nation?.id) return [];
        return getNationOrganizations(nation.id, organizations);
    }, [nation?.id, organizations]);

    // Get player's nation ID
    const playerNationId = useMemo(() => {
        return 'player'; // Player is always 'player' or 0
    }, []);

    // Get organizations player is a member of
    const playerOrgs = useMemo(() => {
        return getNationOrganizations(playerNationId, organizations);
    }, [playerNationId, organizations]);

    // Check which organizations both player and this nation are in
    const sharedOrgs = useMemo(() => {
        return nationOrgs.filter(org => 
            playerOrgs.some(playerOrg => playerOrg.id === org.id)
        );
    }, [nationOrgs, playerOrgs]);

    if (nationOrgs.length === 0) return null;

    const getOrgTypeIcon = (type) => {
        const icons = {
            'military_alliance': 'Shield',
            'economic_bloc': 'Landmark',
            'trade_zone': 'Ship',
        };
        return icons[type] || 'Users';
    };

    const getOrgTypeColor = (type) => {
        const colors = {
            'military_alliance': 'text-red-400 border-red-800 bg-red-900/20',
            'economic_bloc': 'text-amber-400 border-amber-800 bg-amber-900/20',
            'trade_zone': 'text-blue-400 border-blue-800 bg-blue-900/20',
        };
        return colors[type] || 'text-gray-400 border-gray-800 bg-gray-900/20';
    };

    const getOrgTypeName = (type) => {
        const config = ORGANIZATION_TYPE_CONFIGS[type];
        return config?.name || type;
    };

    return (
        <Card className="p-4 bg-ancient-ink/30 border-ancient-gold/10">
            <h3 className="text-xs font-bold text-ancient-gold uppercase tracking-widest mb-3 flex items-center gap-2 opacity-80">
                <Icon name="Landmark" size={14} />
                国际组织
            </h3>
            <div className="space-y-2">
                {nationOrgs.map((org) => {
                    const isShared = sharedOrgs.some(sharedOrg => sharedOrg.id === org.id);
                    const orgColor = getOrgTypeColor(org.type);
                    
                    return (
                        <div
                            key={org.id}
                            className={`flex justify-between items-center p-2.5 rounded border transition-colors ${
                                isShared 
                                    ? 'bg-green-900/20 border-green-700/40 hover:border-green-500/50' 
                                    : 'bg-black/20 border-white/5 hover:border-ancient-gold/20'
                            }`}
                        >
                            <div className="flex items-center gap-2 flex-1">
                                <div className={`p-1.5 rounded ${orgColor}`}>
                                    <Icon name={getOrgTypeIcon(org.type)} size={14} />
                                </div>
                                <div className="flex-1">
                                    <div className="text-sm text-ancient-parchment font-medium">
                                        {org.name}
                                    </div>
                                    <div className="text-xs text-ancient-stone/70 flex items-center gap-2">
                                        <span>{getOrgTypeName(org.type)}</span>
                                        <span>•</span>
                                        <span>{org.members?.length || 0} 成员</span>
                                    </div>
                                </div>
                            </div>
                            {isShared && (
                                <Badge variant="success" className="text-xs scale-90 flex items-center gap-1">
                                    <Icon name="Check" size={10} />
                                    我方也在
                                </Badge>
                            )}
                        </div>
                    );
                })}
            </div>
        </Card>
    );
};

const treatyTypeToLabel = (type) => {
    const map = {
        non_aggression: '互不侵犯条约',
        trade_agreement: '贸易协定',
        military_access: '军事通行条约',
        defensive_pact: '防御协定',
        alliance: '军事同盟',
        military_alliance: '军事同盟', // Organization type - should be filtered out, but add mapping for safety
        peace_treaty: '和平条约',
        open_market: '开放市场',
        investment_pact: '投资协议',
        free_trade: '自由贸易协定',
        academic_exchange: '学术交流',
        economic_bloc: '经济共同体',
    };
    return map[type] || type.replace('_', ' ');
};

const MerchantManager = ({ nation, merchantState, onMerchantStateChange, merchantCountTotal = 0, tick = 0 }) => {
    const merchantCount = merchantState?.merchantAssignments?.[nation.id] || 0;

    // Calculate limit
    const relation = nation.relation || 0;
    const isAllied = nation.alliedWithPlayer === true;

    const treatyEffects = getTreatyEffects(nation, tick);
    const isWarForcedOpenMarket = Boolean(nation.openMarketUntil && tick < nation.openMarketUntil);
    const isTreatyOpenMarket = treatyEffects.bypassRelationCap || treatyEffects.extraMerchantSlots === Infinity;
    const isOpenMarket = isWarForcedOpenMarket || isTreatyOpenMarket;

    const baseMax = calculateMaxTradeRoutes(relation, isAllied, merchantCountTotal);
    const percentBonus = Math.floor(baseMax * (treatyEffects.extraMerchantSlotsPercent || 0));
    const fixedBonus = treatyEffects.extraMerchantSlots === Infinity ? 999 : (treatyEffects.extraMerchantSlots || 0);
    const totalBonus = percentBonus + fixedBonus;

    // Explicit cap logic similar to TradeRoutesModal
    const cap = isOpenMarket ? 999999 : (baseMax + totalBonus);

    // Calculate remaining merchants
    const assignedTotal = Object.values(merchantState?.merchantAssignments || {}).reduce((sum, v) => sum + Math.max(0, Math.floor(Number(v) || 0)), 0);
    const remainingMerchants = merchantCountTotal - assignedTotal;

    const handleAdd = () => {
        if (merchantCount < cap) {
            onMerchantStateChange?.(nation.id, merchantCount + 1);
        }
    };

    const handleAddLongPress = () => {
        // Set to maximum: min of (remaining merchants + current value, nation cap)
        const maxPossible = Math.min(remainingMerchants + merchantCount, cap);
        onMerchantStateChange?.(nation.id, maxPossible);
    };

    const handleRemove = () => {
        if (merchantCount > 0) {
            onMerchantStateChange?.(nation.id, merchantCount - 1);
        }
    };

    const handleRemoveLongPress = () => {
        // Set to zero
        onMerchantStateChange?.(nation.id, 0);
    };

    const longPressAdd = useLongPress(
        handleAddLongPress,
        handleAdd,
        { delay: 500 }
    );

    const longPressRemove = useLongPress(
        handleRemoveLongPress,
        handleRemove,
        { delay: 500 }
    );

    return (
        <Card className="p-4 bg-blue-900/10 border-blue-500/30 flex flex-col sm:flex-row items-center justify-between gap-4 mb-4">
            <div className="text-center sm:text-left">
                <h3 className="text-blue-300 font-bold flex items-center justify-center sm:justify-start gap-2">
                    <Icon name="Ship" size={24} />
                    派驻商人
                </h3>
                <p className="text-xs text-ancient-stone mt-1">
                    商人会自动寻找最有利可图的商品进行贸易。
                </p>
            </div>
<div className="flex items-center gap-3 bg-black/40 p-2 sm:p-2.5 rounded-lg border border-blue-500/30 text-white w-full sm:w-auto justify-center">
                <Button
                    size="md"
                    variant="danger"
                    {...(merchantCount > 0 ? longPressRemove : {})}
                    disabled={merchantCount <= 0}
                    className="w-10 h-10 sm:w-12 sm:h-12 flex items-center justify-center p-0 rounded-lg shadow-lg hover:bg-red-600 transition-colors"
                    title="点击减少商人，长按归零"
                >
                    <Icon name="Minus" size={20} className="text-white" />
                </Button>
<div className="text-xl sm:text-2xl font-bold font-mono w-10 sm:w-14 text-center text-blue-100 drop-shadow-md">
                    {merchantCount}
                </div>
                <Button
                    size="md"
                    variant="primary"
                    {...(merchantCount < cap ? longPressAdd : {})}
                    disabled={merchantCount >= cap}
                    className={`w-10 h-10 sm:w-12 sm:h-12 flex items-center justify-center p-0 rounded-lg shadow-lg transition-colors ${merchantCount >= cap ? 'bg-gray-600 cursor-not-allowed' : 'hover:bg-blue-600'}`}
                    title="点击增加商人，长按派驻到最大值"
                >
                    <Icon name="Plus" size={20} className="text-white" />
                </Button>
            </div>
            <div className="text-xs text-center sm:text-right text-ancient-stone mt-2 sm:mt-0 w-full sm:w-auto">
                上限: {isOpenMarket ? '无限制' : cap}
            </div>
        </Card>
    );
};

const ActiveWars = ({ nation, gameState, daysElapsed, nations = [], epoch = 0 }) => {
    const allMilitaryCorps = gameState?.militaryCorps || [];
    const allGenerals = gameState?.generals || [];
    const [expandedWarId, setExpandedWarId] = useState(null);
    // Collect all active wars
    const activeWars = useMemo(() => {
        const wars = [];

        // 1. War with Player
        if (nation.isAtWar) {
            wars.push({
                id: 'player',
                name: gameState?.empireName || '我方',
                isPlayer: true,
                startDate: nation.warStartDay || 0,
                score: nation.warScore || 0, // AI vs Player score usually from AI perspective
            });
        }

        // 2. Wars with other AI nations (use nations array instead of gameState.foreignNations)
        const addedEnemyIds = new Set();
        if (nation.foreignWars) {
            Object.entries(nation.foreignWars).forEach(([enemyId, warData]) => {
                if (warData && warData.isAtWar) {
                    // Look up enemy in nations array
                    const enemy = nations.find(n => n.id === enemyId);
                    // Safety check: Don't show wars with nations that are annexed or invisible
                    if (!enemy || enemy.isAnnexed || enemy.visible === false) return;
                    addedEnemyIds.add(enemyId);
                    wars.push({
                        id: enemy.id,
                        name: enemy.name,
                        isPlayer: false,
                        startDate: warData.warStartDay || 0,
                        score: warData.warScore || 0,
                        linePosition: warData.linePosition,
                        destroyedBuildings: warData.destroyedBuildings || {},
                        warScoreBreakdown: warData.warScoreBreakdown || {},
                        warEvents: warData.warEvents || [],
                        nationEffStr: warData.nationEffStr || 0,
                        enemyEffStr: warData.enemyEffStr || 0,
                        warIntensity: warData.warIntensity || 1,
                        warDuration: warData.warDuration || 0,
                        endScoreThreshold: warData.endScoreThreshold || 0,
                        assignedCorpsIds: warData.assignedCorpsIds || [],
                        assignedEnemyCorpsIds: warData.assignedEnemyCorpsIds || [],
                        enemy,
                    });
                }
            });
        }

        // 3. Reverse lookup: find wars where other AI nations have this nation as enemy
        // (handles cases where nation.foreignWars is missing the entry due to old save data)
        nations.forEach(otherNation => {
            if (!otherNation || otherNation.isAnnexed || otherNation.visible === false) return;
            if (otherNation.id === nation.id) return;
            if (addedEnemyIds.has(otherNation.id)) return; // already added
            const reverseWarData = otherNation.foreignWars?.[nation.id];
            if (reverseWarData && reverseWarData.isAtWar) {
                // Build a mirrored war entry from the enemy's perspective
                const mirroredLinePosition = reverseWarData.linePosition != null
                    ? 100 - reverseWarData.linePosition
                    : null;
                wars.push({
                    id: otherNation.id,
                    name: otherNation.name,
                    isPlayer: false,
                    startDate: reverseWarData.warStartDay || 0,
                    score: -(reverseWarData.warScore || 0),
                    linePosition: mirroredLinePosition,
                    destroyedBuildings: reverseWarData.destroyedBuildings || {},
                    warScoreBreakdown: reverseWarData.warScoreBreakdown || {},
                    warEvents: reverseWarData.warEvents || [],
                    nationEffStr: reverseWarData.enemyEffStr || 0,
                    enemyEffStr: reverseWarData.nationEffStr || 0,
                    warIntensity: reverseWarData.warIntensity || 1,
                    warDuration: reverseWarData.warDuration || 0,
                    endScoreThreshold: reverseWarData.endScoreThreshold || 0,
                    assignedCorpsIds: reverseWarData.assignedEnemyCorpsIds || [],
                    assignedEnemyCorpsIds: reverseWarData.assignedCorpsIds || [],
                    enemy: otherNation,
                });
            }
        });

        return wars;
    }, [nation, gameState, nations]);

    if (activeWars.length === 0) return null;

    const handleWarClick = (warId) => {
        if (warId === 'player') return; // 玩家战争不展开
        setExpandedWarId(prev => prev === warId ? null : warId);
    };

    return (
        <Card className="p-4 bg-red-900/10 border-red-500/20">
            <h3 className="text-xs font-bold text-red-400 uppercase tracking-widest mb-3 flex items-center gap-2 opacity-90">
                <Icon name="Swords" size={14} />
                当前战争
            </h3>
            <div className="space-y-2">
                {activeWars.map(war => {
                    const duration = war.startDate > 0 ? Math.max(0, daysElapsed - war.startDate) : 0;
                    const isExpanded = expandedWarId === war.id;
                    return (
                        <div key={war.id}>
                            <div
                                className={`flex justify-between items-center p-2.5 bg-black/30 rounded border transition-colors ${
                                    war.isPlayer
                                        ? 'border-red-900/30 hover:border-red-500/30'
                                        : 'border-red-900/30 hover:border-yellow-500/40 cursor-pointer'
                                } ${isExpanded ? 'border-yellow-500/50 bg-black/50' : ''}`}
                                onClick={() => handleWarClick(war.id)}
                            >
                                <div className="flex items-center gap-2">
                                    <Icon name="Skull" size={14} className="text-red-500" />
                                    <span className="text-sm text-ancient-parchment font-bold">
                                        VS {war.name}
                                    </span>
                                    {war.isPlayer && (
                                        <Badge variant="danger" className="text-xs scale-90">你</Badge>
                                    )}
                                    {!war.isPlayer && (
                                        <Icon name="ChevronDown" size={12} className={`text-gray-500 transition-transform ${isExpanded ? 'rotate-180' : ''}`} />
                                    )}
                                </div>
                                <div className="text-right">
                                    <div className="text-xs text-red-300 font-mono">
                                        {(war.score > 0 ? '+' : '') + Math.round(war.score)} 分
                                        {/* 僵持标签：分数为0且战争持续超过30天 */}
                                        {Math.round(war.score) === 0 && duration > 30 && (
                                            <span className="ml-1 px-1 py-0.5 text-xs bg-gray-600/40 text-gray-400 rounded">僵持</span>
                                        )}
                                    </div>
                                    <div className="text-xs text-ancient-stone/60">
                                        {duration > 0 ? `持续 ${duration} 天` : '刚开战'}
                                    </div>
                                </div>
                            </div>
                            {war.isPlayer && expandedWarId === 'player' && (
                                <div className="mt-1 p-2 text-xs text-amber-400/80 bg-amber-900/10 rounded border border-amber-800/20 text-center">
                                    在军事面板中查看此战线
                                </div>
                            )}
                            {isExpanded && !war.isPlayer && (
                                <AIWarFrontDetail
                                    war={war}
                                    nation={nation}
                                    enemy={war.enemy}
                                    daysElapsed={daysElapsed}
                                    nations={nations}
                                    militaryCorps={allMilitaryCorps}
                                    generals={allGenerals}
                                    epoch={epoch}
                                />
                            )}
                        </div>
                    );
                })}
            </div>
        </Card>
    );
};

// AI战线区域定义（与玩家战线语义一致）
const AI_FRONT_ZONES = [
    { id: 'our_core', name: '核心区', start: 0, end: 15, category: 'capital', tone: 'bg-blue-800/70' },
    { id: 'our_economic', name: '经济区', start: 15, end: 35, category: 'economic', tone: 'bg-blue-700/50' },
    { id: 'our_frontier', name: '前沿', start: 35, end: 50, category: 'frontier', tone: 'bg-blue-600/30' },
    { id: 'enemy_frontier', name: '前沿', start: 50, end: 65, category: 'frontier', tone: 'bg-red-600/30' },
    { id: 'enemy_economic', name: '经济区', start: 65, end: 85, category: 'economic', tone: 'bg-red-700/50' },
    { id: 'enemy_core', name: '核心区', start: 85, end: 100, category: 'capital', tone: 'bg-red-800/70' },
];

const AI_FRONT_CHECKPOINTS = [15, 35, 50, 65, 85];

// Helper: calculate supply rate from stockpile and logistics data
const getAISupplyInfo = (n, warIntensity = 1, duration = 0) => {
    if (!n) return { supplyRate: 0, label: '未知', tone: 'text-gray-400', dailyCost: 0 };
    const stockpile = n.military?.stockpile || {};
    const logistics = n.military?.logistics || {};
    const pop = n.population || 100;
    const wealth = n.wealth || 500;

    // Estimate daily consumption: food + silver + materiel
    const foodNeed = Math.max(1, pop * 0.005 * warIntensity);
    const silverNeed = Math.max(1, wealth * 0.0003 * warIntensity);
    const totalStockValue = Object.values(stockpile).reduce((s, v) => s + (v || 0), 0);

    // Supply rate = how well stockpile covers daily needs
    const dailyCost = Math.round(foodNeed + silverNeed);
    const sustainDays = dailyCost > 0 ? totalStockValue / dailyCost : 9999;
    const ratio = Math.min(1, sustainDays / 400);

    // Logistics throughput affects effective supply rate
    const throughput = logistics.throughput || 1;
    const effectiveRatio = Math.min(1, ratio * throughput);

    if (effectiveRatio >= 0.8) return { supplyRate: effectiveRatio, label: '充裕', tone: 'text-emerald-400', dailyCost, barColor: 'bg-emerald-400' };
    if (effectiveRatio >= 0.5) return { supplyRate: effectiveRatio, label: '吃紧', tone: 'text-yellow-400', dailyCost, barColor: 'bg-yellow-400' };
    if (effectiveRatio >= 0.2) return { supplyRate: effectiveRatio, label: '困难', tone: 'text-orange-400', dailyCost, barColor: 'bg-red-400' };
    return { supplyRate: effectiveRatio, label: '崩溃', tone: 'text-red-400', dailyCost, barColor: 'bg-red-500' };
};

// AI war force and economy panel (similar to FrontViewPanel ForceColumn + WarEconomy)
const AIWarForcePanel = ({ nation, enemy, militaryCorps, generals, epoch, nationWarCount, enemyWarCount, warIntensity, duration, assignedCorpsIds, assignedEnemyCorpsIds }) => {
    const [showNationCorps, setShowNationCorps] = useState(true);
    const [showEnemyCorps, setShowEnemyCorps] = useState(true);

    // Filter corps for each side — use assigned corps IDs if available (real allocation)
    const nationAssignedSet = useMemo(() => new Set(assignedCorpsIds || []), [assignedCorpsIds]);
    const enemyAssignedSet = useMemo(() => new Set(assignedEnemyCorpsIds || []), [assignedEnemyCorpsIds]);

    const nationCorps = useMemo(() => {
        const allCorps = (militaryCorps || []).filter(c => c?.isAI && c.nationId === nation?.id && getCorpsTotalUnits(c) > 0);
        // If we have allocation data, only show assigned corps; otherwise show all
        return nationAssignedSet.size > 0 ? allCorps.filter(c => nationAssignedSet.has(c.id)) : allCorps;
    }, [militaryCorps, nation?.id, nationAssignedSet]);
    const enemyCorps = useMemo(() => {
        const allCorps = (militaryCorps || []).filter(c => c?.isAI && c.nationId === enemy?.id && getCorpsTotalUnits(c) > 0);
        return enemyAssignedSet.size > 0 ? allCorps.filter(c => enemyAssignedSet.has(c.id)) : allCorps;
    }, [militaryCorps, enemy?.id, enemyAssignedSet]);

    // Aggregate units
    const nationTotalUnits = nationCorps.reduce((s, c) => s + getCorpsTotalUnits(c), 0);
    const enemyTotalUnits = enemyCorps.reduce((s, c) => s + getCorpsTotalUnits(c), 0);

    // Aggregate combat power
    const nationTotalPower = nationCorps.reduce((s, c) => {
        const gen = getCorpsGeneral(generals, c.id);
        return s + calculateCorpsCombatPower(c, gen, epoch);
    }, 0);
    const enemyTotalPower = enemyCorps.reduce((s, c) => {
        const gen = getCorpsGeneral(generals, c.id);
        return s + calculateCorpsCombatPower(c, gen, epoch);
    }, 0);

    // Detailed supply info
    const nationSupplyInfo = getAISupplyInfo(nation, warIntensity, duration);
    const enemySupplyInfo = getAISupplyInfo(enemy, warIntensity, duration);

    // Render a corps card
    const renderCorpsCard = (corps, side) => {
        const gen = getCorpsGeneral(generals, corps.id);
        const units = getCorpsTotalUnits(corps);
        const power = calculateCorpsCombatPower(corps, gen, epoch);
        const borderColor = side === 'nation' ? 'border-blue-800/40' : 'border-red-800/40';
        const nameColor = side === 'nation' ? 'text-blue-300' : 'text-red-300';

        return (
            <div key={corps.id} className={`rounded border ${borderColor} bg-black/20 p-1.5`}>
                <div className="flex items-center justify-between">
                    <div>
                        <span className={`text-xs font-semibold ${nameColor}`}>{corps.name}</span>
                        <span className="text-xs text-gray-500 ml-1">({formatNumberShortCN(units, { decimals: 0 })})</span>
                    </div>
                    <span className="text-xs text-gray-500">战力 {formatNumberShortCN(power, { decimals: 0 })}</span>
                </div>
                <div className="text-xs text-gray-400 mt-0.5">
                    {gen ? `将领 ${gen.name} Lv.${gen.level || 1}` : '无将领'}
                    {' · '}士气 {Math.round(corps.morale || 0)}
                    {corps.frontTask ? ` · ${corps.frontTask === 'assault' ? '主攻' : corps.frontTask === 'guard' ? '守备' : corps.frontTask === 'raid' ? '骚扰' : '预备'}` : ''}
                </div>
            </div>
        );
    };

    // Render supply bar
    const renderSupplyBar = (label, value, max, color) => (
        <div className="mb-1">
            <div className="flex items-center justify-between text-xs text-gray-400 mb-0.5">
                <span>{label}</span>
                <span>{Math.round(value * 100)}%</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-gray-800">
                <div className={`h-full rounded-full ${color}`} style={{ width: `${Math.max(2, (value / max) * 100)}%` }} />
            </div>
        </div>
    );


    return (
        <div className="space-y-2">
            {/* 双方战力面板 */}
            <div className="grid grid-cols-2 gap-2">
                {/* 左侧：nation */}
                <div className="bg-blue-950/20 rounded p-2 border border-blue-900/30">
                    <div className="flex items-center justify-between mb-1.5">
                        <div>
                            <div className="text-xs text-blue-400 font-bold">{nation.name}</div>
                            <div className="text-xs text-gray-500">
                                兵力 {formatNumberShortCN(nationTotalUnits, { decimals: 0 })} · 军团 {nationCorps.length}
                            </div>
                        </div>
                        <div className="text-right text-xs text-gray-500">
                            补给 <span className={nationSupplyInfo.tone}>{nationSupplyInfo.label}</span>
                        </div>
                    </div>
                    {/* Summary stats */}
                    <div className="grid grid-cols-2 gap-1 mb-1.5">
                        <div className="rounded bg-black/20 border border-gray-800/40 p-1">
                            <div className="text-xs text-gray-500">攻防战力</div>
                            <div className="text-xs text-white">{formatNumberShortCN(nationTotalPower, { decimals: 0 })}</div>
                        </div>
                        <div className="rounded bg-black/20 border border-gray-800/40 p-1">
                            <div className="text-xs text-gray-500">补给率</div>
                            <div className={`text-xs ${nationSupplyInfo.tone}`}>{Math.round(nationSupplyInfo.supplyRate * 100)}%</div>
                        </div>
                    </div>
                    {/* Corps list */}
                    <div className="space-y-1">
                        {nationCorps.length === 0 ? (
                            <div className="text-xs text-gray-600 text-center py-1 border border-dashed border-gray-700 rounded">无军团数据</div>
                        ) : (
                            <>
                                <div className="flex items-center justify-between cursor-pointer" onClick={() => setShowNationCorps(!showNationCorps)}>
                                    <span className="text-xs text-blue-400">军团列表 ({nationCorps.length})</span>
                                    <span className="text-xs text-gray-600">{showNationCorps ? '▲' : '▼'}</span>
                                </div>
                                {showNationCorps && nationCorps.map(c => renderCorpsCard(c, 'nation'))}
                            </>
                        )}
                    </div>
                    {nationWarCount > 1 && (
                        <div className="text-xs text-amber-400 mt-1">多线作战 ×{nationWarCount}</div>
                    )}
                </div>

                {/* 右侧：enemy */}
                <div className="bg-red-950/20 rounded p-2 border border-red-900/30">
                    <div className="flex items-center justify-between mb-1.5">
                        <div>
                            <div className="text-xs text-red-400 font-bold">{enemy?.name || '敌方'}</div>
                            <div className="text-xs text-gray-500">
                                兵力 {formatNumberShortCN(enemyTotalUnits, { decimals: 0 })} · 军团 {enemyCorps.length}
                            </div>
                        </div>
                        <div className="text-right text-xs text-gray-500">
                            补给 <span className={enemySupplyInfo.tone}>{enemySupplyInfo.label}</span>
                        </div>
                    </div>
                    {/* Summary stats */}
                    <div className="grid grid-cols-2 gap-1 mb-1.5">
                        <div className="rounded bg-black/20 border border-gray-800/40 p-1">
                            <div className="text-xs text-gray-500">攻防战力</div>
                            <div className="text-xs text-white">{formatNumberShortCN(enemyTotalPower, { decimals: 0 })}</div>
                        </div>
                        <div className="rounded bg-black/20 border border-gray-800/40 p-1">
                            <div className="text-xs text-gray-500">补给率</div>
                            <div className={`text-xs ${enemySupplyInfo.tone}`}>{Math.round(enemySupplyInfo.supplyRate * 100)}%</div>
                        </div>
                    </div>
                    {/* Corps list */}
                    <div className="space-y-1">
                        {enemyCorps.length === 0 ? (
                            <div className="text-xs text-gray-600 text-center py-1 border border-dashed border-gray-700 rounded">无军团数据</div>
                        ) : (
                            <>
                                <div className="flex items-center justify-between cursor-pointer" onClick={() => setShowEnemyCorps(!showEnemyCorps)}>
                                    <span className="text-xs text-red-400">军团列表 ({enemyCorps.length})</span>
                                    <span className="text-xs text-gray-600">{showEnemyCorps ? '▲' : '▼'}</span>
                                </div>
                                {showEnemyCorps && enemyCorps.map(c => renderCorpsCard(c, 'enemy'))}
                            </>
                        )}
                    </div>
                    {enemyWarCount > 1 && (
                        <div className="text-xs text-amber-400 mt-1">多线作战 ×{enemyWarCount}</div>
                    )}
                </div>
            </div>

            {/* 战争经济 */}
            <div className="bg-black/20 rounded p-2 border border-gray-800/20">
                <div className="text-xs text-yellow-400 font-bold mb-1.5">战争经济</div>
                <div className="grid grid-cols-2 gap-2">
                    {/* nation economy */}
                    <div className="rounded border border-blue-900/20 bg-blue-950/10 p-1.5 space-y-1.5">
                        <div className="text-xs text-blue-400 font-semibold">{nation.name}</div>
                        {renderSupplyBar('补给率', nationSupplyInfo.supplyRate, 1, nationSupplyInfo.barColor)}
                        <div className="grid grid-cols-2 gap-1 text-xs">
                            <div className="flex justify-between"><span className="text-gray-500">军事力量</span><span className="text-gray-300">{(nation.militaryStrength ?? 1.0).toFixed(2)}</span></div>
                            <div className="flex justify-between"><span className="text-gray-500">人口</span><span className="text-gray-300">{formatNumberShortCN(nation.population || 0, { decimals: 0 })}</span></div>
                            <div className="flex justify-between"><span className="text-gray-500">财富</span><span className="text-gray-300">{formatNumberShortCN(nation.wealth || 0, { decimals: 0 })}</span></div>
                            <div className="flex justify-between"><span className="text-gray-500">日军费</span><span className="text-amber-300">≈{formatNumberShortCN(nationSupplyInfo.dailyCost, { decimals: 0 })}</span></div>
                        </div>
                    </div>
                    {/* enemy economy */}
                    <div className="rounded border border-red-900/20 bg-red-950/10 p-1.5 space-y-1.5">
                        <div className="text-xs text-red-400 font-semibold">{enemy?.name || '敌方'}</div>
                        {renderSupplyBar('补给率', enemySupplyInfo.supplyRate, 1, enemySupplyInfo.barColor)}
                        <div className="grid grid-cols-2 gap-1 text-xs">
                            <div className="flex justify-between"><span className="text-gray-500">军事力量</span><span className="text-gray-300">{(enemy?.militaryStrength ?? 1.0).toFixed(2)}</span></div>
                            <div className="flex justify-between"><span className="text-gray-500">人口</span><span className="text-gray-300">{formatNumberShortCN(enemy?.population || 0, { decimals: 0 })}</span></div>
                            <div className="flex justify-between"><span className="text-gray-500">财富</span><span className="text-gray-300">{formatNumberShortCN(enemy?.wealth || 0, { decimals: 0 })}</span></div>
                            <div className="flex justify-between"><span className="text-gray-500">日军费</span><span className="text-amber-300">≈{formatNumberShortCN(enemySupplyInfo.dailyCost, { decimals: 0 })}</span></div>
                        </div>

                    </div>
                </div>
            </div>
        </div>
    );
};

const AIWarFrontDetail = ({ war, nation, enemy, daysElapsed, nations = [], militaryCorps = [], generals = [], epoch = 0 }) => {
    const [showEvents, setShowEvents] = useState(false);
    // linePosition may be null in old saves; default to 50 (neutral front)
    const linePos = war.linePosition != null ? war.linePosition : 50;
    const duration = war.warDuration || (war.startDate > 0 ? Math.max(0, daysElapsed - war.startDate) : 0);

    // 多线作战信息
    const nationWarCount = Object.values(nation.foreignWars || {}).filter(w => w?.isAtWar).length;
    const enemyWarCount = enemy ? Object.values(enemy.foreignWars || {}).filter(w => w?.isAtWar).length : 1;

    // 当前所在区域
    const currentZone = AI_FRONT_ZONES.find(z => linePos >= z.start && linePos < z.end) || AI_FRONT_ZONES[AI_FRONT_ZONES.length - 1];

    // 分数明细
    const breakdown = war.warScoreBreakdown || {};
    const hasBreakdown = (breakdown.checkpoint || 0) !== 0 || (breakdown.bonus || 0) !== 0 || (breakdown.occupation || 0) !== 0;

    // 战事日志
    const warEvents = war.warEvents || [];

    // 有效战力
    const nationEffStr = war.nationEffStr || 0;
    const enemyEffStr = war.enemyEffStr || 0;
    const totalEffStr = nationEffStr + enemyEffStr;
    const nationStrPercent = totalEffStr > 0 ? Math.round((nationEffStr / totalEffStr) * 100) : 50;

    // 战争强度
    const warIntensity = war.warIntensity || 1;

    // 建筑破坏统计
    const nationDestroyed = war.destroyedBuildings?.[nation.id] || {};
    const enemyDestroyed = war.destroyedBuildings?.[enemy?.id] || {};
    const nationDestroyedTotal = Object.values(nationDestroyed).reduce((s, c) => s + c, 0);
    const enemyDestroyedTotal = Object.values(enemyDestroyed).reduce((s, c) => s + c, 0);

    const formatBuildingList = (destroyed) => {
        const entries = Object.entries(destroyed).filter(([, c]) => c > 0);
        if (entries.length === 0) return null;
        const bldgConfig = BUILDINGS || [];
        return entries.map(([bId, cnt]) => {
            const def = bldgConfig.find(b => b.id === bId);
            return `${def?.name || bId} ×${cnt}`;
        }).join('、');
    };

    // 结束条件估算
    const endThreshold = war.endScoreThreshold || 0;
    const absoluteScore = Math.abs(war.score || 0);
    const scoreProgress = endThreshold > 0 ? Math.min(1, absoluteScore / endThreshold) : 0;

    return (
        <div className="mt-1 p-3 bg-gray-900/40 rounded border border-gray-700/30 space-y-3">
            {/* 战线位置条 */}
            <div>
                <div className="mb-1 flex items-center justify-between text-xs text-gray-400">
                    <span className="text-blue-400">{nation.name} 领土</span>
                    <span>战线位置 {linePos.toFixed(1)}%</span>
                    <span className="text-red-400">{enemy?.name || '敌方'} 领土</span>
                </div>
                <div className="relative h-4 overflow-hidden rounded-full border border-slate-700/40 bg-gray-900/80">
                    <div className="absolute inset-0 flex">
                        {AI_FRONT_ZONES.map((zone) => (
                            <div
                                key={zone.id}
                                className={`${currentZone?.id === zone.id ? 'opacity-100 ring-1 ring-yellow-300/40' : 'opacity-50'} ${zone.tone} h-full`}
                                style={{ width: `${zone.end - zone.start}%` }}
                                title={zone.name}
                            />
                        ))}
                    </div>
                    {AI_FRONT_CHECKPOINTS.map((cp) => (
                        <div key={cp} className="absolute top-0 h-full w-px bg-white/25" style={{ left: `${cp}%` }} />
                    ))}
                    <div className="absolute top-0 h-full" style={{ left: `${linePos}%`, transform: 'translateX(-50%)' }}>
                        <div className="h-full w-1 rounded-full bg-yellow-300 shadow-[0_0_6px_rgba(253,224,71,0.7)]" />
                    </div>
                </div>
                <div className="mt-0.5 flex justify-between text-xs text-gray-500">
                    <span>核心区</span>
                    <span>经济区</span>
                    <span>边境</span>
                    <span>经济区</span>
                    <span>核心区</span>
                </div>
            </div>

            {/* 战争概览 */}
            <div className="grid grid-cols-3 gap-2 text-center">
                <div className="bg-black/30 rounded p-1.5">
                    <div className="text-xs text-gray-500">战争分数</div>
                    <div className={`text-xs font-bold ${war.score > 0 ? 'text-emerald-400' : war.score < 0 ? 'text-red-400' : 'text-gray-300'}`}>
                        {war.score > 0 ? '+' : ''}{Math.round(war.score)}
                    </div>
                </div>
                <div className="bg-black/30 rounded p-1.5">
                    <div className="text-xs text-gray-500">当前区域</div>
                    <div className="text-xs text-amber-300">{currentZone.name}</div>
                </div>
                <div className="bg-black/30 rounded p-1.5">
                    <div className="text-xs text-gray-500">持续天数</div>
                    <div className="text-xs text-gray-200">{duration > 0 ? `${duration}天` : '刚开战'}</div>
                </div>
            </div>

            {/* 分数明细 */}
            {hasBreakdown && (
                <div className="bg-black/20 rounded p-2 border border-gray-800/20">
                    <div className="text-xs text-cyan-400 font-bold mb-1.5">分数明细</div>
                    <div className="grid grid-cols-3 gap-2 text-center">
                        <div>
                            <div className="text-xs text-gray-500">检查点推进</div>
                            <div className={`text-xs font-semibold ${(breakdown.checkpoint || 0) > 0 ? 'text-emerald-400' : (breakdown.checkpoint || 0) < 0 ? 'text-red-400' : 'text-gray-400'}`}>
                                {(breakdown.checkpoint || 0) > 0 ? '+' : ''}{breakdown.checkpoint || 0}
                            </div>
                        </div>
                        <div>
                            <div className="text-xs text-gray-500">实力差奖分</div>
                            <div className={`text-xs font-semibold ${(breakdown.bonus || 0) > 0 ? 'text-emerald-400' : (breakdown.bonus || 0) < 0 ? 'text-red-400' : 'text-gray-400'}`}>
                                {(breakdown.bonus || 0) > 0 ? '+' : ''}{breakdown.bonus || 0}
                            </div>
                        </div>
                        <div title="包含持续占领分和消耗分">
                            <div className="text-xs text-gray-500">占领/消耗</div>
                            <div className={`text-xs font-semibold ${(breakdown.occupation || 0) > 0 ? 'text-emerald-400' : (breakdown.occupation || 0) < 0 ? 'text-red-400' : 'text-gray-400'}`}>
                                {(breakdown.occupation || 0) > 0 ? '+' : ''}{breakdown.occupation || 0}
                            </div>
                        </div>
                    </div>
                    {/* 结束条件进度 */}
                    {endThreshold > 0 && (
                        <div className="mt-2">
                            <div className="flex items-center justify-between text-xs text-gray-500 mb-0.5">
                                <span>结束阈值进度</span>
                                <span>{absoluteScore} / {endThreshold}</span>
                            </div>
                            <div className="h-1.5 overflow-hidden rounded-full bg-gray-800">
                                <div
                                    className={`h-full rounded-full transition-all ${scoreProgress >= 0.8 ? 'bg-emerald-400' : scoreProgress >= 0.5 ? 'bg-yellow-400' : 'bg-gray-500'}`}
                                    style={{ width: `${Math.max(2, scoreProgress * 100)}%` }}
                                />
                            </div>
                        </div>
                    )}
                </div>
            )}

            {/* 有效战力对比条 */}
            {totalEffStr > 0 && (
                <div className="bg-black/20 rounded p-2 border border-gray-800/20">
                    <div className="text-xs text-purple-400 font-bold mb-1.5">有效战力对比</div>
                    <div className="flex items-center gap-2 mb-1">
                        <span className="text-xs text-blue-400 w-16 text-right">{nationEffStr.toLocaleString()}</span>
                        <div className="flex-1 h-3 rounded-full overflow-hidden bg-gray-800 flex">
                            <div className="bg-blue-500/70 h-full" style={{ width: `${nationStrPercent}%` }} />
                            <div className="bg-red-500/70 h-full" style={{ width: `${100 - nationStrPercent}%` }} />
                        </div>
                        <span className="text-xs text-red-400 w-16">{enemyEffStr.toLocaleString()}</span>
                    </div>
                    <div className="text-xs text-gray-500 text-center">
                        {nationStrPercent > 55 ? `${nation.name}占优` : nationStrPercent < 45 ? `${enemy?.name || '敌方'}占优` : '势均力敌'}
                        {' · '}战力 = 本战线分配军团的实际战斗力
                    </div>
                </div>
            )}

            {/* 双方战力面板 */}
            <AIWarForcePanel
                nation={nation}
                enemy={enemy}
                militaryCorps={militaryCorps}
                generals={generals}
                epoch={epoch}
                nationWarCount={nationWarCount}
                enemyWarCount={enemyWarCount}
                warIntensity={warIntensity}
                duration={duration}
                assignedCorpsIds={war.assignedCorpsIds}
                assignedEnemyCorpsIds={war.assignedEnemyCorpsIds}
            />

            {/* 近期战事 */}
            {warEvents.length > 0 && (
                <div className="bg-black/20 rounded p-2 border border-gray-800/20">
                    <div
                        className="flex items-center justify-between cursor-pointer"
                        onClick={() => setShowEvents(!showEvents)}
                    >
                        <div className="text-xs text-yellow-400 font-bold">近期战事 ({warEvents.length})</div>
                        <span className="text-xs text-gray-500">{showEvents ? '▲ 收起' : '▼ 展开'}</span>
                    </div>
                    {showEvents && (
                        <div className="mt-1.5 space-y-1 max-h-40 overflow-y-auto">
                            {[...warEvents].reverse().map((evt, i) => (
                                <div key={i} className="flex items-start gap-2 text-xs">
                                    <span className="text-gray-600 shrink-0">Day {evt.day}</span>
                                    <span className="text-gray-300 flex-1">{evt.text}</span>
                                    <span className={`shrink-0 font-mono ${evt.score > 0 ? 'text-emerald-400' : evt.score < 0 ? 'text-red-400' : 'text-gray-500'}`}>
                                        {evt.score > 0 ? '+' : ''}{evt.score}
                                    </span>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* 建筑破坏统计 */}
            {(nationDestroyedTotal > 0 || enemyDestroyedTotal > 0) && (
                <div className="bg-black/20 rounded p-2 border border-gray-800/20">
                    <div className="text-xs text-orange-400 font-bold mb-1">建筑破坏统计</div>
                    <div className="grid grid-cols-2 gap-2 text-xs">
                        <div>
                            <span className="text-blue-400">{nation.name}:</span>
                            <span className="text-red-300 ml-1">
                                {nationDestroyedTotal > 0 ? `被毁 ${nationDestroyedTotal} 座` : '无损失'}
                            </span>
                            {nationDestroyedTotal > 0 && (
                                <div className="text-xs text-gray-500 mt-0.5">{formatBuildingList(nationDestroyed)}</div>
                            )}
                        </div>
                        <div>
                            <span className="text-red-400">{enemy?.name || '敌方'}:</span>
                            <span className="text-red-300 ml-1">
                                {enemyDestroyedTotal > 0 ? `被毁 ${enemyDestroyedTotal} 座` : '无损失'}
                            </span>
                            {enemyDestroyedTotal > 0 && (
                                <div className="text-xs text-gray-500 mt-0.5">{formatBuildingList(enemyDestroyed)}</div>
                            )}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default React.memo(NationDetailView);
