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

app.use(express.static(path.join(__dirname, 'public')));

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
