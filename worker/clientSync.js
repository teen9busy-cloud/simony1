// Client Roster Excel Template & Incremental Sync (SheetJS 0.20.3 + Formula-Injection Guard)
import * as XLSX from 'xlsx';
import { sbFetch, writeAudit, writeSysLog } from './supabase.js';
import { canManageRegion, expandRegionSubtree } from './auth.js';

const MAX_XLSX_BYTES = 5 * 1024 * 1024;
const MAX_ROWS = 15000;

const SIDO_PREFIX = /^(경상남도|경상북도|서울특별시|부산광역시|대구광역시|인천광역시|광주광역시|대전광역시|울산광역시|세종특별자치시|경기도|강원(특별자치)?도|충청남도|충청북도|전라남도|전북특별자치도|전라북도|제주특별자치도)$/;

const HEADER_ALIASES = {
  digital_id: ['디지털식별번호', '디지털식별', 'digital_id'],
  employee_no: ['사번', '직원번호', '사원번호', '군번', 'employee_no'],
  internal_id: ['개인식별아이디', '식별아이디', '개인아이디', '관리번호', 'internal_id'],
  name: ['이름', '성명', '성 명', 'name'],
  birth_date: ['생년월일', '생일', '출생일', 'birth', 'birth_date'],
  gender: ['성별', 'gender'],
  department: ['상세소속', '소속', '부서', '소속기관', '근무지', 'department'],
  rank: ['직급', '계급', 'rank'],
  duty: ['직무', '담당업무', '업무', 'duty'],
  status: ['재직상태', '상태', '재직', 'status'],
};

const clean = v => {
  const s = String(v ?? '').trim();
  return s || null;
};

const keyName = v => String(v ?? '').replace(/\s+/g, '');

function safeExportCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

function normGender(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (/^(남|남자|M|male)$/i.test(s)) return '남';
  if (/^(여|여자|F|female)$/i.test(s)) return '여';
  return s;
}

export function normalizeBirth(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date && !isNaN(v)) {
    const y = v.getFullYear(), m = String(v.getMonth() + 1).padStart(2, '0'), d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  if (typeof v === 'number' && v > 10000 && v < 70000) {
    // Excel serial date
    const dt = new Date(Math.round((v - 25569) * 86400 * 1000));
    if (!isNaN(dt)) return dt.toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  const digits = s.replace(/\D/g, '');
  if (digits.length === 8) return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  if (digits.length === 6) {
    const yy = Number(digits.slice(0, 2));
    const fullY = yy >= 30 ? 1900 + yy : 2000 + yy;
    return `${fullY}-${digits.slice(2, 4)}-${digits.slice(4, 6)}`;
  }
  return null;
}

function splitDept(text) {
  const parts = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { sido: null, station: null, team: null };
  let i = 0;
  const sido = SIDO_PREFIX.test(parts[0]) ? parts[i++] : null;
  const station = parts[i++] || null;
  const team = parts.slice(i).join(' ') || null;
  return { sido, station, team };
}

function normDept(v) {
  let t = String(v || '').replace(/\s+/g, '');
  if (!t) return '';
  t = t.replace(/^(경상남도|경남|창원시|창원)/, '');
  if (/인재개발원$/.test(t)) return '인재개발원';
  if (/소방본부$|^본부$/.test(t)) return '본부';
  return t.replace(/소방서$/, '');
}

function buildDeptIndex(regions, parentId) {
  const kids = regions.filter(r => r.parent_id === parentId);
  const idx = new Map();
  for (const k of kids) {
    idx.set(normDept(k.name), k);
    idx.set(String(k.name).replace(/\s+/g, ''), k);
  }
  return { idx, kids };
}

function findDeptRegion(deptIndex, deptText) {
  if (!deptText) return null;
  const { station } = splitDept(deptText);
  const key = normDept(station || deptText);
  if (deptIndex.idx.has(key)) return deptIndex.idx.get(key);
  const raw = String(deptText).replace(/\s+/g, '');
  if (deptIndex.idx.has(raw)) return deptIndex.idx.get(raw);
  for (const k of deptIndex.kids) {
    const n = normDept(k.name);
    if (n && (key.includes(n) || n.includes(key))) return k;
  }
  return null;
}

function mapHeaders(headerRow) {
  const map = {};
  headerRow.forEach((h, idx) => {
    const t = String(h || '').replace(/\s+/g, '').replace(/\(.*?\)/g, '');
    if (!t) return;
    for (const [key, names] of Object.entries(HEADER_ALIASES)) {
      if (map[key] !== undefined) continue;
      if (names.some(n => t === n.replace(/\s+/g, '') || t.includes(n.replace(/\s+/g, '')))) {
        map[key] = idx;
        break;
      }
    }
  });
  return map;
}

function parseRosterWorkbook(buf) {
  if (!buf || buf.byteLength > MAX_XLSX_BYTES) {
    throw Object.assign(new Error('엑셀 파일 크기는 5MB 이하여야 합니다.'), { status: 400 });
  }
  const wb = XLSX.read(buf, { type: 'array', cellFormula: false, cellHTML: false, cellDates: true });
  const sheetName = wb.SheetNames.includes('명부')
    ? '명부'
    : (wb.SheetNames.find(n => n !== '선택목록' && n !== '작성 안내') || wb.SheetNames[0]);
  if (!sheetName) throw Object.assign(new Error('엑셀 시트를 찾지 못했습니다.'), { status: 400 });

  const sheet = wb.Sheets[sheetName];
  const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
  if (aoa.length > MAX_ROWS) {
    throw Object.assign(new Error(`한 번에 최대 ${MAX_ROWS.toLocaleString()}행까지만 처리할 수 있습니다.`), { status: 400 });
  }

  let headerIdx = -1, map = null;
  for (let i = 0; i < Math.min(10, aoa.length); i++) {
    const m = mapHeaders(aoa[i] || []);
    if (m.name !== undefined && (m.employee_no !== undefined || m.internal_id !== undefined || m.digital_id !== undefined)) {
      headerIdx = i; map = m; break;
    }
  }
  if (!map) {
    throw Object.assign(new Error("헤더를 찾지 못했습니다. '이름'과 식별번호(개인식별아이디·디지털식별번호·사번) 열이 있는지 확인해 주세요."), { status: 400 });
  }

  const rows = [];
  for (let i = headerIdx + 1; i < aoa.length; i++) {
    const raw = aoa[i] || [];
    if (!raw.some(v => v !== null && v !== undefined && String(v).trim() !== '')) continue;
    const pick = k => (map[k] === undefined ? null : clean(raw[map[k]]));
    const rawDept = pick('department');
    const { station, team } = splitDept(rawDept);
    const personalId = pick('internal_id');
    const digitalId = pick('digital_id');
    const employeeNo = pick('employee_no');
    const idValue = personalId || digitalId || employeeNo;
    const birthRaw = map.birth_date === undefined ? null : raw[map.birth_date];

    const rec = {
      excel_row: i + 1,
      personal_id: personalId,
      digital_id: digitalId,
      employee_no: employeeNo,
      internal_id: idValue,
      dept_full: rawDept,
      station,
      team,
      name: pick('name'),
      gender: normGender(pick('gender')),
      department: station || rawDept,
      rank: pick('rank'),
      duty: pick('duty'),
      status: pick('status') || '재직',
      birth_date: normalizeBirth(birthRaw),
    };
    if (rec.name && /예시|지우고|↑/.test(rec.name)) continue;
    rows.push(rec);
  }
  return rows;
}

async function fetchExistingClients(env, scopeIds) {
  const all = [];
  for (let offset = 0; offset < 50000; offset += 1000) {
    const r = await sbFetch(
      env,
      `/rest/v1/clients?region_id=in.(${scopeIds.join(',')})&select=id,region_id,internal_id,personal_id,digital_id,employee_no,name,birth_date,gender,status,extra&order=id.asc`,
      { useServiceRole: true, headers: { 'Range-Unit': 'items', Range: `${offset}-${offset + 999}` } }
    );
    const rows = Array.isArray(r.data) ? r.data : [];
    all.push(...rows);
    if (rows.length < 1000) break;
  }
  return all;
}

async function buildSyncPlan(env, rows, regionId, regions, autoAssign) {
  const scopeIds = expandRegionSubtree(regions, [regionId]);
  const existing = await fetchExistingClients(env, scopeIds);

  const byPersonal = new Map(), byDigital = new Map(), byEmp = new Map(), byIid = new Map(), byNameBirth = new Map();
  for (const c of existing) {
    if (c.personal_id) byPersonal.set(String(c.personal_id).trim(), c);
    if (c.digital_id) byDigital.set(String(c.digital_id).trim(), c);
    if (c.employee_no) byEmp.set(String(c.employee_no).trim(), c);
    if (c.internal_id) byIid.set(String(c.internal_id).trim(), c);
    if (c.birth_date) byNameBirth.set(`${keyName(c.name)}|${c.birth_date}`, c);
  }

  const plan = {
    total: rows.length, created: [], updated: [], unchanged: [], left: [], errors: [],
    by_region: {}, unknown_depts: {}, warnings: [],
  };

  const looksDigital = v => /^[A-Za-z][0-9]{2}-[0-9]+$/.test(String(v || '').trim());
  let swapHint = 0;
  for (const r of rows.slice(0, 200)) {
    if (looksDigital(r.employee_no) && r.digital_id && !looksDigital(r.digital_id)) swapHint++;
  }
  if (swapHint > 10) {
    plan.warnings.push('사번 칸에 디지털 식별번호처럼 보이는 값이 많습니다. 엑셀에서 두 열이 바뀌지 않았는지 확인해 주세요.');
  }

  const seen = new Set();
  const seenEmp = new Set();
  const deptIndex = buildDeptIndex(regions, regionId);
  const regionName = {};
  for (const r of regions) regionName[r.id] = r.name;

  const markRowSeen = r => {
    const f = (r.personal_id && byPersonal.get(r.personal_id))
      || (r.digital_id && byDigital.get(r.digital_id))
      || (r.employee_no && byEmp.get(r.employee_no))
      || (r.internal_id && byIid.get(r.internal_id))
      || (r.name && r.birth_date ? byNameBirth.get(`${keyName(r.name)}|${r.birth_date}`) : null);
    if (f) seen.add(f.id);
    return f;
  };

  for (const r of rows) {
    const miss = [];
    if (!r.name) miss.push('이름');
    if (!r.birth_date) miss.push('생년월일');
    if (!r.gender) miss.push('성별');
    if (!r.personal_id && !r.digital_id && !r.employee_no) miss.push('개인식별아이디·디지털 식별번호·사번 가운데 하나');
    if (!r.department) miss.push('상세소속');
    if (!r.rank) miss.push('직급');
    if (miss.length) {
      markRowSeen(r);
      plan.errors.push({ row: r.excel_row, name: r.name, reason: miss.join(', ') + ' 없음' });
      continue;
    }

    let dupKey = null;
    if (r.personal_id && seenEmp.has('P:' + r.personal_id)) dupKey = '개인식별아이디';
    else if (r.digital_id && seenEmp.has('D:' + r.digital_id)) dupKey = '디지털 식별번호';
    else if (r.employee_no && seenEmp.has('E:' + r.employee_no)) dupKey = '사번';
    if (dupKey) {
      markRowSeen(r);
      plan.errors.push({ row: r.excel_row, name: r.name, reason: `${dupKey}가 파일 안에서 중복` });
      continue;
    }
    if (r.personal_id) seenEmp.add('P:' + r.personal_id);
    if (r.digital_id) seenEmp.add('D:' + r.digital_id);
    if (r.employee_no) seenEmp.add('E:' + r.employee_no);

    let targetRegion = regionId;
    if (autoAssign) {
      const hit = findDeptRegion(deptIndex, r.department);
      if (!hit) {
        markRowSeen(r);
        plan.unknown_depts[r.department] = (plan.unknown_depts[r.department] || 0) + 1;
        plan.errors.push({
          row: r.excel_row, name: r.name,
          reason: `'${r.department}' 소속을 찾지 못했습니다. 지역 목록에 없는 이름입니다.`,
        });
        continue;
      }
      targetRegion = hit.id;
    }
    r.target_region_id = targetRegion;
    const rn = regionName[targetRegion] || '(알 수 없음)';
    plan.by_region[rn] = (plan.by_region[rn] || 0) + 1;

    const found = (r.personal_id && byPersonal.get(r.personal_id))
      || (r.digital_id && byDigital.get(r.digital_id))
      || (r.employee_no && byEmp.get(r.employee_no))
      || (r.internal_id && byIid.get(r.internal_id))
      || byNameBirth.get(`${keyName(r.name)}|${r.birth_date}`)
      || null;

    if (!found) {
      plan.created.push(r);
      continue;
    }
    seen.add(found.id);

    const changes = [];
    const cmp = (label, key, before, after) => {
      if (after && String(before || '') !== String(after)) {
        changes.push({ label, key, from: before || null, to: after });
      }
    };
    cmp('소속 소방서', 'department', found.extra?.department, r.department);
    cmp('세부소속', 'team', found.extra?.team, r.team);
    cmp('직급', 'rank', found.extra?.rank, r.rank);
    cmp('직무', 'duty', found.extra?.duty, r.duty);
    cmp('개인식별아이디', 'personal_id', found.personal_id, r.personal_id);
    cmp('디지털 식별번호', 'digital_id', found.digital_id, r.digital_id);
    cmp('사번', 'employee_no', found.employee_no, r.employee_no);
    cmp('이름', 'name', found.name, r.name);
    cmp('성별', 'gender', found.gender, r.gender);
    if (found.status !== r.status) {
      changes.push({ label: '재직상태', key: 'status', from: found.status, to: r.status });
    }
    if (found.region_id !== r.target_region_id) {
      changes.push({
        label: '소방서', key: 'region_id',
        from: regionName[found.region_id] || null,
        to: regionName[r.target_region_id] || null,
      });
    }

    if (changes.length) {
      plan.updated.push({ id: found.id, name: r.name, employee_no: r.employee_no || found.employee_no, changes, row: r });
    } else {
      plan.unchanged.push({ id: found.id, name: found.name });
    }
  }

  const leftCandidates = existing.filter(c => !seen.has(c.id) && ['재직', '휴직'].includes(c.status));
  if (leftCandidates.length) {
    const cnt = {};
    for (let i = 0; i < leftCandidates.length; i += 300) {
      const partIds = leftCandidates.slice(i, i + 300).map(c => c.id);
      const rc = await sbFetch(env, `/rest/v1/form_records?client_id=in.(${partIds.join(',')})&select=client_id&limit=5000`, { useServiceRole: true });
      for (const x of (Array.isArray(rc.data) ? rc.data : [])) cnt[x.client_id] = (cnt[x.client_id] || 0) + 1;
    }
    plan.left = leftCandidates.map(c => ({
      id: c.id, name: c.name, personal_id: c.personal_id || null, digital_id: c.digital_id || null,
      employee_no: c.employee_no || null, department: c.extra?.department || null, record_count: cnt[c.id] || 0,
    }));
  }
  return plan;
}

export async function handleClientTemplate(ctx, regionId, env) {
  if (!regionId) throw Object.assign(new Error('지역을 지정해 주세요.'), { status: 400 });
  const region = ctx.allRegions.find(r => r.id === regionId);
  if (!region) throw Object.assign(new Error('그런 지역이 없습니다.'), { status: 404 });
  const chk = canManageRegion(ctx, regionId);
  if (!chk.ok) throw Object.assign(new Error(chk.msg), { status: 403 });

  const scope = expandRegionSubtree(ctx.allRegions, [regionId]);
  const [dRes, cRes] = await Promise.all([
    sbFetch(env, `/rest/v1/departments?region_id=in.(${scope.join(',')})&is_active=is.true&select=name&order=sort_order`, { useServiceRole: true }),
    sbFetch(env, '/rest/v1/code_options?is_active=is.true&select=code_type,label&order=sort_order', { useServiceRole: true }),
  ]);

  const kids = ctx.allRegions.filter(r => r.parent_id === regionId);
  const deptNames = kids.length ? kids.map(k => k.name) : (Array.isArray(dRes.data) ? dRes.data : []).map(d => d.name);
  const codes = Array.isArray(cRes.data) ? cRes.data : [];
  const ranks = codes.filter(c => c.code_type === 'rank').map(c => c.label);
  const duties = codes.filter(c => c.code_type === 'duty').map(c => c.label);

  const wb = XLSX.utils.book_new();
  const guideData = [
    [`${safeExportCell(region.name)} 내담자 명부 작성 안내`],
    [],
    ['언제 쓰나요', '정기 인사이동이나 신규 임용으로 명단이 바뀔 때 사용합니다.'],
    ['어떻게 쓰나요', "'명부' 시트에 한 사람씩 한 줄로 적어 주세요. 예시 줄은 지우고 쓰시면 됩니다."],
    ['꼭 필요한 값', '이름, 생년월일, 성별, 소속, 직급 그리고 식별번호(개인식별아이디·디지털 식별번호·사번) 중 하나'],
    ['주의', '주민등록번호는 적지 마세요. 시스템은 받지 않으며 생년월일 8자리만 있으면 됩니다.'],
    [],
    ['이 지역 소방서/부서 목록', deptNames.map(safeExportCell).join(', ') || '(없음)'],
    ['직급 목록', ranks.map(safeExportCell).join(', ')],
    ['직무 목록', duties.map(safeExportCell).join(', ')],
  ];
  const wsGuide = XLSX.utils.aoa_to_sheet(guideData);
  wsGuide['!cols'] = [{ wch: 24 }, { wch: 76 }];
  XLSX.utils.book_append_sheet(wb, wsGuide, '작성 안내');

  const maxLen = Math.max(deptNames.length, ranks.length, duties.length, 1);
  const refData = [['상세소속', '직급', '직무']];
  for (let i = 0; i < maxLen; i++) {
    refData.push([safeExportCell(deptNames[i] || ''), safeExportCell(ranks[i] || ''), safeExportCell(duties[i] || '')]);
  }
  const wsRef = XLSX.utils.aoa_to_sheet(refData);
  XLSX.utils.book_append_sheet(wb, wsRef, '선택목록');

  const st1 = deptNames[0] || '진주소방서';
  const st2 = deptNames[1] || deptNames[0] || '통영소방서';
  const rosterData = [
    ['개인식별아이디', '디지털 식별번호', '사번', '이름', '생년월일', '성별', '소속', '직급', '직무', '재직상태'],
    ['1e0cdc06c6396d46e06d3f40', 'M25-80152', '481999000027B', '홍길동', '19820801', '남', `${region.name.replace(/소방$/, '')} ${st1} 119구조대`, ranks[0] || '소방장', duties[0] || '', '재직'],
    ['', 'M09-01870', '', '김소방', '19900315', '여', `${st2} 중앙119안전센터`, ranks[1] || ranks[0] || '소방교', duties[1] || duties[0] || '', '재직'],
    ['↑ 위 두 줄은 예시입니다. 지우고 실제 명단을 적어 주세요.'],
  ];
  const wsRoster = XLSX.utils.aoa_to_sheet(rosterData);
  wsRoster['!cols'] = [
    { wch: 26 }, { wch: 18 }, { wch: 18 }, { wch: 12 }, { wch: 14 },
    { wch: 8 }, { wch: 32 }, { wch: 14 }, { wch: 14 }, { wch: 10 },
  ];
  XLSX.utils.book_append_sheet(wb, wsRoster, '명부');

  const outBuf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  const encoded = encodeURIComponent(`${region.name}_내담자명부_양식.xlsx`);
  return new Response(outBuf, {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename*=UTF-8''${encoded}`,
      'Cache-Control': 'no-store',
    },
  });
}

export async function handleClientSyncPreview(ctx, formData, env) {
  const file = formData.get('file');
  const regionId = String(formData.get('region_id') || '').trim();
  const autoAssign = String(formData.get('auto_assign') || '') === 'true';
  if (!file || typeof file.arrayBuffer !== 'function') throw Object.assign(new Error('엑셀 파일을 올려 주세요.'), { status: 400 });
  if (!regionId) throw Object.assign(new Error('지역을 지정해 주세요.'), { status: 400 });

  const region = ctx.allRegions.find(r => r.id === regionId);
  if (!region) throw Object.assign(new Error('그런 지역이 없습니다.'), { status: 404 });
  const chk = canManageRegion(ctx, regionId);
  if (!chk.ok) throw Object.assign(new Error(chk.msg), { status: 403 });

  const buf = await file.arrayBuffer();
  const rows = parseRosterWorkbook(buf);
  if (!rows.length) throw Object.assign(new Error('읽을 수 있는 줄이 없습니다.'), { status: 400 });
  return await buildSyncPlan(env, rows, regionId, ctx.allRegions, autoAssign);
}

export async function handleClientSyncApply(ctx, formData, env) {
  const file = formData.get('file');
  const regionId = String(formData.get('region_id') || '').trim();
  const autoAssign = String(formData.get('auto_assign') || '') === 'true';
  const activeCycleId = String(formData.get('cycle_id') || '').trim() || null;

  if (!file || typeof file.arrayBuffer !== 'function') throw Object.assign(new Error('엑셀 파일을 올려 주세요.'), { status: 400 });
  if (!regionId) throw Object.assign(new Error('지역을 지정해 주세요.'), { status: 400 });

  const region = ctx.allRegions.find(r => r.id === regionId);
  if (!region) throw Object.assign(new Error('그런 지역이 없습니다.'), { status: 404 });
  const chk = canManageRegion(ctx, regionId);
  if (!chk.ok) throw Object.assign(new Error(chk.msg), { status: 403 });

  const buf = await file.arrayBuffer();
  const rows = parseRosterWorkbook(buf);
  if (!rows.length) {
    throw Object.assign(new Error('엑셀에 유효한 인원 행이 없습니다. 빈 파일이나 헤더만으로는 반영할 수 없습니다.'), { status: 400 });
  }
  const plan = await buildSyncPlan(env, rows, regionId, ctx.allRegions, autoAssign);
  plan._activeExistingCount = (plan.updated.length + plan.unchanged.length + plan.left.length);
  if (plan.left.length > 50 && plan.left.length > plan._activeExistingCount * 0.3 && formData.get('confirm_bulk_left') !== 'true') {
    throw Object.assign(
      new Error(`안전 차단: 전체 대상자의 30% 이상(${plan.left.length}명)이 일괄 전출 처리될 예정입니다. 의도한 인사이동 파일인지 먼저 확인하세요.`),
      { status: 400 }
    );
  }
  const now = new Date().toISOString();
  const todayKst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

  let created = 0;
  const createdIds = [];
  if (plan.created.length) {
    const newRows = plan.created.map(r => ({
      region_id: r.target_region_id || regionId,
      internal_id: r.internal_id,
      personal_id: r.personal_id || null,
      digital_id: r.digital_id || null,
      employee_no: r.employee_no || null,
      name: r.name,
      birth_date: r.birth_date,
      gender: r.gender,
      status: ['재직', '휴직'].includes(r.status) ? r.status : '재직',
      status_changed_at: now,
      last_synced_at: now,
      extra: {
        department: r.department,
        team: r.team || null,
        dept_full: r.dept_full || null,
        rank: r.rank,
        ...(r.duty ? { duty: r.duty } : {}),
      },
    }));
    for (let i = 0; i < newRows.length; i += 200) {
      const chunk = newRows.slice(i, i + 200);
      const ir = await sbFetch(env, '/rest/v1/clients?on_conflict=region_id,internal_id', {
        method: 'POST', useServiceRole: true, headers: { Prefer: 'resolution=merge-duplicates,return=representation' }, body: chunk,
      });
      if (!ir.ok) throw new Error('신규 등록 실패: ' + (ir.data?.message || ir.status));
      const inserted = Array.isArray(ir.data) ? ir.data : [];
      created += chunk.length;
      for (const x of inserted) createdIds.push(x);
    }
  }

  let updated = 0;
  for (const u of plan.updated) {
    const r = u.row;
    const curR = await sbFetch(env, `/rest/v1/clients?id=eq.${encodeURIComponent(u.id)}&select=extra&limit=1`, { useServiceRole: true });
    const cur = Array.isArray(curR.data) ? curR.data[0] : null;
    const extra = {
      ...(cur?.extra || {}),
      department: r.department,
      team: r.team || null,
      dept_full: r.dept_full || null,
      rank: r.rank,
      ...(r.duty ? { duty: r.duty } : {}),
    };
    const patch = {
      name: r.name, birth_date: r.birth_date, gender: r.gender,
      personal_id: r.personal_id || null, digital_id: r.digital_id || null, employee_no: r.employee_no || null,
      extra, last_synced_at: now,
    };
    if (r.target_region_id) patch.region_id = r.target_region_id;
    if (r.internal_id) patch.internal_id = r.internal_id;
    if (['재직', '휴직'].includes(r.status)) {
      patch.status = r.status;
      patch.status_changed_at = now;
    }
    const ur = await sbFetch(env, `/rest/v1/clients?id=eq.${encodeURIComponent(u.id)}`, {
      method: 'PATCH', useServiceRole: true, body: patch,
    });
    if (!ur.ok) throw new Error(`${r.name} 갱신 실패: ${ur.data?.message || ur.status}`);
    updated++;
  }

  let left = 0;
  if (plan.left.length) {
    const ids = plan.left.map(x => x.id);
    for (let i = 0; i < ids.length; i += 200) {
      const part = ids.slice(i, i + 200);
      const lr = await sbFetch(env, `/rest/v1/clients?id=in.(${part.join(',')})`, {
        method: 'PATCH', useServiceRole: true, body: { status: '전출', status_changed_at: now, last_synced_at: now },
      });
      if (!lr.ok) throw new Error('전출 처리 실패: ' + (lr.data?.message || lr.status));
      left += part.length;
    }
  }

  // Keep open cycle_members in sync (new hires, moves/reactivations, transfers)
  let targetCycleId = null;
  if (activeCycleId) {
    const cr = await sbFetch(env, `/rest/v1/program_cycles?id=eq.${encodeURIComponent(activeCycleId)}&select=id,region_id,status&limit=1`, { useServiceRole: true });
    const cyc = Array.isArray(cr.data) ? cr.data[0] : null;
    if (cyc && ['active', 'closing'].includes(cyc.status) && (!cyc.region_id || ctx.isSuperAdmin || ctx.regionSet.has(cyc.region_id))) {
      targetCycleId = cyc.id;
    }
  }
  if (!targetCycleId) {
    const cr = await sbFetch(env, '/rest/v1/program_cycles?status=eq.active&order=start_date.desc&select=id,region_id', { useServiceRole: true });
    const list = Array.isArray(cr.data) ? cr.data : [];
    const match = list.find(c => c.region_id && (c.region_id === regionId || ctx.regionSet.has(c.region_id)))
      || list.find(c => !c.region_id) || null;
    targetCycleId = match?.id || null;
  }
  if (targetCycleId) {
    const activeUpserts = [
      ...createdIds.map(c => ({
        cycle_id: targetCycleId,
        client_id: c.id,
        region_id: c.region_id,
        dept_snapshot: c.extra?.dept_full || c.extra?.department || null,
        station_snapshot: c.extra?.department || null,
        joined_on: todayKst,
        status: 'active',
        carried_over: false,
      })),
      ...plan.updated.filter(u => ['재직', '휴직'].includes(u.row.status)).map(u => ({
        cycle_id: targetCycleId,
        client_id: u.id,
        region_id: u.row.target_region_id || regionId,
        dept_snapshot: u.row.dept_full || u.row.department || null,
        station_snapshot: u.row.department || null,
        status: 'active',
      })),
    ];
    for (let i = 0; i < activeUpserts.length; i += 300) {
      const mr = await sbFetch(env, '/rest/v1/cycle_members?on_conflict=cycle_id,client_id', {
        method: 'POST', useServiceRole: true, headers: { Prefer: 'resolution=merge-duplicates' }, body: activeUpserts.slice(i, i + 300),
      });
      if (!mr.ok) throw new Error('과업 명부(cycle_members) 동기화 실패: ' + (mr.data?.message || mr.status));
    }
    if (plan.left.length) {
      const leftIds = plan.left.map(x => x.id);
      for (let i = 0; i < leftIds.length; i += 200) {
        const mlr = await sbFetch(env, `/rest/v1/cycle_members?cycle_id=eq.${encodeURIComponent(targetCycleId)}&client_id=in.(${leftIds.slice(i, i + 200).join(',')})`, {
          method: 'PATCH', useServiceRole: true, body: { status: 'transferred', left_on: todayKst },
        });
        if (!mlr.ok) throw new Error('과업 명부 전출 반영 실패: ' + (mlr.data?.message || mlr.status));
      }
    }
  }

  const origName = String(file.name || '').slice(0, 120) || null;
  await sbFetch(env, '/rest/v1/sync_runs', {
    method: 'POST', useServiceRole: true,
    body: {
      region_id: regionId, filename: origName, run_by: ctx.user.id,
      total_rows: plan.total, cnt_new: created, cnt_updated: updated, cnt_left: left, cnt_unchanged: plan.unchanged.length,
      detail: {
        errors: plan.errors.slice(0, 100),
        left: plan.left.slice(0, 100).map(x => ({ name: x.name, employee_no: x.employee_no, records: x.record_count })),
        updated: plan.updated.slice(0, 100).map(u => ({ name: u.name, changes: u.changes })),
      },
    },
  });
  await Promise.all([
    writeSysLog(env, { actor: ctx.user.name, action: '명부 동기화', target: region.name, detail: `신규 ${created} · 변경 ${updated} · 전출 ${left} · 유지 ${plan.unchanged.length}` }),
    writeAudit(env, {
      tableName: 'clients', action: 'update', actor: ctx.user,
      summary: `명부 동기화(${region.name}): 신규 ${created}, 변경 ${updated}, 전출 ${left}, 유지 ${plan.unchanged.length}`,
    }),
  ]);

  return {
    created, updated, left, unchanged: plan.unchanged.length,
    errors: plan.errors, by_region: plan.by_region,
  };
}
