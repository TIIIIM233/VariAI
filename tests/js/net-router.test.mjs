import test from "node:test";
import assert from "node:assert/strict";
import { settleNetRoutes, edgePathData } from "../../src/vari_ai/app/static/routing.mjs";

function route(name, y, x = 80, fixed = false) {
  const points = [[0, y], [x, y], [x, y+60], [180, y+60]].map(([x,y]) => ({x,y}));
  return {variable: {name,x:-30,y:y-5,w:30,h:10}, module:{name:`m${name}`,x:180,y:y+55,w:20,h:10},
    index:0,total:1,side:"inputs",fromVariable:true,port:points.at(-1),fixed,
    segments:points.slice(1).map((p1,i)=>({type:"line",p0:points[i],p1}))};
}

test("different nets separate short, nearly parallel runs; same net is free to reuse", () => {
  const a=route("x",0), b=route("y",57,81);
  const snapshot=structuredClone([a,b]);
  const result=settleNetRoutes([a,b]);
  assert.deepEqual([a,b],snapshot);
  assert.ok(result.every(r=>!r.netIssue));
  assert.ok(result.some((r,i)=>edgePathData(r.segments)!==edgePathData(snapshot[i].segments)));
  const branch=route("x",25);
  assert.deepEqual(settleNetRoutes([a,branch]),[a,branch]);
});

test("fixed style wins even if last; pending and blocked are explicit, not silent overlap", () => {
  const a=route("x",0), b=route("y",10,80,true);
  const exact=settleNetRoutes([a,b]);
  assert.deepEqual(exact[1],b);
  assert.ok(exact.every(r=>!r.netIssue));
  assert.notDeepEqual(exact[0].segments,a.segments);
  assert.equal(settleNetRoutes([a,b],{quick:true})[0].netIssue.kind,"pending");
  const conflict=settleNetRoutes([{...a,fixed:true},b]);
  assert.equal(conflict[1].netIssue.kind,"fixed");
  assert.equal(conflict[1].netIssue.other,"x");
  assert.ok(Number.isFinite(conflict[1].netIssue.x));
  const blocked=settleNetRoutes([a,route("z",0)]);
  assert.equal(blocked.filter(r=>r.netIssue?.kind==="blocked").length,1);
});

test("allowed point crossing is not a reason to reroute or mark pending", () => {
  const routes=[route("x",0),route("z",30,120)];
  assert.deepEqual(settleNetRoutes(routes),routes);
  assert.deepEqual(settleNetRoutes(routes,{quick:true}),routes);
});

test("quick preview preserves the anchor but cannot paint a stale path through a moved box", () => {
  const wire = route("a", 20);
  wire.obstacles = { modules: [{ name: "wall", x: 65, y: 22, w: 28, h: 30 }], variables: [] };
  const [pending] = settleNetRoutes([wire], { quick: true });
  assert.equal(pending.netIssue?.kind, "pending");
  assert.equal(pending.segments, wire.segments);
  assert.equal(wire.netIssue, undefined);
  assert.equal(settleNetRoutes([{ ...pending, obstacles: { modules: [], variables: [] } }], { quick: true })[0].netIssue, undefined);
});
