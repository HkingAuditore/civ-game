// 文明崛起 - 主应用文件
// 使用拆分后的钩子和组件，保持代码简洁

import React, { useEffect, useRef, useState, useMemo, useCallback } from 'react';
import { GAME_SPEEDS, EPOCHS, RESOURCES, STRATA, calculateArmyFoodNeed, calculateTotalArmyExpense, BUILDINGS, EVENTS, checkAndCreateCoalitionDemandEvent, LOG_STORAGE_LIMIT } from './config';
import { getCalendarInfo } from './utils/calendar';
import { calculateTotalDailySalary } from './logic/officials/manager';
import { enactDecree, getAllTimedDecrees } from './logic/officials/cabinetSynergy';
import { useGameState, useGameLoop, useGameActions, useSound, useEpicTheme, useViewportHeight, useDevicePerformance, useAchievements, useThrottledSelector, UI_THROTTLE_PRESETS, useOtaUpdate } from './hooks';
// [PERF] useStoreSync 禁用：11 个 Zustand store 当前零消费者，同步纯属浪费
// import { useStoreSync } from './stores/useStoreSync';
import { useTutorialSystem } from './hooks/useTutorialSystem';
import { TutorialOverlay } from './components/tutorial/TutorialOverlay';
import {
    Icon,
    FloatingText
} from './components/common/UIComponents';
import { BattleNotification } from './components/common/BattleNotification';
import { EpicCard, DiamondDivider, AncientPattern } from './components/common/EpicDecorations';
import { MusicPlayer } from './components/common/MusicPlayer';
import { AnimatePresence, motion } from 'framer-motion';
import { StatusBar } from './components/layout/StatusBar';
import { EraBackground } from './components/layout/EraBackground';
import { BottomNav } from './components/layout/BottomNav';
import { GameControls } from './components/layout/GameControls';
import { BottomSheet } from './components/tabs/BottomSheet';
import { BuildingDetails } from './components/tabs/BuildingDetails';
import {
    StrataPanel,
    StratumDetailSheet,
    LogPanel,
    SettingsPanel,
    EmpireScene,
    BuildTab,
    MilitaryTab,
    ResourcePanel,
    TechTab,
    PoliticsTab,
    DiplomacyTab,
    OverviewTab,
    BattleResultModal,
    StratumDetailModal,
    ResourceDetailModal,
    PopulationDetailModal,
    AnnualReportModal,
    AnnualReportHistoryModal,
    TutorialModal,
    WikiModal,
} from './components';
import { EconomicDashboard } from './components/modals/EconomicDashboard';
import { UnitDetailSheet } from './components/panels/UnitDetailSheet';
import { TechDetailSheet } from './components/panels/TechDetailSheet';
import { DecreeDetailSheet } from './components/panels/DecreeDetailSheet';
import { EventDetail } from './components/modals/EventDetail';
import { DifficultySelectionModal } from './components/modals/DifficultySelectionModal';
import { SaveSlotModal } from './components/modals/SaveSlotModal';
import { SaveTransferModal } from './components/modals/SaveTransferModal';
import { AchievementsModal } from './components/modals/AchievementsModal';
import { IdeologyEmergenceModal } from './components/modals/IdeologyEmergenceModal';
import OfficialOverstaffModal from './components/modals/OfficialOverstaffModal';
import { collectAnnualSnapshot, generateExportText } from './utils/annualReport';

const ANNUAL_REPORT_IDEOLOGY_REWARD = {
    S: 90,
    A: 60,
    B: 38,
    C: 15,
    D: 0,
    F: 0,
};
import { AchievementToast } from './components/common/AchievementToast';
import { DonateModal } from './components/modals/DonateModal';
import { CHANGELOG } from './config/changelog';
import { ChangelogModal } from './components/modals/ChangelogModal';
import { executeStrategicAction, STRATEGIC_ACTIONS } from './logic/strategicActions';
import { assignCorpsToFront, removeCorpsFromFront, getPlayerSide } from './logic/diplomacy/frontSystem';
import { setTacticOrder, createBattle, processReinforcement, isBattleActive } from './logic/diplomacy/battleSystem';
import { getCorpsTotalUnits } from './logic/diplomacy/corpsSystem';
import { getOrganizationStage, getPhaseFromStage } from './logic/organizationSystem';
import { createPromiseTask, PROMISE_CONFIG } from './logic/promiseTasks';
import { selectIdeology } from './logic/ideology/ideologyEmergence';
import { getEmergenceThreshold } from './logic/ideology/ideologyScoring';
import { IDEOLOGY_MAP } from './config/ideologies';
import { initGA, setDimensions } from './analytics/gaInit';
import {
    installGlobalErrorHandlers,
    setAnalyticsContextGetter,
    trackIdeologyEmergenceSelect,
    trackIdeologyEmergenceSkip,
    trackProgressionStart,
    trackErrorCritical,
    trackErrorWarning,
    trackErrorInfo,
} from './analytics/gaTracker';
import { initCustomBackend, updateDimensions } from './analytics/customBackend';
import { setReportCallback } from './utils/crashReporter';

const EPOCH_DIMENSIONS = ['stone', 'bronze', 'classical', 'feudal', 'exploration', 'enlightenment', 'industrial', 'information', 'future'];

const PerfOverlay = () => {
    const [stats, setStats] = useState(null);
    const [isVisible, setIsVisible] = useState(true);
    // 从localStorage读取debug设置
    const [debugEnabled, setDebugEnabled] = useState(() => {
        if (typeof window === 'undefined') return false;
        const stored = localStorage.getItem('debugPerfOverlay');
        return stored === 'true';
    });

    useEffect(() => {
        // 监听localStorage变化
        const handleStorageChange = () => {
            if (typeof window === 'undefined') return;
            const stored = localStorage.getItem('debugPerfOverlay');
            setDebugEnabled(stored === 'true');
        };

        window.addEventListener('storage', handleStorageChange);
        // 也监听自定义事件，用于同一页面内的更新
        window.addEventListener('debugSettingsChanged', handleStorageChange);

        return () => {
            window.removeEventListener('storage', handleStorageChange);
            window.removeEventListener('debugSettingsChanged', handleStorageChange);
        };
    }, []);

    useEffect(() => {
        if (!debugEnabled) return;

        const timer = setInterval(() => {
            if (typeof window === 'undefined') return;
            const next = window.__PERF_STATS;
            if (next) {
                setStats(next);
            }
        }, 500);

        return () => clearInterval(timer);
    }, [debugEnabled]);

    if (!debugEnabled || !isVisible) return null;

    const sectionEntries = stats?.sections
        ? Object.entries(stats.sections)
            .filter(([, value]) => Number.isFinite(value) && value > 0)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 4)
        : [];

    return (
        <div className="fixed right-2 top-16 z-[9999] bg-black/70 text-green-300 border border-green-600/40 rounded px-2 py-1 text-xs font-mono pointer-events-auto">
            <div className="flex items-center justify-between gap-2">
                <span>PERF</span>
                <button
                    type="button"
                    className="text-green-300 hover:text-white"
                    onClick={() => setIsVisible(false)}
                >
                    ✕
                </button>
            </div>
            <div>day: {stats?.day ?? '-'}</div>
            <div>total: {stats?.totalMs ? stats.totalMs.toFixed(1) : '-'} ms</div>
            <div>sim: {stats?.simMs ? stats.simMs.toFixed(1) : '-'} ms</div>
            <div>apply: {stats?.applyMs ? stats.applyMs.toFixed(1) : '-'} ms</div>
            <div>nations: {stats?.nations ?? '-'}</div>
            <div>overseas: {stats?.overseas ?? '-'}</div>
            <div>foreign: {stats?.foreign ?? '-'}</div>
            <div>other: {stats?.otherMs ? stats.otherMs.toFixed(1) : '-'} ms</div>
            {sectionEntries.map(([label, value]) => (
                <div key={label}>
                    {label}: {value.toFixed(1)} ms
                </div>
            ))}
        </div>
    );
};

/**
 * 文明崛起主应用组件
 * 整合所有游戏系统和UI组件
 */
export default function App() {
    // 使用自定义钩子管理状态
    const gameState = useGameState();

    // 调试：检查gameState是否正确初始化（所有 Hooks 调用完毕后再进行条件判断）
    if (!gameState) {
        console.error('gameState is null or undefined');
        return <div className="min-h-screen bg-gray-900 text-white flex items-center justify-center">
            <div className="text-center">
                <h1 className="text-2xl font-bold mb-4">游戏状态初始化失败</h1>
                <p>请检查浏览器控制台获取更多信息</p>
            </div>
        </div>;
    }

    // 将所有依赖 gameState 的逻辑移到这个组件中
    return <GameApp gameState={gameState} />;
}

/**
 * 游戏主应用渲染组件
 * 仅在 gameState 初始化成功后渲染
 */
function GameApp({ gameState }) {
    // 应用史诗主题
    const epicTheme = useEpicTheme(gameState.epoch);

    // 初始化动态视口高度（解决移动端 vh 不准确问题）
    useViewportHeight();

    // 初始化设备性能检测（自动启用低端设备优化）
    useDevicePerformance();

    // [PERF] useStoreSync 禁用：11 个 Zustand store 当前零消费者
    // useStoreSync(gameState);

    // OTA 热更新（仅原生平台生效）
    useOtaUpdate();

    // 添加日志函数 - 用 ref 持有 setLogs，让 addLog 引用稳定
    const setLogsRef = useRef(gameState?.setLogs);
    setLogsRef.current = gameState?.setLogs;
    const addLog = useCallback((msg) => {
        if (setLogsRef.current) {
            setLogsRef.current(prev => [msg, ...prev].slice(0, LOG_STORAGE_LIMIT));
        }
    }, []);

    // 现在 gameState 肯定存在，可以安全调用这些钩子
    const actions = useGameActions(gameState, addLog);
    useGameLoop(gameState, addLog, actions);
    const { playSound, SOUND_TYPES } = useSound();

    // 交互式教程系统
    const tutorialSystem = useTutorialSystem({
        gameState,
        currentTab: gameState.activeTab,
        onComplete: () => {
            addLog('🎓 交互式新手教程完成！祝你建立伟大的文明！');
        },
    });

    const [showStrata, setShowStrata] = useState(false);
    const lastEventCheckDayRef = useRef(null);
    const [showMarket, setShowMarket] = useState(false);  // 新增：控制国内市场弹窗
    const [showSaveTransferModal, setShowSaveTransferModal] = useState(false); // 新增：控制存档传输弹窗
    const [showAchievementsModal, setShowAchievementsModal] = useState(false);
    const [showDonateModal, setShowDonateModal] = useState(false);
    const [showChangelogModal, setShowChangelogModal] = useState(false);

    // GameAnalytics 初始化
    useEffect(() => {
        initGA();
        initCustomBackend({
            difficulty: null,
            scenario: 'freeplay',
        });
        installGlobalErrorHandlers();
        setDimensions({
            difficulty: gameState.difficulty || 'easy',
            scenario: 'freeplay',
            epoch: EPOCH_DIMENSIONS[gameState.epoch] || 'stone',
        });
        trackProgressionStart(gameState.epoch || 0);

        // 将 crashReporter 的实时上报回调接入 analytics
        setReportCallback((record) => {
            const msg = `[CrashReporter] ${record.type}: ${record.message}`;
            trackErrorCritical(msg.slice(0, 256));
        });

        // 上报上次会话遗留的崩溃日志
        const pendingCrash = window.__CIV_PENDING_CRASH__;
        const abnormalExit = window.__CIV_ABNORMAL_EXIT__;
        if (pendingCrash) {
            const REAL_CRASH_TYPES = new Set([
                'uncaught_error', 'unhandled_rejection', 'react_render_error',
                'worker_crash', 'worker_create_fail', 'worker_circuit_broken',
            ]);
            const msg = `[PrevSession] ${pendingCrash.type}: ${pendingCrash.message} (v${pendingCrash.appVersion}, mem=${pendingCrash.memoryMB}MB)`;
            if (REAL_CRASH_TYPES.has(pendingCrash.type)) {
                trackErrorCritical(msg.slice(0, 256));
            } else {
                trackErrorInfo(msg.slice(0, 256));
            }
            // trackError* already calls bufferErrorEvent internally — no extra call needed
            delete window.__CIV_PENDING_CRASH__;
        }
        if (abnormalExit && !pendingCrash) {
            const msg = `[PrevSession] abnormal_exit: session not properly closed (possible OOM/force-kill, lastAlive=${new Date(abnormalExit.lastAliveAt).toISOString()})`;
            trackErrorWarning(msg.slice(0, 256));
            // trackErrorWarning already calls bufferErrorEvent internally
            delete window.__CIV_ABNORMAL_EXIT__;
        }
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    // Update analytics difficulty when it changes or after save load stabilizes
    useEffect(() => {
        // Debounce to avoid sending stale default before save loads
        const timer = setTimeout(() => {
            updateDimensions({
                difficulty: gameState.difficulty || 'easy',
                scenario: 'freeplay',
            });
        }, 2000);
        return () => clearTimeout(timer);
    }, [gameState.difficulty]);

    useEffect(() => {
        const playerNation = (gameState.nations || []).find((nation) => (
            nation?.isPlayer
            || nation?.id === 'player'
            || nation?.id === 0
        ));
        setAnalyticsContextGetter(() => ({
            daysElapsed: gameState.daysElapsed,
            epoch: EPOCH_DIMENSIONS[gameState.epoch] || null,
            playerNationId: playerNation?.id || 'player',
            playerNationName: playerNation?.name || gameState.empireName || '我的帝国',
        }));
        return () => {
            setAnalyticsContextGetter(null);
        };
    }, [gameState.daysElapsed, gameState.epoch, gameState.nations, gameState.empireName]);

    // Detect if player is opening a new version for the first time, auto-show changelog
    // Skip for brand-new players who haven't completed the tutorial yet
    useEffect(() => {
        const tutorialDone = localStorage.getItem('tutorial_completed');
        if (!tutorialDone) return;
        const latestVersion = CHANGELOG[0]?.version;
        const lastSeenVersion = localStorage.getItem('lastSeenChangelogVersion');
        if (latestVersion && lastSeenVersion !== latestVersion) {
            setShowChangelogModal(true);
        }
    }, []);
    const [showEconomicDashboard, setShowEconomicDashboard] = useState(false); // 新增：控制经济数据看板
    const [welcomeBackMsg, setWelcomeBackMsg] = useState(null);

    // Save session summary on page hide for welcome-back experience
    useEffect(() => {
        const saveSessionSummary = () => {
            if (!gameState.daysElapsed || gameState.daysElapsed < 10) return;
            const summary = {
                population: gameState.population,
                epoch: gameState.epoch,
                silver: Math.floor(gameState.resources?.silver || 0),
                techCount: (gameState.techsUnlocked || []).length,
                empireName: gameState.empireName || '我的帝国',
                timestamp: Date.now(),
            };
            try { localStorage.setItem('civ_session_summary', JSON.stringify(summary)); } catch (_) { /* ignore */ }
        };
        window.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') saveSessionSummary();
        });
        window.addEventListener('pagehide', saveSessionSummary);
        return () => {
            window.removeEventListener('pagehide', saveSessionSummary);
        };
    }, [gameState.daysElapsed, gameState.population, gameState.epoch, gameState.resources?.silver, gameState.techsUnlocked, gameState.empireName]);

    // Show welcome-back banner on mount
    useEffect(() => {
        try {
            const raw = localStorage.getItem('civ_session_summary');
            if (!raw) return;
            const summary = JSON.parse(raw);
            const hoursAway = (Date.now() - (summary.timestamp || 0)) / 3600000;
            if (hoursAway < 0.5) return; // at least 30 min away
            setWelcomeBackMsg(`欢迎回来！${summary.empireName} 在等你 — 人口 ${summary.population}，已研发 ${summary.techCount} 项科技`);
            const timer = setTimeout(() => setWelcomeBackMsg(null), 6000);
            return () => clearTimeout(timer);
        } catch (_) { /* ignore */ }
    }, []);

    // 官员超编检测状态
    const [showOfficialOverstaffModal, setShowOfficialOverstaffModal] = useState(false);
    const prevCapacityRef = useRef(null);
    const overstaffModalShownRef = useRef(false); // Track if modal has been shown to prevent re-triggering

    // 检测官员超编情况
    // [FIX] Remove isPaused and showOfficialOverstaffModal from deps to prevent infinite loop
    useEffect(() => {
        const currentCapacity = gameState.officialCapacity ?? 2;
        const currentOfficials = gameState.officials || [];
        const officialCount = currentOfficials.length;

        // 首次加载时初始化
        if (prevCapacityRef.current === null) {
            prevCapacityRef.current = currentCapacity;
            return;
        }

        // 检测容量是否减少导致超编
        if (officialCount > currentCapacity && currentCapacity < prevCapacityRef.current) {
            // 容量减少且官员超编，且尚未显示弹窗
            if (!overstaffModalShownRef.current) {
                overstaffModalShownRef.current = true;
                setShowOfficialOverstaffModal(true);
                // 暂停游戏
                gameState.setIsPaused(true);
            }
        }

        prevCapacityRef.current = currentCapacity;
    }, [gameState.officialCapacity, gameState.officials, gameState.setIsPaused]);

    // 处理官员超编解雇
    const handleOfficialOverstaffFire = useCallback((officialId) => {
        if (actions.fireExistingOfficial) {
            actions.fireExistingOfficial(officialId);
        }
    }, [actions]);

    // 事件系统：按游戏内天数定期触发随机事件
    useEffect(() => {
        const currentDay = gameState.daysElapsed || 0;

        // 初始化参考天数（避免刚载入就立刻触发）
        if (lastEventCheckDayRef.current == null) {
            lastEventCheckDayRef.current = currentDay;
            return;
        }

        // 游戏暂停或已有事件时不触发新的随机事件
        if (gameState.isPaused || gameState.currentEvent) return;

        const deltaDays = currentDay - lastEventCheckDayRef.current;

        // 每经过 30 个游戏内日检查一次
        if (deltaDays >= 30) {
            lastEventCheckDayRef.current = currentDay;

            // 优先检查联盟诉求事件（在野阶层影响力>=20%）
            // 只传递可序列化的数据，避免 Worker 序列化错误
            const coalitionEventData = {
                rulingCoalition: gameState.rulingCoalition,
                classInfluence: gameState.classInfluence,
                totalInfluence: gameState.totalInfluence,
                popStructure: gameState.popStructure,
                classExpense: gameState.classExpense,
                daysElapsed: gameState.daysElapsed,
            };
            const coalitionEvent = checkAndCreateCoalitionDemandEvent(coalitionEventData, 60);
            if (coalitionEvent) {
                actions.triggerDiplomaticEvent(coalitionEvent);
                return;
            }

            // 10% 概率触发随机事件
            if (Math.random() < 0.1) {
                actions.triggerRandomEvent();
            }
        }
    }, [gameState.daysElapsed, gameState.isPaused, gameState.currentEvent, actions, gameState.rulingCoalition, gameState.classInfluence, gameState.totalInfluence, gameState.popStructure, gameState.classExpense]);

    const [isSettingsOpen, setIsSettingsOpen] = useState(false);
    const [isWikiOpen, setIsWikiOpen] = useState(false);
    const [showDifficultyModal, setShowDifficultyModal] = useState(false); // 难度选择弹窗
    const [showSaveSlotModal, setShowSaveSlotModal] = useState(false); // 存档槽位弹窗
    const [saveSlotModalMode, setSaveSlotModalMode] = useState('save'); // 'save' | 'load'
    // 未保存进度保护：pendingAction 记录用户原本想执行的操作（'load' | 'newGame'）
    const [showUnsavedConfirm, setShowUnsavedConfirm] = useState(false);
    const [pendingAction, setPendingAction] = useState(null); // { type: 'load' | 'newGame' }
    const [showEmpireScene, setShowEmpireScene] = useState(false);
    const [showReportHistory, setShowReportHistory] = useState(false); // Historical annual report viewer
    const [activeSheet, setActiveSheet] = useState({ type: null, data: null });
    const [warfrontFocusRequest, setWarfrontFocusRequest] = useState(null);
    const [pendingWarDeployment, setPendingWarDeployment] = useState(null);
    const knownPlayerFrontIdsRef = useRef(new Set());

    // Responsive detection: only render sidebars on desktop to avoid hidden components consuming resources
    const [isDesktop, setIsDesktop] = useState(() => window.innerWidth >= 1024);
    const [isTablet, setIsTablet] = useState(() => window.innerWidth >= 768);

    useEffect(() => {
        const handleResize = () => {
            setIsDesktop(window.innerWidth >= 1024);
            setIsTablet(window.innerWidth >= 768);
        };
        window.addEventListener('resize', handleResize);
        return () => window.removeEventListener('resize', handleResize);
    }, []);

    // Global keyboard shortcuts: Space to toggle pause, Escape to close menus
    useEffect(() => {
        const handleKeyDown = (event) => {
            // Ignore if typing in an input field, textarea, or contenteditable element
            const target = event.target;
            if (
                target.tagName === 'INPUT' ||
                target.tagName === 'TEXTAREA' ||
                target.isContentEditable
            ) {
                return;
            }

            // Space key: Toggle pause/play
            if (event.code === 'Space') {
                event.preventDefault(); // Prevent page scrolling
                gameState.setIsPaused(prev => !prev);
                return;
            }

            // Escape key: Close menus/modals in priority order
            if (event.key === 'Escape') {
                // Priority 1: Close activeSheet (building details, stratum details, etc.)
                if (activeSheet.type !== null) {
                    setActiveSheet({ type: null, data: null });
                    return;
                }

                // Priority 2: Close settings panel
                if (isSettingsOpen) {
                    setIsSettingsOpen(false);
                    return;
                }

                // Priority 3: Close wiki modal
                if (isWikiOpen) {
                    setIsWikiOpen(false);
                    return;
                }

                // Priority 4: Close battle result modal
                if (gameState.battleResult) {
                    gameState.setBattleResult(null);
                    return;
                }

                // Priority 5: Close stratum detail modal
                if (gameState.stratumDetailView) {
                    gameState.setStratumDetailView(null);
                    return;
                }

                // Priority 6: Close resource detail modal
                if (gameState.resourceDetailView) {
                    gameState.setResourceDetailView(null);
                    return;
                }

                // Priority 7: Close population detail modal
                if (gameState.populationDetailView) {
                    gameState.setPopulationDetailView(false);
                    return;
                }

                // Priority 8: Close strata panel (mobile)
                if (showStrata) {
                    setShowStrata(false);
                    return;
                }

                // Priority 9: Close market panel (mobile)
                if (showMarket) {
                    setShowMarket(false);
                    return;
                }

                // Priority 10: Close empire scene panel
                if (showEmpireScene) {
                    setShowEmpireScene(false);
                    return;
                }

                // Note: currentEvent and festivalModal have their own ESC handling via BottomSheet
                // and may have preventEscapeClose enabled, so we don't handle them here
            }
        };

        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [
        gameState,
        activeSheet.type,
        isSettingsOpen,
        isWikiOpen,
        showStrata,
        showMarket,
        showEmpireScene
    ]);

    // 处理事件选项选择
    const handleEventOption = (eventId, option) => {
        const selectedOption = option || {};
        const currentEvent =
            gameState.currentEvent && gameState.currentEvent.id === eventId
                ? gameState.currentEvent
                : null;
        const fallbackEvent = currentEvent || EVENTS.find(evt => evt.id === eventId);
        const eventName = fallbackEvent?.name;
        const optionText = selectedOption.text;

        actions.handleEventOption(eventId, option);
        playSound(SOUND_TYPES.CLICK);
        // 恢复事件触发前的暂停状态，而不是无条件取消暂停
        gameState.setIsPaused(gameState.pausedBeforeEvent);

        if (eventName) {
            const detail = optionText ? `「${optionText}」` : '所选方案';
            addLog(`📜 事件「${eventName}」已执行${detail}`);
        } else if (optionText) {
            addLog(`📜 已执行事件选项「${optionText}」`);
        }
    };

    // Handle annual report close: save baseline, archive report, and resume
    const handleReportClose = useCallback(() => {
        const modal = gameState.festivalModal;
        const reportYear = modal?.year;
        const reportData = modal?.reportData;
        const reportGrade = reportData?.scoring?.grade;
        const ideologyReward = ANNUAL_REPORT_IDEOLOGY_REWARD[reportGrade] || 0;
        // Archive report to history (keep max 10 years to save memory)
        if (reportYear && reportData) {
            const MAX_REPORT_HISTORY = 10;
            gameState.setAnnualReportHistory(prev => {
                const next = [...prev, { year: reportYear, epoch: gameState.epoch, reportData }];
                return next.length > MAX_REPORT_HISTORY ? next.slice(-MAX_REPORT_HISTORY) : next;
            });
        }
        if (ideologyReward > 0 && typeof gameState.setIdeologyScore === 'function') {
            gameState.setIdeologyScore(prev => (prev || 0) + ideologyReward);
            addLog(`⚡ 年度经营报告获评 ${reportGrade} 级，获得 ${ideologyReward} 点理念分。`);
        }
        // Save current snapshot as next year's baseline
        const newBaseline = collectAnnualSnapshot(gameState);
        gameState.setAnnualReportBaseline(newBaseline);
        if (typeof gameState.setAnnualReportAccumulator === 'function') {
            gameState.setAnnualReportAccumulator({
                daysCount: 0,
                gdpSum: 0,
                cpiSum: 0,
                ppiSum: 0,
                taxSum: 0,
                fiscalNetIncomeSum: 0,
            });
        }
        // Close modal
        gameState.setFestivalModal(null);
        // Restore pause state
        gameState.setIsPaused(gameState.pausedBeforeEvent);
        if (reportYear) {
            addLog(`📋 第 ${reportYear} 年年度报告已阅。`);
        }
    }, [gameState, addLog]);

    // Handle annual report export: copy text to clipboard
    const handleReportExport = useCallback(async () => {
        const modal = gameState.festivalModal;
        if (!modal?.reportData) return;
        const text = generateExportText(
            modal.reportData,
            gameState.empireName,
            modal.year,
            gameState.epoch
        );
        try {
            await navigator.clipboard.writeText(text);
            addLog('📋 年度报告已复制到剪贴板');
        } catch {
            // Fallback for environments without clipboard API
            window.prompt('请手动复制以下报告文本：', text);
        }
    }, [gameState, addLog]);

    // 处理教程完成
    const handleTutorialComplete = () => {
        gameState.setShowTutorial(false);
        localStorage.setItem('tutorial_completed', 'true');
        addLog('🎓 新手引导完成！祝你建立伟大的文明！');
    };

    // 处理跳过教程
    const handleTutorialSkip = () => {
        gameState.setShowTutorial(false);
        localStorage.setItem('tutorial_completed', 'true');
        addLog('ℹ️ 已跳过教程，可以在右侧查看治理指南。');
    };

    // 删除 GameControls 中的 confirm 对话框，使用弹窗替代
    // 参见 GameControls.jsx 中的重置按钮

    // 重新打开教程（同时支持原静态教程和新交互式教程）
    const handleReopenTutorial = () => {
        // 优先启动交互式教程
        tutorialSystem.resetTutorial();
        addLog('📖 重新打开交互式教程');
        // 如果还需要原静态教程：gameState.setShowTutorial(true);
    };

    // 手动采集函数
    const manualGather = (e) => {
        gameState.setClicks(prev => [...prev, {
            id: Date.now(),
            x: e.clientX,
            y: e.clientY,
            text: "+1",
            color: "text-white"
        }]);
        gameState.setResources(prev => ({
            ...prev,
            silver: (prev.silver || 0) + 1
        }), { reason: 'manual_gather_silver' });
    };

    // 新增：处理显示建筑详情的函数 - memoized
    const handleShowBuildingDetails = useCallback((buildingId, options = {}) => {
        const building = BUILDINGS.find(b => b.id === buildingId);
        if (building) {
            setActiveSheet({ type: 'building', data: building, options });
        }
    }, []);

    // 新增：关闭 BottomSheet 的函数 - memoized
    const closeSheet = useCallback(() => setActiveSheet({ type: null, data: null }), []);

    // 处理阶层详情点击 - memoized
    const handleStratumDetailClick = useCallback((stratumKey) => {
        setActiveSheet({ type: 'stratum', data: stratumKey });
    }, []);

    // 处理军事单位详情点击 - memoized
    const handleShowUnitDetails = useCallback((unit) => {
        setActiveSheet({ type: 'unit', data: unit });
    }, []);

    // 处理科技详情点击 - memoized
    const handleShowTechDetails = useCallback((tech, status) => {
        setActiveSheet({ type: 'tech', data: { tech, status } });
    }, []);

    // 处理政策详情点击 - memoized
    const handleShowDecreeDetails = useCallback((decree) => {
        setActiveSheet({ type: 'decree', data: decree });
    }, []);

    // === Military front/battle callbacks ===
    // Use ref to read latest gameState inside stable callbacks, preventing
    // [gameState] dependency from destabilizing the entire effect chain (React #185).
    const gameStateRef = useRef(gameState);
    gameStateRef.current = gameState;

    // Assign a corps to a front (update front.assignedCorps + corps.status)
    // If there's an active battle on the front, the corps joins as reinforcement
    const handleAssignCorpsToFront = useCallback((frontId, corpsId) => {
        const gs = gameStateRef.current;
        const fronts = gs.activeFronts || [];
        const front = fronts.find(f => f.id === frontId);
        if (!front) return;

        const playerSide = getPlayerSide(front);
        if (!playerSide) return;

        const updatedFront = assignCorpsToFront(front, corpsId, playerSide);
        gs.setActiveFronts(prev => prev.map(f => f.id === frontId ? updatedFront : f));

        const activeBattles = gs.activeBattles || [];
        const frontBattle = activeBattles.find(b => b.frontId === frontId && isBattleActive(b));
        const corps = (gs.militaryCorps || []).find(c => c.id === corpsId);

        if (frontBattle && corps) {
            const reinforcedBattle = processReinforcement(frontBattle, playerSide, corps.units || {}, corps);
            gs.setActiveBattles(prev => prev.map(b =>
                b.id === frontBattle.id ? reinforcedBattle : b
            ));
            gs.setMilitaryCorps(prev => prev.map(c =>
                c.id === corpsId ? { ...c, status: 'in_combat', assignedFrontId: frontId, frontTask: c.frontTask || 'assault' } : c
            ));
        } else {
            gs.setMilitaryCorps(prev => prev.map(c =>
                c.id === corpsId ? { ...c, status: 'deployed', assignedFrontId: frontId, frontTask: c.frontTask || 'assault' } : c
            ));
        }
    }, []);

    // Remove a corps from a front (restore to idle)
    const handleRemoveCorpsFromFront = useCallback((frontId, corpsId) => {
        const gs = gameStateRef.current;
        const fronts = gs.activeFronts || [];
        const front = fronts.find(f => f.id === frontId);
        if (!front) return;

        const playerSide = getPlayerSide(front);
        if (!playerSide) return;

        const updatedFront = removeCorpsFromFront(front, corpsId, playerSide);
        gs.setActiveFronts(prev => prev.map(f => f.id === frontId ? updatedFront : f));

        gs.setMilitaryCorps(prev => prev.map(c =>
            c.id === corpsId ? { ...c, status: 'idle', assignedFrontId: null } : c
        ));
    }, []);

    // Set battle tactic for the player side
    const handleSetBattleTactic = useCallback((battleId, side, tacticId) => {
        gameStateRef.current.setActiveBattles(prev => prev.map(b => {
            if (b.id !== battleId) return b;
            return setTacticOrder(b, side, tacticId);
        }));
    }, []);

    // Create a new battle on a front
    const handleCreateBattle = useCallback((battleParams) => {
        if (!battleParams?.attackerCorps || !battleParams?.defenderCorps) return;
        const battle = createBattle(battleParams);
        if (!battle) return;
        const gs = gameStateRef.current;
        gs.setActiveBattles(prev => [...prev, battle]);
        if (battleParams.front?.id) {
            gs.setActiveFronts(prev => prev.map(front =>
                front.id === battleParams.front.id ? { ...front, activeBattleId: battle.id } : front
            ));
        }
        const corpsIds = [battleParams.attackerCorps?.id, battleParams.defenderCorps?.id].filter(Boolean);
        if (corpsIds.length > 0) {
            gs.setMilitaryCorps(prev => prev.map(c =>
                corpsIds.includes(c.id) ? { ...c, status: 'in_combat' } : c
            ));
        }
    }, []);

    // Set tactical posture for a front
    const handleSetPosture = useCallback((frontId, posture) => {
        gameStateRef.current.setActiveFronts(prev => prev.map(f =>
            f.id === frontId ? { ...f, posture } : f
        ));
    }, []);

    const focusMilitaryWarfront = useCallback((frontId = null) => {
        gameStateRef.current.setActiveTab('military');
        setWarfrontFocusRequest({
            frontId: frontId || null,
            token: Date.now(),
        });
    }, []);

    const scheduleWarfrontFocus = useCallback((frontId = null) => {
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(() => focusMilitaryWarfront(frontId));
            return;
        }
        setTimeout(() => focusMilitaryWarfront(frontId), 0);
    }, [focusMilitaryWarfront]);

    const handleDeclareWarFollowUp = useCallback(({ targetNationId, autoDeployCorpsId = null } = {}) => {
        if (!targetNationId) return;
        setPendingWarDeployment({
            targetNationId,
            autoDeployCorpsId: autoDeployCorpsId || null,
        });
    }, []);

    const estimateMilitaryPower = () => {
        const army = gameState.army || {};
        const totalUnits = Object.values(army).reduce((sum, count) => sum + (count || 0), 0);
        let capacity = 0;
        Object.entries(gameState.buildings || {}).forEach(([buildingId, count]) => {
            if (!count) return;
            const building = BUILDINGS.find(b => b.id === buildingId);
            if (building?.output?.militaryCapacity) {
                capacity += building.output.militaryCapacity * count;
            }
        });
        if (capacity <= 0) {
            return totalUnits > 0 ? 0.5 : 0;
        }
        return Math.min(1, totalUnits / capacity);
    };

    const playerActiveFronts = useMemo(() => (
        (gameState.activeFronts || []).filter((front) =>
            front?.status === 'active' && (front.attackerId === 'player' || front.defenderId === 'player')
        )
    ), [gameState.activeFronts]);

    const playerReserveCorps = useMemo(() => (
        (gameState.militaryCorps || [])
            .filter((corps) => !corps?.isAI && !corps?.assignedFrontId && corps?.status === 'idle' && getCorpsTotalUnits(corps) > 0)
            .sort((left, right) => {
                const unitDiff = getCorpsTotalUnits(right) - getCorpsTotalUnits(left);
                if (unitDiff !== 0) return unitDiff;
                return Number(right?.morale || 100) - Number(left?.morale || 100);
            })
    ), [gameState.militaryCorps]);

    // 自愈：清理将领与军团之间的孤立引用
    // 触发场景：异常崩溃、HMR、AI 军团清理流程异常等可能让 general.assignedCorpsId
    // 指向已不存在的军团；同理 corps.generalId 也可能指向已被解除/兼任失效的将领。
    // 这种孤立引用会让“将领已被指派”逻辑成立，从而在军团面板中无法重新指派、
    // 并阻止官员面板上的解雇操作。这里在状态层一次性修正。
    useEffect(() => {
        const generals = gameState.generals;
        const militaryCorps = gameState.militaryCorps;
        if (!Array.isArray(generals) || generals.length === 0) return;

        const corpsList = Array.isArray(militaryCorps) ? militaryCorps : [];
        const validCorpsIds = new Set(corpsList.map((c) => c?.id).filter(Boolean));
        const validGeneralIds = new Set(generals.map((g) => g?.id).filter(Boolean));

        let generalsChanged = false;
        const healedGenerals = generals.map((g) => {
            if (!g) return g;
            if (g.assignedCorpsId && !validCorpsIds.has(g.assignedCorpsId)) {
                generalsChanged = true;
                return { ...g, assignedCorpsId: null };
            }
            return g;
        });

        let corpsChanged = false;
        const healedCorps = corpsList.map((c) => {
            if (!c) return c;
            if (c.generalId && !validGeneralIds.has(c.generalId)) {
                corpsChanged = true;
                return { ...c, generalId: null };
            }
            return c;
        });

        if (generalsChanged && typeof gameState.setGenerals === 'function') {
            gameState.setGenerals(healedGenerals);
        }
        if (corpsChanged && typeof gameState.setMilitaryCorps === 'function') {
            gameState.setMilitaryCorps(healedCorps);
        }
    }, [gameState.generals, gameState.militaryCorps, gameState.setGenerals, gameState.setMilitaryCorps]);

    const undeployedPlayerFronts = useMemo(() => (
        playerActiveFronts.filter((front) => {
            const playerSide = getPlayerSide(front);
            if (!playerSide) return false;
            return (front.assignedCorps?.[playerSide] || []).length === 0;
        })
    ), [playerActiveFronts]);

    const firstUndeployedPlayerFront = undeployedPlayerFronts[0] || null;
    const firstUndeployedEnemyName = useMemo(() => {
        if (!firstUndeployedPlayerFront) return '前线';
        const enemyId = firstUndeployedPlayerFront.attackerId === 'player'
            ? firstUndeployedPlayerFront.defenderId
            : firstUndeployedPlayerFront.attackerId;
        return gameState.nations?.find((nation) => nation.id === enemyId)?.name || enemyId || '前线';
    }, [firstUndeployedPlayerFront, gameState.nations]);

    useEffect(() => {
        const nextKnownIds = new Set(playerActiveFronts.map((front) => front.id));
        const newUndeployedFront = playerActiveFronts.find((front) => {
            const playerSide = getPlayerSide(front);
            if (!playerSide) return false;
            const isNewFront = !knownPlayerFrontIdsRef.current.has(front.id);
            const hasNoPlayerCorps = (front.assignedCorps?.[playerSide] || []).length === 0;
            return isNewFront && hasNoPlayerCorps;
        });

        knownPlayerFrontIdsRef.current = nextKnownIds;

        if (newUndeployedFront) {
            scheduleWarfrontFocus(newUndeployedFront.id);
            if (!pendingWarDeployment?.targetNationId) {
                addLog('⚠️ 新战线已生成，但你还没有部署军团。');
            }
        }
    }, [addLog, pendingWarDeployment?.targetNationId, playerActiveFronts, scheduleWarfrontFocus]);

    useEffect(() => {
        if (!pendingWarDeployment?.targetNationId) return;

        const matchingFront = playerActiveFronts.find((front) => {
            const enemyId = front.attackerId === 'player' ? front.defenderId : front.attackerId;
            return enemyId === pendingWarDeployment.targetNationId;
        });
        if (!matchingFront) return;

        scheduleWarfrontFocus(matchingFront.id);

        if (!pendingWarDeployment.autoDeployCorpsId) {
            setPendingWarDeployment(null);
            return;
        }

        const gs = gameStateRef.current;
        const corps = (gs.militaryCorps || []).find((item) => item.id === pendingWarDeployment.autoDeployCorpsId);
        if (!corps || corps.isAI || corps.assignedFrontId || corps.status !== 'idle' || getCorpsTotalUnits(corps) <= 0) {
            addLog('⚠️ 预定派往前线的军团当前不可用，已为你打开战局页。');
            setPendingWarDeployment(null);
            return;
        }

        const playerSide = getPlayerSide(matchingFront);
        const alreadyAssigned = (matchingFront.assignedCorps?.[playerSide] || []).includes(corps.id);
        if (!alreadyAssigned) {
            handleAssignCorpsToFront(matchingFront.id, corps.id);
            const enemyId = matchingFront.attackerId === 'player' ? matchingFront.defenderId : matchingFront.attackerId;
            const enemyName = gs.nations?.find((nation) => nation.id === enemyId)?.name || enemyId || '敌军';
            addLog(`🛡️ ${corps.name} 已自动派往对 ${enemyName} 的前线。`);
        }

        setPendingWarDeployment(null);
    }, [addLog, handleAssignCorpsToFront, pendingWarDeployment, playerActiveFronts, scheduleWarfrontFocus]);

    const clampOrganization = (value) => Math.max(0, Math.min(100, value ?? 0));

    // 处理策略行动
    const handleStrategicAction = (actionId, stratumKey) => {
        console.log('[STRATEGIC ACTION] Executing:', actionId, 'on', stratumKey);

        const action = STRATEGIC_ACTIONS[actionId];
        if (!action) {
            addLog(`❌无效的策略行动 ${actionId}`);
            return;
        }

        const stratumName = STRATA[stratumKey]?.name || stratumKey;
        const cooldownKey = `${actionId}_${stratumKey}`;

        // 构建简化的游戏状况用于检查
        const simpleGameState = {
            resources: gameState.resources,
            organizationStates: gameState.rebellionStates,
            popStructure: gameState.popStructure,
            actionCooldowns: gameState.actionCooldowns || {},
            actionUsage: gameState.actionUsage || {},
            population: gameState.population || 0,
            militaryPower: estimateMilitaryPower(),
            classApproval: gameState.classApproval || {},
            classInfluence: gameState.classInfluence || {},
            nations: gameState.nations || [],
        };

        // 执行策略行动
        const result = executeStrategicAction(actionId, stratumKey, simpleGameState);

        if (!result.success) {
            addLog(`❌${stratumName}: ${result.message}`);
            return;
        }

        // 扣除资源
        if (result.effects.resourceCost) {
            gameState.setResources(prev => {
                const newRes = { ...prev };
                if (result.effects.resourceCost.silver) {
                    newRes.silver = Math.max(0, (newRes.silver || 0) - result.effects.resourceCost.silver);
                }
                if (result.effects.resourceCost.culture) {
                    newRes.culture = Math.max(0, (newRes.culture || 0) - result.effects.resourceCost.culture);
                }
                return newRes;
            }, { reason: 'strategic_action_cost', meta: { actionId, stratumKey } });
        }

        if (action.cooldown > 0) {
            gameState.setActionCooldowns(prev => ({
                ...(prev || {}),
                [cooldownKey]: action.cooldown,
            }));
        }
        gameState.setActionUsage(prev => ({
            ...(prev || {}),
            [cooldownKey]: ((prev && prev[cooldownKey]) || 0) + 1,
        }));

        if ((result.effects.organizationChanges && Object.keys(result.effects.organizationChanges).length > 0) || result.effects.resistanceChange) {
            gameState.setRebellionStates(prev => {
                const newStates = { ...prev };

                // 处理组织度变化
                if (result.effects.organizationChanges) {
                    Object.entries(result.effects.organizationChanges).forEach(([key, change]) => {
                        const currentState = newStates[key] || {};
                        const nextValue = clampOrganization((currentState.organization || 0) + change);
                        const stage = getOrganizationStage(nextValue);
                        newStates[key] = {
                            ...currentState,
                            organization: nextValue,
                            stage,
                            phase: getPhaseFromStage(stage),
                        };
                    });
                }

                // 处理抵抗力增加
                if (result.effects.resistanceChange) {
                    const key = stratumKey; // 抵抗力应用到当前目标阶层
                    const currentState = newStates[key] || {};
                    const currentResistance = currentState.resistance || 0;
                    newStates[key] = {
                        ...currentState,
                        resistance: Math.min(100, currentResistance + result.effects.resistanceChange),
                    };
                }

                return newStates;
            });
        }

        if (Array.isArray(result.effects.specialEffects)) {
            result.effects.specialEffects.forEach(effect => {
                if (!effect) return;
                if (effect.type === 'organizationPause' && effect.stratum && effect.duration) {
                    gameState.setRebellionStates(prev => ({
                        ...prev,
                        [effect.stratum]: {
                            ...(prev?.[effect.stratum] || {}),
                            organizationPaused: Math.max(effect.duration, prev?.[effect.stratum]?.organizationPaused || 0),
                        },
                    }));
                } else if (effect.type === 'promiseTask' && effect.stratum) {
                    const targetName = STRATA[effect.stratum]?.name || effect.stratum;
                    // 构建上下文供智能选择承诺类型
                    const promiseContext = {
                        nations: gameState.nations,
                        taxPolicies: gameState.taxPolicies,
                        market: gameState.market,
                        classWealth: gameState.classWealth,
                        classApproval: gameState.classApproval,
                        needsReport: {},
                        classIncome: gameState.classIncome || {},
                        popStructure: gameState.popStructure,
                        classShortages: gameState.classShortages || {},
                        epoch: gameState.epoch,
                        techsUnlocked: gameState.techsUnlocked || [],
                    };
                    const task = createPromiseTask({
                        stratumKey: effect.stratum,
                        stratumName: targetName,
                        currentDay: gameState.daysElapsed || 0,
                        failurePenalty: effect.failurePenalty || { organization: 50 },
                        context: promiseContext,
                    });
                    if (task) {
                        gameState.setPromiseTasks(prev => [...(prev || []), task]);
                        const maintainInfo = task.maintainDuration > 0
                            ? `（需保持${task.maintainDuration}天）`
                            : '';
                        addLog(`📜 你向${targetName}承诺：${task.description}${maintainInfo}`);
                    }
                } else if (effect.type === 'divideEffect' && effect.target && effect.rival) {
                    const targetLabel = STRATA[effect.target]?.name || effect.target;
                    const rivalLabel = STRATA[effect.rival]?.name || effect.rival;
                    addLog(`🪓 ${targetLabel} 与 ${rivalLabel} 的矛盾被挑起。`);
                }
            });
        }

        if (result.effects.approvalChanges && Object.keys(result.effects.approvalChanges).length > 0) {
            const newApprovalEntries = Object.entries(result.effects.approvalChanges)
                .filter(([, change]) => change.value !== 0)
                .map(([stratum, change]) => ({
                    stratum,
                    currentValue: change.value,
                    remainingDays: change.duration || 30,
                    source: `策略行动:${action.name}`,
                }));
            if (newApprovalEntries.length > 0) {
                gameState.setActiveEventEffects(prev => ({
                    ...(prev || {}),
                    approval: [
                        ...(Array.isArray(prev?.approval) ? prev.approval : []),
                        ...newApprovalEntries,
                    ],
                }));
            }
        }

        if (result.effects.stabilityChange) {
            gameState.setStability(prev => Math.max(0, Math.min(100, prev + result.effects.stabilityChange)));
        }

        const costParts = [];
        if (result.effects.resourceCost?.silver) costParts.push(`${result.effects.resourceCost.silver}银币`);
        if (result.effects.resourceCost?.culture) costParts.push(`${result.effects.resourceCost.culture}文化`);
        const costStr = costParts.length > 0 ? ` (消耗${costParts.join('、')})` : '';
        addLog(`⚡${result.message}${costStr}`);
    };

    const currentMilitaryPower = estimateMilitaryPower();

    // 计算奉献和军队相关数据
    const taxes = gameState.taxes || { total: 0, breakdown: { headTax: 0, industryTax: 0, subsidy: 0 }, efficiency: 1 };
    const dayScale = 1; // 收入计算已不受gameSpeed影响，固定为1
    // [FIX] Merge loose army + corps units for unified food/expense calculations
    const allPlayerMilitaryUnits = useMemo(() => {
        const merged = { ...(gameState.army || {}) };
        for (const corps of (gameState.militaryCorps || [])) {
            if (corps?.isAI) continue;
            for (const [unitId, count] of Object.entries(corps?.units || {})) {
                if (count > 0) merged[unitId] = (merged[unitId] || 0) + count;
            }
        }
        return merged;
    }, [gameState.army, gameState.militaryCorps]);
    const armyFoodNeed = calculateArmyFoodNeed(allPlayerMilitaryUnits);
    const wageRatio = gameState.militaryWageRatio || 1;
    // 新军费计算系统：使用完整的维护成本计算（包含规模惩罚和时代加成）
    const armyExpenseData = calculateTotalArmyExpense(
        allPlayerMilitaryUnits,
        gameState.market?.prices || {},
        gameState.epoch || 0,
        gameState.population || 100,
        wageRatio
    );
    // [FIX] 从window对象读取simulation返回的军费数据（临时方案）
    // 因为React state更新延迟，gameState.dailyMilitaryExpense总是undefined
    const simulationMilitaryExpense = gameState.dailyMilitaryExpense || window.__GAME_MILITARY_EXPENSE__;
    const militaryUpkeepMod = gameState.modifiers?.officialEffects?.militaryUpkeepMod || 0;
    // console.log('[App.jsx] Military expense final:', {
    //     simulationData: simulationMilitaryExpense,
    //     localCalc: armyExpenseData.dailyExpense,
    //     using: simulationMilitaryExpense?.dailyExpense || armyExpenseData.dailyExpense
    // });
    // 优先使用simulation数据，fallback到本地计算
    const silverUpkeepPerDay = simulationMilitaryExpense?.dailyExpense || armyExpenseData.dailyExpense;
    const tradeStats = gameState.tradeStats || { tradeTax: 0 };
    const tradeTax = tradeStats.tradeTax || 0;
    const tradeTaxForAchievements = tradeTax;
    const playerInstallmentExpense = (gameState.playerInstallmentPayment && gameState.playerInstallmentPayment.remainingDays > 0)
        ? gameState.playerInstallmentPayment.amount
        : 0;
    // 计算强制补贴支出
    const forcedSubsidyExpense = Array.isArray(gameState.activeEventEffects?.forcedSubsidy)
        ? gameState.activeEventEffects.forcedSubsidy.reduce((sum, s) => sum + (s.dailyAmount || 0), 0)
        : 0;

    // 计算官员薪水支出
    const officialSalaryPerDay = calculateTotalDailySalary(gameState.officials || []);

    // [FIX] 使用simulation返回的完整军队维护成本，包含资源购买、时代加成、规模惩罚
    const actualArmyUpkeep = gameState.dailyMilitaryExpense?.dailyExpense || silverUpkeepPerDay || 0;

    const baseFiscalIncome = typeof taxes.breakdown?.baseFiscalIncome === 'number'
        ? taxes.breakdown.baseFiscalIncome
        : (taxes.breakdown?.headTax || 0) + (taxes.breakdown?.industryTax || 0) +
        (taxes.breakdown?.businessTax || 0) + (taxes.breakdown?.tariff || 0) +
        (taxes.breakdown?.warIndemnity || 0);
    const incomePercentMultiplier = Number.isFinite(taxes.breakdown?.incomePercentMultiplier)
        ? Number(taxes.breakdown.incomePercentMultiplier)
        : 1;
    const totalFiscalIncome = typeof taxes.breakdown?.totalFiscalIncome === 'number'
        ? taxes.breakdown.totalFiscalIncome
        : baseFiscalIncome * incomePercentMultiplier;
    const fiscalIncomeBonus = totalFiscalIncome - baseFiscalIncome;
    const buildingSilverIncome = gameState.stateBuildingSilverOutput || 0;
    const netSilverPerDay = taxes.total + fiscalIncomeBonus + tradeTax + buildingSilverIncome -
        actualArmyUpkeep - playerInstallmentExpense - forcedSubsidyExpense - officialSalaryPerDay;
    const netSilverClass = netSilverPerDay >= 0 ? 'text-green-300' : 'text-red-300';
    const netChipClasses = netSilverPerDay >= 0
        ? 'text-green-300 bg-green-900/20 hover:bg-green-900/40'
        : 'text-red-300 bg-red-900/20 hover:bg-red-900/40';
    const netTrendIcon = netSilverPerDay >= 0 ? 'TrendingUp' : 'TrendingDown';
    const calendar = getCalendarInfo(gameState.daysElapsed || 0);
    const autoSaveAvailable = gameState.hasAutoSave();
    useAchievements(gameState, { netSilverPerDay, tradeTax: tradeTaxForAchievements, taxes });

    const deferredResources = useThrottledSelector(
        gameState,
        state => state.resources,
        UI_THROTTLE_PRESETS.fast
    );
    const deferredMarket = useThrottledSelector(
        gameState,
        state => state.market,
        UI_THROTTLE_PRESETS.normal
    );
    const deferredBuildings = useThrottledSelector(
        gameState,
        state => state.buildings,
        UI_THROTTLE_PRESETS.slow
    );
    const deferredBuildingUpgrades = useThrottledSelector(
        gameState,
        state => state.buildingUpgrades,
        UI_THROTTLE_PRESETS.slow
    );
    const deferredJobFill = useThrottledSelector(
        gameState,
        state => state.jobFill,
        UI_THROTTLE_PRESETS.normal
    );
    const deferredBuildTabJobFill = useThrottledSelector(
        gameState,
        state => state.jobFill,
        UI_THROTTLE_PRESETS.slow
    );
    const deferredPopStructure = useThrottledSelector(
        gameState,
        state => state.popStructure,
        UI_THROTTLE_PRESETS.normal
    );
    const deferredBuildTabResources = useThrottledSelector(
        gameState,
        state => state.resources,
        UI_THROTTLE_PRESETS.slow
    );
    const deferredBuildTabMarket = useThrottledSelector(
        gameState,
        state => state.market,
        UI_THROTTLE_PRESETS.slow
    );
    const deferredBuildTabBuildingJobsRequired = useThrottledSelector(
        gameState,
        state => state.buildingJobsRequired,
        UI_THROTTLE_PRESETS.slow
    );
    const deferredBuildTabBuildingFinancialData = useThrottledSelector(
        gameState,
        state => state.buildingFinancialData,
        UI_THROTTLE_PRESETS.slow
    );
    const deferredLogs = useThrottledSelector(
        gameState,
        state => state.logs,
        UI_THROTTLE_PRESETS.slow
    );
    const deferredClassApproval = useThrottledSelector(
        gameState,
        state => state.classApproval,
        UI_THROTTLE_PRESETS.normal
    );
    const deferredClassInfluence = useThrottledSelector(
        gameState,
        state => state.classInfluence,
        UI_THROTTLE_PRESETS.normal
    );
    const deferredClassWealth = useThrottledSelector(
        gameState,
        state => state.classWealth,
        UI_THROTTLE_PRESETS.normal
    );
    const deferredClassIncomeWithSubsidy = useThrottledSelector(
        gameState,
        state => {
            const baseIncome = state.classIncome || {};
            const subsidies = state.activeEventEffects?.forcedSubsidy || [];
            if (subsidies.length === 0) return baseIncome;

            const merged = { ...baseIncome };
            subsidies.forEach(s => {
                if (s.stratumKey && s.dailyAmount) {
                    merged[s.stratumKey] = (merged[s.stratumKey] || 0) + s.dailyAmount;
                }
            });
            return merged;
        },
        UI_THROTTLE_PRESETS.normal
    );
    const deferredClassExpense = useThrottledSelector(
        gameState,
        state => state.classExpense,
        UI_THROTTLE_PRESETS.normal
    );
    const deferredClassShortages = useThrottledSelector(
        gameState,
        state => state.classShortages,
        UI_THROTTLE_PRESETS.normal
    );
    const deferredClassLivingStandard = useThrottledSelector(
        gameState,
        state => state.classLivingStandard,
        UI_THROTTLE_PRESETS.slow
    );
    const deferredRebellionStates = useThrottledSelector(
        gameState,
        state => state.rebellionStates,
        UI_THROTTLE_PRESETS.slow
    );

    const handleManualSave = () => {
        // 打开保存弹窗
        setSaveSlotModalMode('save');
        setShowSaveSlotModal(true);
    };

    const handleLoadManual = () => {
        // 有游戏进度时先弹出保护确认，防止丢失未保存进度
        if ((gameState.daysElapsed ?? 0) > 0) {
            setPendingAction({ type: 'load' });
            setShowUnsavedConfirm(true);
            return;
        }
        setSaveSlotModalMode('load');
        setShowSaveSlotModal(true);
    };

    // 未保存进度确认：先保存再继续
    const handleUnsavedSaveFirst = () => {
        setShowUnsavedConfirm(false);
        // 先打开保存弹窗，保存完成后再执行 pendingAction
        setSaveSlotModalMode('save');
        setShowSaveSlotModal(true);
    };

    // 未保存进度确认：直接丢弃进度继续
    const handleUnsavedDiscard = () => {
        const action = pendingAction;
        setShowUnsavedConfirm(false);
        setPendingAction(null);
        if (action?.type === 'load') {
            setSaveSlotModalMode('load');
            setShowSaveSlotModal(true);
        } else if (action?.type === 'newGame') {
            setShowDifficultyModal(true);
        }
    };

    // 未保存进度确认：取消
    const handleUnsavedCancel = () => {
        setShowUnsavedConfirm(false);
        setPendingAction(null);
    };

    const handleSaveToSlot = (slotIndex) => {
        gameState.saveGame({ slotIndex });
        setShowSaveSlotModal(false);
        // 保存完成后，若有待执行的操作（如加载存档/新游戏），继续执行
        if (pendingAction?.type === 'load') {
            setPendingAction(null);
            setSaveSlotModalMode('load');
            setShowSaveSlotModal(true);
        } else if (pendingAction?.type === 'newGame') {
            setPendingAction(null);
            setShowDifficultyModal(true);
        }
    };

    const handleLoadFromSlot = (slotIndex) => {
        gameState.loadGame({ slotIndex });
        setShowSaveSlotModal(false);
    };

    const handleExportSave = async () => {
        if (typeof gameState.exportSaveToBinary === 'function') {
            try {
                await gameState.exportSaveToBinary();
            } catch (error) {
                console.error('Export save failed:', error);
            }
        }
    };

    const handleImportSave = async (file) => {
        if (typeof gameState.importSaveFromBinary === 'function') {
            return gameState.importSaveFromBinary(file);
        }
        return false;
    };

    const handleImportFromClipboard = async () => {
        if (typeof gameState.importSaveFromText === 'function') {
            return gameState.importSaveFromText();
        }
        return false;
    };

    const handleExportClipboard = async () => {
        if (typeof gameState.exportSaveToClipboard === 'function') {
            await gameState.exportSaveToClipboard();
        }
    };

    return (
        <div className="min-h-screen font-epic text-theme-text transition-all duration-1000 relative">
            {/* Dynamic Era Background */}
            <EraBackground epoch={gameState.epoch} opacity={0.08} />
            {(gameState.eventEffectSettings?.logVisibility?.showMusicPlayer ?? false) && <MusicPlayer />}
            <PerfOverlay />
            {/* 浮动文本 */}
            {(gameState.clicks || []).map(c => (
                <FloatingText
                    key={c.id}
                    {...c}
                    onComplete={() => gameState.setClicks(prev => prev.filter(x => x.id !== c.id))}
                />
            ))}

            {/* 顶部状态栏 - 史诗风格 */}
            <div className="fixed top-0 left-0 right-0 z-50">
                <StatusBar
                    gameState={gameState}
                    taxes={taxes}
                    netSilverPerDay={netSilverPerDay}
                    tradeStats={tradeStats}
                    armyFoodNeed={armyFoodNeed}
                    silverUpkeepPerDay={silverUpkeepPerDay}
                    officialSalaryPerDay={officialSalaryPerDay}
                    playerInstallmentPayment={gameState.playerInstallmentPayment}
                    activeEventEffects={gameState.activeEventEffects}
                    onResourceDetailClick={(key) => {
                        if (key === 'silver') {
                            setShowEconomicDashboard(true); // 点击银币打开经济数据看板
                        } else {
                            gameState.setResourceDetailView(key);
                        }
                    }}
                    onPopulationDetailClick={() => gameState.setPopulationDetailView(true)}
                    onStrataClick={() => setShowStrata(true)}  // 新增：打开社会阶层弹窗
                    onMarketClick={() => setShowMarket(true)}  // 新增：打开国内市场弹窗
                    onEmpireSceneClick={() => setShowEmpireScene(true)}  // 新增：点击日期按钮弹出帝国场景
                    onReportHistoryClick={() => setShowReportHistory(true)}  // 新增：点击查看历年报告
                    gameControls={
                        <GameControls
                            isPaused={gameState.isPaused}
                            gameSpeed={gameState.gameSpeed}
                            onPauseToggle={() => gameState.setIsPaused(!gameState.isPaused)}
                            onSpeedChange={(speed) => gameState.setGameSpeed(speed)}
                            onSave={handleManualSave}
                            onLoad={handleLoadManual}
                            onSaveTransfer={() => setShowSaveTransferModal(true)}
                            onAchievements={() => setShowAchievementsModal(true)}
                            onSettings={() => setIsSettingsOpen(true)}
                            onReset={() => {
                                // 有游戏进度时先弹出保护确认，防止丢失未保存进度
                                if ((gameState.daysElapsed ?? 0) > 0) {
                                    setPendingAction({ type: 'newGame' });
                                    setShowUnsavedConfirm(true);
                                } else {
                                    setShowDifficultyModal(true);
                                }
                            }}
                            onTutorial={handleReopenTutorial}
                            onWiki={() => setIsWikiOpen(true)}
                            onDonate={() => setShowDonateModal(true)}
                            onChangelog={() => setShowChangelogModal(true)}
                            onTriggerEvent={actions.triggerRandomEvent}
                        />
                    }
                />
            </div>
            {/* 移动端游戏控制            {/* 移动端游戏控制 - 位于底部导航栏右上方，留有间距 */}
            <div className="lg:hidden fixed bottom-[68px] right-2 z-40 game-controls-landscape" style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
                <div className="origin-bottom-right">
                    <GameControls
                        isPaused={gameState.isPaused}
                        gameSpeed={gameState.gameSpeed}
                        onPauseToggle={() => gameState.setIsPaused(!gameState.isPaused)}
                        onSpeedChange={(speed) => gameState.setGameSpeed(speed)}
                        onSave={handleManualSave}
                        onLoad={handleLoadManual}
                        onSaveTransfer={() => setShowSaveTransferModal(true)}
                        onAchievements={() => setShowAchievementsModal(true)}
                        onSettings={() => setIsSettingsOpen(true)}
                        onReset={() => {
                            if ((gameState.daysElapsed ?? 0) > 0) {
                                setPendingAction({ type: 'newGame' });
                                setShowUnsavedConfirm(true);
                            } else {
                                setShowDifficultyModal(true);
                            }
                        }}
                        onTutorial={handleReopenTutorial}
                        onWiki={() => setIsWikiOpen(true)}
                        onChangelog={() => setShowChangelogModal(true)}
                        menuDirection="up"
                        onTriggerEvent={actions.triggerRandomEvent}
                    />
                </div>
            </div>

            {/* 占位符 - 避免内容被固定头部遮挡 */}
            <div
                className="h-14 sm:h-16 lg:h-20 header-placeholder-landscape header-safe-area-margin"
            ></div>

            {undeployedPlayerFronts.length > 0 && (
                <div className="px-3 pt-2 lg:px-6">
                    <button
                        type="button"
                        onClick={() => focusMilitaryWarfront(firstUndeployedPlayerFront?.id || null)}
                        className="w-full rounded-2xl border border-red-500/40 bg-red-950/35 px-4 py-3 text-left shadow-[0_0_25px_rgba(239,68,68,0.12)] transition-colors hover:bg-red-950/45"
                    >
                        <div className="flex items-start gap-3">
                            <div className="mt-0.5 rounded-full border border-red-500/40 bg-red-900/40 p-2">
                                <Icon name="AlertTriangle" size={16} className="text-red-300" />
                            </div>
                            <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                    <p className="text-sm font-bold text-red-100">
                                        {undeployedPlayerFronts.length > 1
                                            ? `${undeployedPlayerFronts.length} 条战线尚未部署军团`
                                            : `${firstUndeployedEnemyName} 战线尚未部署军团`}
                                    </p>
                                    <span className="rounded-full border border-red-500/30 px-2 py-0.5 text-xs text-red-200">
                                        点击直达 军事 / 战局
                                    </span>
                                </div>
                                <p className="mt-1 text-xs leading-relaxed text-red-100/85">
                                    {playerReserveCorps.length > 0
                                        ? `当前有 ${playerReserveCorps.length} 支空闲军团可派往前线，若不处理，你很容易在开战后忘记部署。`
                                        : '当前没有空闲军团可立即派遣，请先从其他战线撤回军团，或在军团页重新编组后再上前线。'}
                                </p>
                            </div>
                        </div>
                    </button>
                </div>
            )}

            {/* 移动端总览按钮 - 紧贴顶部状态栏下方，史诗金属风格 */}
            <div className="lg:hidden fixed left-1/2 -translate-x-1/2 z-40 overview-btn-safe-area">
                <button
                    type="button"
                    onClick={() => gameState.setActiveTab('overview')}
                    className={`
                        relative px-4 py-1.5 rounded-b-xl
                        flex items-center justify-center gap-1.5
                        transition-all duration-300 ease-out
                        backdrop-blur-md
                        ${gameState.activeTab === 'overview'
                            ? 'scale-105'
                            : 'active:scale-95 hover:scale-102'
                        }
                    `}
                    style={{
                        background: gameState.activeTab === 'overview'
                            ? `linear-gradient(to bottom, color-mix(in srgb, var(--theme-primary) 90%, white), var(--theme-primary), color-mix(in srgb, var(--theme-primary) 80%, black))`
                            : `linear-gradient(to bottom, rgba(55, 65, 81, 0.95), rgba(31, 41, 55, 0.95))`,
                        borderBottom: `2px solid ${gameState.activeTab === 'overview' ? 'var(--theme-accent)' : 'rgba(107, 114, 128, 0.5)'}`,
                        borderLeft: `1px solid ${gameState.activeTab === 'overview' ? 'var(--theme-accent)' : 'rgba(107, 114, 128, 0.3)'}`,
                        borderRight: `1px solid ${gameState.activeTab === 'overview' ? 'var(--theme-accent)' : 'rgba(107, 114, 128, 0.3)'}`,
                        boxShadow: gameState.activeTab === 'overview'
                            ? `0 4px 12px color-mix(in srgb, var(--theme-primary) 40%, transparent), inset 0 1px 0 rgba(255,255,255,0.2)`
                            : `0 2px 8px rgba(0,0,0,0.3), inset 0 1px 0 rgba(255,255,255,0.05)`,
                    }}
                >
                    {/* 金属高光效果 */}
                    <div
                        className="absolute top-0 left-2 right-2 h-px rounded-full"
                        style={{
                            background: gameState.activeTab === 'overview'
                                ? 'linear-gradient(to right, transparent, rgba(255,255,255,0.4), transparent)'
                                : 'linear-gradient(to right, transparent, rgba(255,255,255,0.1), transparent)'
                        }}
                    />

                    {/* 激活状态发光效果 */}
                    {gameState.activeTab === 'overview' && (
                        <div
                            className="absolute inset-0 rounded-b-xl opacity-20 blur-sm"
                            style={{ background: `var(--theme-primary)` }}
                        />
                    )}

                    {/* 图标 */}
                    <Icon
                        name="LayoutDashboard"
                        size={14}
                        className="relative z-10"
                        style={{
                            color: gameState.activeTab === 'overview'
                                ? 'var(--theme-text)'
                                : 'rgb(156, 163, 175)'
                        }}
                    />

                    {/* 标签 */}
                    <span
                        className="relative z-10 text-xs font-bold tab-title"
                        style={{
                            color: gameState.activeTab === 'overview'
                                ? 'var(--theme-text)'
                                : 'rgb(156, 163, 175)'
                        }}
                    >
                        总览
                    </span>
                </button>
            </div>

            {/* 主内容区域 - 移动端优先布局 */}
            <main className="max-w-[1920px] mx-auto px-2 sm:px-4 py-2 sm:py-4 pb-24 lg:pb-4 main-content-landscape" data-epoch={gameState.epoch}>
                {/* 移动端：单列布局，桌面端：三列布局 */}
                <div className="grid grid-cols-1 md:grid-cols-[2fr_8fr] lg:grid-cols-12 gap-3 sm:gap-4">

                    {/* 左侧边栏 - 桌面端显示 (使用条件渲染避免移动端渲染隐藏组件) */}
                    {isTablet && (
                        <aside className="md:col-span-1 lg:col-span-2 space-y-4 order-2 md:order-1 lg:order-1">
                            {/* 国内市场面板 - 紧凑设计 */}
                            <EpicCard variant="ancient" className="p-2 animate-fade-in-up">
                                <ResourcePanel
                                    resources={deferredResources}
                                    rates={gameState.rates}
                                    market={deferredMarket}
                                    epoch={gameState.epoch}
                                    onDetailClick={(key) => gameState.setResourceDetailView(key)}
                                />
                            </EpicCard>

                            {/* 社会阶层面板 */}
                            <StrataPanel
                                popStructure={deferredPopStructure}
                                classApproval={deferredClassApproval}
                                classInfluence={deferredClassInfluence}
                                stability={gameState.stability}
                                population={gameState.population}
                                activeBuffs={gameState.activeBuffs}
                                activeDebuffs={gameState.activeDebuffs}
                                classWealth={deferredClassWealth}
                                classWealthDelta={gameState.classWealthDelta}
                                classShortages={deferredClassShortages}
                                classIncome={deferredClassIncomeWithSubsidy}
                                classExpense={deferredClassExpense}
                                classLivingStandard={deferredClassLivingStandard}
                                rebellionStates={deferredRebellionStates}
                                officials={gameState.officials}
                                dayScale={1}
                                onDetailClick={handleStratumDetailClick}
                            />

                            {/* 手动采集按钮 */}
                            <button
                                onClick={manualGather}
                                className="relative w-full py-3 btn-epic rounded-xl font-bold shadow-epic active:scale-95 transition-all flex items-center justify-center gap-2 overflow-hidden group"
                            >
                                <div className="absolute inset-0 bg-gradient-to-r from-emerald-600/20 via-emerald-500/30 to-emerald-600/20 animate-shimmer" />
                                <Icon name="Pickaxe" size={16} className="relative z-10" />
                                <span className="relative z-10">手动采集</span>
                            </button>
                        </aside>
                    )}

                    {/* 中间内容区 - 主操作面板 */}
                    <section className="md:col-span-1 lg:col-span-8 space-y-3 sm:space-y-4 order-1 md:order-2 lg:order-2">
                        {/* 标签页容器 */}
                        <div className="relative glass-epic rounded-2xl border border-theme-border shadow-monument overflow-hidden min-h-[500px] animate-epic-entrance tab-container-landscape">
                            {/* 背景装饰 */}
                            <AncientPattern opacity={0.02} className="absolute inset-0 text-ancient-gold" />
                            <div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-transparent via-ancient-gold/50 to-transparent" />
                            {/* 桌面端标签页导航 - 使用时代主题色 */}
                            <div className="hidden lg:flex border-b border-theme-border bg-gradient-to-r from-theme-surface/60 via-theme-surface-alt/40 to-theme-surface/60 overflow-x-auto relative">
                                <div className="absolute bottom-0 left-0 right-0 h-px bg-gradient-to-r from-transparent via-theme-accent/40 to-transparent" />
                                {[
                                    { id: 'build', label: '建设', icon: 'Hammer' },
                                    { id: 'military', label: '军事', icon: 'Swords' },
                                    { id: 'tech', label: '知识', icon: 'Cpu' },
                                    { id: 'politics', label: '行政', icon: 'Gavel' },
                                    { id: 'diplo', label: '外交', icon: 'Globe' },
                                ].map(tab => (
                                    <button
                                        key={tab.id}
                                        onClick={() => gameState.setActiveTab(tab.id)}
                                        data-tutorial={`tab-${tab.id}`}
                                        className={`relative flex-1 min-w-[80px] py-2.5 flex items-center justify-center gap-2 text-sm font-bold transition-all group ${gameState.activeTab === tab.id
                                            ? 'border-b-2 shadow-glow'
                                            : 'text-gray-400 hover:text-theme-accent'
                                            }`}
                                        style={gameState.activeTab === tab.id ? {
                                            color: 'var(--theme-accent)',
                                            borderColor: 'var(--theme-primary)',
                                        } : {}}
                                    >
                                        {gameState.activeTab === tab.id && (
                                            <div className="absolute inset-0 bg-gradient-to-b from-theme-primary/15 to-transparent" />
                                        )}
                                        <Icon name={tab.icon} size={16} className="relative z-10" />
                                        <span className="relative z-10 tab-title-serif">{tab.label}</span>
                                        {gameState.activeTab !== tab.id && (
                                            <div className="absolute inset-0 bg-theme-primary/0 group-hover:bg-theme-primary/5 transition-colors" />
                                        )}
                                    </button>
                                ))}
                            </div>

                            {/* 标签页内容 */}
                            <div className="p-3 sm:p-4 relative">
                                {/* 建设标签页 - 始终挂载以预热缓存，避免首次切换卡顿 */}
                                <div style={{ display: gameState.activeTab === 'build' ? 'block' : 'none' }}>
                                    <BuildTab
                                        buildings={deferredBuildings}
                                        resources={deferredBuildTabResources}
                                        epoch={gameState.epoch}
                                        techsUnlocked={gameState.techsUnlocked}
                                        popStructure={deferredPopStructure}
                                        jobFill={deferredBuildTabJobFill}
                                        buildingJobsRequired={deferredBuildTabBuildingJobsRequired}
                                        buildingUpgrades={deferredBuildingUpgrades}
                                        onBuy={actions.buyBuilding}
                                        onSell={actions.sellBuilding}
                                        market={deferredBuildTabMarket}
                                        buildingFinancialData={deferredBuildTabBuildingFinancialData}
                                        onShowDetails={handleShowBuildingDetails}
                                        difficulty={gameState.difficulty}
                                        buildingCostMod={gameState.modifiers?.officialEffects?.buildingCostMod || 0}
                                    />
                                </div>

                                <AnimatePresence mode="wait">
                                    <motion.div
                                        key={gameState.activeTab}
                                        initial={{ opacity: 0, y: 10 }}
                                        animate={{ opacity: 1, y: 0 }}
                                        exit={{ opacity: 0, y: -10 }}
                                        transition={{ duration: 0.2 }}
                                    >
                                        {/* 军事标签页 */}
                                        {gameState.activeTab === 'military' && (
                                            <MilitaryTab
                                                army={gameState.army}
                                                militaryQueue={gameState.militaryQueue}
                                                resources={gameState.resources}
                                                epoch={gameState.epoch}
                                                population={gameState.population}
                                                buildings={gameState.buildings}
                                                nations={gameState.nations}
                                                day={gameState.daysElapsed}
                                                selectedTarget={gameState.selectedTarget}
                                                onRecruit={actions.recruitUnit}
                                                onDisband={actions.disbandUnit}
                                                onDisbandAll={actions.disbandAllUnits}
                                                onCancelTraining={actions.cancelTraining}
                                                onCancelAllTraining={actions.cancelAllTraining}
                                                onSelectTarget={gameState.setSelectedTarget}
                                                onLaunchBattle={actions.launchBattle}
                                                market={gameState.market}
                                                militaryWageRatio={gameState.militaryWageRatio}
                                                onUpdateWageRatio={gameState.setMilitaryWageRatio}
                                                techsUnlocked={gameState.techsUnlocked}
                                                onShowUnitDetails={handleShowUnitDetails}
                                                autoRecruitEnabled={gameState.autoRecruitEnabled}
                                                onToggleAutoRecruit={gameState.setAutoRecruitEnabled}
                                                targetArmyComposition={gameState.targetArmyComposition}
                                                onUpdateTargetComposition={gameState.setTargetArmyComposition}
                                                militaryBonus={gameState.modifiers?.militaryBonus}
                                                ideologyRuleMods={gameState.modifiers?.ideologyRuleMods}
                                                // [FIX] Pass unified expense data (simulation preferred for consistency with StatusBar)
                                                armyExpenseData={simulationMilitaryExpense || armyExpenseData}
                                                difficulty={gameState.difficulty}
                                                // [NEW] Military corps & front system props
                                                militaryCorps={gameState.militaryCorps}
                                                generals={gameState.generals}
                                                activeFronts={gameState.activeFronts}
                                                activeBattles={gameState.activeBattles}
                                                onUpdateCorps={gameState.setMilitaryCorps}
                                                onUpdateGenerals={gameState.setGenerals}
                                                onUpdateArmy={gameState.setArmy}
                                                onAssignCorpsToFront={handleAssignCorpsToFront}
                                                onRemoveCorpsFromFront={handleRemoveCorpsFromFront}
                                                onSetBattleTactic={handleSetBattleTactic}
                                                onCreateBattle={handleCreateBattle}
                                                onSetPosture={handleSetPosture}
                                                officials={gameState.officials}
                                                corpsReplenishQueue={gameState.corpsReplenishQueue}
                                                onUpdateCorpsReplenishQueue={gameState.setCorpsReplenishQueue}
                                                warfrontFocusRequest={warfrontFocusRequest}
                                                onDiplomaticAction={actions.handleDiplomaticAction}
                                            />
                                        )}

                                        {/* 科技标签页 */}
                                        {gameState.activeTab === 'tech' && (
                                            <TechTab
                                                techsUnlocked={gameState.techsUnlocked}
                                                epoch={gameState.epoch}
                                                resources={gameState.resources}
                                                population={gameState.population}
                                                onResearch={actions.researchTech}
                                                onUpgradeEpoch={actions.upgradeEpoch}
                                                canUpgradeEpoch={actions.canUpgradeEpoch}
                                                market={gameState.market}
                                                onShowTechDetails={handleShowTechDetails}
                                                difficulty={gameState.difficulty}
                                                // 理念系统 props
                                                ideologyScore={gameState.ideologyScore}
                                                ideologyScoreSpent={gameState.ideologyScoreSpent}
                                                ideologyCollection={gameState.ideologyCollection}
                                                equippedIdeologies={gameState.equippedIdeologies}
                                                ideologySlotCount={gameState.ideologySlotCount}
                                                ideologyCooldowns={gameState.ideologyCooldowns}
                                                setEquippedIdeologies={gameState.setEquippedIdeologies}
                                                setIdeologyCooldowns={gameState.setIdeologyCooldowns}
                                                setIdeologySlotCount={gameState.setIdeologySlotCount}
                                                techCostMod={gameState.modifiers?.ideologyRuleMods?.techCostMod || 0}
                                                activeBuffs={gameState.activeBuffs || []}
                                            />
                                        )}

                                        {/* 政令标签页 */}
                                        {gameState.activeTab === 'politics' && (
                                            <PoliticsTab
                                                taxPolicies={gameState.taxPolicies}
                                                onUpdateTaxPolicies={gameState.setTaxPolicies}
                                                popStructure={gameState.popStructure}
                                                buildings={gameState.buildings}
                                                market={gameState.market}
                                                epoch={gameState.epoch}
                                                techsUnlocked={gameState.techsUnlocked}
                                                onShowDecreeDetails={handleShowDecreeDetails}
                                                jobFill={gameState.jobFill}
                                                jobsAvailable={gameState.jobsAvailable}
                                                buildingFinancialData={gameState.buildingFinancialData}
                                                // 联盟 props
                                                rulingCoalition={gameState.rulingCoalition}
                                                onUpdateCoalition={gameState.setRulingCoalition}
                                                classInfluence={gameState.classInfluence}
                                                totalInfluence={gameState.totalInfluence}
                                                legitimacy={gameState.legitimacy}
                                                classApproval={gameState.classApproval}

                                                // 银币相关 props
                                                silver={gameState.resources?.silver || 0}
                                                onSpendSilver={(amount) => {
                                                    gameState.setResources(prev => ({
                                                        ...prev,
                                                        silver: Math.max(0, (prev.silver || 0) - amount)
                                                    }), { reason: 'politics_spend_silver', meta: { amount } });
                                                }}

                                                // 官员系统 props
                                                // 官员系统 props
                                                officials={gameState.officials}
                                                candidates={gameState.officialCandidates}
                                                capacity={(() => {
                                                    // 如果 simulation 尚未计算 jobsAvailable.official，从建筑配置直接计算兜底值
                                                    let officialJobs = gameState.jobsAvailable?.official || 0;
                                                    if (officialJobs === 0) {
                                                        BUILDINGS.forEach(b => {
                                                            const cnt = gameState.buildings?.[b.id] || 0;
                                                            if (cnt > 0 && b.jobs?.official) {
                                                                officialJobs += b.jobs.official * cnt;
                                                            }
                                                        });
                                                    }
                                                    return Math.min(officialJobs, gameState.officialCapacity ?? 2);
                                                })()}
                                                jobCapacity={(() => {
                                                    let officialJobs = gameState.jobsAvailable?.official || 0;
                                                    if (officialJobs === 0) {
                                                        BUILDINGS.forEach(b => {
                                                            const cnt = gameState.buildings?.[b.id] || 0;
                                                            if (cnt > 0 && b.jobs?.official) {
                                                                officialJobs += b.jobs.official * cnt;
                                                            }
                                                        });
                                                    }
                                                    return officialJobs;
                                                })()}
                                                maxCapacity={gameState.officialCapacity ?? 2}

                                                lastSelectionDay={gameState.lastSelectionDay}
                                                currentTick={gameState.daysElapsed}
                                                onTriggerSelection={actions.triggerOfficialSelection}
                                                onHire={actions.hireNewOfficial}
                                                onFire={actions.fireExistingOfficial}
                                                onDispose={actions.disposeExistingOfficial}
                                                onUpdateOfficialSalary={actions.updateOfficialSalary}
                                                onUpdateOfficialName={actions.updateOfficialName}
                                                ministerAssignments={gameState.ministerAssignments}
                                                ministerAutoExpansion={gameState.ministerAutoExpansion}
                                                lastMinisterExpansionDay={gameState.lastMinisterExpansionDay}
                                                onAssignMinister={actions.assignMinister}
                                                onClearMinister={actions.clearMinisterRole}
                                                onToggleMinisterAutoExpansion={actions.toggleMinisterAutoExpansion}
                                                resources={gameState.resources}

                                                // [NEW] 传递做事主张检查所需的上下文
                                                stanceContext={{
                                                    classApproval: gameState.classApproval,
                                                    classInfluence: gameState.classInfluence,
                                                    classLivingStandard: gameState.classLivingStandard,
                                                    classIncome: gameState.classIncome || {},
                                                    stability: (gameState.stability ?? 50) / 100, // 转换为0-1范围，与simulation.js保持一致
                                                    legitimacy: gameState.legitimacy,
                                                    rulingCoalition: gameState.rulingCoalition,
                                                    taxPolicies: gameState.taxPolicies,
                                                    market: gameState.market,
                                                    prices: gameState.market?.prices,
                                                    population: gameState.population,
                                                    epoch: gameState.epoch,
                                                    atWar: gameState.atWar || gameState.nations?.some(n => n.isAtWar),
                                                    totalInfluence: gameState.totalInfluence,
                                                    polityEffects: gameState.polityEffects,
                                                }}

                                                // 内阁协同系统 props
                                                classWealth={gameState.classWealth}
                                                activeDecrees={gameState.activeDecrees}
                                                decreeCooldowns={gameState.decreeCooldowns}
                                                quotaTargets={gameState.quotaTargets}
                                                expansionSettings={gameState.expansionSettings}
                                                onUpdateQuotas={(newQuotas) => gameState.setQuotaTargets(newQuotas)}
                                                onUpdateExpansionSettings={(newSettings) => gameState.setExpansionSettings(newSettings)}
                                                // [NEW] 价格管制 props
                                                priceControls={gameState.priceControls}
                                                onUpdatePriceControls={(newControls) => gameState.setPriceControls(newControls)}
                                                onEnactDecree={(decreeId) => {
                                                    // 颁布法令逻辑
                                                    const decree = getAllTimedDecrees()[decreeId];
                                                    if (!decree) return;

                                                    const result = enactDecree(
                                                        decreeId,
                                                        gameState.activeDecrees,
                                                        gameState.decreeCooldowns,
                                                        gameState.daysElapsed
                                                    );

                                                    if (result.success) {
                                                        gameState.setActiveDecrees(result.newActiveDecrees);
                                                        gameState.setDecreeCooldowns(result.newCooldowns);
                                                        if (result.cost > 0) {
                                                            gameState.setResources(prev => ({
                                                                ...prev,
                                                                silver: Math.max(0, (prev.silver || 0) - result.cost)
                                                            }), { reason: 'decree_enact_cost', meta: { decreeId } });
                                                        }
                                                        gameState.setLogs(prev => [`颁布法令：${decree.name}`, ...prev].slice(0, 8));
                                                    }
                                                }}
                                                // [NEW] 忠诚度系统 UI 相关
                                                stability={gameState.stability}
                                                officialsPaid={(gameState.resources?.silver || 0) >= officialSalaryPerDay}

                                                // [NEW] Permanent policy decrees (legacy)
                                                decrees={gameState.decrees}
                                                onToggleDecree={actions.toggleDecree}
                                                generals={gameState.generals}
                                                militaryCorps={gameState.militaryCorps}
                                                changeOfficialPropertyPolicy={actions.changeOfficialPropertyPolicy}
                                            />
                                        )}

                                        {/* 外交标签页 */}
                                        {gameState.activeTab === 'diplo' && (
                                            <DiplomacyTab
                                                nations={gameState.nations}
                                                epoch={gameState.epoch}
                                                market={gameState.market}
                                                resources={gameState.resources}
                                                daysElapsed={gameState.daysElapsed}
                                                onDiplomaticAction={actions.handleDiplomaticAction}
                                                tradeOpportunities={gameState.tradeOpportunities} // [NEW] Backend-driven opportunities
                                                merchantState={gameState.merchantState}
                                                onMerchantStateChange={gameState.setMerchantState}
                                                playerInstallmentPayment={gameState.playerInstallmentPayment}
                                                jobsAvailable={gameState.jobsAvailable}
                                                popStructure={gameState.popStructure}
                                                taxPolicies={gameState.taxPolicies}
                                                diplomaticCooldownMod={
                                                    (gameState.modifiers?.officialEffects?.diplomaticCooldown || 0)
                                                    + (gameState.modifiers?.ideologyRuleMods?.cooldownMod || 0)
                                                }
                                                diplomacyOrganizations={gameState.diplomacyOrganizations}
                                                overseasInvestments={gameState.overseasInvestments}
                                                classWealth={gameState.classWealth}
                                                foreignInvestments={gameState.foreignInvestments}
                                                foreignInvestmentPolicy={gameState.foreignInvestmentPolicy}
                                                foreignInvestmentPolicyOverrides={gameState.foreignInvestmentPolicyOverrides}
                                                gameState={gameState}
                                                militaryCorps={gameState.militaryCorps}
                                                onAfterDeclareWar={handleDeclareWarFollowUp}
                                                vassalDiplomacyQueue={gameState.vassalDiplomacyQueue}
                                                vassalDiplomacyHistory={gameState.vassalDiplomacyHistory}
                                                onApproveVassalDiplomacy={actions.approveVassalDiplomacyAction}
                                                onRejectVassalDiplomacy={actions.rejectVassalDiplomacyAction}
                                                onIssueVassalOrder={actions.issueVassalDiplomacyOrder}
                                            />
                                        )}

                                        {/* 总览标签页 - 移动端专属 */}
                                        {gameState.activeTab === 'overview' && (
                                            <OverviewTab
                                                // 阶层相关
                                                popStructure={deferredPopStructure}
                                                classApproval={deferredClassApproval}
                                                classInfluence={deferredClassInfluence}
                                                stability={gameState.stability}
                                                population={gameState.population}
                                                activeBuffs={gameState.activeBuffs}
                                                activeDebuffs={gameState.activeDebuffs}
                                                classWealth={deferredClassWealth}
                                                classWealthDelta={gameState.classWealthDelta}
                                                classShortages={deferredClassShortages}
                                                classIncome={deferredClassIncomeWithSubsidy}
                                                classExpense={deferredClassExpense}
                                                classLivingStandard={deferredClassLivingStandard}
                                                rebellionStates={deferredRebellionStates}
                                                officials={gameState.officials}
                                                onStratumDetailClick={handleStratumDetailClick}
                                                // 市场相关
                                                resources={deferredResources}
                                                rates={gameState.rates}
                                                market={deferredMarket}
                                                epoch={gameState.epoch}
                                                onResourceDetailClick={(key) => {
                                                    if (key === 'silver') {
                                                        setShowEconomicDashboard(true); // 点击银币打开经济数据看板
                                                    } else {
                                                        gameState.setResourceDetailView(key);
                                                    }
                                                }}
                                                // 事件效果
                                                activeEventEffects={gameState.activeEventEffects}
                                                // 日志
                                                logs={deferredLogs}
                                                // 时代进度
                                                techsUnlocked={gameState.techsUnlocked}
                                            />
                                        )}
                                    </motion.div>
                                </AnimatePresence>
                            </div>
                        </div>
                    </section>

                    {/* 右侧边栏 - 桌面端显示 (使用条件渲染避免移动端渲染隐藏组件) */}
                    {isDesktop && (
                        <aside className="lg:col-span-2 order-3 space-y-4">
                            {/* 帝国场景可视化 */}
                            <div className="bg-gray-900/60 backdrop-blur-md rounded-xl border border-white/10 shadow-glass overflow-hidden">
                                <EmpireScene
                                    daysElapsed={gameState.daysElapsed}
                                    season={calendar.season}
                                    population={gameState.population}
                                    stability={gameState.stability}
                                    wealth={gameState.resources.silver}
                                    epoch={gameState.epoch}
                                    builds={gameState.buildings}
                                    empireName={gameState.empireName}
                                    isVisible={true}  // 桌面端侧边栏始终可见
                                />
                            </div>

                            {/* 日志面板 */}
                            <LogPanel logs={deferredLogs} />

                            {/* 游戏提示 - 紧凑折叠设计 */}
                            <details className="glass-ancient rounded-xl border border-blue-500/20 shadow-md group">
                                <summary className="px-3 py-2 cursor-pointer flex items-center justify-between text-xs font-bold text-blue-300 hover:text-blue-200 transition-colors">
                                    <span className="flex items-center gap-2">
                                        <Icon name="Lightbulb" size={12} />
                                        治理指南
                                    </span>
                                    <Icon name="ChevronDown" size={12} className="transform group-open:rotate-180 transition-transform" />
                                </summary>
                                <div className="px-3 pb-3 text-xs text-gray-300 space-y-1.5">
                                    <p>• <span className="text-white">市场是经济核心</span>：供需关系决定价格，影响奉献。</p>
                                    <p>• <span className="text-white">国库与库存</span>：银币是命脉，资源不足会自动购买。</p>
                                    <p>• <span className="text-white">三项奉献</span>：按人奉献、交易奉献、营业奉献各有作用。</p>
                                </div>
                            </details>

                            <details className="glass-ancient rounded-xl border border-emerald-500/20 shadow-md group">
                                <summary className="px-3 py-2 cursor-pointer flex items-center justify-between text-xs font-bold text-emerald-300 hover:text-emerald-200 transition-colors">
                                    <span className="flex items-center gap-2">
                                        <Icon name="BookOpen" size={12} />
                                        新手入门
                                    </span>
                                    <Icon name="ChevronDown" size={12} className="transform group-open:rotate-180 transition-transform" />
                                </summary>
                                <div className="px-3 pb-3 text-xs text-gray-200 space-y-1.5">
                                    <p><span className="text-white font-semibold">1.</span> 确保银币正增长</p>
                                    <p><span className="text-white font-semibold">2.</span> 在章程面板调整奉献比例</p>
                                    <p><span className="text-white font-semibold">3.</span> 建设工坊赚取奉献</p>
                                    <p><span className="text-white font-semibold">4.</span> 满足阶层消费需求</p>
                                </div>
                            </details>
                        </aside>
                    )}
                </div>
            </main>

            {/* 底部导航栏 - 移动端专用 */}
            <BottomNav
                activeTab={gameState.activeTab}
                onTabChange={(tab) => gameState.setActiveTab(tab)}
                epoch={gameState.epoch}
            />

            {/* 渲染 BottomSheet/Modal */}
            <BottomSheet
                isOpen={activeSheet.type === 'building'}
                onClose={closeSheet}
                title={activeSheet.data?.name || '建筑详情'}
                showHeader={false}
            >
                {activeSheet.type === 'building' && (
                    <BuildingDetails
                        building={activeSheet.data}
                        gameState={gameState}
                        onBuy={actions.buyBuilding}
                        onSell={actions.sellBuilding}
                        onUpgrade={actions.upgradeBuilding}
                        onDowngrade={actions.downgradeBuilding}
                        onBatchUpgrade={actions.batchUpgradeBuilding}
                        onBatchDowngrade={actions.batchDowngradeBuilding}
                        taxPolicies={gameState.taxPolicies}
                        onUpdateTaxPolicies={gameState.setTaxPolicies}
                        scrollToUpgrade={activeSheet.options?.scrollToUpgrade}
                    />)}
            </BottomSheet>

            {/* 阶层详情 BottomSheet */}
            <BottomSheet
                isOpen={activeSheet.type === 'stratum'}
                onClose={closeSheet}
                title="阶层详情"
                showHeader={true}
            >
                {activeSheet.type === 'stratum' && (
                    <StratumDetailSheet
                        stratumKey={activeSheet.data}
                        popStructure={gameState.popStructure}
                        population={gameState.population}
                        classApproval={gameState.classApproval}
                        approvalBreakdown={gameState.approvalBreakdown}
                        classInfluence={gameState.classInfluence}
                        classWealth={gameState.classWealth}
                        classWealthDelta={gameState.classWealthDelta}
                        classIncome={deferredClassIncomeWithSubsidy}
                        classExpense={gameState.classExpense}
                        classFinancialData={gameState.classFinancialData}
                        classShortages={gameState.classShortages}
                        classLivingStandard={gameState.classLivingStandard}
                        rebellionStates={gameState.rebellionStates}
                        actionCooldowns={gameState.actionCooldowns}
                        actionUsage={gameState.actionUsage}
                        activeBuffs={gameState.activeBuffs}
                        activeDebuffs={gameState.activeDebuffs}
                        dayScale={1}
                        daysElapsed={gameState.daysElapsed || 0}
                        taxPolicies={gameState.taxPolicies}
                        onUpdateTaxPolicies={gameState.setTaxPolicies}
                        onStrategicAction={handleStrategicAction}
                        resources={gameState.resources}
                        market={gameState.market}
                        militaryPower={currentMilitaryPower}
                        promiseTasks={gameState.promiseTasks}
                        nations={gameState.nations}
                        epoch={gameState.epoch}
                        techsUnlocked={gameState.techsUnlocked}
                        officials={gameState.officials} // Pass officials data for average loyalty calculation
                        difficulty={gameState.difficulty}

                        // Extra approval drivers (so UI can explain 'mysterious' drops)
                        legitimacyTaxModifier={gameState.legitimacyTaxModifier}
                        effectiveTaxModifier={gameState.effectiveTaxModifier}
                        taxShock={gameState.taxShock}
                        eventApprovalModifiers={gameState.eventApprovalModifiers}
                        decreeApprovalModifiers={gameState.decreeApprovalModifiers}
                        legitimacyApprovalModifier={gameState.legitimacyApprovalModifier}

                        onClose={closeSheet}
                    />
                )}
            </BottomSheet>

            {/* 军事单位详情底部面板 */}
            <BottomSheet
                isOpen={activeSheet.type === 'unit'}
                onClose={closeSheet}
                title="单位详情"
                showHeader={true}
            >
                {activeSheet.type === 'unit' && (
                    <UnitDetailSheet
                        unit={activeSheet.data}
                        resources={gameState.resources}
                        market={gameState.market}
                        militaryWageRatio={gameState.militaryWageRatio}
                        army={gameState.army}
                        onRecruit={actions.recruitUnit}
                        onDisband={actions.disbandUnit}
                        onDisbandAll={actions.disbandAllUnits}
                        onClose={closeSheet}
                    />
                )}
            </BottomSheet>

            {/* 科技详情底部面板 */}
            <BottomSheet
                isOpen={activeSheet.type === 'tech'}
                onClose={closeSheet}
                title="科技详情"
                showHeader={true}
            >
                {activeSheet.type === 'tech' && activeSheet.data && (
                    <TechDetailSheet
                        tech={activeSheet.data.tech}
                        status={activeSheet.data.status}
                        resources={gameState.resources}
                        market={gameState.market}
                        difficulty={gameState.difficulty}
                        techCostMod={gameState.modifiers?.ideologyRuleMods?.techCostMod || 0}
                        onResearch={actions.researchTech}
                        onClose={closeSheet}
                    />
                )}
            </BottomSheet>

            {/* 政策详情底部面板 */}
            <BottomSheet
                isOpen={activeSheet.type === 'decree'}
                onClose={closeSheet}
                title="政策详情"
                showHeader={true}
            >
                {activeSheet.type === 'decree' && (
                    <DecreeDetailSheet
                        decree={activeSheet.data}
                        onToggle={actions.toggleDecree}
                        onClose={closeSheet}
                    />
                )}
            </BottomSheet>

            {/* 社会阶层底部面板（移动端） */}
            <BottomSheet
                isOpen={showStrata}
                onClose={() => setShowStrata(false)}
                title="社会阶层"
                showHeader={true}
            >
                <StrataPanel
                    popStructure={deferredPopStructure}
                    classApproval={deferredClassApproval}
                    classInfluence={deferredClassInfluence}
                    stability={gameState.stability}
                    population={gameState.population}
                    activeBuffs={gameState.activeBuffs}
                    activeDebuffs={gameState.activeDebuffs}
                    classWealth={deferredClassWealth}
                    classWealthDelta={gameState.classWealthDelta}
                    classShortages={deferredClassShortages}
                    classIncome={deferredClassIncomeWithSubsidy}
                    classExpense={deferredClassExpense}
                    classLivingStandard={deferredClassLivingStandard}
                    rebellionStates={deferredRebellionStates}
                    officials={gameState.officials}
                    dayScale={1}
                    onDetailClick={handleStratumDetailClick}
                    hideTitle={true}
                />
            </BottomSheet>

            {/* 国内市场底部面板（移动端） */}
            <BottomSheet
                isOpen={showMarket}
                onClose={() => setShowMarket(false)}
                title="国内市场"
                showHeader={true}
            >
                <ResourcePanel
                    resources={deferredResources}
                    rates={gameState.rates}
                    market={deferredMarket}
                    epoch={gameState.epoch}
                    title="资源总览"
                    showDetailedMobile={true}
                    onDetailClick={(key) => {
                        setShowMarket(false);
                        gameState.setResourceDetailView(key);
                    }}
                />
            </BottomSheet>

            {/* 帝国场景底部面板（移动端） */}
            <BottomSheet
                isOpen={showEmpireScene}
                onClose={() => setShowEmpireScene(false)}
                title={`帝国场景 - ${calendar.season} · 第${calendar.year}年`}
                showHeader={true}
            >
                <div className="space-y-4">
                    {/* 帝国场景 */}
                    <div className="bg-gray-900/60 backdrop-blur-md rounded-lg border border-white/10 shadow-glass overflow-hidden">
                        <EmpireScene
                            daysElapsed={gameState.daysElapsed}
                            season={calendar.season}
                            population={gameState.population}
                            stability={gameState.stability}
                            wealth={gameState.resources.silver}
                            epoch={gameState.epoch}
                            builds={gameState.buildings}
                            empireName={gameState.empireName}
                            isVisible={showEmpireScene}  // 移动端只在打开时激活动画
                        />
                    </div>

                </div>
            </BottomSheet>

            {/* 战斗通知（非阻断式，页面顶部提示） */}            <BattleNotification
                notifications={gameState.battleNotifications || []}
                onViewDetail={(notification) => {
                    // 点击查看详情时，显示完整的战斗结果模态框
                    gameState.setBattleResult(notification.result);
                    // 从通知队列中移除该通知
                    actions.dismissBattleNotification(notification.id);
                }}
                onDismiss={(notificationId) => {
                    actions.dismissBattleNotification(notificationId);
                }}
                onDismissAll={() => {
                    actions.dismissAllBattleNotifications();
                }}
            />

            <AchievementToast
                notifications={gameState.achievementNotifications || []}
                onDismiss={(notificationId) => {
                    gameState.dismissAchievementNotification(notificationId);
                }}
            />

            {/* Welcome-back banner */}
            {welcomeBackMsg && (
                <div
                    className="fixed top-16 left-1/2 -translate-x-1/2 z-[200] px-4 py-2 rounded-lg bg-gradient-to-r from-amber-900/90 to-amber-800/90 border border-amber-500/40 text-amber-200 text-xs shadow-lg backdrop-blur-sm animate-fade-in cursor-pointer max-w-[90vw] text-center"
                    onClick={() => setWelcomeBackMsg(null)}
                >
                    {welcomeBackMsg}
                </div>
            )}

            {/* 战斗结果模态框（点击通知后显示详情） */}
            {gameState.battleResult && (
                <BattleResultModal
                    result={gameState.battleResult}
                    onClose={() => gameState.setBattleResult(null)}
                />
            )}

            {/* 阶层详情模态框 */}
            {gameState.stratumDetailView && (
                <StratumDetailModal
                    stratumKey={gameState.stratumDetailView}
                    popStructure={gameState.popStructure}
                    classApproval={gameState.classApproval}
                    classInfluence={gameState.classInfluence}
                    classWealth={gameState.classWealth}
                    classWealthHistory={gameState.classWealthHistory}
                    totalInfluence={gameState.totalInfluence}
                    totalWealth={gameState.totalWealth}
                    activeBuffs={gameState.activeBuffs}
                    activeDebuffs={gameState.activeDebuffs}
                    buildings={gameState.buildings}
                    epoch={gameState.epoch}
                    techsUnlocked={gameState.techsUnlocked}
                    history={gameState.history}
                    stability={gameState.stability}
                    officials={gameState.officials}
                    onClose={() => gameState.setStratumDetailView(null)}
                />
            )}

            {/* 资源详情模态框 */}
            {gameState.resourceDetailView && (
                <ResourceDetailModal
                    resourceKey={gameState.resourceDetailView}
                    resources={gameState.resources}
                    treasuryChangeLog={gameState.treasuryChangeLog}
                    daysElapsed={gameState.daysElapsed}
                    market={gameState.market}
                    buildings={gameState.buildings}
                    popStructure={gameState.popStructure}
                    wealth={gameState.classWealth}
                    classIncome={deferredClassIncomeWithSubsidy}
                    classLivingStandard={gameState.classLivingStandard}
                    army={gameState.army}
                    dailyMilitaryExpense={gameState.dailyMilitaryExpense}
                    history={gameState.history}
                    epoch={gameState.epoch}
                    techsUnlocked={gameState.techsUnlocked}
                    onClose={() => gameState.setResourceDetailView(null)}
                    taxPolicies={gameState.taxPolicies}
                    onUpdateTaxPolicies={gameState.setTaxPolicies}
                    activeDebuffs={gameState.activeDebuffs}
                    buildingFinancialData={gameState.buildingFinancialData}
                    economicIndicators={gameState.economicIndicators}
                    onNavigateToBuilding={(buildingId) => {
                        gameState.setResourceDetailView(null);
                        handleShowBuildingDetails(buildingId);
                    }}
                />
            )}

            {/* 经济数据看板 */}
            <EconomicDashboard
                isOpen={showEconomicDashboard}
                onClose={() => setShowEconomicDashboard(false)}
                economicIndicators={gameState.economicIndicators}
                history={gameState.history}
                marketPrices={gameState.market?.prices || {}}
                equilibriumPrices={gameState.equilibriumPrices || {}}
                classFinancialData={gameState.classFinancialData || {}}
                treasury={gameState.resources?.silver || 0}
                dailyTreasuryIncome={netSilverPerDay || 0}
            />

            {gameState.populationDetailView && (
                <PopulationDetailModal
                    isOpen={gameState.populationDetailView}
                    onClose={() => gameState.setPopulationDetailView(false)}
                    population={gameState.population}
                    maxPop={gameState.maxPop}
                    popStructure={gameState.popStructure}
                    history={gameState.history}
                    jobsAvailable={gameState.jobsAvailable}
                    buildingJobFill={gameState.jobFill}
                />
            )}

            {/* 事件系统底部面板 */}

            {/* Annual Report Modal */}
            {gameState.festivalModal?.reportData && (
                <AnnualReportModal
                    reportData={gameState.festivalModal.reportData}
                    year={gameState.festivalModal.year}
                    epoch={gameState.epoch}
                    empireName={gameState.empireName}
                    gameState={gameState}
                    onClose={handleReportClose}
                    onExport={handleReportExport}
                />
            )}

            {/* Historical Annual Report Viewer */}
            <AnnualReportHistoryModal
                isOpen={showReportHistory}
                onClose={() => setShowReportHistory(false)}
                history={gameState.annualReportHistory || []}
                empireName={gameState.empireName}
                currentEpoch={gameState.epoch}
            />

            {/* 事件系统底部面板 */}
            <BottomSheet
                isOpen={!!gameState.currentEvent}
                onClose={() => gameState.setCurrentEvent(null)}
                title="事件"
                showHeader={true}
                preventBackdropClose={true}
                showCloseButton={!Boolean(gameState.currentEvent?.options?.length)}
                preventEscapeClose={Boolean(gameState.currentEvent?.options?.length)}
                wrapperClassName="z-[80]"
            >
                {gameState.currentEvent && (
                    <EventDetail
                        event={gameState.currentEvent}
                        onSelectOption={handleEventOption}
                        onClose={() => gameState.setCurrentEvent(null)}
                        nations={gameState.nations}
                        epoch={gameState.epoch}
                        techsUnlocked={gameState.techsUnlocked}
                        confirmationEnabled={gameState.eventConfirmationEnabled}
                    />
                )}
            </BottomSheet>

            {/* 新手教程模态框（原静态教程，已被交互式教程取代）
               如需恢复，设置 show={!tutorialSystem.isActive && gameState.showTutorial}
            */}
            {/* <TutorialModal
                show={gameState.showTutorial}
                onComplete={handleTutorialComplete}
                onSkip={handleTutorialSkip}
                onOpenWiki={() => setIsWikiOpen(true)}
            /> */}

            {/* 交互式新手教程 */}
            <TutorialOverlay
                isActive={tutorialSystem.isActive}
                currentStep={tutorialSystem.currentStep}
                stepNumber={tutorialSystem.stepNumber}
                totalSteps={tutorialSystem.totalSteps}
                targetRect={tutorialSystem.targetRect}
                onSkip={tutorialSystem.skipTutorial}
                onNext={tutorialSystem.nextStep}
                onClick={tutorialSystem.handleClick}
                isDetailOpen={activeSheet.type !== null}
            />

            {/* 百科模态框 */}
            <WikiModal
                show={isWikiOpen}
                onClose={() => setIsWikiOpen(false)}
            />

            {/* 官员超编强制解雇弹窗 */}
            {showOfficialOverstaffModal && (
                <OfficialOverstaffModal
                    officials={gameState.officials}
                    currentCount={gameState.officials?.length || 0}
                    maxCapacity={gameState.officialCapacity ?? 2}
                    onFireOfficial={handleOfficialOverstaffFire}
                    onClose={() => {
                        overstaffModalShownRef.current = false; // Reset ref to allow re-triggering
                        setShowOfficialOverstaffModal(false);
                    }}
                />
            )}

            {/* 设置弹窗 */}
            {isSettingsOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div
                        className="absolute inset-0 bg-black/70"
                        onClick={() => setIsSettingsOpen(false)}
                        aria-hidden="true"
                    />
                    <div className="relative w-full max-w-lg z-10">
                        <SettingsPanel
                            isAutoSaveEnabled={gameState.isAutoSaveEnabled}
                            autoSaveInterval={gameState.autoSaveInterval}
                            onToggleAutoSave={gameState.setIsAutoSaveEnabled}
                            onIntervalChange={gameState.setAutoSaveInterval}
                            lastAutoSaveTime={gameState.lastAutoSaveTime}
                            onExportSave={handleExportSave}
                            onImportSave={handleImportSave}
                            isSaving={gameState.isSaving}
                            timeSettings={gameState.eventEffectSettings}
                            onTimeSettingsChange={gameState.setEventEffectSettings}
                            difficulty={gameState.difficulty}
                            onDifficultyChange={gameState.setDifficulty}
                            onClose={() => setIsSettingsOpen(false)}
                            eventConfirmationEnabled={gameState.eventConfirmationEnabled}
                            onToggleEventConfirmation={gameState.setEventConfirmationEnabled}
                            showMusicPlayer={gameState.eventEffectSettings?.logVisibility?.showMusicPlayer ?? false}
                            onToggleMusicPlayer={(enabled) => gameState.setEventEffectSettings(prev => ({
                                ...(prev || {}),
                                logVisibility: {
                                    ...((prev || {}).logVisibility || {}),
                                    showMusicPlayer: enabled,
                                }
                            }))}
                        />
                    </div>
                </div>
            )}

            {/* 难度选择弹窗 */}
            <DifficultySelectionModal
                isOpen={showDifficultyModal}
                onConfirm={({ difficulty, scenarioId, empireName }) => {
                    setShowDifficultyModal(false);
                    gameState.resetGame({ difficulty, scenarioId, empireName });
                }}
                onCancel={() => setShowDifficultyModal(false)}
            />

            {/* 未保存进度保护确认弹窗 */}
            {showUnsavedConfirm && (
                <div className="fixed inset-0 z-[200] flex items-center justify-center">
                    <div className="absolute inset-0 bg-black/80" onClick={handleUnsavedCancel} />
                    <div className="relative bg-gray-800 border border-amber-500/50 rounded-xl p-5 max-w-sm mx-4 shadow-2xl">
                        <div className="flex items-center gap-2 mb-3">
                            <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-amber-400"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
                            <h3 className="text-base font-bold text-amber-300">当前进度未保存</h3>
                        </div>
                        <p className="text-sm text-gray-300 mb-4">
                            {pendingAction?.type === 'load' ? '读取存档' : '另开新档'}将会丢失当前未保存的游戏进度。
                            <br />
                            <span className="text-xs text-gray-400">是否先保存当前进度？</span>
                        </p>
                        <div className="flex flex-col gap-2">
                            <button
                                onClick={handleUnsavedSaveFirst}
                                className="w-full px-3 py-2 rounded-lg text-sm font-bold bg-green-700 hover:bg-green-600 text-white transition-colors"
                            >
                                先保存，再继续
                            </button>
                            <button
                                onClick={handleUnsavedDiscard}
                                className="w-full px-3 py-2 rounded-lg text-sm font-semibold bg-gray-700 hover:bg-gray-600 text-red-300 transition-colors"
                            >
                                直接继续（丢弃进度）
                            </button>
                            <button
                                onClick={handleUnsavedCancel}
                                className="w-full px-3 py-2 rounded-lg text-sm font-semibold bg-gray-800 hover:bg-gray-700 text-gray-400 transition-colors"
                            >
                                取消
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* 存档槽位选择弹窗 */}
            <SaveSlotModal
                isOpen={showSaveSlotModal}
                mode={saveSlotModalMode}
                onSelect={saveSlotModalMode === 'save' ? handleSaveToSlot : handleLoadFromSlot}
                onCancel={() => setShowSaveSlotModal(false)}
            />

            {/* 存档传输弹窗 */}
            <SaveTransferModal
                isOpen={showSaveTransferModal}
                onClose={() => setShowSaveTransferModal(false)}
                onExportFile={handleExportSave}
                onImportFile={handleImportSave}
            />

            {/* 成就弹窗 */}
            <AchievementsModal
                isOpen={showAchievementsModal}
                onClose={() => setShowAchievementsModal(false)}
                unlockedAchievements={gameState.unlockedAchievements}
            />

            {/* 打赏作者弹窗（仅网页端） */}
            <DonateModal
                isOpen={showDonateModal}
                onClose={() => setShowDonateModal(false)}
            />

            {/* 更新日志弹窗 */}
            <ChangelogModal
                isOpen={showChangelogModal}
                onClose={() => {
                    // Record the version player has seen so it won't auto-pop again
                    const latestVersion = CHANGELOG[0]?.version;
                    if (latestVersion) {
                        localStorage.setItem('lastSeenChangelogVersion', latestVersion);
                    }
                    setShowChangelogModal(false);
                }}
            />

            {/* 理念涌现弹窗 */}
            <IdeologyEmergenceModal
                show={!!gameState.pendingIdeologyEmergence}
                candidates={gameState.pendingIdeologyEmergence?.candidates || []}
                equippedIds={gameState.equippedIdeologies || []}
                collectionFull={(gameState.ideologyCollection || []).filter(e => !(gameState.equippedIdeologies || []).includes(e.id)).length >= 27}
                collectionList={(gameState.ideologyCollection || [])
                    .filter(e => !(gameState.equippedIdeologies || []).includes(e.id))
                    .map(e => ({ ...e, config: IDEOLOGY_MAP[e.id] || e }))}
                rarityBonus={gameState.ideologyEmergenceRarityBonus || 0}
                onSkip={() => {
                    // 跳过本次涌现：累加稀有度加成（上限3），消耗分数，恢复游戏
                    const newBonus = Math.min((gameState.ideologyEmergenceRarityBonus || 0) + 1, 3);
                    gameState.setIdeologyEmergenceRarityBonus(newBonus);
                    gameState.setLastEmergenceWasSkipped(true);
                    // 消耗分数（跳过也消耗，避免无限刷新）
                    const threshold = getEmergenceThreshold((gameState.ideologyCollection || []).length);
                    trackIdeologyEmergenceSkip(threshold);
                    gameState.setIdeologyScoreSpent((gameState.ideologyScoreSpent || 0) + threshold);
                    // 清除涌现事件并恢复游戏
                    gameState.setPendingIdeologyEmergence(null);
                    gameState.setIsPaused(false);
                }}
                onSelect={(ideologyId, discardId) => {
                    // 若有放弃的理念，先从收藏中移除
                    let collection = gameState.ideologyCollection || [];
                    if (discardId) {
                        collection = collection.filter(e => e.id !== discardId);
                    }
                    // 处理涌现选择
                    const result = selectIdeology(ideologyId, collection);
                    gameState.setIdeologyCollection(result.updatedCollection);
                    // 消耗分数
                    const threshold = getEmergenceThreshold((gameState.ideologyCollection || []).length);
                    trackIdeologyEmergenceSelect(ideologyId, threshold);
                    gameState.setIdeologyScoreSpent((gameState.ideologyScoreSpent || 0) + threshold);
                    // 选择后立即重置稀有度加成（连续跳过链断开）
                    gameState.setIdeologyEmergenceRarityBonus(0);
                    // 清除涌现事件，标记本次为"选择"（非跳过），下次涌现不继承加成
                    gameState.setPendingIdeologyEmergence(null);
                    gameState.setLastEmergenceWasSkipped(false);
                }}
            />
        </div>
    );
}
