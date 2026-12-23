import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { inspect } from 'node:util';
import express from 'express';
import { createHarness } from './workers/pipeline.test';

const root = path.resolve(__dirname, '..');
const repo = path.dirname(root);

function appFixture() {
  const router = express.Router();
  router.get(['/identity', '/search/stream'], (req, res) => { res.json({ ip: req.ip }); });
  router.post('/echo', (req, res) => { res.json(req.body); });
  router.get('/failure', () => { throw new Error('Controlled unrelated failure'); });
  const modules = Object.fromEntries(['logs', 'search', 'auth', 'alerts', 'stats', 'agent'].map(name => [
    `routes/${name}.ts`, { __esModule: true, default: name === 'logs' ? router : express.Router() },
  ]));
  const harness = createHarness({ modules, runtime: {
    process: { env: { FRONTEND_URL: 'http://localhost:5173', PORT: '0' } },
    setTimeout, clearTimeout,
  } });
  // Load the real middleware/configuration without opening its normal port or
  // importing production routes, databases, credentials or model providers.
  const listen = express.application.listen;
  express.application.listen = (() => undefined) as unknown as typeof listen;
  try {
    const app = harness.load('index').default as express.Express;
    app.listen = listen;
    return app;
  } finally { express.application.listen = listen; }
}

async function serve(app: express.Express) {
  const server = await new Promise<ReturnType<typeof app.listen>>(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>(resolve => {
    server.closeAllConnections(); server.close(() => resolve());
  }) };
}

if (process.argv.includes('--serve-proxy-fixture')) {
  appFixture().listen(3000, '0.0.0.0');
} else {
  test('malformed and oversized JSON return 400/413 without logging sensitive input; unrelated errors remain 500', async () => {
    const http = await serve(appFixture());
    const logs: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args); };
    try {
      const secret = 'synthetic-password-and-token-never-log';
      for (const body of [`{"password":"${secret}","token":"${secret}",`, `"${secret}"`]) {
        const response = await fetch(http.url + '/api/v1/echo', { method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` }, body });
        assert.equal(response.status, 400);
        assert.deepEqual(await response.json(), { error: 'Invalid JSON payload' });
      }
      const response = await fetch(http.url + '/api/v1/echo', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: secret, padding: 'x'.repeat(5 * 1024 * 1024) }) });
      assert.equal(response.status, 413);
      assert.deepEqual(await response.json(), { error: 'Request payload too large' });
      assert.equal(logs.length, 3);
      assert(logs.every(([message, detail]) => message === 'Request body rejected:'
        && Object.keys(detail as object).sort().join(',') === 'status,type'));
      assert(!inspect(logs, { depth: null }).includes(secret));
      const normal = await fetch(http.url + '/api/v1/echo', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: '{"ok":true}' });
      assert.equal(normal.status, 200); assert.deepEqual(await normal.json(), { ok: true });
      const failure = await fetch(http.url + '/api/v1/failure');
      assert.equal(failure.status, 500); assert.deepEqual(await failure.json(), { error: 'Internal server error' });
      assert.equal(logs[logs.length - 1]?.[0], 'Unhandled error:');
      assert.match(String(logs[logs.length - 1]?.[1]), /Controlled unrelated failure/);
    } finally { console.error = originalError; await http.close(); }
  });

  test('Express trusts the reserved Nginx peer only, retaining distinct IPv4/IPv6 clients and ignoring direct spoofing', () => {
    const app = appFixture();
    const proxyAddress = require('proxy-addr') as (req: unknown, trust: unknown) => string;
    const identity = (peer: string, forwarded: string) => proxyAddress({ socket: { remoteAddress: peer },
      headers: { 'x-forwarded-for': forwarded } }, app.get('trust proxy fn'));
    assert.equal(identity('172.30.250.3', '198.51.100.10'), '198.51.100.10');
    assert.equal(identity('::ffff:172.30.250.3', '203.0.113.20'), '203.0.113.20');
    assert.equal(identity('172.30.250.3', '2001:db8::123'), '2001:db8::123');
    for (const peer of ['172.30.250.2', '172.30.250.1', '172.30.250.128', '127.0.0.1', '203.0.113.30']) {
      assert.equal(identity(peer, '198.51.100.10'), peer);
    }
  });

  if (process.argv.includes('--docker-proxy')) test('real Caddy/Nginx chain rejects spoofed identities and keeps client rate limits separate', { timeout: 120000 }, async () => {
    const network = `logdrain-proxy-regression-${process.pid}`;
    const names = { api: network + '-api', client: network + '-client', caddy: network + '-caddy' };
    const created: string[] = [];
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'logdrain-proxy-'));
    const configPath = path.join(temporary, 'caddy.json');
    let createdNetwork = false;
    const docker = (args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60000,
      stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const compose = (filename: string) => JSON.parse(docker(['compose', '--env-file', path.join(root, '.env.production.example'),
      '-f', path.join(repo, filename), 'config', '--format', 'json']));
    try {
      const aws = compose('docker-compose.aws.yml'), prod = compose('docker-compose.prod.yml');
      for (const config of [aws, prod]) {
        assert.equal(config.services.client.networks.default.ipv4_address, '172.30.250.3');
        assert.deepEqual(config.networks.default.ipam.config, [{ subnet: '172.30.250.0/24', ip_range: '172.30.250.128/25', gateway: '172.30.250.1' }]);
      }
      assert.equal(aws.services.caddy.networks.default.ipv4_address, '172.30.250.2');
      docker(['network', 'create', '--subnet', '172.30.250.0/24', '--ip-range', '172.30.250.128/25', '--gateway', '172.30.250.1', network]);
      createdNetwork = true;
      docker(['run', '-d', '--name', names.api, '--network', network, '--network-alias', 'server',
        '-v', `${root}:/app:ro`, 'node:22-alpine', 'node', '/app/dist/http.test.js', '--serve-proxy-fixture']);
      created.push(names.api);
      docker(['run', '-d', '--name', names.client, '--network', network, '--network-alias', 'client', '--ip', '172.30.250.3',
        'logdrain-fixes-client:local']);
      created.push(names.client);
      // Adapt the checked-in Caddyfile. Only its listener/TLS settings change
      // for isolated HTTP testing; host matching and proxy handlers stay intact.
      const adapted = JSON.parse(docker(['run', '--rm', '-v', `${path.join(repo, 'Caddyfile')}:/etc/caddy/Caddyfile:ro`,
        'caddy:2-alpine', 'caddy', 'adapt', '--config', '/etc/caddy/Caddyfile']));
      for (const server of Object.values(adapted.apps.http.servers) as any[]) {
        server.listen = [':8080']; server.automatic_https = { disable: true };
      }
      adapted.admin = { disabled: true };
      fs.writeFileSync(configPath, JSON.stringify(adapted));
      docker(['run', '-d', '--name', names.caddy, '--network', network, '--network-alias', 'caddy', '--ip', '172.30.250.2',
        '-v', `${configPath}:/etc/caddy/test.json:ro`, 'caddy:2-alpine', 'caddy', 'run', '--config', '/etc/caddy/test.json']);
      created.push(names.caddy);
      const host = fs.readFileSync(path.join(repo, 'Caddyfile'), 'utf8').split('\n').find(line => /^[^#\s].*\{$/.test(line))!.split(' ')[0];
      const probe = (ip: string, destination: string, spoof = false, count = 1) => {
        const script = `(async()=>{const http=require('node:http'),headers={host:${JSON.stringify(host)}};
          if(${spoof})Object.assign(headers,{'x-forwarded-for':'198.51.100.99, 203.0.113.99','x-real-ip':'198.51.100.99','forwarded':'for=198.51.100.99'});
          let result;for(let i=0;i<${count};i++)result=await new Promise((resolve,reject)=>{
            http.get(${JSON.stringify(destination)},{headers},response=>{let body='';response.on('data',chunk=>body+=chunk);
              response.on('end',()=>{try{resolve({status:response.statusCode,body:JSON.parse(body)})}
                catch{reject(new Error('Unexpected response '+response.statusCode+': '+body))}})
            }).on('error',reject)
          });console.log(JSON.stringify(result));})().catch(e=>{console.error(e.message);process.exitCode=1});`;
        return JSON.parse(docker(['run', '--rm', '--network', network, '--ip', ip, 'node:22-alpine', 'node', '-e', script]));
      };
      // Readiness polling stays entirely inside the isolated Docker network.
      const started = Date.now();
      while (true) {
        try { if (probe('172.30.250.129', 'http://server:3000/health').status === 200) break; } catch {}
        if (Date.now() - started > 20000) throw new Error('Fixture API failed to start: ' + docker(['logs', names.api]));
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const through = 'http://caddy:8080/api/v1/identity';
      for (const ip of ['172.30.250.129', '172.30.250.130']) {
        assert.deepEqual(probe(ip, through), { status: 200, body: { ip } });
        assert.deepEqual(probe(ip, through, true), { status: 200, body: { ip } });
        assert.deepEqual(probe(ip, 'http://client/api/v1/identity', true), { status: 200, body: { ip } });
        assert.deepEqual(probe(ip, 'http://client/api/v1/search/stream', true), { status: 200, body: { ip } });
        assert.deepEqual(probe(ip, 'http://server:3000/api/v1/identity', true), { status: 200, body: { ip } });
      }
      assert.equal(probe('172.30.250.129', through, true, 121).status, 429);
      assert.deepEqual(probe('172.30.250.130', through, true), { status: 200, body: { ip: '172.30.250.130' } });
    } finally {
      for (const name of created.reverse()) docker(['rm', '-f', '-v', name]);
      if (createdNetwork) docker(['network', 'rm', network]);
      if (fs.existsSync(configPath)) fs.unlinkSync(configPath);
      fs.rmdirSync(temporary);
    }
  });
}
