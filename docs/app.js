(() => {
  "use strict";

  const DOC_BASE = "https://github.com/patrick-leb/escoffier/blob/main/docs/";

  const ROLES = {
    executive: {
      badge: "Final Authority",
      title: "You · Executive Chef",
      summary:
        "You set priorities, review proposals, and approve sensitive-path merges. Install a consent verifier to also approve every dispatch and schedule change.",
      can: [
        "Give plain-English orders (typed mode and optional landing) and ask Head Chef for briefings or pass_status.",
        "Review proposals and resolve escalated human_decision items via pass_recover (action: 'answer').",
        "Approve sensitive-path merges and complete independent consent when verifyConsent is installed."
      ],
      cannot: [
        "With a verifier installed, a chat reply saying “approved” never authorizes dispatch.",
        "With a verifier installed, no agent or scripted form reply can sign on your behalf."
      ],
      ref: "docs/flow.md & docs/safety.md",
      docUrl: DOC_BASE + "safety.md",
      avatarSvg: `<svg width="46" height="46" viewBox="0 0 58 58" fill="none">
        <circle cx="29" cy="36" r="13" fill="#F6D5BA" stroke="#241C18" stroke-width="2"/>
        <path d="M17 26C16 17 22 12 29 12C36 12 42 17 41 26H17Z" fill="#FFFDF9" stroke="#241C18" stroke-width="2"/>
        <rect x="16" y="23" width="26" height="5" rx="2" fill="#D99226" stroke="#241C18" stroke-width="1.8"/>
        <circle cx="25" cy="35" r="1.8" fill="#241C18"/><circle cx="33" cy="35" r="1.8" fill="#241C18"/>
        <path d="M26 40C27.5 42 30.5 42 32 40" stroke="#241C18" stroke-width="1.8" stroke-linecap="round"/>
      </svg>`
    },
    head: {
      badge: "Primary Coordinator",
      title: "Head Chef",
      summary:
        "Your conversational entry point at headRoot. Head Chef reads Pass status, prepares briefings, saves proposed orders, and can also just chat without creating an order.",
      can: [
        "Call closed-schema tools: pass_status, pass_briefing, pass_plan, pass_dispatch, pass_schedule, pass_settings, pass_recover, pass_knowledge (plus pass_register_project on Home HQ).",
        "Answer ordinary conversation directly without touching repositories."
      ],
      cannot: [
        "Never edits source code or runs arbitrary shell commands.",
        "Cannot self-approve dispatch or schedule changes when verifyConsent is installed."
      ],
      ref: "docs/tools.md & docs/flow.md",
      docUrl: DOC_BASE + "tools.md",
      avatarSvg: `<svg width="46" height="46" viewBox="0 0 58 58" fill="none">
        <circle cx="29" cy="37" r="12" fill="#F7D7BC" stroke="#241C18" stroke-width="2"/>
        <path d="M18 27V23C15 21 15 16 19 15C21 11 25 10 29 10C33 10 37 11 39 15C43 16 43 21 40 23V27H18Z" fill="#FFFDF9" stroke="#241C18" stroke-width="2" stroke-linejoin="round"/>
        <rect x="18" y="24" width="22" height="4.5" rx="2" fill="#C8553D" stroke="#241C18" stroke-width="1.7"/>
        <circle cx="25" cy="36" r="1.7" fill="#241C18"/><circle cx="33" cy="36" r="1.7" fill="#241C18"/>
        <path d="M26 41C27.5 43 30.5 43 32 41" stroke="#241C18" stroke-width="1.7" stroke-linecap="round"/>
      </svg>`
    },
    sous: {
      badge: "Kitchen Repairs · Opt-in",
      title: "Sous Chef",
      summary:
        "An opt-in check in the host that watches the kitchen itself. When an order fails, a cook stalls or an update is rolled back, it orders a fix with a regression test at the station that holds Escoffier’s code.",
      can: [
        "Order one fix at a time, at most five a day, for problems in the kitchen itself.",
        "Tell the chat that gave an order when its cook stops making progress."
      ],
      cannot: [
        "Never edits code itself. The station’s cooks do, with the usual CI and review.",
        "Never starts a second fix when a fix fails, and never skips a sensitive-path stop."
      ],
      ref: "docs/sous-chef.md",
      docUrl: DOC_BASE + "sous-chef.md",
      avatarSvg: `<svg width="46" height="46" viewBox="0 0 58 58" fill="none">
        <circle cx="29" cy="36" r="12" fill="#E9BE9E" stroke="#241C18" stroke-width="2"/>
        <path d="M18 26C18 18 22 14 29 14C36 14 40 18 40 26H18Z" fill="#FFFDF9" stroke="#241C18" stroke-width="2"/>
        <rect x="18" y="23" width="22" height="4.5" rx="2" fill="#3A7D5C" stroke="#241C18" stroke-width="1.7"/>
        <circle cx="24.5" cy="35" r="3.6" fill="#FFFDF9" fill-opacity="0.5" stroke="#241C18" stroke-width="1.5"/>
        <circle cx="33.5" cy="35" r="3.6" fill="#FFFDF9" fill-opacity="0.5" stroke="#241C18" stroke-width="1.5"/>
        <circle cx="24.5" cy="35" r="1.3" fill="#241C18"/><circle cx="33.5" cy="35" r="1.3" fill="#241C18"/>
      </svg>`
    },
    aboyeur: {
      badge: "Read-Only Intake",
      title: "Aboyeur",
      summary:
        "Scans configured, opt-in ticket sources (GitHub at Home or verified read-only Jira MCP at Work) and brings candidate identifiers to The Pass.",
      can: [
        "Report scoped candidate metadata (source, provider, revision, eligibility).",
        "Require verified site-specific Jira MCP scope on Work before every run."
      ],
      cannot: [
        "Never assigns, comments on, or transitions tickets—discovery is strictly read-only.",
        "Never includes raw ticket prose or turns unverified reports into authorized work."
      ],
      ref: "docs/safety.md & docs/providers.md",
      docUrl: DOC_BASE + "safety.md",
      avatarSvg: `<svg width="46" height="46" viewBox="0 0 58 58" fill="none">
        <path d="M13 44C13 28 20 21 29 21C38 21 45 28 45 44H13Z" fill="#E2A43B" stroke="#241C18" stroke-width="2"/>
        <rect x="26" y="14" width="6" height="7" rx="3" fill="#FFFDF9" stroke="#241C18" stroke-width="1.8"/>
        <rect x="9" y="42" width="40" height="6" rx="3" fill="#241C18"/>
        <circle cx="24" cy="34" r="1.8" fill="#241C18"/><circle cx="34" cy="34" r="1.8" fill="#241C18"/>
      </svg>`
    },
    pass: {
      badge: "Local SQLite Ledger",
      title: "The Pass (pass.sqlite)",
      summary:
        "The single durable local ledger living alongside your private policy. It records orders, dependency graphs, slot reservations, task leases, worktrees, station knowledge, and pending decisions, waking live workers via onWrite and a single deadline timer.",
      can: [
        "Commit terminal reports atomically with batch and wake live workers via onWrite + cross-process watch.",
        "Prevent double-booking with Pass and legacy board occupancy. Archive verified failed tickets under the board lock.",
        "Run a single exact-deadline timer for schedules, retries, follow-through, and external-merge checks."
      ],
      cannot: [
        "Never grants permissions or exposes raw SQL commands to agents.",
        "A queued prompt alone never counts as verified delivery—forge evidence still rules."
      ],
      ref: "docs/flow.md & docs/recovery.md",
      docUrl: DOC_BASE + "recovery.md",
      avatarSvg: `<svg width="46" height="46" viewBox="0 0 58 58" fill="none">
        <rect x="7" y="18" width="44" height="26" rx="7" fill="#E6CAA4" stroke="#241C18" stroke-width="2"/>
        <rect x="7" y="15" width="44" height="9" rx="4.5" fill="#C99660" stroke="#241C18" stroke-width="2"/>
        <rect x="17" y="28" width="24" height="10" rx="3" fill="#45698C" stroke="#241C18" stroke-width="1.6"/>
      </svg>`
    },
    rail: {
      badge: "Escoffier 0.4 · Read-Only",
      title: "The Rail",
      summary:
        "A thin read-only Rail over escoffier.rail RPC: calm master-detail triage list + inspector in OpenCode Desktop (with Stations & Automations tabs) and 3-column Kanban in Terminal (/rail plus sidebar), updated via changed push events.",
      can: [
        "Display live active orders, failures (kept visible in Orders/Cooking), open human decisions, hold reasons, and searchable history (*).",
        "Inspect registered Stations, supervisor telemetry, pending knowledge count, capacity slots, and Pass occupancy.",
        "Inspect Automations status, history, and highlight cards awaiting approval (server-rpc capability only)."
      ],
      cannot: [
        "Zero approvals and zero actions—viewing or clicking a card or station never dispatches or mutates state.",
        "Shows short report excerpts and agent-written step titles, but omits raw briefs, full reports, sources, task records, session bindings, and secrets by privacy contract."
      ],
      ref: "docs/rail.md",
      docUrl: DOC_BASE + "rail.md",
      avatarSvg: `<svg width="46" height="46" viewBox="0 0 58 58" fill="none">
        <rect x="8" y="12" width="12" height="34" rx="3.5" fill="#FDF3DC" stroke="#241C18" stroke-width="1.8"/>
        <rect x="23" y="12" width="12" height="34" rx="3.5" fill="#FFFDF9" stroke="#241C18" stroke-width="1.8"/>
        <rect x="38" y="12" width="12" height="34" rx="3.5" fill="#E3F2EA" stroke="#241C18" stroke-width="1.8"/>
        <rect x="10.5" y="17" width="7" height="8" rx="1.5" fill="#E2A43B"/>
        <rect x="25.5" y="17" width="7" height="10" rx="1.5" fill="#45698C"/>
        <rect x="40.5" y="17" width="7" height="8" rx="1.5" fill="#3A7D5C"/>
      </svg>`
    },
    stations: {
      badge: "Project Leads · Separate Setup",
      title: "Stations · Chefs de Partie",
      summary:
        "Each registered repository or monorepo project runs its own independent station with a bounded worktree slot limit, so one busy project never interrupts another. Station agents and permissions are set up separately at each target location.",
      can: [
        "Keep one persistent supervisor:<stationId> session (zero WIP slots) alongside per-order cook sessions.",
        "Consolidate station knowledge on pre-compaction hooks into one capped, secret-scrubbed record.",
        "Run cheapest-first autonomous follow-through (2 nudges → supervisor → up to 3 retries → park without interrupting you) and non-forcing cleanup."
      ],
      cannot: [
        "Not installed automatically by the Escoffier plugin—requires separate chef-de-partie setup and a reviewed permission model.",
        "Cannot claim another station’s ticket or exceed configured maxConcurrentWorktrees.",
        "Unregistered station IDs fail closed—never silently run in your current checkout."
      ],
      ref: "docs/install.md & docs/flow.md",
      docUrl: DOC_BASE + "install.md",
      avatarSvg: `<svg width="46" height="46" viewBox="0 0 58 58" fill="none">
        <circle cx="29" cy="36" r="12" fill="#F3CBB1" stroke="#241C18" stroke-width="2"/>
        <path d="M18 26C18 18 22 14 29 14C36 14 40 18 40 26H18Z" fill="#FFFDF9" stroke="#241C18" stroke-width="2"/>
        <circle cx="25" cy="35" r="1.7" fill="#241C18"/><circle cx="33" cy="35" r="1.7" fill="#241C18"/>
        <path d="M26 40C27.5 42 30.5 42 32 40" stroke="#241C18" stroke-width="1.7" stroke-linecap="round"/>
      </svg>`
    },
    cooks: {
      badge: "Isolated Child Sessions · Separate Setup",
      title: "Line Cooks",
      summary:
        "Ephemeral specialist subagents (explore, cook-coder, cook-reviewer, cook-fixer) that do the hands-on work inside an assigned git worktree once separately installed with a reviewed station permission model.",
      can: [
        "Explore codebases, implement changes, run internal reviews, and fix CI failures in their worktree.",
        "Report concise findings and verification results back to their Chef de Partie."
      ],
      cannot: [
        "Not installed automatically by the Escoffier plugin—cook definitions and permissions require separate setup at the target station.",
        "Never edit files in your primary repository checkout.",
        "Cannot interrupt you directly with questions or push directly to main/master."
      ],
      ref: "docs/install.md & docs/flow.md",
      docUrl: DOC_BASE + "install.md",
      avatarSvg: `<svg width="46" height="46" viewBox="0 0 58 58" fill="none">
        <rect x="8" y="10" width="42" height="38" rx="10" fill="#E3F2EA" stroke="#2B674B" stroke-width="2" stroke-dasharray="4 3"/>
        <path d="M29 18L19 35H39L29 18Z" fill="#3A7D5C"/>
        <path d="M29 35V42" stroke="#241C18" stroke-width="2.4" stroke-linecap="round"/>
      </svg>`
    }
  };

  const ORDER_STEPS = [
    {
      ticketId: "ORDER o1 / NODE n1 · station: demo",
      chipText: "Pending Proposal · 5m expiry",
      chipClass: "amber",
      heading: "1. You give a plain-English order; Head Chef saves a proposal",
      description:
        "Head Chef calls pass_plan to validate the station ID against your private policy and save a frozen proposal with a SHA-256 digest. Nothing starts, no slot is reserved, and no files are touched.",
      dialogue: [
        { speaker: "You (Executive Chef)", role: "you", text: "“Investigate the empty cart in the demo app. Report only.”" },
        {
          speaker: "Head Chef",
          role: "chef",
          text: "“One investigation at demo (direct:o1:n1). No edits or tracker changes. Proposal saved with digest—ready for your independent review.”"
        }
      ],
      code: `{
  "id": "o1",
  "nodes": [{
    "id": "n1",
    "station": "demo",
    "source": "direct:o1:n1",
    "after": [],
    "brief": "Investigate the empty cart in the demo app. Report only."
  }]
}`,
      rail: {
        orders: [{ id: "o1", node: "n1", stage: "awaiting-approval", station: "demo", approval: true }],
        cooking: [],
        served: [],
        timeline: [
          { label: "Proposal frozen with SHA-256 digest", state: "active" },
          { label: "Reserve Pass slot", state: "pending" },
          { label: "Station investigates in isolated tree", state: "pending" },
          { label: "Report verified & slot released", state: "pending" }
        ],
        note: "Not connected to a live server. In OpenCode (via server-rpc), The Rail shows card ID, column, stage, stations, timestamps, approval flags, progress steps, and short report excerpts—never raw briefs, ticket sources, session IDs, or secrets—with zero approve or dispatch buttons."
      }
    },
    {
      ticketId: "CONSENT GATE · proposal p-o1",
      chipText: "Waiting for your signature",
      chipClass: "amber",
      heading: "2. Optional consent gate verifies the exact frozen request",
      description:
        "The default installation skips this step and dispatches the valid proposal. This example shows an installation with a verifier, where a chat message saying “approved” is never enough. With an operator-installed verifier (such as the shipped Ed25519 offline signer), you choose Allow once, inspect the exported request, deposit the signature, and confirm the 12-hex (or 64-hex) digest.",
      dialogue: [
        {
          speaker: "Escoffier Host Guard",
          role: "chef",
          text: "“Permission request escoffier_consent opened for proposal digest a4f8c9210b3e…. Waiting for Allow once + matching digest + literal true from verifyConsent.”"
        },
        {
          speaker: "You (Offline Signer + Form)",
          role: "you",
          text: "Inspect full frozen proposal → sign once on separate signer → approve: true with digest prefix a4f8c9210b3e."
        }
      ],
      code: `// Operator-installed trusted wrapper (never a JSON flag)
const verifyConsent = createSignedConsentVerifier({
  publicKey: readFileSync("/opt/operator/approval.pub", "utf8"),
  directory: "/srv/operator/approvals"
})
export default createEscoffierPlugin({ profile: "home", verifyConsent })`,
      rail: {
        orders: [{ id: "o1", node: "n1", stage: "awaiting-approval", station: "demo", approval: true }],
        cooking: [],
        served: [],
        timeline: [
          { label: "Proposal frozen with SHA-256 digest", state: "done" },
          { label: "Independent verifyConsent check", state: "active" },
          { label: "Reserve Pass slot", state: "pending" },
          { label: "Report verified & slot released", state: "pending" }
        ],
        note: "Highlighting needsApproval on The Rail only tells you where attention is needed. To act on a proposal, switch to Head Chef; with a verifier installed, complete independent consent there."
      }
    },
    {
      ticketId: "THE PASS · slot 1/1 reserved",
      chipText: "Waiting → Reserved → Queued",
      chipClass: "slate",
      heading: "3. The Pass admits the order, reserves a slot, and queues handoff",
      description:
        "Once the proposal is consumed, The Pass transitions n1 from waiting to reserved on station demo, fires onWrite to wake the worker immediately (zero polling), and queues a single dispatch task. Reloading OpenCode will never submit a duplicate investigation.",
      dialogue: [
        {
          speaker: "The Pass (pass.sqlite)",
          role: "chef",
          text: "“Admitted o1/n1. Reserved slot 1 of 1 at demo. Queued dispatch:o1:n1 for the bound station session.”"
        },
        {
          speaker: "You (Checking progress)",
          role: "you",
          text: "“Show pass_status for o1.” (Status shows durable state and, once finished, the full report.)"
        }
      ],
      code: `Waiting  → Order exists; no slot promised yet.
Reserved → Station demo owns slot 1/1 and a dispatch exists.
Queued   → OpenCode accepted the prompt; no finding has arrived yet.`,
      rail: {
        orders: [{ id: "o1", node: "n1", stage: "waiting for a cook", station: "demo", approval: false }],
        cooking: [],
        served: [],
        timeline: [
          { label: "Proposal frozen & admitted", state: "done" },
          { label: "Pass slot 1/1 reserved", state: "done" },
          { label: "onWrite queued dispatch to demo", state: "active" },
          { label: "Report verified & slot released", state: "pending" }
        ],
        note: "Card o1 stays in Orders while its slot waits for a cook, and moves into Cooking when a cook picks it up. The Rail receives a changed push event on Pass writes alongside its configured fallback interval."
      }
    },
    {
      ticketId: "STATION demo · isolated execution",
      chipText: "Running · separate station setup",
      chipClass: "slate",
      heading: "4. Separately configured station lead & cooks investigate isolated",
      description:
        "The Escoffier plugin registers coordinators only—not chef-de-partie, line cooks, or their permission models. Once you separately set up the station lead, cooks, and a reviewed permission model at demo, the bound station dispatches cooks in an isolated git worktree. Because direct:o1:n1 is report-only, no branch or PR is opened—and cooks report to their station, never interrupting you directly.",
      dialogue: [
        {
          speaker: "Station demo (separately configured chef-de-partie)",
          role: "chef",
          text: "“Dispatched explore cook in isolated worktree. Found cart state reset when guest session cookie is absent. Reporting structured outcome via pass_report.”"
        },
        {
          speaker: "Setup & Safety Boundary",
          role: "you",
          text: "Station leads, line cooks, and permissions are never installed automatically by loading Escoffier. For code-delivery tickets, internal review PASS, green CI where the station requires it, external review, and sensitive-path merge gates all run before completion."
        }
      ],
      code: `{
  "taskId": "dispatch:o1:n1",
  "outcome": "done",
  "summary": "Investigation complete. No edits.",
  "ref": null
}`,
      rail: {
        orders: [],
        cooking: [{ id: "o1", node: "n1", stage: "running", station: "demo", approval: false }],
        served: [],
        timeline: [
          { label: "Proposal frozen & admitted", state: "done" },
          { label: "Pass slot 1/1 reserved", state: "done" },
          { label: "Explore cook inspecting demo", state: "active" },
          { label: "Report verified & slot released", state: "pending" }
        ],
        note: "Failures stay in Cooking while holding a slot or active siblings, then move to Orders. Parked tickets go to Served after the slot is free."
      }
    },
    {
      ticketId: "SERVED · o1 / n1 complete",
      chipText: "Done · Verified Completion",
      chipClass: "sage",
      heading: "5. Finding reported; card moves to Served on The Rail",
      description:
        "Every node in o1 is done with no hold, no pending approval, and no failure. The Rail moves o1 into Served—and even after servedRetentionHours hides older cards from the live board, full history remains durable in pass.sqlite (searchable with *).",
      dialogue: [
        {
          speaker: "Head Chef",
          role: "chef",
          text: "“o1/n1 is done at demo. No source edits or tracker mutations were made. Slot release follows verified worktree cleanup.”"
        },
        {
          speaker: "The Rail (/rail)",
          role: "you",
          text: "Card o1 appears in Served. Press Shift+H or search * anytime to browse full historical orders."
        }
      ],
      code: `Served column rule (docs/rail.md):
  • Every node is done
  • No active hold or pending approval
  • No failure or uncertainty
  • servedRetentionHours only hides from live view — never purges SQLite`,
      rail: {
        orders: [],
        cooking: [],
        served: [{ id: "o1", node: "n1", stage: "served", station: "demo", approval: false }],
        timeline: [
          { label: "Proposal frozen & admitted", state: "done" },
          { label: "Pass slot reserved & cleaned", state: "done" },
          { label: "Explore cook reported finding", state: "done" },
          { label: "Report delivered · slot released", state: "done" }
        ],
        note: "Served includes parked tickets. Only resolved tickets count as done. Run /rail in OpenCode Terminal or open Escoffier Rail in Desktop to inspect live cards or searchable history."
      }
    }
  ];

  // 1. Mobile Nav Drawer
  const menuToggle = document.getElementById("menu-toggle");
  const primaryNav = document.getElementById("primary-nav");
  if (menuToggle && primaryNav) {
    const closeMenu = () => {
      primaryNav.classList.remove("is-open");
      menuToggle.setAttribute("aria-expanded", "false");
    };
    menuToggle.addEventListener("click", () => {
      const open = primaryNav.classList.toggle("is-open");
      menuToggle.setAttribute("aria-expanded", String(open));
    });
    primaryNav.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", closeMenu);
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && primaryNav.classList.contains("is-open")) {
        closeMenu();
        menuToggle.focus();
      }
    });
  }

  // 2. Interactive Brigade Workflow Diagram
  const wfNodes = Array.from(document.querySelectorAll(".wf-node"));
  const wfEdges = Array.from(document.querySelectorAll(".wf-edge"));
  const rolePills = Array.from(document.querySelectorAll(".role-pill"));

  const inspectorAvatar = document.getElementById("inspector-avatar");
  const inspectorBadge = document.getElementById("inspector-badge");
  const inspectorTitle = document.getElementById("inspector-title");
  const inspectorSummary = document.getElementById("inspector-summary");
  const inspectorCan = document.getElementById("inspector-can");
  const inspectorCannot = document.getElementById("inspector-cannot");
  const inspectorRef = document.getElementById("inspector-ref");
  const inspectorDocLink = document.getElementById("inspector-doc-link");

  function renderList(el, items) {
    if (!el) return;
    el.innerHTML = "";
    items.forEach((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      el.appendChild(li);
    });
  }

  function selectRole(roleKey) {
    const data = ROLES[roleKey];
    if (!data) return;

    const connectedRoles = new Set([roleKey]);
    wfEdges.forEach((edge) => {
      const pair = (edge.getAttribute("data-nodes") || "").split(/\s+/);
      const isConnected = pair.includes(roleKey);
      edge.classList.toggle("is-highlighted", isConnected);
      edge.classList.toggle("is-dimmed", !isConnected);
      if (isConnected) {
        pair.forEach((r) => connectedRoles.add(r));
      }
    });

    wfNodes.forEach((node) => {
      const key = node.getAttribute("data-role");
      const active = key === roleKey;
      node.classList.toggle("is-active", active);
      node.classList.toggle("is-dimmed", !connectedRoles.has(key));
      node.setAttribute("aria-pressed", String(active));
    });

    rolePills.forEach((pill) => {
      pill.setAttribute("aria-pressed", String(pill.getAttribute("data-role") === roleKey));
    });

    if (inspectorAvatar) inspectorAvatar.innerHTML = data.avatarSvg;
    if (inspectorBadge) inspectorBadge.textContent = data.badge;
    if (inspectorTitle) inspectorTitle.textContent = data.title;
    if (inspectorSummary) inspectorSummary.textContent = data.summary;
    renderList(inspectorCan, data.can);
    renderList(inspectorCannot, data.cannot);
    if (inspectorRef) {
      inspectorRef.innerHTML = `Ref: <code>${data.ref}</code>`;
    }
    if (inspectorDocLink) {
      inspectorDocLink.setAttribute("href", data.docUrl);
    }
  }

  wfNodes.forEach((node) => {
    const key = node.getAttribute("data-role");
    node.addEventListener("click", () => selectRole(key));
    node.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectRole(key);
      }
    });
  });

  rolePills.forEach((pill) => {
    pill.addEventListener("click", () => selectRole(pill.getAttribute("data-role")));
  });

  selectRole("executive");

  // 3. Concrete Order Walkthrough Stepper + Live Rail Preview
  const stepTabs = Array.from(document.querySelectorAll(".step-tab"));
  const stepPanel = document.getElementById("order-stage-panel");
  const stepTicketId = document.getElementById("step-ticket-id");
  const stepStatusChip = document.getElementById("step-status-chip");
  const stepHeading = document.getElementById("step-heading");
  const stepDescription = document.getElementById("step-description");
  const stepDialogue = document.getElementById("step-dialogue");
  const stepCode = document.getElementById("step-code");
  const stepCounter = document.getElementById("step-counter");
  const stepPrev = document.getElementById("step-prev");
  const stepNext = document.getElementById("step-next");

  const railTriageList = document.getElementById("rail-triage-list");
  const railInspId = document.getElementById("rail-insp-id");
  const railInspSub = document.getElementById("rail-insp-sub");
  const railInspStage = document.getElementById("rail-insp-stage");
  const railTimeline = document.getElementById("rail-timeline");
  const railNote = document.getElementById("rail-note");

  let currentStep = 0;

  function renderRailMasterDetail(rail) {
    const groups = [
      { key: "orders", title: "Orders", cards: rail.orders },
      { key: "cooking", title: "Cooking", cards: rail.cooking },
      { key: "served", title: "Served", cards: rail.served }
    ];
    let selected = rail.orders[0] || rail.cooking[0] || rail.served[0];
    let selectedGroup = rail.orders[0] ? "orders" : rail.cooking[0] ? "cooking" : "served";

    if (railTriageList) {
      railTriageList.innerHTML = "";
      groups.forEach((group) => {
        const wrap = document.createElement("div");
        wrap.className = "rail-triage-group";

        const head = document.createElement("div");
        head.className = "rail-triage-head";
        const titleSpan = document.createElement("span");
        titleSpan.textContent = group.title;
        const countSpan = document.createElement("span");
        countSpan.textContent = String(group.cards.length);
        head.append(titleSpan, countSpan);
        wrap.appendChild(head);

        if (group.cards.length === 0) {
          const empty = document.createElement("div");
          empty.className = "rail-triage-empty";
          empty.textContent = "—";
          wrap.appendChild(empty);
        } else {
          group.cards.forEach((card) => {
            const row = document.createElement("div");
            row.className = "rail-triage-row is-selected" + (card.approval ? " needs-approval" : "");
            const left = document.createElement("strong");
            left.textContent = `${card.id} · ${card.station}`;
            const right = document.createElement("span");
            right.textContent = card.approval ? "approval" : card.stage;
            row.append(left, right);
            wrap.appendChild(row);
          });
        }
        railTriageList.appendChild(wrap);
      });
    }

    if (selected) {
      if (railInspId) railInspId.textContent = `${selected.id} · ${selected.station}`;
      if (railInspSub) railInspSub.textContent = `node ${selected.node} · mode: report`;
      if (railInspStage) {
        railInspStage.textContent = selected.stage;
        railInspStage.className = `rail-stage-pill ${selectedGroup}`;
      }
    }

    if (railTimeline) {
      railTimeline.innerHTML = "";
      (rail.timeline || []).forEach((item) => {
        const li = document.createElement("li");
        li.className = `rail-step ${item.state}`;
        const mark = document.createElement("span");
        mark.className = "rail-step-mark";
        mark.textContent = item.state === "done" ? "✓" : item.state === "active" ? "●" : "○";
        const text = document.createElement("span");
        text.textContent = item.label;
        li.append(mark, text);
        railTimeline.appendChild(li);
      });
    }
  }

  function renderOrderStep(index) {
    const safeIndex = Math.max(0, Math.min(ORDER_STEPS.length - 1, index));
    currentStep = safeIndex;
    const step = ORDER_STEPS[safeIndex];

    stepTabs.forEach((tab, idx) => {
      const selected = idx === safeIndex;
      tab.setAttribute("aria-selected", String(selected));
      tab.setAttribute("tabindex", selected ? "0" : "-1");
    });

    if (stepPanel) {
      stepPanel.setAttribute("aria-labelledby", `tab-step-${safeIndex}`);
    }
    if (stepTicketId) stepTicketId.textContent = step.ticketId;
    if (stepStatusChip) {
      stepStatusChip.textContent = step.chipText;
      stepStatusChip.className = `status-chip ${step.chipClass}`;
    }
    if (stepHeading) stepHeading.textContent = step.heading;
    if (stepDescription) stepDescription.textContent = step.description;

    if (stepDialogue) {
      stepDialogue.innerHTML = "";
      step.dialogue.forEach((line) => {
        const bubble = document.createElement("div");
        bubble.className = `chat-bubble ${line.role}`;
        const speaker = document.createElement("span");
        speaker.className = "chat-speaker";
        speaker.textContent = line.speaker;
        const body = document.createTextNode(line.text);
        bubble.append(speaker, body);
        stepDialogue.appendChild(bubble);
      });
    }

    if (stepCode) stepCode.textContent = step.code;
    if (stepCounter) stepCounter.textContent = `Step ${safeIndex + 1} of ${ORDER_STEPS.length}`;
    if (stepPrev) stepPrev.disabled = safeIndex === 0;
    if (stepNext) {
      stepNext.disabled = safeIndex === ORDER_STEPS.length - 1;
      stepNext.textContent = safeIndex === ORDER_STEPS.length - 1 ? "Order Served ✓" : "Next Step →";
    }

    renderRailMasterDetail(step.rail);
    if (railNote) {
      railNote.innerHTML = `<strong>Simulated Rail preview:</strong> ${step.rail.note}`;
    }
  }

  stepTabs.forEach((tab, idx) => {
    tab.addEventListener("click", () => renderOrderStep(idx));
    tab.addEventListener("keydown", (event) => {
      if (event.key === "ArrowRight") {
        event.preventDefault();
        const next = (idx + 1) % stepTabs.length;
        renderOrderStep(next);
        stepTabs[next].focus();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        const prev = (idx - 1 + stepTabs.length) % stepTabs.length;
        renderOrderStep(prev);
        stepTabs[prev].focus();
      }
    });
  });

  if (stepPrev) stepPrev.addEventListener("click", () => renderOrderStep(currentStep - 1));
  if (stepNext) stepNext.addEventListener("click", () => renderOrderStep(currentStep + 1));

  renderOrderStep(0);

  // 4. Onboarding Tabs & Copy-to-Clipboard
  const onboardTabs = Array.from(document.querySelectorAll(".onboard-tab"));
  const onboardPanels = Array.from(document.querySelectorAll(".onboard-panel"));

  function selectOnboardTab(targetKey) {
    onboardTabs.forEach((tab) => {
      const selected = tab.getAttribute("data-onboard") === targetKey;
      tab.setAttribute("aria-selected", String(selected));
    });
    onboardPanels.forEach((panel) => {
      const match = panel.id === `onboard-panel-${targetKey}`;
      panel.hidden = !match;
    });
  }

  onboardTabs.forEach((tab, idx) => {
    tab.addEventListener("click", () => selectOnboardTab(tab.getAttribute("data-onboard")));
    tab.addEventListener("keydown", (event) => {
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        const dir = event.key === "ArrowRight" ? 1 : -1;
        const nextIdx = (idx + dir + onboardTabs.length) % onboardTabs.length;
        const nextTab = onboardTabs[nextIdx];
        selectOnboardTab(nextTab.getAttribute("data-onboard"));
        nextTab.focus();
      }
    });
  });

  const copyStatus = document.getElementById("copy-status");
  document.querySelectorAll(".copy-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const targetId = btn.getAttribute("data-copy");
      const codeEl = targetId ? document.getElementById(targetId) : null;
      if (!codeEl) return;
      const text = codeEl.textContent || "";

      let copied = false;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch {
          copied = false;
        }
      }

      if (!copied) {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        try {
          copied = document.execCommand("copy");
        } catch {
          copied = false;
        }
        document.body.removeChild(area);
      }

      const prevLabel = btn.textContent;
      btn.textContent = copied ? "Copied ✓" : "Select to copy";
      if (copyStatus) {
        copyStatus.textContent = copied ? "Command copied to clipboard." : "Could not copy automatically.";
      }
      window.setTimeout(() => {
        btn.textContent = prevLabel;
      }, 1800);
    });
  });
})();
