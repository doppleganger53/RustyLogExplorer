import assert from "node:assert/strict";
import test from "node:test";
import { diagramLayout, boxHeight, boxWidth } from "../test-results/js/models/diagram-layout.js";

const node = (id, kind) => ({ id, kind, label: id, setting: null });
const link = (from, to, field, status = "resolved") => ({ from, to, field, status, role: "value" });
const state = () => ({ expanded: new Set(), collapsed: new Set() });

test("Control preserves ETHOS order, shared uses, parallel fields and omits isolated objects", () => {
  const nodes = [node("input", "control"), node("mixes[15]", "mix"), node("mixes[2]", "mix"),
    node("mixes[6]", "mix"), node("unused", "control"), node("out", "output"), node("direct", "curve")];
  const links = [link("input", "mixes[2]", "rate1"), link("input", "mixes[2]", "rate2"),
    link("mixes[15]", "out", "destination1"), link("mixes[2]", "out", "destination2"), link("direct", "out", "curve")];
  const { boxes, routes } = diagramLayout({ nodes, links, overview: true, state: state() });
  assert.equal(boxes.length, nodes.length - 2);
  assert(!boxes.some(b => b.id === "unused"));
  assert.deepEqual(boxes.filter(b => b.members[0].kind === "mix").sort((a,b) => a.y - b.y).map(b => b.id),
    ["mixes[2]", "mixes[15]"]);
  assert.deepEqual(routes.map(r => r.link), links);
  assert.notEqual(routes[0].path, routes[1].path);
});

test("Only verified logic chains fold, with both consumers and their original link identities retained", () => {
  const nodes = [node("source", "control"), ...["a", "b", "c"].map(id => node(id, "logic")),
    node("sound", "function"), node("timer", "function")];
  const links = [link("source", "a", "input"), link("a", "b", "first"), link("b", "a", "cycle"),
    link("c", "b", "maybe", "unresolved"), link("b", "sound", "trigger"), link("a", "timer", "condition")];
  const view = { nodes, links, overview: true, state: state() };
  const { boxes, routes } = diagramLayout(view);
  assert.deepEqual(boxes.find(b => b.id === "a").members.map(n => n.id), ["a", "b"]);
  assert.deepEqual(routes.map(r => r.link), [links[0], ...links.slice(3)]);
  assert.ok(boxes.find(b => b.id === "source").x < boxes.find(b => b.id === "a").x);
  assert.ok(boxes.find(b => b.id === "a").x < boxes.find(b => b.id === "sound").x);
  view.state.expanded.add("a");
  assert.equal(diagramLayout(view).boxes.length, nodes.length);
  const detail = diagramLayout({ ...view, overview: false, state: state() });
  assert.equal(detail.routes.length, links.length);
  assert.ok(detail.routes.every((r,i) => r.link === links[i]));
});

test("Dense fan-in and cycles stay inside the scene with no box overlaps", () => {
  const nodes = [node("input", "source"), node("output", "output")];
  const links = [link("output", "output", "self")];
  for (let i = 0; i < 160; i++) {
    const id = "mixes[" + i + "]";
    nodes.push(node(id, "mix"));
    links.push(link("input", id, id + ".source"), link(id, "output", id + ".target"));
  }
  const { boxes, routes, width, height } = diagramLayout({ nodes, links, overview: true, state: state() });
  assert.equal(routes.length, links.length);
  assert.ok(boxHeight <= 34 && height < 160 * 55);
  const output = boxes.find(b => b.id === "output");
  for (const { link, path } of routes) {
    const from = boxes.find(b => b.id === link.from);
    const to = boxes.find(b => b.id === link.to);
    const coords = path.match(/[\d.]+/g).map(Number);
    assert.ok(coords[1] > from.y && coords[1] < from.y + boxHeight);
    const endY = coords.at(link.field === "self" ? -2 : -1);
    assert.ok(endY > to.y && endY < to.y + boxHeight);
    if (link.field === "self") assert.ok(coords[3] > 0 && coords[3] < output.y);
  }
  for (const a of boxes) {
    assert.ok(a.x >= 0 && a.x + boxWidth <= width && a.y >= 0 && a.y + boxHeight <= height);
    assert.ok(boxes.every(b => a === b || Math.abs(b.x - a.x) >= boxWidth || Math.abs(b.y - a.y) >= boxHeight));
  }
});

test("Control anchors the selected column and separates configured modes from trims", () => {
  const controls = ["slider:Right", "switch:SB", "stick:Rudder", "stick:Throttle", "pot:P2",
    "stick:Elevator", "switch:SA", "stick:Aileron", "slider:Left", "pot:P1"].map(id => {
    const [kind, name] = id.split(":");
    return { id, kind, name };
  });
  const nodes = [...controls.map(c => node(c.id, "control")), node("fm", "mode"), node("trim", "trim"),
    node("mixes[4]", "mix"), node("mixes[0]", "mix"), node("channels[10]", "output"), node("channels[2]", "output")];
  const links = [...controls.map(c => link(c.id, "mixes[0]", c.id)), link("switch:SB", "fm", "condition"), link("fm", "trim", "active"),
    link("trim", "mixes[4]", "trim"), link("mixes[0]", "channels[10]", "target"),
    link("mixes[4]", "channels[2]", "target")];
  const layout = order => diagramLayout({ controls, nodes, links, overview: true, state: { ...state(), order } });
  const ids = (order, kind) => layout(order).boxes.filter(b => b.members[0].kind === kind).map(b => b.id);
  assert.deepEqual(ids("inputs", "control"), ["stick:Aileron", "stick:Elevator", "stick:Throttle", "stick:Rudder",
    "switch:SA", "switch:SB", "pot:P1", "pot:P2", "slider:Left", "slider:Right"]);
  assert.deepEqual(ids("channels", "output"), ["channels[2]", "channels[10]"]);
  assert.deepEqual(ids(undefined, "mix"), ["mixes[0]", "mixes[4]"]);
  const x = new Map(layout().boxes.map(b => [b.id, b.x]));
  for (const { from, to } of links) assert(x.get(from) < x.get(to));
});

test("Special functions sit on the left with arrows pointing to actions", () => {
  const { boxes, routes } = diagramLayout({ area: "functions", overview: true, state: state(),
    nodes: [node("input", "control"), node("action", "function")], links: [link("input", "action", "trigger")] });
  assert.equal(boxes[0].id, "action");
  assert(routes[0].path.startsWith("M" + boxes[1].x + " "));
  assert(routes[0].path.includes(" " + (boxes[0].x + boxWidth + 3) + " "));
});

test("Collapsed resets share a trigger port and retain each field on expansion", () => {
  const view = { area: "sensors", overview: true, state: state(), resetGroup: new Set(["b", "a"]),
    nodes: [node("input", "control"), node("a", "sensor"), node("b", "sensor")],
    links: [link("input", "a", "reset1"), link("input", "b", "reset2")] };
  const closed = diagramLayout(view);
  assert.equal(closed.boxes.length, 2);
  assert.equal(closed.routes[0].path, closed.routes[1].path);
  view.state.expanded.add("b");
  const open = diagramLayout(view);
  assert.equal(open.boxes.length, 3);
  assert.deepEqual(open.routes.map(r => r.link), view.links);
});

test("filters recompute geometry from remaining links and recover the original layout", () => {
  const nodes = [node("input", "control"), node("mix", "mix"), node("output", "output")];
  const links = [link("input", "mix", "source"), { ...link("mix", "output", "write"), role: "destination" }];
  const view = { nodes, links, overview: true, state: { ...state(), hiddenLines: new Set() } };
  const all = diagramLayout(view);
  view.state.hiddenLines.add("value");
  const reduced = diagramLayout(view);
  assert.deepEqual(reduced, diagramLayout({ ...view, nodes: nodes.slice(1), links: links.slice(1), state: state() }));
  assert(reduced.width < all.width);
  assert.equal(diagramLayout({ ...view, selected: "input" }).boxes.length, 0);
  view.state.hiddenLines.add("destination");
  assert.equal(diagramLayout(view).boxes.length, 0);
  view.state.hiddenLines.clear();
  assert.deepEqual(diagramLayout(view), all);
});

test("an isolated folded group disappears and visible self-loops survive", () => {
  const nodes = [node("a", "logic"), node("b", "logic"), node("c", "output")];
  const links = [link("a", "b", "internal"), link("b", "c", "unknown", "missing"), link("c", "c", "loop")];
  const view = { nodes, links, overview: true, state: { ...state(), hiddenLines: new Set(["unknown"]) } };
  const layout = diagramLayout(view);
  assert.deepEqual(layout.boxes.map(b => b.id), ["c"]);
  assert.equal(layout.routes.length, 1);
});
