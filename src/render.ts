import { readFile, writeFile } from "node:fs/promises";

// Reads graph.json and emits a single self-contained graph.html (Cytoscape via CDN).
// Nodes are colored by toolkit; roots (nothing must run before them) are outlined.
// Edge = producer -> consumer (A produces a value a required input of B needs).

const graph = JSON.parse(await readFile("graph.json", "utf-8"));

const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Composio Tool Dependency Graph</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/cytoscape/3.30.2/cytoscape.min.js"></script>
<style>
  html,body{margin:0;height:100%;font-family:system-ui,sans-serif;background:#0f1115;color:#e6e6e6}
  #cy{width:100vw;height:100vh;display:block}
  #panel{position:fixed;top:12px;left:12px;background:#1a1d24;padding:12px 14px;border-radius:10px;
    font-size:13px;line-height:1.5;box-shadow:0 4px 20px rgba(0,0,0,.4);max-width:320px;z-index:10}
  #panel h1{font-size:14px;margin:0 0 6px}
  .stat{color:#9aa4b2}
  .legend span{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:5px;vertical-align:middle}
  input{width:100%;padding:6px 8px;margin-top:8px;border-radius:6px;border:1px solid #333;background:#0f1115;color:#e6e6e6}
  #info{position:fixed;bottom:12px;left:12px;background:#1a1d24;padding:10px 12px;border-radius:10px;
    font-size:12px;max-width:360px;z-index:10;display:none}
</style>
</head>
<body>
<div id="panel">
  <h1>Tool Dependency Graph</h1>
  <div class="stat">${graph.stats.tools} tools · ${graph.stats.edges} edges
    (${graph.stats.heuristicEdges} heuristic / ${graph.stats.llmEdges} llm)</div>
  <div class="stat">${graph.stats.userInputs} user-provided inputs</div>
  <div class="legend" style="margin-top:8px">
    <span style="background:#4f9cf9"></span>googlesuper
    <span style="background:#a78bfa;margin-left:10px"></span>github
  </div>
  <div class="stat" style="margin-top:6px">◯ thick outline = root (no precursor)</div>
  <input id="search" placeholder="filter tools… (e.g. thread, repo, file)" />
</div>
<div id="info"></div>
<div id="cy"></div>
<script>
  const DATA = ${JSON.stringify({ nodes: graph.nodes, edges: graph.edges })};
  const color = tk => tk === "github" ? "#a78bfa" : "#4f9cf9";

  const elements = [];
  for (const n of DATA.nodes) {
    elements.push({ data: {
      id: n.id, label: n.label, toolkit: n.toolkit,
      isRoot: n.isRoot, inDeg: n.inDeg, outDeg: n.outDeg
    }});
  }
  for (const e of DATA.edges) {
    elements.push({ data: {
      id: e.source + "__" + e.target + "__" + e.input,
      source: e.source, target: e.target,
      input: e.input, confidence: e.confidence
    }});
  }

  const cy = cytoscape({
    container: document.getElementById("cy"),
    elements,
    style: [
      { selector: "node", style: {
        "background-color": ele => color(ele.data("toolkit")),
        "width": ele => 12 + 4 * Math.min(ele.data("outDeg"), 10),
        "height": ele => 12 + 4 * Math.min(ele.data("outDeg"), 10),
        "label": "", "border-width": 0
      }},
      { selector: "node[?isRoot]", style: {
        "border-width": 3, "border-color": "#f5f5f5"
      }},
      { selector: "edge", style: {
        "width": 1, "line-color": "#3a4150", "target-arrow-color": "#3a4150",
        "target-arrow-shape": "triangle", "curve-style": "bezier", "opacity": 0.5,
        "arrow-scale": 0.7
      }},
      { selector: "edge[confidence = 'llm']", style: { "line-color": "#e0a34f", "target-arrow-color": "#e0a34f" }},
      { selector: ".hl", style: { "label": "data(label)", "color":"#fff", "font-size":"9px",
        "text-background-color":"#000","text-background-opacity":0.6,"text-background-padding":"2px",
        "z-index":99 }},
      { selector: ".faded", style: { "opacity": 0.08 }},
    ],
    layout: { name: "cose", animate: false, nodeRepulsion: 8000, idealEdgeLength: 60, padding: 30 },
  });

  const info = document.getElementById("info");
  cy.on("tap", "node", ev => {
    const n = ev.target;
    cy.elements().addClass("faded").removeClass("hl");
    const nb = n.closedNeighborhood();
    nb.removeClass("faded").addClass("hl");
    info.style.display = "block";
    info.innerHTML = "<b>" + n.data("label") + "</b><br>" + n.id +
      "<br>toolkit: " + n.data("toolkit") +
      "<br>needed-before: " + n.data("inDeg") + " · enables: " + n.data("outDeg");
  });
  cy.on("tap", ev => { if (ev.target === cy) { cy.elements().removeClass("faded hl"); info.style.display="none"; }});

  document.getElementById("search").addEventListener("input", e => {
    const q = e.target.value.trim().toLowerCase();
    if (!q) { cy.elements().removeClass("faded hl"); return; }
    cy.elements().addClass("faded").removeClass("hl");
    const hits = cy.nodes().filter(n => (n.data("label")+" "+n.id).toLowerCase().includes(q));
    hits.removeClass("faded").addClass("hl");
    hits.connectedEdges().removeClass("faded");
    hits.neighborhood().removeClass("faded");
  });
</script>
</body>
</html>`;

await writeFile("graph.html", html, "utf-8");
console.log("Wrote graph.html");
