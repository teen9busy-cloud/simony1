// Authentication, Session Cookie Management, and User Administration (Simony 1.0 Single-Tenant)
import { sbFetch, writeAudit, writeSysLog } from './supabase.js';

const AT_COOKIE = 'sm_at';
const RT_COOKIE = 'sm_rt';
const CTX_COOKIE = 'sm_ctx';
const ROLE_RANK = { counselor: 1, manager: 2, super_admin: 3 };
const VIRTUAL_EMAIL_DOMAIN = 'simony.local';
const CTX_TTL_MS = 30 * 1000;
const REGIONS_TTL_MS = 60 * 1000;
const SCOPE_CACHE_MAX = 500;
const CTX_KEY_DOMAIN = 'ctx-key-domain-v1:simony1';

const _hmacKeyCache = new Map();
const _scopeCache = new Map();
let _allRegionsCache = { data: null, exp: 0 };

function b64UrlEncodeBytes(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64UrlDecodeToBytes(str) {
  const pad = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256HexPrefix(text, hexLen = 32) {
  const dig = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text || '')));
  const bytes = new Uint8Array(dig);
  let hex = '';
  for (let i = 0; i < bytes.length && hex.length < hexLen; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex.slice(0, hexLen);
}

function isJwtUnexpired(accessToken) {
  try {
    const parts = String(accessToken || '').split('.');
    if (parts.length !== 3) return false;
    const payload = JSON.parse(new TextDecoder().decode(b64UrlDecodeToBytes(parts[1])));
    return Number.isFinite(payload.exp) && payload.exp * 1000 > Date.now() + 5000;
  } catch {
    return false;
  }
}

async function deriveCtxKey(env) {
  const secret = env.FILE_SIGNING_SECRET;
  if (!secret) return null;
  if (_hmacKeyCache.has(secret)) return _hmacKeyCache.get(secret);
  const masterKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const derivedBytes = await crypto.subtle.sign('HMAC', masterKey, new TextEncoder().encode(CTX_KEY_DOMAIN));
  const derivedKey = await crypto.subtle.importKey(
    'raw',
    derivedBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
  if (_hmacKeyCache.size > 8) _hmacKeyCache.clear();
  _hmacKeyCache.set(secret, derivedKey);
  return derivedKey;
}

async function mintCtxCookieHeader(request, env, ctx) {
  const key = await deriveCtxKey(env);
  if (!key || !ctx?.accessToken || !ctx?.user?.id || !ctx?.authUser?.id) return null;
  const atHash = await sha256HexPrefix(ctx.accessToken, 32);
  const payloadObj = {
    v: 1,
    sub: ctx.authUser.id,
    uid: ctx.user.id,
    un: ctx.user.username,
    le: ctx.user.login_email || ctx.authUser.email,
    nm: ctx.user.name,
    rl: ctx.user.role,
    em: ctx.user.email || null,
    ne: !!ctx.user.notify_email,
    mcp: !!ctx.user.must_change_password,
    ah: atHash,
    exp: Date.now() + CTX_TTL_MS,
  };
  const payloadB64 = b64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(payloadObj)));
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  const tokenVal = `${payloadB64}.${b64UrlEncodeBytes(new Uint8Array(sigBuf))}`;
  if (tokenVal.length > 900) {
    console.warn('[auth-ctx] simony1 cookie payload unexpectedly large:', tokenVal.length);
    return null;
  }
  const isHttps = new URL(request.url).protocol === 'https:';
  const sec = isHttps ? '; Secure' : '';
  return `${CTX_COOKIE}=${tokenVal}; Path=/; HttpOnly; SameSite=Lax; Max-Age=30${sec}`;
}

async function verifyCtxCookie(rawToken, env, accessToken) {
  if (!rawToken || !accessToken || !isJwtUnexpired(accessToken)) return null;
  const dot = rawToken.indexOf('.');
  if (dot <= 0) return null;
  const payloadB64 = rawToken.slice(0, dot);
  const sigB64 = rawToken.slice(dot + 1);
  if (!payloadB64 || !sigB64) return null;

  const key = await deriveCtxKey(env);
  if (!key) return null;
  try {
    const valid = await crypto.subtle.verify('HMAC', key, b64UrlDecodeToBytes(sigB64), new TextEncoder().encode(payloadB64));
    if (!valid) return null;
    const obj = JSON.parse(new TextDecoder().decode(b64UrlDecodeToBytes(payloadB64)));
    if (!obj || obj.v !== 1 || !obj.uid || !obj.sub || !obj.rl || !obj.exp || obj.exp <= Date.now()) return null;
    const expectedAtHash = await sha256HexPrefix(accessToken, 32);
    if (obj.ah !== expectedAtHash) return null;
    return obj;
  } catch {
    return null;
  }
}

function setBoundedScope(userId, val) {
  if (_scopeCache.has(userId)) _scopeCache.delete(userId);
  while (_scopeCache.size >= SCOPE_CACHE_MAX) {
    _scopeCache.delete(_scopeCache.keys().next().value);
  }
  _scopeCache.set(userId, { ...val, exp: Date.now() + CTX_TTL_MS });
}

export function invalidateUserScopeCache(userId) {
  if (userId) _scopeCache.delete(userId);
}

export function invalidateAllRegionsCache() {
  _allRegionsCache = { data: null, exp: 0 };
  _scopeCache.clear();
}

export function hasMinRole(role, minRole) {
  return (ROLE_RANK[role] || 0) >= (ROLE_RANK[minRole] || 99);
}

export function clientIp(request) {
  return request.headers.get('cf-connecting-ip')
    || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || '0.0.0.0';
}

export function parseCookies(request) {
  const hdr = request.headers.get('Cookie') || '';
  const out = {};
  for (const part of hdr.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function buildAuthCookies(request, accessToken, refreshToken) {
  const isHttps = new URL(request.url).protocol === 'https:';
  const sec = isHttps ? '; Secure' : '';
  const cookies = [
    `${AT_COOKIE}=${encodeURIComponent(accessToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600${sec}`,
    `${CTX_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${sec}`,
  ];
  if (refreshToken) {
    cookies.push(`${RT_COOKIE}=${encodeURIComponent(refreshToken)}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=1209600${sec}`);
  }
  return cookies;
}

export function buildClearCookies(request) {
  const isHttps = new URL(request.url).protocol === 'https:';
  const sec = isHttps ? '; Secure' : '';
  return [
    `${AT_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${sec}`,
    `${RT_COOKIE}=; Path=/api; HttpOnly; SameSite=Lax; Max-Age=0${sec}`,
    `${CTX_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${sec}`,
    // Clear legacy path if any
    `${RT_COOKIE}=; Path=/api/auth; HttpOnly; SameSite=Lax; Max-Age=0${sec}`,
  ];
}

export function jsonRes(data, status = 200, setCookies = [], extraHeaders = {}) {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  for (const c of (setCookies || [])) headers.append('Set-Cookie', c);
  return new Response(JSON.stringify(data), { status, headers });
}

export async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

export function validateNewPassword(pw) {
  const p = String(pw || '');
  if (p.length < 10) return { ok: false, msg: '비밀번호는 10자 이상이어야 합니다.' };
  if (p.length > 128) return { ok: false, msg: '비밀번호는 128자 이하여야 합니다.' };
  return { ok: true, password: p };
}

export function generateTempPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
  const bytes = new Uint8Array(14);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += chars[bytes[i] % chars.length];
  return out;
}

export async function checkRateLimit(env, key, maxHits, windowSec) {
  try {
    const r = await sbFetch(env, '/rest/v1/rpc/check_rate_limit', {
      method: 'POST',
      useServiceRole: true,
      body: { p_key: key, p_max: maxHits, p_window_sec: windowSec },
    });
    if (!r.ok) return true; // fail-open only on transient RPC hiccup
    return r.data === true;
  } catch {
    return true;
  }
}

export async function loadAllRegions(env, { bypassCache = false } = {}) {
  if (!bypassCache && _allRegionsCache.data && _allRegionsCache.exp > Date.now()) {
    return _allRegionsCache.data;
  }
  const r = await sbFetch(env, '/rest/v1/regions?select=*&order=sort_order,name', { useServiceRole: true });
  const rows = Array.isArray(r.data) ? r.data : [];
  _allRegionsCache = { data: rows, exp: Date.now() + REGIONS_TTL_MS };
  return rows;
}

export function expandRegionSubtree(allRegions, rootIds) {
  const allowed = new Set((rootIds || []).filter(Boolean));
  let changed = true;
  while (changed) {
    changed = false;
    for (const r of allRegions) {
      if (r.parent_id && allowed.has(r.parent_id) && !allowed.has(r.id)) {
        allowed.add(r.id);
        changed = true;
      }
    }
  }
  return [...allowed];
}

export function canManageRegion(ctx, targetRegionId) {
  if (ctx.isSuperAdmin) return { ok: true };
  if (!hasMinRole(ctx.user.role, 'manager')) return { ok: false, status: 403, msg: '관리자 권한이 필요합니다.' };
  if (!targetRegionId) return { ok: false, status: 403, msg: '전사 공통 자원은 최종관리자만 변경할 수 있습니다.' };
  if (!ctx.regionSet.has(targetRegionId)) {
    return { ok: false, status: 403, msg: '담당 권역 밖의 자료는 수정할 수 없습니다.' };
  }
  return { ok: true };
}

export function canManageUser(ctx, targetRole, targetRegions) {
  if (ctx.isSuperAdmin) return { ok: true };
  if (!hasMinRole(ctx.user.role, 'manager')) return { ok: false, msg: '사용자 관리 권한이 없습니다.' };
  if (targetRole !== 'counselor') {
    return { ok: false, msg: '중간관리자는 상담사 계정만 관리할 수 있습니다.' };
  }
  if (!Array.isArray(targetRegions) || !targetRegions.length) {
    return { ok: false, msg: '상담사의 담당 지역을 지정해 주세요.' };
  }
  const outOfScope = targetRegions.some(rid => !ctx.regionSet.has(rid));
  if (outOfScope) {
    return { ok: false, msg: '본인이 담당하지 않는 지역의 계정은 다룰 수 없습니다.' };
  }
  return { ok: true };
}

export function verifyCsrf(request) {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/public/')) return true;

  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return false;
  const referer = request.headers.get('Referer');
  if (referer) {
    try {
      if (new URL(referer).origin !== url.origin) return false;
    } catch { return false; }
  }
  const hasCookie = !!(request.headers.get('Cookie') || '').includes(`${AT_COOKIE}=`);
  if (hasCookie && request.headers.get('X-SM-Req') !== '1') {
    const ct = String(request.headers.get('Content-Type') || '').toLowerCase();
    if (!ct.includes('multipart/form-data')) return false;
  }
  return true;
}

async function loadUserScope(env, userId, role, { bypassRegionsCache = false } = {}) {
  const cached = !bypassRegionsCache ? _scopeCache.get(userId) : null;
  if (cached && cached.exp > Date.now()) {
    const allRegions = await loadAllRegions(env);
    return { ...cached, allRegions };
  }
  const [urRes, allRegions] = await Promise.all([
    role === 'super_admin'
      ? Promise.resolve(null)
      : sbFetch(env, `/rest/v1/user_regions?user_id=eq.${encodeURIComponent(userId)}&select=region_id`, { useServiceRole: true }),
    loadAllRegions(env, { bypassCache: bypassRegionsCache }),
  ]);
  const directRegionIds = (Array.isArray(urRes?.data) ? urRes.data : []).map(x => x.region_id);
  const regionIds = role === 'super_admin'
    ? allRegions.map(r => r.id)
    : expandRegionSubtree(allRegions, directRegionIds);
  setBoundedScope(userId, { directRegionIds, regionIds });
  return { directRegionIds, regionIds, allRegions };
}

export async function resolveCtx(request, env, { fresh = false } = {}) {
  const cookies = parseCookies(request);
  let accessToken = cookies[AT_COOKIE] || '';
  const refreshToken = cookies[RT_COOKIE] || '';
  const hdrAuth = request.headers.get('Authorization') || '';
  if (!accessToken && hdrAuth.startsWith('Bearer ')) {
    accessToken = hdrAuth.slice(7).trim();
  }
  if (!accessToken && !refreshToken) return null;

  let setCookies = [];

  if (!fresh && accessToken && cookies[CTX_COOKIE]) {
    const cached = await verifyCtxCookie(cookies[CTX_COOKIE], env, accessToken);
    if (cached) {
      const { directRegionIds, regionIds, allRegions } = await loadUserScope(env, cached.uid, cached.rl);
      return {
        accessToken,
        authUser: { id: cached.sub, email: cached.le },
        user: {
          id: cached.uid,
          auth_user_id: cached.sub,
          username: cached.un,
          name: cached.nm,
          role: cached.rl,
          email: cached.em,
          notify_email: !!cached.ne,
          must_change_password: !!cached.mcp,
          is_active: true,
          login_email: cached.le,
        },
        directRegionIds,
        regionIds,
        regionSet: new Set(regionIds),
        allRegions,
        isSuperAdmin: cached.rl === 'super_admin',
        ip: clientIp(request),
        setCookies,
      };
    }
  }

  let authUser = null;

  if (accessToken) {
    const uRes = await sbFetch(env, '/auth/v1/user', { token: accessToken });
    if (uRes.ok && uRes.data?.id) authUser = uRes.data;
  }

  if (!authUser && refreshToken) {
    const refRes = await sbFetch(env, '/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      body: { refresh_token: refreshToken },
    });
    if (refRes.ok && refRes.data?.access_token && refRes.data?.user?.id) {
      accessToken = refRes.data.access_token;
      authUser = refRes.data.user;
      setCookies = buildAuthCookies(request, refRes.data.access_token, refRes.data.refresh_token);
    }
  }

  if (!authUser) return null;

  const profRes = await sbFetch(
    env,
    `/rest/v1/users?auth_user_id=eq.${encodeURIComponent(authUser.id)}&select=*&limit=1`,
    { useServiceRole: true }
  );
  const user = Array.isArray(profRes.data) ? profRes.data[0] : null;
  if (!user || user.is_active === false) return null;

  const { directRegionIds, regionIds, allRegions } = await loadUserScope(env, user.id, user.role, { bypassRegionsCache: fresh });

  const ctx = {
    accessToken,
    authUser,
    user: { ...user, login_email: authUser.email },
    directRegionIds,
    regionIds,
    regionSet: new Set(regionIds),
    allRegions,
    isSuperAdmin: user.role === 'super_admin',
    ip: clientIp(request),
    setCookies,
  };
  const ctxCookie = await mintCtxCookieHeader(request, env, ctx);
  if (ctxCookie) ctx.setCookies.push(ctxCookie);
  return ctx;
}

export async function requireCtx(request, env, { minRole = null, allowMustChange = false, fresh = false } = {}) {
  const ctx = await resolveCtx(request, env, { fresh });
  if (!ctx) {
    return { res: jsonRes({ error: '로그인이 필요합니다.' }, 401, buildClearCookies(request)) };
  }
  if (!allowMustChange && ctx.user.must_change_password) {
    return {
      res: jsonRes(
        { error: '보안을 위해 임시 비밀번호를 변경한 뒤 이용해 주세요.', code: 'MUST_CHANGE_PASSWORD' },
        403,
        ctx.setCookies
      ),
    };
  }
  if (minRole && !hasMinRole(ctx.user.role, minRole)) {
    return { res: jsonRes({ error: '접근 권한이 없습니다.' }, 403, ctx.setCookies) };
  }
  return { ctx };
}

export async function handleLogin(request, env, executionCtx) {
  const ip = clientIp(request);
  const ipOk = await checkRateLimit(env, `sm_login_ip:${ip}`, 30, 600);
  if (!ipOk) {
    return jsonRes({ error: '로그인 시도가 너무 많습니다. 10분 후 다시 시도해 주세요.' }, 429);
  }

  const body = await readJson(request);
  const rawLogin = String(body.username || body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!rawLogin || !password) {
    return jsonRes({ error: '아이디(또는 이메일)와 비밀번호를 입력해 주세요.' }, 400);
  }
  if (/[(),*]/.test(rawLogin) || rawLogin.length > 120) {
    return jsonRes({ error: '아이디 또는 비밀번호가 올바르지 않습니다.' }, 401);
  }

  // Locate user profile in public.users without PostgREST OR injection
  let profile = null;
  if (rawLogin.includes('@')) {
    const byEmail = await sbFetch(env, `/rest/v1/users?email=eq.${encodeURIComponent(rawLogin)}&select=*&limit=1`, { useServiceRole: true });
    profile = Array.isArray(byEmail.data) ? byEmail.data[0] : null;
    if (!profile && rawLogin.endsWith(`@${VIRTUAL_EMAIL_DOMAIN}`)) {
      const uname = rawLogin.slice(0, -(`@${VIRTUAL_EMAIL_DOMAIN}`).length);
      const byU = await sbFetch(env, `/rest/v1/users?username=eq.${encodeURIComponent(uname)}&select=*&limit=1`, { useServiceRole: true });
      profile = Array.isArray(byU.data) ? byU.data[0] : null;
    }
  } else {
    if (!/^[a-z0-9._-]+$/.test(rawLogin)) {
      return jsonRes({ error: '아이디 또는 비밀번호가 올바르지 않습니다.' }, 401);
    }
    const byU = await sbFetch(env, `/rest/v1/users?username=eq.${encodeURIComponent(rawLogin)}&select=*&limit=1`, { useServiceRole: true });
    profile = Array.isArray(byU.data) ? byU.data[0] : null;
  }

  // Always check lockout if profile exists
  if (profile?.locked_until && new Date(profile.locked_until).getTime() > Date.now()) {
    return jsonRes({ error: '로그인 실패 횟수 초과로 계정이 잠시 잠겼습니다. 15분 후 또는 관리자에게 문의하세요.' }, 423);
  }
  if (profile && profile.is_active === false) {
    return jsonRes({ error: '사용 중지된 계정입니다. 관리자에게 문의하세요.' }, 403);
  }

  // Resolve exact Auth email
  let authEmail = rawLogin.includes('@') ? rawLogin : `${rawLogin}@${VIRTUAL_EMAIL_DOMAIN}`;
  if (profile?.auth_user_id) {
    const admU = await sbFetch(env, `/auth/v1/admin/users/${encodeURIComponent(profile.auth_user_id)}`, { useServiceRole: true });
    if (admU.ok && admU.data?.email) authEmail = admU.data.email;
  }

  const loginRes = await sbFetch(env, '/auth/v1/token?grant_type=password', {
    method: 'POST',
    body: { email: authEmail, password },
  });

  if (!loginRes.ok || !loginRes.data?.access_token) {
    if (profile) {
      const fails = (profile.failed_login_count || 0) + 1;
      const patch = { failed_login_count: fails };
      if (fails >= 5) patch.locked_until = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      executionCtx.waitUntil(
        sbFetch(env, `/rest/v1/users?id=eq.${encodeURIComponent(profile.id)}`, {
          method: 'PATCH', useServiceRole: true, body: patch,
        }).catch(() => {})
      );
    }
    return jsonRes({ error: '아이디 또는 비밀번호가 올바르지 않습니다.' }, 401);
  }

  const authUser = loginRes.data.user;
  if (!profile && authUser?.id) {
    const p2 = await sbFetch(env, `/rest/v1/users?auth_user_id=eq.${encodeURIComponent(authUser.id)}&select=*&limit=1`, { useServiceRole: true });
    profile = Array.isArray(p2.data) ? p2.data[0] : null;
  }
  if (!profile || profile.is_active === false) {
    return jsonRes({ error: '시스템에 등록되지 않았거나 비활성화된 계정입니다.' }, 403);
  }

  if (profile.must_change_password && profile.temp_password_expires_at) {
    if (new Date(profile.temp_password_expires_at).getTime() < Date.now()) {
      return jsonRes({ error: '임시 비밀번호 유효시간(24시간)이 만료되었습니다. 관리자에게 재발급을 요청해 주세요.' }, 403);
    }
  }

  executionCtx.waitUntil(Promise.all([
    sbFetch(env, `/rest/v1/users?id=eq.${encodeURIComponent(profile.id)}`, {
      method: 'PATCH', useServiceRole: true,
      body: { failed_login_count: 0, locked_until: null, last_login_at: new Date().toISOString() },
    }).catch(() => {}),
    writeSysLog(env, { actor: profile.name, action: '로그인', target: profile.username, detail: ip }),
  ]));

  const cookies = buildAuthCookies(request, loginRes.data.access_token, loginRes.data.refresh_token);
  return jsonRes({
    ok: true,
    must_change_password: !!profile.must_change_password,
    user: {
      id: profile.id,
      username: profile.username,
      name: profile.name,
      role: profile.role,
      email: profile.email,
      login_email: authEmail,
    },
  }, 200, cookies);
}

export async function handleUsersAdmin(request, env, executionCtx, pathname, method) {
  // GET /api/users or GET /api/users/login-emails
  if ((pathname === '/api/users' || pathname === '/api/users/login-emails') && method === 'GET') {
    const { ctx, res } = await requireCtx(request, env, { minRole: 'manager', fresh: true });
    if (res) return res;

    const [uRes, urRes, authRes] = await Promise.all([
      sbFetch(env, '/rest/v1/users?select=id,auth_user_id,username,name,role,email,notify_email,note,is_active,must_change_password,temp_password_expires_at,password_changed_at,last_login_at,created_at&order=created_at', { useServiceRole: true }),
      sbFetch(env, '/rest/v1/user_regions?select=user_id,region_id', { useServiceRole: true }),
      sbFetch(env, '/auth/v1/admin/users?page=1&per_page=1000', { useServiceRole: true }),
    ]);

    const regMap = {};
    for (const x of (Array.isArray(urRes.data) ? urRes.data : [])) {
      if (!regMap[x.user_id]) regMap[x.user_id] = [];
      regMap[x.user_id].push(x.region_id);
    }
    const emailMap = {};
    for (const au of (authRes.data?.users || [])) {
      emailMap[au.id] = au.email;
    }

    let users = (Array.isArray(uRes.data) ? uRes.data : []).map(u => ({
      ...u,
      region_ids: regMap[u.id] || [],
      login_email: u.auth_user_id ? (emailMap[u.auth_user_id] || null) : null,
    }));

    if (!ctx.isSuperAdmin) {
      users = users.filter(u =>
        u.id === ctx.user.id
        || (u.role === 'counselor' && u.region_ids.some(rid => ctx.regionSet.has(rid)))
      );
    }

    if (pathname === '/api/users/login-emails') {
      const emails = {};
      for (const u of users) {
        const expected = `${u.username}@${VIRTUAL_EMAIL_DOMAIN}`;
        emails[u.id] = {
          email: u.login_email,
          expected,
          matches: !!u.login_email && (u.login_email === expected || u.login_email === u.email),
        };
      }
      return jsonRes({ emails }, 200, ctx.setCookies);
    }
    return jsonRes({ users }, 200, ctx.setCookies);
  }

  // POST /api/users -> create new user
  if (pathname === '/api/users' && method === 'POST') {
    const { ctx, res } = await requireCtx(request, env, { minRole: 'manager', fresh: true });
    if (res) return res;

    const body = await readJson(request);
    const username = String(body.username || '').trim().toLowerCase();
    const name = String(body.name || '').trim();
    const role = String(body.role || 'counselor').trim();
    const regionIds = Array.isArray(body.region_ids) ? body.region_ids.filter(Boolean) : [];
    const customEmail = String(body.login_email || body.email || '').trim().toLowerCase();
    const email = String(body.email || '').trim().toLowerCase() || null;

    if (!/^[a-z0-9._-]{3,40}$/.test(username)) {
      return jsonRes({ error: '아이디는 영문 소문자·숫자·._- 조합 3~40자여야 합니다.' }, 400);
    }
    if (!name) return jsonRes({ error: '성명을 입력해 주세요.' }, 400);
    if (!['counselor', 'manager'].includes(role)) {
      return jsonRes({ error: '이 경로에서는 상담사 또는 중간관리자만 생성할 수 있습니다.' }, 400);
    }

    const allow = canManageUser(ctx, role, regionIds);
    if (!allow.ok) return jsonRes({ error: allow.msg }, 403);

    const rawPw = body.password ? String(body.password) : generateTempPassword();
    const pwCheck = validateNewPassword(rawPw);
    if (!pwCheck.ok) return jsonRes({ error: pwCheck.msg }, 400);

    const loginEmail = customEmail && customEmail.includes('@')
      ? customEmail
      : `${username}@${VIRTUAL_EMAIL_DOMAIN}`;

    const createdAuth = await sbFetch(env, '/auth/v1/admin/users', {
      method: 'POST',
      useServiceRole: true,
      body: { email: loginEmail, password: pwCheck.password, email_confirm: true },
    });
    if (!createdAuth.ok || !createdAuth.data?.id) {
      return jsonRes({ error: createdAuth.data?.msg || createdAuth.data?.message || '인증 계정을 만들지 못했습니다.' }, 400);
    }

    const authUserId = createdAuth.data.id;
    const tempExp = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    const insUser = await sbFetch(env, '/rest/v1/users', {
      method: 'POST',
      useServiceRole: true,
      headers: { Prefer: 'return=representation' },
      body: {
        auth_user_id: authUserId,
        username,
        name,
        role,
        email,
        notify_email: !!body.notify_email,
        note: body.note ? String(body.note) : null,
        is_active: true,
        must_change_password: true,
        temp_password_expires_at: tempExp,
      },
    });
    if (!insUser.ok || !Array.isArray(insUser.data) || !insUser.data[0]) {
      await sbFetch(env, `/auth/v1/admin/users/${authUserId}`, { method: 'DELETE', useServiceRole: true }).catch(() => {});
      return jsonRes({ error: '사용자 프로필 등록 실패(아이디 중복 여부 확인).' }, 400);
    }

    const newUser = insUser.data[0];
    if (regionIds.length) {
      await sbFetch(env, '/rest/v1/user_regions', {
        method: 'POST',
        useServiceRole: true,
        body: regionIds.map(rid => ({ user_id: newUser.id, region_id: rid })),
      });
    }

    executionCtx.waitUntil(Promise.all([
      writeAudit(env, {
        tableName: 'users', recordId: newUser.id, action: 'insert', actor: ctx.user,
        summary: `계정 생성: ${name}(${username}, ${role})`,
      }),
      writeSysLog(env, { actor: ctx.user.name, action: '계정 생성', target: username, detail: role }),
    ]));

    return jsonRes({
      ok: true,
      user: { ...newUser, region_ids: regionIds, login_email: loginEmail },
      temp_password: pwCheck.password,
      expires_at: tempExp,
    }, 201, ctx.setCookies);
  }

  // User-specific operations: /api/users/:id[/(login-email|password|reset-password|disable|toggle-active)]
  const m = pathname.match(/^\/api\/users\/([0-9a-f-]{36})(?:\/(login-email|password|reset-password|disable|toggle-active))?$/i);
  if (!m) return null;

  const targetId = m[1];
  const sub = m[2] || '';
  const { ctx, res } = await requireCtx(request, env, { minRole: 'manager', fresh: true });
  if (res) return res;

  const [tRes, urRes] = await Promise.all([
    sbFetch(env, `/rest/v1/users?id=eq.${encodeURIComponent(targetId)}&select=*&limit=1`, { useServiceRole: true }),
    sbFetch(env, `/rest/v1/user_regions?user_id=eq.${encodeURIComponent(targetId)}&select=region_id`, { useServiceRole: true }),
  ]);
  const target = Array.isArray(tRes.data) ? tRes.data[0] : null;
  if (!target) return jsonRes({ error: '사용자를 찾을 수 없습니다.' }, 404);
  if (target.id === ctx.user.id && (sub === 'disable' || sub === 'toggle-active')) {
    return jsonRes({ error: '본인 계정은 비활성화할 수 없습니다.' }, 400);
  }

  const curRegions = (Array.isArray(urRes.data) ? urRes.data : []).map(x => x.region_id);
  const allowCur = canManageUser(ctx, target.role, curRegions);
  if (!allowCur.ok) return jsonRes({ error: allowCur.msg }, 403);

  const body = await readJson(request);

  if (sub === 'login-email' && method === 'POST') {
    const rawEmail = String(body.login_email || body.email || '').trim().toLowerCase();
    const nextEmail = rawEmail || `${target.username}@${VIRTUAL_EMAIL_DOMAIN}`;
    if (!nextEmail.includes('@')) return jsonRes({ error: '유효한 로그인 이메일을 입력하세요.' }, 400);
    if (!target.auth_user_id) return jsonRes({ error: 'Auth 연동 계정이 아닙니다.' }, 400);
    const upd = await sbFetch(env, `/auth/v1/admin/users/${encodeURIComponent(target.auth_user_id)}`, {
      method: 'PUT', useServiceRole: true, body: { email: nextEmail, email_confirm: true },
    });
    if (!upd.ok) return jsonRes({ error: upd.data?.message || '이메일 변경 실패' }, 400);
    executionCtx.waitUntil(writeSysLog(env, { actor: ctx.user.name, action: '로그인 이메일 변경', target: target.username, detail: nextEmail }));
    return jsonRes({ ok: true, email: nextEmail, login_email: nextEmail }, 200, ctx.setCookies);
  }

  if ((sub === 'password' || sub === 'reset-password') && method === 'POST') {
    const rawPw = body.password ? String(body.password) : generateTempPassword();
    const pwCheck = validateNewPassword(rawPw);
    if (!pwCheck.ok) return jsonRes({ error: pwCheck.msg }, 400);
    if (target.auth_user_id) {
      const upd = await sbFetch(env, `/auth/v1/admin/users/${encodeURIComponent(target.auth_user_id)}`, {
        method: 'PUT', useServiceRole: true, body: { password: pwCheck.password },
      });
      if (!upd.ok) return jsonRes({ error: upd.data?.message || '비밀번호 변경 실패' }, 400);
      await sbFetch(env, `/auth/v1/admin/users/${encodeURIComponent(target.auth_user_id)}/logout`, {
        method: 'POST', useServiceRole: true,
      }).catch(() => {});
    }
    const tempExp = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    await sbFetch(env, `/rest/v1/users?id=eq.${encodeURIComponent(target.id)}`, {
      method: 'PATCH', useServiceRole: true,
      body: { must_change_password: true, temp_password_expires_at: tempExp, failed_login_count: 0, locked_until: null },
    });
    invalidateUserScopeCache(target.id);
    executionCtx.waitUntil(writeAudit(env, {
      tableName: 'users', recordId: target.id, action: 'update', actor: ctx.user,
      summary: `임시 비밀번호 발급: ${target.name}(${target.username})`,
    }));
    return jsonRes({
      ok: true,
      username: target.username,
      name: target.name,
      temp_password: pwCheck.password,
      expires_at: tempExp,
    }, 200, ctx.setCookies);
  }

  if ((sub === 'disable' || sub === 'toggle-active') && (method === 'POST' || method === 'PATCH')) {
    const nextActive = sub === 'disable'
      ? (body.active !== undefined ? !!body.active : !!body.is_active)
      : !target.is_active;
    await sbFetch(env, `/rest/v1/users?id=eq.${encodeURIComponent(target.id)}`, {
      method: 'PATCH', useServiceRole: true, body: { is_active: nextActive },
    });
    if (!nextActive && target.auth_user_id) {
      await sbFetch(env, `/auth/v1/admin/users/${encodeURIComponent(target.auth_user_id)}/logout`, {
        method: 'POST', useServiceRole: true,
      }).catch(() => {});
    }
    invalidateUserScopeCache(target.id);
    executionCtx.waitUntil(writeAudit(env, {
      tableName: 'users', recordId: target.id, action: 'update', actor: ctx.user,
      summary: `${target.name}(${target.username}) ${nextActive ? '활성화' : '사용 중지'}`,
    }));
    return jsonRes({ ok: true, is_active: nextActive }, 200, ctx.setCookies);
  }

  if (!sub && method === 'PATCH') {
    const nextRole = ctx.isSuperAdmin && body.role ? String(body.role) : target.role;
    const nextRegions = Array.isArray(body.region_ids) ? body.region_ids.filter(Boolean) : curRegions;
    const allowNext = canManageUser(ctx, nextRole, nextRegions);
    if (!allowNext.ok) return jsonRes({ error: allowNext.msg }, 403);

    const patch = {
      name: body.name ? String(body.name).trim() : target.name,
      role: nextRole,
      email: body.email !== undefined ? (String(body.email || '').trim() || null) : target.email,
      notify_email: body.notify_email !== undefined ? !!body.notify_email : target.notify_email,
      note: body.note !== undefined ? (body.note ? String(body.note) : null) : target.note,
    };
    await sbFetch(env, `/rest/v1/users?id=eq.${encodeURIComponent(target.id)}`, {
      method: 'PATCH', useServiceRole: true, body: patch,
    });

    if (Array.isArray(body.region_ids)) {
      await sbFetch(env, `/rest/v1/user_regions?user_id=eq.${encodeURIComponent(target.id)}`, {
        method: 'DELETE', useServiceRole: true,
      });
      if (nextRegions.length) {
        await sbFetch(env, '/rest/v1/user_regions', {
          method: 'POST', useServiceRole: true,
          body: nextRegions.map(rid => ({ user_id: target.id, region_id: rid })),
        });
      }
    }
    invalidateUserScopeCache(target.id);
    executionCtx.waitUntil(writeAudit(env, {
      tableName: 'users', recordId: target.id, action: 'update', actor: ctx.user,
      summary: `사용자 정보 수정: ${patch.name}(${target.username})`,
    }));
    return jsonRes({ ok: true }, 200, ctx.setCookies);
  }

  return null;
}
