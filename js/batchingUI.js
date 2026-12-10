/* batchingUI.js — "Project samples & batching" component.
 *
 * Mounts inside an individual project's space on the Project manager tab via
 * BatchingUI.mount(hostEl, projectName). Accepts the lab's multi-sheet project
 * metadata template (Sample_PBMC joined to Subject + Collection_Level), stores
 * the uploaded workbook on the project (preserving the original file), and plans
 * confounder-balanced batches with the pure math in js/batching.js.
 *
 * All DOM state is kept per-host on host._bx so several project cards can be open
 * at once without clobbering each other.
 */
(function (root) {
  'use strict';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function escAttr(s) { return esc(s).replace(/"/g, '&quot;'); }

  var PLAN_KEY = 'scp:batching:v1';    // saved batch plans (per project) — shape unchanged
  var FILE_KEY = 'scp:projfiles:v1';   // raw uploaded workbooks (per project)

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
  // Returns { format, samples:[obj], columns:[names], idCol, subjectCol, counts, warnings }
  // format 'metadata' = the multi-sheet template; 'flat' = a single sheet / CSV table.
  function parseWorkbook(wb) {
    var warnings = [];
    var pbmcName = sheetName(wb, ['Sample_PBMC', 'SamplePBMC']);
    var subjName = sheetName(wb, ['Subject', 'Subjects']);
    var collName = sheetName(wb, ['Collection_Level', 'CollectionLevel', 'Collection']);

    if (pbmcName) {
      return parseMetadataTemplate(wb, pbmcName, subjName, collName, warnings);
    }
    // ---- fallback: a flat single-sheet table (legacy Project_Samples / CSV) ----
    var sn = sheetName(wb, ['Project_Samples', 'ProjectSamples', 'Samples']) || (wb.SheetNames || [])[0];
    var aoa = sheetAOA(wb, sn);
    if (!aoa.length) return { format: 'flat', samples: [], columns: [], counts: {}, warnings: ['No rows found.'] };
    var headers = (aoa[0] || []).map(cell).filter(function (h, i, a) { return true; });
    var hdr = (aoa[0] || []).map(cell);
    var rows = [];
    for (var r = 1; r < aoa.length; r++) {
      var o = {}, any = false;
      hdr.forEach(function (h, ci) { if (!h) return; var v = cell(aoa[r][ci]); o[h] = v; if (v) any = true; });
      if (any) rows.push(o);
    }
    var cols = hdr.filter(function (h) { return h; });
    var idGuess = cols.filter(function (h) { return norm(h) === 'sampleid'; })[0] || cols[0] || '';
    return { format: 'flat', samples: rows, columns: cols, idCol: idGuess, subjectCol: cols.filter(function (h) { return norm(h).indexOf('subject') >= 0; })[0] || '', counts: { samples: rows.length }, warnings: warnings };
  }

  function parseMetadataTemplate(wb, pbmcName, subjName, collName, warnings) {
    // Subject lookup by SubjectID
    var subjById = {};
    if (subjName) {
      var sa = sheetAOA(wb, subjName), sh = (sa[0] || []).map(cell);
      var iSid = findCol(sh, ['SubjectID', 'Subject ID']),
        map = {
          StudyArm: findCol(sh, ['StudyArm']), Sex: findCol(sh, ['Sex']), Age: findCol(sh, ['Age']),
          Race: findCol(sh, ['Race']), Ethnicity: findCol(sh, ['Ethnicity']), Lineage: findCol(sh, ['Lineage']),
          Condition: findCol(sh, ['Condition']), SubStudy: findCol(sh, ['SubStudy'])
        };
      for (var i = 1; i < sa.length; i++) {
        var sid = cell(sa[i][iSid]); if (!sid) continue;
        var rec = {}; Object.keys(map).forEach(function (k) { if (map[k] >= 0) rec[k] = cell(sa[i][map[k]]); });
        subjById[sid] = rec;
      }
    } else warnings.push('No Subject sheet found — donor attributes (sex, arm, condition…) will be blank.');

    // Collection lookup by CollectionPointID
    var collByCp = {};
    if (collName) {
      var ca = sheetAOA(wb, collName), ch = (ca[0] || []).map(cell);
      var iCp = findCol(ch, ['CollectionPointID']),
        cmap = {
          'Subject ID': findCol(ch, ['Subject ID', 'SubjectID']), TimePoint: findCol(ch, ['TimePoint']),
          VisitID: findCol(ch, ['VisitID']), VisitDate: findCol(ch, ['VisitDate']),
          Collection_Age: findCol(ch, ['Collection_Age', 'CollectionAge']), SampleSource: findCol(ch, ['SampleSource'])
        };
      for (var j = 1; j < ca.length; j++) {
        var cp = cell(ca[j][iCp]); if (!cp) continue;
        var crec = {}; Object.keys(cmap).forEach(function (k) { if (cmap[k] >= 0) crec[k] = cell(ca[j][cmap[k]]); });
        collByCp[cp] = crec;
      }
    } else warnings.push('No Collection_Level sheet found — timepoint / visit info comes only from the sample sheet.');

    // Sample_PBMC rows -> enriched records
    var pa = sheetAOA(wb, pbmcName), ph = (pa[0] || []).map(cell);
    var iSample = findCol(ph, ['SampleID', 'Sample ID']),
      iCp2 = findCol(ph, ['CollectionPointID']),
      iSubj = findCol(ph, ['Subject ID', 'SubjectID']),
      iTp = findCol(ph, ['TimePoint']),
      iMat = findCol(ph, ['MaterialType']),
      iVial = findCol(ph, ['VialID']),
      iCells = findCol(ph, ['TotalCellCountMillion']),
      iViab = findCol(ph, ['Viability']),
      iColl = findCol(ph, ['CollectionDate']);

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
      if (subjId) subjSet[subjId] = 1;
      if (cp) cpSet[cp] = 1;
      var o = {
        'Sample ID': sampleId,
        'Subject ID': subjId,
        'TimePoint': (iTp >= 0 ? cell(row[iTp]) : '') || coll.TimePoint || '',
        'MaterialType': iMat >= 0 ? cell(row[iMat]) : '',
        'StudyArm': subj.StudyArm || '',
        'Sex': subj.Sex || '',
        'Age': subj.Age || '',
        'Race': subj.Race || '',
        'Ethnicity': subj.Ethnicity || '',
        'Lineage': subj.Lineage || '',
        'Condition': subj.Condition || '',
        'SubStudy': subj.SubStudy || '',
        'SampleSource': coll.SampleSource || '',
        'VisitID': coll.VisitID || '',
        'VisitDate': coll.VisitDate || '',
        'VialID': iVial >= 0 ? cell(row[iVial]) : '',
        'TotalCellCountMillion': iCells >= 0 ? cell(row[iCells]) : '',
        'Viability': iViab >= 0 ? cell(row[iViab]) : '',
        'CollectionDate': iColl >= 0 ? cell(row[iColl]) : ''
      };
      samples.push(o);
    }
    // Columns to offer, in a sensible order, keeping only those with any data.
    var order = ['Sample ID', 'Subject ID', 'TimePoint', 'MaterialType', 'StudyArm', 'Sex', 'Age', 'Race', 'Ethnicity', 'Lineage', 'Condition', 'SubStudy', 'SampleSource', 'VisitID', 'VisitDate', 'VialID', 'TotalCellCountMillion', 'Viability', 'CollectionDate'];
    var columns = order.filter(function (c) { return samples.some(function (s) { return String(s[c] == null ? '' : s[c]).trim() !== ''; }); });
    if (!samples.length) warnings.push('No sample rows with a Sample ID were found in Sample_PBMC.');
    return {
      format: 'metadata', samples: samples, columns: columns, idCol: 'Sample ID', subjectCol: 'Subject ID',
      counts: { samples: samples.length, vials: nVials, subjects: Object.keys(subjSet).length, collections: Object.keys(cpSet).length },
      warnings: warnings
    };
  }

  // ---- state helpers ---------------------------------------------------------
  function st(host) { return host._bx || (host._bx = {}); }

  // Columns never offered as batching variables (admin / free-text / per-vial IDs).
  var SKIP_COLS = ['vialid', 'collectiondate', 'visitdate', 'visitid', 'notes', 'sampleid', 'subjectid'];
  function defaultRole(col, idCol, subjectCol) {
    var n = norm(col);
    if (col === idCol) return 'id';
    if (col === subjectCol) return 'keep';
    if (['sex', 'studyarm', 'condition', 'timepoint'].indexOf(n) >= 0) return 'balance';
    return 'ignore';
  }

  // ---- rendering -------------------------------------------------------------
  function mount(host, project) {
    if (!host) return;
    var S = st(host); S.project = project;
    // restore any previously parsed sheet for this project
    if (!S.parsed) {
      var pr = root.Store && root.Store.getProject ? root.Store.getProject(project) : null;
      if (pr && pr.sampleSheet && pr.sampleSheet.samples) {
        S.parsed = { format: pr.sampleSheet.format || 'metadata', samples: pr.sampleSheet.samples, columns: pr.sampleSheet.columns || [], idCol: pr.sampleSheet.idCol || 'Sample ID', subjectCol: pr.sampleSheet.subjectCol || 'Subject ID', counts: pr.sampleSheet.counts || {}, warnings: [] };
      }
    }
    render(host, project);
  }

  function fileInfo(project) { var f = loadJSON(FILE_KEY)[project]; return f || null; }

  function render(host, project) {
    var S = st(host);
    var parsed = S.parsed;
    var fi = fileInfo(project);
    var h = '';
    h += '<div class="bx-tools">'
      + '<button class="btn ghost" data-bx="template" type="button">⬇ Download template</button> '
      + '<label class="btn file-btn bx-upbtn">⬆ Upload project metadata (.xlsx)<input type="file" data-bx="upload" accept=".xlsx,.xls,.csv" hidden></label>'
      + (fi ? ' <button class="btn ghost" data-bx="dlfile" type="button">⬇ Stored file: ' + esc(fi.name) + '</button>' : '')
      + ' <span class="who" data-bx="note"></span></div>';
    h += '<div class="callout bx-tmpl-note"><strong>Use the lab template.</strong> Upload a filled copy of the project metadata workbook. Samples are read from the <strong>Sample_PBMC</strong> sheet and enriched with donor info from <strong>Subject</strong> and timepoints from <strong>Collection_Level</strong>. The original file is stored on the project exactly as uploaded (formatting and formulas preserved).</div>';

    if (!parsed || !parsed.samples || !parsed.samples.length) {
      h += '<p class="empty">No project samples loaded yet — download the template, fill it in, and upload it above.</p>';
      host.innerHTML = h; wire(host, project); return;
    }

    var c = parsed.counts || {};
    h += '<div class="bx-counts">'
      + pill(c.samples != null ? c.samples : parsed.samples.length, 'samples')
      + (c.subjects != null ? pill(c.subjects, 'subjects') : '')
      + (c.vials != null ? pill(c.vials, 'vials') : '')
      + (c.collections != null ? pill(c.collections, 'collection points') : '')
      + '</div>';
    if (parsed.warnings && parsed.warnings.length) h += '<div class="callout warn">' + parsed.warnings.map(esc).join('<br>') + '</div>';

    // batching unit
    var unit = S.unit || 'sample';
    h += '<h4 class="bx-h">Batching</h4>';
    h += '<div class="bx-row"><span class="bx-lbl">Batch by</span> '
      + '<label class="bx-radio"><input type="radio" name="bxUnit-' + hid(project) + '" data-bx="unit" value="sample"' + (unit === 'sample' ? ' checked' : '') + '> each sample <span class="who">(Sample ID; a subject’s samples kept together)</span></label> '
      + '<label class="bx-radio"><input type="radio" name="bxUnit-' + hid(project) + '" data-bx="unit" value="subject"' + (unit === 'subject' ? ' checked' : '') + '> each subject <span class="who">(Subject ID; one unit per donor)</span></label></div>';

    // column role pickers
    h += '<p class="who">Choose which columns to <strong>balance</strong> across batches (confounders) and which to <strong>keep together</strong> in the same batch. ' + (unit === 'sample' ? 'Subject ID is kept together by default so a donor’s timepoints don’t split.' : 'Each subject is one unit; subject-level attributes are balanced.') + '</p>';
    h += colPickers(parsed, unit);

    h += '<div class="bx-row"><label>Number of batches <input type="number" min="1" step="1" data-bx="nb" value="' + (S.nb || '') + '" style="width:5em" placeholder="auto"></label>'
      + ' <label>or samples/batch <input type="number" min="1" step="1" data-bx="per" value="' + (S.per || '') + '" style="width:5em" placeholder="auto"></label>'
      + ' <button class="btn primary" data-bx="run" type="button">Plan batches</button></div>';
    h += '<div data-bx="out"></div>';

    host.innerHTML = h;
    wire(host, project);
  }

  function pill(n, lbl) { return '<span class="bx-count"><span class="bx-count-n">' + esc(n) + '</span> ' + esc(lbl) + '</span>'; }
  function hid(p) { return String(p || '').replace(/[^A-Za-z0-9]/g, ''); }

  function colPickers(parsed, unit) {
    var idCol = unit === 'subject' ? 'Subject ID' : parsed.idCol;
    var subjectCol = parsed.subjectCol;
    // in subject mode, collapse — Subject ID is the id, so it is not a keep/balance option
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
    var more = Object.keys(seen).length;
    return out.join(', ') + (out.length >= 6 ? ', …' : '');
  }

  // Collapse per-vial rows to the batching unit (unique id), carrying the chosen cols.
  function unitSamples(parsed, idCol, cols) {
    var seen = {}, out = [];
    parsed.samples.forEach(function (r) {
      var id = String(r[idCol] == null ? '' : r[idCol]).trim(); if (!id || seen[id]) return; seen[id] = 1;
      var o = { sampleId: id }; cols.forEach(function (f) { o[f] = r[f]; }); out.push(o);
    });
    return out;
  }

  // ---- run batching ----------------------------------------------------------
  function run(host, project) {
    var S = st(host), parsed = S.parsed, out = host.querySelector('[data-bx="out"]');
    if (!parsed || !root.Batching) { out.innerHTML = '<div class="callout warn">Load a sample sheet first.</div>'; return; }
    var unit = S.unit || 'sample';
    var idCol = unit === 'subject' ? 'Subject ID' : parsed.idCol;
    var balance = [], keep = [];
    host.querySelectorAll('.bx-role:checked').forEach(function (chk) {
      var col = chk.getAttribute('data-bx-col'), cat = chk.getAttribute('data-bx-cat');
      if (cat === 'balance') balance.push(col); else if (cat === 'keep') keep.push(col);
    });
    if (unit === 'sample' && keep.indexOf('Subject ID') < 0 && parsed.subjectCol === 'Subject ID') keep.push('Subject ID');  // keep donors together by default
    if (!balance.length && !keep.length) { out.innerHTML = '<div class="callout warn">Mark at least one column as Balance or Keep together.</div>'; return; }
    var cols = balance.concat(keep.filter(function (k) { return balance.indexOf(k) < 0; }));
    var samples = unitSamples(parsed, idCol, cols);
    if (samples.length < 2) { out.innerHTML = '<div class="callout warn">Need at least two ' + (unit === 'subject' ? 'subjects' : 'samples') + ' to batch.</div>'; return; }
    var nB = Number((host.querySelector('[data-bx="nb"]') || {}).value) || null;
    var per = Number((host.querySelector('[data-bx="per"]') || {}).value) || null;
    var cmp;
    try {
      cmp = root.Batching.compareBatchCounts(samples, { balance: balance, keepTogether: keep }, { nBatches: nB, samplesPerBatch: per, idField: 'sampleId', iterations: 5000, seed: 12345, span: 1 });
    } catch (e) { out.innerHTML = '<div class="callout warn">' + esc(e.message) + '</div>'; return; }
    S.compare = { cmp: cmp, samples: samples, cols: cols, balance: balance, keep: keep, idCol: idCol, unit: unit };

    var best = cmp.options.reduce(function (a, b) { return b.total < a.total ? b : a; });
    var maxTotal = Math.max.apply(null, cmp.options.map(function (o) { return o.total; })) || 1;
    var rows = cmp.options.map(function (o) {
      var pct = Math.round((o.total / maxTotal) * 100);
      var badge = (o.nBatches === cmp.target ? '<span class="bx-badge bx-tgt">your pick</span>' : '') + (o === best ? '<span class="bx-badge bx-best">best balance</span>' : '');
      return '<tr class="bx-opt' + (o.nBatches === cmp.target ? ' bx-opt-target' : '') + '" data-nb="' + o.nBatches + '">'
        + '<td class="num"><strong>' + o.nBatches + '</strong> ' + badge + '</td><td class="num">' + o.avgSize + '</td><td>[' + o.sizes.join(', ') + ']</td>'
        + '<td><div class="bx-bar"><div class="bx-bar-fill" style="width:' + pct + '%"></div><span class="bx-bar-num">' + o.total.toFixed(3) + '</span></div></td>'
        + '<td class="num">' + o.worst.toFixed(3) + '</td>' + (o.warnings && o.warnings.length ? '<td>⚠</td>' : '<td></td>') + '</tr>';
    }).join('');
    out.innerHTML = '<h4 class="bx-h">Compare batch counts</h4>'
      + '<p class="who">Lower total imbalance is better. Your pick and the best-balancing option are marked; click a row for its detail.</p>'
      + '<table class="cost-table bx-cmp"><thead><tr><th class="num">Batches</th><th class="num">Avg size</th><th>Sizes</th><th>Total imbalance</th><th class="num">Worst</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>'
      + '<div data-bx="detail"></div>';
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
      + sizeBar
      + (res.warnings && res.warnings.length ? '<div class="callout warn">' + res.warnings.map(esc).join('<br>') + '</div>' : '')
      + (balance.length ? ('<p class="who">Omixer check: ' + (allok ? '<span class="bx-p-ok">all p &gt; 0.05</span> — no significant batch association' : '<span class="bx-p-bad">some p ≤ 0.05</span> — a variable is associated with batch; consider another option') + '</p>'
        + '<table class="cost-table"><thead><tr><th>Balanced variable</th><th>Type</th><th class="num">Association</th><th class="num">p-value</th><th>Distribution across batches</th></tr></thead><tbody>' + balRows + '</tbody></table>') : '')
      + '<div class="bx-row"><button class="btn primary" data-bx="save" type="button">Save batch plan to project</button> <button class="btn ghost" data-bx="csv" type="button">Download assignment CSV</button> <span class="who" data-bx="savenote"></span></div>'
      + '<details class="bx-details"><summary>Sample assignment (' + samples.length + ')</summary>'
      + '<table class="cost-table"><thead><tr><th>' + (C.unit === 'subject' ? 'Subject' : 'Sample') + '</th><th class="num">Batch</th>' + cols.map(function (f) { return '<th>' + esc(f) + '</th>'; }).join('') + '</tr></thead><tbody>' + assignRows + '</tbody></table></details>';

    S.shownNb = nb;
    d.querySelector('[data-bx="save"]').addEventListener('click', function () { savePlan(host, project, nb); d.querySelector('[data-bx="savenote"]').textContent = 'Saved to “' + project + '” ✓'; if (root.onBatchPlanSaved) root.onBatchPlanSaved(project); });
    d.querySelector('[data-bx="csv"]').addEventListener('click', function () {
      var head = ['id', 'batch'].concat(cols).join(',');
      var body = samples.map(function (s) { return [s.sampleId, res.assignment[s.sampleId]].concat(cols.map(function (f) { return '"' + String(s[f] == null ? '' : s[f]).replace(/"/g, '""') + '"'; })).join(','); }).join('\n');
      var blob = new Blob([head + '\n' + body], { type: 'text/csv' });
      var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'batch_plan_' + hid(project) + '_' + nb + 'batches.csv'; a.click();
    });
  }

  function savePlan(host, project, nb) {
    var S = st(host), C = S.compare; if (!C) return;
    var opt = C.cmp.options.filter(function (o) { return o.nBatches === nb; })[0]; if (!opt) return;
    var res = opt.result;
    var store = loadJSON(PLAN_KEY);
    // one row per saved sample (unit), with the chosen columns, for the experiment loader
    var rows = C.samples.map(function (s) { var o = {}; o[C.idCol] = s.sampleId; C.cols.forEach(function (f) { o[f] = s[f]; }); return o; });
    store[project] = { samples: rows, idField: C.idCol, unit: C.unit, balance: C.balance, keepTogether: C.keep, nBatches: nb, plan: { assignment: res.assignment, sizes: res.sizes, balance: res.balance } };
    saveJSON(PLAN_KEY, store);
  }

  // ---- upload + storage ------------------------------------------------------
  function ab2b64(buf) {
    var bytes = new Uint8Array(buf), bin = '', chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    return btoa(bin);
  }
  function b64toBlob(b64, type) {
    var bin = atob(b64), len = bin.length, arr = new Uint8Array(len);
    for (var i = 0; i < len; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: type || 'application/octet-stream' });
  }

  function loadFile(host, project, file) {
    var S = st(host), note = host.querySelector('[data-bx="note"]');
    if (!root.XLSX) { if (note) note.textContent = 'Spreadsheet reader not loaded.'; return; }
    if (note) note.textContent = 'Reading ' + file.name + '…';
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var buf = e.target.result;
        var wb = root.XLSX.read(buf, { type: 'array' });
        var parsed = parseWorkbook(wb);
        if (!parsed.samples.length) { if (note) note.textContent = ''; S.parsed = parsed; render(host, project); return; }
        S.parsed = parsed;
        // store parsed sheet on the project record (small)
        var savedParsed = true;
        try {
          var pr = (root.Store && root.Store.getProject && root.Store.getProject(project)) || { name: project };
          pr.sampleSheet = { format: parsed.format, samples: parsed.samples, columns: parsed.columns, idCol: parsed.idCol, subjectCol: parsed.subjectCol, counts: parsed.counts, uploadedAt: new Date().toISOString(), fileName: file.name };
          if (root.Store && root.Store.saveProject) root.Store.saveProject(pr);
        } catch (er) { savedParsed = false; }
        // store the raw file bytes separately (preserve formatting/formulas), with quota guard
        var rawOk = true;
        try {
          var files = loadJSON(FILE_KEY);
          files[project] = { name: file.name, b64: ab2b64(buf), uploadedAt: new Date().toISOString() };
          rawOk = saveJSON(FILE_KEY, files);
        } catch (er2) { rawOk = false; }
        render(host, project);
        var n2 = host.querySelector('[data-bx="note"]');
        if (n2) n2.textContent = parsed.samples.length + ' samples loaded.' + (rawOk ? '' : ' (Original file too large to store locally — parsed data saved; keep your own copy.)') + (savedParsed ? '' : ' (Could not persist parsed data — storage full.)');
        if (root.onBatchPlanSaved) root.onBatchPlanSaved(project);
      } catch (err) { if (note) note.textContent = 'Could not read that file: ' + err.message; }
    };
    reader.readAsArrayBuffer(file);
  }

  // ---- wiring ----------------------------------------------------------------
  function wire(host, project) {
    var S = st(host);
    function on(selAttr, ev, fn) { var el = host.querySelector('[data-bx="' + selAttr + '"]'); if (el) el.addEventListener(ev, fn); }
    on('template', 'click', function () { if (root.ProjectSamples && root.ProjectSamples.downloadTemplate) root.ProjectSamples.downloadTemplate(); });
    var up = host.querySelector('input[data-bx="upload"]');
    if (up) up.addEventListener('change', function (e) { var f = e.target.files && e.target.files[0]; if (f) loadFile(host, project, f); e.target.value = ''; });
    on('dlfile', 'click', function () {
      var fi = fileInfo(project); if (!fi) return;
      var a = document.createElement('a'); a.href = URL.createObjectURL(b64toBlob(fi.b64, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')); a.download = fi.name; document.body.appendChild(a); a.click(); a.remove();
    });
    host.querySelectorAll('[data-bx="unit"]').forEach(function (r) { r.addEventListener('change', function () { if (r.checked) { S.unit = r.value; render(host, project); } }); });
    on('nb', 'input', function (e) { S.nb = e.target.value; });
    on('per', 'input', function (e) { S.per = e.target.value; });
    on('run', 'click', function () { run(host, project); });
  }

  root.BatchingUI = { mount: mount, parseWorkbook: parseWorkbook };
})(typeof window !== 'undefined' ? window : this);
