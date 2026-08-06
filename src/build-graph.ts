import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

/**
 * Dependency graph builder.
 *
 * Edge semantics (producer -> consumer):
 *   A -> B  means  tool A produces a value that can satisfy a REQUIRED input of tool B.
 *
 * Two-stage hybrid matching:
 *   1. Heuristic pass: normalize identifier-like input params and output fields,
 *      match producers to consumers on canonical field names + type. Fast, high precision
 *      for the obvious cases (thread_id, message_id, file_id, calendar_id, repo, owner...).
 *   2. LLM refinement pass: for each required input, ask the model which candidate
 *      producer tools genuinely satisfy it (semantic match using descriptions), and
 *      whether the input is inherently USER-PROVIDED (free text, a search query, a body).
 *
 * Output: graph.json  { nodes, edges, userInputs }  consumed by render.ts
 */

// ----------------------------- types -----------------------------

interface RawParamSchema {
  type?: string;
  description?: string;
  title?: string;
  examples?: unknown[];
  $ref?: string;
  items?: RawParamSchema;
  properties?: Record<string, RawParamSchema>;
}

interface RawTool {
  slug: string;
  name: string;
  description?: string;
  inputParameters?: {
    type?: string;
    properties?: Record<string, RawParamSchema>;
    required?: string[];
    $defs?: Record<string, RawParamSchema>;
  };
  outputParameters?: {
    type?: string;
    properties?: Record<string, RawParamSchema>;
    required?: string[];
    $defs?: Record<string, RawParamSchema>;
  };
  toolkit?: { slug?: string };
  isDeprecated?: boolean;
}

interface RequiredInput {
  param: string;
  canonical: string;
  type: string;
  description: string;
}

interface ProducedField {
  field: string;
  canonical: string;
  type: string;
  description: string;
}

interface ToolInfo {
  slug: string;
  name: string;
  toolkit: string;
  description: string;
  requires: RequiredInput[];
  produces: ProducedField[];
}

interface Edge {
  source: string; // producer slug
  target: string; // consumer slug
  input: string; // the required param on target that source satisfies
  via: string; // producer field
  confidence: "heuristic" | "llm";
}

// ----------------------------- helpers -----------------------------

// Canonicalize an identifier-ish name so message_id / messageId / id-of-message align.
function canonicalize(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2") // camelCase -> snake
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// Does this field name look like an ID / handle that one tool would hand to another?
// Bare, unqualified names that carry NO resource identity on their own.
// "id"/"name"/"url" only mean something in context ("the id OF WHAT?"), so they must
// never form edges by themselves — otherwise every tool that emits some "id" links to
// every tool that needs some "id". These are treated as context/user-provided instead.
const GENERIC_BARE = new Set([
  "id",
  "ids",
  "name",
  "names",
  "url",
  "uri",
  "key",
  "keys",
  "path",
  "ref",
  "type",
  "value",
  "status",
  "title",
  "label",
  "owner", // github: repo owner — user/context supplied, not a tool output
  "repo",
  "repository",
  "username",
  "user",
  "email",
  "address",
  "number",
  "index",
  "slug",
  "code",
  "token",
  "query",
  "q",
  "filter",
  "display_name",
]);

// A usable handle is resource-QUALIFIED: <resource>_<id|token|number|sha|url|key|...>.
// e.g. message_id, thread_id, spreadsheet_id, file_id, pull_number, commit_sha.
// The leading resource token is what gives the handle identity and lets us require
// producer and consumer to agree on the SAME resource.
const HANDLE_SUFFIX = /_(id|ids|token|number|sha|key|url|uri|gid|rid)$/;

function looksLikeHandle(canonical: string): boolean {
  if (GENERIC_BARE.has(canonical)) return false;
  // must be qualified (have a resource prefix before the suffix)
  if (!HANDLE_SUFFIX.test(canonical)) return false;
  const prefix = canonical.replace(HANDLE_SUFFIX, "");
  return prefix.length >= 2; // reject bare "_id" etc.
}

// The resource identity of a handle: message_id -> "message", spreadsheet_id -> "spreadsheet".
// Two handles connect only if their resource keys match.
function resourceKey(canonical: string): string {
  return canonical.replace(HANDLE_SUFFIX, "");
}

// Free-text-ish inputs that almost always come from the user, not another tool.
function looksUserProvided(canonical: string, type: string): boolean {
  if (type !== "string" && type !== "integer" && type !== "number") return false;
  if (GENERIC_BARE.has(canonical)) return true;
  return /(query|body|text|message_body|subject|title|content|description|prompt|snippet|note|comment_text|q|owner|repo|username)$/.test(
    canonical
  );
}

function resolveRef(
  ref: string,
  defs: Record<string, RawParamSchema> | undefined
): RawParamSchema | undefined {
  const key = ref.replace("#/$defs/", "");
  return defs?.[key];
}

// Walk an output schema and collect leaf field names it exposes (one level into
// the primary data object + nested $defs one hop deep). Good enough to know a tool
// "produces a thread_id" without exploding on deep recursion.
function collectProducedFields(tool: RawTool): ProducedField[] {
  const out: ProducedField[] = [];
  const op = tool.outputParameters;
  if (!op) return out;
  const defs = op.$defs;
  const seen = new Set<string>();

  function visit(schema: RawParamSchema | undefined, depth: number) {
    if (!schema || depth > 3) return;
    let s = schema;
    if (s.$ref) {
      const r = resolveRef(s.$ref, defs);
      if (r) s = r;
    }
    if (s.properties) {
      for (const [fname, fschema] of Object.entries(s.properties)) {
        let fs = fschema;
        if (fs.$ref) {
          const r = resolveRef(fs.$ref, defs);
          if (r) fs = { ...r, description: fs.description ?? r.description };
        }
        const canonical = canonicalize(fname);
        const type = fs.type ?? (fs.$ref ? "object" : "string");
        if (
          (type === "object" || type === "array") &&
          (fs.properties || fs.items)
        ) {
          visit(fs.items ?? fs, depth + 1);
        }
        // record scalar handle-like fields as producible
        if (looksLikeHandle(canonical) && !seen.has(canonical)) {
          seen.add(canonical);
          out.push({
            field: fname,
            canonical,
            type: typeof type === "string" ? type : "string",
            description: fs.description ?? "",
          });
        }
      }
    }
    if (s.items) visit(s.items, depth + 1);
  }

  // Start from the top-level output properties (usually { data, error, successful }).
  if (op.properties) {
    for (const v of Object.values(op.properties)) visit(v, 0);
  }
  return out;
}

function collectRequiredInputs(tool: RawTool): RequiredInput[] {
  const ip = tool.inputParameters;
  if (!ip?.properties) return [];
  const required = new Set(ip.required ?? []);
  const out: RequiredInput[] = [];
  for (const [pname, pschema] of Object.entries(ip.properties)) {
    if (!required.has(pname)) continue;
    out.push({
      param: pname,
      canonical: canonicalize(pname),
      type: pschema.type ?? "string",
      description: pschema.description ?? "",
    });
  }
  return out;
}

// ----------------------------- load -----------------------------

async function loadTools(path: string): Promise<RawTool[]> {
  try {
    const raw = await readFile(path, "utf-8");
    const parsed = JSON.parse(raw);
    const arr: RawTool[] = Array.isArray(parsed)
      ? parsed
      : (parsed.items ?? parsed.tools ?? []);
    return arr;
  } catch {
    console.warn(`(skip) could not read ${path}`);
    return [];
  }
}

// ----------------------------- LLM -----------------------------

const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY;
const MODEL = process.env.DEPGRAPH_MODEL ?? "anthropic/claude-haiku-4.5";

async function llmJson(system: string, user: string): Promise<any | null> {
  if (!OPENROUTER_KEY) return null;
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENROUTER_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });
    if (!res.ok) {
      console.warn(`  LLM HTTP ${res.status}`);
      return null;
    }
    const data = await res.json();
    let text: string = data?.choices?.[0]?.message?.content ?? "";
    text = text.replace(/```json|```/g, "").trim();
    // models occasionally wrap the JSON in prose — extract the outermost object
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end > start) text = text.slice(start, end + 1);
    return JSON.parse(text);
  } catch (e) {
    console.warn(`  LLM parse/error: ${(e as Error).message}`);
    return null;
  }
}

// Disk cache of LLM verdicts. Keyed by the semantic question being asked —
// (canonical param, type, candidate slugs, model) — NOT by consumer tool, since
// e.g. `pull_number` poses the identical question for all ~27 GitHub tools that
// require it. One verdict serves the whole group, and re-runs are free.
const CACHE_PATH = ".llm-cache.json";

interface CachedVerdict {
  satisfied_by?: string[];
  user_provided?: string | boolean;
}

async function loadVerdictCache(): Promise<Record<string, CachedVerdict>> {
  try {
    return JSON.parse(await readFile(CACHE_PATH, "utf-8"));
  } catch {
    return {};
  }
}

function verdictKey(
  req: RequiredInput,
  candSlugs: string[],
  toolkit: string
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        canonical: req.canonical,
        type: req.type,
        toolkit,
        candidates: [...candSlugs].sort(),
        model: MODEL,
      })
    )
    .digest("hex")
    .slice(0, 16);
}

// ----------------------------- main build -----------------------------

async function main() {
  const files = ["googlesuper_tools.json", "github_tools.json"];
  const rawTools: RawTool[] = [];
  for (const f of files) rawTools.push(...(await loadTools(f)));

  const tools: ToolInfo[] = rawTools
    .filter((t) => t.slug && !t.isDeprecated)
    .map((t) => ({
      slug: t.slug,
      name: t.name ?? t.slug,
      toolkit: t.toolkit?.slug ?? "unknown",
      description: t.description ?? "",
      requires: collectRequiredInputs(t),
      produces: collectProducedFields(t),
    }));

  console.log(`Loaded ${tools.length} tools.`);

  // Index producers by canonical field for fast heuristic lookup.
  const producersByCanonical = new Map<string, ToolInfo[]>();
  for (const t of tools) {
    for (const p of t.produces) {
      const list = producersByCanonical.get(p.canonical) ?? [];
      list.push(t);
      producersByCanonical.set(p.canonical, list);
    }
  }

  const heuristicStart = Date.now();
  const edges: Edge[] = [];
  const userInputs: { tool: string; param: string; reason: string }[] = [];
  const edgeKey = (e: Edge) => `${e.source}->${e.target}:${e.input}`;
  const seenEdges = new Set<string>();

  // ---- Stage 1: heuristic ----
  // For each required input, if a producer exposes the same canonical handle, link it.
  const unresolved: { tool: ToolInfo; req: RequiredInput }[] = [];

  for (const consumer of tools) {
    for (const req of consumer.requires) {
      if (looksUserProvided(req.canonical, req.type)) {
        userInputs.push({
          tool: consumer.slug,
          param: req.param,
          reason: "free-text/user-supplied",
        });
        continue;
      }
      // Only resource-qualified handles (message_id, spreadsheet_id, …) can form edges.
      // Bare/generic names never do — they are context the caller supplies.
      if (!looksLikeHandle(req.canonical)) {
        userInputs.push({
          tool: consumer.slug,
          param: req.param,
          reason: "unqualified/context input",
        });
        continue;
      }
      const reqResource = resourceKey(req.canonical);
      const producers = (producersByCanonical.get(req.canonical) ?? []).filter(
        (p) =>
          // a handle minted by one service is meaningless to another — a Gmail
          // thread_id can never satisfy a GitHub notification thread_id, even
          // though the canonical names collide. Handles never cross toolkits.
          p.toolkit === consumer.toolkit &&
          // require the producer to expose the SAME resource handle
          p.produces.some(
            (f) =>
              looksLikeHandle(f.canonical) &&
              resourceKey(f.canonical) === reqResource
          )
      );
      const matched = producers.filter((p) => p.slug !== consumer.slug);
      if (matched.length > 0) {
        for (const p of matched) {
          const via =
            p.produces.find((f) => f.canonical === req.canonical)?.field ??
            req.param;
          const e: Edge = {
            source: p.slug,
            target: consumer.slug,
            input: req.param,
            via,
            confidence: "heuristic",
          };
          if (!seenEdges.has(edgeKey(e))) {
            seenEdges.add(edgeKey(e));
            edges.push(e);
          }
        }
      } else if (looksLikeHandle(req.canonical)) {
        // Handle-like but no exact producer found -> send to LLM to reason about.
        unresolved.push({ tool: consumer, req });
      } else {
        // Not a handle, not obviously user text -> likely user/context provided.
        userInputs.push({
          tool: consumer.slug,
          param: req.param,
          reason: "no producer; likely context/user-provided",
        });
      }
    }
  }

  console.log(
    `Heuristic pass: ${edges.length} edges, ${unresolved.length} unresolved required inputs, ` +
      `${userInputs.length} user-inputs, ${Date.now() - heuristicStart}ms.`
  );

  // ---- Stage 2: LLM refinement ----
  // The unresolved inputs collapse heavily: many tools require the same param
  // (pull_number, issue_number, comment_id...) and pose the identical semantic
  // question. So: group by verdict key, make ONE call per group (checking the
  // disk cache first), then fan the verdict back out to every group member.
  if (OPENROUTER_KEY) {
    const llmStart = Date.now();
    const toolBySlug = new Map(tools.map((t) => [t.slug, t]));

    // Token-overlap shortlist, restricted to the consumer's own toolkit (handles
    // never cross services — see the Stage 1 comment). Computed without consumer
    // exclusion so identical (param, toolkit) inputs share a shortlist and thus
    // a cache key; self-edges are filtered at fan-out instead.
    function shortlist(req: RequiredInput, toolkit: string): ToolInfo[] {
      const tokens = new Set(req.canonical.split("_").filter((x) => x.length > 2));
      const scored: { t: ToolInfo; score: number }[] = [];
      for (const t of tools) {
        if (t.toolkit !== toolkit) continue;
        let score = 0;
        for (const p of t.produces) {
          for (const tok of p.canonical.split("_")) {
            if (tokens.has(tok)) score += 1;
          }
        }
        if (score > 0) scored.push({ t, score });
      }
      return scored
        .sort((a, b) => b.score - a.score)
        .slice(0, 12)
        .map((s) => s.t);
    }

    interface Group {
      req: RequiredInput; // representative
      cands: ToolInfo[];
      members: { tool: ToolInfo; req: RequiredInput }[];
    }
    const groups = new Map<string, Group>();
    for (const u of unresolved) {
      const cands = shortlist(u.req, u.tool.toolkit);
      if (cands.length === 0) {
        userInputs.push({
          tool: u.tool.slug,
          param: u.req.param,
          reason: "no candidate producer (llm shortlist empty)",
        });
        continue;
      }
      const key = verdictKey(u.req, cands.map((c) => c.slug), u.tool.toolkit);
      const g = groups.get(key);
      if (g) g.members.push(u);
      else groups.set(key, { req: u.req, cands, members: [u] });
    }

    const cache = await loadVerdictCache();
    const pending = [...groups.entries()];
    let cacheHits = 0;
    let llmCalls = 0;
    let llmResolved = 0;
    const CONCURRENCY = 6;
    let idx = 0;

    async function resolveGroup(key: string, g: Group): Promise<void> {
      let ans: CachedVerdict | null = cache[key] ?? null;
      if (ans) {
        cacheHits++;
      } else {
        const system =
          "You map tool dependencies. Given a REQUIRED input of a consumer tool and a list of candidate producer tools, decide which candidates genuinely produce a value that can satisfy that input. Consider field names AND descriptions. If the input is something only a human/end-user would supply (free text, a natural-language query, an arbitrary title/body), return it as user_provided. Respond ONLY with JSON, no prose, no markdown.";
        const user = JSON.stringify({
          input: {
            param: g.req.param,
            type: g.req.type,
            description: g.req.description,
          },
          candidates: g.cands.map((c) => ({
            slug: c.slug,
            description: c.description.slice(0, 160),
            produces: c.produces.map((p) => p.field).slice(0, 10),
          })),
          respond_with: {
            satisfied_by: ["<candidate slug>", "..."],
            user_provided: "true|false",
          },
        });
        ans = await llmJson(system, user);
        llmCalls++;
        if (ans) cache[key] = ans;
      }

      for (const { tool: consumer, req } of g.members) {
        if (ans?.satisfied_by?.length) {
          for (const slug of ans.satisfied_by) {
            const p = toolBySlug.get(slug);
            if (!p || p.slug === consumer.slug) continue;
            const e: Edge = {
              source: slug,
              target: consumer.slug,
              input: req.param,
              via: "(semantic)",
              confidence: "llm",
            };
            if (!seenEdges.has(edgeKey(e))) {
              seenEdges.add(edgeKey(e));
              edges.push(e);
              llmResolved++;
            }
          }
        } else if (String(ans?.user_provided) === "true") {
          userInputs.push({
            tool: consumer.slug,
            param: req.param,
            reason: "llm: user-provided",
          });
        } else {
          userInputs.push({
            tool: consumer.slug,
            param: req.param,
            // a null ans means the call itself failed — don't disguise that as a verdict
            reason: ans ? "llm: no satisfier" : "llm: call failed (unresolved)",
          });
        }
      }
    }

    async function worker() {
      while (idx < pending.length) {
        const [key, g] = pending[idx++]!;
        await resolveGroup(key, g);
      }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
    await writeFile(CACHE_PATH, JSON.stringify(cache, null, 2), "utf-8");
    console.log(
      `LLM pass: ${unresolved.length} inputs -> ${groups.size} unique questions ` +
        `(${cacheHits} cached, ${llmCalls} API calls), +${llmResolved} edges, ` +
        `${((Date.now() - llmStart) / 1000).toFixed(1)}s.`
    );
  } else {
    console.log("No OPENROUTER_API_KEY -> skipping LLM refinement.");
  }

  // ---- assemble graph ----
  const usedSlugs = new Set<string>();
  for (const e of edges) {
    usedSlugs.add(e.source);
    usedSlugs.add(e.target);
  }
  // include every tool as a node (even isolated) so the graph shows roots/leaves
  const nodes = tools.map((t) => {
    const outDeg = edges.filter((e) => e.source === t.slug).length;
    const inDeg = edges.filter((e) => e.target === t.slug).length;
    return {
      id: t.slug,
      label: t.name,
      toolkit: t.toolkit,
      requiredCount: t.requires.length,
      isRoot: inDeg === 0, // nothing needs to run before it
      inDeg,
      outDeg,
    };
  });

  const graph = {
    generatedAt: new Date().toISOString(),
    stats: {
      tools: tools.length,
      edges: edges.length,
      heuristicEdges: edges.filter((e) => e.confidence === "heuristic").length,
      llmEdges: edges.filter((e) => e.confidence === "llm").length,
      userInputs: userInputs.length,
    },
    nodes,
    edges,
    userInputs,
  };

  await writeFile("graph.json", JSON.stringify(graph, null, 2), "utf-8");
  console.log("Wrote graph.json");
  console.log(graph.stats);
}

main();
