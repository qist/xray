// Pure tunnel transport (stream-one) for Cloudflare Workers
// WS code removed.
// @ts-ignore
import { connect } from 'cloudflare:sockets';

let userID = '712dfd0a-d3f4-4ce5-8967-08e385695b86';
let transportPath = '/assets-6iy4xoaw0dgp';
const proxyIPs = [
    'proxyip.cmliussss.net',
    'ProxyIP.US.CMLiussss.net',
    'ProxyIP.JP.CMLiussss.net',
    'ProxyIP.SG.CMLiussss.net',
    'proxyip.us.fxxk.dedyn.io',
];
const dohURL = 'https://cloudflare-dns.com/dns-query';
const padRange = '0';
const bufferSize = 0;
const maxHeaderSize = 4 * 1024;

function getUserId(env) {
    return (env && (env.k7q || env.UUID || env.uuid || env.userID)) || userID;
}

function getTransportPath(env) {
    const p = (env && (env.p3m || env.xhttp_path || env.XHTTP_PATH || env.path)) || transportPath;
    const s = `${p}`.trim();
    if (!s) return transportPath;
    return s.startsWith('/') ? s : `/${s}`;
}

function getProxyList(env) {
    const envProxyList = parseProxyList(env && (env.r9x || env.proxyip || env.PROXYIP || env.proxyIP));
    return envProxyList.length ? envProxyList : parseProxyList(proxyIPs);
}

function getPadRange(env) {
    const raw = (env && (env.d2v || env.xpadding_range || env.XPADDING_RANGE)) || padRange;
    const s = `${raw}`.trim();
    if (!s || s === '0') return null;
    if (s.includes('-')) {
        const parts = s.split('-').map(n => parseInt(n, 10));
        if (parts.length === 2 && Number.isInteger(parts[0]) && Number.isInteger(parts[1])) {
            const min = Math.max(0, Math.min(parts[0], parts[1]));
            const max = Math.max(0, Math.max(parts[0], parts[1]));
            return max > 0 ? [min, max] : null;
        }
        return null;
    }
    const fixed = parseInt(s, 10);
    return Number.isInteger(fixed) && fixed > 0 ? [fixed, fixed] : null;
}

function getBufferSize(env) {
    const raw = env && (env.b6w || env.buffer_size || env.BUFFER_SIZE);
    if (raw === undefined || raw === null || raw === '') return bufferSize;
    if (`${raw}`.trim() === '0') return 0;
    const kb = parseInt(raw, 10);
    if (!Number.isInteger(kb) || kb < 0) return bufferSize;
    return Math.min(kb * 1024, 256 * 1024);
}

function getProxyHost(env) {
    const raw = (env && (env.h4n || env.proxy || env.PROXY || env.disguise_host)) || 'maimai.sega.jp';
    const list = `${raw}`.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
    if (!list.length) return 'maimai.sega.jp';
    return list[Math.floor(Math.random() * list.length)];
}

function transportHeaders(env) {
    const h = new Headers({
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store',
    });
    const range = getPadRange(env);
    if (range) {
        const padLen = range[0] + Math.floor(Math.random() * (range[1] - range[0] + 1));
        if (padLen > 0) {
            const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
            const a = new Uint8Array(padLen);
            crypto.getRandomValues(a);
            let s = '';
            for (const x of a) s += chars[x % chars.length];
            h.set('X-Padding', s);
        }
    }
    return h;
}

function transportNotFound() {
    return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
}

class BodyReader {
    constructor(stream) {
        this.reader = stream.getReader();
        this.buf = new Uint8Array(0);
    }

    async exact(n) {
        while (this.buf.length < n) {
            const { value, done } = await this.reader.read();
            if (done) throw new Error('unexpected EOF in tunnel header');
            const merged = new Uint8Array(this.buf.length + value.length);
            merged.set(this.buf, 0);
            merged.set(value, this.buf.length);
            this.buf = merged;
        }
        const out = this.buf.slice(0, n);
        this.buf = this.buf.slice(n);
        return out;
    }

    async *rest(bufferSize = 0) {
        if (this.buf.length) {
            yield this.buf;
            this.buf = new Uint8Array(0);
        }
        if (!bufferSize || bufferSize <= 0) {
            while (true) {
                const { value, done } = await this.reader.read();
                if (done) break;
                yield value;
            }
            return;
        }
        let pending = new Uint8Array(0);
        while (true) {
            const { value, done } = await this.reader.read();
            if (done) break;
            if (!value || !value.length) continue;
            if (pending.length === 0 && value.length >= bufferSize) {
                yield value;
                continue;
            }
            const merged = new Uint8Array(pending.length + value.length);
            merged.set(pending, 0);
            merged.set(value, pending.length);
            pending = merged;
            while (pending.length >= bufferSize) {
                yield pending.slice(0, bufferSize);
                pending = pending.slice(bufferSize);
            }
        }
        if (pending.length) yield pending;
    }
}

async function readHeader(br) {
    const prefix = await br.exact(18);
    const optLen = prefix[17];
    if (18 + optLen + 4 + 1 + 255 > maxHeaderSize) {
        throw new Error('tunnel header too large');
    }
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

function parseProxyEntry(entry) {
    const raw = `${entry || ''}`.trim();
    if (!raw) return null;
    if (raw.startsWith('[')) {
        const m = raw.match(/^\[([^\]]+)\](?::(\d+))?$/);
        if (m) return { host: m[1], port: Number(m[2]) || 443 };
    }
    const colons = (raw.match(/:/g) || []).length;
    if (colons === 1) {
        const idx = raw.lastIndexOf(':');
        if (/^\d+$/.test(raw.slice(idx + 1))) {
            return { host: raw.slice(0, idx), port: Number(raw.slice(idx + 1)) || 443 };
        }
    }
    return { host: raw, port: 443 };
}

function parseProxyList(raw) {
    const items = Array.isArray(raw) ? raw : `${raw || ''}`.split(/[\s,]+/);
    const seen = new Set();
    const out = [];
    for (const item of items) {
        const s = `${item || ''}`.trim();
        if (!s || seen.has(s)) continue;
        seen.add(s);
        out.push(s);
    }
    return out;
}

async function QistHandler(request, env) {
    if (!request.body) {
        return new Response('Bad Request', { status: 400, headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
    }

    const effectiveUserID = getUserId(env);
    const br = new BodyReader(request.body);
    try {
        const header = await readHeader(br);
        const parsed = await processQistHeader(header.buffer, effectiveUserID);
        if (parsed.hasError) throw new Error(parsed.message);
        if (parsed.portRemote === 25) throw new Error('port 25 is blocked by Workers');
        if (parsed.isUDP) {
            if (parsed.portRemote !== 53) throw new Error('UDP only supported for DNS port 53');
            return await handleUdpOutBound(br, parsed.vsVersion, env);
        }
        return await handleTcpOutBound(parsed.addressRemote, parsed.portRemote, br, parsed.vsVersion, getProxyList(env), env);
    } catch (e) {
        return new Response('Bad Request', { status: 400, headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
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

async function connectWithTimeout(hostname, port, timeoutMs = 8000) {
    const sock = connect({ hostname, port }, { allowHalfOpen: true });
    let timer = null;
    try {
        await Promise.race([
            sock.opened,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('connect timeout')), timeoutMs);
            })
        ]);
    } catch (e) {
        if (timer) clearTimeout(timer);
        try { sock.close(); } catch (_) {}
        throw e;
    }
    if (timer) clearTimeout(timer);
    return sock;
}

async function handleTcpOutBound(addressRemote, portRemote, br, vsVersion, proxyList, env) {
    let directIP = '';
    try {
        directIP = await resolveToIP(addressRemote);
    } catch (_) {}

    const candidates = [];
    if (directIP) {
        const isCf = await isCloudflareIP(directIP);
        if (!isCf) {
            candidates.push({ host: directIP, port: portRemote, isIP: true });
        }
    }
    for (const raw of proxyList || []) {
        const p = parseProxyEntry(raw);
        if (p && p.host) {
            candidates.push({ host: p.host, port: p.port, isIP: false });
        }
    }
    if (!candidates.length) {
        throw new Error(`no dial target for ${addressRemote}`);
    }

    let tcpSocket = null;
    let lastError = null;
    for (const candidate of candidates) {
        try {
            let host = candidate.host;
            if (!candidate.isIP) {
                host = await resolveToIP(host);
                if (!host) throw new Error(`no ip for ${candidate.host}`);
            }
            tcpSocket = await connectWithTimeout(host, candidate.port);
            break;
        } catch (e) {
            lastError = e;
            tcpSocket = null;
        }
    }
    if (!tcpSocket) {
        throw lastError || new Error('all dial attempts failed');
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
            for await (const chunk of br.rest(getBufferSize(env))) {
                await upWriter.write(chunk);
            }
            await upWriter.close();
        } catch (e) {
            try { await upWriter.abort(e); } catch (_) {}
            try { await tcpSocket.close(); } catch (_) {}
        }
    })();

    return new Response(readable, { headers: transportHeaders(env) });
}

async function handleUdpOutBound(br, vsVersion, env) {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const vsResponseHeader = new Uint8Array([vsVersion[0], 0]);
    let headerSent = false;

    (async () => {
        let pending = new Uint8Array(0);
        const sendDnsPacket = async (udpData) => {
            const resp = await fetch(dohURL, {
                method: 'POST',
                headers: { 'content-type': 'application/dns-message' },
                body: udpData,
            });
            if (!resp.ok) return;
            const result = await resp.arrayBuffer();
            const len = result.byteLength;
            const out = new Uint8Array(2 + len);
            out[0] = (len >> 8) & 0xff;
            out[1] = len & 0xff;
            out.set(new Uint8Array(result), 2);
            if (!headerSent) {
                await writer.write(vsResponseHeader);
                headerSent = true;
            }
            await writer.write(out);
        };

        try {
            for await (const chunk of br.rest(getBufferSize(env))) {
                const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
                const merged = new Uint8Array(pending.length + u8.length);
                merged.set(pending, 0);
                merged.set(u8, pending.length);
                pending = merged;
                while (pending.length >= 2) {
                    const pktLen = (pending[0] << 8) | pending[1];
                    if (pending.length < 2 + pktLen) break;
                    const udpData = pending.slice(2, 2 + pktLen);
                    pending = pending.slice(2 + pktLen);
                    try {
                        await sendDnsPacket(udpData);
                    } catch (_) {}
                }
            }
        } catch (_) {
        } finally {
            try {
                if (!headerSent) await writer.write(vsResponseHeader);
            } catch (_) {}
            try { await writer.close(); } catch (_) {}
        }
    })();

    return new Response(readable, { headers: transportHeaders(env) });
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

async function processQistHeader(input, userID) {
    let vsBuffer = input;
    if (ArrayBuffer.isView(vsBuffer)) {
        vsBuffer = vsBuffer.buffer.slice(vsBuffer.byteOffset, vsBuffer.byteOffset + vsBuffer.byteLength);
    }
    if (!vsBuffer || vsBuffer.byteLength < 22) {
        return { hasError: true, message: 'invalid data' };
    }
    const version = new Uint8Array(vsBuffer.slice(0, 1));
    const slicedBuffer = new Uint8Array(vsBuffer.slice(1, 17));
    const slicedBufferString = unsafeStringify(slicedBuffer);
    const uuids = userID.includes(',') ? userID.split(',').map(u => u.trim()) : [userID.trim()];
    if (!uuids.some(u => slicedBufferString === u)) {
        return { hasError: true, message: 'invalid user' };
    }

    const optLength = new Uint8Array(vsBuffer.slice(17, 18))[0];
    const commandIndex = 18 + optLength;
    if (vsBuffer.byteLength < commandIndex + 4) {
        return { hasError: true, message: 'invalid data' };
    }
    const command = new Uint8Array(vsBuffer.slice(commandIndex, commandIndex + 1))[0];
    let isUDP = false;
    if (command === 1) {
    } else if (command === 2) {
        isUDP = true;
    } else {
        return { hasError: true, message: `command ${command} is not supported` };
    }

    const portIndex = commandIndex + 1;
    const portBuffer = vsBuffer.slice(portIndex, portIndex + 2);
    const portRemote = new DataView(portBuffer).getUint16(0);

    const addressIndex = portIndex + 2;
    const addressBuffer = new Uint8Array(vsBuffer.slice(addressIndex, addressIndex + 1));
    const addressType = addressBuffer[0];
    let addressLength = 0;
    let addressValueIndex = addressIndex + 1;
    let addressValue = '';
    if (addressType === 1) {
        addressLength = 4;
    } else if (addressType === 2) {
        if (vsBuffer.byteLength < addressValueIndex + 1) {
            return { hasError: true, message: 'invalid data' };
        }
        addressLength = new Uint8Array(vsBuffer.slice(addressValueIndex, addressValueIndex + 1))[0];
        addressValueIndex += 1;
    } else if (addressType === 3) {
        addressLength = 16;
    } else {
        return { hasError: true, message: `invalid addressType is ${addressType}` };
    }

    if (vsBuffer.byteLength < addressValueIndex + addressLength) {
        return { hasError: true, message: 'invalid data' };
    }

    if (addressType === 1) {
        addressValue = new Uint8Array(vsBuffer.slice(addressValueIndex, addressValueIndex + addressLength)).join('.');
    } else if (addressType === 2) {
        addressValue = new TextDecoder().decode(vsBuffer.slice(addressValueIndex, addressValueIndex + addressLength));
    } else if (addressType === 3) {
        const dataView = new DataView(vsBuffer.slice(addressValueIndex, addressValueIndex + addressLength));
        const ipv6 = [];
        for (let i = 0; i < 8; i++) ipv6.push(dataView.getUint16(i * 2).toString(16));
        addressValue = ipv6.join(':');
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

function getQistConfig(userID, hostName, path) {
    const name = `${hostName}`;
    const share = `vless://${userID}@${hostName}:443?encryption=none&security=tls&sni=${hostName}&type=xhttp&host=${hostName}&path=${encodeURIComponent(path)}&alpn=h3&mode=stream-one#${name}`;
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
      "xhttpSettings": {"host": "${hostName}", "path": "${path}", "mode": "stream-one"}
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
      path: ${path}
      mode: stream-one
`;
    return `==========================纯 XHTTP 节点==============================
节点名称：${name}
地址：${hostName}
端口：443
UUID：${userID}
传输：xhttp
路径：${path}
模式：stream-one
TLS：开启，ALPN h3（用 H2 时改 alpn 为 h2）
UDP：仅支持 DNS/53（DoH）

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
            const effectiveUserID = getUserId(env);
            const effectivePath = getTransportPath(env);

            if (url.pathname === '/cf') {
                return new Response(JSON.stringify(request.cf, null, 4), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json;charset=utf-8' },
                });
            }

            if (url.pathname === `/${effectiveUserID}`) {
                return new Response(getQistConfig(effectiveUserID, host, effectivePath), {
                    status: 200,
                    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                });
            }

            if (request.method === 'POST' && (url.pathname === effectivePath || url.pathname === effectivePath + '/')) {
                return await QistHandler(request, env);
            }

            if (request.method === 'POST') {
                return transportNotFound();
            }

            url.hostname = getProxyHost(env);
            url.protocol = 'https:';
            const proxied = new Request(url, request);
            return await fetch(proxied);
        } catch (err) {
            /** @type {Error} */ const e = err;
            return new Response(e.toString(), { status: 500, headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
        }
    },
};
