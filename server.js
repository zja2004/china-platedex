// 本地静态 HTTP 服务器（支持 URL 参数、中文路径解码与安全目录限制）
const http = require('http');
const fs = require('fs');
const path = require('path');

const startPort = Number(process.env.PORT) || 5180;
const host = process.env.HOST || '127.0.0.1';
const rootDir = __dirname;

const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.webp': 'image/webp'
};

const server = http.createServer((req, res) => {
    try {
        const parsedUrl = new URL(req.url, `http://${host}:${currentPort}`);
        let pathname = decodeURIComponent(parsedUrl.pathname);
        if (pathname === '/' || pathname === '') {
            pathname = '/index.html';
        }

        const safePath = path.normalize(path.join(rootDir, pathname));
        if (!safePath.startsWith(rootDir)) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('403 Forbidden');
            return;
        }

        fs.readFile(safePath, (error, content) => {
            if (error) {
                if (error.code === 'ENOENT') {
                    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end('<h1>404 - 文件未找到</h1>');
                } else {
                    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end(`服务器错误: ${error.code}`);
                }
                return;
            }
            const extname = path.extname(safePath).toLowerCase();
            const contentType = mimeTypes[extname] || 'application/octet-stream';
            res.writeHead(200, {
                'Content-Type': contentType,
                'Cache-Control': 'no-cache'
            });
            res.end(content);
        });
    } catch (err) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('400 Bad Request');
    }
});

let currentPort = startPort;

function startServer(portToTry) {
    currentPort = portToTry;
    server.listen(portToTry, host);
}

server.on('listening', () => {
    console.log('=============================================');
    console.log(`中国车牌全图鉴运行在: http://${host}:${currentPort}`);
    console.log('按 Ctrl+C 停止服务器');
    console.log('=============================================');
});

server.on('error', (err) => {
    if ((err.code === 'EACCES' || err.code === 'EADDRINUSE') && currentPort < startPort + 20) {
        startServer(currentPort + 1);
    } else {
        throw err;
    }
});

startServer(startPort);
