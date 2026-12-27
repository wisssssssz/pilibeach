const { createServer } = require('node:http');
const { createReadStream, statSync } = require('node:fs');
const path = require('node:path');
const handler = require('./handler.cjs');

require('./build.cjs');
process.env.PILI_LOCAL_DEV = '1';
const root = path.resolve(__dirname, '../../dist');
const headers = require('../../vercel.json').headers[0].headers;
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg' };
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/pili') return handler(req, res);
  if (url.pathname === '/api/gmail/oauth/callback') return handler.gmailOAuthCallback(req, res);
  if (url.pathname === '/admin') {
    res.writeHead(302, { Location: '/admin/' }).end();
    return;
  }
  let relative;
  try { relative = decodeURIComponent(url.pathname); } catch { res.writeHead(400).end(); return; }
  const target = path.resolve(root, `.${relative.endsWith('/') ? relative + 'index.html' : relative}`);
  if (!target.startsWith(root + path.sep) || !types[path.extname(target)] || !['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(404).end();
    return;
  }
  try {
    if (!statSync(target).isFile()) throw new Error('Not a file');
  } catch { res.writeHead(404).end(); return; }
  if (url.pathname.startsWith('/admin/')) for (const { key, value } of headers) res.setHeader(key, value);
  res.setHeader('Content-Type', types[path.extname(target)]);
  if (req.method === 'HEAD') res.end();
  else createReadStream(target).pipe(res);
});

server.listen(3000, 'localhost', () => console.log('Pili Beach preview at http://localhost:3000 and http://localhost:3000/admin/'));
