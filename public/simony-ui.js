// Simony 1.0 UI Enhancements: Mandatory Password Change, Top Multi-Year Cycles, Timeline & Cycle Admin

function openForceChangePwModal() {
  document.getElementById('forcePwOverlay')?.remove();
  const ov = document.createElement('div');
  ov.id = 'forcePwOverlay';
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal" style="max-width:460px">
    <h3>🔒 임시 비밀번호 변경 필요</h3>
    <div class="msg info" style="margin:10px 0">
      보안을 위해 임시로 발급된 비밀번호를 새 비밀번호(10자 이상)로 변경한 뒤 이용해 주세요.
    </div>
    <div id="fcPwMsg"></div>
    <div class="field"><label>현재(임시) 비밀번호</label>
      <input type="password" id="fc_cur" autocomplete="current-password"></div>
    <div class="field"><label>새 비밀번호 (10자 이상)</label>
      <input type="password" id="fc_new" autocomplete="new-password"></div>
    <div class="field"><label>새 비밀번호 확인</label>
      <input type="password" id="fc_chk" autocomplete="new-password"></div>
    <div class="actions">
      <button class="btn" id="fcSave" onclick="submitForceChangePw()">변경하고 시작하기</button>
      <button class="btn ghost" onclick="doLogout()">로그아웃</button>
    </div>
  </div>`;
  document.body.appendChild(ov);
  setTimeout(() => document.getElementById('fc_cur')?.focus(), 80);
}

async function submitForceChangePw() {
  const cur = document.getElementById('fc_cur')?.value || '';
  const nw = document.getElementById('fc_new')?.value || '';
  const chk = document.getElementById('fc_chk')?.value || '';
  const msg = document.getElementById('fcPwMsg');
  const btn = document.getElementById('fcSave');
  msg.innerHTML = '';
  if (nw.length < 10) { msg.innerHTML = '<div class="msg bad">새 비밀번호는 10자 이상이어야 합니다.</div>'; return; }
  if (nw !== chk) { msg.innerHTML = '<div class="msg bad">새 비밀번호 확인이 일치하지 않습니다.</div>'; return; }

  btn.disabled = true; btn.textContent = '변경 중…';
  try {
    await sb.auth.changePassword(cur, nw);
    document.getElementById('forcePwOverlay')?.remove();
    toast('비밀번호가 변경되었습니다.');
    await enterApp();
  } catch (e) {
    msg.innerHTML = `<div class="msg bad">${esc(e.message)}</div>`;
    btn.disabled = false; btn.textContent = '변경하고 시작하기';
  }
}

/* ── Multi-Year Program Cycles State & Header Selector ── */
function cycleStatusLabel(st) {
  return { draft: '준비중', active: '진행 중', closing: '마감유예', closed: '마감됨', archived: '아카이브' }[st] || st;
}
function cycleStatusIcon(st) {
  return { draft: '📝', active: '🟢', closing: '🟡', closed: '🔒', archived: '📦' }[st] || '📅';
}
function getActiveCycle() {
  if (!S.activeCycleId) return null;
  return (S.cycles || []).find(c => c.id === S.activeCycleId) || null;
}
function isSelectedCycleUnlocked(cyc) {
  if (!cyc) return false;
  return !!(cyc.unlock_until && new Date(cyc.unlock_until).getTime() > Date.now());
}
function isActiveCycleLocked() {
  const cyc = getActiveCycle();
  if (!cyc) return false;
  if (!['closed', 'archived'].includes(cyc.status)) return false;
  return !isSelectedCycleUnlocked(cyc);
}

function initActiveCycle() {
  const cycles = S.cycles || [];
  let saved = null;
  try { saved = localStorage.getItem('sm_active_cycle'); } catch {}
  let picked = null;
  if (saved === 'ALL') {
    S.activeCycleId = null;
    renderCycleHeader();
    return;
  }
  if (saved && cycles.some(c => c.id === saved)) {
    picked = cycles.find(c => c.id === saved);
  }
  if (!picked) {
    const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    picked = cycles.find(c => c.status === 'active' && c.start_date <= today && c.end_date >= today)
      || cycles.find(c => c.status === 'active')
      || cycles.find(c => c.status === 'closing')
      || cycles[0]
      || null;
  }
  S.activeCycleId = picked ? picked.id : null;
  try {
    if (S.activeCycleId) localStorage.setItem('sm_active_cycle', S.activeCycleId);
  } catch {}
  renderCycleHeader();
}

function renderCycleHeader() {
  const sel = $('cycleSelect');
  const banner = $('cycleClosedBanner');
  const cycles = S.cycles || [];
  if (sel) {
    if (!cycles.length) {
      sel.innerHTML = '<option value="">과업 미등록 (전체 조회)</option>';
      sel.disabled = true;
    } else {
      sel.disabled = false;
      sel.innerHTML = cycles.map(c =>
        `<option value="${esc(c.id)}" ${c.id === S.activeCycleId ? 'selected' : ''}>${cycleStatusIcon(c.status)} ${esc(c.name)} (${cycleStatusLabel(c.status)})</option>`
      ).join('') + `<option value="ALL" ${S.activeCycleId === null ? 'selected' : ''}>📚 전체 과업(누적 통합)</option>`;
    }
  }
  if (banner) {
    const cur = getActiveCycle();
    if (cur && ['closed', 'archived'].includes(cur.status)) {
      const unlocked = isSelectedCycleUnlocked(cur);
      banner.classList.remove('hidden');
      banner.innerHTML = unlocked
        ? `<div class="msg info" style="margin:0 0 12px;border-color:#f59e0b;background:#fef3c7;color:#92400e">
             🔓 <b>[${esc(cur.name)}]</b> 임시 잠금해제 중 (~${fmtDate(cur.unlock_until)}). 수정만 가능하며 삭제는 차단됩니다.
           </div>`
        : `<div class="msg bad" style="margin:0 0 12px;background:#fef2f2;color:#991b1b;border-color:#fca5a5">
             🔒 <b>[${esc(cur.name)}]</b>은(는) <b>${esc(cycleStatusLabel(cur.status))}</b> 상태의 읽기 전용 과업입니다. 새 기록을 입력하려면 상단에서 진행 중인 과업을 선택하세요.
           </div>`;
    } else {
      banner.classList.add('hidden');
      banner.innerHTML = '';
    }
  }
}

function onCycleChange(val) {
  S.activeCycleId = (!val || val === 'ALL') ? null : val;
  try { localStorage.setItem('sm_active_cycle', val || 'ALL'); } catch {}
  S._multiStatsCachedRows = null;
  S._lu = null;
  renderCycleHeader();
  if (S.tab) showTab(S.tab);
  else openTab('home', { replace: true });
}

/* ── Client Detail Timeline (All Years + Cycle Dividers + Session Badges) ── */
function renderClientTimelineHtml(recs, fname, rname) {
  const cycMap = {};
  (S.cycles || []).forEach(c => { cycMap[c.id] = c; });

  const chrono = recs.slice().sort((a, b) =>
    String(a.created_at || '').localeCompare(String(b.created_at || ''))
  );
  const cycCounter = {};
  const metaById = {};
  chrono.forEach((r, idx) => {
    const cKey = r.cycle_id || 'UNASSIGNED';
    cycCounter[cKey] = (cycCounter[cKey] || 0) + 1;
    metaById[r.id] = { cycNum: cycCounter[cKey], cumNum: idx + 1 };
  });

  let html = '';
  let lastGroup = '__NONE__';
  html += `<div class="tl">`;
  recs.forEach((r, i) => {
    const cyc = r.cycle_id ? cycMap[r.cycle_id] : null;
    const gKey = r.cycle_id || 'UNASSIGNED';
    if (gKey !== lastGroup) {
      lastGroup = gKey;
      const gLabel = cyc
        ? `📁 ${cyc.name} (${cyc.start_date} ~ ${cyc.end_date})${['closed', 'archived'].includes(cyc.status) ? ' 🔒' : ''}`
        : '📂 과업 미지정(공백기) 기록';
      html += `<div style="margin:12px 0 6px;padding:6px 10px;background:#f1f5f9;border-left:4px solid #3b82f6;border-radius:4px;font-size:13px;font-weight:700;color:#1e293b">${esc(gLabel)}</div>`;
    }
    const meta = metaById[r.id] || { cycNum: 1, cumNum: 1 };
    const preview = Object.values(r.data || {})
      .filter(v => typeof v === 'string' && v.length > 8).slice(0, 2).join(' · ');
    html += `<div class="tl-item" onclick="openClientRecord(${i})">
      <div class="tl-date">${fmtDate(r.created_at)} · ${esc(r.author_name || '')} · ${esc(rname[r.region_id] || '')}
        <span class="tag" style="margin-left:6px;background:#dbeafe;color:#1e40af">과업 내 ${meta.cycNum}회기</span>
        <span class="tag" style="margin-left:4px;background:#f1f5f9;color:#475569">누적 ${meta.cumNum}회기</span>
      </div>
      <div class="tl-title">${esc(fname[r.form_id] || '기록')}</div>
      <div class="tl-body">${esc(preview || '상세 보기')}</div></div>`;
  });
  html += `</div>`;
  return html;
}

/* ── Cycle Admin Screen (#admin:cycles) ── */
async function adminCycles() {
  const box = $('adminBody');
  box.innerHTML = '<div class="panel"><div class="empty">과업(사업 연도) 목록을 불러오는 중…</div></div>';
  try {
    const res = await simonyApiJson('/api/cycles', { method: 'GET' });
    const cycles = res.cycles || [];
    const unassignedCount = res.unassigned_count || 0;
    S.cycles = cycles;
    renderCycleHeader();

    const rname = {};
    (S.allRegions || S.regions || []).forEach(r => { rname[r.id] = r.name; });

    let html = `<div class="panel">
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px">
        <div>
          <h2 style="margin:0">다년도 과업 관리 <span class="cnt">${cycles.length}개</span></h2>
          <div class="desc" style="margin:4px 0 0">연도·사업별 실적을 분리 집계하면서 내담자 5,512명의 이력은 계속 이어집니다. 마감된 과업은 DB 트리거로 자동 잠금 보호됩니다.</div>
        </div>
        <button class="btn" onclick="openNewCycleModal()">+ 새 과업 시작 (차년도 전환)</button>
      </div>`;

    if (unassignedCount > 0) {
      html += `<div class="msg info" style="margin-top:14px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <span>⚠️ 과업이 미지정된 공백기 상담 기록이 <b>${unassignedCount}건</b> 있습니다.</span>
        <button class="btn ghost" onclick="assignUnassignedToCycle()">현재 선택 과업에 일괄 편입</button>
      </div>`;
    }

    html += `<div class="scroll-x" style="margin-top:16px"><table>
      <thead><tr>
        <th>과업명</th><th>기간</th><th>권역</th><th>상태</th>
        <th class="num">대상 명부</th><th class="num">실시(스크리닝)</th>
        <th class="num">이월</th><th class="num">총 기록</th><th>작업</th>
      </tr></thead><tbody>`;

    if (!cycles.length) {
      html += `<tr><td colspan="9" class="empty">등록된 과업이 없습니다. «새 과업 시작» 버튼을 눌러 첫 과업을 만드세요.</td></tr>`;
    } else {
      cycles.forEach(c => {
        const p = c.progress || {};
        const snap = c.final_stats || {};
        const isFrozen = ['closed', 'archived'].includes(c.status) && snap && snap.active_members !== undefined;
        const membersN = isFrozen ? snap.active_members : (p.active_members ?? snap.active_members ?? 0);
        const doneN = isFrozen ? snap.counseled_members : (p.counseled_members ?? snap.counseled_members ?? 0);
        const pct = isFrozen ? (snap.screening_pct ?? 0) : (membersN > 0 ? Math.round((doneN / membersN) * 1000) / 10 : (snap.screening_pct ?? 0));
        const recN = isFrozen ? (snap.total_records ?? 0) : (p.total_records ?? snap.total_records ?? 0);
        const carN = isFrozen ? (snap.carried_over_count ?? 0) : (p.carried_over_count ?? snap.carried_over_count ?? 0);
        const unlocked = isSelectedCycleUnlocked(c);
        const isCur = c.id === S.activeCycleId;

        html += `<tr ${isCur ? 'style="background:#eff6ff"' : ''}>
          <td><b>${esc(c.name)}</b>${isCur ? ' <span class="tag" style="background:#2563eb;color:#fff">현재 선택</span>' : ''}<div class="hint" style="margin:2px 0 0">${esc(c.program_key || 'default')}</div></td>
          <td class="nowrap">${esc(c.start_date)} ~ ${esc(c.end_date)}${c.grace_until ? `<div class="hint" style="margin:2px 0 0">보완기한 ~${esc(c.grace_until)}</div>` : ''}</td>
          <td class="nowrap">${c.region_id ? esc(rname[c.region_id] || '권역') : '전체 공통'}</td>
          <td class="nowrap"><span class="tag${c.status === 'closed' ? ' risk' : ''}">${cycleStatusIcon(c.status)} ${esc(cycleStatusLabel(c.status))}</span>${unlocked ? '<div class="hint" style="color:#b45309">임시해제중</div>' : ''}</td>
          <td class="num">${membersN.toLocaleString()}명</td>
          <td class="num"><b>${doneN.toLocaleString()}명</b> (${pct}%)</td>
          <td class="num">${carN}명</td>
          <td class="num">${recN.toLocaleString()}건</td>
          <td class="nowrap">
            <button class="btn ghost" style="padding:4px 9px;font-size:12px" onclick="onCycleChange('${esc(c.id)}')">선택</button>
            ${['active', 'closing'].includes(c.status) ? `<button class="btn ghost" style="padding:4px 9px;font-size:12px;color:#b45309;border-color:#f59e0b" onclick="closeSelectedCycle('${esc(c.id)}','${esc(jsq(c.name))}')">🔒 마감</button>` : ''}
            ${['closed', 'archived'].includes(c.status) && isSuper() ? `<button class="btn ghost" style="padding:4px 9px;font-size:12px" onclick="unlockSelectedCycle('${esc(c.id)}','${esc(jsq(c.name))}')">🔓 잠금해제</button>` : ''}
            ${isSuper() ? `<button class="btn ghost" style="padding:4px 9px;font-size:12px" onclick="downloadCycleArchiveManifest('${esc(c.id)}','${esc(jsq(c.name))}')">백업목록</button>` : ''}
          </td>
        </tr>`;
      });
    }

    html += `</tbody></table></div></div>`;
    box.innerHTML = html;
  } catch (e) {
    box.innerHTML = `<div class="panel"><div class="msg bad">과업 목록을 불러오지 못했습니다: ${esc(e.message)}</div></div>`;
  }
}

function openNewCycleModal() {
  document.getElementById('newCycleOverlay')?.remove();
  const y = new Date().getFullYear() + 1;
  const curCyc = getActiveCycle();
  const latest = (curCyc && curCyc.id) ? curCyc : (S.cycles || [])[0];
  const ov = document.createElement('div');
  ov.id = 'newCycleOverlay';
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal" style="max-width:560px">
    <h3>🚀 새 과업 시작 (차년도 전환 마법사)</h3>
    <div class="msg info" style="margin:10px 0;font-size:12.5px">
      새 과업을 만들면 새 기간의 리스트업·실적 통계가 0%에서 깔끔하게 시작됩니다.<br>
      기존 상담·검사 기록은 그대로 보존되며, <b>심층상담·고위험 이력자</b>는 자동으로 «이월» 표시됩니다.
    </div>
    <div class="grid">
      <div class="field" style="grid-column:1/-1"><label>과업명<span class="req">*</span></label>
        <input type="text" id="nc_name" value="${y}년 찾아가는 상담실"></div>
      <div class="field"><label>시작일<span class="req">*</span></label>
        <input type="date" id="nc_start" value="${y}-01-01"></div>
      <div class="field"><label>종료일<span class="req">*</span></label>
        <input type="date" id="nc_end" value="${y}-12-31"></div>
      <div class="field"><label>사업 구분 코드</label>
        <input type="text" id="nc_pkey" value="default" placeholder="예: default, special"></div>
      <div class="field"><label>직전 과업 (명부 승계 기준)</label>
        <select id="nc_prev">
          <option value="">없음</option>
          ${(S.cycles || []).map(c => `<option value="${esc(c.id)}" ${latest && c.id === latest.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
        </select></div>
    </div>
    <div style="margin-top:10px;display:flex;flex-direction:column;gap:8px;font-size:13.5px">
      <label style="display:flex;align-items:center;gap:8px">
        <input type="checkbox" id="nc_copy" checked> 현재 재직·휴직 명부 전체 자동 편입 (전출·퇴직자 제외)
      </label>
      <label style="display:flex;align-items:center;gap:8px">
        <input type="checkbox" id="nc_carry" checked> 직전 과업 심층상담·고위험 이력자 «이월 사례» 자동 표시
      </label>
      <label style="display:flex;align-items:center;gap:8px">
        <input type="checkbox" id="nc_close_prev" checked> 직전 과업을 «마감유예» 상태로 전환
      </label>
      <label style="display:flex;align-items:center;gap:8px">
        <input type="checkbox" id="nc_assign_null"> 과업 미지정(공백기) 기록도 새 과업에 일괄 편입
      </label>
    </div>
    <div id="nc_msg" style="margin-top:10px"></div>
    <div class="actions">
      <button class="btn" id="ncBtn" onclick="submitNewCycleWizard()">새 과업 개시</button>
      <button class="btn ghost" onclick="document.getElementById('newCycleOverlay').remove()">취소</button>
    </div>
  </div>`;
  document.body.appendChild(ov);
}

async function submitNewCycleWizard() {
  const name = $('nc_name').value.trim();
  const start_date = $('nc_start').value;
  const end_date = $('nc_end').value;
  const program_key = $('nc_pkey').value.trim() || 'default';
  const prev_cycle_id = $('nc_prev').value || null;
  const copy_active_clients = $('nc_copy').checked;
  const carry_over_indepth = $('nc_carry').checked;
  const close_prev_to_closing = $('nc_close_prev').checked;
  const assign_unassigned = $('nc_assign_null').checked;
  const msg = $('nc_msg');
  const btn = $('ncBtn');
  msg.innerHTML = '';

  if (!name || !start_date || !end_date) {
    msg.innerHTML = '<div class="msg bad">과업명, 시작일, 종료일을 모두 입력해 주세요.</div>';
    return;
  }
  btn.disabled = true; btn.textContent = '개시 중…';
  try {
    const res = await simonyApiJson('/api/cycles', {
      method: 'POST',
      body: {
        name, start_date, end_date, program_key, prev_cycle_id,
        copy_active_clients, carry_over_indepth, close_prev_to_closing, assign_unassigned,
      },
    });
    document.getElementById('newCycleOverlay')?.remove();
    S.activeCycleId = res.cycle.id;
    try { localStorage.setItem('sm_active_cycle', res.cycle.id); } catch {}
    toast(`'${res.cycle.name}' 개시 완료 (대상 ${res.member_count}명 · 이월 ${res.carried_over_count}명)`);
    await adminCycles();
  } catch (e) {
    msg.innerHTML = `<div class="msg bad">${esc(e.message)}</div>`;
    btn.disabled = false; btn.textContent = '새 과업 개시';
  }
}

async function closeSelectedCycle(id, name) {
  if (!confirm(`[${name}] 과업을 최종 마감할까요?\n\n마감 시 현재 달성률과 명부 통계가 영구 고정되며, 이후 수정·삭제가 DB 레벨에서 잠금 보호됩니다.`)) return;
  try {
    await simonyApiJson(`/api/cycles/${encodeURIComponent(id)}/close`, { method: 'POST', body: {} });
    toast(`[${name}] 과업이 마감 고정되었습니다.`);
    await adminCycles();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

async function unlockSelectedCycle(id, name) {
  const reason = prompt(`[${name}] 과업의 마감 잠금을 임시 해제할 사유를 입력하세요 (24시간 해제 · 서버 최대 72시간 · 감사 로그 영구 기록):`);
  if (!reason || !reason.trim()) return;
  try {
    await simonyApiJson(`/api/cycles/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { action: 'unlock', unlock_reason: reason.trim(), hours: 24 },
    });
    toast(`[${name}] 24시간 임시 잠금해제 완료`);
    await adminCycles();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

async function assignUnassignedToCycle() {
  const cur = getActiveCycle();
  if (!cur) { toast('먼저 상단에서 편입할 진행 중 과업을 선택해 주세요.', 'bad'); return; }
  if (!confirm(`과업이 지정되지 않은 공백기 기록을 [${cur.name}]에 모두 편입할까요?`)) return;
  try {
    const r = await simonyApiJson(`/api/cycles/${encodeURIComponent(cur.id)}/assign-unassigned`, { method: 'POST', body: {} });
    toast(`편입 완료: 상담 ${r.updated_records}건 · 간이검사 ${r.updated_tests}건 · 종합검사 ${r.updated_comp}건`);
    await adminCycles();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

async function downloadCycleArchiveManifest(id, name) {
  try {
    const r = await simonyApiJson(`/api/cycles/${encodeURIComponent(id)}/archive-manifest`, { method: 'GET' });
    const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${name}_파일백업목록_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(`파일 목록 ${r.file_count}건(${Math.round((r.total_bytes || 0) / 1024)}KB) 다운로드 완료`);
  } catch (e) {
    toast(e.message, 'bad');
  }
}

/* ── Special Counseling Summary (Scoped to Selected Cycle + Cumulative Badge) ── */
async function adminSpecial() {
  const box = $('adminBody');
  box.innerHTML = '<div class="panel"><div class="empty">심층·긴급·고위험 내담자 현황을 집계하는 중…</div></div>';
  try {
    const targetForms = (S.forms || []).filter(f =>
      /심층|긴급|재난|indepth|emergency|disaster/i.test(f.title + ' ' + (f.slug || ''))
    );
    const fids = targetForms.map(f => f.id);
    const recs = fids.length
      ? await svFetchAll(() => {
          let q = sb.from('form_records').select('client_id,form_id,created_at,client_name,cycle_id').in('form_id', fids).order('id');
          if (S.activeCycleId) q = q.eq('cycle_id', S.activeCycleId);
          return q;
        })
      : [];

    const byClient = {};
    recs.forEach(r => {
      if (!r.client_id) return;
      if (!byClient[r.client_id]) byClient[r.client_id] = { name: r.client_name, count: 0, forms: new Set(), last: r.created_at };
      byClient[r.client_id].count++;
      const fm = S.forms.find(f => f.id === r.form_id);
      if (fm) byClient[r.client_id].forms.add(fm.title);
      if (r.created_at > byClient[r.client_id].last) byClient[r.client_id].last = r.created_at;
    });

    const cIds = Object.keys(byClient);
    const cumCount = {};
    if (cIds.length) {
      for (let i = 0; i < cIds.length; i += 300) {
        const allRecs = await svFetchAll(() =>
          sb.from('form_records').select('client_id,id').in('client_id', cIds.slice(i, i + 300)).order('id')
        );
        allRecs.forEach(x => { cumCount[x.client_id] = (cumCount[x.client_id] || 0) + 1; });
      }
    }

    const list = Object.entries(byClient).sort((a, b) => b[1].count - a[1].count);
    const curCyc = getActiveCycle();
    box.innerHTML = `<div class="panel">
      <h2>특수 상담 내담자 목록 <span class="cnt">${list.length}명</span></h2>
      <div class="desc">${curCyc ? `[${esc(curCyc.name)}] ` : '[전체 과업 통합] '}심층상담·긴급심리지원·대형재난 출동 기록자 현황 (과업 내 회기 / 전체 누적 병기)</div>
      ${list.length ? `<table><thead><tr><th>성명</th><th>유형</th><th class="num">과업 내 / 누적</th><th>최근 상담일</th><th></th></tr></thead><tbody>
      ${list.map(([cid, info]) => `<tr>
        <td><b>${esc(info.name || '—')}</b></td>
        <td>${esc([...info.forms].join(', '))}</td>
        <td class="num"><span class="tag">${info.count}회기</span> <span class="tag" style="background:#f1f5f9;color:#475569">누적 ${cumCount[cid] || info.count}</span></td>
        <td>${fmtDate(info.last)}</td>
        <td><button class="btn ghost" onclick="openClient('${cid}')">상세 이력</button></td>
      </tr>`).join('')}</tbody></table>` : '<div class="empty">해당 과업 내 특수 상담 대상자가 없습니다.</div>'}
    </div>`;
  } catch (e) {
    box.innerHTML = `<div class="panel"><div class="msg bad">불러오지 못했습니다: ${esc(e.message)}</div></div>`;
  }
}

/* ── Regional Archive Vault (#admin:archive — super_admin all, manager own regions) ── */
function fmtArchBytes(b) {
  const n = Number(b || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(2)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

function archBucketLabel(t) {
  return { comp_test: '종합심리검사', report: '업무보고·사진', archive: '미연결 보관함', board: '게시판', template: '서식', other: '기타' }[t] || t;
}

function archLinkBadge(s) {
  if (s === 'unlinked') return '<span class="tag" style="background:#fef3c7;color:#92400e">미연결 보관</span>';
  if (s === 'matched') return '<span class="tag" style="background:#dcfce7;color:#166534">매칭 완료</span>';
  return '<span class="tag" style="background:#dbeafe;color:#1e40af">기록 연결</span>';
}

async function adminArchive() {
  const box = $('adminBody');
  const cycOpts = (S.cycles || []).map(c =>
    `<option value="${esc(c.id)}" ${S._archCycle === c.id ? 'selected' : ''}>${esc(c.name)}</option>`
  ).join('');
  const unassignedOpt = isSuper()
    ? `<option value="UNASSIGNED" ${S._archRegion === 'UNASSIGNED' ? 'selected' : ''}>📂 미분류 (최종관리자 전용)</option>`
    : '';

  box.innerHTML = `<div class="panel">
    <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:8px">
      <div>
        <h2 style="margin:0">파일 보관함 <span class="cnt" id="archCnt"></span></h2>
        <div class="desc" style="margin:4px 0 0">
          ${isSuper()
            ? '최종관리자 권한: 전 본부의 압축 이관 파일·종합심리검사 PDF·업무보고 사진·미연결 원본 파일을 클라우드플레어/수파베이스 접속 없이 바로 열람·관리합니다.'
            : '중간관리자 권한: 담당 본부 및 관할 소방서 권역의 압축 이관 파일과 보관함 자료만 안전하게 열람·다운로드할 수 있습니다.'}
        </div>
      </div>
      <button class="btn" onclick="openArchiveUploadModal()">+ 보관함 파일 올리기</button>
    </div>

    <div id="archSummaryCards" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:12px 0 16px"></div>

    <div class="client-row" style="margin-bottom:14px;align-items:flex-end;gap:10px">
      <div class="field" style="min-width:170px;max-width:220px">
        <label>지역 (권역)</label>
        <select id="archRegion" onchange="onArchiveFilterChange()">
          <option value="">${isSuper() ? '전체 권역 (미분류 포함)' : '담당 권역 전체'}</option>
          ${unassignedOpt}
          ${regionOptionsHTML(S._archRegion && S._archRegion !== 'UNASSIGNED' ? S._archRegion : '', { plain: true })}
        </select>
      </div>
      <div class="field" style="min-width:135px;max-width:165px">
        <label>자료 구분</label>
        <select id="archBucket" onchange="onArchiveFilterChange()">
          <option value="" ${!S._archBucket ? 'selected' : ''}>전체</option>
          <option value="comp_test" ${S._archBucket === 'comp_test' ? 'selected' : ''}>종합심리검사 PDF</option>
          <option value="report" ${S._archBucket === 'report' ? 'selected' : ''}>업무보고·사진</option>
          <option value="archive" ${S._archBucket === 'archive' ? 'selected' : ''}>미연결 보관함</option>
          <option value="board" ${S._archBucket === 'board' ? 'selected' : ''}>게시판 첨부</option>
        </select>
      </div>
      <div class="field" style="min-width:120px;max-width:145px">
        <label>파일 형식</label>
        <select id="archCat" onchange="onArchiveFilterChange()">
          <option value="" ${!S._archCat ? 'selected' : ''}>전체 형식</option>
          <option value="image" ${S._archCat === 'image' ? 'selected' : ''}>이미지 (사진)</option>
          <option value="pdf" ${S._archCat === 'pdf' ? 'selected' : ''}>PDF 문서</option>
          <option value="hwp" ${S._archCat === 'hwp' ? 'selected' : ''}>한글 (.hwp/.hwpx)</option>
          <option value="etc" ${S._archCat === 'etc' ? 'selected' : ''}>기타 (.xlsx 등)</option>
        </select>
      </div>
      <div class="field" style="min-width:120px;max-width:150px">
        <label>과업 (연도)</label>
        <select id="archCycle" onchange="onArchiveFilterChange()">
          <option value="">전체</option>${cycOpts}
        </select>
      </div>
      <div class="field" style="flex:1;min-width:180px">
        <label>파일명 · 메모 검색</label>
        <input type="text" id="archQ" placeholder="파일명 일부 또는 키워드" value="${esc(S._archQ || '')}" oninput="onArchiveFilterChange()">
      </div>
    </div>

    <div class="scroll-x"><div id="archTableBox" class="empty">보관함 목록을 불러오는 중…</div></div>
    <div id="archPager" style="display:flex;justify-content:center;gap:8px;margin-top:14px"></div>
  </div>`;

  S._archOffset = 0;
  await loadArchiveFiles({ withSummary: true });
}

let _archDebounce = null;
function onArchiveFilterChange() {
  S._archRegion = $('archRegion')?.value || '';
  S._archBucket = $('archBucket')?.value || '';
  S._archCat = $('archCat')?.value || '';
  S._archCycle = $('archCycle')?.value || '';
  S._archQ = ($('archQ')?.value || '').trim();
  S._archOffset = 0;
  clearTimeout(_archDebounce);
  _archDebounce = setTimeout(() => loadArchiveFiles({ withSummary: false }), 250);
}

async function loadArchiveFiles({ withSummary = false } = {}) {
  const box = $('archTableBox');
  if (!box) return;
  try {
    const p = new URLSearchParams();
    p.set('limit', '60');
    p.set('offset', String(S._archOffset || 0));
    if (S._archRegion) p.set('region_id', S._archRegion);
    if (S._archBucket) p.set('bucket_type', S._archBucket);
    if (S._archCat) p.set('file_cat', S._archCat);
    if (S._archCycle) p.set('cycle_id', S._archCycle);
    if (S._archQ) p.set('q', S._archQ);
    if (withSummary) p.set('with_summary', '1');

    const res = await simonyApiJson(`/api/archive/files?${p.toString()}`, { method: 'GET' });
    const files = res.files || [];
    const total = res.total ?? files.length;
    if ($('archCnt')) $('archCnt').textContent = `${total.toLocaleString()}개`;

    if (res.summary && $('archSummaryCards')) {
      const s = res.summary;
      const savedPct = s.orig_bytes > s.total_bytes && s.orig_bytes > 0
        ? Math.round(((s.orig_bytes - s.total_bytes) / s.orig_bytes) * 100)
        : 0;
      const card = (lbl, val, sub = '') =>
        `<div style="background:#f8faf9;border:1px solid var(--line);border-radius:8px;padding:10px 12px">
          <div style="font-size:12px;color:var(--sub);font-weight:600">${esc(lbl)}</div>
          <div style="font-size:19px;font-weight:700;color:var(--ink);margin-top:2px">${esc(val)}</div>
          ${sub ? `<div style="font-size:12px;color:var(--accent);margin-top:1px">${esc(sub)}</div>` : ''}
        </div>`;
      $('archSummaryCards').innerHTML = [
        card('관할 보관함 전체', `${Number(s.total_files || 0).toLocaleString()}건`,
          `${fmtArchBytes(s.total_bytes)}${savedPct > 0 ? ` (${savedPct}% 압축됨)` : ''}`),
        card('종합심리검사 PDF', `${Number(s.by_bucket?.comp_test || 0).toLocaleString()}건`),
        card('업무보고·사진', `${Number(s.by_bucket?.report || 0).toLocaleString()}건`),
        card('미연결 보관함', `${Number(s.by_bucket?.archive || 0).toLocaleString()}건`,
          isSuper() && s.unassigned_count ? `미분류 ${s.unassigned_count}건 포함` : ''),
      ].join('');
    }

    const rMap = {};
    (S.allRegions || S.regions || []).forEach(r => { rMap[r.id] = r; });

    if (!files.length) {
      box.innerHTML = '<div class="empty">조건에 맞는 파일이 없습니다.</div>';
      if ($('archPager')) $('archPager').innerHTML = '';
      return;
    }

    const rowsHtml = files.map(f => {
      const regObj = f.region_id ? rMap[f.region_id] : null;
      const parentObj = regObj?.parent_id ? rMap[regObj.parent_id] : null;
      const regText = regObj
        ? (parentObj ? `${parentObj.name} · ${regObj.name}` : regObj.name)
        : (f.hq_name || '미분류');
      const sizeStr = fmtArchBytes(f.bytes)
        + (f.orig_bytes && f.orig_bytes > f.bytes ? ` <span style="color:var(--sub);font-size:12px">(원본 ${fmtArchBytes(f.orig_bytes)})</span>` : '');
      const canReassign = isSuper() || S.me?.role === 'manager';
      const canDelete = f.bucket_type === 'archive' || f.bucket_type === 'other';

      return `<tr>
        <td><b>${esc(f.original_name || f.r2_key?.split('/').pop() || '파일')}</b>
          ${f.notes ? `<div style="font-size:12px;color:var(--sub)">${esc(f.notes)}</div>` : ''}
        </td>
        <td>${esc(regText)}</td>
        <td>${esc(archBucketLabel(f.bucket_type))}</td>
        <td>${archLinkBadge(f.link_status)}</td>
        <td class="num" style="white-space:nowrap">${sizeStr}</td>
        <td style="white-space:nowrap">${fmtDate(f.created_at)}</td>
        <td style="white-space:nowrap">
          <button class="btn ghost" style="padding:4px 9px;font-size:13px" onclick="previewArchiveFile('${esc(f.id)}')">보기</button>
          <button class="btn ghost" style="padding:4px 9px;font-size:13px" onclick="downloadArchiveFile('${esc(f.id)}')">받기</button>
          ${canReassign ? `<button class="btn ghost" style="padding:4px 9px;font-size:13px" onclick="openArchiveEditModal('${esc(f.id)}','${esc(f.region_id || '')}','${esc(f.notes || '')}','${esc(f.original_name || '')}')">분류</button>` : ''}
          ${canDelete ? `<button class="btn danger" style="padding:4px 9px;font-size:13px" onclick="deleteArchiveFile('${esc(f.id)}','${esc(f.original_name || '')}')">삭제</button>` : ''}
        </td>
      </tr>`;
    }).join('');

    box.innerHTML = `<table>
      <thead><tr>
        <th>파일명 / 메모</th><th>소속 지역</th><th>구분</th><th>연결</th><th class="num">용량</th><th>등록일</th><th>작업</th>
      </tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>`;

    const off = S._archOffset || 0;
    const lim = 60;
    const pager = $('archPager');
    if (pager) {
      let pgHtml = '';
      if (off > 0) pgHtml += `<button class="btn ghost" onclick="moveArchivePage(${Math.max(0, off - lim)})">이전 60건</button>`;
      pgHtml += `<span style="align-self:center;font-size:14px;color:var(--sub)">${off + 1} ~ ${Math.min(off + files.length, total)} / 총 ${total.toLocaleString()}건</span>`;
      if (off + files.length < total) pgHtml += `<button class="btn ghost" onclick="moveArchivePage(${off + lim})">다음 60건</button>`;
      pager.innerHTML = pgHtml;
    }
  } catch (e) {
    box.innerHTML = `<div class="msg bad">보관함을 불러오지 못했습니다: ${esc(e.message)}</div>`;
  }
}

function moveArchivePage(nextOff) {
  S._archOffset = Math.max(0, nextOff);
  loadArchiveFiles({ withSummary: false });
}

async function previewArchiveFile(id) {
  try {
    const res = await simonyApiJson(`/api/archive/files/${encodeURIComponent(id)}/url`, { method: 'GET' });
    const f = res.file || {};
    const mime = String(f.mime_type || '').toLowerCase();
    const url = res.url;
    document.getElementById('archPreviewOverlay')?.remove();
    const ov = document.createElement('div');
    ov.id = 'archPreviewOverlay';
    ov.className = 'overlay';

    let bodyHtml = '';
    if (mime.startsWith('image/')) {
      bodyHtml = `<div style="text-align:center;max-height:74vh;overflow:auto;background:#111;border-radius:8px;padding:10px">
        <img src="${esc(url)}" alt="${esc(f.original_name || '이미지')}" style="max-width:100%;max-height:70vh;object-fit:contain">
      </div>`;
    } else if (mime === 'application/pdf') {
      bodyHtml = `<iframe src="${esc(url)}" style="width:100%;height:74vh;border:1px solid var(--line);border-radius:8px;background:#fff"></iframe>`;
    } else {
      bodyHtml = `<div class="msg info" style="margin:14px 0">
        이 파일 형식(<b>${esc(f.mime_type || '문서')}</b>)은 브라우저 직접 미리보기를 지원하지 않습니다.<br>
        아래 <b>파일 내려받기</b> 버튼을 눌러 PC에서 열어 보세요.
      </div>`;
    }

    ov.innerHTML = `<div class="modal" style="max-width:960px;width:95vw">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px">
        <h3 style="margin:0;word-break:break-all">📄 ${esc(f.original_name || '파일 미리보기')}</h3>
        <button class="btn ghost" onclick="document.getElementById('archPreviewOverlay')?.remove()">닫기</button>
      </div>
      ${bodyHtml}
      <div class="actions" style="margin-top:12px">
        <button class="btn" onclick="downloadArchiveFile('${esc(id)}')">파일 내려받기</button>
        <button class="btn ghost" onclick="document.getElementById('archPreviewOverlay')?.remove()">닫기</button>
      </div>
    </div>`;
    ov.addEventListener('click', ev => { if (ev.target === ov) ov.remove(); });
    document.body.appendChild(ov);
  } catch (e) {
    toast(e.message, 'bad');
  }
}

async function downloadArchiveFile(id) {
  try {
    const res = await simonyApiJson(`/api/archive/files/${encodeURIComponent(id)}/url?download=1`, { method: 'GET' });
    const a = document.createElement('a');
    a.href = res.url;
    a.download = res.file?.original_name || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

function openArchiveUploadModal() {
  document.getElementById('archUpOverlay')?.remove();
  const ov = document.createElement('div');
  ov.id = 'archUpOverlay';
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal" style="max-width:540px">
    <h3>📤 보관함에 파일 올리기</h3>
    <div id="archUpMsg"></div>
    <div class="field"><label>귀속 지역</label>
      <select id="archUpReg">
        ${isSuper() ? '<option value="">미분류 (최종관리자 전용)</option>' : ''}
        ${regionOptionsHTML('', { plain: true })}
      </select>
    </div>
    <div class="field"><label>메모 (선택)</label>
      <input type="text" id="archUpNotes" placeholder="예: 2026 창원 교육 자료 원본">
    </div>
    <div class="field"><label>파일 선택 (최대 20개, 개당 25MB 이하)</label>
      <input type="file" id="archUpFiles" multiple>
    </div>
    <div class="actions">
      <button class="btn" id="archUpBtn" onclick="submitArchiveUpload()">업로드 시작</button>
      <button class="btn ghost" onclick="document.getElementById('archUpOverlay')?.remove()">취소</button>
    </div>
  </div>`;
  document.body.appendChild(ov);
}

async function submitArchiveUpload() {
  const inp = document.getElementById('archUpFiles');
  const files = [...(inp?.files || [])];
  const msg = document.getElementById('archUpMsg');
  const btn = document.getElementById('archUpBtn');
  if (!files.length) { msg.innerHTML = '<div class="msg bad">올릴 파일을 선택해 주세요.</div>'; return; }

  const fd = new FormData();
  files.forEach(f => fd.append('files', f));
  const rid = document.getElementById('archUpReg')?.value || '';
  if (rid) fd.append('region_id', rid);
  const notes = document.getElementById('archUpNotes')?.value?.trim() || '';
  if (notes) fd.append('notes', notes);
  if (S.activeCycleId) fd.append('cycle_id', S.activeCycleId);
  fd.append('bucket_type', 'archive');
  fd.append('link_status', 'unlinked');

  btn.disabled = true; btn.textContent = '올리는 중…';
  try {
    const res = await apiCall('/api/archive/upload', { method: 'POST', body: fd });
    const data = await res.json();
    document.getElementById('archUpOverlay')?.remove();
    toast(`보관함에 ${data.count || files.length}개 파일이 등록되었습니다.`);
    await loadArchiveFiles({ withSummary: true });
  } catch (e) {
    msg.innerHTML = `<div class="msg bad">${esc(e.message)}</div>`;
    btn.disabled = false; btn.textContent = '업로드 시작';
  }
}

function openArchiveEditModal(id, curReg, curNotes, origName) {
  document.getElementById('archEditOverlay')?.remove();
  const ov = document.createElement('div');
  ov.id = 'archEditOverlay';
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal" style="max-width:480px">
    <h3>🏷️ 파일 지역 분류 · 메모 수정</h3>
    <div class="hint" style="margin-bottom:10px;word-break:break-all">${esc(origName)}</div>
    <div id="archEditMsg"></div>
    <div class="field"><label>소속 지역</label>
      <select id="archEditReg">
        ${isSuper() ? `<option value="" ${!curReg ? 'selected' : ''}>미분류 (최종관리자 전용)</option>` : ''}
        ${regionOptionsHTML(curReg || '', { plain: true })}
      </select>
    </div>
    <div class="field"><label>메모</label>
      <input type="text" id="archEditNotes" value="${esc(curNotes || '')}">
    </div>
    <div class="actions">
      <button class="btn" id="archEditSave" onclick="submitArchiveEdit('${esc(id)}')">저장</button>
      <button class="btn ghost" onclick="document.getElementById('archEditOverlay')?.remove()">취소</button>
    </div>
  </div>`;
  document.body.appendChild(ov);
}

async function submitArchiveEdit(id) {
  const reg = document.getElementById('archEditReg')?.value || '';
  const notes = document.getElementById('archEditNotes')?.value || '';
  const btn = document.getElementById('archEditSave');
  btn.disabled = true; btn.textContent = '저장 중…';
  try {
    await simonyApiJson(`/api/archive/files/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { region_id: reg || null, notes },
    });
    document.getElementById('archEditOverlay')?.remove();
    toast('파일 분류 정보가 수정되었습니다.');
    await loadArchiveFiles({ withSummary: true });
  } catch (e) {
    document.getElementById('archEditMsg').innerHTML = `<div class="msg bad">${esc(e.message)}</div>`;
    btn.disabled = false; btn.textContent = '저장';
  }
}

async function deleteArchiveFile(id, origName) {
  if (!confirm(`[${origName || id}] 파일을 보관함과 R2 스토리지에서 영구 삭제할까요?`)) return;
  try {
    await simonyApiJson(`/api/archive/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('보관함 파일이 삭제되었습니다.');
    await loadArchiveFiles({ withSummary: true });
  } catch (e) {
    toast(e.message, 'bad');
  }
}
