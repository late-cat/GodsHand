const $ = (id) => document.getElementById(id);
async function loadProducts() {
  const ids = await (await fetch("/api/products")).json();
  for (const id of ids) {                                   // one request per product, one after another
    const product = await (await fetch("/api/product/" + id)).json();
    $("list").insertAdjacentHTML("beforeend", `<li>${product.name}</li>`);
  }
}
async function loadTotal() {
  const cart = await (await fetch("/api/cart")).json();     // the server renamed "amount" to "price"
  $("total").textContent = "₹" + cart.items.reduce((sum, item) => sum + item.amount, 0);
}
async function search(text) {
  const answer = await (await fetch("/api/search?q=" + text)).json();
  $("result").textContent = answer.text;                    // an older, slower answer can arrive last
}
$("search").addEventListener("input", (event) => search(event.target.value));
function bindSave() { $("save").addEventListener("click", () => fetch("/api/order", { method: "POST", body: "{}" })); }
bindSave(); setTimeout(bindSave, 300);                      // bound twice, so every order is sent twice
$("pay").addEventListener("click", async () => {
  const reply = await fetch("/api/pay", { method: "POST" });
  const body = await reply.json();
  $("toast").textContent = "Payment failed: " + body.error; // shown outside the screen
  $("status").textContent = body.receipt.id;
});
$("coupon").addEventListener("click", () => { try { applyCoupon(undefined); } catch { } });
function applyCoupon(coupon) { return coupon.code.trim(); } // the error is swallowed
$("newsletter").addEventListener("click", () => { $("status").textContent = "Subscribed"; });
function report() { Promise.reject(new Error("analytics: missing site id")); }
report(); loadProducts(); loadTotal();
fetch(`http://other.test:${location.port}/rates`).catch(() => { });      // another origin that does not allow this page
setTimeout(() => { const end = performance.now() + 900; while (performance.now() < end); }, 1200);
localStorage.setItem("session", JSON.stringify({ user: "asha", expires: "2024-01-01" }));
const leak = []; setInterval(() => { for (let i = 0; i < 200; i++) { const n = document.createElement("div"); n.onclick = () => leak.length; leak.push(n); } }, 100);
