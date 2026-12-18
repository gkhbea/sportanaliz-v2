/**
 * playerIntelService.js — SportAnaliz Pro
 * 4 Boyutlu Oyuncu & İstihbarat Katmanı:
 *  1. Nesine Canlı Oyuncu Bahislerinden (MTID 709 vb.) aktif kadro & yıldız oyuncu reytingi
 *  2. Maçkolik son 7 gün verisinden fiziksel dinlenme süresi, yorgunluk & fikstür sıkışıklığı
 *  3. ESPN kadro gol/asist liderleri & form dizisi
 *  4. Google News Spor RSS üzerinden canlı sakatlık, cezalı, rotasyon ve kriz taraması
 */
(function (root) {
    'use strict';

    const ESPN_LEAGUES = [
        'eng.1', 'esp.1', 'ita.1', 'ger.1', 'fra.1',
        'tur.1', 'ned.1', 'por.1',
        'uefa.champions', 'uefa.europa', 'uefa.europa.conf'
    ];

    const INJURY_RX = /sakat|sakatl[ıi]k|cezal[ıi]|kadroda yok|kadro d[ıi][sş][ıi]|eksik|forma giyemeyecek|[sş][uü]pheli|injur|ruled out|suspended|doubtful|absent|unavailable/i;
    const INJURY_COUNT_RX = /(\d+)\s*(?:oyuncu\s*)?(eksik|sakat|cezal[ıi]|oyuncu yok|missing|injured|out)/i;
    const CRISIS_ROTATION_RX = /rotasyon|yedek a[gğ][ıi]rl[ıi]kl[ıi]|istifa|kriz|boykot|rotation|sacked|crisis/i;
    const FULL_SQUAD_RX = /tam kadro|eksik yok|geri d[oö]nd[uü]|iyile[sş]ti|full squad|fit to play|returns to training/i;

    let fatigueMap = {};      // normalizedTeam -> { lastMatchTs, matches7d, formArr, teamName }
    let espnTeamMap = {};     // normalizedTeam -> { form, record, leaders: [{stat, name, value}], teamName }
    let newsByCode = {};      // iddaaCode -> { homeNews, awayNews, headlines, fetchedAt }

    function normalizeTeam(s) {
        return String(s || '')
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

    function tokensOf(s) {
        return normalizeTeam(s).split(' ').filter(w => w.length >= 3);
    }

    function teamSimilarity(a, b) {
        const na = normalizeTeam(a);
        const nb = normalizeTeam(b);
        if (!na || !nb) return 0;
        if (na === nb) return 1;
        if (na.includes(nb) || nb.includes(na)) return 0.85;
        const ta = new Set(tokensOf(a));
        const tb = new Set(tokensOf(b));
        if (ta.size === 0 || tb.size === 0) return 0;
        let hit = 0;
        ta.forEach(t => { if (tb.has(t)) hit++; });
        return hit / Math.max(ta.size, tb.size);
    }

    function lookupTeamEntry(mapObj, teamName) {
        if (!mapObj || !teamName) return null;
        const direct = mapObj[normalizeTeam(teamName)];
        if (direct) return direct;
        let best = null;
        let bestScore = 0;
        const keys = Object.keys(mapObj);
        for (let i = 0; i < keys.length; i++) {
            const sim = teamSimilarity(teamName, keys[i]);
            if (sim > bestScore && sim >= 0.72) {
                bestScore = sim;
                best = mapObj[keys[i]];
            }
        }
        return best;
    }

    function decodeXml(str) {
        return String(str || '')
            .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
            .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
            .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
            .replace(/<[^>]+>/g, '')
            .trim();
    }

    /** 1. Nesine Canlı Oyuncu Bahislerinden (MTID 709 vb.) aktif yıldız oyuncuları ve reytinglerini çıkarır */
    function extractNesinePlayerProps(match) {
        const markets = match?.rawData?.MA || match?.rawData?.Markets || match?.rawData?.event?.MA || [];
        if (!Array.isArray(markets) || markets.length === 0) return { stars: [], count: 0 };

        const goalScorerMkts = markets.filter(m => {
            if (!(m.MS === undefined || Number(m.MS) === 1) || !Array.isArray(m.OCA)) return false;
            // Skor (MTID 571 vb.) veya "Diğer" içeren skor/korner marketlerini oyuncu listesinden hariç tut
            const hasScoreLabel = m.OCA.some(o => /^\d+\s*[:\-]\s*\d+/.test(String(o.ON || '').trim()));
            if (hasScoreLabel) return false;
            return m.MTID === 709 || m.OCA.some(o => o.ON && /[A-Za-zÇĞİÖŞÜçğıöşü]{4,}/.test(o.ON) && !/^(di[gğ]er|other|ev sahibi|deplasman|beraberlik)/i.test(String(o.ON).trim()));
        });
        if (goalScorerMkts.length === 0) return { stars: [], count: 0 };

        // Öncelik golcü marketi (MTID 709), yoksa diğer oyuncu bahisleri
        goalScorerMkts.sort((a, b) => (a.MTID === 709 ? -1 : (b.MTID === 709 ? 1 : 0)));
        const playerMap = new Map();

        goalScorerMkts.slice(0, 2).forEach(mkt => {
            (mkt.OCA || []).forEach(o => {
                if (!o.ON) return;
                const rawOn = String(o.ON).trim();
                if (/^\d+\s*[:\-]\s*\d+/.test(rawOn) || /^(di[gğ]er|other|yok|hay[ıi]r|evet)/i.test(rawOn)) return;
                const cleanName = rawOn.replace(/\s+\d+\+.*$/, '').replace(/\s+\(.*\)$/, '').trim();
                const odd = parseFloat(o.O || 0);
                if (!cleanName || cleanName.length < 4 || !/[A-Za-zÇĞİÖŞÜçğıöşü]{3,}/.test(cleanName) || !isFinite(odd) || odd <= 1.02) return;
                const estRating = +Math.min(8.85, Math.max(7.25, 8.75 - Math.log(Math.max(1.3, odd)) * 0.65)).toFixed(2);
                const prev = playerMap.get(cleanName);
                if (!prev || odd < prev.odd) {
                    playerMap.set(cleanName, { name: cleanName, odd, rating: estRating, mtid: mkt.MTID });
                }
            });
        });

        const stars = Array.from(playerMap.values()).sort((a, b) => a.odd - b.odd);
        return { stars: stars.slice(0, 6), count: stars.length };
    }

    /** 2. Son 7 günün Maçkolik bitmiş maçlarından fiziksel dinlenme süresi ve fikstür sıkışıklığını çıkarır */
    async function syncRecentFixturesForFatigue(cacheDir) {
        const isNode = typeof window === 'undefined' && typeof require === 'function';
        if (!isNode) return fatigueMap;

        const fs = require('fs');
        const path = require('path');
        const fetchFn = (typeof globalThis.fetch === 'function') ? globalThis.fetch : require('node-fetch');
        const cacheFile = cacheDir ? path.join(cacheDir, 'recent_fixtures_7d.json') : null;

        if (cacheFile && fs.existsSync(cacheFile)) {
            try {
                const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
                const ageMs = Date.now() - new Date(cached.fetchedAt || 0).getTime();
                if (ageMs < 6 * 60 * 60 * 1000 && cached.teams && Object.keys(cached.teams).length > 50) {
                    fatigueMap = cached.teams;
                    return fatigueMap;
                }
            } catch (e) {}
        }

        const now = new Date();
        const dayTasks = [];
        for (let offset = 1; offset <= 7; offset++) {
            const dt = new Date(now.getTime() - offset * 86400000);
            const dStr = String(dt.getDate()).padStart(2, '0');
            const mStr = String(dt.getMonth() + 1).padStart(2, '0');
            const yStr = dt.getFullYear();
            const dateParam = `${dStr}/${mStr}/${yStr}`;
            const dayNoonTs = new Date(yStr, dt.getMonth(), dt.getDate(), 18, 0, 0).getTime();

            dayTasks.push((async () => {
                try {
                    const res = await fetchFn(`https://vd.mackolik.com/livedata?date=${dateParam}`, {
                        headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://arsiv.mackolik.com/' },
                        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined
                    });
                    if (!res.ok) return [];
                    const json = await res.json();
                    const list = json.m || [];
                    const out = [];
                    list.forEach(item => {
                        const home = item[2], away = item[4];
                        if (!home || !away) return;
                        const sportId = item[36] ? item[36][11] : 1;
                        if (sportId && sportId !== 1) return;
                        const stCode = item[5];
                        const stTxt = String(item[6] || '');
                        const hs = parseInt(item[12], 10);
                        const as = parseInt(item[13], 10);
                        const played = (stCode === 4 || stCode === 13 || stTxt.includes('MS')) && !isNaN(hs) && !isNaN(as);
                        if (!played) return;

                        let matchTs = dayNoonTs;
                        const timeStr = String(item[1] || '');
                        if (timeStr.includes(':')) {
                            const tp = timeStr.split(':');
                            const hh = parseInt(tp[0], 10), mm = parseInt(tp[1], 10);
                            if (!isNaN(hh) && !isNaN(mm)) {
                                matchTs = new Date(yStr, dt.getMonth(), dt.getDate(), hh, mm, 0).getTime();
                            }
                        }
                        out.push({ home, away, hs, as, matchTs });
                    });
                    return out;
                } catch (e) {
                    return [];
                }
            })());
        }

        const results = await Promise.allSettled(dayTasks);
        const teamsAcc = {};
        const recordGame = (teamName, resChar, matchTs) => {
            const key = normalizeTeam(teamName);
            if (!key) return;
            if (!teamsAcc[key]) teamsAcc[key] = { teamName, lastMatchTs: 0, matches7d: 0, formArr: [] };
            teamsAcc[key].matches7d++;
            if (matchTs > teamsAcc[key].lastMatchTs) teamsAcc[key].lastMatchTs = matchTs;
            teamsAcc[key].formArr.push({ ts: matchTs, res: resChar });
        };

        results.forEach(r => {
            if (r.status !== 'fulfilled' || !Array.isArray(r.value)) return;
            r.value.forEach(g => {
                const hRes = g.hs > g.as ? 'W' : (g.hs === g.as ? 'D' : 'L');
                const aRes = g.as > g.hs ? 'W' : (g.as === g.hs ? 'D' : 'L');
                recordGame(g.home, hRes, g.matchTs);
                recordGame(g.away, aRes, g.matchTs);
            });
        });

        Object.keys(teamsAcc).forEach(k => {
            teamsAcc[k].formArr.sort((a, b) => a.ts - b.ts);
            teamsAcc[k].form = teamsAcc[k].formArr.map(x => x.res).join('');
            delete teamsAcc[k].formArr;
        });

        if (Object.keys(teamsAcc).length > 0) {
            fatigueMap = teamsAcc;
            if (cacheFile) {
                try {
                    fs.writeFileSync(cacheFile, JSON.stringify({
                        fetchedAt: new Date().toISOString(),
                        teams: fatigueMap
                    }, null, 2), 'utf8');
                } catch (e) {}
            }
        } else if (cacheFile && fs.existsSync(cacheFile)) {
            try {
                const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
                if (cached && cached.teams) fatigueMap = cached.teams;
            } catch (e) {}
        }

        return fatigueMap;
    }

    /** 3. ESPN scoreboard üzerinden takım form dizisi, puan sıralaması ve gol/asist liderlerini çeker */
    async function fetchEspnTeamIntel(cacheDir) {
        const isNode = typeof window === 'undefined' && typeof require === 'function';
        if (!isNode) return espnTeamMap;

        const fs = require('fs');
        const path = require('path');
        const fetchFn = (typeof globalThis.fetch === 'function') ? globalThis.fetch : require('node-fetch');
        const cacheFile = cacheDir ? path.join(cacheDir, 'espn_team_intel_today.json') : null;

        if (cacheFile && fs.existsSync(cacheFile)) {
            try {
                const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
                const ageMs = Date.now() - new Date(cached.fetchedAt || 0).getTime();
                if (ageMs < 30 * 60 * 1000 && cached.teams && Object.keys(cached.teams).length > 10) {
                    espnTeamMap = cached.teams;
                    return espnTeamMap;
                }
            } catch (e) {}
        }

        const collected = {};
        const tasks = ESPN_LEAGUES.map(async (lg) => {
            try {
                const res = await fetchFn(`https://site.api.espn.com/apis/site/v2/sports/soccer/${lg}/scoreboard`, {
                    headers: { 'User-Agent': 'Mozilla/5.0' },
                    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined
                });
                if (!res.ok) return;
                const data = await res.json();
                (data?.events || []).forEach(ev => {
                    const comp = ev?.competitions?.[0];
                    if (!comp) return;
                    (comp.competitors || []).forEach(c => {
                        const teamName = c?.team?.displayName || c?.team?.shortDisplayName || '';
                        const key = normalizeTeam(teamName);
                        if (!key) return;
                        const leaders = [];
                        (c.leaders || []).slice(0, 2).forEach(ld => {
                            const ath = ld?.leaders?.[0];
                            if (ath && ath.athlete) {
                                leaders.push({
                                    stat: ld.shortDisplayName || ld.displayName || ld.name || 'Gol',
                                    name: ath.athlete.shortName || ath.athlete.displayName || '',
                                    value: ath.displayValue || String(ath.value || '')
                                });
                            }
                        });
                        collected[key] = {
                            teamName,
                            form: c.form || '',
                            record: c.records?.[0]?.summary || '',
                            leaders
                        };
                    });
                });
            } catch (e) {}
        });

        await Promise.allSettled(tasks);

        if (Object.keys(collected).length > 0) {
            espnTeamMap = collected;
            if (cacheFile) {
                try {
                    fs.writeFileSync(cacheFile, JSON.stringify({
                        fetchedAt: new Date().toISOString(),
                        teams: espnTeamMap
                    }, null, 2), 'utf8');
                } catch (e) {}
            }
        }
        return espnTeamMap;
    }

    function computeTeamFatigue(teamName, kickoffMs) {
        const entry = lookupTeamEntry(fatigueMap, teamName);
        if (!entry || !entry.lastMatchTs) {
            return { restDays: null, matches7d: 0, fatigueLevel: 'UNKNOWN', label: '', bonus: 0, rotationRisk: false, recentForm: '' };
        }
        const diffDays = (kickoffMs - entry.lastMatchTs) / 86400000;
        if (diffDays < 0 || diffDays > 25) {
            return { restDays: null, matches7d: entry.matches7d || 0, fatigueLevel: 'UNKNOWN', label: '', bonus: 0, rotationRisk: false, recentForm: entry.form || '' };
        }
        const restDays = +diffDays.toFixed(1);
        const m7 = entry.matches7d || 1;
        const rotationRisk = m7 >= 3;
        let fatigueLevel = 'OPTIMAL';
        let label = `🟢 Dinç (${restDays}g dinlenme)`;
        let bonus = 2;
        if (restDays < 3.3) {
            fatigueLevel = 'HIGH';
            label = `🔴 Yorgun (${restDays}g dinlenme${rotationRisk ? ', 7g/' + m7 + ' maç' : ''})`;
            bonus = rotationRisk ? -6 : -5;
        } else if (restDays <= 4.2) {
            fatigueLevel = 'MODERATE';
            label = `🟡 Yoğun (${restDays}g dinlenme)`;
            bonus = rotationRisk ? -3 : -2;
        }
        return { restDays, matches7d: m7, fatigueLevel, label, bonus, rotationRisk, recentForm: entry.form || '' };
    }

    function parseHeadlinesForMatch(titles, homeTeam, awayTeam) {
        const hTokens = tokensOf(homeTeam);
        const aTokens = tokensOf(awayTeam);
        const initSide = () => ({ injuryCount: 0, injurySeverity: 0, crisisOrRotation: false, positiveBoost: false, snippets: [] });
        const homeNews = initSide();
        const awayNews = initSide();
        const validHeadlines = [];

        (titles || []).forEach(rawTitle => {
            const title = decodeXml(rawTitle);
            if (!title || title.length < 12 || /^google (haberler|news)$/i.test(title)) return;
            // TV kanalı / başlama saati SEO şablon başlıklarını sahte sakatlık uyarısı sayma
            if (/ba[sş]lama saati|tv kanal[ıi]|saat ka[cç]ta|hangi kanalda|nereden izlenir|[sş]ifresiz/i.test(title)) return;
            const low = title.toLowerCase();
            const isRelevantToMatch = hTokens.some(t => low.includes(t)) || aTokens.some(t => low.includes(t));
            if (!isRelevantToMatch) return;

            validHeadlines.push(title);

            const hasInj = INJURY_RX.test(title);
            const hasCris = CRISIS_ROTATION_RX.test(title);
            const hasPos = FULL_SQUAD_RX.test(title);
            const cntMatch = title.match(INJURY_COUNT_RX);
            const explicitCnt = cntMatch ? Math.min(6, parseInt(cntMatch[1], 10) || 1) : 0;

            if (!hasInj && !hasCris && !hasPos && !explicitCnt) return;

            const mentionsHome = hTokens.some(t => low.includes(t));
            const mentionsAway = aTokens.some(t => low.includes(t));
            const targets = [];
            if (mentionsHome && !mentionsAway) targets.push(homeNews);
            else if (mentionsAway && !mentionsHome) targets.push(awayNews);
            else {
                // İki takımdan hangisi cümlede özne olarak yakın geçiyorsa veya genel maç başlığıysa
                if (mentionsHome) targets.push(homeNews);
                if (mentionsAway) targets.push(awayNews);
            }

            targets.forEach(side => {
                if (hasInj || explicitCnt > 0) {
                    const addCnt = Math.max(1, explicitCnt);
                    side.injuryCount += addCnt;
                    side.injurySeverity = Math.min(3, Math.max(side.injurySeverity, addCnt >= 3 ? 3 : (addCnt === 2 ? 2 : 1)));
                }
                if (hasCris) side.crisisOrRotation = true;
                if (hasPos) side.positiveBoost = true;
                if (side.snippets.length < 2) side.snippets.push(title.slice(0, 95));
            });
        });

        return { homeNews, awayNews, headlines: validHeadlines.slice(0, 4), fetchedAt: new Date().toISOString() };
    }

    /** 4. Aday maçlar için Google News Spor RSS üzerinden canlı sakatlık, cezalı ve kadro haberlerini çeker */
    async function fetchNewsAndInjuriesForCandidates(candidateMatches, cacheDir) {
        const isNode = typeof window === 'undefined' && typeof require === 'function';
        if (!isNode || !Array.isArray(candidateMatches) || candidateMatches.length === 0) return newsByCode;

        const fs = require('fs');
        const path = require('path');
        const fetchFn = (typeof globalThis.fetch === 'function') ? globalThis.fetch : require('node-fetch');
        const cacheFile = cacheDir ? path.join(cacheDir, 'match_player_intel_today.json') : null;

        if (cacheFile && fs.existsSync(cacheFile)) {
            try {
                const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
                if (cached && cached.newsByCode) newsByCode = cached.newsByCode;
            } catch (e) {}
        }

        const nowMs = Date.now();
        const TTL_MS = 45 * 60 * 1000;
        const queue = candidateMatches.slice(0, 28).filter(m => {
            const code = String(m.iddaaCode || m.code || '');
            const prev = newsByCode[code];
            if (!code) return false;
            if (prev && prev.fetchedAt && (nowMs - new Date(prev.fetchedAt).getTime()) < TTL_MS) return false;
            return true;
        });

        if (queue.length === 0) return newsByCode;

        const CONCURRENCY = 6;
        let idx = 0;

        const worker = async () => {
            while (idx < queue.length) {
                const m = queue[idx++];
                const code = String(m.iddaaCode || m.code || '');
                try {
                    const q = encodeURIComponent(`${m.homeTeam} ${m.awayTeam} sakat OR eksik OR cezalı OR kadro OR injury`);
                    const url = `https://news.google.com/rss/search?q=${q}&hl=tr&gl=TR&ceid=TR:tr`;
                    const res = await fetchFn(url, {
                        headers: { 'User-Agent': 'Mozilla/5.0' },
                        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(3500) : undefined
                    });
                    if (!res.ok) continue;
                    const xml = await res.text();
                    const titles = Array.from(xml.matchAll(/<title>([\s\S]*?)<\/title>/g)).slice(1, 10).map(x => x[1]);
                    newsByCode[code] = parseHeadlinesForMatch(titles, m.homeTeam, m.awayTeam);
                } catch (e) {}
            }
        };

        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker()));
        return newsByCode;
    }

    /** Tek bir maç için birleşik Oyuncu Reytingi + Fiziksel Durum + Sakatlık & Haber nesnesi üretir */
    function buildMatchIntelObject(match) {
        const code = String(match?.iddaaCode || match?.code || '');
        const kickoffMs = match?.matchDate ? new Date(match.matchDate).getTime() : (Date.now() + 3600000);
        const safeKickoff = isNaN(kickoffMs) ? (Date.now() + 3600000) : kickoffMs;

        const props = extractNesinePlayerProps(match);
        const homeFatigue = computeTeamFatigue(match?.homeTeam, safeKickoff);
        const awayFatigue = computeTeamFatigue(match?.awayTeam, safeKickoff);
        const homeEspn = lookupTeamEntry(espnTeamMap, match?.homeTeam);
        const awayEspn = lookupTeamEntry(espnTeamMap, match?.awayTeam);
        const news = (code && newsByCode[code]) || match?.playerIntel?.news || {
            homeNews: { injuryCount: 0, injurySeverity: 0, crisisOrRotation: false, positiveBoost: false, snippets: [] },
            awayNews: { injuryCount: 0, injurySeverity: 0, crisisOrRotation: false, positiveBoost: false, snippets: [] },
            headlines: []
        };

        const formatNewsSide = (team, nSide) => {
            const parts = [];
            if (nSide.injuryCount > 0) parts.push(`${team}: ${nSide.injuryCount} eksik/sakat`);
            if (nSide.crisisOrRotation) parts.push(`${team}: rotasyon/kriz`);
            if (nSide.positiveBoost && nSide.injuryCount === 0) parts.push(`${team}: tam kadro`);
            return parts.join(', ');
        };

        const newsParts = [
            formatNewsSide(match?.homeTeam || 'Ev', news.homeNews),
            formatNewsSide(match?.awayTeam || 'Dep', news.awayNews)
        ].filter(Boolean);

        const newsSummaryText = newsParts.length > 0
            ? newsParts.join(' | ') + (news.headlines?.[0] ? ` (${news.headlines[0].slice(0, 75)})` : '')
            : (news.headlines?.[0] ? `Haber: ${news.headlines[0].slice(0, 85)}` : '');

        const physParts = [];
        if (homeFatigue.label) physParts.push(`Ev ${homeFatigue.label}`);
        if (awayFatigue.label) physParts.push(`Dep ${awayFatigue.label}`);

        const topStars = [];
        if (homeEspn?.leaders?.[0]) topStars.push(`${homeEspn.leaders[0].name} (${homeEspn.leaders[0].value} ${homeEspn.leaders[0].stat})`);
        if (awayEspn?.leaders?.[0]) topStars.push(`${awayEspn.leaders[0].name} (${awayEspn.leaders[0].value} ${awayEspn.leaders[0].stat})`);
        if (topStars.length === 0 && props.stars.length > 0) {
            props.stars.slice(0, 2).forEach(st => topStars.push(`${st.name} (${st.rating})`));
        }

        const intel = {
            props,
            homeFatigue,
            awayFatigue,
            homeEspn,
            awayEspn,
            news,
            physText: physParts.join(' · '),
            starsText: topStars.join(' | '),
            newsSummaryText
        };
        if (match) match.playerIntel = intel;
        return intel;
    }

    function getMatchIntel(match) {
        if (!match) return null;
        if (match.playerIntel) return match.playerIntel;
        return buildMatchIntelObject(match);
    }

    /** Tüm katmanları çalıştırıp maçları zenginleştirir ve diske yazar */
    async function enrichMatchesWithIntel(matches, cacheDir, candidateFilterFn = null) {
        if (!Array.isArray(matches) || matches.length === 0) return {};

        await Promise.allSettled([
            syncRecentFixturesForFatigue(cacheDir),
            fetchEspnTeamIntel(cacheDir)
        ]);

        // Haber taraması için makul oranlı en güçlü aday maçları seç (maks. 28 maç)
        const candidates = matches.filter(m => {
            if (!m || !m.odds || !m.odds.home || !m.odds.away) return false;
            if (typeof candidateFilterFn === 'function' && !candidateFilterFn(m)) return false;
            const minO = Math.min(m.odds.home || 9, m.odds.away || 9, m.odds.over25 || 9, m.odds.under25 || 9, m.odds.bttsNo || 9, m.odds.bttsYes || 9);
            const mbs = Number(m.mbs || m.odds.mbs || 4);
            return mbs <= 3 && minO <= 1.55;
        }).slice(0, 28);

        await fetchNewsAndInjuriesForCandidates(candidates, cacheDir);

        const byCode = {};
        matches.forEach(m => {
            const intel = buildMatchIntelObject(m);
            const code = String(m.iddaaCode || m.code || '');
            if (code) byCode[code] = intel;
        });

        const isNode = typeof window === 'undefined' && typeof require === 'function';
        if (isNode && cacheDir) {
            const fs = require('fs');
            const path = require('path');
            try {
                fs.writeFileSync(path.join(cacheDir, 'match_player_intel_today.json'), JSON.stringify({
                    updatedAt: new Date().toISOString(),
                    fatigueTeams: Object.keys(fatigueMap).length,
                    espnTeams: Object.keys(espnTeamMap).length,
                    newsAnalyzedCount: Object.keys(newsByCode).length,
                    newsByCode,
                    byCode
                }, null, 2), 'utf8');
            } catch (e) {}
        }

        return byCode;
    }

    /** Tarayıcı veya server önbelleğinden istihbarat yükler */
    function hydrateFromCachePayload(payload) {
        if (!payload || typeof payload !== 'object') return;
        if (payload.newsByCode) newsByCode = payload.newsByCode;
    }

    /**
     * Bir bahis marketi için Oyuncu Reytingi + Fiziksel Kondisyon + Sakatlık + Haber uyum değerlendirmesi.
     * Döndürür: { intelScoreDelta, intelBlocked, blockReason, badges }
     */
    function evaluateMarketAdjustment(match, marketCode, intel = null, squad = null, sharpSignal = null) {
        const mc = String(marketCode || '').toUpperCase();
        const mi = intel || getMatchIntel(match);
        if (!mi) return { intelScoreDelta: 0, intelBlocked: false, blockReason: '', badges: [] };

        const hFat = mi.homeFatigue || {};
        const aFat = mi.awayFatigue || {};
        const hNews = mi.news?.homeNews || {};
        const aNews = mi.news?.awayNews || {};
        const dropPct = sharpSignal && typeof sharpSignal.dropPct === 'number' ? sharpSignal.dropPct : null;

        let delta = 0;
        let blocked = false;
        let blockReason = '';
        const badges = [];

        const isHomeSide = ['MS1', 'CS1X', 'IY1', 'IYCS1X', 'HMS1'].includes(mc);
        const isAwaySide = ['MS2', 'CSX2', 'IY2', 'IYCSX2', 'HMS2'].includes(mc);
        const isFlatSide = ['MS1', 'MS2', 'IY1', 'IY2'].includes(mc);
        const isUnder = ['2.5ALT', 'IY1.5ALT', 'KG_YOK'].includes(mc);
        const isOver = ['2.5UST', 'IY1.5UST', 'KG_VAR'].includes(mc);

        // Oyuncu İlk 11 reyting farkı katkısı
        if (squad && squad.duels) {
            const diff = squad.duels.overallDiff || 0;
            if (isHomeSide && diff >= 0.25) delta += 2.5;
            else if (isHomeSide && diff <= -0.20) delta -= 4;
            if (isAwaySide && diff <= -0.25) delta += 2.5;
            else if (isAwaySide && diff >= 0.20) delta -= 4;
        }

        // Seçilen tarafa özel fiziksel yorgunluk + sakatlık/kriz denetimi
        const sideFat = isHomeSide ? hFat : (isAwaySide ? aFat : null);
        const oppFat = isHomeSide ? aFat : (isAwaySide ? hFat : null);
        const sideNews = isHomeSide ? hNews : (isAwaySide ? aNews : null);
        const oppNews = isHomeSide ? aNews : (isAwaySide ? hNews : null);

        if (sideFat && sideNews) {
            delta += (sideFat.bonus || 0);
            if (oppFat && oppFat.fatigueLevel === 'HIGH') delta += 2; // Rakip yorgunsa avantaj

            if (sideNews.injurySeverity >= 1) {
                delta -= sideNews.injurySeverity * 3;
                badges.push(`🏥 ${sideNews.injuryCount} Eksik`);
            }
            if (sideNews.crisisOrRotation) {
                delta -= 5;
                badges.push('⚠️ Rotasyon/Kriz');
            }
            if (sideNews.positiveBoost && !sideNews.injuryCount) {
                delta += 2;
            }
            if (oppNews && oppNews.injurySeverity >= 2) {
                delta += 2.5;
            }

            // Kritik Engel Kuralı: Yüksek sakatlık + (kriz/rotasyon VEYA yüksek yorgunluk VEYA oran yükselmesi) varsa düz tarafı blokla
            if (isFlatSide && sideNews.injurySeverity >= 2 && (sideNews.crisisOrRotation || sideFat.fatigueLevel === 'HIGH' || (dropPct !== null && dropPct <= -4))) {
                blocked = true;
                blockReason = `Ciddi sakatlık/rotasyon ve kondisyon riski`;
            }
            if (isFlatSide && sideFat.fatigueLevel === 'HIGH' && sideFat.rotationRisk && sideNews.injurySeverity >= 1) {
                blocked = true;
                blockReason = `Yorgun fikstür + eksik riski`;
            }
        }

        // Gol Alt/Üst & KG uyum değerlendirmesi
        if (isUnder) {
            const totalInj = (hNews.injurySeverity || 0) + (aNews.injurySeverity || 0);
            const bothTired = hFat.fatigueLevel === 'HIGH' && aFat.fatigueLevel === 'HIGH';
            if (totalInj >= 2 || bothTired) {
                delta += 3.5;
                badges.push('🛡️ Eksik/Yorgun Alt Uyumu');
            }
        } else if (isOver) {
            const hasStrongStars = (mi.props?.count >= 4) || (mi.homeEspn?.leaders?.length > 0 && mi.awayEspn?.leaders?.length > 0);
            const bothFresh = hFat.fatigueLevel !== 'HIGH' && aFat.fatigueLevel !== 'HIGH';
            if (hasStrongStars && bothFresh && !(hNews.injurySeverity >= 2 || aNews.injurySeverity >= 2)) {
                delta += 3;
            }
            if ((hNews.injurySeverity >= 2 && aNews.injurySeverity >= 2) || (hFat.fatigueLevel === 'HIGH' && aFat.fatigueLevel === 'HIGH')) {
                delta -= 5;
            }
        }

        if (hFat.label && (isHomeSide || isOver || isUnder)) badges.push(hFat.label.split(' (')[0]);
        if (aFat.label && (isAwaySide || isOver || isUnder)) badges.push(aFat.label.split(' (')[0]);

        return {
            intelScoreDelta: +Math.max(-16, Math.min(8, delta)).toFixed(1),
            intelBlocked: blocked,
            blockReason,
            badges: Array.from(new Set(badges)).slice(0, 3)
        };
    }

    const api = {
        extractNesinePlayerProps,
        syncRecentFixturesForFatigue,
        fetchEspnTeamIntel,
        fetchNewsAndInjuriesForCandidates,
        buildMatchIntelObject,
        getMatchIntel,
        enrichMatchesWithIntel,
        hydrateFromCachePayload,
        evaluateMarketAdjustment
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.PlayerIntelService = api;
})(typeof window !== 'undefined' ? window : globalThis);
