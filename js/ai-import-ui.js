// ============================================================
// ai-import-ui.js — AI 方案导入面板（精简干净版 v3）
// 依赖：ai-spec.js / ai-spec-generator.js / state / renderAll / Utils.clipboard
// 加载顺序：必须晚于 ai-spec.js / ai-spec-generator.js
// ============================================================

window.__AI_IMPORT_UI_READY__ = true;

const AiImportUI = (function () {
    let inited = false;
    let _lastChosenSpec = null;
    let _lastSpecInputSnapshot = '';

    function ensurePanel() {
        let panel = document.getElementById('ai-import-panel');
        if (panel) return panel;

        const sidebar = document.querySelector('.sidebar-left');
        if (!sidebar) return null;

        panel = document.createElement('div');
        panel.id = 'ai-import-panel';
        panel.className = 'panel-section';
        panel.style.maxHeight = 'none';

        panel.innerHTML = [
            '<h3 style="display:flex;justify-content:space-between;align-items:center;">',
            '  <span><i class="fa-solid fa-wand-magic-sparkles"></i> AI 生成封面</span>',
            '  <button id="ai-panel-toggle" class="btn" style="padding:0 6px;font-size:10px;height:20px;" title="折叠/展开"><i class="fa-solid fa-chevron-up"></i></button>',
            '</h3>',
            '<div id="ai-panel-body">',

            // Stepper 时间线
            '<div id="ai-stepper" style="display:flex;align-items:flex-start;justify-content:space-between;gap:0;margin:6px 0 12px;">',
            '  <div class="ai-step" data-step="1" style="flex:1;text-align:center;position:relative;">',
            '    <div class="ai-step-dot" style="width:22px;height:22px;border-radius:50%;margin:0 auto 4px;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;border:2px solid #30363d;background:#0d1117;color:#6e7681;">1</div>',
            '    <div class="ai-step-label" style="font-size:10px;color:#6e7681;line-height:1.2;">粘贴原文</div>',
            '  </div>',
            '  <div class="ai-step" data-step="2" style="flex:1;text-align:center;position:relative;">',
            '    <div class="ai-step-dot" style="width:22px;height:22px;border-radius:50%;margin:0 auto 4px;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;border:2px solid #30363d;background:#0d1117;color:#6e7681;">2</div>',
            '    <div class="ai-step-label" style="font-size:10px;color:#6e7681;line-height:1.2;">复制提示词</div>',
            '  </div>',
            '  <div class="ai-step" data-step="3" style="flex:1;text-align:center;position:relative;">',
            '    <div class="ai-step-dot" style="width:22px;height:22px;border-radius:50%;margin:0 auto 4px;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;border:2px solid #30363d;background:#0d1117;color:#6e7681;">3</div>',
            '    <div class="ai-step-label" style="font-size:10px;color:#6e7681;line-height:1.2;">打开 AI / API</div>',
            '  </div>',
            '  <div class="ai-step" data-step="4" style="flex:1;text-align:center;position:relative;">',
            '    <div class="ai-step-dot" style="width:22px;height:22px;border-radius:50%;margin:0 auto 4px;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;border:2px solid #30363d;background:#0d1117;color:#6e7681;">4</div>',
            '    <div class="ai-step-label" style="font-size:10px;color:#6e7681;line-height:1.2;">粘贴 AI 回复</div>',
            '  </div>',
            '</div>',

            // 节点 1：粘贴原文
            '<div id="ai-node-1" class="ai-node" data-node="1" style="margin-bottom:10px;">',
            '  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">',
            '    <span style="font-size:11px;color:#c9d1d9;font-weight:600;">① 粘贴原文</span>',
            '    <button id="ai-clear-1" class="btn" style="padding:0 6px;font-size:10px;height:20px;">清空</button>',
            '  </div>',
            '  <textarea id="ai-chunk-input" rows="5" style="width:100%;background:#161b22;border:1px solid #30363d;color:#c9d1d9;padding:6px;border-radius:4px;font-size:11px;resize:vertical;font-family:monospace;" placeholder="把要排版的原文粘贴到这里（可用 --- / *** / === 分块）..."></textarea>',
            '</div>',

            // 节点 2：复制提示词，只复制，不打开网页
            '<div id="ai-node-2" class="ai-node" data-node="2" style="margin-bottom:10px;opacity:0.4;">',
            '  <div style="font-size:11px;color:#c9d1d9;font-weight:600;margin-bottom:4px;">② 复制提示词</div>',
            '  <button id="ai-one-click" class="btn btn-primary" style="width:100%;justify-content:center;font-size:11px;" disabled><i class="fa-solid fa-copy"></i> 复制提示词</button>',
            '  <div id="ai-node-2-hint" style="font-size:10px;color:#6e7681;margin-top:4px;line-height:1.4;">需要先在 ① 中粘贴原文</div>',
            '</div>',

            // 节点 3：打开 AI / API
            '<div id="ai-node-3" class="ai-node" data-node="3" style="margin-bottom:10px;opacity:0.4;">',
            '  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">',
            '    <span style="font-size:11px;color:#c9d1d9;font-weight:600;">③ 打开 AI / API 生成</span>',
            '    <span id="ai-selected-web-source" style="font-size:10px;color:#6e7681;">DeepSeek</span>',
            '  </div>',
            '  <div style="display:flex;gap:6px;">',
            '    <button id="ai-open-web" class="btn" style="flex:1;justify-content:center;font-size:11px;" disabled><i class="fa-solid fa-arrow-up-right-from-square"></i> 打开 AI</button>',
            '    <button id="ai-api-generate" class="btn" style="flex:1;justify-content:center;font-size:11px;" disabled><i class="fa-solid fa-bolt"></i> API 生成（V1）</button>',
            '  </div>',
            '  <button id="ai-v2-generate" class="btn" style="width:100%;justify-content:center;font-size:11px;margin-top:5px;" disabled><i class="fa-solid fa-wand-magic-sparkles"></i> AI V2 生成（自定义底衬）</button>',
            '  <div id="ai-node-3-hint" style="font-size:10px;color:#6e7681;margin-top:4px;line-height:1.4;">网页来源和 API Key 在「高级选项」中管理</div>',
            '</div>',

            // 节点 4：粘贴 AI 回复，自动对比并应用
            '<div id="ai-node-4" class="ai-node" data-node="4" style="margin-bottom:10px;opacity:0.4;">',
            '  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">',
            '    <span style="font-size:11px;color:#c9d1d9;font-weight:600;">④ 粘贴 AI 回复的 JSON</span>',
            '    <button id="ai-clear-4" class="btn" style="padding:0 6px;font-size:10px;height:20px;">清空</button>',
            '  </div>',
            '  <textarea id="ai-spec-input" rows="6" style="width:100%;background:#161b22;border:1px solid #30363d;color:#c9d1d9;padding:6px;border-radius:4px;font-size:11px;resize:vertical;font-family:monospace;" placeholder="把 AI 回复的 JSON 粘贴到这里，会自动对比并应用..." disabled></textarea>',
            '  <div id="ai-node-4-hint" style="font-size:10px;color:#6e7681;margin-top:4px;line-height:1.4;">需要先完成 ② 复制提示词，或直接用 ③ API 生成</div>',
            '</div>',

            // AI 回复回填提示：不阻塞、可撤销
            '<div id="ai-reply-notice" role="status" aria-live="polite" style="display:none;margin:8px 0 10px;padding:7px 9px;background:#0d1117;border:1px solid #30363d;border-radius:6px;font-size:10px;line-height:1.5;color:#8b949e;"></div>',

            // 高级选项（折叠）：DOM 中会移动到 ③ 底部、④ 上方
            '<div id="ai-advanced-wrap" style="border-top:1px dashed #30363d;padding-top:8px;margin-top:8px;">',
            '  <button id="ai-advanced-toggle" class="btn" style="width:100%;justify-content:space-between;font-size:11px;padding:4px 8px;"><span><i class="fa-solid fa-sliders"></i> 高级选项</span><i class="fa-solid fa-chevron-down" style="font-size:9px;"></i></button>',
            '  <div id="ai-advanced-body" style="display:none;margin-top:8px;padding:8px;background:#0d1117;border:1px solid #30363d;border-radius:6px;">',
            // 网页来源（单选）
            '    <div style="font-size:11px;color:#c9d1d9;font-weight:600;margin-bottom:4px;"><i class="fa-solid fa-globe"></i> 网页来源（单选）</div>',
            '    <div id="ai-web-source-list" style="margin-bottom:6px;"></div>',
            '    <div style="display:flex;gap:4px;margin-bottom:4px;">',
            '      <input id="ai-web-name" placeholder="名称" style="width:72px;background:#161b22;border:1px solid #30363d;color:#c9d1d9;padding:3px 5px;border-radius:4px;font-size:10px;">',
            '      <input id="ai-web-url" placeholder="https://..." style="flex:1;min-width:0;background:#161b22;border:1px solid #30363d;color:#c9d1d9;padding:3px 5px;border-radius:4px;font-size:10px;">',
            '      <button id="ai-web-add" class="btn" style="padding:0 6px;font-size:10px;height:24px;">添加</button>',
            '    </div>',
            '    <div style="display:flex;gap:4px;margin-bottom:8px;">',
            '      <button id="ai-web-delete" class="btn" style="flex:1;justify-content:center;font-size:10px;height:22px;">删除选中</button>',
            '      <button id="ai-web-reset" class="btn" style="flex:1;justify-content:center;font-size:10px;height:22px;">恢复默认</button>',
            '    </div>',
            // API 来源
            '    <div style="border-top:1px dashed #30363d;padding-top:8px;margin-bottom:8px;">',
            '      <div style="font-size:11px;color:#c9d1d9;font-weight:600;margin-bottom:4px;"><i class="fa-solid fa-key"></i> DeepSeek API</div>',
            '      <div style="font-size:10px;color:#6e7681;margin-bottom:4px;">Endpoint 固定为官方接口；Key 只保存在本机</div>',
            '      <input id="ai-api-key" type="password" placeholder="DeepSeek API Key" autocomplete="off" style="width:100%;box-sizing:border-box;background:#161b22;border:1px solid #30363d;color:#c9d1d9;padding:4px 6px;border-radius:4px;font-size:10px;margin-bottom:4px;">',
            '      <div style="display:flex;gap:4px;margin-bottom:4px;">',
            '        <select id="ai-api-model" style="flex:1;min-width:0;background:#161b22;border:1px solid #30363d;color:#c9d1d9;padding:3px 5px;border-radius:4px;font-size:10px;">',
            '          <option value="deepseek-flash">deepseek-flash</option>',
            '          <option value="deepseek-chat">deepseek-chat</option>',
            '          <option value="deepseek-reasoner">deepseek-reasoner</option>',
            '          <option value="__custom">自定义模型…</option>',
            '        </select>',
            '        <input id="ai-api-max-output" type="number" min="1024" max="131072" step="1024" value="32768" title="最大输出 tokens" style="width:76px;background:#161b22;border:1px solid #30363d;color:#c9d1d9;padding:3px 5px;border-radius:4px;font-size:10px;">',
            '      </div>',
            '      <input id="ai-api-model-custom" placeholder="自定义模型名" style="display:none;width:100%;box-sizing:border-box;background:#161b22;border:1px solid #30363d;color:#c9d1d9;padding:3px 5px;border-radius:4px;font-size:10px;margin-bottom:4px;">',
            '      <div style="display:flex;gap:4px;margin-bottom:4px;">',
            '        <button id="ai-api-save" class="btn" style="flex:1;justify-content:center;font-size:10px;height:24px;">保存</button>',
            '        <button id="ai-api-test" class="btn" style="flex:1;justify-content:center;font-size:10px;height:24px;">测试</button>',
            '        <button id="ai-api-delete" class="btn" style="flex:1;justify-content:center;font-size:10px;height:24px;">删除</button>',
            '      </div>',
            '      <div id="ai-api-status" style="font-size:10px;color:#6e7681;line-height:1.4;">未保存 API Key</div>',
            '    </div>',
            '    <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#8b949e;cursor:pointer;margin-bottom:6px;">',
            '      <input type="checkbox" id="ai-append-mode" style="accent-color:#ff2442;cursor:pointer;"> 加到现有封面后面（不覆盖）',
            '    </label>',
            '    <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#8b949e;cursor:pointer;margin-bottom:6px;">',
            '      <input type="checkbox" id="ai-strict-mode" style="accent-color:#ff2442;cursor:pointer;"> 严格校验（警告也视为错误）',
            '    </label>',
            '    <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#8b949e;cursor:pointer;margin-bottom:6px;">',
            '      <input type="checkbox" id="ai-no-stroke" style="accent-color:#ff2442;cursor:pointer;"> 不要描边类特效（提示词排除，粘贴方案自动换品牌渐变）',
            '    </label>',
            '    <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#8b949e;cursor:pointer;margin-bottom:6px;">',
            '      <input type="checkbox" id="ai-auto-decorate" checked style="accent-color:#ff2442;cursor:pointer;"> 自动配贴纸',
            '    </label>',
            '    <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px;">',
            '      <span style="font-size:11px;color:#8b949e;white-space:nowrap;">应用后：</span>',
            '      <select id="ai-auto-export" style="flex:1;background:#161b22;border:1px solid #30363d;color:#c9d1d9;padding:3px 6px;border-radius:4px;font-size:11px;">',
            '        <option value="none">不导出</option>',
            '        <option value="current">仅当前页</option>',
            '        <option value="all">全部页 PNG</option>',
            '      </select>',
            '    </div>',
            '    <div style="display:flex;gap:6px;margin-top:6px;">',
            '      <button id="ai-fallback-apply" class="btn" style="flex:1;justify-content:center;font-size:11px;" title="不依赖 AI，直接用原文生成可用封面"><i class="fa-solid fa-bolt"></i> 本地快速生成</button>',
            '      <button id="ai-undo-apply" class="btn" style="flex:1;justify-content:center;font-size:11px;" title="撤销上次 AI 应用"><i class="fa-solid fa-rotate-left"></i> 撤销应用</button>',
            '    </div>',
            '    <div style="display:flex;gap:6px;margin-top:6px;">',
            '      <select id="ai-history-select" style="flex:1;background:#161b22;border:1px solid #30363d;color:#c9d1d9;padding:4px 8px;border-radius:4px;font-size:11px;">',
            '        <option value="">最近方案（点此载入）</option>',
            '      </select>',
            '    </div>',
            '  </div>',
            '</div>',

            // 状态栏
            '<div id="ai-status-bar" style="margin-top:10px;padding:6px 8px;background:#0d1117;border:1px solid #30363d;border-radius:6px;font-size:10px;color:#8b949e;line-height:1.5;">等待在 ① 中粘贴原文…</div>',

            // 结果区
            '<div id="ai-spec-result" style="margin-top:8px;font-size:11px;line-height:1.5;"></div>',

            '</div>',
            '<input type="file" id="ai-pack-file" accept=".json,application/json" multiple style="display:none;">',
            '<input type="file" id="ai-backup-file" accept=".json,application/json" style="display:none;">'
        ].join('');

        // ③ 的配置（高级选项）放到 ③ 最下面、④ 粘贴回复上方。
        (function moveAdvancedToStep3() {
            const wrap = panel.querySelector('#ai-advanced-wrap');
            const node4 = panel.querySelector('#ai-node-4');
            if (wrap && node4 && wrap.parentNode && node4.parentNode === wrap.parentNode) {
                wrap.parentNode.insertBefore(wrap, node4);
            }
        })();

        sidebar.insertBefore(panel, sidebar.firstChild);
        bindPanelEvents();
        return panel;
    }

    function showResult(html, kind) {
        const el = document.getElementById('ai-spec-result');
        if (!el) return;
        const color = kind === 'error' ? '#f85149' : (kind === 'warn' ? '#f1e05a' : '#7ee787');
        el.style.color = color;
        el.innerHTML = html;
    }

    /**
     * 依次执行两条硬约束（安全区越界 / 单页高度预算）。
     * 失败时统一渲染错误提示并返回 ok:false，成功返回 { ok:true, spec }。
     * 历史重复：parseSpec 主路径与兜底路径各写了完全相同的一份（共 4 段）。
     */
    function applyHardConstraints(spec) {
        if (typeof enforceSafeAreaHardConstraint === 'function') {
            const a = enforceSafeAreaHardConstraint(spec);
            if (!a.ok) {
                const failures = a.failures || [];
                const lines = failures.map(f => '· 第 ' + f.page + ' 页图层 ' + f.layer + '：' + f.reason);
                showResult(
                    '<div style="color:#f85149;line-height:1.6;"><b>❌ 安全区越界无法自动修复（' + failures.length + ' 处）</b><br>' +
                    lines.join('<br>') +
                    '<br><small style="color:#8b949e;">请把上面的提示贴回 AI，让它删减内容或拆页后重新生成。</small></div>',
                    'error'
                );
                return { ok: false, spec: spec };
            }
            spec = a.spec;
        }
        if (typeof enforceHeightBudget === 'function') {
            const b = enforceHeightBudget(spec);
            if (!b.ok) {
                const pages = b.pages || [];
                const lines = pages.map(p => '· 第 ' + p.page + ' 页总高 ' + p.total + 'px，超出预算 ' + (p.total - p.budget) + 'px（预算 ' + p.budget + 'px）');
                showResult(
                    '<div style="color:#f85149;line-height:1.6;"><b>❌ 单页文字总高度超出预算（' + pages.length + ' 页）</b><br>' +
                    lines.join('<br>') +
                    '<br><small style="color:#8b949e;">请让 AI 把超出的页拆成两页，或删减内容后重新生成。</small></div>',
                    'error'
                );
                return { ok: false, spec: spec };
            }
        }
        return { ok: true, spec: spec };
    }

    /** 把每层 height 同步为实测高度（唯一实现：ai-spec.js → syncSpecTextHeights） */
    function syncHeights(spec) {
        if (!spec) return;
        if (typeof syncSpecTextHeights === 'function') syncSpecTextHeights(spec);
    }

    function sanitizeBrandInSpec(spec) {
        if (!spec || typeof sanitizeSpecBrand !== 'function') return spec;
        let strict = false;
        try {
            strict = !!(window.BrandManager && BrandManager.isStrictColors && BrandManager.isStrictColors());
        } catch (e) {}
        try { sanitizeSpecBrand(spec, { strict: strict }); } catch (e) {}
        return spec;
    }

    function parseSpec() {
        const ta = document.getElementById('ai-spec-input');
        if (!ta) return null;
        const raw = (ta.value || '').trim();
        if (!raw) {
            showResult('❌ 请先粘贴 JSON', 'error');
            return null;
        }

        let text = raw;
        if (typeof repairTruncatedJson === 'function') {
            const fixed = repairTruncatedJson(text);
            if (fixed && fixed.trim().endsWith('}')) {
                try { JSON.parse(fixed); text = fixed; } catch (e) {}
            }
        }
        if (typeof repairAiJsonText === 'function') {
            text = repairAiJsonText(text) || text;
        } else {
            const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
            if (fence) text = fence[1].trim();
        }

        try {
            let spec = JSON.parse(text);
            if (typeof fixSpecStructure === 'function') spec = fixSpecStructure(spec);
            if (typeof migrateSpecToLatest === 'function') spec = migrateSpecToLatest(spec);
            if (typeof migrateSpec === 'function') spec = migrateSpec(spec);
            // ✅ 硬约束 A+B：安全区越界 / 单页高度预算，修不好直接返回 null
            const guard = applyHardConstraints(spec);
            if (!guard.ok) return null;
            return sanitizeBrandInSpec(guard.spec);
        } catch (e) {
            if (typeof extractMultipleSpecs === 'function') {
                const multi = extractMultipleSpecs(raw);
                if (multi.length >= 1) {
                    const fixed = multi.map(s => (typeof fixSpecStructure === 'function') ? fixSpecStructure(s) : s);
                    let best = (typeof pickBestSpec === 'function') ? pickBestSpec(fixed) : fixed[0];
                    if (best) {
                        if (typeof migrateSpec === 'function') best = migrateSpec(best);
                        // 与主路径一致：硬约束不过则整份作废
                        const guard2 = applyHardConstraints(best);
                        if (!guard2.ok) return null;
                        best = guard2.spec;
                        if (multi.length > 1) {
                            showResult('📦 检测到 ' + multi.length + ' 份候选方案，已自动选最高质量的一份。', 'ok');
                        }
                        return sanitizeBrandInSpec(best);
                    }
                }
            }
            const msg = String(e.message || '');
            showResult('❌ JSON 解析失败：' + msg, 'error');
            try { if (typeof saveDebugSnapshot === 'function') saveDebugSnapshot(raw, { stage: 'parseFail', error: msg }); } catch (err) {}
            return null;
        }
    }

    function renderValidateResult(r) {
        const parts = [];
        let spec = null;
        try { spec = parseSpec(); } catch (e) { spec = null; }
        if (spec && typeof scoreSpecQuality === 'function') {
            const q = scoreSpecQuality(spec);
            const color = q.total >= 80 ? '#7ee787' : (q.total >= 60 ? '#f1e05a' : '#f85149');
            parts.push('<div style="padding:6px 8px;background:#0d1117;border:1px solid #30363d;border-radius:6px;margin-bottom:6px;"><span style="font-size:14px;font-weight:700;color:' + color + ';">质量 ' + q.total + '</span><span style="font-size:10px;color:#6e7681;"> / 100</span></div>');
        }
        parts.push(r.ok ? '✅ 校验通过' : '❌ 校验未通过');
        if (r.errors && r.errors.length) {
            parts.push('<div style="color:#f85149;margin-top:4px;"><b>错误 ' + r.errors.length + ' 条：</b><br>' + r.errors.map(e => '· ' + e).join('<br>') + '</div>');
        }
        if (r.warnings && r.warnings.length) {
            parts.push('<div style="color:#f1e05a;margin-top:4px;"><b>警告 ' + r.warnings.length + ' 条（已自动修复）：</b><br>' + r.warnings.slice(0, 10).map(w => '· ' + w).join('<br>') + (r.warnings.length > 10 ? '<br>…还有 ' + (r.warnings.length - 10) + ' 条' : '') + '</div>');
        }
        // ✅ 语义多样性检查（不阻断，只提示）
        try {
            if (spec && typeof validateSpecSemantics === 'function') {
                const sm = validateSpecSemantics(spec);
                if (sm.warnings && sm.warnings.length) {
                    parts.push('<div style="color:#f1e05a;margin-top:6px;padding:6px 8px;background:rgba(241,224,90,0.06);border:1px solid rgba(241,224,90,0.3);border-radius:6px;"><b>🎨 视觉多样性提示（' + sm.warnings.length + ' 条，不影响应用）：</b><br>' + sm.warnings.map(w => '· ' + w).join('<br>') + '</div>');
                }
                if (sm.metrics && sm.metrics.layersWithEffect > 0) {
                    const famList = Object.keys(sm.metrics.families || {}).map(f => f + '×' + sm.metrics.families[f]).join(' · ');
                    parts.push('<div style="color:#8b949e;margin-top:4px;font-size:10px;">视觉机制分布：' + famList + (sm.metrics.coverFamily ? ' · 封面机制：' + sm.metrics.coverFamily : '') + '</div>');
                }
            }
        } catch (e) {
            if (window.Utils && Utils.log) Utils.log.warn('[AiImportUI] 语义多样性检查失败', e);
        }
        showResult(parts.join(''), r.ok ? 'ok' : 'error');
    }

    function runValidate(spec) {
        const strictCb = document.getElementById('ai-strict-mode');
        const strict = !!(strictCb && strictCb.checked);
        if (strict && typeof validateSpecStrict === 'function') return validateSpecStrict(spec);
        return validateSpec(spec);
    }

    async function doValidate() {
        const raw = (document.getElementById('ai-spec-input') || {}).value || '';
        let specs = [];
        try { specs = splitRawSpecs(raw); } catch (e) { specs = []; }
        if (specs.length >= 2) {
            const list = rankSpecsLocal(specs);
            if (list.length >= 2) {
                openMultiCandidatePreview(list, (chosen) => {
                    if (!chosen) { showResult('已取消候选选择。', 'info'); return; }
                    // ✅ 不覆盖 ai-spec-input，保留 3 份原始 JSON 供后续「打开对比」
                    _lastChosenSpec = chosen.spec;
                    _lastSpecInputSnapshot = raw;
                    window.__aiChosen = true;
                    const r = runValidate(chosen.spec);
                    renderValidateResult(r);
                    showResult('✅ 已选中方案 ' + String.fromCharCode(65 + list.indexOf(chosen)) + '（质量 ' + chosen.quality + '，' + chosen.pages + ' 页）', 'ok');
                });
                return;
            }
        }
        const spec = parseSpec();
        if (!spec) return;
        const r = runValidate(spec);
        renderValidateResult(r);
    }

    async function doPreview() {
        const raw = (document.getElementById('ai-spec-input') || {}).value || '';
        let specs = [];
        try { specs = splitRawSpecs(raw); } catch (e) { specs = []; }

        if (specs.length >= 2) {
            const list = rankSpecsLocal(specs);
            if (list.length >= 2) {
                // 多方案底衬查询/应用包含异步等待；先捕获画布，避免等待期间覆盖用户编辑。
                const previewCanvasSnapshot = typeof captureAiApplyCanvasState === 'function'
                    ? captureAiApplyCanvasState()
                    : null;
                if (!previewCanvasSnapshot || typeof isAiApplyCanvasStateUnchanged !== 'function') {
                    showResult('❌ 画布保护校验未就绪，已取消多方案预览应用；当前画布未修改。', 'error');
                    return;
                }
                const planMeta = [];
                const plansByLabel = {};
                const validCandidates = [];
                const rejectedCandidates = [];
                list.forEach((item, index) => {
                    const label = String.fromCharCode(65 + index);
                    let validation;
                    try {
                        // 保留既有行为：先修复可自动修复的几何问题，再执行品牌硬校验。
                        if (typeof autoFitToSafeArea === 'function') {
                            try { autoFitToSafeArea(item.spec, {}); } catch (e) {}
                        }
                        syncHeights(item.spec);
                        validation = runValidate(item.spec);
                    } catch (error) {
                        validation = {
                            ok: false,
                            errors: [error && error.message ? error.message : '方案校验异常']
                        };
                    }
                    if (!validation || validation.ok !== true) {
                        rejectedCandidates.push({
                            label,
                            errors: validation && Array.isArray(validation.errors) ? validation.errors : ['方案校验未通过']
                        });
                        return;
                    }
                    validCandidates.push({ item, index });
                });
                if (!validCandidates.length) {
                    const rejectedCount = rejectedCandidates.length;
                    showResult('❌ A/B/C 候选方案均未通过校验（' + rejectedCount +
                        ' 套），未切换方案、未修改当前画布。请修正错误后重新导入。', 'error');
                    return;
                }
                for (const candidate of validCandidates) {
                    const item = candidate.item;
                    const label = String.fromCharCode(65 + candidate.index);
                    let normalized = [];
                    try {
                        if (typeof validateCustomBackdropRefs !== 'function' ||
                            typeof applySpecBackdropRefsThroughLibrary !== 'function') {
                            throw new Error('统一自定义底衬校验/应用接口未就绪');
                        }
                        // 语法校验无法证明素材真实存在；每个候选必须重新查询本机目录。
                        const backdropRefErrors = await validateCustomBackdropRefs(item.spec);
                        if (backdropRefErrors.length) {
                            rejectedCandidates.push({ label, errors: backdropRefErrors });
                            continue;
                        }
                        normalized = (item.spec.pages || []).map((p, i) => normalizeSpecPage(p, i));
                        if (!normalized.length) {
                            rejectedCandidates.push({ label, errors: ['方案没有可用页面'] });
                            continue;
                        }
                        // 必须先在临时图层上通过统一 BackdropLibrary 应用，不能把 AI 原始引用直接写进画布。
                        const backdropApplyErrors = await applySpecBackdropRefsThroughLibrary(normalized);
                        if (backdropApplyErrors.length) {
                            rejectedCandidates.push({ label, errors: backdropApplyErrors });
                            continue;
                        }
                    } catch (error) {
                        rejectedCandidates.push({
                            label,
                            errors: [error && error.message ? error.message : '方案底衬校验/应用失败']
                        });
                        continue;
                    }
                    normalized.forEach(p => { p._planLabel = label; });
                    // ✅ 页码：单页不加；多页每页加 "01 / 07"
                    try {
                        if (window.PageNumbers && PageNumbers.ensurePageNumbers) {
                            PageNumbers.ensurePageNumbers(normalized);
                        }
                    } catch (e) {}
                    plansByLabel[label] = normalized;
                    planMeta.push({ label, pageCount: normalized.length, quality: item.quality });
                }
                const totalPages = Object.keys(plansByLabel).reduce(function(s, k){ return s + plansByLabel[k].length; }, 0);
                if (!planMeta.length || totalPages === 0) {
                    showResult('❌ 候选方案均未通过品牌/底衬完整校验，未切换方案、未修改当前画布。请修正错误后重新导入。', 'error');
                    return;
                }
                if (!isAiApplyCanvasStateUnchanged(previewCanvasSnapshot)) {
                    showResult('⚠️ 方案准备期间画布内容已变化，已取消本次多方案应用；你的当前修改已保留，请重新预览。', 'warn');
                    return;
                }
                try {
                    window.__aiSpecBackup = {
                        appliedAt: Date.now(),
                        pages: JSON.parse(JSON.stringify(state.pages || [])),
                        currentPageId: state.currentPageId,
                        background: state.background ? JSON.parse(JSON.stringify(state.background)) : null
                    };
                } catch (e) {}
                _lastSpecInputSnapshot = raw;
                window.__aiChosen = true;
                injectPlanSwitcher(planMeta, plansByLabel);
                window.__aiApplied = true;
                if (typeof window.__aiRefreshStepper === 'function') window.__aiRefreshStepper();
                try { refreshHistorySelect(); } catch (e) {}
                if (rejectedCandidates.length) {
                    showResult('⚠️ 已排除 ' + rejectedCandidates.length +
                        ' 套未通过完整校验（含本机底衬检查）的候选；当前只提供通过校验的方案切换。', 'warn');
                } else {
                    showResult('✅ 已应用通过品牌与本机底衬完整校验的 A/B/C 方案。顶部切换方案，画布整页替换为对应方案。', 'ok');
                }
                if (typeof showBgToast === 'function') showBgToast('AI 有效方案已就绪，可切换');
                return;
            }
        }

        const spec = parseSpec();
        if (!spec) return;
        if (specs.length === 1) {
            showResult('⚠️ 只检测到 1 份方案。如果 AI 应输出 3 份，请检查复制是否完整。\n正在应用…', 'warn');
        } else {
            showResult('⏳ 正在应用…', 'warn');
        }
        if (typeof autoFitToSafeArea === 'function') {
            try { autoFitToSafeArea(spec, {}); } catch (e) {}
        }
        syncHeights(spec);
        const appendCb2 = document.getElementById('ai-append-mode');
        const append2 = !!(appendCb2 && appendCb2.checked);
        const decCb2 = document.getElementById('ai-auto-decorate');
        const autoDecorate2 = !(decCb2 && !decCb2.checked);
        let r;
        try { r = await applyCoverSpec(spec, { dryRun: false, append: append2, autoDecorate: autoDecorate2 }); }
        catch (e) { showResult('❌ 应用失败：' + e.message, 'error'); return; }
        if (!r || r.ok === false || !r.applied) {
            const errs = (r && r.errors) ? r.errors.join('；') : '未知错误';
            showResult('❌ 方案不合规，无法应用：' + errs, 'error');
            return;
        }
        removePlanSwitcher();
        window.__aiApplied = true;
        if (typeof window.__aiRefreshStepper === 'function') window.__aiRefreshStepper();
        try { refreshHistorySelect(); } catch (e) {}
        showResult('✅ 已应用到画布（共 ' + (r.pages ? r.pages.length : 0) + ' 页）', 'ok');
        if (typeof showBgToast === 'function') showBgToast('AI 方案已应用 ✓');
    }

    // ✅ 悬浮胶囊条：fixed 挂 body 上，按 canvas-container 位置定位，避免被 renderCanvas 的 innerHTML 清空
    function injectPlanSwitcher(planMeta, plansByLabel) {
        removePlanSwitcher();
        const container = document.querySelector('.canvas-container');
        if (!container) return;

        const bar = document.createElement('div');
        bar.id = 'ai-plan-switcher';
        bar.style.cssText = [
            'position:fixed',
            'z-index:9000',
            'display:inline-flex',
            'gap:6px',
            'align-items:center',
            'padding:6px 8px',
            'background:rgba(13,17,23,0.94)',
            'border:1px solid #30363d',
            'border-radius:10px',
            'box-shadow:0 4px 14px rgba(0,0,0,0.4)',
            'backdrop-filter:blur(6px)'
        ].join(';');

        // ✅ 拖动把手：用户手动定位后停用自动重定位
        let userPinned = false;
        let dragOffset = null;
        const dragHandle = document.createElement('span');
        dragHandle.textContent = '⠿';
        dragHandle.title = '拖动以固定位置（双击恢复自动跟随）';
        dragHandle.style.cssText = 'cursor:grab;color:#6e7681;font-size:14px;padding:0 4px;user-select:none;line-height:1;';
        dragHandle.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            const r = bar.getBoundingClientRect();
            dragOffset = { dx: e.clientX - r.left, dy: e.clientY - r.top };
            dragHandle.style.cursor = 'grabbing';
            dragHandle.setPointerCapture(e.pointerId);
        });
        dragHandle.addEventListener('pointermove', (e) => {
            if (!dragOffset) return;
            bar.style.left = (e.clientX - dragOffset.dx) + 'px';
            bar.style.top = (e.clientY - dragOffset.dy) + 'px';
            userPinned = true;
        });
        dragHandle.addEventListener('pointerup', (e) => {
            dragOffset = null;
            dragHandle.style.cursor = 'grab';
            try { dragHandle.releasePointerCapture(e.pointerId); } catch (err) {}
        });
        dragHandle.addEventListener('dblclick', () => {
            userPinned = false;
            reposition();
        });
        bar.insertBefore(dragHandle, bar.firstChild);

        function reposition() {
            if (userPinned) return;
            const r = container.getBoundingClientRect();
            bar.style.left = (r.left + 12) + 'px';
            bar.style.top = (r.top + 12) + 'px';
        }

        let activeLabel = planMeta.length > 0 ? planMeta[0].label : 'A';
        const ACTIVE_BG = '#ff2442';
        const ACTIVE_BORDER = '#ff2442';
        const ACTIVE_COLOR = '#fff';
        const IDLE_BG = 'transparent';
        const IDLE_BORDER = '#30363d';
        const IDLE_COLOR = '#8b949e';

        function paintBar() {
            bar.querySelectorAll('.ai-plan-btn').forEach(b => {
                const on = b.dataset.plan === activeLabel;
                b.textContent = on ? (b.dataset.plan + '方案：第 1 页') : (b.dataset.plan + '方案');
                b.style.background = on ? ACTIVE_BG : IDLE_BG;
                b.style.borderColor = on ? ACTIVE_BORDER : IDLE_BORDER;
                b.style.color = on ? ACTIVE_COLOR : IDLE_COLOR;
                b.style.fontWeight = on ? '600' : '500';
            });
        }

        // ✅ 全局方案缓存：记录每个方案被用户修改后的真实页面数据
        window.__aiPlansCache = window.__aiPlansCache || {};

        function applyPlan(label) {
            const pages = plansByLabel[label] || [];
            if (!pages.length) return false;

            // ✅ 1. 如果画布现在有已应用的内容，先把用户的最新修改存入上一个方案的缓存
            if (window.__currentActivePlanLabel && window.__currentActivePlanLabel !== label && window.state && window.state.pages) {
                window.__aiPlansCache[window.__currentActivePlanLabel] = JSON.parse(JSON.stringify(window.state.pages));
            }

            // ✅ 2. 优先使用缓存中的修改版，如果没有再用初始模板
            const targetPages = window.__aiPlansCache[label] || pages;

            state.pages = JSON.parse(JSON.stringify(targetPages));
            state.pages.forEach((p, i) => {
                p._planLabel = label;
                p._planPageNo = i + 1;
            });
            state.currentPageId = state.pages[0].id;
            state.selectedLayerId = null;
            state.selectedLayerIds = [];
            state.editingLayerId = null;
            try {
                if (state.pages[0].bg && typeof normalizeBackground === 'function') {
                    state.background = normalizeBackground(state.pages[0].bg);
                }
            } catch (e) {}

            // ✅ 3. 记录当前画布绑定的是哪个方案
            window.__currentActivePlanLabel = label;

            if (state.history && typeof state.history.record === 'function') state.history.record();
            if (typeof applyBackgroundToCanvases === 'function') applyBackgroundToCanvases(state.background);
            if (typeof renderAll === 'function') renderAll();
            return true;
        }

        planMeta.forEach((m) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'ai-plan-btn';
            btn.dataset.plan = m.label;
            btn.style.cssText = 'height:26px;padding:0 12px;border-radius:6px;border:1px solid #30363d;background:transparent;color:#8b949e;font-size:12px;cursor:pointer;transition:all .15s;white-space:nowrap;';
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (activeLabel === m.label) return;
                const ok = applyPlan(m.label);
                if (!ok) return;
                activeLabel = m.label;
                paintBar();
                reposition();
                if (typeof window.__aiRefreshStepper === 'function') window.__aiRefreshStepper();
                showResult('✅ 已应用 ' + m.label + ' 方案（' + m.pageCount + ' 页）', 'ok');
                const first = document.querySelector('.canvas-page-wrapper');
                if (first && first.scrollIntoView) first.scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
            bar.appendChild(btn);
        });

        document.body.appendChild(bar);

        // 初始定位 + 跟随窗口尺寸/画布滚动更新
        reposition();
        window.addEventListener('resize', reposition);
        if (window.__planSwitcherScrollHandler) {
            container.removeEventListener('scroll', window.__planSwitcherScrollHandler);
        }
        window.__planSwitcherScrollHandler = reposition;
        container.addEventListener('scroll', reposition, { passive: true });

        paintBar();
        applyPlan(activeLabel);
        paintBar();
        reposition();
    }

    function removePlanSwitcher() {
        const old = document.getElementById('ai-plan-switcher');
        if (old) old.remove();
        if (window.__planSwitcherScrollHandler) {
            const c = document.querySelector('.canvas-container');
            if (c) c.removeEventListener('scroll', window.__planSwitcherScrollHandler);
            window.removeEventListener('resize', window.__planSwitcherScrollHandler);
            window.__planSwitcherScrollHandler = null;
        }
    }

    async function doApply() {
        const raw = (document.getElementById('ai-spec-input') || {}).value || '';
        let specs = [];
        try { specs = splitRawSpecs(raw); } catch (e) { specs = []; }

        // ✅ 语义2：≥2 份永远弹对比，行为与 doPreview 一致
        if (specs.length >= 2) {
            const list = rankSpecsLocal(specs);
            if (list.length >= 2) {
                const chosen = await new Promise(resolve => {
                    try { openMultiCandidatePreview(list, resolve); }
                    catch (err) { console.warn('[doApply] multiPreview 异常，回退', err); resolve(null); }
                });
                if (!chosen) { showResult('已取消应用。', 'info'); return; }
                _lastChosenSpec = chosen.spec;
                _lastSpecInputSnapshot = raw;
                window.__aiChosen = true;
                showResult('✅ 已选中方案 ' + String.fromCharCode(65 + list.indexOf(chosen)) + '（质量 ' + chosen.quality + '，' + chosen.pages + ' 页），继续应用…', 'ok');
            }
        }

        let spec = (_lastChosenSpec && _lastSpecInputSnapshot === raw) ? _lastChosenSpec : parseSpec();
        if (!spec) return;
        // ✅ 应用前自动修复安全区越界（不改品牌色/背景/特效）
        if (typeof autoFitToSafeArea === 'function') {
            try {
                const fit = autoFitToSafeArea(spec, {});
                if (fit && fit.fixed > 0) {
                    showResult('🔧 已自动修复 ' + fit.fixed + ' 处排版问题（越界/重叠）：<br>' + (fit.details || []).slice(0, 5).join('<br>'), 'warn');
                    if (_lastChosenSpec) _lastChosenSpec = spec;
                }
            } catch (e) {
                if (window.Utils && Utils.log) Utils.log.warn('[doApply] autoFitToSafeArea 失败', e);
            }
        }
        const check = runValidate(spec);
        if (!check.ok) {
            renderValidateResult(check);
            // ✅ 品牌硬约束：校验不通过一律禁止应用
            showResult(
                '<div style="color:#f85149;line-height:1.6;"><b>已禁止应用：方案不符合品牌契约（' + check.errors.length + ' 处硬违规）</b><br>' +
                '请把下列问题贴回 AI 让它修正后重试，或点「自动修复」处理机械类错误。<br>' +
                '<small style="color:#8b949e;">提示：品牌背景 / 颜色 / 特效 / titleCandidates 属于硬约束，自动修复不会改写它们。</small></div>',
                'error'
            );
            return;
        }
        const appendCb = document.getElementById('ai-append-mode');
        const append = !!(appendCb && appendCb.checked);
        const decCb = document.getElementById('ai-auto-decorate');
        const autoDecorate = !(decCb && !decCb.checked);

        if (typeof diffSpecAgainstCanvas === 'function') {
            const d = diffSpecAgainstCanvas(spec);
            const msg = append
                ? ('即将【追加】AI 方案到画布末尾：\n\n当前画布：' + d.pagesBefore + ' 页\n将追加：' + d.pagesAfter + ' 页\n\n现有页面会完整保留。继续？')
                : ('即将【覆盖】画布：\n\n当前画布：' + d.pagesBefore + ' 页 / ' + d.layersBefore + ' 图层\n应用后：' + d.pagesAfter + ' 页 / ' + d.layersAfter + ' 图层\n\n注意：当前画布内容会被整体替换。继续？');
            if (!confirm(msg)) return;
        }

        const r = await applyCoverSpec(spec, { dryRun: false, append, autoDecorate });
        renderValidateResult(r);
        if (r.applied) {
            window.__aiApplied = true;
            showResult('✅ 已应用到画布（共 ' + (r.pages ? r.pages.length : 0) + ' 页）。如需回退点「撤销应用」。', 'ok');
            if (typeof showBgToast === 'function') showBgToast('AI 方案已应用 ✓');
            if (typeof window.__aiRefreshStepper === 'function') window.__aiRefreshStepper();
            try { refreshHistorySelect(); } catch (e) {}

            try {
                const expSel = document.getElementById('ai-auto-export');
                const scope = expSel ? expSel.value : 'none';
                if (scope && scope !== 'none' && typeof autoExportAfterApply === 'function') {
                    showResult('⏳ 正在导出…', 'warn');
                    setTimeout(async () => {
                        const er = await autoExportAfterApply(scope);
                        if (typeof showBgToast === 'function') {
                            showBgToast(er.ok ? ('导出完成：' + er.success + ' 页 ✓') : ('导出结束：成功 ' + er.success + ' / 失败 ' + er.fail));
                        }
                    }, 100);
                }
            } catch (e) {}
        }
    }

    /**
     * 多套候选 · 全部页对比预览（国际主流做法）
     * 每套候选横向排布「全部页」缩略图，用户横向滑动对比节奏，组尾有「应用这套」按钮。
     * @param {Array<{spec, quality, pages, title, contrast, risk}>} ranked
     * @param {(chosen: object|null) => void} onPick
     */
    function openMultiCandidatePreview(ranked, onPick) {
        const old = document.getElementById('ai-multi-preview');
        if (old) old.remove();

        const overlay = document.createElement('div');
        overlay.id = 'ai-multi-preview';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.94);z-index:99999;overflow-y:auto;padding:20px 24px 40px;';

        const header = document.createElement('div');
        header.style.cssText = 'position:sticky;top:0;background:rgba(0,0,0,0.94);padding:8px 0 12px;display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;color:#e1e4e8;z-index:10;border-bottom:1px solid #30363d;';
        header.innerHTML = '<div style="font-size:16px;font-weight:600;">🎬 AI 生成了 ' + ranked.length + ' 套方案 · 全部 ' + ranked.reduce((s,x)=>s+(x.pages||0),0) + ' 页，横向滑动对比后选一套</div>';
        const btnCancel = document.createElement('button');
        btnCancel.className = 'btn';
        btnCancel.textContent = '关闭';
        btnCancel.addEventListener('click', () => { overlay.remove(); onPick && onPick(null); });
        header.appendChild(btnCancel);
        overlay.appendChild(header);

        const groups = document.createElement('div');
        groups.style.cssText = 'display:flex;flex-direction:column;gap:20px;max-width:1400px;margin:0 auto;';

        ranked.forEach((item, gi) => {
          try {
            const spec = sanitizeBrandInSpec(item.spec || {});
            const q = item.quality != null ? item.quality : 0;
            const pagesArr = (spec.pages || []);
            const pagesCount = pagesArr.length;
            const qColor = q >= 80 ? '#7ee787' : (q >= 60 ? '#f1e05a' : '#f85149');
            const riskColor = item.risk === 'low' ? '#7ee787' : (item.risk === 'medium' ? '#f1e05a' : '#f85149');
            const riskLabel = item.risk === 'low' ? '可读性好' : (item.risk === 'medium' ? '可读性一般' : (item.risk === 'high' ? '对比度弱' : '—'));

            const group = document.createElement('div');
            group.style.cssText = 'background:#0d1117;border:1px solid #30363d;border-radius:12px;overflow:hidden;';

            // 组头
            const gHead = document.createElement('div');
            gHead.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:12px 16px;gap:12px;flex-wrap:wrap;border-bottom:1px solid #30363d;';
            const titleRaw = (item.title || '').replace(/[<>]/g, '').trim();
            let semInfo = '';
            try {
                if (typeof validateSpecSemantics === 'function') {
                    const sm = validateSpecSemantics(item.spec);
                    const fams = sm.metrics && sm.metrics.families ? Object.keys(sm.metrics.families) : [];
                    if (fams.length > 0) {
                        const famColor = fams.length >= 3 ? '#7ee787' : (fams.length === 2 ? '#f1e05a' : '#f85149');
                        semInfo = '  <span style="font-size:11px;color:' + famColor + ';" title="视觉机制分布">机制 ' + fams.length + ' 种</span>';
                    }
                }
            } catch (e) {}
            gHead.innerHTML =
                '<div style="display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap;">' +
                '  <span style="font-size:15px;font-weight:700;color:#e1e4e8;">' + (gi === 0 ? '🏆 ' : '') + '方案 ' + String.fromCharCode(65 + gi) + '</span>' +
                '  <span style="font-size:12px;color:' + qColor + ';font-weight:700;">质量 ' + q + '</span>' +
                '  <span style="font-size:12px;color:#8b949e;">' + pagesCount + ' 页</span>' +
                '  <span style="font-size:11px;color:' + riskColor + ';">' + riskLabel + (item.contrast ? ' (' + item.contrast + ':1)' : '') + '</span>' +
                semInfo +
                (titleRaw ? '  <span style="font-size:11px;color:#6e7681;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:340px;">' + titleRaw.replace(/"/g, '&quot;') + '</span>' : '') +
                '</div>';
            const btnUse = document.createElement('button');
            btnUse.className = 'btn btn-primary';
            btnUse.style.cssText = 'padding:6px 14px;font-size:12px;flex-shrink:0;';
            btnUse.innerHTML = '<i class="fa-solid fa-check"></i> 应用方案 ' + String.fromCharCode(65 + gi);
            btnUse.addEventListener('click', async () => {
                overlay.remove();
                // ✅ 选择即应用：直接执行 applyCoverSpec，不再需要第⑤步
                _lastChosenSpec = item.spec;
                _lastSpecInputSnapshot = (document.getElementById('ai-spec-input') || {}).value || '';
                window.__aiChosen = true;
                // ✅ 应用前自动修复安全区越界
                if (typeof autoFitToSafeArea === 'function') {
                    try {
                        const fit = autoFitToSafeArea(item.spec, {});
                        if (fit && fit.fixed > 0) {
                            showResult('🔧 已自动修复 ' + fit.fixed + ' 处排版问题（越界/重叠），正在应用…', 'warn');
                        }
                    } catch (e) {
                        if (window.Utils && Utils.log) Utils.log.warn('[CandidatePreview] autoFitToSafeArea 失败', e);
                    }
                }
                // ✅ autoFit 修完后把每层 height 同步成实测高度（唯一实现：syncSpecTextHeights）
                syncHeights(item.spec);
                const check = runValidate(item.spec);
                if (!check.ok) {
                    renderValidateResult(check);
                    showResult('❌ 该方案校验未通过，请换一套或检查 JSON', 'error');
                    return;
                }
                const appendCb = document.getElementById('ai-append-mode');
                const append = !!(appendCb && appendCb.checked);
                const decCb = document.getElementById('ai-auto-decorate');
                const autoDecorate = !(decCb && !decCb.checked);
                showResult('⏳ 正在应用…', 'warn');
                try {
                    // ✅ 深拷贝，防止 autoFitToSafeArea / validateSpec 的原地修改污染 ranked 里的 spec
                    const _specForApply = JSON.parse(JSON.stringify(item.spec));
                    const r = await applyCoverSpec(_specForApply, { dryRun: false, append, autoDecorate });
                    if (r.applied) {
                        window.__aiApplied = true;
                        if (typeof window.__aiRefreshStepper === 'function') window.__aiRefreshStepper();
                        showResult('✅ 已应用方案 ' + String.fromCharCode(65 + gi) + '（' + (r.pages ? r.pages.length : 0) + ' 页）', 'ok');
                        if (typeof showBgToast === 'function') showBgToast('方案 ' + String.fromCharCode(65 + gi) + ' 已应用 ✓');
                        try { refreshHistorySelect(); } catch (e) {}
                    } else {
                        showResult('❌ 应用失败', 'error');
                    }
                } catch (e) {
                    showResult('❌ 应用失败：' + e.message, 'error');
                }
            });
            gHead.appendChild(btnUse);
            group.appendChild(gHead);

            // 页横条
            const rail = document.createElement('div');
            rail.style.cssText = 'display:flex;gap:12px;overflow-x:auto;padding:14px 16px;scrollbar-width:thin;scrollbar-color:#484f58 transparent;';
            rail.addEventListener('wheel', (e) => {
                if (e.deltaY && !e.shiftKey) { rail.scrollLeft += e.deltaY; e.preventDefault(); }
            }, { passive: false });

            pagesArr.forEach((page, pi) => {
              try {
                const card = document.createElement('div');
                card.style.cssText = 'position:relative;width:180px;flex-shrink:0;cursor:default;';
                const thumb = document.createElement('div');
                thumb.style.cssText = 'position:relative;width:180px;height:320px;background:#000;border-radius:6px;overflow:hidden;border:1px solid #30363d;';

                // ✅ 页面渲染统一走 buildSpecPageNode（scale 0.5 → 整页正好放进 180×320 缩略图）
                thumb.appendChild(buildSpecPageNode(page, {
                    scale: 0.5,
                    pageNumber: pi + 1,
                    totalPages: pagesArr.length,
                    background: (window.state && state.background) || null
                }));

                const pageBadge = document.createElement('div');
                pageBadge.style.cssText = 'position:absolute;top:6px;left:6px;background:rgba(0,0,0,0.72);color:#fff;font-size:10px;padding:2px 7px;border-radius:4px;z-index:5;';
                pageBadge.textContent = 'P' + (pi + 1) + (pi === 0 ? ' · 封面' : '');
                thumb.appendChild(pageBadge);
                // ✅ 越界角标：估算该页是否有图层越出底部安全区
                try {
                    if (typeof _estimateTextRenderHeight === 'function') {
                        let overflowCount = 0;
                        (page.layers || []).forEach(l => {
                            if (!l || l.type !== 'text') return;
                            const estH = _estimateTextRenderHeight(l);
                            const realH = Math.max(estH, Number(l.height) || 0);
                            if ((Number(l.y) || 0) + realH > 596) overflowCount++;
                        });
                        if (overflowCount > 0) {
                            const warnBadge = document.createElement('div');
                            warnBadge.style.cssText = 'position:absolute;top:6px;right:6px;background:#f85149;color:#fff;font-size:10px;padding:2px 7px;border-radius:4px;z-index:6;font-weight:600;';
                            warnBadge.textContent = '⚠ ' + overflowCount + ' 越界';
                            warnBadge.title = '该页有 ' + overflowCount + ' 个图层越出底部安全区，应用时会自动上移或缩字';
                            thumb.appendChild(warnBadge);
                        }
                    }
                } catch (e) {}
                card.appendChild(thumb);

                const cap = document.createElement('div');
                cap.style.cssText = 'margin-top:4px;font-size:10px;color:#8b949e;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
                cap.textContent = page.title || ('第 ' + (pi + 1) + ' 页');
                card.appendChild(cap);

                rail.appendChild(card);
              } catch (err) {
                console.warn('[openMultiCandidatePreview] 方案' + gi + ' 第' + pi + '页渲染失败', err);
              }
            });

            if (!pagesArr.length) {
                const empty = document.createElement('div');
                empty.style.cssText = 'padding:20px;color:#f85149;font-size:12px;';
                empty.textContent = '这套方案没有页数据';
                rail.appendChild(empty);
            }

            group.appendChild(rail);
            groups.appendChild(group);
          } catch (err) {
            console.warn('[openMultiCandidatePreview] 方案组 ' + gi + ' 渲染失败', err);
          }
        });

        overlay.appendChild(groups);
        document.body.appendChild(overlay);

        // ESC 关闭
        const onKey = (e) => {
            if (e.key === 'Escape') { document.removeEventListener('keydown', onKey); overlay.remove(); onPick && onPick(null); }
        };
        document.addEventListener('keydown', onKey);
    }

    /**
     * 候选选择器：AI 一次输出 ≥2 份 spec 时，弹网格让用户挑
     * @param {Array<{spec, quality, pages, title, contrast, risk}>} ranked 已按质量降序
     * @param {(chosen: object|null) => void} onPick 用户选中（null = 取消）
     */
    function openCandidatePicker(ranked, onPick) {
        const old = document.getElementById('ai-candidate-picker');
        if (old) old.remove();

        const overlay = document.createElement('div');
        overlay.id = 'ai-candidate-picker';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.9);z-index:99999;overflow-y:auto;padding:24px;';

        const header = document.createElement('div');
        header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;color:#e1e4e8;gap:12px;flex-wrap:wrap;';
        header.innerHTML = '<div style="font-size:15px;font-weight:600;">🎯 AI 生成了 ' + ranked.length + ' 份候选，挑一份应用</div>';
        const btnCancel = document.createElement('button');
        btnCancel.className = 'btn';
        btnCancel.textContent = '取消';
        btnCancel.addEventListener('click', () => { overlay.remove(); onPick && onPick(null); });
        header.appendChild(btnCancel);
        overlay.appendChild(header);

        const grid = document.createElement('div');
        grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:16px;max-width:1200px;margin:0 auto;';

        ranked.forEach((item, i) => {
          try {
            const spec = item.spec;
            const q = item.quality != null ? item.quality : 0;
            const pages = item.pages != null ? item.pages : ((spec.pages || []).length);
            const qColor = q >= 80 ? '#7ee787' : (q >= 60 ? '#f1e05a' : '#f85149');
            const riskColor = item.risk === 'low' ? '#7ee787' : (item.risk === 'medium' ? '#f1e05a' : '#f85149');
            const riskLabel = item.risk === 'low' ? '可读性好' : (item.risk === 'medium' ? '可读性一般' : (item.risk === 'high' ? '对比度弱' : '—'));

            const card = document.createElement('div');
            card.style.cssText = 'position:relative;background:#161b22;border:2px solid #30363d;border-radius:10px;overflow:hidden;cursor:pointer;transition:border-color .15s,transform .15s;';
            card.onmouseenter = () => { card.style.borderColor = '#ff2442'; card.style.transform = 'translateY(-2px)'; };
            card.onmouseleave = () => { card.style.borderColor = '#30363d'; card.style.transform = 'translateY(0)'; };

            const thumbWrap = document.createElement('div');
            thumbWrap.style.cssText = 'position:relative;width:100%;aspect-ratio:9/16;background:#000;overflow:hidden;';
            const firstPage = (spec.pages || [])[0];
            if (firstPage) {
                // ✅ 页面渲染统一走 buildSpecPageNode（按卡片基准宽度 280 等比缩放）
                thumbWrap.appendChild(buildSpecPageNode(firstPage, {
                    scale: 280 / 360,
                    background: (window.state && state.background) || null
                }));
            }

            const badge = document.createElement('div');
            badge.style.cssText = 'position:absolute;top:8px;left:8px;background:rgba(0,0,0,0.75);color:#fff;font-size:11px;padding:3px 8px;border-radius:4px;z-index:5;';
            badge.textContent = (i === 0 ? '🏆 推荐 ' : '') + '#' + (i + 1);
            thumbWrap.appendChild(badge);
            card.appendChild(thumbWrap);

            const info = document.createElement('div');
            info.style.cssText = 'padding:10px 12px;';
            const titleText = (item.title || '').replace(/[<>]/g, '').trim() || '（无标题）';
            info.innerHTML =
                '<div style="font-size:12px;color:#e1e4e8;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:6px;" title="' + titleText.replace(/"/g, '&quot;') + '">' + titleText + '</div>' +
                '<div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:4px;">' +
                '  <span style="color:' + qColor + ';font-weight:700;">质量 ' + q + '</span>' +
                '  <span style="color:#8b949e;">' + pages + ' 页</span>' +
                '</div>' +
                '<div style="font-size:10px;color:' + riskColor + ';">' + riskLabel + (item.contrast ? ' (' + item.contrast + ':1)' : '') + '</div>';
            card.appendChild(info);

            card.addEventListener('click', () => {
                overlay.remove();
                if (onPick) onPick(item);
            });

            grid.appendChild(card);
          } catch (err) {
            console.warn('[openCandidatePicker] 卡片 #' + (i + 1) + ' 渲染失败', err);
          }
        });

        overlay.appendChild(grid);
        document.body.appendChild(overlay);
    }

    /**
     * 按 `"format":"douyin-cover-spec"` 出现位置 + 括号配对，把原文切成多份 spec。
     * 不依赖 extractMultipleSpecs（它处理复杂转义时会漏份，返回 1）。
     */
    function splitRawSpecs(raw) {
        const out = [];
        if (!raw || typeof raw !== 'string') return out;
        const positions = [];
        const re = /"format"\s*:\s*"douyin-cover-spec"/g;
        let m;
        while ((m = re.exec(raw)) !== null) positions.push(m.index);
        if (positions.length === 0) return out;

        positions.forEach((pos) => {
            let start = -1;
            for (let i = pos; i >= 0; i--) { if (raw[i] === '{') { start = i; break; } }
            if (start === -1) return;
            let depth = 0, inStr = false, esc = false, end = -1;
            for (let j = start; j < raw.length; j++) {
                const ch = raw[j];
                if (inStr) {
                    if (esc) { esc = false; continue; }
                    if (ch === '\\') { esc = true; continue; }
                    if (ch === '"') { inStr = false; }
                    continue;
                }
                if (ch === '"') { inStr = true; continue; }
                if (ch === '{') depth++;
                else if (ch === '}') { depth--; if (depth === 0) { end = j; break; } }
            }
            if (end === -1) return;
            const slice = raw.slice(start, end + 1);
            let obj = null;
            try { obj = JSON.parse(slice); }
            catch (e1) {
                try {
                    const fixed = (typeof repairAiJsonText === 'function') ? repairAiJsonText(slice) : slice;
                    obj = JSON.parse(fixed);
                } catch (e2) { obj = null; }
            }
            if (obj && obj.format === 'douyin-cover-spec' && Array.isArray(obj.pages)) {
                try { if (typeof fixSpecStructure === 'function') obj = fixSpecStructure(obj); } catch (e) {}
                try { if (typeof migrateSpec === 'function') obj = migrateSpec(obj); } catch (e) {}
                out.push(obj);
            }
        });
        return out;
    }

    /** 把多份 spec 打分排序成 {spec, quality, pages, title, contrast, risk} */
    function rankSpecsLocal(specs) {
        if (!Array.isArray(specs) || !specs.length) return [];
        const items = specs.map((spec) => {
            let q = { total: 0 };
            try { if (typeof scoreSpecQuality === 'function') q = scoreSpecQuality(spec); } catch (e) {}
            let cr = null;
            try { if (typeof estimateCoverReadability === 'function') cr = estimateCoverReadability(spec); } catch (e) {}
            const pages = (spec.pages || []).length;
            const firstText = spec.pages && spec.pages[0] && (spec.pages[0].layers || []).find(l => l && l.type === 'text');
            const title = firstText ? String(firstText.content || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 30) : '';
            return {
                spec,
                quality: (q && q.total != null) ? q.total : 0,
                pages,
                title,
                contrast: cr ? cr.contrast : null,
                risk: cr ? cr.risk : null
            };
        });
        items.sort((a, b) => b.quality - a.quality);
        return items;
    }

    function openPreviewOverlay(pages, validateResult) {
        const old = document.getElementById('ai-spec-preview-overlay');
        if (old) old.remove();

        const overlay = document.createElement('div');
        overlay.id = 'ai-spec-preview-overlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.88);z-index:99999;overflow-y:auto;padding:24px;';

        const header = document.createElement('div');
        header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;gap:12px;flex-wrap:wrap;';
        header.innerHTML = '<div style="color:#e1e4e8;font-size:14px;font-weight:600;">🤖 AI 方案预览 · ' + (pages ? pages.length : 0) + ' 页</div>';

        const actions = document.createElement('div');
        actions.style.cssText = 'display:flex;gap:8px;';
        const btnClose = document.createElement('button');
        btnClose.className = 'btn';
        btnClose.textContent = '关闭';
        btnClose.addEventListener('click', () => overlay.remove());
        const btnApply = document.createElement('button');
        btnApply.className = 'btn btn-primary';
        btnApply.innerHTML = '<i class="fa-solid fa-check"></i> 确认应用';
        btnApply.addEventListener('click', async () => {
            const spec = parseSpec();
            if (!spec) return;
            overlay.remove();
            const r = await applyCoverSpec(spec, { dryRun: false });
            renderValidateResult(r);
            if (r.applied && typeof showBgToast === 'function') showBgToast('AI 方案已应用 ✓');
        });
        actions.appendChild(btnClose);
        actions.appendChild(btnApply);
        header.appendChild(actions);
        overlay.appendChild(header);

        const stage = document.createElement('div');
        stage.style.cssText = 'display:flex;flex-wrap:wrap;gap:16px;justify-content:center;align-items:flex-start;';
        overlay.appendChild(stage);
        document.body.appendChild(overlay);

        (pages || []).forEach((page, i) => {
            const card = document.createElement('div');
            card.style.cssText = 'position:relative;width:360px;height:640px;background:#000;border-radius:8px;overflow:hidden;box-shadow:0 12px 32px rgba(0,0,0,0.6);flex-shrink:0;';
            const badge = document.createElement('div');
            badge.style.cssText = 'position:absolute;top:6px;left:6px;background:rgba(0,0,0,0.7);color:#fff;font-size:11px;padding:2px 8px;border-radius:4px;z-index:5;';
            badge.textContent = '第 ' + (i + 1) + ' 页 · ' + (page.title || '');
            card.appendChild(badge);

            // ✅ 页面渲染统一走 buildSpecPageNode（360×640 1:1 预览）
            card.appendChild(buildSpecPageNode(page, {
                scale: 1,
                zIndex: 2,
                pageNumber: i + 1,
                totalPages: pages.length,
                background: (window.state && state.background) || null
            }));
            stage.appendChild(card);
        });
    }

    function runChunk() {
        const ta = document.getElementById('ai-chunk-input');
        const out = document.getElementById('ai-chunk-result');
        const copyBtn = document.getElementById('ai-chunk-copy');
        if (!ta || !out) return;
        const raw = ta.value || '';
        if (!raw.trim()) {
            out.innerHTML = '<span style="color:#f85149;">请先粘贴原文</span>';
            return;
        }
        if (typeof buildChunkPayload !== 'function') return;
        const payload = buildChunkPayload(raw);
        window.__lastChunkPayload = payload;
        if (copyBtn) copyBtn.disabled = false;

        const html = [];
        html.push('<div style="margin-bottom:6px;color:#e1e4e8;">共 ' + payload.chunks.length + ' 块：</div>');
        payload.chunks.forEach(c => {
            const meta = '[' + c.layout.layout + '] ' + c.charCount + ' 字 / ' + c.lineCount + ' 行 → ' + c.layout.pagesNeeded + ' 页';
            html.push('<div style="padding:4px 6px;background:#161b22;border:1px solid #30363d;border-radius:4px;margin-bottom:4px;line-height:1.3;">' +
                '<div style="color:#e1e4e8;font-size:11px;">#' + c.index + ' ' + meta + '</div>' +
                '<div style="color:#6e7681;font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + c.text.replace(/[<>]/g, '').slice(0, 40) + (c.text.length > 40 ? '…' : '') + '</div>' +
                '</div>');
        });
        out.innerHTML = html.join('');
    }

    async function copyChunk() {
        const payload = window.__lastChunkPayload;
        if (!payload) return;
        const text = JSON.stringify(payload, null, 2);
        if (window.Utils && Utils.clipboard && Utils.clipboard.copy) await Utils.clipboard.copy(text);
        else if (navigator.clipboard) await navigator.clipboard.writeText(text).catch(() => {});
        if (typeof showBgToast === 'function') showBgToast('分块 JSON 已复制');
    }

    async function copyContract() {
        if (typeof generateAiSpecMarkdown !== 'function') return;
        const md = await generateAiSpecMarkdown();
        if (window.Utils && Utils.clipboard && Utils.clipboard.copy) await Utils.clipboard.copy(md);
        else if (navigator.clipboard) await navigator.clipboard.writeText(md).catch(() => {});
        if (typeof showBgToast === 'function') showBgToast('AI 契约已复制');
    }

    function getSelectedWebSource() {
        if (window.AiSources) return AiSources.getSelectedWeb();
        return { name: 'DeepSeek', url: 'https://chat.deepseek.com' };
    }

    function updateSelectedWebLabel() {
        const el = document.getElementById('ai-selected-web-source');
        if (!el) return;
        el.textContent = getSelectedWebSource().name;
    }

    function renderWebSources() {
        const box = document.getElementById('ai-web-source-list');
        if (!box) return;
        const links = window.AiSources ? AiSources.getWebLinks() : [];
        const selected = window.AiSources ? AiSources.getSelectedWeb() : null;
        box.innerHTML = '';
        links.forEach(link => {
            const row = document.createElement('label');
            row.style.cssText = 'display:flex;align-items:center;gap:5px;font-size:10px;color:#8b949e;cursor:pointer;padding:2px 0;';
            const radio = document.createElement('input');
            radio.type = 'radio';
            radio.name = 'ai-web-source';
            radio.value = link.id;
            radio.checked = !!(selected && selected.id === link.id);
            radio.style.cssText = 'accent-color:#ff2442;cursor:pointer;';
            radio.addEventListener('change', () => {
                if (window.AiSources) AiSources.selectWeb(link.id);
                updateSelectedWebLabel();
                if (typeof window.__aiRefreshStepper === 'function') window.__aiRefreshStepper();
            });
            const name = document.createElement('span');
            name.textContent = link.name + (link.builtin ? '（默认）' : '');
            name.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
            const url = document.createElement('span');
            url.textContent = (() => {
                try { return new URL(link.url).hostname; } catch (e) { return ''; }
            })();
            url.style.cssText = 'color:#6e7681;max-width:90px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
            row.appendChild(radio);
            row.appendChild(name);
            row.appendChild(url);
            box.appendChild(row);
        });
        updateSelectedWebLabel();
    }

    function addWebSource() {
        if (!window.AiSources) return;
        const nameEl = document.getElementById('ai-web-name');
        const urlEl = document.getElementById('ai-web-url');
        const r = AiSources.addWeb(nameEl ? nameEl.value : '', urlEl ? urlEl.value : '');
        if (!r.ok) {
            showResult('❌ ' + r.reason, 'error');
            return;
        }
        if (nameEl) nameEl.value = '';
        if (urlEl) urlEl.value = '';
        renderWebSources();
        showResult('✅ 已添加网页来源：' + r.item.name, 'ok');
    }

    function deleteSelectedWebSource() {
        if (!window.AiSources) return;
        const selected = AiSources.getSelectedWeb();
        const r = AiSources.deleteWeb(selected.id);
        if (!r.ok) {
            showResult('❌ ' + r.reason, 'error');
            return;
        }
        renderWebSources();
        showResult('✅ 已删除网页来源', 'ok');
    }

    function resetWebSources() {
        if (!window.AiSources) return;
        AiSources.resetWeb();
        renderWebSources();
        showResult('✅ 已恢复默认网页来源', 'ok');
    }

    function openSelectedWeb() {
        const source = getSelectedWebSource();
        if (!source || !source.url) {
            showResult('❌ 没有可打开的网页来源', 'error');
            return;
        }
        const w = window.open(source.url, 'ai_external',
            'width=480,height=800,left=' + Math.max(0, screen.width - 500) + ',top=100');
        if (!w) {
            showResult('⚠️ 弹窗被拦截；请允许弹窗，或手动打开：' + source.url, 'warn');
            return;
        }
        window.__aiWebOpened = true;
        showResult('✅ 已打开：' + source.name, 'ok');
        if (typeof window.__aiRefreshStepper === 'function') window.__aiRefreshStepper();
    }

    function setApiStatus(text, kind) {
        const el = document.getElementById('ai-api-status');
        if (!el) return;
        el.textContent = String(text || '');
        el.style.color = kind === 'error' ? '#f85149' : (kind === 'warn' ? '#f1e05a' : (kind === 'ok' ? '#7ee787' : '#6e7681'));
    }

    function refreshApiUi() {
        if (!window.AiSources) {
            setApiStatus('AI 来源模块未加载', 'error');
            return;
        }
        const cfg = AiSources.loadApiConfig();
        const keyEl = document.getElementById('ai-api-key');
        const modelEl = document.getElementById('ai-api-model');
        const customEl = document.getElementById('ai-api-model-custom');
        const maxOutEl = document.getElementById('ai-api-max-output');
        const known = ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner'];
        if (keyEl) keyEl.value = cfg.apiKey || '';
        if (modelEl) {
            modelEl.value = known.indexOf(cfg.model) >= 0 ? cfg.model : '__custom';
        }
        if (customEl) {
            customEl.value = known.indexOf(cfg.model) >= 0 ? '' : (cfg.model || '');
            customEl.style.display = modelEl && modelEl.value === '__custom' ? 'block' : 'none';
        }
        if (maxOutEl) maxOutEl.value = cfg.maxOutputTokens || 32768;
        setApiStatus(cfg.apiKey ? '已保存 Key（' + cfg.model + ' / ' + cfg.maxOutputTokens + ' tokens）' : '未保存 API Key', cfg.apiKey ? 'ok' : '');
        if (typeof window.__aiRefreshStepper === 'function') window.__aiRefreshStepper();
    }

    function saveApiKey() {
        if (!window.AiSources) return;
        const keyEl = document.getElementById('ai-api-key');
        const modelEl = document.getElementById('ai-api-model');
        const customEl = document.getElementById('ai-api-model-custom');
        const maxOutEl = document.getElementById('ai-api-max-output');
        const model = (modelEl && modelEl.value === '__custom')
            ? (customEl ? customEl.value : '')
            : (modelEl ? modelEl.value : 'deepseek-flash');
        const r = AiSources.saveApiConfig(
            keyEl ? keyEl.value : '',
            model || 'deepseek-flash',
            maxOutEl ? maxOutEl.value : 32768
        );
        if (!r.ok) {
            setApiStatus(r.reason || '保存失败', 'error');
            return;
        }
        refreshApiUi();
        showResult('✅ DeepSeek API Key 已保存到本机', 'ok');
    }

    async function testApiKey() {
        if (!window.AiSources) return;
        setApiStatus('正在测试 API Key…', '');
        const r = await AiSources.testApiKey();
        if (r.ok) {
            setApiStatus('✅ API Key 可用', 'ok');
            showResult('✅ DeepSeek API Key 测试通过', 'ok');
        } else {
            setApiStatus('❌ ' + (r.reason || '测试失败'), 'error');
            showResult('❌ API Key 测试失败：' + (r.reason || '未知错误'), 'error');
        }
    }

    function deleteApiKey() {
        if (!window.AiSources) return;
        AiSources.clearApiConfig();
        refreshApiUi();
        showResult('✅ 已删除本机 API Key', 'ok');
    }

    function showManualCopy(text) {
        const old = document.getElementById('manual-copy-overlay');
        if (old) old.remove();
        const overlay = document.createElement('div');
        overlay.id = 'manual-copy-overlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.72);z-index:100000;display:flex;align-items:center;justify-content:center;padding:24px;';
        const box = document.createElement('div');
        box.style.cssText = 'width:min(900px,92vw);background:#161b22;border:1px solid #30363d;border-radius:10px;padding:14px;box-shadow:0 20px 60px rgba(0,0,0,.5);';
        const title = document.createElement('div');
        title.style.cssText = 'color:#e1e4e8;font-size:13px;font-weight:600;margin-bottom:8px;';
        title.textContent = '浏览器拒绝了自动复制，请按 Ctrl+C 手动复制';
        const ta = document.createElement('textarea');
        ta.readOnly = true;
        ta.value = text;
        ta.style.cssText = 'width:100%;height:55vh;background:#0d1117;border:1px solid #30363d;color:#c9d1d9;padding:10px;border-radius:6px;font-size:11px;font-family:monospace;resize:vertical;';
        const actions = document.createElement('div');
        actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:8px;';
        const close = document.createElement('button');
        close.className = 'btn';
        close.textContent = '关闭';
        close.addEventListener('click', () => overlay.remove());
        actions.appendChild(close);
        box.appendChild(title);
        box.appendChild(ta);
        box.appendChild(actions);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
        setTimeout(() => { try { ta.focus(); ta.select(); } catch (e) {} }, 30);
        return true;
    }

    async function copyPrompt() {
        const ta = document.getElementById('ai-chunk-input');
        const raw = ta ? (ta.value || '').trim() : '';
        if (!raw) {
            showResult('❌ 请先展开「原文分块」并粘贴原文', 'error');
            return;
        }
        if (typeof buildDeepSeekPrompt !== 'function') {
            showResult('❌ buildDeepSeekPrompt 未就绪', 'error');
            return;
        }
        const p = await buildDeepSeekPrompt(raw, undefined, {});
        const full = '【系统提示 · 请牢记以下契约】\n\n' + p.system +
            '\n\n【用户输入 · 请按契约输出 JSON】\n\n' + p.user;
        let copiedManually = false;
        try {
            if (window.Utils && Utils.clipboard && Utils.clipboard.copy) await Utils.clipboard.copy(full);
            else if (navigator.clipboard) await navigator.clipboard.writeText(full);
            else throw new Error('浏览器不支持剪贴板');
        } catch (e) {
            // file:// 下浏览器可能拒绝剪贴板 API；不弹系统权限窗，改为手动复制。
            copiedManually = showManualCopy(full);
            if (!copiedManually) {
                showResult('❌ 复制失败：' + (e && e.message ? e.message : e), 'error');
                return;
            }
        }
        if (typeof saveChunkDraft === 'function') saveChunkDraft(raw);
        window.__aiCopied = true;
        window.__aiWebOpened = false;
        window.__aiApiCalled = false;
        window.__aiReplyPrevious = null;
        clearReplyNotice();
        const specTaForReset = document.getElementById('ai-spec-input');
        if (specTaForReset) specTaForReset.value = '';
        if (typeof resetAiSession === 'function') resetAiSession();
        else if (typeof window.__aiResetSession === 'function') window.__aiResetSession();
        if (copiedManually) {
            showResult('✅ 已打开手动复制窗口，请按 Ctrl+C 复制提示词（' + full.length + ' 字符）。', 'ok');
        } else {
            showResult('✅ 提示词已复制（' + full.length + ' 字符）。现在可打开 AI 网页，或直接点 API 生成。', 'ok');
        }
        if (typeof window.__aiRefreshStepper === 'function') window.__aiRefreshStepper();
    }

    function showReplyNotice(text, kind, options) {
        const el = document.getElementById('ai-reply-notice');
        if (!el) return;
        options = options || {};
        el.style.display = 'block';
        el.style.color = kind === 'error' ? '#f85149' : (kind === 'warn' ? '#f1e05a' : '#7ee787');
        el.style.borderColor = kind === 'error' ? 'rgba(248,81,73,0.45)' : (kind === 'warn' ? 'rgba(241,224,90,0.4)' : 'rgba(126,231,135,0.35)');
        el.innerHTML = '';
        const textEl = document.createElement('span');
        textEl.textContent = text;
        el.appendChild(textEl);
        if (options.undo && window.__aiReplyPrevious) {
            const undo = document.createElement('button');
            undo.type = 'button';
            undo.className = 'btn';
            undo.textContent = '撤销替换';
            undo.style.cssText = 'margin-left:8px;padding:0 7px;font-size:10px;height:20px;';
            undo.addEventListener('click', undoAiReplyReplacement);
            el.appendChild(undo);
        }
    }

    function clearReplyNotice() {
        const el = document.getElementById('ai-reply-notice');
        if (!el) return;
        el.style.display = 'none';
        el.innerHTML = '';
    }

    function undoAiReplyReplacement() {
        const previous = window.__aiReplyPrevious;
        if (!previous) return;
        // 如果刚才已经应用了方案，撤销替换也应把画布恢复到应用前。
        if (window.__aiApplied && typeof window.undoAiSpecApply === 'function') {
            try { window.undoAiSpecApply(); } catch (e) { }
        }
        const ta = document.getElementById('ai-spec-input');
        if (ta) ta.value = previous.value || '';
        window.__aiReplyPrevious = null;
        window.__aiApplied = false;
        window.__aiChosen = false;
        if (typeof window.__aiResetSession === 'function') window.__aiResetSession();
        if (typeof window.__aiRefreshStepper === 'function') window.__aiRefreshStepper();
        showReplyNotice('已撤销本次 JSON 替换', 'ok');
    }

    /**
     * 手动粘贴和 API 回填的唯一入口。
     * source: 'web' | 'api'
     * options.previous: 手动 paste 事件触发前保存的旧文本
     */
    async function acceptAiReply(raw, source, options) {
        options = options || {};
        const ta = document.getElementById('ai-spec-input');
        if (!ta) return { ok: false, reason: 'AI 回复输入框未就绪' };
        const before = options.previous != null ? String(options.previous) : String(ta.value || '');
        const incoming = String(raw == null ? '' : raw);
        const changed = incoming !== before;
        if (changed) {
            window.__aiReplyPrevious = {
                value: before,
                source: source || 'unknown',
                at: Date.now()
            };
        }
        ta.value = incoming;
        window.__aiReplySource = source || 'unknown';
        if (source === 'api') window.__aiApiCalled = true;
        if (typeof window.__aiResetSession === 'function') window.__aiResetSession();
        if (typeof window.__aiRefreshStepper === 'function') window.__aiRefreshStepper();

        let specs = [];
        try { specs = splitRawSpecs(incoming); } catch (e) { specs = []; }
        if (!specs.length) {
            showReplyNotice('JSON 已' + (changed ? '替换' : '载入') + '，但没有解析出可应用方案；请检查 AI 返回是否完整。', 'error', { undo: changed });
            return { ok: false, reason: 'NO_SPECS', count: 0 };
        }
        showReplyNotice('JSON 已' + (changed ? '替换' : '载入') + ' · 正在生成 ' + specs.length + ' 套备选方案…', 'warn', { undo: changed });
        if (typeof showBgToast === 'function') {
            showBgToast('JSON 已' + (changed ? '替换' : '载入') + '，正在生成备选方案…');
        }
        try {
            await doPreview();
        } catch (e) {
            showReplyNotice('JSON 已' + (changed ? '替换' : '载入') + '，但方案预览/应用失败。', 'error', { undo: changed });
            return { ok: false, reason: 'PREVIEW_FAILED', count: specs.length };
        }
        const label = source === 'api' ? 'API 已返回' : 'AI 回复已粘贴';
        showReplyNotice(
            label + ' · JSON ' + (changed ? '已替换' : '已载入') + ' · ' +
            specs.length + ' 套备选方案已生成',
            'ok',
            { undo: changed }
        );
        if (typeof showBgToast === 'function') {
            showBgToast(label + '：' + specs.length + ' 套备选方案已生成');
        }
        return { ok: true, count: specs.length };
    }

    async function generateViaApi() {
        const ta = document.getElementById('ai-chunk-input');
        const raw = ta ? (ta.value || '').trim() : '';
        if (!raw) {
            showResult('❌ 请先在 ① 中粘贴原文', 'error');
            return;
        }
        if (!window.AiSources) {
            showResult('❌ AI 来源模块未加载', 'error');
            return;
        }
        if (!AiSources.hasApiKey()) {
            showResult('❌ 请先在高级选项保存 DeepSeek API Key', 'error');
            setApiStatus('未保存 API Key', 'error');
            return;
        }
        if (typeof buildDeepSeekPrompt !== 'function') {
            showResult('❌ buildDeepSeekPrompt 未就绪', 'error');
            return;
        }
        const btn = document.getElementById('ai-api-generate');
        if (btn) btn.disabled = true;
        setApiStatus('正在调用 DeepSeek API…（最长等待 300 秒）', '');
        showResult('⏳ 正在调用 DeepSeek API…', 'warn');
        const p = await buildDeepSeekPrompt(raw, undefined, {});
        let result;
        try {
            result = await AiSources.callApi({
                system: p.system,
                user: p.user
            });
        } catch (e) {
            result = { ok: false, reason: String(e && e.message ? e.message : e) };
        }
        if (!result || !result.ok) {
            const reason = result && result.reason ? result.reason : '未知错误';
            setApiStatus('API 失败：' + reason, 'error');
            showResult('❌ API 调用失败：' + reason + '\n不会自动重试；可点「复制提示词」走网页。', 'error');
            showReplyNotice('API 调用失败 · 未替换 JSON · 可点「复制提示词」走网页', 'error');
            if (btn) btn.disabled = false;
            return;
        }
        if (result.truncated) {
            const ui = result.usage || {};
            const msg = 'API 输出被截断（finish_reason=length，输出 ' +
                (ui.completion_tokens || '?') + ' tokens），没有完整的 3 套方案；请提高“最大输出 tokens”或换模型。';
            setApiStatus(msg, 'error');
            showResult('❌ ' + msg + '\n本次没有替换 ④ 的 JSON，也没有自动应用。', 'error');
            showReplyNotice(msg, 'error');
            if (btn) btn.disabled = false;
            return;
        }
        window.__aiApiCalled = true;
        window.__aiCopied = true;
        if (typeof saveChunkDraft === 'function') saveChunkDraft(raw);
        const usage = result.usage || {};
        setApiStatus('API 成功；输入 ' + (usage.prompt_tokens || '?') + ' / 输出 ' +
            (usage.completion_tokens || '?') + ' tokens', 'ok');
        showResult('✅ API 已返回，正在走 AI 回复通道…', 'ok');
        if (btn) btn.disabled = false;
        // API 只负责回填；解析/三套方案/切换/应用全部走与手动粘贴相同的入口。
        await acceptAiReply(result.content, 'api');
    }

    function openAiV2PlanPicker(result, brand, original) {
        const old = document.getElementById('ai-v2-plan-picker');
        if (old) old.remove();
        const modal = document.createElement('div');
        modal.id = 'ai-v2-plan-picker';
        modal.style.cssText = 'position:fixed;inset:0;z-index:100001;background:rgba(0,0,0,.88);display:flex;align-items:center;justify-content:center;padding:18px;overflow:auto;';
        const panel = document.createElement('div');
        panel.style.cssText = 'width:min(520px,100%);max-height:90vh;overflow:auto;background:#161b22;border:1px solid #30363d;border-radius:10px;padding:14px;color:#c9d1d9;';
        const heading = document.createElement('div');
        heading.textContent = 'AI V2 方案选择';
        heading.style.cssText = 'font-size:15px;font-weight:700;margin-bottom:8px;';
        panel.appendChild(heading);
        const note = document.createElement('div');
        note.textContent = '底衬只从本机自定义素材目录选择；没有合适素材时允许不使用。选择方案后才会写入画布。';
        note.style.cssText = 'font-size:11px;line-height:1.5;color:#8b949e;margin-bottom:10px;';
        panel.appendChild(note);
        ['A', 'B', 'C'].forEach(id => {
            const plan = (result.spec.plans || []).find(p => p && p.id === id);
            if (!plan) return;
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn';
            button.style.cssText = 'display:block;width:100%;text-align:left;margin:6px 0;padding:9px;';
            const pageCount = (plan.pages || []).length;
            const layerCount = (plan.pages || []).reduce((n, p) => n + ((p && p.layers) || []).length, 0);
            button.textContent = id + ' · ' + (plan.name || '方案 ' + id) + ' — ' +
                pageCount + ' 页 / ' + layerCount + ' 个图层';
            button.addEventListener('click', async () => {
                button.disabled = true;
                const modeEl = document.getElementById('ai-append-mode');
                const mode = modeEl && modeEl.checked ? 'append' : 'replace';
                try {
                    // 用户可能在生成完成后、点击应用前切换品牌或严格色彩模式；
                    // 应用时必须重新读取当前设置，并由 Adapter 按最新规则重新校验。
                    const liveBrand = window.AIV2Brand && typeof window.AIV2Brand.getSnapshot === 'function'
                        ? window.AIV2Brand.getSnapshot()
                        : brand;
                    const applied = await AiV2Adapter.apply(result.spec, id, {
                        mode: mode,
                        palette: liveBrand,
                        strictColors: liveBrand.strictColors !== false,
                        original: original,
                        fonts: liveBrand.fonts || [],
                        backdropCandidates: result.backdropCandidates || [],
                        effectCandidates: result.candidates || []
                    });
                    modal.remove();
                    showResult('✅ AI V2 ' + id + ' 方案已应用；底衬已通过本机统一目录验证。', 'ok');
                    if (typeof showBgToast === 'function') showBgToast('AI V2 ' + id + ' 方案已应用');
                    window.__aiV2LastApplied = { planId: id, addedPageIds: applied.addedPageIds || [] };
                } catch (error) {
                    button.disabled = false;
                    showResult('❌ AI V2 应用失败：' + (error && error.message ? error.message : error) +
                        '。当前画布未被本次失败操作覆盖。', 'error');
                }
            });
            panel.appendChild(button);
        });
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'btn';
        close.textContent = '关闭';
        close.style.cssText = 'width:100%;justify-content:center;margin-top:8px;';
        close.addEventListener('click', () => modal.remove());
        panel.appendChild(close);
        modal.addEventListener('click', event => { if (event.target === modal) modal.remove(); });
        modal.appendChild(panel);
        document.body.appendChild(modal);
        window.__aiV2LastResult = result;
    }

    async function generateViaV2() {
        const ta = document.getElementById('ai-chunk-input');
        const raw = ta ? (ta.value || '').trim() : '';
        if (!raw) { showResult('❌ 请先在 ① 中粘贴原文', 'error'); return; }
        if (!window.AiSources || !AiSources.hasApiKey()) {
            showResult('❌ 请先在高级选项保存 DeepSeek API Key', 'error');
            return;
        }
        if (!window.AiV2Orchestrator || !window.AiV2Adapter || !window.AIV2Brand ||
            !window.BackdropLibrary || !window.AiV2Validator) {
            showResult('❌ AI V2 依赖或统一底衬目录未就绪，未调用模型、未修改画布', 'error');
            return;
        }
        const button = document.getElementById('ai-v2-generate');
        if (button) button.disabled = true;
        setApiStatus('正在运行 AI V2：读取本机特效与自定义底衬候选…', '');
        showResult('⏳ AI V2 正在生成 A/B/C 方案…', 'warn');
        try {
            const brand = AIV2Brand.getSnapshot();
            const provider = {
                name: 'DeepSeek',
                generate: async prompt => {
                    const response = await AiSources.callApi({
                        system: '你是 DouYinCover AI V2 结构化设计生成器。只返回符合提示词的 JSON，不输出说明。',
                        user: prompt,
                        temperature: 0.35
                    });
                    if (!response || !response.ok) throw new Error(response && response.reason || 'DeepSeek API 调用失败');
                    if (response.truncated) throw new Error('AI 输出被截断，请提高最大输出 tokens 后重试');
                    return response.content;
                }
            };
            const result = await AiV2Orchestrator.run({
                text: raw,
                title: '',
                brand: brand,
                fonts: brand.fonts || [],
                provider: provider,
                repair: false,
                cache: false,
                localFallback: false
            });
            if (!result || !result.ok || !result.spec) {
                const reason = result && result.errors && result.errors.map(e => e.message).join('；');
                throw new Error(reason || ('AI V2 失败阶段：' + (result && result.stage || 'unknown')));
            }
            setApiStatus('AI V2 生成成功；已验证 ' + (result.backdropCandidates || []).length + ' 款本机底衬候选', 'ok');
            showResult('✅ AI V2 已生成并通过结构、特效及底衬引用校验。请选择 A/B/C 方案应用。', 'ok');
            openAiV2PlanPicker(result, brand, raw);
        } catch (error) {
            setApiStatus('AI V2 失败：' + (error && error.message ? error.message : error), 'error');
            showResult('❌ AI V2 生成失败：' + (error && error.message ? error.message : error) +
                '。未修改当前画布。', 'error');
        } finally {
            if (button) button.disabled = false;
        }
    }

    async function doFallbackApply() {
        const ta = document.getElementById('ai-chunk-input');
        const raw = ta ? (ta.value || '').trim() : '';
        if (!raw) {
            showResult('❌ 请先展开「原文分块」并粘贴原文', 'error');
            return;
        }
        if (typeof applyAllChunks !== 'function') {
            showResult('❌ applyAllChunks 未就绪', 'error');
            return;
        }
        if (!confirm('将按分块规则一键生成多页并替换当前画布（可点「撤销应用」回退）。继续？')) return;
        const r = applyAllChunks(raw, { mode: 'replace' });
        if (r.ok) {
            showResult('✅ 已批量生成 ' + r.pagesCount + ' 页', 'ok');
            if (typeof showBgToast === 'function') showBgToast('已生成 ' + r.pagesCount + ' 页');
        } else {
            showResult('❌ ' + (r.reason || '批量应用失败'), 'error');
        }
    }

    function refreshHistorySelect() {
        const sel = document.getElementById('ai-history-select');
        if (!sel) return;
        if (typeof getAiHistory !== 'function') return;
        const list = getAiHistory();
        sel.innerHTML = '<option value="">历史方案（最近 ' + Math.max(list.length, 0) + ' 次，点此载入）</option>';
        list.forEach((h, i) => {
            const opt = document.createElement('option');
            opt.value = String(i);
            const q = (typeof h.quality === 'number') ? (' · 质量 ' + h.quality) : '';
            opt.textContent = (h.label || '方案') + q + ' · ' + new Date(h.savedAt).toLocaleString();
            sel.appendChild(opt);
        });
    }

    function refreshHistory() {
        try { refreshHistorySelect(); } catch (e) {}
    }

    // ============================================================
    // 合规自检：对当前输入框 spec 做品牌专项检查（背景/颜色/特效/标题）
    // ============================================================
    function runComplianceCheck() {
        const raw = (document.getElementById('ai-spec-input') || {}).value || '';
        if (!raw.trim()) {
            showResult('❌ 输入框为空，请先粘贴 AI 输出的 JSON', 'error');
            return;
        }
        let candidates = [];
        try {
            if (typeof splitRawSpecs === 'function') candidates = splitRawSpecs(raw);
        } catch (e) { candidates = []; }
        if (!candidates.length) {
            const single = parseSpec();
            if (single) candidates = [single];
        }
        if (!candidates.length) {
            showResult('❌ 没解析到合法 spec，请检查 JSON 是否完整', 'error');
            return;
        }

        const BG = window.AI_BRAND_BG_PRESETS || [];
        const COLORS = window.AI_BRAND_COLORS || [];
        const FX = window.AI_BRAND_EFFECTS || [];
        const groups = { bg: [], color: [], effect: [], title: [] };

        candidates.forEach((sp, ci) => {
            const tag = '候选 ' + String.fromCharCode(65 + ci);
            (sp.pages || []).forEach((p, pi) => {
                const pageTag = tag + ' P' + (pi + 1);
                if (!p.bg || !p.bg.presetId || !BG.includes(p.bg.presetId)) {
                    groups.bg.push(pageTag + '：bg.presetId = ' + ((p.bg && p.bg.presetId) || '(空)'));
                }
                (p.layers || []).forEach((l, li) => {
                    if (!l || l.type !== 'text') return;
                    const lt = pageTag + ' L' + (li + 1);
                    if (l.color && !COLORS.includes(String(l.color).toUpperCase())) {
                        groups.color.push(lt + '：color = ' + l.color);
                    }
                    if (l.bgColor && l.bgColor !== 'transparent' && !COLORS.includes(String(l.bgColor).toUpperCase())) {
                        groups.color.push(lt + '：bgColor = ' + l.bgColor);
                    }
                    if (l.effectClass && !FX.includes(l.effectClass)) {
                        groups.effect.push(lt + '：effectClass = ' + l.effectClass);
                    }
                });
            });
            (sp.titleCandidates || []).forEach((t, ti) => {
                const s = String(t || '').trim();
                if (!s) groups.title.push(tag + ' title[' + ti + ']：空');
                else if (s.length > 14) groups.title.push(tag + ' title[' + ti + ']：' + s.length + ' 字（>14）');
            });
        });

        const total = groups.bg.length + groups.color.length + groups.effect.length + groups.title.length;
        const parts = [];
        parts.push('<div style="padding:8px;background:#0d1117;border:1px solid #30363d;border-radius:6px;">');
        parts.push('<div style="font-size:13px;font-weight:700;margin-bottom:6px;color:' + (total ? '#f85149' : '#7ee787') + ';">' +
            (total ? ('🚫 发现 ' + total + ' 处品牌违规') : '✅ 品牌合规检查通过') + '</div>');
        const section = (label, arr, color) => {
            if (!arr.length) return;
            parts.push('<div style="margin-top:6px;"><b style="color:' + color + ';">' + label + '（' + arr.length + '）</b><br>' +
                arr.slice(0, 10).map(x => '· ' + x).join('<br>') +
                (arr.length > 10 ? '<br>…还有 ' + (arr.length - 10) + ' 条' : '') + '</div>');
        };
        section('背景 presetId 越界', groups.bg, '#f85149');
        section('颜色越界', groups.color, '#f85149');
        section('特效越界', groups.effect, '#f85149');
        section('标题候选超限', groups.title, '#f1e05a');
        parts.push('<div style="margin-top:8px;font-size:11px;color:#8b949e;line-height:1.6;">' +
            '允许背景：' + BG.join(' / ') + '<br>' +
            '允许颜色：' + COLORS.join(' ') + '<br>' +
            '允许特效：' + FX.join(' / ') + ' 或 null' +
            '</div>');
        parts.push('</div>');
        showResult(parts.join(''), total ? 'error' : 'ok');
    }
    window.runComplianceCheck = runComplianceCheck;

    function showOnboarding() {
        const old = document.getElementById('ai-onboarding-modal');
        if (old) old.remove();
        const modal = document.createElement('div');
        modal.id = 'ai-onboarding-modal';
        modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.85);z-index:99999;display:flex;align-items:center;justify-content:center;';
        const box = document.createElement('div');
        box.style.cssText = 'background:#161b22;border:1px solid #30363d;border-radius:10px;width:520px;max-width:94vw;max-height:85vh;overflow-y:auto;padding:20px;color:#c9d1d9;font-size:13px;line-height:1.6;';
        const steps = [
            { n: '1', title: '粘贴原文', desc: '展开「原文分块」，把原文粘进去。分隔符用 --- 或 ***。' },
            { n: '2', title: '复制提示词', desc: '点「复制提示词」，只把【契约 + 原文】复制到剪贴板，不会自动打开网页。' },
            { n: '3', title: '打开 AI / API', desc: '打开高级选项里选中的 AI 网页；已保存 API Key 时也可以直接调用 API。' },
            { n: '4', title: '粘贴回复', desc: '把 AI 回复粘到 ④，自动解析、对比并应用；不再需要点“对比并应用”按钮。' },
            { n: '备', title: 'AI 不可用？', desc: '直接点「本地快速生成」，不依赖 AI 也能出可用封面。' }
        ];
        let html = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;"><b style="font-size:15px;">🤖 AI 方案导入使用引导</b><button id="ai-onboarding-close" class="btn" style="padding:1px 8px;font-size:11px;">关闭</button></div>';
        steps.forEach(s => {
            html += '<div style="display:flex;gap:10px;padding:8px;background:#0d1117;border:1px solid #30363d;border-radius:6px;margin-bottom:6px;">' +
                '<div style="width:26px;height:26px;border-radius:50%;background:#ff2442;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:600;flex-shrink:0;font-size:12px;">' + s.n + '</div>' +
                '<div><div style="font-weight:600;">' + s.title + '</div><div style="color:#8b949e;font-size:11px;margin-top:2px;">' + s.desc + '</div></div>' +
                '</div>';
        });
        html += '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px;"><button id="ai-onboarding-ok" class="btn btn-primary" style="padding:4px 14px;font-size:12px;">知道了，开始使用</button></div>';
        box.innerHTML = html;
        modal.appendChild(box);
        document.body.appendChild(modal);

        const close = () => { modal.remove(); };
        box.querySelector('#ai-onboarding-close').addEventListener('click', close);
        box.querySelector('#ai-onboarding-ok').addEventListener('click', close);
        modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
    }

    async function aiSelfCheck() {
        const out = [];
        const line = (label, ok, extra) => out.push({ label, ok, extra: extra || '' });

        try {
            const md = (typeof generateAiSpecMarkdown === 'function') ? await generateAiSpecMarkdown() : '';
            line('契约 ## 1b 多方案段', md.includes('## 1b. 多方案输出'));
            line('契约「方案 A（主推）」', md.includes('方案 A（主推）'));
            line('契约「方案 C（换视觉语言）」', md.includes('方案 C（换视觉语言）'));
        } catch (e) { line('契约生成', false, e.message); }

        try {
            const chunkRaw = (document.getElementById('ai-chunk-input') || {}).value || '测试原文';
            const p = (typeof buildDeepSeekPrompt === 'function') ? await buildDeepSeekPrompt(chunkRaw, undefined, {}) : null;
            const user = p ? p.user : '';
            line('提示词 user 末尾「最终强制命令」', user.includes('最终强制命令'));
            line('提示词 user 明确「3 份独立」', user.includes('3 份独立'));
        } catch (e) { line('提示词拼装', false, e.message); }

        try {
            const raw = (document.getElementById('ai-spec-input') || {}).value || '';
            const m = raw.match(/"format"\s*:\s*"douyin-cover-spec"/g);
            const count = m ? m.length : 0;
            line('当前输入框检测到方案份数', count >= 2, count + ' 份');
            if (count === 1) line('提示：AI 应输出 3 份，但你只贴了 1 份', false, '复制可能不完整');
        } catch (e) { line('输入框检测', false, e.message); }

        line('多套对比浮层 openMultiCandidatePreview', true, '（已注入）');

        const html = '<div style="padding:8px;background:#0d1117;border:1px solid #30363d;border-radius:6px;">' +
            '<div style="font-size:13px;font-weight:700;color:#e1e4e8;margin-bottom:6px;">🔍 一键自检报告</div>' +
            out.map(x => '<div style="font-size:11px;line-height:1.7;color:' + (x.ok ? '#7ee787' : '#f85149') + ';">' + (x.ok ? '✓' : '✗') + ' ' + x.label + (x.extra ? ' <span style="color:#8b949e;">' + x.extra + '</span>' : '') + '</div>').join('') +
            '</div>';
        showResult(html, 'ok');
        const allOk = out.every(x => x.ok);
        if (typeof showBgToast === 'function') {
            showBgToast(allOk ? '✅ 全链路自检通过' : ('⚠️ 有 ' + out.filter(x => !x.ok).length + ' 项未通过，见下方报告'));
        }
        return { ok: allOk, items: out };
    }
    window.aiSelfCheck = aiSelfCheck;

    function refreshReadiness() {
        const el = document.getElementById('ai-readiness-bar');
        if (!el) return;
        const items = [];
        const check = (name, ok) => items.push('<span style="color:' + (ok ? '#7ee787' : '#f85149') + ';">' + (ok ? '✓' : '✗') + ' ' + name + '</span>');
        check('契约', typeof generateAiSpecMarkdown === 'function');
        check('校验', typeof validateSpec === 'function');
        check('特效', (typeof getAllEffectsMaster === 'function') && getAllEffectsMaster().length > 0);
        check('背景', (window.BG_PRESETS || []).length > 0);
        check('兜底', typeof buildFallbackSpec === 'function');
        check('导出', typeof exportElementToPNG === 'function');
        const allOk = items.every(s => s.indexOf('#7ee787') >= 0);
        el.innerHTML = (allOk ? '<span style="color:#7ee787;">🟢 全部就绪</span>' : '<span style="color:#f1e05a;">🟡 部分未就绪</span>') + ' · ' + items.join(' · ');
    }

    function bindPanelEvents() {
        const bind = (id, fn) => {
            const el = document.getElementById(id);
            if (!el || el.dataset.bound === '1') return;
            el.dataset.bound = '1';
            el.addEventListener('click', fn);
        };

        // ★ 新增：每一轮新粘贴前，清空上一轮遗留的方案缓存
        function resetAiSession() {
            _lastChosenSpec = null;
            _lastSpecInputSnapshot = '';
            window.__aiChosen = false;
            window.__aiApplied = false;
            window.__aiPlansCache = {};
            window.__currentActivePlanLabel = null;
        }



        // ===== Stepper 状态机 =====
        const stepsEl = document.getElementById('ai-stepper');
        const nodes = {
            1: document.getElementById('ai-node-1'),
            2: document.getElementById('ai-node-2'),
            3: document.getElementById('ai-node-3'),
            4: document.getElementById('ai-node-4'),
            5: document.getElementById('ai-node-5')
        };

        function setStepState(step, state) {
            // state: 'done' | 'active' | 'locked'
            const stepEl = stepsEl ? stepsEl.querySelector('.ai-step[data-step="' + step + '"]') : null;
            if (stepEl) {
                const dot = stepEl.querySelector('.ai-step-dot');
                const label = stepEl.querySelector('.ai-step-label');
                if (dot && label) {
                    if (state === 'done') {
                        dot.style.borderColor = '#238636';
                        dot.style.background = '#238636';
                        dot.style.color = '#fff';
                        dot.textContent = '✓';
                        label.style.color = '#7ee787';
                    } else if (state === 'active') {
                        dot.style.borderColor = '#ff2442';
                        dot.style.background = '#ff2442';
                        dot.style.color = '#fff';
                        dot.textContent = String(step);
                        label.style.color = '#ff2442';
                    } else {
                        dot.style.borderColor = '#30363d';
                        dot.style.background = '#0d1117';
                        dot.style.color = '#6e7681';
                        dot.textContent = String(step);
                        label.style.color = '#6e7681';
                    }
                }
            }
            const node = nodes[step];
            if (node) {
                node.style.opacity = (state === 'locked') ? '0.4' : '1';
            }
        }

        function refreshStepper() {
            const chunkTa = document.getElementById('ai-chunk-input');
            const specTa = document.getElementById('ai-spec-input');
            const hasRaw = !!(chunkTa && chunkTa.value.trim());
            const hasSpec = !!(specTa && specTa.value.trim());
            const specValid = hasSpec && (function () {
                try {
                    let specs = [];
                    if (typeof splitRawSpecs === 'function') specs = splitRawSpecs(specTa.value);
                    return specs.length > 0;
                } catch (e) { return false; }
            })();
            const copied = !!window.__aiCopied;
            const applied = !!window.__aiApplied;

            // 线性 Stepper（4 步）
            const done1 = hasRaw;
            const done2 = done1 && (copied || !!window.__aiApiCalled);
            const done3 = done2 && (!!window.__aiWebOpened || !!window.__aiApiCalled || hasSpec);
            const done4 = done3 && (specValid || applied);
            const states = [done1, done2, done3, done4];

            let activeIdx = states.findIndex(s => !s);
            if (activeIdx === -1) activeIdx = states.length;
            for (let i = 0; i < states.length; i++) {
                const step = i + 1;
                if (i < activeIdx) setStepState(step, 'done');
                else if (i === activeIdx) setStepState(step, 'active');
                else setStepState(step, 'locked');
            }

            const btn2 = document.getElementById('ai-one-click');
            if (btn2) btn2.disabled = !hasRaw;
            const openBtn = document.getElementById('ai-open-web');
            if (openBtn) openBtn.disabled = false;
            const apiBtn = document.getElementById('ai-api-generate');
            if (apiBtn) apiBtn.disabled = !hasRaw || !(window.AiSources && AiSources.hasApiKey());
            const v2Btn = document.getElementById('ai-v2-generate');
            if (v2Btn) v2Btn.disabled = !hasRaw || !(window.AiSources && AiSources.hasApiKey()) ||
                !(window.AiV2Orchestrator && window.AiV2Adapter && window.AIV2Brand && window.BackdropLibrary);
            const specTaEl = document.getElementById('ai-spec-input');
            if (specTaEl) specTaEl.disabled = !hasRaw;

            const hint2 = document.getElementById('ai-node-2-hint');
            if (hint2) hint2.style.display = hasRaw ? 'none' : 'block';
            const hint3 = document.getElementById('ai-node-3-hint');
            if (hint3) hint3.style.display = hasRaw ? 'none' : 'block';
            const hint4 = document.getElementById('ai-node-4-hint');
            if (hint4) hint4.style.display = (copied || window.__aiApiCalled) ? 'none' : 'block';

            const statusBar = document.getElementById('ai-status-bar');
            if (statusBar) {
                if (!hasRaw) {
                    statusBar.textContent = '等待在 ① 中粘贴原文…';
                    statusBar.style.color = '#8b949e';
                } else if (!copied && !window.__aiApiCalled) {
                    statusBar.textContent = '✅ 原文已就绪：先点 ② 复制提示词，或直接点 ③ API 生成';
                    statusBar.style.color = '#8b949e';
                } else if (!hasSpec) {
                    statusBar.textContent = '✅ 提示词已就绪，打开 AI 网页粘贴，或等待 API 返回；回复粘到 ④';
                    statusBar.style.color = '#8b949e';
                } else if (!specValid) {
                    statusBar.textContent = '⚠️ ④ 中粘贴的内容还解析不出合法 JSON，请检查是否复制完整';
                    statusBar.style.color = '#f1e05a';
                } else if (applied) {
                    statusBar.textContent = '✅ 方案已应用，如需回退请到「高级选项 → 撤销应用」';
                    statusBar.style.color = '#7ee787';
                } else {
                    statusBar.textContent = '🎉 已检测到合法方案，已自动对比并应用';
                    statusBar.style.color = '#7ee787';
                }
            }
        }
        window.__aiRefreshStepper = refreshStepper;
        window.__aiResetSession = resetAiSession;

        // 输入监听
        const chunkTa = document.getElementById('ai-chunk-input');
        if (chunkTa) {
            let t1 = null;
            chunkTa.addEventListener('input', () => {
                if (t1) clearTimeout(t1);
                t1 = setTimeout(() => {
                    if (typeof saveChunkDraft === 'function') saveChunkDraft(chunkTa.value);
                    // 原文变化后，旧提示词/旧网页结果不再对应当前文本。
                    window.__aiCopied = false;
                    window.__aiWebOpened = false;
                    window.__aiApiCalled = false;
                    refreshStepper();
                }, 300);
            });
        }
        const specTa = document.getElementById('ai-spec-input');
        if (specTa) {
            let t2 = null;
            specTa.addEventListener('input', () => {
                if (t2) clearTimeout(t2);
                t2 = setTimeout(() => {
                    // 用户手动改了 JSON → 之前的选择失效
                    if (_lastSpecInputSnapshot !== specTa.value) {
                        _lastChosenSpec = null;
                        window.__aiChosen = false;
                        window.__aiApplied = false;
                    }
                    refreshStepper();
                }, 300);
            });
            // 粘贴即检测：与 API 回填共用 acceptAiReply 入口
            specTa.addEventListener('paste', () => {
                const before = specTa.value;
                setTimeout(() => {
                    const value = specTa.value || '';
                    if (!value.trim()) return;
                    acceptAiReply(value, 'web', { previous: before });
                }, 80);
            });
        }

        // 清空按钮
        bind('ai-clear-1', () => {
            const ta = document.getElementById('ai-chunk-input');
            if (ta) ta.value = '';
            if (typeof saveChunkDraft === 'function') saveChunkDraft('');
            window.__aiCopied = false;
            window.__aiWebOpened = false;
            window.__aiApiCalled = false;
            resetAiSession();
            refreshStepper();
        });
        bind('ai-clear-4', () => {
            const ta = document.getElementById('ai-spec-input');
            if (ta) ta.value = '';
            resetAiSession();
            refreshStepper();
        });

        // 节点 2：只复制提示词，不自动打开网页
        bind('ai-one-click', copyPrompt);

        // 节点 3：网页 / API 分开
        bind('ai-open-web', openSelectedWeb);
        bind('ai-api-generate', generateViaApi);
        bind('ai-v2-generate', generateViaV2);
        bind('ai-web-add', addWebSource);
        bind('ai-web-delete', deleteSelectedWebSource);
        bind('ai-web-reset', resetWebSources);
        bind('ai-api-save', saveApiKey);
        bind('ai-api-test', testApiKey);
        bind('ai-api-delete', deleteApiKey);
        const modelSelect = document.getElementById('ai-api-model');
        const customModel = document.getElementById('ai-api-model-custom');
        if (modelSelect && customModel && !modelSelect.dataset.bound) {
            modelSelect.dataset.bound = '1';
            modelSelect.addEventListener('change', () => {
                customModel.style.display = modelSelect.value === '__custom' ? 'block' : 'none';
                if (modelSelect.value === '__custom') customModel.focus();
            });
        }

        // 节点 4：粘贴 AI 回复后自动对比并应用，不再有“对比并应用”按钮

        // 高级选项折叠
        bind('ai-advanced-toggle', () => {
            const body = document.getElementById('ai-advanced-body');
            const trigger = document.getElementById('ai-advanced-toggle');
            if (!body) return;
            const isOpen = body.style.display !== 'none';
            body.style.display = isOpen ? 'none' : 'block';
            const icon = trigger ? trigger.querySelector('i.fa-chevron-down, i.fa-chevron-up') : null;
            if (icon) {
                icon.className = isOpen ? 'fa-solid fa-chevron-down' : 'fa-solid fa-chevron-up';
                icon.style.fontSize = '9px';
            }
        });

        // 用户级特效偏好：不要描边（提示词 + 粘贴方案都生效）
        const noStrokeCb = document.getElementById('ai-no-stroke');
        if (noStrokeCb) {
            if (window.EffectPrefs) noStrokeCb.checked = EffectPrefs.getNoStroke();
            noStrokeCb.addEventListener('change', () => {
                if (window.EffectPrefs) EffectPrefs.setNoStroke(!!noStrokeCb.checked);
            });
        }

        // 高级选项里的功能
        bind('ai-fallback-apply', doFallbackApply);
        bind('ai-undo-apply', () => {
            if (typeof undoAiSpecApply !== 'function') return;
            if (!window.__aiSpecBackup) {
                showResult('没有可撤销的 AI 应用', 'warn');
                return;
            }
            if (!confirm('确定撤销上次 AI 方案的应用？')) return;
            const r = undoAiSpecApply();
            if (r.ok) {
                showResult('✅ 已撤销，画布已恢复', 'ok');
                if (typeof showBgToast === 'function') showBgToast('已撤销 AI 应用');
            } else {
                showResult('❌ ' + (r.reason || '撤销失败'), 'error');
            }
        });

        // 历史载入
        const historySel = document.getElementById('ai-history-select');
        if (historySel && !historySel.dataset.bound) {
            historySel.dataset.bound = '1';
            historySel.addEventListener('change', () => {
                const v = historySel.value;
                if (v === '') return;
                const idx = parseInt(v, 10);
                const list = (typeof getAiHistory === 'function') ? getAiHistory() : [];
                const h = list[idx];
                if (!h || !h.spec) { showResult('该历史项无 spec 数据', 'warn'); return; }
                const specTaEl = document.getElementById('ai-spec-input');
                if (specTaEl) specTaEl.value = JSON.stringify(h.spec, null, 2);
                showResult('✅ 已载入历史方案：' + (h.label || '') + '（' + new Date(h.savedAt).toLocaleString() + '）', 'ok');
                historySel.value = '';
                refreshStepper();
            });
        }

        // 自动导出设置
        const autoExpSel = document.getElementById('ai-auto-export');
        if (autoExpSel && !autoExpSel.dataset.bound) {
            autoExpSel.dataset.bound = '1';
            try {
                const saved = localStorage.getItem('douyin_ai_auto_export');
                if (saved) autoExpSel.value = saved;
            } catch (e) {}
            autoExpSel.addEventListener('change', () => {
                try { localStorage.setItem('douyin_ai_auto_export', autoExpSel.value); } catch (e) {}
            });
        }

        // 面板折叠
        bind('ai-panel-toggle', () => {
            const body = document.getElementById('ai-panel-body');
            const trigger = document.getElementById('ai-panel-toggle');
            if (!body) return;
            const collapsed = body.style.display === 'none';
            body.style.display = collapsed ? '' : 'none';
            if (trigger) trigger.innerHTML = collapsed ? '<i class="fa-solid fa-chevron-up"></i>' : '<i class="fa-solid fa-chevron-down"></i>';
        });

        // 首次刷新
        setTimeout(refreshStepper, 100);
    }

    function restoreDraft() {
        try {
            const chunk = (typeof loadChunkDraft === 'function') ? loadChunkDraft() : '';
            if (chunk) {
                const chunkTa = document.getElementById('ai-chunk-input');
                if (chunkTa && !chunkTa.value) chunkTa.value = chunk;
            }
            const draft = (typeof loadSpecDraft === 'function') ? loadSpecDraft() : null;
            if (draft && draft.spec) {
                const specTa = document.getElementById('ai-spec-input');
                if (specTa && !specTa.value) specTa.value = JSON.stringify(draft.spec, null, 2);
            }
            if (typeof window.__aiRefreshStepper === 'function') {
                setTimeout(window.__aiRefreshStepper, 50);
            }
        } catch (e) {}
    }

    function init() {
        if (inited) return;
        inited = true;
        const panel = ensurePanel();
        if (panel) {
            restoreDraft();
            try { refreshHistorySelect(); } catch (e) {}
            try { renderWebSources(); } catch (e) {}
            try { refreshApiUi(); } catch (e) {}
            try { refreshReadiness(); } catch (e) {}
            setTimeout(() => {
                try { refreshReadiness(); } catch (e) {}
                try { refreshApiUi(); } catch (e) {}
                if (typeof window.__aiRefreshStepper === 'function') {
                    try { window.__aiRefreshStepper(); } catch (e) {}
                }
            }, 800);
            console.log('[AiImportUI] ✅ 面板就位');
        } else {
            console.warn('[AiImportUI] 未找到 .sidebar-left，面板未注入');
        }
    }

    return {
        init, ensurePanel, openPreviewOverlay, refreshHistory, showOnboarding,
        openMultiCandidatePreview, openCandidatePicker, doValidate, doPreview, doApply,
        splitRawSpecs, rankSpecsLocal, parseSpec,
        copyPrompt, openSelectedWeb, generateViaApi, generateViaV2, renderWebSources, refreshApiUi,
        acceptAiReply, clearReplyNotice
    };
})();

window.AiImportUI = AiImportUI;

document.addEventListener('DOMContentLoaded', () => {
    setTimeout(() => {
        try { AiImportUI.init(); } catch (e) { console.warn('[AiImportUI] init 失败', e); }
    }, 600);
});