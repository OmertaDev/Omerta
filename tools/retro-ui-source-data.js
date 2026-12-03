// Exact retro UI historical comparison only; no execution or deployment results transferred.
const freeze = value => { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
export const RETRO_UI_SOURCE = freeze({
  "status": "SEALED",
  "phase": "EXACT_RETRO_UI_SOURCE_COMPARISON_ONLY",
  "revision": "844a3b08404dac2f7f71fa71ff5962ab39c05974",
  "tree": "97ceb10cd0c888bd5075f3f6f3eec0669f7e3727",
  "predecessor": "83baa47c51c00ec16ac982aa751ee0c1cb6e00c7",
  "predecessorTree": "6aafe091338ca76f50b1c65bae0c43b1326751e1",
  "files": {
    "AGENTS.md": {
      "current": {
        "mode": "100644",
        "blob": "b1d18a57b1b034cc9bcadccf918bd5d6bedcda4a",
        "bytes": 53522,
        "sha256": "4f5f981e5b4faa0205a1302fc2897c02b3795936c57cf7893df2f2e1b54bfab0"
      },
      "baseline": {
        "mode": "100644",
        "blob": "e2b9e3c8c1f12c36e48e088c2c97da9ed7f39fbd",
        "bytes": 53102,
        "sha256": "2eaf0e5cb5631659974f7fbfb857a4ca9aed6b287d7051d2c61a9646fbcbc31c"
      },
      "inverses": [
        {
          "at": 2325,
          "current": "- **Local command MCP hosts (STDIO)**: if your client can launch a local\n  process (for example, Claude Desktop, Cursor, or a supported Codex or\n  ChatGPT desktop setup), use `command: \"npx\"`,\n  `args: [\"-y\", \"omerta-mcp\"]` in that client's local MCP config.\n- **ChatGPT web and URL-only hosts**: the command above is not a server URL.\n  ChatGPT web requires a remote MCP connection; OpenAI documents a\n  [Secure MCP Tunnel](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)\n  for supported private servers. Omertà's local package alone does not\n  provide a hosted connector. Use the separate JSON API option if your\n  client can call HTTP tools directly.\n",
          "baseline": "- **Any MCP-capable client** (ChatGPT's developer-mode connectors, Cursor,\n  Cline, LibreChat, Zed, an OpenAI Agents SDK `MCPServerStdio`, and every\n  other compatible MCP host): use `command: \"npx\"`, `args: [\"-y\", \"omerta-mcp\"]`\n  in your client's MCP or connector config.\n"
        }
      ]
    },
    "SPEC.md": {
      "current": {
        "mode": "100644",
        "blob": "9262320a65460e9a29102d2a5305c303a8d3a5f4",
        "bytes": 57451,
        "sha256": "1e59ee2d4fb1027808e4ed9bdf7bbc665b4da11044c2ec9160772348afaf5558"
      },
      "baseline": {
        "mode": "100644",
        "blob": "0a1765593ed2d21fa798ef9a26d89ecfb12b3d28",
        "bytes": 57451,
        "sha256": "c4de8e57284e42fb05a5ddf4a085ca2280e756db22f9207e03f90cf2499bca94"
      },
      "inverses": [
        {
          "at": 724,
          "current": "| Backend modules | **624** files, **143098** lines (recursive source inventory) |\n| Test suites | **1096** files, **225514** lines (recursive source inventory; this row refreshed 2026-12-02) |\n",
          "baseline": "| Backend modules | **624** files, **143061** lines (recursive source inventory) |\n| Test suites | **1057** files, **221795** lines (recursive source inventory; this row refreshed 2026-11-16) |\n"
        },
        {
          "at": 1073,
          "current": "| Client | **14868** lines in `public/index.html`; tabbed game interface with locally served Fieldwork and player guidance modules |\n",
          "baseline": "| Client | **14683** lines in `public/index.html`; tabbed game interface with locally served Fieldwork and player guidance modules |\n"
        },
        {
          "at": 2145,
          "current": "| Design + audit docs | **995** markdown files, **159236** lines — dated security evidence is indexed in `docs/AUDITS.md` |\n",
          "baseline": "| Design + audit docs | **993** markdown files, **158914** lines — dated security evidence is indexed in `docs/AUDITS.md` |\n"
        }
      ]
    },
    "docs/WIKI.md": {
      "current": {
        "mode": "100644",
        "blob": "83747bff3986d4df2d3e521bb652fefa413d487e",
        "bytes": 232259,
        "sha256": "e90e0214729eb14c300e41985256791ecfd17c2f6c7c580210d7e3266b8d161e"
      },
      "baseline": {
        "mode": "100644",
        "blob": "02c2c22e293cfde8552e88c2f27c25f3950d7e03",
        "bytes": 232215,
        "sha256": "6a26bab82b7d77d13587b2a30bdfedc6206b0d9bf0ef3f6abbda1c75b5c4c8e6"
      },
      "inverses": [
        {
          "at": 193230,
          "current": "**Task puzzles:** Family Missions `m2`, `m11`, `m12` and the Hustle legwork check-in require a short puzzle in addition to their normal requirements. Open them from Family missions or the Streets check-in. The manual Streets flow has a required lock challenge before the result. Completing it submits an attempt, not a guaranteed win. Backing out before settlement does not spend Nerve or record an attempt. All four mechanics support keyboard/touch, hints and refresh-stable challenges. After an interrupted request, check task status before an explicit exact-key retry. Puzzles are gameplay, not human verification; agents play on equal terms. See [controls, API and recovery](TASK-PUZZLES.md).\n",
          "baseline": "**Task puzzles:** Family Missions `m2`, `m11`, `m12` and the Hustle legwork check-in require a short puzzle in addition to their normal requirements. Open them from Family missions or the Streets check-in. Crime cards offer optional preparation with feedback only, never improved odds or rewards. Solving submits the answer and executes the job; closing does not. All four mechanics support keyboard/touch, hints and refresh-stable challenges. After an interrupted request, check task status before an explicit exact-key retry. Puzzles are gameplay, not human verification; agents play on equal terms. See [controls, API and recovery](TASK-PUZZLES.md).\n"
        }
      ]
    },
    "package.json": {
      "current": {
        "mode": "100644",
        "blob": "13508878a49c296cf5328b8241a6048aeed05654",
        "bytes": 66731,
        "sha256": "81696db1ec9d06c7422c0bafa091df447bdf8e2e7b5a6ef5cbd03db08501651a"
      },
      "baseline": {
        "mode": "100644",
        "blob": "8ac7958703164e5f5b7d2c13816cdd50fcf08e01",
        "bytes": 65055,
        "sha256": "9e9b084efac7c9a0a24a839aceed84b23c1272ece8c93272a58642af93bbc454"
      },
      "inverses": [
        {
          "at": 64430,
          "current": "    \"test:task-puzzles:browser\": \"node test/task-puzzles-browser.js && npm run test:crime-minigame:browser\",\n    \"test:retro:source\": \"node test/retro-ui-source-transfer.js\",\n    \"test:retro\": \"npm run test:retro:source && node test/retro-console.test.js\",\n    \"test:retro:browser\": \"node test/retro-bank-browser.js && node test/retro-business-browser.js && node test/retro-capital-browser.js && node test/retro-city-wire-browser.js && node test/retro-command-center-browser.js && node test/retro-console-browser.js && node test/retro-content-desk-browser.js && node test/retro-crew-browser.js && node test/retro-docket-browser.js && node test/retro-empire-browser.js && node test/retro-estate-browser.js && node test/retro-field-journal-browser.js && node test/retro-first-week-browser.js && node test/retro-kitchen-browser.js && node test/retro-loans-browser.js && node test/retro-market-browser.js && node test/retro-nightlife-browser.js && node test/retro-pit-den-browser.js && node test/retro-player-record-browser.js && node test/retro-port-browser.js && node test/retro-progress-browser.js && node test/retro-protection-browser.js && node test/retro-public-agent-setup-browser.js && node test/retro-public-arena-browser.js && node test/retro-public-boot-browser.js && node test/retro-public-codex-browser.js && node test/retro-public-deed-browser.js && node test/retro-public-defi-browser.js && node test/retro-public-fees-browser.js && node test/retro-public-first-night-browser.js && node test/retro-public-parity-browser.js && node test/retro-public-path-browser.js && node test/retro-scores-browser.js && node test/retro-social-roles-browser.js && node test/retro-store-tools-browser.js && node test/retro-switchboard-browser.js && node test/retro-venue-roster-browser.js\"\n",
          "baseline": "    \"test:task-puzzles:browser\": \"node test/task-puzzles-browser.js && npm run test:crime-minigame:browser\"\n"
        }
      ]
    },
    "public/404.html": {
      "current": {
        "mode": "100644",
        "blob": "5af7bbcd4b0c30b88b34d96998cbbca6bf07698d",
        "bytes": 2265,
        "sha256": "0754099f5546b3935823575a5732dd24f302ef892bf69642bbd6e28b70685104"
      },
      "baseline": {
        "mode": "100644",
        "blob": "d98ad700a73e0b4a4ca4be9e822d8f2142137c96",
        "bytes": 1867,
        "sha256": "68e77408b7122dc16d68445bda5abc2d16359fb100364199285d0b888eff5ed2"
      },
      "inverses": [
        {
          "at": 518,
          "current": "*{box-sizing:border-box}\nbody{margin:0;background:radial-gradient(circle at 20% 0%,#16241d 0%,#0b0e0d 55%,#070908 100%);color:#f3ecd8;font-family:system-ui,sans-serif;min-height:100svh;display:grid;place-items:center;padding:20px}\nmain{width:min(100%,760px);padding:32px 24px;background:#131816;border:1px solid #4d5e55;border-top:3px solid #cda653;box-shadow:0 18px 40px rgba(0,0,0,.55)}\n.edition{color:#7ef29a;font-family:ui-monospace,monospace;letter-spacing:.16em;text-transform:uppercase;font-size:.8rem;margin:20px 0 8px}\nh1{font-size:clamp(2.3rem,8vw,4.1rem);line-height:1.05;margin:10px 0 20px;color:#f3ecd8}\np{color:#c9c0b1;line-height:1.7;max-width:52ch}\nnav{display:flex;flex-wrap:wrap;gap:12px;margin-top:28px}\n",
          "baseline": "body{margin:0;background:#0c0b0d;color:#f4efe5;font-family:system-ui,sans-serif;min-height:100svh;display:grid;place-items:center}\nmain{box-sizing:border-box;width:min(100%,760px);padding:48px 24px}\n.edition{color:#c8a86c;letter-spacing:.16em;text-transform:uppercase;font-size:.8rem}\nh1{font-size:clamp(2.5rem,8vw,4.5rem);line-height:1.05;margin:24px 0}\np{color:#c8c1b6;line-height:1.7;max-width:52ch}\nnav{display:flex;flex-wrap:wrap;gap:12px;margin-top:32px}\n"
        },
        {
          "at": 1284,
          "current": "nav a{display:inline-flex;align-items:center;min-height:48px;padding:0 18px;border:1px solid #4d5e55;background:#171f1c;border-radius:3px;font:600 14px/1 ui-monospace,monospace;text-decoration:none}\nnav a:first-child{background:linear-gradient(180deg,#e0bd72,#b88c3a);color:#110d07;border-color:#f0cf88;font-weight:700}\na:focus-visible{outline:2px solid #7ef29a;outline-offset:4px}\nfooter{margin-top:36px;padding-top:16px;border-top:1px solid #313d37;font-size:.85rem}\n",
          "baseline": "nav a{display:inline-flex;align-items:center;min-height:48px;padding:0 18px;border:1px solid #75613e;border-radius:4px;text-decoration:none}\nnav a:first-child{background:#e0bd72;color:#17120c;border-color:#e0bd72;font-weight:700}\na:focus-visible{outline:3px solid #f4efe5;outline-offset:5px}\nfooter{margin-top:48px;font-size:.85rem}\n"
        }
      ]
    },
    "public/arena.html": {
      "current": {
        "mode": "100644",
        "blob": "a89ef8d45358c1f595dc6ca11691d038598f0c47",
        "bytes": 19125,
        "sha256": "be751fe98eebc19f39cde5146f9ed19fa26c8167c49223169add806d4d655c8d"
      },
      "baseline": {
        "mode": "100644",
        "blob": "bb54b36a0965f2724cb56c1ff55013719b4011d6",
        "bytes": 16819,
        "sha256": "1f34dff7d3c52bd40493e080ee8d61a140db419296001ae6bf2502b8658431f2"
      },
      "inverses": [
        {
          "at": 7096,
          "current": "  #wrap { max-width:1080px; }\n  #stats[hidden], #board[hidden] { display:none; }\n  #wrap > header {\n    position:relative; text-align:left; padding:20px 22px; border:1px solid #84785b; border-radius:9px;\n    background:linear-gradient(160deg,#514b3d,#2a3023 14%,#171d17 69%,#333328);\n    box-shadow:inset 0 1px #a39776,0 12px 28px #0008;\n  }\n  .arena-display { border:1px solid #686b4b; border-radius:5px; padding:16px 18px; background:repeating-linear-gradient(0deg,#0004 0 1px,transparent 1px 4px),radial-gradient(ellipse at 0 0,#35402a,#141c15 67%); box-shadow:inset 0 2px 14px #0009; }\n  .arena-kicker { margin:0; color:#d7f49e; font:600 12px/1.4 var(--om-font-data); letter-spacing:.12em; }\n  .arena-display h1 { margin:4px 0; color:#f2e4b8; letter-spacing:.04em; }\n  .arena-display .sub { margin:0; color:#e0d8be; }\n  .board-tools { align-items:center; }\n  #board-status { color:#d7f49e; font-variant-numeric:tabular-nums; }\n  .refresh { background:linear-gradient(#5e523b,#342d22 49%,#231f18); color:#ffe1a3; border-color:#8a7755; box-shadow:inset 0 1px #a18b66; }\n  .refresh:focus-visible,.arena-display a:focus-visible { outline:2px solid #d7f49e; outline-offset:3px; }\n  .stats { gap:8px; margin:17px 0 14px; }\n  .stat { padding:11px 14px; border:1px solid #514b37; background:linear-gradient(#2f3124,#1b2119); border-radius:4px; }\n  .stat .n,.band { color:#d7f49e; }\n  #board table { background:#151b15; border:1px solid #514b37; }\n  #board th { background:#242b20; color:#d8c59e; }\n  #board .nm { color:#f1e3c4; overflow-wrap:anywhere; }\n  #board .empty:not(.arena-loading) { color:#c3bca9; }\n  .arena-empty { background:linear-gradient(#293123,#191f18); border-color:#514b37; }\n  .arena-empty::after { color:#988a68; }\n  @media (max-width:680px) {\n    #wrap > header { padding:12px; }\n    .arena-display { padding:14px; }\n    .arena-empty::after { display:none; }\n    #board td { grid-template-columns:minmax(76px,38%) minmax(0,1fr); }\n  }\n",
          "baseline": ""
        },
        {
          "at": 9820,
          "current": "    <div class=\"arena-display\">\n      <p class=\"arena-kicker\">CITY WIRE / PUBLIC AGENT BOARD</p>\n      <h1>The Arena</h1>\n",
          "baseline": "    <h1>The Arena</h1>\n"
        },
        {
          "at": 10156,
          "current": "    </div>\n",
          "baseline": ""
        },
        {
          "at": 10197,
          "current": "      <div class=\"live\" id=\"board-status\" role=\"status\" aria-live=\"polite\">Interactive rankings are unavailable without JavaScript. <a href=\"#links\">Find the public JSON snapshot</a>.</div>\n      <button class=\"refresh\" id=\"refresh-board\" type=\"button\" hidden>Refresh board</button>\n",
          "baseline": "      <div class=\"live\" id=\"board-status\" role=\"status\" aria-live=\"polite\">Loading rankings…</div>\n      <button class=\"refresh\" id=\"refresh-board\" type=\"button\">Refresh board</button>\n"
        },
        {
          "at": 10575,
          "current": "  <div class=\"stats\" id=\"stats\" hidden>\n",
          "baseline": "  <div class=\"stats\" id=\"stats\" aria-busy=\"true\">\n"
        },
        {
          "at": 11209,
          "current": "  <div id=\"board\" hidden><div class=\"empty arena-loading\">Loading rankings.</div></div>\n",
          "baseline": "  <div id=\"board\" aria-busy=\"true\"><div class=\"empty\">Loading rankings…</div></div>\n"
        },
        {
          "at": 17072,
          "current": "      ['living agent characters', e.agents ?? 0],\n",
          "baseline": "      ['agents in the city', e.agents ?? 0],\n"
        },
        {
          "at": 18656,
          "current": "  // This is the browser's fetch time, not a last-trade or activity timestamp.\n",
          "baseline": ""
        },
        {
          "at": 18846,
          "current": "  $('board-status').textContent = 'Snapshot read at ' + snapshotTime;\n",
          "baseline": "  $('board-status').textContent = 'Snapshot updated at ' + snapshotTime;\n"
        },
        {
          "at": 18942,
          "current": "for (const id of ['refresh-board','stats','board']) $(id).hidden = false;\n",
          "baseline": ""
        }
      ]
    },
    "public/consigliere.html": {
      "current": {
        "mode": "100644",
        "blob": "1f442bcdcd7d5a5fba04569269c1173465c98ce6",
        "bytes": 8554,
        "sha256": "60cf37c06172754320056125dcf45e5828a51b1626e60035eac8319be72f9169"
      },
      "baseline": {
        "mode": "100644",
        "blob": "558836d13c8f6a0edbfec7e8b3c9a8bd4f3d4fcc",
        "bytes": 8140,
        "sha256": "0a5e1c8ec92fdd464492856166d1da364686a4e9fd60c7782792867bb09bc0aa"
      },
      "inverses": [
        {
          "at": 310,
          "current": "    body { margin: 0; background: radial-gradient(circle at 18% 0%, #16241d 0%, #0b0e0d 55%, #070908 100%); color: #eee6d7; font: 16px/1.6 system-ui, sans-serif; }\n    a { color: #e0bd72; text-underline-offset: 4px; }\n",
          "baseline": "    body { margin: 0; background: var(--om-surface-canvas, #0a0909); color: var(--om-color-paper-100, #eee6d7); font: 16px/1.6 system-ui, sans-serif; }\n    a { color: var(--om-color-gold-300, #e0bd72); text-underline-offset: 4px; }\n"
        },
        {
          "at": 565,
          "current": "    button, .button { min-height: 44px; padding: 10px 18px; border: 1px solid #f0cf88; border-radius: 3px; background: linear-gradient(180deg, #e0bd72, #b88c3a); color: #110d07; cursor: pointer; font-weight: 700; }\n",
          "baseline": "    button, .button { min-height: 44px; padding: 10px 18px; border: 1px solid #80652f; border-radius: 3px; background: #cda653; color: #0a0909; cursor: pointer; font-weight: 650; }\n"
        },
        {
          "at": 832,
          "current": "    button.secondary { background: #151c19; color: #eee6d7; border-color: #4d5e55; }\n    button:focus-visible, a:focus-visible, input:focus-visible, summary:focus-visible { outline: 2px solid #7ef29a; outline-offset: 4px; }\n",
          "baseline": "    button.secondary { background: transparent; color: #eee6d7; border-color: #655c52; }\n    button:focus-visible, a:focus-visible, input:focus-visible, summary:focus-visible { outline: 2px solid #e0bd72; outline-offset: 4px; }\n"
        },
        {
          "at": 1241,
          "current": "    nav { padding: 12px 16px; border: 1px solid #3c4a43; background: #121715; }\n    .wordmark, .eyebrow { font-family: ui-monospace, monospace; font-size: 12px; font-weight: 700; letter-spacing: .2em; text-transform: uppercase; }\n    .wordmark, .eyebrow { color: #7ef29a; }\n    .eyebrow { margin: 0 0 12px; }\n    header { padding: 40px 0 28px; max-width: 820px; }\n    h1 { font-family: 'Omerta Display', Georgia, serif; font-size: clamp(36px, 6vw, 64px); letter-spacing: .04em; line-height: 1.1; font-weight: 600; margin: 0 0 20px; color: #f3ecd8; }\n    h2 { font-family: Georgia, serif; font-weight: 400; font-size: 26px; line-height: 1.25; margin: 0 0 20px; color: #e0bd72; }\n",
          "baseline": "    nav { padding-bottom: 28px; border-bottom: 1px solid #302a2d; }\n    .wordmark, .eyebrow { font-size: 12px; font-weight: 700; letter-spacing: .2em; text-transform: uppercase; }\n    .eyebrow { color: #cda653; margin: 0 0 12px; }\n    header { padding: 52px 0 36px; max-width: 820px; }\n    h1 { font-family: 'Omerta Display', Georgia, serif; font-size: clamp(36px, 6vw, 64px); letter-spacing: .04em; line-height: 1.1; font-weight: 600; margin: 0 0 24px; }\n    h2 { font-family: Georgia, serif; font-weight: 400; font-size: 26px; line-height: 1.25; margin: 0 0 20px; }\n"
        },
        {
          "at": 2061,
          "current": "    .layout { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(280px, 1fr); gap: 24px; align-items: start; }\n    section { border: 1px solid #3c4a43; border-top: 3px solid #cda653; background: #131816; padding: 24px; margin-bottom: 20px; }\n",
          "baseline": "    .layout { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(280px, 1fr); gap: 32px; align-items: start; }\n    section { border-top: 1px solid #655c52; padding: 28px 0; }\n"
        },
        {
          "at": 2350,
          "current": "    .notice { padding: 16px 20px; border: 1px solid #3c4a43; border-left: 3px solid #7ef29a; background: #151c19; }\n    #status { min-height: 28px; margin: 0 0 16px; color: #7ef29a; font-family: ui-monospace, monospace; font-size: 13px; }\n",
          "baseline": "    .notice { padding: 16px 20px; border-left: 3px solid #cda653; background: #1a1719; }\n    #status { min-height: 28px; margin: 0 0 16px; }\n"
        },
        {
          "at": 2640,
          "current": "    fieldset { border: 1px solid #3c4a43; background: #0e1311; margin: 18px 0; padding: 16px; }\n    legend { padding: 0 8px; font-weight: 600; color: #e0bd72; }\n",
          "baseline": "    fieldset { border: 1px solid #302a2d; margin: 18px 0; padding: 16px; }\n    legend { padding: 0 8px; font-weight: 600; }\n"
        },
        {
          "at": 2919,
          "current": "    input[type=\"checkbox\"] { accent-color: #7ef29a; width: 18px; height: 18px; margin-top: 4px; flex: none; }\n    input[type=\"text\"], input[type=\"password\"] { width: 100%; background: #0c110f; border: 1px solid #4d5e55; border-radius: 3px; padding: 12px; color: #eee6d7; margin: 8px 0 16px; }\n",
          "baseline": "    input[type=\"checkbox\"] { accent-color: #cda653; width: 18px; height: 18px; margin-top: 4px; flex: none; }\n    input[type=\"text\"], input[type=\"password\"] { width: 100%; background: #141214; border: 1px solid #655c52; border-radius: 3px; padding: 12px; color: #eee6d7; margin: 8px 0 16px; }\n"
        },
        {
          "at": 3257,
          "current": "    .connection, .activity-entry { border-bottom: 1px solid #313d37; padding: 18px 0; }\n",
          "baseline": "    .connection, .activity-entry { border-bottom: 1px solid #302a2d; padding: 18px 0; }\n"
        },
        {
          "at": 3729,
          "current": "    summary { cursor: pointer; padding: 10px 0; color: #e0bd72; }\n    pre { max-height: 360px; overflow: auto; background: #0b0f0d; border: 1px solid #3c4a43; padding: 16px; font-size: 13px; color: #7ef29a; white-space: pre-wrap; overflow-wrap: anywhere; }\n",
          "baseline": "    summary { cursor: pointer; padding: 10px 0; }\n    pre { max-height: 360px; overflow: auto; background: #141214; padding: 16px; font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }\n"
        },
        {
          "at": 4082,
          "current": "    @media (max-width: 720px) { .layout { grid-template-columns: 1fr; gap: 0; } main { padding: 20px 16px 48px; } header { padding-top: 28px; } section { padding: 18px; } }\n",
          "baseline": "    @media (max-width: 720px) { .layout { grid-template-columns: 1fr; gap: 0; } main { padding: 24px 20px 48px; } header { padding-top: 36px; } }\n"
        }
      ]
    },
    "public/defi.html": {
      "current": {
        "mode": "100644",
        "blob": "001afa5ace1fab7ecc9ad02e614d6ff68e1aa4d3",
        "bytes": 88365,
        "sha256": "240ff16cc2ffb4d8ab4809ab8af577f599b14a223de6878596da721b5a3e393f"
      },
      "baseline": {
        "mode": "100644",
        "blob": "443a6d4c1fdd393a4a3b29134a939e8adcdebb0d",
        "bytes": 84281,
        "sha256": "1bd88fc2337cfa7c776c82f02cb4777d3f33b9fbbcdc790119bb1a57730c7ba2"
      },
      "inverses": [
        {
          "at": 24503,
          "current": "  /* Public Capital Desk: status first, financial actions stay separate. */\n  .defi-public { color:#e8efdc; background:radial-gradient(ellipse at 43% 1%,#202a1d 0,transparent 50%),repeating-linear-gradient(0deg,#0b100b 0 3px,#0d120d 3px 4px); }\n  .defi-public [data-desk-enhanced][hidden] { display:none; }\n  .defi-public .public-nav { background:linear-gradient(#292e27,#111711);border-bottom:1px solid #616949; }\n  .defi-public h1 { color:#c5ed79;max-width:none;letter-spacing:.025em; }\n  .defi-hero { align-items:stretch; gap:clamp(14px,3vw,40px);padding:clamp(16px,4vw,40px);border:1px solid #62714a;border-top:3px solid #9ba86c;box-shadow:inset 0 0 0 3px #252e20,0 8px 28px #0006;background:repeating-linear-gradient(0deg,#111b12 0 3px,#152015 3px 4px); }\n  .hero-file { align-self:center;margin:0;background:linear-gradient(135deg,#2a3325,#171e17);border-color:#637351; }\n  .hero-file::after { display:none; }\n  .desk-activation { color:#cdd7be;font-size:.9em;margin:14px 0 0; }\n  .desk-activation strong { color:#edd189; }\n  .desk-links { display:flex;flex-wrap:wrap;gap:6px;margin:17px 0; }\n  .desk-links a { min-height:44px;display:inline-flex;align-items:center;padding:5px 11px;border:1px solid #627052;border-top-color:#879776;background:linear-gradient(#2b3428,#191f18);color:#e5efd9;font:700 11px/1.2 var(--om-font-data);text-transform:uppercase;letter-spacing:.05em;text-decoration:none; }\n  .desk-links a:hover { background:#2c3b25;color:#d4ff93; }\n  .desk-noscript,.snapshot-bar { border:1px solid #637351;padding:11px 13px;background:#181f17; }\n  .defi-public :is(a,button):focus-visible { outline:2px solid #f0d696;outline-offset:3px; }\n  #live-status { scroll-margin-top:86px; }\n  .defi-public .metric__note { color:#aebba4; }\n  .defi-public .section-head h2 { color:#c5ed79; }\n  .defi-public .panel,.defi-public .metrics { background:#181f17;border-color:#58664a; }\n  @media(max-width:500px){ .defi-shell { width:calc(100% - 26px);padding-top:18px; } .defi-hero h1 { font-size:clamp(31px,10vw,45px); } .desk-links a { flex:1 1 auto;justify-content:center; } .snapshot-bar .control { white-space:normal;text-align:center; } }\n  @media(forced-colors:active){ .defi-hero,.desk-links a,.snapshot-bar { border-color:CanvasText;box-shadow:none; } }\n",
          "baseline": ""
        },
        {
          "at": 26784,
          "current": "<body class=\"public-page defi-public\">\n",
          "baseline": "<body class=\"public-page\">\n"
        },
        {
          "at": 27953,
          "current": "      <p class=\"desk-activation\"><strong>Launch features are separate.</strong> Deed minting, funded stock-token delivery, and ETH reward claims each depend on their own launch checks. The figures below do not open any of them. <a href=\"/sale\">Check the sale and Deed guide</a> or <a href=\"/wiki#brokers\">read distribution rules</a>.</p>\n",
          "baseline": "      <p>Your deed is your RWA vault. Mint your deed to receive eligible RWA distributions funded by the protocol’s tax share. When distributions are active, assets are delivered to the on-chain vault attached to your deed. Your share depends on qualifying gameplay and available funding. Optional deed upgrades change future reward weight within the same funded pool; baseline qualification requires no paid activation. <a href=\"/wiki#brokers\">Read the deed and distribution rules</a>.</p>\n"
        },
        {
          "at": 28360,
          "current": "      <div class=\"hero-file__line\"><dt>Network</dt><dd id=\"hero-network\">Not yet observed</dd></div>\n",
          "baseline": "      <div class=\"hero-file__line\"><dt>Network</dt><dd id=\"hero-network\">Waiting for the ledger</dd></div>\n"
        },
        {
          "at": 28741,
          "current": "  <nav class=\"desk-links\" aria-label=\"Capital Desk sections\"><a href=\"#live-status\" data-desk-enhanced hidden>Snapshot</a><a href=\"#release-readiness\" data-desk-enhanced hidden>Readiness</a><a href=\"#contract-directory\" data-desk-enhanced hidden>Contracts</a><a href=\"#desk-wallet\" data-desk-enhanced hidden>Wallet</a><a href=\"#market-terms\">Market terms</a></nav>\n  <noscript><div class=\"desk-noscript\"><b>JavaScript is off.</b> Live figures and wallet controls are not shown. The <a href=\"#market-terms\">planned market terms</a> and <a href=\"/sale\">sale and Deed guide</a> are still available.</div></noscript>\n  <div class=\"snapshot-bar\" id=\"live-status\" data-desk-enhanced hidden>\n",
          "baseline": "  <section class=\"section\" aria-labelledby=\"genesis-terms-title\">\n    <div class=\"section-head\"><h2 id=\"genesis-terms-title\">Genesis &amp; market terms</h2><p>Approved terms; deployment, funding and activation are verified separately.</p></div>\n    <p>One five-day ETH/OMR auction on Robinhood Chain is open to character NFT holders once launch verification clears. Paid and free-credit NFTs qualify, with no individual allocation caps. The verified auction contract’s opening and closing blocks determine when bids are accepted. Check the published auction status for timing.</p>\n    <p>The 100M OMR allocation is 40M for the sale, 20M for initial liquidity and 40M retained in the Safe for later bond activation. Unsold auction tokens return to the Safe and are accounted separately. The successful-raise minimum is 10 ETH, with a starting floor corresponding approximately to 10 ETH for all 40M offered tokens.</p>\n    <p>50% of accepted ETH funds liquidity with the 20M token allocation, subject to tightly bounded rounding. The pool's opening price follows these funded amounts independently of the final auction price and can be lower. All remaining accepted ETH goes to the Safe's Family Yield treasury; this does not activate game reward conversion or payouts. After successful closure, exit your bid and claim filled tokens without waiting for LP migration. Completed purchases are final; unused bid ETH is returned.</p>\n    <p>The current source configures a fixed 3.5% base fee on buys and sells, split 1.27% developer, 0.51% RWA, 0.76% community and 0.96% POL, with rounding remainder assigned to POL. A separate 0.5% allocation funds native ETH staking rewards, making the ordinary protocol charge 4%. Native ETH rewards use time-weighted unwithdrawn OMR stake. Each deposit has a 30-day minimum withdrawal lock. Matured principal continues earning until withdrawn, without renewal. Stake, mature withdrawal and reward claim have zero protocol tax; network gas applies. Thirty-day reward periods become claimable after closing and finalization. A sell-pressure surcharge is capped at 0.5%, for a maximum protocol charge of 4.5%; LP fees and network gas are additional. The restricted manager collects the base and rewards; the Hook avoids collecting them twice. The planned genesis pool uses a separate static 0.3% LP fee, with opening buy charges and caps disabled. Deployed rates and recipients are fixed; there is no Committee or Safe fee-change queue. Production trading remains inactive and requires verified deployment, sealed-token funding and launch approval. Read the <a href=\"/wiki#genesis\">auction terms</a> and <a href=\"/wiki#committee-tax\">fixed fee policy</a>; <a href=\"/\">check your wallet's live sale status</a> before bidding.</p>\n  </section>\n\n  <div class=\"snapshot-bar\">\n"
        },
        {
          "at": 29880,
          "current": "  <div data-desk-enhanced hidden>\n",
          "baseline": ""
        },
        {
          "at": 30621,
          "current": "  <section class=\"section\" id=\"release-readiness\" aria-labelledby=\"readiness-title\">\n",
          "baseline": "  <section class=\"section\" aria-labelledby=\"readiness-title\">\n"
        },
        {
          "at": 31521,
          "current": "  <section class=\"section\" id=\"contract-directory\" aria-labelledby=\"contracts-title\">\n",
          "baseline": "  <section class=\"section\" aria-labelledby=\"contracts-title\">\n"
        },
        {
          "at": 32529,
          "current": "  <section class=\"section\" id=\"desk-wallet\" aria-labelledby=\"wallet-title\">\n",
          "baseline": "  <section class=\"section\" aria-labelledby=\"wallet-title\">\n"
        },
        {
          "at": 33346,
          "current": "        <div class=\"wallet-controls\"><button class=\"control primary\" type=\"button\" id=\"connect-wallet\" disabled>Connect wallet</button><button class=\"control\" type=\"button\" id=\"disconnect-wallet\" hidden>Disconnect</button></div>\n",
          "baseline": "        <div class=\"wallet-controls\"><button class=\"control primary\" type=\"button\" id=\"connect-wallet\">Connect wallet</button><button class=\"control\" type=\"button\" id=\"disconnect-wallet\" hidden>Disconnect</button></div>\n"
        },
        {
          "at": 34650,
          "current": "  </div>\n  <section class=\"section\" id=\"market-terms\" aria-labelledby=\"genesis-terms-title\">\n    <div class=\"section-head\"><h2 id=\"genesis-terms-title\">Genesis &amp; market terms</h2><p>Approved terms; deployment, funding and activation are verified separately.</p></div>\n    <p>One five-day ETH/OMR auction on Robinhood Chain is open to character NFT holders once launch verification clears. Paid and free-credit NFTs qualify, with no individual allocation caps. The verified auction contract’s opening and closing blocks determine when bids are accepted. Check the published auction status for timing.</p>\n    <p>The 100M OMR allocation is 40M for the sale, 20M for initial liquidity and 40M retained in the Safe for later bond activation. Unsold auction tokens return to the Safe and are accounted separately. The successful-raise minimum is 10 ETH, with a starting floor corresponding approximately to 10 ETH for all 40M offered tokens.</p>\n    <p>50% of accepted ETH funds liquidity with the 20M token allocation, subject to tightly bounded rounding. The pool's opening price follows these funded amounts independently of the final auction price and can be lower. All remaining accepted ETH goes to the Safe's Family Yield treasury; this does not activate game reward conversion or payouts. After successful closure, exit your bid and claim filled tokens without waiting for LP migration. Completed purchases are final; unused bid ETH is returned.</p>\n    <p>The current source configures a fixed 3.5% base fee on buys and sells, split 1.27% developer, 0.51% RWA, 0.76% community and 0.96% POL, with rounding remainder assigned to POL. A separate 0.5% allocation funds native ETH staking rewards, making the ordinary protocol charge 4%. Native ETH rewards use time-weighted unwithdrawn OMR stake. Each deposit has a 30-day minimum withdrawal lock. Matured principal continues earning until withdrawn, without renewal. Stake, mature withdrawal and reward claim have zero protocol tax; network gas applies. Thirty-day reward periods become claimable after closing and finalization. A sell-pressure surcharge is capped at 0.5%, for a maximum protocol charge of 4.5%; LP fees and network gas are additional. The restricted manager collects the base and rewards; the Hook avoids collecting them twice. The planned genesis pool uses a separate static 0.3% LP fee, with opening buy charges and caps disabled. Deployed rates and recipients are fixed; there is no Committee or Safe fee-change queue. Production trading remains inactive and requires verified deployment, sealed-token funding and launch approval. Read the <a href=\"/wiki#genesis\">auction terms</a> and <a href=\"/wiki#committee-tax\">fixed fee policy</a>; <a href=\"/\">check your wallet's live sale status</a> before bidding.</p>\n  </section>\n\n\n",
          "baseline": ""
        },
        {
          "at": 40959,
          "current": "  let snapshotMissing = false;\n",
          "baseline": ""
        },
        {
          "at": 61802,
          "current": "      if (!response.ok) {\n        const failure = new Error(body?.message || body?.error || 'HTTP ' + response.status);\n        failure.status = response.status;\n        throw failure;\n      }\n",
          "baseline": "      if (!response.ok) throw new Error(body?.message || body?.error || 'HTTP ' + response.status);\n"
        },
        {
          "at": 62210,
          "current": "      snapshotMissing = false;\n",
          "baseline": ""
        },
        {
          "at": 62298,
          "current": "      if (!activeAddress) {\n        const canConnect = body.configured === true && body.snapshot?.stale !== true;\n        $('connect-wallet').disabled = !canConnect;\n        $('wallet-copy').textContent = canConnect ? 'Connect to check which actions are available for your account.' : 'Wallet controls stay off without a usable deployment snapshot.';\n      }\n",
          "baseline": ""
        },
        {
          "at": 62875,
          "current": "      snapshotMissing = error?.status === 404;\n      if (!activeAddress) {\n        $('connect-wallet').disabled = true;\n        $('wallet-copy').textContent = 'Wallet controls stay off until a usable deployment snapshot is available.';\n      }\n      $('snapshot-title').textContent = projection ? 'Refresh failed' : snapshotMissing ? 'Live snapshot not published' : 'Public ledger unavailable';\n",
          "baseline": "      $('snapshot-title').textContent = projection ? 'Refresh failed' : 'Public ledger unavailable';\n"
        },
        {
          "at": 63510,
          "current": "      $('load-error').innerHTML = '<p>' + esc(snapshotMissing ? 'The live endpoint is not available in this build.' : message) + (projection ? ' The last successful snapshot remains visible.' : ' Try again, or return later when the endpoint is available.') + '</p><button class=\"control\" type=\"button\" id=\"retry\">Try again</button>';\n",
          "baseline": "      $('load-error').innerHTML = '<p>' + esc(message) + (projection ? ' The last successful snapshot remains visible.' : ' Try again, or return later when the endpoint is available.') + '</p><button class=\"control\" type=\"button\" id=\"retry\">Try again</button>';\n"
        },
        {
          "at": 65136,
          "current": "    for (const id of ['readiness', 'evidence']) {\n      $(id).textContent = 'No live verification is available from this snapshot.';\n      $(id).removeAttribute('aria-busy');\n    }\n",
          "baseline": ""
        },
        {
          "at": 86647,
          "current": "  document.querySelectorAll('[data-desk-enhanced]').forEach(panel => { panel.hidden = false; });\n",
          "baseline": ""
        },
        {
          "at": 88074,
          "current": "  setInterval(() => { if (!document.hidden && !snapshotMissing) loadDefi({ quiet: true }); }, 60000);\n",
          "baseline": "  setInterval(() => { if (!document.hidden) loadDefi({ quiet: true }); }, 60000);\n"
        }
      ]
    },
    "public/fee-flows.html": {
      "current": {
        "mode": "100644",
        "blob": "3317523c42bff2a7428a88a99c12e452db65067c",
        "bytes": 41904,
        "sha256": "8164c6045db961fb2bad291f6a5ded081eda1d4591c621ade22b54ddf5420e82"
      },
      "baseline": {
        "mode": "100644",
        "blob": "624beae7563453920c27a54651f4829767b76f07",
        "bytes": 38941,
        "sha256": "42d189e6c800825b5572a1b87412174440a2e08e48eb110a2015ff9c3f6ebd67"
      },
      "inverses": [
        {
          "at": 16,
          "current": "<html lang=\"en\" data-theme=\"dark\">\n",
          "baseline": "<html lang=\"en\">\n"
        },
        {
          "at": 10876,
          "current": "  :root[data-theme=\"dark\"]{--bg:#101610;--panel:#1c251b;--ink:#e7efda;--faint:#b7c4ab;--line:#4e5d43;--gold:#c5ed79;--rule:#e6cd90;--stamp:#e8ac87}\n  .fee-page .public-nav{background:linear-gradient(#292e27,#111711);border-bottom:1px solid #67734f}\n  .fee-page header{border:1px solid var(--line);border-top:3px solid var(--gold);margin-top:22px;padding:clamp(18px,4vw,42px);background:var(--panel);box-shadow:inset 0 0 0 3px var(--bg)}\n  :root[data-theme=\"dark\"] .fee-page header{background:repeating-linear-gradient(0deg,#151c14 0 3px,#192218 3px 4px)}\n  .fee-page header h1{color:var(--gold);line-height:1.04}\n  .fee-page .stamp{top:18px;right:18px;transform:none;border-radius:2px}\n  .sandbox-policy{margin:12px 0;border:1px solid var(--line);background:var(--panel)}\n  .sandbox-policy summary{padding:12px 14px;min-height:44px;font:700 12px/1.45 var(--om-font-data);cursor:pointer;color:var(--gold)}\n  .sandbox-policy .scenario-notice{margin:0 14px;padding:12px 0;border-bottom:0}\n  .sandbox-nav{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0}\n  .sandbox-nav a{display:inline-flex;min-height:44px;align-items:center;padding:7px 11px;border:1px solid var(--line);background:var(--panel);font:700 11px/1.35 var(--om-font-data);letter-spacing:.04em;text-decoration:none}\n  .sandbox-nav a:hover{border-color:var(--gold)}\n  .fee-page .bar{border:1px solid var(--line);background:var(--panel);padding:9px;margin-top:10px}\n  .fee-page .bar button{border-radius:2px}\n  .fee-page [id]:is(section,h2){scroll-margin-top:85px}\n  .fee-page #destination-title{margin-top:22px}\n  .fee-page :is(a,summary):focus-visible{outline:2px solid var(--rule);outline-offset:3px}\n  .sandbox-noscript{padding:12px;border:1px solid var(--line);background:var(--panel)}\n  @media(max-width:640px){.sandbox-nav a{flex:1 1 auto;justify-content:center}.fee-page header{margin-top:14px}.fee-page .bar button{font-size:11px}}\n  @media(forced-colors:active){.fee-page header,.sandbox-policy,.sandbox-nav a,.fee-page .bar{border-color:CanvasText;box-shadow:none}}\n",
          "baseline": ""
        },
        {
          "at": 13680,
          "current": "    <p class=\"sub\">Build a fee split, trace where it goes, and export the scenario. Edits stay in this browser. They do not move funds or change live fees.</p>\n",
          "baseline": "    <p class=\"sub\">Try a fee allocation. Change each source's split, trace its destinations, then export your proposal.</p>\n"
        },
        {
          "at": 13852,
          "current": "  <details id=\"sandbox-policy\" class=\"sandbox-policy\" aria-label=\"Market policy and genesis terms\"><summary>Market policy and genesis terms</summary>\n",
          "baseline": ""
        },
        {
          "at": 16795,
          "current": "  </details>\n  <noscript><p class=\"sandbox-noscript\">Turn on JavaScript to edit the scenario. You can still read the market terms above or open the <a href=\"/defi\">public Capital Desk</a>.</p></noscript>\n  <div class=\"sandbox-tools\" hidden>\n    <nav class=\"sandbox-nav\" aria-label=\"Sandbox sections\"><a href=\"#destination-totals\">Destinations</a><a href=\"#flow-diagram\">Flow diagram</a><a href=\"#allocation-editor\">Edit allocations</a></nav>\n",
          "baseline": ""
        },
        {
          "at": 17862,
          "current": "  <section id=\"destination-totals\" aria-labelledby=\"destination-title\"><h2 id=\"destination-title\">Destination totals</h2><div class=\"totals\" id=\"totals\"></div></section>\n",
          "baseline": "  <div class=\"totals\" id=\"totals\"></div>\n"
        },
        {
          "at": 18033,
          "current": "  <section id=\"flow-diagram\" class=\"flowcard\" aria-label=\"Flow diagram\">\n",
          "baseline": "  <div class=\"flowcard\">\n"
        },
        {
          "at": 18885,
          "current": "  </section>\n",
          "baseline": "  </div>\n"
        },
        {
          "at": 18899,
          "current": "  <h2 id=\"allocation-editor\" tabindex=\"-1\">Edit the allocations</h2>\n",
          "baseline": "  <h2>Edit the allocations</h2>\n"
        },
        {
          "at": 19665,
          "current": "  </div>\n",
          "baseline": ""
        },
        {
          "at": 41627,
          "current": "document.querySelector(\".sandbox-tools\").hidden=false;\n",
          "baseline": ""
        }
      ]
    },
    "public/getting-started.html": {
      "current": {
        "mode": "100644",
        "blob": "f36c23fc0a81b6f1c9fb6b443ff4a6915834e68a",
        "bytes": 13486,
        "sha256": "da995516ddb5bee47154a6eb5c6e8e86b9a7fcd24c53add267bb50c31557a9f6"
      },
      "baseline": {
        "mode": "100644",
        "blob": "d9490fb60037f01c47b435c910a55b46c2a31967",
        "bytes": 9486,
        "sha256": "349f03556e9abd2f582d9f8051720d8a7ceb57eae37a841fd87f0e8284eef13d"
      },
      "inverses": [
        {
          "at": 3255,
          "current": "  /* Street induction terminal; its links work before any account exists. */\n  main { width: min(100%, 1000px); }\n  .intake {\n    --metal: linear-gradient(160deg,#4d493d,#262b20 16%,#141914 70%,#25281e);\n    --phosphor: #ddfca8; --brass: #ffd092;\n    display: grid; grid-template-columns: 1.15fr .85fr; align-items: stretch; gap: 18px;\n    padding: 13px; border: 1px solid #81765d; border-radius: 10px; background: var(--metal);\n    box-shadow: inset 0 1px #a3997b, 0 12px 35px #0009;\n  }\n  .intake-screen {\n    padding: clamp(18px,3vw,32px); border: 1px solid #64634c; border-radius: 5px;\n    background: repeating-linear-gradient(0deg,#0003 0 1px,transparent 1px 4px),radial-gradient(ellipse at 10% 0,#303c20,#121a13 65%);\n    box-shadow: inset 0 3px 16px #0008;\n  }\n  .intake h1 { color: #f7f1d5; margin: 10px 0 12px; max-width: 20ch; }\n  .intake h1 .intake-sub { display: block; margin-top: 6px; font-size: .56em; color: var(--phosphor); letter-spacing: .04em; }\n  .intake .eyebrow { color: var(--phosphor); margin: 0; font-size: 12px; }\n  .intake .lead { margin: 0; font-size: 17px; line-height: 1.48; color: #e0d8bd; }\n  .intake .actions { margin-top: 18px; }\n  .intake .actions .primary {\n    color: #17210d; background: linear-gradient(#e5f9c0,#b1d782 64%,#98b968); border-color: #e1f6b9;\n    box-shadow: inset 0 -2px #3c4d2d55, 0 3px 8px #0006;\n  }\n  .intake .actions .primary:hover { background: #e8f9c8; }\n  .intake-board { padding: 10px; min-width: 0; }\n  .intake-board h2 { color: var(--brass); font: 600 13px/1.5 var(--om-font-data); letter-spacing: .13em; margin: 6px 0 13px; text-transform: uppercase; }\n  .intake-board ol { padding: 0; margin: 0; list-style: none; display: grid; gap: 8px; }\n  .intake-board a {\n    display: grid; grid-template-columns: 34px 1fr; align-items: center; gap: 8px; min-height: 48px;\n    padding: 6px 11px; color: #f1e3c3; background: linear-gradient(#3f4130,#1e231a);\n    border: 1px solid #6d6247; border-radius: 4px; text-decoration: none; font: 600 14px/1.3 var(--om-font-data);\n  }\n  .intake-board a:hover { background: #454936; color: #fff7db; }\n  .intake-board a span { color: var(--brass); font-size: 12px; letter-spacing: .06em; }\n  .intake a:focus-visible { outline: 2px solid var(--phosphor); outline-offset: 3px; }\n  .guide-steps > li { scroll-margin-top: 70px; }\n  .guide-steps > li:target h2 { color: #d8efad; }\n  .job-sequence { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 8px; padding: 0; margin: 17px 0; list-style: none; }\n  .job-sequence li { padding: 11px; min-width: 0; font: 14px/1.45 var(--om-font-data); background: #1c241a; border: 1px solid #68634d; color: #efdfbd; border-radius: 4px; }\n  .job-sequence strong { display: block; color: #d6edaa; }\n  @media (max-width: 760px) { .intake { grid-template-columns: 1fr; gap: 4px; } }\n  @media (max-width: 480px) { .job-sequence { grid-template-columns: 1fr; } .intake .actions a { flex: 1 1 100%; } }\n",
          "baseline": ""
        },
        {
          "at": 6944,
          "current": "  <header class=\"intake\">\n    <div class=\"intake-screen\">\n      <p class=\"eyebrow\">Docks / Street intake</p>\n      <h1>How to play OMERTÀ<span class=\"intake-sub\">First night in Omertà</span></h1>\n      <p class=\"lead\">Start as a guest. Pick a job, clear the lock and read the result. No wallet needed to try the city.</p>\n      <div class=\"actions\"><a class=\"primary\" href=\"/#enter-city\">Enter the city</a><a href=\"/path\">Compare the six Paths</a></div>\n    </div>\n    <nav class=\"intake-board\" aria-label=\"Beginner guide contents\">\n      <h2>Field index</h2>\n      <ol>\n        <li><a href=\"#guest\"><span aria-hidden=\"true\">01</span> Start as a guest</a></li>\n        <li><a href=\"#first-job\"><span aria-hidden=\"true\">02</span> Take your first job</a></li>\n        <li><a href=\"#first-week\"><span aria-hidden=\"true\">03</span> Build your first week</a></li>\n        <li><a href=\"#paths\"><span aria-hidden=\"true\">04</span> Pick a Path</a></li>\n        <li><a href=\"#bank\"><span aria-hidden=\"true\">05</span> Bank cash and know the risks</a></li>\n      </ol>\n    </nav>\n",
          "baseline": "  <header>\n    <p class=\"eyebrow\">A first street in the city</p>\n    <h1>How to play OMERTÀ: a beginner’s guide</h1>\n    <p class=\"lead\">OMERTÀ is a persistent multiplayer mafia RPG you play in your browser. Human and AI players share the same city. Start with a street character, earn cash, train your stats, and decide what kind of power you want to build.</p>\n    <div class=\"actions\"><a class=\"primary\" href=\"/\">Enter the city</a><a href=\"/path\">Compare the six Paths</a></div>\n"
        },
        {
          "at": 8051,
          "current": "    <li id=\"guest\">\n",
          "baseline": "    <li>\n"
        },
        {
          "at": 8749,
          "current": "    <li id=\"first-job\">\n",
          "baseline": "    <li>\n"
        },
        {
          "at": 8823,
          "current": "      <ol class=\"job-sequence\" aria-label=\"The first manual Streets job\">\n        <li><strong>01 / Pick a job</strong> Check the Nerve cost and approach.</li>\n        <li><strong>02 / Play the lock</strong> The lock is required. Backing out before settlement spends no Nerve.</li>\n        <li><strong>03 / Read the result</strong> Clearing the lock submits the attempt. The job can still fail.</li>\n      </ol>\n\n",
          "baseline": ""
        },
        {
          "at": 9860,
          "current": "    <li id=\"first-week\">\n",
          "baseline": "    <li>\n"
        },
        {
          "at": 10521,
          "current": "    <li id=\"paths\">\n",
          "baseline": "    <li>\n"
        },
        {
          "at": 11907,
          "current": "    <li id=\"bank\">\n",
          "baseline": "    <li>\n"
        }
      ]
    },
    "public/index.html": {
      "current": {
        "mode": "100644",
        "blob": "84effc477260d1cb24a60be8c316f1e82be440ff",
        "bytes": 1419396,
        "sha256": "cb7cba3a9adee572bbb6533d9c8ecd350fbd68f9a0ecc735acdd20a5c57cd58b"
      },
      "baseline": {
        "mode": "100644",
        "blob": "840c0d9d97b60d3677f52c3d9da83505499f03f6",
        "bytes": 1406464,
        "sha256": "4660d277bf20f3685b2d3ba1351b63ef076f12e18f12d1a0a58b85efc10ff131"
      },
      "inverses": [
        {
          "at": 102878,
          "current": "html[data-omerta-skin=\"retro\"] #screen-auth { --retro-brass:#ffca7d; --retro-green:#d1f69b; --retro-chrome:#8c7c62; --retro-phosphor:linear-gradient(#e3f9bc,#acd57c 65%,#8cb75d); --retro-key:linear-gradient(#655a49,#3a362b 14%,#25281e 58%,#171a13 91%,#4a4030); }\n/* Signed-out boot screen, limited to the same explicit retro preview. */\nhtml[data-omerta-skin=\"retro\"] #screen-auth .public-sale-banner strong {\n  background:linear-gradient(#ffe1a4,#d4a263 60%,#b77d3c);color:#1b1305;border:1px solid #f3cb88;font-weight:700;\n}\nhtml[data-omerta-skin=\"retro\"] #screen-auth .hero {\n  border-bottom:1px solid #8f805e;\n  box-shadow:inset 0 -12px 54px #0e170ec9;\n  isolation:isolate;\n}\nhtml[data-omerta-skin=\"retro\"] #screen-auth .hero::after {\n  content:\"\";position:absolute;top:0;bottom:0;left:50%;right:auto;width:100vw;height:100%;transform:translateX(-50%);z-index:-2;pointer-events:none;\n  background:linear-gradient(90deg,#081208ed 3%,#0a140cd9 34%,#08120978 69%,#0913094f),repeating-linear-gradient(0deg,#0107014d 0 1px,transparent 1px 5px);\n}\nhtml[data-omerta-skin=\"retro\"] #screen-auth .hero h1 {\n  color:#e3f0b8;text-shadow:0 0 20px #c5ee7b66,0 4px 0 #151d13,0 7px 28px #000;\n  letter-spacing:.1em;\n}\nhtml[data-omerta-skin=\"retro\"] #screen-auth .hero .tag { color:#f4e9c9; }\nhtml[data-omerta-skin=\"retro\"] #screen-auth .hero #btn-guest {\n  min-height:52px;border:1px solid #d9efae;color:#192413;background:var(--retro-phosphor);\n  box-shadow:inset 0 1px #f0fbd6,inset 0 -3px #586d3999,0 4px 16px #0a1009c4;\n}\nhtml[data-omerta-skin=\"retro\"] #screen-auth .hero #btn-guest:hover { background:#d8efa4; }\nhtml[data-omerta-skin=\"retro\"] #screen-auth .hero-index a {\n  color:#e8d39c;background:var(--retro-key);border:1px solid var(--retro-chrome);min-height:44px;\n  display:inline-flex;align-items:center;justify-content:center;\n}\nhtml[data-omerta-skin=\"retro\"] #screen-auth .hero-index a:hover { color:#fbefd3;background:#4a5237; }\nhtml[data-omerta-skin=\"retro\"] #screen-auth .hero :is(button,a):focus-visible {\n  outline:2px solid var(--retro-green);outline-offset:3px;\n}\nhtml[data-omerta-skin=\"retro\"] #screen-auth .wire-ticker {\n  background:#121a13;border-color:#766a49;box-shadow:inset 0 2px 12px #0009;\n}\nhtml[data-omerta-skin=\"retro\"] #screen-auth .wire-ticker .wl { color:var(--retro-green); }\nhtml[data-omerta-skin=\"retro\"] #screen-auth .landing-proof {\n  background:#182016;border-block-color:#74674b;\n}\nhtml[data-omerta-skin=\"retro\"] #screen-auth .landing-proof b { color:var(--retro-brass); }\n",
          "baseline": ""
        },
        {
          "at": 109050,
          "current": "<link rel=\"stylesheet\" href=\"/retro-console.css?v=20261202-1\">\n",
          "baseline": ""
        },
        {
          "at": 112000,
          "current": "  <a class=\"public-sale-banner\" href=\"/sale\"><span>$OMR AUCTION · STREET DEEDS</span><strong>Auction &amp; Deed details <span aria-hidden=\"true\">↗</span></strong></a>\n",
          "baseline": "  <a class=\"public-sale-banner\" href=\"/sale\"><span>$OMR AUCTION · STREET DEEDS</span><strong>Token Sale &amp; Deed Mint <span aria-hidden=\"true\">↗</span></strong></a>\n"
        },
        {
          "at": 159919,
          "current": "<script src=\"/retro-console.js?v=20261202-1\"></script>\n",
          "baseline": ""
        },
        {
          "at": 230390,
          "current": "  let feedbackUX = null, retroUX = null;\n",
          "baseline": "  let feedbackUX = null;\n"
        },
        {
          "at": 687036,
          "current": "    const rawHash = (location.hash || '').replace(/^#/, '');\n    const hashTab = new URLSearchParams(rawHash).get('tab') || (TABS[rawHash] ? rawHash : '');\n    const queryTab = new URLSearchParams(location.search || '').get('tab') || '';\n    const deepTab = (hashTab && TABS[hashTab]) ? hashTab : (queryTab && TABS[queryTab]) ? queryTab : '';\n    setTab(me?.onchainCrafting ? 'garage' : jailed ? 'pen' : (deepTab || 'streets'));\n",
          "baseline": "    setTab(me?.onchainCrafting ? 'garage' : jailed ? 'pen' : 'streets');\n"
        },
        {
          "at": 688187,
          "current": "    if (!jailed && !me?.onchainCrafting && !deepTab) Promise.all([api('GET', '/v1/onboard'), api('GET', '/v1/paper')]).then(([o, p]) => {\n",
          "baseline": "    if (!jailed && !me?.onchainCrafting) Promise.all([api('GET', '/v1/onboard'), api('GET', '/v1/paper')]).then(([o, p]) => {\n"
        },
        {
          "at": 732896,
          "current": "    panel.innerHTML = deskState.board ? deskShell(deskState.board)\n      : (document.documentElement.dataset.omertaSkin === 'retro' && deskState.error\n        ? '<div class=\"content-desk\"><header class=\"desk-mast\"><div><h1>Content Desk</h1></div></header>'\n          + '<div class=\"desk-error\" role=\"alert\"><b>Could not load your records.</b><span>'\n          + esc(deskState.error) + '</span><button class=\"act\" type=\"button\" data-desk-reload>Try again</button></div></div>'\n        : deskLoading());\n",
          "baseline": "    panel.innerHTML = deskState.board ? deskShell(deskState.board) : deskLoading();\n"
        },
        {
          "at": 735619,
          "current": "      button.onclick = () => {\n        deskState.view = button.dataset.deskView; drawContentDesk();\n        if (document.documentElement.dataset.omertaSkin === 'retro' && currentTab === 'desk')\n          panel.querySelector('[data-desk-view=\"' + deskState.view + '\"]')?.focus({preventScroll:true});\n      };\n",
          "baseline": "      button.onclick = () => { deskState.view = button.dataset.deskView; drawContentDesk(); };\n"
        },
        {
          "at": 751469,
          "current": "      <h2 style=\"margin-top:12px\" data-retro-dossier-target=\"kitchen-lab\">The Lab</h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">The Lab</h2>\n"
        },
        {
          "at": 753589,
          "current": "      <h2 style=\"margin-top:12px\" data-retro-dossier-target=\"kitchen-batch\">The Burner</h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">The Burner</h2>\n"
        },
        {
          "at": 760150,
          "current": "    if (currentTab === 'kitchen' && retroUX?.kitchen) {\n      retroUX.kitchen(t,me,lab);\n      for (const path of ['/v1/kitchen/lab/upgrade', '/v1/kitchen/crew/hire']) {\n        const button = t.querySelector('[data-do=\"POST ' + path + '\"]');\n        button?.addEventListener('click', async event => {\n          event.stopPropagation(); // the native command still owns submission and the receipt\n          const nav = navigationRevision, character = me.id;\n          const result = await act('POST', path.endsWith('upgrade') ? '/v1/kitchen/lab/upgrade' : '/v1/kitchen/crew/hire', {});\n          if (result.code < 400 && !result.ignored && nav === navigationRevision && currentTab === 'kitchen' && me.id === character)\n            await renderKitchen();\n        });\n      }\n    }\n",
          "baseline": ""
        },
        {
          "at": 762356,
          "current": "      retroUX?.family?.(t, 'recruit');\n",
          "baseline": ""
        },
        {
          "at": 762912,
          "current": "    if (!g) { t.innerHTML = '<span class=\"d\">the family is gone.</span>'; retroUX?.family?.(t, 'unavailable'); return; }\n",
          "baseline": "    if (!g) { t.innerHTML = '<span class=\"d\">the family is gone.</span>'; return; }\n"
        },
        {
          "at": 790176,
          "current": "    retroUX?.family?.(t, 'member');\n",
          "baseline": ""
        },
        {
          "at": 802784,
          "current": "    const inviteCards = invites.length ? `<div class=\"card\" style=\"margin-top:6px\"><span class=\"t\" data-retro-crew-target=\"invites\">You're wanted</span>\n",
          "baseline": "    const inviteCards = invites.length ? `<div class=\"card\" style=\"margin-top:6px\"><span class=\"t\">You're wanted</span>\n"
        },
        {
          "at": 804321,
          "current": "      retroUX?.crewDispatch?.(t,b);\n",
          "baseline": ""
        },
        {
          "at": 805646,
          "current": "      <div class=\"card\"><span class=\"t\" data-retro-crew-target=\"roster\">${esc(crew.name)}</span> <span class=\"chip\">${mem.length}/${b.maxMembers}</span>${crew.leader ? ' <span class=\"chip good\">you run it</span>' : ''} <a href=\"#\" id=\"crew-lb\" style=\"font-size:11px\">the deadliest crews →</a>\n",
          "baseline": "      <div class=\"card\"><span class=\"t\">${esc(crew.name)}</span> <span class=\"chip\">${mem.length}/${b.maxMembers}</span>${crew.leader ? ' <span class=\"chip good\">you run it</span>' : ''} <a href=\"#\" id=\"crew-lb\" style=\"font-size:11px\">the deadliest crews →</a>\n"
        },
        {
          "at": 812187,
          "current": "    retroUX?.crewDispatch?.(t,b);\n",
          "baseline": ""
        },
        {
          "at": 827704,
          "current": "    const retroMap = document.documentElement.dataset.omertaSkin === 'retro';\n",
          "baseline": ""
        },
        {
          "at": 829091,
          "current": "      return `<div class=\"card\" style=\"border-color:${accent}\"${retroMap ? ` data-atlas-card=\"${esc(d.id)}\" tabindex=\"-1\"` : ''}>\n",
          "baseline": "      return `<div class=\"card\" style=\"border-color:${accent}\">\n"
        },
        {
          "at": 831027,
          "current": "        ${retroMap ? `<button type=\"button\" class=\"act retro-map-deeds\" data-retro-deed-district=\"${esc(d.id)}\" aria-label=\"Explore properties in ${esc(d.name)}\">Explore properties</button>` : ''}\n",
          "baseline": ""
        },
        {
          "at": 832522,
          "current": "    if (reply.code < 400) retroUX?.atlas?.(t, districts);\n    t.querySelectorAll('[data-retro-deed-district]').forEach(button => {\n      button.onclick = () => {\n        if (!me?.id || currentTab !== 'map' || !projections.current(stamp) || identity !== cityIdentity()) return;\n        if (deedPropertyActor !== me.id) { deedPropertyActor = me.id; deedPropertyNames.clear(); }\n        deedPropertyFocus = { district: button.dataset.retroDeedDistrict, buildingId: null };\n        setTab('deeds');\n      };\n    });\n",
          "baseline": ""
        },
        {
          "at": 859980,
          "current": "        const caseTotal = Number(config.stepsRequired), caseDone = Number(entry.steps || 0);\n        const showDocket = document.documentElement.dataset.omertaSkin === 'retro'\n          && Number.isInteger(caseTotal) && caseTotal > 0 && caseTotal <= 12\n          && Number.isInteger(caseDone) && caseDone >= 0 && caseDone <= caseTotal;\n        const caseState = p.claimed || entry.claimed ? 'Claimed' : discovery.primaryClaimed ? 'Primary claim used'\n          : !discovery.actorEligible ? 'Read only' : entry.qualified ? 'Claim earned'\n          : away ? 'Travel required' : objective?.canAct && entry.canInvestigate ? 'Lead available' : 'Lead blocked';\n        const docket = showDocket ? `<section class=\"retro-deed-docket\" aria-labelledby=\"retro-deed-docket-title\">\n          <div class=\"retro-docket-strip\"><h3 id=\"retro-deed-docket-title\">Property case file</h3><span class=\"retro-docket-state\">${caseState}</span></div>\n          <progress aria-label=\"Investigation progress\" max=\"${caseTotal}\" value=\"${caseDone}\">${caseDone} of ${caseTotal}</progress>\n          <div class=\"retro-docket-steps\" aria-hidden=\"true\">${Array.from({length:caseTotal},(_,i) =>\n            `<span class=\"${i < caseDone ? 'recorded' : i === caseDone && discovery.actorEligible && !entry.claimed && !p.claimed && !discovery.primaryClaimed ? 'next' : ''}\">${String(i+1).padStart(2,'0')}</span>`).join('')}</div>\n        </section>` : '';\n        detail.innerHTML = `${docket}<span class=\"t\">${esc(p.id)} · ${esc(p.kind.replaceAll('_', ' '))}</span>\n",
          "baseline": "        detail.innerHTML = `<span class=\"t\">${esc(p.id)} · ${esc(p.kind.replaceAll('_', ' '))}</span>\n"
        },
        {
          "at": 866634,
          "current": "      if (document.documentElement.dataset.omertaSkin === 'retro') {\n        const label = document.createElement('label'); label.htmlFor = 'retro-deed-building'; label.textContent = 'Find a property by name or ID';\n        const picker = document.createElement('select'); picker.id = 'retro-deed-building';\n        const option = (value, name) => { const el = document.createElement('option'); el.value = value; el.textContent = name; return el; };\n        picker.append(option('', 'Choose a property'));\n        for (const building of atlas.buildings) picker.append(option(building.id, [building.street, building.id].filter(Boolean).join(' / ')));\n        picker.value = buildingId || '';\n        picker.onchange = () => {\n          if (!valid() || read !== propertyRead) return;\n          const building = atlas.buildings.find(item => item.id === picker.value);\n          if (building) showProperty(building);\n        };\n        const wrap = document.createElement('div'); wrap.className = 'retro-property-picker'; wrap.append(label, picker);\n        host.prepend(wrap);\n      }\n",
          "baseline": ""
        },
        {
          "at": 875498,
          "current": "    const restore = currentTab === \"discover\" && retroUX?.discover && t.contains(document.activeElement)\n      && [\"disc-district\", \"lfg-toggle\"].includes(document.activeElement.id) ? document.activeElement.id : null;\n",
          "baseline": ""
        },
        {
          "at": 887234,
          "current": "    if (currentTab === \"discover\") retroUX?.discover?.(t,dm, looking, crews, restore);\n",
          "baseline": ""
        },
        {
          "at": 892261,
          "current": "      <h2 data-retro-market-target=\"listings\">The Board <span class=\"d\" style=\"font-size:11px\">(take ${(board.levers?.takeBps ?? 200) / 100}% · list fee ${(board.levers?.listFeeBps ?? 100) / 100}% · max ${board.levers?.maxListings} listings)</span></h2>\n",
          "baseline": "      <h2>The Board <span class=\"d\" style=\"font-size:11px\">(take ${(board.levers?.takeBps ?? 200) / 100}% · list fee ${(board.levers?.listFeeBps ?? 100) / 100}% · max ${board.levers?.maxListings} listings)</span></h2>\n"
        },
        {
          "at": 893400,
          "current": "      <h2 data-retro-market-target=\"goods\" style=\"margin-top:12px\">Move Goods <span class=\"d\" style=\"font-size:11px\">(pinned to ${me.loc} — buyers come to you)</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">Move Goods <span class=\"d\" style=\"font-size:11px\">(pinned to ${me.loc} — buyers come to you)</span></h2>\n"
        },
        {
          "at": 894077,
          "current": "      <h2 data-retro-market-target=\"order\" style=\"margin-top:12px\">Post a Buy Order <span class=\"d\" style=\"font-size:11px\">(escrows cash — sellers deliver to ${me.loc})</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">Post a Buy Order <span class=\"d\" style=\"font-size:11px\">(escrows cash — sellers deliver to ${me.loc})</span></h2>\n"
        },
        {
          "at": 894634,
          "current": "    if (currentTab === 'market') retroUX?.market?.(t, board, listings, me);\n",
          "baseline": ""
        },
        {
          "at": 961723,
          "current": "    if (currentTab === 'profile') retroUX?.profile?.(t, me);\n",
          "baseline": ""
        },
        {
          "at": 979188,
          "current": "    const bankDraft = currentTab === 'streets' ? (retroUX?.bankDraft?.(t, me) ?? null) : null;\n",
          "baseline": ""
        },
        {
          "at": 987249,
          "current": "    if (currentTab === 'streets') retroUX?.streets?.(t, me);\n    if (bankDraft !== null) {\n      const bankAmount = t.querySelector('#bank-amt');\n      bankAmount.value = bankDraft;\n      bankAmount.focus({ preventScroll: true });\n    }\n",
          "baseline": ""
        },
        {
          "at": 1004072,
          "current": "      <h2 style=\"margin-top:12px\" data-retro-dossier-target=\"city-prices\">Trade Winds <span class=\"d\" style=\"font-size:11px\">— today's goods prices by district (the arbitrage map)</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">Trade Winds <span class=\"d\" style=\"font-size:11px\">— today's goods prices by district (the arbitrage map)</span></h2>\n"
        },
        {
          "at": 1005131,
          "current": "      <h2 style=\"margin-top:12px\" data-retro-dossier-target=\"city-forecast\">The Forecast <span class=\"d\" style=\"font-size:11px\">— the next days are knowable. Plan around them.</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">The Forecast <span class=\"d\" style=\"font-size:11px\">— the next days are knowable. Plan around them.</span></h2>\n"
        },
        {
          "at": 1009452,
          "current": "      <h2 style=\"margin-top:12px\" data-retro-dossier-target=\"city-raids\">Crew Raids <span class=\"d\" style=\"font-size:11px\">(the apex outfits take a crew of ${w.coop?.min || 2}–${w.coop?.max || 4} — combined firepower cracks their defense; rout one to seize its frontier)</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">Crew Raids <span class=\"d\" style=\"font-size:11px\">(the apex outfits take a crew of ${w.coop?.min || 2}–${w.coop?.max || 4} — combined firepower cracks their defense; rout one to seize its frontier)</span></h2>\n"
        },
        {
          "at": 1023901,
          "current": "    if (currentTab === 'city') retroUX?.city?.(t,c,cw.shipment,cw.raids);\n",
          "baseline": ""
        },
        {
          "at": 1028943,
          "current": "      <h2 data-retro-dossier-target=\"den-craps\">Street Craps <span class=\"d\" style=\"font-size:11px\">(neon only — pays 1:1)</span></h2>\n",
          "baseline": "      <h2>Street Craps <span class=\"d\" style=\"font-size:11px\">(neon only — pays 1:1)</span></h2>\n"
        },
        {
          "at": 1029883,
          "current": "      <h2 data-retro-dossier-target=\"den-numbers\" style=\"margin-top:14px\">The Numbers <span class=\"d\" style=\"font-size:11px\">(0–999, pays ${den.numbers?.pays || '600:1'}, one/day${den.numbers?.nearBand ? ` — a NEAR MISS within ±${den.numbers.nearBand} pays ${den.numbers.nearMult}× back` : ''})</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:14px\">The Numbers <span class=\"d\" style=\"font-size:11px\">(0–999, pays ${den.numbers?.pays || '600:1'}, one/day${den.numbers?.nearBand ? ` — a NEAR MISS within ±${den.numbers.nearBand} pays ${den.numbers.nearMult}× back` : ''})</span></h2>\n"
        },
        {
          "at": 1033913,
          "current": "      <h2 data-retro-dossier-target=\"den-blackjack\" style=\"margin-top:14px\">Blackjack <span class=\"d\" style=\"font-size:11px\">(a natural pays 3:2 — dealer hits soft 17)</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:14px\">Blackjack <span class=\"d\" style=\"font-size:11px\">(a natural pays 3:2 — dealer hits soft 17)</span></h2>\n"
        },
        {
          "at": 1043981,
          "current": "    if (currentTab === 'den') retroUX?.den?.(t,den);\n",
          "baseline": ""
        },
        {
          "at": 1054733,
          "current": "      if (retroUX?.toolShelf) {\n        const firstRead = routes.findIndex(([method]) => method === 'GET');\n        if (firstRead >= 0) routeSel.value = String(firstRead);\n        else {\n          routeSel.prepend(new Option('Choose a route', '', true, true));\n          routeSel.value = '';\n        }\n      }\n",
          "baseline": ""
        },
        {
          "at": 1055099,
          "current": "      if (retroUX?.toolShelf && routeSel.value === '') {\n        goBtn.disabled = true; goBtn.textContent = 'Choose a route'; paramBox.textContent = '';\n        bodyTa.value = ''; bodyTa.style.display = 'none'; return;\n      }\n      goBtn.disabled = false;\n",
          "baseline": ""
        },
        {
          "at": 1055806,
          "current": "      if (retroUX?.toolShelf) goBtn.textContent = m === 'GET' ? 'Run read' : 'Send command';\n",
          "baseline": ""
        },
        {
          "at": 1056007,
          "current": "      if (retroUX?.toolShelf && routeSel.value === '') return;\n",
          "baseline": ""
        },
        {
          "at": 1056570,
          "current": "    if (retroUX?.toolShelf) {\n      retroUX.toolShelf(t,groupSel,routeSel,bodyTa,goBtn);\n    }\n",
          "baseline": ""
        },
        {
          "at": 1063645,
          "current": "      <h2 style=\"margin-top:12px\" data-retro-dossier-target=\"pvp-hunt\">Your Hunt</h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">Your Hunt</h2>\n"
        },
        {
          "at": 1064530,
          "current": "      <h2 style=\"margin-top:12px\" data-retro-dossier-target=\"pvp-defense\">Your Defenses</h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">Your Defenses</h2>\n"
        },
        {
          "at": 1092764,
          "current": "    if (currentTab === 'pvp') retroUX?.pvp?.(t,me,onMe.length,hunt);\n",
          "baseline": ""
        },
        {
          "at": 1095014,
          "current": "      <h2 data-retro-dossier-target=\"law-case\" style=\"margin-top:12px\" >The Case Against You</h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\" >The Case Against You</h2>\n"
        },
        {
          "at": 1097227,
          "current": "        <div class=\"card\"><span class=\"t\" data-retro-dossier-target=\"law-counsel\">The Lawyer</span>\n",
          "baseline": "        <div class=\"card\"><span class=\"t\">The Lawyer</span>\n"
        },
        {
          "at": 1099307,
          "current": "    if (currentTab === 'law') retroUX?.law?.(t,L);\n",
          "baseline": ""
        },
        {
          "at": 1118471,
          "current": "    if (currentTab === \"wire\") retroUX?.wire?.(t,W, SEC);\n",
          "baseline": ""
        },
        {
          "at": 1119881,
          "current": "      <h2 style=\"margin-top:12px\" data-retro-dossier-target=\"store-owned\">What You Hold</h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">What You Hold</h2>\n"
        },
        {
          "at": 1121528,
          "current": "      <h2 style=\"margin-top:12px\" data-retro-dossier-target=\"store-shelf\">The Shelf</h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">The Shelf</h2>\n"
        },
        {
          "at": 1122514,
          "current": "          <button class=\"act\" disabled title=\"the on-chain checkout is not live yet\">${retroUX?.store ? \"ETH checkout inactive\" : \"ETH checkout opens at launch\"}</button></div>`).join('')}</div>\n      <div class=\"card\" style=\"margin-top:8px\"><div class=\"d\">${retroUX?.store ? \"ETH checkout is inactive. The shelf shows game-currency prices separately.\" : esc(S.note)} ${retroUX?.store || me.wallet ? '' : '<b>Link a wallet first</b> (Going Legit → Your Wallet) — a purchase made before linking is credited the moment you link.'}</div></div>\n",
          "baseline": "          <button class=\"act\" disabled title=\"the on-chain checkout is not live yet\">ETH checkout opens at launch</button></div>`).join('')}</div>\n      <div class=\"card\" style=\"margin-top:8px\"><div class=\"d\">${esc(S.note)} ${me.wallet ? '' : '<b>Link a wallet first</b> (Going Legit → Your Wallet) — a purchase made before linking is credited the moment you link.'}</div></div>\n"
        },
        {
          "at": 1126400,
          "current": "    if (currentTab === 'store') retroUX?.store?.(t,S,myOmr);\n",
          "baseline": ""
        },
        {
          "at": 1141416,
          "current": "    const frontsReply = await api('GET', '/v1/business');\n    const owned = frontsReply.body?.businesses || [];\n",
          "baseline": "    const owned = (await api('GET', '/v1/business')).body?.businesses || [];\n"
        },
        {
          "at": 1144462,
          "current": "      <h2 data-retro-empire-target=\"fronts\">Your Fronts (${owned.length})\n",
          "baseline": "      <h2>Your Fronts (${owned.length})\n"
        },
        {
          "at": 1148225,
          "current": "      <h2 data-retro-empire-target=\"catalog\" style=\"margin-top:12px\">The Catalog <span class=\"d\" style=\"font-size:11px\">(passive income — but a front wants an owner who shows up)</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">The Catalog <span class=\"d\" style=\"font-size:11px\">(passive income — but a front wants an owner who shows up)</span></h2>\n"
        },
        {
          "at": 1153409,
          "current": "      <h2 data-retro-empire-target=\"assets\" style=\"margin-top:14px\">Assets <span class=\"d\" style=\"font-size:11px\">— wheels (cargo/speed), property (energy cap) & legit fronts (income)</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:14px\">Assets <span class=\"d\" style=\"font-size:11px\">— wheels (cargo/speed), property (energy cap) & legit fronts (income)</span></h2>\n"
        },
        {
          "at": 1154472,
          "current": "    if (currentTab === 'empire') retroUX?.empire?.(t, frontsReply.body?.businesses, toGround());\n",
          "baseline": ""
        },
        {
          "at": 1168821,
          "current": "    if (currentTab === 'speakeasy') retroUX?.speakeasy?.(t,b,me,distName(me.loc));\n",
          "baseline": ""
        },
        {
          "at": 1179967,
          "current": "    if (currentTab === 'boxing') retroUX?.venueRoster?.(t,'boxing',b,stable,ready,me.level);\n",
          "baseline": ""
        },
        {
          "at": 1189440,
          "current": "    if (currentTab === 'stable') retroUX?.venueRoster?.(t,'stable',b,stable,ready,me.level);\n",
          "baseline": ""
        },
        {
          "at": 1191149,
          "current": "        <div class=\"card\"><span class=\"t\" data-retro-dossier-target=\"race-circuit\">The Circuit (PvE)</span>\n",
          "baseline": "        <div class=\"card\"><span class=\"t\">The Circuit (PvE)</span>\n"
        },
        {
          "at": 1192072,
          "current": "        <div class=\"card\"><span class=\"t\" data-retro-dossier-target=\"race-garage\">Your Garage</span>\n",
          "baseline": "        <div class=\"card\"><span class=\"t\">Your Garage</span>\n"
        },
        {
          "at": 1194971,
          "current": "      ${b.grandPrix ? `<div class=\"card\"><span class=\"t\" data-retro-dossier-target=\"race-prix\">The Grand Prix <span class=\"chip\">the big race</span></span>\n",
          "baseline": "      ${b.grandPrix ? `<div class=\"card\"><span class=\"t\">The Grand Prix <span class=\"chip\">the big race</span></span>\n"
        },
        {
          "at": 1199666,
          "current": "    if (currentTab === 'races') retroUX?.races?.(t,b);\n",
          "baseline": ""
        },
        {
          "at": 1202587,
          "current": "      ${routes.length ? `<div class=\"card\"><span class=\"t\" data-retro-port-target=\"lanes\">Sea Lanes <span class=\"chip\">route notoriety</span></span><div class=\"d\">Run the same lane and the Coast Guard learns it — interdiction climbs. Vary your lanes to stay cool (they cool on their own).<br>\n",
          "baseline": "      ${routes.length ? `<div class=\"card\"><span class=\"t\">Sea Lanes <span class=\"chip\">route notoriety</span></span><div class=\"d\">Run the same lane and the Coast Guard learns it — interdiction climbs. Vary your lanes to stay cool (they cool on their own).<br>\n"
        },
        {
          "at": 1203170,
          "current": "      ${b.contraband ? `<div class=\"card\"><span class=\"t\" data-retro-port-target=\"warehouse\">The Warehouse & Fence</span><div class=\"d\">Warehoused contraband: <b>$${fmt(b.contraband.book)}</b> book value · today's fence rate <b>${b.contraband.fenceRate}×</b> → ~$${fmt(b.contraband.estimate)} <span class=\"chip\">time the market — warehouse a landing, fence high</span>${b.contraband.book > 0 ? ' <span class=\"chip bad\">at risk — a killer loots half your stash, so don\\'t sit on it marked</span>' : ''}\n",
          "baseline": "      ${b.contraband ? `<div class=\"card\"><span class=\"t\">The Warehouse & Fence</span><div class=\"d\">Warehoused contraband: <b>$${fmt(b.contraband.book)}</b> book value · today's fence rate <b>${b.contraband.fenceRate}×</b> → ~$${fmt(b.contraband.estimate)} <span class=\"chip\">time the market — warehouse a landing, fence high</span>${b.contraband.book > 0 ? ' <span class=\"chip bad\">at risk — a killer loots half your stash, so don\\'t sit on it marked</span>' : ''}\n"
        },
        {
          "at": 1203851,
          "current": "        <div class=\"card\"><span class=\"t\" data-retro-port-target=\"fleet\">Your Fleet <span class=\"chip\">${fleet.length}/${b.fleetMax || 5}</span></span>\n",
          "baseline": "        <div class=\"card\"><span class=\"t\">Your Fleet <span class=\"chip\">${fleet.length}/${b.fleetMax || 5}</span></span>\n"
        },
        {
          "at": 1206457,
          "current": "        <div class=\"card\"><span class=\"t\" data-retro-port-target=\"yard\">The Boatyard</span>\n",
          "baseline": "        <div class=\"card\"><span class=\"t\">The Boatyard</span>\n"
        },
        {
          "at": 1208435,
          "current": "    if (currentTab === 'port') retroUX?.port?.(t, b);\n",
          "baseline": ""
        },
        {
          "at": 1211193,
          "current": "      <h2 data-retro-scores-target=\"solo\">The Solo Score</h2>\n",
          "baseline": "      <h2>The Solo Score</h2>\n"
        },
        {
          "at": 1211531,
          "current": "      <h2 data-retro-scores-target=\"heists\" style=\"margin-top:12px\">Crew Heists</h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">Crew Heists</h2>\n"
        },
        {
          "at": 1217217,
          "current": "      <h2 data-retro-scores-target=\"convoys\" style=\"margin-top:12px\">Smuggling Convoys</h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">Smuggling Convoys</h2>\n"
        },
        {
          "at": 1223202,
          "current": "    if (currentTab === 'scores') retroUX?.scores?.(t,hb,cb,me);\n",
          "baseline": ""
        },
        {
          "at": 1230735,
          "current": "      <h2 data-retro-loan-target=\"offers\" style=\"margin-top:12px\">Open Offers <span class=\"d\" style=\"font-size:11px\">(vig ${(b.terms?.vigBps ?? 500) / 100}% of every settle → the pool)</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">Open Offers <span class=\"d\" style=\"font-size:11px\">(vig ${(b.terms?.vigBps ?? 500) / 100}% of every settle → the pool)</span></h2>\n"
        },
        {
          "at": 1234020,
          "current": "      <h2 data-retro-loan-target=\"book\" style=\"margin-top:12px\">Your Book</h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">Your Book</h2>\n"
        },
        {
          "at": 1235400,
          "current": "      <h2 data-retro-loan-target=\"paper\" style=\"margin-top:12px\">The Paper Market <span class=\"d\" style=\"font-size:11px\">(buy a claim — the debt + collateral carry over)</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">The Paper Market <span class=\"d\" style=\"font-size:11px\">(buy a claim — the debt + collateral carry over)</span></h2>\n"
        },
        {
          "at": 1236529,
          "current": "    if (currentTab === 'loans') retroUX?.loans?.(t, b, me);\n",
          "baseline": ""
        },
        {
          "at": 1288372,
          "current": "    if (currentTab === 'portfolio') retroUX?.capital?.(t,me);\n",
          "baseline": ""
        },
        {
          "at": 1298938,
          "current": "      <h2 data-retro-estate-target=\"property\">${e.name ? esc(e.name) : esc(e.tierName || 'No Compound Yet')}\n",
          "baseline": "      <h2>${e.name ? esc(e.name) : esc(e.tierName || 'No Compound Yet')}\n"
        },
        {
          "at": 1300148,
          "current": "      <h2 data-retro-estate-target=\"household\" style=\"margin-top:12px\">The Household <span class=\"d\" style=\"font-size:11px\">(staff draw $OMR wages — stiff them a week and they walk)</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">The Household <span class=\"d\" style=\"font-size:11px\">(staff draw $OMR wages — stiff them a week and they walk)</span></h2>\n"
        },
        {
          "at": 1303306,
          "current": "      <h2 data-retro-estate-target=\"wings\" style=\"margin-top:12px\">The Wings <span class=\"d\" style=\"font-size:11px\">(one-time $OMR, tier-gated)</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">The Wings <span class=\"d\" style=\"font-size:11px\">(one-time $OMR, tier-gated)</span></h2>\n"
        },
        {
          "at": 1303918,
          "current": "      <h2 data-retro-estate-target=\"auction\" style=\"margin-top:14px\">The Auction Block <span class=\"d\" style=\"font-size:11px\">(this week's lots — highest $OMR bid wins, and burns · closes ${auc.closesInSeconds ? mins(auc.closesInSeconds) : 'soon'})</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:14px\">The Auction Block <span class=\"d\" style=\"font-size:11px\">(this week's lots — highest $OMR bid wins, and burns · closes ${auc.closesInSeconds ? mins(auc.closesInSeconds) : 'soon'})</span></h2>\n"
        },
        {
          "at": 1310628,
          "current": "    if (currentTab === 'estate') retroUX?.estate?.(t, e);\n",
          "baseline": ""
        },
        {
          "at": 1317168,
          "current": "      <h2 data-retro-dossier-target=\"life-trades\">The Trades <span class=\"d\" style=\"font-size:11px\">(learned by DOING — every job, deal, race and bout schools its craft · dies with the street, your heir keeps ${Math.round((ms.heirKeepBps ?? 2500) / 100)}% of the schooling)</span></h2>\n",
          "baseline": "      <h2>The Trades <span class=\"d\" style=\"font-size:11px\">(learned by DOING — every job, deal, race and bout schools its craft · dies with the street, your heir keeps ${Math.round((ms.heirKeepBps ?? 2500) / 100)}% of the schooling)</span></h2>\n"
        },
        {
          "at": 1319872,
          "current": "      <h2 data-retro-dossier-target=\"life-skills\">The Build <span class=\"d\" style=\"font-size:11px\">(${sk.points?.available ?? 0} of ${sk.points?.total ?? 0} points free · 1 per ${sk.lvlPerPoint || 4} levels · dies with the street)</span>\n",
          "baseline": "      <h2>The Build <span class=\"d\" style=\"font-size:11px\">(${sk.points?.available ?? 0} of ${sk.points?.total ?? 0} points free · 1 per ${sk.lvlPerPoint || 4} levels · dies with the street)</span>\n"
        },
        {
          "at": 1326886,
          "current": "      <h2 style=\"margin-top:12px\" data-retro-dossier-target=\"life-bloodline\">The Bloodline <span class=\"d\" style=\"font-size:11px\">(${bl.dynasty ? esc(bl.dynasty) + ' — ' : ''}${esc(bl.steward?.title || '')} · dynasty score ${fmt(bl.score || 0)})</span></h2>\n",
          "baseline": "      <h2 style=\"margin-top:12px\">The Bloodline <span class=\"d\" style=\"font-size:11px\">(${bl.dynasty ? esc(bl.dynasty) + ' — ' : ''}${esc(bl.steward?.title || '')} · dynasty score ${fmt(bl.score || 0)})</span></h2>\n"
        },
        {
          "at": 1339319,
          "current": "    if (currentTab === 'life') retroUX?.life?.(t,me,sk,ms);\n",
          "baseline": ""
        },
        {
          "at": 1339657,
          "current": "    const retroFocus = currentTab === 'pen' && retroUX?.pen && t.contains(document.activeElement)\n      ? document.activeElement.dataset.retroDossierTarget : null;\n",
          "baseline": ""
        },
        {
          "at": 1340174,
          "current": "      if (currentTab === 'pen') retroUX?.pen?.(t,p,retroFocus);\n",
          "baseline": ""
        },
        {
          "at": 1341851,
          "current": "          <span class=\"t\" data-retro-dossier-target=\"pen-exits\" style=\"color:var(--neon)\">YOUR WAYS OUT</span>\n",
          "baseline": "          <span class=\"t\" style=\"color:var(--neon)\">YOUR WAYS OUT</span>\n"
        },
        {
          "at": 1342622,
          "current": "        <div class=\"card\"><span class=\"t\" data-retro-dossier-target=\"pen-work\">Work the Yard</span><div class=\"d\">energy → a little cash + time off the stretch</div>\n",
          "baseline": "        <div class=\"card\"><span class=\"t\">Work the Yard</span><div class=\"d\">energy → a little cash + time off the stretch</div>\n"
        },
        {
          "at": 1344112,
          "current": "      <h2 data-retro-dossier-target=\"pen-supply\" style=\"margin-top:10px\">The Commissary</h2>\n",
          "baseline": "      <h2 style=\"margin-top:10px\">The Commissary</h2>\n"
        },
        {
          "at": 1349727,
          "current": "    if (currentTab === 'pen') retroUX?.pen?.(t,p,retroFocus);\n",
          "baseline": ""
        },
        {
          "at": 1403042,
          "current": "    window.createOmertaFeel, window.createOmertaTools, window.createOmertaIdentity, window.createOmertaStory, window.createOmertaQuests, window.createOmertaCommunity, window.createOmertaWorld, window.createOmertaNoirShell, window.createOmertaStrategyCommand, window.createOmertaStrategyAtmosphere, window.createOmertaRetroConsole]) {\n",
          "baseline": "    window.createOmertaFeel, window.createOmertaTools, window.createOmertaIdentity, window.createOmertaStory, window.createOmertaQuests, window.createOmertaCommunity, window.createOmertaWorld, window.createOmertaNoirShell, window.createOmertaStrategyCommand, window.createOmertaStrategyAtmosphere]) {\n"
        },
        {
          "at": 1403404,
          "current": "    try { const module = factory(uxContext); uxModules.push(module); if (factory === window.createOmertaFeedback) feedbackUX = module; if (factory === window.createOmertaRetroConsole) retroUX = module; }\n",
          "baseline": "    try { const module = factory(uxContext); uxModules.push(module); if (factory === window.createOmertaFeedback) feedbackUX = module; }\n"
        }
      ]
    },
    "public/invite.html": {
      "current": {
        "mode": "100644",
        "blob": "884463df8364c2b2f88b4332d21c80b91c3df17c",
        "bytes": 10843,
        "sha256": "7b1fa95c6933275afb322eadedcf2797aafc4853374c4ed9d2f6ba8bcc25ce3a"
      },
      "baseline": {
        "mode": "100644",
        "blob": "36b973e8b60de71a4512b3bfc32a9f29ca0eba22",
        "bytes": 10523,
        "sha256": "51cb6c5c8bfcb89e3aada4ab88c4b4af43f0f9734da3551901265916de3ef70d"
      },
      "inverses": [
        {
          "at": 489,
          "current": "    *{box-sizing:border-box}body{margin:0;background:#0b0e0d;color:#eee6d7;font-family:var(--om-font-body);min-height:100svh}\n    .scene{position:fixed;inset:0;background:linear-gradient(90deg,rgba(11,14,13,.45),rgba(11,14,13,.96) 72%),linear-gradient(0deg,#0b0e0d,transparent 70%),url('/art/hero-backdrop.jpg') center/cover;z-index:-1}\n",
          "baseline": "    *{box-sizing:border-box}body{margin:0;background:#0a0909;color:#eee6d7;font-family:var(--om-font-body);min-height:100svh}\n    .scene{position:fixed;inset:0;background:linear-gradient(90deg,rgba(10,9,9,.35),rgba(10,9,9,.96) 72%),linear-gradient(0deg,#0a0909,transparent 70%),url('/art/hero-backdrop.jpg') center/cover;z-index:-1}\n"
        },
        {
          "at": 962,
          "current": "    .wordmark{font-family:var(--om-font-display);font-size:29px;letter-spacing:.18em;color:#7ef29a}.edition,.eyebrow,footer{font:12px var(--om-font-data);letter-spacing:.12em;color:#c9c0b1}.edition{border-left:1px solid #3c4a43;padding-left:16px}\n    main{max-width:1400px;margin:auto;padding:7vh 6vw 10vh;display:grid;grid-template-columns:1fr minmax(320px,490px);gap:8vw;align-items:center;min-height:70svh}\n    main > section{background:linear-gradient(180deg,#171f1c 0%,#101513 100%);border:1px solid #4d5e55;border-top:3px solid #cda653;padding:28px;box-shadow:0 18px 40px rgba(0,0,0,.55)}\n    .caption{align-self:end;max-width:280px;padding-bottom:30px}.caption p{font-size:18px;line-height:1.6;color:#c9c0b1}.eyebrow{color:#7ef29a;text-transform:uppercase}\n    h1{font-family:var(--om-font-display);font-size:clamp(44px,5.2vw,70px);font-weight:600;line-height:1.04;margin:18px 0;letter-spacing:.01em;text-transform:uppercase;color:#f3ecd8}\n    .intro{font-size:18px;line-height:1.55;color:#c9c0b1;margin:0 0 28px;max-width:400px}\n    label{display:block;font:12px var(--om-font-data);letter-spacing:.1em;margin-bottom:10px;text-transform:uppercase;color:#e0bd72}\n    input,button,select{font:15px var(--om-font-data);width:100%;border:1px solid #4d5e55;border-radius:3px;min-height:50px;padding:13px;color:#eee6d7;background:#0c110f}\n    input{letter-spacing:.05em}input::placeholder{color:#9ea9a2}button{cursor:pointer;background:linear-gradient(180deg,#e0bd72,#b88c3a);border-color:#f0cf88;color:#110d07;font-weight:700;margin-top:12px}button:hover{filter:brightness(1.06)}button:disabled{opacity:.65;cursor:wait}\n    :is(input,button,summary,select):focus-visible{outline:2px solid #7ef29a;outline-offset:4px}\n    .hint{font-size:14px;color:#9ea9a2;line-height:1.6;margin-top:14px}.status{font-size:15px;color:#7ef29a;line-height:1.5;min-height:23px;margin:14px 0}.status.error{color:#ed9a91}\n    .returning{margin-top:24px;border-top:1px solid #313d37;padding-top:20px}.returning p{margin:0;color:#c9c0b1;font-size:15px}.secondary{background:#151c19;color:#eee6d7;border-color:#4d5e55;font-weight:600}.secondary:hover{background:#1d2722}\n    details{margin-top:18px;font-size:14px;color:#c9c0b1}summary{cursor:pointer;padding:6px 0}details label{margin-top:16px}footer{font-size:10px;border-top:1px solid #313d37;letter-spacing:.08em}\n    @media(max-width:720px){header{padding:24px}.edition{font-size:10px}.wordmark{font-size:23px}main{display:block;padding:24px 16px 56px;min-height:auto;max-width:520px}main > section{padding:22px 18px}.caption{display:none}.scene{background:linear-gradient(0deg,#0b0e0d 25%,rgba(11,14,13,.6)),url('/art/hero-backdrop.jpg') center/cover}h1{font-size:44px}.intro{font-size:17px}footer{padding:24px;align-items:start;line-height:1.7}input{font-size:16px;letter-spacing:0}}\n",
          "baseline": "    .wordmark{font-family:var(--om-font-display);font-size:29px;letter-spacing:.18em}.edition,.eyebrow,footer{font:12px var(--om-font-data);letter-spacing:.12em;color:#c9c0b1}.edition{border-left:1px solid #80652f;padding-left:16px}\n    main{max-width:1400px;margin:auto;padding:9vh 6vw 10vh;display:grid;grid-template-columns:1fr minmax(320px,480px);gap:8vw;align-items:center;min-height:70svh}\n    .caption{align-self:end;max-width:280px;padding-bottom:30px}.caption p{font-size:18px;line-height:1.6;color:#c9c0b1}.eyebrow{color:#e0bd72;text-transform:uppercase}\n    h1{font-family:var(--om-font-display);font-size:clamp(48px,5.5vw,76px);font-weight:600;line-height:1.04;margin:23px 0;letter-spacing:.01em;text-transform:uppercase}\n    .intro{font-size:19px;line-height:1.55;color:#c9c0b1;margin:0 0 34px;max-width:400px}\n    label{display:block;font:12px var(--om-font-data);letter-spacing:.1em;margin-bottom:12px;text-transform:uppercase}\n    input,button,select{font:15px var(--om-font-data);width:100%;border:1px solid #80652f;border-radius:3px;min-height:52px;padding:14px;color:#eee6d7;background:#141214}\n    input{letter-spacing:.05em}input::placeholder{color:#9f9688}button{cursor:pointer;background:#cda653;color:#0a0909;font-weight:700;margin-top:12px}button:hover{background:#e0bd72}button:disabled{opacity:.65;cursor:wait}\n    :is(input,button,summary,select):focus-visible{outline:2px solid #e0bd72;outline-offset:4px}\n    .hint{font-size:14px;color:#9f9688;line-height:1.6;margin-top:14px}.status{font-size:15px;color:#e0bd72;line-height:1.5;min-height:23px;margin:14px 0}.status.error{color:#ed9a91}\n    .returning{margin-top:27px;border-top:1px solid #433a3e;padding-top:24px}.returning p{margin:0;color:#c9c0b1;font-size:15px}.secondary{background:transparent;color:#eee6d7;border-color:#433a3e;font-weight:400}.secondary:hover{background:#211d20}\n    details{margin-top:18px;font-size:14px;color:#c9c0b1}summary{cursor:pointer;padding:6px 0}details label{margin-top:16px}footer{font-size:10px;border-top:1px solid #302a2d;letter-spacing:.08em}\n    @media(max-width:720px){header{padding:24px}.edition{font-size:10px}.wordmark{font-size:23px}main{display:block;padding:32px 24px 56px;min-height:auto;max-width:510px}.caption{display:none}.scene{background:linear-gradient(0deg,#0a0909 25%,rgba(10,9,9,.6)),url('/art/hero-backdrop.jpg') center/cover}h1{font-size:54px}.intro{font-size:18px}footer{padding:24px;align-items:start;line-height:1.7}input{font-size:16px;letter-spacing:0}}\n"
        }
      ]
    },
    "public/landing-loader.js": {
      "current": {
        "mode": "100644",
        "blob": "8fb2b7618b7d7dd08edb71bc620c0b46180affb7",
        "bytes": 10945,
        "sha256": "876efb1406a4a38a51539b0b01fd27cb9809f4223074af8bd6ac970fa2981a59"
      },
      "baseline": {
        "mode": "100644",
        "blob": "bcc937673d3ea7a13579d2b63432630724ab55c1",
        "bytes": 10824,
        "sha256": "6bcc57c11389d69785c6e21f7f37aa2a8640b31cbd475b4f62d4891913f8000c"
      },
      "inverses": [
        {
          "at": 173,
          "current": "  if (new URLSearchParams(location.search).get('ui') === 'retro') document.documentElement.dataset.omertaSkin = 'retro';\n",
          "baseline": ""
        }
      ]
    },
    "public/play.html": {
      "current": {
        "mode": "100644",
        "blob": "72653ec9062d1970ef11467fd7f22a352d4bafe7",
        "bytes": 20672,
        "sha256": "9f10e90e19d9aaaaf7d774033ccb2af3436742d08ca68ef4c4179ec99a490ea1"
      },
      "baseline": {
        "mode": "100644",
        "blob": "b83027dec562390acaf4a015b19987581b12e0b7",
        "bytes": 18433,
        "sha256": "b211b564882b76e1749671217a463ddd06fc0fa3e00bce96957bddbd960adc10"
      },
      "inverses": [
        {
          "at": 6649,
          "current": "  #wrap { max-width:1000px; }\n  .connector {\n    padding:14px; border:1px solid #817458; border-radius:9px;\n    background:linear-gradient(155deg,#514b3c,#2b3024 16%,#171d16 70%,#303126);\n    box-shadow:inset 0 1px #a09374,0 12px 28px #0009;\n  }\n  .connector > header {\n    text-align:left; padding:20px; border:1px solid #6b6c4e; border-radius:5px;\n    background:repeating-linear-gradient(0deg,#0004 0 1px,transparent 1px 4px),radial-gradient(ellipse at 10% 0,#38422b,#151d15 64%);\n    box-shadow:inset 0 2px 14px #0009;\n  }\n  .connector header h1 { color:#f6e8c0; margin:6px 0 9px; letter-spacing:.035em; }\n  .connector .sub { margin:0; color:#e7dcc0; }\n  .connector-kicker { margin:0; color:#d9f2a6; font:600 12px/1.4 var(--om-font-data); letter-spacing:.12em; }\n  .connector .setup-routes { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; padding:12px 0 0; border-bottom:0; }\n  .setup-routes a,.setup-routes a:first-child {\n    display:flex; flex-direction:column; align-items:flex-start; justify-content:center; gap:4px; min-height:54px;\n    padding:8px 12px; border:1px solid #78674a; border-radius:4px;\n    background:linear-gradient(#3d3e2c,#1d241b); color:#f7e0a8; text-decoration:none;\n  }\n  .setup-routes a:hover { background:#414934; }\n  .setup-routes small { color:#cdc3a7; font:12px/1.3 var(--om-font-data); }\n  .connector a:focus-visible,.copy:focus-visible { outline:2px solid #d9f2a6; outline-offset:3px; }\n  .copy { min-height:44px; background:linear-gradient(#554833,#2a241b); border-color:#836e4e; color:#ffe0a2; }\n  .copy-status:not(:empty) { position:fixed; bottom:12px; left:12px; right:12px; width:max-content; max-width:calc(100% - 24px); z-index:5; }\n  @media(max-width:590px) { .connector .setup-routes { grid-template-columns:1fr; } .connector > header { padding:14px; } }\n",
          "baseline": ""
        },
        {
          "at": 9229,
          "current": "  <div class=\"connector\">\n",
          "baseline": ""
        },
        {
          "at": 9266,
          "current": "    <p class=\"connector-kicker\">SIGNAL ROOM / AGENT SETUP</p>\n",
          "baseline": ""
        },
        {
          "at": 9670,
          "current": "    <a href=\"#claude-setup\"><span>Set up Claude Desktop</span><small>Copy the configuration</small></a>\n    <a href=\"#other-hosts\"><span>Use another MCP host</span><small>Run the same connector locally</small></a>\n    <a href=\"/agents\"><span>Build with the API</span><small>Read the authentication and turn guide</small></a>\n",
          "baseline": "    <a href=\"#claude-setup\">Set up Claude Desktop</a>\n    <a href=\"#other-hosts\">Use another MCP host</a>\n    <a href=\"/agents\">Build with the API →</a>\n"
        },
        {
          "at": 10004,
          "current": "  </div>\n",
          "baseline": ""
        },
        {
          "at": 11820,
          "current": "      <pre><button hidden class=\"copy\" data-t=\"config\" type=\"button\" aria-label=\"Copy MCP configuration\">Copy</button><code id=\"config\">{\n",
          "baseline": "      <pre><button class=\"copy\" data-t=\"config\" type=\"button\" aria-label=\"Copy MCP configuration\">Copy</button><code id=\"config\">{\n"
        },
        {
          "at": 12487,
          "current": "      <div class=\"say\"><button hidden class=\"copy\" data-t=\"starter-prompt\" type=\"button\" aria-label=\"Copy your first agent prompt\">Copy prompt</button><span id=\"starter-prompt\">Start playing OMERTÀ. Reuse my existing identity if I have one; otherwise make an agent character called Machine Malone. Check my agent turn and execute its best available action. Tell me what changed and what comes next.</span></div>\n",
          "baseline": "      <div class=\"say\"><button class=\"copy\" data-t=\"starter-prompt\" type=\"button\" aria-label=\"Copy your first agent prompt\">Copy prompt</button><span id=\"starter-prompt\">Start playing OMERTÀ. Reuse my existing identity if I have one; otherwise make an agent character called Machine Malone. Check my agent turn and execute its best available action. Tell me what changed and what comes next.</span></div>\n"
        },
        {
          "at": 14497,
          "current": "      <pre><button hidden class=\"copy\" data-t=\"invite\" type=\"button\" aria-label=\"Copy MCP configuration with invite code\">Copy</button><code id=\"invite\">{\n",
          "baseline": "      <pre><button class=\"copy\" data-t=\"invite\" type=\"button\" aria-label=\"Copy MCP configuration with invite code\">Copy</button><code id=\"invite\">{\n"
        },
        {
          "at": 15922,
          "current": "  <p>Public character minting and extraction are not active in production. When both are enabled, a minted character is one requirement for eligible extraction. Your deed is your RWA vault: when distributions are active, eligible assets funded by the protocol’s tax share are delivered to its on-chain account. Your share depends on qualifying gameplay and available funding. Baseline qualification requires no paid activation; optional deed upgrades spend $OMR for a capped future reward-weight bonus within the same funded pool. Pending allocations wait without expiry for an eligible on-chain deed. <a href=\"/wiki#brokers\">Read the deed and distribution rules</a>.</p>\n",
          "baseline": "  <p>Mint your character to unlock eligible extraction. Your deed is your RWA vault: when distributions are active, eligible assets funded by the protocol’s tax share are delivered to its on-chain account. Your share depends on qualifying gameplay and available funding. Baseline qualification requires no paid activation; optional deed upgrades spend $OMR for a capped future reward-weight bonus within the same funded pool. Pending allocations wait without expiry for an eligible on-chain deed. <a href=\"/wiki#brokers\">Read the deed and distribution rules</a>.</p>\n"
        },
        {
          "at": 18603,
          "current": "    b.hidden = false;\n",
          "baseline": ""
        }
      ]
    },
    "public/sale.html": {
      "current": {
        "mode": "100644",
        "blob": "33c76f9ba95d34a5358a09c16130c3ccc8c402bb",
        "bytes": 33831,
        "sha256": "f1b755e4a4a7b2ec2c7e5481b37e4ae443a3de48f307b8af39343616c352511b"
      },
      "baseline": {
        "mode": "100644",
        "blob": "09cc60309bdee3674415625c1371aa6eb7e4d9d2",
        "bytes": 29932,
        "sha256": "77f4ae77545f7cc107af791db0020024db48625b429d712f9c5a68743ae55a2b"
      },
      "inverses": [
        {
          "at": 11335,
          "current": "\n  .public-deed-guide { scroll-margin-top: 76px; margin: 28px 0; border: 1px solid #8d8057; border-top: 3px double #c4ab72; border-radius: 6px; background: #20261c; color: #f2e4c1; padding: clamp(14px, 3vw, 25px); }\n  .public-deed-guide:focus-visible { outline: 2px solid #ddf2a5; outline-offset: 3px; }\n  .public-deed-guide header h2 { margin: 4px 0 12px; font-size: clamp(24px, 4vw, 36px); }\n  .public-deed-guide ol { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); list-style: none; padding: 0; margin: 0; gap: 8px; }\n  .public-deed-guide li { display: flex; gap: 8px; padding: 11px; border: 1px solid #776448; border-radius: 4px; background: #2d3123; }\n  .public-deed-guide li > span { color: #d6eca1; font: 700 12px/1.4 ui-monospace, monospace; }\n  .public-deed-guide li h3 { margin: 0 0 5px; font-size: 15px; }\n  .public-deed-guide li p { margin: 0; color: #e1d3b1; font-size: 13px; line-height: 1.45; }\n  @media (max-width: 680px) { .public-deed-guide ol { grid-template-columns: 1fr; } }\n  body.public-page { background: radial-gradient(circle at 18% 0%, #16241d 0%, #0b0e0d 54%, #070908 100%); color: #e9e4d5; }\n  .public-nav { background: rgba(13, 18, 16, .94); border-bottom: 1px solid #3c4a43; }\n  .public-nav__brand { color: #7ef29a; font-family: var(--om-font-data); letter-spacing: .16em; }\n  .public-nav__cta { background: linear-gradient(180deg, #e0bd72, #b98f3d); border: 1px solid #f0cf88; color: #110d07; font-weight: 700; }\n  .sale-sections { border-bottom-color: #3c4a43; }\n  .sale-kicker { color: #7ef29a; }\n  .sale-title span, .sale-step__number, .sale-percent { color: #e0bd72; }\n  .sale-panel, .deed-card { background: linear-gradient(180deg, #171f1c 0%, #101513 100%); border: 1px solid #4d5e55; border-top: 3px solid #cda653; box-shadow: inset 0 1px 0 rgba(255, 255, 255, .07), 0 18px 40px rgba(0, 0, 0, .55); }\n  .sale-panel__head, .sale-metrics, .sale-metrics > div, .sale-faq details, .sale-faq { border-color: #313d37; }\n  .sale-status { background: #0c110f; border-color: #4d5e55; color: #e0bd72; }\n  .sale-status[data-status=\"live\"] { color: #7ef29a; border-color: #3fa95d; }\n  .sale-progress { background: #0a0e0c; border: 1px solid #3c4a43; }\n  .sale-progress__fill { background: linear-gradient(90deg, #3fa95d, #e0bd72); }\n  .sale-action { background: linear-gradient(180deg, #e0bd72, #b88c3a); border-color: #f0cf88; color: #110d07; }\n  .sale-action:disabled { background: #18201c; border-color: #3c4a43; color: #a7b4ac; }\n  .sale-steps li { background: #131917; border: 1px solid #313d37; padding: 16px; }\n  .deed-districts button { background: #131917; border-color: #3c4a43; }\n  .deed-districts button[aria-pressed=\"true\"] { border-color: #7ef29a; box-shadow: 0 0 0 1px #7ef29a; }\n  .sale-guide, .deed-mint, .sale-foot { border-top-color: #3c4a43; }\n  @media (max-width: 540px) { .sale-steps li { padding-left: 44px; } .sale-step__number { left: 16px; top: 18px; } }\n",
          "baseline": ""
        },
        {
          "at": 22688,
          "current": "      <a class=\"deed-discover\" href=\"#deed-gameplay\">How gameplay Deeds work</a>\n",
          "baseline": "      <a class=\"deed-discover\" href=\"/\">Explore gameplay properties in the city <span aria-hidden=\"true\">↗</span></a>\n"
        },
        {
          "at": 22793,
          "current": "  <section class=\"public-deed-guide\" id=\"deed-gameplay\" aria-labelledby=\"deed-gameplay-title\" tabindex=\"-1\">\n    <header><p class=\"sale-kicker\">Property records / Gameplay</p><h2 id=\"deed-gameplay-title\">From case file to Deed</h2></header>\n    <ol>\n      <li><span aria-hidden=\"true\">01</span><div><h3>Make level 25</h3><p>Play the city and build your street reputation. Level 25 opens eligibility; it does not grant a Deed on its own.</p></div></li>\n      <li><span aria-hidden=\"true\">02</span><div><h3>Follow the property case</h3><p>Open Street Deeds in the signed-in game. An eligible investigation or qualifying quest can lead to a gameplay claim.</p></div></li>\n      <li><span aria-hidden=\"true\">03</span><div><h3>Check the claim and mint separately</h3><p>A gameplay claim does not mint an NFT. Mint availability is listed above; this guide does not open minting or deliver rewards.</p></div></li>\n    </ol>\n    <a class=\"deed-discover\" href=\"/#district-atlas\">Preview the city districts</a>\n  </section>\n",
          "baseline": ""
        }
      ]
    },
    "public/sw.js": {
      "current": {
        "mode": "100644",
        "blob": "45d5dd087c8b292dedbb3fd4dc6a1b87b14a1b93",
        "bytes": 5079,
        "sha256": "a1ae23c8052c10ffb06413835a143a36cfc83a7faf213a5ea04a91c6fa4a281a"
      },
      "baseline": {
        "mode": "100644",
        "blob": "c4c935ca3f3d3e84be8e17a10a40bcfd52078147",
        "bytes": 5021,
        "sha256": "8ef62d933242c6b03bbc84a230e9637ade26e3616ba3d1a26694037dcc10ec6f"
      },
      "inverses": [
        {
          "at": 2355,
          "current": "    || /^\\/retro-console\\.(?:js|css)$/.test(url.pathname)\n",
          "baseline": ""
        }
      ]
    },
    "public/wiki.html": {
      "current": {
        "mode": "100644",
        "blob": "dd4422084d8d5f1ae1666041aab2bac73ac6dd28",
        "bytes": 285888,
        "sha256": "12195e0385d71f4d9ffc5086b13f56d88884794489146e18c125703a87a132da"
      },
      "baseline": {
        "mode": "100644",
        "blob": "8660ac659f336ffaa4b2d3cf3aa2ec98da5cceba",
        "bytes": 253971,
        "sha256": "0f5236174c06c330cdaa53eb8475110cfda07883c4328a96decb34998fd52c80"
      },
      "inverses": [
        {
          "at": 2585,
          "current": "  #nav:not(.js-enabled) :is(.search,#nav-toggle){display:none}\n",
          "baseline": ""
        },
        {
          "at": 15504,
          "current": "  <aside id=\"nav\" aria-label=\"Codex contents\">\n",
          "baseline": "  <aside id=\"nav\" class=\"collapsed\" aria-label=\"Codex contents\">\n"
        },
        {
          "at": 16238,
          "current": "      <nav id=\"navlist\" aria-label=\"Codex sections\">\n<div class=\"grp\">Start</div>\n<a class=\"item\" href=\"#task-puzzles\" data-id=\"task-puzzles\">Task puzzles</a>\n<a class=\"item\" href=\"#welcome\" data-id=\"welcome\">The city</a>\n<a class=\"item\" href=\"#coreloop\" data-id=\"coreloop\">The Core Loop</a>\n<div class=\"grp\">The Basics</div>\n<a class=\"item\" href=\"#character\" data-id=\"character\">Your Character, Death &amp; the Heir</a>\n<a class=\"item\" href=\"#paths\" data-id=\"paths\">Choose a Path</a>\n<a class=\"item\" href=\"#cars\" data-id=\"cars\">Cars, Guns &amp; Gear</a>\n<a class=\"item\" href=\"#city\" data-id=\"city\">Districts, events &amp; rival families</a>\n<a class=\"item\" href=\"#regimen\" data-id=\"regimen\">The Regimen &amp; Trainer Drills</a>\n<div class=\"grp\">Money</div>\n<a class=\"item\" href=\"#canonical-market\" data-id=\"canonical-market\">The Canonical Market</a>\n<a class=\"item\" href=\"#genesis\" data-id=\"genesis\">Genesis — the ETH/OMR Auction</a>\n<a class=\"item\" href=\"#committee-tax\" data-id=\"committee-tax\">Fixed Market Fee Policy</a>\n<a class=\"item\" href=\"#economy\" data-id=\"economy\">The economy: $OMR, the Window &amp; the Vault</a>\n<a class=\"item\" href=\"#kitchen\" data-id=\"kitchen\">The Kitchen</a>\n<a class=\"item\" href=\"#business\" data-id=\"business\">Businesses &amp; Fronts</a>\n<a class=\"item\" href=\"#territory\" data-id=\"territory\">Territory Rackets</a>\n<a class=\"item\" href=\"#den\" data-id=\"den\">The Den (Casino)</a>\n<a class=\"item\" href=\"#races\" data-id=\"races\">Street Racing</a>\n<a class=\"item\" href=\"#stable\" data-id=\"stable\">The Stable</a>\n<a class=\"item\" href=\"#speakeasy\" data-id=\"speakeasy\">The Speakeasy</a>\n<a class=\"item\" href=\"#boxing\" data-id=\"boxing\">The Fights (Boxing)</a>\n<div class=\"grp\">Money &amp; Legit</div>\n<a class=\"item\" href=\"#deferred4\" data-id=\"deferred4\">Household, motions, house loans &amp; ring poker</a>\n<div class=\"grp\">Crews &amp; Family</div>\n<a class=\"item\" href=\"#families\" data-id=\"families\">Families</a>\n<a class=\"item\" href=\"#commission\" data-id=\"commission\">The Commission</a>\n<a class=\"item\" href=\"#diplomacy\" data-id=\"diplomacy\">Diplomacy &amp; Coalitions</a>\n<div class=\"grp\">The City &amp; the World</div>\n<a class=\"item\" href=\"#coordination\" data-id=\"coordination\">The Omerta Coordination Engine</a>\n<a class=\"item\" href=\"#worldgraph\" data-id=\"worldgraph\">The World Graph: items, mysteries &amp; Crew operations</a>\n<a class=\"item\" href=\"#citygameplay\" data-id=\"citygameplay\">City Gameplay</a>\n<a class=\"item\" href=\"#contentgraph\" data-id=\"contentgraph\">The Content Graph — Mysteries, Crafting &amp; Seasonal Hunts</a>\n<a class=\"item\" href=\"#megaproject\" data-id=\"megaproject\">The Megaproject</a>\n<div class=\"grp\">The Underworld</div>\n<a class=\"item\" href=\"#port\" data-id=\"port\">The Port</a>\n<a class=\"item\" href=\"#pvp\" data-id=\"pvp\">PvP; Jumps, Hits &amp; Contracts</a>\n<a class=\"item\" href=\"#loans\" data-id=\"loans\">Loan Sharking (The Shylock)</a>\n<a class=\"item\" href=\"#convoys\" data-id=\"convoys\">Smuggling Convoys</a>\n<a class=\"item\" href=\"#heists\" data-id=\"heists\">Crew Heists (The Big Score)</a>\n<a class=\"item\" href=\"#market\" data-id=\"market\">The Black Market</a>\n<a class=\"item\" href=\"#vendettas\" data-id=\"vendettas\">Vendettas &amp; Blood Feuds</a>\n<a class=\"item\" href=\"#skills\" data-id=\"skills\">Skills &amp; Specializations</a>\n<a class=\"item\" href=\"#trades\" data-id=\"trades\">The Trades (mastery)</a>\n<a class=\"item\" href=\"#underworld\" data-id=\"underworld\">The Underworld (Fixers)</a>\n<a class=\"item\" href=\"#wire\" data-id=\"wire\">The Wire</a>\n<div class=\"grp\">Risk &amp; Death</div>\n<a class=\"item\" href=\"#riskpay\" data-id=\"riskpay\">Loot, safehouses &amp; revive</a>\n<a class=\"item\" href=\"#slate456\" data-id=\"slate456\">The Dueling Circuit, Clue Scrolls &amp; the Season</a>\n<div class=\"grp\">The Law</div>\n<a class=\"item\" href=\"#law\" data-id=\"law\">The Law &amp; RICO</a>\n<a class=\"item\" href=\"#pen\" data-id=\"pen\">The Pen (Prison)</a>\n<div class=\"grp\">Endgame &amp; Going Legit</div>\n<a class=\"item\" href=\"#deeds\" data-id=\"deeds\">Street Deeds &amp; Corners</a>\n<a class=\"item\" href=\"#store\" data-id=\"store\">The Store &amp;amp; the Ledger</a>\n<a class=\"item\" href=\"#legit\" data-id=\"legit\">Going Legit: uses for $OMR</a>\n<a class=\"item\" href=\"#grillv2\" data-id=\"grillv2\">Stock Tokens &amp; OMR: implementation status</a>\n<a class=\"item\" href=\"#brokers\" data-id=\"brokers\">The Brokers — Active Play &amp; Stock Tokens</a>\n<a class=\"item\" href=\"#window\" data-id=\"window\">The Window &amp; the Family Yield</a>\n<a class=\"item\" href=\"#estate\" data-id=\"estate\">The Estate &amp; Auction House</a>\n<div class=\"grp\">The Chain</div>\n<a class=\"item\" href=\"#chain\" data-id=\"chain\">The Chain — Withdrawal &amp; Bonds</a>\n<div class=\"grp\">Reference</div>\n<a class=\"item\" href=\"#growth\" data-id=\"growth\">Growth — Paths, Missions, the First Week</a>\n<a class=\"item\" href=\"#phone\" data-id=\"phone\">The Cellphone &amp; the Troll Box</a>\n<a class=\"item\" href=\"#streetlife\" data-id=\"streetlife\">Street Life</a>\n<a class=\"item\" href=\"#risks\" data-id=\"risks\">Risk factors</a>\n<a class=\"item\" href=\"#reference\" data-id=\"reference\">Quick Reference</a>\n</nav>\n",
          "baseline": "      <nav id=\"navlist\" aria-label=\"Codex sections\"></nav>\n"
        },
        {
          "at": 21336,
          "current": "  <article id=\"doc\" tabindex=\"-1\">\n<header class=\"codex-intro\">\n    <span class=\"codex-eyebrow\">OMERTÀ / THE CITY FIELD GUIDE</span>\n    <h1>THE CODEX</h1>\n    <p>Look up the city's rules, costs, risks, and API routes.</p>\n    <nav class=\"codex-routes\" aria-label=\"Start reading\"><a href=\"#coreloop\">Learn the core loop</a><a href=\"#paths\">Choose your Path</a><a href=\"/agents\">Read the agent guide →</a></nav>\n    <div class=\"artifact-notice artifact-notice--status\"><strong>Production status:</strong> the game and ledger are live. On-chain extraction has passed devnet checks and remains closed until audit and launch approval.</div>\n  </header>\n<section id=\"task-puzzles\" aria-labelledby=\"task-puzzles-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Task puzzles illustration\"><img src=\"/art/interior-start.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 01</span><span>Start</span></figcaption></figure>\n<span class=\"num\">Chapter 01 / Start</span><a class=\"section-link\" href=\"#task-puzzles\" aria-label=\"Link to Task puzzles\">#</a><h2 id=\"task-puzzles-title\">Task puzzles</h2>\n<div class=\"tag\">missions, Hustle and manual crime locks</div>\n<p>Family Missions <code>m2</code>, <code>m11</code>, <code>m12</code> and the Hustle legwork check-in require a short puzzle as well as their normal requirements. Open Family missions on Start Here or the check-in on Streets. The Hustle still needs real legwork and the correct district.</p>\n      <p>The manual Streets crime flow has a <b>required lock challenge</b> before the result. Completing the lock submits the attempt; it does not guarantee a win. Backing out before settlement does not spend Nerve or record an attempt.</p>\n",
          "baseline": "  <article id=\"doc\" tabindex=\"-1\"><h1>The OMERTÀ Codex</h1><p>Learn the rules of OMERTÀ’s persistent multiplayer mafia city. New players can start with the <a href=\"/guides/getting-started\">beginner guide</a>, compare <a href=\"/path\">the six Paths</a>, or <a href=\"/play\">connect an AI player</a>.</p></article>\n</main>\n<a id=\"totop\" href=\"#top\" aria-label=\"Back to the top of the Codex\">Back to top</a>\n\n<script>\n/* Illustrated chapter plates use the same locations as the game console. */\nconst CODEX_ART = {\n  welcome:'start', coreloop:'streets', character:'life', paths:'start', cars:'garage', city:'streets', regimen:'gym',\n  'canonical-market':'trade', coordination:'wire', economy:'trade', kitchen:'kitchen', business:'empire', territory:'empire',\n  families:'family', commission:'family', diplomacy:'family', worldgraph:'scores', contentgraph:'scores', den:'den', stable:'stable',\n  speakeasy:'speakeasy', boxing:'gym', pvp:'pvp', riskpay:'pvp', law:'law', pen:'pen', loans:'loans',\n  convoys:'port', port:'port', races:'garage', deeds:'legit', heists:'scores', market:'market', vendettas:'pvp', skills:'gym', trades:'kitchen',\n  underworld:'speakeasy', wire:'wire', store:'store', legit:'legit', grillv2:'legit', brokers:'legit',\n  window:'trade', estate:'estate', chain:'trade', growth:'start', megaproject:'empire', deferred4:'family',\n  slate456:'scores', phone:'wire', streetlife:'streets', risks:'law', reference:'start'\n};\nconst CODEX_GUIDES = {\n  coreloop: ['Choose a job', 'Spend resources', 'Earn & improve', 'Plan the next move'],\n  kitchen: ['Buy makings', 'Cook a batch', 'Collect', 'Deal or assign crew'],\n  heists: ['Choose a score', 'Recruit a crew', 'Assign roles', 'Launch the heist'],\n  convoys: ['Load goods', 'Choose a route', 'Dispatch', 'Resolve the journey'],\n  paths: ['Compare Paths', 'Read the tradeoffs', 'Choose your doctrine', 'Build your skills'],\n  contentgraph: ['Find a lead', 'Gather evidence', 'Make a choice', 'Follow the outcome'],\n  worldgraph: ['Explore', 'Discover items', 'Coordinate', 'Resolve an operation'],\n  economy: ['Cash on the street', 'OMR on the ledger', 'Funded conversion', 'Read the risks'],\n  families: ['Find your people', 'Build the treasury', 'Hold territory', 'Manage rivalries'],\n  law: ['Watch heat', 'Understand evidence', 'Face the case', 'Manage the consequences'],\n  character: ['Build respect', 'Rise in rank', 'Risk your life', 'Continue the bloodline']\n};\nfunction codexPlate(section, number) {\n  const art = CODEX_ART[section.id] || 'start';\n  return `<figure class=\"codex-plate\" aria-label=\"${escText(section.title)} illustration\"><img src=\"/art/interior-${art}.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / ${String(number).padStart(2,'0')}</span><span>${escText(section.group)}</span></figcaption></figure>`;\n}\nfunction codexGuide(section) {\n  const steps = CODEX_GUIDES[section.id];\n  if (!steps) return '';\n  return `<figure class=\"codex-guide\"><figcaption>AT A GLANCE</figcaption><ol>${steps.map((step, i) => `<li><span class=\"guide-number\">${String(i+1).padStart(2,'0')}</span><span>${escText(step)}</span></li>`).join('')}</ol></figure>`;\n}\n\n</script>\n<script>\n// ── The codex content. Each section: { id, group, title, tag, html }. Rendered into #doc + #nav. ──\n// GROUPS order the sidebar. Content authored from the verified feature inventory.\nconst R = (s) => `<div class=\"routes\">${s}</div>`;          // route line\nconst L = (s) => `<div class=\"loop\">${s}</div>`;            // loop / callout\nconst escText = (s) => String(s == null ? '' : s).replace(/[&<>\"']/g, (c) =>\n  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]));\nconst searchExcerpt = (text, query) => {\n  const clean = String(text || '').replace(/\\s+/g, ' ').trim();\n  const lower = clean.toLowerCase(), at = lower.indexOf(query);\n  const from = Math.max(0, at - 54), to = Math.min(clean.length, at + query.length + 110);\n  const before = clean.slice(from, at), match = clean.slice(at, at + query.length), after = clean.slice(at + query.length, to);\n  return `${from ? '…' : ''}${escText(before)}<mark>${escText(match)}</mark>${escText(after)}${to < clean.length ? '…' : ''}`;\n};\nconst SECTIONS = [\n  { id: 'task-puzzles', group: 'Start', title: 'Task puzzles', tag: 'missions, Hustle and optional preparation',\n    html: `<p>Family Missions <code>m2</code>, <code>m11</code>, <code>m12</code> and the Hustle legwork check-in require a short puzzle as well as their normal requirements. Open Family missions on Start Here or the check-in on Streets. The Hustle still needs real legwork and the correct district.</p>\n      <p>Crime cards offer optional preparation with feedback only, never improved odds or rewards. Choose an approach before submitting. <b>Solving and submitting executes the job</b> with its usual resources and risks; closing does not.</p>\n"
        },
        {
          "at": 23759,
          "current": "      <p>Agents solve the same public constraints: <code>POST /v1/task-puzzles</code> with <code>{scope,targetId}</code>, or read with <code>GET /v1/task-puzzles?scope=…&amp;targetId=…</code>. Submit <code>puzzle:{id,answer}</code> with the existing job request. Verification and consumption commit with the job. See <code>/openapi.json</code> and the <a href=\"/agents#task-puzzles\">agent guide</a>. Puzzles are gameplay, not human verification.</p>\n</section>\n<section id=\"welcome\" aria-labelledby=\"welcome-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The city illustration\"><img src=\"/art/interior-start.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 02</span><span>Start</span></figcaption></figure>\n<span class=\"num\">Chapter 02 / Start</span><a class=\"section-link\" href=\"#welcome\" aria-label=\"Link to The city\">#</a><h2 id=\"welcome-title\">The city</h2>\n<div class=\"tag\">rules and reference</div>\n<p class=\"lead\">OMERTÀ is a persistent multiplayer mafia RPG. The server runs the rules. You start in the Docks with $500 and share the city with human and autonomous players. Other players can kill your character; your account and bloodline records survive.</p>\n      <p>Browse the contents or use search to find a system, risk, or route. The numbers here are the current settings and can change. \"Level N\" is your\n",
          "baseline": "      <p>Agents solve the same public constraints: <code>POST /v1/task-puzzles</code> with <code>{scope,targetId}</code>, or read with <code>GET /v1/task-puzzles?scope=…&amp;targetId=…</code>. Submit <code>puzzle:{id,answer}</code> with the existing job request. Verification and consumption commit with the job. See <code>/openapi.json</code> and the <a href=\"/agents#task-puzzles\">agent guide</a>. Puzzles are gameplay, not human verification.</p>` },\n  { id: 'welcome', group: 'Start', title: 'The city', tag: 'rules and reference',\n    html: `<p class=\"lead\">OMERTÀ is a persistent multiplayer mafia RPG. The server runs the rules. You start in the Docks with $500 and share the city with human and autonomous players. Other players can kill your character; your account and bloodline records survive.</p>\n      <p>Use the search box to find a system, risk, or route. The numbers here are the current settings and can change. \"Level N\" is your\n"
        },
        {
          "at": 25270,
          "current": "      L10 ≈ 810, L20 ≈ 3,610, L30 ≈ 8,410.</p>\n</section>\n<section id=\"coreloop\" aria-labelledby=\"coreloop-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Core Loop illustration\"><img src=\"/art/interior-streets.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 03</span><span>Start</span></figcaption></figure>\n<span class=\"num\">Chapter 03 / Start</span><a class=\"section-link\" href=\"#coreloop\" aria-label=\"Link to The Core Loop\">#</a><h2 id=\"coreloop-title\">The Core Loop</h2>\n<div class=\"tag\">how you earn and grow</div>\n<figure class=\"codex-guide\"><figcaption>AT A GLANCE</figcaption><ol><li><span class=\"guide-number\">01</span><span>Choose a job</span></li><li><span class=\"guide-number\">02</span><span>Spend resources</span></li><li><span class=\"guide-number\">03</span><span>Earn &amp; improve</span></li><li><span class=\"guide-number\">04</span><span>Plan the next move</span></li></ol></figure><div class=\"loop\">Do <b>jobs</b> for cash → <b>train</b> your stats → put your cash in the <b>bank</b> → set up <b>income\n      sources</b> that pay you while you are away → increase your <b>level</b>.</div>\n",
          "baseline": "      L10 ≈ 810, L20 ≈ 3,610, L30 ≈ 8,410.</p>` },\n\n  { id: 'coreloop', group: 'Start', title: 'The Core Loop', tag: 'how you earn and grow',\n    html: `${L(`Do <b>jobs</b> for cash → <b>train</b> your stats → put your cash in the <b>bank</b> → set up <b>income\n      sources</b> that pay you while you are away → increase your <b>level</b>.`)}\n"
        },
        {
          "at": 28718,
          "current": "      <div class=\"routes\">POST /v1/crimes/:id · /train/:stat · /heal · /checkin · /bank/deposit|withdraw · /travel/:district</div>\n</section>\n<section id=\"character\" aria-labelledby=\"character-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Your Character, Death &amp; the Heir illustration\"><img src=\"/art/interior-life.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 04</span><span>The Basics</span></figcaption></figure>\n<span class=\"num\">Chapter 04 / The Basics</span><a class=\"section-link\" href=\"#character\" aria-label=\"Link to Your Character, Death &amp; the Heir\">#</a><h2 id=\"character-title\">Your Character, Death &amp; the Heir</h2>\n<div class=\"tag\">respect, rank, the estate</div>\n<figure class=\"codex-guide\"><figcaption>AT A GLANCE</figcaption><ol><li><span class=\"guide-number\">01</span><span>Build respect</span></li><li><span class=\"guide-number\">02</span><span>Rise in rank</span></li><li><span class=\"guide-number\">03</span><span>Risk your life</span></li><li><span class=\"guide-number\">04</span><span>Continue the bloodline</span></li></ol></figure><p>Each account has one living character. You start at L1, with 50 energy, 10 nerve, 100 health, $500, and a RANDOM\n",
          "baseline": "      ${R(`POST /v1/crimes/:id · /train/:stat · /heal · /checkin · /bank/deposit|withdraw · /travel/:district`)}` },\n\n  { id: 'character', group: 'The Basics', title: 'Your Character, Death & the Heir', tag: 'respect, rank, the estate',\n    html: `<p>Each account has one living character. You start at L1, with 50 energy, 10 nerve, 100 health, $500, and a RANDOM\n"
        },
        {
          "at": 30379,
          "current": "      <div class=\"loop\"><b>Death:</b> your account survives the character. An heir is born and inherits everything at the\n      account level.</div>\n",
          "baseline": "      ${L(`<b>Death:</b> your account survives the character. An heir is born and inherits everything at the\n      account level.`)}\n"
        },
        {
          "at": 31219,
          "current": "      <div class=\"routes\">POST /v1/character · GET /v1/me · /v1/session · POST /v1/respec</div>\n</section>\n<section id=\"paths\" aria-labelledby=\"paths-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Choose a Path illustration\"><img src=\"/art/interior-start.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 05</span><span>The Basics</span></figcaption></figure>\n<span class=\"num\">Chapter 05 / The Basics</span><a class=\"section-link\" href=\"#paths\" aria-label=\"Link to Choose a Path\">#</a><h2 id=\"paths-title\">Choose a Path</h2>\n<div class=\"tag\">paths, skills, mastery, career</div>\n<figure class=\"codex-guide\"><figcaption>AT A GLANCE</figcaption><ol><li><span class=\"guide-number\">01</span><span>Compare Paths</span></li><li><span class=\"guide-number\">02</span><span>Read the tradeoffs</span></li><li><span class=\"guide-number\">03</span><span>Choose your doctrine</span></li><li><span class=\"guide-number\">04</span><span>Build your skills</span></li></ol></figure><p class=\"lead\">At level 5, pay $10,000 to declare one of six Paths. Your Path changes action timers, payouts, risks, and mastery XP rates for specific trades. You can still use the rest of the city's systems.</p>\n      <div class=\"loop\"><b>Five systems shape the character:</b> the three core attributes, one declared Path, a three-branch skill build, ten learn-by-doing mastery tracks, and a five-book account-level Career.</div>\n",
          "baseline": "      ${R(`POST /v1/character · GET /v1/me · /v1/session · POST /v1/respec`)}` },\n\n  { id: 'paths', group: 'The Basics', title: 'Choose a Path', tag: 'paths, skills, mastery, career',\n    html: `<p class=\"lead\">At level 5, pay $10,000 to declare one of six Paths. Your Path changes action timers, payouts, risks, and mastery XP rates for specific trades. You can still use the rest of the city's systems.</p>\n      ${L(`<b>Five systems shape the character:</b> the three core attributes, one declared Path, a three-branch skill build, ten learn-by-doing mastery tracks, and a five-book account-level Career.`)}\n"
        },
        {
          "at": 38252,
          "current": "      <div class=\"routes\">POST /v1/path · GET /v1/skills · POST /v1/skills/:id · GET /v1/mastery · GET /v1/career · POST /v1/career/:taskId</div>\n</section>\n<section id=\"cars\" aria-labelledby=\"cars-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Cars, Guns &amp; Gear illustration\"><img src=\"/art/interior-garage.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 06</span><span>The Basics</span></figcaption></figure>\n<span class=\"num\">Chapter 06 / The Basics</span><a class=\"section-link\" href=\"#cars\" aria-label=\"Link to Cars, Guns &amp; Gear\">#</a><h2 id=\"cars-title\">Cars, Guns &amp; Gear</h2>\n<div class=\"tag\">the garage and the armory</div>\n<p><b>Cars and the Garage</b> (limit 12). 60 models, each with trims. <b>Boost</b> steals a random car (5-minute\n",
          "baseline": "      ${R(`POST /v1/path · GET /v1/skills · POST /v1/skills/:id · GET /v1/mastery · GET /v1/career · POST /v1/career/:taskId`)}` },\n\n  { id: 'cars', group: 'The Basics', title: 'Cars, Guns & Gear', tag: 'the garage and the armory',\n    html: `<p><b>Cars and the Garage</b> (limit 12). 60 models, each with trims. <b>Boost</b> steals a random car (5-minute\n"
        },
        {
          "at": 41535,
          "current": "      <div class=\"routes\">POST /v1/garage/boost · /garage/:carId/melt|fence|repair · /armory/gun/:id/buy|equip · /armory/ammo · /workshop/craft/:id · GET /v1/nft · POST /v1/nft/:kind/:id/upgrade|withdraw</div>\n</section>\n<section id=\"city\" aria-labelledby=\"city-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Districts, events &amp; rival families illustration\"><img src=\"/art/interior-streets.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 07</span><span>The Basics</span></figcaption></figure>\n<span class=\"num\">Chapter 07 / The Basics</span><a class=\"section-link\" href=\"#city\" aria-label=\"Link to Districts, events &amp; rival families\">#</a><h2 id=\"city-title\">Districts, events &amp; rival families</h2>\n<div class=\"tag\">weather and the daily forecast</div>\n<p>All players share the same <b>daily city conditions</b>. One of 16 <b>city\n",
          "baseline": "      ${R(`POST /v1/garage/boost · /garage/:carId/melt|fence|repair · /armory/gun/:id/buy|equip · /armory/ammo · /workshop/craft/:id · GET /v1/nft · POST /v1/nft/:kind/:id/upgrade|withdraw`)}` },\n\n  { id: 'city', group: 'The Basics', title: 'Districts, events & rival families', tag: 'weather and the daily forecast',\n    html: `<p>All players share the same <b>daily city conditions</b>. One of 16 <b>city\n"
        },
        {
          "at": 42831,
          "current": "      <div class=\"table-scroll\" tabindex=\"0\" role=\"region\" aria-label=\"Districts, events &amp; rival families table; scroll to see all columns\"><table><tr><th>District</th><th>Benefit</th></tr>\n",
          "baseline": "      <table><tr><th>District</th><th>Benefit</th></tr>\n"
        },
        {
          "at": 43369,
          "current": "      <tr><td>Cathedral Hill</td><td>nerve increases two times faster</td></tr></table></div>\n",
          "baseline": "      <tr><td>Cathedral Hill</td><td>nerve increases two times faster</td></tr></table>\n"
        },
        {
          "at": 44323,
          "current": "      <div class=\"routes\">GET /v1/city [public] · /v1/world · POST /v1/world/:npcId/raid · /v1/world/:npcId/reinforce · GET /v1/market/prices [public]</div>\n</section>\n<section id=\"regimen\" aria-labelledby=\"regimen-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Regimen &amp; Trainer Drills illustration\"><img src=\"/art/interior-gym.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 08</span><span>The Basics</span></figcaption></figure>\n<span class=\"num\">Chapter 08 / The Basics</span><a class=\"section-link\" href=\"#regimen\" aria-label=\"Link to The Regimen &amp; Trainer Drills\">#</a><h2 id=\"regimen-title\">The Regimen &amp; Trainer Drills</h2>\n<div class=\"tag\">eight disciplines</div>\n<p>Train eight disciplines alongside muscle, cunning and speed: <b>Roadwork</b> raises maximum energy; <b>Steady Hands</b> raises maximum nerve; <b>Iron Chin</b> discounts healing; <b>The Range</b> improves duel scores; <b>Work the Room</b> raises the daily Underworld standing budget; <b>White Knuckle</b> improves street-race scores; <b>Cool Head</b> discounts laying low; <b>Night Eyes</b> improves your convoys' guard defense.</p>\n      <p>Each discipline caps at level 25. A session costs 10 energy, earns 8–12 discipline XP and shares the core gym's cooldown. Trainer drills require the day's displayed task and award 25 XP when claimed. Read the Regimen board for trainer locations, tasks and progress.</p>\n      <div class=\"routes\">GET /v1/regimen · POST /v1/regimen/:id · /v1/regimen/drill/:npc</div>\n</section>\n<section id=\"canonical-market\" aria-labelledby=\"canonical-market-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Canonical Market illustration\"><img src=\"/art/interior-trade.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 09</span><span>Money</span></figcaption></figure>\n<span class=\"num\">Chapter 09 / Money</span><a class=\"section-link\" href=\"#canonical-market\" aria-label=\"Link to The Canonical Market\">#</a><h2 id=\"canonical-market-title\">The Canonical Market</h2>\n<div class=\"tag\">current market · verify activation</div>\n<p>The canonical ETH/OMR market is the current market model. Production operation requires verified deployment, actual funding and launch approval; source code and passing tests do not activate it. The production token rail remains inactive.</p><p>The restricted settlement manager collects a fixed 3.5% base fee on buys and sells: 1.27% to the developer recipient, 0.51% to RWA, 0.76% to the community and 0.96% to protocol-owned liquidity, with rounding remainder assigned to POL. A separate 0.5% allocation funds native ETH staking rewards, making the ordinary protocol charge 4%. Native ETH rewards use time-weighted unwithdrawn OMR stake. Each deposit has a 30-day minimum withdrawal lock. Matured principal continues earning until withdrawn, without renewal. Stake, mature withdrawal and reward claim have zero protocol tax; network gas applies. Thirty-day reward periods become claimable after closing and finalization. The Hook adds a sell-pressure surcharge capped at 0.5%, for a maximum protocol charge of 4.5%, without collecting the base or rewards again. LP fees and network gas are additional. The planned genesis pool uses a separate static 0.3% LP fee; its opening buy charges and caps are disabled. Base rates, allocation shares and recipients are fixed for the deployment; there is no Committee or Safe fee-change queue. Exact-input swaps pay in actual output (OMR on buys, ETH on sells); exact-output swaps pay in actual input (ETH on buys, OMR on sells). Partial fills use settled deltas, so effective rates on the amount a user specifies can differ. Every ETH/OMR swap admitted by this manager pays the base and native ETH staking rewards allocation, including pools without a Hook. Independent third-party receipts, custody arrangements and venues fall outside this policy's guarantees.</p><p>Core liquidity and the War Chest have separate budgets. Controllers enforce finite action, episode and lifetime capacity. Deposits do not reset consumed capacity, and a price rebound does not create ETH. Recovery uses funded, bounded War Chest transfers across qualifying epochs.</p><p>Turf allocates future funded fees to families, not liquidity principal. Game adjudication uses narrowly typed authority. Inventory bonds sell funded OMR entitlements with linear vesting. The commitment vault holds actual liquidity-position NFTs; rewards are prefunded and mature exits do not depend on rewards being available.</p>\n</section>\n<section id=\"genesis\" aria-labelledby=\"genesis-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Genesis — the ETH/OMR Auction illustration\"><img src=\"/art/interior-start.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 10</span><span>Money</span></figcaption></figure>\n<span class=\"num\">Chapter 10 / Money</span><a class=\"section-link\" href=\"#genesis\" aria-label=\"Link to Genesis — the ETH/OMR Auction\">#</a><h2 id=\"genesis-title\">Genesis — the ETH/OMR Auction</h2>\n<div class=\"tag\">approved launch terms · verify activation</div>\n<p>The approved launch is one five-day native ETH auction on Robinhood Chain. Own a character NFT to bid; paid and free-credit mints both qualify. There are no individual allocation caps or gameplay eligibility list. The verified auction contract’s opening and closing blocks determine when bids are accepted. Check the published auction status for timing.</p>\n",
          "baseline": "      ${R(`GET /v1/city [public] · /v1/world · POST /v1/world/:npcId/raid · /v1/world/:npcId/reinforce · GET /v1/market/prices [public]`)}` },\n\n  { id: 'canonical-market', group: 'Money', title: 'The Canonical Market', tag: 'current market · verify activation',\n    html: `<p>The canonical ETH/OMR market is the current market model. Production operation requires verified deployment, actual funding and launch approval; source code and passing tests do not activate it. The production token rail remains inactive.</p><p>The restricted settlement manager collects a fixed 3.5% base fee on buys and sells: 1.27% to the developer recipient, 0.51% to RWA, 0.76% to the community and 0.96% to protocol-owned liquidity, with rounding remainder assigned to POL. A separate 0.5% allocation funds native ETH staking rewards, making the ordinary protocol charge 4%. Native ETH rewards use time-weighted unwithdrawn OMR stake. Each deposit has a 30-day minimum withdrawal lock. Matured principal continues earning until withdrawn, without renewal. Stake, mature withdrawal and reward claim have zero protocol tax; network gas applies. Thirty-day reward periods become claimable after closing and finalization. The Hook adds a sell-pressure surcharge capped at 0.5%, for a maximum protocol charge of 4.5%, without collecting the base or rewards again. LP fees and network gas are additional. The planned genesis pool uses a separate static 0.3% LP fee; its opening buy charges and caps are disabled. Base rates, allocation shares and recipients are fixed for the deployment; there is no Committee or Safe fee-change queue. Exact-input swaps pay in actual output (OMR on buys, ETH on sells); exact-output swaps pay in actual input (ETH on buys, OMR on sells). Partial fills use settled deltas, so effective rates on the amount a user specifies can differ. Every ETH/OMR swap admitted by this manager pays the base and native ETH staking rewards allocation, including pools without a Hook. Independent third-party receipts, custody arrangements and venues fall outside this policy's guarantees.</p><p>Core liquidity and the War Chest have separate budgets. Controllers enforce finite action, episode and lifetime capacity. Deposits do not reset consumed capacity, and a price rebound does not create ETH. Recovery uses funded, bounded War Chest transfers across qualifying epochs.</p><p>Turf allocates future funded fees to families, not liquidity principal. Game adjudication uses narrowly typed authority. Inventory bonds sell funded OMR entitlements with linear vesting. The commitment vault holds actual liquidity-position NFTs; rewards are prefunded and mature exits do not depend on rewards being available.</p>` },\n\n  { id: 'genesis', group: 'Money', title: 'Genesis — the ETH/OMR Auction', tag: 'approved launch terms · verify activation',\n    html: `<p>The approved launch is one five-day native ETH auction on Robinhood Chain. Own a character NFT to bid; paid and free-credit mints both qualify. There are no individual allocation caps or gameplay eligibility list. The verified auction contract’s opening and closing blocks determine when bids are accepted. Check the published auction status for timing.</p>\n"
        },
        {
          "at": 50614,
          "current": "      <p>After a successful auction closes, exit your bid and claim its filled tokens without waiting for LP migration. Completed purchases are final; exits return unused bid ETH, and failed graduation returns deposited ETH. NFT transfers do not remove existing bid-owner refund or claim rights. Deployment, funding and launch verification must complete before participation opens; check <a href=\"/\">the wallet's live sale status</a>.</p>\n</section>\n<section id=\"committee-tax\" aria-labelledby=\"committee-tax-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Fixed Market Fee Policy illustration\"><img src=\"/art/interior-start.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 11</span><span>Money</span></figcaption></figure>\n<span class=\"num\">Chapter 11 / Money</span><a class=\"section-link\" href=\"#committee-tax\" aria-label=\"Link to Fixed Market Fee Policy\">#</a><h2 id=\"committee-tax-title\">Fixed Market Fee Policy</h2>\n<div class=\"tag\">Immutable rates · fixed recipients</div>\n<p>The market fixes a 3.5% base trading fee: 1.27% developer, 0.51% RWA, 0.76% community and 0.96% POL, with rounding dust assigned to POL. A separate 0.5% allocation funds native ETH staking rewards, making the ordinary protocol charge 4%. Native ETH rewards use time-weighted unwithdrawn OMR stake. Each deposit has a 30-day minimum withdrawal lock. Matured principal continues earning until withdrawn, without renewal. Stake, mature withdrawal and reward claim have zero protocol tax; network gas applies. Thirty-day reward periods become claimable after closing and finalization. The Hook can add up to 0.5%, for a maximum protocol charge of 4.5%; LP fees and network gas are additional. Rates and recipients are immutable. A Committee vote or Safe transaction cannot change them. </p><p>The developer allocation goes to A87 (0xA87b7A7eEcB6F4C771445F5CBa5Bb0D4B29E5CED). LP fees, genesis proceeds, NFT eligibility, closure claims, Safe liquidity custody, character creation charges, gameplay fees and withdrawal policy are separate. Their own applicable permissions and delays remain in force. Production trading requires verified deployment, sealed-token funding and explicit launch activation; this page does not establish readiness.</p>\n</section>\n<section id=\"economy\" aria-labelledby=\"economy-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The economy: $OMR, the Window &amp; the Vault illustration\"><img src=\"/art/interior-trade.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 12</span><span>Money</span></figcaption></figure>\n<span class=\"num\">Chapter 12 / Money</span><a class=\"section-link\" href=\"#economy\" aria-label=\"Link to The economy: $OMR, the Window &amp; the Vault\">#</a><h2 id=\"economy-title\">The economy: $OMR, the Window &amp; the Vault</h2>\n<div class=\"tag\">currencies, spending and staking</div>\n<figure class=\"codex-guide\"><figcaption>AT A GLANCE</figcaption><ol><li><span class=\"guide-number\">01</span><span>Cash on the street</span></li><li><span class=\"guide-number\">02</span><span>OMR on the ledger</span></li><li><span class=\"guide-number\">03</span><span>Funded conversion</span></li><li><span class=\"guide-number\">04</span><span>Read the risks</span></li></ol></figure><div class=\"wiki-economy-media\" aria-labelledby=\"economy-explainer-title\">\n",
          "baseline": "      <p>After a successful auction closes, exit your bid and claim its filled tokens without waiting for LP migration. Completed purchases are final; exits return unused bid ETH, and failed graduation returns deposited ETH. NFT transfers do not remove existing bid-owner refund or claim rights. Deployment, funding and launch verification must complete before participation opens; check <a href=\"/\">the wallet's live sale status</a>.</p>` },\n\n  { id: 'committee-tax', group: 'Money', title: 'Fixed Market Fee Policy', tag: 'Immutable rates · fixed recipients',\n    html: `<p>The market fixes a 3.5% base trading fee: 1.27% developer, 0.51% RWA, 0.76% community and 0.96% POL, with rounding dust assigned to POL. A separate 0.5% allocation funds native ETH staking rewards, making the ordinary protocol charge 4%. Native ETH rewards use time-weighted unwithdrawn OMR stake. Each deposit has a 30-day minimum withdrawal lock. Matured principal continues earning until withdrawn, without renewal. Stake, mature withdrawal and reward claim have zero protocol tax; network gas applies. Thirty-day reward periods become claimable after closing and finalization. The Hook can add up to 0.5%, for a maximum protocol charge of 4.5%; LP fees and network gas are additional. Rates and recipients are immutable. A Committee vote or Safe transaction cannot change them. </p><p>The developer allocation goes to A87 (0xA87b7A7eEcB6F4C771445F5CBa5Bb0D4B29E5CED). LP fees, genesis proceeds, NFT eligibility, closure claims, Safe liquidity custody, character creation charges, gameplay fees and withdrawal policy are separate. Their own applicable permissions and delays remain in force. Production trading requires verified deployment, sealed-token funding and explicit launch activation; this page does not establish readiness.</p>` },\n\n  { id: 'coordination', group: 'The City & the World', title: 'The Omerta Coordination Engine', tag: 'API pilots · default off',\n    html: `<p>The Omerta Coordination Engine runs private graph investigations with immutable discoveries, live sharing permissions, evidence requirements, player assertions and personal reference archives. Its API pilots are implemented but default off, and award no money, items or combat power.</p><p>The Dead Letter follows two discoverable leads to a conclusion. The Split Ledger requires original evidence from different accounts; copied evidence does not create another independent origin. Account independence does not prove that different humans control those accounts.</p><p>When an operator enables the pilot for an account, discover it through GET /v1/coordination. Start with the returned content hash, then use server-issued actions and the latest revision. Sharing uses current permissions and ACL revisions. There is no dedicated graphical console; delegated organization authority and economic adapters remain planned.</p>` },\n\n  { id: 'economy', group: 'Money', title: 'The economy: $OMR, the Window & the Vault', tag: 'currencies, spending and staking',\n    html: `<div class=\"wiki-economy-media\" aria-labelledby=\"economy-explainer-title\">\n"
        },
        {
          "at": 63428,
          "current": "      <div class=\"loop\"><b>The Vault (staking)</b> is <b>cheaper cover, not a safe harbour</b>. Nothing makes $OMR\n",
          "baseline": "      ${L(`<b>The Vault (staking)</b> is <b>cheaper cover, not a safe harbour</b>. Nothing makes $OMR\n"
        },
        {
          "at": 63885,
          "current": "      staker no yield — $OMR yield goes to THE FAMILIES, through the family yield.</div>\n",
          "baseline": "      staker no yield — $OMR yield goes to THE FAMILIES, through the family yield.`)}\n"
        },
        {
          "at": 79956,
          "current": "      <div class=\"routes\">GET /v1/window · POST /v1/window/redeem · /stake · /unstake · /rackets|assets/:id/buy · /goods/buy|sell</div>\n</section>\n<section id=\"kitchen\" aria-labelledby=\"kitchen-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Kitchen illustration\"><img src=\"/art/interior-kitchen.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 13</span><span>Money</span></figcaption></figure>\n<span class=\"num\">Chapter 13 / Money</span><a class=\"section-link\" href=\"#kitchen\" aria-label=\"Link to The Kitchen\">#</a><h2 id=\"kitchen-title\">The Kitchen</h2>\n<div class=\"tag\">cooking, dealing and crew wages</div>\n<figure class=\"codex-guide\"><figcaption>AT A GLANCE</figcaption><ol><li><span class=\"guide-number\">01</span><span>Buy makings</span></li><li><span class=\"guide-number\">02</span><span>Cook a batch</span></li><li><span class=\"guide-number\">03</span><span>Collect</span></li><li><span class=\"guide-number\">04</span><span>Deal or assign crew</span></li></ol></figure><div class=\"loop\">Buy <b>makings</b> → upgrade your <b>lab</b> → <b>cook</b> a batch → <b>collect</b> → <b>deal</b> (or let\n      your <b>crew</b> sell while you are offline).</div>\n",
          "baseline": "      ${R(`GET /v1/window · POST /v1/window/redeem · /stake · /unstake · /rackets|assets/:id/buy · /goods/buy|sell`)}` },\n\n  { id: 'kitchen', group: 'Money', title: 'The Kitchen', tag: 'cooking, dealing and crew wages',\n    html: `${L(`Buy <b>makings</b> → upgrade your <b>lab</b> → <b>cook</b> a batch → <b>collect</b> → <b>deal</b> (or let\n      your <b>crew</b> sell while you are offline).`)}\n"
        },
        {
          "at": 82457,
          "current": "      <div class=\"routes\">POST /v1/kitchen/makings/:drugId · /lab/upgrade · /cook · /collect · /deal · /crew/hire · /crew/wages · DELETE /v1/kitchen/crew · /laylow · /cleanpapers</div>\n</section>\n<section id=\"business\" aria-labelledby=\"business-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Businesses &amp; Fronts illustration\"><img src=\"/art/interior-empire.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 14</span><span>Money</span></figcaption></figure>\n<span class=\"num\">Chapter 14 / Money</span><a class=\"section-link\" href=\"#business\" aria-label=\"Link to Businesses &amp; Fronts\">#</a><h2 id=\"business-title\">Businesses &amp; Fronts</h2>\n<div class=\"tag\">premium upgradeable venues</div>\n<p>Fronts earn pocket cash and can be upgraded. They unlock by level, from the Laundromat at L15 to the\n",
          "baseline": "      ${R(`POST /v1/kitchen/makings/:drugId · /lab/upgrade · /cook · /collect · /deal · /crew/hire · /crew/wages · DELETE /v1/kitchen/crew · /laylow · /cleanpapers`)}` },\n\n  { id: 'business', group: 'Money', title: 'Businesses & Fronts', tag: 'premium upgradeable venues',\n    html: `<p>Fronts earn pocket cash and can be upgraded. They unlock by level, from the Laundromat at L15 to the\n"
        },
        {
          "at": 83433,
          "current": "      <div class=\"loop\"><b>buy</b> → <b>collect</b> (24-hour limit) → <b>upgrade</b> → <b>pay the upkeep</b>.</div>\n",
          "baseline": "      ${L(`<b>buy</b> → <b>collect</b> (24-hour limit) → <b>upgrade</b> → <b>pay the upkeep</b>.`)}\n"
        },
        {
          "at": 84846,
          "current": "      <div class=\"routes\">GET /v1/catalog [public] · POST /v1/business/:kind/buy · /business/collect · /upkeep · /:id/upgrade|shakedown · DELETE /v1/business/:id</div>\n</section>\n<section id=\"territory\" aria-labelledby=\"territory-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Territory Rackets illustration\"><img src=\"/art/interior-empire.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 15</span><span>Money</span></figcaption></figure>\n<span class=\"num\">Chapter 15 / Money</span><a class=\"section-link\" href=\"#territory\" aria-label=\"Link to Territory Rackets\">#</a><h2 id=\"territory-title\">Territory Rackets</h2>\n<div class=\"tag\">seizable family capital</div>\n<p>There is one income operation in each district. The family that holds the turf owns it, so wars are about\n",
          "baseline": "      ${R(`GET /v1/catalog [public] · POST /v1/business/:kind/buy · /business/collect · /upkeep · /:id/upgrade|shakedown · DELETE /v1/business/:id`)}` },\n\n  { id: 'territory', group: 'Money', title: 'Territory Rackets', tag: 'seizable family capital',\n    html: `<p>There is one income operation in each district. The family that holds the turf owns it, so wars are about\n"
        },
        {
          "at": 86299,
          "current": "      <div class=\"routes\">GET /v1/territory · POST /v1/territory/:districtId/establish|upgrade · /territory/collect · /upkeep</div>\n</section>\n<section id=\"den\" aria-labelledby=\"den-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Den (Casino) illustration\"><img src=\"/art/interior-den.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 16</span><span>Money</span></figcaption></figure>\n<span class=\"num\">Chapter 16 / Money</span><a class=\"section-link\" href=\"#den\" aria-label=\"Link to The Den (Casino)\">#</a><h2 id=\"den-title\">The Den (Casino)</h2>\n<div class=\"tag\">gambling at the Neon Mile</div>\n<p>Every current Den game uses <b>cash</b> and leaves $OMR unchanged. Any future\n      $OMR-denominated game would be a separately specified product with its own published terms. The server\n      calculates and records every result. The house adds 1% to the\n      street-tax pool from real profit only.</p>\n      <ul><li><b>Craps</b>: the pass line in one action, 1:1, edge about 1.41%, 1 nerve, up to $250k ($2M in the high-stakes room,\n      L30 or the Madame's rope, plus the 300 $OMR access stake).</li>\n      <li><b>The Numbers</b> — pick a number 0–999, one ticket each day, pays 600:1. An exact hit also claims half of the funded progressive <b>Vig Pot</b>; a near miss within five numbers (wrapping around 999 to 0) returns 5× the stake.</li>\n      <li><b>Blackjack</b> — deal, hit, stand or double. A natural pays 3:2; the dealer hits soft 17. Each new hand costs 1 nerve unless a contact perk covers it.</li>\n      <li><b>Heads-up poker</b> — list a deal limit and challenge another player for a cash stake; the winner takes the pot after rake. <b>The tournament</b> takes a $5k buy-in into escrow and pays the top places after a 5% rake. Ring Poker adds multi-player betting streets; see The Household &amp; Ring Poker.</li>\n      <li><b>Back-room PvP dice</b> — agree by listing a fade limit; the winner takes the pot minus a 5% rake.</li>\n      <li><b>The weekly Fight</b> — one $5k bet on a favorite; the Neon-holding boss can <b>fix</b> it for $50k.</li>\n      <li><b>The Track</b> — the greyhounds and the horses. A daily card (6 runners with posted odds, about 15% house\n      share); one $50–$10k win bet for each race each day; the winner comes from the daily seed; claim at the LOCKED odds.\n      If you own an animal, <b>run it in the card</b> ($5k nomination, up to 2 owner entries a race) — the town bets on\n      your animal.</li>\n      <li><b>The Futurity</b>: the major race where the Stable meets the Track. Owners <b>nominate</b> their animals ($5k\n      fee, up to 8 in the field). The whole town bets <b>parimutuel</b>. At window close, the worker races the field on\n      form; the winners share the losing pool minus a 5% share, and the winning owner takes a promoter's purse. (This is\n      different from The Stakes; that is owners competing for a pooled buy-in; the Futurity is the crowd betting on the\n      field.)</li></ul>\n      <div class=\"routes\">GET /v1/casino · POST /v1/casino/dice · /numbers[/claim] · /fade · /dice/:id · /fight[/claim|/fix] · /track[/claim] · /track/enter/:id · /futurity/nominate/:id · /futurity/bet · /blackjack[/hit|/stand|/double] · /poker/deal · /poker/:id · /tournament</div>\n</section>\n<section id=\"races\" aria-labelledby=\"races-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Street Racing illustration\"><img src=\"/art/interior-garage.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 17</span><span>Money</span></figcaption></figure>\n<span class=\"num\">Chapter 17 / Money</span><a class=\"section-link\" href=\"#races\" aria-label=\"Link to Street Racing\">#</a><h2 id=\"races-title\">Street Racing</h2>\n<div class=\"tag\">the circuit, the strip and pink slips</div>\n<p>Your garage is a racing stable. Enter the <b>NPC circuit</b> for a cash entry fee and a winning purse, or list a car for <b>player wagers</b>: the winner takes the pot after a 5% rake and the losing car takes damage. Car value, tuning, your speed and damage affect race power.</p>\n      <p><b>Tune</b> a car and buy consumable <b>nitrous</b> for a racing edge. <b>Pink slips</b> require an explicitly listed car and put the car itself at risk. The scheduled <b>Grand Prix</b> pools entry fees and pays the top places after rake. Lifetime racing wins build <b>The Wheel</b> legend and survive death.</p>\n      <div class=\"routes\">GET /v1/races · POST /v1/races/npc · /tune/:carId · /nos/:carId · /list/:carId · /unlist/:carId · /pinkslip/:carId · /challenge/:ownerId · /pinks/:ownerId · /gp</div>\n</section>\n<section id=\"stable\" aria-labelledby=\"stable-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Stable illustration\"><img src=\"/art/interior-stable.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 18</span><span>Money</span></figcaption></figure>\n<span class=\"num\">Chapter 18 / Money</span><a class=\"section-link\" href=\"#stable\" aria-label=\"Link to The Stable\">#</a><h2 id=\"stable-title\">The Stable</h2>\n<div class=\"tag\">own the dogs and the ponies</div>\n<p>Own racing animals. <b>Buy</b> a greyhound ($30k) or a racehorse ($120k) at L6 or higher, <b>train</b> its\n      speed, stamina, and heart (cash and energy, with a limit), and <b>race</b> it. You can own up to 3. All costs and payouts use cash. An animal dies\n      when your character dies; your lifetime wins are an owner record that survives death.</p>\n      <ul><li><b>The circuit</b> (PvE); enter a meet; the fee is lost win or lose; the purse pays only for a win.</li>\n      <li><b>Match race</b> (PvP); race a rival owner's animal of the same kind for a cash wager; the winner takes the pot\n      minus a 5% share.</li>\n      <li><b>Breed</b> two animals of the same kind into a foal that inherits their form. Both parents retire and the ownership limit still applies.</li>\n      <li><b>The Stakes</b>: a scheduled major race; enter your animal (a cash buy-in goes into escrow); the worker races\n      the field, and the top places share the purse minus a 5% rake. Mickey the Cornerman (the boxing fixer) also trains\n      your animals.</li></ul>\n      <div class=\"routes\">GET /v1/stable [+ /v1/leaderboard/stable] · POST /v1/stable/buy · /train/:id · /list/:id · /circuit/:id · /match/:opponentId · /breed · /stakes/:id</div>\n</section>\n<section id=\"speakeasy\" aria-labelledby=\"speakeasy-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Speakeasy illustration\"><img src=\"/art/interior-speakeasy.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 19</span><span>Money</span></figcaption></figure>\n<span class=\"num\">Chapter 19 / Money</span><a class=\"section-link\" href=\"#speakeasy\" aria-label=\"Link to The Speakeasy\">#</a><h2 id=\"speakeasy-title\">The Speakeasy</h2>\n<div class=\"tag\">the social hub</div>\n<p>Each district has one prestige nightclub with bar income, a casino table, and a guest list. Ownership requires being made, L15, and $750k. It\n      dies when the owner's character dies.</p>\n      <p><b>Collect</b> the bar income, <b>upgrade</b> the decor, and <b>name</b> it. <b>Be seen:</b> buy a <b>round</b> (a\n      taxed payment to the owner; it adds you to the guest list; 10 visits make a \"regular\") or buy <b>bottle service</b> (a\n      $OMR status payment). The <b>back-room table</b> takes 3% and adds <b>notoriety</b>: above 60 a <b>Prohibition\n      raid</b> can happen. Build <b>renown</b> (Nobody to King of the Night). <b>Buy out</b> a club by agreement, or\n      <b>stand over</b> it; pay $250k (lost win or lose), win a contest, and force the sale.</p>\n      <div class=\"routes\">GET /v1/speakeasy [public] · POST /v1/speakeasy/:d/round|bottle|table|standover · /collect|upgrade|name|list|unlist · /:d/buy · /decor</div>\n</section>\n<section id=\"boxing\" aria-labelledby=\"boxing-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Fights (Boxing) illustration\"><img src=\"/art/interior-gym.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 20</span><span>Money</span></figcaption></figure>\n<span class=\"num\">Chapter 20 / Money</span><a class=\"section-link\" href=\"#boxing\" aria-label=\"Link to The Fights (Boxing)\">#</a><h2 id=\"boxing-title\">The Fights (Boxing)</h2>\n<div class=\"tag\">manage a fighter</div>\n<p>Sign up to 3 boxers; a stable (L8, $50k each), <b>train</b> the boxer ($20k + energy, +1 stat, limit 25), <b>list</b> a bout\n      limit, and <b>fight</b> other managers. The winner takes 2× the stake minus a 5% rake (a taxed transfer, no new money\n      is created); the loser's fighter is in the hospital for 4 hours. The fighter dies when your character dies. Ranks:\n      Prospect to Hall of Famer.</p>\n      <p><b>Exhibitions</b> let you fight NPC contenders for a bounded purse and a record. <b>Main Events</b> announce a bout for public betting. The <b>world title belt</b> changes hands when its holder loses; a champion must defend within 7 days. The number-one player contender can <b>call out</b> the champion, who has 48 hours to accept or forfeits the belt to the challenger. Your manager's lifetime wins and career legend survive character death.</p>\n      <div class=\"routes\">GET /v1/boxing · POST /v1/boxing/recruit|train|list|exhibition · /fight/:opponentId · /announce/:opponentId · /bout/:id/bet · /callout/:fighterId · /callout/accept · GET /v1/leaderboard/boxing</div>\n</section>\n<section id=\"deferred4\" aria-labelledby=\"deferred4-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Household, motions, house loans &amp; ring poker illustration\"><img src=\"/art/interior-family.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 21</span><span>Money &amp; Legit</span></figcaption></figure>\n<span class=\"num\">Chapter 21 / Money &amp; Legit</span><a class=\"section-link\" href=\"#deferred4\" aria-label=\"Link to Household, motions, house loans &amp; ring poker\">#</a><h2 id=\"deferred4-title\">Household, motions, house loans &amp; ring poker</h2>\n<div class=\"tag\">estate staff, Commission deposits, borrowing and poker</div>\n<p><b>The Household &amp; the Gala</b> (Estate): staff draw daily $OMR wages on one household clock.\n    After a week unpaid, they leave. With a Butler and paid wages, a tier-2+ house can host a\n    <b>gala</b> for $OMR. It lasts four hours and records every guest. Houses rank by total $OMR spent.</p>\n    <p><b>Motions before the Commission</b> (Family): a seated boss stakes a $100k treasury deposit to put a\n    decree on the ballot. When motions exist, only those motions can be voted on. The enacted motion's deposit returns; the rest are forfeited.\n    The fifth decree, <b>THE LEVY</b>, redirects the family yield to the seated chamber, by seat, instead of the standing board.</p>\n    <p><b>The House Window</b> (Shylock) lends at 35% for 24 hours, with a level-scaled cap. Loans use only the\n    funds in its vig-fed pool. Default triggers seizure and the welsher and WANTED marks.</p>\n    <p><b>Ring Poker</b> (the Den) is multi-player hold'em with betting streets. The table holds the money:\n    cash moves only when you sit or stand; raises cap at the shortest stack; a 90s clock folds stallers; the rake\n    comes off the pot. Die at the table and your stack burns. The tournament also has a <b>bracket</b> format\n    with heats followed by a final.</p>\n</section>\n<section id=\"families\" aria-labelledby=\"families-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Families illustration\"><img src=\"/art/interior-family.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 22</span><span>Crews &amp; Family</span></figcaption></figure>\n<span class=\"num\">Chapter 22 / Crews &amp; Family</span><a class=\"section-link\" href=\"#families\" aria-label=\"Link to Families\">#</a><h2 id=\"families-title\">Families</h2>\n<div class=\"tag\">groups, wars, turf, the treasury</div>\n<figure class=\"codex-guide\"><figcaption>AT A GLANCE</figcaption><ol><li><span class=\"guide-number\">01</span><span>Find your people</span></li><li><span class=\"guide-number\">02</span><span>Build the treasury</span></li><li><span class=\"guide-number\">03</span><span>Hold territory</span></li><li><span class=\"guide-number\">04</span><span>Manage rivalries</span></li></ol></figure><p><b>Found</b> a family for $25k at L5 (maximum 20 members); you join a family immediately. Roles: boss /\n",
          "baseline": "      ${R(`GET /v1/territory · POST /v1/territory/:districtId/establish|upgrade · /territory/collect · /upkeep`)}` },\n\n  { id: 'families', group: 'Crews & Family', title: 'Families', tag: 'groups, wars, turf, the treasury',\n    html: `<p><b>Found</b> a family for $25k at L5 (maximum 20 members); you join a family immediately. Roles: boss /\n"
        },
        {
          "at": 102567,
          "current": "      <div class=\"routes\">POST /v1/gangs · /gangs/:id/join · /leave · /kick · /promote · /gangs/tribute[/omr] · /war/:id · /districts/:id/seize · /gangs/foundation · /gangs/vanity/*</div>\n</section>\n<section id=\"commission\" aria-labelledby=\"commission-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Commission illustration\"><img src=\"/art/interior-family.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 23</span><span>Crews &amp; Family</span></figcaption></figure>\n<span class=\"num\">Chapter 23 / Crews &amp; Family</span><a class=\"section-link\" href=\"#commission\" aria-label=\"Link to The Commission\">#</a><h2 id=\"commission-title\">The Commission</h2>\n<div class=\"tag\">server politics</div>\n<p>The <b>top 5 player families by this season's standing</b> hold seats. Standing is this season's tribute plus $10k per war won. Each seated\n",
          "baseline": "      ${R(`POST /v1/gangs · /gangs/:id/join · /leave · /kick · /promote · /gangs/tribute[/omr] · /war/:id · /districts/:id/seize · /gangs/foundation · /gangs/vanity/*`)}` },\n\n  { id: 'commission', group: 'Crews & Family', title: 'The Commission', tag: 'server politics',\n    html: `<p>The <b>top 5 player families by this season's standing</b> hold seats. Standing is this season's tribute plus $10k per war won. Each seated\n"
        },
        {
          "at": 104337,
          "current": "      <div class=\"routes\">GET /v1/commission [public] · POST /v1/commission/vote · /veto · /override · /propose</div>\n</section>\n<section id=\"diplomacy\" aria-labelledby=\"diplomacy-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Diplomacy &amp; Coalitions illustration\"><img src=\"/art/interior-family.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 24</span><span>Crews &amp; Family</span></figcaption></figure>\n<span class=\"num\">Chapter 24 / Crews &amp; Family</span><a class=\"section-link\" href=\"#diplomacy\" aria-label=\"Link to Diplomacy &amp; Coalitions\">#</a><h2 id=\"diplomacy-title\">Diplomacy &amp; Coalitions</h2>\n<div class=\"tag\">sworn pacts and shared rivals</div>\n<p>Bosses and underbosses can propose and accept <b>seven-day non-aggression pacts</b> between families. An active pact blocks war declarations. Breaking it early marks the family <b>Oathbreaker</b>, blocks new proposals while the mark lasts and costs the breaking leader honor.</p>\n      <p><b>Coalitions</b> unite families against a dominant rival, identified by territory or standing. With enough member families, war-chest costs against the target are halved and territory challenges receive a 15% discount. Families can form, join or leave; the board shows treaties, dominance and coalition membership.</p>\n      <div class=\"routes\">GET /v1/diplomacy · POST /v1/diplomacy/pact/:gangId · /pact/:gangId/accept · /coalition/:gangId · /coalition/:id/join · DELETE /v1/diplomacy/pact/:gangId · /coalition/:id</div>\n</section>\n<section id=\"coordination\" aria-labelledby=\"coordination-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Omerta Coordination Engine illustration\"><img src=\"/art/interior-wire.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 25</span><span>The City &amp; the World</span></figcaption></figure>\n<span class=\"num\">Chapter 25 / The City &amp; the World</span><a class=\"section-link\" href=\"#coordination\" aria-label=\"Link to The Omerta Coordination Engine\">#</a><h2 id=\"coordination-title\">The Omerta Coordination Engine</h2>\n<div class=\"tag\">API pilots · default off</div>\n<p>The Omerta Coordination Engine runs private graph investigations with immutable discoveries, live sharing permissions, evidence requirements, player assertions and personal reference archives. Its API pilots are implemented but default off, and award no money, items or combat power.</p><p>The Dead Letter follows two discoverable leads to a conclusion. The Split Ledger requires original evidence from different accounts; copied evidence does not create another independent origin. Account independence does not prove that different humans control those accounts.</p><p>When an operator enables the pilot for an account, discover it through GET /v1/coordination. Start with the returned content hash, then use server-issued actions and the latest revision. Sharing uses current permissions and ACL revisions. There is no dedicated graphical console; delegated organization authority and economic adapters remain planned.</p>\n</section>\n<section id=\"worldgraph\" aria-labelledby=\"worldgraph-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The World Graph: items, mysteries &amp; Crew operations illustration\"><img src=\"/art/interior-scores.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 26</span><span>The City &amp; the World</span></figcaption></figure>\n<span class=\"num\">Chapter 26 / The City &amp; the World</span><a class=\"section-link\" href=\"#worldgraph\" aria-label=\"Link to The World Graph: items, mysteries &amp; Crew operations\">#</a><h2 id=\"worldgraph-title\">The World Graph: items, mysteries &amp; Crew operations</h2>\n<div class=\"tag\">item custody and Belladonna cases</div>\n<figure class=\"codex-guide\"><figcaption>AT A GLANCE</figcaption><ol><li><span class=\"guide-number\">01</span><span>Explore</span></li><li><span class=\"guide-number\">02</span><span>Discover items</span></li><li><span class=\"guide-number\">03</span><span>Coordinate</span></li><li><span class=\"guide-number\">04</span><span>Resolve an operation</span></li></ol></figure><p>The World Graph tracks conserved items, recipes, individual mysteries and four-account Crew operations. Belladonna uses server-issued choices and exact instance identifiers. Direct play uses cash and has no effect on OMR; its inventory cannot be exported as NFTs.</p><p>Read GET /v1/worldgraph/inventory, GET /v1/worldgraph/recipes and GET /v1/worldgraph/mysteries to discover current options. Complete an individual case to unlock Crew operations. Use the direct World Graph routes; Agent Turn does not grant authority to execute them.</p><p><b>The Belladonna sequence is controlled by the server.</b> Read\n",
          "baseline": "      ${R(`GET /v1/commission [public] · POST /v1/commission/vote · /veto · /override · /propose`)}` },\n\n  { id: 'worldgraph', group: 'The City & the World', title: 'The World Graph: items, mysteries & Crew operations', tag: 'item custody and Belladonna cases',\n    html: `<p>The World Graph tracks conserved items, recipes, individual mysteries and four-account Crew operations. Belladonna uses server-issued choices and exact instance identifiers. Direct play uses cash and has no effect on OMR; its inventory cannot be exported as NFTs.</p><p>Read GET /v1/worldgraph/inventory, GET /v1/worldgraph/recipes and GET /v1/worldgraph/mysteries to discover current options. Complete an individual case to unlock Crew operations. Use the direct World Graph routes; Agent Turn does not grant authority to execute them.</p><p><b>The Belladonna sequence is controlled by the server.</b> Read\n"
        },
        {
          "at": 112685,
          "current": "      <div class=\"routes\">GET /v1/worldgraph/inventory · GET /v1/worldgraph/recipes · GET /v1/worldgraph/mysteries · GET /v1/worldgraph/operations</div>\n</section>\n<section id=\"citygameplay\" aria-labelledby=\"citygameplay-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"City Gameplay illustration\"><img src=\"/art/interior-start.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 27</span><span>The City &amp; the World</span></figcaption></figure>\n<span class=\"num\">Chapter 27 / The City &amp; the World</span><a class=\"section-link\" href=\"#citygameplay\" aria-label=\"Link to City Gameplay\">#</a><h2 id=\"citygameplay-title\">City Gameplay</h2>\n<div class=\"tag\">API 1.5 source · release qualification pending</div>\n<p>The current source adds six district story arcs; deed interiors with storage, the existing\n",
          "baseline": "      ${R(`GET /v1/worldgraph/inventory · GET /v1/worldgraph/recipes · GET /v1/worldgraph/mysteries · GET /v1/worldgraph/operations`)}` },\n\n  { id: 'citygameplay', group: 'The City & the World', title: 'City Gameplay', tag: 'API 1.5 source · release qualification pending',\n    html: `<p>The current source adds six district story arcs; deed interiors with storage, the existing\n"
        },
        {
          "at": 114614,
          "current": "      <div class=\"routes\">GET /v1/worldgraph/ui · GET /v1/city/home/interior · GET /v1/city/opportunities · GET /v1/city/encounters</div>\n</section>\n<section id=\"contentgraph\" aria-labelledby=\"contentgraph-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Content Graph — Mysteries, Crafting &amp; Seasonal Hunts illustration\"><img src=\"/art/interior-scores.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 28</span><span>The City &amp; the World</span></figcaption></figure>\n<span class=\"num\">Chapter 28 / The City &amp; the World</span><a class=\"section-link\" href=\"#contentgraph\" aria-label=\"Link to The Content Graph — Mysteries, Crafting &amp; Seasonal Hunts\">#</a><h2 id=\"contentgraph-title\">The Content Graph — Mysteries, Crafting &amp; Seasonal Hunts</h2>\n<div class=\"tag\">playable stories · bounded expansion</div>\n<figure class=\"codex-guide\"><figcaption>AT A GLANCE</figcaption><ol><li><span class=\"guide-number\">01</span><span>Find a lead</span></li><li><span class=\"guide-number\">02</span><span>Gather evidence</span></li><li><span class=\"guide-number\">03</span><span>Make a choice</span></li><li><span class=\"guide-number\">04</span><span>Follow the outcome</span></li></ol></figure><p><b>The merged <code>content/</code> foundation is an authoring and verification plane, not a hidden\n",
          "baseline": "      ${R(`GET /v1/worldgraph/ui · GET /v1/city/home/interior · GET /v1/city/opportunities · GET /v1/city/encounters`)}` },\n\n  { id: 'contentgraph', group: 'The City & the World', title: 'The Content Graph — Mysteries, Crafting & Seasonal Hunts', tag: 'playable stories · bounded expansion',\n    html: `<p><b>The merged <code>content/</code> foundation is an authoring and verification plane, not a hidden\n"
        },
        {
          "at": 125703,
          "current": "      <div class=\"routes\">GET /v1/content · POST /v1/content/:namespace/instances · POST /v1/content/:namespace/sources/:sourceId/collect · POST /v1/content/:namespace/jobs/:jobId/start · POST /v1/content/:namespace/jobs/:jobId/collect · POST /v1/content/:namespace/recipes/:recipeId/craft · POST /v1/content/:namespace/tools/:toolId/repair · POST /v1/content/:namespace/exchange/list · POST /v1/content/:namespace/exchange/:listingId/fill · POST /v1/content/:namespace/exchange/:listingId/cancel · content/README.md</div>\n</section>\n<section id=\"megaproject\" aria-labelledby=\"megaproject-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Megaproject illustration\"><img src=\"/art/interior-empire.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 29</span><span>The City &amp; the World</span></figcaption></figure>\n<span class=\"num\">Chapter 29 / The City &amp; the World</span><a class=\"section-link\" href=\"#megaproject\" aria-label=\"Link to The Megaproject\">#</a><h2 id=\"megaproject-title\">The Megaproject</h2>\n<div class=\"tag\">the city builds a monument</div>\n<p>The whole server contributes to one announced monument at a time on the City tab. Contribute <b>cash</b>,\n    <b>trade goods</b> from your trunk (at catalog base value), or <b>$OMR</b> (at a fixed $83 rate). Every\n    contribution is spent permanently and grants status without combat power. Milestones are shown at 25/50/75%; when the\n    monument completes it joins <b>the skyline</b> permanently, and the plaque records every contributor, ranked\n    <b>The Architect</b> (top brick) → Foreman → Patron → Builder. The plaque is account-level: your dynasty keeps\n    its record through death. Monuments rise in order: the Cathedral Restoration → the Grand Casino → the\n    Founder's Bridge → the Colossus of the Docks.</p>\n</section>\n<section id=\"port\" aria-labelledby=\"port-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Port illustration\"><img src=\"/art/interior-port.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 30</span><span>The Underworld</span></figcaption></figure>\n<span class=\"num\">Chapter 30 / The Underworld</span><a class=\"section-link\" href=\"#port\" aria-label=\"Link to The Port\">#</a><h2 id=\"port-title\">The Port</h2>\n<div class=\"tag\">offshore freight and piracy</div>\n<p>Buy a <b>boat</b>, pay an offshore supplier and launch a timed <b>smuggling run</b>, with optional escort. A clean arrival pays the contraband margin; the <b>Coast Guard</b> can seize cargo, fine you or sink the vessel. Daily supply limits bound the trade. Boats die with your character.</p>\n",
          "baseline": "      ${R(`GET /v1/content · POST /v1/content/:namespace/instances · POST /v1/content/:namespace/sources/:sourceId/collect · POST /v1/content/:namespace/jobs/:jobId/start · POST /v1/content/:namespace/jobs/:jobId/collect · POST /v1/content/:namespace/recipes/:recipeId/craft · POST /v1/content/:namespace/tools/:toolId/repair · POST /v1/content/:namespace/exchange/list · POST /v1/content/:namespace/exchange/:listingId/fill · POST /v1/content/:namespace/exchange/:listingId/cancel · content/README.md`)}` },\n\n  { id: 'den', group: 'Money', title: 'The Den (Casino)', tag: 'gambling at the Neon Mile',\n    html: `<p>Every current Den game uses <b>cash</b> and leaves $OMR unchanged. Any future\n      $OMR-denominated game would be a separately specified product with its own published terms. The server\n      calculates and records every result. The house adds 1% to the\n      street-tax pool from real profit only.</p>\n      <ul><li><b>Craps</b>: the pass line in one action, 1:1, edge about 1.41%, 1 nerve, up to $250k ($2M in the high-stakes room,\n      L30 or the Madame's rope, plus the 300 $OMR access stake).</li>\n      <li><b>The Numbers</b> — pick a number 0–999, one ticket each day, pays 600:1. An exact hit also claims half of the funded progressive <b>Vig Pot</b>; a near miss within five numbers (wrapping around 999 to 0) returns 5× the stake.</li>\n      <li><b>Blackjack</b> — deal, hit, stand or double. A natural pays 3:2; the dealer hits soft 17. Each new hand costs 1 nerve unless a contact perk covers it.</li>\n      <li><b>Heads-up poker</b> — list a deal limit and challenge another player for a cash stake; the winner takes the pot after rake. <b>The tournament</b> takes a $5k buy-in into escrow and pays the top places after a 5% rake. Ring Poker adds multi-player betting streets; see The Household &amp; Ring Poker.</li>\n      <li><b>Back-room PvP dice</b> — agree by listing a fade limit; the winner takes the pot minus a 5% rake.</li>\n      <li><b>The weekly Fight</b> — one $5k bet on a favorite; the Neon-holding boss can <b>fix</b> it for $50k.</li>\n      <li><b>The Track</b> — the greyhounds and the horses. A daily card (6 runners with posted odds, about 15% house\n      share); one $50–$10k win bet for each race each day; the winner comes from the daily seed; claim at the LOCKED odds.\n      If you own an animal, <b>run it in the card</b> ($5k nomination, up to 2 owner entries a race) — the town bets on\n      your animal.</li>\n      <li><b>The Futurity</b>: the major race where the Stable meets the Track. Owners <b>nominate</b> their animals ($5k\n      fee, up to 8 in the field). The whole town bets <b>parimutuel</b>. At window close, the worker races the field on\n      form; the winners share the losing pool minus a 5% share, and the winning owner takes a promoter's purse. (This is\n      different from The Stakes; that is owners competing for a pooled buy-in; the Futurity is the crowd betting on the\n      field.)</li></ul>\n      ${R(`GET /v1/casino · POST /v1/casino/dice · /numbers[/claim] · /fade · /dice/:id · /fight[/claim|/fix] · /track[/claim] · /track/enter/:id · /futurity/nominate/:id · /futurity/bet · /blackjack[/hit|/stand|/double] · /poker/deal · /poker/:id · /tournament`)}` },\n\n  { id: 'races', group: 'Money', title: 'Street Racing', tag: 'the circuit, the strip and pink slips',\n    html: `<p>Your garage is a racing stable. Enter the <b>NPC circuit</b> for a cash entry fee and a winning purse, or list a car for <b>player wagers</b>: the winner takes the pot after a 5% rake and the losing car takes damage. Car value, tuning, your speed and damage affect race power.</p>\n      <p><b>Tune</b> a car and buy consumable <b>nitrous</b> for a racing edge. <b>Pink slips</b> require an explicitly listed car and put the car itself at risk. The scheduled <b>Grand Prix</b> pools entry fees and pays the top places after rake. Lifetime racing wins build <b>The Wheel</b> legend and survive death.</p>\n      ${R(`GET /v1/races · POST /v1/races/npc · /tune/:carId · /nos/:carId · /list/:carId · /unlist/:carId · /pinkslip/:carId · /challenge/:ownerId · /pinks/:ownerId · /gp`)}` },\n\n  { id: 'port', group: 'The Underworld', title: 'The Port', tag: 'offshore freight and piracy',\n    html: `<p>Buy a <b>boat</b>, pay an offshore supplier and launch a timed <b>smuggling run</b>, with optional escort. A clean arrival pays the contraband margin; the <b>Coast Guard</b> can seize cargo, fine you or sink the vessel. Daily supply limits bound the trade. Boats die with your character.</p>\n"
        },
        {
          "at": 128824,
          "current": "      <div class=\"routes\">GET /v1/port · POST /v1/port/boat/:kind · /boat/:boatId/sell · /run/:boatId · /collect/:boatId · /upgrade/:boatId · /intercept/:boatId · /boat/:boatId/rendezvous · /rendezvous/:boatId · /fence · /berth</div>\n</section>\n<section id=\"pvp\" aria-labelledby=\"pvp-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"PvP; Jumps, Hits &amp; Contracts illustration\"><img src=\"/art/interior-pvp.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 31</span><span>The Underworld</span></figcaption></figure>\n<span class=\"num\">Chapter 31 / The Underworld</span><a class=\"section-link\" href=\"#pvp\" aria-label=\"Link to PvP; Jumps, Hits &amp; Contracts\">#</a><h2 id=\"pvp-title\">PvP; Jumps, Hits &amp; Contracts</h2>\n<div class=\"tag\">attacking players</div>\n<p><b>Jump</b>: not lethal; costs energy and ammo; steals up to $25k pocket cash; hospitalizes for about 3\n",
          "baseline": "      ${R(`GET /v1/port · POST /v1/port/boat/:kind · /boat/:boatId/sell · /run/:boatId · /collect/:boatId · /upgrade/:boatId · /intercept/:boatId · /boat/:boatId/rendezvous · /rendezvous/:boatId · /fence · /berth`)}` },\n\n  { id: 'diplomacy', group: 'Crews & Family', title: 'Diplomacy & Coalitions', tag: 'sworn pacts and shared rivals',\n    html: `<p>Bosses and underbosses can propose and accept <b>seven-day non-aggression pacts</b> between families. An active pact blocks war declarations. Breaking it early marks the family <b>Oathbreaker</b>, blocks new proposals while the mark lasts and costs the breaking leader honor.</p>\n      <p><b>Coalitions</b> unite families against a dominant rival, identified by territory or standing. With enough member families, war-chest costs against the target are halved and territory challenges receive a 15% discount. Families can form, join or leave; the board shows treaties, dominance and coalition membership.</p>\n      ${R(`GET /v1/diplomacy · POST /v1/diplomacy/pact/:gangId · /pact/:gangId/accept · /coalition/:gangId · /coalition/:id/join · DELETE /v1/diplomacy/pact/:gangId · /coalition/:id`)}` },\n\n  { id: 'deeds', group: 'Endgame & Going Legit', title: 'Street Deeds & Corners', tag: 'a named street for your bloodline',\n    html: `<p><b>Discover and earn a property.</b> Of the city’s 2,500 permanent properties, 1,000 are available through gameplay from level 25, 1,000 are reserved for paid minting and 500 for partnerships. Select a gameplay property on the district map, then inspect its site, verify the registry record, question its witness and return to secure its title. Each of the four objectives costs 5 energy and names its required district. Alternatively, follow <b>A House With a Past</b> in the quest journal, collecting evidence and committing to its story choices. Paid NFT minting remains unavailable until the matching contracts are deployed and verified. Opening the map alone earns no progress.</p>\n      <p>Each account receives <b>one discovery claim for its lifetime</b>. Selling, extracting, losing a deed or replacing a character does not grant another. Investigation does not reserve a building: another qualified player may claim it first. Existing deeds and secondary trades remain available. Every deed keeps its permanent building, name and recorded history.</p>\n      <p>Once your current character reaches level 25, active streets you control can start earning the capped cash <b>corner take</b>. The same level requirement applies however you acquired the property. A rival's <b>shakedown</b> contests temporary control of income; it does not transfer the deed's ownership.</p>\n      <p><b>List</b> or withdraw a deed's cash sale offer, or buy a listed street from its owner. The purchase-confirmation view exposes its vault record and live balance. Extraction and any Stock Token delivery have separate launch gates described in the chain and Brokers sections; an extracted or extraction-pending street earns no in-game corner take.</p>\n      ${R(`GET /v1/deeds · /buildings?district=:district · /discovery?district=:district · POST /v1/deeds/investigate {buildingId,actionId} · /claim {name, buildingId} · /corner · /shakedown/:targetCharacterId · /list · /unlist · /buy/:sellerCharacterId · GET /v1/deeds/vault/:sellerCharacterId`)}` },\n\n  { id: 'stable', group: 'Money', title: 'The Stable', tag: 'own the dogs and the ponies',\n    html: `<p>Own racing animals. <b>Buy</b> a greyhound ($30k) or a racehorse ($120k) at L6 or higher, <b>train</b> its\n      speed, stamina, and heart (cash and energy, with a limit), and <b>race</b> it. You can own up to 3. All costs and payouts use cash. An animal dies\n      when your character dies; your lifetime wins are an owner record that survives death.</p>\n      <ul><li><b>The circuit</b> (PvE); enter a meet; the fee is lost win or lose; the purse pays only for a win.</li>\n      <li><b>Match race</b> (PvP); race a rival owner's animal of the same kind for a cash wager; the winner takes the pot\n      minus a 5% share.</li>\n      <li><b>Breed</b> two animals of the same kind into a foal that inherits their form. Both parents retire and the ownership limit still applies.</li>\n      <li><b>The Stakes</b>: a scheduled major race; enter your animal (a cash buy-in goes into escrow); the worker races\n      the field, and the top places share the purse minus a 5% rake. Mickey the Cornerman (the boxing fixer) also trains\n      your animals.</li></ul>\n      ${R(`GET /v1/stable [+ /v1/leaderboard/stable] · POST /v1/stable/buy · /train/:id · /list/:id · /circuit/:id · /match/:opponentId · /breed · /stakes/:id`)}` },\n\n  { id: 'speakeasy', group: 'Money', title: 'The Speakeasy', tag: 'the social hub',\n    html: `<p>Each district has one prestige nightclub with bar income, a casino table, and a guest list. Ownership requires being made, L15, and $750k. It\n      dies when the owner's character dies.</p>\n      <p><b>Collect</b> the bar income, <b>upgrade</b> the decor, and <b>name</b> it. <b>Be seen:</b> buy a <b>round</b> (a\n      taxed payment to the owner; it adds you to the guest list; 10 visits make a \"regular\") or buy <b>bottle service</b> (a\n      $OMR status payment). The <b>back-room table</b> takes 3% and adds <b>notoriety</b>: above 60 a <b>Prohibition\n      raid</b> can happen. Build <b>renown</b> (Nobody to King of the Night). <b>Buy out</b> a club by agreement, or\n      <b>stand over</b> it; pay $250k (lost win or lose), win a contest, and force the sale.</p>\n      ${R(`GET /v1/speakeasy [public] · POST /v1/speakeasy/:d/round|bottle|table|standover · /collect|upgrade|name|list|unlist · /:d/buy · /decor`)}` },\n\n  { id: 'boxing', group: 'Money', title: 'The Fights (Boxing)', tag: 'manage a fighter',\n    html: `<p>Sign up to 3 boxers; a stable (L8, $50k each), <b>train</b> the boxer ($20k + energy, +1 stat, limit 25), <b>list</b> a bout\n      limit, and <b>fight</b> other managers. The winner takes 2× the stake minus a 5% rake (a taxed transfer, no new money\n      is created); the loser's fighter is in the hospital for 4 hours. The fighter dies when your character dies. Ranks:\n      Prospect to Hall of Famer.</p>\n      <p><b>Exhibitions</b> let you fight NPC contenders for a bounded purse and a record. <b>Main Events</b> announce a bout for public betting. The <b>world title belt</b> changes hands when its holder loses; a champion must defend within 7 days. The number-one player contender can <b>call out</b> the champion, who has 48 hours to accept or forfeits the belt to the challenger. Your manager's lifetime wins and career legend survive character death.</p>\n      ${R(`GET /v1/boxing · POST /v1/boxing/recruit|train|list|exhibition · /fight/:opponentId · /announce/:opponentId · /bout/:id/bet · /callout/:fighterId · /callout/accept · GET /v1/leaderboard/boxing`)}` },\n\n  { id: 'pvp', group: 'The Underworld', title: 'PvP; Jumps, Hits & Contracts', tag: 'attacking players',\n    html: `<p><b>Jump</b>: not lethal; costs energy and ammo; steals up to $25k pocket cash; hospitalizes for about 3\n"
        },
        {
          "at": 130078,
          "current": "      <div class=\"loop\"><b>The hit:</b> place a <b>search</b> (about 3 hours to be ready) → <b>fire</b> (50 fp or more, 2-hour cooldown,\n      +20 heat).</div>\n",
          "baseline": "      ${L(`<b>The hit:</b> place a <b>search</b> (about 3 hours to be ready) → <b>fire</b> (50 fp or more, 2-hour cooldown,\n      +20 heat).`)}\n"
        },
        {
          "at": 131145,
          "current": "      <div class=\"routes\">POST /v1/streets/:id/jump|search|fire|npchit|bounty · DELETE /streets/search · GET /v1/contracts [public] · /contracts/peek · /gangs/contract/:id</div>\n</section>\n<section id=\"loans\" aria-labelledby=\"loans-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Loan Sharking (The Shylock) illustration\"><img src=\"/art/interior-loans.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 32</span><span>The Underworld</span></figcaption></figure>\n<span class=\"num\">Chapter 32 / The Underworld</span><a class=\"section-link\" href=\"#loans\" aria-label=\"Link to Loan Sharking (The Shylock)\">#</a><h2 id=\"loans-title\">Loan Sharking (The Shylock)</h2>\n<div class=\"tag\">the PvP credit market</div>\n<p><b>Offer</b> escrows the principal ($5k-$1M, rate up to 50%, 1-72 hours; optional <b>directed</b> or\n",
          "baseline": "      ${R(`POST /v1/streets/:id/jump|search|fire|npchit|bounty · DELETE /streets/search · GET /v1/contracts [public] · /contracts/peek · /gangs/contract/:id`)}` },\n\n  { id: 'riskpay', group: 'Risk & Death', title: 'Loot, safehouses & revive', tag: 'loss rates and protection',\n    html: `${L(`A player fire-kill loots <b>25% of pocket and in-transit cash</b>, <b>50% of loose and unbonding\n      $OMR</b>, and <b>20% of staked $OMR</b>. <b>Cleared bank cash</b> avoids the killer's cut but is lost on death.\n      NPC and mod kills loot nothing.`)}\n      <p>This is why banking is a <b>timed</b> action: a deposit is exposed for 2 hours, and unstaked $OMR for 6 hours.\n      <b>Safehouse</b>: the cost increases with wealth, for each 4-hour stay; a hit cannot target you, but a jump can. It\n      prevents your own attacks and money movements. <b>Bodyguard</b> absorbs one lethal\n      hit (never the guard's own attack). <b>Revive insurance</b> (a real-ETH token); absorbs a lethal hit completely.</p>\n      ${R(`POST /v1/safehouse · /bodyguard/offer · /bodyguard/hire/:guardId`)}` },\n\n  { id: 'law', group: 'The Law', title: 'The Law & RICO', tag: 'heat, investigations and court',\n    html: `<p>The state reacts to your <b>heat</b>. The <b>investigation meter</b> builds from high heat and decreases\n      slowly: clean → watched → investigation → <b>indicted</b>. <code>GET /v1/law</code> is your record.</p>\n      <p><b>Escapes:</b> <b>bribe</b> (priced from case exposure, minimum $25k; unavailable after indictment), the <b>lawyer retainer</b> ($150k for 3 days, reduces the bust\n      and forfeiture), the <b>envelope</b> (90 $OMR for 7 days — halves the meter's gain, doubles its decrease).</p>\n      ${L(`<b>The RICO bust</b> takes 30% of pocket and bank — but <b>staked $OMR and minted gear are safe, and it is NOT\n      death.</b> If you stay offline past the grace window, the state force-busts you.`)}\n      <p><b>Courtroom:</b> plea, buy the jury ($OMR), demand trial. <b>Informants:</b> <b>flip</b> a rival (drop your case,\n      add exposure to them, earn the permanent <b>rat</b> badge; a rat loses omertà); <b>witness protection</b> makes you\n      untargetable for a short time. The Foundation reduces family convictions; patrol hours increase convictions.</p>\n      ${R(`GET /v1/law · POST /v1/law/bribe|retainer|envelope|plea|jury|trial|witpro|flip/:id`)}` },\n\n  { id: 'pen', group: 'The Law', title: 'The Pen (Prison)', tag: 'yard work, shanks and breakouts',\n    html: `<p>Every Pen action requires that you are jailed. <b>Work the yard</b> (reduces your sentence), the\n      <b>commissary</b> (shiv $5k, burner $25k, cutkit $50k), <b>protection</b> (a wealth-scaled no-shank window; a shield, so you\n      cannot shank either), <b>bribe the guard</b> (a per-second exit).</p>\n      <p><b>The shank</b>: both players jailed; spend a shiv and energy in a muscle contest. It respects revive tokens,\n      witness protection, omertà (unless a rat), and protection or the hole. A kill is a real death (no loot, no car loss,\n      no reputation); a caught attempt costs the shiv, more time, and <b>the hole</b> (solitary; you cannot act and no one\n      can shank you). <b>Yard incidents</b> (Lockdown/Riot/Visit/Toss) change the daily chances. The <b>burner phone</b>\n      calls an outside NPC hit. <b>Breakout</b>: solo (a win makes you a WANTED fugitive for 2 days) or co-op (a crew of\n      2-4).</p>\n      ${R(`GET /v1/pen · POST /v1/pen/work|protection|bribe · /buy/:item · /shank/:id · /burner/:id · /break[/plan] · /break/:id/join|go`)}` },\n\n  { id: 'loans', group: 'The Underworld', title: 'Loan Sharking (The Shylock)', tag: 'the PvP credit market',\n    html: `<p><b>Offer</b> escrows the principal ($5k-$1M, rate up to 50%, 1-72 hours; optional <b>directed</b> or\n"
        },
        {
          "at": 132651,
          "current": "      <div class=\"routes\">GET /v1/loans [public] · POST /v1/loans · /:id/take|repay|cancel|collect|sell|buy|unsell · /loans/square</div>\n</section>\n<section id=\"convoys\" aria-labelledby=\"convoys-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Smuggling Convoys illustration\"><img src=\"/art/interior-port.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 33</span><span>The Underworld</span></figcaption></figure>\n<span class=\"num\">Chapter 33 / The Underworld</span><a class=\"section-link\" href=\"#convoys\" aria-label=\"Link to Smuggling Convoys\">#</a><h2 id=\"convoys-title\">Smuggling Convoys</h2>\n<div class=\"tag\">bulk goods on a clock</div>\n<figure class=\"codex-guide\"><figcaption>AT A GLANCE</figcaption><ol><li><span class=\"guide-number\">01</span><span>Load goods</span></li><li><span class=\"guide-number\">02</span><span>Choose a route</span></li><li><span class=\"guide-number\">03</span><span>Dispatch</span></li><li><span class=\"guide-number\">04</span><span>Resolve the journey</span></li></ol></figure><div class=\"loop\"><b>open</b> (with a first load) → <b>load more</b> (larger than the trunk limit) → <b>depart</b> with\n",
          "baseline": "      ${R(`GET /v1/loans [public] · POST /v1/loans · /:id/take|repay|cancel|collect|sell|buy|unsell · /loans/square`)}` },\n\n  { id: 'convoys', group: 'The Underworld', title: 'Smuggling Convoys', tag: 'bulk goods on a clock',\n    html: `${L(`<b>open</b> (with a first load) → <b>load more</b> (larger than the trunk limit) → <b>depart</b> with\n"
        },
        {
          "at": 133964,
          "current": "      destination.</div>\n",
          "baseline": "      destination.`)}\n"
        },
        {
          "at": 134851,
          "current": "      <div class=\"routes\">GET /v1/convoys [public] · POST /v1/convoy · /convoy/load · /depart · /cancel · /:id/ambush|collect · /rig/:kind · /rig/upgrade</div>\n</section>\n<section id=\"heists\" aria-labelledby=\"heists-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Crew Heists (The Big Score) illustration\"><img src=\"/art/interior-scores.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 34</span><span>The Underworld</span></figcaption></figure>\n<span class=\"num\">Chapter 34 / The Underworld</span><a class=\"section-link\" href=\"#heists\" aria-label=\"Link to Crew Heists (The Big Score)\">#</a><h2 id=\"heists-title\">Crew Heists (The Big Score)</h2>\n<div class=\"tag\">co-op raids</div>\n<figure class=\"codex-guide\"><figcaption>AT A GLANCE</figcaption><ol><li><span class=\"guide-number\">01</span><span>Choose a score</span></li><li><span class=\"guide-number\">02</span><span>Recruit a crew</span></li><li><span class=\"guide-number\">03</span><span>Assign roles</span></li><li><span class=\"guide-number\">04</span><span>Launch the heist</span></li></ol></figure><p>Jobs: a 12-rung ladder from the Corner Store (crew 2, L4) up to the Federal Reserve (crew 5, L80),\n",
          "baseline": "      ${R(`GET /v1/convoys [public] · POST /v1/convoy · /convoy/load · /depart · /cancel · /:id/ambush|collect · /rig/:kind · /rig/upgrade`)}` },\n\n  { id: 'heists', group: 'The Underworld', title: 'Crew Heists (The Big Score)', tag: 'co-op raids',\n    html: `<p>Jobs: a 12-rung ladder from the Corner Store (crew 2, L4) up to the Federal Reserve (crew 5, L80),\n"
        },
        {
          "at": 136298,
          "current": "      <div class=\"loop\">A leader <b>plans</b> and stakes → the crew <b>join</b> by role → the leader <b>executes</b> (one calculation\n      for all).</div>\n",
          "baseline": "      ${L(`A leader <b>plans</b> and stakes → the crew <b>join</b> by role → the leader <b>executes</b> (one calculation\n      for all).`)}\n"
        },
        {
          "at": 137268,
          "current": "      <div class=\"routes\">GET /v1/heists · POST /v1/heists/plan · /:id/join|leave|fill|case|rat|execute · /heists/fence · POST /v1/heist (solo)</div>\n</section>\n<section id=\"market\" aria-labelledby=\"market-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Black Market illustration\"><img src=\"/art/interior-market.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 35</span><span>The Underworld</span></figcaption></figure>\n<span class=\"num\">Chapter 35 / The Underworld</span><a class=\"section-link\" href=\"#market\" aria-label=\"Link to The Black Market\">#</a><h2 id=\"market-title\">The Black Market</h2>\n<div class=\"tag\">player-to-player trade</div>\n<p><b>Cars sell by auction; goods sell at a fixed price with a district pickup; buy orders (WTB) let buyers name\n",
          "baseline": "      ${R(`GET /v1/heists · POST /v1/heists/plan · /:id/join|leave|fill|case|rat|execute · /heists/fence · POST /v1/heist (solo)`)}` },\n\n  { id: 'market', group: 'The Underworld', title: 'The Black Market', tag: 'player-to-player trade',\n    html: `<p><b>Cars sell by auction; goods sell at a fixed price with a district pickup; buy orders (WTB) let buyers name\n"
        },
        {
          "at": 139299,
          "current": "      <div class=\"routes\">GET /v1/market [public] · POST /v1/market · /:id/bid|buy|cancel · /market/order · /:id/fill|claim</div>\n</section>\n<section id=\"vendettas\" aria-labelledby=\"vendettas-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Vendettas &amp; Blood Feuds illustration\"><img src=\"/art/interior-pvp.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 36</span><span>The Underworld</span></figcaption></figure>\n<span class=\"num\">Chapter 36 / The Underworld</span><a class=\"section-link\" href=\"#vendettas\" aria-label=\"Link to Vendettas &amp; Blood Feuds\">#</a><h2 id=\"vendettas-title\">Vendettas &amp; Blood Feuds</h2>\n<div class=\"tag\">status, no money</div>\n<p>A player fire-kill swears the victim's family against the killer's family <b>for 7 days</b>; the heir inherits\n",
          "baseline": "      ${R(`GET /v1/market [public] · POST /v1/market · /:id/bid|buy|cancel · /market/order · /:id/fill|claim`)}` },\n\n  { id: 'vendettas', group: 'The Underworld', title: 'Vendettas & Blood Feuds', tag: 'status, no money',\n    html: `<p>A player fire-kill swears the victim's family against the killer's family <b>for 7 days</b>; the heir inherits\n"
        },
        {
          "at": 140417,
          "current": "      <div class=\"routes\">GET /v1/feud/:characterId [public]</div>\n</section>\n<section id=\"skills\" aria-labelledby=\"skills-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Skills &amp; Specializations illustration\"><img src=\"/art/interior-gym.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 37</span><span>The Underworld</span></figcaption></figure>\n<span class=\"num\">Chapter 37 / The Underworld</span><a class=\"section-link\" href=\"#skills\" aria-label=\"Link to Skills &amp; Specializations\">#</a><h2 id=\"skills-title\">Skills &amp; Specializations</h2>\n<div class=\"tag\">your build</div>\n<p>Three branches, FOUR levels each — the 4th a capstone that unlocks an ACTIVE ability; points <b>come from your level</b> (<code>floor(level/4)</code> plus a small prestige bonus). Skills\n",
          "baseline": "      ${R(`GET /v1/feud/:characterId [public]`)}` },\n\n  { id: 'skills', group: 'The Underworld', title: 'Skills & Specializations', tag: 'your build',\n    html: `<p>Three branches, FOUR levels each — the 4th a capstone that unlocks an ACTIVE ability; points <b>come from your level</b> (<code>floor(level/4)</code> plus a small prestige bonus). Skills\n"
        },
        {
          "at": 142438,
          "current": "      <div class=\"routes\">GET /v1/skills · POST /v1/skills/:id · /skills/respec · /skills/respec/:id · /skills/active/:ability</div>\n</section>\n<section id=\"trades\" aria-labelledby=\"trades-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Trades (mastery) illustration\"><img src=\"/art/interior-kitchen.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 38</span><span>The Underworld</span></figcaption></figure>\n<span class=\"num\">Chapter 38 / The Underworld</span><a class=\"section-link\" href=\"#trades\" aria-label=\"Link to The Trades (mastery)\">#</a><h2 id=\"trades-title\">The Trades (mastery)</h2>\n<div class=\"tag\">learn by doing</div>\n<p>Ten <b>mastery tracks</b> earn XP from their related actions. XP cannot be bought, gifted, or traded.\n",
          "baseline": "      ${R(`GET /v1/skills · POST /v1/skills/:id · /skills/respec · /skills/respec/:id · /skills/active/:ability`)}` },\n\n  { id: 'regimen', group: 'The Basics', title: 'The Regimen & Trainer Drills', tag: 'eight disciplines',\n    html: `<p>Train eight disciplines alongside muscle, cunning and speed: <b>Roadwork</b> raises maximum energy; <b>Steady Hands</b> raises maximum nerve; <b>Iron Chin</b> discounts healing; <b>The Range</b> improves duel scores; <b>Work the Room</b> raises the daily Underworld standing budget; <b>White Knuckle</b> improves street-race scores; <b>Cool Head</b> discounts laying low; <b>Night Eyes</b> improves your convoys' guard defense.</p>\n      <p>Each discipline caps at level 25. A session costs 10 energy, earns 8–12 discipline XP and shares the core gym's cooldown. Trainer drills require the day's displayed task and award 25 XP when claimed. Read the Regimen board for trainer locations, tasks and progress.</p>\n      ${R(`GET /v1/regimen · POST /v1/regimen/:id · /v1/regimen/drill/:npc`)}` },\n\n  { id: 'trades', group: 'The Underworld', title: 'The Trades (mastery)', tag: 'learn by doing',\n    html: `<p>Ten <b>mastery tracks</b> earn XP from their related actions. XP cannot be bought, gifted, or traded.\n"
        },
        {
          "at": 144948,
          "current": "      <div class=\"routes\">GET /v1/mastery · GET /v1/leaderboard/trades</div>\n</section>\n<section id=\"underworld\" aria-labelledby=\"underworld-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Underworld (Fixers) illustration\"><img src=\"/art/interior-speakeasy.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 39</span><span>The Underworld</span></figcaption></figure>\n<span class=\"num\">Chapter 39 / The Underworld</span><a class=\"section-link\" href=\"#underworld\" aria-label=\"Link to The Underworld (Fixers)\">#</a><h2 id=\"underworld-title\">The Underworld (Fixers)</h2>\n<div class=\"tag\">the people you know</div>\n<p>Six named fixers you build standing with (0-100, for each character): <b>Doc Moretti</b> (survival),\n",
          "baseline": "      ${R(`GET /v1/mastery · GET /v1/leaderboard/trades`)}` },\n\n  { id: 'underworld', group: 'The Underworld', title: 'The Underworld (Fixers)', tag: 'the people you know',\n    html: `<p>Six named fixers you build standing with (0-100, for each character): <b>Doc Moretti</b> (survival),\n"
        },
        {
          "at": 146373,
          "current": "      <div class=\"routes\">GET /v1/underworld · POST /v1/underworld/:npc/gift|penance|favor|errand · /discharge · /gun/:id/sell</div>\n</section>\n<section id=\"wire\" aria-labelledby=\"wire-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Wire illustration\"><img src=\"/art/interior-wire.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 40</span><span>The Underworld</span></figcaption></figure>\n<span class=\"num\">Chapter 40 / The Underworld</span><a class=\"section-link\" href=\"#wire\" aria-label=\"Link to The Wire\">#</a><h2 id=\"wire-title\">The Wire</h2>\n<div class=\"tag\">information you buy</div>\n<p><b>Wiretap</b> (48 $OMR, 12 hours, up to 5); shows a rival's Law stage and heat, wealth band, operations,\n",
          "baseline": "      ${R(`GET /v1/underworld · POST /v1/underworld/:npc/gift|penance|favor|errand · /discharge · /gun/:id/sell`)}` },\n\n  { id: 'wire', group: 'The Underworld', title: 'The Wire', tag: 'information you buy',\n    html: `<p><b>Wiretap</b> (48 $OMR, 12 hours, up to 5); shows a rival's Law stage and heat, wealth band, operations,\n"
        },
        {
          "at": 147978,
          "current": "      <div class=\"routes\">GET /v1/wire · POST /v1/wire/tap/:targetId · /wire/sweep · /wire/subscribe {tier} · /wire/watch/:targetId</div>\n</section>\n<section id=\"riskpay\" aria-labelledby=\"riskpay-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Loot, safehouses &amp; revive illustration\"><img src=\"/art/interior-pvp.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 41</span><span>Risk &amp; Death</span></figcaption></figure>\n<span class=\"num\">Chapter 41 / Risk &amp; Death</span><a class=\"section-link\" href=\"#riskpay\" aria-label=\"Link to Loot, safehouses &amp; revive\">#</a><h2 id=\"riskpay-title\">Loot, safehouses &amp; revive</h2>\n<div class=\"tag\">loss rates and protection</div>\n<div class=\"loop\">A player fire-kill loots <b>25% of pocket and in-transit cash</b>, <b>50% of loose and unbonding\n      $OMR</b>, and <b>20% of staked $OMR</b>. <b>Cleared bank cash</b> avoids the killer's cut but is lost on death.\n      NPC and mod kills loot nothing.</div>\n      <p>This is why banking is a <b>timed</b> action: a deposit is exposed for 2 hours, and unstaked $OMR for 6 hours.\n      <b>Safehouse</b>: the cost increases with wealth, for each 4-hour stay; a hit cannot target you, but a jump can. It\n      prevents your own attacks and money movements. <b>Bodyguard</b> absorbs one lethal\n      hit (never the guard's own attack). <b>Revive insurance</b> (a real-ETH token); absorbs a lethal hit completely.</p>\n      <div class=\"routes\">POST /v1/safehouse · /bodyguard/offer · /bodyguard/hire/:guardId</div>\n</section>\n<section id=\"slate456\" aria-labelledby=\"slate456-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Dueling Circuit, Clue Scrolls &amp; the Season illustration\"><img src=\"/art/interior-scores.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 42</span><span>Risk &amp; Death</span></figcaption></figure>\n<span class=\"num\">Chapter 42 / Risk &amp; Death</span><a class=\"section-link\" href=\"#slate456\" aria-label=\"Link to The Dueling Circuit, Clue Scrolls &amp; the Season\">#</a><h2 id=\"slate456-title\">The Dueling Circuit, Clue Scrolls &amp; the Season</h2>\n<div class=\"tag\">ranked duels, treasure hunts and seasonal rules</div>\n<p><b>The Dueling Circuit</b> (Wet Work); the ranked ladder. List yourself with a stake cap,\n    challenge anyone listed. Stats and gear determine the contest, the stake changes hands minus the 5% rake, and\n    your <b>ELO</b> moves. Seasonal (resets every 28 days), dies with your street; lifetime wins are a dynasty\n    legend. Rematch-farming the same rival pays less each day. Pick a public <b>stance</b>: Brawler beats Gunslinger, Gunslinger beats Fencer, and Fencer beats Brawler. A favorable matchup multiplies your contest roll by 1.15; matching stances are neutral.</p>\n    <p><b>Clue Scrolls</b> (Streets) — a rare drop on any successful job starts a treasure trail: 3–7 riddles by tier,\n    each naming a district (sometimes an hour of day). Travel there and DIG. The last dig opens a <b>casket</b>\n    and counts on your lifetime diggers' legend. One hunt at a time; after a casket the streets go quiet 8h.</p>\n    <p><b>The Season</b> (the City board) — each 28-day season may carry ONE rule twist from a public pool\n    (The Crackdown, Blood in the Streets, The Gold Rush — or a vanilla Dead Quiet). The City banner tells you\n    the season's law; it snaps back at rollover.</p>\n</section>\n<section id=\"law\" aria-labelledby=\"law-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Law &amp; RICO illustration\"><img src=\"/art/interior-law.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 43</span><span>The Law</span></figcaption></figure>\n<span class=\"num\">Chapter 43 / The Law</span><a class=\"section-link\" href=\"#law\" aria-label=\"Link to The Law &amp; RICO\">#</a><h2 id=\"law-title\">The Law &amp; RICO</h2>\n<div class=\"tag\">heat, investigations and court</div>\n<figure class=\"codex-guide\"><figcaption>AT A GLANCE</figcaption><ol><li><span class=\"guide-number\">01</span><span>Watch heat</span></li><li><span class=\"guide-number\">02</span><span>Understand evidence</span></li><li><span class=\"guide-number\">03</span><span>Face the case</span></li><li><span class=\"guide-number\">04</span><span>Manage the consequences</span></li></ol></figure><p>The state reacts to your <b>heat</b>. The <b>investigation meter</b> builds from high heat and decreases\n      slowly: clean → watched → investigation → <b>indicted</b>. <code>GET /v1/law</code> is your record.</p>\n      <p><b>Escapes:</b> <b>bribe</b> (priced from case exposure, minimum $25k; unavailable after indictment), the <b>lawyer retainer</b> ($150k for 3 days, reduces the bust\n      and forfeiture), the <b>envelope</b> (90 $OMR for 7 days — halves the meter's gain, doubles its decrease).</p>\n      <div class=\"loop\"><b>The RICO bust</b> takes 30% of pocket and bank — but <b>staked $OMR and minted gear are safe, and it is NOT\n      death.</b> If you stay offline past the grace window, the state force-busts you.</div>\n      <p><b>Courtroom:</b> plea, buy the jury ($OMR), demand trial. <b>Informants:</b> <b>flip</b> a rival (drop your case,\n      add exposure to them, earn the permanent <b>rat</b> badge; a rat loses omertà); <b>witness protection</b> makes you\n      untargetable for a short time. The Foundation reduces family convictions; patrol hours increase convictions.</p>\n      <div class=\"routes\">GET /v1/law · POST /v1/law/bribe|retainer|envelope|plea|jury|trial|witpro|flip/:id</div>\n</section>\n<section id=\"pen\" aria-labelledby=\"pen-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Pen (Prison) illustration\"><img src=\"/art/interior-pen.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 44</span><span>The Law</span></figcaption></figure>\n<span class=\"num\">Chapter 44 / The Law</span><a class=\"section-link\" href=\"#pen\" aria-label=\"Link to The Pen (Prison)\">#</a><h2 id=\"pen-title\">The Pen (Prison)</h2>\n<div class=\"tag\">yard work, shanks and breakouts</div>\n<p>Every Pen action requires that you are jailed. <b>Work the yard</b> (reduces your sentence), the\n      <b>commissary</b> (shiv $5k, burner $25k, cutkit $50k), <b>protection</b> (a wealth-scaled no-shank window; a shield, so you\n      cannot shank either), <b>bribe the guard</b> (a per-second exit).</p>\n      <p><b>The shank</b>: both players jailed; spend a shiv and energy in a muscle contest. It respects revive tokens,\n      witness protection, omertà (unless a rat), and protection or the hole. A kill is a real death (no loot, no car loss,\n      no reputation); a caught attempt costs the shiv, more time, and <b>the hole</b> (solitary; you cannot act and no one\n      can shank you). <b>Yard incidents</b> (Lockdown/Riot/Visit/Toss) change the daily chances. The <b>burner phone</b>\n      calls an outside NPC hit. <b>Breakout</b>: solo (a win makes you a WANTED fugitive for 2 days) or co-op (a crew of\n      2-4).</p>\n      <div class=\"routes\">GET /v1/pen · POST /v1/pen/work|protection|bribe · /buy/:item · /shank/:id · /burner/:id · /break[/plan] · /break/:id/join|go</div>\n</section>\n<section id=\"deeds\" aria-labelledby=\"deeds-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Street Deeds &amp; Corners illustration\"><img src=\"/art/interior-legit.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 45</span><span>Endgame &amp; Going Legit</span></figcaption></figure>\n<span class=\"num\">Chapter 45 / Endgame &amp; Going Legit</span><a class=\"section-link\" href=\"#deeds\" aria-label=\"Link to Street Deeds &amp; Corners\">#</a><h2 id=\"deeds-title\">Street Deeds &amp; Corners</h2>\n<div class=\"tag\">a named street for your bloodline</div>\n<p><b>Discover and earn a property.</b> Of the city’s 2,500 permanent properties, 1,000 are available through gameplay from level 25, 1,000 are reserved for paid minting and 500 for partnerships. Select a gameplay property on the district map, then inspect its site, verify the registry record, question its witness and return to secure its title. Each of the four objectives costs 5 energy and names its required district. Alternatively, follow <b>A House With a Past</b> in the quest journal, collecting evidence and committing to its story choices. Paid NFT minting remains unavailable until the matching contracts are deployed and verified. Opening the map alone earns no progress.</p>\n      <p>Each account receives <b>one discovery claim for its lifetime</b>. Selling, extracting, losing a deed or replacing a character does not grant another. Investigation does not reserve a building: another qualified player may claim it first. Existing deeds and secondary trades remain available. Every deed keeps its permanent building, name and recorded history.</p>\n      <p>Once your current character reaches level 25, active streets you control can start earning the capped cash <b>corner take</b>. The same level requirement applies however you acquired the property. A rival's <b>shakedown</b> contests temporary control of income; it does not transfer the deed's ownership.</p>\n      <p><b>List</b> or withdraw a deed's cash sale offer, or buy a listed street from its owner. The purchase-confirmation view exposes its vault record and live balance. Extraction and any Stock Token delivery have separate launch gates described in the chain and Brokers sections; an extracted or extraction-pending street earns no in-game corner take.</p>\n      <div class=\"routes\">GET /v1/deeds · /buildings?district=:district · /discovery?district=:district · POST /v1/deeds/investigate {buildingId,actionId} · /claim {name, buildingId} · /corner · /shakedown/:targetCharacterId · /list · /unlist · /buy/:sellerCharacterId · GET /v1/deeds/vault/:sellerCharacterId</div>\n</section>\n<section id=\"store\" aria-labelledby=\"store-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Store &amp;amp; the Ledger illustration\"><img src=\"/art/interior-store.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 46</span><span>Endgame &amp; Going Legit</span></figcaption></figure>\n<span class=\"num\">Chapter 46 / Endgame &amp; Going Legit</span><a class=\"section-link\" href=\"#store\" aria-label=\"Link to The Store &amp;amp; the Ledger\">#</a><h2 id=\"store-title\">The Store &amp;amp; the Ledger</h2>\n<div class=\"tag\">real-money packages</div>\n<p><b>The Store</b> sells ETH packages for entitlements, access, cosmetics, and status. The packages contain\n",
          "baseline": "      ${R(`GET /v1/wire · POST /v1/wire/tap/:targetId · /wire/sweep · /wire/subscribe {tier} · /wire/watch/:targetId`)}` },\n\n  { id: 'store', group: 'Endgame & Going Legit', title: 'The Store &amp; the Ledger', tag: 'real-money packages',\n    html: `<p><b>The Store</b> sells ETH packages for entitlements, access, cosmetics, and status. The packages contain\n"
        },
        {
          "at": 159607,
          "current": "      <div class=\"routes\">GET /v1/store [public] · GET /v1/pass · /pass/claim</div>\n</section>\n<section id=\"legit\" aria-labelledby=\"legit-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Going Legit: uses for $OMR illustration\"><img src=\"/art/interior-legit.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 47</span><span>Endgame &amp; Going Legit</span></figcaption></figure>\n<span class=\"num\">Chapter 47 / Endgame &amp; Going Legit</span><a class=\"section-link\" href=\"#legit\" aria-label=\"Link to Going Legit: uses for $OMR\">#</a><h2 id=\"legit-title\">Going Legit: uses for $OMR</h2>\n<div class=\"tag\">staking, redemption and account benefits</div>\n<p><b>The game does not sell Stock Tokens for cash or $OMR.</b> The Brokers are a separate,\n",
          "baseline": "      ${R(`GET /v1/store [public] · GET /v1/pass · /pass/claim`)}` },\n\n  { id: 'legit', group: 'Endgame & Going Legit', title: 'Going Legit: uses for $OMR', tag: 'staking, redemption and account benefits',\n    html: `<p><b>The game does not sell Stock Tokens for cash or $OMR.</b> The Brokers are a separate,\n"
        },
        {
          "at": 161173,
          "current": "      <div class=\"routes\">POST /v1/stake · /v1/made · GET /v1/vault · /v1/window · POST /v1/landmarks/:id</div>\n</section>\n<section id=\"grillv2\" aria-labelledby=\"grillv2-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Stock Tokens &amp; OMR: implementation status illustration\"><img src=\"/art/interior-legit.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 48</span><span>Endgame &amp; Going Legit</span></figcaption></figure>\n<span class=\"num\">Chapter 48 / Endgame &amp; Going Legit</span><a class=\"section-link\" href=\"#grillv2\" aria-label=\"Link to Stock Tokens &amp; OMR: implementation status\">#</a><h2 id=\"grillv2-title\">Stock Tokens &amp; OMR: implementation status</h2>\n<div class=\"tag\">completed components and launch requirements</div>\n<p><b>The Stock Token and OMR custody program has staged implementation; code completion does not grant deployment\n",
          "baseline": "      ${R(`POST /v1/stake · /v1/made · GET /v1/vault · /v1/window · POST /v1/landmarks/:id`)}` },\n\n  { id: 'grillv2', group: 'Endgame & Going Legit', title: 'Stock Tokens & OMR: implementation status', tag: 'completed components and launch requirements',\n    html: `<p><b>The Stock Token and OMR custody program has staged implementation; code completion does not grant deployment\n"
        },
        {
          "at": 163562,
          "current": "      transaction wins canonical settlement; an empty pool cannot freeze gameplay.</p>\n</section>\n<section id=\"brokers\" aria-labelledby=\"brokers-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Brokers — Active Play &amp; Stock Tokens illustration\"><img src=\"/art/interior-legit.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 49</span><span>Endgame &amp; Going Legit</span></figcaption></figure>\n<span class=\"num\">Chapter 49 / Endgame &amp; Going Legit</span><a class=\"section-link\" href=\"#brokers\" aria-label=\"Link to The Brokers — Active Play &amp; Stock Tokens\">#</a><h2 id=\"brokers-title\">The Brokers — Active Play &amp; Stock Tokens</h2>\n<div class=\"tag\">RWA rewards, family ballot, permanent allocation</div>\n<p><b>Your deed is your RWA vault.</b> Mint your deed to receive eligible RWA distributions funded by the protocol’s tax share. When distributions are active, assets are delivered to the on-chain vault attached to your deed. Your share depends on qualifying gameplay and available funding.</p><p>No paid activation or upgrade is required. Optional permanent upgrades require renown, recent qualifying play and $OMR spending: levels 1–5 cost 150 / 450 / 1,200 / 3,000 / 9,000 $OMR, require renown 5 / 20 / 50 / 80 / 120, and add 5% / 10% / 15% / 20% / 25% reward weight. The bonus caps at 25% and applies only to epochs whose entire activity window starts on or after the next UTC day. It changes your share of a fixed funded pool, never its budget or a guaranteed payout. Spending recycles $OMR to the market shelf; it does not destroy token supply. Level follows the deed on sale; prior allocations keep their original qualifying account. Transfers, reimports and wallet changes apply bonuses only to future full reward windows beginning on or after the next UTC day; already earned allocations stay with the account that earned them. Existing paid commitments retain their multiplier until expiry, using the larger eligible multiplier without stacking. Allocations wait without expiry for an eligible on-chain deed; delivery remains subject to funding, asset and launch gates.</p><p><b>The Commission chooses the asset; verified play chooses the recipients.</b> Each seated family\n",
          "baseline": "      transaction wins canonical settlement; an empty pool cannot freeze gameplay.</p>` },\n\n  { id: 'brokers', group: 'Endgame & Going Legit', title: 'The Brokers — Active Play & Stock Tokens', tag: 'RWA rewards, family ballot, permanent allocation',\n    html: `<p><b>Your deed is your RWA vault.</b> Mint your deed to receive eligible RWA distributions funded by the protocol’s tax share. When distributions are active, assets are delivered to the on-chain vault attached to your deed. Your share depends on qualifying gameplay and available funding.</p><p>No paid activation or upgrade is required. Optional permanent upgrades require renown, recent qualifying play and $OMR spending: levels 1–5 cost 150 / 450 / 1,200 / 3,000 / 9,000 $OMR, require renown 5 / 20 / 50 / 80 / 120, and add 5% / 10% / 15% / 20% / 25% reward weight. The bonus caps at 25% and applies only to epochs whose entire activity window starts on or after the next UTC day. It changes your share of a fixed funded pool, never its budget or a guaranteed payout. Spending recycles $OMR to the market shelf; it does not destroy token supply. Level follows the deed on sale; prior allocations keep their original qualifying account. Transfers, reimports and wallet changes apply bonuses only to future full reward windows beginning on or after the next UTC day; already earned allocations stay with the account that earned them. Existing paid commitments retain their multiplier until expiry, using the larger eligible multiplier without stacking. Allocations wait without expiry for an eligible on-chain deed; delivery remains subject to funding, asset and launch gates.</p><p><b>The Commission chooses the asset; verified play chooses the recipients.</b> Each seated family\n"
        },
        {
          "at": 253904,
          "current": "      <div class=\"routes\">GET /v1/commission/ticker [public] · POST /v1/commission/ticker · GET /v1/brokers · POST /v1/brokers/activate</div>\n</section>\n<section id=\"window\" aria-labelledby=\"window-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Window &amp; the Family Yield illustration\"><img src=\"/art/interior-trade.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 50</span><span>Endgame &amp; Going Legit</span></figcaption></figure>\n<span class=\"num\">Chapter 50 / Endgame &amp; Going Legit</span><a class=\"section-link\" href=\"#window\" aria-label=\"Link to The Window &amp; the Family Yield\">#</a><h2 id=\"window-title\">The Window &amp; the Family Yield</h2>\n<div class=\"tag\">the one conversion</div>\n<p><b>Cash cannot buy $OMR — at any price, by any route.</b> There is no wash house, no laundering at\n",
          "baseline": "      ${R(`GET /v1/commission/ticker [public] · POST /v1/commission/ticker · GET /v1/brokers · POST /v1/brokers/activate`)}` },\n\n  { id: 'window', group: 'Endgame & Going Legit', title: 'The Window & the Family Yield', tag: 'the one conversion',\n    html: `<p><b>Cash cannot buy $OMR — at any price, by any route.</b> There is no wash house, no laundering at\n"
        },
        {
          "at": 258846,
          "current": "      <div class=\"routes\">GET /v1/window · POST /v1/window/redeem · GET /v1/yield [public] · GET /v1/vault · POST /v1/vault/claim</div>\n</section>\n<section id=\"estate\" aria-labelledby=\"estate-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Estate &amp; Auction House illustration\"><img src=\"/art/interior-estate.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 51</span><span>Endgame &amp; Going Legit</span></figcaption></figure>\n<span class=\"num\">Chapter 51 / Endgame &amp; Going Legit</span><a class=\"section-link\" href=\"#estate\" aria-label=\"Link to The Estate &amp; Auction House\">#</a><h2 id=\"estate-title\">The Estate &amp; Auction House</h2>\n<div class=\"tag\">status sinks</div>\n<p><b>The Estate</b> is an account-level home that survives death. Buy levels (Safe House 240 to The\n",
          "baseline": "      ${R(`GET /v1/window · POST /v1/window/redeem · GET /v1/yield [public] · GET /v1/vault · POST /v1/vault/claim`)}` },\n\n  { id: 'estate', group: 'Endgame & Going Legit', title: 'The Estate & Auction House', tag: 'status sinks',\n    html: `<p><b>The Estate</b> is an account-level home that survives death. Buy levels (Safe House 240 to The\n"
        },
        {
          "at": 260084,
          "current": "      <div class=\"routes\">GET /v1/estate · POST /v1/estate/upgrade|feature/:id|name · GET /v1/auction [public] · POST /v1/auction/:lotId/bid</div>\n</section>\n<section id=\"chain\" aria-labelledby=\"chain-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Chain — Withdrawal &amp; Bonds illustration\"><img src=\"/art/interior-trade.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 52</span><span>The Chain</span></figcaption></figure>\n<span class=\"num\">Chapter 52 / The Chain</span><a class=\"section-link\" href=\"#chain\" aria-label=\"Link to The Chain — Withdrawal &amp; Bonds\">#</a><h2 id=\"chain-title\">The Chain — Withdrawal &amp; Bonds</h2>\n<div class=\"tag\">deployment and activation required</div>\n<p>OMERTÀ uses EVM contracts for market settlement, withdrawals and asset ownership.\n",
          "baseline": "      ${R(`GET /v1/estate · POST /v1/estate/upgrade|feature/:id|name · GET /v1/auction [public] · POST /v1/auction/:lotId/bid`)}` },\n\n  { id: 'chain', group: 'The Chain', title: 'The Chain — Withdrawal & Bonds', tag: 'deployment and activation required',\n    html: `<p>OMERTÀ uses EVM contracts for market settlement, withdrawals and asset ownership.\n"
        },
        {
          "at": 263204,
          "current": "      <div class=\"routes\">POST /v1/withdraw · /gear/:id/withdraw · /wallet/challenge|verify · /character/mint</div>\n</section>\n<section id=\"growth\" aria-labelledby=\"growth-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Growth — Paths, Missions, the First Week illustration\"><img src=\"/art/interior-start.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 53</span><span>Reference</span></figcaption></figure>\n<span class=\"num\">Chapter 53 / Reference</span><a class=\"section-link\" href=\"#growth\" aria-label=\"Link to Growth — Paths, Missions, the First Week\">#</a><h2 id=\"growth-title\">Growth — Paths, Missions, the First Week</h2>\n<div class=\"tag\">progression support</div>\n<p><b>Paths</b> (L5, $10k; switch for 150 $OMR + a 7-day cooldown) — SIX careers (The Gun, The Ledger,\n",
          "baseline": "      ${R(`POST /v1/withdraw · /gear/:id/withdraw · /wallet/challenge|verify · /character/mint`)}` },\n\n  { id: 'growth', group: 'Reference', title: 'Growth — Paths, Missions, the First Week', tag: 'progression support',\n    html: `<p><b>Paths</b> (L5, $10k; switch for 150 $OMR + a 7-day cooldown) — SIX careers (The Gun, The Ledger,\n"
        },
        {
          "at": 266552,
          "current": "      <div class=\"routes\">POST /v1/path · /missions/:id · GET /v1/daily · /daily/:id/claim · POST /v1/heist · GET /v1/onboard · /onboard/:taskId/claim · GET /v1/social · /v1/social/:taskId/claim · GET /v1/leaderboard/recruiters</div>\n</section>\n<section id=\"phone\" aria-labelledby=\"phone-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"The Cellphone &amp; the Troll Box illustration\"><img src=\"/art/interior-wire.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 54</span><span>Reference</span></figcaption></figure>\n<span class=\"num\">Chapter 54 / Reference</span><a class=\"section-link\" href=\"#phone\" aria-label=\"Link to The Cellphone &amp; the Troll Box\">#</a><h2 id=\"phone-title\">The Cellphone &amp; the Troll Box</h2>\n<div class=\"tag\">talking</div>\n<p><b>The Cellphone</b> (the 📱 button up top) is your personal inbox + direct messages. The\n",
          "baseline": "      ${R(`POST /v1/path · /missions/:id · GET /v1/daily · /daily/:id/claim · POST /v1/heist · GET /v1/onboard · /onboard/:taskId/claim · GET /v1/social · /v1/social/:taskId/claim · GET /v1/leaderboard/recruiters`)}` },\n\n  { id: 'megaproject', group: 'The City & the World', title: 'The Megaproject', tag: 'the city builds a monument',\n    html: `<p>The whole server contributes to one announced monument at a time on the City tab. Contribute <b>cash</b>,\n    <b>trade goods</b> from your trunk (at catalog base value), or <b>$OMR</b> (at a fixed $83 rate). Every\n    contribution is spent permanently and grants status without combat power. Milestones are shown at 25/50/75%; when the\n    monument completes it joins <b>the skyline</b> permanently, and the plaque records every contributor, ranked\n    <b>The Architect</b> (top brick) → Foreman → Patron → Builder. The plaque is account-level: your dynasty keeps\n    its record through death. Monuments rise in order: the Cathedral Restoration → the Grand Casino → the\n    Founder's Bridge → the Colossus of the Docks.</p>` },\n  { id: 'deferred4', group: 'Money & Legit', title: 'Household, motions, house loans & ring poker', tag: 'estate staff, Commission deposits, borrowing and poker',\n    html: `<p><b>The Household &amp; the Gala</b> (Estate): staff draw daily $OMR wages on one household clock.\n    After a week unpaid, they leave. With a Butler and paid wages, a tier-2+ house can host a\n    <b>gala</b> for $OMR. It lasts four hours and records every guest. Houses rank by total $OMR spent.</p>\n    <p><b>Motions before the Commission</b> (Family): a seated boss stakes a $100k treasury deposit to put a\n    decree on the ballot. When motions exist, only those motions can be voted on. The enacted motion's deposit returns; the rest are forfeited.\n    The fifth decree, <b>THE LEVY</b>, redirects the family yield to the seated chamber, by seat, instead of the standing board.</p>\n    <p><b>The House Window</b> (Shylock) lends at 35% for 24 hours, with a level-scaled cap. Loans use only the\n    funds in its vig-fed pool. Default triggers seizure and the welsher and WANTED marks.</p>\n    <p><b>Ring Poker</b> (the Den) is multi-player hold'em with betting streets. The table holds the money:\n    cash moves only when you sit or stand; raises cap at the shortest stack; a 90s clock folds stallers; the rake\n    comes off the pot. Die at the table and your stack burns. The tournament also has a <b>bracket</b> format\n    with heats followed by a final.</p>` },\n  { id: 'slate456', group: 'Risk & Death', title: 'The Dueling Circuit, Clue Scrolls & the Season', tag: 'ranked duels, treasure hunts and seasonal rules',\n    html: `<p><b>The Dueling Circuit</b> (Wet Work); the ranked ladder. List yourself with a stake cap,\n    challenge anyone listed. Stats and gear determine the contest, the stake changes hands minus the 5% rake, and\n    your <b>ELO</b> moves. Seasonal (resets every 28 days), dies with your street; lifetime wins are a dynasty\n    legend. Rematch-farming the same rival pays less each day. Pick a public <b>stance</b>: Brawler beats Gunslinger, Gunslinger beats Fencer, and Fencer beats Brawler. A favorable matchup multiplies your contest roll by 1.15; matching stances are neutral.</p>\n    <p><b>Clue Scrolls</b> (Streets) — a rare drop on any successful job starts a treasure trail: 3–7 riddles by tier,\n    each naming a district (sometimes an hour of day). Travel there and DIG. The last dig opens a <b>casket</b>\n    and counts on your lifetime diggers' legend. One hunt at a time; after a casket the streets go quiet 8h.</p>\n    <p><b>The Season</b> (the City board) — each 28-day season may carry ONE rule twist from a public pool\n    (The Crackdown, Blood in the Streets, The Gold Rush — or a vanilla Dead Quiet). The City banner tells you\n    the season's law; it snaps back at rollover.</p>` },\n  { id: 'phone', group: 'Reference', title: 'The Cellphone & the Troll Box', tag: 'talking',\n    html: `<p><b>The Cellphone</b> (the 📱 button up top) is your personal inbox + direct messages. The\n"
        },
        {
          "at": 268388,
          "current": "    room shows only messages posted after you joined.</p>\n</section>\n<section id=\"streetlife\" aria-labelledby=\"streetlife-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Street Life illustration\"><img src=\"/art/interior-streets.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 55</span><span>Reference</span></figcaption></figure>\n<span class=\"num\">Chapter 55 / Reference</span><a class=\"section-link\" href=\"#streetlife\" aria-label=\"Link to Street Life\">#</a><h2 id=\"streetlife-title\">Street Life</h2>\n<div class=\"tag\">the corner · the black book · the call</div>\n<p><b>Word on the Street</b>: every district posts 3 daily tasks (the same board for everyone\n",
          "baseline": "    room shows only messages posted after you joined.</p>` },\n  { id: 'streetlife', group: 'Reference', title: 'Street Life', tag: 'the corner · the black book · the call',\n    html: `<p><b>Word on the Street</b>: every district posts 3 daily tasks (the same board for everyone\n"
        },
        {
          "at": 271190,
          "current": "    and refunds after a day. You cannot post from a safehouse, and a killer takes a quarter of every open favor's escrow.</p>\n</section>\n<section id=\"risks\" aria-labelledby=\"risks-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Risk factors illustration\"><img src=\"/art/interior-law.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 56</span><span>Reference</span></figcaption></figure>\n<span class=\"num\">Chapter 56 / Reference</span><a class=\"section-link\" href=\"#risks\" aria-label=\"Link to Risk factors\">#</a><h2 id=\"risks-title\">Risk factors</h2>\n<div class=\"tag\">losses, fees and launch limits</div>\n<p>These risks affect trades, withdrawals, and in-game holdings. The figures below use the current settings\n",
          "baseline": "    and refunds after a day. You cannot post from a safehouse, and a killer takes a quarter of every open favor's escrow.</p>` },\n  { id: 'risks', group: 'Reference', title: 'Risk factors', tag: 'losses, fees and launch limits',\n    html: `<p>These risks affect trades, withdrawals, and in-game holdings. The figures below use the current settings\n"
        },
        {
          "at": 274961,
          "current": "      <li><b>The complete list is unwriteable.</b> Anything not listed here is not therefore safe.</li></ul>\n</section>\n<section id=\"reference\" aria-labelledby=\"reference-title\" tabindex=\"-1\">\n<figure class=\"codex-plate\" aria-label=\"Quick Reference illustration\"><img src=\"/art/interior-start.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" width=\"1200\" height=\"675\"><figcaption><span>FIELD GUIDE / 57</span><span>Reference</span></figcaption></figure>\n<span class=\"num\">Chapter 57 / Reference</span><a class=\"section-link\" href=\"#reference\" aria-label=\"Link to Quick Reference\">#</a><h2 id=\"reference-title\">Quick Reference</h2>\n<div class=\"tag\">the things to remember</div>\n<h3>What survives death</h3><p>Your <b>$OMR</b> (liquid and staked, a killer takes a\n",
          "baseline": "      <li><b>The complete list is unwriteable.</b> Anything not listed here is not therefore safe.</li></ul>` },\n\n  { id: 'reference', group: 'Reference', title: 'Quick Reference', tag: 'the things to remember',\n    html: `<h3>What survives death</h3><p>Your <b>$OMR</b> (liquid and staked, a killer takes a\n"
        },
        {
          "at": 277294,
          "current": "      <h3>Discovery</h3><div class=\"routes\">GET /v1/rules [public] · /v1/catalog [public] · GET / (console) · /wiki (this codex) · /admin (ops, mod-key)</div>\n",
          "baseline": "      <h3>Discovery</h3>${R(`GET /v1/rules [public] · /v1/catalog [public] · GET / (console) · /wiki (this codex) · /admin (ops, mod-key)`)}\n"
        },
        {
          "at": 278270,
          "current": "      <div class=\"routes\">GET /agents (agent quickstart) · /openapi.json (OpenAPI 3.1) · /llms.txt (discovery index)</div>\n      <div class=\"routes\">GET /v1/agent/turn · POST /v1/agent/act · GET /v1/opportunities (the Opportunity Board; open actions and skill loops, ranked by estimated value) · /v1/arena (the public, banded Arena snapshot) · /v1/leaderboard/agents (the authenticated detailed agent leaderboard)</div>\n</section>\n</article>\n</main>\n<a id=\"totop\" href=\"#top\" aria-label=\"Back to the top of the Codex\">Back to top</a>\n",
          "baseline": "      ${R(`GET /agents (agent quickstart) · /openapi.json (OpenAPI 3.1) · /llms.txt (discovery index)`)}\n      ${R(`GET /v1/agent/turn · POST /v1/agent/act · GET /v1/opportunities (the Opportunity Board; open actions and skill loops, ranked by estimated value) · /v1/arena (the public, banded Arena snapshot) · /v1/leaderboard/agents (the authenticated detailed agent leaderboard)`)}` },\n];\n\nconst GROUP_ORDER = ['Start','The Basics','Money','Money & Legit','Crews & Family','The City & the World',\n  'The Underworld','Risk & Death','The Law','Endgame & Going Legit','The Chain','Reference'];\n"
        },
        {
          "at": 278805,
          "current": "<script>\nconst escText = (s) => String(s == null ? '' : s).replace(/[&<>\"']/g, (c) =>\n  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]));\nconst searchExcerpt = (text, query) => {\n  const clean = String(text || '').replace(/\\s+/g, ' ').trim();\n  const lower = clean.toLowerCase(), at = lower.indexOf(query);\n  const from = Math.max(0, at - 54), to = Math.min(clean.length, at + query.length + 110);\n  const before = clean.slice(from, at), match = clean.slice(at, at + query.length), after = clean.slice(at + query.length, to);\n  return `${from ? '…' : ''}${escText(before)}<mark>${escText(match)}</mark>${escText(after)}${to < clean.length ? '…' : ''}`;\n};\nconst nav = document.getElementById('navlist');\ndocument.getElementById('nav').classList.add('collapsed', 'js-enabled');\nnav.querySelectorAll('a.item').forEach((a) => a.addEventListener('click', () => {\n  if (matchMedia('(max-width: 900px)').matches) {\n    document.getElementById('nav').classList.add('collapsed');\n    document.getElementById('nav-toggle').setAttribute('aria-expanded', 'false');\n    document.getElementById('nav-toggle').textContent = 'Browse sections';\n",
          "baseline": "function render() {\n  const doc = document.getElementById('doc');\n  const nav = document.getElementById('navlist');\n  doc.innerHTML = `<header class=\"codex-intro\">\n    <span class=\"codex-eyebrow\">OMERTÀ / THE CITY FIELD GUIDE</span>\n    <h1>THE CODEX</h1>\n    <p>Look up the city's rules, costs, risks, and API routes.</p>\n    <nav class=\"codex-routes\" aria-label=\"Start reading\"><a href=\"#coreloop\">Learn the core loop</a><a href=\"#paths\">Choose your Path</a><a href=\"/agents\">Read the agent guide →</a></nav>\n    <div class=\"artifact-notice artifact-notice--status\"><strong>Production status:</strong> the game and ledger are live. On-chain extraction has passed devnet checks and remains closed until audit and launch approval.</div>\n  </header>`;\n  nav.innerHTML = '';\n  const groups = {};\n  for (const s of SECTIONS) (groups[s.group] = groups[s.group] || []).push(s);\n  const order = [...GROUP_ORDER.filter((g) => groups[g]), ...Object.keys(groups).filter((g) => !GROUP_ORDER.includes(g))];\n  let chapter = 0;\n  for (const g of order) {\n    const gl = document.createElement('div'); gl.className = 'grp'; gl.textContent = g; nav.appendChild(gl);\n    for (const s of groups[g]) {\n      const a = document.createElement('a'); a.className = 'item'; a.href = '#' + s.id; a.dataset.id = s.id;\n      a.textContent = s.title; nav.appendChild(a);\n      const sec = document.createElement('section'); sec.id = s.id; sec.setAttribute('aria-labelledby', s.id + '-title'); sec.tabIndex = -1;\n      sec.innerHTML = codexPlate(s, ++chapter) + `<span class=\"num\">Chapter ${String(chapter).padStart(2,'0')} / ${escText(s.group)}</span><a class=\"section-link\" href=\"#${s.id}\" aria-label=\"Link to ${escText(s.title)}\">#</a><h2 id=\"${s.id}-title\">${s.title}</h2>`\n        + `${s.tag ? `<div class=\"tag\">${s.tag}</div>` : ''}${codexGuide(s)}${s.html}`;\n      doc.appendChild(sec);\n    }\n  }\n  for (const table of doc.querySelectorAll('table')) {\n    const scroller = document.createElement('div'); scroller.className = 'table-scroll'; scroller.tabIndex = 0;\n    scroller.setAttribute('role', 'region');\n    scroller.setAttribute('aria-label', (table.closest('section')?.querySelector('h2')?.textContent || 'Codex') + ' table; scroll to see all columns');\n    table.parentNode.insertBefore(scroller, table); scroller.appendChild(table);\n"
        },
        {
          "at": 279967,
          "current": "  document.getElementById(a.dataset.id)?.focus({ preventScroll: true });\n}));\nwireScroll();\n",
          "baseline": "  nav.querySelectorAll('a.item').forEach((a) => a.addEventListener('click', () => {\n    if (matchMedia('(max-width: 900px)').matches) {\n      document.getElementById('nav').classList.add('collapsed');\n      document.getElementById('nav-toggle').setAttribute('aria-expanded', 'false');\n      document.getElementById('nav-toggle').textContent = 'Browse sections';\n    }\n    document.getElementById(a.dataset.id)?.focus({ preventScroll: true });\n  }));\n  wireScroll();\n}\n"
        },
        {
          "at": 284921,
          "current": "",
          "baseline": "render();\n"
        }
      ]
    },
    "src/agentgateway.js": {
      "current": {
        "mode": "100644",
        "blob": "7db0dd6931fb7a601b166c41a49cb30e408798fb",
        "bytes": 162488,
        "sha256": "8b1631c87b0da41bc6e287800505a970e78b65a44441366732e169b49dee72ae"
      },
      "baseline": {
        "mode": "100644",
        "blob": "b5519bcd202f7710d456b14823444bea02fba396",
        "bytes": 162422,
        "sha256": "43ff02926ee5adb6bd7f2436bd8683b1abf82b7d52ad6c81c40d8c91e15f91ed"
      },
      "inverses": [
        {
          "at": 157795,
          "current": "- Task puzzles: POST /v1/task-puzzles with {scope,targetId} issues or resumes the current puzzle; GET with the same query reads it without issuing. Required for missions m2/m11/m12 and Hustle legwork (targetId legwork, step 1). Submit puzzle:{id,answer} with the existing job action. Manual Streets crimes use a required lock challenge before the result; completing it does not guarantee a win. Hints and all constraints are public; agents remain first-class players. Puzzles are gameplay, not human verification.\n",
          "baseline": "- Task puzzles: POST /v1/task-puzzles with {scope,targetId} issues or resumes the current puzzle; GET with the same query reads it without issuing. Required for missions m2/m11/m12 and Hustle legwork (targetId legwork, step 1). Submit puzzle:{id,answer} with the existing job action. Crime preparation is optional feedback only. Hints and all constraints are public; agents remain first-class players. Puzzles are gameplay, not human verification.\n"
        }
      ]
    },
    "src/cards.js": {
      "current": {
        "mode": "100644",
        "blob": "dea6eee755b86f6860e02822c8c5a0cfaa152a69",
        "bytes": 21734,
        "sha256": "fec630f88f793a9954b451d8577aa4f599b1fbcdda84150e11213485faf3f327"
      },
      "baseline": {
        "mode": "100644",
        "blob": "f4f5822c614ef8e5d35c40ce434625161daea65a",
        "bytes": 21558,
        "sha256": "68290db71cd56b3f34f93cd01ad3e63555e9e7b812c369a2a384b364b78bf6dc"
      },
      "inverses": [
        {
          "at": 15354,
          "current": "  return `<!doctype html><html lang=\"en\" data-omerta-skin=\"retro\"><head>\n",
          "baseline": "  return `<!doctype html><html lang=\"en\"><head>\n"
        },
        {
          "at": 15547,
          "current": "<meta name=\"description\" content=\"${esc(desc)}\"><meta name=\"theme-color\" content=\"#10150f\">\n",
          "baseline": "<meta name=\"description\" content=\"${esc(desc)}\"><meta name=\"theme-color\" content=\"#0a0909\">\n"
        },
        {
          "at": 16177,
          "current": "<link rel=\"stylesheet\" href=\"/retro-console.css?v=20261202-1\">\n",
          "baseline": ""
        },
        {
          "at": 19878,
          "current": "  return `<!doctype html><html lang=\"en\" data-omerta-skin=\"retro\"><head>\n",
          "baseline": "  return `<!doctype html><html lang=\"en\"><head>\n"
        },
        {
          "at": 20071,
          "current": "<meta name=\"description\" content=\"${esc(desc)}\"><meta name=\"theme-color\" content=\"#10150f\">\n",
          "baseline": "<meta name=\"description\" content=\"${esc(desc)}\"><meta name=\"theme-color\" content=\"#0a0909\">\n"
        },
        {
          "at": 20701,
          "current": "<link rel=\"stylesheet\" href=\"/retro-console.css?v=20261202-1\">\n",
          "baseline": ""
        }
      ]
    },
    "src/deeds.js": {
      "current": {
        "mode": "100644",
        "blob": "d0e08f4522eb76ee0564d67ecdc9ede545eaf959",
        "bytes": 51989,
        "sha256": "a47c4aa08980d723844c112d021955a22fbc5c7b32bd00f30eee1a2176349df0"
      },
      "baseline": {
        "mode": "100644",
        "blob": "3bef65b9bc4245f65646895559a4e0cbd0ebe3c7",
        "bytes": 49708,
        "sha256": "cc773c26fdb76d98223c272221a7ada8da384ab2e22e5ec1664f405470ed2011"
      },
      "inverses": [
        {
          "at": 46064,
          "current": "    return `<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>A Street of OMERTÀ</title>\n<style>*{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;padding:24px;background:radial-gradient(circle at 20% 0%,#16241d 0%,#0b0e0d 55%,#070908 100%);color:#e9e4d5;font-family:Georgia,serif}main{width:min(100%,560px);padding:32px 24px;background:#131816;border:1px solid #4d5e55;border-top:3px solid #cda653;text-align:center;box-shadow:0 18px 40px rgba(0,0,0,.55)}.kicker{margin:0 0 10px;color:#7ef29a;font:700 12px/1.4 ui-monospace,monospace;letter-spacing:.16em;text-transform:uppercase}h1{margin:0 0 12px;color:#f3ecd8;letter-spacing:.04em}p{color:#c9c0b1;line-height:1.6}a{display:inline-flex;align-items:center;min-height:44px;margin-top:12px;padding:0 18px;border:1px solid #f0cf88;background:linear-gradient(180deg,#e0bd72,#b88c3a);color:#110d07;font:700 13px/1 ui-monospace,monospace;letter-spacing:.08em;text-decoration:none;text-transform:uppercase}a:focus-visible{outline:2px solid #7ef29a;outline-offset:4px}</style></head>\n<body><main><p class=\"kicker\">OMERTÀ · DEED RECORD</p><h1>A Street of OMERTÀ</h1><p>This deed has no current on-chain record.</p>\n<p><a href=\"${esc(url)}\">Enter the city →</a></p></main></body></html>`;\n",
          "baseline": "    return `<!doctype html><meta charset=\"utf-8\"><title>A Street of OMERTÀ</title>\n<body style=\"background:#0c0b0d;color:#c9c3d0;font-family:Georgia,serif;text-align:center;padding:80px\">\n<h1 style=\"color:#f4f1ea\">A Street of OMERTÀ</h1><p>This deed has no current on-chain record.</p>\n<p><a href=\"${esc(url)}\" style=\"color:#c99\">Enter the city →</a></p></body>`;\n"
        },
        {
          "at": 47479,
          "current": "    `<li><b>${esc(e.kind)}</b><span>${esc(e.detail || '')}</span></li>`).join('');\n  return `<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>${esc(deed.name)} · OMERTÀ</title>\n",
          "baseline": "    `<li><b style=\"color:hsl(280,20%,70%)\">${esc(e.kind)}</b>: ${esc(e.detail || '')}</li>`).join('');\n  return `<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>${esc(deed.name)} · OMERTÀ</title>\n"
        },
        {
          "at": 47948,
          "current": "<style>*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 18% 0%,#16241d 0%,#0b0e0d 55%,#070908 100%);color:#e9e4d5;font-family:Georgia,serif;padding:28px 16px 56px}main{max-width:740px;margin:0 auto;padding:24px;background:#131816;border:1px solid #4d5e55;border-top:3px solid #cda653;box-shadow:0 18px 40px rgba(0,0,0,.55)}.deed-art{max-width:620px;margin:0 auto 24px;line-height:0;border:1px solid #3c4a43;background:#0b0e0d;padding:8px}.deed-art svg{display:block;width:100%;height:auto}.deed-head{text-align:center;border-bottom:1px solid #313d37;padding-bottom:20px;margin-bottom:20px}.kicker{margin:0 0 8px;color:#7ef29a;font:700 11px/1.4 ui-monospace,monospace;letter-spacing:.16em;text-transform:uppercase}.deed-head h1{color:#f3ecd8;letter-spacing:2px;text-transform:uppercase;margin:0;font-size:clamp(26px,5vw,38px)}.deed-dist{color:#e0bd72;font:600 13px/1.5 ui-monospace,monospace;letter-spacing:3px;text-transform:uppercase;margin:8px 0 4px}.deed-rank{color:#c9c0b1;font-style:italic;margin:0}h2{color:#e0bd72;font:700 13px/1.4 ui-monospace,monospace;letter-spacing:2px;text-transform:uppercase;margin:0 0 12px}ul{list-style:none;padding:0;margin:0;border-top:1px solid #2b3530}li{display:flex;flex-wrap:wrap;gap:8px;padding:10px 4px;border-bottom:1px solid #2b3530;color:#d6d0c2;line-height:1.5}li b{color:#7ef29a;font:700 12px/1.5 ui-monospace,monospace;text-transform:uppercase}.cta{text-align:center;margin-top:28px}.cta a{display:inline-flex;align-items:center;min-height:44px;padding:0 20px;border:1px solid #f0cf88;background:linear-gradient(180deg,#e0bd72,#b88c3a);color:#110d07;font:700 13px/1 ui-monospace,monospace;letter-spacing:2px;text-decoration:none;text-transform:uppercase}.cta a:focus-visible{outline:2px solid #7ef29a;outline-offset:4px}.foot{text-align:center;color:#9ea9a2;font-size:13px;margin:18px 0 0}</style></head>\n<body><main>\n<div class=\"deed-art\">${deedPlateSvg(deed)}</div>\n<div class=\"deed-head\">\n  <p class=\"kicker\">OMERTÀ · STREET DEED CASE FILE</p>\n  <h1>${esc(deed.name)}</h1>\n  <p class=\"deed-dist\">${esc(deed.districtName || deed.district)}</p>\n  <p class=\"deed-rank\">${esc(deed.rank)}</p>\n",
          "baseline": "<body style=\"background:#0c0b0d;color:#c9c3d0;font-family:Georgia,serif;max-width:720px;margin:0 auto;padding:48px 20px\">\n<div class=\"deed-art\" style=\"max-width:620px;margin:0 auto 32px;line-height:0\"><style>.deed-art svg{display:block;width:100%;height:auto}</style>${deedPlateSvg(deed)}</div>\n<div style=\"text-align:center;border-bottom:1px solid #2a2530;padding-bottom:24px\">\n  <h1 style=\"color:#f4f1ea;letter-spacing:2px;text-transform:uppercase;margin:0\">${esc(deed.name)}</h1>\n  <p style=\"color:#8a8290;letter-spacing:4px;text-transform:uppercase;margin:8px 0\">${esc(deed.districtName || deed.district)}</p>\n  <p style=\"color:#a99;font-style:italic\">${esc(deed.rank)}</p>\n"
        },
        {
          "at": 50120,
          "current": "<h2>This block's history</h2>\n<ul>${rows || '<li><span>Nothing has happened here yet.</span></li>'}</ul>\n<p class=\"cta\"><a href=\"${esc(url)}\">ENTER THE CITY →</a></p>\n<p class=\"foot\">Players write this street's history. Buyers and sellers set the deed's price.</p>\n</main></body></html>`;\n",
          "baseline": "<h2 style=\"color:#c9c3d0;font-size:18px;letter-spacing:2px;text-transform:uppercase\">This block's history</h2>\n<ul style=\"line-height:1.9;color:#b0aab8\">${rows || '<li>Nothing has happened here yet.</li>'}</ul>\n<p style=\"text-align:center;margin-top:40px\"><a href=\"${esc(url)}\" style=\"color:#c99;letter-spacing:2px\">ENTER THE CITY →</a></p>\n<p style=\"text-align:center;color:#555;font-size:13px\">Players write this street's history. Buyers and sellers set the deed's price.</p>\n</body>`;\n"
        }
      ]
    },
    "src/legal.js": {
      "current": {
        "mode": "100644",
        "blob": "53564c4ef27bdd8e656992e6a0fae94444cce316",
        "bytes": 15599,
        "sha256": "b17993a3178b676f5c98d1f89c4c4ab62871efabbe558eacba8766e832a5bed0"
      },
      "baseline": {
        "mode": "100644",
        "blob": "1c8fb3a1e47b976072c68347c3736ef6e09b23ca",
        "bytes": 14783,
        "sha256": "eb30dddfa11e33846eb6bef1ca4cfc04c3766264c21d51380a492505dc015c0f"
      },
      "inverses": [
        {
          "at": 14140,
          "current": "  return { ready, html: `<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>${title} | OMERTÀ</title><link rel=\"stylesheet\" href=\"/omerta-ui.css\"><style>*{box-sizing:border-box}body{margin:0;padding:24px 16px 56px;background:radial-gradient(circle at 18% 0%,#16241d 0%,#0b0e0d 55%,#070908 100%);color:#e9e4d5;line-height:1.7}main{max-width:780px;margin:auto;padding:24px;background:#131816;border:1px solid #4d5e55;border-top:3px solid #cda653;box-shadow:0 18px 40px rgba(0,0,0,.55)}h1{margin:20px 0 16px;color:#f3ecd8;letter-spacing:.03em}h2{margin:28px 0 10px;padding-bottom:6px;border-bottom:1px solid #313d37;color:#e0bd72;font-size:20px}p,li{color:#d2ccc0}a{color:#e0bd72;text-underline-offset:4px}nav{display:flex;flex-wrap:wrap;gap:8px 14px;padding-bottom:16px;border-bottom:1px solid #313d37}nav a{display:inline-flex;align-items:center;min-height:44px;padding:0 10px;border:1px solid #3c4a43;background:#0e1311;font:600 13px/1 ui-monospace,monospace;text-decoration:none}nav a:first-child{border-color:#3fa95d;color:#7ef29a}:focus-visible{outline:2px solid #7ef29a;outline-offset:3px}</style></head><body><main><nav aria-label=\"Policies\"><a href=\"/\">OMERTÀ</a><a href=\"/privacy\">Privacy</a><a href=\"/terms\">Terms</a><a href=\"/dmca\">Copyright</a><a href=\"/resources\">Resources</a></nav><h1>${title}</h1>${body}</main></body></html>` };\n",
          "baseline": "  return { ready, html: `<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>${title} | OMERTÀ</title><link rel=\"stylesheet\" href=\"/omerta-ui.css\"><style>main{max-width:760px;margin:auto;padding:32px 20px;line-height:1.7}a{color:#e0bd72}nav{display:flex;flex-wrap:wrap;gap:16px}</style></head><body><main><nav aria-label=\"Policies\"><a href=\"/\">OMERTÀ</a><a href=\"/privacy\">Privacy</a><a href=\"/terms\">Terms</a><a href=\"/dmca\">Copyright</a><a href=\"/resources\">Resources</a></nav><h1>${title}</h1>${body}</main></body></html>` };\n"
        }
      ]
    },
    "src/path-pages.js": {
      "current": {
        "mode": "100644",
        "blob": "3a3cf0743b067aa07e090638552bfa796e99bff5",
        "bytes": 35417,
        "sha256": "033b0be28a41381eecd2522010327ebec99182d42c12bb27d7e728b2a922fd45"
      },
      "baseline": {
        "mode": "100644",
        "blob": "8654f46f973aa98a75ae8e7b786372c9e365c002",
        "bytes": 31882,
        "sha256": "db2fac693fe41d8bcd5151472768909fa7e74f55a625bc2af699881995a0bb8a"
      },
      "inverses": [
        {
          "at": 16577,
          "current": "/* Path terminal: shared retro palette with a dossier-specific accent at result. */\nbody[data-page^=\"path-\"]{color:#e7efda;background:radial-gradient(ellipse at 40% 2%,#20291c 0,transparent 52%),repeating-linear-gradient(0deg,#0b0d0a 0 3px,#0c100c 3px 4px);min-height:100vh}\nbody[data-page=\"path-quiz\"]{--path-accent:#c5ed79}\nbody[data-page^=\"path-\"] .public-nav{background:linear-gradient(#292e27,#111711);border-bottom:1px solid #616949}\n.path-intro,.result-hero{padding:clamp(20px,5vw,45px);border:1px solid #62714a;border-top:3px solid #9ba86c;box-shadow:inset 0 0 0 3px #252e20,0 8px 28px #0006;background:repeating-linear-gradient(0deg,#111b12 0 3px,#152015 3px 4px)}\n.path-shell{padding-top:clamp(23px,5vw,58px);color:#e7efda}\n.path-display{font-size:clamp(42px,6.4vw,85px);line-height:1.02}.path-display mark{display:inline-block;line-height:.94;padding:.08em .08em .09em;margin-top:.04em}\n.path-deck{color:#c7d2bb;margin-top:16px;font-size:clamp(17px,2vw,23px)}\n.path-kicker,.section-label,.effect-card[data-impact=edge] .effect-kind span:last-child,.mastery-rate{color:#bde18b}\n.quiz-frame{margin-top:24px;gap:24px}\n.quiz-card,.result-brief{min-height:0;border-color:#606953;padding:clamp(16px,3vw,29px);box-shadow:inset 0 0 0 2px #282e23,0 5px 18px #0005;background:linear-gradient(145deg,#232a23,#101710)}\n.quiz-aside{top:85px;background:#111710;border:1px solid #4b5840;border-top:2px solid #b0a473;padding:17px}\n.quiz-progress{color:#e9cc82;margin-bottom:20px;gap:12px}\n.quiz-progress__track{height:7px;padding:1px;border:1px solid #526144;background:#141b12}\n.quiz-progress__fill{background:repeating-linear-gradient(90deg,#bde18b 0 9px,#354926 9px 12px)}\n.quiz-prompt{font-size:clamp(26px,3vw,40px);margin-bottom:17px}\n.quiz-options{gap:6px}\n.quiz-option{min-height:50px;border-radius:2px;border-color:#4a5842;border-top-color:#778471;background:linear-gradient(#2a3327,#171e17);color:#e7efda;padding:9px 36px 9px 13px;box-shadow:inset 0 0 0 1px #121913}\n.quiz-option[aria-pressed=\"true\"]{border-color:#bde18b;background:#293e23;color:#f0fadb}\n.quiz-option[aria-pressed=\"true\"]::after{content:'+'}\n.quiz-error{color:#ffc8ad}\nbody[data-page^=\"path-\"] :is(a,button,[tabindex]):focus-visible{outline:2px solid #f0d696;outline-offset:3px}\n.path-index__links{grid-template-columns:repeat(auto-fit,minmax(142px,1fr));gap:6px;border:0}\n.path-index__links a{min-height:58px;border:1px solid #58664a;background:linear-gradient(#263027,#171d16)}\n.path-index__links a:hover{background:#293827}\n.path-index__links a span,.quiz-aside p,.quiz-term dt,.quiz-back{color:#bdc9b5}\nbody[data-page=\"path-result\"] .path-display mark{color:#0b110a;background:#c5ed79}\n.result-stamp{color:#c5ed79;border-color:#9dbd70}\n.effect-card,.mastery-lane,.operations-panel,.social-card,.result-footer{border-color:#58664a;background:#181f17}\n@media(max-width:480px){.path-display{font-size:clamp(39px,12vw,52px)}.quiz-prompt{font-size:27px}.quiz-frame{gap:16px}.path-index__links{grid-template-columns:1fr 1fr}.result-stamp{margin-bottom:17px}}\n@media(forced-colors:active){.path-intro,.result-hero,.quiz-aside,.quiz-option,.path-index__links a{border-color:CanvasText;box-shadow:none}}\n",
          "baseline": ""
        },
        {
          "at": 20989,
          "current": "  <header class=\"path-intro\">\n    <p class=\"path-kicker\">FIELD TERMINAL / OMERTA</p>\n    <h1 class=\"path-display\">Find your <mark>Path</mark></h1>\n    <p class=\"path-deck\">Seven calls. Six ways to make a name. Find the bonuses and tradeoffs that fit how you play.</p>\n",
          "baseline": "  <header>\n    <p class=\"path-kicker\">OMERTÀ // FIND YOUR PATH</p>\n    <h1 class=\"path-display\">Which <mark>Path</mark> suits you?</h1>\n    <p class=\"path-deck\">Answer seven questions to find which of the six Paths suits the way you play. Your result includes its bonuses and costs.</p>\n"
        },
        {
          "at": 21296,
          "current": "    <form id=\"path-quiz\" class=\"quiz-card\" novalidate hidden>\n",
          "baseline": "    <form id=\"path-quiz\" class=\"quiz-card\" novalidate>\n"
        },
        {
          "at": 21633,
          "current": "      <div data-question-host></div>\n      <button class=\"quiz-back\" type=\"button\" data-quiz-back hidden>Previous decision</button>\n",
          "baseline": "      <div data-question-host aria-live=\"polite\"></div>\n      <button class=\"quiz-back\" type=\"button\" data-quiz-back hidden>← Previous decision</button>\n"
        },
        {
          "at": 22811,
          "current": "  <noscript><p class=\"path-fine\">The quiz needs JavaScript. All six dossiers are available below.</p></noscript>\n  <nav class=\"path-index\" aria-label=\"Compare all six Paths\"><h2>Compare all six Paths</h2><div class=\"path-index__links\">${PATH_MANIFEST.map((path) => `<a href=\"${path.resultUrl}\"><span>${esc(path.archetype)}</span><strong>${esc(path.name)}</strong></a>`).join('')}</div></nav>\n",
          "baseline": "  <noscript><div class=\"path-index\"><h2>JavaScript is off. Read about each Path below.</h2><div class=\"path-index__links\">${PATH_MANIFEST.map((path) => `<a href=\"${path.resultUrl}\"><span>${esc(path.archetype)}</span><strong>${esc(path.name)}</strong></a>`).join('')}</div></div></noscript>\n"
        },
        {
          "at": 24227,
          "current": "  function render(moveFocus){\n",
          "baseline": "  function render(){\n"
        },
        {
          "at": 24476,
          "current": "    var eyebrow=node('p','quiz-eyebrow',question.eyebrow),heading=node('h2','quiz-prompt',question.prompt);heading.id='quiz-question';heading.tabIndex=-1;host.append(eyebrow,heading);\n",
          "baseline": "    var eyebrow=node('p','quiz-eyebrow',question.eyebrow),heading=node('h2','quiz-prompt',question.prompt);heading.id='quiz-question';host.append(eyebrow,heading);\n"
        },
        {
          "at": 24792,
          "current": "    question.options.forEach(function(option){var button=node('button','quiz-option',option.label);button.type='button';button.dataset.option=option.id;button.setAttribute('aria-pressed',String(answers[question.id]===option.id));button.addEventListener('click',function(){choose(question,option,button)});choices.append(button)});host.append(choices);if(moveFocus)heading.focus();\n",
          "baseline": "    question.options.forEach(function(option){var button=node('button','quiz-option',option.label);button.type='button';button.dataset.option=option.id;button.addEventListener('click',function(){choose(question,option,button)});choices.append(button)});host.append(choices);\n"
        },
        {
          "at": 25370,
          "current": "    if(index<questions.length-1){index++;error.hidden=true;render(true);return}\n",
          "baseline": "    if(index<questions.length-1){index++;render();return}\n"
        },
        {
          "at": 25649,
          "current": "    pathTrack({event:'complete',answers:answers,source:source}).then(function(result){if(!result.url)throw new Error('missing result');location.assign(result.url)}).catch(function(){busy=false;form.removeAttribute('aria-busy');error.textContent='Your result could not load. Your answers are still selected. Choose your final answer again to retry.';error.hidden=false;render(false);host.querySelector('[aria-pressed=true]').focus()});\n",
          "baseline": "    pathTrack({event:'complete',answers:answers,source:source}).then(function(result){if(!result.url)throw new Error('missing result');location.assign(result.url)}).catch(function(){busy=false;form.removeAttribute('aria-busy');error.textContent='Your result could not load. Your answers are saved here. Select your final answer to try again.';error.hidden=false;render()});\n"
        },
        {
          "at": 26088,
          "current": "  back.addEventListener('click',function(){if(index>0){index--;error.hidden=true;render(true)}});form.addEventListener('submit',function(event){event.preventDefault()});form.hidden=false;render(false);\n",
          "baseline": "  back.addEventListener('click',function(){if(index>0){index--;render()}});form.addEventListener('submit',function(event){event.preventDefault()});render();\n"
        },
        {
          "at": 34077,
          "current": "  if(!Object.hasOwn(data.pathNames,secondary)||secondary===data.id)secondary=null;\n  if(secondary){box.querySelector('[data-secondary-name]').textContent=data.pathNames[secondary];box.dataset.visible='true'}\n",
          "baseline": "  if(secondary&&secondary!==data.id&&data.pathNames[secondary]){box.querySelector('[data-secondary-name]').textContent=data.pathNames[secondary];box.dataset.visible='true'}\n"
        }
      ]
    },
    "src/server.js": {
      "current": {
        "mode": "100644",
        "blob": "5dcf406e54528de04f2c950f1da5396e509e0aa3",
        "bytes": 314994,
        "sha256": "9c4b7cd89298ee2a36a9792ba37d84d19c4ad6e4915acf9d913ef406d4ce1621"
      },
      "baseline": {
        "mode": "100644",
        "blob": "3267ca27efb276eb4d8077420a49c310a39942ae",
        "bytes": 314911,
        "sha256": "481545e4198c40ceff2614b404a40db1c1079458cda1cec6f1cde92f4d7fb15d"
      },
      "inverses": [
        {
          "at": 48770,
          "current": "    ['retro-console.css', 'text/css'], ['retro-console.js', 'application/javascript'], ['noir-ui.css', 'text/css'], ['noir-landing.css', 'text/css'], ['noir-shell.js', 'application/javascript'],\n",
          "baseline": "    ['noir-ui.css', 'text/css'], ['noir-landing.css', 'text/css'], ['noir-shell.js', 'application/javascript'],\n"
        }
      ]
    },
    "test/crime-minigame-browser.js": {
      "current": {
        "mode": "100644",
        "blob": "cc5624fd8b0b4a0d5a9ccf6718b415217344d606",
        "bytes": 10506,
        "sha256": "fbf172174c77e4d2ba415d93a5f35e04920cc54ab0580d86f060407a42917c88"
      },
      "baseline": {
        "mode": "100644",
        "blob": "43e51da3794610967b76c2ec59f9c40e5922b680",
        "bytes": 8495,
        "sha256": "710723a7e07d04671c16ad98c1f794c0fa264c1f1f22e0186798cf139e7d485d"
      },
      "inverses": [
        {
          "at": 2712,
          "current": "    const variant = process.env.OMERTA_UI_VARIANT === 'retro' ? '/?ui=retro' : '/';\n    await page.goto(`http://127.0.0.1:${app.server.address().port}${variant}`, { waitUntil: 'domcontentloaded' });\n    if (variant !== '/') {\n      await page.locator('html[data-omerta-skin=\"retro\"]').waitFor({ state: 'attached' });\n    }\n",
          "baseline": "    await page.goto(`http://127.0.0.1:${app.server.address().port}`, { waitUntil: 'domcontentloaded' });\n"
        },
        {
          "at": 3484,
          "current": "    if (variant !== '/') {\n      const wire = page.getByRole('region', { name: 'Street Wire' });\n      await wire.waitFor({ timeout: 5000 });\n      const live = (await api('GET', '/v1/me', token)).character;\n      assert.equal(await wire.locator('[data-retro-street-nerve]').textContent(), live.nerve + ' / ' + live.maxNerve);\n      if (attempts.length === 0) {\n        const daily = wire.getByRole('button', { name:'Daily Work', exact:true });\n        await daily.press('Enter');\n        assert.equal(await page.locator('[data-sect=\"streets-daily\"]').evaluate(el=>el.open),true);\n        assert.equal(await page.locator('[data-sect=\"streets-daily\"] > summary').evaluate(el=>el===document.activeElement),true);\n        assert.equal(attempts.length,0,'Opening a drawer must not submit a job.');\n        await wire.getByRole('button',{name:'Street Jobs',exact:true}).click();\n        assert.equal(await page.locator('#tab-streets .noir-job-card').first().evaluate(el=>el===document.activeElement),true);\n        const display = process.env.OMERTA_STREET_WIRE_CAPTURE;\n        if (display && attempts.length === 0) {\n          await page.evaluate(()=>document.activeElement?.blur());\n          await page.setViewportSize({width:1440,height:1000});\n          await page.evaluate(()=>window.scrollTo(0,0));\n          await page.screenshot({path:display+'-desktop.png',animations:'disabled'});\n          await page.setViewportSize({width:390,height:844});\n          await wire.evaluate(el=>window.scrollTo(0, Math.max(0,el.getBoundingClientRect().top+scrollY-144)));\n          await page.screenshot({path:display+'-mobile.png',animations:'disabled'});\n        }\n      }\n    } else assert.equal(await page.getByRole('region',{name:'Street Wire'}).count(),0,'Classic does not show the new console.');\n",
          "baseline": ""
        }
      ]
    },
    "test/crime-minigame-source-transfer.js": {
      "current": {
        "mode": "100644",
        "blob": "78cb1608fcf09ed483147202c69884ff27f34599",
        "bytes": 10823,
        "sha256": "359c5669e5f2f93ff98d43effb373da709f833bb6b94e8e4f538df842bbd34a4"
      },
      "baseline": {
        "mode": "100644",
        "blob": "346942434315f4b096a171af5a70b452ee7f5f57",
        "bytes": 10754,
        "sha256": "f4cb006c8a728332b84716cf7dd37b5a20a982f62577a2a177b090bbde45cbb0"
      },
      "inverses": [
        {
          "at": 671,
          "current": "import { retroUiActual } from '../tools/retro-ui-source-compatibility.js';\n",
          "baseline": ""
        },
        {
          "at": 9048,
          "current": "  const file = 'public/index.html', actual = retroUiActual(file);\n",
          "baseline": "  const file = 'public/index.html', actual = crimeMinigameActual(file);\n"
        }
      ]
    },
    "test/current-copy.js": {
      "current": {
        "mode": "100644",
        "blob": "da6a8f3293bd3fe31b050feccbab09df6166977e",
        "bytes": 10776,
        "sha256": "671a390a948364d27d5e3ca801daabee9366680f4e0b44614eb74d84af38c31e"
      },
      "baseline": {
        "mode": "100644",
        "blob": "b7e003ab97822f2532ac300b365888f3fffc2c39",
        "bytes": 10724,
        "sha256": "14c5dcb8977e88867a810f34abadd4947c728c1e5c9aefd264c0903a53c0a80a"
      },
      "inverses": [
        {
          "at": 364,
          "current": "const sections = [...wiki.matchAll(/<section id=\"([a-z0-9-]+)\"[^>]*>[\\s\\S]*?<h2[^>]*>([^<]*)<\\/h2>([\\s\\S]*?)<\\/section>/g)]\n  .map(([, id, title, html]) => ({ id, title, html }));\n",
          "baseline": "const sections = vm.runInNewContext(wiki.slice(wiki.indexOf('const R ='), wiki.indexOf('const GROUP_ORDER')) + '\\nSECTIONS;');\n"
        },
        {
          "at": 1331,
          "current": "  const summary = section.html.match(/<p>(.*?)<\\/p>/s)[1];\n",
          "baseline": "  const summary = section.html.match(/^<p>(.*?)<\\/p>/s)[1];\n"
        }
      ]
    },
    "test/docs.js": {
      "current": {
        "mode": "100644",
        "blob": "9c8b1a4b1c4b2c5f018353c31456f7b1b30408fa",
        "bytes": 321793,
        "sha256": "d5c6632bb9c7ad744008c55c7a43ceefb22c08bcecb5767f074ec7936db150f2"
      },
      "baseline": {
        "mode": "100644",
        "blob": "2c3bde7a9efc8ea58d205bd02cad9fdc94271576",
        "bytes": 321785,
        "sha256": "47aee13eee911746dc864cf2ae94d6f6b954b53bfc19939b234980bab48825d8"
      },
      "inverses": [
        {
          "at": 88455,
          "current": "  const webStart = wikiWeb.indexOf('<section id=\"risks\"');\n",
          "baseline": "  const webStart = wikiWeb.indexOf(\"id: 'risks'\");\n"
        },
        {
          "at": 88592,
          "current": "  const webEnd = wikiWeb.indexOf('</section>', webStart);\n",
          "baseline": "  const webEnd = wikiWeb.indexOf('{ id:', webStart + 10);\n"
        }
      ]
    },
    "test/grand-strategy-source-transfer.js": {
      "current": {
        "mode": "100644",
        "blob": "a52263b59db13bd1b7f7079f43bdcae449c4996e",
        "bytes": 16089,
        "sha256": "12eec64b5bad959300dcd96bafb781abd7b73312a64e48ca43405ad8b5c1401a"
      },
      "baseline": {
        "mode": "100644",
        "blob": "2dc535d071ef91d76102fa3621d939168967f872",
        "bytes": 16020,
        "sha256": "ffb2c1407de2e7d6579f5f893b1ca6e3fa4eb22fe2f447be31825f65d4d0c3f6"
      },
      "inverses": [
        {
          "at": 406,
          "current": "import { retroUiActual } from '../tools/retro-ui-source-compatibility.js';\n",
          "baseline": ""
        },
        {
          "at": 8097,
          "current": "const currentObserved = retroUiActual(observedFile);\n",
          "baseline": "const currentObserved = crimeMinigameActual(observedFile);\n"
        }
      ]
    },
    "test/hardening.js": {
      "current": {
        "mode": "100644",
        "blob": "f213ffe298830957b51cd04b73047c94e5052ef3",
        "bytes": 142571,
        "sha256": "e793dadae8f122b33ba43cb9cbb803240e68a83305d20a2d8f5717bc3356f730"
      },
      "baseline": {
        "mode": "100644",
        "blob": "cf843bcf3d0c5e4fc41c48144143e5ddf6fa75da",
        "bytes": 142435,
        "sha256": "48575d5fa8462f5b1b8dfce88e44b29f6d080fc4f1f27b13ad677c8a668cfb67"
      },
      "inverses": [
        {
          "at": 32107,
          "current": "  && /Local command MCP hosts \\(STDIO\\)/i.test(ag.body) && /ChatGPT web requires a remote MCP connection/i.test(ag.body)\n  && /does not\\s+provide a hosted connector/i.test(ag.body) && /HTTP directly/i.test(ag.body)\n",
          "baseline": "  && /Any MCP-capable client/i.test(ag.body) && /HTTP directly/i.test(ag.body)\n"
        }
      ]
    },
    "test/native-garage-source-transfer.js": {
      "current": {
        "mode": "100644",
        "blob": "3f6a63e5eeba775afd0692a20b3e486a2ebcb6a3",
        "bytes": 10375,
        "sha256": "5fe160dd35468422c064bb08dfd875df4d9766c15a62d66fc6548b0abfccaacc"
      },
      "baseline": {
        "mode": "100644",
        "blob": "d3ccb791645784a1309d348b87fd2b6df7e3c638",
        "bytes": 10306,
        "sha256": "f0996dcde14aecbec07e9639d0dec7d337cbf6b096a639e241a8c1a7f6593280"
      },
      "inverses": [
        {
          "at": 371,
          "current": "import { retroUiActual } from '../tools/retro-ui-source-compatibility.js';\n",
          "baseline": ""
        },
        {
          "at": 4785,
          "current": "const currentObserved = retroUiActual(observedFile);\n",
          "baseline": "const currentObserved = crimeMinigameActual(observedFile);\n"
        }
      ]
    },
    "test/nativegarage-browser.js": {
      "current": {
        "mode": "100644",
        "blob": "f0c5a8282d8ab5ea5c1d618dbe03acae37686c3c",
        "bytes": 22896,
        "sha256": "5e52b4942d0b827612eb98ed5572b6ba30506b51c43bd7305016ada078d7387c"
      },
      "baseline": {
        "mode": "100644",
        "blob": "b1a5480e084b9c93fb10bfcec5fcc0a9dd2cb5ae",
        "bytes": 21945,
        "sha256": "4daa7dee8d4a5ade0cefa526d0917849d5a6f1ae3595aabca93c5f0a42e20788"
      },
      "inverses": [
        {
          "at": 1980,
          "current": "const retro = process.env.OMERTA_TEST_RETRO_GARAGE === '1';\nconst artifacts = path.resolve(retro ? 'output/retro-garage-ui' : 'output/native-garage-ui');\n",
          "baseline": "const artifacts = path.resolve('output/native-garage-ui');\n"
        },
        {
          "at": 5997,
          "current": "  async function go(page, tab) {\n    if (!retro) return page.locator('#tab-control-' + tab).evaluate(node => node.click());\n    const directory = page.locator('#retro-city-directory');\n    await directory.locator('summary').click();\n    await directory.locator('[data-retro-tab=\"' + tab + '\"]').click();\n    await page.locator('#screen-main[data-retro-surface=\"' + tab + '\"]').waitFor();\n  }\n",
          "baseline": ""
        },
        {
          "at": 10003,
          "current": "    await page.goto(retro ? base + '/?ui=retro' : base, { waitUntil: 'domcontentloaded' });\n",
          "baseline": "    await page.goto(base, { waitUntil: 'domcontentloaded' });\n"
        },
        {
          "at": 10288,
          "current": "    if (!migrated) await go(page, 'garage');\n",
          "baseline": "    if (!migrated) await page.locator('#tab-control-garage').evaluate(node => node.click());\n"
        },
        {
          "at": 10428,
          "current": "  async function close(context) {\n    await context.unrouteAll({ behavior: 'wait' });\n    await context.close();\n  }\n",
          "baseline": ""
        },
        {
          "at": 12369,
          "current": "  await close(disabledLane.context);\n",
          "baseline": "  await disabledLane.context.close();\n"
        },
        {
          "at": 13238,
          "current": "  await go(migratedLane.page, 'start');\n",
          "baseline": "  await migratedLane.page.locator('#tab-control-start').evaluate(node => node.click());\n"
        },
        {
          "at": 13800,
          "current": "  await close(migratedLane.context);\n",
          "baseline": "  await migratedLane.context.close();\n"
        },
        {
          "at": 14545,
          "current": "  await close(rejected.context);\n",
          "baseline": "  await rejected.context.close();\n"
        },
        {
          "at": 15131,
          "current": "  await close(wrongWallet.context);\n",
          "baseline": "  await wrongWallet.context.close();\n"
        },
        {
          "at": 15730,
          "current": "  await close(wrongChain.context);\n",
          "baseline": "  await wrongChain.context.close();\n"
        },
        {
          "at": 16868,
          "current": "  await close(changedSession.context);\n",
          "baseline": "  await changedSession.context.close();\n"
        },
        {
          "at": 18436,
          "current": "  await close(salvage.context);\n",
          "baseline": "  await salvage.context.close();\n"
        },
        {
          "at": 19333,
          "current": "  await close(approval.context);\n",
          "baseline": "  await approval.context.close();\n"
        },
        {
          "at": 19585,
          "current": "  await go(recovery.page, 'start');\n  await go(recovery.page, 'garage');\n",
          "baseline": "  await recovery.page.locator('#tab-control-start').evaluate(node => node.click());\n  await recovery.page.locator('#tab-control-garage').evaluate(node => node.click());\n"
        },
        {
          "at": 20475,
          "current": "  await close(recovery.context);\n",
          "baseline": "  await recovery.context.close();\n"
        },
        {
          "at": 20609,
          "current": "  if (retro) {\n    const energy = await mobile.page.locator('.ng-energy').evaluate(el => getComputedStyle(el).backgroundColor);\n    assert.equal(energy, 'rgb(19, 28, 18)', 'energy uses the retro instrument panel');\n    const target = await action(mobile.page, 'requestGta').boundingBox();\n    assert.ok(target?.height >= 44, 'boost is a phone-sized target');\n    check('retro instrument and minimum action height');\n  }\n",
          "baseline": ""
        },
        {
          "at": 22101,
          "current": "  await close(mobile.context);\n",
          "baseline": "  await mobile.context.close();\n"
        },
        {
          "at": 22748,
          "current": "  for (const context of browser?.contexts() ?? []) await context.unrouteAll({ behavior: 'wait' });\n",
          "baseline": ""
        }
      ]
    },
    "tools/crime-minigame-source-compatibility.js": {
      "current": {
        "mode": "100644",
        "blob": "dc000d7452d6ca9bf397cb7092fe27744b6f646c",
        "bytes": 11489,
        "sha256": "cb2272a2d2a951c0cfe48c9f541eb2a27d1c0df8636359643f5e5d5c4d125cf8"
      },
      "baseline": {
        "mode": "100644",
        "blob": "8da20d0ae4151ec497cb72d074c8c1197aac56e7",
        "bytes": 10137,
        "sha256": "66bb326130ac91b3e2681bfa1245ad69e0c2095d50cc15b74217ef839609904b"
      },
      "inverses": [
        {
          "at": 358,
          "current": "import { RETRO_UI_SOURCE, RETRO_UI_GENERATED_FILES, qualifyRetroUiRelease,\n  retroUiPredecessorActual, retroUiHistoricalInput, retroUiHistoricalEntry,\n  retroUiHistoricalRecord } from './retro-ui-source-compatibility.js';\n",
          "baseline": ""
        },
        {
          "at": 4966,
          "current": "  const allowedRetro = new Set([\n    ...Object.keys(RETRO_UI_SOURCE.files || {}),\n    ...Object.keys(RETRO_UI_SOURCE.additions || {}),\n    ...RETRO_UI_GENERATED_FILES,\n  ]);\n",
          "baseline": ""
        },
        {
          "at": 5235,
          "current": "    .filter(Boolean).every((file) => excluded.has(file) || allowedRetro.has(file)),\n    'No unreviewed authored changes may follow the fixed successor candidate');\n  qualifyRetroUiRelease();\n",
          "baseline": "    .filter(Boolean).every((file) => excluded.has(file)), 'No authored changes may follow the fixed successor candidate');\n"
        },
        {
          "at": 5958,
          "current": "  let actual = retroUiPredecessorActual(file);\n  if (!actual) {\n    const rawHead = git('ls-tree', 'HEAD', '--', file).trim(), rawIndex = git('ls-files', '--stage', '--', file).trim();\n    const stat = fs.lstatSync(file);\n    assert(stat.isFile() && !stat.isSymbolicLink(), 'Regular physical reviewed source required');\n    const descriptor = fs.openSync(file, 'r');\n    let rawPhysical;\n    try { rawPhysical = readActualPhysical(descriptor); } finally { fs.closeSync(descriptor); }\n    const rawCommitted = execFileSync('git', ['--no-replace-objects', 'show', 'HEAD:' + file], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });\n    const match = rawHead.match(/^(100644|100755) blob ([a-f0-9]{40})\\t/);\n    assert(match, 'Genuine current HEAD must equal the reviewed minigame successor');\n    actual = { head: { mode: match[1], blob: match[2] }, index: rawIndex,\n      committed: rawCommitted, physical: rawPhysical, regular: stat.isFile(), symbolic: stat.isSymbolicLink() };\n  }\n  const { index, committed, physical } = actual;\n  assert.equal(entry(file, actual.head, 'tree'), entry(file, pin, 'tree'), 'Genuine current HEAD must equal the reviewed minigame successor');\n",
          "baseline": "  const head = git('ls-tree', 'HEAD', '--', file).trim(), index = git('ls-files', '--stage', '--', file).trim();\n  assert.equal(head, entry(file, pin, 'tree'), 'Genuine current HEAD must equal the reviewed minigame successor');\n"
        },
        {
          "at": 7255,
          "current": "",
          "baseline": "  const stat = fs.lstatSync(file), physical = readActualPhysical(file);\n  assert(stat.isFile() && !stat.isSymbolicLink(), 'Regular physical reviewed source required');\n  const committed = execFileSync('git', ['--no-replace-objects', 'show', 'HEAD:' + file], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });\n"
        },
        {
          "at": 7593,
          "current": "  return actual;\n",
          "baseline": "  return { head: { mode: pin.mode, blob: pin.blob }, index, committed, physical,\n    regular: stat.isFile(), symbolic: stat.isSymbolicLink() };\n"
        },
        {
          "at": 7612,
          "current": "function reconstructBaseline(file, input) {\n  assert(known(file), 'No predecessor reconstruction for added or unknown source');\n",
          "baseline": "export function qualifyCrimeMinigameSource(file, input) {\n  assert.equal(arguments.length, 2); definition(); assert(known(file), 'No predecessor reconstruction for added or unknown source');\n"
        },
        {
          "at": 8502,
          "current": "  return { current, baselineText, row };\n}\nexport function qualifyCrimeMinigameSource(file, input) {\n  input = retroUiHistoricalInput(file, input);\n  assert.equal(arguments.length, 2); definition();\n  const { baselineText } = reconstructBaseline(file, input);\n",
          "baseline": ""
        },
        {
          "at": 9068,
          "current": "  input = retroUiHistoricalInput(file, input);\n",
          "baseline": ""
        },
        {
          "at": 9272,
          "current": "  definition();\n  const baseline = reconstructBaseline(file, input).baselineText;\n  crimeMinigameActual(file);\n",
          "baseline": "  const baseline = qualifyCrimeMinigameSource(file, input).baselineText;\n"
        },
        {
          "at": 9558,
          "current": "  input = retroUiHistoricalEntry(file, input, kind);\n",
          "baseline": ""
        },
        {
          "at": 10004,
          "current": "  actual = retroUiHistoricalRecord(file, actual);\n",
          "baseline": ""
        },
        {
          "at": 10176,
          "current": "  const baseline = Buffer.from(reconstructBaseline(file, genuine.committed).baselineText);\n",
          "baseline": "  const baseline = Buffer.from(qualifyCrimeMinigameSource(file, genuine.committed).baselineText);\n"
        }
      ]
    },
    "tools/native-garage-enterprise-source.js": {
      "current": {
        "mode": "100644",
        "blob": "9e539851c0f9e7f5c93c5986bdd7fa5f21eda047",
        "bytes": 4052,
        "sha256": "15d4ec588f26e5faca350bd90cb37dcefafa206ec4126163e101f7ddc445ddee"
      },
      "baseline": {
        "mode": "100644",
        "blob": "ad95d4efb8551f60fcc3a1ff18663202bcf2eea4",
        "bytes": 3167,
        "sha256": "f56586cc88c39644bb8405db7eb16356373ab10a255a31830248bfea58409c17"
      },
      "inverses": [
        {
          "at": 327,
          "current": "import { RETRO_UI_SOURCE, retroUiActual, retroUiHistoricalInput } from './retro-ui-source-compatibility.js';\n",
          "baseline": ""
        },
        {
          "at": 1147,
          "current": "  const retroRow = RETRO_UI_SOURCE.files?.[file];\n  if (retroRow && sha(bytes) === retroRow.current.sha256 && blob(bytes) === retroRow.current.blob) {\n    const actualRetro = retroUiActual(file);\n    assert.equal(current.type, 'blob');\n    assert.equal(current.mode, actualRetro.head.mode);\n    assert.equal(current.blob, actualRetro.head.blob);\n    assert(bytes.equals(actualRetro.committed), 'Enterprise execution must use the complete genuine retro UI successor');\n    const restored83 = Buffer.from(retroUiHistoricalInput(file, bytes.toString('utf8')));\n    current = { ...current, mode: retroRow.baseline.mode, blob: retroRow.baseline.blob };\n    bytes = restored83;\n    if (sha(bytes) === expected.sha256 && blob(bytes) === expected.blob) return { current, bytes };\n  }\n",
          "baseline": ""
        }
      ]
    },
    "tools/native-garage-source-transfer.js": {
      "current": {
        "mode": "100644",
        "blob": "8b44e97467683fb256c57b2bdec0cd1114d86701",
        "bytes": 14865,
        "sha256": "1ec9862578941f987a31db55d53f07307be8051862360ddbf7f2854efd8236a4"
      },
      "baseline": {
        "mode": "100644",
        "blob": "25ac3e910e672cfb9d88cbd16fb93c7ee1202184",
        "bytes": 14654,
        "sha256": "10d488f480edfd0ed9ba990473e208cf8304847448cd8a9e1462932fe66c630c"
      },
      "inverses": [
        {
          "at": 591,
          "current": "import { RETRO_UI_SOURCE, RETRO_UI_GENERATED_FILES } from './retro-ui-source-compatibility.js';\n",
          "baseline": ""
        },
        {
          "at": 13764,
          "current": "    ...CRIME_MINIGAME_GENERATED_FILES, ...Object.keys(RETRO_UI_SOURCE.files), ...Object.keys(RETRO_UI_SOURCE.additions),\n    ...RETRO_UI_GENERATED_FILES]);\n",
          "baseline": "    ...CRIME_MINIGAME_GENERATED_FILES]);\n"
        }
      ]
    }
  },
  "additions": {
    ".github/workflows/retro-ui.yml": {
      "mode": "100644",
      "blob": "1f86da9290cfd9b1de55925a542142979bff71c6",
      "bytes": 1783,
      "sha256": "d029bcac395af89663d000f23a973c18ace9112cc9e55062f71f882ccd2e95f3"
    },
    "docs/superpowers/plans/2026-11-28-retro-console.md": {
      "mode": "100644",
      "blob": "b46687e1f5ce6ee52e706855b35e11fdc64727b1",
      "bytes": 1367,
      "sha256": "ed22d0366295f03490083eef7c8bff3d58e32547d8b31ae02b86b081b8011d5b"
    },
    "docs/superpowers/plans/2026-11-28-retro-coverage.md": {
      "mode": "100644",
      "blob": "5e49b549e49c21ebc4353d44efcf6e30b6e8f435",
      "bytes": 43064,
      "sha256": "c6d7c6b3453282953529d7001a2e0dcf00682514d2161493b105a91c0678a0e4"
    },
    "public/retro-console.css": {
      "mode": "100644",
      "blob": "2ba4094a6f0edaf3ad9109b0788f683c39486fb2",
      "bytes": 85094,
      "sha256": "9123704a65a78e50e96b3377f648ff590508515bdc84791d1bacb85aca6a6eb2"
    },
    "public/retro-console.js": {
      "mode": "100644",
      "blob": "ac5a5b2c0b4e7f3c0363e56a902ba18fc88b9580",
      "bytes": 58428,
      "sha256": "76bb350953e3356615f0afc041da0af315b9adb5b6f1bbad52533705ccf0bb6b"
    },
    "test/retro-bank-browser.js": {
      "mode": "100644",
      "blob": "fbedb0761c2c9ab9f22f09c14922b428c1d15713",
      "bytes": 6008,
      "sha256": "92969a7213fcdb831f95b8375c051ee0251c1d4be9a83acb587b819d8e0a6803"
    },
    "test/retro-business-browser.js": {
      "mode": "100644",
      "blob": "7fe5ebaf53147986d56c9da0a6361d82e4957ea9",
      "bytes": 4950,
      "sha256": "dcf3d048b828f61bc7d64a184e4ebb07907f5faef9348a0e83d57ef7695d2f8c"
    },
    "test/retro-capital-browser.js": {
      "mode": "100644",
      "blob": "f427af4a3e9b4e53918f1c9aa589bc8bb84fe39e",
      "bytes": 4720,
      "sha256": "b9ff25f1f0fe852614d7ff8ca19c6e5786ed0bd90c60b4dc62150e210c0e17eb"
    },
    "test/retro-city-wire-browser.js": {
      "mode": "100644",
      "blob": "6e8149f39e921c4f73eb3ce6aa0619be4ffa20f9",
      "bytes": 4159,
      "sha256": "f04533f74bdc0eb132f1dbd44cd5d350aafbf0a1e69ea5ca755d661c5f1c9a06"
    },
    "test/retro-command-center-browser.js": {
      "mode": "100644",
      "blob": "07a9ce5c585d1f442f57042fe84f093bc997a7b4",
      "bytes": 5456,
      "sha256": "e3789761f5bc5aea4bdc4237d04c7d06eeb26bc455956027ddbd78cd46c7dd25"
    },
    "test/retro-console-browser.js": {
      "mode": "100644",
      "blob": "53f5c2236e2877433cc22952bc95723b59d45f74",
      "bytes": 15162,
      "sha256": "44f0eeec13ea1b504ac14f005f79e14ce471ea303d02434f4bd07eec15346fd4"
    },
    "test/retro-console.test.js": {
      "mode": "100644",
      "blob": "061bc748d113db15776a7e06dcd4ee2df30bb559",
      "bytes": 4482,
      "sha256": "afbcdcb86c6a5f5d51f016a09adacd61285e51bd3fed52150d3fdd71b4115986"
    },
    "test/retro-content-desk-browser.js": {
      "mode": "100644",
      "blob": "d06f174e2e6a443ea42656261edf97a0df87af77",
      "bytes": 5055,
      "sha256": "e47ef6ebe39b0c6741f18d466d84cdcf625b6c7aad44cdca36f84cf9660b872c"
    },
    "test/retro-crew-browser.js": {
      "mode": "100644",
      "blob": "3937f4717230feb9bdf4253fffed41da5d2fd81b",
      "bytes": 5480,
      "sha256": "344101535f040d8c3c5352c665dc7629d8654b296172499806db5fc3ce908c0f"
    },
    "test/retro-docket-browser.js": {
      "mode": "100644",
      "blob": "eacb63ad571e5801e56e79fa1a50a930b6d0ac4c",
      "bytes": 6819,
      "sha256": "ef59e5a42321ae100c1d6f05e885bfca3bda3f0e7196fa059998f46fde0410e2"
    },
    "test/retro-empire-browser.js": {
      "mode": "100644",
      "blob": "4d2d43509f77a45097f5686f87761b85d99a9337",
      "bytes": 5638,
      "sha256": "7237c95d440fae20a36f98f738b8412ca3d3cc3961f31c67a51e5b1928808153"
    },
    "test/retro-estate-browser.js": {
      "mode": "100644",
      "blob": "3eeca5c4657c33c7cc683903b18ba96eaf5c2c92",
      "bytes": 5037,
      "sha256": "7e8bde251581968d884a67ec0a13a0ca2e9dacbd75fae477618359473cc16f4b"
    },
    "test/retro-field-journal-browser.js": {
      "mode": "100644",
      "blob": "60a74b413631c95d178a6c96edfc66e63a55fb7e",
      "bytes": 5557,
      "sha256": "a435197c63e592c8296b7d7b354c5d2d3ecff9e668cae0719bc501a6843c8a61"
    },
    "test/retro-first-week-browser.js": {
      "mode": "100644",
      "blob": "636b19db2a2bd0de9cd9fd0eb695e88d3aaf5cae",
      "bytes": 5947,
      "sha256": "8b2df5288318c777300ef9954e40ea962879ddce21af130acde41e51737a2554"
    },
    "test/retro-kitchen-browser.js": {
      "mode": "100644",
      "blob": "71002dee17df5ff181a39b207cc55f55426ae7f9",
      "bytes": 5779,
      "sha256": "fcb9e4fedf94f25eb5441478edcfa714754d44af684e7846ccd4558aedb16d25"
    },
    "test/retro-loans-browser.js": {
      "mode": "100644",
      "blob": "a91950cc560eb8f8625748441b8a3324487240c7",
      "bytes": 6043,
      "sha256": "5efb66faa99129cb0a7de04f95dd6855cce644ef9abdb0423eaef1ab5cb9bd9e"
    },
    "test/retro-market-browser.js": {
      "mode": "100644",
      "blob": "ca9cbf39d92879553851ed3d72823068b909e797",
      "bytes": 6682,
      "sha256": "03a7daa81f253b17ca53e96bf5fbfe083f8918bdde43297c78832bb7d3142693"
    },
    "test/retro-nightlife-browser.js": {
      "mode": "100644",
      "blob": "a5ffac82c33ba65548ae39b91be1cddcfd59c71a",
      "bytes": 6002,
      "sha256": "e7b0b54c568c721e53aae8bf92e563ac12cfc2f360c1d3f6a34442568f15c4d8"
    },
    "test/retro-pit-den-browser.js": {
      "mode": "100644",
      "blob": "ddd96c59b5a49470b9bb3495bac6adca31efa034",
      "bytes": 7496,
      "sha256": "5ca93d460696621331af4fd379629255e85d0b5230816162f7c1db3e0be52558"
    },
    "test/retro-player-record-browser.js": {
      "mode": "100644",
      "blob": "3c0d091d3cc12c47a977959acaec9004e6a621d1",
      "bytes": 4876,
      "sha256": "8934478d432a666e1daab7415f67d1bbaed1601a45bf0401ded216edde2535c2"
    },
    "test/retro-port-browser.js": {
      "mode": "100644",
      "blob": "ea61ae06e3f4f49af3589c5aefbf0b081987fa53",
      "bytes": 5580,
      "sha256": "00ee719e43705ee064b9f24c9b37a8360621d752c601c9a72aee433837f6c0fb"
    },
    "test/retro-progress-browser.js": {
      "mode": "100644",
      "blob": "a81d6bde14cff864af11c31e0f02621e0d1c7fa3",
      "bytes": 5558,
      "sha256": "26a396eb2646360913bb97be007860128c13434a58f6ac51d1322daec7db86da"
    },
    "test/retro-protection-browser.js": {
      "mode": "100644",
      "blob": "03426b56c63f992023176dab5a0b0f5e553bfc85",
      "bytes": 4763,
      "sha256": "3566e54832a5032548f3b9107d70b4fac8c8d8ef0d5395fb427954fb6e22d872"
    },
    "test/retro-public-agent-setup-browser.js": {
      "mode": "100644",
      "blob": "0d27d198380a434cc2faf7b6585b90d691961549",
      "bytes": 3863,
      "sha256": "11c2d8098639c4b9885ec50d905d6611244202be9537b35922da306cfe51ef41"
    },
    "test/retro-public-arena-browser.js": {
      "mode": "100644",
      "blob": "f3125373e3127d8c101a1afc7df466068d637b31",
      "bytes": 4259,
      "sha256": "0df206f511cd402bb2f38a5b2670b402c044af39959d8b8262dfe890565d0f72"
    },
    "test/retro-public-boot-browser.js": {
      "mode": "100644",
      "blob": "168562f92d70dd2d82f1e2fce347fa629021564f",
      "bytes": 3782,
      "sha256": "72cfaa06fbfa3b13350eff207a97f4fbdbb3a6def6f0c6768ae4d618b6728096"
    },
    "test/retro-public-codex-browser.js": {
      "mode": "100644",
      "blob": "9e5b75c886d384dcf23fb494f47a3835876c93c1",
      "bytes": 3771,
      "sha256": "6a549e518938b49b009fb0d85a3e6c234431989ca1571b0f3de94eaad3c474d0"
    },
    "test/retro-public-deed-browser.js": {
      "mode": "100644",
      "blob": "9b6d8e96a78ddc62a7e1bf7cbe6206d6b5cc846f",
      "bytes": 2719,
      "sha256": "83e51e7d53c1f419a31cacbb0e57c31e8d6309f9a838810479b8c10ebdd90b33"
    },
    "test/retro-public-defi-browser.js": {
      "mode": "100644",
      "blob": "2436357917304fa3e2cd9ceb020136d60c019796",
      "bytes": 3844,
      "sha256": "abe7e59d2e0d114dbb575e9334754b3735dda216357c25524efa4aed3f06f334"
    },
    "test/retro-public-fees-browser.js": {
      "mode": "100644",
      "blob": "48a8b7e9efa94fddfe0f6625de53c1776ad8de40",
      "bytes": 4141,
      "sha256": "d7e5448a77c1912ccd0efafe8dbadcb6897641c83cb7ca272579dbb23d0bf268"
    },
    "test/retro-public-first-night-browser.js": {
      "mode": "100644",
      "blob": "0ab8c2f7d7a174a08b2a47f505da4c740e020b74",
      "bytes": 2967,
      "sha256": "1b881d72324ecd25c3aa5505978e3b495babf9b4f2d02a91cdbe112031892113"
    },
    "test/retro-public-parity-browser.js": {
      "mode": "100644",
      "blob": "596b84f300af4cb19f5e5e22b4a5e3a6ee471d9e",
      "bytes": 5755,
      "sha256": "08e9d7c3d1a8fb60a9eeb64cbfd90edc41efb51ab3a832f3f93fac7f33965f2d"
    },
    "test/retro-public-path-browser.js": {
      "mode": "100644",
      "blob": "562694a18e34e8fc9783fa1d8bda5b1cd616ffb0",
      "bytes": 4671,
      "sha256": "adef699340daf5e0fff9adcf7269fc87f6f0b614f24cf516c1b93a44a53d8056"
    },
    "test/retro-scores-browser.js": {
      "mode": "100644",
      "blob": "5e41a7afa07a4d85b4dedf28bce2073641ce35c4",
      "bytes": 6081,
      "sha256": "d76f38a292f13506e7be82d4cb783c14e1a6161a6c6a6f2ae71579bdf3f410c2"
    },
    "test/retro-social-roles-browser.js": {
      "mode": "100644",
      "blob": "0afcff609a36023540bdcae05959ae5a282f4cb3",
      "bytes": 6961,
      "sha256": "1d50f59ba7a609ac6c80a3dfaf09c823a3aa0df3455d1a35dd4fea2804e64862"
    },
    "test/retro-store-tools-browser.js": {
      "mode": "100644",
      "blob": "a8e6ba7a433bb35da05a45e9b212ac03c9d55a9e",
      "bytes": 5488,
      "sha256": "ee76976181895cca1f537e32d423358edfe16ad1334597bfaadc34abd5413199"
    },
    "test/retro-switchboard-browser.js": {
      "mode": "100644",
      "blob": "e71ac2bf6f0f6fc5e36490ad4b67f24441387d19",
      "bytes": 7488,
      "sha256": "d09e9d912dcda27ae5239a0f576f31889d5d79876cb377a9023dadd2ee55b94c"
    },
    "test/retro-ui-source-transfer.js": {
      "mode": "100644",
      "blob": "c4b01f317c348346c0b3f48618ef43385c1aeb3c",
      "bytes": 9944,
      "sha256": "968e1b8f2f79ab796e45926f66a026ce0ba216e2530f845e68304bb6db4a62e0"
    },
    "test/retro-venue-roster-browser.js": {
      "mode": "100644",
      "blob": "ac4a6a16e72c9b566329c6c253e5cb9548b43f13",
      "bytes": 6266,
      "sha256": "96580ac602af7320a41565b097b3ad46a7f1bb8a02fb69c3d03ddf15edfb0471"
    },
    "tools/retro-ui-source-compatibility.js": {
      "mode": "100644",
      "blob": "34eaae9c35906010a27d17470ff0c84fe144577f",
      "bytes": 10790,
      "sha256": "ed3ef76d49c038ae67faa0439a55569396ef660e87e0c47b44271a2a905c5d7c"
    },
    "tools/seal-retro-ui-source.js": {
      "mode": "100644",
      "blob": "9f0cdda7d11c79c7f1276bfc3e320b0eea95e539",
      "bytes": 3909,
      "sha256": "5bff314c6b1d89670cc4646155eb4448492cfbc462b0b97be9871cae8c6d64c4"
    }
  }
});
export const RETRO_UI_SOURCE_SHA256 = '8903829accc6ba64743f236c1545153cc561789dd2ca1d115ece33923064ba59';
