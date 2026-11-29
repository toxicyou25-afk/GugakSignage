/* SPDX-License-Identifier: Apache-2.0 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.dirname(fileURLToPath(import.meta.url));
let preferences = { managerEnabled: false, playerEnabled: true, lanEnabled: false, autoStartEnabled: true };
let authenticated = false;
let transition = 'normal';
const types = { '.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript' };
http.createServer((req,res)=>{
 const route = new URL(req.url || '/', 'http://localhost').pathname;
 if(route==='/api/local-settings/login'&&req.method==='POST'){let b='';req.on('data',x=>b+=x);req.on('end',()=>{if(JSON.parse(b).password!=='비밀번호'){res.writeHead(401,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'비밀번호가 올바르지 않습니다.'}));return}authenticated=true;res.writeHead(200,{'Content-Type':'application/json','Set-Cookie':'demo=ok; Path=/; SameSite=Strict'});res.end('{"ok":true}')});return}
 if(route.startsWith('/api/local-settings')){if(req.method!=='GET'&&req.headers['x-gugak-request']!=='1'){res.writeHead(403);res.end();return}if(!authenticated){res.writeHead(401,{'Content-Type':'application/json'});res.end('{"error":"로그인이 필요합니다."}');return}if(req.method==='POST'){authenticated=false;res.writeHead(200,{'Content-Type':'application/json'});res.end('{"ok":true}');return}if(req.method==='GET'){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({preferences}));return}let b='';req.on('data',x=>b+=x);req.on('end',()=>{if(transition==='rollback'){transition='normal';res.writeHead(503,{'Content-Type':'application/json'});res.end('{"error":"적용에 실패해 이전 상태로 되돌렸습니다.","persisted":false,"rolledBack":true}');return}if(transition==='uncertain'){transition='normal';res.writeHead(500,{'Content-Type':'application/json'});res.end('{"error":"현재 상태를 확인해 주세요.","persisted":false,"stateMayDiffer":true}');return}preferences=JSON.parse(b);res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({preferences}))});return}
 if(route==='/__verify/rollback'){transition='rollback';res.writeHead(204);res.end();return}if(route==='/__verify/uncertain'){transition='uncertain';res.writeHead(204);res.end();return}
 const filename=path.join(root,route==='/'?'index.html':decodeURIComponent(route));if(!filename.startsWith(root)){res.writeHead(403);res.end();return}try{res.writeHead(200,{'Content-Type':types[path.extname(filename)]||'application/octet-stream'});res.end(fs.readFileSync(filename))}catch{res.writeHead(404);res.end()}
}).listen(4179,'127.0.0.1',()=>console.log('LOCAL_SETTINGS_VERIFY_SERVER_READY 4179'));
