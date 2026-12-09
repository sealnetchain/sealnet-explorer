const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');

const app = express();
const PORT = 3001;

// Load RPC user/password/port dynamically from /root/.sealnet/sealnet.conf
const confRaw = fs.readFileSync('/root/.sealnet/sealnet.conf', 'utf8');
const getConf = (key, fallback) => {
  const m = confRaw.match(new RegExp(`^${key}=(.+)$`, 'm'));
  return m ? m[1].trim() : fallback;
};
const RPC_USER = getConf('rpcuser', 'sealnetuser');
const RPC_PASS = getConf('rpcpassword', 'localtestpassword123');
const RPC_PORT = parseInt(getConf('rpcport', '18845'), 10);

function rpc(method, params = []) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '1.0', id: 'explorer', method, params });
    const req = http.request({
      hostname: '127.0.0.1',
      port: RPC_PORT,
      path: '/',
      method: 'POST',
      auth: `${RPC_USER}:${RPC_PASS}`,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed.error) reject(new Error(parsed.error.message));
          else resolve(parsed.result);
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

const PRIMARY_SEED_ADDRESS = '130.210.59.11:18844';
const NODES_CACHE_TTL_MS = 30_000;
let nodesCache = { expiresAt: 0, payload: null };

function getExcludedPeerIps() {
  const raw = process.env.EXCLUDED_PEER_IPS || '127.0.0.1,103.101.212.70';
  return new Set(
    raw
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  );
}

function isDisallowedOrPrivateIpv4(ip) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return true;
  const parts = ip.split('.').map(Number);
  if (parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return true;
  if (ip === '0.0.0.0') return true;
  if (parts[0] === 127) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 172) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  return false;
}

app.use(express.static(path.join(__dirname, 'public')));

app.get('/nodes', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'nodes.html'));
});

app.get('/api/supply/circulating', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'text/plain');
  try {
    const chain = await rpc('getblockchaininfo');
    const circulating = Math.min(21000000, chain.blocks * 5);
    res.send(String(circulating));
  } catch (err) {
    res.status(500).send('0');
  }
});

app.get('/api/supply/total', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'text/plain');
  res.send('21000000');
});

app.get('/api/supply/max', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'text/plain');
  res.send('21000000');
});

app.get('/api/stats', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  try {
    const [chain, net, mining] = await Promise.all([
      rpc('getblockchaininfo'),
      rpc('getnetworkinfo'),
      rpc('getmininginfo').catch(() => ({}))
    ]);
    const poolLocal = await new Promise(resolve => {
      http.get('http://127.0.0.1:3334', r => {
        let d = '';
        r.on('data', c => d += c);
        r.on('end', () => { try { resolve(JSON.parse(d)); } catch (_) { resolve({}); } });
      }).on('error', () => resolve({}));
    });
    const workers = poolLocal.workers || 0;
    const miners = poolLocal.miners !== undefined ? poolLocal.miners : workers;
    res.json({
      coin: 'SLNT',
      symbol: 'SLNT',
      algorithm: 'kawpow',
      height: chain.blocks,
      difficulty: chain.difficulty,
      connections: net.connections,
      networkHashrate: mining.networkhashps || 0,
      poolHashrate: mining.networkhashps || 0,
      miners,
      workers,
      fee: 0,
      port: 3333,
      stratum: 'stratum+tcp://stratum.sealnetchain.tech:3333'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/nodes', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const now = Date.now();
  if (nodesCache.payload && now < nodesCache.expiresAt) {
    return res.json(nodesCache.payload);
  }

  try {
    const [peerInfo, blockCount] = await Promise.all([
      rpc('getpeerinfo'),
      rpc('getblockcount')
    ]);
    const networkHeight = Number(blockCount) || 0;
    const excludedIps = getExcludedPeerIps();
    const peers = Array.isArray(peerInfo) ? peerInfo : [];

    let seedEntry = {
      address: PRIMARY_SEED_ADDRESS,
      subver: '/SealNetCore:1.0.1/',
      syncedBlocks: networkHeight,
      pingMs: null,
      isSeed: true
    };

    const byAddress = new Map();

    for (const peer of peers) {
      const rawAddr = typeof peer?.addr === 'string' ? peer.addr.trim() : '';
      if (!rawAddr.endsWith(':18844')) continue;
      const ip = rawAddr.slice(0, rawAddr.lastIndexOf(':'));
      if (isDisallowedOrPrivateIpv4(ip)) continue;
      if (excludedIps.has(ip)) continue;

      const address = `${ip}:18844`;
      const subver = typeof peer.subver === 'string' ? peer.subver.trim() : '';
      const syncedBlocks =
        typeof peer.synced_blocks === 'number' && peer.synced_blocks >= 0
          ? peer.synced_blocks
          : networkHeight;
      const pingRaw =
        typeof peer.pingtime === 'number' && Number.isFinite(peer.pingtime)
          ? peer.pingtime
          : typeof peer.minping === 'number' && Number.isFinite(peer.minping)
            ? peer.minping
            : null;
      const pingMs = pingRaw !== null ? Math.round(pingRaw * 1000) : null;

      if (address === PRIMARY_SEED_ADDRESS) {
        seedEntry = {
          address: PRIMARY_SEED_ADDRESS,
          subver: subver || seedEntry.subver,
          syncedBlocks,
          pingMs,
          isSeed: true
        };
        continue;
      }

      if (!byAddress.has(address)) {
        byAddress.set(address, {
          address,
          subver,
          syncedBlocks,
          pingMs,
          isSeed: false
        });
      }
    }

    const nodes = [seedEntry, ...byAddress.values()];
    const addnodeConfig = nodes.map(n => `addnode=${n.address}`).join('\n');
    const payload = {
      networkHeight,
      count: nodes.length,
      addnodeConfig,
      nodes
    };

    nodesCache = {
      expiresAt: now + NODES_CACHE_TTL_MS,
      payload
    };

    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/overview', async (req, res) => {
  try {
    const [chain, net, assets] = await Promise.all([
      rpc('getblockchaininfo'),
      rpc('getnetworkinfo'),
      rpc('listassets', ['*', true])
    ]);
    const latestBlocks = [];
    const start = chain.blocks;
    const end = Math.max(0, start - 9);
    for (let h = start; h >= end; h--) {
      const hash = await rpc('getblockhash', [h]);
      const block = await rpc('getblock', [hash]);
      latestBlocks.push({
        height: block.height,
        hash: block.hash,
        time: block.time,
        txCount: block.tx.length,
        size: block.size
      });
    }
    res.json({
      height: chain.blocks,
      difficulty: chain.difficulty,
      connections: net.connections,
      assets,
      latestBlocks
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/search/:q', async (req, res) => {
  const q = req.params.q.trim();
  try {
    if (/^\d+$/.test(q)) {
      const hash = await rpc('getblockhash', [parseInt(q, 10)]);
      const block = await rpc('getblock', [hash, 2]);
      return res.json({ type: 'block', data: block });
    }
    if (/^[0-9a-fA-F]{64}$/.test(q)) {
      try {
        const block = await rpc('getblock', [q, 2]);
        return res.json({ type: 'block', data: block });
      } catch (_) {
        const tx = await rpc('getrawtransaction', [q, true]);
        return res.json({ type: 'tx', data: tx });
      }
    }
    if (q.startsWith('S') && q.length >= 26 && q.length <= 36) {
      const [balance, assets, txids] = await Promise.all([
        rpc('getaddressbalance', [{ addresses: [q] }]),
        rpc('listassetbalancesbyaddress', [q]),
        rpc('getaddresstxids', [{ addresses: [q] }])
      ]);
      return res.json({ type: 'address', data: { address: q, balance, assets, txids: txids.slice(-25).reverse() } });
    }
    const assetData = await rpc('getassetdata', [q.toUpperCase()]);
    if (assetData) {
      return res.json({ type: 'asset', data: assetData });
    }
    res.status(404).json({ error: 'No matching block, transaction, address, or asset found.' });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`SealNet Explorer listening on http://127.0.0.1:${PORT}`);
});
