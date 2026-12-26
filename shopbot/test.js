// Chạy: npm test. Dùng Telegram và SePay giả, không đụng dữ liệu thật
"use strict";
const { test, after } = require("node:test"), assert = require("node:assert"), http = require("node:http"), fs = require("node:fs"), os = require("node:os"), path = require("node:path"), { spawn } = require("node:child_process");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shopbot-")), sleep = ms => new Promise(r => setTimeout(r, ms));
const qr = []; let qrOk = true;
const stickers = []; let premium = true, gone = 0;
const sent = [], updates = [], bank = []; let uid = 1, mid = 100, child, cookie = "";
const mock = http.createServer(async (req, res) => {
  const ch = []; for await (const c of req) ch.push(c); const raw = Buffer.concat(ch).toString();
  const ok = r => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(r)); };
  if (req.url.startsWith("/userapi/")) { const since = Number(new URL(req.url, "http://x").searchParams.get("since_id") || 0); return ok({ transactions: bank.filter(t => Number(t.id) >= since).reverse() }); }
  if (req.url.startsWith("/img?")) { qr.push(new URL(req.url, "http://x").searchParams); res.setHeader("Content-Type", qrOk ? "image/png" : "text/html"); return res.end("Failed"); }
  const m = req.url.split("/").pop(); let b = {}; try { b = JSON.parse(raw); } catch { b = { raw }; for (const k of ["chat_id", "caption"]) b[k] = raw.match(new RegExp(`name="${k}"\\r\\n\\r\\n([\\s\\S]*?)\\r\\n--`))?.[1]; }
  if (m === "getMe") return ok({ ok: true, result: { id: 9, username: "test_bot" } });
  if (m === "getUpdates") { let l; for (let i = 0; i < 20 && !(l = updates.filter(u => u.update_id >= b.offset)).length; i++) await sleep(20); return ok({ ok: true, result: l }); }
  if (m === "getStickerSet") return ok({ ok: true, result: { stickers } });
  if (m === "createNewStickerSet" || m === "addStickerToSet") stickers.push({ custom_emoji_id: "emo" + (stickers.length + 1) });
  if (m === "sendMessage" && b.chat_id === gone) { res.statusCode = 400; return ok(gone === -300 ? { ok: false, description: "Bad Request: group chat was upgraded", parameters: { migrate_to_chat_id: -400 } } : { ok: false, description: "Forbidden: bot was kicked" }); }
  if (!premium && raw.includes("icon_custom_emoji_id")) { res.statusCode = 400; return ok({ ok: false, description: "Bad Request: not allowed" }); }
  sent.push({ m, ...b }); ok({ ok: true, result: { message_id: ++mid } });
});
const P = 5197, base = `http://127.0.0.1:${P}`;
const api = async (n, data, h = {}) => { const r = await fetch(`${base}/api/${n}`, { method: data ? "POST" : "GET", headers: { Cookie: cookie, ...(data ? { "Content-Type": "application/json", Origin: base } : {}), ...h }, body: data && JSON.stringify(data) }); const c = r.headers.get("set-cookie"); if (c) cookie = c.split(";")[0]; return { s: r.status, d: await r.json() }; };
const from = id => ({ id, first_name: "Khách<b>" + id }), chat = id => ({ id, type: "private" });
const say = (id, text) => updates.push({ update_id: uid++, message: { message_id: ++mid, from: from(id), chat: chat(id), text } });
const tap = (id, data, message_id = ++mid) => updates.push({ update_id: uid++, callback_query: { id: "c", from: from(id), data, message: { message_id, chat: chat(id) } } });
const until = async (f, what) => { for (let i = 0; i < 200; i++) { const r = await f(); if (r) return r; await sleep(25); } assert.fail("Chờ quá lâu: " + what); };
const got = (id, re) => until(() => sent.find(x => x.chat_id == id && re.test(x.text || x.caption || "")), re);
const user = async id => (await api("users?q=" + id)).d[0];
after(() => { child?.kill(); mock.close(); mock.closeAllConnections(); });

test("luồng bán hàng đầy đủ", async () => {
  await new Promise(r => mock.listen(5196, "127.0.0.1", r));
  child = spawn(process.execPath, ["server.js"], { cwd: __dirname, env: { ...process.env, PORT: P, HOST: "127.0.0.1", SHOP_DATA_DIR: dir, SHOP_TG_API: "http://127.0.0.1:5196", SHOP_SEPAY_API: "http://127.0.0.1:5196", SHOP_SEPAY_MS: "80", SHOP_RESTOCK_MS: "500", SHOP_QR_API: "http://127.0.0.1:5196" }, stdio: ["ignore", "ignore", "inherit"] });
  await until(() => fetch(base).then(r => r.ok, () => false), "server");
  // bảo mật trang quản lý
  assert.equal((await api("products")).s, 401);
  assert.equal((await api("setup", { password: "matkhau123" }, { Origin: "http://evil.test" })).s, 403);
  assert.equal((await api("setup", { password: "ngan" })).s, 400);
  assert.equal((await api("setup", { password: "matkhau123" })).s, 200);
  assert.equal((await api("setup", { password: "chiemquyen" })).s, 403);
  assert.equal((await api("settings", { botToken: "123:" + "a".repeat(30), sepayToken: "x", adminIds: "1", bankCode: "MB Bank", bankAcc: "0123", shopName: "Shop <A>", lowStock: "0" })).s, 200);
  assert.ok(!JSON.stringify((await api("settings")).d).includes("aaaa"), "không lộ token");
  const pid = (await api("product", { name: "ChatGPT", category: "AI", price: 50000, delivery: "auto", active: true, guide: "B1: mở <link>\nB2: đăng nhập" })).d.id;
  const man = (await api("product", { name: "Nâng cấp", category: "Khác", price: 30000, delivery: "manual", ask: "Gửi email", active: true })).d.id;
  assert.deepEqual((await api("stock", { product: pid, text: "a|1\nb|2\n\na|1\nc|<3>" })).d, { added: 3, skipped: 1 });

  say(2, "/start"); assert.match((await got(2, /Shop &lt;A&gt;/)).text, /Khách&lt;b&gt;2/);
  say(2, "🛍 Mua hàng"); assert.deepEqual((await got(2, /Chọn danh mục/)).reply_markup.inline_keyboard.map(r => r.map(b => b.text)), [["AI", "Khác"], ["🔄 Làm mới"]]);
  // mua bằng QR, SePay báo tiền, giao tự động đúng 1 lần
  tap(2, `b:${pid}:2`); let cap = await got(2, /Nội dung/); let code = cap.caption.match(/SB[A-Z2-9]{8}/)[0];
  assert.equal(cap.m, "sendPhoto"); assert.match(cap.caption, /<b>MBBank<\/b>/);
  assert.deepEqual(Object.fromEntries(qr[0]), { acc: "0123", bank: "970422", amount: "100000", des: code });
  assert.equal((await api("settings", { bankCode: "Không có" })).s, 400);
  qrOk = false; tap(7, "n:20000"); assert.equal((await got(7, /Nội dung/)).m, "sendMessage"); qrOk = true;
  bank.push({ id: "10", amount_in: "100000.00", transaction_content: `MBVCB.123.${code.slice(0, 5)} ${code.slice(5)}.CT tu 01` });
  assert.match((await got(2, /<pre>/)).text, /a\|1\nb\|2/);
  assert.match((await got(2, /Hướng dẫn sử dụng/)).text, /B1: mở &lt;link&gt;\nB2/);
  assert.ok(sent.findIndex(x => /<pre>/.test(x.text)) < sent.findIndex(x => /Hướng dẫn sử dụng/.test(x.text)), "hàng trước, hướng dẫn sau");
  assert.match((await got(2, /<pre>/)).text, /Ngày trả đơn: \d\d\/\d\d\/\d{4} \d\d:\d\d\n/);
  assert.deepEqual((await got(2, /làm gì tiếp theo/)).reply_markup.inline_keyboard[0].map(b => b.callback_data), ["p:" + pid, "ol"]);
  tap(2, "ol"); await got(2, /15 đơn gần nhất/); tap(2, "p:" + pid); await got(2, /Chọn số lượng/);
  assert.match((await got(1, /Đơn #1/)).text, /Ngày trả đơn: \d\d\/\d\d\/\d{4} \d\d:\d\d$/); await sleep(300);
  assert.equal((await user(2)).balance, 0); assert.equal((await api("orders")).d.length, 1);
  // tiền vào nhưng kho không đủ: tiền nằm trong ví
  tap(3, `b:${pid}:1`); code = (await got(3, /Nội dung/)).caption.match(/SB[A-Z2-9]{8}/)[0];
  const left = (await api("stock?product=" + pid)).d; assert.equal(left.length, 1); await api("stock/delete", { id: left[0].id });
  bank.push({ id: "11", amount_in: "50000", transaction_content: code }, { id: "12", amount_in: "7000", transaction_content: "tien an trua" });
  await got(3, /Chưa mua được/); assert.equal((await user(3)).balance, 50000);
  await until(async () => (await api("money")).d.tx.some(t => t.status === "unmatched"), "giao dịch không mã");
  // trả bằng ví, bấm đúp chỉ mua 1 lần
  await api("stock", { product: pid, text: "d|4\ne|5" }); await api("user/adjust", { id: 3, delta: 50000 });
  tap(3, `w:${pid}:1`, 77); tap(3, `w:${pid}:1`, 77); await got(3, /d\|4/); await sleep(200);
  assert.equal((await user(3)).balance, 50000); assert.equal((await user(3)).n, 1);
  // không đủ tiền thì không mua được; không trừ âm
  tap(2, `w:${pid}:1`); await until(() => sent.find(x => x.m === "answerCallbackQuery" && /không đủ/.test(x.text)), "báo thiếu tiền");
  assert.equal((await api("user/adjust", { id: 2, delta: -1 })).s, 400);
  // khách không xem được đơn người khác
  const before = sent.length; tap(3, "o:1"); await sleep(200); assert.ok(!sent.slice(before).some(x => /a\|1/.test(x.text || "")));
  // hàng giao tay
  tap(3, `w:${man}:1`); await got(3, /Gửi email/); say(3, "me@x.vn"); await got(1, /me@x\.vn/);
  const o = (await api("orders?status=processing")).d[0]; assert.equal(o.note, "me@x.vn");
  assert.equal((await api("order/deliver", { id: o.id, content: "Xong nhé" })).d.sent, true); assert.match((await got(3, /Xong nhé/)).text, /Ngày trả đơn: \d\d\//); assert.ok(sent.some(x => x.chat_id == 1 && /CẦN GIAO TAY[\s\S]*Ngày trả đơn: chờ giao$/.test(x.text || "")));
  assert.equal((await api("order/refund", { id: o.id })).s, 200); assert.equal((await api("order/refund", { id: o.id })).s, 400);
  assert.equal((await user(3)).balance, 50000);
  // duyệt tay rồi SePay báo sau: không cộng hai lần
  say(4, "💰 Nạp tiền"); tap(4, "nc"); say(4, "150k"); code = (await got(4, /150\.000/)).caption.match(/SB[A-Z2-9]{8}/)[0];
  await api("payment/approve", { code }); bank.push({ id: "13", amount_in: "150000", transaction_content: code });
  await until(async () => (await api("money")).d.tx.some(t => t.status === "linked"), "khớp duyệt tay");
  assert.equal((await user(4)).balance, 150000); assert.equal((await api("payment/approve", { code })).s, 400);
  // ảnh sản phẩm
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200, 1)]).toString("base64"), base0 = { id: pid, name: "ChatGPT", category: "AI", price: 50000, delivery: "auto", active: true };
  assert.equal((await api("product", { ...base0, image: Buffer.alloc(200, 60).toString("base64") })).s, 400);
  assert.equal((await api("product", { ...base0, description: "x".repeat(701), image: jpg })).s, 400);
  assert.equal((await api("product", { ...base0, image: jpg })).s, 200);
  const image = (await api("products")).d.find(p => p.id === pid).image; assert.match(image, /^[a-f0-9]{24}\.jpg$/);
  assert.equal((await fetch(base + "/img/" + image)).status, 404);
  assert.equal((await fetch(base + "/img/" + image, { headers: { Cookie: cookie } })).headers.get("content-type"), "image/jpeg");
  tap(4, "p:" + pid, 500); await until(() => sent.find(x => x.m === "sendPhoto" && /ChatGPT/.test(x.raw || "")), "ảnh sản phẩm");
  await until(() => sent.find(x => x.m === "deleteMessage" && x.message_id === 500), "dọn tin cũ");
  await api("product", { ...base0 }); assert.equal((await api("products")).d.find(p => p.id === pid).image, image, "sửa không mất ảnh");
  await api("product", { ...base0, removeImage: true }); assert.equal(fs.readdirSync(path.join(dir, "images")).length, 0);
  // logo trên nút: danh mục và món lẻ; không có Premium thì menu vẫn hiện
  const png = n => { const b = Buffer.alloc(120, n); b[0] = 0x89; b.write("PNG", 1); b.writeUInt32BE(100, 16); b.writeUInt32BE(100, 20); return b.toString("base64"); };
  assert.equal((await api("category", { name: "AI", icon: jpg })).s, 400);
  assert.equal((await api("category", { name: "AI", icon: png(1), sort: 5 })).s, 200);
  await api("product", { name: "Adobe", price: 115000, delivery: "manual", active: true, image: jpg, icon: png(2) });
  await until(async () => (await api("categories")).d.find(c => c.name === "AI").emoji && (await api("products")).d.find(p => p.name === "Adobe").emoji, "tạo logo");
  assert.deepEqual(sent.filter(x => /Sticker/.test(x.m)).map(x => x.m), ["createNewStickerSet", "addStickerToSet"]);
  say(5, "🛍 Mua hàng"); let kb = (await got(5, /Chọn danh mục/)).reply_markup.inline_keyboard;
  assert.deepEqual(kb[0].map(b => [b.text, b.icon_custom_emoji_id]), [["Khác", undefined], ["AI", "emo1"]]);
  assert.deepEqual([kb[1][0].text, kb[1][0].icon_custom_emoji_id], ["Adobe | 115k | 📦 ∞", "emo2"]);
  premium = false; say(6, "🛍 Mua hàng"); kb = (await got(6, /Chọn danh mục/)).reply_markup.inline_keyboard;
  assert.equal(kb[1][0].text, "Adobe | 115k | 📦 ∞"); assert.equal((await api("settings")).d.status.icons, "off");
  // thông báo vào group: chỉ chủ shop chọn được, có dự phòng khi group hỏng
  const group = (id, text, uid_, extra) => updates.push({ update_id: uid++, message: { message_id: ++mid, from: from(uid_), chat: { id, type: "supergroup" }, text, ...extra } });
  const topup = async u => { const n = sent.length; await api("user/adjust", { id: u, delta: 30000 }); tap(u, `w:${man}:1`); return until(() => sent.slice(n).find(x => /CẦN GIAO TAY/.test(x.text || "")), "báo đơn"); };
  group(-200, "/thongbao", 4); assert.equal((await topup(4)).chat_id, 1, "người lạ không chuyển được thông báo");
  assert.ok(!sent.some(x => x.chat_id === -200));
  group(-200, "/thongbao@bot_khac", 1); group(-200, "/thongbao@test_bot", 1, { is_topic_message: true, message_thread_id: 7 }); await got(-200, /Từ giờ/);
  let n0 = sent.length, msg = await topup(4); assert.deepEqual([msg.chat_id, msg.message_thread_id], [-200, 7]); assert.ok(!sent.slice(n0).some(x => x.chat_id === 1), "chat riêng không còn bị báo");
  gone = -200; msg = await topup(4); assert.equal(msg.chat_id, 1); assert.match(msg.text, /Không gửi được vào group/);
  gone = 0; group(-300, "/thongbao", 1); await got(-300, /Từ giờ/); gone = -300; assert.equal((await topup(4)).chat_id, -400); assert.equal((await topup(4)).chat_id, -400); gone = 0;
  group(-400, "/tatthongbao", 1); await got(-400, /Đã tắt/); assert.equal((await topup(4)).chat_id, 1);
  // suất liên hệ: gộp dòng nhập tay, bán acc thật trước, khách nhận nút liên hệ
  const cp = (await api("product", { name: "Capcut", price: 10000, delivery: "auto", active: true, guide: "HDSD" })).d.id;
  await api("stock", { product: cp, text: "Liên hệ để lấy acc!\nLiên hệ để lấy acc!.\ncap|1" });
  assert.equal((await api("stock/contact", { product: cp, n: -1 })).s, 400); assert.equal((await api("stock/contact", { product: cp, n: 6 })).s, 200);
  const st = (await api("stock?product=" + cp)).d; assert.deepEqual([st.length, st.filter(s => s.contact).length], [7, 6]);
  await api("settings", { support: "@chu_shop" }); await api("user/adjust", { id: 8, delta: 0 }); say(8, "/start"); await got(8, /Chào/); await api("user/adjust", { id: 8, delta: 100000 });
  tap(8, `w:${cp}:2`); const ct = await got(8, /Liên hệ chủ shop để nhận acc/), co = (await api("orders?q=Capcut")).d[0];
  assert.match(ct.text, /Còn 1 acc nữa/); assert.ok(ct.reply_markup.inline_keyboard[0][0].url.startsWith("https://t.me/chu_shop?text=")); assert.match(decodeURIComponent(ct.reply_markup.inline_keyboard[0][0].url), new RegExp(`đơn #${co.id}: Capcut × 1`));
  assert.deepEqual([co.status, co.content, co.contact, co.delivered_at], ["processing", "cap|1", 1, ""]);
  assert.match((await got(1, /KHÁCH LIÊN HỆ NHẬN ACC/)).text, /chờ giao$/); assert.ok(!sent.some(x => x.chat_id == 8 && /HDSD|làm gì tiếp theo/.test(x.text || "")), "chưa giao thì chưa gửi hướng dẫn");
  await api("order/deliver", { id: co.id, content: "cap|2" }); assert.match((await got(8, /cap\|1\ncap\|2/)).text, /Ngày trả đơn: \d/); await got(8, /HDSD/);
  for (const [support, want] of [["", "sp"], ["Zalo 0901234567", "sp"], ["mail a@gmail.com", "sp"], ["Tele: https://t.me/chu_shop", "url"], ["chu_shop", "url"]]) {
    await api("settings", { support }); const n = sent.length; tap(8, `w:${cp}:1`);
    const b = (await until(() => sent.slice(n).find(x => x.chat_id === 8 && /để nhận acc/.test(x.text || "")), "nút liên hệ")).reply_markup.inline_keyboard[0][0]; assert.equal(b.url ? "url" : b.callback_data, want, support);
  }
  tap(8, "sp"); await got(8, /Hỗ trợ/);
  // báo hàng về: gộp nhiều món một tin, bỏ tick thì không báo, khách bị chặn không nhận
  const isNew = x => /vừa có thêm hàng/.test(x.text || ""); await sleep(1100);
  let r0 = sent.length; await api("stock", { product: cp, text: "im|1" }); await api("stock/contact", { product: cp, n: 3 }); await api("stock/contact", { product: cp, n: 2, notify: true }); await api("stock", { product: cp, text: "im|1", notify: true });
  await sleep(1200); assert.ok(!sent.slice(r0).some(isNew), "không báo khi bỏ tick, giảm suất hoặc trùng hết");
  await api("user/block", { id: 7, blocked: true });
  await api("stock/contact", { product: cp, n: 5, notify: true }); await api("stock", { product: pid, text: "moi|1", notify: true });
  await until(() => sent.slice(r0).filter(x => isNew(x) && x.chat_id === 8).length, "báo hàng về"); await sleep(1300);
  const news = sent.slice(r0).filter(isNew), nw = news.find(x => x.chat_id === 8);
  assert.equal(new Set(news.map(x => x.chat_id)).size, news.length, "mỗi khách một tin"); assert.ok(!news.some(x => x.chat_id === 7)); assert.ok(news.length >= 5);
  assert.match(nw.text, /Capcut · <b>10\.000đ<\/b> · còn 6[\s\S]*ChatGPT/); assert.deepEqual(nw.reply_markup.inline_keyboard.map(r => r[0].callback_data), ["p:" + cp, "p:" + pid]);
  // lệnh chủ shop: chỉ chủ shop dùng được
  say(1, `/them ${pid}\nz|9`); await got(1, /Đã thêm 1 món/); say(4, `/them ${pid}\nhack`); await sleep(300);
  assert.ok(!(await api("stock?product=" + pid)).d.some(s => s.content === "hack"));
});
