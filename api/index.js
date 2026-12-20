// Vercel 함수 진입점. vercel.json 의 rewrites 가 정적 파일이 아닌 모든 요청을 여기로 보낸다.
// 요청 경로(req.url)는 원래 주소 그대로 들어오므로 server.js 의 라우팅을 그대로 쓴다.
// server.js 는 require 될 때 listen 하지 않고, 백그라운드 타이머도 띄우지 않는다
// (주기 작업은 vercel.json 의 crons → /api/cron/*).
'use strict';

const { requestHandler } = require('../server');

module.exports = requestHandler;
