// Multi-Year Program Cycles Management API (Simony 1.0 Single-Tenant)
import { sbFetch, writeAudit, writeSysLog } from './supabase.js';
import { expandRegionSubtree, canManageRegion, hasMinRole } from './auth.js';

export async function listCycles(ctx, env) {
  const [cRes, pRes, uRecRes, uStRes] = await Promise.all([
    sbFetch(env, '/rest/v1/program_cycles?select=*&order=start_date.desc,created_at.desc', { useServiceRole: true }),
    sbFetch(env, '/rest/v1/v_cycle_progress?select=*', { useServiceRole: true }),
    sbFetch(env, '/rest/v1/form_records?cycle_id=is.null&select=id', {
      useServiceRole: true, headers: { Prefer: 'count=exact', Range: '0-0' },
    }),
    sbFetch(env, '/rest/v1/simple_tests?cycle_id=is.null&select=id', {
      useServiceRole: true, headers: { Prefer: 'count=exact', Range: '0-0' },
    }),
  ]);

  let cycles = Array.isArray(cRes.data) ? cRes.data : [];
  if (!ctx.isSuperAdmin) {
    cycles = cycles.filter(c => !c.region_id || ctx.regionSet.has(c.region_id));
  }

  const progById = new Map();
  for (const p of (Array.isArray(pRes.data) ? pRes.data : [])) {
    progById.set(p.cycle_id, p);
  }

  const parseCnt = hdr => {
    const m = String(hdr || '').match(/\/(\d+)$/);
    return m ? Number(m[1]) : 0;
  };
  const unassignedCount = parseCnt(uRecRes.headers?.get('content-range'))
    + parseCnt(uStRes.headers?.get('content-range'));

  return {
    cycles: cycles.map(c => ({ ...c, progress: progById.get(c.id) || null })),
    unassigned_count: unassignedCount,
  };
}

export async function createCycle(ctx, body, env) {
  if (!hasMinRole(ctx.user.role, 'manager')) {
    throw Object.assign(new Error('과업을 생성할 권한이 없습니다.'), { status: 403 });
  }

  const regionId = body.region_id ? String(body.region_id).trim() : null;
  if (!ctx.isSuperAdmin) {
    if (!regionId) {
      throw Object.assign(new Error('전사 공통 과업은 최종관리자만 개설할 수 있습니다.'), { status: 403 });
    }
    const chk = canManageRegion(ctx, regionId);
    if (!chk.ok) throw Object.assign(new Error(chk.msg), { status: 403 });
  }

  const name = String(body.name || '').trim();
  const programKey = String(body.program_key || 'default').trim().replace(/[^a-z0-9_-]/gi, '') || 'default';
  const startDate = String(body.start_date || '').trim();
  const endDate = String(body.end_date || '').trim();
  const status = ['draft', 'active'].includes(body.status) ? body.status : 'active';
  const prevCycleId = body.prev_cycle_id ? String(body.prev_cycle_id).trim() : null;

  if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    throw Object.assign(new Error('과업명, 시작일(YYYY-MM-DD), 종료일(YYYY-MM-DD)을 올바르게 입력해 주세요.'), { status: 400 });
  }
  if (endDate < startDate) {
    throw Object.assign(new Error('종료일은 시작일보다 빠를 수 없습니다.'), { status: 400 });
  }

  let targets = body.targets && typeof body.targets === 'object'
    ? body.targets
    : { screening_pct: 100, indepth_min: 4, session_scope: 'cycle' };

  if (prevCycleId) {
    const pr = await sbFetch(env, `/rest/v1/program_cycles?id=eq.${encodeURIComponent(prevCycleId)}&select=id,region_id,targets&limit=1`, { useServiceRole: true });
    const prevCyc = Array.isArray(pr.data) ? pr.data[0] : null;
    if (!prevCyc) throw Object.assign(new Error('직전 과업을 찾을 수 없습니다.'), { status: 404 });
    if (!ctx.isSuperAdmin) {
      if (!prevCyc.region_id || !ctx.regionSet.has(prevCyc.region_id)) {
        throw Object.assign(new Error('다른 권역 또는 전사 공통 과업을 승계·변경할 권한이 없습니다.'), { status: 403 });
      }
    }
    if (!body.targets && prevCyc.targets) targets = prevCyc.targets;
  }

  const insRes = await sbFetch(env, '/rest/v1/program_cycles', {
    method: 'POST',
    useServiceRole: true,
    headers: { Prefer: 'return=representation' },
    body: {
      region_id: regionId,
      program_key: programKey,
      name,
      start_date: startDate,
      end_date: endDate,
      status,
      targets,
      created_by: ctx.user.id,
    },
  });
  if (!insRes.ok || !Array.isArray(insRes.data) || !insRes.data[0]) {
    const msg = insRes.data?.message || insRes.data?.details || '과업을 만들지 못했습니다.';
    throw Object.assign(new Error(msg), { status: 400 });
  }
  const cycle = insRes.data[0];

  // Auto-seed cycle_members from active clients in region scope (paginated for 5,500+ rows)
  let scopeIds = null;
  if (regionId) {
    scopeIds = expandRegionSubtree(ctx.allRegions, [regionId]);
  }
  const activeClients = [];
  for (let offset = 0; offset < 50000; offset += 1000) {
    const p = new URLSearchParams();
    p.set('select', 'id,region_id,extra,status,created_at');
    p.set('status', 'in.(재직,휴직)');
    if (scopeIds) p.set('region_id', `in.(${scopeIds.join(',')})`);
    p.set('order', 'id.asc');
    const cr = await sbFetch(env, `/rest/v1/clients?${p.toString()}`, {
      useServiceRole: true,
      headers: { 'Range-Unit': 'items', Range: `${offset}-${offset + 999}` },
    });
    const rows = Array.isArray(cr.data) ? cr.data : [];
    activeClients.push(...rows);
    if (rows.length < 1000) break;
  }

  // Carry-over detection from previous cycle (or recent indepth/emergency/high-risk)
  const carriedSet = new Set();
  if (body.carry_over_indepth !== false && activeClients.length) {
    const fRes = await sbFetch(env, '/rest/v1/forms?select=id,slug,title', { useServiceRole: true });
    const carryFormIds = (Array.isArray(fRes.data) ? fRes.data : [])
      .filter(f => /indepth|emergency|심층|긴급/i.test(`${f.slug} ${f.title}`))
      .map(f => f.id);

    if (carryFormIds.length && prevCycleId) {
      for (let offset = 0; offset < 20000; offset += 1000) {
        const rr = await sbFetch(
          env,
          `/rest/v1/form_records?cycle_id=eq.${encodeURIComponent(prevCycleId)}&form_id=in.(${carryFormIds.join(',')})&client_id=not.is.null&select=client_id`,
          { useServiceRole: true, headers: { 'Range-Unit': 'items', Range: `${offset}-${offset + 999}` } }
        );
        const rows = Array.isArray(rr.data) ? rr.data : [];
        for (const r of rows) if (r.client_id) carriedSet.add(r.client_id);
        if (rows.length < 1000) break;
      }
    }
    if (prevCycleId) {
      const hr = await sbFetch(
        env,
        `/rest/v1/simple_tests?cycle_id=eq.${encodeURIComponent(prevCycleId)}&client_id=not.is.null&or=(suicide_risk.gte.1,ptsd_score.gte.6,dep_score.gte.3)&select=client_id&limit=5000`,
        { useServiceRole: true }
      );
      for (const x of (Array.isArray(hr.data) ? hr.data : [])) {
        if (x.client_id) carriedSet.add(x.client_id);
      }
    }
  }

  let memberCount = 0;
  if (body.copy_active_clients !== false && activeClients.length) {
    const memberRows = activeClients.map(c => ({
      cycle_id: cycle.id,
      client_id: c.id,
      region_id: c.region_id,
      dept_snapshot: c.extra?.dept_full || c.extra?.department || null,
      station_snapshot: c.extra?.department || null,
      joined_on: c.created_at ? String(c.created_at).slice(0, 10) : startDate,
      status: 'active',
      carried_over: carriedSet.has(c.id),
    }));
    for (let i = 0; i < memberRows.length; i += 500) {
      const chunk = memberRows.slice(i, i + 500);
      const mr = await sbFetch(env, '/rest/v1/cycle_members?on_conflict=cycle_id,client_id', {
        method: 'POST',
        useServiceRole: true,
        headers: { Prefer: 'resolution=merge-duplicates' },
        body: chunk,
      });
      if (!mr.ok) throw new Error(mr.data?.message || '대상자 명부 스냅샷 생성 실패');
      memberCount += chunk.length;
    }
  }

  // Optional previous cycle -> closing
  if (prevCycleId && body.close_prev_to_closing) {
    await sbFetch(env, `/rest/v1/program_cycles?id=eq.${encodeURIComponent(prevCycleId)}&status=eq.active`, {
      method: 'PATCH',
      useServiceRole: true,
      body: { status: 'closing', grace_until: body.grace_until || null },
    });
  }

  // Optional unassigned records backfill
  let assignedUnassigned = 0;
  if (body.assign_unassigned) {
    const resA = await assignUnassignedRecords(ctx, cycle.id, env, scopeIds);
    assignedUnassigned = resA.updated_records + resA.updated_tests + resA.updated_comp;
  }

  await writeAudit(env, {
    tableName: 'program_cycles',
    recordId: cycle.id,
    action: 'insert',
    actor: ctx.user,
    summary: `새 과업 개시: ${name} (${startDate}~${endDate}, 대상 ${memberCount}명, 이월 ${carriedSet.size}명)`,
  });
  await writeSysLog(env, { actor: ctx.user.name, action: '과업 개시', target: name, detail: `${memberCount}명` });

  return { ok: true, cycle, member_count: memberCount, carried_over_count: carriedSet.size, assigned_unassigned: assignedUnassigned };
}

export async function updateCycle(ctx, cycleId, body, env) {
  const cRes = await sbFetch(env, `/rest/v1/program_cycles?id=eq.${encodeURIComponent(cycleId)}&select=*&limit=1`, { useServiceRole: true });
  const existing = Array.isArray(cRes.data) ? cRes.data[0] : null;
  if (!existing) throw Object.assign(new Error('과업을 찾을 수 없습니다.'), { status: 404 });

  if (!ctx.isSuperAdmin) {
    if (!existing.region_id) throw Object.assign(new Error('전사 공통 과업은 최종관리자만 변경할 수 있습니다.'), { status: 403 });
    const chk = canManageRegion(ctx, existing.region_id);
    if (!chk.ok) throw Object.assign(new Error(chk.msg), { status: 403 });
  }

  const patch = {};
  if (body.action === 'unlock') {
    if (!ctx.isSuperAdmin) throw Object.assign(new Error('마감 잠금 해제는 최종관리자(대표님)만 가능합니다.'), { status: 403 });
    const reason = String(body.unlock_reason || '').trim();
    if (!reason) throw Object.assign(new Error('잠금 해제 사유를 반드시 입력해 주세요.'), { status: 400 });
    const hours = Math.min(72, Math.max(1, Number(body.hours || 24)));
    patch.unlock_until = new Date(Date.now() + hours * 3600 * 1000).toISOString();
    patch.unlock_reason = reason;
  } else {
    if (['closed', 'archived'].includes(existing.status) && !ctx.isSuperAdmin) {
      throw Object.assign(new Error('마감된 과업은 최종관리자만 변경할 수 있습니다.'), { status: 403 });
    }
    if (body.name) patch.name = String(body.name).trim();
    if (body.grace_until !== undefined) patch.grace_until = body.grace_until || null;
    if (body.targets && typeof body.targets === 'object') patch.targets = body.targets;
    if (body.status) {
      if (['closed', 'archived'].includes(existing.status)) {
        if (!(existing.status === 'closed' && body.status === 'archived')) {
          throw Object.assign(new Error('마감된 과업은 아카이브 전환만 가능합니다.'), { status: 400 });
        }
        patch.status = body.status;
      } else if (['draft', 'active', 'closing'].includes(body.status)) {
        patch.status = body.status;
      } else {
        throw Object.assign(new Error('과업 마감은 전용 마감(/close) 절차를 이용해 주세요.'), { status: 400 });
      }
    }
  }

  if (!Object.keys(patch).length) throw Object.assign(new Error('변경할 항목이 없습니다.'), { status: 400 });

  const upd = await sbFetch(env, `/rest/v1/program_cycles?id=eq.${encodeURIComponent(cycleId)}`, {
    method: 'PATCH', useServiceRole: true, headers: { Prefer: 'return=representation' }, body: patch,
  });
  if (!upd.ok) throw new Error(upd.data?.message || '과업 정보 수정 실패');

  await writeAudit(env, {
    tableName: 'program_cycles', recordId: cycleId, action: 'update', actor: ctx.user,
    summary: body.action === 'unlock'
      ? `임시 잠금해제 (${body.hours || 24}h): ${existing.name} — 사유: ${patch.unlock_reason}`
      : `과업 설정 수정: ${existing.name}`,
  });

  return { ok: true, cycle: Array.isArray(upd.data) ? upd.data[0] : existing };
}

export async function closeCycle(ctx, cycleId, env) {
  if (!hasMinRole(ctx.user.role, 'manager')) {
    throw Object.assign(new Error('과업 마감 권한이 없습니다.'), { status: 403 });
  }
  const cRes = await sbFetch(env, `/rest/v1/program_cycles?id=eq.${encodeURIComponent(cycleId)}&select=*&limit=1`, { useServiceRole: true });
  const existing = Array.isArray(cRes.data) ? cRes.data[0] : null;
  if (!existing) throw Object.assign(new Error('과업을 찾을 수 없습니다.'), { status: 404 });

  if (!ctx.isSuperAdmin) {
    if (!existing.region_id) throw Object.assign(new Error('전사 공통 과업 마감은 최종관리자만 실행할 수 있습니다.'), { status: 403 });
    const chk = canManageRegion(ctx, existing.region_id);
    if (!chk.ok) throw Object.assign(new Error(chk.msg), { status: 403 });
  }

  const rpc = await sbFetch(env, '/rest/v1/rpc/svc_close_cycle', {
    method: 'POST', useServiceRole: true, body: { p_cycle_id: cycleId, p_actor_id: ctx.user.id },
  });
  if (!rpc.ok) throw new Error(rpc.data?.message || '과업 마감 처리에 실패했습니다.');
  return rpc.data;
}

export async function assignUnassignedRecords(ctx, cycleId, env, scopeIds = null) {
  if (!hasMinRole(ctx.user.role, 'manager')) {
    throw Object.assign(new Error('공백기 기록 편입 권한이 없습니다.'), { status: 403 });
  }
  const cRes = await sbFetch(env, `/rest/v1/program_cycles?id=eq.${encodeURIComponent(cycleId)}&select=*&limit=1`, { useServiceRole: true });
  const cyc = Array.isArray(cRes.data) ? cRes.data[0] : null;
  if (!cyc) throw Object.assign(new Error('과업을 찾을 수 없습니다.'), { status: 404 });
  if (!['active', 'closing'].includes(cyc.status)) {
    throw Object.assign(new Error('진행 중이거나 마감유예 상태인 과업에만 공백기 기록을 편입할 수 있습니다.'), { status: 403 });
  }
  if (!ctx.isSuperAdmin) {
    if (!cyc.region_id) {
      throw Object.assign(new Error('전사 공통 과업의 공백기 일괄 편입은 최종관리자만 실행할 수 있습니다.'), { status: 403 });
    }
    const chk = canManageRegion(ctx, cyc.region_id);
    if (!chk.ok) throw Object.assign(new Error(chk.msg), { status: 403 });
  }

  const effectiveScope = scopeIds || (cyc.region_id ? expandRegionSubtree(ctx.allRegions, [cyc.region_id]) : null);
  const regionFilter = effectiveScope ? `&region_id=in.(${effectiveScope.join(',')})` : '';
  const startUtc = new Date(`${cyc.start_date}T00:00:00+09:00`).toISOString();
  const endUtc = new Date(`${cyc.end_date}T23:59:59+09:00`).toISOString();
  const dateFilter = `&created_at=gte.${encodeURIComponent(startUtc)}&created_at=lte.${encodeURIComponent(endUtc)}`;

  const [fr, st, ct] = await Promise.all([
    sbFetch(env, `/rest/v1/form_records?cycle_id=is.null${regionFilter}${dateFilter}`, {
      method: 'PATCH', useServiceRole: true, headers: { Prefer: 'return=representation' }, body: { cycle_id: cycleId },
    }),
    sbFetch(env, `/rest/v1/simple_tests?cycle_id=is.null${regionFilter}${dateFilter}`, {
      method: 'PATCH', useServiceRole: true, headers: { Prefer: 'return=representation' }, body: { cycle_id: cycleId },
    }),
    sbFetch(env, `/rest/v1/comp_tests?cycle_id=is.null${regionFilter}${dateFilter}`, {
      method: 'PATCH', useServiceRole: true, headers: { Prefer: 'return=representation' }, body: { cycle_id: cycleId },
    }),
  ]);
  const updatedRecords = Array.isArray(fr.data) ? fr.data.length : 0;
  const updatedTests = Array.isArray(st.data) ? st.data.length : 0;
  const updatedComp = Array.isArray(ct.data) ? ct.data.length : 0;

  if (updatedRecords + updatedTests + updatedComp > 0) {
    await writeAudit(env, {
      tableName: 'program_cycles', recordId: cycleId, action: 'update', actor: ctx.user,
      summary: `공백기 미귀속 기록 일괄 편입 → ${cyc.name}: 상담 ${updatedRecords}건, 간이검사 ${updatedTests}건, 종합검사 ${updatedComp}건`,
    });
  }
  return { ok: true, updated_records: updatedRecords, updated_tests: updatedTests, updated_comp: updatedComp };
}

export async function getCycleArchiveManifest(ctx, cycleId, env) {
  if (!ctx.isSuperAdmin) {
    throw Object.assign(new Error('아카이브 백업 목록은 최종관리자만 조회할 수 있습니다.'), { status: 403 });
  }
  const cRes = await sbFetch(env, `/rest/v1/program_cycles?id=eq.${encodeURIComponent(cycleId)}&select=id,region_id,name&limit=1`, { useServiceRole: true });
  const cyc = Array.isArray(cRes.data) ? cRes.data[0] : null;
  if (!cyc) throw Object.assign(new Error('과업을 찾을 수 없습니다.'), { status: 404 });
  const fRes = await sbFetch(
    env,
    `/rest/v1/file_objects?cycle_id=eq.${encodeURIComponent(cycleId)}&select=id,r2_key,legacy_bucket,legacy_path,original_name,mime_type,bytes,sha256,bucket_type,archived_at,created_at&order=created_at.desc&limit=5000`,
    { useServiceRole: true }
  );
  const files = Array.isArray(fRes.data) ? fRes.data : [];
  return {
    cycle_id: cycleId,
    cycle_name: cyc.name,
    file_count: files.length,
    total_bytes: files.reduce((s, f) => s + (f.bytes || 0), 0),
    files,
  };
}
