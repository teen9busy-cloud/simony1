// Strict PostgREST Query & RPC Gateway for Simony 1.0 (zero browser DB exposure)
import { sbFetch } from './supabase.js';
import { hasMinRole } from './auth.js';

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

const TABLES = {
  regions: {
    columns: ['id', 'name', 'parent_id', 'sort_order', 'created_at'],
    writable: ['name', 'parent_id', 'sort_order'],
    minReadRole: 'counselor',
    minWriteRole: 'super_admin',
    regionCol: null,
  },
  departments: {
    columns: ['id', 'region_id', 'name', 'sort_order', 'is_active', 'created_at'],
    writable: ['region_id', 'name', 'sort_order', 'is_active'],
    minReadRole: 'counselor',
    minWriteRole: 'manager',
    regionCol: 'region_id',
  },
  users: {
    columns: ['id', 'username', 'name', 'role', 'email', 'notify_email', 'note', 'is_active',
      'must_change_password', 'temp_password_expires_at', 'password_changed_at', 'last_login_at', 'created_at'],
    writable: [], // Always via /api/users
    minReadRole: 'counselor',
    minWriteRole: 'super_admin',
    regionCol: null,
  },
  user_regions: {
    columns: ['user_id', 'region_id'],
    writable: [],
    minReadRole: 'counselor',
    minWriteRole: 'super_admin',
    regionCol: 'region_id',
  },
  clients: {
    columns: ['id', 'region_id', 'internal_id', 'name', 'birth_date', 'gender', 'extra',
      'employee_no', 'personal_id', 'digital_id', 'status', 'status_changed_at', 'last_synced_at', 'created_at'],
    writable: ['region_id', 'internal_id', 'name', 'birth_date', 'gender', 'extra',
      'employee_no', 'personal_id', 'digital_id', 'status', 'status_changed_at'],
    minReadRole: 'counselor',
    minWriteRole: 'counselor',
    regionCol: 'region_id',
  },
  client_field_defs: {
    columns: ['id', 'region_id', 'field_key', 'label', 'field_type', 'options', 'required', 'sort_order', 'lookup_source', 'allow_other'],
    writable: ['region_id', 'field_key', 'label', 'field_type', 'options', 'required', 'sort_order', 'lookup_source', 'allow_other'],
    minReadRole: 'counselor',
    minWriteRole: 'manager',
    regionCol: 'region_id',
  },
  code_options: {
    columns: ['id', 'code_type', 'region_id', 'label', 'sort_order', 'is_active', 'created_at'],
    writable: ['code_type', 'region_id', 'label', 'sort_order', 'is_active'],
    minReadRole: 'counselor',
    minWriteRole: 'super_admin',
    regionCol: null,
  },
  forms: {
    columns: ['id', 'region_id', 'title', 'slug', 'description', 'links_client', 'allow_group',
      'is_active', 'sort_order', 'created_by', 'created_at', 'manager_only'],
    writable: ['region_id', 'title', 'slug', 'description', 'links_client', 'allow_group',
      'is_active', 'sort_order', 'manager_only'],
    minReadRole: 'counselor',
    minWriteRole: 'super_admin',
    regionCol: null,
  },
  form_fields: {
    columns: ['id', 'form_id', 'field_key', 'label', 'field_type', 'options', 'required',
      'stats_enabled', 'section', 'sort_order', 'is_active', 'lookup_source', 'allow_other',
      'auto_fill', 'exclusive_options', 'default_value'],
    writable: ['form_id', 'field_key', 'label', 'field_type', 'options', 'required',
      'stats_enabled', 'section', 'sort_order', 'is_active', 'lookup_source', 'allow_other',
      'auto_fill', 'exclusive_options', 'default_value'],
    minReadRole: 'counselor',
    minWriteRole: 'super_admin',
    regionCol: null,
  },
  form_records: {
    columns: ['id', 'cycle_id', 'form_id', 'region_id', 'ref_num', 'group_id', 'client_id',
      'client_name', 'birth_date', 'gender', 'client_internal_id', 'data',
      'author_id', 'author_name', 'legacy_uid', 'created_at', 'updated_at'],
    writable: ['cycle_id', 'form_id', 'region_id', 'ref_num', 'group_id', 'client_id',
      'client_name', 'birth_date', 'gender', 'client_internal_id', 'data', 'author_id', 'author_name'],
    minReadRole: 'counselor',
    minWriteRole: 'counselor',
    regionCol: 'region_id',
    cycleProtected: true,
    noDirectDelete: true,
  },
  deleted_records: {
    columns: ['id', 'cycle_id', 'form_id', 'region_id', 'ref_num', 'group_id', 'client_id',
      'client_name', 'birth_date', 'gender', 'client_internal_id', 'data',
      'author_id', 'author_name', 'legacy_uid', 'created_at', 'updated_at',
      'deleted_at', 'deleted_by', 'deleted_by_name'],
    writable: [],
    minReadRole: 'manager',
    minWriteRole: 'super_admin',
    regionCol: 'region_id',
  },
  simple_tests: {
    columns: ['id', 'cycle_id', 'region_id', 'client_name', 'birth_date', 'client_id',
      'tested_at', 'ptsd_score', 'dep_score', 'suicide_risk', 'answers', 'legacy_uid',
      'created_at', 'match_status'],
    writable: ['cycle_id', 'region_id', 'client_name', 'birth_date', 'client_id',
      'tested_at', 'ptsd_score', 'dep_score', 'suicide_risk', 'answers', 'match_status'],
    minReadRole: 'counselor',
    minWriteRole: 'manager',
    regionCol: 'region_id',
    cycleProtected: true,
  },
  comp_tests: {
    columns: ['id', 'cycle_id', 'region_id', 'sub_region', 'client_name', 'birth_date', 'client_id',
      'counselor_name', 'test_type', 'pdf_url', 'interp_url', 'created_at', 'match_status',
      'source_filename', 'risk_level', 'match_note', 'matched_by', 'matched_at', 'interpretation'],
    writable: ['risk_level', 'interpretation'],
    minReadRole: 'counselor',
    minWriteRole: 'manager',
    regionCol: 'region_id',
    cycleProtected: true,
  },
  survey_questions: {
    columns: ['id', 'qkey', 'no', 'kind', 'label', 'is_help', 'is_active', 'sort_order', 'options', 'section'],
    writable: ['qkey', 'no', 'kind', 'label', 'is_help', 'is_active', 'sort_order', 'options', 'section'],
    minReadRole: 'counselor',
    minWriteRole: 'super_admin',
    regionCol: null,
  },
  survey_responses: {
    columns: ['id', 'cycle_id', 'region_id', 'gender', 'age_band', 'rank', 'job', 'exp_band',
      'office', 'services', 'scores', 'comment', 'created_at', 'answers'],
    writable: [],
    minReadRole: 'counselor',
    minWriteRole: 'manager',
    regionCol: 'region_id',
    cycleProtected: true,
  },
  board_posts: {
    columns: ['id', 'region_id', 'title', 'body', 'files', 'is_pinned', 'author_id', 'author_name', 'created_at', 'updated_at'],
    writable: ['region_id', 'title', 'body', 'files', 'is_pinned', 'author_id', 'author_name'],
    minReadRole: 'counselor',
    minWriteRole: 'manager',
    regionCol: 'region_id',
  },
  board_replies: {
    columns: ['id', 'post_id', 'body', 'files', 'author_id', 'author_name', 'created_at'],
    writable: ['post_id', 'body', 'files', 'author_id', 'author_name'],
    minReadRole: 'counselor',
    minWriteRole: 'counselor',
    regionCol: null,
  },
  audit_logs: {
    columns: ['id', 'table_name', 'record_id', 'action', 'actor_id', 'actor_name', 'actor_role',
      'actor_email', 'summary', 'changes', 'before_row', 'after_row', 'created_at'],
    writable: [],
    minReadRole: 'super_admin',
    minWriteRole: 'super_admin',
    regionCol: null,
  },
  audit_field_labels: {
    columns: ['field', 'label'],
    writable: [],
    minReadRole: 'super_admin',
    minWriteRole: 'super_admin',
    regionCol: null,
  },
  sys_logs: {
    columns: ['id', 'logged_at', 'actor', 'action', 'target', 'detail'],
    writable: ['actor', 'action', 'target', 'detail'],
    minReadRole: 'super_admin',
    minWriteRole: 'counselor',
    regionCol: null,
  },
  sync_runs: {
    columns: ['id', 'region_id', 'filename', 'run_by', 'total_rows', 'cnt_new', 'cnt_updated',
      'cnt_left', 'cnt_unchanged', 'detail', 'created_at'],
    writable: [],
    minReadRole: 'manager',
    minWriteRole: 'super_admin',
    regionCol: 'region_id',
  },
  app_settings: {
    columns: ['key', 'value', 'updated_at', 'updated_by'],
    writable: ['key', 'value', 'updated_by'],
    minReadRole: 'counselor',
    minWriteRole: 'super_admin',
    regionCol: null,
  },
  program_cycles: {
    columns: ['id', 'region_id', 'program_key', 'name', 'start_date', 'end_date', 'status',
      'grace_until', 'unlock_until', 'unlock_reason', 'targets', 'final_stats',
      'closed_at', 'closed_by', 'created_by', 'created_at', 'updated_at'],
    writable: [], // Always via /api/cycles
    minReadRole: 'counselor',
    minWriteRole: 'super_admin',
    regionCol: null,
  },
  cycle_members: {
    columns: ['cycle_id', 'client_id', 'region_id', 'dept_snapshot', 'station_snapshot',
      'joined_on', 'left_on', 'status', 'carried_over', 'created_at'],
    writable: ['status', 'dept_snapshot', 'station_snapshot', 'left_on', 'carried_over'],
    minReadRole: 'counselor',
    minWriteRole: 'manager',
    regionCol: 'region_id',
    cycleProtected: true,
  },
  v_cycle_progress: {
    columns: ['cycle_id', 'region_id', 'program_key', 'name', 'start_date', 'end_date', 'status',
      'active_members', 'carried_over_count', 'counseled_members', 'total_records'],
    writable: [],
    minReadRole: 'counselor',
    minWriteRole: 'super_admin',
    regionCol: null,
  },
  file_objects: {
    columns: ['id', 'cycle_id', 'client_id', 'region_id', 'owner_id', 'bucket_type', 'r2_key',
      'legacy_bucket', 'legacy_path', 'original_name', 'mime_type', 'bytes', 'sha256',
      'archived_at', 'archive_batch_id', 'created_at'],
    writable: [],
    minReadRole: 'counselor',
    minWriteRole: 'super_admin',
    regionCol: null,
  },
};

function buildSelectParam(spec, rawSelect) {
  const s = String(rawSelect || '*').trim();
  if (!s || s === '*') return spec.columns.join(',');
  const parts = s.split(',').map(x => x.trim()).filter(Boolean);
  const out = [];
  for (const p of parts) {
    if (!IDENT_RE.test(p) || !spec.columns.includes(p)) {
      throw Object.assign(new Error(`허용되지 않는 컬럼: ${p}`), { status: 400 });
    }
    out.push(p);
  }
  return out.join(',') || spec.columns.join(',');
}

function buildFilterParams(spec, filters, params) {
  let applied = 0;
  for (const f of (filters || [])) {
    if (!f || typeof f !== 'object') {
      throw Object.assign(new Error('잘못된 필터 항목입니다.'), { status: 400 });
    }
    if (f.op === 'or' && typeof f.expr === 'string') {
      const safeSegs = [];
      for (const seg of f.expr.split(',')) {
        const s = seg.trim();
        if (!s) continue;
        const m = s.match(/^([a-z_][a-z0-9_]*)\.(eq|neq|gt|gte|lt|lte|ilike|is)\.(.*)$/);
        if (!m) {
          throw Object.assign(new Error('유효하지 않은 OR 필터 표현식입니다.'), { status: 400 });
        }
        const [, col, op, val] = m;
        if (!spec.columns.includes(col) || /[()]/.test(val)) {
          throw Object.assign(new Error('허용되지 않는 OR 필터 조건입니다.'), { status: 400 });
        }
        if (op === 'is' && !['null', 'true', 'false'].includes(val)) {
          throw Object.assign(new Error('OR is 필터 값이 올바르지 않습니다.'), { status: 400 });
        }
        safeSegs.push(`${col}.${op}.${val}`);
      }
      if (!safeSegs.length) {
        throw Object.assign(new Error('유효하지 않은 OR 필터 표현식입니다.'), { status: 400 });
      }
      params.append('or', `(${safeSegs.join(',')})`);
      applied++;
      continue;
    }

    const col = f.col;
    if (!IDENT_RE.test(col) || !spec.columns.includes(col)) {
      throw Object.assign(new Error(`허용되지 않는 필터 컬럼: ${col}`), { status: 400 });
    }
    switch (f.op) {
      case 'eq': params.append(col, `eq.${f.val}`); applied++; break;
      case 'neq': params.append(col, `neq.${f.val}`); applied++; break;
      case 'gt': params.append(col, `gt.${f.val}`); applied++; break;
      case 'gte': params.append(col, `gte.${f.val}`); applied++; break;
      case 'lt': params.append(col, `lt.${f.val}`); applied++; break;
      case 'lte': params.append(col, `lte.${f.val}`); applied++; break;
      case 'ilike': params.append(col, `ilike.${f.val}`); applied++; break;
      case 'is':
        if (f.val === null) params.append(col, 'is.null');
        else if (f.val === true) params.append(col, 'is.true');
        else if (f.val === false) params.append(col, 'is.false');
        else throw Object.assign(new Error('is 필터는 null/true/false만 허용됩니다.'), { status: 400 });
        applied++;
        break;
      case 'not_is':
        if (f.val === null) params.append(col, 'not.is.null');
        else if (f.val === true) params.append(col, 'not.is.true');
        else if (f.val === false) params.append(col, 'not.is.false');
        else throw Object.assign(new Error('not.is 필터는 null/true/false만 허용됩니다.'), { status: 400 });
        applied++;
        break;
      case 'not_eq': params.append(col, `not.eq.${f.val}`); applied++; break;
      case 'not_ilike': params.append(col, `not.ilike.${f.val}`); applied++; break;
      case 'not_in': {
        const arr = Array.isArray(f.val) ? f.val : [];
        if (arr.length) {
          const quoted = arr.map(v => `"${String(v).replace(/"/g, '\\"')}"`).join(',');
          params.append(col, `not.in.(${quoted})`);
        }
        applied++;
        break;
      }
      case 'in': {
        const arr = Array.isArray(f.val) ? f.val : [];
        if (!arr.length) return { shortCircuitEmpty: true, applied };
        const quoted = arr.map(v => `"${String(v).replace(/"/g, '\\"')}"`).join(',');
        params.append(col, `in.(${quoted})`);
        applied++;
        break;
      }
      default:
        throw Object.assign(new Error(`지원하지 않는 연산자: ${f.op}`), { status: 400 });
    }
  }
  return { shortCircuitEmpty: false, applied };
}

function sanitizeWriteObject(spec, obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw Object.assign(new Error('잘못된 입력 객체입니다.'), { status: 400 });
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (spec.writable.includes(k)) out[k] = v;
  }
  return out;
}

async function validateBoardFiles(env, filesArr) {
  if (!Array.isArray(filesArr) || !filesArr.length) return;
  const paths = [...new Set(filesArr.map(f => String(f?.path || '')).filter(Boolean))];
  if (!paths.length) return;
  const quoted = paths.map(p => `"${p.replace(/"/g, '')}"`).join(',');
  const r = await sbFetch(
    env,
    `/rest/v1/file_objects?bucket_type=eq.board&or=(r2_key.in.(${quoted}),legacy_path.in.(${quoted}))&select=r2_key,legacy_path`,
    { useServiceRole: true }
  );
  const valid = new Set();
  for (const row of (Array.isArray(r.data) ? r.data : [])) {
    if (row.r2_key) valid.add(row.r2_key);
    if (row.legacy_path) valid.add(row.legacy_path);
  }
  for (const p of paths) {
    if (!valid.has(p)) {
      throw Object.assign(new Error('업로드가 확인되지 않은 게시판 파일 경로입니다.'), { status: 403 });
    }
  }
}

async function checkCycleWritable(env, cycleId) {
  if (!cycleId) return;
  const r = await sbFetch(
    env,
    `/rest/v1/program_cycles?id=eq.${encodeURIComponent(cycleId)}&select=id,name,status,unlock_until&limit=1`,
    { useServiceRole: true }
  );
  const c = Array.isArray(r.data) ? r.data[0] : null;
  if (!c) throw Object.assign(new Error('지정한 과업을 찾을 수 없습니다.'), { status: 400 });
  if (['closed', 'archived'].includes(c.status)) {
    const unlocked = c.unlock_until && new Date(c.unlock_until).getTime() > Date.now();
    if (!unlocked) {
      throw Object.assign(
        new Error(`CYCLE_LOCKED: 마감된 과업(${c.name})에는 기록을 추가하거나 수정할 수 없습니다.`),
        { status: 403 }
      );
    }
  }
}

export async function handleQuery(ctx, body, env) {
  const {
    table, action = 'select', select, filters = [], orders = [], limit, range,
    values, single = false, maybeSingle = false, count = null, onConflict = null,
  } = body || {};

  const spec = TABLES[table];
  if (!spec) throw Object.assign(new Error(`접근할 수 없는 테이블입니다: ${table}`), { status: 403 });

  if (action === 'select') {
    if (!hasMinRole(ctx.user.role, spec.minReadRole)) {
      throw Object.assign(new Error('조회 권한이 없습니다.'), { status: 403 });
    }
    const params = new URLSearchParams();
    params.set('select', buildSelectParam(spec, select));
    const { shortCircuitEmpty } = buildFilterParams(spec, filters, params);
    if (shortCircuitEmpty) {
      if (single) throw Object.assign(new Error('대상을 찾을 수 없습니다.'), { status: 404 });
      return { data: maybeSingle ? null : [], count: count === 'exact' ? 0 : null };
    }

    if (Array.isArray(orders) && orders.length) {
      const oList = [];
      for (const o of orders) {
        if (!o || !IDENT_RE.test(o.col) || !spec.columns.includes(o.col)) {
          throw Object.assign(new Error(`정렬할 수 없는 컬럼: ${o?.col}`), { status: 400 });
        }
        oList.push(`${o.col}.${o.ascending === false ? 'desc' : 'asc'}`);
      }
      params.set('order', oList.join(','));
    }

    const headers = {};
    if (count === 'exact') headers['Prefer'] = 'count=exact';
    if (range && typeof range.from === 'number' && typeof range.to === 'number') {
      const from = Math.max(0, Math.floor(range.from));
      const to = Math.min(from + 999, Math.max(from, Math.floor(range.to)));
      headers['Range-Unit'] = 'items';
      headers['Range'] = `${from}-${to}`;
    } else if (typeof limit === 'number' && limit > 0) {
      params.set('limit', String(Math.min(5000, Math.floor(limit))));
    } else if (single || maybeSingle) {
      params.set('limit', '2');
    }

    // Use user's RLS accessToken so PostgreSQL private.accessible_regions() enforces exact DB RLS!
    const r = await sbFetch(env, `/rest/v1/${table}?${params.toString()}`, {
      token: ctx.accessToken,
      headers,
    });
    if (!r.ok) {
      throw Object.assign(new Error(r.data?.message || r.data?.hint || '데이터 조회 실패'), { status: r.status || 400 });
    }

    let exactCount = null;
    if (count === 'exact') {
      const cr = r.headers.get('content-range') || '';
      const m = cr.match(/\/(\d+)$/);
      if (m) exactCount = Number(m[1]);
    }
    const rows = Array.isArray(r.data) ? r.data : [];
    if (single) {
      if (rows.length !== 1) throw Object.assign(new Error('정확히 1건이 조회되지 않았습니다.'), { status: 404 });
      return { data: rows[0], count: exactCount };
    }
    if (maybeSingle) {
      return { data: rows[0] || null, count: exactCount };
    }
    return { data: rows, count: exactCount };
  }

  // Mutations
  if (!hasMinRole(ctx.user.role, spec.minWriteRole)) {
    throw Object.assign(new Error('쓰기 권한이 없습니다.'), { status: 403 });
  }
  if (!spec.writable.length) {
    throw Object.assign(new Error('이 테이블은 전용 API로만 변경할 수 있습니다.'), { status: 403 });
  }

  if (action === 'insert' || action === 'upsert') {
    const arr = Array.isArray(values) ? values : [values];
    const cleanRows = arr.map(row => {
      const clean = sanitizeWriteObject(spec, row);
      if (table === 'form_records' || table === 'board_posts' || table === 'board_replies') {
        clean.author_id = ctx.user.id;
        if (!clean.author_name) clean.author_name = ctx.user.name;
      }
      if (table === 'clients' && !ctx.isSuperAdmin && clean.region_id && !ctx.regionSet.has(clean.region_id)) {
        throw Object.assign(new Error('담당 권역 밖의 내담자는 등록할 수 없습니다.'), { status: 403 });
      }
      if (spec.regionCol && clean[spec.regionCol] && !ctx.isSuperAdmin && !ctx.regionSet.has(clean[spec.regionCol])) {
        throw Object.assign(new Error('담당 권역 밖의 데이터를 저장할 수 없습니다.'), { status: 403 });
      }
      return clean;
    });

    if (spec.cycleProtected) {
      const cids = [...new Set(cleanRows.map(x => x.cycle_id).filter(Boolean))];
      for (const cid of cids) await checkCycleWritable(env, cid);
    }
    if (table === 'board_posts' || table === 'board_replies') {
      for (const row of cleanRows) {
        if (row.files) await validateBoardFiles(env, row.files);
      }
    }

    const params = new URLSearchParams();
    if (onConflict && action === 'upsert') {
      const cols = String(onConflict).split(',').map(s => s.trim()).filter(c => IDENT_RE.test(c) && spec.columns.includes(c));
      if (cols.length) params.set('on_conflict', cols.join(','));
    }
    if (select) params.set('select', buildSelectParam(spec, select));

    const prefer = ['return=representation'];
    if (action === 'upsert') prefer.push('resolution=merge-duplicates');

    const r = await sbFetch(env, `/rest/v1/${table}${params.toString() ? `?${params.toString()}` : ''}`, {
      method: 'POST',
      token: ctx.accessToken,
      headers: { Prefer: prefer.join(',') },
      body: Array.isArray(values) ? cleanRows : cleanRows[0],
    });
    if (!r.ok) {
      throw Object.assign(new Error(r.data?.message || '저장에 실패했습니다.'), { status: r.status === 403 ? 403 : 400 });
    }
    const data = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []);
    if (single) return { data: data[0] || null };
    if (maybeSingle) return { data: data[0] || null };
    return { data };
  }

  if (action === 'update') {
    const clean = sanitizeWriteObject(spec, values);
    if (!Object.keys(clean).length) throw Object.assign(new Error('수정할 값이 없습니다.'), { status: 400 });
    if (table === 'form_records' && !ctx.isSuperAdmin && ctx.user.role !== 'manager') {
      delete clean.author_id;
    }
    if (spec.regionCol && clean[spec.regionCol] && !ctx.isSuperAdmin && !ctx.regionSet.has(clean[spec.regionCol])) {
      throw Object.assign(new Error('담당 권역 밖으로 데이터를 이동할 수 없습니다.'), { status: 403 });
    }
    if ((table === 'board_posts' || table === 'board_replies') && clean.files) {
      await validateBoardFiles(env, clean.files);
    }
    if (spec.cycleProtected && clean.cycle_id) await checkCycleWritable(env, clean.cycle_id);

    const params = new URLSearchParams();
    const { shortCircuitEmpty, applied } = buildFilterParams(spec, filters, params);
    if (shortCircuitEmpty) return { data: [] };
    if (!applied) throw Object.assign(new Error('수정 대상 조건이 필요합니다.'), { status: 400 });
    if (select) params.set('select', buildSelectParam(spec, select));

    const r = await sbFetch(env, `/rest/v1/${table}?${params.toString()}`, {
      method: 'PATCH',
      token: ctx.accessToken,
      headers: { Prefer: 'return=representation' },
      body: clean,
    });
    if (!r.ok) {
      throw Object.assign(new Error(r.data?.message || '수정하지 못했습니다.'), { status: r.status === 403 ? 403 : 400 });
    }
    const data = Array.isArray(r.data) ? r.data : [];
    if (single) return { data: data[0] || null };
    if (maybeSingle) return { data: data[0] || null };
    return { data };
  }

  if (action === 'delete') {
    if (spec.noDirectDelete) {
      throw Object.assign(new Error('기록은 직접 삭제할 수 없으며 휴지통 기능만 허용됩니다.'), { status: 403 });
    }
    if (table === 'clients' && !ctx.isSuperAdmin) {
      throw Object.assign(new Error('내담자 삭제는 delete_client RPC만 허용됩니다.'), { status: 403 });
    }
    const params = new URLSearchParams();
    const { shortCircuitEmpty, applied } = buildFilterParams(spec, filters, params);
    if (shortCircuitEmpty) return { data: [] };
    if (!applied) throw Object.assign(new Error('삭제 조건이 필요합니다.'), { status: 400 });

    const r = await sbFetch(env, `/rest/v1/${table}?${params.toString()}`, {
      method: 'DELETE',
      token: ctx.accessToken,
      headers: { Prefer: 'return=representation' },
    });
    if (!r.ok) {
      throw Object.assign(new Error(r.data?.message || '삭제하지 못했습니다.'), { status: r.status === 403 ? 403 : 400 });
    }
    return { data: Array.isArray(r.data) ? r.data : [] };
  }

  throw Object.assign(new Error(`지원하지 않는 작업: ${action}`), { status: 400 });
}

const RPC_WHITELIST = {
  trash_record: { minRole: 'counselor', args: ['p_id'] },
  trash_records: { minRole: 'manager', args: ['p_ids'] },
  restore_record: { minRole: 'manager', args: ['p_id'] },
  purge_record: { minRole: 'manager', args: ['p_id'] },
  purge_trash: { minRole: 'super_admin', args: ['p_days'] },
  delete_client: { minRole: 'manager', args: ['p_id'] },
  survey_counsel_people: { minRole: 'counselor', args: ['p_form_ids', 'p_from', 'p_to'] },
};

export async function handleRpc(ctx, fnName, args, env) {
  const spec = RPC_WHITELIST[fnName];
  if (!spec) throw Object.assign(new Error(`허용되지 않는 RPC입니다: ${fnName}`), { status: 403 });
  if (!hasMinRole(ctx.user.role, spec.minRole)) {
    throw Object.assign(new Error('이 작업을 실행할 권한이 없습니다.'), { status: 403 });
  }
  const cleanArgs = {};
  for (const k of spec.args) {
    if (args && k in args) cleanArgs[k] = args[k];
  }
  const r = await sbFetch(env, `/rest/v1/rpc/${fnName}`, {
    method: 'POST',
    token: ctx.accessToken,
    body: cleanArgs,
  });
  if (!r.ok) {
    throw Object.assign(new Error(r.data?.message || '요청 처리 실패'), { status: r.status === 403 ? 403 : 400 });
  }
  return { data: r.data };
}
