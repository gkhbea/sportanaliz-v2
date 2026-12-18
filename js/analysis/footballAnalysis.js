
if (typeof window === 'undefined' && typeof require !== 'undefined') {
    if (!global.Statistics) global.Statistics = require('../utils/statistics.js');
    if (!global.PoissonModel) global.PoissonModel = require('./poissonModel.js');
    if (!global.SimulationEngine) global.SimulationEngine = require('./simulationEngine.js');
}

/**
 * footballAnalysis.js — Futbol Analiz Motoru
 */
const FootballAnalysis = {
    LEAGUE_AVG_GOALS: 1.35, // Lig ortalaması (toplam gol / 2)

    /**
     * Tam analiz yap
     */
    analyze(data) {
        const missing = this.validateData(data);
        if (missing.length > 5) {
            return { error: true, missing, message: 'Yeterli veri yok. Lütfen eksik verileri girin.' };
        }

        const home = data.home || {};
        const away = data.away || {};
        const h2h = data.h2h || {};
        const odds = data.odds || {};

        // Güç indeksleri
        const homeStrength = this.calculateTeamStrength(home, 'home');
        const awayStrength = this.calculateTeamStrength(away, 'away');

        // Beklenen goller
        const formXG = this.calculateExpectedGoals(home, away, homeStrength, awayStrength);
        const SimRef = (typeof window !== 'undefined' && window.SimulationEngine)
            || (typeof global !== 'undefined' && global.SimulationEngine)
            || (typeof require !== 'undefined' ? require('./simulationEngine.js') : null);
        const simModel = SimRef && typeof SimRef.buildModel === 'function' ? SimRef.buildModel(odds) : null;

        let expectedGoals = formXG;
        if (simModel) {
            const hasRealTeamStats = Boolean(home.home_goals_avg || away.away_goals_avg || home.goals_scored_avg);
            const simWeight = hasRealTeamStats ? 0.70 : 0.85;
            expectedGoals = {
                home: Math.round((simModel.lh * simWeight + formXG.home * (1 - simWeight)) * 100) / 100,
                away: Math.round((simModel.la * simWeight + formXG.away * (1 - simWeight)) * 100) / 100
            };
        }

        // Poisson modeli
        const poisson = PoissonModel.calculate(expectedGoals.home, expectedGoals.away);

        const simulation = simModel ? {
            lh: simModel.lh,
            la: simModel.la,
            totalXg: simModel.totalXg,
            xgDiff: simModel.xgDiff,
            fitQuality: simModel.fitQuality,
            fitRmse: simModel.fitRmse,
            overround1x2: simModel.overround1x2,
            overroundOu25: simModel.overroundOu25,
            topScores: simModel.topScores,
            cleanSheet: simModel.cleanSheet,
            upsetRisk: simModel.upsetRisk,
            entropy: simModel.entropy,
            probsPct: Object.fromEntries(Object.entries(simModel.probs).map(([k, v]) => [k, +(v * 100).toFixed(1)]))
        } : null;

        // Form analizi (Son 8 Maç)
        const homeWins = (home.last8_wins !== undefined) ? home.last8_wins : (home.last5_wins || 0);
        const homeDraws = (home.last8_draws !== undefined) ? home.last8_draws : (home.last5_draws || 0);
        const homeLosses = (home.last8_losses !== undefined) ? home.last8_losses : (home.last5_losses || 0);
        const homeForm = Statistics.calculateFormScore(homeWins, homeDraws, homeLosses);

        const awayWins = (away.last8_wins !== undefined) ? away.last8_wins : (away.last5_wins || 0);
        const awayDraws = (away.last8_draws !== undefined) ? away.last8_draws : (away.last5_draws || 0);
        const awayLosses = (away.last8_losses !== undefined) ? away.last8_losses : (away.last5_losses || 0);
        const awayForm = Statistics.calculateFormScore(awayWins, awayDraws, awayLosses);

        // H2H analizi
        const h2hAnalysis = this.analyzeH2H(h2h);

        // Oran analizi (1X2 + KG + Handikaplı MS)
        const oddsAnalysis = this.analyzeOdds(odds, poisson?.matchResult, poisson);

        // Derin Karşılıklı Gol (KG Var / KG Yok) Analizi
        const bttsAnalysis = this.analyzeBTTS(expectedGoals, poisson, odds, data);

        // Derin Handikaplı Maç Sonucu (HDMS) Analizi
        const handicapAnalysis = this.analyzeHandicap(expectedGoals, poisson, odds, data);

        // Faktörler
        const factors = this.buildFactors(home, away, homeForm, awayForm, homeStrength, awayStrength, h2hAnalysis, odds, bttsAnalysis, handicapAnalysis);

        return {
            error: false,
            missing,
            sportType: 'football',
            homeTeam: data.homeTeam,
            awayTeam: data.awayTeam,
            league: data.league,
            matchDate: data.matchDate,
            
            strength: { home: homeStrength, away: awayStrength },
            expectedGoals,
            poisson,
            form: { home: homeForm, away: awayForm },
            h2h: h2hAnalysis,
            odds: oddsAnalysis,
            simulation,
            bttsAnalysis,
            handicapAnalysis,
            factors,

            // Özet
            summary: this.buildSummary(poisson, oddsAnalysis, homeForm, awayForm)
        };
    },

    /**
     * Takım gücü hesapla
     */
    calculateTeamStrength(team, side) {
        const goalsAvg = team.goals_scored_avg || this.LEAGUE_AVG_GOALS;
        const concededAvg = team.goals_conceded_avg || this.LEAGUE_AVG_GOALS;
        
        const venueGoals = side === 'home' 
            ? (team.home_goals_avg || goalsAvg)
            : (team.away_goals_avg || goalsAvg);
        const venueConceded = side === 'home'
            ? (team.home_conceded_avg || concededAvg)
            : (team.away_conceded_avg || concededAvg);

        const attack = Statistics.calculateStrengthIndex(venueGoals, 0, this.LEAGUE_AVG_GOALS).attack;
        const defense = Statistics.calculateStrengthIndex(0, venueConceded, this.LEAGUE_AVG_GOALS).defense;

        return {
            attack: Math.max(0.3, Math.min(3.0, attack)),
            defense: Math.max(0.3, Math.min(3.0, defense)),
            overall: Math.round(((attack / defense) * 50) * 100) / 100,
            venueGoals,
            venueConceded
        };
    },

    /**
     * Beklenen goller hesapla
     * Home xG = lig ort * ev hücum gücü * deplasman savunma gücü * ev avantajı
     */
    calculateExpectedGoals(home, away, homeStrength, awayStrength) {
        const homeAdvantage = 1.1; // Ev sahibi avantajı (%10)
        
        const homeXG = this.LEAGUE_AVG_GOALS * homeStrength.attack * awayStrength.defense * homeAdvantage;
        const awayXG = this.LEAGUE_AVG_GOALS * awayStrength.attack * homeStrength.defense;

        // Ağırlıklı: %60 model + %40 gerçek ortalamalar
        const homeActual = home.home_goals_avg || home.goals_scored_avg || this.LEAGUE_AVG_GOALS;
        const awayActual = away.away_goals_avg || away.goals_scored_avg || this.LEAGUE_AVG_GOALS;

        return {
            home: Math.round(Statistics.weightedMean([homeXG, homeActual], [0.6, 0.4]) * 100) / 100,
            away: Math.round(Statistics.weightedMean([awayXG, awayActual], [0.6, 0.4]) * 100) / 100
        };
    },

    /**
     * H2H analizi
     */
    analyzeH2H(h2h) {
        const total = (h2h.home_wins || 0) + (h2h.draws || 0) + (h2h.away_wins || 0);
        if (total === 0) return { available: false };

        return {
            available: true,
            totalMatches: total,
            homeWinRate: Math.round((h2h.home_wins / total) * 100),
            drawRate: Math.round((h2h.draws / total) * 100),
            awayWinRate: Math.round((h2h.away_wins / total) * 100),
            avgGoals: h2h.total_goals_avg || null
        };
    },

    /**
     * Derin Karşılıklı Gol (KG VAR / KG YOK) Analizi
     * Sadece kaba xG yerine: iki takımın ayrı ayrı gol atma/yememe ihtimali,
     * piyasa KG oran dengesi, tek taraflı ezici maç tuzağı ve genç/tempolu lig riskini ölçer.
     */
    analyzeBTTS(expectedGoals, poisson, odds, data = {}) {
        const btts = poisson?.btts || { yes: 50, no: 50, homeScoreProb: 70, awayScoreProb: 70, zeroZeroProb: 8 };
        const homeXG = expectedGoals?.home || 1.2;
        const awayXG = expectedGoals?.away || 1.0;
        const totalXG = homeXG + awayXG;

        // Piyasa BTTS oranlarından normalize gerçek olasılık
        let marketYesProb = null;
        let marketNoProb = null;
        if (odds?.bttsYes > 1.02 && odds?.bttsNo > 1.02) {
            const rawY = 1 / parseFloat(odds.bttsYes);
            const rawN = 1 / parseFloat(odds.bttsNo);
            const sum = rawY + rawN;
            marketYesProb = Math.round((rawY / sum) * 1000) / 10;
            marketNoProb = Math.round((rawN / sum) * 1000) / 10;
        } else if (odds?.bttsYes > 1.02) {
            marketYesProb = Math.round((100 / parseFloat(odds.bttsYes)) * 0.93 * 10) / 10;
            marketNoProb = Math.round((100 - marketYesProb) * 10) / 10;
        } else if (odds?.bttsNo > 1.02) {
            marketNoProb = Math.round((100 / parseFloat(odds.bttsNo)) * 0.93 * 10) / 10;
            marketYesProb = Math.round((100 - marketNoProb) * 10) / 10;
        }

        // Model (%55) + Piyasa (%45) harmanı (piyasa varsa gerçekçi kalibrasyon)
        const calibratedYes = marketYesProb !== null
            ? Math.round((btts.yes * 0.55 + marketYesProb * 0.45) * 10) / 10
            : btts.yes;
        const calibratedNo = Math.round((100 - calibratedYes) * 10) / 10;

        // Lig ve tempo karakteri kontrolü
        const leagueLower = String(data.league || '').toLowerCase();
        const teamsLower = (String(data.homeTeam || '') + ' ' + String(data.awayTeam || '')).toLowerCase();
        const isYouthOrChaosLeague = /u19|u20|u21|u23|genç|rezerv|reserves|hollanda|eredivisie|belçika|pro lig|almanya|bundesliga|avusturya|isviçre|avustralya|izlanda|norveç/.test(leagueLower + ' ' + teamsLower);

        // Tek taraflı ezici maç tuzağı (Örn: 1.10 favori 3-0 kazanır, zayıf takım 0 golde kalır -> KG Var tuzağı!)
        const isOneSidedMismatch = (homeXG >= 2.05 && awayXG < 0.78) || (awayXG >= 2.05 && homeXG < 0.78) || (odds?.home && odds.home <= 1.25 && (odds.away || 0) >= 6.5) || (odds?.away && odds.away <= 1.25 && (odds.home || 0) >= 6.5);
        const bothTeamsScoreThreat = (homeXG >= 0.95 && awayXG >= 0.85 && (btts.homeScoreProb || 0) >= 62 && (btts.awayScoreProb || 0) >= 58);

        // Kısır maç tuzağı (KG Yok favori ama iki takım da savunmada dağınıksa dikkat)
        const marketDivYes = marketYesProb !== null ? Math.abs(btts.yes - marketYesProb) : 0;

        // Güven puanları (0-100)
        let kgVarScore = calibratedYes;
        if (!bothTeamsScoreThreat) kgVarScore -= 14;
        if (isOneSidedMismatch) kgVarScore -= 16;
        if (totalXG < 2.25) kgVarScore -= 10;
        if (odds?.under25 && odds?.over25 && odds.under25 < odds.over25 - 0.15) kgVarScore -= 8;
        if (marketDivYes > 12) kgVarScore -= 8;
        if (isYouthOrChaosLeague && bothTeamsScoreThreat) kgVarScore += 5;

        let kgYokScore = calibratedNo;
        if (isYouthOrChaosLeague) kgYokScore -= 18; // Genç/gollü liglerde KG Yok tehlikeli!
        if (totalXG >= 2.65 && homeXG >= 0.85 && awayXG >= 0.85) kgYokScore -= 14;
        if (odds?.over25 && odds?.under25 && odds.over25 < odds.under25 - 0.15 && !isOneSidedMismatch) kgYokScore -= 10;
        if (isOneSidedMismatch && (btts.homeCleanSheetProb >= 50 || btts.awayCleanSheetProb >= 50)) kgYokScore += 6;
        if (marketDivYes > 12) kgYokScore -= 8;

        kgVarScore = Math.max(10, Math.min(95, Math.round(kgVarScore)));
        kgYokScore = Math.max(10, Math.min(95, Math.round(kgYokScore)));

        return {
            poissonYes: btts.yes,
            poissonNo: btts.no,
            marketYesProb,
            marketNoProb,
            calibratedYes,
            calibratedNo,
            homeScoreProb: btts.homeScoreProb,
            awayScoreProb: btts.awayScoreProb,
            homeCleanSheetProb: btts.homeCleanSheetProb,
            awayCleanSheetProb: btts.awayCleanSheetProb,
            zeroZeroProb: btts.zeroZeroProb,
            bothTeamsScoreThreat,
            isOneSidedMismatch,
            isYouthOrChaosLeague,
            marketDivergence: Math.round(marketDivYes * 10) / 10,
            kgVarScore,
            kgYokScore,
            recommendedSide: kgVarScore >= 66 && kgVarScore > kgYokScore ? 'KG_VAR' : (kgYokScore >= 68 && kgYokScore > kgVarScore ? 'KG_YOK' : 'NONE')
        };
    },

    /**
     * Derin Handikaplı Maç Sonucu (HDMS) Analizi
     * Nesine MTID 268 handikap çizgisindeki (SOV: -2, -1, +1, +2) fark olasılıklarını ve tuzakları analiz eder.
     */
    analyzeHandicap(expectedGoals, poisson, odds, data = {}) {
        const sov = (odds && odds.hndSov !== undefined && odds.hndSov !== null) ? parseFloat(odds.hndSov) : null;
        if (sov === null || isNaN(sov) || !poisson?.scoreMatrix) {
            return { available: false };
        }

        const hndProbs = PoissonModel.calculateHandicap(poisson.scoreMatrix, sov);
        const margins = poisson.marginDistribution || PoissonModel.calculateMarginDistribution(poisson.scoreMatrix);

        let marketH1 = null, marketHX = null, marketH2 = null;
        if (odds.hnd1 > 1.02 && odds.hndX > 1.02 && odds.hnd2 > 1.02) {
            const r1 = 1 / parseFloat(odds.hnd1);
            const rX = 1 / parseFloat(odds.hndX);
            const r2 = 1 / parseFloat(odds.hnd2);
            const sum = r1 + rX + r2;
            marketH1 = Math.round((r1 / sum) * 1000) / 10;
            marketHX = Math.round((rX / sum) * 1000) / 10;
            marketH2 = Math.round((r2 / sum) * 1000) / 10;
        }

        const calH1 = marketH1 !== null ? Math.round((hndProbs.home * 0.55 + marketH1 * 0.45) * 10) / 10 : hndProbs.home;
        const calHX = marketHX !== null ? Math.round((hndProbs.draw * 0.55 + marketHX * 0.45) * 10) / 10 : hndProbs.draw;
        const calH2 = marketH2 !== null ? Math.round((hndProbs.away * 0.55 + marketH2 * 0.45) * 10) / 10 : hndProbs.away;

        const homeXG = expectedGoals?.home || 1.2;
        const awayXG = expectedGoals?.away || 1.0;
        const xgDiff = Math.round((homeXG - awayXG) * 100) / 100;
        const totalXG = homeXG + awayXG;

        // Handikap tek farkla kaçma (trap) riski kontrolü
        const oneGoalMarginTrapForH1 = (sov === -1 && (margins.homeBy1 || 0) >= 24) || (sov === -2 && ((margins.homeBy1 || 0) + (poisson.handicaps?.['-2']?.draw || 0)) >= 38);
        const oneGoalMarginTrapForH2 = (sov === 1 && (margins.awayBy1 || 0) >= 24) || (sov === 2 && ((margins.awayBy1 || 0) + (poisson.handicaps?.['2']?.draw || 0)) >= 38);

        const divH1 = marketH1 !== null ? Math.abs(hndProbs.home - marketH1) : 0;
        const divH2 = marketH2 !== null ? Math.abs(hndProbs.away - marketH2) : 0;

        let h1Safe = calH1 >= 60 && odds.hnd1 >= 1.25;
        if (sov < 0 && (xgDiff < Math.abs(sov) + 0.20 || totalXG < 2.35 || oneGoalMarginTrapForH1 || divH1 > 13)) h1Safe = false;
        if (sov > 0 && (xgDiff < -0.10 || divH1 > 13)) h1Safe = false;

        let h2Safe = calH2 >= 60 && odds.hnd2 >= 1.25;
        if (sov > 0 && ((-xgDiff) < Math.abs(sov) + 0.20 || totalXG < 2.35 || oneGoalMarginTrapForH2 || divH2 > 13)) h2Safe = false;
        if (sov < 0 && (xgDiff > 0.10 || divH2 > 13)) h2Safe = false;

        return {
            available: true,
            sov,
            label: sov < 0 ? ('HND 0:' + Math.abs(sov)) : ('HND ' + sov + ':0'),
            model: hndProbs,
            market: { h1: marketH1, hX: marketHX, h2: marketH2 },
            calibrated: { h1: calH1, hX: calHX, h2: calH2 },
            margins,
            xgDiff,
            oneGoalMarginTrapForH1,
            oneGoalMarginTrapForH2,
            h1Safe,
            h2Safe
        };
    },

    /**
     * Oran analizi & value tespiti
     */
    analyzeOdds(odds, modelResult, poisson = null) {
        if (!odds || !modelResult) return null;

        const analysis = {};

        if (odds.home) {
            const implied = Statistics.oddsToImpliedProbability(odds.home);
            const value = Statistics.calculateValue(modelResult.home, odds.home);
            analysis.home = {
                odds: odds.home,
                impliedProb: Math.round(implied * 100) / 100,
                modelProb: modelResult.home,
                valueDiff: Math.round(value * 100) / 100,
                isValue: value > 5
            };
        }

        if (odds.draw) {
            const implied = Statistics.oddsToImpliedProbability(odds.draw);
            const value = Statistics.calculateValue(modelResult.draw, odds.draw);
            analysis.draw = {
                odds: odds.draw,
                impliedProb: Math.round(implied * 100) / 100,
                modelProb: modelResult.draw,
                valueDiff: Math.round(value * 100) / 100,
                isValue: value > 5
            };
        }

        if (odds.away) {
            const implied = Statistics.oddsToImpliedProbability(odds.away);
            const value = Statistics.calculateValue(modelResult.away, odds.away);
            analysis.away = {
                odds: odds.away,
                impliedProb: Math.round(implied * 100) / 100,
                modelProb: modelResult.away,
                valueDiff: Math.round(value * 100) / 100,
                isValue: value > 5
            };
        }

        // Margin
        if (odds.home && odds.draw && odds.away) {
            analysis.margin = Math.round(Statistics.calculateMargin(odds.home, odds.draw, odds.away) * 100) / 100;
        }

        // KG Var / Yok oran analizi
        if (odds.bttsYes && poisson?.btts?.yes) {
            analysis.bttsYes = {
                odds: odds.bttsYes,
                impliedProb: Math.round(Statistics.oddsToImpliedProbability(odds.bttsYes) * 100) / 100,
                modelProb: poisson.btts.yes,
                valueDiff: Math.round(Statistics.calculateValue(poisson.btts.yes, odds.bttsYes) * 100) / 100
            };
        }
        if (odds.bttsNo && poisson?.btts?.no) {
            analysis.bttsNo = {
                odds: odds.bttsNo,
                impliedProb: Math.round(Statistics.oddsToImpliedProbability(odds.bttsNo) * 100) / 100,
                modelProb: poisson.btts.no,
                valueDiff: Math.round(Statistics.calculateValue(poisson.btts.no, odds.bttsNo) * 100) / 100
            };
        }

        // Value bet var mı?
        analysis.hasValueBet = [analysis.home, analysis.draw, analysis.away]
            .filter(Boolean).some(a => a.isValue);

        return analysis;
    },

    /**
     * Faktörler listesi oluştur
     */
    buildFactors(home, away, homeForm, awayForm, homeStr, awayStr, h2h, odds, bttsAnalysis = null, handicapAnalysis = null) {
        const factors = [];

        // Form (Son 8 Maç)
        if (homeForm > 70) factors.push({ icon: '🔥', text: `Ev sahibi son 8 maçta güçlü formda (${homeForm}/100)`, impact: 'positive' });
        else if (homeForm < 35) factors.push({ icon: '📉', text: `Ev sahibi son 8 maçta düşük formda (${homeForm}/100)`, impact: 'negative' });

        if (awayForm > 70) factors.push({ icon: '🔥', text: `Deplasman son 8 maçta güçlü formda (${awayForm}/100)`, impact: 'negative' });
        else if (awayForm < 35) factors.push({ icon: '📉', text: `Deplasman son 8 maçta düşük formda (${awayForm}/100)`, impact: 'positive' });

        // Güç
        if (homeStr.attack > 1.5) factors.push({ icon: '⚔️', text: `Ev sahibi yüksek hücum gücü (${homeStr.attack}x)`, impact: 'positive' });
        if (homeStr.defense > 1.3) factors.push({ icon: '🛡️', text: `Ev sahibi zayıf savunma (${homeStr.defense}x lig ort.)`, impact: 'negative' });
        if (awayStr.attack > 1.5) factors.push({ icon: '⚔️', text: `Deplasman yüksek hücum gücü (${awayStr.attack}x)`, impact: 'negative' });

        // H2H
        if (h2h.available) {
            if (h2h.homeWinRate > 60) factors.push({ icon: '📊', text: `H2H: Ev sahibi baskın (%${h2h.homeWinRate})`, impact: 'positive' });
            else if (h2h.awayWinRate > 60) factors.push({ icon: '📊', text: `H2H: Deplasman baskın (%${h2h.awayWinRate})`, impact: 'negative' });
        }

        // Lig sırası
        if (home.league_position && away.league_position) {
            const diff = away.league_position - home.league_position;
            if (diff > 5) factors.push({ icon: '🏆', text: `Ev sahibi ligde ${diff} sıra üstte`, impact: 'positive' });
            else if (diff < -5) factors.push({ icon: '🏆', text: `Deplasman ligde ${Math.abs(diff)} sıra üstte`, impact: 'negative' });
        }

        // Ev avantajı
        factors.push({ icon: '🏟️', text: 'Ev sahibi avantajı hesaba katıldı (+%10)', impact: 'neutral' });

        // Gol beklentisi yüksek
        const totalXG = (homeStr.venueGoals || 0) + (awayStr.venueGoals || 0);
        if (totalXG > 3) factors.push({ icon: '⚽', text: `Yüksek gol beklentisi (${totalXG.toFixed(1)} gol)`, impact: 'neutral' });

        // Derin KG & HDMS faktörleri
        if (bttsAnalysis) {
            if (bttsAnalysis.isOneSidedMismatch) {
                factors.push({ icon: '⚠️', text: 'KG VAR Tuzağı: Tek taraflı favori maçta zayıf ekip gol bulamayabilir', impact: 'negative' });
            } else if (bttsAnalysis.bothTeamsScoreThreat && bttsAnalysis.calibratedYes >= 62) {
                factors.push({ icon: '🔥', text: `Güçlü KG VAR Uyumu (%${bttsAnalysis.calibratedYes}): İki takımın da gol tehdidi yüksek`, impact: 'positive' });
            }
            if (bttsAnalysis.isYouthOrChaosLeague) {
                factors.push({ icon: '🚨', text: 'KG YOK Riski: Yüksek tempolu / genç kategori ligi', impact: 'negative' });
            }
        }
        if (handicapAnalysis?.available) {
            if (handicapAnalysis.oneGoalMarginTrapForH1 || handicapAnalysis.oneGoalMarginTrapForH2) {
                factors.push({ icon: '⚠️', text: `HDMS (${handicapAnalysis.label}) Tek Fark Riski: Maç tek gollü galibiyette kalabilir`, impact: 'negative' });
            }
        }

        return factors;
    },

    /**
     * Özet oluştur
     */
    buildSummary(poisson, oddsAnalysis, homeForm, awayForm) {
        if (!poisson) return null;

        const mr = poisson.matchResult;
        const bestOutcome = mr.home > mr.away && mr.home > mr.draw ? '1'
            : mr.away > mr.home && mr.away > mr.draw ? '2' : 'X';

        return {
            bestOutcome,
            bestProb: Math.max(mr.home, mr.draw, mr.away),
            totalExpectedGoals: poisson.totalExpected,
            over25Prob: poisson.overUnder[2.5]?.over,
            bttsProb: poisson.btts.yes,
            hasValue: oddsAnalysis?.hasValueBet || false
        };
    },

    /**
     * Veri doğrulama
     */
    validateData(data) {
        const missing = [];
        const home = data.home || {};
        const away = data.away || {};

        if (!data.homeTeam) missing.push('Ev sahibi takım adı');
        if (!data.awayTeam) missing.push('Deplasman takım adı');
        if (!home.goals_scored_avg && !home.home_goals_avg) missing.push('Ev sahibi gol ortalaması');
        if (!away.goals_scored_avg && !away.away_goals_avg) missing.push('Deplasman gol ortalaması');
        if (!home.goals_conceded_avg && !home.home_conceded_avg) missing.push('Ev sahibi yenilen gol ortalaması');
        if (!away.goals_conceded_avg && !away.away_conceded_avg) missing.push('Deplasman yenilen gol ortalaması');
        
        return missing;
    }
};

if (typeof window !== 'undefined') {
    window.FootballAnalysis = FootballAnalysis;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = FootballAnalysis;
}
