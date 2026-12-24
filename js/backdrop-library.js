/* Unified user-created backdrop catalogue. Does not own rendering or persistence. */
(function (w) {
    'use strict';

    const APPLY_GENERATIONS = new WeakMap();
    const GENERIC_KEYS = ['color', 'opacity', 'padding', 'rotate', 'sizeMode', 'overlayColor'];

    function fail(message) { throw new Error(message); }
    function parseId(id) {
        if (typeof id !== 'string' || id.length > 256) return null;
        const split = id.indexOf(':');
        if (split <= 0 || split === id.length - 1) return null;
        const kind = id.slice(0, split);
        const sourceId = id.slice(split + 1);
        if (kind === 'image') {
            if (!/^(?:0|[1-9]\d*)$/.test(sourceId)) return null;
            const numericId = Number(sourceId);
            if (!Number.isSafeInteger(numericId)) return null;
            return { kind, sourceId: numericId };
        }
        if (kind !== 'css' || !/^bcs-[a-z0-9-]{8,80}$/i.test(sourceId)) return null;
        return { kind, sourceId };
    }
    function publicImage(item, includeHidden, includePayload) {
        if (!item || item.portableImportId || (!includeHidden && (item.backupArchived === true || item.deletedAt)) || !Number.isSafeInteger(item.id) || item.id < 0 ||
            typeof item.name !== 'string' || typeof item.dataUrl !== 'string' ||
            !/^data:image\//i.test(item.dataUrl)) return null;
        const result = {
            id: 'image:' + String(item.id), sourceId: item.id,
            kind: item.isMask ? 'mask' : 'image', name: item.name,
            isMask: !!item.isMask,
            version: Number(item.version) || 1,
            createdAt: Number(item.createdAt) || 0,
            semanticProfile: item.semanticProfile && typeof item.semanticProfile === 'object'
                ? JSON.parse(JSON.stringify(item.semanticProfile)) : null,
            semanticProfileInvalid: !!(item.semanticProfile && w.BackdropSemantic &&
                typeof w.BackdropSemantic.normalizeStoredProfile === 'function' &&
                !w.BackdropSemantic.normalizeStoredProfile(item.semanticProfile))
        };
        if (includePayload) result.dataUrl = item.dataUrl;
        return result;
    }
    function publicCss(item, includeHidden, includePayload) {
        if (!item || typeof item.id !== 'string' || !/^bcs-[a-z0-9-]{8,80}$/i.test(item.id) ||
            typeof item.name !== 'string' || typeof item.css !== 'string' ||
            (!includeHidden && (item.backupArchived === true || item.deletedAt))) return null;
        const result = { id: 'css:' + item.id, sourceId: item.id, kind: 'css', name: item.name,
            revision: Math.max(1, Number(item.revision) || 1), createdAt: Number(item.createdAt) || 0,
            semanticProfile: item.semanticProfile && typeof item.semanticProfile === 'object'
                ? JSON.parse(JSON.stringify(item.semanticProfile)) : null,
            semanticProfileInvalid: item.semanticProfileInvalid === true || !!(item.semanticProfile && w.BackdropSemantic &&
                typeof w.BackdropSemantic.normalizeStoredProfile === 'function' &&
                !w.BackdropSemantic.normalizeStoredProfile(item.semanticProfile)) };
        if (item.semanticProfileRaw && typeof item.semanticProfileRaw === 'object') {
            Object.defineProperty(result, 'semanticProfileRaw', {
                value: JSON.parse(JSON.stringify(item.semanticProfileRaw)), enumerable: false
            });
        }
        if (includePayload) {
            result.css = item.css;
            result.before = typeof item.before === 'string' ? item.before : '';
            result.after = typeof item.after === 'string' ? item.after : '';
        }
        return result;
    }
    async function ensureWorkshopReady() {
        const workshop = w.CustomBackdropWorkshop;
        if (!workshop || typeof workshop.getAll !== 'function') fail('CSS 底衬库尚未就绪');
        if (w.__backdropWorkshopReady) {
            const ready = await w.__backdropWorkshopReady;
            if (ready !== true) fail('CSS 底衬库初始化失败');
        }
        // init() 会记录并吞掉首次 load 错误；这里必须再次读取，确保失败向调用方传播。
        if (typeof workshop.load !== 'function') fail('CSS 底衬库尚未完成初始化');
        await workshop.load();
    }
    async function getAllBackdropsMaster() {
        if (!w.BackdropDB || typeof w.BackdropDB.getAllBackdrops !== 'function') fail('图片底衬库尚未就绪');
        await ensureWorkshopReady();
        const results = await Promise.all([
            w.BackdropDB.getAllBackdrops(),
            Promise.resolve(w.CustomBackdropWorkshop.getAll())
        ]);
        // AI 候选目录必须覆盖全部仍有效的用户自定义素材。不同 ID 即不同素材，
        // 不得因同名、版本号或图片/蒙版类型相同而互相覆盖；旧作品仍可解析各自版本。
        const images = (Array.isArray(results[0]) ? results[0] : [])
            .map(item => publicImage(item)).filter(Boolean);
        const css = (Array.isArray(results[1]) ? results[1] : [])
            .map(item => publicCss(item)).filter(Boolean);
        const seen = new Set();
        return images.concat(css).filter(item => {
            if (seen.has(item.id)) return false;
            seen.add(item.id);
            return true;
        });
    }
    async function getBackdropById(id, options) {
        const includeHidden = !!(options && options.includeHidden);
        const parsed = parseId(id);
        if (!parsed) return null;
        if (parsed.kind === 'image') {
            if (!w.BackdropDB || typeof w.BackdropDB.getBackdropById !== 'function') fail('图片底衬库尚未就绪');
            return publicImage(await w.BackdropDB.getBackdropById(parsed.sourceId), includeHidden, true);
        }
        await ensureWorkshopReady();
        const item = w.CustomBackdropWorkshop.getAll().find(x => x && x.id === parsed.sourceId);
        return publicCss(item, includeHidden, true);
    }
    async function setSemanticProfile(id, profile) {
        const parsed = parseId(id);
        if (!parsed) fail('底衬身份无效，无法更新语义档案');
        if (parsed.kind === 'image') {
            if (!w.BackdropDB || typeof w.BackdropDB.updateSemanticProfile !== 'function') {
                fail('图片底衬语义档案接口尚未就绪');
            }
            return w.BackdropDB.updateSemanticProfile(parsed.sourceId, profile);
        }
        await ensureWorkshopReady();
        if (!w.CustomBackdropWorkshop || typeof w.CustomBackdropWorkshop.updateSemanticProfile !== 'function') {
            fail('CSS 底衬语义档案接口尚未就绪');
        }
        return w.CustomBackdropWorkshop.updateSemanticProfile(parsed.sourceId, profile);
    }
    async function clearSemanticProfile(id) {
        const parsed = parseId(id);
        if (!parsed) fail('底衬身份无效，无法回滚语义档案');
        if (parsed.kind === 'image') {
            if (!w.BackdropDB || typeof w.BackdropDB.clearSemanticProfile !== 'function') {
                fail('图片底衬语义档案回滚接口尚未就绪');
            }
            return w.BackdropDB.clearSemanticProfile(parsed.sourceId);
        }
        await ensureWorkshopReady();
        if (!w.CustomBackdropWorkshop || typeof w.CustomBackdropWorkshop.clearSemanticProfile !== 'function') {
            fail('CSS 底衬语义档案回滚接口尚未就绪');
        }
        return w.CustomBackdropWorkshop.clearSemanticProfile(parsed.sourceId);
    }
    async function restoreSemanticProfile(id, profile) {
        const parsed = parseId(id);
        if (!parsed) fail('底衬身份无效，无法恢复语义档案');
        if (parsed.kind === 'image') {
            if (!w.BackdropDB || typeof w.BackdropDB.restoreSemanticProfile !== 'function') {
                fail('图片底衬语义档案恢复接口尚未就绪');
            }
            return w.BackdropDB.restoreSemanticProfile(parsed.sourceId, profile);
        }
        await ensureWorkshopReady();
        if (!w.CustomBackdropWorkshop || typeof w.CustomBackdropWorkshop.restoreSemanticProfile !== 'function') {
            fail('CSS 底衬语义档案恢复接口尚未就绪');
        }
        return w.CustomBackdropWorkshop.restoreSemanticProfile(parsed.sourceId, profile);
    }
    async function getSemanticCoverage(catalogueSnapshot) {
        const catalogue = Array.isArray(catalogueSnapshot) ? catalogueSnapshot : await getAllBackdropsMaster();
        const coverage = {
            total: catalogue.length,
            active: 0,
            draft: 0,
            unclassified: 0,
            invalid: 0,
            byKind: { image: 0, mask: 0, css: 0 }
        };
        catalogue.forEach(item => {
            if (item.kind === 'css') coverage.byKind.css++;
            else if (item.kind === 'mask') coverage.byKind.mask++;
            else if (item.kind === 'image') coverage.byKind.image++;
            const profile = w.BackdropSemantic &&
                typeof w.BackdropSemantic.normalizeStoredProfile === 'function'
                ? w.BackdropSemantic.normalizeStoredProfile(item.semanticProfile)
                : null;
            if (item.semanticProfileInvalid || (item.semanticProfile && !profile)) coverage.invalid++;
            else if (!item.semanticProfile) coverage.unclassified++;
            else if (profile && profile.semanticReady !== false) coverage.active++;
            else if (profile && profile.semanticReady === false) coverage.draft++;
            else coverage.invalid++;
        });
        return coverage;
    }

    async function getCatalogueDiagnostics(catalogueSnapshot) {
        if (!w.BackdropDB || typeof w.BackdropDB.getBackdropInventoryDiagnostics !== 'function' ||
            !w.CustomBackdropStyleDB || typeof w.CustomBackdropStyleDB.getAll !== 'function') {
            fail('底衬底层库存诊断接口尚未就绪');
        }
        const results = await Promise.all([
            w.BackdropDB.getBackdropInventoryDiagnostics(),
            w.CustomBackdropStyleDB.getAll()
        ]);
        const cssRows = Array.isArray(results[1]) ? results[1] : [];
        const cssVisible = cssRows.filter(item => item && !item.backupArchived && !item.deletedAt && !item.portableImportId);
        const cssInvalid = cssVisible.filter(item => typeof item.id !== 'string' ||
            !/^bcs-[a-z0-9-]{8,80}$/i.test(item.id) || typeof item.name !== 'string' ||
            !item.name.trim() || typeof item.css !== 'string' || !item.css.trim());
        const cssDiagnostics = {
            stored: cssRows.length,
            visible: cssVisible.length,
            available: cssVisible.length - cssInvalid.length,
            archived: cssRows.filter(item => item && item.backupArchived === true).length,
            deleted: cssRows.filter(item => item && !!item.deletedAt).length,
            pendingImport: cssRows.filter(item => item && !!item.portableImportId).length,
            invalid: cssInvalid.length
        };
        const image = results[0] || {};
        const catalogue = Array.isArray(catalogueSnapshot) ? catalogueSnapshot : await getAllBackdropsMaster();
        const byKind = { image: 0, mask: 0, css: 0 };
        catalogue.forEach(item => { if (item && Object.prototype.hasOwnProperty.call(byKind, item.kind)) byKind[item.kind]++; });
        return {
            image: image,
            css: cssDiagnostics,
            catalogue: { total: catalogue.length, byKind: byKind }
        };
    }

    async function getSemanticManifest() {
        const catalogue = await getAllBackdropsMaster();
        return {
            format: 'douyin-backdrop-semantic-registry',
            version: 1,
            entries: catalogue.map(item => {
                const profile = w.BackdropSemantic &&
                    typeof w.BackdropSemantic.normalizeStoredProfile === 'function'
                    ? w.BackdropSemantic.normalizeStoredProfile(item.semanticProfile) : null;
                return {
                    kind: item.kind,
                    name: item.name,
                    createdAt: Number(item.createdAt) || 0,
                    assetVersion: item.kind === 'css' ? (Number(item.revision) || 1) : (Number(item.version) || 1),
                    semanticProfile: profile ? JSON.parse(JSON.stringify(profile)) : null,
                    semanticState: item.semanticProfileInvalid || (item.semanticProfile && !profile)
                        ? 'invalid' : (profile && profile.status) || 'unclassified'
                };
            })
        };
    }

    const SEMANTIC_CSV_COLUMNS = [
        'kind', 'name', 'semanticState', 'status', 'profileVersion',
        'purposes', 'semanticTags', 'contentTypes', 'audiences', 'visualTone', 'decorationDensity',
        'minFontSize', 'maxTextLength', 'allowsMultiLine', 'minContrast', 'backgroundModes',
        'roles', 'blockedRoles', 'allowedEffectFamilies', 'blockedEffectFamilies', 'renderers', 'brandModes',
        'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'maxAreaRatio', 'allowsRotation', 'renderCost',
        'assetCreatedAt', 'assetVersion'
    ];
    function csvEscape(value) {
        return '"' + String(value === undefined || value === null ? '' : value).replace(/"/g, '""') + '"';
    }
    function csvParseRows(source) {
        if (typeof source !== 'string' || source.length > 8 * 1024 * 1024) fail('CSV 文件无效或超过 8 MiB');
        const input = source.replace(/^\uFEFF/, '');
        const rows = [];
        let row = [], cell = '', quoted = false, afterQuote = false;
        for (let i = 0; i < input.length; i++) {
            const ch = input[i];
            if (quoted) {
                if (ch === '"') {
                    if (input[i + 1] === '"') { cell += '"'; i++; }
                    else { quoted = false; afterQuote = true; }
                } else cell += ch;
                continue;
            }
            if (afterQuote) {
                if (ch === ',') { row.push(cell); cell = ''; afterQuote = false; continue; }
                if (ch === '\r' || ch === '\n') {
                    row.push(cell); rows.push(row); row = []; cell = ''; afterQuote = false;
                    if (ch === '\r' && input[i + 1] === '\n') i++;
                    continue;
                }
                if (ch === ' ' || ch === '\t') continue;
                fail('CSV 引号后出现无效字符');
            }
            if (ch === '"') {
                if (cell !== '') fail('CSV 引号位置无效');
                quoted = true;
            } else if (ch === ',') {
                row.push(cell); cell = '';
            } else if (ch === '\r' || ch === '\n') {
                row.push(cell); rows.push(row); row = []; cell = '';
                if (ch === '\r' && input[i + 1] === '\n') i++;
            } else cell += ch;
        }
        if (quoted) fail('CSV 引号未闭合');
        if (cell !== '' || row.length || afterQuote) { row.push(cell); rows.push(row); }
        return rows.filter(item => !(item.length === 1 && item[0] === ''));
    }
    async function getSemanticCsv() {
        const manifest = await getSemanticManifest();
        const rows = [SEMANTIC_CSV_COLUMNS];
        manifest.entries.forEach(entry => {
            const p = entry.semanticProfile || {};
            const read = p.readability || {};
            const compat = p.compatibility || {};
            const geo = p.geometry || {};
            const list = value => Array.isArray(value) ? value.join('|') : '';
            const row = {
                kind: entry.kind, name: entry.name, semanticState: entry.semanticState,
                status: p.status || '', profileVersion: p.profileVersion || '',
                purposes: list(p.purposes), semanticTags: list(p.semanticTags),
                contentTypes: list(p.contentTypes), audiences: list(p.audiences),
                visualTone: list(p.visualTone), decorationDensity: p.decorationDensity || '',
                minFontSize: read.minFontSize === undefined ? 12 : read.minFontSize,
                maxTextLength: read.maxTextLength === undefined ? 120 : read.maxTextLength,
                allowsMultiLine: read.allowsMultiLine === undefined ? true : read.allowsMultiLine,
                minContrast: read.minContrast === undefined ? 4.5 : read.minContrast,
                backgroundModes: list(read.backgroundModes),
                roles: list(compat.roles) || 'headline|body|quote|keyword',
                blockedRoles: list(compat.blockedRoles), allowedEffectFamilies: list(compat.allowedEffectFamilies),
                blockedEffectFamilies: list(compat.blockedEffectFamilies),
                renderers: list(compat.renderers) || 'editor', brandModes: list(compat.brandModes) || 'balanced|strict',
                minWidth: geo.minWidth === undefined ? 1 : geo.minWidth,
                maxWidth: geo.maxWidth === undefined ? 360 : geo.maxWidth,
                minHeight: geo.minHeight === undefined ? 1 : geo.minHeight,
                maxHeight: geo.maxHeight === undefined ? 640 : geo.maxHeight,
                maxAreaRatio: geo.maxAreaRatio === undefined ? 1 : geo.maxAreaRatio,
                allowsRotation: geo.allowsRotation === undefined ? true : geo.allowsRotation,
                renderCost: p.renderCost === undefined ? 1 : p.renderCost,
                assetCreatedAt: Number(entry.createdAt) || 0,
                assetVersion: Number(entry.assetVersion) || 1
            };
            rows.push(SEMANTIC_CSV_COLUMNS.map(key => row[key]));
        });
        return '\uFEFF' + rows.map(row => row.map(csvEscape).join(',')).join('\r\n') + '\r\n';
    }
    async function setSemanticProfilesFromCsv(source) {
        const rows = csvParseRows(source);
        if (rows.length < 2) fail('CSV 至少需要表头和一行素材数据');
        if (rows[0].length !== SEMANTIC_CSV_COLUMNS.length ||
            rows[0].some((value, index) => value.trim() !== SEMANTIC_CSV_COLUMNS[index])) {
            fail('CSV 表头不匹配；请使用“导出表格 CSV”生成的模板');
        }
        const indexOf = Object.fromEntries(SEMANTIC_CSV_COLUMNS.map((key, index) => [key, index]));
        const errors = [], entries = [], seen = new Set();
        const list = value => String(value || '').trim() ? String(value).split('|').map(x => x.trim()).filter(Boolean) : [];
        const number = (row, key, fallback) => {
            const raw = row[indexOf[key]].trim();
            if (!raw) return fallback;
            const value = Number(raw);
            return Number.isFinite(value) ? value : NaN;
        };
        const boolean = (row, key, fallback) => {
            const raw = row[indexOf[key]].trim().toLowerCase();
            if (!raw) return fallback;
            if (raw === 'true') return true;
            if (raw === 'false') return false;
            return null;
        };
        for (let i = 1; i < rows.length; i++) {
            const row = rows[i];
            const line = i + 1;
            if (row.length !== SEMANTIC_CSV_COLUMNS.length) {
                errors.push('第 ' + line + ' 行：列数不正确');
                continue;
            }
            const value = key => row[indexOf[key]].trim();
            const kind = value('kind'), name = value('name'), status = value('status');
            if (!['image', 'mask', 'css'].includes(kind) || !name || name.length > 256) {
                errors.push('第 ' + line + ' 行：素材类型或显示名称无效');
                continue;
            }
            const semanticCells = ['purposes', 'semanticTags', 'contentTypes', 'audiences', 'visualTone', 'decorationDensity'];
            const hasSemanticContent = semanticCells.some(key => !!value(key));
            if (!status && !hasSemanticContent) continue; // 未编辑的未登记/无效行可留空，支持分批登记。
            if (status !== 'active' && status !== 'draft') {
                errors.push('第 ' + line + ' 行（' + kind + ' / ' + name + '）：状态必须填写 active 或 draft');
                continue;
            }
            const profile = {
                status,
                profileVersion: number(row, 'profileVersion', 1),
                purposes: list(value('purposes')),
                semanticTags: list(value('semanticTags')),
                contentTypes: list(value('contentTypes')),
                audiences: list(value('audiences')),
                visualTone: list(value('visualTone')),
                decorationDensity: value('decorationDensity'),
                readability: {
                    minFontSize: number(row, 'minFontSize', 12),
                    maxTextLength: number(row, 'maxTextLength', 120),
                    allowsMultiLine: boolean(row, 'allowsMultiLine', true),
                    minContrast: number(row, 'minContrast', 4.5),
                    backgroundModes: list(value('backgroundModes'))
                },
                compatibility: {
                    roles: list(value('roles')).length ? list(value('roles')) : ['headline', 'body', 'quote', 'keyword'],
                    blockedRoles: list(value('blockedRoles')),
                    allowedEffectFamilies: list(value('allowedEffectFamilies')),
                    blockedEffectFamilies: list(value('blockedEffectFamilies')),
                    renderers: list(value('renderers')).length ? list(value('renderers')) : ['editor'],
                    brandModes: list(value('brandModes')).length ? list(value('brandModes')) : ['balanced', 'strict']
                },
                geometry: {
                    minWidth: number(row, 'minWidth', 1), maxWidth: number(row, 'maxWidth', 360),
                    minHeight: number(row, 'minHeight', 1), maxHeight: number(row, 'maxHeight', 640),
                    maxAreaRatio: number(row, 'maxAreaRatio', 1),
                    allowsRotation: boolean(row, 'allowsRotation', true)
                },
                renderCost: number(row, 'renderCost', 1)
            };
            if (!profile.purposes.length || !profile.semanticTags.length || !profile.decorationDensity) {
                errors.push('第 ' + line + ' 行（' + kind + ' / ' + name + '）：必须填写用途、至少一个语义标签和装饰密度');
                continue;
            }
            if (profile.readability.allowsMultiLine === null || profile.geometry.allowsRotation === null) {
                errors.push('第 ' + line + ' 行（' + kind + ' / ' + name + '）：布尔字段只能填写 true 或 false');
                continue;
            }
            const normalized = w.BackdropSemantic && w.BackdropSemantic.normalizeStoredProfile(profile);
            if (!normalized) {
                errors.push('第 ' + line + ' 行（' + kind + ' / ' + name + '）：语义档案未通过规范校验');
                continue;
            }
            const key = kind + ':' + name.trim().toLocaleLowerCase();
            if (seen.has(key)) {
                errors.push('第 ' + line + ' 行（' + kind + ' / ' + name + '）：重复素材行');
                continue;
            }
            seen.add(key);
            const assetCreatedAt = value('assetCreatedAt') ? number(row, 'assetCreatedAt', NaN) : undefined;
            const assetVersion = value('assetVersion') ? number(row, 'assetVersion', NaN) : undefined;
            if ((assetCreatedAt !== undefined && (!Number.isSafeInteger(assetCreatedAt) || assetCreatedAt < 0)) ||
                (assetVersion !== undefined && (!Number.isSafeInteger(assetVersion) || assetVersion < 1))) {
                errors.push('第 ' + line + ' 行（' + kind + ' / ' + name + '）：素材身份辅助字段无效');
                continue;
            }
            entries.push(Object.assign({ kind, name, semanticProfile: normalized },
                assetCreatedAt === undefined ? {} : { createdAt: assetCreatedAt },
                assetVersion === undefined ? {} : { assetVersion: assetVersion }));
        }
        if (errors.length) fail('CSV 校验失败，未写入任何素材：\n' + errors.join('\n'));
        if (!entries.length) fail('CSV 中没有可导入的有效语义档案');
        return setSemanticProfiles(entries);
    }

    async function setSemanticProfiles(entries) {
        if (!Array.isArray(entries) || !entries.length || entries.length > 5000) {
            fail('批量语义清单必须包含 1 至 5000 款底衬');
        }
        if (!w.BackdropSemantic || typeof w.BackdropSemantic.normalizeStoredProfile !== 'function') {
            fail('底衬语义规范尚未就绪');
        }
        const catalogue = await getAllBackdropsMaster();
        const byKey = new Map();
        catalogue.forEach(item => {
            const key = item.kind + ':' + item.name.trim().toLocaleLowerCase();
            if (!byKey.has(key)) byKey.set(key, []);
            byKey.get(key).push(item);
        });
        const seen = new Set();
        const prepared = entries.map((entry, index) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
                Object.keys(entry).some(key => !['kind', 'name', 'semanticProfile', 'semanticState', 'createdAt', 'assetVersion'].includes(key))) {
                fail('第 ' + (index + 1) + ' 项格式无效；只允许 kind、name、semanticProfile');
            }
            if (entry.semanticState !== undefined && !['active', 'draft', 'unclassified', 'invalid'].includes(entry.semanticState)) {
                fail('第 ' + (index + 1) + ' 项 semanticState 无效');
            }
            const kind = typeof entry.kind === 'string' ? entry.kind : '';
            const name = typeof entry.name === 'string' ? entry.name.trim() : '';
            if (!['image', 'mask', 'css'].includes(kind) || !name || name.length > 256) {
                fail('第 ' + (index + 1) + ' 项必须提供有效的素材类型和名称');
            }
            const key = kind + ':' + name.toLocaleLowerCase();
            if (seen.has(key)) fail('批量语义清单存在重复项：' + kind + ' / ' + name);
            seen.add(key);
            const namedMatches = byKey.get(key) || [];
            if (entry.createdAt !== undefined && (!Number.isSafeInteger(Number(entry.createdAt)) || Number(entry.createdAt) < 0)) {
                fail('第 ' + (index + 1) + ' 项素材创建时间无效：' + name);
            }
            if (entry.assetVersion !== undefined && (!Number.isSafeInteger(Number(entry.assetVersion)) || Number(entry.assetVersion) < 1)) {
                fail('第 ' + (index + 1) + ' 项素材版本无效：' + name);
            }
            const matches = namedMatches.filter(item => {
                if (entry.createdAt !== undefined && Number(item.createdAt) !== Number(entry.createdAt)) return false;
                const version = item.kind === 'css' ? item.revision : item.version;
                if (entry.assetVersion !== undefined && (Number(version) || 1) !== Number(entry.assetVersion)) return false;
                return true;
            });
            if (matches.length !== 1) {
                fail(matches.length > 1
                    ? '第 ' + (index + 1) + ' 项存在同名素材；请补充素材创建时间和版本以唯一定位：' + kind + ' / ' + name
                    : '第 ' + (index + 1) + ' 项无法对应当前有效素材：' + kind + ' / ' + name);
            }
            const profile = w.BackdropSemantic.normalizeStoredProfile(entry.semanticProfile);
            if (!profile) fail('第 ' + (index + 1) + ' 项语义档案无效：' + name);
            return { id: matches[0].id, kind, name, profile, previousProfile: matches[0].semanticProfileRaw ? JSON.parse(JSON.stringify(matches[0].semanticProfileRaw)) :
                    (matches[0].semanticProfile ? JSON.parse(JSON.stringify(matches[0].semanticProfile)) : null) };
        });
        const updated = [];
        try {
            for (const item of prepared) {
                const saved = await setSemanticProfile(item.id, item.profile);
                updated.push({
                    id: item.id, kind: item.kind, name: item.name,
                    status: saved.status, previousProfile: item.previousProfile
                });
            }
        } catch (error) {
            const rollbackFailures = [];
            for (const item of updated.slice().reverse()) {
                try {
                    if (item.previousProfile) await restoreSemanticProfile(item.id, item.previousProfile);
                    else await clearSemanticProfile(item.id);
                } catch (rollbackError) {
                    rollbackFailures.push(item.kind + ' / ' + item.name + '：' +
                        (rollbackError && rollbackError.message ? rollbackError.message : String(rollbackError)));
                }
            }
            const reason = error && error.message ? error.message : String(error);
            const rollbackSummary = rollbackFailures.length
                ? '；回滚仍有失败：' + rollbackFailures.join('；')
                : '；已回滚本批次此前完成的写入';
            throw new Error('批量语义登记未完成：' + reason + rollbackSummary);
        }
        return {
            ok: true, total: prepared.length,
            updated: updated.map(item => ({ kind: item.kind, name: item.name, status: item.status })),
            failed: []
        };
    }

    function nextGeneration(layer) {
        const next = (APPLY_GENERATIONS.get(layer) || 0) + 1;
        APPLY_GENERATIONS.set(layer, next);
        return next;
    }
    async function applyBackdropToLayer(layer, id) {
        if (!layer || layer.type !== 'text') fail('底衬只能应用到文字图层');
        const generation = nextGeneration(layer);
        if (id === 'none') {
            if (APPLY_GENERATIONS.get(layer) !== generation) return false;
            delete layer.backdrop;
            return true;
        }
        const item = await getBackdropById(id);
        if (!item) fail('找不到这款自定义底衬，可能已被删除或 ID 无效');
        if (APPLY_GENERATIONS.get(layer) !== generation) return false;
        const previous = layer.backdrop && typeof layer.backdrop === 'object' ? layer.backdrop : {};
        const next = {};
        GENERIC_KEYS.forEach(key => { if (previous[key] !== undefined) next[key] = previous[key]; });
        if (next.opacity === undefined) next.opacity = 1;
        if (next.padding === undefined) next.padding = 12;
        if (next.rotate === undefined) next.rotate = 0;
        if (item.kind === 'css') {
            next.type = 'custom-css';
            next.customStyleId = item.sourceId;
        } else {
            next.type = 'custom';
            next.customId = item.sourceId;
            next.sizeMode = next.sizeMode || 'cover';
            next.isMask = item.kind === 'mask';
            if (item.kind === 'mask' && !next.color) next.color = '#FFFFFF';
        }
        if (APPLY_GENERATIONS.get(layer) !== generation) return false;
        layer.backdrop = next;
        return true;
    }

    async function applyBackdropToAttachedLayer(layer, id) {
        const currentState = w.state;
        if (!currentState || !Array.isArray(currentState.pages)) fail('项目页面数据不可用，未修改底衬');
        const activePageId = currentState.currentPageId;
        const page = currentState.pages.find(candidate => candidate && candidate.id === activePageId) ||
            currentState.pages[0] || null;
        if (!page || !Array.isArray(page.layers) || page.layers.indexOf(layer) < 0 ||
            !layer || layer.type !== 'text') fail('原文字图层已不存在或已不在当前页面，未修改底衬');
        const before = layer.backdrop && typeof layer.backdrop === 'object'
            ? JSON.stringify(layer.backdrop) : null;
        const draft = Object.assign({}, layer);
        if (layer.backdrop && typeof layer.backdrop === 'object') {
            draft.backdrop = Object.assign({}, layer.backdrop);
        } else {
            delete draft.backdrop;
        }
        const generation = nextGeneration(layer);
        const applied = await applyBackdropToLayer(draft, id);
        if (applied !== true || APPLY_GENERATIONS.get(layer) !== generation) return false;
        const activePageNow = currentState.pages.find(candidate =>
            candidate && candidate.id === currentState.currentPageId) || currentState.pages[0] || null;
        if (w.state !== currentState || currentState.currentPageId !== activePageId ||
            activePageNow !== page || !Array.isArray(currentState.pages) ||
            currentState.pages.indexOf(page) < 0 || !Array.isArray(page.layers) ||
            page.layers.indexOf(layer) < 0) return false;
        const current = layer.backdrop && typeof layer.backdrop === 'object'
            ? JSON.stringify(layer.backdrop) : null;
        if (current !== before) return false;
        if (draft.backdrop && typeof draft.backdrop === 'object') {
            layer.backdrop = draft.backdrop;
        } else {
            delete layer.backdrop;
        }
        return true;
    }

    // 口径③：只读判断本地备份恢复保护态，不修改备份中心内核。
    // 仅在恢复未完成（applying / rollback-required）时拒绝删除，避免破坏一致性。
    function isBackdropRestoreProtected() {
        var raw;
        try { raw = w.localStorage && w.localStorage.getItem('douyin_local_backup_center_pending_restore_v1'); }
        catch (e) { return true; }
        if (raw === null || raw === undefined) return false;
        var journal;
        try { journal = JSON.parse(raw); } catch (e) { return true; }
        if (!journal || typeof journal !== 'object') return true;
        return ['backdrops', 'style_packs'].indexOf(journal.category) >= 0 &&
            ['applying', 'rollback-required'].indexOf(journal.phase) >= 0;
    }

    function clearBackdropRefsInPages(pages, kind, sourceId) {
        var changed = false;
        (pages || []).forEach(function (page) {
            ((page && page.layers) || []).forEach(function (layer) {
                if (!layer || !layer.backdrop || typeof layer.backdrop !== 'object') return;
                var bd = layer.backdrop;
                var match = kind === 'image'
                    ? (bd.type === 'custom' && String(bd.customId) === String(sourceId))
                    : (bd.type === 'custom-css' && String(bd.customStyleId) === String(sourceId));
                if (match) { delete layer.backdrop; changed = true; }
            });
        });
        return changed;
    }

    // 永久删除编排：一次确认 → 清理当前与全部历史项目引用（恢复无底衬状态，保留文字及其他属性）
    // → 物理删除底衬记录 → 清理关联资产与索引/CSS 规则。删除后其他模块也无法再调用该素材。
    async function purgeBackdrop(canonicalId, options) {
        options = options || {};
        if (isBackdropRestoreProtected()) {
            return { ok: false, code: 'RESTORE_PROTECTED', reason: '本地备份恢复尚未完成，已拒绝永久删除。请先打开本地备份中心恢复保护版本。' };
        }
        var parsed = parseId(canonicalId);
        if (!parsed) return { ok: false, code: 'INVALID_ID', reason: '底衬身份无效，无法永久删除' };
        var kind = parsed.kind;
        var sourceId = parsed.sourceId;
        var item = await getBackdropById(canonicalId, { includeHidden: true });
        var name = item && item.name ? item.name : '此底衬';
        var confirmFn = typeof options.confirm === 'function' ? options.confirm : w.confirm;
        var message = '确定永久删除底衬「' + name + '」吗？\n' +
            '· 将物理删除该素材及其关联资产，不设回收站，不可恢复；\n' +
            '· 会同步移除当前项目及所有历史项目中对该底衬的引用，恢复为无底衬状态（文字、字体、颜色、位置与其他属性全部保留）；\n' +
            '· 删除后其他项目模块也无法再调用该素材。';
        if (typeof confirmFn === 'function' && !confirmFn(message)) {
            return { ok: false, code: 'CANCELLED', reason: '已取消删除' };
        }
        // 与手动保存、自动保存、关闭页面保存共用同一 FIFO 写入锁。
        // 锁内先重新确认素材仍存在，再清理全部项目引用并执行物理删除。
        if (!w.ProjectDB || typeof w.ProjectDB.getAll !== 'function' ||
            typeof w.ProjectDB.putUnlocked !== 'function' ||
            typeof w.ProjectDB.withWriteLock !== 'function') {
            return { ok: false, code: 'PROJECT_WRITE_LOCK_UNAVAILABLE',
                reason: '项目写入协调机制不可用，已停止永久删除以保护项目数据。' };
        }
        return w.ProjectDB.withWriteLock(async function () {
        item = await getBackdropById(canonicalId, { includeHidden: true });
        if (!item) return { ok: false, code: 'BACKDROP_NOT_FOUND', reason: '底衬已不存在，未执行重复删除。' };
        name = item.name || name;
        var currentRefsCleared = 0;
        var cur = w.state;
        if (cur && Array.isArray(cur.pages)) {
            var currentChanged = clearBackdropRefsInPages(cur.pages, kind, sourceId);
            // undo/redo 共用 history.stack；历史快照也属于可恢复项目状态，必须同步清理。
            if (cur.history && Array.isArray(cur.history.stack)) {
                cur.history.stack.forEach(function (snapshot) {
                    if (snapshot && Array.isArray(snapshot.pages) &&
                        clearBackdropRefsInPages(snapshot.pages, kind, sourceId)) currentChanged = true;
                });
            }
            if (currentChanged) {
                currentRefsCleared = 1;
                if (typeof cur.saveState === 'function') cur.saveState();
            }
        }
        var historicalProjectsCleaned = 0;
        try {
            var projects = await w.ProjectDB.getAll();
            if (!Array.isArray(projects)) throw new Error('项目数据库返回了无效项目列表');
            for (var i = 0; i < projects.length; i++) {
                var project = projects[i];
                if (!project || !project.data || !Array.isArray(project.data.pages)) continue;
                var projectChanged = clearBackdropRefsInPages(project.data.pages, kind, sourceId);
                // 某些持久化项目版本会携带历史栈；一并清理，避免重新载入后 undo 恢复已删除底衬。
                var projectHistory = project.data.history;
                if (projectHistory && Array.isArray(projectHistory.stack)) {
                    projectHistory.stack.forEach(function (snapshot) {
                        if (snapshot && Array.isArray(snapshot.pages) &&
                            clearBackdropRefsInPages(snapshot.pages, kind, sourceId)) projectChanged = true;
                    });
                }
                if (projectChanged) {
                    await w.ProjectDB.putUnlocked(project);
                    historicalProjectsCleaned++;
                }
            }
        } catch (e) {
            return { ok: false, code: 'PROJECT_REF_CLEAN_FAILED', reason: '清理历史项目引用失败，已停止物理删除以保护数据：' + (e && e.message ? e.message : String(e)) };
        }
        if (kind === 'image') {
            if (!w.BackdropDB || typeof w.BackdropDB.purgeBackdrop !== 'function') fail('图片底衬物理删除接口尚未就绪');
            await w.BackdropDB.purgeBackdrop(sourceId);
        } else {
            if (!w.CustomBackdropStyleDB || typeof w.CustomBackdropStyleDB.purge !== 'function') fail('CSS 底衬物理删除接口尚未就绪');
            await w.CustomBackdropStyleDB.purge(sourceId);
        }
        var assetId = null;
        if (kind === 'image') {
            try {
                var map = JSON.parse((w.localStorage && w.localStorage.getItem('douyin_backdrop_asset_map')) || '{}');
                assetId = map[String(sourceId)] || null;
                if (assetId) {
                    delete map[String(sourceId)];
                    w.localStorage.setItem('douyin_backdrop_asset_map', JSON.stringify(map));
                    if (w.AssetRegistry && typeof w.AssetRegistry.purgeBackdropAsset === 'function') {
                        await w.AssetRegistry.purgeBackdropAsset(assetId);
                    }
                }
            } catch (e) { /* 资产映射清理失败不阻断底衬记录已物理删除的结果 */ }
        } else if (w.CustomBackdropWorkshop && typeof w.CustomBackdropWorkshop.purgeLocal === 'function') {
            w.CustomBackdropWorkshop.purgeLocal(sourceId);
        }
        return { ok: true, id: canonicalId, kind: kind, sourceId: sourceId, name: name, assetId: assetId,
            currentRefsCleared: currentRefsCleared, historicalProjectsCleaned: historicalProjectsCleaned };
        });
    }

    w.BackdropLibrary = { getAllBackdropsMaster, getBackdropById, getSemanticCoverage, getCatalogueDiagnostics, getSemanticManifest, getSemanticCsv, setSemanticProfilesFromCsv, setSemanticProfile, clearSemanticProfile, restoreSemanticProfile, setSemanticProfiles, applyBackdropToLayer, applyBackdropToAttachedLayer, isBackdropRestoreProtected, purgeBackdrop };
})(window);
