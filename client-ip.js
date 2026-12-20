/* ───────────────────────────────────────────────────────────────
   reWork — em quais proxies confiar pra saber o IP de quem chama

   Cada proxy acrescenta no FIM do X-Forwarded-For o IP de quem falou com ele;
   o começo vem de quem chama e pode ser inventado. O Express lê de trás pra
   frente e para no primeiro salto em que não confia: esse é o IP da pessoa.

   Padrão: confia em quem conecta direto no app (o proxy do servidor), em
   redes internas e nas faixas do Cloudflare (https://www.cloudflare.com/ips).
   TRUST_PROXY=<n> fixa a quantidade de proxies, se o caminho for outro.
   ─────────────────────────────────────────────────────────────── */
const net = require('net');

const ours = new net.BlockList();
for (const r of [
  // Internas
  '127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16',
  // Cloudflare
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'
]) { const [ip, bits] = r.split('/'); ours.addSubnet(ip, Number(bits), 'ipv4'); }
for (const r of [
  '::1/128', 'fc00::/7',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'
]) { const [ip, bits] = r.split('/'); ours.addSubnet(ip, Number(bits), 'ipv6'); }

function isOurs(addr) {
  const ip = String(addr || '').replace(/^::ffff:(?=\d+\.)/i, '');
  const v = net.isIP(ip);
  return v ? ours.check(ip, v === 4 ? 'ipv4' : 'ipv6') : false;
}
function trustProxy(env) {
  if (/^\d+$/.test(String(env || '').trim())) return Number(env);
  return (addr, hop) => hop === 0 || isOurs(addr);
}
module.exports = { trustProxy, isOurs };
