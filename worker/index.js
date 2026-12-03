// Simony 1.0 Cloudflare Worker — Unified Security Gateway, Auth, Cycles, CompTests, Sync & R2 Files
import { sbFetch, writeSysLog } from './supabase.js';
import {
  verifyCsrf, requireCtx, handleLogin, handleUsersAdmin,
  jsonRes, readJson, validateNewPassword, buildAuthCookies, buildClearCookies,
  checkRateLimit, clientIp, loadAllRegions, canManageRegion, expandRegionSubtree,
  invalidateUserScopeCache, invalidateAllRegionsCache,
} from './auth.js';

let _surveyQuestionsCache = { data: null, exp: 0 };
import { handleQuery, handleRpc } from './gateway.js';
import { listCycles, createCycle, updateCycle, closeCycle, assignUnassignedRecords, getCycleArchiveManifest } from './cycles.js';
import { handleClientTemplate, handleClientSyncPreview, handleClientSyncApply } from './clientSync.js';
import { handleCompTestUpload, handleCompTestFile, handleCompTestDelete, handleCompTestCandidates, handleCompTestLink } from './compTests.js';
import { handleArchiveList, handleArchiveFileUrl, handleArchiveUpload, handleArchivePatch, handleArchiveDelete } from './archive.js';

const MAX_REPORT_BYTES = 15 * 1024 * 1024;
const MAX_BOARD_BYTES = 3 * 1024 * 1024;
const ALLOWED_REPORT_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'pdf', 'hwp', 'hwpx', 'doc', 'docx', 'xls', 'xlsx', 'txt']);
const ALLOWED_BOARD_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'pdf', 'hwp', 'hwpx', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'zip', 'html', 'htm']);

function isSafeKey(p) {
  const s = String(p || '');
  return !!s && s.length <= 256 && !s.includes('..') && !s.startsWith('/') && !/[\x00-\x1f]/.test(s);
}

async function sha256Hex(buf) {
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualHex(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function mintSignedFileUrl(request, env, key, ttlSec = 3600, downloadName = null, forceAttachment = false) {
  if (!env.FILE_SIGNING_SECRET) throw new Error('FILE_SIGNING_SECRET이 설정되지 않았습니다.');
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = forceAttachment
    ? `${key}:${exp}:${downloadName || ''}:att`
    : (downloadName ? `${key}:${exp}:${downloadName}` : `${key}:${exp}`);
  const sig = await hmacHex(env.FILE_SIGNING_SECRET, payload);
  const origin = new URL(request.url).origin;
  let url = `${origin}/api/files/raw?key=${encodeURIComponent(key)}&exp=${exp}&sig=${sig}`;
  if (downloadName) url += `&name=${encodeURIComponent(downloadName)}`;
  if (forceAttachment) url += `&att=1`;
  return url;
}

async function resolveR2OrLegacySigned(request, env, expectedBucketType, legacyBucket, path, ttlSec = 300, name = null) {
  // Always verify bucket_type in file_objects so board/report endpoints cannot sign comp_tests or other buckets!
  const fo = await sbFetch(
    env,
    `/rest/v1/file_objects?bucket_type=eq.${encodeURIComponent(expectedBucketType)}&or=(r2_key.eq.${encodeURIComponent(path)},and(legacy_bucket.eq.${encodeURIComponent(legacyBucket)},legacy_path.eq.${encodeURIComponent(path)}))&select=r2_key&limit=1`,
    { useServiceRole: true }
  );
  if (Array.isArray(fo.data) && fo.data[0]?.r2_key) {
    return await mintSignedFileUrl(request, env, fo.data[0].r2_key, ttlSec, name);
  }
  // Fallback ONLY for legacy unmigrated Supabase Storage paths (never direct c/ keys of another bucket)
  if (path.startsWith('c/') || path.startsWith('legacy/')) return null;
  const sr = await sbFetch(env, `/storage/v1/object/sign/${legacyBucket}/${path}`, {
    method: 'POST', useServiceRole: true, body: { expiresIn: ttlSec },
  });
  if (sr.ok && sr.data?.signedURL) {
    const base = String(env.SUPABASE_URL).replace(/\/+$/, '');
    return sr.data.signedURL.startsWith('http') ? sr.data.signedURL : `${base}/storage/v1${sr.data.signedURL}`;
  }
  return null;
}

function boardVisibleRegionsForCtx(ctx) {
  if (ctx.isSuperAdmin) return new Set(ctx.allRegions.map(r => r.id));
  const vis = new Set(ctx.regionIds);
  // Counselors/managers also see parent HQ notices above their direct region
  for (const rid of ctx.regionIds) {
    let cur = ctx.allRegions.find(r => r.id === rid);
    while (cur && cur.parent_id) {
      vis.add(cur.parent_id);
      cur = ctx.allRegions.find(r => r.id === cur.parent_id);
    }
  }
  return vis;
}

export default {
  async fetch(request, env, executionCtx) {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    if (!pathname.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not Found', { status: 404 });
    }

    if (!verifyCsrf(request)) {
      return jsonRes({ error: '허용되지 않은 요청 출처(CSRF)입니다.' }, 403);
    }

    try {
      // ── Health ──
      if (pathname === '/api/health' && method === 'GET') {
        const dbRes = await sbFetch(env, '/rest/v1/regions?select=id&limit=1', { useServiceRole: true });
        return jsonRes({
          ok: dbRes.ok,
          service: 'simony-cf-worker',
          r2: !!env.R2,
          gemini: !!env.GEMINI_API_KEY,
          gemini_model: env.GEMINI_MODEL || 'gemini-3.6-flash',
          time: new Date().toISOString(),
        });
      }

      // ── Public Endpoints (unauthenticated QR simple test & survey) ──
      if (pathname === '/api/public/regions' && method === 'GET') {
        const all = await loadAllRegions(env);
        return jsonRes({ regions: all });
      }
      if (pathname === '/api/public/departments' && method === 'GET') {
        const rid = url.searchParams.get('region_id');
        if (!rid) return jsonRes({ departments: [] });
        const r = await sbFetch(env, '/rest/v1/rpc/public_departments', {
          method: 'POST', useServiceRole: true, body: { p_region_id: rid },
        });
        return jsonRes({ departments: Array.isArray(r.data) ? r.data : [] });
      }
      if (pathname === '/api/public/survey-questions' && method === 'GET') {
        if (_surveyQuestionsCache.data && _surveyQuestionsCache.exp > Date.now()) {
          return jsonRes({ questions: _surveyQuestionsCache.data });
        }
        const r = await sbFetch(env, '/rest/v1/survey_questions?is_active=is.true&select=*&order=sort_order,no', { useServiceRole: true });
        const questions = Array.isArray(r.data) ? r.data : [];
        _surveyQuestionsCache = { data: questions, exp: Date.now() + 60 * 1000 };
        return jsonRes({ questions });
      }
      if (pathname === '/api/public/simple-tests' && method === 'POST') {
        const ip = clientIp(request);
        const okRate = await checkRateLimit(env, `sm_pub_st:${ip}`, 20, 600);
        if (!okRate) return jsonRes({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);

        const b = await readJson(request);
        const rpc = await sbFetch(env, '/rest/v1/rpc/submit_public_simple_test', {
          method: 'POST', useServiceRole: true,
          body: {
            p_region_id: b.region_id || null,
            p_name: String(b.name || '').trim(),
            p_birth: String(b.birth || '').trim(),
            p_ptsd_score: Number(b.ptsd_score ?? 0),
            p_dep_score: Number(b.dep_score ?? 0),
            p_suicide_risk: Number(b.suicide_risk ?? 0),
            p_answers: b.answers && typeof b.answers === 'object' ? b.answers : {},
          },
        });
        if (!rpc.ok) return jsonRes({ error: rpc.data?.message || '간이검사 저장 실패' }, 400);
        return jsonRes(rpc.data || { ok: true }, 201);
      }
      if (pathname === '/api/public/survey-responses' && method === 'POST') {
        const ip = clientIp(request);
        const okRate = await checkRateLimit(env, `sm_pub_sv:${ip}`, 30, 600);
        if (!okRate) return jsonRes({ error: '응답이 일시적으로 많습니다. 잠시 후 다시 시도해 주세요.' }, 429);

        const b = await readJson(request);
        const ins = await sbFetch(env, '/rest/v1/survey_responses', {
          method: 'POST', useServiceRole: true,
          body: {
            region_id: b.region_id || null,
            gender: b.gender || null,
            age_band: b.age_band || null,
            rank: b.rank || null,
            job: b.job || null,
            exp_band: b.exp_band || null,
            office: b.office || null,
            services: Array.isArray(b.services) ? b.services : [],
            scores: b.scores && typeof b.scores === 'object' ? b.scores : {},
            comment: b.comment || null,
            answers: b.answers && typeof b.answers === 'object' ? b.answers : {},
          },
        });
        if (!ins.ok) return jsonRes({ error: ins.data?.message || '설문 저장 실패' }, 400);
        return jsonRes({ ok: true }, 201);
      }

      // ── Auth Routes ──
      if (pathname === '/api/auth/login' && method === 'POST') {
        return await handleLogin(request, env, executionCtx);
      }
      if (pathname === '/api/auth/me' && method === 'GET') {
        const { ctx, res } = await requireCtx(request, env, { allowMustChange: true, fresh: true });
        if (res) return res;
        let cycles = [];
        if (!ctx.user.must_change_password) {
          const cRes = await sbFetch(env, '/rest/v1/program_cycles?select=*&order=start_date.desc,created_at.desc', { useServiceRole: true });
          const allCyc = Array.isArray(cRes.data) ? cRes.data : [];
          cycles = ctx.isSuperAdmin ? allCyc : allCyc.filter(c => !c.region_id || ctx.regionSet.has(c.region_id));
        }
        return jsonRes({
          user: {
            id: ctx.user.id,
            username: ctx.user.username,
            login_email: ctx.user.login_email,
            name: ctx.user.name,
            role: ctx.user.role,
            email: ctx.user.email,
            notify_email: ctx.user.notify_email,
            must_change_password: !!ctx.user.must_change_password,
            password_changed_at: ctx.user.password_changed_at,
          },
          region_ids: ctx.regionIds,
          direct_region_ids: ctx.directRegionIds,
          cycles,
        }, 200, ctx.setCookies);
      }
      if (pathname === '/api/auth/change-password' && method === 'POST') {
        const { ctx, res } = await requireCtx(request, env, { allowMustChange: true, fresh: true });
        if (res) return res;
        const okRate = await checkRateLimit(env, `sm_chpw:${ctx.user.id}`, 10, 600);
        if (!okRate) return jsonRes({ error: '비밀번호 변경 시도가 너무 많습니다. 10분 후 다시 시도해 주세요.' }, 429);
        const body = await readJson(request);
        const currentPw = String(body.current_password || '');
        const pwCheck = validateNewPassword(body.new_password);
        if (!pwCheck.ok) return jsonRes({ error: pwCheck.msg }, 400);
        if (currentPw === pwCheck.password) return jsonRes({ error: '기존 비밀번호와 다른 새 비밀번호를 입력해 주세요.' }, 400);

        const verRes = await sbFetch(env, '/auth/v1/token?grant_type=password', {
          method: 'POST', body: { email: ctx.user.login_email, password: currentPw },
        });
        if (!verRes.ok) return jsonRes({ error: '현재 비밀번호가 일치하지 않습니다.' }, 400);

        const upd = await sbFetch(env, `/auth/v1/admin/users/${encodeURIComponent(ctx.authUser.id)}`, {
          method: 'PUT', useServiceRole: true, body: { password: pwCheck.password },
        });
        if (!upd.ok) return jsonRes({ error: upd.data?.message || '비밀번호 변경 실패' }, 400);

        await sbFetch(env, `/rest/v1/users?id=eq.${encodeURIComponent(ctx.user.id)}`, {
          method: 'PATCH', useServiceRole: true,
          body: { must_change_password: false, temp_password_expires_at: null, password_changed_at: new Date().toISOString() },
        });
        const fresh = await sbFetch(env, '/auth/v1/token?grant_type=password', {
          method: 'POST', body: { email: ctx.user.login_email, password: pwCheck.password },
        });
        invalidateUserScopeCache(ctx.user.id);
        executionCtx.waitUntil(writeSysLog(env, { actor: ctx.user.name, action: '비밀번호 변경', target: ctx.user.username }));
        const cookies = fresh.ok && fresh.data?.access_token
          ? buildAuthCookies(request, fresh.data.access_token, fresh.data.refresh_token)
          : ctx.setCookies;
        return jsonRes({ ok: true }, 200, cookies);
      }
      if (pathname === '/api/auth/logout' && method === 'POST') {
        const ctx = await requireCtx(request, env, { allowMustChange: true }).catch(() => null);
        if (ctx?.ctx?.user?.id) invalidateUserScopeCache(ctx.ctx.user.id);
        if (ctx?.ctx?.accessToken) {
          executionCtx.waitUntil(sbFetch(env, '/auth/v1/logout', { method: 'POST', token: ctx.ctx.accessToken }).catch(() => {}));
        }
        return jsonRes({ ok: true }, 200, buildClearCookies(request));
      }

      // ── Users Admin ──
      if (pathname.startsWith('/api/users')) {
        const uRes = await handleUsersAdmin(request, env, executionCtx, pathname, method);
        if (uRes) return uRes;
      }

      // ── DB & RPC Gateway ──
      if (pathname === '/api/db/query' && method === 'POST') {
        const initial = await requireCtx(request, env);
        if (initial.res) return initial.res;
        const body = await readJson(request);
        let ctx = initial.ctx;
        if (body?.table === 'audit_logs') {
          const refreshed = await requireCtx(request, env, { fresh: true });
          if (refreshed.res) return refreshed.res;
          ctx = refreshed.ctx;
        }
        const result = await handleQuery(ctx, body, env);
        if (body?.table === 'regions' && body?.action && body.action !== 'select') {
          invalidateAllRegionsCache();
        }
        if (body?.table === 'survey_questions' && body?.action && body.action !== 'select') {
          _surveyQuestionsCache = { data: null, exp: 0 };
        }
        return jsonRes(result, 200, ctx.setCookies);
      }
      const rpcMatch = pathname.match(/^\/api\/rpc\/([a-z_][a-z0-9_]*)$/);
      if (rpcMatch && method === 'POST') {
        const { ctx, res } = await requireCtx(request, env);
        if (res) return res;
        const args = await readJson(request);
        const result = await handleRpc(ctx, rpcMatch[1], args, env);
        return jsonRes(result, 200, ctx.setCookies);
      }

      // ── Program Cycles ──
      if (pathname === '/api/cycles' && method === 'GET') {
        const { ctx, res } = await requireCtx(request, env);
        if (res) return res;
        return jsonRes(await listCycles(ctx, env), 200, ctx.setCookies);
      }
      if (pathname === '/api/cycles' && method === 'POST') {
        const { ctx, res } = await requireCtx(request, env, { minRole: 'manager', fresh: true });
        if (res) return res;
        return jsonRes(await createCycle(ctx, await readJson(request), env), 201, ctx.setCookies);
      }
      const cycMatch = pathname.match(/^\/api\/cycles\/([0-9a-f-]{36})(?:\/(close|assign-unassigned|archive-manifest))?$/i);
      if (cycMatch) {
        const [, cycId, sub] = cycMatch;
        const isWrite = method === 'PATCH' || sub === 'close' || sub === 'assign-unassigned';
        const { ctx, res } = await requireCtx(request, env, { fresh: isWrite });
        if (res) return res;
        if (!sub && method === 'PATCH') return jsonRes(await updateCycle(ctx, cycId, await readJson(request), env), 200, ctx.setCookies);
        if (sub === 'close' && method === 'POST') return jsonRes(await closeCycle(ctx, cycId, env), 200, ctx.setCookies);
        if (sub === 'assign-unassigned' && method === 'POST') return jsonRes(await assignUnassignedRecords(ctx, cycId, env), 200, ctx.setCookies);
        if (sub === 'archive-manifest' && method === 'GET') return jsonRes(await getCycleArchiveManifest(ctx, cycId, env), 200, ctx.setCookies);
      }

      // ── Client Excel Template & Incremental Roster Sync ──
      if (pathname === '/api/clients/template' && method === 'GET') {
        const { ctx, res } = await requireCtx(request, env, { minRole: 'manager' });
        if (res) return res;
        return await handleClientTemplate(ctx, url.searchParams.get('region_id'), env);
      }
      if (pathname === '/api/clients/sync/preview' && method === 'POST') {
        const { ctx, res } = await requireCtx(request, env, { minRole: 'manager' });
        if (res) return res;
        return jsonRes(await handleClientSyncPreview(ctx, await request.formData(), env), 200, ctx.setCookies);
      }
      if (pathname === '/api/clients/sync/apply' && method === 'POST') {
        const { ctx, res } = await requireCtx(request, env, { minRole: 'manager' });
        if (res) return res;
        return jsonRes(await handleClientSyncApply(ctx, await request.formData(), env), 200, ctx.setCookies);
      }

      // ── Comprehensive Tests (comp_tests PDF + Gemini + Match) ──
      if (pathname === '/api/comp-tests/upload' && method === 'POST') {
        const { ctx, res } = await requireCtx(request, env, { minRole: 'manager' });
        if (res) return res;
        const okRate = await checkRateLimit(env, `sm_comp_up:${ctx.user.id}`, 120, 600);
        if (!okRate) return jsonRes({ error: '업로드 빈도가 너무 높습니다. 잠시 후 다시 시도해 주세요.' }, 429);
        return jsonRes(await handleCompTestUpload(ctx, await request.formData(), env), 200, ctx.setCookies);
      }
      const compMatch = pathname.match(/^\/api\/comp-tests\/([0-9a-f-]{36})(?:\/(file|candidates|link))?$/i);
      if (compMatch) {
        const [, testId, sub] = compMatch;
        const isReadPdf = sub === 'file' && method === 'GET';
        const { ctx, res } = await requireCtx(request, env, { minRole: isReadPdf ? 'counselor' : 'manager' });
        if (res) return res;
        const signFn = (k, ttl, nm) => mintSignedFileUrl(request, env, k, ttl, nm);
        if (sub === 'file' && method === 'GET') return jsonRes(await handleCompTestFile(ctx, testId, env, signFn, executionCtx), 200, ctx.setCookies);
        if (sub === 'candidates' && method === 'GET') return jsonRes(await handleCompTestCandidates(ctx, testId, env), 200, ctx.setCookies);
        if (sub === 'link' && method === 'POST') {
          const b = await readJson(request);
          return jsonRes(await handleCompTestLink(ctx, testId, b.client_id, env), 200, ctx.setCookies);
        }
        if (!sub && method === 'DELETE') return jsonRes(await handleCompTestDelete(ctx, testId, env), 200, ctx.setCookies);
      }

      // ── Simple Test Delete ──
      const stMatch = pathname.match(/^\/api\/simple-tests\/([0-9a-f-]{36})$/i);
      if (stMatch && method === 'DELETE') {
        const { ctx, res } = await requireCtx(request, env, { minRole: 'manager' });
        if (res) return res;
        const tid = stMatch[1];
        const tr = await sbFetch(env, `/rest/v1/simple_tests?id=eq.${encodeURIComponent(tid)}&select=*&limit=1`, { useServiceRole: true });
        const t = Array.isArray(tr.data) ? tr.data[0] : null;
        if (!t) return jsonRes({ error: '그런 검사 기록이 없습니다.' }, 404);
        const chk = canManageRegion(ctx, t.region_id);
        if (!chk.ok) return jsonRes({ error: chk.msg }, chk.status);
        const del = await sbFetch(env, `/rest/v1/simple_tests?id=eq.${encodeURIComponent(tid)}`, { method: 'DELETE', useServiceRole: true });
        if (!del.ok) return jsonRes({ error: del.data?.message || '간이검사 삭제 실패' }, 400);
        await writeSysLog(env, {
          actor: ctx.user.name, action: '간이검사 삭제', target: t.client_name,
          detail: `${t.birth_date || ''} · PTSD ${t.ptsd_score ?? '-'} / 우울 ${t.dep_score ?? '-'} / 자살 ${t.suicide_risk ?? '-'}`,
        });
        return jsonRes({ ok: true }, 200, ctx.setCookies);
      }

      // ── Report Attachments (R2 + IDOR check + Legacy compatibility) ──
      if (pathname === '/api/files/upload' && method === 'POST') {
        const { ctx, res } = await requireCtx(request, env);
        if (res) return res;
        if (!env.R2) return jsonRes({ error: 'R2 스토리지 바인딩이 없습니다.' }, 500);
        const fd = await request.formData();
        const files = fd.getAll('files').filter(f => f && typeof f.arrayBuffer === 'function').slice(0, 20);
        if (!files.length) return jsonRes({ error: '올린 파일이 없습니다.' }, 400);

        const kind = String(fd.get('kind') || 'etc').replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || 'etc';
        const rawCycle = String(fd.get('cycle_id') || '').trim();
        const cycleId = /^[0-9a-f-]{36}$/i.test(rawCycle) ? rawCycle : null;
        const rawRegion = String(fd.get('region_id') || '').trim();
        const regionId = /^[0-9a-f-]{36}$/i.test(rawRegion) ? rawRegion : (ctx.directRegionIds[0] || null);
        if (regionId && !ctx.isSuperAdmin && !ctx.regionSet.has(regionId)) {
          return jsonRes({ error: '담당 권역 밖의 파일 업로드는 허용되지 않습니다.' }, 403);
        }
        const yyyymm = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 7).replace('-', '');
        const out = [];

        for (const f of files) {
          const orig = String(f.name || 'file.jpg').normalize('NFC');
          const ab = await f.arrayBuffer();
          if (ab.byteLength > MAX_REPORT_BYTES) {
            return jsonRes({ error: `파일 크기 제한(15MB) 초과: ${orig}` }, 400);
          }
          const ext = (orig.match(/\.([a-z0-9]+)$/i)?.[1] || 'webp').toLowerCase().slice(0, 8);
          if (!ALLOWED_REPORT_EXTS.has(ext)) {
            return jsonRes({ error: `허용되지 않는 보고서 파일 확장자: .${ext}` }, 400);
          }
          const mime = f.type || (ext === 'webp' ? 'image/webp' : ext === 'pdf' ? 'application/pdf' : 'image/jpeg');
          const r2Key = `c/${cycleId || 'unassigned'}/report/${yyyymm}/${kind}_${crypto.randomUUID()}.${ext}`;
          const sha256 = await sha256Hex(ab);
          await env.R2.put(r2Key, ab, {
            httpMetadata: { contentType: mime },
            customMetadata: { sha256, originalName: encodeURIComponent(orig) },
          });
          await Promise.all([
            sbFetch(env, '/rest/v1/report_file_uploads', {
              method: 'POST', useServiceRole: true, headers: { Prefer: 'resolution=merge-duplicates' },
              body: { path: r2Key, owner_id: ctx.user.id },
            }),
            sbFetch(env, '/rest/v1/file_objects', {
              method: 'POST', useServiceRole: true,
              body: {
                cycle_id: cycleId, region_id: regionId, owner_id: ctx.user.id,
                bucket_type: 'report', r2_key: r2Key, original_name: orig, mime_type: mime,
                bytes: ab.byteLength, sha256,
              },
            }),
          ]);
          const signedUrl = await mintSignedFileUrl(request, env, r2Key, 300);
          out.push({ path: r2Key, name: orig, size: ab.byteLength, url: signedUrl });
        }
        await writeSysLog(env, { actor: ctx.user.name, action: '사진·서명부 올림', target: kind, detail: `${out.length}개 (R2)` });
        return jsonRes({ files: out }, 200, ctx.setCookies);
      }

      if (pathname === '/api/files/urls' && method === 'POST') {
        const { ctx, res } = await requireCtx(request, env);
        if (res) return res;
        const body = await readJson(request);
        const rawPaths = Array.isArray(body.paths) ? body.paths.slice(0, 60) : [];
        const safePaths = [...new Set(rawPaths.filter(isSafeKey))];
        if (!safePaths.length) return jsonRes({ urls: {} }, 200, ctx.setCookies);

        const authRpc = await sbFetch(env, '/rest/v1/rpc/check_report_file_access', {
          method: 'POST', useServiceRole: true,
          body: { p_user_id: ctx.user.id, p_role: ctx.user.role, p_paths: safePaths, p_mode: 'read' },
        });
        if (!authRpc.ok) return jsonRes({ error: '권한 확인 실패' }, 500);
        const allowed = (Array.isArray(authRpc.data) ? authRpc.data : []).map(r => r.path).filter(Boolean);

        const urls = {};
        await Promise.all(allowed.map(async p => {
          const u = await resolveR2OrLegacySigned(request, env, 'report', 'report-files', p, 300);
          if (u) urls[p] = u;
        }));
        return jsonRes({ urls }, 200, ctx.setCookies);
      }

      if (pathname === '/api/files/delete' && method === 'POST') {
        const { ctx, res } = await requireCtx(request, env);
        if (res) return res;
        const body = await readJson(request);
        const path = String(body.path || '');
        if (!isSafeKey(path)) return jsonRes({ error: '유효한 파일 경로를 지정해 주세요.' }, 400);

        const authRpc = await sbFetch(env, '/rest/v1/rpc/check_report_file_access', {
          method: 'POST', useServiceRole: true,
          body: { p_user_id: ctx.user.id, p_role: ctx.user.role, p_paths: [path], p_mode: 'delete' },
        });
        if (!authRpc.ok) return jsonRes({ error: '권한 확인 실패' }, 500);
        if (!(Array.isArray(authRpc.data) ? authRpc.data : []).some(r => r.path === path)) {
          return jsonRes({ error: '이 파일을 삭제할 권한이 없습니다.' }, 403);
        }

        if (env.R2) {
          const fo = await sbFetch(
            env,
            `/rest/v1/file_objects?or=(r2_key.eq.${encodeURIComponent(path)},and(legacy_bucket.eq.report-files,legacy_path.eq.${encodeURIComponent(path)}))&select=r2_key&limit=1`,
            { useServiceRole: true }
          );
          const r2Key = (Array.isArray(fo.data) && fo.data[0]?.r2_key) || path;
          await env.R2.delete(r2Key).catch(() => {});
          await sbFetch(env, `/rest/v1/file_objects?r2_key=eq.${encodeURIComponent(r2Key)}`, { method: 'DELETE', useServiceRole: true }).catch(() => {});
        }
        await sbFetch(env, `/rest/v1/report_file_uploads?path=eq.${encodeURIComponent(path)}`, { method: 'DELETE', useServiceRole: true });
        await writeSysLog(env, { actor: ctx.user.name, action: '사진·서명부 삭제', target: path, detail: ctx.user.role });
        return jsonRes({ ok: true }, 200, ctx.setCookies);
      }

      // ── Board Attachments (R2 + Region Check + Legacy compatibility) ──
      if (pathname === '/api/board/upload' && method === 'POST') {
        const { ctx, res } = await requireCtx(request, env);
        if (res) return res;
        if (!env.R2) return jsonRes({ error: 'R2 스토리지 바인딩이 없습니다.' }, 500);
        const fd = await request.formData();
        const files = fd.getAll('files').filter(f => f && typeof f.arrayBuffer === 'function').slice(0, 10);
        if (!files.length) return jsonRes({ error: '올린 파일이 없습니다.' }, 400);

        const yyyymm = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 7).replace('-', '');
        const out = [];
        for (const f of files) {
          const orig = String(f.name || 'attachment').normalize('NFC');
          const ab = await f.arrayBuffer();
          if (ab.byteLength > MAX_BOARD_BYTES) return jsonRes({ error: `게시판 파일 3MB 제한 초과: ${orig}` }, 400);
          const ext = (orig.match(/\.([a-z0-9]+)$/i)?.[1] || 'bin').toLowerCase().slice(0, 8);
          if (!ALLOWED_BOARD_EXTS.has(ext)) return jsonRes({ error: `허용되지 않는 게시판 파일 확장자: .${ext}` }, 400);
          const mime = f.type || 'application/octet-stream';
          const r2Key = `c/board/${yyyymm}/${crypto.randomUUID()}.${ext}`;
          const sha256 = await sha256Hex(ab);
          await env.R2.put(r2Key, ab, {
            httpMetadata: { contentType: mime },
            customMetadata: { sha256, originalName: encodeURIComponent(orig) },
          });
          await sbFetch(env, '/rest/v1/file_objects', {
            method: 'POST', useServiceRole: true,
            body: {
              region_id: ctx.directRegionIds[0] || null, owner_id: ctx.user.id,
              bucket_type: 'board', r2_key: r2Key, original_name: orig, mime_type: mime,
              bytes: ab.byteLength, sha256,
            },
          });
          out.push({ path: r2Key, name: orig, kb: Math.round(ab.byteLength / 1024), mime, owner_id: ctx.user.id });
        }
        return jsonRes({ files: out }, 200, ctx.setCookies);
      }

      if (pathname === '/api/board/file' && method === 'POST') {
        const { ctx, res } = await requireCtx(request, env);
        if (res) return res;
        const body = await readJson(request);
        const path = String(body.path || '');
        const postId = body.post_id ? String(body.post_id) : null;
        if (!isSafeKey(path)) return jsonRes({ error: '유효한 파일 경로를 지정해 주세요.' }, 400);

        let allowed = false;
        let origName = body.name || null;
        if (ctx.isSuperAdmin) {
          allowed = true;
        } else if (postId) {
          const pr = await sbFetch(env, `/rest/v1/board_posts?id=eq.${encodeURIComponent(postId)}&select=region_id,author_id,files&limit=1`, { useServiceRole: true });
          const post = Array.isArray(pr.data) ? pr.data[0] : null;
          if (post) {
            const vis = boardVisibleRegionsForCtx(ctx);
            const regionOk = vis.has(post.region_id);
            const postFiles = Array.isArray(post.files) ? post.files : [];
            const inPost = postFiles.find(x => x.path === path);
            if (inPost && regionOk) {
              if (inPost.name) origName = inPost.name;
              allowed = true;
            } else if (regionOk) {
              const rr = await sbFetch(env, `/rest/v1/board_replies?post_id=eq.${encodeURIComponent(postId)}&select=author_id,files`, { useServiceRole: true });
              for (const rep of (Array.isArray(rr.data) ? rr.data : [])) {
                const rf = (Array.isArray(rep.files) ? rep.files : []).find(x => x.path === path);
                if (rf) {
                  if (ctx.user.role === 'manager' || rep.author_id === ctx.user.id) {
                    if (rf.name) origName = rf.name;
                    allowed = true;
                    break;
                  }
                }
              }
            }
          }
        } else {
          // Check owner_id for just-uploaded board attachment
          const fo = await sbFetch(env, `/rest/v1/file_objects?r2_key=eq.${encodeURIComponent(path)}&select=owner_id&limit=1`, { useServiceRole: true });
          if (Array.isArray(fo.data) && fo.data[0]?.owner_id === ctx.user.id) allowed = true;
        }
        if (!allowed) return jsonRes({ error: '이 첨부파일을 열 권한이 없습니다.' }, 403);

        const signed = await resolveR2OrLegacySigned(request, env, 'board', 'board-files', path, 300, origName);
        if (!signed) return jsonRes({ error: '파일을 찾을 수 없습니다.' }, 404);
        return jsonRes({ url: signed }, 200, ctx.setCookies);
      }

      // ── Regional Archive Vault (보관함: manager+ scoped strictly to own regions; super_admin all) ──
      if (pathname === '/api/archive/files' && method === 'GET') {
        const { ctx, res } = await requireCtx(request, env, { minRole: 'manager' });
        if (res) return res;
        return jsonRes(await handleArchiveList(ctx, url, env), 200, ctx.setCookies);
      }
      if (pathname === '/api/archive/upload' && method === 'POST') {
        const { ctx, res } = await requireCtx(request, env, { minRole: 'manager' });
        if (res) return res;
        return jsonRes(await handleArchiveUpload(ctx, await request.formData(), env), 201, ctx.setCookies);
      }
      const archMatch = pathname.match(/^\/api\/archive\/files\/([0-9a-f-]{36})(?:\/(url))?$/i);
      if (archMatch) {
        const [, fileId, sub] = archMatch;
        const { ctx, res } = await requireCtx(request, env, { minRole: 'manager' });
        if (res) return res;
        if (sub === 'url' && method === 'GET') {
          const dl = url.searchParams.get('download') === '1';
          const signFn = (k, ttl, nm) => mintSignedFileUrl(request, env, k, ttl, nm, dl);
          return jsonRes(await handleArchiveFileUrl(ctx, fileId, dl, env, signFn, executionCtx), 200, ctx.setCookies);
        }
        if (!sub && method === 'PATCH') {
          return jsonRes(await handleArchivePatch(ctx, fileId, await readJson(request), env), 200, ctx.setCookies);
        }
        if (!sub && method === 'DELETE') {
          return jsonRes(await handleArchiveDelete(ctx, fileId, env), 200, ctx.setCookies);
        }
      }

      // ── Signed R2 Streaming Endpoint ──
      if (pathname === '/api/files/raw' && method === 'GET') {
        const key = url.searchParams.get('key') || '';
        const exp = Number(url.searchParams.get('exp') || 0);
        const sig = url.searchParams.get('sig') || '';
        const dlName = url.searchParams.get('name');
        const forceAtt = url.searchParams.get('att') === '1';
        if (!isSafeKey(key) || !exp || exp < Math.floor(Date.now() / 1000)) {
          return new Response('Link expired or invalid', { status: 403 });
        }
        if (!env.FILE_SIGNING_SECRET) return new Response('Misconfigured', { status: 500 });
        const payload = forceAtt
          ? `${key}:${exp}:${dlName || ''}:att`
          : (dlName ? `${key}:${exp}:${dlName}` : `${key}:${exp}`);
        const expected = await hmacHex(env.FILE_SIGNING_SECRET, payload);
        if (!timingSafeEqualHex(sig, expected)) return new Response('Invalid signature', { status: 403 });
        if (!env.R2) return new Response('R2 missing', { status: 500 });

        const obj = await env.R2.get(key);
        if (!obj) return new Response('Not Found', { status: 404 });

        const headers = new Headers();
        obj.writeHttpMetadata(headers);
        const rawCt = String(headers.get('Content-Type') || 'application/octet-stream').toLowerCase();
        const isActiveContent = /(html|svg|xml|javascript|ecmascript)/i.test(rawCt) || /\.(html?|svg|xml|js)$/i.test(key);
        headers.set('Content-Type', isActiveContent ? 'application/octet-stream' : rawCt);
        headers.set('Cache-Control', 'private, max-age=300');
        headers.set('X-Content-Type-Options', 'nosniff');
        headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
        if (dlName || isActiveContent || forceAtt) {
          const disp = (isActiveContent || forceAtt) ? 'attachment' : 'inline';
          const fname = dlName || key.split('/').pop() || 'file';
          headers.set('Content-Disposition', `${disp}; filename*=UTF-8''${encodeURIComponent(fname)}`);
        }
        return new Response(obj.body, { status: 200, headers });
      }

      return jsonRes({ error: '지원하지 않는 API 경로입니다.' }, 404);
    } catch (e) {
      const status = e?.status || 500;
      return jsonRes({ error: e?.message || '서버 오류가 발생했습니다.' }, status);
    }
  },
};
