(function (w) {
    'use strict';
    function validateThreePlanEnvelope(raw) {
        let root;
        try { root = JSON.parse(String(raw == null ? '' : raw)); }
        catch (error) { return { ok: false, reason: '模型返回的内容不是完整、可解析的 JSON 对象' }; }
        if (!root || typeof root !== 'object' || Array.isArray(root) || !Array.isArray(root.plans)) {
            return { ok: false, reason: 'JSON 顶层缺少 plans 数组' };
        }
        if (root.plans.length !== 3) return { ok: false, reason: 'plans 数量为 ' + root.plans.length + '，必须恰好为 3' };
        const seen = new Set();
        for (let i = 0; i < root.plans.length; i++) {
            const plan = root.plans[i];
            if (!plan || typeof plan !== 'object' || Array.isArray(plan) ||
                plan.format !== 'douyin-cover-spec' || plan.version !== 1 ||
                !Array.isArray(plan.titleCandidates) || plan.titleCandidates.length !== 3 ||
                plan.titleCandidates.some(title => typeof title !== 'string' || !title.trim()) ||
                !Array.isArray(plan.pages) || plan.pages.length < 1 || plan.pages.length > 20 ||
                plan.pages.some(page => !page || typeof page !== 'object' ||
                    !Array.isArray(page.layers) || page.layers.length < 1)) {
                return { ok: false, reason: '方案 ' + String.fromCharCode(65 + i) + ' 结构不完整' };
            }
            const signature = JSON.stringify(plan);
            if (seen.has(signature)) return { ok: false, reason: '方案 ' + String.fromCharCode(65 + i) + ' 与前一套完全重复' };
            seen.add(signature);
        }
        return { ok: true, count: 3 };
    }
    w.AiResponseContract = Object.freeze({ validateThreePlanEnvelope: validateThreePlanEnvelope });
})(window);
