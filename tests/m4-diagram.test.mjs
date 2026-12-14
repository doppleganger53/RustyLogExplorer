import assert from "node:assert/strict";
import test from "node:test";
import { diagramLayout, boxHeight, boxWidth } from "../test-results/js/models/diagram-layout.js";

const node = (id, kind) => ({ id, kind, label: id, setting: null });
const link = (from, to, field, status = "resolved") => ({ from, to, field, status, role: "value" });
const state = () => ({ expanded: new Set(), collapsed: new Set() });

test("Whole model preserves ETHOS order, shared uses, parallel fields and isolated objects", () => {
  const nodes = [node("input", "control"), node("mixes[15]", "mix"), node("mixes[2]", "mix"),
    node("mixes[6]", "mix"), node("unused", "control"), node("out", "output"), node("direct", "curve")];
  const links = [link("input", "mixes[2]", "rate1"), link("input", "mixes[2]", "rate2"),
    link("mixes[15]", "out", "destination1"), link("mixes[2]", "out", "destination2"), link("direct", "out", "curve")];
  const { boxes, routes } = diagramLayout({ nodes, links, overview: true, state: state() });
  assert.equal(boxes.length, nodes.length);
  assert.deepEqual(boxes.filter(b => b.members[0].kind === "mix").sort((a,b) => a.y - b.y).map(b => b.id),
    ["mixes[2]", "mixes[6]", "mixes[15]"]);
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
