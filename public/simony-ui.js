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
