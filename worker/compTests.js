// Comprehensive Psychological Assessment (comp_tests): Gemini inline PDF + R2 + Deterministic Roster Match
import { sbFetch, sbFetchBinary, writeAudit, writeSysLog } from './supabase.js';
import { canManageRegion, expandRegionSubtree } from './auth.js';
import { normalizeBirth } from './clientSync.js';

const MAX_PDF_BYTES = 10 * 1024 * 1024;
const CHO = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
const JUNG = ['ㅏ','ㅐ','ㅑ','ㅒ','ㅓ','ㅔ','ㅕ','ㅖ','ㅗ','ㅘ','ㅙ','ㅚ','ㅛ','ㅜ','ㅝ','ㅞ','ㅟ','ㅠ','ㅡ','ㅢ','ㅣ'];
const JONG = ['','ㄱ','ㄲ','ㄳ','ㄴ','ㄵ','ㄶ','ㄷ','ㄹ','ㄺ','ㄻ','ㄼ','ㄽ','ㄾ','ㄿ','ㅀ','ㅁ','ㅂ','ㅄ','ㅅ','ㅆ','ㅇ','ㅈ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];

const clean = v => { const s = String(v ?? '').trim(); return s || null; };
const keyName = v => String(v ?? '').replace(/\s+/g, '');

function rootOf(regions, id) {
  let cur = regions.find(r => r.id === id);
  while (cur && cur.parent_id) cur = regions.find(r => r.id === cur.parent_id);
  return cur || null;
}

function findRegionExact(regions, word) {
  const w = String(word || '').replace(/\s+/g, '').replace(/(소방서|소방본부|소방)$/, '');
  if (!w) return null;
  return regions.find(r => String(r.name || '').replace(/\s+/g, '').replace(/(소방서|소방본부|소방)$/, '') === w) || null;
}

function findRegionByName(regions, word) {
  if (!word) return null;
  const w = String(word).replace(/\s+/g, '').replace(/(경상남도|경남|창원시|창원|소방서|소방본부|소방)$/, '');
  if (!w || w.length < 2) return null;
  return findRegionExact(regions, w)
    || regions.find(r => {
      const n = String(r.name || '').replace(/\s+/g, '').replace(/(소방서|소방본부|소방)$/, '');
      return n && (n.includes(w) || w.includes(n));
    }) || null;
}

function parseFilename(filename, regions) {
  const base = String(filename || '').replace(/\.pdf$/i, '');
  const cleaned = base.replace(/[\[\]()]/g, ' ');
  let parts = cleaned.split(/[_\-\s]+/).map(s => s.trim()).filter(Boolean);

  if (parts.length === 1 && /[가-힣]/.test(parts[0]) && /\d/.test(parts[0])) {
    const m = parts[0].match(/^([가-힣]+)(\d{6,8})$/);
    if (m) {
      const hangul = m[1];
      let split = [hangul];
      for (let cut = 1; cut <= hangul.length - 2; cut++) {
        const head = hangul.slice(0, cut), tail = hangul.slice(cut);
        if (/^[가-힣]{2,5}$/.test(tail) && findRegionExact(regions, head)) {
          split = [head, tail];
          break;
        }
      }
      parts = [...split, m[2]];
    }
  }

  const NOT_NAME = /^(결과|결과지|최종|최종본|사본|보고서|검사|검사지|해석|해석지|원본|수정|완료|제출|첨부|파일|자료|양식|복사본|남자|여자|남|여)$/;
  let region = null, name = null, birth = null, testType = null;
  for (const p of parts) {
    const digits = p.replace(/[^0-9]/g, '');
    if (!birth && (digits.length === 8 || digits.length === 6) && digits.length === p.length) {
      const b = normalizeBirth(p);
      if (b) { birth = b; continue; }
    }
    if (!region) {
      const r = findRegionByName(regions, p);
      if (r) { region = r; continue; }
    }
    if (/^(KSCL|MMPI|MMPI-?2|TCI|SCT|HTP|BDI|BAI)/i.test(p)) { testType = p.toUpperCase(); continue; }
    if (!name && /^[가-힣]{2,5}$/.test(p) && !NOT_NAME.test(p)) { name = p; continue; }
  }
  if (!birth && !region) name = null;
  return { region, name, birth, testType };
}

function uint8ToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function askGeminiPdf(env, filename, pdfBytes) {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) return null;
  const model = env.GEMINI_MODEL || 'gemini-3.6-flash';
  const b64 = uint8ToBase64(pdfBytes);

  const prompt = `첨부한 PDF는 소방공무원 심리검사 결과지입니다.
다음 JSON 객체 형식으로만 응답하세요. 추측하지 말고 없는 값은 null로 두세요.

{
  "name": "수검자 이름 (한글 이름만. 지역·숫자·성별 제외)",
  "birth_date": "YYYY-MM-DD 형식 생년월일 또는 null",
  "organization": "소속 소방서·지역 이름 또는 null",
  "age": "연령 숫자만 또는 null",
  "tested_at": "검사일 YYYY-MM-DD 또는 null",
  "test_type": "MMPI | KSCL | 기타",
  "risk_level": "정상 | 관찰요망 | 주의요망",
  "summary": "임상적 소견 요약 (200자 이내, 한국어)",
  "interpretation": "상담사용 해석 요약지 평문 전문"
}

[해석지 작성 지침]
1. 강조 기호(*, # 등) 없이 평문으로 작성하고 서론·결론·출처 인용은 빼세요.
2. 순서: 기본 정보 → 검사 타당도 → 종합 해석 → 주요 증상 척도 분석 → 상담 전략 제언.
3. 전체규준 T점수(예: Pa(71), Sc(50))를 재구성 척도(RC1~RC9)와 혼동하지 말고 정확히 표기하세요.
4. 성명칸에 '거제 구경진 19820801'처럼 지역·생년월일이 붙어 있으면 각각 분리하고, 시행업체명(더 심온 등)은 organization에 넣지 마세요.
5. 생년월일이 없으면 연령으로 역산하지 말고 반드시 null로 두세요.
6. risk_level: T>=70 또는 자살/자해 위험 시 "주의요망", T 60~64 포함 시 "관찰요망", 그 외 "정상".
파일 이름: ${filename}`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{
        role: 'user',
        parts: [
          { inline_data: { mime_type: 'application/pdf', data: b64 } },
          { text: prompt },
        ],
      }],
      generationConfig: {
        temperature: 0, topP: 0.8, topK: 10,
        maxOutputTokens: 8192, responseMimeType: 'application/json',
      },
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`제미나이 호출 실패 (${res.status}) ${errText.slice(0, 200)}`);
  }
  const j = await res.json();
  const raw = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').replace(/```json|```/g, '').trim();
  try { return JSON.parse(raw); } catch { return null; }
}

function ageOn(birthDate, onDate) {
  if (!birthDate) return null;
  const b = new Date(birthDate), t = onDate ? new Date(onDate) : new Date();
  if (isNaN(b) || isNaN(t)) return null;
  let a = t.getFullYear() - b.getFullYear();
  const m = t.getMonth() - b.getMonth();
  if (m < 0 || (m === 0 && t.getDate() < b.getDate())) a--;
  return a;
}

async function matchClient(env, ctx, { name, birth, regionId, regions, age, testedAt }) {
  if (!name) return { client: null, status: 'pending', note: '이름을 읽지 못함', candidates: [] };

  const inAllowed = c => ctx.isSuperAdmin || (c.region_id && ctx.regionSet.has(c.region_id));

  if (!birth) {
    const r = await sbFetch(env, `/rest/v1/clients?name=eq.${encodeURIComponent(name)}&select=*&limit=50`, { useServiceRole: true });
    let pool = (Array.isArray(r.data) ? r.data : []).filter(inAllowed);
    if (!pool.length) return { client: null, status: 'pending', note: '생년월일이 없고 명부에 같은 이름도 없음', candidates: [] };
    if (regionId) {
      const scope = new Set(expandRegionSubtree(regions, [regionId]));
      const inReg = pool.filter(c => scope.has(c.region_id));
      if (inReg.length) pool = inReg;
    }
    if (pool.length === 1) return { client: pool[0], status: 'matched', note: '생년월일 없이 이름·지역으로 확인 (한 명뿐)', candidates: [] };
    if (age) {
      const byAge = pool.filter(c => { const a = ageOn(c.birth_date, testedAt); return a !== null && Math.abs(a - age) <= 2; });
      if (byAge.length === 1) return { client: byAge[0], status: 'matched', note: `생년월일 없이 이름·지역·나이(${age}세)로 확인`, candidates: [] };
      if (byAge.length > 1) pool = byAge;
    }
    return { client: null, status: 'pending', note: `생년월일이 없어 확인 필요 (같은 이름 ${pool.length}명)`, candidates: pool.slice(0, 10) };
  }

  const rEx = await sbFetch(env, `/rest/v1/clients?birth_date=eq.${encodeURIComponent(birth)}&select=*&limit=50`, { useServiceRole: true });
  const exact = (Array.isArray(rEx.data) ? rEx.data : []).filter(inAllowed);
  const sameName = exact.filter(c => keyName(c.name) === keyName(name));
  if (sameName.length === 1) return { client: sameName[0], status: 'matched', note: '이름과 생년월일 정확히 일치', candidates: [] };
  if (sameName.length > 1) {
    if (regionId) {
      const root = rootOf(regions, regionId)?.id || regionId;
      const scope = new Set(expandRegionSubtree(regions, [root]));
      const narrowed = sameName.filter(c => scope.has(c.region_id));
      if (narrowed.length === 1) return { client: narrowed[0], status: 'matched', note: '동명이인을 지역으로 구분', candidates: [] };
    }
    return { client: null, status: 'pending', note: `동명이인 ${sameName.length}명`, candidates: sameName };
  }

  const rNm = await sbFetch(env, `/rest/v1/clients?name=eq.${encodeURIComponent(name)}&select=*&limit=10`, { useServiceRole: true });
  const byName = (Array.isArray(rNm.data) ? rNm.data : []).filter(inAllowed);
  const candidates = [...exact, ...byName].filter((v, i, arr) => arr.findIndex(x => x.id === v.id) === i).slice(0, 10);
  return {
    client: null, status: 'pending',
    note: candidates.length ? '정확히 맞는 사람 없음, 비슷한 후보 있음' : '명부에 없음',
    candidates,
  };
}

function toJamo(str) {
  const out = [];
  for (const ch of String(str || '')) {
    const code = ch.charCodeAt(0) - 0xAC00;
    if (code >= 0 && code <= 11171) {
      const jong = code % 28;
      const jung = ((code - jong) / 28) % 21;
      const cho = Math.floor((code - jong) / 28 / 21);
      out.push(CHO[cho], JUNG[jung]);
      if (jong) out.push(JONG[jong]);
    } else out.push(ch);
  }
  return out;
}

function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

function birthDigitDiff(a, b) {
  const da = String(a || '').replace(/\D/g, ''), db = String(b || '').replace(/\D/g, '');
  if (da.length !== 8 || db.length !== 8) return da === db ? 0 : 9;
  let diff = 0;
  for (let i = 0; i < 8; i++) if (da[i] !== db[i]) diff++;
  return diff;
}

function scoreCandidate({ name, birth, regionId, regions }, c) {
  const reasons = [];
  const nameSame = keyName(c.name) === keyName(name);
  const jamoDist = nameSame ? 0 : editDistance(toJamo(keyName(name)), toJamo(keyName(c.name)));
  const charDist = nameSame ? 0 : editDistance(keyName(name), keyName(c.name));
  const bDiff = birthDigitDiff(birth, c.birth_date);

  let score = 100;
  if (nameSame) reasons.push('이름 같음');
  else {
    score -= Math.min(60, jamoDist * 14);
    if (charDist === 1 && jamoDist <= 2) reasons.push('이름 한 글자 다름');
    else if (charDist <= 2) reasons.push(`이름 ${charDist}글자 다름`);
    else reasons.push('이름 많이 다름');
  }
  if (bDiff === 0) reasons.push('생년월일 같음');
  else if (bDiff >= 9) { score -= 55; reasons.push('생년월일 형식 다름'); }
  else { score -= Math.min(55, bDiff * 18); reasons.push(`생년월일 ${bDiff}자리 다름`); }

  const cRegionName = regions.find(r => r.id === c.region_id)?.name || null;
  if (regionId) {
    const sameRoot = rootOf(regions, regionId)?.id === rootOf(regions, c.region_id)?.id;
    if (c.region_id === regionId) { score += 6; reasons.push('지역 같음'); }
    else if (sameRoot) reasons.push('같은 본부 안 다른 지역');
    else { score -= 6; reasons.push('지역 다름'); }
  }
  if (c.status && c.status !== '재직') { score -= 10; reasons.push(c.status); }

  return {
    id: c.id, name: c.name, birth_date: c.birth_date, gender: c.gender,
    internal_id: c.internal_id, personal_id: c.personal_id, employee_no: c.employee_no,
    status: c.status, region_id: c.region_id, region_name: cRegionName,
    department: c.extra?.department || null, rank: c.extra?.rank || null,
    score: Math.max(0, Math.min(100, Math.round(score))), name_diff: charDist, birth_diff: bDiff, reasons,
  };
}

async function sha256Hex(buf) {
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function hasPdfMagicHeader(bytes) {
  const limit = Math.min(bytes.length - 4, 1024);
  for (let i = 0; i <= limit; i++) {
    if (bytes[i] === 0x25 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x44 && bytes[i + 3] === 0x46 && bytes[i + 4] === 0x2D) {
      return true;
    }
  }
  return false;
}

export async function handleCompTestUpload(ctx, formData, env) {
  const files = formData.getAll('files').filter(f => f && typeof f.arrayBuffer === 'function');
  if (!files.length) throw Object.assign(new Error('올린 PDF 파일이 없습니다.'), { status: 400 });

  const requestedCycleId = String(formData.get('cycle_id') || '').trim() || null;
  let cycleId = null;
  if (requestedCycleId) {
    const cr = await sbFetch(env, `/rest/v1/program_cycles?id=eq.${encodeURIComponent(requestedCycleId)}&select=id,region_id,status&limit=1`, { useServiceRole: true });
    const cyc = Array.isArray(cr.data) ? cr.data[0] : null;
    if (!cyc) throw Object.assign(new Error('지정한 과업을 찾을 수 없습니다.'), { status: 400 });
    if (!['active', 'closing'].includes(cyc.status)) throw Object.assign(new Error('진행 중인 과업에만 업로드할 수 있습니다.'), { status: 403 });
    if (!ctx.isSuperAdmin && cyc.region_id && !ctx.regionSet.has(cyc.region_id)) {
      throw Object.assign(new Error('담당 권역 밖의 과업입니다.'), { status: 403 });
    }
    cycleId = cyc.id;
  } else {
    const cr = await sbFetch(env, '/rest/v1/program_cycles?status=eq.active&order=start_date.desc&select=id,region_id', { useServiceRole: true });
    const list = Array.isArray(cr.data) ? cr.data : [];
    const match = list.find(c => c.region_id && ctx.regionSet.has(c.region_id)) || list.find(c => !c.region_id) || null;
    cycleId = match?.id || null;
  }

  const results = [];
  const yyyymm = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 7).replace('-', '');

  for (const file of files.slice(0, 10)) {
    const original = String(file.name || 'document.pdf').normalize('NFC');
    try {
      const ab = await file.arrayBuffer();
      if (ab.byteLength > MAX_PDF_BYTES) {
        results.push({ original, status: 'failed', reason: 'PDF 파일 크기는 10MB 이하여야 합니다.' });
        continue;
      }
      const bytes = new Uint8Array(ab);
      if (!hasPdfMagicHeader(bytes)) {
        results.push({ original, status: 'failed', reason: '유효한 PDF 파일(%PDF-)이 아닙니다.' });
        continue;
      }

      const fromName = parseFilename(original, ctx.allRegions);
      let ai = null, aiError = null;
      try { ai = await askGeminiPdf(env, original, bytes); }
      catch (e) { aiError = e.message; }

      const aiName = clean(ai?.name);
      const fromAiName = (aiName && /[\d\s_-]/.test(aiName))
        ? parseFilename(aiName, ctx.allRegions)
        : { region: null, name: null, birth: null };

      const name = fromName.name || fromAiName.name || (aiName && !/\d/.test(aiName) ? aiName : null);
      const birth = fromName.birth || fromAiName.birth || normalizeBirth(ai?.birth_date);
      const region = fromName.region || fromAiName.region || findRegionByName(ctx.allRegions, ai?.organization);
      const interpretation = clean(ai?.interpretation);
      const typeFromText = /MMPI/i.test(interpretation || '') ? 'MMPI' : (/KSCL/i.test(interpretation || '') ? 'KSCL' : null);
      const testType = fromName.testType || clean(ai?.test_type) || typeFromText;
      const riskLevel = clean(ai?.risk_level);
      const summary = clean(ai?.summary);
      const age = Number(String(ai?.age ?? '').replace(/[^0-9]/g, '')) || null;

      if (!name && !birth) {
        results.push({
          original, status: 'failed',
          reason: aiError ? `내용을 읽지 못했습니다 — ${aiError}` : '이름과 생년월일을 찾지 못했습니다 (파일명을 «지역 이름 생년월일8자리.pdf»로 지정해 주세요)',
        });
        continue;
      }

      const testedAt = normalizeBirth(ai?.tested_at) || null;
      const m = await matchClient(env, ctx, { name, birth, regionId: region?.id, regions: ctx.allRegions, age, testedAt });
      const finalRegionId = m.client?.region_id || region?.id || null;
      if (!ctx.isSuperAdmin && (!finalRegionId || !ctx.regionSet.has(finalRegionId))) {
        results.push({ original, status: 'failed', reason: '담당하지 않는 권역의 검사 결과지입니다.' });
        continue;
      }

      const regionName = m.client
        ? (ctx.allRegions.find(r => r.id === m.client.region_id)?.name || region?.name)
        : region?.name;
      const finalBirth = m.client?.birth_date || birth || null;

      // Duplicate check (scoped by region when non-super_admin)
      let dup = null;
      try {
        let qs = `/rest/v1/comp_tests?select=id,created_at,test_type,source_filename&order=created_at.desc&limit=20`;
        qs += m.client?.id ? `&client_id=eq.${encodeURIComponent(m.client.id)}` : `&client_name=eq.${encodeURIComponent(name)}`;
        if (finalBirth) qs += `&birth_date=eq.${encodeURIComponent(finalBirth)}`;
        if (!ctx.isSuperAdmin) qs += `&region_id=eq.${encodeURIComponent(finalRegionId)}`;
        const dr = await sbFetch(env, qs, { useServiceRole: true });
        const sameKind = (Array.isArray(dr.data) ? dr.data : []).filter(p => !testType || !p.test_type || keyName(p.test_type) === keyName(testType));
        if (sameKind.length) dup = { count: sameKind.length, last_at: sameKind[0].created_at, last_file: sameKind[0].source_filename || null };
      } catch {}

      if (!env.R2) throw new Error('R2 스토리지 바인딩이 구성되지 않았습니다.');
      const sha256 = await sha256Hex(ab);
      const r2Key = `c/${cycleId || 'unassigned'}/comp_tests/${yyyymm}/${crypto.randomUUID()}.pdf`;
      await env.R2.put(r2Key, ab, {
        httpMetadata: { contentType: 'application/pdf' },
        customMetadata: { sha256, originalName: encodeURIComponent(original) },
      });

      const renamed = [regionName, name, finalBirth ? finalBirth.replace(/-/g, '') : null, testType].filter(Boolean).join('_') + '.pdf';
      const ins = await sbFetch(env, '/rest/v1/comp_tests', {
        method: 'POST', useServiceRole: true, headers: { Prefer: 'return=representation' },
        body: {
          cycle_id: cycleId,
          region_id: finalRegionId,
          client_name: name || '미상',
          birth_date: finalBirth,
          client_id: m.client?.id || null,
          match_status: m.status,
          match_note: m.note + (m.candidates.length ? ` (후보 ${m.candidates.length}명)` : ''),
          matched_by: m.status === 'matched' ? ctx.user.id : null,
          matched_at: m.status === 'matched' ? new Date().toISOString() : null,
          source_filename: original,
          test_type: testType,
          risk_level: riskLevel,
          interpretation: interpretation || null,
          pdf_url: `r2://${r2Key}`,
          interp_url: null,
          counselor_name: ctx.user.name,
        },
      });
      if (!ins.ok || !Array.isArray(ins.data) || !ins.data[0]) {
        await env.R2.delete(r2Key).catch(() => {});
        throw new Error(ins.data?.message || 'DB 저장 실패(마감된 과업인지 확인하세요)');
      }

      await sbFetch(env, '/rest/v1/file_objects', {
        method: 'POST', useServiceRole: true,
        body: {
          cycle_id: cycleId, client_id: m.client?.id || null, region_id: finalRegionId, owner_id: ctx.user.id,
          bucket_type: 'comp_test', r2_key: r2Key, original_name: original, mime_type: 'application/pdf',
          bytes: ab.byteLength, sha256,
        },
      });

      await writeSysLog(env, {
        actor: ctx.user.name, action: '종합검사 업로드', target: name,
        detail: `${original} → ${renamed} (${m.status}) · ${Math.round(ab.byteLength / 1024)}KB (R2)`,
      });

      results.push({
        id: ins.data[0].id, original, renamed, name, birth_date: finalBirth,
        birth_from_roster: !birth && !!finalBirth,
        region: regionName || null, test_type: testType, risk_level: riskLevel, summary,
        status: m.status, note: m.note, duplicate: dup, ai_error: aiError, ai_used: !!ai,
        has_interp: !!interpretation, saved_as_image: false, text_chars: 0,
        original_kb: Math.round(ab.byteLength / 1024), saved_kb: Math.round(ab.byteLength / 1024), saved_pct: 0,
        candidates: m.candidates.map(c => ({ id: c.id, name: c.name, birth_date: c.birth_date, internal_id: c.internal_id })),
      });
    } catch (e) {
      results.push({ original, status: 'failed', reason: e.message });
    }
  }
  return { count: results.length, results };
}

async function canReadCompTestPdf(ctx, compRow, env) {
  if (ctx.isSuperAdmin) return true;
  if (compRow.region_id && ctx.regionSet.has(compRow.region_id)) return true;
  if (!compRow.client_id) return false;
  const [cRes, setRes] = await Promise.all([
    sbFetch(env, `/rest/v1/clients?id=eq.${encodeURIComponent(compRow.client_id)}&select=region_id&limit=1`, { useServiceRole: true }),
    sbFetch(env, '/rest/v1/app_settings?key=eq.show_client_history_across_regions&select=value&limit=1', { useServiceRole: true }),
  ]);
  const histVisible = Array.isArray(setRes.data) && setRes.data[0] ? setRes.data[0].value !== false : true;
  if (!histVisible) return false;
  const client = Array.isArray(cRes.data) ? cRes.data[0] : null;
  return !!(client?.region_id && ctx.regionSet.has(client.region_id));
}

export async function handleCompTestFile(ctx, testId, env, signUrlFn, executionCtx = null) {
  const tr = await sbFetch(env, `/rest/v1/comp_tests?id=eq.${encodeURIComponent(testId)}&select=id,pdf_url,client_id,client_name,region_id,source_filename&limit=1`, { useServiceRole: true });
  const t = Array.isArray(tr.data) ? tr.data[0] : null;
  if (!t) throw Object.assign(new Error('그런 검사 기록이 없습니다.'), { status: 404 });
  const allowed = await canReadCompTestPdf(ctx, t, env);
  if (!allowed) {
    throw Object.assign(new Error('담당 지역 또는 담당 내담자의 종합심리검사 결과지만 열람할 수 있습니다.'), { status: 403 });
  }
  if (!t.pdf_url) throw Object.assign(new Error('결과지 파일이 없습니다.'), { status: 404 });

  const logAccess = () => {
    const p = writeAudit(env, {
      tableName: 'comp_tests',
      recordId: t.id,
      action: 'pdf_view',
      actor: ctx.user,
      summary: `종합심리검사 원본 PDF 열람: ${t.client_name || t.source_filename || t.id}`,
    });
    if (executionCtx?.waitUntil) executionCtx.waitUntil(p);
    else p.catch(() => {});
  };

  if (t.pdf_url.startsWith('r2://')) {
    const key = t.pdf_url.slice(5);
    const url = await signUrlFn(key, 300, t.source_filename || `${t.client_name || 'test'}.pdf`);
    logAccess();
    return { url };
  }

  // Legacy Supabase Storage path -> check file_objects first (migrated to R2), else Supabase signed URL
  const marker = '/comp-tests/';
  const idx = t.pdf_url.indexOf(marker);
  const legacyPath = idx >= 0 ? decodeURIComponent(t.pdf_url.slice(idx + marker.length).split('?')[0]) : null;
  if (legacyPath) {
    const fo = await sbFetch(
      env,
      `/rest/v1/file_objects?legacy_bucket=eq.comp-tests&legacy_path=eq.${encodeURIComponent(legacyPath)}&select=r2_key&limit=1`,
      { useServiceRole: true }
    );
    if (Array.isArray(fo.data) && fo.data[0]?.r2_key) {
      const url = await signUrlFn(fo.data[0].r2_key, 300, t.source_filename || 'comp-test.pdf');
      logAccess();
      return { url };
    }
    const sr = await sbFetch(env, `/storage/v1/object/sign/comp-tests/${legacyPath}`, {
      method: 'POST', useServiceRole: true, body: { expiresIn: 300 },
    });
    if (sr.ok && sr.data?.signedURL) {
      const base = String(env.SUPABASE_URL).replace(/\/+$/, '');
      const u = sr.data.signedURL.startsWith('http') ? sr.data.signedURL : `${base}/storage/v1${sr.data.signedURL}`;
      logAccess();
      return { url: u };
    }
  }
  throw Object.assign(new Error('결과지 파일을 찾을 수 없습니다.'), { status: 404 });
}

export async function handleCompTestDelete(ctx, testId, env) {
  const tr = await sbFetch(env, `/rest/v1/comp_tests?id=eq.${encodeURIComponent(testId)}&select=*&limit=1`, { useServiceRole: true });
  const t = Array.isArray(tr.data) ? tr.data[0] : null;
  if (!t) throw Object.assign(new Error('그런 검사 기록이 없습니다.'), { status: 404 });
  const chk = canManageRegion(ctx, t.region_id);
  if (!chk.ok) throw Object.assign(new Error(chk.msg), { status: chk.status });

  // Delete DB row FIRST so closed-cycle trigger rejects BEFORE touching R2 files!
  const del = await sbFetch(env, `/rest/v1/comp_tests?id=eq.${encodeURIComponent(testId)}`, { method: 'DELETE', useServiceRole: true });
  if (!del.ok) throw Object.assign(new Error(del.data?.message || '종합검사 삭제 실패(마감된 과업인지 확인하세요)'), { status: del.status || 403 });

  let fileRemoved = false;
  if (t.pdf_url?.startsWith('r2://') && env.R2) {
    const key = t.pdf_url.slice(5);
    await env.R2.delete(key).catch(() => {});
    await sbFetch(env, `/rest/v1/file_objects?r2_key=eq.${encodeURIComponent(key)}`, { method: 'DELETE', useServiceRole: true }).catch(() => {});
    fileRemoved = true;
  }

  await writeSysLog(env, {
    actor: ctx.user.name, action: '종합검사 삭제', target: t.client_name,
    detail: `${t.source_filename || ''} (${t.birth_date || ''}) · 파일 ${fileRemoved ? '삭제됨' : '보관/없음'}`,
  });
  return { ok: true, file_removed: fileRemoved };
}

export async function handleCompTestCandidates(ctx, testId, env) {
  const tr = await sbFetch(env, `/rest/v1/comp_tests?id=eq.${encodeURIComponent(testId)}&select=*&limit=1`, { useServiceRole: true });
  const t = Array.isArray(tr.data) ? tr.data[0] : null;
  if (!t) throw Object.assign(new Error('그런 검사 기록이 없습니다.'), { status: 404 });
  const chk = canManageRegion(ctx, t.region_id);
  if (!chk.ok) throw Object.assign(new Error(chk.msg), { status: chk.status });

  const nm = keyName(t.client_name);
  const digits = String(t.birth_date || '').replace(/\D/g, '');
  const year = digits.slice(0, 4);
  const queries = [];
  if (t.birth_date) queries.push(sbFetch(env, `/rest/v1/clients?birth_date=eq.${encodeURIComponent(t.birth_date)}&select=*&limit=60`, { useServiceRole: true }));
  if (nm) queries.push(sbFetch(env, `/rest/v1/clients?name=eq.${encodeURIComponent(nm)}&select=*&limit=60`, { useServiceRole: true }));
  if (nm && year.length === 4) {
    queries.push(sbFetch(env, `/rest/v1/clients?name=ilike.${encodeURIComponent(nm[0] + '*')}&birth_date=gte.${year}-01-01&birth_date=lte.${year}-12-31&select=*&limit=60`, { useServiceRole: true }));
  }
  const settled = await Promise.all(queries);
  const seen = new Set();
  const pool = [];
  for (const r of settled) {
    for (const c of (Array.isArray(r.data) ? r.data : [])) {
      if (!seen.has(c.id)) {
        seen.add(c.id);
        if (ctx.isSuperAdmin || ctx.regionSet.has(c.region_id)) pool.push(c);
      }
    }
  }
  const candidates = pool.map(c => scoreCandidate({ name: t.client_name, birth: t.birth_date, regionId: t.region_id, regions: ctx.allRegions }, c))
    .sort((a, b) => b.score - a.score)
    .slice(0, 20);

  return {
    test: {
      id: t.id, client_name: t.client_name, birth_date: t.birth_date,
      source_filename: t.source_filename, match_note: t.match_note,
      region_name: ctx.allRegions.find(r => r.id === t.region_id)?.name || null,
    },
    candidates,
  };
}

export async function handleCompTestLink(ctx, testId, clientId, env) {
  if (!clientId) throw Object.assign(new Error('연결할 내담자를 지정해 주세요.'), { status: 400 });
  const [cr, tr] = await Promise.all([
    sbFetch(env, `/rest/v1/clients?id=eq.${encodeURIComponent(clientId)}&select=*&limit=1`, { useServiceRole: true }),
    sbFetch(env, `/rest/v1/comp_tests?id=eq.${encodeURIComponent(testId)}&select=*&limit=1`, { useServiceRole: true }),
  ]);
  const c = Array.isArray(cr.data) ? cr.data[0] : null;
  const before = Array.isArray(tr.data) ? tr.data[0] : null;
  if (!c) throw Object.assign(new Error('그런 내담자가 없습니다.'), { status: 404 });
  if (!before) throw Object.assign(new Error('그런 검사 기록이 없습니다.'), { status: 404 });

  const cChk = canManageRegion(ctx, c.region_id);
  if (!cChk.ok) throw Object.assign(new Error(cChk.msg), { status: cChk.status });
  const tChk = canManageRegion(ctx, before.region_id);
  if (!tChk.ok) throw Object.assign(new Error(tChk.msg), { status: tChk.status });

  const fixed = [];
  if (keyName(before.client_name) !== keyName(c.name)) fixed.push(`이름 ${before.client_name || '(없음)'} → ${c.name}`);
  if (before.birth_date !== c.birth_date) fixed.push(`생년월일 ${before.birth_date || '(없음)'} → ${c.birth_date}`);
  const note = `${ctx.user.name}이(가) 직접 연결${fixed.length ? ` · 바로잡음: ${fixed.join(', ')}` : ''}`;

  const upd = await sbFetch(env, `/rest/v1/comp_tests?id=eq.${encodeURIComponent(testId)}`, {
    method: 'PATCH', useServiceRole: true,
    body: {
      client_id: clientId, client_name: c.name, birth_date: c.birth_date, region_id: c.region_id,
      match_status: 'manual', match_note: note, matched_by: ctx.user.id, matched_at: new Date().toISOString(),
    },
  });
  if (!upd.ok) throw new Error(upd.data?.message || '검사 연결 실패');

  await writeSysLog(env, {
    actor: ctx.user.name, action: '검사 직접 연결', target: c.name,
    detail: `${before.source_filename || before.client_name || ''} → ${c.name}${fixed.length ? ` (${fixed.join(', ')})` : ''}`,
  });
  return { ok: true, fixed };
}
