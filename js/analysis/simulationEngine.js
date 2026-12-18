/**
 * simulationEngine.js — SportAnaliz Pro
 * Monte Carlo maç & kupon simülasyon motoru.
 *
 * Yöntem:
 *  1. Bülten oranlarındaki bahisçi marjı "power" yöntemiyle temizlenir (favori-uzun vade yanlılığına dayanıklı).
 *  2. MS (1/X/2) ve 2.5 Alt/Üst piyasalarına Dixon-Coles düzeltmeli Poisson modeli (λ ev, λ dep) oturtulur.
 *     Çifte Şans / KG / 1.5 / 3.5 piyasaları modele DAHİL EDİLMEZ, modelden TAHMİN edilir.
 *     Böylece sunulan oranlarla model olasılığı kıyaslanıp gerçek "değer" (edge) ölçülür.
 *  3. Her maç için skor matrisinden seed'li Monte Carlo ile örnekleme yapılır; kuponlar için
 *     tüm bacakların aynı anda tutma olasılığı ve "kaç bacak tutar" dağılımı hesaplanır.
 *
 * Not: Hiçbir simülasyon bahisçi marjını yenebilecek bilgi üretmez; amaç tutma olasılığını
 * DOĞRU ölçmek, tutarsız fiyatlanmış piyasaları bulmak ve düşük olasılıklı bacakları elemektir.
 */
(function (root) {
    'use strict';

    const MAXG = 10;          // maç başına maksimum gol (matris boyutu)
    const DC_RHO = -0.06;     // Dixon-Coles düşük skor düzeltmesi
    const DC_RHO_FH = -0.04;  // İlk yarı Dixon-Coles düşük skor düzeltmesi
    const MODEL_CACHE = new Map();
    const MAX_CACHE_ENTRIES = 4000;

    // ---------------- Yardımcılar ----------------
    function mulberry32(seed) {
        let a = seed >>> 0;
        return function () {
            a = (a + 0x6D2B79F5) | 0;
            let t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function hashStr(s) {
        let h = 2166136261;
        s = String(s);
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return h >>> 0;
    }

    const num = (v) => (typeof v === 'number' && isFinite(v) && v > 1.0 ? v : null);

    /** Power yöntemiyle marj temizleme: Σ (1/o)^c = 1 olacak c bulunur. */
    function devig(odds) {
        const q = odds.map(o => 1 / o);
        const sum = q.reduce((a, b) => a + b, 0);
        if (sum <= 1.0000001) return q.map(x => x / sum);
        let lo = 1, hi = 4;
        for (let i = 0; i < 60; i++) {
            const mid = (lo + hi) / 2;
            const s = q.reduce((a, b) => a + Math.pow(b, mid), 0);
            if (s > 1) lo = mid; else hi = mid;
        }
        const c = (lo + hi) / 2;
        const p = q.map(x => Math.pow(x, c));
        const ps = p.reduce((a, b) => a + b, 0);
        return p.map(x => x / ps);
    }

    function poissonPmf(l) {
        const p = new Array(MAXG + 1);
        p[0] = Math.exp(-l);
        for (let k = 1; k <= MAXG; k++) p[k] = p[k - 1] * l / k;
        return p;
    }

    /** Dixon-Coles düzeltmeli skor matrisi M[h][a] */
    function scoreMatrix(lh, la, rho = DC_RHO) {
        const ph = poissonPmf(lh), pa = poissonPmf(la);
        const M = [];
        let total = 0;
        for (let i = 0; i <= MAXG; i++) {
            M[i] = new Array(MAXG + 1);
            for (let j = 0; j <= MAXG; j++) {
                let v = ph[i] * pa[j];
                if (i === 0 && j === 0) v *= Math.max(0, 1 - lh * la * rho);
                else if (i === 0 && j === 1) v *= Math.max(0, 1 + lh * rho);
                else if (i === 1 && j === 0) v *= Math.max(0, 1 + la * rho);
                else if (i === 1 && j === 1) v *= Math.max(0, 1 - rho);
                M[i][j] = v;
                total += v;
            }
        }
        for (let i = 0; i <= MAXG; i++) for (let j = 0; j <= MAXG; j++) M[i][j] /= total;
        return M;
    }

    function buildCdfFromMatrix(M) {
        const cdf = [];
        let acc = 0;
        for (let i = 0; i <= MAXG; i++) {
            for (let j = 0; j <= MAXG; j++) {
                acc += M[i][j];
                cdf.push(acc);
            }
        }
        return cdf;
    }

    function marginals(M) {
        let home = 0, draw = 0, away = 0, btts = 0;
        const over = { 1.5: 0, 2.5: 0, 3.5: 0 };
        for (let i = 0; i <= MAXG; i++) {
            for (let j = 0; j <= MAXG; j++) {
                const p = M[i][j];
                if (i > j) home += p; else if (i === j) draw += p; else away += p;
                if (i > 0 && j > 0) btts += p;
                const t = i + j;
                if (t > 1) over[1.5] += p;
                if (t > 2) over[2.5] += p;
                if (t > 3) over[3.5] += p;
            }
        }
        return { home, draw, away, btts, over };
    }

    function probsFromMarginals(m) {
        const r = (x) => Math.max(0, Math.min(1, x));
        return {
            MS1: r(m.home), MSX: r(m.draw), MS2: r(m.away),
            CS1X: r(m.home + m.draw), CS12: r(m.home + m.away), CSX2: r(m.draw + m.away),
            '2.5UST': r(m.over[2.5]), '2.5ALT': r(1 - m.over[2.5]),
            '1.5UST': r(m.over[1.5]), '1.5ALT': r(1 - m.over[1.5]),
            '3.5UST': r(m.over[3.5]), '3.5ALT': r(1 - m.over[3.5]),
            KG_VAR: r(m.btts), KG_YOK: r(1 - m.btts)
        };
    }

    /** Toplam gol parametresi Λ için 10 adımlı ikili arama: P(X+Y >= 3) = over25Prob */
    function solveTotalLambdaFromOver25(over25Prob) {
        const target = Math.max(0.12, Math.min(0.88, over25Prob));
        let lo = 0.4, hi = 7.0;
        for (let i = 0; i < 10; i++) {
            const mid = (lo + hi) * 0.5;
            const pOver = 1 - Math.exp(-mid) * (1 + mid + (mid * mid) * 0.5);
            if (pOver < target) lo = mid; else hi = mid;
        }
        return (lo + hi) * 0.5;
    }

    /** Hızlı analitik başlangıç + çok ölçekli koordinat iyileştirme (~35 değerlendirme, <1ms) */
    function fitLambdas(target, fitQuality) {
        const loss = (lh, la) => {
            const mg = marginals(scoreMatrix(lh, la));
            let e = 0;
            e += Math.pow(mg.home - target.home, 2);
            e += Math.pow(mg.draw - target.draw, 2);
            e += Math.pow(mg.away - target.away, 2);
            if (fitQuality === 'full') {
                e += 1.5 * Math.pow(mg.over[2.5] - target.over25, 2);
            } else if (fitQuality === '1x2_btts') {
                e += 1.3 * Math.pow(mg.btts - target.btts, 2);
            } else {
                const tot = lh + la;
                e += 0.15 * Math.pow(tot - 2.55, 2);
            }
            return e;
        };

        let initLambda = 2.55;
        if (fitQuality === 'full') {
            initLambda = solveTotalLambdaFromOver25(target.over25);
        } else if (fitQuality === '1x2_btts') {
            initLambda = Math.max(1.4, Math.min(4.2, 1.45 + target.btts * 2.35));
        }

        const share = Math.max(0.08, Math.min(0.92,
            0.5 + 0.38 * (target.home - target.away) / Math.max(0.2, target.home + target.away)
        ));
        let bestLh = Math.max(0.08, Math.min(5.0, initLambda * share));
        let bestLa = Math.max(0.08, Math.min(5.0, initLambda * (1 - share)));
        let bestE = loss(bestLh, bestLa);

        const steps = [0.25, 0.08, 0.025, 0.008];
        for (let sIdx = 0; sIdx < steps.length; sIdx++) {
            const step = steps[sIdx];
            let improved = true;
            let iter = 0;
            while (improved && iter < 6) {
                improved = false;
                iter++;
                const curLh = bestLh;
                const curLa = bestLa;
                for (let dh = -1; dh <= 1; dh++) {
                    for (let da = -1; da <= 1; da++) {
                        if (dh === 0 && da === 0) continue;
                        const nh = Math.max(0.08, Math.min(5.0, curLh + dh * step));
                        const na = Math.max(0.08, Math.min(5.0, curLa + da * step));
                        const ne = loss(nh, na);
                        if (ne < bestE - 1e-10) {
                            bestE = ne;
                            bestLh = nh;
                            bestLa = na;
                            improved = true;
                        }
                    }
                }
            }
        }
        return { e: bestE, lh: bestLh, la: bestLa };
    }

    /** İlk yarı toplam gol parametresi Λ1 için ikili arama: P(X+Y >= 2) = fhOver15Prob */
    function solveHalfLambdaFromOver15(over15Prob) {
        const target = Math.max(0.08, Math.min(0.82, over15Prob));
        let lo = 0.18, hi = 3.6;
        for (let i = 0; i < 12; i++) {
            const mid = (lo + hi) * 0.5;
            const pOver15 = 1 - Math.exp(-mid) * (1 + mid);
            if (pOver15 < target) lo = mid; else hi = mid;
        }
        return (lo + hi) * 0.5;
    }

    /** İki devreli ilk yarı (lh1, la1) ve ikinci yarı (lh2, la2) parametrelerini kalibre eder */
    function fitFirstHalfLambdas(lh, la, odds) {
        const fullTot = Math.max(0.4, lh + la);
        let fhAlpha = 0.44;
        const fhOu = num(odds.firstHalfOver15) && num(odds.firstHalfUnder15)
            ? devig([num(odds.firstHalfOver15), num(odds.firstHalfUnder15)])[0]
            : null;
        if (fhOu !== null) {
            const solvedFhTot = solveHalfLambdaFromOver15(fhOu);
            fhAlpha = Math.max(0.32, Math.min(0.56, solvedFhTot / fullTot));
        }

        let lh1 = Math.max(0.05, lh * fhAlpha);
        let la1 = Math.max(0.05, la * fhAlpha);

        const fhH = num(odds.firstHalfHome), fhD = num(odds.firstHalfDraw), fhA = num(odds.firstHalfAway);
        if (fhH && fhD && fhA) {
            const pFh = devig([fhH, fhD, fhA]);
            const targetFhTot = lh1 + la1;
            const rawShare = lh / fullTot;
            const marketBias = 0.5 + 0.45 * (pFh[0] - pFh[2]) / Math.max(0.18, pFh[0] + pFh[2]);
            const blendedShare = Math.max(0.12, Math.min(0.88, rawShare * 0.55 + marketBias * 0.45));
            lh1 = Math.max(0.05, Math.min(lh * 0.72, targetFhTot * blendedShare));
            la1 = Math.max(0.05, Math.min(la * 0.72, targetFhTot * (1 - blendedShare)));
        }

        const lh2 = Math.max(0.05, lh - lh1);
        const la2 = Math.max(0.05, la - la1);
        return { lh1, la1, lh2, la2 };
    }

    /** Tek maç modeli. odds: nesineService.parseOdds çıktısı. */
    function buildModel(odds) {
        if (!odds) return null;
        const h = num(odds.home), d = num(odds.draw), a = num(odds.away);
        if (!h || !d || !a) return null;
        const ov = num(odds.over25), un = num(odds.under25);
        const by = num(odds.bttsYes), bn = num(odds.bttsNo);
        const fho = num(odds.firstHalfOver15) || 0, fhu = num(odds.firstHalfUnder15) || 0;
        const fhh = num(odds.firstHalfHome) || 0, fhd = num(odds.firstHalfDraw) || 0, fha = num(odds.firstHalfAway) || 0;

        const cacheKey = `${h}|${d}|${a}|${ov || 0}|${un || 0}|${by || 0}|${bn || 0}|${fho}|${fhu}|${fhh}|${fhd}|${fha}`;
        if (MODEL_CACHE.has(cacheKey)) return MODEL_CACHE.get(cacheKey);

        let fitQuality = '1x2_only';
        const p1x2 = devig([h, d, a]);
        const target = { home: p1x2[0], draw: p1x2[1], away: p1x2[2], over25: null, btts: null };
        let denom = 3;

        if (ov && un) {
            fitQuality = 'full';
            target.over25 = devig([ov, un])[0];
            denom = 4;
        } else if (by && bn) {
            fitQuality = '1x2_btts';
            target.btts = devig([by, bn])[0];
            denom = 4;
        }

        const fit = fitLambdas(target, fitQuality);
        const M = scoreMatrix(fit.lh, fit.la, DC_RHO);
        const mg = marginals(M);
        const probs = probsFromMarginals(mg);

        // İlk Yarı ve İkinci Yarı matrisleri
        const halves = fitFirstHalfLambdas(fit.lh, fit.la, odds);
        const M1 = scoreMatrix(halves.lh1, halves.la1, DC_RHO_FH);
        const M2 = scoreMatrix(halves.lh2, halves.la2, DC_RHO_FH);
        const mg1 = marginals(M1);
        const r01 = (x) => Math.max(0, Math.min(1, x));
        probs.IY1 = r01(mg1.home);
        probs.IYX = r01(mg1.draw);
        probs.IY2 = r01(mg1.away);
        probs.IYCS1X = r01(mg1.home + mg1.draw);
        probs.IYCS12 = r01(mg1.home + mg1.away);
        probs.IYCSX2 = r01(mg1.draw + mg1.away);
        probs['IY1.5UST'] = r01(mg1.over[1.5]);
        probs['IY1.5ALT'] = r01(1 - mg1.over[1.5]);

        const cdf = buildCdfFromMatrix(M);
        const cdf1 = buildCdfFromMatrix(M1);
        const cdf2 = buildCdfFromMatrix(M2);
        const scoreCells = [];
        let homeCs = 0;
        let awayCs = 0;
        for (let i = 0; i <= MAXG; i++) {
            for (let j = 0; j <= MAXG; j++) {
                const p = M[i][j];
                if (j === 0) homeCs += p;
                if (i === 0) awayCs += p;
                if (i <= 5 && j <= 5) scoreCells.push({ score: `${i}-${j}`, prob: +(p * 100).toFixed(1) });
            }
        }
        scoreCells.sort((x, y) => y.prob - x.prob);

        const overround1x2 = +(((1 / h + 1 / d + 1 / a) - 1) * 100).toFixed(1);
        const overroundOu25 = (ov && un) ? +(((1 / ov + 1 / un) - 1) * 100).toFixed(1) : null;
        const pArr = [probs.MS1, probs.MSX, probs.MS2].map(v => Math.max(1e-9, v));
        const entropy = +(-pArr.reduce((s, p) => s + p * Math.log(p), 0) / Math.log(3)).toFixed(3);

        const model = {
            lh: +fit.lh.toFixed(3),
            la: +fit.la.toFixed(3),
            lh1: +halves.lh1.toFixed(3),
            la1: +halves.la1.toFixed(3),
            lh2: +halves.lh2.toFixed(3),
            la2: +halves.la2.toFixed(3),
            totalXg: +(fit.lh + fit.la).toFixed(2),
            fhTotalXg: +(halves.lh1 + halves.la1).toFixed(2),
            xgDiff: +(fit.lh - fit.la).toFixed(2),
            fitQuality,
            fitRmse: +Math.sqrt(fit.e / denom).toFixed(4),
            overround1x2,
            overroundOu25,
            topScores: scoreCells.slice(0, 5),
            cleanSheet: {
                home: +(homeCs * 100).toFixed(1),
                away: +(awayCs * 100).toFixed(1)
            },
            upsetRisk: +(1 - Math.max(probs.MS1, probs.MS2)).toFixed(3),
            entropy,
            target,
            probs,
            matrix: M,
            cdf,
            cdf1,
            cdf2
        };

        if (MODEL_CACHE.size >= MAX_CACHE_ENTRIES) MODEL_CACHE.clear();
        MODEL_CACHE.set(cacheKey, model);
        return model;
    }

    /** Tekil maç için n denemeli Monte Carlo skor simülasyonu (AnalysisPanel için) */
    function runMatchMonteCarlo(model, n = 10000, seed = 12345) {
        if (!model || !model.cdf) return null;
        const rng = mulberry32(typeof seed === 'string' ? hashStr(seed) : seed);
        let hWins = 0, draws = 0, aWins = 0, over25 = 0, btts = 0;
        let sumH = 0, sumA = 0;
        const scoreFreq = new Map();
        for (let i = 0; i < n; i++) {
            const [h, a] = sampleScore(model, rng);
            sumH += h;
            sumA += a;
            if (h > a) hWins++;
            else if (h === a) draws++;
            else aWins++;
            if (h + a > 2) over25++;
            if (h > 0 && a > 0) btts++;
            const sk = `${h}-${a}`;
            scoreFreq.set(sk, (scoreFreq.get(sk) || 0) + 1);
        }
        const topScores = Array.from(scoreFreq.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([score, cnt]) => ({ score, prob: +((cnt / n) * 100).toFixed(1) }));
        return {
            trials: n,
            homePct: +((hWins / n) * 100).toFixed(1),
            drawPct: +((draws / n) * 100).toFixed(1),
            awayPct: +((aWins / n) * 100).toFixed(1),
            over25Pct: +((over25 / n) * 100).toFixed(1),
            under25Pct: +(((n - over25) / n) * 100).toFixed(1),
            bttsYesPct: +((btts / n) * 100).toFixed(1),
            avgHomeGoals: +(sumH / n).toFixed(2),
            avgAwayGoals: +(sumA / n).toFixed(2),
            avgTotalGoals: +((sumH + sumA) / n).toFixed(2),
            topScores
        };
    }

    /** Monte Carlo örnekleme: verilen CDF dizisinden (h,a) skor çifti */
    function sampleScoreFromCdf(cdf, rng) {
        const u = rng();
        let lo = 0, hi = cdf.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (cdf[mid] < u) lo = mid + 1; else hi = mid;
        }
        return [Math.floor(lo / (MAXG + 1)), lo % (MAXG + 1)];
    }

    function sampleScore(model, rng) {
        return sampleScoreFromCdf(model.cdf, rng);
    }

    /** İki devreli (İY + MS) ortak Monte Carlo örneklemesi */
    function sampleTwoHalfScore(model, rng) {
        if (model.cdf1 && model.cdf2) {
            const [h1, a1] = sampleScoreFromCdf(model.cdf1, rng);
            const [h2, a2] = sampleScoreFromCdf(model.cdf2, rng);
            return { h: h1 + h2, a: a1 + a2, h1, a1 };
        }
        const [h, a] = sampleScore(model, rng);
        return { h, a, h1: Math.round(h * 0.44), a1: Math.round(a * 0.44) };
    }

    const PICK_PREDICATES = {
        MS1: (h, a) => h > a, MSX: (h, a) => h === a, MS2: (h, a) => h < a,
        CS1X: (h, a) => h >= a, CS12: (h, a) => h !== a, CSX2: (h, a) => h <= a,
        '2.5UST': (h, a) => h + a > 2, '2.5ALT': (h, a) => h + a < 3,
        '1.5UST': (h, a) => h + a > 1, '1.5ALT': (h, a) => h + a < 2,
        '3.5UST': (h, a) => h + a > 3, '3.5ALT': (h, a) => h + a < 4,
        KG_VAR: (h, a) => h > 0 && a > 0, KG_YOK: (h, a) => h === 0 || a === 0,
        IY1: (h, a, h1, a1) => h1 > a1, IYX: (h, a, h1, a1) => h1 === a1, IY2: (h, a, h1, a1) => h1 < a1,
        IYCS1X: (h, a, h1, a1) => h1 >= a1, IYCS12: (h, a, h1, a1) => h1 !== a1, IYCSX2: (h, a, h1, a1) => h1 <= a1,
        'IY1.5UST': (h, a, h1, a1) => h1 + a1 > 1, 'IY1.5ALT': (h, a, h1, a1) => h1 + a1 < 2
    };

    const MARKET_META = {
        MS1: { key: 'home', category: 'taraf', market: 'Maç Sonucu 1', pick: (m) => `${m.homeTeam} Kazanır` },
        MSX: { key: 'draw', category: 'taraf', market: 'Maç Sonucu X', pick: () => 'Beraberlik' },
        MS2: { key: 'away', category: 'taraf', market: 'Maç Sonucu 2', pick: (m) => `${m.awayTeam} Kazanır` },
        CS1X: { key: 'cs1X', category: 'guvenli', market: 'Çifte Şans 1-X', pick: (m) => `${m.homeTeam} Yenilmez` },
        CS12: { key: 'cs12', category: 'guvenli', market: 'Çifte Şans 1-2', pick: () => 'Beraberlik Olmaz (1-2)' },
        CSX2: { key: 'csX2', category: 'guvenli', market: 'Çifte Şans X-2', pick: (m) => `${m.awayTeam} Yenilmez` },
        '2.5UST': { key: 'over25', category: 'gol', market: '2.5 Gol Üst', pick: () => '2.5 ÜST' },
        '2.5ALT': { key: 'under25', category: 'gol', market: '2.5 Gol Alt', pick: () => '2.5 ALT' },
        KG_VAR: { key: 'bttsYes', category: 'gol', market: 'Karşılıklı Gol Var', pick: () => 'KG VAR' },
        KG_YOK: { key: 'bttsNo', category: 'gol', market: 'Karşılıklı Gol Yok', pick: () => 'KG YOK' },
        IY1: { key: 'firstHalfHome', category: 'ilkyari', market: '1. Yarı Sonucu 1', pick: (m) => `İY ${m.homeTeam} Kazanır` },
        IYX: { key: 'firstHalfDraw', category: 'ilkyari', market: '1. Yarı Sonucu X', pick: () => 'İY Beraberlik' },
        IY2: { key: 'firstHalfAway', category: 'ilkyari', market: '1. Yarı Sonucu 2', pick: (m) => `İY ${m.awayTeam} Kazanır` },
        IYCS1X: { key: 'firstHalfCs1X', category: 'ilkyari', market: '1. Yarı Çifte Şans 1-X', pick: (m) => `İY ${m.homeTeam} Yenilmez` },
        IYCS12: { key: 'firstHalfCs12', category: 'ilkyari', market: '1. Yarı Çifte Şans 1-2', pick: () => 'İY 1-2 (Beraberlik Yok)' },
        IYCSX2: { key: 'firstHalfCsX2', category: 'ilkyari', market: '1. Yarı Çifte Şans X-2', pick: (m) => `İY ${m.awayTeam} Yenilmez` },
        'IY1.5ALT': { key: 'firstHalfUnder15', category: 'ilkyari', market: '1. Yarı 1.5 Gol Alt', pick: () => 'İY 1.5 ALT' },
        'IY1.5UST': { key: 'firstHalfOver15', category: 'ilkyari', market: '1. Yarı 1.5 Gol Üst', pick: () => 'İY 1.5 ÜST' }
    };

    /** Nesine ana/sekme tablolarında gerçekten oynanabilen tüm marketler */
    const MAIN_TABLE_MARKETS = Object.keys(MARKET_META);

    /** Market kodu normalizasyonu (motorlardaki farklı kod adlarını tek forma indirger) */
    function normalizeMarketCode(code) {
        const c = String(code || '').toUpperCase().replace(/\s+/g, '');
        const map = {
            MS_1: 'MS1', MS_X: 'MSX', MS_2: 'MS2',
            DC_1X: 'CS1X', DC_12: 'CS12', DC_X2: 'CSX2',
            UNDER25: '2.5ALT', OVER25: '2.5UST', OVER_25: '2.5UST', UNDER_25: '2.5ALT',
            BTTS_Y: 'KG_VAR', BTTS_N: 'KG_YOK',
            OVER15: '1.5UST', OVER_15: '1.5UST', UNDER35: '3.5ALT',
            IY_1: 'IY1', IY_X: 'IYX', IY_2: 'IY2',
            IY_15_ALT: 'IY1.5ALT', IY15ALT: 'IY1.5ALT', HT_15_UNDER: 'IY1.5ALT',
            IY_15_UST: 'IY1.5UST', IY15UST: 'IY1.5UST', HT_15_OVER: 'IY1.5UST',
            IY_CS_1X: 'IYCS1X', IY_CS_12: 'IYCS12', IY_CS_X2: 'IYCSX2'
        };
        return map[c] || c;
    }

    /** Bir seçimi (maç modeli + oran + maç bilgisi + dış sinyaller) değerlendirir */
    function evaluatePick(model, code, offeredOdd, match = null, extraSignals = null) {
        const mc = normalizeMarketCode(code);
        if (!model || !model.probs[mc]) return null;
        const p = model.probs[mc];
        const odd = Number(offeredOdd);
        const validOdd = isFinite(odd) && odd > 1 ? odd : null;
        const fairOdd = +(1 / Math.max(0.01, p)).toFixed(2);
        const simProbPct = +(p * 100).toFixed(1);
        const impliedProb = validOdd ? 1 / validOdd : null;
        const impliedProbPct = impliedProb ? +(impliedProb * 100).toFixed(1) : null;
        const edge = impliedProb !== null ? p - impliedProb : null;
        const edgePct = edge !== null ? +(edge * 100).toFixed(1) : null;
        const ev = validOdd !== null ? p * validOdd - 1 : null;
        const evPct = ev !== null ? +(ev * 100).toFixed(1) : null;
        const mbs = Number(match?.odds?.marketMbs?.[mc] || match?.odds?.mbs || match?.mbs || 3);

        // Kalibre kalite & garanti skoru (0-99)
        let q = simProbPct * 0.85;
        if (model.fitQuality === 'full') q += 8;
        else if (model.fitQuality === '1x2_btts') q += 4;
        if (model.fitRmse <= 0.015) q += 4;
        else if (model.fitRmse > 0.04) q -= 6;
        if (edgePct !== null) {
            if (edgePct >= 2) q += Math.min(8, edgePct * 1.1);
            else if (edgePct >= -2.5) q += 3;
            else if (edgePct < -7) q -= 10;
        }

        // Beraberlik Koruması (Madde 4): Beraberlik ihtimali %22+ ise düz MS1/MS2 yerine ÇŞ/Gol/İY'yi öne çıkar
        let drawProtected = false;
        if ((mc === 'MS1' || mc === 'MS2') && model.probs.MSX >= 0.22 && p < 0.72) {
            q -= 6;
            drawProtected = true;
        }
        if (mc === 'MSX' || mc === 'IYX') q -= 12;

        // Tuzak Korumaları (Alt/Üst, KG, İlk Yarı)
        if (mc === 'KG_VAR' && (model.lh < 1.02 || model.la < 0.92)) q -= 14;
        if (mc === 'KG_YOK' && (Math.min(model.lh, model.la) > 0.88 || model.totalXg > 2.55)) q -= 12;
        if (mc === '2.5UST') {
            if (model.totalXg < 2.62) q -= 10;
            else if (model.totalXg >= 2.95) q += 4;
        }
        if (mc === '2.5ALT') {
            if (model.totalXg > 2.30) q -= 12;
            else if (model.totalXg <= 2.05) q += 4;
        }
        if (mc === 'IY1.5ALT') {
            if ((model.fhTotalXg || 1.12) > 1.15) q -= 12;
            else if ((model.fhTotalXg || 1.12) <= 0.98) q += 5;
        }
        if (mc === 'IY1.5UST') {
            if ((model.fhTotalXg || 1.12) < 1.32) q -= 14;
            else if ((model.fhTotalXg || 1.12) >= 1.48) q += 4;
        }

        // Keskin Oran / Gün İçi Düşen Oran, Kalibrasyon & Oyuncu/Sakatlık İstihbaratı Entegrasyonu
        const sig = extraSignals || {};
        const dropPct = typeof sig.dropPct === 'number' ? sig.dropPct : null;
        const sharpEdgePct = typeof sig.sharpEdgePct === 'number' ? sig.sharpEdgePct : null;
        const calibrationMult = typeof sig.calibrationMult === 'number' ? sig.calibrationMult : 1.0;
        const intelScoreDelta = typeof sig.intelScoreDelta === 'number' ? sig.intelScoreDelta : 0;
        const intelBlocked = Boolean(sig.intelBlocked);

        if (dropPct !== null) {
            if (dropPct >= 4.0) q += Math.min(6, dropPct * 0.7);
            else if (dropPct <= -6.0) q -= 12;
        }
        if (sharpEdgePct !== null) {
            if (sharpEdgePct >= 1.5) q += Math.min(7, sharpEdgePct * 1.1);
            else if (sharpEdgePct <= -6.0) q -= 8;
        }
        q += intelScoreDelta;

        const qualityScore = Math.max(10, Math.min(99, Math.round(q)));
        const safetyScore = Math.max(10, Math.min(99, Math.round(q * calibrationMult)));

        return {
            marketCode: mc,
            simProb: p,
            simProbPct,
            odd: validOdd,
            fairOdd,
            impliedProb,
            impliedProbPct,
            edge,
            edgePct,
            ev,
            evPct,
            mbs,
            qualityScore,
            safetyScore,
            drawProtected,
            dropPct,
            sharpEdgePct,
            calibrationMult,
            intelScoreDelta,
            intelBlocked
        };
    }

    /**
     * Kupon simülasyonu (2 devreli İY + MS ortak örnekleme).
     * legs: [{ model, marketCode, odd, id, mbs }]
     */
    function simulateCoupon(legs, opts) {
        opts = opts || {};
        const n = opts.n || 20000;
        const validLegs = (legs || []).filter(l => l && l.model && PICK_PREDICATES[normalizeMarketCode(l.marketCode)]);
        const seed = opts.seed || hashStr(validLegs.map(l => (l.id || '') + l.marketCode).join('|'));
        const rng = mulberry32(seed);
        const L = validLegs.length;
        const preds = validLegs.map(l => PICK_PREDICATES[normalizeMarketCode(l.marketCode)]);
        let allHit = 0;
        const dist = new Array(L + 1).fill(0);
        if (L > 0) {
            for (let s = 0; s < n; s++) {
                let hits = 0;
                for (let k = 0; k < L; k++) {
                    const sc = sampleTwoHalfScore(validLegs[k].model, rng);
                    if (preds[k](sc.h, sc.a, sc.h1, sc.a1)) hits++;
                }
                dist[hits]++;
                if (hits === L) allHit++;
            }
        }
        const totalOdd = (legs || []).reduce((acc, l) => acc * Number(l.odd || 1), 1);
        const analytic = L > 0 ? validLegs.reduce((acc, l) => {
            const e = evaluatePick(l.model, l.marketCode, l.odd);
            return acc * (e ? e.simProb : 0);
        }, 1) : 0;
        const minLegProb = L > 0
            ? Math.min(...validLegs.map(l => (evaluatePick(l.model, l.marketCode, l.odd) || { simProb: 0 }).simProb))
            : 0;
        const maxMbs = Math.max(1, ...(legs || []).map(l => Number(l.mbs || 3)));
        return {
            n,
            trials: n,
            allProb: analytic,
            mcAllProb: L > 0 ? allHit / n : 0,
            mcWinProbPct: L > 0 ? +((allHit / n) * 100).toFixed(1) : 0,
            analyticWinProbPct: +(analytic * 100).toFixed(1),
            fairTotalOdd: analytic > 1e-6 ? +(1 / analytic).toFixed(2) : 999,
            legDist: dist.map(x => (L > 0 ? x / n : 0)),
            legDistPct: dist.map(x => (L > 0 ? +((x / n) * 100).toFixed(1) : 0)),
            totalOdd: +totalOdd.toFixed(2),
            ev: analytic * totalOdd - 1,
            evPct: +((analytic * totalOdd - 1) * 100).toFixed(1),
            minLegProb,
            minLegProbPct: +(minLegProb * 100).toFixed(1),
            maxMbs
        };
    }

    /** Bir maç için açık olan tüm 18 market adayını (gerçek oranı olanları) listeler */
    function candidatesForMatch(match, model, signalProvider = null) {
        const out = [];
        if (!model) return out;
        const o = match.odds || {};
        MAIN_TABLE_MARKETS.forEach(code => {
            const meta = MARKET_META[code];
            const odd = num(o[meta.key]);
            if (!odd) return;
            const sig = typeof signalProvider === 'function' ? signalProvider(match, code, odd) : null;
            const ev = evaluatePick(model, code, odd, match, sig);
            if (!ev) return;
            out.push({
                match, marketCode: code, category: meta.category,
                marketTitle: meta.market, pickTitle: meta.pick(match),
                odd, simProb: ev.simProb, simProbPct: ev.simProbPct, fairOdd: ev.fairOdd,
                edge: ev.edge, edgePct: ev.edgePct, ev: ev.ev, evPct: ev.evPct,
                mbs: ev.mbs, qualityScore: ev.qualityScore, safetyScore: ev.safetyScore,
                drawProtected: ev.drawProtected, dropPct: ev.dropPct,
                sharpEdgePct: ev.sharpEdgePct, calibrationMult: ev.calibrationMult
            });
        });
        out.sort((a, b) => (b.safetyScore - a.safetyScore) || (b.simProbPct - a.simProbPct));
        return out;
    }

    /** Tek bir maç içinden (MS / ÇŞ / Alt-Üst / KG / İY arasından) en garanti marketi döndürür */
    function bestGuaranteePickForMatch(match, model, signalProvider = null, minOdd = 1.22, maxOdd = 1.95) {
        const all = candidatesForMatch(match, model, signalProvider)
            .filter(c => c.odd >= minOdd && c.odd <= maxOdd && (c.dropPct === null || c.dropPct > -6.0));
        return all.length > 0 ? all[0] : null;
    }

    const api = {
        buildModel, evaluatePick, simulateCoupon, runMatchMonteCarlo,
        candidatesForMatch, bestGuaranteePickForMatch, normalizeMarketCode,
        devig, scoreMatrix, marginals, mulberry32, hashStr,
        MAIN_TABLE_MARKETS, MARKET_META
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.SimulationEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
