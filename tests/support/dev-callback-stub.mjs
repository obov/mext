// mext dev 서버 자식에 --import 로 싣는 시험용 callback 수신기: https.request 를 가짜로 바꾼다 (네트워크 없음).
// verification = challenge 를 되돌려 주고, 전달 = TEST_CALLBACK_STATUS (기본 204) 로 응답
import https from "node:https"
import { EventEmitter } from "node:events"
import { syncBuiltinESMExports } from "node:module"

const fake = (_url, _options, callback) => {
  const req = new EventEmitter()
  req.end = (body) => {
    const json = JSON.parse(body)
    const res = new EventEmitter()
    res.statusCode = json.type === "verification" ? 200 : Number(process.env.TEST_CALLBACK_STATUS ?? 204)
    queueMicrotask(() => {
      callback(res)
      if (json.type === "verification") res.emit("data", Buffer.from(JSON.stringify({ challenge: json.challenge })))
      res.emit("end")
    })
  }
  return req
}
https.request = fake
syncBuiltinESMExports()
