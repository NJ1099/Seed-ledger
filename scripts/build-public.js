// Vercel 빌드 — 화이트리스트(publicFiles.js)에 있는 정적 파일만 public/ 으로 복사한다.
//
// 🔴 Vercel 은 출력 폴더의 파일을 **함수보다 먼저** 그대로 내보낸다. 저장소 루트를 출력으로
//    쓰면 server.js · HANDOFF.md · .env.example 같은 파일이 전부 공개 주소로 나간다
//    (라운드 29 의 /.env 노출과 같은 문). 그래서 출력 폴더를 따로 만들고 목록에 있는 것만 넣는다.
'use strict';

const fs = require('fs');
const path = require('path');
const { PUBLIC_FILES } = require('../publicFiles');

const root = path.join(__dirname, '..');
const outDir = path.join(root, 'public');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

let copied = 0;
for (const rel of PUBLIC_FILES) {
  const src = path.join(root, rel);
  if (!fs.existsSync(src)) {
    console.log(`[build-public] 건너뜀(파일 없음): ${rel}`);
    continue;
  }
  const dst = path.join(outDir, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  copied++;
}
console.log(`[build-public] ${copied}개 파일을 public/ 으로 복사`);
