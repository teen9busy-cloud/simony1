// Supabase REST & Auth fetch helper for Simony Cloudflare Worker

export async function sbFetch(env, path, opts = {}) {
  const baseUrl = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
  const apiKey = opts.useServiceRole ? env.SUPABASE_SERVICE_ROLE_KEY : env.SUPABASE_ANON_KEY;
  if (!baseUrl || !apiKey) {
    throw new Error('SUPABASE_URL 또는 Supabase API 키가 Worker 환경에 설정되지 않았습니다.');
  }

  const headers = new Headers(opts.headers || {});
  headers.set('apikey', apiKey);
  if (opts.useServiceRole) {
    headers.set('Authorization', `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`);
  } else if (opts.token) {
    headers.set('Authorization', `Bearer ${opts.token}`);
  } else if (!headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${apiKey}`);
  }

  let body = opts.body;
  if (body !== undefined && body !== null && typeof body === 'object'
    && !(body instanceof ArrayBuffer) && !(body instanceof Uint8Array)
    && !(body instanceof FormData) && !(body instanceof ReadableStream)) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(body);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 20000);
  try {
    const res = await fetch(baseUrl + path, {
      method: opts.method || 'GET',
      headers,
      body,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = text; }
    }
    return { ok: res.ok, status: res.status, headers: res.headers, data, rawText: text };
  } finally {
    clearTimeout(timer);
  }
}

export async function sbFetchBinary(env, path, opts = {}) {
  const baseUrl = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
  const apiKey = env.SUPABASE_SERVICE_ROLE_KEY;
  const headers = new Headers(opts.headers || {});
  headers.set('apikey', apiKey);
  headers.set('Authorization', `Bearer ${apiKey}`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 25000);
  try {
    return await fetch(baseUrl + path, { method: opts.method || 'GET', headers, body: opts.body, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function writeAudit(env, { tableName, recordId = null, action = 'update', actor = null, summary = '', changes = [] }) {
  try {
    await sbFetch(env, '/rest/v1/audit_logs', {
      method: 'POST',
      useServiceRole: true,
      body: {
        table_name: tableName,
        record_id: recordId,
        action,
        actor_id: actor?.id || null,
        actor_name: actor?.name || '시스템',
        actor_role: actor?.role || 'system',
        actor_email: actor?.email || null,
        summary,
        changes: Array.isArray(changes) ? changes : [],
      },
    });
  } catch (e) {
    console.warn('writeAudit failed:', e?.message || e);
  }
}

export async function writeSysLog(env, { actor, action, target = null, detail = null }) {
  try {
    await sbFetch(env, '/rest/v1/sys_logs', {
      method: 'POST',
      useServiceRole: true,
      body: { actor: actor || '시스템', action, target, detail },
    });
  } catch (e) {
    console.warn('writeSysLog failed:', e?.message || e);
  }
}
