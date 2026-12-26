"use strict";
const $ = s => document.querySelector(s), main = $("#main"), dlg = $("#dlg");
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const vnd = n => Number(n).toLocaleString("vi-VN") + "đ";
const time = s => new Date(s).toLocaleString("vi-VN", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const who = o => `${esc(o.user_name || o.name || "Khách")}${o.username ? ` <span class="mute">@${esc(o.username)}</span>` : ""}`;
const TABS = { overview: "Tổng quan", products: "Hàng hoá", orders: "Đơn hàng", money: "Tiền vào", users: "Khách", broadcast: "Gửi thông báo", settings: "Cài đặt" };
const OST = { done: ["ok", "Đã giao"], processing: ["warn", "Chờ giao"], refunded: ["bad", "Đã hoàn tiền"] };
const PST = { paid: ["ok", "Đã nhận"], pending: ["warn", "Đang chờ"], expired: ["", "Hết hạn"] };
const TST = { credited: ["ok", "Đã cộng ví"], linked: ["ok", "Khớp khoản duyệt tay"], unmatched: ["", "Không có mã"] };
const tag = ([c, t]) => `<span class="tag ${c}">${t}</span>`;
let tab = "overview", view = 0, orderFilter = "";

async function api(name, data) {
  const r = await fetch("/api/" + name, data ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) } : {});
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && name !== "login" && name !== "password") boot();
  if (!r.ok) throw new Error(j.error || "Không kết nối được bot");
  return j;
}
let tt; const toast = m => { const t = $("#toast"); t.textContent = m; t.classList.add("on"); clearTimeout(tt); tt = setTimeout(() => t.classList.remove("on"), 3500); };
const table = (heads, rows, empty) => rows.length ? `<div class="scroll"><table><thead><tr>${heads.map(h => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>` : `<p class="mute">${empty}</p>`;
// Hộp thoại chung: onOk ném lỗi thì hiện lỗi và giữ nguyên hộp thoại
function dialog(title, html, ok, onOk, red) {
  dlg.innerHTML = `<form><h2>${esc(title)}</h2>${html}<p class="err"></p><div class="row end"><button type="button" class="b" data-close>Đóng</button>${ok ? `<button class="b ${red ? "red" : "pri"}">${esc(ok)}</button>` : ""}</div></form>`;
  const f = dlg.querySelector("form");
  f.onsubmit = async e => { e.preventDefault(); const b = f.querySelector("button:not([type])"); if (!b) return; b.disabled = true; try { await onOk(Object.fromEntries(new FormData(f)), f); dlg.close(); await render(); } catch (x) { f.querySelector(".err").textContent = x.message; } b.disabled = false; };
  if (!dlg.open) dlg.showModal();
}
dlg.addEventListener("click", e => { if (e.target.closest("[data-close]")) dlg.close(); });

const pages = {
  async overview() {
    const d = await api("overview"), r = d.ready, s = d.status;
    const steps = [[r.bot, "Dán token bot (Cài đặt)"], [r.admin, "Điền ID Telegram của bạn để nhận báo đơn"], [r.bank, "Điền tài khoản ngân hàng nhận tiền"], [r.sepay, "Dán token SePay để bot tự nhận biết tiền vào"], [r.product, "Thêm sản phẩm và nhập kho"]];
    return `<div class="top"><h1>Tổng quan</h1><div class="row">${s.botError ? tag(["bad", "Bot lỗi: " + esc(s.botError)]) : s.bot ? tag(["ok", "Bot đang chạy: @" + esc(s.bot)]) : tag(["warn", "Bot chưa chạy"])}${s.sepayError ? tag(["bad", esc(s.sepayError)]) : s.sepayOk ? tag(["ok", "SePay đang theo dõi"]) : ""}${s.qrError ? tag(["bad", esc(s.qrError)]) : ""}</div></div>
    ${steps.every(x => x[0]) ? "" : `<div class="card"><h2>Việc cần làm để mở bán</h2><ol class="steps">${steps.map(([ok, t]) => `<li class="${ok ? "done" : ""}">${t}</li>`).join("")}</ol></div>`}
    <div class="stats"><div class="card"><span class="mute">Hôm nay</span><strong>${vnd(d.today.t)}</strong><span class="mute">${d.today.n} đơn</span></div><div class="card"><span class="mute">Tháng này</span><strong>${vnd(d.month.t)}</strong><span class="mute">${d.month.n} đơn</span></div><div class="card"><span class="mute">Đơn chờ giao tay</span><strong>${d.processing}</strong></div><div class="card"><span class="mute">Khách</span><strong>${d.users}</strong></div></div>
    ${d.low.length ? `<div class="card"><h2>Sắp hết hàng</h2>${table(["Sản phẩm", "Còn", ""], d.low.map(p => `<tr><td>${esc(p.name)}</td><td class="n">${p.stock}</td><td class="act"><button class="b sm" data-do="stock" data-id="${p.id}">Nhập kho</button></td></tr>`))}</div>` : ""}
    <div class="card"><h2>Đơn mới nhất</h2>${orderTable(d.recent)}</div>`;
  },
  async products() {
    const [l, c, s] = await Promise.all([api("products"), api("categories"), api("settings")]); cacheP = l; cacheC = c;
    return `<div class="top"><h1>Hàng hoá</h1>${iconTag(s.status)}<button class="b pri" data-do="product">Thêm sản phẩm</button></div><div class="card">${table(["ID", "Ảnh", "Sản phẩm", "Giá", "Kho", "Đã bán", ""], l.map(p => `<tr><td class="n">${p.id}</td><td>${thumb(p)}</td><td><b>${esc(p.name)}</b> ${p.active ? "" : tag(["", "Đang ẩn"])}<p class="mute">${esc(p.category || "Không có danh mục")}</p></td><td class="n">${vnd(p.price)}</td><td class="n">${p.delivery === "manual" ? tag(["", "Giao tay"]) : tag([p.stock ? "ok" : "bad", p.stock ? `Còn ${p.stock}` : "Hết hàng"])}</td><td class="n">${p.sold}</td><td class="act">${p.delivery === "auto" ? `<button class="b sm" data-do="stock" data-id="${p.id}">Kho</button> ` : ""}<button class="b sm" data-do="product" data-id="${p.id}">Sửa</button> <button class="b sm red" data-do="delProduct" data-id="${p.id}">Xoá</button></td></tr>`), "Chưa có sản phẩm nào. Bấm “Thêm sản phẩm” để bắt đầu.")}</div>
    <div class="card"><h2>Danh mục</h2><p class="mute">Hiện thành lưới 3 cột ở đầu menu. Món không có danh mục nằm thành hàng riêng bên dưới.</p>${table(["Logo", "Tên", "Số món", ""], c.map((x, i) => `<tr><td>${x.icon ? `<img class="thumb" src="/img/${x.icon}.png" alt="">` : '<span class="thumb none"></span>'}</td><td><b>${esc(x.name)}</b></td><td class="n">${x.n}</td><td class="act"><button class="b sm" data-do="category" data-id="${i}">Sửa logo</button></td></tr>`), "Chưa có danh mục. Điền ô Danh mục khi thêm sản phẩm là có.")}</div>`;
  },
  async orders(q = "") {
    const l = await api(`orders?${new URLSearchParams({ q, status: orderFilter })}`);
    return `<div class="top"><h1>Đơn hàng</h1><form class="row" data-search="orders"><select name="status" aria-label="Trạng thái">${[["", "Tất cả"], ["processing", "Chờ giao"], ["done", "Đã giao"], ["refunded", "Đã hoàn tiền"]].map(([v, t]) => `<option value="${v}" ${v === orderFilter ? "selected" : ""}>${t}</option>`).join("")}</select><input name="q" value="${esc(q)}" placeholder="Mã đơn, khách, sản phẩm" aria-label="Tìm đơn"><button class="b">Tìm</button></form></div><div class="card">${orderTable(l)}</div>`;
  },
  async money() {
    const d = await api("money");
    return `<div class="top"><h1>Tiền vào</h1><button class="b" data-do="refresh">Cập nhật</button></div><div class="card"><h2>Mã thanh toán khách đã tạo</h2>${table(["Mã", "Khách", "Số tiền", "Mua", "Trạng thái", ""], d.pending.map(p => `<tr><td class="mono">${p.code}</td><td>${who(p)}<p class="mute">${time(p.created_at)}</p></td><td class="n">${vnd(p.amount)}</td><td>${p.product_name ? `${esc(p.product_name)} ×${p.qty}` : "Nạp ví"}</td><td>${tag(PST[p.status])}</td><td class="act">${p.status === "paid" ? "" : `<button class="b sm" data-do="approve" data-id="${p.code}" data-t="${vnd(p.amount)}">Đã nhận tiền</button>`}</td></tr>`), "Chưa có khách nào tạo mã thanh toán.")}</div>
    <div class="card"><h2>Giao dịch ngân hàng (SePay)</h2><p class="mute">Khoản “Không có mã” là khách ghi sai nội dung hoặc tiền không liên quan shop. Nếu của khách, vào tab Khách để cộng tay.</p>${table(["Lúc", "Số tiền", "Nội dung", "Kết quả"], d.tx.map(t => `<tr><td class="n">${time(t.at)}</td><td class="n">${vnd(t.amount)}</td><td class="mono">${esc(t.content)}</td><td>${tag(TST[t.status])}</td></tr>`), "Chưa có giao dịch nào.")}</div>`;
  },
  async users(q = "") {
    const l = await api(`users?${new URLSearchParams({ q })}`);
    return `<div class="top"><h1>Khách</h1><form class="row" data-search="users"><input name="q" value="${esc(q)}" placeholder="Tên, @username, ID" aria-label="Tìm khách"><button class="b">Tìm</button></form></div><div class="card">${table(["Khách", "Số dư", "Đã mua", ""], l.map(u => `<tr><td><b>${who(u)}</b> ${u.blocked ? tag(["bad", "Đã chặn"]) : ""}<p class="mute">${u.id}</p></td><td class="n">${vnd(u.balance)}</td><td class="n">${u.n} đơn · ${vnd(u.spent)}</td><td class="act"><button class="b sm" data-do="adjust" data-id="${u.id}">Cộng / trừ ví</button> <button class="b sm red" data-do="block" data-id="${u.id}" data-v="${u.blocked ? "" : 1}">${u.blocked ? "Bỏ chặn" : "Chặn"}</button></td></tr>`), "Chưa có khách nào nhắn bot.")}</div>`;
  },
  async broadcast() {
    const c = await api("broadcast");
    return `<div class="top"><h1>Gửi thông báo</h1></div><div class="card"><form data-form="broadcast"><label>Nội dung<textarea name="text" rows="6" maxlength="3500" required></textarea><small>Gửi tới mọi khách đã từng bấm Start, trừ người bị chặn.</small></label><button class="b pri">Gửi cho tất cả khách</button></form></div>${c.total ? `<div class="card row"><span>${c.running ? "Đang gửi" : "Lần gửi gần nhất"}: ${c.sent}/${c.total} thành công, ${c.failed} lỗi</span><button class="b sm" data-do="refresh">Cập nhật</button></div>` : ""}`;
  },
  async settings() {
    const s = await api("settings"), f = (k, l, h = "", a = "") => `<label>${l}<input name="${k}" value="${esc(s[k])}" ${a}>${h ? `<small>${h}</small>` : ""}</label>`;
    const sec = (k, l, h) => `<label>${l}<input name="${k}" type="password" autocomplete="off" placeholder="${s.saved[k] ? "Đã lưu. Dán mã mới nếu muốn đổi" : "Chưa có"}"><small>${h}</small></label>`;
    return `<div class="top"><h1>Cài đặt</h1></div><form data-form="settings">
    <div class="card"><h2>Bot Telegram</h2>${sec("botToken", "Token bot", "Nhắn @BotFather trên Telegram, gõ /newbot, rồi dán token ở đây.")}${f("adminIds", "ID Telegram của chủ shop", "Nhắn /id cho bot của bạn để lấy. Nhiều người thì cách nhau bằng dấu phẩy.")}<p class="mute">Muốn báo đơn vào group riêng: thêm bot vào group, rồi gõ /thongbao trong group đó. Tắt bằng /tatthongbao.</p></div>
    <div class="card"><h2>Nhận tiền</h2><div class="two"><label>Ngân hàng<select name="bankCode"><option value="">Chọn ngân hàng</option>${s.banks.map(b => `<option value="${b.bin}" ${b.bin === s.bank ? "selected" : ""}>${esc(b.short)} (${esc(b.name.replace(/^Ngân hàng /, ""))})</option>`).join("")}</select></label>${f("bankAcc", "Số tài khoản")}</div>${f("bankHolder", "Tên chủ tài khoản")}${sec("sepayToken", "Token SePay", "Lấy tại my.sepay.vn, mục Cấu hình Công ty, API Access. Không có thì bạn tự bấm “Đã nhận tiền” cho từng khoản.")}<p class="mute">Ảnh QR được tạo bởi vietqr.app, nên số tài khoản và số tiền có trong link ảnh.</p></div>
    <div class="card"><h2>Shop</h2>${f("shopName", "Tên shop")}<label>Lời chào<textarea name="welcome">${esc(s.welcome)}</textarea></label><div class="two">${f("support", "Liên hệ hỗ trợ", "Ví dụ @tenban")}${f("channel", "Kênh thông báo")}</div>${f("lowStock", "Báo sắp hết khi còn", "", 'inputmode="numeric"')}</div>
    <button class="b pri">Lưu cài đặt</button></form>
    <div class="card gap"><h2>Đổi mật khẩu trang này</h2><form data-form="password"><div class="two"><label>Mật khẩu cũ<input name="old" type="password" autocomplete="current-password" required></label><label>Mật khẩu mới<input name="password" type="password" autocomplete="new-password" minlength="8" required></label></div><button class="b">Đổi mật khẩu</button></form></div>`;
  },
};
// Thu nhỏ ảnh ngay trên máy (tối đa 1000px, nền trắng) rồi mới gửi lên
async function shrink(file) {
  let im; try { im = await createImageBitmap(file); } catch { throw new Error("Không đọc được ảnh này, thử file JPG hoặc PNG"); }
  const k = Math.min(1, 1000 / Math.max(im.width, im.height)), c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(im.width * k)); c.height = Math.max(1, Math.round(im.height * k));
  const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85);
}
// Logo 100x100 trên nút Telegram: giữ nguyên tỉ lệ, nền trong suốt, bo góc
async function logo(file) {
  let im; try { im = await createImageBitmap(file); } catch { throw new Error("Không đọc được ảnh này, thử file JPG hoặc PNG"); }
  const k = 100 / Math.max(im.width, im.height), w = im.width * k, h = im.height * k, c = document.createElement("canvas"); c.width = c.height = 100;
  const x = c.getContext("2d"); x.imageSmoothingQuality = "high"; x.beginPath(); x.roundRect((100 - w) / 2, (100 - h) / 2, w, h, Math.min(w, h) * 0.2); x.clip(); x.drawImage(im, (100 - w) / 2, (100 - h) / 2, w, h);
  return c.toDataURL("image/png").split(",")[1];
}
const iconTag = s => s.iconError ? tag(["bad", "Logo trên nút: " + esc(s.iconError)]) : s.icons === "ok" ? tag(["ok", "Logo trên nút đang hiện"]) : s.icons === "off" ? tag(["warn", "Telegram không hiện logo: tài khoản tạo bot cần có Premium"]) : "";
const thumb = p => p.image ? `<img class="thumb" src="/img/${p.image}" alt="">` : `<span class="thumb none"></span>`;
document.addEventListener("change", async e => {
  if (e.target.name !== "photo") return; const f = e.target.form, file = e.target.files[0]; if (!file) return;
  try { f.querySelector(".thumb").outerHTML = `<img class="thumb" src="${await shrink(file)}" alt="">`; f.querySelector(".err").textContent = ""; if (f.removeImage) f.removeImage.checked = false; }
  catch (x) { e.target.value = ""; f.querySelector(".err").textContent = x.message; }
});
let cacheP = [], cacheC = [], cacheO = new Map();
function orderTable(l) {
  for (const o of l) cacheO.set(o.id, o);
  return table(["Đơn", "Khách", "Sản phẩm", "Tiền", "Trạng thái", ""], l.map(o => `<tr><td class="n">#${o.id}<p class="mute">${time(o.created_at)}</p></td><td>${who(o)}</td><td>${esc(o.product_name)} ×${o.qty}${o.contact ? `<p class="mute">${o.contact} acc nhận qua chủ shop</p>` : ""}${o.note ? `<p class="mute">Khách ghi: ${esc(o.note)}</p>` : ""}</td><td class="n">${vnd(o.total)}</td><td>${tag(OST[o.status])}</td><td class="act">${o.status === "processing" ? `<button class="b sm pri" data-do="deliver" data-id="${o.id}">Giao hàng</button> ` : ""}<button class="b sm" data-do="order" data-id="${o.id}">Xem</button></td></tr>`), "Chưa có đơn nào.");
}

const actions = {
  category(d) {
    const c = cacheC[d.id];
    dialog(`Danh mục ${c.name}`, `<div class="row pic">${c.icon ? `<img class="thumb" src="/img/${c.icon}.png" alt="">` : '<span class="thumb none"></span>'}<label>Logo<input type="file" name="photo" accept="image/*"><small>Nên dùng ảnh vuông</small></label>${c.icon ? '<label class="ck"><input type="checkbox" name="removeImage"> Bỏ logo</label>' : ""}</div><label>Thứ tự hiện<input name="sort" type="number" value="${c.sort}"><small>Số nhỏ đứng trước</small></label>`, "Lưu", async v => { await api("category", { name: c.name, sort: v.sort, removeImage: !!v.removeImage, icon: v.photo?.size ? await logo(v.photo) : undefined }); toast("Đã lưu danh mục"); });
  },
  refresh: () => render(),
  async product(d) {
    if (d.id && !cacheP.length) cacheP = await api("products");
    const p = cacheP.find(x => x.id == d.id) || { active: 1, delivery: "auto", sort: 0 };
    const cats = [...new Set(cacheP.map(x => x.category).filter(Boolean))];
    dialog(d.id ? "Sửa sản phẩm" : "Thêm sản phẩm", `<label>Tên sản phẩm<input name="name" value="${esc(p.name)}" maxlength="100" required></label><div class="row pic">${thumb(p)}<label>Ảnh sản phẩm<input type="file" name="photo" accept="image/*"><small>Dùng làm logo trên nút và ảnh lớn khi bấm vào món</small></label>${p.image ? '<label class="ck"><input type="checkbox" name="removeImage"> Bỏ ảnh</label>' : ""}</div><div class="two"><label>Danh mục<input name="category" value="${esc(p.category)}" list="cats" maxlength="50"><datalist id="cats">${cats.map(c => `<option value="${esc(c)}">`).join("")}</datalist></label><label>Giá (đ)<input name="price" type="number" min="1000" step="1" value="${esc(p.price)}" required></label></div><label>Mô tả, bảo hành<textarea name="description" maxlength="2000">${esc(p.description)}</textarea></label><label>Hướng dẫn sử dụng<textarea name="guide" rows="5" maxlength="3000">${esc(p.guide)}</textarea><small>Bot tự gửi thành tin riêng ngay sau khi giao hàng. Để trống thì không gửi.</small></label><div class="two"><label>Cách giao<select name="delivery"><option value="auto">Tự động lấy từ kho</option><option value="manual" ${p.delivery === "manual" ? "selected" : ""}>Bạn tự giao tay</option></select></label><label>Thứ tự hiện<input name="sort" type="number" value="${p.sort}"></label></div><label>Câu hỏi cho khách sau khi mua<input name="ask" value="${esc(p.ask)}" maxlength="300"><small>Chỉ dùng cho hàng giao tay, ví dụ: Gửi email cần nâng cấp</small></label><label class="ck"><input type="checkbox" name="active" ${p.active ? "checked" : ""}> Đang bán</label>`, "Lưu", async v => { const { photo, ...rest } = v, image = photo?.size ? (await shrink(photo)).split(",")[1] : undefined; await api("product", { ...rest, image, icon: image ? await logo(photo) : p.image && !p.icon && !v.removeImage ? await logo(await (await fetch("/img/" + p.image)).blob()) : undefined, removeImage: !!v.removeImage, id: d.id ? Number(d.id) : undefined, active: !!v.active }); toast("Đã lưu sản phẩm"); });
  },
  async stock(d) {
    const l = await api(`stock?product=${d.id}`);
    const isC = s => s.contact || /^liên hệ/i.test(s.content.normalize("NFC").trim()), real = l.filter(s => !isC(s)), nC = l.length - real.length, old = l.filter(s => isC(s) && !s.contact).length;
    dialog(`Kho: ${l.length} món chưa bán`, `<label>Nhập thêm hàng<textarea class="mono" name="text" rows="7" placeholder="email1|matkhau1&#10;email2|matkhau2"></textarea><small>Mỗi dòng một món. Món có nhiều dòng thì ngăn cách các món bằng một dòng ---. Món trùng sẽ tự bỏ qua.</small></label><label>Số suất liên hệ chủ shop<input name="contact" type="number" min="0" max="1000" step="1" value="${nC}" required><small>Khách mua thì nhận nút “Liên hệ chủ shop để nhận acc” thay vì acc. Acc có sẵn trong kho được bán trước.${old ? ` ${old} dòng “Liên hệ…” bạn nhập tay sẽ gộp vào số này khi bấm Lưu.` : ""}</small></label><label class="ck"><input type="checkbox" name="notify" checked> Báo cho tất cả khách là có hàng mới</label>${real.length ? `<b>Acc đang có</b><div class="list"><table>${real.map(s => `<tr><td class="mono">${esc(s.content)}</td><td class="act"><button type="button" class="b sm red" data-do="delStock" data-id="${s.id}">Xoá</button></td></tr>`).join("")}</table></div>` : ""}`, "Lưu kho", async v => {
      const notify = !!v.notify; let more = 0;
      const r = v.text.trim() ? await api("stock", { product: Number(d.id), text: v.text, notify }) : null;
      more += r?.added || 0;
      if (Number(v.contact) !== nC || old) more += (await api("stock/contact", { product: Number(d.id), n: Number(v.contact), notify })).added || 0;
      toast((r ? `Đã thêm ${r.added} món${r.skipped ? `, bỏ ${r.skipped} món trùng` : ""}` : "Đã lưu kho") + (notify && more ? ". Khoảng 1 phút nữa bot sẽ báo khách" : ""));
    });
  },
  async delStock(d, el) { if (el.dataset.sure) { await api("stock/delete", { id: Number(d.id) }); el.closest("tr").remove(); toast("Đã xoá khỏi kho"); render(); } else { el.dataset.sure = 1; el.textContent = "Xoá thật?"; } },
  delProduct: d => dialog("Xoá sản phẩm này?", "<p>Khách sẽ không thấy sản phẩm nữa. Đơn cũ vẫn giữ nguyên.</p>", "Xoá", () => api("product/delete", { id: Number(d.id) }), true),
  order(d) {
    const o = cacheO.get(Number(d.id));
    dialog(`Đơn #${o.id}`, `<p>${who(o)} · ${o.user_id}<br>${esc(o.product_name)} ×${o.qty} · ${vnd(o.total)}<br>${tag(OST[o.status])}</p>${o.note ? `<p><b>Khách ghi:</b> ${esc(o.note)}</p>` : ""}<b>Hàng đã giao</b><div class="list mono"><p>${esc(o.content || "Chưa giao")}</p></div>${o.status === "refunded" ? "" : `<button type="button" class="b red" data-do="refund" data-id="${o.id}">Hoàn tiền vào ví khách</button>`}`);
  },
  deliver(d) { const o = cacheO.get(Number(d.id)); dialog(`Giao đơn #${o.id}`, `<p>${esc(o.product_name)} ×${o.qty}</p>${o.note ? `<p><b>Khách ghi:</b> ${esc(o.note)}</p>` : `<p class="mute">${o.contact ? "Khách sẽ nhắn bạn để nhận acc. Dán acc vào đây để bot gửi, hoặc ghi “Đã giao qua chat” nếu bạn đã đưa trực tiếp." : "Khách chưa gửi thông tin."}</p>`}<label>Nội dung gửi khách<textarea name="content" rows="5" maxlength="3000" required></textarea></label>`, "Giao và báo khách", async v => { const r = await api("order/deliver", { id: o.id, content: v.content }); toast(r.sent ? "Đã giao cho khách" : "Đã lưu, nhưng không gửi được tin cho khách"); }); },
  refund(d) { const o = cacheO.get(Number(d.id)); dialog(`Hoàn ${vnd(o.total)} cho đơn #${o.id}?`, "<p>Tiền vào ví trong bot của khách. Hàng đã giao không quay lại kho.</p>", "Hoàn tiền", async () => { await api("order/refund", { id: o.id }); toast("Đã hoàn tiền vào ví khách"); }, true); },
  approve: d => dialog(`Đã nhận ${d.t}?`, `<p>Chỉ xác nhận khi tiền đã vào tài khoản. Bot sẽ cộng tiền và giao hàng cho mã <b>${esc(d.id)}</b> ngay.</p>`, "Đã nhận tiền", async () => { const r = await api("payment/approve", { code: d.id }); toast(r.error ? `Đã cộng ví. Chưa mua được: ${r.error}` : "Đã xử lý"); }),
  adjust: d => dialog("Cộng / trừ ví khách", `<label>Số tiền (đ)<input name="delta" type="number" step="1" required><small>Ghi số âm để trừ, ví dụ -20000</small></label><label>Lý do (khách sẽ thấy)<input name="reason" maxlength="200"></label>`, "Xác nhận", async v => { const r = await api("user/adjust", { id: Number(d.id), delta: Number(v.delta), reason: v.reason }); toast(`Số dư mới: ${vnd(r.balance)}`); }),
  async block(d) { await api("user/block", { id: Number(d.id), blocked: !!d.v }); render(); },
  async logout() { await api("logout", {}); boot(); },
};
const forms = {
  async settings(v) { await api("settings", v); toast("Đã lưu cài đặt"); setTimeout(render, 1500); },
  async password(v, f) { await api("password", v); f.reset(); toast("Đã đổi mật khẩu"); },
  async broadcast(v) { dialog("Gửi cho tất cả khách?", `<p class="mono">${esc(v.text)}</p>`, "Gửi", async () => { await api("broadcast", v); toast("Đang gửi"); }); },
};
async function render(q) {
  const n = ++view;
  $("#nav").innerHTML = `<b>Quản lý shop</b>${Object.entries(TABS).map(([k, t]) => `<button data-tab="${k}" class="${k === tab ? "on" : ""}">${t}</button>`).join("")}<button class="out" data-do="logout">Đăng xuất</button>`;
  try { const h = await pages[tab](q); if (n === view) main.innerHTML = h; } catch (e) { if (n === view) main.innerHTML = `<div class="card"><p class="err">${esc(e.message)}</p><button class="b" data-do="refresh">Thử lại</button></div>`; }
}
document.addEventListener("click", async e => {
  const t = e.target.closest("[data-tab]"); if (t) { tab = t.dataset.tab; return render(); }
  const a = e.target.closest("[data-do]"); if (a) try { await actions[a.dataset.do](a.dataset, a); } catch (x) { toast(x.message); }
});
document.addEventListener("submit", async e => {
  const f = e.target, k = f.dataset.form, s = f.dataset.search; if (!k && !s) return;
  e.preventDefault(); const v = Object.fromEntries(new FormData(f));
  if (s) { if (s === "orders") orderFilter = v.status; return render(v.q); }
  try { await forms[k](v, f); } catch (x) { toast(x.message); }
});
async function boot() {
  const g = $("#gate"); let s;
  try { s = await (await fetch("/api/session")).json(); } catch { g.hidden = false; g.textContent = "Không kết nối được bot. Kiểm tra cửa sổ chạy bot."; return; }
  $("#app").hidden = !s.auth; g.hidden = s.auth;
  if (s.auth) return render();
  g.innerHTML = `<form class="card"><h1>${s.setup ? "Tạo mật khẩu" : "Đăng nhập"}</h1><p class="mute">${s.setup ? "Lần đầu mở trang quản lý: đặt mật khẩu ít nhất 8 ký tự." : "Trang quản lý shop"}</p>${s.setup && s.needCode ? '<label>Mã cài đặt (xem ở cửa sổ chạy bot)<input name="code" required></label>' : ""}<label>Mật khẩu<input name="password" type="password" autocomplete="${s.setup ? "new-password" : "current-password"}" ${s.setup ? 'minlength="8"' : ""} required autofocus></label><p class="err"></p><button class="b pri">${s.setup ? "Tạo và vào" : "Đăng nhập"}</button></form>`;
  const f = g.querySelector("form");
  f.onsubmit = async e => { e.preventDefault(); try { await api(s.setup ? "setup" : "login", Object.fromEntries(new FormData(f))); boot(); } catch (x) { f.querySelector(".err").textContent = x.message; } };
}
boot();
