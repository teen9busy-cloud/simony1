// Builds public/index.html & public/dolboni/ from Simony 1.0 source with Worker/R2 + Multi-Year Cycles
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'index.html');
const DST = path.join(ROOT, 'public', 'index.html');

let html = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');

function replaceMust(target, replacement, label) {
  if (!html.includes(target)) {
    throw new Error(`Target not found for [${label}]: ${target.slice(0, 100)}`);
  }
  html = html.replace(target, replacement);
}

// 1. Replace Supabase CDN SDK with same-origin Worker proxy client
replaceMust(
  '<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>',
  '<script src="/simony-client.js"></script>',
  'supabaseCdnScript'
);

// 2. Scrub direct Supabase anon key & Cloud Run URL (same-origin Worker)
replaceMust(
  `const SUPABASE_URL = 'https://jrpbdhhnyyjsuohnvapu.supabase.co';
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImpycGJkaGhueXlqc3VvaG52YXB1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ1NDU4NzcsImV4cCI6MjEwMDEyMTg3N30.A3AzUOpriCJ2P4BBMR2tev13HCRJvoFr7_wt3_OBa2Q';
const API_URL      = 'https://simony-api2-400964231306.asia-northeast3.run.app';`,
  `const SUPABASE_URL = location.origin;
const SUPABASE_KEY = 'same-origin-worker-session';
const API_URL      = '';`,
  'configConstants'
);

// 3. Same-origin apiBase & apiCall (uses HttpOnly cookies + CSRF header)
replaceMust(
  `function apiBase(){
  return (API_URL || localStorage.getItem('sb_api') || '').replace(/\\/$/,'');
}
async function apiCall(path, opts){
  const base = apiBase();
  if(!base) throw new Error('백엔드 주소가 설정되지 않았습니다. 관리 → 내담자 DB 화면에서 등록하세요.');
  const { data:{ session } } = await sb.auth.getSession();
  const headers = Object.assign({}, opts?.headers||{});
  if(session?.access_token) headers['Authorization'] = 'Bearer '+session.access_token;
  const res = await fetch(base+path, Object.assign({}, opts, { headers }));
  if(!res.ok){
    let msg = res.status+' 오류';
    try{ const j = await res.json(); msg = j.error || msg; }catch(e){}
    throw new Error(msg);
  }
  return res;
}`,
  `function apiBase(){
  return location.origin;
}
async function apiCall(p, opts){
  const headers = Object.assign({ 'X-SM-Req': '1' }, opts?.headers||{});
  const res = await fetch(p, Object.assign({ credentials: 'same-origin' }, opts, { headers }));
  if(!res.ok){
    let msg = res.status+' 오류';
    try{ const j = await res.json(); msg = j.error || msg; }catch(e){}
    throw new Error(msg);
  }
  return res;
}`,
  'apiCallReplacement'
);

// 4. Add Cycle Selector & Closed Banner to main header
replaceMust(
  `  <header>
    <h1>시모니 1.0</h1>
    <span class="ver" id="verTag"></span>`,
  `  <header>
    <h1>시모니 1.0</h1>
    <span class="ver" id="verTag"></span>
    <select id="cycleSelect" onchange="onCycleChange(this.value)" title="과업(사업 연도) 선택"
      style="margin-left:10px;padding:4px 9px;border-radius:7px;border:1px solid #334155;background:#1e293b;color:#f8fafc;font-size:12.5px;font-weight:600;max-width:260px"></select>`,
  'headerCycleSelect'
);
replaceMust(
  `    <nav class="tabs" id="tabs"></nav>
    <div id="content"></div>`,
  `    <div id="cycleClosedBanner" class="hidden"></div>
    <nav class="tabs" id="tabs"></nav>
    <div id="content"></div>`,
  'headerClosedBanner'
);

// 5. Update APP_VERSION tag
replaceMust(
  `const APP_VERSION = '2026-10-12 상담사한표';`,
  `const APP_VERSION = '2026-12-02 다년도·R2 통합';`,
  'appVersion'
);

// 6. Login & enterApp -> handle MUST_CHANGE_PASSWORD + load cycles cleanly
replaceMust(
  `  const { error } = await sb.auth.signInWithPassword({ email, password });`,
  `  const { data: loginData, error } = await sb.auth.signInWithPassword({ email: raw, password });`,
  'loginUsernamePassthrough'
);
replaceMust(
  `  await enterApp();`,
  `  if (loginData?.must_change_password) { show('appView'); openForceChangePwModal(); return; }
  await enterApp();`,
  'loginMustChangeHook'
);
replaceMust(
  `  const { data:{ user } } = await sb.auth.getUser();

  const { data: me } = await sb.from('users').select('*').eq('auth_user_id', user.id).maybeSingle();
  if(!me){
    show('loginView');
    $('loginMsg').innerHTML = '<div class="msg bad">이 계정은 아직 시모니 사용자로 등록되지 않았습니다.'
      + '<br>관리자에게 users 테이블 등록을 요청하세요.</div>';
    await sb.auth.signOut();
    loadRememberedEmail();
    return;
  }
  S.me = me;`,
  `  const { data:{ user } } = await sb.auth.getUser();
  const me = user?.user_metadata || null;
  if(!me || !me.id){
    show('loginView');
    $('loginMsg').innerHTML = '<div class="msg bad">이 계정은 아직 시모니 사용자로 등록되지 않았습니다.'
      + '<br>관리자에게 계정 등록을 요청하세요.</div>';
    await sb.auth.signOut();
    loadRememberedEmail();
    return;
  }
  if (me.must_change_password) {
    show('appView');
    openForceChangePwModal();
    return;
  }
  S.me = me;
  S.cycles = user?.cycles || [];`,
  'enterAppSessionProfile'
);
replaceMust(
  `  renderTabs();`,
  `  initActiveCycle();
  renderTabs();`,
  'enterAppInitCycle'
);

// 7. Upgrade WebP image compression (1600px / 2200px signature) + cycle_id/region_id on uploads
replaceMust(
  `        const name = file.name.replace(/\\.[^.]+$/, '') + '.jpg';
        resolve(new File([blob], name, { type:'image/jpeg' }));
      }, 'image/jpeg', PHOTO_QUALITY);`,
  `        const ext = (blob.type === 'image/webp') ? '.webp' : '.jpg';
        const name = file.name.replace(/\\.[^.]+$/, '') + ext;
        resolve(new File([blob], name, { type: blob.type || 'image/jpeg' }));
      }, (function(){ try { const t = document.createElement('canvas'); return t.toDataURL('image/webp').startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg'; } catch { return 'image/jpeg'; } })(), PHOTO_QUALITY);`,
  'webpCompression'
);
replaceMust(
  `    fd.append('kind', 'report');
    const res = await apiCall('/api/files/upload', { method:'POST', body:fd });`,
  `    fd.append('kind', 'report');
    if (S.activeCycleId) fd.append('cycle_id', S.activeCycleId);
    const fReg = $('f_region')?.value || S.client?.region_id || S.regions?.[0]?.id || '';
    if (fReg) fd.append('region_id', fReg);
    const res = await apiCall('/api/files/upload', { method:'POST', body:fd });`,
  'uploadCycleRegionMeta'
);

// 8. Admin Navigation: add 과업 관리 ('cycles'), 보관함 ('archive') & wire adminSpecial()
replaceMust(
  `    ['명부·기록', [['grid','내담자 명부'], ['records','전체 기록'],
                   ['listup','리스트업'],  ['trash','휴지통']]],`,
  `    ['명부·기록', [['grid','내담자 명부'], ['records','전체 기록'],
                   ['listup','리스트업'], ['cycles','과업 관리'], ['archive','보관함'], ['trash','휴지통']]],`,
  'adminNavCyclesTab'
);
replaceMust(
  `  else if(sub==='listup') adminListUp();`,
  `  else if(sub==='listup') adminListUp();
  else if(sub==='cycles') adminCycles();
  else if(sub==='archive') adminArchive();
  else if(sub==='special') adminSpecial();`,
  'adminTabDispatch'
);
replaceMust(
  `    html += qsoon('특수 상담 리스트','심층·긴급 상담 모아보기',
      '특수 상담 리스트는 준비 중입니다. 지금은 기록 목록에서 폼별로 볼 수 있습니다.');`,
  `    html += qbtn('특수 상담 리스트','심층·긴급 상담 모아보기',"openTab('admin:special')");`,
  'homeSpecialButton'
);

// 9. Password policy 10 chars alignment in User Admin modal
replaceMust(
  `<input type="text" id="m_upw" placeholder="6자 이상">`,
  `<input type="text" id="m_upw" placeholder="10자 이상">`,
  'pwPlaceholder1'
);
replaceMust(
  `if(pw.length<6){ toast('비밀번호는 6자 이상으로 정해 주세요','bad');`,
  `if(pw.length<10){ toast('비밀번호는 10자 이상으로 정해 주세요','bad');`,
  'pwLenCheck1'
);
replaceMust(
  `<input type="text" id="m_newpw" placeholder="6자 이상">`,
  `<input type="text" id="m_newpw" placeholder="10자 이상">`,
  'pwPlaceholder2'
);
replaceMust(
  `if(pw.length<6){ toast('6자 이상으로 정해 주세요','bad'); return false; }`,
  `if(pw.length<10){ toast('10자 이상으로 정해 주세요','bad'); return false; }`,
  'pwLenCheck2'
);

// 10. Public Simple Test & Public Survey -> call Worker /api/public/* (zero browser Supabase dependency)
replaceMust(
  `  let query = sb.from('regions').select('id,name');
  query = fixedRegion ? query.eq('id', fixedRegion) : query.is('parent_id', null);
  const { data, error } = await query;`,
  `  let data = null, error = null;
  try {
    const r = await simonyApiJson('/api/public/regions', { method: 'GET' });
    const all = r.regions || [];
    data = fixedRegion ? all.filter(x => x.id === fixedRegion) : all.filter(x => !x.parent_id);
  } catch (e) { error = e; }`,
  'publicTestRegions'
);
replaceMust(
  `  const { error } = await sb.rpc('submit_public_simple_test', {
    p_region_id: regionId,
    p_name: name,
    p_birth: birth,
    p_ptsd_score: ptsd,
    p_dep_score: dep,
    p_suicide_risk: suicide,
    p_answers: answersObj,
  });`,
  `  let error = null;
  try {
    await simonyApiJson('/api/public/simple-tests', {
      method: 'POST',
      body: {
        region_id: regionId,
        name,
        birth,
        ptsd_score: ptsd,
        dep_score: dep,
        suicide_risk: suicide,
        answers: answersObj,
      },
    });
  } catch (e) { error = e; }`,
  'publicTestSubmit'
);
replaceMust(
  `  const [{ data:regs, error:rErr }, { data:qs, error:qErr }] = await Promise.all([
    fixedRegion ? sb.from('regions').select('id,name').eq('id', fixedRegion)
                : sb.from('regions').select('id,name').is('parent_id', null),
    sb.from('survey_questions').select('*').eq('is_active',true).order('sort_order'),
  ]);`,
  `  let regs = null, qs = null, rErr = null, qErr = null;
  try {
    const [r1, r2] = await Promise.all([
      simonyApiJson('/api/public/regions', { method: 'GET' }),
      simonyApiJson('/api/public/survey-questions', { method: 'GET' }),
    ]);
    const allRegs = r1.regions || [];
    regs = fixedRegion ? allRegs.filter(x => x.id === fixedRegion) : allRegs.filter(x => !x.parent_id);
    qs = r2.questions || [];
  } catch (e) { rErr = e; }`,
  'publicSurveyLoad'
);
replaceMust(
  `    const [a, b] = await Promise.all([
      sb.from('regions').select('id,name,sort_order').eq('parent_id', rid).order('sort_order'),
      sb.rpc('public_departments', { p_region_id: rid }),
    ]);
    subs = a.data || [];
    deps = (b.data || []).map(d=>d.name);`,
  `    const [r1, r2] = await Promise.all([
      simonyApiJson('/api/public/regions', { method: 'GET' }),
      simonyApiJson('/api/public/departments?region_id=' + encodeURIComponent(rid), { method: 'GET' }),
    ]);
    subs = (r1.regions || []).filter(x => x.parent_id === rid);
    deps = (r2.departments || []).map(d => d.name);`,
  'publicSurveyOffices'
);
replaceMust(
  `  const { error } = await sb.from('survey_responses').insert(row);`,
  `  let error = null;
  try {
    await simonyApiJson('/api/public/survey-responses', { method: 'POST', body: row });
  } catch (e) { error = e; }`,
  'publicSurveySubmit'
);

// 11. uploadPdfs -> sequential 1-PDF-per-request to Cloudflare Workers with cycle_id & live counter
replaceMust(
  `async function uploadPdfs(files){
  if(!files || !files.length) return;
  const box=$('pdfResult');
  box.innerHTML=\`<div class="empty">\${files.length}개 파일을 읽고 분석하는 중입니다…
    <br>장수에 따라 1분 이상 걸릴 수 있습니다.</div>\`;
  try{
    const fd=new FormData();
    [...files].forEach(f=>fd.append('files', f));
    fd.append('user_id', S.me.id);
    const res = await apiCall('/api/comp-tests/upload', { method:'POST', body:fd });
    const r = await res.json();`,
  `async function uploadPdfs(files){
  const list = [...(files||[])];
  if(!list.length) return;
  const box=$('pdfResult');
  try{
    const allResults = [];
    for(let idx = 0; idx < list.length; idx++){
      const f = list[idx];
      box.innerHTML=\`<div class="empty">[\${idx+1}/\${list.length}] <b>\${esc(f.name)}</b> AI 분석·R2 저장 중…</div>\`;
      const fd = new FormData();
      fd.append('files', f);
      if (S.activeCycleId) fd.append('cycle_id', S.activeCycleId);
      try {
        const res = await apiCall('/api/comp-tests/upload', { method:'POST', body:fd });
        const j = await res.json();
        allResults.push(...(j.results || []));
      } catch (fe) {
        allResults.push({ original: f.name, status: 'failed', reason: fe.message });
      }
    }
    const r = { count: allResults.length, results: allResults };`,
  'uploadPdfsSequential'
);

// 12. Sync apply sends cycle_id too
replaceMust(
  `    fd.append('user_id', S.me.id);
    const res = await apiCall('/api/clients/sync/apply', { method:'POST', body:fd });`,
  `    fd.append('user_id', S.me.id);
    if (S.activeCycleId) fd.append('cycle_id', S.activeCycleId);
    const res = await apiCall('/api/clients/sync/apply', { method:'POST', body:fd });`,
  'syncApplyCycleId'
);

// 13. Multi-Year Cycle Scoping across Records, Save, ListUp, CSV Exports, Stats, and Client Timeline
replaceMust(
  `  const base = {
    form_id: S.form.id,
    region_id: $('f_region').value,
    data,
    author_id: S.me.id,
    author_name: S.me.name,
  };`,
  `  if(typeof isActiveCycleLocked === 'function' && isActiveCycleLocked()){
    toast('마감된 과업은 읽기 전용입니다. 상단에서 진행 중인 과업을 선택하세요.', 'bad');
    return;
  }
  const base = {
    form_id: S.form.id,
    cycle_id: S.activeCycleId || null,
    region_id: $('f_region').value,
    data,
    author_id: S.me.id,
    author_name: S.me.name,
  };`,
  'saveRecordCycleGuard'
);

replaceMust(
  `    let q = sb.from('clients').select('*').order('name');
    if(regionId) q = q.eq('region_id', regionId);
    const { data: clients, error } = await q.limit(LU_MAX_CLIENTS);
    if(error) throw error;

    const ids = (clients||[]).map(c=>c.id);
    let recs = [], tests = [], comps = [];
    if(ids.length){
      // 사람이 많으면 in(...) 목록이 너무 길어지므로 500명씩 나눠 묻습니다
      const chunks = [];
      for(let i=0;i<ids.length;i+=500) chunks.push(ids.slice(i,i+500));
      for(const part of chunks){
        const [a,b,c] = await Promise.all([
          sb.from('form_records').select('*').in('client_id', part).limit(20000),
          sb.from('simple_tests').select('client_id,tested_at,ptsd_score,dep_score,suicide_risk')
            .in('client_id', part).order('tested_at',{ascending:false}).limit(20000),
          sb.from('comp_tests').select('client_id').in('client_id', part).limit(20000),
        ]);
        recs = recs.concat(a.data||[]);
        tests = tests.concat(b.data||[]);
        comps = comps.concat(c.data||[]);
      }
    }`,
  `    let clients = [];
    const carriedMap = {};
    const snapMap = {};
    let usedCycleMembers = false;
    if(S.activeCycleId){
      const cmRows = await svFetchAll(() =>
        sb.from('cycle_members').select('client_id,dept_snapshot,station_snapshot,status,carried_over')
          .eq('cycle_id', S.activeCycleId).order('client_id')
      );
      if(cmRows.length){
        usedCycleMembers = true;
        cmRows.forEach(cm => { carriedMap[cm.client_id] = !!cm.carried_over; snapMap[cm.client_id] = cm; });
        const cmIds = cmRows.map(x => x.client_id);
        for(let i=0; i<cmIds.length; i+=300){
          let cq = sb.from('clients').select('*').in('id', cmIds.slice(i, i+300)).order('id');
          if(regionId) cq = cq.eq('region_id', regionId);
          const { data: partClients, error: cErr } = await cq;
          if(cErr) throw cErr;
          clients = clients.concat(partClients || []);
        }
        clients.sort((a,b) => String(a.name||'').localeCompare(String(b.name||''), 'ko'));
      }
    }
    if(!usedCycleMembers){
      clients = await svFetchAll(() => {
        let q = sb.from('clients').select('*').order('id');
        if(regionId) q = q.eq('region_id', regionId);
        return q;
      });
      clients.sort((a,b) => String(a.name||'').localeCompare(String(b.name||''), 'ko'));
    }

    const ids = clients.map(c=>c.id);
    let recs = [], tests = [], comps = [];
    if(ids.length){
      const chunks = [];
      for(let i=0;i<ids.length;i+=300) chunks.push(ids.slice(i,i+300));
      for(const part of chunks){
        const [a,b,c] = await Promise.all([
          svFetchAll(() => {
            let rq = sb.from('form_records').select('*').in('client_id', part).order('id');
            if(S.activeCycleId) rq = rq.eq('cycle_id', S.activeCycleId);
            return rq;
          }),
          svFetchAll(() => {
            let tq = sb.from('simple_tests').select('client_id,tested_at,ptsd_score,dep_score,suicide_risk')
              .in('client_id', part).order('tested_at',{ascending:false}).order('id');
            if(S.activeCycleId) tq = tq.eq('cycle_id', S.activeCycleId);
            return tq;
          }),
          svFetchAll(() => {
            let cq = sb.from('comp_tests').select('client_id').in('client_id', part).order('id');
            if(S.activeCycleId) cq = cq.eq('cycle_id', S.activeCycleId);
            return cq;
          }),
        ]);
        recs = recs.concat(a||[]);
        tests = tests.concat(b||[]);
        comps = comps.concat(c||[]);
      }
    }`,
  'loadListUpCycles'
);

replaceMust(
  `        id: c.id, name: c.name || '', birth: c.birth_date || '',`,
  `        id: c.id, name: (c.name || '') + (carriedMap[c.id] ? ' [이월]' : ''), birth: c.birth_date || '',`,
  'loadListUpCarriedLabel'
);
replaceMust(
  `      truncated: (clients||[]).length >= LU_MAX_CLIENTS,`,
  `      truncated: false,`,
  'loadListUpNoTruncate'
);

replaceMust(
  `function buildRecordsQuery(){
  let q = sb.from('form_records').select('*').order('created_at',{ascending:false});`,
  `function buildRecordsQuery(){
  let q = sb.from('form_records').select('*').order('created_at',{ascending:false}).order('id');
  if(S.activeCycleId) q = q.eq('cycle_id', S.activeCycleId);`,
  'buildRecordsQueryCycle'
);

replaceMust(
  `async function exportGridCSV(){
  toast('내려받을 목록을 모으는 중…');
  const { data, error } = await buildGridQuery().limit(5000);
  if(error){ toast('내려받지 못했습니다: '+error.message,'bad'); return; }
  const hidden = S._gridHidden || [];
  const cols = GRID_COLUMNS.filter(([k])=>!hidden.includes(k));
  const rows = (data||[]).map(c=>{ const v = gridRowValues(c); return cols.map(([k])=>v[k]); });
  if(data && data.length===5000){
    toast('내담자가 5,000명이 넘어 앞의 5,000명만 담았습니다. 지역이나 검색어로 좁혀서 다시 받아 주세요.','bad');
  }
  downloadCSV('시모니_내담자명부.csv', cols.map(([,l])=>l), rows);
}`,
  `async function exportGridCSV(){
  toast('내려받을 전체 명단을 모으는 중…');
  let data;
  try{ data = await svFetchAll(() => buildGridQuery().order('id')); }
  catch(error){ toast('내려받지 못했습니다: '+error.message,'bad'); return; }
  const hidden = S._gridHidden || [];
  const cols = GRID_COLUMNS.filter(([k])=>!hidden.includes(k));
  const rows = (data||[]).map(c=>{ const v = gridRowValues(c); return cols.map(([k])=>v[k]); });
  downloadCSV('시모니_내담자명부.csv', cols.map(([,l])=>l), rows);
}`,
  'exportGridCSVPaginated'
);

replaceMust(
  `async function exportRecordsCSV(){
  toast('내려받을 목록을 모으는 중…');
  const { data, error } = await buildRecordsQuery().limit(5000);
  if(error){ toast('내려받지 못했습니다: '+error.message,'bad'); return; }
  const hidden = S._recHidden || [];
  const cols = REC_COLUMNS.filter(([k])=>!hidden.includes(k));
  const rows = (data||[]).map(r=>{ const v = recRowValues(r); return cols.map(([k])=>v[k]); });
  if(data && data.length===5000){
    toast('기록이 5,000건이 넘어 앞의 5,000건만 담았습니다. 폼·지역·기간으로 좁혀서 다시 받아 주세요.','bad');
  }
  downloadCSV('시모니_전체기록.csv', cols.map(([,l])=>l), rows);
}`,
  `async function exportRecordsCSV(){
  toast('내려받을 전체 기록을 모으는 중…');
  let data;
  try{ data = await svFetchAll(() => buildRecordsQuery()); }
  catch(error){ toast('내려받지 못했습니다: '+error.message,'bad'); return; }
  const hidden = S._recHidden || [];
  const cols = REC_COLUMNS.filter(([k])=>!hidden.includes(k));
  const rows = (data||[]).map(r=>{ const v = recRowValues(r); return cols.map(([k])=>v[k]); });
  downloadCSV('시모니_전체기록.csv', cols.map(([,l])=>l), rows);
}`,
  'exportRecordsCSVPaginated'
);

// 14. Multi-form stats: select full data instead of JSON-path aliases + scope to activeCycleId
replaceMust(
  `  const selectCols = 'id,form_id,region_id,client_id,client_internal_id,client_name,birth_date,gender,group_id,created_at,author_id,author_name,' +
    'consult_date:data->>consult_date,station:data->>station,rank:data->>rank,age_group:data->>age_group,' +
    'job:data->>job,duty:data->>duty,stress:data->>stress,stress_factor:data->>stress_factor,' +
    'problem_type:data->problem_type,path:data->>path,method:data->>method,place:data->>place,action:data->>action,' +
    'disaster_action:data->>disaster_action,call_action_plan:data->>call_action_plan,' +
    'prev_exp:data->>prev_exp,med_exp:data->>med_exp,' +
    'sub_cat:data->>sub_cat,sub_cat_life:data->>sub_cat_life,life_test_type:data->>life_test_type,' +
    'mdate:data->>mdate,opendays:data->>opendays,calls:data->>calls';

  const buildQuery = () => {
    let q = sb.from('form_records')
      .select(selectCols, { count: 'exact' })
      .in('form_id', targetFormIds)
      .order('id');
    if(rids && rids.length > 0){
      q = q.in('region_id', rids);
    }
    return q;
  };

  const rawRecs = await svFetchAll(buildQuery);`,
  `  const selectCols = 'id,form_id,cycle_id,region_id,client_id,client_internal_id,client_name,birth_date,gender,group_id,created_at,author_id,author_name,data';
  const buildQuery = () => {
    let q = sb.from('form_records')
      .select(selectCols, { count: 'exact' })
      .in('form_id', targetFormIds)
      .order('id');
    if(S.activeCycleId) q = q.eq('cycle_id', S.activeCycleId);
    if(rids && rids.length > 0){
      q = q.in('region_id', rids);
    }
    return q;
  };
  const rawRecs = (await svFetchAll(buildQuery)).map(r => {
    const d = r.data || {};
    return {
      ...r,
      consult_date: d.consult_date, station: d.station, rank: d.rank, age_group: d.age_group,
      job: d.job, duty: d.duty, stress: d.stress, stress_factor: d.stress_factor,
      problem_type: d.problem_type, path: d.path, method: d.method, place: d.place, action: d.action,
      disaster_action: d.disaster_action, call_action_plan: d.call_action_plan,
      prev_exp: d.prev_exp, med_exp: d.med_exp, sub_cat: d.sub_cat, sub_cat_life: d.sub_cat_life,
      life_test_type: d.life_test_type, mdate: d.mdate, opendays: d.opendays, calls: d.calls,
    };
  });`,
  'multiStatsSelectDataAndCycle'
);

replaceMust(
  `  let q = sb.from('form_records').select('*').eq('form_id', fid).limit(5000);
  if(reg) q = q.eq('region_id', reg);
  else if(!isSuper()) q = q.in('region_id', S.regions.map(r=>r.id));
  if(from) q = q.gte('created_at', from);
  if(to) q = q.lte('created_at', to+'T23:59:59');
  const { data: recs, error } = await q;
  if(error){ $('statBody').innerHTML=\`<div class="panel"><div class="msg bad">\${esc(error.message)}</div></div>\`; return; }`,
  `  let recs = [];
  try{
    recs = await svFetchAll(() => {
      let q = sb.from('form_records').select('*').eq('form_id', fid).order('id');
      if(S.activeCycleId) q = q.eq('cycle_id', S.activeCycleId);
      if(reg) q = q.eq('region_id', reg);
      else if(!isSuper()) q = q.in('region_id', S.regions.map(r=>r.id));
      if(from) q = q.gte('created_at', from);
      if(to) q = q.lte('created_at', to+'T23:59:59');
      return q;
    });
  }catch(error){
    $('statBody').innerHTML=\`<div class="panel"><div class="msg bad">\${esc(error.message)}</div></div>\`; return;
  }`,
  'singleStatsCyclePaginated'
);

// 15. Client Detail Timeline -> all-year timeline with year dividers & cycle/cumulative badges
replaceMust(
  `  // 상담 이력
  html += \`<div class="panel"><h2>상담 이력</h2>\`;
  if(!recs?.length){
    html += \`<div class="empty">아직 기록이 없습니다.</div>\`;
  }else{
    html += \`<div class="tl">\`;
    recs.forEach((r,i)=>{
      const preview = Object.values(r.data||{})
        .filter(v=>typeof v==='string' && v.length>8).slice(0,2).join(' · ');
      html += \`<div class="tl-item" onclick="openClientRecord(\${i})">
        <div class="tl-date">\${fmtDate(r.created_at)} · \${esc(r.author_name||'')}
          · \${esc(rname[r.region_id]||'')}</div>
        <div class="tl-title">\${esc(fname[r.form_id]||'기록')}</div>
        <div class="tl-body">\${esc(preview||'상세 보기')}</div></div>\`;
    });
    html += \`</div>\`;
  }
  html += \`</div>\`;`,
  `  // 상담 이력 (전체 연도 통산 표시 + 과업별 구분선 + 과업 내 n회기 / 누적 m회기)
  html += \`<div class="panel"><h2>상담 이력 <span class="cnt">누적 \${recs?.length||0}건</span></h2>\`;
  if(!recs?.length){
    html += \`<div class="empty">아직 기록이 없습니다.</div>\`;
  }else if(typeof renderClientTimelineHtml === 'function'){
    html += renderClientTimelineHtml(recs, fname, rname);
  }else{
    html += \`<div class="tl">\`;
    recs.forEach((r,i)=>{
      const preview = Object.values(r.data||{})
        .filter(v=>typeof v==='string' && v.length>8).slice(0,2).join(' · ');
      html += \`<div class="tl-item" onclick="openClientRecord(\${i})">
        <div class="tl-date">\${fmtDate(r.created_at)} · \${esc(r.author_name||'')}
          · \${esc(rname[r.region_id]||'')}</div>
        <div class="tl-title">\${esc(fname[r.form_id]||'기록')}</div>
        <div class="tl-body">\${esc(preview||'상세 보기')}</div></div>\`;
    });
    html += \`</div>\`;
  }
  html += \`</div>\`;`,
  'clientTimelineCycles'
);

// 16. Harden jsq() XSS inside onclick="...jsq(...)...", scrub legacy Cloud Run comment & inject simony-ui.js
replaceMust(
  `const jsq = s => String(s??'').replace(/\\\\/g,'\\\\\\\\').replace(/'/g,"\\\\'")
  .replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/[\\r\\n]/g,' ');`,
  `const jsq = s => String(s??'').replace(/\\\\/g,'\\\\\\\\').replace(/'/g,"\\\\'")
  .replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/[\\r\\n]/g,' ');`,
  'hardenJsq'
);
// 17. Remove obsolete Cloud Run backend URL panel from adminSync()
replaceMust(
  `function adminSync(){
  const api = apiBase();
  const rid = S._syncRegion || S.regions[0]?.id;
  S._syncRegion = rid;
  $('adminBody').innerHTML = \`
  <div class="panel">
    <h2>백엔드 주소</h2>
    <div class="desc">템플릿 생성과 인사이동 대조는 서버가 처리합니다.
      Cloud Run 주소를 한 번만 등록해 두세요.</div>
    \${API_URL ? \`<div class="msg info">파일에 <b>\${esc(API_URL)}</b> 로 정해져 있습니다.
        바꾸려면 simony.html 맨 위의 API_URL 값을 고쳐 주세요.</div>\`
      : \`<div class="searchbar">
        <input type="text" id="apiUrl" value="\${esc(api)}"
          placeholder="https://simony-api-xxxx.run.app">
        <button class="btn" onclick="saveApi()">저장</button>
      </div>\`}
    \${api?'':'<div class="msg bad" style="margin-top:12px">주소가 없어 아래 기능이 동작하지 않습니다.</div>'}
  </div>

  <div class="panel">
    <h2>① 명부 양식 내려받기</h2>`,
  `function adminSync(){
  const rid = S._syncRegion || S.regions[0]?.id;
  S._syncRegion = rid;
  $('adminBody').innerHTML = \`
  <div class="panel">
    <h2>① 명부 양식 내려받기</h2>`,
  'removeLegacyBackendPanel'
);

// 18. Fix renderOps 5000 limit truncation (use svFetchAll) & widen STATS_DEFAULT_START for 2026 migration
replaceMust(
  `  const ids = forms.map(f=>f.id);
  const { data, error } = await sb.from('form_records').select('form_id,data,created_at')
    .in('form_id', ids).limit(5000);
  const box = $('opsBody');
  if(error){ box.innerHTML = \`<div class="msg bad">\${esc(error.message)}</div>\`; return; }`,
  `  const ids = forms.map(f=>f.id);
  const box = $('opsBody');
  let data = [];
  try {
    data = await svFetchAll(() =>
      sb.from('form_records').select('form_id,data,created_at').in('form_id', ids).order('id')
    );
  } catch (err) {
    box.innerHTML = \`<div class="msg bad">\${esc(err?.message || '불러오기 오류')}</div>\`;
    return;
  }`,
  'renderOpsSvFetchAll'
);

replaceMust(
  `const STATS_DEFAULT_START = '2026-10-01';`,
  `const STATS_DEFAULT_START = '2026-01-01';`,
  'statsDefaultStartFullYear'
);

html = html.replaceAll('Cloud Run 서버(simony-api2)', '보안 게이트웨이 서버(Cloudflare Worker)');
const lastBody = html.lastIndexOf('</body>');
if (lastBody < 0) throw new Error('Final </body> not found');
html = html.slice(0, lastBody) + '<script src="/simony-ui.js"></script>\n' + html.slice(lastBody);

fs.mkdirSync(path.dirname(DST), { recursive: true });
fs.writeFileSync(DST, html, 'utf8');
console.log('Built public/index.html cleanly:', html.length, 'bytes');

// 17. Copy dolboni/ -> public/dolboni/ with legacy anon key scrubbed cleanly
function copyDirSync(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirSync(s, d);
    else fs.copyFileSync(s, d);
  }
}
const dolSrc = path.join(ROOT, 'dolboni');
const dolDst = path.join(ROOT, 'public', 'dolboni');
if (fs.existsSync(dolSrc)) {
  copyDirSync(dolSrc, dolDst);
  const appJsPath = path.join(dolDst, 'app.js');
  if (fs.existsSync(appJsPath)) {
    let appJs = fs.readFileSync(appJsPath, 'utf8');
    appJs = appJs
      .replace(/const SUPABASE_URL\s*=.*;/, "const SUPABASE_URL = '';")
      .replace(/const SUPABASE_ANON_KEY\s*=.*;/, "const SUPABASE_ANON_KEY = '';")
      .replace(/if \(window\.supabase\)\s*\{[\s\S]*?createClient[\s\S]*?\}/, "sbClient = null; // Worker 전환 후 오프라인 우선 모드");
    fs.writeFileSync(appJsPath, appJs, 'utf8');
  }
  console.log('Copied & sanitized dolboni PWA -> public/dolboni/');
}
