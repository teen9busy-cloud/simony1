// Same-origin /api/* Drop-in Replacement for @supabase/supabase-js on Simony 1.0
(function () {
  try {
    // Scrub legacy browser Supabase tokens upon migration to HttpOnly cookies
    for (const k of Object.keys(localStorage)) {
      if (/^sb-.*-auth-token$/i.test(k)) localStorage.removeItem(k);
    }
  } catch {}

  let _cachedMe = null;
  let _mePromise = null;

  async function apiJson(path, opts = {}) {
    const headers = Object.assign({ 'X-SM-Req': '1' }, opts.headers || {});
    if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, {
      method: opts.method || 'POST',
      credentials: 'same-origin',
      headers,
      body: opts.body,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { error: text }; }
    if (!res.ok) {
      const msg = (json && (json.error || json.message)) || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.code = json?.code;
      throw err;
    }
    return json;
  }

  async function fetchMe(force = false) {
    if (_cachedMe && !force) return _cachedMe;
    if (_mePromise && !force) return _mePromise;
    _mePromise = (async () => {
      try {
        const res = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) { _cachedMe = null; return null; }
        _cachedMe = await res.json();
        return _cachedMe;
      } catch {
        _cachedMe = null;
        return null;
      } finally {
        _mePromise = null;
      }
    })();
    return _mePromise;
  }

  class QueryBuilder {
    constructor(table) {
      this._table = table;
      this._action = 'select';
      this._select = '*';
      this._filters = [];
      this._orders = [];
      this._limit = null;
      this._range = null;
      this._values = null;
      this._single = false;
      this._maybeSingle = false;
      this._count = null;
      this._onConflict = null;
    }
    select(cols = '*', opts) {
      this._select = cols || '*';
      if (opts && opts.count) this._count = opts.count;
      if (opts && opts.head) this._limit = 1;
      return this;
    }
    insert(values) { this._action = 'insert'; this._values = values; return this; }
    update(values) { this._action = 'update'; this._values = values; return this; }
    upsert(values, opts) {
      this._action = 'upsert';
      this._values = values;
      if (opts && opts.onConflict) this._onConflict = opts.onConflict;
      return this;
    }
    delete() { this._action = 'delete'; return this; }

    eq(col, val) { this._filters.push({ col, op: 'eq', val }); return this; }
    neq(col, val) { this._filters.push({ col, op: 'neq', val }); return this; }
    gt(col, val) { this._filters.push({ col, op: 'gt', val }); return this; }
    gte(col, val) { this._filters.push({ col, op: 'gte', val }); return this; }
    lt(col, val) { this._filters.push({ col, op: 'lt', val }); return this; }
    lte(col, val) { this._filters.push({ col, op: 'lte', val }); return this; }
    ilike(col, val) { this._filters.push({ col, op: 'ilike', val }); return this; }
    like(col, val) { this._filters.push({ col, op: 'ilike', val: String(val).replace(/%/g, '*') }); return this; }
    is(col, val) { this._filters.push({ col, op: 'is', val }); return this; }
    in(col, val) { this._filters.push({ col, op: 'in', val }); return this; }
    not(col, op, val) {
      if (op === 'is') this._filters.push({ col, op: 'not_is', val });
      else if (op === 'eq') this._filters.push({ col, op: 'not_eq', val });
      else if (op === 'ilike') this._filters.push({ col, op: 'not_ilike', val });
      else if (op === 'in') {
        const arr = Array.isArray(val) ? val
          : String(val || '').replace(/^\(|\)$/g, '').split(',').map(s => s.trim()).filter(Boolean);
        this._filters.push({ col, op: 'not_in', val: arr });
      }
      return this;
    }
    or(expr) { this._filters.push({ op: 'or', expr }); return this; }

    order(col, opts) {
      this._orders.push({ col, ascending: opts ? opts.ascending !== false : true });
      return this;
    }
    limit(n) { this._limit = n; return this; }
    range(from, to) { this._range = { from, to }; return this; }
    single() { this._single = true; return this; }
    maybeSingle() { this._maybeSingle = true; return this; }

    async _exec() {
      try {
        const res = await apiJson('/api/db/query', {
          method: 'POST',
          body: {
            table: this._table,
            action: this._action,
            select: this._select,
            filters: this._filters,
            orders: this._orders,
            limit: this._limit,
            range: this._range,
            values: this._values,
            single: this._single,
            maybeSingle: this._maybeSingle,
            count: this._count,
            onConflict: this._onConflict,
          },
        });
        return { data: res.data ?? null, error: null, count: res.count ?? null };
      } catch (e) {
        return { data: null, error: { message: e.message, status: e.status, code: e.code }, count: null };
      }
    }
    then(resolve, reject) { return this._exec().then(resolve, reject); }
  }

  window.simonyApiJson = apiJson;

  window.supabase = {
    createClient() {
      return {
        auth: {
          async getSession() {
            const me = await fetchMe(true);
            if (!me || !me.user) return { data: { session: null }, error: null };
            return {
              data: {
                session: {
                  access_token: 'http-only-cookie',
                  user: {
                    id: me.user.id,
                    email: me.user.login_email,
                    username: me.user.username,
                    user_metadata: me.user,
                    region_ids: me.region_ids || [],
                    cycles: me.cycles || [],
                  },
                },
              },
              error: null,
            };
          },
          async getUser() {
            const me = await fetchMe(false);
            if (!me || !me.user) return { data: { user: null }, error: null };
            return {
              data: {
                user: {
                  id: me.user.id,
                  email: me.user.login_email,
                  username: me.user.username,
                  user_metadata: me.user,
                  region_ids: me.region_ids || [],
                  cycles: me.cycles || [],
                },
              },
              error: null,
            };
          },
          async signInWithPassword({ email, password }) {
            try {
              const res = await apiJson('/api/auth/login', {
                method: 'POST',
                body: { username: email, password },
              });
              _cachedMe = null;
              return { data: { user: res.user, must_change_password: !!res.must_change_password }, error: null };
            } catch (e) {
              return { data: { user: null }, error: { message: e.message, status: e.status } };
            }
          },
          async signOut() {
            _cachedMe = null;
            await apiJson('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
            return { error: null };
          },
          async refreshSession() { return this.getSession(); },
          async changePassword(current_password, new_password) {
            const res = await apiJson('/api/auth/change-password', {
              method: 'POST',
              body: { current_password, new_password },
            });
            _cachedMe = null;
            return res;
          },
        },
        from(table) { return new QueryBuilder(table); },
        async rpc(fnName, args) {
          try {
            const res = await apiJson(`/api/rpc/${encodeURIComponent(fnName)}`, {
              method: 'POST',
              body: args || {},
            });
            return { data: res.data ?? null, error: null };
          } catch (e) {
            return { data: null, error: { message: e.message, status: e.status } };
          }
        },
        storage: {
          from() {
            return {
              upload() { throw new Error('스토리지 직접 업로드는 차단되었습니다. /api/files/upload 를 사용하세요.'); },
              createSignedUrl() { throw new Error('서명은 /api/files/urls 로 처리됩니다.'); },
            };
          },
        },
      };
    },
  };
})();
