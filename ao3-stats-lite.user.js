// ==UserScript==
// @name         AO3 Stats Lite (Via 可用)
// @namespace    local.ao3.stats.lite
// @version      2.9.1
// @description  轻量版 AO3 增强：作品页一次性下载全书 EPUB/HTML/TXT、Kudos/Hits 质量比、阅读时长、章节级字数与耗时、按 tag 与标题屏蔽、屏蔽后自动补满列表页、列表页一键按热度排序。零 GM 依赖，可直接用于 Via 浏览器。
// @author       local
// @license      MIT
// @match        https://archiveofourown.org/*
// @include      https://archiveofourown.org/*
// @include      https://*.archiveofourown.org/*
// @run-at       document-end
// @grant        none
// @noframes
// @note         全部设置与规则保存在本机 localStorage，不读取、不上报任何个人数据；EPUB 在本地打包。
// ==/UserScript==

/* ============================================================================
 * 2.1 的变化
 *   1) 统一入口：右下角一条竖向工具条（下载 / 设置），取代原来那个孤零零的「Aa」。
 *   2) 作品页一键下载：EPUB / HTML / TXT 三种，全部在本地生成，不依赖网络、
 *      也不依赖 AO3 官方下载端点（官方现在把 EPUB/PDF/MOBI 全关了，只剩 HTML）。
 *   3) 设置面板改成从底部滑出的全屏页，手机上更好点。
 *
 * 为什么自己打包 EPUB 而不是调用 AO3 的 /downloads：
 *   AO3 目前只在 HTML 格式开放下载，EPUB/MOBI/PDF 被官方临时停用。
 *   站内那排 download 图标点下去只会给你一个 html 文件。
 * ========================================================================== */
(function () {
	'use strict';

	var VERSION = '2.9.6';
	var LS_CONF = 'ao3sl:conf';
	var LS_BLOCK = 'ao3sl:block';
	var MARK = 'data-aosl';
	var STYLE_ID = 'ao3-stats-lite-style';

	var DEFAULTS = {
		ratio: true,
		readingTime: true,
		chapterStats: true,
		sortBar: true,
		blockFilter: true,
		fillPage: true,
		showBlockedNote: true,
		dark: false,
		uiCN: false,
		serverExclude: true,
		reorder: false,
		wordsPerMinute: 250,
		cjkPerMinute: 350,
		minHits: 20,
		chapterLimit: 400
	};

	var conf = loadConf();
	var rules = [];
	var scanning = false;
	var docking = false;
	var observer = null;

	/* ------------------------------ 存储 ------------------------------ */

	function merge(base, over) {
		var out = {}, k;
		for (k in base) if (Object.prototype.hasOwnProperty.call(base, k)) out[k] = base[k];
		for (k in over) if (Object.prototype.hasOwnProperty.call(over, k) && over[k] !== undefined) out[k] = over[k];
		return out;
	}

	function loadConf() {
		try {
			var raw = localStorage.getItem(LS_CONF);
			var parsed = raw ? JSON.parse(raw) : null;
			return parsed && typeof parsed === 'object' ? merge(DEFAULTS, parsed) : merge(DEFAULTS, {});
		} catch (e) { return merge(DEFAULTS, {}); }
	}

	function saveConf() {
		try { localStorage.setItem(LS_CONF, JSON.stringify(conf)); } catch (e) { }
	}

	function loadBlockText() {
		try { return localStorage.getItem(LS_BLOCK) || ''; } catch (e) { return ''; }
	}

	function saveBlockText(text) {
		try { localStorage.setItem(LS_BLOCK, text); } catch (e) { }
	}

	/* ---------------------------- 工具函数 ---------------------------- */

	function toNum(text) {
		if (text == null) return NaN;
		var n = String(text).replace(/[^\d.]/g, '');
		return n === '' ? NaN : parseFloat(n);
	}

	function fmt(n) {
		if (!isFinite(n)) return '';
		if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'm';
		if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
		return String(Math.round(n));
	}

	function fmtMinutes(mins) {
		if (!isFinite(mins) || mins <= 0) return '';
		if (mins < 1) return '<1 分钟';
		if (mins < 60) return Math.round(mins) + ' 分钟';
		var h = Math.floor(mins / 60);
		var m = Math.round(mins % 60);
		return h + ' 小时' + (m ? ' ' + m + ' 分' : '');
	}

	function qualityRatio(kudos, hits) {
		if (!isFinite(kudos) || !isFinite(hits) || hits < conf.minHits) return null;
		var prior = 0.05;
		var weight = 300;
		return { raw: kudos / hits, smoothed: (kudos + weight * prior) / (hits + weight) };
	}

	function ratioTier(r) {
		if (r >= 0.10) return 'high';
		if (r >= 0.05) return 'mid';
		return 'low';
	}

	var CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

	function countText(txt) {
		var t = String(txt || '');
		var cjk = (t.match(CJK_RE) || []).length;
		var rest = t.replace(CJK_RE, ' ');
		var words = rest.split(/\s+/).filter(function (w) { return w && /[A-Za-z0-9]/.test(w); }).length;
		return { cjk: cjk, words: words };
	}

	function estMinutes(c) {
		var wpm = conf.wordsPerMinute > 0 ? conf.wordsPerMinute : 250;
		var cpm = conf.cjkPerMinute > 0 ? conf.cjkPerMinute : 350;
		return c.words / wpm + c.cjk / cpm;
	}

	function escapeXml(s) {
		return String(s == null ? '' : s)
			.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;').replace(/'/g, '&apos;');
	}

	function safeName(s) {
		return String(s || 'ao3-work')
			.replace(/[\\/:*?"<>|\r\n\t]/g, '_')
			.replace(/\s+/g, ' ')
			.trim().slice(0, 90) || 'ao3-work';
	}

	/* --------------------------- 屏蔽规则 --------------------------- */

	var RULE_TYPES = ['tag', 'author', 'lang', 'title', 'summary'];

	function makeRule(type, val) {
		var rule = { type: type, raw: val, re: null, low: String(val).toLowerCase() };
		var m = String(val).match(/^\/(.*)\/([a-z]*)$/);
		if (m) {
			try { rule.re = new RegExp(m[1], m[2] || 'i'); } catch (e) { rule.re = null; }
		}
		return rule;
	}

	// 保留原始行，方便界面里一条条删
	function parseRuleLines(text) {
		var out = [];
		String(text || '').split(/\r?\n/).forEach(function (line) {
			var l = line.trim();
			if (!l) return;
			if (l.charAt(0) === '#') { out.push({ raw: line, rule: null }); return; }
			var idx = l.indexOf(':');
			if (idx < 1) return;
			var type = l.slice(0, idx).trim().toLowerCase();
			var val = l.slice(idx + 1).trim();
			if (!val || RULE_TYPES.indexOf(type) < 0) return;
			out.push({ raw: type + ':' + val, rule: makeRule(type, val) });
		});
		return out;
	}

	function parseRules(text) {
		var out = [];
		parseRuleLines(text).forEach(function (e) { if (e.rule) out.push(e.rule); });
		return out;
	}

	// 用户只输 tag 名就够了；写 author:xxx 也能认，斜杠包裹的自动当正则
	function normalizeRuleInput(raw) {
		var v = String(raw == null ? '' : raw).trim();
		if (!v) return '';
		var m = v.match(/^(tag|author|lang|title|summary)\s*[:：]\s*(.+)$/i);
		if (m) return m[1].toLowerCase() + ':' + m[2].trim();
		return 'tag:' + v;
	}

	function chipLabel(rule) {
		if (rule.type === 'tag') return rule.raw;
		var map = { author: '作者', lang: '语言', title: '标题', summary: '简介' };
		return (map[rule.type] || rule.type) + '：' + rule.raw;
	}

	function reloadRules() {
		rules = parseRules(loadBlockText());
		return rules.length;
	}

	function matchRule(rule, text) {
		if (!text) return false;
		if (rule.re) return rule.re.test(text);
		return String(text).toLowerCase().indexOf(rule.low) >= 0;
	}

	/* ---------------------------- 样式 ---------------------------- */

	var ICON_DOWN = '<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v11"/><path d="M7 10l5 5 5-5"/><path d="M4 20h16"/></svg>';
	var ICON_GEAR = '<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7h18"/><circle cx="9" cy="7" r="2.2"/><path d="M3 17h18"/><circle cx="15" cy="17" r="2.2"/></svg>';

	function injectStyle() {
		if (document.getElementById(STYLE_ID)) return;
		var css = [
			// —— 列表徽标 ——
			'[' + MARK + '-ratio]{display:inline-block;margin-left:6px;padding:0 5px;',
			'border-radius:4px;font-size:0.82em;font-weight:600;line-height:1.5;',
			'vertical-align:baseline;cursor:help;white-space:nowrap}',
			'[' + MARK + '-ratio="high"]{background:#e8f5e9;color:#1b5e20}',
			'[' + MARK + '-ratio="mid"]{background:#fff8e1;color:#8d6e00}',
			'[' + MARK + '-ratio="low"]{background:#eceff1;color:#546e7a}',
			'[' + MARK + '-time]{margin-left:6px;color:#666;font-size:0.9em;white-space:nowrap}',
			'[' + MARK + '-chstat]{display:inline-block;margin-left:8px;padding:1px 6px;',
			'border-radius:4px;background:#f0f4ff;color:#3b5bdb;font-size:0.78em;',
			'font-weight:600;white-space:nowrap}',

			// —— 排序条 ——
			'#aosl-sortbar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;',
			'margin:8px 0 10px;padding:8px;border-radius:8px;background:#f7f7f9;',
			'border:1px solid #e3e3e8;font-size:13px}',
			'#aosl-sortbar .aosl-sortlabel{color:#666;margin-right:2px}',
			'#aosl-sortbar button{all:unset;cursor:pointer;padding:6px 11px;border-radius:15px;',
			'background:#fff;border:1px solid #d9d9e0;color:#333;line-height:1.3;-webkit-tap-highlight-color:transparent}',
			'#aosl-sortbar button:active{background:#eef2ff}',
			'#aosl-sortbar button[data-active="1"]{background:#990000;border-color:#990000;color:#fff}',
			'#aosl-sortbar button[disabled]{opacity:.45}',
			'#aosl-sortbar .aosl-status{display:flex;align-items:center;gap:8px;width:100%;',
			'box-sizing:border-box;padding:7px 10px;border-radius:7px;background:#fff4e5;',
			'border:1px solid #ffd8a8;color:#8a4b00;font-size:13px}',
			'#aosl-sortbar .aosl-status>span{flex:1 1 auto;min-width:0}',
			'#aosl-sortbar .aosl-status button{all:unset;padding:4px 10px;border-radius:12px;',
			'background:#fff;border:1px solid #ffd8a8;color:#8a4b00;font-size:13px;',
			'cursor:pointer;-webkit-tap-highlight-color:transparent}',

			'#aosl-blocked-note{margin:6px 0;padding:6px 10px;border-radius:5px;',
			'background:#fff4e5;border:1px solid #ffd8a8;color:#8a4b00;font-size:13px}',

			'#aosl-more-fill{display:block;width:100%;box-sizing:border-box;margin:10px 0;',
			'padding:12px;border:1px solid #d6d6de;border-radius:8px;background:#fff;',
			'color:#c00;font-size:15px;font-weight:600;line-height:1.2;text-align:center;cursor:pointer}',

			// —— 左下角常驻翻页 ——
			'#aosl-pagenav{position:fixed;left:10px;bottom:96px;z-index:99989;',
			'display:flex;flex-direction:column;gap:8px;align-items:stretch}',
			'#aosl-pagenav a.aosl-pn{display:block;padding:10px 14px;border-radius:22px;',
			'background:rgba(255,255,255,.96);border:1px solid #e0e0e6;',
			'box-shadow:0 2px 8px rgba(0,0,0,.16);color:#272727;font-size:14px;',
			'font-weight:600;line-height:1.2;text-align:center;text-decoration:none;white-space:nowrap}',

			// —— 右下角竖向工具条 ——
			'#aosl-dock{position:fixed;right:12px;bottom:92px;z-index:99990;',
			'display:flex;flex-direction:column;gap:10px;align-items:flex-end}',
			'#aosl-dock .aosl-tool{width:46px;height:46px;border-radius:50%;border:none;',
			'display:flex;align-items:center;justify-content:center;cursor:pointer;',
			'box-shadow:0 3px 10px rgba(0,0,0,.26);-webkit-tap-highlight-color:transparent;',
			'padding:0;transition:transform .12s ease}',
			'#aosl-dock .aosl-tool:active{transform:scale(.9)}',
			'#aosl-dock .aosl-tool.dl{background:#990000;color:#fff}',
			'#aosl-dock .aosl-tool.cfg{background:#fff;color:#555;border:1px solid #ddd}',

			// —— 下载面板（从底部滑出，和设置面板同一套骨架） ——
			'#aosl-dl{position:fixed;left:0;right:0;bottom:0;z-index:99993;background:#fff;',
			'border-radius:16px 16px 0 0;box-shadow:0 -4px 24px rgba(0,0,0,.25);',
			'padding:14px 16px 28px;box-sizing:border-box;font-size:14px;color:#222}',
			'#aosl-dl{padding-bottom:calc(28px + env(safe-area-inset-bottom,0px))}',
			'#aosl-dl .aosl-dl-head{display:flex;align-items:center;justify-content:space-between;',
			'margin-bottom:12px}',
			'#aosl-dl .aosl-dl-head b{font-size:16px;color:#990000}',
			'#aosl-dl .aosl-dl-head button{all:unset;padding:6px 10px;color:#666;font-size:14px;cursor:pointer}',
			'#aosl-dl .aosl-dl-info{display:flex;align-items:baseline;gap:8px;min-width:0;',
			'margin-bottom:14px;font-size:15px;color:#222}',
			'#aosl-dl .aosl-dl-info span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
			'#aosl-dl .aosl-dl-info em{flex:none;font-style:normal;color:#8a8a90;font-size:13px}',
			'#aosl-dl .aosl-dl-row{display:flex;gap:10px}',
			'#aosl-dl button.aosl-fmt{flex:1 1 0;min-width:0;box-sizing:border-box;',
			'display:flex;align-items:center;justify-content:center;',
			'padding:14px 4px;border-radius:10px;border:1px solid #e0e0e6;background:#fafafc;',
			'font-size:15px;font-weight:700;line-height:1.2;color:#990000;cursor:pointer;',
			'-webkit-tap-highlight-color:transparent}',
			'#aosl-dl button.aosl-fmt:active{background:#eef2ff}',
			'#aosl-dl button.aosl-fmt[disabled]{opacity:.45}',

			// —— 设置：底部弹层 ——
			'#aosl-mask{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:99994}',
			'#aosl-sheet{position:fixed;left:0;right:0;bottom:0;z-index:99995;',
			'background:#fff;border-radius:16px 16px 0 0;max-height:88vh;display:flex;',
			'flex-direction:column;box-shadow:0 -4px 24px rgba(0,0,0,.25);box-sizing:border-box}',
			'#aosl-sheet .aosl-sh-head{display:flex;align-items:center;justify-content:space-between;',
			'padding:14px 16px 10px;border-bottom:1px solid #eee;flex:none}',
			'#aosl-sheet .aosl-sh-head b{font-size:16px;color:#990000}',
			'#aosl-sheet .aosl-sh-head button{all:unset;padding:6px 10px;color:#666;font-size:14px;cursor:pointer}',
			'#aosl-sheet .aosl-sh-body{overflow:auto;padding:6px 16px 10px;flex:1 1 auto}',
			'#aosl-sheet .aosl-sh-foot{flex:none;padding:10px 16px 16px;border-top:1px solid #eee;',
			'display:flex;gap:10px}',
			'#aosl-sheet .aosl-sh-foot button{flex:1;padding:11px;border-radius:9px;border:1px solid #ccc;',
			'background:#f5f5f5;font-size:15px;cursor:pointer}',
			'#aosl-sheet .aosl-sh-foot button.primary{background:#990000;border-color:#990000;color:#fff}',
			'#aosl-sheet .aosl-sep{height:1px;background:#e8e8ec;margin:18px 0 6px}',
			'#aosl-sheet label{display:flex;align-items:center;gap:10px;padding:9px 0;',
			'font-size:15px;color:#222;border-bottom:1px solid #f4f4f6}',
			'#aosl-sheet input[type="checkbox"]{width:18px;height:18px;flex:none}',
			'#aosl-sheet .aosl-row{display:flex;align-items:center;justify-content:space-between;',
			'gap:10px;padding:9px 0;font-size:15px;border-bottom:1px solid #f4f4f6}',
			'#aosl-sheet input[type="number"]{width:80px;padding:6px 8px;border:1px solid #ccc;',
			'border-radius:6px;font-size:15px;text-align:right}',
			'#aosl-sheet textarea{width:100%;box-sizing:border-box;min-height:130px;padding:10px;',
			'margin-top:8px;border:1px solid #ccc;border-radius:8px;font-family:monospace;',
			'font-size:13px;line-height:1.6}',
			'#aosl-sheet .aosl-chips{margin:6px 0 10px}',
			'#aosl-sheet .aosl-chip{display:inline-flex;align-items:center;gap:6px;padding:5px 6px 5px 11px;',
			'border-radius:14px;background:#eef2ff;border:1px solid #d6e0ff;color:#3b5bdb;',
			'font-size:14px;margin:0 6px 6px 0;max-width:100%}',
			'#aosl-sheet .aosl-chip>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:62vw}',
			'#aosl-sheet .aosl-chip button{all:unset;width:19px;height:19px;flex:none;line-height:19px;',
			'text-align:center;border-radius:10px;background:#d6e0ff;color:#3b5bdb;font-size:15px;cursor:pointer}',
			'#aosl-sheet .aosl-add{display:flex;gap:8px}',
			'#aosl-sheet .aosl-add input{flex:1;min-width:0;box-sizing:border-box;padding:11px 12px;',
			'border:1px solid #ccc;border-radius:8px;font-size:15px}',
			'#aosl-sheet .aosl-add button{flex:none;padding:0 18px;border-radius:8px;border:none;',
			'background:#990000;color:#fff;font-size:15px;font-weight:700;cursor:pointer}',

			// —— 选中文字后浮出的屏蔽按钮 ——
			'#aosl-selbar{position:fixed;left:50%;bottom:204px;transform:translateX(-50%);z-index:99996;',
			'display:flex;align-items:center;gap:4px;background:rgba(22,22,24,.94);',
			'border-radius:22px;padding:5px 5px 5px 15px;box-shadow:0 6px 20px rgba(0,0,0,.4);',
			'max-width:88vw}',
			'#aosl-selbar button.do{all:unset;color:#fff;font-size:14px;line-height:1.4;',
			'padding:9px 2px;cursor:pointer;max-width:70vw;overflow:hidden;',
			'text-overflow:ellipsis;white-space:nowrap}',
			'#aosl-selbar button.x{all:unset;flex:none;width:26px;height:26px;line-height:26px;',
			'text-align:center;border-radius:13px;background:rgba(255,255,255,.15);',
			'color:#ddd;font-size:15px;cursor:pointer}',

			// —— 轻提示 ——
			'#aosl-toast{position:fixed;left:50%;bottom:215px;transform:translateX(-50%);',
			'z-index:99999;background:rgba(0,0,0,.82);color:#fff;padding:10px 16px;',
			'border-radius:20px;font-size:13px;max-width:80vw;text-align:center;line-height:1.5}',

			// —— 深色 ——
			'.aosl-dark [' + MARK + '-time]{color:#bbb}',
			'.aosl-dark [' + MARK + '-ratio="high"]{background:#1b3a1f;color:#a5d6a7}',
			'.aosl-dark [' + MARK + '-ratio="mid"]{background:#3a3320;color:#ffe082}',
			'.aosl-dark [' + MARK + '-ratio="low"]{background:#2b2f31;color:#b0bec5}',
			'.aosl-dark [' + MARK + '-chstat]{background:#1e2536;color:#9db4ff}',
			'.aosl-dark #aosl-sortbar{background:#20232a;border-color:#333844}',
			'.aosl-dark #aosl-sortbar button{background:#2a2e37;border-color:#3d434f;color:#ddd}',
			'.aosl-dark #aosl-sortbar .aosl-status{background:#3a3320;border-color:#6b5a30;color:#ffe082}',
			'.aosl-dark #aosl-sortbar .aosl-status button{background:#2a2e37;border-color:#6b5a30;color:#ffe082}',
			'.aosl-dark #aosl-dl{background:#1e2229;color:#e6e6e6}',
			'.aosl-dark #aosl-dl button.aosl-fmt{background:#2a2e37;border-color:#3d434f;color:#ff9a9a}',
			'.aosl-dark #aosl-sheet{background:#1e2229;color:#e6e6e6}',
			'.aosl-dark #aosl-sheet label,.aosl-dark #aosl-sheet .aosl-row{color:#e6e6e6;border-color:#2b2f38}',
			'.aosl-dark #aosl-sheet .aosl-sep{background:#32363f}',
			'.aosl-dark #aosl-sheet .aosl-chip{background:#1e2536;border-color:#2d3a5c;color:#9db4ff}',
			'.aosl-dark #aosl-sheet .aosl-chip button{background:#2d3a5c;color:#c5d4ff}',
			'.aosl-dark #aosl-sheet .aosl-add input{background:#2a2e37;border-color:#3d434f;color:#e6e6e6}',
			'.aosl-dark #aosl-sheet textarea,.aosl-dark #aosl-sheet input[type="number"]{',
			'background:#2a2e37;border-color:#3d434f;color:#e6e6e6}',
			'.aosl-dark #aosl-dock .aosl-tool.cfg{background:#2a2e37;color:#ddd;border-color:#3d434f}',
			'.aosl-dark #aosl-pagenav a.aosl-pn{background:rgba(40,42,48,.96);color:#e6e6e6;border-color:#3d434f}',
			'.aosl-dark #aosl-more-fill{background:#22252c;border-color:#3d434f;color:#ff8a80}',

			// —— 夜间模式：把 AO3 页面本体也压暗 ——
			'html.aosl-dark,.aosl-dark body{background:#15151a !important;color:#dcdce2}',
			'.aosl-dark #header,.aosl-dark #footer,.aosl-dark .region,.aosl-dark .group,',
			'.aosl-dark #main .region{background:#1e1e25 !important;color:#dcdce2}',
			'.aosl-dark #header{background:#241a1a !important}',
			'.aosl-dark #header a,.aosl-dark #footer a,.aosl-dark #header .heading a{color:#ececf2 !important}',
			'.aosl-dark a,.aosl-dark a:link,.aosl-dark a:visited{color:#9db8ff}',
			'.aosl-dark h1,.aosl-dark h2,.aosl-dark h3,.aosl-dark h4,.aosl-dark h5{color:#eeeef4}',
			'.aosl-dark .userstuff,.aosl-dark .chapter,.aosl-dark #workskin{background:transparent !important;color:#dcdce2}',
			'.aosl-dark blockquote.userstuff,.aosl-dark .notes{background:#20202a !important;border-color:#35353f !important;color:#cfcfd8}',
			'.aosl-dark hr{border-color:#35353f}',
			'.aosl-dark input,.aosl-dark select,.aosl-dark textarea{background:#23232c;color:#dcdce2;border-color:#3a3a46}',
			'.aosl-dark li.blurb,.aosl-dark .blurb,.aosl-dark .work{border-color:#35353f !important}',
			'.aosl-dark .tag,.aosl-dark .tags a{background:#282832;color:#c9c9d2;border-color:#35353f}',
			'.aosl-dark .pagination li a,.aosl-dark .pagination li span{background:#23232c !important;border-color:#3a3a46 !important;color:#dcdce2 !important}',
			'.aosl-dark .meta,.aosl-dark .datetime,.aosl-dark .stats{color:#a9a9b4}',
			'.aosl-dark img{filter:brightness(.92)}',
			'.aosl-dark table,.aosl-dark td,.aosl-dark th{border-color:#35353f}'
		].join('');
		var el = document.createElement('style');
		el.id = STYLE_ID;
		el.textContent = css;
		(document.head || document.documentElement).appendChild(el);
	}

	/* --------------------------- 列表条目处理 --------------------------- */

	function getStat(blurb, cls) {
		var dd = blurb.querySelector('dl.stats dd.' + cls + ', dl.stats dt.' + cls);
		if (!dd) return NaN;
		if (dd.tagName === 'DT' && dd.nextElementSibling) dd = dd.nextElementSibling;
		return toNum(dd.textContent);
	}

	function getTextField(blurb, type) {
		var el;
		if (type === 'author') {
			el = blurb.querySelector('.byline a[rel="author"]') ||
				blurb.querySelector('.byline .author a') ||
				blurb.querySelector('.creator a');
			return el ? el.textContent.trim() : '';
		}
		if (type === 'lang') {
			el = blurb.querySelector('.language');
			return el ? el.textContent.trim() : '';
		}
		if (type === 'title') {
			el = blurb.querySelector('.heading a') || blurb.querySelector('h4.heading');
			return el ? el.textContent.trim() : '';
		}
		if (type === 'summary') {
			el = blurb.querySelector('blockquote.summary') || blurb.querySelector('.summary');
			return el ? el.textContent.trim() : '';
		}
		return '';
	}

	function tagTextOf(blurb) {
		var items = blurb.querySelectorAll('.tags li');
		if (!items.length) return '';
		var out = [];
		for (var i = 0; i < items.length; i++) out.push(items[i].textContent.trim());
		return out.join(' | ');
	}

	// tag 规则不只看 tag 列表：标题里出现同样的词也算命中。
	// 用户想的是「我不想要这个词」，不是「只在这个字段里屏蔽」。
	function keywordText(blurb) {
		var tags = tagTextOf(blurb);
		var title = getTextField(blurb, 'title');
		if (!tags && !title) return '';
		return tags + '\u0001' + title;
	}

	function matchBlock(blurb) {
		if (!conf.blockFilter || !rules.length) return null;
		var cache = {};
		for (var i = 0; i < rules.length; i++) {
			var r = rules[i];
			if (!cache[r.type]) {
				cache[r.type] = r.type === 'tag' ? keywordText(blurb) : getTextField(blurb, r.type);
			}
			if (matchRule(r, cache[r.type])) return r;
		}
		return null;
	}

	function decorate(blurb) {
		if (!blurb) return;

		// 屏蔽判定每次都要跑：用户随时可能加/删规则，不能只判一次
		var hit = matchBlock(blurb);
		if (hit) {
			blurb.style.display = 'none';
			blurb.setAttribute(MARK + '-blocked', hit.type + ':' + hit.raw);
			return;
		}
		if (blurb.getAttribute(MARK + '-blocked')) {
			blurb.style.display = '';
			blurb.removeAttribute(MARK + '-blocked');
		}

		// 下面的装饰只做一次，否则徽标会重复堆
		if (blurb.getAttribute(MARK + '-done')) return;
		var statsDl = blurb.querySelector('dl.stats');
		if (!statsDl) { blurb.setAttribute(MARK + '-done', '1'); return; }

		var words = getStat(blurb, 'words');
		var kudos = getStat(blurb, 'kudos');
		var hits = getStat(blurb, 'hits');

		if (isFinite(kudos)) blurb.setAttribute(MARK + '-k', String(kudos));
		if (isFinite(hits)) blurb.setAttribute(MARK + '-h', String(hits));

		var anchor = statsDl.querySelector('dd.words') || statsDl.querySelector('dd.chapters') || statsDl.querySelector('dd');
		var insertAfter = anchor ? (anchor.tagName === 'DD' ? anchor : anchor.nextElementSibling) : null;

		if (conf.readingTime && isFinite(words) && words > 0) {
			var mins = words / (conf.wordsPerMinute > 0 ? conf.wordsPerMinute : 250);
			var span = document.createElement('span');
			span.setAttribute(MARK + '-time', '1');
			span.textContent = '· 约 ' + fmtMinutes(mins);
			span.title = '按每分钟 ' + conf.wordsPerMinute + ' 词估算（' + fmt(words) + ' 词）';
			if (insertAfter && insertAfter.parentNode) {
				insertAfter.parentNode.insertBefore(span, insertAfter.nextSibling);
			} else {
				statsDl.appendChild(span);
			}
		}

		var q = conf.ratio ? qualityRatio(kudos, hits) : null;
		if (q) {
			var badge = document.createElement('span');
			badge.setAttribute(MARK + '-ratio', ratioTier(q.smoothed));
			badge.textContent = (q.smoothed * 100).toFixed(1) + '%';
			badge.title = 'Kudos/Hits = ' + kudos + '/' + hits +
				'（原始 ' + (q.raw * 100).toFixed(1) + '%，已做小样本平滑）';
			var hitsDd = statsDl.querySelector('dd.hits');
			if (hitsDd && hitsDd.parentNode === statsDl) {
				statsDl.insertBefore(badge, hitsDd.nextSibling);
			} else if (insertAfter && insertAfter.parentNode) {
				insertAfter.parentNode.insertBefore(badge, insertAfter.nextSibling);
			} else {
				statsDl.appendChild(badge);
			}
		}

		blurb.setAttribute(MARK + '-done', '1');
	}

	function readCachedStat(li, which) {
		var v = li.getAttribute(MARK + '-' + which);
		if (v !== null) return parseFloat(v);
		return getStat(li, which === 'k' ? 'kudos' : 'hits');
	}

	function reorderList() {
		if (!conf.reorder) return;
		document.querySelectorAll('ol.index.group').forEach(function (list) {
			var items = Array.prototype.slice.call(list.children).filter(function (li) {
				return li.classList && (li.classList.contains('blurb') || li.classList.contains('work'));
			}).filter(function (li) { return li.style.display !== 'none'; });
			if (items.length < 2) return;

			var keyed = items.map(function (li, i) {
				var q = qualityRatio(readCachedStat(li, 'k'), readCachedStat(li, 'h'));
				return { li: li, score: q ? q.smoothed : -1, i: i };
			});
			keyed.sort(function (a, b) {
				if (b.score !== a.score) return b.score - a.score;
				return a.i - b.i;
			});

			var anchor = items[items.length - 1].nextSibling;
			var frag = document.createDocumentFragment();
			keyed.forEach(function (k) { frag.appendChild(k.li); });
			list.insertBefore(frag, anchor);
			list.setAttribute(MARK + '-sorted', '1');
		});
	}

	/* --------------------------- 章节级统计 --------------------------- */

	function chapterScan() {
		if (!conf.chapterStats) return;
		var box = document.getElementById('chapters');
		if (!box) return;
		var chapters = box.querySelectorAll('.chapter');
		if (!chapters.length) return;

		var limit = Math.min(chapters.length, conf.chapterLimit);
		for (var i = 0; i < limit; i++) {
			var ch = chapters[i];
			if (ch.getAttribute(MARK + '-chdone')) continue;
			var body = chapterBodyNode(ch);
			if (!body) continue;

			var c = countText(body.textContent);
			if (c.cjk + c.words < 1) { ch.setAttribute(MARK + '-chdone', '1'); continue; }

			var mins = estMinutes(c);
			var span = document.createElement('span');
			span.setAttribute(MARK + '-chstat', '1');
			span.textContent = (c.cjk ? c.cjk + ' 字' : fmt(c.words) + ' 词') + ' · 约 ' + fmtMinutes(mins);
			span.title = c.cjk
				? ('中文 ' + c.cjk + ' 字，按每分钟 ' + conf.cjkPerMinute + ' 字估算' +
					(c.words ? '；另含西文 ' + c.words + ' 词' : ''))
				: (c.words + ' 词，按每分钟 ' + conf.wordsPerMinute + ' 词估算');

			var title = ch.querySelector('h3.title') || ch.querySelector('.chapter.preface h3');
			var holder = title || ch;
			// 脚本被注入两次、或旧版和新版同时在跑时，同一个标题下会叠两个胶囊，这里挡掉
			if (holder.querySelector('[' + MARK + '-chstat]')) {
				ch.setAttribute(MARK + '-chdone', '1');
				continue;
			}
			if (title) title.appendChild(span);
			else ch.insertBefore(span, ch.firstChild);

			ch.setAttribute(MARK + '-chdone', '1');
		}
	}

	/* --------------------------- 一键排序条 --------------------------- */

	var SORTS = [
		{ key: 'kudos_count', label: 'Kudos' },
		{ key: 'hits', label: '点击' },
		{ key: 'bookmarks_count', label: '收藏' },
		{ key: 'comments_count', label: '评论' },
		{ key: 'word_count', label: '字数' },
		{ key: 'revised_at', label: '最新' }
	];

	function currentSort() {
		try {
			var u = new URL(location.href);
			return u.searchParams.get('work_search[sort_column]') || '';
		} catch (e) { return ''; }
	}

	function sortUrl(col) {
		var u = new URL(location.href);
		u.searchParams.set('work_search[sort_column]', col);
		u.searchParams.set('work_search[sort_direction]', 'desc');
		u.searchParams.delete('page'); // 换了排序就回第一页，否则页码对不上结果
		return u.href;
	}

	function setActiveSort(col) {
		var bar = document.getElementById('aosl-sortbar');
		if (!bar) return;
		var bs = bar.querySelectorAll('button[data-sort]');
		for (var i = 0; i < bs.length; i++) {
			if (bs[i].getAttribute('data-sort') === col) bs[i].setAttribute('data-active', '1');
			else bs[i].removeAttribute('data-active');
		}
	}

	var sortBusy = false;

	// 排序要 AO3 现算，热门大圈子可能要几十秒。整页跳过去就只剩白屏，
	// 所以这里改成同源拉取，把列表原地换掉，期间页面不白、进度可见、还能取消。
	function applySort(col) {
		if (sortBusy) return;
		var url = sortUrl(col);
		var bar = document.getElementById('aosl-sortbar');
		if (!bar || typeof fetch !== 'function') { location.href = url; return; }

		sortBusy = true;
		var stale = bar.querySelectorAll('.aosl-status');
		for (var s = 0; s < stale.length; s++) {
			if (stale[s].parentNode) stale[s].parentNode.removeChild(stale[s]);
		}
		var buttons = bar.querySelectorAll('button[data-sort]');
		for (var i = 0; i < buttons.length; i++) buttons[i].disabled = true;

		var status = document.createElement('div');
		status.className = 'aosl-status';
		var msg = document.createElement('span');
		msg.textContent = '正在向 AO3 请求排序…';
		var act = document.createElement('button');
		act.type = 'button';
		act.textContent = '取消';
		status.appendChild(msg);
		status.appendChild(act);
		bar.appendChild(status);

		var ctrl = null;
		try { if (typeof AbortController === 'function') ctrl = new AbortController(); } catch (e) { }
		var timer = null;
		var slowTimer = null;
		var done = false;

		function restore() {
			sortBusy = false;
			if (timer) { clearTimeout(timer); timer = null; }
			if (slowTimer) { clearTimeout(slowTimer); slowTimer = null; }
			for (var j = 0; j < buttons.length; j++) buttons[j].disabled = false;
		}

		function dropStatus() {
			if (status.parentNode) status.parentNode.removeChild(status);
		}

		function fail(text) {
			if (done) return;
			done = true;
			restore();
			msg.textContent = text;
			act.textContent = '重试';
			act.onclick = function () { dropStatus(); applySort(col); };
			var direct = document.createElement('button');
			direct.type = 'button';
			direct.textContent = '直接打开';
			direct.onclick = function () { location.href = url; };
			status.appendChild(direct);
		}

		function succeed() {
			if (done) return;
			done = true;
			restore();
			dropStatus();
			setActiveSort(col);
			try { history.replaceState(null, '', url); } catch (e) { }
			resetFill();                 // 列表整个换掉了，补页从新的第一页重新开始
			try { scan(); } catch (e) { }
		}

		act.onclick = function () {
			if (ctrl) { try { ctrl.abort(); } catch (e) { } }
			if (!done) { done = true; restore(); dropStatus(); }
		};

		timer = setTimeout(function () {
			if (ctrl) { try { ctrl.abort(); } catch (e) { } }
			fail('等太久了，AO3 还没算完');
		}, 60000);

		slowTimer = setTimeout(function () {
			if (!done) msg.textContent = '还在算，AO3 处理大结果集比较慢';
		}, 8000);

		fetch(url, {
			credentials: 'same-origin',
			cache: 'no-store',
			signal: ctrl ? ctrl.signal : undefined
		}).then(function (r) {
			if (!r.ok) throw new Error('HTTP ' + r.status);
			return r.text();
		}).then(function (html) {
			if (done) return;
			if (isCfBlock(html)) throw new Error(CF_TIP);
			var doc = new DOMParser().parseFromString(html, 'text/html');
			var fresh = doc.querySelector('ol.index.group') || doc.querySelector('ol.work.index');
			if (!fresh) throw new Error('AO3 没返回列表');
			var old = document.querySelector('ol.index.group') || document.querySelector('ol.work.index');
			if (!old || !old.parentNode) throw new Error('找不到当前列表');

			old.parentNode.replaceChild(document.importNode(fresh, true), old);

			var freshPag = doc.querySelector('ol.pagination');
			var oldPag = document.querySelector('ol.pagination');
			if (freshPag && oldPag && oldPag.parentNode) {
				oldPag.parentNode.replaceChild(document.importNode(freshPag, true), oldPag);
			} else if (!freshPag && oldPag && oldPag.parentNode) {
				oldPag.parentNode.removeChild(oldPag);
			}

			succeed();
		}).catch(function (e) {
			if (done) return;
			if (e && e.name === 'AbortError') { done = true; restore(); dropStatus(); return; }
			fail('排序失败：' + (e && e.message ? e.message : '网络错误'));
		});
	}

	function buildSortBar() {
		if (!conf.sortBar) return;
		if (document.getElementById('aosl-sortbar')) return;

		var list = document.querySelector('ol.index.group') || document.querySelector('ol.work.index');
		if (!list || !list.parentNode) return;
		if (list.querySelectorAll('li.blurb').length < 2) return;

		var bar = document.createElement('div');
		bar.id = 'aosl-sortbar';

		var active = currentSort();
		SORTS.forEach(function (s) {
			var b = document.createElement('button');
			b.type = 'button';
			b.textContent = s.label;
			b.setAttribute('data-sort', s.key);
			if (active === s.key) b.setAttribute('data-active', '1');
			b.addEventListener('click', function () { applySort(s.key); });
			bar.appendChild(b);
		});

		list.parentNode.insertBefore(bar, list);
		bar.setAttribute(MARK + '-sortbar', '1');
	}

	/* --------------------------- 屏蔽后补满列表页 --------------------------- */

	// 屏蔽是按条目独立生效的：AO3 给你 20 条，你屏蔽掉 15 条，这页就只剩 5 条。
	// 排序换成 kudos 之后更糟——高分文集中在前面，往往整页都被规则吃掉。
	// 所以这里往后再抓几页，把没被屏蔽的条目补进来，直到这页重新变满。

	var FILL_MAX = 12;         // 一次最多往后补几页，别把 AO3 轰垮
	var fillBusy = false;
	var fillTried = {};
	var fillCount = 0;

	function isBlurb(node) {
		return !!node && node.nodeType === 1 && !!node.classList &&
			(node.classList.contains('blurb') || node.classList.contains('work'));
	}

	function listItems(list) {
		var out = [];
		for (var i = 0; i < list.children.length; i++) {
			if (isBlurb(list.children[i])) out.push(list.children[i]);
		}
		return out;
	}

	function visibleCount(list) {
		var items = listItems(list), n = 0;
		for (var i = 0; i < items.length; i++) if (items[i].style.display !== 'none') n++;
		return n;
	}

	function nextHref(doc) {
		var pag = doc.querySelector('ol.pagination');
		if (!pag) return '';
		var nx = pag.querySelector('li.next a');
		if (!nx) return '';
		var h = nx.getAttribute('href');
		if (!h) return '';
		try { return new URL(h, location.href).href; } catch (e) { return ''; }
	}

	function pageNo() {
		try {
			var u = new URL(location.href);
			return parseInt(u.searchParams.get('page'), 10) || 1;
		} catch (e) { return 1; }
	}

	// 补过页之后，「下一页」必须指向真正还没看的那一页，
	// 否则用户点一次就会撞上刚刚已经补进来的内容。
	// 数字页码在补过页之后就失去意义了（第 2 页的内容已经并进第 1 页），
	// 一律藏掉，只留「上一页 / 下一页」，避免用户点进已经被读过的那一页。
	// 注意 AO3 用的 class 是 previous / next，不是 prev。
	function syncPagination(nextUrl) {
		var ps = document.querySelectorAll('ol.pagination, ul.pagination');
		for (var i = 0; i < ps.length; i++) {
			var nx = ps[i].querySelector('li.next a');
			if (nx) {
				var host = nx.parentNode;
				if (nextUrl) {
					nx.setAttribute('href', nextUrl);
				} else if (host && host.parentNode) {
					host.parentNode.removeChild(host);
				}
			}
			if (fillCount > 0) {
				var lis = ps[i].querySelectorAll('li');
				for (var j = 0; j < lis.length; j++) {
					var li = lis[j];
					// 上一页 / 下一页保留，其余（纯数字页码、… 省略号）一律藏掉
					if (li.classList.contains('next') ||
						li.classList.contains('previous') ||
						li.classList.contains('prev')) continue;
					if (li.querySelector('a')) li.style.display = 'none';
				}
			}
			if (nextUrl && fillCount > 0) {
				var cur = ps[i].querySelector('li.current');
				if (cur) cur.textContent = pageNo() + '-' + (pageNo() + fillCount);
			}
		}
		syncPageNav();
	}

	// 左下角常驻的上一页/下一页：AO3 的分页条在页面最底部，
	// 读完一长串还得滑到底才能翻页，移动端太折腾。
	function buildPageNav() {
		if (document.getElementById('aosl-pagenav')) return;
		var list = document.querySelector('ol.index.group');
		if (!list) return;
		var pag = document.querySelector('ol.pagination, ul.pagination');
		if (!pag) return;
		var nx = pag.querySelector('li.next a');
		var pv = pag.querySelector('li.previous a, li.prev a');
		if (!nx && !pv) return;

		var wrap = document.createElement('div');
		wrap.id = 'aosl-pagenav';
		if (pv) {
			var b1 = document.createElement('a');
			b1.className = 'aosl-pn';
			b1.setAttribute('href', pv.getAttribute('href') || pv.href || '#');
			b1.textContent = '← 上一页';
			wrap.appendChild(b1);
		}
		if (nx) {
			var b2 = document.createElement('a');
			b2.className = 'aosl-pn';
			b2.setAttribute('href', nx.getAttribute('href') || nx.href || '#');
			b2.textContent = '下一页 →';
			wrap.appendChild(b2);
		}
		document.body.appendChild(wrap);
	}

	// 补页会改写 page 条上的 next href，左边这组要跟着同步
	function syncPageNav() {
		var wrap = document.getElementById('aosl-pagenav');
		if (!wrap) return;
		var pag = document.querySelector('ol.pagination, ul.pagination');
		if (!pag) return;
		var nx = pag.querySelector('li.next a');
		var pv = pag.querySelector('li.previous a, li.prev a');
		var links = wrap.querySelectorAll('a.aosl-pn');
		for (var i = 0; i < links.length; i++) {
			var t = links[i].textContent || '';
			if (t.indexOf('上一页') >= 0 && pv) {
				links[i].setAttribute('href', pv.getAttribute('href') || pv.href || '#');
			}
			if (t.indexOf('下一页') >= 0 && nx) {
				links[i].setAttribute('href', nx.getAttribute('href') || nx.href || '#');
			}
		}
	}

	function resetFill() {
		fillTried = {};
		fillCount = 0;
		var list = document.querySelector('ol.index.group');
		if (list) {
			list.removeAttribute(MARK + '-filldone');
			list.removeAttribute(MARK + '-target');
		}
	}

	/* --------------- 跨页去重：补过的条目不在后面几页再出现 --------------- */

	var SHOWN_KEY = 'ao3sl:shown';

	function loadShown() {
		try {
			var raw = sessionStorage.getItem(SHOWN_KEY);
			var arr = raw ? JSON.parse(raw) : [];
			return Array.isArray(arr) ? arr : [];
		} catch (e) { return []; }
	}

	function saveShown(arr) {
		try {
			if (arr.length > 300) arr = arr.slice(arr.length - 300);
			sessionStorage.setItem(SHOWN_KEY, JSON.stringify(arr));
		} catch (e) { }
	}

	function rememberShown(ids) {
		if (!ids.length) return;
		var cur = loadShown(), set = {}, i;
		for (i = 0; i < cur.length; i++) set[cur[i]] = 1;
		for (i = 0; i < ids.length; i++) if (!set[ids[i]]) { cur.push(ids[i]); set[ids[i]] = 1; }
		saveShown(cur);
	}

	// 第 1 页进来就清空；后面几页把上一页补过的条目藏掉，免得翻过去又是同一批文
	function hideRepeated() {
		var page = pageNo();
		if (page <= 1) { saveShown([]); return; }
		var shown = loadShown();
		if (!shown.length) return;
		var set = {}, i;
		for (i = 0; i < shown.length; i++) set[shown[i]] = 1;
		var list = document.querySelector('ol.index.group');
		if (!list) return;
		var items = listItems(list);
		var hidden = 0;
		for (i = 0; i < items.length; i++) {
			if (items[i].id && set[items[i].id]) { items[i].style.display = 'none'; hidden++; }
		}
		// 藏掉重复项后把补页目标压到当前可见数，否则下一轮又会以为"没补满"再补一遍
		if (hidden) {
			var n = visibleCount(list);
			var t = parseInt(list.getAttribute(MARK + '-target'), 10) || 0;
			if (n < t) list.setAttribute(MARK + '-target', String(n));
		}
	}

	/* --------------- 交给服务器排除标签，从根上避免"补了 8 页还是空" --------------- */

	// 客户端补页最多补十几页，一页 20 条命中率高的时候根本填不满列表。
	// 改用 AO3 自己的 work_search[excluded_tag_names]，服务端直接把命中的文剔掉，
	// 每页回来的就是实数 20 条，不用补也不会空。
	function excludedTags() {
		var out = [], i;
		for (i = 0; i < rules.length; i++) {
			if (rules[i].type !== 'tag' || !rules[i].raw) continue;
			var v = String(rules[i].raw).replace(/^tag\s*[:：]\s*/i, '').trim();
			if (v) out.push(v);
		}
		return out;
	}

	function serverExcludeUrl() {
		if (!conf.blockFilter || !conf.serverExclude) return '';
		if (!rules.length) return '';
		if (!/\/works(\/search)?\/?$/.test(location.pathname)) return '';
		var tags = excludedTags();
		if (!tags.length) return '';
		var u;
		try { u = new URL(location.href); } catch (e) { return ''; }
		var key = 'work_search[excluded_tag_names]';
		var cur = (u.searchParams.get(key) || '').split(',')
			.map(function (s) { return s.trim(); }).filter(Boolean);
		var set = {}, merged = [], j;
		for (j = 0; j < cur.length; j++) {
			var k = cur[j].toLowerCase();
			if (!set[k]) { set[k] = 1; merged.push(cur[j]); }
		}
		var before = merged.length;
		for (j = 0; j < tags.length; j++) {
			var k2 = tags[j].toLowerCase();
			if (!set[k2]) { set[k2] = 1; merged.push(tags[j]); }
		}
		if (merged.length === before) return '';
		u.searchParams.set(key, merged.join(','));
		return u.href;
	}

	function fillList() {
		if (fillBusy) return;
		if (!conf.blockFilter || !conf.fillPage || !rules.length) return;
		if (typeof fetch !== 'function') return;

		var list = document.querySelector('ol.index.group');
		if (!list || !list.parentNode) return;
		if (list.getAttribute(MARK + '-filldone')) return;

		// 目标 = 这一页原本有多少条，第一次算完就钉住。
		// 不钉住的话，补进来的条目会让下一次判定以为「还差得远」，越补越贪。
		var target;
		var pinned = list.getAttribute(MARK + '-target');
		if (pinned) {
			target = parseInt(pinned, 10) || 0;
		} else {
			target = listItems(list).length;
			list.setAttribute(MARK + '-target', String(target));
		}
		if (target < 2) return;
		if (visibleCount(list) >= target) return;

		var url = nextHref(document);
		if (!url || fillTried[url]) return;

		fillBusy = true;
		var guard = 0;

		function done(why) {
			fillBusy = false;
			// 停下来就不再自动补了，避免 MutationObserver 反复触发同一次补页循环
			if (why !== 'abort') list.setAttribute(MARK + '-filldone', '1');
			if (why === 'max') showMoreFill(list);
			blockedNote();
		}

		function step() {
			if (guard++ >= FILL_MAX) { return done('max'); }
			if (!url || fillTried[url]) { return done('end'); }

			var thisUrl = url;
			fillTried[thisUrl] = 1;

			fetch(thisUrl, { credentials: 'same-origin', cache: 'no-store' }).then(function (r) {
				if (!r.ok) throw new Error('HTTP ' + r.status);
				return r.text();
			}).then(function (html) {
				if (isCfBlock(html)) { url = ''; return done('cf'); }
				var doc = new DOMParser().parseFromString(html, 'text/html');
				var nodes = doc.querySelectorAll('li.work.blurb, li.bookmark.blurb, li.series.blurb');
				if (!nodes.length) { url = ''; return done('empty'); }

				var seen = {}, c;
				var cur = listItems(list);
				for (c = 0; c < cur.length; c++) if (cur[c].id) seen[cur[c].id] = 1;

				var frag = document.createDocumentFragment();
				var added = [];
				for (var i = 0; i < nodes.length; i++) {
					var li = document.importNode(nodes[i], true);
					if (li.id && seen[li.id]) continue;   // 结果集变动时可能重复，跳过
					if (li.id) { seen[li.id] = 1; added.push(li.id); }
					frag.appendChild(li);
				}
				list.appendChild(frag);
				fillCount++;

				url = nextHref(doc);
				syncPagination(url);

				try { scan(); } catch (e) { }        // 装饰 + 判定刚补进来的条目
				if (visibleCount(list) >= target) return done('full');
				if (!url) return done('end');
				setTimeout(step, 240);                // 别连着请求 AO3
			}).catch(function () {
				done('abort');                        // 网络抖动就停手，不设死标记，下次还能补
			});
		}

		blockedNote();
		step();
	}

	// 屏蔽命中率太高时，补到上限也填不满——给个手动继续的口子，
	// 总比列表空着、用户以为卡死强。
	function showMoreFill(list) {
		if (document.getElementById('aosl-more-fill')) return;
		if (!list || !list.parentNode) return;
		var btn = document.createElement('button');
		btn.id = 'aosl-more-fill';
		btn.type = 'button';
		btn.textContent = '再补 ' + FILL_MAX + ' 页';
		btn.addEventListener('click', function () {
			btn.remove();
			resetFill();
			fillList();
		}, false);
		list.parentNode.insertBefore(btn, list.nextSibling);
	}

	/* --------------------------- 已屏蔽提示 --------------------------- */

	function blockedNote() {
		if (!conf.showBlockedNote) return;
		var n = document.querySelectorAll('[' + MARK + '-blocked]').length;
		var box = document.getElementById('aosl-blocked-note');
		var text = '';
		if (n > 0) text = '已屏蔽 ' + n + ' 条';
		if (fillCount > 0 && (fillBusy || n > 0)) text += (text ? ' · ' : '') + '已补 ' + fillCount + ' 页';

		if (!text) {
			if (box) box.style.display = 'none';
			return;
		}
		if (box) { box.textContent = text; box.style.display = ''; return; }

		var list = document.querySelector('ol.index.group');
		if (!list || !list.parentNode) return;
		var note = document.createElement('div');
		note.id = 'aosl-blocked-note';
		note.textContent = text;
		list.parentNode.insertBefore(note, list);
	}

	/* ============================ 下载 ============================ */

	// AO3 的章节容器是 #chapters 的直接子级，但每章里面的 .chapter.preface 是标题块、
	// 也带 chapter 这个 class。直接 querySelectorAll('#chapters .chapter') 会把它一起捞进来，
	// 章节一多就容易错位、把某一章的正文挤掉。所以只认直接子级，并跳过标题块和注释块。
	function chapterList(doc) {
		var root = doc.querySelector('#chapters');
		if (!root) return [];
		// 单章作品：#chapters 自己就是正文，没有子章节
		if (root.classList && root.classList.contains('userstuff')) return [root];

		var out = [];
		var kids = root.children, i, node;
		for (i = 0; i < kids.length; i++) {
			node = kids[i];
			if (!node.classList) continue;
			if (node.classList.contains('preface') || node.classList.contains('notes')) continue;
			if (node.classList.contains('chapter') || /^chapter-\d+$/.test(node.getAttribute('id') || '')) {
				out.push(node);
			}
		}
		// 有些皮肤把章节多包了一层，退回深层查找，同样剔掉标题块
		if (!out.length) {
			var deep = root.querySelectorAll('.chapter');
			for (i = 0; i < deep.length; i++) {
				node = deep[i];
				if (node.classList.contains('preface') || node.classList.contains('notes')) continue;
				out.push(node);
			}
		}
		// 连 .chapter 都没有（皮肤把结构改了）：整块当一章，至少正文不会全丢
		if (!out.length && root.querySelector('.userstuff')) out.push(root);
		return out;
	}

	// 取正文节点。判据和 chapterBodyHtml 一致，只是这里要元素本身，不是 HTML 字符串。
	function chapterBodyNode(node) {
		if (!node) return null;
		var kids = node.children, i;
		for (i = 0; i < kids.length; i++) {
			if (kids[i].classList && kids[i].classList.contains('userstuff')) return kids[i];
		}
		var all = node.querySelectorAll('.userstuff');
		for (i = 0; i < all.length; i++) {
			if (all[i].closest && all[i].closest('.preface')) continue;
			if (all[i].closest && all[i].closest('.notes')) continue;
			return all[i];
		}
		return null;
	}

	// 取正文。坑在这里：AO3 章节开头那块「摘要 / 作者的话」用的是 blockquote.userstuff，
	// 和正文容器 div.userstuff 同样是 .userstuff。直接 node.querySelector('.userstuff')
	// 会先撞上摘要，于是每章的"正文"变成摘要，真正的正文整块没了。
	// 所以只认章节的直接子级，摘要所在的前言块根本不参与。
	function chapterBodyHtml(node) {
		var kids = node.children, i, parts = [];

		// 结构被皮肤改坏、整块被当成一章时，把里面所有非前言的正文块都拼起来
		if (!kids.length || node.id === 'chapters') {
			var all = node.querySelectorAll('.userstuff'), buf = [];
			var many = false;
			for (i = 0; i < all.length; i++) {
				if (all[i].closest && all[i].closest('.preface')) continue;
				if (all[i].closest && all[i].closest('.notes')) continue;
				buf.push(all[i].innerHTML);
				many = true;
			}
			if (many) return buf.join('');
		}

		for (i = 0; i < kids.length; i++) {
			if (kids[i].classList && kids[i].classList.contains('userstuff')) {
				parts.push(kids[i].innerHTML);
			}
		}
		if (parts.length) return parts.join('');

		// 正文被别的容器包了一层时，往下找，但排除前言块里的摘要
		var deep = node.querySelector('div.userstuff') || node.querySelector('.userstuff');
		if (deep) {
			var inPreface = false;
			if (deep.closest) inPreface = !!deep.closest('.preface');
			else if (deep.parentNode && deep.parentNode.closest) inPreface = !!deep.parentNode.closest('.preface');
			if (!inPreface) return deep.innerHTML;
		}

		// 兜底：把标题块和注释摘掉，剩下的整块当正文
		var clone = node.cloneNode(true);
		var drop = clone.querySelectorAll('.preface, .notes, h3.title, .landmark');
		for (i = 0; i < drop.length; i++) {
			if (drop[i].parentNode) drop[i].parentNode.removeChild(drop[i]);
		}
		return clone.innerHTML;
	}

	function totalChapters(doc) {
		var dd = doc.querySelector('#workskin dd.chapters') || doc.querySelector('dd.chapters');
		if (!dd) return 0;
		var m = String(dd.textContent || '').match(/(\d+)\s*\/\s*(\d+|\?)/);
		if (!m) return 0;
		return m[2] === '?' ? 0 : (parseInt(m[2], 10) || 0);
	}

	// 从任意一份文档里抽作品结构。传 document 就是当前页，
	// 传 DOMParser 解析出来的全文页就是整本书。
	function extractWork(root) {
		var doc = root || document;
		var titleEl = doc.querySelector('#workskin > .preface h2.title') ||
			doc.querySelector('#workskin h2.title') ||
			doc.querySelector('h2.title');
		var authorEl = doc.querySelector('#workskin h3.byline a[rel="author"]') ||
			doc.querySelector('h3.byline a[rel="author"]') ||
			doc.querySelector('h3.byline a');
		var langEl = doc.querySelector('#workskin dd.language') || doc.querySelector('dd.language');
		var tagsEl = doc.querySelectorAll('#workskin dd.tags a.tag, #workskin .tags a.tag');

		var title = titleEl ? titleEl.textContent.trim() : (doc.title || 'AO3 Work');
		var author = authorEl ? authorEl.textContent.trim() : '';
		var lang = langEl ? langEl.textContent.trim() : '';
		var tags = [];
		for (var i = 0; i < tagsEl.length && i < 40; i++) tags.push(tagsEl[i].textContent.trim());

		var chapters = [];
		var nodes = chapterList(doc);
		for (var j = 0; j < nodes.length; j++) {
			var ch = nodes[j];
			var h = ch.querySelector('h3.title') || ch.querySelector('.chapter.preface h3');
			var chTitle = '';
			if (h) {
				var clone = h.cloneNode(true);
				var mine = clone.querySelectorAll('[' + MARK + '-chstat]');
				for (var k = 0; k < mine.length; k++) mine[k].parentNode.removeChild(mine[k]);
				chTitle = clone.textContent.replace(/\s+/g, ' ').trim();
			}
			chapters.push({
				id: (ch.getAttribute('id') || '').replace(/^chapter-/, ''),
				title: chTitle || ('第 ' + (chapters.length + 1) + ' 章'),
				html: chapterBodyHtml(ch)
			});
		}
		return {
			title: title, author: author, lang: lang, tags: tags,
			chapters: chapters, total: totalChapters(doc), url: location.href
		};
	}

	function collectWork() {
		return extractWork(document);
	}

	// AO3 的章节数写作 "5/12"；进行中的作品总章数可能是 "?"。
	function chapterMeta() {
		var dd = document.querySelector('#workskin dd.chapters') || document.querySelector('dd.chapters');
		if (!dd) return { cur: 0, total: 0 };
		var m = String(dd.textContent || '').match(/(\d+)\s*\/\s*(\d+|\?)/);
		if (!m) return { cur: 0, total: 0 };
		return {
			cur: parseInt(m[1], 10) || 0,
			total: m[2] === '?' ? 0 : (parseInt(m[2], 10) || 0)
		};
	}

	// Cloudflare 直接判定机器人时返回的拒绝页。拿到它就说明这一下请求根本没摸到真页面。
	var CF_TIP = '被 Cloudflare 拦了，换个节点再试';
	function isCfBlock(html) {
		if (!html || typeof html !== 'string') return false;
		if (html.length > 200000) html = html.slice(0, 200000);
		return html.indexOf('bot servers are currently overloaded') >= 0 ||
			html.indexOf('may be a robot') >= 0 ||
			html.indexOf('Just a moment...') >= 0 ||
			html.indexOf('cf-browser-verification') >= 0;
	}

	// 作品默认只渲染当前这一章，剩下的要靠全文页取回来。
	function fullWorkUrl() {
		var m = location.pathname.match(/^\/works\/(\d+)/);
		if (!m) return '';
		return '/works/' + m[1] + '?view_full_work=true&view_adult=true';
	}

	// 全文页里应该有一份章节索引（跳转下拉或章节链接），拿它当"这本书到底有哪几章"的凭据
	function chapterIdsOf(doc) {
		var seen = {}, out = [];
		var mid = (fullWorkUrl().match(/\/works\/(\d+)/) || [])[1] || '';
		var re = mid ? new RegExp('/works/' + mid + '/chapters/(\\d+)') : /\/chapters\/(\d+)/;

		function push(id) {
			if (!id || seen[id]) return;
			seen[id] = 1;
			out.push(id);
		}

		var links = doc.querySelectorAll('a[href*="/chapters/"]');
		for (var i = 0; i < links.length; i++) {
			var m = (links[i].getAttribute('href') || '').match(re);
			if (m) push(m[1]);
		}
		var opts = doc.querySelectorAll('#chapter_index option, select[name="chapter"] option');
		for (var j = 0; j < opts.length; j++) {
			var v = opts[j].getAttribute('value');
			if (v && /^\d+$/.test(v)) push(v);
		}
		return out;
	}

	// 全文页偶尔会漏掉最后一章（尤其是最后一章只挂章末注的时候），
	// 这时候解析出来的章数比元信息少，就按索引逐章补回来。
	function fillMissing(w, doc) {
		var ids = chapterIdsOf(doc);
		if (!ids.length) return Promise.resolve(w);

		var have = {}, i, j;
		for (i = 0; i < w.chapters.length; i++) {
			if (w.chapters[i].id) have[w.chapters[i].id] = 1;
		}
		var missing = [];
		for (j = 0; j < ids.length; j++) {
			if (!have[ids[j]]) missing.push(ids[j]);
		}
		if (!missing.length) return Promise.resolve(w);

		var base = fullWorkUrl().replace(/\?.*$/, '');
		var chain = Promise.resolve();

		for (var k = 0; k < missing.length; k++) {
			chain = chain.then((function (cid) {
				return function () {
					return fetch(base + '/chapters/' + cid, {
						credentials: 'same-origin',
						cache: 'no-store'
					}).then(function (r) {
						if (!r.ok) return null;
						return r.text();
					}).then(function (html) {
						if (!html || isCfBlock(html)) return;
						var d = new DOMParser().parseFromString(html, 'text/html');
						var one = extractWork(d);
						if (!one.chapters.length) return;
						one.chapters[0].id = cid;
						w.chapters.push(one.chapters[0]);
					}).catch(function () { });
				};
			})(missing[k]));
		}

		return chain.then(function () {
			var order = {};
			for (var n = 0; n < ids.length; n++) order[ids[n]] = n;
			w.chapters.sort(function (a, b) {
				var oa = order[a.id], ob = order[b.id];
				if (oa == null) oa = 1e9;
				if (ob == null) ob = 1e9;
				return oa - ob;
			});
			return w;
		});
	}

	function fetchFullWork() {
		var url = fullWorkUrl();
		if (!url || typeof fetch !== 'function') return Promise.reject(new Error('没有全文地址'));

		var ctrl = null;
		try { if (typeof AbortController === 'function') ctrl = new AbortController(); } catch (e) { }
		var timer = setTimeout(function () {
			if (ctrl) { try { ctrl.abort(); } catch (e) { } }
		}, 45000);

		return fetch(url, {
			credentials: 'same-origin',
			cache: 'no-store',
			signal: ctrl ? ctrl.signal : undefined
		}).then(function (r) {
			clearTimeout(timer);
			if (!r.ok) throw new Error('HTTP ' + r.status);
			return r.text();
		}).then(function (html) {
			if (isCfBlock(html)) throw new Error(CF_TIP);
			var doc = new DOMParser().parseFromString(html, 'text/html');
			var w = extractWork(doc);
			if (!w.chapters.length) throw new Error('全文页里没有正文');
			if (w.total > w.chapters.length) return fillMissing(w, doc);
			return w;
		}).catch(function (e) {
			clearTimeout(timer);
			throw e;
		});
	}

	// AO3 的正文是 HTML 片段，要塞进 XHTML 必须规范化。
	// 不能交给 DOMParser：正文里常有未闭合的 <br>、裸 &、&nbsp;，
	// XHTML 严格模式一失败就会退化成纯文本，段落全没了。所以自己走 DOM 拼。
	var XHTML_SET = {};
	('p,br,em,i,strong,b,u,s,del,ins,sub,sup,blockquote,q,cite,code,pre,a,ul,ol,li,dl,dt,dd,' +
		'hr,img,div,span,h1,h2,h3,h4,h5,h6,table,thead,tbody,tfoot,tr,td,th,caption,colgroup,col,' +
		'figure,figcaption,ruby,rt,rp').split(',').forEach(function (t) { XHTML_SET[t] = 1; });

	var XHTML_VOID = { br: 1, hr: 1, img: 1, col: 1 };
	var XHTML_BLOCK = {
		p: 1, div: 1, blockquote: 1, li: 1, dt: 1, dd: 1, pre: 1, tr: 1, hr: 1,
		h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1, figure: 1, figcaption: 1
	};
	var XHTML_ATTRS = {
		a: ['href'], img: ['src', 'alt'], td: ['colspan', 'rowspan'],
		th: ['colspan', 'rowspan'], col: ['span'], ol: ['start']
	};

	function absUrl(v) {
		if (v && v.charAt(0) === '/' && v.indexOf('//') !== 0) return 'https://archiveofourown.org' + v;
		return v;
	}

	function xhtmlAttrs(node, tag) {
		var keep = XHTML_ATTRS[tag];
		if (!keep) return '';
		var out = '';
		for (var i = 0; i < keep.length; i++) {
			var v = node.getAttribute(keep[i]);
			if (v == null || v === '') continue;
			if (keep[i] === 'href' || keep[i] === 'src') v = absUrl(v);
			out += ' ' + keep[i] + '="' + escapeXml(v) + '"';
		}
		return out;
	}

	function xhtmlNode(node) {
		if (node.nodeType === 3) return escapeXml(node.nodeValue);
		if (node.nodeType !== 1) return '';
		var tag = String(node.tagName || '').toLowerCase();
		if (/^(script|style|iframe|object|embed|form|input|button|link|meta)$/.test(tag)) return '';

		var i, inner;
		if (!XHTML_SET[tag]) {
			// 不认识的标签：保留文字，丢掉标签本身
			inner = '';
			for (i = 0; i < node.childNodes.length; i++) inner += xhtmlNode(node.childNodes[i]);
			return inner;
		}
		var attrs = xhtmlAttrs(node, tag);
		if (XHTML_VOID[tag]) return '<' + tag + attrs + '/>';
		inner = '';
		for (i = 0; i < node.childNodes.length; i++) inner += xhtmlNode(node.childNodes[i]);
		return '<' + tag + attrs + '>' + inner + '</' + tag + '>';
	}

	function toXhtml(html) {
		var div = document.createElement('div');
		div.innerHTML = html || '';
		var out = '';
		for (var i = 0; i < div.childNodes.length; i++) out += xhtmlNode(div.childNodes[i]);
		return out.trim();
	}

	// 纯文本导出：<br> 就是换行，块级元素前后各断一次，别把所有段落挤成一行
	function htmlToText(html) {
		var div = document.createElement('div');
		div.innerHTML = html || '';
		var buf = [];
		(function walk(node) {
			if (node.nodeType === 3) { buf.push(node.nodeValue); return; }
			if (node.nodeType !== 1) return;
			var tag = String(node.tagName || '').toLowerCase();
			if (tag === 'br') { buf.push('\n'); return; }
			if (/^(script|style|img|hr)$/.test(tag)) return;
			var block = !!XHTML_BLOCK[tag];
			if (block) buf.push('\n');
			for (var i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i]);
			if (block) buf.push('\n');
		})(div);
		return buf.join('')
			.replace(/[ \t\u00a0]+/g, ' ')
			.replace(/ *\n */g, '\n')
			.replace(/\n{3,}/g, '\n\n')
			.trim();
	}

	function crc32(bytes) {
		if (!crc32.table) {
			crc32.table = new Int32Array(256);
			for (var n = 0; n < 256; n++) {
				var c = n;
				for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
				crc32.table[n] = c;
			}
		}
		var crc = -1;
		for (var i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crc32.table[(crc ^ bytes[i]) & 0xFF];
		return (crc ^ -1) >>> 0;
	}

	function utf8(str) {
		if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
		var s = unescape(encodeURIComponent(str)), out = new Uint8Array(s.length);
		for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
		return out;
	}

	// STORE 模式的 ZIP：EPUB 的 mimetype 必须不压缩且排第一，所以干脆全用 STORE
	function zipStore(files) {
		var locals = [], centrals = [], offset = 0, i;
		for (i = 0; i < files.length; i++) {
			var f = files[i];
			var data = typeof f.data === 'string' ? utf8(f.data) : f.data;
			var nameB = utf8(f.name);
			var crc = crc32(data);

			var local = new Uint8Array(30 + nameB.length);
			var lv = new DataView(local.buffer);
			lv.setUint32(0, 0x04034b50, true);
			lv.setUint16(4, 20, true);
			lv.setUint16(6, 0, true);
			lv.setUint16(8, 0, true);
			lv.setUint16(10, 0, true);
			lv.setUint16(12, 0x21, true);
			lv.setUint32(14, crc, true);
			lv.setUint32(18, data.length, true);
			lv.setUint32(22, data.length, true);
			lv.setUint16(26, nameB.length, true);
			lv.setUint16(28, 0, true);
			local.set(nameB, 30);
			locals.push(local, data);

			var cen = new Uint8Array(46 + nameB.length);
			var cv = new DataView(cen.buffer);
			cv.setUint32(0, 0x02014b50, true);
			cv.setUint16(4, 20, true);
			cv.setUint16(6, 20, true);
			cv.setUint16(8, 0, true);
			cv.setUint16(10, 0, true);
			cv.setUint16(12, 0, true);
			cv.setUint16(14, 0x21, true);
			cv.setUint32(16, crc, true);
			cv.setUint32(20, data.length, true);
			cv.setUint32(24, data.length, true);
			cv.setUint16(28, nameB.length, true);
			cv.setUint32(42, offset, true);
			cen.set(nameB, 46);
			centrals.push(cen);

			offset += local.length + data.length;
		}

		var cenSize = 0;
		for (i = 0; i < centrals.length; i++) cenSize += centrals[i].length;

		var eocd = new Uint8Array(22);
		var ev = new DataView(eocd.buffer);
		ev.setUint32(0, 0x06054b50, true);
		ev.setUint16(8, files.length, true);
		ev.setUint16(10, files.length, true);
		ev.setUint32(12, cenSize, true);
		ev.setUint32(16, offset, true);

		var total = offset + cenSize + 22;
		var out = new Uint8Array(total);
		var p = 0;
		for (i = 0; i < locals.length; i++) { out.set(locals[i], p); p += locals[i].length; }
		for (i = 0; i < centrals.length; i++) { out.set(centrals[i], p); p += centrals[i].length; }
		out.set(eocd, p);
		return out;
	}

	function pad3(n) { return ('000' + n).slice(-3); }

	// AO3 的语言字段会随界面语言变（中文界面显示"中文"，英文界面显示 "Chinese"）
	function detectLang(name) {
		var s = String(name || '').toLowerCase();
		if (/中文|chinese|^zh/.test(s)) return 'zh';
		if (/日本語|日本|japanese|^ja/.test(s)) return 'ja';
		if (/한국|korean|^ko/.test(s)) return 'ko';
		if (/espa|spanish|^es/.test(s)) return 'es';
		if (/fran|french|^fr/.test(s)) return 'fr';
		if (/deutsch|german|^de/.test(s)) return 'de';
		return 'en';
	}

	function buildEpub(work) {
		var w = work || collectWork();
		var uid = 'urn:ao3:' + (String(w.url).match(/works\/(\d+)/) || [, '0'])[1];
		var langCode = detectLang(w.lang);
		var now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

		var files = [];
		files.push({ name: 'mimetype', data: 'application/epub+zip' });
		files.push({
			name: 'META-INF/container.xml',
			data: '<?xml version="1.0" encoding="UTF-8"?>\n' +
				'<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
				'<rootfiles><rootfile full-path="OEBPS/content.opf" ' +
				'media-type="application/oebps-package+xml"/></rootfiles></container>'
		});

		var manifest = '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' +
			'<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' +
			'<item id="css" href="style.css" media-type="text/css"/>';
		var spine = '';
		var navItems = '';
		var navPoints = '';
		var charset = '';

		for (var i = 0; i < w.chapters.length; i++) {
			var ch = w.chapters[i];
			var id = 'ch' + pad3(i + 1);
			var href = id + '.xhtml';
			var body = toXhtml(ch.html);
			var t = escapeXml(ch.title);

			files.push({
				name: 'OEBPS/' + href,
				data: '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n' +
					'<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="' + langCode + '">' +
					'<head><title>' + t + '</title>' +
					'<link rel="stylesheet" type="text/css" href="style.css"/></head>' +
					'<body><h2 class="ch-title">' + t + '</h2>' +
					'<div class="chapter-body">' + body + '</div></body></html>'
			});

			manifest += '<item id="' + id + '" href="' + href + '" media-type="application/xhtml+xml"/>';
			spine += '<itemref idref="' + id + '"/>';
			navItems += '<li><a href="' + href + '">' + t + '</a></li>';
			navPoints += '<navPoint id="np' + (i + 1) + '" playOrder="' + (i + 1) + '">' +
				'<navLabel><text>' + t + '</text></navLabel><content src="' + href + '"/></navPoint>';
			charset += t + ' ';
		}

		files.push({
			name: 'OEBPS/style.css',
			data: 'body{font-family:serif;line-height:1.75;margin:1em;}\n' +
				'.ch-title{font-size:1.35em;margin:1.4em 0 .8em;border-bottom:1px solid #ccc;padding-bottom:.3em;}\n' +
				'.chapter-body p{margin:0 0 .8em;}\n' +
				'blockquote{margin:.8em 1.5em;padding-left:.8em;border-left:3px solid #ddd;}\n' +
				'img{max-width:100%;height:auto;}\n'
		});
		files.push({
			name: 'OEBPS/nav.xhtml',
			data: '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n' +
				'<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
				'<head><title>目录</title></head><body>' +
				'<nav epub:type="toc" id="toc"><h1>目录</h1><ol>' + navItems + '</ol></nav>' +
				'</body></html>'
		});
		files.push({
			name: 'OEBPS/toc.ncx',
			data: '<?xml version="1.0" encoding="UTF-8"?>\n' +
				'<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">' +
				'<head><meta name="dtb:uid" content="' + escapeXml(uid) + '"/></head>' +
				'<docTitle><text>' + escapeXml(w.title) + '</text></docTitle>' +
				'<navMap>' + navPoints + '</navMap></ncx>'
		});
		files.push({
			name: 'OEBPS/content.opf',
			data: '<?xml version="1.0" encoding="UTF-8"?>\n' +
				'<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">' +
				'<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' +
				'<dc:identifier id="bookid">' + escapeXml(uid) + '</dc:identifier>' +
				'<dc:title>' + escapeXml(w.title) + '</dc:title>' +
				(w.author ? '<dc:creator>' + escapeXml(w.author) + '</dc:creator>' : '') +
				'<dc:language>' + langCode + '</dc:language>' +
				(w.tags.length ? '<dc:subject>' + escapeXml(w.tags.join(', ')) + '</dc:subject>' : '') +
				'<dc:source>' + escapeXml(w.url) + '</dc:source>' +
				'<meta property="dcterms:modified">' + now + '</meta>' +
				'</metadata><manifest>' + manifest + '</manifest>' +
				'<spine toc="ncx">' + spine + '</spine></package>'
		});

		// mimetype 必须是压缩包里的第一个条目，且不压缩——上面的顺序已经保证
		return zipStore(files);
	}

	function buildHtml(work) {
		var w = work || collectWork();
		var parts = [];
		parts.push('<!DOCTYPE html><html><head><meta charset="utf-8">');
		parts.push('<meta name="viewport" content="width=device-width,initial-scale=1">');
		parts.push('<title>' + escapeXml(w.title) + '</title>');
		parts.push('<style>body{max-width:42em;margin:0 auto;padding:16px;font-family:serif;' +
			'line-height:1.8;color:#222}h1{font-size:1.5em}h2{font-size:1.15em;margin-top:2em;' +
			'border-bottom:1px solid #ddd;padding-bottom:.3em}p{margin:0 0 .8em}.meta{color:#777;font-size:.9em}' +
			'.chapter img{max-width:100%}blockquote{margin:1em 1.5em;' +
			'padding-left:1em;border-left:3px solid #ddd}</style></head><body>');
		parts.push('<h1>' + escapeXml(w.title) + '</h1>');
		parts.push('<div class="meta">' + escapeXml(w.author || '') +
			(w.tags.length ? ' · ' + escapeXml(w.tags.join(' / ')) : '') +
			'<br>' + escapeXml(w.url) + '</div>');
		for (var i = 0; i < w.chapters.length; i++) {
			parts.push('<div class="chapter"><h2>' + escapeXml(w.chapters[i].title) + '</h2>' +
				w.chapters[i].html + '</div>');
		}
		parts.push('</body></html>');
		return parts.join('\n');
	}

	function buildTxt(work) {
		var w = work || collectWork();
		var out = [];
		out.push(w.title);
		if (w.author) out.push('作者：' + w.author);
		if (w.tags.length) out.push('标签：' + w.tags.join(' / '));
		out.push(w.url);
		out.push('');
		for (var i = 0; i < w.chapters.length; i++) {
			out.push('');
			out.push('===== ' + w.chapters[i].title + ' =====');
			out.push('');
			out.push(htmlToText(w.chapters[i].html));
		}
		return out.join('\n');
	}

	function toast(msg, ms) {
		var old = document.getElementById('aosl-toast');
		if (old && old.parentNode) old.parentNode.removeChild(old);
		var t = document.createElement('div');
		t.id = 'aosl-toast';
		t.textContent = msg;
		(document.body || document.documentElement).appendChild(t);
		setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, ms || 2600);
		return t;
	}

	// 装在自己的 Android 壳里时，WebView 不接管 blob: 下载，a[download] 点了不会落盘。
	// 所以检测到原生保存通道就走它，文件才会真的进「下载/AO3」。
	var SHELL = !!(window.AO3Shell && typeof window.AO3Shell.save === 'function');

	function bytesToBase64(bytes) {
		var bin = '', i, step = 0x8000;
		for (i = 0; i < bytes.length; i += step) {
			var part = bytes.subarray ? bytes.subarray(i, i + step) : bytes.slice(i, i + step);
			bin += String.fromCharCode.apply(null, part);
		}
		return btoa(bin);
	}

	function shellSave(name, bytes, mime) {
		if (!SHELL || typeof btoa !== 'function') return false;
		try {
			window.AO3Shell.save(name, bytesToBase64(bytes), mime || 'application/octet-stream');
			return true;
		} catch (e) {
			return false;
		}
	}

	function saveBytes(name, bytes, mime) {
		if (shellSave(name, bytes, mime)) return true;
		try {
			var blob = new Blob([bytes], { type: mime });
			var url = URL.createObjectURL(blob);
			var a = document.createElement('a');
			a.href = url;
			a.download = name;
			a.style.display = 'none';
			(document.body || document.documentElement).appendChild(a);
			a.click();
			setTimeout(function () {
				try { URL.revokeObjectURL(url); } catch (e) { }
				if (a.parentNode) a.parentNode.removeChild(a);
			}, 5000);
			return true;
		} catch (e) {
			toast('下载失败：' + e.message + '\n可以改用 TXT 格式试试');
			return false;
		}
	}

	function packAndSave(fmt, work) {
		var w = work || collectWork();
		if (!w.chapters.length) { toast('没找到正文'); return; }

		var base = safeName(w.title + (w.author ? ' - ' + w.author : ''));
		var n = w.chapters.length;
		var lack = (w.total > n) ? (w.total - n) : 0;
		var tail = lack ? '（缺 ' + lack + ' 章）' : '';
		var t = toast('正在打包 ' + n + ' 章…', 120000);

		// 让"正在打包"先渲染出来，再干重活
		setTimeout(function () {
			try {
				var ok;
				if (fmt === 'epub') {
					var bytes = buildEpub(w);
					ok = saveBytes(base + '.epub', bytes, 'application/epub+zip');
					if (ok && !SHELL) toast('EPUB 好了 · ' + n + ' 章' + tail + ' · ' + Math.round(bytes.length / 1024) + ' KB');
				} else if (fmt === 'html') {
					var html = buildHtml(w);
					ok = saveBytes(base + '.html', utf8(html), 'text/html;charset=utf-8');
					if (ok && !SHELL) toast('HTML 好了 · ' + n + ' 章' + tail);
				} else {
					var txt = buildTxt(w);
					ok = saveBytes(base + '.txt', utf8(txt), 'text/plain;charset=utf-8');
					if (ok && !SHELL) toast('TXT 好了 · ' + n + ' 章' + tail);
				}
				if (t && t.parentNode) t.parentNode.removeChild(t);
			} catch (e) {
				if (t && t.parentNode) t.parentNode.removeChild(t);
				toast('打包出错：' + (e && e.message ? e.message : e));
			}
		}, 60);
	}

	function doDownload(fmt) {
		closeDownloadPanel();

		// 老内核没有 fetch / Blob 时，下载这条路走不通，但其余功能照常。
		if (LIMITED.length) {
			toast('这个浏览器缺 ' + LIMITED.join('、') + '，下载用不了。屏蔽和排序不受影响。', 4000);
			return;
		}

		var local = collectWork();
		if (!local.chapters.length) { toast('这页没有正文'); return; }

		var meta = chapterMeta();
		// 确定就一章的作品不用多跑一趟
		if (meta.total === 1 || !fullWorkUrl()) { packAndSave(fmt, local); return; }

		// 全文是 AO3 现拼的，章节多就要等几秒，先把进度顶出来
		var t = toast('正在获取全书…', 45000);

		fetchFullWork().then(function (w) {
			if (t && t.parentNode) t.parentNode.removeChild(t);
			packAndSave(fmt, w);
		}).catch(function (e) {
			if (t && t.parentNode) t.parentNode.removeChild(t);
			toast('取全书失败（' + (e && e.message ? e.message : '网络') + '），只下到 ' +
				local.chapters.length + ' 章');
			packAndSave(fmt, local);
		});
	}

	/* --------------------------- 下载面板 --------------------------- */

	function closeDownloadPanel() {
		var p = document.getElementById('aosl-dl');
		if (p && p.parentNode) p.parentNode.removeChild(p);
		var dock = document.getElementById('aosl-dock');
		if (dock) dock.style.display = '';
	}

	function openDownloadPanel() {
		if (document.getElementById('aosl-dl')) { closeDownloadPanel(); return; }
		closeSheet();                          // 两个面板不同时开

		var box = document.createElement('div');
		box.id = 'aosl-dl';

		var head = document.createElement('div');
		head.className = 'aosl-dl-head';
		var hb = document.createElement('b');
		hb.textContent = '下载';
		head.appendChild(hb);
		var xb = document.createElement('button');
		xb.type = 'button';
		xb.textContent = '关闭';
		xb.addEventListener('click', closeDownloadPanel);
		head.appendChild(xb);
		box.appendChild(head);

		var info = document.createElement('div');
		info.className = 'aosl-dl-info';
		var w = collectWork();
		var nameEl = document.createElement('span');
		nameEl.textContent = w.title || '这本作品';
		info.appendChild(nameEl);

		var meta = chapterMeta();
		var count = meta.total || w.chapters.length;
		if (count > 0) {
			var em = document.createElement('em');
			em.textContent = '全书 ' + count + ' 章';
			info.appendChild(em);
		}
		box.appendChild(info);

		var row = document.createElement('div');
		row.className = 'aosl-dl-row';
		[['epub', 'EPUB'], ['html', 'HTML'], ['txt', 'TXT']].forEach(function (p) {
			var b = document.createElement('button');
			b.className = 'aosl-fmt';
			b.type = 'button';
			b.setAttribute('data-fmt', p[0]);
			b.textContent = p[1];
			b.addEventListener('click', function () { doDownload(p[0]); });
			row.appendChild(b);
		});
		box.appendChild(row);

		(document.body || document.documentElement).appendChild(box);

		// 面板贴底，右下角那颗红钮正好会压在面板头上，先收起来
		var dock = document.getElementById('aosl-dock');
		if (dock) dock.style.display = 'none';
	}

	/* --------------------------- 工具条 --------------------------- */

	function buildDock() {
		if (!document.body || docking) return;
		docking = true;
		try {
			var hasWork = !!document.getElementById('chapters');
			var dock = document.getElementById('aosl-dock');

			if (!dock) {
				dock = document.createElement('div');
				dock.id = 'aosl-dock';

				var dl = document.createElement('button');
				dl.className = 'aosl-tool dl';
				dl.setAttribute('data-tool', 'download');
				dl.title = '下载电子书';
				dl.innerHTML = ICON_DOWN;
				dl.addEventListener('click', openDownloadPanel);
				dock.appendChild(dl);

				var cfg = document.createElement('button');
				cfg.className = 'aosl-tool cfg';
				cfg.setAttribute('data-tool', 'settings');
				cfg.title = 'AO3 Stats Lite 设置';
				cfg.innerHTML = ICON_GEAR;
				cfg.addEventListener('click', openSheet);
				dock.appendChild(cfg);

				document.body.appendChild(dock);
			}

			var dlBtn = dock.querySelector('[data-tool="download"]');
			if (dlBtn) dlBtn.style.display = hasWork ? 'flex' : 'none';

			// 装了 AO3 Translator 的话，它的小红球也在右下，往上错开一点避免叠在一起
			var transFab = document.getElementById('ao3-trans-fab');
			var hasCfg = dock.querySelector('[data-tool="settings"]');
			var onlyCfg = (!hasWork || !dlBtn || dlBtn.style.display === 'none') && hasCfg;
			var base = 92;
			if (transFab) base += 52;
			if (onlyCfg) base = transFab ? 150 : 24;
			dock.style.bottom = base + 'px';
		} finally {
			docking = false;
		}
	}

	/* --------------------------- 设置面板 --------------------------- */

	function el(tag, attrs, text) {
		var e = document.createElement(tag);
		if (attrs) for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) e.setAttribute(k, attrs[k]);
		if (text != null) e.textContent = text;
		return e;
	}

	function closeSheet() {
		var m = document.getElementById('aosl-mask');
		var s = document.getElementById('aosl-sheet');
		if (m && m.parentNode) m.parentNode.removeChild(m);
		if (s && s.parentNode) s.parentNode.removeChild(s);
	}

	function openSheet() {
		if (document.getElementById('aosl-sheet')) { closeSheet(); return; }
		closeDownloadPanel();

		var mask = el('div', { id: 'aosl-mask' });
		mask.addEventListener('click', closeSheet);

		var sheet = el('div', { id: 'aosl-sheet' });

		var head = el('div', { class: 'aosl-sh-head' });
		head.appendChild(el('b', null, '设置'));
		var btnX = el('button', null, '关闭');
		btnX.addEventListener('click', closeSheet);
		head.appendChild(btnX);
		sheet.appendChild(head);

		var body = el('div', { class: 'aosl-sh-body' });

		body.appendChild(el('div', { class: 'aosl-sep' }));

		var toggles = [
			['dark', '夜间模式'],
			['uiCN', '界面汉化'],
			['serverExclude', '服务器端排除标签'],
			['ratio', 'Kudos/Hits 质量比'],
			['readingTime', '列表页阅读时长'],
			['chapterStats', '作品页章节级统计'],
			['sortBar', '列表页排序按钮条'],
			['fillPage', '屏蔽后自动补满列表页'],
			['showBlockedNote', '显示"已屏蔽 N 条"提示']
		];
		toggles.forEach(function (t) {
			var lb = el('label');
			var cb = el('input', { type: 'checkbox' });
			cb.checked = !!conf[t[0]];
			cb.addEventListener('change', function () {
				conf[t[0]] = cb.checked;
				saveConf();
				if (t[0] === 'fillPage') resetFill();
				if (t[0] === 'dark') applyDark();
				if (t[0] === 'uiCN') applyUiCN();
				if (t[0] === 'serverExclude') { if (conf.serverExclude) location.reload(); }
				scan();
			});
			lb.appendChild(cb);
			lb.appendChild(el('span', null, t[1]));
			body.appendChild(lb);
		});

		var lbR = el('label');
		var cbR = el('input', { type: 'checkbox' });
		cbR.checked = !!conf.reorder;
		cbR.addEventListener('change', function () {
			conf.reorder = cbR.checked;
			saveConf();
			scan();
		});
		lbR.appendChild(cbR);
		lbR.appendChild(el('span', null, '把本页按质量比重排'));
		body.appendChild(lbR);

		body.appendChild(el('div', { class: 'aosl-sep' }));

		var r1 = el('div', { class: 'aosl-row' });
		r1.appendChild(el('span', null, '每分钟英文词数'));
		var i1 = el('input', { type: 'number', min: '50', max: '1000' });
		i1.value = conf.wordsPerMinute;
		i1.addEventListener('change', function () {
			conf.wordsPerMinute = Math.max(50, Math.min(1000, parseInt(i1.value, 10) || 250));
			saveConf(); scan();
		});
		r1.appendChild(i1);
		body.appendChild(r1);

		var r2 = el('div', { class: 'aosl-row' });
		r2.appendChild(el('span', null, '每分钟中文字数'));
		var i2 = el('input', { type: 'number', min: '100', max: '1200' });
		i2.value = conf.cjkPerMinute;
		i2.addEventListener('change', function () {
			conf.cjkPerMinute = Math.max(100, Math.min(1200, parseInt(i2.value, 10) || 350));
			saveConf(); scan();
		});
		r2.appendChild(i2);
		body.appendChild(r2);

		body.appendChild(el('div', { class: 'aosl-sep' }));

		var chips = el('div', { class: 'aosl-chips' });
		body.appendChild(chips);

		var addRow = el('div', { class: 'aosl-add' });
		var inp = el('input', { type: 'text', placeholder: '要屏蔽的 tag' });
		var btnAdd = el('button', { type: 'button' }, '添加');
		addRow.appendChild(inp);
		addRow.appendChild(btnAdd);
		body.appendChild(addRow);

		var entries = parseRuleLines(loadBlockText());

		function serialize() {
			return entries.map(function (e) { return e.raw; }).join('\n');
		}

		function applyRules() {
			saveBlockText(serialize());
			reloadRules();
			resetFill();
			scan();
		}

		function renderChips() {
			chips.innerHTML = '';
			entries.forEach(function (e, i) {
				if (!e.rule) return;
				var chip = el('span', { class: 'aosl-chip' });
				chip.appendChild(el('span', null, chipLabel(e.rule)));
				var x = el('button', { type: 'button' }, '×');
				x.addEventListener('click', function () {
					entries.splice(i, 1);
					renderChips();
					applyRules();
				});
				chip.appendChild(x);
				chips.appendChild(chip);
			});
		}

		function addFromInput() {
			var r = addBlockRule(inp.value);
			inp.value = '';
			if (r !== 'ok') return;
			entries = parseRuleLines(loadBlockText());
			renderChips();
		}

		btnAdd.addEventListener('click', addFromInput);
		inp.addEventListener('keydown', function (ev) {
			if (ev.key === 'Enter') { ev.preventDefault(); addFromInput(); }
		});

		renderChips();

		sheet.appendChild(body);

		var foot = el('div', { class: 'aosl-sh-foot' });
		var bDone = el('button', { class: 'primary' }, '完成');
		bDone.addEventListener('click', function () {
			closeSheet();
			var n = document.querySelectorAll('[' + MARK + '-blocked]').length;
			toast(rules.length ? ('已屏蔽 ' + n + ' 条') : '已清空');
		});
		foot.appendChild(bDone);
		sheet.appendChild(foot);

		(document.body || document.documentElement).appendChild(mask);
		(document.body || document.documentElement).appendChild(sheet);
	}

	/* ------------------ 选中文字 → 屏蔽这个 tag ------------------ */

	// 系统长按菜单是内核画的，脚本加不进按钮；
	// 但能监听 selectionchange，选中就浮出一个「屏蔽」按钮，等效且更快。

	function addBlockRule(rawText) {
		var norm = normalizeRuleInput(rawText);
		if (!norm) return 'empty';
		var idx = norm.indexOf(':');
		var lines = parseRuleLines(loadBlockText());
		var low = norm.toLowerCase();
		for (var i = 0; i < lines.length; i++) {
			if (lines[i].rule && lines[i].raw.toLowerCase() === low) return 'dup';
		}
		lines.push({
			raw: norm,
			rule: makeRule(norm.slice(0, idx), norm.slice(idx + 1))
		});
		saveBlockText(lines.map(function (e) { return e.raw; }).join('\n'));
		reloadRules();
		resetFill();                 // 规则变了，之前"补够了"的判断作废
		scan();
		return 'ok';
	}

	var selBar = null;
	var selText = '';
	var selTimer = null;

	function removeSelBar() {
		if (selBar && selBar.parentNode) selBar.parentNode.removeChild(selBar);
		selBar = null;
	}

	function readSelection() {
		try {
			var sel = window.getSelection();
			if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return '';
			var node = sel.anchorNode;
			var host = node && (node.nodeType === 3 ? node.parentNode : node);
			if (host && host.tagName && /^(INPUT|TEXTAREA)$/.test(host.tagName)) return '';
			if (host && host.closest && host.closest('#aosl-sheet, #aosl-dl')) return '';
			var txt = String(sel.toString() || '').replace(/\s+/g, ' ').trim();
			if (!txt || txt.length > 80) return '';
			if (!/[\u4e00-\u9fffA-Za-z0-9]/.test(txt)) return '';
			return txt;
		} catch (e) { return ''; }
	}

	function showSelBar(text) {
		removeSelBar();
		selText = text;

		var bar = document.createElement('div');
		bar.id = 'aosl-selbar';

		var doBtn = document.createElement('button');
		doBtn.type = 'button';
		doBtn.className = 'do';
		doBtn.textContent = '屏蔽「' + (text.length > 22 ? text.slice(0, 22) + '…' : text) + '」';

		var xBtn = document.createElement('button');
		xBtn.type = 'button';
		xBtn.className = 'x';
		xBtn.textContent = '×';

		// 手指按下时先别让选区被清掉，否则按钮会在点击生效前就消失
		function keep(e) { e.preventDefault(); e.stopPropagation(); }
		if (window.PointerEvent) {
			doBtn.addEventListener('pointerdown', keep);
			xBtn.addEventListener('pointerdown', keep);
		}

		doBtn.addEventListener('click', function (e) {
			e.preventDefault();
			e.stopPropagation();
			var r = addBlockRule(text);
			removeSelBar();
			try { window.getSelection().removeAllRanges(); } catch (err) { }
			var n = document.querySelectorAll('[' + MARK + '-blocked]').length;
			if (r === 'ok') toast('已加入屏蔽库' + (n ? '，已屏蔽 ' + n + ' 条' : ''));
			else if (r === 'dup') toast('这条已经在屏蔽库里了');
			else toast('没读到要屏蔽的文字');
		});

		xBtn.addEventListener('click', function (e) {
			e.preventDefault();
			e.stopPropagation();
			removeSelBar();
		});

		bar.appendChild(doBtn);
		bar.appendChild(xBtn);
		(document.body || document.documentElement).appendChild(bar);
		selBar = bar;
		return bar;
	}

	function onSelectionChange() {
		if (selTimer) clearTimeout(selTimer);
		selTimer = setTimeout(function () {
			selTimer = null;
			var t = readSelection();
			if (!t) { removeSelBar(); return; }
			if (t === selText && selBar) return;
			showSelBar(t);
		}, 220);
	}

	function initSelectionWatcher() {
		if (selWatched || !document.body) return;
		selWatched = true;
		document.addEventListener('selectionchange', onSelectionChange);
		window.addEventListener('scroll', function () { removeSelBar(); }, true);
	}

	var selWatched = false;

	/* ----------------------------- 扫描入口 ----------------------------- */

	/* --------------------------- 界面汉化 --------------------------- */

	// 只改开头的文本节点，不动子元素——章节标题后面挂着字数胶囊，
	// 用 textContent 赋值会把胶囊一起抹掉。
	function cnTitle(el) {
		if (!el || el.getAttribute(MARK + '-cn')) return;
		var first = el.firstChild;
		if (!first || first.nodeType !== 3) return;
		if (!/^\s*Chapter\s+\d+\s*[:：]?/i.test(first.nodeValue)) return;
		first.nodeValue = first.nodeValue.replace(/^\s*Chapter\s+(\d+)\s*([:：]?)\s*/i,
			function (all, n, colon) { return '第 ' + n + ' 章' + (colon ? '：' : ''); });
		el.setAttribute(MARK + '-cn', '1');
	}

	var CN_LABELS = {
		kudos: '点赞', comments: '评论', hits: '点击',
		bookmarks: '书签', words: '字数', chapters: '章节'
	};

	function cnLabel(el) {
		if (!el || el.getAttribute(MARK + '-cn')) return;
		var t = (el.textContent || '').trim();
		var key = t.toLowerCase().replace(/[:：]\s*$/, '');
		if (!CN_LABELS[key]) return;
		el.textContent = CN_LABELS[key];
		el.setAttribute(MARK + '-cn', '1');
	}

	function applyUiCN() {
		if (!conf.uiCN || !document.body) return;
		document.querySelectorAll('h3.title, h2.title').forEach(cnTitle);
		document.querySelectorAll('dt.kudos, dt.comments, dt.hits, dt.bookmarks, dt.words, dt.chapters')
			.forEach(cnLabel);
	}

	// 夜间模式：设置里手动打开，或 AO3 自己带了 dark 皮肤，两种都算开
	function applyDark() {
		var root = document.documentElement;
		if (!root) return;
		var on = !!conf.dark ||
			!!(document.body && document.body.classList.contains('dark'));
		if (on) root.classList.add('aosl-dark');
		else root.classList.remove('aosl-dark');
	}

	function scan() {
		if (scanning) return;
		scanning = true;
		try {
			injectStyle();
			applyDark();
			applyUiCN();
			document.querySelectorAll('li.work.blurb, li.bookmark.blurb, li.series.blurb').forEach(decorate);
			reorderList();
			blockedNote();
			buildSortBar();
			chapterScan();
			buildDock();
			initSelectionWatcher();
			buildPageNav();
			fillList();
		} finally {
			scanning = false;
			// 丢掉自己刚才改 DOM 产生的记录，否则会把观察器喂成死循环
			if (observer && observer.takeRecords) {
				try { observer.takeRecords(); } catch (e) { }
			}
		}
	}

	var pending = null;
	function schedule() {
		if (pending) return;
		pending = setTimeout(function () {
			pending = null;
			try { scan(); } catch (e) { }
		}, 160);
	}

	// —— 内核自检 ——
	// Via / Kiwi / Yandex 用的是系统 WebView，桌面和 iOS 用的是浏览器自己的引擎。
	// 分两档：缺了就整脚本跑不了的，和缺了只是某个功能用不了的。
	var MISSING = [];
	var LIMITED = [];
	if (typeof Promise !== 'function') MISSING.push('Promise');
	if (typeof MutationObserver !== 'function') MISSING.push('MutationObserver');
	if (typeof fetch !== 'function') LIMITED.push('fetch');
	if (typeof Blob !== 'function') LIMITED.push('Blob');
	if (MISSING.length) {
		try {
			console.error('[AO3 Stats Lite] 浏览器内核缺少 ' + MISSING.join(' / ') + '，脚本无法运行。');
		} catch (e) { }
		window.AO3StatsLite = { version: VERSION, unsupported: MISSING };
		if (document.body) {
			var warn = document.createElement('div');
			warn.textContent = 'AO3 Stats Lite 跑不起来：浏览器内核太旧（缺 ' + MISSING.join('、') + '），换个内核或浏览器再试';
			warn.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:99;padding:10px 12px;' +
				'background:#990000;color:#fff;font-size:13px;line-height:1.5;border-radius:8px;' +
				'box-shadow:0 4px 16px rgba(0,0,0,.25)';
			document.body.appendChild(warn);
		}
		return;
	}

	// 当前页面本身就是 Cloudflare 拒绝页：什么都不挂，免得和拦截提示打架
	if (document.body && isCfBlock(document.body.innerText)) {
		window.AO3StatsLite = { version: VERSION, blocked: true };
		return;
	}

	reloadRules();

	// 列表页：先把标签屏蔽规则交给服务器，页面回来就是干净的一页
	var jump = serverExcludeUrl();
	if (jump) {
		try { location.replace(jump); } catch (e) { }
		return;
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', schedule);
	} else {
		schedule();
	}

	// 建列表监视器。document-end 时 body 一般都在，但 Via 某些内核会晚一拍，
	// 这种时候等 DOMContentLoaded 再建，别把监听漏掉。
	function bindObserver() {
		if (!document.body || observer) return;
		observer = new MutationObserver(schedule);
		observer.observe(document.body, { childList: true, subtree: true });
	}
	bindObserver();
	if (!observer) document.addEventListener('DOMContentLoaded', bindObserver);

	// Via 里翻页不一定重跑脚本：从缓存恢复、站内前进后退、从后台切回来，
	// 拿到的都是原来那份 DOM，之前压上去的 display:none 也跟着被还原，
	// 于是屏蔽看着就"失效"了。这几个事件是能重新接管列表的时机。
	window.addEventListener('pageshow', schedule);
	window.addEventListener('popstate', schedule);
	document.addEventListener('visibilitychange', function () {
		if (document.visibilityState === 'visible') schedule();
	});

	// 兜底：刚打开时列表可能还在陆续往外吐，隔一会儿再看两眼
	[600, 1600, 3200].forEach(function (ms) { setTimeout(schedule, ms); });

	// 保活：有些 WebView 恢复页面时会把条目一起搬回来、display 却被清掉，
	// 属性还在但东西又露出来了。这种 DOM 没变化，MutationObserver 看不见，只能定期补一刀。
	setInterval(function () {
		if (document.visibilityState && document.visibilityState !== 'visible') return;
		var marked = document.querySelectorAll('[' + MARK + '-blocked]');
		for (var i = 0; i < marked.length; i++) {
			if (marked[i].style.display !== 'none') { schedule(); return; }
		}
	}, 2000);

	// 站内翻页如果走的是 pushState，地址变了但不一定会重跑脚本。
	// 盯着地址栏：一变就当成新页面，补页状态清零重来。
	var lastHref = location.href;
	setInterval(function () {
		if (location.href === lastHref) return;
		lastHref = location.href;
		resetFill();
		schedule();
	}, 700);

	window.AO3StatsLite = {
		scan: scan,
		config: conf,
		version: VERSION,
		limited: LIMITED,
		shell: SHELL,
		reloadRules: reloadRules,
		parseRules: parseRules,
		countText: countText,
		openSheet: openSheet,
		closeSheet: closeSheet,
		openDownloadPanel: openDownloadPanel,
		closeDownloadPanel: closeDownloadPanel,
		collectWork: collectWork,
		extractWork: extractWork,
		chapterList: chapterList,
		chapterBodyHtml: chapterBodyHtml,
		chapterIdsOf: chapterIdsOf,
		fillMissing: fillMissing,
		chapterMeta: chapterMeta,
		fullWorkUrl: fullWorkUrl,
		fetchFullWork: fetchFullWork,
		packAndSave: packAndSave,
		addBlockRule: addBlockRule,
		showSelBar: showSelBar,
		removeSelBar: removeSelBar,
		readSelection: readSelection,
		normalizeRuleInput: normalizeRuleInput,
		buildEpub: buildEpub,
		buildHtml: buildHtml,
		buildTxt: buildTxt,
		zipStore: zipStore,
		crc32: crc32,
		fillList: fillList,
		resetFill: resetFill
	};
})();
