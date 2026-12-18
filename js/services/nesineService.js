/**
 * nesineService.js — Nesine.com Gerçek Veri Servisi
 * Nesine CDN bülten API'sini parse eder.
 */
const NesineService = {
    get BASE_URL() {
        if (typeof window !== 'undefined') {
            const custom = window.ENV_API_URL || (typeof Helpers !== 'undefined' && Helpers.storage ? Helpers.storage.get('sa_api_base_url') : null);
            if (custom) return `${custom.replace(/\/$/, '')}/api/proxy/nesine`;
            if (window.location.protocol === 'file:' || (window.location.port && window.location.port !== '3001') || window.location.hostname.includes('github.io')) {
                return 'http://localhost:3001/api/proxy/nesine';
            }
        }
        return '/api/proxy/nesine';
    },

    /**
     * Spor tipine göre Nesine kod eşleşmesi
     */
    SPORT_TYPE_MAP: {
        football: 1,
        basketball: 2,
        tennis: 5
    },

    /**
     * Bülten verisi çek
     */
    async getBulletin(sportType = 'football') {
        try {
            // Nesine'de tek endpoint tüm bülteni döndürür
            const response = await fetch(`${this.BASE_URL}/bulten`);
            if (response.ok) {
                const data = await response.json();
                const events = this.parseEvents(data, sportType);
                if (events && events.length > 0) return events;
            }
        } catch (err) {
            console.warn('Nesine canlı proxy uyarısı:', err.message);
        }

        try {
            // Alternatif endpoint dene
            const altResponse = await fetch(`${this.BASE_URL}/events/1`);
            if (altResponse.ok) {
                const altData = await altResponse.json();
                const altEvents = this.parseEvents(altData, sportType);
                if (altEvents && altEvents.length > 0) return altEvents;
            }
        } catch (e) {}

        // Statik & Çevrimdışı Güvenlik Ağı: data_cache içindeki bugünün resmi bültenini yükle
        const now = new Date();
        const localTodayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        const todayIso = now.toISOString().slice(0, 10);
        const staticFallbacks = [
            `./data_cache/nesine_bulten_today_${localTodayIso}.json`,
            `data_cache/nesine_bulten_today_${localTodayIso}.json`,
            `./data_cache/nesine_bulten_today_${todayIso}.json`,
            `data_cache/nesine_bulten_today_${todayIso}.json`,
            './data_cache/nesine_bulten_today.json',
            'data_cache/nesine_bulten_today.json',
            './data_cache/default_bulten.json',
            'data_cache/default_bulten.json',
            './data_cache/nesine_bulten_today_2026-10-17.json',
            'data_cache/nesine_bulten_today_2026-10-17.json'
        ];
        for (const url of staticFallbacks) {
            try {
                const fbRes = await fetch(url);
                if (fbRes.ok) {
                    const fbData = await fbRes.json();
                    const fbEvents = this.parseEvents(fbData, sportType);
                    if (fbEvents && fbEvents.length > 0) {
                        console.log(`✅ [GÜVENLİK AĞI] Nesine bülteni yerel önbellekten başarıyla yüklendi: ${url} (${fbEvents.length} maç)`);
                        return fbEvents;
                    }
                }
            } catch (e) {}
        }

        return [];
    },

    /**
     * Ham veriyi normalize et
     */
    parseEvents(rawData, sportType) {
        if (!rawData) return [];
        const events = [];

        try {
            // Nesine bülten yapısı: rawData.sg.EA ve rawData.sg.LA
            const rawEvents = rawData?.sg?.EA || rawData?.EA || rawData?.d?.Events || rawData?.Events || [];
            
            // Lig lookup tablosu oluştur (LID -> Lig Adı)
            const leagueMap = new Map();
            const rawLeagues = rawData?.sg?.LA || rawData?.LA || [];
            if (Array.isArray(rawLeagues)) {
                rawLeagues.forEach(l => {
                    const id = l.LID || l.ID || l.C;
                    const name = l.N || l.Name || l.LN;
                    if (id && name) leagueMap.set(id, name);
                });
            }

            // Nesine Yorumcu / Editör eşleşmesi
            const editorDetailsMap = new Map();
            const rawEditorDetails = rawData?.nsn?.editorDetails || [];
            if (Array.isArray(rawEditorDetails)) {
                rawEditorDetails.forEach(ed => {
                    if (ed.id) editorDetailsMap.set(String(ed.id), ed);
                });
            }

            // Editör tercihlerini maç koduna göre grupla
            const editorChoicesByMatch = new Map();
            const rawEditorChoices = rawData?.nsn?.editorChoices || [];
            if (Array.isArray(rawEditorChoices)) {
                rawEditorChoices.forEach(choice => {
                    const code = String(choice.code || choice.nevId);
                    if (!editorChoicesByMatch.has(code)) editorChoicesByMatch.set(code, []);
                    const editorInfo = editorDetailsMap.get(String(choice.id));
                    editorChoicesByMatch.get(code).push({
                        id: choice.id,
                        name: choice.name || editorInfo?.name || 'Nesine Yorumcusu',
                        marketName: choice.marketName || 'Maç Bahsi',
                        outcomeName: choice.outcomeName || 'Tercih',
                        odd: parseFloat(choice.odd) || null,
                        avatar: editorInfo?.image || null
                    });
                });
            }

            const targetTypeCode = this.SPORT_TYPE_MAP[sportType] || 1;

            if (Array.isArray(rawEvents)) {
                rawEvents.forEach(event => {
                    // Sadece resmi İddaa kodu ve takımları olan gerçek bülten maçlarını al
                    if (!event.HN || !event.AN || !event.C) return;

                    // Spor tipine göre filtrele
                    if (sportType && sportType !== 'all') {
                        if (event.TYPE !== targetTypeCode) return;
                    }

                    const matchCode = String(event.C);
                    const matchChoices = editorChoicesByMatch.get(matchCode) || [];

                    const parsed = this.parseEvent(event, sportType, leagueMap, matchChoices);
                    if (parsed && (parsed.odds?.home || parsed.odds?.over25 || parsed.odds?.under25)) {
                        events.push(parsed);
                    }
                });
            }
        } catch (err) {
            console.warn('Nesine parse hatası:', err.message);
        }

        return events;
    },

    /**
     * Tek event'i normalize et
     */
    parseEvent(event, sportType, leagueMap = new Map(), editorChoices = []) {
        if (!event || !event.C) return null;

        try {
            // Lig adı: leagueMap'ten veya event alanlarından
            let leagueName = leagueMap.get(event.LC) || event.LN || event.LeagueName || event.League || '';
            if (!leagueName && event.LC) {
                leagueName = `Lig ${event.LC}`;
            }

            // Tarih ve saat
            let matchDate = null;
            if (event.ESD) {
                matchDate = new Date(event.ESD).toISOString();
            } else if (event.ED) {
                matchDate = new Date(event.ED).toISOString();
            } else if (event.D) {
                // "09.09.2026" formatı
                const parts = event.D.split('.');
                if (parts.length === 3) {
                    const timePart = event.T ? event.T : '00:00';
                    matchDate = `${parts[2]}-${parts[1]}-${parts[0]}T${timePart}:00`;
                }
            }

            const odds = this.parseOdds(event, sportType);
            const openMbsVals = Object.values(odds.marketMbs || {}).map(Number).filter(n => n >= 1 && n <= 4);
            const mbs = Number(event.EMBS) || (openMbsVals.length ? Math.max(...openMbsVals) : 4);

            return {
                id: 'nesine_' + event.C,
                iddaaCode: String(event.C),
                code: String(event.C),
                source: 'nesine',
                sportType,
                homeTeam: event.HN || event.HomeTeam || '—',
                awayTeam: event.AN || event.AwayTeam || '—',
                league: leagueName,
                matchDate: matchDate,
                dateStr: event.D || '',
                timeStr: event.T || '',
                dayStr: event.DAY || '',
                mbs,
                odds: odds,
                editorChoices: editorChoices,
                hasHtFtMarket: !!(odds.htft && Object.keys(odds.htft).length >= 9),
                hasBttsMarket: !!(odds.bttsYes && odds.bttsNo),
                hasHandicapMarket: !!(odds.hndLines && odds.hndLines.length > 0),
                rawData: {
                    eventCode: event.C,
                    eventVersion: event.EV,
                    type: event.TYPE,
                    MA: event.MA || [],
                    event: event
                }
            };
        } catch (e) {
            console.warn('Maç parse hatası:', e);
            return null;
        }
    },

    /**
     * Oranları parse et (Nesine market yapısı)
     */
    parseOdds(event, sportType) {
        const rawEventMbs = Number(event.EMBS) || 0;
        const eventMbs = rawEventMbs || 4;
        const odds = {
            mbs: eventMbs,
            marketMbs: {},
            home: null,
            draw: null,
            away: null,
            cs1X: null,
            cs12: null,
            csX2: null,
            derivedCs1X: null,
            derivedCs12: null,
            derivedCsX2: null,
            over15: null,
            under15: null,
            over25: null,
            under25: null,
            over35: null,
            under35: null,
            bttsYes: null,
            bttsNo: null,
            firstHalfHome: null,
            firstHalfDraw: null,
            firstHalfAway: null,
            firstHalfCs1X: null,
            firstHalfCs12: null,
            firstHalfCsX2: null,
            firstHalfUnder15: null,
            firstHalfOver15: null,
            hndSov: null,
            hnd1: null,
            hndX: null,
            hnd2: null,
            hndLines: []
        };

        try {
            const markets = event.MA || event.Markets || [];

            if (Array.isArray(markets)) {
                markets.forEach(market => {
                    // Kapalı / askıya alınmış marketleri kesinlikle atla (MS !== 1)
                    if (market.MS !== undefined && Number(market.MS) !== 1) return;

                    const mtid = market.MTID || market.MI;
                    const oca = market.OCA || market.Outcomes || [];
                    const sov = market.SOV;
                    const mMbs = Math.max(rawEventMbs, Number(market.MBS) || 0) || 4;

                    // MTID 1: Futbol Maç Sonucu (1X2)
                    if (mtid === 1 && Array.isArray(oca)) {
                        odds.marketMbs.MS1 = odds.marketMbs.MSX = odds.marketMbs.MS2 = mMbs;
                        oca.forEach(o => {
                            const val = parseFloat(o.O || o.Odds || 0);
                            if (val > 1) {
                                if (o.N === 1) odds.home = val;
                                else if (o.N === 2) odds.draw = val;
                                else if (o.N === 3) odds.away = val;
                            }
                        });
                    }

                    // MTID 3: Çifte Şans (1-X, 1-2, X-2)
                    if (mtid === 3 && Array.isArray(oca)) {
                        odds.marketMbs.CS1X = odds.marketMbs.CS12 = odds.marketMbs.CSX2 = mMbs;
                        oca.forEach(o => {
                            const val = parseFloat(o.O || o.Odds || 0);
                            if (val > 1) {
                                if (o.N === 1) odds.cs1X = val;
                                else if (o.N === 2) odds.cs12 = val;
                                else if (o.N === 3) odds.csX2 = val;
                            }
                        });
                    }

                    // MTID 11 / MTID 20: 1.5 Alt / Üst (SOV 1.5)
                    if ((mtid === 11 || ((mtid === 12 || mtid === 20) && (sov === 1.5 || sov === '1.5'))) && Array.isArray(oca)) {
                        odds.marketMbs['1.5ALT'] = odds.marketMbs['1.5UST'] = mMbs;
                        oca.forEach(o => {
                            const val = parseFloat(o.O || o.Odds || 0);
                            if (val > 1) {
                                if (o.N === 1) odds.under15 = val;
                                else if (o.N === 2) odds.over15 = val;
                            }
                        });
                    }

                    // MTID 12: 2.5 Alt / Üst (SOV === 2.5)
                    if (mtid === 12 && (sov === 2.5 || sov === '2.5' || !sov) && Array.isArray(oca)) {
                        odds.marketMbs['2.5ALT'] = odds.marketMbs['2.5UST'] = mMbs;
                        oca.forEach(o => {
                            const val = parseFloat(o.O || o.Odds || 0);
                            if (val > 1) {
                                if (o.N === 1) odds.under25 = val; // Nesine'de N:1 Alt
                                else if (o.N === 2) odds.over25 = val;  // N:2 Üst
                            }
                        });
                    }

                    // MTID 13: 3.5 Alt / Üst (SOV 3.5)
                    if ((mtid === 13 || (mtid === 12 && (sov === 3.5 || sov === '3.5'))) && Array.isArray(oca)) {
                        odds.marketMbs['3.5ALT'] = odds.marketMbs['3.5UST'] = mMbs;
                        oca.forEach(o => {
                            const val = parseFloat(o.O || o.Odds || 0);
                            if (val > 1) {
                                if (o.N === 1) odds.under35 = val;
                                else if (o.N === 2) odds.over35 = val;
                            }
                        });
                    }

                    // MTID 38: Karşılıklı Gol Var / Yok
                    if (mtid === 38 && Array.isArray(oca)) {
                        odds.marketMbs.KG_VAR = odds.marketMbs.KG_YOK = mMbs;
                        oca.forEach(o => {
                            const val = parseFloat(o.O || o.Odds || 0);
                            if (val > 1) {
                                if (o.N === 1) odds.bttsYes = val;
                                else if (o.N === 2) odds.bttsNo = val;
                            }
                        });
                    }

                    // MTID 7: İlk Yarı Sonucu (1X2)
                    if (mtid === 7 && Array.isArray(oca)) {
                        odds.marketMbs.IY1 = odds.marketMbs.IYX = odds.marketMbs.IY2 = mMbs;
                        oca.forEach(o => {
                            const val = parseFloat(o.O || o.Odds || 0);
                            if (val > 1) {
                                if (o.N === 1) odds.firstHalfHome = val;
                                else if (o.N === 2) odds.firstHalfDraw = val;
                                else if (o.N === 3) odds.firstHalfAway = val;
                            }
                        });
                    }

                    // MTID 8: İlk Yarı Çifte Şans (1-X, 1-2, X-2)
                    if (mtid === 8 && Array.isArray(oca)) {
                        odds.marketMbs.IYCS1X = odds.marketMbs.IYCS12 = odds.marketMbs.IYCSX2 = mMbs;
                        oca.forEach(o => {
                            const val = parseFloat(o.O || o.Odds || 0);
                            if (val > 1) {
                                if (o.N === 1) odds.firstHalfCs1X = val;
                                else if (o.N === 2) odds.firstHalfCs12 = val;
                                else if (o.N === 3) odds.firstHalfCsX2 = val;
                            }
                        });
                    }

                    // MTID 14: İlk Yarı 1.5 Alt / Üst
                    if (mtid === 14 && (sov === 1.5 || sov === '1.5' || !sov) && Array.isArray(oca)) {
                        odds.marketMbs['IY1.5ALT'] = odds.marketMbs['IY1.5UST'] = mMbs;
                        oca.forEach(o => {
                            const val = parseFloat(o.O || o.Odds || 0);
                            if (val > 1) {
                                if (o.N === 1) odds.firstHalfUnder15 = val;
                                else if (o.N === 2) odds.firstHalfOver15 = val;
                            }
                        });
                    }

                    // MTID 5: İlk Yarı / Maç Sonu (1/1, 1/X, 1/2, X/1, X/X, X/2, 2/1, 2/X, 2/2)
                    if (mtid === 5 && Array.isArray(oca)) {
                        odds.htft = {};
                        const nKeyMap = {
                            1: '1/1', 2: '1/X', 3: '1/2',
                            4: 'X/1', 5: 'X/X', 6: 'X/2',
                            7: '2/1', 8: '2/X', 9: '2/2'
                        };
                        oca.forEach(o => {
                            const val = parseFloat(o.O || o.Odds || 0);
                            if (val > 1 && nKeyMap[o.N]) {
                                odds.htft[nKeyMap[o.N]] = val;
                            }
                        });
                    }

                    // MTID 268: Handikaplı Maç Sonucu (HDMS — HND 1 / X / 2, SOV: -2, -1, +1, +2)
                    if (mtid === 268 && Array.isArray(oca) && sov !== undefined && sov !== null) {
                        odds.marketMbs.HMS1 = odds.marketMbs.HMSX = odds.marketMbs.HMS2 = mMbs;
                        const sovNum = parseFloat(sov);
                        if (!isNaN(sovNum) && sovNum !== 0) {
                            const line = { sov: sovNum, h1: null, hX: null, h2: null };
                            oca.forEach(o => {
                                const val = parseFloat(o.O || o.Odds || 0);
                                if (val > 1) {
                                    if (o.N === 1) line.h1 = val;
                                    else if (o.N === 2) line.hX = val;
                                    else if (o.N === 3) line.h2 = val;
                                }
                            });
                            if (line.h1 || line.hX || line.h2) {
                                odds.hndLines.push(line);
                            }
                        }
                    }

                    // MTID 142 (Basketbol Maç Kazananı - Beraberliksiz)
                    // MTID 182 (Tenis Maç Kazananı)
                    if ((mtid === 142 || mtid === 182) && Array.isArray(oca)) {
                        oca.forEach(o => {
                            const val = parseFloat(o.O || o.Odds || 0);
                            if (val > 1) {
                                if (o.N === 1) odds.home = val;
                                else if (o.N === 2) odds.away = val;
                            }
                        });
                    }
                });
            }

            // Handikaplı Maç Sonucu: Nesine ana tabloda gösterilen en dengeli HND satırını seç
            if (odds.hndLines.length > 0) {
                const sortedLines = [...odds.hndLines].sort((a, b) => {
                    const aValid = (a.h1 > 1.05 && a.hX > 1.05 && a.h2 > 1.05) ? 0 : 1;
                    const bValid = (b.h1 > 1.05 && b.hX > 1.05 && b.h2 > 1.05) ? 0 : 1;
                    if (aValid !== bValid) return aValid - bValid;
                    const aDiff = Math.abs((a.h1 || 99) - (a.h2 || 99));
                    const bDiff = Math.abs((b.h1 || 99) - (b.h2 || 99));
                    return aDiff - bDiff;
                });
                const mainHnd = sortedLines[0];
                odds.hndSov = mainHnd.sov;
                odds.hnd1 = mainHnd.h1;
                odds.hndX = mainHnd.hX;
                odds.hnd2 = mainHnd.h2;
            }

            // Çifte Şans kapalıysa sahte/türetilmiş CS yazma (yalnızca derivedCs* bilgi amaçlı tutulur)
            if (!odds.cs1X && odds.home && odds.draw) {
                odds.derivedCs1X = +(1 / (1 / odds.home + 1 / odds.draw)).toFixed(2);
            }
            if (!odds.csX2 && odds.away && odds.draw) {
                odds.derivedCsX2 = +(1 / (1 / odds.away + 1 / odds.draw)).toFixed(2);
            }
            if (!odds.cs12 && odds.home && odds.away) {
                odds.derivedCs12 = +(1 / (1 / odds.home + 1 / odds.away)).toFixed(2);
            }

            // Düz yapı fallback
            if (!odds.home && event.O1) odds.home = parseFloat(event.O1);
            if (!odds.draw && event.OX) odds.draw = parseFloat(event.OX);
            if (!odds.away && event.O2) odds.away = parseFloat(event.O2);
        } catch (e) {
            console.warn('Oran parse hatası:', e);
        }

        return odds;
    }
};

if (typeof window !== 'undefined') {
    window.NesineService = NesineService;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = NesineService;
}
