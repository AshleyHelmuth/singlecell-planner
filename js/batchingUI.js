/* batchingUI.js — project samples + confounder batching, for the Project manager.
 *
 * Mounted per project via BatchingUI.mount(hostEl, projectName, mode):
 *   mode 'samples'  -> upload + spreadsheet view of the project's samples (with a
 *                      per-sample include checkbox that feeds batching)
 *   mode 'batching' -> the confounder-balanced batching flow over the selected samples
 *   mode 'files'    -> metadata file download/upload + stored-file download
 *   (no mode)       -> everything in one panel (legacy / standalone)
 *
 * Accepts the lab's multi-sheet metadata template (Sample_PBMC joined to Subject +
 * Collection_Level). The original workbook is stored on the project; the pure math
 * lives in js/batching.js. All state is kept per-host on host._bx.
 */
(function (root) {
  'use strict';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function escAttr(s) { return esc(s).replace(/"/g, '&quot;'); }

  var PLAN_KEY = 'scp:batching:v1';    // saved batch plans (per project) — shape unchanged
  var FILE_KEY = 'scp:projfiles:v1';   // raw uploaded workbooks (per project)
  var SHEET_KEY = 'scp:projsamples:v1'; // parsed sample sheets (per project) — LOCAL ONLY,
  //   kept off the project record so a Google-Drive sync (which only carries name/owner)
  //   can't wipe it.

  function loadJSON(k) { try { return JSON.parse(localStorage.getItem(k) || '{}'); } catch (e) { return {}; } }
  function saveJSON(k, o) { try { localStorage.setItem(k, JSON.stringify(o)); return true; } catch (e) { return false; } }

  // ---- header / sheet helpers ------------------------------------------------
  function norm(s) { return String(s == null ? '' : s).toLowerCase().replace(/[\s_\-.]/g, ''); }
  function findCol(headers, cands) {
    var nh = headers.map(norm);
    for (var i = 0; i < cands.length; i++) { var c = norm(cands[i]); var ix = nh.indexOf(c); if (ix >= 0) return ix; }
    return -1;
  }
  function sheetName(wb, cands) {
    var names = wb.SheetNames || [];
    for (var i = 0; i < cands.length; i++) { var c = norm(cands[i]); for (var j = 0; j < names.length; j++) { if (norm(names[j]) === c) return names[j]; } }
    return null;
  }
  function sheetAOA(wb, name) {
    if (!name || !wb.Sheets[name]) return [];
    return root.XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: '' });
  }
  function cell(v) { return v == null ? '' : String(v).trim(); }

  // ---- template-aware parse --------------------------------------------------
  function parseWorkbook(wb) {
    var warnings = [];
    var pbmcName = sheetName(wb, ['Sample_PBMC', 'SamplePBMC']);
    var subjName = sheetName(wb, ['Subject', 'Subjects']);
    var collName = sheetName(wb, ['Collection_Level', 'CollectionLevel', 'Collection']);
    if (pbmcName) return parseMetadataTemplate(wb, pbmcName, subjName, collName, warnings);
    // fallback: a flat single-sheet table (legacy / CSV)
    var sn = sheetName(wb, ['Project_Samples', 'ProjectSamples', 'Samples']) || (wb.SheetNames || [])[0];
    var aoa = sheetAOA(wb, sn);
    if (!aoa.length) return { format: 'flat', samples: [], columns: [], counts: {}, warnings: ['No rows found.'] };
    var hdr = (aoa[0] || []).map(cell);
    var rows = [];
    for (var r = 1; r < aoa.length; r++) {
      var o = {}, any = false;
      hdr.forEach(function (hh, ci) { if (!hh) return; var v = cell(aoa[r][ci]); o[hh] = v; if (v) any = true; });
      if (any) rows.push(o);
    }
    var cols = hdr.filter(function (hh) { return hh; });
    var idGuess = cols.filter(function (hh) { return norm(hh) === 'sampleid'; })[0] || cols[0] || '';
    return { format: 'flat', samples: rows, columns: cols, idCol: idGuess, subjectCol: cols.filter(function (hh) { return norm(hh).indexOf('subject') >= 0; })[0] || '', counts: { samples: rows.length }, warnings: warnings };
  }

  function parseMetadataTemplate(wb, pbmcName, subjName, collName, warnings) {
    var subjById = {};
    if (subjName) {
      var sa = sheetAOA(wb, subjName), sh = (sa[0] || []).map(cell);
      var iSid = findCol(sh, ['SubjectID', 'Subject ID']),
        map = { StudyArm: findCol(sh, ['StudyArm']), Sex: findCol(sh, ['Sex']), Age: findCol(sh, ['Age']), Race: findCol(sh, ['Race']), Ethnicity: findCol(sh, ['Ethnicity']), Lineage: findCol(sh, ['Lineage']), Condition: findCol(sh, ['Condition']), SubStudy: findCol(sh, ['SubStudy']) };
      for (var i = 1; i < sa.length; i++) { var sid = cell(sa[i][iSid]); if (!sid) continue; var rec = {}; Object.keys(map).forEach(function (k) { if (map[k] >= 0) rec[k] = cell(sa[i][map[k]]); }); subjById[sid] = rec; }
    } else warnings.push('No Subject sheet found — donor attributes (sex, arm, condition…) will be blank.');

    var collByCp = {};
    if (collName) {
      var ca = sheetAOA(wb, collName), ch = (ca[0] || []).map(cell);
      var iCp = findCol(ch, ['CollectionPointID']),
        cmap = { 'Subject ID': findCol(ch, ['Subject ID', 'SubjectID']), TimePoint: findCol(ch, ['TimePoint']), VisitID: findCol(ch, ['VisitID']), VisitDate: findCol(ch, ['VisitDate']), Collection_Age: findCol(ch, ['Collection_Age', 'CollectionAge']), SampleSource: findCol(ch, ['SampleSource']) };
      for (var j = 1; j < ca.length; j++) { var cp = cell(ca[j][iCp]); if (!cp) continue; var crec = {}; Object.keys(cmap).forEach(function (k) { if (cmap[k] >= 0) crec[k] = cell(ca[j][cmap[k]]); }); collByCp[cp] = crec; }
    } else warnings.push('No Collection_Level sheet found — timepoint / visit info comes only from the sample sheet.');

    var pa = sheetAOA(wb, pbmcName), ph = (pa[0] || []).map(cell);
    var iSample = findCol(ph, ['SampleID', 'Sample ID']), iCp2 = findCol(ph, ['CollectionPointID']), iSubj = findCol(ph, ['Subject ID', 'SubjectID']),
      iTp = findCol(ph, ['TimePoint']), iMat = findCol(ph, ['MaterialType']), iVial = findCol(ph, ['VialID']),
      iCells = findCol(ph, ['TotalCellCountMillion']), iViab = findCol(ph, ['Viability']), iColl = findCol(ph, ['CollectionDate']);
    var samples = [], subjSet = {}, cpSet = {}, nVials = 0;
    for (var r = 1; r < pa.length; r++) {
      var row = pa[r];
      var sampleId = iSample >= 0 ? cell(row[iSample]) : '';
      if (!sampleId) continue;
      nVials++;
      var cp = iCp2 >= 0 ? cell(row[iCp2]) : '';
      var coll = collByCp[cp] || {};
      var subjId = (iSubj >= 0 ? cell(row[iSubj]) : '') || coll['Subject ID'] || '';
      var subj = subjById[subjId] || {};
      if (subjId) subjSet[subjId] = 1; if (cp) cpSet[cp] = 1;
      samples.push({
        'Sample ID': sampleId, 'Subject ID': subjId,
        'TimePoint': (iTp >= 0 ? cell(row[iTp]) : '') || coll.TimePoint || '',
        'MaterialType': iMat >= 0 ? cell(row[iMat]) : '',
        'StudyArm': subj.StudyArm || '', 'Sex': subj.Sex || '', 'Age': subj.Age || '', 'Race': subj.Race || '',
        'Ethnicity': subj.Ethnicity || '', 'Lineage': subj.Lineage || '', 'Condition': subj.Condition || '', 'SubStudy': subj.SubStudy || '',
        'SampleSource': coll.SampleSource || '', 'VisitID': coll.VisitID || '', 'VisitDate': coll.VisitDate || '',
        'VialID': iVial >= 0 ? cell(row[iVial]) : '', 'TotalCellCountMillion': iCells >= 0 ? cell(row[iCells]) : '',
        'Viability': iViab >= 0 ? cell(row[iViab]) : '', 'CollectionDate': iColl >= 0 ? cell(row[iColl]) : ''
      });
    }
    var order = ['Sample ID', 'Subject ID', 'TimePoint', 'MaterialType', 'StudyArm', 'Sex', 'Age', 'Race', 'Ethnicity', 'Lineage', 'Condition', 'SubStudy', 'SampleSource', 'VisitID', 'VisitDate', 'VialID', 'TotalCellCountMillion', 'Viability', 'CollectionDate'];
    var columns = order.filter(function (c) { return samples.some(function (s) { return String(s[c] == null ? '' : s[c]).trim() !== ''; }); });
    if (!samples.length) warnings.push('No sample rows with a Sample ID were found in Sample_PBMC.');
    return { format: 'metadata', samples: samples, columns: columns, idCol: 'Sample ID', subjectCol: 'Subject ID', counts: { samples: samples.length, vials: nVials, subjects: Object.keys(subjSet).length, collections: Object.keys(cpSet).length }, warnings: warnings };
  }

  // ---- state / storage -------------------------------------------------------
  function st(host) { return host._bx || (host._bx = {}); }
  function getProjectRec(project) { return (root.Store && root.Store.getProject && root.Store.getProject(project)) || null; }
  function fileInfo(project) { return loadJSON(FILE_KEY)[project] || null; }
  function readPlan(project) { return loadJSON(PLAN_KEY)[project] || null; }

  // Sample sheet lives in its own local key. Falls back to a legacy copy on the
  // project record (older builds stored it there) and migrates it forward.
  function loadSheet(project) {
    var store = loadJSON(SHEET_KEY);
    if (store[project] && store[project].samples) return store[project];
    var pr = getProjectRec(project);
    if (pr && pr.sampleSheet && pr.sampleSheet.samples) { store[project] = pr.sampleSheet; saveJSON(SHEET_KEY, store); return pr.sampleSheet; }
    return null;
  }
  function saveSheet(project, sheet) { var store = loadJSON(SHEET_KEY); store[project] = sheet; return saveJSON(SHEET_KEY, store); }

  function loadParsed(S, project) {
    if (S.parsed) return S.parsed;
    var ss = loadSheet(project);
    if (ss && ss.samples) {
      S.parsed = { format: ss.format || 'metadata', samples: ss.samples, columns: ss.columns || [], idCol: ss.idCol || 'Sample ID', subjectCol: ss.subjectCol || 'Subject ID', counts: ss.counts || {}, warnings: [] };
      S.included = ss.included ? new Set(ss.included) : null;  // null = all
    }
    return S.parsed;
  }
  function saveIncluded(project, parsed, included) {
    var ss = loadSheet(project); if (!ss) return;
    ss.included = included ? Array.from(included) : null;
    saveSheet(project, ss);
  }
  function isIncluded(S, id) { return !S.included || S.included.has(id); }

  var SKIP_COLS = ['vialid', 'collectiondate', 'visitdate', 'visitid', 'notes', 'sampleid', 'subjectid'];
  function defaultRole(col, idCol, subjectCol) {
    var n = norm(col);
    if (col === idCol) return 'id';
    if (col === subjectCol) return 'keep';
    if (['sex', 'studyarm', 'condition', 'timepoint'].indexOf(n) >= 0) return 'balance';
    return 'ignore';
  }
  function hid(p) { return String(p || '').replace(/[^A-Za-z0-9]/g, ''); }
  function pill(n, lbl) { return '<span class="bx-count"><span class="bx-count-n">' + esc(n) + '</span> ' + esc(lbl) + '</span>'; }

  // ---- mount -----------------------------------------------------------------
  function mount(host, project, mode) {
    if (!host) return;
    var S = st(host); S.project = project; S.mode = mode || 'full';
    loadParsed(S, project);
    render(host, project);
  }

  function render(host, project) {
    var S = st(host), mode = S.mode || 'full';
    if (mode === 'files') return renderFiles(host, project);
    if (mode === 'samples') return renderSamples(host, project);
    if (mode === 'batching') return renderBatching(host, project);
    // legacy "full"
    renderSamples(host, project, true);
  }

  // ---- shared bits -----------------------------------------------------------
  function toolsHTML(project) {
    var fi = fileInfo(project);
    return '<div class="bx-tools">'
      + '<button class="btn ghost" data-bx="template" type="button">⬇ Download template</button> '
      + '<label class="btn file-btn bx-upbtn">⬆ Add samples (upload metadata)<input type="file" data-bx="upload" accept=".xlsx,.xls,.csv" hidden></label>'
      + (fi ? ' <button class="btn ghost" data-bx="dlfile" type="button">⬇ Stored: ' + esc(fi.name) + '</button>' : '')
      + ' <span class="who" data-bx="note"></span></div>';
  }
  function countsHTML(parsed) {
    var c = parsed.counts || {};
    return '<div class="bx-counts">' + pill(c.samples != null ? c.samples : parsed.samples.length, 'samples')
      + (c.subjects != null ? pill(c.subjects, 'subjects') : '')
      + (c.vials != null ? pill(c.vials, 'vials') : '')
      + (c.collections != null ? pill(c.collections, 'collection points') : '') + '</div>';
  }

  // ---- SAMPLES mode ----------------------------------------------------------
  function renderSamples(host, project, withBatching) {
    var S = st(host), parsed = loadParsed(S, project);
    var h = toolsHTML(project)
      + '<div class="callout bx-tmpl-note"><strong>Use the lab template.</strong> Samples are read from <strong>Sample_PBMC</strong> and enriched from <strong>Subject</strong> + <strong>Collection_Level</strong>. Upload again any time to add more samples. The original file is stored on the project (formatting &amp; formulas preserved).</div>';
    if (!parsed || !parsed.samples.length) { host.innerHTML = h + '<p class="empty">No samples yet — download the template, fill it in, and upload it above.</p>'; wire(host, project); return; }

    var inc = parsed.samples.filter(function (s) { return isIncluded(S, s['Sample ID']); }).length;
    h += countsHTML(parsed);
    h += '<div class="bx-filterbar"><strong class="small">Sample sheet</strong> '
      + '<span class="bx-count" data-bx="inccount">' + inc + ' of ' + parsed.samples.length + ' included for batching</span>'
      + '<span style="flex:1"></span>'
      + '<input data-bx="filter" placeholder="filter…" value="' + escAttr(S.filter || '') + '">'
      + '<button class="btn sm" data-bx="selall" type="button">Include all</button>'
      + '<button class="btn sm" data-bx="selnone" type="button">Exclude all</button></div>';

    var cols = parsed.columns;
    var filt = norm(S.filter || '');
    var rows = parsed.samples.filter(function (s) { return !filt || cols.some(function (c) { return norm(s[c]).indexOf(filt) >= 0; }); });
    h += '<div class="bx-scroll"><table class="bx-samp-grid"><thead><tr><th class="bx-ck"><input type="checkbox" data-bx="ckall"></th>'
      + cols.map(function (c) { return '<th>' + esc(c) + '</th>'; }).join('') + '</tr></thead><tbody>';
    h += rows.map(function (s) {
      var id = s['Sample ID'];
      return '<tr><td class="bx-ck"><input type="checkbox" class="bx-rowck" data-id="' + escAttr(id) + '"' + (isIncluded(S, id) ? ' checked' : '') + '></td>'
        + cols.map(function (c) { return '<td' + (c === 'Sample ID' ? ' class="bx-id"' : (c === 'Age' || c === 'Viability' || c === 'TotalCellCountMillion' ? ' class="num"' : '')) + '>' + esc(s[c] == null ? '' : s[c]) + '</td>'; }).join('') + '</tr>';
    }).join('');
    h += '</tbody></table></div><div class="muted small" style="margin-top:6px">Showing ' + rows.length + ' of ' + parsed.samples.length + ' rows.</div>';
    host.innerHTML = h;
    wire(host, project);
  }

  // ---- BATCHING mode ---------------------------------------------------------
  function renderBatching(host, project) {
    var S = st(host), parsed = loadParsed(S, project);
    if (!parsed || !parsed.samples.length) {
      host.innerHTML = '<p class="empty">No samples loaded yet — add them in the <strong>Samples</strong> tab first.</p>'; return;
    }
    var unit = S.unit || 'sample';
    var incCount = parsed.samples.filter(function (s) { return isIncluded(S, s['Sample ID']); }).length;
    var h = '<div class="bx-selbar"><b>Step 1 — samples.</b> <span class="bx-count">' + incCount + ' of ' + parsed.samples.length + ' included</span>'
      + '<span class="muted small">choose which in the Samples tab</span></div>';
    h += '<h4 class="bx-h">Step 2 — batching</h4>';
    h += '<div class="bx-row"><span class="bx-lbl">Batch by</span> '
      + '<label class="bx-radio"><input type="radio" name="bxUnit-' + hid(project) + '" data-bx="unit" value="sample"' + (unit === 'sample' ? ' checked' : '') + '> each sample <span class="who">(Sample ID; a subject’s samples kept together)</span></label> '
      + '<label class="bx-radio"><input type="radio" name="bxUnit-' + hid(project) + '" data-bx="unit" value="subject"' + (unit === 'subject' ? ' checked' : '') + '> each subject <span class="who">(Subject ID; one unit per donor)</span></label></div>';
    h += '<p class="who">Mark which columns to <strong>balance</strong> across batches and which to <strong>keep together</strong>.</p>';
    h += colPickers(parsed, unit);
    h += '<div class="bx-row" style="margin-top:8px"><label>Number of batches <input type="number" min="1" step="1" data-bx="nb" value="' + (S.nb || '') + '" style="width:5em" placeholder="auto"></label>'
      + ' <label>or samples/batch <input type="number" min="1" step="1" data-bx="per" value="' + (S.per || '') + '" style="width:5em" placeholder="auto"></label>'
      + ' <button class="btn primary" data-bx="run" type="button">Plan batches</button></div>';
    h += '<div data-bx="out"></div>';

    // existing batches
    var plan = readPlan(project);
    if (plan && plan.plan) {
      h += '<h4 class="bx-h" style="margin-top:18px">Existing batch plan</h4>'
        + '<table class="cost-table"><thead><tr><th>Batches</th><th>Unit</th><th>Balanced on</th><th>Sizes</th><th class="num">Samples</th></tr></thead><tbody>'
        + '<tr><td class="num">' + esc(plan.nBatches) + '</td><td>' + esc(plan.unit || 'sample') + '</td><td>' + ((plan.balance || []).map(esc).join(', ') || '—') + '</td><td>[' + ((plan.plan.sizes || []).join(', ')) + ']</td><td class="num">' + ((plan.samples || []).length) + '</td></tr>'
        + '</tbody></table>';
    }
    host.innerHTML = h;
    wire(host, project);
  }

  function colPickers(parsed, unit) {
    var idCol = unit === 'subject' ? 'Subject ID' : parsed.idCol;
    var subjectCol = parsed.subjectCol;
    var cols = parsed.columns.filter(function (c) {
      if (c === idCol) return false;
      if (unit === 'subject' && c === subjectCol) return false;
      if (SKIP_COLS.indexOf(norm(c)) >= 0) return false;
      return parsed.samples.some(function (s) { return String(s[c] == null ? '' : s[c]).trim() !== ''; });
    });
    var head = '<table class="cost-table bx-roles"><thead><tr><th>Column</th><th>Balance</th><th>Keep together</th><th>Ignore</th><th class="who">values</th></tr></thead><tbody>';
    var body = cols.map(function (col) {
      var role = defaultRole(col, idCol, subjectCol);
      if (unit === 'subject' && role === 'keep') role = 'ignore';
      var vals = distinctPreview(parsed.samples, col);
      function rb(cat) { return '<input type="radio" name="bxrole-' + hid(col) + '" class="bx-role" data-bx-col="' + escAttr(col) + '" data-bx-cat="' + cat + '"' + (role === cat ? ' checked' : '') + '>'; }
      return '<tr><td><strong>' + esc(col) + '</strong></td><td class="num">' + rb('balance') + '</td><td class="num">' + rb('keep') + '</td><td class="num">' + rb('ignore') + '</td><td class="who">' + esc(vals) + '</td></tr>';
    }).join('');
    return head + body + '</tbody></table>';
  }
  function distinctPreview(samples, col) {
    var seen = {}, out = [];
    for (var i = 0; i < samples.length && out.length < 6; i++) { var v = String(samples[i][col] == null ? '' : samples[i][col]).trim(); if (v && !seen[v]) { seen[v] = 1; out.push(v); } }
    return out.join(', ') + (out.length >= 6 ? ', …' : '');
  }

  function unitSamples(S, parsed, idCol, cols) {
    var seen = {}, out = [];
    parsed.samples.forEach(function (r) {
      if (!isIncluded(S, r['Sample ID'])) return;
      var id = String(r[idCol] == null ? '' : r[idCol]).trim(); if (!id || seen[id]) return; seen[id] = 1;
      var o = { sampleId: id }; cols.forEach(function (f) { o[f] = r[f]; }); out.push(o);
    });
    return out;
  }

  // ---- FILES mode ------------------------------------------------------------
  function renderFiles(host, project) {
    var S = st(host); loadParsed(S, project);
    var fi = fileInfo(project), plan = readPlan(project);
    var h = toolsHTML(project);
    h += '<div class="bx-scroll" style="max-height:none"><table class="cost-table"><thead><tr><th>File</th><th>Type</th><th>Uploaded</th><th>Drive</th><th></th></tr></thead><tbody>';
    if (fi) {
      var driveCell = fi.driveFileId
        ? '<a href="https://drive.google.com/file/d/' + escAttr(fi.driveFileId) + '/view" target="_blank" rel="noopener">Open in Drive</a>'
        : '<span class="muted small">not synced</span>';
      h += '<tr><td>' + esc(fi.name) + '</td><td>Project metadata</td><td class="mono">' + esc((fi.uploadedAt || '').slice(0, 10)) + '</td><td>' + driveCell + '</td>'
        + '<td><button class="btn sm" data-bx="dlfile" type="button">Download</button> <button class="btn sm" data-bx="pushdrive" type="button">' + (fi.driveFileId ? 'Re-sync to Drive' : 'Save to Drive') + '</button></td></tr>';
    } else h += '<tr><td colspan="5" class="muted">No metadata workbook uploaded yet.</td></tr>';
    if (plan) h += '<tr><td>Batch plan (' + esc(plan.nBatches) + ' batches)</td><td>Batch assignment</td><td class="mono">—</td><td>—</td><td><span class="muted small">in Batching tab</span></td></tr>';
    h += '</tbody></table><p class="who" style="margin-top:8px" data-bx="drivestatus"></p></div>';
    host.innerHTML = h;
    wire(host, project);
  }

  // ---- run batching ----------------------------------------------------------
  function run(host, project) {
    var S = st(host), parsed = loadParsed(S, project), out = host.querySelector('[data-bx="out"]');
    if (!parsed || !root.Batching) { out.innerHTML = '<div class="callout warn">Load a sample sheet first.</div>'; return; }
    var unit = S.unit || 'sample';
    var idCol = unit === 'subject' ? 'Subject ID' : parsed.idCol;
    var balance = [], keep = [];
    host.querySelectorAll('.bx-role:checked').forEach(function (chk) { var col = chk.getAttribute('data-bx-col'), cat = chk.getAttribute('data-bx-cat'); if (cat === 'balance') balance.push(col); else if (cat === 'keep') keep.push(col); });
    if (unit === 'sample' && keep.indexOf('Subject ID') < 0 && parsed.subjectCol === 'Subject ID') keep.push('Subject ID');
    if (!balance.length && !keep.length) { out.innerHTML = '<div class="callout warn">Mark at least one column as Balance or Keep together.</div>'; return; }
    var cols = balance.concat(keep.filter(function (k) { return balance.indexOf(k) < 0; }));
    var samples = unitSamples(S, parsed, idCol, cols);
    if (samples.length < 2) { out.innerHTML = '<div class="callout warn">Need at least two included ' + (unit === 'subject' ? 'subjects' : 'samples') + ' to batch.</div>'; return; }
    var nB = Number((host.querySelector('[data-bx="nb"]') || {}).value) || null;
    var per = Number((host.querySelector('[data-bx="per"]') || {}).value) || null;
    var cmp;
    try { cmp = root.Batching.compareBatchCounts(samples, { balance: balance, keepTogether: keep }, { nBatches: nB, samplesPerBatch: per, idField: 'sampleId', iterations: 5000, seed: 12345, span: 1 }); }
    catch (e) { out.innerHTML = '<div class="callout warn">' + esc(e.message) + '</div>'; return; }
    S.compare = { cmp: cmp, samples: samples, cols: cols, balance: balance, keep: keep, idCol: idCol, unit: unit };
    var best = cmp.options.reduce(function (a, b) { return b.total < a.total ? b : a; });
    var maxTotal = Math.max.apply(null, cmp.options.map(function (o) { return o.total; })) || 1;
    var rows = cmp.options.map(function (o) {
      var pct = Math.round((o.total / maxTotal) * 100);
      var badge = (o.nBatches === cmp.target ? '<span class="bx-badge bx-tgt">your pick</span>' : '') + (o === best ? '<span class="bx-badge bx-best">best balance</span>' : '');
      return '<tr class="bx-opt' + (o.nBatches === cmp.target ? ' bx-opt-target' : '') + '" data-nb="' + o.nBatches + '"><td class="num"><strong>' + o.nBatches + '</strong> ' + badge + '</td><td class="num">' + o.avgSize + '</td><td>[' + o.sizes.join(', ') + ']</td><td><div class="bx-bar"><div class="bx-bar-fill" style="width:' + pct + '%"></div><span class="bx-bar-num">' + o.total.toFixed(3) + '</span></div></td><td class="num">' + o.worst.toFixed(3) + '</td>' + (o.warnings && o.warnings.length ? '<td>⚠</td>' : '<td></td>') + '</tr>';
    }).join('');
    out.innerHTML = '<h4 class="bx-h">Step 3 — compare batch counts</h4><p class="who">Lower total imbalance is better. Click a row for its detail.</p>'
      + '<table class="cost-table bx-cmp"><thead><tr><th class="num">Batches</th><th class="num">Avg size</th><th>Sizes</th><th>Total imbalance</th><th class="num">Worst</th><th></th></tr></thead><tbody>' + rows + '</tbody></table><div data-bx="detail"></div>';
    out.querySelectorAll('.bx-opt').forEach(function (tr) { tr.addEventListener('click', function () { detail(host, project, Number(tr.getAttribute('data-nb'))); }); });
    detail(host, project, cmp.target);
  }

  function detail(host, project, nb) {
    var S = st(host), C = S.compare; if (!C) return;
    var d = host.querySelector('[data-bx="detail"]'); if (!d) return;
    var opt = C.cmp.options.filter(function (o) { return o.nBatches === nb; })[0]; if (!opt) return;
    host.querySelectorAll('.bx-opt').forEach(function (tr) { tr.classList.toggle('bx-opt-sel', Number(tr.getAttribute('data-nb')) === nb); });
    var res = opt.result, samples = C.samples, cols = C.cols, balance = C.balance, keep = C.keep;
    var rep = balance.length ? root.Batching.balanceReport(samples, balance, res, 'sampleId') : {};
    var cs = balance.length ? root.Batching.corStats(samples, balance, res, 'sampleId') : {};
    var DOT = ' · ';
    var balRows = balance.map(function (f) {
      var r = rep[f], cells;
      if (r.type === 'numeric') cells = Object.keys(r.byBatch).map(function (b) { return b + ': mean ' + r.byBatch[b].mean + ' (n=' + r.byBatch[b].n + ')'; }).join(DOT);
      else cells = Object.keys(r.byBatch).map(function (b) { return b + ': ' + Object.keys(r.byBatch[b]).map(function (lv) { return lv + '=' + r.byBatch[b][lv]; }).join(', '); }).join(DOT);
      var c2 = cs[f] || { r: 0, p: 1 }; var pcls = c2.p > 0.05 ? 'bx-p-ok' : 'bx-p-bad';
      return '<tr><td>' + esc(f) + '</td><td>' + r.type + '</td><td class="num">' + r.association.toFixed(3) + '</td><td class="num ' + pcls + '">' + c2.p.toFixed(3) + '</td><td>' + esc(cells) + '</td></tr>';
    }).join('');
    var totalN = res.sizes.reduce(function (a, x) { return a + x; }, 0) || 1;
    var sizeBar = '<div class="bx-sizes">' + res.sizes.map(function (sz, i) { return '<div class="bx-seg" style="width:' + (sz / totalN * 100) + '%" title="Batch ' + (i + 1) + ': ' + sz + '">' + sz + '</div>'; }).join('') + '</div>';
    var assignRows = samples.map(function (s) { return '<tr><td>' + esc(s.sampleId) + '</td><td class="num">' + res.assignment[s.sampleId] + '</td>' + cols.map(function (f) { return '<td>' + esc(s[f]) + '</td>'; }).join('') + '</tr>'; }).join('');
    var allok = balance.length && balance.every(function (f) { return (cs[f] || { p: 0 }).p > 0.05; });
    d.innerHTML = '<h4 class="bx-h">Detail — ' + nb + ' batches</h4>'
      + (keep.length ? '<p class="who">Kept together by <strong>' + keep.map(esc).join(', ') + '</strong> (' + res.groups + ' groups).</p>' : '')
      + sizeBar + (res.warnings && res.warnings.length ? '<div class="callout warn">' + res.warnings.map(esc).join('<br>') + '</div>' : '')
      + (balance.length ? ('<p class="who">Omixer check: ' + (allok ? '<span class="bx-p-ok">all p &gt; 0.05</span> — no significant batch association' : '<span class="bx-p-bad">some p ≤ 0.05</span> — a variable is associated with batch; consider another option') + '</p>'
        + '<table class="cost-table"><thead><tr><th>Balanced variable</th><th>Type</th><th class="num">Association</th><th class="num">p-value</th><th>Distribution across batches</th></tr></thead><tbody>' + balRows + '</tbody></table>') : '')
      + '<div class="bx-row"><button class="btn primary" data-bx="save" type="button">Save batch plan to project</button> <button class="btn ghost" data-bx="csv" type="button">Download assignment CSV</button> <span class="who" data-bx="savenote"></span></div>'
      + '<details class="bx-details"><summary>Assignment (' + samples.length + ')</summary><table class="cost-table"><thead><tr><th>' + (C.unit === 'subject' ? 'Subject' : 'Sample') + '</th><th class="num">Batch</th>' + cols.map(function (f) { return '<th>' + esc(f) + '</th>'; }).join('') + '</tr></thead><tbody>' + assignRows + '</tbody></table></details>';
    d.querySelector('[data-bx="save"]').addEventListener('click', function () { savePlan(host, project, nb); d.querySelector('[data-bx="savenote"]').textContent = 'Saved to “' + project + '” ✓'; if (root.onBatchPlanSaved) root.onBatchPlanSaved(project); });
    d.querySelector('[data-bx="csv"]').addEventListener('click', function () {
      var head = ['id', 'batch'].concat(cols).join(',');
      var body = samples.map(function (s) { return [s.sampleId, res.assignment[s.sampleId]].concat(cols.map(function (f) { return '"' + String(s[f] == null ? '' : s[f]).replace(/"/g, '""') + '"'; })).join(','); }).join('\n');
      var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([head + '\n' + body], { type: 'text/csv' })); a.download = 'batch_plan_' + hid(project) + '_' + nb + 'batches.csv'; a.click();
    });
  }

  function savePlan(host, project, nb) {
    var S = st(host), C = S.compare; if (!C) return;
    var opt = C.cmp.options.filter(function (o) { return o.nBatches === nb; })[0]; if (!opt) return;
    var res = opt.result, store = loadJSON(PLAN_KEY);
    var rows = C.samples.map(function (s) { var o = {}; o[C.idCol] = s.sampleId; C.cols.forEach(function (f) { o[f] = s[f]; }); return o; });
    store[project] = { samples: rows, idField: C.idCol, unit: C.unit, balance: C.balance, keepTogether: C.keep, nBatches: nb, plan: { assignment: res.assignment, sizes: res.sizes, balance: res.balance } };
    saveJSON(PLAN_KEY, store);
  }

  // ---- upload + storage ------------------------------------------------------
  function ab2b64(buf) { var bytes = new Uint8Array(buf), bin = '', chunk = 0x8000; for (var i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)); return btoa(bin); }
  function b64toBlob(b64, type) { var bin = atob(b64), len = bin.length, arr = new Uint8Array(len); for (var i = 0; i < len; i++) arr[i] = bin.charCodeAt(i); return new Blob([arr], { type: type || 'application/octet-stream' }); }

  function loadFile(host, project, file) {
    var S = st(host), note = host.querySelector('[data-bx="note"]');
    if (!root.XLSX) { if (note) note.textContent = 'Spreadsheet reader not loaded.'; return; }
    if (note) note.textContent = 'Reading ' + file.name + '…';
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var buf = e.target.result, wb = root.XLSX.read(buf, { type: 'array' }), parsed = parseWorkbook(wb);
        if (!parsed.samples.length) { S.parsed = parsed; render(host, project); return; }
        S.parsed = parsed; S.included = null;  // new upload includes all by default
        var savedParsed = saveSheet(project, { format: parsed.format, samples: parsed.samples, columns: parsed.columns, idCol: parsed.idCol, subjectCol: parsed.subjectCol, counts: parsed.counts, included: null, uploadedAt: new Date().toISOString(), fileName: file.name });
        var b64 = ab2b64(buf), rawOk = true;
        try { var files = loadJSON(FILE_KEY); files[project] = { name: file.name, b64: b64, uploadedAt: new Date().toISOString() }; rawOk = saveJSON(FILE_KEY, files); } catch (er2) { rawOk = false; }
        render(host, project);
        var n2 = host.querySelector('[data-bx="note"]');
        var base = parsed.samples.length + ' samples loaded.' + (rawOk ? '' : ' (Original too large to store locally.)') + (savedParsed ? '' : ' (Could not persist parsed data.)');
        if (n2) n2.textContent = base + ' Saving the workbook to the project’s Drive folder…';
        // Push the exact workbook (no conversion) into the project's Drive folder.
        var mime = file.type || (/\.csv$/i.test(file.name) ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        var done = function (res) {
          var nn = host.querySelector('[data-bx="note"]');
          if (res && res.ok) {
            try { var ss2 = loadSheet(project) || {}; ss2.driveFileId = res.id; saveSheet(project, ss2); } catch (e) { /* */ }
            try { var f2 = loadJSON(FILE_KEY); if (f2[project]) { f2[project].driveFileId = res.id; saveJSON(FILE_KEY, f2); } } catch (e2) { /* */ }
            if (nn) nn.textContent = base + ' Saved to the project’s Drive folder (formatting & formulas preserved).' + (res.overwrote ? ' The previous workbook was backed up to _Backups.' : '');
          } else {
            if (nn) nn.textContent = base + ' Stored locally — Drive sync unavailable' + (res && res.reason ? ' (' + res.reason + ')' : '') + '.';
          }
          render(host, project);
        };
        if (root.ProjectSamples && root.ProjectSamples.uploadToDrive) {
          try { root.ProjectSamples.uploadToDrive(project, file.name, b64, mime).then(done, function (e) { done({ ok: false, reason: (e && e.message) || 'error' }); }); }
          catch (e3) { done({ ok: false, reason: 'error' }); }
        } else { done({ ok: false, reason: 'not available' }); }
        if (root.onBatchPlanSaved) root.onBatchPlanSaved(project);
      } catch (err) { if (note) note.textContent = 'Could not read that file: ' + err.message; }
    };
    reader.readAsArrayBuffer(file);
  }

  // ---- wiring ----------------------------------------------------------------
  function wire(host, project) {
    var S = st(host);
    function on(a, ev, fn) { var el = host.querySelector('[data-bx="' + a + '"]'); if (el) el.addEventListener(ev, fn); }
    on('template', 'click', function () { if (root.ProjectSamples && root.ProjectSamples.downloadTemplate) root.ProjectSamples.downloadTemplate(); });
    var up = host.querySelector('input[data-bx="upload"]');
    if (up) up.addEventListener('change', function (e) { var f = e.target.files && e.target.files[0]; if (f) loadFile(host, project, f); e.target.value = ''; });
    on('dlfile', 'click', function () { var fi = fileInfo(project); if (!fi) return; var a = document.createElement('a'); a.href = URL.createObjectURL(b64toBlob(fi.b64, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')); a.download = fi.name; document.body.appendChild(a); a.click(); a.remove(); });
    on('pushdrive', 'click', function () {
      var fi = fileInfo(project); var stat = host.querySelector('[data-bx="drivestatus"]');
      if (!fi || !fi.b64) { if (stat) stat.textContent = 'No stored workbook to sync.'; return; }
      if (!(root.ProjectSamples && root.ProjectSamples.uploadToDrive)) { if (stat) stat.textContent = 'Drive sync is not available in this session.'; return; }
      if (stat) stat.textContent = 'Saving to the project’s Drive folder…';
      var mime = /\.csv$/i.test(fi.name) ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      root.ProjectSamples.uploadToDrive(project, fi.name, fi.b64, mime).then(function (res) {
        if (res && res.ok) {
          try { var f2 = loadJSON(FILE_KEY); if (f2[project]) { f2[project].driveFileId = res.id; saveJSON(FILE_KEY, f2); } } catch (e) { /* */ }
          try { var ss2 = loadSheet(project) || {}; ss2.driveFileId = res.id; saveSheet(project, ss2); } catch (e2) { /* */ }
          render(host, project);
        } else { if (stat) stat.textContent = 'Could not reach Drive' + (res && res.reason ? ' (' + res.reason + ')' : '') + '. The workbook is still stored locally.'; }
      }, function () { if (stat) stat.textContent = 'Could not reach Drive. The workbook is still stored locally.'; });
    });
    // samples mode
    on('filter', 'input', function (e) { S.filter = e.target.value; render(host, project); setTimeout(function () { var el = host.querySelector('[data-bx="filter"]'); if (el) { el.focus(); el.selectionStart = el.selectionEnd = el.value.length; } }, 0); });
    var parsed = S.parsed;
    // Update the "N of M included" label in place — avoids a full re-render that
    // would reset the scroll position when a checkbox is toggled.
    function refreshCount() {
      if (!parsed) return;
      var n = S.included ? parsed.samples.filter(function (s) { return S.included.has(s['Sample ID']); }).length : parsed.samples.length;
      var el = host.querySelector('[data-bx="inccount"]'); if (el) el.textContent = n + ' of ' + parsed.samples.length + ' included for batching';
    }
    function ensureSet() { if (!S.included) { S.included = new Set((parsed.samples || []).map(function (s) { return s['Sample ID']; })); } return S.included; }
    host.querySelectorAll('.bx-rowck').forEach(function (ck) { ck.addEventListener('change', function () { var set = ensureSet(); if (ck.checked) set.add(ck.dataset.id); else set.delete(ck.dataset.id); saveIncluded(project, parsed, S.included); refreshCount(); }); });
    on('ckall', 'change', function (e) {
      var set = ensureSet();
      host.querySelectorAll('.bx-rowck').forEach(function (ck) { ck.checked = e.target.checked; if (e.target.checked) set.add(ck.dataset.id); else set.delete(ck.dataset.id); });
      saveIncluded(project, parsed, S.included); refreshCount();
    });
    on('selall', 'click', function () { S.included = null; saveIncluded(project, parsed, null); host.querySelectorAll('.bx-rowck').forEach(function (ck) { ck.checked = true; }); var a = host.querySelector('[data-bx="ckall"]'); if (a) a.checked = true; refreshCount(); });
    on('selnone', 'click', function () { S.included = new Set(); saveIncluded(project, parsed, S.included); host.querySelectorAll('.bx-rowck').forEach(function (ck) { ck.checked = false; }); var a = host.querySelector('[data-bx="ckall"]'); if (a) a.checked = false; refreshCount(); });
    // batching mode
    host.querySelectorAll('[data-bx="unit"]').forEach(function (r) { r.addEventListener('change', function () { if (r.checked) { S.unit = r.value; render(host, project); } }); });
    on('nb', 'input', function (e) { S.nb = e.target.value; });
    on('per', 'input', function (e) { S.per = e.target.value; });
    on('run', 'click', function () { run(host, project); });
  }

  root.BatchingUI = { mount: mount, parseWorkbook: parseWorkbook, getSampleSheet: loadSheet };
})(typeof window !== 'undefined' ? window : this);
