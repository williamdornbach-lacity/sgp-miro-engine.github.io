/**
 * South Griffith Park Interactive Miro Flowchart Constraint & ROM Cost Engine
 * Runs 100% client-side on Miro Free Plan via Miro Web SDK v2.
 */

const APP_METADATA_KEY = 'sgp_rom_logic_v1';
const SUMMARY_NOTE_TAG = '[SGP_LIVE_ROM_SUMMARY]';

let RULES = null;
// State: maps decisionPoint.id -> selected option.id
let selectedOptions = {};
// Canvas item cache mapped to rules
let boardBindings = {
  decisionNodes: {}, // dpId -> { shape, connectors: { optId -> { connector, stickyNote } } }
  summarySticky: null
};

const stripHtml = (html = '') =>
  html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

const formatCurrencyM = (dollars) => `$${(dollars / 1_000_000).toFixed(2)}M`;

async function init() {
  const res = await fetch('./rules.json');
  RULES = await res.json();

  // Default to Alternative 1: Strengthen on initial load
  selectedOptions = { ...RULES.scenarios.alt_1_strengthen.defaultSelections };

  await miro.board.ui.on('icon:click', async () => {
    await miro.board.ui.openPanel({ url: 'index.html' });
  });

  // Listen to direct user clicks on the Miro canvas (shapes, arrows, sticky notes)
  miro.board.ui.on('selection:update', handleCanvasSelection);

  await syncBoardBindings(false);
  renderPanelUI();
  await evaluateAndSyncCanvas();
  setStatus('Connected to board. Click any diamond, arrow, or sticky note.');
}

/**
 * Scans existing Miro items and binds green decision diamonds, labeled arrows,
 * and adjacent yellow "Key Dependencies:" sticky notes without altering layout.
 */
async function syncBoardBindings(forceRebind = false) {
  const shapes = await miro.board.get({ type: 'shape' });
  const connectors = await miro.board.get({ type: 'connector' });
  const stickies = await miro.board.get({ type: 'sticky_note' });

  // Locate existing live summary sticky note if present
  boardBindings.summarySticky =
    stickies.find((s) => stripHtml(s.content).includes(SUMMARY_NOTE_TAG)) || null;

  for (const dp of RULES.decisionPoints) {
    const regex = new RegExp(dp.boardMatchPattern, 'i');
    const matchedShape = shapes.find((sh) => regex.test(stripHtml(sh.content)));

    if (!matchedShape) continue;

    // Persist metadata binding onto the colleague's existing green diamond
    await matchedShape.setMetadata(APP_METADATA_KEY, { role: 'decision_node', dpId: dp.id });

    // Find connectors attached to this decision diamond
    const attachedConnectors = connectors.filter(
      (c) => c.start?.item === matchedShape.id || c.end?.item === matchedShape.id
    );

    const optionMap = {};
    for (const opt of dp.options) {
      const optRegex = new RegExp(opt.connectorMatchPattern, 'i');
      const matchedConn = attachedConnectors.find((c) => {
        const captionText = (c.captions || []).map((cap) => stripHtml(cap.content)).join(' ');
        return optRegex.test(captionText);
      });

      let matchedSticky = null;
      if (matchedConn) {
        await matchedConn.setMetadata(APP_METADATA_KEY, {
          role: 'option_connector',
          dpId: dp.id,
          optId: opt.id
        });

        // Find the yellow sticky note connected at the far end of this arrow
        const targetId =
          matchedConn.start?.item === matchedShape.id ? matchedConn.end?.item : matchedConn.start?.item;
        matchedSticky = stickies.find((st) => st.id === targetId) || null;

        if (matchedSticky) {
          await matchedSticky.setMetadata(APP_METADATA_KEY, {
            role: 'consequence_sticky',
            dpId: dp.id,
            optId: opt.id
          });
        }
      }

      optionMap[opt.id] = { connector: matchedConn || null, stickyNote: matchedSticky };
    }

    boardBindings.decisionNodes[dp.id] = {
      shape: matchedShape,
      connectors: optionMap
    };
  }

  if (forceRebind) {
    await evaluateAndSyncCanvas();
    setStatus(`Synced ${Object.keys(boardBindings.decisionNodes).length} decision node(s) on canvas.`);
  }
}

/**
 * Handles direct clicks on Miro board items so users can interact with the diagram itself.
 */
async function handleCanvasSelection(event) {
  const items = event.items || [];
  if (items.length !== 1) return;

  const item = items[0];
  const meta = await item.getMetadata(APP_METADATA_KEY);
  if (!meta || !meta.dpId) return;

  const dp = RULES.decisionPoints.find((d) => d.id === meta.dpId);
  if (!dp) return;

  if (meta.role === 'option_connector' || meta.role === 'consequence_sticky') {
    await selectOption(dp.id, meta.optId);
  } else if (meta.role === 'decision_node') {
    // Clicking the green diamond cycles through its available options
    const idx = dp.options.findIndex((o) => o.id === selectedOptions[dp.id]);
    const nextOpt = dp.options[(idx + 1) % dp.options.length];
    await selectOption(dp.id, nextOpt.id);
  }
}

/**
 * Selects an option for a decision point and resolves downstream incompatibilities.
 */
async function selectOption(dpId, optId) {
  selectedOptions[dpId] = optId;

  const dp = RULES.decisionPoints.find((d) => d.id === dpId);
  const chosen = dp?.options.find((o) => o.id === optId);

  // Enforce mutual exclusivity (e.g., Community Center at Area A vs. Area J)
  if (chosen?.incompatibleOptions?.length) {
    for (const otherDp of RULES.decisionPoints) {
      if (otherDp.id === dpId) continue;
      const currentOtherOpt = selectedOptions[otherDp.id];
      if (chosen.incompatibleOptions.includes(currentOtherOpt)) {
        const fallback = otherDp.options.find(
          (o) => !chosen.incompatibleOptions.includes(o.id)
        );
        if (fallback) selectedOptions[otherDp.id] = fallback.id;
      }
    }
  }

  renderPanelUI();
  await evaluateAndSyncCanvas();
}

window.applyScenario = async (scenarioKey) => {
  const scenario = RULES.scenarios[scenarioKey];
  if (!scenario) return;
  selectedOptions = { ...scenario.defaultSelections };
  renderPanelUI();
  await evaluateAndSyncCanvas();
  setStatus(`Loaded ${scenario.label}.`);
};

window.syncBoardBindings = syncBoardBindings;

/**
 * Evaluates totals, dependencies, and exclusions, then updates Miro canvas visuals
 * (highlighting active branches, dimming inactive branches, and updating the live summary note).
 */
async function evaluateAndSyncCanvas() {
  let totalCost = 0;
  let totalAcres = 0;
  const activeDeps = new Set();
  const activeExcls = new Set(RULES.globalExclusions.slice(0, 4));
  const incompatibleSet = new Set();

  // 1. Aggregate selected options
  for (const dp of RULES.decisionPoints) {
    const opt = dp.options.find((o) => o.id === selectedOptions[dp.id]) || dp.options[0];
    totalCost += opt.escalatedCost2030 || 0;
    totalAcres += opt.acres || 0;
    (opt.dependencies || []).forEach((d) => activeDeps.add(`[Area ${dp.areaCode}] ${d}`));
    (opt.exclusions || []).forEach((e) => activeExcls.add(`[Area ${dp.areaCode}] ${e}`));
    (opt.incompatibleOptions || []).forEach((inc) => incompatibleSet.add(inc));
  }

  // Check if current selection matches one of the 3 official ROM scenarios
  let matchedScenario = null;
  for (const [key, sc] of Object.entries(RULES.scenarios)) {
    const isMatch = Object.entries(sc.defaultSelections).every(
      ([dpId, optId]) => selectedOptions[dpId] === optId
    );
    if (isMatch) {
      matchedScenario = sc;
      // Use exact official PDF summary acreage/cost to prevent sub-acre rounding drift
      totalCost = sc.officialTotalCost;
      totalAcres = sc.officialAcres;
      break;
    }
  }

  // 2. Update Sidebar KPIs & Lists
  document.getElementById('kpi-cost').textContent = formatCurrencyM(totalCost);
  document.getElementById('kpi-acres').textContent = `${totalAcres.toFixed(1)} ac`;

  const badge = document.getElementById('scenario-match-badge');
  if (matchedScenario) {
    badge.className = 'badge badge-ok';
    badge.textContent = `Matches ${matchedScenario.label}`;
  } else {
    badge.className = 'badge badge-warn';
    badge.textContent = 'Hybrid / Custom Scenario Mix';
  }

  document.querySelectorAll('.btn-row button').forEach((btn) => btn.classList.remove('active'));
  if (matchedScenario) {
    const activeKey = Object.keys(RULES.scenarios).find(
      (k) => RULES.scenarios[k].label === matchedScenario.label
    );
    document.getElementById(`btn-${activeKey}`)?.classList.add('active');
  }

  document.getElementById('dep-list').innerHTML = [...activeDeps]
    .map((d) => `<li>${d}</li>`)
    .join('');
  document.getElementById('excl-list').innerHTML = [...activeExcls]
    .map((e) => `<li>${e}</li>`)
    .join('');

  // 3. Visually style mapped nodes, connectors, and sticky notes on the Miro board
  for (const dp of RULES.decisionPoints) {
    const binding = boardBindings.decisionNodes[dp.id];
    if (!binding) continue;

    const chosenOptId = selectedOptions[dp.id];

    for (const opt of dp.options) {
      const branch = binding.connectors[opt.id];
      if (!branch) continue;

      const isSelected = opt.id === chosenOptId;
      const isConflict = incompatibleSet.has(opt.id);

      if (branch.connector) {
        branch.connector.style.strokeColor = isSelected
          ? '#059669'
          : isConflict
          ? '#dc2626'
          : '#94a3b8';
        branch.connector.style.strokeWidth = isSelected ? 4 : 1.5;
        await branch.connector.sync();
      }

      if (branch.stickyNote) {
        branch.stickyNote.style.fillColor = isSelected
          ? 'light_yellow'
          : isConflict
          ? 'light_pink'
          : 'gray';
        await branch.stickyNote.sync();
      }
    }
  }

  // 4. Create or update the live ROM Summary sticky note on the canvas
  await upsertSummarySticky({
    scenarioLabel: matchedScenario ? matchedScenario.label : 'Custom Hybrid Scenario',
    totalCost,
    totalAcres,
    deps: [...activeDeps].slice(0, 5),
    excls: [...activeExcls].slice(0, 4)
  });
}

async function upsertSummarySticky({ scenarioLabel, totalCost, totalAcres, deps, excls }) {
  const htmlContent = [
    `<p><strong>${SUMMARY_NOTE_TAG}</strong></p>`,
    `<p><strong>Active Scenario:</strong> ${scenarioLabel}</p>`,
    `<p><strong>Jan 2030 Escalated Cost:</strong> ${formatCurrencyM(totalCost)} (${totalAcres.toFixed(1)} ac)</p>`,
    `<p><strong>Active Dependencies (${deps.length}):</strong><br/>• ${deps.join('<br/>• ')}</p>`,
    `<p><strong>Key Exclusions:</strong><br/>• ${excls.join('<br/>• ')}</p>`
  ].join('');

  if (boardBindings.summarySticky) {
    boardBindings.summarySticky.content = htmlContent;
    await boardBindings.summarySticky.sync();
    return;
  }

  // Position near the Start node if found, otherwise at viewport center
  const shapes = await miro.board.get({ type: 'shape' });
  const startNode = shapes.find((s) => /^start$/i.test(stripHtml(s.content)));

  boardBindings.summarySticky = await miro.board.createStickyNote({
    content: htmlContent,
    style: { fillColor: 'light_blue' },
    x: startNode ? startNode.x + 480 : 0,
    y: startNode ? startNode.y : 0,
    width: 340
  });
}

function renderPanelUI() {
  const container = document.getElementById('dp-controls');
  container.innerHTML = RULES.decisionPoints
    .map((dp) => {
      const optionsHtml = dp.options
        .map(
          (opt) =>
            `<option value="${opt.id}" ${
              selectedOptions[dp.id] === opt.id ? 'selected' : ''
            }>${opt.scenarioTag}: ${opt.label} (${formatCurrencyM(opt.escalatedCost2030)})</option>`
        )
        .join('');
      return `
        <div class="dp-item">
          <div class="dp-title">${dp.title}</div>
          <select data-dp="${dp.id}">${optionsHtml}</select>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('select').forEach((sel) => {
    sel.addEventListener('change', (e) => selectOption(e.target.dataset.dp, e.target.value));
  });
}

function setStatus(msg) {
  document.getElementById('status').textContent = msg;
}

init();