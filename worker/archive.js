// Regional Archive Vault (보관함): Super Admin & Scoped Manager R2 File Browser, Preview, Upload & Reclassify
import { sbFetch, writeAudit, writeSysLog } from './supabase.js';
import { expandRegionSubtree } from './auth.js';

const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;
const ALLOWED_ARCHIVE_EXTS = new Set([
  'jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'heic',
  'pdf', 'hwp', 'hwpx', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'zip', 'html', 'htm',
]);

async function sha256Hex(buf) {
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function sanitizeSearch(raw) {
  return String(raw || '').replace(/[*(),%\\]/g, ' ').trim().slice(0, 80);
}

function extMime(ext, fallback) {
  const map = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
    bmp: 'image/bmp', pdf: 'application/pdf', hwp: 'application/x-hwp', hwpx: 'application/haansofthwpx',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xls: 'application/vnd.ms-excel', doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    txt: 'text/plain', csv: 'text/csv', zip: 'application/zip', html: 'text/html', htm: 'text/html',
  };
  return map[ext] || fallback || 'application/octet-stream';
}

function resolveRequestedRegionIds(ctx, requestedRegionId) {
  if (!requestedRegionId) {
    return ctx.isSuperAdmin ? null : ctx.regionIds;
  }
  if (requestedRegionId === 'UNASSIGNED') {
    if (!ctx.isSuperAdmin) {
      throw Object.assign(new Error('미분류 보관함은 최종관리자만 조회할 수 있습니다.'), { status: 403 });
    }
    return 'UNASSIGNED';
  }
  if (!/^[0-9a-f-]{36}$/i.test(requestedRegionId)) {
    throw Object.assign(new Error('유효하지 않은 지역 ID입니다.'), { status: 400 });
  }
  const expanded = expandRegionSubtree(ctx.allRegions, [requestedRegionId]);
  if (!ctx.isSuperAdmin) {
    const allowed = expanded.filter(id => ctx.regionSet.has(id));
    if (!allowed.length) {
      throw Object.assign(new Error('담당 권역 밖의 보관함은 조회할 수 없습니다.'), { status: 403 });
    }
    return allowed;
  }
  return expanded;
}

function buildArchiveFilters(ctx, searchParams) {
  const filters = [];
  const scopeIds = resolveRequestedRegionIds(ctx, searchParams.get('region_id') || '');
  if (scopeIds === 'UNASSIGNED') {
    filters.push('region_id=is.null');
  } else if (Array.isArray(scopeIds)) {
    if (!scopeIds.length) return null; // empty scope
    filters.push(`region_id=in.(${scopeIds.join(',')})`);
  }

  const bucketType = String(searchParams.get('bucket_type') || '').trim();
  if (bucketType && ['report', 'board', 'comp_test', 'template', 'archive', 'other'].includes(bucketType)) {
    filters.push(`bucket_type=eq.${encodeURIComponent(bucketType)}`);
  }

  const linkStatus = String(searchParams.get('link_status') || '').trim();
  if (linkStatus && ['linked', 'unlinked', 'matched'].includes(linkStatus)) {
    filters.push(`link_status=eq.${encodeURIComponent(linkStatus)}`);
  }

  const cycleId = String(searchParams.get('cycle_id') || '').trim();
  if (cycleId && /^[0-9a-f-]{36}$/i.test(cycleId)) {
    filters.push(`cycle_id=eq.${encodeURIComponent(cycleId)}`);
  }

  const fileCat = String(searchParams.get('file_cat') || '').trim();
  if (fileCat === 'image') {
    filters.push('mime_type=like.image/*');
  } else if (fileCat === 'pdf') {
    filters.push('mime_type=eq.application/pdf');
  } else if (fileCat === 'hwp') {
    filters.push('or=(original_name.ilike.*.hwp,original_name.ilike.*.hwpx)');
  } else if (fileCat === 'etc') {
    filters.push('and=(mime_type.not.like.image/*,mime_type.neq.application/pdf,original_name.not.ilike.*.hwp,original_name.not.ilike.*.hwpx)');
  }

  const q = sanitizeSearch(searchParams.get('q'));
  if (q) {
    filters.push(`or=(original_name.ilike.*${encodeURIComponent(q)}*,notes.ilike.*${encodeURIComponent(q)}*)`);
  }

  return filters;
}

export async function handleArchiveList(ctx, url, env) {
  const filters = buildArchiveFilters(ctx, url.searchParams);
  if (filters === null) {
    return { files: [], total: 0, summary: { total_files: 0, total_bytes: 0, orig_bytes: 0, by_bucket: {}, unlinked_count: 0 } };
  }

  const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 60), 1), 200);
  const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);
  const filterQs = filters.length ? '&' + filters.join('&') : '';

  const sel = 'id,cycle_id,client_id,region_id,hq_name,bucket_type,source_folder,link_status,r2_key,original_name,mime_type,bytes,orig_bytes,notes,created_at';
  const res = await sbFetch(
    env,
    `/rest/v1/file_objects?select=${sel}${filterQs}&order=created_at.desc,id.desc&limit=${limit}&offset=${offset}`,
    { useServiceRole: true, headers: { Prefer: 'count=exact' } }
  );
  if (!res.ok) throw new Error(res.data?.message || '보관함 목록 조회 실패');

  const cr = res.headers?.get('content-range') || '';
  const total = Number((cr.split('/')[1] || '').trim()) || (Array.isArray(res.data) ? res.data.length : 0);
  const files = Array.isArray(res.data) ? res.data : [];

  let summary = null;
  if (url.searchParams.get('with_summary') === '1') {
    // Aggregate summary across entire visible manager/super_admin scope (without bucket/q filter so top cards show full KPI)
    const baseScopeFilters = [];
    if (!ctx.isSuperAdmin) {
      baseScopeFilters.push(`region_id=in.(${ctx.regionIds.join(',')})`);
    }
    const baseQs = baseScopeFilters.length ? '&' + baseScopeFilters.join('&') : '';
    const aggRows = [];
    let pageOff = 0;
    while (pageOff < 10000) {
      const sRes = await sbFetch(
        env,
        `/rest/v1/file_objects?select=bucket_type,link_status,bytes,orig_bytes,region_id${baseQs}&order=id&limit=1000&offset=${pageOff}`,
        { useServiceRole: true }
      );
      const chunk = Array.isArray(sRes.data) ? sRes.data : [];
      aggRows.push(...chunk);
      if (chunk.length < 1000) break;
      pageOff += 1000;
    }
    const byBucket = {};
    let totBytes = 0, origBytes = 0, unlinkedCount = 0, unassignedCount = 0;
    for (const r of aggRows) {
      byBucket[r.bucket_type] = (byBucket[r.bucket_type] || 0) + 1;
      totBytes += Number(r.bytes || 0);
      origBytes += Number(r.orig_bytes || r.bytes || 0);
      if (r.link_status === 'unlinked') unlinkedCount++;
      if (!r.region_id) unassignedCount++;
    }
    summary = {
      total_files: aggRows.length,
      total_bytes: totBytes,
      orig_bytes: origBytes,
      by_bucket: byBucket,
      unlinked_count: unlinkedCount,
      unassigned_count: ctx.isSuperAdmin ? unassignedCount : 0,
    };
  }

  return { files, total, limit, offset, ...(summary ? { summary } : {}) };
}

export async function handleArchiveFileUrl(ctx, fileId, download, env, signUrlFn, executionCtx = null) {
  const fRes = await sbFetch(
    env,
    `/rest/v1/file_objects?id=eq.${encodeURIComponent(fileId)}&select=id,region_id,r2_key,bucket_type,original_name,mime_type,client_id&limit=1`,
    { useServiceRole: true }
  );
  const row = Array.isArray(fRes.data) ? fRes.data[0] : null;
  if (!row) throw Object.assign(new Error('보관함 파일을 찾을 수 없습니다.'), { status: 404 });

  if (!ctx.isSuperAdmin) {
    if (!row.region_id || !ctx.regionSet.has(row.region_id)) {
      throw Object.assign(new Error('담당 권역의 보관함 파일만 열람할 수 있습니다.'), { status: 403 });
    }
  }

  const ttl = 300;
  // Pass filename for download or safe viewer title; active HTML/SVG is still forced attachment inside /api/files/raw
  const dlName = download ? (row.original_name || 'archive-file') : null;
  const url = await signUrlFn(row.r2_key, ttl, dlName);

  const p = writeAudit(env, {
    tableName: 'file_objects',
    recordId: row.id,
    action: download ? 'archive_download' : 'archive_view',
    actor: ctx.user,
    summary: `보관함 파일 ${download ? '다운로드' : '열람'}: ${row.original_name || row.r2_key} (${row.bucket_type})`,
  });
  if (executionCtx?.waitUntil) executionCtx.waitUntil(p);
  else p.catch(() => {});

  return { url, file: row };
}

export async function handleArchiveUpload(ctx, formData, env) {
  if (!env.R2) throw Object.assign(new Error('R2 스토리지 바인딩이 없습니다.'), { status: 500 });

  const files = formData.getAll('files').filter(f => f && typeof f.arrayBuffer === 'function').slice(0, 20);
  if (!files.length) throw Object.assign(new Error('업로드할 파일이 없습니다.'), { status: 400 });

  const rawRegion = String(formData.get('region_id') || '').trim();
  let regionId = /^[0-9a-f-]{36}$/i.test(rawRegion) ? rawRegion : null;
  if (!ctx.isSuperAdmin) {
    if (!regionId) regionId = ctx.directRegionIds[0] || null;
    if (!regionId || !ctx.regionSet.has(regionId)) {
      throw Object.assign(new Error('담당 권역 밖의 보관함에는 파일을 올릴 수 없습니다.'), { status: 403 });
    }
  }

  const rawBucket = String(formData.get('bucket_type') || 'archive').trim();
  const bucketType = ['report', 'comp_test', 'archive', 'other'].includes(rawBucket) ? rawBucket : 'archive';
  const rawLinkStatus = String(formData.get('link_status') || 'unlinked').trim();
  const linkStatus = ['linked', 'unlinked', 'matched'].includes(rawLinkStatus) ? rawLinkStatus : 'unlinked';
  const rawCycle = String(formData.get('cycle_id') || '').trim();
  const cycleId = /^[0-9a-f-]{36}$/i.test(rawCycle) ? rawCycle : null;
  const notes = String(formData.get('notes') || '').trim().slice(0, 300) || null;
  const sourceFolder = String(formData.get('source_folder') || 'manual_archive').trim().slice(0, 60);

  let hqName = String(formData.get('hq_name') || '').trim() || null;
  if (!hqName && regionId) {
    let cur = ctx.allRegions.find(r => r.id === regionId);
    while (cur && cur.parent_id) cur = ctx.allRegions.find(r => r.id === cur.parent_id);
    if (cur) hqName = cur.name;
  }

  const yyyymm = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 7).replace('-', '');
  const out = [];

  for (const f of files) {
    const orig = String(f.name || 'file').normalize('NFC');
    const ab = await f.arrayBuffer();
    if (ab.byteLength > MAX_ARCHIVE_BYTES) {
      throw Object.assign(new Error(`파일 크기 제한(25MB) 초과: ${orig}`), { status: 400 });
    }
    const ext = (orig.match(/\.([a-z0-9]+)$/i)?.[1] || 'bin').toLowerCase().slice(0, 8);
    if (!ALLOWED_ARCHIVE_EXTS.has(ext)) {
      throw Object.assign(new Error(`허용되지 않는 확장자: .${ext}`), { status: 400 });
    }
    const mime = extMime(ext, f.type);
    const sha256 = await sha256Hex(ab);
    const r2Key = `c/${cycleId || 'archive'}/${bucketType}/${yyyymm}/${crypto.randomUUID()}.${ext}`;

    await env.R2.put(r2Key, ab, {
      httpMetadata: { contentType: mime },
      customMetadata: { sha256, originalName: encodeURIComponent(orig) },
    });

    const ins = await sbFetch(env, '/rest/v1/file_objects', {
      method: 'POST', useServiceRole: true, headers: { Prefer: 'return=representation' },
      body: {
        cycle_id: cycleId,
        region_id: regionId,
        hq_name: hqName,
        owner_id: ctx.user.id,
        bucket_type: bucketType,
        source_folder: sourceFolder,
        link_status: linkStatus,
        r2_key: r2Key,
        original_name: orig,
        mime_type: mime,
        bytes: ab.byteLength,
        orig_bytes: ab.byteLength,
        sha256,
        notes,
        archived_at: bucketType === 'archive' ? new Date().toISOString() : null,
      },
    });
    if (!ins.ok || !Array.isArray(ins.data) || !ins.data[0]) {
      await env.R2.delete(r2Key).catch(() => {});
      throw new Error(ins.data?.message || '보관함 메타데이터 저장 실패');
    }
    out.push(ins.data[0]);
  }

  await writeSysLog(env, {
    actor: ctx.user.name,
    action: '보관함 파일 올림',
    target: hqName || '미분류',
    detail: `${out.length}개 (${bucketType})`,
  });

  return { ok: true, count: out.length, files: out };
}

export async function handleArchivePatch(ctx, fileId, body, env) {
  const fRes = await sbFetch(
    env,
    `/rest/v1/file_objects?id=eq.${encodeURIComponent(fileId)}&select=id,region_id,original_name&limit=1`,
    { useServiceRole: true }
  );
  const row = Array.isArray(fRes.data) ? fRes.data[0] : null;
  if (!row) throw Object.assign(new Error('파일을 찾을 수 없습니다.'), { status: 404 });

  if (!ctx.isSuperAdmin && (!row.region_id || !ctx.regionSet.has(row.region_id))) {
    throw Object.assign(new Error('담당 권역의 파일만 수정할 수 있습니다.'), { status: 403 });
  }

  const patch = {};
  if ('region_id' in body) {
    const nextReg = body.region_id ? String(body.region_id).trim() : null;
    if (nextReg && !/^[0-9a-f-]{36}$/i.test(nextReg)) {
      throw Object.assign(new Error('유효한 지역 ID가 아닙니다.'), { status: 400 });
    }
    if (!ctx.isSuperAdmin && (!nextReg || !ctx.regionSet.has(nextReg))) {
      throw Object.assign(new Error('담당 권역 밖으로 파일을 이동할 수 없습니다.'), { status: 403 });
    }
    patch.region_id = nextReg;
    if (nextReg) {
      let cur = ctx.allRegions.find(r => r.id === nextReg);
      while (cur && cur.parent_id) cur = ctx.allRegions.find(r => r.id === cur.parent_id);
      patch.hq_name = cur ? cur.name : null;
    } else {
      patch.hq_name = '미분류';
    }
  }
  if ('notes' in body) {
    patch.notes = String(body.notes || '').trim().slice(0, 300) || null;
  }
  if (!Object.keys(patch).length) return { ok: true, file: row };

  const upd = await sbFetch(env, `/rest/v1/file_objects?id=eq.${encodeURIComponent(fileId)}`, {
    method: 'PATCH', useServiceRole: true, headers: { Prefer: 'return=representation' }, body: patch,
  });
  if (!upd.ok) throw new Error(upd.data?.message || '보관함 수정 실패');

  await writeAudit(env, {
    tableName: 'file_objects', recordId: fileId, action: 'update', actor: ctx.user,
    summary: `보관함 파일 정보 변경: ${row.original_name || fileId}`,
  });
  return { ok: true, file: Array.isArray(upd.data) ? upd.data[0] : row };
}

export async function handleArchiveDelete(ctx, fileId, env) {
  const fRes = await sbFetch(
    env,
    `/rest/v1/file_objects?id=eq.${encodeURIComponent(fileId)}&select=id,cycle_id,region_id,r2_key,original_name,bucket_type&limit=1`,
    { useServiceRole: true }
  );
  const row = Array.isArray(fRes.data) ? fRes.data[0] : null;
  if (!row) throw Object.assign(new Error('파일을 찾을 수 없습니다.'), { status: 404 });

  if (!ctx.isSuperAdmin && (!row.region_id || !ctx.regionSet.has(row.region_id))) {
    throw Object.assign(new Error('담당 권역의 파일만 삭제할 수 있습니다.'), { status: 403 });
  }
  if (row.bucket_type === 'comp_test' || row.bucket_type === 'report') {
    throw Object.assign(new Error('상담·종합검사에 연결된 파일은 해당 기록/검사 화면에서 삭제해 주세요.'), { status: 400 });
  }

  const delDb = await sbFetch(env, `/rest/v1/file_objects?id=eq.${encodeURIComponent(fileId)}`, {
    method: 'DELETE', useServiceRole: true,
  });
  if (!delDb.ok) throw new Error(delDb.data?.message || '보관함 삭제 실패');
  if (env.R2 && row.r2_key) await env.R2.delete(row.r2_key).catch(() => {});

  await writeAudit(env, {
    tableName: 'file_objects', recordId: fileId, action: 'delete', actor: ctx.user,
    summary: `보관함 파일 삭제: ${row.original_name || row.r2_key}`,
  });
  return { ok: true };
}
