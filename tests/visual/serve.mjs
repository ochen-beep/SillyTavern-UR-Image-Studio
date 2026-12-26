// Tiny static server for the visual lab (repo root served on 127.0.0.1:8932).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.URIS_VISUAL_PORT || 8932);
const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
};

const server = http.createServer(async (req, res) => {
    try {
        const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
        const file = resolve(join(ROOT, urlPath));
        if (file !== ROOT && !file.startsWith(ROOT + sep)) {
            res.writeHead(403).end('forbidden');
            return;
        }
        const data = await readFile(file);
        res.writeHead(200, {
            'Content-Type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream',
            'Cache-Control': 'no-store',
        });
        res.end(data);
    } catch {
        res.writeHead(404).end('not found');
    }
});

server.listen(PORT, '127.0.0.1');
