/* ============================================================================
   app.js  —  Main controller. Loads the workbook, renders the sequential Plan
   form (modalities → sample grid → pooling review → per-arm assumptions →
   build), runs the pooling + cost + workflow engines, and populates all tabs.
   ============================================================================ */

(function () {
  'use strict';

  const DATA_URL = 'data/SingleCell_Pipeline_MasterSchema.xlsx';
  const $ = (sel, ctx) => (ctx || document).querySelector(sel);
  const $$ = (sel, ctx) => Array.from((ctx || document).querySelectorAll(sel));
  const fmtMoney = (n) => n == null ? '—' : '$' + Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 });

  let DATA = null;         // parsed workbook
  let LASTPLAN = null;     // last computed plan (for cross-tab reuse)

  // ---- Sample grid state -----------------------------------------------------
  // Core columns are fixed (sampleId, patientId, lineage, cellsAvailable);
  // custom columns are user-added and are candidate confounders. GRID_ROWS is
  // a plain 2D array of strings, aligned to [core..., custom...] column order,
  // so Excel-style paste (which is fundamentally row/col text) is simple.
  const CORE_LEN = 4;
  let CUSTOM_COLS = [];                 // [colName, ...]
  let GRID_ROWS = [];                   // [[sampleId, patientId, lineage, cellsAvailable, ...custom], ...]
  let CONFOUNDER_CHECKED_IDX = new Set(); // indices into CUSTOM_COLS flagged as confounders

  // A reuploaded, user-edited pooling strategy, if any. When present and its
  // sample set matches the grid exactly, it overrides the automatic algorithm.
  let POOL_OVERRIDE = null; // { bySampleId: Map(sampleId -> {pool:0-based, hto, superPool:0-based|null}), hasFullHTO }
  let SAMPLE_NO_OVERRIDE = {}; // { sampleId -> explicit sample number } (set on Modify experiment)
  const LIBSTATUS_OPEN = {};   // which library-status attempt logs are expanded
  const WS_QB_COLLAPSED = {};  // which library-worksheet qubit categories are collapsed
  const WS_SEC_OPEN = {};      // which worksheet sections are expanded (default collapsed)
  function worksheetSectionIds(rec, type) {
    if (type === 'library') return ['kits', 'loading'].concat(QUBIT_TABLES.map((qt) => 'qb:' + qt.key)).concat(['notes']);
    if (type === 'batchday') { const w = rec && rec.worksheets && rec.worksheets.batchday; const nSort = (w && w.sortStains && w.sortStains.length) || 1; const ids = ['pooling', 'cite']; for (let i = 0; i < nSort; i++) ids.push('sort:' + i); ids.push('channels', 'notes'); return ids; }
    return ['notes'];
  }
  function worksheetComplete(rec, type) { const w = rec && rec.worksheets && rec.worksheets[type]; if (!w || !w.sectionDone) return false; const ids = worksheetSectionIds(rec, type); return ids.length > 0 && ids.every((id) => !!w.sectionDone[id]); }
  let PLAN_INPUT = 'grid'; // 'grid' (real samples) | 'counts' (planning: synthesize from counts)
  let SORT_SEL = new Set((window.Pooling && Pooling.SORT_MODEL) ? Pooling.SORT_MODEL.DEFAULT_ON : ['HSC', 'pDC', 'cDC', 'Treg']);
  let CUSTOM_SORT_POPS = [];   // user-added sort populations
  let SORT_PANEL = [];         // [{channel, marker, ul}] pasted sort antibody panel

  // ---- Two-tier navigation --------------------------------------------------
  // Top tabs are all-project-level. Plan / Record / Review show a left sidebar
  // (project + experiment selector, then step sub-tabs with completion checks).
  const NAV = {
    projects: { panels: [{ id: 'projects', label: 'Project manager' }] },
    handbook: { panels: [{ id: 'handbook', label: 'Handbook' }] },
    inventory: { panels: [{ id: 'inventory', label: 'Inventory' }] },
    plan: { sidebar: true, panels: [
      { id: 'plan', label: 'Plan experiment' },
      { id: 'modify', label: 'Modify experiment' }, { id: 'stim', label: 'Stim design' },
      { id: 'workflow', label: 'Workflow' }, { id: 'protocols', label: 'Protocols' },
      { id: 'scheduling', label: 'Scheduling' },
      { id: 'reagents', label: 'Reagents & cost' } ] },
    record: { sidebar: true, panels: [
      { id: 'rec-freezer', label: 'Freezer Record' },
      { id: 'rec-cellaca', label: 'Cellaca counts' }, { id: 'rec-batchday', label: 'Batch Day Entry' },
      { id: 'rec-sort', label: 'Sort summary' },
      { id: 'rec-library', label: 'Library Prep Entry' }, { id: 'rec-tapestation', label: 'Tapestation Output' },
      { id: 'rec-stim', label: 'Stim' },
      { id: 'rec-supply', label: 'Supply Usage' }, { id: 'rec-seqdata', label: 'Sequencing data' }, { id: 'rec-libstatus', label: 'Library status' }, { id: 'rec-notes', label: 'General notes' } ] },
    review: { sidebar: true, panels: [
      { id: 'rev-design', label: 'Experimental design' }, { id: 'rev-stim', label: 'Stim' }, { id: 'rev-seq', label: 'Sequencing' },
      { id: 'rev-sort', label: 'Sort' }, { id: 'rev-counts', label: 'Counts' },
      { id: 'rev-kits', label: 'Kit and supply usage' }, { id: 'rev-worksheets', label: 'Worksheets' }, { id: 'rev-libstatus', label: 'Library status' }, { id: 'rev-data', label: 'Tapestation' }, { id: 'rev-notes', label: 'General notes' } ] }
  };
  let CUR_TOP = 'projects';

  function panelRenderHook(id) {
    if (id === 'scheduling' && window.Scheduling) Scheduling.render($('#schedulingContent'));
    else if (id === 'plan') { ensurePlanStateLoaded(); refreshBatchLoadControl(); }
    else if (id === 'modify') renderModify();
    else if (id === 'stim') renderStimDesign();
    else if (id === 'inventory') renderInventory();
    else if (id === 'projects') renderManage();
    else if (id.indexOf('rec-') === 0) renderRecord(id);
    else if (id.indexOf('rev-') === 0) renderReview(id);
  }
  function showPanel(id) {
    $$('.panel').forEach((p) => p.classList.remove('is-active'));
    const el = $('#tab-' + id); if (el) el.classList.add('is-active');
    panelRenderHook(id);
  }
  function markActiveStep(id) { $$('.side-step').forEach((s) => s.classList.toggle('is-active', s.dataset.panel === id)); }
  function updateStepChecks(top) {
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    const done = {};
    if (top === 'plan') {
      done.planproject = !!CURRENT_PROJECT; done.plan = !!(rec && rec.snapshot);
      done.workflow = !!(rec && rec.snapshot); done.protocols = !!(rec && rec.snapshot);
      done.scheduling = !!(rec && rec.scheduledAt);
      done.reagents = !!(rec && rec.snapshot);
    }
    if (top === 'record') { done['rec-library'] = worksheetComplete(rec, 'library'); done['rec-batchday'] = worksheetComplete(rec, 'batchday'); }
    $$('.side-check').forEach((c) => c.classList.toggle('done', !!done[c.dataset.check]));
  }
  function renderSidebar(top) {
    const cfg = NAV[top]; const side = $('#sideNav');
    if (!cfg.sidebar) { if (side) side.hidden = true; return; }
    if (side) side.hidden = false;
    syncSideSelectors();
    const steps = $('#sideSteps');
    if (steps) steps.innerHTML = cfg.panels.map((p) => '<button class="side-step" data-panel="' + p.id + '"><span class="side-check" data-check="' + p.id + '"></span><span>' + p.label + '</span></button>').join('');
    updateStepChecks(top);
  }
  function selectTop(top, subId) {
    if (!NAV[top]) top = 'projects';
    CUR_TOP = top;
    $$('.tab').forEach((b) => { const on = b.dataset.top === top; b.classList.toggle('is-active', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
    const cfg = NAV[top];
    renderSidebar(top);
    const first = subId || cfg.panels[0].id;
    showPanel(first);
    if (cfg.sidebar) markActiveStep(first);
  }
  window.selectTop = selectTop;

  // Mirror the project/experiment selection into the sidebar selectors.
  function syncSideSelectors() {
    const cur = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    const proj = CURRENT_PROJECT || (cur && cur.project) || '';   // explicit project wins
    const psel = $('#sideProjectSel'), esel = $('#sideExperimentSel');
    if (psel) {
      const names = Store.allProjects().map((p) => p.name).filter(Boolean);
      Store.allExperiments().forEach((e) => { if (e.project && names.indexOf(e.project) < 0) names.push(e.project); });
      names.sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1);
      psel.innerHTML = '<option value="">\u2014 select project \u2014</option>' + names.map((n) => '<option value="' + escAttr(n) + '"' + (n === proj ? ' selected' : '') + '>' + esc(n) + '</option>').join('');
    }
    if (esel) {
      const exps = Store.allExperiments().filter((e) => (e.project || '') === proj);
      const selId = (cur && (cur.project || '') === proj) ? CURRENT_EXP_ID : '';   // only keep if it belongs to this project
      esel.innerHTML = '<option value="">\u2014 select experiment \u2014</option>' + exps.map((e) => '<option value="' + e.id + '"' + (e.id === selId ? ' selected' : '') + '>' + esc(e.name || 'experiment') + '</option>').join('');
    }
  }

  function initTabs() {
    $$('.tab').forEach((btn) => { btn.addEventListener('click', () => selectTop(btn.dataset.top)); });
    const steps = $('#sideSteps');
    if (steps) steps.addEventListener('click', (e) => {
      const b = e.target.closest('.side-step'); if (!b) return;
      showPanel(b.dataset.panel); markActiveStep(b.dataset.panel);
    });
    const sp = $('#sideProjectSel'), se = $('#sideExperimentSel');
    if (sp) sp.addEventListener('change', () => {
      CURRENT_PROJECT = sp.value || null; CURRENT_EXP_ID = null;
      EXPANDED_PROJECTS = {}; if (CURRENT_PROJECT) EXPANDED_PROJECTS[CURRENT_PROJECT] = true; EXPANDED_EXPERIMENTS = {};
      updatePlanExpBar(); updateContextBar(); renderManage(); syncSideSelectors(); updateStepChecks(CUR_TOP);
    });
    if (se) se.addEventListener('change', () => {
      const id = se.value;
      if (!id) { CURRENT_EXP_ID = null; updatePlanExpBar(); syncSideSelectors(); updateStepChecks(CUR_TOP); return; }
      const wasTop = CUR_TOP; const activeStep = document.querySelector('.side-step.is-active'); const wasStep = activeStep ? activeStep.dataset.panel : null;
      openExperiment(id);                       // restores the saved plan/state (jumps to Plan)
      if (wasTop !== 'plan') selectTop(wasTop, wasStep);   // return to Record/Review if that's where we were
      else if (wasStep) { markActiveStep(wasStep); showPanel(wasStep); }
      syncSideSelectors(); updateStepChecks(CUR_TOP);
    });
  }

  // Placeholder renderers for the new Record / Review / Calendar pages.
  function stubPage(elId, title, blurb) {
    const el = $('#' + elId); if (!el) return;
    el.innerHTML = '<div class="wrap"><h2>' + esc(title) + '</h2><div class="callout info">' + esc(blurb) + '</div></div>';
  }
  const REC_STUBS = {
    'rec-freezer': ['recFreezerContent', 'Freezer Record', 'Track sample storage moves here: samples moved to a temporary batch box, removed from the LN2 tank, and library/cDNA storage locations logged into the official freezer record. Coming soon \u2014 this will confirm each sample\u2019s chain of custody from LN2 \u2192 batch box \u2192 freezer.'],
    'rec-cellaca': ['recCellacaContent', 'Cellaca counts', 'Record cell-count readouts from the Cellaca here (per sample: live %, cells/mL). Coming soon \u2014 this will feed the Cell count sheet automatically.'],
    'rec-batchday': ['recBatchdayContent', 'Batch Day Entry', 'Log the batch-day timeline and per-step notes here. Coming soon.'],
    'rec-library': ['recLibraryContent', 'Library Prep Entry', 'Enter per-library prep details (volumes, indexes used, yields). Coming soon.'],
    'rec-tapestation': ['recTapestationContent', 'Tapestation Output', 'Attach or enter TapeStation traces and sizing per library. Coming soon.'],
    'rec-supply': ['recSupplyContent', 'Supply Usage', 'Record actual kit / reagent / tip usage for this experiment. Coming soon \u2014 will reconcile against Inventory.'],
    'rec-seqdata': ['recSeqdataContent', 'Sequencing data', 'Enter sequencing run info and data paths. Coming soon.']
  };
  const REV_STUBS = {
    'rev-design': ['revDesignContent', 'Experimental design', 'A read-only view of the batching / pooling plan and the pipeline cell-flow figure for the chosen plan. Coming soon.'],
    'rev-seq': ['revSeqContent', 'Sequencing', 'Chosen sequencing depths and a summary of libraries generated per modality. Coming soon.'],
    'rev-kits': ['revKitsContent', 'Kit and supply usage', 'Summary of cost and kit / supply usage for the project or experiment. Coming soon.'],
    'rev-data': ['revDataContent', 'Data', 'Concentrations and TapeStation traces for every library, plus paths to stored data. Coming soon.']
  };
  function renderRecord(id) {
    if (id === 'rec-supply') { renderSupplyUsage(); return; }
    if (id === 'rec-cellaca') { renderCellaca(); return; }
    if (id === 'rec-tapestation') { renderTapestation(); return; }
    if (id === 'rec-sort') { renderSortRecord(); return; }
    if (id === 'rec-batchday') { renderWorksheet('batchday'); return; }
    if (id === 'rec-library') { renderWorksheet('library'); return; }
    if (id === 'rec-notes') { renderNotes(); return; }
    if (id === 'rec-libstatus') { renderLibStatus('recLibStatusContent', true); return; }
    if (id === 'rec-stim') { renderStimRecord(); return; }
    if (id === 'rec-seqdata') { renderSeqPooling(); return; }
    const s = REC_STUBS[id]; if (s) stubPage(s[0], s[1], s[2]);
  }

  // ===== Worksheet recorder: capture the fill-in tables from the batch-day (ASAP)
  // and library (5') worksheets \u2014 kit lots + rxns used, cell counts, key metrics,
  // and notes. Stored on the record + a durable Drive companion sheet. =====
  const QUBIT_TABLES = [
    { key: 'cdna5', title: "5' cDNA" },
    { key: 'tcrbcr', title: 'TCR/BCR cDNA' },
    { key: 'final5gex', title: "Final 5' GEX libraries" },
    { key: 'final5adt', title: "Final 5' ADT libraries" },
    { key: 'final5vdj', title: "Final 5' TCR/BCR libraries" },
    { key: 'finalasap', title: 'Final ASAP libraries (ATAC, ADT, HTO)' }
  ];
  // Intermediate TCR/BCR cDNA carries a "-c" suffix (e.g. U1-TCR-c). It's a cDNA product,
  // not a library. These helpers give it a friendly label and recognise it as cDNA.
  function typeLabel(t) { const m = { 'TCR-c': 'TCR cDNA', 'BCR-c': 'BCR cDNA', 'P': 'cDNA (pellet)', 'S': 'cDNA (supernatant)', 'ADT/CSP': 'ADT' }; return m[t] || t; }
  function isCdnaType(t) { const s = String(t || ''); return s === 'cDNA' || /-c$/i.test(s) || /^[PS]$/i.test(s); }
  // Categories to READ from (includes the pre-split "final5" so its data still shows
  // on Library status / records even before the worksheet has migrated it).
  function qubitReadKeys() { return QUBIT_TABLES.concat([{ key: 'final5', title: "Final 5' libraries" }]); }
  // Expected tube IDs for a Qubit table, from the plan's lane counts per arm.
  // Planned 10X channels per modality (from the design).
  function plannedLanes() {
    let lanes = { unsort: 0, asap: 0, sort: 0 };
    try { const c = computePooling(); lanes = laneOverridesFromCost(c.samples.length, (c.poolRes && c.poolRes.nPools) || 0, c.samples) || lanes; } catch (e) { /* */ }
    return lanes;
  }
  // Effective channels: the actual number loaded (Batch Day Entry \u2192 10X channels loaded)
  // when it's been entered, otherwise the planned number. Drives expected libraries, loading, etc.
  function effectiveLanes() {
    const lanes = plannedLanes();
    try {
      const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
      const ch = rec && rec.worksheets && rec.worksheets.batchday && rec.worksheets.batchday.channels;
      if (ch) ['unsort', 'sort', 'asap'].forEach((k) => { const a = ch[k] && ch[k].actual; if (a != null && String(a).trim() !== '') { const n = parseInt(a, 10); if (!isNaN(n) && n >= 0) lanes[k] = n; } });
    } catch (e) { /* */ }
    return lanes;
  }
  function qubitExpectedTubes(qtKey) {
    const lanes = effectiveLanes();
    const out = [];
    const add5 = (types) => { [['U', lanes.unsort], ['S', lanes.sort]].forEach((a) => { const pfx = a[0], n = a[1] || 0; types.forEach((t) => { for (let i = 1; i <= n; i++) out.push(pfx + i + '-' + t); }); }); };
    if (qtKey === 'cdna5') add5(['P']);
    else if (qtKey === 'tcrbcr') add5(['TCR-c', 'BCR-c']);
    else if (qtKey === 'final5gex') add5(['GEX']);
    else if (qtKey === 'final5adt') add5(['ADT']);
    else if (qtKey === 'final5vdj') add5(['TCR', 'BCR']);
    else if (qtKey === 'finalasap') { ['ATAC', 'ADT', 'HTO'].forEach((t) => { for (let i = 1; i <= (lanes.asap || 0); i++) out.push('A' + i + '-' + t); }); }
    return out;
  }
  // Qubit-table columns. Canonical row: [libId, indexId, cycles, dilution, conc, notes].
  // Prep round is per TABLE (not per row). Index ID is shown on every table except cDNA.
  const QUBIT_COL_LABELS = ['Library ID', 'Index ID', 'Amp. cycles', 'Qubit dilution', 'Qubit conc (ng/\u00b5L)', 'Notes'];
  const qubitColsFor = (key) => (key === 'cdna5' || key === 'tcrbcr') ? [0, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5];
  // Normalize a row to the 6-col canonical shape. A length-5 row is the earlier
  // [libId,cycles,dil,conc,notes] layout -> insert the (empty) Index slot at position 1.
  const qbRow = (a) => { a = a || []; if (a.length === 5) return [a[0] || '', '', a[1] || '', a[2] || '', a[3] || '', a[4] || '']; return [a[0] || '', a[1] || '', a[2] || '', a[3] || '', a[4] || '', a[5] || '']; };
  const qbBlank = () => ['', '', '', '', '', ''];
  // Normalize any stored value for one category into [{ round, rows:[[libId,index,cycles,dil,conc,notes]] }].
  // Handles: nested format (pass-through, upgrading 5-col rows), oldest flat rows [tube,dil,conc,round]
  // (grouped by round, columns remapped), and empty/undefined (seed one prep-1 table with library IDs).
  function normalizeQubitTables(val, key) {
    if (Array.isArray(val) && val.length && val[0] && typeof val[0] === 'object' && !Array.isArray(val[0]) && ('rows' in val[0] || 'round' in val[0])) {
      return val.map((t) => ({ round: Number(t.round) || 1, rows: (t.rows || []).map(qbRow) }));
    }
    if (Array.isArray(val) && val.length && Array.isArray(val[0])) {
      const byRound = {}; val.forEach((r) => { const rd = Number(r[3]) || 1; (byRound[rd] = byRound[rd] || []).push([r[0] || '', '', '', r[1] || '', r[2] || '', '']); });
      const rounds = Object.keys(byRound).map(Number).sort((a, b) => a - b);
      return rounds.length ? rounds.map((rd) => ({ round: rd, rows: byRound[rd] })) : [{ round: 1, rows: [qbBlank()] }];
    }
    const exp = qubitExpectedTubes(key);
    return [{ round: 1, rows: (exp.length ? exp : ['']).map((t) => [t, '', '', '', '', '']) }];
  }
  // Ensure every category on a worksheet is in the nested 6-col format (idempotent; never wipes data).
  function ensureQubitShape(w) {
    if (!w.qubit || Array.isArray(w.qubit)) { const old = Array.isArray(w.qubit) ? w.qubit : null; w.qubit = {}; if (old) w.qubit.cdna5 = old; }
    // one-time split of the old single "final5" category into GEX / ADT / TCR-BCR subsections
    if (w.qubit.final5) {
      const buckets = { final5gex: {}, final5adt: {}, final5vdj: {} };
      normalizeQubitTables(w.qubit.final5, 'final5').forEach((tb) => (tb.rows || []).forEach((r) => {
        if (!r[0]) return; const p = parseLibId(r[0]); const t = (p && p.type) || '';
        const key = /ADT|CSP/i.test(t) ? 'final5adt' : (/TCR|BCR/i.test(t) ? 'final5vdj' : 'final5gex');
        (buckets[key][tb.round] = buckets[key][tb.round] || []).push(qbRow(r));
      }));
      Object.keys(buckets).forEach((k) => { const rounds = Object.keys(buckets[k]).map(Number).sort((a, b) => a - b); if (rounds.length && !w.qubit[k]) w.qubit[k] = rounds.map((rd) => ({ round: rd, rows: buckets[k][rd] })); });
      delete w.qubit.final5;
    }
    QUBIT_TABLES.forEach((qt) => { w.qubit[qt.key] = normalizeQubitTables(w.qubit[qt.key], qt.key); });
    // migrate legacy 5' cDNA labels (U1-cDNA or bare U1) to the pellet convention U1-P
    (w.qubit.cdna5 || []).forEach((tb) => (tb.rows || []).forEach((r) => { if (!r[0]) return; const m = String(r[0]).match(/^([USAC]\d+)(?:-cDNA)?$/i); if (m) r[0] = m[1].toUpperCase() + '-P'; }));
    // migrate legacy "-ADT/CSP" library labels to just "-ADT" everywhere
    Object.keys(w.qubit).forEach((k) => (w.qubit[k] || []).forEach((tb) => (tb.rows || []).forEach((r) => { if (r[0] && /-ADT\/CSP\b/i.test(r[0])) r[0] = String(r[0]).replace(/-ADT\/CSP\b/i, '-ADT'); })));
    return w.qubit;
  }
  // Flatten one category's tables to Drive rows: [libId, indexId, cycles, dil, conc, notes, round].
  function qubitFlatten(tables) { const out = []; (tables || []).forEach((t) => (t.rows || []).forEach((r) => { if (r.some((c) => String(c || '') !== '')) out.push([r[0] || '', r[1] || '', r[2] || '', r[3] || '', r[4] || '', r[5] || '', t.round]); })); return out; }
  // Rebuild nested tables from flat Drive rows (group by the round column).
  function qubitFromFlat(rows) {
    const byRound = {}; (rows || []).forEach((r) => { const rd = Number(r[6]) || 1; (byRound[rd] = byRound[rd] || []).push([r[0] || '', r[1] || '', r[2] || '', r[3] || '', r[4] || '', r[5] || '']); });
    const rounds = Object.keys(byRound).map(Number).sort((a, b) => a - b);
    return rounds.length ? rounds.map((rd) => ({ round: rd, rows: byRound[rd] })) : null;
  }
  const WORKSHEET_CFG = {
    batchday: { title: 'Batch Day Entry', host: 'recBatchdayContent',
      kits: [],
      countCols: ['Tube / population', 'Total vol (µL)', 'Count', 'Total cell # (count×vol)', 'Dilution', 'Final conc (nuclei/µL)'] },
    library: { title: 'Library Prep Entry', host: 'recLibraryContent',
      kits: [["Single Cell 5' GEM Kit v3", ''], ['Library Construction Kit C', ''], ["Single Cell 5' Gel Bead Kit v3", ''], ["GEM-X 5' Feature Barcode Kit v3, 16 rxns", 'PN-1000703'], ["GEM-X 5' Chip Kit v3, 4 chips", 'PN-1000698'], ['Dual Index Kit TT Set A, 96 rxns', 'PN-1000215'], ['Dual Index Kit TN Set A, 96 rxns', 'PN-1000250'], ['Single Cell Human TCR Amplification, 16 rxns', 'PN-1000252'], ['Single Cell Human BCR Amplification, 16 rxns', 'PN-1000253']],
      countCols: ['Population', 'Tube label', 'Total vol (µL)', 'Total count', 'Viability', 'Live count', 'Total live cell #', 'Dilution', 'Final conc (cells/µL)'] }
  };
  // All 10X kits needed across the experiment, from the current design (arms + VDJ).
  function kitsForExperiment() {
    let has5 = false, hasAsap = false, vdj = false;
    try {
      const arms = buildArmInstances(SEL);
      has5 = arms.some((a) => a.chem === 'cite5');
      hasAsap = arms.some((a) => a.chem === 'asap');
      vdj = !!(SEL.unsorted && SEL.unsorted.vdj) || !!(SEL.sorted && SEL.sorted.vdj);
    } catch (e) { has5 = true; }
    if (!has5 && !hasAsap) has5 = true;   // fallback so the table is never empty
    const kits = [];
    if (has5) {
      kits.push(["Single Cell 5' GEM Kit v3", ''], ["Single Cell 5' Gel Bead Kit v3", ''],
        ["GEM-X 5' Chip Kit v3, 4 chips", 'PN-1000698'], ['Library Construction Kit C', ''],
        ["GEM-X 5' Feature Barcode Kit v3, 16 rxns", 'PN-1000703'],
        ['Dual Index Kit TT Set A, 96 rxns', 'PN-1000215'], ['Dual Index Kit TN Set A, 96 rxns', 'PN-1000250']);
    }
    if (vdj) kits.push(['Single Cell Human TCR Amplification, 16 rxns', 'PN-1000252'], ['Single Cell Human BCR Amplification, 16 rxns', 'PN-1000253']);
    if (hasAsap) {
      if (!has5) kits.push(["GEM-X 5' Feature Barcode Kit v3, 16 rxns", 'PN-1000703']);   // ASAP ADT/HTO
      kits.push(['Chromium Next GEM Single Cell ATAC Library Kit v2', ''], ['Chromium Next GEM Single Cell ATAC Gel Bead Kit v2', ''],
        ['Chromium Next GEM Chip H Single Cell Kit', ''], ['Single Index Kit N Set A, 96 rxns', 'PN-1000212']);
    }
    return kits;
  }
  // Reconcile a worksheet's kit rows with the design list, preserving entered lot/rxns/notes.
  function reconcileKits(w) {
    const design = kitsForExperiment();
    const existing = {}; (w.kits || []).forEach((k) => { existing[k.kit] = k; });
    const out = design.map((dk) => { const e = existing[dk[0]]; return e ? { kit: e.kit, pn: e.pn || dk[1], lot: e.lot || '', rxns: e.rxns || '', notes: e.notes || '' } : { kit: dk[0], pn: dk[1], lot: '', rxns: '', notes: '' }; });
    const names = {}; design.forEach((dk) => { names[dk[0]] = true; });
    (w.kits || []).forEach((k) => { if (!names[k.kit] && (k.lot || k.rxns || k.notes)) out.push(k); });   // keep any extra kit the user already filled in
    w.kits = out;
  }
  function getWorksheet(rec, type) {
    rec.worksheets = rec.worksheets || {};
    if (!rec.worksheets[type]) {
      const cfg = WORKSHEET_CFG[type];
      rec.worksheets[type] = { expId: rec.experimentId || '', operator: '', date: '', notes: '',
        kits: cfg.kits.map((k) => ({ kit: k[0], pn: k[1], lot: '', rxns: '', notes: '' })),
        counts: [cfg.countCols.map(() => '')], qubit: {} };
    }
    return rec.worksheets[type];
  }
  // ===== Batch-day worksheet: pooling / CITE-seq staining / sort staining =====
  function batchCtx() {
    let pools = [], hasAsap = false, sortPops = [];
    try {
      const c = computePooling();
      if (c && c.poolRes && c.poolRes.pools) {
        const htoByPool = {}; (c.htoRes.assignments || []).forEach((a) => { htoByPool[a.pool] = a.hto; });
        pools = c.poolRes.pools.map((pool, i) => ({ idx: i + 1, hto: htoByPool[i] || '', samples: pool.map((s) => '' + s.sampleId) }));
      }
      const arms = buildArmInstances(SEL); hasAsap = arms.some((a) => a.chem === 'asap');
      sortPops = (sortSelList() || []).filter(Boolean);
    } catch (e) { /* */ }
    return { pools: pools, hasAsap: hasAsap, sortPops: sortPops };
  }
  // Best-effort per-pool Cellaca lookup: match a stored count's tube label to a pool number.
  function cellacaPoolConc(rec, poolIdx) {
    const list = (rec && rec.cellacaCountsList) || [];
    const hit = list.filter((c) => { const t = (c.tubeLabel || '').toLowerCase(); return /pool/.test(t) && new RegExp('\\b' + poolIdx + '\\b').test(t); })[0];
    return hit ? { live: hit.live, viability: hit.viability } : null;
  }
  const bdInp = (cls, attrs, val, wd) => '<input class="' + cls + '" ' + attrs + ' value="' + escAttr(val == null ? '' : val) + '"' + (wd ? ' style="width:' + wd + 'px"' : '') + '>';
  // HTO table: one row per pool; columns = Pool, TotalSeqC HTO#, Tube ID (condensed grid)
  function bdHtoTable(cls, arr, poolLabels) {
    let h = '<table class="cost-table qb-table qb-narrow"><thead><tr><th>Pool</th><th>TotalSeqC HTO#</th><th>Tube ID</th></tr></thead><tbody>';
    poolLabels.forEach((p, i) => { h += '<tr><td><strong>' + esc(p) + '</strong></td><td class="qb-cell">' + bdInp(cls, 'data-i="' + i + '" data-f="hto"', (arr[i] && arr[i].hto) || '') + '</td><td class="qb-cell">' + bdInp(cls, 'data-i="' + i + '" data-f="tube"', (arr[i] && arr[i].tube) || '') + '</td></tr>'; });
    return h + '</tbody></table>';
  }
  // counts table: one row per pool; conc (cells/mL), live%, total (=conc*1000), vol pooled
  function bdCountsTable(cls, rows, poolLabels) {
    let h = '<table class="cost-table qb-table qb-narrow"><thead><tr><th>Pool</th><th>Super-pool conc (cells/mL)</th><th>Live %</th><th>Total cells (conc\u00d71000)</th><th>Vol pooled (\u00b5L)</th></tr></thead><tbody>';
    poolLabels.forEach((p, i) => { const r = rows[i] || {}; const conc = parseFloat(r.conc); const total = isNaN(conc) ? '' : Math.round(conc * 1000).toLocaleString();
      h += '<tr><td><strong>' + esc(p) + '</strong></td><td class="qb-cell">' + bdInp(cls, 'data-i="' + i + '" data-f="conc"', r.conc) + '</td><td class="qb-cell">' + bdInp(cls, 'data-i="' + i + '" data-f="live"', r.live) + '</td><td class="num">' + (total || '\u2014') + '</td><td class="qb-cell">' + bdInp(cls, 'data-i="' + i + '" data-f="vol"', r.vol) + '</td></tr>';
    });
    return h + '</tbody></table>';
  }

  // Spreadsheet-style up/down/Enter navigation between rows of a condensed table (DOM-based,
  // so it works for any of the batch-day / loading grids regardless of their data attributes).
  function attachGridArrows(host, sel) {
    host.querySelectorAll(sel).forEach((el) => el.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown' && e.key !== 'Enter') return;
      const td = el.closest('td'); const tr = el.closest('tr'); if (!td || !tr) return;
      const ci = td.cellIndex; const target = (e.key === 'ArrowUp') ? tr.previousElementSibling : tr.nextElementSibling;
      const cell = target && target.cells && target.cells[ci]; const inp = cell && cell.querySelector('input, textarea, select');
      if (inp) { e.preventDefault(); inp.focus(); if (inp.select) inp.select(); }
    }));
  }
  function bdChannelsBody(w) {
    w.channels = w.channels || {};
    const planned = plannedLanes();
    const mods = [['unsort', "5' unsort"], ['sort', "5' sort"], ['asap', 'ASAP']];
    let h = '<p class="step-hint">Enter the actual number of 10X channels loaded per modality. When set, downstream sections (Library Prep Entry expected libraries, 10X loading, etc.) use the actual count instead of the planned one \u2014 so if fewer channels were loaded, fewer libraries are expected.</p>';
    h += '<table class="cost-table qb-table qb-narrow"><thead><tr><th>Modality</th><th>Planned channels</th><th>Actual loaded</th><th>Notes</th></tr></thead><tbody>';
    mods.forEach((m) => { const k = m[0]; const c = (w.channels[k] = w.channels[k] || {});
      h += '<tr><td><strong>' + esc(m[1]) + '</strong></td><td class="num">' + (planned[k] || 0) + '</td><td class="qb-cell">' + bdInp('bd-chan', 'data-k="' + k + '" data-f="actual"', c.actual == null ? '' : c.actual) + '</td><td class="qb-cell">' + bdInp('bd-chan', 'data-k="' + k + '" data-f="notes"', c.notes || '') + '</td></tr>';
    });
    return h + '</tbody></table>';
  }
  function bdPoolingBody(w, ctx) {    w.pooling = w.pooling || {};
    if (!w.pooling.pools) w.pooling.pools = ctx.pools.map((p) => ({ label: 'Pool ' + p.idx, samples: p.samples.join(', ') }));
    w.pooling.pools.forEach((p) => { if (p.hto != null) delete p.hto; });
    const init = '<h4 style="margin:0 0 4px">Initial pooling scheme (from experimental design)</h4><table class="cost-table qb-table qb-narrow"><thead><tr><th>Pool</th><th>Samples</th></tr></thead><tbody>'
      + (ctx.pools.length ? ctx.pools.map((p) => '<tr><td><strong>Pool ' + p.idx + '</strong></td><td class="who">' + esc(p.samples.join(', ') || '\u2014') + '</td></tr>').join('') : '<tr><td colspan="2" class="muted">Build the plan to see the designed pools.</td></tr>') + '</tbody></table>';
    const actual = '<h4 style="margin:14px 0 4px">Actual pooling <span class="who">edit to match what was done \u2014 change samples or remove a pool</span></h4><table class="cost-table qb-table qb-narrow"><thead><tr><th>Pool</th><th>Samples (comma-separated)</th><th></th></tr></thead><tbody>'
      + w.pooling.pools.map((p, i) => '<tr><td class="qb-cell">' + bdInp('bp-pool', 'data-i="' + i + '" data-f="label"', p.label, 100) + '</td><td class="qb-cell">' + bdInp('bp-pool', 'data-i="' + i + '" data-f="samples"', p.samples) + '</td><td><button class="btn tiny" data-bp-del="' + i + '">\u2715</button></td></tr>').join('')
      + '</tbody></table><div class="row-actions" style="margin:4px 0"><button class="btn ghost" id="bpAddPool">+ Add pool</button> <button class="btn ghost" id="bpReset">Reset to designed scheme</button></div>';
    const notes = '<label class="who" style="display:block;margin-top:8px">Notes on pooling changes<textarea class="bp-notes" style="width:100%;min-height:60px;display:block">' + esc(w.pooling.notes || '') + '</textarea></label>';
    return init + actual + notes;
  }

  function bdCiteBody(w, ctx, rec) {
    w.cite = w.cite || {};
    const uLabels = ctx.pools.map((p) => 'Unsort ' + p.idx);
    const aLabels = ctx.hasAsap ? ctx.pools.map((p) => 'ASAP ' + p.idx) : [];
    w.cite.htoU = w.cite.htoU || ctx.pools.map((p) => ({ hto: p.hto || '', tube: '' }));
    w.cite.htoA = w.cite.htoA || (ctx.hasAsap ? ctx.pools.map((p) => ({ hto: p.hto || '', tube: '' })) : []);
    w.cite.cntU = w.cite.cntU || ctx.pools.map((p, i) => { const cc = cellacaPoolConc(rec, i + 1) || {}; return { conc: cc.live != null ? cc.live : '', live: cc.viability != null ? cc.viability : '', vol: '' }; });
    w.cite.cntA = w.cite.cntA || (ctx.hasAsap ? ctx.pools.map((p, i) => { const cc = cellacaPoolConc(rec, i + 1) || {}; return { conc: cc.live != null ? cc.live : '', live: cc.viability != null ? cc.viability : '', vol: '' }; }) : []);
    w.cite.lyo = w.cite.lyo || [['', '', '', '']];
    let h = '<h4 style="margin:0 0 4px">Unsort hashtags</h4>' + bdHtoTable('cite-u-hto', w.cite.htoU, uLabels);
    if (ctx.hasAsap) h += '<h4 style="margin:12px 0 4px">ASAP hashtags</h4>' + bdHtoTable('cite-a-hto', w.cite.htoA, aLabels);
    h += '<h4 style="margin:14px 0 4px">Unsort pool cell counts <span class="who">conc &amp; live% pre-filled from Cellaca where matched</span></h4>' + bdCountsTable('cite-u-cnt', w.cite.cntU, uLabels);
    if (ctx.hasAsap) h += '<h4 style="margin:12px 0 4px">ASAP pool cell counts</h4>' + bdCountsTable('cite-a-cnt', w.cite.cntA, aLabels);
    h += '<h4 style="margin:14px 0 4px">Lyophilised (lyo) staining</h4><div style="overflow:auto"><table class="cost-table qb-table"><thead><tr><th>Panel</th><th># lyo vials</th><th># cells stained</th><th>Lot #</th><th></th></tr></thead><tbody>'
      + w.cite.lyo.map((r, i) => '<tr>' + ['panel', 'vials', 'cells', 'lot'].map((f, ci) => '<td class="qb-cell">' + bdInp('cite-lyo', 'data-i="' + i + '" data-c="' + ci + '"', r[ci]) + '</td>').join('') + '<td><button class="btn tiny" data-lyo-del="' + i + '">\u2715</button></td></tr>').join('')
      + '</tbody></table></div><div class="row-actions" style="margin:4px 0"><button class="btn ghost" id="lyoAdd">+ Add panel</button></div>';
    h += '<label class="who" style="display:block;margin-top:8px">Notes<textarea class="cite-notes" style="width:100%;min-height:60px;display:block">' + esc(w.cite.notes || '') + '</textarea></label>';
    return h;
  }

  function bdSortBody(w, ctx, si) {
    const st = w.sortStains[si];
    const labels = ctx.pools.length ? ctx.pools.map((p) => 'Sort ' + p.idx) : ['Sort 1'];
    st.hto = st.hto || labels.map(() => ({ hto: '', tube: '' }));
    st.counts = st.counts || labels.map((p) => ({ pool: p, conc: '', vol: '', volPooled: '' }));
    // HTO table: one row per sort pool (condensed)
    let h = '<table class="cost-table qb-table qb-narrow"><thead><tr><th>Sort pool</th><th>TotalSeqC HTO#</th><th>Tube ID</th></tr></thead><tbody>';
    labels.forEach((p, i) => { h += '<tr><td><strong>' + esc(p) + '</strong></td><td class="qb-cell">' + bdInp('sort-hto', 'data-si="' + si + '" data-i="' + i + '" data-f="hto"', (st.hto[i] && st.hto[i].hto) || '') + '</td><td class="qb-cell">' + bdInp('sort-hto', 'data-si="' + si + '" data-i="' + i + '" data-f="tube"', (st.hto[i] && st.hto[i].tube) || '') + '</td></tr>'; });
    h += '</tbody></table>';
    h += '<h4 style="margin:14px 0 4px">Sort pool cell counts</h4><div style="overflow:auto"><table class="cost-table qb-table qb-narrow"><thead><tr><th>Sort pool</th><th>Super-pool conc (cells/mL)</th><th>Vol (mL)</th><th>Total cells (conc\u00d7vol\u00d71000)</th><th>Vol pooled (\u00b5L)</th><th></th></tr></thead><tbody>'
      + st.counts.map((r, i) => { const conc = parseFloat(r.conc), vol = parseFloat(r.vol); const total = (isNaN(conc) || isNaN(vol)) ? '' : Math.round(conc * vol * 1000).toLocaleString();
        return '<tr><td class="qb-cell">' + bdInp('sort-cnt', 'data-si="' + si + '" data-i="' + i + '" data-f="pool"', r.pool) + '</td><td class="qb-cell">' + bdInp('sort-cnt', 'data-si="' + si + '" data-i="' + i + '" data-f="conc"', r.conc) + '</td><td class="qb-cell">' + bdInp('sort-cnt', 'data-si="' + si + '" data-i="' + i + '" data-f="vol"', r.vol) + '</td><td class="num">' + (total || '\u2014') + '</td><td class="qb-cell">' + bdInp('sort-cnt', 'data-si="' + si + '" data-i="' + i + '" data-f="volPooled"', r.volPooled) + '</td><td><button class="btn tiny" data-sortcnt-del="' + si + '|' + i + '">\u2715</button></td></tr>'; }).join('')
      + '</tbody></table></div><div class="row-actions" style="margin:4px 0"><button class="btn ghost" data-sortcnt-add="' + si + '">+ Add sort pool</button></div>';
    h += '<label class="who" style="display:block;margin-top:8px">Notes<textarea class="sort-notes" data-si="' + si + '" style="width:100%;min-height:60px;display:block">' + esc(st.notes || '') + '</textarea></label>';
    return h;
  }

  function renderWorksheet(type) {
    const cfg = WORKSHEET_CFG[type]; const host = $('#' + cfg.host); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>' + esc(cfg.title) + '</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    const w = getWorksheet(rec, type);
    if (type === 'library') reconcileKits(w);
    w.sectionDone = w.sectionDone || {};
    if (type === 'library') ensureQubitShape(w);

    // ---- collapsible section framework (pre-collapsed, per-section done check) ----
    const secOpen = (id) => !!WS_SEC_OPEN[type + ':' + id];
    const secDone = (id) => !!w.sectionDone[id];
    const section = (id, title, meta, body) => { const open = secOpen(id); return '<div class="ws-sec' + (secDone(id) ? ' is-done' : '') + '"><div class="ws-sec-head" data-ws-sec="' + escAttr(id) + '"><span class="lib-caret">' + (open ? '\u25be' : '\u25b8') + '</span><label class="ws-sec-chk" title="Mark this section complete"><input type="checkbox" class="ws-sec-done" data-sec="' + escAttr(id) + '"' + (secDone(id) ? ' checked' : '') + '></label> <strong>' + esc(title) + '</strong>' + (meta ? ' <span class="who">' + meta + '</span>' : '') + '</div>' + (open ? '<div class="ws-sec-body">' + body + '</div>' : '') + '</div>'; };

    // ---- section bodies ----
    const kitRows = w.kits.map((k, i) => '<tr><td>' + esc(k.kit) + '</td><td class="who">' + esc(k.pn || '') + '</td><td><input class="ws-lot" data-i="' + i + '" value="' + escAttr(k.lot || '') + '" style="width:120px"></td><td><input class="ws-rxns" data-i="' + i + '" value="' + escAttr(k.rxns || '') + '" style="width:70px"></td><td><input class="ws-knote" data-i="' + i + '" value="' + escAttr(k.notes || '') + '" style="width:150px"></td></tr>').join('');
    const kitsBody = '<table class="cost-table"><thead><tr><th>10X kit</th><th>PN</th><th>Lot #</th><th>Rxns used</th><th>Notes</th></tr></thead><tbody>' + kitRows + '</tbody></table>';

    const LOAD_COLS = ['10X chip', 'Lane', 'Population loaded', 'Tube label', '# cells loaded', 'Notes'];
    const LOAD_ARMS = [['unsort', "Unsort 5'", 'U', 'Unsorted'], ['sort', "Sort 5'", 'S', ''], ['asap', 'ASAP', 'A', 'Unsorted']];
    let loadBody = '';
    if (type === 'library') {
      let LANES = effectiveLanes(); let SORTPOPS = [];
      try { SORTPOPS = (sortSelList() || []).filter(Boolean); } catch (e) { /* */ }
      w.loading = w.loading || {};
      LOAD_ARMS.forEach((a) => { const key = a[0], pfx = a[2], defPop = a[3] || (SORTPOPS[0] || ''); if (!w.loading[key]) { const n = LANES[key] || 0; const rows = []; for (let i = 1; i <= n; i++) rows.push([String(Math.ceil(i / 8)), String(((i - 1) % 8) + 1), defPop, pfx + i, '', '']); if (!rows.length) rows.push(['', '', defPop, '', '', '']); w.loading[key] = rows; } });
      const popOpts = ['Unsorted'].concat(SORTPOPS).map((p) => '<option value="' + escAttr(p) + '"></option>').join('');
      loadBody = '<p class="step-hint" style="margin-top:0">One row per 10X lane \u2014 chip / lane / tube label pre-filled from the layout; edit as loaded. Population is a dropdown (type your own for other). Paste from Excel is supported.</p><datalist id="loadPops">' + popOpts + '</datalist>';
      LOAD_ARMS.forEach((a) => { const key = a[0], label = a[1]; const rows = w.loading[key] || [];
        const head = LOAD_COLS.map((c) => '<th>' + esc(c) + '</th>').join('');
        const body = rows.map((row, ri) => '<tr>' + LOAD_COLS.map((c, ci) => '<td class="qb-cell"><input class="ws-load" data-arm="' + key + '" data-r="' + ri + '" data-c="' + ci + '"' + (ci === 2 ? ' list="loadPops"' : '') + ' value="' + escAttr(row[ci] || '') + '"></td>').join('') + '<td><button class="btn tiny" data-load-del="' + key + '|' + ri + '">\u2715</button></td></tr>').join('');
        loadBody += '<h4 style="margin:10px 0 3px">' + esc(label) + '</h4><div style="overflow:auto"><table class="cost-table qb-table"><thead><tr>' + head + '<th></th></tr></thead><tbody>' + body + '</tbody></table></div><div class="row-actions" style="margin:3px 0"><button class="btn ghost" data-load-add="' + key + '">+ Add lane</button></div>';
      });
    }

    const qubitMeta = (qt) => { const tables = w.qubit[qt.key]; const nLibs = tables.reduce((s, t) => s + t.rows.filter((r) => r[0]).length, 0); return '(' + nLibs + ' librar' + (nLibs === 1 ? 'y' : 'ies') + (tables.length > 1 ? ', ' + tables.length + ' preps' : '') + ')'; };
    const qubitBody = (qt) => { const tables = w.qubit[qt.key]; const cols = qubitColsFor(qt.key); let sec = '';
      tables.forEach((tbl, ti) => { const heads = cols.map((ci) => '<th>' + esc(QUBIT_COL_LABELS[ci]) + '</th>').join('');
        const rowsHtml = tbl.rows.map((row, ri) => '<tr>' + cols.map((ci) => '<td class="qb-cell"><input class="ws-qb" data-qt="' + qt.key + '" data-ti="' + ti + '" data-r="' + ri + '" data-c="' + ci + '" value="' + escAttr(row[ci] || '') + '"><span class="qb-fill" data-qt="' + qt.key + '" data-ti="' + ti + '" data-r="' + ri + '" data-c="' + ci + '" title="Drag down to fill"></span></td>').join('') + '<td><button class="btn tiny" data-qb-rowdel="' + qt.key + '|' + ti + '|' + ri + '" title="Remove row">\u2715</button></td></tr>').join('');
        sec += '<div class="qb-prep"><div class="qb-prep-head"><label>Prep round <input class="qb-round" type="number" min="1" data-qt="' + qt.key + '" data-ti="' + ti + '" value="' + escAttr(tbl.round) + '" style="width:52px"></label>' + (tables.length > 1 ? ' <button class="btn ghost tiny" data-qb-prepdel="' + qt.key + '|' + ti + '">Remove this prep round</button>' : '') + '</div><div style="overflow:auto"><table class="cost-table qb-table"><thead><tr>' + heads + '<th></th></tr></thead><tbody>' + rowsHtml + '</tbody></table></div><div class="row-actions" style="margin:6px 0"><button class="btn ghost" data-qb-addrow="' + qt.key + '|' + ti + '">+ Add row</button> <button class="btn ghost" data-qb-fill="' + qt.key + '|' + ti + '">Fill expected library IDs</button></div></div>';
      });
      sec += '<div class="row-actions" style="margin:2px 0 6px"><button class="btn ghost" data-qb-addprep="' + qt.key + '">+ Add prep round</button></div>';
      return sec; };

    const notesBody = '<textarea id="wsNotes" style="width:100%;min-height:80px">' + esc(w.notes || '') + '</textarea>';

    // ---- assemble ----
    let sectionsHtml = '';
    if (type === 'library') {
      sectionsHtml += section('kits', '10X kit lots & rxns used', 'all kits for this design', kitsBody);
      sectionsHtml += section('loading', '10X loading \u2014 lanes & cells', '', loadBody);
      QUBIT_TABLES.forEach((qt) => { sectionsHtml += section('qb:' + qt.key, qt.title, qubitMeta(qt), qubitBody(qt)); });
      sectionsHtml += section('notes', 'Notes', '', notesBody);
    } else if (type === 'batchday') {
      const ctx = batchCtx();
      w.sortStains = w.sortStains || [{}];
      sectionsHtml += section('pooling', 'Pooling', (ctx.pools.length ? ctx.pools.length + ' pools' : ''), bdPoolingBody(w, ctx));
      sectionsHtml += section('cite', 'CITE-seq staining', '', bdCiteBody(w, ctx, rec));
      w.sortStains.forEach((st, si) => { sectionsHtml += section('sort:' + si, 'Sort staining ' + (si + 1), '', bdSortBody(w, ctx, si)); });
      sectionsHtml += '<div class="row-actions" style="margin:2px 0 8px"><button class="btn ghost" id="bdAddSort">+ Add sort staining</button>' + (w.sortStains.length > 1 ? ' <button class="btn ghost" id="bdDelSort">Remove last sort staining</button>' : '') + '</div>';
      sectionsHtml += section('channels', '10X channels loaded', '', bdChannelsBody(w));
      sectionsHtml += section('notes', 'Notes', '', notesBody);
    } else {
      sectionsHtml += section('notes', 'Notes', '', notesBody);
    }
    const allDone = worksheetComplete(rec, type);
    host.innerHTML = '<h2>' + esc(cfg.title) + ' <span class="who">' + esc(rec.name || '') + '</span>' + (allDone ? ' <span class="ws-alldone">\u2713 complete</span>' : '') + '</h2>'
      + '<div class="row-actions" style="margin:0 0 10px"><button class="btn ghost" id="wsReload">Reload from Drive</button><span id="wsReloadStatus" class="muted"></span></div>'
      + '<p class="step-hint">Sections start collapsed \u2014 click a header to open it. Tick a section\u2019s box when it\u2019s fully entered; when every section is ticked the tab check turns green. Saved to the experiment and to a durable Drive sheet.</p>'
      + '<div class="row-actions" style="margin:6px 0"><label>Experiment ID <input id="wsExpId" style="width:120px" value="' + escAttr(w.expId || '') + '"></label> <label>Operator <input id="wsOperator" style="width:140px" value="' + escAttr(w.operator || '') + '"></label> <label>Date <input id="wsDate" style="width:120px" value="' + escAttr(w.date || '') + '"></label></div>'
      + sectionsHtml
      + '<div class="row-actions" style="margin-top:12px"><button class="btn primary" id="wsSave">Save worksheet</button>' + (type === 'library' ? ' <button class="btn ghost" id="wsLibRec">Update Library record (Drive)</button>' : '') + '<span id="wsStatus" class="muted"></span></div>';

    // ---- wiring ----
    const bind = (id, key) => { const el = $('#' + id); if (el) el.addEventListener('input', () => { w[key] = el.value; }); };
    bind('wsExpId', 'expId'); bind('wsOperator', 'operator'); bind('wsDate', 'date'); bind('wsNotes', 'notes');
    host.querySelectorAll('.ws-sec-head').forEach((el) => el.addEventListener('click', (e) => { if (e.target.closest('.ws-sec-chk')) return; const id = el.dataset.wsSec; WS_SEC_OPEN[type + ':' + id] = !WS_SEC_OPEN[type + ':' + id]; renderWorksheet(type); }));
    host.querySelectorAll('.ws-sec-done').forEach((el) => el.addEventListener('change', () => { w.sectionDone[el.dataset.sec] = el.checked; Store.saveExperiment(rec); updateStepChecks('record'); renderWorksheet(type); }));
    host.querySelectorAll('.ws-lot').forEach((el) => el.addEventListener('input', () => { w.kits[+el.dataset.i].lot = el.value; }));
    host.querySelectorAll('.ws-rxns').forEach((el) => el.addEventListener('input', () => { w.kits[+el.dataset.i].rxns = el.value; }));
    host.querySelectorAll('.ws-knote').forEach((el) => el.addEventListener('input', () => { w.kits[+el.dataset.i].notes = el.value; }));
    const clipGrid = (e) => { const t = (e.clipboardData || window.clipboardData).getData('text'); if (!t) return null; const g = t.replace(/\r/g, '').replace(/\n+$/, '').split('\n').map((l) => l.split('\t')); return (g.length === 1 && g[0].length === 1) ? null : g; };
    // 10X loading handlers
    let loadSaveTimer = null; const loadSaveSoon = () => { clearTimeout(loadSaveTimer); loadSaveTimer = setTimeout(() => Store.saveExperiment(rec), 700); };
    host.querySelectorAll('.ws-load').forEach((el) => el.addEventListener('input', () => { const a = el.dataset.arm; if (w.loading && w.loading[a] && w.loading[a][+el.dataset.r]) { w.loading[a][+el.dataset.r][+el.dataset.c] = el.value; loadSaveSoon(); } }));
    host.querySelectorAll('button[data-load-add]').forEach((b) => b.addEventListener('click', () => { const a = b.dataset.loadAdd; w.loading[a] = w.loading[a] || []; w.loading[a].push(['', '', '', '', '', '']); Store.saveExperiment(rec); renderWorksheet(type); }));
    host.querySelectorAll('button[data-load-del]').forEach((b) => b.addEventListener('click', () => { const p = b.dataset.loadDel.split('|'); w.loading[p[0]].splice(+p[1], 1); if (!w.loading[p[0]].length) w.loading[p[0]].push(['', '', '', '', '', '']); Store.saveExperiment(rec); renderWorksheet(type); }));
    host.querySelectorAll('.ws-load').forEach((el) => el.addEventListener('paste', (e) => { const g = clipGrid(e); if (!g) return; e.preventDefault(); const a = el.dataset.arm, r0 = +el.dataset.r, c0 = +el.dataset.c; w.loading[a] = w.loading[a] || []; g.forEach((line, ri) => { const r = r0 + ri; while (w.loading[a].length <= r) w.loading[a].push(['', '', '', '', '', '']); line.forEach((val, ci) => { const c = c0 + ci; if (c < LOAD_COLS.length) w.loading[a][r][c] = val; }); }); Store.saveExperiment(rec); renderWorksheet(type); }));
    attachGridArrows(host, '.ws-load');
    // qubit handlers
    const qbTbl = (k, ti) => (w.qubit[k] && w.qubit[k][ti]) || null;
    const commitQubitInputs = () => { host.querySelectorAll('.ws-qb').forEach((el) => { const t = qbTbl(el.dataset.qt, +el.dataset.ti); if (t && t.rows[+el.dataset.r]) t.rows[+el.dataset.r][+el.dataset.c] = el.value; }); };
    let qbSaveTimer = null; const qbSaveSoon = () => { clearTimeout(qbSaveTimer); qbSaveTimer = setTimeout(() => { commitQubitInputs(); Store.saveExperiment(rec); syncLibraryRecordDrive(rec); }, 700); };
    host.querySelectorAll('.ws-qb').forEach((el) => el.addEventListener('input', () => { const t = qbTbl(el.dataset.qt, +el.dataset.ti); if (t && t.rows[+el.dataset.r]) t.rows[+el.dataset.r][+el.dataset.c] = el.value; qbSaveSoon(); }));
    host.querySelectorAll('.ws-qb').forEach((el) => el.addEventListener('paste', (e) => { const t = (e.clipboardData || window.clipboardData).getData('text'); if (!t) return; const g = t.replace(/\r/g, '').replace(/\n+$/, '').split('\n').map((l) => l.split('\t')); if (g.length === 1 && g[0].length === 1) return; e.preventDefault(); commitQubitInputs(); const qtk = el.dataset.qt, ti = +el.dataset.ti, tbl = qbTbl(qtk, ti); if (!tbl) return; const cols = qubitColsFor(qtk); const startDisp = cols.indexOf(+el.dataset.c); const r0 = +el.dataset.r; g.forEach((line, ri) => { const r = r0 + ri; while (tbl.rows.length <= r) tbl.rows.push(qbBlank()); line.forEach((val, ci) => { const disp = startDisp + ci; if (disp >= 0 && disp < cols.length) tbl.rows[r][cols[disp]] = val; }); }); Store.saveExperiment(rec); renderWorksheet(type); }));
    host.querySelectorAll('.qb-round').forEach((el) => el.addEventListener('change', () => { commitQubitInputs(); const t = qbTbl(el.dataset.qt, +el.dataset.ti); if (t) { t.round = Number(el.value) || 1; Store.saveExperiment(rec); } }));
    host.querySelectorAll('button[data-qb-addrow]').forEach((b) => b.addEventListener('click', () => { commitQubitInputs(); const p = b.dataset.qbAddrow.split('|'); const t = qbTbl(p[0], +p[1]); if (t) { t.rows.push(qbBlank()); Store.saveExperiment(rec); renderWorksheet(type); } }));
    host.querySelectorAll('button[data-qb-rowdel]').forEach((b) => b.addEventListener('click', () => { commitQubitInputs(); const p = b.dataset.qbRowdel.split('|'); const t = qbTbl(p[0], +p[1]); if (t) { t.rows.splice(+p[2], 1); if (!t.rows.length) t.rows.push(qbBlank()); Store.saveExperiment(rec); renderWorksheet(type); } }));
    host.querySelectorAll('button[data-qb-fill]').forEach((b) => b.addEventListener('click', () => { commitQubitInputs(); const p = b.dataset.qbFill.split('|'); const t = qbTbl(p[0], +p[1]); if (!t) return; const exp = qubitExpectedTubes(p[0]); if (!exp.length) { alert('No expected library IDs \u2014 build the plan first.'); return; }
      const existing = {}; t.rows.forEach((r) => { if (r[0]) existing[r[0]] = r; }); t.rows = exp.map((id) => existing[id] || [id, '', '', '', '', '']); Store.saveExperiment(rec); renderWorksheet(type); }));
    host.querySelectorAll('button[data-qb-addprep]').forEach((b) => b.addEventListener('click', () => { commitQubitInputs(); const k = b.dataset.qbAddprep; const tables = w.qubit[k]; const maxR = tables.reduce((m, t) => Math.max(m, Number(t.round) || 1), 0); const exp = qubitExpectedTubes(k); tables.push({ round: maxR + 1, rows: (exp.length ? exp : ['']).map((id) => [id, '', '', '', '', '']) }); Store.saveExperiment(rec); renderWorksheet(type); }));
    host.querySelectorAll('button[data-qb-prepdel]').forEach((b) => b.addEventListener('click', () => { commitQubitInputs(); const p = b.dataset.qbPrepdel.split('|'); const tables = w.qubit[p[0]]; if (tables && tables.length > 1 && confirm('Remove this entire prep-round table and its values?')) { tables.splice(+p[1], 1); Store.saveExperiment(rec); renderWorksheet(type); } }));
    host.querySelectorAll('.ws-qb').forEach((el) => el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const qtk = el.dataset.qt, ti = el.dataset.ti, r = +el.dataset.r, c = +el.dataset.c;
      const sel = (rr) => host.querySelector('.ws-qb[data-qt="' + qtk + '"][data-ti="' + ti + '"][data-r="' + rr + '"][data-c="' + c + '"]');
      if (e.key === 'ArrowUp') { const t = sel(r - 1); if (t) { e.preventDefault(); t.focus(); t.select && t.select(); } return; }
      e.preventDefault();
      let t = sel(r + 1);
      if (!t) { commitQubitInputs(); const tbl = qbTbl(qtk, +ti); if (tbl) { tbl.rows.push(qbBlank()); Store.saveExperiment(rec); renderWorksheet(type); t = sel(r + 1); } }
      if (t) { t.focus(); t.select && t.select(); }
    }));
    host.querySelectorAll('.qb-fill').forEach((h) => h.addEventListener('mousedown', (e) => {
      e.preventDefault(); const qtk = h.dataset.qt, ti = h.dataset.ti, sr = +h.dataset.r, c = +h.dataset.c; const tbl = qbTbl(qtk, +ti); if (!tbl) return;
      const srcInp = host.querySelector('.ws-qb[data-qt="' + qtk + '"][data-ti="' + ti + '"][data-r="' + sr + '"][data-c="' + c + '"]');
      const val = srcInp ? srcInp.value : tbl.rows[sr][c];
      const colInp = (rr) => host.querySelector('.ws-qb[data-qt="' + qtk + '"][data-ti="' + ti + '"][data-r="' + rr + '"][data-c="' + c + '"]');
      const rowEls = Array.prototype.slice.call(host.querySelectorAll('.ws-qb[data-qt="' + qtk + '"][data-ti="' + ti + '"][data-c="' + c + '"]'));
      let lastR = sr;
      const onMove = (ev) => { const under = document.elementFromPoint(ev.clientX, ev.clientY); const cell = under && under.closest && under.closest('.qb-cell'); const inp = cell && cell.querySelector('.ws-qb[data-qt="' + qtk + '"][data-ti="' + ti + '"][data-c="' + c + '"]'); if (inp) { lastR = +inp.dataset.r; rowEls.forEach((el) => { const rr = +el.dataset.r; el.style.background = (rr > sr && rr <= lastR) ? '#eef4fb' : ''; }); } };
      const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp);
        for (let rr = sr + 1; rr <= lastR; rr++) { if (tbl.rows[rr]) { tbl.rows[rr][c] = val; const inp = colInp(rr); if (inp) inp.value = val; } }
        rowEls.forEach((el) => { el.style.background = ''; }); Store.saveExperiment(rec); };
      document.addEventListener('mousemove', onMove); document.addEventListener('mouseup', onUp);
    }));
    if (type === 'batchday') {
      let bdTimer = null; const bdSave = () => { clearTimeout(bdTimer); bdTimer = setTimeout(() => Store.saveExperiment(rec), 600); };
      // pooling
      host.querySelectorAll('.bp-pool').forEach((el) => el.addEventListener('input', () => { const p = w.pooling.pools[+el.dataset.i]; if (p) { p[el.dataset.f] = el.value; bdSave(); } }));
      host.querySelectorAll('.bp-notes').forEach((el) => el.addEventListener('input', () => { w.pooling.notes = el.value; bdSave(); }));
      const bpAdd = $('#bpAddPool'); if (bpAdd) bpAdd.addEventListener('click', () => { w.pooling.pools.push({ label: 'Pool ' + (w.pooling.pools.length + 1), hto: '', samples: '' }); Store.saveExperiment(rec); renderWorksheet(type); });
      const bpReset = $('#bpReset'); if (bpReset) bpReset.addEventListener('click', () => { if (confirm('Reset actual pooling to the designed scheme?')) { const c2 = batchCtx(); w.pooling.pools = c2.pools.map((p) => ({ label: 'Pool ' + p.idx, hto: p.hto, samples: p.samples.join(', ') })); Store.saveExperiment(rec); renderWorksheet(type); } });
      host.querySelectorAll('button[data-bp-del]').forEach((b) => b.addEventListener('click', () => { w.pooling.pools.splice(+b.dataset.bpDel, 1); Store.saveExperiment(rec); renderWorksheet(type); }));
      // CITE-seq staining
      const citeArr = { 'cite-u-hto': function () { return w.cite.htoU; }, 'cite-a-hto': function () { return w.cite.htoA; }, 'cite-u-cnt': function () { return w.cite.cntU; }, 'cite-a-cnt': function () { return w.cite.cntA; } };
      Object.keys(citeArr).forEach((cls) => host.querySelectorAll('.' + cls).forEach((el) => el.addEventListener('input', () => { const arr = citeArr[cls](); const o = arr[+el.dataset.i]; if (o) { o[el.dataset.f] = el.value; bdSave(); } })));
      host.querySelectorAll('.cite-u-cnt, .cite-a-cnt').forEach((el) => el.addEventListener('change', () => { if (el.dataset.f === 'conc') renderWorksheet(type); }));
      host.querySelectorAll('.cite-lyo').forEach((el) => el.addEventListener('input', () => { const r = w.cite.lyo[+el.dataset.i]; if (r) { r[+el.dataset.c] = el.value; bdSave(); } }));
      const lyoAdd = $('#lyoAdd'); if (lyoAdd) lyoAdd.addEventListener('click', () => { w.cite.lyo.push(['', '', '', '']); Store.saveExperiment(rec); renderWorksheet(type); });
      host.querySelectorAll('button[data-lyo-del]').forEach((b) => b.addEventListener('click', () => { w.cite.lyo.splice(+b.dataset.lyoDel, 1); if (!w.cite.lyo.length) w.cite.lyo.push(['', '', '', '']); Store.saveExperiment(rec); renderWorksheet(type); }));
      host.querySelectorAll('.cite-notes').forEach((el) => el.addEventListener('input', () => { w.cite.notes = el.value; bdSave(); }));
      // sort staining
      host.querySelectorAll('.sort-hto').forEach((el) => el.addEventListener('input', () => { const st = w.sortStains[+el.dataset.si]; const o = st && st.hto[+el.dataset.i]; if (o) { o[el.dataset.f] = el.value; bdSave(); } }));
      host.querySelectorAll('.sort-cnt').forEach((el) => el.addEventListener('input', () => { const st = w.sortStains[+el.dataset.si]; const o = st && st.counts[+el.dataset.i]; if (o) { o[el.dataset.f] = el.value; bdSave(); } }));
      host.querySelectorAll('.sort-cnt').forEach((el) => el.addEventListener('change', () => { if (el.dataset.f === 'conc' || el.dataset.f === 'vol') renderWorksheet(type); }));
      host.querySelectorAll('.sort-notes').forEach((el) => el.addEventListener('input', () => { const st = w.sortStains[+el.dataset.si]; if (st) { st.notes = el.value; bdSave(); } }));
      host.querySelectorAll('button[data-sortcnt-add]').forEach((b) => b.addEventListener('click', () => { const si = +b.dataset.sortcntAdd; w.sortStains[si].counts = w.sortStains[si].counts || []; w.sortStains[si].counts.push({ pool: '', conc: '', vol: '', volPooled: '' }); Store.saveExperiment(rec); renderWorksheet(type); }));
      host.querySelectorAll('button[data-sortcnt-del]').forEach((b) => b.addEventListener('click', () => { const p = b.dataset.sortcntDel.split('|'); w.sortStains[+p[0]].counts.splice(+p[1], 1); Store.saveExperiment(rec); renderWorksheet(type); }));
      const bdAddSort = $('#bdAddSort'); if (bdAddSort) bdAddSort.addEventListener('click', () => { w.sortStains.push({}); Store.saveExperiment(rec); renderWorksheet(type); });
      const bdDelSort = $('#bdDelSort'); if (bdDelSort) bdDelSort.addEventListener('click', () => { if (w.sortStains.length > 1) { delete w.sectionDone['sort:' + (w.sortStains.length - 1)]; w.sortStains.pop(); Store.saveExperiment(rec); renderWorksheet(type); } });
      host.querySelectorAll('.bd-chan').forEach((el) => el.addEventListener('input', () => { const k = el.dataset.k; w.channels[k] = w.channels[k] || {}; w.channels[k][el.dataset.f] = el.value; bdSave(); }));
      attachGridArrows(host, '.bp-pool, .cite-u-hto, .cite-a-hto, .cite-u-cnt, .cite-a-cnt, .cite-lyo, .sort-hto, .sort-cnt');
    }
    const save = $('#wsSave'); if (save) save.addEventListener('click', () => saveWorksheet(rec, type));
    const libRecBtn = $('#wsLibRec'); if (libRecBtn) libRecBtn.addEventListener('click', () => { const st = $('#wsStatus'); if (st) st.textContent = ' Updating Library record in Drive\u2026'; pushLibraryRecordTabsOnly(rec).then((r) => { if (!st) return; if (r && r.id) st.innerHTML = ' Library record updated \u2014 <a href="https://docs.google.com/spreadsheets/d/' + escAttr(r.id) + '/edit" target="_blank" rel="noopener">open in Drive</a>'; else if (r && r.error) st.textContent = ' Update failed: ' + r.error; else st.textContent = ' Could not update the Library record (' + ((r && r.skipped) || 'no Drive access') + ').'; }); });
    const reload = $('#wsReload'); if (reload) reload.addEventListener('click', () => reloadWorksheetFromDrive(rec, type));
  }
  // Excel/Google Sheets tab names: no \ / ? * [ ] : and can't start/end with an apostrophe.
  function sheetSafeName(name) { let s = String(name).replace(/[\\/?*\[\]:]/g, ' ').replace(/\s+/g, ' ').replace(/^['\s]+|['\s]+$/g, ''); return (s || 'Sheet').slice(0, 31); }
  function saveWorksheet(rec, type) {
    const cfg = WORKSHEET_CFG[type]; const w = getWorksheet(rec, type);
    const stEl = $('#wsStatus');
    Store.saveExperiment(rec);   // synchronous — the record is safely stored right here
    if (stEl) stEl.textContent = ' Saved to the experiment. Syncing to Drive\u2026';
    // durable Drive companion sheet
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Experiment ID', w.expId || ''], ['Operator', w.operator || ''], ['Date', w.date || ''], ['Notes', w.notes || '']]), 'Info');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['kit_name', 'kit_pn', 'kit_lot', 'rxns_used', 'notes']].concat(w.kits.map((k) => [k.kit, k.pn, k.lot, k.rxns, k.notes]))), 'Kit lots');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([cfg.countCols].concat(w.counts)), 'Cell counts');
    if (type === 'library' && w.loading) { [['unsort', "Unsort 5'"], ['sort', "Sort 5'"], ['asap', 'ASAP']].forEach((a) => { const rows = (w.loading[a[0]] || []).filter((r) => r.some((c) => String(c || '') !== '')); if (rows.length) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['tenx_chip_number', 'tenx_lane', 'population_loaded', 'tube_id', 'cells_loaded', 'notes']].concat(rows)), sheetSafeName('Loading ' + a[1])); }); }
    if (type === 'library') { ensureQubitShape(w); QUBIT_TABLES.forEach((qt) => { const flat = qubitFlatten(w.qubit[qt.key]); if (flat.length) { XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['tube_id', 'index_id', 'amp_cycles', 'qubit_dilution', 'qubit_conc_ng_ul', 'notes', 'prep_round']].concat(flat)), sheetSafeName('Qubit ' + qt.title)); } }); }
    const b64 = XLSX.write(wb, { type: 'base64', bookType: 'xlsx' });
    const expId2 = rec.experimentId || projectLabel(rec.name || 'experiment');
    const req = rec.driveFolderId ? { action: 'ensurePath', parentId: rec.driveFolderId, subPath: ['data', 'worksheets'] } : { action: 'ensurePath', project: rec.project || CURRENT_PROJECT, experiment: rec.name || 'Experiment', subPath: ['data', 'worksheets'] };
    const driveWork = driveApi(req)
      .then((path) => { if (path && path.experimentId && rec.driveFolderId !== path.experimentId) { rec.driveFolderId = path.experimentId; }
        if (!path || !path.subId) throw new Error('could not reach data/worksheets'); return driveApi({ action: 'upload', name: sanitizeName(expId2 + ' ' + type + ' worksheet'), folderId: path.subId, base64: b64, sourceMime: XLSX_MIME, targetMime: GSHEET_MIME }); });
    // never let the indicator hang on "Syncing" if Drive is slow/unreachable
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('__timeout__')), 25000));
    Promise.race([driveWork, timeout])
      .then(() => { if (stEl) stEl.textContent = ' Saved to the experiment and Drive.'; })
      .catch((e) => { if (stEl) stEl.textContent = (String(e).indexOf('__timeout__') >= 0)
        ? ' Saved to the experiment. Drive sync is slow \u2014 still trying in the background.'
        : ' Saved to the experiment. Drive sync failed (your data is still saved locally).'; });
    // also refresh the Library record Sheet (if materials have been exported)
    if (type === 'library') {
      pushLibraryRecordTabsOnly(rec).then((r) => { if (stEl && r && r.id) stEl.textContent = ' Saved to the experiment and Drive \u00b7 Library record updated.'; else if (stEl && r && r.skipped === 'no-materials') stEl.textContent = ' Saved. (Run \u201cExport / refresh Drive copies\u201d once to create the Library record Sheet, then it auto-updates.)'; });
    }
  }
  function reloadWorksheetFromDrive(rec, type) {
    const stEl = $('#wsReloadStatus'); if (stEl) stEl.textContent = ' Reading Drive\u2026';
    const req = rec.driveFolderId ? { action: 'getWorksheet', parentId: rec.driveFolderId, type: type } : { action: 'getWorksheet', project: rec.project || CURRENT_PROJECT, experiment: rec.name || 'Experiment', type: type };
    driveApi(req).then((res) => {
      if (!res || !res.ok || !res.worksheet) { if (stEl) stEl.textContent = ' No worksheet found in Drive.'; return; }
      rec.worksheets = rec.worksheets || {};
      const prev = rec.worksheets[type] || {};
      const ws = res.worksheet;
      // Rebuild the per-category qubit tables from the Drive "Qubit *" sheets. Fall back to
      // whatever was already on the record for any category Drive didn't return, so a reload
      // never silently drops entered concentrations.
      if (type === 'library') {
        const sheets = res.qubitSheets || [];
        const rebuilt = {};
        QUBIT_TABLES.forEach((qt) => {
          const wantName = sheetSafeName('Qubit ' + qt.title);
          const sh = sheets.filter((s) => s.title === wantName || (s.title || '').indexOf(sheetSafeName('Qubit ' + qt.title).slice(0, 20)) === 0)[0];
          let tables = null;
          if (sh && sh.rows && sh.rows.length > 1) { tables = qubitFromFlat(sh.rows.slice(1)); }   // drop header row
          rebuilt[qt.key] = tables || (prev.qubit && prev.qubit[qt.key]) || null;
        });
        ws.qubit = rebuilt;
      }
      rec.worksheets[type] = ws; ensureQubitShape(rec.worksheets[type]);
      if (type === 'library' && !ws.loading && prev.loading) ws.loading = prev.loading;
      if (type === 'batchday') { ws.pooling = ws.pooling || prev.pooling; ws.cite = ws.cite || prev.cite; ws.sortStains = ws.sortStains || prev.sortStains; ws.channels = ws.channels || prev.channels; }
      ws.sectionDone = ws.sectionDone || prev.sectionDone;
      Store.saveExperiment(rec);
      if (stEl) stEl.textContent = ' Loaded from Drive.'; renderWorksheet(type);
    }).catch((e) => { if (stEl) stEl.textContent = ' Reload failed: ' + e; });
  }

  // ===== TapeStation: drag-drop a run .zip, tag it with the experiment part,
  // edit lane names / dilutions / notes, store to Drive + on the record. =====
  const TS_ARMS = {
    'ASAP': { prefix: 'A', types: ['ATAC', 'ADT', 'HTO'] },
    "5' unsort": { prefix: 'U', types: ['GEX', 'TCR', 'BCR', 'ADT', 'HTO', 'P', 'S', 'TCR-c', 'BCR-c'] },
    "5' sort": { prefix: 'S', types: ['GEX', 'TCR', 'BCR', 'ADT', 'P', 'S', 'TCR-c', 'BCR-c'] },
    'cDNA': { prefix: 'C', types: ['cDNA'] },
    'Other': { prefix: '', types: ['GEX', 'ATAC', 'HTO', 'ADT', 'TCR', 'BCR', 'cDNA'] }
  };
  const TS_ARM_NAMES = Object.keys(TS_ARMS);
  // Trace images are large (a single PNG can be ~100k base64 chars). They must NOT
  // live on the experiment record (which syncs to a Sheet cell, ~50k limit), so we
  // keep them in a device-local store keyed by experiment/run/well.
  function tsImgKey(expId, run, well) { return (expId || '') + '|' + (run || '') + '|' + (well || ''); }
  function tsImgStoreGet() { try { return JSON.parse(localStorage.getItem('sc_ts_images') || '{}'); } catch (e) { return {}; } }
  function tsImgStoreSet(m) { try { localStorage.setItem('sc_ts_images', JSON.stringify(m)); return true; } catch (e) { return false; } }
  function tsSetImg(key, b64) { if (!key || !b64) return; const m = tsImgStoreGet(); m[key] = b64; tsImgStoreSet(m); }
  function tsGetImg(w) { if (w && w.imgKey) { const v = tsImgStoreGet()[w.imgKey]; if (v) return v; } return (w && w.img) || null; }
  // Prefer the Drive-served image (shared across devices); fall back to any local cache.
  function tsGetImgSrc(w) {
    if (w && w.imgFileId) return '/api/tsimage?fileId=' + encodeURIComponent(w.imgFileId);
    const im = tsGetImg(w);
    return im ? ('data:image/png;base64,' + im) : '';
  }
  // One-time migration: move any base64 images off existing records into the local
  // store, so the (now small) records sync cleanly again.
  function healExperimentBlobs() {
    try {
      (Store.allExperiments() || []).forEach((rec) => {
        let changed = false;
        (rec.tapestation || []).forEach((run) => (run.wells || []).forEach((w) => {
          if (w.img && w.img.length > 200) { const key = tsImgKey(rec.id, run.runName, w.well); tsSetImg(key, w.img); w.imgKey = key; delete w.img; changed = true; }
        }));
        if (changed) Store.saveExperiment(rec);   // re-sync the now-small record
      });
    } catch (e) { /* best-effort */ }
  }
  // Repair TapeStation wells whose library type got blanked (e.g. an ASAP ATAC trace
  // tagged on an older build where ATAC wasn't a valid ASAP type, so changing the arm
  // wiped it). Re-infer the type from the trace description when it's missing, so the
  // trace relinks to its library (concentration + size + thumbnail reappear in the
  // Library summary). Only fills blanks and only with a type valid for that arm; never
  // overwrites a type the user set.
  function healTapestationTags(rec) {
    if (!rec || !rec.tapestation) return;
    let changed = false;
    rec.tapestation.forEach((run) => (run.wells || []).forEach((w) => {
      if (w.arm && (!w.sampleType || String(w.sampleType).trim() === '')) {
        const g = tsGuessTags(w.description || w.name || '');
        const valid = (TS_ARMS[w.arm] && TS_ARMS[w.arm].types) || [];
        if (g.type && valid.indexOf(g.type) >= 0) {
          w.sampleType = g.type;
          if ((w.sampleNo == null || w.sampleNo === '') && g.no) w.sampleNo = g.no;
          w.name = tsLaneName(w); changed = true;
        }
      }
    }));
    if (changed) { try { Store.saveExperiment(rec); } catch (e) { /* */ } }
    return changed;
  }
  // Guess { arm, type, no } from a TapeStation sample description, e.g. "BCP-1 ASAP ATAC A9 1:5".
  function tsGuessTags(desc) {
    const d = (desc || '').toUpperCase();
    // sample number + its letter prefix from the lane/tube label (e.g. U1, A9, S3, C1)
    const lane = d.match(/\b([AUSC])(\d+)\b/);
    let arm = '';
    if (/ASAP/.test(d)) arm = 'ASAP';
    else if (/UNSORT/.test(d)) arm = "5' unsort";
    else if (/SORT/.test(d)) arm = "5' sort";
    else if (/CDNA/.test(d)) arm = 'cDNA';
    else if (lane) arm = { A: 'ASAP', U: "5' unsort", S: "5' sort", C: 'cDNA' }[lane[1]] || '';   // fall back to the label prefix
    let type = '';
    if (/ATAC/.test(d)) type = 'ATAC';
    else if (/HTO/.test(d)) type = 'HTO';
    else if (/ADT|CSP/.test(d)) type = 'ADT';
    else if (/GEX/.test(d)) type = 'GEX';
    else if (/\bTCR\b/.test(d)) type = 'TCR';
    else if (/\bBCR\b/.test(d)) type = 'BCR';
    else if (/CDNA/.test(d)) type = 'cDNA';
    // a trailing "-c" (or spelled-out cDNA) marks the intermediate TCR/BCR cDNA product
    if ((type === 'TCR' || type === 'BCR') && (/-C\b/.test(d) || /CDNA/.test(d))) type = type + '-c';
    // a trailing "-P" / "-S" on a lane tube is the pellet / supernatant 5' cDNA
    if (!type && lane) { if (/-P\b/.test(d)) type = 'P'; else if (/-S\b/.test(d)) type = 'S'; }
    // (generic "VDJ" with no TCR/BCR is left blank so the user picks)
    return { arm: arm, type: type, no: lane ? lane[2] : '' };
  }
  // Full lane label, e.g. "ASAP A9-ATAC".
  function tsLaneName(w) {
    const a = TS_ARMS[w.arm]; const prefix = a ? a.prefix : '';
    const lane = (w.sampleNo != null && w.sampleNo !== '') ? (prefix + w.sampleNo) : '';
    const rd = Number(w.round) || 1; const sfx = rd > 1 ? '-' + rd : '';
    const parts = [];
    if (w.arm) parts.push(w.arm);
    if (lane) parts.push(lane + (w.sampleType ? '-' + w.sampleType : '') + sfx);
    else if (w.sampleType) parts.push(w.sampleType + sfx);
    return parts.join(' ') || (w.description || w.well);
  }
  let TS_PENDING = null;   // { fileName, base64(zip), runName, part, notes, wells:[{well,description,name,conc,dilution,note,img}] }
  const TS_EDIT_OPEN = {}; // which saved TapeStation runs are expanded for editing
  function parseCsvText(text) {
    const rows = []; let i = 0, field = '', row = [], inQ = false;
    while (i < text.length) { const ch = text[i];
      if (inQ) { if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; } else field += ch; }
      else { if (ch === '"') inQ = true; else if (ch === ',') { row.push(field); field = ''; } else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(field); rows.push(row); row = []; field = ''; } else field += ch; }
      i++; }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter((r) => r.length && r.some((c) => c !== ''));
  }
  // Collect files from a drop, traversing folders (dragging the run folder itself
  // doesn't populate dataTransfer.files, so walk the directory entries).
  async function filesFromDataTransfer(dt) {
    const items = dt.items;
    if (items && items.length && items[0] && items[0].webkitGetAsEntry) {
      const roots = []; for (let i = 0; i < items.length; i++) { const e = items[i].webkitGetAsEntry && items[i].webkitGetAsEntry(); if (e) roots.push(e); }
      if (roots.length) {
        const out = [];
        const walk = async (entry) => {
          if (entry.isFile) { await new Promise((res) => entry.file((f) => { out.push(f); res(); }, res)); }
          else if (entry.isDirectory) { const rd = entry.createReader(); let batch; do { batch = await new Promise((res) => rd.readEntries(res, () => res([]))); for (const e of batch) await walk(e); } while (batch.length); }
        };
        for (const r of roots) await walk(r);
        if (out.length) return out;
      }
    }
    return Array.prototype.slice.call(dt.files || []);
  }
  function tsGuessMime(name) {
    const n = name.toLowerCase();
    if (n.endsWith('.pdf')) return 'application/pdf';
    if (n.endsWith('.png')) return 'image/png';
    if (n.endsWith('.csv')) return 'text/csv';
    if (n.endsWith('.zip')) return 'application/zip';
    if (n.endsWith('.xlsx')) return XLSX_MIME;
    return 'application/octet-stream';
  }
  function tsParseSampleTable(csvText) {
    const rows = parseCsvText(csvText);
    if (!rows.length) return [];
    const hdr = rows[0].map((h) => h.toLowerCase());
    const iWell = hdr.findIndex((h) => h === 'well'), iConc = hdr.findIndex((h) => h.indexOf('conc') === 0), iDesc = hdr.findIndex((h) => h.indexOf('sample description') === 0);
    const iSize = hdr.findIndex((h) => h.indexOf('average size') >= 0 || h.indexOf('size [bp]') === 0);
    const wells = [];
    rows.slice(1).forEach((r) => {
      const well = (r[iWell] || '').trim(); const desc = (r[iDesc] || '').trim();
      if (!well || /ladder/i.test(desc)) return;   // skip the ladder well
      wells.push({ well: well, description: desc, name: desc, conc: iConc >= 0 ? (r[iConc] || '').trim() : '', avgSize: iSize >= 0 ? (r[iSize] || '').trim() : '', dilution: '', note: '' });
    });
    return wells;
  }
  function bufToB64(buf) { let bin = ''; const u8 = new Uint8Array(buf); for (let k = 0; k < u8.length; k++) bin += String.fromCharCode(u8[k]); return btoa(bin); }
  // Per-peak table: each peak's Calibrated Conc is its region-weighted concentration,
  // so summing peaks in a bp range gives the concentration over that range.
  function tsParsePeaks(csvText) {
    const rows = parseCsvText(csvText); if (!rows.length) return {};
    const hdr = rows[0].map((h) => h.toLowerCase());
    const iWell = hdr.findIndex((h) => h === 'well');
    const iSize = hdr.findIndex((h) => h.indexOf('size') === 0);
    const iConc = hdr.findIndex((h) => h.indexOf('calibrated conc') === 0);
    const iObs = hdr.findIndex((h) => h.indexOf('observation') >= 0);
    const byWell = {};
    rows.slice(1).forEach((r) => {
      const well = (r[iWell] || '').trim(); if (!well) return;
      const size = parseFloat(r[iSize]); const conc = parseFloat(r[iConc]);
      const marker = /marker/i.test(iObs >= 0 ? (r[iObs] || '') : '');
      if (isNaN(size)) return;
      (byWell[well] = byWell[well] || []).push({ size: size, conc: isNaN(conc) ? 0 : conc, marker: marker });
    });
    return byWell;
  }
  function tsDilFactor(dil) {
    const s = String(dil || '').trim();
    const m = s.match(/1\s*[:/]\s*([\d.]+)/); if (m) return parseFloat(m[1]) || 1;
    const n = parseFloat(s); return (!isNaN(n) && n > 0) ? n : 1;
  }
  // Region concentration (sum of non-marker peaks in [min,max]) + conc-weighted avg bp.
  function tsRegion(peaks, minBp, maxBp) {
    const inR = (peaks || []).filter((p) => !p.marker && (minBp == null || p.size >= minBp) && (maxBp == null || p.size <= maxBp));
    const conc = inR.reduce((s, p) => s + p.conc, 0);
    const wsize = inR.reduce((s, p) => s + p.size * p.conc, 0);
    return { conc: conc, avgBp: conc > 0 ? Math.round(wsize / conc) : null, n: inR.length };
  }
  // Detect the ScreenTape assay/chip from TapeStation file names.
  const TS_CHIPS = ['TS D1000', 'TS D5000'];
  const TS_CHIP_REGION_DEFAULT = { 'TS D1000': [200, 1000], 'TS D5000': [200, 1000], '': [null, null] };
  function tsDetectChip(strs) {
    const s = (Array.isArray(strs) ? strs.join(' ') : String(strs || '')).toLowerCase();
    if (/d5000/.test(s)) return 'TS D5000';
    if (/d1000/.test(s)) return 'TS D1000';
    return '';
  }
  function tsChipRegion(rec, chip) {
    const c = (rec && rec.tsChipRegion && rec.tsChipRegion[chip]);
    if (c && c.length === 2) return [c[0] === '' ? null : c[0], c[1] === '' ? null : c[1]];
    return TS_CHIP_REGION_DEFAULT[chip] || [null, null];
  }

  function tsDefaultRunName(wells) {
    const date = new Date().toISOString().slice(0, 10);
    const types = []; (wells || []).forEach((w) => { const t = w.sampleType || w.arm; if (t && types.indexOf(t) < 0) types.push(t); });
    return (date + (types.length ? ' ' + types.slice(0, 5).join('-') : '')).trim();
  }
  async function handleTsZip(file) {
    if (!window.JSZip) { alert('Zip reader not loaded \u2014 reload the page and try again.'); return; }
    const buf = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(buf);
    let sampleCsv = null, peakCsv = null; const imgs = {};
    const names = Object.keys(zip.files);
    for (const n of names) { const base = n.split('/').pop();
      if (/sampletable\.csv$/i.test(base)) sampleCsv = await zip.files[n].async('string');
      else if (/compactpeaktable\.csv$/i.test(base)) peakCsv = await zip.files[n].async('string');
      else if (/\.png$/i.test(base)) { const m = base.match(/_([A-H]\d{1,2})_/); if (m) imgs[m[1]] = await zip.files[n].async('base64'); }
    }
    const wells = sampleCsv ? tsParseSampleTable(sampleCsv) : [];
    const peaks = peakCsv ? tsParsePeaks(peakCsv) : {};
    wells.forEach((w) => { w.img = imgs[w.well] || null; w.peaks = peaks[w.well] || []; const g = tsGuessTags(w.description); w.arm = g.arm; w.sampleType = g.type; w.sampleNo = g.no; w.name = tsLaneName(w); });
    const runName = tsDefaultRunName(wells) || file.name.replace(/\.zip$/i, '');
    // the whole zip is stored/uploaded as one file
    TS_PENDING = { fileName: file.name, files: [{ name: file.name, base64: bufToB64(buf), mime: 'application/zip' }], runName: runName, notes: '', chip: tsDetectChip(names.concat([file.name])), wells: wells };
    if (!wells.length) alert('Zip uploaded, but no sampleTable.csv was found \u2014 you can still save it (no per-lane summary).');
    renderTapestation();
  }

  // Loose files (any mix of sampleTable.csv, per-well .png traces, and .pdf summaries),
  // one or many. A single .zip is delegated to the zip reader.
  async function handleTsFiles(fileList) {
    const files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    if (files.length === 1 && /\.zip$/i.test(files[0].name)) return handleTsZip(files[0]);
    let sampleCsv = null, peakCsv = null; const imgs = {}; const stored = []; let runName = '';
    for (const f of files) {
      const buf = await f.arrayBuffer(); const u8 = new Uint8Array(buf); const b64 = bufToB64(buf);
      stored.push({ name: f.name, base64: b64, mime: f.type || tsGuessMime(f.name) });
      if (/sampletable\.csv$/i.test(f.name)) sampleCsv = new TextDecoder('latin1').decode(u8);
      else if (/compactpeaktable\.csv$/i.test(f.name)) peakCsv = new TextDecoder('latin1').decode(u8);
      else if (/\.png$/i.test(f.name)) { const m = f.name.match(/_([A-H]\d{1,2})_/); if (m) imgs[m[1]] = b64; }
      if (!runName) runName = f.name.replace(/\.(csv|png|pdf|xlsx?|zip)$/i, '').replace(/[ _]*(sampleTable|compactPeakTable|Electropherogram|[A-H]\d.*)$/i, '').trim();
    }
    const wells = sampleCsv ? tsParseSampleTable(sampleCsv) : [];
    const peaks = peakCsv ? tsParsePeaks(peakCsv) : {};
    wells.forEach((w) => { w.img = imgs[w.well] || null; w.peaks = peaks[w.well] || []; const g = tsGuessTags(w.description); w.arm = g.arm; w.sampleType = g.type; w.sampleNo = g.no; w.name = tsLaneName(w); });
    TS_PENDING = { fileName: files.length === 1 ? files[0].name : (files.length + ' files'), files: stored, runName: tsDefaultRunName(wells) || runName || 'TapeStation run', notes: '', chip: tsDetectChip(files.map((f) => f.name)), wells: wells };
    if (!wells.length) alert('Files added' + (Object.keys(imgs).length ? '' : ' \u2014 no sampleTable.csv found, so there\u2019s no per-lane summary') + '. You can still tag the part/notes and save (e.g. to archive a PDF).');
    renderTapestation();
  }
  function renderTapestation() {
    const host = $('#recTapestationContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Tapestation Output</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    healTapestationTags(rec);   // relink any traces whose type got blanked on an older build
    const runs = rec.tapestation || [];
    { let chipChanged = false; runs.forEach((r) => {
        if (r.qc_instrument == null && r.chip != null) { r.qc_instrument = r.chip; delete r.chip; chipChanged = true; }   // migrate old key
        const src = r.qc_instrument;
        if (src) { const b = /d5000/i.test(src) ? 'TS D5000' : (/d1000/i.test(src) ? 'TS D1000' : ''); if (b && b !== src) { r.qc_instrument = b; chipChanged = true; } }
        else { const d = tsDetectChip(r.runName); if (d) { r.qc_instrument = d; chipChanged = true; } }
      });
      if (rec.tsChipRegion) { ['D1000', 'D5000'].forEach((old) => { if (rec.tsChipRegion[old] && !rec.tsChipRegion['TS ' + old]) { rec.tsChipRegion['TS ' + old] = rec.tsChipRegion[old]; delete rec.tsChipRegion[old]; chipChanged = true; } }); }
      if (chipChanged) Store.saveExperiment(rec); }
    const armOpts2 = (sel) => TS_ARM_NAMES.map((a) => '<option' + (sel === a ? ' selected' : '') + '>' + esc(a) + '</option>').join('');
    const typeOpts2 = (arm, sel) => { const t = (TS_ARMS[arm] && TS_ARMS[arm].types) || []; return '<option value="">\u2014</option>' + t.map((x) => '<option value="' + escAttr(x) + '"' + (sel === x ? ' selected' : '') + '>' + esc(typeLabel(x)) + '</option>').join(''); };
    const runList = runs.length
      ? '<h3>Saved runs (' + runs.length + ')</h3><table class="cost-table"><thead><tr><th>Run</th><th>Date</th><th>Sections</th><th class="num">Lanes</th><th>Notes</th><th>QC instrument</th><th></th><th></th></tr></thead><tbody>'
        + runs.map((r, i) => { const secs = []; (r.wells || []).forEach((w) => { if (w.arm && secs.indexOf(w.arm) < 0) secs.push(w.arm); });
          const chipSel = '<select class="ts-chip" data-i="' + i + '"><option value="">\u2014</option>' + TS_CHIPS.map((c) => '<option' + (r.qc_instrument === c ? ' selected' : '') + '>' + esc(c) + '</option>').join('') + '</select>';
          let row = '<tr><td>' + esc(r.runName || '') + '</td><td class="who">' + esc(r.savedAt || '') + '</td><td>' + esc(secs.join(', ') || r.part || '') + '</td><td class="num">' + (r.wells || []).length + '</td><td class="who">' + esc(r.notes || '') + '</td><td>' + chipSel + '</td>'
            + '<td><button class="btn tiny" data-ts-edit="' + i + '">' + (TS_EDIT_OPEN[i] ? 'close' : 'edit') + '</button></td><td><button class="btn tiny" data-ts-del="' + i + '">\u2715</button></td></tr>';
          if (TS_EDIT_OPEN[i]) {
            row += '<tr><td colspan="8"><div class="lib-att"><table class="cost-table"><thead><tr><th>Well</th><th>Section</th><th>Type</th><th>Sample #</th><th>Round</th><th>Full ID</th><th class="num">Conc</th><th>Trace</th><th></th></tr></thead><tbody>'
              + (r.wells || []).map((w, wi) => '<tr><td class="num">' + esc(w.well) + '</td>'
                  + '<td><select class="tse-arm" data-run="' + i + '" data-w="' + wi + '">' + armOpts2(w.arm) + '</select></td>'
                  + '<td><select class="tse-type" data-run="' + i + '" data-w="' + wi + '">' + typeOpts2(w.arm, w.sampleType) + '</select></td>'
                  + '<td><input class="tse-no" data-run="' + i + '" data-w="' + wi + '" value="' + escAttr(w.sampleNo || '') + '" style="width:50px"></td>'
                  + '<td><input class="tse-round" data-run="' + i + '" data-w="' + wi + '" type="number" min="1" value="' + escAttr(w.round || 1) + '" style="width:48px"></td>'
                  + '<td class="who">' + esc(tsLaneName(w)) + '</td>'
                  + '<td class="num">' + esc(w.conc || '') + '</td>'
                  + '<td>' + (tsGetImgSrc(w) ? '<img src="' + tsGetImgSrc(w) + '" class="ts-zoom lib-thumb" data-caption="' + escAttr(tsLaneName(w)) + '">' : '\u2014') + '</td>'
                  + '<td><button class="btn tiny" data-tse-del="' + i + '|' + wi + '">\u2715</button></td></tr>').join('')
              + '</tbody></table><p class="who small">Edit section/type/sample #/round to re-tag a trace, or \u2715 to delete a single trace. Changes save immediately.</p></div></td></tr>';
          }
          return row; }).join('')
        + '</tbody></table>'
      : '<p class="muted">No TapeStation runs saved yet.</p>';

    let editUI = '';
    if (TS_PENDING) {
      const armOptions = (sel) => TS_ARM_NAMES.map((a) => '<option' + (sel === a ? ' selected' : '') + '>' + esc(a) + '</option>').join('');
      const typeOptions = (arm, sel) => { const t = (TS_ARMS[arm] && TS_ARMS[arm].types) || []; return '<option value="">\u2014</option>' + t.map((x) => '<option value="' + escAttr(x) + '"' + (sel === x ? ' selected' : '') + '>' + esc(typeLabel(x)) + '</option>').join(''); };
      const noOptions = (sel) => { let o = '<option value="">\u2014</option>'; for (let k = 1; k <= 24; k++) o += '<option' + (String(sel) === String(k) ? ' selected' : '') + '>' + k + '</option>'; return o; };
      const rows = TS_PENDING.wells.map((w, i) => '<tr><td class="num">' + esc(w.well) + '</td>'
        + '<td class="who">' + esc(w.description || '') + '</td>'
        + '<td><select class="ts-arm" data-i="' + i + '">' + armOptions(w.arm) + '</select></td>'
        + '<td><select class="ts-type" data-i="' + i + '">' + typeOptions(w.arm, w.sampleType) + '</select></td>'
        + '<td><select class="ts-no" data-i="' + i + '">' + noOptions(w.sampleNo) + '</select></td>'
        + '<td><input class="ts-round" data-i="' + i + '" type="number" min="1" value="' + escAttr(w.round || 1) + '" style="width:52px" title="Prep round (1 = first prep, 2 = re-prep)"></td>'
        + '<td class="who">' + esc(tsLaneName(w)) + '</td>'
        + '<td class="num">' + esc(w.conc) + '</td>'
        + '<td><input class="ts-dil" data-i="' + i + '" value="' + escAttr(w.dilution) + '" placeholder="e.g. 1:5" style="width:70px"></td>'
        + '<td><input class="ts-note" data-i="' + i + '" value="' + escAttr(w.note) + '" placeholder="notes" style="width:130px"></td>'
        + '<td>' + (w.img ? '<img src="data:image/png;base64,' + w.img + '" style="height:38px;border:1px solid #e4e9ef;border-radius:4px">' : '') + '</td></tr>').join('');
      editUI = '<h3>This run <span class="who">' + esc(TS_PENDING.fileName) + '</span></h3>'
        + '<div class="row-actions" style="margin:6px 0;flex-wrap:wrap"><label>Upload name <input id="tsRunName" style="width:340px" value="' + escAttr(TS_PENDING.runName || '') + '" placeholder="date \u00b7 libraries \u00b7 initials"></label> <label>Run notes <input id="tsNotes" style="width:260px" value="' + escAttr(TS_PENDING.notes) + '"></label></div>'
        + '<p class="who small">The upload name becomes the Drive folder \u2014 give each upload a unique name (e.g. <em>2026-09-03 ASAP ATAC-ADT-HTO RM</em>) so runs with the same file name don\u2019t overwrite each other.</p>'
        + '<p class="step-hint">Tag each lane: <strong>experimental section</strong> \u2192 <strong>sample type</strong> \u2192 <strong>sample #</strong> (auto-filled from the descriptions where possible). The full ID (e.g. \u201cASAP A9-ATAC\u201d) is built from those. Enter the dilution used and any notes.</p>'
        + '<div style="overflow:auto"><table class="cost-table"><thead><tr><th>Well</th><th>Original name (from file)</th><th>Section</th><th>Type</th><th>Sample #</th><th title="Prep round (1 = first prep, 2 = re-prep)">Round</th><th>Full ID</th><th class="num">Conc [pg/\u00b5l]</th><th>Dilution</th><th>Notes</th><th>Trace</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
        + '<div class="row-actions" style="margin-top:12px"><button class="btn primary" id="tsSave">Save run + upload to Drive</button> <button class="btn ghost" id="tsCancel">Cancel</button></div>'
        + '<div id="tsStatus" class="muted" style="margin-top:8px"></div>';
    }

    rec.tsChipRegion = rec.tsChipRegion || {};
    const regUI = '<h3 style="margin-top:22px">Library-record region (bp) by QC instrument</h3>'
      + '<p class="step-hint">The Library record reports the TapeStation concentration &amp; average bp size over this bp window (summed from the trace peaks), and the window depends on the run\u2019s QC instrument. Set the run\u2019s QC instrument in the table above (auto-detected from file names for new uploads), then set each instrument\u2019s window here. The record also adds fixed 100\u20131000 (TS D1000) and 100\u20135000 (TS D5000) columns automatically.</p>'
      + '<label class="who" style="display:block;margin:2px 0 8px">i5 index sequence workflow (10X dual-index kits): <select id="tsWf"><option value="A"' + (rec.i5Workflow !== 'B' ? ' selected' : '') + '>Workflow A \u2014 forward strand (MiSeq, HiSeq, NovaSeq 6000 v1.0)</option><option value="B"' + (rec.i5Workflow === 'B' ? ' selected' : '') + '>Workflow B \u2014 reverse complement (NextSeq, NovaSeq X / 6000 v1.5, MiniSeq)</option></select></label>'
      + '<table class="cost-table"><thead><tr><th>QC instrument</th><th>From (bp)</th><th>To (bp)</th></tr></thead><tbody>'
      + TS_CHIPS.filter((c) => c !== 'Genomic').map((c) => { const r = tsChipRegion(rec, c); return '<tr><td><strong>' + esc(c) + '</strong></td><td><input class="ts-reg" data-chip="' + escAttr(c) + '" data-b="0" value="' + escAttr(r[0] == null ? '' : r[0]) + '" style="width:70px" placeholder="min"></td><td><input class="ts-reg" data-chip="' + escAttr(c) + '" data-b="1" value="' + escAttr(r[1] == null ? '' : r[1]) + '" style="width:70px" placeholder="max"></td></tr>'; }).join('')
      + '</tbody></table>';
    host.innerHTML = '<h2>Tapestation Output <span class="who">' + esc(rec.name || '') + '</span></h2>'
      + '<p class="step-hint">Drag a TapeStation run <strong>.zip</strong>, or its <strong>loose files</strong> (sampleTable.csv, the .png traces, and/or the .pdf summary) \u2014 one or many at once. It reads the concentration summary + traces where present, and stores everything (plus a durable <strong>lane-tags sheet</strong>) in the experiment\u2019s <strong>data \u203a tapestation</strong> folder.</p>'
      + '<div class="row-actions" style="margin:0 0 10px"><button class="btn ghost" id="tsReload">Reload tags from Drive</button><button class="btn ghost" id="tsBackfill">Backfill trace images to Drive</button><span id="tsReloadStatus" class="muted"></span></div>'
      + '<div id="tsDrop" class="cc-drop">Drop a .zip, or the run\u2019s .csv / .png / .pdf files here (multiple ok), or click to browse<input type="file" id="tsFile" accept=".zip,.csv,.png,.pdf,.xlsx" multiple hidden></div>'
      + editUI + '<div style="margin-top:20px"></div>' + runList + (runs.length ? regUI : '');

    const drop = $('#tsDrop'), fileInput = $('#tsFile');
    const onFiles = (fl) => { if (fl && fl.length) handleTsFiles(fl).catch((e) => alert('Could not read those files: ' + e)); };
    if (drop) {
      drop.addEventListener('click', () => fileInput && fileInput.click());
      drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag'); });
      drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
      drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('drag'); filesFromDataTransfer(e.dataTransfer).then((fs) => onFiles(fs)); });
    }
    if (fileInput) fileInput.addEventListener('change', () => onFiles(fileInput.files));
    const notesInp = $('#tsNotes'); if (notesInp) notesInp.addEventListener('input', () => { TS_PENDING.notes = notesInp.value; });
    const runNameInp = $('#tsRunName'); if (runNameInp) runNameInp.addEventListener('input', () => { TS_PENDING.runName = runNameInp.value; });
    host.querySelectorAll('.ts-arm').forEach((el) => el.addEventListener('change', () => { const w = TS_PENDING.wells[+el.dataset.i]; w.arm = el.value; const types = (TS_ARMS[w.arm] && TS_ARMS[w.arm].types) || []; if (types.indexOf(w.sampleType) < 0) w.sampleType = ''; renderTapestation(); }));
    host.querySelectorAll('.ts-type').forEach((el) => el.addEventListener('change', () => { const w = TS_PENDING.wells[+el.dataset.i]; w.sampleType = el.value; el.closest('tr').querySelector('.who').textContent = tsLaneName(w); }));
    host.querySelectorAll('.ts-no').forEach((el) => el.addEventListener('change', () => { const w = TS_PENDING.wells[+el.dataset.i]; w.sampleNo = el.value; el.closest('tr').querySelector('.who').textContent = tsLaneName(w); }));
    host.querySelectorAll('.ts-round').forEach((el) => el.addEventListener('input', () => { const w = TS_PENDING.wells[+el.dataset.i]; w.round = Number(el.value) || 1; w.name = tsLaneName(w); }));
    host.querySelectorAll('.ts-dil').forEach((el) => el.addEventListener('input', () => { TS_PENDING.wells[+el.dataset.i].dilution = el.value; }));
    host.querySelectorAll('.ts-note').forEach((el) => el.addEventListener('input', () => { TS_PENDING.wells[+el.dataset.i].note = el.value; }));
    const cancel = $('#tsCancel'); if (cancel) cancel.addEventListener('click', () => { TS_PENDING = null; renderTapestation(); });
    const saveBtn = $('#tsSave'); if (saveBtn) saveBtn.addEventListener('click', () => saveTapestation(rec));
    const reloadBtn = $('#tsReload'); if (reloadBtn) reloadBtn.addEventListener('click', () => reloadTapestationFromDrive(rec));
    const backfillBtn = $('#tsBackfill'); if (backfillBtn) backfillBtn.addEventListener('click', () => backfillTapestationImages(rec));
    host.querySelectorAll('button[data-ts-del]').forEach((b) => b.addEventListener('click', () => {
      const i = +b.dataset.tsDel; if (rec.tapestation && !isNaN(i) && confirm('Delete this entire TapeStation run and its lanes from the record?')) { rec.tapestation.splice(i, 1); delete TS_EDIT_OPEN[i]; Store.saveExperiment(rec); renderTapestation(); }
    }));
    host.querySelectorAll('button[data-ts-edit]').forEach((b) => b.addEventListener('click', () => { const i = +b.dataset.tsEdit; TS_EDIT_OPEN[i] = !TS_EDIT_OPEN[i]; renderTapestation(); }));
    host.querySelectorAll('.ts-chip').forEach((el) => el.addEventListener('change', () => { rec.tapestation[+el.dataset.i].qc_instrument = el.value; Store.saveExperiment(rec); syncLibraryRecordDrive(rec); }));
    host.querySelectorAll('.ts-reg').forEach((el) => el.addEventListener('change', () => { const chip = el.dataset.chip; rec.tsChipRegion = rec.tsChipRegion || {}; const cur = (rec.tsChipRegion[chip] || tsChipRegion(rec, chip).slice()); const t = el.value.trim(); cur[+el.dataset.b] = (t === '' ? null : (parseFloat(t) || null)); rec.tsChipRegion[chip] = cur; Store.saveExperiment(rec); syncLibraryRecordDrive(rec); }));
    const wfSel = $('#tsWf'); if (wfSel) wfSel.addEventListener('change', () => { rec.i5Workflow = wfSel.value; Store.saveExperiment(rec); syncLibraryRecordDrive(rec); });
    host.querySelectorAll('.tse-arm').forEach((el) => el.addEventListener('change', () => { const w = rec.tapestation[+el.dataset.run].wells[+el.dataset.w]; w.arm = el.value; const types = (TS_ARMS[w.arm] && TS_ARMS[w.arm].types) || []; if (types.indexOf(w.sampleType) < 0) w.sampleType = ''; w.name = tsLaneName(w); Store.saveExperiment(rec); syncLibraryRecordDrive(rec); renderTapestation(); }));
    host.querySelectorAll('.tse-type').forEach((el) => el.addEventListener('change', () => { const w = rec.tapestation[+el.dataset.run].wells[+el.dataset.w]; w.sampleType = el.value; w.name = tsLaneName(w); Store.saveExperiment(rec); syncLibraryRecordDrive(rec); renderTapestation(); }));
    host.querySelectorAll('.tse-no').forEach((el) => el.addEventListener('change', () => { const w = rec.tapestation[+el.dataset.run].wells[+el.dataset.w]; w.sampleNo = el.value; w.name = tsLaneName(w); Store.saveExperiment(rec); syncLibraryRecordDrive(rec); renderTapestation(); }));
    host.querySelectorAll('.tse-round').forEach((el) => el.addEventListener('change', () => { const w = rec.tapestation[+el.dataset.run].wells[+el.dataset.w]; w.round = Number(el.value) || 1; w.name = tsLaneName(w); Store.saveExperiment(rec); syncLibraryRecordDrive(rec); renderTapestation(); }));
    host.querySelectorAll('button[data-tse-del]').forEach((b) => b.addEventListener('click', () => { const p = b.dataset.tseDel.split('|'); const ri = +p[0], wi = +p[1]; if (confirm('Delete this trace from the record?')) { rec.tapestation[ri].wells.splice(wi, 1); Store.saveExperiment(rec); renderTapestation(); } }));
    host.querySelectorAll('.ts-zoom').forEach((img) => img.addEventListener('click', () => openImageLightbox(img.src, img.getAttribute('data-caption') || '')));
  }
  // Rebuild rec.tapestation from the durable lane-tags sheets in Drive - so tags +
  // notes survive any record reset / site update (Drive is the source of truth).
  // Backfill Drive-served trace images: for lanes missing an imgFileId, grab the id
  // from a loose PNG already in Drive, or upload the locally-cached PNG. Run this on
  // a device that can see the traces so they become visible everywhere.
  function backfillTapestationImages(rec) {
    const stEl = $('#tsReloadStatus'); if (stEl) stEl.textContent = ' Backfilling\u2026';
    const runs = rec.tapestation || [];
    if (!runs.length) { if (stEl) stEl.textContent = ' No TapeStation runs.'; return; }
    const req = rec.driveFolderId
      ? { action: 'getTapestation', parentId: rec.driveFolderId }
      : { action: 'getTapestation', project: rec.project || CURRENT_PROJECT, experiment: rec.name || 'Experiment' };
    driveApi(req).then(async (res) => {
      const driveByRun = {};
      ((res && res.runs) || []).forEach((r) => { const m = {}; (r.wells || []).forEach((w) => { if (w.imgFileId) m[w.well] = w.imgFileId; }); driveByRun[r.runName] = m; });
      let fromDrive = 0, fromCache = 0, skipped = 0;
      for (const run of runs) {
        const dm = driveByRun[run.runName] || {};
        const needUpload = [];
        (run.wells || []).forEach((w) => {
          if (w.imgFileId) return;
          if (dm[w.well]) { w.imgFileId = dm[w.well]; fromDrive += 1; return; }
          const cached = tsGetImg(w);
          if (cached) needUpload.push({ w: w, b64: cached }); else skipped += 1;
        });
        if (needUpload.length) {
          const folder = run.folder || sanitizeName(run.runName);
          const preq = rec.driveFolderId
            ? { action: 'ensurePath', parentId: rec.driveFolderId, subPath: ['data', 'tapestation', folder] }
            : { action: 'ensurePath', project: rec.project || CURRENT_PROJECT, experiment: rec.name || 'Experiment', subPath: ['data', 'tapestation', folder] };
          let path; try { path = await driveApi(preq); } catch (e) { path = null; }
          if (path && path.subId) {
            for (const item of needUpload) {
              if (stEl) stEl.textContent = ' Uploading ' + run.runName + ' ' + item.w.well + '\u2026';
              try { const up = await driveApi({ action: 'upload', name: 'trace_' + item.w.well + '.png', folderId: path.subId, base64: item.b64, sourceMime: 'image/png' }); if (up && up.id) { item.w.imgFileId = up.id; fromCache += 1; } else skipped += 1; }
              catch (e) { skipped += 1; }
            }
          } else { skipped += needUpload.length; }
        }
      }
      Store.saveExperiment(rec);
      if (stEl) stEl.textContent = ' Backfilled: ' + fromDrive + ' from Drive, ' + fromCache + ' uploaded'
        + (skipped ? ', ' + skipped + ' still missing (only inside a zip \u2014 re-save that run on the device that has it)' : '') + '.';
      renderTapestation();
    }).catch((e) => { if (stEl) stEl.textContent = ' Backfill failed: ' + e; });
  }
  function reloadTapestationFromDrive(rec) {
    const stEl = $('#tsReloadStatus'); if (stEl) stEl.textContent = ' Reading Drive\u2026';
    const req = rec.driveFolderId
      ? { action: 'getTapestation', parentId: rec.driveFolderId }
      : { action: 'getTapestation', project: rec.project || CURRENT_PROJECT, experiment: rec.name || 'Experiment' };
    driveApi(req)
      .then((res) => {
        if (!res || !res.ok) throw new Error('no response');
        const runs = res.runs || [];
        if (!runs.length) { if (stEl) stEl.textContent = ' No lane-tags sheets found in Drive for this experiment.'; return; }
        const prevChip = {}; (rec.tapestation || []).forEach((r) => { if (r.qc_instrument) prevChip[r.runName] = r.qc_instrument; });
        rec.tapestation = runs.map((r) => ({ runName: r.runName, notes: r.notes || '', savedAt: r.savedAt || '', folder: r.folder, qc_instrument: r.qc_instrument || prevChip[r.runName] || '',
          wells: (r.wells || []).map((w) => ({ well: w.well, arm: w.arm || '', sampleType: w.sampleType || '', sampleNo: w.sampleNo || '', round: w.round || 1, name: w.name || tsLaneName(w), description: w.description || '', conc: w.conc || '', dilution: w.dilution || '', note: w.note || '', peaks: w.peaks || [], imgFileId: w.imgFileId || '', imgKey: tsImgKey(rec.id, r.runName, w.well) })) }));
        Store.saveExperiment(rec);
        if (stEl) stEl.textContent = ' Loaded ' + runs.length + ' run(s) from Drive.';
        renderTapestation();
      })
      .catch((e) => { if (stEl) stEl.textContent = ' Reload failed: ' + e; });
  }
  function saveTapestation(rec) {
    if (!TS_PENDING) return;
    const stEl = $('#tsStatus');
    const files = TS_PENDING.files || [];
    if (!files.length) { stEl.textContent = 'Nothing to upload.'; return; }
    const runFolder = sanitizeName(TS_PENDING.runName).slice(0, 80) || 'TapeStation run';
    const clash = (rec.tapestation || []).some((r) => (r.folder || sanitizeName(r.runName)) === runFolder);
    if (clash && !confirm('An upload named \u201c' + runFolder + '\u201d already exists for this experiment \u2014 saving will OVERWRITE its traces and tags in Drive. Give this upload a different name (date \u00b7 libraries \u00b7 initials) to keep both. Continue anyway?')) return;
    if (!confirm('Save ' + files.length + ' file(s) to the experiment\u2019s data/tapestation/\u201c' + runFolder + '\u201d folder? Files with the same name there will be overwritten. The lane tags + traces are stored on the experiment for the Review tab.')) return;
    stEl.textContent = 'Uploading to Drive\u2026';
    const req = rec.driveFolderId
      ? { action: 'ensurePath', parentId: rec.driveFolderId, subPath: ['data', 'tapestation', runFolder] }
      : { action: 'ensurePath', project: rec.project || CURRENT_PROJECT, experiment: rec.name || 'Experiment', subPath: ['data', 'tapestation', runFolder] };
    driveApi(req)
      .then(async (path) => {
        if (path && path.experimentId && rec.driveFolderId !== path.experimentId) { rec.driveFolderId = path.experimentId; }
        if (!path || !path.subId) throw new Error('could not reach the experiment\u2019s data/tapestation folder');
        let n = 0;
        for (const f of files) { n += 1; stEl.textContent = 'Uploading ' + n + '/' + files.length + '\u2026';
          await driveApi({ action: 'upload', name: f.name, folderId: path.subId, base64: f.base64, sourceMime: f.mime }); }
        // Upload each trace PNG individually so it's Drive-served (visible on every device),
        // and capture its file id per well.
        const imgFileByWell = {};
        for (const w of TS_PENDING.wells) { if (w.img) { stEl.textContent = 'Saving trace ' + w.well + '\u2026';
          const up = await driveApi({ action: 'upload', name: 'trace_' + w.well + '.png', folderId: path.subId, base64: w.img, sourceMime: 'image/png' });
          if (up && up.id) imgFileByWell[w.well] = up.id; } }
        TS_PENDING._imgFileByWell = imgFileByWell;
        // Durable lane-tags Google Sheet (source of truth for tags + notes, survives any record reset)
        stEl.textContent = 'Saving lane tags\u2026';
        const tagRows = [['Well', 'Original name', 'Section', 'Type', 'Sample #', 'Round', 'Full ID', 'Dilution', 'Conc [pg/µl]', 'Notes', 'Peaks (JSON)']];
        TS_PENDING.wells.forEach((w) => tagRows.push([w.well, w.description || '', w.arm || '', w.sampleType || '', w.sampleNo || '', w.round || 1, tsLaneName(w), w.dilution || '', w.conc || '', w.note || '', JSON.stringify(w.peaks || [])]));
        const tagWb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(tagWb, XLSX.utils.aoa_to_sheet([['Run', TS_PENDING.runName], ['Run notes', TS_PENDING.notes || ''], ['Saved', new Date().toISOString().slice(0, 16).replace('T', ' ')]]), 'Run info');
        XLSX.utils.book_append_sheet(tagWb, XLSX.utils.aoa_to_sheet(tagRows), 'Lane tags');
        await driveApi({ action: 'upload', name: runFolder + ' - lane tags', folderId: path.subId, base64: XLSX.write(tagWb, { type: 'base64', bookType: 'xlsx' }), sourceMime: XLSX_MIME, targetMime: GSHEET_MIME });
      })
      .then(() => {
        rec.tapestation = rec.tapestation || [];
        rec.tapestation.push({ runName: TS_PENDING.runName, notes: TS_PENDING.notes || '', folder: runFolder, fileCount: files.length, savedAt: new Date().toISOString().slice(0, 10), qc_instrument: TS_PENDING.chip || '',
          wells: TS_PENDING.wells.map((w) => { let imgKey = ''; if (w.img) { imgKey = tsImgKey(rec.id, TS_PENDING.runName, w.well); tsSetImg(imgKey, w.img); }
            return { well: w.well, arm: w.arm || '', sampleType: w.sampleType || '', sampleNo: w.sampleNo || '', round: w.round || 1, name: tsLaneName(w), description: w.description, conc: w.conc, avgSize: w.avgSize || '', dilution: w.dilution, note: w.note, imgKey: imgKey, imgFileId: (TS_PENDING._imgFileByWell && TS_PENDING._imgFileByWell[w.well]) || '', peaks: w.peaks || [] }; }) });
        Store.saveExperiment(rec);
        syncLibraryRecordDrive(rec);
        TS_PENDING = null; renderTapestation();
      })
      .catch((e) => { stEl.textContent = 'Save failed: ' + e; });
  }

  // ---- Cellaca counts: drag-drop a WellLevel .xlsx, map wells -> sample IDs,
  // store the file in the project's Data/cellaca counts folder, and keep the
  // per-sample live / viability / total counts on the experiment record.
  let CELLACA_PENDING = null;   // { fileName, base64, byWell: {A1:{live,viability,total,...}} }
  function parseCellacaWorkbook(wb) {
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });
    const byWell = {}; const order = [];
    rows.slice(1).forEach((r) => {
      const well = String((r[0] != null ? r[0] : '')).trim();
      const calc = String((r[1] != null ? r[1] : '')).trim().toLowerCase();
      if (!well) return;
      if (!byWell[well]) { byWell[well] = {}; order.push(well); }
      const conc = Number(r[7]); const via = Number(r[8]); const cnt = Number(r[4]);
      if (calc === 'live') { if (!isNaN(conc)) byWell[well].live = conc; if (!isNaN(cnt)) byWell[well].liveCount = cnt; if (!isNaN(via)) byWell[well].viability = via; }
      else if (calc === 'total') { if (!isNaN(conc)) byWell[well].total = conc; if (!isNaN(cnt)) byWell[well].totalCount = cnt; }
      else if (byWell[well].viability == null && !isNaN(via)) byWell[well].viability = via;
    });
    return { byWell: byWell, order: order };
  }
  // Map between canonical sample # (pool-grouped order, same as the labels /
  // Cell count) and sampleId, so Cellaca wells can be entered by sample number.
  // Count purposes: thawing is keyed by sample #; pooled counts are keyed by a tube
  // label matching the printed convention (asap1..asapN before super-pooling, asap-sp
  // for the loaded super-pool; likewise unsort / sort).
  const CC_PURPOSES = [
    { name: 'Thawing count', mode: 'sample' },
    { name: 'ASAP super-pooling', mode: 'tube', prefix: 'asap' },
    { name: 'ASAP pre-load', mode: 'tube', fixed: 'asap-sp' },
    { name: "5' unsort super-pooling", mode: 'tube', prefix: 'unsort' },
    { name: "5' unsort pre-load", mode: 'tube', fixed: 'unsort-sp' },
    { name: 'Pre-sort', mode: 'tube', prefix: 'sort' },
    { name: 'Sort pre-load', mode: 'tube', fixed: 'sort-sp' }
  ];
  function ccPurposeCfg(name) { return CC_PURPOSES.filter((p) => p.name === name)[0] || { name: name, mode: 'tube' }; }
  function ccPurposeMode(name) { return ccPurposeCfg(name).mode; }
  // Standard tube labels for a pooled count, in well order.
  function ccAutoLabels(purposeName, nWells) {
    const cfg = ccPurposeCfg(purposeName);
    if (cfg.fixed) { const out = {}; return { first: cfg.fixed }; }   // single super-pool tube
    if (cfg.prefix) { const nPools = (function () { try { const c = computePooling(); return (c && c.poolRes && c.poolRes.nPools) || nWells; } catch (e) { return nWells; } })(); const arr = []; for (let i = 0; i < Math.max(nWells, nPools); i++) arr.push(cfg.prefix + (i + 1)); return { seq: arr }; }
    return { seq: [] };
  }
  function sampleNoMap() {
    const calc = computePooling();
    const byId = {}, byNo = {}; let n = 0;
    if (calc && calc.poolRes && calc.poolRes.pools) {
      calc.poolRes.pools.forEach((pool) => pool.forEach((s) => { n += 1; byId[s.sampleId] = n; }));
    }
    // explicit per-sample overrides (set on Modify experiment) win over pool order
    Object.keys(byId).forEach((sid) => { const ov = SAMPLE_NO_OVERRIDE[sid]; if (ov != null && ov !== '' && !isNaN(Number(ov))) byId[sid] = Number(ov); });
    let max = n; Object.keys(byId).forEach((sid) => { byNo[byId[sid]] = sid; if (byId[sid] > max) max = byId[sid]; });
    return { byId: byId, byNo: byNo, max: max };
  }
  function renderCellaca() {
    const host = $('#recCellacaContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Cellaca counts</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    const list = (rec.cellacaCountsList || []).slice();
    const _ccMap = (function () { try { return sampleNoMap(); } catch (e) { return { byId: {}, byNo: {} }; } })();
    const _ccNoMap = _ccMap.byId;
    const storedRows = list.map((c, i) => {
      const _dn = (c.sampleId && _ccNoMap[c.sampleId] != null) ? _ccNoMap[c.sampleId] : (c.sampleNo != null && c.sampleNo !== '' ? c.sampleNo : '');
      const orphan = !c.tubeLabel && c.sampleId && _ccNoMap[c.sampleId] == null;   // its sample was removed/renamed
      let idCell;
      if (c.tubeLabel) idCell = esc(c.tubeLabel);
      else idCell = '<input class="cc-fix-no" data-i="' + i + '" type="number" min="1" value="' + escAttr(_dn) + '" style="width:56px" title="Sample # \u2014 edit to re-link this count"> '
        + esc(c.sampleId || '') + (orphan ? ' <span class="ph-tag" title="This count\u2019s sample was removed/renamed \u2014 re-number it or delete it">\u26a0 orphaned</span>' : '');
      return '<tr' + (orphan ? ' style="background:#fff6f6"' : '') + '><td>' + idCell + '</td>'
        + '<td class="who">' + esc(c.well || '') + '</td><td>' + esc(c.purpose || '') + '</td><td>' + esc(c.thawer || '') + '</td>'
        + '<td class="num">' + (c.live != null ? Number(c.live).toLocaleString() : '\u2014') + '</td>'
        + '<td class="num">' + (c.viability != null ? c.viability + '%' : '\u2014') + '</td>'
        + '<td class="num">' + (c.total != null ? Number(c.total).toLocaleString() : '\u2014') + '</td>'
        + '<td><input class="cc-note" data-i="' + i + '" value="' + escAttr(c.notes || '') + '" placeholder="notes" style="width:170px"></td>'
        + '<td><button class="btn tiny" data-cc-del="' + i + '">\u2715</button></td></tr>'; }).join('');
    const storedTable = list.length
      ? '<h3>Stored counts (' + list.length + ' rows)</h3><p class="who small">Edit a Sample # to re-link a count to the current sample with that number (fixes counts left over from a removed/renamed sample). Orphaned rows are flagged.</p><table class="cost-table"><thead><tr><th>Sample / tube</th><th>Well</th><th>Count for</th><th>Thawer</th><th class="num">Live (cells/mL)</th><th class="num">Viability</th><th class="num">Total (cells/mL)</th><th>Notes</th><th></th></tr></thead><tbody>' + storedRows + '</tbody></table>'
      : '<p class="muted">No counts stored yet for this experiment.</p>';

    let mapUI = '';
    if (CELLACA_PENDING) {
      const nmap = sampleNoMap();
      const mode = ccPurposeMode(CELLACA_PENDING.purpose);
      const wells = CELLACA_PENDING.order;
      const grid = wells.map((w) => {
        const c = CELLACA_PENDING.byWell[w];
        const cur = (CELLACA_PENDING.assign && CELLACA_PENDING.assign[w]) || '';
        const metrics = (c.live != null ? (Math.round(c.live / 1000) / 1000) + 'M/mL' : '\u2014') + ' \u00b7 ' + (c.viability != null ? c.viability + '%' : '\u2014');
        const input = mode === 'sample'
          ? '<input type="number" min="1" class="cc-sample" data-well="' + escAttr(w) + '" placeholder="sample #" value="' + esc(cur) + '">'
          : '<input type="text" class="cc-tube" data-well="' + escAttr(w) + '" placeholder="tube label" value="' + escAttr(cur) + '">';
        const preview = (mode === 'sample' && cur && nmap.byNo[cur]) ? esc(nmap.byNo[cur]) + ' \u00b7 ' : '';
        return '<div class="cc-well"><div class="cc-wname">' + esc(w) + '</div>' + input + '<div class="cc-metrics">' + preview + metrics + '</div></div>';
      }).join('');
      const purposeOpts = CC_PURPOSES.map((p) => '<option value="' + escAttr(p.name) + '"' + (CELLACA_PENDING.purpose === p.name ? ' selected' : '') + '>' + esc(p.name) + '</option>').join('')
        + '<option value="__other__"' + (CELLACA_PENDING.purpose === '__other__' ? ' selected' : '') + '>Other\u2026</option>';
      const fillCtrls = mode === 'sample'
        ? 'start at # <input id="ccStartNo" type="number" min="1" value="1" style="width:70px"> <button class="btn ghost" id="ccFillOrder">Fill in order from #</button>'
        : '<button class="btn ghost" id="ccAutoLabel">Auto-label tubes</button>';
      const entryHint = mode === 'sample'
        ? 'Type the <strong>sample #</strong> loaded in each well (same numbering as the labels / Cell count tab).'
        : 'Type the <strong>tube label</strong> in each well (same convention as the printed tube labels, e.g. asap1, asap-sp). Use <em>Auto-label tubes</em> to fill the standard labels for this count.';
      mapUI = '<h3>This upload <span class="who">' + esc(CELLACA_PENDING.fileName) + '</span></h3>'
        + '<div class="row-actions" style="margin:6px 0;flex-wrap:wrap">'
        + '<label>Count for <select id="ccPurpose">' + purposeOpts + '</select></label>'
        + '<input id="ccPurposeOther" placeholder="describe count" style="width:180px;' + (CELLACA_PENDING.purpose === '__other__' ? '' : 'display:none') + '" value="' + escAttr(CELLACA_PENDING.purposeOther || '') + '">'
        + '<label>Thawer / operator <input id="ccPlate" placeholder="who" style="width:130px" value="' + escAttr(CELLACA_PENDING.plate || '') + '"></label>'
        + '<label>Notes <input id="ccNotes" placeholder="notes for this file" style="width:220px" value="' + escAttr(CELLACA_PENDING.notes || '') + '"></label>'
        + '</div>'
        + '<h4 style="margin:12px 0 4px">' + (mode === 'sample' ? 'Enter the sample # in each well' : 'Enter the tube label in each well') + '</h4>'
        + '<p class="step-hint">' + entryHint + '</p>'
        + '<div class="row-actions" style="margin:6px 0">' + fillCtrls + ' <button class="btn ghost" id="ccClearAssign">Clear</button></div>'
        + '<div class="cc-grid">' + grid + '</div>'
        + '<div class="row-actions" style="margin-top:12px"><button class="btn primary" id="ccSave">Save this count + upload to Drive</button> <button class="btn ghost" id="ccCancel">Cancel</button></div>'
        + '<div id="ccStatus" class="muted" style="margin-top:8px"></div>';
    }

    const topActions = '<div class="row-actions" style="margin:4px 0 14px">'
      + (list.length ? '<button class="btn" id="ccSaveAll">Re-save counts spreadsheet to Drive</button>' : '')
      + '<button class="btn ghost" id="ccReload">Reload counts from Drive</button><span id="ccAllStatus" class="muted"></span></div>';

    host.innerHTML = '<h2>Cellaca counts <span class="who">' + esc(rec.name || '') + '</span></h2>'
      + '<p class="step-hint">Drag a Cellaca <strong>WellLevel .xlsx</strong> here (one plate at a time). Each file is renamed and saved to the experiment\u2019s <strong>data \u203a cellaca counts</strong> folder with thawer + count-purpose metadata, and the per-sample counts are stored on the experiment.</p>'
      + topActions
      + '<div id="ccDrop" class="cc-drop">Drop a WellLevel .xlsx here, or click to browse<input type="file" id="ccFile" accept=".xlsx" hidden></div>'
      + mapUI + '<div style="margin-top:20px"></div>' + storedTable;

    // wire drop zone
    const drop = $('#ccDrop'), fileInput = $('#ccFile');
    const handleFile = (file) => {
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const data = new Uint8Array(e.target.result);
          const wb = XLSX.read(data, { type: 'array' });
          const parsed = parseCellacaWorkbook(wb);
          if (!parsed.order.length) { alert('No wells found in that file \u2014 is it a Cellaca WellLevel export?'); return; }
          let bin = ''; for (let i = 0; i < data.length; i++) bin += String.fromCharCode(data[i]);
          CELLACA_PENDING = { fileName: file.name, base64: btoa(bin), wb: wb, byWell: parsed.byWell, order: parsed.order, assign: {}, purpose: 'Thawing count', purposeOther: '', plate: '' };
          renderCellaca();
        } catch (err) { alert('Could not read that file: ' + err); }
      };
      reader.readAsArrayBuffer(file);
    };
    if (drop) {
      drop.addEventListener('click', () => fileInput && fileInput.click());
      drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag'); });
      drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
      drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('drag'); handleFile(e.dataTransfer.files[0]); });
    }
    if (fileInput) fileInput.addEventListener('change', () => handleFile(fileInput.files[0]));

    // wire assignment helpers (store the typed sample #, refresh the id preview)
    host.querySelectorAll('.cc-sample').forEach((s) => s.addEventListener('input', () => {
      if (!CELLACA_PENDING) return;
      CELLACA_PENDING.assign = CELLACA_PENDING.assign || {};
      const v = parseInt(s.value, 10);
      CELLACA_PENDING.assign[s.dataset.well] = (isNaN(v) || v < 1) ? '' : v;
      const nmap = sampleNoMap(); const sid = nmap.byNo[v];
      const metric = s.parentNode.querySelector('.cc-metrics');
      const c = CELLACA_PENDING.byWell[s.dataset.well];
      if (metric) metric.innerHTML = (sid ? esc(sid) + ' \u00b7 ' : '') + (c.live != null ? (Math.round(c.live / 1000) / 1000) + 'M/mL' : '\u2014') + ' \u00b7 ' + (c.viability != null ? c.viability + '%' : '\u2014');
    }));
    const fillOrder = $('#ccFillOrder');
    if (fillOrder) fillOrder.addEventListener('click', () => {
      let start = parseInt($('#ccStartNo') && $('#ccStartNo').value, 10); if (isNaN(start) || start < 1) start = 1;
      CELLACA_PENDING.assign = {};
      CELLACA_PENDING.order.forEach((w, i) => { CELLACA_PENDING.assign[w] = start + i; });
      renderCellaca();
    });
    host.querySelectorAll('.cc-tube').forEach((s) => s.addEventListener('input', () => {
      if (!CELLACA_PENDING) return; CELLACA_PENDING.assign = CELLACA_PENDING.assign || {}; CELLACA_PENDING.assign[s.dataset.well] = s.value.trim();
    }));
    const autoLabel = $('#ccAutoLabel');
    if (autoLabel) autoLabel.addEventListener('click', () => {
      const labels = ccAutoLabels(CELLACA_PENDING.purpose, CELLACA_PENDING.order.length);
      CELLACA_PENDING.assign = {};
      if (labels.first) { CELLACA_PENDING.assign[CELLACA_PENDING.order[0]] = labels.first; }
      else if (labels.seq) { CELLACA_PENDING.order.forEach((w, i) => { if (labels.seq[i]) CELLACA_PENDING.assign[w] = labels.seq[i]; }); }
      renderCellaca();
    });
    const clearAssign = $('#ccClearAssign');
    if (clearAssign) clearAssign.addEventListener('click', () => { CELLACA_PENDING.assign = {}; renderCellaca(); });
    const purposeSel = $('#ccPurpose');
    if (purposeSel) purposeSel.addEventListener('change', () => { CELLACA_PENDING.purpose = purposeSel.value; CELLACA_PENDING.assign = {}; renderCellaca(); });
    const purposeOther = $('#ccPurposeOther'); if (purposeOther) purposeOther.addEventListener('input', () => { CELLACA_PENDING.purposeOther = purposeOther.value; });
    const plateInp = $('#ccPlate'); if (plateInp) plateInp.addEventListener('input', () => { CELLACA_PENDING.plate = plateInp.value; });
    const notesInp = $('#ccNotes'); if (notesInp) notesInp.addEventListener('input', () => { CELLACA_PENDING.notes = notesInp.value; });
    const saveAll = $('#ccSaveAll'); if (saveAll) saveAll.addEventListener('click', () => saveAllCounts(rec));
    const ccReload = $('#ccReload'); if (ccReload) ccReload.addEventListener('click', () => reloadCellacaFromDrive(rec));
    const cancel = $('#ccCancel'); if (cancel) cancel.addEventListener('click', () => { CELLACA_PENDING = null; renderCellaca(); });
    const save = $('#ccSave'); if (save) save.addEventListener('click', () => saveCellaca(rec));
    host.querySelectorAll('button[data-cc-del]').forEach((b) => b.addEventListener('click', () => {
      const i = parseInt(b.dataset.ccDel, 10);
      if (rec.cellacaCountsList && !isNaN(i)) { rec.cellacaCountsList.splice(i, 1); Store.saveExperiment(rec); syncExperimentSummaryDrive(rec); renderCellaca(); }
    }));
    host.querySelectorAll('.cc-note').forEach((el) => el.addEventListener('change', () => {
      const i = parseInt(el.dataset.i, 10);
      if (rec.cellacaCountsList && rec.cellacaCountsList[i]) { rec.cellacaCountsList[i].notes = el.value; Store.saveExperiment(rec); syncExperimentSummaryDrive(rec); }
    }));
    host.querySelectorAll('.cc-fix-no').forEach((el) => el.addEventListener('change', () => {
      const i = parseInt(el.dataset.i, 10); const v = parseInt(el.value, 10);
      const nmap = sampleNoMap(); const sid = nmap.byNo[v];
      if (rec.cellacaCountsList && rec.cellacaCountsList[i]) {
        if (!sid) { alert('No sample is currently #' + v + ' (max is ' + nmap.max + '). Re-number the sample on Modify experiment, or delete this count.'); renderCellaca(); return; }
        rec.cellacaCountsList[i].sampleNo = v; rec.cellacaCountsList[i].sampleId = sid;
        Store.saveExperiment(rec); renderCellaca();
      }
    }));
  }
  function confirmOverwrite(name) {
    return confirm('This will save \u201c' + name + '\u201d to Drive and OVERWRITE any existing file with that name in the experiment folder. Continue?');
  }
  function cellacaPurposeOf(p) {
    if (p && p.purpose === '__other__') return (p.purposeOther || 'Other').trim();
    return p ? (p.purpose || '') : '';
  }
  function sanitizeName(s) { return String(s || '').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim(); }

  // Resolve the experiment's data/cellaca counts folder, reusing the already-known
  // experiment folder id when we have it (so we never create a duplicate by name).
  function ensureCellacaFolder(rec) {
    const req = rec.driveFolderId
      ? { action: 'ensurePath', parentId: rec.driveFolderId, subPath: ['data', 'cellaca counts'] }
      : { action: 'ensurePath', project: rec.project || CURRENT_PROJECT, experiment: rec.name || 'Experiment', subPath: ['data', 'cellaca counts'] };
    return driveApi(req).then((path) => {
      if (path && path.experimentId && rec.driveFolderId !== path.experimentId) { rec.driveFolderId = path.experimentId; Store.saveExperiment(rec); }
      return path;
    });
  }
  // One spreadsheet, one tab per count purpose; metadata (thawer) as columns so
  // every thawer's rows accumulate on the same tab.
  function buildCellacaWb(rec) {
    const listAll = rec.cellacaCountsList || [];
    const wb = XLSX.utils.book_new();
    const byPurpose = {}; const order = [];
    listAll.forEach((r) => { const p = r.purpose || 'Other'; if (!byPurpose[p]) { byPurpose[p] = []; order.push(p); } byPurpose[p].push(r); });
    if (!order.length) { XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['No counts yet']]), 'Counts'); return wb; }
    const used = {};
    order.forEach((p) => {
      const rows = [['sample_number', 'sample_id', 'tube_id', 'well', 'thawer', 'cellaca_conc_cells_ml', 'viability_pct', 'cellaca_total_cells_ml', 'notes', 'uploaded_at']];
      byPurpose[p].slice().sort((a, b) => (a.sampleNo || 0) - (b.sampleNo || 0))
        .forEach((r) => rows.push([r.sampleNo, r.sampleId, r.tubeLabel || '', r.well, r.thawer || '', r.live != null ? r.live : '', r.viability != null ? r.viability : '', r.total != null ? r.total : '', r.notes || '', r.uploadedAt || '']));
      const ws = XLSX.utils.aoa_to_sheet(rows);
      ws['!cols'] = [{ wch: 9 }, { wch: 20 }, { wch: 12 }, { wch: 7 }, { wch: 14 }, { wch: 16 }, { wch: 13 }, { wch: 16 }, { wch: 20 }, { wch: 17 }];
      let tab = (sanitizeName(p) || 'Counts').slice(0, 28); let t = tab, n = 2; while (used[t]) { t = tab + ' ' + (n++); } used[t] = 1;
      XLSX.utils.book_append_sheet(wb, ws, t);
    });
    return wb;
  }

  function saveCellaca(rec) {
    if (!CELLACA_PENDING) return;
    const stEl = $('#ccStatus'); const thawer = (CELLACA_PENDING.plate || '').trim(); const fileNotes = (CELLACA_PENDING.notes || '').trim();
    const purpose = cellacaPurposeOf(CELLACA_PENDING) || 'Other';
    const mode = ccPurposeMode(CELLACA_PENDING.purpose);
    const assign = CELLACA_PENDING.assign || {};
    const nmap = sampleNoMap();
    let mapped, unresolved = [];
    if (mode === 'sample') {
      mapped = Object.keys(assign).filter((w) => assign[w] && nmap.byNo[assign[w]]);
      unresolved = Object.keys(assign).filter((w) => assign[w] && !nmap.byNo[assign[w]]);
      if (!mapped.length) { stEl.textContent = unresolved.length ? ('No entered sample # matches a sample (max is ' + nmap.max + ').') : 'Enter a sample # in at least one well first.'; return; }
    } else {
      mapped = Object.keys(assign).filter((w) => assign[w]);
      if (!mapped.length) { stEl.textContent = 'Enter a tube label in at least one well first.'; return; }
    }
    const expId = rec.experimentId || projectLabel(rec.name || 'experiment');
    const fileName = sanitizeName(expId + ' cellaca counts');
    if (!confirm('Add these ' + mapped.length + ' counts (' + purpose + (thawer ? ', ' + thawer : '') + ') to the \u201c' + fileName + '\u201d spreadsheet in Drive? Existing counts are kept \u2014 the new rows are appended.')) return;
    stEl.textContent = 'Saving\u2026';
    const uploadedAt = new Date().toISOString().slice(0, 16).replace('T', ' ');
    rec.cellacaCountsList = rec.cellacaCountsList || [];
    mapped.forEach((w) => { const c = CELLACA_PENDING.byWell[w]; const v = assign[w];
      const rowRec = { well: w, thawer: thawer, purpose: purpose, notes: fileNotes, live: c.live != null ? c.live : null, viability: c.viability != null ? c.viability : null, total: c.total != null ? c.total : null, uploadedAt: uploadedAt };
      if (mode === 'sample') { rowRec.sampleNo = v; rowRec.sampleId = nmap.byNo[v]; rowRec.tubeLabel = ''; }
      else { rowRec.tubeLabel = v; rowRec.sampleNo = ''; rowRec.sampleId = ''; }
      rec.cellacaCountsList.push(rowRec); });
    Store.saveExperiment(rec);
    syncExperimentSummaryDrive(rec);   // also refresh the Experiment summary's Counts tab
    const base64 = XLSX.write(buildCellacaWb(rec), { type: 'base64', bookType: 'xlsx' });
    ensureCellacaFolder(rec)
      .then((path) => { if (!path || !path.subId) throw new Error('could not reach the experiment\u2019s data/cellaca counts folder');
        return driveApi({ action: 'upload', name: fileName, folderId: path.subId, base64: base64, sourceMime: XLSX_MIME, targetMime: GSHEET_MIME }); })
      .then(() => { CELLACA_PENDING = null; renderCellaca(); if (unresolved.length) alert('Saved ' + mapped.length + ' wells. ' + unresolved.length + ' well(s) had a sample # with no matching sample and were skipped.'); })
      .catch((e) => { stEl.textContent = 'Save failed: ' + e; });
  }

  // Re-generate the consolidated counts spreadsheet from the stored list.
  function reloadCellacaFromDrive(rec) {
    const stEl = $('#ccAllStatus'); if (stEl) stEl.textContent = ' Reading Drive\u2026';
    const req = rec.driveFolderId ? { action: 'getCellaca', parentId: rec.driveFolderId } : { action: 'getCellaca', project: rec.project || CURRENT_PROJECT, experiment: rec.name || 'Experiment' };
    driveApi(req).then((res) => {
      if (!res || !res.ok) throw new Error('no response');
      const list = res.list || [];
      if (!list.length) { if (stEl) stEl.textContent = ' No counts spreadsheet found in Drive for this experiment.'; return; }
      rec.cellacaCountsList = list.map((c) => ({ sampleNo: c.sampleNo, sampleId: c.sampleId, tubeLabel: c.tubeLabel || '', well: c.well, thawer: c.thawer, purpose: c.purpose, notes: c.notes || '', live: c.live, viability: c.viability, total: c.total, uploadedAt: c.uploadedAt }));
      Store.saveExperiment(rec);
      if (stEl) stEl.textContent = ' Loaded ' + list.length + ' counts from Drive.';
      renderCellaca();
    }).catch((e) => { if (stEl) stEl.textContent = ' Reload failed: ' + e; });
  }
  function saveAllCounts(rec) {
    const stEl = $('#ccAllStatus');
    if (!(rec.cellacaCountsList || []).length) { if (stEl) stEl.textContent = 'No counts to save yet.'; return; }
    const expId = rec.experimentId || projectLabel(rec.name || 'experiment');
    const fileName = sanitizeName(expId + ' cellaca counts');
    syncExperimentSummaryDrive(rec);   // also refresh the summary's Counts tab
    if (stEl) stEl.textContent = 'Uploading to Drive\u2026';
    const base64 = XLSX.write(buildCellacaWb(rec), { type: 'base64', bookType: 'xlsx' });
    ensureCellacaFolder(rec)
      .then((path) => { if (!path || !path.subId) throw new Error('could not reach the experiment\u2019s data/cellaca counts folder');
        return driveApi({ action: 'upload', name: fileName, folderId: path.subId, base64: base64, sourceMime: XLSX_MIME, targetMime: GSHEET_MIME }); })
      .then((res) => { if (stEl) stEl.innerHTML = ' Saved.' + (res && res.id ? ' <a href="https://docs.google.com/spreadsheets/d/' + escAttr(res.id) + '/edit" target="_blank" rel="noopener">Open</a>' : ''); })
      .catch((e) => { if (stEl) stEl.textContent = 'Save failed: ' + e; });
  }

  // Supply Usage — a per-experiment pick-list that logs reagent/kit usage to
  // inventory (the "removed" event). Reads the experiment's computed reagent
  // demand and lets you confirm what was actually consumed on batch day.
  function renderSupplyUsage() {
    const host = $('#recSupplyContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Supply Usage</h2><p class="empty">Select a project and experiment in the sidebar to log its supply usage.</p>'; return; }
    if (!rec.snapshot) { host.innerHTML = '<h2>Supply Usage</h2><p class="empty">This experiment has no computed plan yet \u2014 build and save it on the Plan tab first.</p>'; return; }
    if (!DATA || !((DATA.liveInventory || []).length)) { host.innerHTML = '<h2>Supply Usage</h2><p class="empty">Live inventory isn\u2019t loaded, so usage can\u2019t be matched. Open the Inventory tab to load it, then return here.</p>'; return; }
    const usage = computeExperimentUsage(rec);
    const st = computeInventoryState(); const byId = {}; st.items.forEach((i) => { byId[i.id] = i; });
    const applied = !!rec.inventoryApplied;
    const rows = usage.map((u) => {
      const it = byId[u.itemId] || {};
      const avail = it.availableUnits != null ? fmtQ(it.availableUnits) + ' ' + esc(it.usageUnit || u.unit) : '\u2014';
      return '<tr><td><input type="checkbox" class="su-chk" data-id="' + escAttr(u.itemId) + '"' + (applied ? '' : ' checked') + '></td>'
        + '<td>' + esc(u.itemName) + ' <span class="who">' + esc(u.itemId) + '</span></td>'
        + '<td class="num">' + fmtQ(u.amount) + ' ' + esc(u.unit) + '</td>'
        + '<td class="num">' + avail + '</td>'
        + '<td class="num"><input type="number" class="su-used" data-id="' + escAttr(u.itemId) + '" value="' + (Math.round(u.amount * 1000) / 1000) + '" step="any" style="width:90px"> ' + esc(u.unit) + '</td></tr>';
    }).join('');
    const statusLine = applied
      ? '<div class="callout info">Usage for this experiment has already been deducted from the inventory sheet (' + (rec.actualUsage && rec.actualUsage.recordedAt ? esc(rec.actualUsage.recordedAt.slice(0, 10)) : 'previously') + '). Re-logging reverses the previous deduction and re-applies the current amounts.</div>'
      : '<div class="callout info">Confirm the amounts actually used, then log them \u2014 this subtracts directly from the inventory sheet\u2019s on-hand (visible to anyone viewing the sheet) and releases this experiment\u2019s reservation.</div>';
    host.innerHTML = '<h2>Supply Usage <span class="who">' + esc(rec.name || '') + (rec.experimentId ? ' \u00b7 ' + esc(rec.experimentId) : '') + '</span></h2>'
      + statusLine
      + (usage.length
        ? '<h3>Reagents &amp; supplies</h3><table class="cost-table"><thead><tr><th>Use</th><th>Item</th><th class="num">Planned</th><th class="num">Available</th><th class="num">Actually used</th></tr></thead><tbody>' + rows + '</tbody></table>'
          + '<div class="row-actions" style="margin-top:10px"><button class="btn primary" id="suLog">' + (applied ? 'Re-log usage to inventory' : 'Log usage to inventory') + '</button>'
          + (applied ? '<button class="btn ghost" id="suUndo">Undo deduction</button>' : '') + '</div>'
        : '<p class="empty">None of this experiment\u2019s reagents matched an item in the live inventory (by item_id). Add matching item_ids in the inventory sheet to track them here.</p>')
      + '<h3 style="margin-top:22px">10x kit boxes</h3><p class="step-hint">Kit boxes are drawn down per-box (rxns / index wells). Log the exact boxes used:</p>'
      + '<div class="row-actions"><button class="btn ghost" id="suKits">Log kit-box usage\u2026</button></div>'
      + '<div id="suStatus" class="muted" style="margin-top:10px"></div>';

    const logBtn = $('#suLog');
    const postAdjust = (itemId, deltaUnits) => fetch('/api/inventory', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'adjustOnHand', itemId: itemId, deltaUnits: deltaUnits }) }).then((r) => r.json());
    const cssEsc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : s;
    if (logBtn) logBtn.addEventListener('click', () => {
      const picked = Array.prototype.slice.call(host.querySelectorAll('.su-chk:checked')).map((c) => c.dataset.id);
      const stEl = $('#suStatus');
      if (!picked.length) { stEl.textContent = 'Tick at least one item to log.'; return; }
      const items = picked.map((id) => {
        const u = usage.find((x) => x.itemId === id) || {};
        const inp = host.querySelector('.su-used[data-id="' + cssEsc(id) + '"]');
        const amt = inp ? (Number(inp.value) || 0) : u.amount;
        return { itemId: id, itemName: u.itemName, unit: u.unit, amount: Math.abs(amt) };
      }).filter((x) => x.amount);
      if (!items.length) { stEl.textContent = 'Enter the amounts used.'; return; }
      logBtn.disabled = true;
      const date = rec.date || new Date().toISOString().slice(0, 10);
      (async () => {
        try {
          // Re-logging: reverse the previous sheet deductions first.
          if (rec.inventoryApplied) {
            const prior = Store.transactionsForExperiment(rec.id) || [];
            for (const t of prior) { if (t.sheetDelta) { stEl.textContent = 'Reversing previous deduction\u2026'; await postAdjust(t.itemId, -t.sheetDelta); } }
            Store.removeTransactionsForExperiment(rec.id);
          }
          const txs = []; let n = 0;
          for (const it of items) { n += 1; stEl.textContent = 'Deducting from the inventory sheet\u2026 (' + n + '/' + items.length + ')';
            const d = await postAdjust(it.itemId, -it.amount);
            if (d && d.ok) txs.push({ itemId: it.itemId, itemName: it.itemName, unit: it.unit, delta: 0, sheetDelta: -it.amount, date: date, reason: 'Used \u2014 ' + rec.name, experimentId: rec.id });
          }
          Store.addTransactions(txs);
          rec.inventoryApplied = true; rec.status = 'completed'; rec.reserved = false; Store.saveExperiment(rec);
          await loadLiveInventory().catch(() => {}); pushReservedToSheet();
          renderSupplyUsage();
        } catch (e) { stEl.textContent = 'Deduction failed: ' + e; logBtn.disabled = false; }
      })();
    });
    const undoBtn = $('#suUndo');
    if (undoBtn) undoBtn.addEventListener('click', () => {
      if (!confirm('Undo this experiment\u2019s deductions? This adds the amounts back to the inventory sheet and moves it back to reserved.')) return;
      const stEl = $('#suStatus'); undoBtn.disabled = true;
      (async () => {
        try {
          const prior = Store.transactionsForExperiment(rec.id) || [];
          let n = 0; for (const t of prior) { if (t.sheetDelta) { n += 1; stEl.textContent = 'Restoring stock\u2026 (' + n + ')'; await postAdjust(t.itemId, -t.sheetDelta); } }
          Store.removeTransactionsForExperiment(rec.id);
          rec.inventoryApplied = false; rec.status = 'planned'; rec.reserved = true; Store.saveExperiment(rec);
          await loadLiveInventory().catch(() => {}); pushReservedToSheet();
          renderSupplyUsage();
        } catch (e) { stEl.textContent = 'Undo failed: ' + e; undoBtn.disabled = false; }
      })();
    });
    const kitBtn = $('#suKits'); if (kitBtn) kitBtn.addEventListener('click', () => recordUsageUI(rec.id));
  }
  let REV_TS_ARM = 'all', REV_TS_TYPE = 'all', REV_TS_VIEW = 'summary', REV_TS_MIN = '', REV_TS_MAX = '';
  // ===== Sequencing pooling & submission (Record -> Sequencing data) =====
  const SEQ_READS_DEFAULT = { GEX: 20000, ADT: 5000, TCR: 5000, BCR: 5000, ATAC: 25000, HTO: 2000, CSP: 5000 };
  const SEQ_CONC_DEFAULT = 10, SEQ_VOL_DEFAULT = 30;   // nM, µL
  // Sequencing-vendor (Psomagen) submission mapping. Names use exp_modality_feature
  // with the company's convention: ADT-containing libraries are hashtagged, so they
  // are named ADT_HTO; HTO-only libraries are named HTO.
  const SUBMIT_KIT = { U: "10X 5' v3", S: "10X 5' v3", A: '10X ATAC v2' };
  const SUBMIT_ANALYSIS = { GEX: 'Gene Expression', ADT: 'Antibody Capture (ADT + HTO)', HTO: 'Cell Multiplexing (HTO)', TCR: 'VDJ-T', BCR: 'VDJ-B', ATAC: 'ATAC', P: 'cDNA', S: 'cDNA' };
  function seqFeatureName(types) { const s = {}; (Array.isArray(types) ? types : [types]).forEach((t) => { s[t] = 1; }); if (s.ADT) return 'ADT_HTO'; if (s.HTO) return 'HTO'; const k = Object.keys(s).filter(Boolean); return k.length === 1 ? k[0] : k.join('_'); }
  function seqExpU(rec) { return String(rec.experimentId || projectLabel(rec.name || 'EXP')).replace(/-/g, '_'); }
  function seqGemWellId(tubeId, type) { const base = String(tubeId).replace(/-\d+\s*$/, ''); const cut = base.slice(0, Math.max(0, base.length - (String(type).length + 1))); return cut || base.split('-')[0]; }
  function seqPoolSubmitName(rec, members) { const mod = (members[0] && members[0].modalityAbbr) || ''; return seqExpU(rec) + '_' + mod + '_' + seqFeatureName(members.map((m) => m.type)); }
  function seqLibSubmitName(rec, m) { return seqExpU(rec) + '_' + seqGemWellId(m.tubeId, m.type) + '_' + seqFeatureName([m.type]); }

  // Final libraries available to pool, from the library record (tube, modality, type, conc, avg bp).
  function seqLibraries(rec) {
    let rows = []; try { rows = buildLibraryRecordRows(rec) || []; } catch (e) { rows = []; }
    const out = [];
    rows.forEach((d) => {
      if (d.cdna) return;   // only final sequenceable libraries
      const conc = parseFloat(String(d.qubit).split(',')[0]);   // dilution-corrected ng/µL (first prep if several)
      let bp = parseFloat(String(d.fxb).split(',')[0]);         // average_bp_in_range
      if (isNaN(bp)) bp = parseFloat(String(d.avgBp).split(',')[0]);
      out.push({ tubeId: d.tubeId, modalityAbbr: d.modalityAbbr || '', type: d.type || '', expId: d.expId || '', abbrev: d.abbrev || '',
        groupKey: (d.modalityAbbr || '?') + '-' + (d.type || '?'), conc: isNaN(conc) ? null : conc, avgBp: isNaN(bp) ? null : bp,
        cells: (parseFloat(String(d.cells).replace(/[^0-9.]/g, '')) || 0) });
    });
    // TapeStation avg-bp: where a library of a type has no trace, borrow the average
    // avg-bp of the OTHER libraries of that type (flagged). Never impute Qubit.
    const byGroup = {}; out.forEach((l) => { if (l.avgBp != null) (byGroup[l.groupKey] = byGroup[l.groupKey] || []).push(l.avgBp); });
    const groupAvg = {}; Object.keys(byGroup).forEach((k) => { groupAvg[k] = Math.round(byGroup[k].reduce((a, b) => a + b, 0) / byGroup[k].length); });
    out.forEach((l) => {
      if (l.avgBp == null) { if (groupAvg[l.groupKey] != null) { l.avgBp = groupAvg[l.groupKey]; l.bpImputed = true; } else { l.bpMissing = true; } }
      if (l.conc == null) l.qubitMissing = true;
    });
    return out;
  }
  function seqCfg(rec) { rec.seqPooling = rec.seqPooling || { groups: {}, minVol: 20, minConc: 2 }; return rec.seqPooling; }

  // Pooling math for one set of member libraries (see the lab's pooling sheet):
  // molarity(nM) = conc/(660*bp)*1e6 ; reads split by cells*reads/cell ;
  // µL to pool = read_fraction * (conc_nM * vol_µL) / molarity ; water fills to vol.
  // Raises concentration (then volume) to avoid any pipetting step below 1 µL.
  function seqPoolCalc(members, tConc, tVol, minVol, minConc) {
    const m = members.map((x) => { const mol = (x.conc != null && x.avgBp) ? (x.conc / (660 * x.avgBp)) * 1e6 : null; const reads = (x.cells || 0) * (x.reads || 0); return { x: x, mol: mol, reads: reads }; });
    const usable = m.filter((e) => e.mol && e.mol > 0);
    const warnings = [];
    const nImp = members.filter((x) => x.bpImputed).length, nBpMiss = members.filter((x) => x.bpMissing).length, nQMiss = members.filter((x) => x.qubitMissing).length;
    if (nImp) warnings.push('Used the average in-range bp of this type for ' + nImp + ' librar' + (nImp === 1 ? 'y' : 'ies') + ' missing TapeStation data.');
    if (nBpMiss) warnings.push('No TapeStation data for ' + nBpMiss + ' librar' + (nBpMiss === 1 ? 'y' : 'ies') + ' (and none of this type to average) \u2014 excluded from the molarity calc.');
    if (nQMiss) warnings.push('Missing Qubit concentration for ' + nQMiss + ' librar' + (nQMiss === 1 ? 'y' : 'ies') + ' \u2014 excluded.');
    if (!usable.length) return { members: m.map((e) => ({ tubeId: e.x.tubeId, mol: e.mol, frac: 0, uL: null })), finalConc: 0, finalVol: tVol, water: tVol, warnings: ['No usable concentration / avg-bp data for these libraries \u2014 record Qubit + TapeStation first.'] };
    const totReads = usable.reduce((a, e) => a + e.reads, 0);
    const frac = (e) => totReads > 0 ? e.reads / totReads : 1 / usable.length;
    const sumFM = usable.reduce((a, e) => a + frac(e) / e.mol, 0);
    const maxConc = 1 / sumFM;   // highest pool conc achievable at any volume (water = 0)
    let conc = tConc, vol = tVol;
    if (conc > maxConc) { conc = maxConc; warnings.push('Target ' + tConc + ' nM not achievable (libraries too dilute); using the max ' + (Math.round(maxConc * 100) / 100) + ' nM.'); }
    const gMin = Math.min.apply(null, usable.map((e) => frac(e) / e.mol));   // smallest µL per (conc*vol)
    if (gMin * conc * vol < 1) {
      const needConc = 1 / (gMin * vol);
      if (needConc <= maxConc) { conc = needConc; warnings.push('Raised pool concentration to ' + (Math.round(conc * 100) / 100) + ' nM so no pipetting step is under 1 µL.'); }
      else { conc = maxConc; vol = 1 / (gMin * maxConc); warnings.push('Raised pool volume to ' + (Math.round(vol * 10) / 10) + ' µL so no pipetting step is under 1 µL.'); }
    }
    const rows = usable.map((e) => { const uL = frac(e) * conc * vol / e.mol; return { tubeId: e.x.tubeId, conc: e.x.conc, avgBp: e.x.avgBp, cells: e.x.cells, reads: e.reads, mol: e.mol, frac: frac(e), uL: uL }; });
    const totPooled = rows.reduce((a, r) => a + r.uL, 0);
    const water = vol - totPooled;
    if (conc < minConc) warnings.push('Pool concentration ' + (Math.round(conc * 100) / 100) + ' nM is below your minimum (' + minConc + ' nM).');
    if (vol < minVol) warnings.push('Pool volume ' + (Math.round(vol * 10) / 10) + ' µL is below your minimum (' + minVol + ' µL).');
    if (rows.some((r) => r.uL < 1)) warnings.push('Some libraries still require under 1 µL \u2014 consider sending them individually.');
    if (water < -0.01) warnings.push('Negative water (' + (Math.round(water * 10) / 10) + ' µL): cannot reach this concentration in this volume.');
    return { members: rows, finalConc: conc, finalVol: vol, water: water, totPooled: totPooled, totReads: totReads, warnings: warnings };
  }

  let SEQ_DRAFT = null, SEQ_OPEN = false;
  function seqGroupLabel(members) { const g = {}; members.forEach((m) => { g[m.groupKey] = 1; }); const k = Object.keys(g); return k.length === 1 ? k[0] : 'mixed'; }
  function seqPoolLabel(pi, members) { const g = seqGroupLabel(members); return 'Library pool ' + (pi + 1) + (g && g !== 'mixed' ? ' - ' + g : ''); }

  function renderSeqPooling() {
    const host = $('#recSeqdataContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Sequencing pooling</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    const libs = seqLibraries(rec);
    if (!libs.length) { host.innerHTML = '<h2>Sequencing pooling</h2><p class="empty">No final libraries yet. Build a plan and record Qubit + TapeStation data first.</p>'; return; }
    const cfg = seqCfg(rec); cfg.pools = cfg.pools || [];
    const libByTube = {}; libs.forEach((l) => { libByTube[l.tubeId] = l; });
    const assigned = {}; cfg.pools.forEach((p) => (p.members || []).forEach((t) => { assigned[t] = true; }));
    const groups = {}; libs.forEach((l) => { (groups[l.groupKey] = groups[l.groupKey] || []).push(l); });
    const membersOf = (p) => (p.members || []).map((t) => libByTube[t]).filter(Boolean).map((l) => Object.assign({}, l, { reads: SEQ_READS_DEFAULT[l.type] || 10000 }));
    const poolCalcOf = (p) => { const mc = p.minConc != null ? p.minConc : (cfg.minConc != null ? cfg.minConc : 2), mv = p.minVol != null ? p.minVol : (cfg.minVol != null ? cfg.minVol : 20); const mem = membersOf(p); return mem.length ? seqPoolCalc(mem, mc, mv, mv, mc) : null; };

    let banner = ''; { const anyTape = libs.some((l) => l.avgBp != null && !l.bpImputed); const nq = libs.filter((l) => l.qubitMissing).length; const b = [];
      if (!anyTape) b.push('No TapeStation (average bp) data for any library \u2014 molarity cannot be computed. Record TapeStation first.');
      if (nq) b.push(nq + ' librar' + (nq === 1 ? 'y is' : 'ies are') + ' missing a Qubit concentration \u2014 those will be excluded from pools.');
      if (b.length) banner = '<div class="callout warn">\u26a0 ' + b.map(esc).join('<br>\u26a0 ') + '</div>'; }

    let html = '<h2>Sequencing pooling &amp; submission <span class="who">' + esc(rec.name || '') + '</span></h2>';
    html += '<details class="seq-box"' + (SEQ_OPEN ? ' open' : '') + '><summary>Pool libraries for sequencing <span class="who">' + cfg.pools.length + ' pool' + (cfg.pools.length === 1 ? '' : 's') + '</span></summary><div class="seq-box-body">';
    html += banner;
    html += '<div class="bx-row"><button id="seqGen" class="btn primary">\u2b07 Generate spreadsheet</button> <span class="who" id="seqGenNote"></span></div>';
    html += '<p class="who" style="margin:-2px 0 8px">The file includes the pooling calculator plus ready-to-paste order-form tabs: <strong>Psomagen \u2014 Single Cell Library</strong> &amp; <strong>Index-pooling</strong>, and <strong>Biohub \u2014 pooled libraries</strong> &amp; <strong>samples</strong>. Each matches that vendor\u2019s column order; index sequences and biological metadata are left blank to fill in.</p>';

    cfg.pools.forEach((p, pi) => {
      const mem = membersOf(p); const res = poolCalcOf(p); const warn = res && res.warnings.length;
      html += '<details class="seq-pool"><summary>' + esc(seqPoolLabel(pi, mem)) + ' <span class="who">' + mem.length + ' lib</span>' + (warn ? ' <span class="seq-warn-dot">\u26a0</span>' : '') + '</summary>';
      html += '<div class="bx-row" style="margin:4px 0"><label class="who">Min conc (nM) <input class="seq-pmin" data-pi="' + pi + '" data-f="minConc" type="number" step="0.5" value="' + escAttr(p.minConc != null ? p.minConc : (cfg.minConc != null ? cfg.minConc : 2)) + '" style="width:5em"></label> <label class="who">Min vol (\u00b5L) <input class="seq-pmin" data-pi="' + pi + '" data-f="minVol" type="number" value="' + escAttr(p.minVol != null ? p.minVol : (cfg.minVol != null ? cfg.minVol : 20)) + '" style="width:5em"></label> <button class="btn tiny" data-seq-delpool="' + pi + '">Remove pool</button></div>';
      html += '<div class="who">Libraries: ' + mem.map((m) => esc(m.tubeId)).join(', ') + '</div>';
      if (warn) html += '<div class="callout warn" style="margin-top:4px">\u26a0 ' + res.warnings.map(esc).join('<br>\u26a0 ') + '</div>';
      html += '</details>';
    });

    if (!SEQ_DRAFT) { html += '<div class="bx-row"><button id="seqCreate" class="btn">+ Create pool</button></div>'; }
    else {
      html += '<div class="seq-builder"><div style="font-weight:600;margin-bottom:4px">New pool \u2014 pick libraries</div>';
      Object.keys(groups).sort().forEach((k) => {
        const avail = groups[k].filter((l) => !assigned[l.tubeId]); if (!avail.length) return;
        const allOn = avail.every((l) => SEQ_DRAFT.members[l.tubeId]);
        html += '<details class="seq-cat"><summary><label><input type="checkbox" class="seq-cat-all" data-k="' + escAttr(k) + '"' + (allOn ? ' checked' : '') + '> <strong>' + esc(k) + '</strong></label> <span class="who">' + avail.length + '</span></summary>'
          + avail.map((l) => '<label class="seq-lib"><input type="checkbox" class="seq-lib-chk" data-t="' + escAttr(l.tubeId) + '"' + (SEQ_DRAFT.members[l.tubeId] ? ' checked' : '') + '> ' + esc(l.tubeId) + (l.bpImputed ? ' <span class="who">(bp imputed)</span>' : '') + (l.qubitMissing ? ' <span class="who">(no qubit)</span>' : '') + '</label>').join('')
          + '</details>';
      });
      html += '<div class="bx-row" style="margin-top:6px"><label class="who">Min conc (nM) <input id="seqDraftMinConc" type="number" step="0.5" value="' + escAttr(SEQ_DRAFT.minConc) + '" style="width:5em"></label> <label class="who">Min vol (\u00b5L) <input id="seqDraftMinVol" type="number" value="' + escAttr(SEQ_DRAFT.minVol) + '" style="width:5em"></label></div>';
      html += '<div id="seqDraftWarn"></div>';
      html += '<div class="bx-row"><button id="seqAddPool" class="btn primary">Add pool</button> <button id="seqCancelPool" class="btn ghost">Cancel</button></div></div>';
    }

    const unassigned = libs.filter((l) => !assigned[l.tubeId]);
    html += '<details class="seq-unassigned"><summary>Libraries not in a pool <span class="who">' + unassigned.length + '</span></summary><div class="who" style="margin:4px 0">' + (unassigned.length ? unassigned.map((l) => esc(l.tubeId)).join(', ') : 'None \u2014 every library is in a pool.') + '</div><p class="who">These are listed as individual submissions in the generated spreadsheet.</p></details>';
    html += '</div></details>';
    host.innerHTML = html;

    const save = () => Store.saveExperiment(rec);
    const reopen = () => { SEQ_OPEN = true; renderSeqPooling(); };
    const box = host.querySelector('.seq-box'); if (box) box.addEventListener('toggle', () => { SEQ_OPEN = box.open; });
    const gen = $('#seqGen'); if (gen) gen.addEventListener('click', () => generateSeqPool(rec));
    const cr = $('#seqCreate'); if (cr) cr.addEventListener('click', () => { SEQ_DRAFT = { members: {}, minConc: (cfg.minConc != null ? cfg.minConc : 2), minVol: (cfg.minVol != null ? cfg.minVol : 20) }; reopen(); });
    host.querySelectorAll('.seq-pmin').forEach((el) => el.addEventListener('input', () => { const p = cfg.pools[+el.dataset.pi]; if (p) { p[el.dataset.f] = parseFloat(el.value) || 0; save(); } }));
    host.querySelectorAll('button[data-seq-delpool]').forEach((b) => b.addEventListener('click', () => { cfg.pools.splice(+b.dataset.seqDelpool, 1); save(); reopen(); }));

    if (SEQ_DRAFT) {
      const updWarn = () => { const sel = Object.keys(SEQ_DRAFT.members).filter((t) => SEQ_DRAFT.members[t]); const mem = sel.map((t) => libByTube[t]).filter(Boolean).map((l) => Object.assign({}, l, { reads: SEQ_READS_DEFAULT[l.type] || 10000 })); const w = $('#seqDraftWarn'); if (!w) return; if (!mem.length) { w.innerHTML = '<p class="who">Select at least one library.</p>'; return; } const res = seqPoolCalc(mem, SEQ_DRAFT.minConc, SEQ_DRAFT.minVol, SEQ_DRAFT.minVol, SEQ_DRAFT.minConc); w.innerHTML = res.warnings.length ? '<div class="callout warn">\u26a0 ' + res.warnings.map(esc).join('<br>\u26a0 ') + '</div>' : '<p class="who">\u2713 ' + mem.length + ' libraries selected, no warnings at these minimums.</p>'; };
      host.querySelectorAll('.seq-lib-chk').forEach((el) => el.addEventListener('change', () => { SEQ_DRAFT.members[el.dataset.t] = el.checked; const cat = el.closest('.seq-cat'); if (cat) { const all = cat.querySelector('.seq-cat-all'); const boxes = cat.querySelectorAll('.seq-lib-chk'); if (all) all.checked = Array.prototype.every.call(boxes, (b) => b.checked); } updWarn(); }));
      host.querySelectorAll('.seq-cat-all').forEach((el) => el.addEventListener('change', () => { const cat = el.closest('.seq-cat'); cat.querySelectorAll('.seq-lib-chk').forEach((b) => { b.checked = el.checked; SEQ_DRAFT.members[b.dataset.t] = el.checked; }); updWarn(); }));
      const dc = $('#seqDraftMinConc'); if (dc) dc.addEventListener('input', () => { SEQ_DRAFT.minConc = parseFloat(dc.value) || 0; updWarn(); });
      const dv = $('#seqDraftMinVol'); if (dv) dv.addEventListener('input', () => { SEQ_DRAFT.minVol = parseFloat(dv.value) || 0; updWarn(); });
      const add = $('#seqAddPool'); if (add) add.addEventListener('click', () => { const sel = Object.keys(SEQ_DRAFT.members).filter((t) => SEQ_DRAFT.members[t]); if (!sel.length) { const w = $('#seqDraftWarn'); if (w) w.innerHTML = '<p class="who">Select at least one library first.</p>'; return; } cfg.pools.push({ members: sel, minConc: SEQ_DRAFT.minConc, minVol: SEQ_DRAFT.minVol }); SEQ_DRAFT = null; save(); reopen(); });
      const cancel = $('#seqCancelPool'); if (cancel) cancel.addEventListener('click', () => { SEQ_DRAFT = null; reopen(); });
      updWarn();
    }
  }
  function fmtNseq(n) { return (n == null || n === '') ? '\u2014' : Number(n).toLocaleString(); }

  function seqPlanFor(rec) {
    const cfg = seqCfg(rec); cfg.pools = cfg.pools || []; const libs = seqLibraries(rec);
    const libByTube = {}; libs.forEach((l) => { libByTube[l.tubeId] = l; });
    const assigned = {}; const pools = [];
    cfg.pools.forEach((p, pi) => {
      const mem = (p.members || []).map((t) => libByTube[t]).filter(Boolean).map((l) => Object.assign({}, l, { reads: SEQ_READS_DEFAULT[l.type] || 10000 }));
      mem.forEach((m) => { assigned[m.tubeId] = true; });
      if (!mem.length) return;
      const mc = p.minConc != null ? p.minConc : (cfg.minConc != null ? cfg.minConc : 2), mv = p.minVol != null ? p.minVol : (cfg.minVol != null ? cfg.minVol : 20);
      pools.push({ key: 'Library pool ' + (pi + 1) + ' - ' + seqGroupLabel(mem), poolId: (mem[0].abbrev || rec.experimentId || '') + ' ' + seqGroupLabel(mem), res: seqPoolCalc(mem, mc, mv, mv, mc), members: mem });
    });
    const individuals = libs.filter((l) => !assigned[l.tubeId]);
    return { pools: pools, individuals: individuals };
  }
  function buildSeqPoolWb(rec, plan) {
    const wb = XLSX.utils.book_new();
    const A = (r, c) => XLSX.utils.encode_cell({ r: r, c: c });
    // Summary (one row per pool + individuals); actual nM is a live formula.
    const S = {}; const setS = (r, c, cell) => { S[A(r, c)] = cell; };
    ['', 'Library', 'Targeted concentration (nM)', 'Volume (uL)', 'Qubit Concentration (ng/uL)', 'Average size (bp)', 'Actual concentration (nM)'].forEach((h, c) => setS(0, c, { t: 's', v: h }));
    let sr = 1;
    plan.pools.forEach((p) => { const m0 = p.members[0] || {}; setS(sr, 1, { t: 's', v: p.poolId }); setS(sr, 2, { t: 'n', v: Math.round(p.res.finalConc * 100) / 100 }); setS(sr, 3, { t: 'n', v: Math.round(p.res.finalVol * 10) / 10 }); if (m0.conc != null) setS(sr, 4, { t: 'n', v: m0.conc }); if (m0.avgBp != null) setS(sr, 5, { t: 'n', v: m0.avgBp }); if (m0.conc != null && m0.avgBp) setS(sr, 6, { t: 'n', f: '(E' + (sr + 1) + '/(660*F' + (sr + 1) + ')*10^6)' }); sr++; });
    plan.individuals.forEach((l) => { setS(sr, 1, { t: 's', v: (l.abbrev || rec.experimentId || '') + ' ' + l.tubeId + ' (individual)' }); if (l.conc != null) setS(sr, 4, { t: 'n', v: l.conc }); if (l.avgBp != null) setS(sr, 5, { t: 'n', v: l.avgBp }); if (l.conc != null && l.avgBp) setS(sr, 6, { t: 'n', f: '(E' + (sr + 1) + '/(660*F' + (sr + 1) + ')*10^6)' }); sr++; });
    S['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(sr, 1), c: 6 } });
    S['!cols'] = [{ wch: 2 }, { wch: 24 }, { wch: 15 }, { wch: 10 }, { wch: 15 }, { wch: 12 }, { wch: 15 }];
    XLSX.utils.book_append_sheet(wb, S, 'Summary');
    // One tab per pool with live equations (edit Desired conc/vol, dilution, etc.)
    plan.pools.forEach((p) => {
      const ws = {}; const set = (r, c, cell) => { ws[A(r, c)] = cell; };
      set(0, 0, { t: 's', v: 'Library Pool ID:' }); set(0, 2, { t: 's', v: p.poolId });
      set(1, 0, { t: 's', v: 'Date pooled:' }); set(2, 0, { t: 's', v: 'Pooled By:' });
      set(4, 1, { t: 's', v: 'Desired final concentration (nM)' }); set(4, 2, { t: 'n', v: Math.round(p.res.finalConc * 100) / 100 });
      set(5, 1, { t: 's', v: 'Desired total volume (uL)' }); set(5, 2, { t: 'n', v: Math.round(p.res.finalVol * 10) / 10 });
      set(6, 1, { t: 's', v: 'uL*nM' }); set(6, 2, { t: 'n', f: 'C5*C6' });
      const first = 10, last = 9 + p.members.length;
      set(4, 4, { t: 's', v: 'Total reads needed (M)' }); set(4, 5, { t: 'n', f: 'SUM(K' + first + ':K' + last + ')' });
      set(5, 4, { t: 's', v: 'Total volume pooled (uL)' }); set(5, 5, { t: 'n', f: 'SUM(M' + first + ':M' + last + ')' });
      set(6, 4, { t: 's', v: 'Water to add (uL)' }); set(6, 5, { t: 'n', f: 'C6-SUM(M' + first + ':M' + last + ')' });
      const hdr = ['Project_Abbreviation', 'Experiment_ID', 'Tube_ID', 'Concentration (ng/uL)', 'Dilution factor', 'diluted conc (ng/uL)', 'average size (bp)', 'Molarity (nM)', '# Cells', 'Target Reads/Cell', 'Total Reads (M)', 'Fraction of reads', 'uL to pool'];
      hdr.forEach((h, c) => set(8, c, { t: 's', v: h }));
      p.members.forEach((m, i) => {
        const r = 9 + i, er = r + 1;
        set(r, 0, { t: 's', v: m.abbrev || '' }); set(r, 1, { t: 's', v: m.expId || rec.experimentId || '' }); set(r, 2, { t: 's', v: m.tubeId });
        if (m.conc != null) set(r, 3, { t: 'n', v: m.conc });
        set(r, 4, { t: 'n', v: 1 });
        set(r, 5, { t: 'n', f: 'D' + er + '/E' + er });
        if (m.avgBp != null) set(r, 6, { t: 'n', v: m.avgBp });
        set(r, 7, { t: 'n', f: '(F' + er + '/(660*G' + er + ')*10^6)' });
        set(r, 8, { t: 'n', v: m.cells || 0 });
        set(r, 9, { t: 'n', v: m.reads || 0 });
        set(r, 10, { t: 'n', f: '(I' + er + '*J' + er + ')/1000000' });
        set(r, 11, { t: 'n', f: 'K' + er + '/SUM(K' + first + ':K' + last + ')' });
        set(r, 12, { t: 'n', f: 'L' + er + '*$C$7/H' + er });
      });
      let endR = last - 1;
      if (p.res.warnings.length) { endR += 2; set(endR, 0, { t: 's', v: 'Warnings:' }); p.res.warnings.forEach((w, wi) => set(endR + 1 + wi, 1, { t: 's', v: w })); endR += p.res.warnings.length; }
      ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: endR + 1, c: 12 } });
      ws['!cols'] = hdr.map(() => ({ wch: 13 }));
      XLSX.utils.book_append_sheet(wb, ws, sheetSafeName(p.key));
    });
    if (plan.individuals.length) {
      const ws = {}; const set = (r, c, cell) => { ws[A(r, c)] = cell; };
      ['Project_Abbreviation', 'Experiment_ID', 'Tube_ID', 'Concentration (ng/uL)', 'average size (bp)', 'Molarity (nM)', '# Cells'].forEach((h, c) => set(0, c, { t: 's', v: h }));
      plan.individuals.forEach((l, i) => { const r = i + 1, er = r + 1; set(r, 0, { t: 's', v: l.abbrev || '' }); set(r, 1, { t: 's', v: l.expId || rec.experimentId || '' }); set(r, 2, { t: 's', v: l.tubeId }); if (l.conc != null) set(r, 3, { t: 'n', v: l.conc }); if (l.avgBp != null) set(r, 4, { t: 'n', v: l.avgBp }); if (l.conc != null && l.avgBp) set(r, 5, { t: 'n', f: '(D' + er + '/(660*E' + er + ')*10^6)' }); set(r, 6, { t: 'n', v: l.cells || 0 }); });
      ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: plan.individuals.length, c: 6 } });
      ws['!cols'] = [{ wch: 18 }, { wch: 14 }, { wch: 12 }, { wch: 15 }, { wch: 13 }, { wch: 13 }, { wch: 10 }];
      XLSX.utils.book_append_sheet(wb, ws, 'Individual libraries');
    }
    // ---- Vendor order-form tabs ------------------------------------------------
    // Each tab mirrors a real order form's columns and order, so the user copies the
    // filled block straight into Psomagen's or the Biohub/Lattice's sheet. Index and
    // biological-metadata columns the planner doesn't hold are left blank to fill in.
    const today = new Date().toISOString().slice(0, 10);
    const mkSheet = (name, aoa, widths) => { const s = XLSX.utils.aoa_to_sheet(aoa); if (widths) s['!cols'] = widths; XLSX.utils.book_append_sheet(wb, s, sheetSafeName(name)); };
    const species = (rec.seqPooling && rec.seqPooling.species) || 'Human';
    const rM = (c, r) => (c && r) ? Math.round((c * r) / 1e6 * 100) / 100 : '';   // target reads (M)

    // Flatten every library with its pool context, in submission order.
    const flat = [];
    plan.pools.forEach((p) => { const poolName = seqPoolSubmitName(rec, p.members); p.members.forEach((m) => flat.push({ m: m, pooling: 'Pool', group: poolName, gem: seqGemWellId(m.tubeId, m.type), reads: m.reads || SEQ_READS_DEFAULT[m.type] || '' })); });
    plan.individuals.forEach((l) => flat.push({ m: l, pooling: 'Individual', group: '', gem: seqGemWellId(l.tubeId, l.type), reads: SEQ_READS_DEFAULT[l.type] || '' }));
    const gemNum = (g) => { const mt = String(g || '').match(/(\d+)\s*$/); return mt ? Number(mt[1]) : ''; };

    // 1) Psomagen — "Single Cell Library (pre-made)" sample table (header row 25).
    const psHdr = ['Sample ID*', 'Container ID**', 'Well ID** (if any)', 'Species', 'Sample Status', 'Pooling', 'Group ID^ (if applicable)', 'UG-compatible*', 'Index1* (i7)', 'Index2* (i5)', 'UG Barcode', 'SOW', 'Library Kit (Prep Chemistry)', 'Analysis Target / Feature', 'Conc. (ng/ul)', 'Volume (ul)', 'Elution/buffer', 'Target Cell#', 'Target Read#/Cell', 'Target Read (M)', 'NovaSeq X plus/Platform', 'Analysis*', 'Data Delivery*', 'Comments'];
    const psRows = [psHdr];
    flat.forEach((f) => { const m = f.m; psRows.push([seqLibSubmitName(rec, m), '', '', species, 'Library', f.pooling, f.group, '', '', '', '', '', SUBMIT_KIT[m.modalityAbbr] || '', SUBMIT_ANALYSIS[m.type] || m.type, m.conc != null ? m.conc : '', '', '', m.cells || '', f.reads, rM(m.cells, f.reads), 'NovaSeq X Plus', 'fastq', 'Cloud server (AWS)', '']); });
    mkSheet('Psomagen - Single Cell Library', psRows, psHdr.map((h, i) => ({ wch: i === 0 ? 24 : (i === 13 ? 26 : (i === 12 ? 20 : 13)) })));

    // 2) Psomagen — "Index-pooling Info" tab.
    const ipHdr = ['Sample ID (required)', 'Library Kit', 'Analysis Target / Feature Barcode / Supplemental libraries', 'Wafer Group', '# of Wafer', 'UG Barcode', 'UG Barcode Sequence', '10X Index code (Optional)', 'Index Sequence i7 (optional)', 'Index Sequence i5 — workflow A (optional)', 'Index Sequence i5 — workflow B (optional)', 'Comments'];
    const ipRows = [ipHdr];
    flat.forEach((f) => { const m = f.m; ipRows.push([seqLibSubmitName(rec, m), SUBMIT_KIT[m.modalityAbbr] || '', SUBMIT_ANALYSIS[m.type] || m.type, '', '', '', '', '', '', '', '', '']); });
    mkSheet('Psomagen - Index-pooling', ipRows, [{ wch: 24 }, { wch: 16 }, { wch: 30 }, { wch: 11 }, { wch: 10 }, { wch: 11 }, { wch: 16 }, { wch: 16 }, { wch: 18 }, { wch: 20 }, { wch: 20 }, { wch: 16 }]);

    // 3) Biohub / Lattice — "pooled library template".
    const bpHdr = ['property', 'pool_name', 'library type', 'calculated (do not fill)', 'sample_name', 'GEM#'];
    const bpRows = [bpHdr];
    flat.forEach((f) => { const m = f.m; const lt = seqFeatureName([m.type]); const pn = seqExpU(rec) + '_' + f.gem; bpRows.push(['', pn, lt, pn + '_' + lt, '', gemNum(f.gem)]); });
    mkSheet('Biohub - pooled libraries', bpRows, [{ wch: 10 }, { wch: 18 }, { wch: 12 }, { wch: 24 }, { wch: 30 }, { wch: 7 }]);

    // 4) Biohub / Lattice — "sample template" header row (biological metadata; user fills).
    const bsHdr = ['property', 'sample_name', 'multiplexing_barcodes', 'is_pilot_data', 'donor_id', 'strain', 'donor_living_at_sample_collection', 'donor_body_mass_index', 'organism', 'sex', 'self_reported_ethnicity', 'disease', 'tissue', 'preservation_method', 'dissociation_method', 'development_stage', 'assay', 'tissue_type', 'suspension_type', 'geo_collection_location', 'collection_date', 'source', 'genetic_perturbation_strategy', 'CRISPR_system_type', 'perturbation_types', 'experimental_condition', 'experimental_perturbation', 'experimental_perturbation_detail', 'suspension_enriched_cell_types', 'selection_methods', 'selection_kits', 'selection_markers', 'donor_treatments', 'intended_cell_types', 'cell_type_conversion_facts', 'lab_qc_concerns'];
    mkSheet('Biohub - samples', [bsHdr], bsHdr.map((h, i) => ({ wch: i === 1 ? 24 : 16 })));

    // 5) Tube labels (unchanged helper tab).
    const labelRows = [['Line1', 'Line2', 'Line3']];
    plan.pools.forEach((p) => labelRows.push([seqPoolSubmitName(rec, p.members), 'Tsang', today]));
    plan.individuals.forEach((l) => labelRows.push([seqLibSubmitName(rec, l), 'Tsang', today]));
    mkSheet('Submission labels', labelRows, [{ wch: 24 }, { wch: 22 }, { wch: 14 }]);
    return wb;
  }
  function generateSeqPool(rec) {
    const note = $('#seqGenNote'); const plan = seqPlanFor(rec);
    if (!plan.pools.length && !plan.individuals.length) { if (note) note.textContent = 'Nothing to generate \u2014 select libraries first.'; return; }
    const expId = rec.experimentId || projectLabel(rec.name || 'experiment');
    rec.seqPoolVersion = (rec.seqPoolVersion || 0) + 1; Store.saveExperiment(rec);
    const ver = rec.seqPoolVersion;
    const fileName = sanitizeName(expId + '_Library_Pooling_v' + ver);
    if (note) note.textContent = 'Generating v' + ver + '\u2026';
    const b64 = XLSX.write(buildSeqPoolWb(rec, plan), { type: 'base64', bookType: 'xlsx' });
    const req = rec.driveFolderId
      ? { action: 'ensurePath', parentId: rec.driveFolderId, subPath: ['data', 'sequencing pooling and submission'] }
      : { action: 'ensurePath', project: rec.project || CURRENT_PROJECT, experiment: rec.name || 'Experiment', subPath: ['data', 'sequencing pooling and submission'] };
    driveApi(req).then((path) => {
      if (!path || !path.subId) throw new Error('could not reach the sequencing pooling folder');
      return driveApi({ action: 'upload', name: fileName, folderId: path.subId, base64: b64, sourceMime: XLSX_MIME, targetMime: GSHEET_MIME });
    }).then((res) => { if (note) note.innerHTML = res && res.id ? 'Created <a href="https://docs.google.com/spreadsheets/d/' + escAttr(res.id) + '/edit" target="_blank" rel="noopener">' + esc(fileName) + '</a> in data/sequencing pooling and submission.' : 'Saved v' + ver + '.'; })
      .catch((e) => { if (note) note.textContent = 'Could not save to Drive: ' + e.message; });
  }

  // ===================== STIM DESIGN (Plan / Record / Review) =====================
  // Flexible in-vitro stimulation planner: choose modality (5' CITE-seq or 10X Flex
  // v2), hashtag method, treatments (each with its own duration), samples, plate
  // layout, dual-hashtag assignment, reagents, and post-stim pooling.
  const STIM_LIB = [
    { name: 'IFN-β', stockConc: 1000, stockUnit: 'U/µL', finalConc: 10, finalUnit: 'U/µL', duration: '60 min', note: '−80 °C; flick, never vortex' },
    { name: 'LPS', stockConc: 2.5, stockUnit: 'mg/mL', finalConc: 0.1, finalUnit: 'µg/mL', duration: '60 min', note: 'via a 2 µg/mL intermediate' },
    { name: 'IL-15', stockConc: 100, stockUnit: 'µg/mL', finalConc: 10, finalUnit: 'ng/mL', duration: '60 min', note: 'via 25 µg/mL intermediate' },
    { name: 'R848 + poly(I:C)', stockConc: 1, stockUnit: 'mg/mL', finalConc: 3, finalUnit: 'µg/mL', duration: '60 min', note: 'R848 3 µg/mL + poly(I:C) 10 µg/mL' },
    { name: 'aCD3/CD28', stockConc: 0.5, stockUnit: 'mg/mL', finalConc: 2, finalUnit: 'µg/mL', duration: '60 min', note: 'aCD3 + aCD28' },
    { name: 'CpG ODN', stockConc: 5, stockUnit: 'mg/mL', finalConc: 1, finalUnit: 'µg/mL', duration: '60 min', note: '' },
    { name: 'IL-3', stockConc: 0.2, stockUnit: 'mg/mL', finalConc: 5, finalUnit: 'ng/mL', duration: '60 min', note: '' },
    { name: 'Unstim (vehicle)', stockConc: null, stockUnit: '', finalConc: 0, finalUnit: '—', duration: '60 min', note: 'vehicle / media control' }
  ];
  const STIM_UNIT_FACTOR = { 'mg/mL': 1e6, 'µg/mL': 1e3, 'ug/mL': 1e3, 'ng/mL': 1, 'pg/mL': 1e-3, 'U/µL': 1e3, 'U/uL': 1e3, 'U/mL': 1, 'mM': 1e3, 'µM': 1, 'uM': 1, 'nM': 1e-3 };
  const STIM_COLORS = ['#4c78d8', '#e4572e', '#17a398', '#9a6fd6', '#e0a000', '#d6567f', '#5aa02c', '#8a8d93'];
  const ROWS8 = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  const STIM_TFIELDS = ['name', 'stockConc', 'stockUnit', 'finalConc', 'finalUnit', 'duration', 'note'];

  function uid() { return 's' + Math.random().toString(36).slice(2, 8); }

  function stimCfg(rec) {
    if (!rec.stim) rec.stim = {
      modality: 'cite5', hashMethod: 'totalseqC', dualHash: true,
      cellsPerWell: 300000, cellConc: 3e6, wellVolCells: 100, doseVol: 50, foldStim: 3,
      deadVol: 5, extraPct: 10,
      treatments: [cloneStim(STIM_LIB[0]), cloneStim(STIM_LIB[3]), cloneStim(STIM_LIB[2]), cloneStim(STIM_LIB[7])],
      sampleIds: [], layout: 'stimRowSampleCol', plates: []
    };
    const cfg = rec.stim;
    // migrate older configs: durations used to be a separate section
    cfg.treatments.forEach((t) => { if (t.duration === undefined) t.duration = (cfg.timepoints && cfg.timepoints[0] ? cfg.timepoints[0].name : ''); });
    return cfg;
  }
  function cloneStim(s) { return { id: uid(), name: s.name, stockConc: s.stockConc, stockUnit: s.stockUnit, finalConc: s.finalConc, finalUnit: s.finalUnit, duration: s.duration || '', note: s.note || '' }; }

  function stimPlanSamples() {
    let samples = [];
    try { const c = computePooling(); samples = (c && c.samples) || []; } catch (e) { samples = []; }
    return samples.map((s) => ({ sampleId: '' + s.sampleId, patientId: '' + (s.patientId || ''), lineage: s.lineage || '' }));
  }

  // Build plates automatically from the chosen layout (durations are per-treatment).
  function stimAutoLayout(cfg) {
    const samples = cfg.sampleIds.slice();
    const T = cfg.treatments; const htoC = (n) => 'HTO' + n; const plates = [];
    if (cfg.layout === 'stimRowSampleCol') {
      const chunks = []; for (let i = 0; i < Math.max(1, samples.length); i += 12) chunks.push(samples.slice(i, i + 12));
      chunks.forEach((chunk, ci) => {
        const wells = {};
        T.forEach((t, ri) => { if (ri > 7) return; chunk.forEach((sid, cci) => {
          const w = ROWS8[ri] + (cci + 1);
          wells[w] = { sampleId: sid, treatmentId: t.id, htoRow: cfg.dualHash ? htoC(ri + 1) : null, htoCol: cfg.dualHash ? htoC(100 + ci * 12 + cci + 1) : null, hto: cfg.dualHash ? null : htoC(ci + 1) };
        }); });
        plates.push({ id: uid(), name: 'Plate' + (chunks.length > 1 ? ' ' + (ci + 1) : ''), layoutRole: 'stimRows', plateHTO: null, wells: wells });
      });
    } else if (cfg.layout === 'platePerStim') {
      let pn = 0;
      T.forEach((t) => { const wells = {}; pn++;
        samples.forEach((sid, i) => { if (i > 95) return; const w = ROWS8[i % 8] + (Math.floor(i / 8) + 1); wells[w] = { sampleId: sid, treatmentId: t.id, htoRow: null, htoCol: null, hto: htoC(pn) }; });
        plates.push({ id: uid(), name: t.name + (t.duration ? ' · ' + t.duration : ''), treatmentId: t.id, layoutRole: 'onePerPlate', plateHTO: htoC(pn), wells: wells });
      });
    }
    return plates;
  }

  // -------- Reagent calculations (3x convention, per-treatment bulk + dilution) -----
  function stimReagents(cfg) {
    const wellsByTreatment = {}; let totalWells = 0; const wellsBySample = {};
    (cfg.plates || []).forEach((p) => Object.keys(p.wells || {}).forEach((w) => {
      const cell = p.wells[w]; if (!cell || !cell.treatmentId) return;
      wellsByTreatment[cell.treatmentId] = (wellsByTreatment[cell.treatmentId] || 0) + 1;
      if (cell.sampleId) wellsBySample[cell.sampleId] = (wellsBySample[cell.sampleId] || 0) + 1;
      totalWells++;
    }));
    const ex = 1 + (cfg.extraPct || 0) / 100;
    const base = (c, u) => (c == null ? null : c * (STIM_UNIT_FACTOR[u] || 1));
    const strips = cfg.treatments.map((t) => {
      const nWells = wellsByTreatment[t.id] || 0;
      const doseTotal = nWells * cfg.doseVol * ex + (nWells > 0 ? cfg.deadVol * Math.ceil(nWells / 8) : 0);
      const bulkVol = Math.max(0, Math.ceil(doseTotal / 50) * 50);
      const fb = base(t.finalConc, t.finalUnit), sb = base(t.stockConc, t.stockUnit);
      let stockUL = null, interNeeded = false;
      if (fb != null && sb && sb > 0) { stockUL = bulkVol * (cfg.foldStim * fb) / sb; if (stockUL > 0 && stockUL < 1) interNeeded = true; }
      const r10UL = (stockUL != null) ? Math.max(0, bulkVol - stockUL) : bulkVol;
      return { name: t.name, nWells: nWells, bulkVol: bulkVol, foldConc: fb != null ? (cfg.foldStim * t.finalConc) : null, foldUnit: t.finalUnit, stockUL: stockUL, r10UL: r10UL, interNeeded: interNeeded, note: t.note };
    });
    const cellRows = Object.keys(wellsBySample).map((sid) => { const nW = wellsBySample[sid]; const vol = nW * cfg.wellVolCells * ex; const cells = (vol / 1000) * cfg.cellConc; return { sampleId: sid, nWells: nW, volUL: Math.round(vol), cells: Math.round(cells) }; });
    const fcBlockUL = totalWells * 5 * ex;
    const hashUL = totalWells * (cfg.hashMethod === 'hashmax' ? 20 : 7) * ex;
    const csBufferUL = totalWells * (cfg.modality === 'flex' ? (300 * 2 + 100) : 0) * ex;
    const r10Total = strips.reduce((a, s) => a + s.r10UL, 0);
    return { totalWells: totalWells, strips: strips, cellRows: cellRows, fcBlockUL: Math.round(fcBlockUL), hashUL: Math.round(hashUL), csBufferUL: Math.round(csBufferUL), r10Total: Math.round(r10Total) };
  }

  function stimTreatmentColor(cfg, tid) { const i = cfg.treatments.findIndex((t) => t.id === tid); return STIM_COLORS[(i < 0 ? 7 : i) % STIM_COLORS.length]; }
  function stimTreatmentName(cfg, tid) { const t = cfg.treatments.find((x) => x.id === tid); return t ? t.name : ''; }
  function stimAbbr(name) { return String(name || '').replace(/\s*\(.*\)/, '').split(/[\s+/]/)[0].slice(0, 6); }

  // Small clickable info icon that toggles an inline note (replaces the old colored boxes)
  function stimInfo(text) { return '<span class="stim-i-wrap"><button type="button" class="stim-i" title="More info" aria-label="More info">i</button><span class="stim-info-pop" hidden>' + text + '</span></span>'; }

  // -------- Plate map rendering --------
  function stimHtoDisp(cell, plate) { return (cell.htoRow || cell.htoCol) ? ((cell.htoRow || '') + (cell.htoCol ? '/' + cell.htoCol : '')) : (cell.hto || (plate && plate.plateHTO) || ''); }

  // Work out which labels are shared across a whole row / column / plate so they can be
  // hoisted onto the headers (or above the plate) instead of repeating in every well.
  function stimPlateSummarize(cfg, plate) {
    const wells = plate.wells; const keys = Object.keys(wells).filter((w) => wells[w]);
    const uniform = (arr, f) => { let v, set = false; for (let i = 0; i < arr.length; i++) { const val = f(wells[arr[i]]); if (val == null || val === '') return null; if (!set) { v = val; set = true; } else if (val !== v) return null; } return set ? v : null; };
    const rows = {}, cols = {};
    keys.forEach((w) => { const r = w[0], c = w.slice(1); (rows[r] = rows[r] || []).push(w); (cols[c] = cols[c] || []).push(w); });
    const allRowsU = (f) => Object.keys(rows).length > 0 && Object.keys(rows).every((r) => uniform(rows[r], f) != null);
    const allColsU = (f) => Object.keys(cols).length > 0 && Object.keys(cols).every((c) => uniform(cols[c], f) != null);
    const fT = (c) => c.treatmentId, fS = (c) => c.sampleId;
    const pTreat = uniform(keys, fT), pSamp = uniform(keys, fS), pHTO = plate.plateHTO || uniform(keys, (c) => stimHtoDisp(c, plate));
    let rowField = null, colField = null;
    const treatPlace = pTreat ? 'plate' : allRowsU(fT) ? 'row' : allColsU(fT) ? 'col' : 'well';
    if (treatPlace === 'row') rowField = 'treatment'; if (treatPlace === 'col') colField = 'treatment';
    let sampPlace = 'well';
    if (pSamp) sampPlace = 'plate';
    else if (allRowsU(fS) && rowField == null) { sampPlace = 'row'; rowField = 'sample'; }
    else if (allColsU(fS) && colField == null) { sampPlace = 'col'; colField = 'sample'; }
    const rowLabel = {}, colLabel = {};
    if (rowField) Object.keys(rows).forEach((r) => { const v = uniform(rows[r], rowField === 'treatment' ? fT : fS); rowLabel[r] = v == null ? '' : (rowField === 'treatment' ? stimTreatmentName(cfg, v) : v); });
    if (colField) Object.keys(cols).forEach((c) => { const v = uniform(cols[c], colField === 'treatment' ? fT : fS); colLabel[c] = v == null ? '' : (colField === 'treatment' ? stimTreatmentName(cfg, v) : v); });
    return { pTreat: pTreat ? stimTreatmentName(cfg, pTreat) : null, pSamp: pSamp || null, pHTO: pHTO || null, rowField: rowField, colField: colField, rowLabel: rowLabel, colLabel: colLabel, wellShowTreat: treatPlace === 'well', wellShowSample: sampPlace === 'well', wellShowHTO: !pHTO };
  }

  function stimPlateMapHTML(cfg, plate, pi, editable) {
    const cols = 12; const sm = stimPlateSummarize(cfg, plate);
    const chips = [];
    if (sm.pTreat) chips.push('<span class="stim-chip">' + esc(sm.pTreat) + '</span>');
    if (sm.pSamp) chips.push('<span class="stim-chip">sample ' + esc(sm.pSamp) + '</span>');
    if (sm.pHTO) chips.push('<span class="stim-chip hto">HTO ' + esc(sm.pHTO) + '</span>');
    let h = '<div class="stim-plate"><div class="stim-plate-head"><strong>' + esc(plate.name || ('Plate ' + (pi + 1))) + '</strong>'
      + chips.join('') + (editable ? ' <button class="btn tiny" data-stim-delplate="' + pi + '">remove</button>' : '') + '</div>';
    h += '<table class="stim-grid"><thead><tr><th class="stim-corner"></th>';
    for (let c = 1; c <= cols; c++) {
      const lbl = sm.colField && sm.colLabel[c] ? '<span class="hdr-lbl" title="' + escAttr(sm.colLabel[c]) + '">' + esc(sm.colField === 'treatment' ? stimAbbr(sm.colLabel[c]) : sm.colLabel[c]) + '</span>' : '';
      h += '<th' + (editable ? ' class="stim-hdr" data-stim-col="' + pi + '|' + c + '" title="Click to edit this whole column"' : '') + '>' + c + lbl + '</th>';
    }
    h += '</tr></thead><tbody>';
    ROWS8.forEach((r) => {
      const rlbl = sm.rowField && sm.rowLabel[r] ? '<span class="hdr-lbl" title="' + escAttr(sm.rowLabel[r]) + '">' + esc(sm.rowField === 'treatment' ? stimAbbr(sm.rowLabel[r]) : sm.rowLabel[r]) + '</span>' : '';
      h += '<tr><th' + (editable ? ' class="stim-hdr" data-stim-row="' + pi + '|' + r + '" title="Click to edit this whole row"' : '') + '>' + r + rlbl + '</th>';
      for (let c = 1; c <= cols; c++) {
        const w = r + c; const cell = plate.wells[w];
        if (!cell) { h += '<td class="stim-well empty"' + (editable ? ' data-stim-well="' + pi + '|' + w + '"' : '') + '></td>'; continue; }
        const col = stimTreatmentColor(cfg, cell.treatmentId);
        const htoTxt = stimHtoDisp(cell, plate);
        const title = (cell.sampleId || '') + ' · ' + stimTreatmentName(cfg, cell.treatmentId) + (htoTxt ? ' · ' + htoTxt : '');
        let inner = '';
        if (sm.wellShowSample) inner += '<span class="sw-s">' + esc(cell.sampleId || '—') + '</span>';
        if (sm.wellShowTreat) inner += '<span class="sw-t">' + esc(stimAbbr(stimTreatmentName(cfg, cell.treatmentId))) + '</span>';
        if (sm.wellShowHTO && htoTxt) inner += '<span class="sw-h' + ((sm.wellShowSample || sm.wellShowTreat) ? '' : ' big') + '">' + esc(htoTxt) + '</span>';
        if (!inner) inner = '<span class="sw-dot">•</span>';
        h += '<td class="stim-well"' + (editable ? ' data-stim-well="' + pi + '|' + w + '"' : '') + ' title="' + escAttr(title) + '" style="background:' + col + '22;border-left:3px solid ' + col + '">' + inner + '</td>';
      }
      h += '</tr>';
    });
    h += '</tbody></table></div>';
    return h;
  }

  function stimTreatOptions(cfg, sel) { return cfg.treatments.map((t) => '<option value="' + escAttr(t.id) + '"' + (sel === t.id ? ' selected' : '') + '>' + esc(t.name) + '</option>').join(''); }
  function stimSampleOptions(cfg, sel) { return '<option value="">— (empty)</option>' + cfg.sampleIds.map((s) => '<option value="' + escAttr(s) + '"' + (sel === s ? ' selected' : '') + '>' + esc(s) + '</option>').join(''); }

  // Static editor panel shown to the right of each editable plate
  function stimEditorHTML(cfg, pi) {
    return '<div class="stim-plate-editor" data-ed="' + pi + '">'
      + '<div class="spe-title" id="speTitle-' + pi + '">Click a well to edit it</div>'
      + '<label class="spe-f">Sample<select class="spe-s">' + stimSampleOptions(cfg, '') + '</select></label>'
      + '<label class="spe-f">Stimulus<select class="spe-t">' + stimTreatOptions(cfg, (cfg.treatments[0] || {}).id) + '</select></label>'
      + '<label class="spe-f">HTO' + (cfg.dualHash ? ' (row)' : '') + '<input class="spe-h" placeholder="e.g. HTO1"></label>'
      + (cfg.dualHash ? '<label class="spe-f">HTO (column)<input class="spe-h2" placeholder="e.g. HTO101"></label>' : '')
      + '<div class="spe-btns"><button class="btn tiny primary spe-set">Set well</button> <button class="btn tiny spe-clear">Clear well</button></div>'
      + '<div class="spe-btns"><button class="btn tiny spe-row">→ Apply to whole row</button> <button class="btn tiny spe-col">↓ Apply to whole column</button></div>'
      + '<div class="spe-hint">Select a well, set its values, then <em>Set well</em> — or use <em>Apply to whole row/column</em> to fill a line at once. You can also click a row letter or column number on the plate.</div>'
      + '</div>';
  }

  // -------- Plan: the stim designer --------
  function renderStimDesign() {
    const host = $('#stimContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Stim design</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    const cfg = stimCfg(rec);
    const planSamples = stimPlanSamples();

    const modInfo = cfg.modality === 'flex'
      ? 'Flex v2: cells are fixed, intracellularly stained (InTraSeq F′), then multiplexed by Flex Sample Barcode (probe + barcode-oligo hyb). Hashtags (HashMax-Combi, 20 µL/well after a 5 µL Fc block) encode the stim condition; the Flex barcode encodes the sample. Demux = Flex barcode × HTO.'
      : "5' CITE-seq: live cells are stained with TotalSeq-C after a 5 µL Fc block (10 min, ice) then the tag mix (30 min, ice). With dual hashtagging each well carries two HTOs (e.g. a row HTO for the stim and a column HTO for the sample) and you demultiplex on the HTO pair; with one HTO per plate/pool you demultiplex by genotype.";
    const layoutInfo = cfg.layout === 'platePerStim'
      ? 'One plate per stim treatment: all selected samples fill each plate and the whole plate gets one hashtag. Pool the plates and demultiplex by plate-HTO + genotype — ideal when patients are unique (e.g. a 70-sample run, one plate per treatment, or the IDVax pool-per-stim scheme).'
      : 'Stims as rows, samples as columns: one plate holds up to 12 samples across the columns with each treatment on its own row; more than 12 samples spill onto additional plates. With dual hashtagging the row HTO encodes the stim and the column HTO the sample.';

    let h = '<h2>Stim design <span class="who">' + esc(rec.name || '') + '</span></h2>';
    h += '<p class="who">Lay out an in-vitro stimulation: pick the readout and hashtag method, the treatments (each with its own duration), which samples to use, and how they fill the plate(s). The plate map, reagents and pooling update as you go.</p>';

    // 1. Modality + hash
    h += '<details class="stim-sec" open><summary>1 · Modality &amp; hashtagging ' + stimInfo(modInfo) + '</summary><div class="stim-sec-body">';
    h += '<div class="bx-row"><label>Readout modality <select id="stimMod">'
      + '<option value="cite5"' + (cfg.modality === 'cite5' ? ' selected' : '') + ">5' CITE-seq (TotalSeq-C)</option>"
      + '<option value="flex"' + (cfg.modality === 'flex' ? ' selected' : '') + '>10X Flex v2 (fixed)</option>'
      + '</select></label>';
    h += ' <label>Hashtag method <select id="stimHash">'
      + '<option value="totalseqC"' + (cfg.hashMethod === 'totalseqC' ? ' selected' : '') + '>TotalSeq-C HTOs</option>'
      + '<option value="hashmax"' + (cfg.hashMethod === 'hashmax' ? ' selected' : '') + '>HashMax-Combi plate</option>'
      + '</select></label>';
    h += ' <label class="who"><input type="checkbox" id="stimDual"' + (cfg.dualHash ? ' checked' : '') + '> Dual hashtag (two HTOs/well)</label></div>';
    h += '</div></details>';

    // 2. Treatments (borderless grid; duration is a column)
    h += '<details class="stim-sec" open><summary>2 · Treatments &amp; durations <span class="who">' + cfg.treatments.length + '</span></summary><div class="stim-sec-body">';
    h += '<div class="grid-scroll stim-scroll"><table class="sample-grid stim-input-grid"><thead><tr>'
      + '<th>Stimulus</th><th>Stock</th><th>unit</th><th>Final</th><th>unit</th><th>Duration</th><th>Notes</th><th></th></tr></thead><tbody>';
    cfg.treatments.forEach((t, i) => {
      const cell = (f, val, w, num) => '<td><input class="stim-t" data-i="' + i + '" data-f="' + f + '"' + (num ? ' type="number" step="any"' : '') + ' value="' + escAttr(val == null ? '' : val) + '" style="width:' + w + ';min-width:0"></td>';
      h += '<tr>' + cell('name', t.name, '12em') + cell('stockConc', t.stockConc, '5.5em', true) + cell('stockUnit', t.stockUnit, '5em')
        + cell('finalConc', t.finalConc, '5.5em', true) + cell('finalUnit', t.finalUnit, '5em') + cell('duration', t.duration, '6.5em') + cell('note', t.note, '15em')
        + '<td class="row-actions-cell"><button type="button" class="row-remove" data-stim-delt="' + i + '" title="Remove">×</button></td></tr>';
    });
    h += '</tbody></table></div>';
    h += '<div class="bx-row" style="margin-top:8px"><select id="stimAddLib">' + STIM_LIB.map((s) => '<option value="' + escAttr(s.name) + '">' + esc(s.name) + '</option>').join('') + '</select> <button class="btn ghost" id="stimAddT">+ Add from library</button> <button class="btn ghost" id="stimAddCustom">+ Blank row</button> <span class="who">Paste a block from Excel into any cell to fill multiple rows.</span></div>';
    h += '</div></details>';

    // 3. Samples (condensed scrollable checkbox table)
    const nSel = cfg.sampleIds.length;
    h += '<details class="stim-sec" open><summary>3 · Samples <span class="who">' + nSel + ' selected</span></summary><div class="stim-sec-body">';
    if (!planSamples.length) h += '<p class="who">No samples in the pooling plan yet — add them in Plan experiment, or type IDs below.</p>';
    else {
      const allOn = planSamples.every((s) => cfg.sampleIds.indexOf(s.sampleId) >= 0);
      h += '<div class="grid-scroll stim-scroll"><table class="sample-grid stim-samp-grid"><thead><tr>'
        + '<th class="stim-ck"><input type="checkbox" id="stimSelAll"' + (allOn ? ' checked' : '') + ' title="Select all"></th>'
        + '<th>Sample ID</th><th>Patient</th><th>Lineage</th></tr></thead><tbody>';
      planSamples.forEach((s) => {
        const on = cfg.sampleIds.indexOf(s.sampleId) >= 0;
        h += '<tr class="stim-samp-row' + (on ? ' on' : '') + '"><td class="stim-ck"><input type="checkbox" class="stim-samp" data-s="' + escAttr(s.sampleId) + '"' + (on ? ' checked' : '') + '></td>'
          + '<td class="stim-samp-id">' + esc(s.sampleId) + '</td><td>' + esc(s.patientId || '—') + '</td><td>' + esc(s.lineage || '—') + '</td></tr>';
      });
      h += '</tbody></table></div>';
    }
    h += '<div class="bx-row" style="margin-top:8px"><input id="stimManualSamp" placeholder="add sample IDs, comma-separated" style="width:20em"> <button class="btn ghost" id="stimAddSamp">Add</button></div>';
    h += '</div></details>';

    // 4. Layout + plates (static editor beside each plate)
    h += '<details class="stim-sec" open><summary>4 · Plate layout &amp; map ' + stimInfo(layoutInfo) + '</summary><div class="stim-sec-body">';
    h += '<div class="bx-row"><label>Layout <select id="stimLayout">'
      + '<option value="stimRowSampleCol"' + (cfg.layout === 'stimRowSampleCol' ? ' selected' : '') + '>Stims as rows, samples as columns</option>'
      + '<option value="platePerStim"' + (cfg.layout === 'platePerStim' ? ' selected' : '') + '>One plate per stim treatment (one HTO / plate)</option>'
      + '</select></label> <button class="btn primary" id="stimGenPlates">Generate plate map</button> <button class="btn ghost" id="stimAddPlate">+ Blank plate</button></div>';
    if (!(cfg.plates || []).length) h += '<p class="empty">No plates yet — pick samples and treatments, then <strong>Generate plate map</strong>.</p>';
    else cfg.plates.forEach((p, pi) => { h += '<div class="stim-plate-wrap">' + stimPlateMapHTML(cfg, p, pi, true) + stimEditorHTML(cfg, pi) + '</div>'; });
    h += '</div></details>';

    // 5. Reagents
    const rg = stimReagents(cfg);
    h += '<details class="stim-sec" open><summary>5 · Reagents &amp; supplies <span class="who">' + rg.totalWells + ' wells</span></summary><div class="stim-sec-body">';
    h += '<div class="bx-row stim-params"><label class="who">Cells/well <input class="stim-p" data-f="cellsPerWell" type="number" value="' + escAttr(cfg.cellsPerWell) + '"></label>'
      + ' <label class="who">Plating conc (cells/mL) <input class="stim-p" data-f="cellConc" type="number" value="' + escAttr(cfg.cellConc) + '"></label>'
      + ' <label class="who">Cells vol/well (µL) <input class="stim-p" data-f="wellVolCells" type="number" value="' + escAttr(cfg.wellVolCells) + '"></label>'
      + ' <label class="who">Dose/well (µL) <input class="stim-p" data-f="doseVol" type="number" value="' + escAttr(cfg.doseVol) + '"></label>'
      + ' <label class="who">Fold <input class="stim-p" data-f="foldStim" type="number" value="' + escAttr(cfg.foldStim) + '"></label>'
      + ' <label class="who">Dead/tube (µL) <input class="stim-p" data-f="deadVol" type="number" value="' + escAttr(cfg.deadVol) + '"></label>'
      + ' <label class="who">Overage % <input class="stim-p" data-f="extraPct" type="number" value="' + escAttr(cfg.extraPct) + '"></label></div>';
    h += '<h4 style="margin:10px 0 4px">Stim bulks (' + cfg.foldStim + '×)</h4><div style="overflow:auto"><table class="cost-table"><thead><tr><th>Stimulus</th><th class="num">Wells</th><th class="num">Bulk vol (µL)</th><th class="num">' + cfg.foldStim + '× conc</th><th class="num">Stock (µL)</th><th class="num">R10 (µL)</th><th>Notes</th></tr></thead><tbody>'
      + rg.strips.map((s) => '<tr><td>' + esc(s.name) + '</td><td class="num">' + s.nWells + '</td><td class="num">' + (s.bulkVol || '—') + '</td><td class="num">' + (s.foldConc != null ? (Math.round(s.foldConc * 1000) / 1000 + ' ' + esc(s.foldUnit)) : '—') + '</td><td class="num"' + (s.interNeeded ? ' style="color:#b26a00"' : '') + '>' + (s.stockUL != null ? (Math.round(s.stockUL * 10) / 10) : '—') + '</td><td class="num">' + (s.r10UL ? Math.round(s.r10UL) : '—') + '</td><td class="who">' + esc(s.note || '') + (s.interNeeded ? ' ⚠ stock <1 µL — use an intermediate dilution' : '') + '</td></tr>').join('')
      + '</tbody></table></div>';
    h += '<h4 style="margin:10px 0 4px">Cells per sample</h4><div style="overflow:auto"><table class="cost-table"><thead><tr><th>Sample</th><th class="num">Wells</th><th class="num">Vol @ conc (µL)</th><th class="num">Cells needed</th></tr></thead><tbody>'
      + rg.cellRows.map((c) => '<tr><td>' + esc(c.sampleId) + '</td><td class="num">' + c.nWells + '</td><td class="num">' + c.volUL + '</td><td class="num">' + fmtNseq(c.cells) + '</td></tr>').join('')
      + '</tbody></table></div>';
    h += '<h4 style="margin:10px 0 4px">Staining / hashing</h4><table class="cost-table"><tbody>'
      + '<tr><td>Fc block (5 µL/well)</td><td class="num">' + rg.fcBlockUL + ' µL</td></tr>'
      + '<tr><td>' + (cfg.hashMethod === 'hashmax' ? 'Hash plate (20 µL/well)' : 'TotalSeq-C tag mix (7 µL/well)') + '</td><td class="num">' + rg.hashUL + ' µL</td></tr>'
      + (rg.csBufferUL ? '<tr><td>CS buffer (washes + resuspend)</td><td class="num">' + rg.csBufferUL + ' µL</td></tr>' : '')
      + '<tr><td>R10 for stim dilutions (total)</td><td class="num">' + rg.r10Total + ' µL</td></tr>'
      + '</tbody></table>';
    h += '</div></details>';

    // 6. Pooling after stim
    h += '<details class="stim-sec" open><summary>6 · Pooling after stim</summary><div class="stim-sec-body">' + stimPoolingHTML(cfg, rg) + '</div></details>';

    host.innerHTML = h;
    stimWire(host, rec, cfg, planSamples);
  }

  function stimPoolingHTML(cfg, rg) {
    const nPlates = (cfg.plates || []).length;
    const htoSet = {}; (cfg.plates || []).forEach((p) => Object.keys(p.wells).forEach((w) => { const c = p.wells[w]; if (!c) return; if (c.htoRow) htoSet[c.htoRow] = 1; if (c.htoCol) htoSet[c.htoCol] = 1; if (c.hto) htoSet[c.hto] = 1; if (p.plateHTO) htoSet[p.plateHTO] = 1; }));
    const nHTO = Object.keys(htoSet).length;
    const totalCells = rg.cellRows.reduce((a, c) => a + c.cells, 0);
    const recov = Math.round(totalCells * 0.5);
    const loadPer = cfg.modality === 'flex' ? 1e6 : 1.2e6;
    const chans = recov ? Math.max(1, Math.ceil(recov / loadPer)) : 0;
    let demux;
    if (cfg.layout === 'platePerStim') demux = 'Each plate carries one hashtag; pool the plates together and demultiplex by <strong>plate-HTO × genotype</strong> (works when patients are unique per plate).';
    else if (cfg.dualHash) demux = 'Each well carries a <strong>row HTO</strong> (stim) and a <strong>column HTO</strong> (sample); demultiplex on the <strong>HTO pair</strong>.';
    else demux = 'Single HTO per plate; demultiplex that plate by <strong>genotype</strong>.';
    let h = '<div class="summary-grid">'
      + '<div class="summary-card"><span class="sc-num">' + rg.totalWells + '</span><span class="sc-lbl">stim wells</span></div>'
      + '<div class="summary-card"><span class="sc-num">' + nPlates + '</span><span class="sc-lbl">plates</span></div>'
      + '<div class="summary-card"><span class="sc-num">' + nHTO + '</span><span class="sc-lbl">hashtags</span></div>'
      + '<div class="summary-card"><span class="sc-num">' + fmtNseq(recov) + '</span><span class="sc-lbl">~cells recovered</span></div>'
      + '<div class="summary-card"><span class="sc-num">' + chans + '</span><span class="sc-lbl">' + (cfg.modality === 'flex' ? 'Flex GEM wells' : "5' channels") + '</span></div>'
      + '</div>';
    h += '<p class="who" style="margin-top:6px">' + demux + ' Estimated recovery is a rough ~50% of plated cells; load ' + (cfg.modality === 'flex' ? '~1M/GEM well (Flex)' : "~1.2M/5' channel") + '.</p>';
    return h;
  }

  // -------- event wiring for the designer --------
  function stimWire(host, rec, cfg, planSamples) {
    const save = () => Store.saveExperiment(rec);
    const rerender = () => { save(); renderStimDesign(); };
    const q = (s) => host.querySelector(s); const qa = (s) => host.querySelectorAll(s);
    const selh = (id, f) => { const e = q('#' + id); if (e) e.addEventListener('change', () => { cfg[f] = e.value; rerender(); }); };
    selh('stimMod', 'modality'); selh('stimHash', 'hashMethod'); selh('stimLayout', 'layout');
    { const d = q('#stimDual'); if (d) d.addEventListener('change', () => { cfg.dualHash = d.checked; rerender(); }); }
    // info icons
    qa('.stim-i').forEach((b) => b.addEventListener('click', (e) => { e.preventDefault(); const pop = b.parentNode.querySelector('.stim-info-pop'); if (pop) pop.hidden = !pop.hidden; }));
    // treatments
    qa('.stim-t').forEach((el) => el.addEventListener('input', () => { const t = cfg.treatments[+el.dataset.i]; let v = el.value; if (['stockConc', 'finalConc'].indexOf(el.dataset.f) >= 0) v = (v === '' ? null : parseFloat(v)); t[el.dataset.f] = v; save(); }));
    qa('.stim-t').forEach((el) => el.addEventListener('paste', (e) => stimTreatPaste(e, el, cfg, rerender)));
    qa('button[data-stim-delt]').forEach((b) => b.addEventListener('click', () => { cfg.treatments.splice(+b.dataset.stimDelt, 1); rerender(); }));
    { const b = q('#stimAddT'); if (b) b.addEventListener('click', () => { const nm = q('#stimAddLib').value; const s = STIM_LIB.find((x) => x.name === nm) || STIM_LIB[0]; cfg.treatments.push(cloneStim(s)); rerender(); }); }
    { const b = q('#stimAddCustom'); if (b) b.addEventListener('click', () => { cfg.treatments.push({ id: uid(), name: 'New stim', stockConc: null, stockUnit: 'µg/mL', finalConc: null, finalUnit: 'µg/mL', duration: '', note: '' }); rerender(); }); }
    // samples
    qa('.stim-samp').forEach((el) => el.addEventListener('change', () => { const s = el.dataset.s; if (el.checked) { if (cfg.sampleIds.indexOf(s) < 0) cfg.sampleIds.push(s); } else { cfg.sampleIds = cfg.sampleIds.filter((x) => x !== s); } rerender(); }));
    { const a = q('#stimSelAll'); if (a) a.addEventListener('change', () => { cfg.sampleIds = a.checked ? planSamples.map((s) => s.sampleId) : []; rerender(); }); }
    { const b = q('#stimAddSamp'); if (b) b.addEventListener('click', () => { const v = (q('#stimManualSamp').value || '').split(',').map((x) => x.trim()).filter(Boolean); v.forEach((x) => { if (cfg.sampleIds.indexOf(x) < 0) cfg.sampleIds.push(x); }); rerender(); }); }
    // params
    qa('.stim-p').forEach((el) => el.addEventListener('input', () => { cfg[el.dataset.f] = parseFloat(el.value) || 0; save(); renderStimDesign(); }));
    // plates
    { const b = q('#stimGenPlates'); if (b) b.addEventListener('click', () => { if (cfg.plates && cfg.plates.length && !confirm('Regenerate the plate map from the current layout? Manual well edits will be replaced.')) return; cfg.plates = stimAutoLayout(cfg); rerender(); }); }
    { const b = q('#stimAddPlate'); if (b) b.addEventListener('click', () => { cfg.plates = cfg.plates || []; cfg.plates.push({ id: uid(), name: 'Plate ' + (cfg.plates.length + 1), wells: {}, plateHTO: null }); rerender(); }); }
    qa('button[data-stim-delplate]').forEach((b) => b.addEventListener('click', () => { cfg.plates.splice(+b.dataset.stimDelplate, 1); rerender(); }));
    // plate map: well + header selection -> populate the static editor
    qa('.stim-well[data-stim-well]').forEach((el) => el.addEventListener('click', () => stimSelectWell(host, cfg, el.dataset.stimWell)));
    qa('th[data-stim-row]').forEach((el) => el.addEventListener('click', () => { const p = el.dataset.stimRow.split('|'); stimSelectWell(host, cfg, p[0] + '|' + p[1] + '1', 'row ' + p[1]); }));
    qa('th[data-stim-col]').forEach((el) => el.addEventListener('click', () => { const p = el.dataset.stimCol.split('|'); stimSelectWell(host, cfg, p[0] + '|A' + p[1], 'column ' + p[1]); }));
    // editor buttons
    qa('.stim-plate-editor').forEach((ed) => {
      const pi = +ed.dataset.ed; const plate = cfg.plates[pi]; if (!plate) return;
      const read = () => { const s = ed.querySelector('.spe-s').value, t = ed.querySelector('.spe-t').value, hh = ed.querySelector('.spe-h').value, h2el = ed.querySelector('.spe-h2'), h2 = h2el ? h2el.value : null; return { sampleId: s, treatmentId: t, htoRow: cfg.dualHash ? (hh || null) : null, htoCol: cfg.dualHash ? (h2 || null) : null, hto: cfg.dualHash ? null : (hh || null) }; };
      const selWell = () => ed.dataset.well;
      ed.querySelector('.spe-set').addEventListener('click', () => { const w = selWell(); if (!w) { alert('Click a well on the plate first.'); return; } plate.wells[w] = read(); rerender(); });
      ed.querySelector('.spe-clear').addEventListener('click', () => { const w = selWell(); if (!w) return; delete plate.wells[w]; rerender(); });
      ed.querySelector('.spe-row').addEventListener('click', () => { const w = selWell(); if (!w) { alert('Click a well (or a row letter) on the plate first.'); return; } const r = w[0]; const v = read(); for (let c = 1; c <= 12; c++) plate.wells[r + c] = Object.assign({}, v); rerender(); });
      ed.querySelector('.spe-col').addEventListener('click', () => { const w = selWell(); if (!w) { alert('Click a well (or a column number) on the plate first.'); return; } const c = w.slice(1); const v = read(); ROWS8.forEach((r) => plate.wells[r + c] = Object.assign({}, v)); rerender(); });
    });
  }

  // Multi-row Excel paste into the treatments grid
  function stimTreatPaste(e, el, cfg, rerender) {
    const text = (e.clipboardData || window.clipboardData).getData('text');
    if (!text || (text.indexOf('\t') < 0 && text.indexOf('\n') < 0)) return; // single value: default paste
    e.preventDefault();
    const grid = text.replace(/\r/g, '').replace(/\n+$/, '').split('\n').map((l) => l.split('\t'));
    const r0 = +el.dataset.i, c0 = STIM_TFIELDS.indexOf(el.dataset.f);
    grid.forEach((line, ri) => {
      const r = r0 + ri;
      while (cfg.treatments.length <= r) cfg.treatments.push({ id: uid(), name: '', stockConc: null, stockUnit: '', finalConc: null, finalUnit: '', duration: '', note: '' });
      line.forEach((val, ci) => {
        const fi = c0 + ci; if (fi < 0 || fi >= STIM_TFIELDS.length) return;
        const f = STIM_TFIELDS[fi]; let v = val.trim();
        if (f === 'stockConc' || f === 'finalConc') v = (v === '' ? null : parseFloat(v));
        cfg.treatments[r][f] = v;
      });
    });
    rerender();
  }

  // Select a well and load it into that plate's static editor
  function stimSelectWell(host, cfg, key, lineLabel) {
    const parts = key.split('|'); const pi = +parts[0], w = parts[1]; const plate = cfg.plates[pi]; if (!plate) return;
    const ed = host.querySelector('.stim-plate-editor[data-ed="' + pi + '"]'); if (!ed) return;
    ed.dataset.well = w;
    const cell = plate.wells[w] || { sampleId: '', treatmentId: (cfg.treatments[0] || {}).id, htoRow: null, htoCol: null, hto: null };
    ed.querySelector('.spe-s').value = cell.sampleId || '';
    if (cell.treatmentId) ed.querySelector('.spe-t').value = cell.treatmentId;
    ed.querySelector('.spe-h').value = cell.htoRow || cell.hto || '';
    const h2 = ed.querySelector('.spe-h2'); if (h2) h2.value = cell.htoCol || '';
    const title = ed.querySelector('.spe-title');
    if (title) title.innerHTML = 'Editing <strong>' + esc(plate.name || 'plate') + ' · well ' + esc(w) + '</strong>' + (lineLabel ? ' — use <em>Apply to whole ' + esc(lineLabel) + '</em>' : '');
    // highlight
    const tbl = ed.parentNode.querySelector('.stim-grid');
    if (tbl) { tbl.querySelectorAll('.stim-well.sel').forEach((x) => x.classList.remove('sel')); const cellEl = tbl.querySelector('[data-stim-well="' + pi + '|' + w + '"]'); if (cellEl) cellEl.classList.add('sel'); }
  }

  // -------- Record: as-run stim log --------
  function renderStimRecord() {
    const host = $('#recStimContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Stim</h2><p class="empty">Select a project and experiment first.</p>'; return; }
    const cfg = rec.stim;
    if (!cfg || !(cfg.plates || []).length) { host.innerHTML = '<h2>Stim</h2><p class="empty">Design the stim first in Plan → Stim design.</p>'; return; }
    stimCfg(rec);
    cfg.record = cfg.record || { date: '', operator: '', notes: '', deviations: '' };
    const save = () => Store.saveExperiment(rec);
    let h = '<h2>Stim — as run <span class="who">' + esc(rec.name || '') + '</span></h2>';
    h += '<div class="bx-row"><label>Date <input id="stimRecDate" type="date" value="' + escAttr(cfg.record.date || '') + '"></label> <label>Operator <input id="stimRecOp" value="' + escAttr(cfg.record.operator || '') + '" style="width:8em"></label></div>';
    h += '<p class="who">Modality: <strong>' + (cfg.modality === 'flex' ? '10X Flex v2' : "5' CITE-seq") + '</strong> · hashtags: <strong>' + (cfg.hashMethod === 'hashmax' ? 'HashMax-Combi' : 'TotalSeq-C') + (cfg.dualHash ? ' (dual)' : '') + '</strong> · ' + cfg.plates.length + ' plate(s), ' + cfg.treatments.length + ' treatment(s).</p>';
    cfg.plates.forEach((p, pi) => { h += stimPlateMapHTML(cfg, p, pi, false); });
    h += '<h3 style="margin-top:16px">Notes &amp; deviations</h3>';
    h += '<textarea id="stimRecNotes" rows="3" style="width:100%" placeholder="what actually happened…">' + esc(cfg.record.notes || '') + '</textarea>';
    h += '<textarea id="stimRecDev" rows="2" style="width:100%;margin-top:6px" placeholder="deviations from plan…">' + esc(cfg.record.deviations || '') + '</textarea>';
    host.innerHTML = h;
    const bind = (id, f) => { const e = host.querySelector('#' + id); if (e) e.addEventListener('input', () => { cfg.record[f] = e.value; save(); }); };
    bind('stimRecDate', 'date'); bind('stimRecOp', 'operator'); bind('stimRecNotes', 'notes'); bind('stimRecDev', 'deviations');
  }

  // -------- Review: read-only stim summary --------
  function renderStimReview() {
    const host = $('#revStimContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Stim</h2><p class="empty">Select a project and experiment first.</p>'; return; }
    const cfg = rec.stim;
    if (!cfg || !(cfg.plates || []).length) { host.innerHTML = '<h2>Stim</h2><p class="empty">No stim designed for this experiment.</p>'; return; }
    stimCfg(rec);
    const rg = stimReagents(cfg);
    let h = '<h2>Stim <span class="who">' + esc(rec.name || '') + '</span></h2>';
    h += '<p class="who">Modality <strong>' + (cfg.modality === 'flex' ? '10X Flex v2' : "5' CITE-seq") + '</strong> · hashtags <strong>' + (cfg.hashMethod === 'hashmax' ? 'HashMax-Combi' : 'TotalSeq-C') + (cfg.dualHash ? ' (dual)' : '') + '</strong></p>';
    h += stimPoolingHTML(cfg, rg);
    h += '<h3 style="margin-top:16px">Treatments</h3><table class="cost-table"><thead><tr><th>Stimulus</th><th class="num">Final</th><th>Duration</th><th class="num">Wells</th></tr></thead><tbody>'
      + cfg.treatments.map((t) => { const nW = rg.strips.find((s) => s.name === t.name); return '<tr><td>' + esc(t.name) + '</td><td class="num">' + (t.finalConc != null ? t.finalConc + ' ' + esc(t.finalUnit) : '—') + '</td><td>' + esc(t.duration || '—') + '</td><td class="num">' + (nW ? nW.nWells : 0) + '</td></tr>'; }).join('')
      + '</tbody></table>';
    h += '<h3 style="margin-top:16px">Plate maps</h3>';
    cfg.plates.forEach((p, pi) => { h += stimPlateMapHTML(cfg, p, pi, false); });
    h += '<h3 style="margin-top:16px">Demultiplexing key <span class="who">(sample × condition × HTO)</span></h3>';
    const keyRows = [];
    cfg.plates.forEach((p) => Object.keys(p.wells).sort().forEach((w) => { const c = p.wells[w]; if (!c || !c.sampleId) return; const hto = (c.htoRow || '') + (c.htoCol ? '/' + c.htoCol : '') + (c.hto || '') + (p.plateHTO && !c.hto ? p.plateHTO : ''); keyRows.push([p.name, w, c.sampleId, stimTreatmentName(cfg, c.treatmentId), hto]); }));
    h += '<div style="overflow:auto"><table class="cost-table"><thead><tr><th>Plate</th><th>Well</th><th>Sample</th><th>Stim</th><th>HTO</th></tr></thead><tbody>'
      + keyRows.slice(0, 400).map((r) => '<tr>' + r.map((x) => '<td>' + esc(x) + '</td>').join('') + '</tr>').join('')
      + '</tbody></table></div>' + (keyRows.length > 400 ? '<p class="who">… ' + (keyRows.length - 400) + ' more wells</p>' : '');
    host.innerHTML = h;
  }


  // Consolidated hashtag matrix from the Batch Day entry: one row per pool, one column
  // per modality (Unsort CITE-seq, ASAP, Sort 1, Sort 2…), each cell the HTO# used, with
  // the reagent chemistry (TSC = TotalSeq-C for 5'/sort; TSA = TotalSeq-A for ASAP).
  function buildHtoMatrixHTML(rec) {
    const bd = (rec && rec.worksheets && rec.worksheets.batchday) || {};
    const hasData = (arr) => arr && arr.some((x) => x && (String(x.hto == null ? '' : x.hto).trim() || String(x.tube == null ? '' : x.tube).trim()));
    const cols = [];
    if (bd.cite && hasData(bd.cite.htoU)) cols.push({ label: 'Unsort CITE-seq', reagent: 'TSC', arr: bd.cite.htoU });
    if (bd.cite && hasData(bd.cite.htoA)) cols.push({ label: 'ASAP', reagent: 'TSA', arr: bd.cite.htoA });
    (bd.sortStains || []).forEach((st, si) => { if (hasData(st.hto)) cols.push({ label: 'Sort ' + (si + 1), reagent: 'TSC', arr: st.hto }); });
    if (!cols.length) return '';
    const nRows = cols.reduce((m, c) => Math.max(m, c.arr.length), 0);
    const cell = (x) => { if (!x) return '—'; const h = String(x.hto == null ? '' : x.hto).trim(), tube = String(x.tube == null ? '' : x.tube).trim(); if (!h && !tube) return '—'; return (h ? 'HTO ' + esc(h) : '') + (tube ? ' <span class="who">(' + esc(tube) + ')</span>' : ''); };
    let html = '<div style="overflow:auto"><table class="cost-table"><thead><tr><th>Pool</th>'
      + cols.map((c) => '<th>' + esc(c.label) + ' <span class="who">' + c.reagent + '</span></th>').join('') + '</tr></thead><tbody>';
    for (let i = 0; i < nRows; i++) html += '<tr><td><strong>Pool ' + (i + 1) + '</strong></td>' + cols.map((c) => '<td>' + cell(c.arr[i]) + '</td>').join('') + '</tr>';
    html += '</tbody></table></div><p class="who">Each column is the hashtag set used for that modality on batch day. <strong>TSC</strong> = TotalSeq-C (5′ CITE-seq / sort) · <strong>TSA</strong> = TotalSeq-A (ASAP). Entered on Record → Batch Day Entry (CITE-seq &amp; Sort sections).</p>';
    return html;
  }

  function renderReviewDesign() {
    const host = $('#revDesignContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Experimental design</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    const snap = rec.snapshot;
    if (!snap || !snap.batches || !snap.batches.length) { host.innerHTML = '<h2>Experimental design</h2><p class="empty">Build a plan first (Plan experiment \u2192 Build), then the summary appears here.</p>'; return; }
    const ws = rec.worksheets || {}, lib = ws.library || {}, bd = ws.batchday || {};
    const fmtN = (n) => (n == null || n === '') ? '\u2014' : Number(n).toLocaleString();
    const ARM_LABEL = { unsort5: "5' unsort", sort5: "5' sort", asap3: 'ASAP' };
    const ARM_LOADKEY = { unsort5: 'unsort', sort5: 'sort', asap3: 'asap' };
    const ARM_LIBS = { unsort5: ['GEX', 'ADT', 'TCR', 'BCR'], sort5: ['GEX', 'ADT'], asap3: ['ATAC', 'ADT', 'HTO'] };
    const arms = (snap.arms || []).filter((a) => ARM_LABEL[a]);

    const allSamples = []; const subjSet = {};
    snap.batches.forEach((b) => (b.samples || []).forEach((s) => { allSamples.push(s); if (s.patientId) subjSet[s.patientId] = 1; }));
    const nSamples = allSamples.length, nSubjects = Object.keys(subjSet).length || nSamples, nPools = snap.batches.length;
    let nSuper = 1; snap.batches.forEach((b) => { if (b.superPool != null) nSuper = Math.max(nSuper, b.superPool + 1); });

    let planned = { unsort: 0, sort: 0, asap: 0 };
    try { const c = computePooling(); planned = laneOverridesFromCost((c.samples || []).length, (c.poolRes && c.poolRes.nPools) || nPools, c.samples) || planned; } catch (e) { /* */ }
    const loadRows = (arm) => ((lib.loading && lib.loading[ARM_LOADKEY[arm]]) || []).filter((r) => r.some((c) => String(c || '') !== ''));
    const lanesOf = (arm) => loadRows(arm).length || planned[ARM_LOADKEY[arm]] || 0;
    const totalLanes = arms.reduce((a, arm) => a + lanesOf(arm), 0);
    const nLibs = arms.reduce((a, arm) => a + lanesOf(arm) * ARM_LIBS[arm].length, 0);
    const cellsLoaded = (arm) => loadRows(arm).reduce((a, r) => a + (parseFloat(String(r[4]).replace(/[^0-9.]/g, '')) || 0), 0);

    const card = (n, l) => '<div class="rev-card"><div class="rev-card-n">' + esc(String(n)) + '</div><div class="rev-card-l">' + esc(l) + '</div></div>';
    const step = (n, l) => '<div class="rev-step"><div class="rev-step-n">' + esc(String(n)) + '</div><div class="rev-step-l">' + esc(l) + '</div></div>';

    let html = '<h2>Experimental design <span class="who">' + esc(rec.name || '') + ' \u00b7 ' + esc(rec.experimentId || '') + '</span></h2>';
    html += '<p class="who">A read-only summary of this experiment, built from the plan and the recorded bench data.</p>';

    html += '<div class="rev-cards">' + card(arms.map((a) => ARM_LABEL[a]).join(' + ') || '\u2014', 'Modalities') + card(nSubjects, 'Subjects') + card(nSamples, 'Samples') + card(nPools, 'Genetic pools') + (nSuper > 1 ? card(nSuper, 'Super-pools') : '') + card(totalLanes, '10x lanes') + card(nLibs, 'Libraries') + '</div>';

    html += '<h3 style="margin-top:20px">Experiment flow</h3>';
    html += '<div class="rev-flow">' + step(nSamples, 'samples') + '<div class="rev-arrow">\u2192</div>' + step(nPools, 'genetic pools') + '<div class="rev-arrow">\u2192</div>' + step(totalLanes, '10x lanes') + '<div class="rev-arrow">\u2192</div>' + step(nLibs, 'libraries') + '</div>';

    html += '<h3 style="margin-top:20px">Estimated cells recovered <span class="who">(rough estimate)</span></h3>';
    html += '<p class="who">Cells loaded is summed from the recorded 10x loading (where entered). Recovered is a rough estimate at ~65% of loaded; use your own lane-recovery figures for precision.</p>';
    html += '<div style="overflow:auto"><table class="cost-table"><thead><tr><th>Modality</th><th class="num">Cells loaded</th><th class="num">~Cells recovered (est.)</th></tr></thead><tbody>';
    let totLoad = 0, totRec = 0;
    arms.forEach((arm) => { const cl = cellsLoaded(arm); const rc = Math.round(cl * 0.65); totLoad += cl; totRec += rc; html += '<tr><td>' + esc(ARM_LABEL[arm]) + '</td><td class="num">' + (cl ? fmtN(cl) : '\u2014') + '</td><td class="num">' + (cl ? '~' + fmtN(rc) : '\u2014') + '</td></tr>'; });
    html += '<tr style="font-weight:600;background:#f3f6fa"><td>Total</td><td class="num">' + (totLoad ? fmtN(totLoad) : '\u2014') + '</td><td class="num">' + (totLoad ? '~' + fmtN(totRec) : '\u2014') + '</td></tr></tbody></table></div>';

    html += '<h3 style="margin-top:20px">Libraries generated</h3>';
    html += '<div style="overflow:auto"><table class="cost-table"><thead><tr><th>Modality</th><th>Library types</th><th class="num"># lanes</th><th class="num"># libraries</th></tr></thead><tbody>'
      + arms.map((arm) => '<tr><td>' + esc(ARM_LABEL[arm]) + '</td><td>' + ARM_LIBS[arm].join(', ') + '</td><td class="num">' + lanesOf(arm) + '</td><td class="num">' + (lanesOf(arm) * ARM_LIBS[arm].length) + '</td></tr>').join('')
      + '<tr style="font-weight:600;background:#f3f6fa"><td>Total</td><td></td><td class="num">' + totalLanes + '</td><td class="num">' + nLibs + '</td></tr>'
      + '</tbody></table></div>';

    html += '<h3 style="margin-top:20px">Lanes loaded</h3>';
    arms.forEach((arm) => {
      const rows = loadRows(arm), n = lanesOf(arm);
      html += '<h4 style="margin:10px 0 4px">' + esc(ARM_LABEL[arm]) + ' <span class="who">\u2014 ' + n + ' lane' + (n === 1 ? '' : 's') + '</span></h4>';
      if (rows.length) html += '<div style="overflow:auto"><table class="cost-table"><thead><tr><th>Chip</th><th class="num">Lane</th><th>Population loaded</th><th>Tube</th><th class="num">Cells loaded</th><th>Notes</th></tr></thead><tbody>' + rows.map((r) => '<tr><td>' + esc(r[0] || '') + '</td><td class="num">' + esc(r[1] || '') + '</td><td>' + esc(r[2] || '') + '</td><td>' + esc(r[3] || '') + '</td><td class="num">' + (r[4] ? fmtN(parseFloat(String(r[4]).replace(/[^0-9.]/g, '')) || 0) : '\u2014') + '</td><td class="who">' + esc(r[5] || '') + '</td></tr>').join('') + '</tbody></table></div>';
      else html += '<p class="who">Planned ' + n + ' lanes \u2014 loading not yet recorded (Record \u2192 Library prep entry \u2192 10x loading).</p>';
    });

    const htoByPool = {}; snap.batches.forEach((b) => { if (b.hto != null) htoByPool[b.pool] = b.hto; });
    html += '<h3 style="margin-top:20px">Hashtags (HTOs) per pool</h3>';
    html += '<div style="overflow:auto"><table class="cost-table"><thead><tr><th>Pool</th><th>HTO</th><th class="num"># samples</th><th>Samples</th></tr></thead><tbody>'
      + snap.batches.map((b) => '<tr><td>Pool ' + esc(b.pool) + '</td><td>' + (htoByPool[b.pool] != null ? 'TotalSeqC HTO ' + esc(htoByPool[b.pool]) : '\u2014') + '</td><td class="num">' + (b.samples || []).length + '</td><td class="who">' + (b.samples || []).map((s) => esc(s.sampleId)).join(', ') + '</td></tr>').join('')
      + '</tbody></table></div>';
    { const m = buildHtoMatrixHTML(rec); if (m) html += '<h3 style="margin-top:20px">Hashtags used per pool &amp; modality <span class="who">(as run \u2014 from Batch Day entry)</span></h3>' + m; }

    html += '<h3 style="margin-top:20px">Sample \u2192 pool \u2192 library map</h3>';
    html += '<p class="who">Each genetic pool is hashtag-labeled and co-loaded with its super-pool into the 10x lanes for each modality; those lanes generate the library types below (samples are demultiplexed computationally by hashtag + genotype).</p>';
    html += '<div class="rev-tree">';
    snap.batches.forEach((b) => {
      html += '<div class="rev-tree-pool"><div class="rev-tree-head">Pool ' + esc(b.pool) + (htoByPool[b.pool] != null ? ' <span class="who">\u00b7 HTO ' + esc(htoByPool[b.pool]) + '</span>' : '') + (b.superPool != null ? ' <span class="who">\u00b7 super-pool ' + esc(b.superPool + 1) + '</span>' : '') + '</div>';
      html += '<div class="rev-tree-samples">' + (b.samples || []).map((s) => '<span class="rev-pill">' + esc(s.sampleId) + '</span>').join('') + '</div>';
      html += '<div class="rev-tree-libs">\u2192 ' + (arms.map((arm) => '<strong>' + esc(ARM_LABEL[arm]) + '</strong>: ' + ARM_LIBS[arm].join(', ')).join(' &nbsp;\u00b7&nbsp; ') || '\u2014') + '</div></div>';
    });
    html += '</div>';

    host.innerHTML = html;
  }

  function renderReview(id) {
    if (id === 'rev-design') { renderReviewDesign(); return; }
    if (id === 'rev-stim') { renderStimReview(); return; }
    if (id === 'rev-data') { renderReviewData(); return; }
    if (id === 'rev-sort') { renderReviewSort(); return; }
    if (id === 'rev-counts') { renderReviewCounts(); return; }
    if (id === 'rev-kits') { renderReviewKits(); return; }
    if (id === 'rev-worksheets') { renderReviewWorksheets(); return; }
    if (id === 'rev-libstatus') { renderLibStatus('revLibStatusContent', false); return; }
    if (id === 'rev-notes') { renderNotesReview(); return; }
    const s = REV_STUBS[id]; if (s) stubPage(s[0], s[1], s[2]);
  }
  // Counts summary: cells per sample at each stage (Cellaca counts by purpose),
  // the worksheet loading counts, and how the pools ended up.
  function renderReviewCounts() {
    const host = $('#revCountsContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Counts</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    const fmtN = (n) => (n == null || n === '') ? '\u2014' : Number(n).toLocaleString();
    let body = '';

    // 1) Cellaca counts \u2014 one row per count: identifier, count, viability, count type
    const list = rec.cellacaCountsList || [];
    if (list.length) {
      const noMap = (function () { try { return sampleNoMap().byId; } catch (e) { return {}; } })();
      const dispNo = (c) => (c.sampleId && noMap[c.sampleId] != null) ? noMap[c.sampleId] : (c.sampleNo != null && c.sampleNo !== '' ? c.sampleNo : '');
      const ordered = list.slice().sort((a, b) => (Number(dispNo(a)) || 999) - (Number(dispNo(b)) || 999)
        || String(a.tubeLabel || '').localeCompare(String(b.tubeLabel || '')) || String(a.purpose || '').localeCompare(String(b.purpose || '')));
      const rows = ordered.map((c) => { const dn = dispNo(c);
        return '<tr><td>' + esc(c.tubeLabel || c.sampleId || '') + (dn !== '' ? ' <span class="who">#' + esc(dn) + '</span>' : '') + '</td>'
        + '<td class="num">' + (c.live != null ? fmtN(c.live) : '\u2014') + '</td>'
        + '<td class="num">' + (c.viability != null ? c.viability + '%' : '\u2014') + '</td>'
        + '<td>' + esc(c.purpose || '') + '</td>'
        + '<td class="who">' + esc(c.notes || '') + '</td></tr>'; }).join('');
      body += '<h3>Cellaca counts <span class="who">(live cells/mL)</span></h3>'
        + '<table class="cost-table"><thead><tr><th>Sample / tube</th><th class="num">Count (cells/mL)</th><th class="num">Viability</th><th>Count type</th><th>Notes</th></tr></thead><tbody>' + rows + '</tbody></table>';
    }

    // 2) Worksheet loading counts (the counting-calculation tables)
    const ws = rec.worksheets || {};
    ['batchday', 'library'].forEach((type) => { const w = ws[type]; if (!w) return; const cfg = WORKSHEET_CFG[type];
      const rws = (w.counts || []).filter((r) => r.some((c) => c !== ''));
      if (rws.length) body += '<h3 style="margin-top:20px">' + esc(cfg.title) + ' \u2014 counting calculations</h3><div style="overflow:auto"><table class="cost-table"><thead><tr>' + cfg.countCols.map((c) => '<th>' + esc(c) + '</th>').join('') + '</tr></thead><tbody>' + rws.map((r) => '<tr>' + cfg.countCols.map((c, ci) => '<td>' + esc(r[ci] || '') + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
    });

    // 3) How the pools ended up (from the saved pooling snapshot)
    const snap = rec.snapshot;
    if (snap && snap.batches && snap.batches.length) {
      const cps = snap.poolContributionPerSample != null ? snap.poolContributionPerSample : snap.cellsPerSample;
      let pr = ''; snap.batches.forEach((b) => { const n = (b.samples || []).length;
        pr += '<tr><td>Pool ' + esc(b.pool) + '</td><td class="num">' + n + '</td><td class="num">' + (cps ? fmtN(n * cps) : '\u2014') + '</td><td class="who">' + (b.samples || []).map((s) => esc(s.sampleId)).join(', ') + '</td></tr>'; });
      body += '<h3 style="margin-top:20px">Per pool <span class="who">(from the pooling plan)</span></h3>'
        + '<p class="who">Target cells / pool = samples \u00d7 cells pooled per sample' + (cps ? ' (' + fmtN(cps) + ')' : '') + '.</p>'
        + '<table class="cost-table"><thead><tr><th>Pool</th><th class="num"># samples</th><th class="num">Target cells pooled</th><th>Samples</th></tr></thead><tbody>' + pr + '</tbody></table>';
    }

    host.innerHTML = '<h2>Counts <span class="who">' + esc(rec.name || '') + '</span></h2>' + (body || '<p class="empty">No counts yet. Upload Cellaca counts (Record \u2192 Cellaca counts) and enter worksheet counts (Record \u2192 Batch Day / Library Prep Entry).</p>');
  }
  function renderReviewKits() {
    const host = $('#revKitsContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Kit and supply usage</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    const ws = rec.worksheets || {};
    let kitRows = '';
    ['batchday', 'library'].forEach((type) => { const w = ws[type]; if (!w) return;
      (w.kits || []).forEach((k) => { if (k.lot || k.rxns || k.notes) kitRows += '<tr><td>' + esc(WORKSHEET_CFG[type].title) + '</td><td>' + esc(k.kit) + '</td><td class="who">' + esc(k.pn || '') + '</td><td>' + esc(k.lot || '') + '</td><td class="num">' + esc(k.rxns || '') + '</td><td class="who">' + esc(k.notes || '') + '</td></tr>'; });
    });
    const bd = ws.batchday || {};
    const htoHtml = buildHtoMatrixHTML(rec);
    host.innerHTML = '<h2>Kit and supply usage <span class="who">' + esc(rec.name || '') + '</span></h2>'
      + '<h3>Recorded 10X kit lots &amp; rxns used</h3>'
      + (kitRows ? '<table class="cost-table"><thead><tr><th>Worksheet</th><th>10X kit</th><th>PN</th><th>Lot #</th><th class="num">Rxns used</th><th>Notes</th></tr></thead><tbody>' + kitRows + '</tbody></table>' : '<p class="empty">No kit lots recorded yet. Enter them on Record \u2192 Batch Day / Library Prep Entry.</p>')
      + (htoHtml ? '<h3 style="margin-top:16px">Hashtags used per pool &amp; modality</h3>' + htoHtml : '')
      + '<p class="who" style="margin-top:10px">Planned reagent quantities &amp; cost are on Plan \u2192 Reagents &amp; cost.</p>';
  }
  // ===== General notes: rich-text editor (Record) + read-only view (Review) =====
  function renderNotes() {
    const host = $('#recNotesContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>General notes</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    const b = (cmd, label, style, title) => '<button type="button" class="nt-btn" data-cmd="' + cmd + '"' + (style ? ' style="' + style + '"' : '') + ' title="' + escAttr(title || '') + '">' + label + '</button>';
    const toolbar =
        '<select class="nt-block" title="Paragraph style"><option value="P">Normal text</option><option value="H1">Heading 1</option><option value="H2">Heading 2</option><option value="H3">Heading 3</option></select>'
      + '<span class="nt-sep"></span>'
      + b('bold', 'B', 'font-weight:700', 'Bold (Ctrl+B)')
      + b('italic', '<em>I</em>', '', 'Italic (Ctrl+I)')
      + b('underline', '<u>U</u>', '', 'Underline (Ctrl+U)')
      + b('strikeThrough', '<s>S</s>', '', 'Strikethrough')
      + '<span class="nt-sep"></span>'
      + '<label class="nt-swatch" title="Text color"><span class="nt-swatch-a">A</span><input type="color" class="nt-fore" value="#1e1533"></label>'
      + '<label class="nt-swatch nt-swatch-hl" title="Highlight color"><span>A</span><input type="color" class="nt-back" value="#fff3a3"></label>'
      + '<span class="nt-sep"></span>'
      + b('insertUnorderedList', '\u2022 List', '', 'Bulleted list')
      + b('insertOrderedList', '1. List', '', 'Numbered list')
      + b('outdent', '\u2b0d', '', 'Decrease list level (Shift+Tab)')
      + b('indent', '\u2b0e', '', 'Increase list level (Tab)')
      + '<span class="nt-sep"></span>'
      + b('justifyLeft', '\u2591\u2261', 'letter-spacing:-2px', 'Align left')
      + b('justifyCenter', '\u2261\u2591', 'letter-spacing:-2px', 'Align center')
      + '<span class="nt-sep"></span>'
      + '<button type="button" class="nt-btn" id="ntLink" title="Insert / edit link">\uD83D\uDD17</button>'
      + b('removeFormat', 'Clear', '', 'Clear formatting');
    host.innerHTML = '<h2>General notes <span class="who">' + esc(rec.name || '') + '</span></h2>'
      + '<p class="step-hint">Rich-text notes for this experiment \u2014 headings, lists (Tab / Shift+Tab to change level), text colors and highlights. Changes save automatically and show on Review \u2192 General notes.</p>'
      + '<div class="nt-toolbar">' + toolbar + '</div>'
      + '<div id="ntEditor" class="nt-editor" contenteditable="true" spellcheck="true"></div>'
      + '<div class="row-actions" style="margin-top:8px"><button class="btn primary" id="ntSave">Save notes</button> <span id="ntStatus" class="muted"></span></div>';
    const ed = $('#ntEditor'); if (!ed) return; ed.innerHTML = rec.notesHtml || '';
    try { document.execCommand('styleWithCSS', false, true); } catch (e) { /* older browsers */ }

    // Track the last selection inside the editor so colours/links still apply after a
    // toolbar control (e.g. the native colour picker) briefly takes focus away.
    let savedRange = null;
    const saveSel = () => { const s = window.getSelection(); if (s && s.rangeCount && ed.contains(s.anchorNode)) savedRange = s.getRangeAt(0).cloneRange(); };
    const restoreSel = () => { if (savedRange) { const s = window.getSelection(); s.removeAllRanges(); s.addRange(savedRange); } };
    ['keyup', 'mouseup', 'blur'].forEach((ev) => ed.addEventListener(ev, saveSel));

    const setStatus = (t) => { const st = $('#ntStatus'); if (st) st.textContent = t; };
    const persist = () => { rec.notesHtml = ed.innerHTML; rec.notesUpdated = new Date().toISOString().slice(0, 16).replace('T', ' '); Store.saveExperiment(rec); };
    let saveTimer = null; const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => { persist(); setStatus(' Saved.'); }, 800); };
    const exec = (cmd, val) => { ed.focus(); restoreSel(); try { document.execCommand(cmd, false, val || null); } catch (e) { /* */ } saveSoon(); };

    host.querySelectorAll('.nt-btn').forEach((btn) => btn.addEventListener('mousedown', (e) => { e.preventDefault(); exec(btn.dataset.cmd); }));
    const blockSel = host.querySelector('.nt-block');
    if (blockSel) blockSel.addEventListener('change', () => { exec('formatBlock', '<' + blockSel.value + '>'); blockSel.selectedIndex = 0; });
    const fore = host.querySelector('.nt-fore'); if (fore) fore.addEventListener('input', () => { ed.focus(); restoreSel(); document.execCommand('foreColor', false, fore.value); saveSoon(); });
    const back = host.querySelector('.nt-back'); if (back) back.addEventListener('input', () => { ed.focus(); restoreSel(); if (!document.execCommand('hiliteColor', false, back.value)) document.execCommand('backColor', false, back.value); saveSoon(); });
    const link = $('#ntLink'); if (link) link.addEventListener('mousedown', (e) => { e.preventDefault(); ed.focus(); restoreSel(); const url = prompt('Link URL:', 'https://'); if (url) document.execCommand('createLink', false, url); saveSoon(); });

    // Tab / Shift+Tab changes the list (or block) level instead of leaving the editor.
    ed.addEventListener('keydown', (e) => { if (e.key === 'Tab') { e.preventDefault(); document.execCommand(e.shiftKey ? 'outdent' : 'indent'); saveSoon(); } });
    ed.addEventListener('input', () => { setStatus(' Editing\u2026'); saveSoon(); });
    ed.addEventListener('blur', persist);
    const save = $('#ntSave'); if (save) save.addEventListener('click', () => { persist(); setStatus(' Saved.'); });
  }
  function renderNotesReview() {
    const host = $('#revNotesContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>General notes</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    host.innerHTML = '<h2>General notes <span class="who">' + esc(rec.name || '') + '</span></h2>'
      + (rec.notesUpdated ? '<p class="who">Last updated ' + esc(rec.notesUpdated) + '</p>' : '')
      + (rec.notesHtml ? '<div class="nt-view">' + rec.notesHtml + '</div>' : '<p class="empty">No notes yet. Add them on Record \u2192 General notes.</p>');
  }

  // ===== Library status tracker: one row per library (grouped by modality -> type),
  // pulling in Qubit + TapeStation conc/traces, with editable status/cycles and a
  // repeatable "attempts" log for libraries prepped more than once. =====
  const LIB_ARM_TYPES = {
    "5' unsort": ['GEX', 'ADT', 'TCR', 'BCR'],
    'ASAP': ['ATAC', 'ADT', 'HTO'],
    "5' sort": ['GEX', 'ADT', 'TCR', 'BCR']
  };
  const LIB_STATUSES = ['In progress', 'Good', 'Needs re-prep'];
  function libStatusRows(rec) {
    // present arms from the plan + any arms/types seen in TapeStation
    const arms = []; const byArm = {};
    let lanes = { unsort: 0, asap: 0, sort: 0 };
    try { const c = computePooling(); lanes = laneOverridesFromCost(c.samples.length, (c.poolRes && c.poolRes.nPools) || 0, c.samples) || lanes; } catch (e) { /* */ }
    const addArm = (a) => { if (!byArm[a]) { byArm[a] = []; arms.push(a); } };
    if (lanes.unsort > 0) addArm("5' unsort");
    if (lanes.asap > 0) addArm('ASAP');
    if (lanes.sort > 0) addArm("5' sort");
    arms.forEach((a) => { (LIB_ARM_TYPES[a] || []).forEach((t) => { if (byArm[a].indexOf(t) < 0) byArm[a].push(t); }); });
    // fold in any TapeStation-tagged (arm,type) not already listed
    (rec.tapestation || []).forEach((run) => (run.wells || []).forEach((w) => { if (w.arm && w.sampleType) { addArm(w.arm); if (byArm[w.arm].indexOf(w.sampleType) < 0) byArm[w.arm].push(w.sampleType); } }));
    return { arms: arms, byArm: byArm };
  }
  const LIB_PREFIX = { "5' unsort": 'U', 'ASAP': 'A', "5' sort": 'S' };
  const PREFIX_ARM = { U: "5' unsort", A: 'ASAP', S: "5' sort", C: "5' unsort" };
  // ---- Canonical library identity, used across the whole site ----
  function normLibId(s) { return String(s || '').toUpperCase().replace(/[-/]?CSP/g, '').replace(/\s+/g, ''); }
  // Strip a trailing prep-round suffix (e.g. "U2-ADT-2" -> "U2-ADT"). Library types never end
  // in "-<digit>", so this only removes a round tag some IDs still carry from the old model.
  function baseLibId(s) { return String(s || '').replace(/-\d+\s*$/, ''); }
  // Parse a library id out of any label ("ASAP A1-ATAC", "5' unsort U1-GEX", "U1-ADT/CSP-2", "A1-ATAC")
  function parseLibId(s) {
    const str = String(s || '').replace(/-\d+\s*$/, '');   // drop any prep-round suffix first
    const m = str.match(/([A-Za-z])\s*(\d+)-(.+?)\s*$/);   // prefix + lane + type (type may contain / - ( ))
    if (!m) return null;
    const prefix = m[1].toUpperCase(), lane = Number(m[2]), type = m[3].trim();
    return { prefix: prefix, lane: lane, type: type, arm: PREFIX_ARM[prefix] || '', id: prefix + lane + '-' + type };
  }
  // The library id for a TapeStation well: prefer its tags, fall back to its Full ID / name.
  function tsWellLibId(w) {
    const p = LIB_PREFIX[w.arm];
    if (p && (w.sampleNo != null && w.sampleNo !== '') && w.sampleType) return p + w.sampleNo + '-' + w.sampleType;
    const parsed = parseLibId(w.name || w.description || ''); return parsed ? parsed.id : '';
  }
  // Ordered library-prep steps per library type (from the 10x protocols) for the progress bars.
  const STEP_TRACKS = {
    cDNA: ['GEM generation & barcoding', 'Post-GEM cleanup (Dynabeads)', 'cDNA amplification', 'cDNA cleanup (SPRI)', 'cDNA QC (Qubit / TapeStation)'],
    GEX: ['Fragmentation / ER / A-tail', 'Adaptor ligation', 'Sample index PCR', 'Library cleanup (double-sided SPRI)', 'Library QC (Qubit / TapeStation)'],
    'ADT/CSP': ['SPRI cleanup', 'Sample index PCR', 'Library cleanup', 'Library QC'],
    ADT: ['SPRI cleanup', 'Sample index PCR', 'Library cleanup', 'Library QC'],
    HTO: ['SPRI cleanup', 'Sample index PCR', 'Library cleanup', 'Library QC'],
    TCR: ['Target enrichment PCR 1', 'Target enrichment PCR 2', 'Enriched cDNA QC', 'Fragmentation / ER / A-tail', 'Adaptor ligation', 'Sample index PCR', 'Library cleanup', 'Library QC'],
    BCR: ['Target enrichment PCR 1', 'Target enrichment PCR 2', 'Enriched cDNA QC', 'Fragmentation / ER / A-tail', 'Adaptor ligation', 'Sample index PCR', 'Library cleanup', 'Library QC'],
    ATAC: ['GEM generation & barcoding', 'Post-GEM cleanup', 'Sample index PCR', 'Library cleanup', 'Library QC']
  };
  const STEP_TRACK_DEFAULT = ['SPRI cleanup', 'Sample index PCR', 'Library cleanup', 'Library QC'];
  function stepsFor(type) { return STEP_TRACKS[type] || STEP_TRACK_DEFAULT; }
  // Enumerate every individual library (per lane) grouped by modality -> type.
  function libStatusLibs(rec) {
    let lanes = { unsort: 0, asap: 0, sort: 0 };
    try { const c = computePooling(); lanes = laneOverridesFromCost(c.samples.length, (c.poolRes && c.poolRes.nPools) || 0, c.samples) || lanes; } catch (e) { /* */ }
    const laneCount = (arm) => arm === 'ASAP' ? (lanes.asap || 0) : (arm === "5' sort" ? (lanes.sort || 0) : (lanes.unsort || 0));
    const normType = (t) => String(t || '').toUpperCase().replace('/CSP', '').replace(/\s+/g, '');
    const canonType = (arm, t) => { const nt = normType(t); const std = (LIB_ARM_TYPES[arm] || []).filter((x) => normType(x) === nt)[0]; return std || t; };
    // arm -> type -> Set(laneNo), seeded from the plan then extended with actual data
    const armTypeLanes = {}; const armOrder = [];
    const ensure = (arm, type) => { if (armOrder.indexOf(arm) < 0) armOrder.push(arm); armTypeLanes[arm] = armTypeLanes[arm] || {}; if (!armTypeLanes[arm][type]) armTypeLanes[arm][type] = {}; return armTypeLanes[arm][type]; };
    // seed from the plan (standard types x plan lane count)
    Object.keys(LIB_ARM_TYPES).forEach((arm) => { const n = laneCount(arm); if (n > 0) LIB_ARM_TYPES[arm].forEach((type) => { const s = ensure(arm, type); for (let i = 1; i <= n; i++) s[i] = true; }); });
    // add every lane actually seen in TapeStation (same identity the upload assigned)
    (rec.tapestation || []).forEach((run) => (run.wells || []).forEach((w) => { const id = tsWellLibId(w); if (!id) return; const parsed = parseLibId(id); if (!parsed || !parsed.arm) return; ensure(parsed.arm, canonType(parsed.arm, parsed.type))[parsed.lane] = true; }));
    // add every lane seen in the Qubit tables (tube like U1-GEX / U1-ADT/CSP-2)
    const qt = (rec.worksheets && rec.worksheets.library && rec.worksheets.library.qubit) || {};
    if (qt && !Array.isArray(qt)) qubitReadKeys().forEach((t) => {
      const val = qt[t.key]; let rows = [];
      if (Array.isArray(val) && val.length && val[0] && typeof val[0] === 'object' && !Array.isArray(val[0])) { val.forEach((tb) => (tb.rows || []).forEach((r) => rows.push(r))); }
      else if (Array.isArray(val)) rows = val;
      rows.forEach((r) => { if (r && r[0]) { const parsed = parseLibId(r[0]); if (parsed && parsed.arm) ensure(parsed.arm, canonType(parsed.arm, parsed.type))[parsed.lane] = true; } });
    });

    const out = [];
    armOrder.forEach((arm) => {
      const pfx = LIB_PREFIX[arm] || (arm === 'ASAP' ? 'A' : arm === "5' sort" ? 'S' : 'U');
      // order types: standard library types first, then any extras, then cDNA products
      // (input cDNA, TCR cDNA, BCR cDNA) grouped together at the end of the arm
      const present = Object.keys(armTypeLanes[arm]);
      const libTypes = (LIB_ARM_TYPES[arm] || []).filter((t) => present.indexOf(t) >= 0);
      const cdnaTypes = present.filter((t) => isCdnaType(t));
      const extras = present.filter((t) => !isCdnaType(t) && libTypes.indexOf(t) < 0);
      const cdnaOrder = ['P', 'S', 'cDNA', 'TCR-c', 'BCR-c'];
      cdnaTypes.sort((a, b) => ((cdnaOrder.indexOf(a) + 1) || 99) - ((cdnaOrder.indexOf(b) + 1) || 99));
      const ordered = libTypes.concat(extras).concat(arm === 'ASAP' ? [] : cdnaTypes);
      const groups = ordered.map((type) => {
        const laneNos = Object.keys(armTypeLanes[arm][type]).map(Number).sort((a, b) => a - b);
        const libs = laneNos.map((i) => ({ arm: arm, type: type, laneNo: i, id: pfx + i + '-' + type, name: arm + ' ' + pfx + i + '-' + type }));
        return { arm: arm, type: type, libs: libs };
      }).filter((g) => g.libs.length);
      out.push({ arm: arm, pfx: pfx, groups: groups });
    });
    return out;
  }
  function renderLibStatus(hostId, editable) {
    const host = $('#' + hostId); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Library status</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    healTapestationTags(rec);   // relink any traces whose type got blanked on an older build
    rec.libStatus = rec.libStatus || {};
    const sections = libStatusLibs(rec);
    if (!sections.length) { host.innerHTML = '<h2>Library status</h2><p class="empty">Build a plan (and/or upload TapeStation) so libraries can be listed here.</p>'; return; }
    const normLib = normLibId;

    // ---- TapeStation index: normLibId|round -> { wells:[] } (keep wells so we can
    //      correct their conc for the recorded dilution + convert to ng/µL at render) ----
    const tsIdx = {};
    (rec.tapestation || []).forEach((run) => (run.wells || []).forEach((w) => {
      const derived = normLibId(baseLibId(tsWellLibId(w))); if (!derived) return;
      const rd = Number(w.round) || 1; const k = derived + '|' + rd;
      (tsIdx[k] || (tsIdx[k] = { wells: [] })).wells.push(Object.assign({}, w, { _run: run.runName, _date: run.savedAt }));
    }));
    const tsWellsFor = (lib, round) => (tsIdx[normLib(lib.id) + '|' + round] || { wells: [] }).wells;
    const tsImgsOf = (wells) => wells.filter((w) => w.imgFileId || w.imgKey || w.img);
    // TapeStation conc: trace pg/µL * dilution factor, converted to ng/µL
    const tsConcCorrOf = (wells) => wells.filter((w) => w.conc != null && String(w.conc).trim() !== '')
      .map((w) => { const n = parseFloat(w.conc); return isNaN(n) ? String(w.conc) : (Math.round((n * tsDilFactor(w.dilution) / 1000) * 100) / 100); });

    // ---- Qubit index (read the per-prep-round tables; tolerate the old flat format) ----
    const qt = (rec.worksheets && rec.worksheets.library && rec.worksheets.library.qubit) || {};
    const qAll = [];
    if (qt && !Array.isArray(qt)) qubitReadKeys().forEach((t) => {
      const val = qt[t.key]; let tables = [];
      if (Array.isArray(val) && val.length && val[0] && typeof val[0] === 'object' && !Array.isArray(val[0])) {
        tables = val.map((tb) => ({ round: Number(tb.round) || 1, rows: (tb.rows || []).map(qbRow) }));
      } else if (Array.isArray(val) && val.length && Array.isArray(val[0])) {
        const byRound = {}; val.forEach((r) => { const rd = Number(r[3]) || 1; (byRound[rd] = byRound[rd] || []).push([r[0] || '', '', '', r[1] || '', r[2] || '', '']); });
        tables = Object.keys(byRound).map(Number).sort((a, b) => a - b).map((rd) => ({ round: rd, rows: byRound[rd] }));
      }
      tables.forEach((tb) => (tb.rows || []).forEach((r) => { if (r && r[0]) qAll.push({ base: baseLibId(r[0]), round: Number(tb.round) || 1, indexId: r[1] || '', cycles: r[2] || '', dil: r[3] || '', conc: r[4] || '', notes: r[5] || '', stage: t.title }); }));
    });
    // Qubit conc (ng/µL) corrected for its recorded dilution
    const corrOne = (conc, dil) => { const n = parseFloat(conc); if (isNaN(n)) return ''; return Math.round(n * tsDilFactor(dil) * 100) / 100; };
    const qubitCorrForRound = (lib, round) => qAll.filter((q) => normLib(q.base) === normLib(lib.id) && Number(q.round) === Number(round)).map((q) => corrOne(q.conc, q.dil)).filter((x) => x !== '');
    // Amplification cycles for a library at a round (from the worksheet tables)
    const cyclesForRound = (lib, round) => Array.from(new Set(qAll.filter((q) => normLib(q.base) === normLib(lib.id) && Number(q.round) === Number(round) && String(q.cycles).trim() !== '').map((q) => q.cycles)));
    const roundsForLib = (lib) => { const rs = new Set([1]); const nid = normLib(lib.id); qAll.forEach((q) => { if (normLib(q.base) === nid) rs.add(Number(q.round) || 1); }); Object.keys(tsIdx).forEach((k) => { const p = k.split('|'); if (p[0] === nid) rs.add(Number(p[1])); }); const st = rec.libStatus[lib.id] || {}; Object.keys(st.rounds || {}).forEach((r) => rs.add(Number(r))); return Array.from(rs).sort((a, b) => a - b); };
    // 5' input cDNA qubit for a lane (from the 5' cDNA table), corrected for its dilution
    const cdnaCorrFor = (pfx, laneNo) => { const cands = [pfx + laneNo + '-P', pfx + laneNo + '-cDNA', pfx + laneNo]; for (let ci = 0; ci < cands.length; ci++) { const want = normLib(cands[ci]); const hits = qAll.filter((q) => q.stage === "5' cDNA" && normLib(q.base) === want); const hit = hits.filter((q) => String(q.conc).trim() !== '')[0] || hits[0]; if (hit) return corrOne(hit.conc, hit.dil); } return ''; };

    const dash = (v) => (v === '' || v == null || (Array.isArray(v) && !v.length)) ? '\u2014' : (Array.isArray(v) ? v.join(', ') : v);
    const traceThumbs = (wells, lib, round) => { const imgs = tsImgsOf(wells); return imgs.length ? imgs.map((w) => '<img src="' + tsGetImgSrc(w) + '" class="ts-zoom lib-thumb" data-caption="' + escAttr(lib.id + (round > 1 ? '-' + round : '') + (w._run ? ' \u2014 ' + w._run : '') + (w._date ? ' (' + w._date + ')' : '') + (w.dilution ? ' \u00b7 ' + w.dilution : '')) + '" loading="lazy">').join(' ') : '\u2014'; };
    // editable -> input; read-only -> plain text (no purple box)
    const fld = (f, id, rd, val, wd) => editable ? ('<input class="lib-rf" data-k="' + escAttr(id) + '" data-round="' + rd + '" data-f="' + f + '" value="' + escAttr(val || '') + '" style="width:' + wd + 'px">') : esc(dash(val));
    // numeric header / cell: right-aligned on the editable table, centred on the review table
    const nTh = (label) => editable ? ('<th class="num">' + label + '</th>') : ('<th>' + label + '</th>');
    const nTd = (content) => editable ? ('<td class="num">' + content + '</td>') : ('<td>' + content + '</td>');

    // ---- milestone summary bars (one per modality) ----
    rec.libMilestones = rec.libMilestones || {};
    const milestonesFor = (sec) => { const types = sec.groups.map((g) => g.type).filter((t) => !isCdnaType(t)); const shared = sec.arm === 'ASAP' ? ['GEM generation'] : ['GEM generation', 'cDNA-pellet', 'cDNA-supernatant']; return shared.concat(types.map((t) => t + ' library')); };
    let summary = '<div class="lib-summary">';
    sections.forEach((sec) => {
      const ms = milestonesFor(sec); const done = rec.libMilestones[sec.arm] || {};
      const seg = ms.map((m, mi) => { const isDone = !!done[m]; return '<div class="lib-seg' + (isDone ? ' done c' + (mi % 8) : '') + '" style="width:' + (100 / ms.length) + '%" title="' + escAttr(m + (isDone ? ' \u2713' : ' (not done)')) + '">' + (isDone ? esc(m) : '') + '</div>'; }).join('');
      const nDone = ms.filter((m) => done[m]).length;
      summary += '<div class="lib-mbar-row"><div class="lib-prog-name">' + esc(sec.arm) + ' <span class="who">' + nDone + '/' + ms.length + '</span></div><div class="lib-mbar">' + seg + '</div></div>';
    });
    summary += '</div>';
    // ---- averages by modality + library type & prep round (Qubit, TapeStation) ----
    const avgAcc = {};
    const AVG_ARM_ORD = { "5' unsort": 0, "5' sort": 1, 'ASAP': 2 };
    sections.forEach((sec) => sec.groups.forEach((g) => g.libs.forEach((l) => roundsForLib(l).forEach((round) => {
      const key = sec.arm + '|' + g.type + '|' + round;
      const acc = (avgAcc[key] = avgAcc[key] || { arm: sec.arm, type: g.type, round: round, q: [], ts: [] });
      qubitCorrForRound(l, round).forEach((v) => { const n = parseFloat(v); if (!isNaN(n)) acc.q.push(n); });
      tsConcCorrOf(tsWellsFor(l, round)).forEach((v) => { const n = parseFloat(v); if (!isNaN(n)) acc.ts.push(n); });
    }))));
    const avgOf = (arr) => arr.length ? (Math.round((arr.reduce((s, x) => s + x, 0) / arr.length) * 100) / 100) : null;
    const avgTOrd = { 'P': 0, 'S': 0.1, 'TCR-c': 0.2, 'BCR-c': 0.3, 'cDNA': 0.4, 'GEX': 1, 'ADT': 2, 'ADT/CSP': 2, 'TCR': 3, 'BCR': 4, 'ATAC': 5, 'HTO': 6 };
    const avgKeys = Object.keys(avgAcc).filter((k) => avgAcc[k].q.length || avgAcc[k].ts.length)
      .sort((a, b) => { const A = avgAcc[a], B = avgAcc[b]; const aa = AVG_ARM_ORD[A.arm] != null ? AVG_ARM_ORD[A.arm] : 9, ab = AVG_ARM_ORD[B.arm] != null ? AVG_ARM_ORD[B.arm] : 9; if (aa !== ab) return aa - ab; const oa = avgTOrd[A.type] != null ? avgTOrd[A.type] : 9, ob = avgTOrd[B.type] != null ? avgTOrd[B.type] : 9; if (oa !== ob) return oa - ob; return A.round - B.round; });
    if (avgKeys.length) {
      summary += '<h3 style="margin:14px 0 4px">Averages by library type &amp; prep round</h3><div style="overflow:auto"><table class="cost-table libsum"><thead><tr><th>Library type</th><th>Prep round</th><th>n</th><th>Avg Qubit (ng/\u00b5L)</th><th>Avg TapeStation (ng/\u00b5L)</th></tr></thead><tbody>'
        + avgKeys.map((k) => { const a = avgAcc[k]; const n = Math.max(a.q.length, a.ts.length); const q = avgOf(a.q), ts = avgOf(a.ts); return '<tr><td class="lib-id">' + esc(a.arm + ' ' + typeLabel(a.type)) + '</td><td>' + a.round + '</td><td>' + n + '</td><td>' + (q != null ? q : '\u2014') + '</td><td>' + (ts != null ? ts : '\u2014') + '</td></tr>'; }).join('')
        + '</tbody></table></div>';
    }

    let body = '';
    sections.forEach((sec) => {
      const isAsap = sec.arm === 'ASAP';
      body += '<div class="lib-section"><h3 style="margin:18px 0 6px">' + esc(sec.arm) + '</h3>';
      // milestone checkboxes (editable) — the coloured summary bar lives once at the top
      const ms = milestonesFor(sec); const done = rec.libMilestones[sec.arm] || {};
      if (editable) body += '<div class="lib-ms-checks">' + ms.map((m, mi) => '<label class="lib-ms-chk"><input type="checkbox" class="lib-ms" data-arm="' + escAttr(sec.arm) + '" data-m="' + escAttr(m) + '"' + (done[m] ? ' checked' : '') + '> <span class="lib-swatch c' + (mi % 8) + '"></span>' + esc(m) + '</label>').join('') + '</div>';
      // flags (delete only when editable)
      const flags = (rec.libFlags || []).map((f, fi) => ({ f: f, fi: fi })).filter((x) => x.f.arm === sec.arm);
      if (flags.length) body += '<div class="lib-flags">' + flags.map((x) => '<div class="lib-flag">\u2691 ' + esc(x.f.note || '') + (editable ? ' <button class="btn tiny" data-flag-del="' + x.fi + '">\u2715</button>' : '') + '</div>').join('') + '</div>';
      if (editable) body += '<div class="row-actions" style="margin:4px 0"><input class="lib-flag-note" data-arm="' + escAttr(sec.arm) + '" placeholder="flag note (e.g. CSP needs re-prep)" style="width:280px"> <button class="btn ghost tiny" data-flag-add="' + escAttr(sec.arm) + '">+ Add flag</button></div>';

      sec.groups.forEach((g) => {
        const gkey = g.arm + '|' + g.type; const open = !!LIBSTATUS_OPEN[gkey];
        const isCdna = isCdnaType(g.type);
        const inputLabel = isCdna ? '' : (isAsap ? 'Input vol (\u00b5L)' : 'cDNA qubit (ng/\u00b5L)');
        const grpTitle = isCdna ? ('<em>' + esc(g.type === 'cDNA' ? 'cDNA (input)' : typeLabel(g.type)) + '</em>') : ('<strong>' + esc(typeLabel(g.type)) + '</strong>');
        body += '<div class="lib-group' + (isCdna ? ' lib-group-cdna' : '') + '"><div class="lib-group-head"><span class="lib-grp-title" data-lib-grp="' + escAttr(gkey) + '"><span class="lib-caret">' + (open ? '\u25be' : '\u25b8') + '</span> ' + grpTitle + ' <span class="who">(' + g.libs.length + ' librar' + (g.libs.length === 1 ? 'y' : 'ies') + ')</span></span></div>';
        if (open) {
          // build header
          let hdr = '<th>Library</th>';
          if (!isCdna) hdr += nTh(esc(inputLabel));
          hdr += nTh('Cycles') + nTh('Library qubit (ng/\u00b5L)') + nTh('TapeStation (ng/\u00b5L)') + '<th>Trace</th><th>Preps</th>';
          if (editable) hdr += '<th>Note</th>';
          // total columns (for the attempts colspan)
          let nCols = 1 + (isCdna ? 0 : 1) + 3 + 2 + (editable ? 1 : 0);
          body += '<div style="overflow:auto"><table class="cost-table' + (editable ? '' : ' libsum') + '"><thead><tr>' + hdr + '</tr></thead><tbody>';
          g.libs.forEach((l) => {
            const st = rec.libStatus[l.id] = rec.libStatus[l.id] || {}; st.rounds = st.rounds || {};
            const rounds = roundsForLib(l); const chosen = Number(st.chosen) || rounds[rounds.length - 1] || 1; const cr = st.rounds[chosen] || {};
            const wells = tsWellsFor(l, chosen);
            const inputCell = isCdna ? '' : (isAsap ? nTd(fld('inputVol', l.id, chosen, cr.inputVol, 70)) : nTd(dash(cdnaCorrFor(sec.pfx, l.laneNo))));
            const prepBtn = '<button class="btn tiny" data-lib-att="' + escAttr(l.id) + '">' + rounds.length + ' prep' + (rounds.length === 1 ? '' : 's') + ' \u25be</button>';
            body += '<tr><td' + (editable ? '' : ' class="lib-id"') + '><strong>' + esc(l.id) + '</strong>' + (rounds.length > 1 ? ' <span class="who">\u2192 seq prep ' + chosen + '</span>' : '') + '</td>'
              + inputCell
              + nTd(dash(cyclesForRound(l, chosen).length ? cyclesForRound(l, chosen) : (cr.cycles || '')))
              + nTd(dash(qubitCorrForRound(l, chosen)))
              + nTd(dash(tsConcCorrOf(wells)))
              + '<td>' + traceThumbs(wells, l, chosen) + '</td>'
              + '<td>' + prepBtn + '</td>'
              + (editable ? '<td>' + fld('note', l.id, chosen, cr.note, 140) + '</td>' : '')
              + '</tr>';
            // ---- prep-round expander (all preparations for this library) ----
            if (LIBSTATUS_OPEN['A:' + l.id]) {
              let ahdr = '<th>Send for seq</th><th>Prep</th>';
              if (isAsap) ahdr += nTh('Input vol (\u00b5L)');
              ahdr += nTh('Library qubit (ng/\u00b5L)') + nTh('Cycles') + nTh('TapeStation (ng/\u00b5L)') + '<th>Trace</th><th>Note</th>';
              body += '<tr class="lib-att-row"><td></td><td colspan="' + (nCols - 1) + '"><div class="lib-att"><table class="cost-table' + (editable ? '' : ' libsum') + '"><thead><tr>' + ahdr + '</tr></thead><tbody>'
                + rounds.map((rd) => { const rr = st.rounds[rd] || {}; const wr = tsWellsFor(l, rd);
                    const pick = editable
                      ? '<input type="radio" name="seq-' + escAttr(l.id) + '" class="lib-choose" data-k="' + escAttr(l.id) + '" data-round="' + rd + '"' + (rd === chosen ? ' checked' : '') + '>'
                      : (rd === chosen ? '\u2713' : '');
                    return '<tr' + (rd === chosen ? ' class="lib-chosen"' : '') + '><td>' + pick + '</td>'
                      + '<td' + (editable ? '' : ' class="lib-id"') + '><strong>' + esc(l.id + (rd > 1 ? '-' + rd : '')) + '</strong> <span class="who">prep ' + rd + '</span></td>'
                      + (isAsap ? nTd(fld('inputVol', l.id, rd, rr.inputVol, 60)) : '')
                      + nTd(dash(qubitCorrForRound(l, rd)))
                      + nTd(dash(cyclesForRound(l, rd).length ? cyclesForRound(l, rd) : (rr.cycles || '')))
                      + nTd(dash(tsConcCorrOf(wr)))
                      + '<td>' + traceThumbs(wr, l, rd) + '</td>'
                      + '<td>' + fld('note', l.id, rd, rr.note, 130) + '</td></tr>'; }).join('')
                + '</tbody></table>' + (editable ? '<div class="row-actions" style="margin-top:6px"><button class="btn ghost tiny" data-prep-add="' + escAttr(l.id) + '">+ Add prep round</button></div>' : '') + '</div></td></tr>';
            }
          });
          body += '</tbody></table></div>';
        }
        body += '</div>';
      });
      body += '</div>';
    });

    host.innerHTML = '<h2>Library status <span class="who">' + esc(rec.name || '') + '</span></h2>'
      + '<p class="step-hint">' + (editable
          ? 'Status of every library through prep, grouped by modality with its input cDNA on top. Concentrations are corrected for their recorded dilution. Click a group to expand; set cycles/notes, log repeated preps under the prep expander, and (ASAP) enter the input volume into the reaction.'
          : 'Read-only summary by modality and library type. Concentrations are corrected for their recorded dilution. Click a section to expand; use the prep expander to see all preparations for a library. Edit on Record \u2192 Library status.')
        + '</p>'
      + summary + body;

    // ---- bindings (editable-only ones simply find nothing on the review page) ----
    host.querySelectorAll('[data-lib-grp]').forEach((el) => el.addEventListener('click', () => { const k = el.dataset.libGrp; LIBSTATUS_OPEN[k] = !LIBSTATUS_OPEN[k]; renderLibStatus(hostId, editable); }));
    host.querySelectorAll('button[data-lib-att]').forEach((b) => b.addEventListener('click', () => { const k = 'A:' + b.dataset.libAtt; LIBSTATUS_OPEN[k] = !LIBSTATUS_OPEN[k]; renderLibStatus(hostId, editable); }));
    host.querySelectorAll('.ts-zoom').forEach((img) => img.addEventListener('click', () => openImageLightbox(img.src, img.getAttribute('data-caption') || '')));
    host.querySelectorAll('button[data-flag-add]').forEach((b) => b.addEventListener('click', () => { const arm = b.dataset.flagAdd; const inp = host.querySelector('.lib-flag-note[data-arm="' + arm + '"]'); const note = inp ? inp.value.trim() : '';
      if (!note) return; rec.libFlags = rec.libFlags || []; rec.libFlags.push({ arm: arm, note: note, at: new Date().toISOString().slice(0, 10) }); Store.saveExperiment(rec); renderLibStatus(hostId, editable); }));
    host.querySelectorAll('button[data-flag-del]').forEach((b) => b.addEventListener('click', () => { const fi = +b.dataset.flagDel; if (rec.libFlags) { rec.libFlags.splice(fi, 1); Store.saveExperiment(rec); renderLibStatus(hostId, editable); } }));
    const save = () => Store.saveExperiment(rec);
    host.querySelectorAll('.lib-ms').forEach((el) => el.addEventListener('change', () => { const arm = el.dataset.arm, m = el.dataset.m; rec.libMilestones = rec.libMilestones || {}; rec.libMilestones[arm] = rec.libMilestones[arm] || {}; if (el.checked) rec.libMilestones[arm][m] = true; else delete rec.libMilestones[arm][m]; save(); renderLibStatus(hostId, editable); }));
    host.querySelectorAll('.lib-rf').forEach((el) => el.addEventListener('change', () => { const k = el.dataset.k, rd = el.dataset.round, f = el.dataset.f; rec.libStatus[k] = rec.libStatus[k] || {}; rec.libStatus[k].rounds = rec.libStatus[k].rounds || {}; rec.libStatus[k].rounds[rd] = rec.libStatus[k].rounds[rd] || {}; rec.libStatus[k].rounds[rd][f] = el.value; save(); }));
    host.querySelectorAll('.lib-choose').forEach((el) => el.addEventListener('change', () => { const k = el.dataset.k; rec.libStatus[k] = rec.libStatus[k] || {}; rec.libStatus[k].chosen = Number(el.dataset.round); save(); renderLibStatus(hostId, editable); }));
    host.querySelectorAll('button[data-prep-add]').forEach((b) => b.addEventListener('click', () => { const k = b.dataset.prepAdd; rec.libStatus[k] = rec.libStatus[k] || {}; rec.libStatus[k].rounds = rec.libStatus[k].rounds || {}; const rs = Object.keys(rec.libStatus[k].rounds).map(Number); const next = (rs.length ? Math.max.apply(null, rs) : 1) + 1; rec.libStatus[k].rounds[next] = {}; save(); renderLibStatus(hostId, editable); }));
  }
  function renderReviewWorksheets() {
    const host = $('#revWorksheetsContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Worksheets</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    const ws = rec.worksheets || {};
    let body = '';
    ['batchday', 'library'].forEach((type) => { const w = ws[type]; const cfg = WORKSHEET_CFG[type]; if (!w) return;
      body += '<h3>' + esc(cfg.title) + '</h3>';
      body += '<p class="who">Experiment ID: ' + esc(w.expId || '\u2014') + ' \u00b7 Operator: ' + esc(w.operator || '\u2014') + ' \u00b7 Date: ' + esc(w.date || '\u2014') + '</p>';
      const kr = (w.kits || []).filter((k) => k.lot || k.rxns).map((k) => '<tr><td>' + esc(k.kit) + '</td><td class="who">' + esc(k.pn || '') + '</td><td>' + esc(k.lot || '') + '</td><td class="num">' + esc(k.rxns || '') + '</td></tr>').join('');
      if (kr) body += '<h4>Kit lots</h4><table class="cost-table"><thead><tr><th>Kit</th><th>PN</th><th>Lot #</th><th class="num">Rxns</th></tr></thead><tbody>' + kr + '</tbody></table>';
      const rows = (w.counts || []).filter((r) => r.some((c) => c !== ''));
      if (rows.length) body += '<h4>Cell counts</h4><div style="overflow:auto"><table class="cost-table"><thead><tr>' + cfg.countCols.map((c) => '<th>' + esc(c) + '</th>').join('') + '</tr></thead><tbody>' + rows.map((r) => '<tr>' + cfg.countCols.map((c, ci) => '<td>' + esc(r[ci] || '') + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
      if (w.notes) body += '<h4>Notes</h4><p class="who" style="white-space:pre-wrap">' + esc(w.notes) + '</p>';
      body += '<div style="margin-bottom:18px"></div>';
    });
    host.innerHTML = '<h2>Worksheets <span class="who">' + esc(rec.name || '') + '</span></h2>' + (body || '<p class="empty">Nothing recorded yet. Enter worksheet values on Record \u2192 Batch Day / Library Prep Entry.</p>');
  }
  function renderReviewData() {
    const host = $('#revDataContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Data \u2014 TapeStation traces</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    const runs = rec.tapestation || [];
    if (!runs.length) { host.innerHTML = '<h2>Data \u2014 TapeStation traces</h2><p class="empty">No TapeStation runs yet. Upload them on Record \u2192 Tapestation Output.</p>'; return; }
    // flatten all lanes across runs
    const lanes = []; runs.forEach((r) => (r.wells || []).forEach((w) => lanes.push(Object.assign({}, w, { runName: r.runName }))));
    const arms = []; const types = [];
    lanes.forEach((w) => { if (w.arm && arms.indexOf(w.arm) < 0) arms.push(w.arm); if (w.sampleType && types.indexOf(w.sampleType) < 0) types.push(w.sampleType); });
    if (REV_TS_ARM !== 'all' && arms.indexOf(REV_TS_ARM) < 0) REV_TS_ARM = 'all';
    if (REV_TS_TYPE !== 'all' && types.indexOf(REV_TS_TYPE) < 0) REV_TS_TYPE = 'all';
    const shown = lanes.filter((w) => (REV_TS_ARM === 'all' || w.arm === REV_TS_ARM) && (REV_TS_TYPE === 'all' || w.sampleType === REV_TS_TYPE));
    // Only reorder when the user has actively filtered; otherwise keep the original
    // upload / chip-lane order (which is how the run was loaded).
    if (REV_TS_ARM !== 'all' || REV_TS_TYPE !== 'all') {
      shown.sort((a, b) => String(a.arm).localeCompare(String(b.arm)) || String(a.sampleType).localeCompare(String(b.sampleType)) || (Number(a.sampleNo) || 0) - (Number(b.sampleNo) || 0));
    }

    const armBtns = '<button class="btn ' + (REV_TS_ARM === 'all' ? 'primary' : 'ghost') + '" data-rev-arm="all">All sections</button> ' + arms.map((a) => '<button class="btn ' + (REV_TS_ARM === a ? 'primary' : 'ghost') + '" data-rev-arm="' + escAttr(a) + '">' + esc(a) + '</button>').join(' ');
    const typeBtns = '<button class="btn ' + (REV_TS_TYPE === 'all' ? 'primary' : 'ghost') + '" data-rev-type="all">All types</button> ' + types.map((t) => '<button class="btn ' + (REV_TS_TYPE === t ? 'primary' : 'ghost') + '" data-rev-type="' + escAttr(t) + '">' + esc(typeLabel(t)) + '</button>').join(' ');

    const minBp = REV_TS_MIN === '' ? null : Number(REV_TS_MIN);
    const maxBp = REV_TS_MAX === '' ? null : Number(REV_TS_MAX);
    const hasPeaks = shown.some((w) => (w.peaks || []).length);
    let body = '';
    if (REV_TS_VIEW === 'summary') {
      const regionUI = hasPeaks
        ? '<div class="callout info" style="margin-bottom:10px"><strong>Library region:</strong> restrict the concentration to a bp range and multiply by dilution to get total library concentration. '
          + 'From <input id="tsMin" type="number" placeholder="min bp" value="' + escAttr(REV_TS_MIN) + '" style="width:80px"> to <input id="tsMax" type="number" placeholder="max bp" value="' + escAttr(REV_TS_MAX) + '" style="width:80px"> bp '
          + '<button class="btn ghost tiny" id="tsRegionApply">Apply</button> <button class="btn ghost tiny" id="tsRegionClear">Whole trace</button></div>'
        : '<p class="who">Upload the run\u2019s compactPeakTable.csv (or the full zip) to enable bp-range region concentrations.</p>';
      const rows = shown.map((w) => {
        const dil = tsDilFactor(w.dilution); const reg = tsRegion(w.peaks, minBp, maxBp);
        const hasReg = (w.peaks || []).length > 0; const regConc = hasReg ? reg.conc : null;
        const totalLibNg = regConc != null ? (regConc * dil) / 1000 : null;
        return '<tr><td>' + esc(tsLaneName(w)) + '</td><td>' + esc(w.arm || '') + '</td><td>' + esc(typeLabel(w.sampleType || '')) + '</td><td class="num">' + (Number(w.round) || 1) + '</td><td class="num">' + esc(w.well) + '</td>'
          + '<td class="num">' + esc(w.conc) + '</td><td>' + esc(w.dilution || '') + '</td>'
          + '<td class="num">' + (regConc != null ? Math.round(regConc * 10) / 10 : '\u2014') + '</td>'
          + '<td class="num">' + (reg.avgBp != null ? reg.avgBp : '\u2014') + '</td>'
          + '<td class="num"><strong>' + (totalLibNg != null ? Math.round(totalLibNg * 100) / 100 : '\u2014') + '</strong></td>'
          + '<td class="who">' + esc(w.runName || '') + (w.note ? ' \u00b7 ' + esc(w.note) : '') + '</td></tr>';
      }).join('');
      body = regionUI + '<table class="cost-table"><thead><tr><th>Full ID</th><th>Section</th><th>Type</th><th class="num">Round</th><th class="num">Well</th><th class="num">Trace conc [pg/\u00b5l]</th><th>Dilution</th><th class="num">Region conc [pg/\u00b5l]</th><th class="num">Avg bp</th><th class="num">Total library [ng/\u00b5l]</th><th>Run / notes</th></tr></thead><tbody>' + rows + '</tbody></table>';
    } else {
      // Trace images grouped by section + sample type (e.g. "5' unsort GEX"), sorted by well within each.
      const bySec = {}; const secOrder = [];
      shown.forEach((w) => { const s = ((w.arm || 'Unassigned') + (w.sampleType ? ' ' + typeLabel(w.sampleType) : '')).trim(); if (!bySec[s]) { bySec[s] = []; secOrder.push(s); } bySec[s].push(w); });
      secOrder.sort();
      const wellKey = (w) => { const m = String(w.well || '').match(/^([A-Za-z]+)(\d+)$/); return m ? [m[1], parseInt(m[2], 10)] : [String(w.well || ''), 0]; };
      secOrder.forEach((s) => bySec[s].sort((a, b) => { const ka = wellKey(a), kb = wellKey(b); return ka[0] < kb[0] ? -1 : (ka[0] > kb[0] ? 1 : ka[1] - kb[1]); }));
      body = secOrder.map((s) => '<h3 style="margin:14px 0 6px">' + esc(s) + '</h3><div class="ts-traces">'
        + bySec[s].map((w) => { const src = tsGetImgSrc(w); if (!src) return '';
            const fullId = tsLaneName(w) || w.name || w.well;
            const cap = fullId + (w.note ? ' \u2014 ' + w.note : '') + (w.dilution ? ' \u00b7 dil ' + w.dilution : '');
            return '<figure class="ts-trace"><img src="' + src + '" class="ts-zoom" tabindex="0" loading="lazy" data-caption="' + escAttr(cap) + '"><figcaption>' + esc(fullId) + (w.dilution ? ' \u00b7 ' + esc(w.dilution) : '') + '</figcaption></figure>'; }).join('')
        + '</div>').join('');
    }
    host.innerHTML = '<h2>Tapestation traces <span class="who">' + esc(rec.name || '') + '</span></h2>'
      + '<div class="row-actions" style="margin:4px 0 6px">' + armBtns + '</div>'
      + '<div class="row-actions" style="margin:0 0 10px">' + typeBtns + '</div>'
      + '<div class="row-actions" style="margin:0 0 12px"><button class="btn ' + (REV_TS_VIEW === 'summary' ? 'primary' : 'ghost') + '" data-rev-view="summary">Concentration summary</button> <button class="btn ' + (REV_TS_VIEW === 'traces' ? 'primary' : 'ghost') + '" data-rev-view="traces">Trace images</button></div>'
      + body;
    host.querySelectorAll('button[data-rev-arm]').forEach((b) => b.addEventListener('click', () => { REV_TS_ARM = b.dataset.revArm; renderReviewData(); }));
    host.querySelectorAll('button[data-rev-type]').forEach((b) => b.addEventListener('click', () => { REV_TS_TYPE = b.dataset.revType; renderReviewData(); }));
    host.querySelectorAll('button[data-rev-view]').forEach((b) => b.addEventListener('click', () => { REV_TS_VIEW = b.dataset.revView; renderReviewData(); }));
    const apply = $('#tsRegionApply'); if (apply) apply.addEventListener('click', () => { REV_TS_MIN = ($('#tsMin').value || '').trim(); REV_TS_MAX = ($('#tsMax').value || '').trim(); renderReviewData(); });
    const clr = $('#tsRegionClear'); if (clr) clr.addEventListener('click', () => { REV_TS_MIN = ''; REV_TS_MAX = ''; renderReviewData(); });
    host.querySelectorAll('.ts-zoom').forEach((img) => img.addEventListener('click', () => openImageLightbox(img.src, img.getAttribute('data-caption') || '')));
  }
  // ===== Sort summary: drag-drop Sony sort report PDFs, parse the Sorting Result
  // table (Sort Gate = population, Total Event = cells sorted, Sorted Count), tag
  // each with a tube # + note, store to Drive + on the record. =====
  const SORT_GATES = ['HSPCs', 'Tregs', 'cDCs', 'pDCs'];
  function sortNum(x) { const n = Number(String(x == null ? '' : x).replace(/,/g, '').trim()); return isNaN(n) ? 0 : n; }
  let SORT_PENDING = null;   // { fileName, base64, tube, note, rows:[{tube(collection),gate,totalEvent,sortedCount}] }
  async function parseSortPdf(arrayBuffer) {
    if (!window.pdfjsLib) throw new Error('PDF reader not loaded \u2014 reload the page.');
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer.slice(0) }).promise;   // copy: getDocument detaches its buffer
    const out = []; const seen = {}; let sortPage = pdf.numPages;
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const tc = await page.getTextContent();
      if (tc.items.some((it) => /sorting result/i.test(it.str))) sortPage = p;
      const items = tc.items.map((it) => ({ str: it.str, x: it.transform[4], y: Math.round(it.transform[5]) }));
      const byY = {}; items.forEach((it) => { (byY[it.y] = byY[it.y] || []).push(it); });
      Object.keys(byY).map(Number).sort((a, b) => b - a).forEach((y) => {
        const cells = byY[y].sort((a, b) => a.x - b.x).map((it) => it.str.trim()).filter((s) => s !== '');
        const text = cells.join(' ');
        // Collection tube | Sort Gate | Sort Mode | Elapsed | Total Event | Target Ratio | Sorted Count | ...
        const m = text.match(/^(Far Left|Far Right|Left|Right)\s+(\S+)\s+\S+\s+[\d:]+\s+([\d,]+)\s+[\d.]+%\s+([\d,]+)/);
        if (m) {
          const key = m[1] + '|' + m[2] + '|' + m[4];
          if (!seen[key]) { seen[key] = 1; out.push({ collection: m[1], gate: m[2], totalEvent: m[3].replace(/,/g, ''), sortedCount: m[4].replace(/,/g, '') }); }
        }
      });
    }
    // Render the Sorting Result page as an image (the table is usually a raster, so
    // this lets the user read the values and enter them by hand).
    let pageImg = '';
    try {
      const page = await pdf.getPage(sortPage);
      const vp = page.getViewport({ scale: 2 });
      const canvas = document.createElement('canvas'); canvas.width = vp.width; canvas.height = vp.height;
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
      pageImg = canvas.toDataURL('image/png');
    } catch (e) { /* preview optional */ }
    return { rows: out, pageImg: pageImg };
  }
  function renderSortRecord() {
    const host = $('#recSortContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Sort summary</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    const saved = rec.sortReports || [];
    const savedList = saved.length
      ? '<h3>Saved sorts (' + saved.length + ')</h3><table class="cost-table"><thead><tr><th>Tube #</th><th>File</th><th class="num">Populations</th><th>Note</th><th>PDF</th><th></th></tr></thead><tbody>'
        + saved.map((r, i) => '<tr><td class="num">' + esc(r.tube || '') + '</td><td class="who">' + esc(r.fileName || '') + '</td><td class="num">' + (r.rows || []).length + '</td><td class="who">' + esc(r.note || '') + '</td><td>' + (r.pdfId ? '<a href="https://drive.google.com/file/d/' + escAttr(r.pdfId) + '/view" target="_blank" rel="noopener">Open</a>' : '\u2014') + '</td><td><button class="btn tiny" data-sort-del="' + i + '">\u2715</button></td></tr>').join('')
        + '</tbody></table>'
      : '<p class="muted">No sort reports saved yet.</p>';
    let editUI = '';
    if (SORT_PENDING) {
      const rows = SORT_PENDING.rows.map((r, i) => { const isOther = r.gate && SORT_GATES.indexOf(r.gate) < 0;
        const gateOpts = '<option value="">\u2014</option>' + SORT_GATES.map((g) => '<option' + (r.gate === g ? ' selected' : '') + '>' + esc(g) + '</option>').join('') + '<option value="__other__"' + (isOther ? ' selected' : '') + '>Other\u2026</option>';
        const tot = sortNum(r.totalEvent), cnt = sortNum(r.sortedCount);
        return '<tr><td>' + esc(r.collection) + '</td>'
        + '<td><select class="sort-gate" data-i="' + i + '">' + gateOpts + '</select>'
        + '<input class="sort-gate-other" data-i="' + i + '" value="' + escAttr(isOther ? r.gate : '') + '" placeholder="name" style="width:90px;margin-left:4px;' + (isOther ? '' : 'display:none') + '"></td>'
        + '<td class="num"><input class="sort-tot" data-i="' + i + '" value="' + escAttr(r.totalEvent) + '" style="width:120px"></td>'
        + '<td class="num"><input class="sort-cnt" data-i="' + i + '" value="' + escAttr(r.sortedCount) + '" style="width:110px"></td>'
        + '<td class="num">' + (tot > 0 ? (Math.round(cnt / tot * 1e6) / 1e4) + '%' : '\u2014') + '</td></tr>'; }).join('');
      editUI = '<h3>This sort <span class="who">' + esc(SORT_PENDING.manual ? 'manual entry (no file)' : SORT_PENDING.fileName) + '</span></h3>'
        + '<div class="row-actions" style="margin:6px 0"><label>Sample tube # <input id="sortTube" style="width:80px" value="' + escAttr(SORT_PENDING.tube || '') + '"></label> <label>Note <input id="sortNote" style="width:280px" value="' + escAttr(SORT_PENDING.note || '') + '"></label></div>'
        + (SORT_PENDING.autoParsed
            ? '<p class="step-hint">Auto-parsed from the Sorting Result table \u2014 verify/edit.</p>'
            : '<p class="step-hint">This sorter report\u2019s Sorting Result table is a <strong>page image</strong>, so it can\u2019t be auto-read \u2014 enter the values from the preview below. <strong>Total event</strong> = cells processed from this sample, <strong>Sorted count</strong> = cells of that population collected.</p>')
        + '<table class="cost-table"><thead><tr><th>Collection tube</th><th>Sort gate (population)</th><th class="num">Total event</th><th class="num">Sorted count</th><th class="num">% of total</th></tr></thead><tbody>' + rows + '</tbody></table>'
        + (SORT_PENDING.pageImg ? '<h4 style="margin:14px 0 4px">Report preview \u2014 read the Sorting Result table</h4>'
            + '<img src="' + SORT_PENDING.pageImg + '" class="ts-zoom" style="max-width:100%;border:1px solid #e4e9ef;border-radius:6px;cursor:zoom-in">' : '')
        + '<div class="row-actions" style="margin-top:12px"><button class="btn primary" id="sortSave">' + (SORT_PENDING.manual ? 'Save sort' : 'Save sort + upload PDF') + '</button> <button class="btn ghost" id="sortCancel">Cancel</button></div>'
        + '<div id="sortStatus" class="muted" style="margin-top:8px"></div>';
    }
    host.innerHTML = '<h2>Sort summary <span class="who">' + esc(rec.name || '') + '</span></h2>'
      + '<p class="step-hint">Drag a sorter report <strong>.pdf</strong> (one per sample tube) here \u2014 or enter the numbers by hand if you don\u2019t have the file.</p>'
      + '<div class="row-actions" style="margin:0 0 10px"><button class="btn ghost" id="sortReload">Reload from Drive</button><button class="btn" id="sortManual">Enter manually (no file)</button><span id="sortReloadStatus" class="muted"></span></div>'
      + '<div id="sortDrop" class="cc-drop">Drop a sort report .pdf here, or click to browse<input type="file" id="sortFile" accept=".pdf" hidden></div>'
      + editUI + '<div style="margin-top:20px"></div>' + savedList;

    const drop = $('#sortDrop'), fileInput = $('#sortFile');
    const onFile = (f) => { if (!f) return;
      f.arrayBuffer().then((buf) => parseSortPdf(buf).then((res) => {
        let rows = res.rows || [];
        if (!rows.length) { rows = ['Far Left', 'Left', 'Right', 'Far Right'].map((c) => ({ collection: c, gate: '', totalEvent: '', sortedCount: '' })); }
        SORT_PENDING = { fileName: f.name, base64: bufToB64(buf), tube: '', note: '', rows: rows, pageImg: res.pageImg || '', autoParsed: (res.rows || []).length > 0 };
        renderSortRecord();
      })).catch((e) => alert('Could not read that PDF: ' + e));
    };
    if (drop) {
      drop.addEventListener('click', () => fileInput && fileInput.click());
      drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag'); });
      drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
      drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('drag'); onFile(e.dataTransfer.files[0]); });
    }
    if (fileInput) fileInput.addEventListener('change', () => onFile(fileInput.files[0]));
    const manualBtn = $('#sortManual'); if (manualBtn) manualBtn.addEventListener('click', () => {
      SORT_PENDING = { fileName: '', base64: '', tube: '', note: '', pageImg: '', autoParsed: false, manual: true,
        rows: ['Far Left', 'Left', 'Right', 'Far Right'].map((c) => ({ collection: c, gate: '', totalEvent: '', sortedCount: '' })) };
      renderSortRecord();
    });
    const tubeInp = $('#sortTube'); if (tubeInp) tubeInp.addEventListener('input', () => { SORT_PENDING.tube = tubeInp.value; });
    const noteInp = $('#sortNote'); if (noteInp) noteInp.addEventListener('input', () => { SORT_PENDING.note = noteInp.value; });
    host.querySelectorAll('.sort-gate').forEach((el) => el.addEventListener('change', () => {
      const i = +el.dataset.i; const other = host.querySelector('.sort-gate-other[data-i="' + i + '"]');
      if (el.value === '__other__') { if (other) { other.style.display = ''; other.focus(); } SORT_PENDING.rows[i].gate = (other && other.value) || ''; }
      else { if (other) other.style.display = 'none'; SORT_PENDING.rows[i].gate = el.value; }
    }));
    host.querySelectorAll('.sort-gate-other').forEach((el) => el.addEventListener('input', () => { SORT_PENDING.rows[+el.dataset.i].gate = el.value; }));
    host.querySelectorAll('.sort-tot').forEach((el) => el.addEventListener('input', () => { SORT_PENDING.rows[+el.dataset.i].totalEvent = el.value; }));
    host.querySelectorAll('.sort-cnt').forEach((el) => el.addEventListener('input', () => { SORT_PENDING.rows[+el.dataset.i].sortedCount = el.value; }));
    const cancel = $('#sortCancel'); if (cancel) cancel.addEventListener('click', () => { SORT_PENDING = null; renderSortRecord(); });
    const save = $('#sortSave'); if (save) save.addEventListener('click', () => saveSortReport(rec));
    const sortReload = $('#sortReload'); if (sortReload) sortReload.addEventListener('click', () => reloadSortFromDrive(rec));
    host.querySelectorAll('.ts-zoom').forEach((img) => img.addEventListener('click', () => openImageLightbox(img.src)));
    host.querySelectorAll('button[data-sort-del]').forEach((b) => b.addEventListener('click', () => {
      const i = +b.dataset.sortDel; if (rec.sortReports && !isNaN(i)) { rec.sortReports.splice(i, 1); Store.saveExperiment(rec); renderSortRecord(); }
    }));
  }
  function reloadSortFromDrive(rec) {
    const stEl = $('#sortReloadStatus'); if (stEl) stEl.textContent = ' Reading Drive\u2026';
    const req = rec.driveFolderId ? { action: 'getSort', parentId: rec.driveFolderId } : { action: 'getSort', project: rec.project || CURRENT_PROJECT, experiment: rec.name || 'Experiment' };
    driveApi(req).then((res) => {
      if (!res || !res.ok) throw new Error('no response');
      const reports = res.reports || []; const pdfs = res.pdfs || {};
      if (!reports.length) { if (stEl) stEl.textContent = ' No sort summary found in Drive for this experiment.'; return; }
      rec.sortReports = reports.map((rep) => ({ tube: rep.tube || '', note: rep.note || '', fileName: rep.fileName || '', pdfId: pdfs[rep.fileName] || '',
        rows: (rep.rows || []).map((r) => ({ collection: r.collection || '', gate: r.gate || '', totalEvent: Number(r.totalEvent) || 0, sortedCount: Number(r.sortedCount) || 0 })) }));
      Store.saveExperiment(rec);
      if (stEl) stEl.textContent = ' Loaded ' + rec.sortReports.length + ' report(s) from Drive.';
      renderSortRecord();
    }).catch((e) => { if (stEl) stEl.textContent = ' Reload failed: ' + e; });
  }
  function saveSortReport(rec) {
    if (!SORT_PENDING) return;
    const stEl = $('#sortStatus');
    const tube = (SORT_PENDING.tube || '').trim();
    const expId = rec.experimentId || projectLabel(rec.name || 'experiment');
    const manual = !!SORT_PENDING.manual || !SORT_PENDING.base64;
    const fileName = manual ? '' : sanitizeName(expId + ' sort' + (tube ? ' tube ' + tube : '') + ' - ' + SORT_PENDING.fileName.replace(/\.pdf$/i, '')) + '.pdf';
    const hasRows = SORT_PENDING.rows.some((r) => r.gate || r.totalEvent || r.sortedCount);
    if (!hasRows) { stEl.textContent = 'Enter at least one population + count first.'; return; }
    if (!confirm(manual ? 'Save these sort numbers to the experiment?' : ('Save this sort report to the experiment\u2019s data/sort folder as \u201c' + fileName + '\u201d (overwrites a same-named file)?'))) return;
    stEl.textContent = 'Saving\u2026';
    const req = rec.driveFolderId
      ? { action: 'ensurePath', parentId: rec.driveFolderId, subPath: ['data', 'sort'] }
      : { action: 'ensurePath', project: rec.project || CURRENT_PROJECT, experiment: rec.name || 'Experiment', subPath: ['data', 'sort'] };
    driveApi(req)
      .then((path) => {
        if (path && path.experimentId && rec.driveFolderId !== path.experimentId) { rec.driveFolderId = path.experimentId; }
        if (!path || !path.subId) throw new Error('could not reach the experiment\u2019s data/sort folder');
        SORT_PENDING._folderId = path.subId;
        if (manual) return Promise.resolve(null);   // no PDF to upload
        return driveApi({ action: 'upload', name: fileName, folderId: path.subId, base64: SORT_PENDING.base64, sourceMime: 'application/pdf' });
      })
      .then((up) => {
        rec.sortReports = rec.sortReports || [];
        rec.sortReports.push({ tube: tube, note: SORT_PENDING.note || '', fileName: fileName, pdfId: (up && up.id) || '', manual: manual, savedAt: new Date().toISOString().slice(0, 10),
          rows: SORT_PENDING.rows.map((r) => ({ collection: r.collection, gate: r.gate, totalEvent: sortNum(r.totalEvent), sortedCount: sortNum(r.sortedCount) })) });
        Store.saveExperiment(rec);
        // durable sort-summary Google Sheet (all tubes) \u2014 source of truth + read-back
        stEl.textContent = 'Saving sort summary\u2026';
        const rows = [['Tube #', 'Note', 'PDF', 'Collection tube', 'Sort gate', 'Total event', 'Sorted count']];
        rec.sortReports.forEach((rep) => (rep.rows || []).forEach((r) => rows.push([rep.tube || '', rep.note || '', rep.fileName || '', r.collection || '', r.gate || '', r.totalEvent || 0, r.sortedCount || 0])));
        const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sort summary');
        const expId2 = rec.experimentId || projectLabel(rec.name || 'experiment');
        return driveApi({ action: 'upload', name: sanitizeName(expId2 + ' sort summary'), folderId: SORT_PENDING._folderId, base64: XLSX.write(wb, { type: 'base64', bookType: 'xlsx' }), sourceMime: XLSX_MIME, targetMime: GSHEET_MIME });
      })
      .then(() => { SORT_PENDING = null; renderSortRecord(); })
      .catch((e) => { stEl.textContent = 'Save failed: ' + e; });
  }
  // ---- Review -> Sort: per-tube counts + combined by population + percentages ----
  function renderReviewSort() {
    const host = $('#revSortContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) { host.innerHTML = '<h2>Sort</h2><p class="empty">Select a project and experiment in the sidebar first.</p>'; return; }
    const reports = rec.sortReports || [];
    if (!reports.length) { host.innerHTML = '<h2>Sort</h2><p class="empty">No sort reports yet. Upload them on Record \u2192 Sort summary.</p>'; return; }
    // per-tube rows + combine by gate
    const perTube = []; const byGate = {}; let grandTotalEvents = 0; const tubeTotals = {};
    reports.forEach((r, ri) => {
      const tubeKey = 'r' + ri;   // each report is its own tube (manual entries may share a blank tube #)
      (r.rows || []).forEach((row) => {
        perTube.push({ tube: r.tube, collection: row.collection, gate: row.gate, totalEvent: row.totalEvent, sortedCount: row.sortedCount });
        if (!byGate[row.gate]) byGate[row.gate] = { sorted: 0, tubeTotals: {} };
        byGate[row.gate].sorted += row.sortedCount || 0;
        if (row.totalEvent > 0) byGate[row.gate].tubeTotals[tubeKey] = row.totalEvent;   // only tubes with an entered total
        if (tubeTotals[tubeKey] == null && row.totalEvent > 0) tubeTotals[tubeKey] = row.totalEvent;
      });
    });
    Object.keys(tubeTotals).forEach((t) => { grandTotalEvents += tubeTotals[t] || 0; });

    const pct = (n, d) => d > 0 ? (Math.round(n / d * 1e6) / 1e4) + '%' : '\u2014';
    const perRows = perTube.map((x) => '<tr><td class="num">' + esc(x.tube || '') + '</td><td>' + esc(x.collection || '') + '</td><td>' + esc(x.gate || '') + '</td><td class="num">' + (x.totalEvent > 0 ? Number(x.totalEvent).toLocaleString() : '\u2014') + '</td><td class="num">' + (x.sortedCount || 0).toLocaleString() + '</td><td class="num">' + pct(x.sortedCount, x.totalEvent) + '</td></tr>').join('');
    const gateRows = Object.keys(byGate).sort().map((g) => { const gt = Object.keys(byGate[g].tubeTotals).reduce((s, k) => s + byGate[g].tubeTotals[k], 0);
      return '<tr><td>' + esc(g) + '</td><td class="num"><strong>' + byGate[g].sorted.toLocaleString() + '</strong></td><td class="num">' + pct(byGate[g].sorted, gt) + '</td></tr>'; }).join('');

    host.innerHTML = '<h2>Sort <span class="who">' + esc(rec.name || '') + '</span></h2>'
      + '<h3>Combined across all tubes, by population</h3>'
      + '<p class="who">% of total = sorted count \u00f7 total cells processed across all tubes (' + grandTotalEvents.toLocaleString() + ').</p>'
      + '<table class="cost-table"><thead><tr><th>Population (sort gate)</th><th class="num">Total sorted</th><th class="num">% of total</th></tr></thead><tbody>' + gateRows + '</tbody></table>'
      + '<h3 style="margin-top:22px">Per tube</h3>'
      + '<table class="cost-table"><thead><tr><th class="num">Tube #</th><th>Collection tube</th><th>Population</th><th class="num">Total event</th><th class="num">Sorted count</th><th class="num">% of total</th></tr></thead><tbody>' + perRows + '</tbody></table>';
  }

  function openImageLightbox(src, caption) {
    let ov = document.getElementById('imgLightbox');
    if (!ov) { ov = document.createElement('div'); ov.id = 'imgLightbox'; ov.className = 'img-lightbox'; ov.innerHTML = '<div class="lb-inner"><img><div class="lb-cap"></div></div>'; document.body.appendChild(ov); ov.addEventListener('click', () => { ov.style.display = 'none'; }); }
    ov.querySelector('img').src = src;
    const cap = ov.querySelector('.lb-cap'); if (cap) cap.textContent = caption || '';
    ov.style.display = 'flex';
  }

  // ---- Calendar page (all scheduled experiments + month grid + equipment week)
  function renderCalendar() {
    const el = $('#calendarContent'); if (!el) return;
    const dOf = (e) => e.date || (e.scheduledAt ? String(e.scheduledAt).slice(0, 10) : '');
    const exps = Store.allExperiments().filter((e) => dOf(e)).sort((a, b) => dOf(a).localeCompare(dOf(b)));
    let h = '<h2>Calendar</h2><h3>Scheduled experiments</h3>';
    if (!exps.length) h += '<p class="muted">No experiments have a date yet. Set one on the Plan \u2192 Scheduling step.</p>';
    else h += '<table class="tbl"><thead><tr><th>Date</th><th>Project</th><th>Experiment</th><th>Status</th><th>Modalities</th></tr></thead><tbody>'
      + exps.map((e) => '<tr><td>' + esc(dOf(e)) + '</td><td>' + esc(e.project || '\u2014') + '</td><td>' + esc(e.name || 'experiment') + '</td><td>' + esc(e.status || '') + '</td><td>' + esc(((e.snapshot && e.snapshot.modalities) || []).join(', ')) + '</td></tr>').join('')
      + '</tbody></table>';
    // month grid (current month), experiments marked on their day
    const now = new Date(); const y = now.getFullYear(), m = now.getMonth();
    const byDay = {}; exps.forEach((e) => { const d = dOf(e); if (d.slice(0, 7) === (y + '-' + String(m + 1).padStart(2, '0'))) { const day = parseInt(d.slice(8, 10), 10); (byDay[day] = byDay[day] || []).push(e.name || 'exp'); } });
    const first = new Date(y, m, 1).getDay(); const days = new Date(y, m + 1, 0).getDate();
    const monthName = now.toLocaleString('en-US', { month: 'long', year: 'numeric' });
    let cells = ''; for (let i = 0; i < first; i++) cells += '<td class="mcal-empty"></td>';
    for (let d = 1; d <= days; d++) { const evs = byDay[d] || []; cells += '<td class="mcal-day' + (evs.length ? ' mcal-has' : '') + '"><span class="mcal-n">' + d + '</span>' + evs.map((n) => '<span class="mcal-ev">' + esc(n) + '</span>').join('') + '</td>'; if ((first + d) % 7 === 0) cells += '</tr><tr>'; }
    h += '<h3>' + esc(monthName) + '</h3><table class="mcal"><thead><tr><th>Sun</th><th>Mon</th><th>Tue</th><th>Wed</th><th>Thu</th><th>Fri</th><th>Sat</th></tr></thead><tbody><tr>' + cells + '</tr></tbody></table>';
    // weekly equipment (view-only)
    const embed = (window.Scheduling && Scheduling.mergedEmbedUrl) ? Scheduling.mergedEmbedUrl() : '';
    h += '<h3>Equipment schedule (this week)</h3><p class="muted small">View only \u2014 book equipment on the Plan \u2192 Scheduling step.</p>'
      + (embed ? '<iframe src="' + embed + '" class="cal-embed" frameborder="0" scrolling="no"></iframe>' : '<p class="muted">Equipment calendar unavailable.</p>');
    el.innerHTML = h;
  }

  // ---- Load workbook --------------------------------------------------------
  // Pull the live inventory (kits + reagents) from the Google Sheet via
  // /api/inventory and normalize into the liveInventory item shape used by the
  // inventory engine. Falls back silently to the workbook's Live_Inventory tab
  // if the endpoint isn't reachable (e.g. running the bundled file locally).
  async function loadLiveInventory() {
    try {
      const r = await fetch('/api/inventory');
      if (!r.ok) return;
      const d = await r.json();
      if (!d || !d.ok || d.configured === false) return;
      const num = (v) => { if (v == null || v === '') return null; const n = Number(String(v).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : null; };
      const kits = (d.kits || []).map((k) => ({
        id: String(k['Catalog #'] || '').trim(), name: k['Description'] || '', category: '10X Kits',
        container: 'kit', packSize: 1, usageUnit: 'kit', unit: 'kit',
        currentUnits: num(k['On hand (kits)']), currentContainers: num(k['On hand (kits)']), currentStock: num(k['On hand (kits)']),
        minStock: num(k['Reorder at']), orderStatus: k['Order status'] || '', location: k['Storage'] || '',
        reservedForProject: String(k['Reserved for'] || '').trim(), lots: k['Lot #(s)'] || '', expiry: k['Earliest expiry'] || '', notes: k['Notes'] || ''
      })).filter((x) => x.id);
      const reagents = (d.reagents || []).map((r2) => {
        const pack = num(r2['Pack size']) || 1;
        let cu = num(r2['On hand (units)']); const cc = num(r2['On hand (containers)']);
        if (cu == null && cc != null) cu = cc * pack;
        const cat = String(r2['Category'] || 'Reagent').trim();
        return {
          id: String(r2['item_id'] || '').trim(), name: r2['Item'] || '', category: (cat === 'Supply' ? 'Supplies' : 'Reagents'),
          container: r2['Container'] || '', packSize: pack, usageUnit: r2['Unit'] || '', unit: r2['Unit'] || '',
          currentUnits: cu, currentContainers: (cc != null ? cc : (cu != null && pack ? cu / pack : null)), currentStock: cu,
          minStock: num(r2['Reorder at']), orderStatus: r2['Order status'] || '', location: r2['Location'] || '',
          reservedForProject: '', lots: '', expiry: '', notes: r2['Notes'] || ''
        };
      }).filter((x) => x.id);
      const mapReagentLike = (arr, category) => (arr || []).map((r2) => {
        const pack = num(r2['Pack size']) || 1;
        let cu = num(r2['On hand (units)']); const cc = num(r2['On hand (containers)']);
        if (cu == null && cc != null) cu = cc * pack;
        return {
          id: String(r2['item_id'] || '').trim(), name: r2['Item'] || '', category: category,
          container: r2['Container'] || '', packSize: pack, usageUnit: r2['Unit'] || '', unit: r2['Unit'] || '',
          currentUnits: cu, currentContainers: (cc != null ? cc : (cu != null && pack ? cu / pack : null)), currentStock: cu,
          minStock: num(r2['Reorder at']), orderStatus: r2['Order status'] || '', location: r2['Location'] || '',
          reservedForProject: '', lots: '', expiry: '', notes: r2['Notes'] || '', raw: r2
        };
      }).filter((x) => x.id);
      const oligos = mapReagentLike(d.oligos, 'Oligos');
      const antibodies = mapReagentLike(d.antibodies, 'Antibodies');
      // TotalSeq cocktails + HTOs — multiple vials per hashtag; aggregate by
      // (version + hashtag number), summing volumes (blank / "not measured" = 0).
      const clean = (v) => String(v == null ? '' : v).replace(/\.0$/, '').trim();
      const tsGroups = {}; const tsOrder = [];
      (d.totalseq || []).forEach((t) => {
        const ver = clean(t['TotalSeq Version']);
        const ht = clean(t['Hashtag Number']);
        if (ver === '' && ht === '') return;
        const key = ver + ht;                       // e.g. "A2"
        if (!tsGroups[key]) { tsGroups[key] = { ver: ver, ht: ht, vol: 0, vials: 0, box: t['Storage Box'] || '', cat: clean(t['Catalog Number']), type: t['Type'] || 'HTO', reserved: '' }; tsOrder.push(key); }
        const g = tsGroups[key];
        g.vol += (num(t['Volume/Quantity Remaining']) || 0);   // non-numeric / blank -> 0
        g.vials += 1;
        if (t['Reserved For']) g.reserved = String(t['Reserved For']).trim();
        if (!g.cat && clean(t['Catalog Number'])) g.cat = clean(t['Catalog Number']);
      });
      const totalseq = tsOrder.map((key) => {
        const g = tsGroups[key];
        return {
          id: key, name: 'TotalSeq-' + g.ver + ' Hashtag ' + g.ht + ' (' + g.type + ')', category: 'TotalSeq / HTOs',
          container: 'vial', packSize: 1, usageUnit: 'µL', unit: 'µL',
          currentUnits: g.vol, currentContainers: g.vials, currentStock: g.vol,
          minStock: null, orderStatus: '', location: g.box, reservedForProject: g.reserved,
          lots: '', expiry: '', notes: g.vials + ' vial(s)' + (g.cat ? ' \u00b7 Cat ' + g.cat : '')
        };
      });
      if (kits.length || reagents.length || oligos.length || antibodies.length || totalseq.length) {
        // Dedupe by item_id. The same item can appear in more than one tab (e.g. an
        // oligo like OL003/BOA listed in both "Oligos" and "Reagents & Supplies") —
        // that caused duplicate rows and made oligos resolve to the Reagents category.
        // Keep one entry per id, preferring the dedicated tab over Reagents/Supplies.
        const CAT_RANK = { 'Oligos': 0, 'Antibodies': 1, 'TotalSeq': 2, '10X Kits': 3, 'Reagents': 4, 'Supplies': 5 };
        const rankOf = (c) => (CAT_RANK[c] != null ? CAT_RANK[c] : 9);
        const chosen = {};
        kits.concat(reagents, oligos, antibodies, totalseq).forEach((it) => {
          if (!it.id) return;
          const prev = chosen[it.id];
          if (!prev || rankOf(it.category) < rankOf(prev.category)) chosen[it.id] = it;   // prefer more specific category; first wins on ties
        });
        DATA.liveInventory = Object.keys(chosen).map((id) => chosen[id]);
        DATA.inventorySource = 'live';
      }
    } catch (e) { /* keep workbook fallback */ }
  }

  async function loadData() {
    const status = $('#dataStatus');
    try {
      const resp = await fetch(DATA_URL);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const buf = await resp.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      DATA = SchemaParse.parseWorkbook(wb);
      await loadLiveInventory();
      status.textContent = DATA.modalities.length + ' modalities · ' + DATA.kits.length + ' kits loaded';
      status.classList.add('ok');
      $('#handbookContent').innerHTML = HandbookContent.handbookHTML;
      if (window.Scheduling) Scheduling.render($('#schedulingContent'));
      inventoryBadge();
    } catch (err) {
      status.textContent = 'Could not load spreadsheet';
      status.classList.add('err');
      const de = $('#dataError');
      de.hidden = false;
      de.innerHTML = '<div class="placeholder-card"><strong>Spreadsheet did not load.</strong> ' +
        'You can still design the experiment below, but reagents &amp; cost need the spreadsheet. ' +
        'If you opened this file directly (file://), browsers block local reads — use a local server or GitHub Pages (see README). ' +
        'If it persists online, the SheetJS library CDN may be blocked; see README to vendor it locally.<br><br><code>' + String(err) + '</code></div>';
      console.error(err);
    }
  }

  // ---- Step 1: population → modality builder --------------------------------
  // Cells flow from a *population* (unsorted / sorted / stim / bulk) into one
  // downstream modality; some populations offer add-ons (ASAP on unsorted) or
  // a V(D)J add-on (any 5' chemistry). This structure captures the routing the
  // old flat checkbox list couldn't — e.g. that V(D)J rides on the 5' load and
  // never gets its own lane.
  const MODALITY_LABELS = {
    cite5: "5\u2032 CITE-seq", scrna5: "5\u2032 scRNA-seq (hashed)", flex: "Flex",
    asap: "ASAP-seq", bulkrna: "Bulk RNA-seq", bulktcrbcr: "Bulk TCR/BCR"
  };
  const FIVE_PRIME = new Set(['cite5', 'scrna5']); // chemistries that can carry V(D)J
  const POP_CONFIG = {
    unsorted: { label: 'Unsorted single-cell', desc: 'Whole thawed population, no enrichment', modalities: ['cite5', 'scrna5', 'flex'], asap: true },
    sorted:   { label: 'Sorted single-cell', desc: 'FACS-enriched populations', modalities: ['scrna5', 'flex'], asap: false },
    stim:     { label: 'Stimulated single-cell', desc: 'In-vitro stimulated aliquot', modalities: ['cite5', 'scrna5', 'flex'], asap: false },
    bulk:     { label: 'Bulk', desc: 'Per-sample, not droplet-loaded', modalities: ['bulkrna', 'bulktcrbcr'], asap: false }
  };

  // Selection state.
  let SEL = freshSelection();
  function freshSelection() {
    return {
      unsorted: { enabled: false, modality: null, asap: false, vdj: false },
      sorted:   { enabled: false, modality: null, vdj: false },
      stim:     { enabled: false, modality: null, vdj: false },
      bulk:     { enabled: false, modality: null }
    };
  }

  function applyMadiDefault() {
    SEL = {
      unsorted: { enabled: true, modality: 'cite5', asap: true, vdj: true },
      sorted:   { enabled: true, modality: 'scrna5', vdj: false },
      stim:     { enabled: true, modality: 'cite5', vdj: false },
      bulk:     { enabled: true, modality: 'bulkrna' }
    };
  }

  function renderPopulationBuilder() {
    const html = Object.keys(POP_CONFIG).map((popKey) => {
      const cfg = POP_CONFIG[popKey];
      const st = SEL[popKey];
      const modChoices = cfg.modalities.map((m) => `
        <label class="choice">
          <input type="radio" name="mod_${popKey}" data-pop-modality="${popKey}" value="${m}" ${st.modality === m ? 'checked' : ''} />
          ${esc(MODALITY_LABELS[m])}
        </label>`).join('');

      const fivePrimeChosen = FIVE_PRIME.has(st.modality);
      let addons = '';
      const addonBits = [];
      if (cfg.asap) {
        addonBits.push(`<label class="addon">
          <input type="checkbox" data-pop-asap="${popKey}" ${st.asap ? 'checked' : ''} />
          Add ASAP-seq <span class="addon-hint">(separate 3′/ATAC load from this population)</span>
        </label>`);
      }
      if (popKey !== 'bulk') {
        addonBits.push(`<label class="addon ${fivePrimeChosen ? '' : 'disabled'}">
          <input type="checkbox" data-pop-vdj="${popKey}" ${st.vdj ? 'checked' : ''} ${fivePrimeChosen ? '' : 'disabled'} />
          Add V(D)J (TCR/BCR) <span class="addon-hint">${fivePrimeChosen ? '(rides on the 5′ cDNA — no extra lane)' : '(needs a 5′ modality)'}</span>
        </label>`);
      }
      if (addonBits.length) addons = `<div class="addon-row">${addonBits.join('')}</div>`;

      const body = st.enabled ? `
        <div class="pop-body">
          <div>
            <div class="pop-choice-label">Downstream modality</div>
            <div class="choice-row">${modChoices}</div>
          </div>
          ${addons}
        </div>` : '';

      return `<div class="pop-card ${st.enabled ? 'on' : ''}">
        <label class="pop-head">
          <input type="checkbox" data-pop-enable="${popKey}" ${st.enabled ? 'checked' : ''} />
          <span class="pop-name">${esc(cfg.label)}</span>
          <span class="pop-desc">${esc(cfg.desc)}</span>
        </label>
        ${body}
      </div>`;
    }).join('');
    $('#populationBuilder').innerHTML = html;
  }

  function markCustomWorkflow() {
    // Any manual edit means the config is no longer the canned MADI preset.
    const box = $('#useMadiDefault');
    if (box) box.checked = false;
  }

  function onBuilderChange(e) {
    const t = e.target;
    let changed = false;
    if (t.matches('[data-pop-enable]')) {
      const k = t.dataset.popEnable;
      SEL[k].enabled = t.checked;
      if (!t.checked) {
        SEL[k].modality = null;
        if ('asap' in SEL[k]) SEL[k].asap = false;
        if ('vdj' in SEL[k]) SEL[k].vdj = false;
      }
      changed = true;
    } else if (t.matches('[data-pop-modality]')) {
      const k = t.dataset.popModality;
      SEL[k].modality = t.value;
      if (!FIVE_PRIME.has(t.value) && 'vdj' in SEL[k]) SEL[k].vdj = false; // Flex/bulk can't carry V(D)J
      changed = true;
    } else if (t.matches('[data-pop-asap]')) {
      SEL[t.dataset.popAsap].asap = t.checked;
      changed = true;
    } else if (t.matches('[data-pop-vdj]')) {
      SEL[t.dataset.popVdj].vdj = t.checked;
      changed = true;
    }
    if (changed) {
      markCustomWorkflow();
      renderPopulationBuilder();
      onSelectionChange();
    }
  }

  function initPopulationBuilder() {
    $('#populationBuilder').addEventListener('change', onBuilderChange);
    $('#useMadiDefault').addEventListener('change', (e) => {
      if (e.target.checked) applyMadiDefault();
      else SEL = freshSelection();
      renderPopulationBuilder();
      onSelectionChange();
    });
    renderPopulationBuilder();
  }

  /* ===== Unified input (real samples OR planning counts) + sort pops +
           navigator + explanation drawer ===== */

  const EXPLAIN = {
    inputMode: { title: 'Real samples vs. planning counts', body: 'Both paths run the identical pipeline. "I have my samples" uses the grid you fill in. "Planning / conceptual" synthesizes a sample set from summary counts (how many samples, patients, related lineages, timepoints, conditions) so you can size a batch before you have a real sample sheet — the synthetic set still obeys every biological rule (same-patient timepoints split across pools, related lineages kept apart, confounders spread).' },
    geneticPool: { title: 'Genetic pools (SNP demux)', body: 'Samples are partitioned into genetic pools of at most the cap. Within one pool no two samples may be from the same patient (e.g. different timepoints) or from genetically related people — that is what lets SNP-based demultiplexing separate individuals, and forces a patient\u2019s repeat timepoints into different pools so a later HTO layer can separate them too.' },
    samplesPerPool: { title: 'Max samples per pool', body: 'The SNP-demux capacity per genetic pool (lab handbook: up to ~20). Raising it lowers the number of pools (fewer HTOs, fewer super-pools) but packs more donors per pool. The alternative-options table shows the pool count and confounder-spread for each choice.' },
    allcells: { title: 'ALLCELLS control', body: 'ALLCELLS total = ALLCELLS % \u00d7 the per-sample pool contribution (e.g. 100% \u00d7 1.5M = 1.5M). That fixed total is split evenly across all pools, so more pools means less ALLCELLS per pool but the batch-wide total stays fixed at whatever one sample would contribute.' },
    perSampleAllocation: { title: 'Per-sample cell allocation', body: 'Each sample\u2019s thaw cells are split between the pooled load (goes into a genetic pool), the bulk RNA-seq reserve (set aside before pooling, needed for SNP demux), and the stimulation aliquot (conditions \u00d7 cells/condition). Leftover is spare; a deficit means you asked for more than the thaw yields.' },
    cellsLoadedPerLane: { title: 'Cells loaded per lane', body: 'For the 5\u2032 arms this is a super-load number your lab has custom-validated \u2014 NOT the standard 10x GEM-X 5\u2032 v3 cap (theirs is lower). For ASAP it is derived from 10x\u2019s documented ATAC v2 Recovery Efficiency Factor (\u2248 recovery/lane \u00d7 1.53). Update it in Assumptions if newer runs validate a different load.' },
    rawRecoveryPerLane: { title: 'Targeted recovery/lane (pre-QC)', body: 'Cells expected off a lane before computational QC/demux removal. Used as the cell basis for read-depth targets, since you sequence before QC removes anything. Based on your own prior-run observations, not a vendor figure \u2014 update as you gather data.' },
    qcRecoveryPerLane: { title: 'Post-QC recovery/lane', body: 'Cells expected to survive demultiplexing + QC per lane. Lane counts are set so that recovery/lane \u00d7 lanes meets your per-sample \u00d7 total-sample target (capped by available stained material).' },
    asapRecovery: { title: 'ASAP recovery convention', body: 'ASAP lane count uses the TARGET recovery/lane (not the loaded number). The ATAC library and the combined ADT/HTO library share the same nuclei basis because they come off the same GEM wells.' },
    stainingTarget: { title: 'Cells to stain / staining ceiling', body: 'Availability for GEM loading is min(raw pooled superpool, cells you chose to stain) \u00d7 staining/wash efficiency \u2014 you can\u2019t load antibody-tagged cells you never stained. If a target needs more than \u201cavailable\u201d can supply you\u2019ll see a shortfall flag; raise the staining target (more lyo panels) or the per-pool take.' },
    dynamicLanes: { title: 'Dynamic sort-lane assignment', body: 'Each selected population\u2019s estimated sorted count is compared to the per-lane load. Populations with enough cells get a dedicated lane, capped at the load (extra supply isn\u2019t loaded \u2014 the cap is not a quota). Smaller populations are bin-packed (largest-first) into shared lanes. A lane\u2019s libraries = GEX always, + VDJ-TCR if any member is T-lineage, + VDJ-BCR if any is B-lineage.' },
    sortFreq: { title: 'Sort population frequencies', body: 'Presort = expected PBMC fraction; empirical = observed sorted rate calibrated from a prior run (53.2M cells loaded \u2192 HSPC 13.2k / pDC 34.4k / cDC 517.5k / Treg 578.9k recovered). The empirical rates already fold in real sort losses, so the recovery adjustment defaults to 1.0.' },
    libraryPooling: { title: 'Library pooling & submission', body: 'Real practice: pool WITHIN a library type and submit one pooled lane per type (1\u00d7 GEX, 1\u00d7 VDJ-TCR, 1\u00d7 VDJ-BCR, 1\u00d7 CSP/ADT, 1\u00d7 ATAC) \u2014 not everything into one mixed pool. Normalize each library to equal molarity, then combine equal-molar volumes proportional to each library\u2019s read demand. The exact route (YCGA vs Biohub) may differ.' },
    thawCapacity: { title: 'Thaw capacity', body: 'People available \u00d7 max samples one person can thaw in the working window (19). Exceeding it means you should add a person or split the thaw across days.' },
    confounderSpread: { title: 'Confounder spread', body: 'A 0\u2013100% score for how evenly a flagged confounder\u2019s values (e.g. timepoints, conditions) are distributed across the genetic pools. 100% means each pool has a near-identical mix; a low score means some pools are dominated by one value (e.g. a pool that is almost all V00), which can confound batch effects with biology. The pooling algorithm maximizes this while never breaking the hard same-patient / same-lineage rule.' },
    laneEdit: { title: 'Adjusting lanes per modality', body: 'The tool computes lane counts to hit your per-sample cell targets. You can override any modality here \u2014 e.g. drop ASAP from 16 to 14 lanes to save reagents. Cells recovered per sample scale roughly linearly with lanes (\u2248 lanes \u00d7 recovered cells/lane \u00f7 samples), so fewer lanes means fewer cells/sample. The ~cells/sample figure is an estimate to help you weigh the trade-off; your chosen lane counts flow through to tube labels, the chip layout, index assignments, and the reagent/cost estimate. Reducing lanes below the computed value means you should confirm the resulting cells/sample is still adequate for your assay.' },
    poolComposition: { title: 'Pool composition & ALLCELLS', body: 'Each genetic pool combines the per-sample pooled contributions of its members, plus an even share of the batch-wide ALLCELLS control (ALLCELLS % \u00d7 one sample\u2019s pool contribution, split across all pools). ALLCELLS is a common reference aliquot loaded into every pool so cross-pool batch effects can be normalized during analysis.' },
    prepRound: { title: 'Prep round', body: 'Which attempt at preparing this library the Qubit reading is from \u2014 e.g. 1 for the first prep, 2 if the library had to be re-prepared. This lets you keep Qubit values from repeat preps distinct (a library that was made twice will have a round-1 and a round-2 reading), and ties into the Attempts log on Library status.' }
  };

  function infoDot(key) {
    return '<button type="button" class="info-i" data-explain="' + key + '" title="What\u2019s this?" aria-label="Explain">i</button>';
  }

  function initPlanUI() {
    document.querySelectorAll('input[name="inputMode"]').forEach((r) => {
      r.addEventListener('change', (e) => setInputMode(e.target.value));
    });
    const pc = $('#planningCounts');
    if (pc) pc.addEventListener('input', () => { if (PLAN_INPUT === 'counts') { updateSampleCount(); renderThaw(); renderAllocation(); if (poolingReady()) runComputePooling(false); onSelectionChange(); } });
    // Section 2 thaw inputs (cells/sample, people)
    ['scen_cellsPerSample', 'scen_nPeople'].forEach((id) => {
      const el = $('#' + id); if (el) el.addEventListener('input', () => { renderThaw(); renderAllocation(); updateAccordion(); });
    });
    // Section 4 per-sample allocation inputs
    ['scen_poolContrib', 'scen_bulkTarget', 'scen_stimPerCond', 'scen_stimN'].forEach((id) => {
      const el = $('#' + id); if (el) el.addEventListener('input', () => { renderAllocation(); updateAccordion(); });
    });
    renderSortToggles();
    initExplainDrawer();
    initNav();
    initAccordion();
    setInputMode(PLAN_INPUT);
  }

  function setInputMode(mode) {
    PLAN_INPUT = mode === 'counts' ? 'counts' : 'grid';
    const isCounts = PLAN_INPUT === 'counts';
    const gw = $('#gridInputWrap'); if (gw) gw.hidden = isCounts;
    const cw = $('#countsInputWrap'); if (cw) cw.hidden = !isCounts;
    const r = document.querySelector('input[name="inputMode"][value="' + PLAN_INPUT + '"]'); if (r) r.checked = true;
    updateSampleCount();
    onSelectionChange();
    renderThaw(); renderAllocation();
    if (poolingReady()) runComputePooling(false);
    updateNav();
  }

  function readPlanningCounts() {
    const g = (id, def) => { const el = $('#' + id); return el && el.value !== '' ? Number(el.value) : def; };
    return {
      nSamples: g('pc_nSamples', 54), nPatients: g('pc_nPatients', 27),
      nLineages: g('pc_nLineages', 27), nTimepoints: g('pc_nTimepoints', 2),
      nConditions: g('pc_nConditions', 1)
    };
  }

  function renderSortToggles() {
    const host = $('#sortToggles');
    if (!host || !window.Pooling) return;
    const M = Pooling.SORT_MODEL;
    const pops = M.POPULATIONS.concat(CUSTOM_SORT_POPS.filter((p) => M.POPULATIONS.indexOf(p) < 0));
    host.innerHTML = pops.map((p) =>
      '<button type="button" class="pop-btn' + (SORT_SEL.has(p) ? ' active' : '') + '" data-sortpop="' + escAttr(p) + '">' +
      esc((M.DISPLAY && M.DISPLAY[p]) || p) + '</button>').join('')
      + '<button type="button" class="pop-btn" id="sortPopAdd" style="border-style:dashed">+ custom</button>';
    host.onclick = (e) => {
      if (e.target.id === 'sortPopAdd') { const name = (prompt('Custom sort population name:') || '').trim(); if (!name) return; if (CUSTOM_SORT_POPS.indexOf(name) < 0) CUSTOM_SORT_POPS.push(name); SORT_SEL.add(name); renderSortToggles(); onSelectionChange(); if (poolingReady()) runComputePooling(false); return; }
      const b = e.target.closest('[data-sortpop]'); if (!b) return;
      const p = b.dataset.sortpop;
      if (SORT_SEL.has(p)) SORT_SEL.delete(p); else SORT_SEL.add(p);
      b.classList.toggle('active');
      onSelectionChange();
      if (poolingReady()) runComputePooling(false);
    };
    // sort panel: spreadsheet-style editable table (paste-to-grow + add rows)
    renderSortPanelTable();
  }
  function renderSortPanelTable() {
    const host = $('#sortPanelTable'); if (!host) return;
    const MINROWS = 4;
    while (SORT_PANEL.length < MINROWS) SORT_PANEL.push({ channel: '', marker: '', ul: '' });
    const nPools = (function () { try { const c = computePooling(); return (c && c.poolRes && c.poolRes.nPools) || 8; } catch (e) { return 8; } })();
    const over = nPools + 1;
    let tot = 0;
    const rows = SORT_PANEL.map((r, i) => {
      const per = (r.ul === '' || r.ul == null) ? null : Number(r.ul) || 0; if (per != null) tot += per;
      return '<tr>'
        + '<td><input class="spx" data-r="' + i + '" data-c="0" value="' + escAttr(r.channel || '') + '" style="width:110px"></td>'
        + '<td><input class="spx" data-r="' + i + '" data-c="1" value="' + escAttr(r.marker || '') + '" style="width:120px"></td>'
        + '<td><input class="spx num" data-r="' + i + '" data-c="2" value="' + escAttr(r.ul == null ? '' : r.ul) + '" style="width:70px"></td>'
        + '<td class="num">' + (per == null ? '\u2014' : Math.round(per * over * 100) / 100) + '</td>'
        + '<td><button class="btn tiny" data-sp-del="' + i + '">\u2715</button></td></tr>';
    }).join('');
    host.innerHTML = '<div style="overflow:auto"><table class="cost-table"><thead><tr><th>Channel</th><th>Marker</th><th class="num">µL / pool</th><th class="num">Total for ' + nPools + ' pools (+1)</th><th></th></tr></thead><tbody>' + rows
      + '<tr><td colspan="2"><strong>Total Ab / pool</strong></td><td class="num"><strong>' + (Math.round(tot * 100) / 100) + '</strong></td><td class="num"><strong>' + (Math.round(tot * over * 100) / 100) + '</strong></td><td></td></tr>'
      + '</tbody></table></div><div class="row-actions" style="margin-top:6px"><button class="btn ghost" id="spAddRow">+ Add row</button> <span class="muted small">Tip: paste multiple rows straight from Excel into any cell.</span></div>';

    const setCell = (ri, ci, val) => { const key = ci === 0 ? 'channel' : (ci === 1 ? 'marker' : 'ul'); while (SORT_PANEL.length <= ri) SORT_PANEL.push({ channel: '', marker: '', ul: '' }); SORT_PANEL[ri][key] = (ci === 2 ? val.replace(/[^0-9.]/g, '') : val); };
    host.querySelectorAll('.spx').forEach((el) => {
      el.addEventListener('input', () => { setCell(+el.dataset.r, +el.dataset.c, el.value); onSelectionChange(); });
      el.addEventListener('blur', () => renderSortPanelTable());
      el.addEventListener('paste', (e) => {
        const text = (e.clipboardData || window.clipboardData).getData('text');
        if (!text || (text.indexOf('\t') < 0 && text.indexOf('\n') < 0)) return;   // single value: let default paste happen
        e.preventDefault();
        const startR = +el.dataset.r, startC = +el.dataset.c;
        text.replace(/\r/g, '').split('\n').forEach((line, ri) => { if (line === '' && ri > 0) return;
          line.split('\t').forEach((cell, ci) => { const c = startC + ci; if (c > 2) return; setCell(startR + ri, c, cell.trim()); });
        });
        onSelectionChange(); renderSortPanelTable();
      });
    });
    const add = $('#spAddRow'); if (add) add.addEventListener('click', () => { SORT_PANEL.push({ channel: '', marker: '', ul: '' }); renderSortPanelTable(); });
    host.querySelectorAll('button[data-sp-del]').forEach((b) => b.addEventListener('click', () => { SORT_PANEL.splice(+b.dataset.spDel, 1); onSelectionChange(); renderSortPanelTable(); }));
  }
  function sortSelList() {
    // Built-in populations first (in model order), then any user-added custom ones,
    // keeping only those currently selected. Customs must be included here or they
    // vanish from lane counts, the workflow summary and saved state.
    const base = (window.Pooling ? Pooling.SORT_MODEL.POPULATIONS : []);
    const all = base.concat(CUSTOM_SORT_POPS.filter((p) => base.indexOf(p) < 0));
    return all.filter((p) => SORT_SEL.has(p));
  }

  // Global batch-scenario assumptions (the colleague's parameters), read from
  // the Assumptions step; used by both the sort-lane math and the scenario view.
  function readScenarioAssumptions() {
    const g = (id, def) => { const el = $('#' + id); return el && el.value !== '' ? Number(el.value) : def; };
    const presort = { HSC: g('scen_pre_HSC', 0.0005), pDC: g('scen_pre_pDC', 0.003), cDC: g('scen_pre_cDC', 0.007), Treg: g('scen_pre_Treg', 0.03), Trm: g('scen_pre_Trm', 0.005), AllT: g('scen_pre_AllT', 0.45), AllB: g('scen_pre_AllB', 0.10) };
    // empirical rates measured for HSC/pDC/cDC/Treg; Trm/AllT/AllB reuse presort
    const empirical = { HSC: g('scen_emp_HSC', 0.000248), pDC: g('scen_emp_pDC', 0.000647), cDC: g('scen_emp_cDC', 0.009734), Treg: g('scen_emp_Treg', 0.010889), Trm: presort.Trm, AllT: presort.AllT, AllB: presort.AllB };
    return {
      cellsPerSample: g('scen_cellsPerSample', 5000000),
      poolContributionPerSample: g('scen_poolContrib', 1500000),
      bulkTarget: g('scen_bulkTarget', 500000),
      stimPerCond: g('scen_stimPerCond', 200000),
      stimN: g('scen_stimN', 5),
      nPeople: g('scen_nPeople', 3),
      maxSamplesPerPerson: g('scen_maxPerPerson', 19),
      unsortAmt: g('scen_unsortAmt', 1200000),
      asapAmt: g('scen_asapAmt', 1200000),
      cellsLoadedPerLane: g('scen_cellsLoadedPerLane', 85000),
      rawRecoveryPerLane: g('scen_rawRecovery', 45000),
      qcRecoveryPerLane: g('scen_qcRecovery', 30000),
      targetRecoveryAsapPerLane: g('scen_asapTargetPerLane', 10000),
      asapPostQcPerLane: g('scen_asapPostQc', 9000),
      // per-sample recovery targets — shared with the cost engine (same input ids),
      // so the pooling preview and the built plan use one value per arm
      targetRecoveryUnsortPerSample: g('opt_chem_cite5_targetCellsPerSample', 7500),
      targetRecoveryAsapPerSample: g('opt_chem_asap_targetCellsPerSample', 3000),
      allcellsPct: g('scen_allcellsPct', 1),
      nucleiRecoveryFactor: g('scen_nucleiFactor', 1.53),
      sortRecoveryEff: g('scen_sortRecoveryEff', 1.0),
      stainEff: { unsort: g('scen_effUnsort', 0.85), asap: g('scen_effAsap', 0.75), sort: g('scen_effSort', 0.85) },
      populationFrequencyPresort: presort,
      populationFrequencyEmpirical: empirical,
      // reads asked per arm (Section 7), read from the cost-engine ids
      reads: {
        unsort: { gex: g('opt_chem_cite5_readsGEX', 35000), adt: g('opt_chem_cite5_readsADT', 5000), vdj: g('opt_chem_vdj_readsTCR', 5000), hto: g('opt_chem_cite5_readsHTO', 1000) },
        asap: { atac: g('opt_chem_asap_readsATAC', 25000), adt: g('opt_chem_asap_readsADT', 5000), hto: g('opt_chem_asap_readsHTO', 1000) },
        sort: { gex: g('opt_chem_scrna5_readsGEX', 35000), vdj: g('opt_chem_vdj_readsTCR', 5000), hto: g('opt_chem_scrna5_readsHTO', 1000) }
      }
    };
  }

  // Sort detail for the cost engine (dynamic sort lanes from selected pops).
  function buildSortDetail() {
    if (!window.Pooling) return null;
    const pops = sortSelList();
    if (!pops.length) return null;
    const a = readScenarioAssumptions();
    const nSamples = (samplesFromGrid().samples || []).length || 0;
    const cap = Number(($('#opt_cap') || {}).value) || 20;
    const nPools = nSamples ? Math.ceil(nSamples / cap) : 1;
    // sortable cells ≈ total pooled − unsort/ASAP superpool takes, × sort staining eff
    const totalPooled = nSamples * a.poolContributionPerSample;
    const sortSuperRaw = Math.max(0, totalPooled - nPools * a.unsortAmt - nPools * a.asapAmt);
    const avail = sortSuperRaw * a.stainEff.sort;
    const emp = a.populationFrequencyEmpirical;
    const popSortedCells = {};
    pops.forEach((p) => { popSortedCells[p] = avail * (emp[p] || 0) * a.sortRecoveryEff; });
    return { popSortedCells, cellsLoadedPerLane: a.cellsLoadedPerLane };
  }

  // Build a full explore scenario from the ACTUAL plan, for the numbers view.
  // Lane counts from exploreScenario (the source of truth) for the cost engine.
  // Lane counts come from the cost engine (target-recovered/sample ÷ recovered/
  // lane; sort = 1 lane/population). We feed these into the scenario so the
  // flowchart shows the SAME lanes as the reagent calc. The scenario's cell-flow
  // then just verifies there are enough cells to load them.
  let LANE_OVERRIDE = null;                 // { unsort, asap, sort } when the user edits lanes
  let LANE_COMPUTED = null;                 // the auto-computed baseline (for the impact display)

  // Recovered cells per GEM lane for a modality bucket, read from the SAME
  // cell-flow assumptions the lane counts are computed from (honoring any
  // Cell_Flow_Assumptions overrides), so the cells/sample estimate is consistent
  // with the lane math instead of a separate hardcoded guess. 5' buckets (unsort,
  // sort, stim) use the scRNA 5' recovery; asap and flex use their own.
  function recoveredPerLane(mod) {
    const chem = mod === 'asap' ? 'asap' : (mod === 'flex' ? 'flex' : 'scrna5');
    try {
      const opts = readOpts();
      const fromOpts = opts.chems && opts.chems[chem] && opts.chems[chem].recoveryPerLane;
      if (fromOpts != null && fromOpts !== '' && !isNaN(fromOpts)) return Number(fromOpts);
      const prof = CostEngine.CHEM_ASSUMPTIONS[chem];
      const f = prof && prof.fields.find((x) => x.key === 'recoveryPerLane');
      return f ? f.def : 0;
    } catch (e) { return 0; }
  }

  function computeDefaultLanes(nSamples, nPools, samples) {
    if (!DATA || !window.CostEngine) return null;
    try {
      const cost = CostEngine.computeCost(DATA, {
        armInstances: buildArmInstances(SEL), nSamples, samples, nPools, superPools: [], opts: readOpts()
      });
      let unsort = 0, asap = 0, sort = 0;
      (cost.laneBreakdown || []).forEach((l) => {
        if (l.chem === 'asap') asap += l.lanes;
        else if (l.population === 'sorted') sort += l.lanes;
        else if (l.population === 'unsorted' && l.laneChem === "5'") unsort += l.lanes;
      });
      return { unsort, asap, sort };
    } catch (e) { return null; }
  }

  function laneOverridesFromCost(nSamples, nPools, samples) {
    if (LANE_OVERRIDE) return { unsort: LANE_OVERRIDE.unsort, asap: LANE_OVERRIDE.asap, sort: LANE_OVERRIDE.sort };
    return computeDefaultLanes(nSamples, nPools, samples);
  }

  function scenarioForPlan(plan) {
    if (!window.Pooling) return null;
    const a = readScenarioAssumptions();
    const nSamples = plan.nSamples || 0;
    const nPools = plan.nPools || 1;
    const samplesPerPool = Math.max(1, Math.round(nSamples / nPools));
    const arms = {
      unsort: (plan.armInstances || []).some((x) => x.chem === 'cite5' || (x.population === 'unsorted' && x.chem === 'scrna5')),
      asap: (plan.armInstances || []).some((x) => x.chem === 'asap'),
      sort: (plan.armInstances || []).some((x) => x.laneMode === 'perSortPop')
    };
    return Pooling.exploreScenario(Object.assign({}, a, {
      nSamples, samplesPerPool, sortPopulations: sortSelList(), arms,
      laneOverrides: laneOverridesFromCost(nSamples, nPools, plan.samples)
    }));
  }

  /* ---- navigator ---- */
  const NAV_STEPS = [
    { key: 'modalities', label: 'Design', el: 'acc-1' },
    { key: 'samples', label: 'Samples', el: 'acc-2' },
    { key: 'assumptions', label: 'Assumptions', el: 'acc-3' },
    { key: 'allocation', label: 'Allocation', el: 'acc-4' },
    { key: 'staining', label: 'Lyo staining', el: 'acc-6' },
    { key: 'pooling', label: 'Pooling', el: 'acc-5' },
    { key: 'sequencing', label: 'Sequencing', el: 'acc-7' },
    { key: 'build', label: 'Build plan', el: 'stepRun' }
  ];
  let POOL_DONE = false;
  function initNav() {
    const host = $('#planNav'); if (!host) return;
    host.innerHTML = '<div class="nav-title">Workflow</div>' + NAV_STEPS.map((s) =>
      '<button type="button" class="nav-step" data-nav="' + s.el + '"><span class="nav-dot"></span>' + esc(s.label) + '</button>').join('');
    host.addEventListener('click', (e) => {
      const b = e.target.closest('[data-nav]'); if (!b) return;
      const el = document.getElementById(b.dataset.nav);
      if (!el) return;
      if (el.classList.contains('acc') && !el.classList.contains('open')) {
        document.querySelectorAll('.acc').forEach((s) => { s.classList.remove('open'); const h = s.querySelector('.acc-head'); if (h) h.setAttribute('aria-expanded', 'false'); });
        el.classList.add('open'); const h = el.querySelector('.acc-head'); if (h) h.setAttribute('aria-expanded', 'true');
        updateAccordion();
      }
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    updateNav();
  }
  function navComplete() {
    const arms = buildArmInstances(SEL);
    const nSamp = (samplesFromGrid().samples || []).length;
    const alloc = currentAllocation();
    return {
      modalities: arms.length > 0,
      samples: nSamp > 0 && thawStatus().ok,
      assumptions: arms.length > 0,
      allocation: !!alloc && alloc.ok,
      pooling: POOL_DONE,
      staining: arms.some((a) => a.chem === 'cite5' || a.chem === 'asap'),
      arms: arms.length > 0,
      sequencing: true,
      build: !!LASTPLAN,
      save: !!CURRENT_EXP_ID
    };
  }
  function updateNav() {
    const host = $('#planNav'); if (!host) return;
    const done = navComplete();
    NAV_STEPS.forEach((s) => {
      const btn = host.querySelector('[data-nav="' + s.el + '"]');
      if (!btn) return;
      btn.classList.toggle('done', !!done[s.key]);
    });
  }

  /* ---- accordion ---- */
  const ACC_KEY = { 'acc-1': 'modalities', 'acc-2': 'samples', 'acc-3': 'assumptions', 'acc-4': 'allocation', 'acc-5': 'pooling', 'acc-6': 'staining', 'acc-7': 'sequencing' };
  function initAccordion() {
    document.querySelectorAll('.acc .acc-head').forEach((head) => {
      head.addEventListener('click', () => {
        const sec = head.closest('.acc');
        const isOpen = sec.classList.contains('open');
        // accordion: open the clicked one, collapse others (keep it simple + tidy)
        document.querySelectorAll('.acc').forEach((s) => { s.classList.remove('open'); const h = s.querySelector('.acc-head'); if (h) h.setAttribute('aria-expanded', 'false'); });
        if (!isOpen) { sec.classList.add('open'); head.setAttribute('aria-expanded', 'true'); }
        updateAccordion();
      });
    });
    updateAccordion();
  }
  function accSummary(key) {
    const arms = buildArmInstances(SEL);
    if (key === 'modalities') {
      if (!arms.length) return '';
      const names = Array.from(new Set(arms.map((a) => a.label || a.modality))).join(', ');
      const sorts = sortSelList(); const sortTxt = arms.some((a) => a.laneMode === 'perSortPop') && sorts.length ? ' · sort: ' + sorts.join(', ') : '';
      return names + sortTxt;
    }
    if (key === 'samples') {
      const n = (samplesFromGrid().samples || []).length;
      if (!n) return '';
      const t = thawStatus();
      return n + (PLAN_INPUT === 'counts' ? ' synthetic' : '') + ' samples · ' + (($('#scen_nPeople') || {}).value || '?') + ' thawing · ' + (t.ok ? 'within thaw capacity' : 'OVER thaw capacity');
    }
    if (key === 'allocation') {
      const a = currentAllocation(); if (!a) return '';
      return a.ok ? Math.round(a.committed).toLocaleString() + ' cells/sample committed · OK' : 'DEFICIT ' + Math.round(-a.leftover).toLocaleString() + '/sample';
    }
    if (key === 'assumptions') {
      const a = readScenarioAssumptions();
      return 'pool ' + (a.poolContributionPerSample / 1e6) + 'M/sample · load ' + a.cellsLoadedPerLane.toLocaleString() + '/lane';
    }
    if (key === 'pooling') { return POOL_DONE && LASTPLAN ? (LASTPLAN.nPools || '?') + ' genetic pools' : ''; }
    if (key === 'staining') {
      const rows = currentLyo(); if (!rows || !rows.rows.length) return '';
      return rows.rows.map((r) => r.label.replace(/ .*/, '') + ' ' + (r.stainCells / 1e6) + 'M→' + r.vials + ' vials').join(' · ');
    }
    if (key === 'sequencing') { const gx = ($('#opt_chem_cite5_readsGEX') || $('#opt_chem_scrna5_readsGEX') || {}).value; const at = ($('#opt_chem_asap_readsATAC') || {}).value; return [gx ? 'GEX ' + gx : '', at ? 'ATAC ' + at : ''].filter(Boolean).join(' · ') + (gx || at ? ' reads/cell' : ''); }
    return '';
  }
  function updateAccordion() {
    const done = navComplete();
    document.querySelectorAll('.acc').forEach((sec) => {
      const key = ACC_KEY[sec.id]; if (!key) return;
      const isOpen = sec.classList.contains('open');
      const statusEl = sec.querySelector('[data-status]');
      const summaryEl = sec.querySelector('.acc-summary');
      const isDone = !!done[key];
      if (statusEl) { statusEl.textContent = isDone ? '\u2713' : '\u2013'; statusEl.classList.toggle('is-done', isDone); }
      const summary = accSummary(key);
      if (summaryEl) {
        if (!isOpen && summary) { summaryEl.textContent = summary; summaryEl.hidden = false; }
        else summaryEl.hidden = true;
      }
    });
  }

  /* ---- Section 2: thaw capacity ---- */
  function thawStatus() {
    const n = (samplesFromGrid().samples || []).length;
    const people = Number(($('#scen_nPeople') || {}).value) || 0;
    const perPerson = Number(($('#scen_maxPerPerson') || {}).value) || 19;
    return Pooling.thawCapacity(n, people, perPerson);
  }
  function renderThaw() {
    const el = $('#thawMsg'); if (!el) return;
    const n = (samplesFromGrid().samples || []).length;
    if (!n) { el.hidden = true; return; }
    const t = thawStatus();
    el.hidden = false;
    el.className = 'feas-msg ' + (t.ok ? 'feas-ok' : 'feas-flag');
    el.textContent = t.message;
  }

  /* ---- Section 3: per-sample cell allocation ---- */
  function currentAllocation() {
    if (!window.Pooling) return null;
    const arms = buildArmInstances(SEL);
    if (!arms.length) return null;
    const a = readScenarioAssumptions();
    if (!a.cellsPerSample) return null;
    return Pooling.perSampleAllocation({
      cellsPerSample: a.cellsPerSample,
      poolContribution: a.poolContributionPerSample,
      bulkPerSample: a.bulkTarget,
      stimPerSample: a.stimPerCond * a.stimN,
      hasBulk: arms.some((x) => x.population === 'bulk'),
      hasStim: arms.some((x) => x.population === 'stim')
    });
  }
  function renderAllocation() {
    const host = $('#allocOutput'); if (!host) return;
    const a = currentAllocation();
    if (!a) { host.innerHTML = '<p class="empty">Pick modalities (Section 1) and set cells/sample (Section 2).</p>'; return; }
    const denom = Math.max(a.cellsPerSample, a.committed) || 1;
    const colour = { pool: '#33257A', bulk: '#9A84FB', stim: '#5A44D6', leftover: '#cfd6cf' };
    const bar = a.items.map((i) => i.amount > 0 ? '<span title="' + esc(i.label) + '" style="display:inline-block;height:16px;width:' + (i.amount / denom * 100) + '%;background:' + (colour[i.type] || '#ccc') + '"></span>' : '').join('') +
      (a.deficit ? '<span style="display:inline-block;height:16px;width:' + (-a.leftover / denom * 100) + '%;background:#ab3939"></span>' : '');
    const rows = a.items.map((i) => '<tr><td>' + esc(i.label) + '</td><td class="num">' + Math.round(i.amount).toLocaleString() + '</td></tr>').join('');
    host.innerHTML =
      '<div class="alloc-bar" style="display:flex;border-radius:6px;overflow:hidden;margin:8px 0">' + bar + '</div>' +
      '<table class="cost-table"><thead><tr><th>Per-sample allocation</th><th class="num">cells / sample</th></tr></thead><tbody>' + rows +
      '<tr class="tot"><td>Cells available / sample</td><td class="num">' + Math.round(a.cellsPerSample).toLocaleString() + '</td></tr></tbody></table>' +
      '<div class="feas-msg ' + (a.ok ? 'feas-ok' : 'feas-flag') + '">' + esc(a.message) + '</div>' +
      '<p class="ph-note">The pool contribution is what enters the genetic pool; the CITE / ASAP / sort split happens <em>after</em> pooling (see the pipeline flow once you compute the strategy).</p>';
  }

  /* ---- Section 5: lyo panel staining ---- */
  let LYO_SEL = {}; // chem -> { stainCells, cocktail }
  function stainingArms() {
    return buildArmInstances(SEL).filter((a) => a.chem === 'cite5' || a.chem === 'asap')
      .filter((a, i, arr) => arr.findIndex((b) => b.chem === a.chem) === i);
  }
  function renderLyoInputs(arms) {
    const host = $('#lyoInputs'); if (!host || !window.Pooling) return;
    const sa = stainingArms();
    if (!sa.length) { host.innerHTML = '<p class="empty">No antibody-stained modality selected (CITE-seq or ASAP-seq).</p>'; renderLyo(); return; }
    host.innerHTML = sa.map((a) => {
      const fam = a.chem === 'asap' ? 'asap' : 'cite';
      const opts = Pooling.COCKTAILS[fam];
      const sel = LYO_SEL[a.chem] || {};
      const optHtml = opts.map((o) => '<option' + (sel.cocktail === o ? ' selected' : '') + '>' + esc(o) + '</option>').join('');
      return '<div class="lyo-row"><span class="lyo-mod">' + esc(a.label || a.modality) + '</span>' +
        '<label>cells to stain<input type="number" class="lyo-cells" data-chem="' + a.chem + '" value="' + (sel.stainCells || 1500000) + '" step="100000" /></label>' +
        '<label>cocktail (' + (fam === 'asap' ? 'TotalSeq-A' : 'TotalSeq-C') + ')<select class="lyo-cocktail" data-chem="' + a.chem + '">' + optHtml + '</select></label></div>';
    }).join('');
    host.oninput = host.onchange = () => { readLyoInputs(); renderLyo(); if (poolingReady()) runComputePooling(false); updateAccordion(); };
    readLyoInputs(); renderLyo();
  }
  function readLyoInputs() {
    document.querySelectorAll('.lyo-cells').forEach((el) => { const c = el.dataset.chem; LYO_SEL[c] = LYO_SEL[c] || {}; LYO_SEL[c].stainCells = Number(el.value) || 0; });
    document.querySelectorAll('.lyo-cocktail').forEach((el) => { const c = el.dataset.chem; LYO_SEL[c] = LYO_SEL[c] || {}; LYO_SEL[c].cocktail = el.value; });
  }
  function currentLyo() {
    if (!window.Pooling) return null;
    const sa = stainingArms();
    if (!sa.length) return { rows: [], totalVials: 0 };
    return Pooling.lyoStaining({
      modalities: sa.map((a) => ({ key: a.chem, label: a.label || a.modality, family: a.chem === 'asap' ? 'asap' : 'cite', stainCells: (LYO_SEL[a.chem] || {}).stainCells || 1500000, cocktail: (LYO_SEL[a.chem] || {}).cocktail }))
    });
  }
  function renderLyo() {
    const host = $('#lyoOutput'); if (!host) return;
    const l = currentLyo();
    if (!l || !l.rows.length) { host.innerHTML = ''; return; }
    const rows = l.rows.map((r) => '<tr><td>' + esc(r.label) + '</td><td class="num">' + r.stainCells.toLocaleString() + '</td><td class="num">' + r.panels + '</td><td class="num">' + r.vials + '</td><td>' + esc(r.cocktail) + '</td></tr>').join('');
    host.innerHTML = '<table class="cost-table"><thead><tr><th>Modality</th><th class="num">Stain</th><th class="num">Panels</th><th class="num">Lyo vials</th><th>Cocktail</th></tr></thead><tbody>' + rows +
      '<tr class="tot"><td colspan="3">Total lyo vials</td><td class="num">' + l.totalVials + '</td><td></td></tr></tbody></table>' +
      '<p class="ph-note">Up to ' + l.stainPerPanel.toLocaleString() + ' cells per panel of ' + l.vialsPerPanel + ' vials. CITE-seq \u2192 TotalSeq-C, ASAP-seq \u2192 TotalSeq-A.</p>';
  }

  /* ---- explanation drawer ---- */
  function initExplainDrawer() {
    document.addEventListener('click', (e) => {
      const t = e.target.closest('[data-explain]');
      if (t) { e.preventDefault(); openExplain(t.dataset.explain); return; }
      if (e.target.closest('#explainClose') || e.target.id === 'explainScrim') closeExplain();
    });
  }
  function openExplain(key) {
    const info = EXPLAIN[key]; if (!info) return;
    const d = $('#explainDrawer'); if (!d) return;
    $('#explainTitle').textContent = info.title;
    $('#explainBody').textContent = info.body;
    d.classList.add('open');
    const scrim = $('#explainScrim'); if (scrim) scrim.hidden = false;
  }
  function closeExplain() {
    const d = $('#explainDrawer'); if (d) d.classList.remove('open');
    const scrim = $('#explainScrim'); if (scrim) scrim.hidden = true;
  }

  // Turn the selection into concrete "arm instances" — one per cell load.
  // Each carries its loading chemistry (drives cells/GEM + reads assumptions),
  // its libraries, whether V(D)J rides along, and how its lanes are counted.
  function buildArmInstances(sel) {
    const arms = [];
    const make = (population, modality, vdj) => {
      const spec = {
        cite5:      { chem: 'cite5',      libraries: ['GEX', 'ADT', 'HTO'], laneChem: "5'" },
        scrna5:     { chem: 'scrna5',     libraries: ['GEX', 'HTO'],        laneChem: "5'" },
        flex:       { chem: 'flex',       libraries: ['FlexGEX'],            laneChem: 'Flex' },
        asap:       { chem: 'asap',       libraries: ['ATAC', 'ADT', 'HTO'], laneChem: "3'/ATAC" },
        bulkrna:    { chem: 'bulkrna',    libraries: ['BulkGEX'],            laneChem: 'bulk' },
        bulktcrbcr: { chem: 'bulktcrbcr', libraries: ['BulkTCR', 'BulkBCR'], laneChem: 'bulk' }
      }[modality];
      const libs = spec.libraries.slice();
      const carriesVdj = !!vdj && FIVE_PRIME.has(modality);
      if (carriesVdj) libs.push('TCR', 'BCR');
      let laneMode = 'pooled';
      if (population === 'sorted') laneMode = 'perSortPop';
      if (modality === 'bulkrna' || modality === 'bulktcrbcr') laneMode = 'none';
      return {
        key: population + '_' + modality, population, modality,
        chem: spec.chem, laneChem: spec.laneChem, libraries: libs, vdj: carriesVdj, laneMode
      };
    };
    if (sel.unsorted.enabled && sel.unsorted.modality) {
      arms.push(make('unsorted', sel.unsorted.modality, sel.unsorted.vdj));
      if (sel.unsorted.asap) arms.push(make('unsorted', 'asap', false));
    }
    if (sel.sorted.enabled && sel.sorted.modality) arms.push(make('sorted', sel.sorted.modality, sel.sorted.vdj));
    if (sel.stim.enabled && sel.stim.modality) arms.push(make('stim', sel.stim.modality, sel.stim.vdj));
    if (sel.bulk.enabled && sel.bulk.modality) arms.push(make('bulk', sel.bulk.modality, false));
    return arms;
  }

  // Which loading chemistries are in play (drives which assumption cards show).
  function chemsUsed(arms) {
    const s = new Set();
    arms.forEach((a) => { s.add(a.chem); if (a.vdj) s.add('vdj'); });
    return s;
  }

  function onSelectionChange() {
    const arms = buildArmInstances(SEL);
    // sort-population panel appears only when a sorted arm is in the design
    const hasSort = arms.some((a) => a.laneMode === 'perSortPop');
    const sp = $('#sortPopPanel'); if (sp) sp.hidden = !hasSort;
    refreshOptionCards(arms);
    renderSequencing();
    renderLyoInputs(arms);
    renderThaw();
    renderAllocation();
    updateAccordion();
    updateNav();
  }

  function poolingReady() { return buildArmInstances(SEL).length > 0 && (samplesFromGrid().samples || []).length > 0; }

  // ---- Step 4: options, per loading chemistry -------------------------------
  // Source tags used in the assumptions section.
  function srcTag(kind) {
    const label = { A: 'A', EMP: 'EMP', LAB: 'LAB', EST: 'EST', '10X': '10X' };
    return '<span class="src-tag src-' + kind + '" title="' +
      ({ A: 'Assumption \u2014 change freely', EMP: 'Empirical \u2014 measured from prior runs', LAB: 'Lab-validated', EST: 'Estimate', '10X': '10x Genomics spec' }[kind]) +
      '">' + label[kind] + '</span>';
  }
  function scenField(key, label, def, opt) {
    opt = opt || {};
    const step = opt.step != null ? ' step="' + opt.step + '"' : '';
    return '<div class="opt"><label for="scen_' + key + '">' + esc(label) +
      (opt.tag ? ' ' + srcTag(opt.tag) : '') + (opt.explain ? ' ' + infoDot(opt.explain) : '') +
      '</label><input id="scen_' + key + '" type="number" value="' + def + '"' + step + ' /></div>';
  }

  function renderOptions() {
    const legend = '<div class="src-legend">' +
      srcTag('A') + ' assumption ' + srcTag('EMP') + ' empirical ' + srcTag('LAB') + ' lab-validated ' +
      srcTag('EST') + ' estimate ' + srcTag('10X') + ' 10x spec</div>';

    const general = '<fieldset class="opt-card" data-group="general"><legend>General</legend>' +
      optField('cap', 'Max samples per genetic pool', 20, 'SNP-demux capacity (handbook: up to ~20).', 'samplesPerPool') +
      optField('htoAvailable', 'HTO hashtags available', 10, 'Distinct hashtags in your kit.') +
      scenField('maxPerPerson', 'Max samples / person (thaw)', 19, { explain: 'thawCapacity' }) +
      scenField('allcellsPct', 'ALLCELLS (\u00d7 one sample\u2019s pool contribution)', 1, { tag: 'A', explain: 'poolComposition', step: 'any' }) +
      '</fieldset>';

    const unsort = '<fieldset class="opt-card" data-group="unsort" hidden><legend>Unsorted / CITE-seq arm</legend>' +
      '<div class="opt"><label for="opt_chem_cite5_targetCellsPerSample">Target recovered cells / sample ' + srcTag('EST') + '</label><input id="opt_chem_cite5_targetCellsPerSample" type="number" value="7500" /></div>' +
      scenField('unsortAmt', 'Unsort cells / pool (after modality split)', 1200000, { explain: 'allcells' }) +
      scenField('effUnsort', 'Unsort stain/wash efficiency', 0.85, { tag: 'A', explain: 'stainingTarget', step: 'any' }) +
      scenField('cellsLoadedPerLane', 'Cells loaded / lane (unsort & sort)', 85000, { tag: 'LAB', explain: 'cellsLoadedPerLane' }) +
      scenField('rawRecovery', 'Targeted recovery / lane, pre-QC (unsort & sort)', 45000, { tag: 'EST', explain: 'rawRecoveryPerLane' }) +
      scenField('qcRecovery', 'Targeted post-QC recovery / lane (unsort & sort)', 30000, { tag: 'EST', explain: 'qcRecoveryPerLane' }) +
      '</fieldset>';

    const asap = '<fieldset class="opt-card" data-group="asap" hidden><legend>ASAP-seq arm</legend>' +
      '<div class="opt"><label for="opt_chem_asap_targetCellsPerSample">Target recovered nuclei / sample ' + srcTag('EST') + '</label><input id="opt_chem_asap_targetCellsPerSample" type="number" value="3000" /></div>' +
      scenField('asapAmt', 'ASAP cells / pool (after modality split)', 1200000, { explain: 'allcells' }) +
      scenField('effAsap', 'ASAP stain/fix/wash efficiency', 0.75, { tag: 'A', explain: 'stainingTarget', step: 'any' }) +
      scenField('asapTargetPerLane', 'ASAP targeted recovery / lane', 10000, { tag: '10X', explain: 'asapRecovery' }) +
      scenField('asapPostQc', 'ASAP targeted post-QC recovery / lane', 9000, { tag: 'EST', explain: 'asapRecovery' }) +
      scenField('nucleiFactor', 'ASAP nuclei recovery factor (loaded = recovery \u00d7 factor)', 1.53, { tag: '10X', explain: 'asapRecovery', step: 'any' }) +
      '</fieldset>';

    const sortFreqPre = [['HSC', 0.0005], ['pDC', 0.003], ['cDC', 0.007], ['Treg', 0.03], ['Trm', 0.005], ['AllT', 0.45], ['AllB', 0.10]];
    const sortFreqEmp = [['HSC', 0.000248], ['pDC', 0.000647], ['cDC', 0.009734], ['Treg', 0.010889]];
    const dispName = { HSC: 'HSC', pDC: 'pDC', cDC: 'cDC', Treg: 'Treg', Trm: 'Trm', AllT: 'All T cells', AllB: 'All B cells' };
    const sort = '<fieldset class="opt-card" data-group="sort" hidden><legend>Sorted arm</legend>' +
      scenField('effSort', 'Sort stain/wash efficiency', 0.85, { tag: 'A', explain: 'stainingTarget', step: 'any' }) +
      scenField('sortRecoveryEff', 'Sort recovery adj. factor', 1.0, { tag: 'EMP', explain: 'sortFreq', step: 'any' }) +
      '<div class="opt-subhead">Presort frequency estimates ' + srcTag('A') + ' ' + infoDot('sortFreq') + '</div>' +
      sortFreqPre.map(([k, d]) => scenField('pre_' + k, dispName[k] + ' presort estimate', d, { step: 'any' })).join('') +
      '<div class="opt-subhead">Sorted empirical rates ' + srcTag('EMP') + ' ' + infoDot('sortFreq') + '</div>' +
      sortFreqEmp.map(([k, d]) => scenField('emp_' + k, dispName[k] + ' sorted (empirical)', d, { step: 'any' })).join('') +
      '</fieldset>';

    const host = $('#assumptionsGrid');
    host.innerHTML = legend + general + unsort + asap + sort;
    host.addEventListener('input', (e) => {
      if (e.target.id === 'opt_cap') { const echo = $('#capEcho'); if (echo) echo.textContent = e.target.value; }
      if (/^scen_/.test(e.target.id) || /^opt_/.test(e.target.id)) { renderThaw(); renderAllocation(); updateAccordion(); }
    });
    onSelectionChange();
  }

  // Section 7: reads/cell asked separately per arm (drives cost.js via opt_chem_*
  // ids AND the flowchart via readScenarioAssumptions).
  function renderSequencing() {
    const host = $('#seqInputs'); if (!host) return;
    const arms = buildArmInstances(SEL);
    const has = {
      unsort: arms.some((a) => a.population === 'unsorted' && a.chem === 'cite5'),
      asap: arms.some((a) => a.chem === 'asap'),
      sort: arms.some((a) => a.population === 'sorted'),
      vdj: arms.some((a) => (a.libraries || []).some((l) => /VDJ|TCR|BCR/.test(l))),
      bulk: arms.some((a) => a.chem === 'bulkrna'),
      bulkir: arms.some((a) => a.chem === 'bulktcrbcr')
    };
    const rf = (id, label, def, step) => '<div class="opt"><label for="' + id + '">' + esc(label) +
      '</label><input id="' + id + '" type="number" value="' + def + '"' + (step ? ' step="' + step + '"' : '') + ' /></div>';
    const cards = [];
    if (has.unsort) cards.push('<fieldset class="opt-card"><legend>Unsorted / CITE-seq (5\u2032)</legend>' +
      rf('opt_chem_cite5_readsGEX', 'GEX reads / cell', 35000) +
      rf('opt_chem_cite5_readsADT', 'CSP / ADT reads / cell', 5000) +
      rf('opt_chem_cite5_readsHTO', 'HTO reads / cell', 1000) +
      rf('opt_chem_vdj_readsTCR', 'V(D)J TCR reads / cell', 5000) +
      rf('opt_chem_vdj_readsBCR', 'V(D)J BCR reads / cell', 5000) + '</fieldset>');
    if (has.asap) cards.push('<fieldset class="opt-card"><legend>ASAP-seq</legend>' +
      rf('opt_chem_asap_readsATAC', 'ATAC reads / nucleus', 25000) +
      rf('opt_chem_asap_readsADT', 'ADT reads / nucleus', 5000) +
      rf('opt_chem_asap_readsHTO', 'HTO reads / nucleus', 1000) + '</fieldset>');
    if (has.sort) cards.push('<fieldset class="opt-card"><legend>Sorted scRNA-seq (5\u2032)</legend>' +
      rf('opt_chem_scrna5_readsGEX', 'GEX reads / cell', 35000) +
      rf('opt_chem_scrna5_readsHTO', 'HTO reads / cell', 1000) +
      rf('opt_chem_vdj_readsTCR', 'V(D)J TCR reads / cell', 5000) +
      rf('opt_chem_vdj_readsBCR', 'V(D)J BCR reads / cell', 5000) + '</fieldset>');
    if (has.bulk) cards.push('<fieldset class="opt-card"><legend>Bulk RNA-seq</legend>' +
      rf('opt_chem_bulkrna_readsPerSample', 'Reads / sample', 30000000) + '</fieldset>');
    if (has.bulkir) cards.push('<fieldset class="opt-card"><legend>Bulk TCR/BCR</legend>' +
      rf('opt_chem_bulktcrbcr_readsPerSample', 'Reads / sample', 5000000) + '</fieldset>');
    host.innerHTML = cards.length ? cards.join('') : '<p class="empty">Pick modalities in Section 1 to set their sequencing depths.</p>';
    host.oninput = () => updateAccordion();
  }

  function refreshOptionCards(arms) {
    const host = $('#assumptionsGrid');
    if (!host || !host.children.length) return;
    arms = arms || buildArmInstances(SEL);
    const show = {
      unsort: arms.some((a) => a.population === 'unsorted'),
      asap: arms.some((a) => a.chem === 'asap'),
      sort: arms.some((a) => a.population === 'sorted' || a.laneMode === 'perSortPop')
    };
    ['unsort', 'asap', 'sort'].forEach((g) => {
      const card = host.querySelector('.opt-card[data-group="' + g + '"]');
      if (card) card.hidden = !show[g];
    });
  }

  function optField(key, label, def, hint, explainKey) {
    return `<div class="opt"><label for="opt_${key}">${esc(label)}${explainKey ? ' ' + infoDot(explainKey) : ''}</label>
      <input id="opt_${key}" type="number" value="${def}" min="1" />
      ${hint ? '<span class="opt-hint">' + esc(hint) + '</span>' : ''}</div>`;
  }

  function readOpts() {
    const g = (k) => { const el = $('#opt_' + k); return el ? Number(el.value) : undefined; };
    const sortDetail = buildSortDetail();
    const opts = {
      cap: g('cap'), htoAvailable: g('htoAvailable'),
      sortPopulations: sortSelList().length || g('sortPopulations'),
      sortDetail,
      chems: {}
    };
    Object.keys(CostEngine.CHEM_ASSUMPTIONS).forEach((chemKey) => {
      const vals = {};
      CostEngine.CHEM_ASSUMPTIONS[chemKey].fields.forEach((f) => {
        const v = g('chem_' + chemKey + '_' + f.key);
        if (v != null && !isNaN(v)) vals[f.key] = v;
      });
      opts.chems[chemKey] = vals;
    });
    return opts;
  }

  // ---- Load a project batch's samples into the sample grid --------------------
  // Pulls the samples assigned to batch N in the project's saved batch plan and
  // fills the sample grid (Sample ID + Patient ID + confounders as columns).
  // Pooling then proceeds exactly as normal from the loaded samples.
  function loadBatchIntoGrid(bp, batchNum) {
    if (!bp || !bp.plan || !bp.samples) return 0;
    const idF = bp.idField, assign = bp.plan.assignment || {};
    const rows = bp.samples.filter((r) => Number(assign[r[idF]]) === Number(batchNum));
    if (!rows.length) return 0;
    const headers = Object.keys(rows[0]);
    const patientCol = (bp.keepTogether && bp.keepTogether[0]) || null;
    const customCols = headers.filter((h) => h !== idF && h !== patientCol);
    CUSTOM_COLS = customCols.slice();
    GRID_ROWS = rows.map((r) => {
      const core = [r[idF] || '', patientCol ? (r[patientCol] || '') : '', '', ''];
      return core.concat(customCols.map((h) => (r[h] == null ? '' : r[h])));
    });
    renderGrid();
    return rows.length;
  }

  function refreshBatchLoadControl() {
    const row = $('#batchLoadRow'); if (!row) return;
    const cur = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    const proj = (cur && cur.project) ? cur.project : CURRENT_PROJECT;
    const bp = proj ? readBatchPlan(proj) : null;
    if (!bp || !bp.plan || !bp.plan.sizes) { row.hidden = true; return; }
    row.hidden = false;
    const sel = $('#batchLoadSel');
    sel.innerHTML = bp.plan.sizes.map((sz, i) => '<option value="' + (i + 1) + '"' + ((cur && cur.batchRef === i + 1) ? ' selected' : '') + '>Batch ' + (i + 1) + ' (' + sz + ' samples)</option>').join('');
    const note = $('#batchLoadNote'); if (note) note.textContent = 'from \u201c' + proj + '\u201d';
  }

  // ---- Step 2: sample grid ----------------------------------------------------
  function allColumnDefs() {
    const core = [
      { label: 'Sample ID', core: true },
      { label: 'Patient ID', core: true },
      { label: 'Lineage (optional)', core: true },
      { label: 'Cells available (optional)', core: true }
    ];
    const custom = CUSTOM_COLS.map((name, i) => ({ label: name, core: false, customIndex: i }));
    return core.concat(custom);
  }

  function ensureGridSize(rowCount, colCount) {
    while (GRID_ROWS.length < rowCount) GRID_ROWS.push(new Array(CORE_LEN + CUSTOM_COLS.length).fill(''));
    const neededCustom = colCount - CORE_LEN;
    while (CUSTOM_COLS.length < neededCustom) {
      CUSTOM_COLS.push('Variable ' + (CUSTOM_COLS.length + 1));
      GRID_ROWS.forEach((row) => row.push(''));
    }
  }

  function renderGrid() {
    const cols = allColumnDefs();
    const theadCells = cols.map((c) => {
      if (c.core) return `<th>${esc(c.label)}</th>`;
      return `<th class="col-custom"><div class="col-custom-inner">
        <input type="text" class="col-name-input" data-col-index="${c.customIndex}" value="${escAttr(c.label)}" />
        <button type="button" class="col-remove" data-col-index="${c.customIndex}" title="Remove column">×</button>
      </div></th>`;
    }).join('');
    const bodyRows = GRID_ROWS.map((row, ri) => {
      const cells = cols.map((c, ci) => `<td><input type="text" data-row="${ri}" data-col="${ci}" value="${escAttr(row[ci] == null ? '' : row[ci])}" /></td>`).join('');
      return `<tr>${cells}<td class="row-actions-cell"><button type="button" class="row-remove" data-row="${ri}" title="Remove row">×</button></td></tr>`;
    }).join('');
    $('#sampleGrid').innerHTML = `<thead><tr>${theadCells}<th></th></tr></thead><tbody>${bodyRows}</tbody>`;
    renderConfounderChecks();
    updateSampleCount();
  }

  function renderConfounderChecks() {
    const panel = $('#confounderPanel');
    if (!CUSTOM_COLS.length) { panel.hidden = true; $('#confounderChecks').innerHTML = ''; return; }
    panel.hidden = false;
    $('#confounderChecks').innerHTML = CUSTOM_COLS.map((name, i) => `
      <label class="confounder-check">
        <input type="checkbox" data-confounder-index="${i}" ${CONFOUNDER_CHECKED_IDX.has(i) ? 'checked' : ''} />
        ${esc(name)}
      </label>`).join('');
  }

  function addRow() {
    GRID_ROWS.push(new Array(CORE_LEN + CUSTOM_COLS.length).fill(''));
    renderGrid();
  }

  function addColumn() {
    CUSTOM_COLS.push('Variable ' + (CUSTOM_COLS.length + 1));
    GRID_ROWS.forEach((row) => row.push(''));
    renderGrid();
    const newIndex = CUSTOM_COLS.length - 1;
    requestAnimationFrame(() => {
      const input = $('.col-name-input[data-col-index="' + newIndex + '"]');
      if (input) { input.focus(); input.select(); }
    });
  }

  function clearGrid() {
    GRID_ROWS = [];
    CUSTOM_COLS = [];
    CONFOUNDER_CHECKED_IDX = new Set();
    POOL_OVERRIDE = null; LANE_OVERRIDE = null;
    renderGrid();
    resetPoolingPreview();
  }

  function loadMadiExample() {
    // 18 subjects x 3 timepoints = 54, 9 dyads related, 1 simulated low-count
    // ("infant") draw so the cell-budget shortfall messaging has something to show.
    CUSTOM_COLS = ['Timepoint'];
    CONFOUNDER_CHECKED_IDX = new Set([0]);
    GRID_ROWS = [];
    for (let s = 1; s <= 18; s++) {
      const lineage = s <= 9 ? ('dyad_' + Math.ceil(s / 2)) : '';
      for (const tp of ['V00', 'V06', 'V12']) {
        const sampleId = `MADI_${1000 + s}_${tp}`;
        const patientId = String(1000 + s);
        const cellsAvailable = (s === 1 && tp === 'V00') ? '2000' : '';
        GRID_ROWS.push([sampleId, patientId, lineage, cellsAvailable, tp]);
      }
    }
    POOL_OVERRIDE = null; LANE_OVERRIDE = null;
    renderGrid();
    resetPoolingPreview();
  }

  function samplesFromGrid() {
    // Planning / conceptual path: synthesize a sample set from summary counts.
    if (PLAN_INPUT === 'counts') {
      const s = (window.Pooling ? Pooling.synthSamples(readPlanningCounts()) : { samples: [], relatedPairs: [], balanceColumns: [] });
      return { samples: s.samples, relatedPairs: s.relatedPairs, balanceColumns: s.balanceColumns, synthetic: true };
    }
    const samples = [];
    const relatedByLineage = {};
    GRID_ROWS.forEach((row, idx) => {
      const sampleId = (row[0] || '').toString().trim();
      if (!sampleId) return;
      const patientId = (row[1] || '').toString().trim() || sampleId;
      const lineage = (row[2] || '').toString().trim();
      const cellsRaw = (row[3] || '').toString().trim();
      let cellsAvailable = null;
      if (cellsRaw !== '') {
        const n = Number(cellsRaw.replace(/[^0-9.\-]/g, ''));
        if (!isNaN(n)) cellsAvailable = n;
      }
      const confounders = {};
      CUSTOM_COLS.forEach((name, ci) => { confounders[name] = (row[CORE_LEN + ci] || '').toString().trim(); });
      samples.push({ id: idx, sampleId, patientId, lineage, cellsAvailable, confounders });
      if (lineage) (relatedByLineage[lineage] = relatedByLineage[lineage] || []).push(sampleId);
    });
    const relatedPairs = [];
    Object.values(relatedByLineage).forEach((ids) => { for (let i = 1; i < ids.length; i++) relatedPairs.push([ids[0], ids[i]]); });
    return { samples, relatedPairs, balanceColumns: getCheckedConfounderNames(), synthetic: false };
  }

  function getCheckedConfounderNames() {
    return Array.from(CONFOUNDER_CHECKED_IDX).sort((a, b) => a - b).map((i) => CUSTOM_COLS[i]).filter(Boolean);
  }

  function updateSampleCount() {
    const { samples } = samplesFromGrid();
    $('#sampleCount').textContent = samples.length ? samples.length + ' samples' : '';
    updateNav();
  }

  // ---- Grid event handlers (delegated; attached once in initGrid) -----------
  function gridInputHandler(e) {
    const t = e.target;
    if (t.matches('input[data-row]')) {
      GRID_ROWS[+t.dataset.row][+t.dataset.col] = t.value;
      updateSampleCount();
    } else if (t.matches('.col-name-input')) {
      CUSTOM_COLS[+t.dataset.colIndex] = t.value;
      renderConfounderChecks();
    }
  }

  function gridClickHandler(e) {
    const t = e.target;
    if (t.matches('.row-remove')) {
      GRID_ROWS.splice(+t.dataset.row, 1);
      renderGrid();
    } else if (t.matches('.col-remove')) {
      const i = +t.dataset.colIndex;
      CUSTOM_COLS.splice(i, 1);
      GRID_ROWS.forEach((row) => row.splice(CORE_LEN + i, 1));
      const shifted = new Set();
      CONFOUNDER_CHECKED_IDX.forEach((idx) => { if (idx !== i) shifted.add(idx > i ? idx - 1 : idx); });
      CONFOUNDER_CHECKED_IDX = shifted;
      renderGrid();
    }
  }

  function gridPasteHandler(e) {
    const t = e.target;
    if (!t.matches('input[data-row]')) return;
    const text = (e.clipboardData || window.clipboardData).getData('text');
    if (!text) return;
    e.preventDefault();
    const startRow = +t.dataset.row, startCol = +t.dataset.col;
    let lines = text.replace(/\r/g, '').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop(); // drop trailing blank line from copy
    lines.forEach((line, ri) => {
      line.split('\t').forEach((val, ci) => {
        const r = startRow + ri, c = startCol + ci;
        ensureGridSize(r + 1, c + 1);
        GRID_ROWS[r][c] = val;
      });
    });
    renderGrid();
  }

  function confounderChangeHandler(e) {
    const t = e.target;
    if (!t.matches('input[type="checkbox"]')) return;
    const i = +t.dataset.confounderIndex;
    if (t.checked) CONFOUNDER_CHECKED_IDX.add(i); else CONFOUNDER_CHECKED_IDX.delete(i);
  }

  // Canonical Project_Samples columns (one row per vial/aliquot). Matches the
  // shared project-metadata template so everyone uploads the same shape.
  const PROJECT_SAMPLE_COLS = ['project_abbrev', 'sample_id', 'subject_id', 'cohort', 'group', 'sex', 'date_of_birth', 'date_enrollment', 'age_at_enrollment', 'race_ethnicity', 'lineage', 'enrollment_site', 'timepoint', 'treatment', 'treatment_date', 'visit_id', 'collection_date', 'collection_site', 'age_at_collection', 'sample_type', 'processing_date', 'processed_by', 'aliquot_id', 'volume_uL', 'cells_per_vial', 'date_aliquoted', 'storage_id', 'shipment_batch', 'sample_notes'];
  const PROJECT_SAMPLE_DICT = [
    ['column', 'tier', 'definition'],
    ['project_abbrev', 'Required', 'Short project code, e.g. BCP, IDvax.'],
    ['sample_id', 'Required', 'Unique per sample (subject + timepoint), e.g. S01_D0. Repeats across that sample\u2019s vials.'],
    ['subject_id', 'Required', 'De-identified subject ID. Never names or MRNs.'],
    ['cohort', 'Recommended', 'Cohort / study name.'],
    ['group', 'Recommended', 'Study arm / clinical group.'],
    ['sex', 'Recommended', 'Female / Male / Unknown.'],
    ['date_of_birth', 'Optional (PHI)', 'YYYY-MM-DD. PHI \u2014 keep on approved storage; remove before sharing.'],
    ['date_enrollment', 'Optional', 'Date the subject enrolled (YYYY-MM-DD).'],
    ['age_at_enrollment', 'Optional', 'Age at enrollment.'],
    ['race_ethnicity', 'Optional', 'Self-reported race/ethnicity.'],
    ['lineage', 'Optional', 'Shared label for related subjects (family/dyad) so they stay in the same pool.'],
    ['enrollment_site', 'Optional', 'Enrollment site.'],
    ['timepoint', 'Recommended', 'Visit / timepoint label, e.g. D0, D7, D28.'],
    ['treatment', 'Optional', 'Treatment given.'],
    ['treatment_date', 'Optional', 'YYYY-MM-DD.'],
    ['visit_id', 'Optional', 'Visit identifier.'],
    ['collection_date', 'Recommended', 'Sample collection date (YYYY-MM-DD).'],
    ['collection_site', 'Optional', 'Collection site.'],
    ['age_at_collection', 'Optional', 'Age at collection.'],
    ['sample_type', 'Recommended', 'e.g. PBMC, whole blood.'],
    ['processing_date', 'Optional', 'YYYY-MM-DD.'],
    ['processed_by', 'Optional', 'Who processed the sample.'],
    ['aliquot_id', 'Recommended', 'Unique per vial, e.g. S01_D0_A1. One row per aliquot.'],
    ['volume_uL', 'Optional', 'Vial volume (\u00b5L).'],
    ['cells_per_vial', 'Recommended', 'Cells in this vial. Summed across a sample\u2019s vials to estimate cells available.'],
    ['date_aliquoted', 'Optional', 'YYYY-MM-DD.'],
    ['storage_id', 'Recommended', 'Pointer into the sample-management software (FreezerPro/LabKey) where vial location lives.'],
    ['shipment_batch', 'Optional', 'Shipment / batch grouping.'],
    ['sample_notes', 'Optional', 'Free text.']
  ];
  function downloadProjectSamplesTemplate() {
    // Ship the organization's exact styled template (tiered header colors, QC-check
    // formulas, README) rather than regenerating it \u2014 preserves all formatting.
    const a = document.createElement('a');
    a.href = 'data/StudyID_project_metadata_template.xlsx';
    a.download = 'StudyID_project_metadata_template.xlsx';
    document.body.appendChild(a); a.click(); a.remove();
  }
  // Save a project's raw metadata workbook into its Google Drive project folder,
  // preserving the exact file (no conversion to a Google-native type, so all
  // formatting and formulas are kept). Best-effort: resolves with {ok:false} when
  // Drive isn't configured/connected rather than throwing.
  async function uploadProjectSheetToDrive(project, name, base64, mime) {
    try {
      const ens = await driveApi({ action: 'ensurePath', project: project });
      if (!ens || !ens.ok || !ens.projectId) return { ok: false, reason: (ens && (ens.message || ens.error)) || 'no_project_folder' };
      const up = await driveApi({ action: 'upload', name: name, folderId: ens.projectId, base64: base64, sourceMime: mime || 'application/octet-stream', backup: true });
      if (!up || !up.ok) return { ok: false, reason: (up && (up.message || up.error)) || 'upload_failed' };
      return { ok: true, id: up.id, name: up.name, folderId: ens.projectId, overwrote: !!up.overwrote, backupId: up.backupId || null };
    } catch (e) { return { ok: false, reason: (e && e.message) || String(e) }; }
  }
  // Shared with the project-samples / batching module (batchingUI.js).
  window.ProjectSamples = { COLS: PROJECT_SAMPLE_COLS, downloadTemplate: downloadProjectSamplesTemplate, uploadToDrive: uploadProjectSheetToDrive };

  // Tiered header colors matching the org template: navy = required, blue = recommended,
  // gray = optional, green = derived/QC. Only renders when the style-capable build is present.
  const PS_BLUE = ['date_of_birth', 'date_enrollment', 'race_ethnicity', 'enrollment_site', 'treatment', 'age_at_collection', 'processing_date', 'processed_by', 'volume_ul', 'cells_per_vial', 'date_aliquoted', 'storage_id'];
  const PS_GRAY = ['lineage', 'treatment_date', 'visit_id', 'collection_site', 'shipment_batch', 'sample_notes', 'comment', 'notes'];
  const PS_GREEN = ['batch_id', 'genetic_pool_id', 'n_modalities', 'check_aliquot_unique', 'check_subject_consistent', 'check_sample_consistent'];
  function psHeaderFill(name) {
    const c = String(name == null ? '' : name).toLowerCase();
    if (PS_GREEN.indexOf(c) >= 0 || c.indexOf('check_') === 0) return { bg: '548235', fg: 'FFFFFF' };
    if (PS_BLUE.indexOf(c) >= 0) return { bg: '4472C4', fg: 'FFFFFF' };
    if (PS_GRAY.indexOf(c) >= 0) return { bg: 'BFBFBF', fg: '000000' };
    return { bg: '1F3864', fg: 'FFFFFF' };   // navy = required / default
  }
  function styleHeaderRow(XL, ws, headerCols, tiered) {
    if (!window.XLSXStyle || !ws) return;   // only the style build renders fills
    headerCols.forEach((name, ci) => {
      const addr = XL.utils.encode_cell({ r: 0, c: ci }); if (!ws[addr]) return;
      const t = tiered ? psHeaderFill(name) : { bg: '1F3864', fg: 'FFFFFF' };
      ws[addr].s = { fill: { patternType: 'solid', fgColor: { rgb: t.bg } }, font: { bold: true, sz: 10, color: { rgb: t.fg } }, alignment: { vertical: 'center', wrapText: true } };
    });
  }

  function handleProjectSamplesUpload(file) {
    const note = $('#projectSamplesNote');
    const reader = new FileReader();
    reader.onload = (e) => {
      let wb; try { wb = XLSX.read(e.target.result, { type: 'array' }); } catch (err) { if (note) note.textContent = 'Could not read that file.'; return; }
      const sheetName = wb.SheetNames.find((n) => /project[_ ]?samples/i.test(n)) || wb.SheetNames[0];
      const aoa = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: '' });
      if (!aoa.length) { if (note) note.textContent = 'That sheet is empty.'; return; }
      const hdr = (aoa[0] || []).map((h) => String(h == null ? '' : h).trim().toLowerCase());
      const col = (name) => hdr.indexOf(name);
      const ci = { sampleId: col('sample_id'), subject: col('subject_id'), lineage: col('lineage'), cells: col('cells_per_vial'), proj: col('project_abbrev'),
        Timepoint: col('timepoint'), Cohort: col('cohort'), Group: col('group'), Sex: col('sex'), Race_ethnicity: col('race_ethnicity') };
      if (ci.sampleId < 0) { if (note) note.textContent = 'No sample_id column \u2014 please use the template.'; return; }
      const CONF = ['Timepoint', 'Cohort', 'Group', 'Sex', 'Race_ethnicity'];
      const bySample = {}, order = [], dataRows = [];
      for (let i = 1; i < aoa.length; i++) {
        const r = aoa[i]; if (!r) continue;
        const sid = String(r[ci.sampleId] == null ? '' : r[ci.sampleId]).trim(); if (!sid) continue;
        if (ci.proj >= 0 && String(r[ci.proj] || '').trim().toUpperCase() === 'EXAMPLE') continue;   // skip template example rows
        dataRows.push(r);
        if (!bySample[sid]) { bySample[sid] = { sampleId: sid, patientId: '', lineage: '', cells: 0, hasCells: false, conf: {} }; order.push(sid); }
        const s = bySample[sid];
        const gv = (idx) => idx >= 0 ? String(r[idx] == null ? '' : r[idx]).trim() : '';
        if (!s.patientId) s.patientId = gv(ci.subject);
        if (!s.lineage) s.lineage = gv(ci.lineage);
        CONF.forEach((k) => { if (!s.conf[k]) { const v = gv(ci[k]); if (v) s.conf[k] = v; } });
        if (ci.cells >= 0) { const cv = Number(String(r[ci.cells] == null ? '' : r[ci.cells]).replace(/[^0-9.\-]/g, '')); if (!isNaN(cv) && cv) { s.cells += cv; s.hasCells = true; } }
      }
      if (!order.length) { if (note) note.textContent = 'No sample rows found (only EXAMPLE rows?).'; return; }
      const keepConf = CONF.filter((k) => order.some((sid) => bySample[sid].conf[k]));   // only columns that actually have data
      CUSTOM_COLS = keepConf.slice();
      CONFOUNDER_CHECKED_IDX = new Set();
      GRID_ROWS = order.map((sid) => { const s = bySample[sid]; return [s.sampleId, s.patientId || '', s.lineage || '', s.hasCells ? String(s.cells) : ''].concat(keepConf.map((k) => s.conf[k] || '')); });
      POOL_OVERRIDE = null; LANE_OVERRIDE = null;
      if (CURRENT_EXP_ID) { const rec = Store.getExperiment(CURRENT_EXP_ID); if (rec) { rec.projectSamples = { sheet: sheetName, columns: (aoa[0] || []).map((h) => String(h == null ? '' : h)), rows: dataRows.map((r) => (r || []).map((c) => (c == null ? '' : c))) }; Store.saveExperiment(rec); } }
      renderGrid(); resetPoolingPreview();
      if (note) note.textContent = 'Loaded ' + order.length + ' samples from ' + dataRows.length + ' vial rows' + (keepConf.length ? ' \u00b7 confounders: ' + keepConf.join(', ') : '') + '.';
    };
    reader.readAsArrayBuffer(file);
  }

  function initGrid() {
    $('#sampleGrid').addEventListener('input', gridInputHandler);
    $('#sampleGrid').addEventListener('click', gridClickHandler);
    $('#sampleGrid').addEventListener('paste', gridPasteHandler);
    $('#confounderChecks').addEventListener('change', confounderChangeHandler);
    renderGrid();
  }

  // ---- Step 3: pooling strategy review (compute / download / reupload) ------
  function overrideMatchesSamples(override, samples) {
    const a = new Set(override.bySampleId.keys());
    const b = new Set(samples.map((s) => s.sampleId));
    if (a.size !== b.size) return false;
    for (const id of a) if (!b.has(id)) return false;
    return true;
  }

  function computePooling() {
    const { samples, relatedPairs, balanceColumns } = samplesFromGrid();
    if (!samples.length) return null;
    const cap = Number(($('#opt_cap') || {}).value) || 20;
    const htoAvailable = Number(($('#opt_htoAvailable') || {}).value) || 10;
    const confounderCols = balanceColumns || getCheckedConfounderNames();

    let poolRes, htoRes, usedOverride = false;

    if (POOL_OVERRIDE && overrideMatchesSamples(POOL_OVERRIDE, samples)) {
      const poolsMap = {};
      samples.forEach((s) => {
        const info = POOL_OVERRIDE.bySampleId.get(s.sampleId);
        (poolsMap[info.pool] = poolsMap[info.pool] || []).push(s);
      });
      const poolIdxs = Object.keys(poolsMap).map(Number).sort((a, b) => a - b);
      const pools = poolIdxs.map((k) => poolsMap[k]);
      poolRes = {
        pools, nPools: pools.length, cap, largestLineage: null, warnings: [],
        confounderReport: Pooling.buildConfounderReport(pools, confounderCols)
      };
      if (POOL_OVERRIDE.hasFullHTO) {
        const assignments = [];
        const superGroups = {};
        poolIdxs.forEach((origIdx, newIdx) => {
          const info = POOL_OVERRIDE.bySampleId.get(poolsMap[origIdx][0].sampleId);
          assignments.push({ pool: newIdx, hto: info.hto });
          const sp = info.superPool != null ? info.superPool : 0;
          (superGroups[sp] = superGroups[sp] || []).push(newIdx);
        });
        const superPools = Object.keys(superGroups).map(Number).sort((a, b) => a - b).map((k) => superGroups[k]);
        htoRes = { assignments, superPools, htoAvailable, htoReused: superPools.length > 1, warnings: [] };
      } else {
        htoRes = Pooling.assignHTOs(poolRes.nPools, { htoAvailable });
      }
      usedOverride = true;
    } else {
      poolRes = Pooling.buildGeneticPools(samples, relatedPairs, { cap, balanceColumns: confounderCols });
      htoRes = Pooling.assignHTOs(poolRes.nPools, { htoAvailable });
    }

    return { samples, relatedPairs, poolRes, htoRes, usedOverride, confounderCols };
  }

  function resetPoolingPreview() {
    $('#poolingPreview').innerHTML = '<p class="empty">Add samples above, then compute a pooling strategy.</p>';
    $('#downloadPooling').disabled = true;
    $('#poolingStatus').hidden = true;
    POOL_DONE = false;
    updateNav();
  }

  function runComputePooling(showAlertIfEmpty, scrollToResult) {
    const calc = computePooling();
    if (!calc) {
      if (showAlertIfEmpty) alert('Add at least one sample in Step 02 first.');
      resetPoolingPreview();
      return null;
    }
    renderPoolingPreview(calc, scrollToResult);
    return calc;
  }

  // Wire the per-modality lane inputs: update the override, refresh the
  // cells/sample impact live, and re-render everything that depends on lanes.
  function wireLaneEditor(nSamplesTot) {
    const host = $('#poolingPreview'); if (!host) return;
    const cps = (mod, lanes) => nSamplesTot ? Math.round(lanes * recoveredPerLane(mod) / nSamplesTot) : 0;
    host.querySelectorAll('.lane-edit').forEach((inp) => {
      inp.addEventListener('input', () => {
        const base = LANE_OVERRIDE || Object.assign({}, LANE_COMPUTED || { unsort: 0, asap: 0, sort: 0 });
        const mod = inp.dataset.mod;
        let v = parseInt(inp.value, 10); if (isNaN(v) || v < 0) v = 0;
        base[mod] = v; LANE_OVERRIDE = base;
        const cur = cps(mod, v), def = cps(mod, (LANE_COMPUTED || {})[mod] || 0);
        const cell = host.querySelector('[data-cps="' + mod + '"]'); if (cell) cell.textContent = '~' + cur.toLocaleString();
        const was = host.querySelector('[data-cpsdef="' + mod + '"]');
        if (was) was.textContent = (v !== ((LANE_COMPUTED || {})[mod] || 0)) ? ('(was ~' + def.toLocaleString() + ')') : '';
        const rb = $('#resetLanes'); if (rb) rb.disabled = false;
      });
      inp.addEventListener('change', () => { refreshLaneDependents(); });
    });
    const reset = $('#resetLanes');
    if (reset) reset.addEventListener('click', () => {
      LANE_OVERRIDE = null;
      // Put the computed numbers back into the inputs + cells/sample, in place, so
      // it's obvious it reset — and leave the fields editable so they can be changed again.
      host.querySelectorAll('.lane-edit').forEach((inp) => {
        const mod = inp.dataset.mod;
        const def = (LANE_COMPUTED || {})[mod] || 0;
        inp.value = def;
        const cell = host.querySelector('[data-cps="' + mod + '"]'); if (cell) cell.textContent = '~' + cps(mod, def).toLocaleString();
        const was = host.querySelector('[data-cpsdef="' + mod + '"]'); if (was) was.textContent = '';
      });
      reset.disabled = true;
      try { flashSaveStatus('Lane counts reset to the computed values'); } catch (e) { /* noop */ }
    });
  }

  // After a lane override changes, labels/chip/indexes/cost pull lanes lazily
  // via laneOverridesFromCost, so they pick it up automatically on next use.
  function refreshLaneDependents() {
    // Push the manual lane counts through every downstream view and persist them
    // so labels, chip layout, indexes, reagents/cost and summaries all follow.
    try {
      const res = computeCurrent();
      if (!res.error) renderAllTabs(res);
      if (CURRENT_EXP_ID) { const rec = Store.getExperiment(CURRENT_EXP_ID); if (rec) { rec.state = serializeState(); if (!res.error) rec.snapshot = buildSnapshot(res); Store.saveExperiment(rec); } }
    } catch (e) { /* best-effort */ }
    try { flashSaveStatus('Lane counts updated \u2014 labels, chip layout, indexes & cost will use your values'); } catch (e) { /* noop */ }
  }

  function renderPoolingPreview(calc, scrollToResult) {    const { poolRes, htoRes, usedOverride, confounderCols } = calc;
    const htoByPool = {}; htoRes.assignments.forEach((a) => { htoByPool[a.pool] = a.hto; });
    const superPoolByPool = {};
    htoRes.superPools.forEach((grp, spIdx) => grp.forEach((p) => { superPoolByPool[p] = spIdx; }));

    // confounder spread lookup: col -> poolIndex -> "V00 ×3, V06 ×2"
    const spread = {};
    (poolRes.confounderReport || []).forEach((cr) => {
      spread[cr.column] = {};
      cr.perPool.forEach((pp) => {
        spread[cr.column][pp.poolIndex] = Object.keys(pp.counts).sort().map((v) => esc(v) + ' \u00d7' + pp.counts[v]).join(', ') || '\u2014';
      });
    });
    const confHeads = confounderCols.map((c) => `<th>${esc(c)} <button type="button" class="info-i" data-explain="confounderSpread">i</button></th>`).join('');
    const rows = poolRes.pools.map((pool, i) => `
      <tr>
        <td>${i + 1}</td>
        <td>${esc(htoByPool[i] || '\u2014')}</td>
        <td>${superPoolByPool[i] != null ? (superPoolByPool[i] + 1) : '\u2014'}</td>
        <td class="num">${pool.length}</td>
        ${confounderCols.map((c) => `<td class="src">${(spread[c] && spread[c][i]) || '\u2014'}</td>`).join('')}
      </tr>`).join('');

    // pool composition (cells) + ALLCELLS
    const _a = readScenarioAssumptions();
    const perSamplePool = _a.poolContributionPerSample || 1500000;
    const allcellsShare = poolRes.nPools ? (_a.allcellsPct * perSamplePool) / poolRes.nPools : 0; // ALLCELLS total split across pools
    const compRows = poolRes.pools.map((pool, i) => {
      const pooled = pool.length * perSamplePool;
      return `<tr><td>${i + 1}</td><td class="num">${pool.length}</td><td class="num">${Math.round(pooled).toLocaleString()}</td><td class="num">${Math.round(allcellsShare).toLocaleString()}</td><td class="num">${Math.round(pooled + allcellsShare).toLocaleString()}</td></tr>`;
    }).join('');
    const compositionHTML = `<h3>Pool composition <button type="button" class="info-i" data-explain="poolComposition">i</button></h3>
      <table class="cost-table"><thead><tr><th>Pool</th><th class="num">Samples</th><th class="num">Pooled cells</th><th class="num">+ ALLCELLS share</th><th class="num">= Pool total</th></tr></thead><tbody>${compRows}</tbody></table>`;

    const warnings = [].concat(poolRes.warnings, htoRes.warnings);
    const warnHTML = warnings.length ? '<div class="callout warn"><strong>Notes:</strong><ul>' + warnings.map((w) => '<li>' + esc(w) + '</li>').join('') + '</ul></div>' : '';

    // ---- Lanes-to-sequence editor (override the computed lane counts) --------
    const nSamplesTot = poolRes.pools.reduce((sum, p) => sum + p.length, 0) || 0;
    const defLanes = computeDefaultLanes(nSamplesTot, poolRes.nPools, calc.samples) || { unsort: 0, asap: 0, sort: 0 };
    LANE_COMPUTED = defLanes;
    const curLanes = LANE_OVERRIDE || defLanes;
    const cps = (mod, lanes) => nSamplesTot ? Math.round(lanes * recoveredPerLane(mod) / nSamplesTot) : 0;
    const MOD_LABEL = { unsort: "Unsort 5'", asap: 'ASAP', sort: "Sort 5'" };
    const laneModRows = ['unsort', 'asap', 'sort'].filter((m) => defLanes[m] > 0).map((m) => {
      const def = defLanes[m], cur = curLanes[m];
      return '<tr><td>' + MOD_LABEL[m] + '</td><td class="num">' + def + '</td>'
        + '<td class="num"><input class="lane-edit" type="number" min="0" step="1" data-mod="' + m + '" value="' + cur + '" style="width:64px"></td>'
        + '<td class="num" data-cps="' + m + '">~' + cps(m, cur).toLocaleString() + '</td>'
        + '<td class="num" data-cpsdef="' + m + '">' + (cur !== def ? '(was ~' + cps(m, def).toLocaleString() + ')' : '') + '</td></tr>';
    }).join('');
    const laneEditorHTML = laneModRows ? (
      '<h3>Lanes to sequence per modality <button type="button" class="info-i" data-explain="laneEdit">i</button></h3>'
      + '<p class="step-hint">The tool computed these lane counts to hit your cell targets. You can run fewer (or more) lanes per modality \u2014 reducing lanes lowers the cells recovered per sample proportionally. Downstream labels, chip layout, indexes and cost follow your choice.</p>'
      + '<table class="cost-table"><thead><tr><th>Modality</th><th class="num">Computed</th><th class="num">Run</th><th class="num">~Cells / sample</th><th></th></tr></thead><tbody>' + laneModRows + '</tbody></table>'
      + '<div class="row-actions" style="margin-top:8px"><button type="button" id="resetLanes" class="btn ghost"' + (LANE_OVERRIDE ? '' : ' disabled') + '>Reset to computed</button></div>'
    ) : '';

    $('#poolingPreview').innerHTML = `
      ${warnHTML}
      <table class="cost-table"><thead><tr><th>Pool</th><th>HTO</th><th>Super-pool</th><th class="num">Samples</th>${confHeads}</tr></thead><tbody>${rows}</tbody></table>
      ${compositionHTML}
      ${laneEditorHTML}
      <div id="poolingOptionsHost"></div>
      <h3>Pipeline cell-flow (this strategy)</h3>
      <div id="pipelineFlow"></div>`;
    wireLaneEditor(nSamplesTot);

    // Alternative pooling options (only when auto-computing, not on an upload).
    if (!usedOverride && window.Workflow && calc.samples) {
      try {
        const opts = Pooling.poolingOptions(calc.samples, calc.relatedPairs, { balanceColumns: confounderCols });
        const host = $('#poolingOptionsHost');
        if (host && opts.length) {
          host.innerHTML = Workflow.renderPoolingOptions(opts);
          host.addEventListener('click', (e) => {
            const b = e.target.closest('[data-choose-spp]'); if (!b) return;
            const capEl = $('#opt_cap'); if (capEl) { capEl.value = b.dataset.chooseSpp; const echo = $('#capEcho'); if (echo) echo.textContent = b.dataset.chooseSpp; }
            POOL_OVERRIDE = null;
            runComputePooling(false);
          });
        }
      } catch (err) { /* options are best-effort */ }
    }

    const status = $('#poolingStatus');
    if (usedOverride) {
      status.hidden = false;
      status.className = 'callout info';
      status.innerHTML = 'Using your <strong>uploaded</strong> pooling strategy (' + poolRes.nPools + ' pools). ' +
        '<button id="clearPoolingOverrideInline" class="btn ghost" type="button">Clear override, recompute automatically</button>';
    } else {
      status.hidden = true;
      status.innerHTML = '';
    }
    $('#downloadPooling').disabled = false;
    POOL_DONE = true;

    // pipeline cell-flow from a scenario built on THIS strategy
    try {
      const flowHost = $('#pipelineFlow');
      if (flowHost && window.Workflow && window.Pooling) {
        const a = readScenarioAssumptions();
        const arms = buildArmInstances(SEL);
        const nSamples = (samplesFromGrid().samples || []).length || 0;
        const sc = Pooling.exploreScenario(Object.assign({}, a, {
          nSamples, nPools: poolRes.nPools, samplesPerPool: poolRes.nPools ? Math.round(nSamples / poolRes.nPools) : nSamples,
          sortPopulations: sortSelList(),
          stainTargetUnsort: (LYO_SEL.cite5 && LYO_SEL.cite5.stainCells) || 1500000,
          stainTargetAsap: (LYO_SEL.asap && LYO_SEL.asap.stainCells) || 1500000,
          arms: {
            unsort: arms.some((x) => x.population === 'unsorted'),
            asap: arms.some((x) => x.chem === 'asap'),
            sort: arms.some((x) => x.population === 'sorted' || x.laneMode === 'perSortPop')
          },
          laneOverrides: laneOverridesFromCost(nSamples, poolRes.nPools, calc.samples)
        }));
        flowHost.innerHTML = Workflow.renderPipelineFlow(sc);
      }
    } catch (err) { /* flow is best-effort */ }

    // Only auto-open + scroll to the results when the user explicitly clicks
    // "Compute pooling strategy". On every other recompute (typing planning
    // counts, switching input mode, toggling sort populations, rebuild, edit)
    // just refresh status in place — otherwise the page collapses the section
    // being edited and jumps down to the results at random.
    if (scrollToResult) openAccordion('acc-5');
    else updateAccordion();
  }

  function openAccordion(id) {
    const sec = document.getElementById(id); if (!sec || !sec.classList.contains('acc')) return;
    document.querySelectorAll('.acc').forEach((s) => { s.classList.remove('open'); const h = s.querySelector('.acc-head'); if (h) h.setAttribute('aria-expanded', 'false'); });
    sec.classList.add('open'); const h = sec.querySelector('.acc-head'); if (h) h.setAttribute('aria-expanded', 'true');
    updateAccordion();
    sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function downloadPoolingXlsx() {
    const calc = runComputePooling(true);
    if (!calc) return;
    const { poolRes, htoRes } = calc;
    const htoByPool = {}; htoRes.assignments.forEach((a) => { htoByPool[a.pool] = a.hto; });
    const superPoolByPool = {};
    htoRes.superPools.forEach((grp, spIdx) => grp.forEach((p) => { superPoolByPool[p] = spIdx; }));

    const header = ['Sample ID', 'Patient ID', 'Lineage'].concat(CUSTOM_COLS, ['Cells available', 'Genetic Pool', 'HTO', 'Loading Super-Pool']);
    const rows = [header];
    poolRes.pools.forEach((pool, i) => {
      pool.forEach((s) => {
        rows.push([
          s.sampleId, s.patientId, s.lineage || ''
        ].concat(
          CUSTOM_COLS.map((c) => (s.confounders && s.confounders[c]) || ''),
          [
            s.cellsAvailable != null ? s.cellsAvailable : '',
            i + 1,
            htoByPool[i] || '',
            superPoolByPool[i] != null ? (superPoolByPool[i] + 1) : ''
          ]
        ));
      });
    });

    const ws = XLSX.utils.aoa_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Pooling Strategy');
    XLSX.writeFile(wb, 'pooling_strategy.xlsx');
  }

  function handlePoolingReupload(file) {
    const reader = new FileReader();
    reader.onload = (e) => {
      let wb;
      try { wb = XLSX.read(e.target.result, { type: 'array' }); }
      catch (err) { alert('Could not read that file as a spreadsheet: ' + err); return; }
      const wsName = wb.SheetNames[0];
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wsName], { defval: '' });
      if (!rows.length) { alert('That spreadsheet appears to be empty.'); return; }

      const bySampleId = new Map();
      rows.forEach((row) => {
        const sid = String(row['Sample ID'] || '').trim();
        const poolRaw = row['Genetic Pool'];
        if (!sid || poolRaw === '' || poolRaw == null) return;
        const pool = Number(poolRaw);
        if (isNaN(pool)) return;
        const hto = (row['HTO'] != null && row['HTO'] !== '') ? String(row['HTO']).trim() : null;
        const spRaw = row['Loading Super-Pool'];
        const superPool = (spRaw != null && spRaw !== '') ? (Number(spRaw) - 1) : null;
        bySampleId.set(sid, { pool: pool - 1, hto, superPool });
      });

      if (!bySampleId.size) { alert('Could not find "Sample ID" and "Genetic Pool" columns with values in that file.'); return; }

      const { samples } = samplesFromGrid();
      const currentIds = new Set(samples.map((s) => s.sampleId));
      const uploadedIds = new Set(bySampleId.keys());
      const missing = Array.from(currentIds).filter((id) => !uploadedIds.has(id));
      const extra = Array.from(uploadedIds).filter((id) => !currentIds.has(id));

      if (missing.length || extra.length) {
        const status = $('#poolingStatus');
        status.hidden = false;
        status.className = 'callout warn';
        status.innerHTML = '<strong>Upload not applied — sample list doesn\u2019t match Step 02.</strong> ' +
          (missing.length ? ('Missing from the file: ' + missing.slice(0, 8).map(esc).join(', ') + (missing.length > 8 ? ', …' : '') + '. ') : '') +
          (extra.length ? ('In the file but not in Step 02: ' + extra.slice(0, 8).map(esc).join(', ') + (extra.length > 8 ? ', …' : '') + '. ') : '') +
          'Make sure Step 02\u2019s samples match exactly what you downloaded (same sample IDs), then try again.';
        return;
      }

      const hasFullHTO = Array.from(bySampleId.values()).every((v) => v.hto != null && v.superPool != null);
      POOL_OVERRIDE = { bySampleId, hasFullHTO };
      runComputePooling();
    };
    reader.onerror = () => alert('Could not read that file.');
    reader.readAsArrayBuffer(file);
  }

  // ---- Run plan -------------------------------------------------------------
  // Derive the legacy arm/modality shape that workflow.js + handbook.js still
  // consume, from the new arm instances. Keeps those (large, careful) renderers
  // working without a rewrite while the cost engine uses the richer model.
  function legacyCompat(armInstances, lanesByChemArm) {
    const arms = new Set();
    const modalities = new Set();
    const lanesByArm = { unsort5: 0, asap3: 0, sort5: 0, flex: 0 };
    armInstances.forEach((a) => {
      const lanes = lanesByChemArm[a.key] || 0;
      if (a.chem === 'cite5' || a.chem === 'scrna5') {
        if (a.population === 'sorted') { arms.add('sort5'); lanesByArm.sort5 += lanes; }
        else { arms.add('unsort5'); lanesByArm.unsort5 += lanes; }
        if (a.chem === 'cite5') modalities.add('CITEseq'); else modalities.add('scRNAseq');
      } else if (a.chem === 'asap') {
        arms.add('asap3'); lanesByArm.asap3 += lanes; modalities.add('ASAPseq');
      } else if (a.chem === 'flex') {
        arms.add('flex'); lanesByArm.flex += lanes; modalities.add('Flex (fixed RNA profiling)');
        if (a.population === 'sorted') arms.add('sort5'); // still a FACS-sorted track for staining
      }
      if (a.population === 'stim') { arms.add('stim'); modalities.add('In vitro stimulation'); }
      if (a.population === 'sorted') modalities.add('Cell sorting (FACS enrichment)');
      if (a.vdj) modalities.add('VDJ (TCR/BCR)');
      if (a.chem === 'bulkrna') modalities.add('Bulk RNA');
      if (a.chem === 'bulktcrbcr') modalities.add('Bulk TCR/BCR');
    });
    return { arms: Array.from(arms), modalities: Array.from(modalities), lanesByArm };
  }

  function computeCurrent() {
    const armInstances = buildArmInstances(SEL);
    if (!armInstances.length) return { error: 'Design the experiment in Step 01 first (pick a population and its modality).' };
    if (!DATA) return { error: 'The spreadsheet has not loaded, so reagents & cost can\u2019t be computed. See the note in Step 01.' };
    const poolCalc = computePooling();
    if (!poolCalc) return { error: 'Add at least one sample in Step 02.' };
    const { samples, poolRes, htoRes, usedOverride, confounderCols } = poolCalc;
    const opts = readOpts();

    const cost = CostEngine.computeCost(DATA, {
      armInstances, nSamples: samples.length, samples, nPools: poolRes.nPools,
      superPools: htoRes.superPools, opts, laneOverrides: LANE_OVERRIDE
    });

    // lanes keyed by arm-instance key, for the compat layer
    const lanesByChemArm = {};
    cost.laneBreakdown.forEach((l) => { lanesByChemArm[l.key] = l.lanes; });
    const legacy = legacyCompat(armInstances, lanesByChemArm);

    // cell-flow assumptions (editable in the Cell_Flow_Assumptions sheet)
    const A = (DATA && DATA.cellFlowAssumptions) || {};
    const cfa = (id, def) => (A[id] && A[id].value != null ? A[id].value : def);

    const plan = {
      selection: SEL, armInstances,
      modalities: legacy.modalities, arms: legacy.arms, lanesByArm: legacy.lanesByArm,
      nSamples: samples.length, samples,
      nPools: poolRes.nPools, pools: poolRes.pools, cap: opts.cap,
      superPools: htoRes.superPools, htoAssignments: htoRes.assignments,
      opts, includeBulk: legacy.modalities.includes('Bulk RNA') || legacy.modalities.includes('Bulk TCR/BCR'),
      confounderCols, confounderReport: poolRes.confounderReport, usedManualPooling: usedOverride,
      warnings: [].concat(poolRes.warnings, htoRes.warnings),
      laneBreakdown: cost.laneBreakdown,
      cellFlow: {
        start: cfa('cells_per_sample_start', 5000000),
        pooling: cfa('cells_per_sample_pooling', 1500000),
        bulk: cfa('cells_per_sample_bulk', 500000),
        bulkLow: cfa('cells_per_sample_bulk_low', 100000),
        stim: cfa('cells_per_sample_stim', 200000),
        poolLoad: cfa('cells_per_pool_load', 1200000),
        panelStain: cfa('cells_for_panel_stain', 1500000),
        atLoad: cfa('cells_at_load', 1200000),
        allcells: cfa('allcells_control_fraction', 0.25)
      }
    };

    // Protocol constraint: multi-donor genetic pools must have bulk RNA-seq to SNP-demux later.
    const multiSamplePool = (poolRes.pools || []).some((p) => (p.length || 0) > 1);
    const anyPooledArm = armInstances.some((a) => a.population === 'unsorted' || a.population === 'sorted');
    const hasBulkRna = SEL.bulk.enabled && SEL.bulk.modality === 'bulkrna';
    if (multiSamplePool && anyPooledArm && !hasBulkRna) {
      plan.warnings = plan.warnings.concat(['Genetic pools contain multiple donors, so bulk RNA-seq is required to SNP-demultiplex them later (protocol) \u2014 but no bulk RNA-seq is currently selected in Step 01.']);
    }

    return { plan, cost, poolRes, htoRes };
  }

  function runPlan() {
    const res = computeCurrent();
    if (res.error) { alert(res.error); return; }
    LASTPLAN = res;
    renderWorkflow(res.plan);
    renderReagents(res.plan, res.cost);
    renderProtocols(res.plan);
    // Auto-save the built plan to the current experiment (created from the
    // Project manager), so building persists without a separate save box.
    if (CURRENT_EXP_ID) {
      const rec = Store.getExperiment(CURRENT_EXP_ID);
      if (rec) {
        rec.state = serializeState();
        rec.snapshot = buildSnapshot(res);
        Store.saveExperiment(rec);
        exportExperimentToDrive(rec);
        pushReservedToSheet();
        renderManage();
        updatePlanExpBar();
        flashSaveStatus('Saved \u201c' + rec.name + '\u201d.', true);
      }
    }
    if (window.Scheduling) Scheduling.render($('#schedulingContent'));
    selectTop('plan', 'workflow');
  }

  // Concise experiment summary for the top of the Workflow tab: key counts,
  // per-modality channels + libraries + est. recovered cells/sample, sort pops, stim.
  function workflowSummary(plan) {
    const lb = plan.laneBreakdown || [];
    const nS = plan.nSamples || 0;
    const modKeyOf = (l) => (l.population === 'stim' ? 'stim' : (l.population === 'sorted' ? 'sort' : (l.chem === 'asap' ? 'asap' : (l.chem === 'flex' || l.laneChem === 'Flex' ? 'flex' : 'unsort'))));
    const fmtc = (n) => n >= 1e6 ? (Math.round(n / 1e5) / 10) + 'M' : (n >= 1000 ? Math.round(n / 1000) + 'k' : String(Math.round(n)));
    const groups = {}, order = [];
    lb.forEach((l) => { const k = l.label || l.arm; if (!groups[k]) { groups[k] = { label: k, lanes: 0, libs: [], mod: modKeyOf(l), vdj: false }; order.push(k); } const g = groups[k]; g.lanes += (l.lanes || 0); if (l.vdj) g.vdj = true; (l.libraries || []).forEach((x) => { if (g.libs.indexOf(x) < 0) g.libs.push(x); }); });
    const totalChannels = lb.reduce((a, l) => a + (l.lanes || 0), 0);
    const totalLibs = lb.reduce((a, l) => a + (l.lanes || 0) * ((l.libraries || []).length), 0);
    let sortPops = []; try { sortPops = sortSelList() || []; } catch (e) { /* */ }
    const card = (n, l) => '<div class="summary-card"><span class="sc-num">' + esc(String(n)) + '</span><span class="sc-lbl">' + esc(l) + '</span></div>';
    let h = '<div class="summary-grid">'
      + card(nS, 'samples')
      + card(plan.nPools, 'genetic pool' + (plan.nPools === 1 ? '' : 's'))
      + card(plan.superPools.length, 'super-pool' + (plan.superPools.length === 1 ? '' : 's'))
      + card(totalChannels || '—', '10x channels')
      + card(totalLibs || '—', 'libraries')
      + '</div>';
    h += '<div class="wf-sum-wrap"><table class="cost-table wf-sum"><thead><tr><th>Modality</th><th class="num">Channels</th><th>Libraries / channel</th><th class="num">Est. recovered / sample</th></tr></thead><tbody>'
      + order.map((k) => { const g = groups[k]; const cps = nS ? g.lanes * recoveredPerLane(g.mod) / nS : 0;
          return '<tr><td>' + esc(g.label) + (g.vdj ? ' <span class="who">+ V(D)J</span>' : '') + '</td><td class="num">' + g.lanes + '</td><td>' + (g.libs.map(esc).join(', ') || '—') + '</td><td class="num">' + (cps ? '~' + fmtc(cps) : '—') + '</td></tr>'; }).join('')
      + '</tbody></table></div>';
    const extras = [];
    if (sortPops.length) extras.push('<strong>Sort populations:</strong> ' + sortPops.map(esc).join(', '));
    const stimG = order.map((k) => groups[k]).find((g) => g.mod === 'stim');
    if (stimG) extras.push('<strong>Stimulation:</strong> ' + esc(stimG.label) + ' — ' + stimG.lanes + ' channel' + (stimG.lanes === 1 ? '' : 's') + ' <span class="who">(treatments &amp; timepoints set during stim planning)</span>');
    const bulkMods = (plan.modalities || []).filter((m) => /bulk/i.test(m));
    if (bulkMods.length) extras.push('<strong>Bulk:</strong> ' + esc(bulkMods.join(', ')) + ' <span class="who">(per-sample, pre-pool)</span>');
    if (extras.length) h += '<p class="wf-sum-extra">' + extras.join(' &nbsp;·&nbsp; ') + '</p>';
    return h;
  }

  function renderWorkflow(plan) {
    const manualNote = plan.usedManualPooling
      ? '<div class="callout info"><strong>Using your uploaded pooling strategy</strong> \u2014 pool/HTO assignments came from the spreadsheet you uploaded in Step 03, not the automatic algorithm.</div>' : '';
    const warn = plan.warnings.length
      ? '<div class="callout warn"><strong>Notes:</strong><ul>' + plan.warnings.map((w) => '<li>' + esc(w) + '</li>').join('') + '</ul></div>' : '';
    const summary = '<h3 style="margin-top:4px">Experiment summary</h3>' + workflowSummary(plan);
    $('#workflowContent').innerHTML = `
      <div class="section-head"><h2>Workflow</h2><span><button class="btn primary" id="editBatchPlanBtn" type="button">Review &amp; edit batch plan</button> <button class="btn ghost" onclick="window.print()">Print / save PDF</button></span></div>
      ${manualNote}${warn}${summary}
      <h3>Cell flow &amp; pooling</h3>
      <p class="muted">How cells move from samples \u2192 fixed per-sample takes (pooling / stim / bulk) \u2192 genetic pools \u2192 per-modality cells (unsort &amp; ASAP take a fixed amount per pool; sort takes the remainder) \u2192 loading channels \u2192 libraries. All the cell-count numbers (pooling take, bulk &amp; stim reserves, cells taken per pool, ALLCELLS %) live in the <strong>Cell_Flow_Assumptions</strong> sheet of the spreadsheet \u2014 edit there and reload. Channel counts come from the recovered-cell lane math (Step 04); the upstream numbers are raw thaw-cell counts.</p>
      <div class="flow-holder">${Workflow.renderSampleFlow(plan)}</div>
      <h3>Day-by-day plan &amp; personnel</h3>
      <p class="muted">One column per person, driven by the modalities you selected in Step 1 — add or remove a modality and this flowchart updates.</p>
      ${Workflow.renderWeekFlow(plan, DATA)}
      <h3>Batch scenario &amp; numbers ${infoDot('perSampleAllocation')}</h3>
      <p class="muted">Per-sample cell allocation, pool-size comparison, per-arm lane/chip/library counts, sort-population fill (dynamic lane assignment), and library-by-type pooling \u2014 computed from this plan and the assumptions in Step 04. Click any <span class="info-i-inline">i</span> for where a number comes from.</p>
      <div id="scenarioHolder">${(window.Pooling && window.Workflow) ? (function () { const sc = scenarioForPlan(plan); return sc ? Workflow.renderExplore(sc, (spp) => { const a = readScenarioAssumptions(); return Pooling.exploreScenario(Object.assign({}, a, { nSamples: plan.nSamples, samplesPerPool: spp, sortPopulations: sortSelList(), arms: sc.cfg.arms })); }) : ''; })() : ''}</div>`;
    { const b = $('#editBatchPlanBtn'); if (b) b.addEventListener('click', () => selectTop('plan', 'modify')); }
    updateNav();
  }

  // ---- Render: reagents & cost ----------------------------------------------
  let LAST_COST = null, LAST_PLAN = null;

  function fmtAmount(li) {
    if (li.totalAmount == null) return li.qty == null ? '\u2014' : esc(String(li.qty));
    const n = li.totalAmount;
    const s = (Math.abs(n) >= 100 || Number.isInteger(n)) ? Math.round(n).toLocaleString() : String(n);
    return esc(s + (li.units ? ' ' + li.units : ''));
  }
  function fmtOrderQty(li) {
    if (li.quantity == null) return li.unit && li.qty != null ? esc(li.qty + ' ' + li.unit) : '\u2014';
    return esc(li.quantity + ' ' + (li.quantityUnit || ''));
  }

  // ===== Modify experiment: editable summary + pipeline cell-flow + regenerate =====
  function renderModify() {
    const host = $('#modifyContent'); if (!host) return;
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    let calc; try { calc = computePooling(); } catch (e) { calc = null; }
    if (!calc || !calc.samples || !calc.samples.length) { host.innerHTML = '<h2>Modify experiment</h2><p class="empty">Build a plan on <strong>Plan experiment</strong> first, then adjust it here.</p>'; return; }
    const nSamples = calc.samples.length;
    const nPools = (calc.poolRes && calc.poolRes.nPools) || 0;
    const lanes = laneOverridesFromCost(nSamples, nPools, calc.samples) || { unsort: 0, asap: 0, sort: 0 };
    const arms = (function () { try { return buildArmInstances(SEL); } catch (e) { return []; } })();
    const modList = []; arms.forEach((a) => { const lbl = a.label || a.key || a.chem; if (lbl && modList.indexOf(lbl) < 0) modList.push(lbl); });
    const poolOf = {}; if (calc.poolRes && calc.poolRes.pools) calc.poolRes.pools.forEach((p, i) => p.forEach((s) => { poolOf[s.sampleId] = i + 1; }));
    const sampleNo = sampleNoMap().byId;

    const laneRow = (key, label) => '<tr><td>' + esc(label) + '</td><td class="num"><input type="number" min="0" class="mod-lane" data-mod="' + key + '" value="' + (lanes[key] || 0) + '" style="width:80px"></td></tr>';
    const poolOpts = (cur) => { let o = ''; for (let k = 1; k <= Math.max(nPools, 1); k++) o += '<option value="' + k + '"' + (cur === k ? ' selected' : '') + '>' + k + '</option>'; o += '<option value="' + (nPools + 1) + '"' + (cur === nPools + 1 ? ' selected' : '') + '>+ new pool ' + (nPools + 1) + '</option>'; return o; };
    const sampleRows = calc.samples.slice().sort((a, b) => (sampleNo[a.sampleId] || 0) - (sampleNo[b.sampleId] || 0))
      .map((s) => '<tr><td><input class="mod-no" data-sid="' + escAttr(s.sampleId) + '" type="number" min="1" value="' + escAttr(sampleNo[s.sampleId] || '') + '" style="width:60px" title="Sample # (edit to override)"></td>'
        + '<td><input class="mod-sid" data-gid="' + s.id + '" data-sid="' + escAttr(s.sampleId) + '" value="' + escAttr(s.sampleId) + '" style="width:170px"></td>'
        + '<td><select class="mod-pool" data-sid="' + escAttr(s.sampleId) + '">' + poolOpts(poolOf[s.sampleId] || 1) + '</select></td>'
        + '<td><button class="btn tiny" data-mod-delsample="' + s.id + '">\u2715</button></td></tr>').join('');

    host.innerHTML = '<h2>Modify experiment <span class="who">' + esc((rec && rec.name) || '') + '</span></h2>'
      + '<p class="step-hint">Review the current plan and adjust the 10X lane counts per arm if needed. The cell-flow below updates live so you can sanity-check. When ready, <strong>Regenerate experiment materials</strong> builds a fresh, versioned set of protocols, tube labels and summary.</p>'
      + '<div class="mod-grid" style="display:flex;flex-wrap:wrap;gap:24px;align-items:flex-start">'
      + '<div><h3>Summary</h3><table class="cost-table"><tbody>'
      + '<tr><td>Modalities / arms</td><td>' + esc(modList.join(', ') || '\u2014') + '</td></tr>'
      + '<tr><td>Samples</td><td class="num">' + nSamples + '</td></tr>'
      + '<tr><td>Genetic pools</td><td class="num">' + nPools + '</td></tr>'
      + '</tbody></table>'
      + '<h3 style="margin-top:16px">10X lanes per arm <span class="who">(editable)</span></h3>'
      + '<table class="cost-table"><thead><tr><th>Arm</th><th class="num">Lanes</th></tr></thead><tbody>'
      + laneRow('unsort', "5' unsort") + laneRow('asap', 'ASAP') + laneRow('sort', "5' sort")
      + '</tbody></table>'
      + '<div class="row-actions" style="margin-top:8px"><button class="btn ghost" id="modReset">Reset lanes to computed</button></div>'
      + '</div>'
      + '<div style="flex:1;min-width:280px"><h3>Samples &amp; pool assignments <span class="who">(editable)</span></h3><p class="who small">Sample # defaults to pool order; type to override it (used on labels, Cell count &amp; Cellaca mapping).</p><div style="max-height:360px;overflow:auto"><table class="cost-table"><thead><tr><th class="num">Sample #</th><th>Sample ID</th><th>Pool</th><th></th></tr></thead><tbody>' + sampleRows + '</tbody></table></div>'
      + '<div class="row-actions" style="margin-top:6px"><button class="btn ghost" id="modResetNos">Reset # to pool order</button></div>'
      + '<div class="row-actions" style="margin-top:6px"><button class="btn ghost" id="modAddSample">+ Add sample</button></div></div>'
      + '</div>'
      + '<h3 style="margin-top:22px">Pipeline cell-flow (this strategy)</h3><div id="modifyFlow"></div>'
      + '<div class="row-actions" style="margin-top:16px"><button class="btn primary" id="modRegen">Regenerate experiment materials (new version)</button><span id="modRegenStatus" class="muted"></span></div>';

    // render the cell-flow for the current (possibly overridden) lanes
    try {
      const flowHost = $('#modifyFlow');
      if (flowHost && window.Workflow && window.Pooling) {
        const a = readScenarioAssumptions();
        const sc = Pooling.exploreScenario(Object.assign({}, a, {
          nSamples: nSamples, nPools: nPools, samplesPerPool: nPools ? Math.round(nSamples / nPools) : nSamples,
          sortPopulations: sortSelList(),
          stainTargetUnsort: (LYO_SEL.cite5 && LYO_SEL.cite5.stainCells) || 1500000,
          stainTargetAsap: (LYO_SEL.asap && LYO_SEL.asap.stainCells) || 1500000,
          arms: { unsort: (lanes.unsort || 0) > 0, asap: (lanes.asap || 0) > 0, sort: (lanes.sort || 0) > 0 },
          laneOverrides: lanes
        }));
        flowHost.innerHTML = Workflow.renderPipelineFlow(sc);
      }
    } catch (e) { $('#modifyFlow').innerHTML = '<p class="who">Cell-flow unavailable: ' + esc(String(e)) + '</p>'; }

    host.querySelectorAll('.mod-lane').forEach((el) => el.addEventListener('change', () => {
      const base = LANE_OVERRIDE || Object.assign({}, LANE_COMPUTED || lanes);
      const v = parseInt(el.value, 10); base[el.dataset.mod] = isNaN(v) || v < 0 ? 0 : v;
      LANE_OVERRIDE = base; modPersist(); renderModify();
    }));
    const reset = $('#modReset'); if (reset) reset.addEventListener('click', () => { LANE_OVERRIDE = null; modPersist(); renderModify(); });
    // pool assignment edits (via POOL_OVERRIDE)
    host.querySelectorAll('.mod-pool').forEach((el) => el.addEventListener('change', () => { modSetPool(el.dataset.sid, parseInt(el.value, 10) - 1); }));
    host.querySelectorAll('.mod-no').forEach((el) => el.addEventListener('change', () => {
      const sid = el.dataset.sid; const v = el.value.trim();
      if (v === '' || isNaN(Number(v))) delete SAMPLE_NO_OVERRIDE[sid]; else SAMPLE_NO_OVERRIDE[sid] = Number(v);
      modPersist(); renderModify();
    }));
    // sample id rename (edits the grid; repools fresh to avoid stale keys)
    host.querySelectorAll('.mod-sid').forEach((el) => el.addEventListener('change', () => {
      const gid = parseInt(el.dataset.gid, 10); const val = el.value.trim();
      if (GRID_ROWS[gid] !== undefined) { GRID_ROWS[gid][0] = val; POOL_OVERRIDE = null; modPersist(); renderModify(); }
    }));
    host.querySelectorAll('button[data-mod-delsample]').forEach((b) => b.addEventListener('click', () => {
      const gid = parseInt(b.dataset.modDelsample, 10);
      if (GRID_ROWS[gid] !== undefined && confirm('Remove this sample from the experiment?')) { GRID_ROWS.splice(gid, 1); POOL_OVERRIDE = null; modPersist(); renderModify(); }
    }));
    const addSample = $('#modAddSample'); if (addSample) addSample.addEventListener('click', () => {
      const name = (prompt('New sample ID:') || '').trim(); if (!name) return;
      GRID_ROWS.push([name, '', '', ''].concat(CUSTOM_COLS.map(() => ''))); POOL_OVERRIDE = null; modPersist(); renderModify();
    });
    const regen = $('#modRegen'); if (regen) regen.addEventListener('click', () => regenerateMaterials(rec));
    const resetNos = $('#modResetNos'); if (resetNos) resetNos.addEventListener('click', () => { if (confirm('Reset all sample numbers to pool order?')) { SAMPLE_NO_OVERRIDE = {}; modPersist(); renderModify(); } });
  }
  function modPersist() {
    if (!CURRENT_EXP_ID) return; const rec = Store.getExperiment(CURRENT_EXP_ID); if (!rec) return;
    try { rec.state = serializeState(); } catch (e) { /* best-effort */ } Store.saveExperiment(rec);
  }
  function modSetPool(sampleId, pool0) {
    let calc; try { calc = computePooling(); } catch (e) { return; }
    if (!(POOL_OVERRIDE && overrideMatchesSamples(POOL_OVERRIDE, calc.samples))) {
      const ov = { bySampleId: new Map(), hasFullHTO: false };
      (calc.poolRes.pools || []).forEach((p, i) => p.forEach((s) => ov.bySampleId.set(s.sampleId, { pool: i, hto: null, superPool: null })));
      POOL_OVERRIDE = ov;
    }
    const info = POOL_OVERRIDE.bySampleId.get(sampleId) || { pool: 0, hto: null, superPool: null };
    info.pool = pool0 < 0 ? 0 : pool0; POOL_OVERRIDE.bySampleId.set(sampleId, info);
    modPersist(); renderModify();
  }
  function regenerateMaterials(rec) {
    const stEl = $('#modRegenStatus');
    if (!rec || !rec.snapshot) { if (stEl) stEl.textContent = ' Save the experiment on Plan experiment first (build the plan, then Save).'; return; }
    if (!confirm('Regenerate all experiment materials (protocols, tube labels, summary) as a NEW version? The previous version is kept.')) return;
    if (stEl) stEl.textContent = ' Building materials\u2026';
    exportExperimentToDrive(rec, { newVersion: true })
      .then(() => { if (stEl) stEl.textContent = ' Done \u2014 new version ' + ((rec.materialVersions && rec.materialVersions.length) || '') + ' created in Drive.'; renderModify(); })
      .catch((e) => { if (stEl) stEl.textContent = ' Failed: ' + e; });
  }

  function renderReagents(plan, cost) {
    LAST_COST = cost; LAST_PLAN = plan;
    const byCat = {};
    cost.lineItems.forEach((li) => { (byCat[li.category] = byCat[li.category] || []).push(li); });

    // Catalog lookups: kits by Kit_Catalog id (from the line's source), and
    // reagents/supplies/antibodies by item_id.
    const kitById = {}; ((DATA && DATA.kits) || []).forEach((k) => { kitById[k.id] = k; });
    const catById = {};
    ((DATA && DATA.supplies) || []).forEach((s) => { if (s.id && s.catalog) catById[s.id] = s.catalog; });
    ((DATA && DATA.antibodies) || []).forEach((a) => { if (a.id && a.catalog) catById[a.id] = a.catalog; });
    const kitInfo = (li) => { const m = /Kit_Catalog\s+(K\d+)/.exec(li.source || ''); return (m && kitById[m[1]]) || {}; };

    const REAGENT_CATS = ['Antibodies & staining', 'Buffers & reagents', 'Plasticware & consumables'];
    const order = ['10x kits'].concat(REAGENT_CATS, ['Sequencing']);
    const cats = order.filter((c) => byCat[c]).concat(Object.keys(byCat).filter((c) => order.indexOf(c) === -1));

    const tables = cats.map((cat) => {
      const items = byCat[cat];
      if (REAGENT_CATS.indexOf(cat) !== -1) {
        const rows = items.map((li) => `
          <tr class="${li.placeholder ? 'is-placeholder' : ''}">
            <td>${esc(li.label)}</td>
            <td>${esc(catById[li.itemId] || '\u2014')}</td>
            <td class="num">${fmtAmount(li)}</td>
            <td class="num">${fmtOrderQty(li)}</td>
            <td>${esc(li.scope || '')}</td>
            <td class="num">${li.total == null ? '<span class="ph-tag">no price</span>' : fmtMoney(li.total)}</td>
            <td class="src">${li.note ? esc(li.note) : ''}</td>
          </tr>`).join('');
        return `<h3>${esc(cat)}</h3><table class="cost-table">
          <thead><tr><th>Reagent</th><th>Catalog #</th><th class="num">Total needed</th><th class="num">Order qty</th><th>Scope</th><th class="num">Est. cost</th><th>Notes</th></tr></thead>
          <tbody>${rows}</tbody></table>`;
      }
      if (cat === '10x kits') {
        const rows = items.map((li) => {
          const k = kitInfo(li);
          const lanes = (li.qty == null ? null : Number(li.qty));
          const nKits = (k.reactions && lanes != null) ? Math.ceil(lanes / k.reactions) : null;
          const kitSize = k.reactions ? (k.reactions + ' rxn/kit') : '';
          return `
          <tr class="${li.placeholder ? 'is-placeholder' : ''}">
            <td>${esc(li.label)}</td>
            <td>${esc(k.part || '\u2014')}</td>
            <td class="num">${li.qty == null ? '\u2014' : esc(li.qty)}</td>
            <td class="num"><strong>${nKits == null ? '\u2014' : nKits}</strong></td>
            <td class="num">${esc(kitSize || '\u2014')}</td>
            <td class="num">${li.total == null ? '<span class="ph-tag">needs data</span>' : fmtMoney(li.total)}</td>
            <td class="src">${esc(li.source)}</td>
          </tr>`; }).join('');
        return `<h3>10x kits</h3><table class="cost-table">
          <thead><tr><th>Kit</th><th>Catalog #</th><th class="num">Lanes</th><th class="num"># kits</th><th class="num">Kit size</th><th class="num">Est. cost</th><th>Source</th></tr></thead>
          <tbody>${rows}</tbody></table>`;
      }
      const rows = items.map((li) => `
        <tr class="${li.placeholder ? 'is-placeholder' : ''}">
          <td>${esc(li.label)}</td>
          <td class="num">${li.qty == null ? '\u2014' : esc(li.qty)}</td>
          <td>${esc(li.unit || '')}</td>
          <td class="num">${li.unitCost == null ? '\u2014' : fmtMoney(li.unitCost)}</td>
          <td class="num">${li.total == null ? '<span class="ph-tag">needs data</span>' : fmtMoney(li.total)}</td>
          <td class="src">${esc(li.source)}</td>
        </tr>`).join('');
      return `<h3>${esc(cat)}</h3><table class="cost-table">
        <thead><tr><th>Item</th><th class="num">Qty</th><th>Unit</th><th class="num">Unit cost</th><th class="num">Total</th><th>Source</th></tr></thead>
        <tbody>${rows}</tbody></table>`;
    }).join('');

    const laneRows = cost.laneBreakdown.map((l) => `<tr><td>${esc(l.label || l.arm)}${l.vdj ? ' <span class="who">+ V(D)J</span>' : ''}</td><td class="num">${l.lanes || (l.lanes === 0 ? '\u2014' : '\u2014')}</td><td>${esc(l.libraries.join(', '))}</td><td>${esc(l.detail)}</td></tr>`).join('');

    const notes = cost.notes.length ? '<div class="callout info"><strong>How to read this:</strong><ul>' + cost.notes.map((n) => '<li>' + esc(n) + '</li>').join('') + '</ul></div>' : '';

    // TotalSeq / HTO hashtag reminder — one unique hashtag per genetic pool. These
    // are selected from the TotalSeq inventory, not purchased as a bulk reagent.
    const nPools = plan.nPools || 0;
    const pArms = plan.arms || [];
    const htoLines = [];
    if (pArms.indexOf('asap3') !== -1 && nPools) htoLines.push(nPools + ' distinct <strong>TotalSeq-A</strong> hashtag vials (ASAP-seq)');
    if ((pArms.indexOf('unsort5') !== -1 || pArms.indexOf('sort5') !== -1) && nPools) htoLines.push(nPools + ' distinct <strong>TotalSeq-C</strong> hashtag vials (CITE-seq / sort 5\u2032)');
    const htoReminder = htoLines.length
      ? '<div class="callout info"><strong>TotalSeq / HTOs \u2014 hashtag reminder:</strong> this experiment needs ' + htoLines.join(' and ') + ' \u2014 one unique hashtag per genetic pool (don\u2019t reuse a hashtag within a batch). This is <em>not</em> a purchase; choose available vials from the <strong>TotalSeq / HTOs</strong> tab in Inventory.</div>'
      : '';

    $('#reagentsContent').innerHTML = `
      <div class="section-head"><h2>Reagents &amp; cost</h2>
        <div class="head-actions">
          <button class="btn" id="exportReagentsBtn">Export reagent list (Excel)</button>
          <button class="btn ghost" onclick="window.print()">Print / save PDF</button>
        </div>
      </div>
      <div class="cost-headline">
        <div><span class="ch-num">${fmtMoney(cost.knownTotal)}</span><span class="ch-lbl">estimated total (priced items)</span></div>
        <div><span class="ch-num">${cost.nPlaceholders}</span><span class="ch-lbl">line items still need spreadsheet data</span></div>
      </div>
      ${notes}
      ${htoReminder}
      <h3>Lanes per load</h3>
      <table class="cost-table"><thead><tr><th>Population &middot; modality</th><th class="num">Lanes</th><th>Libraries</th><th>Basis</th></tr></thead><tbody>${laneRows}</tbody></table>
      ${tables}`;

    const eb = $('#exportReagentsBtn');
    if (eb) eb.addEventListener('click', downloadReagentXlsx);
  }

  function downloadReagentXlsx() {
    if (!LAST_COST) return;
    const cost = LAST_COST;
    const header = ['Category', 'Reagent', 'Item ID', 'Catalog #', 'Total needed', 'Units', '# kits', 'Order quantity', 'Scope', 'Est. cost ($)', 'Notes / source'];
    const rows = [header];
    const kitById = {}; ((DATA && DATA.kits) || []).forEach((k) => { kitById[k.id] = k; });
    const catById = {};
    ((DATA && DATA.supplies) || []).forEach((s) => { if (s.id && s.catalog) catById[s.id] = s.catalog; });
    ((DATA && DATA.antibodies) || []).forEach((a) => { if (a.id && a.catalog) catById[a.id] = a.catalog; });
    const REAGENT_CATS = ['Antibodies & staining', 'Buffers & reagents', 'Plasticware & consumables'];
    // reagents first (the user's focus), then kits + sequencing
    const orderedCats = REAGENT_CATS.concat(['10x kits', 'Sequencing']);
    const seen = new Set();
    const emit = (li) => {
      const isReagent = ('totalAmount' in li);
      const km = /Kit_Catalog\s+(K\d+)/.exec(li.source || ''); const kit = km ? kitById[km[1]] : null;
      const catalog = kit ? (kit.part || '') : (catById[li.itemId] || '');
      const nKits = (kit && kit.reactions && li.qty != null) ? Math.ceil(Number(li.qty) / kit.reactions) : '';
      rows.push([
        li.category || '',
        li.label || '',
        li.itemId || '',
        catalog,
        isReagent ? (li.totalAmount == null ? '' : li.totalAmount) : (li.qty == null ? '' : li.qty),
        isReagent ? (li.units || '') : (li.unit || ''),
        nKits,
        li.quantity != null ? (li.quantity + ' ' + (li.quantityUnit || '')) : '',
        li.scope || '',
        li.total == null ? '' : li.total,
        li.note || li.source || ''
      ]);
    };
    orderedCats.forEach((cat) => cost.lineItems.forEach((li) => { if (li.category === cat) { emit(li); seen.add(li); } }));
    cost.lineItems.forEach((li) => { if (!seen.has(li)) emit(li); });

    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [{ wch: 24 }, { wch: 34 }, { wch: 8 }, { wch: 12 }, { wch: 14 }, { wch: 22 }, { wch: 22 }, { wch: 12 }, { wch: 60 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Reagent list');
    XLSX.writeFile(wb, 'reagent_list.xlsx');
  }

  // ---- Render: protocols (printable packet) ---------------------------------
  // Build a clean, arm-gated SOP as a Word-compatible HTML document, reusing the
  // same number-injected protocol sections shown on the Protocols page. Only the
  // sections relevant to this experiment's arms are included.
  // Insert a checkbox at the start of every step in a "chk" list (works for the
  // on-page packet — interactive — and the Word SOP — renders as a checkbox).
  function stepCheckboxes(html, useChar) {
    try {
      const tmp = document.createElement('div');
      tmp.innerHTML = html;
      tmp.querySelectorAll('ol.chk > li, ul.chk > li').forEach((li) => {
        if (useChar) {
          li.insertBefore(document.createTextNode('\u2610\u00a0\u00a0'), li.firstChild);
        } else {
          const cb = document.createElement('input'); cb.type = 'checkbox'; cb.className = 'stepchk';
          li.insertBefore(document.createTextNode('\u00a0'), li.firstChild);
          li.insertBefore(cb, li.firstChild);
        }
      });
      return tmp.innerHTML;
    } catch (e) { return html; }
  }

  let PROTOCOL_PLAN = null;
  function buildSopHtml(plan) {
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    const proj = (rec && rec.project) || CURRENT_PROJECT || '';
    const expName = (rec && rec.name) || 'experiment';
    const dateStr = (rec && rec.date) || 'MM/DD/YYYY';
    const batch = (rec && rec.batchRef) ? ('Batch ' + rec.batchRef) : 'Batch #';
    const nSuper = (plan.superPools && plan.superPools.length) || 1;
    const modLabels = {
      unsort5: "Unsort 5' CITE-seq — GEX, CSP (ADT), HTO" + (plan.armsVdj && plan.armsVdj.unsort5 ? ', V(D)J' : ''),
      asap3: 'ASAP-seq — ATAC, CSP (ADT), HTO',
      sort5: "Sorted 5' scRNA-seq — GEX, ADT (HTO)" + (plan.armsVdj && plan.armsVdj.sort5 ? ', V(D)J-TCR' : '')
    };
    const modlist = plan.arms.map((a) => modLabels[a] || a);
    if (plan.includeBulk) modlistPush(modlist, 'Bulk RNA-seq');
    if (plan.modalities.includes('In vitro stimulation')) modlistPush(modlist, "In vitro stim → 5' scRNA-seq w/ HTO");
    function modlistPush(arr, v) { arr.push(v); }

    const lanesByArm = plan.lanesByArm || {};
    const sec = (title, bodyHtml, color) => bodyHtml ? `<div class="sop-section sop-${color || 'blue'}" style="page-break-before:always"><div class="sop-tab">&nbsp;</div><h1>${esc(title)}</h1>${bodyHtml}</div>` : '';

    const designTable = `<table><tbody>
      <tr><th>Date (batch day)</th><td>${esc(dateStr)}</td></tr>
      <tr><th>Project</th><td>${esc(proj)}</td></tr>
      <tr><th>Batch</th><td>${esc(batch)}</td></tr>
      <tr><th>Samples / pools</th><td>${plan.nSamples} samples, ${plan.nPools} pools, ${nSuper} loading super-pool(s)</td></tr>
      <tr><th>Modalities</th><td>${modlist.map(esc).join('<br>')}</td></tr>
      <tr><th>Kits</th><td>${plan.arms.includes('unsort5') || plan.arms.includes('sort5') ? "10X 5' v3 with feature barcode<br>" : ''}${plan.arms.includes('asap3') ? '10X ATAC v2<br>' : ''}HTOs (TotalSeq-C for 5′; TotalSeq-A for ASAP)</td></tr>
      <tr><th>CSP staining panels</th><td>${plan.arms.includes('unsort5') ? 'TotalSeq-C 137-marker (399905) — unsort 5′<br>' : ''}${plan.arms.includes('asap3') ? 'TotalSeq-A 154+9-iso (399907) — ASAP' : ''}</td></tr>
    </tbody></table>`;

    // arm-gated batch-day sections, reusing the on-page generators
    let body = '';
    body += sec('A. Experimental design', designTable, 'blue');
    body += sec('Preparation checklist — T−3 weeks → batch day', prepChecklists(plan), 'blue');
    body += sec('Preparation — media & buffers (1–3 days before)', prepProtocol(plan), 'blue');
    body += sec('B1. PBMC thaw & count', thawProtocol(plan), 'blue');
    body += sec('B2. PBMC pool & split', poolProtocol(plan), 'blue');
    if (plan.arms.includes('unsort5')) body += sec("B3. Unsort 5' CITE-seq staining", citeStainProtocol(plan), 'green');
    if (plan.arms.includes('asap3')) body += sec('B4. ASAP-seq staining & protocol', asapProtocol(plan), 'orange');
    if (plan.arms.includes('sort5')) body += sec("B5. Sort 5' staining", sortStainProtocol(plan), 'purple');
    if (plan.includeBulk) body += sec('B6. Bulk RNA-seq Trizol isolation', bulkProtocol(plan), 'yellow');
    if (plan.modalities.includes('In vitro stimulation')) body += sec('B7. In vitro stimulation', stimProtocol(plan), 'pink');
    body += sec('B8. 10X Chromium GEM chip loading', gemLoadProtocol(plan), 'blue');
    body = stepCheckboxes(body, true);

    const style = `<style>
      body{font-family:Calibri,Arial,sans-serif;font-size:11pt;color:#1a1a1a;line-height:1.35;}
      .sop-section{page-break-before:always;}
      .sop-tab{height:8pt;line-height:8pt;font-size:1pt;margin:0 0 4pt 0;}
      .sop-section h1{font-size:16pt;color:#1f2b3a;border:0;padding:6pt 8pt;margin:0 0 10pt 0;}
      .sop-blue .sop-tab{background:#4472C4}.sop-blue h1{background:#CDE9F3;border-bottom:2pt solid #4472C4}
      .sop-green .sop-tab{background:#70AD47}.sop-green h1{background:#E2EFD9;border-bottom:2pt solid #70AD47}
      .sop-purple .sop-tab{background:#7030A0}.sop-purple h1{background:#DDC8FF;border-bottom:2pt solid #7030A0}
      .sop-orange .sop-tab{background:#ED7D31}.sop-orange h1{background:#FBE4D5;border-bottom:2pt solid #ED7D31}
      .sop-yellow .sop-tab{background:#F6B000}.sop-yellow h1{background:#FFF2CC;border-bottom:2pt solid #F6B000}
      .sop-pink .sop-tab{background:#CE46BE}.sop-pink h1{background:#F4D7EE;border-bottom:2pt solid #CE46BE}
      h2,h3,h4,h5{color:#2f5c8f;margin:10pt 0 4pt;}
      table{border-collapse:collapse;width:100%;margin:7pt 0 10pt;}
      th,td{border:1px solid #B7C0CC;padding:5px 7px;text-align:left;vertical-align:top;font-size:10pt;}
      th{background:#F2F2F2;font-weight:bold;}
      .num{text-align:right;}
      ol,ul{margin:4pt 0 8pt 18pt;} li{margin:3pt 0;}
      ol.chk,ul.chk{list-style:none;margin-left:2pt;padding-left:2pt;}
      td{height:18px;}
      .recipe-box{border:1px solid #D9E2F3;border-left:4px solid #4472C4;padding:7px 10px;margin:8pt 0;background:#FAFCFF;}
      .sop-tip{background:#FFF7E6;border:1px solid #F3D891;border-left:4px solid #EDB000;padding:8px 10px;margin:9pt 0;color:#5F4A18;}
      .pp-meta{background:#F2F2F2;border:1px solid #D9DEE5;padding:5px 7px;}
      .who,.muted,.pp-source,.pp-meta{color:#5a6570;font-size:9pt;}
      p{margin:4pt 0;}
    </style>`;
    const titlePage = `<div style="text-align:center;margin-top:60pt">
      <div style="font-size:22pt;color:#1f3a5f;font-weight:bold">Multi-modal single-cell sequencing pipeline SOP</div>
      <div style="font-size:13pt;margin-top:8pt">Tsang Lab / CZ Biohub NY Yale Annex</div>
      <div style="font-size:14pt;margin-top:24pt"><strong>${esc(proj)}</strong> — ${esc(expName)}</div>
      <div style="font-size:12pt;margin-top:4pt">${esc(batch)} · ${esc(dateStr)} · ${plan.nSamples} samples / ${plan.nPools} pools</div>
      <div class="who" style="margin-top:20pt">Generated from the single-cell planner with this experiment's numbers filled in.</div>
    </div>`;
    return `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="utf-8"><title>SOP — ${esc(proj)} ${esc(expName)}</title>${style}</head><body>${titlePage}${body}</body></html>`;
  }

  function downloadWordSOP() {
    const plan = PROTOCOL_PLAN;
    if (!plan) { alert('Build a plan first (Plan experiment → Build).'); return; }
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    const name = ((rec && rec.project) || 'project') + '_' + ((rec && rec.name) || 'experiment');
    const html = buildSopHtml(plan);
    const blob = new Blob(['\ufeff', html], { type: 'application/msword' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'SOP_' + name.replace(/[^a-z0-9_\-]+/gi, '_') + '.doc';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
  }

  // Full SOP: fill the vendored Tsang-lab .docx template with this experiment's
  // plan values by replacing «TOKEN» strings inside word/document.xml, leaving all
  // formatting/wording byte-identical. Values the planner can't derive stay blank.
  // Returns a filled JSZip of the full SOP for the given plan (null if unavailable).
  // Shared by the Full-SOP download button and the Drive export so they never diverge.
  async function fillFullSopZip(plan) {
    if (!window.JSZip || !plan) return null;
    const nPools = plan.nPools || 0, nSamples = plan.nSamples || 0;
    let lanes = { unsort: 0, asap: 0, sort: 0 };
    try { const c = computePooling(); lanes = laneOverridesFromCost((c.samples || []).length, (c.poolRes && c.poolRes.nPools) || nPools, c.samples) || lanes; } catch (e) { /* leave blank */ }
    // FBS to thaw = total FBS this plan uses, reusing prepProtocol's media/buffer math.
    const nBottles = Math.max(1, Math.ceil((nSamples + 1) * 15 / 500));
    let fbsMl = 50 * nBottles;
    if ((plan.arms || []).includes('sort5') && nPools) { const facsPrep = Math.ceil(70 * nPools * 1.1 / 10) * 10; fbsMl += Math.round(facsPrep * 0.10); }
    const v = {
      LANE_UNSORT: lanes.unsort || '', LANE_ASAP: lanes.asap || '', LANE_SORT: lanes.sort || '',
      RXN_UNSORT: lanes.unsort || '', RXN_CSP: lanes.unsort || '', RXN_VDJ: lanes.unsort || '', RXN_ASAP: lanes.asap || '',
      ALLCELLS_FRAC: nPools || '', N_POOLS: nPools || '', N_SAMPLES: nSamples || '',
      HTO_UL: nPools ? 2 : '', HTO_RANGE: nPools ? ('1\u2013' + nPools) : '',
      FBS_ML: nSamples ? fbsMl : '',
      CELLS_PER_SAMPLE: (function () { try { const a = readScenarioAssumptions(); const c = (a && a.poolContributionPerSample) || 1500000; return (Math.round(c / 1e5) / 10) + 'M'; } catch (e) { return ''; } })()   // per-sample pool take (same source as poolProtocol)
    };
    const buf = await (await fetch('data/full_sop_template.docx')).arrayBuffer();
    const zip = await JSZip.loadAsync(buf);
    let xml = await zip.file('word/document.xml').async('string');
    Object.keys(v).forEach((k) => { xml = xml.split('\u00ab' + k + '\u00bb').join(String(v[k])); });
    const stim = (plan.modalities || []).includes('In vitro stimulation');
    const active = {
      SORT: (plan.arms || []).includes('sort5'), ASAP: (plan.arms || []).includes('asap3'),
      BULK: !!plan.includeBulk, STIM: stim,
      BULKSTIM: !!plan.includeBulk || stim   // the "set aside remaining cells for bulk/stim" line
    };
    const pStartOf = (s, i) => { let j = i; while (j > 0) { j = s.lastIndexOf('<w:p', j - 1); if (j < 0) return 0; const c = s[j + 4]; if (c === '>' || c === ' ') return j; } return 0; };
    const pEndOf = (s, i) => { const e = s.indexOf('</w:p>', i); return e < 0 ? s.length : e + 6; };
    ['SORT', 'ASAP', 'BULK', 'STIM', 'BULKSTIM'].forEach((name) => {
      const sTok = '\u00abSEC_' + name + '_START\u00bb', eTok = '\u00abSEC_' + name + '_END\u00bb';
      if (active[name]) { [sTok, eTok].forEach((tok) => { const ti = xml.indexOf(tok); if (ti >= 0) xml = xml.slice(0, pStartOf(xml, ti)) + xml.slice(pEndOf(xml, ti)); }); }
      else { const si = xml.indexOf(sTok), ei = xml.indexOf(eTok); if (si >= 0 && ei >= 0) xml = xml.slice(0, pStartOf(xml, si)) + xml.slice(pEndOf(xml, ei)); }
    });
    zip.file('word/document.xml', xml);
    return zip;
  }
  async function downloadFullSop() {
    if (!window.JSZip) { alert('Zip reader not loaded \u2014 reload the page and try again.'); return; }
    if (!PROTOCOL_PLAN) { alert('Build a plan first (Plan experiment \u2192 Build).'); return; }
    try {
      const zip = await fillFullSopZip(PROTOCOL_PLAN);
      if (!zip) { alert('Could not build the full SOP.'); return; }
      const out = await zip.generateAsync({ type: 'blob', mimeType: DOCX_MIME });
      const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
      const name = ((rec && rec.project) || 'project') + '_' + ((rec && rec.name) || 'experiment');
      const a = document.createElement('a'); a.href = URL.createObjectURL(out);
      a.download = 'full_SOP_' + name.replace(/[^a-z0-9_\-]+/gi, '_') + '.docx';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    } catch (e) { alert('Could not build the full SOP: ' + e.message); }
  }

  // Preparation timeline checklists (T-3 weeks -> morning-of), arm-gated with
  // plan-driven counts. Rendered as checkbox lists.
  function prepChecklists(plan) {
    const hasSort = plan.arms.includes('sort5');
    const hasAsap = plan.arms.includes('asap3');
    const hasBulk = !!plan.includeBulk;
    const hasStim = plan.modalities.includes('In vitro stimulation');
    const nSuper = (plan.superPools && plan.superPools.length) || 1;
    const modalityTubes = plan.arms.map((a) => ({ unsort5: 'unsort', asap3: 'ASAP', sort5: 'sort' }[a] || a)).join('/');
    const li = (t) => '<li>' + t + '</li>';
    return `
      <div class="recipe-box"><h5>T&minus;3 weeks &mdash; booking &amp; ordering</h5>
      <ul class="chk">
        ${li('Book equipment on the shared lab calendar: BSC hoods (3 people first half-day for thawing, 2 second half), centrifuges (\u22651 large; ideally one 25&nbsp;&deg;C + one 4&nbsp;&deg;C, + a benchtop), Chromium X/Xi, Cellaca MX counter, \u22651 PCR thermocycler.')}
        ${hasSort ? li('Reserve flow-sorter time (Flow Core or Rory in the Annex).') : ''}
        ${li('Check ALL reagents and consumables; order anything running low (use the Reagents &amp; cost list).')}
        ${li('Confirm 10X kit lot numbers and expiry are sufficient for ' + plan.nSamples + ' samples / ' + Object.values(plan.lanesByArm || {}).reduce((a, b) => a + b, 0) + ' lanes.')}
        ${li('If new lyo/HTO panel lots are used, confirm no re-titration is needed.')}
        ${li('Double-check the labeled cryovials for this batch fit securely into the Thawsome.')}
      </ul></div>

      <div class="recipe-box"><h5>T&minus;1 week &mdash; design lock</h5>
      <ul class="chk">
        ${li('Finalize the sample \u2192 pool assignment table (' + plan.nPools + ' pools; avoid pooling genetically related/too-similar subjects).')}
        ${li('Run the pipeline calculator with this batch\u2019s sample list to confirm pool sizes, lane/chip counts, and lyo-panel needs.')}
        ${li('Confirm barcode / dual-index plate assignments for GEX/CSP/TCR/BCR do not collide with any other run sequenced together.')}
        ${li('Generate the label manifest for this batch (sample ID, pool #, modality arm, date) from the calculator output.')}
      </ul></div>

      <div class="recipe-box"><h5>1&ndash;3 days before &mdash; labels &amp; buffers</h5>
      <ul class="chk">
        ${li('Print labels (lids + tubes) for: thawing tubes, pool tubes, modality-split tubes (' + modalityTubes + ')' + (hasBulk ? ', bulk RNA-seq aliquot tubes' : '') + '. Color-code/flag by pool # and modality arm.')}
        ${li('Prep fresh buffers (see the scaled recipes in the prep section): staining/wash buffer (PBS + 2% BSA)' + (hasSort ? ', FACS buffer (PBS + 10% FBS)' : '') + ', DNase I stock (10&nbsp;mg/mL).')}
        ${li('Re-constitute oligos if needed.')}
        ${li('Confirm cooling blocks are pre-chilled and plenty of ice is available as backup.')}
        ${li('Assign each participant a fixed station/role.')}
        ${hasSort ? li('Prep single-color control beads and run controls on the flow sorter (vortex beads, ~15&nbsp;µL into 50&nbsp;µL FACS buffer, add Abs at ~\u00bd conc; L/D via cells or L/D beads).') : ''}
      </ul></div>

      <div class="recipe-box"><h5>1 day before &mdash; labware &amp; cryovials</h5>
      <ul class="chk">
        ${li('Label and set out all tubes: <strong>' + plan.nSamples + ' + ALLCELLS</strong> 15&nbsp;mL conicals for thawing, <strong>' + plan.nPools + '</strong> pool tubes, <strong>' + plan.arms.length + '</strong> modality-split superpool FACS round-bottom tubes' + (hasBulk ? ', <strong>' + plan.nSamples + ' + ALLCELLS</strong> bulk RNA-seq 1.5&nbsp;mL LoBind tubes' : '') + '.')}
        ${li('Organize sample cryovials into groups (one per thawer); keep at &minus;80&nbsp;&deg;C / LN\u2082 until batch day.')}
        ${li('Confirm the HTO panel is prepped and located; set aside the HTOs to use (' + plan.nPools + ' unique per modality).')}
        ${li('Thaw the FBS needed and leave at 4&nbsp;&deg;C.')}
        ${li('Print pooling and counting worksheets for all personnel.')}
        ${li('Review the batch-day plan; note what needs to come out of &minus;80/&minus;20&nbsp;&deg;C and when.')}
      </ul></div>

      <div class="recipe-box"><h5>Morning of &mdash; setup</h5>
      <ul class="chk">
        ${li('Clean BSC surfaces with 70% EtOH; UV 15&nbsp;min.')}
        ${li('Water bath to <strong>37&nbsp;&deg;C</strong>; centrifuge to <strong>25&nbsp;&deg;C</strong> to start.')}
        ${li('Pre-warm media ingredients at 37&nbsp;&deg;C: RPMI-1640, FBS, DNase I (must warm to activate).')}
        ${li('Verify the label manifest matches the physical cryovials on hand (scan/check sample #s).')}
        ${li('Set up each hood: tube rack per thawing batch, waste containers, pipette tips (20/200/1000&nbsp;µL), serological pipettes (2/5/10/25&nbsp;mL) + pipettor \u2014 one set per thawer.')}
        ${li('Make fresh R10 media + thawing media (R10 + DNase I 0.1&nbsp;mg/mL); aliquot 10&nbsp;mL/tube into ' + plan.nSamples + ' + ALLCELLS 15&nbsp;mL tubes; pre-warm at 37&nbsp;&deg;C.')}
      </ul></div>`;
  }

  function renderProtocols(plan) {
    const stagesById = {};
    (DATA.stages || []).forEach((s) => { stagesById[s.id] = s; });

    // Which stages are in play
    const active = ['ST1', 'ST2'];
    if (plan.arms.includes('unsort5')) active.push('ST3');
    if (plan.arms.includes('asap3')) active.push('ST4');
    if (plan.arms.includes('sort5')) active.push('ST5');
    if (plan.modalities.includes('In vitro stimulation')) active.push('ST13');
    if (plan.includeBulk) active.push('ST14');
    active.push('ST6'); // GEM
    active.push('ST8'); // library
    active.push('ST15'); // sequencing

    // Detailed step-by-step protocols, keyed by stage id.
    const expanded = {
      ST1: thawProtocol(plan),
      ST2: poolProtocol(plan),
      ST3: citeStainProtocol(plan),
      ST4: asapProtocol(plan),
      ST5: sortStainProtocol(plan),
      ST13: stimProtocol(plan),
      ST14: bulkProtocol(plan),
      ST6: gemLoadProtocol(plan)
    };

    const checklistPage = `<article class="protocol-page pp-blue">
        <header class="pp-head"><span class="pp-no">Prep</span><h2>Preparation checklist &mdash; T&minus;3 weeks &rarr; batch day</h2></header>
        <p class="pp-meta"><strong>Source:</strong> Tsang SOP &ldquo;Preparation / Pre-batch checklist&rdquo;</p>
        ${prepChecklists(plan)}
      </article>`;

    const prepPage = `<article class="protocol-page pp-blue">
        <header class="pp-head"><span class="pp-no">Protocol 0</span><h2>Pre-experiment preparation &mdash; media &amp; buffers</h2></header>
        <p class="pp-meta"><strong>When:</strong> 1&ndash;3 days before &middot; <strong>Source:</strong> MADI02 batch protocol + CITE-seq batch protocol</p>
        ${prepProtocol(plan)}
      </article>`;

    const pages = stepCheckboxes(checklistPage + prepPage + active.filter((id, i, a) => a.indexOf(id) === i).map((id, idx) => {
      const st = stagesById[id];
      const title = st ? st.name + ' — ' + (st.description || '') : id;
      const body = expanded[id] || placeholderProtocol(st);
      // Modality colour coding: blue thaw/split, green 5' unsort+stain, purple sort,
      // orange ATAC/ASAP, yellow bulk RNA, pink stim, blue 10x chip loading.
      const STAGE_COLOR = { ST1: 'blue', ST2: 'blue', ST3: 'green', ST5: 'purple', ST4: 'orange', ST14: 'yellow', ST13: 'pink', ST6: 'blue', ST8: 'slate', ST15: 'slate' };
      const color = STAGE_COLOR[id] || 'slate';
      return `<article class="protocol-page pp-${color}">
        <header class="pp-head"><span class="pp-no">Protocol ${idx + 1}</span><h2>${esc(title)}</h2></header>
        ${st ? `<p class="pp-meta"><strong>When:</strong> ${esc(st.timeWindow || 'TBD')} · <strong>Staffing:</strong> ${esc(st.personnelRule || 'TBD')} · <strong>Source:</strong> ${esc(st.sourceDoc || '—')}</p>` : ''}
        ${body}
      </article>`;
    }).join(''));

    $('#protocolsContent').innerHTML = `
      <div class="section-head"><h2>Protocol packet</h2><div><button class="btn ghost" id="dlFullSop">Full SOP (Word)</button> <button class="btn ghost" id="dlWordSop">Simplified protocol (Word)</button> <button class="btn primary" onclick="window.print()">Print packet</button></div></div>
      <p class="muted">Two documents: <strong>Full SOP</strong> is the complete Tsang‑lab multimodal protocol (overview, supplies, prep checklists, buffers, and every bench step). <strong>Simplified protocol</strong> is the lighter packet with only this experiment’s bench sections (buffers, thaw, pool/split, staining per arm, GEM loading), all numbers filled in. “Print packet” → Save as PDF.</p>
      <article class="protocol-page cover pp-slate">
        <header class="pp-head"><span class="pp-no">Overview</span><h2>Experiment workflow</h2></header>
        <div class="flow-holder">${Workflow.renderSampleFlow(plan)}</div>
        ${Workflow.renderWeekFlow(plan, DATA)}
      </article>
      ${pages}`;
    PROTOCOL_PLAN = plan;
    const dlBtn = document.getElementById('dlWordSop');
    if (dlBtn) dlBtn.addEventListener('click', downloadWordSOP);
    { const fb = $('#dlFullSop'); if (fb) fb.addEventListener('click', downloadFullSop); }
  }

  function thawProtocol(plan) {
    const nThaw = Math.max(1, Math.ceil(plan.nSamples / 18));
    const nMedia = plan.nSamples + 1;                        // samples + ALLCELLS
    const samplesPerWorker = Math.ceil(nMedia / nThaw);
    const thawMediaTable = `<div class="recipe-box"><h5>Thawing media &mdash; R10 + DNase I (0.1&nbsp;mg/mL)</h5>
      <table><thead><tr><th>Component</th><th class="num">1&times; (per sample)</th><th class="num">&times; ${nMedia} (samples + ALLCELLS)</th></tr></thead><tbody>
      <tr><td>R10 media</td><td class="num">10&nbsp;mL</td><td class="num">${10 * nMedia}&nbsp;mL</td></tr>
      <tr><td>DNase I (10&nbsp;mg/mL stock)</td><td class="num">100&nbsp;µL (1:100)</td><td class="num">${(100 * nMedia / 1000).toFixed(1)}&nbsp;mL</td></tr>
      <tr><td><strong>Total</strong></td><td class="num">10&nbsp;mL</td><td class="num">${10 * nMedia}&nbsp;mL</td></tr>
      </tbody></table><p class="who">Aliquot 10&nbsp;mL into each pre-labeled 15&nbsp;mL tube; pre-warm at 37&nbsp;&deg;C.</p></div>`;
    const incMediaTable = `<div class="recipe-box"><h5>Incubation media &mdash; R10 + DNase I (50&nbsp;U/mL &approx; 0.025&nbsp;mg/mL), per worker</h5>
      <table><thead><tr><th>Component</th><th class="num">1&times; (per sample)</th><th class="num">Per worker (${samplesPerWorker} samples)</th></tr></thead><tbody>
      <tr><td>R10 media</td><td class="num">2&nbsp;mL</td><td class="num">${2 * samplesPerWorker}&nbsp;mL</td></tr>
      <tr><td>DNase I (10&nbsp;mg/mL stock)</td><td class="num">5&nbsp;µL</td><td class="num">${5 * samplesPerWorker}&nbsp;µL</td></tr>
      <tr><td><strong>Total</strong></td><td class="num">2&nbsp;mL</td><td class="num">${2 * samplesPerWorker}&nbsp;mL</td></tr>
      </tbody></table><p class="who">Make one tube per thawer (${nThaw} thawer${nThaw === 1 ? '' : 's'}). Add 2&nbsp;mL to each sample after the thaw spin.</p></div>`;
    return reagentHeader('ST1', plan, { foot: 'Per-sample amounts from the Pre_GEM_Consumables Thaw column, scaled to the ' + plan.nSamples + ' samples in this plan.' }) + `
      <p><strong>Materials:</strong> ${nMedia}× 15 mL pre-labeled conical tubes (samples + ALLCELLS), ${nMedia}× Thawsome adaptors, counting plates, ${plan.nPools}× FACS tubes.</p>
      ${sopTip('Be gentle — handle cells slowly and get them into warm media as fast as possible; keep them on ice after the post-thaw incubation. Watch temperature: warm media + RT centrifuge initially, then ice + 4&nbsp;&deg;C centrifuge once pooling. Note any irregularities per sample (pressurized cryovials → poor viability; small pellet → low yield; pink pellet → RBC contamination). Remove supernatant carefully on every spin — accurate counts and cell preservation matter through the whole process.')}
      ${thawMediaTable}
      <ol class="chk">
        <li>Warm complete R10 media (37 °C); set centrifuge to room temp. Thaw DNase.</li>
        <li>Prepare thawing media (R10 + DNase 0.1 mg/mL, table above): aliquot 10 mL into each pre-labeled 15 mL tube (${10 * nMedia} mL total; allow 20 min to warm before removing cells from LN₂).</li>
        <li>Centrifuge-thaw: invert cryovial into Thawsome on the 15 mL conical with media. Open frozen vials away from your face. Spin 10 min @ 350g, 25 °C.</li>
        <li>While spinning, prepare the incubation media (R10 + DNase, per-worker table below) — one tube per thawer.</li>
        <li>Pour off supernatant, add 2 mL incubation media, resuspend gently. Count 20 µL with AOPI dye.</li>
        <li>Incubate 10 min @ 37 °C, then move all tubes to ice for the rest of the experiment.</li>
        <li>Export counts → use the pooling volumes (next protocol) to determine µL/sample.</li>
      </ol>
      ${incMediaTable}
      <p class="pp-source">Source: handbook "Cell Thawing/PBMC Preparation" + MADI batch protocol.</p>`;
  }

  function poolProtocol(plan) {
    const poolList = plan.pools.map((p, i) => {
      const hto = plan.htoAssignments[i] ? plan.htoAssignments[i].hto : ('HTO-' + (i + 1));
      return `<tr><td>Pool ${i + 1}</td><td>${hto}</td><td>${p.length}</td><td class="src">${p.map((s) => esc(s.sampleId)).join(', ')}</td></tr>`;
    }).join('');
    return `
      <p>On ice, combine samples into the ${plan.nPools} genetic pools below. Each pool contains no two samples from the same patient or lineage, so SNP demux separates individuals and the pool's hashtag separates timepoints. Add the ALLCELLS control to each pool.</p>
      <table class="cost-table"><thead><tr><th>Pool</th><th>Hashtag</th><th class="num">Samples</th><th>Members</th></tr></thead><tbody>${poolList}</tbody></table>
      <p><strong>Split each pool</strong> into the arms in this experiment (${plan.arms.join(', ')}): take 1.2M cells for each unsort/ASAP arm; the remainder goes to the sort arm. Reserve 100–500k cells/sample for TriZol/stim before pooling.</p>
      <p class="pp-source">Source: handbook "Pool and split" + MADI batch protocol + flowchart.</p>`;
  }

  // ---- Reagent-quantity header for a protocol step --------------------------
  // Reads the per-stage amounts straight from Pre_GEM_Consumables and shows them
  // grouped by scope (per sample / per genetic pool / per HTO staining batch),
  // with per-unit amount and total for the current plan.
  function fmtQty(n) {
    if (n == null) return '';
    if (Number.isInteger(n)) return n.toLocaleString();
    return String(Math.round(n * 1000) / 1000);
  }
  function reagentHeader(stageId, plan, opts) {
    opts = opts || {};
    const pre = (DATA.preGem && DATA.preGem.items) || [];
    const buckets = { sample: [], gpool: [], hpool: [] };
    pre.forEach((it) => {
      const cell = it.perStage[stageId];
      if (!cell || cell.qty == null) return;
      const sec = it.section || '';
      const sk = /sample/i.test(sec) ? 'sample' : (/hto pool/i.test(sec) ? 'hpool' : 'gpool');
      buckets[sk].push({ item: it.item, qty: cell.qty, units: it.units || '' });
    });
    const cols = [
      { k: 'sample', title: 'Per sample', mult: plan.nSamples || 0 },
      { k: 'gpool', title: 'Per genetic pool', mult: plan.nPools || 0 },
      { k: 'hpool', title: 'Per HTO / staining batch', mult: 1 }
    ];
    const parts = cols.filter((c) => buckets[c.k].length).map((c) => {
      const rows = buckets[c.k].map((r) => {
        const tot = r.qty * c.mult;
        return `<tr><td>${esc(r.item)}</td><td class="n">${esc(fmtQty(r.qty))} ${esc(r.units)}</td><td class="n rgt-tot">${esc(fmtQty(tot))} ${esc(r.units)}</td></tr>`;
      }).join('');
      return `<div class="rgt-col"><h5>${esc(c.title)} <span class="muted">(&times;${c.mult})</span></h5>
        <table><tr><td></td><td class="n">each</td><td class="n">total</td></tr>${rows}</table></div>`;
    }).join('');
    if (!parts) return '';
    return `<div class="rgt-head"><h4>Reagents &amp; supplies for this step</h4><div class="rgt-grid">${parts}</div>
      ${opts.foot ? '<p class="muted" style="margin:9px 0 0;font-size:11.5px">' + opts.foot + '</p>' : ''}</div>`;
  }

  // ---- Pre-experiment prep (media + buffers) --------------------------------
  function prepProtocol(plan) {
    const nMedia = plan.nSamples + 1;              // samples + ALLCELLS control
    const r10TotalMl = nMedia * 15;                // 15 mL/sample made (12 used: 10 thaw + 2 incubation; +3 margin)
    const nBottles = Math.max(1, Math.ceil(r10TotalMl / 500));
    // Plan-scaled buffer volumes (match the Reagents & cost engine: staining
    // buffer = 14 mL/pool + 9 mL/super-pool per staining arm; sort adds a 2 mL/pool
    // wash). BSA is 2% w/v = 0.02 g/mL.
    const nSuper = (plan.superPools && plan.superPools.length) || 1;
    const hasUnsort = plan.arms.includes('unsort5');
    const hasAsap = plan.arms.includes('asap3');
    const hasSort = plan.arms.includes('sort5');
    let stainML = 0; const stainParts = [];
    if (hasUnsort) { stainML += 19 * plan.nPools + 9 * nSuper; stainParts.push('unsort ' + (19 * plan.nPools) + ' mL (19 \u00d7 ' + plan.nPools + ' pools) + ' + (9 * nSuper) + ' mL super-pool'); }
    if (hasAsap) { stainML += 19 * plan.nPools + 9 * nSuper; stainParts.push('ASAP ' + (19 * plan.nPools) + ' mL + ' + (9 * nSuper) + ' mL super-pool'); }
    if (hasSort) { stainML += 2 * plan.nPools; stainParts.push('sort wash ' + (2 * plan.nPools) + ' mL (2 \u00d7 ' + plan.nPools + ' pools)'); }
    const stainPrep = stainML ? Math.ceil(stainML * 1.1 / 5) * 5 : 0;   // +10% margin, round up to 5 mL
    const stainBSA = Math.round(stainPrep * 0.02 * 100) / 100;    // 2% w/v of the prep volume
    const stainBox = stainML
      ? `<div class="recipe-box"><h5>CITE-seq staining / wash buffer (1&times; PBS + 2% BSA) &mdash; prepare ~${stainPrep}&nbsp;mL</h5>
        <table><tr><th>Component</th><th>Amount</th></tr>
        <tr><td>BSA (from powder)</td><td class="num">${stainBSA}&nbsp;g (2% w/v)</td></tr>
        <tr><td>1&times; PBS</td><td class="num">to ${stainPrep}&nbsp;mL, then 0.22&nbsp;µm filter</td></tr></table>
        <p class="who">${stainML}&nbsp;mL needed for this plan (${stainParts.join('; ')}); prep with +10% margin, rounded up to ${stainPrep}&nbsp;mL.</p></div>`
      : `<div class="recipe-box"><h5>CITE-seq staining / wash buffer (1&times; PBS + 2% BSA)</h5>
        <table><tr><th>Component</th><th>Amount</th></tr>
        <tr><td>BSA (from powder)</td><td class="num">10&nbsp;g / 500&nbsp;mL PBS (2% w/v)</td></tr>
        <tr><td>1&times; PBS</td><td class="num">to 500&nbsp;mL, then 0.22&nbsp;µm filter</td></tr></table></div>`;

    // FACS sort buffer (1x PBS + 10% FBS, ~70 mL/pool) — only when sorting.
    const facsBox = hasSort ? (function () {
      const ml = 70 * plan.nPools, prep = Math.ceil(ml * 1.1 / 10) * 10, fbs = Math.round(prep * 0.10), pbs = prep - fbs;
      return `<div class="recipe-box"><h5>FACS sort buffer (1&times; PBS + 10% FBS) &mdash; prepare ~${prep}&nbsp;mL</h5>
        <table><tr><th>Component</th><th>Amount</th></tr>
        <tr><td>1&times; PBS</td><td class="num">${pbs}&nbsp;mL</td></tr>
        <tr><td>FBS</td><td class="num">${fbs}&nbsp;mL (10%)</td></tr></table>
        <p class="who">${ml}&nbsp;mL needed (70&nbsp;mL/pool &times; ${plan.nPools} pools); prep with +10% margin, rounded up to ${prep}&nbsp;mL.</p></div>`;
    })() : '';

    // DNase: always dissolve the full 100 mg vial; note how much this plan uses
    // so the remainder can be frozen. ~1.4 mg/sample (thaw + incubation media).
    const dnaseMg = Math.round(1.05 * nMedia);   // thaw (1.0) + incubation (0.05) mg/sample, incl. ALLCELLS
    const dnaseLeft = Math.max(0, 100 - dnaseMg);
    const dnaseBox = `<div class="recipe-box"><h5>DNase I (from 100&nbsp;mg vial)</h5>
        <table><tr><th>Use</th><th>Prep</th></tr>
        <tr><td>Thaw media (0.1&nbsp;mg/mL)</td><td>10&nbsp;mg/mL stock into warm R10</td></tr>
        <tr><td>Incubation media (0.025&nbsp;mg/mL)</td><td>125&nbsp;µL 10&nbsp;mg/mL stock per 50&nbsp;mL R10</td></tr></table>
        <p class="who">Dissolve the whole 100&nbsp;mg vial (no weighing). This experiment (${nMedia} samples incl. ALLCELLS) uses ~${dnaseMg}&nbsp;mg &mdash; aliquot and freeze the remaining ~${dnaseLeft}&nbsp;mg of 10&nbsp;mg/mL stock at &minus;20&nbsp;&deg;C for later batches.</p></div>`;

    // OMNI lysis + wash are prepared once on the bulk ASAP superpool (resuspend the
    // pellet in 100 µL lysis, add 1 mL wash), BEFORE the nuclei are counted and split
    // across GEM lanes at loading. So these buffers scale by the number of ASAP
    // super-pools, NOT by the ASAP GEM-lane count.
    const nAsapSuper = hasAsap ? nSuper : 0;
    const asapNote = hasAsap ? `<p class="who">Prepare OMNI lysis + wash for ${nAsapSuper} ASAP super-pool${nAsapSuper === 1 ? '' : 's'} (100&nbsp;µL lysis + 1&nbsp;mL wash each, done on the bulk super-pool before splitting across GEM lanes at loading): need ~${nAsapSuper * 100}&nbsp;µL lysis and ~${nAsapSuper}&nbsp;mL wash. The 2&nbsp;mL recipes below make one full batch of each (enough for a super-pool with margin).</p>` : '';
    return `
      <p>Prepare media, buffers and stocks 1&ndash;3 days ahead. Filter-sterilize buffers and store at 4&nbsp;&deg;C. Make DNase stock fresh from powder and store aliquots at &minus;20&nbsp;&deg;C.</p>
      <div class="recipe-box"><h5>R10 media (thaw + wash) &mdash; make ${nBottles} &times; 500&nbsp;mL bottle${nBottles === 1 ? '' : 's'} (${r10TotalMl}&nbsp;mL for ${nMedia} samples incl. ALLCELLS @ 15&nbsp;mL each)</h5>
        <table><tr><th>Component</th><th>Per 500&nbsp;mL bottle</th></tr>
        <tr><td>RPMI 1640 (phenol-free if stim on pregnancy samples)</td><td class="num">440&nbsp;mL</td></tr>
        <tr><td>FBS</td><td class="num">50&nbsp;mL</td></tr>
        <tr><td>1&nbsp;M HEPES</td><td class="num">5&nbsp;mL</td></tr>
        <tr><td>100&times; pen-strep</td><td class="num">5&nbsp;mL</td></tr></table></div>
      ${stainBox}
      ${facsBox}
      ${dnaseBox}
      <p><strong>ASAP-seq buffers</strong> (make fresh, keep on ice; incubate digitonin at 65&nbsp;&deg;C 10&nbsp;min before use):</p>
      ${asapNote}
      <div class="recipe-box"><h5>OMNI lysis buffer &mdash; per 2&nbsp;mL (use 100&nbsp;µL/rxn)</h5>
        <table><tr><th>Component (stock)</th><th>Final</th><th>Volume</th></tr>
        <tr><td>1&nbsp;M Tris-HCl pH 7.5</td><td>10&nbsp;mM</td><td class="num">20&nbsp;µL</td></tr>
        <tr><td>5&nbsp;M NaCl</td><td>10&nbsp;mM</td><td class="num">4&nbsp;µL</td></tr>
        <tr><td>1&nbsp;M MgCl₂</td><td>3&nbsp;mM</td><td class="num">6&nbsp;µL</td></tr>
        <tr><td>10% NP-40 (IGEPAL)</td><td>0.1%</td><td class="num">20&nbsp;µL</td></tr>
        <tr><td>5% digitonin</td><td>0.01%</td><td class="num">4&nbsp;µL</td></tr>
        <tr><td>10% Tween-20</td><td>0.1%</td><td class="num">20&nbsp;µL</td></tr>
        <tr><td>10% BSA</td><td>1%</td><td class="num">200&nbsp;µL</td></tr>
        <tr><td>Nuclease-free H₂O</td><td>&mdash;</td><td class="num">1726&nbsp;µL</td></tr></table></div>
      <div class="recipe-box"><h5>Wash buffer &mdash; per 2&nbsp;mL (use 1&nbsp;mL/rxn)</h5>
        <table><tr><th>Component</th><th>Final</th><th>Volume</th></tr>
        <tr><td>1&nbsp;M Tris-HCl pH 7.5</td><td>10&nbsp;mM</td><td class="num">20&nbsp;µL</td></tr>
        <tr><td>5&nbsp;M NaCl</td><td>10&nbsp;mM</td><td class="num">4&nbsp;µL</td></tr>
        <tr><td>1&nbsp;M MgCl₂</td><td>3&nbsp;mM</td><td class="num">6&nbsp;µL</td></tr>
        <tr><td>10% BSA</td><td>1%</td><td class="num">200&nbsp;µL</td></tr>
        <tr><td>Nuclease-free H₂O</td><td>&mdash;</td><td class="num">1770&nbsp;µL</td></tr></table></div>
      <ul>
        <li>Locate Fc block, HTO hashtag Abs (TotalSeq-C for CITE/sort, TotalSeq-A for ASAP), the 5&prime; lyo panels (TotalSeq-C 399905 &amp; TotalSeq-A 399907 &mdash; 3 vials of each per batch), and the sort antibody panel.</li>
        <li>Reserve labware: Thawsome adaptors, FACS tubes + filters, Flowmi strainers, 15/50&nbsp;mL conicals, RNA-free 1.5&nbsp;mL tubes for TriZol, pipette tips.</li>
        <li>Book the sorter with the Flow Core and confirm 10x kits + thermal-cycler programs are ready.</li>
      </ul>
      <p class="pp-source">Source: MADI02 batch1 protocol + CITE-seq batch2 protocol (buffer recipes, ASAP CHI protocol).</p>`;
  }

  // ---- CITE-seq (unsort 5') staining ----------------------------------------
  function citeStainProtocol(plan) {
    return reagentHeader('ST3', plan, { foot: 'Amounts are drawn straight from the Pre_GEM_Consumables sheet\u2019s CITE-seq column. Each genetic pool gets its own TotalSeq-C hashtag (2&nbsp;µL); the 3-vial lyo panel is used once for the combined batch.' }) + `
      ${sopTip('Completely remove DNase-containing media before staining — residual DNase degrades the DNA-conjugated antibodies. But avoid too many washes, which hurt viability and lose cells. Stain at 4&nbsp;&deg;C on ice; keep cells and reagents cold unless noted.')}
      <p>Staining the six per-pool unsort tubes (unsort5p1&hellip;${plan.nPools}), then combining and staining the surface-protein panel. Keep everything cold; minimise washes to protect viability.</p>
      <ol class="chk">
        <li><strong>Wash off media.</strong> Add 2&nbsp;mL CITE staining buffer (1&times; PBS + 2% BSA) to each unsort tube, spin 400g 5&nbsp;min 4&nbsp;&deg;C, pour off leaving ~40&nbsp;µL. Repeat once. (Media DNase degrades the DNA-conjugated antibodies, so it must be removed.)</li>
        <li><strong>HTO hashtag stain.</strong> To each unsort5p tube add <strong>10&nbsp;µL Fc block</strong> + <strong>2&nbsp;µL of a unique TotalSeq-C HTO</strong> (pool 1 &rarr; HTO-1, pool 2 &rarr; HTO-2, &hellip;). Keep total volume &lt;100&nbsp;µL. Spin briefly to collect.</li>
        <li>Incubate 30&nbsp;min on ice, covered. <em>Meanwhile reconstitute the TotalSeq-C lyo panel (see box below).</em></li>
        <li><strong>Wash 3&times;</strong> with CITE staining buffer, then resuspend each tube in 3&nbsp;mL. Count all ${plan.nPools} tubes.</li>
        <li><strong>Combine</strong> all ${plan.nPools} unsort tubes into one tube labelled &ldquo;unsort5p,&rdquo; pooling by the lowest-count tube. Transfer <strong>1.5M cells</strong> to a new tube (&ldquo;unsort5p-stain&rdquo;).</li>
        <li>Spin, leave ~25&ndash;30&nbsp;µL, then add buffer to <strong>exactly 75&nbsp;µL</strong> (equal volume to the 75&nbsp;µL panel added next).</li>
        <li><strong>Surface panel.</strong> Add 25&nbsp;µL &times; 3 = <strong>75&nbsp;µL TotalSeq-C lyo panel</strong> (150&nbsp;µL total). Stain 30&nbsp;min on ice.</li>
        <li>Wash 3&times; (staining buffer &times;2, then PBS &times;1). Resuspend in ~700&ndash;800&nbsp;µL 1&times; PBS, filter through a Flowmi strainer.</li>
        <li>Final count &rarr; superload the 10x chip (see the GEM loading protocol; ~1.1&ndash;1.2M cells at load).</li>
      </ol>
      ${lyoBox('TotalSeq-C', 'CITE-seq (399905)')}
      ${recordCounts('unsort pool cell counts', 'Unsort', plan.nPools)}
      <p class="pp-source">Source: CITE-seq batch2 protocol &ldquo;Unsort 5&prime; panel staining&rdquo; + MADI02 batch1.</p>`;
  }

  function sopTip(html) {
    return '<div class="sop-tip"><strong>\u2757 Important tips:</strong> ' + html + '</div>';
  }

  // Blank recording tables (worksheet mode) — filled in at the bench.
  function recordCounts(label, prefix, n) {
    const cols = Array.from({ length: n }, (_, i) => '<th>' + prefix + (i + 1) + '</th>').join('');
    const blanks = (last) => Array.from({ length: n }, () => '<td>&nbsp;</td>').join('') + (last || '<td>&nbsp;</td>');
    return `<div class="recipe-box"><h5>Record: ${esc(label)}</h5>
      <table><thead><tr><th></th>${cols}<th>SUPERPOOL</th></tr></thead><tbody>
      <tr><td>Cell conc (cells/mL)</td>${blanks()}</tr>
      <tr><td>Vol (mL)</td>${blanks()}</tr>
      <tr><td>Total cells</td>${blanks()}</tr>
      <tr><td>Vol pooled</td>${blanks('<td>Vol for 1.5M =</td>')}</tr>
      </tbody></table></div>`;
  }
  function recordSortYield() {
    const row = (p) => '<tr><td>' + p + '</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>';
    return `<div class="recipe-box"><h5>Record: sort yield</h5>
      <table><thead><tr><th>Population</th><th>Sort yield</th><th>Viability</th><th>Viable count (cells/mL)</th><th>Total volume</th><th>Cell #</th><th>Vol for loading</th></tr></thead>
      <tbody>${['HSC', 'pDC', 'cDC', 'Treg'].map(row).join('')}</tbody></table></div>`;
  }
  function recordChipLoad(plan) {
    const rows = [];
    if (plan.arms.includes('unsort5')) rows.push("Unsort 5' CITEseq superpool");
    if (plan.arms.includes('sort5')) ['Sort HSC+pDC', 'Sort cDC', 'Sort Treg'].forEach((r) => rows.push(r));
    if (plan.arms.includes('asap3')) rows.push('ASAP superpool');
    if (plan.modalities.includes('In vitro stimulation')) rows.push('Stim superpool');
    const tr = (r) => '<tr><td>' + r + '</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>';
    return `<div class="recipe-box"><h5>Record: final counts &amp; chip-loading plan</h5>
      <table><thead><tr><th>Modality</th><th># lanes</th><th>Cells·nuclei / lane</th><th>Conc. (cells/mL)</th><th>Vol / lane</th><th>Total vol</th></tr></thead>
      <tbody>${rows.map(tr).join('')}</tbody></table></div>`;
  }

  function lyoBox(type, label) {
    return `<div class="recipe-box"><h5>Lyo panel reconstitution &mdash; ${esc(type)} (${esc(label)}), 3 vials &rarr; stain 1.5M cells</h5>
      <ol style="margin:0;padding-left:18px">
        <li>Bring 3 lyo vials to room temp ≥5&nbsp;min; spin 10,000&times;g 30&nbsp;s.</li>
        <li>Resuspend each vial in 27.5&nbsp;µL staining buffer, cap, vortex 10&nbsp;s; incubate RT 5&nbsp;min; vortex + spin 10,000&times;g 30&nbsp;s.</li>
        <li>Combine all 3 into one low-bind tube; spin 14,000&times;g 10&nbsp;min 4&nbsp;&deg;C.</li>
        <li>Take 25&nbsp;µL &times; 3 = 75&nbsp;µL as the panel (added to 75&nbsp;µL cells = 150&nbsp;µL stain).</li>
      </ol></div>`;
  }

  // ---- ASAP-seq -------------------------------------------------------------
  function asapProtocol(plan) {
    return reagentHeader('ST4', plan, { foot: 'Amounts come from the Pre_GEM_Consumables ASAP-seq column. HTO stain (2&nbsp;µL TotalSeq-A per pool) and the 3-vial TotalSeq-A lyo panel mirror CITE-seq; the fixation/lysis buffer components are per staining batch.' }) + `
      ${sopTip('Same as unsort: fully remove DNase media (interferes with the DNA antibodies) while minimizing washes. Keep cold during staining. Warm digitonin to 65&nbsp;&deg;C before making lysis buffer; make OMNI lysis/wash buffers fresh and keep on ice.')}
      <p>ASAP-seq hashes and surface-stains like CITE-seq, then fixes, lightly lyses to nuclei, and transposes. Based on the CHI ASAP-seq protocol.</p>
      <ol class="chk">
        <li><strong>HTO hashtag stain.</strong> To each asap3p tube add <strong>10&nbsp;µL Fc block</strong> + <strong>2&nbsp;µL of a unique TotalSeq-A HTO</strong> (use TotalSeq-<em>A</em>, not C). Incubate 30&nbsp;min on ice with the unsort tubes.</li>
        <li>Wash 3&times; with staining buffer; resuspend in 3&nbsp;mL; count. <strong>Combine</strong> the ${plan.nPools} tubes into &ldquo;asap3p&rdquo; and move <strong>1.5&ndash;2M cells</strong> to &ldquo;asap3p-stain.&rdquo;</li>
        <li>Spin, bring to 75&nbsp;µL, add <strong>75&nbsp;µL TotalSeq-A lyo panel</strong> (150&nbsp;µL total), stain 30&nbsp;min on ice. Wash 3&times;; resuspend in <strong>450&nbsp;µL</strong> 1&times; PBS in a 2&nbsp;mL tube.</li>
        <li><strong>Fixation.</strong> Add <strong>30&nbsp;µL 16% formaldehyde</strong> (1% final), 10&nbsp;min RT, swirling occasionally. <em>Meanwhile: warm digitonin at 65&nbsp;&deg;C, thaw ATAC kit reagents, make OMNI lysis + wash + 1&times; nuclei buffer (see prep).</em></li>
        <li><strong>Quench</strong> with <strong>32&nbsp;µL 2&nbsp;M glycine</strong> (0.125&nbsp;M final). Wash 2&times; with 1&nbsp;mL ice-cold PBS (spin 400g 5&nbsp;min 4&nbsp;&deg;C).</li>
        <li><strong>Lyse to nuclei.</strong> Resuspend in <strong>100&nbsp;µL chilled OMNI lysis buffer</strong>, mix, incubate on ice 3&nbsp;min (primary cells). Add 1&nbsp;mL chilled wash buffer, spin 500g 5&nbsp;min 4&nbsp;&deg;C.</li>
        <li>Resuspend in <strong>100&nbsp;µL 1&times; Nuclei Buffer</strong> (10x). Filter (40&nbsp;µm Flowmi), count, adjust to 10x ATAC loading density.</li>
        <li><strong>Transposition &amp; GEM (10x ATAC).</strong> During barcoding, spike in <strong>0.5&nbsp;µL/rxn 1&nbsp;µM bridge oligo (BOA)</strong>; add a 40&nbsp;&deg;C 5&nbsp;min anneal step before the standard GEM program (helps tag capture). Store GEMs at 15&nbsp;&deg;C ≤18&nbsp;h or &minus;20&nbsp;&deg;C ≤1&nbsp;week.</li>
        <li><strong>Tag library PCR</strong> (one HTO, one ADT): 50&nbsp;µL 2&times; KAPA HiFi + 2.5&nbsp;µL 3&prime;-ASAP-P5 + 2.5&nbsp;µL RPxx/D7xx index + input, water to 100&nbsp;µL; 14&ndash;16 cycles; 1.6&times; AMPure XP, elute 30&nbsp;µL (~190&nbsp;bp product).</li>
      </ol>
      ${recordCounts('ASAP pool cell counts', 'ASAP', plan.nPools)}
      <p class="pp-source">Source: CHI ASAP-seq protocol (2022 + Yona&rsquo;s notes) via CITE-seq batch2; MADI02 batch1.</p>`;
  }

  // ---- Sort staining --------------------------------------------------------
  function sortStainProtocol(plan) {
    return reagentHeader('ST5', plan, { foot: 'From the Pre_GEM_Consumables Sort column. Each sort pool gets the fluorophore antibody cocktail (≈61.5&nbsp;µL) + 5&nbsp;µL of its TotalSeq-C HTO to a 200&nbsp;µL stain.' }) + `
      ${sopTip('Remove DNase media completely but avoid over-washing (viability/loss). Once Live/Dead dye is added, turn the hood lights off and keep tubes covered for the rest of staining — the fluorochromes are light-sensitive.')}
      <p>Live/dead + surface-marker staining of the six sort pools (sort5p1&hellip;${plan.nPools}) for FACS into HSC, pDC, cDC and Treg. Work on ice with the hood lights off once L/D dye is added.</p>
      <ol class="chk">
        <li><strong>Pre-wash.</strong> Top up each remaining pool tube with 1&times; PBS (to ~40&nbsp;mL), spin 400g 5&nbsp;min 4&nbsp;&deg;C, pour off, wash once more with PBS. (Removes proteins that interfere with the L/D stain.)</li>
        <li><strong>Live/Dead.</strong> Resuspend each tube in <strong>2&nbsp;mL Zombie Red 1:1000</strong> in PBS (0.5&nbsp;µL dye/tube-equivalent; dilute 1.5&nbsp;µL stock into 1500&nbsp;µL PBS for the batch). Incubate 20&nbsp;min on ice, dark.</li>
        <li>Add 2&nbsp;mL FACS buffer, spin, then resuspend in ~123.5&nbsp;µL FACS buffer. Add <strong>10&nbsp;µL Fc block</strong>, mix, incubate 5&nbsp;min on ice.</li>
        <li><strong>Surface stain.</strong> To each pool add <strong>61.5&nbsp;µL sort Ab cocktail</strong> + <strong>5&nbsp;µL of the pool&rsquo;s TotalSeq-C HTO</strong> &rarr; 200&nbsp;µL total. Incubate 20&nbsp;min on ice, dark.</li>
        <li>Wash: add 2&nbsp;mL FACS buffer, spin (400g 5&nbsp;min 4&nbsp;&deg;C); second wash with <strong>15&nbsp;mL</strong> FACS buffer, spin again (the SOP uses a larger second wash). Resuspend to ~10M cells/mL (~1&nbsp;mL); count.</li>
        <li>Pool the ${plan.nPools} hashtagged sort pools into ~2 FACS tubes; filter through the cap filter. Prepare an unstained control (ALLCELLS leukopak in 500&nbsp;µL FACS buffer, filtered).</li>
        <li><strong>Sort</strong> (70&nbsp;µm nozzle, into 50% FBS) into HSC, pDC, cDC, Treg collection tubes.</li>
        <li><strong>Post-sort:</strong> spin (save supernatant), resuspend; combine pDC+HSC into one lane; Treg and cDC can take their own lanes. Concentrate to ~77.4&nbsp;µL/lane and proceed to loading.</li>
      </ol>
      <div class="recipe-box"><h5>5&prime; sort antibody panel (per pool; &times;${plan.nPools} + controls)</h5>
        ${(function () { const rowsP = (SORT_PANEL || []).filter((r) => (r.channel || r.marker || r.ul !== '')); return rowsP.length ? (function () {
          const over = plan.nPools + 1; let tot = 0;
          const body = rowsP.map((r) => { const per = (r.ul === '' ? null : Number(r.ul) || 0); if (per != null) tot += per; return '<tr><td>' + esc(r.channel) + '</td><td>' + esc(r.marker) + '</td><td class="num">' + (per == null ? '&mdash;' : per) + '</td><td class="num">' + (per == null ? '&mdash;' : Math.round(per * over * 100) / 100) + '</td></tr>'; }).join('');
          return '<table><tr><th>Channel</th><th>Marker</th><th>µL / pool</th><th>Total for ' + plan.nPools + ' pools (+1 overage)</th></tr>' + body
            + '<tr><td colspan="2"><strong>Total antibody / pool</strong></td><td class="num"><strong>' + (Math.round(tot * 100) / 100) + '</strong></td><td class="num"><strong>' + (Math.round(tot * over * 100) / 100) + '</strong></td></tr></table>';
        })() : (
        '<table><tr><th>Channel</th><th>Marker</th><th>µL / pool</th></tr>'
        + '<tr><td>staining buffer</td><td>&mdash;</td><td class="num">10</td></tr>'
        + '<tr><td>BV785</td><td>CD19</td><td class="num">5</td></tr><tr><td>BV711</td><td>CD56</td><td class="num">5</td></tr>'
        + '<tr><td>BV650</td><td>CD127</td><td class="num">5</td></tr><tr><td>BV605</td><td>CD4</td><td class="num">4</td></tr>'
        + '<tr><td>BV510</td><td>CD123</td><td class="num">5</td></tr><tr><td>AF488</td><td>CD3</td><td class="num">4</td></tr>'
        + '<tr><td>PE-Cy5</td><td>CD25</td><td class="num">5</td></tr><tr><td>PE</td><td>CD11c</td><td class="num">3.5</td></tr>'
        + '<tr><td>APC-Cy7</td><td>CD14</td><td class="num">5</td></tr><tr><td>AF700</td><td>CD45</td><td class="num">5</td></tr>'
        + '<tr><td>AF647</td><td>CD34</td><td class="num">5</td></tr>'
        + '<tr><td>PE-TexasRed</td><td>L/D (Zombie Red, 1:1000)</td><td class="num">&mdash;</td></tr>'
        + '<tr><td colspan="2"><strong>Total antibody / pool</strong></td><td class="num"><strong>61.5</strong></td></tr></table>'
        + '<p class="pp-source" style="margin-top:4px">Tip: paste your actual panel on Plan &rarr; Sort populations to auto-fill this table with a total-for-pools column.</p>'); })()}</div>
      ${recordCounts('sort pool cell counts', 'Sort', plan.nPools)}
      ${recordSortYield()}
      <p class="pp-source">Source: MADI02 batch1 &amp; CITE-seq batch2 sort panels.</p>`;
  }

  // ---- Bulk RNA / TriZol ----------------------------------------------------
  function bulkProtocol(plan) {
    return reagentHeader('ST14', plan, { foot: 'Per-sample TriZol reserve set aside before pooling (100&ndash;500K cells/sample), needed for SNP demultiplexing of the pooled donors.' }) + `
      ${sopTip('Keep samples on ice. TriZol is hazardous — handle only in the fume hood, double-glove, keep TriZol waste (liquid + tips) separate and labeled, and cap tubes as soon as possible. Shock the cells: transfer to &minus;80&nbsp;&deg;C as soon as possible after the brief TriZol incubation (a dry-ice box next to the hood helps).')}
      <p>Reserve 100&ndash;500K cells per sample (before pooling) for bulk RNA-seq. Work under RNA-free conditions; RNA-Away gloves; TriZol in the hood only, kept cold and dark.</p>
      <ol class="chk">
        <li>Keep reserved cell aliquots on ice (up to 1&nbsp;mL / up to ~1M cells) in RNA-free 1.5&nbsp;mL tubes.</li>
        <li>Spin 4&nbsp;&deg;C, 400&times;g, 5&nbsp;min; gently remove supernatant (leave a thin layer to avoid disturbing the pellet).</li>
        <li>Add <strong>600&nbsp;µL TriZol</strong> per sample, resuspend thoroughly. Vortex 10&nbsp;s, hold RT 5&nbsp;min.</li>
        <li>Transfer to &minus;80&nbsp;&deg;C (no need to halt the reaction). Process to RNA later.</li>
      </ol>
      <p class="pp-source">Source: CITE-seq batch2 &ldquo;TriZol RNA isolation&rdquo; + MADI02 batch1 (bulk reserve).</p>`;
  }

  // ---- In-vitro stimulation -------------------------------------------------
  function stimProtocol(plan) {
    return reagentHeader('ST13', plan, { foot: 'Per-sample stim reserve set aside at thaw; plate setup and treatments (LPS / IFN-β / IL-15) per the separate stim protocol.' }) + `
      <p>Stim uses cells reserved per sample at thaw. Confirm the plate map and treatment doses with the stim lead before plating; exact volumes depend on cell counts.</p>
      <ol class="chk">
        <li>Set the mini-centrifuge to 4&nbsp;&deg;C. Label one 1.5&nbsp;mL tube per sample.</li>
        <li>Transfer the reserved cells (target ~3.2M cells/sample per the batch sheet) into each tube; top up with RPMI to wash; spin 400g 4&nbsp;&deg;C 5&ndash;10&nbsp;min.</li>
        <li>Remove supernatant, resuspend in <strong>880&nbsp;µL RPMI</strong>.</li>
        <li>Plate <strong>100&nbsp;µL/well</strong> per the plate map (U-bottom); reserve the remainder as directed. Incubate 37&nbsp;&deg;C until treatments (LPS, IFN-β, IL-15) are added.</li>
      </ol>
      <p class="pp-source">Source: MADI02 batch1 &amp; CITE-seq batch2 (stim plating); full stim protocol is separate.</p>`;
  }

  // ---- 10x GEM loading ------------------------------------------------------
  function gemLoadProtocol(plan) {
    return `
      <p>Super-load the 10x Chromium chip once cells are counted and filtered. Follow the relevant 10x user guide for GEM generation &amp; barcoding.</p>
      <ol class="chk">
        <li>At least 30&nbsp;min before loading, thaw the master-mix reagents to RT; take the RT enzyme out only right before use. (GEM-X 5&prime; v3: thaw RT primer &mdash; stored at &minus;80&nbsp;&deg;C with the beads &mdash; RT reagent mix, and additive A.)</li>
        <li><strong>Load target:</strong> GEM-X 5&prime; v3 &mdash; 85,000 cells/lane; dilute to 85,000&nbsp;/&nbsp;77.4&nbsp;µL &asymp; 1.1&times;10⁶ cells/mL in 1&times; PBS; load 77.4&nbsp;µL/lane. (~650&nbsp;µL covers 8 lanes.)</li>
        <li>Filter through a Flowmi strainer immediately before loading.</li>
        <li>For sorted fractions, combine low-yield populations onto shared lanes (e.g. pDC+HSC on one lane; Treg and cDC on their own).</li>
        <li>After GEM generation, proceed to the RT step and library construction in the 10x protocol (GEX / V(D)J / ADT; ATAC path for ASAP).</li>
      </ol>
      ${recordChipLoad(plan)}
      <p class="pp-source">Source: 10x Chromium GEM-X Single Cell 5&prime; v3 user guide (CG000733) + MADI02 batch1 loading notes.</p>`;
  }

  function placeholderProtocol(st) {
    return `<div class="placeholder-card">
      <p><strong>Detailed steps not yet in the tool.</strong> ${st ? 'This module (' + esc(st.name) + ') references ' + esc(st.sourceDoc || 'an external protocol') + '.' : ''}
      Add the step-by-step here by expanding the handbook / linking the source protocol document.</p>
      ${st && st.notes ? '<p class="muted">Note from schema: ' + esc(st.notes) + '</p>' : ''}
    </div>`;
  }

  // ==========================================================================
  //  Experiments, projects & inventory
  // ==========================================================================
  let CURRENT_EXP_ID = null;
  let CURRENT_PROJECT = null;
  let SELECTED_PROJECT = '__all__';
  let EXPANDED_PROJECTS = {};
  let EXPANDED_EXPERIMENTS = {};
  let CREATE_EXP_FOR = null;
  // Project-manager workspace state: which project is open, and which task tab.
  let PM_VIEW = 'board';        // 'board' (all projects) | 'project' (one project)
  let PM_ACTIVE = null;         // active project name (or '(unfiled)')
  let PM_TAB = 'overview';      // overview | samples | batching | experiments | files
  let PM_SEARCH = '';           // rail search text
  function pmOpen(pname, tab) { PM_ACTIVE = pname; PM_VIEW = 'project'; PM_TAB = tab || 'overview'; renderManage(); }

  function renderAllTabs(res) {
    LASTPLAN = res;
    renderWorkflow(res.plan);
    renderReagents(res.plan, res.cost);
    renderProtocols(res.plan);
    if (window.Scheduling) Scheduling.render($('#schedulingContent'));
  }

  // ---- capture / restore the full builder state -----------------------------
  function serializeState() {
    const optValues = {};
    $$('#optsGrid input[id^="opt_"]').forEach((el) => { optValues[el.id] = el.value; });
    let poolOverride = null;
    if (POOL_OVERRIDE) {
      poolOverride = { hasFullHTO: POOL_OVERRIDE.hasFullHTO, bySampleId: Array.from(POOL_OVERRIDE.bySampleId.entries()) };
    }
    return {
      sel: JSON.parse(JSON.stringify(SEL)),
      gridRows: GRID_ROWS.map((r) => r.slice()),
      customCols: CUSTOM_COLS.slice(),
      confounderIdx: Array.from(CONFOUNDER_CHECKED_IDX),
      poolOverride, optValues,
      sortSel: sortSelList(), customSortPops: CUSTOM_SORT_POPS.slice(), sortPanel: SORT_PANEL.slice(), sampleNoOverride: Object.assign({}, SAMPLE_NO_OVERRIDE),
      laneOverride: LANE_OVERRIDE ? { unsort: LANE_OVERRIDE.unsort, asap: LANE_OVERRIDE.asap, sort: LANE_OVERRIDE.sort } : null,
      inputMode: PLAN_INPUT,
      planningCounts: (function () { const v = {}; document.querySelectorAll('#planningCounts input').forEach((el) => { v[el.id] = el.value; }); return v; })()
    };
  }

  // Which experiment's plan state is currently loaded into the Plan-experiment UI.
  // Lets us restore the grid/selection when the tab is entered for an experiment
  // that isn't the one currently shown, without clobbering unsaved edits.
  let PLAN_STATE_EXP = null;
  function ensurePlanStateLoaded() {
    if (!CURRENT_EXP_ID || PLAN_STATE_EXP === CURRENT_EXP_ID) return;
    const rec = Store.getExperiment(CURRENT_EXP_ID);
    if (rec && rec.state) {
      restoreState(rec.state); PLAN_STATE_EXP = CURRENT_EXP_ID;
      try { const res = computeCurrent(); if (!res.error) renderAllTabs(res); } catch (e) { /* preview best-effort */ }
    }
  }
  function restoreState(state) {
    if (!state) return;
    SEL = state.sel ? JSON.parse(JSON.stringify(state.sel)) : freshSelection();
    GRID_ROWS = (state.gridRows || []).map((r) => r.slice());
    CUSTOM_COLS = (state.customCols || []).slice();
    CONFOUNDER_CHECKED_IDX = new Set(state.confounderIdx || []);
    POOL_OVERRIDE = (state.poolOverride && state.poolOverride.bySampleId)
      ? { hasFullHTO: state.poolOverride.hasFullHTO, bySampleId: new Map(state.poolOverride.bySampleId) } : null;
    if (state.optValues) Object.keys(state.optValues).forEach((id) => { const el = document.getElementById(id); if (el) el.value = state.optValues[id]; });
    if (state.planningCounts) Object.keys(state.planningCounts).forEach((id) => { const el = document.getElementById(id); if (el) el.value = state.planningCounts[id]; });
    CUSTOM_SORT_POPS = (state.customSortPops || []).slice();
    SORT_PANEL = (state.sortPanel || []).slice();
    SAMPLE_NO_OVERRIDE = Object.assign({}, state.sampleNoOverride || {});
    LANE_OVERRIDE = state.laneOverride ? { unsort: state.laneOverride.unsort, asap: state.laneOverride.asap, sort: state.laneOverride.sort } : null;
    if (state.sortSel && window.Pooling) { SORT_SEL = new Set(state.sortSel); renderSortToggles(); }
    const box = $('#useMadiDefault'); if (box) box.checked = false;
    renderPopulationBuilder();
    onSelectionChange();
    renderGrid();
    resetPoolingPreview();
    setInputMode(state.inputMode || 'grid');
    updateNav();
  }

  // ---- pooling / snapshot builders (shared with exports) --------------------
  function poolingAOA(plan, customCols) {
    const htoByPool = {}; (plan.htoAssignments || []).forEach((a) => { htoByPool[a.pool] = a.hto; });
    const superByPool = {}; (plan.superPools || []).forEach((grp, spi) => grp.forEach((p) => { superByPool[p] = spi; }));
    const header = ['Sample ID', 'Patient ID', 'Lineage'].concat(customCols, ['Cells available', 'Genetic Pool', 'HTO', 'Loading Super-Pool']);
    const rows = [header];
    (plan.pools || []).forEach((pool, i) => pool.forEach((s) => {
      rows.push(['' + s.sampleId, '' + s.patientId, s.lineage || ''].concat(
        customCols.map((c) => (s.confounders && s.confounders[c]) || ''),
        [s.cellsAvailable != null ? s.cellsAvailable : '', i + 1, htoByPool[i] || '', superByPool[i] != null ? (superByPool[i] + 1) : '']
      ));
    }));
    return { header, rows };
  }

  function buildSnapshot(res) {
    const plan = res.plan, cost = res.cost;
    const scen = readScenarioAssumptions();
    const customCols = CUSTOM_COLS.slice();
    const htoByPool = {}; (plan.htoAssignments || []).forEach((a) => { htoByPool[a.pool] = a.hto; });
    const superByPool = {}; (plan.superPools || []).forEach((grp, spi) => grp.forEach((p) => { superByPool[p] = spi; }));
    const batches = (plan.pools || []).map((pool, i) => ({
      pool: i + 1, hto: htoByPool[i] || '', superPool: superByPool[i] != null ? (superByPool[i] + 1) : '',
      samples: pool.map((s) => ({ sampleId: '' + s.sampleId, patientId: '' + s.patientId, lineage: s.lineage || '', confounders: s.confounders || {} }))
    }));
    const reagents = (cost.reagents || []).map((r) => ({
      category: r.category, reagent: r.reagent, itemId: r.itemId || '', units: r.units || '',
      totalAmount: r.totalAmount, quantity: r.quantity, quantityUnit: r.quantityUnit || '', total: r.total, scope: r.scope || '', note: r.note || ''
    }));
    const lineItems = (cost.lineItems || []).map((li) => ({
      category: li.category, label: li.label, itemId: li.itemId || '', qty: li.qty, unit: li.unit || '',
      unitCost: li.unitCost, total: li.total, isReagent: ('totalAmount' in li),
      totalAmount: li.totalAmount, units: li.units, quantity: li.quantity, quantityUnit: li.quantityUnit
    }));
    return {
      nSamples: plan.nSamples, nPools: plan.nPools, arms: (plan.arms || []).slice(), modalities: (plan.modalities || []).slice(),
      knownTotal: cost.knownTotal, reagents, lineItems, customCols, batches, warnings: (plan.warnings || []).slice(),
      cellsPerSample: scen.cellsPerSample, poolContributionPerSample: scen.poolContributionPerSample, unsortAmt: scen.unsortAmt, asapAmt: scen.asapAmt,
      laneBreakdown: (cost.laneBreakdown || []).map((l) => ({
        arm: l.arm || l.key, chem: l.chem, population: l.population, laneChem: l.laneChem, lanes: l.lanes,
        vdj: !!l.vdj, libraries: (l.libraries || []).slice(), label: l.label
      }))
    };
  }

  // ---- save / new / open ----------------------------------------------------
  function saveExperimentUI() {
    if (!CURRENT_EXP_ID) { alert('Create an experiment from the Project manager tab first.'); return; }
    const rec = Store.getExperiment(CURRENT_EXP_ID);
    if (!rec) { CURRENT_EXP_ID = null; updatePlanExpBar(); return; }
    const res = computeCurrent();
    rec.state = serializeState();
    if (!res.error) rec.snapshot = buildSnapshot(res);
    Store.saveExperiment(rec);
    renderManage();
    updatePlanExpBar();
    flashSaveStatus(res.error
      ? 'Saved inputs for \u201c' + rec.name + '\u201d \u2014 build the plan for reagents/cost (' + res.error + ')'
      : 'Saved \u201c' + rec.name + '\u201d.', !res.error);
  }

  function flashSaveStatus(msg, ok) {
    const el = $('#saveStatus');
    if (!el) return;
    el.textContent = msg;
    el.className = 'save-status ' + (ok ? 'ok' : 'warn');
    el.hidden = false;
  }

  // Reset the Plan editor to a blank design (used when creating a new experiment).
  function resetPlanEditor() {
    SEL = freshSelection();
    clearGrid();
    const box = $('#useMadiDefault'); if (box) box.checked = false;
    renderPopulationBuilder();
    onSelectionChange();
    const el = $('#saveStatus'); if (el) el.hidden = true;
  }

  // Create a new experiment (metadata from the Project manager form), then jump
  // to the Plan tab to build it.
  function createExperimentUI(meta) {
    const rec = { name: meta.name, project: meta.project || '', date: meta.date || '',
      plannedBy: meta.plannedBy || '', status: 'planned', reserved: true };
    if (rec.project) rec.experimentId = Store.nextExperimentId(rec.project);
    Store.saveExperiment(rec);
    CURRENT_EXP_ID = rec.id;
    resetPlanEditor();
    renderManage();
    updatePlanExpBar();
    selectTop('plan', 'plan');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    flashSaveStatus('New experiment \u201c' + rec.name + '\u201d \u2014 build the plan, then Save.', true);
  }

  function updatePlanExpBar() {
    const cur = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (cur && cur.project) CURRENT_PROJECT = cur.project;
    const lbl = $('#currentExpLabel');
    if (lbl) {
      lbl.textContent = cur ? ('Building: ' + (cur.name || 'experiment') + (cur.project ? ' \u00b7 ' + cur.project : '')) : 'No experiment selected';
      lbl.classList.toggle('is-saved', !!cur);
    }
    const hint = $('#noExpHint'); if (hint) hint.hidden = !!cur;
    const sb = $('#savePlanBtn'); if (sb) sb.disabled = !cur;
    updateContextBar();
  }

  // Global "Working on: Project > Experiment" bar (always visible under the tabs).
  function updateContextBar() {
    const cur = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    const proj = (cur && cur.project) ? cur.project : CURRENT_PROJECT;
    const psel = $('#ctxProjectSel'), esel = $('#ctxExperimentSel');
    const pp = $('#ctxProject'), ep = $('#ctxExperiment'), hint = $('#ctxHint');
    if (psel) {
      const names = Store.allProjects().map((p) => p.name).filter(Boolean);
      Store.allExperiments().forEach((e) => { if (e.project && names.indexOf(e.project) < 0) names.push(e.project); });
      names.sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1);
      psel.innerHTML = '<option value="">\u2014 select \u2014</option>' + names.map((n) => '<option value="' + escAttr(n) + '"' + (n === proj ? ' selected' : '') + '>' + esc(n) + '</option>').join('');
    }
    if (esel) {
      const exps = Store.allExperiments().filter((e) => (e.project || '') === (proj || ''));
      esel.innerHTML = '<option value="">\u2014 select \u2014</option>' + exps.map((e) => '<option value="' + e.id + '"' + (e.id === CURRENT_EXP_ID ? ' selected' : '') + '>' + esc(e.name || 'experiment') + '</option>').join('');
    }
    if (pp) pp.classList.toggle('ctx-set', !!proj);
    if (ep) ep.classList.toggle('ctx-set', !!cur);
    if (hint) hint.hidden = !!(proj || cur);
  }
  // Switching in the context bar back-propagates to the Project manager:
  // expands the chosen project/experiment, collapses the rest, and opens the tab.
  function wireContextBar() {
    const psel = $('#ctxProjectSel'), esel = $('#ctxExperimentSel');
    if (psel) psel.addEventListener('change', () => {
      CURRENT_PROJECT = psel.value || null; CURRENT_EXP_ID = null;
      EXPANDED_PROJECTS = {}; if (CURRENT_PROJECT) EXPANDED_PROJECTS[CURRENT_PROJECT] = true;
      EXPANDED_EXPERIMENTS = {};
      updatePlanExpBar(); renderManage();
      selectTop('projects');
    });
    if (esel) esel.addEventListener('change', () => {
      const id = esel.value;
      if (!id) { CURRENT_EXP_ID = null; updatePlanExpBar(); return; }
      CURRENT_EXP_ID = id; const r = Store.getExperiment(id); CURRENT_PROJECT = r ? (r.project || CURRENT_PROJECT) : CURRENT_PROJECT;
      EXPANDED_PROJECTS = {}; if (CURRENT_PROJECT) EXPANDED_PROJECTS[CURRENT_PROJECT] = true;
      EXPANDED_EXPERIMENTS = {}; EXPANDED_EXPERIMENTS[id] = true;
      updatePlanExpBar(); renderManage();
      selectTop('projects');
    });
  }
  function setActiveProject(name) { CURRENT_PROJECT = name || null; updateContextBar(); }
  window.setActiveProject = setActiveProject;
  window.updateContextBar = updateContextBar;

  // Build a tube-label sheet (one row per physical tube) from the pooling
  // strategy + selected modalities. Columns: Tube, Line 1, Line 2, Line 3.
  function buildTubeLabelsWb() {
    const calc = computePooling();
    if (!calc || !calc.samples.length) return null;
    const curRec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    const exp = (curRec && curRec.name) ? curRec.name : 'Experiment';
    const expId = (curRec && curRec.experimentId) ? curRec.experimentId : '';
    const arms = buildArmInstances(SEL);
    const hasUnsort = arms.some((a) => a.population === 'unsorted' && a.chem === 'cite5');
    const hasAsap = arms.some((a) => a.chem === 'asap');
    const hasSort = arms.some((a) => a.population === 'sorted' || a.laneMode === 'perSortPop');
    const hasBulk = !!(SEL.bulk && SEL.bulk.on) || arms.some((a) => a.bulk);
    const vdjOn = (key) => !!(SEL[key] && SEL[key].vdj);

    const poolOf = {};
    calc.poolRes.pools.forEach((pool, i) => pool.forEach((s) => { poolOf[s.sampleId] = i + 1; }));
    const htoByPool = {}; calc.htoRes.assignments.forEach((x) => { htoByPool[x.pool] = x.hto; });
    const htoNum = (i) => { const v = htoByPool[i] || ''; const m = /(\d+)/.exec(v); return m ? m[1] : (i + 1); };
    const nPools = calc.poolRes.nPools;

    // per-arm lane counts (drive the cDNA/library tube labels)
    const lanes = laneOverridesFromCost(calc.samples.length, nPools, calc.samples) || { unsort: 0, asap: 0, sort: 0 };

    // Canonical sample number = pool-grouped order (pool 1 samples first, then
    // pool 2, ...) — the SAME numbering used by the Samples and Cell count tabs.
    const sampleNo = sampleNoMap().byId;
    const sampleList = calc.samples.slice().sort((a, b) => (sampleNo[a.sampleId] || 0) - (sampleNo[b.sampleId] || 0));

    // ===== Sheet 1: sample prep + FACS + controls + sort output + bulk =====
    const rows1 = [['Tube', 'Line 1', 'Line 2', 'Line 3', 'Line 4']];
    const dateStr = (curRec && curRec.date) ? curRec.date : '';
    const a1 = (t, l1, l2, l3) => rows1.push([t, l1 == null ? '' : String(l1), l2 == null ? '' : String(l2), l3 == null ? '' : String(l3), dateStr]);

    sampleList.forEach((s) => {
      const no = sampleNo[s.sampleId] || '?';
      a1('Sample (15mL)', 'pool ' + (poolOf[s.sampleId] || '?'), no, no + ' / ' + s.sampleId);
    });
    a1('Sample (15mL)', '', 'Ctrl', 'CSEI Leukopak Control');   // unstained leukopak control
    for (let i = 0; i < nPools; i++) {
      if (hasSort) a1('Pool (50 mL)', 'TotalSeq-C HTO ' + htoNum(i), 'sort' + (i + 1), 'remainder from pool ' + (i + 1));
      else a1('Pool (50 mL)', 'pool ' + (i + 1), '50 mL pool', exp);
    }
    if (hasUnsort) for (let i = 0; i < nPools; i++) a1("5' unsort (FACS)", 'TotalSeq-C HTO ' + htoNum(i), 'unsort' + (i + 1), '');
    if (hasAsap) for (let i = 0; i < nPools; i++) a1('ASAP (FACS)', 'TotalSeq-A HTO ' + htoNum(i), 'asap' + (i + 1), '');
    if (hasUnsort) a1('Super-pool (FACS)', '', 'unsort sp', 'unsort super-pool');
    if (hasAsap) a1('Super-pool (FACS)', '', 'asap sp', 'asap super-pool');
    if (hasSort) a1('Super-pool (FACS)', '', 'sort sp', 'sort super-pool');
    a1('Unstain control (FACS)', '', 'Unstain', 'Unstain control');
    a1('L/D control (FACS)', '', 'L/D', 'L/D control');
    if (hasSort) ['HSC', 'pDC', 'cDC', 'Treg'].forEach((p) => a1('Sort output (FACS)', '', p, ''));
    if (hasBulk) sampleList.forEach((s) => { const no = sampleNo[s.sampleId] || '?'; a1('BulkRNA (1.5mL tube)', 'Bulk RNA', no, no + ' / ' + s.sampleId); });

    // ===== Sheet 2: GEM-RT + cDNA + library tubes (Sheet1 naming convention) =====
    // Base ID = {U/A/S}{lane-within-chip}; append -{chip} only when that modality
    // uses more than one chip. GEM-RT tubes get a -GEM suffix. Line 1 = experiment
    // ID, Line 2 = short tube name, Line 3 = batch date (YYMMDD).
    const dateYY = (function () { const d = (curRec && curRec.date) ? curRec.date : ''; const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d); return m ? (m[1].slice(2) + m[2] + m[3]) : ''; })();
    const baseName = (letter, g) => letter + (g + 1);   // sequential across all chips (no -chip suffix)
    const rangeN = (n) => Array.from({ length: n }, (_, i) => i);
    // Build groups; each group prints on its own tube strip(s) of 8 (no mixing types/modalities).
    const groups = [];
    const grp = (tube, modality, type, names) => { if (names.length) groups.push({ tube: tube, modality: modality, type: type, names: names }); };
    // unsort 5'
    grp('GEM-RT strip', "Unsort 5'", 'GEM RT output', rangeN(lanes.unsort).map((i) => baseName('U', i, 8, lanes.unsort) + '-GEM'));
    grp('cDNA strip', "Unsort 5'", 'pellet \u2192 GEX' + (vdjOn('unsorted') ? '/VDJ' : ''), rangeN(lanes.unsort).map((i) => baseName('U', i, 8, lanes.unsort) + '-P'));
    grp('cDNA strip', "Unsort 5'", 'supernatant \u2192 CSP (ADT)', rangeN(lanes.unsort).map((i) => baseName('U', i, 8, lanes.unsort) + '-S'));
    if (vdjOn('unsorted')) { grp('cDNA strip', "Unsort 5'", 'TCR cDNA (intermediate)', rangeN(lanes.unsort).map((i) => baseName('U', i, 8, lanes.unsort) + '-TCR-c')); grp('cDNA strip', "Unsort 5'", 'BCR cDNA (intermediate)', rangeN(lanes.unsort).map((i) => baseName('U', i, 8, lanes.unsort) + '-BCR-c')); }
    grp('Library', "Unsort 5'", 'GEX library', rangeN(lanes.unsort).map((i) => baseName('U', i, 8, lanes.unsort) + '-GEX'));
    grp('Library', "Unsort 5'", 'ADT library', rangeN(lanes.unsort).map((i) => baseName('U', i, 8, lanes.unsort) + '-ADT'));
    if (vdjOn('unsorted')) { grp('Library', "Unsort 5'", 'TCR library', rangeN(lanes.unsort).map((i) => baseName('U', i, 8, lanes.unsort) + '-TCR')); grp('Library', "Unsort 5'", 'BCR library', rangeN(lanes.unsort).map((i) => baseName('U', i, 8, lanes.unsort) + '-BCR')); }
    // ASAP
    grp('GEM-RT strip', 'ASAP', 'GEM RT output', rangeN(lanes.asap).map((i) => baseName('A', i, 8, lanes.asap) + '-GEM'));
    grp('cDNA strip', 'ASAP', 'ASAP transposed', rangeN(lanes.asap).map((i) => baseName('A', i, 8, lanes.asap)));
    grp('cDNA strip', 'ASAP', 'ADT intermediate (3.3n)', rangeN(lanes.asap).map((i) => baseName('A', i, 8, lanes.asap) + '-3.3n'));
    grp('Library', 'ASAP', 'ATAC library', rangeN(lanes.asap).map((i) => baseName('A', i, 8, lanes.asap) + '-ATAC'));
    grp('Library', 'ASAP', 'ADT library', rangeN(lanes.asap).map((i) => baseName('A', i, 8, lanes.asap) + '-ADT'));
    grp('Library', 'ASAP', 'HTO library', rangeN(lanes.asap).map((i) => baseName('A', i, 8, lanes.asap) + '-HTO'));
    // sort 5'
    grp('GEM-RT strip', "Sort 5'", 'GEM RT output', rangeN(lanes.sort).map((i) => baseName('S', i, 8, lanes.sort) + '-GEM'));
    grp('cDNA strip', "Sort 5'", 'pellet \u2192 GEX' + (vdjOn('sorted') ? '/VDJ' : ''), rangeN(lanes.sort).map((i) => baseName('S', i, 8, lanes.sort) + '-P'));
    grp('cDNA strip', "Sort 5'", 'supernatant \u2192 CSP (ADT)', rangeN(lanes.sort).map((i) => baseName('S', i, 8, lanes.sort) + '-S'));
    if (vdjOn('sorted')) grp('cDNA strip', "Sort 5'", 'TCR cDNA (intermediate)', rangeN(lanes.sort).map((i) => baseName('S', i, 8, lanes.sort) + '-TCR-c'));
    grp('Library', "Sort 5'", 'GEX library', rangeN(lanes.sort).map((i) => baseName('S', i, 8, lanes.sort) + '-GEX'));
    grp('Library', "Sort 5'", 'ADT library', rangeN(lanes.sort).map((i) => baseName('S', i, 8, lanes.sort) + '-ADT'));
    if (vdjOn('sorted')) grp('Library', "Sort 5'", 'TCR library', rangeN(lanes.sort).map((i) => baseName('S', i, 8, lanes.sort) + '-TCR'));
    // Flatten into strips of 8, padding each group with "blank tube" spacers.
    // Split by tube type into separate tabs (printed on different-coloured paper):
    // Intermediate (GEM-RT) · cDNA · Library.
    function stripRows(groupList) {
      const rows = [['Strip #', 'Tube', 'Modality', 'Type', 'Line 1 (Experiment ID)', 'Line 2', 'Line 3']];
      let stripNo = 0;
      groupList.forEach((gp) => {
        const nStrips = Math.ceil(gp.names.length / 8);
        for (let sIdx = 0; sIdx < nStrips; sIdx++) {
          stripNo += 1;
          for (let j = 0; j < 8; j++) {
            const idx = sIdx * 8 + j;
            if (idx < gp.names.length) rows.push([stripNo, gp.tube, gp.modality, gp.type, expId || exp, gp.names[idx], dateYY]);
            else rows.push([stripNo, 'blank tube', '', '', '', '', '']);
          }
        }
      });
      return rows;
    }
    const interGroups = groups.filter((g) => g.tube === 'GEM-RT strip');
    const cdnaGroups = groups.filter((g) => g.tube === 'cDNA strip');
    const libGroups = groups.filter((g) => g.tube === 'Library');

    const wb = XLSX.utils.book_new();
    const ws1 = XLSX.utils.aoa_to_sheet(rows1); ws1['!cols'] = [{ wch: 20 }, { wch: 18 }, { wch: 18 }, { wch: 30 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, ws1, 'Sample & FACS labels');
    const stripCols = [{ wch: 7 }, { wch: 14 }, { wch: 12 }, { wch: 22 }, { wch: 18 }, { wch: 12 }, { wch: 10 }];
    [['Intermediate labels', interGroups], ['cDNA labels', cdnaGroups], ['Library labels', libGroups]].forEach((pair) => {
      const ws = XLSX.utils.aoa_to_sheet(stripRows(pair[1])); ws['!cols'] = stripCols;
      XLSX.utils.book_append_sheet(wb, ws, pair[0]);
    });
    return { wb: wb, name: 'tube_labels_' + (expId || exp).replace(/[^A-Za-z0-9._-]+/g, '_') };
  }
  function generateTubeLabels() {
    const r = buildTubeLabelsWb();
    if (!r) { alert('Add samples and compute a pooling strategy first.'); return; }
    XLSX.writeFile(r.wb, r.name + '.xlsx');
  }

  // Library Sequencing Record — one row per library type, counts = lanes,
  // matching the shared record's columns (rest left blank to fill in later).
  // Enriched per-tube rows for the library record, pulling everything the tool has:
  // qubit conc + index ID + notes (Library worksheet), dilution-corrected TapeStation conc
  // and conc-weighted average bp (Tapestation), # cells loaded (Batch-day loading), and the
  // derived modality / library type / index type.
  // 10X index kit i7/i5 (workflow A=forward, B=reverse-complement). Custom RPxx/D7xx come
  // from the live-inventory Oligos tab (any DNA-looking field on the matching oligo row).
  function lookupIndexSeq(kit, indexId, wf) {
    const K = (typeof window !== 'undefined' && window.INDEX_KITS) || {}; const tbl = K[kit]; if (!tbl) return null;
    const id = String(indexId || '').trim(); if (!id) return null;
    let e = tbl[id] || tbl[id.toUpperCase()];
    if (!e) { const m = id.toUpperCase().match(/([A-H]\d{1,2})\s*$/); if (m) e = tbl[(kit === 'N' ? 'SI-NA-' : ('SI-' + kit + '-')) + m[1]]; }
    if (!e) return null;
    return { i7: e.i7 || '', i5: (wf === 'B' ? (e.i5b || '') : (e.i5a || '')) };
  }
  function inventoryOligoSeq(indexId) {
    try {
      const inv = (DATA.liveInventory || []).filter((i) => i.category === 'Oligos'); const id = String(indexId || '').toUpperCase().trim(); if (!id) return '';
      const hit = inv.filter((o) => String(o.id).toUpperCase() === id || String(o.name || '').toUpperCase().indexOf(id) >= 0 || String(o.id).toUpperCase().indexOf(id) >= 0)[0];
      if (hit && hit.raw) { for (const key in hit.raw) { const v = String(hit.raw[key] || '').toUpperCase().replace(/\s/g, ''); if (/^[ACGT]{6,}$/.test(v) || /^[ACGT]{6,}(,[ACGT]{6,})+$/.test(v)) return v; } }
    } catch (e) { /* */ }
    return '';
  }
  // Break a raw library/tube ID (e.g. "U2-ADT" or "U2-ADT-2") into the uniform pieces and
  // rebuild the two composite IDs. tube_id = the physical label (with a -<round> suffix when
  // re-prepped); library_id = the analysis-friendly all-underscore full ID (exp_id dashes -> _).
  function libIdParts(expId, rawLibId, round) {
    const base = baseLibId(rawLibId);
    const p = parseLibId(rawLibId) || {};
    const modality_abbr = (p.prefix || '').toUpperCase();
    const gem_well = (p.lane != null ? p.lane : '');
    const library_type = p.type || '';
    const rd = Number(round) || 1;
    const tube_id = base + (rd > 1 ? '-' + rd : '');
    let library_id = (expId ? expId + '_' : '') + modality_abbr + gem_well + (library_type ? '_' + library_type : '') + (rd > 1 ? '_' + rd : '');
    library_id = library_id.replace(/[^A-Za-z0-9]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');   // fully underscore, pipeline-safe
    const gem_well_id = modality_abbr + gem_well;   // e.g. U1, A3 (modality abbr + GEM well, no library type)
    return { tube_id: tube_id, library_id: library_id, modality_abbr: modality_abbr, gem_well: gem_well, gem_well_id: gem_well_id, library_type: library_type };
  }
  function buildLibraryRecordRows(rec) {
    if (!rec) return [];
    const qt = (rec.worksheets && rec.worksheets.library && rec.worksheets.library.qubit) || {};
    let abbrev = rec.project || '';
    try { const p = Store.allProjects().find((x) => x.name === rec.project); if (p && p.abbreviation) abbrev = p.abbreviation; } catch (e) { /* */ }
    const expId = rec.experimentId || '';
    const wf = (rec.i5Workflow === 'B') ? 'B' : 'A';
    const isD1000 = (c) => /d1000/i.test(c || ''); const isD5000 = (c) => /d5000/i.test(c || '');
    const ngOf = (pgConc, dil) => Math.round((pgConc * tsDilFactor(dil) / 1000) * 100) / 100;
    const tsBy = {};
    (rec.tapestation || []).forEach((run) => { const region = tsChipRegion(rec, run.qc_instrument); (run.wells || []).forEach((wl) => {
      const id = tsWellLibId(wl); if (!id) return; const k = normLibId(baseLibId(id)) + '|' + (Number(wl.round) || 1);
      const acc = (tsBy[k] = tsBy[k] || { chip: '', concs: [], bps: [], fxc: [], fxb: [] });
      if (!acc.chip && run.qc_instrument) acc.chip = run.qc_instrument;
      const asz = parseFloat(wl.avgSize); const fallBp = isNaN(asz) ? null : Math.round(asz);
      const reg = tsRegion(wl.peaks, region[0], region[1]);
      if (reg && reg.conc > 0) { acc.concs.push(ngOf(reg.conc, wl.dilution)); } else { const n = parseFloat(wl.conc); if (!isNaN(n)) acc.concs.push(ngOf(n, wl.dilution)); }
      if (reg && reg.avgBp) acc.bps.push(reg.avgBp); else if (fallBp) acc.bps.push(fallBp);
      const fxRange = isD1000(run.qc_instrument) ? [100, 1000] : (isD5000(run.qc_instrument) ? [100, 5000] : null);
      if (fxRange) { const rf = tsRegion(wl.peaks, fxRange[0], fxRange[1]); if (rf && rf.conc > 0) acc.fxc.push(ngOf(rf.conc, wl.dilution)); if (rf && rf.avgBp) acc.fxb.push(rf.avgBp); else if (fallBp) acc.fxb.push(fallBp); }
    }); });
    const loadCells = {};
    const bd = (rec.worksheets && rec.worksheets.batchday && rec.worksheets.batchday.loading) || {};
    ['unsort', 'sort', 'asap'].forEach((a) => (bd[a] || []).forEach((r) => { const tube = String(r[3] || '').toUpperCase(); if (tube && r[4]) loadCells[tube] = r[4]; }));
    let reads = { GEX: '', ATAC: '' };
    try { reads.GEX = (($('#opt_chem_cite5_readsGEX') || $('#opt_chem_scrna5_readsGEX') || {}).value) || ''; reads.ATAC = (($('#opt_chem_asap_readsATAC') || {}).value) || ''; } catch (e) { /* */ }
    const corr = (conc, dil) => { const n = parseFloat(conc); return isNaN(n) ? '' : Math.round(n * tsDilFactor(dil) * 100) / 100; };
    const modOf = (arm) => arm === 'ASAP' ? 'ASAP' : (arm && String(arm).indexOf("5'") === 0 ? "5'" : (arm || 'Other'));
    // index type + kit: HTO -> custom D7xx; ATAC -> Single Index N; ASAP ADT -> custom RPxx;
    // 5' ADT/CSP -> Dual Index TN; GEX/TCR/BCR -> Dual Index TT.
    const idxInfo = (type, modality) => { const t = String(type).toUpperCase();
      if (/HTO/.test(t)) return { label: 'Custom D7xx primer', kit: 'D7' };
      if (/ATAC/.test(t)) return { label: 'Single Index N Set A', kit: 'N' };
      if (/ADT|CSP/.test(t)) return (modality === 'ASAP') ? { label: 'Custom RPxx primer', kit: 'RP' } : { label: 'Dual Index TN Set A', kit: 'TN' };
      if (/GEX|TCR|BCR/.test(t)) return { label: 'Dual Index TT Set A', kit: 'TT' };
      return { label: '', kit: '' }; };
    const laneOf = (libId) => { const m = String(libId).match(/^([USAC]\d+)/i); return m ? m[1].toUpperCase() : ''; };
    const rows = [];
    qubitReadKeys().forEach((t) => {
      normalizeQubitTables(qt[t.key], t.key).forEach((tb) => (tb.rows || []).forEach((r) => {
        if (!r[0]) return;
        const parsed = parseLibId(r[0]); const type = (parsed && parsed.type) || t.title; const arm = (parsed && parsed.arm) || ''; const modality = modOf(arm);
        const cdna = isCdnaType(type); const key = normLibId(baseLibId(r[0])) + '|' + (Number(tb.round) || 1); const tsd = tsBy[key] || {};
        const info = cdna ? { label: '', kit: '' } : idxInfo(type, modality);
        let i7 = '', i5 = '';
        if (!cdna) { const s = lookupIndexSeq(info.kit, r[1], wf); if (s) { i7 = s.i7; i5 = s.i5; } else if (info.kit === 'RP' || info.kit === 'D7') { i7 = inventoryOligoSeq(r[1]); } }
        const ids = libIdParts(expId, r[0], tb.round);
        rows.push({ libId: baseLibId(r[0]), tubeId: ids.tube_id, libraryId: ids.library_id, modalityAbbr: ids.modality_abbr, gemWell: ids.gem_well, gemWellId: ids.gem_well_id, type: type, cdna: cdna, modality: modality, abbrev: abbrev, expId: expId, round: (Number(tb.round) || 1),
          index: r[1] || '', indexType: info.label, i7: i7, i5: i5, chip: tsd.chip || '', qubit: corr(r[4], r[3]),
          ts: (tsd.concs && tsd.concs.length) ? tsd.concs.join(', ') : '', avgBp: (tsd.bps && tsd.bps.length) ? tsd.bps.join(', ') : '',
          fxc: (tsd.fxc && tsd.fxc.length) ? tsd.fxc.join(', ') : '', fxb: (tsd.fxb && tsd.fxb.length) ? tsd.fxb.join(', ') : '',
          cells: loadCells[laneOf(r[0])] || '', reads: cdna ? '' : (reads[String(type).toUpperCase()] || ''), notes: r[5] || '' });
      }));
    });
    return rows;
  }
  function buildLibraryRecordWb() {
    const rec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!rec) return null;
    const rows = buildLibraryRecordRows(rec);
    const expId = rec.experimentId || rec.name || 'experiment';
    const LIB_HDR = ['tube_inventoried', 'sample_group', 'project_abbrev', 'exp_id', 'library_id', 'tube_id', 'modality_abbr', 'gem_well', 'gem_well_id', 'library_type', 'prep_round', 'library_volume_ul', 'cells_loaded', 'desired_reads_per_cell', 'index_type', 'index_id', 'index_sequence_i7', 'index_sequence_i5', 'qc_instrument', 'tapestation_conc_ng_ul', 'qubit_conc_ng_ul', 'average_bp', 'tapestation_conc_in_range_ng_ul', 'average_bp_in_range', 'rin_value', 'pooled_into_pool_id', 'freezer', 'box', 'notes'];
    const CDNA_HDR = ['tube_inventoried', 'sample_group', 'project_abbrev', 'exp_id', 'library_id', 'tube_id', 'modality_abbr', 'gem_well', 'gem_well_id', 'library_type', 'prep_round', 'library_volume_ul', 'cells_loaded', 'qc_instrument', 'tapestation_conc_ng_ul', 'qubit_conc_ng_ul', 'average_bp', 'tapestation_conc_in_range_ng_ul', 'average_bp_in_range', 'rin_value', 'pooled_into_pool_id', 'freezer', 'box', 'notes'];
    const libRow = (d) => ['', '', d.abbrev, d.expId, d.libraryId, d.tubeId, d.modalityAbbr, d.gemWell, d.gemWellId, typeLabel(d.type), d.round, '', d.cells, d.reads, d.indexType, d.index, d.i7, d.i5, d.chip, d.ts, d.qubit, d.avgBp, d.fxc, d.fxb, '', '', '', '', d.notes];
    const cdnaRow = (d) => ['', '', d.abbrev, d.expId, d.libraryId, d.tubeId, d.modalityAbbr, d.gemWell, d.gemWellId, typeLabel(d.type), d.round, '', d.cells, d.chip, d.ts, d.qubit, d.avgBp, d.fxc, d.fxb, '', '', '', '', d.notes];
    const tOrd = { 'P': 0, 'S': 0.1, 'TCR-c': 0.2, 'BCR-c': 0.3, 'cDNA': 0.4, 'GEX': 1, 'ADT': 2, 'ADT/CSP': 2, 'CSP': 2, 'TCR': 3, 'BCR': 4, 'ATAC': 5, 'HTO': 6 };
    const bySort = (a, b) => { const oa = tOrd[a.type] != null ? tOrd[a.type] : 9, ob = tOrd[b.type] != null ? tOrd[b.type] : 9; if (oa !== ob) return oa - ob; if (a.libId !== b.libId) return a.libId < b.libId ? -1 : 1; return (a.round || 0) - (b.round || 0); };
    const libByMod = {}; const cdna = [];
    rows.forEach((d) => { if (d.cdna) cdna.push(d); else { const m = d.modality || 'Other'; (libByMod[m] = libByMod[m] || []).push(d); } });
    const wb = XLSX.utils.book_new();
    const sheetSafe = (name) => { let s = String(name).replace(/[\\/?*\[\]:]/g, ' ').replace(/^['\s]+|['\s]+$/g, ''); return (s || 'Sheet').slice(0, 31); };
    const modSheetName = (m) => sheetSafe(m === "5'" ? "5' libraries" : (m === 'ASAP' ? 'ASAP libraries' : m + ' libraries'));
    const modOrder = ["5'", 'ASAP', 'FLEX', 'Bulk', 'Other'];
    Object.keys(libByMod).sort((a, b) => ((modOrder.indexOf(a) + 1) || 99) - ((modOrder.indexOf(b) + 1) || 99)).forEach((m) => {
      const ws = XLSX.utils.aoa_to_sheet([LIB_HDR].concat(libByMod[m].sort(bySort).map(libRow)));
      ws['!cols'] = LIB_HDR.map((h) => ({ wch: Math.max(11, h.length + 1) }));
      XLSX.utils.book_append_sheet(wb, ws, modSheetName(m));
    });
    if (cdna.length) { const ws = XLSX.utils.aoa_to_sheet([CDNA_HDR].concat(cdna.sort(bySort).map(cdnaRow))); ws['!cols'] = CDNA_HDR.map((h) => ({ wch: Math.max(11, h.length + 1) })); XLSX.utils.book_append_sheet(wb, ws, 'cDNA'); }
    if (!wb.SheetNames.length) { const ws = XLSX.utils.aoa_to_sheet([LIB_HDR]); XLSX.utils.book_append_sheet(wb, ws, 'Libraries'); }
    return { wb: wb, name: 'library_record_' + String(expId).replace(/[^A-Za-z0-9._-]+/g, '_') };
  }
  // Debounced auto-sync of the Library record Sheet in Drive (upserts by name, so it updates
  // the existing file in place). Only runs once materials have been exported at least once.
  // Regenerate the Library record and write it to Drive. Updates the versioned materials Sheet
  // if it exists; otherwise creates/updates a live copy in the experiment's data/ folder. Always
  // upserts by name, so it never duplicates, and returns the file id so we can link to it.
  function pushLibraryRecordNow(rec) {
    try {
      const built = buildLibraryRecordWb(); if (!built) return Promise.resolve({ skipped: 'empty' });
      const expId = rec.experimentId || projectLabel(rec.name || 'experiment');
      const cur = (rec.materialVersions || []).filter((v) => v.version === rec.currentVersion)[0] || (rec.materialVersions || [])[(rec.materialVersions || []).length - 1];
      const store = (r) => { if (r && r.id) { rec.driveFiles = Object.assign(rec.driveFiles || {}, { library: r.id }); Store.saveExperiment(rec); } return r; };
      if (cur && cur.folderId) {
        return driveApi({ action: 'upload', name: expId + '_v' + cur.version + ' Library record', folderId: cur.folderId, base64: wbBase64(built.wb), sourceMime: XLSX_MIME, targetMime: GSHEET_MIME }).then(store);
      }
      const req = rec.driveFolderId ? { action: 'ensurePath', parentId: rec.driveFolderId, subPath: ['data'] } : { action: 'ensurePath', project: rec.project || CURRENT_PROJECT, experiment: rec.name || 'Experiment', subPath: ['data'] };
      return driveApi(req).then((path) => {
        if (path && path.experimentId && rec.driveFolderId !== path.experimentId) { rec.driveFolderId = path.experimentId; }
        const folderId = (path && path.subId) || (path && path.experimentId) || rec.driveFolderId;
        if (!folderId) throw new Error('no Drive folder for this experiment');
        return driveApi({ action: 'upload', name: expId + ' Library record', folderId: folderId, base64: wbBase64(built.wb), sourceMime: XLSX_MIME, targetMime: GSHEET_MIME });
      }).then(store);
    } catch (e) { return Promise.resolve({ error: String(e) }); }
  }
  let LIBREC_TIMER = null;
  // Update only the generated tabs of the existing Library record Sheet, leaving
  // any tab the user added by hand untouched. Falls back to a full upload when the
  // Sheet doesn't exist yet (first creation) or the targeted write fails.
  function pushLibraryRecordTabsOnly(rec) {
    try {
      const sheetId = rec && rec.driveFiles && rec.driveFiles.library;
      if (!sheetId) return pushLibraryRecordNow(rec);
      const built = buildLibraryRecordWb(); if (!built || !built.wb) return Promise.resolve({ skipped: 'empty' });
      const tabs = built.wb.SheetNames.map((name) => ({ name: name, values: XLSX.utils.sheet_to_json(built.wb.Sheets[name], { header: 1, defval: '' }) }));
      return driveApi({ action: 'writeTabs', sheetId: sheetId, tabs: tabs })
        .then((res) => (!res || res.error) ? pushLibraryRecordNow(rec) : { id: sheetId })
        .catch(() => pushLibraryRecordNow(rec));
    } catch (e) { return pushLibraryRecordNow(rec); }
  }
  function syncLibraryRecordDrive(rec) { clearTimeout(LIBREC_TIMER); LIBREC_TIMER = setTimeout(function () { pushLibraryRecordTabsOnly(rec); }, 3000); }

  // Convert a SheetJS worksheet to a 2-D values array for writeTabs, preserving
  // formulas (emitted as "=…" so Sheets re-evaluates them) and plain values.
  function wsToValues(ws) {
    if (!ws || !ws['!ref']) return [[]];
    const rng = XLSX.utils.decode_range(ws['!ref']); const out = [];
    for (let r = rng.s.r; r <= rng.e.r; r++) { const row = [];
      for (let c = rng.s.c; c <= rng.e.c; c++) { const cell = ws[XLSX.utils.encode_cell({ r: r, c: c })];
        row.push(!cell ? '' : (cell.f != null ? '=' + cell.f : (cell.v != null ? cell.v : ''))); }
      out.push(row); }
    return out;
  }
  // Update ONLY the generated tabs of an existing Sheet, leaving any tab the user
  // added by hand untouched. Used for in-place refreshes so updates never wipe tabs.
  function pushWbTabsPreserving(sheetId, wb) {
    const tabs = wb.SheetNames.map((name) => ({ name: name, values: wsToValues(wb.Sheets[name]) }));
    return driveApi({ action: 'writeTabs', sheetId: sheetId, tabs: tabs });
  }

  // Refresh the current-version Experiment summary Sheet in Drive in place (no new
  // version), so late-arriving data like Cellaca counts shows up on its Counts tab.
  // Prefers a per-tab write so any tab the user added by hand is kept; falls back to
  // a full replace (which now snapshots the prior file to _Backups) only on first
  // creation or if the targeted write fails.
  function pushExperimentSummaryNow(rec) {
    try {
      if (!rec || !rec.snapshot || !rec.materialVersions || !rec.materialVersions.length) return Promise.resolve(null);
      const cur = rec.materialVersions[rec.materialVersions.length - 1];
      if (!cur || !cur.folderId) return Promise.resolve(null);
      const expId = rec.experimentId || projectLabel(rec.name || 'experiment');
      const wb = buildExperimentWb(rec);
      const full = () => driveApi({ action: 'upload', name: expId + '_v' + cur.version + ' Experiment summary', folderId: cur.folderId, base64: wbBase64(wb), sourceMime: XLSX_MIME, targetMime: GSHEET_MIME });
      const sid = rec.driveFiles && rec.driveFiles.summary;
      if (sid) return pushWbTabsPreserving(sid, wb).then((res) => (!res || res.error) ? full() : { id: sid }).catch(full);
      return full();
    } catch (e) { return Promise.resolve(null); }
  }
  // The Counts tab rows (Cellaca readouts), sorted by sample number. Shared by the
  // full workbook build and the targeted single-tab refresh so they stay identical.
  function buildCountsRows(rec) {
    const cellList = (rec && rec.cellacaCountsList) || [];
    const rows = [['How to use: populated from the Cellaca WellLevel files uploaded on Record \u2192 Cellaca counts.'], [],
      ['sample_number', 'sample_id', 'tube_id', 'well', 'count_purpose', 'thawer', 'cellaca_conc_cells_ml', 'viability_pct', 'cellaca_total_cells_ml', 'notes']];
    const noMap = (function () { try { return sampleNoMap().byId; } catch (e) { return {}; } })();
    const no = (c) => (c.sampleId && noMap[c.sampleId] != null) ? noMap[c.sampleId] : (c.sampleNo != null ? c.sampleNo : '');
    cellList.slice().sort((a, b) => (Number(no(a)) || 0) - (Number(no(b)) || 0) || String(a.purpose || '').localeCompare(String(b.purpose || '')))
      .forEach((c) => rows.push([no(c), c.sampleId || '', c.tubeLabel || '', c.well || '', c.purpose || '', c.thawer || '', c.live != null ? c.live : '', c.viability != null ? c.viability : '', c.total != null ? c.total : '', c.notes || '']));
    return rows;
  }
  // Refresh ONLY the Counts tab of the existing summary Sheet (no full rewrite).
  // Falls back to a full rebuild if there's no summary yet or the tab write fails.
  function pushCountsTabOnly(rec) {
    try {
      const sheetId = rec && rec.driveFiles && rec.driveFiles.summary;
      if (!sheetId) return pushExperimentSummaryNow(rec);
      return driveApi({ action: 'writeTab', sheetId: sheetId, tab: 'Counts', values: buildCountsRows(rec) })
        .then((res) => (!res || res.error) ? pushExperimentSummaryNow(rec) : res)
        .catch(() => pushExperimentSummaryNow(rec));
    } catch (e) { return pushExperimentSummaryNow(rec); }
  }
  let EXPSUM_TIMER = null;
  function syncExperimentSummaryDrive(rec) { clearTimeout(EXPSUM_TIMER); EXPSUM_TIMER = setTimeout(function () { pushCountsTabOnly(rec); }, 3000); }
  function generateLibraryRecord() {
    const r = buildLibraryRecordWb();
    if (!r) { alert('Add samples and compute a pooling strategy first.'); return; }
    XLSX.writeFile(r.wb, r.name + '.xlsx');
  }

  // Build the library rows (data only, no header) for the current experiment.
  function buildLibraryRows() {
    const calc = computePooling();
    if (!calc || !calc.samples.length) return null;
    const curRec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    const exp = (curRec && curRec.name) ? curRec.name : 'Experiment';
    const expId = (curRec && curRec.experimentId) ? curRec.experimentId : '';
    const project = (curRec && curRec.project) ? curRec.project : '';
    const arms = buildArmInstances(SEL);
    const hasUnsort = arms.some((a) => a.population === 'unsorted' && a.chem === 'cite5');
    const hasAsap = arms.some((a) => a.chem === 'asap');
    const hasSort = arms.some((a) => a.population === 'sorted' || a.laneMode === 'perSortPop');
    const vdjOn = (key) => !!(SEL[key] && SEL[key].vdj);
    const lanes = laneOverridesFromCost(calc.samples.length, calc.poolRes.nPools, calc.samples) || { unsort: 0, asap: 0, sort: 0 };
    const rows = [];
    const add = (libType, n) => { if (n > 0) rows.push([project, exp, expId, libType, n, '', '', '', '', '', '', '', '']); };
    if (hasUnsort) { add("5' unsort GEX", lanes.unsort); add("5' unsort ADT", lanes.unsort); if (vdjOn('unsorted')) { add("5' unsort TCR", lanes.unsort); add("5' unsort BCR", lanes.unsort); } }
    if (hasAsap) { add('ASAP ATAC', lanes.asap); add('ASAP ADT', lanes.asap); add('ASAP HTO', lanes.asap); }
    if (hasSort) { add("5' sort GEX", lanes.sort); add("5' sort ADT", lanes.sort); if (vdjOn('sorted')) add("5' sort TCR", lanes.sort); }
    return { rows: rows, experimentId: expId, exp: exp };
  }

  // Build per-tab rows for the 9-tab Library Sequencing Record (auto-populated
  // columns only; volume/concentration/index sequence/storage stay blank for
  // manual entry; Tube Inventoried = FALSE renders as an unchecked checkbox).
  function buildLibraryRecordTabs() {
    const calc = computePooling();
    if (!calc || !calc.samples.length) return null;
    const curRec = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    const exp = (curRec && curRec.name) ? curRec.name : 'Experiment';
    const expId = (curRec && curRec.experimentId) ? curRec.experimentId : '';
    const project = (curRec && curRec.project) ? curRec.project : '';
    const proj = Store.allProjects().find((p) => p.name === project);
    const abbrev = (proj && proj.abbreviation) || '';
    const arms = buildArmInstances(SEL);
    const hasUnsort = arms.some((a) => a.population === 'unsorted' && a.chem === 'cite5');
    const hasAsap = arms.some((a) => a.chem === 'asap');
    const hasSort = arms.some((a) => a.population === 'sorted' || a.laneMode === 'perSortPop');
    const vdjOn = (key) => !!(SEL[key] && SEL[key].vdj);
    const lanes = laneOverridesFromCost(calc.samples.length, calc.poolRes.nPools, calc.samples) || { unsort: 0, asap: 0, sort: 0 };
    const bn = (letter, g) => letter + (g + 1);   // sequential across all chips (no -chip suffix)
    const ctr = {};
    const idxId = (kind) => { const n = (ctr[kind] = (ctr[kind] || 0) + 1) - 1; if (kind === 'rpi') return 'RPI' + ((n % 16) + 1); if (kind === 'd7xx') return 'D7' + String((n % 12) + 1).padStart(2, '0'); const w = n % 96; return String.fromCharCode(65 + Math.floor(w / 12)) + (w % 12 + 1); };
    const IDX = { gex: ['Dual Index TT Set A', 'plate'], csp: ['Dual Index TN Set A', 'plate'], vdj: ['Dual Index TT Set A (VDJ plate)', 'plate'], atac: ['Single Index N Set A', 'plate'], asapAdt: ['RPI oligos (ASAP ADT)', 'rpi'], asapHto: ['D7xx oligos (ASAP HTO)', 'd7xx'] };
    const libRow = (tube, modality, libType, idxKey) => [false, abbrev, exp, expId, tube, modality, libType, '', IDX[idxKey][0], idxId(IDX[idxKey][1]), '', '', '', '', '', ''];
    const cdnaRow = (tube, modality, cdnaType) => [false, abbrev, exp, expId, tube, modality, cdnaType, '', '', '', '', '', ''];
    const tabs = { '5 GEX': [], '5 ADT': [], 'ASAP ATAC': [], 'ASAP ADT': [], 'ASAP HTO': [], 'V(D)J': [], 'cDNA': [] };
    if (hasUnsort) {
      for (let i = 0; i < lanes.unsort; i++) tabs['5 GEX'].push(libRow(bn('U', i, 8, lanes.unsort) + '-GEX', 'Unsort', 'GEX', 'gex'));
      for (let i = 0; i < lanes.unsort; i++) tabs['5 ADT'].push(libRow(bn('U', i, 8, lanes.unsort) + '-ADT', 'Unsort', 'ADT', 'csp'));
      if (vdjOn('unsorted')) for (let i = 0; i < lanes.unsort; i++) { tabs['V(D)J'].push(libRow(bn('U', i, 8, lanes.unsort) + '-TCR', 'Unsort', 'TCR', 'vdj')); tabs['V(D)J'].push(libRow(bn('U', i, 8, lanes.unsort) + '-BCR', 'Unsort', 'BCR', 'vdj')); }
      for (let i = 0; i < lanes.unsort; i++) { const b = bn('U', i, 8, lanes.unsort); tabs['cDNA'].push(cdnaRow(b + '-P', 'Unsort', 'pellet \u2192 GEX' + (vdjOn('unsorted') ? '/VDJ' : ''))); tabs['cDNA'].push(cdnaRow(b + '-S', 'Unsort', 'supernatant \u2192 CSP')); if (vdjOn('unsorted')) { tabs['cDNA'].push(cdnaRow(b + '-TCR-c', 'Unsort', 'TCR cDNA (intermediate)')); tabs['cDNA'].push(cdnaRow(b + '-BCR-c', 'Unsort', 'BCR cDNA (intermediate)')); } }
    }
    if (hasAsap) {
      for (let i = 0; i < lanes.asap; i++) tabs['ASAP ATAC'].push(libRow(bn('A', i, 8, lanes.asap) + '-ATAC', 'ASAP', 'ATAC', 'atac'));
      for (let i = 0; i < lanes.asap; i++) tabs['ASAP ADT'].push(libRow(bn('A', i, 8, lanes.asap) + '-ADT', 'ASAP', 'ADT', 'asapAdt'));
      for (let i = 0; i < lanes.asap; i++) tabs['ASAP HTO'].push(libRow(bn('A', i, 8, lanes.asap) + '-HTO', 'ASAP', 'HTO', 'asapHto'));
      for (let i = 0; i < lanes.asap; i++) tabs['cDNA'].push(cdnaRow(bn('A', i, 8, lanes.asap), 'ASAP', 'ASAP transposed'));
    }
    if (hasSort) {
      for (let i = 0; i < lanes.sort; i++) tabs['5 GEX'].push(libRow(bn('S', i, 8, lanes.sort) + '-GEX', 'Sort', 'GEX', 'gex'));
      for (let i = 0; i < lanes.sort; i++) tabs['5 ADT'].push(libRow(bn('S', i, 8, lanes.sort) + '-ADT', 'Sort', 'ADT', 'csp'));
      if (vdjOn('sorted')) for (let i = 0; i < lanes.sort; i++) tabs['V(D)J'].push(libRow(bn('S', i, 8, lanes.sort) + '-TCR', 'Sort', 'TCR', 'vdj'));
      for (let i = 0; i < lanes.sort; i++) { const b = bn('S', i, 8, lanes.sort); tabs['cDNA'].push(cdnaRow(b + '-P', 'Sort', 'pellet \u2192 GEX' + (vdjOn('sorted') ? '/VDJ' : ''))); tabs['cDNA'].push(cdnaRow(b + '-S', 'Sort', 'supernatant \u2192 CSP')); if (vdjOn('sorted')) tabs['cDNA'].push(cdnaRow(b + '-TCR-c', 'Sort', 'TCR cDNA (intermediate)')); }
    }
    Object.keys(tabs).forEach((t) => { if (!tabs[t].length) delete tabs[t]; });
    let total = 0; Object.keys(tabs).forEach((t) => { total += tabs[t].length; });
    return { tabs: tabs, experimentId: expId, exp: exp, total: total };
  }

  function sendLibraryTubesToRecord() {
    const built = buildLibraryRecordTabs();
    if (!built || !built.total) { alert('Add samples and compute a pooling strategy first.'); return; }
    if (!confirm('Auto-populate the Library Sequencing Record with ' + built.total + ' library/cDNA tubes for \u201c' + built.exp + '\u201d across ' + Object.keys(built.tabs).length + ' tab(s)? Existing rows for this experiment are replaced.')) return;
    fetch('/api/library', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'recordTubes', tabs: built.tabs, experimentId: built.experimentId }) })
      .then((r) => r.json())
      .then((d) => { if (d && d.ok) alert('Populated the Library Sequencing Record \u2014 ' + Object.keys(d.results || {}).map((t) => t + ': ' + d.results[t]).join(', ') + '.'); else alert('Could not write to the record: ' + (d && d.message ? d.message : JSON.stringify(d))); })
      .catch((e) => alert('Library record write failed: ' + e));
  }

  function sendLibraryToSheet() {
    const built = buildLibraryRows();
    if (!built || !built.rows.length) { alert('Add samples and compute a pooling strategy first.'); return; }
    if (!confirm('Add ' + built.rows.length + ' library rows for "' + built.exp + '" to the shared Library Sequencing Record? Existing rows for this experiment will be replaced.')) return;
    fetch('/api/library', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rows: built.rows, experimentId: built.experimentId, replace: true }) })
      .then((r) => r.json())
      .then((d) => { if (d && d.ok) alert('Added ' + d.appended + ' library rows to the record sheet.'); else alert('Could not write to the library record: ' + (d && d.message ? d.message : JSON.stringify(d))); })
      .catch((e) => alert('Library record write failed: ' + e));
  }

  // Post-experiment: record the exact kit boxes / index wells actually used, save
  // to the experiment record, and deduct from those boxes in 10X Kits_All.
  function recordUsageUI(id) {
    const rec = Store.getExperiment(id); if (!rec) return;
    const existing = rec.actualUsage || { items: [], notes: '', deducted: {} };
    // migrate: deducted may be {kitId:{rxns,indexes}} (old) or {kitId:number} (new)
    const baseline = {};   // kitId -> amount already deducted (mutable; advances after each apply)
    Object.keys(existing.deducted || {}).forEach((k) => {
      const v = existing.deducted[k];
      baseline[k] = (typeof v === 'object' && v) ? ((Number(v.rxns) || 0) + (Number(v.indexes) || 0)) : (Number(v) || 0);
    });
    const usedOf = (it) => (it.used != null ? it.used : (it.rxnsUsed != null || it.indexesUsed != null ? Math.max(Number(it.rxnsUsed) || 0, Number(it.indexesUsed) || 0) : ''));
    const rowHtml = (it) => {
      const applied = baseline[it.kitId];
      const badge = (applied != null && applied !== 0) ? '<span class="u-applied" title="already deducted">\u2713 ' + applied + ' used</span>' : '';
      return '<tr>'
        + '<td><input class="u-kit" value="' + esc(it.kitId || '') + '" placeholder="e.g. 1000215-001" /></td>'
        + '<td><input class="u-used" type="number" min="0" value="' + (usedOf(it) === '' ? '' : usedOf(it)) + '" /></td>'
        + '<td class="u-appliedcell">' + badge + '</td>'
        + '<td><button class="btn tiny u-del" title="remove">\u00d7</button></td></tr>';
    };
    const startRows = (existing.items && existing.items.length ? existing.items : [{ kitId: '', used: '' }]);
    const ov = document.createElement('div'); ov.className = 'usage-overlay';
    const bannerHtml = () => (Object.keys(baseline).some((k) => baseline[k]))
      ? '<div class="u-banner" id="uBanner">Already applied to inventory' + (existing.recordedAt ? ' (last on ' + esc(existing.recordedAt.slice(0, 10)) + ')' : '') + '. Saving deducts only the <strong>change</strong> since last save.</div>'
      : '<div id="uBanner"></div>';
    ov.innerHTML = '<div class="usage-modal"><h3>Material usage &mdash; ' + esc(rec.name || '') + (rec.experimentId ? ' <span class="exp-id">' + esc(rec.experimentId) + '</span>' : '') + '</h3>'
      + bannerHtml()
      + '<p class="muted">Enter the exact kit boxes (Kit ID from <strong>10X Kits_All</strong>) and one number for how many <strong>rxns / lanes / index wells</strong> you used from each. Saving deducts the net change from those boxes.</p>'
      + '<table class="usage-tbl"><thead><tr><th>Kit ID (box)</th><th>Rxns / lanes / indexes used</th><th>Applied</th><th></th></tr></thead><tbody id="uBody">' + startRows.map(rowHtml).join('') + '</tbody></table>'
      + '<button class="btn ghost" id="uAdd">+ Add box</button>'
      + '<label style="display:block;margin-top:10px">Notes<textarea id="uNotes" rows="2">' + esc(existing.notes || '') + '</textarea></label>'
      + '<div class="row-actions" style="margin-top:10px"><button class="btn primary" id="uSave">Save &amp; apply changes</button><button class="btn ghost" id="uCancel">Close</button></div>'
      + '<div id="uStatus" class="muted" style="margin-top:8px"></div></div>';
    document.body.appendChild(ov);
    const close = () => { if (ov.parentNode) document.body.removeChild(ov); };
    // refresh the per-row "Applied" badges from the current baseline
    const refreshBadges = () => {
      ov.querySelectorAll('#uBody tr').forEach((tr) => {
        const kit = tr.querySelector('.u-kit').value.trim();
        const applied = baseline[kit];
        tr.querySelector('.u-appliedcell').innerHTML = (applied != null && applied !== 0) ? '<span class="u-applied">\u2713 ' + applied + ' used</span>' : '';
      });
    };
    ov.addEventListener('click', (e) => {
      if (e.target === ov || e.target.id === 'uCancel') { close(); return; }
      if (e.target.id === 'uAdd') { ov.querySelector('#uBody').insertAdjacentHTML('beforeend', rowHtml({ kitId: '', used: '' })); return; }
      if (e.target.classList.contains('u-del')) { const tr = e.target.closest('tr'); if (tr) tr.remove(); return; }
      if (e.target.id === 'uSave') {
        const items = [];
        ov.querySelectorAll('#uBody tr').forEach((tr) => {
          const kit = tr.querySelector('.u-kit').value.trim();
          if (!kit) return;
          items.push({ kitId: kit, used: Number(tr.querySelector('.u-used').value) || 0 });
        });
        const newTotals = {}; items.forEach((it) => { newTotals[it.kitId] = it.used; });
        const kitset = {}; Object.keys(baseline).forEach((k) => { kitset[k] = 1; }); Object.keys(newTotals).forEach((k) => { kitset[k] = 1; });
        const deltas = [];
        Object.keys(kitset).forEach((kit) => {
          const d = (newTotals[kit] || 0) - (baseline[kit] || 0);
          if (d) deltas.push({ kitId: kit, used: d });
        });
        const st = ov.querySelector('#uStatus');
        rec.actualUsage = { items: items, notes: ov.querySelector('#uNotes').value, recordedAt: new Date().toISOString(), deducted: Object.assign({}, baseline) };
        if (!deltas.length) { Store.saveExperiment(rec); st.textContent = 'Saved. No inventory change (nothing new to deduct).'; refreshBadges(); return; }
        st.textContent = 'Saving and applying net change to inventory\u2026';
        const saveBtn = ov.querySelector('#uSave'); saveBtn.disabled = true;
        fetch('/api/inventory', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'deductKitBoxes', items: deltas }) })
          .then((r) => r.json()).then((d) => {
            saveBtn.disabled = false;
            const errs = [];
            (d && d.results ? d.results : []).forEach((res) => {
              if (res.error) { errs.push(res.kitId); return; }
              // advance the baseline for successfully-applied boxes so a second click is a no-op
              if (newTotals[res.kitId] != null) baseline[res.kitId] = newTotals[res.kitId]; else delete baseline[res.kitId];
            });
            rec.actualUsage.deducted = Object.assign({}, baseline); Store.saveExperiment(rec);
            refreshBadges();
            const b = ov.querySelector('#uBanner'); if (b && Object.keys(baseline).some((k) => baseline[k])) b.outerHTML = bannerHtml();
            if (d && d.ok) st.textContent = errs.length ? ('Applied, but these Kit IDs were not found (fix and re-save): ' + errs.join(', ')) : ('Applied. Net change deducted from ' + (d.results || []).length + ' box(es). Clicking Save again now does nothing.');
            else st.textContent = 'Saved to the experiment, but the deduction failed: ' + (d && d.message ? d.message : JSON.stringify(d));
            renderManage();
          })
          .catch((err) => { saveBtn.disabled = false; Store.saveExperiment(rec); st.textContent = 'Saved to the experiment, but the deduction request failed: ' + err; });
      }
    });
  }

  function openExperiment(id) {
    const rec = Store.getExperiment(id);
    if (!rec) return;
    restoreState(rec.state);
    CURRENT_EXP_ID = id; PLAN_STATE_EXP = id;
    try { runComputePooling(false); } catch (e) { /* preview is best-effort */ }
    const res = computeCurrent();
    if (!res.error) renderAllTabs(res);
    updatePlanExpBar();
    flashSaveStatus('Editing \u201c' + (rec.name || 'experiment') + '\u201d. Rebuild + Save to update its numbers.', true);
    selectTop('plan', 'plan');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function openExperimentProtocols(id) {
    const rec = Store.getExperiment(id);
    if (!rec) return;
    restoreState(rec.state);
    CURRENT_EXP_ID = id; PLAN_STATE_EXP = id;
    const res = computeCurrent();
    if (res.error) { alert('Could not build protocols: ' + res.error); return; }
    renderAllTabs(res);
    selectTop('plan', 'protocols');
  }

  // ---- project-level exports ------------------------------------------------
  function withSnapshotExps(project) {
    return Store.experimentsInProject(project).filter((e) => e.snapshot);
  }

  function projectLabel(project) {
    if (project === '__all__') return 'all-experiments';
    return (project || 'unfiled').replace(/[^A-Za-z0-9._-]+/g, '_');
  }

  function projectReagentXlsx(project) {
    const exps = withSnapshotExps(project);
    if (!exps.length) { alert('No saved experiments with computed reagents in this project yet. Open an experiment and Save it after building the plan.'); return; }
    const merged = {};
    exps.forEach((e) => (e.snapshot.reagents || []).forEach((r) => {
      const key = (r.itemId || r.reagent) + '|' + (r.units || '');
      if (!merged[key]) merged[key] = { category: r.category, reagent: r.reagent, itemId: r.itemId || '', units: r.units || '', totalAmount: 0, cost: 0, priced: false, nExp: 0 };
      const m = merged[key];
      if (typeof r.totalAmount === 'number') m.totalAmount += r.totalAmount;
      if (r.total != null) { m.cost += r.total; m.priced = true; }
      m.nExp += 1;
    }));
    const rHeader = ['Category', 'Reagent', 'Item ID', 'Total amount', 'Units', 'Est. cost ($)', '# experiments'];
    const rRows = [rHeader];
    Object.keys(merged).sort((a, b) => (merged[a].category + merged[a].reagent).localeCompare(merged[b].category + merged[b].reagent)).forEach((k) => {
      const m = merged[k];
      rRows.push([m.category, m.reagent, m.itemId, Math.round(m.totalAmount * 1000) / 1000, m.units, m.priced ? Math.round(m.cost * 100) / 100 : '', m.nExp]);
    });

    const cHeader = ['Experiment', 'Project', 'Date', 'Status', 'Samples', 'Pools', 'Est. total ($)'];
    const cRows = [cHeader];
    let grand = 0;
    exps.forEach((e) => {
      const t = e.snapshot.knownTotal || 0; grand += t;
      cRows.push([e.name, e.project || '', e.date || '', e.status || '', e.snapshot.nSamples, e.snapshot.nPools, Math.round(t * 100) / 100]);
    });
    cRows.push([]); cRows.push(['PROJECT TOTAL', '', '', '', '', '', Math.round(grand * 100) / 100]);

    const wb = XLSX.utils.book_new();
    const ws1 = XLSX.utils.aoa_to_sheet(cRows); ws1['!cols'] = [{ wch: 26 }, { wch: 18 }, { wch: 12 }, { wch: 11 }, { wch: 9 }, { wch: 7 }, { wch: 14 }];
    XLSX.utils.book_append_sheet(wb, ws1, 'Cost summary');
    const ws2 = XLSX.utils.aoa_to_sheet(rRows); ws2['!cols'] = [{ wch: 24 }, { wch: 34 }, { wch: 9 }, { wch: 14 }, { wch: 14 }, { wch: 14 }, { wch: 13 }];
    XLSX.utils.book_append_sheet(wb, ws2, 'Reagent totals');
    XLSX.writeFile(wb, 'project_' + projectLabel(project) + '_reagents_cost.xlsx');
  }

  function projectBatchXlsx(project) {
    const exps = withSnapshotExps(project);
    if (!exps.length) { alert('No saved experiments with computed batches in this project yet.'); return; }
    const customSet = [];
    exps.forEach((e) => (e.snapshot.customCols || []).forEach((c) => { if (customSet.indexOf(c) === -1) customSet.push(c); }));
    const header = ['Experiment', 'Date', 'Status', 'Batch (genetic pool)', 'HTO', 'Loading super-pool', 'Sample ID', 'Patient ID', 'Lineage'].concat(customSet);
    const rows = [header];
    exps.forEach((e) => (e.snapshot.batches || []).forEach((b) => b.samples.forEach((s) => {
      rows.push([e.name, e.date || '', e.status || '', b.pool, b.hto, b.superPool, s.sampleId, s.patientId, s.lineage]
        .concat(customSet.map((c) => (s.confounders && s.confounders[c]) || '')));
    })));
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [{ wch: 24 }, { wch: 12 }, { wch: 10 }, { wch: 18 }, { wch: 8 }, { wch: 16 }, { wch: 20 }, { wch: 12 }, { wch: 12 }].concat(customSet.map(() => ({ wch: 14 })));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Batches & samples');
    XLSX.writeFile(wb, 'project_' + projectLabel(project) + '_batches_samples.xlsx');
  }

  // ---- whole-project summary workbook ---------------------------------------
  const projLanes = (s) => { const L = { unsort: 0, asap: 0, sort: 0 }; (s.laneBreakdown || []).forEach((l) => { if (l.chem === 'asap') L.asap += l.lanes || 0; else if (l.population === 'sorted') L.sort += l.lanes || 0; else if (l.population === 'unsorted' && l.laneChem === "5'") L.unsort += l.lanes || 0; }); return L; };
  const projArmVdj = (s) => { const v = {}; (s.laneBreakdown || []).forEach((l) => { if (l.vdj) { if (l.population === 'sorted') v.sort = true; else if (l.chem !== 'asap') v.unsort = true; } }); return v; };

  function buildProjectWb(project) {
    const exps = withSnapshotExps(project);
    const proj = Store.allProjects().find((p) => p.name === project);
    const abbrev = (proj && proj.abbreviation) || '';
    const XL = window.XLSXStyle || XLSX;   // style-capable build for header colors
    const wb = XL.utils.book_new();
    const addSheet = (name, aoa, cols) => { const ws = XL.utils.aoa_to_sheet(aoa); if (cols) ws['!cols'] = cols; XL.utils.book_append_sheet(wb, ws, name); return ws; };

    // 1) Overview
    let totalSamples = 0, totalCost = 0; const dates = []; const statusCount = {}; const modSet = {};
    exps.forEach((e) => { const s = e.snapshot; totalSamples += s.nSamples || 0; totalCost += s.knownTotal || 0; if (e.date) dates.push(e.date); statusCount[e.status || 'planned'] = (statusCount[e.status || 'planned'] || 0) + 1; (s.modalities || []).forEach((m) => { modSet[m] = 1; }); });
    dates.sort();
    const ov = [['PROJECT SUMMARY'], [],
      ['Project', project], ['Abbreviation', abbrev], ['Owner', (proj && proj.owner) || ''], ['Generated', new Date().toISOString().slice(0, 10)], [],
      ['# experiments', exps.length], ['Total samples (all experiments)', totalSamples], ['Estimated total cost ($)', Math.round(totalCost * 100) / 100],
      ['Date range', dates.length ? (dates[0] + ' \u2192 ' + dates[dates.length - 1]) : '\u2014'],
      ['Modalities used', Object.keys(modSet).join(', ') || '\u2014'], [], ['Experiments by status']];
    Object.keys(statusCount).forEach((k) => ov.push([k, statusCount[k]]));
    addSheet('Overview', ov, [{ wch: 32 }, { wch: 40 }]);

    // 2) Experiments
    const eHdr = ['Experiment_ID', 'Experiment', 'Date', 'Scheduled', 'Status', 'Samples', 'Pools', 'Arms', 'Modalities', 'Est. cost ($)', 'Unsort lanes', 'ASAP lanes', 'Sort lanes'];
    const eRows = [eHdr];
    exps.forEach((e) => { const s = e.snapshot; const L = projLanes(s); eRows.push([e.experimentId || '', e.name, e.date || '', e.scheduledAt ? String(e.scheduledAt).slice(0, 10) : '', e.status || '', s.nSamples, s.nPools, (s.arms || []).join(', '), (s.modalities || []).join(', '), Math.round((s.knownTotal || 0) * 100) / 100, L.unsort, L.asap, L.sort]); });
    eRows.push([]); eRows.push(['TOTAL', '', '', '', '', totalSamples, '', '', '', Math.round(totalCost * 100) / 100]);
    addSheet('Experiments', eRows, [{ wch: 14 }, { wch: 24 }, { wch: 12 }, { wch: 11 }, { wch: 10 }, { wch: 8 }, { wch: 7 }, { wch: 18 }, { wch: 24 }, { wch: 13 }, { wch: 11 }, { wch: 10 }, { wch: 9 }]);

    // 3) Samples & pools (every sample across the project)
    const customSet = [];
    exps.forEach((e) => (e.snapshot.customCols || []).forEach((c) => { if (customSet.indexOf(c) === -1) customSet.push(c); }));
    const sHdr = ['Experiment_ID', 'Experiment', 'Sample ID', 'Patient ID', 'Lineage', 'Genetic pool', 'HTO', 'Loading super-pool'].concat(customSet);
    const sRows = [sHdr];
    exps.forEach((e) => (e.snapshot.batches || []).forEach((b) => b.samples.forEach((sm) => {
      sRows.push([e.experimentId || '', e.name, sm.sampleId, sm.patientId, sm.lineage, b.pool, b.hto, b.superPool].concat(customSet.map((c) => (sm.confounders && sm.confounders[c]) || '')));
    })));
    addSheet('Samples & pools', sRows, [{ wch: 14 }, { wch: 22 }, { wch: 20 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 8 }, { wch: 16 }].concat(customSet.map(() => ({ wch: 14 }))));

    // 3b) Project_Samples — the uploaded, uniform vial-level metadata + batch assignment
    //     (from the project batch plan built on the Create batch plan tab).
    try {
      const bp = readBatchPlan(project);
      if (bp && bp.samples && bp.samples.length) {
        const idf = bp.idField || 'sample_id';
        const asg = (bp.plan && bp.plan.assignment) || {};
        const psCols = Object.keys(bp.samples[0] || {});
        // sample_id -> genetic pool, from the computed pooling in each experiment snapshot
        const poolBySample = {};
        exps.forEach((e) => ((e.snapshot && e.snapshot.batches) || []).forEach((b) => (b.samples || []).forEach((sm) => { if (sm && sm.sampleId != null) poolBySample[String(sm.sampleId)] = b.pool; })));
        const outCols = psCols.concat(['batch_id', 'genetic_pool_id']);
        const psRows = bp.samples.map((s) => { const sid = s[idf]; return psCols.map((c) => (s[c] == null ? '' : s[c])).concat([asg[sid] != null ? asg[sid] : '', poolBySample[String(sid)] != null ? poolBySample[String(sid)] : '']); });
        const psWs = addSheet('Project_Samples', [outCols].concat(psRows), outCols.map(() => ({ wch: 16 })));
        styleHeaderRow(XL, psWs, outCols, true);   // tiered template colors
      }
    } catch (e) { /* no batch plan uploaded */ }

    // 4) Cost by experiment
    const cHdr = ['Experiment_ID', 'Experiment', 'Date', 'Status', 'Samples', 'Pools', 'Est. cost ($)'];
    const cRows = [cHdr];
    exps.forEach((e) => cRows.push([e.experimentId || '', e.name, e.date || '', e.status || '', e.snapshot.nSamples, e.snapshot.nPools, Math.round((e.snapshot.knownTotal || 0) * 100) / 100]));
    cRows.push([]); cRows.push(['PROJECT TOTAL', '', '', '', '', '', Math.round(totalCost * 100) / 100]);
    addSheet('Cost by experiment', cRows, [{ wch: 14 }, { wch: 24 }, { wch: 12 }, { wch: 10 }, { wch: 9 }, { wch: 7 }, { wch: 14 }]);

    // 5) Reagent totals (merged across experiments)
    const merged = {};
    exps.forEach((e) => (e.snapshot.reagents || []).forEach((r) => {
      const key = (r.itemId || r.reagent) + '|' + (r.units || '');
      if (!merged[key]) merged[key] = { category: r.category, reagent: r.reagent, itemId: r.itemId || '', units: r.units || '', totalAmount: 0, cost: 0, priced: false, nExp: 0 };
      const m = merged[key];
      if (typeof r.totalAmount === 'number') m.totalAmount += r.totalAmount;
      if (r.total != null) { m.cost += r.total; m.priced = true; }
      m.nExp += 1;
    }));
    const rRows = [['Category', 'Reagent', 'Item ID', 'Total amount', 'Units', 'Est. cost ($)', '# experiments']];
    Object.keys(merged).sort((a, b) => (merged[a].category + merged[a].reagent).localeCompare(merged[b].category + merged[b].reagent)).forEach((k) => {
      const m = merged[k]; rRows.push([m.category, m.reagent, m.itemId, Math.round(m.totalAmount * 1000) / 1000, m.units, m.priced ? Math.round(m.cost * 100) / 100 : '', m.nExp]);
    });
    addSheet('Reagent totals', rRows, [{ wch: 24 }, { wch: 34 }, { wch: 10 }, { wch: 14 }, { wch: 14 }, { wch: 13 }, { wch: 13 }]);

    // 6) Libraries & cDNA generated
    const libRows = [['Experiment_ID', 'Experiment', 'Type', 'Modality', 'Count (lanes)']];
    exps.forEach((e) => { const s = e.snapshot; const L = projLanes(s); const v = projArmVdj(s);
      const add = (type, mod, n) => { if (n > 0) libRows.push([e.experimentId || '', e.name, type, mod, n]); };
      if (L.unsort) { add("5' GEX library", 'Unsort', L.unsort); add('ADT library', 'Unsort', L.unsort); if (v.unsort) { add('TCR library', 'Unsort', L.unsort); add('BCR library', 'Unsort', L.unsort); } add('cDNA \u2013 pellet', 'Unsort', L.unsort); add('cDNA \u2013 supernatant', 'Unsort', L.unsort); }
      if (L.asap) { add('ATAC library', 'ASAP', L.asap); add('ADT library', 'ASAP', L.asap); add('HTO library', 'ASAP', L.asap); add('cDNA \u2013 transposed', 'ASAP', L.asap); }
      if (L.sort) { add("5' GEX library", 'Sort', L.sort); add('ADT library', 'Sort', L.sort); if (v.sort) add('TCR library', 'Sort', L.sort); add('cDNA \u2013 pellet', 'Sort', L.sort); add('cDNA \u2013 supernatant', 'Sort', L.sort); }
    });
    addSheet('Libraries & cDNA', libRows, [{ wch: 14 }, { wch: 24 }, { wch: 22 }, { wch: 10 }, { wch: 13 }]);

    // 7) Scheduling
    const schHdr = ['Experiment_ID', 'Experiment', 'Planned date', 'Scheduled to calendar', 'Batch', 'Status'];
    const schRows = [schHdr];
    exps.forEach((e) => schRows.push([e.experimentId || '', e.name, e.date || '', e.scheduledAt ? String(e.scheduledAt).slice(0, 10) : '\u2014', e.batchRef ? ('batch ' + e.batchRef) : '\u2014', e.status || '']));
    addSheet('Scheduling', schRows, [{ wch: 14 }, { wch: 24 }, { wch: 13 }, { wch: 18 }, { wch: 10 }, { wch: 10 }]);

    // 8) Materials used (actual kit boxes deducted)
    const muRows = [['Experiment_ID', 'Experiment', 'Kit ID (box)', 'Rxns / indexes used', 'Recorded']];
    exps.forEach((e) => { const u = e.actualUsage; if (u && u.deducted) Object.keys(u.deducted).forEach((kit) => {
      const d = u.deducted[kit]; const amt = (typeof d === 'object' && d) ? ((d.rxns || 0) + (d.indexes || 0)) : d;
      if (amt) muRows.push([e.experimentId || '', e.name, kit, amt, u.recordedAt ? u.recordedAt.slice(0, 10) : '']);
    }); });
    if (muRows.length === 1) muRows.push(['\u2014', 'No material usage logged yet', '', '', '']);
    addSheet('Materials used', muRows, [{ wch: 14 }, { wch: 24 }, { wch: 16 }, { wch: 16 }, { wch: 12 }]);

    // 9) Per-modality lane / library rollup (across the whole project)
    const roll = { unsort: { lanes: 0, GEX: 0, ADT: 0, TCR: 0, BCR: 0, cDNA: 0 }, asap: { lanes: 0, ATAC: 0, ADT: 0, HTO: 0, cDNA: 0 }, sort: { lanes: 0, GEX: 0, ADT: 0, TCR: 0, cDNA: 0 } };
    exps.forEach((e) => { const L = projLanes(e.snapshot); const v = projArmVdj(e.snapshot);
      roll.unsort.lanes += L.unsort; roll.unsort.GEX += L.unsort; roll.unsort.ADT += L.unsort; if (v.unsort) { roll.unsort.TCR += L.unsort; roll.unsort.BCR += L.unsort; } roll.unsort.cDNA += L.unsort * 2;
      roll.asap.lanes += L.asap; roll.asap.ATAC += L.asap; roll.asap.ADT += L.asap; roll.asap.HTO += L.asap; roll.asap.cDNA += L.asap;
      roll.sort.lanes += L.sort; roll.sort.GEX += L.sort; roll.sort.ADT += L.sort; if (v.sort) roll.sort.TCR += L.sort; roll.sort.cDNA += L.sort * 2;
    });
    const rollRows = [['Modality', 'Total lanes', 'GEX libs', 'ADT libs', 'ATAC libs', 'HTO libs', 'TCR libs', 'BCR libs', 'cDNA tubes'],
      ["Unsort 5'", roll.unsort.lanes, roll.unsort.GEX, roll.unsort.ADT, '', '', roll.unsort.TCR, roll.unsort.BCR, roll.unsort.cDNA],
      ['ASAP', roll.asap.lanes, '', roll.asap.ADT, roll.asap.ATAC, roll.asap.HTO, '', '', roll.asap.cDNA],
      ["Sort 5'", roll.sort.lanes, roll.sort.GEX, roll.sort.ADT, '', '', roll.sort.TCR, '', roll.sort.cDNA]];
    const totLibs = roll.unsort.GEX + roll.unsort.ADT + roll.unsort.TCR + roll.unsort.BCR + roll.asap.ATAC + roll.asap.ADT + roll.asap.HTO + roll.sort.GEX + roll.sort.ADT + roll.sort.TCR;
    rollRows.push([]); rollRows.push(['TOTAL lanes', roll.unsort.lanes + roll.asap.lanes + roll.sort.lanes, 'TOTAL libraries', totLibs]);
    addSheet('Modality rollup', rollRows, [{ wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 13 }, { wch: 11 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 11 }]);

    // 10) Consolidated index usage (which index kits/wells the project consumes)
    const idxAgg = {}; const order = [];
    const addIdx = (type, cat, n) => { if (n <= 0) return; if (!idxAgg[type]) { idxAgg[type] = { cat: cat, count: 0 }; order.push(type); } idxAgg[type].count += n; };
    exps.forEach((e) => { const L = projLanes(e.snapshot); const v = projArmVdj(e.snapshot);
      addIdx('Dual Index TT Set A \u2014 GEX', '1000215', L.unsort + L.sort);
      addIdx('Dual Index TN Set A \u2014 CSP/ADT', '1000250', L.unsort + L.sort);
      if (v.unsort) addIdx('Dual Index TT Set A \u2014 V(D)J', '1000215', L.unsort * 2);
      if (v.sort) addIdx('Dual Index TT Set A \u2014 V(D)J', '1000215', L.sort);
      addIdx('Single Index N Set A \u2014 ATAC', '1000212', L.asap);
      addIdx('RPI oligos \u2014 ASAP ADT', 'OL016\u2013031', L.asap);
      addIdx('D7xx oligos \u2014 ASAP HTO', 'OL004\u2013015', L.asap);
    });
    const idxRows = [['Index type (kit)', 'Catalog #', 'Indexes / wells needed (planned)']];
    order.forEach((t) => idxRows.push([t, idxAgg[t].cat, idxAgg[t].count]));
    if (order.length === 0) idxRows.push(['\u2014 no indexed libraries yet \u2014', '', '']);
    addSheet('Index usage', idxRows, [{ wch: 34 }, { wch: 14 }, { wch: 30 }]);

    // 11) Project timeline (experiments in date order)
    const dated = exps.filter((e) => e.date).slice().sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const undated = exps.filter((e) => !e.date);
    const tlRows = [['Date', 'Experiment_ID', 'Experiment', 'Status', 'Samples', 'Modalities', 'Scheduled to calendar']];
    dated.forEach((e) => tlRows.push([e.date, e.experimentId || '', e.name, e.status || '', e.snapshot.nSamples, (e.snapshot.modalities || []).join(', '), e.scheduledAt ? String(e.scheduledAt).slice(0, 10) : '']));
    undated.forEach((e) => tlRows.push(['(no date set)', e.experimentId || '', e.name, e.status || '', e.snapshot.nSamples, (e.snapshot.modalities || []).join(', '), '']));
    addSheet('Timeline', tlRows, [{ wch: 13 }, { wch: 14 }, { wch: 24 }, { wch: 10 }, { wch: 8 }, { wch: 26 }, { wch: 18 }]);

    return wb;
  }

  function downloadProjectSummary(project) {
    if (!withSnapshotExps(project).length) { alert('No saved experiments with computed plans in this project yet.'); return; }
    (window.XLSXStyle||XLSX).writeFile(buildProjectWb(project), 'project_' + projectLabel(project) + '_summary.xlsx');
  }

  async function exportProjectSummaryToDrive(project) {
    if (!withSnapshotExps(project).length) { alert('No saved experiments with computed plans in this project yet.'); return; }
    if (!confirm('This will save the Project summary to Drive, OVERWRITING the current copy in the project folder. Continue?')) return;
    try {
      const path = await driveApi({ action: 'ensurePath', project: project });
      if (!path || !path.projectId) { alert('Could not reach the project\u2019s Drive folder.'); return; }
      const res = await driveApi({ action: 'upload', name: 'Project summary', folderId: path.projectId,
        base64: (window.XLSXStyle||XLSX).write(buildProjectWb(project), { bookType: 'xlsx', type: 'base64' }), sourceMime: XLSX_MIME, targetMime: GSHEET_MIME });
      if (res && res.id) { const pr = Store.allProjects().find((p) => p.name === project); if (pr) { pr.projectSummaryFileId = res.id; Store.saveProject(pr); } alert('Project summary saved to the project\u2019s Drive folder.'); renderManage(); }
      else alert('Upload failed: ' + JSON.stringify(res));
    } catch (e) { alert('Project summary export failed: ' + e); }
  }

  // ---- per-experiment workbook (pooling + reagents + pricing + summary) ------
  // ---- Drive export ---------------------------------------------------------
  const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const GSHEET_MIME = 'application/vnd.google-apps.spreadsheet';
  const HTML_MIME = 'text/html';
  const GDOC_MIME = 'application/vnd.google-apps.document';
  const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

  function wbBase64(wb) { return XLSX.write(wb, { bookType: 'xlsx', type: 'base64' }); }
  function htmlBase64(html) { return btoa(unescape(encodeURIComponent(html))); }
  // Google Docs conversion ignores CSS classes/stylesheets and only honours inline
  // styles, so inject an inline colored bar (a shaded 1-cell table, which converts
  // reliably) + a tinted header at the top of each protocol section for the Doc.
  function inlineProtocolColors(html) {
    // Google Docs' HTML importer discards most class-based CSS. Build a clean
    // inline-styled copy instead so the Drive document keeps the same visual
    // hierarchy as the on-screen/Word packet without touching protocol text.
    const accent = { blue: '#4472C4', green: '#70AD47', purple: '#7030A0', orange: '#ED7D31', yellow: '#F6B000', pink: '#CE46BE', slate: '#64748B' };
    const tint = { blue: '#CDE9F3', green: '#E2EFD9', purple: '#DDC8FF', orange: '#FBE4D5', yellow: '#FFF2CC', pink: '#F4D7EE', slate: '#EEF1F5' };
    const root = document.createElement('div');
    root.innerHTML = html;
    const css = (el, rules) => {
      if (!el) return;
      const prev = el.getAttribute('style');
      el.setAttribute('style', (prev ? prev.replace(/;?\s*$/, ';') : '') + rules);
    };

    const pages = Array.from(root.querySelectorAll('.protocol-page'));
    pages.forEach((page, pi) => {
      const cls = Array.from(page.classList).find((c) => /^pp-(blue|green|purple|orange|yellow|pink|slate)$/.test(c));
      const color = cls ? cls.slice(3) : (page.classList.contains('cover') ? 'slate' : 'blue');
      const ac = accent[color] || accent.slate, ti = tint[color] || tint.slate;
      css(page, 'font-family:Arial,Calibri,sans-serif;font-size:10.5pt;line-height:1.35;color:#1F2B3A;margin:0;padding:0;');
      if (pi > 0) {
        // Keep the page break as its own block before the section. This mirrors
        // the original export approach and is more reliably honored by the
        // Drive HTML->Docs converter than a break attached to a table/article.
        const pageBreak = document.createElement('div');
        pageBreak.innerHTML = '&nbsp;';
        pageBreak.setAttribute('style', 'page-break-before:always;break-before:page;height:0;line-height:0;font-size:1pt;margin:0;padding:0;');
        page.parentNode.insertBefore(pageBreak, page);
      }

      // A one-cell table survives Google Docs conversion much more reliably than
      // CSS borders and gives every modality a physical-page navigation bar.
      const bar = document.createElement('table');
      bar.className = 'sop-color-bar';
      bar.setAttribute('style', 'width:100%;border-collapse:collapse;margin:0 0 5pt 0;');
      const br = bar.insertRow(); const bc = br.insertCell();
      bc.innerHTML = '&nbsp;';
      bc.setAttribute('style', 'background-color:' + ac + ';height:10pt;line-height:10pt;font-size:1pt;border:0;padding:0;');
      page.insertBefore(bar, page.firstChild);

      // Use another one-cell table for the tinted section header: table-cell
      // shading is retained by the Drive HTML->Docs converter.
      const head = page.querySelector('.pp-head');
      if (head) {
        const ht = document.createElement('table'); ht.className = 'sop-head-table';
        ht.setAttribute('style', 'width:100%;border-collapse:collapse;margin:0 0 9pt 0;');
        const hr = ht.insertRow(); const hc = hr.insertCell();
        hc.setAttribute('style', 'background-color:' + ti + ';border:0;border-bottom:2pt solid ' + ac + ';padding:7pt 9pt;vertical-align:middle;');
        while (head.firstChild) hc.appendChild(head.firstChild);
        head.parentNode.replaceChild(ht, head);
        const no = hc.querySelector('.pp-no');
        css(no, 'display:block;color:' + ac + ';font-weight:bold;font-size:9pt;margin:0 0 2pt 0;');
        const h2 = hc.querySelector('h2');
        css(h2, 'font-family:Arial,Calibri,sans-serif;font-size:16pt;line-height:1.18;color:#1F2B3A;font-weight:bold;margin:0;');
      }

      page.querySelectorAll('h3').forEach((el) => css(el, 'font-size:13pt;color:#2F5C8F;margin:9pt 0 4pt;font-weight:bold;'));
      page.querySelectorAll('h4').forEach((el) => css(el, 'font-size:11.5pt;color:#2F5C8F;margin:8pt 0 3pt;font-weight:bold;'));
      page.querySelectorAll('h5').forEach((el) => css(el, 'font-size:10.5pt;color:#2F5C8F;margin:6pt 0 3pt;font-weight:bold;'));
      page.querySelectorAll('p').forEach((el) => css(el, 'margin:4pt 0;line-height:1.4;'));
      page.querySelectorAll('ol,ul').forEach((el) => css(el, 'margin:4pt 0 8pt 18pt;padding-left:10pt;'));
      page.querySelectorAll('li').forEach((el) => css(el, 'margin:3pt 0;line-height:1.38;'));
      page.querySelectorAll('.pp-meta').forEach((el) => css(el, 'background-color:#F2F2F2;border:1px solid #D9DEE5;padding:5pt 7pt;color:#5A6570;font-size:9pt;margin:0 0 9pt 0;'));
      page.querySelectorAll('.pp-source,.who,.muted').forEach((el) => css(el, 'color:#5A6570;font-size:9pt;'));
      page.querySelectorAll('.recipe-box').forEach((el) => css(el, 'background-color:#FAFCFF;border:1px solid #D9E2F3;border-left:4px solid ' + ac + ';padding:7pt 9pt;margin:8pt 0;'));
      page.querySelectorAll('.sop-tip').forEach((el) => css(el, 'background-color:#FFF7E6;border:1px solid #F3D891;border-left:4px solid #EDB000;padding:7pt 9pt;margin:8pt 0;color:#5F4A18;'));
      page.querySelectorAll('.flow-holder,svg,img').forEach((el) => css(el, 'max-width:100%;'));

      page.querySelectorAll('table:not(.sop-color-bar):not(.sop-head-table)').forEach((tbl) => {
        css(tbl, 'width:100%;border-collapse:collapse;margin:6pt 0 9pt;');
        tbl.querySelectorAll('th').forEach((th) => css(th, 'background-color:#F2F2F2;border:1px solid #B7C0CC;padding:5pt 6pt;text-align:left;vertical-align:middle;font-size:9.5pt;font-weight:bold;'));
        tbl.querySelectorAll('td').forEach((td) => css(td, 'border:1px solid #B7C0CC;padding:5pt 6pt;text-align:left;vertical-align:top;font-size:9.5pt;'));
        tbl.querySelectorAll('.num').forEach((td) => css(td, 'text-align:right;white-space:nowrap;'));
      });

      // Browser checkboxes do not survive HTML->Google Docs consistently; a
      // printed ballot box preserves the checklist without altering any wording.
      page.querySelectorAll('input.stepchk').forEach((cb) => {
        const box = document.createElement('span'); box.textContent = '\u2610\u00a0\u00a0';
        css(box, 'font-family:Arial,sans-serif;'); cb.parentNode.replaceChild(box, cb);
      });
    });
    return root.innerHTML;
  }

  function driveApi(payload) {
    return fetch('/api/drive', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }).then((r) => r.json());
  }

  // Auto-export a built experiment's artifacts to its Drive folder as native
  // Google files. Fire-and-forget from the build; logs but never blocks the UI.
  async function exportExperimentToDrive(rec, opts) {
    try {
      if (!rec || !rec.snapshot) return;
      const project = rec.project || 'Unfiled';
      const path = await driveApi({ action: 'ensurePath', project: project, experiment: rec.name || 'Experiment' });
      if (!path || !path.ok || !path.experimentId) { console.warn('[drive] ensurePath failed', path); return; }
      if (rec.driveFolderId !== path.experimentId) {
        rec.driveFolderId = path.experimentId; rec.driveProjectId = path.projectId; Store.saveExperiment(rec);
      }
      // Building updates the working version in place; an explicit regenerate/export
      // (opts.newVersion) creates a new, preserved version. First-ever export = v1.
      const expId = (rec.experimentId || projectLabel(rec.name || 'experiment'));
      rec.materialVersions = rec.materialVersions || [];
      const makeNew = (opts && opts.newVersion) || !rec.materialVersions.length;
      let version, vFolderId, folderName;
      if (makeNew) {
        version = rec.materialVersions.length + 1;
        folderName = sanitizeName(expId + '_v' + version);
        const vpath = await driveApi({ action: 'ensurePath', parentId: path.experimentId, subPath: [folderName] });
        vFolderId = (vpath && vpath.subId) || path.experimentId;
      } else {
        const cur = rec.materialVersions[rec.materialVersions.length - 1];
        version = cur.version; vFolderId = cur.folderId; folderName = cur.folder;
      }
      const pfx = expId + '_v' + version + ' ';   // versioned file-name prefix
      const files = {};
      // Experiment summary (Summary + Pooling + Reagents + Pricing) -> Google Sheet
      const sumRes = await driveApi({ action: 'upload', name: pfx + 'Experiment summary', folderId: vFolderId,
        base64: wbBase64(buildExperimentWb(rec)), sourceMime: XLSX_MIME, targetMime: GSHEET_MIME });
      files.summary = (sumRes && sumRes.id) || null;
      // Protocol documents: Simplified protocol (Google Doc) + Full SOP (native .docx),
      // both built from the SAME generators as the on-page download buttons so Drive
      // always matches what you'd download.
      let protoRes = null, fullRes = null;
      const planForSop = PROTOCOL_PLAN || (rec && rec.snapshot && rec.snapshot.plan) || null;
      try {
        if (planForSop && typeof buildSopHtml === 'function') {
          const simpHtml = buildSopHtml(planForSop);
          protoRes = await driveApi({ action: 'upload', name: pfx + 'Protocol (simplified)', folderId: vFolderId,
            base64: htmlBase64(simpHtml), sourceMime: HTML_MIME, targetMime: GDOC_MIME });
        }
      } catch (e) { /* simplified upload best-effort */ }
      try {
        const zip = planForSop ? await fillFullSopZip(planForSop) : null;
        if (zip) {
          const b64 = await zip.generateAsync({ type: 'base64' });
          fullRes = await driveApi({ action: 'upload', name: pfx + 'Full SOP', folderId: vFolderId,
            base64: b64, sourceMime: DOCX_MIME, targetMime: DOCX_MIME });   // keep native .docx (exact formatting)
        }
      } catch (e) { /* full SOP upload best-effort */ }
      files.protocol = (protoRes && protoRes.id) || null;
      files.protocolFull = (fullRes && fullRes.id) || null;
      // Tube labels + Library record -> Google Sheets
      const labelsBuilt = buildTubeLabelsWb();
      if (labelsBuilt) {
        const labRes = await driveApi({ action: 'upload', name: pfx + 'Tube labels', folderId: vFolderId,
          base64: wbBase64(labelsBuilt.wb), sourceMime: XLSX_MIME, targetMime: GSHEET_MIME });
        if (labRes && labRes.id) files.labels = labRes.id;
      }
      const libBuilt = buildLibraryRecordWb();
      if (libBuilt) {
        const libRes = await driveApi({ action: 'upload', name: pfx + 'Library record', folderId: vFolderId,
          base64: wbBase64(libBuilt.wb), sourceMime: XLSX_MIME, targetMime: GSHEET_MIME });
        if (libRes && libRes.id) files.library = libRes.id;
      }
      // record (or update) the version; the most recent is the active one
      const entry = { version: version, folder: folderName, folderId: vFolderId, createdAt: new Date().toISOString().slice(0, 16).replace('T', ' '), files: files };
      if (makeNew) rec.materialVersions.push(entry); else rec.materialVersions[rec.materialVersions.length - 1] = entry;
      rec.currentVersion = version;
      rec.driveFiles = Object.assign({}, files);
      Store.saveExperiment(rec);
      console.log('[drive] exported v' + version, project + '/' + (rec.name || 'Experiment'));
    } catch (e) { console.warn('[drive] export error', e); }
  }

  // Write each item's reserved-across-experiments total into the inventory
  // sheet's "Reserved (experiments)" column (drives the Stock-check colouring).
  // Debounced so a burst of changes results in one write.
  let _reservedTimer = null;
  function pushReservedToSheet() {
    clearTimeout(_reservedTimer);
    _reservedTimer = setTimeout(() => {
      try {
        const st = computeInventoryState();
        const map = {};
        (st.items || []).forEach((i) => { map[i.id] = Math.round((i.reserved || 0) * 1000) / 1000; });
        fetch('/api/inventory', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'setReserved', reserved: map }) })
          .then((r) => { if (!r.ok) console.warn('[inventory] reserved write-back', r.status); })
          .catch((e) => console.warn('[inventory] reserved write-back error', e));
      } catch (e) { console.warn('[inventory] reserved compute error', e); }
    }, 400);
  }

  function experimentWorkbookXlsx(id) {
    const rec = Store.getExperiment(id);
    if (!rec || !rec.snapshot) { alert('Open this experiment and Save it after building the plan, then export.'); return; }
    XLSX.writeFile(buildExperimentWb(rec), 'experiment_' + projectLabel(rec.name) + '.xlsx');
  }
  function buildExperimentWb(rec) {
    const s = rec.snapshot;
    const wb = XLSX.utils.book_new();

    const summary = [
      ['Experiment', rec.name], ['Project', rec.project || ''], ['Date', rec.date || ''], ['Planned by', rec.plannedBy || ''], ['Status', rec.status || ''],
      [], ['Samples', s.nSamples], ['Genetic pools', s.nPools], ['Modalities', (s.modalities || []).join(', ')],
      ['Arms', (s.arms || []).join(', ')], ['Estimated total ($)', s.knownTotal != null ? Math.round(s.knownTotal * 100) / 100 : '']
    ];
    if ((s.warnings || []).length) { summary.push([]); summary.push(['Notes']); s.warnings.forEach((w) => summary.push(['', w])); }
    const wsS = XLSX.utils.aoa_to_sheet(summary); wsS['!cols'] = [{ wch: 20 }, { wch: 70 }];
    XLSX.utils.book_append_sheet(wb, wsS, 'Summary');

    const cc = s.customCols || [];
    const pHeader = ['Sample ID', 'Patient ID', 'Lineage'].concat(cc, ['Genetic Pool', 'HTO', 'Loading Super-Pool']);
    const pRows = [pHeader];
    (s.batches || []).forEach((b) => b.samples.forEach((sm) => {
      pRows.push([sm.sampleId, sm.patientId, sm.lineage].concat(cc.map((c) => (sm.confounders && sm.confounders[c]) || ''), [b.pool, b.hto, b.superPool]));
    }));
    const wsP = XLSX.utils.aoa_to_sheet(pRows);
    XLSX.utils.book_append_sheet(wb, wsP, 'Pooling');

    const rHeader = ['Category', 'Reagent', 'Item ID', 'Total amount', 'Units', 'Order quantity', 'Scope', 'Est. cost ($)', 'Notes'];
    const rRows = [rHeader];
    (s.reagents || []).forEach((r) => rRows.push([r.category, r.reagent, r.itemId, r.totalAmount, r.units,
      r.quantity != null ? (r.quantity + ' ' + (r.quantityUnit || '')) : '', r.scope, r.total == null ? '' : r.total, r.note || '']));
    const wsR = XLSX.utils.aoa_to_sheet(rRows); wsR['!cols'] = [{ wch: 24 }, { wch: 32 }, { wch: 9 }, { wch: 12 }, { wch: 14 }, { wch: 22 }, { wch: 20 }, { wch: 12 }, { wch: 50 }];
    XLSX.utils.book_append_sheet(wb, wsR, 'Reagents');

    const priceHeader = ['Category', 'Item', 'Item ID', 'Qty / amount', 'Unit', 'Unit cost ($)', 'Total ($)'];
    const priceRows = [priceHeader];
    (s.lineItems || []).forEach((li) => priceRows.push([li.category, li.label, li.itemId,
      li.isReagent ? li.totalAmount : li.qty, li.isReagent ? li.units : li.unit, li.unitCost == null ? '' : li.unitCost, li.total == null ? '' : li.total]));
    priceRows.push([]); priceRows.push(['', '', '', '', '', 'TOTAL', s.knownTotal != null ? Math.round(s.knownTotal * 100) / 100 : '']);
    const wsC = XLSX.utils.aoa_to_sheet(priceRows); wsC['!cols'] = [{ wch: 24 }, { wch: 34 }, { wch: 9 }, { wch: 13 }, { wch: 12 }, { wch: 13 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, wsC, 'Pricing');

    // ---- lanes per arm from the snapshot -----------------------------------
    const lanes = { unsort: 0, asap: 0, sort: 0 };
    (s.laneBreakdown || []).forEach((l) => {
      if (l.chem === 'asap') lanes.asap += (l.lanes || 0);
      else if (l.population === 'sorted') lanes.sort += (l.lanes || 0);
      else if (l.population === 'unsorted' && l.laneChem === "5'") lanes.unsort += (l.lanes || 0);
    });
    const armVdj = {};
    (s.laneBreakdown || []).forEach((l) => { if (l.vdj) { if (l.population === 'sorted') armVdj.sort = true; else if (l.chem !== 'asap') armVdj.unsort = true; } });

    // ---- Samples tab (storage metadata + pool assignment) ------------------
    const sampHeader = ['Sample #', 'Sample ID (for experiment)', 'Pool (assigned)', 'Room', 'Freezer', 'Rack', 'Box', 'Position', 'Donor ID', 'Type', 'Source', 'Collection Date', 'Isolation Date', 'Vol (ml)', 'Lineage'].concat(cc);
    const sampRows = [['How to use: metadata about each sample + storage details, for retrieving samples on batch day.'], [], sampHeader];
    let sIx = 0;
    (s.batches || []).forEach((b) => b.samples.forEach((sm) => {
      sIx += 1;
      sampRows.push([sIx, sm.sampleId, b.pool, '', '', '', '', '', sm.patientId || '', '', '', '', '', '', sm.lineage || ''].concat(cc.map((c) => (sm.confounders && sm.confounders[c]) || '')));
    }));
    const wsSamp = XLSX.utils.aoa_to_sheet(sampRows);
    wsSamp['!cols'] = [{ wch: 8 }, { wch: 24 }, { wch: 12 }, { wch: 10 }, { wch: 12 }, { wch: 8 }, { wch: 8 }, { wch: 10 }, { wch: 22 }, { wch: 8 }, { wch: 16 }, { wch: 14 }, { wch: 14 }, { wch: 8 }, { wch: 12 }].concat(cc.map(() => ({ wch: 14 })));
    XLSX.utils.book_append_sheet(wb, wsSamp, 'Samples');

    // ---- Cell count tab (grouped by pool; live formulas) -------------------
    // Layout: A = merged "Pool n" label, B = Sample #, C = Original ID, D = Sample ID,
    // E = Thawer, F = Pool, G = Live %, H = Live Cells/mL, I = Vol. dilute, J = Total
    // viable (=H*I), K = Cells pooled (=$I$8), L = Pool volume, M/N = unsort cells/vol,
    // O/P = ASAP cells/vol, Q = sort leftover. Design inputs live at I8/I9/I10.
    const poolMap = {};
    (s.batches || []).forEach((b) => { (poolMap[b.pool] = poolMap[b.pool] || []).push.apply(poolMap[b.pool], b.samples); });
    const poolKeys = Object.keys(poolMap);
    const spp = poolKeys.length ? Math.round(s.nSamples / poolKeys.length) : 0;
    const hasUnsortArm = lanes.unsort > 0, hasAsapArm = lanes.asap > 0, hasSortArm = lanes.sort > 0;
    const cpsDefault = s.poolContributionPerSample != null ? s.poolContributionPerSample : (s.cellsPerSample != null ? s.cellsPerSample : 1500000);
    const unsDefault = s.unsortAmt != null ? s.unsortAmt : 1200000;
    const asaDefault = s.asapAmt != null ? s.asapAmt : 1200000;
    const CPS = '$I$8', UNS = '$I$9', ASA = '$I$10';   // design-input cells (fixed positions)
    const cc2 = []; const merges = [];
    // rows 1-3: how-to + notes (B column; label merged B:H)
    cc2.push(['', 'How to use this sheet:']);
    cc2.push(['', 'Fill the bolded DESIGN INPUTS below. On batch day, enter Live %, Live Cells/mL, and the dilution volume for each sample \u2014 pooling and aliquot volumes autofill. Sort input is whatever is left in each pool after the unsort/ASAP aliquots are removed.']);
    cc2.push(['', 'Yellow cells are for you to fill in; each sample\u2019s original-ID cell is colour-coded, and pool header/total rows are shaded.']);
    cc2.push([]);
    // row 5: counts (B/C, E/F, H/I)
    cc2.push(['', '# samples', s.nSamples, '', '# pools', poolKeys.length, '', '# samples / pool', spp]);
    cc2.push([]);
    // row 7: design-inputs header (B:H); rows 8-10: labels in B (merged B:H), values in I
    cc2.push(['', 'DESIGN INPUTS (prefilled from the planner \u2014 edit if needed):']);
    cc2.push(['', 'Cells pooled per sample', '', '', '', '', '', '', cpsDefault]);
    cc2.push(['', 'Cells aliquoted from pool for unsort 5\u2032 (CITE-seq)', '', '', '', '', '', '', unsDefault]);
    cc2.push(['', 'Cells aliquoted from pool for ASAP-seq', '', '', '', '', '', '', asaDefault]);
    merges.push({ s: { r: 1, c: 1 }, e: { r: 1, c: 7 } }, { s: { r: 2, c: 1 }, e: { r: 2, c: 7 } }, { s: { r: 6, c: 1 }, e: { r: 6, c: 7 } }, { s: { r: 7, c: 1 }, e: { r: 7, c: 7 } }, { s: { r: 8, c: 1 }, e: { r: 8, c: 7 } }, { s: { r: 9, c: 1 }, e: { r: 9, c: 7 } });
    cc2.push([]); cc2.push([]); cc2.push([]);   // rows 11,12,13
    // row 14: single header row
    const hdr = ['Pool', 'Sample #', 'Original ID (cryovial)', 'Sample ID', 'Thawer', 'Pool', 'Live %', 'Live Cells/mL', 'Vol. dilute for count (mL)', 'Total viable cells', 'Cells pooled', 'Pool volume (uL)', 'Cells for unsort', 'Vol for unsort (uL)', 'Cells for ASAP', 'Vol for ASAP (uL)', 'Cells to sort (leftover)'];
    cc2.push(hdr.slice());
    const noMap = (function () { try { return sampleNoMap().byId; } catch (e) { return {}; } })();
    let nC = 0;
    poolKeys.forEach((pk) => {
      const dataRows = [];
      const startIdx = cc2.length;                 // 0-based index of first sample row
      poolMap[pk].forEach((sm) => {
        nC += 1; const r = cc2.length + 1;          // 1-based sheet row
        const sNo = (noMap[sm.sampleId] != null) ? noMap[sm.sampleId] : nC;
        dataRows.push(r);
        cc2.push([dataRows.length === 1 ? ('Pool ' + pk) : '', sNo, sm.patientId || '', sm.sampleId, '', pk, '', '', '',
          { t: 'n', f: 'H' + r + '*I' + r },        // J: total viable = Live Cells/mL * Vol dilute
          { t: 'n', f: CPS },                        // K: cells pooled = $I$8
          { t: 'n', f: 'K' + r + '/H' + r + '*1000' }, // L: pool volume = cells pooled / (cells/mL) * 1000
          '', '', '', '', '']);
      });
      const totRow = cc2.length + 1;
      // fill per-sample modality cells now that we know the pool total row
      dataRows.forEach((r) => {
        const row = cc2[r - 1];
        if (hasUnsortArm) row[12] = { t: 'n', f: UNS + '*($K' + r + '/$K$' + totRow + ')' }; // M
        if (hasAsapArm) row[14] = { t: 'n', f: ASA + '*($K' + r + '/$K$' + totRow + ')' };   // O
      });
      if (dataRows.length > 1) merges.push({ s: { r: startIdx, c: 0 }, e: { r: startIdx + dataRows.length - 1, c: 0 } });
      const firstR = dataRows[0], lastR = dataRows[dataRows.length - 1];
      const tot = ['', '', '', '', '', 'POOL ' + pk + ' TOTAL', '', '', '',
        { t: 'n', f: 'SUM(J' + firstR + ':J' + lastR + ')' },
        { t: 'n', f: 'SUM(K' + firstR + ':K' + lastR + ')' },
        { t: 'n', f: 'SUM(L' + firstR + ':L' + lastR + ')' },
        hasUnsortArm ? { t: 'n', f: 'SUM(M' + firstR + ':M' + lastR + ')' } : '',
        hasUnsortArm ? { t: 'n', f: '(M' + totRow + '/K' + totRow + ')*L' + totRow } : '',
        hasAsapArm ? { t: 'n', f: 'SUM(O' + firstR + ':O' + lastR + ')' } : '',
        hasAsapArm ? { t: 'n', f: '(O' + totRow + '/K' + totRow + ')*L' + totRow } : '',
        hasSortArm ? { t: 'n', f: 'K' + totRow + (hasUnsortArm ? '-M' + totRow : '') + (hasAsapArm ? '-O' + totRow : '') } : ''];
      cc2.push(tot);
    });
    const wsCC = XLSX.utils.aoa_to_sheet(cc2);
    wsCC['!merges'] = merges;
    wsCC['!cols'] = [{ wch: 9 }, { wch: 8 }, { wch: 22 }, { wch: 20 }, { wch: 8 }, { wch: 6 }, { wch: 8 }, { wch: 13 }, { wch: 16 }, { wch: 14 }, { wch: 12 }, { wch: 13 }, { wch: 13 }, { wch: 13 }, { wch: 13 }, { wch: 13 }, { wch: 16 }];
    XLSX.utils.book_append_sheet(wb, wsCC, 'Cell count');

    // ---- Counts tab (Cellaca readouts entered on Record -> Cellaca counts) ----
    const wsCT = XLSX.utils.aoa_to_sheet(buildCountsRows(rec));
    wsCT['!cols'] = [{ wch: 9 }, { wch: 20 }, { wch: 12 }, { wch: 7 }, { wch: 16 }, { wch: 14 }, { wch: 16 }, { wch: 13 }, { wch: 16 }, { wch: 20 }];
    XLSX.utils.book_append_sheet(wb, wsCT, 'Counts');

    // ---- 10X Library Tubes tab (naming grid, per reference) ----------------
    const lt = [['10X Chip Output Tube Strips: for GEM-RT Incubation + storage'], ['indicate how you are labeling your tube strip'], ['Modality Source', 1, 2, 3, 4, 5, 6, 7, 8]];
    const laneRow = (label, names) => { const r = [label]; for (let i = 0; i < 8; i++) r.push(names[i] || ''); lt.push(r); };
    for (let c = 0; c < Math.ceil(lanes.unsort / 8 || 0); c++) { const names = []; for (let i = 0; i < 8 && c * 8 + i < lanes.unsort; i++) names.push('U' + (c * 8 + i + 1)); laneRow("unsort 5' chip " + (c + 1), names); }
    for (let c = 0; c < Math.ceil(lanes.asap / 8 || 0); c++) { const names = []; for (let i = 0; i < 8 && c * 8 + i < lanes.asap; i++) names.push('A' + (c * 8 + i + 1)); laneRow('asap chip ' + (c + 1), names); }
    for (let c = 0; c < Math.ceil(lanes.sort / 8 || 0); c++) { const names = []; for (let i = 0; i < 8 && c * 8 + i < lanes.sort; i++) names.push('S' + (c * 8 + i + 1)); laneRow("sort 5' chip " + (c + 1), names); }
    lt.push([]); lt.push(['cDNA Tube Strips']); lt.push(['indicate how you are labeling your tube strip']); lt.push(['Modality Source', 1, 2, 3, 4, 5, 6, 7, 8, 'Note']);
    const cdnaRow = (label, names, note) => { const r = [label]; for (let i = 0; i < 8; i++) r.push(names[i] || ''); r.push(note || ''); lt.push(r); };
    for (let c = 0; c < Math.ceil(lanes.unsort / 8 || 0); c++) {
      const pp = [], sp = []; for (let i = 0; i < 8 && c * 8 + i < lanes.unsort; i++) { pp.push('U' + (c * 8 + i + 1) + '-P'); sp.push('U' + (c * 8 + i + 1) + '-S'); }
      cdnaRow("unsort 5' chip " + (c + 1), pp, 'cDNA from pellet --> GEX' + (armVdj.unsort ? '/VDJ' : '') + ' libraries');
      cdnaRow("unsort 5' chip " + (c + 1), sp, 'cDNA from supernatent --> CSP libraries');
    }
    for (let c = 0; c < Math.ceil(lanes.asap / 8 || 0); c++) { const names = []; for (let i = 0; i < 8 && c * 8 + i < lanes.asap; i++) names.push('A' + (c * 8 + i + 1)); cdnaRow('asap chip ' + (c + 1), names, ''); }
    for (let c = 0; c < Math.ceil(lanes.sort / 8 || 0); c++) {
      const pp = [], sp = []; for (let i = 0; i < 8 && c * 8 + i < lanes.sort; i++) { pp.push('S' + (c * 8 + i + 1) + '-P'); sp.push('S' + (c * 8 + i + 1) + '-S'); }
      cdnaRow("sort 5' chip " + (c + 1), pp, 'cDNA from pellet --> GEX' + (armVdj.sort ? '/VDJ' : '') + ' libraries');
      cdnaRow("sort 5' chip " + (c + 1), sp, 'cDNA from supernatent --> CSP libraries');
    }
    const wsLT = XLSX.utils.aoa_to_sheet(lt);
    wsLT['!cols'] = [{ wch: 20 }].concat(Array.from({ length: 8 }, () => ({ wch: 8 })), [{ wch: 42 }]);
    XLSX.utils.book_append_sheet(wb, wsLT, '10X Library Tubes');

    // ---- 10X Chip Layout (8-lane grid coloured like a real chip) -----------
    const cl = [['How to use this sheet:'], ['Well rows are coloured like the physical 10X chip. Fill the Tube row with the pool/super-pool loaded per lane, then print.'], []];
    const chipDiagram = (title, kit, kitDoc, chipDesc, wells, count, perChip, namer) => {
      for (let c = 0; c < Math.ceil(count / perChip || 0); c++) {
        cl.push([title]); cl.push(['Loader', '']); cl.push(['Kit', kit, kitDoc]); cl.push(['Chip', chipDesc]);
        const laneRow = ['Lane']; for (let i = 0; i < perChip; i++) laneRow.push(i + 1); laneRow.push('unused: 50% glycerol'); cl.push(laneRow);
        const tubeRow = ['Tube']; for (let i = 0; i < perChip; i++) { const g = c * perChip + i; tubeRow.push(g < count ? namer(g) : ''); } cl.push(tubeRow);
        wells.forEach((w) => { const row = [w[0]]; for (let i = 0; i < perChip; i++) row.push(''); row.push(w[1]); cl.push(row); });
        cl.push([]);
      }
    };
    chipDiagram("Unsort 5' CITEseq (5' v3)", "5' v3", 'CG000734 | Rev A', "GEM-X 5' Chip + Chromium X/iX Chip Holder (black)",
      [['3: Oil (250ul)', '250ul'], ['2: Gel beads (60ul)', '60ul'], ['1: Sample (MM + cells) (60ul)', '60ul']],
      lanes.unsort, 8, (g) => 'U' + (g + 1));
    chipDiagram('ASAPseq (ATAC v2)', 'ATAC v2', 'CG000496 | Rev B', 'Next GEM Chip H + Chromium Next GEM Chip Holder (silver)',
      [['3: Oil (40ul)', '40ul'], ['2: Gel beads (50ul)', '50ul'], ['1: Sample (MM + nuclei: 70ul)', '70ul'], ['NO FILL - GEM RECOVERY', 'DO NOT ADD']],
      lanes.asap, 8, (g) => 'A' + (g + 1));
    chipDiagram("Sort 5' scRNAseq w/ HTO (5' v3)", "5' v3", 'CG000734 | Rev A', "GEM-X 5' Chip + Chromium X/iX Chip Holder (black)",
      [['NO FILL - GEM RECOVERY', 'DO NOT ADD'], ['2: Gel beads (60ul)', '60ul'], ['1: Sample (MM + cells) (60ul)', '60ul'], ['3: Oil (250ul)', '250ul']],
      lanes.sort, 8, (g) => 'S' + (g + 1));
    const wsCL = XLSX.utils.aoa_to_sheet(cl);
    wsCL['!cols'] = [{ wch: 30 }].concat(Array.from({ length: 8 }, () => ({ wch: 7 })), [{ wch: 16 }]);
    XLSX.utils.book_append_sheet(wb, wsCL, '10X Chip Layout');

    // ---- Library indexes tab (labels + recommended indexes + kits) --------
    // Base ID {U/A/S}{lane}, -{chip} only when >1 chip (matches the tube labels).
    const bn = (letter, g) => letter + (g + 1);   // sequential across all chips (no -chip suffix)
    // Recommended index kit per library type (from the lab's 10X inventory + ASAP oligos).
    const IDX = {
      gex:     { type: 'Dual Index TT Set A', cat: '1000215', gen: 'plate' },
      csp:     { type: 'Dual Index TN Set A', cat: '1000250', gen: 'plate' },
      vdj:     { type: 'Dual Index TT Set A (VDJ plate)', cat: '1000215', gen: 'plate' },
      atac:    { type: 'Single Index N Set A', cat: '1000212', gen: 'plate' },
      asapAdt: { type: 'RPI oligos (ASAP ADT)', cat: 'OL016\u2013031', gen: 'rpi' },
      asapHto: { type: 'D7xx oligos (ASAP HTO)', cat: 'OL004\u2013015', gen: 'd7xx' }
    };
    const ctr = {};
    const idxId = (key) => {
      const n = (ctr[key] = (ctr[key] || 0) + 1) - 1;
      const gen = IDX[key].gen;
      if (gen === 'rpi') return 'RPI' + ((n % 16) + 1);                    // RPI1..RPI16, then wrap
      if (gen === 'd7xx') return 'D7' + String((n % 12) + 1).padStart(2, '0'); // D701..D712, then wrap
      const w = n % 96; return String.fromCharCode(65 + Math.floor(w / 12)) + (w % 12 + 1);  // A1..H12, then wrap
    };
    const li2 = [['How to use: recommended 10X indexes + tube labels for every library in this experiment. Print with the packet; record any index/label changes by hand.'], [],
      ['tube_id', 'modality', 'library_type', 'index_type', 'kit_catalog_number', 'index_id', 'index_sequence', 'notes']];
    const idxRow = (label, modality, libType, key) => li2.push([label, modality, libType, IDX[key].type, IDX[key].cat, idxId(key), '', '']);
    // 5' unsort
    for (let i = 0; i < lanes.unsort; i++) idxRow(bn('U', i, 8, lanes.unsort) + '-GEX', "Unsort 5'", 'GEX', 'gex');
    for (let i = 0; i < lanes.unsort; i++) idxRow(bn('U', i, 8, lanes.unsort) + '-ADT', "Unsort 5'", 'ADT', 'csp');
    if (armVdj.unsort) for (let i = 0; i < lanes.unsort; i++) { const b = bn('U', i, 8, lanes.unsort); idxRow(b + '-TCR', "Unsort 5'", 'TCR', 'vdj'); idxRow(b + '-BCR', "Unsort 5'", 'BCR', 'vdj'); }
    // ASAP
    for (let i = 0; i < lanes.asap; i++) idxRow(bn('A', i, 8, lanes.asap) + '-ATAC', 'ASAP', 'ATAC', 'atac');
    for (let i = 0; i < lanes.asap; i++) idxRow(bn('A', i, 8, lanes.asap) + '-ADT', 'ASAP', 'ADT', 'asapAdt');
    for (let i = 0; i < lanes.asap; i++) idxRow(bn('A', i, 8, lanes.asap) + '-HTO', 'ASAP', 'HTO', 'asapHto');
    // sort 5'
    for (let i = 0; i < lanes.sort; i++) idxRow(bn('S', i, 8, lanes.sort) + '-GEX', "Sort 5'", 'GEX', 'gex');
    for (let i = 0; i < lanes.sort; i++) idxRow(bn('S', i, 8, lanes.sort) + '-ADT', "Sort 5'", 'ADT', 'csp');
    if (armVdj.sort) for (let i = 0; i < lanes.sort; i++) idxRow(bn('S', i, 8, lanes.sort) + '-TCR', "Sort 5'", 'TCR', 'vdj');
    // Kits-to-use summary + rxns-used space
    li2.push([]); li2.push(['KITS TO USE \u2014 record how many indexes/rxns you actually used, then update the planning website after the experiment.']);
    li2.push(['Index type (kit)', 'Kit catalog #', 'Indexes needed', 'Index IDs (from \u2192 to)', '# rxns actually used', 'Lot # used', 'Notes']);
    Object.keys(ctr).forEach((key) => {
      const n = ctr[key]; if (!n) return;
      // recompute first/last id for display
      const save = ctr[key]; ctr[key] = 0; const first = idxId(key); ctr[key] = n - 1; const last = idxId(key); ctr[key] = save;
      li2.push([IDX[key].type, IDX[key].cat, n, first + ' \u2192 ' + last, '', '', '']);
    });
    const wsLI = XLSX.utils.aoa_to_sheet(li2);
    wsLI['!cols'] = [{ wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 26 }, { wch: 13 }, { wch: 12 }, { wch: 18 }, { wch: 22 }];
    XLSX.utils.book_append_sheet(wb, wsLI, 'Library indexes');

    // ---- Sort panel + Stim plan tabs (manual design for now) ---------------
    if (hasSortArm) {
      const sp = [['Sort panel'], ['Design the sort flow panel manually for now (this tool does not yet generate it).'], [],
        ['Populations to sort (from plan): HSC, pDC, cDC, Treg'], [],
        ['Marker', 'Fluorophore', 'Clone', 'Vendor / Cat #', 'Dilution', 'Notes']];
      for (let i = 0; i < 20; i++) sp.push(['', '', '', '', '', '']);
      const wsSP = XLSX.utils.aoa_to_sheet(sp);
      wsSP['!cols'] = [{ wch: 16 }, { wch: 16 }, { wch: 12 }, { wch: 20 }, { wch: 10 }, { wch: 30 }];
      XLSX.utils.book_append_sheet(wb, wsSP, 'Sort panel');
    }
    if ((s.modalities || []).indexOf('In vitro stimulation') >= 0) {
      const stp = [['Stim plan'], ['Design the stimulation plate plan manually for now (this tool does not yet generate it).'], [],
        ['Condition', 'Stimulant', 'Concentration', 'Duration', 'Wells / plate position', 'Notes']];
      for (let i = 0; i < 20; i++) stp.push(['', '', '', '', '', '']);
      const wsST = XLSX.utils.aoa_to_sheet(stp);
      wsST['!cols'] = [{ wch: 16 }, { wch: 18 }, { wch: 14 }, { wch: 12 }, { wch: 20 }, { wch: 30 }];
      XLSX.utils.book_append_sheet(wb, wsST, 'Stim plan');
    }


    return wb;
  }

  // ---- inventory ------------------------------------------------------------
  // Convert an amount between compatible units (volume µL/mL/L or mass µg/mg/g).
  // Same/blank units or incompatible kinds -> returned unchanged (never guess).
  function invUnitKind(u) {
    const s = (u || '').toLowerCase().trim();
    if (/^(µl|ul|microl)/.test(s)) return { k: 'vol', f: 1e-6 };
    if (/^ml\b|^milli/.test(s)) return { k: 'vol', f: 1e-3 };
    if (/^l\b|^liter|^litre/.test(s)) return { k: 'vol', f: 1 };
    if (/^(µg|ug|microg)/.test(s)) return { k: 'mass', f: 1e-6 };
    if (/^mg\b/.test(s)) return { k: 'mass', f: 1e-3 };
    if (/^g\b|^gram/.test(s)) return { k: 'mass', f: 1 };
    return null;
  }
  function convToUnit(amount, fromU, toU) {
    if (amount == null) return amount;
    const a = (fromU || '').toLowerCase().trim(), b = (toU || '').toLowerCase().trim();
    if (!a || !b || a === b) return amount;
    const fa = invUnitKind(a), fb = invUnitKind(b);
    if (fa && fb && fa.k === fb.k) return amount * fa.f / fb.f;
    return amount; // incompatible or count units -> leave as-is
  }

  function computeExperimentUsage(rec) {
    const inv = {}; ((DATA && DATA.liveInventory) || []).forEach((i) => { inv[i.id] = i; });
    const usage = [];
    const s = rec.snapshot || {};
    (s.reagents || []).forEach((r) => {
      if (!r.itemId || !inv[r.itemId]) return;
      // Reserve the ACTUAL amount consumed ("Total needed"), NOT the rounded-up
      // order/purchase quantity — otherwise a tiny reagent (e.g. a few µL of
      // digitonin) would reserve a whole vial. Convert into the inventory item's
      // unit so the reservation lines up with on-hand.
      const invUnit = inv[r.itemId].unit || inv[r.itemId].usageUnit || '';
      let amt = (r.totalAmount != null) ? convToUnit(r.totalAmount, r.units, invUnit)
        : (r.quantity != null ? r.quantity : null);
      if (amt == null) return;
      usage.push({ itemId: r.itemId, itemName: inv[r.itemId].name || r.reagent, unit: invUnit || (r.units || ''), amount: amt });
    });
    (s.lineItems || []).forEach((li) => {
      if (li.category !== '10x kits' || !li.itemId || !inv[li.itemId]) return;
      if (li.qty == null) return;
      usage.push({ itemId: li.itemId, itemName: inv[li.itemId].name || li.label, unit: inv[li.itemId].unit || 'kits', amount: li.qty });
    });
    const byId = {};
    usage.forEach((u) => { if (!byId[u.itemId]) byId[u.itemId] = u; else byId[u.itemId].amount += u.amount; });
    return Object.keys(byId).map((k) => byId[k]);
  }

  function fmtQ(n) { return (Math.round((n || 0) * 100) / 100).toLocaleString(); }

  // Info about the experiment currently being designed/edited, for the
  // Scheduling tab's "scheduled experiments" list.
  function currentDesignInfo() {
    const cur = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
    if (!cur) return { id: null, name: '', date: '', project: '', plannedBy: '', nSamples: null };
    let nSamples = cur.snapshot ? cur.snapshot.nSamples : null;
    if (nSamples == null) { try { nSamples = (samplesFromGrid().samples || []).length || null; } catch (e) { nSamples = null; } }
    return { id: cur.id, name: cur.name || '', date: cur.date || '', project: cur.project || '',
      plannedBy: cur.plannedBy || '', nSamples: nSamples };
  }
  window.currentDesignInfo = currentDesignInfo;

  // An experiment's role in inventory: reserving planned stock, having deducted
  // stock (completed + recorded), or idle (saved but not affecting inventory).
  function invRole(e) {
    if (!e || !e.snapshot) return 'none';
    if (e.status === 'completed' && e.inventoryApplied) return 'deducted';
    if (e.status !== 'completed' && e.reserved !== false) return 'reserved';
    return 'idle';
  }

  // Live inventory state: on-hand (start + received - used), reserved (planned
  // experiments), available (on-hand - reserved), and a reorder flag.
  function computeInventoryState() {
    const invList = (DATA && DATA.liveInventory) || [];
    const net = Store.inventoryNet();
    const exps = Store.allExperiments().filter((e) => e.snapshot);
    const reservingExps = exps.filter((e) => invRole(e) === 'reserved');
    const deductedExps = exps.filter((e) => invRole(e) === 'deducted');
    const idleExps = exps.filter((e) => invRole(e) === 'idle');
    const reserved = {}, reservedBy = {};
    reservingExps.forEach((e) => computeExperimentUsage(e).forEach((u) => {
      reserved[u.itemId] = (reserved[u.itemId] || 0) + u.amount;
      (reservedBy[u.itemId] = reservedBy[u.itemId] || []).push({ name: e.name, amount: u.amount });
    }));
    const items = invList.map((it) => {
      const pack = (it.packSize && it.packSize > 0) ? it.packSize : 1;
      const known = it.currentUnits != null;
      const onHandUnits = (known ? it.currentUnits : 0) + ((net[it.id] && net[it.id].delta) || 0);
      const res = reserved[it.id] || 0;
      const availUnits = onHandUnits - res;
      const thr = it.minStock != null ? it.minStock : 0;
      let status;
      if (!known && !net[it.id]) status = 'unknown';
      else if (availUnits <= 0) status = 'out';
      else if (thr > 0 && availUnits < thr) status = 'low';
      else status = 'ok';
      const need = Math.max(0, thr - availUnits);
      let toOrder = Math.ceil(need / pack);
      if (status === 'out' && toOrder < 1) toOrder = 1;
      if (status === 'unknown' || status === 'ok') toOrder = 0;
      return { id: it.id, name: it.name, container: it.container || '', packSize: pack,
        usageUnit: it.usageUnit || it.unit || '', hasContainers: !!(it.container && pack > 1),
        onHandUnits: onHandUnits, onHandContainers: known ? onHandUnits / pack : null,
        reserved: res, availableUnits: availUnits, availableContainers: availUnits / pack,
        threshold: thr, orderStatus: it.orderStatus || '', location: it.location || '',
        category: it.category || 'Reagents', reservedForProject: it.reservedForProject || '',
        lots: it.lots || '', expiry: it.expiry || '',
        status: status, known: known, toOrder: toOrder, reservedBy: reservedBy[it.id] || [] };
    });
    return { items: items, reservingExps: reservingExps, deductedExps: deductedExps, idleExps: idleExps,
      plannedCount: reservingExps.length, completedCount: deductedExps.length };
  }

  // Is one experiment's reagent demand covered by current inventory?
  function experimentReservation(rec, state) {
    state = state || computeInventoryState();
    const byId = {}; state.items.forEach((i) => { byId[i.id] = i; });
    const short = [];
    computeExperimentUsage(rec).forEach((u) => {
      const it = byId[u.itemId];
      if (!it || it.status === 'unknown') return;
      if (it.availableUnits < 0) {
        const deficit = -it.availableUnits;
        const cont = it.hasContainers ? ' \u2248 ' + Math.ceil(deficit / it.packSize) + ' ' + it.container : '';
        short.push(it.name + ' (short ' + fmtQ(deficit) + ' ' + it.usageUnit + cont + ')');
      }
    });
    const invIds = {}; state.items.forEach((i) => { invIds[i.id] = true; });
    const untracked = [];
    const s = rec.snapshot || {};
    (s.reagents || []).forEach((r) => { if (r.itemId && !invIds[r.itemId] && (r.quantity != null || r.totalAmount != null)) untracked.push(r.reagent || r.itemId); });
    return { needed: computeExperimentUsage(rec).length, short: short, untracked: untracked,
      completed: (rec.status === 'completed'), ok: short.length === 0 };
  }

  function inventoryBadge() {
    const btn = document.querySelector('.tab[data-top="inventory"]');
    if (!btn) return;
    let n = 0;
    try { n = computeInventoryState().items.filter((i) => i.status === 'out' || i.status === 'low').length; } catch (e) { n = 0; }
    let b = btn.querySelector('.tab-badge');
    if (n) { if (!b) { b = document.createElement('span'); b.className = 'tab-badge'; btn.appendChild(b); } b.textContent = n; }
    else if (b) b.remove();
  }

  function renderInventory() {
    const host = $('#inventoryContent'); if (!host) return;
    if (!DATA || !((DATA.liveInventory || []).length)) {
      // The /api/inventory fetch may have failed or been slow on boot — retry once on open.
      if (DATA && !DATA._invRetried) {
        DATA._invRetried = true;
        host.innerHTML = '<div class="section-head"><h2>Inventory</h2></div><p class="muted">Loading live inventory\u2026</p>';
        loadLiveInventory().then(() => renderInventory()).catch(() => renderInventory());
        return;
      }
      host.innerHTML = '<div class="section-head"><h2>Inventory</h2></div><p class="empty">Could not load the live inventory. Check that the inventory Google Sheet is shared with the service account and reachable, then reopen this tab.</p>';
      return;
    }
    const st = computeInventoryState();
    const order = st.items.filter((i) => i.status === 'out' || i.status === 'low');
    const rank = { out: 0, low: 1, ok: 2, unknown: 3 };
    const sorted = st.items.slice().sort((a, b) => (rank[a.status] - rank[b.status]) || (a.id < b.id ? -1 : 1));
    const badge = (s) => {
      const m = { out: ['Order now', 'inv-out'], low: ['Low', 'inv-low'], ok: ['In stock', 'inv-ok'], unknown: ['No stock data', 'inv-unknown'] };
      return '<span class="inv-badge ' + m[s][1] + '">' + m[s][0] + '</span>';
    };
    const fmt1 = (n) => (Math.round(n * 10) / 10).toLocaleString();
    const orderUnit = (i) => esc(i.container || i.usageUnit || 'unit');
    const orderCallout = order.length
      ? '<div class="callout warn"><strong>\u26a0 ' + order.length + ' item(s) to order:</strong><ul>' +
        order.map((i) => '<li>' + esc(i.name) + ' \u2014 order <strong>' + fmtQ(i.toOrder) + ' ' + orderUnit(i) + '</strong> (' +
          fmtQ(i.availableUnits) + ' ' + esc(i.usageUnit) + ' available' +
          (i.threshold ? ', reorder at ' + fmtQ(i.threshold) : '') + ')' +
          (i.orderStatus ? ' \u00b7 ' + esc(i.orderStatus) : '') + '</li>').join('') + '</ul></div>'
      : '<div class="callout info">All tracked items are above their reorder thresholds.</div>';
    const invRow = (i) => '<tr>' +
      '<td>' + esc(i.name) + ' <span class="who">' + esc(i.id) + '</span>' +
        ((i.category === '10X Kits' && (i.reservedForProject || i.expiry || i.lots))
          ? '<div class="who">' +
              (i.reservedForProject ? 'reserved for ' + esc(i.reservedForProject) : '') +
              (i.expiry ? (i.reservedForProject ? ' \u00b7 ' : '') + 'exp ' + esc(i.expiry) : '') +
              (i.lots ? ' \u00b7 lot ' + esc(i.lots) : '') + '</div>'
          : '') + '</td>' +
      '<td class="num">' + (i.known
        ? '<strong>' + fmtQ(i.onHandUnits) + '</strong> ' + esc(i.usageUnit) + (i.hasContainers ? '<div class="who">' + fmt1(i.onHandUnits / i.packSize) + ' ' + esc(i.container) + '</div>' : '')
        : '\u2014') + '</td>' +
      '<td class="num">' + (i.reserved ? fmtQ(i.reserved) + ' ' + esc(i.usageUnit) + (i.reservedBy && i.reservedBy.length ? '<div class="who">' + i.reservedBy.map((r) => esc(r.name)).join(', ') + '</div>' : '') : '\u2014') + '</td>' +
      '<td class="num"><strong>' + (i.status === 'unknown' ? '\u2014' : fmtQ(i.availableUnits)) + '</strong>' + (i.status === 'unknown' ? '' : ' ' + esc(i.usageUnit)) + (i.known && i.reserved > i.onHandUnits ? '<div class="who inv-overcommit">over-committed</div>' : '') + '</td>' +
      '<td class="num">' + (i.toOrder > 0 ? '<strong>' + fmtQ(i.toOrder) + '</strong> ' + orderUnit(i) : '\u2014') + '</td>' +
      '<td class="num">' + (i.threshold ? fmtQ(i.threshold) + ' ' + esc(i.usageUnit) : '\u2014') + '</td>' +
      '<td>' + badge(i.status) + '</td>' +
      '<td class="src">' + esc(i.location || i.orderStatus || '') + '</td></tr>';

    const CAT_ORDER = ['Reagents', 'Supplies', 'Oligos', 'Antibodies', '10X Kits'];
    const byCat = {};
    sorted.forEach((i) => { const c = i.category || 'Reagents'; (byCat[c] = byCat[c] || []).push(i); });
    const cats = CAT_ORDER.filter((c) => byCat[c]).concat(Object.keys(byCat).filter((c) => CAT_ORDER.indexOf(c) === -1));
    const invHead = '<thead><tr><th>Item</th><th class="num">On hand</th><th class="num">Reserved</th><th class="num">Available</th><th class="num">To order</th><th class="num">Threshold</th><th>Status</th><th>Location / order</th></tr></thead>';
    const invSections = cats.map((c) => {
      const list = byCat[c];
      const toOrderN = list.filter((i) => i.toOrder > 0).length;
      return '<details class="inv-cat"><summary><strong>' + esc(c) + '</strong> <span class="who">' + list.length + ' item' + (list.length === 1 ? '' : 's') +
        (toOrderN ? ' \u00b7 ' + toOrderN + ' to order' : '') + '</span></summary>' +
        '<table class="cost-table">' + invHead + '<tbody>' + list.map(invRow).join('') + '</tbody></table></details>';
    }).join('');
    const expMetaCols = (e) =>
      '<td class="num">' + (e.snapshot ? e.snapshot.nSamples : '\u2014') + '</td>' +
      '<td>' + esc(e.project || '\u2014') + '</td>' +
      '<td>' + esc(e.date || '\u2014') + '</td>' +
      '<td>' + esc(e.plannedBy || '\u2014') + '</td>';

    const resRows = st.reservingExps.map((e) => {
      const r = experimentReservation(e, st);
      const flag = r.needed === 0 ? '<span class="rsv rsv-none">no tracked reagents</span>'
        : (r.ok ? '<span class="rsv rsv-ok">covered</span>' : '<span class="rsv rsv-short">short</span>');
      return '<tr><td><strong>' + esc(e.name) + '</strong></td>' + expMetaCols(e) +
        '<td>' + flag + '</td><td class="exp-actions"><button class="btn tiny danger" data-inv-act="unreserve" data-id="' + e.id + '">Remove reservation</button></td></tr>';
    }).join('');
    const resTable = st.reservingExps.length
      ? '<table class="cost-table exp-table"><thead><tr><th>Experiment</th><th class="num">Samples</th><th>Project</th><th>Date</th><th>Planned by</th><th>Reserved</th><th>Action</th></tr></thead><tbody>' + resRows + '</tbody></table>'
      : '<p class="empty">No experiments are currently reserving reagents.</p>';
    const idleOpts = st.idleExps.map((e) => '<option value="' + e.id + '">' + esc(e.name) + (e.project ? ' (' + esc(e.project) + ')' : '') + '</option>').join('');
    const addReserve = st.idleExps.length
      ? '<div class="proj-bar"><label>Add experiment to reserve <select id="reserveAddSel">' + idleOpts + '</select></label><button class="btn" id="reserveAddBtn">Reserve its reagents</button></div>'
      : '<p class="muted small">To add an experiment here, save a plan on the Plan tab (it reserves automatically), or remove a reservation above to move one aside.</p>';

    const dedSorted = st.deductedExps.slice().sort((a, b) => ((a.date || a.updatedAt || '') < (b.date || b.updatedAt || '') ? 1 : -1));
    const dedRows = dedSorted.map((e) => '<tr><td><strong>' + esc(e.name) + '</strong></td>' + expMetaCols(e) +
      '<td class="exp-actions"><button class="btn tiny danger" data-inv-act="undeduct" data-id="' + e.id + '">Remove (restore stock)</button></td></tr>').join('');
    const dedTable = dedSorted.length
      ? '<table class="cost-table exp-table"><thead><tr><th>Experiment</th><th class="num">Samples</th><th>Project</th><th>Date</th><th>Planned by</th><th>Action</th></tr></thead><tbody>' + dedRows + '</tbody></table>'
      : '<p class="empty">No experiments have deducted reagents yet. Use \u201cRecord inventory\u201d on a completed experiment to draw down stock.</p>';

    // Manual stock adjustment — ad-hoc changes not tied to an experiment.
    const itemOpts = st.items.slice().sort((a, b) => (a.name < b.name ? -1 : 1)).map((i) => '<option value="' + escAttr(i.id) + '">' + esc(i.name) + ' (' + esc(i.id) + ')</option>').join('');
    const manualTx = ((Store.allTransactions && Store.allTransactions()) || []).filter((t) => !t.experimentId).slice().reverse().slice(0, 12);
    const manualRows = manualTx.map((t) => { const chg = (t.sheetDelta != null ? t.sheetDelta : t.delta) || 0;
      return '<tr><td>' + esc((t.date || '').slice(0, 10)) + '</td><td>' + esc(t.itemName || t.itemId) + '</td>'
      + '<td class="num">' + (chg > 0 ? '+' : '') + fmtQ(chg) + ' ' + esc(t.unit || '') + '</td>'
      + '<td>' + esc(t.reason || '') + '</td>'
      + '<td><button class="btn tiny" data-madj-undo="' + escAttr(t.id) + '">Undo</button></td></tr>'; }).join('');
    const manualList = manualTx.length
      ? '<table class="cost-table"><thead><tr><th>Date</th><th>Item</th><th class="num">Change</th><th>Reason</th><th></th></tr></thead><tbody>' + manualRows + '</tbody></table>'
      : '<p class="empty">No manual adjustments logged yet.</p>';
    const manualAdjust = '<h3 style="margin-top:28px">Manual stock adjustment</h3>'
      + '<p class="muted">For ad-hoc changes not tied to an experiment \u2014 a vial removed for a one-off, a spill, a recount, or newly received stock. Logged as a dated event on top of the sheet\u2019s baseline (it doesn\u2019t rewrite the sheet).</p>'
      + '<div class="proj-bar manual-adj">'
      + '<label>Item <select id="madjItem">' + itemOpts + '</select></label>'
      + '<label>Change <select id="madjDir"><option value="-1">Remove (\u2212)</option><option value="1">Add (+)</option></select></label>'
      + '<label>Amount <input type="number" id="madjAmt" min="0" step="any" style="width:88px"></label>'
      + '<label>Reason <input type="text" id="madjReason" placeholder="e.g. spill, recount, walk-up use" style="width:200px"></label>'
      + '<button class="btn" id="madjLog">Log adjustment</button></div>'
      + '<div id="madjStatus" class="muted" style="margin-top:6px"></div>'
      + '<h4 style="margin-top:14px">Recent manual adjustments</h4>' + manualList;

    host.innerHTML =
      '<div class="section-head"><h2>Inventory</h2><div class="head-actions">' +
        '<button class="btn ghost" onclick="window.print()">Print / save PDF</button></div></div>' +
      '<div class="cost-headline">' +
        '<div><span class="ch-num">' + st.items.length + '</span><span class="ch-lbl">items tracked</span></div>' +
        '<div><span class="ch-num">' + order.length + '</span><span class="ch-lbl">to order (low / out)</span></div>' +
        '<div><span class="ch-num">' + st.plannedCount + '</span><span class="ch-lbl">experiments reserving stock</span></div>' +
      '</div>' + orderCallout +
      '<p class="muted">Stock is drawn down in <strong>usage units</strong> (tubes / mL / reactions); <strong>To order</strong> is rounded up to whole <strong>containers</strong> (bag / kit / vial / bottle) using each item\u2019s pack size. On hand = starting stock + received \u2212 used (completed experiments). Reserved = demand from reserving experiments. Available = on hand \u2212 reserved. Set pack_size, container, and min_stock_threshold per item in the Live_Inventory sheet.</p>' +
      invSections +
      manualAdjust +
      '<h3 style="margin-top:28px">Reserved by experiment</h3>' +
      '<p class="muted">Planned experiments holding stock. Removing a reservation frees its reagents back to Available without deleting the experiment.</p>' +
      resTable + addReserve +
      '<h3 style="margin-top:28px">Recent reagent deductions</h3>' +
      '<p class="muted">Completed experiments that have drawn down stock (most recent first). Remove one to undo its deduction \u2014 e.g. if it was recorded by mistake \u2014 which restores the stock and moves it back to reserved.</p>' +
      dedTable;

    host.querySelectorAll('button[data-inv-act]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.id, act = b.dataset.invAct;
      const rec = Store.getExperiment(id); if (!rec) return;
      if (act === 'unreserve') { rec.reserved = false; Store.saveExperiment(rec); }
      else if (act === 'undeduct') {
        if (!confirm('Undo the reagent deduction for \u201c' + rec.name + '\u201d? This restores the stock and moves it back to reserved.')) return;
        Store.removeTransactionsForExperiment(id);
        rec.inventoryApplied = false; rec.status = 'planned'; rec.reserved = true;
        Store.saveExperiment(rec);
      }
      renderInventory(); renderManage(); pushReservedToSheet();
    }));
    const addBtn = $('#reserveAddBtn');
    if (addBtn) addBtn.addEventListener('click', () => {
      const sel = $('#reserveAddSel'); if (!sel || !sel.value) return;
      const rec = Store.getExperiment(sel.value); if (!rec) return;
      rec.reserved = true;
      if (rec.status === 'completed') { rec.status = 'planned'; rec.inventoryApplied = false; Store.removeTransactionsForExperiment(rec.id); }
      Store.saveExperiment(rec);
      renderInventory(); renderManage(); pushReservedToSheet();
    });
    const madjLog = $('#madjLog');
    if (madjLog) madjLog.addEventListener('click', () => {
      const sel = $('#madjItem'); const id = sel && sel.value; if (!id) return;
      const amt = Math.abs(Number($('#madjAmt').value) || 0);
      if (!amt) { $('#madjStatus').textContent = 'Enter an amount.'; return; }
      const dir = Number($('#madjDir').value) || -1;
      const delta = dir * amt;
      const it = st.items.find((x) => x.id === id) || {};
      const reason = ($('#madjReason').value || '').trim();
      const stEl = $('#madjStatus'); stEl.textContent = 'Updating the inventory sheet\u2026';
      madjLog.disabled = true;
      fetch('/api/inventory', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'adjustOnHand', itemId: id, deltaUnits: delta }) })
        .then((r) => r.json()).then((d) => {
          madjLog.disabled = false;
          if (!d || !d.ok) { stEl.textContent = 'Could not update the sheet: ' + (d && (d.error || d.message) ? (d.error || d.message) : 'unknown error'); return; }
          // audit-trail entry only (delta 0 so it doesn't double-count — the sheet now holds the change)
          Store.addTransactions([{ itemId: id, itemName: it.name || id, unit: it.usageUnit || '', delta: 0, sheetDelta: delta,
            date: new Date().toISOString().slice(0, 10), reason: 'Manual: ' + (reason || (delta < 0 ? 'removed' : 'added')), experimentId: null }]);
          loadLiveInventory().then(() => renderInventory()).catch(() => renderInventory());
        })
        .catch((e) => { madjLog.disabled = false; stEl.textContent = 'Sheet update failed: ' + e; });
    });
    host.querySelectorAll('button[data-madj-undo]').forEach((b) => b.addEventListener('click', () => {
      const txId = b.dataset.madjUndo;
      const t = (Store.allTransactions() || []).find((x) => x.id === txId);
      const finish = () => { if (Store.removeTransaction) Store.removeTransaction(txId); loadLiveInventory().then(() => renderInventory()).catch(() => renderInventory()); };
      if (t && t.sheetDelta) {
        fetch('/api/inventory', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'adjustOnHand', itemId: t.itemId, deltaUnits: -t.sheetDelta }) })
          .then(() => finish()).catch(() => finish());
      } else finish();
    }));
    inventoryBadge();
  }

  function recordInventoryUI(id) {
    const rec = Store.getExperiment(id);
    if (!rec) return;
    if (!rec.snapshot) { alert('Open and Save this experiment (after building the plan) before recording inventory usage.'); return; }
    if (!DATA || !((DATA.liveInventory || []).length)) { alert('No Live_Inventory rows found in the spreadsheet. Add items to the Live_Inventory tab (item_id, item_name, unit, current_stock) so usage can be matched.'); return; }
    const usage = computeExperimentUsage(rec);
    if (!usage.length) { alert('None of this experiment\u2019s reagents matched an item_id in Live_Inventory. Add matching item_ids to the Live_Inventory tab to track them.'); return; }
    if (rec.inventoryApplied) {
      if (!confirm('Inventory usage was already recorded for "' + rec.name + '". Re-record (replaces the previous deduction for this experiment)?')) return;
      Store.removeTransactionsForExperiment(id);
    }
    const date = rec.date || new Date().toISOString().slice(0, 10);
    const txs = usage.map((u) => ({ itemId: u.itemId, itemName: u.itemName, unit: u.unit, delta: -Math.abs(u.amount), date: date, reason: 'Experiment: ' + rec.name, experimentId: id }));
    Store.addTransactions(txs);
    rec.inventoryApplied = true; rec.status = 'completed';
    Store.saveExperiment(rec);
    const header = ['date', 'item_id', 'item_name', 'change', 'unit', 'reason', 'experiment_id'];
    const rows = [header].concat(txs.map((t) => [t.date, t.itemId, t.itemName, t.delta, t.unit, t.reason, t.experimentId]));
    const ws = XLSX.utils.aoa_to_sheet(rows); ws['!cols'] = [{ wch: 12 }, { wch: 9 }, { wch: 34 }, { wch: 9 }, { wch: 10 }, { wch: 30 }, { wch: 22 }];
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Inventory_Transactions');
    XLSX.writeFile(wb, 'inventory_usage_' + projectLabel(rec.name) + '.xlsx');
    alert('Recorded ' + txs.length + ' inventory deduction(s) for "' + rec.name + '" and downloaded a transactions sheet to append to your Inventory_Transactions tab.');
    renderManage();
    renderInventory();
  }

  // ---- backup / restore of the whole store ----------------------------------
  function exportStoreJSON() {
    const blob = new Blob([JSON.stringify(Store.exportAll(), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = 'singlecell-planner-experiments.json';
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
  }
  function importStoreJSON(file) {
    const reader = new FileReader();
    reader.onload = (e) => {
      let obj; try { obj = JSON.parse(e.target.result); } catch (err) { alert('Not a valid JSON backup: ' + err); return; }
      const mode = confirm('OK = MERGE into your current saved experiments.\nCancel = REPLACE everything with the file.') ? 'merge' : 'replace';
      const res = Store.importAll(obj, mode);
      if (!res.ok) { alert('Import failed: ' + res.reason); return; }
      refreshProjectDatalist(); renderManage();
      alert('Imported ' + res.added + ' experiment(s).');
    };
    reader.readAsText(file);
  }

  // ---- manage-projects tab render -------------------------------------------
  function refreshProjectDatalist() {
    const dl = $('#projectList');
    if (!dl) return;
    dl.innerHTML = Store.projects().names.map((p) => '<option value="' + escAttr(p) + '"></option>').join('');
  }

  function statusBadge(st) {
    const cls = st === 'completed' ? 'done' : 'planned';
    return '<span class="exp-badge ' + cls + '">' + esc(st === 'completed' ? 'completed' : 'planned') + '</span>';
  }

  function roleChipHTML(e, invState) {
    if (!e.snapshot) return '';
    const role = invRole(e);
    if (role === 'deducted') return '<span class="rsv rsv-done">\u2713 stock deducted</span>';
    if (role === 'idle') return '<span class="rsv rsv-none">not reserving</span>';
    if (role === 'reserved') {
      const rsv = experimentReservation(e, invState);
      if (rsv.needed === 0) return '<span class="rsv rsv-none">no tracked reagents</span>';
      if (rsv.ok) return '<span class="rsv rsv-ok">\u2713 reserved</span>';
      let h = '<span class="rsv rsv-short">\u26a0 short: ' + esc(rsv.short.slice(0, 3).join('; ')) + (rsv.short.length > 3 ? ' \u2026' : '') + '</span>';
      if (rsv.untracked.length) h += ' <span class="rsv rsv-note">+' + rsv.untracked.length + ' untracked</span>';
      return h;
    }
    return '';
  }

  // Read a project's saved batch plan (from the Plan project tab, localStorage).
  function readBatchPlan(project) {
    try { const s = JSON.parse(localStorage.getItem('scp:batching:v1') || '{}'); return s[project] || null; }
    catch (e) { return null; }
  }

  function renderManage() {
    const host = $('#manageContent'); if (!host) return;
    const invState = computeInventoryState();
    const exps = Store.allExperiments();
    const meta = Store.allProjects();
    const ownerOf = {}; meta.forEach((p) => { ownerOf[p.name] = p.owner || ''; });
    const byProj = {}; const unfiled = [];
    exps.forEach((e) => { const p = (e.project || '').trim(); if (!p) unfiled.push(e); else (byProj[p] = byProj[p] || []).push(e); });
    const names = {}; meta.forEach((p) => { if (p.name) names[p.name] = true; }); Object.keys(byProj).forEach((p) => { names[p] = true; });
    const projNames = Object.keys(names).sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1);
    const UNFILED = '(unfiled)';
    const allKeys = projNames.concat(unfiled.length ? [UNFILED] : []);
    if (PM_ACTIVE && allKeys.indexOf(PM_ACTIVE) < 0) PM_ACTIVE = null;
    if (!PM_ACTIVE) PM_VIEW = 'board';

    // ---- per-project derived data ----
    const pdata = (pname, isUnfiled) => {
      const list = (isUnfiled ? unfiled : (byProj[pname] || [])).slice().sort((a, b) => (a.date || '') < (b.date || '') ? -1 : ((a.date || '') > (b.date || '') ? 1 : 0));
      const built = list.filter((e) => e.snapshot);
      const done = list.filter((e) => e.status === 'completed');
      const totSamples = built.reduce((m, e) => m + (e.snapshot.nSamples || 0), 0);
      const totPools = built.reduce((m, e) => m + (e.snapshot.nPools || 0), 0);
      const total = list.reduce((sm, e) => sm + ((e.snapshot && e.snapshot.knownTotal) || 0), 0);
      const modSet = {}; built.forEach((e) => (e.snapshot.modalities || []).forEach((m) => { modSet[m] = 1; }));
      const pr = isUnfiled ? null : Store.allProjects().find((p) => p.name === pname);
      const ps = isUnfiled ? null : ((window.BatchingUI && BatchingUI.getSampleSheet) ? BatchingUI.getSampleSheet(pname) : ((pr && pr.sampleSheet) || null));
      const bp = isUnfiled ? null : readBatchPlan(pname);
      return { list, built, done, totSamples, totPools, total, mods: Object.keys(modSet), pr, ps, bp, owner: ownerOf[pname] || '', abbrev: (pr && pr.abbreviation) || '' };
    };

    // ---- left rail ----
    const railItem = (pname, isUnfiled) => {
      const d = pdata(pname, isUnfiled);
      const active = PM_VIEW === 'project' && PM_ACTIVE === pname;
      return '<div class="pm-proj-item' + (active ? ' active' : '') + '" data-pm-proj="' + escAttr(pname) + '">'
        + '<div class="pm-pi-top"><span class="pm-pi-name">' + esc(isUnfiled ? 'Unfiled experiments' : pname) + '</span>' + (d.abbrev ? '<span class="pm-pi-ab">' + esc(d.abbrev) + '</span>' : '') + '</div>'
        + '<div class="pm-pi-stats"><span>' + d.list.length + ' exp</span>' + (d.ps ? '<span>' + ((d.ps.counts && d.ps.counts.samples) || (d.ps.samples ? d.ps.samples.length : 0)) + ' samp</span>' : '') + (d.bp ? '<span>' + d.bp.nBatches + ' batch</span>' : '') + '</div></div>';
    };
    let rail = '<div class="pm-rail-head"><h3>Projects</h3><button class="btn-mini" id="pmNew">+ New</button></div>'
      + '<input class="pm-search" id="pmSearch" placeholder="Search projects…" value="' + escAttr(PM_SEARCH || '') + '">';
    const q = (PM_SEARCH || '').toLowerCase();
    const shownProj = projNames.filter((n) => !q || n.toLowerCase().indexOf(q) >= 0);
    rail += (shownProj.map((n) => railItem(n, false)).join('') || '<p class="muted small" style="padding:6px">No matching projects.</p>');
    if (unfiled.length && !q) rail += '<div class="pm-rail-sep"></div>' + railItem(UNFILED, true);
    rail += '<div class="pm-rail-foot"><button class="btn-mini pm-board-btn" id="pmBoardBtn">▦ All projects (board)</button>'
      + '<div style="margin-top:8px;display:flex;gap:6px"><button class="btn-mini" id="exportStoreBtn" title="Download a JSON backup">Backup</button>'
      + '<label class="btn-mini" title="Restore from a JSON backup" style="cursor:pointer">Restore<input type="file" id="importStoreInput" accept=".json" hidden></label></div></div>';

    // ---- board (all projects) ----
    const boardCard = (pname, isUnfiled) => {
      const d = pdata(pname, isUnfiled);
      const sampN = d.ps ? ((d.ps.counts && d.ps.counts.samples) || (d.ps.samples ? d.ps.samples.length : 0)) : d.totSamples;
      const subjN = (d.ps && d.ps.counts && d.ps.counts.subjects != null) ? d.ps.counts.subjects : null;
      return '<div class="pm-pcard" data-pm-proj="' + escAttr(pname) + '"><h3>' + esc(isUnfiled ? 'Unfiled experiments' : pname) + (d.abbrev ? ' <span class="pm-pi-ab">' + esc(d.abbrev) + '</span>' : '') + '</h3>'
        + '<div class="pm-owner">' + (isUnfiled ? '&nbsp;' : ('Owner: ' + esc(d.owner || '—'))) + (d.mods.length ? ' · ' + d.mods.map(esc).join(', ') : '') + '</div>'
        + '<div class="pm-pc-stats"><span class="pm-stat"><b>' + sampN + '</b> samples</span>'
        + (subjN != null ? '<span class="pm-stat"><b>' + subjN + '</b> subjects</span>' : '')
        + (d.bp ? '<span class="pm-stat"><b>' + d.bp.nBatches + '</b> batches</span>' : '')
        + '<span class="pm-stat"><b>' + d.list.length + '</b> experiments</span>'
        + '<span class="pm-stat"><b>' + fmtMoney(d.total) + '</b> est.</span></div></div>';
    };
    let board = '<div class="pm-board-head"><div><h2>All projects</h2><div class="muted small">Every project at a glance — click one to open its workspace.</div></div>'
      + '<button class="btn primary" id="pmNew2">+ Create project</button></div><div id="pmForms"></div>'
      + '<div class="pm-board-grid">' + (allKeys.length ? allKeys.map((n) => boardCard(n, n === UNFILED)).join('') : '<p class="empty">No projects yet. Click <em>Create project</em> to make one.</p>') + '</div>';

    // ---- experiment card (reused from the previous layout) ----
    const expCardHTML = (e, bp, isUnfiled) => {
      const s = e.snapshot;
      const info = s ? (s.nSamples + ' samples · ' + s.nPools + ' pools · est. ' + (s.knownTotal != null ? fmtMoney(s.knownTotal) : '—')) : 'not built yet';
      const expOpen = !!EXPANDED_EXPERIMENTS[e.id];
      const bpE = isUnfiled ? null : bp;
      let batchFlag = '';
      if (bpE) {
        if (e.batchRef) { const sz = (bpE.plan && bpE.plan.sizes) ? bpE.plan.sizes[e.batchRef - 1] : null; const ok = s && sz != null && s.nSamples === sz;
          batchFlag = ok ? ' <span class="exp-badge batch-ok">batch ' + e.batchRef + '</span>' : ' <span class="exp-badge batch-warn">batch ' + e.batchRef + ' — diverges</span>'; }
        else batchFlag = ' <span class="exp-badge batch-none">not on batch plan</span>';
      }
      const flags = statusBadge(e.status) + (s ? '' : ' <span class="exp-badge nobuild">not built</span>')
        + (e.scheduledAt ? '' : ' <span class="exp-badge unsched">not scheduled</span>')
        + ((e.actualUsage && e.actualUsage.deducted && Object.keys(e.actualUsage.deducted).length) ? ' <span class="exp-badge usage-ok">materials logged</span>' : '') + batchFlag;
      let c = '<div class="exp-card' + (expOpen ? ' is-open' : '') + (CURRENT_EXP_ID === e.id ? ' is-active' : '') + '">'
        + '<div class="exp-card-head"><div class="exp-card-info"><strong>' + esc(e.name) + '</strong> ' + (e.experimentId ? '<span class="exp-id">' + esc(e.experimentId) + '</span> ' : '') + flags
        + '<div class="muted small">' + (e.date ? esc(e.date) + ' · ' : '') + info + '</div></div>'
        + '<button class="btn tiny" data-exp-act="manage" data-id="' + e.id + '">' + (expOpen ? 'Hide' : 'Manage') + '</button></div>';
      if (expOpen) {
        const dsum = s ? (s.nSamples + ' samples · ' + s.nPools + ' pools'
          + ((s.arms && s.arms.length) ? ' · ' + s.arms.map((a) => ({ unsort5: "unsort 5'", asap3: 'ASAP', sort5: "sort 5'", flex: 'Flex' }[a] || a)).join(', ') : '')
          + ((s.modalities && s.modalities.length) ? ' · ' + s.modalities.join(', ') : '')
          + (s.knownTotal != null ? ' · est. ' + fmtMoney(s.knownTotal) : '')) : 'Not built yet — open in the planner and build to populate the design.';
        const usage = e.actualUsage;
        const usageSum = (usage && usage.deducted && Object.keys(usage.deducted).some((k) => usage.deducted[k]))
          ? ('Logged — ' + Object.keys(usage.deducted).filter((k) => usage.deducted[k]).length + ' kit box(es) deducted from inventory' + (usage.recordedAt ? ' (last ' + esc(usage.recordedAt.slice(0, 10)) + ')' : '') + '.')
          : 'No materials logged yet.';
        const schedSum = e.scheduledAt ? ('Scheduled to calendar · ' + esc(String(e.scheduledAt).slice(0, 10))) : (e.date ? ('Date set: ' + esc(e.date) + ' — not yet pushed to the calendar.') : 'No date set.');
        const B = (act, label, extra) => '<button class="btn tiny' + (extra || '') + '" data-exp-act="' + act + '" data-id="' + e.id + '">' + label + '</button>';
        const batchSel = (bpE && bpE.plan && bpE.plan.sizes) ? '<label class="inline-date">Batch <select data-exp-batch="' + e.id + '"><option value="">none</option>' + bpE.plan.sizes.map((sz, i) => '<option value="' + (i + 1) + '"' + (e.batchRef === i + 1 ? ' selected' : '') + '>batch ' + (i + 1) + ' (' + sz + ')</option>').join('') + '</select></label>' : '';
        c += '<div class="exp-detail"><div class="exp-detail-head">' + roleChipHTML(e, invState) + '</div>'
          + '<p class="muted small">planned by ' + esc(e.plannedBy || '—') + '</p>'
          + '<details class="exp-sec" open><summary>Experimental design</summary><p class="small">' + dsum + '</p>'
          + '<div class="sec-actions">' + B('open', 'Open in planner') + B('pooling', 'Pooling strategy') + B('del', 'Delete experiment', ' danger') + '</div></details>'
          + '<details class="exp-sec"><summary>Experiment sheets</summary>'
          + (e.driveFolderId
              ? ('<p class="small">On Drive: <a href="https://drive.google.com/drive/folders/' + escAttr(e.driveFolderId) + '" target="_blank" rel="noopener">experiment folder</a>'
                 + (e.driveFiles && e.driveFiles.summary ? ' · <a href="https://docs.google.com/spreadsheets/d/' + escAttr(e.driveFiles.summary) + '/edit" target="_blank" rel="noopener">Experiment summary (Sheet)</a>' : '')
                 + (e.driveFiles && e.driveFiles.labels ? ' · <a href="https://docs.google.com/spreadsheets/d/' + escAttr(e.driveFiles.labels) + '/edit" target="_blank" rel="noopener">Tube labels (Sheet)</a>' : '')
                 + (e.driveFiles && e.driveFiles.library ? ' · <a href="https://docs.google.com/spreadsheets/d/' + escAttr(e.driveFiles.library) + '/edit" target="_blank" rel="noopener">Library record (Sheet)</a>' : '')
                 + (e.driveFiles && e.driveFiles.protocol ? ' · <a href="https://docs.google.com/document/d/' + escAttr(e.driveFiles.protocol) + '/edit" target="_blank" rel="noopener">Protocol — simplified (Doc)</a>' : '')
                 + (e.driveFiles && e.driveFiles.protocolFull ? ' · <a href="https://drive.google.com/file/d/' + escAttr(e.driveFiles.protocolFull) + '/view" target="_blank" rel="noopener">Full SOP (Word)</a>' : '')
                 + '</p><p class="muted small">Open the live Drive copies above, or generate a fresh download below.</p>')
              : '<p class="muted small">Build the experiment to create live Google Drive copies (Sheet + Doc) here. Until then, generate downloads below.</p>')
          + '<div class="sec-actions">' + B('drive', 'Export / refresh Drive copies') + B('packet', 'Experiment summary (xlsx)') + B('protocols', 'Protocols') + B('labels', 'Tube labels') + B('libRecord', 'Library record (xlsx)') + B('reagents', 'Reagent checklist') + '</div></details>'
          + ((e.materialVersions && e.materialVersions.length)
              ? ('<details class="exp-sec"><summary>Material versions (' + e.materialVersions.length + ')</summary>'
                 + '<p class="muted small">Each regenerate/export creates a new version. The most recent is used by default; switch back or delete below.</p>'
                 + '<table class="cost-table"><thead><tr><th>Version</th><th>Created</th><th>Files</th><th></th></tr></thead><tbody>'
                 + e.materialVersions.slice().reverse().map((v) => { const cur = (e.currentVersion === v.version); const links = [];
                     if (v.files && v.files.summary) links.push('<a href="https://docs.google.com/spreadsheets/d/' + escAttr(v.files.summary) + '/edit" target="_blank" rel="noopener">Summary</a>');
                     if (v.files && v.files.protocol) links.push('<a href="https://docs.google.com/document/d/' + escAttr(v.files.protocol) + '/edit" target="_blank" rel="noopener">Protocol</a>');
                     if (v.files && v.files.labels) links.push('<a href="https://docs.google.com/spreadsheets/d/' + escAttr(v.files.labels) + '/edit" target="_blank" rel="noopener">Labels</a>');
                     if (v.files && v.files.library) links.push('<a href="https://docs.google.com/spreadsheets/d/' + escAttr(v.files.library) + '/edit" target="_blank" rel="noopener">Library</a>');
                     return '<tr><td>v' + v.version + (cur ? ' <span class="exp-id">current</span>' : '') + '</td><td class="who">' + esc(v.createdAt || '') + '</td><td class="small">' + (links.join(' · ') || '—') + '</td>'
                       + '<td>' + (cur ? '' : '<button class="btn tiny" data-exp-act="verUse" data-id="' + e.id + '" data-ver="' + v.version + '">Use</button> ') + '<button class="btn tiny" data-exp-act="verDel" data-id="' + e.id + '" data-ver="' + v.version + '">✕</button></td></tr>'; }).join('')
                 + '</tbody></table></details>') : '')
          + '<details class="exp-sec"><summary>Scheduling</summary><p class="small">' + schedSum + '</p>'
          + '<div class="sec-actions"><label class="inline-date">Date <input type="date" data-exp-date="' + e.id + '" value="' + escAttr(e.date || '') + '" /></label>' + batchSel + B('reschedule', 'Reschedule to calendar') + '</div></details>'
          + '<details class="exp-sec"><summary>Material usage</summary><p class="small">' + usageSum + '</p>'
          + '<div class="sec-actions">' + B('recordUsage', 'Record / edit material usage') + B('inv', 'Record reagent lots') + '</div></details>'
          + '<details class="exp-sec"><summary>cDNA &amp; libraries</summary>'
          + '<p class="muted small">Library and cDNA tubes generated for this experiment, and the shared sequencing record.</p>'
          + '<div class="sec-actions">' + B('libRecord', 'Library record (xlsx)') + B('libTubes', 'Auto-populate sequencing record') + B('libSend', '→ Add to Library sheet') + '</div></details>'
          + '</div>';
      }
      c += '</div>';
      return c;
    };

    // ---- experiments panel (shared by Overview + Experiments tabs) ----
    const experimentsPanel = (d, pname, isUnfiled, heading) => {
      let x = '<div class="pm-panel"><h3>' + (heading || 'Experiments') + ' <span class="chip">' + d.list.length + ' total · ' + d.done.length + ' completed</span></h3>';
      if (!isUnfiled) {
        if (CREATE_EXP_FOR === pname) {
          x += '<div class="pm-form"><h3>New experiment in ' + esc(pname) + '</h3><div class="save-grid">'
            + '<label>Experiment name<input type="text" id="ceName" placeholder="e.g. MADI02 batch 1" /></label>'
            + '<label>Date<input type="date" id="ceDate" /></label>'
            + '<label>Planned by<input type="text" id="cePlannedBy" placeholder="e.g. Ashley" /></label>'
            + '</div><div class="row-actions"><button class="btn primary" id="ceCreate">Create experiment</button><button class="btn ghost" id="ceCancel">Cancel</button></div></div>';
        } else {
          x += '<div class="row-actions" style="margin-bottom:10px"><button class="btn primary" data-pm-add="' + escAttr(pname) + '">+ Add experiment</button></div>';
        }
      }
      x += (d.list.length ? d.list.map((e) => expCardHTML(e, d.bp, isUnfiled)).join('') : '<p class="empty">No experiments yet.</p>');
      return x + '</div>';
    };

    // ---- project workspace ----
    const workspace = (pname) => {
      const isUnfiled = pname === UNFILED;
      const d = pdata(pname, isUnfiled);
      const tabs = isUnfiled ? [['experiments', 'Experiments']]
        : [['overview', 'Overview'], ['samples', 'Samples'], ['batching', 'Batching'], ['experiments', 'Experiments'], ['files', 'Files & metadata']];
      if (!tabs.some((t) => t[0] === PM_TAB)) PM_TAB = tabs[0][0];
      const sampN = d.ps ? ((d.ps.counts && d.ps.counts.samples) || (d.ps.samples ? d.ps.samples.length : 0)) : d.totSamples;
      const subjN = (d.ps && d.ps.counts && d.ps.counts.subjects != null) ? d.ps.counts.subjects : null;
      const ribbon = [['experiments', d.list.length], ['built', d.built.length], ['completed', d.done.length], ['samples', sampN]]
        .concat(d.bp ? [['batches', d.bp.nBatches]] : []).concat([['est. cost', fmtMoney(d.total)]]);
      let w = '<div class="pm-head"><div class="pm-title"><h2>' + esc(isUnfiled ? 'Unfiled experiments' : pname) + '</h2>'
        + (d.abbrev ? '<span class="ab">' + esc(d.abbrev) + '</span>' : '') + (isUnfiled ? '' : '<span class="pm-owner-inline">Owner: ' + esc(d.owner || '—') + '</span>')
        + '<div class="pm-sp"></div>' + (isUnfiled ? '' : '<button class="btn primary" data-pm-add="' + escAttr(pname) + '">+ Add experiment</button>') + '</div>';
      w += '<div class="pm-ribbon">' + ribbon.map((r) => '<div class="pm-r"><b>' + esc(r[1]) + '</b><span>' + esc(r[0]) + '</span></div>').join('') + '</div>';
      w += '<div class="pm-tabs">' + tabs.map((t) => '<button data-pm-tab="' + t[0] + '"' + (PM_TAB === t[0] ? ' class="active"' : '') + '>' + esc(t[1]) + '</button>').join('') + '</div></div>';
      w += '<div class="pm-body"><div id="pmForms"></div>';

      if (PM_TAB === 'overview') {
        const tiles = [['experiments', d.list.length], ['built', d.built.length], ['completed', d.done.length], ['samples', sampN]]
          .concat(subjN != null ? [['subjects', subjN]] : []).concat(d.bp ? [['batches', d.bp.nBatches]] : []).concat([['est. cost', fmtMoney(d.total)]]);
        // Experiments first — the main thing you want on opening a project.
        w += experimentsPanel(d, pname, isUnfiled);
        w += '<div class="pm-panel"><h3>Project at a glance</h3><div class="pm-tiles">'
          + tiles.map((t) => '<div class="pm-tile"><b>' + esc(t[1]) + '</b><span>' + esc(t[0]) + '</span></div>').join('') + '</div>'
          + (d.mods.length ? '<div class="note" style="margin-top:12px">Modalities across project: <b>' + d.mods.map(esc).join(', ') + '</b></div>' : '')
          + (d.bp ? '<div class="note">Batch plan: <b>' + d.bp.nBatches + ' batches</b>' + (d.bp.plan && d.bp.plan.sizes ? ' · sizes [' + d.bp.plan.sizes.join(', ') + ']' : '') + ' · balanced on ' + ((d.bp.balance || []).map(esc).join(', ') || 'n/a') + '</div>'
              : '<div class="note">No batch plan yet — add samples, then plan a batch.</div>')
          + '<div class="pm-quick" style="margin-top:12px"><button class="btn" data-pm-tab="samples">＋ Add / view samples</button>'
          + '<button class="btn" data-pm-tab="batching">⟐ Plan a batch</button></div></div>';
      } else if (PM_TAB === 'samples') {
        w += '<div class="pm-panel"><h3>Project samples</h3><p class="sub">Upload the metadata workbook (add more any time). Tick the samples to include in batching.</p><div class="bx-host" data-bx-project="' + escAttr(pname) + '" data-bx-mode="samples"></div></div>';
      } else if (PM_TAB === 'batching') {
        w += '<div class="pm-panel"><h3>Plan a batch</h3><p class="sub">Confounder-balanced batches over the samples you selected in the Samples tab.</p><div class="bx-host" data-bx-project="' + escAttr(pname) + '" data-bx-mode="batching"></div></div>';
      } else if (PM_TAB === 'experiments') {
        w += experimentsPanel(d, pname, isUnfiled);
      } else if (PM_TAB === 'files') {
        w += '<div class="pm-panel"><h3>Project metadata &amp; files</h3><p class="sub">The uploaded workbook is stored on the project (formatting &amp; formulas preserved).</p><div class="bx-host" data-bx-project="' + escAttr(pname) + '" data-bx-mode="files"></div></div>';
        w += '<div class="pm-panel"><h3>Project exports &amp; actions</h3><div class="row-actions">'
          + '<button class="btn primary" data-proj-act="projSummaryDrive" data-proj="' + escAttr(pname) + '">Project summary → Drive</button>'
          + '<button class="btn ghost" data-proj-act="projSummaryDl" data-proj="' + escAttr(pname) + '">Download project summary</button>'
          + (function () { const pr = d.pr; return (pr && pr.projectSummaryFileId) ? '<a class="btn ghost" href="https://docs.google.com/spreadsheets/d/' + escAttr(pr.projectSummaryFileId) + '/edit" target="_blank" rel="noopener">Open summary in Drive</a>' : ''; })()
          + '<button class="btn ghost" data-proj-act="projReagents" data-proj="' + escAttr(pname) + '">Export project reagents + cost</button>'
          + '<button class="btn ghost" data-proj-act="projBatches" data-proj="' + escAttr(pname) + '">Export batches + samples</button>'
          + '<button class="btn ghost danger" data-proj-act="delProj" data-proj="' + escAttr(pname) + '">Delete project</button>'
          + '</div></div>';
      }
      w += '</div>';
      return w;
    };

    const mainHTML = (PM_VIEW === 'project' && PM_ACTIVE) ? workspace(PM_ACTIVE) : board;
    host.innerHTML = '<div class="pm-shell"><aside class="pm-rail">' + rail + '</aside><div class="pm-main">' + mainHTML + '</div></div>';

    // ---- wiring ----
    const bindNew = (id) => { const b = $('#' + id); if (b) b.addEventListener('click', showNewProjectForm); };
    bindNew('pmNew'); bindNew('pmNew2');
    { const b = $('#exportStoreBtn'); if (b) b.addEventListener('click', exportStoreJSON); }
    { const i = $('#importStoreInput'); if (i) i.addEventListener('change', (e) => { const f = e.target.files[0]; if (f) importStoreJSON(f); e.target.value = ''; }); }
    { const b = $('#pmBoardBtn'); if (b) b.addEventListener('click', () => { PM_VIEW = 'board'; PM_ACTIVE = null; renderManage(); }); }
    { const s = $('#pmSearch'); if (s) s.addEventListener('input', () => { PM_SEARCH = s.value; renderManage(); setTimeout(() => { const el = $('#pmSearch'); if (el) { el.focus(); el.selectionStart = el.selectionEnd = el.value.length; } }, 0); }); }

    host.querySelectorAll('[data-pm-proj]').forEach((el) => el.addEventListener('click', () => pmOpen(el.dataset.pmProj, PM_ACTIVE === el.dataset.pmProj ? PM_TAB : 'overview')));
    host.querySelectorAll('[data-pm-tab]').forEach((el) => el.addEventListener('click', () => { PM_TAB = el.dataset.pmTab; renderManage(); }));
    host.querySelectorAll('[data-pm-add]').forEach((el) => el.addEventListener('click', () => { CREATE_EXP_FOR = el.dataset.pmAdd; pmOpen(el.dataset.pmAdd, 'experiments'); const f = $('#ceName'); if (f) f.focus(); }));

    host.querySelectorAll('[data-proj-act]').forEach((b) => b.addEventListener('click', () => {
      const p = b.dataset.proj, act = b.dataset.projAct;
      if (act === 'projSummaryDrive') exportProjectSummaryToDrive(p);
      else if (act === 'projSummaryDl') downloadProjectSummary(p);
      else if (act === 'projReagents') projectReagentXlsx(p);
      else if (act === 'projBatches') projectBatchXlsx(p);
      else if (act === 'openBatch') pmOpen(p, 'batching');
      else if (act === 'delProj') {
        if (confirm('Delete project “' + p + '”? Its experiments are kept but become unfiled.')) {
          Store.deleteProject(p);
          driveApi({ action: 'trashByName', name: p }).catch(() => {});
          Store.allExperiments().forEach((e) => { if ((e.project || '') === p) { e.project = ''; Store.saveExperiment(e); } });
          PM_ACTIVE = null; PM_VIEW = 'board'; renderManage();
        }
      }
    }));

    if (CREATE_EXP_FOR) {
      const cx = $('#ceCancel'); if (cx) cx.addEventListener('click', () => { CREATE_EXP_FOR = null; renderManage(); });
      const cc = $('#ceCreate'); if (cc) cc.addEventListener('click', () => {
        const name = ($('#ceName').value || '').trim();
        if (!name) { alert('Give the experiment a name.'); return; }
        const proj = CREATE_EXP_FOR; CREATE_EXP_FOR = null;
        createExperimentUI({ name: name, project: proj, date: $('#ceDate').value || '', plannedBy: ($('#cePlannedBy').value || '').trim() });
      });
    }

    host.querySelectorAll('input[data-exp-date]').forEach((inp) => inp.addEventListener('change', () => {
      const rec = Store.getExperiment(inp.dataset.expDate); if (!rec) return;
      rec.date = inp.value || ''; Store.saveExperiment(rec); renderManage();
      if (window.Scheduling) Scheduling.render($('#schedulingContent'));
    }));
    host.querySelectorAll('select[data-exp-batch]').forEach((sel) => sel.addEventListener('change', () => {
      const rec = Store.getExperiment(sel.dataset.expBatch); if (!rec) return;
      rec.batchRef = sel.value ? Number(sel.value) : null; Store.saveExperiment(rec); renderManage();
    }));

    host.querySelectorAll('button[data-exp-act]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.id, act = b.dataset.expAct;
      if (act === 'manage') {
        const wasOpen = !!EXPANDED_EXPERIMENTS[id];
        EXPANDED_EXPERIMENTS = {};
        if (!wasOpen) { EXPANDED_EXPERIMENTS[id] = true; CURRENT_EXP_ID = id; const r = Store.getExperiment(id); CURRENT_PROJECT = r ? (r.project || null) : CURRENT_PROJECT; updatePlanExpBar(); }
        renderManage();
      }
      else if (act === 'open') openExperiment(id);
      else if (act === 'drive') {
        const r = Store.getExperiment(id);
        if (!r || !r.snapshot) { alert('Build the experiment first (Open in planner → build), then it can be exported to Drive.'); return; }
        if (!confirm('This will generate a NEW version of the experiment materials (summary, protocol, labels, library) in Drive. The previous version is kept. Continue?')) return;
        openExperiment(id);
        try { openExperimentProtocols(id); } catch (err) { /* protocol render optional */ }
        exportExperimentToDrive(r, { newVersion: true }).then(() => renderManage()).catch(() => renderManage());
      }
      else if (act === 'verUse') { const r = Store.getExperiment(id); const ver = parseInt(b.getAttribute('data-ver'), 10); const v = (r.materialVersions || []).filter((x) => x.version === ver)[0]; if (v) { r.currentVersion = ver; r.driveFiles = Object.assign({}, v.files); Store.saveExperiment(r); renderManage(); } }
      else if (act === 'verDel') { const r = Store.getExperiment(id); const ver = parseInt(b.getAttribute('data-ver'), 10); const v = (r.materialVersions || []).filter((x) => x.version === ver)[0];
        if (v && confirm('Delete materials version v' + ver + '? This trashes its Drive folder.')) { r.materialVersions = (r.materialVersions || []).filter((x) => x.version !== ver); if (v.folderId) driveApi({ action: 'trash', id: v.folderId }).catch(() => {}); if (r.currentVersion === ver) { const latest = r.materialVersions[r.materialVersions.length - 1]; r.currentVersion = latest ? latest.version : null; r.driveFiles = latest ? Object.assign({}, latest.files) : {}; } Store.saveExperiment(r); renderManage(); } }
      else if (act === 'reschedule') { CURRENT_EXP_ID = id; updatePlanExpBar(); selectTop('plan', 'scheduling'); }
      else if (act === 'inv') recordInventoryUI(id);
      else if (act === 'del') { const r = Store.getExperiment(id); if (r && confirm('Delete “' + r.name + '”? This cannot be undone.')) { if (CURRENT_EXP_ID === id) { CURRENT_EXP_ID = null; updatePlanExpBar(); } const folder = r.driveFolderId; Store.deleteExperiment(id); if (folder) driveApi({ action: 'trash', id: folder }).catch(() => {}); pushReservedToSheet(); renderManage(); } }
      else if (act === 'packet') experimentWorkbookXlsx(id);
      else if (act === 'protocols') openExperimentProtocols(id);
      else if (act === 'labels') { openExperiment(id); generateTubeLabels(); }
      else if (act === 'libRecord') { openExperiment(id); generateLibraryRecord(); }
      else if (act === 'libSend') { openExperiment(id); sendLibraryToSheet(); }
      else if (act === 'libTubes') { openExperiment(id); sendLibraryTubesToRecord(); }
      else if (act === 'pooling') { openExperiment(id); downloadPoolingXlsx(); }
      else if (act === 'recordUsage') recordUsageUI(id);
      else if (act === 'reagents') experimentReagentChecklist(id);
    }));

    host.querySelectorAll('.bx-host[data-bx-project]').forEach((el) => { if (window.BatchingUI) BatchingUI.mount(el, el.dataset.bxProject, el.dataset.bxMode); });

    inventoryBadge();
  }


  function showNewProjectForm() {
    const box = $('#pmForms'); if (!box) return;
    box.innerHTML = '<div class="pm-form"><h3>New project</h3><div class="save-grid">'
      + '<label>Project name<input type="text" id="npName" placeholder="e.g. MADI dyads" /></label>'
      + '<label>Project ID (2&ndash;3 letters)<input type="text" id="npAbbrev" maxlength="3" placeholder="e.g. BCP" style="text-transform:uppercase" /></label>'
      + '<label>Owner<input type="text" id="npOwner" placeholder="e.g. Ashley" /></label>'
      + '</div><div class="row-actions"><button class="btn primary" id="npCreate">Create project</button><button class="btn ghost" id="npCancel">Cancel</button></div></div>';
    $('#npCancel').addEventListener('click', () => { box.innerHTML = ''; });
    $('#npCreate').addEventListener('click', () => {
      const name = ($('#npName').value || '').trim();
      if (!name) { alert('Enter a project name.'); return; }
      const abbrev = ($('#npAbbrev').value || '').trim().toUpperCase();
      if (!/^[A-Z]{2,3}$/.test(abbrev)) { alert('Enter a 2\u20133 letter Project ID (letters only), e.g. BCP.'); return; }
      if (Store.allProjects().some((p) => (p.abbreviation || '').toUpperCase() === abbrev)) { alert('Project ID \u201c' + abbrev + '\u201d is already used by another project. Choose a different one.'); return; }
      Store.saveProject({ name: name, abbreviation: abbrev, owner: ($('#npOwner').value || '').trim() });
      driveApi({ action: 'ensurePath', project: name }).catch(() => {});   // create the Drive project folder
      box.innerHTML = ''; pmOpen(name, 'overview');
    });
  }

  function experimentReagentChecklist(id) {
    const rec = Store.getExperiment(id);
    if (!rec || !rec.snapshot) { alert('Build this experiment first (Open in planner \u2192 Build the plan \u2192 Save).'); return; }
    const s = rec.snapshot;
    const rows = [['\u2713', 'Category', 'Reagent', 'Item ID', 'Quantity', 'Unit']];
    (s.reagents || []).forEach((r) => rows.push(['', r.category || '', r.reagent || '', r.itemId || '', (r.quantity != null ? r.quantity : r.totalAmount), r.units || '']));
    (s.lineItems || []).filter((li) => li.category === '10x kits').forEach((li) => rows.push(['', '10x kits', li.label || '', li.itemId || '', li.qty, li.unit || 'kits']));
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [{ wch: 4 }, { wch: 16 }, { wch: 34 }, { wch: 9 }, { wch: 12 }, { wch: 10 }];
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Reagent checklist');
    XLSX.writeFile(wb, 'reagent_checklist_' + projectLabel(rec.name) + '.xlsx');
  }

  // ---- helpers --------------------------------------------------------------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
  function escAttr(s) { return esc(s).replace(/"/g, '&quot;'); }
  // ---- boot -----------------------------------------------------------------
  // one-time migration: experiment IDs now join with a dash (BCP-1, not BCP_1)
  function migrateExpIdsToDash() {
    try { (Store.allExperiments() || []).forEach((rec) => { if (rec.experimentId && /_\d+\s*$/.test(rec.experimentId)) { rec.experimentId = rec.experimentId.replace(/_(\d+)\s*$/, '-$1'); Store.saveExperiment(rec); } }); } catch (e) { /* */ }
  }
  document.addEventListener('DOMContentLoaded', () => {
    migrateExpIdsToDash();
    initTabs();
    initGrid();
    renderOptions();
    initPopulationBuilder();
    initPlanUI();
    loadData();
    resetPoolingPreview();

    $('#runPlan').addEventListener('click', runPlan);
    $('#loadExample').addEventListener('click', loadMadiExample);
    $('#addGridRow').addEventListener('click', () => addRow());
    $('#addGridCol').addEventListener('click', () => addColumn());
    $('#clearGrid').addEventListener('click', () => { if (!GRID_ROWS.length || confirm('Clear all samples?')) clearGrid(); });
    const blBtn = $('#batchLoadBtn');
    if (blBtn) blBtn.addEventListener('click', () => {
      const cur = CURRENT_EXP_ID ? Store.getExperiment(CURRENT_EXP_ID) : null;
      const proj = (cur && cur.project) ? cur.project : CURRENT_PROJECT;
      const bp = proj ? readBatchPlan(proj) : null;
      const n = Number($('#batchLoadSel').value);
      if (!bp) { alert('No batch plan found for this project. Make one on the Plan project tab.'); return; }
      if (GRID_ROWS.length && !confirm('Replace the current samples with batch ' + n + '?')) return;
      const loaded = loadBatchIntoGrid(bp, n);
      const note = $('#batchLoadNote'); if (note) note.textContent = loaded ? ('Loaded ' + loaded + ' samples from batch ' + n) : 'That batch has no samples';
    });

    $('#computePooling').addEventListener('click', () => runComputePooling(true, true));
    $('#downloadPooling').addEventListener('click', downloadPoolingXlsx);
    const tlb = $('#tubeLabelsBtn'); if (tlb) tlb.addEventListener('click', generateTubeLabels);
    $('#poolingReupload').addEventListener('change', (e) => {
      const f = e.target.files[0];
      if (f) handlePoolingReupload(f);
      e.target.value = '';
    });
    $('#poolingStatus').addEventListener('click', (e) => {
      if (e.target.id === 'clearPoolingOverrideInline') { POOL_OVERRIDE = null; runComputePooling(); }
    });

    // experiments / projects — hydrate from the shared Drive store first, then render
    Store.hydrateFromDrive().then((res) => {
      healExperimentBlobs();   // migrate any base64 images off records so they sync cleanly
      renderManage();
      updatePlanExpBar();
      if (typeof refreshProjectDatalist === 'function') refreshProjectDatalist();
      if (!res.ok) console.warn('[experiments] Drive store unavailable; using local cache.');
    });
    renderManage();
    updatePlanExpBar();
    updateContextBar();
    wireContextBar();
    selectTop('projects');
    // keep an open tab in sync with others' changes: re-pull when it regains focus
    let _lastSync = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - _lastSync > 5000) {
        _lastSync = Date.now();
        Store.hydrateFromDrive().then(() => { renderManage(); updatePlanExpBar(); });
      }
    });
    const sp = $('#savePlanBtn'); if (sp) sp.addEventListener('click', saveExperimentUI);
    const bp = $('#backToProjectsBtn'); if (bp) bp.addEventListener('click', () => { selectTop('projects'); });
  });
})();
