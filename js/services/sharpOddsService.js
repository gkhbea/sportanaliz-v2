/**
 * sharpOddsService.js — SportAnaliz Pro
 * Gün içi açılış/kapanış oran hareketi (düşen oranlar) ve uluslararası piyasa (keskin oran) servisi.
 */
(function (root) {
    'use strict';

    const OPENING_ODDS_KEYS = [
        'home', 'draw', 'away',
        'over25', 'under25',
        'bttsYes', 'bttsNo',
        'cs1X', 'cs12', 'csX2',
        'firstHalfHome', 'firstHalfDraw', 'firstHalfAway',
        'firstHalfUnder15', 'firstHalfOver15',
        'firstHalfCs1X', 'firstHalfCs12', 'firstHalfCsX2'
    ];

    const MARKET_TO_ODD_KEY = {
        MS1: 'home', MSX: 'draw', MS2: 'away',
        '2.5UST': 'over25', '2.5ALT': 'under25',
        KG_VAR: 'bttsYes', KG_YOK: 'bttsNo',
        CS1X: 'cs1X', CS12: 'cs12', CSX2: 'csX2',
        IY1: 'firstHalfHome', IYX: 'firstHalfDraw', IY2: 'firstHalfAway',
        'IY1.5ALT': 'firstHalfUnder15', 'IY1.5UST': 'firstHalfOver15',
        IYCS1X: 'firstHalfCs1X', IYCS12: 'firstHalfCs12', IYCSX2: 'firstHalfCsX2'
    };

    const ESPN_LEAGUES = [
        'eng.1', 'esp.1', 'ita.1', 'ger.1', 'fra.1',
        'tur.1', 'ned.1', 'por.1',
        'uefa.champions', 'uefa.europa', 'uefa.europa.conf'
    ];

    let openingSnapshot = {};
    let externalSharpList = [];
    let externalSharpIndex = new Map();

    function normalizeTeamName(name) {
        return String(name || '')
            .replace(/İ/g, 'i').replace(/I/g, 'i')
            .replace(/ı/g, 'i').replace(/Ş/g, 's').replace(/ş/g, 's')
            .replace(/Ğ/g, 'g').replace(/ğ/g, 'g').replace(/Ü/g, 'u').replace(/ü/g, 'u')
            .replace(/Ö/g, 'o').replace(/ö/g, 'o').replace(/Ç/g, 'c').replace(/ç/g, 'c')
            .toLowerCase()
            .replace(/\b(fc|sc|sk|fk|cf|ac|as|us|cd|ca|ud|rc|afc|ssc|sl|vfb|sv|tsv|vfl|rb|nk|if|bk|ik)\b/g, ' ')
            .replace(/\butd\b/g, 'united')
            .replace(/[^a-z0-9]+/g, ' ')
            .trim();
    }

    function teamSimilarity(a, b) {
        const na = normalizeTeamName(a);
        const nb = normalizeTeamName(b);
        if (!na || !nb) return 0;
        if (na === nb) return 1;
        if (na.includes(nb) || nb.includes(na)) return 0.85;
        const ta = new Set(na.split(' ').filter(w => w.length >= 3));
        const tb = new Set(nb.split(' ').filter(w => w.length >= 3));
        if (ta.size === 0 || tb.size === 0) return 0;
        let overlap = 0;
        ta.forEach(t => { if (tb.has(t)) overlap++; });
        return overlap / Math.max(ta.size, tb.size);
    }

    function americanToDecimal(raw) {
        if (raw === null || raw === undefined) return null;
        const s = String(raw).trim().toUpperCase();
        if (!s) return null;
        if (s === 'EVEN' || s === 'EV') return 2.0;
        const n = Number(s.replace(/^\+/, ''));
        if (!isFinite(n) || n === 0) return null;
        // Eğer Amerikan oranıysa (örn -150 veya +220)
        if (Math.abs(n) >= 100) {
            if (n > 0) return +(1 + n / 100).toFixed(3);
            return +(1 + 100 / Math.abs(n)).toFixed(3);
        }
        // Ondalık Avrupa oranı ise
        if (n > 1.01 && n < 80) return +n.toFixed(3);
        return null;
    }

    function devigSimple(odds) {
        const q = odds.map(o => 1 / o);
        const s = q.reduce((a, b) => a + b, 0);
        if (!s || s <= 0) return null;
        // Power approximation
        let lo = 1, hi = 4;
        for (let i = 0; i < 40; i++) {
            const mid = (lo + hi) * 0.5;
            const sum = q.reduce((a, b) => a + Math.pow(b, mid), 0);
            if (sum > 1) lo = mid; else hi = mid;
        }
        const c = (lo + hi) * 0.5;
        const p = q.map(x => Math.pow(x, c));
        const ps = p.reduce((a, b) => a + b, 0);
        return p.map(x => x / ps);
    }

    /** Gün içi açılış oranlarını snapshot dosyasına kaydeder / mevcutla kıyaslar */
    function trackAndCompareOpeningOdds(matches, cacheDir, dateIso) {
        if (!Array.isArray(matches)) return openingSnapshot;
        const isNode = typeof window === 'undefined' && typeof require === 'function';
        let snapFile = null;
        let fs = null;
        let path = null;

        if (isNode && cacheDir) {
            fs = require('fs');
            path = require('path');
            const dKey = dateIso || new Date().toISOString().slice(0, 10);
            snapFile = path.join(cacheDir, `odds_opening_snapshot_${dKey}.json`);
            try {
                if (fs.existsSync(snapFile)) {
                    const saved = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
                    if (saved && saved.oddsByCode) openingSnapshot = saved.oddsByCode;
                }
            } catch (e) {}
        }

        let addedNew = false;
        matches.forEach(m => {
            const code = String(m.iddaaCode || m.code || '');
            const o = m.odds || {};
            if (!code) return;
            if (!openingSnapshot[code]) {
                const entry = {};
                OPENING_ODDS_KEYS.forEach(k => {
                    const val = parseFloat(o[k]);
                    if (isFinite(val) && val > 1.01) entry[k] = val;
                });
                openingSnapshot[code] = entry;
                addedNew = true;
            } else {
                // İlk görünümde kapalı olup sonradan açılan marketleri ekle
                OPENING_ODDS_KEYS.forEach(k => {
                    const val = parseFloat(o[k]);
                    if (!openingSnapshot[code][k] && isFinite(val) && val > 1.01) {
                        openingSnapshot[code][k] = val;
                        addedNew = true;
                    }
                });
            }
        });

        if (isNode && snapFile && addedNew) {
            try {
                fs.writeFileSync(snapFile, JSON.stringify({
                    date: dateIso || new Date().toISOString().slice(0, 10),
                    updatedAt: new Date().toISOString(),
                    oddsByCode: openingSnapshot
                }, null, 2), 'utf8');
            } catch (e) {}
        }

        return openingSnapshot;
    }

    function indexExternalSharpList(list) {
        externalSharpList = Array.isArray(list) ? list : [];
        externalSharpIndex = new Map();
        externalSharpList.forEach(item => {
            const key = normalizeTeamName(item.homeTeam);
            if (!externalSharpIndex.has(key)) externalSharpIndex.set(key, []);
            externalSharpIndex.get(key).push(item);
        });
    }

    /** ESPN global scoreboard üzerinden uluslararası keskin oranları çeker (30 dk önbellekli) */
    async function fetchExternalSharpOdds(cacheDir) {
        const isNode = typeof window === 'undefined' && typeof require === 'function';
        if (!isNode) return externalSharpList;

        const fs = require('fs');
        const path = require('path');
        const fetchFn = (typeof globalThis.fetch === 'function') ? globalThis.fetch : require('node-fetch');
        const cacheFile = cacheDir ? path.join(cacheDir, 'external_sharp_odds_today.json') : null;

        if (cacheFile && fs.existsSync(cacheFile)) {
            try {
                const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
                const ageMs = Date.now() - new Date(cached.fetchedAt || 0).getTime();
                if (ageMs < 30 * 60 * 1000 && Array.isArray(cached.events) && cached.events.length > 0) {
                    indexExternalSharpList(cached.events);
                    return externalSharpList;
                }
            } catch (e) {}
        }

        const collected = [];
        const tasks = ESPN_LEAGUES.map(async (lg) => {
            try {
                const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${lg}/scoreboard`;
                const res = await fetchFn(url, {
                    headers: { 'User-Agent': 'Mozilla/5.0' },
                    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined
                });
                if (!res.ok) return;
                const data = await res.json();
                const events = data?.events || [];
                events.forEach(ev => {
                    const comp = ev?.competitions?.[0];
                    if (!comp) return;
                    const comps = comp.competitors || [];
                    const homeObj = comps.find(c => c.homeAway === 'home');
                    const awayObj = comps.find(c => c.homeAway === 'away');
                    const homeTeam = homeObj?.team?.displayName || homeObj?.team?.shortDisplayName || '';
                    const awayTeam = awayObj?.team?.displayName || awayObj?.team?.shortDisplayName || '';
                    if (!homeTeam || !awayTeam) return;

                    const oddsArr = comp.odds || [];
                    const o0 = oddsArr.find(x => x && (x.homeTeamOdds || x.moneyline || x.overUnder)) || oddsArr[0];
                    if (!o0) return;

                    const ml = o0.moneyline || {};
                    const hDec = americanToDecimal(ml.home?.close?.odds ?? ml.home?.open?.odds ?? o0.homeTeamOdds?.moneyLine);
                    const dDec = americanToDecimal(ml.draw?.close?.odds ?? ml.draw?.open?.odds ?? o0.drawOdds?.moneyLine);
                    const aDec = americanToDecimal(ml.away?.close?.odds ?? ml.away?.open?.odds ?? o0.awayTeamOdds?.moneyLine);

                    const sharpProbs = {};
                    if (hDec && dDec && aDec) {
                        const p3 = devigSimple([hDec, dDec, aDec]);
                        if (p3) {
                            sharpProbs.MS1 = +(p3[0] * 100).toFixed(1);
                            sharpProbs.MSX = +(p3[1] * 100).toFixed(1);
                            sharpProbs.MS2 = +(p3[2] * 100).toFixed(1);
                            sharpProbs.CS1X = +((p3[0] + p3[1]) * 100).toFixed(1);
                            sharpProbs.CSX2 = +((p3[1] + p3[2]) * 100).toFixed(1);
                            sharpProbs.CS12 = +((p3[0] + p3[2]) * 100).toFixed(1);
                        }
                    }

                    const ouVal = parseFloat(o0.overUnder);
                    const ovDec = americanToDecimal(o0.total?.over?.close?.odds ?? o0.overOdds);
                    const unDec = americanToDecimal(o0.total?.under?.close?.odds ?? o0.underOdds);
                    if (ouVal === 2.5 && ovDec && unDec) {
                        const p2 = devigSimple([ovDec, unDec]);
                        if (p2) {
                            sharpProbs['2.5UST'] = +(p2[0] * 100).toFixed(1);
                            sharpProbs['2.5ALT'] = +(p2[1] * 100).toFixed(1);
                        }
                    }

                    if (Object.keys(sharpProbs).length > 0) {
                        collected.push({ league: lg, homeTeam, awayTeam, sharpProbs });
                    }
                });
            } catch (e) {}
        });

        await Promise.allSettled(tasks);

        if (collected.length > 0) {
            indexExternalSharpList(collected);
            if (cacheFile) {
                try {
                    fs.writeFileSync(cacheFile, JSON.stringify({
                        fetchedAt: new Date().toISOString(),
                        events: collected
                    }, null, 2), 'utf8');
                } catch (e) {}
            }
        } else if (cacheFile && fs.existsSync(cacheFile)) {
            try {
                const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
                if (Array.isArray(cached.events)) indexExternalSharpList(cached.events);
            } catch (e) {}
        }

        return externalSharpList;
    }

    function findExternalMatch(match) {
        if (!match || externalSharpList.length === 0) return null;
        let best = null;
        let bestScore = 0;
        for (let i = 0; i < externalSharpList.length; i++) {
            const item = externalSharpList[i];
            const sh = teamSimilarity(match.homeTeam, item.homeTeam);
            if (sh < 0.55) continue;
            const sa = teamSimilarity(match.awayTeam, item.awayTeam);
            if (sa < 0.55) continue;
            const combined = (sh + sa) * 0.5;
            if (combined > bestScore) {
                bestScore = combined;
                best = item;
            }
        }
        return bestScore >= 0.65 ? best : null;
    }

    /** Bir maç ve bahis marketi için açılış/düşen oran ve Avrupa keskin oran sinyalini döner */
    function getMatchMarketSignal(match, marketCode, offeredOdd) {
        const mc = String(marketCode || '').toUpperCase();
        const oddKey = MARKET_TO_ODD_KEY[mc];
        const code = String(match?.iddaaCode || match?.code || '');
        const oddNum = parseFloat(offeredOdd);

        let dropPct = null;
        if (code && oddKey && openingSnapshot[code] && openingSnapshot[code][oddKey] && isFinite(oddNum) && oddNum > 1.01) {
            const openOdd = openingSnapshot[code][oddKey];
            dropPct = +(((openOdd - oddNum) / openOdd) * 100).toFixed(1);
        }

        let sharpProbPct = null;
        let sharpEdgePct = null;
        const ext = findExternalMatch(match);
        if (ext && ext.sharpProbs && typeof ext.sharpProbs[mc] === 'number' && isFinite(oddNum) && oddNum > 1.01) {
            sharpProbPct = ext.sharpProbs[mc];
            const impliedPct = 100 / oddNum;
            sharpEdgePct = +(sharpProbPct - impliedPct).toFixed(1);
        }

        const badges = [];
        if (dropPct !== null && dropPct >= 4.0) badges.push(`📉 Düşen Oran (-%${dropPct})`);
        else if (dropPct !== null && dropPct <= -6.0) badges.push(`⚠️ Oran Yükseldi (+%${Math.abs(dropPct)})`);
        if (sharpEdgePct !== null && sharpEdgePct >= 1.5) badges.push(`🌍 Avrupa Değer (+%${sharpEdgePct})`);

        return {
            dropPct,
            sharpProbPct,
            sharpEdgePct,
            driftingWarning: dropPct !== null && dropPct <= -6.0,
            badgeText: badges.join(' · ')
        };
    }

    const api = {
        trackAndCompareOpeningOdds,
        fetchExternalSharpOdds,
        getMatchMarketSignal,
        normalizeTeamName,
        americanToDecimal
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.SharpOddsService = api;
})(typeof window !== 'undefined' ? window : globalThis);
