// Ngân hàng tạo được QR (nguồn: vietqr.app/banks.json)
"use strict";
const BANKS = [
  {"name":"Ngân hàng TMCP An Bình","code":"ABB","bin":"970425","short":"ABBANK"},
  {"name":"Ngân hàng TMCP Á Châu","code":"ACB","bin":"970416","short":"ACB"},
  {"name":"Ngân hàng Nông nghiệp và Phát triển Nông thôn Việt Nam","code":"VBA","bin":"970405","short":"Agribank"},
  {"name":"Ngân hàng TMCP Bắc Á","code":"BAB","bin":"970409","short":"BacABank"},
  {"name":"Ngân hàng TMCP Đầu tư và Phát triển Việt Nam","code":"BIDV","bin":"970418","short":"BIDV"},
  {"name":"Ngân hàng TMCP Xuất Nhập khẩu Việt Nam","code":"EIB","bin":"970431","short":"Eximbank"},
  {"name":"Ngân hàng TMCP Phát triển Thành phố Hồ Chí Minh","code":"HDB","bin":"970437","short":"HDBank"},
  {"name":"Ngân hàng TMCP Kiên Long","code":"KLB","bin":"970452","short":"KienLongBank"},
  {"name":"Ngân hàng TMCP Lộc Phát Việt Nam","code":"LPB","bin":"970449","short":"LienVietPostBank"},
  {"name":"Ngân hàng TMCP Quân đội","code":"MB","bin":"970422","short":"MBBank"},
  {"name":"Ngân hàng TMCP Hàng Hải Việt Nam","code":"MSB","bin":"970426","short":"MSB"},
  {"name":"Ngân hàng TMCP Phương Đông","code":"OCB","bin":"970448","short":"OCB"},
  {"name":"Ngân hàng TNHH MTV Public Việt Nam","code":"PBVN","bin":"970439","short":"PublicBank"},
  {"name":"Ngân hàng TMCP Sài Gòn Tài Lộc","code":"STB","bin":"970403","short":"Sacombank"},
  {"name":"Ngân hàng TMCP Đông Nam Á","code":"SEAB","bin":"970440","short":"SeABank"},
  {"name":"Ngân hàng TNHH MTV Shinhan Việt Nam","code":"SHBVN","bin":"970424","short":"ShinhanBank"},
  {"name":"Ngân hàng TMCP Kỹ thương Việt Nam","code":"TCB","bin":"970407","short":"Techcombank"},
  {"name":"Ngân hàng TMCP Tiên Phong","code":"TPB","bin":"970423","short":"TPBank"},
  {"name":"Ngân hàng TMCP Quốc tế Việt Nam","code":"VIB","bin":"970441","short":"VIB"},
  {"name":"Ngân hàng TMCP Bản Việt","code":"VCCB","bin":"970454","short":"VietCapitalBank"},
  {"name":"Ngân hàng TMCP Ngoại Thương Việt Nam","code":"VCB","bin":"970436","short":"Vietcombank"},
  {"name":"Ngân hàng TMCP Công thương Việt Nam","code":"ICB","bin":"970415","short":"VietinBank"},
  {"name":"Ngân hàng TMCP Việt Nam Thịnh Vượng","code":"VPB","bin":"970432","short":"VPBank"}
];
const flat = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase().replace(/[^a-z0-9]/g, "");
// Nhận cả cách gõ tay như "MB Bank", "mbbank", "970422"
const findBank = s => { const k = flat(s); return k ? BANKS.find(b => [b.code, b.bin, b.short, b.name].some(x => flat(x) === k)) || BANKS.find(b => flat(b.short) === k.replace(/bank$/, "") || flat(b.code) === k.replace(/bank$/, "")) : undefined; };
module.exports = { BANKS, findBank };
