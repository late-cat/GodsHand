import { readFileSync } from "node:fs";
// Drives the built server and extension against a real Chrome with a throwaway profile.
// Usage: npm run build && npm run test:e2e   (CHROME_PATH overrides the browser)
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { transformSync } from "esbuild";
import { createServer as createSecureServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME_PATH ?? (process.platform === "darwin"
  ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
const PORT = 18_765;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const work = await mkdtemp(join(tmpdir(), "gods-hand-e2e-"));
const children = [];

const PAGE = `<!doctype html><title>Fixture shop</title>
<style>.key{display:inline-block;width:40px;height:80px;border:1px solid}#box,#drop,#src,#dst{width:80px;height:50px;display:inline-block;border:1px solid}</style>
<button id=save>Save order</button> <button id=ask>Delete all</button> <button id=dbl>Double</button> <button id=covered style="position:relative">Covered</button><i id=cover style="position:absolute;margin-left:-70px;width:70px;height:24px;background:#0002"></i> <a href="/other" target=_blank>Open report</a> <a href="/slow-story">Slow story</a> <button onclick="window.open('/other')">Pop out</button>
<label>Size <select id=size><option value=s>Small</option><option value=l>Large</option></select></label> <textarea id=area rows=2 cols=30></textarea> <button id=ok>Count</button> <span id=count>0</span>
<div id=msg role=alert></div>
<label>Name <input id=name value="OLD NAME"></label>
<div id=piano>${["C", "D", "E"].map((note) => `<button class=key aria-label="Piano ${note}" data-note=${note}>${note}</button>`).join("")}</div>
<div id=box role=button aria-label="Drag box">box</div> <div id=drop role=button aria-label="Drop zone">drop</div>
<div id=src role=button aria-label="Card" draggable=true>card</div> <div id=dst role=button aria-label="Column">col</div>
<div style="height:3000px"></div>
<script>
{ const r = covered.getBoundingClientRect(); Object.assign(cover.style, { margin: 0, left: r.x + "px", top: r.y + "px", width: r.width + "px", height: r.height + "px" }); }
dbl.ondblclick = () => { log.dbl = true; }; dbl.oncontextmenu = (e) => { e.preventDefault(); log.menu = true; };
ask.onclick = () => { log.confirmed = confirm("Really delete?"); };
window.log = { notes: [], keys: [], pointer: "", html5: "" };
console.error("startup: missing config", { feature: "cart" });
console.log("just info");
save.onclick = async () => {
  const r = await fetch("/api/save?token=supersecretvalue", { method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify({ email: "a@b.c", password: "hunter2" }) });
  const data = await r.json();
  msg.textContent = "Could not save your order";
  data.order.id.toString();
};
ok.onclick = () => { count.textContent = Number(count.textContent) + 1; };
for (const k of document.querySelectorAll(".key")) k.onpointerdown = () => log.notes.push(k.dataset.note);
addEventListener("keydown", (e) => { if (!e.target.matches("input")) log.keys.push(e.key); });
let down = false; box.onpointerdown = () => { down = true; }; addEventListener("pointerup", (e) => { if (down && e.target === drop) log.pointer = "dropped"; down = false; });
src.ondragstart = (e) => e.dataTransfer.setData("text/plain", "card-1"); dst.ondragover = (e) => e.preventDefault(); dst.ondrop = (e) => { e.preventDefault(); log.html5 = e.dataTransfer.getData("text/plain"); };
</script>`;

const HARD = `<!doctype html><meta charset=utf-8><title>Hard page</title><style>.items{display:none}.menu:hover .items{display:block}</style>
<form id=f><label>Full name <input name=name value="Old Name"></label> <label>Country <select name=country><option>France<option>India</select></label> <label><input type=checkbox name=terms> I agree</label> <button>Submit form</button></form>
<div id=combo role=combobox tabindex=0 aria-label="Priority">Choose</div><div id=opts role=listbox hidden><div role=option>Low</div><div role=option>High</div></div>
<div class=menu style="width:200px"><span>Account</span><div class=items><button id=sign>Archive account</button></div></div>
<div id=rt contenteditable aria-label="Comment" style="border:1px solid;width:300px;min-height:40px"></div>
<button id=nav>Open settings</button> <iframe src="/inner" width=200 height=50 style="border:5px solid"></iframe> <div style="height:1500px"></div><iframe src="OTHER/inner" width=200 height=50 style="border:5px solid"></iframe>
<script>window.log={submits:0,frames:[]};f.onsubmit=e=>{e.preventDefault();log.submits++;log.form=Object.fromEntries(new FormData(f))};combo.onclick=()=>{opts.hidden=!opts.hidden};opts.onclick=e=>{log.priority=e.target.textContent;opts.hidden=true};sign.onclick=()=>{log.archived=true};
nav.onclick=()=>history.pushState({},"","/hard/settings");let n=0;rt.onkeydown=()=>{location.hash="h"+(n++)};onmessage=e=>log.frames.push(e.data)</script>`;
// Imitates how Google Docs takes a paste in a hidden frame, alongside an ordinary rich editor and a text area.
const BUSY = `<!doctype html><meta charset=utf-8><title>Videos</title><div id=feed></div><script src="http://cdn.doubleclick.test/ad.js"></script>
<script>window.played=[];const titles=["Sorry - Justin Bieber","Sorry Not Sorry - Demi Lovato","Baby - Justin Bieber","Peaches - Justin Bieber"];
titles.forEach((t,i)=>{const c=document.createElement("div");c.className="card";c.innerHTML="<h3>"+t+"</h3><button>Play</button> <button>Save</button>";c.querySelector("button").onclick=()=>{played.push(t);if(i===2)open("http://popup-ads.test:"+location.port+"/other");if(i===3)open("/other")};feed.append(c)});
let n=0;setInterval(()=>{const ad=document.createElement("div");ad.className="card";ad.innerHTML="<h3>Sponsored "+(++n)+"</h3><button>Play</button>";ad.querySelector("button").onclick=()=>played.push("AD");feed.prepend(ad);if(feed.children.length>9)feed.children[0].remove()},150);
setTimeout(()=>{fetch("http://tracker.criteo.test/x").catch(()=>{});fetch("/api/save").then(r=>r.json()).then(d=>d.order.id)},300)</script>`;
const LAB = `<!doctype html><meta charset=utf-8><title>Lab</title><h1>Course header</h1><iframe src="/lab-inside" width=800 height=400></iframe>`;
const LAB_INSIDE = `<!doctype html><meta charset=utf-8><p>Task: rename the table to prices and import it.</p><div><span>Name</span><div><input id=n value=old></div></div><table role=grid><tr role=row>${"<td role=gridcell>1.87</td>".repeat(30)}</tr></table><button id=go>Import</button><div id=late></div>
<script>go.onclick=async()=>{await fetch("/slow");late.innerHTML="<b>Imported "+n.value+"</b>"}</script>`;
const PIANO = `<!doctype html><title>Piano</title><style>.k{display:inline-block;width:34px;height:120px;border:1px solid}.k.on{background:gold}</style><div style="height:900px"></div><div id=p></div><iframe src="http://ads.test/never"></iframe><iframe src="/never"></iframe>
<script>const n=["C","C#","D","D#","E","F","F#","G","G#","A","A#","B"];for(let m=48;m<72;m++){const d=document.createElement("div");d.className="k";d.dataset.note=n[m%12]+(Math.floor(m/12)-1);p.append(d)}
window.struck=[];window.most=0;const down=new Map();const on=e=>{const k=e.target.closest(".k");if(k){k.classList.add("on");down.set(e.pointerId,k);struck.push([k.dataset.note,Math.round(performance.now())]);most=Math.max(most,down.size)}};const off=e=>{down.get(e.pointerId)?.classList.remove("on");down.delete(e.pointerId)};addEventListener("pointerdown",on);addEventListener("pointerup",off);addEventListener("pointercancel",off)</script>`;
const EDITORS = `<!doctype html><meta charset=utf-8><title>Editors</title><div role=grid><div role=gridcell aria-label="dark blue 2" id=cell style="width:20px;height:20px;background:#00f"></div></div><div role=gridcell aria-label="dark purple 1" style="width:20px;height:20px"></div>
<div id=rich contenteditable aria-label="Article" style="width:600px;min-height:200px;border:1px solid"><p>Old words.</p></div><textarea id=plain aria-label="Notes" style="width:300px;height:60px">first</textarea>
<script>window.hits=0;cell.onclick=()=>{hits+=1};window.pasted=[];if(location.search==="?own")rich.addEventListener("paste",e=>{e.preventDefault();pasted.push(e.clipboardData.getData("text/html"));rich.innerHTML+=e.clipboardData.getData("text/html")})</script>`;
// A player menu like YouTube's: it slides in late, labels sit in columns, and a bar covers the top of the page.
const PLAYER = `<!doctype html><meta charset=utf-8><title>Player</title><style>body{margin:0;height:3000px}header{position:fixed;top:0;left:0;right:0;height:50px;background:#ddd;z-index:9}#stage{position:relative;height:560px;background:#222}#gear{position:absolute;right:20px;bottom:10px}.panel{position:absolute;right:20px;bottom:50px;width:260px;background:#fff}[role^=menuitem]{display:table;width:100%;height:40px}[role^=menuitem] div{display:table-cell}</style>
<header>Bar <ul role=menu aria-label="Site"><li role=menuitem>Home</li></ul></header><div id=stage><button id=gear aria-label=Settings aria-haspopup=true>S</button></div><script>
window.quality="Auto";const close=()=>document.querySelector(".panel")?.remove();const show=(label,items)=>{close();setTimeout(()=>{const p=document.createElement("div");p.className="panel";p.setAttribute("role","menu");p.setAttribute("aria-label",label);for(const [html,run,checked] of items){const i=document.createElement("div");i.setAttribute("role",checked===undefined?"menuitem":"menuitemradio");if(checked!==undefined)i.setAttribute("aria-checked",checked);i.tabIndex=0;i.innerHTML=html;i.onclick=run;p.append(i)}stage.append(p)},450)};
gear.onclick=()=>document.querySelector(".panel")?close():show("Settings",[["<div>Ambient mode</div>",close],["<div>Playback speed</div><div>Normal</div>",close],["<div>Quality</div><div>"+quality+"</div>",()=>show("Quality",["1080p Premium","1080p HD","720p","480p","Auto"].map(q=>["<div>"+q+"</div>",()=>{quality=q;close()},q===quality]))]])</script>`;
// Like a video site: a menu at the side scrolls on its own, and the feed loads more as it is read.
const FEED = `<!doctype html><meta charset=utf-8><title>Feed</title><style>body{margin:0}#side{position:fixed;top:0;left:0;width:260px;bottom:0;overflow:auto;background:#eee}#side div{height:60px}main{margin-left:270px}article{height:160px;border:1px solid}</style><nav id=side></nav><main id=list></main><iframe src="/never" width=10 height=10></iframe><script>let q=0;setInterval(()=>fetch("/slow?"+(q++)),400);
for(let i=0;i<40;i++)side.insertAdjacentHTML("beforeend","<div><a href=#>Menu "+i+"</a></div>");let n=0;const more=()=>{for(let i=0;i<10&&n<40;i++)list.insertAdjacentHTML("beforeend","<article><h3>Post "+(++n)+"</h3><p>"+(n===17||n===26?"Visiting an old lighthouse on the coast, part ":"Some ordinary words about the day, part ")+n+"</p><button>Like</button></article>")};more();let busy=false;
addEventListener("scroll",()=>{if(!busy&&n<40&&scrollY+innerHeight>document.body.scrollHeight-300){busy=true;fetch("/slow").then(()=>{more();busy=false})}})</script>`;
// A console like a cloud provider's: a log in an embedded frame, styled radio buttons, and work that takes a while.
const CONSOLE = `<!doctype html><meta charset=utf-8><title>Console</title><h1>Deployments</h1><style>.r{position:relative;width:200px;height:30px}.r input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0}.r label{position:absolute;inset:0;background:#eef}.far input{position:absolute;width:1px;height:1px;clip-path:inset(50%)}</style>
<div class=r><input type=radio name=k id=app checked><label for=app>Application</label></div><div class=r><input type=radio name=k id=plat><label for=plat>Platform</label></div>
<div class=far style="position:relative"><input type=checkbox id=agree aria-label="Accept terms"><label for=agree style="margin-left:60px"><span style="display:inline-block;width:40px;height:20px;background:#8c8"></span></label></div>
<button id=run>Deploy</button><p id=state>Idle</p><iframe src="/logframe" width=600 height=200></iframe>
<script>run.onclick=()=>{state.textContent="Building";setTimeout(()=>{state.textContent="Deploy complete"},1500);setTimeout(()=>{history.pushState({},"","/console/done")},2500)}</script>`;
const LOG = `${Array.from({ length: 6_000 }, (_, i) => `2026-01-01 line ${i + 1} ${i === 2_500 ? "FATAL disk is full" : "ok"}`).join("\n")}\n`;
// A shop with an account page: something to show once and repeat.
const CLAIM = `<!doctype html><meta charset=utf-8><title>Claims</title><h1>Claims</h1><div><h3>Travel</h3><button onclick="kind.textContent='travel'">Choose</button></div><div><h3>Meals</h3><button onclick="kind.textContent='meals'">Choose</button></div><p id=kind></p>
<label>Amount <input id=amount></label> <label>Trip <select id=trip><option>Pune<option>Delhi</select></label> <label>Password <input id=pw type=password></label> <a href="/claim-2" onclick="localStorage.claim=[kind.textContent,amount.value,trip.value].join()">Next page</a>`;
const CLAIM2 = `<!doctype html><meta charset=utf-8><title>Check</title><h1>Check</h1><button id=ok onclick="localStorage.done=localStorage.claim;this.textContent='Saved'">Finish claim</button>`;
const FRAGILE = `<!doctype html><meta charset=utf-8><title>Fragile</title><h1>Fragile</h1><label>Email <input id=email></label> <button id=add>Add person</button> <button id=load>Load list</button> <button onclick="localStorage.wiped=1">Delete everything</button> <button id=dead>Export</button> <button onclick="this.classList.toggle('on')">Dark mode</button> <button onclick="fetch('/api/draft',{method:'POST'}).then(()=>{out.textContent='Saved!'})">Save draft</button> <button onclick="fetch('/api/rate',{method:'POST'}).then(r=>{out.textContent=r.ok?'Rated':'Could not rate, try again'})">Rate</button><p id=out></p>
<p><label>Comment <input id=comment></label> <button onclick="list.innerHTML += '<p>' + comment.value + '</p>'">Post comment</button></p><div id=list></div>
<p><label>Quantity <input id=qty></label> <button onclick="out.textContent = isNaN(Number(qty.value)) ? 'SQLITE_ERROR: no such column: ' + qty.value : 'Total ' + qty.value * 2">Calculate</button></p>
<script>add.onclick=()=>{if(email.value.length>1000)throw new Error("name column too small");out.textContent="added"};load.onclick=async()=>{const r=await fetch("/slow?list").catch(()=>null);out.textContent=r.status}</script>`;
// A site of the older kind: every click loads a whole new page, and the pages look alike.
const NAV = `<nav><a href="/mp-register">Register</a> <a href="/mp-login">Log In</a></nav>`;
const MULTI = {
  "/mp-register": `<title>Register</title>${NAV}<h1>Register</h1><form method=post><label>Username <input name=username></label> <label>Password <input name=password type=password></label> <input type=submit value="Register"></form>`,
  "/mp-login": `<title>Log In</title>${NAV}<h1>Log In</h1><form method=post><label>Username <input name=username></label> <label>Password <input name=password type=password></label> <input type=submit value="Log In"></form>`,
  "/mp-home": `<title>Posts</title><h1>Posts</h1><a href="/mp-new">New</a>`,
  "/mp-new": `<title>New post</title><h1>New post</h1><form method=post><label>Title <input name=title></label> <input type=submit value="Save"></form>`,
};
const posted = [];
// A page with the mistakes that most often cost small projects dearly. The keys are made up, and put together here so that no real-looking key is written in this file.
const FAKE_KEY = ["sk", "live", "abcdefghijklmnop12345678"].join("_");
const FAKE_TOKEN = [Buffer.from('{"alg":"HS256"}').toString("base64url"), Buffer.from('{"sub":"asha","role":"member"}').toString("base64url"), "c2lnbmF0dXJlLXNpZ25hdHVyZQ"].join(".");
const UNSAFE = `<!doctype html><title>Unsafe</title><h1>Admin</h1><form method=get action=/unsafe><label>Password <input type=password name=p></label><button>Go</button></form>
<button onclick="fetch('/api/people').then(r=>r.json()); fetch('/api/me').then(r=>r.json()); fetch('/api/products').then(r=>r.json())">Load people</button><script src="/vendor/jquery-1.12.4.min.js"></script>
<script>const stripe = "${FAKE_KEY}"; localStorage.setItem("auth", "${FAKE_TOKEN}"); document.cookie = "sid=42;path=/";</script>`;
const WIDE = `<!doctype html><meta name=viewport content="width=device-width, initial-scale=1"><title>Wide</title><div id=banner style="width:900px;height:40px;background:#ccc">Sale</div><button style="width:16px;height:16px;padding:0;border:0;font-size:8px" aria-label="Close">x</button> <input style="font-size:12px" aria-label="Email"><p style="font-size:9px">Terms and conditions apply</p>`;
// A file as a build tool serves it: rewritten, with a map back to what the developer wrote.
const BUILT = (() => {
  const written = "// Shop\n\n\n\nexport {};\ndocument.querySelector('button').onclick = function pay() {\n  const order = {};\n  document.title = order.total.toFixed(2);\n};\n";
  const { code, map } = transformSync(written, { loader: "ts", sourcemap: "external", sourcefile: "src/pay.ts", banner: "/* built */\n/* by a tool */\n/* with a banner */", minify: true });
  return `${code}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(map).toString("base64")}`;
})();
const SIGN_IN = { "/signin-form": `<title>Acme</title><h1>Welcome back</h1><input type=email placeholder=Email><input type=password>`, "/signin-first": `<title>Sign in to Acme</title><h1>Sign in</h1><input type=email name=user><button>Next</button>`,
  "/signin-scan": `<title>Chat Web</title><div>Scan to log in</div><canvas width=200 height=200 style="background:#ccc"></canvas>` };
const NOT_SIGN_IN = { "/home": `<title>Acme shop</title><a href=#>Log in</a><h1>Summer sale</h1><input type=email placeholder="Newsletter"><button>Join</button><img width=200 height=200>`, "/password": `<title>Settings</title><h1>Change password</h1><input type=password><input type=password autocomplete=new-password>` };
const EXAM = { page: readFileSync(new URL("exam/index.html", import.meta.url)), script: readFileSync(new URL("exam/app.js", import.meta.url), "utf8") };
const answer = (response, body, status = 200, wait = 0) => setTimeout(() => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); }, wait);
/** A shop with planted faults. Most raise no error at all. */
function exam(request, response) {
  const { pathname, searchParams } = new URL(request.url, "http://x");
  if (pathname === "/exam") { response.writeHead(200, { "content-type": "text/html" }); response.end(EXAM.page); }
  else if (pathname === "/app.js") { response.writeHead(200, { "content-type": "text/javascript" }); response.end(EXAM.script); }
  else if (pathname === "/rates") answer(response, {});
  else if (pathname === "/api/products") answer(response, Array.from({ length: 12 }, (_, index) => index + 1));
  else if (pathname.startsWith("/api/product/")) answer(response, { name: `Product ${pathname.split("/").pop()}` }, 200, 60);
  else if (pathname === "/api/cart") answer(response, { items: [{ name: "Tea", price: 120 }, { name: "Rice", price: 480 }] });
  else if (pathname === "/api/search") answer(response, { text: `Results for ${searchParams.get("q")}` }, 200, searchParams.get("q").length < 3 ? 900 : 100);
  else if (pathname === "/api/order") answer(response, { ok: true }, 201, 40);
  else if (pathname === "/api/pay") answer(response, { error: "card gateway timeout: GATEWAY_URL is not set" }, 502, 120);
  else return false;
  return true;
}
const site = createServer((request, response) => {
  if (exam(request, response)) return;
  if (request.url === "/feed") { response.writeHead(200, { "content-type": "text/html" }); response.end(FEED); return; }
  if (request.url === "/player") { response.writeHead(200, { "content-type": "text/html" }); response.end(PLAYER); return; }
  const html = (body) => { response.writeHead(200, { "content-type": "text/html" }); response.end(body); };
  if (request.url.startsWith("/console")) { html(CONSOLE); return; }
  if (MULTI[request.url]) {
    if (request.method === "GET") { html(`<!doctype html><meta charset=utf-8>${MULTI[request.url]}`); return; }
    let body = "";
    request.on("data", (data) => { body += data; }).on("end", () => {
      posted.push(`${request.url} ${body}`);
      // Slow enough that an impatient next step would still find the old page.
      setTimeout(() => {
        if (request.url === "/mp-new") { response.writeHead(500, { "content-type": "text/html" }); response.end("<!doctype html><title>500 Internal Server Error</title><h1>Internal Server Error</h1><p>The server encountered an internal error.</p>"); return; }
        response.writeHead(302, { location: request.url === "/mp-register" ? "/mp-login" : "/mp-home" }); response.end();
      }, 250);
    });
    return;
  }
  if (request.url === "/api/draft" || request.url === "/api/rate") { answer(response, { ok: true }); return; }
  if (request.url.startsWith("/unsafe")) { response.writeHead(200, { "content-type": "text/html", "set-cookie": "session=abc123; Path=/", "x-powered-by": "Express 4.16.0" }); response.end(UNSAFE); return; }
  if (request.url === "/vendor/jquery-1.12.4.min.js") { response.writeHead(200, { "content-type": "text/javascript" }); response.end("/*! jQuery v1.12.4 | (c) jQuery Foundation */"); return; }
  if (request.url === "/api/people") { answer(response, { users: [{ name: "asha", password_hash: "x1y2z3" }] }); return; }
  if (request.url === "/wide") { html(WIDE); return; }
  if (request.url === "/late-dialog") { html(`<!doctype html><title>Late</title><label>Email <input id=email></label> <label>City <input id=city></label><script>email.addEventListener("input", () => { if (document.querySelector("[role=dialog]")) return; const box = document.createElement("div"); box.setAttribute("role", "dialog"); box.setAttribute("aria-label", "Welcome to the shop"); box.style.cssText = "position:fixed;inset:0;background:#fffe"; box.innerHTML = "<button onclick='this.parentElement.remove()'>Close welcome</button>"; box.tabIndex = -1; document.body.append(box); addEventListener("focusin", (e) => { if (document.contains(box) && !box.contains(e.target)) box.querySelector("button").focus(); }); box.querySelector("button").focus(); })</script>`); return; }
  if (request.url === "/crashed") { html(`<!doctype html><title>App</title><nav>Home</nav><div id=app></div><script>setTimeout(() => { app.innerHTML = "<div class=box>Something went wrong!</div>"; }, 50)</script>`); return; }
  if (request.url === "/article") { html(`<!doctype html><title>Blog</title><h1>Handling failures</h1><p>${"When a server answers with an internal server error, a good page explains what happened and what to do next. ".repeat(4)}</p>`); return; }
  // Two accounts on one small site. Orders are handed to anyone who is signed in; notes are checked properly.
  if (request.url.startsWith("/accounts")) {
    const user = new URL(request.url, "http://x").searchParams.get("user");
    response.writeHead(200, { "content-type": "text/html", "set-cookie": `session=user-${user}-secret; Path=/; HttpOnly` });
    response.end(`<!doctype html><title>Account ${user}</title><button onclick="fetch('/api/orders/${user === "1" ? 7 : 9}').then(r=>r.json()); fetch('/api/profile').then(r=>r.json()); fetch('/api/notes/${user}').then(r=>r.json())">Load mine</button>`);
    return;
  }
  const who = /session=user-(\d)-secret/.exec(request.headers.cookie ?? "")?.[1];
  if (request.url.startsWith("/api/orders/")) { answer(response, who ? { id: Number(request.url.split("/").pop()), email: "asha@example.com", total: 480 } : { error: "sign in" }, who ? 200 : 401); return; }
  if (request.url === "/api/profile") { answer(response, who ? { name: `user ${who}` } : { error: "sign in" }, who ? 200 : 401); return; }
  if (request.url.startsWith("/api/notes/")) { const mine = request.url.endsWith(`/${who}`); answer(response, mine ? { notes: ["private"] } : { error: "not yours" }, mine ? 200 : 403); return; }
  // A slow page that also shuts some people out: for the speed and accessibility check-ups.
  if (request.url === "/sluggish") { html(`<!doctype html><html><head><meta name=viewport content="width=device-width, user-scalable=no"><title>Sluggish</title><script src="/late.js"></script></head><body><h2>Offers</h2><h4>Today</h4><img src="/logo-missing.png" width=20 height=20><button><svg width=16 height=16></svg></button><div onclick="1" style="cursor:pointer">Open details</div><div style="cursor:pointer" class=wrapper><input aria-label="Search"></div><p id=text>Welcome</p><script>fetch("/slow?speed"); setTimeout(() => { const banner = document.createElement("div"); banner.style.height = "300px"; banner.textContent = "Sale"; document.body.prepend(banner); }, 300)</script></body></html>`); return; }
  if (request.url === "/late.js") { setTimeout(() => { response.writeHead(200, { "content-type": "text/javascript" }); response.end("window.late = 1;"); }, 600); return; }
  if (request.url === "/soft") { html(`<!doctype html><title>Soft</title><button onclick="fetch('/api/soft',{method:'POST'}).then(r=>r.json()).then(()=>{out.textContent='Saved!'})">Save profile</button> <button onclick="fetch('/api/fine').then(r=>r.json())">Load</button><p id=out></p>`); return; }
  if (request.url === "/api/soft") { answer(response, { success: false, error: "email already used" }); return; }
  if (request.url === "/api/fine") { answer(response, { data: [1, 2], error: null, errors: [] }); return; }
  if (request.url === "/built") { html("<!doctype html><title>Built</title><button>Pay now</button><script type=module src=/built.js></script>"); return; }
  if (request.url === "/built.js") { response.writeHead(200, { "content-type": "text/javascript" }); response.end(BUILT); return; }
  if (request.url === "/claim") { html(CLAIM); return; }
  if (request.url === "/claim-2") { html(CLAIM2); return; }
  if (request.url === "/fragile") { html(FRAGILE); return; }
  if (request.url === "/logframe") { html(`<!doctype html><pre>${LOG}</pre>`); return; }
  if (request.url === "/app.log") { response.writeHead(200, { "content-type": "text/plain" }); response.end(LOG); return; }
  if (SIGN_IN[request.url] ?? NOT_SIGN_IN[request.url]) { html(`<!doctype html>${SIGN_IN[request.url] ?? NOT_SIGN_IN[request.url]}`); return; }
  if (request.url === "/api/me") { const signedIn = /sid=42/.test(request.headers.cookie ?? ""); response.writeHead(signedIn ? 200 : 401, { "content-type": "application/json" }); response.end(JSON.stringify({ signedIn, api_key: "sk-abcdefghijklmnopqrstuvwx" })); return; }
  if (request.url === "/api/leave") { response.writeHead(302, { location: `http://other.test:${site.address().port}/inner` }); response.end(); return; }
  if (request.url === "/api/hang") return;
  // Signing in by way of another site, slowly.
  if (request.url === "/sso") { setTimeout(() => { response.writeHead(200, { "content-type": "text/html" }); response.end(`<script>location.href="http://other.test:${site.address().port}/sso-2"</script>`); }, 100); return; }
  if (request.url === "/sso-2") { setTimeout(() => { response.writeHead(200, { "content-type": "text/html" }); response.end("<title>Arrived</title><h1>Welcome</h1>"); }, 4_500); return; }
  if (request.url === "/never") return; // An advert that never finishes loading.
  if (request.url.startsWith("/lab")) { response.writeHead(200, { "content-type": "text/html" }); response.end(request.url === "/lab" ? LAB : LAB_INSIDE); return; }
  if (request.url === "/slow" || request.url.startsWith("/slow?")) { setTimeout(() => response.end("ok"), 700); return; }
  if (request.url === "/slow-story") { setTimeout(() => { response.writeHead(200, { "content-type": "text/html" }); response.end("<title>Slow story</title><h1>It arrived</h1>"); }, 3_200); return; }
  if (request.url === "/busy") { response.writeHead(200, { "content-type": "text/html" }); response.end(BUSY); return; }
  if (request.url.startsWith("/keys")) { // A piano without any labels, then one labelled with MIDI numbers.
    response.writeHead(200, { "content-type": "text/html" });
    response.end(PIANO.replace('d.dataset.note=n[m%12]+(Math.floor(m/12)-1);p.append(d)', request.url.endsWith("midi") ? 'd.dataset.midi=m;d.dataset.note="";p.append(d)' : 'if([1,3,6,8,10].includes(m%12)){d.style.cssText="position:absolute;height:70px;width:18px;background:#000;margin-left:-10px"}d.real=m;p.append(d)').replace("k.dataset.note", "String(k.real??k.dataset.midi)"));
    return;
  }
  if (request.url === "/piano") { response.writeHead(200, { "content-type": "text/html" }); response.end(PIANO); return; }
  if (request.url.startsWith("/editors")) { response.writeHead(200, { "content-type": "text/html" }); response.end(EDITORS); return; }
  if (request.url.startsWith("/hard")) { response.writeHead(200, { "content-type": "text/html" }); response.end(HARD.replace("OTHER", `http://other.test:${site.address().port}`)); return; }
  if (request.url === "/inner") { response.writeHead(200, { "content-type": "text/html" }); response.end(`<body style="margin:6px"><button onclick="parent.postMessage(location.hostname,'*')">Pay now</button>`); return; }
  if (request.url.startsWith("/api/save")) {
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "orders.total column does not exist", api_key: "sk-abcdefghijklmnopqrstuvwx" }));
  } else if (request.url === "/other") {
    response.writeHead(200, { "content-type": "text/html" }); response.end("<title>Other</title><h1>Other page</h1>");
  } else if (request.url === "/") {
    response.writeHead(200, { "content-type": "text/html" }); response.end(PAGE);
  } else { response.writeHead(404); response.end("nope"); }
});

function mcp(name, folder = "server") {
  const child = spawn(process.execPath, [join(work, `${folder}/main.js`)], {
    cwd: work, env: { PATH: process.env.PATH, HOME: work, GODS_HAND_BRIDGE_PORT: String(PORT), GODS_HAND_OPEN_CHROME: "0", GODS_HAND_NOTIFY: "0", ...(name === "one" ? { GODS_HAND_ADVANCED: "1" } : {}) }, stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  if (process.env.VERBOSE) child.stderr.on("data", (data) => console.error(`[${name}] ${String(data).trim()}`));
  let buffer = ""; let id = 0; const pending = new Map();
  child.stdout.on("data", (data) => {
    buffer += data;
    for (let end; (end = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(end + 1)) {
      const message = JSON.parse(buffer.slice(0, end)); pending.get(message.id)?.(message);
    }
  });
  const rpc = (method, params) => new Promise((resolve) => { pending.set(++id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
  return {
    child, rpc,
    async start() {
      await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "1" } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    },
    async call(tool, args = {}) {
      const { result, error } = await Promise.race([rpc("tools/call", { name: tool, arguments: args }),
        sleep(70_000).then(() => ({ error: { message: "no answer in 70 seconds" } }))]);
      if (error) throw new Error(`${tool}: ${error.message}`);
      const body = JSON.parse(result.content[0].text);
      const picture = result.content.find((item) => item.type === "image");
      if (picture) body.picture = Buffer.from(picture.data, "base64");
      if (process.env.VERBOSE) console.error(tool, JSON.stringify(body).slice(0, 1500));
      return body;
    },
  };
}

async function chrome() {
  const child = spawn(CHROME, [...(process.env.HEADED ? [] : ["--headless=new"]), "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
    `--user-data-dir=${join(work, "profile")}`, "--no-first-run", "--no-default-browser-check", "--host-resolver-rules=MAP *.test 127.0.0.1, MAP docs.google.com 127.0.0.1", "--ignore-certificate-errors", "--window-size=1200,900", "about:blank"],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  children.push(child);
  let buffer = ""; let id = 0; const pending = new Map();
  child.stdio[4].on("data", (data) => {
    buffer += data;
    for (let end; (end = buffer.indexOf("\0")) >= 0; buffer = buffer.slice(end + 1)) {
      const message = JSON.parse(buffer.slice(0, end)); pending.get(message.id)?.(message);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    pending.set(++id, (message) => (message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result)));
    child.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });
}

// An interrupted run must not leave a browser or a server holding the port.
for (const signal of ["SIGINT", "SIGTERM", "SIGALRM"]) process.on(signal, () => { for (const child of children) child.kill("SIGKILL"); process.exit(1); });
await new Promise((resolve, reject) => {
  const probe = createServer().once("error", () => reject(new Error(`Port ${PORT} is busy; stop the earlier test run first`)));
  probe.listen(PORT, "127.0.0.1", () => probe.close(resolve));
});

let docs;
const results = [];
async function check(name, run) {
  const started = Date.now();
  try { await run(); results.push(true); console.log(`ok    ${name} (${Date.now() - started}ms)`); }
  catch (error) { results.push(false); console.log(`FAIL  ${name} (${Date.now() - started}ms)\n      ${String(error.message).split("\n").slice(0, 6).join("\n      ")}`); }
}

try {
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://localhost:${site.address().port}`;
  // A private copy keeps this run apart from an installed extension and its port.
  await cp("dist", join(work, "server"), { recursive: true });
  await cp("node_modules", join(work, "node_modules"), { recursive: true });
  await writeFile(join(work, "package.json"), '{"type":"module"}');
  const worker = join(work, "server/extension/service-worker.js");
  await writeFile(worker, (await readFile(worker, "utf8")).replaceAll("127.0.0.1:8765", `127.0.0.1:${PORT}`));

  // A stand-in for Google Docs: a canvas with a hidden typing frame, saving a moment after each change.
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=docs.google.com", "-keyout", join(work, "key.pem"), "-out", join(work, "cert.pem")], { stdio: "ignore" });
  let saved = "<p>Old paragraph.</p>";
  docs = createSecureServer({ key: await readFile(join(work, "key.pem")), cert: await readFile(join(work, "cert.pem")) }, (request, response) => {
    let body = "";
    request.on("data", (data) => { body += data; }).on("end", () => {
      if (request.url.endsWith("/save")) { saved = body; response.end(); return; }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "require-trusted-types-for 'script'" });
      response.end(request.url.endsWith("/mobilebasic") ? `<html><head><style>.x{}</style></head><body><script>var x="noise"</script><div class="doc">${saved}</div></body></html>`
        : `<!doctype html><title>Plan - Google Docs</title><div>File Edit View 9 8 7 6 5</div><canvas width=600 height=300></canvas><iframe class="docs-texteventtarget-iframe" style="position:absolute;width:1px;height:1px;opacity:0"></iframe><script>
        let html = ${JSON.stringify(saved)}, all = false, timer; window.model = () => html;
        const save = () => { clearTimeout(timer); timer = setTimeout(() => fetch("/document/d/abc/save", { method: "POST", body: html }), 1200); };
        const frame = document.querySelector("iframe").contentDocument; const box = frame.createElement("div"); box.contentEditable = "true"; box.setAttribute("aria-label", "Document content"); frame.body.append(box);
        box.addEventListener("keydown", (e) => { e.preventDefault(); if ((e.metaKey || e.ctrlKey) && e.key === "a") all = true; else if (e.key === "Backspace" && all) { html = ""; all = false; save(); } else if (e.key === "Enter") { html += "<p></p>"; save(); } });
        box.addEventListener("paste", (e) => { e.preventDefault(); html += e.clipboardData.getData("text/html"); save(); });
        </script>`);
    });
  });
  await new Promise((resolve) => docs.listen(0, "127.0.0.1", resolve));

  const cdp = await chrome();
  const { id: extensionId } = await cdp("Extensions.loadUnpacked", { path: join(work, "server/extension") });
  const { targetId } = await cdp("Target.createTarget", { url: `${origin}/` });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  const evaluate = async (expression) => (await cdp("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result.value;
  await sleep(1_000);

  const one = mcp("one"); await one.start();
  const find = async (query, role) => {
    const found = await one.call("page_find", { query, ...(role ? { role } : {}) });
    const node = found.matches?.flatMap((match) => match.snapshot.nodes)[0];
    assert.ok(node, `no match for ${query}: ${JSON.stringify(found).slice(0, 300)}`);
    return node;
  };
  let action = 0;
  const act = async (query, kind, extra = {}) => {
    const result = await one.call("page_act", { actionId: `a${++action}`, ref: (await find(query)).ref, kind, ...extra });
    assert.notEqual(result.status, "failed", JSON.stringify(result).slice(0, 400));
    return result;
  };
  const center = (id) => evaluate(`(() => { const r = document.querySelector(${JSON.stringify(id)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const sequence = async (events) => {
    const sequenceId = `s${++action}`;
    const started = await one.call("page_input_sequence_start", { sequenceId, events });
    assert.notEqual(started.status, "failed", JSON.stringify(started).slice(0, 400));
    for (let i = 0; i < 100; i += 1) {
      const status = await one.call("page_input_sequence_status", { sequenceId });
      if (!["queued", "running"].includes(status.state ?? status.status)) { assert.equal(status.state ?? status.status, "completed", JSON.stringify(status).slice(0, 500)); return status; }
      await sleep(50);
    }
    throw new Error("sequence never finished");
  };

  const worker2 = (await cdp("Target.getTargets")).targetInfos.find(({ type, url }) => type === "service_worker" && url.includes(extensionId));
  const background = (await cdp("Target.attachToTarget", { targetId: worker2.targetId, flatten: true })).sessionId;
  await check("does nothing until the user turns it on once", async () => {
    for (const [tool, args] of [["page_read", {}], ["page_tabs_list", {}], ["page_computer", { action: "open_tab", url: origin }]]) assert.equal((await one.call(tool, args)).errorCode, "GODS_HAND_OFF", tool);
  });
  // Most tests below use the stricter mode, where the user switches on tabs one by one.
  await cdp("Runtime.evaluate", { expression: 'chrome.storage.local.set({ access: "chosen" })', awaitPromise: true }, background); await sleep(300);
  let cursor;
  await check("debugs a localhost tab with no setup, including errors from before it connected", async () => {
    const report = await one.call("page_debug");
    assert.equal(report.tab?.title, "Fixture shop", JSON.stringify(report).slice(0, 400));
    assert.ok(report.issues.some((issue) => issue.message.includes("startup: missing config")), JSON.stringify(report.issues));
    assert.ok(!report.issues.some((issue) => issue.message.includes("just info")));
    cursor = report.cursor;
  });
  await check("clicks a broken button and reports the exception, request, response and visible error", async () => {
    await act("Save order", "click");
    await sleep(500);
    const report = await one.call("page_debug", { since: cursor });
    const text = JSON.stringify(report);
    const network = report.issues.find((issue) => issue.kind === "network");
    assert.equal(network?.request.status, 500, text.slice(0, 600));
    assert.match(network.request.responseBody, /orders\.total column does not exist/);
    assert.deepEqual(network.request.sentFields, ["email", "password"]);
    assert.ok(report.issues.some((issue) => issue.kind === "exception" && /reading 'id'/.test(issue.message) && issue.where?.includes(origin)), text.slice(0, 900));
    assert.ok(report.page.visibleErrors.some((item) => item.text === "Could not save your order"));
    for (const secret of ["hunter2", "supersecretvalue", "sk-abcdefghijklmnop"]) assert.ok(!text.includes(secret), `leaked ${secret}`);
    cursor = report.cursor;
  });
  await check("watches live and wakes when the user hits an error", async () => {
    const started = Date.now();
    const watching = one.call("page_debug", { since: cursor, waitMs: 15_000 });
    await sleep(1_000);
    await evaluate("setTimeout(() => { throw new Error('user clicked something broken') }, 0)");
    const report = await watching;
    assert.equal(report.newIssueWhileWaiting, true);
    assert.ok(report.issues.some((issue) => issue.message.includes("user clicked something broken")));
    assert.ok(Date.now() - started < 5_000);
  });
  await check("captures errors thrown while the page reloads", async () => {
    const reload = await one.call("page_reload");
    assert.equal(reload.status, "reloaded", JSON.stringify(reload));
    const report = await one.call("page_debug");
    assert.ok(report.issues.some((issue) => issue.message.includes("startup: missing config")), JSON.stringify(report).slice(0, 600));
    assert.ok(report.beforeLastReload > 0);
  });
  await check("clicks a button", async () => { await act("Count", "click"); assert.equal(await evaluate("count.textContent"), "1"); });
  await check("replaces text in a field", async () => { await act("Name", "fill", { value: "NEW" }); assert.equal(await evaluate("document.querySelector('#name').value"), "NEW"); });
  await check("plays on-screen piano keys", async () => {
    for (const note of ["C", "E", "D"]) await act(`Piano ${note}`, "click");
    assert.deepEqual(await evaluate("log.notes"), ["C", "E", "D"]);
  });
  await check("plays a timed keyboard melody with a chord", async () => {
    await evaluate("document.activeElement.blur(); log.keys = []");
    await sequence([
      { type: "keyDown", atMs: 0, key: "q" }, { type: "keyUp", atMs: 100, key: "q" },
      { type: "keyDown", atMs: 200, key: "w" }, { type: "keyDown", atMs: 200, key: "e" }, { type: "keyUp", atMs: 300, key: "w" }, { type: "keyUp", atMs: 300, key: "e" },
    ]);
    assert.deepEqual(await evaluate("log.keys"), ["q", "w", "e"]);
  });
  const drag = async (from, to) => {
    const a = await center(from); const b = await center(to);
    await sequence([
      { type: "mouseMove", atMs: 0, ...a }, { type: "mouseDown", atMs: 50, ...a, button: "left" },
      { type: "mouseMove", atMs: 150, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, { type: "mouseMove", atMs: 250, ...b }, { type: "mouseUp", atMs: 350, ...b, button: "left" },
    ]);
  };
  await check("drags with the pointer", async () => { await drag("#box", "#drop"); assert.equal(await evaluate("log.pointer"), "dropped"); });
  await check("drags an HTML5 draggable", async () => { await drag("#src", "#dst"); assert.equal(await evaluate("log.html5"), "card-1"); });

  let scale = 1;
  const use = async (name, extra = {}) => {
    const result = await one.call("page_computer", { action: name, ...extra });
    assert.equal(result.status, "ok", JSON.stringify(result).slice(0, 400));
    return result;
  };
  const at = async (id) => { const { x, y } = await center(id); return [Math.round(x * scale), Math.round(y * scale)]; };
  await check("computer: takes a screenshot", async () => {
    const shot = await use("screenshot");
    assert.ok(shot.picture?.length > 5_000 && shot.picture[0] === 0xff);
    scale = shot.screenshot.width / await evaluate("innerWidth");
    if (process.env.SHOT) await writeFile(process.env.SHOT, shot.picture);
  });
  await check("computer: click, double-click and right-click", async () => {
    const before = Number(await evaluate("count.textContent"));
    assert.ok((await use("left_click", { coordinate: await at("#ok") })).picture);
    assert.equal(Number(await evaluate("count.textContent")), before + 1);
    await use("double_click", { coordinate: await at("#dbl"), screenshot: false });
    await use("right_click", { coordinate: await at("#dbl"), screenshot: false });
    assert.deepEqual(await evaluate("[log.dbl, log.menu]"), [true, true]);
  });
  await check("computer: types real keys, accents and shortcuts", async () => {
    await use("left_click", { coordinate: await at("#area"), screenshot: false });
    await use("type", { text: "Hi! Caf\u00e9\nline 2", screenshot: false });
    assert.equal(await evaluate("area.value"), "Hi! Caf\u00e9\nline 2");
    await use("key", { text: process.platform === "darwin" ? "cmd+a" : "ctrl+a" });
    await use("type", { text: "new", screenshot: false });
    assert.equal(await evaluate("area.value"), "new");
  });
  await check("computer: drags an HTML5 card", async () => {
    await evaluate("log.html5 = ''");
    await use("left_click_drag", { start_coordinate: await at("#src"), coordinate: await at("#dst"), screenshot: false });
    assert.equal(await evaluate("log.html5"), "card-1");
  });
  await check("computer: plays a 24-note melody with correct order and timing", async () => {
    await evaluate("document.activeElement.blur(); log.keys = []; log.at = []; addEventListener('keydown', () => log.at.push(performance.now()))");
    const tune = "qqwqrewqqtrqwiyterwq5432".split("");
    const played = await use("play", { notes: tune.map((key, i) => ({ at: i * 120, hold: 90, key })) });
    assert.equal(played.played, 24);
    assert.equal(await evaluate("log.keys.join('')"), tune.join(""));
    const drift = await evaluate("Math.max(...log.at.map((t, i) => Math.abs(t - log.at[0] - i * 120)))");
    console.log(`      worst note timing error: ${drift.toFixed(1)}ms`);
    assert.ok(drift < 40, `drift ${drift}`);
  });
  await check("computer: plays on-screen keys on a timeline", async () => {
    await evaluate("log.notes = []");
    const spots = await Promise.all(["E", "D", "C"].map((note) => at(`[data-note=${note}]`)));
    await use("play", { notes: spots.map((coordinate, i) => ({ at: i * 150, coordinate })) });
    assert.deepEqual(await evaluate("log.notes"), ["E", "D", "C"]);
  });
  await check("computer: answers a confirm box", async () => {
    const clicked = await use("left_click", { coordinate: await at("#ask") });
    assert.equal(clicked.openDialog?.message, "Really delete?", JSON.stringify({ ...clicked, picture: undefined }));
    await use("dismiss_dialog", { screenshot: false });
    assert.equal(await evaluate("log.confirmed"), false);
  });
  await check("computer: scrolls and zooms", async () => {
    await use("scroll", { coordinate: [300, 300], scroll_direction: "down", scroll_amount: 5 });
    assert.ok(await evaluate("scrollY") > 300);
    await use("scroll", { coordinate: [300, 300], scroll_direction: "up", scroll_amount: 10, screenshot: false });
    assert.ok((await use("zoom", { region: [0, 0, 200, 150] })).screenshot.width > 600);
  });
  await check("computer: opens local pages but not other sites", async () => {
    await use("navigate", { url: `${origin}/other` });
    assert.equal(await evaluate("document.title"), "Other");
    const blocked = await one.call("page_computer", { action: "navigate", url: "https://example.com" });
    assert.equal(blocked.errorCode, "ORIGIN_NOT_ALLOWED", JSON.stringify(blocked));
    await use("go_back");
    assert.equal(await evaluate("document.title"), "Fixture shop");
  });
  // The popup page is the only place the extension accepts tab switches from.
  const popupTarget = await cdp("Target.createTarget", { url: `chrome-extension://${extensionId}/session.html`, background: true });
  const popupSession = (await cdp("Target.attachToTarget", { targetId: popupTarget.targetId, flatten: true })).sessionId;
  const inPopup = async (expression) => {
    const { result, exceptionDetails } = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, popupSession);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const control = (name, tabId) => inPopup(`chrome.runtime.sendMessage({ type: "session-control", action: ${JSON.stringify(name)}, tabId: ${tabId} })`);
  const iconTitle = (tabId) => inPopup(`chrome.action.getTitle({ tabId: ${tabId} })`);
  let home;
  await check("name: clicks, fills and selects in one call each, without a screenshot", async () => {
    const before = Number(await evaluate("count.textContent"));
    const clicked = await use("left_click", { target: "Count" });
    home = clicked.tabId;
    assert.equal(Number(await evaluate("count.textContent")), before + 1);
    await use("fill", { target: "Name", text: "Asha" });
    assert.equal(await evaluate("document.querySelector('#name').value"), "Asha");
    await use("select", { target: "Size", text: "Large" });
    assert.equal(await evaluate("size.value"), "l");
    const vague = await one.call("page_computer", { action: "left_click", target: "Piano" });
    assert.equal(vague.errorCode, "AMBIGUOUS_TARGET", JSON.stringify(vague).slice(0, 300));
    const missing = await one.call("page_computer", { action: "left_click", target: "Nonexistent" });
    assert.equal(missing.errorCode, "TARGET_NOT_FOUND");
  });
  await check("reads the page compactly and clicks by ref", async () => {
    const page = await one.call("page_read");
    const line = page.controls.split("\n").find((item) => item.includes('"Count"'));
    const before = Number(await evaluate("count.textContent"));
    await use("left_click", { ref: line.split(" ")[0] });
    assert.equal(Number(await evaluate("count.textContent")), before + 1);
    const old = JSON.stringify(await one.call("page_observe")).length;
    console.log(`      page_read ${JSON.stringify(page).length} bytes, the old page_observe ${old} bytes`);
  });
  await check("inspects a covered button and finds a handler's source", async () => {
    const covered = await one.call("page_inspect", { target: "Covered" });
    assert.ok(covered.problems?.some((problem) => problem.includes("i#cover")), JSON.stringify(covered).slice(0, 600));
    assert.ok(!covered.code.handlers.some((handler) => handler.includes("on the element")), JSON.stringify(covered.code));
    const save = await one.call("page_inspect", { target: "Save order" });
    assert.ok(save.code.handlers?.some((handler) => handler.startsWith("click on the element at http://localhost")), JSON.stringify(save.code));
    const facts = await one.call("page_debug", { include: ["requests", "storage", "performance"] });
    assert.ok(facts.performance?.elements > 10 && facts.storage && Array.isArray(facts.requests));
  });
  await check("follows a link that opens a new tab", async () => {
    const result = await use("left_click", { target: "Open report" });
    assert.ok(result.openedTab?.tabId, JSON.stringify({ ...result, picture: undefined }));
    assert.equal((await one.call("page_read")).title, "Other");
    await one.call("page_target_select", { tabId: home });
    // The report now covers the page, and Chrome would name it as the opener of the next tab.
    const popped = await use("left_click", { target: "Pop out" });
    assert.ok(popped.openedTab?.tabId && popped.openedTab.tabId !== result.openedTab.tabId, JSON.stringify({ ...popped, picture: undefined }));
    await one.call("page_target_select", { tabId: home });
  });
  await check("the icon tells the truth as access changes", async () => {
    assert.match(await iconTitle(home), /can use this tab/);
    assert.equal((await control("disable", home)).ok, true); await sleep(300);
    assert.match(await iconTitle(home), /is off/);
    const refused = await one.call("page_computer", { action: "left_click", target: "Count", tabId: home });
    assert.equal(refused.errorCode, "TAB_NOT_AUTHORIZED", JSON.stringify(refused).slice(0, 300));
    assert.equal((await control("enable", home)).ok, true); await sleep(300);
    assert.match(await iconTitle(home), /can use this tab/);
  });
  await check("a tab the user switched on can go to other websites", async () => {
    const elsewhere = origin.replace("localhost", "shop.test");
    const moved = await use("navigate", { url: `${elsewhere}/` });
    assert.equal(await evaluate("location.hostname"), "shop.test", JSON.stringify({ ...moved, picture: undefined }));
    await use("left_click", { target: "Count" });
    assert.equal(await evaluate("count.textContent"), "1");
    assert.match(await iconTitle(home), /can use this tab/);
    const opened = await use("open_tab", { url: `${elsewhere}/other` });
    assert.notEqual(opened.tabId, home);
    await use("close_tab");
    const userTab = await one.call("page_computer", { action: "close_tab" });
    assert.equal(userTab.errorCode, "NOT_ALLOWED");
    await use("navigate", { url: `${origin}/` });
  });
  await check("a website the user never switched on stays out of reach", async () => {
    const { targetId: strangerId } = await cdp("Target.createTarget", { url: `${origin.replace("localhost", "bank.test")}/`, background: true }); await sleep(600);
    const stranger = await inPopup("chrome.tabs.query({ url: 'http://bank.test/*' }).then((tabs) => tabs[0].id)");
    assert.match(await iconTitle(stranger), /is off/);
    for (const [tool, args] of [["page_read", {}], ["page_debug", {}], ["page_computer", { action: "screenshot" }]]) {
      assert.equal((await one.call(tool, { ...args, tabId: stranger })).errorCode, "TAB_NOT_AUTHORIZED", tool);
    }
    await cdp("Target.closeTarget", { targetId: strangerId });
  });
  await check("keyboard control stays off until the user allows it", async () => {
    assert.equal((await one.call("computer_keys", { keys: "F19" })).errorCode, "KEYBOARD_OFF");
  });
  await check("look-only mode blocks clicks but not debugging, and activity is recorded", async () => {
    await inPopup("chrome.storage.local.set({ controlEnabled: false })");
    assert.equal((await one.call("page_computer", { action: "left_click", target: "Count" })).errorCode, "CONTROL_OFF");
    assert.equal((await one.call("page_debug")).active, true);
    await inPopup("chrome.storage.local.set({ controlEnabled: true })");
    const log = await inPopup("chrome.storage.session.get('activity').then((stored) => stored.activity)");
    assert.ok(log.some((entry) => entry.what === "Click “Count”" && entry.failed) && log.some((entry) => entry.what === "Checked for errors"), JSON.stringify(log.slice(-4)));
    assert.ok(!JSON.stringify(log).includes("Asha"), "typed text leaked into the activity log");
  });
  if (process.env.SHOTS) {
    // The real popup shows the tab behind it; point the page at the fixture tab instead.
    const picture = async (file, page, tabId, width, height) => {
      const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
      const { sessionId: view } = await cdp("Target.attachToTarget", { targetId, flatten: true });
      await cdp("Page.enable", {}, view);
      await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false }, view);
      if (process.env.DARK) await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] }, view);
      if (tabId) await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `if (globalThis.chrome?.tabs) chrome.tabs.query = async () => [{ id: ${tabId} }];` }, view);
      await cdp("Page.navigate", { url: `chrome-extension://${extensionId}/${page}` }, view); await sleep(900);
      const { data } = await cdp("Page.captureScreenshot", { format: "png" }, view);
      await writeFile(join(process.env.SHOTS, file), Buffer.from(data, "base64"));
      await cdp("Target.closeTarget", { targetId });
    };
    await picture("popup-on.png", "session.html", home, 340, 300);
    await control("disable", home); await picture("popup-off.png", "session.html", home, 340, 300); await control("enable", home);
    await picture("settings.png", "options.html", undefined, 760, 1500);
  }
  await cdp("Target.activateTarget", { targetId });
  await check("hard controls work by name in one page_steps call", async () => {
    await one.call("page_target_select", { tabId: home });
    await use("navigate", { url: `${origin}/hard`, screenshot: false });
    const result = await one.call("page_steps", { steps: [
      { action: "fill", target: "Full name", text: "Asha Rao" }, { action: "select", target: "Country", text: "India" }, { action: "left_click", target: "I agree" }, { action: "left_click", target: "Submit form" },
      { action: "left_click", target: "Priority" }, { action: "left_click", target: "High" }, { action: "mouse_move", target: "Account" }, { action: "left_click", target: "Archive account" },
      { action: "left_click", target: "Open settings" },
    ] });
    assert.equal(result.stepsDone, 9, JSON.stringify({ ...result, picture: undefined }));
    assert.equal(result.picture, undefined);
    const log = await evaluate("log");
    assert.deepEqual(log.form, { name: "Asha Rao", country: "India", terms: "on" });
    assert.deepEqual([log.submits, log.priority, log.archived], [1, "High", true]);
  });
  await check("a coordinate still works after the tab is switched off and on, but not after a resize", async () => {
    const shot = await use("screenshot", { tabId: home });
    const spot = await evaluate("(() => { const r = nav.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()");
    const coordinate = spot.map((value) => Math.round(value * shot.screenshot.width / 1200));
    await evaluate("window.pressed = 0; nav.addEventListener('click', () => { pressed += 1; })");
    await control("disable", home); await control("enable", home);
    await use("left_click", { tabId: home, coordinate, screenshot: false });
    assert.equal(await evaluate("pressed"), 1);
    await cdp("Emulation.setDeviceMetricsOverride", { width: 700, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    const stale = await one.call("page_computer", { action: "left_click", tabId: home, coordinate });
    await cdp("Emulation.clearDeviceMetricsOverride", {}, sessionId);
    assert.equal(stale.errorCode, "SCREENSHOT_OUTDATED", JSON.stringify(stale).slice(0, 300));
    assert.equal(await evaluate("pressed"), 1);
  });
  await check("plays written music with chords and both hands, beside adverts that never load", async () => {
    await evaluate(`location.href = "${origin}/piano"`); await sleep(700);
    const started = Date.now();
    const read = await one.call("page_read", { tabId: home });
    assert.equal(read.title, "Piano", JSON.stringify(read).slice(0, 300));
    assert.ok(Date.now() - started < 4_000, `reading took ${Date.now() - started}ms`);
    const played = await one.call("page_play", { tabId: home, bpm: 240, tune: "E5 D#5 E5 E5 [C5 E5 G5]:2", bass: "C3:2 G2:2 C3:2" });
    assert.deepEqual([played.status, played.confirmed, played.notes], ["ok", true, 10], JSON.stringify(played));
    const struck = await evaluate("struck");
    assert.deepEqual(struck.map(([note]) => note).sort(), ["C3", "C3", "C4", "D#4", "E4", "E4", "E4", "E4", "G3", "G4"].sort(), JSON.stringify(struck));
    assert.equal(await evaluate("most"), 4);
    assert.equal(await evaluate("document.querySelectorAll('.on').length"), 0);
    console.log(`      10 notes, at most 4 together, latest ${played.worstLateMs}ms late`);
  });
  await check("works inside an embedded lab: reads the task, fills an unlabelled box, waits for a slow server", async () => {
    await evaluate(`location.href = "${origin}/lab"`); await sleep(900);
    const page = await one.call("page_read", { tabId: home });
    assert.match(page.text, /Course header[^]*embedded frame[^]*rename the table to prices/, page.text);
    assert.ok(!page.controls.includes("gridcell"), page.controls);
    const result = await one.call("page_steps", { tabId: home, steps: [{ action: "fill", target: "Name", text: "prices" }, { action: "left_click", target: "Import" }] });
    assert.equal(result.stepsDone, 2, JSON.stringify(result).slice(0, 400));
    assert.equal(await evaluate("frames[0].document.getElementById('late').innerText"), "Imported prices");
  });
  await check("finds the notes on pianos with numbers, or with no labels at all", async () => {
    for (const kind of ["midi", "bare"]) {
      await evaluate(`location.href = "${origin}/keys-${kind}"`); await sleep(700);
      const played = await one.call("page_play", { tabId: home, bpm: 300, tune: "C4 C#4 E4 [F4 A4]" });
      assert.deepEqual([played.status, played.confirmed], ["ok", true], `${kind}: ${JSON.stringify(played)}`);
      assert.deepEqual((await evaluate("struck")).map(([note]) => Number(note)), [60, 61, 64, 65, 69], kind);
    }
  });
  await check("keeps its place on a busy page with lookalikes, moving adverts and pop-ups", async () => {
    await evaluate(`location.href = "${origin}/busy"`); await sleep(1500);
    const click = (within, extra = {}) => one.call("page_computer", { action: "left_click", target: "Play", tabId: home, ...(within ? { within } : {}), ...extra });
    const vague = await click();
    assert.equal(vague.errorCode, "AMBIGUOUS_TARGET"); assert.match(vague.message, /within/);
    assert.equal((await click("Sorry Not Sorry")).status, "ok");
    assert.equal((await click("Sorry - Justin")).status, "ok");
    const popup = await click("Baby");
    assert.match(popup.popupIgnored ?? "", /popup-ads\.test/, JSON.stringify(popup).slice(0, 400));
    assert.deepEqual(await evaluate("played"), ["Sorry Not Sorry - Demi Lovato", "Sorry - Justin Bieber", "Baby - Justin Bieber"]);
    const followed = await click("Peaches");
    assert.ok(followed.openedTab?.tabId, JSON.stringify(followed).slice(0, 300));
    await one.call("page_target_select", { tabId: home });
    const report = await one.call("page_debug", { tabId: home });
    assert.ok(report.issues.some((issue) => /reading 'id'/.test(issue.message)), JSON.stringify(report.issues).slice(0, 500));
    assert.ok(!JSON.stringify(report.issues).includes("criteo") && !JSON.stringify(report.issues).includes("doubleclick"), JSON.stringify(report.issues).slice(0, 600));
    assert.match(report.adsAndTrackers ?? "", /criteo|doubleclick/);
  });
  await check("a task stays on its tab when the user looks at another switched-on tab", async () => {
    const agent = mcp("sticky"); await agent.start();
    await cdp("Target.activateTarget", { targetId }); await sleep(200);
    assert.equal((await agent.call("page_read")).title, "Videos");
    const { targetId: second } = await cdp("Target.createTarget", { url: `${origin}/editors` }); await sleep(600);
    const secondId = await inPopup("chrome.tabs.query({ url: 'http://localhost/editors*' }).then((tabs) => tabs[0].id)");
    await control("enable", secondId); await cdp("Target.activateTarget", { targetId: second }); await sleep(200);
    const still = await agent.call("page_read");
    assert.equal(still.title, "Videos");
    assert.deepEqual([still.userIsLookingAt?.tabId, still.userIsLookingAt?.title], [secondId, "Editors"]);
    assert.equal((await agent.call("page_read", { tabId: secondId })).title, "Editors");
    assert.equal((await agent.call("page_read")).title, "Editors");
    await cdp("Target.closeTarget", { targetId: second }); await cdp("Target.activateTarget", { targetId }); await sleep(300);
    assert.equal((await agent.call("page_read")).title, "Videos");
    agent.child.stdin.end();
  });
  await check("writes a formatted, coloured piece in one call and confirms it", async () => {
    for (const address of ["/editors", "/editors?own"]) {
      await use("navigate", { tabId: home, url: origin + address, screenshot: false });
      const piece = '<h1 style="color:#0b5394">Big title</h1><p onclick="hits=99">Some <b style="color:rgb(153, 0, 0)">red words</b><img src=x onerror="hits=99"></p><ul><li>one</li><li>two</li></ul><script>hits=99</scr' + 'ipt>';
      const added = await one.call("page_write", { tabId: home, content: piece });
      assert.deepEqual([added.status, added.confirmed, added.words], ["ok", true, 7], JSON.stringify(added).slice(0, 500));
      assert.equal(added.picture, undefined);
      assert.deepEqual(await evaluate("[rich.querySelector('h1').style.color, rich.querySelector('b').style.color, rich.querySelectorAll('li').length, rich.innerText.includes('Old words'), rich.querySelectorAll('img,script,[onclick]').length, hits]"),
        ["rgb(11, 83, 148)", "rgb(153, 0, 0)", 2, true, 0, 0], address);
    }
    await use("navigate", { tabId: home, url: `${origin}/editors`, screenshot: false });
    const replaced = await one.call("page_write", { tabId: home, where: "replace", content: "# New\n\nOnly **this** now" });
    assert.ok(replaced.confirmed, JSON.stringify(replaced).slice(0, 400));
    assert.equal(await evaluate("rich.innerText.includes('Old words')"), false);
    const note = await one.call("page_write", { tabId: home, target: "Notes", content: "second line" });
    assert.ok(note.confirmed, JSON.stringify(note).slice(0, 400));
    assert.equal(await evaluate("plain.value"), "first\nsecond line");
  });
  await check("writes, replaces and reads back a Google Doc", async () => {
    await use("navigate", { tabId: home, url: `https://docs.google.com:${docs.address().port}/document/d/abc/edit`, screenshot: false });
    const before = await one.call("page_read", { tabId: home });
    assert.equal(before.text, "Old paragraph.", JSON.stringify(before).slice(0, 400));
    const added = await one.call("page_write", { tabId: home, content: '<h1 style="color:#0b5394">Plan</h1><p>Two more words.</p>' });
    assert.deepEqual([added.confirmed, added.words], [true, 4], JSON.stringify(added).slice(0, 500));
    assert.match(added.documentNow, /^Old paragraph\.\nPlan\nTwo more words\.$/);
    const replaced = await one.call("page_write", { tabId: home, where: "replace", content: "# Fresh start" });
    assert.deepEqual([replaced.confirmed, replaced.documentNow], [true, "Fresh start"], JSON.stringify(replaced).slice(0, 500));
    assert.match(await evaluate("model()"), /^<h1>Fresh start<\/h1>$/);
    await one.call("page_write", { tabId: home, where: "replace", content: "<table><tr><td>Day</td><td>Time</td><td>Paper</td></tr><tr><td>Wednesday</td><td>2:00 PM - 5:00 PM</td><td>Design and Analysis of Algorithms for everybody who needs them</td></tr></table>" });
    const widths = [...(await evaluate("model()")).matchAll(/<col width="(\d+)"/g)].map((match) => Number(match[1]));
    assert.ok(widths.length === 3 && widths[0] >= 80 && widths[1] >= 130 && widths[2] > widths[1] && widths.reduce((a, b) => a + b) <= 624, JSON.stringify(widths));
    await use("navigate", { tabId: home, url: `${origin}/editors`, screenshot: false });
  });
  await check("clicks colour cells by name, answers in words, and suggests names for a wrong guess", async () => {
    const clicked = await one.call("page_computer", { tabId: home, action: "left_click", target: "dark blue 2" });
    assert.equal(await evaluate("hits"), 1);
    assert.equal(clicked.picture, undefined);
    assert.equal(clicked.now?.title, "Editors", JSON.stringify(clicked).slice(0, 300));
    const wrong = await one.call("page_steps", { tabId: home, steps: [{ action: "left_click", target: "dark purple 2" }] });
    assert.match(wrong.message, /Similar: .*dark purple 1/, JSON.stringify(wrong).slice(0, 400));
    assert.ok(!JSON.stringify(wrong).includes("__godsHandTrace"));
    await use("navigate", { tabId: home, url: `${origin}/hard`, screenshot: false });
  });
  await check("typing continues while the page rewrites its own address", async () => {
    const result = await one.call("page_steps", { steps: [{ action: "left_click", target: "Comment" }, { action: "type", text: "This is " }, { action: "key", text: process.platform === "darwin" ? "cmd+b" : "ctrl+b" }, { action: "type", text: "urgent and important" }] });
    assert.equal(result.stepsDone, 4, JSON.stringify({ ...result, picture: undefined }));
    assert.equal(await evaluate("rt.innerText"), "This is urgent and important");
    assert.match(await evaluate("rt.innerHTML"), /<b>urgent/);
  });
  await check("typing never presses a focused button, and later steps do not run", async () => {
    await evaluate("document.querySelector('#f button').focus()");
    const result = await one.call("page_steps", { steps: [{ action: "type", text: "a b c" }, { action: "left_click", target: "Open settings" }] });
    assert.deepEqual([result.errorCode, result.failedStep, result.stepsDone], ["NOT_IN_A_FIELD", 1, 0], JSON.stringify({ ...result, picture: undefined }));
    assert.equal(await evaluate("log.submits"), 0);
  });
  await check("clicks inside embedded frames by name, including another site's", async () => {
    const ambiguous = await one.call("page_computer", { action: "left_click", target: "Pay now" });
    assert.equal(ambiguous.errorCode, "AMBIGUOUS_TARGET", JSON.stringify(ambiguous).slice(0, 300));
    const refs = (await one.call("page_read", { tabId: home, query: "Pay now" })).controls.split("\n").map((line) => line.split(" ")[0]);
    const site = {};
    for (const ref of refs) {
      await evaluate("log.frames = []");
      await use("left_click", { ref, screenshot: false });
      await sleep(150);
      site[await evaluate("log.frames.join()")] = ref;
    }
    assert.deepEqual(Object.keys(site).sort(), ["localhost", "other.test"]);
    // Scrolling to a distant frame and clicking at once used to miss now and then.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await evaluate(`scrollTo(0, ${attempt % 2 ? 0 : 400}); log.frames = []`);
      await use("left_click", { ref: site["other.test"], screenshot: false });
      await sleep(100);
      assert.deepEqual(await evaluate("log.frames"), ["other.test"], `attempt ${attempt}`);
    }
    await use("navigate", { url: `${origin}/`, screenshot: false });
  });
  await check("a second editor works at the same time", async () => {
    const two = mcp("two"); await two.start();
    const report = await two.call("page_debug");
    assert.equal(report.tab?.title, "Fixture shop", JSON.stringify(report).slice(0, 400));
    one.child.stdin.end(); await sleep(500);
    const after = await two.call("page_debug");
    assert.equal(after.tab?.title, "Fixture shop", JSON.stringify(after).slice(0, 400));
    one.call = two.call;
  });
  await check("the icon turns amber when the last editor closes", async () => {
    const lonely = mcp("three"); await lonely.start();
    assert.match(await iconTitle(home), /can use this tab/);
    for (const child of children.slice(1)) child.kill();
    await sleep(700);
    assert.match(await iconTitle(home), /no editor is connected/);
    const back = mcp("four"); await back.start();
    const started = Date.now();
    assert.equal((await back.call("page_read")).title, "Fixture shop");
    console.log(`      a new editor was working after ${Date.now() - started}ms`);
    assert.match(await iconTitle(home), /can use this tab/);
    one.call = back.call;
  });
  await check("a request this extension does not know is answered, and other work carries on", async () => {
    for (const child of children.slice(1)) child.kill();
    await sleep(700);
    await cp(join(work, "server"), join(work, "server-next"), { recursive: true });
    const schemas = join(work, "server-next/phase5/schemas.js");
    const source = await readFile(schemas, "utf8");
    assert.ok(source.includes('"caught"'));
    await writeFile(schemas, source.replace('"caught"', '"caught", "from-the-future"'));
    const next = mcp("next", "server-next"); await next.start();
    await next.call("page_read");
    const [working, unknown] = await Promise.all([next.call("page_computer", { action: "wait", duration: 1.5 }), sleep(400).then(() => next.call("page_debug", { include: ["from-the-future"] }))]);
    assert.equal(unknown.errorCode, "EXTENSION_OUTDATED", JSON.stringify(unknown));
    assert.match(unknown.message, /extension in Chrome is \d+\.\d+\.\d+/);
    assert.equal(working.status, "ok", JSON.stringify(working).slice(0, 300));
    const started = Date.now();
    assert.equal((await next.call("page_read")).title, "Fixture shop");
    assert.ok(Date.now() - started < 2_000, "had to connect again");
    for (const child of children.slice(1)) child.kill();
    await sleep(700);
    const back = mcp("five"); await back.start(); await back.call("page_read");
    one.call = back.call;
  });
  await check("clicks while another tab is in front", async () => {
    const before = Number(await evaluate("count.textContent"));
    const tabId = home;
    const started = Date.now();
    const other = await cdp("Target.createTarget", { url: `${origin}/other` });
    await cdp("Target.activateTarget", { targetId: other.targetId }); await sleep(500);
    const result = await one.call("page_computer", { action: "left_click", tabId, target: "Count" });
    assert.equal(result.status, "ok", JSON.stringify(result).slice(0, 400));
    assert.equal(Number(await evaluate("count.textContent")), before + 1);
    assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started}ms`);
  });

  // The main switch: turned on once, then every website without another click.
  const set = async (values) => { await inPopup(`chrome.storage.local.set(${JSON.stringify(values)})`); await sleep(400); };
  const on = (host, path = "/") => `${origin.replace("localhost", host)}${path}`;
  const tabs = () => inPopup("chrome.tabs.query({}).then((all) => all.map(({ id, url = '', active, groupId, windowId }) => ({ id, url, active, groupId, windowId })))");
  await set({ access: "all", on: true });
  const agent = mcp("main"); await agent.start();
  const go = async (action, extra = {}) => {
    const result = await agent.call("page_computer", { action, ...extra });
    assert.equal(result.status, "ok", JSON.stringify({ ...result, picture: undefined }).slice(0, 500));
    return result;
  };
  let mail;
  await check("main switch: uses a website the user already has open, with no click", async () => {
    const { targetId: opened } = await cdp("Target.createTarget", { url: on("mail.test") }); await sleep(600);
    await cdp("Target.activateTarget", { targetId: opened }); await sleep(200);
    mail = (await tabs()).find(({ url }) => url.includes("mail.test")).id;
    assert.match(await iconTitle(mail), /can use this tab/);
    const page = await agent.call("page_read");
    assert.match(page.url, /mail[.]test/, JSON.stringify(page).slice(0, 300));
    await go("left_click", { target: "Count" });
  });
  let mine;
  await check("main switch: opens, switches and closes tabs by itself, in its own group", async () => {
    const first = await go("open_tab", { url: on("news.test") });
    const second = await go("open_tab", { url: on("shop.test") });
    mine = first.tabId;
    const all = await tabs();
    const groups = [first.tabId, second.tabId].map((id) => all.find((tab) => tab.id === id).groupId);
    assert.ok(groups[0] !== -1 && groups[0] === groups[1], JSON.stringify(all));
    assert.equal(await inPopup(`chrome.tabGroups.get(${groups[0]}).then(({ title }) => title)`), "Gods Hand");
    assert.equal(all.find((tab) => tab.id === mail).groupId, -1);
    const listed = (await agent.call("page_tabs_list")).tabs;
    assert.ok(listed.some((tab) => tab.tabId === mail && !tab.openedByAgent) && listed.some((tab) => tab.tabId === mine && tab.openedByAgent), JSON.stringify(listed));
    await agent.call("page_target_select", { tabId: mine });
    assert.equal((await tabs()).find((tab) => tab.id === mine).active, true);
    assert.match((await agent.call("page_read")).url, /news[.]test/);
    await go("navigate", { url: on("shop.test", "/other") });
    assert.match((await tabs()).find((tab) => tab.id === mine).url, /shop[.]test/, "its own tab is reused");
    await agent.call("page_target_select", { tabId: second.tabId });
    await go("close_tab");
    assert.ok(!(await tabs()).some((tab) => tab.id === second.tabId));
  });
  await check("main switch: after a link is clicked, the answer is about the next page, even from a slow server", async () => {
    await go("navigate", { url: on("news.test") });
    const clicked = await go("left_click", { target: "Slow story" });
    assert.match(clicked.now.url, /slow-story/, JSON.stringify(clicked.now));
    assert.equal((await agent.call("page_read")).title, "Slow story");
  });
  await check("goes through a sliding menu, and is told its choices after each click", async () => {
    await go("navigate", { url: on("news.test", "/player") });
    const first = await go("left_click", { target: "Settings" });
    assert.deepEqual(first.now.menuOpened, { title: "Settings", options: ["Ambient mode", "Playback speed Normal", "Quality Auto"] }, JSON.stringify(first.now));
    const second = await go("left_click", { target: "Quality" });
    assert.deepEqual(second.now.menuOpened, { title: "Quality", options: ["1080p Premium", "1080p HD", "720p", "480p", "Auto (selected)"] }, JSON.stringify(second.now));
    assert.equal((await go("left_click", { target: "720p" })).now.menuOpened, undefined);
    const again = await agent.call("page_steps", { steps: [{ action: "left_click", target: "Settings" }, { action: "left_click", target: "Quality" }] });
    assert.deepEqual(again.now.menuOpened.options, ["1080p Premium", "1080p HD", "720p (selected)", "480p", "Auto"], JSON.stringify(again));
    await go("left_click", { target: "1080p" });
    const plain = await agent.call("page_steps", { steps: [{ action: "left_click", target: "Settings" }, { action: "left_click", target: "Quality" }] });
    assert.ok(plain.now.menuOpened.options.includes("1080p HD (selected)"), JSON.stringify(plain));
    const gear = (await agent.call("page_read")).controls.split("\n").find((line) => line.includes('"Settings"') && line.includes("button")).split(" ")[0];
    await go("left_click", { ref: gear }); await sleep(600);
    assert.equal((await go("left_click", { ref: gear })).now.menuOpened?.title, "Settings", "a ref survives its own menu opening");
    const spot = (await tabs()).find(({ active }) => active).id;
    assert.equal(await inPopup(`chrome.scripting.executeScript({ target: { tabId: ${spot} }, func: () => scrollY }).then(([{ result }]) => result)`), 0, "the page jumped");
  });
  await check("scrolls the feed and not the side menu, says when it ends, and goes to things by name", async () => {
    await go("navigate", { url: on("news.test", "/feed") });
    const feedTab = (await tabs()).find(({ active }) => active).id;
    const inFeed = (code) => inPopup(`chrome.scripting.executeScript({ target: { tabId: ${feedTab} }, func: () => { ${code} } }).then(([{ result }]) => result)`);
    await inFeed("window.path = []; addEventListener('scroll', () => path.push(scrollY));");
    const started = Date.now();
    const first = await go("scroll", { scroll_amount: 8 });
    const path = await inFeed("return window.path");
    assert.ok(path.length >= 8 && path.every((at, i) => i === 0 || at >= path[i - 1]), `jumped instead of gliding: ${path}`);
    assert.ok(Date.now() - started < 2_600, `a page that keeps loading held the scroll up for ${Date.now() - started}ms`);
    assert.ok(first.moved > 500 && /%$|end/.test(first.at), JSON.stringify({ ...first, picture: undefined }));
    const { text } = await agent.call("page_read");
    assert.ok(/Post 6\b/.test(text) && !/Post 2\b/.test(text) && !/Menu/.test(text), `reads what is on screen: ${text.slice(0, 200)}`);
    let last; for (let i = 0; i < 15 && last?.moved !== 0; i += 1) last = await go("scroll", { scroll_amount: 12, screenshot: i % 2 === 0 });
    assert.deepEqual([last.moved, last.at, /Nothing moved/.test(last.note)], [0, "end", true], JSON.stringify({ ...last, picture: undefined }));
    assert.match((await agent.call("page_read")).text, /Post 40/, "the feed did not load to its end");
    const menu = await go("scroll", { target: "Menu 3", scroll_direction: "down", scroll_amount: 5 });
    assert.ok(menu.moved > 300 && menu.at !== "end", JSON.stringify({ ...menu, picture: undefined }));
    await go("scroll", { target: "Menu 30" });
    assert.match((await agent.call("page_read")).controls, /Menu 30/);
  });
  await check("finds posts by topic while it scrolls, and puts the first on screen", async () => {
    await go("navigate", { url: on("news.test", "/feed") });
    const started = Date.now();
    const result = await agent.call("page_explore", { lookFor: ["lighthouse"], count: 2 });
    assert.equal(result.found?.length, 2, JSON.stringify(result).slice(0, 600));
    assert.ok(/Post 17/.test(result.found[0].text) && result.inView, JSON.stringify(result).slice(0, 600));
    assert.match((await agent.call("page_read")).text.slice(0, 900), /lighthouse/);
    console.log(`      read ${result.screens} screens in ${Date.now() - started}ms`);
    assert.equal((await agent.call("page_explore", { lookFor: ["submarine"], screens: 3 })).found.length, 0);
  });
  await check("reads the end of a log, and finds a line in it, also inside an embedded frame", async () => {
    await go("navigate", { url: on("news.test", "/console") });
    const end = await agent.call("page_read", { tail: 3 });
    assert.match(end.text, /line 6000 ok$/, JSON.stringify(end).slice(0, 400));
    const found = await agent.call("page_read", { find: "fatal" });
    assert.equal(found.matches, 1, JSON.stringify(found).slice(0, 400));
    assert.match(found.text, /2501: .*FATAL disk is full/);
    assert.ok(found.text.length < 200);
    assert.equal((await agent.call("page_read", { find: "no such words" })).matches, 0);
    await go("navigate", { url: on("news.test", "/console?again") });
    await go("wait", { text: "line 5990 ok", duration: 6 });
  });
  await check("clicks a radio button and a checkbox that are hidden behind their labels", async () => {
    const tab = (await tabs()).find(({ active }) => active).id;
    const state = () => inPopup(`chrome.scripting.executeScript({ target: { tabId: ${tab} }, func: () => [document.querySelector("#plat").checked, document.querySelector("#agree").checked] }).then(([{ result }]) => result)`);
    await go("left_click", { target: "Platform" });
    assert.deepEqual(await state(), [true, false]);
    await go("left_click", { target: "Accept terms" });
    assert.deepEqual(await state(), [true, true]);
  });
  await check("waits for words to come, to go, and for an address, and gives up when told", async () => {
    const steps = await agent.call("page_steps", { steps: [{ action: "left_click", target: "Deploy" }, { action: "wait", text: "deploy complete" }, { action: "wait", url: "/console/done", duration: 8 }] });
    assert.equal(steps.status, "ok", JSON.stringify(steps).slice(0, 400));
    assert.ok(steps.waitedMs < 3_000, JSON.stringify(steps));
    await go("left_click", { target: "Deploy" });
    const gone = await go("wait", { text: "Building", gone: true });
    assert.ok(gone.waitedMs > 500 && gone.waitedMs < 4_000 && !gone.note, JSON.stringify(gone));
    const started = Date.now();
    const never = await agent.call("page_computer", { action: "wait", text: "Rollback", duration: 2 });
    assert.equal(never.errorCode, "WAIT_TIMED_OUT", JSON.stringify(never));
    assert.ok(Date.now() - started < 4_500);
    // The page is replaced while it waits.
    await inPopup(`chrome.tabs.query({ active: true }).then(([tab]) => { setTimeout(() => chrome.tabs.update(tab.id, { url: ${JSON.stringify(on("news.test", "/slow-story"))} }), 500) })`);
    assert.ok((await go("wait", { text: "It arrived", duration: 15 })).waitedMs > 2_000);
  });
  await check("reads other addresses of the same site with its sign-in, and only of that site", async () => {
    await go("navigate", { url: on("news.test", "/console") });
    const tab = (await tabs()).find(({ active }) => active).id;
    assert.equal((await agent.call("page_fetch", { url: "/api/me" })).httpStatus, 401);
    await inPopup(`chrome.scripting.executeScript({ target: { tabId: ${tab} }, func: () => { document.cookie = "sid=42;path=/" } })`);
    const me = await agent.call("page_fetch", { url: "/api/me" });
    assert.ok(me.httpStatus === 200 && /"signedIn":true/.test(me.text), JSON.stringify(me));
    assert.ok(!JSON.stringify(me).includes("sk-abcdefghijklmnop"), "leaked a key");
    const log = await agent.call("page_fetch", { url: "/app.log", tail: 2 });
    assert.match(log.text, /line 5999 ok\n.*line 6000 ok$/, JSON.stringify(log).slice(0, 300));
    assert.equal((await agent.call("page_fetch", { url: on("mail.test", "/api/me") })).errorCode, "OTHER_SITE");
    assert.equal((await agent.call("page_fetch", { url: "//mail.test/api/me" })).errorCode, "OTHER_SITE");
    assert.equal((await agent.call("page_fetch", { url: "file:///etc/hosts" })).errorCode, "OTHER_SITE");
    assert.equal((await agent.call("page_fetch", { url: "/api/leave" })).errorCode, "FETCH_FAILED");
    assert.equal((await agent.call("page_fetch", { url: "/account/logout" })).errorCode, "MAY_CHANGE_SOMETHING");
    assert.match((await tabs()).find(({ id }) => id === tab).url, /console/, "left the page");
    await inPopup("chrome.storage.local.set({ controlEnabled: false })"); await sleep(300);
    assert.equal((await agent.call("page_fetch", { url: "/api/me" })).errorCode, "CONTROL_OFF");
    await inPopup("chrome.storage.local.set({ controlEnabled: true })"); await sleep(300);
  });
  await check("says when a page needs a sign-in, and not on ordinary pages", async () => {
    for (const path of Object.keys(SIGN_IN)) {
      await go("navigate", { url: on("news.test", path), screenshot: false });
      assert.match((await agent.call("page_read")).signIn ?? "", /sign in/, path);
    }
    const opened = await go("open_tab", { url: on("news.test", "/signin-scan") });
    assert.match(opened.signIn ?? "", /sign in/); await go("close_tab");
    for (const path of Object.keys(NOT_SIGN_IN)) {
      await go("navigate", { url: on("news.test", path), screenshot: false });
      assert.equal((await agent.call("page_read")).signIn, undefined, path);
    }
  });
  await check("opens a page that goes through a slow sign-in redirect on another site", async () => {
    const opened = await go("open_tab", { url: on("news.test", "/sso") });
    assert.equal((await go("wait", { text: "Welcome", duration: 12 })).tabId, opened.tabId);
    assert.match((await agent.call("page_read")).url, /other[.]test/);
    await go("close_tab");
  });
  await check("a closed tab stops the work instead of moving it into the user's page", async () => {
    await agent.call("page_target_select", { tabId: mail });
    const mine2 = (await go("open_tab", { url: on("news.test", "/editors") })).tabId;
    await inPopup(`chrome.tabs.remove(${mine2})`); await sleep(400);
    await inPopup(`chrome.tabs.update(${mail}, { active: true })`); await sleep(300);
    const before = await inPopup(`chrome.scripting.executeScript({ target: { tabId: ${mail} }, func: () => { document.querySelector("#name").focus(); return document.querySelector("#name").value } }).then(([{ result }]) => result)`);
    const typed = await agent.call("page_computer", { action: "type", text: "into the wrong page" });
    assert.equal(typed.errorCode, "TAB_CLOSED", JSON.stringify(typed));
    assert.equal(await inPopup(`chrome.scripting.executeScript({ target: { tabId: ${mail} }, func: () => document.querySelector("#name").value }).then(([{ result }]) => result)`), before);
    assert.match((await agent.call("page_read")).url, /mail[.]test/);
  });
  await check("main switch: going to another site leaves the user's page alone", async () => {
    await agent.call("page_target_select", { tabId: mail });
    const moved = await go("navigate", { url: on("news.test") });
    assert.notEqual(moved.tabId, mail);
    assert.match((await tabs()).find((tab) => tab.id === mail).url, /mail[.]test/);
    assert.equal((await agent.call("page_computer", { action: "close_tab", tabId: mail })).errorCode, "NOT_ALLOWED");
  });
  await check("main switch: blocked sites cannot be opened, read, listed or reached by a link", async () => {
    await set({ blockedSites: ["mail.test", "bank.test"] });
    assert.match(await iconTitle(mail), /is off/);
    for (const [tool, args] of [["page_read", { tabId: mail }], ["page_debug", { tabId: mail }], ["page_computer", { action: "screenshot", tabId: mail }], ["page_target_select", { tabId: mail }],
      ["page_computer", { action: "open_tab", url: on("www.bank.test") }], ["page_computer", { action: "navigate", url: on("login.bank.test") }]]) {
      assert.equal((await agent.call(tool, args)).errorCode, "SITE_BLOCKED", `${tool} ${JSON.stringify(args)}`);
    }
    assert.ok(!JSON.stringify(await agent.call("page_tabs_list")).includes("mail.test"));
    const inside = (await go("open_tab", { url: on("news.test") })).tabId;
    await inPopup(`chrome.tabs.update(${inside}, { url: ${JSON.stringify(on("bank.test"))} })`); await sleep(700);
    assert.equal((await agent.call("page_read", { tabId: inside })).errorCode, "SITE_BLOCKED");
    await set({ blockedSites: [] });
    assert.match((await agent.call("page_read", { tabId: mail })).url, /mail[.]test/);
  });
  await check("debugging exam: finds the faults of a broken shop, also those without an error", async () => {
    const shop = (await go("open_tab", { url: `${origin}/exam`, screenshot: false })).tabId;
    await agent.call("page_debug"); await sleep(1_800);
    await agent.call("page_debug", { include: ["caught"] });
    const used = await agent.call("page_steps", { tabId: shop, steps: [{ action: "left_click", target: "Search" }, { action: "type", text: "te" }, { action: "wait", duration: 0.2 }, { action: "type", text: "a" }, { action: "wait", duration: 1.2 }, { action: "left_click", target: "Save order" }, { action: "left_click", target: "Apply coupon" }, { action: "left_click", target: "Pay now" }, { action: "wait", duration: 2.5 }] });
    assert.equal(used.status, "ok", JSON.stringify({ ...used, picture: undefined }).slice(0, 400));
    const report = await agent.call("page_debug", { tabId: shop });
    const [errors, silent] = [JSON.stringify(report.issues), (report.page.silentProblems ?? []).join("\n")];
    const save = await agent.call("page_inspect", { tabId: shop, target: "Save order" });
    const faults = {
      "missing logo": /logo\.png/.test(errors), "blocked by CORS": /CORS/.test(errors), "unhandled rejection": /missing site id/.test(errors),
      "server error with its reason": /GATEWAY_URL is not set/.test(errors), "crash with file and line": /reading 'id'.*app\.js:\d+/.test(errors), "error the code hides": /Caught and hidden.*reading 'code'/.test(errors),
      "order sent twice": /POST \/api\/order was sent 2 times/.test(silent), "old answer wins": /wrong order/.test(silent), "requests one by one": /12 separate|11 separate/.test(silent),
      "NaN shown": /NaN/.test(silent), "invisible text": /almost invisible.*Free delivery/.test(silent), "text cut off": /cut off/.test(silent), "page too wide": /wider than the window.*div#wide/.test(silent),
      "covered button": /"Subscribe" cannot be clicked: div#promo, which is invisible/.test(silent), "message off screen": /outside the screen.*Payment failed/.test(silent), "no label": /no label.*input#email/.test(silent),
      "freeze": /froze for/.test(silent), "expired session": /"session" expired/.test(silent), "memory leak": /Memory leak/.test(silent), "handler attached twice": /2 times/.test(JSON.stringify(save.code.attachedMoreThanOnce ?? "")),
    };
    const missed = Object.keys(faults).filter((name) => !faults[name]);
    console.log(`      found ${Object.keys(faults).length - missed.length} of ${Object.keys(faults).length} planted faults`);
    if (process.env.EXAM) console.log(JSON.stringify(report.page.silentProblems, null, 1), JSON.stringify(save.code));
    assert.deepEqual(missed, [], `missed: ${missed}\n${silent}\n${errors.slice(0, 1500)}`);
    await go("close_tab", { tabId: shop });
  });
  const run = async (tabId, code) => inPopup(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: () => { ${code} } }).then(([{ result }]) => result)`);
  await check("rewind: tells what just broke on localhost, without doing it again", async () => {
    const shop = (await go("open_tab", { url: `${origin}/`, screenshot: false })).tabId;
    await go("fill", { target: "Name", text: "private words" });
    await go("left_click", { target: "Save order" }); await sleep(900);
    const past = await agent.call("page_rewind", { tabId: shop, seconds: 20 });
    const story = JSON.stringify(past);
    assert.equal(past.status, "ok", story.slice(0, 400));
    assert.match(past.problem, /FAILED POST .api.save.* 500 .*orders.total column/, story.slice(0, 1200));
    assert.ok(past.before.some((line) => /Clicked "Save order"/.test(line)), story);
    assert.ok(/reading 'id'/.test(story) && /The page showed: Could not save your order/.test(story), story);
    for (const secret of ["private words", "supersecretvalue", "sk-abcdefghijklmnop", "hunter2"]) assert.ok(!story.includes(secret), `leaked ${secret}`);
    // The story goes on over a page change.
    await go("navigate", { url: `${origin}/other`, screenshot: false }); await sleep(300);
    assert.match(JSON.stringify(await agent.call("page_rewind", {})), /Save order.*Opened .*other/);
    await go("close_tab");
    const elsewhere = (await go("open_tab", { url: on("news.test"), screenshot: false })).tabId;
    assert.equal((await agent.call("page_rewind", { tabId: elsewhere })).status, "recording_started");
    await go("left_click", { target: "Count" });
    assert.match(JSON.stringify(await agent.call("page_rewind", { tabId: elsewhere })), /Clicked \\"Count/);
    await go("close_tab");
    await set({ rewindEnabled: false });
    const off = (await go("open_tab", { url: `${origin}/`, screenshot: false })).tabId; await sleep(300);
    assert.equal((await agent.call("page_rewind", { tabId: off })).status, "recording_started");
    await go("close_tab"); await set({ rewindEnabled: true });
  });
  await check("learns a task by watching once, and repeats it with another value", async () => {
    const tab = (await go("open_tab", { url: on("news.test", "/claim"), screenshot: false })).tabId;
    assert.equal((await agent.call("page_learn", { action: "start" })).status, "watching");
    const shown = await agent.call("page_steps", { steps: [{ action: "left_click", target: "Choose", within: "Meals" }, { action: "fill", target: "Amount", text: "120" }, { action: "select", target: "Trip", text: "Delhi" }] });
    assert.equal(shown.status, "ok", JSON.stringify(shown).slice(0, 300));
    await run(tab, `const s = document.querySelector("#trip"); s.value = "Delhi"`);
    await go("left_click", { target: "Next page" }); await sleep(600);
    await go("left_click", { target: "Finish claim" }); await sleep(300);
    const saved = await agent.call("page_learn", { action: "save", name: "Meal claim" });
    assert.equal(saved.status, "saved", JSON.stringify(saved));
    assert.deepEqual(saved.steps.filter((step) => !/Trip/.test(step)), ['Click "Choose" near "Meals"', 'Fill "Amount": 120', 'Click "Next page"', 'Click "Finish claim"'], JSON.stringify(saved));
    await run(tab, "localStorage.clear()"); await go("close_tab");
    const again = await agent.call("page_learn", { action: "run", name: "meal  claim", values: { Amount: "250" } });
    assert.equal(again.status, "ok", JSON.stringify({ ...again, picture: undefined }).slice(0, 600));
    assert.match(await run(again.tabId, "return localStorage.done"), /^meals,250,/);
    assert.equal((await agent.call("page_learn", { action: "run", name: "Meal claim", values: { Colour: "red" } })).errorCode, "INVALID_INPUT");
    assert.equal((await agent.call("page_learn", { action: "list" })).tasks.length, 1);
    await go("close_tab");
  });
  await check("never keeps a password while learning, and stops for the user to type it", async () => {
    await go("open_tab", { url: on("news.test", "/claim"), screenshot: false });
    await agent.call("page_learn", { action: "start" });
    await go("fill", { target: "Password", text: "topsecret99" });
    await go("left_click", { target: "Choose", within: "Travel" }); await sleep(200);
    await agent.call("page_learn", { action: "save", name: "login" });
    const kept = await readFile(join(work, ".config/gods-hand/tasks.json"), "utf8");
    assert.ok(/"secret": true/.test(kept) && !kept.includes("topsecret99"), kept);
    await go("close_tab");
    const stopped = await agent.call("page_learn", { action: "run", name: "login" });
    assert.equal(stopped.status, "needs_user", JSON.stringify(stopped).slice(0, 400));
    assert.equal(stopped.left.length, 1);
    assert.equal((await agent.call("page_learn", { action: "forget", name: "login" })).status, "ok");
    await agent.call("page_computer", { action: "close_tab", tabId: stopped.tabId });
  });
  await check("the user points at something on the page, and the click does not reach the page", async () => {
    const tab = (await go("open_tab", { url: `${origin}/fragile` })).tabId;
    const listing = (await agent.call("page_read")).controls.split("\n").find((line) => line.includes("Add person"));
    const [x, y] = /@(\d+),(\d+)/.exec(listing).slice(1).map(Number);
    const picking = agent.call("page_inspect", { pick: true }); await sleep(700);
    await agent.call("page_computer", { action: "left_click", coordinate: [x, y], screenshot: false });
    const picked = await picking;
    assert.equal(picked.name, "Add person", JSON.stringify(picked).slice(0, 400));
    assert.match(picked.element, /button#add/);
    assert.equal(await run(tab, `return document.querySelector("#out").textContent`), "");
  });
  await check("shows its cursor to the user, but not in its own pictures", async () => {
    const tab = (await tabs()).find(({ active }) => active).id;
    const ghost = () => run(tab, `const g = [...document.documentElement.children].at(-1); return g.getAttribute("aria-hidden") === "true" ? g.style.visibility + g.style.opacity : "none"`);
    await go("left_click", { target: "Add person", screenshot: false });
    assert.equal(await ghost(), "visible1");
    assert.equal(await run(tab, `return document.querySelector("#out").textContent`), "added");
    const size = (await go("screenshot")).picture.length;
    await set({ ghostCursor: false }); await go("navigate", { url: `${origin}/fragile`, screenshot: false });
    await go("left_click", { target: "Add person", screenshot: false });
    assert.equal(await ghost(), "none");
    const plain = (await go("screenshot")).picture.length;
    assert.ok(Math.abs(size - plain) < 150, `the cursor is in the picture: ${size} against ${plain} bytes`);
    await set({ ghostCursor: true });
  });
  await check("tries to break a local page, and says how it broke", async () => {
    const started = Date.now();
    let report = await agent.call("page_break", {});
    const first = report;
    const problems = [...report.problems ?? []]; const dead = [...report.didNothing ?? []]; const unspoken = [...report.whenTheServerFails ?? []]; const asHtml = [...report.typedTextBecomesHtml ?? []]; const internals = [...report.givesAwayInternals ?? []];
    while (report.next) { report = await agent.call("page_break", { from: Number(/from: (\d+)/.exec(report.next)[1]) }); problems.push(...report.problems ?? []); dead.push(...report.didNothing ?? []); unspoken.push(...report.whenTheServerFails ?? []); asHtml.push(...report.typedTextBecomesHtml ?? []); internals.push(...report.givesAwayInternals ?? []); }
    console.log(`      ${report.of} attempts in ${Date.now() - started}ms`);
    const long = problems.find(({ problem }) => /name column too small/.test(problem));
    assert.ok(long?.steps.some((step) => /5000 letters/.test(step)), JSON.stringify(report).slice(0, 1500));
    assert.ok(problems.some(({ problem, steps }) => /reading 'status'/.test(problem) && steps.includes("Go offline")), JSON.stringify(problems).slice(0, 1500));
    assert.deepEqual(report.notPressed, ["Delete everything"]);
    assert.deepEqual(dead, ["Export"], JSON.stringify(report).slice(0, 900));
    assert.deepEqual(unspoken.map(({ when, then }) => `${when}: ${then}`), ['POST /api/draft fails: the page still said "Saved!", as if it had worked'], JSON.stringify(unspoken));
    assert.deepEqual(asHtml.map(({ field }) => field), ["Comment"], JSON.stringify(asHtml));
    assert.match(asHtml[0].steps.at(-1), /Click "Post comment"/);
    assert.match(internals.map(({ what }) => what).join("\n"), /shows the server's internal error to the user: "SQLITE_ERROR"/, JSON.stringify(internals));
    assert.ok(internals[0].steps.some((step) => /Fill "Quantity" with letters/.test(step)), JSON.stringify(internals));
    assert.match(first.verdict, /^Found: /);
    assert.ok(!problems.some(({ ordinaryUse }) => ordinaryUse), "ordinary use works on this page");
    const tab = (await tabs()).find(({ active }) => active).id;
    assert.equal(await run(tab, "return localStorage.wiped ?? null"), null);
    assert.equal(await run(tab, `return fetch("/other").then(() => "online", () => "offline")`), "online");
    await go("close_tab");
    await go("open_tab", { url: on("news.test", "/fragile"), screenshot: false });
    const refused = await agent.call("page_break", {});
    assert.equal(refused.errorCode, "LOCAL_ONLY"); assert.match(refused.message, /My sites/);
    // Once the user lists the site as their own, it is treated like localhost.
    await set({ ownSites: ["news.test"] });
    await go("navigate", { url: on("news.test", "/soft"), screenshot: false });
    const mine = await agent.call("page_break", {});
    assert.equal(mine.status, "ok", JSON.stringify(mine).slice(0, 500));
    assert.match(JSON.stringify(mine.whenTheServerFails ?? mine.next ?? ""), /api\/soft|server fails/);
    assert.equal((await agent.call("page_rewind", {})).status, "ok", "the user's own site is recorded like localhost");
    await set({ ownSites: [] });
    await go("close_tab");
  });
  await check("guards a page while the user works, and keeps what broke", async () => {
    const tab = (await go("open_tab", { url: `${origin}/`, screenshot: false })).tabId;
    const guard = await agent.call("page_watch", { errors: true });
    assert.equal(guard.status, "guarding", JSON.stringify(guard));
    await run(tab, `document.querySelector("#save").click()`);
    let caught = []; for (let i = 0; i < 24 && caught.length === 0; i += 1) { await sleep(500); caught = (await agent.call("page_watch", { action: "list" })).watches.find(({ watchId }) => watchId === guard.watchId).caught; }
    assert.match(caught.join("\n"), /POST \/api\/save.* answered 500/, JSON.stringify(caught));
    assert.ok(!caught.join().includes("startup: missing config"), "what was already broken is not news");
    assert.equal((await agent.call("page_watch", { action: "stop", watchId: guard.watchId })).stopped, 1);
    await go("close_tab", { tabId: tab });
  });
  await check("watches a tab in the background until something happens", async () => {
    const tab = (await go("open_tab", { url: on("news.test", "/console"), screenshot: false })).tabId;
    assert.equal((await agent.call("page_watch", { text: "Idle" })).status, "already");
    const begun = await agent.call("page_watch", { text: "Deploy complete", message: "Deployed" });
    assert.equal(begun.status, "watching", JSON.stringify(begun));
    await run(tab, `document.querySelector("#run").click()`);
    let state; for (let i = 0; i < 20 && state !== "happened"; i += 1) { await sleep(500); state = (await agent.call("page_watch", { action: "list" })).watches.find(({ watchId }) => watchId === begun.watchId).state; }
    assert.equal(state, "happened");
    await agent.call("page_watch", { text: "Never" });
    assert.equal((await agent.call("page_watch", { action: "stop" })).stopped, 1);
    await go("close_tab", { tabId: tab });
  });
  await check("steps sent together wait for each new page, on a site that reloads at every click", async () => {
    await go("open_tab", { url: `${origin}/mp-register`, screenshot: false });
    const done = await agent.call("page_steps", { steps: [
      { action: "fill", target: "Username", text: "asha" }, { action: "fill", target: "Password", text: "pw-first" }, { action: "left_click", target: "Register", within: "Password" },
      { action: "fill", target: "Username", text: "asha" }, { action: "fill", target: "Password", text: "pw-second" }, { action: "left_click", target: "Log In", within: "Password" },
      { action: "left_click", target: "New" }, { action: "fill", target: "Title", text: "Hello" }, { action: "left_click", target: "Save" }] });
    assert.equal(done.status, "ok", JSON.stringify({ ...done, picture: undefined }).slice(0, 500));
    assert.deepEqual(posted, ["/mp-register username=asha&password=pw-first", "/mp-login username=asha&password=pw-second", "/mp-new title=Hello"]);
    assert.match(done.now.errorPage, /answered 500.*Internal Server Error/, JSON.stringify(done.now));
  });
  await check("a fill says so when the text did not arrive, and names the dialog in the way", async () => {
    await go("open_tab", { url: `${origin}/late-dialog`, screenshot: false });
    const steps = await agent.call("page_steps", { steps: [{ action: "fill", target: "Email", text: "a@b.c" }, { action: "fill", target: "City", text: "Pune" }] });
    assert.equal(steps.errorCode, "TARGET_OCCLUDED", JSON.stringify({ ...steps, picture: undefined }).slice(0, 500));
    assert.equal(steps.failedStep, 2);
    assert.match(steps.message, /"City" cannot be used: a dialog is open over the page, "Welcome to the shop". It offers: Close welcome/);
    await go("screenshot");
    const typed = await agent.call("page_computer", { action: "fill", coordinate: [300, 20], text: "Pune" });
    assert.equal(typed.errorCode, "FILL_NOT_APPLIED", JSON.stringify({ ...typed, picture: undefined }).slice(0, 500));
    assert.match(typed.message, /Nothing was typed.*a dialog is open over the page, "Welcome to the shop"/);
    const tab = (await tabs()).find(({ active }) => active).id;
    assert.equal(await run(tab, "return document.querySelector('#city').value"), "");
    await go("left_click", { target: "Close welcome" });
    assert.equal((await agent.call("page_computer", { action: "fill", target: "City", text: "Pune", screenshot: false })).status, "ok");
    await go("close_tab");
  });
  await check("rewind and debug see a whole page that the server refused, and say where the reason is", async () => {
    const past = await agent.call("page_rewind", {});
    assert.match(past.problem, /Opened .*mp-new, and the server answered 500/, JSON.stringify(past).slice(0, 900));
    assert.ok(past.before.some((line) => /Sent the form: POST \/mp-new/.test(line)), JSON.stringify(past.before));
    assert.match(past.server, /godshand run/);
    const report = await agent.call("page_debug", {});
    assert.match(report.page.errorPage, /answered 500/);
    assert.match(report.server, /godshand run/);
    assert.ok(!JSON.stringify(past).includes("pw-second"));
    await go("navigate", { url: `${origin}/crashed`, screenshot: false }); await sleep(300);
    assert.equal((await agent.call("page_debug", {})).page.errorPage, 'The page shows "Something went wrong!"');
    await go("navigate", { url: `${origin}/article`, screenshot: false });
    assert.equal((await agent.call("page_debug", {})).page.errorPage, undefined, "an article about errors is not an error page");
    await go("close_tab");
  });
  await check("looks at how well a page protects its visitors, without trying anything out", async () => {
    await go("open_tab", { url: `${origin}/unsafe`, screenshot: false });
    await go("left_click", { target: "Load people" }); await sleep(400);
    const safety = await agent.call("page_safety", {});
    const { phone } = await agent.call("page_debug", { include: ["phone"] });
    const said = safety.findings.map(({ level, what }) => `${level}: ${what}`).join("\n");
    // Asked again without the sign-in: what still answers is open to anyone. What refuses is left alone.
    assert.match(said, /serious: GET \/api\/people answers without a sign-in, with fields such as "password_hash"/, said);
    assert.match(said, /minor: GET \/api\/products answers without a sign-in/);
    assert.ok(!/api\/me answers without/.test(said), "an address that asks for the sign-in was reported as open");
    assert.match(safety.verdict, /^[1-9]\d* serious, /);
    for (const expected of [/serious: .*Stripe secret key \(sk_liv…\)/, /serious: A form puts the password into the address/, /jQuery 1\.12\.4 is in use/, /cookie "session" can be read by scripts/, /api\/people hands the browser a field called "password_hash"/, /No Content-Security-Policy/, /says what it runs on \(Express 4\.16\.0\)/, /sign-in token is kept in localStorage \("auth"\)/]) assert.match(said, expected);
    assert.equal(safety.findings[0].level, "serious");
    assert.ok(!JSON.stringify(safety).includes(FAKE_KEY) && !JSON.stringify(safety).includes("x1y2z3"), "the report itself leaked what it found");
    assert.match(phone.problems.join("\n"), /no <meta name="viewport"> tag/);
    await go("navigate", { url: `${origin}/wide`, screenshot: false });
    const small = (await agent.call("page_debug", { include: ["phone"] })).phone.problems.join("\n");
    for (const expected of [/5\d\dpx wider than a phone screen.*pushed out by div#banner/s, /too small to tap.*"Close" 16×16/, /under 16px.*"Email"/, /under 11px.*Terms and conditions/]) assert.match(small, expected);
    const tab = (await tabs()).find(({ active }) => active).id;
    assert.ok(await run(tab, "return innerWidth") > 1_000, "the page was left at phone size");
    await go("close_tab");
  });
  await check("with two accounts, finds one user being handed another user's data", async () => {
    await go("open_tab", { url: on("news.test"), screenshot: false });
    assert.equal((await agent.call("page_safety", { otherAccount: true })).errorCode, "FIRST_ACCOUNT_MISSING");
    await go("navigate", { url: `${origin}/accounts?user=1`, screenshot: false });
    await go("left_click", { target: "Load mine" }); await sleep(400);
    const first = await agent.call("page_safety", {});
    assert.match(first.twoAccounts ?? "", /otherAccount: true/, JSON.stringify(first).slice(0, 600));
    assert.ok(!first.findings.some(({ what }) => /answers without a sign-in/.test(what)), "these all ask for the sign-in");
    assert.equal((await agent.call("page_safety", { otherAccount: true })).errorCode, "SAME_ACCOUNT");
    await go("navigate", { url: `${origin}/accounts?user=2`, screenshot: false });
    await go("left_click", { target: "Load mine" }); await sleep(400);
    const second = await agent.call("page_safety", { otherAccount: true });
    const said = second.findings.map(({ level, what }) => `${level}: ${what}`).join("\n");
    assert.match(said, /serious: GET \/api\/orders\/7 was given to the first account, and this second account gets it too \(fields: "id", "email", "total"\)/, said);
    assert.ok(!/api\/notes\/1|api\/profile/.test(said), `what is checked properly, or shared, was reported: ${said}`);
    assert.ok(!JSON.stringify(second).includes("asha@example.com") && !JSON.stringify(second).includes("user-2-secret"), "content or a sign-in left the page");
    await go("close_tab");
  });
  await check("says why a page is slow, and what shuts out keyboard and screen-reader users", async () => {
    await go("open_tab", { url: `${origin}/sluggish`, screenshot: false }); await sleep(1_200);
    const { speed, access } = await agent.call("page_debug", { include: ["speed", "access"] });
    const slow = speed.findings.join("\n");
    assert.match(slow, /1 script holds back the first paint until loaded: \/late\.js \(\d+ms\)/, slow);
    assert.match(slow, /The page jumps while it loads/);
    assert.ok(speed.timings.contentReadyMs >= 500 && speed.timings.requests >= 2, JSON.stringify(speed.timings));
    const shut = access.problems.join("\n");
    for (const expected of [/does not say which language/, /1 image has no alt text.*logo-missing\.png/, /1 control has no name.*button/, /1 thing that reacts to a click cannot be reached with the keyboard: div/, /no <h1>/, /skip a level \(an h2 is followed by an h4\)/, /Zooming is switched off/]) assert.match(shut, expected);
    await go("navigate", { url: `${origin}/article`, screenshot: false });
    const fine = await agent.call("page_debug", { include: ["speed"] });
    assert.deepEqual(fine.speed.findings, [], JSON.stringify(fine.speed));
    await go("close_tab");
  });
  await check("notices an answer that says 200 OK and that it failed, which the page ignores", async () => {
    await go("open_tab", { url: `${origin}/soft`, screenshot: false });
    await agent.call("page_debug", {});
    await go("left_click", { target: "Load" }); await go("left_click", { target: "Save profile" }); await sleep(500);
    const report = await agent.call("page_debug", {});
    const soft = report.issues.filter((issue) => /but its answer says it failed/.test(issue.message));
    assert.equal(soft.length, 1, JSON.stringify(report.issues).slice(0, 700));
    assert.match(soft[0].message, /POST .*api\/soft answered 200, but its answer says it failed: email already used/);
    assert.match((await agent.call("page_rewind", {})).problem ?? "", /POST \/api\/soft answered 200 .*says it failed: email already used/);
    await go("close_tab");
  });
  await check("names the line the developer wrote, not the line of the built file", async () => {
    await go("open_tab", { url: `${origin}/built`, screenshot: false });
    await go("left_click", { target: "Pay now" }); await sleep(400);
    const report = await agent.call("page_debug", {});
    const crash = report.issues.find((issue) => /reading 'toFixed'/.test(issue.message));
    assert.match(crash?.source ?? "", /^src\/pay\.ts:8:/, JSON.stringify(report.issues).slice(0, 700));
    const mapped = await agent.call("page_rewind", {});
    assert.match(mapped.source ?? "", /^src\/pay\.ts:8:/);
    assert.match(mapped.inShort, /^After Clicked "Pay now": .*reading 'toFixed'.*In the page's own code that is src\/pay\.ts:8/, mapped.inShort);
    await go("close_tab");
  });
  await check("shows what the user's own server printed when a request failed, and the line of code behind it", async () => {
    const free = await new Promise((resolve) => { const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); }); });
    await mkdir(join(work, "shopapp/node_modules/lib"), { recursive: true });
    await writeFile(join(work, "shopapp/node_modules/lib/index.js"), "module.exports = (run, order) => run(order);\n");
    await writeFile(join(work, "shopapp/server.cjs"), `const http = require("http");
const through = require("./node_modules/lib");
function save(order) {
  const secret = "sk-abcdefghijklmnopqrstuvwx";
  return order.total.toFixed(2);
}
http.createServer((request, response) => {
  if (request.url !== "/boom") { response.writeHead(200, { "content-type": "text/html" }); response.end("<title>Run</title><button onclick=\\"fetch('/boom')\\">Save</button>"); return; }
  try { through(save, undefined); } catch (error) { console.error(error.stack); response.writeHead(500); response.end("Internal Server Error"); }
}).listen(${free}, "127.0.0.1", () => console.log("\\u001b[32mlistening\\u001b[0m API_KEY=sk-abcdefghijklmnopqrstuvwx"));
`);
    const server = spawn(process.execPath, [join(work, "server/main.js"), "run", process.execPath, "server.cjs"], { cwd: join(work, "shopapp"), env: { PATH: process.env.PATH, HOME: work }, stdio: "ignore" });
    children.push(server);
    await sleep(1_500);
    await go("open_tab", { url: `http://localhost:${free}/`, screenshot: false });
    await go("left_click", { target: "Save" }); await sleep(700);
    const past = await agent.call("page_rewind", {});
    const text = JSON.stringify(past);
    assert.match(past.problem, /FAILED GET \/boom answered 500/, text.slice(0, 1200));
    assert.match((past.serverSaid ?? []).join("\n"), /TypeError: Cannot read properties of undefined \(reading 'total'\)\n\s+at save /, text.slice(0, 1200));
    assert.ok(!(past.serverSaid ?? []).join("\n").includes("node_modules"), "library frames bury the line that matters");
    assert.ok(past.timeline.some((line) => /SERVER TypeError: Cannot read/.test(line)), text.slice(0, 1200));
    assert.equal(past.cause?.at, "server.cjs:5", text.slice(0, 1500));
    assert.match(past.inShort, /^After Clicked "Save": GET \/boom answered 500.*The server's own output gives the reason: TypeError: Cannot read properties of undefined \(reading 'total'\), at server\.cjs:5$/, past.inShort);
    assert.ok(past.cause.code.includes("5>   return order.total.toFixed(2);"), JSON.stringify(past.cause));
    const report = await agent.call("page_debug", {});
    assert.equal(report.cause?.at, "server.cjs:5", JSON.stringify(report).slice(0, 900));
    assert.ok(!(text + JSON.stringify(report)).includes("sk-abcdefghijklmnop") && !text.includes("\u001b"), "leaked a key or colour codes");
    server.kill(); await sleep(600);
    await go("left_click", { target: "Save" }); await sleep(500);
    assert.equal((await agent.call("page_rewind", { seconds: 5 })).serverSaid, undefined, "kept the output of a server that has stopped");
    await go("close_tab");
  });
  await check("main switch: turning it off stops at once, and it stays as the user left it", async () => {
    const waiting = agent.call("page_computer", { action: "play", tabId: mail, notes: Array.from({ length: 20 }, (_, i) => ({ at: i * 400, key: "a" })) });
    await sleep(1_200);
    const started = Date.now();
    await set({ on: false });
    assert.equal((await waiting).status, "failed"); assert.ok(Date.now() - started < 1_500, "kept going");
    assert.match(await iconTitle(mail), /is off/);
    assert.equal((await agent.call("page_read")).errorCode, "GODS_HAND_OFF");
    await set({ on: true });
    assert.match((await agent.call("page_read", { tabId: mail })).url, /mail[.]test/);
    assert.equal(await inPopup("chrome.storage.local.get('on').then(({ on }) => on)"), true);
  });
} finally {
  for (const child of children) child.kill();
  site.close();
  docs?.close();
  await sleep(500);
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
const failed = results.filter((passed) => !passed).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed || results.length === 0 ? 1 : 0);
