/* ==========================================================================
   中国车牌全图鉴 · PlateAtlas CN 主逻辑
   功能涵盖：
   1. 全国 370 地级/省直辖单元矢量地图 + 34 省级一键下钻放大精看
   2. 车牌代号/城市名/特殊号牌双向即时搜索 + 街头虚拟车牌拨号盘
   3. 仿真 GA36 车牌渲染器（蓝牌 / 绿牌新能源 / 黄牌 / 粤Z黑牌）
   4. 街头点亮收集图鉴（localStorage 持久化、12 项成就、备份导入导出）
   5. 车牌猜猜乐挑战（四选一竞速 + 地图盲点定位双玩法）
   6. 纯前端 Canvas 高清分享海报绘制
   ========================================================================== */

(function () {
    'use strict';

    const STORAGE_KEY = 'plate_atlas_cn_v2';
    const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'.split(''); // 车牌标准不含 I / O（特殊警/军号除外）

    const PROVINCE_MAP = {};
    window.PROVINCE_META.forEach((p) => {
        PROVINCE_MAP[p.name] = p;
        PROVINCE_MAP[p.short] = p;
    });

    // 构建代码反查索引：code -> [cityEntry, ...] 与特殊车牌索引
    const CODE_INDEX = {};
    const ALL_CITIES = Object.values(window.CITY_PLATE_DB);
    // 跨平台确定性排序的 370 城市键表（用于 370-bit 位图压缩短链编解码）
    const SORTED_CITY_NAMES = Object.keys(window.CITY_PLATE_DB).sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
    ALL_CITIES.forEach((city) => {
        city.codes.forEach((c) => {
            const norm = c.toUpperCase();
            if (!CODE_INDEX[norm]) CODE_INDEX[norm] = [];
            CODE_INDEX[norm].push(city);
        });
    });

    const SPECIAL_BY_CODE = {};
    window.SPECIAL_PLATES.forEach((sp) => {
        SPECIAL_BY_CODE[sp.code.toUpperCase()] = sp;
    });

    // 应用状态
    const state = {
        theme: localStorage.getItem('plate_atlas_theme') || 'light',
        mode: 'explore',              // 'explore' | 'collect' | 'quiz'
        activeProv: 'ALL',            // 'ALL' 或省份全称如 '广东省'
        selectedCity: '深圳市',
        selectedCode: '粤B',
        plateStyle: 'blue',           // 'blue' | 'green' | 'yellow' | 'black'
        labelMode: 'auto',            // 'auto' | 'on' | 'off'
        currentZoom: 1.15,
        pokedexFilter: 'lit',
        litRecords: {},               // 当前展示的点亮记录 { [cityName]: { ts, note, code } }
        ownLitRecords: null,          // 当处于好友分享预览态时暂存本机真实记录
        sharedPreview: null,          // null 或 { nick: string }
        deferredInstallPrompt: null,
        geoJson: null,
        chart: null,
        quiz: {
            mode: 'choice',           // 'choice' | 'map'
            difficulty: 'all',
            score: 0,
            streak: 0,
            total: 0,
            correct: 0,
            current: null,            // { city, code, options }
            answered: false
        }
    };

    // 加载本地收集存档
    function loadStorage() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed.litRecords === 'object') {
                    state.litRecords = parsed.litRecords;
                }
            }
        } catch (e) {
            console.warn('读取本地存档失败:', e);
        }
    }

    function saveStorage() {
        if (state.sharedPreview) return; // 预览他人分享链接时绝不覆盖本机存档
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({
                version: 2,
                updatedAt: Date.now(),
                litRecords: state.litRecords
            }));
        } catch (e) {
            console.warn('保存存档失败:', e);
        }
    }

    // ---------------- 370-bit 位图短链编码与解码（仅 63 个字符装下全国点亮状态） ----------------
    function encodeBitmapShareUrl(records, nickname) {
        const byteLen = Math.ceil(SORTED_CITY_NAMES.length / 8); // 47 bytes
        const bytes = new Uint8Array(byteLen);
        for (let i = 0; i < SORTED_CITY_NAMES.length; i++) {
            if (records[SORTED_CITY_NAMES[i]]) {
                bytes[i >> 3] |= (1 << (i & 7));
            }
        }
        let binary = '';
        for (let j = 0; j < bytes.length; j++) {
            binary += String.fromCharCode(bytes[j]);
        }
        const b64 = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const base = window.location.href.split('#')[0];
        const cleanNick = (nickname || '').trim();
        const nickParam = cleanNick && cleanNick !== '街头车牌观察员'
            ? `&n=${encodeURIComponent(cleanNick)}`
            : '';
        return `${base}#s=${b64}${nickParam}`;
    }

    function decodeBitmapFromHash(hashStr) {
        if (!hashStr || hashStr.length < 4) return null;
        const raw = hashStr.startsWith('#') ? hashStr.slice(1) : hashStr;
        const params = new URLSearchParams(raw);
        const s = params.get('s');
        if (!s) return null;
        try {
            let b64 = s.replace(/-/g, '+').replace(/_/g, '/');
            while (b64.length % 4 !== 0) b64 += '=';
            const binary = atob(b64);
            const records = {};
            const now = Date.now();
            for (let i = 0; i < SORTED_CITY_NAMES.length; i++) {
                const byteIdx = i >> 3;
                if (byteIdx < binary.length && (binary.charCodeAt(byteIdx) & (1 << (i & 7))) !== 0) {
                    const cname = SORTED_CITY_NAMES[i];
                    records[cname] = {
                        ts: now,
                        code: window.CITY_PLATE_DB[cname].primary,
                        note: ''
                    };
                }
            }
            return {
                records,
                nick: (params.get('n') || '好友').slice(0, 20)
            };
        } catch (err) {
            console.warn('解析分享短链失败:', err);
            return null;
        }
    }

    function applyHashShareIfPresent() {
        const parsed = decodeBitmapFromHash(window.location.hash);
        const banner = document.getElementById('sharedBanner');
        const bannerText = document.getElementById('sharedBannerText');
        if (!parsed) {
            banner.classList.add('hidden');
            return false;
        }
        if (!state.sharedPreview) {
            state.ownLitRecords = { ...state.litRecords };
        }
        state.sharedPreview = { nick: parsed.nick };
        state.litRecords = parsed.records;
        const count = Object.keys(parsed.records).length;
        bannerText.innerHTML = `👀 正在浏览 <strong>@${escapeHtml(parsed.nick)}</strong> 的车牌点亮版图（已点亮 <strong>${count}</strong> / ${SORTED_CITY_NAMES.length} 城）· 你的本机存档未被修改`;
        banner.classList.remove('hidden');
        return true;
    }

    function exitSharedPreview() {
        if (!state.sharedPreview) return;
        state.litRecords = state.ownLitRecords || {};
        state.ownLitRecords = null;
        state.sharedPreview = null;
        document.getElementById('sharedBanner').classList.add('hidden');
        history.replaceState(null, '', window.location.pathname + window.location.search);
        updateAllCountersAndViews();
        showToast('已切回你的本机图鉴');
    }

    function mergeSharedIntoOwn() {
        if (!state.sharedPreview) return;
        const baseOwn = state.ownLitRecords || {};
        const merged = { ...state.litRecords, ...baseOwn }; // 保留本机已有详细备注
        state.litRecords = merged;
        state.ownLitRecords = null;
        state.sharedPreview = null;
        document.getElementById('sharedBanner').classList.add('hidden');
        history.replaceState(null, '', window.location.pathname + window.location.search);
        saveStorage();
        updateAllCountersAndViews();
        showToast(`🎉 合并成功！本机共点亮 ${Object.keys(state.litRecords).length} 座城市`);
    }

    async function copyShareShortLink() {
        const nick = document.getElementById('posterNickname')?.value || '';
        const url = encodeBitmapShareUrl(state.litRecords, nick);
        const litCount = Object.keys(state.litRecords).length;
        try {
            await navigator.clipboard.writeText(url);
            showToast(`🔗 已复制短链（含 ${litCount} 城点亮数据）！发给好友或手机打开即可浏览/同步`);
        } catch (err) {
            window.prompt('复制以下链接分享给好友或在手机打开同步：', url);
        }
    }

    function showToast(msg) {
        const container = document.getElementById('toastContainer');
        const el = document.createElement('div');
        el.className = 'toast';
        el.textContent = msg;
        container.appendChild(el);
        setTimeout(() => {
            el.style.opacity = '0';
            el.style.transition = 'opacity 0.25s';
            setTimeout(() => el.remove(), 260);
        }, 2100);
    }

    // ---------------- 主题管理 ----------------
    function applyTheme(theme) {
        state.theme = theme;
        document.documentElement.setAttribute('data-theme', theme);
        localStorage.setItem('plate_atlas_theme', theme);
        document.getElementById('btnThemeToggle').textContent = theme === 'dark' ? '☀️' : '🌙';
        if (state.chart) {
            renderMap(false);
        }
    }

    // ---------------- 顶部省份快捷栏 ----------------
    function renderProvinceRibbon() {
        const ribbon = document.getElementById('provinceRibbon');
        const litProvs = new Set(
            Object.keys(state.litRecords)
                .map((cn) => window.CITY_PLATE_DB[cn]?.province)
                .filter(Boolean)
        );

        let html = `<button class="prov-pill ${state.activeProv === 'ALL' ? 'active' : ''}" data-prov="ALL">全国全景</button>`;
        window.PROVINCE_META.forEach((p) => {
            const isAct = state.activeProv === p.name ? 'active' : '';
            const hasLit = litProvs.has(p.name) ? 'has-lit' : '';
            html += `<button class="prov-pill ${isAct} ${hasLit}" data-prov="${p.name}" title="${p.name}">${p.short}</button>`;
        });
        ribbon.innerHTML = html;

        ribbon.querySelectorAll('.prov-pill').forEach((btn) => {
            btn.addEventListener('click', () => {
                const prov = btn.dataset.prov;
                switchProvinceView(prov);
            });
        });
    }

    // ---------------- 地图加载与多级渲染 ----------------
    async function initMap() {
        const loadingEl = document.getElementById('mapLoading');
        const mapEl = document.getElementById('mapCanvas');
        state.chart = echarts.init(mapEl);

        try {
            const resp = await fetch('china-cities.json');
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            state.geoJson = await resp.json();

            echarts.registerMap('china_all_cities', state.geoJson);
            loadingEl.classList.add('hidden');

            renderMap(true);
            bindMapEvents();
        } catch (err) {
            loadingEl.innerHTML = `
                <div style="text-align:center;max-width:380px;padding:20px">
                    <p style="color:#ef4444;font-weight:700;font-size:16px;margin-bottom:8px">地图数据加载失败</p>
                    <p style="font-size:13px;margin-bottom:12px">请通过本地 HTTP 服务访问（如运行 <code>node server.js</code> 后访问 http://localhost:8080），不要直接双击打开本地 HTML 文件。</p>
                    <p style="font-size:12px;opacity:0.7">${err.message}</p>
                </div>
            `;
        }
    }

    function ensureProvinceMapRegistered(provName) {
        const mapKey = `prov_${provName}`;
        if (echarts.getMap(mapKey)) return mapKey;
        const subFeatures = state.geoJson.features.filter(
            (f) => f.properties && f.properties.province === provName
        );
        echarts.registerMap(mapKey, {
            type: 'FeatureCollection',
            features: subFeatures
        });
        return mapKey;
    }

    function getPolygonStyleForCity(city, isDark) {
        const isSelected = state.selectedCity === city.name && state.mode !== 'quiz';
        const isLit = Boolean(state.litRecords[city.name]);

        if (state.mode === 'collect') {
            if (isLit) {
                const isSSR = city.rarity === 'SSR';
                return {
                    areaColor: isSSR ? (isSelected ? '#d97706' : '#f59e0b') : (isSelected ? '#059669' : '#10b981'),
                    borderColor: isSelected ? '#ffffff' : (isDark ? '#064e3b' : '#ffffff'),
                    borderWidth: isSelected ? 2.2 : 0.85
                };
            }
            return {
                areaColor: isDark ? '#162033' : '#dce4ee',
                borderColor: isDark ? '#283548' : '#b8c4d4',
                borderWidth: 0.6
            };
        }

        if (state.mode === 'quiz') {
            return {
                areaColor: isDark ? '#1b2840' : '#e2e8f0',
                borderColor: isDark ? '#334155' : '#94a3b8',
                borderWidth: 0.7
            };
        }

        // Explore 模式：使用省份柔和分区色 + 选中高亮
        if (isSelected) {
            return {
                areaColor: '#2563eb',
                borderColor: '#ffffff',
                borderWidth: 2
            };
        }

        const pMeta = PROVINCE_MAP[city.province];
        if (isDark) {
            // 暗色主题下按省份哈希出柔和深海蓝绿阶
            const hash = city.provShort.charCodeAt(0) % 5;
            const darkPalette = ['#172554', '#1e293b', '#132e35', '#1f243d', '#162a45'];
            return {
                areaColor: darkPalette[hash],
                borderColor: '#334155',
                borderWidth: 0.65
            };
        }

        return {
            areaColor: pMeta ? pMeta.color : '#e2e8f0',
            borderColor: '#94a3b8',
            borderWidth: 0.65
        };
    }

    function areLabelsActive() {
        if (state.mode === 'quiz') return false;
        if (state.labelMode === 'on') return true;
        if (state.labelMode === 'off') return false;
        // auto 模式：分省视图或全国放大 >= 2.8 倍时默认显示标注
        return state.activeProv !== 'ALL' || state.currentZoom >= 2.8;
    }

    function syncLabelButtonUI() {
        const btn = document.getElementById('btnToggleLabels');
        if (!btn) return;
        const active = areLabelsActive();
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
    }

    function buildMapSeriesData(isDark) {
        const isNational = state.activeProv === 'ALL';
        const labelsOn = areLabelsActive();
        const list = isNational
            ? ALL_CITIES
            : ALL_CITIES.filter((c) => c.province === state.activeProv);

        return list.map((city) => {
            const itemStyle = getPolygonStyleForCity(city, isDark);
            const isSelected = state.selectedCity === city.name && state.mode !== 'quiz';
            const showThisLabel = state.mode !== 'quiz' && (labelsOn || (state.labelMode === 'auto' && isSelected));
            return {
                name: city.name,
                cityData: city,
                itemStyle,
                label: {
                    show: showThisLabel,
                    color: isSelected ? '#ffffff' : (isDark ? '#f8fafc' : '#0f172a'),
                    textBorderColor: isSelected ? '#1e3a8a' : (isDark ? '#090e1a' : '#ffffff'),
                    textBorderWidth: 2.5,
                    fontSize: !isNational ? 11 : 9.5,
                    fontWeight: isSelected ? 'bold' : 600,
                    formatter: () => (!isNational ? `${city.primary} ${city.shortName}` : `${city.primary}\n${city.shortName}`)
                }
            };
        });
    }

    function renderMap(resetViewport = false) {
        if (!state.chart || !state.geoJson) return;
        const isDark = state.theme === 'dark';
        const isNational = state.activeProv === 'ALL';
        const mapName = isNational ? 'china_all_cities' : ensureProvinceMapRegistered(state.activeProv);

        const breadcrumb = document.getElementById('mapBreadcrumb');
        const backBtn = document.getElementById('btnBackNational');
        if (isNational) {
            breadcrumb.innerHTML = `<span class="crumb-root">🇨🇳 全国市级全景（370 单元）</span>`;
            backBtn.classList.add('hidden');
        } else {
            const pMeta = PROVINCE_MAP[state.activeProv];
            const count = ALL_CITIES.filter((c) => c.province === state.activeProv).length;
            breadcrumb.innerHTML = `<span class="crumb-root">🇨🇳 全国 / <strong>${state.activeProv} (${pMeta ? pMeta.short : ''} · ${count}单元)</strong></span>`;
            backBtn.classList.remove('hidden');
        }

        renderLegend();

        if (resetViewport) {
            state.currentZoom = isNational ? 1.15 : 1.08;
        }

        const labelsVisible = areLabelsActive();
        syncLabelButtonUI();

        const seriesOption = {
            name: '中国车牌',
            type: 'map',
            map: mapName,
            roam: true,
            scaleLimit: { min: 0.85, max: 35 },
            selectedMode: false,
            label: { show: labelsVisible },
            labelLayout: { hideOverlap: true },
            emphasis: {
                label: {
                    show: state.mode !== 'quiz',
                    color: '#ffffff',
                    fontSize: 12,
                    fontWeight: 'bold',
                    formatter: (p) => {
                        const c = window.CITY_PLATE_DB[p.name];
                        return c ? `${c.primary} · ${c.shortName}` : p.name;
                    }
                },
                itemStyle: {
                    areaColor: state.mode === 'quiz' ? '#f59e0b' : '#1d4ed8',
                    borderColor: '#ffffff',
                    borderWidth: 1.8,
                    shadowBlur: 12,
                    shadowColor: 'rgba(24, 73, 182, 0.35)'
                }
            },
            data: buildMapSeriesData(isDark)
        };

        if (resetViewport) {
            seriesOption.zoom = state.currentZoom;
            seriesOption.center = undefined;
            // 全国视图聚焦大陆+海南+台湾+西沙主体，避免南海最南端暗沙把全国版图压缩过小
            seriesOption.boundingCoords = isNational ? [[73.4, 53.6], [135.1, 16.2]] : null;
        }

        const option = {
            backgroundColor: 'transparent',
            animationDurationUpdate: 260,
            tooltip: {
                trigger: 'item',
                confine: true,
                backgroundColor: isDark ? 'rgba(15, 23, 42, 0.95)' : 'rgba(15, 23, 42, 0.9)',
                borderWidth: 0,
                padding: [10, 14],
                textStyle: { color: '#fff', fontSize: 13 },
                formatter: (params) => {
                    const c = window.CITY_PLATE_DB[params.name];
                    if (!c) return params.name || '南海诸岛';
                    if (state.mode === 'quiz' && !state.quiz.answered) {
                        return `<div style="font-weight:700">${c.province} · ${c.name}</div><div style="font-size:11px;color:#93c5fd">点击选择此城市作为答案</div>`;
                    }
                    const litTag = state.litRecords[c.name]
                        ? `<span style="color:#34d399;font-weight:700">✓ 已点亮</span>`
                        : `<span style="color:#94a3b8">未点亮</span>`;
                    return `
                        <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
                            <span style="background:#1849b6;padding:2px 7px;border-radius:4px;font-weight:800">${c.primary}</span>
                            <strong style="font-size:14px">${c.name}</strong>
                        </div>
                        <div style="font-size:12px;color:#cbd5e1">${c.province} · 稀有度 ${c.rarity} · ${litTag}</div>
                        ${c.codes.length > 1 ? `<div style="font-size:11px;color:#93c5fd;margin-top:3px">含号段：${c.codes.slice(0, 6).join(' / ')}${c.codes.length > 6 ? ' 等' : ''}</div>` : ''}
                    `;
                }
            },
            series: [seriesOption]
        };

        state.chart.setOption(option, { notMerge: resetViewport });
    }

    function renderLegend() {
        const legend = document.getElementById('mapLegend');
        if (state.mode === 'collect') {
            legend.innerHTML = `
                <span class="legend-item"><i class="legend-swatch" style="background:#10b981"></i>已点亮</span>
                <span class="legend-item"><i class="legend-swatch" style="background:#f59e0b"></i>已点亮 SSR 神牌</span>
                <span class="legend-item"><i class="legend-swatch" style="background:#cbd5e1"></i>待偶遇解锁</span>
            `;
        } else if (state.mode === 'quiz') {
            legend.innerHTML = `
                <span class="legend-item">🎯 挑战进行中：地图牌号已隐藏，考验你的车牌地理功底！</span>
            `;
        } else {
            legend.innerHTML = `
                <span class="legend-item"><i class="legend-swatch" style="background:#2563eb"></i>当前选中城市</span>
                <span class="legend-item">💡 点击顶栏简称可放大单省细节</span>
            `;
        }
    }

    function bindMapEvents() {
        state.chart.on('click', (params) => {
            if (!params.name) return;
            const city = window.CITY_PLATE_DB[params.name];
            if (!city) return;

            if (state.mode === 'quiz' && state.quiz.mode === 'map' && !state.quiz.answered) {
                handleQuizMapGuess(city);
                return;
            }

            selectCity(city.name, city.primary, false);
        });

        // 监听缩放自动按需展示地市车牌文字
        state.chart.on('georoam', () => {
            const opt = state.chart.getOption();
            if (opt && opt.series && opt.series[0] && opt.series[0].zoom) {
                const newZoom = opt.series[0].zoom;
                const crossed = (state.currentZoom < 2.8 && newZoom >= 2.8) || (state.currentZoom >= 2.8 && newZoom < 2.8);
                state.currentZoom = newZoom;
                if (crossed && state.activeProv === 'ALL' && state.labelMode === 'auto') {
                    renderMap(false);
                }
            }
        });

        // 双击地图空白处快速返回全国全景
        state.chart.getZr().on('dblclick', (e) => {
            if (!e.target && state.activeProv !== 'ALL') {
                switchProvinceView('ALL');
            }
        });

        window.addEventListener('resize', () => {
            state.chart && state.chart.resize();
        });
    }

    function switchProvinceView(provName, keepSelection = false) {
        state.activeProv = provName;
        state.labelMode = 'auto';
        if (!keepSelection && provName !== 'ALL') {
            const citiesInProv = ALL_CITIES.filter((c) => c.province === provName);
            const cap = citiesInProv.find((c) => c.capital) || citiesInProv[0];
            if (cap) {
                state.selectedCity = cap.name;
                state.selectedCode = cap.primary;
            }
        }
        renderProvinceRibbon();
        renderMap(true);
        renderExploreSidebar();
        if (state.mode === 'collect') renderPokedexList();
    }

    function flyToCity(cityName) {
        const city = window.CITY_PLATE_DB[cityName];
        if (!city || !state.chart) return;
        if (state.activeProv !== 'ALL' && state.activeProv !== city.province) {
            state.activeProv = 'ALL';
            renderProvinceRibbon();
            renderMap(true);
        }
        if (city.cp && state.activeProv === 'ALL') {
            state.currentZoom = Math.max(state.currentZoom, 3.6);
            state.chart.setOption({
                series: [{
                    center: city.cp,
                    zoom: state.currentZoom,
                    data: buildMapSeriesData(state.theme === 'dark')
                }]
            });
        } else {
            renderMap(false);
        }
    }

    // ---------------- 选中城市 & 仿真车牌渲染 ----------------
    function formatPlateParts(code, style) {
        // 处理如 "粤Z·港"、"京A"、"港"、"台"
        if (code === '粤Z·港' || code === '港') {
            return { prefix: '粤Z', sample: '8888港', forcedStyle: 'black' };
        }
        if (code === '粤Z·澳' || code === '澳') {
            return { prefix: '粤Z', sample: '6688澳', forcedStyle: 'black' };
        }
        if (code === '粤Z') {
            return { prefix: '粤Z', sample: '8888港', forcedStyle: 'black' };
        }
        if (code === '台') {
            return { prefix: '台湾', sample: 'ABC-8888', forcedStyle: 'blue' };
        }
        const sample = style === 'green' ? 'D88688' : 'A8868';
        return { prefix: code, sample, forcedStyle: null };
    }

    function buildPlateHTML(code, styleOverride) {
        const style = styleOverride || state.plateStyle;
        const { prefix, sample, forcedStyle } = formatPlateParts(code, style);
        const finalStyle = forcedStyle || style;
        return `
            <div class="cn-plate style-${finalStyle}">
                <div class="cn-plate-inner">
                    <span class="plate-prefix">${prefix}</span>
                    <span class="plate-sep"></span>
                    <span class="plate-num">${sample}</span>
                </div>
            </div>
        `;
    }

    function selectCity(cityName, specificCode, shouldFly = false) {
        const city = window.CITY_PLATE_DB[cityName];
        if (!city) return;
        state.selectedCity = city.name;
        state.selectedCode = specificCode || city.primary;

        if (shouldFly) {
            flyToCity(city.name);
        } else {
            renderMap(false);
        }
        renderExploreSidebar();
    }

    function renderExploreSidebar() {
        const city = window.CITY_PLATE_DB[state.selectedCity] || window.CITY_PLATE_DB['深圳市'];
        const pMeta = PROVINCE_MAP[city.province];

        // 1. 更新虚拟车牌拨号盘
        renderPlateDialer(city);

        // 2. 更新选中城市卡片
        const litInfo = state.litRecords[city.name];
        const rarityLabels = { SSR: '💎 SSR 传说稀有', SR: '🔮 SR 史诗罕见', R: '🔹 R 区域常见', N: '⚪ N 高频主力' };
        const codesChips = city.codes.map((c) => `
            <span class="code-chip ${c === state.selectedCode ? 'active' : ''}" data-code="${c}">${c}</span>
        `).join('');

        const specialNote = SPECIAL_BY_CODE[state.selectedCode]
            ? `<strong>【${state.selectedCode} 专属说明】</strong>${SPECIAL_BY_CODE[state.selectedCode].desc}<br>`
            : '';

        const detailEl = document.getElementById('cityDetailCard');
        detailEl.innerHTML = `
            <div class="detail-top-row">
                <div>
                    <div class="detail-city-title">
                        ${city.name}
                        ${city.capital ? '<span title="省会/首府/直辖市" style="color:#f59e0b;font-size:15px">★</span>' : ''}
                    </div>
                    <div class="detail-prov-sub">
                        ${city.province} (${city.provShort})
                        ${city.sharedGroup ? ` · <strong>${city.sharedGroup}</strong>` : ''}
                    </div>
                </div>
                <span class="rarity-tag rarity-${city.rarity}">${rarityLabels[city.rarity]}</span>
            </div>

            <div class="plate-showcase">
                <div id="detailPlateMount">
                    ${buildPlateHTML(state.selectedCode)}
                </div>
                <div class="plate-style-switcher">
                    <button class="style-pill ${state.plateStyle === 'blue' ? 'active' : ''}" data-pstyle="blue">标准蓝牌</button>
                    <button class="style-pill ${state.plateStyle === 'green' ? 'active' : ''}" data-pstyle="green">新能源绿牌</button>
                    <button class="style-pill ${state.plateStyle === 'yellow' ? 'active' : ''}" data-pstyle="yellow">大型黄牌</button>
                    <button class="style-pill ${state.plateStyle === 'black' ? 'active' : ''}" data-pstyle="black">港澳黑牌</button>
                </div>
            </div>

            <div class="codes-row">${codesChips}</div>

            <div class="trivia-box">
                ${specialNote}
                ${city.note || `${city.province}下辖行政单元，现行发牌代码为 ${city.primary}。`}
            </div>

            <div class="spot-box">
                <div class="spot-row">
                    <input
                        type="text"
                        id="spotNoteInput"
                        class="spot-note-input"
                        placeholder="偶遇备注（选填，如：在学校东门见到）"
                        value="${litInfo?.note ? escapeHtml(litInfo.note) : ''}"
                    >
                    <button class="btn-spot ${litInfo ? 'is-lit' : ''}" id="btnToggleSpot">
                        ${litInfo ? '✓ 已点亮 (点击取消)' : '⚡ 点亮此车牌'}
                    </button>
                </div>
                <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text-muted)">
                    <span>${litInfo ? `点亮于 ${new Date(litInfo.ts).toLocaleDateString('zh-CN')}` : '街头看到它？一键收入你的图鉴'}</span>
                    <a href="javascript:void(0)" id="linkZoomProv" style="color:var(--brand-blue);text-decoration:none;font-weight:600">
                        ${state.activeProv === city.province ? '已聚焦本省' : `放大查看${city.provShort}全省 →`}
                    </a>
                </div>
            </div>
        `;

        detailEl.querySelectorAll('.code-chip').forEach((chip) => {
            chip.addEventListener('click', () => {
                state.selectedCode = chip.dataset.code;
                if (SPECIAL_BY_CODE[state.selectedCode]?.style) {
                    state.plateStyle = SPECIAL_BY_CODE[state.selectedCode].style;
                }
                renderExploreSidebar();
            });
        });

        detailEl.querySelectorAll('.style-pill').forEach((btn) => {
            btn.addEventListener('click', () => {
                state.plateStyle = btn.dataset.pstyle;
                renderExploreSidebar();
            });
        });

        document.getElementById('btnToggleSpot').addEventListener('click', () => {
            const noteVal = document.getElementById('spotNoteInput').value.trim();
            toggleLitCity(city.name, state.selectedCode, noteVal);
        });

        document.getElementById('spotNoteInput').addEventListener('change', (e) => {
            if (state.litRecords[city.name]) {
                state.litRecords[city.name].note = e.target.value.trim();
                saveStorage();
                showToast('备注已保存');
            }
        });

        document.getElementById('linkZoomProv').addEventListener('click', () => {
            if (state.activeProv !== city.province) {
                switchProvinceView(city.province, true);
            }
        });

        // 3. 更新本省完整序列列表
        renderProvincePlateList(city.province, pMeta);
    }

    function renderPlateDialer(city) {
        const provShort = city.provShort;
        const curLetter = state.selectedCode.length >= 2 ? state.selectedCode.slice(1, 2).toUpperCase() : 'A';

        document.getElementById('dialerProvText').textContent = provShort;
        document.getElementById('dialerLetterText').textContent = LETTERS.includes(curLetter) ? curLetter : '';
        document.getElementById('dialerResultText').textContent = `${city.name} (${state.selectedCode})`;

        const grid = document.getElementById('letterGrid');
        grid.innerHTML = LETTERS.map((letter) => {
            const candidate = `${provShort}${letter}`;
            const matchedCities = CODE_INDEX[candidate];
            const special = SPECIAL_BY_CODE[candidate];
            const isValid = Boolean((matchedCities && matchedCities.length) || special);
            const isSel = state.selectedCode === candidate;

            let title = `${candidate} 暂未分配民用号段`;
            if (special) title = `${candidate}：${special.title}`;
            else if (matchedCities) title = `${candidate}：${matchedCities.map((m) => m.shortName).join('/')}`;

            return `<button class="letter-btn ${isValid ? 'valid' : 'disabled'} ${isSel ? 'selected' : ''}" data-letter="${letter}" title="${title}" ${isValid ? '' : 'disabled'}>${letter}</button>`;
        }).join('');

        grid.querySelectorAll('.letter-btn.valid').forEach((btn) => {
            btn.addEventListener('click', () => {
                const code = `${provShort}${btn.dataset.letter}`;
                const sp = SPECIAL_BY_CODE[code];
                if (sp) {
                    state.plateStyle = sp.style || 'blue';
                    selectCity(sp.targetCity, code, true);
                    return;
                }
                const matches = CODE_INDEX[code];
                if (matches && matches.length) {
                    selectCity(matches[0].name, code, true);
                }
            });
        });
    }

    function renderProvincePlateList(provName, pMeta) {
        const cities = ALL_CITIES
            .filter((c) => c.province === provName)
            .sort((a, b) => a.primary.localeCompare(b.primary, 'en'));

        document.getElementById('provListTitle').textContent = `📋 ${provName}车牌全序列`;
        document.getElementById('provListCount').textContent = `${cities.length} 单元`;
        document.getElementById('provRuleNote').textContent = pMeta ? pMeta.note : '';

        const listEl = document.getElementById('provPlateList');
        listEl.innerHTML = cities.map((c) => {
            const isLit = Boolean(state.litRecords[c.name]);
            const isSel = state.selectedCity === c.name;
            const extra = c.codes.length > 1 && c.codes.length <= 4 ? ` (${c.codes.slice(1).join('/')})` : '';
            return `
                <div class="plate-row ${isSel ? 'selected' : ''}" data-city="${c.name}">
                    <div class="plate-row-left">
                        <span class="mini-plate-tag">${c.primary}</span>
                        <span class="plate-row-city">${c.name}${extra}</span>
                    </div>
                    <div class="plate-row-right">
                        <span class="rarity-tag rarity-${c.rarity}">${c.rarity}</span>
                        <button class="quick-lit-toggle ${isLit ? 'lit' : ''}" data-lit-city="${c.name}" title="${isLit ? '取消点亮' : '快速点亮'}">
                            ${isLit ? '✓' : '＋'}
                        </button>
                    </div>
                </div>
            `;
        }).join('');

        bindPlateListInteractions(listEl);
    }

    function bindPlateListInteractions(container) {
        container.querySelectorAll('.plate-row').forEach((row) => {
            row.addEventListener('click', (e) => {
                if (e.target.closest('.quick-lit-toggle')) return;
                selectCity(row.dataset.city, null, true);
            });
        });
        container.querySelectorAll('.quick-lit-toggle').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const cname = btn.dataset.litCity;
                const c = window.CITY_PLATE_DB[cname];
                toggleLitCity(cname, c.primary, '');
            });
        });
    }

    // ---------------- 点亮图鉴与成就系统 ----------------
    function toggleLitCity(cityName, code, note) {
        if (state.sharedPreview) {
            showToast('当前为好友分享预览态，请先点击顶部「合并到本机」或「切回我的图鉴」');
            return;
        }
        const beforeAch = getUnlockedAchievementIds();
        if (state.litRecords[cityName]) {
            delete state.litRecords[cityName];
            showToast(`已取消点亮 ${cityName}`);
        } else {
            state.litRecords[cityName] = {
                ts: Date.now(),
                code: code || window.CITY_PLATE_DB[cityName]?.primary || '',
                note: note || ''
            };
            showToast(`⚡ 成功点亮 ${state.litRecords[cityName].code} · ${cityName}！`);
        }

        saveStorage();
        const afterAch = getUnlockedAchievementIds();
        afterAch.forEach((id) => {
            if (!beforeAch.has(id)) {
                const a = window.ACHIEVEMENTS.find((x) => x.id === id);
                if (a) showToast(`🏅 解锁新成就：${a.icon} ${a.name}！`);
            }
        });

        updateAllCountersAndViews();
    }

    function getUnlockedAchievementIds() {
        const litNames = Object.keys(state.litRecords);
        const litSet = new Set(litNames);
        const litCities = litNames.map((n) => window.CITY_PLATE_DB[n]).filter(Boolean);
        const unlocked = new Set();

        if (litCities.length >= 1) unlocked.add('first_blood');
        if (litCities.length >= 15) unlocked.add('ten_plates');
        if (['北京市', '上海市', '广州市', '深圳市'].every((c) => litSet.has(c))) unlocked.add('tier1_4');

        const jzhCount = litCities.filter((c) => ['上海市', '江苏省', '浙江省'].includes(c.province)).length;
        if (jzhCount >= 15) unlocked.add('jzh_all');

        const gba9 = ['广州市', '深圳市', '珠海市', '佛山市', '惠州市', '东莞市', '中山市', '江门市', '肇庆市'];
        if (gba9.every((c) => litSet.has(c))) unlocked.add('gba_all');

        if (litCities.filter((c) => c.capital).length >= 10) unlocked.add('capitals_10');

        const liao = litCities.filter((c) => c.province === '辽宁省').length;
        const ji = litCities.filter((c) => c.province === '吉林省').length;
        const hei = litCities.filter((c) => c.province === '黑龙江省').length;
        if (liao >= 2 && ji >= 2 && hei >= 2) unlocked.add('dongbei');

        if (litCities.filter((c) => c.province === '西藏自治区' || c.province === '青海省').length >= 3) {
            unlocked.add('tibet_qinghai');
        }
        if (litCities.filter((c) => c.province === '新疆维吾尔自治区').length >= 4) {
            unlocked.add('xinjiang_3');
        }
        if (litSet.has('海口市') && litSet.has('三亚市')) unlocked.add('hainan_island');
        if (litCities.filter((c) => c.rarity === 'SSR').length >= 2) unlocked.add('ssr_hunter');
        if (litCities.length >= 100) unlocked.add('china_100');

        return unlocked;
    }

    function renderCollectSidebar() {
        const litNames = Object.keys(state.litRecords).filter((n) => window.CITY_PLATE_DB[n]);
        const total = ALL_CITIES.length;
        const litCount = litNames.length;
        const pct = ((litCount / total) * 100).toFixed(1);
        const provSet = new Set(litNames.map((n) => window.CITY_PLATE_DB[n].province));

        document.getElementById('litCountBadge').textContent = litCount;
        document.getElementById('statLitCities').textContent = litCount;
        document.getElementById('statTotalCities').textContent = total;
        document.getElementById('statLitPct').textContent = `${pct}%`;
        document.getElementById('statLitProvs').textContent = provSet.size;
        document.getElementById('statProgressBar').style.width = `${Math.min(100, pct)}%`;

        // 稀有度分项统计
        const rarities = ['SSR', 'SR', 'R', 'N'];
        document.getElementById('rarityCounters').innerHTML = rarities.map((r) => {
            const rTotal = ALL_CITIES.filter((c) => c.rarity === r).length;
            const rLit = litNames.filter((n) => window.CITY_PLATE_DB[n].rarity === r).length;
            return `
                <div class="rc-box">
                    <span class="rarity-tag rarity-${r}" style="justify-content:center;margin-bottom:3px">${r}</span>
                    <strong>${rLit} <small style="font-weight:400;color:var(--text-muted)">/ ${rTotal}</small></strong>
                </div>
            `;
        }).join('');

        // 成就渲染
        const unlocked = getUnlockedAchievementIds();
        document.getElementById('achProgressText').textContent = `${unlocked.size} / ${window.ACHIEVEMENTS.length}`;
        document.getElementById('achGrid').innerHTML = window.ACHIEVEMENTS.map((a) => `
            <div class="ach-item ${unlocked.has(a.id) ? 'unlocked' : ''}" title="${a.desc}">
                <span class="ach-icon">${a.icon}</span>
                <span class="ach-name">${a.name}</span>
            </div>
        `).join('');

        renderPokedexList();
    }

    function renderPokedexList() {
        const filter = state.pokedexFilter;
        let items = ALL_CITIES.filter((c) => state.activeProv === 'ALL' || c.province === state.activeProv);

        if (filter === 'lit') {
            items = items.filter((c) => state.litRecords[c.name])
                .sort((a, b) => (state.litRecords[b.name]?.ts || 0) - (state.litRecords[a.name]?.ts || 0));
        } else if (filter === 'unlit') {
            items = items.filter((c) => !state.litRecords[c.name]);
        } else if (filter === 'SSR') {
            items = items.filter((c) => c.rarity === 'SSR');
        }

        const container = document.getElementById('pokedexList');
        if (!items.length) {
            container.innerHTML = `<div style="text-align:center;padding:24px 12px;color:var(--text-muted);font-size:13px">
                ${filter === 'lit' ? '还没有点亮记录，在地图或列表中点击「⚡ / ＋」开始收集你的第一块车牌吧！' : '当前筛选下暂无城市'}
            </div>`;
            return;
        }

        container.innerHTML = items.slice(0, 150).map((c) => {
            const rec = state.litRecords[c.name];
            return `
                <div class="plate-row" data-city="${c.name}">
                    <div class="plate-row-left">
                        <span class="mini-plate-tag">${c.primary}</span>
                        <div>
                            <div class="plate-row-city">${c.province.replace(/(省|市|自治区|特别行政区|壮族|回族|维吾尔)/g, '')} · ${c.shortName}</div>
                            ${rec?.note ? `<div style="font-size:11px;color:var(--text-muted)">📝 ${escapeHtml(rec.note)}</div>` : ''}
                        </div>
                    </div>
                    <div class="plate-row-right">
                        <span class="rarity-tag rarity-${c.rarity}">${c.rarity}</span>
                        <button class="quick-lit-toggle ${rec ? 'lit' : ''}" data-lit-city="${c.name}">
                            ${rec ? '✓' : '＋'}
                        </button>
                    </div>
                </div>
            `;
        }).join('');

        bindPlateListInteractions(container);
    }

    function updateAllCountersAndViews() {
        document.getElementById('litCountBadge').textContent = Object.keys(state.litRecords).length;
        renderProvinceRibbon();
        renderMap(false);
        renderExploreSidebar();
        renderCollectSidebar();
    }

    // ---------------- 全局双向即时搜索 ----------------
    function initSearch() {
        const input = document.getElementById('globalSearch');
        const dropdown = document.getElementById('searchDropdown');

        function doSearch() {
            const q = input.value.trim().toUpperCase();
            if (!q) {
                dropdown.classList.remove('open');
                return;
            }

            const results = [];

            // 1. 优先匹配特殊车牌（如 粤X、粤Z、沪C、川G、苏U、闽K 等）
            window.SPECIAL_PLATES.forEach((sp) => {
                if (sp.code.toUpperCase().includes(q) || sp.title.includes(q)) {
                    results.push({
                        type: 'special',
                        code: sp.code,
                        title: sp.title,
                        sub: sp.province,
                        city: sp.targetCity,
                        style: sp.style
                    });
                }
            });

            // 2. 匹配全国 370 单元车牌或地名
            ALL_CITIES.forEach((c) => {
                const codeHit = c.codes.find((cd) => cd.toUpperCase().includes(q));
                const nameHit = c.name.includes(q) || c.shortName.includes(q) || c.province.includes(q);
                if (codeHit || nameHit) {
                    results.push({
                        type: 'city',
                        code: codeHit || c.primary,
                        title: c.name,
                        sub: `${c.province} · ${c.rarity}`,
                        city: c.name,
                        exact: (codeHit === q || c.shortName === q || c.name === q) ? 1 : 0
                    });
                }
            });

            results.sort((a, b) => (b.exact || 0) - (a.exact || 0));
            const top = results.slice(0, 12);

            if (!top.length) {
                dropdown.innerHTML = `<div style="padding:12px;font-size:13px;color:var(--text-muted);text-align:center">未找到匹配「${escapeHtml(input.value)}」的车牌或城市</div>`;
            } else {
                dropdown.innerHTML = top.map((r, idx) => `
                    <div class="search-item" data-idx="${idx}">
                        <div class="search-item-left">
                            <span class="mini-plate-tag ${r.style || ''}">${r.code}</span>
                            <strong style="font-size:13px">${r.title}</strong>
                        </div>
                        <span style="font-size:11px;color:var(--text-muted)">${r.sub}</span>
                    </div>
                `).join('');

                dropdown.querySelectorAll('.search-item').forEach((el) => {
                    el.addEventListener('click', () => {
                        const item = top[Number(el.dataset.idx)];
                        if (item.style) state.plateStyle = item.style;
                        if (state.mode === 'quiz') switchMode('explore');
                        selectCity(item.city, item.code, true);
                        dropdown.classList.remove('open');
                        input.value = '';
                    });
                });
            }
            dropdown.classList.add('open');
        }

        input.addEventListener('input', doSearch);
        input.addEventListener('focus', () => { if (input.value.trim()) doSearch(); });

        document.addEventListener('click', (e) => {
            if (!e.target.closest('.search-wrapper')) {
                dropdown.classList.remove('open');
            }
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === '/' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') {
                e.preventDefault();
                input.focus();
            } else if (e.key === 'Escape') {
                dropdown.classList.remove('open');
                document.getElementById('posterModal').classList.add('hidden');
            } else if (e.code === 'Space' && state.mode === 'quiz' && state.quiz.answered && document.activeElement.tagName !== 'INPUT') {
                e.preventDefault();
                nextQuizQuestion();
            }
        });
    }

    // ---------------- 猜牌挑战游戏 ----------------
    function getQuizPool() {
        const diff = state.quiz.difficulty;
        // 过滤港澳台避免车牌直出省名过于简单，并尽量避免多县共用造成歧义（保留代表性单元）
        const base = ALL_CITIES.filter((c) => !['香港特别行政区', '澳门特别行政区', '台湾省'].includes(c.name) && !c.sharedGroup);
        if (diff === 'common') return base.filter((c) => c.rarity === 'N' || c.capital);
        if (diff === 'hard') return base.filter((c) => c.rarity === 'SSR' || c.rarity === 'SR');
        return base;
    }

    function nextQuizQuestion() {
        if (state.activeProv !== 'ALL') {
            state.activeProv = 'ALL';
            renderProvinceRibbon();
        }
        const pool = getQuizPool();
        const target = pool[Math.floor(Math.random() * pool.length)];

        // 优先挑非省内其它城市混淆项 + 全国混淆项，提升趣味性
        const sameProv = ALL_CITIES.filter((c) => c.province === target.province && c.name !== target.name && c.primary !== target.primary);
        const otherProv = pool.filter((c) => c.province !== target.province && c.name !== target.name);

        const distractors = [];
        shuffle(sameProv).slice(0, 2).forEach((c) => distractors.push(c));
        shuffle(otherProv).forEach((c) => {
            if (distractors.length < 3) distractors.push(c);
        });

        const options = shuffle([target, ...distractors]);
        state.quiz.current = { city: target, code: target.primary, options };
        state.quiz.answered = false;

        document.getElementById('quizPlateMount').innerHTML = buildPlateHTML(target.primary, Math.random() > 0.35 ? 'blue' : 'green');
        document.getElementById('quizFeedback').classList.add('hidden');

        const optContainer = document.getElementById('quizOptions');
        const mapHint = document.getElementById('quizMapHint');

        if (state.quiz.mode === 'choice') {
            optContainer.classList.remove('hidden');
            mapHint.classList.add('hidden');
            optContainer.innerHTML = options.map((opt, idx) => `
                <button class="quiz-opt-btn" data-city="${opt.name}">
                    ${opt.province.replace(/(省|市|自治区|特别行政区|壮族|回族|维吾尔)/g, '')} · ${opt.shortName}
                </button>
            `).join('');

            optContainer.querySelectorAll('.quiz-opt-btn').forEach((btn) => {
                btn.addEventListener('click', () => handleQuizChoice(btn.dataset.city, btn));
            });
        } else {
            optContainer.classList.add('hidden');
            mapHint.classList.remove('hidden');
        }

        renderMap(true);
    }

    function handleQuizChoice(chosenName, btnEl) {
        if (state.quiz.answered) return;
        const target = state.quiz.current.city;
        const isCorrect = chosenName === target.name;
        finishQuizTurn(isCorrect, chosenName);

        document.querySelectorAll('.quiz-opt-btn').forEach((b) => {
            b.disabled = true;
            if (b.dataset.city === target.name) b.classList.add('correct');
        });
        if (!isCorrect && btnEl) btnEl.classList.add('wrong');
    }

    function handleQuizMapGuess(clickedCity) {
        const target = state.quiz.current.city;
        const isCorrect = clickedCity.name === target.name || clickedCity.primary === target.primary;
        finishQuizTurn(isCorrect, clickedCity.name);
    }

    function finishQuizTurn(isCorrect, chosenName) {
        state.quiz.answered = true;
        state.quiz.total += 1;
        const target = state.quiz.current.city;

        if (isCorrect) {
            state.quiz.correct += 1;
            state.quiz.streak += 1;
            state.quiz.score += 10 + Math.min(20, state.quiz.streak * 2);
        } else {
            state.quiz.streak = 0;
        }

        document.getElementById('quizScore').textContent = state.quiz.score;
        document.getElementById('quizStreak').textContent = state.quiz.streak;
        document.getElementById('quizAcc').textContent = `${Math.round((state.quiz.correct / state.quiz.total) * 100)}%`;

        const fb = document.getElementById('quizFeedback');
        fb.classList.remove('hidden');
        fb.innerHTML = isCorrect
            ? `<strong style="color:#10b981">✅ 回答正确！</strong> <strong>${target.primary}</strong> 正是 <strong>${target.province} · ${target.name}</strong>。<br><span style="color:var(--text-secondary)">${target.note || ''}</span>`
            : `<strong style="color:#ef4444">❌ 差一点点！</strong> 你选了 ${chosenName}，而 <strong>${target.primary}</strong> 实际属于 <strong>${target.province} · ${target.name}</strong>。<br><span style="color:var(--text-secondary)">${target.note || ''}</span>`;

        // 在地图上飞向并高亮揭晓正确答案城市
        if (target.cp) {
            state.chart.setOption({
                series: [{
                    center: target.cp,
                    zoom: 3.4,
                    data: ALL_CITIES.map((c) => ({
                        name: c.name,
                        itemStyle: c.name === target.name
                            ? { areaColor: '#10b981', borderColor: '#fff', borderWidth: 2 }
                            : (c.name === chosenName && !isCorrect
                                ? { areaColor: '#ef4444', borderColor: '#fff', borderWidth: 1.5 }
                                : { areaColor: state.theme === 'dark' ? '#1b2840' : '#e2e8f0', borderColor: '#94a3b8', borderWidth: 0.6 }),
                        label: {
                            show: c.name === target.name || c.name === chosenName,
                            color: '#0f172a',
                            backgroundColor: 'rgba(255, 255, 255, 0.92)',
                            borderColor: c.name === target.name ? '#10b981' : '#ef4444',
                            borderWidth: 1.5,
                            borderRadius: 4,
                            padding: [3, 6],
                            fontWeight: 'bold',
                            fontSize: 11,
                            formatter: () => `${c.primary} ${c.shortName}`
                        }
                    }))
                }]
            });
        }
    }

    // ---------------- Canvas 高清分享海报生成 ----------------
    function renderSharePoster() {
        const canvas = document.getElementById('posterCanvas');
        const ctx = canvas.getContext('2d');
        const W = canvas.width;   // 900
        const H = canvas.height;  // 1200

        // 1. 深空渐变底色
        const bgGrad = ctx.createLinearGradient(0, 0, W, H);
        bgGrad.addColorStop(0, '#091122');
        bgGrad.addColorStop(0.55, '#0f1c36');
        bgGrad.addColorStop(1, '#081526');
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, W, H);

        // 装饰网格线
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.06)';
        ctx.lineWidth = 1;
        for (let x = 0; x < W; x += 45) {
            ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
        }
        for (let y = 0; y < H; y += 45) {
            ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
        }

        // 2. 顶部车牌徽标与标题
        drawMiniPlateOnCanvas(ctx, 54, 48, 210, 52, '中国·车牌图鉴', '#1849b6');
        const nickname = (document.getElementById('posterNickname').value || '街头车牌观察员').trim();
        ctx.fillStyle = '#94a3b8';
        ctx.font = '600 22px "Microsoft YaHei", sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(`@${nickname}`, W - 54, 82);

        ctx.textAlign = 'left';
        ctx.fillStyle = '#f8fafc';
        ctx.font = '800 40px "Microsoft YaHei", sans-serif';
        ctx.fillText('我的街头车牌点亮足迹', 54, 152);

        // 3. 绘制矢量微缩中国点亮地图（经纬度线性投影至 54..846, 180..680）
        if (state.geoJson) {
            const mapX = 60, mapY = 180, mapW = 780, mapH = 490;
            const lonMin = 73.2, lonMax = 135.2, latMin = 17.5, latMax = 53.8;
            const project = (lon, lat) => {
                const x = mapX + ((lon - lonMin) / (lonMax - lonMin)) * mapW;
                const y = mapY + ((latMax - lat) / (latMax - latMin)) * mapH;
                return [x, y];
            };

            state.geoJson.features.forEach((feat) => {
                const name = feat.properties?.name;
                if (!name || ! feat.geometry) return;
                const city = window.CITY_PLATE_DB[name];
                const isLit = Boolean(state.litRecords[name]);
                const geom = feat.geometry;
                const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;

                ctx.fillStyle = isLit
                    ? (city?.rarity === 'SSR' ? '#f59e0b' : '#10b981')
                    : 'rgba(30, 41, 59, 0.88)';
                ctx.strokeStyle = isLit ? '#ecfdf5' : 'rgba(100, 116, 139, 0.35)';
                ctx.lineWidth = isLit ? 1.1 : 0.55;

                polys.forEach((poly) => {
                    const ring = poly[0];
                    if (!ring || ring.length < 3) return;
                    // 跳过远在南海 17°N 以南的零碎礁盘避免出框
                    if (ring[0][1] < 17.2) return;
                    ctx.beginPath();
                    ring.forEach((pt, idx) => {
                        const [px, py] = project(pt[0], pt[1]);
                        if (idx === 0) ctx.moveTo(px, py);
                        else ctx.lineTo(px, py);
                    });
                    ctx.closePath();
                    ctx.fill();
                    ctx.stroke();
                });
            });
        }

        // 4. 数据统计面板卡片
        const litNames = Object.keys(state.litRecords).filter((n) => window.CITY_PLATE_DB[n]);
        const litCities = litNames.map((n) => window.CITY_PLATE_DB[n]);
        const provCount = new Set(litCities.map((c) => c.province)).size;
        const ssrCount = litCities.filter((c) => c.rarity === 'SSR').length;
        const pct = ((litCities.length / ALL_CITIES.length) * 100).toFixed(1);

        roundRect(ctx, 54, 695, W - 108, 150, 18, 'rgba(17, 24, 39, 0.92)', 'rgba(59, 130, 246, 0.35)');
        const statCols = [
            { label: '已点亮城市', val: `${litCities.length}`, unit: `/ ${ALL_CITIES.length}`, color: '#10b981' },
            { label: '覆盖省级行政区', val: `${provCount}`, unit: '/ 34', color: '#3b82f6' },
            { label: '全国解锁率', val: `${pct}%`, unit: '', color: '#f8fafc' },
            { label: 'SSR 传说神牌', val: `${ssrCount}`, unit: '块', color: '#fbbf24' }
        ];
        statCols.forEach((st, i) => {
            const cx = 100 + i * 195;
            ctx.fillStyle = '#94a3b8';
            ctx.font = '600 18px "Microsoft YaHei", sans-serif';
            ctx.fillText(st.label, cx, 742);
            ctx.fillStyle = st.color;
            ctx.font = '800 42px "Bahnschrift", "Microsoft YaHei", sans-serif';
            ctx.fillText(st.val, cx, 802);
            const valW = ctx.measureText(st.val).width;
            ctx.fillStyle = '#64748b';
            ctx.font = '600 18px "Microsoft YaHei", sans-serif';
            ctx.fillText(st.unit, cx + valW + 6, 800);
        });

        // 5. 代表性稀有车牌展示墙
        ctx.fillStyle = '#cbd5e1';
        ctx.font = '700 22px "Microsoft YaHei", sans-serif';
        ctx.fillText('✨ 代表性点亮藏品', 54, 895);

        const rankOrder = { SSR: 4, SR: 3, R: 2, N: 1 };
        const topLit = [...litCities]
            .sort((a, b) => rankOrder[b.rarity] - rankOrder[a.rarity])
            .slice(0, 8);

        if (!topLit.length) {
            ctx.fillStyle = '#64748b';
            ctx.font = '500 20px "Microsoft YaHei", sans-serif';
            ctx.fillText('暂未点亮城市 — 快在图鉴中点亮你见过的车牌吧！', 54, 948);
        } else {
            topLit.forEach((c, idx) => {
                const col = idx % 4;
                const row = Math.floor(idx / 4);
                const px = 54 + col * 202;
                const py = 918 + row * 78;
                const bg = c.rarity === 'SSR' ? '#b45309' : '#1849b6';
                drawMiniPlateOnCanvas(ctx, px, py, 186, 58, `${c.primary}·${c.shortName}`, bg);
            });
        }

        // 6. 底部已解锁成就与日期签名
        const unlocked = getUnlockedAchievementIds();
        const achText = window.ACHIEVEMENTS
            .filter((a) => unlocked.has(a.id))
            .slice(0, 6)
            .map((a) => `${a.icon}${a.name}`)
            .join('   ');

        ctx.fillStyle = '#94a3b8';
        ctx.font = '600 18px "Microsoft YaHei", sans-serif';
        ctx.fillText(achText ? `已获勋章：${achText}` : '勋章待解锁：街头初遇 · 一线大满贯 · 神牌猎人...', 54, 1118);

        ctx.fillStyle = '#475569';
        ctx.font = '500 16px "Microsoft YaHei", sans-serif';
        ctx.fillText(`中国车牌全图鉴 PlateAtlas CN · 生成日期 ${new Date().toLocaleDateString('zh-CN')}`, 54, 1162);
    }

    function drawMiniPlateOnCanvas(ctx, x, y, w, h, text, bgColor) {
        roundRect(ctx, x, y, w, h, 8, bgColor, '#ffffff', 2);
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 22px "Microsoft YaHei", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(text, x + w / 2, y + h / 2 + 8);
        ctx.textAlign = 'left';
    }

    function roundRect(ctx, x, y, w, h, r, fill, stroke, lineWidth = 1.5) {
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r);
        ctx.closePath();
        if (fill) { ctx.fillStyle = fill; ctx.fill(); }
        if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke(); }
    }

    // ---------------- 模式切换与全局控件绑定 ----------------
    function switchMode(mode) {
        const fromQuiz = state.mode === 'quiz' && mode !== 'quiz';
        state.mode = mode;
        document.querySelectorAll('.mode-tab').forEach((t) => {
            const active = t.dataset.mode === mode;
            t.classList.toggle('active', active);
            t.setAttribute('aria-selected', String(active));
        });

        document.getElementById('panelExplore').classList.toggle('active', mode === 'explore');
        document.getElementById('panelCollect').classList.toggle('active', mode === 'collect');
        document.getElementById('panelQuiz').classList.toggle('active', mode === 'quiz');

        const hintEl = document.getElementById('mapModeHint');
        if (mode === 'explore') {
            hintEl.textContent = '滚轮缩放 · 点击城市查车牌 · 双击空白回全国';
            renderMap(fromQuiz);
        } else if (mode === 'collect') {
            hintEl.textContent = '点亮模式：绿色为已偶遇解锁城市，点击地图可快速查看';
            renderCollectSidebar();
            renderMap(fromQuiz);
        } else if (mode === 'quiz') {
            hintEl.textContent = '挑战模式：观察右侧车牌，竞猜所属城市！';
            if (!state.quiz.current) nextQuizQuestion();
            else renderMap(true);
        }
    }

    function bindGlobalControls() {
        // 模式标签
        document.querySelectorAll('.mode-tab').forEach((btn) => {
            btn.addEventListener('click', () => switchMode(btn.dataset.mode));
        });

        // 品牌点击与返回全国按钮
        document.getElementById('brandReset').addEventListener('click', () => switchProvinceView('ALL'));
        document.getElementById('btnBackNational').addEventListener('click', () => switchProvinceView('ALL'));

        // 主题切换
        document.getElementById('btnThemeToggle').addEventListener('click', () => {
            applyTheme(state.theme === 'dark' ? 'light' : 'dark');
        });

        // 地图右下角工具
        document.getElementById('btnToggleLabels').addEventListener('click', () => {
            const currentlyOn = areLabelsActive();
            state.labelMode = currentlyOn ? 'off' : 'on';
            renderMap(false);
            showToast(state.labelMode === 'on' ? '已开启地图牌号标注' : '已隐藏地图牌号标注');
        });

        document.getElementById('btnZoomIn').addEventListener('click', () => {
            const prevActive = areLabelsActive();
            state.currentZoom = Math.min(35, state.currentZoom * 1.45);
            if (areLabelsActive() !== prevActive) {
                renderMap(false);
            } else {
                state.chart.setOption({ series: [{ zoom: state.currentZoom }] });
            }
        });

        document.getElementById('btnZoomOut').addEventListener('click', () => {
            const prevActive = areLabelsActive();
            state.currentZoom = Math.max(0.85, state.currentZoom / 1.45);
            if (areLabelsActive() !== prevActive) {
                renderMap(false);
            } else {
                state.chart.setOption({ series: [{ zoom: state.currentZoom }] });
            }
        });

        document.getElementById('btnResetZoom').addEventListener('click', () => {
            renderMap(true);
        });

        // 图鉴筛选器与备份导入导出
        document.querySelectorAll('#pokedexFilters .chip').forEach((chip) => {
            chip.addEventListener('click', () => {
                document.querySelectorAll('#pokedexFilters .chip').forEach((c) => c.classList.remove('active'));
                chip.classList.add('active');
                state.pokedexFilter = chip.dataset.filter;
                renderPokedexList();
            });
        });

        document.getElementById('btnExportData').addEventListener('click', () => {
            const blob = new Blob([JSON.stringify({
                app: 'PlateAtlasCN',
                exportedAt: new Date().toISOString(),
                litRecords: state.litRecords
            }, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `车牌图鉴存档_${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            URL.revokeObjectURL(url);
            showToast('已导出 JSON 备份文件');
        });

        const fileInput = document.getElementById('importFileInput');
        document.getElementById('btnImportData').addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
                try {
                    const data = JSON.parse(reader.result);
                    if (data && typeof data.litRecords === 'object') {
                        state.litRecords = { ...state.litRecords, ...data.litRecords };
                        saveStorage();
                        updateAllCountersAndViews();
                        showToast(`导入成功！当前共点亮 ${Object.keys(state.litRecords).length} 座城市`);
                    } else {
                        showToast('存档格式无效');
                    }
                } catch (err) {
                    showToast('读取 JSON 失败');
                }
                fileInput.value = '';
            };
            reader.readAsText(file);
        });

        // 猜牌挑战事件
        document.querySelectorAll('.quiz-mode-switch .chip').forEach((chip) => {
            chip.addEventListener('click', () => {
                document.querySelectorAll('.quiz-mode-switch .chip').forEach((c) => c.classList.remove('active'));
                chip.classList.add('active');
                state.quiz.mode = chip.dataset.qmode;
                nextQuizQuestion();
            });
        });
        document.getElementById('quizDifficulty').addEventListener('change', (e) => {
            state.quiz.difficulty = e.target.value;
            nextQuizQuestion();
        });
        document.getElementById('btnNextQuestion').addEventListener('click', nextQuizQuestion);

        // 海报弹窗事件
        const openPoster = () => {
            document.getElementById('posterModal').classList.remove('hidden');
            renderSharePoster();
        };
        document.getElementById('btnOpenPoster').addEventListener('click', openPoster);
        document.getElementById('btnPosterFromCollect').addEventListener('click', openPoster);
        document.getElementById('btnRefreshPoster').addEventListener('click', renderSharePoster);
        document.getElementById('posterNickname').addEventListener('input', renderSharePoster);

        // 63字符位图短链分享 & 跨端同步事件
        document.getElementById('btnCopyShareLink').addEventListener('click', copyShareShortLink);
        document.getElementById('btnShareLinkFromCollect').addEventListener('click', copyShareShortLink);
        document.getElementById('btnCopyShareFromPoster').addEventListener('click', copyShareShortLink);
        document.getElementById('btnExitShared').addEventListener('click', exitSharedPreview);
        document.getElementById('btnMergeShared').addEventListener('click', mergeSharedIntoOwn);
        window.addEventListener('hashchange', () => {
            if (applyHashShareIfPresent()) {
                switchMode('collect');
                updateAllCountersAndViews();
            }
        });

        // PWA 桌面安装引导
        const installBtn = document.getElementById('btnInstallPwa');
        window.addEventListener('beforeinstallprompt', (e) => {
            e.preventDefault();
            state.deferredInstallPrompt = e;
            installBtn.classList.remove('hidden');
        });
        installBtn.addEventListener('click', async () => {
            if (!state.deferredInstallPrompt) return;
            state.deferredInstallPrompt.prompt();
            const choice = await state.deferredInstallPrompt.userChoice;
            if (choice.outcome === 'accepted') {
                installBtn.classList.add('hidden');
                showToast('🎉 已安装到桌面，地下车库离线也能秒开点亮！');
            }
            state.deferredInstallPrompt = null;
        });

        const closePoster = () => document.getElementById('posterModal').classList.add('hidden');
        document.getElementById('btnClosePoster').addEventListener('click', closePoster);
        document.getElementById('btnCancelPoster').addEventListener('click', closePoster);
        document.getElementById('posterModal').addEventListener('click', (e) => {
            if (e.target.id === 'posterModal') closePoster();
        });

        document.getElementById('btnDownloadPoster').addEventListener('click', () => {
            renderSharePoster();
            const canvas = document.getElementById('posterCanvas');
            const a = document.createElement('a');
            a.href = canvas.toDataURL('image/png');
            a.download = `我的中国车牌点亮图鉴_${new Date().toISOString().slice(0, 10)}.png`;
            a.click();
            showToast('高清海报已开始下载！');
        });
    }

    // ---------------- 工具函数 ----------------
    function shuffle(arr) {
        const copy = [...arr];
        for (let i = copy.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [copy[i], copy[j]] = [copy[j], copy[i]];
        }
        return copy;
    }

    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    // ---------------- 启动入口 ----------------
    loadStorage();
    const enteredSharedMode = applyHashShareIfPresent();
    applyTheme(state.theme);
    renderProvinceRibbon();
    renderExploreSidebar();
    renderCollectSidebar();
    initSearch();
    bindGlobalControls();
    if (enteredSharedMode) {
        switchMode('collect');
    }
    initMap();

    // 注册离线可用 PWA Service Worker
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('./sw.js').catch((err) => {
                console.warn('SW 注册提示:', err);
            });
        });
    }
})();
