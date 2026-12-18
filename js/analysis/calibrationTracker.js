/**
 * calibrationTracker.js — SportAnaliz Pro
 * Yüksek sürprizli / kaos ligi kara listesi ve geçmiş maç sonuçlarından kendi kendini kalibre eden geri besleme motoru.
 */
(function (root) {
    'use strict';

    const BLACKLIST_PATTERNS = [
        /\bu17\b/i, /\bu18\b/i, /\bu19\b/i, /\bu20\b/i, /\bu21\b/i, /\bu23\b/i,
        /gen[cç]/i, /youth/i, /rezerv/i, /reserves/i, /kad[ıi]n/i, /women/i,
        /amat[oö]r/i, /haz[ıi]rl[ıi]k/i, /friendly/i, /\bgt\b/i, /2x6\s*dakika/i,
        /m[ıi]s[ıi]r\s*2/i, /cezayir\s*2/i, /uganda/i, /vietnam/i, /endonezya/i,
        /malezya/i, /tayland\s*2/i, /hindistan\s*2/i, /etiyopya/i, /ruanda/i,
        /tanzanya/i, /banglade[sş]/i, /kenya/i, /nijerya/i
    ];

    let weightsState = {
        updatedAt: null,
        totalEvaluated: 0,
        byMarket: {},
        byLeague: {}
    };

    function isBlacklistedLeague(leagueName) {
        const l = String(leagueName || '');
        if (!l) return false;
        return BLACKLIST_PATTERNS.some(rx => rx.test(l));
    }

    function normalizeName(s) {
        return String(s || '')
            .replace(/İ/g, 'i').replace(/I/g, 'i')
            .replace(/ı/g, 'i').replace(/Ş/g, 's').replace(/ş/g, 's')
            .replace(/Ğ/g, 'g').replace(/ğ/g, 'g').replace(/Ü/g, 'u').replace(/ü/g, 'u')
            .replace(/Ö/g, 'o').replace(/ö/g, 'o').replace(/Ç/g, 'c').replace(/ç/g, 'c')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .trim();
    }

    function evaluateOutcome(marketCode, hs, as, htH, htA) {
        const mc = String(marketCode || '').toUpperCase();
        const tot = hs + as;
        switch (mc) {
            case 'MS1': return hs > as;
            case 'MSX': return hs === as;
            case 'MS2': return hs < as;
            case 'CS1X': return hs >= as;
            case 'CS12': return hs !== as;
            case 'CSX2': return hs <= as;
            case '2.5UST': return tot > 2;
            case '2.5ALT': return tot < 3;
            case '1.5UST': return tot > 1;
            case '1.5ALT': return tot < 2;
            case '3.5UST': return tot > 3;
            case '3.5ALT': return tot < 4;
            case 'KG_VAR': return hs > 0 && as > 0;
            case 'KG_YOK': return hs === 0 || as === 0;
            default: break;
        }
        if (typeof htH === 'number' && typeof htA === 'number' && !isNaN(htH) && !isNaN(htA)) {
            const htTot = htH + htA;
            switch (mc) {
                case 'IY1': return htH > htA;
                case 'IYX': return htH === htA;
                case 'IY2': return htH < htA;
                case 'IYCS1X': return htH >= htA;
                case 'IYCS12': return htH !== htA;
                case 'IYCSX2': return htH <= htA;
                case 'IY1.5ALT': return htTot < 2;
                case 'IY1.5UST': return htTot > 1;
                default: break;
            }
        }
        return null;
    }

    function computeMultiplier(stat) {
        if (!stat || (stat.total || 0) < 6) return 1.0;
        const hitRate = stat.won / stat.total;
        const expRate = stat.expectedSum / stat.total;
        const diff = hitRate - expRate; // örn -0.15 -> %15 beklentinin altında
        if (diff <= -0.12) return Math.max(0.88, +(1.0 + diff * 0.55).toFixed(3));
        if (diff >= 0.08) return Math.min(1.08, +(1.0 + diff * 0.35).toFixed(3));
        return 1.0;
    }

    /** Geçmiş kupon seçimlerini bitmiş maç skorlarıyla eşleştirip lig/market ağırlıklarını günceller */
    function updateCalibrationFromResults(cacheDir) {
        const isNode = typeof window === 'undefined' && typeof require === 'function';
        if (!isNode || !cacheDir) return weightsState;

        const fs = require('fs');
        const path = require('path');
        const weightsFile = path.join(cacheDir, 'calibration_weights.json');
        const histFile = path.join(cacheDir, 'calibration_history.json');

        let historyPicks = [];
        try {
            if (fs.existsSync(histFile)) {
                const parsed = JSON.parse(fs.readFileSync(histFile, 'utf8'));
                if (Array.isArray(parsed)) historyPicks = parsed;
            }
        } catch (e) {}

        const seenIds = new Set(historyPicks.map(p => p.uid));

        // Güncel kuponları arşive ekle
        try {
            const cPath = path.join(cacheDir, 'nesine_coupons_today.json');
            if (fs.existsSync(cPath)) {
                const cData = JSON.parse(fs.readFileSync(cPath, 'utf8'));
                const cDate = cData.date || '';
                (cData.coupons || []).forEach(c => {
                    (c.picks || []).forEach(p => {
                        const uid = `${cDate}|${p.iddaaCode || p.homeTeam}|${p.marketCode}`;
                        if (!seenIds.has(uid)) {
                            seenIds.add(uid);
                            historyPicks.push({
                                uid,
                                date: cDate,
                                homeTeam: p.homeTeam,
                                awayTeam: p.awayTeam,
                                league: p.league || 'Bülten',
                                marketCode: p.marketCode,
                                expectedProb: Number(p.simProb || p.probability || 68) / 100,
                                odd: parseFloat(p.odd) || 1.4,
                                settled: false,
                                won: null
                            });
                        }
                    });
                });
            }
        } catch (e) {}

        // Canlı skor önbelleklerinden bitmiş maçları yükle
        const finishedMatches = [];
        try {
            const files = fs.readdirSync(cacheDir).filter(f => f.startsWith('live_scores_feed_today') && f.endsWith('.json'));
            files.forEach(f => {
                try {
                    const arr = JSON.parse(fs.readFileSync(path.join(cacheDir, f), 'utf8'));
                    if (Array.isArray(arr)) {
                        arr.forEach(m => {
                            if (m && (m.status === 'FINISHED' || m.isFinished)) {
                                finishedMatches.push({
                                    hKey: normalizeName(m.homeTeam),
                                    aKey: normalizeName(m.awayTeam),
                                    hs: Number(m.homeScore),
                                    as: Number(m.awayScore),
                                    htH: m.halfTimeHome !== undefined ? Number(m.halfTimeHome) : null,
                                    htA: m.halfTimeAway !== undefined ? Number(m.halfTimeAway) : null
                                });
                            }
                        });
                    }
                } catch (e) {}
            });
        } catch (e) {}

        // Bekleyen seçimleri sonuçlandır
        if (finishedMatches.length > 0) {
            historyPicks.forEach(hp => {
                if (hp.settled) return;
                const hk = normalizeName(hp.homeTeam);
                const ak = normalizeName(hp.awayTeam);
                if (!hk || !ak) return;
                const found = finishedMatches.find(fm =>
                    (fm.hKey === hk || fm.hKey.includes(hk) || hk.includes(fm.hKey)) &&
                    (fm.aKey === ak || fm.aKey.includes(ak) || ak.includes(fm.aKey))
                );
                if (!found || isNaN(found.hs) || isNaN(found.as)) return;
                const outcome = evaluateOutcome(hp.marketCode, found.hs, found.as, found.htH, found.htA);
                if (outcome !== null) {
                    hp.settled = true;
                    hp.won = outcome;
                    hp.score = `${found.hs}-${found.as}`;
                }
            });
        }

        // Son 500 kaydı tut
        if (historyPicks.length > 500) historyPicks = historyPicks.slice(-500);

        const byMarket = {};
        const byLeague = {};
        let totalEvaluated = 0;

        historyPicks.forEach(hp => {
            if (!hp.settled) return;
            totalEvaluated++;
            const mc = String(hp.marketCode || 'OTHER').toUpperCase();
            const lg = String(hp.league || 'Bülten');

            if (!byMarket[mc]) byMarket[mc] = { total: 0, won: 0, expectedSum: 0, mult: 1.0 };
            byMarket[mc].total++;
            if (hp.won) byMarket[mc].won++;
            byMarket[mc].expectedSum += (hp.expectedProb || 0.68);

            if (!byLeague[lg]) byLeague[lg] = { total: 0, won: 0, expectedSum: 0, mult: 1.0 };
            byLeague[lg].total++;
            if (hp.won) byLeague[lg].won++;
            byLeague[lg].expectedSum += (hp.expectedProb || 0.68);
        });

        Object.keys(byMarket).forEach(k => {
            const st = byMarket[k];
            st.hitRatePct = st.total > 0 ? +((st.won / st.total) * 100).toFixed(1) : 0;
            st.mult = computeMultiplier(st);
        });
        Object.keys(byLeague).forEach(k => {
            const st = byLeague[k];
            st.hitRatePct = st.total > 0 ? +((st.won / st.total) * 100).toFixed(1) : 0;
            st.mult = computeMultiplier(st);
        });

        weightsState = {
            updatedAt: new Date().toISOString(),
            totalEvaluated,
            byMarket,
            byLeague
        };

        try {
            fs.writeFileSync(histFile, JSON.stringify(historyPicks, null, 2), 'utf8');
            fs.writeFileSync(weightsFile, JSON.stringify(weightsState, null, 2), 'utf8');
        } catch (e) {}

        return weightsState;
    }

    function loadWeights(cacheDir) {
        if (typeof window !== 'undefined' || typeof require !== 'function' || !cacheDir) return weightsState;
        try {
            const fs = require('fs');
            const path = require('path');
            const f = path.join(cacheDir, 'calibration_weights.json');
            if (fs.existsSync(f)) {
                const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
                if (parsed && parsed.byMarket) weightsState = parsed;
            }
        } catch (e) {}
        return weightsState;
    }

    function getCalibrationMultiplier(league, marketCode) {
        const mc = String(marketCode || '').toUpperCase();
        const lg = String(league || '');
        const mStat = weightsState.byMarket?.[mc];
        const lStat = weightsState.byLeague?.[lg];
        const mMult = (mStat && mStat.total >= 6 && typeof mStat.mult === 'number') ? mStat.mult : 1.0;
        const lMult = (lStat && lStat.total >= 6 && typeof lStat.mult === 'number') ? lStat.mult : 1.0;
        if (mMult !== 1.0 && lMult !== 1.0) return +((mMult + lMult) * 0.5).toFixed(3);
        return mMult !== 1.0 ? mMult : lMult;
    }

    const api = {
        isBlacklistedLeague,
        updateCalibrationFromResults,
        loadWeights,
        getCalibrationMultiplier
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.CalibrationTracker = api;
})(typeof window !== 'undefined' ? window : globalThis);
