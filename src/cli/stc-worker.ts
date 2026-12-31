import { parentPort } from 'node:worker_threads'
import { stcEmbed } from '../core/stc.ts'

parentPort!.on('message', ({ parity, cost, message }) => {
  const change = stcEmbed(parity, cost, message)
  parentPort!.postMessage(change, [change.buffer as ArrayBuffer])
})
