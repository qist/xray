// Pure VLESS over XHTTP (stream-one) for Cloudflare Workers
// Based on cf/Vless_workers.js, WS code removed.
// @ts-ignore
import { connect } from 'cloudflare:sockets';

let userID = '00000000-0000-4000-8000-000000000000';
const xhttpPath = '/xhttp-path';
const proxyIPs = ['proxyip.cmliussss.net'];
const strictXHTTPPadding = false;

if (!isValidUUID(userID)) {
    throw new Error('uuid is not valid');
}

function randStr(n) {
    const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const a = new Uint8Array(n);
    crypto.getRandomValues(a);
    let s = '';
    for (const x of a) s += chars[x % chars.length];
    return s;
}

function xhttpHeaders() {
    const padLen = 100 + Math.floor(Math.random() * 901);
    const h = new Headers({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
        'X-Padding': randStr(padLen),
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST'
    });
    h.set('X-' + randStr(8), randStr(16));
    h.set('X-Request-Id', randStr(24));
    return h;
}

function xhttpNotFound() {
    return new Response('Not Found', { status: 404, headers: xhttpHeaders() });
}

class BodyReader {
    constructor(stream) {
        this.reader = stream.getReader();
        this.buf = new Uint8Array(0);
    }

    async exact(n) {
        while (this.buf.length < n) {
            const { value, done } = await this.reader.read();
            if (done) throw new Error('unexpected EOF in VLESS header');
            const merged = new Uint8Array(this.buf.length + value.length);
            merged.set(this.buf, 0);
            merged.set(value, this.buf.length);
            this.buf = merged;
        }
        const out = this.buf.slice(0, n);
        this.buf = this.buf.slice(n);
        return out;
    }

    async *rest() {
        if (this.buf.length) {
            yield this.buf;
            this.buf = new Uint8Array(0);
        }
        while (true) {
            const { value, done } = await this.reader.read();
            if (done) break;
            yield value;
        }
    }
}

async function readXHTTPVlessHeader(br) {
    const prefix = await br.exact(18);
    const optLen = prefix[17];
    const fixed = await br.exact(4 + optLen);
    const atype = fixed[3];

    let addrLenBytes = new Uint8Array(0);
    let addrLen;
    if (atype === 1) {
        addrLen = 4;
    } else if (atype === 2) {
        addrLenBytes = await br.exact(1);
        addrLen = addrLenBytes[0];
    } else if (atype === 3) {
        addrLen = 16;
    } else {
        throw new Error('unsupported address type ' + atype);
    }
    const addr = await br.exact(addrLen);

    const header = new Uint8Array(prefix.length + fixed.length + addrLenBytes.length + addr.length);
    let o = 0;
    header.set(prefix, o); o += prefix.length;
    header.set(fixed, o); o += fixed.length;
    header.set(addrLenBytes, o); o += addrLenBytes.length;
    header.set(addr, o);
    return header;
}

function parseProxy(value) {
    if (!value) return null;
    const v = `${value}`.trim();
    if (!v) return null;
    if (v.includes(']:')) {
        const i = v.lastIndexOf(':');
        return { host: v.slice(0, i), port: Number(v.slice(i + 1)) || 443 };
    }
    const m = v.match(/^(.*?)(?::(\d+))?$/);
    return { host: m[1], port: Number(m[2]) || 443 };
}

async function QistXHTTPHandler(request, env) {
    if (strictXHTTPPadding) {
        const ref = request.headers.get('Referer') || '';
        const m = ref.match(/[?&]x_padding=([^&]+)/);
        if (!m || m[1].length < 64 || m[1].length > 2048) {
            return xhttpNotFound();
        }
    }
    if (!request.body) {
        return new Response('Bad Request', { status: 400, headers: xhttpHeaders() });
    }

    const br = new BodyReader(request.body);
    try {
        const header = await readXHTTPVlessHeader(br);
        const parsed = await processQistHeader(header.buffer, userID);
        if (parsed.hasError) throw new Error(parsed.message);
        if (parsed.isUDP) throw new Error('UDP is not supported in XHTTP Worker');
        if (parsed.portRemote === 25) throw new Error('port 25 is blocked by Workers');
        const rawProxy = (env && env.proxyip) || proxyIPs[Math.floor(Math.random() * proxyIPs.length)];
        const proxyAddr = parseProxy(rawProxy);
        return await handleXHTTPOutBound(parsed.addressRemote, parsed.portRemote, br, parsed.vsVersion, proxyAddr);
    } catch (e) {
        return new Response('Bad Request', { status: 400, headers: xhttpHeaders() });
    }
}

let cfRangesPromise;
async function getCfRanges() {
    if (!cfRangesPromise) {
        cfRangesPromise = fetch('https://api.cloudflare.com/client/v4/ips')
            .then(r => r.json())
            .then(j => (j && j.result) || {})
            .catch(() => ({}));
    }
    return cfRangesPromise;
}

function ipToLong(ip) {
    const p = `${ip}`.split('.').map(Number);
    if (p.length !== 4 || p.some(x => !Number.isInteger(x) || x < 0 || x > 255)) return null;
    return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

function inCidr(ip, cidr) {
    const value = ipToLong(ip);
    if (value === null || !cidr || !cidr.includes('/')) return false;
    const [base, bitsStr] = cidr.split('/');
    const baseValue = ipToLong(base);
    const bits = Number(bitsStr);
    if (baseValue === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    if (bits === 0) return true;
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return ((value & mask) >>> 0) === ((baseValue & mask) >>> 0);
}

async function isCloudflareIP(ip) {
    const ranges = await getCfRanges();
    const list = Array.isArray(ranges.ipv4_cidrs) ? ranges.ipv4_cidrs : [];
    return list.some(c => inCidr(ip, c));
}

async function handleXHTTPOutBound(addressRemote, portRemote, br, vsVersion, proxyAddr) {
    let dialHost;
    let dialPort = portRemote;
    let viaProxy = false;

    const directIP = await resolveToIP(addressRemote);
    if (!directIP) {
        throw new Error(`no ip for ${addressRemote}`);
    }

    // 非 CF 目标直接由 Worker 出口发出；CF 前置目标才走 proxyip
    if (proxyAddr && await isCloudflareIP(directIP)) {
        dialHost = proxyAddr.host;
        dialPort = proxyAddr.port;
        viaProxy = true;
    } else {
        dialHost = directIP;
    }

    let tcpSocket;
    try {
        tcpSocket = connect({ hostname: dialHost, port: dialPort }, { allowHalfOpen: true });
        await tcpSocket.opened;
    } catch (e) {
        if (viaProxy || !proxyAddr) throw e;
        dialHost = await resolveToIP(proxyAddr.host);
        dialPort = proxyAddr.port;
        tcpSocket = connect({ hostname: dialHost, port: dialPort }, { allowHalfOpen: true });
        await tcpSocket.opened;
    }

    const { readable, writable } = new TransformStream();
    const downWriter = writable.getWriter();
    const vsResponseHeader = new Uint8Array([vsVersion[0], 0]);

    (async () => {
        try {
            await downWriter.write(vsResponseHeader);
        } catch (_) {}
        try {
            const reader = tcpSocket.readable.getReader();
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                await downWriter.write(value);
            }
        } catch (_) {
        } finally {
            try { await downWriter.close(); } catch (_) {}
            try { await tcpSocket.close(); } catch (_) {}
        }
    })();

    (async () => {
        const upWriter = tcpSocket.writable.getWriter();
        try {
            for await (const chunk of br.rest()) {
                await upWriter.write(chunk);
            }
            await upWriter.close();
        } catch (e) {
            try { await upWriter.abort(e); } catch (_) {}
            try { await tcpSocket.close(); } catch (_) {}
        }
    })();

    return new Response(readable, { headers: xhttpHeaders() });
}

function isIPv4Address(host) {
    return /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/.test(host);
}

function isIPv6Address(host) {
    return /^[0-9a-fA-F:]+$/.test(host) && host.includes(':');
}

function normalizeHost(host) {
    const trimmed = `${host || ''}`.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}

async function resolveToIP(host) {
    const normalized = normalizeHost(host);
    if (!normalized) return '';
    if (isIPv4Address(normalized)) return normalized;
    if (isIPv6Address(normalized)) return normalized;

    const aResp = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(normalized)}&type=A`, {
        headers: { accept: 'application/dns-json' },
    });
    if (aResp.ok) {
        const data = await aResp.json();
        const answers = Array.isArray(data.Answer) ? data.Answer : [];
        const ipV4 = answers
            .filter((a) => a && a.type === 1 && typeof a.data === 'string')
            .map((a) => a.data)
            .find((a) => isIPv4Address(a));
        if (ipV4) return ipV4;
    }

    const aaaaResp = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(normalized)}&type=AAAA`, {
        headers: { accept: 'application/dns-json' },
    });
    if (!aaaaResp.ok) return '';
    const aaaaData = await aaaaResp.json();
    const aaaaAnswers = Array.isArray(aaaaData.Answer) ? aaaaData.Answer : [];
    const ipV6 = aaaaAnswers
        .filter((a) => a && a.type === 28 && typeof a.data === 'string')
        .map((a) => a.data)
        .find((a) => isIPv6Address(a));
    return ipV6 || '';
}

async function processQistHeader(vsBuffer, userID) {
    if (vsBuffer.byteLength < 24) {
        return { hasError: true, message: 'invalid data' };
    }
    const version = new Uint8Array(vsBuffer.slice(0, 1));
    const slicedBuffer = new Uint8Array(vsBuffer.slice(1, 17));
    const slicedBufferString = stringify(slicedBuffer);
    const uuids = userID.includes(',') ? userID.split(',') : [userID];
    let isValidUser = uuids.some(u => slicedBufferString === u.trim());
    if (!isValidUser) {
        return { hasError: true, message: 'invalid user' };
    }

    const optLength = new Uint8Array(vsBuffer.slice(17, 18))[0];
    const command = new Uint8Array(vsBuffer.slice(18 + optLength, 18 + optLength + 1))[0];
    let isUDP = false;
    if (command === 1) {
    } else if (command === 2) {
        isUDP = true;
    } else {
        return { hasError: true, message: `command ${command} is not supported` };
    }

    const portIndex = 18 + optLength + 1;
    const portBuffer = vsBuffer.slice(portIndex, portIndex + 2);
    const portRemote = new DataView(portBuffer).getUint16(0);

    let addressIndex = portIndex + 2;
    const addressBuffer = new Uint8Array(vsBuffer.slice(addressIndex, addressIndex + 1));
    const addressType = addressBuffer[0];
    let addressLength = 0;
    let addressValueIndex = addressIndex + 1;
    let addressValue = '';
    switch (addressType) {
        case 1:
            addressLength = 4;
            addressValue = new Uint8Array(vsBuffer.slice(addressValueIndex, addressValueIndex + addressLength)).join('.');
            break;
        case 2:
            addressLength = new Uint8Array(vsBuffer.slice(addressValueIndex, addressValueIndex + 1))[0];
            addressValueIndex += 1;
            addressValue = new TextDecoder().decode(vsBuffer.slice(addressValueIndex, addressValueIndex + addressLength));
            break;
        case 3:
            addressLength = 16;
            const dataView = new DataView(vsBuffer.slice(addressValueIndex, addressValueIndex + addressLength));
            const ipv6 = [];
            for (let i = 0; i < 8; i++) ipv6.push(dataView.getUint16(i * 2).toString(16));
            addressValue = ipv6.join(':');
            break;
        default:
            return { hasError: true, message: `invalid addressType is ${addressType}` };
    }
    if (!addressValue) {
        return { hasError: true, message: `addressValue is empty, addressType is ${addressType}` };
    }

    return {
        hasError: false,
        addressRemote: addressValue,
        addressType,
        portRemote,
        rawDataIndex: addressValueIndex + addressLength,
        vsVersion: version,
        isUDP,
    };
}

function isValidUUID(uuid) {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[4][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    return uuidRegex.test(uuid);
}

const byteToHex = [];
for (let i = 0; i < 256; ++i) {
    byteToHex.push((i + 256).toString(16).slice(1));
}
function unsafeStringify(arr, offset = 0) {
    return (byteToHex[arr[offset + 0]] + byteToHex[arr[offset + 1]] + byteToHex[arr[offset + 2]] + byteToHex[arr[offset + 3]] + "-" +
        byteToHex[arr[offset + 4]] + byteToHex[arr[offset + 5]] + "-" +
        byteToHex[arr[offset + 6]] + byteToHex[arr[offset + 7]] + "-" +
        byteToHex[arr[offset + 8]] + byteToHex[arr[offset + 9]] + "-" +
        byteToHex[arr[offset + 10]] + byteToHex[arr[offset + 11]] + byteToHex[arr[offset + 12]] +
        byteToHex[arr[offset + 13]] + byteToHex[arr[offset + 14]] + byteToHex[arr[offset + 15]]).toLowerCase();
}
function stringify(arr, offset = 0) {
    const uuid = unsafeStringify(arr, offset);
    if (!isValidUUID(uuid)) throw TypeError('Stringified UUID is invalid');
    return uuid;
}

function getXhttpConfig(userID, hostName) {
    const name = `${hostName}-xhttp`;
    const share = `vless://${userID}@${hostName}:443?encryption=none&security=tls&sni=${hostName}&type=xhttp&host=${hostName}&path=${encodeURIComponent(xhttpPath)}&alpn=h3&mode=stream-one#${name}`;
    const xrayJson = `{
  "outbounds": [{
    "tag": "${name}",
    "protocol": "vless",
    "settings": {"vnext": [{
      "address": "${hostName}",
      "port": 443,
      "users": [{"id": "${userID}", "encryption": "none", "flow": ""}]
    }]},
    "streamSettings": {
      "network": "xhttp",
      "security": "tls",
      "tlsSettings": {"serverName": "${hostName}", "alpn": ["h3"]},
      "xhttpSettings": {"host": "${hostName}", "path": "${xhttpPath}", "mode": "stream-one"}
    }
  }]
}`;
    const mihomoYaml = `proxies:
  - name: "${name}"
    type: vless
    server: ${hostName}
    port: 443
    uuid: ${userID}
    encryption: ""
    udp: false
    tls: true
    servername: ${hostName}
    alpn:
      - h3
    network: xhttp
    xhttp-opts:
      host: ${hostName}
      path: ${xhttpPath}
      mode: stream-one
`;
    return `==========================纯 XHTTP 节点==============================
节点名称：${name}
地址：${hostName}
端口：443
UUID：${userID}
传输：xhttp
路径：${xhttpPath}
模式：stream-one
TLS：开启，ALPN h3（用 H2 时改 alpn 为 h2）
UDP：不支持

分享链接：
${share}

Xray 客户端配置：
${xrayJson}

Mihomo / Clash.Meta YAML：
${mihomoYaml}
=============================================================`;
}

export default {
    async fetch(request, env, ctx) {
        try {
            const url = new URL(request.url);
            const host = request.headers.get('Host') || url.host;

            if (url.pathname === '/cf') {
                return new Response(JSON.stringify(request.cf, null, 4), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json;charset=utf-8' },
                });
            }

            if (url.pathname === `/${userID}`) {
                return new Response(getXhttpConfig(userID, host), {
                    status: 200,
                    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                });
            }

            if (request.method === 'POST' && (url.pathname === xhttpPath || url.pathname === xhttpPath + '/')) {
                return await QistXHTTPHandler(request, env);
            }

            url.hostname = 'maimai.sega.jp';
            url.protocol = 'https:';
            const proxied = new Request(url, request);
            return await fetch(proxied);
        } catch (err) {
            /** @type {Error} */ const e = err;
            return new Response(e.toString(), { status: 500, headers: xhttpHeaders() });
        }
    },
};
